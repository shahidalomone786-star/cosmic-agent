import { KEY_VAULT_PROVIDERS, type KeyVaultProvider } from "../keys/key-vault-crypto";
import { acquireKeyLease, resolveKeySource } from "../keys/user-key-pool";
import { redactSecrets } from "../lib/redact-secrets";
import type { AiModel, AiModelAvailability } from "./ai-provider";
import { getProviderMetrics } from "./provider-metrics";
import { parseProviderPrefixedModelId } from "./provider-manager";
import {
  ALL_MODELS,
  getApprovedModel,
  getCandidateModelAudit,
  getModelCatalogStats,
  PROVIDER_ENDPOINTS,
  VERIFICATION_TIMESTAMP,
} from "./model-registry";
import {
  canAttemptModel,
  canAttemptProvider,
  getProviderCircuitSnapshot,
  listModelHealthSnapshots,
  recordModelFailure,
  recordModelSuccess,
  recordProviderFailure,
  recordProviderSuccess,
  type ModelHealthSnapshot,
} from "./provider-resilience";

export interface ProviderAvailabilitySummary {
  provider: KeyVaultProvider;
  endpoint: string;
  configuredKeyCount: number;
  usableKeyCount: number;
  credentialSource: "user_vault" | "platform_env" | "none";
  circuitState: "closed" | "open" | "half_open";
  status: "ready" | "limited" | "cooldown" | "requires_key" | "unavailable";
  lastCheckedAt: string | null;
  lastErrorMessage: string | null;
  verifiedModelCount: number;
}

export interface CatalogHealthSummary {
  checkedAt: string;
  verificationTimestamp: string;
  catalogStats: ReturnType<typeof getModelCatalogStats>;
  candidateAudit: ReturnType<typeof getCandidateModelAudit>;
  providers: ProviderAvailabilitySummary[];
  modelHealth: ModelHealthSnapshot[];
  metrics: ReturnType<typeof getProviderMetrics>["models"];
}

export interface ModelProbeResult {
  ok: boolean;
  checkedAt: string;
  verificationStatus: "REAL" | "NOT_VERIFIED";
  probedScope: "single_model" | "all_configured_providers";
  modelId?: string;
  provider?: KeyVaultProvider;
  availability: AiModelAvailability;
  latencyMs: number;
  detail: string;
  providers?: Array<{
    provider: KeyVaultProvider;
    ok: boolean;
    status: "ready" | "requires_key" | "rate_limited" | "unavailable";
    latencyMs: number;
    detail: string;
  }>;
}

const KEY_VAULT_SET = new Set<string>(KEY_VAULT_PROVIDERS);

function isKeyVaultProvider(value: string): value is KeyVaultProvider {
  return KEY_VAULT_SET.has(value);
}

export async function getProviderAvailabilitySummaries(
  userId?: string,
): Promise<ProviderAvailabilitySummary[]> {
  const normalizedUserId = userId?.trim() || undefined;
  const countsByProvider: Record<string, number> = {};
  for (const model of ALL_MODELS) {
    if (!model.enabled || model.provider === "antigravity") continue;
    countsByProvider[model.provider] = (countsByProvider[model.provider] ?? 0) + 1;
  }

  return Promise.all(
    KEY_VAULT_PROVIDERS.map(async (provider) => {
      const circuit = getProviderCircuitSnapshot(normalizedUserId, provider);
      try {
        const keySource = await resolveKeySource(normalizedUserId, provider);
        const status = keySource.getStatus();
        const attempt = canAttemptProvider(normalizedUserId, provider);
        const credentialSource: "user_vault" | "platform_env" | "none" =
          status.configured > 0
            ? keySource.isUserKeyPool
              ? "user_vault"
              : "platform_env"
            : "none";

        let summaryStatus: ProviderAvailabilitySummary["status"] = "requires_key";
        if (status.configured === 0) {
          summaryStatus = "requires_key";
        } else if (!attempt.allowed || circuit.circuitState === "open") {
          summaryStatus = "cooldown";
        } else if (status.usableKeyCount > 0) {
          summaryStatus = "ready";
        } else {
          summaryStatus = "limited";
        }

        return {
          provider,
          endpoint: PROVIDER_ENDPOINTS[provider],
          configuredKeyCount: status.configured,
          usableKeyCount: status.usableKeyCount,
          credentialSource,
          circuitState: attempt.state,
          status: summaryStatus,
          lastCheckedAt: circuit.lastCheckedAt
            ? new Date(circuit.lastCheckedAt).toISOString()
            : null,
          lastErrorMessage: circuit.lastErrorMessage,
          verifiedModelCount: countsByProvider[provider] ?? 0,
        };
      } catch {
        return {
          provider,
          endpoint: PROVIDER_ENDPOINTS[provider],
          configuredKeyCount: 0,
          usableKeyCount: 0,
          credentialSource: "none",
          circuitState: circuit.circuitState,
          status: "requires_key",
          lastCheckedAt: circuit.lastCheckedAt
            ? new Date(circuit.lastCheckedAt).toISOString()
            : null,
          lastErrorMessage: circuit.lastErrorMessage,
          verifiedModelCount: countsByProvider[provider] ?? 0,
        };
      }
    }),
  );
}

