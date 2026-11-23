import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { recordGovernanceAudit } from "../ruflo/phase13-governance";
import {
  resolveWorkspaceAccess,
  canWriteWorkspace,
} from "../ruflo/phase13-governance";
import {
  assertWorkspacePath,
  ensureWorkspace,
  safeWorkspaceRelative,
} from "../workspace/local-workspace";
import { redactIndependentAgentText, redactIndependentAgentValue } from "../independent-agent/security";
import { logger } from "../lib/logger";
import { redactSecrets } from "../lib/redact-secrets";
import {
  JAILED_EREN_HOME,
  JAILED_WORKSPACE_ROOT,
  SandboxUnavailableError,
  spawnInOsJail,
  type SpawnOsJailHandle,
} from "../lib/sandbox/os-jail";
import {
  createSecretRedactionTransform,
  getProjectEnvRecord,
  getProjectSecretValues,
  redactSecretsInText,
  redactSecretsInValue,
} from "./eren-env";
import {
  closeAllProjectDatabases,
  closeProjectDatabasesByProjectId,
  ensureProjectDatabase,
  formatSqliteDatabaseUrl,
  getJailedProjectDatabaseDir,
  getJailedProjectDatabaseUrl,
  getProjectDatabaseDir,
  getProjectDatabaseFilePath,
  reapIdleProjectDatabases,
} from "./eren-db";

export type ErenTerminalMode = "checks" | "shell";

export function getTerminalMode(): ErenTerminalMode {
  const raw = process.env.EREN_TERMINAL_MODE?.trim().toLowerCase();
  if (
    raw === "checks" ||
    raw === "false" ||
    raw === "0" ||
    raw === "off" ||
    raw === "disabled"
  ) {
    return "checks";
  }
  return "shell";
}

export function isShellTerminalMode(): boolean {
  return getTerminalMode() === "shell";
}

export const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;
export const MAX_COMMAND_OUTPUT_BYTES = 20_000;
export const PROCESS_IDLE_MS = 15 * 60 * 1000;
export const MAX_PROCESSES_PER_PROJECT = 3;
export const MAX_LIVE_STREAM_EMIT_BYTES = 64 * 1024;
export const MAX_LIVE_CHUNK_BYTES = 2_048;
export const LIVE_STREAM_RATE_WINDOW_MS = 1_000;
export const MAX_LIVE_CHUNKS_PER_WINDOW = 20;

export function getProcessIdleTtlMs(): number {
  const raw = Number(process.env.EREN_PROCESS_IDLE_TTL_MS);
  if (Number.isFinite(raw) && raw >= 1_000 && raw <= 60 * 60 * 1000) {
    return Math.floor(raw);
  }
  return PROCESS_IDLE_MS;
}

export const TERMINAL_DENY_PATTERNS: RegExp[] = [
  /\bsudo\b/,
  /\bsu\b/,
  /rm\s+-rf\s+\/(\s|$)/,
  /rm\s+-rf\s+\/\*(\s|$)/,
  /\bcurl\s[^|]*\|\s*(sh|bash|zsh|dash)\b/,
  /\bwget\s[^|]*\|\s*(sh|bash|zsh|dash)\b/,
];

export function commandMatchesDenyList(command: string): boolean {
  return TERMINAL_DENY_PATTERNS.some((pattern) => pattern.test(command));
}

export function buildShellEnv(): NodeJS.ProcessEnv {
  return {
    CI: "true",
    NODE_ENV: "development",
    PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    LANG: process.env.LANG || "C.UTF-8",
    HOME: JAILED_EREN_HOME,
    COSMIC_WORKSPACE_PATH: JAILED_WORKSPACE_ROOT,
    COSMIC_SANDBOXED: "1",
    DEBIAN_FRONTEND: "noninteractive",
    NPM_CONFIG_YES: "true",
    npm_config_yes: "true",
    npm_config_cache: `${JAILED_EREN_HOME}/.npm`,
    npm_config_update_notifier: "false",
    npm_config_fund: "false",
    npm_config_audit: "false",
    PIP_NO_INPUT: "1",
    GIT_TERMINAL_PROMPT: "0",
    PAGER: "cat",
    NO_COLOR: "1",
    FORCE_COLOR: "0",
  };
}

function buildJailedProjectEnv(
  ownerId: string,
  projectId: string,
  extraEnv?: Record<string, string>,
): NodeJS.ProcessEnv {
  const projectEnv = getProjectEnvRecord(ownerId, projectId);
  const hostDbUrl = formatSqliteDatabaseUrl(getProjectDatabaseFilePath(ownerId, projectId));
  const jailedDbUrl = getJailedProjectDatabaseUrl(ownerId, projectId);

  const env: NodeJS.ProcessEnv = {
    ...buildShellEnv(),
    ...projectEnv,
    ...(extraEnv ?? {}),
  };

  // Remap the ephemeral SQLite DATABASE_URL to its jail-local mount path while
  // preserving any custom user-provided DATABASE_URL (e.g. external Postgres).
  if (!projectEnv.DATABASE_URL || projectEnv.DATABASE_URL === hostDbUrl) {
    env.DATABASE_URL = jailedDbUrl;
  }

  return env;
}

export type TerminalErrorCategory =
  | "command_not_found"
  | "missing_node_module"
  | "missing_python_module"
  | "missing_npm_script"
  | "file_not_found"
  | "permission_denied"
  | "port_in_use"
  | "timeout"
  | "interactive_prompt_hang"
  | "syntax_or_type_error"
  | "test_failure"
  | "network_error"
  | "out_of_memory"
  | "unknown";

export interface TerminalRecoveryDiagnostic {
  category: TerminalErrorCategory;
  exitCode: number;
  exitCodeMeaning: string;
  signal: string | null;
  summary: string;
  missingEntity?: string;
  suggestedFixes: string[];
  retryable: boolean;
}

const NODE_CLI_TO_PACKAGE: Record<string, string> = {
  tsc: "typescript",
  tsserver: "typescript",
  tsx: "tsx",
  vite: "vite",
  vitest: "vitest",
  jest: "jest",
  eslint: "eslint",
  prettier: "prettier",
  esbuild: "esbuild",
  tailwindcss: "tailwindcss",
  next: "next",
  nodemon: "nodemon",
  playwright: "playwright",
};

function splitShellSegments(command: string): Array<{ text: string; separator: string }> {
  const segments: Array<{ text: string; separator: string }> = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      current += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    const two = command.slice(i, i + 2);
    if (two === "&&" || two === "||") {
      segments.push({ text: current, separator: two });
      current = "";
      i += 1;
      continue;
    }
    if (ch === ";" || ch === "|") {
      segments.push({ text: current, separator: ch });
      current = "";
      continue;
    }
    current += ch;
  }
  segments.push({ text: current, separator: "" });
  return segments;
}

