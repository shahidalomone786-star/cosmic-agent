import { getFreeCodingModel, type GeminiThinkingOptions } from "@workspace/api-zod";
import type {
  AiChatMessage,
  AiMessageContentPart,
  AiProvider,
  AiProviderId,
  AiToolCall,
  AiToolDefinition,
} from "../ai/ai-provider";
import { GroqProviderError } from "../ai/groq-provider";
import { getApprovedModel } from "../ai/model-registry";
import {
  parseProviderPrefixedModelId,
  providerManager,
} from "../ai/provider-manager";
import { normalizeToolCallsForTurn } from "../ai/tool-calling-compatibility";
import type { KeyVaultProvider } from "../keys/key-vault-crypto";
import { listOwnerKeys } from "../keys/key-vault-service";
import { redactSecrets, redactSecretsInObject } from "../lib/redact-secrets";
import { defaultErenGeminiClient } from "./eren-gemini-client";
import type {
  ErenModelClient,
  ErenModelTurnRequest,
  ErenModelTurnResponse,
  ErenWebSearchResult,
  GeminiContent,
  GeminiPart,
} from "./eren-types";

const UPPER_SCHEMA_TYPES = new Set([
  "STRING",
  "NUMBER",
  "INTEGER",
  "BOOLEAN",
  "ARRAY",
  "OBJECT",
  "NULL",
]);

/**
 * Recursively converts Gemini-style uppercase JSON Schema types ("OBJECT", "STRING")
 * into standard lowercase JSON Schema types ("object", "string") required by
 * OpenAI, Groq, NVIDIA NIM, and Anthropic tool validators.
 */
export function normalizeToolParametersSchema(
  schema: unknown,
): Record<string, unknown> {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return { type: "object", properties: {} };
  }
  const clone = normalizeSchemaNode(schema);
  if (clone && typeof clone === "object" && !Array.isArray(clone)) {
    const rec = clone as Record<string, unknown>;
    if (!rec.type) rec.type = "object";
    return rec;
  }
  return { type: "object", properties: {} };
}

function normalizeSchemaNode(node: unknown): unknown {
  if (node === null || node === undefined || typeof node !== "object") {
    return node;
  }
  if (Array.isArray(node)) {
    return node.map((item) => normalizeSchemaNode(item));
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (key === "type" && typeof value === "string" && UPPER_SCHEMA_TYPES.has(value.toUpperCase())) {
      out[key] = value.toLowerCase();
    } else if (key === "nullable") {
      // Omit non-standard Gemini `nullable` property for OpenAI/Anthropic compatibility
      continue;
    } else {
      out[key] = normalizeSchemaNode(value);
    }
  }
  return out;
}

export function translateGeminiToolsToAiDefinitions(
  tools: Array<{ functionDeclarations: unknown[] }>,
): AiToolDefinition[] {
  const defs: AiToolDefinition[] = [];
  for (const group of tools ?? []) {
    for (const rawDecl of group?.functionDeclarations ?? []) {
      if (!rawDecl || typeof rawDecl !== "object") continue;
      const decl = rawDecl as Record<string, unknown>;
      const name = typeof decl.name === "string" ? decl.name.trim() : "";
      if (!name) continue;
      const description =
        typeof decl.description === "string" ? decl.description : undefined;
      const parameters = decl.parameters
        ? normalizeToolParametersSchema(decl.parameters)
        : { type: "object", properties: {} };
      defs.push({
        type: "function",
        function: {
          name,
          ...(description ? { description } : {}),
          parameters,
        },
      });
    }
  }
  return defs;
}

