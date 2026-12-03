import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  db,
  providerHealthStatesTable,
  type ProviderAvailableModelMetadata,
  type ProviderCircuitState,
} from "@workspace/db";
import type { KeyVaultProvider } from "../keys/key-vault-crypto";
import { redactSecrets } from "../lib/redact-secrets";

export interface CircuitSnapshot {
  ownerScope: string;
  provider: KeyVaultProvider;
  circuitState: ProviderCircuitState;
  failureCount: number;
  consecutiveRateLimits: number;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  lastCheckedAt: number | null;
  lastSuccessAt: number | null;
  openUntil: number | null;
  availableModels: ProviderAvailableModelMetadata[];
}

export interface CircuitDecision {
  allowed: boolean;
  state: ProviderCircuitState;
  openUntil?: number;
  reason?: string;
}

export type ModelHealthStatus =
  | "available"
  | "degraded"
  | "cooldown"
  | "outage"
  | "unavailable";

export interface ModelHealthSnapshot {
  ownerScope: string;
  provider: KeyVaultProvider;
  modelId: string;
  status: ModelHealthStatus;
  successCount: number;
  failureCount: number;
  toolCallFailureCount: number;
  averageLatencyMs: number | null;
  lastLatencyMs: number | null;
  lastTtftMs: number | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  lastCheckedAt: number | null;
  lastSuccessAt: number | null;
  cooldownUntil: number | null;
}

const FAILURE_THRESHOLD = 3;
const CIRCUIT_OPEN_MS = 30_000;
const RATE_LIMIT_CIRCUIT_OPEN_MS = 15_000;
const MAX_RETRY_AFTER_MS = 120_000;

const CIRCUIT_STORE_SYMBOL = Symbol.for("cosmic.providerResilience.circuits");
const MODEL_HEALTH_STORE_SYMBOL = Symbol.for("cosmic.providerResilience.modelHealth");
const g = globalThis as unknown as Record<
  symbol,
  Map<string, any> | undefined
>;
const circuitMap: Map<string, CircuitSnapshot> =
  g[CIRCUIT_STORE_SYMBOL] ??
  (g[CIRCUIT_STORE_SYMBOL] = new Map<string, CircuitSnapshot>());
const modelHealthMap: Map<string, ModelHealthSnapshot> =
  g[MODEL_HEALTH_STORE_SYMBOL] ??
  (g[MODEL_HEALTH_STORE_SYMBOL] = new Map<string, ModelHealthSnapshot>());

export function toOwnerScope(ownerId?: string): string {
  const clean = ownerId?.trim();
  return clean ? `user:${clean}` : "platform";
}

function circuitKey(ownerScope: string, provider: KeyVaultProvider): string {
  return `${ownerScope}::${provider}`;
}

function modelHealthKey(ownerScope: string, provider: KeyVaultProvider, modelId: string): string {
  return `${ownerScope}::${provider}::${modelId}`;
}

function getOrCreateSnapshot(
  ownerScope: string,
  provider: KeyVaultProvider,
): CircuitSnapshot {
  const key = circuitKey(ownerScope, provider);
  let existing = circuitMap.get(key);
  if (!existing) {
    existing = {
      ownerScope,
      provider,
      circuitState: "closed",
      failureCount: 0,
      consecutiveRateLimits: 0,
      lastErrorCode: null,
      lastErrorMessage: null,
      lastCheckedAt: null,
      lastSuccessAt: null,
      openUntil: null,
      availableModels: [],
    };
    circuitMap.set(key, existing);
  }
  return existing;
}

function getOrCreateModelHealth(
  ownerScope: string,
  provider: KeyVaultProvider,
  modelId: string,
): ModelHealthSnapshot {
  const key = modelHealthKey(ownerScope, provider, modelId);
  let existing = modelHealthMap.get(key);
  if (!existing) {
    existing = {
      ownerScope,
      provider,
      modelId,
      status: "available",
      successCount: 0,
      failureCount: 0,
      toolCallFailureCount: 0,
      averageLatencyMs: null,
      lastLatencyMs: null,
      lastTtftMs: null,
      lastErrorCode: null,
      lastErrorMessage: null,
      lastCheckedAt: null,
      lastSuccessAt: null,
      cooldownUntil: null,
    };
    modelHealthMap.set(key, existing);
  }
  return existing;
}

