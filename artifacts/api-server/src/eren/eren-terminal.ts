import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http, { createServer } from "node:http";
import net, { type AddressInfo } from "node:net";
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
  shellEscapeSingle,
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
import {
  applyHeadlessCommandFlagsAst,
  classifyCommandSafety,
  parseShellCommandAst,
  splitShellSegmentsRaw,
  type CommandSafetyResult,
} from "./terminal-parser";
import {
  discoverAll107Commands,
  planMissingDependencyInstall,
  verifyInstalledCommand,
} from "./terminal-discovery";

export {
  classifyCommandSafety,
  parseShellCommandAst,
  splitShellSegmentsRaw,
  discoverAll107Commands,
  planMissingDependencyInstall,
  verifyInstalledCommand,
  type CommandSafetyResult,
};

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
  return classifyCommandSafety(command, 0).matchesDenyList;
}

export function buildShellEnv(): NodeJS.ProcessEnv {
  return {
    CI: "true",
    NODE_ENV: "development",
    PATH: "/workspace/node_modules/.bin:./node_modules/.bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    SHELL: "/bin/bash",
    TERM: "xterm-256color",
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

function getWorkspaceDotenvSecrets(workspaceRoot: string): string[] {
  const secrets: string[] = [];
  for (const filename of [".env", ".env.local"]) {
    try {
      const fullPath = path.join(workspaceRoot, filename);
      if (!fs.existsSync(fullPath)) continue;
      const stat = fs.statSync(fullPath);
      if (!stat.isFile() || stat.size > 64 * 1024) continue;
      const raw = fs.readFileSync(fullPath, "utf8");
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const eqIdx = trimmed.indexOf("=");
        if (eqIdx <= 0) continue;
        let val = trimmed.slice(eqIdx + 1).trim();
        if (
          (val.startsWith('"') && val.endsWith('"')) ||
          (val.startsWith("'") && val.endsWith("'"))
        ) {
          val = val.slice(1, -1);
        }
        if (val.length >= 6) {
          secrets.push(val);
        }
      }
    } catch {
      // ignore dotenv read error
    }
  }
  return secrets;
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
  | "build_or_compile_error"
  | "test_failure"
  | "git_conflict"
  | "auth_failure"
  | "db_connection_error"
  | "migration_failure"
  | "docker_error"
  | "http_error"
  | "invalid_arguments"
  | "disk_space_full"
  | "network_error"
  | "out_of_memory"
  | "no_matches"
  | "diff_found"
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
  strategyKey?: string;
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

/**
 * Automatically injects non-interactive flags for common package managers
 * using the AST parser so quoted strings, heredocs, and nested scripts are never mutated.
 */
export function applyHeadlessCommandFlags(command: string): {
  command: string;
  appliedFlags: string[];
} {
  return applyHeadlessCommandFlagsAst(command);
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

  // 1. Timeout or interactive prompt hang (timed-out or immediate EOF on headless stdin)
  const looksInteractive =
    /(\[y\/n\]|\(y\/n\)|ok to proceed|proceed\?|continue\?|press any key|enter (?:your |a )?(?:password|passphrase|name|value)|select an option|use arrow keys|EOFError:\s*EOF when reading|stdin.*eof|Aborted!)/i.test(
      combined,
    );
  if (input.timedOut || input.exitCode === 124) {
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
        strategyKey: "interactive_prompt_hang",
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
      strategyKey: "timeout",
    };
  }
  if (looksInteractive) {
    return {
      category: "interactive_prompt_hang",
      exitCode: input.exitCode,
      exitCodeMeaning,
      signal,
      summary:
        "Command aborted on closed stdin because it attempted to prompt interactively in headless mode.",
      suggestedFixes: [
        "Re-run with explicit non-interactive flags (e.g. -y, --yes, --non-interactive, --no-input).",
        "Pass inputs explicitly via CLI flags, heredoc, or environment variables instead of interactive prompts.",
      ],
      retryable: true,
      strategyKey: "interactive_prompt_hang",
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
    const installPlan = planMissingDependencyInstall({ commandOrBinary: missingBin });
    const fixes: string[] = [];
    if (mappedPkg) {
      fixes.push(`Run via npx: npx --yes ${missingBin} ...`);
      fixes.push(`Install the package locally: npm install -D ${mappedPkg}`);
    } else if (installPlan.suggestedInstallCommand) {
      fixes.push(`Install locally: ${installPlan.suggestedInstallCommand}`);
    }
    for (const alt of installPlan.alternatives) {
      fixes.push(`Use available alternative: ${alt}`);
    }
    if (fixes.length === 0) {
      fixes.push(
        `Check if '${missingBin}' is available via npx (npx --yes ${missingBin}) or install it with npm install ${missingBin}.`,
      );
      fixes.push("Verify available binaries with 'which node npm python3' or use discover_terminal_capabilities.");
    }
    return {
      category: "command_not_found",
      exitCode: input.exitCode,
      exitCodeMeaning,
      signal,
      summary: `Executable '${missingBin}' was not found in PATH. ${installPlan.explanation}`,
      missingEntity: missingBin,
      suggestedFixes: fixes,
      retryable: installPlan.alternatives.length > 0 || installPlan.canInstallInWorkspace,
      strategyKey: `command_not_found:${missingBin}`,
    };
  }

  // 4. Disk space exhaustion (ENOSPC)
  if (/ENOSPC|No space left on device/i.test(combined)) {
    return {
      category: "disk_space_full",
      exitCode: input.exitCode,
      exitCodeMeaning,
      signal,
      summary: "Filesystem ran out of free disk space (ENOSPC).",
      suggestedFixes: [
        "Inspect disk usage with 'df -h' and 'du -sh *', and clean temporary build caches.",
      ],
      retryable: false,
      strategyKey: "disk_space_full",
    };
  }

  // 5. Missing Node / JS / Vite / TS module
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
        strategyKey: `file_not_found:${specifier}`,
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
      strategyKey: `missing_node_module:${pkgName}`,
    };
  }

  // 6. Missing Python module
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
      strategyKey: `missing_python_module:${pyPkg}`,
    };
  }

  // 7. Missing npm script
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
      strategyKey: `missing_npm_script:${scriptName}`,
    };
  }

  // 8. Port already in use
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
      strategyKey: `port_in_use:${port ?? "unknown"}`,
    };
  }

  // 9. Git merge / rebase conflicts
  if (/CONFLICT\s*\(|Automatic merge failed|fix conflicts and then commit|unmerged files/i.test(combined)) {
    return {
      category: "git_conflict",
      exitCode: input.exitCode,
      exitCodeMeaning,
      signal,
      summary: "Git operation halted due to merge or rebase conflicts.",
      suggestedFixes: [
        "Run 'git status' and 'git diff' to inspect conflicted files, resolve conflict markers in files, stage with 'git add', and continue.",
      ],
      retryable: true,
      strategyKey: "git_conflict",
    };
  }

  // 10. Authentication / credential failures
  if (
    /Authentication failed|could not read Username|Permission denied \(publickey\)|401 Unauthorized|403 Forbidden|invalid (?:api )?key|E401/i.test(
      combined,
    )
  ) {
    return {
      category: "auth_failure",
      exitCode: input.exitCode,
      exitCodeMeaning,
      signal,
      summary: "Command failed due to missing or rejected authentication credentials.",
      suggestedFixes: [
        "Verify credentials/integration tokens via request_popup (oauth_authorization or api_key_config) or check repository/service permissions.",
      ],
      retryable: false,
      strategyKey: "auth_failure",
    };
  }

  // 11. Docker daemon unavailable / error
  if (/Cannot connect to the Docker daemon|docker daemon running\?|Error response from daemon/i.test(combined)) {
    return {
      category: "docker_error",
      exitCode: input.exitCode,
      exitCodeMeaning,
      signal,
      summary: "Docker daemon is unavailable or returned an error.",
      suggestedFixes: [
        "Run processes natively inside the workspace using Node/Python/start_process instead of Docker containers in this sandbox.",
      ],
      retryable: false,
      strategyKey: "docker_error",
    };
  }

  // 12. Database connection errors
  if (
    /could not connect to server|Connection refused.*(?:5432|3306|6379)|SQLITE_CANTOPEN|ECONNREFUSED\s+127\.0\.0\.1:(?:5432|3306|6379)/i.test(
      combined,
    )
  ) {
    return {
      category: "db_connection_error",
      exitCode: input.exitCode,
      exitCodeMeaning,
      signal,
      summary: "Database connection failed (server unreachable or DB file unreadable).",
      suggestedFixes: [
        "Verify DATABASE_URL or use Eren's managed project SQLite database via db_inspect / db_execute.",
      ],
      retryable: true,
      strategyKey: "db_connection_error",
    };
  }

  // 13. Migration / SQL schema failures
  if (
    /P300\d|prisma migrate.*failed|Migration\s+.*failed|alembic\.util\.exc|database is locked|SQLITE_ERROR|sqlite3\.OperationalError|relation ["'][^"']+["'] does not exist/i.test(
      combined,
    )
  ) {
    return {
      category: "migration_failure",
      exitCode: input.exitCode,
      exitCodeMeaning,
      signal,
      summary: "Database migration or SQL schema/query execution failed.",
      suggestedFixes: [
        "Inspect current schema state with db_inspect and review SQL/migration definitions before retrying.",
      ],
      retryable: true,
      strategyKey: "migration_failure",
    };
  }

  // 14. Permission denied
  if (input.exitCode === 126 || /EACCES|EPERM|Permission denied/i.test(combined)) {
    return {
      category: "permission_denied",
      exitCode: input.exitCode,
      exitCodeMeaning,
      signal,
      summary: "Command failed due to insufficient filesystem or execution permissions.",
      suggestedFixes: [
        "Keep file writes strictly inside /workspace or /tmp (system directories and setpriv capabilities are restricted in the OS jail).",
        "If executing a local workspace script, run it via 'bash <script>' or add executable permissions with 'chmod +x <script>'.",
      ],
      retryable: true,
      strategyKey: "permission_denied",
    };
  }

  // 15. HTTP 4xx/5xx error (curl / wget / fetch)
  const httpErrMatch =
    /(?:The requested URL returned error:\s*|HTTP\/\d(?:\.\d)?\s+|ERROR\s+)(4\d\d|5\d\d)\b/i.exec(
      combined,
    );
  if (httpErrMatch) {
    return {
      category: "http_error",
      exitCode: input.exitCode,
      exitCodeMeaning,
      signal,
      summary: `HTTP request failed with status ${httpErrMatch[1]}.`,
      missingEntity: httpErrMatch[1],
      suggestedFixes: [
        "Verify the URL, HTTP method, headers, and local server health before retrying.",
      ],
      retryable: Number(httpErrMatch[1]) >= 500,
      strategyKey: `http_error:${httpErrMatch[1]}`,
    };
  }

  // 16. File or directory not found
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
        "Verify the working directory (cwd) and inspect workspace paths with list_files or ls.",
        "If package.json is missing, initialize it or run the command in the subdirectory where package.json resides.",
      ],
      retryable: true,
      strategyKey: `file_not_found:${missingPath}`,
    };
  }

  // 17. Network errors
  if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|EAI_AGAIN|ETIMEDOUT|Could not resolve host|Connection refused|fetch failed/i.test(combined)) {
    return {
      category: "network_error",
      exitCode: input.exitCode,
      exitCodeMeaning,
      signal,
      summary: "Command encountered a network, DNS, or socket connectivity error.",
      suggestedFixes: [
        "Verify the target hostname/port is reachable (if localhost, ensure the service is started with start_process).",
        "Retry if this was a transient network failure, or switch to offline workspace inspection.",
      ],
      retryable: true,
      strategyKey: "network_error",
    };
  }

  // 18. Native compiler / build toolchain error
  if (/make(?:\[\d+\])?:\s*\*\*\*|error\[E\d+\]:|collect2: error:|fatal error:\s*[^:\n]+:/i.test(combined)) {
    const line =
      combined
        .split(/\r?\n/)
        .find((l) => /make(?:\[\d+\])?:\s*\*\*\*|error\[E\d+\]:|collect2: error:|fatal error:/i.test(l))
        ?.trim()
        .slice(0, 240) || "Native build or compiler error.";
    return {
      category: "build_or_compile_error",
      exitCode: input.exitCode,
      exitCodeMeaning,
      signal,
      summary: line,
      suggestedFixes: [
        "Inspect the failing Makefile/build target and referenced source lines before retrying.",
      ],
      retryable: true,
      strategyKey: "build_or_compile_error",
    };
  }

  // 19. TypeScript / syntax / runtime errors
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
      strategyKey: `syntax_or_type_error:${firstErrorLine.slice(0, 60)}`,
    };
  }

  // 20. Test failure
  if (/\b(?:FAIL|AssertionError|not ok \d+|tests?\s+failed)\b/i.test(combined)) {
    return {
      category: "test_failure",
      exitCode: input.exitCode,
      exitCodeMeaning,
      signal,
      summary: "One or more test assertions failed.",
      suggestedFixes: [
        "Inspect the failing test output in stdout/stderr, fix the root-cause implementation or test, and re-run.",
      ],
      retryable: true,
      strategyKey: "test_failure",
    };
  }

  // 21. Invalid CLI flags / arguments
  if (
    input.exitCode === 2 ||
    /unknown option|unrecognized (?:option|arguments)|invalid option|illegal option/i.test(combined)
  ) {
    return {
      category: "invalid_arguments",
      exitCode: input.exitCode,
      exitCodeMeaning,
      signal,
      summary: "Command rejected the provided flags, syntax, or arguments.",
      suggestedFixes: [
        "Check '<cmd> --help' or man/docs syntax and re-run with valid flags.",
      ],
      retryable: true,
      strategyKey: "invalid_arguments",
    };
  }

  // 22. Non-error exit code 1 from search/diff utilities
  if (input.exitCode === 1 && !input.stderr.trim()) {
    const trimmedLead = input.command.trim();
    if (/^(?:grep|egrep|fgrep|rg)\b/.test(trimmedLead)) {
      return {
        category: "no_matches",
        exitCode: 1,
        exitCodeMeaning: "No matches found (normal grep/rg exit code 1).",
        signal,
        summary: "Search command completed with zero matching lines.",
        suggestedFixes: [
          "This is normal when no lines matched. Broaden the pattern or proceed accordingly.",
        ],
        retryable: false,
      };
    }
    if (/^(?:diff|cmp)\b/.test(trimmedLead)) {
      return {
        category: "diff_found",
        exitCode: 1,
        exitCodeMeaning: "Differences detected (normal diff/cmp exit code 1).",
        signal,
        summary: "Compared files differ.",
        suggestedFixes: [
          "Inspect stdout for the diff lines.",
        ],
        retryable: false,
      };
    }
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
    strategyKey: `unknown:${input.exitCode}`,
  };
}