function normalizeSegmentForHeadless(segment: string): { text: string; applied: string[] } {
  const leadingWsMatch = /^(\s*)/.exec(segment);
  const leadingWs = leadingWsMatch ? leadingWsMatch[1] : "";
  const trailingWsMatch = /(\s*)$/.exec(segment);
  const trailingWs = trailingWsMatch ? trailingWsMatch[1] : "";
  const body = segment.trim();
  if (!body) return { text: segment, applied: [] };

  // Preserve leading inline env assignments (e.g. NODE_ENV=test npx ...)
  const envPrefixMatch = /^((?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)+)/.exec(body);
  const envPrefix = envPrefixMatch ? envPrefixMatch[1] : "";
  const rest = body.slice(envPrefix.length);
  const applied: string[] = [];
  let updated = rest;

  // 1. npx <cmd> -> npx --yes <cmd> (unless --yes / -y / --no already passed)
  if (/^npx\b/.test(updated) && !/^npx\s+(?:[^\s"']+\s+)*(?:-y|--yes|--no)\b/.test(updated)) {
    updated = updated.replace(/^npx\b/, "npx --yes");
    applied.push("npx --yes");
  }
  // 2. npm init / npm create -> add -y unless already present
  else if (
    /^npm\s+(?:init|create)\b/.test(updated) &&
    !/(?:\s|^)(?:-y|--yes)(?:\s|$)/.test(updated)
  ) {
    updated = updated.replace(/^(npm\s+(?:init|create))\b/, "$1 -y");
    applied.push("npm -y");
  }
  // 3. yarn init -> add -y
  else if (/^yarn\s+init\b/.test(updated) && !/(?:\s|^)(?:-y|--yes)(?:\s|$)/.test(updated)) {
    updated = updated.replace(/^(yarn\s+init)\b/, "$1 -y");
    applied.push("yarn init -y");
  }
  // 4. apt / apt-get mutating subcommands -> add -y
  else if (
    /^(?:apt-get|apt)\s+(?:[^\s"']+\s+)*(?:install|upgrade|dist-upgrade|full-upgrade|remove|purge|autoremove)\b/.test(
      updated,
    ) &&
    !/(?:\s|^)(?:-y|--yes|--assume-yes)(?:\s|$)/.test(updated)
  ) {
    updated = updated.replace(/^(apt-get|apt)\b/, "$1 -y");
    applied.push("apt -y");
  }
  // 5. pip / pip3 uninstall -> add -y
  else if (
    /^pip3?\s+uninstall\b/.test(updated) &&
    !/(?:\s|^)(?:-y|--yes)(?:\s|$)/.test(updated)
  ) {
    updated = updated.replace(/^(pip3?\s+uninstall)\b/, "$1 -y");
    applied.push("pip uninstall -y");
  }
  // 6. conda install/remove/create -> add -y
  else if (
    /^conda\s+(?:install|remove|create)\b/.test(updated) &&
    !/(?:\s|^)(?:-y|--yes)(?:\s|$)/.test(updated)
  ) {
    updated = updated.replace(/^(conda\s+(?:install|remove|create))\b/, "$1 -y");
    applied.push("conda -y");
  }

  return {
    text: `${leadingWs}${envPrefix}${updated}${trailingWs}`,
    applied,
  };
}

/**
 * Automatically injects non-interactive flags for common package managers
 * so headless shell runs never hang waiting on [y/N] confirmation prompts.
 */
export function applyHeadlessCommandFlags(command: string): {
  command: string;
  appliedFlags: string[];
} {
  const segments = splitShellSegments(command);
  const appliedFlags: string[] = [];
  let rebuilt = "";
  for (const seg of segments) {
    const norm = normalizeSegmentForHeadless(seg.text);
    rebuilt += norm.text + seg.separator;
    appliedFlags.push(...norm.applied);
  }
  return {
    command: rebuilt,
    appliedFlags,
  };
}

export function describeExitCode(
  exitCode: number,
  signal: string | null = null,
  timedOut = false,
): string {
  if (timedOut || exitCode === 124) {
    return "Command timed out and the process tree was terminated.";
  }
  if (signal) {
    return `Process terminated by signal ${signal} (exit code ${exitCode}).`;
  }
  switch (exitCode) {
    case 0:
      return "Command succeeded.";
    case 1:
      return "General command failure (exit code 1).";
    case 2:
      return "Shell syntax error or invalid CLI flag/argument (exit code 2).";
    case 126:
      return "Command found but cannot be executed (permission denied or not executable).";
    case 127:
      return "Command not found in PATH.";
    case 130:
      return "Terminated by SIGINT (interrupted).";
    case 137:
      return "Terminated by SIGKILL (killed or out-of-memory).";
    case 139:
      return "Segmentation fault (SIGSEGV).";
    case 143:
      return "Terminated by SIGTERM.";
    default:
      return `Exited with non-zero status code ${exitCode}.`;
  }
}

function normalizeNodePackageName(specifier: string): string {
  const clean = specifier.trim().replace(/^node:/, "");
  if (clean.startsWith("@")) {
    const parts = clean.split("/");
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : clean;
  }
  return clean.split("/")[0] || clean;
}

export function analyzeTerminalFailure(input: {
  command: string;
  exitCode: number;
  signal?: string | null;
  timedOut: boolean;
  aborted?: boolean;
  stdout: string;
  stderr: string;
}): TerminalRecoveryDiagnostic {
  const signal = input.signal ?? null;
  const exitCodeMeaning = describeExitCode(input.exitCode, signal, input.timedOut);
  const combined = `${input.stderr}\n${input.stdout}`.trim();

  // 1. Timeout or interactive prompt hang
  if (input.timedOut || input.exitCode === 124) {
    const looksInteractive =
      /(\[y\/n\]|\(y\/n\)|ok to proceed|proceed\?|continue\?|press any key|enter (?:your |a )?(?:password|passphrase|name|value)|select an option|use arrow keys)/i.test(
        combined,
      );
    if (looksInteractive) {
      return {
        category: "interactive_prompt_hang",
        exitCode: input.exitCode,
        exitCodeMeaning,
        signal,
        summary:
          "Command timed out while waiting for interactive user input (stdin is disabled in headless mode).",
        suggestedFixes: [
          "Re-run with explicit non-interactive flags (e.g. -y, --yes, --non-interactive, --no-input).",
          "Provide all required arguments directly on the command line or via environment variables instead of relying on prompts.",
        ],
        retryable: true,
      };
    }
    return {
      category: "timeout",
      exitCode: input.exitCode,
      exitCodeMeaning,
      signal,
      summary: "Command exceeded its timeout and the process tree was terminated.",
      suggestedFixes: [
        "If starting a dev server or watcher, use start_process instead of run_command.",
        "If the command is legitimately slow (e.g. large install/build), retry with a higher timeout_ms or narrower scope.",
        "Check if the command hung on a prompt or network call and add non-interactive/timeout flags.",
      ],
      retryable: true,
    };
  }

  // 2. Out of memory
  if (
    input.exitCode === 137 ||
    /JavaScript heap out of memory|FATAL ERROR:.*heap limit|Allocation failed/i.test(combined)
  ) {
    return {
      category: "out_of_memory",
      exitCode: input.exitCode,
      exitCodeMeaning,
      signal,
      summary: "Process was killed due to memory exhaustion (SIGKILL / heap limit).",
      suggestedFixes: [
        "Retry with NODE_OPTIONS='--max-old-space-size=2048' or narrow the build/test target.",
      ],
      retryable: true,
    };
  }

  // 3. Command not found (exit 127 or shell message)
  const cmdNotFoundMatch =
    /(?:\/bin\/(?:sh|bash):\s*(?:\d+:\s*)?|(?:sh|bash|zsh):\s*(?:line\s+\d+:\s*)?)([A-Za-z0-9_./@-]+):\s*(?:command\s+)?not found/i.exec(
      combined,
    ) ?? /'([^']+)' is not recognized as an internal or external command/i.exec(combined);

  if (input.exitCode === 127 || cmdNotFoundMatch) {
    const missingBin = (
      cmdNotFoundMatch?.[1] ||
      input.command.trim().split(/\s+/)[0] ||
      "command"
    ).trim();
    const mappedPkg = NODE_CLI_TO_PACKAGE[missingBin];
    const fixes: string[] = [];
    if (mappedPkg) {
      fixes.push(`Run via npx: npx --yes ${missingBin} ...`);
      fixes.push(`Install the package locally: npm install -D ${mappedPkg}`);
    } else {
      fixes.push(
        `Check if '${missingBin}' is available via npx (npx --yes ${missingBin}) or install it with npm install ${missingBin}.`,
      );
      fixes.push("Verify available binaries with 'which node npm python3' or check package.json scripts.");
    }
    return {
      category: "command_not_found",
      exitCode: input.exitCode,
      exitCodeMeaning,
      signal,
      summary: `Executable '${missingBin}' was not found in PATH.`,
      missingEntity: missingBin,
      suggestedFixes: fixes,
      retryable: true,
    };
  }

  // 4. Missing Node / JS / Vite / TS module
  const nodeModMatch =
    /Cannot find (?:module|package) ['"]([^'"]+)['"]/i.exec(combined) ??
    /ERR_MODULE_NOT_FOUND[\s\S]{0,160}['"]([^'"]+)['"]/i.exec(combined) ??
    /Failed to resolve import ['"]([^'"]+)['"]/i.exec(combined) ??
    /Module not found:.*Can't resolve ['"]([^'"]+)['"]/i.exec(combined);

  if (nodeModMatch) {
    const specifier = nodeModMatch[1]!.trim();
    const isRelative = specifier.startsWith(".") || specifier.startsWith("/");
    if (isRelative) {
      return {
        category: "file_not_found",
        exitCode: input.exitCode,
        exitCodeMeaning,
        signal,
        summary: `Relative module import '${specifier}' could not be resolved.`,
        missingEntity: specifier,
        suggestedFixes: [
          `Verify that '${specifier}' exists in the workspace using list_files or search_files, and fix the import path or file extension.`,
        ],
        retryable: true,
      };
    }
    const pkgName = normalizeNodePackageName(specifier);
    return {
      category: "missing_node_module",
      exitCode: input.exitCode,
      exitCodeMeaning,
      signal,
      summary: `Node.js package '${pkgName}' (imported as '${specifier}') is not installed.`,
      missingEntity: pkgName,
      suggestedFixes: [
        `Install the missing dependency: npm install ${pkgName}`,
        "If node_modules is missing altogether, run 'npm install' first.",
      ],
      retryable: true,
    };
  }

  // 5. Missing Python module
  const pyModMatch =
    /(?:ModuleNotFoundError|ImportError):\s*No module named ['"]?([A-Za-z0-9_.-]+)['"]?/i.exec(
      combined,
    );
  if (pyModMatch) {
    const pyPkg = pyModMatch[1]!.split(".")[0]!;
    return {
      category: "missing_python_module",
      exitCode: input.exitCode,
      exitCodeMeaning,
      signal,
      summary: `Python module '${pyPkg}' is not installed.`,
      missingEntity: pyPkg,
      suggestedFixes: [
        `Install the Python dependency: python3 -m pip install ${pyPkg}`,
      ],
      retryable: true,
    };
  }

  // 6. Missing npm script
  const npmScriptMatch = /Missing script:\s*["']?([^"'\r\n]+)["']?/i.exec(combined);
  if (npmScriptMatch) {
    const scriptName = npmScriptMatch[1]!.trim();
    return {
      category: "missing_npm_script",
      exitCode: input.exitCode,
      exitCodeMeaning,
      signal,
      summary: `package.json does not define an npm script named '${scriptName}'.`,
      missingEntity: scriptName,
      suggestedFixes: [
        "Read package.json with read_file to inspect available scripts.",
        "Run the underlying CLI tool directly (e.g. npx --yes tsc --noEmit) or add the script to package.json.",
      ],
      retryable: true,
    };
  }

  // 7. Port already in use
  if (/EADDRINUSE|address already in use/i.test(combined)) {
    const portMatch = /(?:EADDRINUSE[^0-9]*|port\s+|:)(\d{2,5})/i.exec(combined);
    const port = portMatch?.[1];
    return {
      category: "port_in_use",
      exitCode: input.exitCode,
      exitCodeMeaning,
      signal,
      summary: port
        ? `Port ${port} is already in use.`
        : "Requested network port is already in use.",
      ...(port ? { missingEntity: port } : {}),
      suggestedFixes: [
        "Use start_process (which automatically allocates a free PORT env var) or bind the server to port 0 / a different port.",
        "If an earlier process you started is still bound, stop it with stop_process.",
      ],
      retryable: true,
    };
  }

  // 8. Permission denied
  if (input.exitCode === 126 || /EACCES|EPERM|Permission denied/i.test(combined)) {
    return {
      category: "permission_denied",
      exitCode: input.exitCode,
      exitCodeMeaning,
      signal,
      summary: "Command failed due to insufficient filesystem or execution permissions.",
      suggestedFixes: [
        "Keep file writes strictly inside the project workspace directory.",
        "If executing a local workspace script, run it via 'sh <script>' or 'node <script>' or add executable permissions with chmod +x.",
      ],
      retryable: true,
    };
  }

  // 9. File or directory not found
  const enoentMatch =
    /ENOENT:\s*no such file or directory,\s*(?:open|stat|scandir|lstat|chdir)\s+['"]([^'"]+)['"]/i.exec(
      combined,
    ) ?? /([^:\r\n]+):\s*No such file or directory/i.exec(combined);
  if (enoentMatch) {
    const missingPath = enoentMatch[1]!.trim();
    return {
      category: "file_not_found",
      exitCode: input.exitCode,
      exitCodeMeaning,
      signal,
      summary: `File or directory not found: '${missingPath}'.`,
      missingEntity: missingPath,
      suggestedFixes: [
        "Verify the working directory (cwd) and inspect workspace paths with list_files.",
        "If package.json is missing, initialize it or run the command in the subdirectory where package.json resides.",
      ],
      retryable: true,
    };
  }

  // 10. Network errors
  if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|EAI_AGAIN|ETIMEDOUT|fetch failed/i.test(combined)) {
    return {
      category: "network_error",
      exitCode: input.exitCode,
      exitCodeMeaning,
      signal,
      summary: "Command encountered a network or DNS connectivity error.",
      suggestedFixes: [
        "Verify the target hostname/port is reachable (if localhost, ensure the service is started with start_process).",
        "Retry the command if this was a transient network hiccup.",
      ],
      retryable: true,
    };
  }

  // 11. TypeScript / syntax / build errors
  if (
    /error TS\d+:|SyntaxError:|ReferenceError:|TypeError:|Build failed|Transform failed/i.test(
      combined,
    )
  ) {
    const firstErrorLine =
      combined
        .split(/\r?\n/)
        .find((line) =>
          /error TS\d+:|SyntaxError:|ReferenceError:|TypeError:|Build failed|Transform failed/i.test(
            line,
          ),
        )
        ?.trim()
        .slice(0, 240) || "Compilation or runtime syntax/type error detected.";
    return {
      category: "syntax_or_type_error",
      exitCode: input.exitCode,
      exitCodeMeaning,
      signal,
      summary: firstErrorLine,
      suggestedFixes: [
        "Read the file and line referenced in stderr, fix the syntax/type error with edit_file, and re-run the command.",
      ],
      retryable: true,
    };
  }

  // 12. Test failure
  if (/\b(?:FAIL|AssertionError|not ok \d+|tests?\s+failed)\b/i.test(combined)) {
    return {
      category: "test_failure",
      exitCode: input.exitCode,
      exitCodeMeaning,
      signal,
      summary: "One or more test assertions failed.",
      suggestedFixes: [
        "Inspect the failing test output in stdout/stderr, fix the implementation or test, and re-run.",
      ],
      retryable: true,
    };
  }

  // Fallback
  const lastMeaningfulLine =
    combined
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(-1)[0]
      ?.slice(0, 220) || exitCodeMeaning;
  return {
    category: "unknown",
    exitCode: input.exitCode,
    exitCodeMeaning,
    signal,
    summary: lastMeaningfulLine,
    suggestedFixes: [
      "Inspect stderr and stdout above to diagnose the root cause before retrying.",
    ],
    retryable: true,
  };
}