export function resetProviderResilienceForTests(): void {
  circuitMap.clear();
  modelHealthMap.clear();
}

export function canAttemptProvider(
  ownerId: string | undefined,
  provider: KeyVaultProvider,
): CircuitDecision {
  const ownerScope = toOwnerScope(ownerId);
  const snap = getOrCreateSnapshot(ownerScope, provider);
  const now = Date.now();

  if (snap.circuitState === "open") {
    if (snap.openUntil && snap.openUntil > now) {
      return {
        allowed: false,
        state: "open",
        openUntil: snap.openUntil,
        reason:
          snap.lastErrorMessage ||
          `Provider ${provider} circuit is temporarily open while recovering from upstream failures.`,
      };
    }
    snap.circuitState = "half_open";
    snap.openUntil = null;
    void persistCircuitSnapshot(ownerId, snap);
    return { allowed: true, state: "half_open" };
  }

  return { allowed: true, state: snap.circuitState };
}

export function getProviderCircuitSnapshot(
  ownerId: string | undefined,
  provider: KeyVaultProvider,
): CircuitSnapshot {
  const ownerScope = toOwnerScope(ownerId);
  const snap = getOrCreateSnapshot(ownerScope, provider);
  if (snap.circuitState === "open" && snap.openUntil && snap.openUntil <= Date.now()) {
    snap.circuitState = "half_open";
    snap.openUntil = null;
  }
  return {
    ...snap,
    availableModels: [...snap.availableModels],
  };
}

export function recordProviderSuccess(
  ownerId: string | undefined,
  provider: KeyVaultProvider,
  options?: { availableModels?: ProviderAvailableModelMetadata[] },
): CircuitSnapshot {
  const ownerScope = toOwnerScope(ownerId);
  const snap = getOrCreateSnapshot(ownerScope, provider);
  const now = Date.now();
  snap.circuitState = "closed";
  snap.failureCount = 0;
  snap.consecutiveRateLimits = 0;
  snap.lastErrorCode = null;
  snap.lastErrorMessage = null;
  snap.lastCheckedAt = now;
  snap.lastSuccessAt = now;
  snap.openUntil = null;
  if (options?.availableModels && options.availableModels.length > 0) {
    snap.availableModels = options.availableModels;
  }
  void persistCircuitSnapshot(ownerId, snap);
  return { ...snap, availableModels: [...snap.availableModels] };
}

export function recordProviderFailure(
  ownerId: string | undefined,
  provider: KeyVaultProvider,
  failure: {
    code: string;
    message: string;
    rateLimited?: boolean;
    retryAfterMs?: number;
    tripCircuitImmediately?: boolean;
  },
): CircuitSnapshot {
  const ownerScope = toOwnerScope(ownerId);
  const snap = getOrCreateSnapshot(ownerScope, provider);
  const now = Date.now();
  snap.failureCount += 1;
  snap.lastCheckedAt = now;
  snap.lastErrorCode = failure.code;
  snap.lastErrorMessage = redactSecrets(failure.message).slice(0, 300);

  if (failure.rateLimited) {
    snap.consecutiveRateLimits += 1;
  }

  const shouldOpen =
    Boolean(failure.tripCircuitImmediately) ||
    snap.circuitState === "half_open" ||
    snap.failureCount >= FAILURE_THRESHOLD ||
    snap.consecutiveRateLimits >= FAILURE_THRESHOLD;

  if (shouldOpen) {
    const requestedDelay =
      typeof failure.retryAfterMs === "number" && Number.isFinite(failure.retryAfterMs) && failure.retryAfterMs > 0
        ? Math.min(MAX_RETRY_AFTER_MS, Math.max(1_000, Math.round(failure.retryAfterMs)))
        : failure.rateLimited
          ? RATE_LIMIT_CIRCUIT_OPEN_MS
          : CIRCUIT_OPEN_MS;
    snap.circuitState = "open";
    snap.openUntil = now + requestedDelay;
  }

  void persistCircuitSnapshot(ownerId, snap);
  return { ...snap, availableModels: [...snap.availableModels] };
}

