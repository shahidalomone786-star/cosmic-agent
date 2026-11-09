import type { AiProvider } from "../ai/ai-provider";
import { parseChangeNarrative, parseChangeSummaryPoints, type ChangeProposal, type ChangeProposalFile } from "../ai/change-proposal";
import { ProposalError } from "../ai/proposal-error";
import { JsonResponseParseError, parseJsonResponse, redactJsonDiagnostic } from "../ai/json-response";
import { workspaceProposalId, inspectWorkspace, readWorkspaceFile, safeWorkspaceRelative, type WorkspaceInspection } from "./local-workspace";
import { logger } from "../lib/logger";

type ModelLocalProposal = {
  summary?: unknown;
  explanation?: unknown;
  risk?: unknown;
  plan?: unknown;
  validationPlan?: unknown;
  narrative?: unknown;
  finalSummary?: unknown;
  files?: unknown;
};

export const LOCAL_PROPOSAL_RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    summary: { type: "STRING" },
    explanation: { type: "STRING" },
    risk: { type: "STRING", enum: ["LOW", "MEDIUM", "HIGH"] },
    plan: { type: "ARRAY", items: { type: "STRING" } },
    validationPlan: { type: "ARRAY", items: { type: "STRING" } },
    narrative: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          stage: { type: "STRING", enum: ["context_inspection", "proposal_preparation"] },
          text: { type: "STRING" },
        },
        required: ["stage", "text"],
      },
    },
    finalSummary: { type: "ARRAY", items: { type: "STRING" } },
    files: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          path: { type: "STRING" },
          fromPath: { type: "STRING" },
          operation: { type: "STRING", enum: ["create", "edit", "delete", "rename", "directory_create"] },
          proposedCode: { type: "STRING" },
          explanation: { type: "STRING" },
        },
        required: ["path", "operation", "proposedCode", "explanation"],
      },
    },
  },
  required: ["summary", "explanation", "risk", "plan", "validationPlan", "files"],
} satisfies Record<string, unknown>;

