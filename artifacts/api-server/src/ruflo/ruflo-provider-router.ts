import { createHash } from "node:crypto";
import type {
  AiChatRequest,
  AiChatResponse,
  AiModel,
  AiProvider,
  ProviderHealth,
} from "../ai/ai-provider";
import { GroqProviderError } from "../ai/groq-provider";
import { gatewayProviderIdForModel } from "../ai/openai-compatible-gateway-provider";
import { KeyVaultDisabledError } from "../keys/key-vault-crypto";
import {
  PlatformKeysDisabledError,
  UserKeysExhaustedError,
} from "../keys/user-key-pool";
import { redactSecrets } from "../lib/redact-secrets";
import {
  RufloBudgetLimitError,
  RufloCostTracker,
  type RufloBudgetLimits,
  type RufloOperationStage,
  type RufloCostTotals,
  type RufloTokenPricing,
} from "./ruflo-cost-tracker";

export type RufloCapabilityClass = "light" | "medium" | "heavy";
const MAX_CACHED_RUFLO_RESPONSES = 24;
const RUFLO_RESPONSE_CACHE_TTL_MS = 120_000;
export type RufloProviderFailureClass =
  | "timeout"
  | "rate_limit"
  | "authentication/configuration"
  | "unavailable"
  | "context_limit"
  | "budget_limit"
  | "unknown";

export type RufloProviderFailure = {
  provider: string;
  model: string;
  classification: RufloProviderFailureClass;
  errorCode?: string;
  httpStatus?: number;
  providerDetail?: string;
  retryable?: boolean;
  durationMs: number;
  attempt: number;
  stage?: string;
};

export type RufloProviderAvailability = {
  provider: string;
  health: ProviderHealth;
  models: AiModel[];
};

export type RufloRouteCandidate = {
  provider: AiProvider;
  model: AiModel;
};

export type RufloRoutingDiagnostics = {
  capability: RufloCapabilityClass;
  requestedModel?: string;
  contextTokens: number;
  requestedOutputTokens: number;
  remainingTokens?: number;
  providers: Array<{
    provider: string;
    configured: boolean;
    available: boolean;
    models: string[];
  }>;
};

export type RufloRoutingDecision = {
  capability: RufloCapabilityClass;
  primary: RufloRouteCandidate;
  fallbacks: RufloRouteCandidate[];
  reason: string;
  availableProviders: RufloProviderAvailability[];
};

export class RufloRoutingError extends Error {
  constructor(
    readonly code: "no_compatible_model" | "requested_model_unavailable" | "provider_unavailable",
    message: string,
    readonly diagnostics?: RufloRoutingDiagnostics,
  ) {
    super(message);
    this.name = "RufloRoutingError";
  }
}

export class RufloProviderGatewayError extends Error {
  constructor(
    readonly failures: RufloProviderFailure[],
    message = "All compatible Ruflo providers failed safely.",
  ) {
    const detail = failures.length
      ? ` (${failures.map((failure) => {
          const status = failure.httpStatus ? ` HTTP ${failure.httpStatus}` : "";
          const providerDetail = failure.providerDetail ? ` — ${failure.providerDetail}` : "";
          return `${failure.provider}/${failure.model}: ${failure.classification}${status}${providerDetail}`;
        }).join(", ")})`
      : "";
    super(`${message}${detail}`);
    this.name = "RufloProviderGatewayError";
  }
}

export type RufloProviderAttempt = {
  provider: string;
  model: string;
  capability: RufloCapabilityClass;
  fallbackUsed: boolean;
  classification?: RufloProviderFailureClass;
  failure?: RufloProviderFailure;
};

export class RufloModelRouter {
  constructor(private readonly providers: readonly AiProvider[]) {}

  discover(): RufloProviderAvailability[] {
    return this.providers.map((provider) => ({
      provider: provider.id,
      health: provider.healthCheck(),
      models: provider.getModels().map((model) => ({
        ...model,
        capabilities: [...model.capabilities],
        capabilityClasses: model.capabilityClasses ? [...model.capabilityClasses] : undefined,
      })),
    }));
  }