export function translateGeminiContentsToAiMessages(
  systemInstruction: string,
  contents: GeminiContent[],
): AiChatMessage[] {
  const messages: AiChatMessage[] = [];
  if (systemInstruction && systemInstruction.trim()) {
    messages.push({
      role: "system",
      content: systemInstruction.trim(),
    });
  }

  // Track emitted functionCall IDs by name so responses without an explicit ID still link cleanly
  const pendingCallIdsByName = new Map<string, string[]>();
  let syntheticSeq = 1;

  for (const turn of contents) {
    const parts = Array.isArray(turn.parts) ? turn.parts : [];
    if (turn.role === "model") {
      const textSegments: string[] = [];
      const toolCalls: AiToolCall[] = [];
      for (const part of parts) {
        if (!part || part.thought) continue;
        if (typeof part.text === "string" && part.text.trim()) {
          textSegments.push(part.text);
        }
        if (part.functionCall && typeof part.functionCall.name === "string") {
          const callId =
            typeof part.functionCall.id === "string" && part.functionCall.id.trim()
              ? part.functionCall.id.trim()
              : `call_${syntheticSeq++}`;
          const queue = pendingCallIdsByName.get(part.functionCall.name) ?? [];
          queue.push(callId);
          pendingCallIdsByName.set(part.functionCall.name, queue);
          toolCalls.push({
            id: callId,
            type: "function",
            function: {
              name: part.functionCall.name,
              arguments: JSON.stringify(part.functionCall.args ?? {}),
            },
          });
        }
      }
      if (textSegments.length > 0 || toolCalls.length > 0) {
        messages.push({
          role: "assistant",
          content: textSegments.join("\n"),
          ...(toolCalls.length > 0 ? { toolCalls } : {}),
        });
      }
      continue;
    }

    // role === "user"
    const contentParts: AiMessageContentPart[] = [];
    const textSegments: string[] = [];
    const toolResults: Array<{ id: string; name: string; content: string }> = [];

    for (const part of parts) {
      if (!part) continue;
      if (typeof part.text === "string" && part.text) {
        textSegments.push(part.text);
        contentParts.push({ type: "text", text: part.text });
      } else if (part.inlineData?.data) {
        contentParts.push({
          type: "image_base64",
          mimeType: part.inlineData.mimeType || "image/png",
          data: part.inlineData.data,
        });
      } else if (part.functionResponse && typeof part.functionResponse.name === "string") {
        const fnName = part.functionResponse.name;
        const explicitId =
          typeof part.functionResponse.id === "string" && part.functionResponse.id.trim()
            ? part.functionResponse.id.trim()
            : undefined;
        const queue = pendingCallIdsByName.get(fnName);
        const callId = explicitId ?? queue?.shift() ?? `call_${syntheticSeq++}`;
        toolResults.push({
          id: callId,
          name: fnName,
          content: JSON.stringify(part.functionResponse.response ?? {}),
        });
      }
    }

    for (const tr of toolResults) {
      messages.push({
        role: "tool",
        toolCallId: tr.id,
        name: tr.name,
        content: tr.content,
      });
    }

    const hasImage = contentParts.some((p) => p.type === "image_base64" || p.type === "image_url");
    if (hasImage || textSegments.length > 0) {
      messages.push({
        role: "user",
        content: textSegments.join("\n"),
        ...(hasImage ? { parts: contentParts } : {}),
      });
    }
  }

  return messages;
}

export async function resolveUniversalProviderForModel(
  modelId: string,
  ownerId?: string,
): Promise<{
  providerId: Exclude<AiProviderId, "antigravity">;
  effectiveModelId: string;
}> {
  const trimmed = modelId.trim();
  const freeSpec = getFreeCodingModel(trimmed);
  if (freeSpec) {
    return {
      providerId: "gemini",
      effectiveModelId: freeSpec.id,
    };
  }

  const prefixed = parseProviderPrefixedModelId(trimmed);
  if (prefixed) {
    return {
      providerId: prefixed.provider,
      effectiveModelId: prefixed.rawModelId,
    };
  }

  const approved = getApprovedModel(trimmed);
  if (approved && approved.provider !== "antigravity") {
    return {
      providerId: approved.provider,
      effectiveModelId: approved.apiModelId ?? approved.id,
    };
  }

  if (trimmed.toLowerCase().startsWith("gemini") || trimmed.toLowerCase().startsWith("gemma")) {
    return {
      providerId: "gemini",
      effectiveModelId: trimmed,
    };
  }

  if (ownerId) {
    const keys = await listOwnerKeys(ownerId).catch(() => []);
    for (const key of keys) {
      if (key.status === "disabled" || key.status === "revoked") continue;
      if (key.availableModels?.some((m) => m.id === trimmed)) {
        return {
          providerId: key.provider,
          effectiveModelId: trimmed,
        };
      }
    }
  }

  // Fallback heuristics for standard provider prefixes when requested directly
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("claude-")) {
    return { providerId: "anthropic", effectiveModelId: trimmed };
  }
  if (/^(?:gpt-|o1(?:-|$)|o3(?:-|$)|o4(?:-|$)|chatgpt-)/.test(lower)) {
    return { providerId: "openai", effectiveModelId: trimmed };
  }
  if (/^(?:nvidia\/|meta\/|mistralai\/|deepseek-ai\/|qwen\/|google\/gemma-)/.test(lower)) {
    return { providerId: "nvidia", effectiveModelId: trimmed };
  }

  throw new GroqProviderError(
    "model_unavailable",
    `Model '${trimmed}' is not registered or discovered for any active AI provider.`,
  );
}

