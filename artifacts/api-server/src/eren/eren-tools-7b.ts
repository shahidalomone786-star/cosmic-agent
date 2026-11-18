import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import * as https from "node:https";
import { spawnSync } from "node:child_process";
import dns from "node:dns/promises";
import { existsSync, promises as fs } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { redactIndependentAgentText } from "../independent-agent/security";
import { defaultErenGeminiClient } from "./eren-gemini-client";
import { createErenPreviewHttpHandler, createErenPreviewToken } from "./eren-preview";
import type { ErenChangedFile, ErenLoopConfig, ErenSessionState } from "./eren-types";
import { getUndoManifest, recordUndoBaselineBeforeChange, sha256Text } from "./eren-undo";
import {
  assertWorkspacePath,
  ensureWorkspace,
  listWorkspace,
  readWorkspaceFile,
  workspacePath,
  writeWorkspaceFile,
} from "../workspace/local-workspace";

const requireFromHere = createRequire(import.meta.url);

export const EREN_MAX_WEB_FETCH_CALLS = 10;
export const EREN_MAX_WEB_SEARCH_CALLS = 5;
export const EREN_MAX_ASK_USER_CALLS = 2;
export const EREN_NOTES_MAX_BYTES = 8_192;
export const EREN_WEB_FETCH_MAX_BYTES = 1_048_576; // 1 MB
export const EREN_WEB_FETCH_TIMEOUT_MS = 10_000;
export const EREN_DIAGNOSTICS_CAP = 50;
export const EREN_PREVIEW_INTERACT_MAX_STEPS = 15;

export interface ErenSharedToolHelpers {
  protectedPathPattern: RegExp;
  assertErenSafePath: (input: unknown) => string;
  assertNotBinaryFile: (filePath: string, buffer?: Buffer) => void;
  fileExistsOnDisk: (workspaceOwnerId: string, projectId: string, safePath: string) => Promise<boolean>;
  countOccurrences: (haystack: string, needle: string) => number;
  findNearestMatchingLines: (fileContent: string, oldString: string, maxContextLines?: number) => string;
  buildUnifiedDiff: (
    filePath: string,
    beforeText: string | null,
    afterText: string | null,
  ) => { diff: string; addedLines: number; removedLines: number };
  recordChangedFileOnSession: (session: ErenSessionState, entry: ErenChangedFile) => void;
  buildSecretFreeCheckEnv: () => NodeJS.ProcessEnv;
  runFixedProcess: (
    executable: string,
    args: string[],
    cwd: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ) => Promise<{
    ok: boolean;
    exitCode: number;
    durationMs: number;
    stdout: string;
    stderr: string;
    timedOut: boolean;
  }>;
}

/**
 * Compact Gemini FunctionDeclarations for EREN 7B (11 declarations covering 10 capabilities).
 * Descriptions are intentionally terse to stay well below the +2.5K token overhead budget.
 */
export const EREN_7B_FUNCTION_DECLARATIONS = [
  {
    name: "multi_edit",
    description: "Atomically apply exact replacements across read files; all succeed or none write.",
    parameters: {
      type: "OBJECT",
      properties: {
        edits: {
          type: "ARRAY",
          description: "Exact replacements to apply.",
          items: {
            type: "OBJECT",
            properties: {
              path: { type: "STRING", description: "Workspace path." },
              old_string: { type: "STRING", description: "Unique existing snippet." },
              new_string: { type: "STRING", description: "Replacement text." },
            },
            required: ["path", "old_string", "new_string"],
          },
        },
      },
      required: ["edits"],
    },
  },
  {
    name: "code_outline",
    description: "List symbols and 1-based line ranges in a file before reading slices.",
    parameters: {
      type: "OBJECT",
      properties: {
        path: { type: "STRING", description: "Workspace file path." },
      },
      required: ["path"],
    },
  },
  {
    name: "find_references",
    description: "Find bounded symbol references (file:line:col) across workspace files.",
    parameters: {
      type: "OBJECT",
      properties: {
        symbol: { type: "STRING", description: "Symbol identifier to match." },
        path: { type: "STRING", description: "Optional directory or file prefix." },
      },
      required: ["symbol"],
    },
  },
  {
    name: "get_diagnostics",
    description: "Run typecheck/lint/test checks and return up to 50 deduped file:line:col:message errors.",
    parameters: {
      type: "OBJECT",
      properties: {
        timeout_ms: { type: "INTEGER", description: "Optional timeout ms (default 30000)." },
      },
    },
  },
  {
    name: "review_changes",
    description: "Return cumulative diff and per-file stats for this run against the undo checkpoint.",
    parameters: {
      type: "OBJECT",
      properties: {},
    },
  },
  {
    name: "git_inspect",
    description: "Read-only git status, diff, log, show, or blame inside project.",
    parameters: {
      type: "OBJECT",
      properties: {
        action: { type: "STRING", enum: ["status", "diff", "log", "show", "blame"], description: "Inspect subcommand." },
        ref: { type: "STRING", description: "Optional commit/ref for show/diff/log." },
        path: { type: "STRING", description: "Optional project path." },
      },
      required: ["action"],
    },
  },
  {
    name: "web_fetch",
    description: "Fetch a public https URL (1MB/10s cap); returns untrusted text content.",
    parameters: {
      type: "OBJECT",
      properties: {
        url: { type: "STRING", description: "Public https:// URL." },
      },
      required: ["url"],
    },
  },
  {
    name: "web_search",
    description: "Search the public web via grounded search; returns answer and source URLs.",
    parameters: {
      type: "OBJECT",
      properties: {
        query: { type: "STRING", description: "Search query." },
      },
      required: ["query"],
    },
  },
  {
    name: "ask_user",
    description: "Pause run for a user answer (max 2/run). Use only if ambiguity blocks progress.",
    parameters: {
      type: "OBJECT",
      properties: {
        question: { type: "STRING", description: "Short clear question." },
        options: {
          type: "ARRAY",
          description: "Optional quick choices (2-4 items).",
          items: { type: "STRING" },
        },
      },
      required: ["question"],
    },
  },
  {
    name: "update_project_notes",
    description: "Create or update a ## section in root EREN.md (8KB cap).",
    parameters: {
      type: "OBJECT",
      properties: {
        section: { type: "STRING", description: "Section heading." },
        text: { type: "STRING", description: "Markdown section body." },
      },
      required: ["section", "text"],
    },
  },
  {
    name: "preview_interact",
    description: "Drive local preview UI in headless browser (max 15 steps: click, type, press, wait_for, assert_text, set_viewport, screenshot).",
    parameters: {
      type: "OBJECT",
      properties: {
        path: { type: "STRING", description: "Entry HTML path (default index.html)." },
        steps: {
          type: "ARRAY",
          description: "Ordered browser steps (max 15).",
          items: {
            type: "OBJECT",
            properties: {
              action: {
                type: "STRING",
                enum: ["click", "type", "press", "wait_for", "assert_text", "set_viewport", "screenshot"],
                description: "Step action.",
              },
              selector: { type: "STRING", description: "CSS selector." },
              text: { type: "STRING", description: "Text to type/assert." },
              key: { type: "STRING", description: "Key for press." },
              ms: { type: "INTEGER", description: "Wait duration ms." },
              width: { type: "INTEGER", description: "Viewport width." },
              height: { type: "INTEGER", description: "Viewport height." },
            },
            required: ["action"],
          },
        },
      },
      required: ["steps"],
    },
  },
] as const;

export function isEren7bMutatingTool(toolName: string): boolean {
  return toolName === "multi_edit" || toolName === "update_project_notes";
}

