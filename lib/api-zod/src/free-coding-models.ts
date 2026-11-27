export type FreeCodingModelTier = 1 | 2 | 3;

export type FreeCodingTierLabel =
  | "Flagship"
  | "High Quota 50/day"
  | "Ultra Quota 14K/day";

export type FreeCodingThinkingLevel =
  | "MINIMAL"
  | "LOW"
  | "MEDIUM"
  | "HIGH"
  | "XHIGH";

export interface FreeCodingModelSpec {
  id: string;
  apiModelId: string;
  displayName: string;
  family: string;
  tier: FreeCodingModelTier;
  tierLabel: FreeCodingTierLabel;
  quotaHint: string;
  rpm: number;
  tpm: number;
  rpd: number;
  supportsTools: boolean;
  supportsVision: boolean;
  supportsThinking: boolean;
  thinkingMode: "level" | "budget" | "none";
  stripSamplingParams: boolean;
  contextWindow: number;
  recommendedFor: string;
  recommended: boolean;
}

export const DEFAULT_FLAGSHIP_MODEL_ID = "gemini-4-hydrogen";
export const DEFAULT_WORKHORSE_MODEL_ID = "gemini-3.5-flash-lite";
export const GEMMA_4_TPM_SAFE_THRESHOLD = 13_500;

/**
 * Single source of truth for verified free-tier coding and agentic models.
 * Excludes Voice/Live/TTS/Transcribe, Image/Audio/Video generation, Embedding,
 * and 0-quota premium models (Pro, Argon, Carbon, Neon).
 */
