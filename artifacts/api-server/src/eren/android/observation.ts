/**
 * Unified Android screen observation pipeline for Eren.
 * Captures screenshot + normalized accessibility/XML UI elements via the paired device host,
 * stores bounded observation state with TTL freshness enforcement, and persists artifact evidence.
 */

import crypto from "node:crypto";
import {
  and,
  androidDevicesTable,
  androidObservationsTable,
  db,
  desc,
  eq,
  mobileAutonomyArtifactsTable,
} from "@workspace/db";
import { normalizeDimensions } from "./coordinates";
import { formatIndexedUiElements, normalizeAndroidHierarchy, type RawHelperElement } from "./hierarchy";
import { broadcastAndroidLiveEvent, callAndroidHostRpc, getUserAndroidDevice } from "./relay-hub";
import { wrapUntrustedAndroidScreenContext } from "./safety-sanitization";
import type {
  AndroidObservation,
  AndroidObservationBackend,
  AndroidUiElement,
} from "./types";

const DEFAULT_OBSERVATION_TTL_MS = Math.max(
  3000,
  Number.parseInt(process.env.EREN_ANDROID_OBSERVATION_TTL_MS || "20000", 10) || 20_000,
);

export async function captureAndroidObservation(input: {
  userId: string;
  deviceId: string;
  taskId?: string | null;
  ttlMs?: number;
  ocrText?: string | null;
}): Promise<AndroidObservation> {
  const device = await getUserAndroidDevice(input.userId, input.deviceId);
  if (!device) {
    throw new Error(`Android device '${input.deviceId}' was not found.`);
  }

  const rpcRes = await callAndroidHostRpc({
    userId: input.userId,
    deviceId: device.id,
    method: "observe",
    timeoutMs: 25_000,
  });

  const screenshotBase64 =
    typeof rpcRes.screenshotBase64 === "string" ? rpcRes.screenshotBase64 : "";
  if (!screenshotBase64) {
    throw new Error(`Device '${device.id}' returned no screenshot from observe().`);
  }

  const screen = normalizeDimensions(
    (rpcRes.screen as { width?: number; height?: number } | undefined) ?? {
      width: device.screenWidth,
      height: device.screenHeight,
    },
  );
  const rawXml = typeof rpcRes.xml === "string" ? rpcRes.xml : "";
  const rawElements = Array.isArray(rpcRes.elements)
    ? (rpcRes.elements as RawHelperElement[])
    : [];

  const elements = normalizeAndroidHierarchy({
    xml: rawXml,
    elements: rawElements,
    screen,
  });

  const foregroundPackage =
    typeof rpcRes.foregroundPackage === "string"
      ? rpcRes.foregroundPackage
      : device.foregroundPackage ?? null;
  const foregroundActivity =
    typeof rpcRes.foregroundActivity === "string"
      ? rpcRes.foregroundActivity
      : device.foregroundActivity ?? null;
  const backend = (
    typeof rpcRes.backend === "string" ? rpcRes.backend : "uiautomator2_fallback"
  ) as AndroidObservationBackend;

  const buf = Buffer.from(screenshotBase64, "base64");
  const screenshotSha256 =
    typeof rpcRes.screenshotSha256 === "string" && rpcRes.screenshotSha256
      ? rpcRes.screenshotSha256
      : crypto.createHash("sha256").update(buf).digest("hex");
  const screenshotByteLength = buf.length;

  const indexedText = formatIndexedUiElements(elements);
  const sanitizedHierarchySummary = wrapUntrustedAndroidScreenContext({
    deviceId: device.id,
    foregroundPackage,
    foregroundActivity,
    indexedHierarchyText: indexedText,
    ocrText: input.ocrText ?? null,
  });

  const now = new Date();
  const ttlMs = Math.max(2000, input.ttlMs ?? DEFAULT_OBSERVATION_TTL_MS);
  const expiresAt = new Date(now.getTime() + ttlMs);
  const observationId = `aobs-${crypto.randomUUID().slice(0, 12)}`;

  let artifactId: string | null = null;
  if (input.taskId) {
    artifactId = `art-${crypto.randomUUID().slice(0, 12)}`;
    await db.insert(mobileAutonomyArtifactsTable).values({
      id: artifactId,
      taskId: input.taskId,
      userId: input.userId,
      browserSessionId: null,
      kind: "android_screenshot",
      mimeType: "image/png",
      byteLength: screenshotByteLength,
      width: screen.width,
      height: screen.height,
      sha256: screenshotSha256,
      storageBackend: "inline",
      storageKey: null,
      storageRedacted: true,
      ocrText: input.ocrText ?? null,
      structuredContext: {
        deviceId: device.id,
        foregroundPackage,
        foregroundActivity,
        elementCount: elements.length,
        backend,
      },
      redactionSummary: { wrappedUntrustedScreen: true },
      confidence: elements.length > 0 ? 0.92 : 0.7,
      uncertaintyNotes: null,
      analysisStatus: "REAL",
      rawDataBase64: screenshotBase64,
      retentionPolicy: "ttl_24h",
      expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      deletedAt: null,
      createdAt: now,
    });
  }

  await db.insert(androidObservationsTable).values({
    id: observationId,
    userId: input.userId,
    deviceId: device.id,
    hostId: device.hostId,
    taskId: input.taskId ?? null,
    artifactId,
    backend,
    screenWidth: screen.width,
    screenHeight: screen.height,
    foregroundPackage,
    foregroundActivity,
    elementsJson: elements as unknown as Array<Record<string, unknown>>,
    sanitizedSummary: sanitizedHierarchySummary,
    screenshotMimeType: "image/png",
    screenshotSha256,
    screenshotByteLength,
    rawDataBase64: screenshotBase64,
    verificationStatus: "REAL",
    capturedAt: now,
    expiresAt,
    createdAt: now,
  });

  await db
    .update(androidDevicesTable)
    .set({
      activeBackend: backend,
      screenWidth: screen.width,
      screenHeight: screen.height,
      foregroundPackage,
      foregroundActivity,
      lastObservationAt: now,
      updatedAt: now,
    })
    .where(eq(androidDevicesTable.id, device.id));

  const obs: AndroidObservation = {
    observationId,
    deviceId: device.id,
    hostId: device.hostId,
    capturedAt: now.toISOString(),
    expiresAt: expiresAt.toISOString(),
    backend,
    screen,
    foregroundPackage,
    foregroundActivity,
    elements,
    ...(rawXml ? { rawXml } : {}),
    sanitizedHierarchySummary,
    screenshotBase64,
    screenshotMimeType: "image/png",
    screenshotSha256,
    screenshotByteLength,
    artifactId,
    ocrText: input.ocrText ?? null,
    verificationStatus: "REAL",
  };

  broadcastAndroidLiveEvent(input.userId, device.id, {
    type: "observation",
    observationId: obs.observationId,
    deviceId: obs.deviceId,
    capturedAt: obs.capturedAt,
    backend: obs.backend,
    screen: obs.screen,
    foregroundPackage: obs.foregroundPackage,
    foregroundActivity: obs.foregroundActivity,
    elements: obs.elements,
    screenshotBase64: obs.screenshotBase64,
    screenshotMimeType: obs.screenshotMimeType,
  });

  return obs;
}

