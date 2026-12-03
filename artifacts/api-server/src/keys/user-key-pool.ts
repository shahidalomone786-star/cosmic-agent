import { and, asc, eq, ne } from "drizzle-orm";
import {
  db,
  userApiKeysTable,
  userKeyDailyUsageTable,
  userKeySettingsTable,
} from "@workspace/db";
import {
  GroqKeyManager,
  type GroqKeyHealth,
  type GroqKeyLease,
  type GroqKeyStatus,
  type KeyAttemptMetadata,
} from "../ai/groq-key-manager";
import { getPlatformGeminiKeyManager } from "../ai/gemini-key-manager";
import { getPlatformGroqKeyManager } from "../ai/groq-key-manager";
import { registerActiveSecret, redactSecrets } from "../lib/redact-secrets";
import {
  assertKeyVaultConfigured,
  decryptApiKey,
  normalizeProviderCompatibilityMode,
  type KeyVaultProvider,
  type KeyVaultStrategy,
  type ProviderCompatibilityMode,
} from "./key-vault-crypto";
import {
  getUtcDateString,
  incrementKeyDailyUsage,
  recordVaultEvent,
} from "./key-vault-service";

export const DEFAULT_COOLDOWN_BASE_MS = 60_000;
export const MAX_COOLDOWN_MS = 15 * 60_000;
export const TRANSIENT_5XX_BACKOFF_MS = 2_000;

export const USER_KEYS_EXHAUSTED_MESSAGE =
  "all your keys are cooling down or invalid";

export class UserKeysExhaustedError extends Error {
  readonly code = "user_keys_exhausted";
  readonly statusCode = 429;
  readonly retryable = false;
  readonly retryAfterMs?: number;
  failedAttempts?: number;

  constructor(message = USER_KEYS_EXHAUSTED_MESSAGE, retryAfterMs?: number) {
    super(message);
    this.name = "UserKeysExhaustedError";
    if (typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
      this.retryAfterMs = Math.ceil(retryAfterMs);
    }
  }
}

export class PlatformKeysDisabledError extends Error {
  readonly code = "platform_keys_disabled";
  readonly statusCode = 503;

  constructor(
    message = "Platform API keys are disabled. Add your own API key in the Key Vault.",
  ) {
    super(message);
    this.name = "PlatformKeysDisabledError";
  }
}

export function isUserKeysExhaustedError(error: unknown): boolean {
  if (error instanceof UserKeysExhaustedError) return true;
  if (!error || typeof error !== "object") return false;
  const typed = error as { code?: unknown; message?: unknown };
  if (typed.code === "user_keys_exhausted") return true;
  if (
    typeof typed.message === "string" &&
    typed.message.toLowerCase().includes(USER_KEYS_EXHAUSTED_MESSAGE)
  ) {
    return true;
  }
  return false;
}

export interface KeyManagerLike {
  readonly isUserKeyPool?: boolean;
  acquire(modelId?: string): GroqKeyLease | undefined;
  acquireAsync?(modelId?: string): Promise<GroqKeyLease | undefined>;
  markSuccess(
    id: string,
    metadata?: KeyAttemptMetadata,
    modelId?: string,
    tokens?: number,
  ): void;
  markRateLimited(
    id: string,
    metadata?: KeyAttemptMetadata,
    modelId?: string,
    retryDelayMs?: number,
  ): void;
  markFailure(
    id: string,
    permanent?: boolean,
    metadata?: KeyAttemptMetadata,
    retryDelayMs?: number,
  ): void;
  recordAttempt(id: string, metadata: KeyAttemptMetadata): void;
  getNextAvailableAt?(modelId?: string): number | undefined;
  getStatus(): {
    configured: number;
    available: number;
    configuredKeyCount: number;
    loadedKeyCount: number;
    usableKeyCount: number;
    keys: GroqKeyStatus[];
  };
}

