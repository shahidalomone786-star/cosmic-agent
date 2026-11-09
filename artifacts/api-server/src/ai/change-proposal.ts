import { createHash } from "node:crypto";
import { readRepositoryFile, retrieveRepositoryContext, RepositoryError, type RepositoryRef } from "../repository/github-provider";
import type { AiChatMessage, AiProvider, AiRequestRole } from "./ai-provider";
import { JsonResponseParseError, parseJsonResponse } from "./json-response";
import { ROLE_SYSTEM_PROMPTS } from "./manager-brain";
import { ProposalError } from "./proposal-error";

export { ProposalError } from "./proposal-error";

export type ProposalRisk = "LOW" | "MEDIUM" | "HIGH";

export type ChangeNarrativeStage = "context_inspection" | "proposal_preparation";

export type ChangeNarrativeBeat = {
  stage: ChangeNarrativeStage;
  text: string;
};

export type ChangeProposalFile = {
  path: string;
  operation: "create" | "edit" | "delete" | "rename" | "directory_create";
  fromPath?: string;
  language: string;
  originalCode: string;
  proposedCode: string;
  diff: string;
  explanation: string;
  addedLines: number;
  removedLines: number;
};

export type ChangeProposal = {
  proposalId: string;
  status: "proposal";
  summary: string;
  explanation: string;
  risk: ProposalRisk;
  files: ChangeProposalFile[];
  affectedFiles: string[];
  addedLines: number;
  removedLines: number;
  plan: string[];
  validationPlan: string[];
  narrative?: ChangeNarrativeBeat[];
  finalSummary?: string[];
};

type ModelProposal = {
  summary?: unknown;
  explanation?: unknown;
  risk?: unknown;
  plan?: unknown;
  validationPlan?: unknown;
  narrative?: unknown;
  finalSummary?: unknown;
  files?: unknown;
};

