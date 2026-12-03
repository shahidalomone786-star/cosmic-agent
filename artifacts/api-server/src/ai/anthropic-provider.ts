import type {
  AiChatMessage,
  AiChatRequest,
  AiChatResponse,
  AiModel,
  AiProvider,
  AiTermination,
  AiToolCall,
  AiToolChoice,
  AiToolDefinition,
  AiUsage,
  ProviderHealth,
} from "./ai-provider";
import { GroqProviderError } from "./groq-provider";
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
  parseAndRecoverToolArguments,
} from "./tool-calling-compatibility";
import { parseRetryDelayMs } from "../keys/key-validator";
import {
  PROVIDER_DEFAULT_BASE_URLS,
  PROVIDER_DISPLAY_NAMES,
  validateProviderBaseUrl,
} from "../keys/key-vault-crypto";
import {
  acquireKeyLease,
  getPlatformProviderKeyManager,
  resolveKeySource,
  UserKeysExhaustedError,
  type KeyManagerLike,
} from "../keys/user-key-pool";
import { redactSecrets, runWithRedactedSecrets } from "../lib/redact-secrets";

const ANTHROPIC_API_VERSION = "2023-06-01";
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_TOKENS = 4_096;
const STRUCTURED_TOOL_NAME = "__structured_output";

type AnthropicContentBlock =
  | { type: "text"; text: string }
  | {
      type: "image";
      source:
        | { type: "base64"; media_type: string; data: string }
        | { type: "url"; url: string };
    }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content: string };

type AnthropicMessage = {
  role: "user" | "assistant";
  content: AnthropicContentBlock[];
};

type AnthropicResponse = {
  id?: string;
  model?: string;
  stop_reason?: string | null;
  content?: Array<{
    type?: string;
    text?: string;
    id?: string;
    name?: string;
    input?: unknown;
  }>;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
  };
  _keyId?: string;
  _keyLabel?: string;
};

export interface AnthropicProviderOptions {
  fetcher?: typeof fetch;
  requestTimeoutMs?: number;
  allowInsecureBaseUrlForTest?: boolean;
}

export class AnthropicProvider implements AiProvider {
  readonly id = "anthropic" as const;
  private readonly defaultKeyManager: KeyManagerLike;
  private readonly fetcher: typeof fetch;
  private readonly requestTimeoutMs: number;
  private readonly allowInsecureBaseUrlForTest: boolean;

  constructor(
    private readonly models: AiModel[],
    keyManager?: KeyManagerLike,
    options?: AnthropicProviderOptions,
  ) {
    this.defaultKeyManager =
      keyManager ?? getPlatformProviderKeyManager("anthropic");
    this.fetcher = options?.fetcher ?? fetch;
    this.requestTimeoutMs = options?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.allowInsecureBaseUrlForTest = Boolean(options?.allowInsecureBaseUrlForTest);
  }

  getModels(): AiModel[] {
    return this.models.map((model) => ({
      ...model,
      capabilities: [...model.capabilities],
      ...(model.capabilityClasses ? { capabilityClasses: [...model.capabilityClasses] } : {}),
    }));
  }

  healthCheck(): ProviderHealth {
    const status = this.defaultKeyManager.getStatus();
    const circuit = getProviderCircuitSnapshot(undefined, "anthropic");
    const openBlocked = circuit.circuitState === "open";
    return {
      available: status.available > 0 && !openBlocked,
      configured: status.configured > 0,
      circuitState: circuit.circuitState,
      message:
        status.configured === 0
          ? "No Anthropic Claude provider keys are configured."
          : openBlocked
            ? "Anthropic Claude circuit breaker is open while recovering from upstream failures."
            : status.available > 0
              ? "Anthropic Claude is configured and healthy."
              : "All configured Anthropic Claude keys are temporarily unavailable.",
    };
  }

  async chat(request: AiChatRequest): Promise<AiChatResponse> {
    const result = await this.requestWithFailover(request, false);
    return this.toResponse(result.response, request.model, result.usedStructuredTool);
  }

  async stream(
    request: AiChatRequest,
    onToken: (token: string) => void,
  ): Promise<AiChatResponse> {
    const result = await this.requestWithFailover(request, true, onToken);
    return this.toResponse(result.response, request.model, result.usedStructuredTool);
  }

