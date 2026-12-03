import type {
  AiChatMessage,
  AiChatRequest,
  AiChatResponse,
  AiModel,
  AiProvider,
  AiTermination,
  AiToolCall,
  AiToolChoice,
  AiUsage,
  ProviderCompatibilityMode,
  ProviderHealth,
} from "./ai-provider";
import { describeModelForDiscovery } from "./model-registry";
import { recordProviderMetric } from "./provider-metrics";
import {
  canAttemptProvider,
  computeJitteredBackoffMs,
  getProviderCircuitSnapshot,
  recordModelFailure,
  recordModelSuccess,
  recordProviderFailure,
  recordProviderSuccess,
  sleepWithAbort,
} from "./provider-resilience";
import {
  assertVisionCapabilityForMessages,
  normalizeToolCallsForTurn,
  StreamingToolCallAssembler,
} from "./tool-calling-compatibility";
import { parseRetryDelayMs } from "../keys/key-validator";
import {
  PROVIDER_DEFAULT_BASE_URLS,
  PROVIDER_DISPLAY_NAMES,
  validateProviderBaseUrl,
  type KeyVaultProvider,
} from "../keys/key-vault-crypto";
import {
  acquireKeyLease,
  getPlatformProviderKeyManager,
  resolveKeySource,
  UserKeysExhaustedError,
  type KeyManagerLike,
} from "../keys/user-key-pool";
import { redactSecrets, runWithRedactedSecrets } from "../lib/redact-secrets";

export type GroqProviderErrorCode =
  | "not_configured"
  | "invalid_configuration"
  | "rate_limited"
  | "timeout"
  | "context_limit"
  | "incomplete_response"
  | "model_unavailable"
  | "temporary_failure"
  | "provider_error"
  | "loop_detected"
  | "step_limit";

export class GroqProviderError extends Error {
  constructor(
    readonly code: GroqProviderErrorCode,
    message: string,
    readonly retryable = false,
    readonly httpStatus?: number,
    readonly providerDetail?: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "GroqProviderError";
  }
}

const DEFAULT_REQUEST_TIMEOUT_MS = 45_000;

export interface OpenAIProtocolAdapterOptions {
  providerId: Exclude<KeyVaultProvider, "gemini" | "anthropic">;
  models: AiModel[];
  keyManager?: KeyManagerLike;
  fetcher?: typeof fetch;
  requestTimeoutMs?: number;
  allowInsecureBaseUrlForTest?: boolean;
}

type OpenAICompletionChoice = {
  finish_reason?: unknown;
  message?: {
    content?: unknown;
    tool_calls?: unknown;
  };
  delta?: {
    content?: unknown;
    tool_calls?: unknown;
  };
};

type OpenAIUsagePayload = {
  prompt_tokens?: unknown;
  completion_tokens?: unknown;
  total_tokens?: unknown;
};

type OpenAICompletionResponse = {
  id?: string;
  model?: string;
  choices?: OpenAICompletionChoice[];
  usage?: OpenAIUsagePayload;
  x_groq?: { usage?: OpenAIUsagePayload };
  _keyId?: string;
  _keyLabel?: string;
};

export class OpenAIProtocolProvider implements AiProvider {
  readonly id: Exclude<KeyVaultProvider, "gemini" | "anthropic">;
  private readonly defaultKeyManager: KeyManagerLike;
  private readonly fetcher: typeof fetch;
  private readonly requestTimeoutMs: number;
  private readonly allowInsecureBaseUrlForTest: boolean;

  constructor(private readonly options: OpenAIProtocolAdapterOptions) {
    this.id = options.providerId;
    this.defaultKeyManager =
      options.keyManager ?? getPlatformProviderKeyManager(this.id);
    this.fetcher = options.fetcher ?? fetch;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.allowInsecureBaseUrlForTest = Boolean(options.allowInsecureBaseUrlForTest);
  }