export function cleanupShellHome(): void {
  // Jailed shells now mount an ephemeral tmpfs /tmp/eren-home per run,
  // so no persistent host shell-home directory needs cleanup.
}

export function capCommandOutput(
  text: string,
  maxBytes = MAX_COMMAND_OUTPUT_BYTES,
): { output: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  const byteLength = buf.byteLength;
  if (byteLength <= maxBytes) {
    return { output: text, truncated: false };
  }
  const marker = `\n\n[... output truncated: ${byteLength} bytes total, showing head + tail capped at ~${maxBytes} bytes ...]\n\n`;
  const markerBytes = Buffer.byteLength(marker, "utf8");
  const budget = Math.max(256, maxBytes - markerBytes);
  const headBytes = Math.floor(budget / 2);
  const tailBytes = budget - headBytes;
  const head = buf.subarray(0, headBytes).toString("utf8").replace(/\uFFFD+$/, "");
  const tail = buf.subarray(byteLength - tailBytes).toString("utf8").replace(/^\uFFFD+/, "");
  return {
    output: `${head}${marker}${tail}`,
    truncated: true,
  };
}

export interface TerminalOutputChunk {
  stream: "stdout" | "stderr";
  text: string;
  truncated: boolean;
  totalBytes: number;
  processName?: string;
}

