import { type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import net from "node:net";
import path from "node:path";
import { ensureWorkspace } from "../workspace/local-workspace";
import {
  ensureProvisionedCodeServerBinary,
  getPixStudioRuntimeStatus,
  getVendorRoot,
  PIX_STUDIO_FORK_MANIFEST,
  resolveRepoRoot,
} from "./code-server-fork-manifest";
import { PixStudioError } from "./pix-studio-service";
import { spawnSandboxedLongRunningProcess } from "./workspace-sandbox";

export interface ManagedCodeServerInstance {
  key: string;
  userId: string;
  projectId: string;
  workspacePath: string;
  userDataDir: string;
  extensionsDir: string;
  port: number;
  pid: number;
  status: "starting" | "running" | "stopped" | "error";
  startedAt: string;
  lastActiveAt: number;
  restartCount: number;
  process: ChildProcess;
}

export interface CodeServerInstancePublicState {
  status: "starting" | "running" | "stopped" | "unavailable";
  pid: number | null;
  port: number | null;
  workspacePath: string;
  startedAt: string | null;
  restartCount: number;
  workbenchPath: string;
  healthzStatus: string;
  forkCommit: string;
  forkTag: string;
}

const activeInstances = new Map<string, ManagedCodeServerInstance>();
const startingPromises = new Map<string, Promise<ManagedCodeServerInstance>>();

const MIN_PORT = 18100;
const MAX_PORT = 18950;
let nextCandidatePort = MIN_PORT;
const IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_INSTANCES = 8;

function instanceKey(userId: string, projectId: string): string {
  const cleanUser = userId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 48) || "default";
  const cleanProj = projectId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 48) || "default";
  return `${cleanUser}::${cleanProj}`;
}

export function getWorkspaceSessionStateDirs(
  workspacePath: string,
  userId: string,
  projectId: string,
): {
  sessionBaseDir: string;
  userDataDir: string;
  extensionsDir: string;
} {
  const key = instanceKey(userId, projectId).replace("::", "-");
  const canonicalRoot = path.dirname(path.dirname(workspacePath));
  const sessionBaseDir = path.join(canonicalRoot, ".pix-studio-state", key);
  return {
    sessionBaseDir,
    userDataDir: path.join(sessionBaseDir, "user-data"),
    extensionsDir: path.join(sessionBaseDir, "extensions"),
  };
}

async function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.once("listening", () => {
      srv.close(() => resolve(true));
    });
    srv.listen(port, "127.0.0.1");
  });
}

async function allocateFreePort(): Promise<number> {
  const usedPorts = new Set(Array.from(activeInstances.values()).map((i) => i.port));
  for (let attempt = 0; attempt < 200; attempt++) {
    const port = nextCandidatePort;
    nextCandidatePort = nextCandidatePort >= MAX_PORT ? MIN_PORT : nextCandidatePort + 1;
    if (usedPorts.has(port)) continue;
    if (await isPortFree(port)) {
      return port;
    }
  }
  throw new PixStudioError("No free local port available for Pix Studio runtime.", 503, "no_port");
}

function buildIsolatedCodeServerEnv(
  workspacePath: string,
  userId: string,
  projectId: string,
  runtimeBinDir: string,
): NodeJS.ProcessEnv {
  return {
    PATH: `${runtimeBinDir}:/usr/local/bin:/usr/bin:/bin`,
    HOME: workspacePath,
    USER: `cosmic-${userId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 24) || "user"}`,
    LANG: "C.UTF-8",
    TERM: "xterm-256color",
    NODE_OPTIONS: "--max-old-space-size=512",
    COSMIC_PROJECT_ID: projectId,
    COSMIC_WORKSPACE_PATH: workspacePath,
    COSMIC_SANDBOXED: "1",
    GIT_CEILING_DIRECTORIES: path.dirname(workspacePath),
    GIT_TERMINAL_PROMPT: "0",
    CS_DISABLE_GETTING_STARTED_OVERRIDE: "1",
    EXTENSIONS_GALLERY: JSON.stringify({
      serviceUrl: PIX_STUDIO_FORK_MANIFEST.marketplace.serviceUrl,
      itemUrl: PIX_STUDIO_FORK_MANIFEST.marketplace.itemUrl,
      resourceUrlTemplate:
        "https://open-vsx.org/vscode/unpkg/{publisher}/{name}/{version}/{path}",
    }),
  };
}

