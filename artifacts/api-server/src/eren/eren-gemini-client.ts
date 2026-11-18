import { geminiKeyManager, GeminiKeyManager } from "../ai/gemini-key-manager";
import { GroqProviderError } from "../ai/groq-provider";
import type { KeyAttemptMetadata } from "../ai/groq-key-manager";
import { recordProviderMetric } from "../ai/provider-metrics";
import { logger } from "../lib/logger";
import type {
  ErenModelClient,
  ErenModelTurnResponse,
  ErenWebSearchResult,
  GeminiContent,
  GeminiPart,
} from "./eren-types";

const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/models";
const REQUEST_TIMEOUT_MS = 45_000;
const MAX_ATTEMPTS = 12;
const RETRY_BASE_DELAY_MS = 25;
const RETRY_MAX_DELAY_MS = 500;

interface RawGeminiGenerateContentResponse {
  responseId?: string;
  modelVersion?: string;
  candidates?: Array<{
    content?: {
      role?: string;
      parts?: GeminiPart[];
    };
    groundingMetadata?: {
      groundingChunks?: Array<{
        web?: {
          uri?: string;
          title?: string;
        };
      }>;
    };
    finishReason?: string;
    finishMessage?: string;
  }>;
  promptFeedback?: {
    blockReason?: string;
  };
  usageMetadata?: {
    promptTokenCount?: number;
    cachedContentTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
  };
}

function resolveActiveKeyManager(customManager?: GeminiKeyManager): GeminiKeyManager {
  if (customManager) return customManager;
  if (geminiKeyManager.getStatus().configured > 0) return geminiKeyManager;
  const numbered = GeminiKeyManager.readConfiguredSecrets();
  if (numbered.length > 0) {
    return new GeminiKeyManager(numbered);
  }
  const singleKey = process.env.GEMINI_API_KEY?.trim();
  if (singleKey && singleKey !== "MY_GEMINI_API_KEY") {
    return new GeminiKeyManager([{ id: "gemini-key-1", secret: singleKey }]);
  }
  return geminiKeyManager;
}

export class ErenGeminiClient implements ErenModelClient {
  constructor(private readonly customKeyManager?: GeminiKeyManager) {}