export function resolveProviderIdSyncForModel(modelId: string): KeyVaultProvider {
  const free = getFreeCodingModel(modelId);
  if (free) return "gemini";
  const prefixed = parseProviderPrefixedModelId(modelId);
  if (prefixed) return prefixed.provider;
  const approved = getApprovedModel(modelId);
  if (
    approved &&
    (approved.provider === "gemini" ||
      approved.provider === "groq" ||
      approved.provider === "nvidia" ||
      approved.provider === "openai" ||
      approved.provider === "anthropic")
  ) {
    return approved.provider;
  }
  const lower = modelId.toLowerCase();
  if (lower.startsWith("claude-")) return "anthropic";
  if (/^(?:gpt-|o1(?:-|$)|o3(?:-|$)|o4(?:-|$))/.test(lower)) return "openai";
  if (/^(?:nvidia\/|meta\/|deepseek-ai\/|qwen\/)/.test(lower)) return "nvidia";
  if (/llama-|mixtral-|gpt-oss/.test(lower)) return "groq";
  return "gemini";
}

export type ErenUniversalClientOptions = {
  geminiClient?: ErenModelClient;
  resolveProvider?: (providerId: AiProviderId) => AiProvider;
};

export class ErenUniversalClient implements ErenModelClient {
  private readonly geminiClient: ErenModelClient;
  private readonly resolveProvider: (providerId: AiProviderId) => AiProvider;

  constructor(
    clientOrOptions: ErenModelClient | ErenUniversalClientOptions = defaultErenGeminiClient,
  ) {
    if (
      clientOrOptions &&
      typeof clientOrOptions === "object" &&
      "generateTurn" in clientOrOptions
    ) {
      this.geminiClient = clientOrOptions;
      this.resolveProvider = (id) => providerManager.getProvider(id);
    } else {
      const opts = (clientOrOptions ?? {}) as ErenUniversalClientOptions;
      this.geminiClient = opts.geminiClient ?? defaultErenGeminiClient;
      this.resolveProvider =
        opts.resolveProvider ?? ((id) => providerManager.getProvider(id));
    }
  }

