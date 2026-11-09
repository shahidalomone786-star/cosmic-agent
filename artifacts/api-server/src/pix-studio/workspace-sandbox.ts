import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export class SandboxUnavailableError extends Error {
  status = 503;
  code = "sandbox_unavailable";
  constructor(message: string) {
    super(message);
    this.name = "SandboxUnavailableError";
  }
}

export interface SandboxExecutionOptions {
  workspacePath: string;
  userId: string;
  projectId: string;
  binary: string;
  args: string[];
  timeoutMs?: number;
  maxOutputBytes?: number;
  allowNetwork?: boolean;
  extraReadOnlyMounts?: string[];
  extraReadWriteMounts?: string[];
  extraEnv?: Record<string, string>;
}

export interface SandboxExecutionResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  truncated: boolean;
  timedOut: boolean;
  sandboxed: true;
}

const SANDBOX_REQUIRED_BINARIES = [
  "/usr/bin/unshare",
  "/usr/sbin/chroot",
  "/usr/bin/setpriv",
  "/usr/bin/prlimit",
  "/bin/mount",
];

let cachedCapabilityCheck: { checkedAt: number; ok: boolean; reason?: string } | null = null;

export function verifyOsSandboxCapabilities(): { ok: boolean; reason?: string } {
  if (process.env.COSMIC_FORCE_SANDBOX_UNAVAILABLE === "1") {
    return {
      ok: false,
      reason: "OS sandbox explicitly disabled via COSMIC_FORCE_SANDBOX_UNAVAILABLE=1 (fail-closed mode).",
    };
  }

  if (cachedCapabilityCheck && Date.now() - cachedCapabilityCheck.checkedAt < 30_000) {
    return cachedCapabilityCheck;
  }

  for (const bin of SANDBOX_REQUIRED_BINARIES) {
    if (!fs.existsSync(bin)) {
      const res = {
        checkedAt: Date.now(),
        ok: false,
        reason: `Required Linux sandbox binary missing: ${bin}`,
      };
      cachedCapabilityCheck = res;
      return res;
    }
  }

  try {
    execFileSync(
      "/usr/bin/unshare",
      ["--mount", "--pid", "--ipc", "--uts", "--fork", "/bin/true"],
      { stdio: "ignore", timeout: 3000 },
    );
    const res = { checkedAt: Date.now(), ok: true };
    cachedCapabilityCheck = res;
    return res;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const res = {
      checkedAt: Date.now(),
      ok: false,
      reason: `Kernel namespace isolation check failed: ${msg}`,
    };
    cachedCapabilityCheck = res;
    return res;
  }
}

export function assertOsSandboxAvailable(): void {
  const status = verifyOsSandboxCapabilities();
  if (!status.ok) {
    throw new SandboxUnavailableError(
      `OS-level terminal sandbox is unavailable (${status.reason ?? "unknown"}). Refusing unsandboxed execution (fail-closed).`,
    );
  }
}

export function buildSanitizedSandboxEnv(
  workspacePath: string,
  userId: string,
  projectId: string,
  extraEnv: Record<string, string> = {},
): NodeJS.ProcessEnv {
  const cleanUser = userId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 24) || "user";
  return {
    PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    HOME: workspacePath,
    USER: `cosmic-${cleanUser}`,
    LOGNAME: `cosmic-${cleanUser}`,
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    TERM: "xterm-256color",
    NODE_ENV: "development",
    NODE_OPTIONS: "--max-old-space-size=256",
    COSMIC_PROJECT_ID: projectId,
    COSMIC_WORKSPACE_PATH: workspacePath,
    COSMIC_SANDBOXED: "1",
    GIT_CEILING_DIRECTORIES: path.dirname(workspacePath),
    GIT_TERMINAL_PROMPT: "0",
    npm_config_cache: path.join(workspacePath, ".npm-cache"),
    npm_config_update_notifier: "false",
    npm_config_fund: "false",
    npm_config_audit: "false",
    ...extraEnv,
  };
}