interface PoolKeyRecord {
  id: string;
  label: string;
  fingerprint: string;
  ciphertext: string;
  iv: string;
  keyVersion: number;
  status: string;
  statusReason: string | null;
  baseUrl: string | null;
  compatibilityMode: ProviderCompatibilityMode;
  cooldowns: Record<string, { until: number; count: number }>;
  position: number;
  createdAtMs: number;
  lastUsedAtMs: number;
  dailyRequests: number;
  transientBackoffUntil: number;
  lastFailureCategory?: string;
  lastHttpStatus?: number;
  lastDurationMs?: number;
  rateLimitCount: number;
}

interface PoolCoordinator {
  rrCursor: number;
  usageCounts: Map<string, number>;
  transientBackoffs: Map<string, number>;
  mutex: Promise<void>;
}

const poolCoordinators = new Map<string, PoolCoordinator>();

function getCoordinator(ownerId: string, provider: KeyVaultProvider): PoolCoordinator {
  const key = `${ownerId}:${provider}`;
  let coord = poolCoordinators.get(key);
  if (!coord) {
    coord = {
      rrCursor: 0,
      usageCounts: new Map(),
      transientBackoffs: new Map(),
      mutex: Promise.resolve(),
    };
    poolCoordinators.set(key, coord);
  }
  return coord;
}

export function resetUserKeyPoolCoordinatorsForTest(): void {
  poolCoordinators.clear();
}

