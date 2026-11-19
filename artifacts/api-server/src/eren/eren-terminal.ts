import { spawn, type ChildProcess } from "node:child_process";
import fsSync, { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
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
  let home = shellHomeDir;
  if (!home) {
    home = fsSync.mkdtempSync(path.join(os.tmpdir(), "eren-shell-home-"));
    shellHomeDir = home;
  }
  cleanEnv.HOME = home;
  return cleanEnv;
}

export function cleanupShellHome(): void {
  if (shellHomeDir) {
    try {
      fsSync.rmSync(shellHomeDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    shellHomeDir = null;
  }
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
}

const runningProcesses = new Map<string, TerminalProcess>();

function processKey(ownerId: string, projectId: string): string {
  return `${ownerId}::${projectId}`;
}

export type ProcessUpdateEvent =
  | { type: "started"; ownerId?: string; projectId: string; name: string; port: number }
  | { type: "log"; ownerId?: string; projectId: string; name: string; line: string }
  | { type: "stopped"; ownerId?: string; projectId: string; name: string; code?: number | null };

const processListeners = new Map<string, Set<(ev: ProcessUpdateEvent) => void>>();

function emitProcessUpdate(ev: ProcessUpdateEvent): void {
  const keys = ev.ownerId ? [processKey(ev.ownerId, ev.projectId), ev.projectId] : [ev.projectId];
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
  const key = ownerId ? processKey(ownerId, projectId) : projectId;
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

function findProcessEntry(projectId: string, ownerId?: string): TerminalProcess | undefined {
  if (ownerId) {
    return runningProcesses.get(processKey(ownerId, projectId));
  }
  for (const entry of runningProcesses.values()) {
    if (entry.projectId === projectId) return entry;
  }
  return undefined;
}

export function getRunningProcessForProject(
  projectId: string,
  ownerId?: string,
): {
  name: string;
  projectId: string;
  ownerId: string;
  port: number;
  running: boolean;
  logs: string[];
  startedAt: number;
} | undefined {
  const entry = findProcessEntry(projectId, ownerId);
  if (!entry) return undefined;
  const running = entry.child.exitCode === null && entry.child.signalCode === null && !entry.stopRequested;
  return {
    name: entry.name,
    projectId: entry.projectId,
    ownerId: entry.ownerId,
    port: entry.port,
    running,
    logs: [...entry.logs],
    startedAt: entry.startedAt,
  };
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

function logProcess(process: TerminalProcess, line: string): void {
  const entry = `[${new Date().toISOString()}] ${line}`;
  process.logs.push(entry);
  if (process.logs.length > 1000) {
    process.logs.splice(0, process.logs.length - 1000);
  }
  process.lastActivityAt = Date.now();
  emitProcessUpdate({
    type: "log",
    ownerId: process.ownerId,
    projectId: process.projectId,
    name: process.name,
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
  const absoluteCwd = await resolveWorkspaceCwd(root, input.cwd);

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

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.byteLength;
      stdout = appendStream(stdout, redactIndependentAgentText(chunk.toString("utf8")));
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.byteLength;
      stderr = appendStream(stderr, redactIndependentAgentText(chunk.toString("utf8")));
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
      exitCode = timedOut ? 124 : (code ?? 1);
      const durationMs = Date.now() - startedAt;
      const combined = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n");
      const capped = capCommandOutput(combined);
      const stdoutCapped = capCommandOutput(stdout.trim(), Math.floor(MAX_COMMAND_OUTPUT_BYTES / 2));
      const stderrCapped = capCommandOutput(stderr.trim(), Math.floor(MAX_COMMAND_OUTPUT_BYTES / 2));
      const result: RunCommandResult = {
        ok: !timedOut && !aborted && exitCode === 0,
        exitCode,
        durationMs,
        timedOut,
        truncated: streamTruncated || capped.truncated || stdoutCapped.truncated || stderrCapped.truncated,
        stdout: stdoutCapped.output,
        stderr: stderrCapped.output,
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
        aborted,
        truncated: result.truncated,
        stdoutBytes,
        stderrBytes,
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
  const key = processKey(workspace.ownerId, workspace.projectId);
  if (runningProcesses.has(key)) {
    throw new Error(
      `A process is already running for project '${projectId}'. Stop it first (max 1 running process per project).`,
    );
  }

  const root = await ensureWorkspace(workspace.ownerId, workspace.projectId);
  const absoluteCwd = await resolveWorkspaceCwd(root, cwd);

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
    projectId: workspace.projectId,
    ownerId: workspace.ownerId,
    key,
    child,
    port,
    cwd: absoluteCwd,
    logs: [],
    startedAt: Date.now(),
    lastActivityAt: Date.now(),
    stopRequested: false,
  };
  logProcess(processEntry, `started '${name}' on port ${port} (pid ${child.pid})`);
  runningProcesses.set(key, processEntry);
  emitProcessUpdate({ type: "started", ownerId: workspace.ownerId, projectId: workspace.projectId, name, port });
  void auditTerminal(userId, workspace.projectId, "start_process", "allowed", {
    name,
    command: trimmed,
    cwd: absoluteCwd,
    port,
    pid: child.pid ?? -1,
  });

  const appendOutputChunk = (streamLabel: "stdout" | "stderr", chunk: Buffer) => {
    const text = redactIndependentAgentText(chunk.toString("utf8"));
    for (const rawLine of text.split(/\r?\n/)) {
      const trimmedLine = rawLine.trimEnd();
      if (trimmedLine) {
        logProcess(processEntry, `[${streamLabel}] ${trimmedLine}`);
      }
    }
  };
  child.stdout?.on("data", (chunk: Buffer) => appendOutputChunk("stdout", chunk));
  child.stderr?.on("data", (chunk: Buffer) => appendOutputChunk("stderr", chunk));

  const onExit = (code: number | null) => {
    logProcess(processEntry, `exited with code ${code ?? "unknown"}`);
    if (runningProcesses.get(key) === processEntry) {
      runningProcesses.delete(key);
    }
    emitProcessUpdate({ type: "stopped", ownerId: workspace.ownerId, projectId: workspace.projectId, name, code });
  };
  child.once("close", onExit);
  child.once("error", (err: Error) => {
    logProcess(processEntry, `spawn error: ${err.message}`);
    if (runningProcesses.get(key) === processEntry) {
      runningProcesses.delete(key);
    }
    emitProcessUpdate({ type: "stopped", ownerId: workspace.ownerId, projectId: workspace.projectId, name, code: 1 });
  });

  return {
    name,
    projectId: workspace.projectId,
    port,
    pid: child.pid ?? -1,
    startedAt: processEntry.startedAt,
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
  const entry = runningProcesses.get(processKey(effectiveOwnerId, input.projectId));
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
  ownerId?: string;
  projectId: string;
  name: string;
}

export function stopProcess(input: StopProcessInput): { stopped: boolean; name: string } {
  const effectiveOwnerId = input.ownerId ?? input.userId;
  const key = processKey(effectiveOwnerId, input.projectId);
  const entry = runningProcesses.get(key);
  if (!entry) {
    return { stopped: false, name: input.name };
  }
  entry.stopRequested = true;
  killProcessTree(entry.child);
  runningProcesses.delete(key);
  logProcess(entry, `stopped by user '${input.userId}'`);
  emitProcessUpdate({ type: "stopped", ownerId: entry.ownerId, projectId: entry.projectId, name: entry.name });
  void auditTerminal(input.userId, entry.projectId, "stop_process", "completed", {
    name: entry.name,
    port: entry.port,
  });
  return { stopped: true, name: entry.name };
}

export function stopProcessesForProject(projectId: string, ownerId?: string): void {
  const entries = ownerId
    ? (() => {
        const single = runningProcesses.get(processKey(ownerId, projectId));
        return single ? [single] : [];
      })()
    : Array.from(runningProcesses.values()).filter((e) => e.projectId === projectId);

  for (const entry of entries) {
    entry.stopRequested = true;
    killProcessTree(entry.child);
    runningProcesses.delete(entry.key);
    logProcess(entry, "stopped (session end)");
    emitProcessUpdate({ type: "stopped", ownerId: entry.ownerId, projectId: entry.projectId, name: entry.name });
    void auditTerminal(entry.ownerId, entry.projectId, "stop_process", "completed", {
      name: entry.name,
      reason: "session_end",
    });
  }
}

const idleReaperInterval = setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of runningProcesses.entries()) {
    if (now - entry.lastActivityAt > PROCESS_IDLE_MS && !entry.stopRequested) {
      entry.stopRequested = true;
      killProcessTree(entry.child);
      runningProcesses.delete(key);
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

