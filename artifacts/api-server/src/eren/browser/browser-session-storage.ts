import crypto from "node:crypto";
import {
  and,
  asc,
  cloudBrowserObservationsTable,
  cloudBrowserSessionsTable,
  cloudBrowserTabsTable,
  cloudBrowserTimelineEventsTable,
  db,
  desc,
  eq,
  type CloudBrowserSessionStatus,
} from "@workspace/db";
import { redactSecrets } from "../../lib/redact-secrets";
import {
  assertKeyVaultConfigured,
  deriveOwnerSubkey,
  KeyVaultCryptoError,
  KeyVaultDisabledError,
} from "../../keys/key-vault-crypto";
import {
  DEFAULT_SESSION_TTL_MS,
  redactUrlSecrets,
  scrubUntrustedBrowserText,
} from "./browser-policy";
import type {
  BrowserApprovalGatePayload,
  BrowserHandoffPayload,
  BrowserObservationSnapshot,
  BrowserOverlayState,
  BrowserTimelineEvent,
  BrowserTimelineEventType,
  BrowserVerificationStatus,
  CloudBrowserSessionRecord,
  CloudBrowserTabRecord,
} from "./browser-types";

export interface EncryptedStorageStateEnvelope {
  encryptedStorageState: string;
  storageStateIv: string;
  storageStateTag: string;
  storageStateKeyVersion: number;
}

export function buildStorageStateAad(input: {
  userId: string;
  browserSessionId: string;
  keyVersion: number;
}): Buffer {
  return Buffer.from(
    `${input.userId}|${input.browserSessionId}|storage_state|v${input.keyVersion}`,
    "utf8",
  );
}

