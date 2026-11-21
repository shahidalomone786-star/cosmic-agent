import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import {
  db,
  getDbStorageMode,
  pool,
  userApiKeysTable,
  userKeyDailyUsageTable,
  userKeyEventsTable,
  userKeySettingsTable,
} from "@workspace/db";
import { redactSecrets, runWithRedactedSecrets } from "../lib/redact-secrets";
import {
  assertKeyVaultConfigured,
  encryptApiKey,
  decryptApiKey,
  extractKeyLast4,
  fingerprintApiKey,
  KEY_VAULT_MAX_KEYS_PER_OWNER,
  validateProviderKeyFormat,
  type KeyVaultProvider,
  type KeyVaultStatus,
  type KeyVaultStrategy,
} from "./key-vault-crypto";
import {
  KEY_VALIDATION_CONCURRENCY,
  runWithConcurrencyLimit,
  validateProviderKeyLive,
} from "./key-validator";

export const MAX_KEY_EVENTS_PER_OWNER = 200;

export const REQUIRED_KEY_VAULT_TABLES = [
  "user_api_keys",
  "user_key_settings",
  "user_key_events",
  "user_key_daily_usage",
] as const;

export interface KeyVaultLimits {
  maxKeysPerOwner: number;
  maxBatchSize: number;
  activityRetention: number;
}

export function getKeyVaultLimits(): KeyVaultLimits {
  return {
    maxKeysPerOwner: KEY_VAULT_MAX_KEYS_PER_OWNER,
    maxBatchSize: KEY_VAULT_MAX_KEYS_PER_OWNER,
    activityRetention: MAX_KEY_EVENTS_PER_OWNER,
  };
}

export function getDefaultKeySettings(): {
  strategy: KeyVaultStrategy;
  fallbackPolicy: "strict_user_only" | "platform_when_empty";
  allowPlatformKeys: boolean;
} {
  return {
    strategy: "round_robin",
    fallbackPolicy: "platform_when_empty",
    allowPlatformKeys:
      process.env.ALLOW_PLATFORM_KEYS?.trim().toLowerCase() !== "false",
  };
}

export class KeyVaultSchemaMissingError extends Error {
  readonly statusCode = 503;
  readonly code = "key_vault_schema_missing";
  readonly missingTables: string[];

  constructor(missingTables: string[]) {
    super(
      `API Key Vault database tables are missing (${missingTables.join(", ")}). Run \`npm run db:migrate\` against DATABASE_URL before starting the server.`,
    );
    this.name = "KeyVaultSchemaMissingError";
    this.missingTables = missingTables;
  }
}

export function isDatabaseUnavailableError(error: unknown): boolean {
  if (error instanceof KeyVaultSchemaMissingError) return true;
  if (!error || typeof error !== "object") return false;
  const err = error as {
    code?: unknown;
    message?: unknown;
    cause?: unknown;
  };
  const code = typeof err.code === "string" ? err.code : "";
  const dbCodes = new Set([
    "42P01", // undefined_table
    "08001", // sqlclient_unable_to_establish_sqlconnection
    "08006", // connection_failure
    "57P01", // admin_shutdown
    "57P02", // crash_shutdown
    "57P03", // cannot_connect_now
    "ECONNREFUSED",
    "ECONNRESET",
    "ETIMEDOUT",
    "ENOTFOUND",
    "key_vault_db_unavailable",
    "key_vault_schema_missing",
  ]);
  if (dbCodes.has(code)) return true;
  const msg = typeof err.message === "string" ? err.message.toLowerCase() : "";
  if (
    msg.includes("econnrefused") ||
    msg.includes("relation \"user_api_keys\" does not exist") ||
    msg.includes("relation \"user_key_settings\" does not exist") ||
    msg.includes("relation \"user_key_events\" does not exist") ||
    msg.includes("database is unavailable") ||
    msg.includes("connection terminated unexpectedly")
  ) {
    return true;
  }
  if (err.cause && err.cause !== error) {
    return isDatabaseUnavailableError(err.cause);
  }
  return false;
}