export async function enrichModelsWithAvailability(
  models: AiModel[],
  userId?: string,
): Promise<AiModel[]> {
  const normalizedUserId = userId?.trim() || undefined;
  const providerSummaries = await getProviderAvailabilitySummaries(normalizedUserId);
  const summaryByProvider = new Map<string, ProviderAvailabilitySummary>(
    providerSummaries.map((item) => [item.provider, item]),
  );
  const recordedHealth = listModelHealthSnapshots(normalizedUserId);
  const healthByKey = new Map<string, ModelHealthSnapshot>();
  for (const snap of recordedHealth) {
    healthByKey.set(`${snap.provider}:${snap.modelId}`, snap);
  }

  return models.map((model) => {
    if (!model.enabled) {
      return { ...model, availability: "unavailable" as AiModelAvailability };
    }
    if (model.provider === "antigravity") {
      const geminiSummary = summaryByProvider.get("gemini");
      const availability: AiModelAvailability =
        geminiSummary?.status === "requires_key"
          ? "requires_key"
          : geminiSummary?.status === "cooldown"
            ? "rate_limited"
            : "configured";
      return { ...model, availability };
    }

    if (!isKeyVaultProvider(model.provider)) {
      return {
        ...model,
        availability: model.availability ?? "configured",
      };
    }

    const pSummary = summaryByProvider.get(model.provider);
    const apiId = model.apiModelId ?? parseProviderPrefixedModelId(model.id)?.rawModelId ?? model.id;
    const mHealth =
      healthByKey.get(`${model.provider}:${model.id}`) ??
      healthByKey.get(`${model.provider}:${apiId}`);
    const attempt = canAttemptModel(normalizedUserId, model.provider, apiId);

    let availability: AiModelAvailability = "configured";
    if (!pSummary || pSummary.configuredKeyCount === 0) {
      availability = "requires_key";
    } else if (mHealth?.status === "unavailable") {
      availability = "unavailable";
    } else if (
      pSummary.status === "cooldown" ||
      mHealth?.status === "cooldown" ||
      !attempt.allowed ||
      (pSummary.configuredKeyCount > 0 && pSummary.usableKeyCount === 0)
    ) {
      availability = "rate_limited";
    } else if (mHealth?.status === "degraded" || mHealth?.status === "outage") {
      availability = "degraded";
    } else if (mHealth?.status === "available") {
      availability = "verified_available";
    } else {
      availability = "configured";
    }

    return {
      ...model,
      availability,
      capabilitiesVerified: model.capabilitiesVerified ?? true,
      verifiedAt: model.verifiedAt ?? VERIFICATION_TIMESTAMP,
    };
  });
}

export async function getCatalogHealthSummary(
  userId?: string,
): Promise<CatalogHealthSummary> {
  const normalizedUserId = userId?.trim() || undefined;
  const providers = await getProviderAvailabilitySummaries(normalizedUserId);
  const modelHealth = listModelHealthSnapshots(normalizedUserId);
  const metrics = getProviderMetrics().models;
  return {
    checkedAt: new Date().toISOString(),
    verificationTimestamp: VERIFICATION_TIMESTAMP,
    catalogStats: getModelCatalogStats(),
    candidateAudit: getCandidateModelAudit(),
    providers,
    modelHealth,
    metrics,
  };
}

