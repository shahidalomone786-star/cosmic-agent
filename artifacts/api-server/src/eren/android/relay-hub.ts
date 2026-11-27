/**
 * Server-side Eren Android Device Host Relay Hub, Pairing Authority,
 * Per-Device FIFO Execution Queue, and Live Cockpit Screen Broadcaster.
 */

import crypto from "node:crypto";
import type http from "node:http";
import type net from "node:net";
import { and, db, desc, eq, androidDeviceHostsTable, androidDevicesTable, androidPairingCodesTable } from "@workspace/db";
import { WebSocket, WebSocketServer } from "ws";
import { getUserForSession, SESSION_COOKIE } from "../../lib/auth";
import { logger } from "../../lib/logger";
import type {
  AndroidDeviceConnectionState,
  AndroidDeviceRecord,
  AndroidDeviceTransport,
  AndroidHostRecord,
  AndroidHostRelayRpcRequest,
  AndroidObservationBackend,
} from "./types";

const HOST_CONNECTIONS_KEY = Symbol.for("eren.android.hostConnections");
const DEVICE_LOCKS_KEY = Symbol.for("eren.android.deviceLocks");
const LIVE_SUBSCRIBERS_KEY = Symbol.for("eren.android.liveSubscribers");

interface PendingRpc {
  resolve: (result: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  deviceSerial: string;
}

interface ActiveHostConnection {
  hostId: string;
  userId: string;
  ws: WebSocket;
  connectedAt: string;
  pendingRpcs: Map<string, PendingRpc>;
}

const g = globalThis as typeof globalThis & {
  [HOST_CONNECTIONS_KEY]?: Map<string, ActiveHostConnection>;
  [DEVICE_LOCKS_KEY]?: Map<string, Promise<void>>;
  [LIVE_SUBSCRIBERS_KEY]?: Map<string, Set<WebSocket>>;
};

const hostConnections = (g[HOST_CONNECTIONS_KEY] ??= new Map());
const deviceLockQueues = (g[DEVICE_LOCKS_KEY] ??= new Map());
const liveSubscribers = (g[LIVE_SUBSCRIBERS_KEY] ??= new Map());

function hashToken(raw: string): string {
  return crypto.createHash("sha256").update(raw, "utf8").digest("hex");
}

function timingSafeHexEquals(aHex: string, bHex: string): boolean {
  if (!aHex || !bHex || aHex.length !== bHex.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(aHex, "hex"), Buffer.from(bHex, "hex"));
  } catch {
    return false;
  }
}

export function serializeHostRow(
  row: typeof androidDeviceHostsTable.$inferSelect,
): AndroidHostRecord {
  const isLive = hostConnections.has(row.id) && !row.revokedAt;
  return {
    id: row.id,
    userId: row.userId,
    hostName: row.hostName,
    platform: row.platform,
    hostVersion: row.hostVersion,
    adbVersion: row.adbVersion ?? null,
    adbPath: row.adbPath ?? null,
    status: row.revokedAt
      ? "disconnected"
      : isLive
        ? "connected"
        : (row.status as AndroidHostRecord["status"]),
    lastHeartbeatAt: row.lastHeartbeatAt ? new Date(row.lastHeartbeatAt).toISOString() : null,
    pairedAt: new Date(row.pairedAt).toISOString(),
    revokedAt: row.revokedAt ? new Date(row.revokedAt).toISOString() : null,
    capabilities: (row.capabilities ?? {}) as Record<string, unknown>,
  };
}

