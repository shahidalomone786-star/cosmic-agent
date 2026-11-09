import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import ts from "typescript";
import { ensureWorkspace, readWorkspaceFile, safeWorkspaceRelative } from "../workspace/local-workspace";
import { PixStudioError } from "./pix-studio-service";
import { assertOsSandboxAvailable, buildSanitizedSandboxEnv } from "./workspace-sandbox";

export interface DebugCallFrame {
  callFrameId: string;
  functionName: string;
  file: string;
  line: number;
  column: number;
}

export interface DebugBreakpointHit {
  line: number;
  code: string;
  functionName: string;
  localsPreview: Record<string, string>;
  callStack: DebugCallFrame[];
  watchValues?: Record<string, string>;
}

export interface InteractiveDebugSessionState {
  sessionId: string;
  userId: string;
  projectId: string;
  entryFile: string;
  status: "starting" | "paused" | "running" | "terminated" | "error";
  pausedLine: number | null;
  pausedColumn: number | null;
  pausedReason: string | null;
  callStack: DebugCallFrame[];
  locals: Record<string, string>;
  watchValues: Record<string, string>;
  evaluations: Array<{ expression: string; result: string; isError?: boolean }>;
  breakpoints: Array<{ line: number; condition?: string }>;
  breakpointsHit: DebugBreakpointHit[];
  stdout: string;
  stderr: string;
  exceptionText: string | null;
  exitCode: number | null;
  startedAt: number;
}

class CdpInspectorClient {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (res: any) => void; reject: (err: Error) => void }
  >();
  private eventListeners = new Map<string, Array<(params: any) => void>>();

  async connect(wsUrl: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      this.ws = ws;
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error("Timed out connecting to Node.js Inspector WebSocket"));
      }, 6000);

      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      });

      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("WebSocket error connecting to Node.js Inspector"));
      });

      ws.addEventListener("message", (ev) => {
        try {
          const msg = JSON.parse(String(ev.data));
          if (typeof msg.id === "number") {
            const p = this.pending.get(msg.id);
            if (p) {
              this.pending.delete(msg.id);
              if (msg.error) {
                p.reject(new Error(msg.error.message || "CDP error"));
              } else {
                p.resolve(msg.result ?? {});
              }
            }
          } else if (typeof msg.method === "string") {
            const handlers = this.eventListeners.get(msg.method) ?? [];
            for (const h of handlers) {
              h(msg.params ?? {});
            }
          }
        } catch {
          // ignore parse error
        }
      });

      ws.addEventListener("close", () => {
        for (const [, p] of this.pending) {
          p.reject(new Error("Inspector WebSocket closed"));
        }
        this.pending.clear();
      });
    });
  }

  on(method: string, handler: (params: any) => void): void {
    const list = this.eventListeners.get(method) ?? [];
    list.push(handler);
    this.eventListeners.set(method, list);
  }

  async send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error("Inspector WebSocket is not open");
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP request ${method} timed out`));
      }, 5000);
      this.pending.set(id, {
        resolve: (res) => {
          clearTimeout(timer);
          resolve(res);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.ws!.send(JSON.stringify({ id, method, params }));
    });
  }

  close(): void {
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
    this.ws = null;
  }
}

interface ManagedDebugSession {
  state: InteractiveDebugSessionState;
  sourceLines: string[];
  WatchExpressions: string[];
  client: CdpInspectorClient;
  child: ChildProcess;
  jailRoot: string;
  scriptUrlRegex: string;
  topCallFrameId: string | null;
  pauseWaiters: Array<() => void>;
  exitWaiters: Array<() => void>;
}

const activeDebugSessions = new Map<string, ManagedDebugSession>();

function shellEscapeSingle(val: string): string {
  return `'${val.replace(/'/g, `'\\''`)}'`;
}

