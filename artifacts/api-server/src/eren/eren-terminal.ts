import { spawn, type ChildProcess } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createServer, type AddressInfo } from "node:http";
import { recordGovernanceAudit } from "../ruflo/phase13-governance";
import {
  resolveWorkspaceAccess,
  canWriteWorkspace,
} from "../ruflo/phase13-governance";
import {
  assertWorkspacePath,
  ensureWorkspace,
  workspacePath,
  safeWorkspaceRelative,
} from "../workspace/local-workspace";
import { redactIndependentAgentText, redactIndependentAgentValue } from "../independent-agent/security";
import { logger } from "../lib/logger";

export type ErenTerminalMode = "checks" | "shell";

export function getTerminalMode(): ErenTerminalMode {
  const raw = process.env.EREN_TERMINAL_MODE?.trim().toLowerCase();
  return raw === "shell" ? "shell" : "checks";
}

export function isShellTerminalMode(): boolean {
  return getTerminalMode() === "shell";
}

export const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;
export const MAX_COMMAND_OUTPUT_BYTES = 20_000;
export const PROCESS_IDLE_MS = 15 * 60 * 1000;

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

let shellHomeDir: string | null = null;

export function buildShellEnv(): NodeJS.ProcessEnv {
  const cleanEnv: NodeJS.ProcessEnv = {
    CI: "1",
    NODE_ENV: "development",
    PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
    LANG: process.env.LANG || "C.UTF-8",
  };
  if (!shellHomeDir) {
    shellHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), "eren-shell-home-"));
  }
  cleanEnv.HOME = shellHomeDir;
  return cleanEnv;
}

