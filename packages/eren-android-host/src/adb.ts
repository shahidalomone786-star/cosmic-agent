/**
 * Local ADB detection, device discovery, health diagnostics, and PNG screencap wrapper.
 * Executes `adb` strictly via `execFile` with explicit argument arrays (never `shell: true`).
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface AdbCommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number | null;
}

export interface DiscoveredAdbDevice {
  serial: string;
  connectionState: "online" | "offline" | "unauthorized" | "disconnected";
  transportId: string | null;
  transport: "usb" | "tcp" | "emulator" | "unknown";
  model: string;
  manufacturer: string | null;
  androidVersion: string | null;
  sdkInt: number | null;
  screenWidth: number;
  screenHeight: number;
  foregroundPackage: string | null;
  foregroundActivity: string | null;
}

export interface AdbProbeResult {
  id: string;
  label: string;
  status: "pass" | "warn" | "fail";
  isBlocker: boolean;
  detail: string;
  remediation?: string;
}

export function resolveAdbBinary(): string {
  return process.env.EREN_ADB_PATH?.trim() || process.env.ADB_PATH?.trim() || "adb";
}

export async function runAdbText(
  args: string[],
  options?: { serial?: string; timeoutMs?: number },
): Promise<AdbCommandResult> {
  const adbBin = resolveAdbBinary();
  const fullArgs = options?.serial ? ["-s", options.serial, ...args] : args;
  try {
    const { stdout, stderr } = await execFileAsync(adbBin, fullArgs, {
      timeout: options?.timeoutMs ?? 12_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    return { ok: true, stdout: stdout ?? "", stderr: stderr ?? "", code: 0 };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; code?: number; message?: string };
    return {
      ok: false,
      stdout: typeof e.stdout === "string" ? e.stdout : "",
      stderr: typeof e.stderr === "string" ? e.stderr : e.message || "adb command failed",
      code: typeof e.code === "number" ? e.code : null,
    };
  }
}

export async function runAdbBuffer(
  args: string[],
  options?: { serial?: string; timeoutMs?: number },
): Promise<{ ok: boolean; buffer: Buffer; stderr: string }> {
  const adbBin = resolveAdbBinary();
  const fullArgs = options?.serial ? ["-s", options.serial, ...args] : args;
  try {
    const { stdout, stderr } = await execFileAsync(adbBin, fullArgs, {
      timeout: options?.timeoutMs ?? 15_000,
      encoding: "buffer",
      maxBuffer: 32 * 1024 * 1024,
    });
    return {
      ok: true,
      buffer: Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout)),
      stderr: Buffer.isBuffer(stderr) ? stderr.toString("utf8") : String(stderr || ""),
    };
  } catch (err: unknown) {
    const e = err as { stderr?: Buffer | string; message?: string };
    return {
      ok: false,
      buffer: Buffer.alloc(0),
      stderr:
        Buffer.isBuffer(e.stderr)
          ? e.stderr.toString("utf8")
          : typeof e.stderr === "string"
            ? e.stderr
            : e.message || "adb binary capture failed",
    };
  }
}

export async function detectAdbStatus(): Promise<{
  available: boolean;
  adbPath: string;
  version: string | null;
  error?: string;
}> {
  const adbPath = resolveAdbBinary();
  const res = await runAdbText(["version"], { timeoutMs: 5000 });
  if (!res.ok) {
    return {
      available: false,
      adbPath,
      version: null,
      error: res.stderr || "ADB executable not found on PATH.",
    };
  }
  const firstLine = res.stdout.split(/\r?\n/)[0]?.trim() || null;
  return {
    available: true,
    adbPath,
    version: firstLine,
  };
}

export function checkAdbRsaKeys(): AdbProbeResult {
  const androidDir = path.join(os.homedir(), ".android");
  const privKey = path.join(androidDir, "adbkey");
  const pubKey = path.join(androidDir, "adbkey.pub");
  const hasPriv = fs.existsSync(privKey);
  const hasPub = fs.existsSync(pubKey);

  if (!hasPriv && !hasPub) {
    return {
      id: "adb_rsa_keys",
      label: "ADB RSA Trust Keys",
      status: "warn",
      isBlocker: false,
      detail: "No ~/.android/adbkey pair generated yet; ADB will create one on first server start.",
      remediation: "Run `adb start-server` locally and accept the USB debugging RSA prompt on your Android phone.",
    };
  }
  if (hasPriv !== hasPub) {
    return {
      id: "adb_rsa_keys",
      label: "ADB RSA Trust Keys",
      status: "fail",
      isBlocker: false,
      detail: "Half-present ADB RSA keypair detected in ~/.android/ (possible corrupted keypair).",
      remediation: "Delete ~/.android/adbkey and ~/.android/adbkey.pub, restart adb (`adb kill-server && adb start-server`), and re-authorize USB debugging.",
    };
  }
  const privSize = fs.statSync(privKey).size;
  if (privSize < 256) {
    return {
      id: "adb_rsa_keys",
      label: "ADB RSA Trust Keys",
      status: "fail",
      isBlocker: false,
      detail: "ADB private key appears truncated or corrupted.",
      remediation: "Regenerate ~/.android/adbkey* and accept the authorization prompt on the device.",
    };
  }
  return {
    id: "adb_rsa_keys",
    label: "ADB RSA Trust Keys",
    status: "pass",
    isBlocker: false,
    detail: "ADB RSA keypair is present and intact.",
  };
}

export function inferDeviceTransport(serial: string, rawAttrs: string): "usb" | "tcp" | "emulator" | "unknown" {
  if (serial.startsWith("emulator-")) return "emulator";
  if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(serial) || rawAttrs.includes("adb-tls-connect")) {
    return "tcp";
  }
  if (rawAttrs.includes("usb:")) return "usb";
  return serial ? "usb" : "unknown";
}

export async function discoverAdbDevices(): Promise<DiscoveredAdbDevice[]> {
  const listRes = await runAdbText(["devices", "-l"], { timeoutMs: 8000 });
  if (!listRes.ok) return [];

  const devices: DiscoveredAdbDevice[] = [];
  const lines = listRes.stdout.split(/\r?\n/).slice(1);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    const serial = parts[0];
    const state = parts[1];
    if (!serial || !state) continue;

    const rest = parts.slice(2).join(" ");
    const transportMatch = /transport_id:([^\s]+)/.exec(rest);
    const modelMatch = /model:([^\s]+)/.exec(rest);
    const transport = inferDeviceTransport(serial, rest);

    const connectionState: DiscoveredAdbDevice["connectionState"] =
      state === "device"
        ? "online"
        : state === "unauthorized"
          ? "unauthorized"
          : state === "offline"
            ? "offline"
            : "disconnected";

    let screenWidth = 1080;
    let screenHeight = 2400;
    let manufacturer: string | null = null;
    let androidVersion: string | null = null;
    let sdkInt: number | null = null;
    let foregroundPackage: string | null = null;
    let foregroundActivity: string | null = null;
    let model = modelMatch?.[1]?.replace(/_/g, " ") || serial;

    if (connectionState === "online") {
      const [wmRes, propsRes, focusRes] = await Promise.all([
        runAdbText(["shell", "wm", "size"], { serial, timeoutMs: 5000 }),
        runAdbText(
          [
            "shell",
            "getprop ro.product.model; getprop ro.product.manufacturer; getprop ro.build.version.release; getprop ro.build.version.sdk",
          ],
          { serial, timeoutMs: 5000 },
        ),
        runAdbText(["shell", "dumpsys", "window", "displays"], { serial, timeoutMs: 5000 }),
      ]);

      const wmMatch = /(?:Override|Physical)\s+size:\s*(\d+)x(\d+)/i.exec(wmRes.stdout);
      if (wmMatch) {
        screenWidth = Number.parseInt(wmMatch[1]!, 10) || 1080;
        screenHeight = Number.parseInt(wmMatch[2]!, 10) || 2400;
      }

      const propLines = propsRes.stdout.split(/\r?\n/).map((s) => s.trim());
      if (propLines[0]) model = propLines[0];
      if (propLines[1]) manufacturer = propLines[1];
      if (propLines[2]) androidVersion = propLines[2];
      if (propLines[3]) {
        const parsedSdk = Number.parseInt(propLines[3], 10);
        if (Number.isFinite(parsedSdk)) sdkInt = parsedSdk;
      }

      const focusMatch =
        /mCurrentFocus=Window\{[^\s]+\s+\S+\s+([A-Za-z0-9_.$]+)\/([A-Za-z0-9_.$/]+)\}/.exec(
          focusRes.stdout,
        ) ||
        /mFocusedApp=ActivityRecord\{[^\s]+\s+\S+\s+([A-Za-z0-9_.$]+)\/([A-Za-z0-9_.$/]+)/.exec(
          focusRes.stdout,
        );
      if (focusMatch) {
        foregroundPackage = focusMatch[1] ?? null;
        foregroundActivity = focusMatch[2] ?? null;
      }
    }

    devices.push({
      serial,
      connectionState,
      transportId: transportMatch?.[1] ?? null,
      transport,
      model,
      manufacturer,
      androidVersion,
      sdkInt,
      screenWidth,
      screenHeight,
      foregroundPackage,
      foregroundActivity,
    });
  }

  return devices;
}

export async function captureScreencapPng(serial: string): Promise<{
  ok: boolean;
  base64: string;
  sha256: string;
  byteLength: number;
  error?: string;
}> {
  const crypto = await import("node:crypto");
  const res = await runAdbBuffer(["exec-out", "screencap", "-p"], {
    serial,
    timeoutMs: 12_000,
  });
  if (!res.ok || res.buffer.length < 32) {
    return {
      ok: false,
      base64: "",
      sha256: "",
      byteLength: 0,
      error: res.stderr || "Failed to capture PNG screenshot via adb exec-out screencap -p.",
    };
  }
  const sha256 = crypto.createHash("sha256").update(res.buffer).digest("hex");
  return {
    ok: true,
    base64: res.buffer.toString("base64"),
    sha256,
    byteLength: res.buffer.length,
  };
}