  select(input: {
    task: string;
    capability?: RufloCapabilityClass;
    requestedModel?: string;
    contextTokens?: number;
    outputTokens?: number;
    remainingTokens?: number;
  }): RufloRoutingDecision {
    const capability = input.capability ?? inferRufloCapability(input.task);
    const contextTokens = Math.max(0, Math.floor(input.contextTokens ?? 0));
    const outputTokens = Math.max(1, Math.floor(input.outputTokens ?? 2_048));
    const requestedGatewayId = input.requestedModel
      ? gatewayProviderIdForModel(input.requestedModel)
      : undefined;
    const availableProviders = this.discover();
    const diagnostics: RufloRoutingDiagnostics = {
      capability,
      ...(input.requestedModel ? { requestedModel: input.requestedModel } : {}),
      contextTokens,
      requestedOutputTokens: outputTokens,
      ...(input.remainingTokens !== undefined ? { remainingTokens: input.remainingTokens } : {}),
      providers: availableProviders.map((availability) => ({
        provider: availability.provider,
        configured: availability.health.configured,
        available: availability.health.available,
        models: availability.models.filter((model) => model.enabled).map((model) => model.id),
      })),
    };
    const configuredProviders = availableProviders.filter((availability) => availability.health.configured);
    const availableConfiguredProviders = configuredProviders.filter((availability) => availability.health.available);
    if (!configuredProviders.length || !availableConfiguredProviders.length) {
      const providerState = availableProviders
        .map((availability) => `${availability.provider}(configured=${availability.health.configured}, available=${availability.health.available})`)
        .join(", ");
      throw new RufloRoutingError(
        "provider_unavailable",
        !configuredProviders.length
          ? `No Ruflo provider is configured for the ${capability} task. Provider state: ${providerState}.`
          : `Configured Ruflo providers are unavailable for the ${capability} task. Provider state: ${providerState}.`,
        diagnostics,
      );
    }
    const candidates = availableProviders.flatMap((availability) => {
      if (!availability.health.configured || !availability.health.available) return [];
      const isGateway = availability.provider === "freellmapi" || availability.provider === "omniroute";
      if (isGateway && availability.provider !== requestedGatewayId) return [];
      if (requestedGatewayId && availability.provider !== requestedGatewayId) return [];
      return availability.models
        .filter((model) => model.enabled && (
          requestedGatewayId
            ? model.id === input.requestedModel
            : (model.id === input.requestedModel || supportsCapability(model, capability))
        ))
        .filter((model) => model.contextWindow == null || contextTokens + outputTokens <= model.contextWindow)
        .filter((model) => input.remainingTokens == null || model.contextWindow == null || contextTokens + outputTokens <= input.remainingTokens)
        .map((model) => ({
          provider: this.providers.find((provider) => provider.id === availability.provider)!,
          model,
        }));
    });
    if (!candidates.length) {
      throw new RufloRoutingError(
        "no_compatible_model",
        `No available configured model can safely handle a ${capability} Ruflo task with the current context and budget (contextTokens=${contextTokens}, requestedOutputTokens=${outputTokens}${input.remainingTokens === undefined ? "" : `, remainingSessionTokens=${input.remainingTokens}`}${input.requestedModel ? `, requestedModel=${input.requestedModel}` : ""}).`,
        diagnostics,
      );
    }

    const requested = input.requestedModel
      ? candidates.find((candidate) => candidate.model.id === input.requestedModel)
      : undefined;
    const sorted = [...candidates].sort((a, b) => compareCandidates(a, b, capability));
    const primary = requested ?? sorted[0];
    const fallbacks = requestedGatewayId
      ? []
      : sorted.filter((candidate) =>
          candidate.provider.id !== primary.provider.id || candidate.model.id !== primary.model.id,
        ).slice(0, 3);
    const reason = requested
      ? requestedGatewayId
        ? `Requested gateway model ${requested.model.id} is selected directly; no cross-provider fallback is configured.`
        : `Requested model ${requested.model.id} is available for ${capability} capability; fallbacks are ordered by suitability and cost tier.`
      : `${capability.toUpperCase()} capability selected the ${primary.model.id} model as the ${costLabel(primary)} suitable option; fallbacks are bounded to ${fallbacks.length}.`;
    return { capability, primary, fallbacks, reason, availableProviders };
  }
}

export class RufloProviderGateway implements AiProvider {
  readonly id: AiProvider["id"];
  private readonly candidates: RufloRouteCandidate[];
  private readonly responseCache = new Map<string, { response: AiChatResponse; expiresAt: number }>();
  private readonly inFlightRequests = new Map<string, {
    signal?: AbortSignal;
    promise: Promise<AiChatResponse>;
  }>();
  private lastResponse?: AiChatResponse;
  private retryCount = 0;
  private currentStage?: RufloOperationStage;