export function cleanupShellHome(): void {
  if (shellHomeDir) {
    try {
      fs.rm(shellHomeDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    shellHomeDir = null;
  }
}

function capCommandOutput(text: string): { output: string; truncated: boolean } {
  const byteLength = Buffer.byteLength(text, "utf8");
  if (byteLength <= MAX_COMMAND_OUTPUT_BYTES) {
    return { output: text, truncated: false };
  }
  const half = Math.floor(MAX_COMMAND_OUTPUT_BYTES / 2);
  const head = text.slice(0, half);
  const tail = text.slice(byteLength > 0 ? -half : 0);
  return {
    output:
      `${head}\n\n[... output truncated: ${byteLength} bytes total, showing head + tail capped at about ${MAX_COMMAND_OUTPUT_BYTES} bytes ...]\n\n` +
      tail,
    truncated: true,
  };
}

export interface TerminalProcess {
  name: string;
  projectId: string;
  ownerId: string;
  child: ChildProcess;
  port: number;
  cwd: string;
  logs: string[];
  startedAt: number;
  lastActivityAt: number;
  stopRequested: boolean;
}

const runningProcesses = new Map<string, TerminalProcess>();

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

function logProcess(process: TerminalProcess, line: string): void {
  const entry = `[${new Date().toISOString()}] ${line}`;
  process.logs.push(entry);
  if (process.logs.length > 1000) {
    process.logs.splice(0, process.logs.length - 1000);
  }
  process.lastActivityAt = Date.now();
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
  setTimeout(() => {
    try {
      if (!child.killed) {
        if (child.pid && process.platform !== "win32") {
          process.kill(-child.pid, "SIGKILL");
        } else {
          child.kill("SIGKILL");
        }
      }
    } catch {
      // ignore
    }
  }, 2_000);
}

async function auditTerminal(
  ownerId: string,
  projectId: string,
  action: string,
  status: "allowed" | "denied" | "completed" | "failed",
  metadata: Record<string, unknown>,
): Promise<void> {
  const workspace = await resolveWorkspaceAccess(ownerId, projectId);
  await recordGovernanceAudit({
    userId: ownerId,
    workspaceId: workspace?.workspaceId,
    action: `eren_terminal:${action}`,
    resourceType: "eren_terminal",
    resourceId: projectId,
    status,
    metadata: sanitizeAuditMetadata(metadata),
  }).catch((err) => {
    logger.warn({ err, projectId, action }, "terminal audit write failed");
  });
}

function sanitizeAuditMetadata(
  metadata: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(metadata)) {
    out[
      redactIndependentAgentText(String(key)).slice(0, 128)
    ] = redactIndependentAgentValue(value);
  }
  return out;
}
export interface RunCommandInput {
  userId: string;
  projectId: string;
  command: string;
  cwd?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface RunCommandResult {
  ok: boolean;
  exitCode: number;
  durationMs: number;
  timedOut: boolean;
  truncated: boolean;
  stdout: string;
  stderr: string;
  output: string;
  command: string;
  cwd: string;
}

export async function runCommand(input: RunCommandInput): Promise<RunCommandResult> {
  const { userId, projectId, command, timeoutMs, signal } = input;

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

  if (commandMatchesDenyList(trimmed)) {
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
  const relativeCwd = input.cwd && input.cwd.trim() ? input.cwd.trim() : ".";
  const safeCwd = safeWorkspaceRelative(relativeCwd);
  const absoluteCwd = await assertWorkspacePath(root, safeCwd, true);

  const startedAt = Date.now();
  let timedOut = false;
  let stdout = "";
  let stderr = "";
  let exitCode = 1;

  const env = buildShellEnv();

  return new Promise((resolve) => {
    const child = spawn("/bin/sh", ["-c", trimmed], {
      cwd: absoluteCwd,
      env,
      shell: false,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const killTree = () => killProcessTree(child);

    const timer =
      timeoutMs && Number.isFinite(timeoutMs) && timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            killTree();
          }, timeoutMs)
        : setTimeout(() => {
            timedOut = true;
            killTree();
          }, DEFAULT_COMMAND_TIMEOUT_MS);
    timer.unref();

    const onAbort = () => {
      killTree();
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += redactIndependentAgentText(chunk.toString("utf8"));
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += redactIndependentAgentText(chunk.toString("utf8"));
    });

    child.once("error", (err: Error) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      const durationMs = Date.now() - startedAt;
      const result: RunCommandResult = {
        ok: false,
        exitCode: 1,
        durationMs,
        timedOut: false,
        truncated: false,
        stdout: "",
        stderr: redactIndependentAgentText(err.message),
        output: redactIndependentAgentText(err.message),
        command: trimmed,
        cwd: absoluteCwd,
      };
      void auditTerminal(userId, projectId, "run_command", "failed", {
        command: trimmed,
        cwd: absoluteCwd,
        exitCode: 1,
        error: err.message,
        durationMs,
      });
      resolve(result);
    });

    child.once("close", (code: number | null) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      exitCode = code ?? 1;
      const durationMs = Date.now() - startedAt;
      const combined = `${stdout}\n${stderr}`;
      const capped = capCommandOutput(combined);
      const result: RunCommandResult = {
        ok: !timedOut && exitCode === 0,
        exitCode,
        durationMs,
        timedOut,
        truncated: capped.truncated,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
        output: capped.output,
        command: trimmed,
        cwd: absoluteCwd,
      };
      void auditTerminal(userId, projectId, "run_command", "completed", {
        command: trimmed,
        cwd: absoluteCwd,
        exitCode,
        durationMs,
        timedOut,
        truncated: capped.truncated,
        stdoutBytes: Buffer.byteLength(stdout, "utf8"),
        stderrBytes: Buffer.byteLength(stderr, "utf8"),
      });
      resolve(result);
    });
  });
}

export interface StartProcessInput {
  userId: string;
  projectId: string;
  name: string;
  command: string;
  cwd?: string;
}

export interface StartProcessResult {
  name: string;
  projectId: string;
  port: number;
  pid: number;
  startedAt: number;
}

