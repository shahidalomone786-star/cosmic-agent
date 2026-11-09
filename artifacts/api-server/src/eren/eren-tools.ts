import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { redactIndependentAgentText } from "../independent-agent/security";
import {
  canReadWorkspace,
  canWriteWorkspace,
  recordGovernanceAudit,
  resolveWorkspaceAccess,
} from "../ruflo/phase13-governance";
import {
  assertWorkspacePath,
  ensureWorkspace,
  listWorkspace,
  readWorkspaceFile,
  removeWorkspacePath,
  renameWorkspacePath,
  safeWorkspaceRelative,
  searchWorkspace,
  writeWorkspaceFile,
} from "../workspace/local-workspace";
import type { ErenChangedFile, ErenLoopConfig, ErenSessionState } from "./eren-types";
import { recordUndoBaselineBeforeChange, sha256Text } from "./eren-undo";

const MAX_READ_BYTES_DEFAULT = 32_000;
const MAX_READ_BYTES_HARD = 120_000;
const MAX_SEARCH_RESULTS_DEFAULT = 50;
const MAX_SEARCH_RESULTS_HARD = 100;
const MAX_CHECK_OUTPUT_CHARS = 16_000;
const DEFAULT_CHECK_TIMEOUT_MS = 30_000;
const MAX_CHECK_TIMEOUT_MS = 60_000;

const PROTECTED_PATH_PATTERN =
  /(^|\/)(\.env(?:\..+)?|\.git|node_modules|\.npmrc|\.netrc|id_rsa(?:\..+)?|(?:secrets?|credentials?|client_secret|service[-_]?account)(?:\.[a-z0-9]+)?|authStore\.(?:[cm]?[jt]sx?)|AuthContext\.(?:[cm]?[jt]sx?)|auth(?:-middleware|-config|-secret|-service)?\.(?:[cm]?[jt]sx?|json|ya?ml))(\/|$)|(^|\/).*?\.(pem|key|p12|pfx|crt|env)$/i;