  constructor(
    readonly decision: RufloRoutingDecision,
    readonly tracker: RufloCostTracker,
    private readonly context: {
      sessionId: string;
      ownerId?: string;
      taskId?: string;
      capability: RufloCapabilityClass;
      agentRole?: string;
      operationStage?: () => RufloOperationStage;
      onAttempt?: (attempt: RufloProviderAttempt) => void;
    },
  ) {
    this.id = decision.primary.provider.id;
    this.candidates = [decision.primary, ...decision.fallbacks];
  }

  getModels(): AiModel[] {
    return this.candidates.flatMap((candidate) => candidate.provider.getModels());
  }

  healthCheck(): ProviderHealth {
    return this.decision.primary.provider.healthCheck();
  }

  getSessionTotals(): RufloCostTotals {
    return this.tracker.getSessionTotals(this.context.sessionId);
  }

  getRemainingBudget() {
    return this.tracker.getRemainingBudget(this.context.sessionId);
  }

  getLastResponse(): AiChatResponse | undefined {
    return this.lastResponse;
  }

  getRetryCount(): number {
    return this.retryCount;
  }

  setOperationStage(stage: RufloOperationStage): void {
    this.currentStage = stage;
  }

  async chat(request: AiChatRequest): Promise<AiChatResponse> {
    if (request.signal?.aborted) throw createProviderAbortError();
    const stage = this.operationStage(request.role);
    const requestKey = requestFingerprint(request, stage);
    if (!requestKey) return this.run(request, false);

    const now = Date.now();
    const cached = this.responseCache.get(requestKey);
    if (cached && cached.expiresAt > now) {
      this.responseCache.delete(requestKey);
      this.responseCache.set(requestKey, cached);
      this.tracker.recordDeduplicatedRequest(this.context.sessionId);
      return cloneChatResponse(cached.response);
    }
    if (cached) this.responseCache.delete(requestKey);

    const inFlight = this.inFlightRequests.get(requestKey);
    if (inFlight && inFlight.signal === request.signal) {
      this.tracker.recordDeduplicatedRequest(this.context.sessionId);
      return cloneChatResponse(await inFlight.promise);
    }

    const promise = this.run(request, false);
    this.inFlightRequests.set(requestKey, { signal: request.signal, promise });
    try {
      const response = await promise;
      if (!request.signal?.aborted) {
        this.responseCache.set(requestKey, {
          response: cloneChatResponse(response),
          expiresAt: Date.now() + RUFLO_RESPONSE_CACHE_TTL_MS,
        });
        this.trimResponseCache();
      }
      return response;
    } finally {
      if (this.inFlightRequests.get(requestKey)?.promise === promise) {
        this.inFlightRequests.delete(requestKey);
      }
    }
  }

  async stream(request: AiChatRequest, onToken: (token: string) => void): Promise<AiChatResponse> {
    return this.run(request, true, onToken);
  }

