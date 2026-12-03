import crypto from "node:crypto";
import {
  DEFAULT_FLAGSHIP_MODEL_ID,
  DEFAULT_WORKHORSE_MODEL_ID,
  FREE_CODING_MODEL_REGISTRY,
  getFreeCodingModel,
} from "@workspace/api-zod";
import {
  db,
  mobileAutonomyModelDecisionsTable,
  type ModelRoutingCategory,
} from "@workspace/db";
import { resolveKeySource } from "../keys/user-key-pool";
import { KEY_VAULT_PROVIDERS, type KeyVaultProvider } from "../keys/key-vault-crypto";
import { canAttemptModel, canAttemptProvider } from "../ai/provider-resilience";
import {
  ALL_MODELS,
  describeModelForDiscovery,
  getApprovedModel,
} from "../ai/model-registry";
import { parseProviderPrefixedModelId } from "../ai/provider-manager";
import { isGemmaModel } from "./eren-gemini-client";
import { defaultErenUniversalClient } from "./eren-universal-client";
import type {
  ErenModelClient,
  ErenModelTurnRequest,
  ErenModelTurnResponse,
  GeminiContent,
} from "./eren-types";

export type { ModelRoutingCategory };

export type ModelTaskType =
  | "routine_planning"
  | "capability_selection"
  | "element_selection"
  | "status_classification"
  | "intent_classification"
  | "tool_orchestration"
  | "simple_recovery"
  | "text_reasoning"
  | "extraction"
  | "summarization"
  | "structured_analysis"
  | "screenshot_understanding"
  | "visual_grounding"
  | "ambiguous_ui_disambiguation"
  | "captcha_or_login_inspection"
  | "visual_verification"
  | "high_stakes_planning"
  | "complex_recovery"
  | "deep_browser_reasoning"
  | "escalation"
  | "planning"
  | "research"
  | "coding"
  | "tool_execution"
  | "vision"
  | "long_context_synthesis";

export type ModelWorkloadKind =
  | "planning"
  | "research"
  | "coding"
  | "tool_execution"
  | "vision"
  | "long_context_synthesis";

export interface ModelCapabilitySpec {
  modelId: string;
  apiModelId: string;
  displayName: string;
  category: ModelRoutingCategory;
  provider:
    | "gemini"
    | "gemma"
    | "groq"
    | "nvidia"
    | "openai"
    | "anthropic"
    | "freellmapi"
    | "omniroute"
    | "universal"
    | "fixture";
  supportsVision: boolean;
  supportsTools: boolean;
  supportsParallelTools: boolean;
  supportsStructuredOutput: boolean;
  supportsBrowserInteraction: boolean;
  maxInputTokens: number;
  maxPayloadTokens: number;
  stripSamplingParams: boolean;
  inputMicroUsdPer1M: number;
  outputMicroUsdPer1M: number;
  tierPriority: number;
}

export interface ModelRoutingRequest {
  taskType: ModelTaskType;
  requiresVision?: boolean;
  requiresTools?: boolean;
  requiresStructuredOutput?: boolean;
  requiresBrowserInteraction?: boolean;
  complexity?: "low" | "medium" | "high";
  previousFailures?: number;
  estimatedInputTokens?: number;
  preferredCategory?: ModelRoutingCategory;
  explicitModelId?: string;
  allowEscalation?: boolean;
  maxEscalations?: number;
  escalationCount?: number;
  currentCategory?: ModelRoutingCategory;
  currentModelId?: string;
  escalationHistory?: string[];
  forceEscalateReason?: string;
}

export interface ModelRoutingDecision {
  requestedCategory: ModelRoutingCategory;
  selectedCategory: ModelRoutingCategory;
  selectedSpec: ModelCapabilitySpec;
  capabilityCheckPassed: boolean;
  capabilityCheckReason?: string;
  escalatedFromModel?: string;
  fallbackFromModel?: string;
  reason: string;
}

export class ModelCapabilityError extends Error {
  readonly code = "CAPABILITY_MISMATCH";
  readonly modelId: string;
  readonly reason: string;

  constructor(modelId: string, reason: string) {
    super(`Capability check failed for '${modelId}': ${reason}`);
    this.name = "ModelCapabilityError";
    this.modelId = modelId;
    this.reason = reason;
  }
}

export interface RoutedModelCallInput extends ModelRoutingRequest {
  taskId?: string;
  userId?: string;
  executionId?: string;
  stepIndex?: number;
  turnRequest: Omit<ErenModelTurnRequest, "model">;
  adapter?: RoutedModelAdapter;
}

export interface RoutedModelCallResult {
  decision: ModelRoutingDecision;
  response: ErenModelTurnResponse;
  estimatedCostMicroUsd: number;
  latencyMs: number;
}

export interface RoutedModelAdapter {
  provider:
    | "gemini"
    | "gemma"
    | "groq"
    | "nvidia"
    | "openai"
    | "anthropic"
    | "universal"
    | "fixture";
  executeTurn(input: {
    spec: ModelCapabilitySpec;
    request: ErenModelTurnRequest;
  }): Promise<ErenModelTurnResponse>;
}

const DEFAULT_CATEGORY_ORDER: readonly ModelRoutingCategory[] = [
  "gemma",
  "flash_lite",
  "vision",
  "advanced",
];

function parseEnvPricingOverrides(): Record<
  string,
  { inputMicroUsdPer1M?: number; outputMicroUsdPer1M?: number }
> {
  const raw = process.env.EREN_MODEL_PRICING_JSON?.trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<
        string,
        { inputMicroUsdPer1M?: number; outputMicroUsdPer1M?: number }
      >;
    }
  } catch {
    // Ignore invalid JSON override
  }
  return {};
}

