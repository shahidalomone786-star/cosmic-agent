import { resolveWorkspaceAccess } from "../../ruflo/phase13-governance";
import {
  buildDeepWorkModelSnapshot,
  selectDeepWorkModelSnapshot,
  validateModelCapabilitiesForDeepWork,
} from "./deepwork-model-session";
import {
  buildDeepWorkBudget,
  buildDeepWorkCapabilityGrant,
  evaluateDeepWorkDelegationPolicy,
} from "./deepwork-policy";
import { appendDeepWorkEvent, listDeepWorkEvents, subscribeDeepWorkEvents } from "./deepwork-progress";
import {
  cancelDeepWorkRun,
  createDeepWorkRunRecord,
  getDeepWorkRun,
  getDeepWorkRunDetail,
  listDeepWorkRuns,
  pauseDeepWorkRun,
  resolveDeepWorkRunApproval,
  resumeDeepWorkRun,
  updateDeepWorkRunBudget,
} from "./deepwork-queue";
import {
  type DeepWorkBudget,
  type DeepWorkDelegationEvaluation,
  type DeepWorkReport,
  type DeepWorkRunDetail,
  type DeepWorkRunRecord,
  type DelegateBackgroundTaskInput,
} from "./deepwork-types";
import { getActiveDeepWorkWorker } from "./deepwork-worker";

export interface DelegateBackgroundTaskResult {
  delegated: boolean;
  deduplicated?: boolean;
  backgroundTaskId?: string;
  run?: DeepWorkRunRecord;
  policyEvaluation: DeepWorkDelegationEvaluation;
  error?: string;
}

export async function delegateBackgroundTask(
  input: DelegateBackgroundTaskInput,
): Promise<DelegateBackgroundTaskResult> {
  const workspaceId = input.workspaceId?.trim() || "default";
  const access = await resolveWorkspaceAccess(input.userId, workspaceId);
  if (!access) {
    throw new Error(`Workspace '${workspaceId}' not found or access denied.`);
  }

  const evaluation = evaluateDeepWorkDelegationPolicy({
    objective: input.objective,
    detailedDirective: input.detailedDirective,
    researchScope: input.researchScope,
    executionType: input.executionType,
    executionMode: input.executionMode,
    contextFilesCount: input.contextFiles?.length ?? 0,
    hasConcurrentForegroundWork: /\bwhile\b/i.test(
      `${input.objective} ${input.detailedDirective}`,
    ),
    ...(input.effortTier ? { effortTier: input.effortTier } : {}),
  });

  if (!input.forcePolicyBypass && !evaluation.shouldDelegate) {
    return {
      delegated: false,
      policyEvaluation: evaluation,
      error: evaluation.reason,
    };
  }

  const executionType = input.executionType ?? evaluation.recommendedExecutionType;
  const executionMode = input.executionMode ?? evaluation.recommendedMode;
  const workload = input.requiresVision
    ? "vision"
    : executionType === "research"
      ? "research"
      : executionMode === "write_enabled"
        ? "coding"
        : "tool_execution";

  const modelSnapshot = input.selectedModel?.trim()
    ? buildDeepWorkModelSnapshot({
        selectedModelId: input.selectedModel,
        allowModelFallback: input.allowModelFallback,
      })
    : selectDeepWorkModelSnapshot({
        userId: input.userId,
        selectedModelId: input.selectedModel,
        workload,
        requiresVision: Boolean(input.requiresVision),
        requiresTools: true,
        allowModelFallback: input.allowModelFallback,
      });

  const capCheck = validateModelCapabilitiesForDeepWork(modelSnapshot, {
    requiresVision: Boolean(input.requiresVision),
    requiresTools: false,
  });
  if (!capCheck.ok) {
    return {
      delegated: false,
      policyEvaluation: evaluation,
      error: capCheck.reason,
    };
  }

  const capabilityGrant = buildDeepWorkCapabilityGrant({
    ...input,
    executionType,
    executionMode,
  });
  const budget = buildDeepWorkBudget(input.budgets);

  const directiveParts = [input.detailedDirective.trim()];
  if (input.researchScope?.trim()) {
    directiveParts.push(`Research Scope: ${input.researchScope.trim()}`);
  }
  if (input.contextFiles && input.contextFiles.length > 0) {
    directiveParts.push(`Context Files: ${input.contextFiles.join(", ")}`);
  }

  const run = await createDeepWorkRunRecord({
    userId: input.userId,
    workspaceId,
    conversationId: input.conversationId,
    parentTaskId: input.parentTaskId,
    objective: input.objective.trim(),
    directive: directiveParts.filter(Boolean).join("\n\n"),
    executionType,
    executionMode,
    priority: input.priority ?? "normal",
    modelSnapshot,
    capabilityGrant,
    budget,
    idempotencyKey: input.idempotencyKey,
  });

  const deduplicated = Boolean(run._deduplicated);

  // Trigger an immediate background tick if worker is running without waiting for completion
  const activeWorker = getActiveDeepWorkWorker();
  if (activeWorker && !deduplicated) {
    void activeWorker.tickOnce().catch(() => undefined);
  }

  return {
    delegated: true,
    ...(deduplicated ? { deduplicated: true } : {}),
    backgroundTaskId: run.id,
    run,
    policyEvaluation: evaluation,
  };
}