export function encryptBrowserStorageState(input: {
  userId: string;
  browserSessionId: string;
  storageState: Record<string, unknown>;
  masterKeyOverride?: Buffer;
  keyVersionOverride?: number;
}): EncryptedStorageStateEnvelope {
  const serialized = JSON.stringify(input.storageState);
  let keyVersion = input.keyVersionOverride ?? 1;
  let subkey: Buffer;

  if (input.masterKeyOverride) {
    subkey = deriveOwnerSubkey(
      `cb:${input.userId}`,
      keyVersion,
      input.masterKeyOverride,
    );
  } else {
    const active = assertKeyVaultConfigured();
    keyVersion = input.keyVersionOverride ?? active.keyVersion;
    subkey = deriveOwnerSubkey(
      `cb:${input.userId}`,
      keyVersion,
      active.masterKey,
    );
  }

  const iv = crypto.randomBytes(12);
  const aad = buildStorageStateAad({
    userId: input.userId,
    browserSessionId: input.browserSessionId,
    keyVersion,
  });

  const cipher = crypto.createCipheriv("aes-256-gcm", subkey, iv, {
    authTagLength: 16,
  });
  cipher.setAAD(aad);
  const encrypted = Buffer.concat([
    cipher.update(serialized, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();

  return {
    encryptedStorageState: encrypted.toString("base64"),
    storageStateIv: iv.toString("base64"),
    storageStateTag: tag.toString("base64"),
    storageStateKeyVersion: keyVersion,
  };
}

export function decryptBrowserStorageState(input: {
  userId: string;
  browserSessionId: string;
  encryptedStorageState: string;
  storageStateIv: string;
  storageStateTag: string;
  storageStateKeyVersion: number;
  masterKeyOverride?: Buffer;
}): Record<string, unknown> {
  const encrypted = Buffer.from(input.encryptedStorageState, "base64");
  const iv = Buffer.from(input.storageStateIv, "base64");
  const tag = Buffer.from(input.storageStateTag, "base64");

  if (iv.length !== 12 || tag.length !== 16 || encrypted.length === 0) {
    throw new KeyVaultCryptoError(
      "Encrypted browser storageState envelope is invalid.",
    );
  }

  const subkey = deriveOwnerSubkey(
    `cb:${input.userId}`,
    input.storageStateKeyVersion,
    input.masterKeyOverride,
  );
  const aad = buildStorageStateAad({
    userId: input.userId,
    browserSessionId: input.browserSessionId,
    keyVersion: input.storageStateKeyVersion,
  });

  const decipher = crypto.createDecipheriv("aes-256-gcm", subkey, iv, {
    authTagLength: 16,
  });
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([
    decipher.update(encrypted),
    decipher.final(),
  ]);
  const parsed = JSON.parse(decrypted.toString("utf8"));
  if (!parsed || typeof parsed !== "object") {
    throw new KeyVaultCryptoError("Decrypted browser storageState is malformed.");
  }
  return parsed as Record<string, unknown>;
}

/**
 * Strips any cookie/token/auth/storageState fields before returning metadata
 * to callers, logs, LLM prompts, or Cosmic Agent UI.
 */
export function toPublicSessionRecord(
  row: typeof cloudBrowserSessionsTable.$inferSelect,
): CloudBrowserSessionRecord {
  const metadata =
    row.metadata && typeof row.metadata === "object"
      ? { ...row.metadata }
      : {};
  delete metadata.encryptedStorageState;
  delete metadata.storageState;
  delete metadata.cookies;

  const pendingApproval =
    (metadata.pendingApproval as BrowserApprovalGatePayload | null) ?? null;
  const pendingHandoff =
    (metadata.pendingHandoff as BrowserHandoffPayload | null) ?? null;

  return {
    id: row.id,
    userId: row.userId,
    projectId: row.projectId,
    autonomyTaskId: row.autonomyTaskId ?? null,
    erenSessionId: row.erenSessionId ?? null,
    status: row.status as CloudBrowserSessionStatus,
    activeTabId: row.activeTabId ?? null,
    viewport: {
      width: row.viewportWidth,
      height: row.viewportHeight,
    },
    lastUrl: row.lastUrl ? redactUrlSecrets(row.lastUrl) : null,
    lastTitle: row.lastTitle
      ? scrubUntrustedBrowserText(row.lastTitle, 200)
      : null,
    lastScreenshotId: row.lastScreenshotId ?? null,
    recoveryCount: row.recoveryCount,
    hasEncryptedStorageState: Boolean(
      row.encryptedStorageState && row.storageStateIv && row.storageStateTag,
    ),
    liveObservationEnabled:
      row.liveObservationEnabled !== undefined
        ? Boolean(row.liveObservationEnabled)
        : true,
    screenshotRetentionMs:
      typeof row.screenshotRetentionMs === "number" && row.screenshotRetentionMs > 0
        ? row.screenshotRetentionMs
        : 86_400_000,
    expiresAt: new Date(row.expiresAt).toISOString(),
    lastActivityAt: new Date(row.lastActivityAt).toISOString(),
    closedAt: row.closedAt ? new Date(row.closedAt).toISOString() : null,
    pendingApproval,
    pendingHandoff,
    metadata,
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
}

export function toPublicTabRecord(
  row: typeof cloudBrowserTabsTable.$inferSelect,
): CloudBrowserTabRecord {
  return {
    id: row.id,
    browserSessionId: row.browserSessionId,
    userId: row.userId,
    tabIndex: row.tabIndex,
    title: scrubUntrustedBrowserText(row.title, 200),
    url: redactUrlSecrets(row.url),
    active: Boolean(row.active),
    history: Array.isArray(row.history)
      ? row.history.slice(-20).map((item) => ({
          url: redactUrlSecrets(String(item.url ?? "")),
          title: scrubUntrustedBrowserText(String(item.title ?? ""), 200),
          visitedAt: String(item.visitedAt ?? ""),
        }))
      : [],
    lastVisitedAt: new Date(row.lastVisitedAt).toISOString(),
    closedAt: row.closedAt ? new Date(row.closedAt).toISOString() : null,
    createdAt: new Date(row.createdAt).toISOString(),
  };
}

export async function insertSessionRow(input: {
  id: string;
  userId: string;
  projectId: string;
  autonomyTaskId?: string | null;
  erenSessionId?: string | null;
  viewportWidth: number;
  viewportHeight: number;
  ttlMs?: number;
  liveObservationEnabled?: boolean;
  screenshotRetentionMs?: number;
  metadata?: Record<string, unknown>;
}): Promise<CloudBrowserSessionRecord> {
  const now = new Date();
  const expiresAt = new Date(
    now.getTime() + Math.max(60_000, input.ttlMs ?? DEFAULT_SESSION_TTL_MS),
  );
  const [inserted] = await db
    .insert(cloudBrowserSessionsTable)
    .values({
      id: input.id,
      userId: input.userId,
      projectId: input.projectId || "default",
      autonomyTaskId: input.autonomyTaskId ?? null,
      erenSessionId: input.erenSessionId ?? null,
      status: "active",
      activeTabId: null,
      viewportWidth: input.viewportWidth,
      viewportHeight: input.viewportHeight,
      recoveryCount: 0,
      liveObservationEnabled: input.liveObservationEnabled ?? true,
      screenshotRetentionMs: Math.max(
        60_000,
        Math.min(30 * 86_400_000, input.screenshotRetentionMs ?? 86_400_000),
      ),
      expiresAt,
      lastActivityAt: now,
      metadata: input.metadata ?? {},
      createdAt: now,
      updatedAt: now,
    })
    .returning();

  return toPublicSessionRecord(inserted);
}

export async function getSessionRowOwned(
  userId: string,
  browserSessionId: string,
): Promise<typeof cloudBrowserSessionsTable.$inferSelect | null> {
  const [row] = await db
    .select()
    .from(cloudBrowserSessionsTable)
    .where(
      and(
        eq(cloudBrowserSessionsTable.id, browserSessionId),
        eq(cloudBrowserSessionsTable.userId, userId),
      ),
    )
    .limit(1);
  return row ?? null;
}

export async function listSessionRowsForUser(
  userId: string,
  filters?: { projectId?: string; autonomyTaskId?: string; limit?: number },
): Promise<CloudBrowserSessionRecord[]> {
  const rows = await db
    .select()
    .from(cloudBrowserSessionsTable)
    .where(eq(cloudBrowserSessionsTable.userId, userId))
    .orderBy(desc(cloudBrowserSessionsTable.lastActivityAt))
    .limit(Math.min(Math.max(filters?.limit ?? 30, 1), 100));

  return rows
    .filter((row) => {
      if (filters?.projectId && row.projectId !== filters.projectId) {
        return false;
      }
      if (
        filters?.autonomyTaskId &&
        row.autonomyTaskId !== filters.autonomyTaskId
      ) {
        return false;
      }
      return true;
    })
    .map(toPublicSessionRecord);
}

export async function updateSessionRow(
  userId: string,
  browserSessionId: string,
  patch: Partial<{
    status: CloudBrowserSessionStatus;
    activeTabId: string | null;
    viewportWidth: number;
    viewportHeight: number;
    lastUrl: string | null;
    lastTitle: string | null;
    lastScreenshotId: string | null;
    recoveryCount: number;
    liveObservationEnabled: boolean;
    screenshotRetentionMs: number;
    expiresAt: Date;
    lastActivityAt: Date;
    closedAt: Date | null;
    metadata: Record<string, unknown>;
    encryptedStorageState: string | null;
    storageStateIv: string | null;
    storageStateTag: string | null;
    storageStateKeyVersion: number;
  }>,
): Promise<CloudBrowserSessionRecord | null> {
  const sanitizedPatch: Record<string, unknown> = {
    ...patch,
    updatedAt: new Date(),
  };
  if (typeof patch.lastUrl === "string") {
    sanitizedPatch.lastUrl = redactUrlSecrets(patch.lastUrl);
  }
  if (typeof patch.lastTitle === "string") {
    sanitizedPatch.lastTitle = scrubUntrustedBrowserText(patch.lastTitle, 200);
  }
  const [updated] = await db
    .update(cloudBrowserSessionsTable)
    .set(sanitizedPatch)
    .where(
      and(
        eq(cloudBrowserSessionsTable.id, browserSessionId),
        eq(cloudBrowserSessionsTable.userId, userId),
      ),
    )
    .returning();
  return updated ? toPublicSessionRecord(updated) : null;
}

export async function persistEncryptedStorageStateForSession(input: {
  userId: string;
  browserSessionId: string;
  storageState: Record<string, unknown>;
  masterKeyOverride?: Buffer;
}): Promise<{ persisted: boolean; reason?: string }> {
  try {
    const envelope = encryptBrowserStorageState(input);
    await updateSessionRow(input.userId, input.browserSessionId, {
      encryptedStorageState: envelope.encryptedStorageState,
      storageStateIv: envelope.storageStateIv,
      storageStateTag: envelope.storageStateTag,
      storageStateKeyVersion: envelope.storageStateKeyVersion,
      lastActivityAt: new Date(),
    });
    return { persisted: true };
  } catch (err) {
    if (err instanceof KeyVaultDisabledError) {
      return {
        persisted: false,
        reason: err.message,
      };
    }
    throw err;
  }
}

export async function loadDecryptedStorageStateForSession(input: {
  userId: string;
  browserSessionId: string;
  masterKeyOverride?: Buffer;
}): Promise<Record<string, unknown> | null> {
  const row = await getSessionRowOwned(input.userId, input.browserSessionId);
  if (
    !row ||
    !row.encryptedStorageState ||
    !row.storageStateIv ||
    !row.storageStateTag
  ) {
    return null;
  }
  return decryptBrowserStorageState({
    userId: input.userId,
    browserSessionId: input.browserSessionId,
    encryptedStorageState: row.encryptedStorageState,
    storageStateIv: row.storageStateIv,
    storageStateTag: row.storageStateTag,
    storageStateKeyVersion: row.storageStateKeyVersion,
    masterKeyOverride: input.masterKeyOverride,
  });
}

export async function listSessionTabs(
  userId: string,
  browserSessionId: string,
): Promise<CloudBrowserTabRecord[]> {
  const rows = await db
    .select()
    .from(cloudBrowserTabsTable)
    .where(
      and(
        eq(cloudBrowserTabsTable.browserSessionId, browserSessionId),
        eq(cloudBrowserTabsTable.userId, userId),
      ),
    );
  return rows
    .filter((r) => !r.closedAt)
    .sort((a, b) => a.tabIndex - b.tabIndex)
    .map(toPublicTabRecord);
}

export async function upsertTabRow(input: {
  id: string;
  browserSessionId: string;
  userId: string;
  tabIndex: number;
  title: string;
  url: string;
  active: boolean;
  history: Array<{ url: string; title: string; visitedAt: string }>;
  closedAt?: Date | null;
}): Promise<CloudBrowserTabRecord> {
  const safeUrl = redactUrlSecrets(input.url);
  const safeTitle = scrubUntrustedBrowserText(input.title, 200);
  const safeHistory = input.history.slice(-20).map((h) => ({
    url: redactUrlSecrets(h.url),
    title: scrubUntrustedBrowserText(h.title, 200),
    visitedAt: h.visitedAt,
  }));

  const [existing] = await db
    .select()
    .from(cloudBrowserTabsTable)
    .where(
      and(
        eq(cloudBrowserTabsTable.id, input.id),
        eq(cloudBrowserTabsTable.userId, input.userId),
      ),
    )
    .limit(1);

  const now = new Date();
  if (existing) {
    const [updated] = await db
      .update(cloudBrowserTabsTable)
      .set({
        tabIndex: input.tabIndex,
        title: safeTitle,
        url: safeUrl,
        active: input.active,
        history: safeHistory,
        lastVisitedAt: now,
        closedAt: input.closedAt ?? null,
      })
      .where(
        and(
          eq(cloudBrowserTabsTable.id, input.id),
          eq(cloudBrowserTabsTable.userId, input.userId),
        ),
      )
      .returning();
    return toPublicTabRecord(updated);
  }

  const [inserted] = await db
    .insert(cloudBrowserTabsTable)
    .values({
      id: input.id,
      browserSessionId: input.browserSessionId,
      userId: input.userId,
      tabIndex: input.tabIndex,
      title: safeTitle,
      url: safeUrl,
      active: input.active,
      history: safeHistory,
      lastVisitedAt: now,
      closedAt: input.closedAt ?? null,
      createdAt: now,
    })
    .returning();
  return toPublicTabRecord(inserted);
}

export async function persistObservationRecord(input: {
  userId: string;
  snapshot: BrowserObservationSnapshot;
  modelUsed?: string;
  confidence?: number;
  uncertainty?: string;
}): Promise<void> {
  const { snapshot } = input;
  const pageDescription =
    snapshot.visualUnderstanding?.summary ??
    scrubUntrustedBrowserText(snapshot.dom.visibleTextExcerpt, 800);

  await db.insert(cloudBrowserObservationsTable).values({
    id: snapshot.observationId,
    browserSessionId: snapshot.browserSessionId,
    tabId: snapshot.tabId,
    userId: input.userId,
    url: redactUrlSecrets(snapshot.url),
    title: scrubUntrustedBrowserText(snapshot.title, 200),
    screenshotId: snapshot.screenshotId,
    viewportWidth: snapshot.viewport.width,
    viewportHeight: snapshot.viewport.height,
    pageDescription,
    domSummary: {
      headings: snapshot.dom.headings.slice(0, 8),
      navCount: snapshot.dom.navItems.length,
      interactiveCount: snapshot.dom.interactiveElements.length,
      formValidationErrors: snapshot.dom.formValidationErrors.slice(0, 5),
      signals: snapshot.dom.signals,
    },
    detectedElements: snapshot.dom.interactiveElements.slice(0, 35).map((el) => ({
      elementId: el.elementId,
      index: el.index,
      role: el.role,
      accessibleName: el.accessibleName,
      selectorHint: el.selectorHint,
      disabled: el.disabled,
      visible: el.visible,
      boundingBox: el.boundingBox,
    })),
    networkSummary: {
      mainDocumentStatus: snapshot.network.mainDocumentStatus ?? null,
      failedRequestCount: snapshot.network.failedRequestCount,
      httpErrorCount: snapshot.network.httpErrorCount,
      isLikelyLoading: snapshot.network.isLikelyLoading,
      redirectChain: snapshot.network.redirectChain.slice(0, 6),
    },
    consoleErrors: snapshot.network.consoleErrors.slice(0, 15),
    contentHash: snapshot.contentHash,
    modelUsed: input.modelUsed ?? snapshot.visualUnderstanding?.modelUsed ?? null,
    confidence:
      input.confidence ?? snapshot.visualUnderstanding?.confidence ?? 1,
    uncertainty:
      input.uncertainty ?? snapshot.visualUnderstanding?.uncertainty ?? null,
    createdAt: new Date(),
  });
}

export async function listRecentObservationsForSession(
  userId: string,
  browserSessionId: string,
  limit = 10,
) {
  return db
    .select()
    .from(cloudBrowserObservationsTable)
    .where(
      and(
        eq(cloudBrowserObservationsTable.browserSessionId, browserSessionId),
        eq(cloudBrowserObservationsTable.userId, userId),
      ),
    )
    .orderBy(desc(cloudBrowserObservationsTable.createdAt))
    .limit(Math.min(Math.max(limit, 1), 30));
}

function sanitizeTimelineString(raw: string, maxLen = 280): string {
  const withoutSecrets = redactSecrets(String(raw ?? ""));
  const withoutUrlSecrets = redactUrlSecrets(withoutSecrets);
  // Strip any cookie header/pair patterns
  const withoutCookies = withoutUrlSecrets.replace(
    /\b(?:set-cookie|cookie|cosmic_session|pix_studio_handoff)\s*[:=]\s*[^\s;]+/gi,
    "[REDACTED_COOKIE]",
  );
  return scrubUntrustedBrowserText(withoutCookies, maxLen);
}

export function toPublicTimelineEvent(
  row: typeof cloudBrowserTimelineEventsTable.$inferSelect,
): BrowserTimelineEvent {
  return {
    id: row.id,
    browserSessionId: row.browserSessionId,
    taskId: row.taskId ?? null,
    tabId: row.tabId ?? null,
    userId: row.userId,
    sequence: row.sequence,
    eventType: row.eventType as BrowserTimelineEventType,
    target: sanitizeTimelineString(row.target, 280),
    result: sanitizeTimelineString(row.result, 360),
    verificationStatus: (row.verificationStatus as BrowserVerificationStatus) || "NOT_VERIFIED",
    screenshotId: row.screenshotId ?? null,
    durationMs: row.durationMs ?? null,
    overlay: (row.overlay ?? {}) as Partial<BrowserOverlayState>,
    metadata: (row.metadata ?? {}) as Record<string, unknown>,
    createdAt: new Date(row.createdAt).toISOString(),
  };
}

export async function insertTimelineEventRow(input: {
  id?: string;
  browserSessionId: string;
  taskId?: string | null;
  tabId?: string | null;
  userId: string;
  sequence: number;
  eventType: BrowserTimelineEventType;
  target: string;
  result: string;
  verificationStatus: BrowserVerificationStatus;
  screenshotId?: string | null;
  durationMs?: number | null;
  overlay?: Partial<BrowserOverlayState>;
  metadata?: Record<string, unknown>;
}): Promise<BrowserTimelineEvent> {
  const safeMeta = input.metadata ? { ...input.metadata } : {};
  delete safeMeta.cookies;
  delete safeMeta.cookie;
  delete safeMeta.storageState;
  delete safeMeta.encryptedStorageState;
  delete safeMeta.password;
  delete safeMeta.secret;

  const [inserted] = await db
    .insert(cloudBrowserTimelineEventsTable)
    .values({
      id: input.id ?? `cbt-${crypto.randomUUID().slice(0, 12)}`,
      browserSessionId: input.browserSessionId,
      taskId: input.taskId ?? null,
      tabId: input.tabId ?? null,
      userId: input.userId,
      sequence: input.sequence,
      eventType: input.eventType,
      target: sanitizeTimelineString(input.target, 280),
      result: sanitizeTimelineString(input.result, 360),
      verificationStatus: input.verificationStatus,
      screenshotId: input.screenshotId ?? null,
      durationMs:
        typeof input.durationMs === "number"
          ? Math.max(0, Math.round(input.durationMs))
          : null,
      overlay: (input.overlay ?? {}) as Record<string, unknown>,
      metadata: safeMeta,
      createdAt: new Date(),
    })
    .returning();
  return toPublicTimelineEvent(inserted);
}

export async function listTimelineEventsForSession(
  userId: string,
  browserSessionId: string,
  limit = 150,
): Promise<BrowserTimelineEvent[]> {
  const rows = await db
    .select()
    .from(cloudBrowserTimelineEventsTable)
    .where(
      and(
        eq(cloudBrowserTimelineEventsTable.browserSessionId, browserSessionId),
        eq(cloudBrowserTimelineEventsTable.userId, userId),
      ),
    )
    .orderBy(asc(cloudBrowserTimelineEventsTable.sequence))
    .limit(Math.min(Math.max(limit, 1), 300));
  return rows.map(toPublicTimelineEvent);
}

export async function deleteTimelineScreenshotsRefsForSession(
  userId: string,
  browserSessionId: string,
): Promise<void> {
  await db
    .update(cloudBrowserTimelineEventsTable)
    .set({ screenshotId: null })
    .where(
      and(
        eq(cloudBrowserTimelineEventsTable.browserSessionId, browserSessionId),
        eq(cloudBrowserTimelineEventsTable.userId, userId),
      ),
    );
}

