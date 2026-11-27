/**
 * Authenticated outbound WebSocket relay client for the Local Eren Android Device Host.
 * Connects outbound over ws:// or wss:// to Eren (`/api/eren/android/relay`),
 * syncs discovered ADB devices, enforces per-device FIFO locking, and executes
 * observe / act / diagnose RPCs strictly for the authenticated host.
 */

import crypto from "node:crypto";
import os from "node:os";
import WebSocket from "ws";
import {
  captureScreencapPng,
  checkAdbRsaKeys,
  detectAdbStatus,
  discoverAdbDevices,
  type AdbProbeResult,
  type DiscoveredAdbDevice,
} from "./adb";
import { DeviceLockQueue } from "./device-lock";
import { AccessibilityHelperClient, resolveBundledHelperAssets } from "./helper-client";
import {
  captureObservationFallback,
  executeAdbInputFallback,
} from "./uiautomator-fallback";

export interface PairedHostCredentials {
  serverUrl: string;
  hostId: string;
  hostToken: string;
  hostName: string;
}

export interface HostRelayRpcMessage {
  type: "rpc_request";
  rpcId: string;
  method: "observe" | "act" | "diagnose" | "list_devices" | "health_check" | "install_helper";
  deviceSerial: string;
  timeoutMs: number;
  payload: Record<string, unknown>;
}

export interface HostClientDriver {
  detectAdb?: () => Promise<AdbProbeResult>;
  discoverDevices?: () => Promise<DiscoveredAdbDevice[]>;
  observe?: (serial: string, device?: DiscoveredAdbDevice) => Promise<Record<string, unknown>>;
  act?: (serial: string, payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
  diagnose?: (serial?: string) => Promise<Record<string, unknown>>;
  installHelper?: (serial: string) => Promise<Record<string, unknown>>;
}

export class ErenAndroidDeviceHostClient {
  private readonly credentials: PairedHostCredentials;
  private readonly lockQueue = new DeviceLockQueue();
  private readonly helperClient = new AccessibilityHelperClient();
  private readonly driver?: HostClientDriver;
  private ws: WebSocket | null = null;
  private stopped = false;
  private reconnectAttempts = 0;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private lastDevices: DiscoveredAdbDevice[] = [];

  constructor(credentials: PairedHostCredentials, options?: { driver?: HostClientDriver }) {
    this.credentials = credentials;
    this.driver = options?.driver;
  }