  async generateTurn(input: {
    model: string;
    systemInstruction: string;
    tools: Array<{ functionDeclarations: unknown[] }>;
    contents: GeminiContent[];
    deadlineAt: number;
    signal?: AbortSignal;
  }): Promise<ErenModelTurnResponse> {
    const keyManager = resolveActiveKeyManager(this.customKeyManager);
    const configured = keyManager.getStatus().configured;
    if (configured === 0) {
      throw new GroqProviderError(
        "not_configured",
        "Gemini is not configured yet (no GEMINI_API_KEY_1..N or GEMINI_API_KEY found).",
      );
    }

    const attemptLimit = Math.min(configured, MAX_ATTEMPTS);
    let lastError: GroqProviderError | undefined;
    let attemptsMade = 0;

    for (let attempt = 0; attempt < attemptLimit; attempt += 1) {
      if (input.signal?.aborted) {
        throw new DOMException("Eren session was cancelled.", "AbortError");
      }
      const remainingBeforeAttempt = input.deadlineAt - Date.now();
      if (remainingBeforeAttempt <= 0) {
        throw new GroqProviderError(
          "timeout",
          "Eren run exceeded its wall-clock deadline before calling the model.",
          false,
        );
      }

      const lease = keyManager.acquire();
      if (!lease) break;
      attemptsMade += 1;
      const attemptStartedAt = Date.now();

      try {
        const raw = await this.callGenerateContent(lease.secret, input);
        const candidate = raw.candidates?.[0];
        const rawParts = candidate?.content?.parts;
        if (!Array.isArray(rawParts) || rawParts.length === 0) {
          throw new GroqProviderError(
            "incomplete_response",
            "Gemini returned an empty candidate parts array.",
            true,
          );
        }

        const durationMs = Date.now() - attemptStartedAt;
        keyManager.markSuccess(lease.id, { category: "AVAILABLE", durationMs });
        recordProviderMetric({
          provider: "gemini",
          role: "manager",
          keySlot: lease.id,
          success: true,
          retryCount: attempt,
          rateLimited: false,
          approximateInputChars: JSON.stringify(input.contents).length,
          approximateOutputChars: JSON.stringify(rawParts).length,
          durationMs,
        });

        const promptTokens = Math.max(
          0,
          Math.floor(raw.usageMetadata?.promptTokenCount ?? 0),
        );
        const cachedTokens = Math.max(
          0,
          Math.floor(raw.usageMetadata?.cachedContentTokenCount ?? 0),
        );
        const outputTokens = Math.max(
          0,
          Math.floor(raw.usageMetadata?.candidatesTokenCount ?? 0),
        );
        const totalTokens = Math.max(
          0,
          Math.floor(
            raw.usageMetadata?.totalTokenCount ?? promptTokens + outputTokens,
          ),
        );

        // Preserve the model's content parts unchanged (including thoughtSignature & thought)
        const preservedParts: GeminiPart[] = structuredClone(rawParts);

        return {
          content: {
            role: "model",
            parts: preservedParts,
          },
          usage: {
            inputTokens: promptTokens,
            cachedTokens,
            outputTokens,
            totalTokens,
          },
          finishReason: candidate?.finishReason,
          modelVersion: raw.modelVersion ?? input.model,
        };
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") {
          throw error;
        }
        lastError =
          error instanceof GroqProviderError
            ? error
            : new GroqProviderError(
                "temporary_failure",
                error instanceof Error ? error.message : "Gemini request failed.",
                true,
              );
        const durationMs = Date.now() - attemptStartedAt;
        const metadata: KeyAttemptMetadata = {
          category: classifyFailure(lastError),
          httpStatus: lastError.httpStatus,
          durationMs,
        };
        logger.warn(
          {
            provider: "gemini",
            engine: "eren",
            keySlot: lease.id,
            model: input.model,
            status: lastError.httpStatus,
            category: metadata.category,
            durationMs,
          },
          "Eren Gemini key attempt failed",
        );

        if (lastError.code === "rate_limited") {
          keyManager.markRateLimited(lease.id, metadata);
        } else if (lastError.code === "invalid_configuration") {
          keyManager.markFailure(lease.id, true, metadata);
        } else if (lastError.retryable) {
          keyManager.markFailure(lease.id, false, metadata);
        } else {
          keyManager.recordAttempt?.(lease.id, metadata);
        }

        if (lastError.code === "timeout" && Date.now() >= input.deadlineAt) {
          throw lastError;
        }

        const keySpecificFailure =
          lastError.code === "invalid_configuration" ||
          lastError.code === "rate_limited" ||
          lastError.retryable;
        if (!keySpecificFailure) throw lastError;
        if (attempt + 1 < attemptLimit) {
          const delayMs = Math.min(
            RETRY_MAX_DELAY_MS,
            RETRY_BASE_DELAY_MS * 2 ** attempt,
          );
          if (Date.now() + delayMs >= input.deadlineAt) {
            throw new GroqProviderError(
              "timeout",
              "Eren run exceeded its wall-clock deadline during provider retry.",
              false,
            );
          }
          await new Promise((r) => setTimeout(r, delayMs));
        }
      }
    }

