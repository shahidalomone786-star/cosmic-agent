import type {
  AiChatMessage,
  AiChatRequest,
  AiChatResponse,
  AiModel,
  AiProvider,
  AiToolCall,
  ProviderHealth,
} from "./ai-provider";
import { GroqProviderError } from "./groq-provider";
import { recordProviderMetric } from "./provider-metrics";

const DEFAULT_CATALOG_TTL_MS = 5 * 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 45_000;
const MAX_MANUAL_MODEL_IDS = 200;

export type GatewayProviderId = "freellmapi" | "omniroute";
type GatewayEnvironment = Readonly<Record<string, string | undefined>>;

type GatewayProviderOptions = {
  id: GatewayProviderId;
  displayName: string;
  baseUrlEnv: string;
  apiKeyEnv: string;
  modelIdsEnv: string;
  authModeEnv?: string;
  env?: GatewayEnvironment;
  fetcher?: typeof fetch;
  now?: () => number;
  catalogTtlMs?: number;
  requestTimeoutMs?: number;
};

type GatewayConfig = {
  baseUrl?: string;
  apiKey?: string;
  authMode: "bearer" | "x-api-key" | "none";
  manualModelIds: string[];
  configurationError?: string;
};

type OpenAIModelRecord = {
  id?: unknown;
  name?: unknown;
  context_length?: unknown;
  context_window?: unknown;
  contextWindow?: unknown;
  capabilities?: unknown;
  release_stage?: unknown;
  preview?: unknown;
};

type OpenAIResponse = {
  id?: unknown;
  model?: unknown;
  choices?: Array<{
    finish_reason?: unknown;
    message?: {
      content?: unknown;
      tool_calls?: unknown;
    };
    delta?: {
      content?: unknown;
      tool_calls?: unknown;
    };
  }>;
  usage?: {
    prompt_tokens?: unknown;
    completion_tokens?: unknown;
    total_tokens?: unknown;
  };
};

type AccumulatedToolCall = {
  id: string;
  name: string;
  arguments: string;
};

export function gatewayProviderIdForModel(modelId: string): GatewayProviderId | undefined {
  if (modelId.startsWith("freellmapi::")) return "freellmapi";
  if (modelId.startsWith("omniroute::")) return "omniroute";
  return undefined;
}

export class OpenAICompatibleGatewayProvider implements AiProvider {
  readonly id: GatewayProviderId;
  private catalog: AiModel[] = [];
  private lastCheckedAt: number | null = null;
  private catalogRefresh?: Promise<void>;
  private health: ProviderHealth;

  constructor(private readonly options: GatewayProviderOptions) {
    this.id = options.id;
    this.health = {
      configured: false,
      available: false,
      message: `${options.displayName} is not configured.`,
    };
    this.reconcileInitialConfiguration();
  }

  getModels(): AiModel[] {
    return this.catalog.map((model) => ({
      ...model,
      capabilities: [...model.capabilities],
      ...(model.capabilityClasses ? { capabilityClasses: [...model.capabilityClasses] } : {}),
    }));
  }

  healthCheck(): ProviderHealth {
    const config = this.readConfig();
    if (config.configurationError) {
      return {
        configured: false,
        available: false,
        message: config.configurationError,
      };
    }
    return { ...this.health };
  }

  getGatewayStatus() {
    const health = this.healthCheck();
    return {
      provider: this.id,
      displayName: this.options.displayName,
      configured: health.configured,
      available: health.available,
      message: health.message,
      modelCount: this.catalog.length,
      lastCheckedAt: this.lastCheckedAt,
    };
  }

  async refreshModels(force = false): Promise<void> {
    const config = this.readConfig();
    if (config.configurationError || !config.baseUrl) {
      this.catalog = [];
      this.health = {
        configured: false,
        available: false,
        message: config.configurationError ?? `${this.options.displayName} is not configured.`,
      };
      this.lastCheckedAt = this.now();
      return;
    }

    if (this.catalogRefresh) {
      await this.catalogRefresh;
      return;
    }
    if (
      !force
      && this.lastCheckedAt !== null
      && this.now() - this.lastCheckedAt < (this.options.catalogTtlMs ?? DEFAULT_CATALOG_TTL_MS)
    ) {
      return;
    }

    this.catalogRefresh = this.discoverModels(config);
    try {
      await this.catalogRefresh;
    } finally {
      this.catalogRefresh = undefined;
    }
  }