  getModels(): AiModel[] {
    return this.options.models.map((model) => ({
      ...model,
      capabilities: [...model.capabilities],
      ...(model.capabilityClasses ? { capabilityClasses: [...model.capabilityClasses] } : {}),
    }));
  }

  healthCheck(): ProviderHealth {
    const status = this.defaultKeyManager.getStatus();
    const circuit = getProviderCircuitSnapshot(undefined, this.id);
    const displayName = PROVIDER_DISPLAY_NAMES[this.id];
    const openBlocked = circuit.circuitState === "open";
    return {
      available: status.available > 0 && !openBlocked,
      configured: status.configured > 0,
      circuitState: circuit.circuitState,
      message:
        status.configured === 0
          ? `No ${displayName} provider keys are configured.`
          : openBlocked
            ? `${displayName} circuit breaker is open while recovering from upstream failures.`
            : status.available > 0
              ? `${displayName} is configured and healthy.`
              : `All configured ${displayName} keys are temporarily unavailable.`,
    };
  }

  async chat(request: AiChatRequest): Promise<AiChatResponse> {
    const result = await this.requestWithFailover(request, false);
    return this.toResponse(result, request.model);
  }

  async stream(
    request: AiChatRequest,
    onToken: (token: string) => void,
  ): Promise<AiChatResponse> {
    const result = await this.requestWithFailover(request, true, onToken);
    return this.toResponse(result, request.model);
  }

  private resolveModelMeta(modelId: string): AiModel | undefined {
    const exact = this.options.models.find((m) => m.id === modelId || m.apiModelId === modelId);
    if (exact) return exact;
    const discovered = describeModelForDiscovery(this.id, modelId);
    return {
      id: discovered.id,
      displayName: discovered.label,
      provider: this.id,
      releaseStage: "stable",
      capabilities: ["chat"],
      contextWindow: discovered.contextWindow ?? null,
      maxOutputTokens: discovered.maxOutputTokens,
      enabled: true,
      recommended: false,
      supportsStreaming: discovered.supportsStreaming ?? true,
      supportsTools: discovered.supportsTools,
      supportsVision: discovered.supportsVision,
      supportsStructuredOutput: discovered.supportsStructuredOutput,
    };
  }

  private assertCapabilitiesSupported(request: AiChatRequest): AiModel | undefined {
    const meta = this.resolveModelMeta(request.model);
    assertVisionCapabilityForMessages({
      modelId: request.model,
      providerLabel: PROVIDER_DISPLAY_NAMES[this.id],
      supportsVision: meta?.supportsVision,
      messages: request.messages,
    });
    if (request.tools?.length && meta?.supportsTools !== true) {
      throw new GroqProviderError(
        "provider_error",
        `Model "${request.model}" on ${PROVIDER_DISPLAY_NAMES[this.id]} does not support tool/function calling.`,
        false,
        400,
      );
    }
    if (request.structuredOutput && meta?.supportsStructuredOutput === false) {
      throw new GroqProviderError(
        "provider_error",
        `Model "${request.model}" on ${PROVIDER_DISPLAY_NAMES[this.id]} does not support structured JSON outputs.`,
        false,
        400,
      );
    }
    return meta;
  }

  private resolveEndpointUrl(
    request: AiChatRequest,
    leaseBaseUrl?: string | null,
  ): string {
    const candidate = request.baseUrl ?? leaseBaseUrl ?? null;
    if (candidate) {
      const checked = validateProviderBaseUrl(candidate, {
        allowInsecureForTest:
          this.allowInsecureBaseUrlForTest || process.env.NODE_ENV === "test",
      });
      if (!checked.ok) {
        throw new GroqProviderError("invalid_configuration", checked.reason, false, 400);
      }
      if (checked.baseUrl) {
        return buildOpenAIChatCompletionsUrl(checked.baseUrl);
      }
    }
    return buildOpenAIChatCompletionsUrl(PROVIDER_DEFAULT_BASE_URLS[this.id]);
  }

  private async resolveActiveKeyManager(request: AiChatRequest): Promise<KeyManagerLike> {
    if (this.options.keyManager) {
      return this.options.keyManager;
    }
    return resolveKeySource(request.ownerId, this.id);
  }