function formatCdpRemoteObject(obj: any): string {
  if (!obj) return "undefined";
  if (obj.type === "undefined") return "undefined";
  if (obj.subtype === "null") return "null";
  if (obj.type === "string") return JSON.stringify(obj.value);
  if (obj.type === "number" || obj.type === "boolean") return String(obj.value);
  if (obj.value !== undefined) {
    try {
      return JSON.stringify(obj.value);
    } catch {
      return String(obj.value);
    }
  }
  if (obj.description) return String(obj.description);
  return `[${obj.type}]`;
}

async function extractLocalsFromCallFrame(
  client: CdpInspectorClient,
  callFrame: any,
): Promise<Record<string, string>> {
  const locals: Record<string, string> = {};
  const scopes: any[] = Array.isArray(callFrame?.scopeChain) ? callFrame.scopeChain : [];
  for (const scope of scopes) {
    if (scope.type !== "local" && scope.type !== "closure" && scope.type !== "block") {
      continue;
    }
    const objectId = scope.object?.objectId;
    if (!objectId) continue;
    try {
      const propsRes = await client.send("Runtime.getProperties", {
        objectId,
        ownProperties: true,
        generatePreview: true,
      });
      const resultList: any[] = Array.isArray(propsRes?.result) ? propsRes.result : [];
      for (const prop of resultList) {
        const name = String(prop?.name ?? "");
        if (
          !name ||
          name === "this" ||
          name === "arguments" ||
          name === "exports" ||
          name === "require" ||
          name === "module" ||
          name === "__filename" ||
          name === "__dirname"
        ) {
          continue;
        }
        if (prop.value) {
          locals[name] = formatCdpRemoteObject(prop.value);
        }
      }
    } catch {
      // ignore scope read failure
    }
  }
  return locals;
}

async function evaluateWatchExpressionsOnFrame(
  client: CdpInspectorClient,
  callFrameId: string,
  expressions: string[],
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const expr of expressions.slice(0, 12)) {
    const trimmed = expr.trim();
    if (!trimmed) continue;
    try {
      const evalRes = await client.send("Debugger.evaluateOnCallFrame", {
        callFrameId,
        expression: trimmed,
        returnByValue: true,
        generatePreview: true,
        timeout: 1500,
      });
      if (evalRes?.exceptionDetails) {
        out[trimmed] = `Error: ${evalRes.exceptionDetails.text || "Evaluation failed"}`;
      } else {
        out[trimmed] = formatCdpRemoteObject(evalRes?.result);
      }
    } catch (err) {
      out[trimmed] = err instanceof Error ? err.message : "error";
    }
  }
  return out;
}

