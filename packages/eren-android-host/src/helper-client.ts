/**
 * Copyright 2026 Google LLC
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 *
 * Adapted for Eren from google/artemis (commit 351ca8422f7b5b54e80a9c1ce03a222e02415b6b):
 * - artemis/runtime/helper_manager.py
 * - artemis/clients/accessibility_client.py
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { runAdbText } from "./adb";

export const HELPER_PACKAGE_NAME = "com.artemis.helper";
export const HELPER_SERVICE_NAME = `${HELPER_PACKAGE_NAME}/.ArtemisAccessibilityService`;
export const HELPER_TOKEN_RECEIVER = `${HELPER_PACKAGE_NAME}/.TokenReceiver`;
export const HELPER_TOKEN_ACTION = `${HELPER_PACKAGE_NAME}.SET_TOKEN`;
export const HELPER_DEVICE_PORT = 18888;
export const HELPER_MIN_PROTOCOL_VERSION = 2;
export const HELPER_TOKEN_HEADER = "X-Artemis-Token";

export interface BundledHelperManifest {
  package: string;
  version_code: number;
  version_name: string;
  sha256: string;
  built_at: string;
}

export interface HelperSession {
  serial: string;
  localPort: number;
  transportId: string | null;
  token: string;
  versionCode: number;
  protocolVersion: number;
}

export interface HelperPingResponse {
  success: boolean;
  service?: string;
  version_code?: number;
  version_name?: string;
  protocol_version?: number;
  token_set?: boolean;
  authenticated?: boolean;
  package?: string | null;
  activity?: string | null;
}

export function resolveBundledHelperAssets(): {
  apkPath: string;
  manifestPath: string;
  manifest: BundledHelperManifest | null;
  verifiedSha256: boolean;
} {
  const candidates = [
    path.resolve(
      import.meta.dirname,
      "../../../artifacts/api-server/src/eren/android/vendor/artemis-accessibility-helper",
    ),
    path.resolve(
      import.meta.dirname,
      "../src/eren/android/vendor/artemis-accessibility-helper",
    ),
    path.resolve(
      process.cwd(),
      "artifacts/api-server/src/eren/android/vendor/artemis-accessibility-helper",
    ),
    path.resolve(
      process.cwd(),
      "src/eren/android/vendor/artemis-accessibility-helper",
    ),
  ];
  const baseDir = candidates.find((dir) => fs.existsSync(dir)) ?? candidates[0]!;
  const apkPath = path.join(baseDir, "ArtemisAccessibilityHelper.apk");
  const manifestPath = path.join(baseDir, "helper_manifest.json");

  let manifest: BundledHelperManifest | null = null;
  let verifiedSha256 = false;
  if (fs.existsSync(manifestPath)) {
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as BundledHelperManifest;
    } catch {
      manifest = null;
    }
  }
  if (manifest && fs.existsSync(apkPath)) {
    const hash = crypto.createHash("sha256").update(fs.readFileSync(apkPath)).digest("hex");
    verifiedSha256 = hash === manifest.sha256;
  }

  return { apkPath, manifestPath, manifest, verifiedSha256 };
}

export class AccessibilityHelperClient {
  private readonly hostToken: string;
  private readonly sessions = new Map<string, HelperSession>();

  constructor(hostToken?: string) {
    this.hostToken = hostToken || crypto.randomBytes(24).toString("hex");
  }

  getSession(serial: string): HelperSession | null {
    return this.sessions.get(serial) ?? null;
  }

  async pushToken(serial: string): Promise<boolean> {
    const res = await runAdbText(
      [
        "shell",
        "am",
        "broadcast",
        "-n",
        HELPER_TOKEN_RECEIVER,
        "-a",
        HELPER_TOKEN_ACTION,
        "--es",
        "token",
        this.hostToken,
      ],
      { serial, timeoutMs: 8000 },
    );
    return res.ok;
  }

  async isHelperInstalled(serial: string): Promise<boolean> {
    const res = await runAdbText(["shell", "pm", "path", HELPER_PACKAGE_NAME], {
      serial,
      timeoutMs: 6000,
    });
    return res.ok && res.stdout.includes("package:");
  }

  async isAccessibilityServiceEnabled(serial: string): Promise<boolean> {
    const res = await runAdbText(
      ["shell", "settings", "get", "secure", "enabled_accessibility_services"],
      { serial, timeoutMs: 6000 },
    );
    return res.ok && res.stdout.includes(HELPER_SERVICE_NAME);
  }

  async installAndEnableHelper(serial: string): Promise<{ ok: boolean; detail: string }> {
    const assets = resolveBundledHelperAssets();
    if (!assets.verifiedSha256 || !assets.manifest || !fs.existsSync(assets.apkPath)) {
      return {
        ok: false,
        detail: "Bundled ArtemisAccessibilityHelper.apk missing or failed SHA-256 verification.",
      };
    }

    const installRes = await runAdbText(["install", "-r", "-g", assets.apkPath], {
      serial,
      timeoutMs: 60_000,
    });
    if (!installRes.ok) {
      return {
        ok: false,
        detail: `APK install failed: ${installRes.stderr || installRes.stdout}`,
      };
    }

    const currentRes = await runAdbText(
      ["shell", "settings", "get", "secure", "enabled_accessibility_services"],
      { serial, timeoutMs: 5000 },
    );
    const current = currentRes.stdout.trim();
    const parts = current && current !== "null" ? current.split(":").filter(Boolean) : [];
    if (!parts.includes(HELPER_SERVICE_NAME)) {
      parts.push(HELPER_SERVICE_NAME);
    }
    const joined = parts.join(":");
    await runAdbText(
      ["shell", "settings", "put", "secure", "enabled_accessibility_services", joined],
      { serial, timeoutMs: 5000 },
    );
    await runAdbText(["shell", "settings", "put", "secure", "accessibility_enabled", "1"], {
      serial,
      timeoutMs: 5000,
    });

    await this.pushToken(serial);
    return {
      ok: true,
      detail: `Installed ${assets.manifest.package} v${assets.manifest.version_name} and enabled AccessibilityService.`,
    };
  }

  async detectUiAutomationConflict(serial: string): Promise<"none" | "uiautomator2" | "appium"> {
    const ps = await runAdbText(["shell", "ps", "-A", "-o", "ARGS"], {
      serial,
      timeoutMs: 5000,
    });
    if (ps.stdout.includes("io.appium.uiautomator2")) return "appium";
    if (ps.stdout.includes("com.wetest.uia2.Main") || ps.stdout.includes("com.github.uiautomator")) {
      return "uiautomator2";
    }
    return "none";
  }

  async evictStaleUiAutomator2(serial: string): Promise<void> {
    await runAdbText(["shell", "pkill", "-f", "com.wetest.uia2.Main"], {
      serial,
      timeoutMs: 4000,
    });
  }

  async attach(
    serial: string,
    transportId: string | null,
    options?: { provision?: boolean },
  ): Promise<HelperSession> {
    const existing = this.sessions.get(serial);
    if (existing && (!transportId || existing.transportId === transportId)) {
      const ping = await this.pingPort(existing.localPort);
      if (ping?.success) {
        if (!ping.authenticated) {
          await this.pushToken(serial);
        }
        return existing;
      }
      this.sessions.delete(serial);
    } else if (existing && transportId && existing.transportId !== transportId) {
      await this.detach(serial);
    }

    if (options?.provision) {
      const installed = await this.isHelperInstalled(serial);
      const enabled = installed ? await this.isAccessibilityServiceEnabled(serial) : false;
      if (!installed || !enabled) {
        const prov = await this.installAndEnableHelper(serial);
        if (!prov.ok) {
          throw new Error(prov.detail);
        }
      }
    }

    const conflict = await this.detectUiAutomationConflict(serial);
    if (conflict === "appium") {
      throw new Error(
        "Appium UiAutomator2 server is holding UiAutomation on the device and suppresses AccessibilityService.",
      );
    }
    if (conflict === "uiautomator2") {
      await this.evictStaleUiAutomator2(serial);
      await new Promise((r) => setTimeout(r, 900));
    }

    const fwd = await runAdbText(
      ["forward", "tcp:0", `tcp:${HELPER_DEVICE_PORT}`],
      { serial, timeoutMs: 8000 },
    );
    const localPort = Number.parseInt(fwd.stdout.trim(), 10);
    if (!fwd.ok || !Number.isFinite(localPort) || localPort <= 0) {
      throw new Error(
        `Failed to allocate adb forward for helper on '${serial}': ${fwd.stderr || fwd.stdout}`,
      );
    }

    await this.pushToken(serial);
    const ping = await this.pingPort(localPort);
    if (!ping?.success) {
      await runAdbText(["forward", "--remove", `tcp:${localPort}`], {
        serial,
        timeoutMs: 4000,
      }).catch(() => undefined);
      throw new Error(
        `Artemis Accessibility Helper did not respond on forwarded port ${localPort}. Verify Settings > Accessibility > Artemis Accessibility Helper is turned on.`,
      );
    }

    const protocolVersion = Number(ping.protocol_version ?? 0);
    if (protocolVersion < HELPER_MIN_PROTOCOL_VERSION) {
      throw new Error(
        `Helper protocol_version=${protocolVersion} is older than required ${HELPER_MIN_PROTOCOL_VERSION}.`,
      );
    }

    const session: HelperSession = {
      serial,
      localPort,
      transportId,
      token: this.hostToken,
      versionCode: Number(ping.version_code ?? 0),
      protocolVersion,
    };
    this.sessions.set(serial, session);
    return session;
  }

  async detach(serial: string): Promise<void> {
    const existing = this.sessions.get(serial);
    if (!existing) return;
    this.sessions.delete(serial);
    await runAdbText(["forward", "--remove", `tcp:${existing.localPort}`], {
      serial,
      timeoutMs: 4000,
    }).catch(() => undefined);
  }

  async detachAll(): Promise<void> {
    const serials = Array.from(this.sessions.keys());
    for (const s of serials) {
      await this.detach(s);
    }
  }

  async pingPort(localPort: number): Promise<HelperPingResponse | null> {
    try {
      const res = await fetch(`http://127.0.0.1:${localPort}/ping`, {
        headers: { [HELPER_TOKEN_HEADER]: this.hostToken },
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) return null;
      return (await res.json()) as HelperPingResponse;
    } catch {
      return null;
    }
  }

  private async requestJson<T>(
    serial: string,
    transportId: string | null,
    urlPath: string,
    payload?: Record<string, unknown>,
  ): Promise<T> {
    let session = await this.attach(serial, transportId, { provision: false });
    const doFetch = async (sess: HelperSession) => {
      return fetch(`http://127.0.0.1:${sess.localPort}${urlPath}`, {
        method: payload ? "POST" : "GET",
        headers: {
          [HELPER_TOKEN_HEADER]: sess.token,
          ...(payload ? { "Content-Type": "application/json; charset=utf-8" } : {}),
        },
        ...(payload ? { body: JSON.stringify(payload) } : {}),
        signal: AbortSignal.timeout(8000),
      });
    };

    let res = await doFetch(session);
    if (res.status === 401) {
      await this.pushToken(serial);
      res = await doFetch(session);
    }
    if (!res.ok && !payload) {
      // Read-only retry after tunnel reattach
      await this.detach(serial);
      session = await this.attach(serial, transportId, { provision: false });
      res = await doFetch(session);
    }
    if (!res.ok) {
      throw new Error(`Helper HTTP ${res.status} on ${urlPath}: ${await res.text()}`);
    }
    return (await res.json()) as T;
  }

  async dumpSnapshot(serial: string, transportId: string | null): Promise<{
    success: boolean;
    xml?: string;
    elements?: Array<Record<string, unknown>>;
    has_screenshot?: boolean;
    screenshot_base64?: string;
    package?: string;
    activity?: string;
  }> {
    return this.requestJson(serial, transportId, "/snapshot?fields=xml");
  }

  async dumpElements(serial: string, transportId: string | null): Promise<{
    success: boolean;
    xml?: string;
    elements?: Array<Record<string, unknown>>;
  }> {
    return this.requestJson(serial, transportId, "/dump?fields=xml,elements");
  }

  async executeAction(
    serial: string,
    transportId: string | null,
    cmd: string,
    params: Record<string, unknown>,
  ): Promise<{ success: boolean; error?: string }> {
    return this.requestJson(serial, transportId, "/action", {
      cmd,
      ...params,
    });
  }
}