// ============================================================================
// 1. multi_edit (atomic cross-file exact edits, single checkpoint per file)
// ============================================================================
export async function executeMultiEdit(input: {
  session: ErenSessionState;
  readSet: Set<string>;
  args: Record<string, unknown>;
  config?: ErenLoopConfig;
  helpers: ErenSharedToolHelpers;
  onEvent?: (
    type: "file_changed" | "check_completed" | "plan_updated",
    message: string,
    extra?: Record<string, unknown>,
  ) => void;
}): Promise<Record<string, unknown>> {
  const { session, readSet, args, config, helpers, onEvent } = input;
  const rawEdits = args.edits;
  if (!Array.isArray(rawEdits) || rawEdits.length === 0) {
    throw new Error("multi_edit requires a non-empty 'edits' array.");
  }
  if (rawEdits.length > 30) {
    throw new Error("multi_edit supports at most 30 edits per call.");
  }

  type NormalizedEdit = { index: number; path: string; oldString: string; newString: string };
  const edits: NormalizedEdit[] = [];
  for (let i = 0; i < rawEdits.length; i += 1) {
    const item = rawEdits[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`multi_edit failed at edit[${i}]: expected an object.`);
    }
    const rec = item as Record<string, unknown>;
    const safePath = helpers.assertErenSafePath(rec.path);
    helpers.assertNotBinaryFile(safePath);
    const oldString = typeof rec.old_string === "string" ? rec.old_string : "";
    const newString = typeof rec.new_string === "string" ? rec.new_string : "";
    if (!oldString) {
      throw new Error(`multi_edit failed at edit[${i}] ('${safePath}'): old_string must be non-empty.`);
    }
    edits.push({ index: i, path: safePath, oldString, newString });
  }

  // Phase 1: Validate every file exists, was read in this run, and apply all edits in memory
  const originalByPath = new Map<string, string>();
  const workingByPath = new Map<string, string>();

  for (const edit of edits) {
    if (!workingByPath.has(edit.path)) {
      const exists = await helpers.fileExistsOnDisk(
        session.workspaceOwnerId,
        session.projectId,
        edit.path,
      );
      if (!exists) {
        throw new Error(
          `multi_edit aborted atomically at edit[${edit.index}]: file '${edit.path}' does not exist.`,
        );
      }
      if (!readSet.has(edit.path)) {
        throw new Error(
          `multi_edit aborted atomically at edit[${edit.index}]: '${edit.path}' has not been read via read_file in this run.`,
        );
      }
      const file = await readWorkspaceFile(
        session.workspaceOwnerId,
        session.projectId,
        edit.path,
      );
      helpers.assertNotBinaryFile(edit.path, Buffer.from(file.content, "utf8"));
      originalByPath.set(edit.path, file.content);
      workingByPath.set(edit.path, file.content);
    }

    const currentText = workingByPath.get(edit.path)!;
    const occurrences = helpers.countOccurrences(currentText, edit.oldString);
    if (occurrences === 0) {
      const nearest = helpers.findNearestMatchingLines(currentText, edit.oldString);
      throw new Error(
        `multi_edit aborted atomically at edit[${edit.index}] ('${edit.path}'): old_string not found.\nNearest matching lines:\n${nearest}`,
      );
    }
    if (occurrences > 1) {
      throw new Error(
        `multi_edit aborted atomically at edit[${edit.index}] ('${edit.path}'): old_string matched ${occurrences} times (must match once).`,
      );
    }
    workingByPath.set(edit.path, currentText.replace(edit.oldString, () => edit.newString));
  }

  // Phase 2: All edits validated cleanly! Record one undo baseline per unique file, then write.
  const touchedPaths = Array.from(workingByPath.keys());
  const baselines = new Map<string, Awaited<ReturnType<typeof recordUndoBaselineBeforeChange>>>();
  for (const filePath of touchedPaths) {
    const baseline = await recordUndoBaselineBeforeChange({
      sessionId: session.id,
      ownerId: session.ownerId,
      workspaceOwnerId: session.workspaceOwnerId,
      projectId: session.projectId,
      relativePath: filePath,
      maxUndoFiles: config?.maxUndoFiles,
      maxUndoBytes: config?.maxUndoBytes,
    });
    baselines.set(filePath, baseline);
  }

  let totalAddedLines = 0;
  let totalRemovedLines = 0;
  const editedFiles: Array<{ path: string; addedLines: number; removedLines: number }> = [];

  for (const filePath of touchedPaths) {
    const beforeContent = originalByPath.get(filePath)!;
    const afterContent = workingByPath.get(filePath)!;
    const baseline = baselines.get(filePath)!;

    await writeWorkspaceFile(
      session.workspaceOwnerId,
      session.projectId,
      filePath,
      afterContent,
    );
    readSet.add(filePath);
    if (!session.readFilesInRun.includes(filePath)) {
      session.readFilesInRun.push(filePath);
    }

    const diffMeta = helpers.buildUnifiedDiff(filePath, beforeContent, afterContent);
    totalAddedLines += diffMeta.addedLines;
    totalRemovedLines += diffMeta.removedLines;
    editedFiles.push({
      path: filePath,
      addedLines: diffMeta.addedLines,
      removedLines: diffMeta.removedLines,
    });

    helpers.recordChangedFileOnSession(session, {
      path: filePath,
      operation: baseline.existed ? "edit" : "create",
      beforeSha256: baseline.sha256,
      afterSha256: sha256Text(afterContent),
      diff: diffMeta.diff,
      addedLines: diffMeta.addedLines,
      removedLines: diffMeta.removedLines,
      updatedAt: new Date().toISOString(),
    });
    onEvent?.("file_changed", `Edited ${filePath}`, {
      filePath,
      operation: "edit",
      diff: diffMeta.diff,
      addedLines: diffMeta.addedLines,
      removedLines: diffMeta.removedLines,
    });
  }

  return {
    ok: true,
    editCount: edits.length,
    fileCount: touchedPaths.length,
    editedFiles,
    totalAddedLines,
    totalRemovedLines,
  };
}

// ============================================================================
// 2a. code_outline(path) - TS Compiler API for TS/JS + regex fallback
// ============================================================================
interface OutlineSymbol {
  name: string;
  kind: string;
  startLine: number;
  endLine: number;
  signature?: string;
}

function loadTypeScriptCompiler(): typeof import("typescript") | null {
  try {
    return requireFromHere("typescript") as typeof import("typescript");
  } catch {
    try {
      const workspaceTs = path.resolve(process.cwd(), "node_modules/typescript/lib/typescript.js");
      if (existsSync(workspaceTs)) {
        return requireFromHere(workspaceTs) as typeof import("typescript");
      }
      const rootTs = "/app/applet/node_modules/typescript/lib/typescript.js";
      if (existsSync(rootTs)) {
        return requireFromHere(rootTs) as typeof import("typescript");
      }
    } catch {
      // fallback to regex outline
    }
    return null;
  }
}

export function extractOutlineWithTypeScript(filePath: string, content: string): OutlineSymbol[] | null {
  const ts = loadTypeScriptCompiler();
  if (!ts) return null;

  const ext = path.extname(filePath).toLowerCase();
  const scriptKind =
    ext === ".tsx"
      ? ts.ScriptKind.TSX
      : ext === ".jsx"
        ? ts.ScriptKind.JSX
        : ext === ".js" || ext === ".mjs" || ext === ".cjs"
          ? ts.ScriptKind.JS
          : ts.ScriptKind.TS;

  const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, scriptKind);
  const symbols: OutlineSymbol[] = [];
  const lines = content.split("\n");

  const getLine = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const firstLineSig = (startLine: number) =>
    (lines[startLine - 1] ?? "").trim().replace(/\s+/g, " ").slice(0, 100);

  const pushSym = (name: string, kind: string, node: import("typescript").Node) => {
    if (!name || symbols.length >= 250) return;
    const startLine = getLine(node.getStart(sf));
    const endLine = getLine(node.getEnd());
    symbols.push({
      name,
      kind,
      startLine,
      endLine,
      signature: firstLineSig(startLine),
    });
  };

  const visit = (node: import("typescript").Node) => {
    if (symbols.length >= 250) return;
    if (ts.isFunctionDeclaration(node) && node.name) {
      pushSym(node.name.text, "function", node);
    } else if (ts.isClassDeclaration(node) && node.name) {
      pushSym(node.name.text, "class", node);
      for (const member of node.members) {
        if (ts.isMethodDeclaration(member) && member.name) {
          pushSym(`${node.name.text}.${member.name.getText(sf)}`, "method", member);
        }
      }
      return;
    } else if (ts.isInterfaceDeclaration(node)) {
      pushSym(node.name.text, "interface", node);
    } else if (ts.isTypeAliasDeclaration(node)) {
      pushSym(node.name.text, "type", node);
    } else if (ts.isEnumDeclaration(node)) {
      pushSym(node.name.text, "enum", node);
    } else if (ts.isVariableStatement(node)) {
      for (const decl of node.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) {
          const isExported = Boolean(
            node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword),
          );
          const init = decl.initializer;
          const isFnLike = Boolean(init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init)));
          if (isExported || isFnLike) {
            pushSym(decl.name.text, isFnLike ? "function" : "const", node);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return symbols;
}