export const FREE_CODING_MODEL_REGISTRY: readonly FreeCodingModelSpec[] = [
  // Tier 1 — Flagship Reasoning & Complex Coding (5 RPM, 250K TPM, 20 RPD)
  {
    id: "gemini-4-hydrogen",
    apiModelId: "gemini-4-hydrogen",
    displayName: "Gemini 4 Hydrogen",
    family: "gemini-4",
    tier: 1,
    tierLabel: "Flagship",
    quotaHint: "5 RPM · 20 RPD",
    rpm: 5,
    tpm: 250_000,
    rpd: 20,
    supportsTools: true,
    supportsVision: true,
    supportsThinking: true,
    thinkingMode: "level",
    stripSamplingParams: true,
    contextWindow: 1_048_576,
    recommendedFor: "Default flagship for complex coding, architecture & multi-step agents",
    recommended: true,
  },
  {
    id: "gemini-3.8-flash",
    apiModelId: "gemini-3.8-flash",
    displayName: "Gemini 3.8 Flash",
    family: "gemini-3.8",
    tier: 1,
    tierLabel: "Flagship",
    quotaHint: "5 RPM · 20 RPD",
    rpm: 5,
    tpm: 250_000,
    rpd: 20,
    supportsTools: true,
    supportsVision: true,
    supportsThinking: true,
    thinkingMode: "level",
    stripSamplingParams: false,
    contextWindow: 1_048_576,
    recommendedFor: "Fast flagship coding & multi-file edits",
    recommended: false,
  },
  {
    id: "gemini-3.6-flash",
    apiModelId: "gemini-3.6-flash",
    displayName: "Gemini 3.6 Flash",
    family: "gemini-3.6",
    tier: 1,
    tierLabel: "Flagship",
    quotaHint: "5 RPM · 20 RPD",
    rpm: 5,
    tpm: 250_000,
    rpd: 20,
    supportsTools: true,
    supportsVision: true,
    supportsThinking: true,
    thinkingMode: "level",
    stripSamplingParams: false,
    contextWindow: 1_048_576,
    recommendedFor: "Balanced flagship reasoning & refactoring",
    recommended: false,
  },
  {
    id: "gemini-3-flash",
    apiModelId: "gemini-3-flash",
    displayName: "Gemini 3 Flash",
    family: "gemini-3",
    tier: 1,
    tierLabel: "Flagship",
    quotaHint: "5 RPM · 20 RPD",
    rpm: 5,
    tpm: 250_000,
    rpd: 20,
    supportsTools: true,
    supportsVision: true,
    supportsThinking: true,
    thinkingMode: "level",
    stripSamplingParams: false,
    contextWindow: 1_048_576,
    recommendedFor: "General flagship reasoning & tool calling",
    recommended: false,
  },
  {
    id: "gemini-2.5-flash",
    apiModelId: "gemini-2.5-flash",
    displayName: "Gemini 2.5 Flash",
    family: "gemini-2.5",
    tier: 1,
    tierLabel: "Flagship",
    quotaHint: "5 RPM · 20 RPD",
    rpm: 5,
    tpm: 250_000,
    rpd: 20,
    supportsTools: true,
    supportsVision: true,
    supportsThinking: true,
    thinkingMode: "budget",
    stripSamplingParams: false,
    contextWindow: 1_048_576,
    recommendedFor: "Proven flagship fallback for coding & grounding",
    recommended: false,
  },

  // Tier 2 — High-Quota Agentic Loops & Fast Iteration (10–15 RPM, 250K TPM, 20–50 RPD)
  {
    id: "gemini-3.5-flash-lite",
    apiModelId: "gemini-3.5-flash-lite",
    displayName: "Gemini 3.5 Flash Lite",
    family: "gemini-3.5-lite",
    tier: 2,
    tierLabel: "High Quota 50/day",
    quotaHint: "15 RPM · 50 RPD",
    rpm: 15,
    tpm: 250_000,
    rpd: 50,
    supportsTools: true,
    supportsVision: true,
    supportsThinking: true,
    thinkingMode: "level",
    stripSamplingParams: false,
    contextWindow: 1_048_576,
    recommendedFor: "Default high-quota workhorse for agentic loops & rapid iteration",
    recommended: true,
  },
  {
    id: "gemini-3.1-flash-lite",
    apiModelId: "gemini-3.1-flash-lite",
    displayName: "Gemini 3.1 Flash Lite",
    family: "gemini-3.1-lite",
    tier: 2,
    tierLabel: "High Quota 50/day",
    quotaHint: "15 RPM · 50 RPD",
    rpm: 15,
    tpm: 250_000,
    rpd: 50,
    supportsTools: true,
    supportsVision: true,
    supportsThinking: true,
    thinkingMode: "level",
    stripSamplingParams: false,
    contextWindow: 1_048_576,
    recommendedFor: "High-quota fast iteration & lightweight tool use",
    recommended: false,
  },
  {
    id: "gemini-2.5-flash-lite",
    apiModelId: "gemini-2.5-flash-lite",
    displayName: "Gemini 2.5 Flash Lite",
    family: "gemini-2.5-lite",
    tier: 2,
    tierLabel: "High Quota 50/day",
    quotaHint: "10 RPM · 20 RPD",
    rpm: 10,
    tpm: 250_000,
    rpd: 20,
    supportsTools: true,
    supportsVision: true,
    supportsThinking: true,
    thinkingMode: "budget",
    stripSamplingParams: false,
    contextWindow: 1_048_576,
    recommendedFor: "Compact 2.5 workhorse fallback",
    recommended: false,
  },

  // Tier 3 — High-RPD Chat & Lightweight Tasks (30 RPM, 16K TPM, 14K RPD)
  {
    id: "gemma-4-31b-it",
    apiModelId: "gemma-4-31b-it",
    displayName: "Gemma 4 31B",
    family: "gemma-4",
    tier: 3,
    tierLabel: "Ultra Quota 14K/day",
    quotaHint: "30 RPM · 14K RPD",
    rpm: 30,
    tpm: 16_000,
    rpd: 14_000,
    supportsTools: true,
    supportsVision: false,
    supportsThinking: false,
    thinkingMode: "none",
    stripSamplingParams: false,
    contextWindow: 131_072,
    recommendedFor: "Ultra-high-RPD Eren coding agent & chat (14K RPD · compact TPM mode)",
    recommended: false,
  },
  {
    id: "gemma-4-26b-a4b-it",
    apiModelId: "gemma-4-26b-a4b-it",
    displayName: "Gemma 4 26B",
    family: "gemma-4",
    tier: 3,
    tierLabel: "Ultra Quota 14K/day",
    quotaHint: "30 RPM · 14K RPD",
    rpm: 30,
    tpm: 16_000,
    rpd: 14_000,
    supportsTools: true,
    supportsVision: false,
    supportsThinking: false,
    thinkingMode: "none",
    stripSamplingParams: false,
    contextWindow: 131_072,
    recommendedFor: "Fast MoE Eren coding agent & chat (14K RPD · compact TPM mode)",
    recommended: false,
  },
] as const;

const FREE_CODING_MODEL_MAP = new Map<string, FreeCodingModelSpec>(
  FREE_CODING_MODEL_REGISTRY.map((spec) => [spec.id, spec]),
);

const API_MODEL_ID_MAP = new Map<string, FreeCodingModelSpec>(
  FREE_CODING_MODEL_REGISTRY.map((spec) => [spec.apiModelId, spec]),
);

export function getFreeCodingModel(
  modelId: string | null | undefined,
): FreeCodingModelSpec | undefined {
  if (!modelId || typeof modelId !== "string") return undefined;
  const trimmed = modelId.trim();
  if (!trimmed) return undefined;
  return FREE_CODING_MODEL_MAP.get(trimmed) ?? API_MODEL_ID_MAP.get(trimmed);
}

