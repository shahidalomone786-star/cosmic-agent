import { logger } from "../lib/logger";

export type ProviderMetricProviderId =
  | "groq"
  | "gemini"
  | "nvidia"
  | "openai"
  | "anthropic"
  | "freellmapi"
  | "omniroute";

export type ProviderMetricInput = {
  provider: ProviderMetricProviderId;
  role?: string;
  keySlot: string;
  model?: string;
  success: boolean;
  retryCount: number;
  rateLimited?: boolean;
  approximateInputChars: number;
  approximateOutputChars: number;
  durationMs: number;
  ttftMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  estimatedCostUsd?: number;
  toolCallsCount?: number;
  toolFailuresCount?: number;
};

type ProviderMetricTotals = {
  requests: number;
  successes: number;
  failures: number;
  retries: number;
  rateLimitEvents: number;
  inputChars: number;
  outputChars: number;
  durationMs: number;
  ttftSamples: number;
  ttftMsSum: number;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  toolCallsCount: number;
  toolFailuresCount: number;
};

const totals = new Map<string, ProviderMetricTotals>();
const keySlots = new Map<string, ProviderMetricTotals>();
const modelMetrics = new Map<string, ProviderMetricTotals>();

function emptyTotals(): ProviderMetricTotals {
  return {
    requests: 0,
    successes: 0,
    failures: 0,
    retries: 0,
    rateLimitEvents: 0,
    inputChars: 0,
    outputChars: 0,
    durationMs: 0,
    ttftSamples: 0,
    ttftMsSum: 0,
    inputTokens: 0,
    outputTokens: 0,
    estimatedCostUsd: 0,
    toolCallsCount: 0,
    toolFailuresCount: 0,
  };
}

function add(target: ProviderMetricTotals, input: ProviderMetricInput): void {
  target.requests += 1;
  target.successes += Number(input.success);
  target.failures += Number(!input.success);
  target.retries += input.retryCount;
  target.rateLimitEvents += Number(Boolean(input.rateLimited));
  target.inputChars += input.approximateInputChars;
  target.outputChars += input.approximateOutputChars;
  target.durationMs += Math.max(0, Math.round(input.durationMs));
  if (typeof input.ttftMs === "number" && Number.isFinite(input.ttftMs) && input.ttftMs >= 0) {
    target.ttftSamples += 1;
    target.ttftMsSum += Math.round(input.ttftMs);
  }
  if (typeof input.inputTokens === "number" && Number.isFinite(input.inputTokens)) {
    target.inputTokens += Math.max(0, Math.floor(input.inputTokens));
  }
  if (typeof input.outputTokens === "number" && Number.isFinite(input.outputTokens)) {
    target.outputTokens += Math.max(0, Math.floor(input.outputTokens));
  }
  if (typeof input.estimatedCostUsd === "number" && Number.isFinite(input.estimatedCostUsd)) {
    target.estimatedCostUsd = Number((target.estimatedCostUsd + Math.max(0, input.estimatedCostUsd)).toFixed(6));
  }
  if (typeof input.toolCallsCount === "number" && Number.isFinite(input.toolCallsCount)) {
    target.toolCallsCount += Math.max(0, Math.floor(input.toolCallsCount));
  }
  if (typeof input.toolFailuresCount === "number" && Number.isFinite(input.toolFailuresCount)) {
    target.toolFailuresCount += Math.max(0, Math.floor(input.toolFailuresCount));
  }
}

export function recordProviderMetric(input: ProviderMetricInput): void {
  const providerKey = `${input.provider}:${input.role ?? "unknown"}`;
  const providerTotals = totals.get(providerKey) ?? emptyTotals();
  add(providerTotals, input);
  totals.set(providerKey, providerTotals);

  const slotKey = `${input.provider}:${input.keySlot}`;
  const slotTotals = keySlots.get(slotKey) ?? emptyTotals();
  add(slotTotals, input);
  keySlots.set(slotKey, slotTotals);

  if (input.model) {
    const mKey = `${input.provider}:${input.model}`;
    const mTotals = modelMetrics.get(mKey) ?? emptyTotals();
    add(mTotals, input);
    modelMetrics.set(mKey, mTotals);
  }

  logger.info(
    {
      provider: input.provider,
      ...(input.model ? { model: input.model } : {}),
      role: input.role ?? "unknown",
      keySlot: input.keySlot,
      success: input.success,
      retryCount: input.retryCount,
      rateLimited: Boolean(input.rateLimited),
      approximateInputChars: input.approximateInputChars,
      approximateOutputChars: input.approximateOutputChars,
      durationMs: Math.max(0, Math.round(input.durationMs)),
      ...(typeof input.ttftMs === "number" ? { ttftMs: Math.round(input.ttftMs) } : {}),
      ...(typeof input.inputTokens === "number" ? { inputTokens: input.inputTokens } : {}),
      ...(typeof input.outputTokens === "number" ? { outputTokens: input.outputTokens } : {}),
      ...(typeof input.estimatedCostUsd === "number" ? { estimatedCostUsd: input.estimatedCostUsd } : {}),
      ...(typeof input.toolCallsCount === "number" ? { toolCallsCount: input.toolCallsCount } : {}),
      ...(typeof input.toolFailuresCount === "number" ? { toolFailuresCount: input.toolFailuresCount } : {}),
    },
    "AI provider request telemetry",
  );
}

export function getProviderMetrics(): {
  providers: Record<string, ProviderMetricTotals>;
  keySlots: Record<string, ProviderMetricTotals>;
  models: Record<string, ProviderMetricTotals>;
} {
  return {
    providers: Object.fromEntries([...totals.entries()].map(([key, value]) => [key, { ...value }])),
    keySlots: Object.fromEntries([...keySlots.entries()].map(([key, value]) => [key, { ...value }])),
    models: Object.fromEntries([...modelMetrics.entries()].map(([key, value]) => [key, { ...value }])),
  };
}

export function resetProviderMetrics(): void {
  totals.clear();
  keySlots.clear();
  modelMetrics.clear();
}