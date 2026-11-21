import type {
  AiChatRequest,
  AiChatResponse,
  AiModel,
  AiProvider,
  ProviderHealth,
} from "./ai-provider";
import { groqKeyManager } from "./groq-key-manager";
import { parseRetryDelayMs } from "../keys/key-validator";
import {
  acquireKeyLease,
  resolveKeySource,
  UserKeysExhaustedError,
  type KeyManagerLike,
} from "../keys/user-key-pool";
import { redactSecrets, runWithRedactedSecrets } from "../lib/redact-secrets";

const GROQ_BASE_URL = "https://api.groq.com/openai/v1";
const REQUEST_TIMEOUT_MS = 45_000;

type GroqChoice = {
  message?: { content?: string };
  delta?: { content?: string };
};

type GroqResponse = {
  id?: string;
  model?: string;
  choices?: GroqChoice[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
  _keyId?: string;
  _keyLabel?: string;
};

export class GroqProvider implements AiProvider {
  readonly id = "groq" as const;
  constructor(
    private readonly models: AiModel[],
    private readonly keyManager: KeyManagerLike = groqKeyManager,
  ) {}

  getModels(): AiModel[] {
    return this.models.map((model) => ({
      ...model,
      capabilities: [...model.capabilities],
    }));
  }

  healthCheck(): ProviderHealth {
    const status = this.keyManager.getStatus();
    return {
      available: status.available > 0,
      configured: status.configured > 0,
      message:
        status.configured === 0
          ? "No Groq provider keys are configured."
          : status.available > 0
            ? "Groq is configured server-side."
            : "All configured Groq keys are temporarily unavailable.",
    };
  }

  async chat(request: AiChatRequest): Promise<AiChatResponse> {
    const result = await this.requestWithFailover(request, false);
    return this.toResponse(result);
  }

  async stream(
    request: AiChatRequest,
    onToken: (token: string) => void,
  ): Promise<AiChatResponse> {
    const result = await this.requestWithFailover(request, true, onToken);
    return this.toResponse(result);
  }

  private async requestWithFailover(
    request: AiChatRequest,
    stream: boolean,
    onToken?: (token: string) => void,
  ): Promise<GroqResponse> {
    const activeKeyManager =
      this.keyManager === groqKeyManager
        ? await resolveKeySource(request.ownerId, "groq")
        : this.keyManager;
    const configured = activeKeyManager.getStatus().configured;
    if (configured === 0) {
      if (activeKeyManager.isUserKeyPool) {
        throw new UserKeysExhaustedError();
      }
      throw new GroqProviderError(
        "not_configured",
        "The AI provider is not configured yet.",
      );
    }

    const attempts = Math.min(
      configured,
      12,
      request.providerAttemptLimit == null
        ? 12
        : Math.max(1, Math.floor(request.providerAttemptLimit)),
    );
    let lastError: GroqProviderError | undefined;
    let emitted = false;

    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (request.signal?.aborted) throw new DOMException("Groq request was cancelled.", "AbortError");
      const lease = await acquireKeyLease(activeKeyManager, request.model);
      if (!lease) break;
      try {
        const result = await runWithRedactedSecrets([lease.secret], () =>
          this.request(lease.secret, request, stream, (token) => {
            emitted = true;
            onToken?.(redactSecrets(token, [lease.secret]));
          }),
        );
        const content = result.choices?.[0]?.message?.content ?? "";
        if (!content.trim()) {
          throw new GroqProviderError(
            "incomplete_response",
            "The AI provider returned an incomplete response.",
            true,
          );
        }
        activeKeyManager.markSuccess(
          lease.id,
          { category: "AVAILABLE" },
          request.model,
          result.usage?.total_tokens,
        );
        return {
          ...result,
          _keyId: lease.id,
          ...(lease.label ? { _keyLabel: lease.label } : {}),
        };
      } catch (error) {
        if (request.signal?.aborted) throw new DOMException("Groq request was cancelled.", "AbortError");
        lastError =
          error instanceof GroqProviderError
            ? error
            : new GroqProviderError("temporary_failure", "Provider request failed.");

        if (lastError.code === "rate_limited") {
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
          activeKeyManager.markFailure(lease.id, false, {
            category: "OTHER",
            httpStatus: lastError.httpStatus,
          });
        }
        const keySpecific =
          lastError.code === "invalid_configuration" ||
          lastError.code === "rate_limited" ||
          lastError.retryable;
        if (!keySpecific || (stream && emitted)) {
          throw lastError;
        }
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

    throw (
      lastError ??
      new GroqProviderError("temporary_failure", "All configured provider keys are unavailable.")
    );
  }

  private async request(
    key: string,
    request: AiChatRequest,
    stream: boolean,
    onToken?: (token: string) => void,
  ): Promise<GroqResponse> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    const abortHandler = () => controller.abort();
    request.signal?.addEventListener("abort", abortHandler, { once: true });

    try {
      const response = await fetch(`${GROQ_BASE_URL}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: request.model,
          messages: request.messages,
          temperature: request.temperature ?? undefined,
          max_tokens: request.maxOutputTokens ?? undefined,
          stream,
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        throw await this.toProviderError(response);
      }

      if (stream) {
        return this.readStream(response, onToken ?? (() => undefined));
      }

      return (await response.json()) as GroqResponse;
    } catch (error) {
      if (error instanceof GroqProviderError) throw error;
      if (error instanceof DOMException && error.name === "AbortError") {
        throw new GroqProviderError("timeout", "The AI provider timed out.", true);
      }
      throw new GroqProviderError("temporary_failure", "The AI provider is temporarily unavailable.", true);
    } finally {
      clearTimeout(timeout);
      request.signal?.removeEventListener("abort", abortHandler);
    }
  }

  private async readStream(
    response: Response,
    onToken: (token: string) => void,
  ): Promise<GroqResponse> {
    if (!response.body) {
      throw new GroqProviderError("temporary_failure", "The provider returned no stream.");
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let id = "groq-stream";
    let model = "";
    let content = "";

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        if (!line.startsWith("data: ")) continue;
        const data = line.slice(6).trim();
        if (data === "[DONE]") continue;
        try {
          const chunk = JSON.parse(data) as GroqResponse;
          id = chunk.id ?? id;
          model = chunk.model ?? model;
          const token = chunk.choices?.[0]?.delta?.content ?? "";
          if (token) {
            content += token;
            onToken(token);
          }
        } catch {
          // Ignore incomplete provider frames; the next frame may complete them.
        }
      }
    }

    return { id, model, choices: [{ message: { content } }] };
  }

  private async toProviderError(response: Response): Promise<GroqProviderError> {
    const rawText = await response.text().catch(() => "");
    let detail = "";
    try {
      const body = JSON.parse(rawText) as { error?: { message?: string } };
      detail = body.error?.message ?? "";
    } catch {
      detail = rawText;
    }
    const safeDetail = redactSecrets(detail).slice(0, 240);
    const retryAfterMs = parseRetryDelayMs(response.headers, rawText);

    if (
      response.status === 401 ||
      response.status === 403 ||
      /API_KEY_INVALID|invalid_api_key/i.test(rawText)
    ) {
      return new GroqProviderError(
        "invalid_configuration",
        "The AI provider configuration is invalid.",
        false,
        response.status,
        safeDetail,
      );
    }
    if (response.status === 404) {
      return new GroqProviderError(
        "model_unavailable",
        "The selected model is unavailable.",
        false,
        response.status,
        safeDetail,
      );
    }
    if (response.status === 429) {
      return new GroqProviderError(
        "rate_limited",
        "The AI provider is rate limited.",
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
        "The AI provider is temporarily unavailable.",
        true,
        response.status,
        safeDetail,
      );
    }
    return new GroqProviderError(
      "provider_error",
      safeDetail ? `The AI provider rejected the request: ${safeDetail}` : "The AI provider rejected the request.",
      false,
      response.status,
      safeDetail,
    );
  }

  private toResponse(result: GroqResponse): AiChatResponse {
    return {
      id: result.id ?? `groq-${Date.now()}`,
      model: result.model ?? "unknown",
      content: redactSecrets(result.choices?.[0]?.message?.content ?? ""),
      provider: "groq",
      usage: result.usage && toUsage(result.usage.prompt_tokens, result.usage.completion_tokens, result.usage.total_tokens),
      ...(result._keyId ? { keyId: result._keyId } : {}),
      ...(result._keyLabel ? { keyLabel: result._keyLabel } : {}),
    };
  }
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