const PROTECTED_PATH = /(^|\/)(\.env(?:\..*)?|\.git|node_modules|credentials?|secrets?)(\/|$)|(^|\/).*?\.(pem|key|p12|pfx|crt)$/i;
const PROTECTED_AUTH_FILE = /(^|\/)(authStore|AuthContext)\.(ts|tsx|js|jsx)$/;
const SECRET_LIKE = /(gh[pousr]_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{12,}|-----BEGIN (?:RSA |EC )?PRIVATE KEY-----|(?:api[_-]?key|access[_-]?token|client[_-]?secret|password)\s*[:=]\s*["'][^"']{8,})/i;
const MAX_PROPOSAL_FILES = 6;
const MAX_SOURCE_CHARS = 72_000;

export async function createChangeProposal(
  provider: AiProvider,
  model: string,
  request: string,
  repository: RepositoryRef,
  paths: string[],
  role: AiRequestRole = "manager",
  maxOutputTokens?: number,
  signal?: AbortSignal,
): Promise<ChangeProposal> {
  if (!request.trim()) throw new ProposalError("invalid_patch", "Describe the change you want to preview.");

  let context;
  try {
    context = await retrieveRepositoryContext(repository, paths, request);
  } catch (error) {
    throw mapRepositoryError(error);
  }

  const explicitPaths = [...new Set(paths.map((path) => path.replace(/^@/, "").trim()).filter(Boolean))].slice(0, MAX_PROPOSAL_FILES);
  const existingContextPaths = new Set(context.sources.map((source) => source.path));
  const createRequested = /\b(create|new file|add a new file|add new file)\b/i.test(request);
  const createPaths = createRequested
    ? explicitPaths.filter((path) => !existingContextPaths.has(path) && context.warnings.some((warning) => warning.includes(path)))
    : [];
  const allowedPaths = createPaths.length
    ? createPaths
    : [...new Set([...explicitPaths, ...context.sources.map((source) => source.path)])];
  if (!allowedPaths.length || !context.text.trim()) {
    throw new ProposalError("insufficient_context", "Select one or more readable source files before generating a change proposal.");
  }

  const sourceFiles: Array<{
    path: string;
    language: string;
    size: number;
    content: string;
    truncated: boolean;
    operation: "create" | "edit";
  }> = [];
  for (const path of allowedPaths) {
    assertEditablePath(path);
    try {
      const file = await readRepositoryFile(repository, path);
      if (file.content.includes("\u0000")) throw new ProposalError("binary_file", `Binary file edits are not supported: ${path}`);
      sourceFiles.push({ ...file, operation: "edit" });
    } catch (error) {
      if (createPaths.includes(path) && error instanceof RepositoryError && error.code === "file_not_found") {
        sourceFiles.push({ path, language: "text", size: 0, content: "", truncated: false, operation: "create" });
        continue;
      }
      throw mapRepositoryError(error, path);
    }
  }
  if (!sourceFiles.length) throw new ProposalError("insufficient_context", "No readable source files were available for this proposal.");

  const boundedSource = sourceFiles.reduce((text, file) => {
    if (text.length >= MAX_SOURCE_CHARS) return text;
    return `${text}\n\n### FILE: ${file.path}\n${file.content.slice(0, MAX_SOURCE_CHARS - text.length)}`;
  }, "");
  const messages: AiChatMessage[] = [
    {
      role: "system",
      content: [
        ROLE_SYSTEM_PROMPTS.frontend,
        "You are operating in proposal-only mode.",
        "Return JSON only. Do not use markdown fences.",
        "You may propose changes only to files listed in the source context.",
        "Return the complete proposed file content in proposedCode; never return a partial snippet.",
         "For a new file, set operation to create. For an existing file, set operation to edit and preserve all unrelated content. Use delete for removing an existing file, rename with fromPath for moving an existing file, and directory_create for a new directory.",
        "Do not modify authentication files named authStore.ts or AuthContext.tsx, secrets, credentials, environment files, keys, certificates, node_modules, or .git paths.",
        "Do not add credentials, tokens, passwords, or private keys.",
        "Do not claim the change was applied. This is only a review preview.",
        "Include concise, first-person user-facing progress commentary in a narrative array for context_inspection and proposal_preparation, grounded only in the supplied files and proposal. This is not private chain-of-thought. Do not claim tests ran, files were applied, or facts not present in the evidence.",
        "Include finalSummary as 2-6 specific, numbered-ready points describing actual proposed file and behavior changes. Mention concrete paths and behavior. Do not report validation as completed.",
        'JSON shape: {"summary":"...","explanation":"...","risk":"LOW|MEDIUM|HIGH","plan":["..."],"validationPlan":["..."],"narrative":[{"stage":"context_inspection|proposal_preparation","text":"first-person user-facing progress update"}],"finalSummary":["specific proposed change"],"files":[{"path":"...","fromPath":"optional source path for rename","operation":"create|edit|delete|rename|directory_create","proposedCode":"complete file content or empty for delete/rename/directory_create","explanation":"..."}]}',
      ].join("\n"),
    },
    {
      role: "user",
      content: [
        `Repository: ${repository.owner}/${repository.name} (${repository.branch})`,
        `Requested change: ${request.trim()}`,
        `Allowed files: ${allowedPaths.join(", ")}`,
         "Indexed repository summary:",
         context.summaryText,
        "Exact source files:",
        boundedSource,
      ].join("\n\n"),
    },
  ];

  let modelResponse;
  try {
    modelResponse = await provider.chat({ model, messages, temperature: 0.1, role, maxOutputTokens, signal });
  } catch (error) {
    throw mapProviderError(error);
  }
  if (signal?.aborted) throw new Error("The Ruflo parent runtime deadline was reached.");

  const parsed = parseModelProposal(modelResponse.content);
  const proposalFiles = Array.isArray(parsed.files) ? parsed.files : [];
  if (!proposalFiles.length || proposalFiles.length > MAX_PROPOSAL_FILES) {
    throw new ProposalError("malformed_model_response", "The model returned no usable file proposals.");
  }

  const files: ChangeProposalFile[] = [];
  for (const item of proposalFiles) {
    if (!item || typeof item !== "object") throw new ProposalError("malformed_model_response", "The model returned a malformed file proposal.");
    const candidate = item as Record<string, unknown>;
    const path = typeof candidate.path === "string" ? candidate.path.trim() : "";
    const operation = candidate.operation === "create" || candidate.operation === "edit" || candidate.operation === "delete" || candidate.operation === "rename" || candidate.operation === "directory_create"
      ? candidate.operation
      : sourceFiles.find((file) => file.path === path)?.operation ?? "edit";
    const proposedCode = typeof candidate.proposedCode === "string" ? candidate.proposedCode : "";
    const explanation = typeof candidate.explanation === "string" ? candidate.explanation : "Proposed change from the selected repository context.";
    const fromPath = typeof candidate.fromPath === "string" ? candidate.fromPath.trim() : undefined;
    if (!path || (typeof candidate.proposedCode !== "string") || ((operation === "create" || operation === "edit") && !proposedCode)) throw new ProposalError("malformed_model_response", "Every content operation needs a path and complete proposedCode.");
    assertEditablePath(path);
    if (operation !== "rename" && !allowedPaths.includes(path)) throw new ProposalError("insufficient_context", `The proposal targets a file outside the selected context: ${path}`);
    if (operation === "rename" && (!fromPath || !allowedPaths.includes(fromPath))) throw new ProposalError("insufficient_context", `A rename must identify a source file in the selected context: ${path}`);
    if (fromPath) assertEditablePath(fromPath);
    const original = sourceFiles.find((file) => file.path === (operation === "rename" ? fromPath : path));
    if (!original) throw new ProposalError("file_not_found", `The proposed file was not available in the retrieved context: ${path}`);
    if ((operation === "create" || operation === "directory_create") && original.operation !== "create") throw new ProposalError("invalid_patch", `Cannot create an existing file: ${path}`);
    if (operation !== "create" && operation !== "directory_create" && original.operation !== "edit") throw new ProposalError("invalid_patch", `Cannot change a file that does not exist: ${path}`);
    if (SECRET_LIKE.test(proposedCode)) throw new ProposalError("protected_file", `The proposal contains credential-like content and was rejected: ${path}`);
    if (operation === "edit" && proposedCode === original.content) throw new ProposalError("invalid_patch", `The proposal does not change ${path}.`);
    if (operation === "delete") {
      if (proposedCode !== "") throw new ProposalError("invalid_patch", `Delete proposals must have an empty proposedCode: ${path}`);
    }
    if (operation === "rename" || operation === "directory_create") {
      if (proposedCode !== "") throw new ProposalError("invalid_patch", `${operation} proposals must have an empty proposedCode: ${path}`);
    }
    const targetOriginal = operation === "rename" ? "" : original.content;
    const targetProposed = operation === "delete" || operation === "rename" || operation === "directory_create" ? "" : proposedCode;
    const diff = operation === "rename"
      ? `--- a/${fromPath}\n+++ b/${path}\n@@ rename @@\n`
      : operation === "directory_create"
        ? `--- /dev/null\n+++ b/${path}/\n@@ directory create @@\n`
        : unifiedDiff(path, targetOriginal, targetProposed, operation === "create" ? "create" : "edit");
    const stats = operation === "delete" ? { addedLines: 0, removedLines: original.content.split("\n").length } : operation === "rename" || operation === "directory_create" ? { addedLines: 0, removedLines: 0 } : diffStats(original.content, proposedCode);
    files.push({ path, fromPath, operation, language: operation === "directory_create" ? "directory" : original.language, originalCode: original.content, proposedCode: targetProposed, diff, explanation, ...stats });
  }

  if (!files.length) throw new ProposalError("invalid_patch", "The model did not produce an applicable change.");
  const risk = parsed.risk === "HIGH" || parsed.risk === "MEDIUM" ? parsed.risk : "LOW";
  const proposal: ChangeProposal = {
    status: "proposal",
    summary: typeof parsed.summary === "string" ? parsed.summary : "Proposed repository change",
    explanation: typeof parsed.explanation === "string" ? parsed.explanation : "Review the proposed diff before any future execution step.",
    risk,
    files,
    affectedFiles: files.map((file) => file.path),
    addedLines: files.reduce((count, file) => count + file.addedLines, 0),
    removedLines: files.reduce((count, file) => count + file.removedLines, 0),
    plan: Array.isArray(parsed.plan) ? parsed.plan.filter((item): item is string => typeof item === "string").slice(0, 8) : ["Inspect the selected source files.", "Apply only the approved file operations."],
    validationPlan: Array.isArray(parsed.validationPlan) ? parsed.validationPlan.filter((item): item is string => typeof item === "string").slice(0, 8) : ["Run the repository validation checks.", "Confirm the changed files match the approved proposal."],
    narrative: parseChangeNarrative(parsed.narrative),
    finalSummary: parseChangeSummaryPoints(parsed.finalSummary),
    proposalId: "",
  };
  proposal.proposalId = proposalId(proposal);
  return proposal;
}

export function parseChangeNarrative(value: unknown): ChangeNarrativeBeat[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 4).flatMap((item): ChangeNarrativeBeat[] => {
    if (!item || typeof item !== "object") return [];
    const candidate = item as Record<string, unknown>;
    const stage = candidate.stage;
    const text = sanitizeModelText(candidate.text, 900);
    if (
      (stage !== "context_inspection" && stage !== "proposal_preparation") ||
      !text
    ) return [];
    return [{ stage, text }];
  });
}

export function parseChangeSummaryPoints(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 6).flatMap((item): string[] => {
    const text = sanitizeModelText(item, 700);
    return text ? [text] : [];
  });
}

