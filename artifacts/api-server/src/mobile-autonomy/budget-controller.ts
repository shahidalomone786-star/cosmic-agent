import {
  DEFAULT_AUTONOMY_RESOURCE_BUDGETS,
  DEFAULT_AUTONOMY_RESOURCE_USAGE,
  type MobileAutonomyResourceBudgets,
  type MobileAutonomyResourceUsage,
} from "@workspace/db";

export type BudgetDimension =
  | "tokens"
  | "modelCalls"
  | "visionRequests"
  | "screenshots"
  | "screenshotBytes"
  | "browserActions"
  | "toolDurationMs"
  | "retries"
  | "runtimeMs";

export class BudgetExceededError extends Error {
  readonly code = "RESOURCE_BUDGET_EXCEEDED";
  readonly dimension: BudgetDimension;
  readonly used: number;
  readonly limit: number;

  constructor(dimension: BudgetDimension, used: number, limit: number, detail?: string) {
    super(
      detail ||
        `Task halted before exceeding ${dimension} budget (${used}/${limit}).`,
    );
    this.name = "BudgetExceededError";
    this.dimension = dimension;
    this.used = used;
    this.limit = limit;
  }
}

export function normalizeResourceUsage(
  raw?: Partial<MobileAutonomyResourceUsage> | null,
): MobileAutonomyResourceUsage {
  return {
    ...DEFAULT_AUTONOMY_RESOURCE_USAGE,
    ...(raw ?? {}),
  };
}

export function normalizeResourceBudgets(
  raw?: Partial<MobileAutonomyResourceBudgets> | null,
  overrides?: { maxTokens?: number; maxRetries?: number; maxRuntimeMs?: number },
): MobileAutonomyResourceBudgets {
  return {
    ...DEFAULT_AUTONOMY_RESOURCE_BUDGETS,
    ...(raw ?? {}),
    ...(typeof overrides?.maxTokens === "number"
      ? { maxTokens: Math.max(0, overrides.maxTokens) }
      : {}),
    ...(typeof overrides?.maxRetries === "number"
      ? { maxRetries: Math.max(0, overrides.maxRetries) }
      : {}),
    ...(typeof overrides?.maxRuntimeMs === "number"
      ? { maxRuntimeMs: Math.max(10_000, overrides.maxRuntimeMs) }
      : {}),
  };
}

export function checkBudgetDelta(input: {
  usage: MobileAutonomyResourceUsage;
  budgets: MobileAutonomyResourceBudgets;
  startedAtMs?: number | null;
  nowMs?: number;
  delta?: Partial<{
    tokens: number;
    modelCalls: number;
    visionRequests: number;
    screenshots: number;
    screenshotBytes: number;
    browserActions: number;
    toolDurationMs: number;
    retries: number;
  }>;
}): { ok: true } | { ok: false; error: BudgetExceededError } {
  const { usage, budgets, delta } = input;
  const now = input.nowMs ?? Date.now();

  if (
    typeof input.startedAtMs === "number" &&
    budgets.maxRuntimeMs > 0 &&
    now - input.startedAtMs >= budgets.maxRuntimeMs
  ) {
    return {
      ok: false,
      error: new BudgetExceededError(
        "runtimeMs",
        now - input.startedAtMs,
        budgets.maxRuntimeMs,
        `Task stopped cleanly after reaching maximum runtime budget (${budgets.maxRuntimeMs}ms).`,
      ),
    };
  }

  const nextTokens = usage.tokensUsed + (delta?.tokens ?? 0);
  if (budgets.maxTokens > 0 && nextTokens > budgets.maxTokens) {
    return {
      ok: false,
      error: new BudgetExceededError("tokens", nextTokens, budgets.maxTokens),
    };
  }

  const nextModelCalls = usage.modelCalls + (delta?.modelCalls ?? 0);
  if (budgets.maxModelCalls > 0 && nextModelCalls > budgets.maxModelCalls) {
    return {
      ok: false,
      error: new BudgetExceededError("modelCalls", nextModelCalls, budgets.maxModelCalls),
    };
  }

  const nextVision = usage.visionRequests + (delta?.visionRequests ?? 0);
  if (budgets.maxVisionRequests > 0 && nextVision > budgets.maxVisionRequests) {
    return {
      ok: false,
      error: new BudgetExceededError("visionRequests", nextVision, budgets.maxVisionRequests),
    };
  }

  const nextShots = usage.screenshotCount + (delta?.screenshots ?? 0);
  if (budgets.maxScreenshots > 0 && nextShots > budgets.maxScreenshots) {
    return {
      ok: false,
      error: new BudgetExceededError("screenshots", nextShots, budgets.maxScreenshots),
    };
  }

  const nextBytes = usage.screenshotBytes + (delta?.screenshotBytes ?? 0);
  if (budgets.maxScreenshotBytes > 0 && nextBytes > budgets.maxScreenshotBytes) {
    return {
      ok: false,
      error: new BudgetExceededError("screenshotBytes", nextBytes, budgets.maxScreenshotBytes),
    };
  }

  const nextActions = usage.browserActions + (delta?.browserActions ?? 0);
  if (budgets.maxBrowserActions > 0 && nextActions > budgets.maxBrowserActions) {
    return {
      ok: false,
      error: new BudgetExceededError("browserActions", nextActions, budgets.maxBrowserActions),
    };
  }

  const nextToolMs = usage.toolDurationMs + (delta?.toolDurationMs ?? 0);
  if (budgets.maxToolDurationMs > 0 && nextToolMs > budgets.maxToolDurationMs) {
    return {
      ok: false,
      error: new BudgetExceededError("toolDurationMs", nextToolMs, budgets.maxToolDurationMs),
    };
  }

  const nextRetries = usage.retries + (delta?.retries ?? 0);
  if (budgets.maxRetries >= 0 && nextRetries > budgets.maxRetries) {
    return {
      ok: false,
      error: new BudgetExceededError("retries", nextRetries, budgets.maxRetries),
    };
  }

  return { ok: true };
}