export function extractOutlineFallback(filePath: string, content: string): OutlineSymbol[] {
  const lines = content.split("\n");
  const ext = path.extname(filePath).toLowerCase();
  const symbols: OutlineSymbol[] = [];

  const patterns: Array<{ re: RegExp; kind: string }> =
    ext === ".py"
      ? [
          { re: /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/, kind: "function" },
          { re: /^\s*class\s+([A-Za-z_]\w*)/, kind: "class" },
        ]
      : ext === ".go"
        ? [
            { re: /^func\s+(?:\([^)]+\)\s*)?([A-Za-z_]\w*)/, kind: "function" },
            { re: /^type\s+([A-Za-z_]\w*)\s+(?:struct|interface)/, kind: "type" },
          ]
        : ext === ".rs"
          ? [
              { re: /^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/, kind: "function" },
              { re: /^\s*(?:pub\s+)?(?:struct|enum|trait)\s+([A-Za-z_]\w*)/, kind: "type" },
            ]
          : ext === ".css" || ext === ".scss"
            ? [{ re: /^([.#@][A-Za-z0-9_-][^{]*)\{/, kind: "selector" }]
            : ext === ".md" || ext === ".markdown"
              ? [{ re: /^(#{1,4}\s+.+?)\s*$/, kind: "heading" }]
              : [
                  { re: /^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/, kind: "function" },
                  { re: /^\s*(?:export\s+)?class\s+([A-Za-z_$][\w$]*)/, kind: "class" },
                  { re: /^\s*(?:export\s+)?(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/, kind: "type" },
                  { re: /^\s*(?:export\s+)?(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=/, kind: "const" },
                ];

  for (let i = 0; i < lines.length && symbols.length < 250; i += 1) {
    const line = lines[i];
    for (const p of patterns) {
      const m = line.match(p.re);
      if (m && m[1]) {
        symbols.push({
          name: m[1].trim().slice(0, 80),
          kind: p.kind,
          startLine: i + 1,
          endLine: i + 1,
          signature: line.trim().slice(0, 100),
        });
        break;
      }
    }
  }
  return symbols;
}

export async function executeCodeOutline(input: {
  session: ErenSessionState;
  args: Record<string, unknown>;
  helpers: ErenSharedToolHelpers;
}): Promise<Record<string, unknown>> {
  const safePath = input.helpers.assertErenSafePath(input.args.path);
  input.helpers.assertNotBinaryFile(safePath);
  const file = await readWorkspaceFile(
    input.session.workspaceOwnerId,
    input.session.projectId,
    safePath,
  );
  input.helpers.assertNotBinaryFile(safePath, Buffer.from(file.content, "utf8"));

  const ext = path.extname(safePath).toLowerCase();
  const isTsJs = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"].includes(ext);
  let symbols: OutlineSymbol[] | null = null;
  let parser = "regex";
  if (isTsJs) {
    symbols = extractOutlineWithTypeScript(safePath, file.content);
    if (symbols) parser = "typescript";
  }
  if (!symbols) {
    symbols = extractOutlineFallback(safePath, file.content);
  }

  return {
    ok: true,
    path: safePath,
    parser,
    totalLines: file.content.split("\n").length,
    symbolCount: symbols.length,
    symbols: symbols.slice(0, 200),
    truncated: symbols.length > 200,
  };
}

// ============================================================================
// 2b. find_references(symbol, path?)
// ============================================================================
function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export async function executeFindReferences(input: {
  session: ErenSessionState;
  args: Record<string, unknown>;
  helpers: ErenSharedToolHelpers;
}): Promise<Record<string, unknown>> {
  const symbol = typeof input.args.symbol === "string" ? input.args.symbol.trim() : "";
  if (!symbol || symbol.length > 160) {
    throw new Error("find_references requires a non-empty symbol (<= 160 chars).");
  }
  const filterPath =
    typeof input.args.path === "string" && input.args.path.trim() && input.args.path.trim() !== "."
      ? input.helpers.assertErenSafePath(input.args.path)
      : "";

  const MAX_FILES_TO_SCAN = 1000;
  const candidateFiles: Array<{ path: string; size?: number }> = [];

  if (filterPath) {
    // Check if filterPath is a single file vs directory
    const root = await ensureWorkspace(input.session.workspaceOwnerId, input.session.projectId);
    const absTarget = await assertWorkspacePath(root, filterPath, true).catch(() => null);
    const targetStat = absTarget ? await fs.stat(absTarget).catch(() => null) : null;
    if (targetStat?.isFile()) {
      candidateFiles.push({ path: filterPath, size: targetStat.size });
    } else if (targetStat?.isDirectory()) {
      const walk = async (rel: string): Promise<void> => {
        if (candidateFiles.length >= MAX_FILES_TO_SCAN) return;
        const entries = await listWorkspace(
          input.session.workspaceOwnerId,
          input.session.projectId,
          rel,
        );
        for (const entry of entries) {
          if (candidateFiles.length >= MAX_FILES_TO_SCAN) break;
          if (input.helpers.protectedPathPattern.test(entry.path)) continue;
          if (entry.type === "directory") {
            await walk(entry.path);
          } else if (entry.type === "file") {
            candidateFiles.push({ path: entry.path, size: entry.size });
          }
        }
      };
      await walk(filterPath);
    }
  } else {
    const walk = async (rel: string): Promise<void> => {
      if (candidateFiles.length >= MAX_FILES_TO_SCAN) return;
      const entries = await listWorkspace(
        input.session.workspaceOwnerId,
        input.session.projectId,
        rel,
      );
      for (const entry of entries) {
        if (candidateFiles.length >= MAX_FILES_TO_SCAN) break;
        if (input.helpers.protectedPathPattern.test(entry.path)) continue;
        if (entry.type === "directory") {
          await walk(entry.path);
        } else if (entry.type === "file") {
          candidateFiles.push({ path: entry.path, size: entry.size });
        }
      }
    };
    await walk("");
  }

  const isSimpleWord = /^[A-Za-z0-9_$]+$/.test(symbol);
  const escaped = escapeRegExp(symbol);
  const matcher = isSimpleWord
    ? new RegExp(`(?<![A-Za-z0-9_$])${escaped}(?![A-Za-z0-9_$])`, "g")
    : new RegExp(escaped, "g");

  const MAX_MATCHES = 50;
  const matches: Array<{ path: string; line: number; col: number; snippet: string }> = [];
  let totalMatches = 0;

  for (const entry of candidateFiles) {
    if (input.helpers.protectedPathPattern.test(entry.path)) continue;
    try {
      input.helpers.assertNotBinaryFile(entry.path);
    } catch {
      continue;
    }
    if ((entry.size ?? 0) > 512_000) continue;

    let content = "";
    try {
      const f = await readWorkspaceFile(
        input.session.workspaceOwnerId,
        input.session.projectId,
        entry.path,
      );
      content = f.content;
    } catch {
      continue;
    }

    const lines = content.split("\n");
    for (let li = 0; li < lines.length; li += 1) {
      const lineText = lines[li];
      if (!lineText.includes(symbol)) continue;
      matcher.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = matcher.exec(lineText)) !== null) {
        totalMatches += 1;
        if (matches.length < MAX_MATCHES) {
          matches.push({
            path: entry.path,
            line: li + 1,
            col: m.index + 1,
            snippet: redactIndependentAgentText(lineText.trim().slice(0, 180)),
          });
        }
        if (m[0].length === 0) break;
      }
    }
  }

  return {
    ok: true,
    symbol,
    matches,
    total_matches: totalMatches,
    truncated: totalMatches > MAX_MATCHES,
  };
}

// ============================================================================
// 3. get_diagnostics()
// ============================================================================
export interface ErenDiagnosticItem {
  file: string;
  line: number;
  col: number;
  message: string;
}

export function parseStructuredDiagnostics(rawOutput: string): ErenDiagnosticItem[] {
  const seen = new Set<string>();
  const out: ErenDiagnosticItem[] = [];
  const pushDiag = (file: string, lineNum: number, colNum: number, message: string) => {
    const cleanFile = file.trim().replaceAll("\\", "/");
    const cleanMsg = redactIndependentAgentText(message.trim()).slice(0, 240);
    if (!cleanFile || !cleanMsg) return;
    const key = `${cleanFile}:${lineNum}:${colNum}:${cleanMsg}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ file: cleanFile, line: lineNum, col: colNum, message: cleanMsg });
  };

  let currentEslintFile = "";
  for (const rawLine of rawOutput.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    if (!line.trim()) continue;

    // 1) tsc style A: src/foo.ts(12,5): error TS2322: Type ...
    const tscParen = line.match(/^(.+?)\((\d+),(\d+)\):\s*(?:error|warning)\s*(?:TS\d+)?:\s*(.+)$/);
    if (tscParen) {
      pushDiag(tscParen[1], Number(tscParen[2]), Number(tscParen[3]), tscParen[4]);
      continue;
    }

    // 2) tsc pretty / standard style B: src/foo.ts:12:5 - error TS2322: ... OR eslint one-liner file:line:col: msg
    const colonStyle = line.match(/^([^:\s][^:]*?):(\d+):(\d+)\s*(?:-\s*(?:error|warning)\s*(?:TS\d+)?:|:)\s*(.+)$/);
    if (colonStyle) {
      pushDiag(colonStyle[1], Number(colonStyle[2]), Number(colonStyle[3]), colonStyle[4]);
      continue;
    }

    // 3) ESLint stylish header + indented line:col
    if (/^(?:\/|[A-Za-z0-9_.-]+\/).*\.(?:[cm]?[jt]sx?|mjs|cjs)$/.test(line.trim())) {
      currentEslintFile = line.trim();
      continue;
    }
    if (currentEslintFile) {
      const eslintLine = line.match(/^\s+(\d+):(\d+)\s+(?:error|warning)\s+(.+?)(?:\s{2,}\S+)?$/);
      if (eslintLine) {
        pushDiag(currentEslintFile, Number(eslintLine[1]), Number(eslintLine[2]), eslintLine[3]);
        continue;
      }
    }

    // 4) Node --check / runtime syntax error: path/file.js:14
    const nodeLine = line.match(/^([^\s:][^:]*\.(?:[cm]?js|ts|tsx|jsx)):(\d+)$/);
    if (nodeLine) {
      pushDiag(nodeLine[1], Number(nodeLine[2]), 1, "Syntax or check error");
    }
  }

  return out;
}

export async function executeGetDiagnostics(input: {
  session: ErenSessionState;
  args: Record<string, unknown>;
  config?: ErenLoopConfig;
  signal?: AbortSignal;
  helpers: ErenSharedToolHelpers;
}): Promise<Record<string, unknown>> {
  const timeoutMs = Math.max(
    1_000,
    Math.min(
      60_000,
      Math.floor(
        typeof input.args.timeout_ms === "number" && Number.isFinite(input.args.timeout_ms)
          ? input.args.timeout_ms
          : input.config?.checkTimeoutMs ?? 30_000,
      ),
    ),
  );
  const root = await ensureWorkspace(input.session.workspaceOwnerId, input.session.projectId);

  let scripts: Record<string, string> = {};
  try {
    const parsedPkg = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
    };
    if (parsedPkg.scripts && typeof parsedPkg.scripts === "object") {
      scripts = parsedPkg.scripts;
    }
  } catch {
    // no package.json
  }

  const runnersExecuted: string[] = [];
  const allCombinedChunks: string[] = [];
  let anyFailed = false;

  const allowedScriptNames = ["typecheck", "lint", "test"] as const;
  for (const scriptName of allowedScriptNames) {
    const cmd = scripts[scriptName];
    if (typeof cmd !== "string" || !cmd.trim()) continue;
    if (/\bgit\s+(commit|push)\b/i.test(cmd)) {
      throw new Error(`Wall 3 violation: script '${scriptName}' attempts git commit/push.`);
    }
    runnersExecuted.push(`npm run ${scriptName}`);
    const res = await input.helpers.runFixedProcess(
      "npm",
      ["run", "--silent", scriptName],
      root,
      timeoutMs,
      input.signal,
    );
    if (!res.ok) anyFailed = true;
    if (res.stdout) allCombinedChunks.push(res.stdout);
    if (res.stderr) allCombinedChunks.push(res.stderr);
  }

  // Fallback to tsc --noEmit or node --check if no typecheck script ran and tsconfig.json exists
  if (!runnersExecuted.includes("npm run typecheck")) {
    const hasTsConfig = await fs
      .lstat(path.join(root, "tsconfig.json"))
      .then(() => true)
      .catch(() => false);
    if (hasTsConfig) {
      const localTsc = path.join(root, "node_modules/.bin/tsc");
      const rootTsc = "/app/applet/node_modules/.bin/tsc";
      const tscBin = existsSync(localTsc) ? localTsc : existsSync(rootTsc) ? rootTsc : "tsc";
      runnersExecuted.push("tsc --noEmit");
      const res = await input.helpers.runFixedProcess(
        tscBin,
        ["--noEmit", "--pretty", "false"],
        root,
        timeoutMs,
        input.signal,
      );
      if (!res.ok) anyFailed = true;
      if (res.stdout) allCombinedChunks.push(res.stdout);
      if (res.stderr) allCombinedChunks.push(res.stderr);
    }
  }

  if (runnersExecuted.length === 0) {
    // Quick syntax check across JS files
    const entries = await listWorkspace(input.session.workspaceOwnerId, input.session.projectId, "");
    const jsEntries = entries
      .filter((e) => e.type === "file" && /\.(?:mjs|cjs|js)$/i.test(e.path) && !input.helpers.protectedPathPattern.test(e.path))
      .slice(0, 40);
    if (jsEntries.length > 0) {
      runnersExecuted.push("node --check");
      for (const jsFile of jsEntries) {
        const res = await input.helpers.runFixedProcess(
          process.execPath,
          ["--check", jsFile.path],
          root,
          8_000,
          input.signal,
        );
        if (!res.ok) {
          anyFailed = true;
          allCombinedChunks.push(`${jsFile.path}:1:1: ${(res.stderr || res.stdout).split("\n")[0]}`);
        }
      }
    }
  }

  const combinedText = allCombinedChunks.join("\n");
  const parsed = parseStructuredDiagnostics(combinedText);
  const dedupedCapped = parsed.slice(0, EREN_DIAGNOSTICS_CAP);
  const lines = dedupedCapped.map((d) => `${d.file}:${d.line}:${d.col}:${d.message}`);

  if (anyFailed && dedupedCapped.length === 0 && combinedText.trim()) {
    lines.push(redactIndependentAgentText(combinedText.trim().split("\n")[0].slice(0, 240)));
  }

  return {
    ok: !anyFailed,
    runners: runnersExecuted,
    errorCount: parsed.length,
    diagnostics: dedupedCapped,
    formatted: lines,
    truncated: parsed.length > EREN_DIAGNOSTICS_CAP,
  };
}

// ============================================================================
// 4. review_changes()
// ============================================================================
export async function executeReviewChanges(input: {
  session: ErenSessionState;
  helpers: ErenSharedToolHelpers;
}): Promise<Record<string, unknown>> {
  const { session, helpers } = input;
  const manifest = await getUndoManifest(session.id, session.ownerId);
  const root = await ensureWorkspace(session.workspaceOwnerId, session.projectId);

  const files: Array<{
    path: string;
    operation: "create" | "edit" | "delete";
    addedLines: number;
    removedLines: number;
    diff: string;
  }> = [];

  if (manifest && Object.keys(manifest.entries).length > 0) {
    for (const [relPath, baseline] of Object.entries(manifest.entries)) {
      let currentContent: string | null = null;
      try {
        currentContent = await fs.readFile(path.join(root, relPath), "utf8");
      } catch {
        currentContent = null;
      }

      if (baseline.existed && baseline.content === currentContent) continue;
      if (!baseline.existed && currentContent === null) continue;

      const op: "create" | "edit" | "delete" = !baseline.existed
        ? "create"
        : currentContent === null
          ? "delete"
          : "edit";
      const diffMeta = helpers.buildUnifiedDiff(relPath, baseline.content, currentContent);
      files.push({
        path: relPath,
        operation: op,
        addedLines: diffMeta.addedLines,
        removedLines: diffMeta.removedLines,
        diff: diffMeta.diff,
      });
    }
  } else {
    for (const cf of session.changedFiles) {
      files.push({
        path: cf.path,
        operation: cf.operation === "rename" ? "edit" : cf.operation,
        addedLines: cf.addedLines ?? 0,
        removedLines: cf.removedLines ?? 0,
        diff: cf.diff ?? "",
      });
    }
  }

  const MAX_PATCH_CHARS = 14_000;
  let patch = files.map((f) => f.diff).filter(Boolean).join("\n\n");
  const truncated = patch.length > MAX_PATCH_CHARS;
  if (truncated) {
    patch = `${patch.slice(0, MAX_PATCH_CHARS)}\n... [patch truncated at ${MAX_PATCH_CHARS} chars]`;
  }

  const totalAdded = files.reduce((sum, f) => sum + f.addedLines, 0);
  const totalRemoved = files.reduce((sum, f) => sum + f.removedLines, 0);

  return {
    ok: true,
    fileCount: files.length,
    totalAdded,
    totalRemoved,
    files: files.map(({ path: p, operation, addedLines, removedLines }) => ({
      path: p,
      operation,
      addedLines,
      removedLines,
    })),
    patch,
    truncated,
  };
}

// ============================================================================
// 5. git_inspect(action, ref?, path?)
// ============================================================================
const SAFE_GIT_REF_REGEX = /^(?!-)[A-Za-z0-9._/~^-]{1,100}$/;

export async function executeGitInspect(input: {
  session: ErenSessionState;
  args: Record<string, unknown>;
  signal?: AbortSignal;
  helpers: ErenSharedToolHelpers;
}): Promise<Record<string, unknown>> {
  const action = typeof input.args.action === "string" ? input.args.action.trim() : "";
  if (!["status", "diff", "log", "show", "blame"].includes(action)) {
    throw new Error("git_inspect action must be one of: status, diff, log, show, blame.");
  }

  const root = await ensureWorkspace(input.session.workspaceOwnerId, input.session.projectId);
  const hasGit = await fs
    .lstat(path.join(root, ".git"))
    .then(() => true)
    .catch(() => false);
  if (!hasGit) {
    return {
      ok: true,
      isGitRepo: false,
      action,
      message: "not a git repo",
      output: "",
    };
  }

  const safePath =
    typeof input.args.path === "string" && input.args.path.trim() && input.args.path.trim() !== "."
      ? input.helpers.assertErenSafePath(input.args.path)
      : undefined;
  const rawRef = typeof input.args.ref === "string" ? input.args.ref.trim() : "";
  if (rawRef && (!SAFE_GIT_REF_REGEX.test(rawRef) || rawRef.includes(".."))) {
    throw new Error(`Invalid git ref '${rawRef}'.`);
  }

  // Hardened read-only git flags: disable fsmonitor, hooks, external diff/textconv, pager, and global config
  const gitBaseArgs = [
    "-c", "core.fsmonitor=false",
    "-c", "core.hooksPath=/dev/null",
    "-c", "diff.external=",
    "-c", "core.pager=cat",
    "-c", "protocol.file.allow=never",
  ];

  let subArgs: string[] = [];
  if (action === "status") {
    subArgs = ["status", "--porcelain=v1", "--branch"];
    if (safePath) subArgs.push("--", safePath);
  } else if (action === "diff") {
    subArgs = ["diff", "--no-ext-diff", "--no-textconv"];
    if (rawRef) subArgs.push(rawRef);
    if (safePath) subArgs.push("--", safePath);
  } else if (action === "log") {
    subArgs = ["log", "-n", "20", "--oneline", "--no-decorate"];
    if (rawRef) subArgs.push(rawRef);
    if (safePath) subArgs.push("--", safePath);
  } else if (action === "show") {
    const targetRef = rawRef || "HEAD";
    subArgs = ["show", "--no-ext-diff", "--no-textconv", "--stat", targetRef];
    if (safePath) subArgs.push("--", safePath);
  } else if (action === "blame") {
    if (!safePath) {
      throw new Error("git_inspect(blame) requires a project-relative 'path'.");
    }
    subArgs = ["blame", "-L", "1,200", ...(rawRef ? [rawRef] : []), "--", safePath];
  }

  const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
  const prevSystem = process.env.GIT_CONFIG_SYSTEM;
  const prevPrompt = process.env.GIT_TERMINAL_PROMPT;
  try {
    // Notice runFixedProcess uses buildSecretFreeCheckEnv(), so we invoke git directly via spawn or pass inline env
    const env = {
      ...input.helpers.buildSecretFreeCheckEnv(),
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      GIT_NO_LAZY_FETCH: "1",
    };

    const { spawn } = await import("node:child_process");
    const startedAt = Date.now();
    const result = await new Promise<{ ok: boolean; exitCode: number; output: string; timedOut: boolean }>(
      (resolve) => {
        const child = spawn("git", [...gitBaseArgs, ...subArgs], {
          cwd: root,
          env,
          shell: false,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
        let buf = "";
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }, 10_000);
        timer.unref();

        const appendChunk = (chunk: Buffer) => {
          if (buf.length < 16_000) {
            buf += redactIndependentAgentText(chunk.toString("utf8")).slice(0, 16_000 - buf.length);
          }
        };
        child.stdout.on("data", appendChunk);
        child.stderr.on("data", appendChunk);
        child.once("error", (err) => {
          clearTimeout(timer);
          resolve({ ok: false, exitCode: 1, output: err.message, timedOut: false });
        });
        child.once("close", (code) => {
          clearTimeout(timer);
          resolve({
            ok: !timedOut && code === 0,
            exitCode: timedOut ? 124 : code ?? 1,
            output: buf.trim(),
            timedOut,
          });
        });
      },
    );

    const truncated = result.output.length >= 16_000;
    return {
      ok: result.ok,
      isGitRepo: true,
      action,
      exitCode: result.exitCode,
      durationMs: Date.now() - startedAt,
      timedOut: result.timedOut,
      output: result.output,
      truncated,
    };
  } finally {
    if (prevGlobal !== undefined) process.env.GIT_CONFIG_GLOBAL = prevGlobal;
    if (prevSystem !== undefined) process.env.GIT_CONFIG_SYSTEM = prevSystem;
    if (prevPrompt !== undefined) process.env.GIT_TERMINAL_PROMPT = prevPrompt;
  }
}

// ============================================================================
// 6. web_fetch(url) - HTTPS only, DNS/IP/redirect SSRF blocking, 1 MB, 10s
// ============================================================================
function ipv4ToInt(ip: string): number {
  const parts = ip.split(".").map((p) => Number.parseInt(p, 10));
  return (((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3]) >>> 0;
}

export function isPublicIpv4(ip: string): boolean {
  if (net.isIPv4(ip) === false) return false;
  const n = ipv4ToInt(ip);
  const inRange = (cidrBase: string, prefixLen: number) => {
    const mask = prefixLen === 0 ? 0 : (~((1 << (32 - prefixLen)) - 1)) >>> 0;
    return (n & mask) === (ipv4ToInt(cidrBase) & mask);
  };
  if (inRange("0.0.0.0", 8)) return false; // Unspecified
  if (inRange("10.0.0.0", 8)) return false; // RFC1918
  if (inRange("100.64.0.0", 10)) return false; // CGNAT
  if (inRange("127.0.0.0", 8)) return false; // Loopback
  if (inRange("169.254.0.0", 16)) return false; // Link-local & cloud metadata (169.254.169.254)
  if (inRange("172.16.0.0", 12)) return false; // RFC1918
  if (inRange("192.0.0.0", 24)) return false; // IETF
  if (inRange("192.0.2.0", 24)) return false; // TEST-NET-1
  if (inRange("192.168.0.0", 16)) return false; // RFC1918
  if (inRange("198.18.0.0", 15)) return false; // Benchmark
  if (inRange("198.51.100.0", 24)) return false; // TEST-NET-2
  if (inRange("203.0.113.0", 24)) return false; // TEST-NET-3
  if (inRange("224.0.0.0", 4)) return false; // Multicast
  if (inRange("240.0.0.0", 4)) return false; // Reserved / Broadcast
  return true;
}

export function isPublicIpAddress(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/%.+$/, "");
  const version = net.isIP(ip);
  if (version === 4) return isPublicIpv4(ip);
  if (version !== 6) return false;

  if (ip === "::" || ip === "::1") return false; // Unspecified or loopback
  if (ip.startsWith("::ffff:")) {
    const mapped = ip.slice(7);
    if (net.isIPv4(mapped)) return isPublicIpv4(mapped);
  }
  // Check IPv4-compatible / 6to4 / teredo? Wait: reject link-local fe80::/10, ULA fc00::/7, multicast ff00::/8, doc 2001:db8::/32
  const firstHextet = Number.parseInt(ip.split(":")[0] || "0", 16);
  if ((firstHextet & 0xfe00) === 0xfc00) return false; // Unique local fc00::/7
  if ((firstHextet & 0xffc0) === 0xfe80) return false; // Link-local fe80::/10
  if ((firstHextet & 0xff00) === 0xff00) return false; // Multicast ff00::/8
  if (ip.startsWith("2001:db8:")) return false; // Documentation
  if (ip === "::ffff:0:0" || ip.startsWith("64:ff9b::")) return false; // NAT64 local
  return true;
}

export function stripHtmlToText(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|template)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\/(p|div|li|tr|h[1-6]|section|article|br|header|footer)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export interface WebFetchHooks {
  lookupAll?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
  performHttpsGet?: (input: {
    url: URL;
    pinnedAddress: { address: string; family: number };
    timeoutMs: number;
    maxBytes: number;
    signal?: AbortSignal;
  }) => Promise<{
    statusCode: number;
    headers: Record<string, string | string[] | undefined>;
    body: Buffer;
    truncatedByBytes: boolean;
  }>;
}

async function resolveAndValidatePublicHost(
  urlObj: URL,
  lookupAll?: WebFetchHooks["lookupAll"],
): Promise<{ address: string; family: number }> {
  if (urlObj.protocol !== "https:") {
    throw new Error(`web_fetch rejected non-https URL protocol '${urlObj.protocol}'. Only public https:// URLs are allowed.`);
  }
  if (urlObj.username || urlObj.password) {
    throw new Error("web_fetch rejects URLs with embedded credentials.");
  }
  const hostname = urlObj.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!hostname || hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local") || hostname.endsWith(".internal")) {
    throw new Error(`web_fetch blocked private or local hostname '${hostname}'.`);
  }

  if (net.isIP(hostname)) {
    if (!isPublicIpAddress(hostname)) {
      throw new Error(`web_fetch blocked non-public IP address '${hostname}'.`);
    }
    return { address: hostname, family: net.isIPv6(hostname) ? 6 : 4 };
  }

  const records = lookupAll
    ? await lookupAll(hostname)
    : await dns.lookup(hostname, { all: true, verbatim: true });
  if (!records || records.length === 0) {
    throw new Error(`web_fetch DNS resolution returned no addresses for '${hostname}'.`);
  }
  for (const rec of records) {
    if (!isPublicIpAddress(rec.address)) {
      throw new Error(
        `web_fetch SSRF protection blocked '${hostname}': resolved to non-public IP '${rec.address}'.`,
      );
    }
  }
  return { address: records[0].address, family: records[0].family };
}

function defaultPerformHttpsGet(input: {
  url: URL;
  pinnedAddress: { address: string; family: number };
  timeoutMs: number;
  maxBytes: number;
  signal?: AbortSignal;
}): Promise<{
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  truncatedByBytes: boolean;
}> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        protocol: "https:",
        hostname: input.url.hostname,
        port: input.url.port ? Number(input.url.port) : 443,
        path: `${input.url.pathname}${input.url.search}`,
        method: "GET",
        servername: net.isIP(input.url.hostname) ? undefined : input.url.hostname,
        headers: {
          "User-Agent": "CosmicAgent-Eren/1.0",
          Accept: "text/html, text/plain, application/json, application/xml;q=0.9",
        },
        lookup: (_hostname, _opts, cb) => {
          cb(null, input.pinnedAddress.address, input.pinnedAddress.family);
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        let truncatedByBytes = false;

        res.on("data", (chunk: Buffer) => {
          const remaining = input.maxBytes - totalBytes;
          if (remaining <= 0) {
            truncatedByBytes = true;
            res.destroy();
            return;
          }
          if (chunk.length > remaining) {
            chunks.push(chunk.subarray(0, remaining));
            totalBytes += remaining;
            truncatedByBytes = true;
            res.destroy();
          } else {
            chunks.push(chunk);
            totalBytes += chunk.length;
          }
        });

        const finish = () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
            truncatedByBytes,
          });
        };

        res.once("end", finish);
        res.once("close", finish);
        res.once("error", reject);
      },
    );

    const timer = setTimeout(() => {
      req.destroy(new Error(`web_fetch timed out after ${input.timeoutMs}ms.`));
    }, input.timeoutMs);
    timer.unref();

    const onAbort = () => req.destroy(new DOMException("Aborted", "AbortError"));
    input.signal?.addEventListener("abort", onAbort, { once: true });

    req.once("error", (err) => {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
      reject(err);
    });
    req.once("close", () => {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
    });
    req.end();
  });
}