export function serializeDeviceRow(
  row: typeof androidDevicesTable.$inferSelect,
): AndroidDeviceRecord {
  const hostLive = hostConnections.has(row.hostId);
  return {
    id: row.id,
    userId: row.userId,
    hostId: row.hostId,
    serial: row.serial,
    transportId: row.transportId ?? null,
    transport: (row.transport || "usb") as AndroidDeviceTransport,
    model: row.model,
    manufacturer: row.manufacturer ?? null,
    androidVersion: row.androidVersion ?? null,
    sdkInt: row.sdkInt ?? null,
    connectionState: hostLive
      ? ((row.connectionState || "offline") as AndroidDeviceConnectionState)
      : "disconnected",
    helperInstalled: Boolean(row.helperInstalled),
    helperEnabled: Boolean(row.helperEnabled),
    helperVersionCode: row.helperVersionCode ?? null,
    helperProtocolVersion: row.helperProtocolVersion ?? null,
    activeBackend: (row.activeBackend || "unavailable") as AndroidObservationBackend,
    screenWidth: row.screenWidth,
    screenHeight: row.screenHeight,
    foregroundPackage: row.foregroundPackage ?? null,
    foregroundActivity: row.foregroundActivity ?? null,
    selectedForUser: Boolean(row.selectedForUser),
    lastHeartbeatAt: row.lastHeartbeatAt ? new Date(row.lastHeartbeatAt).toISOString() : null,
    lastObservationAt: row.lastObservationAt
      ? new Date(row.lastObservationAt).toISOString()
      : null,
    diagnostics: (row.diagnostics ?? {}) as Record<string, unknown>,
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
}

/**
 * Per-device server-side FIFO execution lock. Prevents two Eren workflows or endpoints
 * from interleaving RPCs on the same Android device.
 */
export async function withServerDeviceLock<T>(
  deviceId: string,
  fn: () => Promise<T>,
  timeoutMs = 45_000,
): Promise<T> {
  const prev = deviceLockQueues.get(deviceId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.catch(() => undefined).then(() => current);
  deviceLockQueues.set(deviceId, chained);

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      prev.catch(() => undefined),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Timed out waiting for Android device lock '${deviceId}'.`)),
          timeoutMs,
        );
      }),
    ]);
    if (timer) clearTimeout(timer);
    return await fn();
  } finally {
    if (timer) clearTimeout(timer);
    release();
    if (deviceLockQueues.get(deviceId) === chained) {
      deviceLockQueues.delete(deviceId);
    }
  }
}

export async function createAndroidPairingCode(
  userId: string,
  hostNameHint?: string,
): Promise<{
  id: string;
  pairingCode: string;
  expiresAt: string;
}> {
  const rawToken = crypto.randomBytes(6).toString("hex").toUpperCase();
  const pairingCode = `EREN-${rawToken.slice(0, 4)}-${rawToken.slice(4, 8)}-${rawToken.slice(8, 12)}`;
  const id = `apair-${crypto.randomUUID().slice(0, 12)}`;
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

  await db.insert(androidPairingCodesTable).values({
    id,
    userId,
    codeHash: hashToken(pairingCode),
    hostNameHint: hostNameHint?.trim().slice(0, 120) || null,
    expiresAt,
    claimedAt: null,
    claimedHostId: null,
    createdAt: new Date(),
  });

  return {
    id,
    pairingCode,
    expiresAt: expiresAt.toISOString(),
  };
}

export async function claimAndroidPairingCode(input: {
  pairingCode: string;
  hostName?: string;
  platform?: string;
  hostVersion?: string;
  adbVersion?: string | null;
  adbPath?: string | null;
}): Promise<{
  hostId: string;
  userId: string;
  hostName: string;
  hostToken: string;
}> {
  const normalizedCode = input.pairingCode.trim().toUpperCase();
  const candidateHash = hashToken(normalizedCode);

  const [codeRow] = await db
    .select()
    .from(androidPairingCodesTable)
    .where(eq(androidPairingCodesTable.codeHash, candidateHash))
    .limit(1);

  if (!codeRow || !timingSafeHexEquals(codeRow.codeHash, candidateHash)) {
    throw new Error("Invalid Android host pairing code.");
  }
  if (codeRow.claimedAt) {
    throw new Error("Pairing code has already been claimed.");
  }
  if (new Date(codeRow.expiresAt).getTime() <= Date.now()) {
    throw new Error("Pairing code has expired. Generate a new code in Eren Live Cockpit.");
  }

  const hostId = `ahost-${crypto.randomUUID().slice(0, 12)}`;
  const hostToken = `eah_${crypto.randomBytes(32).toString("hex")}`;
  const hostName =
    input.hostName?.trim().slice(0, 120) || codeRow.hostNameHint || "Local Android Host";
  const now = new Date();

  await db.insert(androidDeviceHostsTable).values({
    id: hostId,
    userId: codeRow.userId,
    hostName,
    platform: input.platform?.trim().slice(0, 40) || "linux",
    hostVersion: input.hostVersion?.trim().slice(0, 40) || "1.0.0",
    adbVersion: input.adbVersion?.trim().slice(0, 160) || null,
    adbPath: input.adbPath?.trim().slice(0, 260) || null,
    tokenHash: hashToken(hostToken),
    status: "disconnected",
    lastHeartbeatAt: null,
    capabilities: {},
    pairedAt: now,
    revokedAt: null,
    createdAt: now,
    updatedAt: now,
  });

  await db
    .update(androidPairingCodesTable)
    .set({ claimedAt: now, claimedHostId: hostId })
    .where(eq(androidPairingCodesTable.id, codeRow.id));

  return {
    hostId,
    userId: codeRow.userId,
    hostName,
    hostToken,
  };
}

export async function authenticateAndroidHostCredentials(
  hostId: string,
  rawToken: string,
): Promise<{ ok: boolean; host?: typeof androidDeviceHostsTable.$inferSelect }> {
  if (!hostId || !rawToken) return { ok: false };
  const [host] = await db
    .select()
    .from(androidDeviceHostsTable)
    .where(eq(androidDeviceHostsTable.id, hostId))
    .limit(1);

  if (!host || host.revokedAt) return { ok: false };
  const candidateHash = hashToken(rawToken.trim());
  if (!timingSafeHexEquals(host.tokenHash, candidateHash)) {
    return { ok: false };
  }
  return { ok: true, host };
}

export async function listUserAndroidHosts(userId: string): Promise<AndroidHostRecord[]> {
  const rows = await db
    .select()
    .from(androidDeviceHostsTable)
    .where(eq(androidDeviceHostsTable.userId, userId))
    .orderBy(desc(androidDeviceHostsTable.updatedAt));
  return rows.map(serializeHostRow);
}

export async function listUserAndroidDevices(userId: string): Promise<AndroidDeviceRecord[]> {
  const rows = await db
    .select()
    .from(androidDevicesTable)
    .where(eq(androidDevicesTable.userId, userId))
    .orderBy(desc(androidDevicesTable.selectedForUser), desc(androidDevicesTable.updatedAt));
  return rows.map(serializeDeviceRow);
}

export async function getUserAndroidDevice(
  userId: string,
  deviceId?: string | null,
): Promise<AndroidDeviceRecord | null> {
  if (deviceId) {
    const [row] = await db
      .select()
      .from(androidDevicesTable)
      .where(
        and(eq(androidDevicesTable.id, deviceId), eq(androidDevicesTable.userId, userId)),
      )
      .limit(1);
    return row ? serializeDeviceRow(row) : null;
  }

  const devices = await listUserAndroidDevices(userId);
  return (
    devices.find((d) => d.selectedForUser && d.connectionState === "online") ??
    devices.find((d) => d.connectionState === "online") ??
    devices[0] ??
    null
  );
}

export interface AndroidDeviceSelectionSnapshot {
  hosts: AndroidHostRecord[];
  connectedHosts: AndroidHostRecord[];
  devices: AndroidDeviceRecord[];
  onlineDevices: AndroidDeviceRecord[];
  selectedDevice: AndroidDeviceRecord | null;
  requiresSelection: boolean;
  hasAnyHost: boolean;
  hasConnectedHost: boolean;
  hasOnlineDevice: boolean;
}

export async function resolveAndroidDeviceSelectionForUser(
  userId: string,
  preferredDeviceId?: string | null,
): Promise<AndroidDeviceSelectionSnapshot> {
  const [hosts, devices] = await Promise.all([
    listUserAndroidHosts(userId),
    listUserAndroidDevices(userId),
  ]);
  const connectedHosts = hosts.filter((h) => h.status === "connected" && !h.revokedAt);
  const onlineDevices = devices.filter(
    (d) => d.connectionState === "online" || d.connectionState === "busy",
  );

  let selectedDevice: AndroidDeviceRecord | null = null;
  if (preferredDeviceId?.trim()) {
    const id = preferredDeviceId.trim();
    selectedDevice =
      onlineDevices.find((d) => d.id === id || d.serial === id) ??
      devices.find((d) => d.id === id || d.serial === id) ??
      null;
  } else {
    const explicitSelected = onlineDevices.find((d) => d.selectedForUser) ?? null;
    if (explicitSelected) {
      selectedDevice = explicitSelected;
    } else if (onlineDevices.length === 1) {
      selectedDevice = onlineDevices[0]!;
    }
  }

  const requiresSelection =
    !preferredDeviceId?.trim() &&
    onlineDevices.length > 1 &&
    !onlineDevices.some((d) => d.selectedForUser);

  return {
    hosts,
    connectedHosts,
    devices,
    onlineDevices,
    selectedDevice,
    requiresSelection,
    hasAnyHost: hosts.some((h) => !h.revokedAt),
    hasConnectedHost: connectedHosts.length > 0,
    hasOnlineDevice: onlineDevices.length > 0,
  };
}

export async function selectAndroidDeviceForUser(
  userId: string,
  deviceId: string,
): Promise<AndroidDeviceRecord> {
  const [target] = await db
    .select()
    .from(androidDevicesTable)
    .where(
      and(eq(androidDevicesTable.id, deviceId), eq(androidDevicesTable.userId, userId)),
    )
    .limit(1);
  if (!target) {
    throw new Error(`Android device '${deviceId}' was not found for this user.`);
  }

  const now = new Date();
  await db
    .update(androidDevicesTable)
    .set({ selectedForUser: false, updatedAt: now })
    .where(eq(androidDevicesTable.userId, userId));

  await db
    .update(androidDevicesTable)
    .set({ selectedForUser: true, updatedAt: now })
    .where(eq(androidDevicesTable.id, deviceId));

  const [updated] = await db
    .select()
    .from(androidDevicesTable)
    .where(eq(androidDevicesTable.id, deviceId))
    .limit(1);

  return serializeDeviceRow(updated ?? target);
}

export async function revokeAndroidHostForUser(
  userId: string,
  hostId: string,
): Promise<void> {
  const [host] = await db
    .select()
    .from(androidDeviceHostsTable)
    .where(
      and(eq(androidDeviceHostsTable.id, hostId), eq(androidDeviceHostsTable.userId, userId)),
    )
    .limit(1);
  if (!host) {
    throw new Error(`Android host '${hostId}' was not found.`);
  }
  const now = new Date();
  await db
    .update(androidDeviceHostsTable)
    .set({ status: "disconnected", revokedAt: now, updatedAt: now })
    .where(eq(androidDeviceHostsTable.id, hostId));
  await db
    .update(androidDevicesTable)
    .set({ connectionState: "disconnected", updatedAt: now })
    .where(eq(androidDevicesTable.hostId, hostId));

  const conn = hostConnections.get(hostId);
  if (conn) {
    for (const [rpcId, pending] of conn.pendingRpcs.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`Host '${hostId}' was revoked by the user.`));
      conn.pendingRpcs.delete(rpcId);
    }
    hostConnections.delete(hostId);
    try {
      conn.ws.close(4001, "Host revoked");
    } catch {
      // ignore
    }
  }
}

async function syncDiscoveredDevicesFromHost(
  userId: string,
  hostId: string,
  rawDevices: Array<Record<string, unknown>>,
): Promise<void> {
  const now = new Date();
  const existingRows = await db
    .select()
    .from(androidDevicesTable)
    .where(eq(androidDevicesTable.hostId, hostId));

  const seenSerials = new Set<string>();
  const anyUserSelected = (
    await db
      .select()
      .from(androidDevicesTable)
      .where(eq(androidDevicesTable.userId, userId))
  ).some((r) => r.selectedForUser);

  const onlineRawCount = rawDevices.filter(
    (d) => typeof d.connectionState === "string" && d.connectionState === "online",
  ).length;
  let autoSelectedOnce = anyUserSelected || onlineRawCount > 1;

  for (const raw of rawDevices) {
    const serial = typeof raw.serial === "string" ? raw.serial.trim() : "";
    if (!serial) continue;
    seenSerials.add(serial);

    const existing = existingRows.find((r) => r.serial === serial);
    const id = existing?.id ?? `adev-${crypto.randomUUID().slice(0, 12)}`;
    const shouldSelect = Boolean(
      existing?.selectedForUser || (!autoSelectedOnce && raw.connectionState === "online"),
    );
    if (shouldSelect) autoSelectedOnce = true;

    const patch = {
      userId,
      hostId,
      serial,
      transportId: typeof raw.transportId === "string" ? raw.transportId : null,
      transport: typeof raw.transport === "string" ? raw.transport : "usb",
      model: typeof raw.model === "string" && raw.model ? raw.model : serial,
      manufacturer: typeof raw.manufacturer === "string" ? raw.manufacturer : null,
      androidVersion: typeof raw.androidVersion === "string" ? raw.androidVersion : null,
      sdkInt: typeof raw.sdkInt === "number" ? raw.sdkInt : null,
      connectionState:
        typeof raw.connectionState === "string" ? raw.connectionState : "offline",
      helperInstalled: Boolean(raw.helperInstalled ?? existing?.helperInstalled ?? false),
      helperEnabled: Boolean(raw.helperEnabled ?? existing?.helperEnabled ?? false),
      helperVersionCode:
        typeof raw.helperVersionCode === "number"
          ? raw.helperVersionCode
          : existing?.helperVersionCode ?? null,
      helperProtocolVersion:
        typeof raw.helperProtocolVersion === "number"
          ? raw.helperProtocolVersion
          : existing?.helperProtocolVersion ?? null,
      activeBackend:
        typeof raw.activeBackend === "string"
          ? raw.activeBackend
          : existing?.activeBackend ?? "uiautomator2_fallback",
      screenWidth: typeof raw.screenWidth === "number" && raw.screenWidth > 0 ? raw.screenWidth : 1080,
      screenHeight:
        typeof raw.screenHeight === "number" && raw.screenHeight > 0 ? raw.screenHeight : 2400,
      foregroundPackage:
        typeof raw.foregroundPackage === "string"
          ? raw.foregroundPackage
          : existing?.foregroundPackage ?? null,
      foregroundActivity:
        typeof raw.foregroundActivity === "string"
          ? raw.foregroundActivity
          : existing?.foregroundActivity ?? null,
      selectedForUser: shouldSelect,
      lastHeartbeatAt: now,
      updatedAt: now,
    };

    if (existing) {
      await db
        .update(androidDevicesTable)
        .set(patch)
        .where(eq(androidDevicesTable.id, existing.id));
    } else {
      await db.insert(androidDevicesTable).values({
        id,
        ...patch,
        lastObservationAt: null,
        diagnostics: {},
        createdAt: now,
      });
    }
  }

  for (const row of existingRows) {
    if (!seenSerials.has(row.serial) && row.connectionState !== "disconnected") {
      await db
        .update(androidDevicesTable)
        .set({ connectionState: "disconnected", updatedAt: now })
        .where(eq(androidDevicesTable.id, row.id));
    }
  }
}

export async function callAndroidHostRpc(input: {
  userId: string;
  deviceId: string;
  method: AndroidHostRelayRpcRequest["method"];
  payload?: Record<string, unknown>;
  timeoutMs?: number;
}): Promise<Record<string, unknown>> {
  const device = await getUserAndroidDevice(input.userId, input.deviceId);
  if (!device) {
    throw new Error(`Android device '${input.deviceId}' not found.`);
  }
  const conn = hostConnections.get(device.hostId);
  if (!conn || conn.userId !== input.userId || conn.ws.readyState !== WebSocket.OPEN) {
    throw new Error(
      `Android Device Host '${device.hostId}' is currently disconnected. Start or reconnect your local host client.`,
    );
  }
  if (device.connectionState !== "online" && input.method !== "diagnose" && input.method !== "list_devices") {
    throw new Error(
      `Android device '${device.model}' (${device.serial}) is ${device.connectionState}.`,
    );
  }

  const timeoutMs = Math.max(3000, Math.min(90_000, input.timeoutMs ?? 25_000));

  return await withServerDeviceLock(
    device.id,
    async () => {
      const activeConn = hostConnections.get(device.hostId);
      if (!activeConn || activeConn.ws.readyState !== WebSocket.OPEN) {
        throw new Error(`Android Device Host '${device.hostId}' disconnected.`);
      }
      const rpcId = `rpc-${crypto.randomUUID().slice(0, 12)}`;

      return await new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => {
          activeConn.pendingRpcs.delete(rpcId);
          reject(
            new Error(
              `Timed out after ${timeoutMs}ms waiting for host '${device.hostId}' (${input.method}).`,
            ),
          );
        }, timeoutMs);

        activeConn.pendingRpcs.set(rpcId, {
          resolve,
          reject,
          timer,
          deviceSerial: device.serial,
        });

        activeConn.ws.send(
          JSON.stringify({
            type: "rpc_request",
            rpcId,
            method: input.method,
            deviceSerial: device.serial,
            timeoutMs,
            payload: input.payload ?? {},
          }),
        );
      });
    },
    timeoutMs + 5000,
  );
}

export function broadcastAndroidLiveEvent(
  userId: string,
  deviceId: string,
  eventPayload: Record<string, unknown>,
): void {
  const key = `${userId}:${deviceId}`;
  const subs = liveSubscribers.get(key);
  if (!subs || subs.size === 0) return;
  const serialized = JSON.stringify(eventPayload);
  for (const ws of subs) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(serialized);
    }
  }
}

export function isHostConnected(hostId: string): boolean {
  const conn = hostConnections.get(hostId);
  return Boolean(conn && conn.ws.readyState === WebSocket.OPEN);
}

const relayWss = new WebSocketServer({ noServer: true });
const liveStreamWss = new WebSocketServer({ noServer: true });

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  if (!cookieHeader) return {};
  const result: Record<string, string> = {};
  for (const pair of cookieHeader.split(";")) {
    const idx = pair.indexOf("=");
    if (idx > 0) {
      const k = pair.slice(0, idx).trim();
      const v = pair.slice(idx + 1).trim();
      try {
        result[k] = decodeURIComponent(v);
      } catch {
        result[k] = v;
      }
    }
  }
  return result;
}

export function handleAndroidDeviceWebSocketUpgrade(
  req: http.IncomingMessage,
  socket: net.Socket,
  head: Buffer,
): boolean {
  const rawUrl = req.url ?? "";
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl, "http://127.0.0.1");
  } catch {
    return false;
  }

  // 1. Outbound Host Relay Connection: /api/eren/android/relay
  if (parsedUrl.pathname === "/api/eren/android/relay") {
    const authHeader =
      typeof req.headers.authorization === "string" ? req.headers.authorization : "";
    const bearerToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    const headerHostId =
      typeof req.headers["x-eren-host-id"] === "string"
        ? req.headers["x-eren-host-id"].trim()
        : "";
    const hostId = headerHostId || parsedUrl.searchParams.get("hostId") || "";

    if (!hostId || !bearerToken) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return true;
    }

    void (async () => {
      try {
        const auth = await authenticateAndroidHostCredentials(hostId, bearerToken);
        if (!auth.ok || !auth.host) {
          socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
          socket.destroy();
          return;
        }
        const hostRow = auth.host;

        relayWss.handleUpgrade(req, socket, head, (ws) => {
          const previous = hostConnections.get(hostRow.id);
          if (previous) {
            for (const [rpcId, pending] of previous.pendingRpcs.entries()) {
              clearTimeout(pending.timer);
              pending.reject(new Error("Superseded by host reconnect."));
              previous.pendingRpcs.delete(rpcId);
            }
            try {
              previous.ws.close(4000, "Superseded by new host connection");
            } catch {
              // ignore
            }
          }

          const conn: ActiveHostConnection = {
            hostId: hostRow.id,
            userId: hostRow.userId,
            ws,
            connectedAt: new Date().toISOString(),
            pendingRpcs: new Map(),
          };
          hostConnections.set(hostRow.id, conn);

          void db
            .update(androidDeviceHostsTable)
            .set({
              status: "connected",
              lastHeartbeatAt: new Date(),
              updatedAt: new Date(),
            })
            .where(eq(androidDeviceHostsTable.id, hostRow.id));

          ws.on("message", (raw) => {
            let msg: Record<string, unknown>;
            try {
              msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
            } catch {
              return;
            }
            const type = msg.type;
            if (type === "hello" || type === "heartbeat" || type === "devices_sync") {
              const now = new Date();
              void db
                .update(androidDeviceHostsTable)
                .set({
                  status: "connected",
                  adbVersion:
                    typeof msg.adbVersion === "string" ? msg.adbVersion : hostRow.adbVersion,
                  adbPath: typeof msg.adbPath === "string" ? msg.adbPath : hostRow.adbPath,
                  lastHeartbeatAt: now,
                  updatedAt: now,
                })
                .where(eq(androidDeviceHostsTable.id, hostRow.id));
              if (Array.isArray(msg.devices)) {
                void syncDiscoveredDevicesFromHost(
                  hostRow.userId,
                  hostRow.id,
                  msg.devices as Array<Record<string, unknown>>,
                );
              }
            } else if (type === "rpc_response") {
              const rpcId = typeof msg.rpcId === "string" ? msg.rpcId : "";
              const pending = conn.pendingRpcs.get(rpcId);
              if (pending) {
                clearTimeout(pending.timer);
                conn.pendingRpcs.delete(rpcId);
                if (msg.ok) {
                  pending.resolve((msg.result ?? {}) as Record<string, unknown>);
                } else {
                  pending.reject(
                    new Error(
                      typeof msg.error === "string" ? msg.error : "Host RPC execution failed",
                    ),
                  );
                }
              }
            }
          });

          ws.on("close", () => {
            if (hostConnections.get(hostRow.id) === conn) {
              hostConnections.delete(hostRow.id);
              const now = new Date();
              void db
                .update(androidDeviceHostsTable)
                .set({ status: "disconnected", updatedAt: now })
                .where(eq(androidDeviceHostsTable.id, hostRow.id));
              void db
                .update(androidDevicesTable)
                .set({ connectionState: "disconnected", updatedAt: now })
                .where(eq(androidDevicesTable.hostId, hostRow.id));
            }
            for (const [rpcId, pending] of conn.pendingRpcs.entries()) {
              clearTimeout(pending.timer);
              pending.reject(new Error(`Host '${hostRow.id}' disconnected during RPC.`));
              conn.pendingRpcs.delete(rpcId);
            }
          });

          ws.on("error", (err) => {
            logger.warn({ err, hostId: hostRow.id }, "Android host relay WebSocket error");
          });
        });
      } catch (err) {
        logger.error({ err }, "Failed handling Android host relay upgrade");
        try {
          socket.write("HTTP/1.1 500 Internal Server Error\r\n\r\n");
          socket.destroy();
        } catch {
          // ignore
        }
      }
    })();

    return true;
  }

  // 2. Live Cockpit Stream for Android Device: /api/eren/android/devices/:deviceId/live-stream
  const streamMatch = /^\/api\/eren\/android\/devices\/([^/]+)\/live-stream$/.exec(
    parsedUrl.pathname,
  );
  if (!streamMatch) {
    return false;
  }

  const deviceId = decodeURIComponent(streamMatch[1] ?? "");
  const cookies = parseCookies(req.headers.cookie);
  const queryToken = parsedUrl.searchParams.get("sessionToken") || "";
  const authHeader =
    typeof req.headers.authorization === "string" ? req.headers.authorization : "";
  const headerToken = authHeader.toLowerCase().startsWith("bearer ")
    ? authHeader.slice(7).trim()
    : typeof req.headers["x-cosmic-session"] === "string"
      ? req.headers["x-cosmic-session"].trim()
      : "";
  const sessionToken = cookies[SESSION_COOKIE] || headerToken || queryToken;

  if (!sessionToken) {
    socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
    socket.destroy();
    return true;
  }

  void (async () => {
    try {
      const user = await getUserForSession(sessionToken);
      if (!user) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
      const owned = await getUserAndroidDevice(user.id, deviceId);
      if (!owned) {
        socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
        socket.destroy();
        return;
      }

      liveStreamWss.handleUpgrade(req, socket, head, (ws) => {
        const subKey = `${user.id}:${deviceId}`;
        let set = liveSubscribers.get(subKey);
        if (!set) {
          set = new Set();
          liveSubscribers.set(subKey, set);
        }
        set.add(ws);
        ws.send(
          JSON.stringify({
            type: "connected",
            deviceId,
            connectionState: owned.connectionState,
            sentAt: new Date().toISOString(),
          }),
        );
        ws.on("close", () => {
          const cur = liveSubscribers.get(subKey);
          if (!cur) return;
          cur.delete(ws);
          if (cur.size === 0) liveSubscribers.delete(subKey);
        });
      });
    } catch {
      try {
        socket.write("HTTP/1.1 500 Internal Server Error\r\n\r\n");
        socket.destroy();
      } catch {
        // ignore
      }
    }
  })();

  return true;
}
