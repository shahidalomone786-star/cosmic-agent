import {
  DEFAULT_WORKHORSE_MODEL_ID,
  GEMMA_4_TPM_SAFE_THRESHOLD,
  estimateGeminiPayloadTokens,
  getFreeCodingModel,
  getSameTierFallbackModels,
  sanitizeGenerationConfigForModel,
} from "@workspace/api-zod";
import type {
  AiChatRequest,
  AiChatResponse,
  AiTermination,
  AiModel,
  AiProvider,
  AiToolCall,
  ProviderHealth,
  AiRequestRole,
} from "./ai-provider";
import { GroqProviderError } from "./groq-provider";
import { geminiKeyManager } from "./gemini-key-manager";
import { describeModelForDiscovery, GEMINI_MODEL_ID } from "./model-registry";
import { logger } from "../lib/logger";
import { recordProviderMetric } from "./provider-metrics";
import { recordModelFailure, recordModelSuccess } from "./provider-resilience";
import {
  assertVisionCapabilityForMessages,
  normalizeToolCallsForTurn,
  parseAndRecoverToolArguments,
} from "./tool-calling-compatibility";
import type { KeyAttemptMetadata } from "./groq-key-manager";
import { parseRetryDelayMs } from "../keys/key-validator";
import {
  acquireKeyLease,
  resolveKeySource,
  UserKeysExhaustedError,
  type KeyManagerLike,
} from "../keys/user-key-pool";
import { redactSecrets, runWithRedactedSecrets } from "../lib/redact-secrets";

const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/models";
const REQUEST_TIMEOUT_MS = 45_000;
const MAX_ATTEMPTS = 12;
const DEFAULT_SINGLE_KEY_RETRY_LIMIT = 3;
const RETRY_BASE_DELAY_MS = 25;
const RETRY_MAX_DELAY_MS = 500;
const MAX_INLINE_RETRY_AFTER_MS = 2_000;

type GeminiResponse = {
  responseId?: string;
  modelVersion?: string;
  candidates?: Array<{
    content?: {
      parts?: Array<{
        text?: string;
        functionCall?: {
          id?: string;
          name?: string;
          args?: Record<string, unknown>;
        };
      }>;
    };
    finishReason?: string;
    finishMessage?: string;
  }>;
  promptFeedback?: { blockReason?: string };
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
  };
};

type ModelTransition = {
  fromModel: string;
  toModel: string;
  reason: string;
};

export interface PreparedGeminiChatRequest {
  requestedModel: string;
  effectiveModel: string;
  messages: AiChatRequest["messages"];
  compacted: boolean;
  modelEscalated?: ModelTransition;
}

export function compactMessagesForGemmaTpm(
  messages: AiChatRequest["messages"],
): AiChatRequest["messages"] {
  const systemMessages = messages.filter((m) => m.role === "system");
  const nonSystem = messages.filter((m) => m.role !== "system");
  if (nonSystem.length <= 1) {
    return messages.map((m) => ({
      ...m,
      content: m.role === "system" ? m.content.slice(0, 6_000) : m.content.slice(0, 24_000),
    }));
  }

  const latest = nonSystem[nonSystem.length - 1]!;
  const earlierCompacted = nonSystem.slice(Math.max(0, nonSystem.length - 3), -1).map((m) => ({
    ...m,
    content:
      m.content.length > 400
        ? `${m.content.slice(0, 400)}... [compacted for 16K TPM guard]`
        : m.content,
  }));

  return [...systemMessages, ...earlierCompacted, latest];
}

