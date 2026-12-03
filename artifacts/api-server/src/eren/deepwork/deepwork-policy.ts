import { isSimpleConversationalPrompt } from "../eren-service";
import {
  DEEPWORK_DEFAULT_MAX_COST_USD,
  DEEPWORK_DEFAULT_MAX_DURATION_MS,
  DEEPWORK_DEFAULT_MAX_STEPS,
  DEEPWORK_DEFAULT_MAX_TOKENS,
  DEEPWORK_HARD_MAX_COST_USD,
  DEEPWORK_HARD_MAX_DURATION_MS,
  DEEPWORK_HARD_MAX_STEPS,
  DEEPWORK_HARD_MAX_TOKENS,
  type DeepWorkBudget,
  type DeepWorkCapabilityGrant,
  type DeepWorkDelegationEvaluation,
  type DeepWorkExecutionMode,
  type DeepWorkExecutionType,
  type DelegateBackgroundTaskInput,
} from "./deepwork-types";

export const DEEPWORK_READ_ONLY_TOOLS = [
  "list_files",
  "read_file",
  "search_files",
  "code_outline",
  "find_references",
  "get_diagnostics",
  "git_inspect",
  "web_search",
  "web_fetch",
  "preview_check",
  "get_design_dna",
  "list_attached_assets",
  "search_memory",
  "get_project_context",
  "get_memory_preferences",
  "discover_capabilities",
  "db_inspect",
] as const;

export const DEEPWORK_WRITE_EXTRA_TOOLS = [
  "write_file",
  "edit_file",
  "multi_edit",
  "delete_file",
  "rename_file",
  "download_file",
  "run_check",
  "review_changes",
  "update_project_notes",
  "run_command",
] as const;

export const DEEPWORK_FORBIDDEN_TOOLS = new Set([
  "delegate_background_task", // Never allow recursive background delegation
  "request_popup",
  "question_popup",
  "visual_demo_popup",
]);

export const DEEPWORK_HIGH_RISK_TOOLS = new Set([
  "delete_file",
  "run_command",
  "set_env",
  "db_execute",
  "execute_mcp_tool",
]);

const SIMPLE_INFORMATIONAL_PATTERN =
  /^(?:explain|what\s+is|what\s+are|define|summarize|how\s+does|why\s+does|tell\s+me\s+about|who\s+is|difference\s+between)\b/i;

const SMALL_QUICK_BUILD_OR_SEARCH_PATTERN =
  /\b(?:search\s+(?:a\s+few|1|2|3|two|three)\s+(?:websites?|sites?|pages?)|simple\s+landing\s+page|quick\s+check|single\s+file|small\s+script)\b/i;

const EXPLICIT_BACKGROUND_PATTERN =
  /\b(?:in\s+the\s+background|background\s+(?:research|task|worker|job|analysis|investigation)|inform\s+me\s+when\s+(?:finished|done|complete)|let\s+me\s+know\s+when\s+(?:finished|done)|keep\s+researching|run\s+asynchronously|while\s+(?:building|working\s+on|i\s+work))\b/i;

const LARGE_SCALE_OR_HOURS_PATTERN =
  /\b(?:for\s+(?:several\s+)?hours?|hours[-\s]+long|in\s+depth|comprehensive|exhaustive|large\s+codebase|entire\s+(?:repo|repository|codebase)|architectural\s+(?:problems?|audit|review)|benchmark\s+\d+|(?:1\d|[2-9]\d|\d{3,})\s+(?:platforms?|sources?|competitors?|papers?|sites?|files?|endpoints?|apis?|brokers?)|across\s+many\s+sources|deep\s+(?:research|investigation|analysis|audit))\b/i;