export function cleanupShellHome(): void {
  // Per-project isolated scratch tmp dirs are cleaned via cleanupProjectShellState / stopProcessesForProject.
}

function extractDiagnosticHighlightsFromMiddle(
  middleText: string,
  maxBytes: number,
): string {
  if (maxBytes < 120 || !middleText) return "";
  const diagRegex =
    /(?:error\s+TS\d+:|CRITICAL[_A-Z]*|SyntaxError:|TypeError:|ReferenceError:|AssertionError:|FATAL|(?:\s|^)FAIL(?:\s|:)|Exception:|UnhandledRejection|Cannot find (?:module|package)|ERR_[A-Z0-9_]+)/i;
  const seen = new Set<string>();
  const picked: string[] = [];
  let usedBytes = 0;

  for (const rawLine of middleText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !diagRegex.test(line)) continue;
    const clipped = line.length > 260 ? `${line.slice(0, 260)}...` : line;
    if (seen.has(clipped)) continue;
    const lineBytes = Buffer.byteLength(clipped, "utf8") + 1;
    if (usedBytes + lineBytes > maxBytes) break;
    seen.add(clipped);
    picked.push(clipped);
    usedBytes += lineBytes;
    if (picked.length >= 16) break;
  }
  return picked.join("\n");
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

  const baseMarker = `\n\n[... output truncated: ${byteLength} bytes total, showing head + tail capped at ~${maxBytes} bytes ...]\n\n`;
  const baseMarkerBytes = Buffer.byteLength(baseMarker, "utf8");
  const totalBudget = Math.max(256, maxBytes - baseMarkerBytes);
  const middleBudget = byteLength > 8_000 ? Math.min(2_400, Math.floor(totalBudget * 0.22)) : 0;
  const headTailBudget = Math.max(256, totalBudget - middleBudget);

  const headBytes = Math.floor(headTailBudget / 2);
  const tailBytes = headTailBudget - headBytes;
  const head = buf.subarray(0, headBytes).toString("utf8").replace(/\uFFFD+$/, "");
  const tail = buf.subarray(byteLength - tailBytes).toString("utf8").replace(/^\uFFFD+/, "");
  const middleRaw =
    middleBudget > 0 && byteLength - tailBytes > headBytes
      ? buf.subarray(headBytes, byteLength - tailBytes).toString("utf8")
      : "";
  const highlights = middleBudget > 0 ? extractDiagnosticHighlightsFromMiddle(middleRaw, middleBudget - 60) : "";

  const marker = highlights
    ? `\n\n[... output truncated: ${byteLength} bytes total; key diagnostic lines from middle ...]\n${highlights}\n[... end middle diagnostics, showing tail ...]\n\n`
    : baseMarker;

  let combined = `${head}${marker}${tail}`;
  if (Buffer.byteLength(combined, "utf8") > maxBytes) {
    // Re-clamp strictly if middle marker slightly exceeded target
    const fallbackBudget = Math.max(256, maxBytes - baseMarkerBytes);
    const fbHead = buf.subarray(0, Math.floor(fallbackBudget / 2)).toString("utf8").replace(/\uFFFD+$/, "");
    const fbTail = buf.subarray(byteLength - (fallbackBudget - Math.floor(fallbackBudget / 2))).toString("utf8").replace(/^\uFFFD+/, "");
    combined = `${fbHead}${baseMarker}${fbTail}`;
  }

  return {
    output: combined,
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

export type TerminalProcessState =
  | "starting"
  | "running"
  | "listening"
  | "restarting"
  | "crashed"
  | "stopped"
  | "failed";

export type TerminalProcessHealthStatus =
  | "starting"
  | "healthy"
  | "unhealthy"
  | "dead";

export type PreviewProcessRole = "frontend" | "backend" | "fullstack" | "static" | "other";

export type PreviewHttpHealthStatus = "unknown" | "healthy" | "degraded" | "unreachable";

export type PreviewWsConnectionStatus = "none" | "connected" | "error" | "closed";

export interface TerminalProcess {
  name: string;
  projectId: string;
  ownerId: string;
  key: string;
  child: ChildProcess;
  port: number;
  cwd: string;
  command: string;
  executedCommand: string;
  isPreviewServer: boolean;
  role?: PreviewProcessRole;
  framework?: string;
  probePath?: string;
  state: TerminalProcessState;
  healthStatus: TerminalProcessHealthStatus;
  httpHealthStatus?: PreviewHttpHealthStatus;
  httpStatusCode?: number | null;
  lastHealthLatencyMs?: number | null;
  lastHttpCheckAt?: number;
  wsStatus?: PreviewWsConnectionStatus;
  wsActiveConnections?: number;
  wsLastUpgradeAt?: number;
  wsLastError?: string;
  staleSince?: number;
  staleReason?: string;
  exitCode: number | null;
  signal: string | null;
  failureReason?: string;
  logs: string[];
  startedAt: number;
  lastActivityAt: number;
  heartbeatAt: number;
  lastHealthyAt?: number;
  lastRestartAt?: number;
  restartCount: number;
  maxRestarts: number;
  autoRestartOnCrash: boolean;
  onOutput?: (chunk: TerminalOutputChunk) => void;
  liveStreamOptions?: LiveStreamLimiterOptions;
  stopRequested: boolean;
  stoppedByUser?: boolean;
  sandboxed: true;
  jailCleanup?: () => Promise<void>;
}

const DEFAULT_PREVIEW_MAX_RESTARTS = 3;
const runningProcesses = new Map<string, TerminalProcess>();
const pendingRestartTimers = new Map<string, NodeJS.Timeout>();

export interface PersistedProcessMetadata {
  slotKey: string;
  name: string;
  projectId: string;
  ownerId: string;
  port: number;
  pid: number;
  command: string;
  state: TerminalProcessState;
  startedAt: number;
  heartbeatAt: number;
  stoppedByUser?: boolean;
  updatedAt: number;
}

function getProcessRegistryFilePath(): string {
  return (
    process.env.EREN_PROCESS_REGISTRY_PATH?.trim() ||
    path.join(os.tmpdir(), "cosmic-eren-tmp", "process-registry.json")
  );
}

function readPersistedProcessRegistry(): Record<string, PersistedProcessMetadata> {
  try {
    const file = getProcessRegistryFilePath();
    if (!fs.existsSync(file)) return {};
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, PersistedProcessMetadata>)
      : {};
  } catch {
    return {};
  }
}

function writePersistedProcessRegistry(records: Record<string, PersistedProcessMetadata>): void {
  try {
    const file = getProcessRegistryFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify(records, null, 2), { encoding: "utf8", mode: 0o600 });
  } catch {
    // non-fatal if scratch registry cannot persist
  }
}

function syncProcessToPersistedRegistry(entry: TerminalProcess, remove = false): void {
  const reg = readPersistedProcessRegistry();
  if (remove) {
    delete reg[entry.key];
  } else {
    reg[entry.key] = {
      slotKey: entry.key,
      name: entry.name,
      projectId: entry.projectId,
      ownerId: entry.ownerId,
      port: entry.port,
      pid: entry.child.pid ?? -1,
      command: entry.command,
      state: entry.state,
      startedAt: entry.startedAt,
      heartbeatAt: entry.heartbeatAt,
      ...(entry.stoppedByUser ? { stoppedByUser: true } : {}),
      updatedAt: Date.now(),
    };
  }
  writePersistedProcessRegistry(reg);
}

export function reconcilePersistedProcessRegistry(): {
  checked: number;
  staleReconciled: number;
  staleEntries: PersistedProcessMetadata[];
} {
  const reg = readPersistedProcessRegistry();
  const staleEntries: PersistedProcessMetadata[] = [];
  let checked = 0;

  for (const [key, meta] of Object.entries(reg)) {
    checked += 1;
    if (runningProcesses.has(key)) continue;
    let alive = false;
    if (typeof meta.pid === "number" && meta.pid > 1) {
      try {
        process.kill(meta.pid, 0);
        alive = true;
      } catch {
        alive = false;
      }
    }
    const reconciledRecord: ProcessLifecycleHistoryRecord = {
      name: meta.name,
      projectId: meta.projectId,
      ownerId: meta.ownerId,
      port: meta.port,
      pid: meta.pid,
      running: false,
      state: meta.stoppedByUser ? "stopped" : "crashed",
      healthStatus: "dead",
      exitCode: null,
      signal: null,
      failureReason: meta.stoppedByUser
        ? undefined
        : alive
          ? "Detached process from prior server run reconciled as unowned orphan"
          : "Process terminated unexpectedly during prior server restart",
      startedAt: meta.startedAt,
      lastActivityAt: meta.heartbeatAt || meta.updatedAt,
      heartbeatAt: meta.heartbeatAt || meta.updatedAt,
      restartCount: 0,
      maxRestarts: 0,
      logs: [],
      stoppedByUser: meta.stoppedByUser,
      updatedAt: Date.now(),
    };
    const projectKey = `${meta.ownerId}::${meta.projectId}`;
    if (!lastProjectProcessHistory.has(projectKey)) {
      lastProjectProcessHistory.set(projectKey, reconciledRecord);
    }
    staleEntries.push(meta);
    delete reg[key];
  }

  if (staleEntries.length > 0) {
    writePersistedProcessRegistry(reg);
  }
  return {
    checked,
    staleReconciled: staleEntries.length,
    staleEntries,
  };
}

export interface ProcessLifecycleHistoryRecord {
  name: string;
  projectId: string;
  ownerId: string;
  port: number;
  pid: number;
  running: boolean;
  role?: PreviewProcessRole;
  framework?: string;
  state: TerminalProcessState;
  healthStatus: TerminalProcessHealthStatus;
  httpHealthStatus?: PreviewHttpHealthStatus;
  httpStatusCode?: number | null;
  lastHealthLatencyMs?: number | null;
  lastHttpCheckAt?: number;
  wsStatus?: PreviewWsConnectionStatus;
  wsActiveConnections?: number;
  wsLastUpgradeAt?: number;
  wsLastError?: string;
  staleSince?: number;
  staleReason?: string;
  exitCode: number | null;
  signal: string | null;
  failureReason?: string;
  startedAt: number;
  lastActivityAt: number;
  heartbeatAt?: number;
  stoppedByUser?: boolean;
  lastHealthyAt?: number;
  lastRestartAt?: number;
  restartCount: number;
  maxRestarts: number;
  logs: string[];
  updatedAt: number;
}

const lastProjectProcessHistory = new Map<string, ProcessLifecycleHistoryRecord>();

function processProjectKey(ownerId: string, projectId: string): string {
  return `${ownerId}::${projectId}`;
}

function processSlotKey(ownerId: string, projectId: string, name: string): string {
  return `${ownerId}::${projectId}::${name}`;
}

function isEntryAlive(entry: TerminalProcess): boolean {
  return entry.child.exitCode === null && entry.child.signalCode === null && !entry.stopRequested;
}

function snapshotFromEntry(entry: TerminalProcess): ProcessLifecycleHistoryRecord {
  const running = isEntryAlive(entry);
  return {
    name: entry.name,
    projectId: entry.projectId,
    ownerId: entry.ownerId,
    port: entry.port,
    pid: entry.child.pid ?? -1,
    running,
    ...(entry.role ? { role: entry.role } : {}),
    ...(entry.framework ? { framework: entry.framework } : {}),
    state: running ? entry.state : entry.state === "starting" || entry.state === "listening" ? (entry.stopRequested ? "stopped" : "crashed") : entry.state,
    healthStatus: running ? entry.healthStatus : "dead",
    ...(entry.httpHealthStatus ? { httpHealthStatus: entry.httpHealthStatus } : {}),
    ...(entry.httpStatusCode !== undefined ? { httpStatusCode: entry.httpStatusCode } : {}),
    ...(entry.lastHealthLatencyMs !== undefined ? { lastHealthLatencyMs: entry.lastHealthLatencyMs } : {}),
    ...(entry.lastHttpCheckAt ? { lastHttpCheckAt: entry.lastHttpCheckAt } : {}),
    ...(entry.wsStatus ? { wsStatus: entry.wsStatus } : {}),
    ...(typeof entry.wsActiveConnections === "number" ? { wsActiveConnections: entry.wsActiveConnections } : {}),
    ...(entry.wsLastUpgradeAt ? { wsLastUpgradeAt: entry.wsLastUpgradeAt } : {}),
    ...(entry.wsLastError ? { wsLastError: entry.wsLastError } : {}),
    ...(entry.staleSince ? { staleSince: entry.staleSince } : {}),
    ...(entry.staleReason ? { staleReason: entry.staleReason } : {}),
    exitCode: entry.exitCode ?? entry.child.exitCode ?? null,
    signal: entry.signal ?? entry.child.signalCode ?? null,
    ...(entry.failureReason ? { failureReason: entry.failureReason } : {}),
    startedAt: entry.startedAt,
    lastActivityAt: entry.lastActivityAt,
    heartbeatAt: entry.heartbeatAt,
    ...(entry.stoppedByUser ? { stoppedByUser: true } : {}),
    ...(entry.lastHealthyAt ? { lastHealthyAt: entry.lastHealthyAt } : {}),
    ...(entry.lastRestartAt ? { lastRestartAt: entry.lastRestartAt } : {}),
    restartCount: entry.restartCount,
    maxRestarts: entry.maxRestarts,
    logs: [...entry.logs],
    updatedAt: Date.now(),
  };
}