export async function verifyKeyVaultTables(poolOverride?: {
  query: (text: string, values?: unknown[]) => Promise<{ rows: Array<{ table_name?: string }> }>;
}): Promise<{ checked: boolean; missingTables: string[] }> {
  if (!poolOverride && getDbStorageMode() !== "persistent") {
    return { checked: false, missingTables: [] };
  }
  const activePool = poolOverride ?? (pool as {
    query: (text: string, values?: unknown[]) => Promise<{ rows: Array<{ table_name?: string }> }>;
  });
  const result = await activePool.query(
    `SELECT table_name
     FROM information_schema.tables
     WHERE table_schema = 'public'
       AND table_name = ANY($1::text[])`,
    [Array.from(REQUIRED_KEY_VAULT_TABLES)],
  );
  const found = new Set(
    (result?.rows ?? [])
      .map((row) => row?.table_name)
      .filter((name): name is string => typeof name === "string"),
  );
  const missingTables = REQUIRED_KEY_VAULT_TABLES.filter(
    (table) => !found.has(table),
  );
  if (missingTables.length > 0) {
    throw new KeyVaultSchemaMissingError(missingTables);
  }
  return { checked: true, missingTables: [] };
}

export interface PublicVaultKey {
  id: string;
  provider: KeyVaultProvider;
  label: string;
  last4: string;
  status: KeyVaultStatus;
  statusReason: string | null;
  cooldowns: Record<string, { until: number; count: number }>;
  position: number;
  createdAt: string;
  lastValidatedAt: string | null;
  lastUsedAt: string | null;
  dailyUsage: {
    date: string;
    requests: number;
    tokens: number;
    errors: number;
  };
}

export interface VaultKeyEventItem {
  id: string;
  keyId: string | null;
  provider: KeyVaultProvider;
  eventType: string;
  fingerprint: string;
  details: string | null;
  createdAt: string;
}

export interface BulkAddLineOutcome {
  line: number;
  provider: KeyVaultProvider;
  status:
    | "added"
    | "invalid"
    | "duplicate"
    | "valid-but-rate-limited"
    | "network-error";
  last4?: string;
  reason?: string;
  key?: PublicVaultKey;
}