export async function loadProviderCircuitSnapshotsForOwner(
  ownerId: string | undefined,
): Promise<Map<KeyVaultProvider, CircuitSnapshot>> {
  const ownerScope = toOwnerScope(ownerId);
  try {
    const rows = await db
      .select()
      .from(providerHealthStatesTable)
      .where(eq(providerHealthStatesTable.ownerScope, ownerScope));
    const out = new Map<KeyVaultProvider, CircuitSnapshot>();
    for (const row of rows) {
      const mem = circuitMap.get(circuitKey(ownerScope, row.provider));
      const snap: CircuitSnapshot = mem ?? {
        ownerScope,
        provider: row.provider,
        circuitState: row.circuitState,
        failureCount: row.failureCount,
        consecutiveRateLimits: row.consecutiveRateLimits,
        lastErrorCode: row.lastErrorCode ?? null,
        lastErrorMessage: row.lastErrorMessage ?? null,
        lastCheckedAt: row.lastCheckedAt ? new Date(row.lastCheckedAt).getTime() : null,
        lastSuccessAt: row.lastSuccessAt ? new Date(row.lastSuccessAt).getTime() : null,
        openUntil: row.openUntil ? new Date(row.openUntil).getTime() : null,
        availableModels: Array.isArray(row.availableModels) ? row.availableModels : [],
      };
      if (snap.circuitState === "open" && snap.openUntil && snap.openUntil <= Date.now()) {
        snap.circuitState = "half_open";
        snap.openUntil = null;
      }
      circuitMap.set(circuitKey(ownerScope, row.provider), snap);
      out.set(row.provider, { ...snap, availableModels: [...snap.availableModels] });
    }
    return out;
  } catch {
    return new Map();
  }
}

async function persistCircuitSnapshot(
  ownerId: string | undefined,
  snap: CircuitSnapshot,
): Promise<void> {
  try {
    const now = new Date();
    const rowValues = {
      id: randomUUID(),
      ownerScope: snap.ownerScope,
      ownerId: ownerId?.trim() ? ownerId.trim() : null,
      provider: snap.provider,
      circuitState: snap.circuitState,
      failureCount: snap.failureCount,
      consecutiveRateLimits: snap.consecutiveRateLimits,
      lastErrorCode: snap.lastErrorCode,
      lastErrorMessage: snap.lastErrorMessage,
      lastCheckedAt: snap.lastCheckedAt ? new Date(snap.lastCheckedAt) : null,
      lastSuccessAt: snap.lastSuccessAt ? new Date(snap.lastSuccessAt) : null,
      openUntil: snap.openUntil ? new Date(snap.openUntil) : null,
      availableModels: snap.availableModels,
      updatedAt: now,
    };

    const existing = await db
      .select({ id: providerHealthStatesTable.id })
      .from(providerHealthStatesTable)
      .where(
        and(
          eq(providerHealthStatesTable.ownerScope, snap.ownerScope),
          eq(providerHealthStatesTable.provider, snap.provider),
        ),
      )
      .limit(1);

    if (existing[0]) {
      await db
        .update(providerHealthStatesTable)
        .set({
          circuitState: rowValues.circuitState,
          failureCount: rowValues.failureCount,
          consecutiveRateLimits: rowValues.consecutiveRateLimits,
          lastErrorCode: rowValues.lastErrorCode,
          lastErrorMessage: rowValues.lastErrorMessage,
          lastCheckedAt: rowValues.lastCheckedAt,
          lastSuccessAt: rowValues.lastSuccessAt,
          openUntil: rowValues.openUntil,
          availableModels: rowValues.availableModels,
          updatedAt: rowValues.updatedAt,
        })
        .where(eq(providerHealthStatesTable.id, existing[0].id));
    } else {
      await db
        .insert(providerHealthStatesTable)
        .values(rowValues)
        .onConflictDoUpdate({
          target: [providerHealthStatesTable.ownerScope, providerHealthStatesTable.provider],
          set: {
            circuitState: rowValues.circuitState,
            failureCount: rowValues.failureCount,
            consecutiveRateLimits: rowValues.consecutiveRateLimits,
            lastErrorCode: rowValues.lastErrorCode,
            lastErrorMessage: rowValues.lastErrorMessage,
            lastCheckedAt: rowValues.lastCheckedAt,
            lastSuccessAt: rowValues.lastSuccessAt,
            openUntil: rowValues.openUntil,
            availableModels: rowValues.availableModels,
            updatedAt: rowValues.updatedAt,
          },
        });
    }
  } catch {
    // Non-fatal in-memory circuit remains authoritative if persistence is unavailable
  }
}