async function waitForCodeServerHealth(port: number, timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (res.ok) {
        return true;
      }
    } catch {
      // still booting
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

async function enforceMaxInstances(): Promise<void> {
  if (activeInstances.size < MAX_INSTANCES) return;
  const sorted = Array.from(activeInstances.values()).sort(
    (a, b) => a.lastActiveAt - b.lastActiveAt,
  );
  const oldest = sorted[0];
  if (oldest) {
    await stopCodeServerInstance(oldest.userId, oldest.projectId);
  }
}

export async function startCodeServerInstance(
  userId: string,
  projectId: string,
): Promise<ManagedCodeServerInstance> {
  const key = instanceKey(userId, projectId);
  const existing = activeInstances.get(key);
  if (existing && existing.status === "running" && existing.process.exitCode === null) {
    const alive = await waitForCodeServerHealth(existing.port, 1200);
    if (alive) {
      existing.lastActiveAt = Date.now();
      return existing;
    }
    activeInstances.delete(key);
  }

  const pending = startingPromises.get(key);
  if (pending) {
    return pending;
  }

  const launchPromise = (async () => {
    const workspacePath = await ensureWorkspace(userId, projectId);
    const provisionedBin = ensureProvisionedCodeServerBinary();
    const runtimeStatus = getPixStudioRuntimeStatus(path.dirname(workspacePath), workspacePath);
    const binaryPath = provisionedBin ?? runtimeStatus.codeServerBinaryPath;

    if (!binaryPath) {
      throw new PixStudioError(
        "code-server binary is not installed in the current environment.",
        503,
        "code_server_binary_unavailable",
      );
    }

    await enforceMaxInstances();

    const port = await allocateFreePort();
    const { sessionBaseDir, userDataDir, extensionsDir } = getWorkspaceSessionStateDirs(
      workspacePath,
      userId,
      projectId,
    );
    const settingsDir = path.join(userDataDir, "User");
    const sandboxBinDir = path.join(sessionBaseDir, "bin");
    const sandboxShellPath = path.join(sandboxBinDir, "pix-sandboxed-bash.sh");

    await fs.mkdir(settingsDir, { recursive: true });
    await fs.mkdir(extensionsDir, { recursive: true });
    await fs.mkdir(sandboxBinDir, { recursive: true });

    const shellScript = [
      "#!/bin/sh",
      `cd "${workspacePath}" 2>/dev/null || true`,
      "ulimit -u 96 2>/dev/null || true",
      `export HOME="${workspacePath}"`,
      `export GIT_CEILING_DIRECTORIES="${path.dirname(workspacePath)}"`,
      'exec /usr/bin/prlimit --nofile=256 --fsize=52428800 /bin/bash --norc -i "$@"',
      "",
    ].join("\n");
    await fs.writeFile(sandboxShellPath, shellScript, { mode: 0o755 });

    const defaultSettings = {
      "workbench.colorTheme": "Default Dark Modern",
      "workbench.startupEditor": "none",
      "telemetry.telemetryLevel": "off",
      "security.workspace.trust.enabled": false,
      "update.mode": "none",
      "extensions.autoUpdate": false,
      "git.enabled": true,
      "terminal.integrated.profiles.linux": {
        "Pix Studio Sandboxed Shell": {
          path: sandboxShellPath,
          args: [],
        },
      },
      "terminal.integrated.defaultProfile.linux": "Pix Studio Sandboxed Shell",
      "window.menuBarVisibility": "compact",
    };
    const settingsFile = path.join(settingsDir, "settings.json");
    await fs.writeFile(settingsFile, `${JSON.stringify(defaultSettings, null, 2)}\n`, "utf8");

    const args = [
      "--bind-addr",
      `127.0.0.1:${port}`,
      "--auth",
      "none",
      "--disable-telemetry",
      "--disable-update-check",
      "--disable-workspace-trust",
      "--disable-getting-started-override",
      "--user-data-dir",
      userDataDir,
      "--extensions-dir",
      extensionsDir,
      workspacePath,
    ];

    const canonicalRoot = path.dirname(path.dirname(workspacePath));
    const vendorRuntimeDir = path.join(getVendorRoot(), "pix-studio-runtime");

    const child = await spawnSandboxedLongRunningProcess({
      workspacePath,
      canonicalWorkspaceRoot: canonicalRoot,
      appRootPath: resolveRepoRoot(),
      runtimeDirPath: vendorRuntimeDir,
      sessionBaseDir,
      userId,
      projectId,
      binary: binaryPath,
      args,
      env: buildIsolatedCodeServerEnv(
        workspacePath,
        userId,
        projectId,
        path.dirname(binaryPath),
      ),
    });

    const instance: ManagedCodeServerInstance = {
      key,
      userId,
      projectId,
      workspacePath,
      userDataDir,
      extensionsDir,
      port,
      pid: child.pid ?? 0,
      status: "starting",
      startedAt: new Date().toISOString(),
      lastActiveAt: Date.now(),
      restartCount: existing ? existing.restartCount + 1 : 0,
      process: child,
    };

    child.once("exit", () => {
      instance.status = "stopped";
      if (activeInstances.get(key) === instance) {
        activeInstances.delete(key);
      }
    });

    const healthy = await waitForCodeServerHealth(port, 15_000);
    if (!healthy) {
      child.kill("SIGTERM");
      throw new PixStudioError(
        "Pix Studio code-server process failed health check during startup.",
        500,
        "code_server_startup_failed",
      );
    }

    instance.status = "running";
    activeInstances.set(key, instance);
    return instance;
  })();

  startingPromises.set(key, launchPromise);
  try {
    return await launchPromise;
  } finally {
    startingPromises.delete(key);
  }
}

export async function stopCodeServerInstance(
  userId: string,
  projectId: string,
): Promise<{ stopped: boolean; pid: number | null }> {
  const key = instanceKey(userId, projectId);
  const existing = activeInstances.get(key);
  if (!existing) {
    return { stopped: false, pid: null };
  }
  activeInstances.delete(key);
  const pid = existing.pid;
  existing.status = "stopped";

  if (existing.process.exitCode === null) {
    existing.process.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          existing.process.kill("SIGKILL");
        } catch {
          // already exited
        }
        resolve();
      }, 2000);
      existing.process.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  return { stopped: true, pid };
}

