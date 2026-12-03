import { randomUUID } from "node:crypto";
import {
  and,
  db,
  desc,
  eq,
  erenBackgroundRunsTable,
  inArray,
} from "@workspace/db";
import { logger } from "../../lib/logger";
import { listDeepWorkCheckpoints } from "./deepwork-checkpoint";
import { listDeepWorkSteps } from "./deepwork-journal";
import { buildDeepWorkBudget } from "./deepwork-policy";
import {
  appendDeepWorkEventTx,
  listDeepWorkEvents,
  publishDeepWorkLiveEvent,
} from "./deepwork-progress";
import { listDeepWorkArtifacts } from "./deepwork-report";
import {
  DEEPWORK_MAX_ACTIVE_RUNS_PER_USER,
  buildDeepWorkLogContext,
  type DeepWorkBudget,
  type DeepWorkCapabilityGrant,
  type DeepWorkEventRecord,
  type DeepWorkExecutionMode,
  type DeepWorkExecutionType,
  type DeepWorkModelSnapshot,
  type DeepWorkRunDetail,
  type DeepWorkRunRecord,
  type DeepWorkUsage,
  isTerminalDeepWorkStatus,
} from "./deepwork-types";

const activeRunAbortHandlers = new Map<string, (reason: string) => void>();

export function registerDeepWorkAbortHandler(
  runId: string,
  handler: (reason: string) => void,
): () => void {
  activeRunAbortHandlers.set(runId, handler);
  return () => {
    if (activeRunAbortHandlers.get(runId) === handler) {
      activeRunAbortHandlers.delete(runId);
    }
  };
}

export function signalDeepWorkRunAbort(runId: string, reason: string): void {
  const handler = activeRunAbortHandlers.get(runId);
  if (handler) {
    try {
      handler(reason);
    } catch {
      // Ignore abort callback errors
    }
  }
}

export function getDeepWorkPriorityRank(priority: string | null | undefined): number {
  if (priority === "high") return 0;
  if (priority === "low") return 2;
  return 1;
}

