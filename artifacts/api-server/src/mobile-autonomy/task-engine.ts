import crypto from "node:crypto";
import {
  and,
  asc,
  db,
  DEFAULT_AUTONOMY_RESOURCE_BUDGETS,
  DEFAULT_AUTONOMY_RESOURCE_USAGE,
  desc,
  eq,
  erenWorkflowStepsTable,
  erenWorkflowsTable,
  mobileAutonomyCheckpointsTable,
  mobileAutonomyEventsTable,
  mobileAutonomyJournalStepsTable,
  mobileAutonomyModelDecisionsTable,
  mobileAutonomyTasksTable,
  mobileAutonomyWebSessionsTable,
  type ExecutionChannel,
  type MobileAutonomyResourceBudgets,
  type MobileAutonomyResourceUsage,
  type MobileAutonomyTaskStatus,
  type ModelRoutingCategory,
} from "@workspace/db";
import {
  CloudBrowserSessionExpiredError,
  computeRetryBackoffMs,
  defaultCloudBrowserManager,
  type BrowserObservationMode,
  type CloudBrowserSessionManager,
  type ComputerUsePlanner,
  type ComputerUseTextReasoner,
  type VisionModelRunner,
} from "../eren/browser";
import {
  estimateUsageCostMicroUsd,
  executeRoutedModelTurn,
  recordModelRoutingDecision,
  selectModelForTask,
  type RoutedModelAdapter,
} from "../eren/model-router";
import { logger } from "../lib/logger";
import { recordGovernanceAudit } from "../ruflo/phase13-governance";
import {
  advanceWorkflowExecution,
  cancelWorkflowExecution,
  decideWorkflowApprovalAndAdvance,
  getWorkflowByTaskIdForUser,
  pauseWorkflowExecution,
  resumeWorkflowExecution,
  type WorkflowStateSnapshot,
} from "../eren/workflows";
import {
  applyUsageDelta,
  assertWithinBudget,
  BudgetExceededError,
  checkBudgetDelta,
  compactTaskWorkingContext,
  normalizeResourceBudgets,
  normalizeResourceUsage,
} from "./budget-controller";
import { orchestrateExecutionEnvironment } from "./environment-orchestrator";
import {
  executeRoutedCapability,
  type CloudBrowserResearchRunner,
  type ExecutionStepOutcome,
} from "./execution-router";
import {
  ingestVisualArtifact,
  listTaskVisualArtifacts,
  type VisualContextAnalyzer,
} from "./visual-context";
import { encryptIntegrationSecret } from "./official-integrations";
import type {
  HandoffRequestPayload,
  MobileAutonomyArtifactRecord,
  MobileAutonomyCheckpointRecord,
  MobileAutonomyEventRecord,
  MobileAutonomyJournalStepRecord,
  MobileAutonomyModelDecisionRecord,
  MobileAutonomyTaskRecord,
  PendingApprovalPayload,
  PublicWebSessionRecord,
  RetentionPolicy,
  TaskStepSpec,
  VerificationReportPayload,
  VerificationStatus,
} from "./types";

const WORKER_INSTANCE_ID = `worker-${crypto.randomUUID().slice(0, 8)}`;
const DEFAULT_DEADLINE_MS = 30 * 60 * 1000; // 30 minutes
const DEFAULT_LEASE_MS = 60 * 1000;
const DEFAULT_TOKEN_BUDGET = DEFAULT_AUTONOMY_RESOURCE_BUDGETS.maxTokens;

const TERMINAL_STATUSES = new Set<MobileAutonomyTaskStatus>([
  "COMPLETED",
  "FAILED",
  "CANCELLED",
]);

export type ErenLoopRunner = (input: {
  userId: string;
  projectId: string;
  taskId: string;
  goal: string;
  executionId: string;
  modelId: string;
  modelCategory: ModelRoutingCategory;
  browserSessionId?: string | null;
  abortSignal?: AbortSignal;
  onModelUsage?: (usage: {
    modelId: string;
    category: ModelRoutingCategory;
    inputTokens: number;
    outputTokens: number;
    cachedTokens?: number;
    totalTokens: number;
    requiresVision?: boolean;
  }) => Promise<void> | void;
  onToolDurationMs?: (durationMs: number) => Promise<void> | void;
}) => Promise<{
  ok: boolean;
  summary: string;
  verificationStatus: VerificationStatus;
  browserSessionId?: string | null;
  activeTabId?: string | null;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    cachedTokens?: number;
    totalTokens: number;
    modelCalls?: number;
    visionRequests?: number;
  };
  requiresApproval?: boolean;
  approvalPayload?: PendingApprovalPayload;
  requiresUserAction?: boolean;
  handoffPayload?: HandoffRequestPayload;
  error?: string;
}>;

type TaskEventListener = (event: MobileAutonomyEventRecord) => void;
const TASK_EVENT_SUBSCRIBERS_KEY = Symbol.for(
  "cosmic.mobileAutonomy.taskEventSubscribers",
);
const taskSubscribersGlobal = globalThis as typeof globalThis & {
  [TASK_EVENT_SUBSCRIBERS_KEY]?: Map<string, Set<TaskEventListener>>;
};
const taskEventSubscribers = (taskSubscribersGlobal[TASK_EVENT_SUBSCRIBERS_KEY] ??=
  new Map<string, Set<TaskEventListener>>());

const TASK_LOCK_QUEUE_KEY = Symbol.for("cosmic.mobileAutonomy.taskLockQueue");
const taskLockGlobal = globalThis as typeof globalThis & {
  [TASK_LOCK_QUEUE_KEY]?: Map<string, Promise<void>>;
};
const taskLockQueue = (taskLockGlobal[TASK_LOCK_QUEUE_KEY] ??= new Map());

async function withTaskLock<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
  const prev = taskLockQueue.get(taskId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.catch(() => undefined).then(() => current);
  taskLockQueue.set(taskId, chained);
  await prev.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (taskLockQueue.get(taskId) === chained) {
      taskLockQueue.delete(taskId);
    }
  }
}

function classifyTaskErrorCode(message?: string | null): string | null {
  if (!message || !message.trim()) return null;
  if (/SESSION_EXPIRED|session.*has expired|is expired/i.test(message)) {
    return "SESSION_EXPIRED";
  }
  if (
    /MISSING_MODEL_CREDENTIALS|No usable Gemini API key|Platform API keys are disabled|Missing Gemini API key/i.test(
      message,
    )
  ) {
    return "MISSING_MODEL_CREDENTIALS";
  }
  if (/SSRF|private|loopback|metadata|blocked.*url/i.test(message)) {
    return "SSRF_BLOCKED";
  }
  if (/Approval invalidation|paramsHash|parameters hash/i.test(message)) {
    return "APPROVAL_INVALIDATED";
  }
  if (/budget.*exhaust|Budget exceeded|deadline exceeded/i.test(message)) {
    return "BUDGET_EXCEEDED";
  }
  if (/Chromium executable|playwright-core.*missing/i.test(message)) {
    return "CHROMIUM_UNAVAILABLE";
  }
  if (/human_handoff|CAPTCHA|MFA|login wall/i.test(message)) {
    return "HUMAN_HANDOFF_REQUIRED";
  }
  return "EXECUTION_FAILED";
}

function buildEvidenceEntry(input: {
  type: "screenshot" | "artifact" | "observation";
  artifactId?: string | null;
  screenshotId?: string | null;
  url?: string | null;
  title?: string | null;
  verificationStatus?: VerificationStatus;
}): Record<string, unknown> {
  return {
    type: input.type,
    ...(input.artifactId ? { artifactId: input.artifactId } : {}),
    ...(input.screenshotId ? { screenshotId: input.screenshotId } : {}),
    ...(input.url ? { url: input.url } : {}),
    ...(input.title ? { title: input.title } : {}),
    ...(input.verificationStatus
      ? { verificationStatus: input.verificationStatus }
      : {}),
    recordedAt: new Date().toISOString(),
  };
}

export function subscribeTaskEvents(
  taskId: string,
  listener: TaskEventListener,
): () => void {
  let set = taskEventSubscribers.get(taskId);
  if (!set) {
    set = new Set();
    taskEventSubscribers.set(taskId, set);
  }
  set.add(listener);
  return () => {
    const cur = taskEventSubscribers.get(taskId);
    if (!cur) return;
    cur.delete(listener);
    if (cur.size === 0) taskEventSubscribers.delete(taskId);
  };
}

export function toTaskRecord(
  row: typeof mobileAutonomyTasksTable.$inferSelect,
): MobileAutonomyTaskRecord {
  const executionChannel = row.executionChannel as ExecutionChannel;
  const steps = Array.isArray(row.steps)
    ? (row.steps as unknown as TaskStepSpec[])
    : [];
  const verificationReport =
    (row.verificationReport as VerificationReportPayload | null) ?? null;

  const rawApproval =
    (row.pendingApproval as PendingApprovalPayload | null) ?? null;
  const pendingApproval: PendingApprovalPayload | null = rawApproval
    ? {
        ...rawApproval,
        action: rawApproval.action ?? rawApproval.capabilityId,
        riskTier: rawApproval.riskTier ?? rawApproval.riskLevel,
      }
    : null;

  const rawHandoff =
    (row.handoffRequest as HandoffRequestPayload | null) ?? null;
  const handoffRequest: HandoffRequestPayload | null = rawHandoff
    ? {
        ...rawHandoff,
        safeUriType:
          rawHandoff.safeUriType ??
          (rawHandoff.intentUri
            ? "intent"
            : rawHandoff.targetUrl?.startsWith("mailto:")
              ? "mailto"
              : rawHandoff.targetUrl
                ? "https"
                : "none"),
        requiresScreenshot:
          typeof rawHandoff.requiresScreenshot === "boolean"
            ? rawHandoff.requiresScreenshot
            : Boolean(rawHandoff.requiresScreenshotEvidence),
        reason:
          rawHandoff.reason ??
          "Human handoff required outside Cloud Browser and Official API authority.",
      }
    : null;

  const verificationStatus: VerificationStatus =
    verificationReport?.outcome ?? "NOT_VERIFIED";
  const outcomeSummary: Record<string, unknown> | null = verificationReport
    ? {
        ...verificationReport,
        ...(row.resultSummary ? { resultSummary: row.resultSummary } : {}),
      }
    : row.resultSummary
      ? { summary: row.resultSummary }
      : null;

  const meta =
    row.metadata && typeof row.metadata === "object" ? row.metadata : {};
  const resourceUsage = normalizeResourceUsage(
    (row as { resourceUsage?: Partial<MobileAutonomyResourceUsage> }).resourceUsage,
  );
  const maxRuntimeMs =
    typeof (row as { maxRuntimeMs?: number }).maxRuntimeMs === "number"
      ? (row as { maxRuntimeMs: number }).maxRuntimeMs
      : DEFAULT_DEADLINE_MS;
  const resourceBudgets = normalizeResourceBudgets(
    (row as { resourceBudgets?: Partial<MobileAutonomyResourceBudgets> })
      .resourceBudgets,
    {
      maxTokens: row.tokenBudget,
      maxRetries: row.maxRetries,
      maxRuntimeMs,
    },
  );

  const browserSessionId =
    (row as { browserSessionId?: string | null }).browserSessionId ??
    (typeof meta.browserSessionId === "string" ? meta.browserSessionId : null);

  return {
    id: row.id,
    userId: row.userId,
    projectId: row.projectId,
    erenSessionId: row.erenSessionId ?? null,
    idempotencyKey: row.idempotencyKey ?? null,
    title: row.title,
    goal: row.goal,
    status: row.status as MobileAutonomyTaskStatus,
    executionChannel,
    channel: executionChannel,
    capabilityId: row.capabilityId ?? null,
    executionId: (row as { executionId?: string | null }).executionId ?? null,
    currentObjective:
      (row as { currentObjective?: string | null }).currentObjective ??
      row.goal ??
      null,
    currentSubtask:
      (row as { currentSubtask?: string | null }).currentSubtask ??
      steps[row.currentStepIndex]?.title ??
      null,
    modelCategory:
      ((row as { modelCategory?: string | null })
        .modelCategory as ModelRoutingCategory | null) ?? null,
    activeModelId:
      (row as { activeModelId?: string | null }).activeModelId ?? null,
    verificationStatus,
    currentStep: steps[row.currentStepIndex]?.title ?? null,
    stepCount: steps.length,
    maxSteps: Math.max(steps.length, 12),
    steps,
    currentStepIndex: row.currentStepIndex,
    retryCount: row.retryCount,
    recoveryCount: (row as { recoveryCount?: number }).recoveryCount ?? 0,
    maxRetries: row.maxRetries,
    maxRuntimeMs,
    tokenBudget: row.tokenBudget,
    tokensUsed: row.tokensUsed,
    inputTokensUsed: row.inputTokensUsed,
    outputTokensUsed: row.outputTokensUsed,
    estimatedCostMicroUsd:
      (row as { estimatedCostMicroUsd?: number }).estimatedCostMicroUsd ??
      resourceUsage.estimatedCostMicroUsd,
    resourceUsage,
    resourceBudgets,
    browserSessionId,
    activeTabId:
      (row as { activeTabId?: string | null }).activeTabId ?? null,
    deadlineAt: new Date(row.deadlineAt).toISOString(),
    workerId: row.workerId ?? null,
    leaseToken: (row as { leaseToken?: string | null }).leaseToken ?? null,
    leaseExpiresAt: row.leaseExpiresAt
      ? new Date(row.leaseExpiresAt).toISOString()
      : null,
    lastHeartbeatAt: (row as { lastHeartbeatAt?: Date | string | null })
      .lastHeartbeatAt
      ? new Date(
          (row as { lastHeartbeatAt: Date | string }).lastHeartbeatAt,
        ).toISOString()
      : null,
    handoffRequest,
    pendingApproval,
    verificationReport,
    outcomeSummary,
    resultSummary: row.resultSummary ?? null,
    error: row.error ?? null,
    lastError: row.error ?? null,
    metadata: meta,
    // Phase 6C Shared Dual-Environment Contract
    sourceSurface:
      row.sourceSurface === "website" || row.sourceSurface === "pwa"
        ? row.sourceSurface
        : meta.sourceSurface === "website" || meta.sourceSurface === "pwa"
          ? meta.sourceSurface
          : "api",
    selectedEnvironment:
      ((row as { selectedEnvironment?: string | null }).selectedEnvironment as ExecutionChannel | undefined) ??
      executionChannel,
    environmentCapabilities:
      (row as { environmentCapabilities?: Record<string, unknown> })
        .environmentCapabilities &&
      typeof (row as { environmentCapabilities?: unknown }).environmentCapabilities ===
        "object"
        ? (row as { environmentCapabilities: Record<string, unknown> })
            .environmentCapabilities
        : {},
    checkpointId:
      (row as { checkpointId?: string | null }).checkpointId ?? null,
    approvalState:
      (row as { approvalState?: string | null }).approvalState ??
      (pendingApproval?.decision ??
        (row.status === "WAITING_FOR_APPROVAL" ? "pending" : "none")),
    approvalParameterHash:
      (row as { approvalParameterHash?: string | null }).approvalParameterHash ??
      pendingApproval?.paramsHash ??
      null,
    evidenceReferences: Array.isArray(
      (row as { evidenceReferences?: unknown }).evidenceReferences,
    )
      ? ((row as { evidenceReferences: Array<Record<string, unknown>> })
          .evidenceReferences)
      : [],
    errorCode:
      (row as { errorCode?: string | null }).errorCode ??
      classifyTaskErrorCode(row.error),
    recoveryState:
      (row as { recoveryState?: Record<string, unknown> }).recoveryState &&
      typeof (row as { recoveryState?: unknown }).recoveryState === "object"
        ? (row as { recoveryState: Record<string, unknown> }).recoveryState
        : {},
    // Canonical snake_case contract aliases
    task_id: row.id,
    user_id: row.userId,
    intent: row.goal,
    selected_environment:
      ((row as { selectedEnvironment?: string | null }).selectedEnvironment as ExecutionChannel | undefined) ??
      executionChannel,
    environment_capabilities:
      (row as { environmentCapabilities?: Record<string, unknown> })
        .environmentCapabilities &&
      typeof (row as { environmentCapabilities?: unknown }).environmentCapabilities ===
        "object"
        ? (row as { environmentCapabilities: Record<string, unknown> })
            .environmentCapabilities
        : {},
    task_status: row.status as MobileAutonomyTaskStatus,
    current_step: steps[row.currentStepIndex]?.title ?? null,
    checkpoint_id:
      (row as { checkpointId?: string | null }).checkpointId ?? null,
    browser_session_id: browserSessionId,
    approval_state:
      (row as { approvalState?: string | null }).approvalState ??
      (pendingApproval?.decision ??
        (row.status === "WAITING_FOR_APPROVAL" ? "pending" : "none")),
    approval_parameter_hash:
      (row as { approvalParameterHash?: string | null }).approvalParameterHash ??
      pendingApproval?.paramsHash ??
      null,
    evidence_references: Array.isArray(
      (row as { evidenceReferences?: unknown }).evidenceReferences,
    )
      ? ((row as { evidenceReferences: Array<Record<string, unknown>> })
          .evidenceReferences)
      : [],
    error_code:
      (row as { errorCode?: string | null }).errorCode ??
      classifyTaskErrorCode(row.error),
    recovery_state:
      (row as { recoveryState?: Record<string, unknown> }).recoveryState &&
      typeof (row as { recoveryState?: unknown }).recoveryState === "object"
        ? (row as { recoveryState: Record<string, unknown> }).recoveryState
        : {},
    source_surface:
      row.sourceSurface === "website" || row.sourceSurface === "pwa"
        ? row.sourceSurface
        : meta.sourceSurface === "website" || meta.sourceSurface === "pwa"
          ? meta.sourceSurface
          : "api",
    created_at: new Date(row.createdAt).toISOString(),
    updated_at: new Date(row.updatedAt).toISOString(),
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
    startedAt: row.startedAt ? new Date(row.startedAt).toISOString() : null,
    pausedAt: row.pausedAt ? new Date(row.pausedAt).toISOString() : null,
    completedAt: row.completedAt
      ? new Date(row.completedAt).toISOString()
      : null,
  };
}