function defaultPricingForCategory(category: ModelRoutingCategory): {
  inputMicroUsdPer1M: number;
  outputMicroUsdPer1M: number;
} {
  switch (category) {
    case "gemma":
      return { inputMicroUsdPer1M: 40_000, outputMicroUsdPer1M: 120_000 };
    case "flash_lite":
      return { inputMicroUsdPer1M: 100_000, outputMicroUsdPer1M: 400_000 };
    case "vision":
      return { inputMicroUsdPer1M: 300_000, outputMicroUsdPer1M: 1_500_000 };
    case "advanced":
      return { inputMicroUsdPer1M: 1_250_000, outputMicroUsdPer1M: 5_000_000 };
  }
}

export function buildModelCapabilityRegistry(): Record<
  ModelRoutingCategory,
  ModelCapabilitySpec
> {
  const pricingOverrides = parseEnvPricingOverrides();

  const flashLiteId =
    process.env.EREN_MODEL_FLASH_LITE?.trim() || DEFAULT_WORKHORSE_MODEL_ID;
  const gemmaId =
    process.env.EREN_MODEL_GEMMA?.trim() || "gemma-4-31b-it";
  const visionId =
    process.env.EREN_MODEL_VISION?.trim() || "gemini-3-flash";
  const advancedId =
    process.env.EREN_MODEL_ADVANCED?.trim() || DEFAULT_FLAGSHIP_MODEL_ID;

  const makeSpec = (
    category: ModelRoutingCategory,
    modelId: string,
    tierPriority: number,
  ): ModelCapabilitySpec => {
    const reg = getFreeCodingModel(modelId);
    const isGemma = isGemmaModel(modelId) || category === "gemma";
    const gemmaVisionEnv = process.env.EREN_GEMMA_SUPPORTS_VISION === "true";
    const basePricing = defaultPricingForCategory(category);
    const overridePricing = pricingOverrides[modelId] ?? pricingOverrides[category];

    const supportsVision = isGemma
      ? Boolean(reg?.supportsVision || gemmaVisionEnv)
      : Boolean(reg?.supportsVision ?? true);

    return {
      modelId: reg?.id ?? modelId,
      apiModelId: reg?.apiModelId ?? modelId,
      displayName: reg?.displayName ?? modelId,
      category,
      provider: isGemma ? "gemma" : "gemini",
      supportsVision,
      supportsTools: reg?.supportsTools ?? true,
      supportsParallelTools: true,
      supportsStructuredOutput: true,
      supportsBrowserInteraction: !isGemma,
      maxInputTokens: reg?.contextWindow ?? 128_000,
      maxPayloadTokens: Math.min(reg?.contextWindow ?? 128_000, 128_000),
      stripSamplingParams: Boolean(reg?.stripSamplingParams),
      inputMicroUsdPer1M:
        typeof overridePricing?.inputMicroUsdPer1M === "number"
          ? overridePricing.inputMicroUsdPer1M
          : basePricing.inputMicroUsdPer1M,
      outputMicroUsdPer1M:
        typeof overridePricing?.outputMicroUsdPer1M === "number"
          ? overridePricing.outputMicroUsdPer1M
          : basePricing.outputMicroUsdPer1M,
      tierPriority,
    };
  };

  return {
    gemma: makeSpec("gemma", gemmaId, 1),
    flash_lite: makeSpec("flash_lite", flashLiteId, 2),
    vision: makeSpec("vision", visionId, 3),
    advanced: makeSpec("advanced", advancedId, 4),
  };
}

export function getCapabilitySpecForModelId(
  modelId: string,
): ModelCapabilitySpec | null {
  const registry = buildModelCapabilityRegistry();
  for (const spec of Object.values(registry)) {
    if (spec.modelId === modelId || spec.apiModelId === modelId) {
      return spec;
    }
  }
  const reg = getFreeCodingModel(modelId);
  if (reg) {
    const category: ModelRoutingCategory =
      reg.family === "gemma-4"
        ? "gemma"
        : reg.tier === 2
          ? "flash_lite"
          : reg.id === DEFAULT_FLAGSHIP_MODEL_ID || reg.tier === 1
            ? reg.supportsVision && reg.id.includes("flash") && reg.id !== "gemini-3.8-flash"
              ? "vision"
              : "advanced"
            : "flash_lite";
    const pricing = defaultPricingForCategory(category);
    return {
      modelId: reg.id,
      apiModelId: reg.apiModelId,
      displayName: reg.displayName,
      category,
      provider: reg.family === "gemma-4" ? "gemma" : "gemini",
      supportsVision: reg.supportsVision,
      supportsTools: reg.supportsTools,
      supportsParallelTools: true,
      supportsStructuredOutput: true,
      supportsBrowserInteraction: reg.family !== "gemma-4",
      maxInputTokens: reg.contextWindow,
      maxPayloadTokens: Math.min(reg.contextWindow, 128_000),
      stripSamplingParams: Boolean(reg.stripSamplingParams),
      ...pricing,
      tierPriority: category === "gemma" ? 1 : category === "flash_lite" ? 2 : category === "vision" ? 3 : 4,
    };
  }

  const prefixed = parseProviderPrefixedModelId(modelId);
  const approved = getApprovedModel(prefixed ? prefixed.rawModelId : modelId);
  if (approved && approved.provider !== "antigravity" && (!prefixed || approved.provider === prefixed.provider)) {
    const supportsVision = Boolean(approved.supportsVision || approved.capabilities.includes("vision"));
    const category: ModelRoutingCategory = supportsVision
      ? "vision"
      : approved.tier === 1
        ? "advanced"
        : "flash_lite";
    const fallbackPricing = defaultPricingForCategory(category);
    const inputMicroUsdPer1M =
      typeof approved.pricing?.inputPerMillionUsd === "number"
        ? Math.round(approved.pricing.inputPerMillionUsd * 1_000_000)
        : fallbackPricing.inputMicroUsdPer1M;
    const outputMicroUsdPer1M =
      typeof approved.pricing?.outputPerMillionUsd === "number"
        ? Math.round(approved.pricing.outputPerMillionUsd * 1_000_000)
        : fallbackPricing.outputMicroUsdPer1M;
    const contextWin = approved.contextWindow ?? 128_000;
    return {
      modelId: prefixed ? `${prefixed.provider}::${approved.id}` : approved.id,
      apiModelId: approved.apiModelId ?? approved.id,
      displayName: approved.displayName,
      category,
      provider: approved.provider,
      supportsVision,
      supportsTools: Boolean(approved.supportsTools),
      supportsParallelTools: approved.supportsParallelTools ?? true,
      supportsStructuredOutput: Boolean(approved.supportsStructuredOutput ?? approved.supportsTools),
      supportsBrowserInteraction: supportsVision,
      maxInputTokens: contextWin,
      maxPayloadTokens: Math.min(contextWin, 128_000),
      stripSamplingParams: false,
      inputMicroUsdPer1M,
      outputMicroUsdPer1M,
      tierPriority: category === "vision" ? 3 : category === "advanced" ? 4 : 2,
    };
  }

  if (prefixed) {
    const described = describeModelForDiscovery(prefixed.provider, prefixed.rawModelId);
    const category: ModelRoutingCategory = described.supportsVision ? "vision" : "flash_lite";
    const pricing = defaultPricingForCategory(category);
    const contextWin = described.contextWindow ?? 128_000;
    return {
      modelId: `${prefixed.provider}::${prefixed.rawModelId}`,
      apiModelId: prefixed.rawModelId,
      displayName: described.label || prefixed.rawModelId,
      category,
      provider: prefixed.provider,
      supportsVision: Boolean(described.supportsVision),
      supportsTools: Boolean(described.supportsTools),
      supportsParallelTools: true,
      supportsStructuredOutput: Boolean(described.supportsStructuredOutput),
      supportsBrowserInteraction: Boolean(described.supportsVision),
      maxInputTokens: contextWin,
      maxPayloadTokens: Math.min(contextWin, 128_000),
      stripSamplingParams: false,
      ...pricing,
      tierPriority: category === "vision" ? 3 : 2,
    };
  }

  return null;
}

