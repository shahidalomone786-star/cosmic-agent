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
  const clippedLine = line.length > 4_000 ? `${line.slice(0, 4_000)}... [line truncated]` : line;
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
  onOutput?: (chunk: TerminalOutputChunk) => void;
  liveStreamOptions?: LiveStreamLimiterOptions;
}

export interface RunCommandResult {
  ok: boolean;
  exitCode: number;
  durationMs: number;
  timedOut: boolean;
  truncated: boolean;
  liveStreamTruncated?: boolean;
  stdout: string;
  stderr: string;
  output: string;
  command: string;
  cwd: string;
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

  const liveLimiter = onOutput
    ? createLiveStreamLimiter(onOutput, liveStreamOptions)
    : undefined;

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
      const redacted = redactIndependentAgentText(chunk.toString("utf8"));
      stdout = appendStream(stdout, redacted);
      liveLimiter?.push("stdout", redacted);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.byteLength;
      const redacted = redactIndependentAgentText(chunk.toString("utf8"));
      stderr = appendStream(stderr, redacted);
      liveLimiter?.push("stderr", redacted);
    });

    child.once("error", (err: Error) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      const durationMs = Date.now() - startedAt;
      const safeErr = redactIndependentAgentText(err.message);
      liveLimiter?.push("stderr", safeErr);
      const result: RunCommandResult = {
        ok: false,
        exitCode: 1,
        durationMs,
        timedOut: false,
        truncated: false,
        liveStreamTruncated: liveLimiter?.wasTruncated() ?? false,
        stdout: "",
        stderr: safeErr,
        output: safeErr,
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
        liveStreamTruncated: liveLimiter?.wasTruncated() ?? false,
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

  const now = Date.now();
  const processEntry: TerminalProcess = {
    name: trimmedName,
    projectId: workspace.projectId,
    ownerId: workspace.ownerId,
    key,
    child,
    port,
    cwd: absoluteCwd,
    logs: [],
    startedAt: now,
    lastActivityAt: now,
    stopRequested: false,
  };
  logProcess(processEntry, `started '${trimmedName}' on port ${port} (pid ${child.pid})`);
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
    cwd: absoluteCwd,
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

  const appendOutputChunk = (streamLabel: "stdout" | "stderr", chunk: Buffer) => {
    const text = redactIndependentAgentText(chunk.toString("utf8"));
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
  child.stdout?.on("data", (chunk: Buffer) => appendOutputChunk("stdout", chunk));
  child.stderr?.on("data", (chunk: Buffer) => appendOutputChunk("stderr", chunk));

  const onExit = (code: number | null) => {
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
  const logs = entry.logs.slice(-tail);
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