export const EREN_FUNCTION_DECLARATIONS = [
  {
    name: "list_files",
    description:
      "List files and directories inside the user's project workspace. Pass an optional relative directory path (omit or empty string for root).",
    parameters: {
      type: "OBJECT",
      properties: {
        path: {
          type: "STRING",
          description: "Optional project-relative directory path.",
        },
      },
    },
  },
  {
    name: "read_file",
    description:
      "Read a text file from the project workspace with optional 1-based inclusive line range (start_line, end_line) and byte size cap (max_bytes). Must be called before editing or overwriting an existing file.",
    parameters: {
      type: "OBJECT",
      properties: {
        path: {
          type: "STRING",
          description: "Project-relative file path to read.",
        },
        start_line: {
          type: "INTEGER",
          description: "Optional 1-based starting line number (inclusive).",
        },
        end_line: {
          type: "INTEGER",
          description: "Optional 1-based ending line number (inclusive).",
        },
        max_bytes: {
          type: "INTEGER",
          description: "Optional maximum bytes to return (default 32000, max 120000).",
        },
      },
      required: ["path"],
    },
  },
  {
    name: "search_files",
    description:
      "Search text across project files and return bounded matching lines.",
    parameters: {
      type: "OBJECT",
      properties: {
        query: {
          type: "STRING",
          description: "Case-insensitive substring to search for.",
        },
        path: {
          type: "STRING",
          description: "Optional project-relative directory or file prefix filter.",
        },
        max_results: {
          type: "INTEGER",
          description: "Optional maximum number of matches (default 50, max 100).",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "edit_file",
    description:
      "Replace an exact snippet (old_string -> new_string) in an existing project file. The file MUST have been read via read_file earlier in this run, and old_string MUST match exactly once.",
    parameters: {
      type: "OBJECT",
      properties: {
        path: {
          type: "STRING",
          description: "Project-relative path of the existing file.",
        },
        old_string: {
          type: "STRING",
          description: "Exact existing text to replace (must occur exactly once in the file).",
        },
        new_string: {
          type: "STRING",
          description: "Replacement text.",
        },
      },
      required: ["path", "old_string", "new_string"],
    },
  },
  {
    name: "write_file",
    description:
      "Create a new text file or overwrite an existing text file. Overwriting an existing file is rejected unless that file was read earlier in the same run via read_file.",
    parameters: {
      type: "OBJECT",
      properties: {
        path: {
          type: "STRING",
          description: "Project-relative file path.",
        },
        content: {
          type: "STRING",
          description: "Full text content to write.",
        },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "delete_file",
    description: "Delete a file inside the project workspace.",
    parameters: {
      type: "OBJECT",
      properties: {
        path: {
          type: "STRING",
          description: "Project-relative file path to delete.",
        },
      },
      required: ["path"],
    },
  },
  {
    name: "rename_file",
    description:
      "Rename or move a file within the project workspace from from_path to to_path.",
    parameters: {
      type: "OBJECT",
      properties: {
        from_path: {
          type: "STRING",
          description: "Existing project-relative source path.",
        },
        to_path: {
          type: "STRING",
          description: "New project-relative destination path.",
        },
      },
      required: ["from_path", "to_path"],
    },
  },
  {
    name: "run_check",
    description:
      "Run an allowlisted project verification check ('typecheck', 'build', or 'test') with a timeout and a secret-free environment.",
    parameters: {
      type: "OBJECT",
      properties: {
        check: {
          type: "STRING",
          enum: ["typecheck", "build", "test"],
          description: "Allowlisted check to run: 'typecheck', 'build', or 'test'.",
        },
        timeout_ms: {
          type: "INTEGER",
          description: "Optional timeout in milliseconds (default 30000, max 60000).",
        },
      },
      required: ["check"],
    },
  },
] as const;

export function assertErenSafePath(input: unknown): string {
  if (typeof input !== "string" || !input.trim()) {
    throw new Error("A non-empty project-relative path is required.");
  }
  const rawNormalized = input.trim().replaceAll("\\", "/");
  if (PROTECTED_PATH_PATTERN.test(rawNormalized)) {
    throw new Error(
      `Protected path '${input}' cannot be accessed or modified by Eren.`,
    );
  }
  const safe = safeWorkspaceRelative(input.trim());
  if (PROTECTED_PATH_PATTERN.test(safe)) {
    throw new Error(
      `Protected path '${safe}' cannot be accessed or modified by Eren.`,
    );
  }
  return safe;
}

async function fileExistsOnDisk(
  workspaceOwnerId: string,
  projectId: string,
  safePath: string,
): Promise<boolean> {
  const base = await ensureWorkspace(workspaceOwnerId, projectId);
  const abs = path.join(base, safePath);
  try {
    const stat = await fs.lstat(abs);
    if (stat.isSymbolicLink()) {
      await assertWorkspacePath(base, safePath, true);
    }
    return stat.isFile();
  } catch (err) {
    if (
      err instanceof Error &&
      /escaped its boundary/i.test(err.message)
    ) {
      throw err;
    }
    return false;
  }
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    count += 1;
    pos = idx + needle.length;
  }
  return count;
}

function buildUnifiedDiff(
  filePath: string,
  beforeText: string | null,
  afterText: string | null,
): { diff: string; addedLines: number; removedLines: number } {
  const beforeLines = beforeText === null ? [] : beforeText.split("\n");
  const afterLines = afterText === null ? [] : afterText.split("\n");

  if (beforeText === null) {
    const body = afterLines.slice(0, 120).map((l) => `+${l}`).join("\n");
    return {
      diff: `--- /dev/null\n+++ b/${filePath}\n@@ -0,0 +1,${afterLines.length} @@\n${body}`,
      addedLines: afterLines.length,
      removedLines: 0,
    };
  }
  if (afterText === null) {
    const body = beforeLines.slice(0, 120).map((l) => `-${l}`).join("\n");
    return {
      diff: `--- a/${filePath}\n+++ /dev/null\n@@ -1,${beforeLines.length} +0,0 @@\n${body}`,
      addedLines: 0,
      removedLines: beforeLines.length,
    };
  }

  let prefix = 0;
  while (
    prefix < beforeLines.length &&
    prefix < afterLines.length &&
    beforeLines[prefix] === afterLines[prefix]
  ) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < beforeLines.length - prefix &&
    suffix < afterLines.length - prefix &&
    beforeLines[beforeLines.length - 1 - suffix] ===
      afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const removedSlice = beforeLines.slice(prefix, beforeLines.length - suffix);
  const addedSlice = afterLines.slice(prefix, afterLines.length - suffix);
  const contextStart = Math.max(0, prefix - 2);
  const contextBefore = beforeLines.slice(contextStart, prefix);
  const contextAfter = beforeLines.slice(
    beforeLines.length - suffix,
    Math.min(beforeLines.length, beforeLines.length - suffix + 2),
  );

  const hunkLines = [
    `--- a/${filePath}`,
    `+++ b/${filePath}`,
    `@@ -${contextStart + 1},${removedSlice.length + contextBefore.length + contextAfter.length} +${contextStart + 1},${addedSlice.length + contextBefore.length + contextAfter.length} @@`,
    ...contextBefore.map((l) => ` ${l}`),
    ...removedSlice.slice(0, 80).map((l) => `-${l}`),
    ...addedSlice.slice(0, 80).map((l) => `+${l}`),
    ...contextAfter.map((l) => ` ${l}`),
  ];

  return {
    diff: hunkLines.join("\n"),
    addedLines: addedSlice.length,
    removedLines: removedSlice.length,
  };
}

function recordChangedFileOnSession(
  session: ErenSessionState,
  entry: ErenChangedFile,
): void {
  session.changedFiles = [
    ...session.changedFiles.filter((item) => item.path !== entry.path),
    entry,
  ];
  session.canUndo = true;
}

export function buildSecretFreeCheckEnv(): NodeJS.ProcessEnv {
  const cleanEnv: NodeJS.ProcessEnv = {
    CI: "1",
    NODE_ENV: "development",
  };
  for (const allowedKey of [
    "PATH",
    "HOME",
    "TMPDIR",
    "TEMP",
    "TMP",
    "LANG",
    "LC_ALL",
    "TERM",
    "PNPM_HOME",
  ]) {
    const val = process.env[allowedKey];
    if (val) cleanEnv[allowedKey] = val;
  }
  return cleanEnv;
}

async function collectWorkspaceJsFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    if (out.length >= 200) return;
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const rel = path.relative(root, path.join(dir, entry.name)).replaceAll("\\", "/");
      if (PROTECTED_PATH_PATTERN.test(rel)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile() && /\.(?:mjs|cjs|js)$/i.test(entry.name)) {
        out.push(full);
      }
    }
  };
  await walk(root);
  return out;
}

async function runFixedProcess(
  executable: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{
  ok: boolean;
  exitCode: number;
  durationMs: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}> {
  const startedAt = Date.now();
  const env = buildSecretFreeCheckEnv();
  return new Promise((resolve) => {
    const child = spawn(executable, args, {
      cwd,
      env,
      shell: false,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const killChild = () => {
      try {
        if (child.pid && process.platform !== "win32") {
          process.kill(-child.pid, "SIGTERM");
        } else {
          child.kill("SIGTERM");
        }
      } catch {
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
      }
      const forceTimer = setTimeout(() => {
        try {
          if (child.pid && process.platform !== "win32") {
            process.kill(-child.pid, "SIGKILL");
          } else {
            child.kill("SIGKILL");
          }
        } catch {
          // ignore
        }
      }, 400);
      forceTimer.unref();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);
    timer.unref();

    const onAbort = () => {
      killChild();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_CHECK_OUTPUT_CHARS) {
        stdout += redactIndependentAgentText(chunk.toString("utf8")).slice(
          0,
          MAX_CHECK_OUTPUT_CHARS - stdout.length,
        );
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_CHECK_OUTPUT_CHARS) {
        stderr += redactIndependentAgentText(chunk.toString("utf8")).slice(
          0,
          MAX_CHECK_OUTPUT_CHARS - stderr.length,
        );
      }
    });

    child.once("error", (err) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({
        ok: false,
        exitCode: 1,
        durationMs: Date.now() - startedAt,
        stdout: stdout.trim(),
        stderr: redactIndependentAgentText(err.message),
        timedOut,
      });
    });

    child.once("close", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      const exitCode = timedOut ? 124 : (code ?? 1);
      resolve({
        ok: !timedOut && exitCode === 0,
        exitCode,
        durationMs: Date.now() - startedAt,
        stdout: stdout.trim(),
        stderr: timedOut
          ? `${stderr.trim()}\nCheck timed out after ${timeoutMs}ms.`.trim()
          : stderr.trim(),
        timedOut,
      });
    });
  });
}