export async function stopAllCodeServerInstances(): Promise<void> {
  const entries = Array.from(activeInstances.values());
  await Promise.all(
    entries.map((inst) => stopCodeServerInstance(inst.userId, inst.projectId).catch(() => undefined)),
  );
}

export async function restartCodeServerInstance(
  userId: string,
  projectId: string,
): Promise<ManagedCodeServerInstance> {
  const key = instanceKey(userId, projectId);
  const prevCount = activeInstances.get(key)?.restartCount ?? 0;
  await stopCodeServerInstance(userId, projectId);
  const next = await startCodeServerInstance(userId, projectId);
  next.restartCount = prevCount + 1;
  return next;
}

export async function getCodeServerInstancePublicState(
  userId: string,
  projectId: string,
): Promise<CodeServerInstancePublicState> {
  const workspacePath = await ensureWorkspace(userId, projectId);
  const key = instanceKey(userId, projectId);
  const existing = activeInstances.get(key);
  const workbenchPath = `/api/pix-studio/${encodeURIComponent(projectId)}/workbench/?folder=${encodeURIComponent(workspacePath)}`;

  if (existing && existing.status === "running" && existing.process.exitCode === null) {
    const alive = await waitForCodeServerHealth(existing.port, 1000);
    if (alive) {
      return {
        status: "running",
        pid: existing.pid,
        port: existing.port,
        workspacePath,
        startedAt: existing.startedAt,
        restartCount: existing.restartCount,
        workbenchPath,
        healthzStatus: "alive",
        forkCommit: PIX_STUDIO_FORK_MANIFEST.pinnedReleaseCommit,
        forkTag: PIX_STUDIO_FORK_MANIFEST.pinnedReleaseTag,
      };
    }
  }

  return {
    status: "stopped",
    pid: null,
    port: null,
    workspacePath,
    startedAt: null,
    restartCount: existing?.restartCount ?? 0,
    workbenchPath,
    healthzStatus: "stopped",
    forkCommit: PIX_STUDIO_FORK_MANIFEST.pinnedReleaseCommit,
    forkTag: PIX_STUDIO_FORK_MANIFEST.pinnedReleaseTag,
  };
}

export function getRunningInstance(
  userId: string,
  projectId: string,
): ManagedCodeServerInstance | undefined {
  const key = instanceKey(userId, projectId);
  const inst = activeInstances.get(key);
  if (inst && inst.status === "running" && inst.process.exitCode === null) {
    inst.lastActiveAt = Date.now();
    return inst;
  }
  return undefined;
}

