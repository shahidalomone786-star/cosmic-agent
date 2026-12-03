import type { ProviderAvailableModelMetadata } from "@workspace/db";
import {
  normalizeProviderCompatibilityMode,
  PROVIDER_DEFAULT_BASE_URLS,
  validateProviderBaseUrl,
  type KeyVaultProvider,
  type ProviderCompatibilityMode,
} from "./key-vault-crypto";
import {
  describeModelForDiscovery,
  getCuratedModelsForProvider,
} from "../ai/model-registry";
import { redactSecrets } from "../lib/redact-secrets";

export const FIXED_PROVIDER_VALIDATION_URLS: Record<KeyVaultProvider, string> = {
  gemini: "https://generativelanguage.googleapis.com/v1beta/models",
  groq: "https://api.groq.com/openai/v1/models",
  nvidia: "https://integrate.api.nvidia.com/v1/models",
  openai: "https://api.openai.com/v1/models",
  anthropic: "https://api.anthropic.com/v1/models",
};

export const KEY_VALIDATION_TIMEOUT_MS = 8_000;
export const KEY_VALIDATION_CONCURRENCY = 4;
const ANTHROPIC_API_VERSION = "2023-06-01";

export type LiveKeyValidationStatus =
  | "healthy"
  | "invalid"
  | "valid-but-rate-limited"
  | "network-error";

export interface LiveKeyValidationResult {
  status: LiveKeyValidationStatus;
  httpStatus?: number;
  retryAfterMs?: number;
  reason?: string;
  baseUrl?: string;
  compatibilityMode?: ProviderCompatibilityMode;
  availableModels?: ProviderAvailableModelMetadata[];
}

/**
 * Parses Retry-After HTTP header or Gemini JSON retryDelay (e.g. "12s", "500ms")
 * into milliseconds.
 */
export function parseRetryDelayMs(
  headers?: { get(name: string): string | null } | Record<string, string | undefined>,
  bodyText?: string,
): number | undefined {
  let retryAfterHeader: string | null | undefined;
  if (headers) {
    if (typeof (headers as { get?: unknown }).get === "function") {
      retryAfterHeader = (headers as { get(name: string): string | null }).get("retry-after");
    } else {
      const record = headers as Record<string, string | undefined>;
      retryAfterHeader = record["retry-after"] ?? record["Retry-After"];
    }
  }
  if (retryAfterHeader) {
    const trimmed = retryAfterHeader.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const seconds = Number(trimmed);
      if (Number.isFinite(seconds) && seconds > 0) {
        return Math.round(seconds * 1000);
      }
    }
    const parsedDate = Date.parse(trimmed);
    if (Number.isFinite(parsedDate)) {
      const delta = parsedDate - Date.now();
      if (delta > 0) return Math.round(delta);
    }
  }

  if (bodyText) {
    const jsonDelayMatch = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)(ms|s)"/i.exec(bodyText);
    if (jsonDelayMatch) {
      const num = Number(jsonDelayMatch[1]);
      const unit = jsonDelayMatch[2].toLowerCase();
      if (Number.isFinite(num) && num > 0) {
        return Math.round(unit === "ms" ? num : num * 1000);
      }
    }
    const textDelayMatch = /retry in (\d+(?:\.\d+)?)\s*(ms|s)\b/i.exec(bodyText);
    if (textDelayMatch) {
      const num = Number(textDelayMatch[1]);
      const unit = textDelayMatch[2].toLowerCase();
      if (Number.isFinite(num) && num > 0) {
        return Math.round(unit === "ms" ? num : num * 1000);
      }
    }
  }
  return undefined;
}