function shellEscapeSingle(val: string): string {
  return `'${val.replace(/'/g, `'\\''`)}'`;
}

export async function runInWorkspaceSandbox(
  options: SandboxExecutionOptions,
): Promise<SandboxExecutionResult> {
  assertOsSandboxAvailable();

  const resolvedWorkspace = await fsp.realpath(options.workspacePath);
  const timeoutMs = options.timeoutMs ?? 12_000;
  const maxOutputBytes = options.maxOutputBytes ?? 64 * 1024;
  const cpuLimitSeconds = Math.max(5, Math.ceil(timeoutMs / 1000) + 2);
  const allowNetwork = Boolean(options.allowNetwork);

  const jailRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "cosmic-jail-"));
  const startedAt = Date.now();

  try {
    const roMounts = [
      "/usr",
      "/bin",
      "/lib",
      ...(fs.existsSync("/lib64") ? ["/lib64"] : []),
      ...(fs.existsSync("/sbin") ? ["/sbin"] : []),
      ...(options.extraReadOnlyMounts ?? []).filter((p) => fs.existsSync(p)),
    ];

    const rwMounts = [
      resolvedWorkspace,
      ...(options.extraReadWriteMounts ?? []).filter((p) => fs.existsSync(p)),
    ];

    const mountLines: string[] = [
      "set -e",
      `mount --bind ${shellEscapeSingle(jailRoot)} ${shellEscapeSingle(jailRoot)}`,
      `mkdir -p ${shellEscapeSingle(path.join(jailRoot, "dev"))} ${shellEscapeSingle(path.join(jailRoot, "proc"))} ${shellEscapeSingle(path.join(jailRoot, "tmp"))} ${shellEscapeSingle(path.join(jailRoot, "etc"))}`,
      `touch ${shellEscapeSingle(path.join(jailRoot, "dev/null"))} ${shellEscapeSingle(path.join(jailRoot, "dev/urandom"))} ${shellEscapeSingle(path.join(jailRoot, "dev/zero"))}`,
      `mount -t proc proc ${shellEscapeSingle(path.join(jailRoot, "proc"))}`,
      `mount -t tmpfs -o size=32m,nosuid,nodev tmpfs ${shellEscapeSingle(path.join(jailRoot, "tmp"))}`,
      `mount --bind /dev/null ${shellEscapeSingle(path.join(jailRoot, "dev/null"))}`,
      `mount --bind /dev/urandom ${shellEscapeSingle(path.join(jailRoot, "dev/urandom"))}`,
      `mount --bind /dev/zero ${shellEscapeSingle(path.join(jailRoot, "dev/zero"))}`,
    ];

    // Copy minimal DNS/TLS files into jail /etc when network is explicitly allowed
    if (allowNetwork) {
      if (fs.existsSync("/etc/resolv.conf")) {
        mountLines.push(
          `cp /etc/resolv.conf ${shellEscapeSingle(path.join(jailRoot, "etc/resolv.conf"))} 2>/dev/null || true`,
        );
      }
      if (fs.existsSync("/etc/ssl")) {
        mountLines.push(
          `mkdir -p ${shellEscapeSingle(path.join(jailRoot, "etc/ssl"))}`,
          `mount --bind -o ro /etc/ssl ${shellEscapeSingle(path.join(jailRoot, "etc/ssl"))}`,
          `mount -o remount,ro,bind ${shellEscapeSingle(path.join(jailRoot, "etc/ssl"))}`,
        );
      }
      if (fs.existsSync("/etc/ca-certificates")) {
        mountLines.push(
          `mkdir -p ${shellEscapeSingle(path.join(jailRoot, "etc/ca-certificates"))}`,
          `mount --bind -o ro /etc/ca-certificates ${shellEscapeSingle(path.join(jailRoot, "etc/ca-certificates"))}`,
          `mount -o remount,ro,bind ${shellEscapeSingle(path.join(jailRoot, "etc/ca-certificates"))}`,
        );
      }
    }

    for (const roPath of roMounts) {
      const targetInJail = path.join(jailRoot, roPath);
      mountLines.push(
        `mkdir -p ${shellEscapeSingle(targetInJail)}`,
        `mount --bind -o ro ${shellEscapeSingle(roPath)} ${shellEscapeSingle(targetInJail)}`,
        `mount -o remount,ro,bind ${shellEscapeSingle(targetInJail)}`,
      );
    }

    for (const rwPath of rwMounts) {
      const targetInJail = path.join(jailRoot, rwPath);
      mountLines.push(
        `mkdir -p ${shellEscapeSingle(targetInJail)}`,
        `mount --bind ${shellEscapeSingle(rwPath)} ${shellEscapeSingle(targetInJail)}`,
      );
    }

    const escapedCmd = [options.binary, ...options.args]
      .map((token) => shellEscapeSingle(token))
      .join(" ");

    const innerExec = `ulimit -u 96 2>/dev/null || true; cd ${shellEscapeSingle(resolvedWorkspace)} && exec ${escapedCmd}`;

    mountLines.push(
      `exec /usr/sbin/chroot ${shellEscapeSingle(jailRoot)} /usr/bin/prlimit --nofile=256 --fsize=52428800 --cpu=${cpuLimitSeconds} /usr/bin/setpriv --no-new-privs --inh-caps=-all --bounding-set=-all --ambient-caps=-all /bin/sh -c ${shellEscapeSingle(innerExec)}`,
    );

    const unshareArgs = [
      "--mount",
      "--pid",
      "--ipc",
      "--uts",
      ...(allowNetwork ? [] : ["--net"]),
      "--fork",
      "/bin/bash",
      "-c",
      mountLines.join("\n"),
    ];

    const sanitizedEnv = buildSanitizedSandboxEnv(
      resolvedWorkspace,
      options.userId,
      options.projectId,
      options.extraEnv,
    );

    return await new Promise<SandboxExecutionResult>((resolve) => {
      const child = spawn("/usr/bin/unshare", unshareArgs, {
        cwd: resolvedWorkspace,
        env: sanitizedEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });

      let stdoutBuf = Buffer.alloc(0);
      let stderrBuf = Buffer.alloc(0);
      let truncated = false;
      let timedOut = false;

      child.stdout?.on("data", (chunk: Buffer) => {
        if (stdoutBuf.length < maxOutputBytes) {
          const remaining = maxOutputBytes - stdoutBuf.length;
          stdoutBuf = Buffer.concat([stdoutBuf, chunk.subarray(0, remaining)]);
          if (chunk.length > remaining) truncated = true;
        } else {
          truncated = true;
        }
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderrBuf.length < maxOutputBytes) {
          const remaining = maxOutputBytes - stderrBuf.length;
          stderrBuf = Buffer.concat([stderrBuf, chunk.subarray(0, remaining)]);
          if (chunk.length > remaining) truncated = true;
        } else {
          truncated = true;
        }
      });

      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, timeoutMs);

      child.once("error", (err) => {
        clearTimeout(timer);
        resolve({
          exitCode: 1,
          stdout: stdoutBuf.toString("utf8"),
          stderr: err.message,
          durationMs: Date.now() - startedAt,
          truncated,
          timedOut,
          sandboxed: true,
        });
      });

      child.once("close", (code, signal) => {
        clearTimeout(timer);
        let stderrStr = stderrBuf.toString("utf8");
        if (timedOut) {
          stderrStr = `${stderrStr}\n[Sandbox] Execution timed out after ${timeoutMs}ms and was terminated.`.trim();
        } else if (signal === "SIGXCPU" || signal === "SIGKILL") {
          stderrStr = `${stderrStr}\n[Sandbox] Process terminated by resource limit (${signal}).`.trim();
        }
        resolve({
          exitCode: timedOut ? 124 : (code ?? 1),
          stdout: stdoutBuf.toString("utf8"),
          stderr: stderrStr,
          durationMs: Date.now() - startedAt,
          truncated,
          timedOut,
          sandboxed: true,
        });
      });
    });
  } finally {
    await fsp.rm(jailRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function spawnSandboxedLongRunningProcess(options: {
  workspacePath: string;
  canonicalWorkspaceRoot: string;
  appRootPath: string;
  runtimeDirPath?: string;
  sessionBaseDir: string;
  userId: string;
  projectId: string;
  binary: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}): Promise<ChildProcess> {
  assertOsSandboxAvailable();

  const resolvedWorkspace = await fsp.realpath(options.workspacePath);
  const resolvedWsRoot = path.resolve(options.canonicalWorkspaceRoot);
  const resolvedAppRoot = path.resolve(options.appRootPath);
  const resolvedSessionDir = path.resolve(options.sessionBaseDir);
  const resolvedRuntimeDir = options.runtimeDirPath
    ? path.resolve(options.runtimeDirPath)
    : null;

  const escapedCmd = [options.binary, ...options.args]
    .map((t) => shellEscapeSingle(t))
    .join(" ");

  // Inside the new mount namespace:
  // 1. Bind-mount the allowed workspace, session dir, and runtime dir to temporary hold directories
  // 2. Mask /app/applet and canonicalWorkspaceRoot with empty tmpfs so neither source code, .env, nor other users' workspaces are visible
  // 3. Mask /tmp/cosmic-agent-mock-db.json with /dev/null
  // 4. Restore ONLY the single user's workspacePath, sessionBaseDir, and read-only runtimeDirPath
  // 5. Strip all Linux capabilities via setpriv (--no-new-privs --inh-caps=-all --bounding-set=-all --ambient-caps=-all)
  const scriptLines: string[] = [
    "set -e",
    "HOLD_BASE=$(mktemp -d /tmp/pix-hold-XXXXXX)",
    "mkdir -p \"$HOLD_BASE/ws\" \"$HOLD_BASE/sess\" \"$HOLD_BASE/rt\"",
    `mount --bind ${shellEscapeSingle(resolvedWorkspace)} "$HOLD_BASE/ws"`,
    `mount --bind ${shellEscapeSingle(resolvedSessionDir)} "$HOLD_BASE/sess"`,
  ];

  if (resolvedRuntimeDir && fs.existsSync(resolvedRuntimeDir)) {
    scriptLines.push(
      `mount --bind -o ro ${shellEscapeSingle(resolvedRuntimeDir)} "$HOLD_BASE/rt"`,
    );
  }

  if (fs.existsSync(resolvedAppRoot)) {
    scriptLines.push(
      `mount -t tmpfs -o size=16m,nosuid,nodev tmpfs ${shellEscapeSingle(resolvedAppRoot)}`,
    );
  }

  if (
    fs.existsSync(resolvedWsRoot) &&
    !resolvedWsRoot.startsWith(`${resolvedAppRoot}${path.sep}`)
  ) {
    scriptLines.push(
      `mount -t tmpfs -o size=16m,nosuid,nodev tmpfs ${shellEscapeSingle(resolvedWsRoot)}`,
    );
  }

  scriptLines.push(
    `mkdir -p ${shellEscapeSingle(resolvedWorkspace)}`,
    `mount --bind "$HOLD_BASE/ws" ${shellEscapeSingle(resolvedWorkspace)}`,
    `mkdir -p ${shellEscapeSingle(resolvedSessionDir)}`,
    `mount --bind "$HOLD_BASE/sess" ${shellEscapeSingle(resolvedSessionDir)}`,
  );

  if (resolvedRuntimeDir) {
    scriptLines.push(
      `mkdir -p ${shellEscapeSingle(resolvedRuntimeDir)}`,
      `mount --bind -o ro "$HOLD_BASE/rt" ${shellEscapeSingle(resolvedRuntimeDir)}`,
      `mount -o remount,ro,bind ${shellEscapeSingle(resolvedRuntimeDir)}`,
    );
  }

  scriptLines.push(
    'if [ -f /tmp/cosmic-agent-mock-db.json ]; then mount --bind /dev/null /tmp/cosmic-agent-mock-db.json || true; fi',
    'umount "$HOLD_BASE/ws" "$HOLD_BASE/sess" 2>/dev/null || true',
    'umount "$HOLD_BASE/rt" 2>/dev/null || true',
    'rm -rf "$HOLD_BASE" 2>/dev/null || true',
    `cd ${shellEscapeSingle(resolvedWorkspace)}`,
    `exec /usr/bin/prlimit --nofile=1024 --fsize=104857600 /usr/bin/setpriv --no-new-privs --inh-caps=-all --bounding-set=-all --ambient-caps=-all /bin/sh -c ${shellEscapeSingle(`exec ${escapedCmd}`)}`,
  );

  return spawn(
    "/usr/bin/unshare",
    ["--mount", "--ipc", "--uts", "--fork", "/bin/bash", "-c", scriptLines.join("\n")],
    {
      cwd: resolvedWorkspace,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
}