export function computeJitteredBackoffMs(
  attempt: number,
  retryAfterMs?: number,
  baseMs = 400,
  maxMs = 8_000,
): number {
  if (typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    return Math.min(maxMs, Math.max(100, Math.round(retryAfterMs)));
  }
  const exp = Math.min(maxMs, baseMs * Math.pow(2, Math.max(0, attempt)));
  const jitter = Math.floor(Math.random() * Math.min(250, exp * 0.25));
  return Math.min(maxMs, exp + jitter);
}

export async function sleepWithAbort(
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  if (ms <= 0) return;
  if (signal?.aborted) {
    throw new DOMException("Request cancelled.", "AbortError");
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      cleanup();
      reject(new DOMException("Request cancelled.", "AbortError"));
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function recordModelSuccess(
  ownerId: string | undefined,
  provider: KeyVaultProvider,
  modelId: string,
  metrics?: { latencyMs?: number; ttftMs?: number },
): ModelHealthSnapshot {
  const ownerScope = toOwnerScope(ownerId);
  const snap = getOrCreateModelHealth(ownerScope, provider, modelId);
  const now = Date.now();
  snap.successCount += 1;
  snap.failureCount = 0;
  snap.status = "available";
  snap.lastErrorCode = null;
  snap.lastErrorMessage = null;
  snap.lastCheckedAt = now;
  snap.lastSuccessAt = now;
  snap.cooldownUntil = null;
  if (typeof metrics?.latencyMs === "number" && Number.isFinite(metrics.latencyMs)) {
    const cleanLatency = Math.max(0, Math.round(metrics.latencyMs));
    snap.lastLatencyMs = cleanLatency;
    snap.averageLatencyMs =
      snap.averageLatencyMs == null
        ? cleanLatency
        : Math.round(snap.averageLatencyMs * 0.7 + cleanLatency * 0.3);
  }
  if (typeof metrics?.ttftMs === "number" && Number.isFinite(metrics.ttftMs)) {
    snap.lastTtftMs = Math.max(0, Math.round(metrics.ttftMs));
  }
  return { ...snap };
}

export function recordModelFailure(
  ownerId: string | undefined,
  provider: KeyVaultProvider,
  modelId: string,
  failure: {
    code: string;
    message: string;
    rateLimited?: boolean;
    retryAfterMs?: number;
    unavailable?: boolean;
  },
): ModelHealthSnapshot {
  const ownerScope = toOwnerScope(ownerId);
  const snap = getOrCreateModelHealth(ownerScope, provider, modelId);
  const now = Date.now();
  snap.failureCount += 1;
  snap.lastCheckedAt = now;
  snap.lastErrorCode = failure.code;
  snap.lastErrorMessage = redactSecrets(failure.message).slice(0, 300);

  if (failure.unavailable) {
    snap.status = "unavailable";
    snap.cooldownUntil = now + 60_000;
  } else if (failure.rateLimited) {
    snap.status = "cooldown";
    const delay =
      typeof failure.retryAfterMs === "number" && Number.isFinite(failure.retryAfterMs) && failure.retryAfterMs > 0
        ? Math.min(MAX_RETRY_AFTER_MS, Math.max(2_000, Math.round(failure.retryAfterMs)))
        : RATE_LIMIT_CIRCUIT_OPEN_MS;
    snap.cooldownUntil = now + delay;
  } else if (snap.failureCount >= FAILURE_THRESHOLD) {
    snap.status = "outage";
    snap.cooldownUntil = now + CIRCUIT_OPEN_MS;
  } else {
    snap.status = "degraded";
  }

  return { ...snap };
}

export function recordModelToolFailure(
  ownerId: string | undefined,
  provider: KeyVaultProvider,
  modelId: string,
  reason: string,
): ModelHealthSnapshot {
  const ownerScope = toOwnerScope(ownerId);
  const snap = getOrCreateModelHealth(ownerScope, provider, modelId);
  snap.toolCallFailureCount += 1;
  snap.lastCheckedAt = Date.now();
  snap.lastErrorCode = "tool_call_invalid";
  snap.lastErrorMessage = redactSecrets(reason).slice(0, 300);
  if (snap.status === "available" && snap.toolCallFailureCount >= 3) {
    snap.status = "degraded";
  }
  return { ...snap };
}

export function getModelHealthSnapshot(
  ownerId: string | undefined,
  provider: KeyVaultProvider,
  modelId: string,
): ModelHealthSnapshot {
  const ownerScope = toOwnerScope(ownerId);
  const snap = getOrCreateModelHealth(ownerScope, provider, modelId);
  const now = Date.now();
  if (
    (snap.status === "cooldown" || snap.status === "outage") &&
    snap.cooldownUntil &&
    snap.cooldownUntil <= now
  ) {
    snap.status = "degraded";
    snap.cooldownUntil = null;
  }
  return { ...snap };
}

export function canAttemptModel(
  ownerId: string | undefined,
  provider: KeyVaultProvider,
  modelId: string,
): { allowed: boolean; status: ModelHealthStatus; cooldownUntil?: number; reason?: string } {
  const snap = getModelHealthSnapshot(ownerId, provider, modelId);
  const now = Date.now();
  if (snap.status === "unavailable") {
    return {
      allowed: false,
      status: snap.status,
      cooldownUntil: snap.cooldownUntil ?? undefined,
      reason: snap.lastErrorMessage ?? `Model ${modelId} is unavailable on ${provider}.`,
    };
  }
  if ((snap.status === "cooldown" || snap.status === "outage") && snap.cooldownUntil && snap.cooldownUntil > now) {
    return {
      allowed: false,
      status: snap.status,
      cooldownUntil: snap.cooldownUntil,
      reason: snap.lastErrorMessage ?? `Model ${modelId} is cooling down until ${new Date(snap.cooldownUntil).toISOString()}.`,
    };
  }
  return { allowed: true, status: snap.status };
}

export function listModelHealthSnapshots(
  ownerId?: string,
): ModelHealthSnapshot[] {
  const ownerScope = ownerId ? toOwnerScope(ownerId) : undefined;
  const now = Date.now();
  const out: ModelHealthSnapshot[] = [];
  for (const snap of modelHealthMap.values()) {
    if (ownerScope && snap.ownerScope !== ownerScope && snap.ownerScope !== "platform") {
      continue;
    }
    if (
      (snap.status === "cooldown" || snap.status === "outage") &&
      snap.cooldownUntil &&
      snap.cooldownUntil <= now
    ) {
      snap.status = "degraded";
      snap.cooldownUntil = null;
    }
    out.push({ ...snap });
  }
  return out;
}