export function prepareGeminiChatRequest(request: AiChatRequest): PreparedGeminiChatRequest {
  const requestedSpec = getFreeCodingModel(request.model);
  const requestedModel = requestedSpec?.id ?? (request.model || GEMINI_MODEL_ID);
  let effectiveModel = requestedModel;
  let messages = request.messages;
  let compacted = false;
  let modelEscalated: ModelTransition | undefined;

  const isGemmaTpmLimited =
    (requestedSpec !== undefined && requestedSpec.tpm <= 16_000) ||
    requestedModel.toLowerCase().includes("gemma");

  if (isGemmaTpmLimited) {
    const estimateFor = (msgs: AiChatRequest["messages"]) => {
      const systemInstruction = msgs
        .filter((m) => m.role === "system")
        .map((m) => m.content)
        .join("\n\n");
      const contents = msgs
        .filter((m) => m.role !== "system")
        .map((m) => ({ role: m.role, parts: [{ text: m.content }] }));
      return estimateGeminiPayloadTokens({ systemInstruction, contents });
    };

    const initialTokens = estimateFor(messages);
    if (initialTokens > GEMMA_4_TPM_SAFE_THRESHOLD) {
      const compactedMsgs = compactMessagesForGemmaTpm(messages);
      const compactedTokens = estimateFor(compactedMsgs);
      if (compactedTokens <= GEMMA_4_TPM_SAFE_THRESHOLD) {
        messages = compactedMsgs;
        compacted = true;
      } else {
        effectiveModel = DEFAULT_WORKHORSE_MODEL_ID;
        messages = request.messages;
        modelEscalated = {
          fromModel: requestedModel,
          toModel: DEFAULT_WORKHORSE_MODEL_ID,
          reason: `Payload (~${compactedTokens} tokens) exceeds ${requestedSpec?.displayName ?? requestedModel} 16K TPM safe limit (${GEMMA_4_TPM_SAFE_THRESHOLD} tokens); escalated to ${DEFAULT_WORKHORSE_MODEL_ID}.`,
        };
      }
    }
  }

  return {
    requestedModel,
    effectiveModel,
    messages,
    compacted,
    ...(modelEscalated ? { modelEscalated } : {}),
  };
}

export class GeminiProvider implements AiProvider {
  readonly id = "gemini" as const;

  constructor(
    private readonly models: AiModel[],
    private readonly keyManager: KeyManagerLike = geminiKeyManager,
    private readonly options?: { fetcher?: typeof fetch },
  ) {}

  getModels(): AiModel[] {
    return this.models.map((model) => ({ ...model, capabilities: [...model.capabilities] }));
  }

  healthCheck(): ProviderHealth {
    const status = this.keyManager.getStatus();
    return {
      available: status.available > 0,
      configured: status.configured > 0,
      message: status.configured === 0
        ? "No Gemini provider keys are configured."
        : status.available > 0
          ? `Gemini is configured server-side (${status.loadedKeyCount} loaded, ${status.usableKeyCount} usable).`
          : `All configured Gemini keys are temporarily unavailable (${status.loadedKeyCount} loaded, ${status.usableKeyCount} usable).`,
    };
  }

  async chat(request: AiChatRequest): Promise<AiChatResponse> {
    const outcome = await this.requestWithFailover(request, false);
    return this.toResponse(outcome);
  }

  async stream(request: AiChatRequest, onToken: (token: string) => void): Promise<AiChatResponse> {
    const outcome = await this.requestWithFailover(request, true, onToken);
    return this.toResponse(outcome);
  }