  private async run(
    request: AiChatRequest,
    streaming: boolean,
    onToken?: (token: string) => void,
  ): Promise<AiChatResponse> {
    if (request.signal?.aborted) throw createProviderAbortError();
    const failures: RufloProviderGatewayError["failures"] = [];
    let retries = 0;
    let providerRequests = 0;
    const operationStage = this.operationStage(request.role);
    for (let index = 0; index < this.candidates.length; index += 1) {
      const candidate = this.candidates[index];
      const gatewaySelection = this.candidates.length === 1
        && (candidate.provider.id === "freellmapi" || candidate.provider.id === "omniroute");
      const maxAttempts = index === 0 && !gatewaySelection
        ? this.tracker.limits.maxProviderRetries + 1
        : 1;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        this.tracker.assertRetryAllowed(retries);
        const candidateRequest = {
          ...request,
          ...(this.context.ownerId && !request.ownerId
            ? { ownerId: this.context.ownerId }
            : {}),
          model: candidate.model.id,
          // Ruflo owns model/provider fallback at this boundary. Keep each
          // provider invocation to one key attempt so a single provider's
          // internal pool cannot starve the remaining route candidates.
          providerAttemptLimit: 1,
        };
        const attemptStartedAt = Date.now();
        let estimate: { inputTokens: number; requestedOutputTokens: number };
        try {
          estimate = this.tracker.preflight({
            sessionId: this.context.sessionId,
            request: candidateRequest,
            provider: candidate.provider.id,
            contextWindow: candidate.model.contextWindow,
            requestedOutputTokens: candidateRequest.maxOutputTokens ?? 2_048,
            retryCount: retries,
          });
        } catch (error) {
          if (error instanceof RufloBudgetLimitError) {
            this.context.onAttempt?.({
              provider: candidate.provider.id,
              model: candidate.model.id,
              capability: this.context.capability,
              fallbackUsed: index > 0,
              classification: "budget_limit",
            });
            throw error;
          }
          throw error;
        }
        if (providerRequests > 0) {
          this.tracker.recordRetryRequest(this.context.sessionId);
        }
        providerRequests += 1;
        try {
          const response = streaming
            ? await candidate.provider.stream(candidateRequest, (token) => onToken?.(token))
            : await candidate.provider.chat(candidateRequest);
          this.lastResponse = response;
          this.retryCount += retries;
          this.tracker.record({
            provider: candidate.provider,
            model: response.model || candidate.model.id,
            agentRole: this.context.agentRole ?? request.role,
            taskId: this.context.taskId,
            sessionId: this.context.sessionId,
            request: candidateRequest,
            operationStage,
            response,
            inputTokens: response.usage?.inputTokens ?? estimate.inputTokens,
            outputTokens: response.usage?.outputTokens,
            providerRetries: retries,
          });
          this.context.onAttempt?.({
            provider: candidate.provider.id,
            model: candidate.model.id,
            capability: this.context.capability,
            fallbackUsed: index > 0,
          });
          return response;
        } catch (error) {
          if (request.signal?.aborted) throw createProviderAbortError();
          const classification = classifyRufloProviderFailure(error);
          const providerError = providerErrorMetadata(error);
          const failure: RufloProviderFailure = {
            provider: candidate.provider.id,
            model: candidate.model.id,
            classification,
            ...(providerError.errorCode ? { errorCode: providerError.errorCode } : {}),
            ...(providerError.httpStatus ? { httpStatus: providerError.httpStatus } : {}),
            ...(providerError.providerDetail ? { providerDetail: providerError.providerDetail } : {}),
            ...(providerError.retryable !== undefined ? { retryable: providerError.retryable } : {}),
            durationMs: Math.max(0, Date.now() - attemptStartedAt),
            attempt: attempt + 1,
            ...(candidateRequest.role ? { stage: candidateRequest.role } : {}),
          };
          failures.push(failure);
          this.tracker.record({
            provider: candidate.provider,
            model: candidate.model.id,
            agentRole: this.context.agentRole ?? request.role,
            taskId: this.context.taskId,
            sessionId: this.context.sessionId,
            request: candidateRequest,
            operationStage,
            inputTokens: estimate.inputTokens,
            outputTokens: 0,
            providerRetries: retries,
          });
          this.context.onAttempt?.({
            provider: candidate.provider.id,
            model: candidate.model.id,
            capability: this.context.capability,
            fallbackUsed: index > 0,
            classification,
            failure,
          });
          if (error instanceof RufloBudgetLimitError) throw error;
          if (
            error instanceof UserKeysExhaustedError ||
            error instanceof PlatformKeysDisabledError ||
            error instanceof KeyVaultDisabledError
          ) {
            throw error;
          }
          if (streaming && isStreamingOutput(error)) throw error;
          if (classification === "context_limit" || classification === "authentication/configuration") break;
          if (attempt + 1 < maxAttempts) retries += 1;
          else break;
        }
      }
    }
    throw new RufloProviderGatewayError(failures);
  }

  private operationStage(role?: AiChatRequest["role"]): RufloOperationStage {
    return this.currentStage ?? this.context.operationStage?.() ?? (
      role === "manager"
        ? "planning"
        : role === "reviewer"
          ? "review"
          : role === "validator"
            ? "validation"
            : role === "frontend" || role === "backend"
              ? "implementation"
              : "other"
    );
  }

  private trimResponseCache(): void {
    const now = Date.now();
    for (const [key, value] of this.responseCache) {
      if (value.expiresAt <= now) this.responseCache.delete(key);
    }
    while (this.responseCache.size > MAX_CACHED_RUFLO_RESPONSES) {
      const oldest = this.responseCache.keys().next().value as string | undefined;
      if (!oldest) break;
      this.responseCache.delete(oldest);
    }
  }
}

