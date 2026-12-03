import { getFreeCodingModel } from "@workspace/api-zod";
import { describeModelForDiscovery, getApprovedModel } from "../../ai/model-registry";
import { parseProviderPrefixedModelId } from "../../ai/provider-manager";
import { defaultErenUniversalClient } from "../eren-universal-client";
import {
  estimateUsageCostMicroUsd,
  getCapabilitySpecForModelId,
  selectCapableModelForWorkload,
  type ModelWorkloadKind,
} from "../model-router";
import type {
  ErenModelClient,
  ErenModelTurnRequest,
  ErenModelTurnResponse,
  GeminiContent,
} from "../eren-types";
import type {
  DeepWorkModelSnapshot,
  DeepWorkUsage,
} from "./deepwork-types";

export function buildDeepWorkModelSnapshot(input: {
  selectedModelId?: string | null;
  allowModelFallback?: boolean;
  allowModelEscalation?: boolean;
}): DeepWorkModelSnapshot {
  const requestedId =
    typeof input.selectedModelId === "string" && input.selectedModelId.trim()
      ? input.selectedModelId.trim()
      : "";

  if (!requestedId) {
    throw new Error(
      "DeepWork requires an active Cosmic Agent model selection; no hardcoded fallback model may replace an empty selection.",
    );
  }

  const freeSpec = getFreeCodingModel(requestedId);
  if (freeSpec) {
    const isGemma = freeSpec.id.toLowerCase().includes("gemma");
    return {
      providerId: "gemini",
      modelId: freeSpec.id,
      apiModelId: freeSpec.apiModelId,
      modelDisplayName: freeSpec.displayName,
      generationSettings: {
        thinkingMode: freeSpec.thinkingMode,
        stripSamplingParams: freeSpec.stripSamplingParams,
      },
      contextWindow: freeSpec.contextWindow,
      supportedModalities: freeSpec.supportsVision ? ["text", "image"] : ["text"],
      supportedTools: freeSpec.supportsTools,
      supportsVision: freeSpec.supportsVision,
      credentialSourceReference: "user-key-pool:gemini",
      routingPreferences: {
        allowModelFallback: Boolean(input.allowModelFallback ?? !isGemma),
        allowModelEscalation: Boolean(input.allowModelEscalation ?? false),
        strictUserSelection: input.allowModelFallback !== true,
      },
      capturedAt: new Date().toISOString(),
    };
  }

  const prefixed = parseProviderPrefixedModelId(requestedId);
  const approved = getApprovedModel(prefixed ? prefixed.rawModelId : requestedId);
  if (approved && (!prefixed || approved.provider === prefixed.provider)) {
    const supportsVision = approved.capabilities.includes("vision") || Boolean(approved.supportsVision);
    return {
      providerId: approved.provider,
      modelId: prefixed ? `${prefixed.provider}::${approved.id}` : approved.id,
      apiModelId: approved.apiModelId ?? approved.id,
      modelDisplayName: approved.displayName,
      generationSettings: {
        thinkingMode: approved.supportsThinking ? "level" : "none",
      },
      contextWindow: approved.contextWindow ?? 131_072,
      supportedModalities: supportsVision ? ["text", "image"] : ["text"],
      supportedTools: approved.supportsTools ?? approved.provider === "gemini",
      supportsVision,
      credentialSourceReference: `user-key-pool:${approved.provider}`,
      routingPreferences: {
        allowModelFallback: Boolean(input.allowModelFallback ?? false),
        allowModelEscalation: Boolean(input.allowModelEscalation ?? false),
        strictUserSelection: input.allowModelFallback !== true,
      },
      capturedAt: new Date().toISOString(),
    };
  }

  if (prefixed) {
    const described = describeModelForDiscovery(prefixed.provider, prefixed.rawModelId);
    const supportsVision = Boolean(described.supportsVision);
    return {
      providerId: prefixed.provider,
      modelId: `${prefixed.provider}::${prefixed.rawModelId}`,
      apiModelId: prefixed.rawModelId,
      modelDisplayName: described.label || prefixed.rawModelId,
      generationSettings: {
        thinkingMode: "none",
      },
      contextWindow: described.contextWindow ?? 128_000,
      supportedModalities: supportsVision ? ["text", "image"] : ["text"],
      supportedTools: Boolean(described.supportsTools),
      supportsVision,
      credentialSourceReference: `user-key-pool:${prefixed.provider}`,
      routingPreferences: {
        allowModelFallback: Boolean(input.allowModelFallback ?? false),
        allowModelEscalation: Boolean(input.allowModelEscalation ?? false),
        strictUserSelection: input.allowModelFallback !== true,
      },
      capturedAt: new Date().toISOString(),
    };
  }

  throw new Error(
    `Selected Cosmic Agent model '${requestedId}' is not registered in the approved model catalog.`,
  );
}