export async function listDeepWorkRunsForUser(input: {
  userId: string;
  conversationId?: string;
  workspaceId?: string;
  limit?: number;
}): Promise<DeepWorkRunRecord[]> {
  return listDeepWorkRuns(input);
}

export async function getDeepWorkRunForUser(
  userId: string,
  runId: string,
): Promise<DeepWorkRunRecord | null> {
  return getDeepWorkRun(userId, runId);
}

export async function getDeepWorkRunDetailForUser(
  userId: string,
  runId: string,
): Promise<DeepWorkRunDetail | null> {
  return getDeepWorkRunDetail(userId, runId);
}

export async function getDeepWorkReportForUser(
  userId: string,
  runId: string,
): Promise<DeepWorkReport | null> {
  const run = await getDeepWorkRun(userId, runId);
  if (!run) return null;
  return run.reportJson;
}

export async function pauseDeepWorkRunForUser(
  userId: string,
  runId: string,
  reason?: string,
): Promise<DeepWorkRunRecord | null> {
  return pauseDeepWorkRun(userId, runId, reason);
}

export async function resumeDeepWorkRunForUser(
  userId: string,
  runId: string,
): Promise<DeepWorkRunRecord | null> {
  const run = await resumeDeepWorkRun(userId, runId);
  const activeWorker = getActiveDeepWorkWorker();
  if (run && activeWorker) {
    void activeWorker.tickOnce().catch(() => undefined);
  }
  return run;
}

export async function cancelDeepWorkRunForUser(
  userId: string,
  runId: string,
  reason?: string,
): Promise<DeepWorkRunRecord | null> {
  return cancelDeepWorkRun(userId, runId, reason);
}

export async function updateDeepWorkBudgetForUser(
  userId: string,
  runId: string,
  patch: Partial<DeepWorkBudget>,
): Promise<DeepWorkRunRecord | null> {
  return updateDeepWorkRunBudget(userId, runId, patch);
}

export async function resolveDeepWorkApprovalForUser(input: {
  userId: string;
  runId: string;
  decision: "approved" | "rejected";
  note?: string;
}): Promise<DeepWorkRunRecord | null> {
  const run = await resolveDeepWorkRunApproval(input);
  const activeWorker = getActiveDeepWorkWorker();
  if (run && activeWorker) {
    void activeWorker.tickOnce().catch(() => undefined);
  }
  return run;
}

export async function subscribeDeepWorkRunEventsForUser(
  userId: string,
  runId: string,
  afterSequence: number | undefined,
  onEvent: (event: Awaited<ReturnType<typeof listDeepWorkEvents>>[number]) => void,
): Promise<{
  replay: Awaited<ReturnType<typeof listDeepWorkEvents>>;
  unsubscribe: () => void;
} | null> {
  const run = await getDeepWorkRun(userId, runId);
  if (!run) return null;
  const replay = await listDeepWorkEvents(runId, afterSequence);
  const sub = subscribeDeepWorkEvents(runId, onEvent, {
    status: run.status,
    currentStage: run.currentStage,
  });
  return {
    replay,
    unsubscribe: sub.unsubscribe,
  };
}

export { appendDeepWorkEvent };