export async function appendTaskEvent(input: {
  taskId: string;
  userId: string;
  type: string;
  channel?: string | null;
  status?: string | null;
  message: string;
  payload?: Record<string, unknown>;
}): Promise<MobileAutonomyEventRecord> {
  const existing = await db
    .select()
    .from(mobileAutonomyEventsTable)
    .where(eq(mobileAutonomyEventsTable.taskId, input.taskId))
    .orderBy(desc(mobileAutonomyEventsTable.sequence))
    .limit(1);

  const nextSeq = (existing[0]?.sequence ?? 0) + 1;
  const now = new Date();
  const payloadObj: Record<string, unknown> = {
    ...(input.payload ?? {}),
    ...(input.status ? { status: input.status } : {}),
  };
  const row = {
    id: crypto.randomUUID(),
    taskId: input.taskId,
    userId: input.userId,
    sequence: nextSeq,
    type: input.type,
    channel: input.channel ?? null,
    message: input.message,
    payload: payloadObj,
    createdAt: now,
  };
  await db.insert(mobileAutonomyEventsTable).values(row);

  const eventRecord: MobileAutonomyEventRecord = {
    id: row.id,
    taskId: row.taskId,
    userId: row.userId,
    sequence: row.sequence,
    type: row.type,
    channel: row.channel,
    status: input.status ?? null,
    message: row.message,
    payload: row.payload,
    metadata: row.payload,
    createdAt: now.toISOString(),
  };

  const listeners = taskEventSubscribers.get(input.taskId);
  if (listeners) {
    for (const listener of listeners) {
      try {
        listener(eventRecord);
      } catch {
        // ignore listener errors
      }
    }
  }
  return eventRecord;
}

export async function saveTaskCheckpoint(
  task: MobileAutonomyTaskRecord,
  label: string,
): Promise<MobileAutonomyCheckpointRecord> {
  const existing = await db
    .select()
    .from(mobileAutonomyCheckpointsTable)
    .where(eq(mobileAutonomyCheckpointsTable.taskId, task.id))
    .orderBy(desc(mobileAutonomyCheckpointsTable.sequence))
    .limit(1);

  const nextSeq = (existing[0]?.sequence ?? 0) + 1;
  const now = new Date();
  const snapshot = {
    status: task.status,
    executionId: task.executionId,
    executionChannel: task.executionChannel,
    capabilityId: task.capabilityId,
    currentObjective: task.currentObjective,
    currentSubtask: task.currentSubtask,
    currentStepIndex: task.currentStepIndex,
    steps: task.steps,
    modelCategory: task.modelCategory,
    activeModelId: task.activeModelId,
    browserSessionId: task.browserSessionId,
    activeTabId: task.activeTabId,
    tokensUsed: task.tokensUsed,
    retryCount: task.retryCount,
    recoveryCount: task.recoveryCount,
    resourceUsage: task.resourceUsage,
    compactedSummary:
      typeof task.metadata?.compactedWorkingContext === "string"
        ? task.metadata.compactedWorkingContext
        : null,
  };
  const row = {
    id: crypto.randomUUID(),
    taskId: task.id,
    userId: task.userId,
    sequence: nextSeq,
    label,
    stateSnapshot: snapshot,
    createdAt: now,
  };
  await db.insert(mobileAutonomyCheckpointsTable).values(row);
  await db
    .update(mobileAutonomyTasksTable)
    .set({
      checkpointId: row.id,
      recoveryState: {
        ...(task.recoveryState ?? {}),
        lastCheckpointId: row.id,
        lastCheckpointLabel: label,
        lastCheckpointAt: now.toISOString(),
        recoveryCount: task.recoveryCount ?? 0,
      },
      updatedAt: now,
    })
    .where(eq(mobileAutonomyTasksTable.id, task.id));
  task.checkpointId = row.id;
  task.checkpoint_id = row.id;

  return {
    id: row.id,
    taskId: row.taskId,
    userId: row.userId,
    sequence: row.sequence,
    label: row.label,
    phase: row.label,
    status: task.status,
    stateSnapshot: row.stateSnapshot,
    createdAt: now.toISOString(),
  };
}

export async function getOwnedTaskRow(
  userId: string,
  taskId: string,
): Promise<typeof mobileAutonomyTasksTable.$inferSelect | null> {
  const [row] = await db
    .select()
    .from(mobileAutonomyTasksTable)
    .where(
      and(
        eq(mobileAutonomyTasksTable.id, taskId),
        eq(mobileAutonomyTasksTable.userId, userId),
      ),
    )
    .limit(1);
  return row ?? null;
}