  async chat(request: AiChatRequest): Promise<AiChatResponse> {
    return this.withTelemetry(request, async () => {
      const result = await this.complete(request, false);
      return this.toResponse(result, request.model);
    });
  }

  async stream(
    request: AiChatRequest,
    onToken: (token: string) => void,
  ): Promise<AiChatResponse> {
    return this.withTelemetry(request, async () => {
      const result = await this.complete(request, true, onToken);
      return this.toResponse(result, request.model);
    });
  }

  private async withTelemetry(
    request: AiChatRequest,
    invoke: () => Promise<AiChatResponse>,
  ): Promise<AiChatResponse> {
    const startedAt = this.now();
    const inputChars = request.messages.reduce((total, message) => total + message.content.length, 0);
    const selectedModel = this.safeModelForRequest(request.model);
    try {
      const response = await invoke();
      recordProviderMetric({
        provider: this.id,
        ...(response.model ? { model: response.model } : {}),
        role: request.role,
        keySlot: "gateway",
        success: true,
        retryCount: 0,
        approximateInputChars: inputChars,
        approximateOutputChars: response.content.length + JSON.stringify(response.toolCalls ?? []).length,
        durationMs: this.now() - startedAt,
      });
      return response;
    } catch (error) {
      recordProviderMetric({
        provider: this.id,
        ...(selectedModel ? { model: selectedModel } : {}),
        role: request.role,
        keySlot: "gateway",
        success: false,
        retryCount: 0,
        rateLimited: error instanceof GroqProviderError && error.code === "rate_limited",
        approximateInputChars: inputChars,
        approximateOutputChars: 0,
        durationMs: this.now() - startedAt,
      });
      throw error;
    }
  }

  private async discoverModels(config: GatewayConfig): Promise<void> {
    const sensitiveValues = this.sensitiveValues(config);
    const manualModels = this.manualModels(config.manualModelIds, sensitiveValues);
    const previousCatalog = this.catalog;
    const controller = new AbortController();
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, Math.min(this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS, 15_000));

