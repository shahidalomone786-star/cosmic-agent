import { spawn } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { redactIndependentAgentText } from "../independent-agent/security";
import { redactSecrets, redactSecretsInObject } from "../lib/redact-secrets";
import {
  commandMatchesDenyList,
  DEFAULT_COMMAND_TIMEOUT_MS,
  isShellTerminalMode,
  MAX_PROCESSES_PER_PROJECT,
  readProcessLogs,
  runCommand,
  startProcessWithPort,
  stopProcess,
} from "./eren-terminal";
import { executeDownloadFile } from "./eren-web";
import { defaultErenGeminiClient } from "./eren-gemini-client";
import {
  executeSummonTitan,
  TITAN_EXECUTION_MODES,
  TITAN_NAMES,
  TITAN_PRIORITIES,
} from "./eren-titans";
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
  workspacePath,
  writeWorkspaceFile,
} from "../workspace/local-workspace";
import {
  EREN_BROWSER_DEFAULT_TIMEOUT_MS,
  EREN_DEFAULT_JPEG_QUALITY,
  EREN_VIEWPORT_PRESETS,
  resolveViewportSpec,
  runErenBrowserWorker,
  startEphemeralErenPreviewServer,
  type ErenBrowserCheckWorkerResult,
  type ErenBrowserScreenshotWorkerResult,
  type ErenViewportSpec,
} from "./eren-browser";
import {
  EREN_MAX_PREVIEW_SCREENSHOTS,
  type ErenChangedFile,
  type ErenLoopConfig,
  type ErenModelClient,
  type ErenPlanStep,
  type ErenSessionState,
  type ErenToolMediaAttachment,
} from "./eren-types";
import { recordUndoBaselineBeforeChange, sha256Text } from "./eren-undo";
import {
  fastSearchWorkspace,
  invalidateWorkspaceLanguageServiceFile,
} from "./eren-code-intel";
import {
  deleteProjectEnvVar,
  getProjectEnvKeys,
  parseDotEnvContent,
  setProjectEnvVar,
  setProjectEnvVars,
} from "./eren-env";
import {
  executeProjectSql,
  inspectProjectDatabase,
  resetProjectDatabase,
} from "./eren-db";
import {
  EREN_7B_FUNCTION_DECLARATIONS,
  EREN_MAX_ASK_USER_CALLS,
  executeCodeOutline,
  executeFindReferences,
  executeGetDiagnostics,
  executeGitInspect,
  executeMultiEdit,
  executePreviewInteract,
  executeReviewChanges,
  executeUpdateProjectNotes,
  executeWebFetch,
  executeWebSearch,
  isEren7bMutatingTool,
  type ErenSharedToolHelpers,
} from "./eren-tools-7b";

const MAX_READ_BYTES_DEFAULT = 32_000;
const MAX_READ_BYTES_HARD = 120_000;
const MAX_SEARCH_RESULTS_DEFAULT = 50;
const MAX_SEARCH_RESULTS_HARD = 100;
const MAX_CHECK_OUTPUT_CHARS = 16_000;
const DEFAULT_CHECK_TIMEOUT_MS = 30_000;
const MAX_CHECK_TIMEOUT_MS = 60_000;

const PROTECTED_PATH_PATTERN =
  /(^|\/)(\.env(?:\..+)?|\.git|node_modules|\.npmrc|\.netrc|id_rsa(?:\..+)?|(?:secrets?|credentials?|client_secret|service[-_]?account)(?:\.[a-z0-9]+)?|authStore\.(?:[cm]?[jt]sx?)|AuthContext\.(?:[cm]?[jt]sx?)|auth(?:-middleware|-config|-secret|-service)?\.(?:[cm]?[jt]sx?|json|ya?ml))(\/|$)|(^|\/).*?\.(pem|key|p12|pfx|crt|env)$/i;

const BINARY_FILE_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".tiff", ".avif",
  ".pdf", ".zip", ".tar", ".gz", ".7z", ".rar", ".bz2", ".xz",
  ".exe", ".dll", ".so", ".dylib", ".bin", ".iso", ".dmg",
  ".mp3", ".wav", ".ogg", ".flac", ".aac", ".m4a",
  ".mp4", ".webm", ".mov", ".avi", ".mkv", ".wmv",
  ".woff", ".woff2", ".ttf", ".eot", ".otf",
  ".pyc", ".pyd", ".class", ".wasm",
]);

export function isBinaryPath(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return BINARY_FILE_EXTENSIONS.has(ext);
}