  private async requestWithFailover(
    request: AiChatRequest,
    stream: boolean,
    onToken?: (token: string) => void,
  ): Promise<{
    result: GeminiResponse;
    requestedModel: string;
    effectiveModel: string;
    modelEscalated?: ModelTransition;
    modelFallback?: ModelTransition;
    keyId?: string;
    keyLabel?: string;
  }> {
    const requestedMeta =
      this.models.find((m) => m.id === request.model || m.apiModelId === request.model) ??
      describeModelForDiscovery("gemini", request.model);
    assertVisionCapabilityForMessages({
      modelId: request.model,
      providerLabel: "Gemini",
      supportsVision: requestedMeta.supportsVision,
      messages: request.messages,
    });
    if (request.tools?.length && requestedMeta.supportsTools === false) {
      throw new GroqProviderError(
        "provider_error",
        `Model "${request.model}" on Gemini does not support tool/function calling.`,
        false,
        400,
      );
    }

    const activeKeyManager =
      this.keyManager === geminiKeyManager
        ? await resolveKeySource(request.ownerId, "gemini")
        : this.keyManager;
    const configured = activeKeyManager.getStatus().configured;
    if (configured === 0) {
      if (activeKeyManager.isUserKeyPool) {
        throw new UserKeysExhaustedError();
      }
      throw new GroqProviderError("not_configured", "Gemini is not configured yet.");
    }

    const prepared = prepareGeminiChatRequest(request);
    const sameTierFallbacks =
      request.providerAttemptLimit == null
        ? getSameTierFallbackModels(prepared.effectiveModel).map((m) => m.id)
        : [];
    const candidateModels = [prepared.effectiveModel, ...sameTierFallbacks];

    let lastError: GroqProviderError | undefined;
    let emitted = false;
    let attemptsMade = 0;
    let rateLimited = false;
    const baseAttemptLimit =
      configured === 1 && request.providerAttemptLimit == null
        ? DEFAULT_SINGLE_KEY_RETRY_LIMIT
        : configured;
    const attemptLimit = Math.min(
      baseAttemptLimit,
      MAX_ATTEMPTS,
      request.providerAttemptLimit == null
        ? MAX_ATTEMPTS
        : Math.max(1, Math.floor(request.providerAttemptLimit)),
    );

    for (let modelIdx = 0; modelIdx < candidateModels.length; modelIdx += 1) {
      const candidateModelId = candidateModels[modelIdx]!;
      const apiModelId = getFreeCodingModel(candidateModelId)?.apiModelId ?? candidateModelId;
      let moveToNextModel = false;
      let modelAttempted = false;

      for (let attempt = 0; attempt < attemptLimit; attempt += 1) {
        if (request.signal?.aborted) throw new DOMException("Gemini request was cancelled.", "AbortError");
        const lease = await acquireKeyLease(activeKeyManager, candidateModelId);
        if (!lease) {
          moveToNextModel = true;
          break;
        }
        modelAttempted = true;
        attemptsMade += 1;
        const attemptStartedAt = Date.now();
        let ttftMs: number | undefined;
        try {
          const result = await runWithRedactedSecrets([lease.secret], () =>
            this.request(
              lease.secret,
              { ...request, model: apiModelId, messages: prepared.messages },
              candidateModelId,
              stream,
              (token) => {
                if (ttftMs === undefined) {
                  ttftMs = Date.now() - attemptStartedAt;
                }
                emitted = true;
                onToken?.(redactSecrets(token, [lease.secret]));
              },
            ),
          );
          const content = extractText(result);
          const toolCalls = extractToolCalls(result);
          if (!content.trim() && toolCalls.length === 0) {
            const termination = classifyTermination(result);
            if (termination.classification === "safety_block") {
              throw new GroqProviderError(
                "provider_error",
                `Gemini blocked response (${termination.blockReason ?? termination.finishReason ?? "SAFETY"}).`,
                false,
              );
            }
            throw new GroqProviderError("incomplete_response", "Gemini returned an incomplete response.", true);
          }
          const durationMs = Date.now() - attemptStartedAt;
          activeKeyManager.markSuccess(
            lease.id,
            { category: "AVAILABLE", durationMs },
            candidateModelId,
            result.usageMetadata?.totalTokenCount,
          );
          recordModelSuccess(request.ownerId, "gemini", candidateModelId, {
            latencyMs: durationMs,
            ...(ttftMs !== undefined ? { ttftMs } : {}),
          });
          logger.info({
            provider: "gemini",
            keySlot: lease.id,
            model: candidateModelId,
            status: 200,
            category: "AVAILABLE",
            durationMs,
            failoverResult: attempt === 0 && modelIdx === 0 ? "primary_succeeded" : "fallback_succeeded",
          }, "Gemini key attempt completed");
          recordProviderMetric({
            provider: "gemini",
            role: request.role as AiRequestRole | undefined,
            keySlot: lease.id,
            model: candidateModelId,
            success: true,
            retryCount: attempt,
            rateLimited,
            approximateInputChars: approximateRequestChars({ ...request, messages: prepared.messages }),
            approximateOutputChars: extractText(result).length,
            durationMs,
            ...(ttftMs !== undefined ? { ttftMs } : {}),
            ...(typeof result.usageMetadata?.promptTokenCount === "number"
              ? { inputTokens: result.usageMetadata.promptTokenCount }
              : {}),
            ...(typeof result.usageMetadata?.candidatesTokenCount === "number"
              ? { outputTokens: result.usageMetadata.candidatesTokenCount }
              : {}),
            toolCallsCount: toolCalls.length,
          });
          const modelFallback: ModelTransition | undefined =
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
            result,
            requestedModel: prepared.requestedModel,
            effectiveModel: candidateModelId,
            keyId: lease.id,
            ...(lease.label ? { keyLabel: lease.label } : {}),
            ...(prepared.modelEscalated ? { modelEscalated: prepared.modelEscalated } : {}),
            ...(modelFallback ? { modelFallback } : {}),
          };
        } catch (error) {
          lastError = error instanceof GroqProviderError
            ? error
            : new GroqProviderError("temporary_failure", "Gemini request failed.", true);
          const durationMs = Date.now() - attemptStartedAt;
          const metadata: KeyAttemptMetadata = {
            category: classifyGeminiKeyFailure(lastError),
            httpStatus: lastError.httpStatus,
            durationMs,
          };
          logger.warn({
            provider: "gemini",
            keySlot: lease.id,
            model: candidateModelId,
            status: lastError.httpStatus,
            category: metadata.category,
            durationMs,
            retryable: lastError.retryable,
            failoverResult: "trying_next_key",
          }, "Gemini key attempt failed");
          if (lastError.code === "invalid_configuration") {
            activeKeyManager.markFailure(lease.id, true, metadata);
            recordProviderMetric({
              provider: "gemini",
              role: request.role as AiRequestRole | undefined,
              keySlot: lease.id,
              success: false,
              retryCount: attempt,
              rateLimited: false,
              approximateInputChars: approximateRequestChars({ ...request, messages: prepared.messages }),
              approximateOutputChars: 0,
              durationMs,
            });
            if (configured <= 1 || attempt + 1 >= attemptLimit || (stream && emitted)) {
              throw lastError;
            }
            continue;
          }
          if (lastError.code === "model_unavailable") {
            activeKeyManager.recordAttempt?.(lease.id, metadata);
            recordModelFailure(request.ownerId, "gemini", candidateModelId, {
              code: lastError.code,
              message: lastError.message,
              rateLimited: false,
              retryAfterMs: lastError.retryAfterMs,
              unavailable: true,
            });
            moveToNextModel = true;
            break;
          }

          const hasInlineRetry = attempt + 1 < attemptLimit;
          const canRetryInlineSingleKey =
            configured === 1 &&
            hasInlineRetry &&
            !(stream && emitted) &&
            lastError.retryable &&
            (lastError.retryAfterMs == null || lastError.retryAfterMs <= MAX_INLINE_RETRY_AFTER_MS);

          if (canRetryInlineSingleKey) {
            if (lastError.code === "rate_limited") rateLimited = true;
            activeKeyManager.recordAttempt?.(lease.id, metadata);
          } else if (lastError.code === "rate_limited") {
            rateLimited = true;
            activeKeyManager.markRateLimited(
              lease.id,
              metadata,
              candidateModelId,
              lastError.retryAfterMs,
            );
          } else if (lastError.retryable) {
            activeKeyManager.markFailure(lease.id, false, metadata);
          } else {
            activeKeyManager.recordAttempt?.(lease.id, metadata);
          }
          recordProviderMetric({
            provider: "gemini",
            role: request.role as AiRequestRole | undefined,
            keySlot: lease.id,
            model: candidateModelId,
            success: false,
            retryCount: attempt,
            rateLimited: lastError.code === "rate_limited",
            approximateInputChars: approximateRequestChars({ ...request, messages: prepared.messages }),
            approximateOutputChars: 0,
            durationMs,
          });
          recordModelFailure(request.ownerId, "gemini", candidateModelId, {
            code: lastError.code,
            message: lastError.message,
            rateLimited: lastError.code === "rate_limited",
            retryAfterMs: lastError.retryAfterMs,
            unavailable: false,
          });
          const keySpecificFailure = lastError.code === "rate_limited"
            || lastError.retryable;
          if (!keySpecificFailure || (stream && emitted)) throw lastError;
          if (hasInlineRetry) {
            await waitForRetry(attempt, lastError.retryAfterMs, request.signal);
          }
        }
      }

      const allowSameTierFallback =
        !emitted &&
        (moveToNextModel ||
          lastError?.code === "rate_limited" ||
          lastError?.code === "model_unavailable" ||
          lastError?.code === "temporary_failure" ||
          !modelAttempted) &&
        modelIdx + 1 < candidateModels.length;

      if (!allowSameTierFallback) {
        break;
      }
    }