    try {
      const response = await this.fetcher()(this.endpoint(config.baseUrl!, "models"), {
        method: "GET",
        headers: this.headers(config),
        redirect: "error",
        signal: controller.signal,
      });
      if (!response.ok) {
        this.applyDiscoveryFailure(response.status, manualModels, previousCatalog);
        return;
      }
      const payload: unknown = await response.json();
      const discovered = this.normalizeModels(payload, sensitiveValues);
      this.catalog = discovered.length ? discovered : manualModels;
      this.lastCheckedAt = this.now();
      this.health = {
        configured: true,
        available: this.catalog.length > 0,
        message: discovered.length
          ? `${this.options.displayName} is connected; ${discovered.length} models discovered.`
          : manualModels.length
            ? `${this.options.displayName} returned no models; using the configured manual model IDs.`
            : `${this.options.displayName} returned an empty model catalog. Add explicit model IDs if discovery is unavailable.`,
      };
    } catch {
      const message = timedOut
        ? `${this.options.displayName} model discovery timed out.`
        : `${this.options.displayName} model discovery is unavailable. Configure manual model IDs if this gateway does not expose /v1/models.`;
      this.applyDiscoveryFailure(undefined, manualModels, previousCatalog, message);
    } finally {
      clearTimeout(timeout);
    }
  }

  private applyDiscoveryFailure(
    httpStatus: number | undefined,
    manualModels: AiModel[],
    previousCatalog: AiModel[],
    overrideMessage?: string,
  ): void {
    this.lastCheckedAt = this.now();
    const source = previousCatalog.length ? previousCatalog : manualModels;
    this.catalog = source;
    const authFailure = httpStatus === 401 || httpStatus === 403;
    this.health = {
      configured: true,
      available: source.length > 0,
      message: overrideMessage
        ?? (authFailure
          ? `${this.options.displayName} authentication failed. Check its server-side credential.`
          : `${this.options.displayName} model discovery failed${httpStatus ? ` (HTTP ${httpStatus})` : ""}. Configure manual model IDs if discovery is unavailable.`),
    };
  }

  private normalizeModels(payload: unknown, sensitiveValues: string[]): AiModel[] {
    if (!payload || typeof payload !== "object" || !Array.isArray((payload as { data?: unknown }).data)) {
      throw new Error("Malformed model list");
    }
    const seen = new Set<string>();
    const normalized: AiModel[] = [];
    for (const entry of (payload as { data: OpenAIModelRecord[] }).data) {
      if (!entry || typeof entry !== "object" || typeof entry.id !== "string" || !entry.id.trim()) continue;
      const upstreamId = entry.id.trim();
      if (!isSafeModelIdentifier(upstreamId, sensitiveValues)) continue;
      if (seen.has(upstreamId)) continue;
      seen.add(upstreamId);
      normalized.push(this.toModel(upstreamId, entry, sensitiveValues));
    }
    return normalized;
  }

  private manualModels(modelIds: string[], sensitiveValues: string[] = []): AiModel[] {
    return [...new Set(modelIds)]
      .map((modelId) => modelId.trim())
      .filter((modelId) => isSafeModelIdentifier(modelId, sensitiveValues))
      .slice(0, MAX_MANUAL_MODEL_IDS)
      .map((upstreamId) => this.toModel(upstreamId, undefined, sensitiveValues));
  }

  private toModel(upstreamId: string, source?: OpenAIModelRecord, sensitiveValues: string[] = []): AiModel {
    const contextWindow = numericContextWindow(
      source?.context_length ?? source?.context_window ?? source?.contextWindow,
    );
    const allowedCapabilities = new Set([
      "chat", "coding", "reasoning", "fast", "tools", "function_calling",
      "vision", "embedding", "image", "audio", "video", "structured_output",
    ]);
    const capabilities = Array.isArray(source?.capabilities)
      ? source.capabilities
          .filter((item): item is string => typeof item === "string" && allowedCapabilities.has(item))
          .filter((item) => !containsSensitiveValue(item, sensitiveValues))
          .slice(0, 20)
      : ["chat"];
    const releaseStage = source?.release_stage === "preview" || source?.preview === true
      ? "preview"
      : "stable";
    return {
      id: `${this.id}::${upstreamId}`,
      displayName: typeof source?.name === "string"
        && source.name.trim()
        && source.name.trim().length <= 160
        && !containsSensitiveValue(source.name, sensitiveValues)
        && !/https?:\/\//i.test(source.name)
        ? source.name.trim()
        : upstreamId,
      provider: this.id,
      releaseStage,
      capabilities: capabilities.length ? capabilities : ["chat"],
      contextWindow,
      enabled: true,
      recommended: false,
    };
  }

  private async complete(
    request: AiChatRequest,
    streaming: boolean,
    onToken?: (token: string) => void,
  ): Promise<OpenAIResponse> {
    if (request.signal?.aborted) {
      throw new DOMException(`${this.options.displayName} request was cancelled.`, "AbortError");
    }
    const config = this.readConfig();
    if (config.configurationError || !config.baseUrl) {
      throw new GroqProviderError(
        "not_configured",
        config.configurationError ?? `${this.options.displayName} is not configured.`,
      );
    }
    const model = this.upstreamModelId(request.model);
    if (!model) {
      throw new GroqProviderError("model_unavailable", "The selected gateway model is unavailable.");
    }

    const controller = new AbortController();
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    const abortHandler = () => controller.abort();
    request.signal?.addEventListener("abort", abortHandler, { once: true });

    try {
      const response = await this.fetcher()(this.endpoint(config.baseUrl, "chat/completions"), {
        method: "POST",
        headers: { ...this.headers(config), "Content-Type": "application/json" },
        body: JSON.stringify(this.completionBody(request, model, streaming)),
        redirect: "error",
        signal: controller.signal,
      });
      if (!response.ok) throw await this.toProviderError(response);
      if (streaming) {
        return await this.readStream(
          response,
          request.model,
          onToken ?? (() => undefined),
          request.signal,
          () => timedOut,
          this.sensitiveValues(config),
        );
      }
      return this.validateCompletion(await response.json());
    } catch (error) {
      if (error instanceof GroqProviderError) throw error;
      if (request.signal?.aborted) throw new DOMException(`${this.options.displayName} request was cancelled.`, "AbortError");
      if (timedOut) throw new GroqProviderError("timeout", `${this.options.displayName} request timed out.`);
      throw new GroqProviderError("temporary_failure", `${this.options.displayName} is temporarily unavailable.`);
    } finally {
      clearTimeout(timeout);
      request.signal?.removeEventListener("abort", abortHandler);
    }
  }

  private completionBody(request: AiChatRequest, model: string, streaming: boolean) {
    const body: Record<string, unknown> = {
      model,
      messages: request.messages.map(toOpenAIMessage),
      stream: streaming,
    };
    if (request.temperature != null) body.temperature = request.temperature;
    if (request.maxOutputTokens != null) body.max_tokens = request.maxOutputTokens;
    if (request.tools?.length) body.tools = request.tools;
    if (request.toolChoice) body.tool_choice = request.toolChoice;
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
    return body;
  }

  private async readStream(
    response: Response,
    requestedModel: string,
    onToken: (token: string) => void,
    requestSignal?: AbortSignal,
    hasTimedOut: () => boolean = () => false,
    sensitiveValues: string[] = [],
  ): Promise<OpenAIResponse> {
    if (!response.body) {
      throw new GroqProviderError("temporary_failure", `${this.options.displayName} returned no response stream.`);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const safeStreamText = createSensitiveTextStreamer(sensitiveValues, onToken);
    const toolCalls = new Map<number, AccumulatedToolCall>();
    let buffer = "";
    let id = `${this.id}-stream`;
    let model = this.upstreamModelId(requestedModel) ?? "";
    let content = "";
    let finishReason: string | undefined;
    let usage: OpenAIResponse["usage"];

    const handleLine = (line: string) => {
      if (!line.startsWith("data:")) return;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") return;
      let chunk: OpenAIResponse;
      try {
        chunk = JSON.parse(data) as OpenAIResponse;
      } catch {
        return;
      }
      if (typeof chunk.id === "string") id = chunk.id;
      if (typeof chunk.model === "string") model = chunk.model;
      if (chunk.usage && typeof chunk.usage === "object") usage = chunk.usage;
      const choice = chunk.choices?.[0];
      if (typeof choice?.finish_reason === "string") finishReason = choice.finish_reason;
      const token = choice?.delta?.content;
      if (typeof token === "string" && token) {
        content += token;
        safeStreamText.push(token);
      }
      const deltas = choice?.delta?.tool_calls;
      if (Array.isArray(deltas)) {
        for (const item of deltas) {
          if (!item || typeof item !== "object") continue;
          const delta = item as Record<string, unknown>;
          const index = typeof delta.index === "number" && Number.isInteger(delta.index) ? delta.index : 0;
          const current = toolCalls.get(index) ?? { id: `call-${index}`, name: "", arguments: "" };
          if (typeof delta.id === "string") current.id = delta.id;
          if (delta.function && typeof delta.function === "object") {
            const fn = delta.function as Record<string, unknown>;
            if (typeof fn.name === "string") current.name += fn.name;
            if (typeof fn.arguments === "string") current.arguments += fn.arguments;
          }
          toolCalls.set(index, current);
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
      if (buffer) for (const line of buffer.split(/\r?\n/)) handleLine(line);
      safeStreamText.flush();
    } catch (error) {
      if (error instanceof GroqProviderError) throw error;
      if (requestSignal?.aborted) throw new DOMException(`${this.options.displayName} request was cancelled.`, "AbortError");
      if (hasTimedOut()) throw new GroqProviderError("timeout", `${this.options.displayName} request timed out.`);
      throw new GroqProviderError("temporary_failure", `${this.options.displayName} response stream failed.`);
    } finally {
      reader.releaseLock();
    }

    const calls = [...toolCalls.values()].filter((call) => call.name).map(toToolCall);
    if (!content.trim() && !calls.length) {
      throw new GroqProviderError("incomplete_response", `${this.options.displayName} returned an incomplete response.`);
    }
    return {
      id,
      model,
      choices: [{
        finish_reason: finishReason,
        message: {
          content,
          ...(calls.length ? { tool_calls: calls } : {}),
        },
      }],
      ...(usage ? { usage } : {}),
    };
  }

  private validateCompletion(payload: unknown): OpenAIResponse {
    if (!payload || typeof payload !== "object" || !Array.isArray((payload as OpenAIResponse).choices)) {
      throw new GroqProviderError("incomplete_response", `${this.options.displayName} returned an incomplete response.`);
    }
    const response = payload as OpenAIResponse;
    const message = response.choices?.[0]?.message;
    const content = typeof message?.content === "string" ? message.content : "";
    const calls = normalizeToolCalls(message?.tool_calls);
    if (!content.trim() && !calls.length) {
      throw new GroqProviderError("incomplete_response", `${this.options.displayName} returned an incomplete response.`);
    }
    return response;
  }

  private async toProviderError(response: Response): Promise<GroqProviderError> {
    let upstreamError = "";
    if (response.status === 400) {
      try {
        const body: unknown = await response.clone().json();
        if (body && typeof body === "object") {
          const error = (body as { error?: unknown }).error;
          if (typeof error === "string") upstreamError = error;
          else if (error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string") {
            upstreamError = (error as { message: string }).message;
          }
        }
      } catch {
        // The upstream body is never exposed; only context-limit classification is used.
      }
    }
    if (response.status === 401 || response.status === 403) {
      return new GroqProviderError("invalid_configuration", `${this.options.displayName} authentication failed.`);
    }
    if (response.status === 404) {
      return new GroqProviderError("model_unavailable", "The selected gateway model is unavailable.");
    }
    if (response.status === 429) {
      return new GroqProviderError("rate_limited", `${this.options.displayName} is rate limited.`);
    }
    if (response.status === 400 && /(context|token|prompt).*(limit|length|too large)|maximum context/i.test(upstreamError)) {
      return new GroqProviderError("context_limit", "The request exceeded the model context limit.");
    }
    if (response.status >= 500) {
      return new GroqProviderError("temporary_failure", `${this.options.displayName} is temporarily unavailable.`);
    }
    return new GroqProviderError("provider_error", `${this.options.displayName} rejected the request (HTTP ${response.status}).`);
  }

  private toResponse(result: OpenAIResponse, requestedModel: string): AiChatResponse {
    const message = result.choices?.[0]?.message;
    const config = this.readConfig();
    const sensitiveValues = this.sensitiveValues(config);
    const content = typeof message?.content === "string"
      ? redactSensitiveText(message.content, sensitiveValues)
      : "";
    const toolCalls = normalizeToolCalls(message?.tool_calls).map((call) => ({
      ...call,
      id: redactSensitiveText(call.id, sensitiveValues),
      function: {
        name: redactSensitiveText(call.function.name, sensitiveValues),
        arguments: redactSensitiveText(call.function.arguments, sensitiveValues),
      },
    }));
    const usage = toUsage(result.usage);
    const reportedModel = typeof result.model === "string" ? result.model : "";
    const model = isSafeModelIdentifier(reportedModel, sensitiveValues)
      ? reportedModel
      : this.upstreamModelId(requestedModel) ?? requestedModel;
    const reportedId = typeof result.id === "string" ? result.id : "";
    return {
      id: isSafeModelIdentifier(reportedId, sensitiveValues) ? reportedId : `${this.id}-${this.now()}`,
      model,
      provider: this.id,
      content,
      ...(toolCalls.length ? { toolCalls } : {}),
      ...(usage ? { usage } : {}),
    };
  }

  private readConfig(): GatewayConfig {
    const env = this.options.env ?? process.env;
    const rawBaseUrl = env[this.options.baseUrlEnv]?.trim();
    const apiKey = env[this.options.apiKeyEnv]?.trim() || undefined;
    const manualModelIds = (env[this.options.modelIdsEnv] ?? "")
      .split(/[,\s]+/)
      .map((modelId) => modelId.trim())
      .filter(Boolean)
      .slice(0, MAX_MANUAL_MODEL_IDS);
    if (!rawBaseUrl) {
      return {
        apiKey,
        authMode: "bearer",
        manualModelIds,
        configurationError: `Set ${this.options.baseUrlEnv} in server-side environment secrets.`,
      };
    }
    let baseUrl: string;
    try {
      const url = new URL(rawBaseUrl);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        throw new Error("Invalid gateway URL");
      }
      baseUrl = url.href.replace(/\/+$/, "");
    } catch {
      return {
        apiKey,
        authMode: "bearer",
        manualModelIds,
        configurationError: `The ${this.options.baseUrlEnv} value must be an HTTP(S) URL without credentials, query parameters, or a fragment.`,
      };
    }

    let authMode: GatewayConfig["authMode"] = apiKey ? "bearer" : "none";
    if (this.options.authModeEnv) {
      const rawMode = env[this.options.authModeEnv]?.trim().toLowerCase();
      if (rawMode && !["bearer", "x-api-key", "none"].includes(rawMode)) {
        return {
          baseUrl,
          apiKey,
          authMode,
          manualModelIds,
          configurationError: `The ${this.options.authModeEnv} value must be bearer, x-api-key, or none.`,
        };
      }
      if (rawMode) authMode = rawMode as GatewayConfig["authMode"];
    }
    return { baseUrl, apiKey, authMode, manualModelIds };
  }

  private sensitiveValues(config: GatewayConfig): string[] {
    return [config.apiKey, config.baseUrl].filter((value): value is string => Boolean(value));
  }

  private safeModelForRequest(modelId: string): string | undefined {
    const upstreamId = this.upstreamModelId(modelId);
    return upstreamId && isSafeModelIdentifier(upstreamId, this.sensitiveValues(this.readConfig()))
      ? upstreamId
      : undefined;
  }

  private endpoint(baseUrl: string, path: "models" | "chat/completions"): string {
    let versionedBase = baseUrl;
    if (!/\/v1$/i.test(versionedBase)) versionedBase += "/v1";
    return `${versionedBase}/${path}`;
  }

  private headers(config: GatewayConfig): Record<string, string> {
    if (!config.apiKey || config.authMode === "none") return { Accept: "application/json" };
    if (config.authMode === "x-api-key") {
      return { Accept: "application/json", "X-API-Key": config.apiKey };
    }
    return { Accept: "application/json", Authorization: `Bearer ${config.apiKey}` };
  }

  private upstreamModelId(modelId: string): string | undefined {
    const prefix = `${this.id}::`;
    const upstreamId = modelId.startsWith(prefix) ? modelId.slice(prefix.length) : modelId;
    return upstreamId.trim() || undefined;
  }

  private fetcher(): typeof fetch {
    return this.options.fetcher ?? fetch;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private reconcileInitialConfiguration(): void {
    const config = this.readConfig();
    if (config.configurationError) {
      this.health = { configured: false, available: false, message: config.configurationError };
      return;
    }
    this.catalog = this.manualModels(config.manualModelIds, this.sensitiveValues(config));
    this.health = {
      configured: true,
      available: this.catalog.length > 0,
      message: this.catalog.length
        ? `${this.options.displayName} is configured with manual model IDs.`
        : `${this.options.displayName} is configured; model discovery has not run yet.`,
    };
  }
}

export class FreeLLMAPIProvider extends OpenAICompatibleGatewayProvider {
  constructor(options: Omit<Partial<GatewayProviderOptions>, "id" | "displayName" | "baseUrlEnv" | "apiKeyEnv" | "modelIdsEnv"> = {}) {
    super({
      id: "freellmapi",
      displayName: "FreeLLMAPI",
      baseUrlEnv: "FREELLMAPI_BASE_URL",
      apiKeyEnv: "FREELLMAPI_API_KEY",
      modelIdsEnv: "FREELLMAPI_MODEL_IDS",
      ...options,
    });
  }
}

export class OmniRouteProvider extends OpenAICompatibleGatewayProvider {
  constructor(options: Omit<Partial<GatewayProviderOptions>, "id" | "displayName" | "baseUrlEnv" | "apiKeyEnv" | "modelIdsEnv" | "authModeEnv"> = {}) {
    super({
      id: "omniroute",
      displayName: "OmniRoute",
      baseUrlEnv: "OMNIROUTE_BASE_URL",
      apiKeyEnv: "OMNIROUTE_API_KEY",
      modelIdsEnv: "OMNIROUTE_MODEL_IDS",
      authModeEnv: "OMNIROUTE_AUTH_MODE",
      ...options,
    });
  }
}

function toOpenAIMessage(message: AiChatMessage): Record<string, unknown> {
  return {
    role: message.role,
    content: message.content,
    ...(message.name ? { name: message.name } : {}),
    ...(message.toolCallId ? { tool_call_id: message.toolCallId } : {}),
    ...(message.toolCalls?.length ? { tool_calls: message.toolCalls } : {}),
  };
}

function normalizeToolCalls(value: unknown): AiToolCall[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const call = item as Record<string, unknown>;
    const fn = call.function && typeof call.function === "object"
      ? call.function as Record<string, unknown>
      : undefined;
    if (!fn || typeof fn.name !== "string") return [];
    const id = typeof call.id === "string" ? call.id : "call-unknown";
    const args = typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {});
    return [{ id, type: "function" as const, function: { name: fn.name, arguments: args } }];
  });
}

