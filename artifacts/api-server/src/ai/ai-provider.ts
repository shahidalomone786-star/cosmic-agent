export type AiMessageRole = "user" | "assistant" | "system" | "tool";
export type AiRequestRole = "manager" | "frontend" | "backend" | "reviewer" | "validator";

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
  name?: string;
  toolCallId?: string;
  toolCalls?: AiToolCall[];
}

export type AiStructuredOutput = {
  mimeType: "application/json";
  schema?: Record<string, unknown>;
};

export interface AiModel {
  id: string;
  displayName: string;
  provider: "groq" | "gemini" | "antigravity" | "freellmapi" | "omniroute";
  releaseStage: "stable" | "preview";
  capabilities: string[];
  contextWindow: number | null;
  /**
   * Optional provider-documented generation ceiling. Absence is deliberate:
   * the server must not infer a provider maximum from the context window.
   */
  maxOutputTokens?: number;
  capabilityClasses?: Array<"light" | "medium" | "heavy">;
  strength?: number;
  costTier?: "low" | "medium" | "high";
  enabled: boolean;
  recommended: boolean;
}

export interface AiChatRequest {
  model: string;
  messages: AiChatMessage[];
  temperature?: number | null;
  tools?: AiToolDefinition[];
  toolChoice?: AiToolChoice;
  role?: AiRequestRole;
  maxOutputTokens?: number | null;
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

export interface AiChatResponse {
  id: string;
  model: string;
  content: string;
  provider: "groq" | "gemini" | "antigravity" | "freellmapi" | "omniroute";
  toolCalls?: AiToolCall[];
  usage?: AiUsage;
  termination?: AiTermination;
}

export interface ProviderHealth {
  available: boolean;
  configured: boolean;
  message: string;
}

export interface AiProvider {
  readonly id: "groq" | "gemini" | "antigravity" | "freellmapi" | "omniroute";
  chat(request: AiChatRequest): Promise<AiChatResponse>;
  stream(
    request: AiChatRequest,
    onToken: (token: string) => void,
  ): Promise<AiChatResponse>;
  getModels(): AiModel[];
  healthCheck(): ProviderHealth;
}