export function contentsContainImages(contents: GeminiContent[]): boolean {
  for (const turn of contents) {
    for (const part of turn.parts ?? []) {
      if (part.inlineData && typeof part.inlineData.data === "string" && part.inlineData.data.length > 0) {
        return true;
      }
    }
  }
  return false;
}

export function estimateUsageCostMicroUsd(input: {
  spec: ModelCapabilitySpec;
  inputTokens: number;
  outputTokens: number;
}): number {
  const inCost = (Math.max(0, input.inputTokens) / 1_000_000) * input.spec.inputMicroUsdPer1M;
  const outCost = (Math.max(0, input.outputTokens) / 1_000_000) * input.spec.outputMicroUsdPer1M;
  return Math.max(0, Math.round(inCost + outCost));
}

export function checkModelCapabilityRequirements(
  spec: ModelCapabilitySpec,
  req: {
    requiresVision?: boolean;
    requiresTools?: boolean;
    requiresStructuredOutput?: boolean;
    requiresBrowserInteraction?: boolean;
    estimatedInputTokens?: number;
  },
): { ok: boolean; reason?: string } {
  if (req.requiresVision && !spec.supportsVision) {
    return {
      ok: false,
      reason: `Model '${spec.modelId}' (provider=${spec.provider}) does not support vision/image inputs.`,
    };
  }
  if (req.requiresBrowserInteraction && !spec.supportsBrowserInteraction) {
    return {
      ok: false,
      reason: `Model '${spec.modelId}' (provider=${spec.provider}) is text-first and cannot drive interactive Cloud Browser actions.`,
    };
  }
  if (req.requiresTools && !spec.supportsTools) {
    return {
      ok: false,
      reason: `Model '${spec.modelId}' does not support tool/function calling.`,
    };
  }
  if (req.requiresStructuredOutput && !spec.supportsStructuredOutput) {
    return {
      ok: false,
      reason: `Model '${spec.modelId}' does not support structured output.`,
    };
  }
  if (
    typeof req.estimatedInputTokens === "number" &&
    req.estimatedInputTokens > spec.maxInputTokens
  ) {
    return {
      ok: false,
      reason: `Estimated input tokens (${req.estimatedInputTokens}) exceed context window (${spec.maxInputTokens}) of '${spec.modelId}'.`,
    };
  }
  return { ok: true };
}

export interface ErenModelSuitabilityAssessment {
  modelId: string;
  suitable: boolean;
  severity: "none" | "advisory" | "warning";
  message?: string;
  reasons: string[];
  recommendedModels: string[];
}

