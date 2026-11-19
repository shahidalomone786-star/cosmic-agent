import { createHash } from "node:crypto";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import type { AgentTool } from "@cline/agents";
import type { AgentToolContext } from "@cline/shared";
import {
  ensureWorkspace,
  listWorkspace,
  readWorkspaceFile,
  removeWorkspacePath,
  renameWorkspacePath,
  safeWorkspaceRelative,
  searchWorkspace,
  writeWorkspaceFile,
} from "../workspace/local-workspace";
import { resolvePnpmOrFallback } from "../workspace/runtime-bin";
import { redactIndependentAgentText } from "./security";
import type {
  IndependentAgentChangedFile,
  IndependentAgentEvent,
  IndependentAgentEventType,
  IndependentAgentFileBaseline,
  IndependentAgentSessionState,
} from "./types";

const MAX_TOOL_OUTPUT = 24_000;
const MAX_CHANGED_FILES = 32;
const MAX_BASELINE_BYTES = 1_000_000;
const MAX_COMMAND_OUTPUT = 24_000;
const MAX_COMMAND_MS = 30_000;
const MAX_TERMINAL_ARGUMENTS = 16;

type ToolContext = {
  session: IndependentAgentSessionState;
  assertWorkspaceAccess: (write: boolean) => Promise<void>;
  emit: (
    type: IndependentAgentEventType,
    message: string,
    data?: Partial<IndependentAgentEvent>,
  ) => void;
};

type TerminalInput = {
  executable: "pnpm" | "node" | "git" | "rg" | "ls" | "pwd";
  args: string[];
};

function record(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Tool input must be an object.");
  }
  return input as Record<string, unknown>;
}

function requiredString(value: unknown, label: string, max = 120): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new Error(`${label} must be a non-empty string of at most ${max} characters.`);
  }
  return value;
}

function fileContent(value: unknown): string {
  if (typeof value !== "string" || value.length > 500_000) {
    throw new Error("File content must be text smaller than 500 KB.");
  }
  return value;
}

function tool<T = unknown>(
  name: string,
  description: string,
  inputSchema: Record<string, unknown>,
  execute: (input: T, context: AgentToolContext) => Promise<unknown>,
  timeoutMs = 20_000,
): AgentTool<T, unknown> {
  return {
    name,
    description,
    inputSchema,
    timeoutMs,
    executionMode: "sequential",
    execute,
  };
}