  private async requestWithFailover(
    request: AiChatRequest,
    stream: boolean,
    onToken?: (token: string) => void,
  ): Promise<OpenAICompletionResponse> {
    if (request.signal?.aborted) {
      throw new DOMException(`${PROVIDER_DISPLAY_NAMES[this.id]} request was cancelled.`, "AbortError");
    }

    const modelMeta = this.assertCapabilitiesSupported(request);

    const circuit = canAttemptProvider(request.ownerId, this.id);
    if (!circuit.allowed) {
      throw new GroqProviderError(
        "temporary_failure",
        circuit.reason ??
          `${PROVIDER_DISPLAY_NAMES[this.id]} is temporarily isolated by its circuit breaker.`,
        true,
        503,
        undefined,
        circuit.openUntil ? Math.max(1_000, circuit.openUntil - Date.now()) : undefined,
      );
    }

    const activeKeyManager = await this.resolveActiveKeyManager(request);
    const configured = activeKeyManager.getStatus().configured;
    if (configured === 0) {
      if (activeKeyManager.isUserKeyPool) {
        throw new UserKeysExhaustedError();
      }
      throw new GroqProviderError(
        "not_configured",
        `${PROVIDER_DISPLAY_NAMES[this.id]} is not configured yet. Add an API key in Key Vault.`,
      );
    }

    const maxPoolAttempts = Math.min(
      Math.max(configured, 1),
      12,
      request.providerAttemptLimit == null
        ? 12
        : Math.max(1, Math.floor(request.providerAttemptLimit)),
    );
    // Allow up to 1 transient retry on a single-key pool when no other key exists
    const singleKeyRetryAllowance = configured === 1 && (request.providerAttemptLimit ?? 2) > 1 ? 1 : 0;
    const totalAttempts = maxPoolAttempts + singleKeyRetryAllowance;

    let lastError: GroqProviderError | undefined;
    let emitted = false;

    for (let attempt = 0; attempt < totalAttempts; attempt += 1) {
      if (request.signal?.aborted) {
        throw new DOMException(`${PROVIDER_DISPLAY_NAMES[this.id]} request was cancelled.`, "AbortError");
      }

      if (attempt > 0 && lastError?.retryable && configured === 1) {
        const delayMs = computeJitteredBackoffMs(attempt - 1, lastError.retryAfterMs, 250, 2_000);
        await sleepWithAbort(delayMs, request.signal);
      }

      const lease = await acquireKeyLease(activeKeyManager, request.model);
      if (!lease) break;

      const endpointUrl = this.resolveEndpointUrl(request, lease.baseUrl);
      const effectiveMode: ProviderCompatibilityMode =
        request.compatibilityMode ?? lease.compatibilityMode ?? "native";

      const startedAt = Date.now();
      let ttftMs: number | undefined;
      try {
        const result = await runWithRedactedSecrets([lease.secret], () =>
          this.performRequest(
            endpointUrl,
            lease.secret,
            effectiveMode,
            modelMeta,
            request,
            stream,
            (token) => {
              if (ttftMs === undefined) {
                ttftMs = Date.now() - startedAt;
              }
              emitted = true;
              onToken?.(redactSecrets(token, [lease.secret]));
            },
          ),
        );

        const durationMs = Date.now() - startedAt;
        const msg = result.choices?.[0]?.message;
        const content = typeof msg?.content === "string" ? msg.content : "";
        const toolCalls = normalizeOpenAIToolCalls(msg?.tool_calls, modelMeta);
        if (!content.trim() && toolCalls.length === 0) {
          throw new GroqProviderError(
            "incomplete_response",
            `${PROVIDER_DISPLAY_NAMES[this.id]} returned an empty response.`,
            true,
          );
        }

        const usage = result.usage ?? result.x_groq?.usage;
        const inputTokens = finiteInt(usage?.prompt_tokens);
        const outputTokens = finiteInt(usage?.completion_tokens);
        const totalTokens = finiteInt(usage?.total_tokens);
        activeKeyManager.markSuccess(
          lease.id,
          { category: "AVAILABLE" },
          request.model,
          totalTokens,
        );
        recordProviderSuccess(request.ownerId, this.id);
        recordModelSuccess(request.ownerId, this.id, request.model, {
          latencyMs: durationMs,
          ...(ttftMs !== undefined ? { ttftMs } : {}),
        });
        recordProviderMetric({
          provider: this.id,
          role: request.role,
          keySlot: lease.id,
          model: request.model,
          success: true,
          retryCount: attempt,
          approximateInputChars: request.messages.reduce((s, m) => s + (m.content?.length ?? 0), 0),
          approximateOutputChars: content.length,
          durationMs,
          ...(ttftMs !== undefined ? { ttftMs } : {}),
          ...(inputTokens !== undefined ? { inputTokens } : {}),
          ...(outputTokens !== undefined ? { outputTokens } : {}),
          toolCallsCount: toolCalls.length,
        });

        return {
          ...result,
          _keyId: lease.id,
          ...(lease.label ? { _keyLabel: lease.label } : {}),
        };
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") {
          throw error;
        }
        if (request.signal?.aborted) {
          throw new DOMException(`${PROVIDER_DISPLAY_NAMES[this.id]} request was cancelled.`, "AbortError");
        }
        lastError =
          error instanceof GroqProviderError
            ? error
            : new GroqProviderError(
                "temporary_failure",
                `${PROVIDER_DISPLAY_NAMES[this.id]} request failed.`,
                true,
              );

        const canRetryInlineSingleKey =
          configured === 1 &&
          attempt + 1 < totalAttempts &&
          !(stream && emitted) &&
          lastError.retryable &&
          (lastError.retryAfterMs == null || lastError.retryAfterMs <= 2_000);

        if (canRetryInlineSingleKey) {
          activeKeyManager.recordAttempt?.(lease.id, {
            category:
              lastError.code === "rate_limited"
                ? "RATE_LIMITED_429"
                : lastError.code === "timeout"
                  ? "TIMEOUT"
                  : "OTHER",
            httpStatus: lastError.httpStatus,
          });
        } else if (lastError.code === "rate_limited") {
          activeKeyManager.markRateLimited(
            lease.id,
            { category: "RATE_LIMITED_429", httpStatus: lastError.httpStatus },
            request.model,
            lastError.retryAfterMs,
          );
        } else if (lastError.code === "invalid_configuration") {
          activeKeyManager.markFailure(lease.id, true, {
            category: "INVALID_CREDENTIAL",
            httpStatus: lastError.httpStatus,
          });
        } else if (lastError.retryable) {
          activeKeyManager.markFailure(
            lease.id,
            false,
            {
              category: lastError.code === "timeout" ? "TIMEOUT" : "OTHER",
              httpStatus: lastError.httpStatus,
            },
            lastError.retryAfterMs,
          );
        }

        const keySpecific =
          lastError.code === "invalid_configuration" ||
          lastError.code === "rate_limited" ||
          lastError.retryable;

        if (!keySpecific || (stream && emitted)) {
          recordProviderFailure(request.ownerId, this.id, {
            code: lastError.code,
            message: lastError.message,
            rateLimited: lastError.code === "rate_limited",
            retryAfterMs: lastError.retryAfterMs,
          });
          recordModelFailure(request.ownerId, this.id, request.model, {
            code: lastError.code,
            message: lastError.message,
            rateLimited: lastError.code === "rate_limited",
            retryAfterMs: lastError.retryAfterMs,
            unavailable: lastError.code === "model_unavailable",
          });
          recordProviderMetric({
            provider: this.id,
            role: request.role,
            keySlot: lease.id,
            model: request.model,
            success: false,
            retryCount: attempt,
            rateLimited: lastError.code === "rate_limited",
            approximateInputChars: request.messages.reduce((s, m) => s + (m.content?.length ?? 0), 0),
            approximateOutputChars: 0,
            durationMs: Date.now() - startedAt,
          });
          throw lastError;
        }
      }
    }