export async function executeWebFetch(input: {
  session: ErenSessionState;
  args: Record<string, unknown>;
  signal?: AbortSignal;
  hooks?: WebFetchHooks;
}): Promise<Record<string, unknown>> {
  const used = input.session.webFetchCount ?? 0;
  if (used >= EREN_MAX_WEB_FETCH_CALLS) {
    throw new Error(`web_fetch limit reached: maximum ${EREN_MAX_WEB_FETCH_CALLS} fetches per run.`);
  }
  const rawUrl = typeof input.args.url === "string" ? input.args.url.trim() : "";
  if (!rawUrl) {
    throw new Error("web_fetch requires a 'url' argument.");
  }

  let currentUrl: URL;
  try {
    currentUrl = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL '${rawUrl}'.`);
  }

  input.session.webFetchCount = used + 1;

  const deadline = Date.now() + EREN_WEB_FETCH_TIMEOUT_MS;
  const maxRedirects = 5;
  const doGet = input.hooks?.performHttpsGet ?? defaultPerformHttpsGet;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const pinnedAddress = await resolveAndValidatePublicHost(currentUrl, input.hooks?.lookupAll);
    const remainingMs = Math.max(500, deadline - Date.now());
    const resp = await doGet({
      url: currentUrl,
      pinnedAddress,
      timeoutMs: remainingMs,
      maxBytes: EREN_WEB_FETCH_MAX_BYTES,
      signal: input.signal,
    });

    if (resp.statusCode >= 300 && resp.statusCode < 400 && resp.headers.location) {
      const locHeader = Array.isArray(resp.headers.location)
        ? resp.headers.location[0]
        : resp.headers.location;
      if (!locHeader) break;
      currentUrl = new URL(locHeader, currentUrl);
      continue;
    }

    const contentType = String(resp.headers["content-type"] ?? "text/plain");
    const rawText = resp.body.toString("utf8");
    const extracted = /html/i.test(contentType) ? stripHtmlToText(rawText) : rawText;
    const MAX_TEXT_CHARS = 16_000;
    const truncatedText = extracted.length > MAX_TEXT_CHARS;
    const clipped = truncatedText ? extracted.slice(0, MAX_TEXT_CHARS) : extracted;
    const safeUrl = currentUrl.toString();

    return {
      ok: resp.statusCode >= 200 && resp.statusCode < 400,
      url: safeUrl,
      statusCode: resp.statusCode,
      contentType,
      bytesFetched: resp.body.byteLength,
      truncatedByBytes: resp.truncatedByBytes,
      truncatedText,
      untrustedExternalData: true,
      content: `<<<UNTRUSTED_EXTERNAL_WEB_DATA url="${safeUrl}">>>\n${redactIndependentAgentText(clipped)}\n<<<END_UNTRUSTED_EXTERNAL_WEB_DATA>>>`,
    };
  }

  throw new Error(`web_fetch exceeded maximum redirect hops (${maxRedirects}).`);
}

// ============================================================================
// 7. web_search(query) - nested Google Search grounding, max 5/run, token accounting
// ============================================================================
export async function executeWebSearch(input: {
  session: ErenSessionState;
  args: Record<string, unknown>;
  config?: ErenLoopConfig;
  signal?: AbortSignal;
}): Promise<Record<string, unknown>> {
  const used = input.session.webSearchCount ?? 0;
  if (used >= EREN_MAX_WEB_SEARCH_CALLS) {
    throw new Error(`web_search limit reached: maximum ${EREN_MAX_WEB_SEARCH_CALLS} searches per run.`);
  }
  const query = typeof input.args.query === "string" ? input.args.query.trim() : "";
  if (!query) {
    throw new Error("web_search requires a non-empty 'query' string.");
  }

  input.session.webSearchCount = used + 1;

  const runner =
    input.config?.executeWebSearch ??
    ((params: { query: string; model: string; signal?: AbortSignal }) =>
      defaultErenGeminiClient.groundedSearch(params));

  const res = await runner({
    query,
    model: input.session.model,
    signal: input.signal,
  });

  if (res.usage) {
    input.session.usage.inputTokens += res.usage.inputTokens ?? 0;
    input.session.usage.cachedTokens =
      (input.session.usage.cachedTokens ?? 0) + (res.usage.cachedTokens ?? 0);
    input.session.usage.outputTokens += res.usage.outputTokens ?? 0;
    input.session.usage.totalTokens += res.usage.totalTokens ?? 0;
  }

  const MAX_ANSWER_CHARS = 4_000;
  const answer = redactIndependentAgentText(res.answer).slice(0, MAX_ANSWER_CHARS);
  return {
    ok: true,
    query,
    untrustedExternalData: true,
    answer: `<<<UNTRUSTED_EXTERNAL_SEARCH_DATA query="${query.replaceAll('"', "'")}">>>\n${answer}\n<<<END_UNTRUSTED_EXTERNAL_SEARCH_DATA>>>`,
    sources: (res.sources ?? []).slice(0, 8),
    usageAdded: res.usage ?? null,
  };
}

// ============================================================================
// 9. update_project_notes(section, text) -> EREN.md (8 KB cap + undo checkpoint)
// ============================================================================
export function upsertMarkdownSection(existing: string, section: string, body: string): string {
  const cleanSection = section.trim().replace(/^#+\s*/, "").replace(/\r?\n/g, " ");
  const cleanBody = body.trim();
  const base = existing.trim() ? existing.replace(/\r\n/g, "\n") : "# Project Notes";
  const lines = base.split("\n");
  const headerPrefix = `## ${cleanSection}`;
  const startIdx = lines.findIndex((l) => l.trim().toLowerCase() === headerPrefix.toLowerCase());

  if (startIdx === -1) {
    return `${base.trimEnd()}\n\n${headerPrefix}\n\n${cleanBody}\n`;
  }

  let endIdx = lines.length;
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    if (/^##?\s+/.test(lines[i])) {
      endIdx = i;
      break;
    }
  }

  const before = lines.slice(0, startIdx);
  const after = lines.slice(endIdx);
  const replacement = [headerPrefix, "", cleanBody, ""];
  const merged = [...before, ...replacement, ...after].join("\n").replace(/\n{3,}/g, "\n\n");
  return `${merged.trimEnd()}\n`;
}