export function getUtcDateString(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

function toPublicVaultKey(
  row: typeof userApiKeysTable.$inferSelect,
  usage?: typeof userKeyDailyUsageTable.$inferSelect,
): PublicVaultKey {
  const today = getUtcDateString();
  const cooldowns: Record<string, { until: number; count: number }> = {};
  const rawCooldowns = (row.cooldowns ?? {}) as Record<
    string,
    { until?: number; count?: number; consecutiveCount?: number } | undefined
  >;
  const now = Date.now();
  for (const [model, entry] of Object.entries(rawCooldowns)) {
    if (entry && typeof entry.until === "number" && entry.until > now) {
      cooldowns[model] = {
        until: entry.until,
        count:
          typeof entry.count === "number"
            ? entry.count
            : typeof entry.consecutiveCount === "number"
              ? entry.consecutiveCount
              : 1,
      };
    }
  }

  return {
    id: row.id,
    provider: row.provider as KeyVaultProvider,
    label: redactSecrets(row.label),
    last4: row.last4,
    status: row.status as KeyVaultStatus,
    statusReason: row.statusReason ? redactSecrets(row.statusReason) : null,
    cooldowns,
    position: row.position,
    createdAt:
      row.createdAt instanceof Date
        ? row.createdAt.toISOString()
        : String(row.createdAt),
    lastValidatedAt: row.lastValidatedAt
      ? row.lastValidatedAt instanceof Date
        ? row.lastValidatedAt.toISOString()
        : String(row.lastValidatedAt)
      : null,
    lastUsedAt: row.lastUsedAt
      ? row.lastUsedAt instanceof Date
        ? row.lastUsedAt.toISOString()
        : String(row.lastUsedAt)
      : null,
    dailyUsage: {
      date: usage?.day ?? today,
      requests: usage?.requests ?? 0,
      tokens: usage?.tokens ?? 0,
      errors: usage?.errors ?? 0,
    },
  };
}

export async function recordVaultEvent(
  tx: typeof db,
  input: {
    ownerId: string;
    keyId?: string | null;
    provider: KeyVaultProvider;
    eventType:
      | "key.added"
      | "key.removed"
      | "key.disabled"
      | "key.validated"
      | "key.failed";
    fingerprint: string;
    details?: string | null;
  },
): Promise<void> {
  await tx.insert(userKeyEventsTable).values({
    id: randomUUID(),
    ownerId: input.ownerId,
    keyId: input.keyId ?? null,
    provider: input.provider,
    eventType: input.eventType,
    fingerprint: input.fingerprint,
    detail: input.details ? redactSecrets(input.details).slice(0, 300) : null,
  });

  // Bound in-app for mock DB parity (PostgreSQL also enforces via trigger)
  const overflowRows = await tx
    .select({ id: userKeyEventsTable.id })
    .from(userKeyEventsTable)
    .where(eq(userKeyEventsTable.ownerId, input.ownerId))
    .orderBy(desc(userKeyEventsTable.createdAt))
    .limit(500);

  if (overflowRows.length > MAX_KEY_EVENTS_PER_OWNER) {
    const toDelete = overflowRows
      .slice(MAX_KEY_EVENTS_PER_OWNER)
      .map((r) => r.id);
    if (toDelete.length > 0) {
      await tx
        .delete(userKeyEventsTable)
        .where(inArray(userKeyEventsTable.id, toDelete));
    }
  }
}

export async function listOwnerKeys(ownerId: string): Promise<PublicVaultKey[]> {
  assertKeyVaultConfigured();
  const rows = await db
    .select()
    .from(userApiKeysTable)
    .where(eq(userApiKeysTable.ownerId, ownerId))
    .orderBy(asc(userApiKeysTable.position), asc(userApiKeysTable.createdAt));

  if (rows.length === 0) return [];
  const today = getUtcDateString();
  const usageRows = await db
    .select()
    .from(userKeyDailyUsageTable)
    .where(
      and(
        eq(userKeyDailyUsageTable.ownerId, ownerId),
        eq(userKeyDailyUsageTable.day, today),
      ),
    );
  const usageByKey = new Map(usageRows.map((u) => [u.keyId, u]));
  return rows.map((row) => toPublicVaultKey(row, usageByKey.get(row.id)));
}

export async function addOwnerKeysBulk(
  ownerId: string,
  input: {
    provider: KeyVaultProvider;
    lines: string[];
    label?: string;
    fetchImpl?: typeof fetch;
  },
): Promise<{
  results: BulkAddLineOutcome[];
  summary: {
    added: number;
    invalid: number;
    duplicate: number;
    validButRateLimited: number;
    networkError: number;
  };
}> {
  assertKeyVaultConfigured();
  const cleanedLines = input.lines.slice(0, KEY_VAULT_MAX_KEYS_PER_OWNER);
  if (cleanedLines.length === 0) {
    throw new Error("Provide at least one API key.");
  }

  const existingRows = await db
    .select({
      id: userApiKeysTable.id,
      fingerprint: userApiKeysTable.fingerprint,
      provider: userApiKeysTable.provider,
      position: userApiKeysTable.position,
    })
    .from(userApiKeysTable)
    .where(eq(userApiKeysTable.ownerId, ownerId));

  if (existingRows.length >= KEY_VAULT_MAX_KEYS_PER_OWNER) {
    throw new Error(
      `Maximum of ${KEY_VAULT_MAX_KEYS_PER_OWNER} API keys per user reached.`,
    );
  }

  const existingFingerprints = new Set(
    existingRows
      .filter((r) => r.provider === input.provider)
      .map((r) => r.fingerprint),
  );
  const batchFingerprints = new Set<string>();
  const outcomes = new Array<BulkAddLineOutcome>(cleanedLines.length);

  interface Candidate {
    index: number;
    rawKey: string;
    fingerprint: string;
    last4: string;
    label: string;
  }
  const candidates: Candidate[] = [];
  const rawSecretsForRedaction: string[] = [];

  for (let i = 0; i < cleanedLines.length; i += 1) {
    const rawLine = cleanedLines[i] ?? "";
    const trimmed = rawLine.trim();
    const formatCheck = validateProviderKeyFormat(input.provider, trimmed);
    if (!formatCheck.ok) {
      outcomes[i] = {
        line: i + 1,
        provider: input.provider,
        status: "invalid",
        reason: formatCheck.reason,
      };
      continue;
    }

    const normalizedKey = formatCheck.key;
    rawSecretsForRedaction.push(normalizedKey);
    const fingerprint = fingerprintApiKey(input.provider, normalizedKey);
    const last4 = extractKeyLast4(normalizedKey);

    if (
      existingFingerprints.has(fingerprint) ||
      batchFingerprints.has(fingerprint)
    ) {
      outcomes[i] = {
        line: i + 1,
        provider: input.provider,
        status: "duplicate",
        last4,
        reason: "Key already exists.",
      };
      continue;
    }
    batchFingerprints.add(fingerprint);

    const baseLabel = input.label?.trim()
      ? redactSecrets(input.label.trim()).slice(0, 64)
      : `${input.provider === "gemini" ? "Gemini" : "Groq"} ••••${last4}`;
    const label =
      cleanedLines.length > 1 && input.label?.trim()
        ? `${baseLabel} #${i + 1}`.slice(0, 80)
        : baseLabel;

    candidates.push({
      index: i,
      rawKey: normalizedKey,
      fingerprint,
      last4,
      label,
    });
  }

  await runWithRedactedSecrets(rawSecretsForRedaction, async () => {
    const validations = await runWithConcurrencyLimit(
      candidates,
      KEY_VALIDATION_CONCURRENCY,
      async (candidate) =>
        validateProviderKeyLive(input.provider, candidate.rawKey, {
          fetchImpl: input.fetchImpl,
        }),
    );

    const toStore: Array<{
      candidate: Candidate;
      validationStatus: "healthy" | "valid-but-rate-limited";
      retryAfterMs?: number;
    }> = [];

    for (let j = 0; j < candidates.length; j += 1) {
      const candidate = candidates[j]!;
      const result = validations[j]!;
      if (result.status === "invalid") {
        outcomes[candidate.index] = {
          line: candidate.index + 1,
          provider: input.provider,
          status: "invalid",
          last4: candidate.last4,
          reason: result.reason ?? "Provider rejected API key.",
        };
      } else if (result.status === "network-error") {
        outcomes[candidate.index] = {
          line: candidate.index + 1,
          provider: input.provider,
          status: "network-error",
          last4: candidate.last4,
          reason: result.reason ?? "Upstream validation failed due to network error.",
        };
      } else {
        toStore.push({
          candidate,
          validationStatus: result.status,
          retryAfterMs: result.retryAfterMs,
        });
      }
    }

    if (toStore.length > 0) {
      await db.transaction(async (tx) => {
        const currentRows = await tx
          .select({
            id: userApiKeysTable.id,
            provider: userApiKeysTable.provider,
            fingerprint: userApiKeysTable.fingerprint,
            position: userApiKeysTable.position,
          })
          .from(userApiKeysTable)
          .where(eq(userApiKeysTable.ownerId, ownerId));

        let remainingSlots = KEY_VAULT_MAX_KEYS_PER_OWNER - currentRows.length;
        let nextPos =
          currentRows.reduce((max, r) => Math.max(max, r.position), -1) + 1;
        const txFingerprints = new Set(
          currentRows
            .filter((r) => r.provider === input.provider)
            .map((r) => r.fingerprint),
        );

        const now = new Date();
        for (const item of toStore) {
          const { candidate, validationStatus, retryAfterMs } = item;
          if (txFingerprints.has(candidate.fingerprint)) {
            outcomes[candidate.index] = {
              line: candidate.index + 1,
              provider: input.provider,
              status: "duplicate",
              last4: candidate.last4,
              reason: "Key already exists.",
            };
            continue;
          }
          if (remainingSlots <= 0) {
            outcomes[candidate.index] = {
              line: candidate.index + 1,
              provider: input.provider,
              status: "invalid",
              last4: candidate.last4,
              reason: `Maximum of ${KEY_VAULT_MAX_KEYS_PER_OWNER} API keys per user reached.`,
            };
            continue;
          }

          const keyId = randomUUID();
          const encrypted = encryptApiKey({
            ownerId,
            keyId,
            provider: input.provider,
            plaintext: candidate.rawKey,
          });
          const cooldowns: Record<string, { until: number; count: number }> =
            validationStatus === "valid-but-rate-limited"
              ? {
                  _default: {
                    until: Date.now() + (retryAfterMs ?? 60_000),
                    count: 1,
                  },
                }
              : {};

          const [inserted] = await tx
            .insert(userApiKeysTable)
            .values({
              id: keyId,
              ownerId,
              provider: input.provider,
              label: candidate.label,
              ciphertext: encrypted.ciphertext,
              iv: encrypted.iv,
              keyVersion: encrypted.keyVersion,
              fingerprint: candidate.fingerprint,
              last4: candidate.last4,
              status: "healthy",
              statusReason:
                validationStatus === "valid-but-rate-limited"
                  ? "Valid key (currently rate-limited during validation)"
                  : null,
              cooldowns,
              lastValidatedAt: now,
              position: nextPos,
            })
            .returning();

          if (!inserted) {
            throw new Error("Failed to store validated key.");
          }

          txFingerprints.add(candidate.fingerprint);
          remainingSlots -= 1;
          nextPos += 1;

          await recordVaultEvent(tx as typeof db, {
            ownerId,
            keyId: inserted.id,
            provider: input.provider,
            eventType: "key.added",
            fingerprint: candidate.fingerprint,
            details:
              validationStatus === "valid-but-rate-limited"
                ? "Added valid key (currently rate-limited)"
                : "Added and validated key",
          });

          outcomes[candidate.index] = {
            line: candidate.index + 1,
            provider: input.provider,
            status:
              validationStatus === "valid-but-rate-limited"
                ? "valid-but-rate-limited"
                : "added",
            last4: candidate.last4,
            key: toPublicVaultKey(inserted),
          };
        }
      });
    }
  });

  const summary = {
    added: 0,
    invalid: 0,
    duplicate: 0,
    validButRateLimited: 0,
    networkError: 0,
  };
  for (const r of outcomes) {
    if (!r) continue;
    if (r.status === "added") summary.added += 1;
    else if (r.status === "invalid") summary.invalid += 1;
    else if (r.status === "duplicate") summary.duplicate += 1;
    else if (r.status === "valid-but-rate-limited")
      summary.validButRateLimited += 1;
    else if (r.status === "network-error") summary.networkError += 1;
  }

  return { results: outcomes, summary };
}

export async function updateOwnerKey(
  ownerId: string,
  keyId: string,
  patch: { label?: string; enabled?: boolean },
): Promise<PublicVaultKey | null> {
  assertKeyVaultConfigured();
  return db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(userApiKeysTable)
      .where(
        and(
          eq(userApiKeysTable.id, keyId),
          eq(userApiKeysTable.ownerId, ownerId),
        ),
      )
      .limit(1);

    if (!existing) return null;

    const updates: Partial<typeof userApiKeysTable.$inferInsert> = {};
    if (typeof patch.label === "string") {
      const cleanLabel = redactSecrets(patch.label.trim()).slice(0, 80);
      if (!cleanLabel) {
        throw new Error("Key label cannot be empty.");
      }
      updates.label = cleanLabel;
    }

    let eventType: "key.disabled" | "key.validated" | undefined;
    let reenabled = false;
    if (typeof patch.enabled === "boolean") {
      if (!patch.enabled && existing.status !== "disabled") {
        updates.status = "disabled";
        updates.statusReason = "Disabled by owner.";
        eventType = "key.disabled";
      } else if (patch.enabled && existing.status === "disabled") {
        updates.status = "unchecked";
        updates.statusReason = null;
        eventType = "key.validated";
        reenabled = true;
      }
    }

    const [updated] =
      Object.keys(updates).length > 0
        ? await tx
            .update(userApiKeysTable)
            .set(updates)
            .where(
              and(
                eq(userApiKeysTable.id, keyId),
                eq(userApiKeysTable.ownerId, ownerId),
              ),
            )
            .returning()
        : [existing];

    if (eventType && updated) {
      await recordVaultEvent(tx as typeof db, {
        ownerId,
        keyId: updated.id,
        provider: updated.provider as KeyVaultProvider,
        eventType,
        fingerprint: updated.fingerprint,
        details: reenabled
          ? "Key re-enabled by owner"
          : "Key disabled by owner",
      });
    }

    return updated ? toPublicVaultKey(updated) : null;
  });
}