export function evaluateDeepWorkDelegationPolicy(input: {
  objective: string;
  detailedDirective?: string;
  researchScope?: string;
  executionType?: DeepWorkExecutionType;
  executionMode?: DeepWorkExecutionMode;
  contextFilesCount?: number;
  hasConcurrentForegroundWork?: boolean;
  effortTier?:
    | "conversation"
    | "small_execution"
    | "standard_engineering"
    | "deep_engineering"
    | "long_horizon_engineering";
}): DeepWorkDelegationEvaluation {
  const objective = input.objective.trim();
  const directive = (input.detailedDirective ?? "").trim();
  const combined = `${objective} ${directive} ${input.researchScope ?? ""}`.trim();

  // Rule 0: conversational messages & greetings NEVER trigger DeepWork
  if (!objective || input.effortTier === "conversation" || isSimpleConversationalPrompt(objective)) {
    return {
      shouldDelegate: false,
      score: 0,
      reason: "Conversational or greeting prompt; Eren handles directly without background delegation.",
      rejectionCategory: "conversational_or_greeting",
      recommendedExecutionType: "general",
      recommendedMode: "read_only",
      factors: {
        estimatedDurationCategory: "trivial",
        independentSubtasks: false,
        manySourcesOrLargeScope: false,
        parallelForegroundBenefit: false,
        explicitBackgroundRequest: false,
      },
    };
  }

  const explicitBackground = EXPLICIT_BACKGROUND_PATTERN.test(combined);
  const largeScope = LARGE_SCALE_OR_HOURS_PATTERN.test(combined);
  const smallQuick =
    input.effortTier === "small_execution" ||
    (SMALL_QUICK_BUILD_OR_SEARCH_PATTERN.test(combined) && !largeScope && !explicitBackground);

  if (smallQuick) {
    return {
      shouldDelegate: false,
      score: 15,
      reason: "Small scoped search or simple build; normal foreground Eren execution is faster and sufficient.",
      rejectionCategory: "small_quick_task",
      recommendedExecutionType: input.executionType ?? "general",
      recommendedMode: input.executionMode ?? "read_only",
      factors: {
        estimatedDurationCategory: "short",
        independentSubtasks: false,
        manySourcesOrLargeScope: false,
        parallelForegroundBenefit: false,
        explicitBackgroundRequest: false,
      },
    };
  }

  if (
    SIMPLE_INFORMATIONAL_PATTERN.test(objective) &&
    objective.length < 180 &&
    !largeScope &&
    !explicitBackground &&
    !input.hasConcurrentForegroundWork
  ) {
    return {
      shouldDelegate: false,
      score: 10,
      reason: "Simple informational question; answer directly in foreground without delegating to DeepWork.",
      rejectionCategory: "simple_informational",
      recommendedExecutionType: "research",
      recommendedMode: "read_only",
      factors: {
        estimatedDurationCategory: "trivial",
        independentSubtasks: false,
        manySourcesOrLargeScope: false,
        parallelForegroundBenefit: false,
        explicitBackgroundRequest: false,
      },
    };
  }

  const independentSubtasks =
    Boolean(input.hasConcurrentForegroundWork) ||
    /\b(?:while\s+building|meanwhile|concurrently|parallel|independently|multiple\s+independent\s+workstreams?)\b/i.test(combined);
  const contextFilesHeavy = (input.contextFilesCount ?? 0) >= 8;
  const manySourcesOrLargeScope = largeScope || contextFilesHeavy;
  const extendedDuration =
    manySourcesOrLargeScope ||
    explicitBackground ||
    input.effortTier === "long_horizon_engineering" ||
    directive.length >= 220;

  let score = 0;
  if (explicitBackground) score += 45;
  if (largeScope) score += 50;
  if (independentSubtasks) score += 25;
  if (contextFilesHeavy) score += 15;
  if (input.effortTier === "long_horizon_engineering") score += 25;
  if (input.executionType === "codebase_audit" || input.executionType === "research") {
    score += 10;
  }

  const estimatedDurationCategory = largeScope
    ? "hours_long"
    : extendedDuration
      ? "extended"
      : "short";

  const recommendedExecutionType: DeepWorkExecutionType =
    input.executionType ??
    (/\b(audit|codebase|architecture|refactor|inspect)\b/i.test(combined)
      ? "codebase_audit"
      : /\b(implement|build|migrate|generate)\b/i.test(combined)
        ? "implementation"
        : /\b(verify|test|qa|check)\b/i.test(combined)
          ? "verification"
          : "research");

  const shouldDelegate = score >= 45;

  return {
    shouldDelegate,
    score,
    reason: shouldDelegate
      ? "Task warrants persistent background DeepWork execution due to multi-source scale, extended runtime, explicit background request, or independent parallel benefit."
      : "Foreground Eren execution is sufficient; DeepWork delegation overhead is unnecessary.",
    ...(shouldDelegate ? {} : { rejectionCategory: "foreground_sufficient" as const }),
    recommendedExecutionType,
    recommendedMode: input.executionMode ?? "read_only",
    factors: {
      estimatedDurationCategory,
      independentSubtasks,
      manySourcesOrLargeScope,
      parallelForegroundBenefit: independentSubtasks,
      explicitBackgroundRequest: explicitBackground,
    },
  };
}