export function assessModelSuitabilityForEffort(input: {
  modelId: string;
  effortTier: "conversation" | "small_execution" | "standard_engineering" | "deep_engineering" | "long_horizon_engineering";
  requiresVision?: boolean;
  requiresTools?: boolean;
  hasUiScope?: boolean;
  hasDatabaseScope?: boolean;
  allowModelFallback?: boolean;
}): ErenModelSuitabilityAssessment {
  const modelId = (input.modelId || "").trim();
  if (!modelId || input.effortTier === "conversation" || input.effortTier === "small_execution") {
    return {
      modelId,
      suitable: true,
      severity: "none",
      reasons: [],
      recommendedModels: [],
    };
  }

  const spec = getCapabilitySpecForModelId(modelId);
  const reasons: string[] = [];
  const registry = buildModelCapabilityRegistry();
  const isDeepTier =
    input.effortTier === "deep_engineering" || input.effortTier === "long_horizon_engineering";

  if (!spec) {
    return {
      modelId,
      suitable: !isDeepTier,
      severity: isDeepTier ? "advisory" : "none",
      reasons: isDeepTier
        ? [`Model '${modelId}' has unverified capability metadata for deep engineering.`]
        : [],
      recommendedModels: [registry.advanced.modelId, registry.vision.modelId],
      ...(isDeepTier
        ? {
            message: `Selected model '${modelId}' is not in the verified capability catalog; for complex deep engineering consider '${registry.advanced.modelId}'. Keeping your selected model.`,
          }
        : {}),
    };
  }

  if (input.requiresTools && !spec.supportsTools) {
    reasons.push(`Model '${spec.modelId}' does not support native tool/function calling.`);
  }
  if ((input.requiresVision || input.hasUiScope) && !spec.supportsVision) {
    reasons.push(
      `Model '${spec.modelId}' lacks multimodal vision input support for inspecting visual QA screenshots.`,
    );
  }
  if (isDeepTier && spec.maxInputTokens < 64_000) {
    reasons.push(
      `Model '${spec.modelId}' has a compact context window (${spec.maxInputTokens} tokens); deep engineering workflows benefit from >= 64K tokens.`,
    );
  }
  if (isDeepTier && (spec.category === "gemma" || spec.provider === "gemma" || /flash-lite|mini|7b|8b/i.test(spec.modelId))) {
    reasons.push(
      `Model '${spec.modelId}' is a lightweight/fast tier model; sustained multi-file architecture & verification may benefit from '${registry.advanced.modelId}'.`,
    );
  }

  if (reasons.length === 0) {
    return {
      modelId: spec.modelId,
      suitable: true,
      severity: "none",
      reasons: [],
      recommendedModels: [],
    };
  }

  const recommended = Array.from(
    new Set(
      [
        input.hasUiScope || input.requiresVision ? registry.vision.modelId : registry.advanced.modelId,
        registry.advanced.modelId,
      ].filter((id) => id && id !== spec.modelId),
    ),
  );

  const severity: "advisory" | "warning" =
    reasons.some((r) => r.includes("does not support") || r.includes("compact context"))
      ? "warning"
      : "advisory";

  const respectPolicy =
    input.allowModelFallback === false
      ? "Strict user model selection is active (no automatic switch performed)."
      : "Respecting your selected model for foreground execution unless explicit escalation is triggered.";

  return {
    modelId: spec.modelId,
    suitable: false,
    severity,
    message: `Capability advisory for '${spec.modelId}' on ${input.effortTier}: ${reasons.join(" ")} Recommended: ${recommended.join(", ")}. ${respectPolicy}`,
    reasons,
    recommendedModels: recommended,
  };
}

function inferRequestedCategory(req: ModelRoutingRequest): {
  category: ModelRoutingCategory;
  reason: string;
} {
  if (req.preferredCategory) {
    return {
      category: req.preferredCategory,
      reason: `Explicitly requested category '${req.preferredCategory}' for ${req.taskType}.`,
    };
  }

  if (req.forceEscalateReason) {
    return {
      category: "advanced",
      reason: `Escalating for ${req.taskType}: ${req.forceEscalateReason}.`,
    };
  }

  if ((req.previousFailures ?? 0) >= 2) {
    return {
      category: "advanced",
      reason: `Escalating to advanced Gemini after ${req.previousFailures} prior failure(s).`,
    };
  }

  if (
    req.requiresVision ||
    req.taskType === "vision" ||
    req.taskType === "screenshot_understanding" ||
    req.taskType === "visual_grounding" ||
    req.taskType === "ambiguous_ui_disambiguation" ||
    req.taskType === "captcha_or_login_inspection" ||
    req.taskType === "visual_verification"
  ) {
    return {
      category: "vision",
      reason: `Task '${req.taskType}' requires visual/screenshot understanding.`,
    };
  }

  if (
    req.complexity === "high" ||
    req.taskType === "high_stakes_planning" ||
    req.taskType === "complex_recovery" ||
    req.taskType === "deep_browser_reasoning" ||
    req.taskType === "planning" ||
    req.taskType === "long_context_synthesis" ||
    req.taskType === "escalation"
  ) {
    return {
      category: "advanced",
      reason: `High-complexity or high-stakes task '${req.taskType}' routed to advanced tier.`,
    };
  }

  if (
    req.taskType === "text_reasoning" ||
    req.taskType === "extraction" ||
    req.taskType === "summarization" ||
    req.taskType === "structured_analysis" ||
    req.taskType === "intent_classification"
  ) {
    return {
      category: "gemma",
      reason: `Text-first ${req.taskType} routed efficiently to Gemma.`,
    };
  }

  return {
    category: "flash_lite",
    reason: `Routine orchestration task '${req.taskType}' routed to workhorse tier.`,
  };
}