export function selectDeepWorkModelSnapshot(input: {
  userId?: string;
  selectedModelId?: string | null;
  workload: ModelWorkloadKind;
  requiresVision?: boolean;
  requiresTools?: boolean;
  allowModelFallback?: boolean;
  allowModelEscalation?: boolean;
}): DeepWorkModelSnapshot {
  const requestedId =
    typeof input.selectedModelId === "string" && input.selectedModelId.trim()
      ? input.selectedModelId.trim()
      : undefined;
  const chosenSpec = selectCapableModelForWorkload({
    ownerId: input.userId,
    workload: input.workload,
    requiresVision: input.requiresVision,
    requiresTools: input.requiresTools,
    preferredModelId: requestedId,
    allowModelFallback: input.allowModelFallback,
  });
  return buildDeepWorkModelSnapshot({
    selectedModelId: chosenSpec.modelId,
    allowModelFallback: input.allowModelFallback,
    allowModelEscalation: input.allowModelEscalation,
  });
}

export function validateModelCapabilitiesForDeepWork(
  snapshot: DeepWorkModelSnapshot,
  requirements: {
    requiresVision?: boolean;
    requiresTools?: boolean;
    estimatedPromptTokens?: number;
  },
): { ok: true } | { ok: false; reason: string } {
  if (requirements.requiresVision && !snapshot.supportsVision) {
    return {
      ok: false,
      reason: `Selected model '${snapshot.modelDisplayName}' (${snapshot.modelId}) is text-only and does not support vision inputs required by this DeepWork task. Switch Cosmic Agent's model selector to a vision-capable model before retrying.`,
    };
  }
  if (requirements.requiresTools && !snapshot.supportedTools) {
    return {
      ok: false,
      reason: `Selected model '${snapshot.modelDisplayName}' (${snapshot.modelId}) does not support native structured function calling required for tool-driven DeepWork execution.`,
    };
  }
  if (
    typeof requirements.estimatedPromptTokens === "number" &&
    requirements.estimatedPromptTokens > snapshot.contextWindow * 0.9
  ) {
    return {
      ok: false,
      reason: `Estimated prompt (${requirements.estimatedPromptTokens} tokens) exceeds safe context window (${snapshot.contextWindow}) of '${snapshot.modelDisplayName}'.`,
    };
  }
  return { ok: true };
}

export async function executeDeepWorkModelTurn(input: {
  snapshot: DeepWorkModelSnapshot;
  userId: string;
  systemInstruction: string;
  tools: Array<{ functionDeclarations: unknown[] }>;
  contents: GeminiContent[];
  deadlineAt: number;
  signal?: AbortSignal;
  modelClient?: ErenModelClient;
}): Promise<{
  response: ErenModelTurnResponse;
  usageDelta: {
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    totalTokens: number;
    estimatedCostMicroUsd: number;
  };
}> {
  const { snapshot } = input;
  const activeClient = input.modelClient ?? defaultErenUniversalClient;
  const supportedProviders = new Set(["gemini", "groq", "nvidia", "openai", "anthropic"]);
  if (!input.modelClient && !supportedProviders.has(snapshot.providerId)) {
    throw new Error(
      `Unsupported DeepWork provider '${snapshot.providerId}' for model '${snapshot.modelId}'.`,
    );
  }

  const req: ErenModelTurnRequest = {
    model: snapshot.modelId,
    systemInstruction: input.systemInstruction,
    tools: input.tools,
    contents: input.contents,
    deadlineAt: input.deadlineAt,
    ownerId: input.userId,
    userId: input.userId,
    signal: input.signal,
    allowModelFallback: snapshot.routingPreferences.allowModelFallback,
    allowEscalation: snapshot.routingPreferences.allowModelEscalation,
    strictModelPolicy: snapshot.routingPreferences.strictUserSelection,
  };
  const response: ErenModelTurnResponse = await activeClient.generateTurn(req);

  const inputTokens = response.usage?.inputTokens ?? 0;
  const outputTokens = response.usage?.outputTokens ?? 0;
  const cachedTokens = response.usage?.cachedTokens ?? 0;
  const totalTokens = response.usage?.totalTokens ?? inputTokens + outputTokens;
  const effectiveModelId = response.effectiveModel ?? snapshot.modelId;
  const spec = getCapabilitySpecForModelId(effectiveModelId);
  const estimatedCostMicroUsd = spec
    ? estimateUsageCostMicroUsd({
        spec,
        inputTokens,
        outputTokens,
      })
    : 0;

  return {
    response,
    usageDelta: {
      inputTokens,
      outputTokens,
      cachedTokens,
      totalTokens,
      estimatedCostMicroUsd,
    },
  };
}