export function assertWithinBudget(
  input: Parameters<typeof checkBudgetDelta>[0],
): void {
  const res = checkBudgetDelta(input);
  if (!res.ok) {
    throw res.error;
  }
}

export function applyUsageDelta(
  usage: MobileAutonomyResourceUsage,
  delta: Partial<{
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    tokens: number;
    modelCalls: number;
    visionRequests: number;
    screenshots: number;
    screenshotBytes: number;
    browserActions: number;
    toolDurationMs: number;
    retries: number;
    titanCalls: number;
    estimatedCostMicroUsd: number;
  }>,
): MobileAutonomyResourceUsage {
  const addIn = delta.inputTokens ?? 0;
  const addOut = delta.outputTokens ?? 0;
  const addTotal = delta.tokens ?? addIn + addOut;
  return {
    tokensUsed: usage.tokensUsed + addTotal,
    inputTokensUsed: usage.inputTokensUsed + addIn,
    outputTokensUsed: usage.outputTokensUsed + addOut,
    cachedTokensUsed: usage.cachedTokensUsed + (delta.cachedTokens ?? 0),
    modelCalls: usage.modelCalls + (delta.modelCalls ?? 0),
    visionRequests: usage.visionRequests + (delta.visionRequests ?? 0),
    screenshotCount: usage.screenshotCount + (delta.screenshots ?? 0),
    screenshotBytes: usage.screenshotBytes + (delta.screenshotBytes ?? 0),
    browserActions: usage.browserActions + (delta.browserActions ?? 0),
    toolDurationMs: usage.toolDurationMs + (delta.toolDurationMs ?? 0),
    retries: usage.retries + (delta.retries ?? 0),
    titanCalls: usage.titanCalls + (delta.titanCalls ?? 0),
    estimatedCostMicroUsd:
      usage.estimatedCostMicroUsd + (delta.estimatedCostMicroUsd ?? 0),
  };
}

export interface CompactWorkingContextInput {
  objective: string;
  currentSubtask?: string | null;
  completedSteps: Array<{ title: string; verificationStatus?: string; verificationNote?: string }>;
  pendingSteps: Array<{ title: string }>;
  recoveryHistory: string[];
  browserSessionId?: string | null;
  activeTabId?: string | null;
  recentObservations: Array<{ url: string; title: string; summary: string }>;
  maxChars?: number;
}

/**
 * Compacts verbose long-running task observations while strictly preserving
 * the primary objective, completed steps, pending steps, recovery history,
 * and active browser/tab references.
 */
export function compactTaskWorkingContext(
  input: CompactWorkingContextInput,
): {
  compactedSummary: string;
  retainedRecentObservations: number;
  droppedObservations: number;
} {
  const maxChars = Math.max(600, input.maxChars ?? 3_200);
  const completedLines = input.completedSteps
    .slice(-12)
    .map(
      (s, i) =>
        `  ${i + 1}. [x] ${s.title}${s.verificationStatus ? ` (${s.verificationStatus})` : ""}${s.verificationNote ? `: ${s.verificationNote.slice(0, 100)}` : ""}`,
    );
  const pendingLines = input.pendingSteps
    .slice(0, 12)
    .map((s, i) => `  ${i + 1}. [ ] ${s.title}`);
  const recoveryLines = input.recoveryHistory
    .slice(-8)
    .map((r) => `  - ${r.slice(0, 160)}`);

  const retainedObs = input.recentObservations.slice(-3);
  const droppedObservations = Math.max(
    0,
    input.recentObservations.length - retainedObs.length,
  );
  const obsLines = retainedObs.map(
    (o) => `  - ${o.url} ("${o.title.slice(0, 80)}"): ${o.summary.slice(0, 180)}`,
  );

  const sections = [
    `OBJECTIVE: ${input.objective}`,
    input.currentSubtask ? `CURRENT_SUBTASK: ${input.currentSubtask}` : "",
    input.browserSessionId
      ? `BROWSER_SESSION: ${input.browserSessionId}${input.activeTabId ? ` (tab ${input.activeTabId})` : ""}`
      : "",
    `COMPLETED_STEPS (${input.completedSteps.length}):`,
    ...(completedLines.length > 0 ? completedLines : ["  (none yet)"]),
    `PENDING_STEPS (${input.pendingSteps.length}):`,
    ...(pendingLines.length > 0 ? pendingLines : ["  (none)"]),
    recoveryLines.length > 0
      ? [`RECOVERY_HISTORY (${input.recoveryHistory.length}):`, ...recoveryLines].join("\n")
      : "",
    obsLines.length > 0
      ? [
          `RECENT_OBSERVATIONS (${obsLines.length} kept, ${droppedObservations} older compacted):`,
          ...obsLines,
        ].join("\n")
      : "",
  ]
    .filter(Boolean)
    .join("\n");

  return {
    compactedSummary: sections.slice(0, maxChars),
    retainedRecentObservations: retainedObs.length,
    droppedObservations,
  };
}