function hashContent(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function limited(value: string, max = MAX_TOOL_OUTPUT): string {
  const safe = redactIndependentAgentText(value);
  return safe.length > max ? `${safe.slice(0, max)}\n[Output truncated.]` : safe;
}

function unifiedDiff(filePath: string, before: string | null, after: string | null): string {
  const oldText = before ?? "";
  const newText = after ?? "";
  if (oldText === newText) return "";
  const oldLines = oldText.split("\n");
  const newLines = newText.split("\n");
  const lines = [
    `--- ${before === null ? "/dev/null" : `a/${filePath}`}`,
    `+++ ${after === null ? "/dev/null" : `b/${filePath}`}`,
    `@@ -${before === null ? "0,0" : `1,${oldLines.length}`} +${after === null ? "0,0" : `1,${newLines.length}`} @@`,
    ...oldLines.map((line) => `-${line}`),
    ...newLines.map((line) => `+${line}`),
  ];
  return limited(lines.join("\n"), 12_000);
}

function storeBaseline(
  session: IndependentAgentSessionState,
  filePath: string,
  baseline: IndependentAgentFileBaseline,
): void {
  if (Object.hasOwn(session.fileBaselines, filePath)) return;
  if (Object.keys(session.fileBaselines).length >= MAX_CHANGED_FILES) {
    throw new Error("This task reached its changed-file limit.");
  }
  const currentSize = Object.values(session.fileBaselines)
    .reduce((total, item) => total + (item?.content.length ?? 0), 0);
  if (currentSize + (baseline?.content.length ?? 0) > MAX_BASELINE_BYTES) {
    throw new Error("The changed-file diff budget is full; finish or simplify the current edits first.");
  }
  session.fileBaselines[filePath] = baseline;
}

function upsertChangedFile(
  session: IndependentAgentSessionState,
  filePath: string,
  operation: IndependentAgentChangedFile["operation"],
  current: string | null,
): IndependentAgentChangedFile | undefined {
  const baseline = session.fileBaselines[filePath];
  if (baseline === undefined) throw new Error("The original file state was not recorded.");
  const afterHash = current === null ? null : hashContent(current);
  if ((baseline === null && current === null) || (baseline && baseline.hash === afterHash)) {
    session.changedFiles = session.changedFiles.filter((file) => file.path !== filePath);
    return undefined;
  }
  const diff = unifiedDiff(filePath, baseline?.content ?? null, current === null ? null : limited(current, MAX_BASELINE_BYTES));
  const changed: IndependentAgentChangedFile = {
    path: filePath,
    operation,
    diff,
    updatedAt: new Date().toISOString(),
  };
  session.changedFiles = [
    ...session.changedFiles.filter((file) => file.path !== filePath),
    changed,
  ];
  return changed;
}

async function emitFileChange(
  input: ToolContext,
  filePath: string,
  operation: IndependentAgentChangedFile["operation"],
  content: string | null,
): Promise<void> {
  const changedFile = upsertChangedFile(input.session, filePath, operation, content);
  input.emit("file_changed", changedFile ? `${operation} ${filePath}` : `Restored ${filePath} to its starting content.`, {
    filePath,
    ...(changedFile ? { diff: changedFile.diff, status: operation } : { status: "reverted" }),
  });
}

function safePath(value: unknown): string {
  return safeWorkspaceRelative(requiredString(value, "path", 500));
}

function safeTerminalPath(value: string): string {
  return safeWorkspaceRelative(value);
}

function validateTerminalCommand(input: TerminalInput): void {
  if (!Array.isArray(input.args) || input.args.length > MAX_TERMINAL_ARGUMENTS) {
    throw new Error("Terminal accepts at most 16 explicit arguments.");
  }
  if (input.executable === "pwd" && input.args.length === 0) return;
  if (input.executable === "ls") {
    if (input.args.length === 0) return;
    if (input.args.length === 1 && input.args[0] === "-la") return;
    if (input.args.length === 1 && input.args[0] === "-a") return;
    if (input.args.length === 1) safeTerminalPath(input.args[0]!);
    else if (input.args.length === 2 && ["-la", "-a"].includes(input.args[0]!)) safeTerminalPath(input.args[1]!);
    else throw new Error("Only bounded ls directory listings are allowed.");
    return;
  }
  if (input.executable === "rg") {
    if (input.args.length === 1 && input.args[0] === "--files") return;
    if (input.args.length === 3 && input.args[0] === "-n") {
      requiredString(input.args[1], "search pattern", 300);
      safeTerminalPath(input.args[2]!);
      return;
    }
    throw new Error("Use the project search tool or a bounded rg -n pattern <path> command.");
  }
  if (input.executable === "git") {
    const args = input.args;
    if (args.length === 1 && args[0] === "status") return;
    if (args.length === 2 && args[0] === "status" && args[1] === "--short") return;
    if (args.length === 1 && args[0] === "diff") return;
    if (args.length === 2 && args[0] === "diff" && args[1] === "--stat") return;
    if (args.length === 3 && args[0] === "log" && args[1] === "-5" && args[2] === "--oneline") return;
    if (args.length === 2 && args[0] === "branch" && ["--show-current", "--list"].includes(args[1]!)) return;
    throw new Error("Git access is read-only and limited to status, diff, recent log, and branch inspection.");
  }
  if (input.executable === "pnpm") {
    const command = input.args.join(" ");
    if (["exec tsc --noEmit", "exec vite build", "exec vitest run", "test", "run typecheck", "run build", "run test", "run lint", "run check"].includes(command)) return;
    throw new Error("Only the bounded pnpm validation commands are allowed.");
  }
  if (input.executable === "node") {
    if (input.args.length === 2 && input.args[0] === "--check") {
      safeTerminalPath(input.args[1]!);
      return;
    }
    if (input.args.length === 2 && input.args[0] === "--test") {
      safeTerminalPath(input.args[1]!);
      return;
    }
    throw new Error("Node is limited to syntax checks and a single project-local test file.");
  }
  throw new Error("This executable is not available in the bounded project terminal.");
}

function processOutput(
  child: ChildProcessByStdio<null, Readable, Readable>,
  signal: AbortSignal | undefined,
  onOutput: (channel: "stdout" | "stderr", text: string) => void,
): Promise<{ exitCode: number; durationMs: number; stdout: string; stderr: string; cancelled: boolean }> {
  const startedAt = Date.now();
  let stdout = "";
  let stderr = "";
  let stdoutPending = "";
  let stderrPending = "";
  let timedOut = false;
  let cancelled = false;
  const maxChars = MAX_COMMAND_OUTPUT;
  const flush = (channel: "stdout" | "stderr", final = false) => {
    const pending = channel === "stdout" ? stdoutPending : stderrPending;
    const chunks = final ? [pending] : pending.split(/(?<=\n)/);
    const complete = final ? "" : (chunks.at(-1)?.endsWith("\n") ? "" : chunks.pop() ?? "");
    let safe = chunks.join("");
    if (final && pending) safe = pending;
    if (safe) {
      safe = redactIndependentAgentText(safe);
      const current = channel === "stdout" ? stdout : stderr;
      const accepted = safe.slice(0, Math.max(0, maxChars - current.length));
      if (channel === "stdout") stdout += accepted;
      else stderr += accepted;
      if (accepted) onOutput(channel, accepted);
    }
    if (channel === "stdout") stdoutPending = complete;
    else stderrPending = complete;
    if (channel === "stdout" && stdoutPending.length > 4096) {
      const accepted = redactIndependentAgentText(stdoutPending.slice(0, 4096));
      stdout += accepted.slice(0, Math.max(0, maxChars - stdout.length));
      onOutput("stdout", accepted);
      stdoutPending = stdoutPending.slice(4096);
    }
    if (channel === "stderr" && stderrPending.length > 4096) {
      const accepted = redactIndependentAgentText(stderrPending.slice(0, 4096));
      stderr += accepted.slice(0, Math.max(0, maxChars - stderr.length));
      onOutput("stderr", accepted);
      stderrPending = stderrPending.slice(4096);
    }
  };
  child.stdout.on("data", (chunk: Buffer) => {
    stdoutPending += chunk.toString("utf8");
    flush("stdout");
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderrPending += chunk.toString("utf8");
    flush("stderr");
  });
  const stop = (kind: "timeout" | "cancel") => {
    if (kind === "timeout") timedOut = true;
    else cancelled = true;
    try {
      if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGTERM");
      else child.kill("SIGTERM");
    } catch { child.kill("SIGTERM"); }
    const killTimer = setTimeout(() => {
      try {
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch { child.kill("SIGKILL"); }
    }, 700);
    killTimer.unref();
  };
  const timeout = setTimeout(() => stop("timeout"), MAX_COMMAND_MS);
  timeout.unref();
  const abort = () => stop("cancel");
  signal?.addEventListener("abort", abort, { once: true });
  return new Promise((resolve, reject) => {
    child.once("error", (error) => {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
      flush("stdout", true);
      flush("stderr", true);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
      flush("stdout", true);
      flush("stderr", true);
      const exitCode = code ?? (cancelled ? 130 : 1);
      const durationMs = Math.max(0, Date.now() - startedAt);
      resolve({
        exitCode: timedOut ? 124 : exitCode,
        durationMs,
        stdout,
        stderr,
        cancelled,
      });
    });
  });
}

async function runCommand(
  input: TerminalInput,
  root: string,
  context: AgentToolContext,
  onOutput: (channel: "stdout" | "stderr", text: string) => void,
) {
  validateTerminalCommand(input);
  if (context.signal?.aborted) throw new Error("Terminal command cancelled.");
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["PATH", "HOME", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "CI", "TERM", "PNPM_HOME"]) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  const resolved = resolvePnpmOrFallback(input.executable, input.args, root);
  const child = spawn(resolved.command, resolved.args, {
    cwd: root,
    env,
    shell: false,
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  return processOutput(child, context.signal, onOutput);
}

function isVerificationCommand(input: TerminalInput): boolean {
  return input.executable === "pnpm"
    && /^(?:exec (?:tsc --noEmit|vite build|vitest run)|test|run (?:typecheck|build|test|lint|check))$/.test(input.args.join(" "));
}

export function createIndependentAgentTools(context: ToolContext): AgentTool[] {
  const { session } = context;
  const userId = session.workspaceOwnerId;
  const projectId = session.projectId;
  const workspace = async () => {
    await context.assertWorkspaceAccess(true);
    return ensureWorkspace(userId, projectId);
  };
  return [
    tool("list_project_files", "List files and directories in the selected project workspace. The optional path must be a project-relative directory.", {
      type: "object",
      properties: { path: { type: "string", description: "Relative directory path. Omit for the project root." } },
      additionalProperties: false,
    }, async (raw) => {
      await context.assertWorkspaceAccess(false);
      const input = record(raw);
      const relative = typeof input.path === "string" && input.path ? safeWorkspaceRelative(input.path) : "";
      const entries = await listWorkspace(userId, projectId, relative);
      const output = entries.slice(0, 500).map((entry) => ({
        path: entry.path,
        type: entry.type,
        ...(entry.size !== undefined ? { size: entry.size } : {}),
      }));
      return { path: relative || ".", files: output, truncated: entries.length > output.length };
    }),
    tool("read_file", "Read a text file from the selected project. Credential files, private keys, binary files, and files outside the project are blocked.", {
      type: "object",
      properties: { path: { type: "string", minLength: 1, maxLength: 500 } },
      required: ["path"],
      additionalProperties: false,
    }, async (raw) => {
      await context.assertWorkspaceAccess(false);
      const filePath = safePath(record(raw).path);
      const file = await readWorkspaceFile(userId, projectId, filePath);
      return {
        path: file.path,
        content: limited(file.content),
        size: file.size,
        truncated: file.content.length > MAX_TOOL_OUTPUT,
      };
    }),
    tool("search_project", "Search text in project files and return bounded matching lines.", {
      type: "object",
      properties: {
        query: { type: "string", minLength: 1, maxLength: 300 },
        path: { type: "string", maxLength: 500, description: "Optional project-relative search root." },
      },
      required: ["query"],
      additionalProperties: false,
    }, async (raw) => {
      await context.assertWorkspaceAccess(false);
      const input = record(raw);
      const query = requiredString(input.query, "query", 300);
      const rootPath = typeof input.path === "string" && input.path ? safeWorkspaceRelative(input.path) : "";
      const results = await searchWorkspace(userId, projectId, query);
      const filtered = rootPath ? results.filter((result) => result.path === rootPath || result.path.startsWith(`${rootPath}/`)) : results;
      return {
        query,
        results: filtered.slice(0, 80).map((result) => ({
          path: result.path,
          line: result.line,
          context: limited(result.context, 1200),
        })),
        truncated: filtered.length > 80,
      };
    }),
    tool("create_file", "Create a new text file in the project workspace. It fails rather than overwriting an existing file.", {
      type: "object",
      properties: { path: { type: "string", minLength: 1, maxLength: 500 }, content: { type: "string", maxLength: 500000 } },
      required: ["path", "content"],
      additionalProperties: false,
    }, async (raw) => {
      await context.assertWorkspaceAccess(true);
      const input = record(raw);
      const filePath = safePath(input.path);
      const content = fileContent(input.content);
      const root = await workspace();
      const absolute = path.join(root, filePath);
      try {
        await fs.lstat(absolute);
        throw new Error(`File already exists: ${filePath}`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      storeBaseline(session, filePath, null);
      await writeWorkspaceFile(userId, projectId, filePath, content);
      await emitFileChange(context, filePath, "create", content);
      return { path: filePath, operation: "created", size: Buffer.byteLength(content) };
    }),
    tool("edit_file", "Replace the contents of an existing text file in the project workspace.", {
      type: "object",
      properties: { path: { type: "string", minLength: 1, maxLength: 500 }, content: { type: "string", maxLength: 500000 } },
      required: ["path", "content"],
      additionalProperties: false,
    }, async (raw) => {
      await context.assertWorkspaceAccess(true);
      const input = record(raw);
      const filePath = safePath(input.path);
      const content = fileContent(input.content);
      const previous = await readWorkspaceFile(userId, projectId, filePath);
      if (!Object.hasOwn(session.fileBaselines, filePath)) {
        storeBaseline(session, filePath, { content: limited(previous.content, MAX_BASELINE_BYTES), hash: hashContent(previous.content) });
      }
      await writeWorkspaceFile(userId, projectId, filePath, content);
      await emitFileChange(context, filePath, "edit", content);
      return { path: filePath, operation: "updated", size: Buffer.byteLength(content) };
    }),
    tool("delete_file", "Delete a project file. Protected authentication files, credentials, and paths outside the workspace cannot be removed.", {
      type: "object",
      properties: { path: { type: "string", minLength: 1, maxLength: 500 } },
      required: ["path"],
      additionalProperties: false,
    }, async (raw) => {
      await context.assertWorkspaceAccess(true);
      const filePath = safePath(record(raw).path);
      const previous = await readWorkspaceFile(userId, projectId, filePath);
      if (!Object.hasOwn(session.fileBaselines, filePath)) {
        storeBaseline(session, filePath, { content: limited(previous.content, MAX_BASELINE_BYTES), hash: hashContent(previous.content) });
      }
      await removeWorkspacePath(userId, projectId, filePath);
      await emitFileChange(context, filePath, "delete", null);
      return { path: filePath, operation: "deleted" };
    }),
    tool("move_file", "Move or rename a project file to another project-relative path. The destination must not already exist.", {
      type: "object",
      properties: {
        from: { type: "string", minLength: 1, maxLength: 500 },
        to: { type: "string", minLength: 1, maxLength: 500 },
      },
      required: ["from", "to"],
      additionalProperties: false,
    }, async (raw) => {
      await context.assertWorkspaceAccess(true);
      const input = record(raw);
      const from = safePath(input.from);
      const to = safePath(input.to);
      const previous = await readWorkspaceFile(userId, projectId, from);
      if (!Object.hasOwn(session.fileBaselines, from)) {
        storeBaseline(session, from, { content: limited(previous.content, MAX_BASELINE_BYTES), hash: hashContent(previous.content) });
      }
      if (!Object.hasOwn(session.fileBaselines, to)) {
        storeBaseline(session, to, null);
      }
      await renameWorkspacePath(userId, projectId, from, to);
      await emitFileChange(context, from, "move", null);
      await emitFileChange(context, to, "move", previous.content);
      return { from, to, operation: "moved" };
    }),
    tool("run_terminal", "Run one bounded, non-shell project command. Supports pnpm validation commands, node syntax/test checks, safe Git inspection, and read-only listing/search commands. No pipes, shell expansion, install, commit, checkout, or push.", {
      type: "object",
      properties: {
        executable: { type: "string", enum: ["pnpm", "node", "git", "rg", "ls", "pwd"] },
        args: { type: "array", maxItems: MAX_TERMINAL_ARGUMENTS, items: { type: "string", maxLength: 500 } },
      },
      required: ["executable", "args"],
      additionalProperties: false,
    }, async (raw, toolContext) => {
      await context.assertWorkspaceAccess(true);
      const value = record(raw);
      const executable = requiredString(value.executable, "executable", 20) as TerminalInput["executable"];
      if (!["pnpm", "node", "git", "rg", "ls", "pwd"].includes(executable)) {
        throw new Error("This executable is not available in the bounded project terminal.");
      }
      if (!Array.isArray(value.args) || value.args.some((item) => typeof item !== "string" || item.length > 500)) {
        throw new Error("Terminal args must be an array of bounded strings.");
      }
      const terminalInput = { executable, args: value.args as string[] };
      validateTerminalCommand(terminalInput);
      const isVerification = isVerificationCommand(terminalInput);
      const commandDisplay = [executable, ...terminalInput.args].join(" ");
      if (isVerification) context.emit("verification_started", `Running ${commandDisplay}.`, { tool: "run_terminal", input: { executable, args: terminalInput.args } });
      const started = Date.now();
      context.emit("tool_progress", `Running ${commandDisplay}.`, { tool: "run_terminal", status: "running" });
      const result = await runCommand(terminalInput, await workspace(), toolContext, (channel, text) => {
        context.emit("terminal_output", text, {
          tool: "run_terminal",
          output: text,
          status: channel,
        });
        toolContext.emitUpdate?.({ channel, text });
      });
      const status = result.cancelled ? "cancelled" : result.exitCode === 0 ? "completed" : "failed";
      const details = {
        command: commandDisplay,
        status,
        exitCode: result.exitCode,
        durationMs: result.durationMs,
        stdout: result.stdout,
        stderr: result.stderr,
        ...(result.exitCode === 124 ? { error: "Command timed out after 30 seconds." } : {}),
      };
      if (isVerification) {
        context.emit("verification_completed", `${commandDisplay} ${result.exitCode === 0 ? "passed" : "failed"} with exit code ${result.exitCode}.`, {
          tool: "run_terminal",
          status: result.exitCode === 0 ? "passed" : "failed",
          exitCode: result.exitCode,
          durationMs: result.durationMs,
        });
      }
      toolContext.emitUpdate?.({ channel: "status", status, exitCode: result.exitCode, durationMs: result.durationMs });
      return details;
    }, MAX_COMMAND_MS + 2_000),
    tool("git_status", "Return the real Git status for the selected workspace.", {
      type: "object",
      properties: {},
      additionalProperties: false,
    }, async (_raw, toolContext) => {
      const result = await runCommand({ executable: "git", args: ["status", "--short"] }, await workspace(), toolContext, () => {});
      if (result.exitCode !== 0) throw new Error(limited(result.stderr || result.stdout || "git status failed."));
      return { status: result.stdout || "Working tree clean.", exitCode: result.exitCode };
    }),
    tool("git_diff", "Return the actual unstaged Git diff for the selected workspace. Git write operations are not available.", {
      type: "object",
      properties: {},
      additionalProperties: false,
    }, async (_raw, toolContext) => {
      const result = await runCommand({ executable: "git", args: ["diff"] }, await workspace(), toolContext, () => {});
      if (result.exitCode !== 0) throw new Error(limited(result.stderr || result.stdout || "git diff failed."));
      return { diff: limited(result.stdout), exitCode: result.exitCode };
    }),
  ];
}

export async function ensureAgentWorkspace(userId: string, projectId: string): Promise<string> {
  const root = await ensureWorkspace(userId, projectId);
  return root;
}