export type DeepWorkProviderErrorCategory =
  | "rate_limit"
  | "transient_network"
  | "context_length"
  | "permanent";

export interface ClassifiedDeepWorkProviderError {
  category: DeepWorkProviderErrorCategory;
  retryable: boolean;
  retryAfterMs?: number;
  message: string;
}

export function classifyDeepWorkProviderError(
  err: unknown,
): ClassifiedDeepWorkProviderError {
  const errObj =
    err && typeof err === "object" ? (err as Record<string, unknown>) : null;
  const msg = err instanceof Error ? err.message : String(err ?? "");
  const code = typeof errObj?.code === "string" ? errObj.code : "";
  const status =
    typeof errObj?.status === "number"
      ? errObj.status
      : typeof errObj?.statusCode === "number"
        ? errObj.statusCode
        : undefined;

  let retryAfterMs: number | undefined;
  if (typeof errObj?.retryAfterMs === "number" && Number.isFinite(errObj.retryAfterMs)) {
    retryAfterMs = Math.max(200, Math.min(120_000, errObj.retryAfterMs));
  } else if (errObj?.headers && typeof errObj.headers === "object") {
    const headers = errObj.headers as Record<string, unknown>;
    const rawHeader = headers["retry-after"] ?? headers["Retry-After"];
    const parsedSec = typeof rawHeader === "string" ? Number(rawHeader) : typeof rawHeader === "number" ? rawHeader : NaN;
    if (Number.isFinite(parsedSec) && parsedSec > 0) {
      retryAfterMs = Math.max(200, Math.min(120_000, Math.round(parsedSec * 1_000)));
    }
  } else {
    const match = /retry[-_\s]?after[:=\s]+(\d+(?:\.\d+)?)\s*(ms|s|sec)?/i.exec(msg);
    if (match) {
      const val = Number(match[1]);
      const unit = (match[2] ?? "s").toLowerCase();
      if (Number.isFinite(val) && val > 0) {
        retryAfterMs = Math.max(
          200,
          Math.min(120_000, Math.round(unit === "ms" ? val : val * 1_000)),
        );
      }
    }
  }

  if (
    status === 429 ||
    /\b429\b|rate\s*limit|too\s+many\s+requests|resource_exhausted|quota\s+exceeded/i.test(
      `${code} ${msg}`,
    )
  ) {
    return { category: "rate_limit", retryable: true, retryAfterMs, message: msg };
  }

  if (
    /context[_\s-]*length|maximum\s+context|prompt\s+is\s+too\s+long|exceeds.*(?:context|token)\s*(?:window|limit)|too\s+many\s+tokens/i.test(
      `${code} ${msg}`,
    )
  ) {
    return { category: "context_length", retryable: true, message: msg };
  }

  if (
    status === 401 ||
    status === 403 ||
    status === 404 ||
    /\b(401|403)\b|invalid\s*api\s*key|unauthorized|permission\s*denied|unsupported\s+deepwork\s+provider|not\s+registered\s+in\s+the\s+approved/i.test(
      `${code} ${msg}`,
    )
  ) {
    return { category: "permanent", retryable: false, message: msg };
  }

  if (
    status === 408 ||
    (typeof status === "number" && status >= 500 && status < 600) ||
    /ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|UND_ERR_CONNECT_TIMEOUT|AbortError/i.test(
      code || (err instanceof Error ? err.name : ""),
    ) ||
    /\b(500|502|503|504|408)\b|timeout|timed\s*out|econnreset|etimedout|eai_again|socket\s+hang\s+up|fetch\s+failed|temporarily\s+unavailable|service\s+unavailable|overloaded/i.test(
      msg,
    )
  ) {
    return { category: "transient_network", retryable: true, message: msg };
  }

  return { category: "permanent", retryable: false, message: msg };
}

export function boundDeepWorkToolResult(
  result: Record<string, unknown>,
  maxSerializedChars = 24_000,
): Record<string, unknown> {
  const raw = JSON.stringify(result);
  if (raw.length <= maxSerializedChars) {
    return result;
  }
  return {
    ok: result.ok ?? true,
    truncated: true,
    originalBytes: raw.length,
    preview: raw.slice(0, maxSerializedChars),
    note: "Tool output truncated to stay within DeepWork context and checkpoint memory bounds.",
  };
}