export async function startProcessWithPort(
  input: StartProcessInput,
): Promise<StartProcessResult> {
  if (!isShellTerminalMode()) {
    throw new Error("Terminal shell mode is not enabled.");
  }
  const { userId, projectId, name, command, cwd } = input;
  const trimmed = (command || "").trim();
  if (!trimmed) throw new Error("command is required.");
  if (commandMatchesDenyList(trimmed)) {
    throw new Error("Command matches the terminal deny list.");
  }
  const workspace = await resolveWorkspaceAccess(userId, projectId);
  if (!workspace || !canWriteWorkspace(workspace.role)) {
    throw new Error("Workspace access denied for this project.");
  }
  if (runningProcesses.has(projectId)) {
    throw new Error(
      `A process is already running for project '${projectId}'. Stop it first (max 1 running process per project).`,
    );
  }

  const root = await ensureWorkspace(workspace.ownerId, workspace.projectId);
  const relativeCwd = cwd && cwd.trim() ? cwd.trim() : ".";
  const safeCwd = safeWorkspaceRelative(relativeCwd);
  const absoluteCwd = await assertWorkspacePath(root, safeCwd, true);

  const port = await pickFreePort();

  const env = buildShellEnv();
  env.PORT = String(port);

  const child = spawn("/bin/sh", ["-c", trimmed], {
    cwd: absoluteCwd,
    env,
    shell: false,
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  const processEntry: TerminalProcess = {
    name,
    projectId,
    ownerId: userId,
    child,
    port,
    cwd: absoluteCwd,
    logs: [],
    startedAt: Date.now(),
    lastActivityAt: Date.now(),
    stopRequested: false,
  };
  logProcess(processEntry, `started '${name}' on port ${port} (pid ${child.pid})`);
  runningProcesses.set(projectId, processEntry);

  const onExit = (code: number | null) => {
    logProcess(processEntry, `exited with code ${code ?? "unknown"}`);
    runningProcesses.delete(projectId);
  };
  child.once("close", onExit);
  child.once("error", (err: Error) => {
    logProcess(processEntry, `spawn error: ${err.message}`);
    runningProcesses.delete(projectId);
  });

  return {
    name,
    projectId,
    port,
    pid: child.pid ?? -1,
    startedAt: processEntry.startedAt,
  };
}

export interface ReadProcessLogsInput {
  userId: string;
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
  const entry = runningProcesses.get(input.projectId);
  if (!entry) return undefined;
  const tail = input.tail && Number.isFinite(input.tail) && input.tail > 0 ? input.tail : 50;
  const logs = entry.logs.slice(-tail);
  return {
    name: entry.name,
    projectId: entry.projectId,
    port: entry.port,
    running: !entry.child.killed && !entry.stopRequested,
    logs,
  };
}

export interface StopProcessInput {
  userId: string;
  projectId: string;
  name: string;
}

export function stopProcess(input: StopProcessInput): { stopped: boolean; name: string } {
  const entry = runningProcesses.get(input.projectId);
  if (!entry) {
    return { stopped: false, name: input.name };
  }
  entry.stopRequested = true;
  killProcessTree(entry.child);
  runningProcesses.delete(input.projectId);
  logProcess(entry, `stopped by user '${input.userId}'`);
  return { stopped: true, name: entry.name };
}

export function stopProcessesForProject(projectId: string): void {
  const entry = runningProcesses.get(projectId);
  if (!entry) return;
  entry.stopRequested = true;
  killProcessTree(entry.child);
  runningProcesses.delete(projectId);
  logProcess(entry, "stopped (session end)");
}

const idleReaperInterval = setInterval(() => {
  const now = Date.now();
  for (const [projectId, entry] of runningProcesses.entries()) {
    if (now - entry.lastActivityAt > PROCESS_IDLE_MS && !entry.stopRequested) {
      entry.stopRequested = true;
      killProcessTree(entry.child);
      runningProcesses.delete(projectId);
      logProcess(entry, "stopped (idle timeout 15 min)");
    }
  }
}, 60_000);
idleReaperInterval.unref();

export function listRunningProcesses(): Array<{
  name: string;
  projectId: string;
  port: number;
  pid: number;
  startedAt: number;
  idleMs: number;
}> {
  const now = Date.now();
  return Array.from(runningProcesses.values()).map((entry) => ({
    name: entry.name,
    projectId: entry.projectId,
    port: entry.port,
    pid: entry.child.pid ?? -1,
    startedAt: entry.startedAt,
    idleMs: now - entry.lastActivityAt,
  }));
}

export const EREN_TERMINAL_ENABLED = isShellTerminalMode();