    if (
      activeKeyManager.isUserKeyPool &&
      (!lastError ||
        lastError.code === "rate_limited" ||
        lastError.code === "invalid_configuration" ||
        activeKeyManager.getStatus().available === 0)
    ) {
      throw new UserKeysExhaustedError();
    }

    const categories = [...new Set(
      activeKeyManager.getStatus().keys
        .filter((key) => key.lastFailureCategory)
        .map((key) => key.lastFailureCategory),
    )];
    const aggregateCode = categories.length === 1 && categories[0] === "RATE_LIMITED_429"
      ? "rate_limited"
      : lastError?.code === "invalid_configuration" && categories.every((category) => category === "UNAUTHORIZED" || category === "INVALID_CREDENTIAL")
        ? "invalid_configuration"
        : lastError?.code === "model_unavailable"
          ? "model_unavailable"
          : "temporary_failure";
    const detail = categories.length ? ` Categories: ${categories.join(", ")}.` : "";
    throw new GroqProviderError(
      aggregateCode,
      attemptsMade > 0
        ? `All configured Gemini keys failed safely after ${attemptsMade} attempt(s).${detail}`
        : "All configured Gemini keys are temporarily unavailable.",
      true,
      lastError?.httpStatus,
    );
  }

  private async request(
    key: string,
    request: AiChatRequest,
    logicalModelId: string,
    stream: boolean,
    onToken?: (token: string) => void,
  ): Promise<GeminiResponse> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    const abortHandler = () => controller.abort();
    request.signal?.addEventListener("abort", abortHandler, { once: true });
    try {
      const action = stream ? "streamGenerateContent?alt=sse" : "generateContent";
      const modelId = request.model || GEMINI_MODEL_ID;
      const endpoint = `${GEMINI_BASE_URL}/${encodeURIComponent(modelId)}:${action}`;
      const fetcher = this.options?.fetcher ?? fetch;
      const response = await fetcher(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "x-goog-api-key": key,
        },
        body: JSON.stringify(toGeminiBody(request, logicalModelId)),
        signal: controller.signal,
      });
      if (!response.ok) {
        const error = await this.toProviderError(response);
        logger.warn({
          provider: "gemini",
          model: modelId,
          status: response.status,
          classification: "provider_error",
          errorCode: error.code,
        }, "Gemini provider error");
        throw error;
      }
      const result = stream
        ? await this.readStream(response, onToken ?? (() => undefined), controller.signal)
        : await response.json() as GeminiResponse;
      const termination = classifyTermination(result);
      logger.info({
        provider: "gemini",
        model: modelId,
        status: response.status,
        classification: termination.classification,
        finishReason: termination.finishReason,
        finishMessage: termination.finishMessage,
        blockReason: termination.blockReason,
        promptTokenCount: result.usageMetadata?.promptTokenCount,
        candidatesTokenCount: result.usageMetadata?.candidatesTokenCount,
        totalTokenCount: result.usageMetadata?.totalTokenCount,
      }, "Gemini provider response");
      return result;
    } catch (error) {
      if (error instanceof GroqProviderError) throw error;
      if (request.signal?.aborted) {
        throw new DOMException("Gemini request was cancelled.", "AbortError");
      }
      if (error instanceof DOMException && error.name === "AbortError") {
        throw new GroqProviderError("timeout", "Gemini timed out.", true);
      }
      throw new GroqProviderError("temporary_failure", "Gemini is temporarily unavailable.", true);
    } finally {
      clearTimeout(timeout);
      request.signal?.removeEventListener("abort", abortHandler);
    }
  }

  private async readStream(
    response: Response,
    onToken: (token: string) => void,
    signal?: AbortSignal,
  ): Promise<GeminiResponse> {
    if (!response.body) throw new GroqProviderError("temporary_failure", "Gemini returned no stream.", true);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let content = "";
    let responseId: string | undefined;
    let modelVersion: string | undefined;
    let finishReason: string | undefined;
    let finishMessage: string | undefined;
    let blockReason: string | undefined;
    let usageMetadata: GeminiResponse["usageMetadata"] | undefined;

    const processLine = (rawLine: string) => {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (!line.startsWith("data:")) return;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") return;
      const parsed = parseJson(payload) as
        | (GeminiResponse & { error?: { code?: number; message?: string; status?: string } })
        | null;
      if (!parsed || typeof parsed !== "object") {
        throw new GroqProviderError("incomplete_response", "Gemini SSE stream contained malformed JSON.", true);
      }
      if (parsed.error && typeof parsed.error === "object") {
        throw classifySseErrorPayload(parsed.error);
      }
      responseId = parsed.responseId ?? responseId;
      modelVersion = parsed.modelVersion ?? modelVersion;
      if (parsed.promptFeedback?.blockReason) {
        blockReason = parsed.promptFeedback.blockReason;
      }
      if (parsed.usageMetadata) {
        usageMetadata = parsed.usageMetadata;
      }
      const candidate = parsed.candidates?.[0];
      if (candidate?.finishReason) finishReason = candidate.finishReason;
      if (candidate?.finishMessage) finishMessage = candidate.finishMessage;
      const token = extractText(parsed);
      if (token) {
        content += token;
        onToken(token);
      }
    };

    try {
      while (true) {
        if (signal?.aborted) {
          throw new DOMException("Gemini stream was cancelled.", "AbortError");
        }
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          processLine(line);
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) {
        for (const line of buffer.split("\n")) {
          processLine(line);
        }
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore reader lock release failures
      }
    }

    return {
      ...(responseId ? { responseId } : {}),
      ...(modelVersion ? { modelVersion } : {}),
      ...(blockReason ? { promptFeedback: { blockReason } } : {}),
      ...(usageMetadata ? { usageMetadata } : {}),
      candidates: [
        {
          content: { parts: [{ text: content }] },
          ...(finishReason ? { finishReason } : {}),
          ...(finishMessage ? { finishMessage } : {}),
        },
      ],
    };
  }

  private async toProviderError(response: Response): Promise<GroqProviderError> {
    const rawText = await response.text().catch(() => "");
    const body = parseJson(rawText) as { error?: { message?: string } } | null;
    const detail = body?.error?.message ?? rawText;
    const safeDetail = redactSecrets(detail).slice(0, 240);
    const retryAfterMs = parseRetryDelayMs(response.headers, rawText);
    if (
      response.status === 401 ||
      (response.status === 403 && !/(quota|rate limit|resource exhausted|capacity)/i.test(detail)) ||
      /API_KEY_INVALID|INVALID_API_KEY/i.test(rawText)
    ) {
      return new GroqProviderError("invalid_configuration", "Gemini provider configuration is invalid.", false, response.status, safeDetail);
    }
    if (response.status === 404) {
      return new GroqProviderError("model_unavailable", "The selected Gemini model is unavailable.", false, response.status, safeDetail);
    }
    if (response.status === 429 || (response.status === 403 && /(quota|rate limit|resource exhausted|capacity)/i.test(detail))) {
      return new GroqProviderError("rate_limited", "Gemini is rate limited.", true, response.status, safeDetail, retryAfterMs);
    }
    if (response.status === 408) return new GroqProviderError("temporary_failure", "Gemini is temporarily unavailable.", true, response.status, safeDetail);
    if (response.status >= 500) return new GroqProviderError("temporary_failure", "Gemini is temporarily unavailable.", true, response.status, safeDetail);
    if (response.status === 400 && /(context|token|prompt).*(limit|length|too large)|maximum context/i.test(detail)) {
      return new GroqProviderError("context_limit", "The request exceeded the model context limit.", true, response.status, safeDetail);
    }
    return new GroqProviderError("provider_error", "Gemini rejected the request.", false, response.status, safeDetail);
  }

  private toResponse(outcome: {
    result: GeminiResponse;
    requestedModel: string;
    effectiveModel: string;
    modelEscalated?: ModelTransition;
    modelFallback?: ModelTransition;
    keyId?: string;
    keyLabel?: string;
  }): AiChatResponse {
    const { result, requestedModel, effectiveModel, modelEscalated, modelFallback, keyId, keyLabel } = outcome;
    const toolCalls = extractToolCalls(result);
    return {
      id: result.responseId ?? `gemini-${Date.now()}`,
      model: result.modelVersion ?? effectiveModel,
      requestedModel,
      effectiveModel,
      ...(modelEscalated ? { modelEscalated } : {}),
      ...(modelFallback ? { modelFallback } : {}),
      content: redactSecrets(extractText(result)),
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      provider: "gemini",
      usage: result.usageMetadata && toUsage(
        result.usageMetadata.promptTokenCount,
        result.usageMetadata.candidatesTokenCount,
        result.usageMetadata.totalTokenCount,
      ),
      termination: classifyTermination(result),
      ...(keyId ? { keyId } : {}),
      ...(keyLabel ? { keyLabel } : {}),
    };
  }
}