    if (lastError) {
      recordProviderFailure(request.ownerId, this.id, {
        code: lastError.code,
        message: lastError.message,
        rateLimited: lastError.code === "rate_limited",
        retryAfterMs: lastError.retryAfterMs,
      });
      recordModelFailure(request.ownerId, this.id, request.model, {
        code: lastError.code,
        message: lastError.message,
        rateLimited: lastError.code === "rate_limited",
        retryAfterMs: lastError.retryAfterMs,
        unavailable: lastError.code === "model_unavailable",
      });
    } else {
      recordProviderFailure(request.ownerId, this.id, {
        code: "rate_limited",
        message: `${PROVIDER_DISPLAY_NAMES[this.id]} keys are cooling down or unavailable.`,
        rateLimited: true,
      });
      recordModelFailure(request.ownerId, this.id, request.model, {
        code: "rate_limited",
        message: `${PROVIDER_DISPLAY_NAMES[this.id]} keys are cooling down or unavailable.`,
        rateLimited: true,
      });
    }

    if (
      activeKeyManager.isUserKeyPool &&
      (!lastError ||
        lastError.code === "rate_limited" ||
        lastError.code === "invalid_configuration" ||
        activeKeyManager.getStatus().available === 0)
    ) {
      const nextAt = activeKeyManager.getNextAvailableAt?.(request.model);
      const retryAfterMs = nextAt ? Math.max(1_000, nextAt - Date.now()) : undefined;
      throw new UserKeysExhaustedError(undefined, retryAfterMs);
    }