export async function executeErenRunCheck(input: {
  workspaceOwnerId: string;
  projectId: string;
  check: "typecheck" | "build" | "test";
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<Record<string, unknown>> {
  const check = input.check;
  if (check !== "typecheck" && check !== "build" && check !== "test") {
    throw new Error(
      `Disallowed check '${String(check)}'. Only 'typecheck', 'build', and 'test' are permitted.`,
    );
  }
  const timeoutMs = Math.max(
    500,
    Math.min(
      MAX_CHECK_TIMEOUT_MS,
      Math.floor(input.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS),
    ),
  );
  const root = await ensureWorkspace(input.workspaceOwnerId, input.projectId);
  const pkgPath = path.join(root, "package.json");
  let scripts: Record<string, string> = {};
  try {
    const rawPkg = await fs.readFile(pkgPath, "utf8");
    const parsedPkg = JSON.parse(rawPkg) as { scripts?: Record<string, string> };
    if (parsedPkg.scripts && typeof parsedPkg.scripts === "object") {
      scripts = parsedPkg.scripts;
    }
  } catch {
    // No package.json or invalid JSON
  }

  const definedScript = scripts[check];
  if (typeof definedScript === "string" && definedScript.trim()) {
    if (/\bgit\s+(commit|push)\b/i.test(definedScript)) {
      throw new Error(
        `Wall 3 violation: package.json script '${check}' attempts git commit or push, which Eren forbids.`,
      );
    }
    const res = await runFixedProcess(
      "npm",
      ["run", "--silent", check],
      root,
      timeoutMs,
      input.signal,
    );
    return {
      ok: res.ok,
      check,
      runner: `npm run ${check}`,
      exitCode: res.exitCode,
      durationMs: res.durationMs,
      timedOut: res.timedOut,
      stdout: res.stdout,
      stderr: res.stderr,
    };
  }

  // Fallback deterministic check when package.json does not define scripts[check]
  if (check === "typecheck") {
    const hasTsConfig = await fs
      .lstat(path.join(root, "tsconfig.json"))
      .then(() => true)
      .catch(() => false);
    if (hasTsConfig) {
      const res = await runFixedProcess(
        "pnpm",
        ["exec", "tsc", "--noEmit"],
        root,
        timeoutMs,
        input.signal,
      );
      return {
        ok: res.ok,
        check,
        runner: "tsc --noEmit",
        exitCode: res.exitCode,
        durationMs: res.durationMs,
        timedOut: res.timedOut,
        stdout: res.stdout,
        stderr: res.stderr,
      };
    }
    const jsFiles = await collectWorkspaceJsFiles(root);
    const errors: string[] = [];
    const startedAt = Date.now();
    for (const jsFile of jsFiles) {
      const res = await runFixedProcess(
        process.execPath,
        ["--check", jsFile],
        root,
        Math.min(8_000, timeoutMs),
        input.signal,
      );
      if (!res.ok) {
        errors.push(`${path.relative(root, jsFile)}: ${res.stderr || res.stdout}`);
      }
    }
    return {
      ok: errors.length === 0,
      check,
      runner: "node --check",
      exitCode: errors.length === 0 ? 0 : 1,
      durationMs: Date.now() - startedAt,
      timedOut: false,
      stdout:
        errors.length === 0
          ? `Checked ${jsFiles.length} JS file(s): syntax OK.`
          : "",
      stderr: errors.join("\n"),
    };
  }

  if (check === "build") {
    const jsFiles = await collectWorkspaceJsFiles(root);
    const errors: string[] = [];
    const startedAt = Date.now();
    for (const jsFile of jsFiles) {
      const res = await runFixedProcess(
        process.execPath,
        ["--check", jsFile],
        root,
        Math.min(8_000, timeoutMs),
        input.signal,
      );
      if (!res.ok) {
        errors.push(`${path.relative(root, jsFile)}: ${res.stderr || res.stdout}`);
      }
    }
    return {
      ok: errors.length === 0,
      check,
      runner: "workspace-syntax-build-check",
      exitCode: errors.length === 0 ? 0 : 1,
      durationMs: Date.now() - startedAt,
      timedOut: false,
      stdout:
        errors.length === 0
          ? `Build check passed across ${jsFiles.length} file(s).`
          : "",
      stderr: errors.join("\n"),
    };
  }

  // check === "test"
  const jsFiles = await collectWorkspaceJsFiles(root);
  const testFiles = jsFiles.filter((f) => /\.(?:test|spec)\.(?:mjs|cjs|js)$/i.test(f));
  if (testFiles.length === 0) {
    return {
      ok: true,
      check: "test",
      runner: "node --test",
      exitCode: 0,
      durationMs: 0,
      timedOut: false,
      stdout: "No test script or *.test.js files found in workspace.",
      stderr: "",
    };
  }
  const res = await runFixedProcess(
    process.execPath,
    ["--test", ...testFiles.map((f) => path.relative(root, f))],
    root,
    timeoutMs,
    input.signal,
  );
  return {
    ok: res.ok,
    check: "test",
    runner: "node --test",
    exitCode: res.exitCode,
    durationMs: res.durationMs,
    timedOut: res.timedOut,
    stdout: res.stdout,
    stderr: res.stderr,
  };
}

export function isMutatingTool(toolName: string): boolean {
  return (
    toolName === "edit_file" ||
    toolName === "write_file" ||
    toolName === "delete_file" ||
    toolName === "rename_file"
  );
}

export async function executeErenToolCall(input: {
  session: ErenSessionState;
  readSet: Set<string>;
  toolName: string;
  args: Record<string, unknown>;
  config?: ErenLoopConfig;
  signal?: AbortSignal;
  onEvent?: (
    type: "file_changed" | "check_completed",
    message: string,
    extra?: Record<string, unknown>,
  ) => void;
}): Promise<{ ok: boolean; result: Record<string, unknown> }> {
  const { session, readSet, toolName, args, config, signal, onEvent } = input;
  const isWrite = isMutatingTool(toolName);

  // Verify multi-user workspace ownership & role on every tool invocation (Wall 1)
  const access = await resolveWorkspaceAccess(session.ownerId, session.projectId);
  if (!access || access.ownerId !== session.workspaceOwnerId) {
    await recordGovernanceAudit({
      userId: session.ownerId,
      workspaceId: session.workspaceId,
      action: `eren_tool:${toolName}`,
      resourceType: "eren_session",
      resourceId: session.id,
      status: "denied",
      metadata: { reason: "workspace_access_denied", projectId: session.projectId },
    });
    return {
      ok: false,
      result: {
        ok: false,
        error: "Workspace access denied: you do not have permission for this project.",
      },
    };
  }
  if (isWrite ? !canWriteWorkspace(access.role) : !canReadWorkspace(access.role)) {
    await recordGovernanceAudit({
      userId: session.ownerId,
      workspaceId: session.workspaceId,
      action: `eren_tool:${toolName}`,
      resourceType: "eren_session",
      resourceId: session.id,
      status: "denied",
      metadata: { reason: "insufficient_role", role: access.role },
    });
    return {
      ok: false,
      result: {
        ok: false,
        error: `Workspace role '${access.role}' cannot execute '${toolName}'.`,
      },
    };
  }

  try {
    let output: Record<string, unknown>;

    switch (toolName) {
      case "list_files": {
        const rawDir = typeof args.path === "string" ? args.path.trim() : "";
        const safeDir = rawDir && rawDir !== "." ? assertErenSafePath(rawDir) : "";
        const entries = await listWorkspace(
          session.workspaceOwnerId,
          session.projectId,
          safeDir,
        );
        const files = entries
          .filter((entry) => !PROTECTED_PATH_PATTERN.test(entry.path))
          .slice(0, 500);
        output = {
          ok: true,
          path: safeDir || ".",
          files,
          truncated: entries.length > files.length,
        };
        break;
      }

      case "read_file": {
        const safePath = assertErenSafePath(args.path);
        const file = await readWorkspaceFile(
          session.workspaceOwnerId,
          session.projectId,
          safePath,
        );
        readSet.add(safePath);
        if (!session.readFilesInRun.includes(safePath)) {
          session.readFilesInRun.push(safePath);
        }

        const allLines = file.content.split("\n");
        const totalLines = allLines.length;
        const startLine =
          typeof args.start_line === "number" && Number.isFinite(args.start_line)
            ? Math.max(1, Math.floor(args.start_line))
            : 1;
        const endLine =
          typeof args.end_line === "number" && Number.isFinite(args.end_line)
            ? Math.min(totalLines, Math.max(startLine, Math.floor(args.end_line)))
            : totalLines;
        const maxBytes =
          typeof args.max_bytes === "number" && Number.isFinite(args.max_bytes)
            ? Math.max(64, Math.min(MAX_READ_BYTES_HARD, Math.floor(args.max_bytes)))
            : MAX_READ_BYTES_DEFAULT;

        const slicedLines = allLines.slice(startLine - 1, endLine).join("\n");
        const buf = Buffer.from(slicedLines, "utf8");
        const truncatedByBytes = buf.byteLength > maxBytes;
        const textOut = truncatedByBytes
          ? buf.subarray(0, maxBytes).toString("utf8")
          : slicedLines;

        output = {
          ok: true,
          path: safePath,
          content: redactIndependentAgentText(textOut),
          start_line: startLine,
          end_line: endLine,
          total_lines: totalLines,
          size: file.size,
          truncated: truncatedByBytes || startLine > 1 || endLine < totalLines,
        };
        break;
      }

      case "search_files": {
        const query = typeof args.query === "string" ? args.query.trim() : "";
        if (!query) {
          throw new Error("search_files requires a non-empty query string.");
        }
        const filterPath =
          typeof args.path === "string" && args.path.trim() && args.path.trim() !== "."
            ? assertErenSafePath(args.path)
            : "";
        const maxResults =
          typeof args.max_results === "number" && Number.isFinite(args.max_results)
            ? Math.max(1, Math.min(MAX_SEARCH_RESULTS_HARD, Math.floor(args.max_results)))
            : MAX_SEARCH_RESULTS_DEFAULT;

        const rawMatches = await searchWorkspace(
          session.workspaceOwnerId,
          session.projectId,
          query,
        );
        const filtered = rawMatches.filter(
          (m) =>
            !PROTECTED_PATH_PATTERN.test(m.path) &&
            (!filterPath || m.path === filterPath || m.path.startsWith(`${filterPath}/`)),
        );
        output = {
          ok: true,
          query,
          matches: filtered.slice(0, maxResults).map((m) => ({
            path: m.path,
            line: m.line,
            context: redactIndependentAgentText(m.context.slice(0, 300)),
          })),
          total_matches: filtered.length,
          truncated: filtered.length > maxResults,
        };
        break;
      }

      case "edit_file": {
        const safePath = assertErenSafePath(args.path);
        const oldString = typeof args.old_string === "string" ? args.old_string : "";
        const newString = typeof args.new_string === "string" ? args.new_string : "";
        if (!oldString) {
          throw new Error("edit_file requires a non-empty old_string.");
        }

        const exists = await fileExistsOnDisk(
          session.workspaceOwnerId,
          session.projectId,
          safePath,
        );
        if (!exists) {
          throw new Error(
            `File '${safePath}' does not exist. Use write_file to create a new file.`,
          );
        }
        if (!readSet.has(safePath)) {
          throw new Error(
            `Cannot edit existing file '${safePath}' before reading it in this run. Call read_file on '${safePath}' first.`,
          );
        }

        const existingFile = await readWorkspaceFile(
          session.workspaceOwnerId,
          session.projectId,
          safePath,
        );
        const occurrences = countOccurrences(existingFile.content, oldString);
        if (occurrences === 0) {
          throw new Error(
            `old_string was not found in '${safePath}'. Read '${safePath}' again to verify exact lines and whitespace.`,
          );
        }
        if (occurrences > 1) {
          throw new Error(
            `old_string matched ${occurrences} times in '${safePath}'; it must match exactly once. Include more surrounding lines in old_string.`,
          );
        }

        const baseline = await recordUndoBaselineBeforeChange({
          sessionId: session.id,
          ownerId: session.ownerId,
          workspaceOwnerId: session.workspaceOwnerId,
          projectId: session.projectId,
          relativePath: safePath,
          maxUndoFiles: config?.maxUndoFiles,
          maxUndoBytes: config?.maxUndoBytes,
        });

        const updatedContent = existingFile.content.replace(oldString, () => newString);
        await writeWorkspaceFile(
          session.workspaceOwnerId,
          session.projectId,
          safePath,
          updatedContent,
        );
        readSet.add(safePath);
        if (!session.readFilesInRun.includes(safePath)) {
          session.readFilesInRun.push(safePath);
        }

        const afterSha = sha256Text(updatedContent);
        const diffMeta = buildUnifiedDiff(safePath, existingFile.content, updatedContent);
        recordChangedFileOnSession(session, {
          path: safePath,
          operation: baseline.existed ? "edit" : "create",
          beforeSha256: baseline.sha256,
          afterSha256: afterSha,
          diff: diffMeta.diff,
          addedLines: diffMeta.addedLines,
          removedLines: diffMeta.removedLines,
          updatedAt: new Date().toISOString(),
        });
        onEvent?.("file_changed", `Edited ${safePath}`, {
          filePath: safePath,
          operation: "edit",
          diff: diffMeta.diff,
          addedLines: diffMeta.addedLines,
          removedLines: diffMeta.removedLines,
        });

        output = {
          ok: true,
          path: safePath,
          operation: "edited",
          size: Buffer.byteLength(updatedContent, "utf8"),
          addedLines: diffMeta.addedLines,
          removedLines: diffMeta.removedLines,
        };
        break;
      }

      case "write_file": {
        const safePath = assertErenSafePath(args.path);
        if (typeof args.content !== "string") {
          throw new Error("write_file requires a string 'content' argument.");
        }
        const content = args.content;
        const exists = await fileExistsOnDisk(
          session.workspaceOwnerId,
          session.projectId,
          safePath,
        );
        if (exists && !readSet.has(safePath)) {
          throw new Error(
            `Cannot overwrite existing file '${safePath}' before reading it in this run. Call read_file on '${safePath}' first.`,
          );
        }

        const beforeContent = exists
          ? (
              await readWorkspaceFile(
                session.workspaceOwnerId,
                session.projectId,
                safePath,
              )
            ).content
          : null;

        const baseline = await recordUndoBaselineBeforeChange({
          sessionId: session.id,
          ownerId: session.ownerId,
          workspaceOwnerId: session.workspaceOwnerId,
          projectId: session.projectId,
          relativePath: safePath,
          maxUndoFiles: config?.maxUndoFiles,
          maxUndoBytes: config?.maxUndoBytes,
        });

        await writeWorkspaceFile(
          session.workspaceOwnerId,
          session.projectId,
          safePath,
          content,
        );
        readSet.add(safePath);
        if (!session.readFilesInRun.includes(safePath)) {
          session.readFilesInRun.push(safePath);
        }

        const operation = baseline.existed ? "edit" : "create";
        const diffMeta = buildUnifiedDiff(safePath, beforeContent, content);
        recordChangedFileOnSession(session, {
          path: safePath,
          operation,
          beforeSha256: baseline.sha256,
          afterSha256: sha256Text(content),
          diff: diffMeta.diff,
          addedLines: diffMeta.addedLines,
          removedLines: diffMeta.removedLines,
          updatedAt: new Date().toISOString(),
        });
        onEvent?.("file_changed", `${operation === "create" ? "Created" : "Wrote"} ${safePath}`, {
          filePath: safePath,
          operation,
          diff: diffMeta.diff,
          addedLines: diffMeta.addedLines,
          removedLines: diffMeta.removedLines,
        });

        output = {
          ok: true,
          path: safePath,
          operation: exists ? "overwritten" : "created",
          size: Buffer.byteLength(content, "utf8"),
          addedLines: diffMeta.addedLines,
          removedLines: diffMeta.removedLines,
        };
        break;
      }

      case "delete_file": {
        const safePath = assertErenSafePath(args.path);
        const exists = await fileExistsOnDisk(
          session.workspaceOwnerId,
          session.projectId,
          safePath,
        );
        if (!exists) {
          throw new Error(`Cannot delete '${safePath}': file does not exist.`);
        }
        const baseline = await recordUndoBaselineBeforeChange({
          sessionId: session.id,
          ownerId: session.ownerId,
          workspaceOwnerId: session.workspaceOwnerId,
          projectId: session.projectId,
          relativePath: safePath,
          maxUndoFiles: config?.maxUndoFiles,
          maxUndoBytes: config?.maxUndoBytes,
        });
        await removeWorkspacePath(
          session.workspaceOwnerId,
          session.projectId,
          safePath,
        );
        readSet.delete(safePath);
        const diffMeta = buildUnifiedDiff(safePath, baseline.content, null);
        recordChangedFileOnSession(session, {
          path: safePath,
          operation: "delete",
          beforeSha256: baseline.sha256,
          afterSha256: null,
          diff: diffMeta.diff,
          addedLines: diffMeta.addedLines,
          removedLines: diffMeta.removedLines,
          updatedAt: new Date().toISOString(),
        });
        onEvent?.("file_changed", `Deleted ${safePath}`, {
          filePath: safePath,
          operation: "delete",
          diff: diffMeta.diff,
          addedLines: diffMeta.addedLines,
          removedLines: diffMeta.removedLines,
        });
        output = {
          ok: true,
          path: safePath,
          operation: "deleted",
        };
        break;
      }

      case "rename_file": {
        const fromPath = assertErenSafePath(args.from_path);
        const toPath = assertErenSafePath(args.to_path);
        if (fromPath === toPath) {
          throw new Error("rename_file requires distinct from_path and to_path.");
        }
        const sourceExists = await fileExistsOnDisk(
          session.workspaceOwnerId,
          session.projectId,
          fromPath,
        );
        if (!sourceExists) {
          throw new Error(`Cannot rename '${fromPath}': source file does not exist.`);
        }
        const targetExists = await fileExistsOnDisk(
          session.workspaceOwnerId,
          session.projectId,
          toPath,
        );
        if (targetExists && !readSet.has(toPath)) {
          throw new Error(
            `Cannot overwrite existing destination '${toPath}' via rename_file without reading it first.`,
          );
        }

        const fromBaseline = await recordUndoBaselineBeforeChange({
          sessionId: session.id,
          ownerId: session.ownerId,
          workspaceOwnerId: session.workspaceOwnerId,
          projectId: session.projectId,
          relativePath: fromPath,
          maxUndoFiles: config?.maxUndoFiles,
          maxUndoBytes: config?.maxUndoBytes,
        });
        await recordUndoBaselineBeforeChange({
          sessionId: session.id,
          ownerId: session.ownerId,
          workspaceOwnerId: session.workspaceOwnerId,
          projectId: session.projectId,
          relativePath: toPath,
          maxUndoFiles: config?.maxUndoFiles,
          maxUndoBytes: config?.maxUndoBytes,
        });

        await renameWorkspacePath(
          session.workspaceOwnerId,
          session.projectId,
          fromPath,
          toPath,
        );
        if (readSet.has(fromPath)) {
          readSet.delete(fromPath);
          readSet.add(toPath);
          if (!session.readFilesInRun.includes(toPath)) {
            session.readFilesInRun.push(toPath);
          }
        }
        const movedFile = await readWorkspaceFile(
          session.workspaceOwnerId,
          session.projectId,
          toPath,
        );
        recordChangedFileOnSession(session, {
          path: toPath,
          fromPath,
          operation: "rename",
          beforeSha256: fromBaseline.sha256,
          afterSha256: sha256Text(movedFile.content),
          diff: `--- a/${fromPath}\n+++ b/${toPath}\n@@ -1 +1 @@\n-renamed from ${fromPath}\n+renamed to ${toPath}`,
          addedLines: 0,
          removedLines: 0,
          updatedAt: new Date().toISOString(),
        });
        onEvent?.("file_changed", `Renamed ${fromPath} -> ${toPath}`, {
          filePath: toPath,
          fromPath,
          operation: "rename",
          diff: `--- a/${fromPath}\n+++ b/${toPath}\n@@ -1 +1 @@\n-renamed from ${fromPath}\n+renamed to ${toPath}`,
          addedLines: 0,
          removedLines: 0,
        });
        output = {
          ok: true,
          from_path: fromPath,
          to_path: toPath,
          operation: "renamed",
        };
        break;
      }

      case "run_check": {
        const rawCheck = typeof args.check === "string" ? args.check.trim() : "";
        if (rawCheck !== "typecheck" && rawCheck !== "build" && rawCheck !== "test") {
          throw new Error(
            `Invalid check '${rawCheck}'. Only allowlisted project checks ('typecheck', 'build', 'test') are permitted.`,
          );
        }
        const timeoutMs =
          typeof args.timeout_ms === "number" && Number.isFinite(args.timeout_ms)
            ? args.timeout_ms
            : config?.checkTimeoutMs;
        const checkResult = await executeErenRunCheck({
          workspaceOwnerId: session.workspaceOwnerId,
          projectId: session.projectId,
          check: rawCheck,
          timeoutMs,
          signal,
        });
        onEvent?.(
          "check_completed",
          `run_check(${rawCheck}) ${checkResult.ok ? "passed" : "failed"} (exit ${checkResult.exitCode})`,
          checkResult,
        );
        output = checkResult;
        break;
      }

      default:
        throw new Error(
          `Unknown or disallowed tool '${toolName}'. Allowed tools: list_files, read_file, search_files, edit_file, write_file, delete_file, rename_file, run_check.`,
        );
    }

    await recordGovernanceAudit({
      userId: session.ownerId,
      workspaceId: session.workspaceId,
      action: `eren_tool:${toolName}`,
      resourceType: "eren_session",
      resourceId: session.id,
      status: output.ok === false ? "failed" : "completed",
      metadata: {
        tool: toolName,
        path: String(args.path ?? args.from_path ?? args.check ?? ""),
        ok: Boolean(output.ok),
      },
    });

    return { ok: output.ok !== false, result: output };
  } catch (error) {
    const message = redactIndependentAgentText(
      error instanceof Error ? error.message : String(error),
    );
    const isDenied =
      /Protected path|Unsafe workspace path|escaped its boundary|Wall 3|Disallowed check|Invalid check|Unknown or disallowed tool/i.test(
        message,
      );
    await recordGovernanceAudit({
      userId: session.ownerId,
      workspaceId: session.workspaceId,
      action: `eren_tool:${toolName}`,
      resourceType: "eren_session",
      resourceId: session.id,
      status: isDenied ? "denied" : "failed",
      metadata: {
        tool: toolName,
        path: String(args.path ?? args.from_path ?? args.check ?? ""),
        error: message.slice(0, 300),
      },
    });
    return {
      ok: false,
      result: {
        ok: false,
        error: message,
      },
    };
  }
}
