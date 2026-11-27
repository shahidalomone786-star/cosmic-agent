import {
  DEFAULT_FLAGSHIP_MODEL_ID,
  DEFAULT_WORKHORSE_MODEL_ID,
  FREE_CODING_MODEL_REGISTRY,
  type FreeCodingModelSpec,
  getFreeCodingModel,
} from "@workspace/api-zod";
import type { AiModel } from "./ai-provider";

// Keep provider model IDs in one place so routing, discovery, and approvals share one catalog.
export const GROQ_MODELS: readonly AiModel[] = [
  {
    id: "openai/gpt-oss-120b",
    displayName: "GPT OSS 120B",
    provider: "groq",
    releaseStage: "stable",
    capabilities: ["coding", "reasoning"],
    contextWindow: 131072,
    capabilityClasses: ["light", "medium", "heavy"],
    strength: 3,
    costTier: "medium",
    enabled: true,
    recommended: true,
  },
  {
    id: "openai/gpt-oss-20b",
    displayName: "GPT OSS 20B",
    provider: "groq",
    releaseStage: "stable",
    capabilities: ["coding", "reasoning", "fast"],
    contextWindow: 131072,
    capabilityClasses: ["light", "medium"],
    strength: 1,
    costTier: "low",
    enabled: true,
    recommended: false,
  },
  {
    id: "llama-3.3-70b-versatile",
    displayName: "Llama 3.3 70B",
    provider: "groq",
    releaseStage: "stable",
    capabilities: ["coding", "reasoning"],
    contextWindow: 131072,
    capabilityClasses: ["medium", "heavy"],
    strength: 2,
    costTier: "low",
    enabled: true,
    recommended: false,
  },
  {
    id: "llama-3.1-8b-instant",
    displayName: "Llama 3.1 8B Instant",
    provider: "groq",
    releaseStage: "stable",
    capabilities: ["coding", "fast"],
    contextWindow: 131072,
    capabilityClasses: ["light", "medium"],
    strength: 1,
    costTier: "low",
    enabled: true,
    recommended: false,
  },
];

export const GEMINI_MODEL_ID =
  process.env.GEMINI_MODEL?.trim() || DEFAULT_WORKHORSE_MODEL_ID;

export const GEMINI_FLAGSHIP_MODEL_ID = DEFAULT_FLAGSHIP_MODEL_ID;

// Google documents this as the current dated Antigravity Interactions API agent.
// Keep this separate from the standard generateContent model catalog.
export const ANTIGRAVITY_AGENT_ID = "antigravity-preview-09-2026";

function toGeminiAiModel(spec: FreeCodingModelSpec): AiModel {
  const capabilities: string[] = [];
  if (spec.tier === 1) {
    capabilities.push("coding", "reasoning", "fast");
  } else if (spec.tier === 2) {
    capabilities.push("coding", "fast");
  } else {
    if (spec.supportsTools) {
      capabilities.push("coding");
    }
    capabilities.push("fast", "chat");
  }
  if (spec.supportsVision) {
    capabilities.push("vision");
  }

  return {
    id: spec.id,
    apiModelId: spec.apiModelId,
    displayName: spec.displayName,
    provider: "gemini",
    family: spec.family,
    releaseStage: "stable",
    capabilities,
    contextWindow: spec.contextWindow,
    capabilityClasses:
      spec.tier === 3
        ? spec.supportsTools
          ? ["light", "medium"]
          : ["light"]
        : ["light", "medium", "heavy"],
    strength:
      spec.id === DEFAULT_FLAGSHIP_MODEL_ID
        ? 5
        : spec.tier === 1
          ? 4
          : spec.tier === 2
            ? 2
            : 1,
    costTier:
      spec.tier === 1 && spec.id !== "gemini-2.5-flash"
        ? "high"
        : spec.id === "gemini-2.5-flash"
          ? "medium"
          : "low",
    enabled: true,
    recommended: spec.recommended,
    tier: spec.tier,
    tierLabel: spec.tierLabel,
    quotaHint: spec.quotaHint,
    rpm: spec.rpm,
    tpm: spec.tpm,
    rpd: spec.rpd,
    supportsTools: spec.supportsTools,
    supportsVision: spec.supportsVision,
    supportsThinking: spec.supportsThinking,
    recommendedFor: spec.recommendedFor,
  };
}

export const GEMINI_MODELS: readonly AiModel[] =
  FREE_CODING_MODEL_REGISTRY.map(toGeminiAiModel);

export const ANTIGRAVITY_MODELS: readonly AiModel[] = [
  {
    id: ANTIGRAVITY_AGENT_ID,
    displayName: "Antigravity Agent",
    provider: "antigravity",
    releaseStage: "preview",
    capabilities: ["coding", "reasoning", "fast"],
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    capabilityClasses: ["light", "medium", "heavy"],
    strength: 5,
    costTier: "high",
    enabled: true,
    recommended: false,
  },
];

export const ALL_MODELS: readonly AiModel[] = [
  ...GROQ_MODELS,
  ...GEMINI_MODELS,
  ...ANTIGRAVITY_MODELS,
];
const registry = new Map(ALL_MODELS.map((model) => [model.id, model]));

export function listEnabledModels(): AiModel[] {
  return ALL_MODELS.filter((model) => model.enabled).map((model) => ({
    ...model,
    capabilities: [...model.capabilities],
  }));
}

export function getApprovedModel(modelId: string): AiModel | undefined {
  const direct = registry.get(modelId);
  if (direct?.enabled) return direct;
  const spec = getFreeCodingModel(modelId);
  if (spec) {
    const resolved = registry.get(spec.id);
    if (resolved?.enabled) return resolved;
  }
  return undefined;
}