const MAX_FILES = 20;
const PROTECTED_PATH = /(^|\/)(\.env(?:\..*)?|\.git|node_modules|credentials?|secrets?)(\/|$)|(^|\/).*?\.(pem|key|p12|pfx|crt)$/i;
const SECRET_LIKE = /(gh[pousr]_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{12,}|-----BEGIN (?:RSA |EC )?PRIVATE KEY-----|(?:api[_-]?key|access[_-]?token|client[_-]?secret|password)\s*[:=]\s*["'][^"']{8,})/i;

export type LocalProposalResult = {
  proposal: ChangeProposal;
  inspection: WorkspaceInspection;
};

export function reviewLocalProposal(proposal: ChangeProposal, inspection: WorkspaceInspection): { approved: boolean } {
  const readable = new Set(inspection.filesRead);
  const approved = proposal.files.length > 0 && proposal.files.every((file) =>
    file.operation === "create" || file.operation === "directory_create" || readable.has(file.path) || (file.fromPath ? readable.has(file.fromPath) : false),
  );
  return { approved };
}

export function validateLocalProposal(proposal: ChangeProposal): { approved: boolean } {
  return {
    approved: proposal.files.length > 0
      && proposal.files.every((file) => !/\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|tar|woff2?|mp[34-9]|exe|dll|so|dylib)$/i.test(file.path)),
  };
}

export async function createLocalProposal(
  provider: AiProvider,
  model: string,
  userId: string,
  projectId: string,
  request: string,
  requestedPaths: string[] = [],
  previousErrors: string[] = [],
  maxOutputTokens?: number,
  additionalInstructions?: string,
  signal?: AbortSignal,
): Promise<LocalProposalResult> {
  const inspection = await inspectWorkspace(userId, projectId, requestedPaths, request);
  if (signal?.aborted) throw new Error("The Ruflo parent runtime deadline was reached.");
  const prompt = [
    "You are generating a LOCAL FILE PROPOSAL for a private workspace.",
    "Output exactly one compact JSON object and nothing else.",
    "No markdown/code fences, prose outside JSON, ellipses (...), or text before or after the JSON object.",
    "Use only the workspace context below. Preserve unrelated content.",
    "Select the smallest relevant set of files. Existing files may be edited or deleted.",
    "Operations: create (new text file with complete proposedCode), edit (complete replacement), delete (empty proposedCode), rename (empty proposedCode plus fromPath), directory_create (empty proposedCode).",
    "For rename, path is the destination and fromPath is the existing source.",
    "Never touch authentication, secrets, credentials, environment files, keys, certificates, node_modules, or .git.",
    "Never include credentials, tokens, passwords, or private keys.",
    "Every operation must be physically applicable after approval. Do not claim anything was applied.",
    "Include concise, first-person user-facing progress updates in the JSON narrative array for context_inspection and proposal_preparation. Ground them only in the supplied files and proposal; this is not private chain-of-thought.",
    "Include finalSummary as 2-6 specific points describing proposed paths and behavior. Do not claim validation completed.",
    "All existing required fields must be present. Keep summary, explanation, plans, and per-file explanations concise; keep proposedCode complete.",
    `REQUEST\n${request.trim().slice(0, 2_000)}`,
    ...(additionalInstructions?.trim()
      ? [`ADDITIONAL IMPLEMENTATION INSTRUCTIONS\n${additionalInstructions.trim()}`]
      : []),
    `PREVIOUS VALIDATION ERRORS\n${previousErrors.slice(-5).join("\n") || "(none)"}`,
    `WORKSPACE CONTEXT\n${inspection.context}`,
  ].join("\n\n");
  let response;
  try {
    response = await provider.chat({
      model,
      messages: [{ role: "system", content: prompt }, { role: "user", content: `Prepare the approval-gated proposal for: ${request.trim()}` }],
      temperature: 0.1,
      maxOutputTokens,
      signal,
      ...(provider.id === "gemini"
        ? {
            structuredOutput: {
              mimeType: "application/json" as const,
              schema: LOCAL_PROPOSAL_RESPONSE_SCHEMA,
            },
          }
        : {}),
    });
  } catch (error) {
    throw new ProposalError("service_unavailable", error instanceof Error ? error.message : "The AI provider could not prepare a local proposal.");
  }
  if (signal?.aborted) throw new Error("The Ruflo parent runtime deadline was reached.");
  const rawResponseSnippet = response.content.slice(0, 4_000);
  let parsed: ModelLocalProposal;
  try {
    parsed = parseProposal(response.content);
  } catch (error) {
    const message = error instanceof Error ? error.message : "The local proposal response could not be parsed.";
    logger.warn({
      provider: response.provider,
      model: response.model,
      rawResponse: redactJsonDiagnostic(rawResponseSnippet),
    }, "Ruflo local proposal response parsing failed");
    throw new ProposalError("malformed_model_response", message);
  }
  const modelFiles = Array.isArray(parsed.files) ? parsed.files : [];
  if (!modelFiles.length || modelFiles.length > MAX_FILES) throw new ProposalError("malformed_model_response", "The model returned no usable local file operations.");
  const knownFiles = new Set(inspection.filesRead);
  const files: ChangeProposalFile[] = [];
  for (const item of modelFiles) {
    if (!item || typeof item !== "object") throw new ProposalError("malformed_model_response", "A local file operation was malformed.");
    const candidate = item as Record<string, unknown>;
    const path = typeof candidate.path === "string" ? candidate.path.trim() : "";
    const operation = candidate.operation === "create" || candidate.operation === "edit" || candidate.operation === "delete" || candidate.operation === "rename" || candidate.operation === "directory_create"
      ? candidate.operation
      : undefined;
    const fromPath = typeof candidate.fromPath === "string" ? candidate.fromPath.trim() : undefined;
    const proposedCode = typeof candidate.proposedCode === "string" ? candidate.proposedCode : "";
    const explanation = typeof candidate.explanation === "string" && candidate.explanation.trim() ? candidate.explanation.trim() : "Focused change required by the request.";
    if (!path || !operation) throw new ProposalError("malformed_model_response", "Every local operation needs a path and supported operation.");
    const safePath = safeEditablePath(path);
    const safeFromPath = fromPath ? safeEditablePath(fromPath) : undefined;
    if (safePath.toLowerCase() === "index.htm") {
      throw new ProposalError("invalid_patch", "Use index.html for the workspace entry point; index.htm is not a supported preview entry.");
    }
    if ((operation === "edit" || operation === "delete") && !knownFiles.has(safePath)) throw new ProposalError("insufficient_context", `The model targeted an unread file: ${safePath}`);
    if (operation === "rename" && (!safeFromPath || !knownFiles.has(safeFromPath))) throw new ProposalError("insufficient_context", `The rename source was not read: ${safeFromPath ?? safePath}`);
    if (operation !== "rename" && safeFromPath) throw new ProposalError("invalid_patch", `Only rename operations may specify fromPath: ${safePath}`);
    if (SECRET_LIKE.test(proposedCode)) throw new ProposalError("protected_file", `The proposal contains credential-like content and was rejected: ${safePath}`);
    let originalCode = "";
    let exists = false;
    const source = operation === "rename" ? safeFromPath! : safePath;
    try {
      originalCode = (await readWorkspaceFile(userId, projectId, source)).content;
      exists = true;
    } catch {
      exists = false;
    }
    if ((operation === "create" || operation === "directory_create") && exists) throw new ProposalError("invalid_patch", `The new path already exists: ${safePath}`);
    if ((operation === "edit" || operation === "delete" || operation === "rename") && !exists) throw new ProposalError("file_not_found", `The source file was not found: ${source}`);
    if (operation === "rename") {
      try {
        await readWorkspaceFile(userId, projectId, safePath);
        throw new ProposalError("invalid_patch", `The rename destination already exists: ${safePath}`);
      } catch (error) {
        if (error instanceof ProposalError) throw error;
      }
    }
    if ((operation === "edit" || operation === "create") && originalCode === proposedCode) throw new ProposalError("invalid_patch", `The proposal does not change ${safePath}.`);
    const targetCode = operation === "edit" || operation === "create" ? proposedCode : "";
    const stats = operation === "delete" ? { addedLines: 0, removedLines: lineCount(originalCode) } : operation === "edit" || operation === "create" ? changeStats(originalCode, targetCode) : { addedLines: 0, removedLines: 0 };
    files.push({
      path: safePath,
      fromPath: safeFromPath,
      operation,
      language: operation === "directory_create" ? "directory" : languageFor(safePath),
      originalCode,
      proposedCode: targetCode,
      diff: localDiff(safePath, safeFromPath, originalCode, targetCode, operation),
      explanation,
      ...stats,
    });
  }
  const proposal: ChangeProposal = {
    proposalId: "",
    status: "proposal",
    summary: stringValue(parsed.summary, "Proposed local workspace change"),
    explanation: stringValue(parsed.explanation, "Review the bounded local diff before approval. Nothing has been written."),
    risk: parsed.risk === "HIGH" || parsed.risk === "MEDIUM" ? parsed.risk : "LOW",
    files,
    affectedFiles: [...new Set(files.flatMap((file) => file.fromPath ? [file.fromPath, file.path] : [file.path]))],
    addedLines: files.reduce((total, file) => total + file.addedLines, 0),
    removedLines: files.reduce((total, file) => total + file.removedLines, 0),
    plan: stringArray(parsed.plan, ["Inspect the workspace structure and relevant entry points.", "Apply only the approved file operations."]),
    validationPlan: stringArray(parsed.validationPlan, ["Run bounded local type and build checks.", "Confirm the final workspace matches the approved operations."]),
    narrative: parseChangeNarrative(parsed.narrative),
    finalSummary: parseChangeSummaryPoints(parsed.finalSummary),
  };
  proposal.proposalId = workspaceProposalId(files, `${userId}:${projectId}`);
  return { proposal, inspection };
}

function safeEditablePath(value: string): string {
  const safe = safeWorkspaceRelative(value);
  if (PROTECTED_PATH.test(safe)) throw new ProposalError("protected_file", `Protected files cannot be changed: ${safe}`);
  return safe;
}

function parseProposal(content: string): ModelLocalProposal {
  try {
    const parsed = parseJsonResponse(content) as ModelLocalProposal;
    if (!parsed || typeof parsed !== "object") throw new Error("not an object");
    return parsed;
  } catch (error) {
    if (error instanceof JsonResponseParseError) throw error;
    throw new JsonResponseParseError("The local proposal response was not a JSON object.", content);
  }
}

function stringValue(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, 500) : fallback;
}