function classifyGeminiKeyFailure(error: GroqProviderError): string {
  if (error.code === "rate_limited") return error.httpStatus === 429 ? "RATE_LIMITED_429" : "QUOTA_EXHAUSTED";
  if (error.code === "invalid_configuration") return error.httpStatus === 401 ? "UNAUTHORIZED" : "INVALID_CREDENTIAL";
  if (error.code === "model_unavailable") return "MODEL_UNAVAILABLE";
  if (error.code === "context_limit" || error.code === "incomplete_response") return "CONTEXT/BUDGET_REJECTED";
  if (error.code === "timeout") return "TIMEOUT";
  if (error.code === "temporary_failure") return error.httpStatus && error.httpStatus >= 500 ? "SERVER_ERROR" : "OTHER";
  return "OTHER";
}

function toUsage(inputTokens?: number, outputTokens?: number, totalTokens?: number) {
  if (![inputTokens, outputTokens, totalTokens].every((value) => Number.isFinite(value))) return undefined;
  return {
    inputTokens: Math.max(0, Math.floor(inputTokens!)),
    outputTokens: Math.max(0, Math.floor(outputTokens!)),
    totalTokens: Math.max(0, Math.floor(totalTokens!)),
    exact: true,
  };
}

export function toGeminiBody(request: AiChatRequest, logicalModelId?: string) {
  const system = request.messages.filter((message) => message.role === "system").map((message) => message.content).join("\n\n");
  const baseGenerationConfig: Record<string, unknown> = {
    ...(request.temperature == null ? {} : { temperature: request.temperature }),
    ...(request.maxOutputTokens == null ? {} : { maxOutputTokens: request.maxOutputTokens }),
    ...(request.structuredOutput?.mimeType ? { responseMimeType: request.structuredOutput.mimeType } : {}),
    ...(request.structuredOutput?.schema ? { responseSchema: request.structuredOutput.schema } : {}),
  };
  const generationConfig = sanitizeGenerationConfigForModel(
    logicalModelId || request.model || GEMINI_MODEL_ID,
    baseGenerationConfig,
    {
      ...(request.thinkingLevel ? { thinkingLevel: request.thinkingLevel } : {}),
      ...(request.thinkingBudget !== undefined ? { thinkingBudget: request.thinkingBudget } : {}),
    },
  );
  const contents = request.messages
    .filter((message) => message.role !== "system")
    .map((message) => {
      if (message.role === "tool") {
        let parsedResp: Record<string, unknown>;
        try {
          const parsed = JSON.parse(message.content || "{}") as unknown;
          parsedResp =
            parsed && typeof parsed === "object" && !Array.isArray(parsed)
              ? (parsed as Record<string, unknown>)
              : { result: parsed };
        } catch {
          parsedResp = { result: message.content };
        }
        return {
          role: "user",
          parts: [
            {
              functionResponse: {
                ...(message.toolCallId ? { id: message.toolCallId } : {}),
                name: message.name || "tool",
                response: parsedResp,
              },
            },
          ],
        };
      }

      const parts: Array<Record<string, unknown>> = [];
      if (Array.isArray(message.parts) && message.parts.length > 0) {
        for (const p of message.parts) {
          if (p.type === "text" && p.text) {
            parts.push({ text: p.text });
          } else if (p.type === "image_base64") {
            parts.push({
              inlineData: {
                mimeType: p.mimeType || "image/png",
                data: p.data,
              },
            });
          } else if (p.type === "image_url") {
            const match = /^data:([^;]+);base64,(.+)$/i.exec(p.imageUrl);
            if (match && match[1] && match[2]) {
              parts.push({
                inlineData: {
                  mimeType: match[1],
                  data: match[2],
                },
              });
            } else {
              parts.push({
                fileData: {
                  mimeType: p.mimeType || "image/png",
                  fileUri: p.imageUrl,
                },
              });
            }
          }
        }
      } else if (message.content) {
        parts.push({ text: message.content });
      }

      if (message.role === "assistant" && Array.isArray(message.toolCalls)) {
        for (const call of message.toolCalls) {
          const parsed = parseAndRecoverToolArguments(call.function.arguments, call.function.name);
          parts.push({
            functionCall: {
              ...(call.id ? { id: call.id } : {}),
              name: call.function.name,
              args: parsed.args,
            },
          });
        }
      }

      if (parts.length === 0) {
        parts.push({ text: message.content || "" });
      }

      return {
        role: message.role === "assistant" ? "model" : "user",
        parts,
      };
    });

  return {
    ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
    contents,
    ...(request.tools?.length
      ? {
          tools: [
            {
              functionDeclarations: request.tools.map((t) => ({
                name: t.function.name,
                ...(t.function.description ? { description: t.function.description } : {}),
                ...(t.function.parameters ? { parameters: t.function.parameters } : {}),
              })),
            },
          ],
        }
      : {}),
    generationConfig: generationConfig ?? {},
  };
}