function withCoordinatorLock<T>(
  coord: PoolCoordinator,
  fn: () => Promise<T>,
): Promise<T> {
  const next = coord.mutex.catch(() => undefined).then(fn);
  coord.mutex = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

function activeCooldownUntil(
  cooldowns: Record<string, { until: number; count: number }>,
  modelId: string | undefined,
  now: number,
): number | undefined {
  const modelKey = modelId || "_default";
  const specific = cooldowns[modelKey]?.until;
  const def = cooldowns._default?.until;
  const candidates = [specific, def].filter(
    (v): v is number => typeof v === "number" && v > now,
  );
  if (!modelId) {
    for (const entry of Object.values(cooldowns)) {
      if (entry && typeof entry.until === "number" && entry.until > now) {
        candidates.push(entry.until);
      }
    }
  }
  return candidates.length > 0 ? Math.max(...candidates) : undefined;
}

/**
 * Per-user encrypted API Key Pool implementing the exact `GroqKeyManager` interface
 * plus row-locked async selection and per-key/day usage tracking.
 */
export class UserKeyPool implements KeyManagerLike {
  readonly isUserKeyPool = true;
  private keys: PoolKeyRecord[] = [];
  private strategy: KeyVaultStrategy = "round_robin";
  private pendingWrites: Promise<void>[] = [];

  constructor(
    readonly ownerId: string,
    readonly provider: KeyVaultProvider,
  ) {}

  async refresh(): Promise<void> {
    assertKeyVaultConfigured();
    const [settingsRow] = await db
      .select()
      .from(userKeySettingsTable)
      .where(eq(userKeySettingsTable.ownerId, this.ownerId))
      .limit(1);

    const rows = await db
      .select()
      .from(userApiKeysTable)
      .where(
        and(
          eq(userApiKeysTable.ownerId, this.ownerId),
          eq(userApiKeysTable.provider, this.provider),
          ne(userApiKeysTable.status, "disabled"),
          ne(userApiKeysTable.status, "revoked"),
        ),
      )
      .orderBy(asc(userApiKeysTable.position), asc(userApiKeysTable.createdAt));

    const today = getUtcDateString();
    const usageRows = await db
      .select()
      .from(userKeyDailyUsageTable)
      .where(
        and(
          eq(userKeyDailyUsageTable.ownerId, this.ownerId),
          eq(userKeyDailyUsageTable.day, today),
        ),
      );
    const usageByKey = new Map(usageRows.map((u) => [u.keyId, u.requests]));
    const coord = getCoordinator(this.ownerId, this.provider);

    this.strategy =
      (settingsRow?.strategy as KeyVaultStrategy) ?? "round_robin";

    const existingById = new Map(this.keys.map((k) => [k.id, k]));
    this.keys = rows.map((row) => {
      const prev = existingById.get(row.id);
      const dbCount = usageByKey.get(row.id) ?? 0;
      const inFlight = coord.usageCounts.get(row.id) ?? 0;
      return {
        id: row.id,
        label: row.label,
        fingerprint: row.fingerprint,
        ciphertext: row.ciphertext,
        iv: row.iv,
        keyVersion: row.keyVersion,
        status: row.status,
        statusReason: row.statusReason ?? null,
        baseUrl: row.baseUrl ?? null,
        compatibilityMode: normalizeProviderCompatibilityMode(
          this.provider,
          row.compatibilityMode as ProviderCompatibilityMode | undefined,
        ),
        cooldowns: { ...(row.cooldowns ?? {}) },
        position: row.position,
        createdAtMs:
          row.createdAt instanceof Date
            ? row.createdAt.getTime()
            : new Date(row.createdAt).getTime(),
        lastUsedAtMs: row.lastUsedAt
          ? row.lastUsedAt instanceof Date
            ? row.lastUsedAt.getTime()
            : new Date(row.lastUsedAt).getTime()
          : 0,
        dailyRequests: Math.max(dbCount, inFlight),
        transientBackoffUntil: coord.transientBackoffs.get(row.id) ?? 0,
        lastFailureCategory: prev?.lastFailureCategory,
        lastHttpStatus: prev?.lastHttpStatus,
        lastDurationMs: prev?.lastDurationMs,
        rateLimitCount: prev?.rateLimitCount ?? 0,
      };
    });
  }

  private selectAndDecryptFromMemory(modelId?: string): GroqKeyLease | undefined {
    const coord = getCoordinator(this.ownerId, this.provider);
    const now = Date.now();
    const eligibleIndices: number[] = [];

    for (let i = 0; i < this.keys.length; i += 1) {
      const k = this.keys[i]!;
      if (k.status === "disabled" || k.status === "invalid" || k.status === "revoked") continue;
      if ((coord.transientBackoffs.get(k.id) ?? 0) > now) continue;
      if (activeCooldownUntil(k.cooldowns, modelId, now)) continue;
      eligibleIndices.push(i);
    }

    if (eligibleIndices.length === 0) return undefined;

    let pickedIndex: number;
    if (this.strategy === "priority_failover") {
      pickedIndex = eligibleIndices[0]!;
    } else if (this.strategy === "least_used") {
      pickedIndex = eligibleIndices.reduce((bestIdx, curIdx) => {
        const best = this.keys[bestIdx]!;
        const cur = this.keys[curIdx]!;
        const bestCount = Math.max(
          best.dailyRequests,
          coord.usageCounts.get(best.id) ?? 0,
        );
        const curCount = Math.max(
          cur.dailyRequests,
          coord.usageCounts.get(cur.id) ?? 0,
        );
        if (curCount !== bestCount) return curCount < bestCount ? curIdx : bestIdx;
        if (cur.lastUsedAtMs !== best.lastUsedAtMs) {
          return cur.lastUsedAtMs < best.lastUsedAtMs ? curIdx : bestIdx;
        }
        return cur.position < best.position ? curIdx : bestIdx;
      }, eligibleIndices[0]!);
    } else {
      // round_robin
      const start = coord.rrCursor % this.keys.length;
      let chosen: number | undefined;
      for (let offset = 0; offset < this.keys.length; offset += 1) {
        const idx = (start + offset) % this.keys.length;
        if (eligibleIndices.includes(idx)) {
          chosen = idx;
          break;
        }
      }
      pickedIndex = chosen ?? eligibleIndices[0]!;
      coord.rrCursor = (pickedIndex + 1) % this.keys.length;
    }

    const picked = this.keys[pickedIndex]!;
    picked.lastUsedAtMs = now;
    picked.dailyRequests += 1;
    coord.usageCounts.set(picked.id, picked.dailyRequests);

    const secret = decryptApiKey({
      ownerId: this.ownerId,
      keyId: picked.id,
      provider: this.provider,
      ciphertext: picked.ciphertext,
      iv: picked.iv,
      keyVersion: picked.keyVersion,
    });
    registerActiveSecret(secret);
    return {
      id: picked.id,
      secret,
      label: picked.label,
      baseUrl: picked.baseUrl,
      compatibilityMode: picked.compatibilityMode,
    };
  }

  acquire(modelId?: string): GroqKeyLease | undefined {
    const lease = this.selectAndDecryptFromMemory(modelId);
    if (!lease) return undefined;
    const nowDate = new Date();
    this.enqueueWrite(
      db
        .update(userApiKeysTable)
        .set({ lastUsedAt: nowDate })
        .where(
          and(
            eq(userApiKeysTable.id, lease.id),
            eq(userApiKeysTable.ownerId, this.ownerId),
          ),
        )
        .then(() => undefined),
    );
    return lease;
  }

  /**
   * Concurrency-safe database row-locked selection (`FOR UPDATE`) for async callers.
   */
  async acquireAsync(modelId?: string): Promise<GroqKeyLease | undefined> {
    const coord = getCoordinator(this.ownerId, this.provider);
    return withCoordinatorLock(coord, async () => {
      assertKeyVaultConfigured();
      return db.transaction(async (tx) => {
        const [settingsRow] = await tx
          .select()
          .from(userKeySettingsTable)
          .where(eq(userKeySettingsTable.ownerId, this.ownerId))
          .limit(1);
        this.strategy =
          (settingsRow?.strategy as KeyVaultStrategy) ?? "round_robin";

        const rows = await tx
          .select()
          .from(userApiKeysTable)
          .where(
            and(
              eq(userApiKeysTable.ownerId, this.ownerId),
              eq(userApiKeysTable.provider, this.provider),
              ne(userApiKeysTable.status, "disabled"),
              ne(userApiKeysTable.status, "revoked"),
            ),
          )
          .orderBy(asc(userApiKeysTable.position), asc(userApiKeysTable.createdAt))
          .for("update");

        const today = getUtcDateString();
        const usageRows = await tx
          .select()
          .from(userKeyDailyUsageTable)
          .where(
            and(
              eq(userKeyDailyUsageTable.ownerId, this.ownerId),
              eq(userKeyDailyUsageTable.day, today),
            ),
          );
        const usageByKey = new Map(usageRows.map((u) => [u.keyId, u.requests]));
        const existingById = new Map(this.keys.map((k) => [k.id, k]));

        this.keys = rows.map((row) => {
          const prev = existingById.get(row.id);
          const dbCount = usageByKey.get(row.id) ?? 0;
          const coordCount = coord.usageCounts.get(row.id) ?? 0;
          return {
            id: row.id,
            label: row.label,
            fingerprint: row.fingerprint,
            ciphertext: row.ciphertext,
            iv: row.iv,
            keyVersion: row.keyVersion,
            status: row.status,
            statusReason: row.statusReason ?? null,
            baseUrl: row.baseUrl ?? null,
            compatibilityMode: normalizeProviderCompatibilityMode(
              this.provider,
              row.compatibilityMode as ProviderCompatibilityMode | undefined,
            ),
            cooldowns: { ...(row.cooldowns ?? {}) },
            position: row.position,
            createdAtMs:
              row.createdAt instanceof Date
                ? row.createdAt.getTime()
                : new Date(row.createdAt).getTime(),
            lastUsedAtMs: row.lastUsedAt
              ? row.lastUsedAt instanceof Date
                ? row.lastUsedAt.getTime()
                : new Date(row.lastUsedAt).getTime()
              : 0,
            dailyRequests: Math.max(dbCount, coordCount),
            transientBackoffUntil: coord.transientBackoffs.get(row.id) ?? 0,
            lastFailureCategory: prev?.lastFailureCategory,
            lastHttpStatus: prev?.lastHttpStatus,
            lastDurationMs: prev?.lastDurationMs,
            rateLimitCount: prev?.rateLimitCount ?? 0,
          };
        });

        const lease = this.selectAndDecryptFromMemory(modelId);
        if (!lease) return undefined;

        await tx
          .update(userApiKeysTable)
          .set({ lastUsedAt: new Date() })
          .where(
            and(
              eq(userApiKeysTable.id, lease.id),
              eq(userApiKeysTable.ownerId, this.ownerId),
            ),
          );
        return lease;
      });
    });
  }

  markSuccess(
    id: string,
    metadata?: KeyAttemptMetadata,
    modelId?: string,
    tokens = 0,
  ): void {
    const key = this.keys.find((k) => k.id === id);
    if (!key) return;
    const coord = getCoordinator(this.ownerId, this.provider);
    coord.transientBackoffs.delete(id);
    const modelKey = modelId || "_default";
    delete key.cooldowns[modelKey];
    delete key.cooldowns._default;
    key.status = "healthy";
    key.statusReason = null;
    key.lastFailureCategory = undefined;
    key.lastHttpStatus = metadata?.httpStatus;
    key.lastDurationMs = metadata?.durationMs;

    const updatedCooldowns = { ...key.cooldowns };
    this.enqueueWrite(
      (async () => {
        await db
          .update(userApiKeysTable)
          .set({
            status: "healthy",
            statusReason: null,
            cooldowns: updatedCooldowns,
            lastUsedAt: new Date(),
          })
          .where(
            and(
              eq(userApiKeysTable.id, id),
              eq(userApiKeysTable.ownerId, this.ownerId),
            ),
          );
        await incrementKeyDailyUsage(this.ownerId, id, {
          requests: 1,
          tokens: Math.max(0, Math.floor(tokens || 0)),
        });
      })(),
    );
  }

  markRateLimited(
    id: string,
    metadata?: KeyAttemptMetadata,
    modelId?: string,
    retryDelayMs?: number,
  ): void {
    const key = this.keys.find((k) => k.id === id);
    if (!key) return;
    key.rateLimitCount += 1;
    key.lastFailureCategory = metadata?.category ?? "RATE_LIMITED_429";
    key.lastHttpStatus = metadata?.httpStatus;
    key.lastDurationMs = metadata?.durationMs;

    const modelKey = modelId || "_default";
    const prevCount = key.cooldowns[modelKey]?.count ?? 0;
    const durationMs =
      typeof retryDelayMs === "number" && retryDelayMs > 0
        ? retryDelayMs
        : Math.min(
            MAX_COOLDOWN_MS,
            DEFAULT_COOLDOWN_BASE_MS * Math.pow(2, prevCount),
          );

    const nextEntry = {
      until: Date.now() + durationMs,
      count: prevCount + 1,
    };
    key.cooldowns[modelKey] = nextEntry;
    const updatedCooldowns = { ...key.cooldowns };

    this.enqueueWrite(
      (async () => {
        await db
          .update(userApiKeysTable)
          .set({
            cooldowns: updatedCooldowns,
            statusReason: "Rate limited (HTTP 429)",
          })
          .where(
            and(
              eq(userApiKeysTable.id, id),
              eq(userApiKeysTable.ownerId, this.ownerId),
            ),
          );
        await incrementKeyDailyUsage(this.ownerId, id, {
          requests: 1,
          errors: 1,
        });
      })(),
    );
  }

  markFailure(
    id: string,
    permanent = false,
    metadata?: KeyAttemptMetadata,
    retryDelayMs?: number,
  ): void {
    const key = this.keys.find((k) => k.id === id);
    if (!key) return;
    const coord = getCoordinator(this.ownerId, this.provider);
    key.lastFailureCategory = metadata?.category ?? "OTHER";
    key.lastHttpStatus = metadata?.httpStatus;
    key.lastDurationMs = metadata?.durationMs;

    if (permanent) {
      key.status = "invalid";
      const safeReason = redactSecrets(
        metadata?.category || `Rejected by provider (HTTP ${metadata?.httpStatus ?? 401})`,
      ).slice(0, 300);
      key.statusReason = safeReason;

      this.enqueueWrite(
        (async () => {
          await db.transaction(async (tx) => {
            await tx
              .update(userApiKeysTable)
              .set({
                status: "invalid",
                statusReason: safeReason,
              })
              .where(
                and(
                  eq(userApiKeysTable.id, id),
                  eq(userApiKeysTable.ownerId, this.ownerId),
                ),
              );
            await recordVaultEvent(tx as typeof db, {
              ownerId: this.ownerId,
              keyId: id,
              provider: this.provider,
              eventType: "key.failed",
              fingerprint: key.fingerprint,
              details: safeReason,
            });
          });
          await incrementKeyDailyUsage(this.ownerId, id, {
            requests: 1,
            errors: 1,
          });
        })(),
      );
      return;
    }

    // 5xx / transient error: short backoff in memory WITHOUT penalizing the key in DB cooldowns
    const backoffMs =
      typeof retryDelayMs === "number" && retryDelayMs > 0
        ? Math.min(retryDelayMs, 10_000)
        : TRANSIENT_5XX_BACKOFF_MS;
    key.transientBackoffUntil = Date.now() + backoffMs;
    coord.transientBackoffs.set(id, key.transientBackoffUntil);
    this.enqueueWrite(
      incrementKeyDailyUsage(this.ownerId, id, { requests: 1, errors: 1 }),
    );
  }

  recordAttempt(id: string, metadata: KeyAttemptMetadata): void {
    const key = this.keys.find((k) => k.id === id);
    if (!key) return;
    key.lastFailureCategory = metadata.category;
    key.lastHttpStatus = metadata.httpStatus;
    key.lastDurationMs = metadata.durationMs;
  }

  getNextAvailableAt(modelId?: string): number | undefined {
    const now = Date.now();
    const coord = getCoordinator(this.ownerId, this.provider);
    let earliest: number | undefined;
    for (const k of this.keys) {
      if (k.status === "invalid" || k.status === "disabled" || k.status === "revoked") continue;
      const cd = activeCooldownUntil(k.cooldowns, modelId, now);
      const transient = coord.transientBackoffs.get(k.id);
      const candidates = [cd, transient].filter(
        (v): v is number => typeof v === "number" && v > now,
      );
      if (candidates.length === 0) {
        return now;
      }
      const keyNext = Math.max(...candidates);
      if (earliest === undefined || keyNext < earliest) {
        earliest = keyNext;
      }
    }
    return earliest;
  }

  getStatus(): {
    configured: number;
    available: number;
    configuredKeyCount: number;
    loadedKeyCount: number;
    usableKeyCount: number;
    keys: GroqKeyStatus[];
  } {
    const now = Date.now();
    const coord = getCoordinator(this.ownerId, this.provider);
    const items: GroqKeyStatus[] = this.keys.map((k) => {
      const cd = activeCooldownUntil(k.cooldowns, undefined, now);
      const transient = coord.transientBackoffs.get(k.id);
      let health: GroqKeyHealth = "available";
      if (k.status === "invalid" || k.status === "disabled" || k.status === "revoked") {
        health = "unavailable";
      } else if (cd && cd > now) {
        health = "rate_limited";
      } else if (transient && transient > now) {
        health = "temporarily_failed";
      }
      return {
        id: k.id,
        status: health,
        cooldownUntil: cd ?? (transient && transient > now ? transient : undefined),
        lastUsedAt: k.lastUsedAtMs || undefined,
        rateLimitCount: k.rateLimitCount,
        lastFailureCategory: k.lastFailureCategory,
        lastHttpStatus: k.lastHttpStatus,
        lastDurationMs: k.lastDurationMs,
      };
    });
    const available = items.filter((k) => k.status === "available").length;
    return {
      configured: items.length,
      available,
      configuredKeyCount: items.length,
      loadedKeyCount: items.length,
      usableKeyCount: available,
      keys: items,
    };
  }

  async flushWrites(): Promise<void> {
    while (this.pendingWrites.length > 0) {
      const batch = this.pendingWrites.splice(0, this.pendingWrites.length);
      await Promise.allSettled(batch);
    }
  }

  private enqueueWrite(promise: Promise<void>): void {
    const tracked = promise
      .catch(() => undefined)
      .finally(() => {
        const idx = this.pendingWrites.indexOf(tracked);
        if (idx >= 0) this.pendingWrites.splice(idx, 1);
      });
    this.pendingWrites.push(tracked);
  }
}

export async function acquireKeyLease(
  manager: KeyManagerLike,
  modelId?: string,
): Promise<GroqKeyLease | undefined> {
  if (typeof manager.acquireAsync === "function") {
    return manager.acquireAsync(modelId);
  }
  return manager.acquire(modelId);
}

function readEnvSecretsForProvider(
  provider: "nvidia" | "openai" | "anthropic",
): string[] {
  const prefix =
    provider === "nvidia"
      ? "NVIDIA"
      : provider === "openai"
        ? "OPENAI"
        : "ANTHROPIC";
  const single = [
    process.env[`${prefix}_API_KEY`]?.trim() ?? "",
    ...(provider === "nvidia"
      ? [process.env.NVIDIA_NIM_API_KEY?.trim() ?? ""]
      : []),
  ];
  const numbered = Array.from(
    { length: 5 },
    (_, i) => process.env[`${prefix}_API_KEY_${i + 1}`]?.trim() ?? "",
  );
  const grouped = (process.env[`${prefix}_API_KEYS`] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return Array.from(new Set([...single, ...numbered, ...grouped].filter(Boolean)));
}

const platformExtraManagers = new Map<
  "nvidia" | "openai" | "anthropic",
  GroqKeyManager
>();

export function getPlatformProviderKeyManager(
  provider: KeyVaultProvider,
): KeyManagerLike {
  if (provider === "gemini") return getPlatformGeminiKeyManager();
  if (provider === "groq") return getPlatformGroqKeyManager();
  const envSecrets = readEnvSecretsForProvider(provider);
  const existing = platformExtraManagers.get(provider);
  if (existing && existing.getStatus().configured === envSecrets.length) {
    return existing;
  }
  const manager = new GroqKeyManager(envSecrets, 30_000, provider);
  platformExtraManagers.set(provider, manager);
  return manager;
}

export function hasPlatformKeysForProvider(provider: KeyVaultProvider): boolean {
  if (process.env.ALLOW_PLATFORM_KEYS?.trim().toLowerCase() === "false") {
    return false;
  }
  return getPlatformProviderKeyManager(provider).getStatus().configured > 0;
}

/**
 * Resolves the authoritative key pool for an owner + provider:
 * - If owner has >= 1 active (status !== 'disabled' && status !== 'revoked') vault key, returns ONLY UserKeyPool.
 *   Never falls back to platform keys when user keys fail.
 * - Otherwise, returns platform key manager if ALLOW_PLATFORM_KEYS !== 'false',
 *   or throws PlatformKeysDisabledError.
 */
export async function resolveKeySource(
  ownerId: string | undefined,
  provider: KeyVaultProvider,
): Promise<KeyManagerLike> {
  if (ownerId) {
    const enabledKeys = await db
      .select({ id: userApiKeysTable.id })
      .from(userApiKeysTable)
      .where(
        and(
          eq(userApiKeysTable.ownerId, ownerId),
          eq(userApiKeysTable.provider, provider),
          ne(userApiKeysTable.status, "disabled"),
          ne(userApiKeysTable.status, "revoked"),
        ),
      )
      .limit(1);

    if (enabledKeys.length > 0) {
      // Fail closed if KEY_VAULT_MASTER_KEY is missing/invalid
      assertKeyVaultConfigured();
      const pool = new UserKeyPool(ownerId, provider);
      await pool.refresh();
      return pool;
    }

    const [settingsRow] = await db
      .select({ fallbackPolicy: userKeySettingsTable.fallbackPolicy })
      .from(userKeySettingsTable)
      .where(eq(userKeySettingsTable.ownerId, ownerId))
      .limit(1);
    if (settingsRow?.fallbackPolicy === "strict_user_only") {
      throw new PlatformKeysDisabledError(
        "Your key fallback policy is set to strict_user_only. Add an enabled API key in the Key Vault.",
      );
    }
  }

  const allowPlatform =
    process.env.ALLOW_PLATFORM_KEYS?.trim().toLowerCase() !== "false";
  if (!allowPlatform) {
    throw new PlatformKeysDisabledError();
  }

  return getPlatformProviderKeyManager(provider);
}