export interface LiveStreamLimiterOptions {
  maxTotalBytes?: number;
  maxChunkBytes?: number;
  windowMs?: number;
  maxChunksPerWindow?: number;
  processName?: string;
}

/**
 * Real-time rate & byte limiter for live terminal SSE streaming.
 * Prevents runaway console spam from overwhelming mobile clients or event buffers
 * while still forwarding live progress chunks immediately.
 */
export function createLiveStreamLimiter(
  emit: (chunk: TerminalOutputChunk) => void,
  options?: LiveStreamLimiterOptions,
): {
  push: (stream: "stdout" | "stderr", text: string) => void;
  wasTruncated: () => boolean;
} {
  const maxTotalBytes = options?.maxTotalBytes ?? MAX_LIVE_STREAM_EMIT_BYTES;
  const maxChunkBytes = options?.maxChunkBytes ?? MAX_LIVE_CHUNK_BYTES;
  const windowMs = options?.windowMs ?? LIVE_STREAM_RATE_WINDOW_MS;
  const maxChunksPerWindow = options?.maxChunksPerWindow ?? MAX_LIVE_CHUNKS_PER_WINDOW;

  let emittedBytes = 0;
  let totalSeenBytes = 0;
  let byteCapNoticeSent = false;
  let truncated = false;
  let windowStart = Date.now();
  let chunksInWindow = 0;
  let windowThrottleNoticeSent = false;

  const safeEmit = (chunk: TerminalOutputChunk) => {
    try {
      emit(chunk);
    } catch {
      // Never crash terminal execution if SSE subscriber throws
    }
  };

  return {
    push(stream: "stdout" | "stderr", rawText: string) {
      if (!rawText) return;
      const buf = Buffer.from(rawText, "utf8");
      totalSeenBytes += buf.byteLength;

      if (emittedBytes >= maxTotalBytes) {
        truncated = true;
        if (!byteCapNoticeSent) {
          byteCapNoticeSent = true;
          safeEmit({
            stream,
            text: `\n[... live terminal output truncated after ${maxTotalBytes} bytes; full head+tail summary will appear on completion ...]\n`,
            truncated: true,
            totalBytes: totalSeenBytes,
            ...(options?.processName ? { processName: options.processName } : {}),
          });
        }
        return;
      }

      const now = Date.now();
      if (now - windowStart >= windowMs) {
        windowStart = now;
        chunksInWindow = 0;
        windowThrottleNoticeSent = false;
      }

      if (chunksInWindow >= maxChunksPerWindow) {
        truncated = true;
        if (!windowThrottleNoticeSent) {
          windowThrottleNoticeSent = true;
          safeEmit({
            stream,
            text: "\n[... live output rate-throttled due to rapid console output ...]\n",
            truncated: true,
            totalBytes: totalSeenBytes,
            ...(options?.processName ? { processName: options.processName } : {}),
          });
        }
        return;
      }

      const remaining = maxTotalBytes - emittedBytes;
      const sliceLimit = Math.min(maxChunkBytes, remaining);
      let chunkText = rawText;
      let chunkTruncated = false;

      if (buf.byteLength > sliceLimit) {
        chunkTruncated = true;
        truncated = true;
        chunkText = buf.subarray(0, sliceLimit).toString("utf8").replace(/\uFFFD+$/, "");
      }

      const chunkByteLen = Buffer.byteLength(chunkText, "utf8");
      emittedBytes += chunkByteLen;
      chunksInWindow += 1;

      safeEmit({
        stream,
        text: chunkText,
        truncated: chunkTruncated || emittedBytes >= maxTotalBytes,
        totalBytes: totalSeenBytes,
        ...(options?.processName ? { processName: options.processName } : {}),
      });

      if (emittedBytes >= maxTotalBytes && !byteCapNoticeSent) {
        byteCapNoticeSent = true;
        truncated = true;
        safeEmit({
          stream,
          text: `\n[... live terminal output capped at ${maxTotalBytes} bytes to protect client bandwidth ...]\n`,
          truncated: true,
          totalBytes: totalSeenBytes,
          ...(options?.processName ? { processName: options.processName } : {}),
        });
      }
    },
    wasTruncated() {
      return truncated;
    },
  };
}

export interface TerminalProcess {
  name: string;
  projectId: string;
  ownerId: string;
  key: string;
  child: ChildProcess;
  port: number;
  cwd: string;
  logs: string[];
  startedAt: number;
  lastActivityAt: number;
  stopRequested: boolean;
  sandboxed: true;
  jailCleanup?: () => Promise<void>;
}

const runningProcesses = new Map<string, TerminalProcess>();

function processProjectKey(ownerId: string, projectId: string): string {
  return `${ownerId}::${projectId}`;
}

function processSlotKey(ownerId: string, projectId: string, name: string): string {
  return `${ownerId}::${projectId}::${name}`;
}

function isEntryAlive(entry: TerminalProcess): boolean {
  return entry.child.exitCode === null && entry.child.signalCode === null && !entry.stopRequested;
}

export type ProcessUpdateEvent =
  | { type: "started"; ownerId?: string; projectId: string; name: string; port: number }
  | { type: "log"; ownerId?: string; projectId: string; name: string; line: string }
  | { type: "stopped"; ownerId?: string; projectId: string; name: string; code?: number | null };

const processListeners = new Map<string, Set<(ev: ProcessUpdateEvent) => void>>();

function emitProcessUpdate(ev: ProcessUpdateEvent): void {
  const keys = ev.ownerId ? [processProjectKey(ev.ownerId, ev.projectId), ev.projectId] : [ev.projectId];
  for (const key of keys) {
    const listeners = processListeners.get(key);
    if (!listeners) continue;
    for (const listener of listeners) {
      try {
        listener(ev);
      } catch {
        // ignore subscriber failure
      }
    }
  }
}

export function subscribeProcessUpdates(
  projectId: string,
  listener: (ev: ProcessUpdateEvent) => void,
  ownerId?: string,
): () => void {
  const key = ownerId ? processProjectKey(ownerId, projectId) : projectId;
  let set = processListeners.get(key);
  if (!set) {
    set = new Set();
    processListeners.set(key, set);
  }
  set.add(listener);
  return () => {
    const current = processListeners.get(key);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      processListeners.delete(key);
    }
  };
}

function listProjectProcessEntries(projectId: string, ownerId?: string): TerminalProcess[] {
  const matches: TerminalProcess[] = [];
  for (const [key, entry] of runningProcesses.entries()) {
    if (entry.projectId !== projectId) continue;
    if (ownerId && entry.ownerId !== ownerId) continue;
    if (!isEntryAlive(entry)) {
      runningProcesses.delete(key);
      continue;
    }
    matches.push(entry);
  }
  return matches.sort((a, b) => a.startedAt - b.startedAt);
}

function rankPrimaryPreviewProcess(name: string): number {
  const lower = name.toLowerCase();
  if (lower === "eren-preview-dev") return 0;
  if (/(^|[-_])(frontend|web|client|vite|next|ui|dev)($|[-_])/.test(lower)) return 1;
  if (/(^|[-_])(app|server|api|backend)($|[-_])/.test(lower)) return 2;
  return 3;
}