  async generateTurn(input: ErenModelTurnRequest): Promise<ErenModelTurnResponse> {
    const resolved = await resolveUniversalProviderForModel(
      input.model,
      input.ownerId ?? input.userId,
    );

    if (resolved.providerId === "gemini") {
      return this.geminiClient.generateTurn({
        ...input,
        model: resolved.effectiveModelId,
      });
    }

    if (input.signal?.aborted) {
      throw new DOMException("Eren session was cancelled.", "AbortError");
    }

    const remainingMs = input.deadlineAt - Date.now();
    if (remainingMs <= 0) {
      throw new GroqProviderError(
        "timeout",
        "Eren run exceeded its wall-clock deadline before calling the model.",
        false,
      );
    }

    const provider = this.resolveProvider(resolved.providerId);
    const messages = translateGeminiContentsToAiMessages(
      input.systemInstruction,
      input.contents,
    );
    const tools = translateGeminiToolsToAiDefinitions(input.tools);

    const deadlineController = new AbortController();
    let deadlineExpired = false;
    const deadlineTimer = setTimeout(() => {
      deadlineExpired = true;
      deadlineController.abort(new DOMException("Eren turn deadline exceeded.", "AbortError"));
    }, Math.max(50, remainingMs));
    deadlineTimer.unref?.();

    const onParentAbort = () => deadlineController.abort(input.signal?.reason);
    if (input.signal) {
      input.signal.addEventListener("abort", onParentAbort, { once: true });
    }

    const approvedMeta =
      getApprovedModel(input.model) ??
      getApprovedModel(`${resolved.providerId}::${resolved.effectiveModelId}`) ??
      getApprovedModel(resolved.effectiveModelId);

    const hasImages = messages.some(
      (m) =>
        Array.isArray(m.parts) &&
        m.parts.some((p) => p.type === "image_base64" || p.type === "image_url"),
    );
    if (hasImages && approvedMeta && approvedMeta.supportsVision !== true) {
      throw new GroqProviderError(
        "provider_error",
        `Model "${input.model}" does not support image/vision inputs.`,
        false,
        400,
      );
    }

    const aiRequest = {
      model: resolved.effectiveModelId,
      messages,
      ...(typeof input.temperature === "number" ? { temperature: input.temperature } : {}),
      ...(tools.length > 0 && approvedMeta?.supportsTools !== false
        ? { tools, toolChoice: "auto" as const }
        : {}),
      ...(input.responseMimeType === "application/json" &&
      approvedMeta?.supportsStructuredOutput !== false
        ? { structuredOutput: { mimeType: "application/json" as const } }
        : {}),
      ownerId: input.ownerId ?? input.userId,
      signal: deadlineController.signal,
      providerAttemptLimit:
        input.strictModelPolicy || input.allowModelFallback === false ? 1 : undefined,
    };

    try {
      const aiResponse =
        input.onNarrationChunk && approvedMeta?.supportsStreaming !== false
          ? await provider.stream(aiRequest, input.onNarrationChunk)
          : await provider.chat(aiRequest);

      const parts: GeminiPart[] = [];
      if (aiResponse.content && aiResponse.content.trim()) {
        parts.push({ text: redactSecrets(aiResponse.content) });
      }
      if (Array.isArray(aiResponse.toolCalls) && aiResponse.toolCalls.length > 0) {
        const normalizedCalls = normalizeToolCallsForTurn(
          aiResponse.toolCalls.map((call) => ({
            id: call.id,
            name: call.function.name,
            arguments: call.function.arguments,
          })),
          {
            supportsTools: approvedMeta?.supportsTools,
            supportsParallelTools: approvedMeta?.supportsParallelTools,
            modelId: input.model,
            deduplicateExact: true,
          },
        );
        for (const call of normalizedCalls.calls) {
          parts.push({
            functionCall: {
              id: call.id,
              name: call.name,
              args: redactSecretsInObject(call.args),
            },
          });
        }
      }

      if (parts.length === 0) {
        parts.push({ text: "" });
      }

      return {
        content: {
          role: "model",
          parts,
        },
        ...(aiResponse.usage
          ? {
              usage: {
                inputTokens: aiResponse.usage.inputTokens,
                outputTokens: aiResponse.usage.outputTokens,
                totalTokens: aiResponse.usage.totalTokens,
              },
            }
          : {}),
        finishReason: aiResponse.termination?.finishReason,
        modelVersion: aiResponse.model,
        effectiveModel: aiResponse.effectiveModel ?? aiResponse.model,
        keyId: aiResponse.keyId,
        keyLabel: aiResponse.keyLabel,
      };
    } catch (error) {
      if (deadlineExpired && !input.signal?.aborted) {
        throw new GroqProviderError(
          "timeout",
          "Eren run exceeded its wall-clock deadline during model turn.",
          false,
        );
      }
      throw error;
    } finally {
      clearTimeout(deadlineTimer);
      input.signal?.removeEventListener("abort", onParentAbort);
    }
  }

  async groundedSearch(input: {
    model: string;
    query: string;
    deadlineAt?: number;
    ownerId?: string;
    signal?: AbortSignal;
    allowModelFallback?: boolean;
  }): Promise<ErenWebSearchResult> {
    if (this.geminiClient.groundedSearch) {
      return this.geminiClient.groundedSearch(input);
    }
    throw new GroqProviderError(
      "provider_error",
      "Grounded web search is unavailable on the active model client.",
    );
  }
}

export const defaultErenUniversalClient = new ErenUniversalClient(defaultErenGeminiClient);