    throw (
      lastError ??
      new GroqProviderError(
        "temporary_failure",
        `All configured ${PROVIDER_DISPLAY_NAMES[this.id]} keys are unavailable.`,
      )
    );
  }

  private async performRequest(
    endpointUrl: string,
    secret: string,
    _compatibilityMode: ProviderCompatibilityMode,
    modelMeta: AiModel | undefined,
    request: AiChatRequest,
    stream: boolean,
    onToken?: (token: string) => void,
  ): Promise<OpenAICompletionResponse> {
    const controller = new AbortController();
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.requestTimeoutMs);
    const abortHandler = () => controller.abort();
    request.signal?.addEventListener("abort", abortHandler, { once: true });

    const upstreamModel = modelMeta?.apiModelId ?? request.model;
    const isReasoningSeries =
      this.id === "openai" && /^(?:o\d(?:-|$)|gpt-5(?:\.\d)?(?:-|$))/i.test(upstreamModel);

    const body: Record<string, unknown> = {
      model: upstreamModel,
      messages: request.messages.map((m) => toOpenAIMessage(m)),
      stream,
    };

    if (stream && (this.id === "openai" || this.id === "groq")) {
      body.stream_options = { include_usage: true };
    }

    if (request.temperature != null && !isReasoningSeries) {
      body.temperature = request.temperature;
    }

    if (request.maxOutputTokens != null) {
      if (isReasoningSeries) {
        body.max_completion_tokens = request.maxOutputTokens;
      } else {
        body.max_tokens = request.maxOutputTokens;
      }
    }

    if (request.tools?.length) {
      body.tools = request.tools;
      if (request.toolChoice) {
        body.tool_choice = normalizeOpenAIToolChoice(request.toolChoice);
      }
      if (modelMeta?.supportsParallelTools === false && (this.id === "openai" || this.id === "groq")) {
        body.parallel_tool_calls = false;
      }
    }

    if (request.structuredOutput?.mimeType === "application/json") {
      body.response_format = request.structuredOutput.schema
        ? {
            type: "json_schema",
            json_schema: {
              name: "structured_output",
              strict: true,
              schema: request.structuredOutput.schema,
            },
          }
        : { type: "json_object" };
    }

    try {
      const response = await this.fetcher(endpointUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${secret}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        redirect: "error",
        signal: controller.signal,
      });

      if (!response.ok) {
        throw await this.toProviderError(response);
      }

      if (stream) {
        return await this.readStream(
          response,
          upstreamModel,
          onToken ?? (() => undefined),
          request.signal,
          () => timedOut,
        );
      }

      return (await response.json()) as OpenAICompletionResponse;
    } catch (error) {
      if (error instanceof GroqProviderError) throw error;
      if (request.signal?.aborted) {
        throw new DOMException(`${PROVIDER_DISPLAY_NAMES[this.id]} request was cancelled.`, "AbortError");
      }
      if (timedOut || (error instanceof DOMException && error.name === "AbortError")) {
        throw new GroqProviderError(
          "timeout",
          `${PROVIDER_DISPLAY_NAMES[this.id]} request timed out.`,
          true,
        );
      }
      throw new GroqProviderError(
        "temporary_failure",
        `${PROVIDER_DISPLAY_NAMES[this.id]} is temporarily unavailable.`,
        true,
      );
    } finally {
      clearTimeout(timeout);
      request.signal?.removeEventListener("abort", abortHandler);
    }
  }

  private async readStream(
    response: Response,
    fallbackModel: string,
    onToken: (token: string) => void,
    signal?: AbortSignal,
    hasTimedOut: () => boolean = () => false,
  ): Promise<OpenAICompletionResponse> {
    if (!response.body) {
      throw new GroqProviderError(
        "temporary_failure",
        `${PROVIDER_DISPLAY_NAMES[this.id]} returned no response stream.`,
        true,
      );
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const toolAssembler = new StreamingToolCallAssembler();
    let buffer = "";
    let id = `${this.id}-stream`;
    let model = fallbackModel;
    let content = "";
    let finishReason: string | undefined;
    let usage: OpenAIUsagePayload | undefined;

    const handleLine = (line: string) => {
      if (!line.startsWith("data:")) return;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") return;
      let chunk: OpenAICompletionResponse;
      try {
        chunk = JSON.parse(data) as OpenAICompletionResponse;
      } catch {
        return;
      }
      if (typeof chunk.id === "string" && chunk.id) id = chunk.id;
      if (typeof chunk.model === "string" && chunk.model) model = chunk.model;
      if (chunk.usage && typeof chunk.usage === "object") usage = chunk.usage;
      if (chunk.x_groq?.usage && typeof chunk.x_groq.usage === "object") {
        usage = chunk.x_groq.usage;
      }

      const choice = chunk.choices?.[0];
      if (typeof choice?.finish_reason === "string") {
        finishReason = choice.finish_reason;
      }
      const token = choice?.delta?.content;
      if (typeof token === "string" && token.length > 0) {
        content += token;
        onToken(token);
      }
      const deltas = choice?.delta?.tool_calls;
      if (Array.isArray(deltas)) {
        for (const item of deltas) {
          if (!item || typeof item !== "object") continue;
          const delta = item as Record<string, unknown>;
          const fn =
            delta.function && typeof delta.function === "object"
              ? (delta.function as Record<string, unknown>)
              : undefined;
          toolAssembler.pushDelta({
            index: typeof delta.index === "number" ? delta.index : 0,
            id: typeof delta.id === "string" ? delta.id : undefined,
            nameChunk: typeof fn?.name === "string" ? fn.name : undefined,
            argumentsChunk: typeof fn?.arguments === "string" ? fn.arguments : undefined,
          });
        }
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? "";
        for (const line of lines) handleLine(line);
      }
      buffer += decoder.decode();
      if (buffer) {
        for (const line of buffer.split(/\r?\n/)) handleLine(line);
      }
    } catch (error) {
      if (error instanceof GroqProviderError) throw error;
      if (signal?.aborted) {
        throw new DOMException(`${PROVIDER_DISPLAY_NAMES[this.id]} request was cancelled.`, "AbortError");
      }
      if (hasTimedOut()) {
        throw new GroqProviderError(
          "timeout",
          `${PROVIDER_DISPLAY_NAMES[this.id]} request timed out.`,
          true,
        );
      }
      throw new GroqProviderError(
        "temporary_failure",
        `${PROVIDER_DISPLAY_NAMES[this.id]} response stream failed.`,
        true,
      );
    } finally {
      reader.releaseLock();
    }

    const calls = toolAssembler.finalize({
      modelId: fallbackModel,
    });

    return {
      id,
      model,
      choices: [
        {
          finish_reason: finishReason,
          message: {
            content,
            ...(calls.length > 0 ? { tool_calls: calls } : {}),
          },
        },
      ],
      ...(usage ? { usage } : {}),
    };
  }

  private async toProviderError(response: Response): Promise<GroqProviderError> {
    const rawText = await response.text().catch(() => "");
    let detail = "";
    try {
      const body = JSON.parse(rawText) as {
        error?: { message?: string } | string;
        detail?: string;
        message?: string;
      };
      if (typeof body.error === "string") detail = body.error;
      else if (body.error && typeof body.error === "object" && typeof body.error.message === "string") {
        detail = body.error.message;
      } else if (typeof body.detail === "string") {
        detail = body.detail;
      } else if (typeof body.message === "string") {
        detail = body.message;
      } else {
        detail = rawText;
      }
    } catch {
      detail = rawText;
    }

    const safeDetail = redactSecrets(detail).slice(0, 240);
    const retryAfterMs = parseRetryDelayMs(response.headers, rawText);
    const label = PROVIDER_DISPLAY_NAMES[this.id];

    if (
      response.status === 401 ||
      response.status === 403 ||
      /API_KEY_INVALID|invalid_api_key|incorrect api key/i.test(rawText)
    ) {
      return new GroqProviderError(
        "invalid_configuration",
        `${label} authentication failed. Verify the API key in Key Vault.`,
        false,
        response.status,
        safeDetail,
      );
    }
    if (response.status === 404) {
      return new GroqProviderError(
        "model_unavailable",
        `The requested model is unavailable on ${label}.`,
        false,
        response.status,
        safeDetail,
      );
    }
    if (response.status === 429) {
      return new GroqProviderError(
        "rate_limited",
        `${label} is rate limited.`,
        true,
        response.status,
        safeDetail,
        retryAfterMs,
      );
    }
    if (
      response.status === 400 &&
      /(context|token|prompt).*(limit|length|too large)|maximum context/i.test(detail)
    ) {
      return new GroqProviderError(
        "context_limit",
        "The request exceeded the model context limit.",
        true,
        response.status,
        safeDetail,
      );
    }
    if (response.status >= 500) {
      return new GroqProviderError(
        "temporary_failure",
        `${label} is temporarily unavailable (HTTP ${response.status}).`,
        true,
        response.status,
        safeDetail,
      );
    }
    return new GroqProviderError(
      "provider_error",
      safeDetail
        ? `${label} rejected the request: ${safeDetail}`
        : `${label} rejected the request (HTTP ${response.status}).`,
      false,
      response.status,
      safeDetail,
    );
  }

  private toResponse(
    result: OpenAICompletionResponse,
    requestedModel: string,
  ): AiChatResponse {
    const choice = result.choices?.[0];
    const contentRaw = typeof choice?.message?.content === "string" ? choice.message.content : "";
    const toolCalls = normalizeOpenAIToolCalls(choice?.message?.tool_calls);
    const usage = toAiUsage(result.usage ?? result.x_groq?.usage);
    const finishReason =
      typeof choice?.finish_reason === "string" ? choice.finish_reason : undefined;
    const termination = toTermination(finishReason, contentRaw, toolCalls.length);

    return {
      id: result.id ?? `${this.id}-${Date.now()}`,
      model: result.model ?? requestedModel,
      requestedModel,
      effectiveModel: result.model ?? requestedModel,
      content: redactSecrets(contentRaw),
      provider: this.id,
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      ...(usage ? { usage } : {}),
      ...(termination ? { termination } : {}),
      ...(result._keyId ? { keyId: result._keyId } : {}),
      ...(result._keyLabel ? { keyLabel: result._keyLabel } : {}),
    };
  }
}