function requestFingerprint(request: AiChatRequest, stage: RufloOperationStage): string | undefined {
  try {
    const { signal: _signal, ...requestWithoutSignal } = request;
    return createHash("sha256")
      .update(stableStringify({ stage, request: requestWithoutSignal }))
      .digest("hex");
  } catch {
    return undefined;
  }
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([key, item]) => key !== "signal" && typeof item !== "function")
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function cloneChatResponse(response: AiChatResponse): AiChatResponse {
  return {
    ...response,
    ...(response.usage ? { usage: { ...response.usage } } : {}),
    ...(response.termination ? { termination: { ...response.termination } } : {}),
    ...(response.toolCalls ? { toolCalls: response.toolCalls.map((call) => ({ ...call })) } : {}),
  };
}

function createProviderAbortError(): DOMException {
  return new DOMException(
    "Ruflo provider work was cancelled by its parent runtime deadline.",
    "AbortError",
  );
}

function providerErrorMetadata(error: unknown): {
  errorCode?: string;
  httpStatus?: number;
  providerDetail?: string;
  retryable?: boolean;
} {
  if (!error || typeof error !== "object") return {};
  const value = error as Record<string, unknown>;
  const providerDetail = typeof value.providerDetail === "string"
    ? redactSecrets(value.providerDetail).slice(0, 240)
    : undefined;
  return {
    errorCode: typeof value.code === "string" ? value.code : undefined,
    httpStatus: typeof value.httpStatus === "number" ? value.httpStatus : undefined,
    providerDetail,
    retryable: typeof value.retryable === "boolean" ? value.retryable : undefined,
  };
}

export function classifyRufloProviderFailure(error: unknown): RufloProviderFailureClass {
  if (error instanceof RufloBudgetLimitError) return "budget_limit";
  const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
  if (code === "timeout") return "timeout";
  if (code === "rate_limited") return "rate_limit";
  if (code === "invalid_configuration" || code === "not_configured") return "authentication/configuration";
  if (code === "context_limit") return "context_limit";
  if (code === "model_unavailable" || code === "temporary_failure") return "unavailable";
  if (error instanceof GroqProviderError && error.retryable) return "unavailable";
  return "unknown";
}

export function inferRufloCapability(task: string): RufloCapabilityClass {
  if (/(architecture|complex|multi[- ]file|recovery|deep|system design)/i.test(task)) return "heavy";
  if (/(classif|extract|summar|simple review|triage|label)/i.test(task)) return "light";
  return "medium";
}

function supportsCapability(model: AiModel, capability: RufloCapabilityClass): boolean {
  if (model.capabilityClasses?.length) return model.capabilityClasses.includes(capability);
  if (capability === "light") return model.capabilities.includes("fast") || model.capabilities.length > 0;
  if (capability === "medium") return model.capabilities.includes("coding") || model.capabilities.includes("reasoning");
  return model.capabilities.includes("reasoning") && (model.strength ?? 1) >= 2;
}

function compareCandidates(a: RufloRouteCandidate, b: RufloRouteCandidate, capability: RufloCapabilityClass): number {
  const aStrength = a.model.strength ?? (a.model.capabilities.includes("reasoning") ? 2 : 1);
  const bStrength = b.model.strength ?? (b.model.capabilities.includes("reasoning") ? 2 : 1);
  const aCost = costRank(a.model.costTier);
  const bCost = costRank(b.model.costTier);
  if (capability === "light" && aCost !== bCost) return aCost - bCost;
  if (capability === "heavy" && aStrength !== bStrength) return bStrength - aStrength;
  if (capability === "medium" && aStrength !== bStrength) return Math.abs(aStrength - 2) - Math.abs(bStrength - 2);
  return bStrength - aStrength || a.model.id.localeCompare(b.model.id);
}

function costRank(tier: AiModel["costTier"]): number {
  return tier === "low" ? 0 : tier === "medium" ? 1 : tier === "high" ? 2 : 1;
}

function costLabel(candidate: RufloRouteCandidate): string {
  return candidate.model.costTier ? `${candidate.model.costTier}-cost` : "lowest-known-cost";
}

function isStreamingOutput(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "streamOutputStarted" in error && error.streamOutputStarted === true);
}

export type { RufloBudgetLimits, RufloTokenPricing };