export function selectCapableModelForWorkload(input: {
  ownerId?: string;
  workload: ModelWorkloadKind;
  requiresVision?: boolean;
  requiresTools?: boolean;
  requiresStructuredOutput?: boolean;
  minContextWindow?: number;
  preferredModelId?: string;
  allowModelFallback?: boolean;
}): ModelCapabilitySpec {
  const requiresVision = Boolean(input.requiresVision || input.workload === "vision");
  const requiresTools = input.requiresTools ?? input.workload === "tool_execution";
  const minContextWindow =
    input.minContextWindow ??
    (input.workload === "long_context_synthesis" ? 200_000 : 32_000);

  if (input.preferredModelId?.trim()) {
    const explicitSpec = getCapabilitySpecForModelId(input.preferredModelId.trim());
    if (!explicitSpec) {
      throw new ModelCapabilityError(
        input.preferredModelId.trim(),
        "Requested model is not in the approved model capability registry.",
      );
    }
    const check = checkModelCapabilityRequirements(explicitSpec, {
      requiresVision,
      requiresTools,
      requiresStructuredOutput: input.requiresStructuredOutput,
      estimatedInputTokens: minContextWindow > explicitSpec.maxInputTokens ? minContextWindow : undefined,
    });
    if (check.ok) {
      return explicitSpec;
    }
    if (input.allowModelFallback === false) {
      throw new ModelCapabilityError(explicitSpec.modelId, check.reason!);
    }
  }

  if (input.allowModelFallback === false && !input.preferredModelId?.trim()) {
    throw new ModelCapabilityError(
      "unspecified",
      "Strict model policy enabled with no explicit model selected.",
    );
  }

  const workloadTagMap: Record<ModelWorkloadKind, string[]> = {
    planning: ["reasoning", "long_context"],
    research: ["research", "long_context", "reasoning"],
    coding: ["coding", "agentic_tools"],
    tool_execution: ["agentic_tools", "coding"],
    vision: ["vision", "multimodal"],
    long_context_synthesis: ["long_context", "research"],
  };
  const desiredTags = workloadTagMap[input.workload] ?? ["coding"];
  const keyVaultProviders = new Set(["gemini", "groq", "nvidia", "openai", "anthropic"]);

  const candidates = ALL_MODELS.filter((m) => m.enabled && m.provider !== "antigravity")
    .map((m) => ({ model: m, spec: getCapabilitySpecForModelId(m.id) }))
    .filter((item): item is { model: typeof ALL_MODELS[number]; spec: ModelCapabilitySpec } => Boolean(item.spec))
    .filter(({ spec }) => {
      const check = checkModelCapabilityRequirements(spec, {
        requiresVision,
        requiresTools,
        requiresStructuredOutput: input.requiresStructuredOutput,
      });
      if (!check.ok || spec.maxInputTokens < minContextWindow) return false;
      if (keyVaultProviders.has(spec.provider)) {
        const providerAttempt = canAttemptProvider(input.ownerId, spec.provider as KeyVaultProvider);
        if (!providerAttempt.allowed) return false;
        const modelAttempt = canAttemptModel(input.ownerId, spec.provider as KeyVaultProvider, spec.apiModelId);
        if (!modelAttempt.allowed) return false;
      }
      return true;
    })
    .sort((a, b) => {
      const aTagHits = desiredTags.filter((tag) => a.model.workloadTags?.includes(tag as never)).length;
      const bTagHits = desiredTags.filter((tag) => b.model.workloadTags?.includes(tag as never)).length;
      if (bTagHits !== aTagHits) return bTagHits - aTagHits;
      if (Number(b.model.recommended) !== Number(a.model.recommended)) {
        return Number(b.model.recommended) - Number(a.model.recommended);
      }
      return b.spec.maxInputTokens - a.spec.maxInputTokens;
    });

  if (candidates.length > 0) {
    return candidates[0]!.spec;
  }

  const fallbackDecision = selectModelForTask({
    taskType: input.workload,
    requiresVision,
    requiresTools,
    requiresStructuredOutput: input.requiresStructuredOutput,
    allowEscalation: input.allowModelFallback !== false,
  });
  return fallbackDecision.selectedSpec;
}

export function selectModelForTask(
  req: ModelRoutingRequest,
): ModelRoutingDecision {
  const registry = buildModelCapabilityRegistry();

  if (req.explicitModelId) {
    const explicitSpec = getCapabilitySpecForModelId(req.explicitModelId);
    if (!explicitSpec) {
      throw new ModelCapabilityError(
        req.explicitModelId,
        "Model ID is not registered in the approved Eren model capability registry.",
      );
    }
    const check = checkModelCapabilityRequirements(explicitSpec, req);
    if (!check.ok) {
      if (req.allowEscalation === false) {
        throw new ModelCapabilityError(explicitSpec.modelId, check.reason!);
      }
      const escalatedCategory: ModelRoutingCategory = req.requiresVision
        ? "vision"
        : "advanced";
      const escalatedSpec = registry[escalatedCategory];
      const escalatedCheck = checkModelCapabilityRequirements(escalatedSpec, req);
      if (!escalatedCheck.ok) {
        throw new ModelCapabilityError(
          explicitSpec.modelId,
          escalatedCheck.reason ?? check.reason!,
        );
      }
      return {
        requestedCategory: explicitSpec.category,
        selectedCategory: escalatedCategory,
        selectedSpec: escalatedSpec,
        capabilityCheckPassed: true,
        capabilityCheckReason: check.reason,
        escalatedFromModel: explicitSpec.modelId,
        reason: `${check.reason} Escalated upward to ${escalatedSpec.modelId} (no silent downgrade).`,
      };
    }

    return {
      requestedCategory: explicitSpec.category,
      selectedCategory: explicitSpec.category,
      selectedSpec: explicitSpec,
      capabilityCheckPassed: true,
      reason: `Explicitly selected ${explicitSpec.modelId} passed all capability checks.`,
    };
  }

  const inferred = inferRequestedCategory(req);
  let targetCategory = inferred.category;
  let targetSpec = registry[targetCategory];
  let check = checkModelCapabilityRequirements(targetSpec, req);

  if (!check.ok) {
    if (req.allowEscalation === false) {
      throw new ModelCapabilityError(targetSpec.modelId, check.reason!);
    }
    const maxEscalations = Math.max(0, Math.min(3, req.maxEscalations ?? 2));
    if ((req.escalationCount ?? 0) >= maxEscalations) {
      throw new ModelCapabilityError(
        targetSpec.modelId,
        `Bounded escalation cap (${maxEscalations}) reached: ${check.reason}`,
      );
    }

    // Only escalate upward cleanly; never downgrade
    const startIdx = DEFAULT_CATEGORY_ORDER.indexOf(targetCategory);
    let escalated: ModelCapabilitySpec | null = null;
    for (let i = startIdx + 1; i < DEFAULT_CATEGORY_ORDER.length; i += 1) {
      const candidate = registry[DEFAULT_CATEGORY_ORDER[i]!];
      const candidateCheck = checkModelCapabilityRequirements(candidate, req);
      if (candidateCheck.ok) {
        escalated = candidate;
        break;
      }
    }

    if (!escalated) {
      throw new ModelCapabilityError(targetSpec.modelId, check.reason!);
    }

    return {
      requestedCategory: inferred.category,
      selectedCategory: escalated.category,
      selectedSpec: escalated,
      capabilityCheckPassed: true,
      capabilityCheckReason: check.reason,
      escalatedFromModel: targetSpec.modelId,
      reason: `${check.reason} Escalated cleanly from ${targetSpec.modelId} to ${escalated.modelId}.`,
    };
  }

  // Handle explicit upward escalation from a previously failing weaker tier
  if (req.currentCategory && req.forceEscalateReason) {
    const maxEscalations = Math.max(0, Math.min(3, req.maxEscalations ?? 2));
    if ((req.escalationCount ?? 0) >= maxEscalations) {
      throw new ModelCapabilityError(
        req.currentModelId ?? registry[req.currentCategory].modelId,
        `Bounded escalation cap (${maxEscalations}) reached; refusing further escalation loop (${req.forceEscalateReason}).`,
      );
    }
    const curIdx = DEFAULT_CATEGORY_ORDER.indexOf(req.currentCategory);
    const nextIdx = Math.min(DEFAULT_CATEGORY_ORDER.length - 1, curIdx + 1);
    const nextCat = DEFAULT_CATEGORY_ORDER[nextIdx]!;
    const nextSpec = registry[nextCat];
    if (req.escalationHistory?.includes(nextSpec.modelId)) {
      throw new ModelCapabilityError(
        nextSpec.modelId,
        `Escalation loop detected: model '${nextSpec.modelId}' already failed on this step.`,
      );
    }
    const nextCheck = checkModelCapabilityRequirements(nextSpec, req);
    if (nextCheck.ok && nextIdx > curIdx) {
      targetCategory = nextCat;
      targetSpec = nextSpec;
      return {
        requestedCategory: inferred.category,
        selectedCategory: targetCategory,
        selectedSpec: targetSpec,
        capabilityCheckPassed: true,
        escalatedFromModel: req.currentModelId ?? registry[req.currentCategory].modelId,
        reason: `Bounded escalation (${req.forceEscalateReason}): ${req.currentCategory} -> ${targetCategory} (${targetSpec.modelId}).`,
      };
    }
  }

  const maxEscalations = Math.max(0, Math.min(3, req.maxEscalations ?? 2));
  if (
    (req.escalationHistory?.length ?? 0) > maxEscalations ||
    (req.escalationHistory &&
      req.escalationHistory.includes(targetSpec.modelId))
  ) {
    throw new ModelCapabilityError(
      targetSpec.modelId,
      `Escalation loop detected or cap (${maxEscalations}) exceeded for '${targetSpec.modelId}'.`,
    );
  }

  return {
    requestedCategory: inferred.category,
    selectedCategory: targetCategory,
    selectedSpec: targetSpec,
    capabilityCheckPassed: true,
    reason: inferred.reason,
  };
}