export async function createDeepWorkRunRecord(input: {
  id?: string;
  userId: string;
  workspaceId: string;
  conversationId: string;
  parentTaskId: string;
  objective: string;
  directive: string;
  executionType: DeepWorkExecutionType;
  executionMode: DeepWorkExecutionMode;
  priority: "low" | "normal" | "high";
  modelSnapshot: DeepWorkModelSnapshot;
  capabilityGrant: DeepWorkCapabilityGrant;
  budget: DeepWorkBudget;
  idempotencyKey?: string;
}): Promise<DeepWorkRunRecord & { _deduplicated?: boolean }> {
  const cleanIdemKey = input.idempotencyKey?.trim() || null;

  const txResult = await db.transaction(async (tx) => {
    if (cleanIdemKey) {
      const existing = await tx
        .select()
        .from(erenBackgroundRunsTable)
        .where(
          and(
            eq(erenBackgroundRunsTable.userId, input.userId),
            eq(erenBackgroundRunsTable.idempotencyKey, cleanIdemKey),
          ),
        );
      if (existing[0]) {
        return {
          record: existing[0] as unknown as DeepWorkRunRecord,
          queuedEvent: null as DeepWorkEventRecord | null,
          deduplicated: true,
        };
      }
    }

    const active = await tx
      .select()
      .from(erenBackgroundRunsTable)
      .where(
        and(
          eq(erenBackgroundRunsTable.userId, input.userId),
          inArray(erenBackgroundRunsTable.status, [
            "queued",
            "running",
            "waiting_for_approval",
            "paused",
            "completing",
          ]),
        ),
      );
    if (active.length >= DEEPWORK_MAX_ACTIVE_RUNS_PER_USER) {
      throw new Error(
        `Maximum concurrent DeepWork runs (${DEEPWORK_MAX_ACTIVE_RUNS_PER_USER}) reached for this user. Cancel or wait for an active run to finish.`,
      );
    }

    const now = new Date();
    const deadlineAt = new Date(now.getTime() + input.budget.maxDurationMs);
    const initialUsage: DeepWorkUsage = {
      stepsExecuted: 0,
      turnsExecuted: 0,
      toolCallsExecuted: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      totalTokens: 0,
      estimatedCostMicroUsd: 0,
      elapsedMs: 0,
      rateLimitRetries: 0,
      transientRetries: 0,
      titanCalls: 0,
    };

    const inserted = await tx
      .insert(erenBackgroundRunsTable)
      .values({
        id: input.id ?? randomUUID(),
        userId: input.userId,
        workspaceId: input.workspaceId,
        conversationId: input.conversationId,
        parentTaskId: input.parentTaskId,
        objective: input.objective,
        directive: input.directive,
        executionType: input.executionType,
        executionMode: input.executionMode,
        status: "queued",
        currentStage: "queued",
        priority: input.priority,
        modelSnapshotJson: input.modelSnapshot as unknown as Record<string, unknown>,
        capabilityGrantJson: input.capabilityGrant as unknown as Record<string, unknown>,
        budgetJson: input.budget as unknown as Record<string, unknown>,
        usageJson: initialUsage as unknown as Record<string, unknown>,
        approvalStateJson: null,
        reportVersion: 0,
        reportJson: null,
        errorSummary: null,
        workerId: null,
        leaseOwner: null,
        leaseGeneration: 0,
        leaseExpiresAt: null,
        heartbeatAt: null,
        attemptCount: 0,
        maxRetries: 3,
        lastCheckpointSeq: 0,
        idempotencyKey: cleanIdemKey,
        nextRetryAt: null,
        startedAt: null,
        completedAt: null,
        cancelledAt: null,
        deadlineAt,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing()
      .returning();

    if (!inserted[0] && cleanIdemKey) {
      const existing = await tx
        .select()
        .from(erenBackgroundRunsTable)
        .where(
          and(
            eq(erenBackgroundRunsTable.userId, input.userId),
            eq(erenBackgroundRunsTable.idempotencyKey, cleanIdemKey),
          ),
        );
      if (existing[0]) {
        return {
          record: existing[0] as unknown as DeepWorkRunRecord,
          queuedEvent: null as DeepWorkEventRecord | null,
          deduplicated: true,
        };
      }
    }

    const record = inserted[0] as unknown as DeepWorkRunRecord;
    const queuedEvent = await appendDeepWorkEventTx(tx, {
      runId: record.id,
      userId: record.userId,
      type: "deepwork_queued",
      stage: "queued",
      message: `Queued DeepWork run using ${input.modelSnapshot.modelDisplayName} (${input.executionMode}).`,
      payload: {
        objective: record.objective,
        executionType: record.executionType,
        executionMode: record.executionMode,
        modelId: input.modelSnapshot.modelId,
        providerId: input.modelSnapshot.providerId,
      },
    });

    return {
      record,
      queuedEvent,
      deduplicated: false,
    };
  });

  if (txResult.queuedEvent) {
    publishDeepWorkLiveEvent(txResult.queuedEvent, "queued");
    logger.info(
      {
        ...buildDeepWorkLogContext({
          userId: txResult.record.userId,
          projectId: txResult.record.workspaceId,
          backgroundTaskId: txResult.record.id,
          parentTaskId: txResult.record.parentTaskId,
          eventId: txResult.queuedEvent.id,
        }),
        execution_type: txResult.record.executionType,
        execution_mode: txResult.record.executionMode,
        model_id: txResult.record.modelSnapshotJson.modelId,
      },
      "DeepWork run created and queued",
    );
  }

  return Object.assign(txResult.record, {
    ...(txResult.deduplicated ? { _deduplicated: true } : {}),
  });
}

export async function getDeepWorkRun(
  userId: string,
  runId: string,
): Promise<DeepWorkRunRecord | null> {
  const rows = await db
    .select()
    .from(erenBackgroundRunsTable)
    .where(
      and(
        eq(erenBackgroundRunsTable.id, runId),
        eq(erenBackgroundRunsTable.userId, userId),
      ),
    );
  return (rows[0] as unknown as DeepWorkRunRecord) ?? null;
}

export async function getDeepWorkRunByIdInternal(
  runId: string,
): Promise<DeepWorkRunRecord | null> {
  const rows = await db
    .select()
    .from(erenBackgroundRunsTable)
    .where(eq(erenBackgroundRunsTable.id, runId));
  return (rows[0] as unknown as DeepWorkRunRecord) ?? null;
}

export async function listDeepWorkRuns(input: {
  userId: string;
  conversationId?: string;
  workspaceId?: string;
  limit?: number;
}): Promise<DeepWorkRunRecord[]> {
  const conditions = [eq(erenBackgroundRunsTable.userId, input.userId)];
  if (input.conversationId) {
    conditions.push(eq(erenBackgroundRunsTable.conversationId, input.conversationId));
  }
  if (input.workspaceId) {
    conditions.push(eq(erenBackgroundRunsTable.workspaceId, input.workspaceId));
  }
  const rows = await db
    .select()
    .from(erenBackgroundRunsTable)
    .where(and(...conditions))
    .orderBy(desc(erenBackgroundRunsTable.createdAt));

  const capped = rows.slice(0, Math.max(1, Math.min(100, input.limit ?? 30)));
  return capped as unknown as DeepWorkRunRecord[];
}

export async function getDeepWorkRunDetail(
  userId: string,
  runId: string,
): Promise<DeepWorkRunDetail | null> {
  const run = await getDeepWorkRun(userId, runId);
  if (!run) return null;
  const { listDeepWorkContinuationsForRun } = await import("./deepwork-continuation");
  const [steps, checkpoints, events, artifacts, continuations] = await Promise.all([
    listDeepWorkSteps(runId),
    listDeepWorkCheckpoints(runId),
    listDeepWorkEvents(runId),
    listDeepWorkArtifacts(runId),
    listDeepWorkContinuationsForRun(runId),
  ]);
  return {
    run,
    steps,
    checkpoints,
    events,
    artifacts,
    continuations,
  };
}

export async function pauseDeepWorkRun(
  userId: string,
  runId: string,
  reason = "Paused by user.",
): Promise<DeepWorkRunRecord | null> {
  const res = await db.transaction(async (tx) => {
    const [run] = await tx
      .select()
      .from(erenBackgroundRunsTable)
      .where(
        and(
          eq(erenBackgroundRunsTable.id, runId),
          eq(erenBackgroundRunsTable.userId, userId),
        ),
      )
      .for("update");
    if (!run) return null;
    if (isTerminalDeepWorkStatus(run.status) || run.status === "paused") {
      return { record: run as unknown as DeepWorkRunRecord, event: null as DeepWorkEventRecord | null };
    }

    const now = new Date();
    const [updated] = await tx
      .update(erenBackgroundRunsTable)
      .set({
        status: "paused",
        currentStage: "paused",
        leaseOwner: null,
        leaseGeneration: (run.leaseGeneration ?? 0) + 1,
        leaseExpiresAt: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(erenBackgroundRunsTable.id, runId),
          eq(erenBackgroundRunsTable.userId, userId),
          inArray(erenBackgroundRunsTable.status, [
            "queued",
            "running",
            "waiting_for_approval",
          ]),
        ),
      )
      .returning();

    if (!updated) {
      return { record: run as unknown as DeepWorkRunRecord, event: null as DeepWorkEventRecord | null };
    }

    const event = await appendDeepWorkEventTx(tx, {
      runId,
      userId,
      type: "deepwork_paused",
      stage: "paused",
      message: reason,
    });

    return { record: updated as unknown as DeepWorkRunRecord, event };
  });

  if (!res) return null;
  if (res.event) {
    publishDeepWorkLiveEvent(res.event, "waiting");
    signalDeepWorkRunAbort(runId, "paused");
  }
  return res.record;
}

export async function resumeDeepWorkRun(
  userId: string,
  runId: string,
): Promise<DeepWorkRunRecord | null> {
  const res = await db.transaction(async (tx) => {
    const [run] = await tx
      .select()
      .from(erenBackgroundRunsTable)
      .where(
        and(
          eq(erenBackgroundRunsTable.id, runId),
          eq(erenBackgroundRunsTable.userId, userId),
        ),
      )
      .for("update");
    if (!run) return null;
    if (run.status !== "paused") {
      return { record: run as unknown as DeepWorkRunRecord, event: null as DeepWorkEventRecord | null };
    }

    const now = new Date();
    const [updated] = await tx
      .update(erenBackgroundRunsTable)
      .set({
        status: "queued",
        currentStage: "resuming",
        nextRetryAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(erenBackgroundRunsTable.id, runId),
          eq(erenBackgroundRunsTable.userId, userId),
          eq(erenBackgroundRunsTable.status, "paused"),
        ),
      )
      .returning();

    if (!updated) {
      return { record: run as unknown as DeepWorkRunRecord, event: null as DeepWorkEventRecord | null };
    }

    const event = await appendDeepWorkEventTx(tx, {
      runId,
      userId,
      type: "deepwork_resumed",
      stage: "resuming",
      message: "Re-queued paused DeepWork run for worker continuation.",
    });

    return { record: updated as unknown as DeepWorkRunRecord, event };
  });

  if (!res) return null;
  if (res.event) {
    publishDeepWorkLiveEvent(res.event, "queued");
  }
  return res.record;
}

export async function cancelDeepWorkRun(
  userId: string,
  runId: string,
  reason = "Cancelled by user.",
): Promise<DeepWorkRunRecord | null> {
  const res = await db.transaction(async (tx) => {
    const [run] = await tx
      .select()
      .from(erenBackgroundRunsTable)
      .where(
        and(
          eq(erenBackgroundRunsTable.id, runId),
          eq(erenBackgroundRunsTable.userId, userId),
        ),
      )
      .for("update");
    if (!run) return null;
    if (isTerminalDeepWorkStatus(run.status)) {
      return { record: run as unknown as DeepWorkRunRecord, event: null as DeepWorkEventRecord | null };
    }

    const now = new Date();
    const [updated] = await tx
      .update(erenBackgroundRunsTable)
      .set({
        status: "cancelled",
        currentStage: "cancelled",
        errorSummary: reason,
        leaseOwner: null,
        leaseGeneration: (run.leaseGeneration ?? 0) + 1,
        leaseExpiresAt: null,
        cancelledAt: now,
        completedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(erenBackgroundRunsTable.id, runId),
          eq(erenBackgroundRunsTable.userId, userId),
          inArray(erenBackgroundRunsTable.status, [
            "queued",
            "running",
            "waiting_for_approval",
            "paused",
            "completing",
          ]),
        ),
      )
      .returning();

    if (!updated) {
      return { record: run as unknown as DeepWorkRunRecord, event: null as DeepWorkEventRecord | null };
    }

    const event = await appendDeepWorkEventTx(tx, {
      runId,
      userId,
      type: "deepwork_cancelled",
      stage: "cancelled",
      message: reason,
    });

    return { record: updated as unknown as DeepWorkRunRecord, event };
  });

  if (!res) return null;
  if (res.event) {
    publishDeepWorkLiveEvent(res.event, "failed");
    signalDeepWorkRunAbort(runId, "cancelled");
  }
  return res.record;
}

export async function updateDeepWorkRunBudget(
  userId: string,
  runId: string,
  patch: Partial<DeepWorkBudget>,
): Promise<DeepWorkRunRecord | null> {
  const res = await db.transaction(async (tx) => {
    const [run] = await tx
      .select()
      .from(erenBackgroundRunsTable)
      .where(
        and(
          eq(erenBackgroundRunsTable.id, runId),
          eq(erenBackgroundRunsTable.userId, userId),
        ),
      )
      .for("update");
    if (!run) return null;
    if (isTerminalDeepWorkStatus(run.status)) {
      return { record: run as unknown as DeepWorkRunRecord, event: null as DeepWorkEventRecord | null };
    }

    const typed = run as unknown as DeepWorkRunRecord;
    const nextBudget = buildDeepWorkBudget({
      ...typed.budgetJson,
      ...patch,
    });
    const baseStart = new Date(typed.startedAt ?? typed.createdAt).getTime();
    const nextDeadline = new Date(baseStart + nextBudget.maxDurationMs);

    const [updated] = await tx
      .update(erenBackgroundRunsTable)
      .set({
        budgetJson: nextBudget as unknown as Record<string, unknown>,
        deadlineAt: nextDeadline,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(erenBackgroundRunsTable.id, runId),
          eq(erenBackgroundRunsTable.userId, userId),
        ),
      )
      .returning();

    const event = await appendDeepWorkEventTx(tx, {
      runId,
      userId,
      type: "deepwork_budget_updated",
      stage: run.currentStage,
      message: `Updated DeepWork budget (maxSteps=${nextBudget.maxSteps}, maxTokens=${nextBudget.maxTokens}, maxCostUsd=$${nextBudget.maxCostUsd}).`,
      payload: { budget: nextBudget },
    });

    return { record: updated as unknown as DeepWorkRunRecord, event };
  });

  if (!res) return null;
  if (res.event) publishDeepWorkLiveEvent(res.event);
  return res.record;
}

export async function resolveDeepWorkRunApproval(input: {
  userId: string;
  runId: string;
  decision: "approved" | "rejected";
  note?: string;
}): Promise<DeepWorkRunRecord | null> {
  const res = await db.transaction(async (tx) => {
    const [run] = await tx
      .select()
      .from(erenBackgroundRunsTable)
      .where(
        and(
          eq(erenBackgroundRunsTable.id, input.runId),
          eq(erenBackgroundRunsTable.userId, input.userId),
        ),
      )
      .for("update");
    if (!run) return null;
    const typed = run as unknown as DeepWorkRunRecord;
    if (typed.status !== "waiting_for_approval" || !typed.approvalStateJson) {
      return { record: typed, event: null as DeepWorkEventRecord | null };
    }

    const now = new Date();
    const updatedApproval = {
      ...typed.approvalStateJson,
      status: input.decision,
      decidedAt: now.toISOString(),
      ...(input.note ? { decisionNote: input.note } : {}),
    };

    const nextStage =
      input.decision === "approved" ? "approval_granted" : "approval_rejected";

    const [updated] = await tx
      .update(erenBackgroundRunsTable)
      .set({
        status: "queued",
        currentStage: nextStage,
        approvalStateJson: updatedApproval as unknown as Record<string, unknown>,
        nextRetryAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(erenBackgroundRunsTable.id, input.runId),
          eq(erenBackgroundRunsTable.userId, input.userId),
          eq(erenBackgroundRunsTable.status, "waiting_for_approval"),
        ),
      )
      .returning();

    if (!updated) {
      return { record: typed, event: null as DeepWorkEventRecord | null };
    }

    const event = await appendDeepWorkEventTx(tx, {
      runId: input.runId,
      userId: input.userId,
      type: nextStage,
      stage: nextStage,
      message:
        input.decision === "approved"
          ? `User approved high-risk action '${typed.approvalStateJson.actionName}'. Re-queued run.`
          : `User rejected high-risk action '${typed.approvalStateJson.actionName}'. Worker will continue without it or finalize safely.`,
    });

    return { record: updated as unknown as DeepWorkRunRecord, event };
  });

  if (!res) return null;
  if (res.event) publishDeepWorkLiveEvent(res.event, "queued");
  return res.record;
}