export async function getFreshAndroidObservation(input: {
  userId: string;
  deviceId: string;
  observationId: string;
}): Promise<AndroidObservation> {
  const [row] = await db
    .select()
    .from(androidObservationsTable)
    .where(
      and(
        eq(androidObservationsTable.id, input.observationId),
        eq(androidObservationsTable.userId, input.userId),
        eq(androidObservationsTable.deviceId, input.deviceId),
      ),
    )
    .limit(1);

  if (!row) {
    throw new Error(
      `Observation '${input.observationId}' was not found for device '${input.deviceId}'. Capture a fresh screen observation first.`,
    );
  }
  if (new Date(row.expiresAt).getTime() <= Date.now()) {
    throw new Error(
      `Observation '${input.observationId}' is stale (expired at ${new Date(row.expiresAt).toISOString()}). Re-observe the Android screen before acting.`,
    );
  }

  return rowToObservation(row);
}

export async function getLatestAndroidObservation(
  userId: string,
  deviceId: string,
): Promise<AndroidObservation | null> {
  const [row] = await db
    .select()
    .from(androidObservationsTable)
    .where(
      and(
        eq(androidObservationsTable.userId, userId),
        eq(androidObservationsTable.deviceId, deviceId),
      ),
    )
    .orderBy(desc(androidObservationsTable.capturedAt))
    .limit(1);

  return row ? rowToObservation(row) : null;
}

function rowToObservation(
  row: typeof androidObservationsTable.$inferSelect,
): AndroidObservation {
  return {
    observationId: row.id,
    deviceId: row.deviceId,
    hostId: row.hostId,
    capturedAt: new Date(row.capturedAt).toISOString(),
    expiresAt: new Date(row.expiresAt).toISOString(),
    backend: row.backend as AndroidObservationBackend,
    screen: { width: row.screenWidth, height: row.screenHeight },
    foregroundPackage: row.foregroundPackage ?? null,
    foregroundActivity: row.foregroundActivity ?? null,
    elements: (Array.isArray(row.elementsJson)
      ? row.elementsJson
      : []) as unknown as AndroidUiElement[],
    sanitizedHierarchySummary: row.sanitizedSummary,
    screenshotBase64: row.rawDataBase64,
    screenshotMimeType: (row.screenshotMimeType || "image/png") as "image/png" | "image/jpeg",
    screenshotSha256: row.screenshotSha256,
    screenshotByteLength: row.screenshotByteLength,
    artifactId: row.artifactId ?? null,
    verificationStatus: (row.verificationStatus || "REAL") as AndroidObservation["verificationStatus"],
  };
}