export function sanitizeModelText(value: unknown, maxLength: number): string {
  if (typeof value !== "string") return "";
  return value
    .trim()
    .slice(0, maxLength)
    .replace(
      /(gh[pousr]_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{12,}|-----BEGIN (?:RSA |EC )?PRIVATE KEY-----|(?:api[_-]?key|access[_-]?token|client[_-]?secret|password)\s*[:=]\s*["'][^"']{8,})/gi,
      "[redacted]",
    );
}

function assertEditablePath(path: string): void {
  if (PROTECTED_PATH.test(path) || PROTECTED_AUTH_FILE.test(path)) {
    throw new ProposalError("protected_file", `Protected files cannot be changed in proposal mode: ${path}`);
  }
}

function parseModelProposal(content: string): ModelProposal {
  try {
    const parsed = parseJsonResponse(content) as ModelProposal;
    if (!parsed || typeof parsed !== "object") throw new Error("not an object");
    return parsed;
  } catch (error) {
    if (error instanceof JsonResponseParseError) {
      throw new ProposalError("malformed_model_response", `The model response was not valid proposal JSON. ${error.message}`);
    }
    throw new ProposalError("malformed_model_response", `The model response was not a JSON object. Received: ${JSON.stringify(content.trim().slice(0, 800))}`);
  }
}

function diffStats(original: string, proposed: string): { addedLines: number; removedLines: number } {
  const originalLines = original.split("\n");
  const proposedLines = proposed.split("\n");
  let prefix = 0;
  while (prefix < originalLines.length && prefix < proposedLines.length && originalLines[prefix] === proposedLines[prefix]) prefix++;
  let suffix = 0;
  while (suffix < originalLines.length - prefix && suffix < proposedLines.length - prefix && originalLines[originalLines.length - suffix - 1] === proposedLines[proposedLines.length - suffix - 1]) suffix++;
  return {
    removedLines: originalLines.length - prefix - suffix,
    addedLines: proposedLines.length - prefix - suffix,
  };
}

function unifiedDiff(path: string, original: string, proposed: string, operation: "create" | "edit"): string {
  const originalLines = original.split("\n");
  const proposedLines = proposed.split("\n");
  const stats = diffStats(original, proposed);
  let prefix = 0;
  while (prefix < originalLines.length && prefix < proposedLines.length && originalLines[prefix] === proposedLines[prefix]) prefix++;
  let suffix = 0;
  while (suffix < originalLines.length - prefix && suffix < proposedLines.length - prefix && originalLines[originalLines.length - suffix - 1] === proposedLines[proposedLines.length - suffix - 1]) suffix++;
  const start = Math.max(0, prefix - 3);
  const originalEnd = Math.min(originalLines.length, originalLines.length - suffix + 3);
  const proposedEnd = Math.min(proposedLines.length, proposedLines.length - suffix + 3);
  const lines = [
    operation === "create" ? "--- /dev/null" : `--- a/${path}`,
    `+++ b/${path}`,
    operation === "create"
      ? `@@ -0,0 +1,${proposedLines.length} @@`
      : `@@ -${start + 1},${Math.max(0, originalEnd - start)} +${start + 1},${Math.max(0, proposedEnd - start)} @@`,
    ...originalLines.slice(start, prefix).map((line) => ` ${line}`),
    ...(operation === "create"
      ? proposedLines.map((line) => `+${line}`)
      : originalLines.slice(prefix, originalLines.length - suffix).map((line) => `-${line}`)),
    ...(operation === "create"
      ? []
      : proposedLines.slice(prefix, proposedLines.length - suffix).map((line) => `+${line}`)),
    ...originalLines.slice(originalLines.length - suffix, originalEnd).map((line) => ` ${line}`),
  ];
  if (!stats.addedLines && !stats.removedLines) throw new ProposalError("invalid_patch", `No diff could be generated for ${path}.`);
  return lines.join("\n");
}

function mapRepositoryError(error: unknown, path?: string): ProposalError {
  if (error instanceof ProposalError) return error;
  if (error instanceof RepositoryError) {
    if (error.code === "rate_limited") return new ProposalError("rate_limited", error.message);
    if (error.code === "permission_denied") return new ProposalError("permission_denied", error.message);
    if (error.code === "file_not_found") return new ProposalError("file_not_found", path ? `File not found: ${path}` : error.message);
    if (error.code === "unsupported_binary") return new ProposalError("binary_file", error.message);
    if (error.code === "too_large") return new ProposalError("too_large", error.message);
    return new ProposalError("service_unavailable", error.message);
  }
  return new ProposalError("service_unavailable", "Repository source retrieval failed. Please retry.");
}

function mapProviderError(error: unknown): ProposalError {
  const message = error instanceof Error ? error.message : "The AI provider failed to generate a proposal.";
  if (/rate limit/i.test(message)) return new ProposalError("rate_limited", message);
  if (/configured|unavailable|timed out/i.test(message)) return new ProposalError("service_unavailable", message);
  return new ProposalError("service_unavailable", message);
}

export function proposalId(proposal: ChangeProposal): string {
  return createHash("sha256").update(proposal.files.map((file) => file.diff).join("\n")).digest("hex").slice(0, 16);
}