export function buildDeepWorkBudget(raw?: Partial<DeepWorkBudget>): DeepWorkBudget {
  const clamp = (val: unknown, fallback: number, min: number, max: number): number => {
    if (typeof val !== "number" || !Number.isFinite(val)) return fallback;
    return Math.max(min, Math.min(max, Math.floor(val)));
  };
  const clampFloat = (val: unknown, fallback: number, min: number, max: number): number => {
    if (typeof val !== "number" || !Number.isFinite(val)) return fallback;
    return Math.max(min, Math.min(max, Number(val.toFixed(4))));
  };

  return {
    maxDurationMs: clamp(raw?.maxDurationMs, DEEPWORK_DEFAULT_MAX_DURATION_MS, 5_000, DEEPWORK_HARD_MAX_DURATION_MS),
    maxTokens: clamp(raw?.maxTokens, DEEPWORK_DEFAULT_MAX_TOKENS, 2_000, DEEPWORK_HARD_MAX_TOKENS),
    maxSteps: clamp(raw?.maxSteps, DEEPWORK_DEFAULT_MAX_STEPS, 1, DEEPWORK_HARD_MAX_STEPS),
    maxCostUsd: clampFloat(raw?.maxCostUsd, DEEPWORK_DEFAULT_MAX_COST_USD, 0.05, DEEPWORK_HARD_MAX_COST_USD),
    maxToolCalls: clamp(raw?.maxToolCalls, 80, 1, 500),
    maxRateLimitRetries: clamp(raw?.maxRateLimitRetries, 6, 0, 20),
    maxTransientRetries: clamp(raw?.maxTransientRetries, 4, 0, 10),
  };
}

export function buildDeepWorkCapabilityGrant(
  input: DelegateBackgroundTaskInput,
): DeepWorkCapabilityGrant {
  const executionMode: DeepWorkExecutionMode =
    input.executionMode === "write_enabled" ? "write_enabled" : "read_only";
  const allowWorkspaceWrites = executionMode === "write_enabled";
  const allowBrowser = input.allowBrowser !== false;
  const allowMcp = Boolean(input.allowMcp);
  const allowTitans = input.allowTitans !== false;

  const allowedSet = new Set<string>(DEEPWORK_READ_ONLY_TOOLS);
  if (allowWorkspaceWrites) {
    for (const toolName of DEEPWORK_WRITE_EXTRA_TOOLS) {
      allowedSet.add(toolName);
    }
  }
  if (allowBrowser) {
    allowedSet.add("cloud_browser");
  }
  if (allowMcp) {
    allowedSet.add("execute_mcp_tool");
  }
  if (allowTitans) {
    allowedSet.add("summon_titan");
  }

  for (const forbidden of DEEPWORK_FORBIDDEN_TOOLS) {
    allowedSet.delete(forbidden);
  }

  return {
    executionMode,
    allowedToolNames: Array.from(allowedSet),
    deniedToolNames: Array.from(DEEPWORK_FORBIDDEN_TOOLS),
    allowBrowser,
    allowMcp,
    allowTitans,
    allowWorkspaceWrites,
    maxTitanCalls: allowTitans ? 4 : 0,
    requireApprovalForHighRisk: true,
    requiresVision: Boolean(input.requiresVision),
  };
}
