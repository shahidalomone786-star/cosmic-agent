import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const JAILED_WORKSPACE_ROOT = "/workspace";
export const JAILED_EREN_HOME = "/tmp/eren-home";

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

export interface OsJailMountSpec {
  hostPath: string;
  jailPath: string;
  readOnly?: boolean;
}

export interface SpawnOsJailOptions {
  workspacePath: string;
  workspaceSubdir?: string;
  command: string;
  env: NodeJS.ProcessEnv;
  extraMounts?: OsJailMountSpec[];
  allowNetwork?: boolean;
  cpuLimitSeconds?: number;
  maxOpenFiles?: number;
  maxFileSizeBytes?: number;
  maxProcesses?: number;
  tmpfsSizeMb?: number;
  persistentTmpDir?: string;
  preferBash?: boolean;
  detached?: boolean;
}

export interface SpawnOsJailHandle {
  child: ChildProcess;
  jailRoot: string;
  jailedWorkspacePath: typeof JAILED_WORKSPACE_ROOT;
  jailedCwd: string;
  sandboxed: true;
  cleanup: () => Promise<void>;
}

const SANDBOX_REQUIRED_BINARIES = [
  "/usr/bin/unshare",
  "/usr/sbin/chroot",
  "/usr/bin/setpriv",
  "/usr/bin/prlimit",
  "/bin/mount",
];

const FORBIDDEN_EXTRA_JAIL_TARGETS = new Set([
  "/",
  "/bin",
  "/dev",
  "/etc",
  "/lib",
  "/lib64",
  "/proc",
  "/root",
  "/sbin",
  "/tmp",
  "/usr",
  JAILED_WORKSPACE_ROOT,
]);

let cachedCapabilityCheck: { checkedAt: number; ok: boolean; reason?: string } | null = null;

export function resetOsSandboxCapabilityCache(): void {
  cachedCapabilityCheck = null;
}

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