export function computeStepPayloadHash(payload: unknown): string {
  const json = JSON.stringify(payload ?? {}, (_k, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.keys(v as Record<string, unknown>)
          .sort()
          .reduce<Record<string, unknown>>((acc, key) => {
            acc[key] = (v as Record<string, unknown>)[key];
            return acc;
          }, {})
      : v,
  );
  return crypto.createHash("sha256").update(json).digest("hex").slice(0, 32);
}

function toJournalStepRecord(
  row: typeof mobileAutonomyJournalStepsTable.$inferSelect,
): MobileAutonomyJournalStepRecord {
  return {
    id: row.id,
    taskId: row.taskId,
    userId: row.userId,
    executionId: row.executionId,
    stepIndex: row.stepIndex,
    idempotencyKey: row.idempotencyKey,
    stepKind: row.stepKind,
    actionName: row.actionName,
    intentSummary: row.intentSummary,
    payloadHash: row.payloadHash,
    isIdempotent: row.isIdempotent,
    status: row.status,
    attemptCount: row.attemptCount,
    modelCategory: row.modelCategory ?? null,
    modelUsed: row.modelUsed ?? null,
    verificationStatus: row.verificationStatus ?? null,
    resultSnapshot: row.resultSnapshot ?? null,
    error: row.error ?? null,
    startedAt: row.startedAt ? new Date(row.startedAt).toISOString() : null,
    completedAt: row.completedAt
      ? new Date(row.completedAt).toISOString()
      : null,
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
}

export async function beginJournalStep(input: {
  taskId: string;
  userId: string;
  executionId: string;
  stepIndex: number;
  idempotencyKey: string;
  stepKind: string;
  actionName: string;
  intentSummary: string;
  payload: unknown;
  isIdempotent: boolean;
  modelCategory?: string | null;
  modelUsed?: string | null;
}): Promise<{
  decision: "proceed" | "already_completed" | "uncertain_in_flight";
  step: MobileAutonomyJournalStepRecord;
}> {
  const payloadHash = computeStepPayloadHash(input.payload);
  const [existing] = await db
    .select()
    .from(mobileAutonomyJournalStepsTable)
    .where(
      and(
        eq(mobileAutonomyJournalStepsTable.taskId, input.taskId),
        eq(mobileAutonomyJournalStepsTable.idempotencyKey, input.idempotencyKey),
      ),
    )
    .limit(1);

  if (existing) {
    if (existing.status === "completed") {
      return {
        decision: "already_completed",
        step: toJournalStepRecord(existing),
      };
    }
    if (
      existing.status === "in_flight" &&
      !existing.isIdempotent
    ) {
      return {
        decision: "uncertain_in_flight",
        step: toJournalStepRecord(existing),
      };
    }
    const now = new Date();
    const [updated] = await db
      .update(mobileAutonomyJournalStepsTable)
      .set({
        executionId: input.executionId,
        status: "in_flight",
        attemptCount: existing.attemptCount + 1,
        modelCategory: input.modelCategory ?? existing.modelCategory ?? null,
        modelUsed: input.modelUsed ?? existing.modelUsed ?? null,
        startedAt: now,
        updatedAt: now,
        error: null,
      })
      .where(eq(mobileAutonomyJournalStepsTable.id, existing.id))
      .returning();
    return {
      decision: "proceed",
      step: toJournalStepRecord(updated!),
    };
  }

  const now = new Date();
  const row = {
    id: crypto.randomUUID(),
    taskId: input.taskId,
    userId: input.userId,
    executionId: input.executionId,
    stepIndex: input.stepIndex,
    idempotencyKey: input.idempotencyKey,
    stepKind: input.stepKind,
    actionName: input.actionName,
    intentSummary: input.intentSummary.slice(0, 300),
    payloadHash,
    isIdempotent: input.isIdempotent,
    status: "in_flight",
    attemptCount: 1,
    modelCategory: input.modelCategory ?? null,
    modelUsed: input.modelUsed ?? null,
    verificationStatus: null,
    resultSnapshot: null,
    error: null,
    startedAt: now,
    completedAt: null,
    createdAt: now,
    updatedAt: now,
  };
  await db.insert(mobileAutonomyJournalStepsTable).values(row);
  return {
    decision: "proceed",
    step: toJournalStepRecord(
      row as typeof mobileAutonomyJournalStepsTable.$inferSelect,
    ),
  };
}

export async function pauseJournalStep(input: {
  taskId: string;
  idempotencyKey: string;
  status: "waiting_approval" | "waiting_user";
}): Promise<void> {
  await db
    .update(mobileAutonomyJournalStepsTable)
    .set({
      status: input.status,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(mobileAutonomyJournalStepsTable.taskId, input.taskId),
        eq(mobileAutonomyJournalStepsTable.idempotencyKey, input.idempotencyKey),
      ),
    );
}

export async function completeJournalStep(input: {
  taskId: string;
  idempotencyKey: string;
  verificationStatus: VerificationStatus;
  resultSnapshot?: Record<string, unknown> | null;
  modelCategory?: string | null;
  modelUsed?: string | null;
}): Promise<void> {
  const now = new Date();
  await db
    .update(mobileAutonomyJournalStepsTable)
    .set({
      status: "completed",
      verificationStatus: input.verificationStatus,
      resultSnapshot: input.resultSnapshot ?? null,
      ...(input.modelCategory ? { modelCategory: input.modelCategory } : {}),
      ...(input.modelUsed ? { modelUsed: input.modelUsed } : {}),
      completedAt: now,
      updatedAt: now,
      error: null,
    })
    .where(
      and(
        eq(mobileAutonomyJournalStepsTable.taskId, input.taskId),
        eq(mobileAutonomyJournalStepsTable.idempotencyKey, input.idempotencyKey),
      ),
    );
}

export async function failJournalStep(input: {
  taskId: string;
  idempotencyKey: string;
  error: string;
  verificationStatus?: VerificationStatus;
}): Promise<void> {
  const now = new Date();
  await db
    .update(mobileAutonomyJournalStepsTable)
    .set({
      status: "failed",
      verificationStatus: input.verificationStatus ?? "NOT_VERIFIED",
      error: input.error.slice(0, 600),
      updatedAt: now,
    })
    .where(
      and(
        eq(mobileAutonomyJournalStepsTable.taskId, input.taskId),
        eq(mobileAutonomyJournalStepsTable.idempotencyKey, input.idempotencyKey),
      ),
    );
}

export async function listTaskJournalSteps(
  userId: string,
  taskId: string,
): Promise<MobileAutonomyJournalStepRecord[]> {
  const rows = await db
    .select()
    .from(mobileAutonomyJournalStepsTable)
    .where(
      and(
        eq(mobileAutonomyJournalStepsTable.taskId, taskId),
        eq(mobileAutonomyJournalStepsTable.userId, userId),
      ),
    )
    .orderBy(asc(mobileAutonomyJournalStepsTable.stepIndex));
  return rows.map(toJournalStepRecord);
}

export async function listTaskModelDecisions(
  userId: string,
  taskId: string,
): Promise<MobileAutonomyModelDecisionRecord[]> {
  const rows = await db
    .select()
    .from(mobileAutonomyModelDecisionsTable)
    .where(
      and(
        eq(mobileAutonomyModelDecisionsTable.taskId, taskId),
        eq(mobileAutonomyModelDecisionsTable.userId, userId),
      ),
    )
    .orderBy(asc(mobileAutonomyModelDecisionsTable.createdAt));
  return rows.map((r) => ({
    id: r.id,
    taskId: r.taskId,
    userId: r.userId,
    executionId: r.executionId ?? null,
    stepIndex: r.stepIndex ?? null,
    taskType: r.taskType,
    requestedCategory: r.requestedCategory,
    selectedCategory: r.selectedCategory,
    selectedModelId: r.selectedModelId,
    provider: r.provider,
    capabilityCheckPassed: r.capabilityCheckPassed,
    capabilityCheckReason: r.capabilityCheckReason ?? null,
    escalatedFromModel: r.escalatedFromModel ?? null,
    fallbackFromModel: r.fallbackFromModel ?? null,
    reason: r.reason,
    inputTokens: r.inputTokens,
    outputTokens: r.outputTokens,
    cachedTokens: r.cachedTokens,
    totalTokens: r.totalTokens,
    estimatedCostMicroUsd: r.estimatedCostMicroUsd,
    latencyMs: r.latencyMs,
    status: r.status,
    createdAt: new Date(r.createdAt).toISOString(),
  }));
}

function deriveTitle(goal: string, explicitTitle?: string): string {
  if (explicitTitle && explicitTitle.trim()) {
    return explicitTitle.trim().slice(0, 120);
  }
  const clean = goal.replace(/\s+/g, " ").trim();
  return clean.length > 72
    ? `${clean.slice(0, 69)}...`
    : clean || "Mobile Autonomy Task";
}

async function recordEnvironmentTransition(input: {
  taskId: string;
  userId: string;
  executionId: string;
  stepIndex: number;
  fromEnvironment: ExecutionChannel | null;
  toEnvironment: ExecutionChannel;
  reason: string;
  capabilities?: Record<string, unknown>;
}): Promise<void> {
  const idemKey = `env-transition-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`;
  const now = new Date();
  await db.insert(mobileAutonomyJournalStepsTable).values({
    id: crypto.randomUUID(),
    taskId: input.taskId,
    userId: input.userId,
    executionId: input.executionId,
    stepIndex: input.stepIndex,
    idempotencyKey: idemKey,
    stepKind: "environment_transition",
    actionName: `${input.fromEnvironment ?? "INIT"}->${input.toEnvironment}`,
    intentSummary: input.reason,
    payloadHash: computeStepPayloadHash({
      from: input.fromEnvironment,
      to: input.toEnvironment,
      reason: input.reason,
    }),
    isIdempotent: true,
    status: "completed",
    attemptCount: 1,
    verificationStatus: "REAL",
    resultSnapshot: {
      fromEnvironment: input.fromEnvironment,
      toEnvironment: input.toEnvironment,
      ...(input.capabilities ? { capabilities: input.capabilities } : {}),
    },
    startedAt: now,
    completedAt: now,
    createdAt: now,
    updatedAt: now,
  });

  await db
    .update(mobileAutonomyTasksTable)
    .set({
      selectedEnvironment: input.toEnvironment,
      ...(input.capabilities ? { environmentCapabilities: input.capabilities } : {}),
      updatedAt: now,
    })
    .where(eq(mobileAutonomyTasksTable.id, input.taskId));

  await appendTaskEvent({
    taskId: input.taskId,
    userId: input.userId,
    type: "environment_transition",
    channel: input.toEnvironment,
    message: input.reason,
    payload: {
      fromEnvironment: input.fromEnvironment,
      toEnvironment: input.toEnvironment,
    },
  });
}

export async function createMobileAutonomyTask(input: {
  userId: string;
  projectId?: string;
  erenSessionId?: string | null;
  sourceSurface?: "website" | "pwa" | "api";
  title?: string;
  goal: string;
  preferredChannel?: ExecutionChannel;
  capabilityId?: string;
  targetUrl?: string;
  provider?: "instagram_professional" | "google_workspace" | "webhook_official";
  actionPayload?: Record<string, unknown>;
  idempotencyKey?: string;
  deadlineMs?: number;
  maxRuntimeMs?: number;
  tokenBudget?: number;
  maxRetries?: number;
  resourceBudgets?: Partial<MobileAutonomyResourceBudgets>;
  modelCategory?: ModelRoutingCategory;
  steps?: Array<Partial<TaskStepSpec> & { title: string }>;
  browserSessionId?: string | null;
  executionMode?: "capability" | "eren_loop";
  observationMode?: BrowserObservationMode;
  autoExecute?: boolean;
  hasApproval?: boolean;
  cloudBrowserRunner?: CloudBrowserResearchRunner;
  browserManager?: CloudBrowserSessionManager;
  erenRunner?: ErenLoopRunner;
  modelAdapter?: RoutedModelAdapter;
  planner?: ComputerUsePlanner;
  visionRunner?: VisionModelRunner;
  textReasoner?: ComputerUseTextReasoner;
}): Promise<{
  task: MobileAutonomyTaskRecord;
  deduplicated: boolean;
}> {
  const cleanGoal = input.goal.trim();
  if (!cleanGoal) {
    throw new Error("Task goal is required.");
  }

  const cleanIdem = input.idempotencyKey?.trim() || null;
  if (cleanIdem) {
    const [existing] = await db
      .select()
      .from(mobileAutonomyTasksTable)
      .where(
        and(
          eq(mobileAutonomyTasksTable.userId, input.userId),
          eq(mobileAutonomyTasksTable.idempotencyKey, cleanIdem),
        ),
      )
      .limit(1);
    if (existing) {
      return { task: toTaskRecord(existing), deduplicated: true };
    }
  }

  const sourceSurface: "website" | "pwa" | "api" =
    input.sourceSurface === "website" || input.sourceSurface === "pwa"
      ? input.sourceSurface
      : input.erenSessionId
        ? "website"
        : "api";

  const orchestration = await orchestrateExecutionEnvironment({
    userId: input.userId,
    goal: cleanGoal,
    preferredChannel: input.preferredChannel,
    capabilityId: input.capabilityId,
    targetUrl: input.targetUrl,
    provider: input.provider,
    sourceSurface,
  });

  // Preserve explicit test fixtures when caller provides an explicit cloudBrowserRunner
  const selectedChannel: ExecutionChannel =
    input.cloudBrowserRunner && orchestration.selectedEnvironment === "HUMAN_HANDOFF" && input.preferredChannel === "CLOUD_BROWSER"
      ? "CLOUD_BROWSER"
      : (orchestration.selectedEnvironment as ExecutionChannel);
  const selectedCapabilityId =
    input.cloudBrowserRunner && selectedChannel === "CLOUD_BROWSER" && input.capabilityId
      ? input.capabilityId
      : orchestration.capabilityId;

  const envCapabilitiesSnapshot: Record<string, unknown> = {
    environment: orchestration.selectedDeclaration.environment,
    healthStatus: orchestration.selectedDeclaration.healthStatus,
    supportedCapabilities: orchestration.selectedDeclaration.supportedCapabilities,
    unsupportedCapabilities:
      orchestration.selectedDeclaration.unsupportedCapabilities,
    screenshotAvailability:
      orchestration.selectedDeclaration.screenshotAvailability,
    inputActionSupport: orchestration.selectedDeclaration.inputActionSupport,
    fallbackApplied: orchestration.fallbackApplied,
    ...(orchestration.fallbackReason
      ? { fallbackReason: orchestration.fallbackReason }
      : {}),
    modelReadiness: {
      available: orchestration.discovered.modelReadiness.available,
      credentialSource: orchestration.discovered.modelReadiness.credentialSource,
      errorCode: orchestration.discovered.modelReadiness.errorCode,
    },
  };

  const now = new Date();
  const maxRuntimeMs = Math.max(
    10_000,
    Math.min(
      7 * 24 * 60 * 60 * 1000,
      input.maxRuntimeMs ?? input.deadlineMs ?? DEFAULT_DEADLINE_MS,
    ),
  );
  const deadlineMs = Math.max(
    10_000,
    Math.min(7 * 24 * 60 * 60 * 1000, input.deadlineMs ?? maxRuntimeMs),
  );
  const tokenBudget =
    typeof input.tokenBudget === "number"
      ? Math.max(0, Math.min(2_000_000, input.tokenBudget))
      : input.resourceBudgets?.maxTokens ?? DEFAULT_TOKEN_BUDGET;
  const maxRetries = Math.max(
    0,
    Math.min(10, input.maxRetries ?? input.resourceBudgets?.maxRetries ?? 2),
  );
  const resourceBudgets = normalizeResourceBudgets(input.resourceBudgets, {
    maxTokens: tokenBudget,
    maxRetries,
    maxRuntimeMs,
  });
  const resourceUsage = { ...DEFAULT_AUTONOMY_RESOURCE_USAGE };

  const id = crypto.randomUUID();
  const executionId = `exec-${crypto.randomUUID().slice(0, 12)}`;

  const modelSelection = selectModelForTask({
    taskType: "routine_planning",
    preferredCategory: input.modelCategory,
  });

  const initialSteps: TaskStepSpec[] =
    input.steps && input.steps.length > 0
      ? input.steps.map((s, idx) => ({
          id: s.id?.trim() || `step-${idx}`,
          title: s.title,
          capabilityId: s.capabilityId ?? selectedCapabilityId,
          executionChannel: s.executionChannel ?? selectedChannel,
          status: "pending",
          requiresApproval:
            typeof s.requiresApproval === "boolean"
              ? s.requiresApproval
              : orchestration.requiresApproval,
          isIdempotent: s.isIdempotent ?? true,
          ...(s.targetUrl
            ? { targetUrl: s.targetUrl }
            : idx === 0 && input.targetUrl
              ? { targetUrl: input.targetUrl }
              : {}),
          ...(s.instruction ? { instruction: s.instruction } : {}),
        }))
      : [
          {
            id: "step-route",
            title: `Route & execute via ${selectedChannel}`,
            capabilityId: selectedCapabilityId,
            executionChannel: selectedChannel,
            status: "pending",
            requiresApproval: orchestration.requiresApproval,
            isIdempotent: true,
            ...(input.targetUrl ? { targetUrl: input.targetUrl } : {}),
          },
          {
            id: "step-verify",
            title: "Verify postconditions & record evidence",
            capabilityId: selectedCapabilityId,
            executionChannel: selectedChannel,
            status: "pending",
            requiresApproval: false,
            isIdempotent: true,
          },
        ];

  const row = {
    id,
    userId: input.userId,
    projectId: input.projectId?.trim() || "default",
    erenSessionId: input.erenSessionId ?? null,
    idempotencyKey: cleanIdem,
    title: deriveTitle(cleanGoal, input.title),
    goal: cleanGoal,
    status: "CREATED" as MobileAutonomyTaskStatus,
    executionChannel: selectedChannel,
    capabilityId: selectedCapabilityId,
    executionId,
    currentObjective: cleanGoal,
    currentSubtask: initialSteps[0]?.title ?? null,
    modelCategory: modelSelection.selectedCategory,
    activeModelId: modelSelection.selectedSpec.modelId,
    steps: initialSteps as unknown as Array<Record<string, unknown>>,
    currentStepIndex: 0,
    retryCount: 0,
    recoveryCount: 0,
    maxRetries,
    maxRuntimeMs,
    tokenBudget,
    tokensUsed: 0,
    inputTokensUsed: 0,
    outputTokensUsed: 0,
    estimatedCostMicroUsd: 0,
    resourceUsage,
    resourceBudgets,
    browserSessionId: input.browserSessionId ?? null,
    activeTabId: null,
    deadlineAt: new Date(now.getTime() + deadlineMs),
    workerId: input.autoExecute === false ? null : WORKER_INSTANCE_ID,
    leaseToken: null,
    leaseExpiresAt:
      input.autoExecute === false ? null : new Date(now.getTime() + DEFAULT_LEASE_MS),
    lastHeartbeatAt: input.autoExecute === false ? null : now,
    handoffRequest: null,
    pendingApproval: null,
    verificationReport: null,
    resultSummary: null,
    error: null,
    sourceSurface,
    selectedEnvironment: selectedChannel,
    environmentCapabilities: envCapabilitiesSnapshot,
    checkpointId: null,
    approvalState: "none",
    approvalParameterHash: null,
    evidenceReferences: [],
    errorCode: null,
    recoveryState: {
      recoveryCount: 0,
      sourceSurface,
    },
    metadata: {
      routeRationale: orchestration.rationale,
      sourceSurface,
      targetUrl: input.targetUrl ?? null,
      actionPayload: input.actionPayload ?? {},
      executionMode: input.executionMode ?? "capability",
      ...(input.observationMode
        ? { observationMode: input.observationMode }
        : {}),
      ...(input.browserSessionId
        ? { browserSessionId: input.browserSessionId }
        : {}),
    },
    createdAt: now,
    updatedAt: now,
    startedAt: null,
    pausedAt: null,
    completedAt: null,
  };

  await db.insert(mobileAutonomyTasksTable).values(row);

  let task = toTaskRecord(row as typeof mobileAutonomyTasksTable.$inferSelect);
  await appendTaskEvent({
    taskId: task.id,
    userId: task.userId,
    type: "task_created",
    channel: task.executionChannel,
    status: "CREATED",
    message: `Created durable task '${task.title}' from ${sourceSurface} (${task.executionChannel}: ${task.capabilityId}).`,
    payload: {
      rationale: orchestration.rationale,
      sourceSurface,
      executionId,
      modelCategory: modelSelection.selectedCategory,
      activeModelId: modelSelection.selectedSpec.modelId,
      fallbackApplied: orchestration.fallbackApplied,
    },
  });
  await recordEnvironmentTransition({
    taskId: task.id,
    userId: task.userId,
    executionId,
    stepIndex: 0,
    fromEnvironment: null,
    toEnvironment: task.executionChannel,
    reason: orchestration.rationale,
    capabilities: envCapabilitiesSnapshot,
  });
  await saveTaskCheckpoint(task, "CREATED");

  await recordGovernanceAudit({
    userId: input.userId,
    action: "mobile_autonomy:task_created",
    resourceType: "mobile_autonomy_task",
    resourceId: task.id,
    status: "completed",
    metadata: {
      sourceSurface,
      executionChannel: task.executionChannel,
      capabilityId: task.capabilityId,
      modelCategory: modelSelection.selectedCategory,
    },
  });

  if (input.autoExecute !== false) {
    task = await withTaskLock(task.id, () =>
      advanceMobileAutonomyTaskUnlocked({
        userId: input.userId,
        taskId: task.id,
        hasApproval: Boolean(input.hasApproval),
        cloudBrowserRunner: input.cloudBrowserRunner,
        browserManager: input.browserManager,
        observationMode: input.observationMode,
        erenRunner: input.erenRunner,
        modelAdapter: input.modelAdapter,
        planner: input.planner,
        visionRunner: input.visionRunner,
        textReasoner: input.textReasoner,
      }),
    );
  }

  return { task, deduplicated: false };
}

async function runDefaultErenLoopForTask(input: {
  userId: string;
  projectId: string;
  taskId: string;
  goal: string;
  executionId: string;
  modelId: string;
  modelCategory: ModelRoutingCategory;
  browserSessionId?: string | null;
  abortSignal?: AbortSignal;
  onModelUsage?: (usage: {
    modelId: string;
    category: ModelRoutingCategory;
    inputTokens: number;
    outputTokens: number;
    cachedTokens?: number;
    totalTokens: number;
    requiresVision?: boolean;
  }) => Promise<void> | void;
  onToolDurationMs?: (durationMs: number) => Promise<void> | void;
}): Promise<Awaited<ReturnType<ErenLoopRunner>>> {
  const erenMod = await import("../eren/eren-service");
  const session = erenMod.createInitialErenSessionState({
    id: crypto.randomUUID(),
    ownerId: input.userId,
    workspaceOwnerId: input.userId,
    workspaceId: `ws:${input.projectId}`,
    projectId: input.projectId,
    task: input.goal,
    model: input.modelId,
  });
  session.activeAutonomyTaskId = input.taskId;
  if (input.browserSessionId) {
    session.activeBrowserSessionId = input.browserSessionId;
  }

  const finished = await erenMod.runErenLoop({
    session,
    signal: input.abortSignal,
    config: {
      maxTurns: 16,
      maxRuntimeMs: 10 * 60 * 1000,
      autonomyTaskId: input.taskId,
      enableModelRouting: true,
    },
  });

  if (finished.usage && input.onModelUsage) {
    await input.onModelUsage({
      modelId: finished.effectiveModel || finished.model,
      category: input.modelCategory,
      inputTokens: finished.usage.inputTokens,
      outputTokens: finished.usage.outputTokens,
      cachedTokens: finished.usage.cachedTokens,
      totalTokens: finished.usage.totalTokens,
    });
  }

  return {
    ok: finished.status === "completed",
    summary:
      finished.summary ||
      finished.error ||
      `Eren loop finished with status '${finished.status}'.`,
    verificationStatus:
      finished.latestVerificationStatus ??
      (finished.status === "completed" ? "REAL" : "NOT_VERIFIED"),
    browserSessionId: finished.activeBrowserSessionId ?? input.browserSessionId ?? null,
    activeTabId: finished.activeTabId ?? null,
    usage: {
      inputTokens: finished.usage.inputTokens,
      outputTokens: finished.usage.outputTokens,
      cachedTokens: finished.usage.cachedTokens,
      totalTokens: finished.usage.totalTokens,
      modelCalls: finished.usage.turns,
    },
    ...(finished.status === "waiting_for_user" && finished.pendingQuestion
      ? {
          requiresUserAction: true,
          handoffPayload: {
            id: `hnd-${Date.now()}`,
            instruction: finished.pendingQuestion.question,
            actionLabel: "Respond & resume",
            safeUriType: "none",
            expectedPostcondition: "User answers question so Eren can resume.",
            requiresScreenshotEvidence: false,
            requiresScreenshot: false,
            reason: "Eren requested user input.",
            requestedAt: finished.pendingQuestion.requestedAt,
          },
        }
      : {}),
    ...(finished.error ? { error: finished.error } : {}),
  };
}

export async function advanceMobileAutonomyTask(input: {
  userId: string;
  taskId: string;
  hasApproval?: boolean;
  approvedActionId?: string;
  approvedParamsHash?: string;
  userHandoffNote?: string;
  pendingUserSelection?: string;
  cloudBrowserRunner?: CloudBrowserResearchRunner;
  browserManager?: CloudBrowserSessionManager;
  observationMode?: BrowserObservationMode;
  erenRunner?: ErenLoopRunner;
  modelAdapter?: RoutedModelAdapter;
  planner?: ComputerUsePlanner;
  visionRunner?: VisionModelRunner;
  textReasoner?: ComputerUseTextReasoner;
  workerId?: string;
  leaseToken?: string;
  abortSignal?: AbortSignal;
  enableRetryBackoff?: boolean;
}): Promise<MobileAutonomyTaskRecord> {
  return withTaskLock(input.taskId, () =>
    advanceMobileAutonomyTaskUnlocked(input),
  );
}

async function advanceMobileAutonomyTaskUnlocked(input: {
  userId: string;
  taskId: string;
  hasApproval?: boolean;
  approvedActionId?: string;
  approvedParamsHash?: string;
  userHandoffNote?: string;
  pendingUserSelection?: string;
  cloudBrowserRunner?: CloudBrowserResearchRunner;
  browserManager?: CloudBrowserSessionManager;
  observationMode?: BrowserObservationMode;
  erenRunner?: ErenLoopRunner;
  modelAdapter?: RoutedModelAdapter;
  planner?: ComputerUsePlanner;
  visionRunner?: VisionModelRunner;
  textReasoner?: ComputerUseTextReasoner;
  workerId?: string;
  leaseToken?: string;
  abortSignal?: AbortSignal;
  enableRetryBackoff?: boolean;
}): Promise<MobileAutonomyTaskRecord> {
  const row = await getOwnedTaskRow(input.userId, input.taskId);
  if (!row) {
    throw new Error("Mobile autonomy task not found.");
  }

  let task = toTaskRecord(row);
  if (TERMINAL_STATUSES.has(task.status)) {
    return task;
  }
  if (
    task.status === "PAUSED" ||
    (task.status === "WAITING_FOR_USER" && !input.userHandoffNote) ||
    (task.status === "WAITING_FOR_APPROVAL" && !input.hasApproval)
  ) {
    return task;
  }

  const linkedWorkflowId =
    typeof task.metadata?.workflowId === "string"
      ? task.metadata.workflowId
      : null;
  if (linkedWorkflowId) {
    await advanceWorkflowExecution({
      userId: input.userId,
      workflowId: linkedWorkflowId,
      browserManager: input.browserManager,
    });
    const refreshedRow = await getOwnedTaskRow(input.userId, task.id);
    return refreshedRow ? toTaskRecord(refreshedRow) : task;
  }

  const activeWorkerId = input.workerId || WORKER_INSTANCE_ID;
  const activeExecutionId =
    task.executionId || `exec-${crypto.randomUUID().slice(0, 12)}`;
  let liveUsage = normalizeResourceUsage(task.resourceUsage);
  const budgets = normalizeResourceBudgets(task.resourceBudgets, {
    maxTokens: task.tokenBudget,
    maxRetries: task.maxRetries,
    maxRuntimeMs: task.maxRuntimeMs,
  });

  // Cooperative abort check
  if (input.abortSignal?.aborted) {
    const pausedAt = new Date();
    await db
      .update(mobileAutonomyTasksTable)
      .set({
        status: "CHECKPOINTED",
        workerId: null,
        leaseToken: null,
        leaseExpiresAt: null,
        updatedAt: pausedAt,
      })
      .where(eq(mobileAutonomyTasksTable.id, task.id));
    const cpTask = toTaskRecord((await getOwnedTaskRow(input.userId, task.id))!);
    await appendTaskEvent({
      taskId: task.id,
      userId: task.userId,
      type: "worker_graceful_checkpoint",
      channel: task.executionChannel,
      status: "CHECKPOINTED",
      message: "Worker shutting down gracefully; task checkpointed.",
    });
    await saveTaskCheckpoint(cpTask, "GRACEFUL_SHUTDOWN_CHECKPOINT");
    return cpTask;
  }

  // Deadline enforcement
  if (Date.now() > Date.parse(task.deadlineAt)) {
    const expiredAt = new Date();
    await db
      .update(mobileAutonomyTasksTable)
      .set({
        status: "FAILED",
        error: "Task exceeded execution deadline before completion.",
        completedAt: expiredAt,
        updatedAt: expiredAt,
        workerId: null,
        leaseToken: null,
        leaseExpiresAt: null,
      })
      .where(eq(mobileAutonomyTasksTable.id, task.id));

    await appendTaskEvent({
      taskId: task.id,
      userId: task.userId,
      type: "deadline_exceeded",
      channel: task.executionChannel,
      status: "FAILED",
      message: "Task failed: execution deadline exceeded.",
    });

    const refreshed = await getOwnedTaskRow(input.userId, task.id);
    return toTaskRecord(refreshed!);
  }

  // Token & resource budget enforcement (preserves zero-token-budget behavior)
  const startedAtMs = task.startedAt ? Date.parse(task.startedAt) : Date.now();
  if (task.tokensUsed >= task.tokenBudget) {
    const stoppedAt = new Date();
    await db
      .update(mobileAutonomyTasksTable)
      .set({
        status: "FAILED",
        error: `Token budget exhausted (${task.tokensUsed}/${task.tokenBudget}).`,
        completedAt: stoppedAt,
        updatedAt: stoppedAt,
        workerId: null,
        leaseToken: null,
        leaseExpiresAt: null,
      })
      .where(eq(mobileAutonomyTasksTable.id, task.id));

    await appendTaskEvent({
      taskId: task.id,
      userId: task.userId,
      type: "budget_exceeded",
      channel: task.executionChannel,
      status: "FAILED",
      message: `Task stopped cleanly: token budget (${task.tokenBudget}) exhausted.`,
    });

    const refreshed = await getOwnedTaskRow(input.userId, task.id);
    return toTaskRecord(refreshed!);
  }

  const budgetPreCheck = checkBudgetDelta({
    usage: liveUsage,
    budgets,
    startedAtMs,
  });
  if (!budgetPreCheck.ok) {
    const stoppedAt = new Date();
    await db
      .update(mobileAutonomyTasksTable)
      .set({
        status: "FAILED",
        error: budgetPreCheck.error.message,
        completedAt: stoppedAt,
        updatedAt: stoppedAt,
        workerId: null,
        leaseToken: null,
        leaseExpiresAt: null,
      })
      .where(eq(mobileAutonomyTasksTable.id, task.id));

    await appendTaskEvent({
      taskId: task.id,
      userId: task.userId,
      type: "budget_exceeded",
      channel: task.executionChannel,
      status: "FAILED",
      message: budgetPreCheck.error.message,
    });
    const refreshed = await getOwnedTaskRow(input.userId, task.id);
    return toTaskRecord(refreshed!);
  }

  // Intelligent Model Routing for planning / retry escalation
  const shouldEscalate =
    task.retryCount >= 1 || Boolean(task.metadata.escalateNextAttempt);
  const routingDecision = selectModelForTask({
    taskType: shouldEscalate ? "complex_recovery" : "routine_planning",
    preferredCategory: !shouldEscalate ? task.modelCategory ?? undefined : undefined,
    currentCategory: task.modelCategory ?? "flash_lite",
    currentModelId: task.activeModelId ?? undefined,
    ...(shouldEscalate
      ? {
          forceEscalateReason: `Bounded escalation on attempt ${task.retryCount + 1}`,
        }
      : {}),
  });

  await recordModelRoutingDecision({
    taskId: task.id,
    userId: task.userId,
    executionId: activeExecutionId,
    stepIndex: task.currentStepIndex,
    taskType: shouldEscalate ? "complex_recovery" : "routine_planning",
    decision: routingDecision,
    status: routingDecision.escalatedFromModel ? "escalated" : "selected",
  });

  // Transition CREATED / CHECKPOINTED / RECOVERY_PENDING -> PLANNING -> RUNNING
  const now = new Date();
  await db
    .update(mobileAutonomyTasksTable)
    .set({
      status: "PLANNING",
      executionId: activeExecutionId,
      modelCategory: routingDecision.selectedCategory,
      activeModelId: routingDecision.selectedSpec.modelId,
      startedAt: row.startedAt ?? now,
      workerId: activeWorkerId,
      ...(input.leaseToken ? { leaseToken: input.leaseToken } : {}),
      leaseExpiresAt: new Date(Date.now() + DEFAULT_LEASE_MS),
      lastHeartbeatAt: now,
      updatedAt: now,
    })
    .where(eq(mobileAutonomyTasksTable.id, task.id));

  await appendTaskEvent({
    taskId: task.id,
    userId: task.userId,
    type: "planning",
    channel: task.executionChannel,
    status: "PLANNING",
    message: `Planning capability execution for ${task.capabilityId} using ${routingDecision.selectedCategory} (${routingDecision.selectedSpec.modelId}).`,
    payload: {
      modelCategory: routingDecision.selectedCategory,
      modelId: routingDecision.selectedSpec.modelId,
      escalatedFrom: routingDecision.escalatedFromModel ?? null,
    },
  });

  await db
    .update(mobileAutonomyTasksTable)
    .set({
      status: "RUNNING",
      lastHeartbeatAt: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(mobileAutonomyTasksTable.id, task.id));

  const targetUrl =
    typeof task.metadata.targetUrl === "string"
      ? task.metadata.targetUrl
      : undefined;
  const actionPayload =
    task.metadata.actionPayload && typeof task.metadata.actionPayload === "object"
      ? (task.metadata.actionPayload as Record<string, unknown>)
      : {};
  const executionMode =
    task.metadata.executionMode === "eren_loop" || Boolean(input.erenRunner)
      ? "eren_loop"
      : "capability";
  const observationMode =
    input.observationMode ??
    (typeof task.metadata.observationMode === "string"
      ? (task.metadata.observationMode as BrowserObservationMode)
      : undefined);

  let steps: TaskStepSpec[] = [...task.steps];
  let currentStepIndex = Math.max(
    0,
    Math.min(task.currentStepIndex, Math.max(0, steps.length - 1)),
  );
  let browserSessionId = task.browserSessionId;
  let activeTabId = task.activeTabId;
  let lastOutcome: ExecutionStepOutcome | null = null;
  let stepTokensIn = 0;
  let stepTokensOut = 0;
  let stepCachedTokens = 0;
  let stepModelCalls = 0;
  let stepVisionRequests = 0;
  let stepCostMicroUsd = 0;
  let nextMetadata = { ...task.metadata };
  const hasApproval = Boolean(
    input.hasApproval || task.pendingApproval?.decision === "approved",
  );

  try {
    for (let idx = currentStepIndex; idx < steps.length; idx += 1) {
      if (input.abortSignal?.aborted) {
        const pausedAt = new Date();
        await db
          .update(mobileAutonomyTasksTable)
          .set({
            status: "CHECKPOINTED",
            steps: steps as unknown as Array<Record<string, unknown>>,
            currentStepIndex: idx,
            currentSubtask: steps[idx]?.title ?? null,
            browserSessionId,
            activeTabId,
            resourceUsage: liveUsage,
            tokensUsed: liveUsage.tokensUsed,
            inputTokensUsed: liveUsage.inputTokensUsed,
            outputTokensUsed: liveUsage.outputTokensUsed,
            estimatedCostMicroUsd: liveUsage.estimatedCostMicroUsd,
            metadata: nextMetadata,
            workerId: null,
            leaseToken: null,
            leaseExpiresAt: null,
            updatedAt: pausedAt,
          })
          .where(eq(mobileAutonomyTasksTable.id, task.id));
        const cp = toTaskRecord((await getOwnedTaskRow(input.userId, task.id))!);
        await saveTaskCheckpoint(cp, `ABORT_CHECKPOINT_STEP_${idx}`);
        return cp;
      }

      const step = steps[idx]!;
      currentStepIndex = idx;

      // Update heartbeat & current subtask
      await db
        .update(mobileAutonomyTasksTable)
        .set({
          currentStepIndex: idx,
          currentSubtask: step.title,
          lastHeartbeatAt: new Date(),
          leaseExpiresAt: new Date(Date.now() + DEFAULT_LEASE_MS),
          updatedAt: new Date(),
        })
        .where(eq(mobileAutonomyTasksTable.id, task.id));

      const stepIdemKey = step.id || `step-${idx}`;
      const priorStepsComplete =
        idx > 0 &&
        steps
          .slice(0, idx)
          .every((s) => s.status === "completed" || s.status === "skipped");
      const isVerifyOnlyStep =
        step.id === "step-verify" &&
        idx > 0 &&
        (lastOutcome !== null || priorStepsComplete);

      if (isVerifyOnlyStep) {
        // Postcondition verification step is executed in VERIFYING phase below
        break;
      }

      const journalBegin = await beginJournalStep({
        taskId: task.id,
        userId: task.userId,
        executionId: activeExecutionId,
        stepIndex: idx,
        idempotencyKey: stepIdemKey,
        stepKind: executionMode,
        actionName: step.capabilityId || task.capabilityId || "execute",
        intentSummary: step.title,
        payload: {
          capabilityId: step.capabilityId,
          targetUrl: step.targetUrl ?? targetUrl ?? null,
          actionPayload,
        },
        isIdempotent: step.isIdempotent !== false,
        modelCategory: routingDecision.selectedCategory,
        modelUsed: routingDecision.selectedSpec.modelId,
      });

      if (journalBegin.decision === "already_completed") {
        steps[idx] = {
          ...step,
          status: "completed",
        };
        await appendTaskEvent({
          taskId: task.id,
          userId: task.userId,
          type: "journal_step_skipped",
          channel: task.executionChannel,
          message: `Skipped already-completed idempotent step '${step.title}' (${stepIdemKey}).`,
        });
        continue;
      }

      if (journalBegin.decision === "uncertain_in_flight") {
        // Never blindly replay a non-idempotent side effect whose crash outcome is uncertain!
        const uncertainHandoff: HandoffRequestPayload = {
          id: `hnd-uncertain-${Date.now()}`,
          instruction: `Step '${step.title}' was interrupted mid-execution and is marked non-idempotent. Confirm whether it already took effect before retrying.`,
          actionLabel: "Verify side effect & resume",
          ...(step.targetUrl || targetUrl
            ? { targetUrl: step.targetUrl || targetUrl }
            : {}),
          safeUriType: step.targetUrl || targetUrl ? "https" : "none",
          expectedPostcondition:
            "User confirms whether the non-idempotent action succeeded or needs safe replay.",
          requiresScreenshotEvidence: false,
          requiresScreenshot: false,
          reason:
            "Non-idempotent action crashed while in_flight; automatic blind replay is blocked by idempotency policy.",
          requestedAt: new Date().toISOString(),
        };
        steps[idx] = { ...step, status: "waiting_user" };
        await db
          .update(mobileAutonomyTasksTable)
          .set({
            status: "WAITING_FOR_USER",
            steps: steps as unknown as Array<Record<string, unknown>>,
            handoffRequest: uncertainHandoff as unknown as Record<string, unknown>,
            workerId: null,
            leaseToken: null,
            leaseExpiresAt: null,
            updatedAt: new Date(),
          })
          .where(eq(mobileAutonomyTasksTable.id, task.id));

        const halted = toTaskRecord(
          (await getOwnedTaskRow(input.userId, task.id))!,
        );
        await appendTaskEvent({
          taskId: task.id,
          userId: task.userId,
          type: "uncertain_mutation_handoff",
          channel: task.executionChannel,
          status: "WAITING_FOR_USER",
          message: uncertainHandoff.instruction,
        });
        await saveTaskCheckpoint(halted, "UNCERTAIN_IN_FLIGHT_HANDOFF");
        return halted;
      }

      // Assert budgets before running step
      assertWithinBudget({
        usage: liveUsage,
        budgets,
        startedAtMs,
      });

      const stepStartMs = Date.now();
      let outcome: ExecutionStepOutcome;

      if (executionMode === "eren_loop") {
        const runner = input.erenRunner ?? runDefaultErenLoopForTask;
        const tokensBeforeRunner = liveUsage.tokensUsed;
        const erenRes = await runner({
          userId: input.userId,
          projectId: task.projectId,
          taskId: task.id,
          goal: step.instruction || task.goal,
          executionId: activeExecutionId,
          modelId: routingDecision.selectedSpec.modelId,
          modelCategory: routingDecision.selectedCategory,
          browserSessionId,
          abortSignal: input.abortSignal,
          onModelUsage: async (u) => {
            const cost = estimateUsageCostMicroUsd({
              spec: routingDecision.selectedSpec,
              inputTokens: u.inputTokens,
              outputTokens: u.outputTokens,
            });
            liveUsage = applyUsageDelta(liveUsage, {
              inputTokens: u.inputTokens,
              outputTokens: u.outputTokens,
              cachedTokens: u.cachedTokens ?? 0,
              tokens: u.totalTokens,
              modelCalls: 1,
              visionRequests: u.requiresVision ? 1 : 0,
              estimatedCostMicroUsd: cost,
            });
            assertWithinBudget({ usage: liveUsage, budgets, startedAtMs });
          },
          onToolDurationMs: async (durationMs) => {
            liveUsage = applyUsageDelta(liveUsage, {
              toolDurationMs: durationMs,
            });
            assertWithinBudget({ usage: liveUsage, budgets, startedAtMs });
          },
        });

        if (erenRes.usage) {
          const inTok = erenRes.usage.inputTokens;
          const outTok = erenRes.usage.outputTokens;
          const totalTok = erenRes.usage.totalTokens || inTok + outTok;
          const cost = estimateUsageCostMicroUsd({
            spec: routingDecision.selectedSpec,
            inputTokens: inTok,
            outputTokens: outTok,
          });
          // Avoid double counting if onModelUsage already incremented liveUsage during this step
          if (liveUsage.tokensUsed === tokensBeforeRunner) {
            stepTokensIn += inTok;
            stepTokensOut += outTok;
            stepCachedTokens += erenRes.usage.cachedTokens ?? 0;
            stepModelCalls += erenRes.usage.modelCalls ?? 1;
            stepVisionRequests += erenRes.usage.visionRequests ?? 0;
            stepCostMicroUsd += cost;
            liveUsage = applyUsageDelta(liveUsage, {
              inputTokens: inTok,
              outputTokens: outTok,
              cachedTokens: erenRes.usage.cachedTokens ?? 0,
              tokens: totalTok,
              modelCalls: erenRes.usage.modelCalls ?? 1,
              visionRequests: erenRes.usage.visionRequests ?? 0,
              estimatedCostMicroUsd: cost,
            });
          }
        }
        browserSessionId = erenRes.browserSessionId ?? browserSessionId;
        activeTabId = erenRes.activeTabId ?? activeTabId;

        outcome = {
          invoked: true,
          executed: erenRes.ok,
          channel: task.executionChannel,
          capabilityId: step.capabilityId || task.capabilityId || "eren_loop",
          verifiedOutcome: erenRes.verificationStatus,
          verificationNotes: erenRes.summary,
          requiresApproval: erenRes.requiresApproval,
          approvalPayload: erenRes.approvalPayload,
          requiresUserAction: erenRes.requiresUserAction,
          handoffPayload: erenRes.handoffPayload,
          error: erenRes.error,
          data: {
            browserSessionId,
            activeTabId,
            summary: erenRes.summary,
          },
        };
      } else {
        // Optional routed model turn for test/custom planning adapter
        if (input.modelAdapter) {
          const routedCall = await executeRoutedModelTurn({
            taskId: task.id,
            userId: task.userId,
            executionId: activeExecutionId,
            stepIndex: idx,
            taskType: shouldEscalate ? "complex_recovery" : "routine_planning",
            preferredCategory: routingDecision.selectedCategory,
            adapter: input.modelAdapter,
            turnRequest: {
              systemInstruction:
                "Select and validate the next autonomy execution step.",
              tools: [],
              contents: [
                {
                  role: "user",
                  parts: [{ text: `${task.goal}\nStep: ${step.title}` }],
                },
              ],
              deadlineAt: Date.parse(task.deadlineAt),
              ownerId: task.userId,
            },
          });
          const inTok = routedCall.response.usage?.inputTokens ?? 160;
          const outTok = routedCall.response.usage?.outputTokens ?? 80;
          stepTokensIn += inTok;
          stepTokensOut += outTok;
          stepModelCalls += 1;
          stepCostMicroUsd += routedCall.estimatedCostMicroUsd;
        } else {
          // Deterministic planning/routing accounting
          const inTok = 160;
          const outTok = 80;
          stepTokensIn += inTok;
          stepTokensOut += outTok;
          stepModelCalls += 1;
          stepCostMicroUsd += estimateUsageCostMicroUsd({
            spec: routingDecision.selectedSpec,
            inputTokens: inTok,
            outputTokens: outTok,
          });
        }

        const stepPayload: Record<string, unknown> = {
          ...actionPayload,
          autonomyTaskId: task.id,
          projectId: task.projectId,
          executionId: activeExecutionId,
          ...(browserSessionId ? { browserSessionId } : {}),
        };
        const resolvedHandoffNote =
          input.userHandoffNote ??
          (typeof nextMetadata.pendingUserHandoffNote === "string"
            ? nextMetadata.pendingUserHandoffNote
            : undefined);
        const resolvedUserSelection =
          input.pendingUserSelection ??
          (typeof nextMetadata.pendingUserSelection === "string"
            ? nextMetadata.pendingUserSelection
            : undefined);
        const approvedActionId =
          input.approvedActionId ??
          (task.pendingApproval?.decision === "approved"
            ? task.pendingApproval.approvalId
            : undefined);
        const approvedParamsHash =
          input.approvedParamsHash ??
          (task.pendingApproval?.decision === "approved"
            ? task.pendingApproval.paramsHash
            : undefined);

        // Clear one-time handoff note once consumed by this execution
        if (nextMetadata.pendingUserHandoffNote || nextMetadata.pendingUserSelection) {
          const cleaned = { ...nextMetadata };
          delete cleaned.pendingUserHandoffNote;
          delete cleaned.pendingUserSelection;
          nextMetadata = cleaned;
        }

        outcome = await executeRoutedCapability({
          userId: input.userId,
          capabilityId:
            step.capabilityId ||
            task.capabilityId ||
            "human_handoff.request_action",
          goal: step.instruction || task.goal,
          targetUrl: step.targetUrl ?? targetUrl,
          actionPayload: stepPayload,
          hasApproval,
          approvedActionId,
          approvedParamsHash,
          userHandoffNote: resolvedHandoffNote,
          pendingUserSelection: resolvedUserSelection,
          cloudBrowserRunner: input.cloudBrowserRunner,
          browserManager: input.browserManager,
          observationMode,
          planner: input.planner,
          visionRunner: input.visionRunner,
          textReasoner: input.textReasoner,
          onScreenshotBudgetCheck: (estimatedBytes) => {
            const chk = checkBudgetDelta({
              usage: liveUsage,
              budgets,
              startedAtMs,
              delta: { screenshots: 1, screenshotBytes: estimatedBytes },
            });
            if (!chk.ok) {
              throw chk.error;
            }
            return true;
          },
          onScreenshotCaptured: (art) => {
            liveUsage = applyUsageDelta(liveUsage, {
              screenshots: 1,
              screenshotBytes: art.byteLength,
            });
          },
          onBrowserActionExecuted: (res) => {
            liveUsage = applyUsageDelta(liveUsage, {
              browserActions: 1,
              toolDurationMs: res.durationMs ?? 0,
            });
            assertWithinBudget({ usage: liveUsage, budgets, startedAtMs });
          },
          onComputerUseStep: (cuStep) => {
            if (cuStep.totalTokens > 0) {
              liveUsage = applyUsageDelta(liveUsage, {
                inputTokens: cuStep.inputTokens,
                outputTokens: cuStep.outputTokens,
                tokens: cuStep.totalTokens,
                modelCalls: 1,
                visionRequests: cuStep.modelCategory === "vision" ? 1 : 0,
                estimatedCostMicroUsd: cuStep.estimatedCostMicroUsd,
              });
            }
          },
          onComputerUseCheckpoint: async (cp) => {
            nextMetadata = {
              ...nextMetadata,
              browserSessionId: cp.browserSessionId,
              computerUseCompactedState: cp.compactedState,
            };
            await db
              .update(mobileAutonomyTasksTable)
              .set({
                browserSessionId: cp.browserSessionId,
                resourceUsage: liveUsage,
                inputTokensUsed: liveUsage.inputTokensUsed,
                outputTokensUsed: liveUsage.outputTokensUsed,
                tokensUsed: liveUsage.tokensUsed,
                estimatedCostMicroUsd: liveUsage.estimatedCostMicroUsd,
                metadata: nextMetadata,
                lastHeartbeatAt: new Date(),
                updatedAt: new Date(),
              })
              .where(eq(mobileAutonomyTasksTable.id, task.id));
          },
        });
      }

      const stepToolDurationMs = Math.max(0, Date.now() - stepStartMs);
      liveUsage = applyUsageDelta(liveUsage, {
        inputTokens: stepTokensIn,
        outputTokens: stepTokensOut,
        cachedTokens: stepCachedTokens,
        tokens: stepTokensIn + stepTokensOut,
        modelCalls: stepModelCalls,
        visionRequests: stepVisionRequests,
        toolDurationMs: executionMode === "capability" ? stepToolDurationMs : 0,
        estimatedCostMicroUsd: stepCostMicroUsd,
      });
      // Reset per-step counters after applying
      stepTokensIn = 0;
      stepTokensOut = 0;
      stepCachedTokens = 0;
      stepModelCalls = 0;
      stepVisionRequests = 0;
      stepCostMicroUsd = 0;

      if (typeof outcome.data?.browserSessionId === "string") {
        browserSessionId = outcome.data.browserSessionId;
      }
      if (typeof outcome.data?.activeTabId === "string") {
        activeTabId = outcome.data.activeTabId;
      }

      nextMetadata = {
        ...nextMetadata,
        ...(browserSessionId ? { browserSessionId } : {}),
        ...(activeTabId ? { activeTabId } : {}),
        ...(outcome.data ? { executionData: outcome.data } : {}),
      };

      lastOutcome = outcome;

      if (outcome.requiresApproval && outcome.approvalPayload) {
        steps[idx] = { ...step, status: "waiting_approval" };
        await pauseJournalStep({
          taskId: task.id,
          idempotencyKey: stepIdemKey,
          status: "waiting_approval",
        });
        const evidenceList = [
          ...(task.evidenceReferences ?? []),
          ...(typeof outcome.data?.screenshotId === "string"
            ? [
                buildEvidenceEntry({
                  type: "observation",
                  screenshotId: outcome.data.screenshotId,
                  url:
                    typeof outcome.data?.url === "string"
                      ? outcome.data.url
                      : null,
                  title:
                    typeof outcome.data?.title === "string"
                      ? outcome.data.title
                      : null,
                }),
              ]
            : []),
        ];
        await db
          .update(mobileAutonomyTasksTable)
          .set({
            status: "WAITING_FOR_APPROVAL",
            steps: steps as unknown as Array<Record<string, unknown>>,
            currentStepIndex: idx,
            pendingApproval: outcome.approvalPayload as unknown as Record<
              string,
              unknown
            >,
            approvalState: "pending",
            approvalParameterHash: outcome.approvalPayload.paramsHash ?? null,
            evidenceReferences: evidenceList,
            browserSessionId,
            activeTabId,
            metadata: nextMetadata,
            resourceUsage: liveUsage,
            inputTokensUsed: liveUsage.inputTokensUsed,
            outputTokensUsed: liveUsage.outputTokensUsed,
            tokensUsed: liveUsage.tokensUsed,
            estimatedCostMicroUsd: liveUsage.estimatedCostMicroUsd,
            workerId: null,
            leaseToken: null,
            leaseExpiresAt: null,
            updatedAt: new Date(),
          })
          .where(eq(mobileAutonomyTasksTable.id, task.id));

        const updated = toTaskRecord(
          (await getOwnedTaskRow(input.userId, task.id))!,
        );
        await appendTaskEvent({
          taskId: task.id,
          userId: task.userId,
          type: "approval_requested",
          channel: outcome.channel,
          status: "WAITING_FOR_APPROVAL",
          message: outcome.approvalPayload.summary,
          payload: {
            capabilityId: outcome.capabilityId,
            riskLevel: outcome.approvalPayload.riskLevel,
            paramsHash: outcome.approvalPayload.paramsHash ?? null,
            ...(browserSessionId ? { browserSessionId } : {}),
          },
        });
        await saveTaskCheckpoint(updated, "WAITING_FOR_APPROVAL");
        return updated;
      }

      if (outcome.requiresUserAction && outcome.handoffPayload) {
        steps[idx] = { ...step, status: "waiting_user" };
        await pauseJournalStep({
          taskId: task.id,
          idempotencyKey: stepIdemKey,
          status: "waiting_user",
        });
        const evidenceList = [
          ...(task.evidenceReferences ?? []),
          ...(typeof outcome.data?.screenshotId === "string"
            ? [
                buildEvidenceEntry({
                  type: "observation",
                  screenshotId: outcome.data.screenshotId,
                  url:
                    typeof outcome.data?.url === "string"
                      ? outcome.data.url
                      : null,
                  title:
                    typeof outcome.data?.title === "string"
                      ? outcome.data.title
                      : null,
                }),
              ]
            : []),
        ];
        await db
          .update(mobileAutonomyTasksTable)
          .set({
            status: "WAITING_FOR_USER",
            steps: steps as unknown as Array<Record<string, unknown>>,
            currentStepIndex: idx,
            handoffRequest: outcome.handoffPayload as unknown as Record<
              string,
              unknown
            >,
            selectedEnvironment: "HUMAN_HANDOFF",
            evidenceReferences: evidenceList,
            errorCode: "HUMAN_HANDOFF_REQUIRED",
            recoveryState: {
              ...(task.recoveryState ?? {}),
              recoverable: true,
              handoffFromEnvironment: outcome.channel,
              handoffReason: outcome.handoffPayload.reason ?? "human_handoff",
            },
            browserSessionId,
            activeTabId,
            metadata: nextMetadata,
            resourceUsage: liveUsage,
            inputTokensUsed: liveUsage.inputTokensUsed,
            outputTokensUsed: liveUsage.outputTokensUsed,
            tokensUsed: liveUsage.tokensUsed,
            estimatedCostMicroUsd: liveUsage.estimatedCostMicroUsd,
            workerId: null,
            leaseToken: null,
            leaseExpiresAt: null,
            updatedAt: new Date(),
          })
          .where(eq(mobileAutonomyTasksTable.id, task.id));

        if (outcome.channel !== "HUMAN_HANDOFF") {
          await recordEnvironmentTransition({
            taskId: task.id,
            userId: task.userId,
            executionId: activeExecutionId,
            stepIndex: idx,
            fromEnvironment: outcome.channel,
            toEnvironment: "HUMAN_HANDOFF",
            reason: outcome.handoffPayload.instruction,
          });
        }

        const updated = toTaskRecord(
          (await getOwnedTaskRow(input.userId, task.id))!,
        );
        await appendTaskEvent({
          taskId: task.id,
          userId: task.userId,
          type: "human_handoff_requested",
          channel: outcome.channel,
          status: "WAITING_FOR_USER",
          message: outcome.handoffPayload.instruction,
          payload: {
            targetUrl: outcome.handoffPayload.targetUrl ?? null,
            intentUri: outcome.handoffPayload.intentUri ?? null,
            ...(browserSessionId ? { browserSessionId } : {}),
          },
        });
        await saveTaskCheckpoint(updated, "WAITING_FOR_USER");
        return updated;
      }

      if (!outcome.executed) {
        await failJournalStep({
          taskId: task.id,
          idempotencyKey: stepIdemKey,
          error: outcome.error || outcome.verificationNotes,
          verificationStatus: outcome.verifiedOutcome,
        });
        break;
      }

      await completeJournalStep({
        taskId: task.id,
        idempotencyKey: stepIdemKey,
        verificationStatus: outcome.verifiedOutcome,
        resultSnapshot: outcome.data ?? { notes: outcome.verificationNotes },
        modelCategory: routingDecision.selectedCategory,
        modelUsed: routingDecision.selectedSpec.modelId,
      });

      steps[idx] = {
        ...step,
        status: "completed",
        verificationNote: outcome.verificationNotes,
        verificationStatus: outcome.verifiedOutcome,
        modelCategory: routingDecision.selectedCategory,
        modelUsed: routingDecision.selectedSpec.modelId,
      };

      const compacted = compactTaskWorkingContext({
        objective: task.currentObjective || task.goal,
        currentSubtask: steps[idx + 1]?.title ?? null,
        completedSteps: steps.filter((s) => s.status === "completed"),
        pendingSteps: steps.filter((s) => s.status === "pending"),
        recoveryHistory: Array.isArray(nextMetadata.recoveryHistory)
          ? (nextMetadata.recoveryHistory as string[])
          : [],
        browserSessionId,
        activeTabId,
        recentObservations: outcome.data?.url
          ? [
              {
                url: String(outcome.data.url),
                title: String(outcome.data.title ?? ""),
                summary: outcome.verificationNotes,
              },
            ]
          : [],
      });
      nextMetadata = {
        ...nextMetadata,
        compactedWorkingContext: compacted.compactedSummary,
      };

      await db
        .update(mobileAutonomyTasksTable)
        .set({
          steps: steps as unknown as Array<Record<string, unknown>>,
          currentStepIndex: Math.min(idx + 1, steps.length - 1),
          browserSessionId,
          activeTabId,
          resourceUsage: liveUsage,
          inputTokensUsed: liveUsage.inputTokensUsed,
          outputTokensUsed: liveUsage.outputTokensUsed,
          tokensUsed: liveUsage.tokensUsed,
          estimatedCostMicroUsd: liveUsage.estimatedCostMicroUsd,
          metadata: nextMetadata,
          updatedAt: new Date(),
        })
        .where(eq(mobileAutonomyTasksTable.id, task.id));

      // Persist durable checkpoint after each completed intermediate step
      if (idx < steps.length - 1 && steps[idx + 1]?.id !== "step-verify") {
        const interim = toTaskRecord(
          (await getOwnedTaskRow(input.userId, task.id))!,
        );
        await saveTaskCheckpoint(interim, `STEP_${idx}_COMPLETED`);
      }

      // Check budget after completing step
      assertWithinBudget({
        usage: liveUsage,
        budgets,
        startedAtMs,
      });
    }
  } catch (err) {
    if (err instanceof BudgetExceededError) {
      const stoppedAt = new Date();
      await db
        .update(mobileAutonomyTasksTable)
        .set({
          status: "FAILED",
          error: err.message,
          errorCode: "BUDGET_EXCEEDED",
          recoveryState: {
            ...(task.recoveryState ?? {}),
            recoverable: false,
            errorCode: "BUDGET_EXCEEDED",
            dimension: err.dimension,
          },
          steps: steps as unknown as Array<Record<string, unknown>>,
          browserSessionId,
          activeTabId,
          resourceUsage: liveUsage,
          inputTokensUsed: liveUsage.inputTokensUsed,
          outputTokensUsed: liveUsage.outputTokensUsed,
          tokensUsed: liveUsage.tokensUsed,
          estimatedCostMicroUsd: liveUsage.estimatedCostMicroUsd,
          completedAt: stoppedAt,
          updatedAt: stoppedAt,
          workerId: null,
          leaseToken: null,
          leaseExpiresAt: null,
        })
        .where(eq(mobileAutonomyTasksTable.id, task.id));
      await appendTaskEvent({
        taskId: task.id,
        userId: task.userId,
        type: "budget_exceeded",
        channel: task.executionChannel,
        status: "FAILED",
        message: err.message,
        payload: { dimension: err.dimension, used: err.used, limit: err.limit },
      });
      const failedBudgetTask = toTaskRecord(
        (await getOwnedTaskRow(input.userId, task.id))!,
      );
      await saveTaskCheckpoint(failedBudgetTask, "BUDGET_EXCEEDED");
      return failedBudgetTask;
    }
    if (
      err instanceof CloudBrowserSessionExpiredError ||
      (err && typeof err === "object" && (err as { code?: string }).code === "SESSION_EXPIRED")
    ) {
      const expiredMsg =
        err instanceof Error
          ? err.message
          : "Cloud Browser session expired; re-authentication required.";
      const expiredSessionId =
        err instanceof CloudBrowserSessionExpiredError
          ? err.browserSessionId
          : browserSessionId;
      const expiredHandoff: HandoffRequestPayload = {
        id: `hnd-session-expired-${Date.now()}`,
        instruction:
          "Your persistent Cloud Browser session expired. Start a fresh browser session or confirm re-authentication to continue.",
        actionLabel: "Re-authenticate & continue",
        safeUriType: targetUrl?.startsWith("https://") ? "https" : "none",
        ...(targetUrl ? { targetUrl } : {}),
        expectedPostcondition:
          "Fresh authenticated Cloud Browser session is ready to resume.",
        requiresScreenshotEvidence: false,
        requiresScreenshot: false,
        reason: "SESSION_EXPIRED",
        requestedAt: new Date().toISOString(),
      };
      await db
        .update(mobileAutonomyTasksTable)
        .set({
          status: "WAITING_FOR_USER",
          error: expiredMsg,
          errorCode: "SESSION_EXPIRED",
          browserSessionId: null,
          handoffRequest: expiredHandoff as unknown as Record<string, unknown>,
          selectedEnvironment: "HUMAN_HANDOFF",
          recoveryState: {
            ...(task.recoveryState ?? {}),
            recoverable: true,
            errorCode: "SESSION_EXPIRED",
            expiredBrowserSessionId: expiredSessionId,
            recoveryAction: "reauth_fresh_browser_session",
          },
          workerId: null,
          leaseToken: null,
          leaseExpiresAt: null,
          updatedAt: new Date(),
        })
        .where(eq(mobileAutonomyTasksTable.id, task.id));
      await recordEnvironmentTransition({
        taskId: task.id,
        userId: task.userId,
        executionId: activeExecutionId,
        stepIndex: currentStepIndex,
        fromEnvironment: "CLOUD_BROWSER",
        toEnvironment: "HUMAN_HANDOFF",
        reason: expiredMsg,
      });
      await appendTaskEvent({
        taskId: task.id,
        userId: task.userId,
        type: "session_expired",
        channel: "CLOUD_BROWSER",
        status: "WAITING_FOR_USER",
        message: expiredMsg,
        payload: {
          errorCode: "SESSION_EXPIRED",
          expiredBrowserSessionId: expiredSessionId,
        },
      });
      const expiredTask = toTaskRecord(
        (await getOwnedTaskRow(input.userId, task.id))!,
      );
      await saveTaskCheckpoint(expiredTask, "SESSION_EXPIRED_HANDOFF");
      return expiredTask;
    }
    throw err;
  }

  const resumedData =
    nextMetadata.executionData && typeof nextMetadata.executionData === "object"
      ? (nextMetadata.executionData as Record<string, unknown>)
      : undefined;
  const outcome =
    lastOutcome ??
    ({
      invoked: true,
      executed: true,
      channel: task.executionChannel,
      capabilityId: task.capabilityId ?? "unknown",
      verifiedOutcome: "REAL" as VerificationStatus,
      verificationNotes:
        typeof resumedData?.summary === "string" && resumedData.summary
          ? resumedData.summary
          : "All queued steps completed and verified.",
      ...(resumedData ? { data: resumedData } : {}),
    } satisfies ExecutionStepOutcome);

  // Transition through VERIFYING before final state
  await db
    .update(mobileAutonomyTasksTable)
    .set({
      status: "VERIFYING",
      lastHeartbeatAt: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(mobileAutonomyTasksTable.id, task.id));

  await appendTaskEvent({
    taskId: task.id,
    userId: task.userId,
    type: "verifying",
    channel: outcome.channel,
    status: "VERIFYING",
    message: `Verifying postcondition (${outcome.verifiedOutcome}): ${outcome.verificationNotes}`,
  });

  if (outcome.executed) {
    const updatedSteps = steps.map((s) => ({
      ...s,
      status: "completed" as const,
      verificationNote: s.verificationNote || outcome.verificationNotes,
      verificationStatus: s.verificationStatus || outcome.verifiedOutcome,
    }));
    const verificationReport = {
      outcome: outcome.verifiedOutcome,
      verifiedAt: new Date().toISOString(),
      summary: outcome.verificationNotes,
      checks: [
        {
          name: `Capability ${outcome.capabilityId}`,
          passed: true,
          classification: outcome.verifiedOutcome,
          detail: outcome.verificationNotes,
        },
      ],
      uncertainties:
        outcome.verifiedOutcome === "REAL"
          ? []
          : [
              outcome.verifiedOutcome === "FIXTURE"
                ? "Executed using injected test runner fixture."
                : "Runtime verification unavailable.",
            ],
    };

    const completedAt = new Date();
    const completionEvidence = [
      ...(task.evidenceReferences ?? []),
      ...(outcome.data &&
      (typeof outcome.data.screenshotId === "string" ||
        typeof outcome.data.url === "string")
        ? [
            buildEvidenceEntry({
              type: outcome.data.screenshotId ? "screenshot" : "observation",
              screenshotId:
                typeof outcome.data.screenshotId === "string"
                  ? outcome.data.screenshotId
                  : null,
              url: typeof outcome.data.url === "string" ? outcome.data.url : null,
              title:
                typeof outcome.data.title === "string" ? outcome.data.title : null,
              verificationStatus: outcome.verifiedOutcome,
            }),
          ]
        : []),
    ];
    await db
      .update(mobileAutonomyTasksTable)
      .set({
        status: "COMPLETED",
        steps: updatedSteps as unknown as Array<Record<string, unknown>>,
        currentStepIndex: Math.max(0, updatedSteps.length - 1),
        currentSubtask: null,
        verificationReport,
        resultSummary: outcome.verificationNotes,
        error: null,
        errorCode: null,
        selectedEnvironment: outcome.channel,
        approvalState:
          task.pendingApproval?.decision ?? task.approvalState ?? "none",
        evidenceReferences: completionEvidence,
        browserSessionId,
        activeTabId,
        metadata: {
          ...nextMetadata,
          executionData: outcome.data ?? nextMetadata.executionData ?? {},
        },
        resourceUsage: liveUsage,
        inputTokensUsed: liveUsage.inputTokensUsed,
        outputTokensUsed: liveUsage.outputTokensUsed,
        tokensUsed: liveUsage.tokensUsed,
        estimatedCostMicroUsd: liveUsage.estimatedCostMicroUsd,
        workerId: null,
        leaseToken: null,
        leaseExpiresAt: null,
        completedAt,
        updatedAt: completedAt,
      })
      .where(eq(mobileAutonomyTasksTable.id, task.id));

    const finalTask = toTaskRecord(
      (await getOwnedTaskRow(input.userId, task.id))!,
    );
    await appendTaskEvent({
      taskId: task.id,
      userId: task.userId,
      type: "task_completed",
      channel: outcome.channel,
      status: "COMPLETED",
      message: outcome.verificationNotes,
      payload: {
        verifiedOutcome: outcome.verifiedOutcome,
        tokensUsed: finalTask.tokensUsed,
        estimatedCostMicroUsd: finalTask.estimatedCostMicroUsd,
      },
    });
    await saveTaskCheckpoint(finalTask, "COMPLETED");
    return finalTask;
  }

  // Bounded retry with exponential backoff + jitter & recovery history vs clean failure
  const nonRetryableClassification =
    outcome.failureClassification === "fatal" ||
    outcome.failureClassification === "human_handoff" ||
    Boolean(outcome.requiresApproval);
  const canRetry =
    !nonRetryableClassification &&
    task.retryCount < task.maxRetries &&
    outcome.verifiedOutcome !== "REAL" &&
    !/unsupported|not registered|SSRF|rejected|Missing required/i.test(
      outcome.error || outcome.verificationNotes,
    );

  if (canRetry) {
    const nextRetry = task.retryCount + 1;
    const backoffMs = computeRetryBackoffMs({ attempt: nextRetry });
    if (input.enableRetryBackoff) {
      await new Promise((r) => setTimeout(r, Math.min(backoffMs, 400)));
    }
    const prevHistory = Array.isArray(nextMetadata.recoveryHistory)
      ? (nextMetadata.recoveryHistory as string[])
      : [];
    const recoveryEntry = `Retry ${nextRetry}/${task.maxRetries} (backoff ${backoffMs}ms): ${outcome.error || outcome.verificationNotes}`;
    liveUsage = applyUsageDelta(liveUsage, { retries: 1 });
    const retryErrorCode = classifyTaskErrorCode(
      outcome.error || outcome.verificationNotes,
    );

    await db
      .update(mobileAutonomyTasksTable)
      .set({
        status: "CHECKPOINTED",
        retryCount: nextRetry,
        recoveryCount: (task.recoveryCount ?? 0) + 1,
        error: outcome.error || outcome.verificationNotes,
        errorCode: retryErrorCode,
        recoveryState: {
          ...(task.recoveryState ?? {}),
          recoverable: true,
          errorCode: retryErrorCode,
          retryCount: nextRetry,
          lastBackoffMs: backoffMs,
        },
        browserSessionId,
        activeTabId,
        metadata: {
          ...nextMetadata,
          escalateNextAttempt: true,
          lastBackoffMs: backoffMs,
          recoveryHistory: [...prevHistory, recoveryEntry].slice(-12),
        },
        resourceUsage: liveUsage,
        inputTokensUsed: liveUsage.inputTokensUsed,
        outputTokensUsed: liveUsage.outputTokensUsed,
        tokensUsed: liveUsage.tokensUsed,
        estimatedCostMicroUsd: liveUsage.estimatedCostMicroUsd,
        workerId: null,
        leaseToken: null,
        leaseExpiresAt: null,
        updatedAt: new Date(),
      })
      .where(eq(mobileAutonomyTasksTable.id, task.id));

    const checkpointed = toTaskRecord(
      (await getOwnedTaskRow(input.userId, task.id))!,
    );
    await appendTaskEvent({
      taskId: task.id,
      userId: task.userId,
      type: "checkpoint_retry_ready",
      channel: outcome.channel,
      status: "CHECKPOINTED",
      message: `Checkpointed after recoverable error (retry ${nextRetry}/${task.maxRetries}, backoff ${backoffMs}ms): ${outcome.error || outcome.verificationNotes}`,
      payload: { backoffMs, retryCount: nextRetry, errorCode: retryErrorCode },
    });
    await saveTaskCheckpoint(checkpointed, `RETRY_CHECKPOINT_${nextRetry}`);
    return checkpointed;
  }

  const failedAt = new Date();
  const failedErrMsg = outcome.error || outcome.verificationNotes;
  const failedErrorCode = classifyTaskErrorCode(failedErrMsg);
  const updatedSteps = steps.map((s, idx) =>
    idx === currentStepIndex
      ? {
          ...s,
          status: "failed" as const,
          verificationNote: outcome.verificationNotes,
          verificationStatus: outcome.verifiedOutcome,
        }
      : s.status === "completed"
        ? s
        : { ...s, status: "skipped" as const },
  );
  await db
    .update(mobileAutonomyTasksTable)
    .set({
      status: "FAILED",
      steps: updatedSteps as unknown as Array<Record<string, unknown>>,
      error: failedErrMsg,
      errorCode: failedErrorCode,
      recoveryState: {
        ...(task.recoveryState ?? {}),
        recoverable: false,
        errorCode: failedErrorCode,
        failedAt: failedAt.toISOString(),
      },
      browserSessionId,
      activeTabId,
      verificationReport: {
        outcome: outcome.verifiedOutcome,
        verifiedAt: failedAt.toISOString(),
        summary: failedErrMsg,
        checks: [
          {
            name: `Capability ${outcome.capabilityId}`,
            passed: false,
            classification: outcome.verifiedOutcome,
            detail: failedErrMsg,
          },
        ],
        uncertainties: [outcome.verificationNotes],
      },
      metadata: nextMetadata,
      resourceUsage: liveUsage,
      inputTokensUsed: liveUsage.inputTokensUsed,
      outputTokensUsed: liveUsage.outputTokensUsed,
      tokensUsed: liveUsage.tokensUsed,
      estimatedCostMicroUsd: liveUsage.estimatedCostMicroUsd,
      workerId: null,
      leaseToken: null,
      leaseExpiresAt: null,
      completedAt: failedAt,
      updatedAt: failedAt,
    })
    .where(eq(mobileAutonomyTasksTable.id, task.id));

  const failedTask = toTaskRecord(
    (await getOwnedTaskRow(input.userId, task.id))!,
  );
  await appendTaskEvent({
    taskId: task.id,
    userId: task.userId,
    type: "task_failed",
    channel: outcome.channel,
    status: "FAILED",
    message: failedErrMsg,
    payload: { errorCode: failedErrorCode },
  });
  await saveTaskCheckpoint(failedTask, "FAILED");
  return failedTask;
}

export async function listMobileAutonomyTasks(
  userId: string,
  options?: { status?: MobileAutonomyTaskStatus; limit?: number },
): Promise<MobileAutonomyTaskRecord[]> {
  const rows = await db
    .select()
    .from(mobileAutonomyTasksTable)
    .where(eq(mobileAutonomyTasksTable.userId, userId))
    .orderBy(desc(mobileAutonomyTasksTable.updatedAt))
    .limit(options?.limit ?? 50);

  const mapped = rows.map(toTaskRecord);
  if (options?.status) {
    return mapped.filter((t) => t.status === options.status);
  }
  return mapped;
}

export async function getMobileAutonomyTaskDetail(
  userId: string,
  taskId: string,
): Promise<{
  task: MobileAutonomyTaskRecord;
  events: MobileAutonomyEventRecord[];
  checkpoints: MobileAutonomyCheckpointRecord[];
  artifacts: MobileAutonomyArtifactRecord[];
  journalSteps: MobileAutonomyJournalStepRecord[];
  modelDecisions: MobileAutonomyModelDecisionRecord[];
  workflow: WorkflowStateSnapshot | null;
} | null> {
  const row = await getOwnedTaskRow(userId, taskId);
  if (!row) return null;

  const [eventRows, checkpointRows, artifacts, journalSteps, modelDecisions, workflow] =
    await Promise.all([
      db
        .select()
        .from(mobileAutonomyEventsTable)
        .where(
          and(
            eq(mobileAutonomyEventsTable.taskId, taskId),
            eq(mobileAutonomyEventsTable.userId, userId),
          ),
        )
        .orderBy(asc(mobileAutonomyEventsTable.sequence)),
      db
        .select()
        .from(mobileAutonomyCheckpointsTable)
        .where(
          and(
            eq(mobileAutonomyCheckpointsTable.taskId, taskId),
            eq(mobileAutonomyCheckpointsTable.userId, userId),
          ),
        )
        .orderBy(asc(mobileAutonomyCheckpointsTable.sequence)),
      listTaskVisualArtifacts(userId, taskId),
      listTaskJournalSteps(userId, taskId),
      listTaskModelDecisions(userId, taskId),
      getWorkflowByTaskIdForUser(userId, taskId).catch(() => null),
    ]);

  const taskRecord = toTaskRecord(row);
  return {
    task: {
      ...taskRecord,
      workflowId: workflow?.workflowId ?? null,
    },
    events: eventRows.map((e) => {
      const payloadObj =
        e.payload && typeof e.payload === "object" ? e.payload : {};
      return {
        id: e.id,
        taskId: e.taskId,
        userId: e.userId,
        sequence: e.sequence,
        type: e.type,
        channel: e.channel ?? null,
        status:
          typeof (payloadObj as { status?: unknown }).status === "string"
            ? (payloadObj as { status: string }).status
            : null,
        message: e.message,
        payload: payloadObj,
        metadata: payloadObj,
        createdAt: new Date(e.createdAt).toISOString(),
      };
    }),
    checkpoints: checkpointRows.map((c) => {
      const snap =
        c.stateSnapshot && typeof c.stateSnapshot === "object"
          ? c.stateSnapshot
          : {};
      return {
        id: c.id,
        taskId: c.taskId,
        userId: c.userId,
        sequence: c.sequence,
        label: c.label,
        phase: c.label,
        status:
          typeof (snap as { status?: unknown }).status === "string"
            ? String((snap as { status: string }).status)
            : taskRecord.status,
        stateSnapshot: snap,
        createdAt: new Date(c.createdAt).toISOString(),
      };
    }),
    artifacts,
    journalSteps,
    modelDecisions,
    workflow,
  };
}

export async function pauseMobileAutonomyTask(
  userId: string,
  taskId: string,
  reason?: string,
  options?: {
    skipBrowserSync?: boolean;
    skipErenSync?: boolean;
    browserManager?: CloudBrowserSessionManager;
  },
): Promise<MobileAutonomyTaskRecord> {
  return withTaskLock(taskId, async () => {
    const row = await getOwnedTaskRow(userId, taskId);
    if (!row) throw new Error("Mobile autonomy task not found.");
    const task = toTaskRecord(row);
    if (TERMINAL_STATUSES.has(task.status)) {
      throw new Error(`Cannot pause task in terminal status '${task.status}'.`);
    }

    const now = new Date();
    await db
      .update(mobileAutonomyTasksTable)
      .set({
        status: "PAUSED",
        pausedAt: now,
        workerId: null,
        leaseToken: null,
        leaseExpiresAt: null,
        updatedAt: now,
        metadata: {
          ...task.metadata,
          pausedFromStatus: task.status,
          pauseReason: reason || "Paused by user.",
        },
      })
      .where(eq(mobileAutonomyTasksTable.id, task.id));

    const updated = toTaskRecord((await getOwnedTaskRow(userId, task.id))!);
    await appendTaskEvent({
      taskId: task.id,
      userId,
      type: "task_paused",
      channel: task.executionChannel,
      status: "PAUSED",
      message: reason || "Task paused by user.",
    });
    await saveTaskCheckpoint(updated, "PAUSED");
    const wfId =
      typeof task.metadata?.workflowId === "string" ? task.metadata.workflowId : null;
    if (wfId) {
      await pauseWorkflowExecution(userId, wfId).catch(() => undefined);
    }
    if (!options?.skipBrowserSync && task.browserSessionId) {
      const manager = options?.browserManager ?? defaultCloudBrowserManager;
      await manager.pauseSession(userId, task.browserSessionId).catch(() => undefined);
    }
    if (!options?.skipErenSync && updated.erenSessionId) {
      try {
        const erenService = await import("../eren/eren-service");
        await erenService
          .pauseErenSession({
            ownerId: userId,
            sessionId: updated.erenSessionId,
            reason: reason || "Paused from autonomy task control.",
            skipBrowserSync: true,
            skipTaskSync: true,
          })
          .catch(() => undefined);
      } catch {
        // Non-fatal if linked Eren session is already terminal
      }
    }
    return updated;
  });
}

export async function resumeMobileAutonomyTask(
  userId: string,
  taskId: string,
  options?: {
    autoAdvance?: boolean;
    skipBrowserSync?: boolean;
    skipErenSync?: boolean;
    cloudBrowserRunner?: CloudBrowserResearchRunner;
    browserManager?: CloudBrowserSessionManager;
    erenRunner?: ErenLoopRunner;
    planner?: ComputerUsePlanner;
    visionRunner?: VisionModelRunner;
    textReasoner?: ComputerUseTextReasoner;
  },
): Promise<MobileAutonomyTaskRecord> {
  return withTaskLock(taskId, async () => {
    const row = await getOwnedTaskRow(userId, taskId);
    if (!row) throw new Error("Mobile autonomy task not found.");
    const task = toTaskRecord(row);
    if (
      task.status !== "PAUSED" &&
      task.status !== "CHECKPOINTED" &&
      task.status !== "CREATED" &&
      task.status !== "RECOVERY_PENDING"
    ) {
      throw new Error(
        `Only PAUSED, CHECKPOINTED, RECOVERY_PENDING, or CREATED tasks can be resumed via resume (current: '${task.status}').`,
      );
    }

    await db
      .update(mobileAutonomyTasksTable)
      .set({
        status: "CHECKPOINTED",
        pausedAt: null,
        error: null,
        errorCode: null,
        workerId: null,
        leaseToken: null,
        leaseExpiresAt: null,
        updatedAt: new Date(),
      })
      .where(eq(mobileAutonomyTasksTable.id, task.id));

    const resumed = toTaskRecord((await getOwnedTaskRow(userId, task.id))!);
    await appendTaskEvent({
      taskId: task.id,
      userId,
      type: "task_resumed",
      channel: task.executionChannel,
      status: "CHECKPOINTED",
      message: `Resumed task from '${task.status}' to CHECKPOINTED.`,
    });
    await saveTaskCheckpoint(resumed, "RESUMED_CHECKPOINT");

    if (!options?.skipBrowserSync && task.browserSessionId) {
      const manager = options?.browserManager ?? defaultCloudBrowserManager;
      await manager.resumeSession(userId, task.browserSessionId).catch(() => undefined);
    }
    if (!options?.skipErenSync && resumed.erenSessionId) {
      try {
        const erenService = await import("../eren/eren-service");
        await erenService
          .resumeErenSession({
            ownerId: userId,
            sessionId: resumed.erenSessionId,
            skipBrowserSync: true,
            skipTaskSync: true,
          })
          .catch(() => undefined);
      } catch {
        // Non-fatal if linked Eren session is not in paused state
      }
    }

    if (options?.autoAdvance) {
      const wfId =
        typeof task.metadata?.workflowId === "string" ? task.metadata.workflowId : null;
      if (wfId) {
        await resumeWorkflowExecution({
          userId,
          workflowId: wfId,
          browserManager: options.browserManager,
        });
        return toTaskRecord((await getOwnedTaskRow(userId, task.id))!);
      }
      return advanceMobileAutonomyTaskUnlocked({
        userId,
        taskId: task.id,
        cloudBrowserRunner: options.cloudBrowserRunner,
        browserManager: options.browserManager,
        erenRunner: options.erenRunner,
        planner: options.planner,
        visionRunner: options.visionRunner,
        textReasoner: options.textReasoner,
      });
    }
    return resumed;
  });
}

export async function cancelMobileAutonomyTask(
  userId: string,
  taskId: string,
  options?: {
    skipBrowserSync?: boolean;
    skipErenSync?: boolean;
    browserManager?: CloudBrowserSessionManager;
  },
): Promise<MobileAutonomyTaskRecord> {
  return withTaskLock(taskId, async () => {
    const row = await getOwnedTaskRow(userId, taskId);
    if (!row) throw new Error("Mobile autonomy task not found.");
    const task = toTaskRecord(row);
    if (TERMINAL_STATUSES.has(task.status)) {
      return task;
    }

    const now = new Date();
    await db
      .update(mobileAutonomyTasksTable)
      .set({
        status: "CANCELLED",
        completedAt: now,
        workerId: null,
        leaseToken: null,
        leaseExpiresAt: null,
        updatedAt: now,
      })
      .where(eq(mobileAutonomyTasksTable.id, task.id));

    const updated = toTaskRecord((await getOwnedTaskRow(userId, task.id))!);
    await appendTaskEvent({
      taskId: task.id,
      userId,
      type: "task_cancelled",
      channel: task.executionChannel,
      status: "CANCELLED",
      message: "Task cancelled by user.",
    });
    await saveTaskCheckpoint(updated, "CANCELLED");
    const wfId =
      typeof task.metadata?.workflowId === "string" ? task.metadata.workflowId : null;
    if (wfId) {
      await cancelWorkflowExecution(userId, wfId).catch(() => undefined);
    }
    if (!options?.skipBrowserSync && task.browserSessionId) {
      const manager = options?.browserManager ?? defaultCloudBrowserManager;
      await manager.closeSession(userId, task.browserSessionId).catch(() => undefined);
    }
    if (!options?.skipErenSync && updated.erenSessionId) {
      try {
        const erenService = await import("../eren/eren-service");
        await erenService
          .cancelErenSession(userId, updated.erenSessionId, {
            skipBrowserSync: true,
            skipTaskSync: true,
          })
          .catch(() => undefined);
      } catch {
        // Non-fatal if linked Eren session is already terminal
      }
    }
    return updated;
  });
}

export async function decideTaskApproval(input: {
  userId: string;
  taskId: string;
  approved: boolean;
  note?: string;
  expectedParamsHash?: string;
  cloudBrowserRunner?: CloudBrowserResearchRunner;
  browserManager?: CloudBrowserSessionManager;
  planner?: ComputerUsePlanner;
  visionRunner?: VisionModelRunner;
  textReasoner?: ComputerUseTextReasoner;
}): Promise<MobileAutonomyTaskRecord> {
  return withTaskLock(input.taskId, async () => {
  const row = await getOwnedTaskRow(input.userId, input.taskId);
  if (!row) throw new Error("Mobile autonomy task not found.");
  const task = toTaskRecord(row);
  if (task.status !== "WAITING_FOR_APPROVAL" || !task.pendingApproval) {
    throw new Error(
      `Task is not waiting for approval (current status: '${task.status}').`,
    );
  }

  if (
    input.expectedParamsHash &&
    task.pendingApproval.paramsHash &&
    input.expectedParamsHash !== task.pendingApproval.paramsHash
  ) {
    throw new Error(
      "Approval invalidation: action parameters hash changed since request.",
    );
  }

  const linkedWorkflowId =
    typeof task.metadata?.workflowId === "string"
      ? task.metadata.workflowId
      : null;
  if (linkedWorkflowId && task.pendingApproval.approvalId) {
    await decideWorkflowApprovalAndAdvance({
      userId: input.userId,
      approvalId: task.pendingApproval.approvalId,
      decision: input.approved ? "approved" : "rejected",
      note: input.note,
      expectedParamsHash: input.expectedParamsHash,
      browserManager: input.browserManager,
    });
    return toTaskRecord((await getOwnedTaskRow(input.userId, task.id))!);
  }

  const decidedApproval = {
    ...task.pendingApproval,
    decision: input.approved ? ("approved" as const) : ("rejected" as const),
    decidedAt: new Date().toISOString(),
    ...(input.note ? { decisionNote: input.note } : {}),
  };

  if (!input.approved) {
    const now = new Date();
    await db
      .update(mobileAutonomyTasksTable)
      .set({
        status: "CANCELLED",
        pendingApproval: decidedApproval as unknown as Record<string, unknown>,
        approvalState: "rejected",
        resultSummary: `Execution rejected by user${input.note ? `: ${input.note}` : "."}`,
        completedAt: now,
        updatedAt: now,
      })
      .where(eq(mobileAutonomyTasksTable.id, task.id));

    const rejected = toTaskRecord(
      (await getOwnedTaskRow(input.userId, task.id))!,
    );
    await appendTaskEvent({
      taskId: task.id,
      userId: input.userId,
      type: "approval_rejected",
      channel: task.executionChannel,
      status: "CANCELLED",
      message: `High-risk action rejected by user${input.note ? `: ${input.note}` : "."}`,
    });
    await saveTaskCheckpoint(rejected, "APPROVAL_REJECTED");
    return rejected;
  }

  await db
    .update(mobileAutonomyTasksTable)
    .set({
      pendingApproval: decidedApproval as unknown as Record<string, unknown>,
      approvalState: "approved",
      updatedAt: new Date(),
    })
    .where(eq(mobileAutonomyTasksTable.id, task.id));

  await appendTaskEvent({
    taskId: task.id,
    userId: input.userId,
    type: "approval_granted",
    channel: task.executionChannel,
    message: `User approved capability '${task.pendingApproval.capabilityId}'.`,
  });

  await recordGovernanceAudit({
    userId: input.userId,
    action: "mobile_autonomy:approval_granted",
    resourceType: "mobile_autonomy_task",
    resourceId: task.id,
    status: "completed",
    metadata: { capabilityId: task.pendingApproval.capabilityId },
  });

  return advanceMobileAutonomyTaskUnlocked({
    userId: input.userId,
    taskId: task.id,
    hasApproval: true,
    approvedActionId: task.pendingApproval.approvalId,
    approvedParamsHash: task.pendingApproval.paramsHash,
    cloudBrowserRunner: input.cloudBrowserRunner,
    browserManager: input.browserManager,
    planner: input.planner,
    visionRunner: input.visionRunner,
    textReasoner: input.textReasoner,
  });
  });
}

export async function resumeHumanHandoffTask(input: {
  userId: string;
  taskId: string;
  note?: string;
  selectedOption?: string;
  continueExecution?: boolean;
  screenshotBase64?: string;
  screenshotMime?: string;
  retentionPolicy?: RetentionPolicy;
  analyzer?: VisualContextAnalyzer;
  browserManager?: CloudBrowserSessionManager;
  planner?: ComputerUsePlanner;
  visionRunner?: VisionModelRunner;
  textReasoner?: ComputerUseTextReasoner;
}): Promise<{
  task: MobileAutonomyTaskRecord;
  artifact: MobileAutonomyArtifactRecord | null;
}> {
  return withTaskLock(input.taskId, async () => {
  const row = await getOwnedTaskRow(input.userId, input.taskId);
  if (!row) throw new Error("Mobile autonomy task not found.");
  const task = toTaskRecord(row);
  if (task.status !== "WAITING_FOR_USER" && task.status !== "PAUSED") {
    throw new Error(
      `Task is not waiting for human handoff completion (current status: '${task.status}').`,
    );
  }

  let artifact: MobileAutonomyArtifactRecord | null = null;
  if (input.screenshotBase64) {
    artifact = await ingestVisualArtifact({
      taskId: task.id,
      userId: input.userId,
      kind: "screenshot",
      base64Data: input.screenshotBase64,
      declaredMime: input.screenshotMime,
      retentionPolicy: input.retentionPolicy,
      promptHint: task.handoffRequest?.instruction || task.goal,
      analyzer: input.analyzer,
    });
    await appendTaskEvent({
      taskId: task.id,
      userId: input.userId,
      type: "visual_context_ingested",
      channel: "ANDROID_WEB_BRIDGE",
      message: `Screenshot verified (${artifact.mimeType}, ${artifact.width ?? "?"}x${artifact.height ?? "?"}); context extraction status: ${artifact.analysisStatus} (confidence ${(artifact.confidence * 100).toFixed(0)}%).`,
      payload: {
        artifactId: artifact.id,
        analysisStatus: artifact.analysisStatus,
        confidence: artifact.confidence,
      },
    });
  }

  const cleanNote = input.selectedOption?.trim() || input.note?.trim() || "";
  if (!cleanNote && !artifact) {
    throw new Error(
      "Provide a confirmation note or upload screenshot evidence to resume this handoff.",
    );
  }

  const updatedHandoff = task.handoffRequest
    ? {
        ...task.handoffRequest,
        resumedAt: new Date().toISOString(),
        ...(cleanNote ? { userNote: cleanNote } : {}),
        ...(artifact ? { evidenceArtifactId: artifact.id } : {}),
      }
    : null;

  // For Cloud Browser computer-use handoffs (login walls, ambiguity selection, CAPTCHA/MFA),
  // re-enter execution in Cloud Browser rather than prematurely completing the whole task.
  if (
    task.executionChannel === "CLOUD_BROWSER" &&
    task.browserSessionId &&
    input.continueExecution !== false
  ) {
    const manager = input.browserManager ?? defaultCloudBrowserManager;
    await manager
      .resumeFromHandoff(input.userId, task.browserSessionId, {
        note: cleanNote,
      })
      .catch(() => undefined);

    const updatedSteps = task.steps.map((s, idx) =>
      idx === task.currentStepIndex ? { ...s, status: "pending" as const } : s,
    );
    await db
      .update(mobileAutonomyTasksTable)
      .set({
        status: "CHECKPOINTED",
        steps: updatedSteps as unknown as Array<Record<string, unknown>>,
        handoffRequest: updatedHandoff as unknown as Record<string, unknown>,
        metadata: {
          ...task.metadata,
          pendingUserHandoffNote: cleanNote,
          ...(input.selectedOption?.trim()
            ? { pendingUserSelection: input.selectedOption.trim() }
            : {}),
        },
        updatedAt: new Date(),
      })
      .where(eq(mobileAutonomyTasksTable.id, task.id));

    await appendTaskEvent({
      taskId: task.id,
      userId: input.userId,
      type: "handoff_resumed_continuing",
      channel: "CLOUD_BROWSER",
      status: "CHECKPOINTED",
      message: `Resuming Cloud Browser execution after user input ("${cleanNote}").`,
      payload: {
        browserSessionId: task.browserSessionId,
        note: cleanNote,
      },
    });

    const continued = await advanceMobileAutonomyTaskUnlocked({
      userId: input.userId,
      taskId: task.id,
      userHandoffNote: cleanNote,
      ...(input.selectedOption?.trim()
        ? { pendingUserSelection: input.selectedOption.trim() }
        : {}),
      browserManager: manager,
      planner: input.planner,
      visionRunner: input.visionRunner,
      textReasoner: input.textReasoner,
    });
    return { task: continued, artifact };
  }

  await db
    .update(mobileAutonomyTasksTable)
    .set({
      status: "VERIFYING",
      handoffRequest: updatedHandoff as unknown as Record<string, unknown>,
      updatedAt: new Date(),
    })
    .where(eq(mobileAutonomyTasksTable.id, task.id));

  const verifiedClassification: VerificationStatus = artifact
    ? artifact.analysisStatus
    : "NOT_VERIFIED";
  const verificationSummary = artifact
    ? `Human handoff completed with visual evidence (${artifact.analysisStatus}, confidence ${(artifact.confidence * 100).toFixed(0)}%): ${
        typeof artifact.structuredContext.summary === "string"
          ? artifact.structuredContext.summary
          : "Screenshot verified."
      }`
    : `User confirmed handoff completion ("${cleanNote}") without screenshot evidence; visual outcome marked NOT_VERIFIED.`;

  const updatedSteps = task.steps.map((s) => ({
    ...s,
    status: "completed" as const,
    verificationNote: verificationSummary,
    verificationStatus: verifiedClassification,
  }));

  const completedAt = new Date();
  const verificationReport = {
    outcome: verifiedClassification,
    verifiedAt: completedAt.toISOString(),
    summary: verificationSummary,
    checks: [
      {
        name: "Human handoff confirmation",
        passed: true,
        classification: "REAL" as VerificationStatus,
        detail: cleanNote || "User submitted handoff completion.",
      },
      {
        name: "Visual evidence verification",
        passed: Boolean(artifact && artifact.analysisStatus !== "NOT_VERIFIED"),
        classification: verifiedClassification,
        detail: artifact
          ? artifact.uncertaintyNotes || "Screenshot ingested."
          : "No screenshot uploaded by user.",
      },
    ],
    uncertainties: artifact
      ? artifact.uncertaintyNotes
        ? [artifact.uncertaintyNotes]
        : []
      : [
          "User did not attach screenshot evidence; outcome relies on user confirmation.",
        ],
  };

  const nextEvidence = [
    ...(task.evidenceReferences ?? []),
    ...(artifact
      ? [
          buildEvidenceEntry({
            type: "artifact",
            artifactId: artifact.id,
            verificationStatus: verifiedClassification,
          }),
        ]
      : []),
  ];

  await db
    .update(mobileAutonomyTasksTable)
    .set({
      status: "COMPLETED",
      steps: updatedSteps as unknown as Array<Record<string, unknown>>,
      currentStepIndex: Math.max(0, updatedSteps.length - 1),
      verificationReport,
      resultSummary: verificationSummary,
      error: null,
      errorCode: null,
      selectedEnvironment: task.executionChannel,
      evidenceReferences: nextEvidence,
      completedAt,
      updatedAt: completedAt,
    })
    .where(eq(mobileAutonomyTasksTable.id, task.id));

  const completed = toTaskRecord(
    (await getOwnedTaskRow(input.userId, task.id))!,
  );
  await appendTaskEvent({
    taskId: task.id,
    userId: input.userId,
    type: "handoff_resumed_completed",
    channel: "HUMAN_HANDOFF",
    status: "COMPLETED",
    message: verificationSummary,
    payload: {
      artifactId: artifact?.id ?? null,
      verifiedOutcome: verifiedClassification,
    },
  });
  await saveTaskCheckpoint(completed, "HANDOFF_COMPLETED");
  return { task: completed, artifact };
  });
}

/**
 * Recovers interrupted or lease-expired active tasks after a backend worker restart
 * without losing durable checkpoints or state.
 */
export async function recoverInterruptedMobileAutonomyTasks(): Promise<number> {
  try {
    const allTasks = await db.select().from(mobileAutonomyTasksTable);
    let recovered = 0;
    for (const row of allTasks) {
      if (
        row.status === "RUNNING" ||
        row.status === "PLANNING" ||
        row.status === "VERIFYING" ||
        row.status === "RECOVERY_PENDING"
      ) {
        const now = new Date();
        await db
          .update(mobileAutonomyTasksTable)
          .set({
            status: "CHECKPOINTED",
            workerId: null,
            leaseToken: null,
            leaseExpiresAt: null,
            recoveryCount: (row.recoveryCount ?? 0) + 1,
            pausedAt: now,
            error:
              "Backend worker restarted; task safely checkpointed for resumption.",
            updatedAt: now,
          })
          .where(eq(mobileAutonomyTasksTable.id, row.id));

        const updated = toTaskRecord(
          (await getOwnedTaskRow(row.userId, row.id))!,
        );
        await appendTaskEvent({
          taskId: row.id,
          userId: row.userId,
          type: "worker_restart_recovered",
          channel: row.executionChannel,
          status: "CHECKPOINTED",
          message:
            "Task recovered cleanly after backend restart and marked CHECKPOINTED for resume.",
        });
        await saveTaskCheckpoint(updated, "WORKER_RESTART_RECOVERY");
        const linkedWfId =
          typeof row.metadata?.workflowId === "string"
            ? row.metadata.workflowId
            : null;
        if (linkedWfId) {
          const wfSteps = await db
            .select()
            .from(erenWorkflowStepsTable)
            .where(eq(erenWorkflowStepsTable.workflowId, linkedWfId));
          for (const ws of wfSteps) {
            if (ws.status === "running") {
              await db
                .update(erenWorkflowStepsTable)
                .set({ status: "pending", updatedAt: now })
                .where(eq(erenWorkflowStepsTable.id, ws.id));
            }
          }
          const [wfRow] = await db
            .select()
            .from(erenWorkflowsTable)
            .where(eq(erenWorkflowsTable.id, linkedWfId))
            .limit(1);
          if (wfRow) {
            const prevRec = (wfRow.recoveryState ?? {}) as Record<string, unknown>;
            await db
              .update(erenWorkflowsTable)
              .set({
                status: "CHECKPOINTED",
                recoveryState: {
                  ...prevRec,
                  recoveryCount: Number(prevRec.recoveryCount ?? 0) + 1,
                  lastRecoveredAt: now.toISOString(),
                },
                updatedAt: now,
              })
              .where(eq(erenWorkflowsTable.id, linkedWfId));
          }
        }
        recovered += 1;
      }
    }
    if (recovered > 0) {
      logger.info(
        { recovered },
        "Recovered interrupted Mobile Autonomy tasks to CHECKPOINTED state.",
      );
    }
    return recovered;
  } catch (err) {
    logger.warn({ err }, "Mobile Autonomy startup recovery skipped");
    return 0;
  }
}

export async function registerOrUpdateWebSession(input: {
  userId: string;
  sessionId?: string;
  deviceLabel: string;
  userAgentSummary: string;
  platform: "android_chrome" | "desktop_browser" | "pwa_standalone" | "other";
  pwaInstalled: boolean;
  displayMode: string;
  capabilities: Record<string, unknown>;
  pushSubscription?: Record<string, unknown> | null;
}): Promise<PublicWebSessionRecord> {
  const id = input.sessionId?.trim() || crypto.randomUUID();
  const [existing] = await db
    .select()
    .from(mobileAutonomyWebSessionsTable)
    .where(
      and(
        eq(mobileAutonomyWebSessionsTable.id, id),
        eq(mobileAutonomyWebSessionsTable.userId, input.userId),
      ),
    )
    .limit(1);

  let pushFields: {
    pushSubscriptionEncrypted?: string;
    pushNonce?: string;
    pushAuthTag?: string;
  } = {};
  if (
    input.pushSubscription &&
    typeof input.pushSubscription.endpoint === "string" &&
    input.pushSubscription.endpoint.startsWith("https://")
  ) {
    const sealed = encryptIntegrationSecret({
      userId: input.userId,
      provider: "web_push",
      plaintext: JSON.stringify(input.pushSubscription),
    });
    pushFields = {
      pushSubscriptionEncrypted: sealed.encryptedSecret,
      pushNonce: sealed.nonce,
      pushAuthTag: sealed.authTag,
    };
  }

  const now = new Date();
  if (existing) {
    await db
      .update(mobileAutonomyWebSessionsTable)
      .set({
        deviceLabel: input.deviceLabel.slice(0, 100),
        userAgentSummary: input.userAgentSummary.slice(0, 200),
        platform: input.platform,
        pwaInstalled: input.pwaInstalled,
        displayMode: input.displayMode.slice(0, 40),
        capabilities: input.capabilities,
        ...pushFields,
        lastSeenAt: now,
        revokedAt: null,
      })
      .where(eq(mobileAutonomyWebSessionsTable.id, existing.id));
  } else {
    await db.insert(mobileAutonomyWebSessionsTable).values({
      id,
      userId: input.userId,
      deviceLabel: input.deviceLabel.slice(0, 100),
      userAgentSummary: input.userAgentSummary.slice(0, 200),
      platform: input.platform,
      pwaInstalled: input.pwaInstalled,
      displayMode: input.displayMode.slice(0, 40),
      capabilities: input.capabilities,
      pushSubscriptionEncrypted: pushFields.pushSubscriptionEncrypted ?? null,
      pushNonce: pushFields.pushNonce ?? null,
      pushAuthTag: pushFields.pushAuthTag ?? null,
      lastSeenAt: now,
      createdAt: now,
      revokedAt: null,
    });
  }

  const [saved] = await db
    .select()
    .from(mobileAutonomyWebSessionsTable)
    .where(eq(mobileAutonomyWebSessionsTable.id, id))
    .limit(1);

  return {
    id: saved!.id,
    deviceLabel: saved!.deviceLabel,
    userAgentSummary: saved!.userAgentSummary,
    platform: saved!.platform,
    pwaInstalled: saved!.pwaInstalled,
    displayMode: saved!.displayMode,
    capabilities:
      saved!.capabilities && typeof saved!.capabilities === "object"
        ? saved!.capabilities
        : {},
    hasPushSubscription: Boolean(saved!.pushSubscriptionEncrypted),
    revoked: Boolean(saved!.revokedAt),
    lastSeenAt: new Date(saved!.lastSeenAt).toISOString(),
    createdAt: new Date(saved!.createdAt).toISOString(),
    revokedAt: saved!.revokedAt ? new Date(saved!.revokedAt).toISOString() : null,
  };
}

export async function listUserWebSessions(
  userId: string,
): Promise<PublicWebSessionRecord[]> {
  const rows = await db
    .select()
    .from(mobileAutonomyWebSessionsTable)
    .where(eq(mobileAutonomyWebSessionsTable.userId, userId))
    .orderBy(desc(mobileAutonomyWebSessionsTable.lastSeenAt))
    .limit(20);

  return rows
    .filter((r) => !r.revokedAt)
    .map((r) => ({
      id: r.id,
      deviceLabel: r.deviceLabel,
      userAgentSummary: r.userAgentSummary,
      platform: r.platform,
      pwaInstalled: r.pwaInstalled,
      displayMode: r.displayMode,
      capabilities:
        r.capabilities && typeof r.capabilities === "object"
          ? r.capabilities
          : {},
      hasPushSubscription: Boolean(r.pushSubscriptionEncrypted),
      revoked: false,
      lastSeenAt: new Date(r.lastSeenAt).toISOString(),
      createdAt: new Date(r.createdAt).toISOString(),
      revokedAt: null,
    }));
}

export async function revokeUserWebSession(
  userId: string,
  sessionId: string,
): Promise<boolean> {
  const [existing] = await db
    .select()
    .from(mobileAutonomyWebSessionsTable)
    .where(
      and(
        eq(mobileAutonomyWebSessionsTable.id, sessionId),
        eq(mobileAutonomyWebSessionsTable.userId, userId),
      ),
    )
    .limit(1);
  if (!existing) return false;

  await db
    .update(mobileAutonomyWebSessionsTable)
    .set({
      revokedAt: new Date(),
      pushSubscriptionEncrypted: null,
      pushNonce: null,
      pushAuthTag: null,
    })
    .where(eq(mobileAutonomyWebSessionsTable.id, existing.id));

  return true;
}