function recordProcessHistory(entry: TerminalProcess): void {
  lastProjectProcessHistory.set(
    processProjectKey(entry.ownerId, entry.projectId),
    snapshotFromEntry(entry),
  );
  syncProcessToPersistedRegistry(entry, !isEntryAlive(entry));
}

export type ProcessUpdateEvent =
  | {
      type: "started";
      ownerId?: string;
      projectId: string;
      name: string;
      port: number;
      state?: TerminalProcessState;
      healthStatus?: TerminalProcessHealthStatus;
      restartCount?: number;
      lastRestartAt?: number;
    }
  | {
      type: "restarting";
      ownerId?: string;
      projectId: string;
      name: string;
      port: number;
      restartCount: number;
      delayMs: number;
      reason?: string;
    }
  | { type: "log"; ownerId?: string; projectId: string; name: string; line: string }
  | {
      type: "stopped";
      ownerId?: string;
      projectId: string;
      name: string;
      code?: number | null;
      state?: TerminalProcessState;
      healthStatus?: TerminalProcessHealthStatus;
      failureReason?: string;
      restartCount?: number;
      lastRestartAt?: number;
    };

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
      recordProcessHistory(entry);
      runningProcesses.delete(key);
      continue;
    }
    matches.push(entry);
  }
  return matches.sort((a, b) => a.startedAt - b.startedAt);
}

function rankPrimaryPreviewProcess(entry: TerminalProcess): number {
  if (entry.role === "frontend" || entry.role === "fullstack") return 0;
  const lower = entry.name.toLowerCase();
  if (lower === "eren-preview-dev" && entry.role !== "backend") return 0;
  if (/(^|[-_])(frontend|web|client|vite|next|ui|dev)($|[-_])/.test(lower) && entry.role !== "backend") return 1;
  if (entry.role === "backend" || /(^|[-_])(app|server|api|backend)($|[-_])/.test(lower)) return 2;
  return 1;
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
    const rankDiff = rankPrimaryPreviewProcess(a) - rankPrimaryPreviewProcess(b);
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
  role?: PreviewProcessRole;
  framework?: string;
  state: TerminalProcessState;
  healthStatus: TerminalProcessHealthStatus;
  httpHealthStatus?: PreviewHttpHealthStatus;
  httpStatusCode?: number | null;
  lastHealthLatencyMs?: number | null;
  lastHttpCheckAt?: number;
  wsStatus?: PreviewWsConnectionStatus;
  wsActiveConnections?: number;
  wsLastUpgradeAt?: number;
  wsLastError?: string;
  staleSince?: number;
  staleReason?: string;
  exitCode: number | null;
  signal: string | null;
  failureReason?: string;
  restartCount: number;
  lastRestartAt?: number;
  lastHealthyAt?: number;
  logs: string[];
  startedAt: number;
  lastActivityAt: number;
  heartbeatAt: number;
  uptimeMs: number;
  stoppedByUser?: boolean;
}

function toRunningProcessSnapshot(entry: TerminalProcess): RunningProcessSnapshot {
  const running = isEntryAlive(entry);
  const now = Date.now();
  return {
    name: entry.name,
    projectId: entry.projectId,
    ownerId: entry.ownerId,
    port: entry.port,
    pid: entry.child.pid ?? -1,
    running,
    ...(entry.role ? { role: entry.role } : {}),
    ...(entry.framework ? { framework: entry.framework } : {}),
    state: entry.state,
    healthStatus: entry.healthStatus,
    ...(entry.httpHealthStatus ? { httpHealthStatus: entry.httpHealthStatus } : {}),
    ...(entry.httpStatusCode !== undefined ? { httpStatusCode: entry.httpStatusCode } : {}),
    ...(entry.lastHealthLatencyMs !== undefined ? { lastHealthLatencyMs: entry.lastHealthLatencyMs } : {}),
    ...(entry.lastHttpCheckAt ? { lastHttpCheckAt: entry.lastHttpCheckAt } : {}),
    ...(entry.wsStatus ? { wsStatus: entry.wsStatus } : {}),
    ...(typeof entry.wsActiveConnections === "number" ? { wsActiveConnections: entry.wsActiveConnections } : {}),
    ...(entry.wsLastUpgradeAt ? { wsLastUpgradeAt: entry.wsLastUpgradeAt } : {}),
    ...(entry.wsLastError ? { wsLastError: entry.wsLastError } : {}),
    ...(entry.staleSince ? { staleSince: entry.staleSince } : {}),
    ...(entry.staleReason ? { staleReason: entry.staleReason } : {}),
    exitCode: entry.exitCode,
    signal: entry.signal,
    ...(entry.failureReason ? { failureReason: entry.failureReason } : {}),
    restartCount: entry.restartCount,
    ...(entry.lastRestartAt ? { lastRestartAt: entry.lastRestartAt } : {}),
    ...(entry.lastHealthyAt ? { lastHealthyAt: entry.lastHealthyAt } : {}),
    logs: [...entry.logs],
    startedAt: entry.startedAt,
    lastActivityAt: entry.lastActivityAt,
    heartbeatAt: entry.heartbeatAt,
    uptimeMs: Math.max(0, now - entry.startedAt),
    ...(entry.stoppedByUser ? { stoppedByUser: true } : {}),
  };
}

export function getRunningProcessForProject(
  projectId: string,
  ownerId?: string,
  name?: string,
): RunningProcessSnapshot | undefined {
  const entry = findProcessEntry(projectId, ownerId, name);
  if (!entry) return undefined;
  return toRunningProcessSnapshot(entry);
}

export function getBackendProcessForProject(
  projectId: string,
  ownerId?: string,
): RunningProcessSnapshot | undefined {
  const candidates = listProjectProcessEntries(projectId, ownerId);
  const explicit = candidates.find(
    (e) =>
      e.role === "backend" ||
      /(^|[-_])(backend|api|server)($|[-_])/i.test(e.name),
  );
  if (explicit) return toRunningProcessSnapshot(explicit);
  return undefined;
}

export function getLastProcessHistoryForProject(
  projectId: string,
  ownerId?: string,
): ProcessLifecycleHistoryRecord | undefined {
  if (ownerId) {
    return lastProjectProcessHistory.get(processProjectKey(ownerId, projectId));
  }
  for (const record of lastProjectProcessHistory.values()) {
    if (record.projectId === projectId) return record;
  }
  return undefined;
}

export function getRunningProcessesForProject(
  projectId: string,
  ownerId?: string,
): RunningProcessSnapshot[] {
  return listProjectProcessEntries(projectId, ownerId).map(toRunningProcessSnapshot);
}

export function recordPreviewWsEvent(
  projectId: string,
  ownerId: string,
  processName: string,
  event: "open" | "close" | "error",
  detail?: string,
): void {
  const entry = findProcessEntry(projectId, ownerId, processName);
  if (!entry) return;
  const now = Date.now();
  if (event === "open") {
    entry.wsActiveConnections = (entry.wsActiveConnections ?? 0) + 1;
    entry.wsStatus = "connected";
    entry.wsLastUpgradeAt = now;
    entry.wsLastError = undefined;
  } else if (event === "close") {
    entry.wsActiveConnections = Math.max(0, (entry.wsActiveConnections ?? 1) - 1);
    if (entry.wsActiveConnections === 0 && entry.wsStatus === "connected") {
      entry.wsStatus = "closed";
    }
  } else {
    entry.wsStatus = "error";
    if (detail) entry.wsLastError = detail;
  }
}

export function markProjectProcessesStale(
  projectId: string,
  ownerId: string,
  reason: string,
): void {
  const entries = listProjectProcessEntries(projectId, ownerId);
  const now = Date.now();
  for (const entry of entries) {
    if (!entry.staleSince) {
      entry.staleSince = now;
    }
    entry.staleReason = reason;
    recordProcessHistory(entry);
  }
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

function killProcessTree(child: ChildProcess, graceMs = 500): void {
  const clampedGraceMs = Math.max(100, Math.min(5_000, Math.floor(graceMs)));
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
  }, clampedGraceMs);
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

interface ProjectShellSessionState {
  cwdSubdir: string;
  exportedEnv: Record<string, string>;
  updatedAt: number;
}

const SHELL_PROTECTED_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "SHELL",
  "USER",
  "LOGNAME",
  "PWD",
  "OLDPWD",
  "SHLVL",
  "_",
  "IFS",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "NODE_OPTIONS",
  "COSMIC_WORKSPACE_PATH",
  "COSMIC_SANDBOXED",
  "COSMIC_PROJECT_ID",
  "DATABASE_URL",
  "CI",
  "DEBIAN_FRONTEND",
  "NPM_CONFIG_YES",
  "npm_config_yes",
  "npm_config_cache",
  "npm_config_update_notifier",
  "npm_config_fund",
  "npm_config_audit",
  "PIP_NO_INPUT",
  "GIT_TERMINAL_PROMPT",
  "PAGER",
  "NO_COLOR",
  "FORCE_COLOR",
]);

const projectShellStates = new Map<string, ProjectShellSessionState>();

function cleanScratchSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64) || "default";
}

function getProjectScratchTmpDir(ownerId: string, projectId: string): string {
  return path.join(
    os.tmpdir(),
    "cosmic-eren-tmp",
    `${cleanScratchSegment(ownerId)}__${cleanScratchSegment(projectId)}`,
  );
}

function shellStateKey(ownerId: string, projectId: string, sessionId?: string): string {
  return sessionId ? `${ownerId}::${projectId}::${sessionId}` : `${ownerId}::${projectId}`;
}

export function cleanupProjectShellState(ownerId: string, projectId: string): void {
  const prefix = `${ownerId}::${projectId}`;
  for (const key of Array.from(projectShellStates.keys())) {
    if (key === prefix || key.startsWith(`${prefix}::`)) {
      projectShellStates.delete(key);
    }
  }
  storedCommandOutputs.delete(processProjectKey(ownerId, projectId));
  const tmpDir = getProjectScratchTmpDir(ownerId, projectId);
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // ignore cleanup failure
  }
}

interface StoredCommandOutputRecord {
  outputId: string;
  command: string;
  cwd: string;
  exitCode: number;
  fullText: string;
  lines: string[];
  totalBytes: number;
  fullOutputPath: string;
  createdAt: number;
}

const MAX_STORED_COMMAND_LOGS = 20;
const MAX_STORED_COMMAND_CHARS = 2 * 1024 * 1024;
const storedCommandOutputs = new Map<string, StoredCommandOutputRecord[]>();

function storeCommandOutputRecord(
  ownerId: string,
  projectId: string,
  scratchTmpDir: string,
  record: Omit<StoredCommandOutputRecord, "outputId" | "lines" | "totalBytes" | "fullOutputPath" | "createdAt">,
): { outputId: string; fullOutputPath: string; totalBytes: number; totalLines: number } {
  const outputId = `cmd-${randomUUID().slice(0, 12)}`;
  const clipped =
    record.fullText.length > MAX_STORED_COMMAND_CHARS
      ? `${record.fullText.slice(0, MAX_STORED_COMMAND_CHARS)}\n[... full log store cap reached (${MAX_STORED_COMMAND_CHARS} chars) ...]`
      : record.fullText;
  const lines = clipped ? clipped.split(/\r?\n/) : [];
  const totalBytes = Buffer.byteLength(clipped, "utf8");
  const relLogPath = path.posix.join("eren-cmd-logs", `${outputId}.log`);
  const fullOutputPath = `/tmp/${relLogPath}`;

  try {
    const hostLogDir = path.join(scratchTmpDir, "eren-cmd-logs");
    fs.mkdirSync(hostLogDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(scratchTmpDir, relLogPath), clipped, { encoding: "utf8", mode: 0o600 });
  } catch {
    // non-fatal if disk write fails; in-memory store still holds lines
  }

  const key = processProjectKey(ownerId, projectId);
  const existing = storedCommandOutputs.get(key) ?? [];
  existing.push({
    outputId,
    command: record.command,
    cwd: record.cwd,
    exitCode: record.exitCode,
    fullText: clipped,
    lines,
    totalBytes,
    fullOutputPath,
    createdAt: Date.now(),
  });
  while (existing.length > MAX_STORED_COMMAND_LOGS) {
    existing.shift();
  }
  storedCommandOutputs.set(key, existing);
  return { outputId, fullOutputPath, totalBytes, totalLines: lines.length };
}