export function createUniversalErenAdapter(
  modelClient: ErenModelClient = defaultErenUniversalClient,
): RoutedModelAdapter {
  return {
    provider: "universal",
    async executeTurn({ spec, request }) {
      if (!spec.supportsVision && contentsContainImages(request.contents)) {
        throw new ModelCapabilityError(
          spec.modelId,
          "Refusing to send multimodal inline image payload to non-vision model.",
        );
      }
      return modelClient.generateTurn({
        ...request,
        model: spec.modelId,
        tools: spec.supportsTools ? request.tools : [],
      });
    },
  };
}

export function createGeminiAndGemmaAdapter(
  modelClient: ErenModelClient = defaultErenUniversalClient,
): RoutedModelAdapter {
  return createUniversalErenAdapter(modelClient);
}

export async function recordModelRoutingDecision(input: {
  taskId: string;
  userId: string;
  executionId?: string;
  stepIndex?: number;
  taskType: ModelTaskType;
  decision: ModelRoutingDecision;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  totalTokens?: number;
  estimatedCostMicroUsd?: number;
  latencyMs?: number;
  status: "selected" | "succeeded" | "escalated" | "fallback" | "blocked" | "failed";
}): Promise<void> {
  await db.insert(mobileAutonomyModelDecisionsTable).values({
    id: crypto.randomUUID(),
    taskId: input.taskId,
    userId: input.userId,
    executionId: input.executionId ?? null,
    stepIndex: typeof input.stepIndex === "number" ? input.stepIndex : null,
    taskType: input.taskType,
    requestedCategory: input.decision.requestedCategory,
    selectedCategory: input.decision.selectedCategory,
    selectedModelId: input.decision.selectedSpec.modelId,
    provider: input.decision.selectedSpec.provider,
    capabilityCheckPassed: input.decision.capabilityCheckPassed,
    capabilityCheckReason: input.decision.capabilityCheckReason ?? null,
    escalatedFromModel: input.decision.escalatedFromModel ?? null,
    fallbackFromModel: input.decision.fallbackFromModel ?? null,
    reason: input.decision.reason.slice(0, 600),
    inputTokens: input.inputTokens ?? 0,
    outputTokens: input.outputTokens ?? 0,
    cachedTokens: input.cachedTokens ?? 0,
    totalTokens: input.totalTokens ?? 0,
    estimatedCostMicroUsd: input.estimatedCostMicroUsd ?? 0,
    latencyMs: input.latencyMs ?? 0,
    status: input.status,
    createdAt: new Date(),
  });
}