function buildModelsValidationEndpoint(
  provider: KeyVaultProvider,
  baseUrl: string | null,
  compatibilityMode: ProviderCompatibilityMode,
): { url: string; effectiveBaseUrl: string; protocol: "gemini" | "openai" | "anthropic" } {
  if (!baseUrl) {
    const effectiveBaseUrl = PROVIDER_DEFAULT_BASE_URLS[provider];
    return {
      url: FIXED_PROVIDER_VALIDATION_URLS[provider],
      effectiveBaseUrl,
      protocol:
        provider === "gemini"
          ? "gemini"
          : provider === "anthropic"
            ? "anthropic"
            : "openai",
    };
  }

  const trimmed = baseUrl.replace(/\/+$/, "");
  if (provider === "anthropic" || compatibilityMode === "anthropic_compatible") {
    const url = trimmed.endsWith("/v1")
      ? `${trimmed}/models`
      : trimmed.endsWith("/v1/models")
        ? trimmed
        : `${trimmed}/v1/models`;
    return {
      url,
      effectiveBaseUrl: trimmed,
      protocol: "anthropic",
    };
  }

  if (provider === "gemini") {
    return {
      url: `${trimmed}/v1beta/models`,
      effectiveBaseUrl: trimmed,
      protocol: "gemini",
    };
  }

  const url = trimmed.endsWith("/models") ? trimmed : `${trimmed}/models`;
  return {
    url,
    effectiveBaseUrl: trimmed,
    protocol: "openai",
  };
}

function parseDiscoveredModels(
  provider: KeyVaultProvider,
  bodyText: string,
): ProviderAvailableModelMetadata[] {
  if (!bodyText.trim()) {
    return getCuratedModelsForProvider(provider);
  }
  try {
    const parsed = JSON.parse(bodyText) as {
      data?: Array<{
        id?: unknown;
        display_name?: unknown;
        name?: unknown;
        context_window?: unknown;
        context_length?: unknown;
      }>;
      models?: Array<{
        name?: unknown;
        displayName?: unknown;
        inputTokenLimit?: unknown;
      }>;
    };

    const discovered = new Map<string, ProviderAvailableModelMetadata>();
    if (Array.isArray(parsed.data)) {
      for (const item of parsed.data.slice(0, 100)) {
        const rawId = typeof item?.id === "string" ? item.id.trim() : "";
        if (!rawId) continue;
        const label =
          typeof item.display_name === "string"
            ? item.display_name
            : typeof item.name === "string"
              ? item.name
              : undefined;
        const ctx =
          typeof item.context_window === "number"
            ? item.context_window
            : typeof item.context_length === "number"
              ? item.context_length
              : undefined;
        const meta = describeModelForDiscovery(provider, rawId, label, ctx);
        discovered.set(meta.id, meta);
      }
    } else if (Array.isArray(parsed.models)) {
      for (const item of parsed.models.slice(0, 100)) {
        const rawId = typeof item?.name === "string" ? item.name.trim() : "";
        if (!rawId) continue;
        const label = typeof item.displayName === "string" ? item.displayName : undefined;
        const ctx = typeof item.inputTokenLimit === "number" ? item.inputTokenLimit : undefined;
        const meta = describeModelForDiscovery(provider, rawId, label, ctx);
        discovered.set(meta.id, meta);
      }
    }

    if (discovered.size > 0) {
      return Array.from(discovered.values());
    }
  } catch {
    // Fall back to curated metadata if response wasn't parseable JSON
  }
  return getCuratedModelsForProvider(provider);
}