export async function startInteractiveDebugSession(
  optionsOrUserId:
    | {
        userId: string;
        projectId: string;
        entryFile: string;
        breakpoints?: Array<number | { line: number; condition?: string }>;
        watchExpressions?: string[];
      }
    | string,
  projectIdArg?: string,
  entryFileArg?: string,
  breakpointsArg?: Array<number | { line: number; condition?: string }>,
  watchExpressionsArg?: string[],
): Promise<InteractiveDebugSessionState> {
  assertOsSandboxAvailable();

  const options =
    typeof optionsOrUserId === "string"
      ? {
          userId: optionsOrUserId,
          projectId: projectIdArg ?? "default",
          entryFile: entryFileArg ?? "",
          breakpoints: breakpointsArg,
          watchExpressions: watchExpressionsArg,
        }
      : optionsOrUserId;

  let safeRel: string;
  try {
    safeRel = safeWorkspaceRelative(options.entryFile);
  } catch (err) {
    throw new PixStudioError(
      err instanceof Error ? err.message : "Invalid debug entry file.",
      403,
      "path_traversal",
    );
  }

  const workspaceDir = await ensureWorkspace(options.userId, options.projectId);
  const resolvedWorkspace = await fsp.realpath(workspaceDir);
  const fileData = await readWorkspaceFile(options.userId, options.projectId, safeRel);
  const sourceLines = fileData.content.split("\n");

  const normalizedBreakpoints: Array<{ line: number; condition?: string }> = (
    options.breakpoints ?? []
  )
    .map((bp) =>
      typeof bp === "number"
        ? { line: bp }
        : { line: Number(bp.line), condition: bp.condition?.trim() || undefined },
    )
    .filter((bp) => Number.isFinite(bp.line) && bp.line >= 1 && bp.line <= sourceLines.length);

  const watchExpressions = (options.watchExpressions ?? []).filter(
    (w): w is string => typeof w === "string" && w.trim().length > 0,
  );

  const jailRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "cosmic-dbg-jail-"));
  let targetScriptRel = safeRel;

  // If the file is TypeScript (.ts / .tsx), transpile with inline source maps inside jail /tmp
  let transpiledPathInJail: string | null = null;
  if (/\.(ts|tsx)$/i.test(safeRel)) {
    const transpiled = ts.transpileModule(fileData.content, {
      fileName: path.join(resolvedWorkspace, safeRel),
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        inlineSourceMap: true,
        inlineSources: true,
      },
    });
    transpiledPathInJail = `/tmp/__cosmic_debug_${crypto.randomBytes(6).toString("hex")}.cjs`;
    const hostTmpDir = path.join(jailRoot, "tmp");
    await fsp.mkdir(hostTmpDir, { recursive: true });
    await fsp.writeFile(
      path.join(jailRoot, transpiledPathInJail),
      transpiled.outputText,
      "utf8",
    );
    targetScriptRel = transpiledPathInJail;
  }

  const roMounts = [
    "/usr",
    "/bin",
    "/lib",
    ...(fs.existsSync("/lib64") ? ["/lib64"] : []),
    ...(fs.existsSync("/sbin") ? ["/sbin"] : []),
  ];

  const mountLines: string[] = [
    "set -e",
    `mount --bind ${shellEscapeSingle(jailRoot)} ${shellEscapeSingle(jailRoot)}`,
    `mkdir -p ${shellEscapeSingle(path.join(jailRoot, "dev"))} ${shellEscapeSingle(path.join(jailRoot, "proc"))} ${shellEscapeSingle(path.join(jailRoot, "tmp"))} ${shellEscapeSingle(path.join(jailRoot, "etc"))}`,
    `touch ${shellEscapeSingle(path.join(jailRoot, "dev/null"))} ${shellEscapeSingle(path.join(jailRoot, "dev/urandom"))} ${shellEscapeSingle(path.join(jailRoot, "dev/zero"))}`,
    `mount -t proc proc ${shellEscapeSingle(path.join(jailRoot, "proc"))}`,
    `mount --bind /dev/null ${shellEscapeSingle(path.join(jailRoot, "dev/null"))}`,
    `mount --bind /dev/urandom ${shellEscapeSingle(path.join(jailRoot, "dev/urandom"))}`,
    `mount --bind /dev/zero ${shellEscapeSingle(path.join(jailRoot, "dev/zero"))}`,
  ];

  for (const roPath of roMounts) {
    const targetInJail = path.join(jailRoot, roPath);
    mountLines.push(
      `mkdir -p ${shellEscapeSingle(targetInJail)}`,
      `mount --bind -o ro ${shellEscapeSingle(roPath)} ${shellEscapeSingle(targetInJail)}`,
      `mount -o remount,ro,bind ${shellEscapeSingle(targetInJail)}`,
    );
  }

  const wsTargetInJail = path.join(jailRoot, resolvedWorkspace);
  mountLines.push(
    `mkdir -p ${shellEscapeSingle(wsTargetInJail)}`,
    `mount --bind ${shellEscapeSingle(resolvedWorkspace)} ${shellEscapeSingle(wsTargetInJail)}`,
  );

  const innerCmd = `ulimit -u 96 2>/dev/null || true; cd ${shellEscapeSingle(resolvedWorkspace)} && exec node --inspect-brk=127.0.0.1:0 ${shellEscapeSingle(targetScriptRel)}`;
  mountLines.push(
    `exec /usr/sbin/chroot ${shellEscapeSingle(jailRoot)} /usr/bin/prlimit --nofile=256 --fsize=52428800 --cpu=15 /usr/bin/setpriv --no-new-privs --inh-caps=-all --bounding-set=-all --ambient-caps=-all /bin/sh -c ${shellEscapeSingle(innerCmd)}`,
  );

  const sanitizedEnv = buildSanitizedSandboxEnv(
    resolvedWorkspace,
    options.userId,
    options.projectId,
  );

  const child = spawn(
    "/usr/bin/unshare",
    ["--mount", "--pid", "--ipc", "--uts", "--fork", "/bin/bash", "-c", mountLines.join("\n")],
    {
      cwd: resolvedWorkspace,
      env: sanitizedEnv,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  const sessionId = `dbg-${crypto.randomUUID()}`;
  const state: InteractiveDebugSessionState = {
    sessionId,
    userId: options.userId,
    projectId: options.projectId,
    entryFile: safeRel,
    status: "starting",
    pausedLine: null,
    pausedColumn: null,
    pausedReason: null,
    callStack: [],
    locals: {},
    watchValues: {},
    evaluations: [],
    breakpoints: normalizedBreakpoints,
    breakpointsHit: [],
    stdout: "",
    stderr: "",
    exceptionText: null,
    exitCode: null,
    startedAt: Date.now(),
  };

  const client = new CdpInspectorClient();
  const managed: ManagedDebugSession = {
    state,
    sourceLines,
    WatchExpressions: watchExpressions,
    client,
    child,
    jailRoot,
    scriptUrlRegex: `.*${path.basename(targetScriptRel).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
    topCallFrameId: null,
    pauseWaiters: [],
    exitWaiters: [],
  };
  activeDebugSessions.set(sessionId, managed);

  let inspectorWsUrl: string | null = null;
  let resolveWsReady: ((url: string) => void) | null = null;
  const wsReadyPromise = new Promise<string>((resolve, reject) => {
    const wsTimer = setTimeout(
      () => reject(new Error("Timed out waiting for Node.js Inspector startup")),
      8000,
    );
    wsTimer.unref?.();
    resolveWsReady = (url: string) => {
      clearTimeout(wsTimer);
      resolve(url);
    };
  });

  child.stdout?.on("data", (chunk: Buffer) => {
    if (state.stdout.length < 64 * 1024) {
      state.stdout += chunk.toString("utf8");
    }
  });

  child.stderr?.on("data", (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    const match = /ws:\/\/127\.0\.0\.1:\d+\/[a-zA-Z0-9-]+/.exec(text);
    if (match && !inspectorWsUrl) {
      inspectorWsUrl = match[0];
      resolveWsReady?.(inspectorWsUrl);
    }
    if (text.includes("Waiting for the debugger to disconnect")) {
      state.status = "terminated";
      state.exitCode = state.exitCode ?? 0;
      client.close();
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      for (const w of managed.pauseWaiters.splice(0)) w();
      for (const w of managed.exitWaiters.splice(0)) w();
    }
    const filtered = text
      .split("\n")
      .filter(
        (ln) =>
          !ln.includes("Debugger listening on ws://") &&
          !ln.includes("For help, see: https://nodejs.org/en/docs/inspector") &&
          !ln.includes("Debugger attached.") &&
          !ln.includes("Waiting for the debugger to disconnect"),
      )
      .join("\n");
    if (filtered.trim() && state.stderr.length < 64 * 1024) {
      state.stderr += filtered;
    }
  });

  child.once("close", (code) => {
    state.status = "terminated";
    state.exitCode = code ?? 0;
    client.close();
    void fsp.rm(jailRoot, { recursive: true, force: true }).catch(() => undefined);
    for (const w of managed.pauseWaiters.splice(0)) w();
    for (const w of managed.exitWaiters.splice(0)) w();
  });

  try {
    const wsUrl = await wsReadyPromise;
    await client.connect(wsUrl);

    client.on("Debugger.paused", (params) => {
      void (async () => {
        const frames: any[] = Array.isArray(params.callFrames) ? params.callFrames : [];
        const top = frames[0];
        managed.topCallFrameId = top?.callFrameId ?? null;
        const zeroLine = top?.location?.lineNumber ?? 0;
        const oneBasedLine = zeroLine + 1;
        const oneBasedCol = (top?.location?.columnNumber ?? 0) + 1;

        const mappedFrames: DebugCallFrame[] = frames.slice(0, 12).map((f: any) => ({
          callFrameId: String(f.callFrameId ?? ""),
          functionName: String(f.functionName || "(anonymous)"),
          file: safeRel,
          line: (f.location?.lineNumber ?? 0) + 1,
          column: (f.location?.columnNumber ?? 0) + 1,
        }));

        const locals = top ? await extractLocalsFromCallFrame(client, top) : {};
        const watches =
          top && managed.WatchExpressions.length > 0
            ? await evaluateWatchExpressionsOnFrame(
                client,
                String(top.callFrameId),
                managed.WatchExpressions,
              )
            : {};

        if (params.reason === "exception" && params.data?.description) {
          state.exceptionText = String(params.data.description);
        }

        state.status = "paused";
        state.pausedLine = oneBasedLine;
        state.pausedColumn = oneBasedCol;
        state.pausedReason = String(params.reason ?? "breakpoint");
        state.callStack = mappedFrames;
        state.locals = locals;
        state.watchValues = watches;

        const isUserBreakpoint = normalizedBreakpoints.some((bp) => bp.line === oneBasedLine);
        if (isUserBreakpoint || state.breakpointsHit.length === 0) {
          const codeLine = (sourceLines[oneBasedLine - 1] ?? "").trim();
          const alreadyRecordedAtSameStep =
            state.breakpointsHit.length > 0 &&
            state.breakpointsHit[state.breakpointsHit.length - 1]?.line === oneBasedLine &&
            !isUserBreakpoint;
          if (!alreadyRecordedAtSameStep && isUserBreakpoint) {
            state.breakpointsHit.push({
              line: oneBasedLine,
              code: codeLine,
              functionName: mappedFrames[0]?.functionName ?? "(anonymous)",
              localsPreview: {
                __file: safeRel,
                __line: String(oneBasedLine),
                statement: codeLine || "(empty line)",
                ...locals,
              },
              callStack: mappedFrames,
              watchValues: watches,
            });
          }
        }

        for (const w of managed.pauseWaiters.splice(0)) w();
      })();
    });

    client.on("Debugger.resumed", () => {
      state.status = "running";
    });

    await client.send("Runtime.enable");
    await client.send("Debugger.enable");
    await client.send("Debugger.setPauseOnExceptions", { state: "uncaught" });

    for (const bp of normalizedBreakpoints) {
      await client
        .send("Debugger.setBreakpointByUrl", {
          lineNumber: Math.max(0, bp.line - 1),
          urlRegex: managed.scriptUrlRegex,
          condition: bp.condition || undefined,
        })
        .catch(() => undefined);
    }

    const firstPause = waitForNextPauseOrExit(managed, 5000);
    await client.send("Runtime.runIfWaitingForDebugger");
    await firstPause;

    // If the user set breakpoints beyond line 1 and we are paused at --inspect-brk entry (line 1)
    // and line 1 is NOT one of the user's explicit breakpoints, advance to the first user breakpoint
    if (
      state.status === "paused" &&
      normalizedBreakpoints.length > 0 &&
      !normalizedBreakpoints.some((bp) => bp.line === state.pausedLine)
    ) {
      const nextWait = waitForNextPauseOrExit(managed, 5000);
      await client.send("Debugger.resume");
      await nextWait;
    }

    return cloneDebugState(state);
  } catch (err) {
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
    client.close();
    await fsp.rm(jailRoot, { recursive: true, force: true }).catch(() => undefined);
    activeDebugSessions.delete(sessionId);
    throw new PixStudioError(
      err instanceof Error ? err.message : "Failed to start interactive debugger.",
      500,
      "debugger_startup_failed",
    );
  }
}

function waitForNextPauseOrExit(managed: ManagedDebugSession, timeoutMs = 6000): Promise<void> {
  if (managed.state.status === "terminated") return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    managed.pauseWaiters.push(done);
    managed.exitWaiters.push(done);
  });
}

function cloneDebugState(state: InteractiveDebugSessionState): InteractiveDebugSessionState {
  return JSON.parse(JSON.stringify(state)) as InteractiveDebugSessionState;
}

export function getInteractiveDebugSessionState(
  userId: string,
  projectId: string,
  sessionId: string,
): InteractiveDebugSessionState {
  const managed = activeDebugSessions.get(sessionId);
  if (!managed || managed.state.userId !== userId || managed.state.projectId !== projectId) {
    throw new PixStudioError("Debug session not found.", 404, "debug_session_not_found");
  }
  return cloneDebugState(managed.state);
}

export async function controlInteractiveDebugSession(
  userId: string,
  projectId: string,
  sessionId: string,
  action: "continue" | "stepOver" | "stepInto" | "stepOut" | "pause" | "stop",
): Promise<InteractiveDebugSessionState> {
  const managed = activeDebugSessions.get(sessionId);
  if (!managed || managed.state.userId !== userId || managed.state.projectId !== projectId) {
    throw new PixStudioError("Debug session not found.", 404, "debug_session_not_found");
  }

  if (action === "stop") {
    try {
      managed.child.kill("SIGKILL");
    } catch {
      // ignore
    }
    managed.client.close();
    managed.state.status = "terminated";
    activeDebugSessions.delete(sessionId);
    return cloneDebugState(managed.state);
  }

  if (managed.state.status === "terminated") {
    return cloneDebugState(managed.state);
  }

  const waitPromise = waitForNextPauseOrExit(managed, 6000);
  if (action === "continue") {
    await managed.client.send("Debugger.resume");
  } else if (action === "stepOver") {
    await managed.client.send("Debugger.stepOver");
  } else if (action === "stepInto") {
    await managed.client.send("Debugger.stepInto");
  } else if (action === "stepOut") {
    await managed.client.send("Debugger.stepOut");
  } else if (action === "pause") {
    await managed.client.send("Debugger.pause");
  }
  await waitPromise;

  return cloneDebugState(managed.state);
}

export async function evaluateInInteractiveDebugSession(
  userId: string,
  projectId: string,
  sessionId: string,
  expression: string,
): Promise<InteractiveDebugSessionState & { expression: string; result: string; isError: boolean }> {
  const managed = activeDebugSessions.get(sessionId);
  if (!managed || managed.state.userId !== userId || managed.state.projectId !== projectId) {
    throw new PixStudioError("Debug session not found.", 404, "debug_session_not_found");
  }
  const trimmed = expression.trim();
  if (!trimmed) {
    throw new PixStudioError("Expression cannot be empty.", 400, "empty_expression");
  }
  if (!managed.topCallFrameId || managed.state.status !== "paused") {
    throw new PixStudioError(
      "Debugger must be paused at a frame to evaluate expressions.",
      400,
      "debugger_not_paused",
    );
  }

  const evalRes = await managed.client.send("Debugger.evaluateOnCallFrame", {
    callFrameId: managed.topCallFrameId,
    expression: trimmed,
    returnByValue: true,
    generatePreview: true,
    timeout: 2000,
  });

  if (evalRes?.exceptionDetails) {
    const msg = String(
      evalRes.exceptionDetails.exception?.description ||
        evalRes.exceptionDetails.text ||
        "Evaluation error",
    );
    managed.state.watchValues[trimmed] = `Error: ${msg}`;
    managed.state.evaluations.push({ expression: trimmed, result: msg, isError: true });
    return {
      ...cloneDebugState(managed.state),
      expression: trimmed,
      result: msg,
      isError: true,
    };
  }

  const formatted = formatCdpRemoteObject(evalRes?.result);
  managed.state.watchValues[trimmed] = formatted;
  managed.state.evaluations.push({ expression: trimmed, result: formatted, isError: false });
  return {
    ...cloneDebugState(managed.state),
    expression: trimmed,
    result: formatted,
    isError: false,
  };
}