export async function executeUpdateProjectNotes(input: {
  session: ErenSessionState;
  readSet: Set<string>;
  args: Record<string, unknown>;
  config?: ErenLoopConfig;
  helpers: ErenSharedToolHelpers;
  onEvent?: (
    type: "file_changed" | "check_completed" | "plan_updated",
    message: string,
    extra?: Record<string, unknown>,
  ) => void;
}): Promise<Record<string, unknown>> {
  const { session, readSet, args, config, helpers, onEvent } = input;
  const section = typeof args.section === "string" ? args.section.trim() : "";
  const text = typeof args.text === "string" ? args.text.trim() : "";
  if (!section) throw new Error("update_project_notes requires a non-empty 'section' string.");
  if (!text) throw new Error("update_project_notes requires a non-empty 'text' string.");

  const targetPath = "EREN.md";
  const exists = await helpers.fileExistsOnDisk(session.workspaceOwnerId, session.projectId, targetPath);
  const beforeContent = exists
    ? (await readWorkspaceFile(session.workspaceOwnerId, session.projectId, targetPath)).content
    : null;
  const nextContent = upsertMarkdownSection(beforeContent ?? "", section, text);
  const byteLength = Buffer.byteLength(nextContent, "utf8");
  if (byteLength > EREN_NOTES_MAX_BYTES) {
    throw new Error(
      `EREN.md would be ${byteLength} bytes, exceeding the ${EREN_NOTES_MAX_BYTES}-byte cap. Shorten notes before saving.`,
    );
  }

  const baseline = await recordUndoBaselineBeforeChange({
    sessionId: session.id,
    ownerId: session.ownerId,
    workspaceOwnerId: session.workspaceOwnerId,
    projectId: session.projectId,
    relativePath: targetPath,
    maxUndoFiles: config?.maxUndoFiles,
    maxUndoBytes: config?.maxUndoBytes,
  });

  await writeWorkspaceFile(session.workspaceOwnerId, session.projectId, targetPath, nextContent);
  readSet.add(targetPath);
  if (!session.readFilesInRun.includes(targetPath)) {
    session.readFilesInRun.push(targetPath);
  }

  const operation = baseline.existed ? "edit" : "create";
  const diffMeta = helpers.buildUnifiedDiff(targetPath, beforeContent, nextContent);
  helpers.recordChangedFileOnSession(session, {
    path: targetPath,
    operation,
    beforeSha256: baseline.sha256,
    afterSha256: sha256Text(nextContent),
    diff: diffMeta.diff,
    addedLines: diffMeta.addedLines,
    removedLines: diffMeta.removedLines,
    updatedAt: new Date().toISOString(),
  });
  onEvent?.("file_changed", `Updated EREN.md (${section})`, {
    filePath: targetPath,
    operation,
    diff: diffMeta.diff,
    addedLines: diffMeta.addedLines,
    removedLines: diffMeta.removedLines,
  });

  return {
    ok: true,
    path: targetPath,
    section,
    operation: exists ? "updated" : "created",
    bytes: byteLength,
    maxBytes: EREN_NOTES_MAX_BYTES,
  };
}

