export type AiMessageRole = "user" | "assistant" | "system" | "tool";
export type AiRequestRole = "manager" | "frontend" | "backend" | "reviewer" | "validator";

export type AiProviderId =
  | "groq"
  | "gemini"
  | "nvidia"
  | "openai"
  | "anthropic"
  | "antigravity"
  | "freellmapi"
  | "omniroute";

export type ProviderCompatibilityMode =
  | "native"
  | "openai_compatible"
  | "anthropic_compatible";

export type AiMessageContentPart =
  | {
      type: "text";
      text: string;
    }
  | {
      type: "image_base64";
      mimeType: string;
      data: string;
    }
  | {
      type: "image_url";
      imageUrl: string;
      mimeType?: string;
    };

export type AiToolCall = {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
};

export type AiToolDefinition = {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
    strict?: boolean;
  };
};

export type AiToolChoice =
  | "auto"
  | "none"
  | "required"
  | { type: "function"; function: { name: string } };

export interface AiChatMessage {
  role: AiMessageRole;
  content: string;
  parts?: AiMessageContentPart[];
  name?: string;
  toolCallId?: string;
  toolCalls?: AiToolCall[];
}

export type AiStructuredOutput = {
  mimeType: "application/json";
  schema?: Record<string, unknown>;
};

export type AiModality = "text" | "image" | "audio" | "video" | "document";

export type AiModelAvailability =
  | "verified_available"
  | "configured"
  | "requires_key"
  | "rate_limited"
  | "degraded"
  | "unavailable";

export interface AiModelPricing {
  inputPerMillionUsd: number | null;
  outputPerMillionUsd: number | null;
  currency?: "USD";
  source?: string;
}

export interface AiModel {
  id: string;
  apiModelId?: string;
  displayName: string;
  provider: AiProviderId;
  endpoint?: string;
  family?: string;
  releaseStage: "stable" | "preview";
  capabilities: string[];
  workloadTags?: string[];
  contextWindow: number | null;
  /**
   * Optional provider-documented generation ceiling. Absence is deliberate:
   * the server must not infer a provider maximum from the context window.
   */
  maxOutputTokens?: number | null;
  inputModalities?: AiModality[];
  outputModalities?: AiModality[];
  capabilityClasses?: Array<"light" | "medium" | "heavy">;
  strength?: number;
  costTier?: "low" | "medium" | "high";
  enabled: boolean;
  recommended: boolean;
  tier?: 1 | 2 | 3;
  tierLabel?: string;
  quotaHint?: string;
  rpm?: number;
  tpm?: number;
  rpd?: number;
  supportsTools?: boolean;
  supportsParallelTools?: boolean;
  supportsVision?: boolean;
  supportsThinking?: boolean;
  supportsReasoning?: boolean;
  supportsStructuredOutput?: boolean;
  supportsStreaming?: boolean;
  availability?: AiModelAvailability;
  pricing?: AiModelPricing | null;
  verifiedAt?: string;
  capabilitiesVerified?: boolean;
  recommendedFor?: string;
}

export interface AiChatRequest {
  model: string;
  messages: AiChatMessage[];
  temperature?: number | null;
  tools?: AiToolDefinition[];
  toolChoice?: AiToolChoice;
  role?: AiRequestRole;
  maxOutputTokens?: number | null;
  thinkingLevel?: "MINIMAL" | "LOW" | "MEDIUM" | "HIGH" | "XHIGH";
  thinkingBudget?: number;
  structuredOutput?: AiStructuredOutput;
  /**
   * Runtime-owned provider failover bound. Ruflo sets this when the gateway
   * is already managing model/provider fallbacks, so one provider cannot
   * consume the entire parent deadline rotating through its own key pool.
   */
  providerAttemptLimit?: number;
  /**
   * Runtime-owned cancellation. Providers must not serialize this value.
   */
  signal?: AbortSignal;
  /**
   * Authenticated owner ID for resolving per-user API Key Vault pools.
   */
  ownerId?: string;
  /**
   * Optional explicit compatible endpoint override and protocol mode.
   */
  baseUrl?: string | null;
  compatibilityMode?: ProviderCompatibilityMode;
}

export type AiUsage = {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  exact: boolean;
};

export type AiTermination = {
  classification: "normal_completion" | "max_tokens" | "safety_block" | "empty_response" | "other";
  finishReason?: string;
  finishMessage?: string;
  blockReason?: string;
};

export interface AiModelNotice {
  fromModel: string;
  toModel: string;
  reason: string;
}

export interface AiChatResponse {
  id: string;
  model: string;
  requestedModel?: string;
  effectiveModel?: string;
  modelFallback?: AiModelNotice;
  modelEscalated?: AiModelNotice;
  content: string;
  provider: AiProviderId;
  toolCalls?: AiToolCall[];
  usage?: AiUsage;
  termination?: AiTermination;
  keyId?: string;
  keyLabel?: string;
}

export interface ProviderHealth {
  available: boolean;
  configured: boolean;
  message: string;
  circuitState?: "closed" | "open" | "half_open";
}

export interface AiProvider {
  readonly id: AiProviderId;
  chat(request: AiChatRequest): Promise<AiChatResponse>;
  stream(
    request: AiChatRequest,
    onToken: (token: string) => void,
  ): Promise<AiChatResponse>;
  getModels(): AiModel[];
  healthCheck(): ProviderHealth;
}