  static async claimPairingCode(input: {
    serverUrl: string;
    pairingCode: string;
    hostName?: string;
  }): Promise<PairedHostCredentials> {
    const base = input.serverUrl.replace(/\/+$/, "");
    const adb = await detectAdbStatus();
    const res = await fetch(`${base}/api/eren/android/hosts/pair/claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pairingCode: input.pairingCode.trim(),
        hostName: input.hostName || os.hostname(),
        platform: process.platform,
        hostVersion: "1.0.0",
        adbVersion: adb.version,
        adbPath: adb.adbPath,
      }),
    });
    const body = (await res.json().catch(() => ({}))) as {
      hostId?: string;
      hostToken?: string;
      hostName?: string;
      error?: string;
    };
    if (!res.ok || !body.hostId || !body.hostToken) {
      throw new Error(body.error || `Pairing claim failed with HTTP ${res.status}`);
    }
    return {
      serverUrl: base,
      hostId: body.hostId,
      hostToken: body.hostToken,
      hostName: body.hostName || input.hostName || os.hostname(),
    };
  }

  private buildRelayWsUrl(): string {
    const u = new URL(this.credentials.serverUrl);
    u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
    u.pathname = `${u.pathname.replace(/\/+$/, "")}/api/eren/android/relay`;
    u.searchParams.set("hostId", this.credentials.hostId);
    return u.toString();
  }

  async start(): Promise<void> {
    this.stopped = false;
    await this.connectOnce();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    await this.helperClient.detachAll();
    if (this.ws) {
      try {
        this.ws.close(1000, "Host shutting down cleanly");
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }

  private async connectOnce(): Promise<void> {
    if (this.stopped) return;
    const wsUrl = this.buildRelayWsUrl();
    const adb = this.driver?.detectAdb ? await this.driver.detectAdb() : await detectAdbStatus();
    const devices = adb.available
      ? this.driver?.discoverDevices
        ? await this.driver.discoverDevices()
        : await discoverAdbDevices()
      : [];
    this.lastDevices = devices;

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(wsUrl, {
        headers: {
          Authorization: `Bearer ${this.credentials.hostToken}`,
          "X-Eren-Host-Id": this.credentials.hostId,
        },
      });
      this.ws = ws;
      let settled = false;

      ws.once("open", () => {
        this.reconnectAttempts = 0;
        this.sendJson({
          type: "hello",
          hostId: this.credentials.hostId,
          hostName: this.credentials.hostName,
          platform: process.platform,
          hostVersion: "1.0.0",
          adbAvailable: adb.available,
          adbVersion: adb.version,
          adbPath: adb.adbPath,
          devices: this.enrichDeviceStatuses(devices),
          sentAt: new Date().toISOString(),
        });

        this.heartbeatTimer = setInterval(() => {
          void this.syncHeartbeatAndDevices();
        }, 10_000);
        this.heartbeatTimer.unref?.();

        if (!settled) {
          settled = true;
          resolve();
        }
      });

      ws.on("message", (raw) => {
        void this.handleMessage(raw.toString("utf8"));
      });

      ws.on("close", () => {
        if (this.heartbeatTimer) {
          clearInterval(this.heartbeatTimer);
          this.heartbeatTimer = null;
        }
        if (!this.stopped) {
          this.scheduleReconnect();
        }
        if (!settled) {
          settled = true;
          reject(new Error("Relay WebSocket closed before handshake completed."));
        }
      });

      ws.on("error", (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delayMs = Math.min(30_000, 1000 * Math.pow(2, this.reconnectAttempts));
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectOnce().catch(() => {
        this.scheduleReconnect();
      });
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  private sendJson(msg: Record<string, unknown>): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  private enrichDeviceStatuses(devices: DiscoveredAdbDevice[]): Array<Record<string, unknown>> {
    return devices.map((d) => ({
      ...d,
      helperSessionActive: Boolean(this.helperClient.getSession(d.serial)),
      locked: this.lockQueue.isLocked(d.serial),
    }));
  }

  private async syncHeartbeatAndDevices(): Promise<void> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const adb = this.driver?.detectAdb ? await this.driver.detectAdb() : await detectAdbStatus();
    const devices = adb.available
      ? this.driver?.discoverDevices
        ? await this.driver.discoverDevices()
        : await discoverAdbDevices()
      : [];
    this.lastDevices = devices;
    this.sendJson({
      type: "heartbeat",
      hostId: this.credentials.hostId,
      adbAvailable: adb.available,
      adbVersion: adb.version,
      devices: this.enrichDeviceStatuses(devices),
      sentAt: new Date().toISOString(),
    });
  }

  private async handleMessage(raw: string): Promise<void> {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }

    if (parsed.type !== "rpc_request") return;
    const req = parsed as unknown as HostRelayRpcMessage;
    const rpcId = req.rpcId;

    try {
      const result = await this.dispatchRpc(req);
      this.sendJson({
        type: "rpc_response",
        rpcId,
        ok: true,
        result,
      });
    } catch (err) {
      this.sendJson({
        type: "rpc_response",
        rpcId,
        ok: false,
        errorCode: "HOST_RPC_FAILED",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async dispatchRpc(req: HostRelayRpcMessage): Promise<Record<string, unknown>> {
    if (req.method === "list_devices") {
      const adb = this.driver?.detectAdb ? await this.driver.detectAdb() : await detectAdbStatus();
      const devices = adb.available
        ? this.driver?.discoverDevices
          ? await this.driver.discoverDevices()
          : await discoverAdbDevices()
        : [];
      this.lastDevices = devices;
      return { adb, devices: this.enrichDeviceStatuses(devices) };
    }

    if (req.method === "diagnose") {
      return this.driver?.diagnose
        ? await this.driver.diagnose(req.deviceSerial || undefined)
        : await this.runDiagnostics(req.deviceSerial || undefined);
    }

    const serial = req.deviceSerial;
    if (!serial) {
      throw new Error(`RPC '${req.method}' requires a target deviceSerial.`);
    }

    return await this.lockQueue.runExclusive(
      serial,
      async () => {
        const discovered = this.driver?.discoverDevices
          ? await this.driver.discoverDevices()
          : await discoverAdbDevices();
        const device =
          this.lastDevices.find((d) => d.serial === serial) ??
          discovered.find((d) => d.serial === serial);
        const transportId = device?.transportId ?? null;

        if (req.method === "health_check") {
          const diag = this.driver?.diagnose
            ? await this.driver.diagnose(serial)
            : await this.runDiagnostics(serial);
          return { device: device ?? null, diagnostics: diag };
        }

        if (req.method === "install_helper") {
          return this.driver?.installHelper
            ? await this.driver.installHelper(serial)
            : await this.helperClient.installAndEnableHelper(serial);
        }

        if (req.method === "observe") {
          return this.driver?.observe
            ? await this.driver.observe(serial, device)
            : await this.observeOnDevice(serial, transportId, device);
        }

        if (req.method === "act") {
          return this.driver?.act
            ? await this.driver.act(serial, req.payload)
            : await this.executeActionOnDevice(serial, transportId, req.payload);
        }

        throw new Error(`Unknown RPC method '${req.method}'.`);
      },
      { owner: req.rpcId, timeoutMs: Math.max(5000, req.timeoutMs || 30_000) },
    );
  }

  async observeOnDevice(
    serial: string,
    transportId: string | null,
    device?: DiscoveredAdbDevice,
  ): Promise<Record<string, unknown>> {
    // 1. Prefer Artemis Accessibility Helper atomic snapshot / dump
    try {
      const snap = await this.helperClient.dumpSnapshot(serial, transportId);
      let screenshotBase64 = snap.screenshot_base64 || "";
      let screenshotSha256 = "";
      let screenshotByteLength = 0;

      if (screenshotBase64) {
        const buf = Buffer.from(screenshotBase64, "base64");
        screenshotSha256 = crypto.createHash("sha256").update(buf).digest("hex");
        screenshotByteLength = buf.length;
      } else {
        const cap = await captureScreencapPng(serial);
        if (cap.ok) {
          screenshotBase64 = cap.base64;
          screenshotSha256 = cap.sha256;
          screenshotByteLength = cap.byteLength;
        }
      }

      if (screenshotBase64) {
        return {
          backend: "accessibility_helper",
          serial,
          screen: {
            width: device?.screenWidth ?? 1080,
            height: device?.screenHeight ?? 2400,
          },
          foregroundPackage: snap.package ?? device?.foregroundPackage ?? null,
          foregroundActivity: snap.activity ?? device?.foregroundActivity ?? null,
          xml: snap.xml ?? "",
          elements: snap.elements ?? [],
          screenshotBase64,
          screenshotMimeType: "image/png",
          screenshotSha256,
          screenshotByteLength,
        };
      }
    } catch {
      // Fall through cleanly to UIAutomator2/ADB fallback
    }

    // 2. UIAutomator2 / ADB fallback
    const fallback = await captureObservationFallback(serial);
    if (!fallback.ok) {
      throw new Error(fallback.error || `Unable to observe device '${serial}'.`);
    }
    return {
      backend: fallback.xml ? "uiautomator2_fallback" : "adb_screencap_only",
      serial,
      screen: {
        width: device?.screenWidth ?? 1080,
        height: device?.screenHeight ?? 2400,
      },
      foregroundPackage: device?.foregroundPackage ?? null,
      foregroundActivity: device?.foregroundActivity ?? null,
      xml: fallback.xml,
      elements: [],
      screenshotBase64: fallback.screenshotBase64,
      screenshotMimeType: "image/png",
      screenshotSha256: fallback.screenshotSha256,
      screenshotByteLength: fallback.screenshotByteLength,
    };
  }

  async executeActionOnDevice(
    serial: string,
    transportId: string | null,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const action = String(payload.action || "");
    const x = typeof payload.x === "number" ? payload.x : undefined;
    const y = typeof payload.y === "number" ? payload.y : undefined;
    const x1 = typeof payload.x1 === "number" ? payload.x1 : undefined;
    const y1 = typeof payload.y1 === "number" ? payload.y1 : undefined;
    const x2 = typeof payload.x2 === "number" ? payload.x2 : undefined;
    const y2 = typeof payload.y2 === "number" ? payload.y2 : undefined;

    // Try helper first for Accessibility gestures & direct text entry
    let helperErr: string | undefined;
    try {
      if (action === "click" && x !== undefined && y !== undefined) {
        const res = await this.helperClient.executeAction(serial, transportId, "tap", { x, y });
        if (res.success) return { ok: true, backend: "accessibility_helper" };
        helperErr = res.error;
      } else if (action === "double_tap" && x !== undefined && y !== undefined) {
        const res = await this.helperClient.executeAction(serial, transportId, "double_tap", { x, y });
        if (res.success) return { ok: true, backend: "accessibility_helper" };
        helperErr = res.error;
      } else if (action === "long_press" && x !== undefined && y !== undefined) {
        const res = await this.helperClient.executeAction(serial, transportId, "long_press", {
          x,
          y,
          duration: Number(payload.durationMs ?? 1000),
        });
        if (res.success) return { ok: true, backend: "accessibility_helper" };
        helperErr = res.error;
      } else if (
        (action === "swipe" || action === "scroll") &&
        x1 !== undefined &&
        y1 !== undefined &&
        x2 !== undefined &&
        y2 !== undefined
      ) {
        const res = await this.helperClient.executeAction(serial, transportId, "swipe", {
          x1,
          y1,
          x2,
          y2,
          duration: Number(payload.durationMs ?? 350),
        });
        if (res.success) return { ok: true, backend: "accessibility_helper" };
        helperErr = res.error;
      } else if (action === "type_text") {
        if (x !== undefined && y !== undefined) {
          await this.helperClient.executeAction(serial, transportId, "tap", { x, y });
          await new Promise((r) => setTimeout(r, 350));
        }
        const res = await this.helperClient.executeAction(serial, transportId, "type", {
          text: String(payload.text ?? ""),
          append: Boolean(payload.append),
        });
        if (res.success) return { ok: true, backend: "accessibility_helper" };
        helperErr = res.error;
      } else if (action === "clear_text") {
        if (x !== undefined && y !== undefined) {
          await this.helperClient.executeAction(serial, transportId, "tap", { x, y });
          await new Promise((r) => setTimeout(r, 250));
        }
        const res = await this.helperClient.executeAction(serial, transportId, "clear", {});
        if (res.success) return { ok: true, backend: "accessibility_helper" };
        helperErr = res.error;
      } else if (action === "back" || action === "home" || action === "recents" || action === "app_switch") {
        const globalAction = action === "app_switch" ? "recents" : action;
        const res = await this.helperClient.executeAction(serial, transportId, "global", {
          action: globalAction,
        });
        if (res.success) return { ok: true, backend: "accessibility_helper" };
        helperErr = res.error;
      }
    } catch (err) {
      helperErr = err instanceof Error ? err.message : String(err);
    }

    // Fallback to ADB / UIAutomator2
    const fb = await executeAdbInputFallback(serial, {
      action,
      x,
      y,
      x1,
      y1,
      x2,
      y2,
      durationMs: typeof payload.durationMs === "number" ? payload.durationMs : undefined,
      text: typeof payload.text === "string" ? payload.text : undefined,
      key: typeof payload.key === "string" ? payload.key : undefined,
      packageName: typeof payload.packageName === "string" ? payload.packageName : undefined,
      activityName: typeof payload.activityName === "string" ? payload.activityName : undefined,
    });
    if (!fb.ok) {
      throw new Error(fb.error || helperErr || `Action '${action}' failed on '${serial}'.`);
    }
    return { ok: true, backend: "uiautomator2_fallback" };
  }

  async runDiagnostics(serial?: string): Promise<Record<string, unknown>> {
    const probes: AdbProbeResult[] = [];
    const adb = await detectAdbStatus();
    probes.push({
      id: "adb_binary",
      label: "Local ADB Binary",
      status: adb.available ? "pass" : "fail",
      isBlocker: true,
      detail: adb.available
        ? `ADB detected: ${adb.version ?? adb.adbPath}`
        : adb.error || "ADB not detected on host.",
      ...(adb.available
        ? {}
        : { remediation: "Install Android Platform Tools (`adb`) on your local workstation and add it to PATH." }),
    });

    probes.push(checkAdbRsaKeys());

    const devices = adb.available ? await discoverAdbDevices() : [];
    const target = serial ? devices.find((d) => d.serial === serial) : devices[0];
    probes.push({
      id: "device_connection",
      label: "Android Device Discovery",
      status: !target
        ? "fail"
        : target.connectionState === "online"
          ? "pass"
          : "fail",
      isBlocker: true,
      detail: !target
        ? "No connected Android device or emulator detected."
        : target.connectionState === "online"
          ? `${target.model} (${target.serial}, ${target.transport}) is online.`
          : `${target.serial} state is '${target.connectionState}'.`,
      ...(!target || target.connectionState !== "online"
        ? {
            remediation:
              target?.connectionState === "unauthorized"
                ? "Unlock your Android phone and tap 'Allow USB debugging'."
                : "Connect an Android phone with USB Debugging enabled or start an Android emulator.",
          }
        : {}),
    });

    const assets = resolveBundledHelperAssets();
    if (target && target.connectionState === "online") {
      const installed = await this.helperClient.isHelperInstalled(target.serial);
      const enabled = installed ? await this.helperClient.isAccessibilityServiceEnabled(target.serial) : false;
      probes.push({
        id: "helper_apk",
        label: "Artemis Accessibility Helper APK",
        status: installed ? "pass" : "warn",
        isBlocker: false,
        detail: installed
          ? "com.artemis.helper is installed."
          : `Bundled APK (sha256 verified=${assets.verifiedSha256}) not installed yet; UIAutomator fallback will be used until installed.`,
        ...(installed
          ? {}
          : { remediation: "Click 'Provision Helper APK' in Eren Live Cockpit or run `install_helper`." }),
      });
      probes.push({
        id: "accessibility_service",
        label: "Accessibility Service Binding",
        status: enabled ? "pass" : "warn",
        isBlocker: false,
        detail: enabled
          ? "ArtemisAccessibilityService is enabled."
          : "Accessibility service not enabled yet (restricted settings on Android 13+ may require manual toggle).",
      });
    }

    const blockers = probes.filter((p) => p.isBlocker && p.status === "fail");
    const warns = probes.filter((p) => p.status !== "pass");
    const verdict = blockers.length > 0 ? "blocked" : warns.length > 0 ? "degraded" : "ready";
    return {
      verdict,
      checkedAt: new Date().toISOString(),
      probes,
    };
  }
}
