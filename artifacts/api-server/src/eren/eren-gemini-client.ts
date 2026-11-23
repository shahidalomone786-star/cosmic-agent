import {
  DEFAULT_WORKHORSE_MODEL_ID,
  GEMMA_4_TPM_SAFE_THRESHOLD,
  estimateGeminiPayloadTokens,
  getFreeCodingModel,
  getSameTierFallbackModels,
  sanitizeGenerationConfigForModel,
  type GeminiThinkingOptions,
} from "@workspace/api-zod";
import { GroqProviderError } from "../ai/groq-provider";
import type { KeyAttemptMetadata } from "../ai/groq-key-manager";
import { recordProviderMetric } from "../ai/provider-metrics";
import { parseRetryDelayMs } from "../keys/key-validator";
import {
  acquireKeyLease,
  resolveKeySource,
  UserKeysExhaustedError,
  type KeyManagerLike,
} from "../keys/user-key-pool";
import { logger } from "../lib/logger";
import {
  redactSecrets,
  redactSecretsInObject,
  runWithRedactedSecrets,
} from "../lib/redact-secrets";
import type {
  ErenModelClient,
  ErenModelTransition,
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

export interface PreparedErenModelRequest {
  requestedModel: string;
  effectiveModel: string;
  apiModelId: string;
  contents: GeminiContent[];
  generationConfig?: Record<string, unknown>;
  compacted: boolean;
  escalation?: ErenModelTransition;
}

export function isGemmaModel(modelId: string): boolean {
  const lower = modelId.trim().toLowerCase();
  if (!lower) return false;
  if (lower.includes("gemma")) return true;
  const spec = getFreeCodingModel(modelId);
  return spec?.family === "gemma-4";
}

export function compactContentsForTpmLimit(contents: GeminiContent[]): GeminiContent[] {
  const cloned = structuredClone(contents);
  const preserveFromIdx = Math.max(0, cloned.length - 1);

  for (let i = 0; i < preserveFromIdx; i += 1) {
    const turn = cloned[i]!;
    turn.parts = turn.parts.map((part) => {
      if (part.inlineData) {
        return { text: "[omitted earlier image attachment for 16K TPM guard]" };
      }
      if (part.functionResponse) {
        return {
          functionResponse: {
            ...(part.functionResponse.id ? { id: part.functionResponse.id } : {}),
            name: part.functionResponse.name,
            response: {
              stub: true,
              summary: `[compacted ${part.functionResponse.name} output for 16K TPM guard]`,
            },
          },
        };
      }
      if (typeof part.text === "string" && part.text.length > 500) {
        return {
          ...part,
          text: `${part.text.slice(0, 500)}... [compacted for 16K TPM guard]`,
        };
      }
      return part;
    });
  }

  // If still multiple turns, drop oldest turns beyond latest 2 user/model exchanges
  if (cloned.length > 3) {
    return [
      {
        role: "user",
        parts: [{ text: "[Earlier conversation turns compacted to fit 16K TPM budget]" }],
      },
      ...cloned.slice(-2),
    ];
  }

  return cloned;
}

export function prepareErenModelRequest(input: {
  model: string;
  systemInstruction: string;
  tools: Array<{ functionDeclarations: unknown[] }>;
  contents: GeminiContent[];
  thinkingOptions?: GeminiThinkingOptions;
  responseMimeType?: string;
  temperature?: number;
}): PreparedErenModelRequest {
  const spec = getFreeCodingModel(input.model);
  const requestedModel = spec?.id ?? input.model;
  let effectiveModel = requestedModel;
  let contentsToSend = structuredClone(input.contents);
  let compacted = false;
  let escalation: ErenModelTransition | undefined;

  const isGemmaTpmLimited =
    (spec !== undefined && spec.tpm <= 16_000) ||
    requestedModel.toLowerCase().includes("gemma");

  if (isGemmaTpmLimited) {
    const initialEstimate = estimateGeminiPayloadTokens({
      systemInstruction: input.systemInstruction,
      tools: input.tools,
      contents: contentsToSend,
    });

    if (initialEstimate > GEMMA_4_TPM_SAFE_THRESHOLD) {
      const compactedContents = compactContentsForTpmLimit(contentsToSend);
      const compactedEstimate = estimateGeminiPayloadTokens({
        systemInstruction: input.systemInstruction,
        tools: input.tools,
        contents: compactedContents,
      });

      if (compactedEstimate <= GEMMA_4_TPM_SAFE_THRESHOLD) {
        contentsToSend = compactedContents;
        compacted = true;
      } else {
        effectiveModel = DEFAULT_WORKHORSE_MODEL_ID;
        contentsToSend = structuredClone(input.contents);
        escalation = {
          fromModel: requestedModel,
          toModel: DEFAULT_WORKHORSE_MODEL_ID,
          reason: `Payload (~${compactedEstimate} tokens after compaction) exceeds ${spec?.displayName ?? requestedModel} 16K TPM safe threshold (${GEMMA_4_TPM_SAFE_THRESHOLD} tokens); escalated to ${DEFAULT_WORKHORSE_MODEL_ID}.`,
        };
      }
    }
  }

  const effectiveSpec = getFreeCodingModel(effectiveModel);
  const apiModelId = effectiveSpec?.apiModelId ?? effectiveModel;
  const rawGenConfig: Record<string, unknown> | undefined =
    input.responseMimeType || typeof input.temperature === "number"
      ? {
          ...(input.responseMimeType && !isGemmaModel(effectiveModel)
            ? { responseMimeType: input.responseMimeType }
            : {}),
          ...(typeof input.temperature === "number"
            ? { temperature: input.temperature }
            : {}),
        }
      : undefined;
  const generationConfig = sanitizeGenerationConfigForModel(
    effectiveModel,
    rawGenConfig,
    input.thinkingOptions,
  );

  return {
    requestedModel,
    effectiveModel,
    apiModelId,
    contents: contentsToSend,
    ...(generationConfig ? { generationConfig } : {}),
    compacted,
    ...(escalation ? { escalation } : {}),
  };
}

export function buildErenGeminiRequestBody(input: {
  systemInstruction: string;
  tools: Array<{ functionDeclarations: unknown[] }>;
  contents: GeminiContent[];
  generationConfig?: Record<string, unknown>;
}) {
  const hasTools =
    Array.isArray(input.tools) &&
    input.tools.some(
      (group) =>
        Array.isArray(group?.functionDeclarations) &&
        group.functionDeclarations.length > 0,
    );
  return {
    systemInstruction: {
      parts: [{ text: input.systemInstruction }],
    },
    ...(hasTools ? { tools: input.tools } : {}),
    contents: input.contents,
    ...(input.generationConfig && Object.keys(input.generationConfig).length > 0
      ? { generationConfig: input.generationConfig }
      : {}),
  };
}

async function resolveActiveKeyManager(
  ownerId?: string,
  customManager?: KeyManagerLike,
): Promise<KeyManagerLike> {
  if (customManager) return customManager;
  return resolveKeySource(ownerId, "gemini");
}

export class ErenGeminiClient implements ErenModelClient {
  constructor(private readonly customKeyManager?: KeyManagerLike) {}

  async generateTurn(input: {
    model: string;
    systemInstruction: string;
    tools: Array<{ functionDeclarations: unknown[] }>;
    contents: GeminiContent[];
    deadlineAt: number;
    ownerId?: string;
    userId?: string;
    signal?: AbortSignal;
    thinkingOptions?: GeminiThinkingOptions;
    responseMimeType?: string;
    temperature?: number;
    onNarrationChunk?: (chunk: string) => void;
  }): Promise<ErenModelTurnResponse> {
    const keyManager = await resolveActiveKeyManager(
      input.ownerId ?? input.userId,
      this.customKeyManager,
    );
    const configured = keyManager.getStatus().configured;
    if (configured === 0) {
      if (keyManager.isUserKeyPool) {
        throw new UserKeysExhaustedError();
      }
      throw new GroqProviderError(
        "not_configured",
        "Gemini is not configured yet (no API keys available).",
      );
    }

    const prepared = prepareErenModelRequest({
      model: input.model,
      systemInstruction: input.systemInstruction,
      tools: input.tools,
      contents: input.contents,
      thinkingOptions: input.thinkingOptions,
      responseMimeType: input.responseMimeType,
      temperature: input.temperature,
    });

    const candidateModels = [
      prepared.effectiveModel,
      ...getSameTierFallbackModels(prepared.effectiveModel).map((m) => m.id),
    ];

    const attemptLimit = Math.min(configured, MAX_ATTEMPTS);
    let lastError: GroqProviderError | undefined;
    let totalAttemptsMade = 0;

    for (let modelIdx = 0; modelIdx < candidateModels.length; modelIdx += 1) {
      const candidateModelId = candidateModels[modelIdx]!;
      const candidateSpec = getFreeCodingModel(candidateModelId);
      const apiModelId = candidateSpec?.apiModelId ?? candidateModelId;
      const rawGenConfig: Record<string, unknown> | undefined =
        input.responseMimeType || typeof input.temperature === "number"
          ? {
              ...(input.responseMimeType && !isGemmaModel(candidateModelId)
                ? { responseMimeType: input.responseMimeType }
                : {}),
              ...(typeof input.temperature === "number"
                ? { temperature: input.temperature }
                : {}),
            }
          : undefined;
      const generationConfig = sanitizeGenerationConfigForModel(
        candidateModelId,
        rawGenConfig,
        input.thinkingOptions,
      );

      let modelAttempted = false;
      let moveToNextModel = false;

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

        const lease = await acquireKeyLease(keyManager, candidateModelId);
        if (!lease) {
          moveToNextModel = true;
          break;
        }
        modelAttempted = true;
        totalAttemptsMade += 1;
        const attemptStartedAt = Date.now();
        const scrubbedOnChunk = input.onNarrationChunk
          ? (chunk: string) => input.onNarrationChunk?.(redactSecrets(chunk, [lease.secret]))
          : undefined;

        try {
          const raw = await runWithRedactedSecrets([lease.secret], () =>
            this.callStreamGenerateContent(lease.secret, {
              model: apiModelId,
              systemInstruction: input.systemInstruction,
              tools: input.tools,
              contents: prepared.contents,
              generationConfig,
              deadlineAt: input.deadlineAt,
              signal: input.signal,
              onNarrationChunk: scrubbedOnChunk,
            }),
          );
          const candidate = raw.candidates?.[0];
          const rawParts = candidate?.content?.parts;
          if (!Array.isArray(rawParts) || rawParts.length === 0) {
            throw new GroqProviderError(
              "incomplete_response",
              "Gemini returned an empty candidate parts array.",
              true,
            );
          }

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

          const durationMs = Date.now() - attemptStartedAt;
          keyManager.markSuccess(
            lease.id,
            { category: "AVAILABLE", durationMs },
            candidateModelId,
            totalTokens,
          );
          recordProviderMetric({
            provider: "gemini",
            role: "manager",
            keySlot: lease.id,
            success: true,
            retryCount: attempt,
            rateLimited: false,
            approximateInputChars: JSON.stringify(prepared.contents).length,
            approximateOutputChars: JSON.stringify(rawParts).length,
            durationMs,
          });

          // Preserve the model's content parts structure while scrubbing leaked secrets
          const preservedParts: GeminiPart[] = redactSecretsInObject(
            structuredClone(rawParts),
            [lease.secret],
          );
          const fallback: ErenModelTransition | undefined =
            modelIdx > 0
              ? {
                  fromModel: prepared.effectiveModel,
                  toModel: candidateModelId,
                  reason:
                    lastError?.code === "model_unavailable"
                      ? `Model '${prepared.effectiveModel}' returned 404; switched to same-tier fallback '${candidateModelId}'.`
                      : `All available keys hit ${lastError?.code ?? "rate_limited"} on '${prepared.effectiveModel}'; switched to same-tier fallback '${candidateModelId}'.`,
                }
              : undefined;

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
            modelVersion: raw.modelVersion ?? apiModelId,
            effectiveModel: candidateModelId,
            keyId: lease.id,
            keyLabel: lease.label,
            ...(prepared.escalation ? { escalation: prepared.escalation } : {}),
            ...(fallback ? { fallback } : {}),
          };
        } catch (error) {
          if (error instanceof DOMException && error.name === "AbortError") {
            throw error;
          }
          const rawMsg =
            error instanceof Error ? error.message : "Gemini request failed.";
          lastError =
            error instanceof GroqProviderError
              ? new GroqProviderError(
                  error.code,
                  redactSecrets(error.message, [lease.secret]),
                  error.retryable,
                  error.httpStatus,
                  error.providerDetail
                    ? redactSecrets(error.providerDetail, [lease.secret])
                    : undefined,
                  error.retryAfterMs,
                )
              : new GroqProviderError(
                  "temporary_failure",
                  redactSecrets(rawMsg, [lease.secret]),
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
              model: candidateModelId,
              status: lastError.httpStatus,
              category: metadata.category,
              durationMs,
            },
            "Eren Gemini key attempt failed",
          );

          if (lastError.code === "rate_limited") {
            keyManager.markRateLimited(
              lease.id,
              metadata,
              candidateModelId,
              lastError.retryAfterMs,
            );
          } else if (lastError.code === "invalid_configuration") {
            keyManager.markFailure(lease.id, true, metadata);
          } else if (lastError.code === "model_unavailable") {
            keyManager.recordAttempt?.(lease.id, metadata);
            moveToNextModel = true;
            break;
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

      const allowFallbackToNextModel =
        (moveToNextModel ||
          lastError?.code === "rate_limited" ||
          lastError?.code === "model_unavailable" ||
          lastError?.code === "temporary_failure" ||
          !modelAttempted) &&
        modelIdx + 1 < candidateModels.length;

      if (!allowFallbackToNextModel) {
        break;
      }
    }

    if (
      keyManager.isUserKeyPool &&
      (!modelAttemptedAny(totalAttemptsMade, lastError) ||
        lastError?.code === "rate_limited" ||
        lastError?.code === "invalid_configuration")
    ) {
      throw new UserKeysExhaustedError();
    }

    throw (
      lastError ??
      new GroqProviderError(
        "temporary_failure",
        totalAttemptsMade > 0
          ? `All configured Gemini keys failed after ${totalAttemptsMade} attempt(s).`
          : "All configured Gemini keys are temporarily unavailable.",
        true,
      )
    );
  }

  async groundedSearch(input: {
    model: string;
    query: string;
    deadlineAt?: number;
    ownerId?: string;
    signal?: AbortSignal;
  }): Promise<ErenWebSearchResult> {
    const keyManager = await resolveActiveKeyManager(
      input.ownerId,
      this.customKeyManager,
    );
    const configured = keyManager.getStatus().configured;
    if (configured === 0) {
      if (keyManager.isUserKeyPool) {
        throw new UserKeysExhaustedError();
      }
      throw new GroqProviderError(
        "not_configured",
        "Gemini is not configured yet (no API keys available).",
      );
    }

    const startSpec = getFreeCodingModel(input.model);
    const startModelId = startSpec?.id ?? input.model;
    const rawCandidates = [
      startModelId,
      ...getSameTierFallbackModels(startModelId).map((m) => m.id),
      ...(startSpec?.tier === 3 || startModelId.toLowerCase().includes("gemma")
        ? [DEFAULT_WORKHORSE_MODEL_ID]
        : []),
    ];
    const candidateModels = [...new Set(rawCandidates)];

    const startedAt = Date.now();
    const deadlineAt = input.deadlineAt ?? startedAt + 20_000;
    const attemptLimit = Math.min(configured, MAX_ATTEMPTS);
    let lastError: GroqProviderError | undefined;
    let totalAttemptsMade = 0;

    for (let modelIdx = 0; modelIdx < candidateModels.length; modelIdx += 1) {
      const candidateModelId = candidateModels[modelIdx]!;
      const apiModelId = getFreeCodingModel(candidateModelId)?.apiModelId ?? candidateModelId;
      let moveToNextModel = false;
      let modelAttempted = false;

      for (let attempt = 0; attempt < attemptLimit; attempt += 1) {
        if (input.signal?.aborted) {
          throw new DOMException("Eren web_search was cancelled.", "AbortError");
        }
        const remainingMs = deadlineAt - Date.now();
        if (remainingMs <= 0) {
          throw new GroqProviderError(
            "timeout",
            "Gemini web_search exceeded its wall-clock deadline.",
            false,
          );
        }

        const lease = await acquireKeyLease(keyManager, candidateModelId);
        if (!lease) {
          moveToNextModel = true;
          break;
        }
        modelAttempted = true;
        totalAttemptsMade += 1;
        const attemptStartedAt = Date.now();
        const controller = new AbortController();
        const timeoutBudget = Math.max(1_000, Math.min(20_000, remainingMs));
        const timer = setTimeout(() => controller.abort(), timeoutBudget);
        const onParentAbort = () => controller.abort();
        input.signal?.addEventListener("abort", onParentAbort, { once: true });

        try {
          const endpoint = `${GEMINI_BASE_URL}/${encodeURIComponent(apiModelId)}:generateContent`;
          const response = await runWithRedactedSecrets([lease.secret], () =>
            fetch(endpoint, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Accept: "application/json",
                "User-Agent": "aistudio-build",
                "x-goog-api-key": lease.secret,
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
            }),
          );

          if (!response.ok) {
            throw await this.buildHttpError(response, apiModelId, "Gemini web_search failed");
          }

          const raw = (await response.json()) as RawGeminiGenerateContentResponse;
          const candidate = raw.candidates?.[0];
          const answer = redactSecrets(
            (candidate?.content?.parts ?? [])
              .filter((p) => !p.thought && typeof p.text === "string")
              .map((p) => p.text!.trim())
              .filter(Boolean)
              .join("\n")
              .trim(),
            [lease.secret],
          );

          const seenUrls = new Set<string>();
          const sources: Array<{ title: string; url: string }> = [];
          for (const chunk of candidate?.groundingMetadata?.groundingChunks ?? []) {
            const uri = chunk.web?.uri?.trim();
            if (!uri || !/^https?:\/\//i.test(uri) || seenUrls.has(uri)) continue;
            seenUrls.add(uri);
            sources.push({
              title: redactSecrets((chunk.web?.title ?? uri).trim().slice(0, 140), [lease.secret]),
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

          const durationMs = Date.now() - attemptStartedAt;
          keyManager.markSuccess(
            lease.id,
            { category: "AVAILABLE", durationMs },
            candidateModelId,
            totalTokens,
          );

          const fallback: ErenModelTransition | undefined =
            modelIdx > 0
              ? {
                  fromModel: startModelId,
                  toModel: candidateModelId,
                  reason:
                    lastError?.code === "model_unavailable"
                      ? `web_search model '${startModelId}' returned 404; switched to '${candidateModelId}'.`
                      : `web_search switched from '${startModelId}' to '${candidateModelId}' after ${lastError?.code ?? "rate_limited"}.`,
                }
              : undefined;

          return {
            answer: answer || "No grounded summary returned.",
            sources,
            usage: { inputTokens, cachedTokens, outputTokens, totalTokens },
            effectiveModel: candidateModelId,
            keyId: lease.id,
            keyLabel: lease.label,
            ...(fallback ? { fallback } : {}),
          };
        } catch (err) {
          if (input.signal?.aborted) {
            throw new DOMException("Eren web_search was cancelled.", "AbortError");
          }
          if (err instanceof DOMException && err.name === "AbortError") {
            lastError = new GroqProviderError(
              "timeout",
              Date.now() >= deadlineAt
                ? "Gemini web_search reached its deadline."
                : "Gemini web_search timed out.",
              Date.now() < deadlineAt,
            );
          } else {
            lastError =
              err instanceof GroqProviderError
                ? new GroqProviderError(
                    err.code,
                    redactSecrets(err.message, [lease.secret]),
                    err.retryable,
                    err.httpStatus,
                    err.providerDetail
                      ? redactSecrets(err.providerDetail, [lease.secret])
                      : undefined,
                    err.retryAfterMs,
                  )
                : new GroqProviderError(
                    "temporary_failure",
                    redactSecrets(
                      err instanceof Error ? err.message : "Gemini web_search failed.",
                      [lease.secret],
                    ),
                    true,
                  );
          }

          const durationMs = Date.now() - attemptStartedAt;
          const metadata: KeyAttemptMetadata = {
            category: classifyFailure(lastError),
            httpStatus: lastError.httpStatus,
            durationMs,
          };

          logger.warn(
            {
              provider: "gemini",
              engine: "eren_web_search",
              keySlot: lease.id,
              model: candidateModelId,
              status: lastError.httpStatus,
              category: metadata.category,
              durationMs,
            },
            "Eren web_search key attempt failed",
          );

          if (lastError.code === "rate_limited") {
            keyManager.markRateLimited(
              lease.id,
              metadata,
              candidateModelId,
              lastError.retryAfterMs,
            );
          } else if (lastError.code === "invalid_configuration") {
            keyManager.markFailure(lease.id, true, metadata);
          } else if (lastError.code === "model_unavailable") {
            keyManager.recordAttempt?.(lease.id, metadata);
            moveToNextModel = true;
            break;
          } else if (lastError.retryable) {
            keyManager.markFailure(lease.id, false, metadata);
          } else {
            keyManager.recordAttempt?.(lease.id, metadata);
            // If Gemma or unsupported model rejects googleSearch tool (HTTP 400 provider_error), fall back across candidates
            if (modelIdx + 1 < candidateModels.length) {
              moveToNextModel = true;
              break;
            }
          }

          if (lastError.code === "timeout" && Date.now() >= deadlineAt) {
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
            if (Date.now() + delayMs < deadlineAt) {
              await new Promise((r) => setTimeout(r, delayMs));
            }
          }
        } finally {
          clearTimeout(timer);
          input.signal?.removeEventListener("abort", onParentAbort);
        }
      }

      const allowFallback =
        (moveToNextModel ||
          lastError?.code === "rate_limited" ||
          lastError?.code === "model_unavailable" ||
          lastError?.code === "temporary_failure" ||
          !modelAttempted) &&
        modelIdx + 1 < candidateModels.length;

      if (!allowFallback) {
        break;
      }
    }

    if (
      keyManager.isUserKeyPool &&
      (!modelAttemptedAny(totalAttemptsMade, lastError) ||
        lastError?.code === "rate_limited" ||
        lastError?.code === "invalid_configuration")
    ) {
      throw new UserKeysExhaustedError();
    }

    throw (
      lastError ??
      new GroqProviderError(
        "temporary_failure",
        totalAttemptsMade > 0
          ? `All configured Gemini keys failed web_search after ${totalAttemptsMade} attempt(s).`
          : "No Gemini API key currently available for grounded search.",
        true,
      )
    );
  }

  private async buildHttpError(
    response: Response,
    modelId: string,
    defaultPrefix: string,
  ): Promise<GroqProviderError> {
    const text = await response.text().catch(() => "");
    let detail = "";
    try {
      const parsed = JSON.parse(text) as { error?: { message?: string } };
      detail = parsed.error?.message ?? "";
    } catch {
      detail = text;
    }
    const safeDetail = redactSecrets(
      detail.replace(/(?:key|token|secret|password)\s*[=:]\s*\S+/gi, "[redacted]"),
    ).slice(0, 240);
    const retryAfterMs = parseRetryDelayMs(response.headers, text);
    const isApiKeyInvalid = /API_KEY_INVALID|API key not valid/i.test(text);

    if (
      response.status === 401 ||
      isApiKeyInvalid ||
      (response.status === 403 &&
        !/(quota|rate limit|resource exhausted|capacity)/i.test(detail))
    ) {
      return new GroqProviderError(
        "invalid_configuration",
        "Gemini provider configuration is invalid.",
        false,
        response.status,
        safeDetail,
      );
    }
    if (response.status === 404) {
      return new GroqProviderError(
        "model_unavailable",
        `Gemini model '${modelId}' is unavailable.`,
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
      return new GroqProviderError(
        "rate_limited",
        `Gemini rate limit exceeded (HTTP ${response.status})${safeDetail ? `: ${safeDetail}` : "."}`,
        true,
        response.status,
        safeDetail,
        retryAfterMs,
      );
    }
    if (response.status === 408 || response.status >= 500) {
      return new GroqProviderError(
        "temporary_failure",
        `Gemini is temporarily unavailable (HTTP ${response.status})${safeDetail ? `: ${safeDetail}` : "."}`,
        true,
        response.status,
        safeDetail,
        retryAfterMs,
      );
    }
    return new GroqProviderError(
      "provider_error",
      `${defaultPrefix} (HTTP ${response.status}): ${safeDetail || response.status}`,
      false,
      response.status,
      safeDetail,
    );
  }

  private async callStreamGenerateContent(
    apiKey: string,
    input: {
      model: string;
      systemInstruction: string;
      tools: Array<{ functionDeclarations: unknown[] }>;
      contents: GeminiContent[];
      generationConfig?: Record<string, unknown>;
      deadlineAt: number;
      signal?: AbortSignal;
      onNarrationChunk?: (chunk: string) => void;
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
    let timer: ReturnType<typeof setTimeout> | undefined;
    const armIdleTimer = () => {
      if (timer) clearTimeout(timer);
      const left = input.deadlineAt - Date.now();
      if (left <= 0) {
        controller.abort();
        return;
      }
      const budget = Math.min(REQUEST_TIMEOUT_MS, Math.max(1, left));
      timer = setTimeout(() => controller.abort(), budget);
    };
    armIdleTimer();
    const onParentAbort = () => controller.abort();
    input.signal?.addEventListener("abort", onParentAbort, { once: true });

    try {
      const endpoint = `${GEMINI_BASE_URL}/${encodeURIComponent(input.model)}:streamGenerateContent?alt=sse`;
      // Keep systemInstruction and tools identical at the start of every request; no artificial maxOutputTokens
      const requestBody = buildErenGeminiRequestBody({
        systemInstruction: input.systemInstruction,
        tools: input.tools,
        contents: input.contents,
        generationConfig: input.generationConfig,
      });

      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream, application/json",
          "User-Agent": "aistudio-build",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify(requestBody),
        signal: controller.signal,
      });

      if (!response.ok) {
        throw await this.buildHttpError(response, input.model, "Gemini rejected the request");
      }

      const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
      if (contentType.includes("text/event-stream") || (!contentType.includes("application/json") && response.body)) {
        return await parseGeminiSseStream(response, {
          onNarrationChunk: input.onNarrationChunk,
          onActivity: armIdleTimer,
          signal: controller.signal,
        });
      }

      // Backward-compatible JSON response fallback (e.g. non-SSE proxy or JSON test double)
      const parsed = (await response.json()) as
        | RawGeminiGenerateContentResponse
        | RawGeminiGenerateContentResponse[];
      const chunks = Array.isArray(parsed) ? parsed : [parsed];
      const accumulator = createGeminiStreamAccumulator(input.onNarrationChunk);
      for (const chunk of chunks) {
        accumulator.pushChunk(chunk);
      }
      return accumulator.finalize();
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
      if (timer) clearTimeout(timer);
      input.signal?.removeEventListener("abort", onParentAbort);
    }
  }
}

interface GeminiStreamAccumulator {
  pushChunk(chunk: RawGeminiGenerateContentResponse): void;
  finalize(): RawGeminiGenerateContentResponse;
}

function createGeminiStreamAccumulator(
  onNarrationChunk?: (chunk: string) => void,
): GeminiStreamAccumulator {
  const aggregatedParts: GeminiPart[] = [];
  let responseId: string | undefined;
  let modelVersion: string | undefined;
  let finishReason: string | undefined;
  let finishMessage: string | undefined;
  let promptFeedback: RawGeminiGenerateContentResponse["promptFeedback"];
  let usageMetadata: RawGeminiGenerateContentResponse["usageMetadata"];

  return {
    pushChunk(chunk: RawGeminiGenerateContentResponse) {
      if (!chunk || typeof chunk !== "object") return;
      if (chunk.responseId) responseId = chunk.responseId;
      if (chunk.modelVersion) modelVersion = chunk.modelVersion;
      if (chunk.promptFeedback) promptFeedback = chunk.promptFeedback;
      if (chunk.usageMetadata) {
        usageMetadata = {
          promptTokenCount:
            chunk.usageMetadata.promptTokenCount ?? usageMetadata?.promptTokenCount,
          cachedContentTokenCount:
            chunk.usageMetadata.cachedContentTokenCount ??
            usageMetadata?.cachedContentTokenCount,
          candidatesTokenCount:
            chunk.usageMetadata.candidatesTokenCount ??
            usageMetadata?.candidatesTokenCount,
          totalTokenCount:
            chunk.usageMetadata.totalTokenCount ?? usageMetadata?.totalTokenCount,
        };
      }

      const candidate = chunk.candidates?.[0];
      if (!candidate) return;
      if (candidate.finishReason) finishReason = candidate.finishReason;
      if (candidate.finishMessage) finishMessage = candidate.finishMessage;

      const parts = candidate.content?.parts;
      if (!Array.isArray(parts)) return;

      for (const rawPart of parts) {
        if (!rawPart || typeof rawPart !== "object") continue;

        // Complete functionCall part: buffer intact, never emit raw JSON into narration chunks
        if (rawPart.functionCall && typeof rawPart.functionCall.name === "string") {
          const clonedCall: GeminiPart = structuredClone(rawPart);
          if (
            clonedCall.functionCall &&
            (clonedCall.functionCall.args === undefined ||
              clonedCall.functionCall.args === null ||
              typeof clonedCall.functionCall.args !== "object" ||
              Array.isArray(clonedCall.functionCall.args))
          ) {
            clonedCall.functionCall.args = {};
          }
          aggregatedParts.push(clonedCall);
          continue;
        }

        // Plain text or thought text part
        if (typeof rawPart.text === "string" && !rawPart.inlineData) {
          const isThought = Boolean(rawPart.thought);
          if (!isThought && rawPart.text.length > 0 && onNarrationChunk) {
            try {
              onNarrationChunk(rawPart.text);
            } catch {
              // Never break LLM stream parsing if UI callback throws
            }
          }

          const prev = aggregatedParts[aggregatedParts.length - 1];
          const canMergeIntoPrev =
            prev !== undefined &&
            typeof prev.text === "string" &&
            !prev.functionCall &&
            !prev.inlineData &&
            Boolean(prev.thought) === isThought &&
            !(prev.thoughtSignature && rawPart.thoughtSignature && prev.thoughtSignature !== rawPart.thoughtSignature);

          if (canMergeIntoPrev) {
            prev.text = `${prev.text}${rawPart.text}`;
            if (rawPart.thoughtSignature && !prev.thoughtSignature) {
              prev.thoughtSignature = rawPart.thoughtSignature;
            }
          } else {
            aggregatedParts.push(structuredClone(rawPart));
          }
          continue;
        }

        // Preserve any other part (inlineData, standalone thoughtSignature, etc.) unchanged
        aggregatedParts.push(structuredClone(rawPart));
      }
    },

    finalize(): RawGeminiGenerateContentResponse {
      return {
        ...(responseId ? { responseId } : {}),
        ...(modelVersion ? { modelVersion } : {}),
        ...(promptFeedback ? { promptFeedback } : {}),
        ...(usageMetadata ? { usageMetadata } : {}),
        candidates: [
          {
            content: {
              role: "model",
              parts: aggregatedParts,
            },
            ...(finishReason ? { finishReason } : {}),
            ...(finishMessage ? { finishMessage } : {}),
          },
        ],
      };
    },
  };
}

export async function parseGeminiSseStream(
  response: Pick<Response, "body" | "text">,
  options?: {
    onNarrationChunk?: (chunk: string) => void;
    onActivity?: () => void;
    signal?: AbortSignal;
  },
): Promise<RawGeminiGenerateContentResponse> {
  const accumulator = createGeminiStreamAccumulator(options?.onNarrationChunk);

  const processEventBlock = (rawBlock: string): void => {
    const dataLines: string[] = [];
    for (const rawLine of rawBlock.split("\n")) {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("data:")) {
        const value = line.slice(5);
        dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
      }
    }
    if (dataLines.length === 0) return;
    const payload = dataLines.join("\n").trim();
    if (!payload || payload === "[DONE]") return;
    try {
      const parsed = JSON.parse(payload) as
        | RawGeminiGenerateContentResponse
        | RawGeminiGenerateContentResponse[];
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          accumulator.pushChunk(item);
        }
      } else {
        accumulator.pushChunk(parsed);
      }
    } catch {
      // Ignore malformed/incomplete trailing keepalive frames
    }
  };

  if (!response.body) {
    const fullText = await response.text();
    const normalized = fullText.replace(/\r\n/g, "\n");
    if (normalized.trimStart().startsWith("{") || normalized.trimStart().startsWith("[")) {
      const parsed = JSON.parse(normalized) as
        | RawGeminiGenerateContentResponse
        | RawGeminiGenerateContentResponse[];
      for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
        accumulator.pushChunk(item);
      }
      return accumulator.finalize();
    }
    for (const block of normalized.split("\n\n")) {
      processEventBlock(block);
    }
    return accumulator.finalize();
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      if (options?.signal?.aborted) {
        throw new DOMException("Gemini stream aborted.", "AbortError");
      }
      const { value, done } = await reader.read();
      if (done) break;
      options?.onActivity?.();
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");

      let delimiterIdx = buffer.indexOf("\n\n");
      while (delimiterIdx !== -1) {
        const eventBlock = buffer.slice(0, delimiterIdx);
        buffer = buffer.slice(delimiterIdx + 2);
        processEventBlock(eventBlock);
        delimiterIdx = buffer.indexOf("\n\n");
      }
    }

    buffer += decoder.decode().replace(/\r\n/g, "\n");
    const trailing = buffer.trim();
    if (trailing) {
      if (trailing.startsWith("data:")) {
        processEventBlock(trailing);
      } else if (trailing.startsWith("{") || trailing.startsWith("[")) {
        try {
          const parsed = JSON.parse(trailing) as
            | RawGeminiGenerateContentResponse
            | RawGeminiGenerateContentResponse[];
          for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
            accumulator.pushChunk(item);
          }
        } catch {
          // ignore trailing non-JSON
        }
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore release errors
    }
  }

  return accumulator.finalize();
}

function modelAttemptedAny(
  totalAttemptsMade: number,
  lastError?: GroqProviderError,
): boolean {
  return totalAttemptsMade > 0 || lastError !== undefined;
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
