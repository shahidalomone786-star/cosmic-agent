export type GroqKeyHealth = "available" | "rate_limited" | "temporarily_failed" | "unavailable";

export type GroqKeyStatus = {
  id: string;
  status: GroqKeyHealth;
  cooldownUntil?: number;
  lastUsedAt?: number;
  rateLimitCount: number;
  lastFailureCategory?: string;
  lastHttpStatus?: number;
  lastDurationMs?: number;
};

type ManagedKey = GroqKeyStatus & {
  secret: string;
  failures: number;
  modelCooldowns: Map<string, number>;
};

export type KeySecretInput = string | { id: string; secret: string };
export type KeyAttemptMetadata = {
  category: string;
  httpStatus?: number;
  durationMs?: number;
};

export type GroqKeyLease = {
  id: string;
  secret: string;
  label?: string;
  baseUrl?: string | null;
  compatibilityMode?: "native" | "openai_compatible" | "anthropic_compatible";
};

const DEFAULT_COOLDOWN_MS = 30_000;
const DEFAULT_FAILURE_COOLDOWN_MS = 15_000;

export class GroqKeyManager {
  private readonly keys: ManagedKey[];
  private readonly configuredInputCount: number;
  private nextIndex = 0;

  constructor(
    secrets: KeySecretInput[] = GroqKeyManager.readConfiguredSecrets(),
    private readonly cooldownMs = DEFAULT_COOLDOWN_MS,
    private readonly providerPrefix = "groq",
  ) {
    const seen = new Set<string>();
    const normalized = secrets.map((input, index) => {
        const secret = typeof input === "string" ? input.trim() : input.secret.trim();
        return {
          id: typeof input === "string" ? `${providerPrefix}-key-${index + 1}` : input.id,
          secret,
        };
      });
    this.configuredInputCount = normalized.filter(({ secret }) => Boolean(secret)).length;
    this.keys = normalized
      .filter(({ secret }) => {
        if (!secret || seen.has(secret)) return false;
        seen.add(secret);
        return true;
      })
      .map(({ id, secret }) => ({
        id,
        secret,
        status: "available",
        rateLimitCount: 0,
        failures: 0,
        modelCooldowns: new Map<string, number>(),
      }));
  }

  static readConfiguredSecrets(): KeySecretInput[] {
    const numbered = Array.from({ length: 5 }, (_, index) => process.env[`GROQ_API_KEY_${index + 1}`]?.trim() ?? "");
    const grouped = (process.env.GROQ_API_KEYS ?? "")
      .split(",")
      .map((secret) => secret.trim())
      .filter(Boolean);
    return [...numbered, ...grouped].filter(Boolean);
  }

  acquire(modelId?: string): GroqKeyLease | undefined {
    const now = Date.now();
    for (let offset = 0; offset < this.keys.length; offset += 1) {
      const index = (this.nextIndex + offset) % this.keys.length;
      const key = this.keys[index];
      if (key.status === "unavailable") continue;
      if (key.cooldownUntil && key.cooldownUntil > now) continue;
      if (modelId) {
        const modelUntil = key.modelCooldowns.get(modelId);
        if (modelUntil && modelUntil > now) continue;
        if (modelUntil && modelUntil <= now) key.modelCooldowns.delete(modelId);
      }
      key.cooldownUntil = undefined;
      key.status = "available";
      key.lastUsedAt = now;
      this.nextIndex = (index + 1) % this.keys.length;
      return { id: key.id, secret: key.secret };
    }
    return undefined;
  }

  markSuccess(id: string, metadata?: KeyAttemptMetadata, modelId?: string, _tokens?: number): void {
    const key = this.find(id);
    if (!key) return;
    key.failures = 0;
    key.cooldownUntil = undefined;
    if (modelId) key.modelCooldowns.delete(modelId);
    key.status = "available";
    key.lastFailureCategory = undefined;
    key.lastHttpStatus = metadata?.httpStatus;
    key.lastDurationMs = metadata?.durationMs;
  }

  markRateLimited(
    id: string,
    metadata?: KeyAttemptMetadata,
    modelId?: string,
    retryDelayMs?: number,
  ): void {
    const key = this.find(id);
    if (!key) return;
    key.rateLimitCount += 1;
    key.lastFailureCategory = metadata?.category ?? "RATE_LIMITED_429";
    key.lastHttpStatus = metadata?.httpStatus;
    key.lastDurationMs = metadata?.durationMs;
    const duration = retryDelayMs && retryDelayMs > 0 ? retryDelayMs : this.cooldownMs;
    if (modelId) {
      // Scope 429 quota cooldown to this specific model so same-tier fallback models
      // can still attempt healthy keys immediately.
      key.modelCooldowns.set(modelId, Date.now() + duration);
      return;
    }
    key.cooldownUntil = Date.now() + duration;
    key.status = "rate_limited";
  }

  markFailure(
    id: string,
    permanent = false,
    metadata?: KeyAttemptMetadata,
    retryDelayMs?: number,
  ): void {
    const key = this.find(id);
    if (!key) return;
    key.failures += 1;
    key.lastFailureCategory = metadata?.category ?? "OTHER";
    key.lastHttpStatus = metadata?.httpStatus;
    key.lastDurationMs = metadata?.durationMs;
    if (permanent) {
      key.status = "unavailable";
      key.cooldownUntil = undefined;
      return;
    }
    key.cooldownUntil = Date.now() + (retryDelayMs && retryDelayMs > 0 ? retryDelayMs : DEFAULT_FAILURE_COOLDOWN_MS);
    key.status = "temporarily_failed";
  }

  recordAttempt(id: string, metadata: KeyAttemptMetadata): void {
    const key = this.find(id);
    if (!key) return;
    key.lastFailureCategory = metadata.category;
    key.lastHttpStatus = metadata.httpStatus;
    key.lastDurationMs = metadata.durationMs;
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
    for (const key of this.keys) {
      if ((key.status === "rate_limited" || key.status === "temporarily_failed") &&
          (!key.cooldownUntil || key.cooldownUntil <= now)) {
        key.status = "available";
        key.cooldownUntil = undefined;
      }
    }
    const available = this.keys.filter((key) => key.status === "available" && (!key.cooldownUntil || key.cooldownUntil <= now)).length;
    return {
      configured: this.keys.length,
      available,
      configuredKeyCount: this.configuredInputCount,
      loadedKeyCount: this.keys.length,
      usableKeyCount: available,
      keys: this.keys.map(({ id, status, cooldownUntil, lastUsedAt, rateLimitCount, lastFailureCategory, lastHttpStatus, lastDurationMs }) => ({
        id,
        status,
        cooldownUntil,
        lastUsedAt,
        rateLimitCount,
        lastFailureCategory,
        lastHttpStatus,
        lastDurationMs,
      })),
    };
  }

  private find(id: string): ManagedKey | undefined {
    return this.keys.find((key) => key.id === id);
  }
}

export const groqKeyManager = new GroqKeyManager();

export function getPlatformGroqKeyManager(): GroqKeyManager {
  if (groqKeyManager.getStatus().configured > 0) {
    return groqKeyManager;
  }
  const dynamicSecrets = GroqKeyManager.readConfiguredSecrets();
  return dynamicSecrets.length > 0 ? new GroqKeyManager(dynamicSecrets) : groqKeyManager;
}