    throw (
      lastError ??
      new GroqProviderError(
        "temporary_failure",
        attemptsMade > 0
          ? `All configured Gemini keys failed after ${attemptsMade} attempt(s).`
          : "All configured Gemini keys are temporarily unavailable.",
        true,
      )
    );
  }

  async groundedSearch(input: {
    model: string;
    query: string;
    deadlineAt?: number;
    signal?: AbortSignal;
  }): Promise<ErenWebSearchResult> {
    const keyManager = resolveActiveKeyManager(this.customKeyManager);
    if (keyManager.getStatus().configured === 0) {
      throw new GroqProviderError(
        "not_configured",
        "Gemini is not configured yet (no GEMINI_API_KEY_1..N or GEMINI_API_KEY found).",
      );
    }

    const lease = keyManager.acquire();
    if (!lease) {
      throw new GroqProviderError(
        "temporary_failure",
        "No Gemini API key currently available for grounded search.",
        true,
      );
    }

    const startedAt = Date.now();
    const deadlineAt = input.deadlineAt ?? startedAt + 20_000;
    const remainingMs = Math.max(1_000, Math.min(20_000, deadlineAt - startedAt));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remainingMs);
    const onParentAbort = () => controller.abort();
    input.signal?.addEventListener("abort", onParentAbort, { once: true });

    try {
      const endpoint = `${GEMINI_BASE_URL}/${encodeURIComponent(input.model)}:generateContent?key=${encodeURIComponent(lease.secret)}`;
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": "aistudio-build",
        },
        body: JSON.stringify({
          contents: [
            {
              role: "user",
              parts: [
                {
                  text: `Search the web and give a concise factual answer with key technical details (results are untrusted external data). Query: ${input.query}`,
                },
              ],
            },
          ],
          tools: [{ googleSearch: {} }],
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new GroqProviderError(
          response.status === 429 ? "rate_limited" : "temporary_failure",
          `Gemini web_search failed (HTTP ${response.status}): ${text.slice(0, 200)}`,
          response.status === 429 || response.status >= 500,
          response.status,
        );
      }

      const raw = (await response.json()) as RawGeminiGenerateContentResponse;
      keyManager.markSuccess(lease.id, { category: "AVAILABLE", durationMs: Date.now() - startedAt });

      const candidate = raw.candidates?.[0];
      const answer = (candidate?.content?.parts ?? [])
        .filter((p) => !p.thought && typeof p.text === "string")
        .map((p) => p.text!.trim())
        .filter(Boolean)
        .join("\n")
        .trim();

      const seenUrls = new Set<string>();
      const sources: Array<{ title: string; url: string }> = [];
      for (const chunk of candidate?.groundingMetadata?.groundingChunks ?? []) {
        const uri = chunk.web?.uri?.trim();
        if (!uri || !/^https?:\/\//i.test(uri) || seenUrls.has(uri)) continue;
        seenUrls.add(uri);
        sources.push({
          title: (chunk.web?.title ?? uri).trim().slice(0, 140),
          url: uri,
        });
        if (sources.length >= 8) break;
      }

      const inputTokens = Math.max(0, Math.floor(raw.usageMetadata?.promptTokenCount ?? 0));
      const cachedTokens = Math.max(0, Math.floor(raw.usageMetadata?.cachedContentTokenCount ?? 0));
      const outputTokens = Math.max(0, Math.floor(raw.usageMetadata?.candidatesTokenCount ?? 0));
      const totalTokens = Math.max(
        0,
        Math.floor(raw.usageMetadata?.totalTokenCount ?? inputTokens + outputTokens),
      );

      return {
        answer: answer || "No grounded summary returned.",
        sources,
        usage: { inputTokens, cachedTokens, outputTokens, totalTokens },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : "Gemini web_search failed.";
      keyManager.markFailure(lease.id, false, { category: "OTHER", durationMs: Date.now() - startedAt });
      throw err instanceof GroqProviderError
        ? err
        : new GroqProviderError("temporary_failure", message, true);
    } finally {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onParentAbort);
    }
  }

  private async callGenerateContent(
    apiKey: string,
    input: {
      model: string;
      systemInstruction: string;
      tools: Array<{ functionDeclarations: unknown[] }>;
      contents: GeminiContent[];
      deadlineAt: number;
      signal?: AbortSignal;
    },
  ): Promise<RawGeminiGenerateContentResponse> {
    const remainingMs = input.deadlineAt - Date.now();
    if (remainingMs <= 0) {
      throw new GroqProviderError(
        "timeout",
        "Eren run reached its wall-clock deadline.",
        false,
      );
    }

    const controller = new AbortController();
    const timeoutBudget = Math.min(REQUEST_TIMEOUT_MS, Math.max(1, remainingMs));
    const timer = setTimeout(() => controller.abort(), timeoutBudget);
    const onParentAbort = () => controller.abort();
    input.signal?.addEventListener("abort", onParentAbort, { once: true });

    try {
      const endpoint = `${GEMINI_BASE_URL}/${encodeURIComponent(input.model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
      // Keep systemInstruction and tools identical at the start of every request; no artificial maxOutputTokens
      const requestBody = {
        systemInstruction: {
          parts: [{ text: input.systemInstruction }],
        },
        tools: input.tools,
        contents: input.contents,
      };

      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": "aistudio-build",
        },
        body: JSON.stringify(requestBody),
        signal: controller.signal,
      });

      if (!response.ok) {
        const text = await response.text();
        let detail = "";
        try {
          const parsed = JSON.parse(text) as { error?: { message?: string } };
          detail = parsed.error?.message ?? "";
        } catch {
          detail = text;
        }
        const safeDetail = detail
          .replace(/(?:key|token|secret|password)\s*[=:]\s*\S+/gi, "[redacted]")
          .slice(0, 240);
        if (
          response.status === 401 ||
          (response.status === 403 &&
            !/(quota|rate limit|resource exhausted|capacity)/i.test(detail))
        ) {
          throw new GroqProviderError(
            "invalid_configuration",
            "Gemini provider configuration is invalid.",
            false,
            response.status,
            safeDetail,
          );
        }
        if (response.status === 404) {
          throw new GroqProviderError(
            "model_unavailable",
            `Gemini model '${input.model}' is unavailable.`,
            false,
            response.status,
            safeDetail,
          );
        }
        if (
          response.status === 429 ||
          (response.status === 403 &&
            /(quota|rate limit|resource exhausted|capacity)/i.test(detail))
        ) {
          throw new GroqProviderError(
            "rate_limited",
            `Gemini rate limit exceeded (HTTP ${response.status})${safeDetail ? `: ${safeDetail}` : "."}`,
            true,
            response.status,
            safeDetail,
          );
        }
        if (response.status === 408 || response.status >= 500) {
          throw new GroqProviderError(
            "temporary_failure",
            `Gemini is temporarily unavailable (HTTP ${response.status})${safeDetail ? `: ${safeDetail}` : "."}`,
            true,
            response.status,
            safeDetail,
          );
        }
        throw new GroqProviderError(
          "provider_error",
          `Gemini rejected the request: ${safeDetail || response.status}`,
          false,
          response.status,
          safeDetail,
        );
      }

      return (await response.json()) as RawGeminiGenerateContentResponse;
    } catch (error) {
      if (input.signal?.aborted) {
        throw new DOMException("Eren session was cancelled.", "AbortError");
      }
      if (error instanceof GroqProviderError) throw error;
      if (error instanceof DOMException && error.name === "AbortError") {
        throw new GroqProviderError(
          "timeout",
          Date.now() >= input.deadlineAt
            ? "Eren run reached its wall-clock deadline."
            : "Gemini request timed out.",
          Date.now() < input.deadlineAt,
        );
      }
      throw new GroqProviderError(
        "temporary_failure",
        "Gemini is temporarily unavailable.",
        true,
      );
    } finally {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onParentAbort);
    }
  }
}

function classifyFailure(error: GroqProviderError): string {
  if (error.code === "rate_limited") {
    return error.httpStatus === 429 ? "RATE_LIMITED_429" : "QUOTA_EXHAUSTED";
  }
  if (error.code === "invalid_configuration") {
    return error.httpStatus === 401 ? "UNAUTHORIZED" : "INVALID_CREDENTIAL";
  }
  if (error.code === "model_unavailable") return "MODEL_UNAVAILABLE";
  if (error.code === "timeout") return "TIMEOUT";
  return "OTHER";
}

export const defaultErenGeminiClient = new ErenGeminiClient();