export function buildOpenAIChatCompletionsUrl(baseUrl: string): string {
  const clean = baseUrl.trim().replace(/\/+$/, "");
  if (/\/chat\/completions$/i.test(clean)) return clean;
  if (/\/(?:v1|openai\/v1|v1beta\/openai)$/i.test(clean)) {
    return `${clean}/chat/completions`;
  }
  return `${clean}/v1/chat/completions`;
}

function toOpenAIMessage(message: AiChatMessage): Record<string, unknown> {
  let content: unknown = message.content;

  if (Array.isArray(message.parts) && message.parts.length > 0) {
    const hasImage = message.parts.some(
      (part) => part.type === "image_base64" || part.type === "image_url",
    );
    if (hasImage) {
      content = message.parts.map((part) => {
        if (part.type === "text") {
          return { type: "text", text: part.text };
        }
        if (part.type === "image_base64") {
          const url = `data:${part.mimeType || "image/png"};base64,${part.data}`;
          return { type: "image_url", image_url: { url } };
        }
        return { type: "image_url", image_url: { url: part.imageUrl } };
      });
    } else {
      content = message.parts
        .map((part) => (part.type === "text" ? part.text : ""))
        .join("\n") || message.content;
    }
  }

  return {
    role: message.role,
    content: content ?? "",
    ...(message.name ? { name: message.name } : {}),
    ...(message.toolCallId ? { tool_call_id: message.toolCallId } : {}),
    ...(message.toolCalls?.length ? { tool_calls: message.toolCalls } : {}),
  };
}