export async function deleteOwnerKey(
  ownerId: string,
  keyId: string,
): Promise<boolean> {
  assertKeyVaultConfigured();
  return db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(userApiKeysTable)
      .where(
        and(
          eq(userApiKeysTable.id, keyId),
          eq(userApiKeysTable.ownerId, ownerId),
        ),
      )
      .limit(1);

    if (!existing) return false;

    const deleted = await tx
      .delete(userApiKeysTable)
      .where(
        and(
          eq(userApiKeysTable.id, keyId),
          eq(userApiKeysTable.ownerId, ownerId),
        ),
      )
      .returning({ id: userApiKeysTable.id });

    if (deleted.length > 0) {
      await recordVaultEvent(tx as typeof db, {
        ownerId,
        keyId: null,
        provider: existing.provider as KeyVaultProvider,
        eventType: "key.removed",
        fingerprint: existing.fingerprint,
        details: "Key permanently deleted by owner",
      });
      return true;
    }
    return false;
  });
}

export async function deleteAllOwnerKeys(ownerId: string): Promise<number> {
  assertKeyVaultConfigured();
  return db.transaction(async (tx) => {
    const existing = await tx
      .select({
        id: userApiKeysTable.id,
        provider: userApiKeysTable.provider,
        fingerprint: userApiKeysTable.fingerprint,
      })
      .from(userApiKeysTable)
      .where(eq(userApiKeysTable.ownerId, ownerId));

    if (existing.length === 0) return 0;

    await tx
      .delete(userApiKeysTable)
      .where(eq(userApiKeysTable.ownerId, ownerId));

    for (const row of existing) {
      await recordVaultEvent(tx as typeof db, {
        ownerId,
        keyId: null,
        provider: row.provider as KeyVaultProvider,
        eventType: "key.removed",
        fingerprint: row.fingerprint,
        details: "Key permanently deleted (bulk wipe)",
      });
    }
    return existing.length;
  });
}