export function readCommandOutput(input: {
  userId: string;
  ownerId?: string;
  projectId: string;
  outputId: string;
  startLine?: number;
  endLine?: number;
  search?: string;
}): {
  ok: boolean;
  outputId: string;
  command: string;
  totalLines: number;
  totalBytes: number;
  startLine: number;
  endLine: number;
  content: string;
  truncated: boolean;
} | undefined {
  const effectiveOwnerId = input.ownerId ?? input.userId;
  const key = processProjectKey(effectiveOwnerId, input.projectId);
  const list = storedCommandOutputs.get(key) ?? [];
  const rec = list.find((item) => item.outputId === input.outputId);
  if (!rec) return undefined;

  if (typeof input.search === "string" && input.search.trim()) {
    const needle = input.search.trim().toLowerCase();
    const matched: string[] = [];
    for (let idx = 0; idx < rec.lines.length; idx += 1) {
      if (rec.lines[idx]!.toLowerCase().includes(needle)) {
        matched.push(`${idx + 1}: ${rec.lines[idx]!}`);
        if (matched.length >= 200) break;
      }
    }
    const content = matched.join("\n");
    const capped = capCommandOutput(content, MAX_COMMAND_OUTPUT_BYTES);
    return {
      ok: true,
      outputId: rec.outputId,
      command: rec.command,
      totalLines: rec.lines.length,
      totalBytes: rec.totalBytes,
      startLine: 1,
      endLine: rec.lines.length,
      content: capped.output,
      truncated: capped.truncated || matched.length >= 200,
    };
  }

  const totalLines = rec.lines.length;
  const startLine =
    typeof input.startLine === "number" && Number.isFinite(input.startLine)
      ? Math.max(1, Math.floor(input.startLine))
      : 1;
  const defaultEnd = Math.min(totalLines, startLine + 199);
  const endLine =
    typeof input.endLine === "number" && Number.isFinite(input.endLine)
      ? Math.min(totalLines, Math.max(startLine, Math.floor(input.endLine)))
      : defaultEnd;
  const sliced = rec.lines
    .slice(startLine - 1, endLine)
    .map((line, i) => `${startLine + i}: ${line}`)
    .join("\n");
  const capped = capCommandOutput(sliced, MAX_COMMAND_OUTPUT_BYTES);

  return {
    ok: true,
    outputId: rec.outputId,
    command: rec.command,
    totalLines,
    totalBytes: rec.totalBytes,
    startLine,
    endLine,
    content: capped.output,
    truncated: capped.truncated || endLine < totalLines,
  };
}

export interface RunCommandInput {
  userId: string;
  projectId: string;
  sessionId?: string;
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
  aborted?: boolean;
  interrupted?: boolean;
  truncated: boolean;
  liveStreamTruncated?: boolean;
  stdout: string;
  stderr: string;
  output: string;
  totalBytes?: number;
  totalLines?: number;
  outputId?: string;
  fullOutputPath?: string;
  command: string;
  executedCommand: string;
  appliedHeadlessFlags: string[];
  advisories?: string[];
  cwd: string;
  sandboxed: true;
  processId?: string;
  processStatus?: "running" | "completed" | "failed" | "cancelled" | "timed_out";
  cancellationStatus?: "none" | "cancelled" | "timed_out";
  retryCount?: number;
  verificationStatus?: "REAL" | "PARTIAL" | "UNAVAILABLE";
  recovery?: TerminalRecoveryDiagnostic;
}

function parseNullDelimitedEnv(rawBuf: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  const entries = rawBuf.toString("utf8").split("\0");
  for (const entry of entries) {
    if (!entry) continue;
    const eqIdx = entry.indexOf("=");
    if (eqIdx <= 0) continue;
    const k = entry.slice(0, eqIdx);
    const v = entry.slice(eqIdx + 1);
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(k)) continue;
    if (SHELL_PROTECTED_ENV_KEYS.has(k)) continue;
    out[k] = v;
  }
  return out;
}