export function isApprovedFreeCodingModel(
  modelId: string | null | undefined,
): boolean {
  return Boolean(getFreeCodingModel(modelId));
}

export function getSameTierFallbackModels(
  modelId: string,
): FreeCodingModelSpec[] {
  const current = getFreeCodingModel(modelId);
  if (!current) return [];
  return FREE_CODING_MODEL_REGISTRY.filter(
    (candidate) =>
      candidate.tier === current.tier && candidate.id !== current.id,
  );
}

export function estimateGeminiPayloadTokens(input: {
  systemInstruction?: string;
  tools?: unknown;
  contents?: unknown;
  text?: string;
}): number {
  let chars = 0;
  let imageCount = 0;
  if (input.systemInstruction) chars += input.systemInstruction.length;
  if (input.text) chars += input.text.length;
  if (input.tools) {
    try {
      chars += JSON.stringify(input.tools).length;
    } catch {
      chars += 4_000;
    }
  }
  if (input.contents !== undefined) {
    try {
      const json = JSON.stringify(input.contents);
      chars += json.length;
      const inlineMatches = json.match(/"inlineData"\s*:/g);
      imageCount = inlineMatches ? inlineMatches.length : 0;
    } catch {
      chars += 8_000;
    }
  }
  return Math.max(1, Math.ceil(chars / 3.5) + imageCount * 258);
}

export interface GeminiThinkingOptions {
  thinkingLevel?: FreeCodingThinkingLevel;
  thinkingBudget?: number;
}

export function buildThinkingConfigForModel(
  modelId: string,
  options?: GeminiThinkingOptions,
): Record<string, unknown> | undefined {
  const spec = getFreeCodingModel(modelId);
  if (spec && !spec.supportsThinking) {
    return undefined;
  }

  const thinkingMode =
    spec?.thinkingMode ??
    (modelId.includes("gemma")
      ? "none"
      : modelId.includes("gemini-2.5")
        ? "budget"
        : "level");

  if (thinkingMode === "none") {
    return undefined;
  }

  if (thinkingMode === "budget") {
    if (
      typeof options?.thinkingBudget === "number" &&
      Number.isFinite(options.thinkingBudget)
    ) {
      return { thinkingBudget: Math.floor(options.thinkingBudget) };
    }
    return undefined;
  }

  // Gemini 3.x and Gemini 4 Hydrogen use thinkingLevel (never thinkingBudget)
  if (options?.thinkingLevel) {
    // Gemini 4 Hydrogen rejects MINIMAL (only supports LOW, MEDIUM, HIGH, XHIGH)
    if (spec?.family === "gemini-4" && options.thinkingLevel === "MINIMAL") {
      return { thinkingLevel: "LOW" };
    }
    // Gemini 3.x rejects XHIGH (caps at HIGH)
    if (spec?.family !== "gemini-4" && options.thinkingLevel === "XHIGH") {
      return { thinkingLevel: "HIGH" };
    }
    return { thinkingLevel: options.thinkingLevel };
  }

  return undefined;
}

export function sanitizeGenerationConfigForModel(
  modelId: string,
  baseConfig?: Record<string, unknown>,
  thinkingOptions?: GeminiThinkingOptions,
): Record<string, unknown> | undefined {
  const spec = getFreeCodingModel(modelId);
  const next: Record<string, unknown> = baseConfig ? { ...baseConfig } : {};

  if (spec?.stripSamplingParams || modelId.startsWith("gemini-4-")) {
    delete next.temperature;
    delete next.topP;
    delete next.topK;
    delete next.candidateCount;
  }

  const explicitThinkingLevel =
    thinkingOptions?.thinkingLevel ??
    (typeof (next.thinkingConfig as Record<string, unknown> | undefined)
      ?.thinkingLevel === "string"
      ? ((next.thinkingConfig as Record<string, unknown>)
          .thinkingLevel as FreeCodingThinkingLevel)
      : undefined);
  const explicitThinkingBudget =
    thinkingOptions?.thinkingBudget ??
    (typeof (next.thinkingConfig as Record<string, unknown> | undefined)
      ?.thinkingBudget === "number"
      ? ((next.thinkingConfig as Record<string, unknown>)
          .thinkingBudget as number)
      : undefined);

  delete next.thinkingConfig;

  const builtThinking = buildThinkingConfigForModel(modelId, {
    ...(explicitThinkingLevel ? { thinkingLevel: explicitThinkingLevel } : {}),
    ...(explicitThinkingBudget !== undefined
      ? { thinkingBudget: explicitThinkingBudget }
      : {}),
  });

  if (builtThinking) {
    next.thinkingConfig = builtThinking;
  }

  return Object.keys(next).length > 0 ? next : undefined;
}