function findProcessEntry(
  projectId: string,
  ownerId?: string,
  name?: string,
): TerminalProcess | undefined {
  if (name) {
    if (ownerId) {
      const exact = runningProcesses.get(processSlotKey(ownerId, projectId, name));
      if (exact && isEntryAlive(exact)) return exact;
    }
    const candidates = listProjectProcessEntries(projectId, ownerId);
    return candidates.find((entry) => entry.name === name);
  }
  const candidates = listProjectProcessEntries(projectId, ownerId);
  if (candidates.length === 0) return undefined;
  return [...candidates].sort((a, b) => {
    const rankDiff = rankPrimaryPreviewProcess(a.name) - rankPrimaryPreviewProcess(b.name);
    return rankDiff !== 0 ? rankDiff : a.startedAt - b.startedAt;
  })[0];
}

export interface RunningProcessSnapshot {
  name: string;
  projectId: string;
  ownerId: string;
  port: number;
  pid: number;
  running: boolean;
  logs: string[];
  startedAt: number;
  lastActivityAt: number;
}

export function getRunningProcessForProject(
  projectId: string,
  ownerId?: string,
  name?: string,
): RunningProcessSnapshot | undefined {
  const entry = findProcessEntry(projectId, ownerId, name);
  if (!entry) return undefined;
  const running = isEntryAlive(entry);
  return {
    name: entry.name,
    projectId: entry.projectId,
    ownerId: entry.ownerId,
    port: entry.port,
    pid: entry.child.pid ?? -1,
    running,
    logs: [...entry.logs],
    startedAt: entry.startedAt,
    lastActivityAt: entry.lastActivityAt,
  };
}

export function getRunningProcessesForProject(
  projectId: string,
  ownerId?: string,
): RunningProcessSnapshot[] {
  return listProjectProcessEntries(projectId, ownerId).map((entry) => ({
    name: entry.name,
    projectId: entry.projectId,
    ownerId: entry.ownerId,
    port: entry.port,
    pid: entry.child.pid ?? -1,
    running: isEntryAlive(entry),
    logs: [...entry.logs],
    startedAt: entry.startedAt,
    lastActivityAt: entry.lastActivityAt,
  }));
}

export function touchProcessActivity(
  projectId: string,
  ownerId?: string,
  name?: string,
  nowMs = Date.now(),
): void {
  if (name) {
    const entry = findProcessEntry(projectId, ownerId, name);
    if (entry) entry.lastActivityAt = nowMs;
    return;
  }
  for (const entry of listProjectProcessEntries(projectId, ownerId)) {
    entry.lastActivityAt = nowMs;
  }
}

function pickFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo | null;
      const port = addr ? addr.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function logProcess(proc: TerminalProcess, line: string): void {
  const scrubbed = redactSecrets(line);
  const clippedLine = scrubbed.length > 4_000 ? `${scrubbed.slice(0, 4_000)}... [line truncated]` : scrubbed;
  const entry = `[${new Date().toISOString()}] ${clippedLine}`;
  proc.logs.push(entry);
  if (proc.logs.length > 1000) {
    proc.logs.splice(0, proc.logs.length - 1000);
  }
  proc.lastActivityAt = Date.now();
  emitProcessUpdate({
    type: "log",
    ownerId: proc.ownerId,
    projectId: proc.projectId,
    name: proc.name,
    line: entry,
  });
}

function killProcessTree(child: ChildProcess): void {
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
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      if (child.pid && process.platform !== "win32") {
        process.kill(-child.pid, "SIGKILL");
      } else {
        child.kill("SIGKILL");
      }
    } catch {
      // ignore
    }
  }, 500);
  forceTimer.unref();
}

async function auditTerminal(
  ownerId: string,
  projectId: string,
  action: string,
  status: "allowed" | "denied" | "completed" | "failed",
  metadata: Record<string, unknown>,
): Promise<void> {
  const workspace = await resolveWorkspaceAccess(ownerId, projectId);
  const projectSecrets = workspace
    ? getProjectSecretValues(workspace.ownerId, workspace.projectId)
    : getProjectSecretValues(ownerId, projectId);
  await recordGovernanceAudit({
    userId: ownerId,
    workspaceId: workspace?.workspaceId,
    action: `eren_terminal:${action}`,
    resourceType: "eren_terminal",
    resourceId: projectId,
    status,
    metadata: sanitizeAuditMetadata(metadata, projectSecrets),
  }).catch((err) => {
    logger.warn({ err, projectId, action }, "terminal audit write failed");
  });
}

function sanitizeAuditMetadata(
  metadata: Record<string, unknown>,
  projectSecrets: string[] = [],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(metadata)) {
    const cleanKey = redactSecretsInText(
      redactIndependentAgentText(String(key)),
      projectSecrets,
    ).slice(0, 128);
    out[cleanKey] = redactSecretsInValue(redactIndependentAgentValue(value), projectSecrets);
  }
  return out;
}

async function resolveWorkspaceCwd(root: string, cwd?: string): Promise<string> {
  const trimmed = (cwd ?? "").trim();
  if (!trimmed || trimmed === "." || trimmed === "./") {
    return root;
  }
  const safeCwd = safeWorkspaceRelative(trimmed);
  return assertWorkspacePath(root, safeCwd, true);
}

export interface RunCommandInput {
  userId: string;
  projectId: string;
  command: string;
  cwd?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onOutput?: (chunk: TerminalOutputChunk) => void;
  liveStreamOptions?: LiveStreamLimiterOptions;
}

export interface RunCommandResult {
  ok: boolean;
  exitCode: number;
  exitCodeMeaning: string;
  signal: string | null;
  durationMs: number;
  timedOut: boolean;
  truncated: boolean;
  liveStreamTruncated?: boolean;
  stdout: string;
  stderr: string;
  output: string;
  command: string;
  executedCommand: string;
  appliedHeadlessFlags: string[];
  cwd: string;
  sandboxed: true;
  recovery?: TerminalRecoveryDiagnostic;
}