export async function validateProviderKeyLive(
  provider: KeyVaultProvider,
  rawKey: string,
  options?: {
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    baseUrl?: string | null;
    compatibilityMode?: ProviderCompatibilityMode;
    allowInsecureBaseUrlForTest?: boolean;
  },
): Promise<LiveKeyValidationResult> {
  if (!FIXED_PROVIDER_VALIDATION_URLS[provider]) {
    return { status: "invalid", reason: "Unsupported provider." };
  }

  const baseUrlCheck = validateProviderBaseUrl(options?.baseUrl, {
    allowInsecureForTest: options?.allowInsecureBaseUrlForTest,
  });
  if (!baseUrlCheck.ok) {
    return {
      status: "invalid",
      reason: baseUrlCheck.reason,
    };
  }

  const compatibilityMode = normalizeProviderCompatibilityMode(
    provider,
    options?.compatibilityMode,
  );
  const endpoint = buildModelsValidationEndpoint(
    provider,
    baseUrlCheck.baseUrl,
    compatibilityMode,
  );

  const parsed = new URL(endpoint.url);
  if (
    parsed.protocol !== "https:" &&
    !(options?.allowInsecureBaseUrlForTest && parsed.protocol === "http:")
  ) {
    return { status: "network-error", reason: "TLS endpoint required." };
  }

  const cleanKey = rawKey.trim();
  const headers: Record<string, string> =
    endpoint.protocol === "gemini"
      ? { "x-goog-api-key": cleanKey }
      : endpoint.protocol === "anthropic"
        ? {
            "x-api-key": cleanKey,
            "anthropic-version": ANTHROPIC_API_VERSION,
          }
        : { Authorization: `Bearer ${cleanKey}` };

  const timeoutMs = options?.timeoutMs ?? KEY_VALIDATION_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const fetchFn = options?.fetchImpl ?? globalThis.fetch;

  try {
    const response = await fetchFn(endpoint.url, {
      method: "GET",
      headers,
      redirect: "error",
      signal: controller.signal,
    });
    const bodyText = await response.text().catch(() => "");

    if (response.status >= 200 && response.status < 300) {
      return {
        status: "healthy",
        httpStatus: response.status,
        baseUrl: endpoint.effectiveBaseUrl,
        compatibilityMode,
        availableModels: parseDiscoveredModels(provider, bodyText),
      };
    }
    if (response.status === 429) {
      return {
        status: "valid-but-rate-limited",
        httpStatus: 429,
        retryAfterMs: parseRetryDelayMs(response.headers, bodyText),
        reason: "Provider rate limit (HTTP 429).",
        baseUrl: endpoint.effectiveBaseUrl,
        compatibilityMode,
        availableModels: getCuratedModelsForProvider(provider),
      };
    }
    if (
      response.status === 401 ||
      response.status === 403 ||
      /API_KEY_INVALID|INVALID_API_KEY|invalid_api_key|authentication_error/i.test(bodyText)
    ) {
      return {
        status: "invalid",
        httpStatus: response.status,
        reason: `Provider rejected key (HTTP ${response.status}).`,
        baseUrl: endpoint.effectiveBaseUrl,
        compatibilityMode,
      };
    }
    if (response.status >= 400 && response.status < 500) {
      return {
        status: "invalid",
        httpStatus: response.status,
        reason: `Provider rejected key (HTTP ${response.status}).`,
        baseUrl: endpoint.effectiveBaseUrl,
        compatibilityMode,
      };
    }
    return {
      status: "network-error",
      httpStatus: response.status,
      reason: `Provider returned upstream error (HTTP ${response.status}).`,
      baseUrl: endpoint.effectiveBaseUrl,
      compatibilityMode,
    };
  } catch (error) {
    const msg = error instanceof Error ? redactSecrets(error.message, [rawKey]) : "Network error";
    const timedOut =
      error instanceof Error &&
      (error.name === "AbortError" || /abort|timeout/i.test(error.message));
    return {
      status: "network-error",
      reason: timedOut ? `Validation timed out after ${timeoutMs}ms.` : msg,
      baseUrl: endpoint.effectiveBaseUrl,
      compatibilityMode,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Bounded async concurrency runner (default 4 concurrent validations).
 */
export async function runWithConcurrencyLimit<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const cap = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array<R>(items.length);
  let cursor = 0;

  async function runWorker(): Promise<void> {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx]!, idx);
    }
  }

  await Promise.all(Array.from({ length: cap }, () => runWorker()));
  return results;
}