export function isBinaryBuffer(buf: Buffer): boolean {
  const len = Math.min(buf.length, 1024);
  for (let i = 0; i < len; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export function assertNotBinaryFile(filePath: string, buffer?: Buffer): void {
  if (isBinaryPath(filePath)) {
    throw new Error(
      `Binary file '${filePath}' cannot be processed by Eren. Only text files can be inspected or edited.`,
    );
  }
  if (buffer && isBinaryBuffer(buffer)) {
    throw new Error(
      `File '${filePath}' contains binary data and cannot be inspected or edited by Eren.`,
    );
  }
}

export function findNearestMatchingLines(
  fileContent: string,
  oldString: string,
  maxContextLines = 8,
): string {
  const lines = fileContent.split("\n");
  const oldLines = oldString
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return "(File is empty)";
  if (oldLines.length === 0) {
    return lines.slice(0, maxContextLines).map((l, i) => `  ${i + 1}: ${l}`).join("\n");
  }

  const targetLine = oldLines[0];
  let bestScore = -1;
  let bestIdx = 0;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const cur = lines[idx].trim();
    if (cur === targetLine) {
      bestScore = 1.0;
      bestIdx = idx;
      break;
    }
    let commonChars = 0;
    const minLen = Math.min(cur.length, targetLine.length);
    for (let c = 0; c < minLen; c += 1) {
      if (cur[c] === targetLine[c]) commonChars += 1;
    }
    const score = commonChars / Math.max(cur.length, targetLine.length, 1);
    if (score > bestScore) {
      bestScore = score;
      bestIdx = idx;
    }
  }

  const start = Math.max(0, bestIdx - 3);
  const end = Math.min(lines.length, start + maxContextLines);
  const out: string[] = [];
  for (let i = start; i < end; i += 1) {
    const marker = i === bestIdx ? ">>>" : "   ";
    out.push(`${marker} ${i + 1}: ${lines[i]}`);
  }
  return out.join("\n");
}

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
      "Fast search across workspace files (respects .gitignore; supports glob and regex).",
    parameters: {
      type: "OBJECT",
      properties: {
        query: {
          type: "STRING",
          description: "Search string or regex pattern.",
        },
        path: {
          type: "STRING",
          description: "Optional relative directory or file filter.",
        },
        glob: {
          type: "STRING",
          description: "Optional file glob filter (e.g. '*.ts', 'src/**/*.tsx').",
        },
        is_regex: {
          type: "BOOLEAN",
          description: "Treat query as a regex pattern (default false).",
        },
        max_results: {
          type: "INTEGER",
          description: "Optional max matches (default 50, max 100).",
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
  {
    name: "run_command",
    description:
      "Run a headless shell command in the workspace (CI=true, auto non-interactive flags, 120s timeout, kill-protected). Returns stdout, stderr, exitCode, and structured recovery diagnostics on failure.",
    parameters: {
      type: "OBJECT",
      properties: {
        command: {
          type: "STRING",
          description: "The shell command to execute.",
        },
        cwd: {
          type: "STRING",
          description: "Optional project-relative working directory (default: project root).",
        },
        timeout_ms: {
          type: "INTEGER",
          description: "Optional timeout in milliseconds (default 120000).",
        },
      },
      required: ["command"],
    },
  },
  {
    name: "start_process",
    description:
      `Start a long-lived shell process in the project workspace (terminal mode only). Up to ${MAX_PROCESSES_PER_PROJECT} concurrent processes per project (e.g., backend API + frontend Vite dev server + worker); the server picks a free port and passes it as PORT. Processes persist after the turn finishes so live preview stays active, and are stopped on stop_process or after 15 min of inactivity. Shell mode is not a sandbox; real multi-user hosting needs a per-run container.`,
    parameters: {
      type: "OBJECT",
      properties: {
        name: {
          type: "STRING",
          description: "A name for the process (display purpose).",
        },
        command: {
          type: "STRING",
          description: "The shell command to execute.",
        },
        cwd: {
          type: "STRING",
          description: "Optional project-relative working directory (default: project root).",
        },
      },
      required: ["name", "command"],
    },
  },
  {
    name: "read_process_logs",
    description:
      "Read logs from a long-lived process started via start_process. Provides a tail of the process output log (default 50 lines).",
    parameters: {
      type: "OBJECT",
      properties: {
        name: {
          type: "STRING",
          description: "The name of the process started via start_process.",
        },
        tail: {
          type: "INTEGER",
          description: "Number of last lines to return (default 50).",
        },
      },
      required: ["name"],
    },
  },
  {
    name: "stop_process",
    description:
      `Stop a long-lived process started via start_process (up to ${MAX_PROCESSES_PER_PROJECT} concurrent running processes per project).`,
    parameters: {
      type: "OBJECT",
      properties: {
        name: {
          type: "STRING",
          description: "The name of the process to stop.",
        },
      },
      required: ["name"],
    },
  },
  {
    name: "update_plan",
    description:
      "Update the live plan checklist for this task. You must call this tool for any task that requires 3 or more steps. Provide short, concrete steps with their current status ('pending', 'in_progress', or 'completed').",
    parameters: {
      type: "OBJECT",
      properties: {
        steps: {
          type: "ARRAY",
          description: "Ordered array of short plan steps.",
          items: {
            type: "OBJECT",
            properties: {
              description: {
                type: "STRING",
                description: "Concise description of the step.",
              },
              status: {
                type: "STRING",
                enum: ["pending", "in_progress", "completed"],
                description: "Status of this step.",
              },
            },
            required: ["description", "status"],
          },
        },
      },
      required: ["steps"],
    },
  },
  {
    name: "preview_screenshot",
    description:
      "Capture visual screenshots in headless Chromium via the local preview server (default: desktop 1440x900 + mobile 390x844, attached as multimodal images; max 2 calls/run).",
    parameters: {
      type: "OBJECT",
      properties: {
        path: {
          type: "STRING",
          description: "Entry HTML path (default: index.html).",
        },
        viewport: {
          type: "STRING",
          enum: ["both", "desktop", "mobile", "tablet", "all"],
          description: "Viewport preset(s) to capture (default: both).",
        },
        format: {
          type: "STRING",
          enum: ["jpeg", "png"],
          description: "Image format (default: jpeg quality 85).",
        },
        timeout_ms: {
          type: "INTEGER",
          description: "Timeout ms (default 25000, max 30000).",
        },
      },
    },
  },
  {
    name: "preview_check",
    description:
      "Load entry page in headless Chromium and return text audit: console/page errors, failed requests, title, heading outline, and overflow check.",
    parameters: {
      type: "OBJECT",
      properties: {
        path: {
          type: "STRING",
          description: "Entry HTML path (default: index.html).",
        },
        viewport: {
          type: "STRING",
          enum: ["mobile", "tablet", "desktop"],
          description: "Viewport preset (default: mobile 390x844).",
        },
        timeout_ms: {
          type: "INTEGER",
          description: "Timeout ms (default 25000, max 30000).",
        },
      },
    },
  },
  ...EREN_7B_FUNCTION_DECLARATIONS,
  {
    name: "download_file",
    description:
      "Download a binary/asset file from a public https:// URL into the project workspace (10MB cap, SSRF & path guarded).",
    parameters: {
      type: "OBJECT",
      properties: {
        url: { type: "STRING", description: "Public https:// asset URL." },
        path: { type: "STRING", description: "Workspace-relative destination path (e.g. assets/car.jpg)." },
        overwrite: { type: "BOOLEAN", description: "Overwrite existing file (default true)." },
      },
      required: ["url", "path"],
    },
  },
  {
    name: "summon_titan",
    description:
      "Delegate a scoped sub-task to a Titan worker sub-agent ('Attack Titan', 'Colossal Titan', or 'Armored Titan'). Runs with strict token/time budgets and file-locking, returning a structured JSON report.",
    parameters: {
      type: "OBJECT",
      properties: {
        titan_name: {
          type: "STRING",
          enum: [...TITAN_NAMES],
          description: "Titan worker: 'Attack Titan', 'Colossal Titan', or 'Armored Titan'.",
        },
        directive: {
          type: "STRING",
          description: "Scoped task instructions for the Titan.",
        },
        context_files: {
          type: "ARRAY",
          items: { type: "STRING" },
          description: "Optional workspace-relative paths to prioritize.",
        },
        execution_mode: {
          type: "STRING",
          enum: [...TITAN_EXECUTION_MODES],
          description: "'read_only' (inspect/search only) or 'write_enabled' (can edit).",
        },
        priority: {
          type: "STRING",
          enum: [...TITAN_PRIORITIES],
          description: "Optional priority: 'low', 'normal', or 'high'.",
        },
      },
      required: ["titan_name", "directive", "execution_mode"],
    },
  },
  {
    name: "set_env",
    description:
      "Store, update, or delete project env vars injected into run_command/start_process (values are auto-redacted from logs).",
    parameters: {
      type: "OBJECT",
      properties: {
        key: { type: "STRING", description: "Env var name (e.g. API_SECRET)." },
        value: { type: "STRING", description: "Env var value." },
        dotenv: { type: "STRING", description: "Optional multi-line KEY=VALUE .env block." },
        delete: { type: "BOOLEAN", description: "Set true to delete key." },
      },
    },
  },
  {
    name: "db_execute",
    description:
      "Execute SQL (DDL/DML/SELECT) against the project's ephemeral SQLite DB (exposed as DATABASE_URL), or reset it.",
    parameters: {
      type: "OBJECT",
      properties: {
        query: { type: "STRING", description: "SQL query or migration statements." },
        reset: { type: "BOOLEAN", description: "Drop and recreate the project DB cleanly." },
      },
    },
  },
  {
    name: "db_inspect",
    description:
      "Inspect the project's ephemeral SQLite DB schema: tables, columns, types, PKs, FKs, indexes, and row counts.",
    parameters: {
      type: "OBJECT",
      properties: {},
    },
  },
] as const;

const SHELL_ONLY_TOOL_NAMES = new Set([
  "run_command",
  "start_process",
  "read_process_logs",
  "stop_process",
]);

export function getErenFunctionDeclarations() {
  if (isShellTerminalMode()) {
    return [...EREN_FUNCTION_DECLARATIONS];
  }
  return EREN_FUNCTION_DECLARATIONS.filter((decl) => !SHELL_ONLY_TOOL_NAMES.has(decl.name));
}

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
    CI: "true",
    NODE_ENV: "development",
    DEBIAN_FRONTEND: "noninteractive",
    NPM_CONFIG_YES: "true",
    PIP_NO_INPUT: "1",
    GIT_TERMINAL_PROMPT: "0",
    PAGER: "cat",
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
        stdout += redactSecrets(
          redactIndependentAgentText(chunk.toString("utf8")),
        ).slice(0, MAX_CHECK_OUTPUT_CHARS - stdout.length);
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_CHECK_OUTPUT_CHARS) {
        stderr += redactSecrets(
          redactIndependentAgentText(chunk.toString("utf8")),
        ).slice(0, MAX_CHECK_OUTPUT_CHARS - stderr.length);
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
        stderr: redactSecrets(redactIndependentAgentText(err.message)),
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
      const { resolvePnpmOrFallback } = await import("../workspace/runtime-bin");
      const resolved = resolvePnpmOrFallback("pnpm", ["exec", "tsc", "--noEmit"], root);
      const res = await runFixedProcess(
        resolved.command,
        resolved.args,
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
    toolName === "rename_file" ||
    toolName === "download_file" ||
    toolName === "set_env" ||
    toolName === "db_execute" ||
    isEren7bMutatingTool(toolName)
  );
}

const shared7bHelpers: ErenSharedToolHelpers = {
  protectedPathPattern: PROTECTED_PATH_PATTERN,
  assertErenSafePath,
  assertNotBinaryFile,
  fileExistsOnDisk,
  countOccurrences,
  findNearestMatchingLines,
  buildUnifiedDiff,
  recordChangedFileOnSession,
  buildSecretFreeCheckEnv,
  runFixedProcess,
};

function resolvePreviewProjectDir(
  workspaceOwnerId: string,
  projectId: string,
): Promise<string> {
  const standardDir = workspacePath(workspaceOwnerId, projectId);
  if (existsSync(standardDir)) {
    return Promise.resolve(standardDir);
  }
  const testDir = join(tmpdir(), "eren-test-workspaces", workspaceOwnerId, projectId);
  if (existsSync(testDir)) {
    return Promise.resolve(testDir);
  }
  return ensureWorkspace(workspaceOwnerId, projectId);
}

function resolveScreenshotViewportList(rawViewport: unknown): {
  viewports: ErenViewportSpec[];
  deviceLabel: string;
} {
  const normalized =
    typeof rawViewport === "string" ? rawViewport.trim().toLowerCase() : "both";
  if (normalized === "mobile") {
    return { viewports: [{ ...EREN_VIEWPORT_PRESETS.mobile }], deviceLabel: "390px" };
  }
  if (normalized === "tablet") {
    return { viewports: [{ ...EREN_VIEWPORT_PRESETS.tablet }], deviceLabel: "768px" };
  }
  if (normalized === "desktop") {
    return { viewports: [{ ...EREN_VIEWPORT_PRESETS.desktop }], deviceLabel: "1440px" };
  }
  if (normalized === "all") {
    return {
      viewports: [
        { ...EREN_VIEWPORT_PRESETS.desktop },
        { ...EREN_VIEWPORT_PRESETS.tablet },
        { ...EREN_VIEWPORT_PRESETS.mobile },
      ],
      deviceLabel: "390px",
    };
  }
  // Default "both": desktop 1440x900 (scaled to max-width 1280px) + mobile 390x844
  return {
    viewports: [
      { ...EREN_VIEWPORT_PRESETS.desktop },
      { ...EREN_VIEWPORT_PRESETS.mobile },
    ],
    deviceLabel: "390px",
  };
}

export async function executeErenPreviewCheck(input: {
  workspaceOwnerId: string;
  projectId: string;
  path?: string;
  viewport?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  runner?: ErenLoopConfig["previewCheckRunner"];
}): Promise<Record<string, unknown>> {
  const timeoutMs = Math.max(
    1_000,
    Math.min(30_000, Math.floor(input.timeoutMs ?? EREN_BROWSER_DEFAULT_TIMEOUT_MS)),
  );
  const viewportSpec = resolveViewportSpec({
    preset: input.viewport,
    fallback: "mobile",
  });
  const deviceLabel = `${viewportSpec.width}px`;
  const root = await resolvePreviewProjectDir(input.workspaceOwnerId, input.projectId);
  const relPath =
    typeof input.path === "string" && input.path.trim()
      ? input.path.trim()
      : "index.html";
  const safePath = assertErenSafePath(relPath);
  const absPath = path.join(root, safePath);

  try {
    const stat = await fs.stat(absPath);
    if (!stat.isFile()) {
      return {
        ok: false,
        available: true,
        device: deviceLabel,
        viewport: viewportSpec.label,
        entryPath: safePath,
        previewServerUsed: true,
        error: `Entry file '${safePath}' is not a regular file.`,
      };
    }
  } catch {
    return {
      ok: false,
      available: true,
      device: deviceLabel,
      viewport: viewportSpec.label,
      entryPath: safePath,
      previewServerUsed: true,
      error: `Entry file '${safePath}' does not exist in workspace.`,
    };
  }

  const previewSrv = await startEphemeralErenPreviewServer({
    ownerId: input.workspaceOwnerId,
    projectId: input.projectId,
    rootDir: root,
    entryRelPath: safePath,
  });

  try {
    if (input.runner) {
      const custom = await input.runner({
        url: previewSrv.url,
        viewport: viewportSpec.preset,
        timeoutMs,
        signal: input.signal,
      });
      return {
        device: deviceLabel,
        viewport: viewportSpec.label,
        entryPath: safePath,
        previewServerUsed: true,
        ...custom,
      };
    }

    const workerOut = await runErenBrowserWorker<ErenBrowserCheckWorkerResult>(
      {
        mode: "check",
        url: previewSrv.url,
        timeoutMs,
        viewport: viewportSpec,
      },
      {
        signal: input.signal,
        timeoutMs,
      },
    );

    if (workerOut.aborted) {
      throw new DOMException("preview_check was cancelled.", "AbortError");
    }

    if (
      !workerOut.resolution.executablePath ||
      !workerOut.resolution.playwrightAvailable
    ) {
      return {
        ok: true,
        available: false,
        skipped: true,
        device: deviceLabel,
        viewport: viewportSpec.label,
        entryPath: safePath,
        previewServerUsed: true,
        consoleErrors: [],
        console_errors: [],
        consoleErrorCount: 0,
        pageErrors: [],
        pageErrorCount: 0,
        failedRequests: [],
        failed_requests: [],
        failedRequestCount: 0,
        horizontalOverflow: false,
        horizontal_overflow_at_390px: false,
        reason:
          workerOut.resolution.reason ||
          "NOT VERIFIED: Headless browser not available in container environment.",
      };
    }

    if (workerOut.timedOut || !workerOut.result) {
      return {
        ok: false,
        available: true,
        timedOut: workerOut.timedOut,
        device: deviceLabel,
        viewport: viewportSpec.label,
        entryPath: safePath,
        previewServerUsed: true,
        consoleErrors: [],
        consoleErrorCount: 0,
        pageErrors: [],
        pageErrorCount: 0,
        failedRequests: [],
        failedRequestCount: 0,
        executablePath: workerOut.resolution.executablePath,
        durationMs: workerOut.durationMs,
        error:
          workerOut.stderr ||
          `preview_check timed out after ${timeoutMs}ms.`,
      };
    }

    const parsed = workerOut.result;
    const consoleErrors = Array.isArray(parsed.consoleErrors) ? parsed.consoleErrors : [];
    const pageErrors = Array.isArray(parsed.pageErrors) ? parsed.pageErrors : [];
    const failedRequests = Array.isArray(parsed.failedRequests) ? parsed.failedRequests : [];
    const horizontalOverflow = Boolean(parsed.horizontalOverflow);

    return {
      ok: Boolean(parsed.ok),
      available: true,
      device: deviceLabel,
      viewport: viewportSpec.label,
      entryPath: safePath,
      previewServerUsed: true,
      pageTitle: parsed.pageTitle ?? "",
      page_title: parsed.pageTitle ?? "",
      consoleErrors,
      console_errors: consoleErrors,
      consoleErrorCount: consoleErrors.length,
      pageErrors,
      pageErrorCount: pageErrors.length,
      failedRequests,
      failed_requests: failedRequests,
      failedRequestCount: failedRequests.length,
      outline: Array.isArray(parsed.outline) ? parsed.outline : [],
      horizontalOverflow,
      horizontal_overflow_at_390px: horizontalOverflow,
      scrollWidth: parsed.scrollWidth,
      innerWidth: parsed.innerWidth,
      domSummary: parsed.domSummary,
      executablePath: workerOut.resolution.executablePath,
      durationMs: workerOut.durationMs,
      ...(parsed.error ? { error: parsed.error } : {}),
    };
  } finally {
    await previewSrv.close();
  }
}

export interface ErenPreviewScreenshotMetadata {
  label: string;
  viewport: string;
  cssWidth: number;
  cssHeight: number;
  width: number;
  height: number;
  mimeType: "image/jpeg" | "image/png";
  byteLength: number;
  horizontalOverflow: boolean;
}

export interface ErenPreviewScreenshotResult {
  ok: boolean;
  available: boolean;
  skipped?: boolean;
  timedOut?: boolean;
  device: string;
  entryPath: string;
  previewServerUsed: boolean;
  pageTitle?: string;
  consoleErrors: string[];
  consoleErrorCount: number;
  pageErrors: string[];
  pageErrorCount: number;
  failedRequests: string[];
  failedRequestCount: number;
  overflow390px: boolean;
  horizontalOverflow: boolean;
  screenshots: ErenPreviewScreenshotMetadata[];
  media: ErenToolMediaAttachment[];
  executablePath?: string | null;
  durationMs?: number;
  reason?: string;
  notes?: string;
  error?: string;
}

export async function executeErenPreviewScreenshot(input: {
  workspaceOwnerId: string;
  projectId: string;
  path?: string;
  viewport?: string;
  format?: "jpeg" | "png";
  timeoutMs?: number;
  signal?: AbortSignal;
  runner?: ErenLoopConfig["previewScreenshotRunner"];
}): Promise<ErenPreviewScreenshotResult> {
  let safeRel = input.path ? assertErenSafePath(input.path) : "index.html";
  const { viewports, deviceLabel } = resolveScreenshotViewportList(input.viewport);
  const format: "jpeg" | "png" = input.format === "png" ? "png" : "jpeg";
  const timeoutMs = Math.max(
    1_000,
    Math.min(30_000, Math.floor(input.timeoutMs ?? EREN_BROWSER_DEFAULT_TIMEOUT_MS)),
  );

  let projectDir = "";
  try {
    projectDir = await resolvePreviewProjectDir(input.workspaceOwnerId, input.projectId);
  } catch {
    projectDir = join(tmpdir(), "eren-test-workspaces", input.workspaceOwnerId, input.projectId);
  }

  if (!existsSync(projectDir)) {
    return {
      ok: false,
      available: false,
      device: deviceLabel,
      entryPath: safeRel,
      previewServerUsed: false,
      consoleErrors: [],
      consoleErrorCount: 0,
      pageErrors: [],
      pageErrorCount: 0,
      failedRequests: [],
      failedRequestCount: 0,
      overflow390px: false,
      horizontalOverflow: false,
      screenshots: [],
      media: [],
      error: `Project workspace directory does not exist at '${projectDir}'.`,
    };
  }

  const absPath = join(projectDir, safeRel);
  if (!existsSync(absPath)) {
    const candidates = ["index.html", "index.htm", "public/index.html"];
    const found = candidates.find((c) => existsSync(join(projectDir, c)));
    if (!found) {
      return {
        ok: false,
        available: true,
        device: deviceLabel,
        entryPath: safeRel,
        previewServerUsed: false,
        consoleErrors: [],
        consoleErrorCount: 0,
        pageErrors: [],
        pageErrorCount: 0,
        failedRequests: [],
        failedRequestCount: 0,
        overflow390px: false,
        horizontalOverflow: false,
        screenshots: [],
        media: [],
        error: `Entry page '${safeRel}' was not found in project workspace.`,
      };
    }
    safeRel = found;
  }

  const previewSrv = await startEphemeralErenPreviewServer({
    ownerId: input.workspaceOwnerId,
    projectId: input.projectId,
    rootDir: projectDir,
    entryRelPath: safeRel,
  });

  try {
    if (input.runner) {
      const startedAt = Date.now();
      const custom = await input.runner({
        url: previewSrv.url,
        entryPath: safeRel,
        viewports: viewports.map((v) => v.preset),
        format,
        timeoutMs,
        signal: input.signal,
      });
      const rawShots = Array.isArray(custom.screenshots) ? custom.screenshots : [];
      const media: ErenToolMediaAttachment[] = rawShots.map((shot) => ({
        mimeType: shot.mimeType,
        data: shot.dataBase64,
        label: shot.label,
        viewport: shot.viewport,
        cssWidth: shot.cssWidth,
        cssHeight: shot.cssHeight,
        width: shot.width,
        height: shot.height,
        byteLength: shot.byteLength,
        entryPath: safeRel,
      }));
      const screenshots: ErenPreviewScreenshotMetadata[] = rawShots.map((shot) => ({
        label: shot.label,
        viewport: shot.viewport,
        cssWidth: shot.cssWidth,
        cssHeight: shot.cssHeight,
        width: shot.width,
        height: shot.height,
        mimeType: shot.mimeType,
        byteLength: shot.byteLength,
        horizontalOverflow: Boolean(shot.horizontalOverflow),
      }));
      const consoleErrors = Array.isArray(custom.consoleErrors) ? custom.consoleErrors : [];
      const pageErrors = Array.isArray(custom.pageErrors) ? custom.pageErrors : [];
      const failedRequests = Array.isArray(custom.failedRequests) ? custom.failedRequests : [];
      return {
        ok: Boolean(custom.ok),
        available: Boolean(custom.available),
        device: deviceLabel,
        entryPath: safeRel,
        previewServerUsed: true,
        pageTitle: custom.pageTitle ?? "",
        consoleErrors,
        consoleErrorCount: consoleErrors.length,
        pageErrors,
        pageErrorCount: pageErrors.length,
        failedRequests,
        failedRequestCount: failedRequests.length,
        overflow390px: Boolean(custom.overflow390px),
        horizontalOverflow: Boolean(custom.horizontalOverflow ?? custom.overflow390px),
        screenshots,
        media,
        durationMs: Date.now() - startedAt,
        ...(custom.error ? { error: custom.error } : {}),
      };
    }

    const workerOut = await runErenBrowserWorker<ErenBrowserScreenshotWorkerResult>(
      {
        mode: "screenshot",
        url: previewSrv.url,
        timeoutMs,
        viewports,
        format,
        quality: EREN_DEFAULT_JPEG_QUALITY,
      },
      {
        signal: input.signal,
        timeoutMs,
      },
    );

    if (workerOut.aborted) {
      throw new DOMException("preview_screenshot was cancelled.", "AbortError");
    }

    if (
      !workerOut.resolution.executablePath ||
      !workerOut.resolution.playwrightAvailable
    ) {
      return {
        ok: true,
        available: false,
        skipped: true,
        device: deviceLabel,
        entryPath: safeRel,
        previewServerUsed: true,
        consoleErrors: [],
        consoleErrorCount: 0,
        pageErrors: [],
        pageErrorCount: 0,
        failedRequests: [],
        failedRequestCount: 0,
        overflow390px: false,
        horizontalOverflow: false,
        screenshots: [],
        media: [],
        executablePath: null,
        durationMs: workerOut.durationMs,
        reason:
          workerOut.resolution.reason ||
          "NOT VERIFIED: Headless Chromium screenshot unavailable in container environment.",
        notes: "Headless Chromium screenshot unavailable in container environment.",
      };
    }

    if (workerOut.timedOut || !workerOut.result) {
      return {
        ok: false,
        available: true,
        timedOut: workerOut.timedOut,
        device: deviceLabel,
        entryPath: safeRel,
        previewServerUsed: true,
        consoleErrors: [],
        consoleErrorCount: 0,
        pageErrors: [],
        pageErrorCount: 0,
        failedRequests: [],
        failedRequestCount: 0,
        overflow390px: false,
        horizontalOverflow: false,
        screenshots: [],
        media: [],
        executablePath: workerOut.resolution.executablePath,
        durationMs: workerOut.durationMs,
        error:
          workerOut.stderr ||
          `preview_screenshot timed out after ${timeoutMs}ms.`,
      };
    }

    const parsed = workerOut.result;
    const rawShots = Array.isArray(parsed.screenshots) ? parsed.screenshots : [];
    const media: ErenToolMediaAttachment[] = rawShots.map((shot) => ({
      mimeType: shot.mimeType,
      data: shot.dataBase64,
      label: shot.label,
      viewport: shot.viewport,
      cssWidth: shot.cssWidth,
      cssHeight: shot.cssHeight,
      width: shot.width,
      height: shot.height,
      byteLength: shot.byteLength,
      entryPath: safeRel,
    }));
    const screenshots: ErenPreviewScreenshotMetadata[] = rawShots.map((shot) => ({
      label: shot.label,
      viewport: shot.viewport,
      cssWidth: shot.cssWidth,
      cssHeight: shot.cssHeight,
      width: shot.width,
      height: shot.height,
      mimeType: shot.mimeType,
      byteLength: shot.byteLength,
      horizontalOverflow: Boolean(shot.horizontalOverflow),
    }));
    const consoleErrors = Array.isArray(parsed.consoleErrors) ? parsed.consoleErrors : [];
    const pageErrors = Array.isArray(parsed.pageErrors) ? parsed.pageErrors : [];
    const failedRequests = Array.isArray(parsed.failedRequests) ? parsed.failedRequests : [];

    return {
      ok: Boolean(parsed.ok),
      available: Boolean(parsed.available),
      device: deviceLabel,
      entryPath: safeRel,
      previewServerUsed: true,
      pageTitle: parsed.pageTitle ?? "",
      consoleErrors,
      consoleErrorCount: consoleErrors.length,
      pageErrors,
      pageErrorCount: pageErrors.length,
      failedRequests,
      failedRequestCount: failedRequests.length,
      overflow390px: Boolean(parsed.overflow390px),
      horizontalOverflow: Boolean(parsed.horizontalOverflow),
      screenshots,
      media,
      executablePath: workerOut.resolution.executablePath,
      durationMs: workerOut.durationMs,
      ...(parsed.error ? { error: parsed.error } : {}),
    };
  } finally {
    await previewSrv.close();
  }
}

export async function executeErenToolCall(input: {
  session: ErenSessionState;
  readSet: Set<string>;
  toolName: string;
  args: Record<string, unknown>;
  modelClient?: ErenModelClient;
  config?: ErenLoopConfig;
  signal?: AbortSignal;
  onEvent?: (
    type: "file_changed" | "check_completed" | "plan_updated" | "terminal_output",
    message: string,
    extra?: Record<string, unknown>,
  ) => void;
}): Promise<{
  ok: boolean;
  result: Record<string, unknown>;
  media?: ErenToolMediaAttachment[];
}> {
  const { session, readSet, toolName, args, modelClient, config, signal, onEvent } = input;
  const isWrite =
    isMutatingTool(toolName) ||
    (toolName === "summon_titan" && args.execution_mode === "write_enabled");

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
    let mediaAttachments: ErenToolMediaAttachment[] = [];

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
        assertNotBinaryFile(safePath);
        const file = await readWorkspaceFile(
          session.workspaceOwnerId,
          session.projectId,
          safePath,
        );
        assertNotBinaryFile(safePath, Buffer.from(file.content, "utf8"));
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
          content: redactSecrets(redactIndependentAgentText(textOut)),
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
        const glob = typeof args.glob === "string" ? args.glob.trim() : "";
        const isRegex = Boolean(args.is_regex);
        const maxResults =
          typeof args.max_results === "number" && Number.isFinite(args.max_results)
            ? Math.max(1, Math.min(MAX_SEARCH_RESULTS_HARD, Math.floor(args.max_results)))
            : MAX_SEARCH_RESULTS_DEFAULT;

        const searchResult = await fastSearchWorkspace({
          ownerId: session.workspaceOwnerId,
          projectId: session.projectId,
          query,
          filterPath: filterPath || undefined,
          glob: glob || undefined,
          isRegex,
          maxResults,
          protectedPathPattern: PROTECTED_PATH_PATTERN,
          signal,
        });
        output = {
          ok: true,
          query,
          engine: searchResult.engine,
          matches: searchResult.matches,
          total_matches: searchResult.total_matches,
          truncated: searchResult.truncated,
        };
        break;
      }

      case "edit_file": {
        const safePath = assertErenSafePath(args.path);
        assertNotBinaryFile(safePath);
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
        assertNotBinaryFile(safePath, Buffer.from(existingFile.content, "utf8"));
        const occurrences = countOccurrences(existingFile.content, oldString);
        if (occurrences === 0) {
          const nearestLines = findNearestMatchingLines(existingFile.content, oldString);
          throw new Error(
            `old_string was not found in '${safePath}'.\nNearest matching lines in file:\n${nearestLines}\nUse these exact lines to construct a matching old_string.`,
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
        invalidateWorkspaceLanguageServiceFile(
          session.workspaceOwnerId,
          session.projectId,
          safePath,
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
        assertNotBinaryFile(safePath);
        if (typeof args.content !== "string") {
          throw new Error("write_file requires a string 'content' argument.");
        }
        assertNotBinaryFile(safePath, Buffer.from(args.content, "utf8"));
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
        invalidateWorkspaceLanguageServiceFile(
          session.workspaceOwnerId,
          session.projectId,
          safePath,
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
          linesCount: content.split("\n").length,
          firstLines: content.split("\n").slice(0, 12).join("\n"),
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
        invalidateWorkspaceLanguageServiceFile(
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
        invalidateWorkspaceLanguageServiceFile(
          session.workspaceOwnerId,
          session.projectId,
          fromPath,
        );
        invalidateWorkspaceLanguageServiceFile(
          session.workspaceOwnerId,
          session.projectId,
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


      case "run_command": {
        const rawCommand = typeof args.command === "string" ? args.command.trim() : "";
        if (!rawCommand) {
          throw new Error("run_command requires a 'command' argument.");
        }
        if (!isShellTerminalMode()) {
          throw new Error("run_command is only available in terminal shell mode. Set EREN_TERMINAL_MODE=shell.");
        }
        if (commandMatchesDenyList(rawCommand)) {
          throw new Error("Command matches the terminal deny list (sudo, rm -rf /, curl|sh, ...).");
        }
        const result = await runCommand({
          userId: session.ownerId,
          projectId: session.projectId,
          command: rawCommand,
          cwd: typeof args.cwd === "string" ? args.cwd : ".",
          timeoutMs: typeof args.timeout_ms === "number" && args.timeout_ms > 0 ? args.timeout_ms : DEFAULT_COMMAND_TIMEOUT_MS,
          signal,
          onOutput: (chunk) => {
            onEvent?.("terminal_output", chunk.text, {
              stream: chunk.stream,
              truncated: chunk.truncated,
              totalBytes: chunk.totalBytes,
            });
          },
        });
        const payload = { ...result };
        const statusSummary = result.recovery
          ? `run_command failed (exit ${result.exitCode}, ${result.recovery.category}) (${result.durationMs}ms)`
          : `run_command completed (exit ${result.exitCode}) (${result.durationMs}ms)`;
        onEvent?.("check_completed", statusSummary, payload);
        output = payload;
        break;
      }

      case "start_process": {
        const rawName = typeof args.name === "string" ? args.name.trim() : "";
        const rawCommand = typeof args.command === "string" ? args.command.trim() : "";
        if (!rawName) {
          throw new Error("start_process requires a 'name' argument.");
        }
        if (!rawCommand) {
          throw new Error("start_process requires a 'command' argument.");
        }
        if (!isShellTerminalMode()) {
          throw new Error("start_process is only available in terminal shell mode. Set EREN_TERMINAL_MODE=shell.");
        }
        if (commandMatchesDenyList(rawCommand)) {
          throw new Error("Command matches the terminal deny list.");
        }
        const result = await startProcessWithPort({
          userId: session.ownerId,
          projectId: session.projectId,
          name: rawName,
          command: rawCommand,
          cwd: typeof args.cwd === "string" ? args.cwd : ".",
          onOutput: (chunk) => {
            if (signal?.aborted) return;
            if (session.status !== "running" && session.status !== "queued") return;
            onEvent?.("terminal_output", chunk.text, {
              stream: chunk.stream,
              truncated: chunk.truncated,
              totalBytes: chunk.totalBytes,
              processName: rawName,
            });
          },
        });
        const payload = { ...result };
        onEvent?.(
          "check_completed",
          `start_process '${rawName}' started on port ${result.port}`,
          payload,
        );
        output = payload;
        break;
      }

      case "read_process_logs": {
        if (!isShellTerminalMode()) {
          throw new Error("read_process_logs is only available in terminal shell mode. Set EREN_TERMINAL_MODE=shell.");
        }
        const rawName = typeof args.name === "string" ? args.name.trim() : "";
        if (!rawName) {
          throw new Error("read_process_logs requires a 'name' argument.");
        }
        const result = readProcessLogs({
          userId: session.ownerId,
          projectId: session.projectId,
          name: rawName,
          tail: typeof args.tail === "number" && args.tail > 0 ? args.tail : 50,
        });
        const normalized = result ?? {
          name: rawName,
          projectId: session.projectId,
          port: 0,
          running: false,
          logs: [],
        };
        onEvent?.(
          "check_completed",
          `read_process_logs for '${rawName}': ${normalized.logs.length} lines`,
          normalized,
        );
        output = normalized;
        break;
      }

      case "stop_process": {
        if (!isShellTerminalMode()) {
          throw new Error("stop_process is only available in terminal shell mode. Set EREN_TERMINAL_MODE=shell.");
        }
        const rawName = typeof args.name === "string" ? args.name.trim() : "";
        if (!rawName) {
          throw new Error("stop_process requires a 'name' argument.");
        }
        const result = stopProcess({
          userId: session.ownerId,
          projectId: session.projectId,
          name: rawName,
        });
        onEvent?.(
          "check_completed",
          `stop_process '${rawName}' stopped: ${result.stopped}`,
          result,
        );
        output = result;
        break;
      }

      case "update_plan": {
        const rawSteps = args.steps;
        if (!Array.isArray(rawSteps)) {
          throw new Error("update_plan requires a 'steps' array.");
        }
        const parsedSteps: ErenPlanStep[] = [];
        for (const item of rawSteps) {
          if (!item || typeof item !== "object") continue;
          const desc = String((item as Record<string, unknown>).description ?? "").trim();
          const rawStatus = String((item as Record<string, unknown>).status ?? "pending").trim();
          const status =
            rawStatus === "completed" || rawStatus === "in_progress"
              ? rawStatus
              : "pending";
          if (desc) {
            parsedSteps.push({ description: desc, status });
          }
        }
        if (parsedSteps.length === 0) {
          throw new Error("update_plan requires at least one valid step with a description.");
        }
        session.plan = {
          steps: parsedSteps,
          updatedAt: new Date().toISOString(),
        };
        const completedCount = parsedSteps.filter((s) => s.status === "completed").length;
        onEvent?.(
          "plan_updated",
          `Updated plan: ${completedCount}/${parsedSteps.length} completed`,
          { plan: session.plan },
        );
        output = {
          ok: true,
          stepsCount: parsedSteps.length,
          completedCount,
          steps: parsedSteps,
        };
        break;
      }

      case "preview_screenshot": {
        const usedScreenshots = session.previewScreenshotCount ?? 0;
        if (usedScreenshots >= EREN_MAX_PREVIEW_SCREENSHOTS) {
          output = {
            ok: false,
            available: true,
            capReached: true,
            limit: EREN_MAX_PREVIEW_SCREENSHOTS,
            used: usedScreenshots,
            error: `Max preview_screenshot calls reached for this run (cap is ${EREN_MAX_PREVIEW_SCREENSHOTS}). Use preview_check for further inspections.`,
          };
          break;
        }
        // Increment synchronously BEFORE awaiting async capture so parallel calls also honor exact cap = 2.
        session.previewScreenshotCount = usedScreenshots + 1;

        const rawPath = typeof args.path === "string" ? args.path.trim() : undefined;
        const rawViewport = typeof args.viewport === "string" ? args.viewport.trim() : undefined;
        const format: "jpeg" | "png" = args.format === "png" ? "png" : "jpeg";
        const timeoutMs =
          typeof args.timeout_ms === "number" && Number.isFinite(args.timeout_ms)
            ? args.timeout_ms
            : undefined;
        const shotOutcome = await executeErenPreviewScreenshot({
          workspaceOwnerId: session.workspaceOwnerId,
          projectId: session.projectId,
          path: rawPath,
          viewport: rawViewport,
          format,
          timeoutMs,
          signal,
          runner: config?.previewScreenshotRunner,
        });
        const { media, ...compactMetadata } = shotOutcome;
        mediaAttachments = media;
        output = {
          ...compactMetadata,
          used: session.previewScreenshotCount,
          limit: EREN_MAX_PREVIEW_SCREENSHOTS,
          attachedImageCount: media.length,
        };
        break;
      }

      case "preview_check": {
        const rawPath = typeof args.path === "string" ? args.path.trim() : undefined;
        const rawViewport = typeof args.viewport === "string" ? args.viewport.trim() : undefined;
        const timeoutMs =
          typeof args.timeout_ms === "number" && Number.isFinite(args.timeout_ms)
            ? args.timeout_ms
            : undefined;
        const result = await executeErenPreviewCheck({
          workspaceOwnerId: session.workspaceOwnerId,
          projectId: session.projectId,
          path: rawPath,
          viewport: rawViewport,
          timeoutMs,
          signal,
          runner: config?.previewCheckRunner,
        });
        output = result;
        break;
      }

      case "multi_edit": {
        output = await executeMultiEdit({
          session,
          readSet,
          args,
          config,
          helpers: shared7bHelpers,
          onEvent,
        });
        break;
      }

      case "code_outline": {
        output = await executeCodeOutline({
          session,
          args,
          helpers: shared7bHelpers,
        });
        break;
      }

      case "find_references": {
        output = await executeFindReferences({
          session,
          args,
          helpers: shared7bHelpers,
        });
        break;
      }

      case "get_diagnostics": {
        const diagResult = await executeGetDiagnostics({
          session,
          args,
          config,
          signal,
          helpers: shared7bHelpers,
        });
        onEvent?.(
          "check_completed",
          `get_diagnostics found ${Number(diagResult.errorCount ?? 0)} error(s)`,
          diagResult,
        );
        output = diagResult;
        break;
      }

      case "review_changes": {
        output = await executeReviewChanges({
          session,
          helpers: shared7bHelpers,
        });
        break;
      }

      case "git_inspect": {
        output = await executeGitInspect({
          session,
          args,
          signal,
          helpers: shared7bHelpers,
        });
        break;
      }

      case "web_fetch": {
        output = await executeWebFetch({
          session,
          args,
          signal,
        });
        break;
      }

      case "web_search": {
        output = await executeWebSearch({
          session,
          args,
          config,
          signal,
        });
        break;
      }

      case "download_file": {
        output = await executeDownloadFile({
          session,
          args,
          signal,
          recordChangedFileOnSession,
          onEvent,
        });
        break;
      }

      case "ask_user": {
        const used = session.askedUserCount ?? 0;
        if (used >= EREN_MAX_ASK_USER_CALLS) {
          throw new Error(
            `ask_user limit reached (max ${EREN_MAX_ASK_USER_CALLS} per run). Choose a sensible default and continue.`,
          );
        }
        const question = typeof args.question === "string" ? args.question.trim() : "";
        if (!question) {
          throw new Error("ask_user requires a non-empty 'question'.");
        }
        const options = Array.isArray(args.options)
          ? args.options
              .map((o) => String(o ?? "").trim())
              .filter(Boolean)
              .slice(0, 6)
          : [];
        session.askedUserCount = used + 1;
        output = {
          ok: true,
          pendingUserAnswer: true,
          question,
          options,
        };
        break;
      }

      case "update_project_notes": {
        output = await executeUpdateProjectNotes({
          session,
          readSet,
          args,
          config,
          helpers: shared7bHelpers,
          onEvent,
        });
        break;
      }

      case "preview_interact": {
        const interactRes = await executePreviewInteract({
          session,
          args,
          config,
          signal,
          helpers: shared7bHelpers,
        });
        const lifted = interactRes._mediaAttachments;
        if (Array.isArray(lifted) && lifted.length > 0) {
          mediaAttachments = lifted as ErenToolMediaAttachment[];
          const rest = { ...interactRes };
          delete rest._mediaAttachments;
          output = {
            ...rest,
            attachedImageCount: mediaAttachments.length,
          };
        } else {
          output = interactRes;
        }
        break;
      }

      case "set_env": {
        const shouldDelete = args.delete === true;
        const rawKey = typeof args.key === "string" ? args.key.trim() : "";
        const rawDotenv = typeof args.dotenv === "string" ? args.dotenv : "";

        if (shouldDelete) {
          if (!rawKey) {
            throw new Error("set_env with delete=true requires a 'key'.");
          }
          const delRes = await deleteProjectEnvVar(
            session.workspaceOwnerId,
            session.projectId,
            rawKey,
          );
          output = {
            ok: true,
            operation: "delete",
            deleted: delRes.deleted,
            key: delRes.key,
            activeKeys: delRes.activeKeys,
            redacted: true,
          };
          break;
        }

        if (rawDotenv.trim()) {
          const parsed = parseDotEnvContent(rawDotenv);
          if (Object.keys(parsed).length === 0) {
            throw new Error("set_env dotenv payload contained no valid KEY=VALUE entries.");
          }
          const batchRes = await setProjectEnvVars(
            session.workspaceOwnerId,
            session.projectId,
            parsed,
            { source: "dotenv" },
          );
          output = {
            ok: true,
            operation: "dotenv",
            updatedKeys: batchRes.updatedKeys,
            activeKeys: batchRes.activeKeys,
            redacted: true,
          };
          break;
        }

        if (rawKey) {
          if (typeof args.value !== "string") {
            throw new Error("set_env requires a string 'value' when setting 'key'.");
          }
          const setRes = await setProjectEnvVar(
            session.workspaceOwnerId,
            session.projectId,
            rawKey,
            args.value,
            { source: "set_env" },
          );
          output = {
            ok: true,
            operation: "set",
            updatedKeys: [setRes.key],
            activeKeys: setRes.activeKeys,
            redacted: true,
          };
          break;
        }

        output = {
          ok: true,
          operation: "list",
          activeKeys: getProjectEnvKeys(session.workspaceOwnerId, session.projectId),
          redacted: true,
        };
        break;
      }

      case "db_execute": {
        const shouldReset = args.reset === true;
        const rawQuery = typeof args.query === "string" ? args.query.trim() : "";
        if (!shouldReset && !rawQuery) {
          throw new Error("db_execute requires a non-empty SQL 'query' or reset=true.");
        }
        let resetInfo: Awaited<ReturnType<typeof resetProjectDatabase>> | undefined;
        if (shouldReset) {
          resetInfo = await resetProjectDatabase(
            session.workspaceOwnerId,
            session.projectId,
          );
        }
        if (rawQuery) {
          const sqlRes = await executeProjectSql(
            session.workspaceOwnerId,
            session.projectId,
            rawQuery,
          );
          output = {
            ...sqlRes,
            ...(resetInfo ? { reset: true } : {}),
          };
        } else {
          output = {
            ok: true,
            engine: "sqlite",
            reset: true,
            databaseUrl: resetInfo!.databaseUrl,
          };
        }
        break;
      }

      case "db_inspect": {
        output = (await inspectProjectDatabase(
          session.workspaceOwnerId,
          session.projectId,
        )) as unknown as Record<string, unknown>;
        break;
      }

      case "summon_titan": {
        output = await executeSummonTitan({
          session,
          args,
          modelClient: modelClient ?? defaultErenGeminiClient,
          allDeclarations: getErenFunctionDeclarations(),
          executeTool: (toolInput) =>
            executeErenToolCall({
              ...toolInput,
              modelClient: modelClient ?? defaultErenGeminiClient,
            }),
          config,
          signal,
          onEvent,
        });
        break;
      }

      default:
        throw new Error(
          `Unknown or disallowed tool '${toolName}'.`,
        );
    }

    const auditTarget =
      toolName === "set_env"
        ? String(args.key ?? (args.dotenv ? "dotenv" : "list"))
        : toolName === "db_execute"
          ? args.reset === true
            ? "reset"
            : "sql"
          : toolName === "summon_titan"
            ? `${String(args.titan_name ?? "titan")}:${String(args.execution_mode ?? "")}`
            : String(
                args.path ??
                  args.from_path ??
                  args.check ??
                  args.action ??
                  args.url ??
                  args.query ??
                  args.section ??
                  "",
              );

    await recordGovernanceAudit({
      userId: session.ownerId,
      workspaceId: session.workspaceId,
      action: `eren_tool:${toolName}`,
      resourceType: "eren_session",
      resourceId: session.id,
      status: output.ok === false ? "failed" : "completed",
      metadata: {
        tool: toolName,
        path: auditTarget.slice(0, 200),
        ok: Boolean(output.ok),
      },
    });

    const safeOutput = redactSecretsInObject(output);

    return {
      ok: safeOutput.ok !== false,
      result: safeOutput,
      ...(mediaAttachments.length > 0 ? { media: mediaAttachments } : {}),
    };
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw error;
    }
    const message = redactSecrets(
      redactIndependentAgentText(
        error instanceof Error ? error.message : String(error),
      ),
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