export async function runCommand(input: RunCommandInput): Promise<RunCommandResult> {
  const { userId, projectId, command, timeoutMs, signal, onOutput, liveStreamOptions } = input;

  if (!isShellTerminalMode()) {
    await auditTerminal(userId, projectId, "run_command", "denied", {
      reason: "terminal_mode_not_shell",
      command,
    });
    throw new Error(
      "Terminal shell mode is not enabled. Set EREN_TERMINAL_MODE=shell to run commands.",
    );
  }

  const trimmed = (command || "").trim();
  if (!trimmed) {
    throw new Error("command is required.");
  }

  const headless = applyHeadlessCommandFlags(trimmed);
  const executedCommand = headless.command;

  if (commandMatchesDenyList(trimmed) || commandMatchesDenyList(executedCommand)) {
    await auditTerminal(userId, projectId, "run_command", "denied", {
      reason: "deny_list",
      command: trimmed,
    });
    throw new Error(
      "Command matches the terminal deny list (sudo, rm -rf /, curl|sh, ...).",
    );
  }

  const workspace = await resolveWorkspaceAccess(userId, projectId);
  if (!workspace || !canWriteWorkspace(workspace.role)) {
    await auditTerminal(userId, projectId, "run_command", "denied", {
      reason: "workspace_access_denied",
      command: trimmed,
    });
    throw new Error("Workspace access denied for this project.");
  }

  const root = await ensureWorkspace(workspace.ownerId, workspace.projectId);
  const absoluteCwd = await resolveWorkspaceCwd(root, input.cwd);
  const workspaceSubdir = path.relative(root, absoluteCwd);
  await ensureProjectDatabase(workspace.ownerId, workspace.projectId);

  const startedAt = Date.now();
  let timedOut = false;
  let aborted = false;
  let stdout = "";
  let stderr = "";
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let streamTruncated = false;
  const MAX_STREAM_CAPTURE_CHARS = MAX_COMMAND_OUTPUT_BYTES * 8;
  let exitCode = 1;

  const liveLimiter = onOutput
    ? createLiveStreamLimiter(onOutput, liveStreamOptions)
    : undefined;

  const effectiveTimeoutMs =
    timeoutMs && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : DEFAULT_COMMAND_TIMEOUT_MS;

  const env = buildJailedProjectEnv(workspace.ownerId, workspace.projectId);
  const getSecrets = () => getProjectSecretValues(workspace.ownerId, workspace.projectId);

  let jail: SpawnOsJailHandle;
  try {
    jail = await spawnInOsJail({
      workspacePath: root,
      workspaceSubdir,
      command: executedCommand,
      env,
      extraMounts: [
        {
          hostPath: getProjectDatabaseDir(workspace.ownerId, workspace.projectId),
          jailPath: getJailedProjectDatabaseDir(workspace.ownerId, workspace.projectId),
          readOnly: false,
        },
      ],
      allowNetwork: true,
      cpuLimitSeconds: Math.max(15, Math.ceil(effectiveTimeoutMs / 1000) + 10),
      maxOpenFiles: 1024,
      maxFileSizeBytes: 100 * 1024 * 1024,
      maxProcesses: 256,
      tmpfsSizeMb: 128,
      detached: process.platform !== "win32",
    });
  } catch (err) {
    if (err instanceof SandboxUnavailableError) {
      await auditTerminal(userId, projectId, "run_command", "denied", {
        reason: "sandbox_unavailable",
        command: trimmed,
        error: err.message,
      });
    }
    throw err;
  }

  const { child, jailedCwd } = jail;

  return new Promise((resolve) => {
    const killTree = () => killProcessTree(child);

    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, effectiveTimeoutMs);
    timer.unref();

    const onAbort = () => {
      aborted = true;
      killTree();
    };
    if (signal) {
      if (signal.aborted) {
        aborted = true;
        killTree();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    const appendStream = (current: string, text: string): string => {
      const next = current + text;
      if (next.length <= MAX_STREAM_CAPTURE_CHARS) {
        return next;
      }
      streamTruncated = true;
      const half = Math.floor(MAX_STREAM_CAPTURE_CHARS / 2);
      return `${next.slice(0, half)}\n[... stream output truncated ...]\n${next.slice(-half)}`;
    };

    const stdoutRedactor = createSecretRedactionTransform(getSecrets, redactIndependentAgentText);
    const stderrRedactor = createSecretRedactionTransform(getSecrets, redactIndependentAgentText);

    const stdoutDone = new Promise<void>((res) => {
      stdoutRedactor.once("end", res);
      stdoutRedactor.once("error", () => res());
    });
    const stderrDone = new Promise<void>((res) => {
      stderrRedactor.once("end", res);
      stderrRedactor.once("error", () => res());
    });

    stdoutRedactor.on("data", (chunk: string | Buffer) => {
      const redacted = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      stdoutBytes += Buffer.byteLength(redacted, "utf8");
      stdout = appendStream(stdout, redacted);
      liveLimiter?.push("stdout", redacted);
    });
    stderrRedactor.on("data", (chunk: string | Buffer) => {
      const redacted = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      stderrBytes += Buffer.byteLength(redacted, "utf8");
      stderr = appendStream(stderr, redacted);
      liveLimiter?.push("stderr", redacted);
    });

    child.stdout?.pipe(stdoutRedactor);
    child.stderr?.pipe(stderrRedactor);

    child.once("error", (err: Error) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      const durationMs = Date.now() - startedAt;
      const safeErr = redactSecretsInText(redactIndependentAgentText(err.message), getSecrets());
      liveLimiter?.push("stderr", safeErr);
      const recovery = analyzeTerminalFailure({
        command: trimmed,
        exitCode: 1,
        signal: null,
        timedOut: false,
        aborted,
        stdout: "",
        stderr: safeErr,
      });
      const result: RunCommandResult = {
        ok: false,
        exitCode: 1,
        exitCodeMeaning: recovery.exitCodeMeaning,
        signal: null,
        durationMs,
        timedOut: false,
        truncated: false,
        liveStreamTruncated: liveLimiter?.wasTruncated() ?? false,
        stdout: "",
        stderr: safeErr,
        output: safeErr,
        command: trimmed,
        executedCommand,
        appliedHeadlessFlags: headless.appliedFlags,
        cwd: jailedCwd,
        sandboxed: true,
        recovery,
      };
      void auditTerminal(userId, projectId, "run_command", "failed", {
        command: trimmed,
        cwd: jailedCwd,
        sandboxed: true,
        exitCode: 1,
        error: safeErr,
        durationMs,
      });
      void jail.cleanup().finally(() => resolve(result));
    });

    child.once("close", (code: number | null, closeSignal: NodeJS.Signals | null) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      void Promise.all([stdoutDone, stderrDone, jail.cleanup()]).then(() => {
        exitCode = timedOut ? 124 : (code ?? 1);
        const durationMs = Date.now() - startedAt;
        const combined = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n");
        const capped = capCommandOutput(combined);
        const stdoutCapped = capCommandOutput(stdout.trim(), Math.floor(MAX_COMMAND_OUTPUT_BYTES / 2));
        const stderrCapped = capCommandOutput(stderr.trim(), Math.floor(MAX_COMMAND_OUTPUT_BYTES / 2));
        const ok = !timedOut && !aborted && exitCode === 0;
        const recovery = ok
          ? undefined
          : analyzeTerminalFailure({
              command: trimmed,
              exitCode,
              signal: closeSignal,
              timedOut,
              aborted,
              stdout: stdoutCapped.output,
              stderr: stderrCapped.output,
            });
        const result: RunCommandResult = {
          ok,
          exitCode,
          exitCodeMeaning: describeExitCode(exitCode, closeSignal, timedOut),
          signal: closeSignal,
          durationMs,
          timedOut,
          truncated: streamTruncated || capped.truncated || stdoutCapped.truncated || stderrCapped.truncated,
          liveStreamTruncated: liveLimiter?.wasTruncated() ?? false,
          stdout: stdoutCapped.output,
          stderr: stderrCapped.output,
          output: capped.output,
          command: trimmed,
          executedCommand,
          appliedHeadlessFlags: headless.appliedFlags,
          cwd: jailedCwd,
          sandboxed: true,
          ...(recovery ? { recovery } : {}),
        };
        void auditTerminal(userId, projectId, "run_command", "completed", {
          command: trimmed,
          cwd: jailedCwd,
          sandboxed: true,
          exitCode,
          signal: closeSignal,
          durationMs,
          timedOut,
          aborted,
          truncated: result.truncated,
          stdoutBytes,
          stderrBytes,
          ...(recovery ? { recoveryCategory: recovery.category } : {}),
        });
        resolve(result);
      });
    });
  });
}

export interface StartProcessInput {
  userId: string;
  projectId: string;
  name: string;
  command: string;
  cwd?: string;
  onOutput?: (chunk: TerminalOutputChunk) => void;
  liveStreamOptions?: LiveStreamLimiterOptions;
}

export interface StartProcessResult {
  name: string;
  projectId: string;
  port: number;
  pid: number;
  startedAt: number;
  activeProcessCount: number;
  maxProcessesPerProject: number;
  sandboxed: true;
}