export async function testOwnerKey(
  ownerId: string,
  keyId: string,
  fetchImpl?: typeof fetch,
): Promise<{
  status: "healthy" | "invalid" | "valid-but-rate-limited" | "network-error";
  reason?: string;
  key: PublicVaultKey;
} | null> {
  assertKeyVaultConfigured();
  const [row] = await db
    .select()
    .from(userApiKeysTable)
    .where(
      and(
        eq(userApiKeysTable.id, keyId),
        eq(userApiKeysTable.ownerId, ownerId),
      ),
    )
    .limit(1);
  if (!row) return null;

  const plaintext = decryptApiKey({
    ownerId,
    keyId: row.id,
    provider: row.provider as KeyVaultProvider,
    ciphertext: row.ciphertext,
    iv: row.iv,
    keyVersion: row.keyVersion,
  });

  return runWithRedactedSecrets([plaintext], async () => {
    const result = await validateProviderKeyLive(
      row.provider as KeyVaultProvider,
      plaintext,
      { fetchImpl },
    );
    const now = new Date();

    const updated = await db.transaction(async (tx) => {
      const nextStatus: KeyVaultStatus =
        row.status === "disabled"
          ? "disabled"
          : result.status === "invalid"
            ? "invalid"
            : result.status === "healthy" ||
                result.status === "valid-but-rate-limited"
              ? "healthy"
              : (row.status as KeyVaultStatus);

      const nextCooldowns = { ...(row.cooldowns ?? {}) };
      if (result.status === "valid-but-rate-limited") {
        nextCooldowns._default = {
          until: Date.now() + (result.retryAfterMs ?? 60_000),
          count: 1,
        };
      } else if (result.status === "healthy") {
        delete nextCooldowns._default;
      }

      const [saved] = await tx
        .update(userApiKeysTable)
        .set({
          status: nextStatus,
          statusReason:
            result.status === "healthy"
              ? null
              : result.reason
                ? redactSecrets(result.reason).slice(0, 300)
                : row.statusReason,
          cooldowns: nextCooldowns,
          lastValidatedAt: now,
        })
        .where(
          and(
            eq(userApiKeysTable.id, keyId),
            eq(userApiKeysTable.ownerId, ownerId),
          ),
        )
        .returning();

      await recordVaultEvent(tx as typeof db, {
        ownerId,
        keyId: row.id,
        provider: row.provider as KeyVaultProvider,
        eventType: result.status === "invalid" ? "key.failed" : "key.validated",
        fingerprint: row.fingerprint,
        details: result.reason ?? `Live validation returned ${result.status}`,
      });

      return saved;
    });

    return {
      status: result.status,
      reason: result.reason,
      key: toPublicVaultKey(updated ?? row),
    };
  });
}