  private resolveModelMeta(modelId: string): AiModel | undefined {
    const exact = this.models.find((m) => m.id === modelId || m.apiModelId === modelId);
    if (exact) return exact;
    const discovered = describeModelForDiscovery("anthropic", modelId);
    return {
      id: discovered.id,
      displayName: discovered.label,
      provider: "anthropic",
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
      providerLabel: PROVIDER_DISPLAY_NAMES.anthropic,
      supportsVision: meta?.supportsVision,
      messages: request.messages,
    });
    if (request.tools?.length && meta?.supportsTools !== true) {
      throw new GroqProviderError(
        "provider_error",
        `Model "${request.model}" on Anthropic Claude does not support tool calling.`,
        false,
        400,
      );
    }
    if (request.structuredOutput && meta?.supportsStructuredOutput === false) {
      throw new GroqProviderError(
        "provider_error",
        `Model "${request.model}" on Anthropic Claude does not support structured output.`,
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
        return buildAnthropicMessagesUrl(checked.baseUrl);
      }
    }
    return buildAnthropicMessagesUrl(PROVIDER_DEFAULT_BASE_URLS.anthropic);
  }

  private async requestWithFailover(
    request: AiChatRequest,
    stream: boolean,
    onToken?: (token: string) => void,
  ): Promise<{ response: AnthropicResponse; usedStructuredTool: boolean }> {
    if (request.signal?.aborted) {
      throw new DOMException("Anthropic Claude request was cancelled.", "AbortError");
    }

    const modelMeta = this.assertCapabilitiesSupported(request);

    const circuit = canAttemptProvider(request.ownerId, "anthropic");
    if (!circuit.allowed) {
      throw new GroqProviderError(
        "temporary_failure",
        circuit.reason ??
          "Anthropic Claude is temporarily isolated by its circuit breaker.",
        true,
        503,
        undefined,
        circuit.openUntil ? Math.max(1_000, circuit.openUntil - Date.now()) : undefined,
      );
    }

    const activeKeyManager = this.defaultKeyManager !== getPlatformProviderKeyManager("anthropic")
      ? this.defaultKeyManager
      : await resolveKeySource(request.ownerId, "anthropic");

    const configured = activeKeyManager.getStatus().configured;
    if (configured === 0) {
      if (activeKeyManager.isUserKeyPool) {
        throw new UserKeysExhaustedError();
      }
      throw new GroqProviderError(
        "not_configured",
        "Anthropic Claude is not configured yet. Add an API key in Key Vault.",
      );
    }

    const maxPoolAttempts = Math.min(
      Math.max(configured, 1),
      12,
      request.providerAttemptLimit == null
        ? 12
        : Math.max(1, Math.floor(request.providerAttemptLimit)),
    );
    const singleKeyRetryAllowance =
      configured === 1 && (request.providerAttemptLimit ?? 2) > 1 ? 1 : 0;
    const totalAttempts = maxPoolAttempts + singleKeyRetryAllowance;

    let lastError: GroqProviderError | undefined;
    let emitted = false;

    for (let attempt = 0; attempt < totalAttempts; attempt += 1) {
      if (request.signal?.aborted) {
        throw new DOMException("Anthropic Claude request was cancelled.", "AbortError");
      }

      if (attempt > 0 && lastError?.retryable && configured === 1) {
        const delayMs = computeJitteredBackoffMs(attempt - 1, lastError.retryAfterMs, 250, 2_000);
        await sleepWithAbort(delayMs, request.signal);
      }

      const lease = await acquireKeyLease(activeKeyManager, request.model);
      if (!lease) break;

      const endpointUrl = this.resolveEndpointUrl(request, lease.baseUrl);
      const useStructuredTool =
        request.structuredOutput?.mimeType === "application/json" &&
        (!request.tools || request.tools.length === 0) &&
        request.toolChoice !== "none";

      const startedAt = Date.now();
      let ttftMs: number | undefined;
      try {
        const response = await runWithRedactedSecrets([lease.secret], () =>
          this.performRequest(
            endpointUrl,
            lease.secret,
            modelMeta,
            request,
            useStructuredTool,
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
        const blocks = Array.isArray(response.content) ? response.content : [];
        if (blocks.length === 0) {
          throw new GroqProviderError(
            "incomplete_response",
            "Anthropic Claude returned an empty response.",
            true,
          );
        }

        const inputTokens = response.usage?.input_tokens ?? 0;
        const outputTokens = response.usage?.output_tokens ?? 0;
        const totalTokens = inputTokens + outputTokens;
        activeKeyManager.markSuccess(
          lease.id,
          { category: "AVAILABLE" },
          request.model,
          totalTokens > 0 ? totalTokens : undefined,
        );
        recordProviderSuccess(request.ownerId, "anthropic");
        recordModelSuccess(request.ownerId, "anthropic", request.model, {
          latencyMs: durationMs,
          ...(ttftMs !== undefined ? { ttftMs } : {}),
        });
        const toolCallsCount = blocks.filter((b) => b?.type === "tool_use" && b.name !== STRUCTURED_TOOL_NAME).length;
        const outputChars = blocks.reduce((sum, b) => sum + (typeof b?.text === "string" ? b.text.length : 0), 0);
        recordProviderMetric({
          provider: "anthropic",
          role: request.role,
          keySlot: lease.id,
          model: request.model,
          success: true,
          retryCount: attempt,
          approximateInputChars: request.messages.reduce((s, m) => s + (m.content?.length ?? 0), 0),
          approximateOutputChars: outputChars,
          durationMs,
          ...(ttftMs !== undefined ? { ttftMs } : {}),
          inputTokens,
          outputTokens,
          toolCallsCount,
        });

        return {
          response: {
            ...response,
            _keyId: lease.id,
            ...(lease.label ? { _keyLabel: lease.label } : {}),
          },
          usedStructuredTool: useStructuredTool,
        };
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") {
          throw error;
        }
        if (request.signal?.aborted) {
          throw new DOMException("Anthropic Claude request was cancelled.", "AbortError");
        }
        lastError =
          error instanceof GroqProviderError
            ? error
            : new GroqProviderError(
                "temporary_failure",
                "Anthropic Claude request failed.",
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
          recordProviderFailure(request.ownerId, "anthropic", {
            code: lastError.code,
            message: lastError.message,
            rateLimited: lastError.code === "rate_limited",
            retryAfterMs: lastError.retryAfterMs,
          });
          recordModelFailure(request.ownerId, "anthropic", request.model, {
            code: lastError.code,
            message: lastError.message,
            rateLimited: lastError.code === "rate_limited",
            retryAfterMs: lastError.retryAfterMs,
            unavailable: lastError.code === "model_unavailable",
          });
          recordProviderMetric({
            provider: "anthropic",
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
      recordProviderFailure(request.ownerId, "anthropic", {
        code: lastError.code,
        message: lastError.message,
        rateLimited: lastError.code === "rate_limited",
        retryAfterMs: lastError.retryAfterMs,
      });
      recordModelFailure(request.ownerId, "anthropic", request.model, {
        code: lastError.code,
        message: lastError.message,
        rateLimited: lastError.code === "rate_limited",
        retryAfterMs: lastError.retryAfterMs,
        unavailable: lastError.code === "model_unavailable",
      });
    } else {
      recordProviderFailure(request.ownerId, "anthropic", {
        code: "rate_limited",
        message: "Anthropic Claude keys are cooling down or unavailable.",
        rateLimited: true,
      });
      recordModelFailure(request.ownerId, "anthropic", request.model, {
        code: "rate_limited",
        message: "Anthropic Claude keys are cooling down or unavailable.",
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
        "All configured Anthropic Claude keys are unavailable.",
      )
    );
  }

  private async performRequest(
    endpointUrl: string,
    secret: string,
    modelMeta: AiModel | undefined,
    request: AiChatRequest,
    useStructuredTool: boolean,
    stream: boolean,
    onToken?: (token: string) => void,
  ): Promise<AnthropicResponse> {
    const controller = new AbortController();
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.requestTimeoutMs);
    const abortHandler = () => controller.abort();
    request.signal?.addEventListener("abort", abortHandler, { once: true });

    const upstreamModel = modelMeta?.apiModelId ?? request.model;
    const { system, messages } = buildAnthropicConversation(request.messages, request.structuredOutput && !useStructuredTool ? request.structuredOutput : undefined);

    const maxTokensRaw =
      request.maxOutputTokens ?? modelMeta?.maxOutputTokens ?? DEFAULT_MAX_TOKENS;
    const maxTokens = Math.max(1, Math.min(maxTokensRaw, modelMeta?.maxOutputTokens ?? 64_000));

    const body: Record<string, unknown> = {
      model: upstreamModel,
      max_tokens: maxTokens,
      messages,
      stream,
    };

    if (system) {
      body.system = system;
    }
    if (request.temperature != null) {
      body.temperature = Math.max(0, Math.min(1, request.temperature));
    }

    if (useStructuredTool) {
      body.tools = [
        {
          name: STRUCTURED_TOOL_NAME,
          description: "Emit the final structured JSON response matching the requested schema.",
          input_schema: request.structuredOutput?.schema ?? {
            type: "object",
            additionalProperties: true,
          },
        },
      ];
      body.tool_choice = { type: "tool", name: STRUCTURED_TOOL_NAME };
    } else if (request.tools?.length && request.toolChoice !== "none") {
      body.tools = request.tools.map(toAnthropicTool);
      if (request.toolChoice) {
        const mappedChoice = toAnthropicToolChoice(request.toolChoice);
        if (mappedChoice) body.tool_choice = mappedChoice;
      }
    }

    try {
      const response = await this.fetcher(endpointUrl, {
        method: "POST",
        headers: {
          "x-api-key": secret,
          "anthropic-version": ANTHROPIC_API_VERSION,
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
          useStructuredTool,
          onToken ?? (() => undefined),
          request.signal,
          () => timedOut,
        );
      }

      return (await response.json()) as AnthropicResponse;
    } catch (error) {
      if (error instanceof GroqProviderError) throw error;
      if (request.signal?.aborted) {
        throw new DOMException("Anthropic Claude request was cancelled.", "AbortError");
      }
      if (timedOut || (error instanceof DOMException && error.name === "AbortError")) {
        throw new GroqProviderError("timeout", "Anthropic Claude request timed out.", true);
      }
      throw new GroqProviderError(
        "temporary_failure",
        "Anthropic Claude is temporarily unavailable.",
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
    useStructuredTool: boolean,
    onToken: (token: string) => void,
    signal?: AbortSignal,
    hasTimedOut: () => boolean = () => false,
  ): Promise<AnthropicResponse> {
    if (!response.body) {
      throw new GroqProviderError(
        "temporary_failure",
        "Anthropic Claude returned no response stream.",
        true,
      );
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let currentEvent = "";
    let id = `anthropic-${Date.now()}`;
    let model = fallbackModel;
    let stopReason: string | null = null;
    let inputTokens: number | undefined;
    let outputTokens: number | undefined;

    const blocks = new Map<
      number,
      | { type: "text"; text: string }
      | { type: "tool_use"; id: string; name: string; partialJson: string }
    >();

    const handleFrame = (eventName: string, rawData: string) => {
      if (!rawData || rawData === "[DONE]") return;
      let data: Record<string, unknown>;
      try {
        data = JSON.parse(rawData) as Record<string, unknown>;
      } catch {
        return;
      }

      const type = (typeof data.type === "string" ? data.type : eventName) || "";
      if (type === "error") {
        const err =
          data.error && typeof data.error === "object"
            ? (data.error as { type?: string; message?: string })
            : undefined;
        const msg = redactSecrets(err?.message || "Anthropic stream error.");
        if (err?.type === "overloaded_error") {
          throw new GroqProviderError("temporary_failure", msg, true, 529);
        }
        if (err?.type === "rate_limit_error") {
          throw new GroqProviderError("rate_limited", msg, true, 429);
        }
        throw new GroqProviderError("provider_error", msg, false);
      }

      if (type === "message_start" && data.message && typeof data.message === "object") {
        const msg = data.message as {
          id?: unknown;
          model?: unknown;
          usage?: { input_tokens?: unknown };
        };
        if (typeof msg.id === "string" && msg.id) id = msg.id;
        if (typeof msg.model === "string" && msg.model) model = msg.model;
        if (typeof msg.usage?.input_tokens === "number") {
          inputTokens = msg.usage.input_tokens;
        }
        return;
      }

      if (type === "content_block_start") {
        const idx = typeof data.index === "number" ? data.index : 0;
        const block =
          data.content_block && typeof data.content_block === "object"
            ? (data.content_block as Record<string, unknown>)
            : undefined;
        if (block?.type === "tool_use") {
          blocks.set(idx, {
            type: "tool_use",
            id: typeof block.id === "string" ? block.id : `toolu-${idx}`,
            name: typeof block.name === "string" ? block.name : "",
            partialJson: "",
          });
        } else {
          blocks.set(idx, {
            type: "text",
            text: typeof block?.text === "string" ? block.text : "",
          });
          if (typeof block?.text === "string" && block.text) {
            onToken(block.text);
          }
        }
        return;
      }

      if (type === "content_block_delta") {
        const idx = typeof data.index === "number" ? data.index : 0;
        const delta =
          data.delta && typeof data.delta === "object"
            ? (data.delta as Record<string, unknown>)
            : undefined;
        const existing = blocks.get(idx);
        if (delta?.type === "text_delta" && typeof delta.text === "string") {
          if (existing?.type === "text") {
            existing.text += delta.text;
          } else {
            blocks.set(idx, { type: "text", text: delta.text });
          }
          if (delta.text) onToken(delta.text);
        } else if (
          delta?.type === "input_json_delta" &&
          typeof delta.partial_json === "string"
        ) {
          if (existing?.type === "tool_use") {
            existing.partialJson += delta.partial_json;
            if (useStructuredTool && existing.name === STRUCTURED_TOOL_NAME && delta.partial_json) {
              onToken(delta.partial_json);
            }
          }
        }
        return;
      }

      if (type === "message_delta") {
        const delta =
          data.delta && typeof data.delta === "object"
            ? (data.delta as Record<string, unknown>)
            : undefined;
        if (typeof delta?.stop_reason === "string") {
          stopReason = delta.stop_reason;
        }
        const usageObj =
          data.usage && typeof data.usage === "object"
            ? (data.usage as Record<string, unknown>)
            : undefined;
        if (typeof usageObj?.output_tokens === "number") {
          outputTokens = usageObj.output_tokens;
        }
      }
    };

    const processLine = (line: string) => {
      if (line.startsWith("event:")) {
        currentEvent = line.slice(6).trim();
        return;
      }
      if (line.startsWith("data:")) {
        const payload = line.slice(5).trim();
        handleFrame(currentEvent, payload);
        return;
      }
      if (!line.trim()) {
        currentEvent = "";
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? "";
        for (const line of lines) processLine(line);
      }
      buffer += decoder.decode();
      if (buffer) {
        for (const line of buffer.split(/\r?\n/)) processLine(line);
      }
    } catch (error) {
      if (error instanceof GroqProviderError) throw error;
      if (signal?.aborted) {
        throw new DOMException("Anthropic Claude request was cancelled.", "AbortError");
      }
      if (hasTimedOut()) {
        throw new GroqProviderError("timeout", "Anthropic Claude request timed out.", true);
      }
      throw new GroqProviderError(
        "temporary_failure",
        "Anthropic Claude response stream failed.",
        true,
      );
    } finally {
      reader.releaseLock();
    }

    const assembledBlocks = [...blocks.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, block]) => {
        if (block.type === "text") {
          return { type: "text", text: block.text };
        }
        const parsed = parseAndRecoverToolArguments(block.partialJson, block.name);
        return {
          type: "tool_use",
          id: block.id,
          name: block.name,
          input: parsed.args,
        };
      });

    return {
      id,
      model,
      stop_reason: stopReason,
      content: assembledBlocks,
      ...(inputTokens !== undefined || outputTokens !== undefined
        ? {
            usage: {
              input_tokens: inputTokens ?? 0,
              output_tokens: outputTokens ?? 0,
            },
          }
        : {}),
    };
  }

  private async toProviderError(response: Response): Promise<GroqProviderError> {
    const rawText = await response.text().catch(() => "");
    let detail = "";
    try {
      const body = JSON.parse(rawText) as {
        error?: { type?: string; message?: string };
      };
      detail = body.error?.message ?? rawText;
    } catch {
      detail = rawText;
    }

    const safeDetail = redactSecrets(detail).slice(0, 240);
    const retryAfterMs = parseRetryDelayMs(response.headers, rawText);
    const label = PROVIDER_DISPLAY_NAMES.anthropic;

    if (
      response.status === 401 ||
      response.status === 403 ||
      /invalid x-api-key|authentication_error/i.test(rawText)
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
      /(context|token|prompt).*(limit|length|too large)|prompt is too long/i.test(detail)
    ) {
      return new GroqProviderError(
        "context_limit",
        "The request exceeded the model context limit.",
        true,
        response.status,
        safeDetail,
      );
    }
    if (response.status === 529 || response.status >= 500) {
      return new GroqProviderError(
        "temporary_failure",
        response.status === 529
          ? `${label} is temporarily overloaded (HTTP 529).`
          : `${label} is temporarily unavailable (HTTP ${response.status}).`,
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
    result: AnthropicResponse,
    requestedModel: string,
    usedStructuredTool: boolean,
  ): AiChatResponse {
    const blocks = Array.isArray(result.content) ? result.content : [];
    const textParts: string[] = [];
    const rawToolUses: Array<{ id?: string; name: string; arguments?: unknown }> = [];
    let structuredPayload: string | undefined;

    for (let i = 0; i < blocks.length; i += 1) {
      const block = blocks[i];
      if (!block) continue;
      if (block.type === "text" && typeof block.text === "string") {
        textParts.push(block.text);
      } else if (block.type === "tool_use" && typeof block.name === "string") {
        if (usedStructuredTool && block.name === STRUCTURED_TOOL_NAME) {
          structuredPayload =
            typeof block.input === "string" ? block.input : JSON.stringify(block.input ?? {});
        } else {
          rawToolUses.push({
            id: typeof block.id === "string" && block.id ? block.id : `toolu-${i}`,
            name: block.name,
            arguments: block.input,
          });
        }
      }
    }

    const meta = this.resolveModelMeta(requestedModel);
    const normalized = normalizeToolCallsForTurn(rawToolUses, {
      supportsTools: meta?.supportsTools,
      supportsParallelTools: meta?.supportsParallelTools,
      modelId: requestedModel,
      deduplicateExact: true,
    });
    const toolCalls: AiToolCall[] = normalized.calls.map((c) => ({
      id: c.id,
      type: "function",
      function: {
        name: c.name,
        arguments: c.parseError
          ? JSON.stringify({ __parseError: c.parseError, __rawArguments: c.rawArguments })
          : c.serializedArguments,
      },
    }));

    const contentRaw = structuredPayload ?? textParts.join("");
    const usage = toAnthropicUsage(result.usage);
    const stopReason = result.stop_reason ?? undefined;
    const termination = toAnthropicTermination(stopReason, contentRaw, toolCalls.length);

    return {
      id: result.id ?? `anthropic-${Date.now()}`,
      model: result.model ?? requestedModel,
      requestedModel,
      effectiveModel: result.model ?? requestedModel,
      content: redactSecrets(contentRaw),
      provider: "anthropic",
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      ...(usage ? { usage } : {}),
      ...(termination ? { termination } : {}),
      ...(result._keyId ? { keyId: result._keyId } : {}),
      ...(result._keyLabel ? { keyLabel: result._keyLabel } : {}),
    };
  }
}

export function buildAnthropicMessagesUrl(baseUrl: string): string {
  const clean = baseUrl.trim().replace(/\/+$/, "");
  if (/\/messages$/i.test(clean)) return clean;
  if (/\/v1$/i.test(clean)) return `${clean}/messages`;
  return `${clean}/v1/messages`;
}

function toAnthropicTool(tool: AiToolDefinition): Record<string, unknown> {
  return {
    name: tool.function.name,
    ...(tool.function.description ? { description: tool.function.description } : {}),
    input_schema: tool.function.parameters ?? {
      type: "object",
      properties: {},
    },
  };
}

function toAnthropicToolChoice(choice: AiToolChoice): Record<string, unknown> | undefined {
  if (choice === "none") return undefined;
  if (choice === "auto") return { type: "auto" };
  if (choice === "required") return { type: "any" };
  return { type: "tool", name: choice.function.name };
}

function buildAnthropicConversation(
  messages: AiChatMessage[],
  structuredOutputFallback?: { mimeType: "application/json"; schema?: Record<string, unknown> },
): { system?: string; messages: AnthropicMessage[] } {
  const systemParts: string[] = [];
  const rawTurns: AnthropicMessage[] = [];

  for (const msg of messages) {
    if (msg.role === "system") {
      const text = msg.content.trim();
      if (text) systemParts.push(text);
      continue;
    }

    if (msg.role === "tool") {
      rawTurns.push({
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: msg.toolCallId || "tool_0",
            content: msg.content || "",
          },
        ],
      });
      continue;
    }

    if (msg.role === "assistant") {
      const blocks: AnthropicContentBlock[] = [];
      if (msg.content && msg.content.trim()) {
        blocks.push({ type: "text", text: msg.content });
      }
      if (Array.isArray(msg.toolCalls)) {
        for (const call of msg.toolCalls) {
          const parsed = parseAndRecoverToolArguments(call.function.arguments, call.function.name);
          blocks.push({
            type: "tool_use",
            id: call.id,
            name: call.function.name,
            input: parsed.args,
          });
        }
      }
      if (blocks.length === 0) {
        blocks.push({ type: "text", text: msg.content || "" });
      }
      rawTurns.push({ role: "assistant", content: blocks });
      continue;
    }

    // user role
    const blocks: AnthropicContentBlock[] = [];
    if (Array.isArray(msg.parts) && msg.parts.length > 0) {
      for (const part of msg.parts) {
        if (part.type === "text") {
          blocks.push({ type: "text", text: part.text });
        } else if (part.type === "image_base64") {
          blocks.push({
            type: "image",
            source: {
              type: "base64",
              media_type: part.mimeType || "image/png",
              data: part.data,
            },
          });
        } else if (part.type === "image_url") {
          const dataMatch = /^data:([^;]+);base64,(.+)$/i.exec(part.imageUrl);
          if (dataMatch && dataMatch[1] && dataMatch[2]) {
            blocks.push({
              type: "image",
              source: {
                type: "base64",
                media_type: dataMatch[1],
                data: dataMatch[2],
              },
            });
          } else {
            blocks.push({
              type: "image",
              source: {
                type: "url",
                url: part.imageUrl,
              },
            });
          }
        }
      }
    } else {
      blocks.push({ type: "text", text: msg.content || "" });
    }
    rawTurns.push({ role: "user", content: blocks });
  }

  if (structuredOutputFallback) {
    systemParts.push(
      structuredOutputFallback.schema
        ? `Respond strictly with valid JSON conforming to this JSON schema: ${JSON.stringify(structuredOutputFallback.schema)}`
        : "Respond strictly with valid JSON.",
    );
  }

  // Anthropic requires strictly alternating user/assistant turns
  const merged: AnthropicMessage[] = [];
  for (const turn of rawTurns) {
    const prev = merged[merged.length - 1];
    if (prev && prev.role === turn.role) {
      prev.content.push(...turn.content);
    } else {
      merged.push({ role: turn.role, content: [...turn.content] });
    }
  }

  return {
    ...(systemParts.length > 0 ? { system: systemParts.join("\n\n") } : {}),
    messages: merged,
  };
}

function toAnthropicUsage(usage?: {
  input_tokens?: number;
  output_tokens?: number;
}): AiUsage | undefined {
  if (!usage) return undefined;
  const inputTokens =
    typeof usage.input_tokens === "number" && Number.isFinite(usage.input_tokens)
      ? Math.max(0, Math.floor(usage.input_tokens))
      : undefined;
  const outputTokens =
    typeof usage.output_tokens === "number" && Number.isFinite(usage.output_tokens)
      ? Math.max(0, Math.floor(usage.output_tokens))
      : undefined;
  if (inputTokens === undefined || outputTokens === undefined) return undefined;
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    exact: true,
  };
}

function toAnthropicTermination(
  stopReason: string | undefined,
  content: string,
  toolCallCount: number,
): AiTermination | undefined {
  if (!stopReason && content.trim() === "" && toolCallCount === 0) {
    return { classification: "empty_response" };
  }
  if (!stopReason || stopReason === "end_turn" || stopReason === "tool_use" || stopReason === "stop_sequence") {
    return { classification: "normal_completion", ...(stopReason ? { finishReason: stopReason } : {}) };
  }
  if (stopReason === "max_tokens") {
    return { classification: "max_tokens", finishReason: stopReason };
  }
  return { classification: "other", finishReason: stopReason };
}