export async function proxyHttpToCodeServer(
  req: IncomingMessage,
  res: ServerResponse,
  userId: string,
  projectId: string,
  subpathWithQuery: string,
  overrideTargetPort?: number,
): Promise<void> {
  const port =
    overrideTargetPort ??
    (
      getRunningInstance(userId, projectId) ??
      (await startCodeServerInstance(userId, projectId))
    ).port;

  const targetPath = subpathWithQuery.startsWith("/")
    ? subpathWithQuery
    : `/${subpathWithQuery}`;
  const baseProxyPrefix = `/api/pix-studio/${encodeURIComponent(projectId)}/workbench`;

  const headers: http.OutgoingHttpHeaders = { ...req.headers };
  headers.host = `127.0.0.1:${port}`;
  headers["x-forwarded-base"] = baseProxyPrefix;

  const proxyReq = http.request(
    {
      hostname: "127.0.0.1",
      port,
      method: req.method,
      path: targetPath,
      headers,
      timeout: 30_000,
    },
    (proxyRes) => {
      const responseHeaders = { ...proxyRes.headers };
      delete responseHeaders["x-frame-options"];
      delete responseHeaders["content-security-policy"];

      if (typeof responseHeaders.location === "string") {
        const loc = responseHeaders.location;
        if (loc.startsWith("/") && !loc.startsWith(baseProxyPrefix)) {
          responseHeaders.location = `${baseProxyPrefix}${loc}`;
        } else if (loc.startsWith("./")) {
          responseHeaders.location = `${baseProxyPrefix}/${loc.slice(2)}`;
        }
      }

      res.writeHead(proxyRes.statusCode ?? 200, responseHeaders);
      proxyRes.pipe(res, { end: true });
    },
  );

  proxyReq.on("timeout", () => {
    proxyReq.destroy(new Error("Upstream code-server request timed out"));
  });

  proxyReq.on("error", (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: `Pix Studio workbench proxy error: ${err.message}`,
          code: "workbench_proxy_error",
        }),
      );
    } else {
      res.destroy();
    }
  });

  req.on("aborted", () => {
    proxyReq.destroy();
  });

  const expressReq = req as IncomingMessage & { body?: unknown };
  if (
    expressReq.body !== undefined &&
    expressReq.body !== null &&
    typeof expressReq.body === "object" &&
    Object.keys(expressReq.body as object).length > 0 &&
    req.readableEnded
  ) {
    const serialized = JSON.stringify(expressReq.body);
    proxyReq.setHeader("content-length", Buffer.byteLength(serialized));
    proxyReq.write(serialized);
    proxyReq.end();
  } else {
    req.pipe(proxyReq, { end: true });
  }
}

export async function proxyWebSocketUpgradeToCodeServer(
  req: IncomingMessage,
  socket: net.Socket,
  head: Buffer,
  userId: string,
  projectId: string,
  subpathWithQuery: string,
  overrideTargetPort?: number,
): Promise<void> {
  try {
    const port =
      overrideTargetPort ??
      (
        getRunningInstance(userId, projectId) ??
        (await startCodeServerInstance(userId, projectId))
      ).port;

    const targetPath = subpathWithQuery.startsWith("/")
      ? subpathWithQuery
      : `/${subpathWithQuery}`;

    const upstreamSocket = net.connect(port, "127.0.0.1", () => {
      const headerLines: string[] = [`${req.method ?? "GET"} ${targetPath} HTTP/1.1`];
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined) continue;
        if (k.toLowerCase() === "host") {
          headerLines.push(`Host: 127.0.0.1:${port}`);
        } else if (Array.isArray(v)) {
          for (const item of v) {
            headerLines.push(`${k}: ${item}`);
          }
        } else {
          headerLines.push(`${k}: ${v}`);
        }
      }
      headerLines.push("", "");
      upstreamSocket.write(headerLines.join("\r\n"));
      if (head && head.length > 0) {
        upstreamSocket.write(head);
      }
      socket.pipe(upstreamSocket);
      upstreamSocket.pipe(socket);
    });

    upstreamSocket.on("error", () => {
      socket.destroy();
    });
    socket.on("error", () => {
      upstreamSocket.destroy();
    });
  } catch {
    socket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    socket.destroy();
  }
}

setInterval(() => {
  const now = Date.now();
  for (const inst of activeInstances.values()) {
    if (now - inst.lastActiveAt > IDLE_TIMEOUT_MS) {
      void stopCodeServerInstance(inst.userId, inst.projectId);
    }
  }
}, 60_000).unref();