function extractText(response: GeminiResponse): string {
  return response.candidates?.[0]?.content?.parts?.map((part) => part.text ?? "").join("") ?? "";
}

function extractToolCalls(response: GeminiResponse): AiToolCall[] {
  const parts = response.candidates?.[0]?.content?.parts ?? [];
  const raw: Array<{ id?: string; name: string; arguments?: unknown }> = [];
  for (let i = 0; i < parts.length; i += 1) {
    const fc = parts[i]?.functionCall;
    if (!fc?.name) continue;
    raw.push({
      id: fc.id?.trim() || `gemini_call_${i + 1}`,
      name: fc.name,
      arguments: fc.args ?? {},
    });
  }
  const normalized = normalizeToolCallsForTurn(raw, { deduplicateExact: true });
  return normalized.calls.map((c) => ({
    id: c.id,
    type: "function",
    function: {
      name: c.name,
      arguments: c.parseError
        ? JSON.stringify({ __parseError: c.parseError, __rawArguments: c.rawArguments })
        : c.serializedArguments,
    },
  }));
}

function classifyTermination(response: GeminiResponse): AiTermination {
  const candidate = response.candidates?.[0];
  const finishReason = candidate?.finishReason;
  const finishMessage = candidate?.finishMessage;
  const blockReason = response.promptFeedback?.blockReason;
  const content = extractText(response).trim();
  const hasToolCalls = extractToolCalls(response).length > 0;
  const details = {
    ...(finishReason ? { finishReason } : {}),
    ...(finishMessage ? { finishMessage } : {}),
    ...(blockReason ? { blockReason } : {}),
  };
  if (blockReason || ["SAFETY", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII"].includes(finishReason ?? "")) {
    return { classification: "safety_block", ...details };
  }
  if (finishReason === "MAX_TOKENS") {
    return { classification: "max_tokens", ...details };
  }
  if (!content && !hasToolCalls) {
    return { classification: "empty_response", ...details };
  }
  if (finishReason === "STOP") {
    return { classification: "normal_completion", ...details };
  }
  return { classification: "other", ...details };
}

function parseJson(value: string): unknown {
  try { return JSON.parse(value); } catch { return null; }
}

function approximateRequestChars(request: AiChatRequest): number {
  return request.messages.reduce((total, message) => total + message.content.length, 0);
}

function classifySseErrorPayload(errorPayload: {
  code?: number;
  message?: string;
  status?: string;
}): GroqProviderError {
  const status = typeof errorPayload.code === "number" ? errorPayload.code : 500;
  const rawMessage = typeof errorPayload.message === "string" ? errorPayload.message : "Gemini stream failed.";
  const safeDetail = redactSecrets(rawMessage).slice(0, 240);
  if (
    status === 401 ||
    (status === 403 && !/(quota|rate limit|resource exhausted|capacity)/i.test(rawMessage)) ||
    /API_KEY_INVALID|INVALID_API_KEY/i.test(rawMessage)
  ) {
    return new GroqProviderError("invalid_configuration", "Gemini provider configuration is invalid.", false, status, safeDetail);
  }
  if (status === 404) {
    return new GroqProviderError("model_unavailable", "The selected Gemini model is unavailable.", false, status, safeDetail);
  }
  if (status === 429 || (status === 403 && /(quota|rate limit|resource exhausted|capacity)/i.test(rawMessage))) {
    return new GroqProviderError("rate_limited", "Gemini is rate limited.", true, status, safeDetail);
  }
  if (status >= 500 || status === 408) {
    return new GroqProviderError("temporary_failure", "Gemini is temporarily unavailable.", true, status, safeDetail);
  }
  return new GroqProviderError("provider_error", "Gemini rejected the request.", false, status, safeDetail);
}

async function waitForRetry(
  attempt: number,
  retryAfterMs?: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    throw new DOMException("Gemini request was cancelled.", "AbortError");
  }
  const exp = Math.min(RETRY_MAX_DELAY_MS, RETRY_BASE_DELAY_MS * (2 ** attempt));
  const delay =
    typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0
      ? Math.min(MAX_INLINE_RETRY_AFTER_MS, Math.max(exp, Math.floor(retryAfterMs)))
      : exp;
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Gemini request was cancelled.", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delay);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}