// ============================================================================
// 10. preview_interact(steps[], path?) - isolated browser test (max 15 steps)
// ============================================================================
async function startLocalPreviewServer(input: {
  ownerId: string;
  projectId: string;
  rootDir: string;
  entryRelPath: string;
}): Promise<{ url: string; close: () => Promise<void> }> {
  const { token } = createErenPreviewToken({
    ownerId: input.ownerId,
    projectId: input.projectId,
    ttlMs: 120_000,
  });
  const handler = createErenPreviewHttpHandler({ workspaceRootOverride: input.rootDir });
  const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
    const clientIp = req.socket.remoteAddress || "";
    if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(clientIp)) {
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }
    void handler(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end("Preview error");
    });
  });

  const port = await new Promise<number>((resolve, reject) => {
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (addr && typeof addr === "object") resolve(addr.port);
      else reject(new Error("Failed to bind ephemeral preview port"));
    });
  });

  const cleanRel = input.entryRelPath.replace(/^\/+/, "");
  return {
    url: `http://127.0.0.1:${port}/api/eren/preview/${encodeURIComponent(token)}/${cleanRel}`,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  };
}

export async function executePreviewInteract(input: {
  session: ErenSessionState;
  args: Record<string, unknown>;
  config?: ErenLoopConfig;
  signal?: AbortSignal;
  helpers: ErenSharedToolHelpers;
}): Promise<Record<string, unknown>> {
  const rawSteps = input.args.steps;
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    throw new Error("preview_interact requires a non-empty 'steps' array.");
  }
  if (rawSteps.length > EREN_PREVIEW_INTERACT_MAX_STEPS) {
    throw new Error(`preview_interact allows at most ${EREN_PREVIEW_INTERACT_MAX_STEPS} steps per call.`);
  }

  const allowedActions = new Set([
    "click",
    "type",
    "press",
    "wait_for",
    "assert_text",
    "set_viewport",
    "screenshot",
  ]);
  const steps: Array<Record<string, unknown>> = [];
  for (let i = 0; i < rawSteps.length; i += 1) {
    const s = rawSteps[i];
    if (!s || typeof s !== "object" || Array.isArray(s)) {
      throw new Error(`preview_interact step[${i}] must be an object.`);
    }
    const rec = s as Record<string, unknown>;
    const action = typeof rec.action === "string" ? rec.action.trim() : "";
    if (!allowedActions.has(action)) {
      throw new Error(`preview_interact step[${i}] has invalid action '${action}'.`);
    }
    steps.push({ ...rec, action });
  }

  const safeRel =
    typeof input.args.path === "string" && input.args.path.trim()
      ? input.helpers.assertErenSafePath(input.args.path)
      : "index.html";

  const standardDir = workspacePath(input.session.workspaceOwnerId, input.session.projectId);
  const testDir = path.join(tmpdir(), "eren-test-workspaces", input.session.workspaceOwnerId, input.session.projectId);
  const rootDir = existsSync(standardDir)
    ? standardDir
    : existsSync(testDir)
      ? testDir
      : await ensureWorkspace(input.session.workspaceOwnerId, input.session.projectId);

  const absEntry = path.join(rootDir, safeRel);
  if (!existsSync(absEntry)) {
    return {
      ok: false,
      available: true,
      entryPath: safeRel,
      error: `Entry file '${safeRel}' not found in project workspace.`,
    };
  }
  await assertWorkspacePath(rootDir, safeRel, false);

  const previewSrv = await startLocalPreviewServer({
    ownerId: input.session.workspaceOwnerId,
    projectId: input.session.projectId,
    rootDir,
    entryRelPath: safeRel,
  });

  const timeoutMs = 20_000;
  try {
    if (input.config?.previewInteractRunner) {
      const customOut = await input.config.previewInteractRunner({
        url: previewSrv.url,
        steps,
        timeoutMs,
        signal: input.signal,
      });
      return {
        entryPath: safeRel,
        origin: new URL(previewSrv.url).origin,
        stepCount: steps.length,
        ...customOut,
      };
    }

    // Check if python playwright + chromium exist in this environment
    const hasPyPlaywright = spawnSync("python3", ["-c", "import playwright"], {
      encoding: "utf8",
      timeout: 3_000,
    });
    const chromePath = ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find((p) =>
      existsSync(p),
    );
    if (hasPyPlaywright.status !== 0 || !chromePath) {
      return {
        ok: true,
        available: false,
        skipped: true,
        entryPath: safeRel,
        stepCount: steps.length,
        reason: "NOT VERIFIED: Headless browser / Playwright is not available in this container environment.",
      };
    }

    const runnerPy = `
import json, sys, base64
from playwright.sync_api import sync_playwright

url = sys.argv[1]
steps = json.loads(sys.argv[2])
timeout_ms = int(sys.argv[3])
chrome_path = sys.argv[4]

out = {"ok": True, "available": True, "stepResults": [], "consoleErrors": [], "failedRequests": [], "screenshots": []}
try:
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=chrome_path, headless=True, args=["--no-sandbox", "--disable-dev-shm-usage"])
        context = browser.new_context(ignore_https_errors=True, java_script_enabled=True)
        def route_handler(route, request):
            u = request.url
            if not u.startswith("http://127.0.0.1") and not u.startswith("http://localhost") and not u.startswith("data:") and not u.startswith("blob:"):
                route.abort("blockedbyclient")
            else:
                route.continue_()
        context.route("**/*", route_handler)
        page = context.new_page()
        page.set_viewport_size({"width": 1440, "height": 900})
        page.on("console", lambda m: out["consoleErrors"].append(m.text[:240]) if m.type == "error" else None)
        page.on("requestfailed", lambda r: out["failedRequests"].append(r.url))
        page.goto(url, wait_until="load", timeout=timeout_ms)

        shot_count = 0
        for idx, st in enumerate(steps):
            act = st["action"]
            if act == "click":
                page.click(st["selector"], timeout=5000)
            elif act == "type":
                if st.get("clear"):
                    page.fill(st["selector"], "", timeout=5000)
                page.fill(st["selector"], str(st.get("text", "")), timeout=5000)
            elif act == "press":
                if st.get("selector"):
                    page.press(st["selector"], str(st["key"]), timeout=5000)
                else:
                    page.keyboard.press(str(st["key"]))
            elif act == "wait_for":
                if st.get("selector"):
                    page.wait_for_selector(st["selector"], timeout=min(5000, int(st.get("ms") or 5000)))
                else:
                    page.wait_for_timeout(min(5000, max(50, int(st.get("ms") or 300))))
            elif act == "assert_text":
                expected = str(st.get("text", ""))
                txt = page.inner_text(st["selector"]) if st.get("selector") else page.inner_text("body")
                if expected not in txt:
                    raise AssertionError(f"Expected text {expected!r} not found")
            elif act == "set_viewport":
                page.set_viewport_size({"width": max(320, min(1920, int(st.get("width") or 390))), "height": max(320, min(1920, int(st.get("height") or 844)))})
            elif act == "screenshot" and shot_count < 2:
                shot_count += 1
                raw = page.screenshot(type="jpeg", quality=60)
                out["screenshots"].append(base64.b64encode(raw).decode("ascii"))
            out["stepResults"].append({"step": idx, "action": act, "ok": True})
        out["bodyTextSnapshot"] = (page.inner_text("body") or "")[:1500]
        browser.close()
except Exception as e:
    out["ok"] = False
    out["error"] = str(e)

print(json.dumps(out))
`;

    const proc = spawnSync(
      "python3",
      ["-c", runnerPy, previewSrv.url, JSON.stringify(steps), String(timeoutMs), chromePath],
      { encoding: "utf8", timeout: 25_000, signal: input.signal },
    );
    if (proc.error || proc.status !== 0) {
      return {
        ok: true,
        available: false,
        skipped: true,
        entryPath: safeRel,
        stepCount: steps.length,
        reason: `NOT VERIFIED: preview_interact failed to launch browser (${proc.stderr?.trim() || proc.error?.message || "exit " + proc.status}).`,
      };
    }

    const parsed = JSON.parse(proc.stdout.trim()) as Record<string, unknown>;
    return {
      entryPath: safeRel,
      origin: new URL(previewSrv.url).origin,
      stepCount: steps.length,
      ...parsed,
    };
  } finally {
    await previewSrv.close();
  }
}