function buildProbeRequest(
  provider: KeyVaultProvider,
  apiModelId: string,
  secret: string,
): { url: string; init: RequestInit } {
  if (provider === "gemini") {
    return {
      url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(apiModelId)}:generateContent`,
      init: {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": secret,
        },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: "ok" }] }],
          generationConfig: { maxOutputTokens: 1, temperature: 0 },
        }),
      },
    };
  }
  if (provider === "anthropic") {
    return {
      url: PROVIDER_ENDPOINTS.anthropic,
      init: {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": secret,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: apiModelId,
          max_tokens: 1,
          messages: [{ role: "user", content: "ok" }],
        }),
      },
    };
  }
  return {
    url: PROVIDER_ENDPOINTS[provider],
    init: {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify({
        model: apiModelId,
        max_tokens: 1,
        messages: [{ role: "user", content: "ok" }],
      }),
    },
  };
}

function buildProviderCatalogListRequest(
  provider: KeyVaultProvider,
  secret: string,
): { url: string; headers: Record<string, string> } {
  if (provider === "gemini") {
    return {
      url: "https://generativelanguage.googleapis.com/v1beta/models?pageSize=5",
      headers: { "x-goog-api-key": secret },
    };
  }
  if (provider === "anthropic") {
    return {
      url: "https://api.anthropic.com/v1/models?limit=5",
      headers: {
        "x-api-key": secret,
        "anthropic-version": "2023-06-01",
      },
    };
  }
  const baseMap = {
    groq: "https://api.groq.com/openai/v1/models",
    nvidia: "https://integrate.api.nvidia.com/v1/models",
    openai: "https://api.openai.com/v1/models",
  } as const;
  return {
    url: baseMap[provider],
    headers: { Authorization: `Bearer ${secret}` },
  };
}

export async function probeModelAvailability(input: {
  ownerId?: string;
  modelId?: string;
  livePing?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<ModelProbeResult> {
  const checkedAt = new Date().toISOString();
  const fetchFn = input.fetchImpl ?? fetch;
  const ownerId = input.ownerId?.trim() || undefined;

  if (input.modelId?.trim()) {
    const requestedId = input.modelId.trim();
    const prefixed = parseProviderPrefixedModelId(requestedId);
    const approved = getApprovedModel(prefixed ? prefixed.rawModelId : requestedId);
    const resolvedProvider: KeyVaultProvider | null =
      prefixed && isKeyVaultProvider(prefixed.provider)
        ? prefixed.provider
        : approved && isKeyVaultProvider(approved.provider)
          ? approved.provider
          : null;

    if (!resolvedProvider) {
      return {
        ok: false,
        checkedAt,
        verificationStatus: "NOT_VERIFIED",
        probedScope: "single_model",
        modelId: requestedId,
        availability: "unavailable",
        latencyMs: 0,
        detail: `Model '${requestedId}' is not mapped to a probeable provider.`,
      };
    }

    const apiModelId =
      approved && (!prefixed || approved.provider === prefixed.provider)
        ? approved.apiModelId ?? approved.id
        : prefixed?.rawModelId ?? requestedId;

    const keySource = await resolveKeySource(ownerId, resolvedProvider).catch(() => null);
    const status = keySource?.getStatus();
    if (!keySource || !status || status.configured === 0) {
      return {
        ok: false,
        checkedAt,
        verificationStatus: "NOT_VERIFIED",
        probedScope: "single_model",
        modelId: requestedId,
        provider: resolvedProvider,
        availability: "requires_key",
        latencyMs: 0,
        detail: `No ${resolvedProvider} API key configured in your Key Vault or environment.`,
      };
    }

    const lease = await acquireKeyLease(keySource, apiModelId);
    if (!lease) {
      return {
        ok: false,
        checkedAt,
        verificationStatus: "NOT_VERIFIED",
        probedScope: "single_model",
        modelId: requestedId,
        provider: resolvedProvider,
        availability: "rate_limited",
        latencyMs: 0,
        detail: `All configured ${resolvedProvider} API keys are currently cooling down.`,
      };
    }

    if (input.livePing === false) {
      return {
        ok: true,
        checkedAt,
        verificationStatus: "NOT_VERIFIED",
        probedScope: "single_model",
        modelId: requestedId,
        provider: resolvedProvider,
        availability: "configured",
        latencyMs: 0,
        detail: `Credentials configured for ${resolvedProvider}; live HTTP probe skipped by request.`,
      };
    }

    const startedAt = Date.now();
    try {
      const req = buildProbeRequest(resolvedProvider, apiModelId, lease.secret);
      const response = await fetchFn(req.url, {
        ...req.init,
        signal: AbortSignal.timeout(12_000),
      });
      const latencyMs = Math.max(0, Date.now() - startedAt);
      if (response.ok) {
        keySource.markSuccess(lease.id, { category: "OK", httpStatus: response.status, durationMs: latencyMs }, apiModelId);
        recordProviderSuccess(ownerId, resolvedProvider);
        recordModelSuccess(ownerId, resolvedProvider, apiModelId, { latencyMs });
        return {
          ok: true,
          checkedAt,
          verificationStatus: "REAL",
          probedScope: "single_model",
          modelId: requestedId,
          provider: resolvedProvider,
          availability: "verified_available",
          latencyMs,
          detail: `Live probe succeeded against ${resolvedProvider} (${response.status}) in ${latencyMs}ms.`,
        };
      }

      const body = redactSecrets(await response.text().catch(() => "")).slice(0, 180);
      const isRate = response.status === 429;
      const isAuthOrMissing = response.status === 401 || response.status === 403 || response.status === 404;
      if (isRate) {
        keySource.markRateLimited(lease.id, { category: "RATE_LIMITED_429", httpStatus: 429, durationMs: latencyMs }, apiModelId);
      } else {
        keySource.markFailure(lease.id, response.status === 401 || response.status === 403, {
          category: response.status >= 500 ? "UPSTREAM_5XX" : "CLIENT_HTTP_ERROR",
          httpStatus: response.status,
          durationMs: latencyMs,
        });
      }
      recordModelFailure(ownerId, resolvedProvider, apiModelId, {
        code: `http_${response.status}`,
        message: body || `HTTP ${response.status}`,
        rateLimited: isRate,
        unavailable: response.status === 404,
      });
      if (response.status === 401 || response.status === 403 || response.status >= 500) {
        recordProviderFailure(ownerId, resolvedProvider, {
          code: `http_${response.status}`,
          message: body || `HTTP ${response.status}`,
          rateLimited: isRate,
        });
      }
      return {
        ok: false,
        checkedAt,
        verificationStatus: "REAL",
        probedScope: "single_model",
        modelId: requestedId,
        provider: resolvedProvider,
        availability: isRate ? "rate_limited" : isAuthOrMissing ? "unavailable" : "degraded",
        latencyMs,
        detail: `Live probe failed (${response.status}): ${body || "upstream error"}`,
      };
    } catch (error) {
      const latencyMs = Math.max(0, Date.now() - startedAt);
      const msg = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 180);
      recordModelFailure(ownerId, resolvedProvider, apiModelId, {
        code: "network_error",
        message: msg,
      });
      return {
        ok: false,
        checkedAt,
        verificationStatus: "REAL",
        probedScope: "single_model",
        modelId: requestedId,
        provider: resolvedProvider,
        availability: "unavailable",
        latencyMs,
        detail: `Live probe request error: ${msg}`,
      };
    }
  }

  // Bulk provider catalog probe across all configured KeyVault providers
  const providerResults: NonNullable<ModelProbeResult["providers"]> = [];
  const overallStart = Date.now();
  await Promise.all(
    KEY_VAULT_PROVIDERS.map(async (provider) => {
      const keySource = await resolveKeySource(ownerId, provider).catch(() => null);
      const status = keySource?.getStatus();
      if (!keySource || !status || status.configured === 0) {
        providerResults.push({
          provider,
          ok: false,
          status: "requires_key",
          latencyMs: 0,
          detail: "No API key configured.",
        });
        return;
      }
      const lease = await acquireKeyLease(keySource, provider);
      if (!lease) {
        providerResults.push({
          provider,
          ok: false,
          status: "rate_limited",
          latencyMs: 0,
          detail: "All keys cooling down.",
        });
        return;
      }
      const req = buildProviderCatalogListRequest(provider, lease.secret);
      const started = Date.now();
      try {
        const res = await fetchFn(req.url, {
          method: "GET",
          headers: req.headers,
          signal: AbortSignal.timeout(10_000),
        });
        const latencyMs = Math.max(0, Date.now() - started);
        if (res.ok) {
          keySource.markSuccess(lease.id, { category: "OK", httpStatus: res.status, durationMs: latencyMs });
          recordProviderSuccess(ownerId, provider);
          providerResults.push({
            provider,
            ok: true,
            status: "ready",
            latencyMs,
            detail: `Catalog reachable (${res.status}) in ${latencyMs}ms.`,
          });
        } else {
          const isRate = res.status === 429;
          if (isRate) {
            keySource.markRateLimited(lease.id, { category: "RATE_LIMITED_429", httpStatus: 429, durationMs: latencyMs });
          } else {
            keySource.markFailure(lease.id, res.status === 401 || res.status === 403, {
              category: res.status >= 500 ? "UPSTREAM_5XX" : "CLIENT_HTTP_ERROR",
              httpStatus: res.status,
              durationMs: latencyMs,
            });
          }
          providerResults.push({
            provider,
            ok: false,
            status: isRate ? "rate_limited" : "unavailable",
            latencyMs,
            detail: `HTTP ${res.status}`,
          });
        }
      } catch (err) {
        const latencyMs = Math.max(0, Date.now() - started);
        providerResults.push({
          provider,
          ok: false,
          status: "unavailable",
          latencyMs,
          detail: redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 120),
        });
      }
    }),
  );

  const anyReady = providerResults.some((r) => r.ok);
  const anyConfigured = providerResults.some((r) => r.status !== "requires_key");
  return {
    ok: anyReady,
    checkedAt,
    verificationStatus: anyConfigured ? "REAL" : "NOT_VERIFIED",
    probedScope: "all_configured_providers",
    availability: anyReady ? "verified_available" : anyConfigured ? "unavailable" : "requires_key",
    latencyMs: Math.max(0, Date.now() - overallStart),
    detail: anyReady
      ? `${providerResults.filter((r) => r.ok).length} provider(s) verified live.`
      : anyConfigured
        ? "Configured providers failed live catalog probe."
        : "No AI provider credentials configured.",
    providers: providerResults,
  };
}