export function compactDeepWorkContents(
  contents: GeminiContent[],
  contextWindow = 131_072,
  maxMessages = 28,
): { contents: GeminiContent[]; compacted: boolean } {
  const maxCharsBudget = Math.max(40_000, Math.min(240_000, Math.floor(contextWindow * 2.2)));
  const totalChars = contents.reduce((sum, msg) => sum + JSON.stringify(msg).length, 0);
  if (contents.length <= maxMessages && totalChars <= maxCharsBudget) {
    return { contents, compacted: false };
  }
  if (contents.length <= 4) {
    return { contents, compacted: false };
  }

  const head = contents[0];
  let tailStart = Math.max(1, contents.length - Math.min(12, Math.max(4, maxMessages - 2)));
  // Do not start tail on a functionResponse user message detached from its model functionCall
  while (
    tailStart < contents.length - 1 &&
    contents[tailStart]?.role === "user" &&
    contents[tailStart]?.parts?.some((p) => Boolean(p.functionResponse))
  ) {
    tailStart += 1;
  }

  const droppedCount = Math.max(0, tailStart - 1);
  if (droppedCount === 0) {
    return { contents, compacted: false };
  }

  const droppedSummaryLines: string[] = [];
  for (let i = 1; i < tailStart; i += 1) {
    const entry = contents[i];
    const toolCalls = (entry?.parts ?? [])
      .filter((p) => Boolean(p.functionCall?.name))
      .map((p) => p.functionCall!.name);
    const toolResults = (entry?.parts ?? [])
      .filter((p) => Boolean(p.functionResponse?.name))
      .map((p) => p.functionResponse!.name);
    const snippet = (entry?.parts ?? [])
      .map((p) => (typeof p.text === "string" ? p.text : ""))
      .filter(Boolean)
      .join(" ")
      .replace(/\s+/g, " ")
      .slice(0, 140);
    if (toolCalls.length > 0) {
      droppedSummaryLines.push(`- Model called: ${toolCalls.join(", ")}`);
    } else if (toolResults.length > 0) {
      droppedSummaryLines.push(`- Tool results: ${toolResults.join(", ")}`);
    } else if (snippet) {
      droppedSummaryLines.push(`- ${entry.role}: ${snippet}`);
    }
  }

  const compactionNote: GeminiContent = {
    role: "user",
    parts: [
      {
        text: `[Context Compaction Summary: ${droppedCount} earlier messages archived to bound memory & token usage]\n${droppedSummaryLines.slice(-20).join("\n")}`,
      },
    ],
  };

  return {
    contents: [head, compactionNote, ...contents.slice(tailStart)],
    compacted: true,
  };
}

export function applyUsageDelta(
  usage: DeepWorkUsage,
  delta: {
    inputTokens?: number;
    outputTokens?: number;
    cachedTokens?: number;
    totalTokens?: number;
    estimatedCostMicroUsd?: number;
    stepsExecuted?: number;
    turnsExecuted?: number;
    toolCallsExecuted?: number;
    rateLimitRetries?: number;
    transientRetries?: number;
    titanCalls?: number;
  },
  startedAtMs?: number,
): DeepWorkUsage {
  const inputTokens = usage.inputTokens + (delta.inputTokens ?? 0);
  const outputTokens = usage.outputTokens + (delta.outputTokens ?? 0);
  const cachedTokens = usage.cachedTokens + (delta.cachedTokens ?? 0);
  const totalTokens =
    usage.totalTokens + (delta.totalTokens ?? (delta.inputTokens ?? 0) + (delta.outputTokens ?? 0));
  return {
    stepsExecuted: usage.stepsExecuted + (delta.stepsExecuted ?? 0),
    turnsExecuted: usage.turnsExecuted + (delta.turnsExecuted ?? 0),
    toolCallsExecuted: usage.toolCallsExecuted + (delta.toolCallsExecuted ?? 0),
    inputTokens,
    outputTokens,
    cachedTokens,
    totalTokens,
    estimatedCostMicroUsd: usage.estimatedCostMicroUsd + (delta.estimatedCostMicroUsd ?? 0),
    elapsedMs: startedAtMs ? Math.max(usage.elapsedMs, Date.now() - startedAtMs) : usage.elapsedMs,
    rateLimitRetries: usage.rateLimitRetries + (delta.rateLimitRetries ?? 0),
    transientRetries: (usage.transientRetries ?? 0) + (delta.transientRetries ?? 0),
    titanCalls: usage.titanCalls + (delta.titanCalls ?? 0),
  };
}