function toToolCall(call: AccumulatedToolCall): AiToolCall {
  return { id: call.id, type: "function", function: { name: call.name, arguments: call.arguments } };
}

function numericContextWindow(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
}

function toUsage(usage: OpenAIResponse["usage"]) {
  if (!usage) return undefined;
  const inputTokens = finiteCount(usage.prompt_tokens);
  const outputTokens = finiteCount(usage.completion_tokens);
  if (inputTokens === undefined || outputTokens === undefined) return undefined;
  const totalTokens = finiteCount(usage.total_tokens) ?? inputTokens + outputTokens;
  return { inputTokens, outputTokens, totalTokens, exact: true };
}

function finiteCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : undefined;
}

function isSafeModelIdentifier(value: string, sensitiveValues: string[]): boolean {
  return Boolean(
    value
    && value.length <= 200
    && !/\s|[\u0000-\u001f?#=]/.test(value)
    && !/https?:\/\//i.test(value)
    && !containsSensitiveValue(value, sensitiveValues),
  );
}

function containsSensitiveValue(value: string, sensitiveValues: string[]): boolean {
  const normalizedValue = value.toLowerCase();
  return sensitiveValues.some((sensitive) => sensitive.length > 0 && normalizedValue.includes(sensitive.toLowerCase()));
}

function redactSensitiveText(value: string, sensitiveValues: string[]): string {
  return [...new Set(sensitiveValues.filter(Boolean))]
    .sort((left, right) => right.length - left.length)
    .reduce((redacted, sensitive) => {
      const escaped = sensitive.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return redacted.replace(new RegExp(escaped, "gi"), (match) => "*".repeat(match.length));
    }, value);
}

function createSensitiveTextStreamer(
  sensitiveValues: string[],
  emit: (token: string) => void,
): { push: (token: string) => void; flush: () => void } {
  const lookbehind = Math.max(0, ...sensitiveValues.map((value) => value.length - 1));
  let pending = "";
  return {
    push(token) {
      if (!token) return;
      pending += token;
      const releaseLength = Math.max(0, pending.length - lookbehind);
      if (!releaseLength) return;
      const redacted = redactSensitiveText(pending, sensitiveValues);
      emit(redacted.slice(0, releaseLength));
      pending = redacted.slice(releaseLength);
    },
    flush() {
      if (!pending) return;
      emit(redactSensitiveText(pending, sensitiveValues));
      pending = "";
    },
  };
}