export async function runCommand(input: RunCommandInput): Promise<RunCommandResult> {
  const { userId, projectId, sessionId, command, timeoutMs, signal, onOutput, liveStreamOptions } = input;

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

  const rawSafety = classifyCommandSafety(trimmed, 0);
  const execSafety = classifyCommandSafety(executedCommand, 0);
  const safety = rawSafety.decision === "deny" ? rawSafety : execSafety;

  if (safety.matchesDenyList) {
    await auditTerminal(userId, projectId, "run_command", "denied", {
      reason: safety.matchedRule || "deny_list",
      command: trimmed,
    });
    throw new Error(
      safety.reason || "Command matches the terminal deny list (sudo, rm -rf /, curl|sh, ...).",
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
  const stateKey = shellStateKey(workspace.ownerId, workspace.projectId, sessionId);
  const shellState = projectShellStates.get(stateKey) ?? {
    cwdSubdir: "",
    exportedEnv: {},
    updatedAt: Date.now(),
  };

  let requestedCwd = input.cwd;
  if (requestedCwd === undefined && shellState.cwdSubdir) {
    const candidateAbs = path.join(root, shellState.cwdSubdir);
    if (fs.existsSync(candidateAbs)) {
      requestedCwd = shellState.cwdSubdir;
    } else {
      shellState.cwdSubdir = "";
    }
  }

  const absoluteCwd = await resolveWorkspaceCwd(root, requestedCwd);
  const workspaceSubdir = path.relative(root, absoluteCwd);
  await ensureProjectDatabase(workspace.ownerId, workspace.projectId);

  const scratchTmpDir = getProjectScratchTmpDir(workspace.ownerId, workspace.projectId);
  fs.mkdirSync(scratchTmpDir, { recursive: true, mode: 0o700 });
  const stateNonce = randomUUID().slice(0, 12);
  const hostCmdFile = path.join(scratchTmpDir, `.eren-cmd-${stateNonce}.sh`);
  const hostCwdFile = path.join(scratchTmpDir, `.eren-state-${stateNonce}.cwd`);
  const hostEnvFile = path.join(scratchTmpDir, `.eren-state-${stateNonce}.env`);
  const jailedCmdFile = `/tmp/.eren-cmd-${stateNonce}.sh`;
  const jailedCwdFile = `/tmp/.eren-state-${stateNonce}.cwd`;
  const jailedEnvFile = `/tmp/.eren-state-${stateNonce}.env`;

  // Write user script cleanly to jailed /tmp file and wrap with EXIT trap to capture persistent cwd + exports
  fs.writeFileSync(hostCmdFile, `${executedCommand}\n`, { encoding: "utf8", mode: 0o600 });
  const wrappedCommand = [
    `__eren_save_state() {`,
    `  local __ec=$?`,
    `  pwd -P > ${shellEscapeSingle(jailedCwdFile)} 2>/dev/null || true`,
    `  { for __k in $(compgen -e); do printf '%s=%s\\0' "$__k" "\${!__k}"; done; } > ${shellEscapeSingle(jailedEnvFile)} 2>/dev/null || true`,
    `  return $__ec`,
    `}`,
    `trap __eren_save_state EXIT`,
    `source ${shellEscapeSingle(jailedCmdFile)}`,
  ].join("\n");

  const startedAt = Date.now();
  let timedOut = false;
  let aborted = false;
  let stdout = "";
  let stderr = "";
  let fullStdout = "";
  let fullStderr = "";
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let streamTruncated = false;
  const MAX_STREAM_CAPTURE_CHARS = MAX_COMMAND_OUTPUT_BYTES * 8;
  const MAX_FULL_LOG_CHARS = MAX_STORED_COMMAND_CHARS;
  let exitCode = 1;

  const liveLimiter = onOutput
    ? createLiveStreamLimiter(onOutput, liveStreamOptions)
    : undefined;

  const effectiveTimeoutMs =
    timeoutMs && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : DEFAULT_COMMAND_TIMEOUT_MS;

  const baseJailedEnv = buildJailedProjectEnv(workspace.ownerId, workspace.projectId);
  const baselineKeysSnapshot = new Set(Object.keys(baseJailedEnv));
  const env = {
    ...shellState.exportedEnv,
    ...baseJailedEnv,
  };
  const dotenvSecrets = getWorkspaceDotenvSecrets(root);
  const getSecrets = () => [
    ...getProjectSecretValues(workspace.ownerId, workspace.projectId),
    ...dotenvSecrets,
  ];

  const cleanupStateTempFiles = () => {
    for (const f of [hostCmdFile, hostCwdFile, hostEnvFile]) {
      try {
        fs.rmSync(f, { force: true });
      } catch {
        // ignore
      }
    }
  };

  let jail: SpawnOsJailHandle;
  try {
    jail = await spawnInOsJail({
      workspacePath: root,
      workspaceSubdir,
      command: wrappedCommand,
      env,
      persistentTmpDir: scratchTmpDir,
      preferBash: true,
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
      maxFileSizeBytes: 256 * 1024 * 1024,
      maxProcesses: 256,
      detached: process.platform !== "win32",
    });
  } catch (err) {
    cleanupStateTempFiles();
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

    const appendFull = (current: string, text: string): string => {
      if (current.length >= MAX_FULL_LOG_CHARS) return current;
      return current + text.slice(0, MAX_FULL_LOG_CHARS - current.length);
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
      fullStdout = appendFull(fullStdout, redacted);
      liveLimiter?.push("stdout", redacted);
    });
    stderrRedactor.on("data", (chunk: string | Buffer) => {
      const redacted = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      stderrBytes += Buffer.byteLength(redacted, "utf8");
      stderr = appendStream(stderr, redacted);
      fullStderr = appendFull(fullStderr, redacted);
      liveLimiter?.push("stderr", redacted);
    });

    child.stdout?.pipe(stdoutRedactor);
    child.stderr?.pipe(stderrRedactor);

    child.once("error", (err: Error) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      cleanupStateTempFiles();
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
      const wasAbortedErr = Boolean(aborted || signal?.aborted);
      const result: RunCommandResult = {
        ok: false,
        exitCode: 1,
        exitCodeMeaning: recovery.exitCodeMeaning,
        signal: null,
        durationMs,
        timedOut: false,
        ...(wasAbortedErr ? { aborted: true, interrupted: true } : {}),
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
        processId: `cmd-${stateNonce}`,
        processStatus: wasAbortedErr ? "cancelled" : "failed",
        cancellationStatus: wasAbortedErr ? "cancelled" : "none",
        verificationStatus: wasAbortedErr ? "PARTIAL" : recovery.category === "command_not_found" ? "UNAVAILABLE" : "REAL",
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
        // Persist post-command cwd & user-exported env vars before removing temp state files
        let nextJailedCwd = jailedCwd;
        try {
          if (fs.existsSync(hostCwdFile)) {
            const postPwd = fs.readFileSync(hostCwdFile, "utf8").trim();
            if (postPwd === JAILED_WORKSPACE_ROOT) {
              shellState.cwdSubdir = "";
              nextJailedCwd = JAILED_WORKSPACE_ROOT;
            } else if (postPwd.startsWith(`${JAILED_WORKSPACE_ROOT}/`)) {
              const rel = path.posix.relative(JAILED_WORKSPACE_ROOT, postPwd);
              if (rel && !rel.startsWith("..") && fs.existsSync(path.join(root, rel))) {
                shellState.cwdSubdir = rel;
                nextJailedCwd = postPwd;
              }
            } else {
              // Command cd'd outside /workspace (e.g. cd / or cd /tmp); reset persisted cwd to /workspace
              shellState.cwdSubdir = "";
              nextJailedCwd = JAILED_WORKSPACE_ROOT;
            }
          }
          if (fs.existsSync(hostEnvFile)) {
            const captured = parseNullDelimitedEnv(fs.readFileSync(hostEnvFile));
            const nextExported: Record<string, string> = {};
            for (const [k, v] of Object.entries(captured)) {
              // Keep vars added/changed by user commands (ignore unchanged baseline vars)
              if (!baselineKeysSnapshot.has(k) || baseJailedEnv[k] !== v) {
                nextExported[k] = v;
              }
            }
            shellState.exportedEnv = nextExported;
          }
          shellState.updatedAt = Date.now();
          projectShellStates.set(stateKey, shellState);
        } catch {
          // ignore state capture error
        } finally {
          cleanupStateTempFiles();
        }

        exitCode = timedOut ? 124 : (code ?? 1);
        const durationMs = Date.now() - startedAt;
        const fullCombined = [fullStdout.trim(), fullStderr.trim()].filter(Boolean).join("\n");
        const combined = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n");
        const capped = capCommandOutput(combined);
        const stdoutCapped = capCommandOutput(stdout.trim(), Math.floor(MAX_COMMAND_OUTPUT_BYTES / 2));
        const stderrCapped = capCommandOutput(stderr.trim(), Math.floor(MAX_COMMAND_OUTPUT_BYTES / 2));
        const isTruncated =
          streamTruncated || capped.truncated || stdoutCapped.truncated || stderrCapped.truncated;

        let outputMeta: { outputId: string; fullOutputPath: string; totalBytes: number; totalLines: number } | undefined;
        if (isTruncated && fullCombined) {
          outputMeta = storeCommandOutputRecord(workspace.ownerId, workspace.projectId, scratchTmpDir, {
            command: trimmed,
            cwd: nextJailedCwd,
            exitCode,
            fullText: fullCombined,
          });
        }

        const totalBytesRaw = stdoutBytes + stderrBytes;
        const totalLinesRaw = fullCombined ? fullCombined.split(/\r?\n/).length : 0;

        const wasAborted = Boolean(aborted || signal?.aborted);
        const ok = !timedOut && !wasAborted && exitCode === 0;
        const recovery = ok
          ? undefined
          : analyzeTerminalFailure({
              command: trimmed,
              exitCode,
              signal: closeSignal,
              timedOut,
              aborted: wasAborted,
              stdout: stdoutCapped.output,
              stderr: stderrCapped.output,
            });
        const result: RunCommandResult = {
          ok,
          exitCode,
          exitCodeMeaning: wasAborted
            ? "Process cancelled / aborted by caller"
            : recovery?.exitCodeMeaning ?? describeExitCode(exitCode, closeSignal, timedOut),
          signal: closeSignal,
          durationMs,
          timedOut,
          ...(wasAborted ? { aborted: true, interrupted: true } : {}),
          truncated: isTruncated,
          liveStreamTruncated: liveLimiter?.wasTruncated() ?? false,
          stdout: stdoutCapped.output,
          stderr: stderrCapped.output,
          output: capped.output,
          totalBytes: outputMeta?.totalBytes ?? totalBytesRaw,
          totalLines: outputMeta?.totalLines ?? totalLinesRaw,
          ...(outputMeta ? { outputId: outputMeta.outputId, fullOutputPath: outputMeta.fullOutputPath } : {}),
          command: trimmed,
          executedCommand,
          appliedHeadlessFlags: headless.appliedFlags,
          ...(safety.advisories.length > 0 ? { advisories: safety.advisories } : {}),
          cwd: nextJailedCwd,
          sandboxed: true,
          processId: outputMeta?.outputId ?? `cmd-${stateNonce}`,
          processStatus: timedOut
            ? "timed_out"
            : wasAborted
              ? "cancelled"
              : ok
                ? "completed"
                : "failed",
          cancellationStatus: timedOut ? "timed_out" : wasAborted ? "cancelled" : "none",
          verificationStatus: ok
            ? "REAL"
            : recovery?.category === "command_not_found" || recovery?.category === "docker_error"
              ? "UNAVAILABLE"
              : timedOut || wasAborted
                ? "PARTIAL"
                : "REAL",
          ...(recovery ? { recovery } : {}),
        };
        void auditTerminal(userId, projectId, "run_command", "completed", {
          command: trimmed,
          cwd: nextJailedCwd,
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
  isPreviewServer?: boolean;
  role?: PreviewProcessRole;
  framework?: string;
  probePath?: string;
  waitForListening?: boolean;
  readinessTimeoutMs?: number;
  autoRestartOnCrash?: boolean;
  maxRestarts?: number;
  restartCount?: number;
  retryAttempt?: number;
  signal?: AbortSignal;
  onOutput?: (chunk: TerminalOutputChunk) => void;
  liveStreamOptions?: LiveStreamLimiterOptions;
}

export interface StartProcessResult {
  name: string;
  projectId: string;
  port: number;
  pid: number;
  startedAt: number;
  role?: PreviewProcessRole;
  framework?: string;
  state: TerminalProcessState;
  healthStatus: TerminalProcessHealthStatus;
  httpHealthStatus?: PreviewHttpHealthStatus;
  httpStatusCode?: number | null;
  lastHealthLatencyMs?: number | null;
  restartCount: number;
  executedCommand: string;
  activeProcessCount: number;
  maxProcessesPerProject: number;
  sandboxed: true;
  processId?: string;
  processStatus: TerminalProcessState;
}

function prepareSingleDevServerSegment(
  trimmed: string,
  absoluteCwd: string,
): string {
  if (!trimmed || /[|<>`\n]/.test(trimmed)) {
    return trimmed;
  }

  // Strip hardcoded port flags for direct server runners that accept $PORT / --port $PORT
  if (/^(?:(?:npx|pnpx|bunx)\s+)?vite(?:\s+preview)?(?:\s|$)/i.test(trimmed) && !/\bvite\s+build\b/i.test(trimmed)) {
    if (/(?:\$PORT\b|\$\{PORT\})/.test(trimmed)) return trimmed;
    const cleaned = trimmed
      .replace(/\s+(?:--port|-p)(?:=|\s+)\d+/g, "")
      .replace(/\s+--host(?:=|\s+)\S+/g, "");
    return `${cleaned} --port $PORT --host 127.0.0.1`;
  }

  if (/^(?:(?:npx|pnpx|bunx)\s+)?next\s+(?:dev|start)(?:\s|$)/i.test(trimmed)) {
    if (/(?:\$PORT\b|\$\{PORT\})/.test(trimmed)) return trimmed;
    const cleaned = trimmed
      .replace(/\s+(?:--port|-p)(?:=|\s+)\d+/g, "")
      .replace(/\s+(?:--hostname|-H)(?:=|\s+)\S+/g, "");
    return `${cleaned} -p $PORT -H 127.0.0.1`;
  }

  if (/^(?:(?:npx|pnpx|bunx)\s+)?(?:nuxi|nuxt)\s+(?:dev|preview)(?:\s|$)/i.test(trimmed)) {
    if (/(?:\$PORT\b|\$\{PORT\})/.test(trimmed)) return trimmed;
    const cleaned = trimmed
      .replace(/\s+(?:--port|-p)(?:=|\s+)\d+/g, "")
      .replace(/\s+--host(?:=|\s+)\S+/g, "");
    return `${cleaned} --port $PORT --host 127.0.0.1`;
  }

  if (/^(?:(?:npx|pnpx|bunx)\s+)?ng\s+serve(?:\s|$)/i.test(trimmed)) {
    if (/(?:\$PORT\b|\$\{PORT\})/.test(trimmed)) return trimmed;
    const cleaned = trimmed
      .replace(/\s+--port(?:=|\s+)\d+/g, "")
      .replace(/\s+--host(?:=|\s+)\S+/g, "");
    return `${cleaned} --port $PORT --host 127.0.0.1`;
  }

  if (/^(?:(?:npx|pnpx|bunx)\s+)?(?:svelte-kit\s+dev|astro\s+(?:dev|preview))(?:\s|$)/i.test(trimmed)) {
    if (/(?:\$PORT\b|\$\{PORT\})/.test(trimmed)) return trimmed;
    const cleaned = trimmed
      .replace(/\s+(?:--port|-p)(?:=|\s+)\d+/g, "")
      .replace(/\s+--host(?:=|\s+)\S+/g, "");
    return `${cleaned} --port $PORT --host 127.0.0.1`;
  }

  if (/^(?:(?:npx|pnpx|bunx)\s+)?(?:remix|react-router)\s+dev(?:\s|$)/i.test(trimmed)) {
    if (/(?:\$PORT\b|\$\{PORT\})/.test(trimmed)) return trimmed;
    const cleaned = trimmed.replace(/\s+(?:--port|-p)(?:=|\s+)\d+/g, "");
    return `${cleaned} --port $PORT`;
  }

  if (/^(?:(?:npx|pnpx|bunx)\s+)?serve(?:\s|$)/i.test(trimmed)) {
    if (/(?:\$PORT\b|\$\{PORT\})/.test(trimmed)) return trimmed;
    const cleaned = trimmed.replace(/\s+(?:-l|--listen|-p)(?:=|\s+)\S+/g, "");
    return `${cleaned} -l tcp://127.0.0.1:$PORT`;
  }

  if (/^(?:(?:npx|pnpx|bunx)\s+)?http-server(?:\s|$)/i.test(trimmed)) {
    if (/(?:\$PORT\b|\$\{PORT\})/.test(trimmed)) return trimmed;
    const cleaned = trimmed
      .replace(/\s+(?:-p|--port)(?:=|\s+)\d+/g, "")
      .replace(/\s+-a\s+\S+/g, "");
    return `${cleaned} -a 127.0.0.1 -p $PORT`;
  }

  if (/^python3?\s+-m\s+http\.server(?:\s|$)/i.test(trimmed)) {
    if (/(?:\$PORT\b|\$\{PORT\})/.test(trimmed)) return trimmed;
    const cleaned = trimmed
      .replace(/\s+--bind(?:=|\s+)\S+/g, "")
      .replace(/\s+\d{2,5}$/, "");
    return `${cleaned} --bind 127.0.0.1 $PORT`;
  }

  if (/^(?:python3?\s+-m\s+)?uvicorn(?:\s|$)/i.test(trimmed)) {
    if (/(?:\$PORT\b|\$\{PORT\})/.test(trimmed)) return trimmed;
    const cleaned = trimmed
      .replace(/\s+--port(?:=|\s+)\d+/g, "")
      .replace(/\s+--host(?:=|\s+)\S+/g, "");
    return `${cleaned} --host 127.0.0.1 --port $PORT`;
  }

  if (/^(?:python3?\s+-m\s+)?flask\s+run(?:\s|$)/i.test(trimmed)) {
    if (/(?:\$PORT\b|\$\{PORT\})/.test(trimmed)) return trimmed;
    const cleaned = trimmed
      .replace(/\s+(?:--port|-p)(?:=|\s+)\d+/g, "")
      .replace(/\s+(?:--host|-h)(?:=|\s+)\S+/g, "");
    return `${cleaned} --host 127.0.0.1 --port $PORT`;
  }

  if (/(?:--port\b|-p\s+\d+|\$PORT\b|\$\{PORT\})/.test(trimmed)) {
    return trimmed;
  }

  // Package-manager script invocation: `npm run dev`, `npm start`, `pnpm dev`, `yarn dev`, `bun run dev`
  let manager: "npm" | "pnpm" | "yarn" | "bun" | null = null;
  let scriptName: string | null = null;
  const npmRunMatch = /^npm\s+run\s+([a-zA-Z0-9:_-]+)(?:\s+(.*))?$/.exec(trimmed);
  const npmStartMatch = /^npm\s+start(?:\s+(.*))?$/.exec(trimmed);
  const pnpmMatch = /^pnpm\s+(?:run\s+)?([a-zA-Z0-9:_-]+)(?:\s+(.*))?$/.exec(trimmed);
  const yarnMatch = /^yarn\s+(?:run\s+)?([a-zA-Z0-9:_-]+)(?:\s+(.*))?$/.exec(trimmed);
  const bunMatch = /^bun\s+(?:run\s+)?([a-zA-Z0-9:_-]+)(?:\s+(.*))?$/.exec(trimmed);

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
  } else if (bunMatch && bunMatch[1] !== "x") {
    manager = "bun";
    scriptName = bunMatch[1]!;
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
      /\bvite\s+build\b|\bnext\s+build\b/i.test(scriptBody) ||
      /\$PORT\b|\$\{PORT\}|process\.env\.PORT/.test(scriptBody)
    ) {
      return trimmed;
    }

    const isVite = /\bvite\b/i.test(scriptBody) && !/--port\b/.test(scriptBody);
    const isNext = /\bnext\s+(?:dev|start)\b/i.test(scriptBody) && !/(?:--port|-p\s+\d+)/.test(scriptBody);
    const isAstro = /\bastro\s+(?:dev|preview)\b/i.test(scriptBody) && !/--port\b/.test(scriptBody);
    const isNuxt = /\bnux(?:t|i)\s+(?:dev|preview)\b/i.test(scriptBody) && !/--port\b/.test(scriptBody);
    const isNg = /\bng\s+serve\b/i.test(scriptBody) && !/--port\b/.test(scriptBody);
    const isRemix = /\b(?:remix|react-router)\s+dev\b/i.test(scriptBody) && !/--port\b/.test(scriptBody);
    const isWebpack = /\bwebpack(?:-dev-server|\s+serve)\b/i.test(scriptBody) && !/--port\b/.test(scriptBody);

    if (!isVite && !isNext && !isAstro && !isNuxt && !isNg && !isRemix && !isWebpack) {
      return trimmed;
    }

    const extraArgs = isNext
      ? "-p $PORT -H 127.0.0.1"
      : isRemix
        ? "--port $PORT"
        : "--port $PORT --host 127.0.0.1";
    if (manager === "yarn" || manager === "bun") {
      return `${trimmed} ${extraArgs}`;
    }
    const hasDashDash = /\s--\s/.test(trimmed) || trimmed.endsWith(" --");
    return hasDashDash ? `${trimmed} ${extraArgs}` : `${trimmed} -- ${extraArgs}`;
  } catch {
    return trimmed;
  }
}

export function prepareDevServerProcessCommand(
  command: string,
  absoluteCwd: string,
): string {
  const trimmed = command.trim();
  if (!trimmed) return trimmed;
  if (!/[;&|<>`\n]/.test(trimmed)) {
    return prepareSingleDevServerSegment(trimmed, absoluteCwd);
  }
  const segments = splitShellSegmentsRaw(trimmed);
  if (segments.some((s) => s.separator === "|" || s.isCommentOrHeredocBody)) {
    return trimmed;
  }
  // Support chained `&&` / `;` commands such as `npm run build && npm run dev` by
  // injecting `$PORT` / `--host 127.0.0.1` into the final non-empty command segment.
  let lastIdx = -1;
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    if (segments[i]!.text.trim()) {
      lastIdx = i;
      break;
    }
  }
  if (lastIdx < 0) return trimmed;

  return segments
    .map((seg, idx) => {
      if (idx !== lastIdx) return seg.text + seg.separator;
      const lead = /^\s*/.exec(seg.text)?.[0] ?? "";
      const trail = /\s*$/.exec(seg.text)?.[0] ?? "";
      const prepared = prepareSingleDevServerSegment(seg.text.trim(), absoluteCwd);
      return `${lead}${prepared}${trail}${seg.separator}`;
    })
    .join("");
}

export function isLikelyServerCommand(command: string, executedCommand = command): boolean {
  const combined = `${command} ${executedCommand}`;
  // Explicit dummy sleep/interval loops used by non-listening unit fixtures
  if (/^\s*(?:sleep\s+\d+|node\s+-e\s+["']?setInterval)/.test(command.trim())) {
    return false;
  }
  return /\b(?:vite|next\s+(?:dev|start)|astro\s+(?:dev|preview)|nux(?:t|i)\s+(?:dev|preview)|ng\s+serve|svelte-kit\s+dev|(?:remix|react-router)\s+dev|serve|http-server|http\.server|createServer|\.listen\(|flask\s+run|uvicorn|gunicorn|fastapi|manage\.py\s+runserver|webpack\s+serve|parcel|nodemon|tsx\s+(?:watch\s+)?\S+|ts-node\s+\S+|bun\s+(?:run\s+)?(?:dev|start|preview|serve)|node\s+[^\s-][^\s]*\.(?:js|mjs|cjs|ts)|python3?\s+[^\s-][^\s]*\.py|npm\s+(?:run\s+(?:dev|start|preview|serve)|start)|pnpm\s+(?:run\s+)?(?:dev|start|preview|serve)|yarn\s+(?:run\s+)?(?:dev|start|preview|serve))\b/i.test(
    combined,
  );
}

function isHeavyCompilerServerCommand(command: string, executedCommand = command): boolean {
  return /\b(?:next\s+dev|nux(?:t|i)\s+dev|ng\s+serve|svelte-kit|remix\s+dev|react-router\s+dev|astro\s+dev|webpack\s+serve|vite)\b/i.test(
    `${command} ${executedCommand}`,
  );
}

export function probeTcpPort(host: string, port: number, timeoutMs = 250): Promise<boolean> {
  if (!Number.isFinite(port) || port <= 0) return Promise.resolve(false);
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

export interface HttpHealthProbeResult {
  ok: boolean;
  statusCode: number | null;
  latencyMs: number;
  error?: string;
}

export function probeHttpEndpoint(
  host: string,
  port: number,
  probePath = "/",
  timeoutMs = 1_500,
): Promise<HttpHealthProbeResult> {
  if (!Number.isFinite(port) || port <= 0) {
    return Promise.resolve({ ok: false, statusCode: null, latencyMs: 0, error: "Invalid port" });
  }
  const cleanPath = probePath.startsWith("/") ? probePath : `/${probePath}`;
  const startedAt = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    const finish = (res: HttpHealthProbeResult) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };
    const req = http.request(
      {
        hostname: host,
        port,
        method: "GET",
        path: cleanPath,
        timeout: timeoutMs,
        headers: {
          Accept: "text/html,application/json,*/*",
          Connection: "close",
        },
      },
      (res) => {
        const latencyMs = Date.now() - startedAt;
        const statusCode = res.statusCode ?? 200;
        res.resume();
        finish({
          ok: statusCode < 500,
          statusCode,
          latencyMs,
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error(`HTTP probe timeout after ${timeoutMs}ms`));
    });
    req.on("error", (err: Error) => {
      finish({
        ok: false,
        statusCode: null,
        latencyMs: Date.now() - startedAt,
        error: err.message,
      });
    });
    req.end();
  });
}

export function diagnoseProcessFailureLogs(logs: string[]): string | null {
  const joined = logs.slice(-18).join(" ");
  if (!joined) return null;
  if (/ERR_MODULE_NOT_FOUND|Cannot find module ['"]([^'"]+)['"]|ModuleNotFoundError: No module named/i.test(joined)) {
    const modMatch = /(?:Cannot find module ['"]([^'"]+)['"]|No module named ['"]?([A-Za-z0-9_.-]+)['"]?|Cannot find package ['"]([^'"]+)['"])/i.exec(joined);
    const mod = modMatch?.[1] || modMatch?.[2] || modMatch?.[3] || "dependency";
    return `MISSING_DEPENDENCY: Missing module '${mod}'. Run dependency install before starting the preview server.`;
  }
  if (/\b(?:vite|next|nuxi|nuxt|astro|svelte-kit|ng|uvicorn|flask|tsx):\s*(?:command )?not found\b/i.test(joined)) {
    return "MISSING_DEPENDENCY: Project framework CLI binary not found in node_modules or PATH. Install dependencies first.";
  }
  if (/EADDRINUSE|address already in use/i.test(joined)) {
    return "PORT_CONFLICT: Port already in use (EADDRINUSE).";
  }
  if (/SyntaxError:|TypeError:|ReferenceError:/i.test(joined)) {
    const errMatch = /((?:SyntaxError|TypeError|ReferenceError):[^\n|]{1,180})/i.exec(joined);
    if (errMatch) {
      return `RUNTIME_ERROR: ${errMatch[1].trim()}`;
    }
  }
  return null;
}

export function detectListeningPortMismatch(logs: string[], expectedPort: number): number | null {
  for (let i = logs.length - 1; i >= 0; i -= 1) {
    const line = logs[i] ?? "";
    const urlMatch = /https?:\/\/(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::\]):(\d{2,5})\b/i.exec(line);
    if (urlMatch) {
      const seenPort = Number(urlMatch[1]);
      if (Number.isFinite(seenPort) && seenPort > 0 && seenPort !== expectedPort) {
        return seenPort;
      }
    }
    const listenMatch = /\b(?:listening(?:\s+on)?|running\s+(?:at|on)|bound\s+to|started\s+on)\s+(?:port\s+)?(\d{2,5})\b/i.exec(line);
    if (listenMatch) {
      const seenPort = Number(listenMatch[1]);
      if (Number.isFinite(seenPort) && seenPort > 0 && seenPort !== expectedPort) {
        return seenPort;
      }
    }
  }
  return null;
}

export async function checkProcessHealth(
  projectId: string,
  ownerId?: string,
  name?: string,
): Promise<RunningProcessSnapshot | undefined> {
  const entry = findProcessEntry(projectId, ownerId, name);
  if (!entry) return undefined;
  if (!isEntryAlive(entry)) {
    entry.healthStatus = "dead";
    entry.httpHealthStatus = "unreachable";
    recordProcessHistory(entry);
    return undefined;
  }
  const open = await probeTcpPort("127.0.0.1", entry.port, 300);
  if (open) {
    entry.state = "listening";
    const httpProbe = await probeHttpEndpoint("127.0.0.1", entry.port, entry.probePath || "/", 1_200);
    entry.lastHttpCheckAt = Date.now();
    entry.httpStatusCode = httpProbe.statusCode;
    entry.lastHealthLatencyMs = httpProbe.latencyMs;
    if (httpProbe.ok) {
      entry.healthStatus = "healthy";
      entry.httpHealthStatus = "healthy";
      entry.lastHealthyAt = entry.lastHttpCheckAt;
    } else {
      entry.healthStatus = "unhealthy";
      entry.httpHealthStatus = httpProbe.statusCode !== null ? "degraded" : "unreachable";
    }
  } else if (entry.state === "listening") {
    entry.healthStatus = "unhealthy";
    entry.httpHealthStatus = "unreachable";
    entry.lastHttpCheckAt = Date.now();
  }
  recordProcessHistory(entry);
  return getRunningProcessForProject(projectId, ownerId, entry.name);
}

function schedulePreviewAutoRestart(entry: TerminalProcess, reason: string): void {
  if (
    entry.stopRequested ||
    !entry.autoRestartOnCrash ||
    entry.failureReason === "PORT_MISMATCH" ||
    entry.restartCount >= entry.maxRestarts
  ) {
    return;
  }

  const nextAttempt = entry.restartCount + 1;
  const delayMs = Math.min(2_000, 250 * Math.pow(2, nextAttempt - 1));
  const timerKey = entry.key;
  const existingTimer = pendingRestartTimers.get(timerKey);
  if (existingTimer) clearTimeout(existingTimer);

  entry.state = "restarting";
  entry.lastRestartAt = Date.now();
  recordProcessHistory(entry);

  emitProcessUpdate({
    type: "restarting",
    ownerId: entry.ownerId,
    projectId: entry.projectId,
    name: entry.name,
    port: entry.port,
    restartCount: nextAttempt,
    delayMs,
    reason,
  });

  const timer = setTimeout(() => {
    pendingRestartTimers.delete(timerKey);
    if (entry.stopRequested) return;
    // Skip if another process already reclaimed this slot
    if (runningProcesses.has(entry.key)) return;
    void startProcessWithPort({
      userId: entry.ownerId,
      projectId: entry.projectId,
      name: entry.name,
      command: entry.command,
      cwd: entry.cwd === JAILED_WORKSPACE_ROOT ? "." : entry.cwd,
      isPreviewServer: entry.isPreviewServer,
      waitForListening: true,
      autoRestartOnCrash: entry.autoRestartOnCrash,
      maxRestarts: entry.maxRestarts,
      restartCount: nextAttempt,
      onOutput: entry.onOutput,
      liveStreamOptions: entry.liveStreamOptions,
    }).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      lastProjectProcessHistory.set(processProjectKey(entry.ownerId, entry.projectId), {
        ...snapshotFromEntry(entry),
        running: false,
        state: "crashed",
        healthStatus: "dead",
        restartCount: nextAttempt,
        lastRestartAt: Date.now(),
        failureReason: `Auto-restart #${nextAttempt} failed: ${msg}`,
        updatedAt: Date.now(),
      });
    });
  }, delayMs);
  timer.unref();
  pendingRestartTimers.set(timerKey, timer);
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

  // Prune any dead/exited entries first so crashed slots never block restart
  const existingEntries = listProjectProcessEntries(workspace.projectId, workspace.ownerId);
  const sameName = existingEntries.find((entry) => entry.name === trimmedName);
  if (sameName) {
    throw new Error(
      `Process '${trimmedName}' is already running for project '${projectId}'. Stop it first or choose a different name.`,
    );
  }

  const isPreviewServer =
    input.isPreviewServer ??
    (trimmedName === "eren-preview-dev" || /^(?:preview|web|frontend-preview)$/i.test(trimmedName));

  if (isPreviewServer) {
    const requestedRole = input.role ?? "other";
    const duplicatePreview = existingEntries.find((entry) => {
      if (!entry.isPreviewServer) return false;
      const existingRole = entry.role ?? "other";
      if (requestedRole === "backend" || existingRole === "backend") {
        return requestedRole === existingRole;
      }
      return true;
    });
    if (duplicatePreview) {
      throw new Error(
        `Preview server '${duplicatePreview.name}' is already running on port ${duplicatePreview.port} for project '${projectId}'. Stop it first to avoid duplicate preview servers.`,
      );
    }
  }

  if (existingEntries.length >= MAX_PROCESSES_PER_PROJECT) {
    throw new Error(
      `Maximum concurrent processes reached for project '${projectId}' (max ${MAX_PROCESSES_PER_PROJECT} running processes per project). Stop an existing process first.`,
    );
  }

  const key = processSlotKey(workspace.ownerId, workspace.projectId, trimmedName);
  const pendingTimer = pendingRestartTimers.get(key);
  if (pendingTimer) {
    clearTimeout(pendingTimer);
    pendingRestartTimers.delete(key);
  }

  if (input.signal?.aborted) {
    throw new DOMException("Process startup aborted before spawn.", "AbortError");
  }

  const root = await ensureWorkspace(workspace.ownerId, workspace.projectId);
  const absoluteCwd = await resolveWorkspaceCwd(root, cwd);
  const workspaceSubdir = path.relative(root, absoluteCwd);

  // Prevent spurious Vite or `npm run dev` startup on pure static workspaces without a valid dev script or Vite setup
  if (isPreviewServer) {
    const isImplicitViteCmd = /^(?:(?:npx|pnpx|bunx)\s+)?vite(?:\s|$)/i.test(trimmed);
    const isImplicitDevScript =
      /^(?:npm\s+run\s+dev|pnpm\s+(?:run\s+)?dev|yarn\s+(?:run\s+)?dev|bun\s+(?:run\s+)?dev)(?:\s|$)/i.test(
        trimmed,
      );
    if (isImplicitViteCmd || isImplicitDevScript) {
      const pkgPath = path.join(absoluteCwd, "package.json");
      let validDevConfig = false;
      if (fs.existsSync(pkgPath)) {
        try {
          const parsedPkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
            scripts?: Record<string, string>;
            dependencies?: Record<string, string>;
            devDependencies?: Record<string, string>;
          };
          if (isImplicitDevScript) {
            validDevConfig = Boolean(parsedPkg?.scripts?.dev?.trim());
          } else {
            const deps = { ...(parsedPkg?.dependencies ?? {}), ...(parsedPkg?.devDependencies ?? {}) };
            const hasViteCfg =
              fs.existsSync(path.join(absoluteCwd, "vite.config.ts")) ||
              fs.existsSync(path.join(absoluteCwd, "vite.config.js")) ||
              fs.existsSync(path.join(absoluteCwd, "vite.config.mjs"));
            validDevConfig = Boolean("vite" in deps || hasViteCfg || (parsedPkg?.scripts?.dev && /\bvite\b/i.test(parsedPkg.scripts.dev)));
          }
        } catch {
          validDevConfig = false;
        }
      }
      if (!validDevConfig) {
        throw new Error(
          `Cannot start preview dev server '${trimmed}' in '${workspaceSubdir || "."}': no valid package.json dev script or Vite configuration exists. Static HTML/JS/CSS workspaces are served directly without a dev server.`,
        );
      }
    }
  }

  await ensureProjectDatabase(workspace.ownerId, workspace.projectId);

  const executedCommand = prepareDevServerProcessCommand(trimmed, absoluteCwd);
  let port = await pickFreePort();
  if (await probeTcpPort("127.0.0.1", port, 80)) {
    // Retry once immediately in case OS handed out an ephemeral port mid-race
    port = await pickFreePort();
  }
  const portBusyBeforeStart = await probeTcpPort("127.0.0.1", port, 80);
  if (portBusyBeforeStart) {
    throw new Error(
      `Allocated port ${port} is already in use on 127.0.0.1. Retry start_process to obtain a fresh dynamic port.`,
    );
  }

  const env = buildJailedProjectEnv(workspace.ownerId, workspace.projectId, {
    PORT: String(port),
    HOST: "127.0.0.1",
  });

  const scratchTmpDir = getProjectScratchTmpDir(workspace.ownerId, workspace.projectId);
  fs.mkdirSync(scratchTmpDir, { recursive: true, mode: 0o700 });

  let jail: SpawnOsJailHandle;
  try {
    jail = await spawnInOsJail({
      workspacePath: root,
      workspaceSubdir,
      command: executedCommand,
      env,
      persistentTmpDir: scratchTmpDir,
      preferBash: true,
      extraMounts: [
        {
          hostPath: getProjectDatabaseDir(workspace.ownerId, workspace.projectId),
          jailPath: getJailedProjectDatabaseDir(workspace.ownerId, workspace.projectId),
          readOnly: false,
        },
      ],
      allowNetwork: true,
      cpuLimitSeconds: 0,
      maxOpenFiles: 1024,
      maxFileSizeBytes: 256 * 1024 * 1024,
      maxProcesses: 256,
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
  const maxRestarts =
    typeof input.maxRestarts === "number" && Number.isFinite(input.maxRestarts)
      ? Math.max(0, Math.min(5, Math.floor(input.maxRestarts)))
      : DEFAULT_PREVIEW_MAX_RESTARTS;

  const processEntry: TerminalProcess = {
    name: trimmedName,
    projectId: workspace.projectId,
    ownerId: workspace.ownerId,
    key,
    child,
    port,
    cwd: jailedCwd,
    command: trimmed,
    executedCommand,
    isPreviewServer,
    ...(input.role ? { role: input.role } : {}),
    ...(input.framework ? { framework: input.framework } : {}),
    probePath: input.probePath || "/",
    state: "starting",
    healthStatus: "starting",
    httpHealthStatus: "unknown",
    httpStatusCode: null,
    lastHealthLatencyMs: null,
    wsStatus: "none",
    wsActiveConnections: 0,
    exitCode: null,
    signal: null,
    logs: [],
    startedAt: now,
    lastActivityAt: now,
    heartbeatAt: now,
    ...(typeof input.restartCount === "number" && input.restartCount > 0 ? { lastRestartAt: now } : {}),
    restartCount: input.restartCount ?? 0,
    maxRestarts,
    autoRestartOnCrash: input.autoRestartOnCrash ?? isPreviewServer,
    onOutput,
    liveStreamOptions,
    stopRequested: false,
    sandboxed: true,
    jailCleanup: jail.cleanup,
  };
  logProcess(processEntry, `started '${trimmedName}' in OS jail on port ${port} (pid ${child.pid})`);
  runningProcesses.set(key, processEntry);
  recordProcessHistory(processEntry);
  emitProcessUpdate({
    type: "started",
    ownerId: workspace.ownerId,
    projectId: workspace.projectId,
    name: trimmedName,
    port,
    state: processEntry.state,
    healthStatus: processEntry.healthStatus,
    restartCount: processEntry.restartCount,
    ...(processEntry.lastRestartAt ? { lastRestartAt: processEntry.lastRestartAt } : {}),
  });
  void auditTerminal(userId, workspace.projectId, "start_process", "allowed", {
    name: trimmedName,
    command: trimmed,
    executedCommand,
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

  const dotenvSecrets = getWorkspaceDotenvSecrets(root);
  const getProcessSecrets = () => [
    ...getProjectSecretValues(workspace.ownerId, workspace.projectId),
    ...dotenvSecrets,
  ];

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

  let settledExit = false;
  const onExit = (code: number | null, closeSignal: NodeJS.Signals | null) => {
    if (settledExit) return;
    settledExit = true;
    void jail.cleanup();
    processEntry.exitCode = code ?? null;
    processEntry.signal = closeSignal ?? null;

    const cleanExit = processEntry.stopRequested || code === 0;
    const crashed = !processEntry.stopRequested && (code !== 0 || closeSignal !== null);
    if (!processEntry.failureReason && crashed) {
      const diagnosed = diagnoseProcessFailureLogs(processEntry.logs);
      if (diagnosed) {
        processEntry.failureReason = diagnosed;
      } else {
        processEntry.failureReason = `Unexpected termination (exit code ${code ?? "null"}${closeSignal ? `, signal ${closeSignal}` : ""})`;
      }
    }
    processEntry.state = cleanExit ? "stopped" : "crashed";
    processEntry.healthStatus = "dead";
    processEntry.httpHealthStatus = "unreachable";
    logProcess(
      processEntry,
      `exited with code ${code ?? "unknown"}${closeSignal ? ` (signal ${closeSignal})` : ""}`,
    );
    if (runningProcesses.get(key) === processEntry) {
      runningProcesses.delete(key);
    }
    recordProcessHistory(processEntry);
    emitProcessUpdate({
      type: "stopped",
      ownerId: workspace.ownerId,
      projectId: workspace.projectId,
      name: trimmedName,
      code,
      state: processEntry.state,
      healthStatus: processEntry.healthStatus,
      ...(processEntry.failureReason ? { failureReason: processEntry.failureReason } : {}),
      restartCount: processEntry.restartCount,
      ...(processEntry.lastRestartAt ? { lastRestartAt: processEntry.lastRestartAt } : {}),
    });

    if (crashed && processEntry.lastHealthyAt) {
      schedulePreviewAutoRestart(processEntry, processEntry.failureReason || "Process crashed");
    }
  };
  child.once("close", onExit);
  child.once("error", (err: Error) => {
    void jail.cleanup();
    processEntry.exitCode = 1;
    processEntry.state = "failed";
    processEntry.healthStatus = "dead";
    processEntry.httpHealthStatus = "unreachable";
    processEntry.failureReason = `spawn error: ${err.message}`;
    logProcess(processEntry, `spawn error: ${err.message}`);
    if (runningProcesses.get(key) === processEntry) {
      runningProcesses.delete(key);
    }
    recordProcessHistory(processEntry);
    emitProcessUpdate({
      type: "stopped",
      ownerId: workspace.ownerId,
      projectId: workspace.projectId,
      name: trimmedName,
      code: 1,
      state: "failed",
      healthStatus: "dead",
      failureReason: processEntry.failureReason,
      restartCount: processEntry.restartCount,
    });
  });

  // Verify process startup, TCP listening, AND actual HTTP endpoint readiness before reporting preview ready
  const shouldWaitForTcp = input.waitForListening ?? isLikelyServerCommand(trimmed, executedCommand);
  const defaultReadinessMs = isHeavyCompilerServerCommand(trimmed, executedCommand) ? 25_000 : 8_000;
  const readinessTimeoutMs =
    typeof input.readinessTimeoutMs === "number" && Number.isFinite(input.readinessTimeoutMs)
      ? Math.max(150, Math.min(30_000, Math.floor(input.readinessTimeoutMs)))
      : shouldWaitForTcp
        ? defaultReadinessMs
        : 120;
  const probeDeadline = Date.now() + readinessTimeoutMs;
  let tcpReadyAt = 0;
  let detectedMismatchGraceStart = 0;
  let lastHttpProbe: HttpHealthProbeResult | null = null;
  let sawTcpOpen = false;
  let abortedDuringStartup = false;
  const onAbortStartup = () => {
    abortedDuringStartup = true;
  };
  input.signal?.addEventListener("abort", onAbortStartup, { once: true });

  try {
    while (Date.now() < probeDeadline) {
      if (abortedDuringStartup || input.signal?.aborted) {
        processEntry.stopRequested = true;
        processEntry.state = "stopped";
        processEntry.healthStatus = "dead";
        killProcessTree(processEntry.child);
        runningProcesses.delete(key);
        void jail.cleanup();
        recordProcessHistory(processEntry);
        throw new DOMException(`Process '${trimmedName}' startup aborted.`, "AbortError");
      }
      if (processEntry.stopRequested || processEntry.child.exitCode !== null || processEntry.child.signalCode !== null) {
        // Exited before probe completed
        const exitLogs = processEntry.logs.slice(-8).join(" | ");
        if (processEntry.stopRequested) break;
        const diagnosed = diagnoseProcessFailureLogs(processEntry.logs);
        const isPortConflict = diagnosed?.startsWith("PORT_CONFLICT:");
        const retryCount = input.retryAttempt ?? 0;
        if (isPortConflict && retryCount < 2) {
          logProcess(processEntry, `Port ${port} conflict during startup — automatically allocating a fresh dynamic port (retry ${retryCount + 1}/2).`);
          if (runningProcesses.get(key) === processEntry) {
            runningProcesses.delete(key);
          }
          return startProcessWithPort({
            ...input,
            retryAttempt: retryCount + 1,
          });
        }
        const errDetail = diagnosed || processEntry.failureReason || `exited early with code ${processEntry.exitCode ?? processEntry.child.exitCode ?? 1}`;
        processEntry.failureReason = errDetail;
        recordProcessHistory(processEntry);
        throw new Error(
          `Process '${trimmedName}' failed to start on allocated port ${port}: ${errDetail}.${exitLogs ? ` Logs: ${exitLogs}` : ""}`,
        );
      }

      const tcpUp = await probeTcpPort("127.0.0.1", port, 150);
      if (tcpUp) {
        sawTcpOpen = true;
        if (!tcpReadyAt) tcpReadyAt = Date.now();
        const httpProbe = await probeHttpEndpoint("127.0.0.1", port, processEntry.probePath || "/", 1_500);
        lastHttpProbe = httpProbe;
        processEntry.lastHttpCheckAt = Date.now();
        processEntry.httpStatusCode = httpProbe.statusCode;
        processEntry.lastHealthLatencyMs = httpProbe.latencyMs;

        // Require confirmed HTTP < 500 before marking a server healthy.
        // If HTTP keeps failing past a short settle window and waitForListening isn't strict, break as listening+unhealthy without lying "healthy".
        if (httpProbe.ok) {
          processEntry.state = "listening";
          processEntry.healthStatus = "healthy";
          processEntry.httpHealthStatus = "healthy";
          processEntry.lastHealthyAt = Date.now();
          recordProcessHistory(processEntry);
          emitProcessUpdate({
            type: "started",
            ownerId: workspace.ownerId,
            projectId: workspace.projectId,
            name: trimmedName,
            port,
            state: "listening",
            healthStatus: "healthy",
            restartCount: processEntry.restartCount,
            ...(processEntry.lastRestartAt ? { lastRestartAt: processEntry.lastRestartAt } : {}),
          });
          break;
        }
        if (input.waitForListening !== true && Date.now() - tcpReadyAt >= 1_500) {
          processEntry.state = "listening";
          processEntry.healthStatus = "unhealthy";
          processEntry.httpHealthStatus =
            httpProbe.statusCode !== null ? "degraded" : "unreachable";
          recordProcessHistory(processEntry);
          emitProcessUpdate({
            type: "started",
            ownerId: workspace.ownerId,
            projectId: workspace.projectId,
            name: trimmedName,
            port,
            state: "listening",
            healthStatus: "unhealthy",
            restartCount: processEntry.restartCount,
            ...(processEntry.lastRestartAt ? { lastRestartAt: processEntry.lastRestartAt } : {}),
          });
          break;
        }
      }

      const mismatchPort = detectListeningPortMismatch(processEntry.logs, port);
      if (mismatchPort !== null) {
        if (!detectedMismatchGraceStart) {
          detectedMismatchGraceStart = Date.now();
        } else if (Date.now() - detectedMismatchGraceStart >= 250) {
          processEntry.failureReason = "PORT_MISMATCH";
          processEntry.state = "failed";
          processEntry.healthStatus = "dead";
          processEntry.httpHealthStatus = "unreachable";
          processEntry.stopRequested = true;
          killProcessTree(processEntry.child);
          runningProcesses.delete(key);
          recordProcessHistory(processEntry);
          emitProcessUpdate({
            type: "stopped",
            ownerId: workspace.ownerId,
            projectId: workspace.projectId,
            name: trimmedName,
            code: 1,
            state: "failed",
            healthStatus: "dead",
            failureReason: `PORT_MISMATCH (expected ${port}, bound ${mismatchPort})`,
            restartCount: processEntry.restartCount,
          });
          throw new Error(
            `Port mismatch for '${trimmedName}': runtime allocated dynamic PORT=${port} (host 127.0.0.1), but process bound port ${mismatchPort}. Configure the server to listen on Number(process.env.PORT) and 127.0.0.1.`,
          );
        }
      }

      await new Promise((r) => setTimeout(r, 60));
    }
  } finally {
    input.signal?.removeEventListener("abort", onAbortStartup);
  }

  if (shouldWaitForTcp && processEntry.state !== "listening" && isEntryAlive(processEntry)) {
    const mismatchPort = detectListeningPortMismatch(processEntry.logs, port);
    if (mismatchPort !== null) {
      processEntry.failureReason = "PORT_MISMATCH";
      processEntry.state = "failed";
      processEntry.healthStatus = "dead";
      processEntry.stopRequested = true;
      killProcessTree(processEntry.child);
      runningProcesses.delete(key);
      recordProcessHistory(processEntry);
      throw new Error(
        `Port mismatch for '${trimmedName}': expected 127.0.0.1:${port}, detected port ${mismatchPort}.`,
      );
    }
    if (input.waitForListening === true) {
      processEntry.failureReason = sawTcpOpen
        ? `HTTP readiness check failed on 127.0.0.1:${port} (status: ${lastHttpProbe?.statusCode ?? "unreachable"})`
        : `Did not listen on 127.0.0.1:${port} within ${readinessTimeoutMs}ms`;
      processEntry.healthStatus = "unhealthy";
      processEntry.httpHealthStatus = lastHttpProbe?.statusCode !== null ? "degraded" : "unreachable";
      processEntry.stopRequested = true;
      killProcessTree(processEntry.child);
      runningProcesses.delete(key);
      recordProcessHistory(processEntry);
      throw new Error(
        `Process '${trimmedName}' failed HTTP readiness on 127.0.0.1:${port} within ${readinessTimeoutMs}ms (${processEntry.failureReason}). Logs: ${processEntry.logs.slice(-6).join(" | ")}`,
      );
    }
  }

  // If a slow-starting server is still compiling/booting when initial wait completes,
  // continue lightweight background readiness polling so state transitions to listening once HTTP-ready.
  if (shouldWaitForTcp && processEntry.state === "starting" && isEntryAlive(processEntry)) {
    let checksRemaining = 40;
    const bgTimer = setInterval(() => {
      checksRemaining -= 1;
      if (checksRemaining <= 0 || !isEntryAlive(processEntry) || processEntry.state !== "starting") {
        clearInterval(bgTimer);
        return;
      }
      void probeTcpPort("127.0.0.1", port, 120).then(async (up) => {
        if (!up || !isEntryAlive(processEntry) || processEntry.state !== "starting") return;
        const httpProbe = await probeHttpEndpoint("127.0.0.1", port, processEntry.probePath || "/", 1_200);
        if (!isEntryAlive(processEntry) || processEntry.state !== "starting") return;
        clearInterval(bgTimer);
        processEntry.state = "listening";
        processEntry.healthStatus = httpProbe.ok ? "healthy" : "unhealthy";
        processEntry.httpHealthStatus = httpProbe.ok
          ? "healthy"
          : httpProbe.statusCode !== null
            ? "degraded"
            : "unreachable";
        processEntry.httpStatusCode = httpProbe.statusCode;
        processEntry.lastHealthLatencyMs = httpProbe.latencyMs;
        processEntry.lastHttpCheckAt = Date.now();
        if (httpProbe.ok) {
          processEntry.lastHealthyAt = processEntry.lastHttpCheckAt;
        }
        recordProcessHistory(processEntry);
        emitProcessUpdate({
          type: "started",
          ownerId: workspace.ownerId,
          projectId: workspace.projectId,
          name: trimmedName,
          port,
          state: "listening",
          healthStatus: processEntry.healthStatus,
          restartCount: processEntry.restartCount,
          ...(processEntry.lastRestartAt ? { lastRestartAt: processEntry.lastRestartAt } : {}),
        });
      });
    }, 300);
    bgTimer.unref();
  }

  if (!shouldWaitForTcp && !isPreviewServer && processEntry.state === "starting" && isEntryAlive(processEntry)) {
    processEntry.state = "running";
    processEntry.healthStatus = "healthy";
    processEntry.lastHealthyAt = Date.now();
    recordProcessHistory(processEntry);
    emitProcessUpdate({
      type: "started",
      ownerId: workspace.ownerId,
      projectId: workspace.projectId,
      name: trimmedName,
      port,
      state: "running",
      healthStatus: "healthy",
      restartCount: processEntry.restartCount,
      ...(processEntry.lastRestartAt ? { lastRestartAt: processEntry.lastRestartAt } : {}),
    });
  }

  return {
    name: trimmedName,
    projectId: workspace.projectId,
    port,
    pid: child.pid ?? -1,
    startedAt: processEntry.startedAt,
    ...(processEntry.role ? { role: processEntry.role } : {}),
    ...(processEntry.framework ? { framework: processEntry.framework } : {}),
    state: processEntry.state,
    processId: processEntry.key,
    processStatus: processEntry.state,
    healthStatus: processEntry.healthStatus,
    ...(processEntry.httpHealthStatus ? { httpHealthStatus: processEntry.httpHealthStatus } : {}),
    ...(processEntry.httpStatusCode !== undefined ? { httpStatusCode: processEntry.httpStatusCode } : {}),
    ...(processEntry.lastHealthLatencyMs !== undefined ? { lastHealthLatencyMs: processEntry.lastHealthLatencyMs } : {}),
    restartCount: processEntry.restartCount,
    executedCommand,
    activeProcessCount: listProjectProcessEntries(workspace.projectId, workspace.ownerId).length,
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
  state?: TerminalProcessState;
  healthStatus?: TerminalProcessHealthStatus;
  exitCode?: number | null;
  failureReason?: string;
  logs: string[];
} | undefined {
  const effectiveOwnerId = input.ownerId ?? input.userId;
  const tail = input.tail && Number.isFinite(input.tail) && input.tail > 0 ? input.tail : 50;
  const entry =
    runningProcesses.get(processSlotKey(effectiveOwnerId, input.projectId, input.name)) ??
    findProcessEntry(input.projectId, effectiveOwnerId, input.name);
  if (!entry) {
    const hist = getLastProcessHistoryForProject(input.projectId, effectiveOwnerId);
    if (!hist || hist.name !== input.name) return undefined;
    return {
      name: hist.name,
      projectId: hist.projectId,
      port: hist.port,
      running: false,
      state: hist.state,
      healthStatus: "dead",
      exitCode: hist.exitCode,
      ...(hist.failureReason ? { failureReason: hist.failureReason } : {}),
      logs: hist.logs.slice(-tail).map((line) => redactSecrets(line)),
    };
  }
  entry.lastActivityAt = Date.now();
  const logs = entry.logs.slice(-tail).map((line) => redactSecrets(line));
  return {
    name: entry.name,
    projectId: entry.projectId,
    port: entry.port,
    running: isEntryAlive(entry),
    state: entry.state,
    healthStatus: entry.healthStatus,
    exitCode: entry.exitCode,
    ...(entry.failureReason ? { failureReason: entry.failureReason } : {}),
    logs,
  };
}

export interface StopProcessInput {
  userId: string;
  ownerId?: string;
  projectId: string;
  name: string;
  graceMs?: number;
}

export function stopProcess(input: StopProcessInput): {
  stopped: boolean;
  name: string;
  gracefulGraceMs?: number;
} {
  const effectiveOwnerId = input.ownerId ?? input.userId;
  const exactKey = processSlotKey(effectiveOwnerId, input.projectId, input.name);
  const timer = pendingRestartTimers.get(exactKey);
  if (timer) {
    clearTimeout(timer);
    pendingRestartTimers.delete(exactKey);
  }
  const entry =
    runningProcesses.get(exactKey) ??
    findProcessEntry(input.projectId, effectiveOwnerId, input.name);
  if (!entry) {
    return { stopped: false, name: input.name };
  }
  const graceMs =
    typeof input.graceMs === "number" && Number.isFinite(input.graceMs)
      ? Math.max(100, Math.min(5_000, Math.floor(input.graceMs)))
      : 500;
  entry.stopRequested = true;
  entry.stoppedByUser = true;
  entry.state = "stopped";
  entry.healthStatus = "dead";
  entry.heartbeatAt = Date.now();
  killProcessTree(entry.child, graceMs);
  runningProcesses.delete(entry.key);
  logProcess(entry, `stopped by user '${input.userId}'`);
  recordProcessHistory(entry);
  emitProcessUpdate({
    type: "stopped",
    ownerId: entry.ownerId,
    projectId: entry.projectId,
    name: entry.name,
    code: entry.exitCode,
    state: "stopped",
    healthStatus: "dead",
    restartCount: entry.restartCount,
  });
  void auditTerminal(input.userId, entry.projectId, "stop_process", "completed", {
    name: entry.name,
    port: entry.port,
    graceMs,
  });
  return { stopped: true, name: entry.name, gracefulGraceMs: graceMs };
}

export function stopProcessesForProject(projectId: string, ownerId?: string): void {
  for (const [timerKey, timer] of Array.from(pendingRestartTimers.entries())) {
    if (timerKey.includes(`::${projectId}::`) && (!ownerId || timerKey.startsWith(`${ownerId}::`))) {
      clearTimeout(timer);
      pendingRestartTimers.delete(timerKey);
    }
  }
  const entries = Array.from(runningProcesses.values()).filter(
    (e) => e.projectId === projectId && (!ownerId || e.ownerId === ownerId),
  );

  for (const entry of entries) {
    entry.stopRequested = true;
    entry.state = "stopped";
    entry.healthStatus = "dead";
    killProcessTree(entry.child);
    runningProcesses.delete(entry.key);
    logProcess(entry, "stopped (project cleanup)");
    recordProcessHistory(entry);
    emitProcessUpdate({
      type: "stopped",
      ownerId: entry.ownerId,
      projectId: entry.projectId,
      name: entry.name,
      state: "stopped",
      healthStatus: "dead",
    });
    void auditTerminal(entry.ownerId, entry.projectId, "stop_process", "completed", {
      name: entry.name,
      reason: "project_cleanup",
    });
  }
  closeProjectDatabasesByProjectId(projectId, ownerId);
  if (ownerId) {
    cleanupProjectShellState(ownerId, projectId);
  }
}

export function cleanupOrphanedPreviewProcesses(options?: {
  ownerId?: string;
  projectId?: string;
  includeLivePreviewOnly?: boolean;
}): number {
  let cleaned = 0;
  for (const [key, entry] of Array.from(runningProcesses.entries())) {
    if (options?.ownerId && entry.ownerId !== options.ownerId) continue;
    if (options?.projectId && entry.projectId !== options.projectId) continue;
    const dead = !isEntryAlive(entry);
    if (dead || (options?.includeLivePreviewOnly && entry.isPreviewServer)) {
      entry.stopRequested = true;
      entry.state = dead ? entry.state : "stopped";
      entry.healthStatus = "dead";
      if (!dead) {
        killProcessTree(entry.child);
      }
      const timer = pendingRestartTimers.get(key);
      if (timer) {
        clearTimeout(timer);
        pendingRestartTimers.delete(key);
      }
      runningProcesses.delete(key);
      recordProcessHistory(entry);
      cleaned += 1;
    }
  }
  return cleaned;
}

export function stopAllRunningProcesses(): void {
  for (const timer of pendingRestartTimers.values()) {
    clearTimeout(timer);
  }
  pendingRestartTimers.clear();
  for (const [key, entry] of Array.from(runningProcesses.entries())) {
    entry.stopRequested = true;
    entry.state = "stopped";
    entry.healthStatus = "dead";
    killProcessTree(entry.child);
    runningProcesses.delete(key);
    logProcess(entry, "stopped (server shutdown)");
    recordProcessHistory(entry);
    emitProcessUpdate({
      type: "stopped",
      ownerId: entry.ownerId,
      projectId: entry.projectId,
      name: entry.name,
      state: "stopped",
      healthStatus: "dead",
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
      const timer = pendingRestartTimers.get(key);
      if (timer) {
        clearTimeout(timer);
        pendingRestartTimers.delete(key);
      }
      entry.stopRequested = true;
      entry.state = "stopped";
      entry.healthStatus = "dead";
      killProcessTree(entry.child);
      runningProcesses.delete(key);
      const mins = Math.max(1, Math.round(ttlMs / 60_000));
      logProcess(entry, `stopped (idle timeout ${mins} min)`);
      recordProcessHistory(entry);
      emitProcessUpdate({
        type: "stopped",
        ownerId: entry.ownerId,
        projectId: entry.projectId,
        name: entry.name,
        code: null,
        state: "stopped",
        healthStatus: "dead",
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
  const now = Date.now();
  for (const [key, entry] of Array.from(runningProcesses.entries())) {
    if (!isEntryAlive(entry)) {
      recordProcessHistory(entry);
      runningProcesses.delete(key);
      continue;
    }
    entry.heartbeatAt = now;
    syncProcessToPersistedRegistry(entry, false);
  }
  reapIdleProcesses({ nowMs: now });
}, 30_000);
idleReaperInterval.unref();

reconcilePersistedProcessRegistry();

export function listRunningProcesses(): Array<{
  name: string;
  projectId: string;
  ownerId: string;
  port: number;
  pid: number;
  state: TerminalProcessState;
  healthStatus: TerminalProcessHealthStatus;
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
    state: TerminalProcessState;
    healthStatus: TerminalProcessHealthStatus;
    startedAt: number;
    idleMs: number;
  }> = [];
  for (const [key, entry] of runningProcesses.entries()) {
    if (!isEntryAlive(entry)) {
      recordProcessHistory(entry);
      runningProcesses.delete(key);
      continue;
    }
    out.push({
      name: entry.name,
      projectId: entry.projectId,
      ownerId: entry.ownerId,
      port: entry.port,
      pid: entry.child.pid ?? -1,
      state: entry.state,
      healthStatus: entry.healthStatus,
      startedAt: entry.startedAt,
      idleMs: now - entry.lastActivityAt,
    });
  }
  return out;
}

export const EREN_TERMINAL_ENABLED = isShellTerminalMode();