function prepareDevServerProcessCommand(
  command: string,
  absoluteCwd: string,
): string {
  const trimmed = command.trim();
  // Do not rewrite compound shell pipelines or commands that already set a port.
  if (
    !trimmed ||
    /[;&|<>`\n]/.test(trimmed) ||
    /(?:--port\b|-p\s+\d+|\$PORT\b|\$\{PORT\})/.test(trimmed)
  ) {
    return trimmed;
  }

  // Direct Vite invocation: `vite`, `npx vite`, `pnpx vite`, `bunx vite`
  if (/^(?:(?:npx|pnpx|bunx)\s+)?vite(?:\s+preview)?(?:\s|$)/i.test(trimmed) && !/\bvite\s+build\b/i.test(trimmed)) {
    return `${trimmed} --port $PORT --host 127.0.0.1`;
  }

  // Package-manager script invocation: `npm run dev`, `npm start`, `pnpm dev`, `yarn dev`
  let manager: "npm" | "pnpm" | "yarn" | null = null;
  let scriptName: string | null = null;
  const npmRunMatch = /^npm\s+run\s+([a-zA-Z0-9:_-]+)(?:\s+(.*))?$/.exec(trimmed);
  const npmStartMatch = /^npm\s+start(?:\s+(.*))?$/.exec(trimmed);
  const pnpmMatch = /^pnpm\s+(?:run\s+)?([a-zA-Z0-9:_-]+)(?:\s+(.*))?$/.exec(trimmed);
  const yarnMatch = /^yarn\s+(?:run\s+)?([a-zA-Z0-9:_-]+)(?:\s+(.*))?$/.exec(trimmed);

  if (npmRunMatch) {
    manager = "npm";
    scriptName = npmRunMatch[1]!;
  } else if (npmStartMatch) {
    manager = "npm";
    scriptName = "start";
  } else if (pnpmMatch && pnpmMatch[1] !== "exec" && pnpmMatch[1] !== "dlx") {
    manager = "pnpm";
    scriptName = pnpmMatch[1]!;
  } else if (yarnMatch && yarnMatch[1] !== "dlx") {
    manager = "yarn";
    scriptName = yarnMatch[1]!;
  }

  if (!manager || !scriptName) {
    return trimmed;
  }

  try {
    const pkgPath = path.join(absoluteCwd, "package.json");
    if (!fs.existsSync(pkgPath)) return trimmed;
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
      scripts?: Record<string, string>;
    };
    const scriptBody = pkg?.scripts?.[scriptName];
    if (
      typeof scriptBody !== "string" ||
      !/\bvite\b/i.test(scriptBody) ||
      /\bvite\s+build\b/i.test(scriptBody) ||
      /--port\b|\$PORT\b|\$\{PORT\}/.test(scriptBody)
    ) {
      return trimmed;
    }
    if (manager === "yarn") {
      return `${trimmed} --port $PORT --host 127.0.0.1`;
    }
    const hasDashDash = /\s--\s/.test(trimmed) || trimmed.endsWith(" --");
    return hasDashDash
      ? `${trimmed} --port $PORT --host 127.0.0.1`
      : `${trimmed} -- --port $PORT --host 127.0.0.1`;
  } catch {
    return trimmed;
  }
}

export async function startProcessWithPort(
  input: StartProcessInput,
): Promise<StartProcessResult> {
  if (!isShellTerminalMode()) {
    throw new Error("Terminal shell mode is not enabled.");
  }
  const { userId, projectId, name, command, cwd, onOutput, liveStreamOptions } = input;
  const trimmedName = (name || "").trim();
  if (!trimmedName) throw new Error("name is required.");
  const trimmed = (command || "").trim();
  if (!trimmed) throw new Error("command is required.");
  if (commandMatchesDenyList(trimmed)) {
    throw new Error("Command matches the terminal deny list.");
  }
  const workspace = await resolveWorkspaceAccess(userId, projectId);
  if (!workspace || !canWriteWorkspace(workspace.role)) {
    throw new Error("Workspace access denied for this project.");
  }

  const existingEntries = listProjectProcessEntries(workspace.projectId, workspace.ownerId);
  const sameName = existingEntries.find((entry) => entry.name === trimmedName);
  if (sameName) {
    throw new Error(
      `Process '${trimmedName}' is already running for project '${projectId}'. Stop it first or choose a different name.`,
    );
  }
  if (existingEntries.length >= MAX_PROCESSES_PER_PROJECT) {
    throw new Error(
      `Maximum concurrent processes reached for project '${projectId}' (max ${MAX_PROCESSES_PER_PROJECT} running processes per project). Stop an existing process first.`,
    );
  }

  const key = processSlotKey(workspace.ownerId, workspace.projectId, trimmedName);
  const root = await ensureWorkspace(workspace.ownerId, workspace.projectId);
  const absoluteCwd = await resolveWorkspaceCwd(root, cwd);
  const workspaceSubdir = path.relative(root, absoluteCwd);
  await ensureProjectDatabase(workspace.ownerId, workspace.projectId);

  const executedCommand = prepareDevServerProcessCommand(trimmed, absoluteCwd);
  const port = await pickFreePort();
  const env = buildJailedProjectEnv(workspace.ownerId, workspace.projectId, {
    PORT: String(port),
  });

  let jail: SpawnOsJailHandle;
  try {
    jail = await spawnInOsJail({
      workspacePath: root,
      workspaceSubdir,
      command: executedCommand,
      env,
      extraMounts: [
        {
          hostPath: getProjectDatabaseDir(workspace.ownerId, workspace.projectId),
          jailPath: getJailedProjectDatabaseDir(workspace.ownerId, workspace.projectId),
          readOnly: false,
        },
      ],
      allowNetwork: true,
      maxOpenFiles: 1024,
      maxFileSizeBytes: 100 * 1024 * 1024,
      maxProcesses: 256,
      tmpfsSizeMb: 128,
      detached: process.platform !== "win32",
    });
  } catch (err) {
    if (err instanceof SandboxUnavailableError) {
      await auditTerminal(userId, workspace.projectId, "start_process", "denied", {
        reason: "sandbox_unavailable",
        name: trimmedName,
        command: trimmed,
        error: err.message,
      });
    }
    throw err;
  }

  const { child, jailedCwd } = jail;

  const now = Date.now();
  const processEntry: TerminalProcess = {
    name: trimmedName,
    projectId: workspace.projectId,
    ownerId: workspace.ownerId,
    key,
    child,
    port,
    cwd: jailedCwd,
    logs: [],
    startedAt: now,
    lastActivityAt: now,
    stopRequested: false,
    sandboxed: true,
    jailCleanup: jail.cleanup,
  };
  logProcess(processEntry, `started '${trimmedName}' in OS jail on port ${port} (pid ${child.pid})`);
  runningProcesses.set(key, processEntry);
  emitProcessUpdate({
    type: "started",
    ownerId: workspace.ownerId,
    projectId: workspace.projectId,
    name: trimmedName,
    port,
  });
  void auditTerminal(userId, workspace.projectId, "start_process", "allowed", {
    name: trimmedName,
    command: trimmed,
    cwd: jailedCwd,
    sandboxed: true,
    port,
    pid: child.pid ?? -1,
    activeProcessCount: existingEntries.length + 1,
  });

  const liveLimiter = onOutput
    ? createLiveStreamLimiter(onOutput, {
        ...liveStreamOptions,
        processName: trimmedName,
      })
    : undefined;

  let logWindowStart = Date.now();
  let logLinesInWindow = 0;
  let logThrottleNoticeSent = false;

  const getProcessSecrets = () =>
    getProjectSecretValues(workspace.ownerId, workspace.projectId);

  const appendOutputText = (streamLabel: "stdout" | "stderr", text: string) => {
    if (!text) return;
    liveLimiter?.push(streamLabel, text);
    const ts = Date.now();
    if (ts - logWindowStart >= LIVE_STREAM_RATE_WINDOW_MS) {
      logWindowStart = ts;
      logLinesInWindow = 0;
      logThrottleNoticeSent = false;
    }
    for (const rawLine of text.split(/\r?\n/)) {
      const trimmedLine = rawLine.trimEnd();
      if (!trimmedLine) continue;
      if (logLinesInWindow >= MAX_LIVE_CHUNKS_PER_WINDOW * 2) {
        if (!logThrottleNoticeSent) {
          logThrottleNoticeSent = true;
          logProcess(processEntry, `[${streamLabel}] [... rapid process log output throttled ...]`);
        }
        break;
      }
      logLinesInWindow += 1;
      logProcess(processEntry, `[${streamLabel}] ${trimmedLine}`);
    }
  };

  if (child.stdout) {
    const stdoutRedactor = createSecretRedactionTransform(
      getProcessSecrets,
      redactIndependentAgentText,
    );
    stdoutRedactor.on("data", (chunk: string | Buffer) => {
      appendOutputText("stdout", typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    });
    child.stdout.pipe(stdoutRedactor);
  }
  if (child.stderr) {
    const stderrRedactor = createSecretRedactionTransform(
      getProcessSecrets,
      redactIndependentAgentText,
    );
    stderrRedactor.on("data", (chunk: string | Buffer) => {
      appendOutputText("stderr", typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    });
    child.stderr.pipe(stderrRedactor);
  }

  const onExit = (code: number | null) => {
    void jail.cleanup();
    logProcess(processEntry, `exited with code ${code ?? "unknown"}`);
    if (runningProcesses.get(key) === processEntry) {
      runningProcesses.delete(key);
    }
    emitProcessUpdate({
      type: "stopped",
      ownerId: workspace.ownerId,
      projectId: workspace.projectId,
      name: trimmedName,
      code,
    });
  };
  child.once("close", onExit);
  child.once("error", (err: Error) => {
    void jail.cleanup();
    logProcess(processEntry, `spawn error: ${err.message}`);
    if (runningProcesses.get(key) === processEntry) {
      runningProcesses.delete(key);
    }
    emitProcessUpdate({
      type: "stopped",
      ownerId: workspace.ownerId,
      projectId: workspace.projectId,
      name: trimmedName,
      code: 1,
    });
  });

  return {
    name: trimmedName,
    projectId: workspace.projectId,
    port,
    pid: child.pid ?? -1,
    startedAt: processEntry.startedAt,
    activeProcessCount: existingEntries.length + 1,
    maxProcessesPerProject: MAX_PROCESSES_PER_PROJECT,
    sandboxed: true,
  };
}

export interface ReadProcessLogsInput {
  userId: string;
  ownerId?: string;
  projectId: string;
  name: string;
  tail?: number;
}

export function readProcessLogs(input: ReadProcessLogsInput): {
  name: string;
  projectId: string;
  port: number;
  running: boolean;
  logs: string[];
} | undefined {
  const effectiveOwnerId = input.ownerId ?? input.userId;
  const entry =
    runningProcesses.get(processSlotKey(effectiveOwnerId, input.projectId, input.name)) ??
    findProcessEntry(input.projectId, effectiveOwnerId, input.name);
  if (!entry) return undefined;
  entry.lastActivityAt = Date.now();
  const tail = input.tail && Number.isFinite(input.tail) && input.tail > 0 ? input.tail : 50;
  const logs = entry.logs.slice(-tail).map((line) => redactSecrets(line));
  return {
    name: entry.name,
    projectId: entry.projectId,
    port: entry.port,
    running: isEntryAlive(entry),
    logs,
  };
}

export interface StopProcessInput {
  userId: string;
  ownerId?: string;
  projectId: string;
  name: string;
}

export function stopProcess(input: StopProcessInput): { stopped: boolean; name: string } {
  const effectiveOwnerId = input.ownerId ?? input.userId;
  const exactKey = processSlotKey(effectiveOwnerId, input.projectId, input.name);
  const entry =
    runningProcesses.get(exactKey) ??
    findProcessEntry(input.projectId, effectiveOwnerId, input.name);
  if (!entry) {
    return { stopped: false, name: input.name };
  }
  entry.stopRequested = true;
  killProcessTree(entry.child);
  runningProcesses.delete(entry.key);
  logProcess(entry, `stopped by user '${input.userId}'`);
  emitProcessUpdate({
    type: "stopped",
    ownerId: entry.ownerId,
    projectId: entry.projectId,
    name: entry.name,
  });
  void auditTerminal(input.userId, entry.projectId, "stop_process", "completed", {
    name: entry.name,
    port: entry.port,
  });
  return { stopped: true, name: entry.name };
}

export function stopProcessesForProject(projectId: string, ownerId?: string): void {
  const entries = Array.from(runningProcesses.values()).filter(
    (e) => e.projectId === projectId && (!ownerId || e.ownerId === ownerId),
  );

  for (const entry of entries) {
    entry.stopRequested = true;
    killProcessTree(entry.child);
    runningProcesses.delete(entry.key);
    logProcess(entry, "stopped (project cleanup)");
    emitProcessUpdate({
      type: "stopped",
      ownerId: entry.ownerId,
      projectId: entry.projectId,
      name: entry.name,
    });
    void auditTerminal(entry.ownerId, entry.projectId, "stop_process", "completed", {
      name: entry.name,
      reason: "project_cleanup",
    });
  }
  closeProjectDatabasesByProjectId(projectId, ownerId);
}

export function stopAllRunningProcesses(): void {
  for (const [key, entry] of Array.from(runningProcesses.entries())) {
    entry.stopRequested = true;
    killProcessTree(entry.child);
    runningProcesses.delete(key);
    logProcess(entry, "stopped (server shutdown)");
    emitProcessUpdate({
      type: "stopped",
      ownerId: entry.ownerId,
      projectId: entry.projectId,
      name: entry.name,
    });
  }
  closeAllProjectDatabases();
}

export interface ReapedProcessInfo {
  ownerId: string;
  projectId: string;
  name: string;
  port: number;
  idleMs: number;
}

export function reapIdleProcesses(options?: {
  nowMs?: number;
  ttlMs?: number;
}): ReapedProcessInfo[] {
  const now = options?.nowMs ?? Date.now();
  const ttlMs =
    typeof options?.ttlMs === "number" && Number.isFinite(options.ttlMs) && options.ttlMs > 0
      ? options.ttlMs
      : getProcessIdleTtlMs();
  const reaped: ReapedProcessInfo[] = [];

  for (const [key, entry] of Array.from(runningProcesses.entries())) {
    const idleMs = now - entry.lastActivityAt;
    if (idleMs >= ttlMs && !entry.stopRequested) {
      entry.stopRequested = true;
      killProcessTree(entry.child);
      runningProcesses.delete(key);
      const mins = Math.max(1, Math.round(ttlMs / 60_000));
      logProcess(entry, `stopped (idle timeout ${mins} min)`);
      emitProcessUpdate({
        type: "stopped",
        ownerId: entry.ownerId,
        projectId: entry.projectId,
        name: entry.name,
        code: null,
      });
      void auditTerminal(entry.ownerId, entry.projectId, "stop_process", "completed", {
        name: entry.name,
        port: entry.port,
        reason: "idle_timeout",
        idleMs,
      });
      reaped.push({
        ownerId: entry.ownerId,
        projectId: entry.projectId,
        name: entry.name,
        port: entry.port,
        idleMs,
      });
    }
  }

  reapIdleProjectDatabases({ nowMs: now, ttlMs });
  return reaped;
}

const idleReaperInterval = setInterval(() => {
  reapIdleProcesses();
}, 30_000);
idleReaperInterval.unref();

export function listRunningProcesses(): Array<{
  name: string;
  projectId: string;
  ownerId: string;
  port: number;
  pid: number;
  startedAt: number;
  idleMs: number;
}> {
  const now = Date.now();
  const out: Array<{
    name: string;
    projectId: string;
    ownerId: string;
    port: number;
    pid: number;
    startedAt: number;
    idleMs: number;
  }> = [];
  for (const [key, entry] of runningProcesses.entries()) {
    if (!isEntryAlive(entry)) {
      runningProcesses.delete(key);
      continue;
    }
    out.push({
      name: entry.name,
      projectId: entry.projectId,
      ownerId: entry.ownerId,
      port: entry.port,
      pid: entry.child.pid ?? -1,
      startedAt: entry.startedAt,
      idleMs: now - entry.lastActivityAt,
    });
  }
  return out;
}

export const EREN_TERMINAL_ENABLED = isShellTerminalMode();