export async function executeRoutedModelTurn(
  input: RoutedModelCallInput,
): Promise<RoutedModelCallResult> {
  const hasImages = contentsContainImages(input.turnRequest.contents);
  const effectiveRequiresVision = Boolean(input.requiresVision || hasImages);
  const primaryDecision = selectModelForTask({
    ...input,
    requiresVision: effectiveRequiresVision,
  });
  const adapter = input.adapter ?? createUniversalErenAdapter();

  const candidateDecisions: ModelRoutingDecision[] = [primaryDecision];
  if (input.allowEscalation !== false) {
    const registry = buildModelCapabilityRegistry();
    const startIdx = DEFAULT_CATEGORY_ORDER.indexOf(primaryDecision.selectedCategory);
    const orderedFallbackCats = [
      ...DEFAULT_CATEGORY_ORDER.slice(Math.max(0, startIdx + 1)),
      ...DEFAULT_CATEGORY_ORDER.slice(0, Math.max(0, startIdx)).reverse(),
    ];
    for (const cat of orderedFallbackCats) {
      const altSpec = registry[cat];
      if (altSpec.modelId === primaryDecision.selectedSpec.modelId) continue;
      // Never silently downgrade capability-critical requirements or drop below primary tier when strict capability matters
      if (altSpec.tierPriority < primaryDecision.selectedSpec.tierPriority && (effectiveRequiresVision || input.complexity === "high")) {
        continue;
      }
      const capCheck = checkModelCapabilityRequirements(altSpec, {
        requiresVision: effectiveRequiresVision,
        requiresTools: input.requiresTools,
        requiresStructuredOutput: input.requiresStructuredOutput,
        requiresBrowserInteraction: input.requiresBrowserInteraction,
        estimatedInputTokens: input.estimatedInputTokens,
      });
      if (!capCheck.ok) continue;
      if (
        (altSpec.provider === "gemini" ||
          altSpec.provider === "groq" ||
          altSpec.provider === "nvidia" ||
          altSpec.provider === "openai" ||
          altSpec.provider === "anthropic") &&
        (!canAttemptProvider(input.userId, altSpec.provider).allowed ||
          !canAttemptModel(input.userId, altSpec.provider, altSpec.apiModelId).allowed)
      ) {
        continue;
      }
      candidateDecisions.push({
        requestedCategory: primaryDecision.requestedCategory,
        selectedCategory: cat,
        selectedSpec: altSpec,
        capabilityCheckPassed: true,
        escalatedFromModel: primaryDecision.escalatedFromModel,
        fallbackFromModel: primaryDecision.selectedSpec.modelId,
        reason: `Safe capability-verified fallback from '${primaryDecision.selectedSpec.modelId}' to '${altSpec.modelId}'.`,
      });
    }
  }

  let lastError: unknown;
  for (let i = 0; i < candidateDecisions.length; i += 1) {
    const decision = candidateDecisions[i]!;
    const startedAt = Date.now();
    try {
      const response = await adapter.executeTurn({
        spec: decision.selectedSpec,
        request: {
          ...input.turnRequest,
          ownerId: input.turnRequest.ownerId ?? input.userId,
          model: decision.selectedSpec.apiModelId,
          allowModelFallback: input.allowEscalation !== false,
          strictModelPolicy: input.allowEscalation === false,
        },
      });
      const latencyMs = Math.max(0, Date.now() - startedAt);
      const inTok = response.usage?.inputTokens ?? 0;
      const outTok = response.usage?.outputTokens ?? 0;
      const cachedTok = response.usage?.cachedTokens ?? 0;
      const totalTok = response.usage?.totalTokens ?? inTok + outTok;
      const estimatedCostMicroUsd = estimateUsageCostMicroUsd({
        spec: decision.selectedSpec,
        inputTokens: inTok,
        outputTokens: outTok,
      });

      const finalDecision: ModelRoutingDecision =
        i > 0
          ? {
              ...decision,
              fallbackFromModel:
                decision.fallbackFromModel ?? primaryDecision.selectedSpec.modelId,
            }
          : decision;

      if (input.taskId && input.userId) {
        await recordModelRoutingDecision({
          taskId: input.taskId,
          userId: input.userId,
          executionId: input.executionId,
          stepIndex: input.stepIndex,
          taskType: input.taskType,
          decision: finalDecision,
          inputTokens: inTok,
          outputTokens: outTok,
          cachedTokens: cachedTok,
          totalTokens: totalTok,
          estimatedCostMicroUsd,
          latencyMs,
          status: finalDecision.fallbackFromModel
            ? "fallback"
            : finalDecision.escalatedFromModel
              ? "escalated"
              : "succeeded",
        });
      }

      return {
        decision: finalDecision,
        response,
        estimatedCostMicroUsd,
        latencyMs,
      };
    } catch (err) {
      lastError = err;
      const latencyMs = Math.max(0, Date.now() - startedAt);
      if (input.taskId && input.userId) {
        await recordModelRoutingDecision({
          taskId: input.taskId,
          userId: input.userId,
          executionId: input.executionId,
          stepIndex: input.stepIndex,
          taskType: input.taskType,
          decision,
          latencyMs,
          status: err instanceof ModelCapabilityError ? "blocked" : "failed",
        });
      }
      if (
        (err instanceof DOMException && err.name === "AbortError") ||
        err instanceof ModelCapabilityError
      ) {
        throw err;
      }
    }
  }

  throw lastError;
}

export interface PerModelCostSummaryEntry {
  modelId: string;
  category: ModelRoutingCategory | string;
  provider: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCostMicroUsd: number;
}