export async function getOwnerKeySettings(ownerId: string): Promise<{
  strategy: KeyVaultStrategy;
  fallbackPolicy: "strict_user_only" | "platform_when_empty";
  allowPlatformKeys: boolean;
}> {
  const [row] = await db
    .select()
    .from(userKeySettingsTable)
    .where(eq(userKeySettingsTable.ownerId, ownerId))
    .limit(1);

  return {
    strategy: (row?.strategy as KeyVaultStrategy) ?? "round_robin",
    fallbackPolicy:
      row?.fallbackPolicy === "strict_user_only"
        ? "strict_user_only"
        : "platform_when_empty",
    allowPlatformKeys:
      process.env.ALLOW_PLATFORM_KEYS?.trim().toLowerCase() !== "false",
  };
}

export async function updateOwnerKeySettings(
  ownerId: string,
  input: {
    strategy?: KeyVaultStrategy;
    fallbackPolicy?: "strict_user_only" | "platform_when_empty";
  },
): Promise<{
  strategy: KeyVaultStrategy;
  fallbackPolicy: "strict_user_only" | "platform_when_empty";
  allowPlatformKeys: boolean;
}> {
  assertKeyVaultConfigured();
  const current = await getOwnerKeySettings(ownerId);
  const nextStrategy = input.strategy ?? current.strategy;
  const nextFallback = input.fallbackPolicy ?? current.fallbackPolicy;

  const [existing] = await db
    .select()
    .from(userKeySettingsTable)
    .where(eq(userKeySettingsTable.ownerId, ownerId))
    .limit(1);

  if (existing) {
    await db
      .update(userKeySettingsTable)
      .set({
        strategy: nextStrategy,
        fallbackPolicy: nextFallback,
        updatedAt: new Date(),
      })
      .where(eq(userKeySettingsTable.ownerId, ownerId));
  } else {
    await db.insert(userKeySettingsTable).values({
      ownerId,
      strategy: nextStrategy,
      fallbackPolicy: nextFallback,
    });
  }

  return {
    strategy: nextStrategy,
    fallbackPolicy: nextFallback,
    allowPlatformKeys: current.allowPlatformKeys,
  };
}