function stringArray(value: unknown, fallback: string[]): string[] {
  const values = Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && Boolean(item.trim())).map((item) => item.trim().slice(0, 300)).slice(0, 8) : [];
  return values.length ? values : fallback;
}

function languageFor(filePath: string): string {
  const extension = filePath.split(".").pop()?.toLowerCase();
  return ({ ts: "typescript", tsx: "typescriptreact", js: "javascript", jsx: "javascriptreact", mjs: "javascript", css: "css", html: "html", json: "json", md: "markdown" } as Record<string, string>)[extension ?? ""] ?? "text";
}

function lineCount(value: string): number {
  return value ? value.split("\n").length : 0;
}

function changeStats(original: string, proposed: string): { addedLines: number; removedLines: number } {
  const oldLines = original.split("\n");
  const newLines = proposed.split("\n");
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix++;
  let suffix = 0;
  while (suffix < oldLines.length - prefix && suffix < newLines.length - prefix && oldLines[oldLines.length - suffix - 1] === newLines[newLines.length - suffix - 1]) suffix++;
  return { removedLines: oldLines.length - prefix - suffix, addedLines: newLines.length - prefix - suffix };
}

function localDiff(path: string, fromPath: string | undefined, original: string, proposed: string, operation: ChangeProposalFile["operation"]): string {
  if (operation === "rename") return `--- a/${fromPath}\n+++ b/${path}\n@@ rename @@\n`;
  if (operation === "directory_create") return `--- /dev/null\n+++ b/${path}/\n@@ directory create @@\n+`;
  const oldLines = original.split("\n");
  const newLines = proposed.split("\n");
  if (operation === "create") return [`--- /dev/null`, `+++ b/${path}`, `@@ -0,0 +1,${newLines.length} @@`, ...newLines.map((line) => `+${line}`)].join("\n");
  if (operation === "delete") return [`--- a/${path}`, `+++ /dev/null`, `@@ delete @@`, ...oldLines.map((line) => `-${line}`)].join("\n");
  return [`--- a/${path}`, `+++ b/${path}`, "@@ change @@", ...oldLines.map((line) => `-${line}`), ...newLines.map((line) => `+${line}`)].join("\n");
}