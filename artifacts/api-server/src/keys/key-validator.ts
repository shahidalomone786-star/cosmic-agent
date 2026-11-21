import type { KeyVaultProvider } from "./key-vault-crypto";
import { redactSecrets } from "../lib/redact-secrets";

export const FIXED_PROVIDER_VALIDATION_URLS: Record<KeyVaultProvider, string> = {
  gemini: "https://generativelanguage.googleapis.com/v1beta/models",
  groq: "https://api.groq.com/openai/v1/models",
};

export const KEY_VALIDATION_TIMEOUT_MS = 8_000;
export const KEY_VALIDATION_CONCURRENCY = 4;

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

export async function validateProviderKeyLive(
  provider: KeyVaultProvider,
  rawKey: string,
  options?: {
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  },
): Promise<LiveKeyValidationResult> {
  const fixedUrl = FIXED_PROVIDER_VALIDATION_URLS[provider];
  if (!fixedUrl) {
    return { status: "invalid", reason: "Unsupported provider." };
  }

  const parsed = new URL(fixedUrl);
  if (parsed.protocol !== "https:") {
    return { status: "network-error", reason: "TLS endpoint required." };
  }

  const headers: Record<string, string> =
    provider === "gemini"
      ? { "x-goog-api-key": rawKey.trim() }
      : { Authorization: `Bearer ${rawKey.trim()}` };

  const timeoutMs = options?.timeoutMs ?? KEY_VALIDATION_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const fetchFn = options?.fetchImpl ?? globalThis.fetch;

  try {
    const response = await fetchFn(fixedUrl, {
      method: "GET",
      headers,
      redirect: "error",
      signal: controller.signal,
    });
    const bodyText = await response.text().catch(() => "");

    if (response.status >= 200 && response.status < 300) {
      return { status: "healthy", httpStatus: response.status };
    }
    if (response.status === 429) {
      return {
        status: "valid-but-rate-limited",
        httpStatus: 429,
        retryAfterMs: parseRetryDelayMs(response.headers, bodyText),
        reason: "Provider rate limit (HTTP 429).",
      };
    }
    if (
      response.status === 401 ||
      response.status === 403 ||
      /API_KEY_INVALID|INVALID_API_KEY|invalid_api_key/i.test(bodyText)
    ) {
      return {
        status: "invalid",
        httpStatus: response.status,
        reason: `Provider rejected key (HTTP ${response.status}).`,
      };
    }
    if (response.status >= 400 && response.status < 500) {
      return {
        status: "invalid",
        httpStatus: response.status,
        reason: `Provider rejected key (HTTP ${response.status}).`,
      };
    }
    return {
      status: "network-error",
      httpStatus: response.status,
      reason: `Provider returned upstream error (HTTP ${response.status}).`,
    };
  } catch (error) {
    const msg = error instanceof Error ? redactSecrets(error.message, [rawKey]) : "Network error";
    const timedOut =
      error instanceof Error &&
      (error.name === "AbortError" || /abort|timeout/i.test(error.message));
    return {
      status: "network-error",
      reason: timedOut ? `Validation timed out after ${timeoutMs}ms.` : msg,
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