export function aggregateModelDecisionCosts(
  decisions: Array<{
    selectedModelId: string;
    selectedCategory: string;
    provider: string;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    estimatedCostMicroUsd: number;
    status: string;
  }>,
): {
  totalCostMicroUsd: number;
  totalTokens: number;
  byModel: PerModelCostSummaryEntry[];
} {
  const byModelMap = new Map<string, PerModelCostSummaryEntry>();
  let totalCostMicroUsd = 0;
  let totalTokens = 0;

  for (const dec of decisions) {
    if (dec.status === "blocked") continue;
    totalCostMicroUsd += dec.estimatedCostMicroUsd;
    totalTokens += dec.totalTokens;
    const key = `${dec.selectedCategory}:${dec.selectedModelId}`;
    const existing = byModelMap.get(key) ?? {
      modelId: dec.selectedModelId,
      category: dec.selectedCategory,
      provider: dec.provider,
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      estimatedCostMicroUsd: 0,
    };
    existing.calls += 1;
    existing.inputTokens += dec.inputTokens;
    existing.outputTokens += dec.outputTokens;
    existing.totalTokens += dec.totalTokens;
    existing.estimatedCostMicroUsd += dec.estimatedCostMicroUsd;
    byModelMap.set(key, existing);
  }

  return {
    totalCostMicroUsd,
    totalTokens,
    byModel: Array.from(byModelMap.values()),
  };
}

export function listAllSupportedModelCapabilities(): ModelCapabilitySpec[] {
  const byCat = Object.values(buildModelCapabilityRegistry());
  const seen = new Set(byCat.map((s) => s.modelId));
  for (const reg of FREE_CODING_MODEL_REGISTRY) {
    if (!seen.has(reg.id)) {
      const spec = getCapabilitySpecForModelId(reg.id);
      if (spec) {
        byCat.push(spec);
        seen.add(spec.modelId);
      }
    }
  }
  for (const model of ALL_MODELS) {
    if (model.provider === "antigravity" || seen.has(model.id)) continue;
    const spec = getCapabilitySpecForModelId(model.id);
    if (spec) {
      byCat.push(spec);
      seen.add(spec.modelId);
    }
  }
  return byCat;
}

export interface ProviderRuntimeReadinessEntry {
  provider: KeyVaultProvider;
  ready: boolean;
  credentialSource: "user_vault" | "platform_env" | "none";
  usableKeyCount: number;
  circuitState: "closed" | "open" | "half_open";
}

export interface ModelRuntimeReadinessReport {
  available: boolean;
  hasCredentials: boolean;
  credentialSource: "user_vault" | "platform_env" | "none";
  errorCode: "MISSING_MODEL_CREDENTIALS" | null;
  message: string;
  providers?: Partial<Record<KeyVaultProvider, ProviderRuntimeReadinessEntry>>;
  tiers: Record<
    ModelRoutingCategory,
    {
      modelId: string;
      apiModelId: string;
      supportsVision: boolean;
      ready: boolean;
    }
  >;
}

/**
 * Runtime credential discovery across all 5 AI providers (Gemini, Groq, NVIDIA NIM, OpenAI, Anthropic).
 * Never exposes or logs raw API keys; returns honest MISSING_MODEL_CREDENTIALS
 * when neither user vault nor platform credentials are usable.
 */
export async function checkModelRuntimeReadiness(
  userId?: string,
): Promise<ModelRuntimeReadinessReport> {
  const registry = buildModelCapabilityRegistry();
  const normalizedOwnerId = userId?.trim() || undefined;
  const providerEntries: Partial<Record<KeyVaultProvider, ProviderRuntimeReadinessEntry>> = {};
  const readyProviders: ProviderRuntimeReadinessEntry[] = [];

  await Promise.all(
    KEY_VAULT_PROVIDERS.map(async (provider) => {
      try {
        const keySource = await resolveKeySource(normalizedOwnerId, provider);
        const status = keySource.getStatus();
        const circuit = canAttemptProvider(normalizedOwnerId, provider);
        const usableKeyCount = status.usableKeyCount;
        const ready = usableKeyCount > 0 && circuit.allowed;
        const entry: ProviderRuntimeReadinessEntry = {
          provider,
          ready,
          credentialSource:
            usableKeyCount > 0
              ? keySource.isUserKeyPool
                ? "user_vault"
                : "platform_env"
              : "none",
          usableKeyCount,
          circuitState: circuit.state,
        };
        providerEntries[provider] = entry;
        if (ready) {
          readyProviders.push(entry);
        }
      } catch {
        providerEntries[provider] = {
          provider,
          ready: false,
          credentialSource: "none",
          usableKeyCount: 0,
          circuitState: "closed",
        };
      }
    }),
  );

  const geminiEntry = providerEntries.gemini;
  const hasCredentials = readyProviders.length > 0;
  const credentialSource: "user_vault" | "platform_env" | "none" =
    readyProviders.some((p) => p.credentialSource === "user_vault")
      ? "user_vault"
      : readyProviders.length > 0
        ? "platform_env"
        : "none";

  const detailMessage = hasCredentials
    ? `Model runtime ready (${readyProviders.map((p) => `${p.provider}:${p.usableKeyCount}`).join(", ")} via ${credentialSource}).`
    : "No active AI provider API credentials are configured in user vault or server environment (MISSING_MODEL_CREDENTIALS).";

  const geminiReady = Boolean(geminiEntry?.ready);

  return {
    available: hasCredentials,
    hasCredentials,
    credentialSource,
    errorCode: hasCredentials ? null : "MISSING_MODEL_CREDENTIALS",
    message: detailMessage,
    providers: providerEntries,
    tiers: {
      gemma: {
        modelId: registry.gemma.modelId,
        apiModelId: registry.gemma.apiModelId,
        supportsVision: registry.gemma.supportsVision,
        ready: geminiReady || hasCredentials,
      },
      flash_lite: {
        modelId: registry.flash_lite.modelId,
        apiModelId: registry.flash_lite.apiModelId,
        supportsVision: registry.flash_lite.supportsVision,
        ready: geminiReady || hasCredentials,
      },
      vision: {
        modelId: registry.vision.modelId,
        apiModelId: registry.vision.apiModelId,
        supportsVision: registry.vision.supportsVision,
        ready: geminiReady || hasCredentials,
      },
      advanced: {
        modelId: registry.advanced.modelId,
        apiModelId: registry.advanced.apiModelId,
        supportsVision: registry.advanced.supportsVision,
        ready: geminiReady || hasCredentials,
      },
    },
  };
}