export async function listOwnerKeyActivity(
  ownerId: string,
  limit = 100,
): Promise<VaultKeyEventItem[]> {
  assertKeyVaultConfigured();
  const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
  const rows = await db
    .select()
    .from(userKeyEventsTable)
    .where(eq(userKeyEventsTable.ownerId, ownerId))
    .orderBy(desc(userKeyEventsTable.createdAt))
    .limit(safeLimit);

  return rows.map((row) => ({
    id: row.id,
    keyId: row.keyId ?? null,
    provider: row.provider as KeyVaultProvider,
    eventType: row.eventType,
    fingerprint: row.fingerprint,
    details: row.detail ? redactSecrets(row.detail) : null,
    createdAt:
      row.createdAt instanceof Date
        ? row.createdAt.toISOString()
        : String(row.createdAt),
  }));
}

export async function incrementKeyDailyUsage(
  ownerId: string,
  keyId: string,
  delta: { requests?: number; tokens?: number; errors?: number },
): Promise<void> {
  const usageDate = getUtcDateString();
  const reqInc = Math.max(0, Math.floor(delta.requests ?? 0));
  const tokInc = Math.max(0, Math.floor(delta.tokens ?? 0));
  const errInc = Math.max(0, Math.floor(delta.errors ?? 0));
  if (reqInc === 0 && tokInc === 0 && errInc === 0) return;

  await db
    .insert(userKeyDailyUsageTable)
    .values({
      keyId,
      ownerId,
      day: usageDate,
      requests: reqInc,
      tokens: tokInc,
      errors: errInc,
    })
    .onConflictDoUpdate({
      target: [userKeyDailyUsageTable.keyId, userKeyDailyUsageTable.day],
      set: {
        requests: sql`${userKeyDailyUsageTable.requests} + ${reqInc}`,
        tokens: sql`${userKeyDailyUsageTable.tokens} + ${tokInc}`,
        errors: sql`${userKeyDailyUsageTable.errors} + ${errInc}`,
      },
    });
}