export function shellEscapeSingle(val: string): string {
  return `'${val.replace(/'/g, `'\\''`)}'`;
}

function normalizeSafeJailSubdir(subdir?: string): string {
  const raw = (subdir ?? "").trim();
  if (!raw || raw === "." || raw === "./") {
    return "";
  }
  const normalized = path.posix.normalize(raw.replaceAll("\\", "/"));
  if (
    normalized === "." ||
    normalized === ""
  ) {
    return "";
  }
  if (
    normalized.startsWith("/") ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.split("/").includes("..")
  ) {
    throw new Error(`Unsafe jailed subdirectory rejected: '${subdir}'`);
  }
  return normalized;
}

function validateExtraJailMountPath(jailPath: string): string {
  if (!jailPath || typeof jailPath !== "string" || jailPath.includes("\0")) {
    throw new Error("Invalid jail mount path.");
  }
  const normalized = path.posix.normalize(jailPath);
  if (
    !normalized.startsWith("/") ||
    normalized.split("/").includes("..") ||
    FORBIDDEN_EXTRA_JAIL_TARGETS.has(normalized)
  ) {
    throw new Error(`Forbidden jail mount target: '${jailPath}'`);
  }
  return normalized;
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

/**
 * Spawns a streaming shell command or long-running dev server strictly inside an
 * OS-level Linux namespace jail (`unshare --mount --pid --ipc --uts [--net] --fork`,
 * `chroot`, `prlimit`, and `setpriv --no-new-privs --inh-caps=-all`).
 *
 * Filesystem boundaries:
 * - The project workspace is bind-mounted ONLY to `/workspace` inside the jail.
 * - System runtime directories (`/usr`, `/bin`, `/lib`, `/lib64`, `/sbin`) are read-only.
 * - Host `/etc`, `/home`, `/root`, `/app`, and sibling workspaces are NEVER mounted.
 * - A fresh `/proc` is mounted inside the isolated PID namespace so host processes are invisible.
 * - Optional scoped mounts (such as the project's isolated ephemeral SQLite DB dir) are
 *   explicitly allowlisted.
 */
export async function spawnInOsJail(
  options: SpawnOsJailOptions,
): Promise<SpawnOsJailHandle> {
  assertOsSandboxAvailable();

  const resolvedWorkspace = await fsp.realpath(options.workspacePath);
  const relSubdir = normalizeSafeJailSubdir(options.workspaceSubdir);
  const jailedCwd = relSubdir
    ? path.posix.join(JAILED_WORKSPACE_ROOT, relSubdir)
    : JAILED_WORKSPACE_ROOT;

  const allowNetwork = options.allowNetwork ?? true;
  const maxOpenFiles = Math.max(128, Math.min(4096, Math.floor(options.maxOpenFiles ?? 1024)));
  const maxFileSizeBytes = Math.max(
    10 * 1024 * 1024,
    Math.floor(options.maxFileSizeBytes ?? 256 * 1024 * 1024),
  );
  const maxProcesses = Math.max(32, Math.min(1024, Math.floor(options.maxProcesses ?? 256)));
  const tmpfsSizeMb = Math.max(16, Math.min(1024, Math.floor(options.tmpfsSizeMb ?? 256)));
  const cpuLimitSeconds =
    typeof options.cpuLimitSeconds === "number" &&
    Number.isFinite(options.cpuLimitSeconds) &&
    options.cpuLimitSeconds > 0
      ? Math.max(5, Math.ceil(options.cpuLimitSeconds))
      : undefined;

  let resolvedPersistentTmpDir: string | null = null;
  if (options.persistentTmpDir && options.persistentTmpDir.trim()) {
    await fsp.mkdir(options.persistentTmpDir, { recursive: true, mode: 0o700 });
    const candidateTmp = await fsp.realpath(options.persistentTmpDir);
    if (
      candidateTmp === "/" ||
      FORBIDDEN_EXTRA_JAIL_TARGETS.has(candidateTmp)
    ) {
      throw new Error(`Unsafe persistentTmpDir rejected: '${options.persistentTmpDir}'`);
    }
    resolvedPersistentTmpDir = candidateTmp;
  }

  const validatedExtraMounts: Array<{
    hostPath: string;
    jailPath: string;
    readOnly: boolean;
  }> = [];
  for (const mountSpec of options.extraMounts ?? []) {
    if (!mountSpec?.hostPath || !fs.existsSync(mountSpec.hostPath)) {
      continue;
    }
    const resolvedHost = await fsp.realpath(mountSpec.hostPath);
    const safeTarget = validateExtraJailMountPath(mountSpec.jailPath);
    validatedExtraMounts.push({
      hostPath: resolvedHost,
      jailPath: safeTarget,
      readOnly: Boolean(mountSpec.readOnly),
    });
  }

  const jailRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "cosmic-eren-jail-"));
  let cleanedUp = false;
  const cleanup = async (): Promise<void> => {
    if (cleanedUp) return;
    cleanedUp = true;
    await fsp.rm(jailRoot, { recursive: true, force: true }).catch(() => undefined);
  };

  try {
    const roSystemDirs = [
      "/usr",
      "/bin",
      "/lib",
      ...(fs.existsSync("/lib64") ? ["/lib64"] : []),
      ...(fs.existsSync("/sbin") ? ["/sbin"] : []),
    ];

    const mountLines: string[] = [
      "set -e",
      // Prevent any mount changes from propagating back to the host mount namespace
      "mount --make-rprivate / 2>/dev/null || true",
      `mount --bind ${shellEscapeSingle(jailRoot)} ${shellEscapeSingle(jailRoot)}`,
      `mkdir -p ${shellEscapeSingle(path.join(jailRoot, "dev"))} ${shellEscapeSingle(path.join(jailRoot, "proc"))} ${shellEscapeSingle(path.join(jailRoot, "tmp"))} ${shellEscapeSingle(path.join(jailRoot, "etc"))} ${shellEscapeSingle(path.join(jailRoot, "workspace"))}`,
      `touch ${shellEscapeSingle(path.join(jailRoot, "dev/null"))} ${shellEscapeSingle(path.join(jailRoot, "dev/urandom"))} ${shellEscapeSingle(path.join(jailRoot, "dev/zero"))} ${shellEscapeSingle(path.join(jailRoot, "dev/random"))}`,
      `mount -t proc proc ${shellEscapeSingle(path.join(jailRoot, "proc"))}`,
      ...(resolvedPersistentTmpDir
        ? [
            `mount --bind ${shellEscapeSingle(resolvedPersistentTmpDir)} ${shellEscapeSingle(path.join(jailRoot, "tmp"))}`,
            `mount -o remount,bind,nosuid,nodev ${shellEscapeSingle(path.join(jailRoot, "tmp"))} 2>/dev/null || true`,
          ]
        : [
            `mount -t tmpfs -o size=${tmpfsSizeMb}m,nosuid,nodev tmpfs ${shellEscapeSingle(path.join(jailRoot, "tmp"))}`,
          ]),
      `mount --bind /dev/null ${shellEscapeSingle(path.join(jailRoot, "dev/null"))}`,
      `mount --bind /dev/urandom ${shellEscapeSingle(path.join(jailRoot, "dev/urandom"))}`,
      `mount --bind /dev/zero ${shellEscapeSingle(path.join(jailRoot, "dev/zero"))}`,
      `mount --bind /dev/random ${shellEscapeSingle(path.join(jailRoot, "dev/random"))}`,
      `ln -sf /proc/self/fd ${shellEscapeSingle(path.join(jailRoot, "dev/fd"))}`,
      `ln -sf /proc/self/fd/0 ${shellEscapeSingle(path.join(jailRoot, "dev/stdin"))}`,
      `ln -sf /proc/self/fd/1 ${shellEscapeSingle(path.join(jailRoot, "dev/stdout"))}`,
      `ln -sf /proc/self/fd/2 ${shellEscapeSingle(path.join(jailRoot, "dev/stderr"))}`,
      // Minimal synthetic /etc — NEVER mounts host /etc/passwd, /etc/shadow, or host /etc
      `printf '127.0.0.1 localhost\\n::1 localhost\\n' > ${shellEscapeSingle(path.join(jailRoot, "etc/hosts"))}`,
      `printf 'hosts: files dns\\n' > ${shellEscapeSingle(path.join(jailRoot, "etc/nsswitch.conf"))}`,
    ];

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

    // Read-only system runtime binaries & shared libraries
    for (const roPath of roSystemDirs) {
      const targetInJail = path.join(jailRoot, roPath);
      mountLines.push(
        `mkdir -p ${shellEscapeSingle(targetInJail)}`,
        `mount --bind -o ro ${shellEscapeSingle(roPath)} ${shellEscapeSingle(targetInJail)}`,
        `mount -o remount,ro,bind ${shellEscapeSingle(targetInJail)}`,
      );
    }

    // Strictly bind-mount ONLY this project's workspace to /workspace
    const workspaceMountTarget = path.join(jailRoot, "workspace");
    mountLines.push(
      `mount --bind ${shellEscapeSingle(resolvedWorkspace)} ${shellEscapeSingle(workspaceMountTarget)}`,
    );

    // Optional explicitly allowlisted scoped mounts (e.g., per-project ephemeral SQLite dir)
    for (const extra of validatedExtraMounts) {
      const targetInJail = path.join(jailRoot, extra.jailPath);
      const isDir = fs.statSync(extra.hostPath).isDirectory();
      if (isDir) {
        mountLines.push(`mkdir -p ${shellEscapeSingle(targetInJail)}`);
      } else {
        mountLines.push(
          `mkdir -p ${shellEscapeSingle(path.dirname(targetInJail))}`,
          `touch ${shellEscapeSingle(targetInJail)}`,
        );
      }
      if (extra.readOnly) {
        mountLines.push(
          `mount --bind -o ro ${shellEscapeSingle(extra.hostPath)} ${shellEscapeSingle(targetInJail)}`,
          `mount -o remount,ro,bind ${shellEscapeSingle(targetInJail)}`,
        );
      } else {
        mountLines.push(
          `mount --bind ${shellEscapeSingle(extra.hostPath)} ${shellEscapeSingle(targetInJail)}`,
        );
      }
    }

    const prlimitArgs = [
      `--nofile=${maxOpenFiles}`,
      `--fsize=${maxFileSizeBytes}`,
      ...(cpuLimitSeconds ? [`--cpu=${cpuLimitSeconds}`] : []),
    ].join(" ");

    const escapedUserCmd = shellEscapeSingle(options.command);
    const shellExec =
      options.preferBash === false
        ? `exec /bin/sh -c ${escapedUserCmd}`
        : `if [ -x /bin/bash ]; then exec /bin/bash -c ${escapedUserCmd}; elif [ -x /usr/bin/bash ]; then exec /usr/bin/bash -c ${escapedUserCmd}; else exec /bin/sh -c ${escapedUserCmd}; fi`;

    const innerBootstrap = [
      `mkdir -p ${shellEscapeSingle(JAILED_EREN_HOME)}`,
      `{ ulimit -u ${maxProcesses} 2>/dev/null || true; }`,
      `cd ${shellEscapeSingle(jailedCwd)}`,
      shellExec,
    ].join(" && ");

    mountLines.push(
      `exec /usr/sbin/chroot ${shellEscapeSingle(jailRoot)} /usr/bin/prlimit ${prlimitArgs} /usr/bin/setpriv --no-new-privs --inh-caps=-all --bounding-set=-all --ambient-caps=-all /bin/sh -c ${shellEscapeSingle(innerBootstrap)}`,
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

    const child = spawn("/usr/bin/unshare", unshareArgs, {
      cwd: resolvedWorkspace,
      env: {
        ...options.env,
        COSMIC_SANDBOXED: "1",
      },
      shell: false,
      detached: options.detached ?? process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    // Guarantee jailRoot cleanup when the jailed process terminates
    child.once("close", () => {
      void cleanup();
    });
    child.once("error", () => {
      void cleanup();
    });

    return {
      child,
      jailRoot,
      jailedWorkspacePath: JAILED_WORKSPACE_ROOT,
      jailedCwd,
      sandboxed: true,
      cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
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
      "mount --make-rprivate / 2>/dev/null || true",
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

  const scriptLines: string[] = [
    "set -e",
    "mount --make-rprivate / 2>/dev/null || true",
    "HOLD_BASE=$(mktemp -d /tmp/pix-hold-XXXXXX)",
    'mkdir -p "$HOLD_BASE/ws" "$HOLD_BASE/sess" "$HOLD_BASE/rt"',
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