function normalizeOpenAIToolChoice(choice: AiToolChoice): unknown {
  if (typeof choice === "string") return choice;
  return choice;
}

function normalizeOpenAIToolCalls(value: unknown, modelMeta?: AiModel): AiToolCall[] {
  if (!Array.isArray(value)) return [];
  const raw: Array<{ id?: string; name: string; arguments?: unknown }> = [];
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (!item || typeof item !== "object") continue;
    const call = item as Record<string, unknown>;
    const fn =
      call.function && typeof call.function === "object"
        ? (call.function as Record<string, unknown>)
        : undefined;
    if (!fn || typeof fn.name !== "string" || !fn.name.trim()) continue;
    raw.push({
      id: typeof call.id === "string" && call.id ? call.id : undefined,
      name: fn.name,
      arguments: fn.arguments,
    });
  }
  const normalized = normalizeToolCallsForTurn(raw, {
    supportsTools: modelMeta?.supportsTools,
    supportsParallelTools: modelMeta?.supportsParallelTools,
    modelId: modelMeta?.id,
    deduplicateExact: true,
  });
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

function finiteInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.floor(value))
    : undefined;
}

function toAiUsage(usage?: OpenAIUsagePayload): AiUsage | undefined {
  if (!usage) return undefined;
  const inputTokens = finiteInt(usage.prompt_tokens);
  const outputTokens = finiteInt(usage.completion_tokens);
  if (inputTokens === undefined || outputTokens === undefined) return undefined;
  const totalTokens = finiteInt(usage.total_tokens) ?? inputTokens + outputTokens;
  return { inputTokens, outputTokens, totalTokens, exact: true };
}

function toTermination(
  finishReason: string | undefined,
  content: string,
  toolCallCount: number,
): AiTermination | undefined {
  if (!finishReason && content.trim() === "" && toolCallCount === 0) {
    return { classification: "empty_response" };
  }
  if (!finishReason) {
    return { classification: "normal_completion" };
  }
  if (finishReason === "length") {
    return { classification: "max_tokens", finishReason };
  }
  if (finishReason === "content_filter") {
    return { classification: "safety_block", finishReason };
  }
  if (finishReason === "stop" || finishReason === "tool_calls" || finishReason === "function_call") {
    return { classification: "normal_completion", finishReason };
  }
  return { classification: "other", finishReason };
}
