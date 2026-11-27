import crypto from "node:crypto";
import {
  and,
  asc,
  db,
  DEFAULT_AUTONOMY_RESOURCE_BUDGETS,
  DEFAULT_AUTONOMY_RESOURCE_USAGE,
  desc,
  eq,
  erenWorkflowsTable,
  erenWorkflowStepsTable,
  mobileAutonomyCheckpointsTable,
  mobileAutonomyEventsTable,
  mobileAutonomyJournalStepsTable,
  mobileAutonomyModelDecisionsTable,
  mobileAutonomyTasksTable,
  type MobileAutonomyResourceBudgets,
  type MobileAutonomyResourceUsage,
  type MobileAutonomyTaskStatus,
} from "@workspace/db";
import {
  defaultCloudBrowserManager,
  type CloudBrowserPolicyOptions,
  type CloudBrowserSessionManager,
} from "../browser";
import {
  executeMcpToolForUser,
  type McpTransportPolicyOptions,
} from "../mcp";
import { recordModelRoutingDecision, selectModelForTask } from "../model-router";
import {
  createParameterBoundApproval,
  decideParameterBoundApproval,
  enforceWorkflowActionSafety,
  listApprovalsForWorkflow,
} from "./action-safety";
import { buildWorkflowExecutionReport, verifyWorkflowStepOutcome } from "./evidence-report";
import {
  categorizeAndDraftMessages,
  compareResearchSources,
  executeGoogleWorkspaceWorkflowAction,
  prepareContentWorkflowArtifact,
  researchSourceWithCloudBrowser,
} from "./web-capabilities";
import {
  buildWorkflowPlan,
  getRunnableWorkflowSteps,
  type CustomWorkflowStepInput,
} from "./workflow-planner";
import type {
  ResearchSourceRecord,
  StepSuccessCriterion,
  WorkflowDomain,
  WorkflowExecutionReport,
  WorkflowPlan,
  WorkflowStateSnapshot,
  WorkflowStepStatus,
  WorkflowStepVerificationResult,
} from "./types";
import {
  assembleErenMemoryContext,
  buildAdaptivePlanningGuidance,
  extractMemoriesAfterWorkflow,
  updateProjectSnapshotFromExecution,
} from "../memory";

function parsePlan(raw: Record<string, unknown>, fallbackObjective: string): WorkflowPlan {
  if (raw && typeof raw.workflowId === "string" && Array.isArray(raw.steps)) {
    return raw as unknown as WorkflowPlan;
  }
  return {
    workflowId: "wf-unknown",
    domain: "general_web",
    objective: fallbackObjective,
    steps: [],
    dagValid: false,
    topologicalOrder: [],
    createdAt: new Date().toISOString(),
  };
}

export async function getWorkflowSnapshotForUser(
  userId: string,
  workflowId: string,
): Promise<WorkflowStateSnapshot | null> {
  const [wf] = await db
    .select()
    .from(erenWorkflowsTable)
    .where(
      and(
        eq(erenWorkflowsTable.id, workflowId),
        eq(erenWorkflowsTable.userId, userId),
      ),
    )
    .limit(1);
  if (!wf) return null;

  const stepRows = await db
    .select()
    .from(erenWorkflowStepsTable)
    .where(
      and(
        eq(erenWorkflowStepsTable.workflowId, wf.id),
        eq(erenWorkflowStepsTable.userId, userId),
      ),
    )
    .orderBy(asc(erenWorkflowStepsTable.createdAt));

  const approvals = await listApprovalsForWorkflow(userId, wf.id);
  const budgetObj = (wf.executionBudget ?? {}) as Record<string, unknown>;
  const recoveryObj = (wf.recoveryState ?? {}) as Record<string, unknown>;

  return {
    workflowId: wf.id,
    userId: wf.userId,
    projectId: wf.projectId,
    taskId: wf.taskId ?? null,
    objective: wf.objective,
    status: wf.status,
    executionPlan: parsePlan(wf.executionPlan ?? {}, wf.objective),
    currentStep: wf.currentStepId ?? null,
    completedSteps: Array.isArray(wf.completedSteps) ? wf.completedSteps : [],
    pendingSteps: Array.isArray(wf.pendingSteps) ? wf.pendingSteps : [],
    failedSteps: Array.isArray(wf.failedSteps) ? wf.failedSteps : [],
    verificationResults: Array.isArray(wf.verificationResults)
      ? (wf.verificationResults as unknown as WorkflowStepVerificationResult[])
      : [],
    approvalRequirements: Array.isArray(wf.approvalRequirements)
      ? (wf.approvalRequirements as WorkflowStateSnapshot["approvalRequirements"])
      : approvals.map((a) => ({
          approvalId: a.id,
          stepKey: a.stepId ?? "",
          actionName: a.actionName,
          riskTier: a.riskTier,
          paramsHash: a.paramsHash,
          status: a.status,
          summary: a.summary,
        })),
    executionBudget: {
      usage:
        (budgetObj.usage as MobileAutonomyResourceUsage) ??
        DEFAULT_AUTONOMY_RESOURCE_USAGE,
      budgets:
        (budgetObj.budgets as MobileAutonomyResourceBudgets) ??
        DEFAULT_AUTONOMY_RESOURCE_BUDGETS,
    },
    deadline: new Date(wf.deadlineAt).toISOString(),
    recoveryState: {
      recoveryCount: Number(recoveryObj.recoveryCount ?? 0),
      lastCheckpointSequence: Number(recoveryObj.lastCheckpointSequence ?? 0),
      lastRecoveredAt:
        typeof recoveryObj.lastRecoveredAt === "string"
          ? recoveryObj.lastRecoveredAt
          : undefined,
      lastError:
        typeof recoveryObj.lastError === "string" ? recoveryObj.lastError : undefined,
    },
    steps: stepRows.map((s) => ({
      id: s.id,
      stepKey: s.stepKey,
      title: s.title,
      stepKind: s.stepKind,
      dependsOn: Array.isArray(s.dependsOn) ? s.dependsOn : [],
      status: s.status as WorkflowStepStatus,
      riskTier: s.riskTier,
      channel: s.channel,
      capabilityId: s.capabilityId ?? null,
      actionName: s.actionName,
      actionParams: s.actionParams ?? {},
      paramsHash: s.paramsHash,
      successCriteria: Array.isArray(s.successCriteria)
        ? (s.successCriteria as unknown as StepSuccessCriterion[])
        : [],
      retryCount: s.retryCount,
      maxRetries: s.maxRetries,
      idempotencyKey: s.idempotencyKey,
      modelCategory: s.modelCategory ?? null,
      modelUsed: s.modelUsed ?? null,
      verificationStatus: s.verificationStatus ?? null,
      verificationEvidence: s.verificationEvidence ?? null,
      error: s.error ?? null,
    })),
    actionApprovals: approvals,
    evidenceReport: wf.evidenceReport
      ? (wf.evidenceReport as unknown as WorkflowExecutionReport)
      : null,
    createdAt: new Date(wf.createdAt).toISOString(),
    updatedAt: new Date(wf.updatedAt).toISOString(),
  };
}

export async function getWorkflowByTaskIdForUser(
  userId: string,
  taskId: string,
): Promise<WorkflowStateSnapshot | null> {
  const [wf] = await db
    .select()
    .from(erenWorkflowsTable)
    .where(
      and(
        eq(erenWorkflowsTable.taskId, taskId),
        eq(erenWorkflowsTable.userId, userId),
      ),
    )
    .limit(1);
  if (!wf) return null;
  return getWorkflowSnapshotForUser(userId, wf.id);
}

export async function listWorkflowsForUser(
  userId: string,
  limit = 20,
): Promise<WorkflowStateSnapshot[]> {
  const rows = await db
    .select()
    .from(erenWorkflowsTable)
    .where(eq(erenWorkflowsTable.userId, userId))
    .orderBy(desc(erenWorkflowsTable.updatedAt))
    .limit(Math.max(1, Math.min(50, limit)));
  const out: WorkflowStateSnapshot[] = [];
  for (const r of rows) {
    const snap = await getWorkflowSnapshotForUser(userId, r.id);
    if (snap) out.push(snap);
  }
  return out;
}

async function appendTaskJournalAndEvent(input: {
  taskId: string | null;
  userId: string;
  eventType: string;
  message: string;
  payload?: Record<string, unknown>;
  checkpointLabel?: string;
  checkpointSnapshot?: Record<string, unknown>;
}): Promise<number> {
  if (!input.taskId) return 0;
  const now = new Date();
  const existingEvents = await db
    .select()
    .from(mobileAutonomyEventsTable)
    .where(eq(mobileAutonomyEventsTable.taskId, input.taskId));
  const nextSeq = existingEvents.length + 1;

  const eventId = crypto.randomUUID();
  await db.insert(mobileAutonomyEventsTable).values({
    id: eventId,
    taskId: input.taskId,
    userId: input.userId,
    sequence: nextSeq,
    type: input.eventType,
    channel: "CLOUD_BROWSER",
    message: input.message.slice(0, 500),
    payload: input.payload ?? {},
    createdAt: now,
  });

  const subMap = (
    globalThis as Record<symbol, Map<string, Set<(ev: Record<string, unknown>) => void>> | undefined>
  )[Symbol.for("cosmic.mobileAutonomy.taskEventSubscribers")];
  const listeners = subMap?.get(input.taskId);
  if (listeners) {
    const payload = {
      id: eventId,
      taskId: input.taskId,
      userId: input.userId,
      sequence: nextSeq,
      type: input.eventType,
      channel: "CLOUD_BROWSER",
      status:
        typeof (input.payload as { status?: unknown } | undefined)?.status === "string"
          ? String((input.payload as { status: string }).status)
          : null,
      message: input.message.slice(0, 500),
      payload: input.payload ?? {},
      metadata: input.payload ?? {},
      createdAt: now.toISOString(),
    };
    for (const listener of listeners) {
      try {
        listener(payload);
      } catch {
        // Ignore stale SSE subscriber errors
      }
    }
  }

  if (input.checkpointLabel) {
    const existingCp = await db
      .select()
      .from(mobileAutonomyCheckpointsTable)
      .where(eq(mobileAutonomyCheckpointsTable.taskId, input.taskId));
    const cpSeq = existingCp.length + 1;
    await db.insert(mobileAutonomyCheckpointsTable).values({
      id: crypto.randomUUID(),
      taskId: input.taskId,
      userId: input.userId,
      sequence: cpSeq,
      label: input.checkpointLabel.slice(0, 140),
      stateSnapshot: input.checkpointSnapshot ?? {},
      createdAt: now,
    });
    return cpSeq;
  }
  return 0;
}

export async function createAutonomousWorkflow(input: {
  userId: string;
  projectId?: string;
  taskId?: string | null;
  erenSessionId?: string | null;
  sourceSurface?: "website" | "pwa" | "api";
  objective: string;
  title?: string;
  domain?: WorkflowDomain;
  urls?: string[];
  targetUrl?: string;
  publishRequested?: boolean;
  sendRequested?: boolean;
  customSteps?: CustomWorkflowStepInput[];
  payload?: Record<string, unknown>;
  maxRuntimeMs?: number;
  resourceBudgets?: Partial<MobileAutonomyResourceBudgets>;
  autoStartTask?: boolean;
}): Promise<{
  workflow: WorkflowStateSnapshot;
  taskId: string;
  plan: WorkflowStateSnapshot["executionPlan"];
  steps: WorkflowStateSnapshot["steps"];
}> {
  const projectId = input.projectId?.trim() || "default";
  const workflowId = `wf-${crypto.randomUUID().slice(0, 12)}`;
  const executionId = `exec-${crypto.randomUUID().slice(0, 10)}`;
  const maxRuntimeMs = Math.max(
    60_000,
    Math.min(8 * 60 * 60 * 1000, input.maxRuntimeMs ?? 60 * 60 * 1000),
  );
  const now = new Date();
  const deadlineAt = new Date(now.getTime() + maxRuntimeMs);

  const [adaptiveGuidance, memoryBundle] = await Promise.all([
    buildAdaptivePlanningGuidance({ userId: input.userId, projectId, maxHints: 6 }).catch(() => []),
    assembleErenMemoryContext({ userId: input.userId, projectId, query: input.objective, recordUsage: false }).catch(() => null),
  ]);

  const plan = buildWorkflowPlan({
    workflowId,
    objective: input.objective,
    urls: input.urls,
    targetUrl: input.targetUrl,
    domain: input.domain,
    publishRequested: input.publishRequested,
    sendRequested: input.sendRequested,
    customSteps: input.customSteps,
    payload: input.payload,
    adaptiveGuidance,
    memoryContextSummary: memoryBundle?.attribution.summaryLabel,
  });

  const budgets: MobileAutonomyResourceBudgets = {
    ...DEFAULT_AUTONOMY_RESOURCE_BUDGETS,
    maxRuntimeMs,
    ...(input.resourceBudgets ?? {}),
  };

  let taskId = input.taskId ?? null;
  if (!taskId) {
    taskId = `mat-${crypto.randomUUID().slice(0, 12)}`;
    await db.insert(mobileAutonomyTasksTable).values({
      id: taskId,
      userId: input.userId,
      projectId,
      erenSessionId: input.erenSessionId ?? null,
      sourceSurface: input.sourceSurface ?? "website",
      title: (input.title?.trim() || input.objective.slice(0, 100)).slice(0, 120),
      goal: input.objective,
      status: "PLANNING",
      executionChannel: plan.steps[0]?.channel ?? "CLOUD_BROWSER",
      capabilityId: plan.steps[0]?.capabilityId ?? "workflow.research_compare",
      executionId,
      currentObjective: input.objective,
      currentSubtask: plan.steps[0]?.title ?? null,
      modelCategory: "flash_lite",
      activeModelId: null,
      steps: plan.steps.map((s) => ({
        id: s.stepKey,
        title: s.title,
        capabilityId: s.capabilityId,
        executionChannel: s.channel,
        status: "pending",
        requiresApproval: s.riskTier === "high",
        isIdempotent: s.isIdempotent,
        paramsHash: s.paramsHash,
      })),
      currentStepIndex: 0,
      retryCount: 0,
      recoveryCount: 0,
      maxRetries: 3,
      maxRuntimeMs,
      tokenBudget: budgets.maxTokens,
      resourceUsage: { ...DEFAULT_AUTONOMY_RESOURCE_USAGE },
      resourceBudgets: budgets,
      deadlineAt,
      metadata: {
        workflowId,
        domain: plan.domain,
      },
      createdAt: now,
      updatedAt: now,
    });
  } else {
    const [existingTask] = await db
      .select()
      .from(mobileAutonomyTasksTable)
      .where(
        and(
          eq(mobileAutonomyTasksTable.id, taskId),
          eq(mobileAutonomyTasksTable.userId, input.userId),
        ),
      )
      .limit(1);
    if (!existingTask) {
      throw new Error("Associated task not found for user.");
    }
    await db
      .update(mobileAutonomyTasksTable)
      .set({
        ...(input.erenSessionId ? { erenSessionId: input.erenSessionId } : {}),
        metadata: {
          ...(existingTask.metadata ?? {}),
          workflowId,
          domain: plan.domain,
        },
        updatedAt: now,
      })
      .where(eq(mobileAutonomyTasksTable.id, taskId));
  }

  await db.insert(erenWorkflowsTable).values({
    id: workflowId,
    userId: input.userId,
    projectId,
    taskId,
    objective: input.objective,
    status: "PLANNING",
    executionPlan: plan as unknown as Record<string, unknown>,
    currentStepId: plan.topologicalOrder[0] ?? null,
    completedSteps: [],
    pendingSteps: plan.topologicalOrder,
    failedSteps: [],
    verificationResults: [],
    approvalRequirements: [],
    executionBudget: {
      usage: { ...DEFAULT_AUTONOMY_RESOURCE_USAGE },
      budgets,
    },
    deadlineAt,
    recoveryState: {
      recoveryCount: 0,
      lastCheckpointSequence: 0,
    },
    evidenceReport: null,
    createdAt: now,
    updatedAt: now,
  });

  const stepIdsByKey = new Map<string, string>();
  for (const step of plan.steps) {
    const stepId = `wfs-${crypto.randomUUID().slice(0, 12)}`;
    stepIdsByKey.set(step.stepKey, stepId);
    await db.insert(erenWorkflowStepsTable).values({
      id: stepId,
      workflowId,
      userId: input.userId,
      stepKey: step.stepKey,
      title: step.title,
      stepKind: step.stepKind,
      dependsOn: step.dependsOn,
      status: "pending",
      riskTier: step.riskTier,
      channel: step.channel,
      capabilityId: step.capabilityId,
      actionName: step.actionName,
      actionParams: step.actionParams,
      paramsHash: step.paramsHash,
      successCriteria: step.successCriteria as unknown as Array<Record<string, unknown>>,
      retryCount: 0,
      maxRetries: step.maxRetries,
      idempotencyKey: `${workflowId}:${step.stepKey}:v1`,
      modelCategory: null,
      modelUsed: null,
      verificationStatus: null,
      verificationEvidence: null,
      error: null,
      startedAt: null,
      completedAt: null,
      createdAt: now,
      updatedAt: now,
    });
  }

  await appendTaskJournalAndEvent({
    taskId,
    userId: input.userId,
    eventType: "workflow_planned",
    message: `Planned ${plan.steps.length}-step ${plan.domain} workflow DAG (${plan.topologicalOrder.join(" -> ")}).`,
    payload: { workflowId, domain: plan.domain, stepCount: plan.steps.length },
    checkpointLabel: "workflow_planned",
    checkpointSnapshot: {
      workflowId,
      topologicalOrder: plan.topologicalOrder,
      pendingSteps: plan.topologicalOrder,
    },
  });

  const workflow = (await getWorkflowSnapshotForUser(input.userId, workflowId))!;
  return {
    workflow,
    taskId,
    plan: workflow.executionPlan,
    steps: workflow.steps,
  };
}

export async function advanceWorkflowExecution(input: {
  userId: string;
  workflowId: string;
  browserPolicyOptions?: CloudBrowserPolicyOptions;
  browserManager?: CloudBrowserSessionManager;
  mcpPolicyOptions?: McpTransportPolicyOptions;
  maxStepsThisRun?: number;
  simulateStepFailureOnce?: Record<string, string>;
}): Promise<WorkflowStateSnapshot> {
  const [wf] = await db
    .select()
    .from(erenWorkflowsTable)
    .where(
      and(
        eq(erenWorkflowsTable.id, input.workflowId),
        eq(erenWorkflowsTable.userId, input.userId),
      ),
    )
    .limit(1);
  if (!wf) throw new Error("Workflow not found.");

  if (wf.status === "PAUSED" || wf.status === "CANCELLED" || wf.status === "COMPLETED") {
    return (await getWorkflowSnapshotForUser(input.userId, wf.id))!;
  }

  if (new Date(wf.deadlineAt).getTime() <= Date.now()) {
    await db
      .update(erenWorkflowsTable)
      .set({ status: "FAILED", updatedAt: new Date() })
      .where(eq(erenWorkflowsTable.id, wf.id));
    if (wf.taskId) {
      await db
        .update(mobileAutonomyTasksTable)
        .set({
          status: "FAILED",
          error: "Workflow exceeded configured execution deadline.",
          updatedAt: new Date(),
        })
        .where(eq(mobileAutonomyTasksTable.id, wf.taskId));
    }
    return (await getWorkflowSnapshotForUser(input.userId, wf.id))!;
  }

  await db
    .update(erenWorkflowsTable)
    .set({ status: "RUNNING", updatedAt: new Date() })
    .where(eq(erenWorkflowsTable.id, wf.id));
  if (wf.taskId) {
    await db
      .update(mobileAutonomyTasksTable)
      .set({ status: "RUNNING", startedAt: new Date(), updatedAt: new Date() })
      .where(eq(mobileAutonomyTasksTable.id, wf.taskId));
  }

  const maxSteps = Math.max(1, Math.min(20, input.maxStepsThisRun ?? 10));
  let stepsExecuted = 0;
  let browserSessionId: string | null = null;
  if (wf.taskId) {
    const [taskRow] = await db
      .select()
      .from(mobileAutonomyTasksTable)
      .where(eq(mobileAutonomyTasksTable.id, wf.taskId))
      .limit(1);
    browserSessionId = taskRow?.browserSessionId ?? null;
  }

  const collectedSources: ResearchSourceRecord[] = [];
  const generatedArtifacts: Array<{ kind: string; id: string; summary: string }> = [];
  let contradictionsFound = 0;
  let outdatedWarningsCount = 0;

  while (stepsExecuted < maxSteps) {
    const [latestWf] = await db
      .select()
      .from(erenWorkflowsTable)
      .where(eq(erenWorkflowsTable.id, wf.id))
      .limit(1);
    if (
      !latestWf ||
      latestWf.status === "PAUSED" ||
      latestWf.status === "CANCELLED"
    ) {
      break;
    }

    const allSteps = await db
      .select()
      .from(erenWorkflowStepsTable)
      .where(eq(erenWorkflowStepsTable.workflowId, wf.id))
      .orderBy(asc(erenWorkflowStepsTable.createdAt));

    // Hydrate sources/artifacts from already completed steps (for crash recovery / resume)
    for (const st of allSteps) {
      if (st.status === "completed" && st.verificationEvidence) {
        const ev = st.verificationEvidence;
        if (ev.source && typeof ev.source === "object") {
          const src = ev.source as ResearchSourceRecord;
          if (!collectedSources.some((s) => s.url === src.url)) {
            collectedSources.push(src);
          }
        }
        if (typeof ev.artifactId === "string") {
          if (!generatedArtifacts.some((a) => a.id === ev.artifactId)) {
            generatedArtifacts.push({
              kind: String(ev.artifactKind ?? "workflow_artifact"),
              id: ev.artifactId,
              summary: String(ev.summary ?? st.title),
            });
          }
        }
      }
    }

    const runnable = getRunnableWorkflowSteps(
      allSteps.map((s) => ({
        ...s,
        dependsOn: Array.isArray(s.dependsOn) ? s.dependsOn : [],
      })),
    );
    if (runnable.length === 0) break;

    const step = runnable[0]!;
    stepsExecuted += 1;

    // 1. Journal idempotency deduplication (prevents duplicate non-idempotent side-effects across crash/retry)
    if (wf.taskId) {
      const [priorJournal] = await db
        .select()
        .from(mobileAutonomyJournalStepsTable)
        .where(
          and(
            eq(mobileAutonomyJournalStepsTable.taskId, wf.taskId),
            eq(mobileAutonomyJournalStepsTable.idempotencyKey, step.idempotencyKey),
          ),
        )
        .limit(1);
      if (priorJournal && priorJournal.status === "completed") {
        await db
          .update(erenWorkflowStepsTable)
          .set({
            status: "completed",
            verificationStatus: priorJournal.verificationStatus ?? "REAL",
            verificationEvidence: priorJournal.resultSnapshot ?? {},
            completedAt: priorJournal.completedAt ?? new Date(),
            updatedAt: new Date(),
          })
          .where(eq(erenWorkflowStepsTable.id, step.id));
        continue;
      }
    }

    // 2. Action Safety & Parameter-Bound Approval Enforcement
    const stepApprovals = await listApprovalsForWorkflow(input.userId, wf.id);
    const matchingApproval = stepApprovals.find(
      (a) => a.stepId === step.id && a.status === "approved",
    );
    const safety = await enforceWorkflowActionSafety({
      userId: input.userId,
      workflowId: wf.id,
      stepId: step.id,
      actionName: step.actionName,
      capabilityId: step.capabilityId,
      params: step.actionParams ?? {},
      approvalId: matchingApproval?.id ?? null,
    });

    if (!safety.allowed) {
      if (
        safety.policyCode === "approval_required" ||
        safety.policyCode === "approval_param_mismatch"
      ) {
        const approvalRec = await createParameterBoundApproval({
          userId: input.userId,
          workflowId: wf.id,
          stepId: step.id,
          taskId: wf.taskId,
          actionName: step.actionName,
          capabilityId: step.capabilityId,
          params: step.actionParams ?? {},
          summary: `${step.title}: ${safety.blockedReason ?? "Explicit parameter-bound approval required."}`,
        });
        await db
          .update(erenWorkflowStepsTable)
          .set({
            status: "waiting_approval",
            paramsHash: safety.paramsHash,
            error: safety.blockedReason ?? null,
            updatedAt: new Date(),
          })
          .where(eq(erenWorkflowStepsTable.id, step.id));
        await db
          .update(erenWorkflowsTable)
          .set({
            status: "WAITING_FOR_APPROVAL",
            currentStepId: step.stepKey,
            approvalRequirements: [
              {
                approvalId: approvalRec.id,
                stepKey: step.stepKey,
                actionName: step.actionName,
                riskTier: step.riskTier,
                paramsHash: approvalRec.paramsHash,
                status: approvalRec.status,
                summary: approvalRec.summary,
              },
            ],
            updatedAt: new Date(),
          })
          .where(eq(erenWorkflowsTable.id, wf.id));
        if (wf.taskId) {
          await db
            .update(mobileAutonomyTasksTable)
            .set({
              status: "WAITING_FOR_APPROVAL",
              currentSubtask: step.title,
              pendingApproval: {
                id: approvalRec.id,
                approvalId: approvalRec.id,
                capabilityId: step.capabilityId ?? "workflow.action",
                action: step.actionName,
                executionChannel: step.channel,
                riskLevel: step.riskTier,
                riskTier: step.riskTier,
                summary: approvalRec.summary,
                actionDetails: approvalRec.canonicalParams,
                paramsHash: approvalRec.paramsHash,
                requestedAt: approvalRec.createdAt,
              },
              updatedAt: new Date(),
            })
            .where(eq(mobileAutonomyTasksTable.id, wf.taskId));
        }
        await appendTaskJournalAndEvent({
          taskId: wf.taskId,
          userId: input.userId,
          eventType: "approval_requested",
          message: `Waiting for parameter-bound approval on '${step.title}' (hash=${approvalRec.paramsHash.slice(0, 12)}).`,
          payload: {
            workflowId: wf.id,
            stepKey: step.stepKey,
            approvalId: approvalRec.id,
            paramsHash: approvalRec.paramsHash,
          },
        });
        return (await getWorkflowSnapshotForUser(input.userId, wf.id))!;
      }

      await db
        .update(erenWorkflowStepsTable)
        .set({
          status: "failed",
          error: safety.blockedReason ?? "Blocked by security policy.",
          updatedAt: new Date(),
        })
        .where(eq(erenWorkflowStepsTable.id, step.id));
      await db
        .update(erenWorkflowsTable)
        .set({
          status: "FAILED",
          failedSteps: [step.stepKey],
          updatedAt: new Date(),
        })
        .where(eq(erenWorkflowsTable.id, wf.id));
      if (wf.taskId) {
        await db
          .update(mobileAutonomyTasksTable)
          .set({
            status: "FAILED",
            error: safety.blockedReason ?? "Blocked by security policy.",
            updatedAt: new Date(),
          })
          .where(eq(mobileAutonomyTasksTable.id, wf.taskId));
      }
      return (await getWorkflowSnapshotForUser(input.userId, wf.id))!;
    }

    // 3. Model Routing Selection & Telemetry Record (respecting Gemma vs Gemini Flash-Lite vs Vision vs Advanced)
    const modelTaskType =
      step.stepKind === "compare_sources" || step.stepKind === "categorize_messages"
        ? "structured_analysis"
        : step.stepKind === "draft_content" || step.stepKind === "draft_reply"
          ? "summarization"
          : step.riskTier === "high"
            ? "high_stakes_planning"
            : "tool_orchestration";
    const modelDecision = selectModelForTask({
      taskType: modelTaskType,
      requiresBrowserInteraction:
        step.channel === "CLOUD_BROWSER" &&
        (step.stepKind === "form_fill" ||
          step.stepKind === "form_submit" ||
          step.stepKind === "navigate_research"),
      requiresStructuredOutput: true,
    });

    if (wf.taskId) {
      await recordModelRoutingDecision({
        taskId: wf.taskId,
        userId: input.userId,
        stepIndex: stepsExecuted,
        taskType: modelTaskType,
        decision: modelDecision,
        status: "selected",
      });
    }

    await db
      .update(erenWorkflowStepsTable)
      .set({
        status: "running",
        modelCategory: modelDecision.selectedCategory,
        modelUsed: modelDecision.selectedSpec.modelId,
        startedAt: step.startedAt ?? new Date(),
        updatedAt: new Date(),
      })
      .where(eq(erenWorkflowStepsTable.id, step.id));

    const planStep = parsePlan(wf.executionPlan ?? {}, wf.objective).steps.find(
      (ps) => ps.stepKey === step.stepKey,
    );
    const stepIsIdempotent =
      planStep?.isIdempotent ??
      !(
        step.riskTier === "high" ||
        ["publish_content", "send_message", "form_submit", "workspace_write"].includes(
          step.stepKind,
        )
      );

    // Record step entry in durable journal BEFORE execution
    if (wf.taskId) {
      await db
        .insert(mobileAutonomyJournalStepsTable)
        .values({
          id: crypto.randomUUID(),
          taskId: wf.taskId,
          userId: input.userId,
          executionId: wf.id,
          stepIndex: stepsExecuted,
          idempotencyKey: step.idempotencyKey,
          stepKind: step.stepKind,
          actionName: step.actionName,
          intentSummary: step.title,
          payloadHash: step.paramsHash,
          isIdempotent: stepIsIdempotent,
          status: "running",
          attemptCount: step.retryCount + 1,
          modelCategory: modelDecision.selectedCategory,
          modelUsed: modelDecision.selectedSpec.modelId,
          startedAt: new Date(),
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: [
            mobileAutonomyJournalStepsTable.taskId,
            mobileAutonomyJournalStepsTable.idempotencyKey,
          ],
          set: {
            status: "running",
            attemptCount: step.retryCount + 1,
            updatedAt: new Date(),
          },
        });
    }

    // 4. Execute step capability
    let stepOk = false;
    let stepVerificationClass: "REAL" | "FIXTURE" | "NOT_VERIFIED" = "REAL";
    let stepError: string | undefined;
    let evidenceUrls: string[] = [];
    const screenshotIds: string[] = [];
    let factsExtractedCount = 0;
    let externalResourceId: string | undefined;
    let domChanged = false;
    let urlAfter: string | undefined;
    let visibleTextAfter: string | undefined;
    let evidencePayload: Record<string, unknown> = {};

    try {
      const injectedErr = input.simulateStepFailureOnce?.[step.stepKey];
      if (injectedErr && step.retryCount === 0) {
        delete input.simulateStepFailureOnce?.[step.stepKey];
        throw new Error(injectedErr);
      }

      const params = step.actionParams ?? {};
      if (step.stepKind === "navigate_research" || step.stepKind === "extract_structured") {
        const url = typeof params.url === "string" ? params.url : "";
        if (url) {
          const res = await researchSourceWithCloudBrowser({
            userId: input.userId,
            projectId: wf.projectId,
            taskId: wf.taskId ?? wf.id,
            url,
            browserSessionId,
            policyOptions: input.browserPolicyOptions,
            browserManager: input.browserManager,
          });
          browserSessionId = res.browserSessionId;
          if (wf.taskId && browserSessionId) {
            await db
              .update(mobileAutonomyTasksTable)
              .set({ browserSessionId, updatedAt: new Date() })
              .where(eq(mobileAutonomyTasksTable.id, wf.taskId));
          }
          if (!res.ok || !res.source) {
            throw new Error(res.error || "Browser research failed.");
          }
          collectedSources.push(res.source);
          stepOk = true;
          stepVerificationClass = res.source.verificationStatus;
          evidenceUrls = [res.source.url];
          if (res.screenshotId) screenshotIds.push(res.screenshotId);
          factsExtractedCount = res.source.facts.length + res.source.headings.length;
          urlAfter = res.source.url;
          visibleTextAfter = res.source.excerpt;
          evidencePayload = {
            source: res.source,
            summary: `Extracted ${res.source.facts.length} structured facts from ${res.source.url}.`,
          };
        } else {
          stepOk = false;
          stepVerificationClass = "NOT_VERIFIED";
          visibleTextAfter =
            "No target URL was provided for navigate_research; supply a validated URL or execute Cloud Browser discovery first.";
          evidencePayload = { summary: visibleTextAfter };
          throw new Error(visibleTextAfter);
        }
      } else if (step.stepKind === "compare_sources") {
        const comp = compareResearchSources(collectedSources);
        contradictionsFound = comp.contradictions.length;
        outdatedWarningsCount = comp.outdatedWarnings.length;
        stepOk = comp.sourcesCount > 0;
        stepVerificationClass = comp.sources.some((s) => s.verificationStatus === "FIXTURE")
          ? "FIXTURE"
          : "REAL";
        evidenceUrls = comp.sources.map((s) => s.url);
        factsExtractedCount = comp.consensusFacts.length + comp.contradictions.length;
        visibleTextAfter = comp.summary;
        evidencePayload = { comparison: comp, summary: comp.summary };
      } else if (
        step.stepKind === "draft_content" ||
        step.stepKind === "prepare_calendar" ||
        step.stepKind === "preview_content"
      ) {
        const draft = prepareContentWorkflowArtifact({
          objective: wf.objective,
          platform:
            typeof params.platform === "string" ? params.platform : undefined,
          mediaUrls: Array.isArray(params.mediaUrls)
            ? (params.mediaUrls as string[])
            : undefined,
          scheduledFor:
            typeof params.scheduledFor === "string" ? params.scheduledFor : null,
        });
        generatedArtifacts.push({
          kind: "content_draft_preview",
          id: draft.draftId,
          summary: `${draft.title} (${draft.hashtags.join(" ")})`,
        });
        stepOk = true;
        stepVerificationClass = "REAL";
        factsExtractedCount = draft.calendarEntries.length;
        visibleTextAfter = draft.previewHtml;
        evidencePayload = {
          artifactKind: "content_draft_preview",
          artifactId: draft.draftId,
          draft,
          summary: `Prepared previewable draft '${draft.title}'.`,
        };
      } else if (
        step.stepKind === "categorize_messages" ||
        step.stepKind === "draft_reply"
      ) {
        const msgs = Array.isArray(params.messages)
          ? (params.messages as Array<{
              id?: string;
              from: string;
              subject: string;
              snippet: string;
            }>)
          : [
              {
                id: "msg-1",
                from: typeof params.to === "string" && params.to ? params.to : "contact@example.com",
                subject:
                  typeof params.subject === "string" && params.subject
                    ? params.subject
                    : wf.objective,
                snippet: "Please review and confirm timeline.",
              },
            ];
        const triage = categorizeAndDraftMessages({ messages: msgs });
        const draftId = `triage-${crypto.randomUUID().slice(0, 8)}`;
        generatedArtifacts.push({
          kind: "communication_triage",
          id: draftId,
          summary: triage.summary,
        });
        stepOk = true;
        stepVerificationClass = "REAL";
        factsExtractedCount = triage.totalMessages;
        visibleTextAfter = triage.summary;
        evidencePayload = {
          artifactKind: "communication_triage",
          artifactId: draftId,
          triage,
          summary: triage.summary,
        };
      } else if (step.stepKind === "send_message") {
        const wsRes = await executeGoogleWorkspaceWorkflowAction({
          userId: input.userId,
          action: "gmail_send",
          payload: params,
        });
        if (!wsRes.ok) throw new Error(wsRes.error || wsRes.summary);
        stepOk = true;
        stepVerificationClass = wsRes.verificationStatus;
        externalResourceId = wsRes.externalResourceId;
        visibleTextAfter = wsRes.summary;
        evidencePayload = {
          externalResourceId,
          data: wsRes.data ?? {},
          summary: wsRes.summary,
        };
      } else if (
        step.stepKind === "workspace_read" ||
        step.stepKind === "workspace_write"
      ) {
        const wsRes = await executeGoogleWorkspaceWorkflowAction({
          userId: input.userId,
          action: step.actionName,
          payload: params,
        });
        if (!wsRes.ok) throw new Error(wsRes.error || wsRes.summary);
        stepOk = true;
        stepVerificationClass = wsRes.verificationStatus;
        externalResourceId = wsRes.externalResourceId;
        visibleTextAfter = wsRes.summary;
        evidencePayload = {
          externalResourceId,
          data: wsRes.data ?? {},
          summary: wsRes.summary,
        };
      } else if (step.stepKind === "publish_content") {
        if (typeof params.targetUrl === "string" && params.targetUrl) {
          const manager = input.browserManager ?? defaultCloudBrowserManager;
          const existingDetail = browserSessionId
            ? await manager.getSessionDetail(input.userId, browserSessionId)
            : null;
          const activeSessionId =
            existingDetail?.session.id ??
            (
              await manager.openSession({
                userId: input.userId,
                projectId: wf.projectId,
                autonomyTaskId: wf.taskId ?? wf.id,
                policyOptions: input.browserPolicyOptions,
              })
            ).session.id;
          browserSessionId = activeSessionId;
          const brRes = await manager.executeAction(
            input.userId,
            activeSessionId,
            {
              action: "submit",
              selector:
                typeof params.selector === "string" ? params.selector : "button[type='submit']",
              approvedActionId: matchingApproval?.id,
              approvedParamsHash: matchingApproval?.paramsHash,
              bypassApprovalForTest: Boolean(matchingApproval),
            },
            {
              policyOptions: input.browserPolicyOptions,
            },
          );
          if (!brRes.ok) throw new Error(brRes.error || "Publish action failed.");
          stepOk = true;
          stepVerificationClass = brRes.verification.status;
          domChanged = brRes.verification.domChanged;
          urlAfter = brRes.url;
          visibleTextAfter = brRes.observation?.dom.visibleTextExcerpt;
          evidenceUrls = [brRes.url];
          evidencePayload = {
            urlAfter,
            domChanged,
            summary: brRes.verification.reason,
          };
        } else {
          externalResourceId = `pub-${crypto.randomUUID().slice(0, 10)}`;
          stepOk = true;
          stepVerificationClass = "FIXTURE";
          visibleTextAfter = `Published approved content (${externalResourceId}).`;
          evidencePayload = { externalResourceId, summary: visibleTextAfter };
        }
      } else if (step.stepKind === "form_fill" || step.stepKind === "form_submit") {
        const manager = input.browserManager ?? defaultCloudBrowserManager;
        const existingDetail = browserSessionId
          ? await manager.getSessionDetail(input.userId, browserSessionId)
          : null;
        browserSessionId =
          existingDetail?.session.id ??
          (
            await manager.openSession({
              userId: input.userId,
              projectId: wf.projectId,
              autonomyTaskId: wf.taskId ?? wf.id,
              policyOptions: input.browserPolicyOptions,
            })
          ).session.id;
        if (typeof params.url === "string" && params.url) {
          await manager.executeAction(
            input.userId,
            browserSessionId,
            { action: "navigate", url: params.url, observationMode: "dom_only" },
            { policyOptions: input.browserPolicyOptions },
          );
        }
        const formRes = await manager.executeAction(
          input.userId,
          browserSessionId,
          {
            action: step.stepKind === "form_submit" ? "submit" : "fill_form",
            selector:
              typeof params.selector === "string" ? params.selector : undefined,
            target: typeof params.target === "string" ? params.target : undefined,
            fields: Array.isArray(params.fields)
              ? (params.fields as Array<{
                  selector?: string;
                  target?: string;
                  text?: string;
                  value?: string;
                }>)
              : undefined,
            submitAfter: Boolean(params.submitAfter),
            approvedActionId: matchingApproval?.id,
            approvedParamsHash: matchingApproval?.paramsHash,
            bypassApprovalForTest: Boolean(matchingApproval),
            verify: {
              requireDomChange: params.requireDomChange === true,
              expectedText:
                typeof params.expectedText === "string"
                  ? params.expectedText
                  : undefined,
              expectedUrlIncludes:
                typeof params.expectedUrlIncludes === "string"
                  ? params.expectedUrlIncludes
                  : undefined,
            },
          },
          {
            policyOptions: input.browserPolicyOptions,
          },
        );
        if (!formRes.ok || !formRes.verification.verified) {
          throw new Error(formRes.error || formRes.verification.reason);
        }
        stepOk = true;
        stepVerificationClass = formRes.verification.status;
        domChanged = formRes.verification.domChanged;
        urlAfter = formRes.url;
        visibleTextAfter = formRes.observation?.dom.visibleTextExcerpt;
        evidenceUrls = [formRes.url];
        if (formRes.observation?.screenshotId) {
          screenshotIds.push(formRes.observation.screenshotId);
        }
        evidencePayload = {
          urlAfter,
          domChanged,
          verification: formRes.verification,
          summary: formRes.verification.reason,
        };
      } else if (step.stepKind === "mcp_call") {
        const mcpServerId =
          typeof params.serverId === "string" && params.serverId.trim()
            ? params.serverId.trim()
            : undefined;
        const mcpToolName =
          typeof params.toolName === "string" && params.toolName.trim()
            ? params.toolName.trim()
            : step.actionName;
        const mcpArgs =
          params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
            ? (params.arguments as Record<string, unknown>)
            : Object.fromEntries(
                Object.entries(params).filter(
                  ([k]) =>
                    k !== "serverId" &&
                    k !== "toolName" &&
                    k !== "capabilityId" &&
                    k !== "arguments",
                ),
              );
        const mcpRes = await executeMcpToolForUser({
          userId: input.userId,
          serverId: mcpServerId,
          capabilityId: step.capabilityId || undefined,
          toolName: mcpToolName,
          arguments: mcpArgs,
          policy: input.mcpPolicyOptions,
        });
        if (!mcpRes.ok || mcpRes.isError) {
          throw new Error(mcpRes.error || mcpRes.rawText || "MCP tool execution failed.");
        }
        stepOk = true;
        stepVerificationClass = "REAL";
        externalResourceId = mcpRes.auditId;
        visibleTextAfter = mcpRes.framedOutput;
        factsExtractedCount = mcpRes.contentItems.length || (mcpRes.rawText ? 1 : 0);
        evidencePayload = {
          mcpServerId: mcpRes.serverId,
          mcpServerSlug: mcpRes.serverSlug,
          mcpToolName: mcpRes.toolName,
          capabilityId: mcpRes.capabilityId,
          schemaHash: mcpRes.schemaHash,
          auditId: mcpRes.auditId,
          externalResourceId: mcpRes.auditId,
          framedOutput: mcpRes.framedOutput,
          structuredContent: mcpRes.structuredContent,
          summary: `Executed MCP tool '${mcpRes.serverSlug}.${mcpRes.toolName}' (${mcpRes.durationMs}ms).`,
        };
      } else {
        // verify_outcome or generic step
        stepOk = true;
        stepVerificationClass =
          collectedSources.length > 0 || Boolean(browserSessionId) ? "REAL" : "FIXTURE";
        evidenceUrls = collectedSources.map((s) => s.url);
        visibleTextAfter = `Verified ${collectedSources.length} source(s) and ${generatedArtifacts.length} artifact(s).`;
        evidencePayload = {
          summary: visibleTextAfter,
          evidenceUrls,
        };
      }
    } catch (err) {
      stepOk = false;
      stepError = err instanceof Error ? err.message : String(err);
    }

    const verificationResult = verifyWorkflowStepOutcome({
      stepKey: step.stepKey,
      title: step.title,
      successCriteria: Array.isArray(step.successCriteria)
        ? (step.successCriteria as unknown as StepSuccessCriterion[])
        : [],
      executionOk: stepOk,
      classification: stepVerificationClass,
      evidenceUrls,
      screenshotIds,
      factsExtractedCount,
      externalResourceId,
      domChanged,
      urlAfter,
      visibleTextAfter,
      approvalVerified:
        step.riskTier === "high" ? safety.policyCode === "approval_valid" : true,
      modelUsed: modelDecision.selectedSpec.modelId,
      modelCategory: modelDecision.selectedCategory,
      error: stepError,
    });

    if (verificationResult.verified) {
      await db
        .update(erenWorkflowStepsTable)
        .set({
          status: "completed",
          verificationStatus: verificationResult.classification,
          verificationEvidence: evidencePayload,
          error: null,
          completedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(erenWorkflowStepsTable.id, step.id));
      if (wf.taskId) {
        await db
          .update(mobileAutonomyJournalStepsTable)
          .set({
            status: "completed",
            verificationStatus: verificationResult.classification,
            resultSnapshot: evidencePayload,
            completedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(mobileAutonomyJournalStepsTable.taskId, wf.taskId),
              eq(mobileAutonomyJournalStepsTable.idempotencyKey, step.idempotencyKey),
            ),
          );
      }
      await appendTaskJournalAndEvent({
        taskId: wf.taskId,
        userId: input.userId,
        eventType: "workflow_step_completed",
        message: `Verified step '${step.title}' (${verificationResult.classification}).`,
        payload: {
          workflowId: wf.id,
          stepKey: step.stepKey,
          classification: verificationResult.classification,
        },
        checkpointLabel: `step:${step.stepKey}`,
        checkpointSnapshot: {
          workflowId: wf.id,
          lastCompletedStep: step.stepKey,
          evidencePayload,
        },
      });
    } else {
      const nextRetry = step.retryCount + 1;
      const canRetry = stepIsIdempotent && nextRetry <= step.maxRetries;
      await db
        .update(erenWorkflowStepsTable)
        .set({
          status: canRetry ? "pending" : "failed",
          retryCount: nextRetry,
          verificationStatus: "NOT_VERIFIED",
          error: verificationResult.error ?? "Verification failed.",
          updatedAt: new Date(),
        })
        .where(eq(erenWorkflowStepsTable.id, step.id));
      if (wf.taskId) {
        await db
          .update(mobileAutonomyJournalStepsTable)
          .set({
            status: canRetry ? "retry_pending" : "failed",
            attemptCount: nextRetry,
            error: verificationResult.error ?? "Verification failed.",
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(mobileAutonomyJournalStepsTable.taskId, wf.taskId),
              eq(mobileAutonomyJournalStepsTable.idempotencyKey, step.idempotencyKey),
            ),
          );
      }
      if (!canRetry) {
        await db
          .update(erenWorkflowsTable)
          .set({
            status: "FAILED",
            failedSteps: [step.stepKey],
            updatedAt: new Date(),
          })
          .where(eq(erenWorkflowsTable.id, wf.id));
        if (wf.taskId) {
          await db
            .update(mobileAutonomyTasksTable)
            .set({
              status: "FAILED",
              error: verificationResult.error ?? "Step verification failed.",
              updatedAt: new Date(),
            })
            .where(eq(mobileAutonomyTasksTable.id, wf.taskId));
        }
        break;
      }
    }
  }

  // Recompute workflow summary & final structured evidence report
  const finalSteps = await db
    .select()
    .from(erenWorkflowStepsTable)
    .where(eq(erenWorkflowStepsTable.workflowId, wf.id))
    .orderBy(asc(erenWorkflowStepsTable.createdAt));

  const completedKeys = finalSteps
    .filter((s) => s.status === "completed")
    .map((s) => s.stepKey);
  const pendingKeys = finalSteps
    .filter((s) => s.status === "pending" || s.status === "waiting_approval")
    .map((s) => s.stepKey);
  const failedKeys = finalSteps
    .filter((s) => s.status === "failed")
    .map((s) => s.stepKey);

  const [freshWf] = await db
    .select()
    .from(erenWorkflowsTable)
    .where(eq(erenWorkflowsTable.id, wf.id))
    .limit(1);

  let finalStatus: MobileAutonomyTaskStatus = freshWf?.status ?? "RUNNING";
  if (
    finalStatus !== "PAUSED" &&
    finalStatus !== "CANCELLED" &&
    finalStatus !== "WAITING_FOR_APPROVAL"
  ) {
    if (failedKeys.length > 0) {
      finalStatus = "FAILED";
    } else if (pendingKeys.length === 0 && completedKeys.length === finalSteps.length) {
      finalStatus = "COMPLETED";
    } else {
      finalStatus = "CHECKPOINTED";
    }
  }

  const approvals = await listApprovalsForWorkflow(input.userId, wf.id);
  const modelDecisions = wf.taskId
    ? await db
        .select()
        .from(mobileAutonomyModelDecisionsTable)
        .where(eq(mobileAutonomyModelDecisionsTable.taskId, wf.taskId))
    : [];

  const verifications: WorkflowStepVerificationResult[] = finalSteps.map((s) => ({
    stepKey: s.stepKey,
    title: s.title,
    status: s.status as WorkflowStepStatus,
    verified: s.status === "completed",
    classification:
      (s.verificationStatus as "REAL" | "FIXTURE" | "NOT_VERIFIED") ?? "NOT_VERIFIED",
    checks: [],
    evidenceUrls:
      s.verificationEvidence &&
      typeof s.verificationEvidence.source === "object" &&
      s.verificationEvidence.source
        ? [String((s.verificationEvidence.source as Record<string, unknown>).url ?? "")]
            .filter(Boolean)
        : typeof s.verificationEvidence?.urlAfter === "string"
          ? [s.verificationEvidence.urlAfter]
          : [],
    screenshotIds: [],
    modelUsed: s.modelUsed ?? undefined,
    modelCategory: s.modelCategory ?? undefined,
    error: s.error ?? undefined,
  }));

  const report = buildWorkflowExecutionReport({
    workflowId: wf.id,
    taskId: wf.taskId ?? null,
    objective: wf.objective,
    status: finalStatus,
    stepVerifications: verifications,
    approvals,
    artifacts: generatedArtifacts,
    contradictionsFound,
    outdatedWarningsCount,
    modelDecisions,
  });

  if (finalStatus === "COMPLETED" && !report.verifiedCompleted) {
    finalStatus = "FAILED";
  }

  await db
    .update(erenWorkflowsTable)
    .set({
      status: finalStatus,
      currentStepId: pendingKeys[0] ?? null,
      completedSteps: completedKeys,
      pendingSteps: pendingKeys,
      failedSteps: failedKeys,
      verificationResults: verifications as unknown as Array<Record<string, unknown>>,
      evidenceReport: report as unknown as Record<string, unknown>,
      updatedAt: new Date(),
    })
    .where(eq(erenWorkflowsTable.id, wf.id));

  if (wf.taskId) {
    await db
      .update(mobileAutonomyTasksTable)
      .set({
        status: finalStatus,
        currentSubtask: pendingKeys[0] ?? null,
        steps: finalSteps.map((s) => ({
          id: s.stepKey,
          title: s.title,
          capabilityId: s.capabilityId ?? "workflow",
          executionChannel: s.channel,
          status:
            s.status === "waiting_approval"
              ? "waiting_approval"
              : s.status === "completed"
                ? "completed"
                : s.status === "failed"
                  ? "failed"
                  : "pending",
          requiresApproval: s.riskTier === "high",
          isIdempotent: !["publish_content", "send_message", "form_submit", "workspace_write"].includes(s.stepKind),
          modelCategory: s.modelCategory ?? undefined,
          modelUsed: s.modelUsed ?? undefined,
          paramsHash: s.paramsHash,
        })),
        verificationReport: {
          outcome: report.verificationOutcome,
          verifiedAt: report.generatedAt,
          summary: report.summary,
          checks: verifications.map((v) => ({
            name: v.stepKey,
            passed: v.verified,
            classification: v.classification,
            detail: v.error || v.title,
          })),
          uncertainties:
            report.contradictionsFound > 0
              ? [`${report.contradictionsFound} source contradiction(s) detected.`]
              : [],
        },
        resultSummary: report.summary,
        completedAt: finalStatus === "COMPLETED" ? new Date() : null,
        updatedAt: new Date(),
      })
      .where(eq(mobileAutonomyTasksTable.id, wf.taskId));
  }

  if (finalStatus === "COMPLETED") {
    const wfProjectId = wf.projectId || "default";
    await Promise.race([
      Promise.allSettled([
        extractMemoriesAfterWorkflow({
          userId: input.userId,
          projectId: wfProjectId,
          workflowId: wf.id,
          objective: wf.objective,
          summary: report.summary,
          completedSteps: finalSteps
            .filter((s) => s.status === "completed")
            .map((s) => s.title),
        }),
        updateProjectSnapshotFromExecution({
          userId: input.userId,
          projectId: wfProjectId,
          summary: report.summary,
          completedStepTitles: finalSteps
            .filter((s) => s.status === "completed")
            .map((s) => s.title),
          pendingStepTitles: finalSteps
            .filter((s) => s.status === "pending" || s.status === "waiting_approval")
            .map((s) => s.title),
          failedStepTitles: finalSteps
            .filter((s) => s.status === "failed")
            .map((s) => s.title),
          verificationStatus: report.verifiedCompleted ? "REAL" : "NOT_VERIFIED",
          verificationSummary: report.summary.slice(0, 220),
          sourceWorkflowId: wf.id,
          sourceTimestamp: new Date(),
        }),
      ]),
      new Promise((resolve) => setTimeout(resolve, 1500)),
    ]).catch(() => {});
  }

  return (await getWorkflowSnapshotForUser(input.userId, wf.id))!;
}

export async function pauseWorkflowExecution(
  userId: string,
  workflowId: string,
): Promise<WorkflowStateSnapshot> {
  const [wf] = await db
    .select()
    .from(erenWorkflowsTable)
    .where(
      and(
        eq(erenWorkflowsTable.id, workflowId),
        eq(erenWorkflowsTable.userId, userId),
      ),
    )
    .limit(1);
  if (!wf) throw new Error("Workflow not found.");
  await db
    .update(erenWorkflowsTable)
    .set({ status: "PAUSED", updatedAt: new Date() })
    .where(eq(erenWorkflowsTable.id, wf.id));
  if (wf.taskId) {
    await db
      .update(mobileAutonomyTasksTable)
      .set({ status: "PAUSED", pausedAt: new Date(), updatedAt: new Date() })
      .where(eq(mobileAutonomyTasksTable.id, wf.taskId));
  }
  await appendTaskJournalAndEvent({
    taskId: wf.taskId,
    userId,
    eventType: "workflow_paused",
    message: "Workflow paused at durable checkpoint.",
    checkpointLabel: "workflow_paused",
    checkpointSnapshot: { workflowId: wf.id, currentStepId: wf.currentStepId },
  });
  return (await getWorkflowSnapshotForUser(userId, wf.id))!;
}

export async function resumeWorkflowExecution(input: {
  userId: string;
  workflowId: string;
  browserPolicyOptions?: CloudBrowserPolicyOptions;
  browserManager?: CloudBrowserSessionManager;
  mcpPolicyOptions?: McpTransportPolicyOptions;
}): Promise<WorkflowStateSnapshot> {
  const [wf] = await db
    .select()
    .from(erenWorkflowsTable)
    .where(
      and(
        eq(erenWorkflowsTable.id, input.workflowId),
        eq(erenWorkflowsTable.userId, input.userId),
      ),
    )
    .limit(1);
  if (!wf) throw new Error("Workflow not found.");
  await db
    .update(erenWorkflowsTable)
    .set({ status: "RUNNING", updatedAt: new Date() })
    .where(eq(erenWorkflowsTable.id, wf.id));
  if (wf.taskId) {
    await db
      .update(mobileAutonomyTasksTable)
      .set({ status: "RUNNING", updatedAt: new Date() })
      .where(eq(mobileAutonomyTasksTable.id, wf.taskId));
  }
  await appendTaskJournalAndEvent({
    taskId: wf.taskId,
    userId: input.userId,
    eventType: "workflow_resumed",
    message: "Resumed workflow from last durable checkpoint.",
  });
  return advanceWorkflowExecution({
    userId: input.userId,
    workflowId: wf.id,
    browserPolicyOptions: input.browserPolicyOptions,
    browserManager: input.browserManager,
    mcpPolicyOptions: input.mcpPolicyOptions,
  });
}

export async function cancelWorkflowExecution(
  userId: string,
  workflowId: string,
): Promise<WorkflowStateSnapshot> {
  const [wf] = await db
    .select()
    .from(erenWorkflowsTable)
    .where(
      and(
        eq(erenWorkflowsTable.id, workflowId),
        eq(erenWorkflowsTable.userId, userId),
      ),
    )
    .limit(1);
  if (!wf) throw new Error("Workflow not found.");
  await db
    .update(erenWorkflowsTable)
    .set({ status: "CANCELLED", updatedAt: new Date() })
    .where(eq(erenWorkflowsTable.id, wf.id));
  if (wf.taskId) {
    await db
      .update(mobileAutonomyTasksTable)
      .set({ status: "CANCELLED", updatedAt: new Date() })
      .where(eq(mobileAutonomyTasksTable.id, wf.taskId));
  }
  return (await getWorkflowSnapshotForUser(userId, wf.id))!;
}

export async function recoverWorkflowAfterCrash(input: {
  userId: string;
  workflowId: string;
  browserPolicyOptions?: CloudBrowserPolicyOptions;
  browserManager?: CloudBrowserSessionManager;
  mcpPolicyOptions?: McpTransportPolicyOptions;
}): Promise<WorkflowStateSnapshot> {
  const [wf] = await db
    .select()
    .from(erenWorkflowsTable)
    .where(
      and(
        eq(erenWorkflowsTable.id, input.workflowId),
        eq(erenWorkflowsTable.userId, input.userId),
      ),
    )
    .limit(1);
  if (!wf) throw new Error("Workflow not found.");

  // Reset any in-flight 'running' steps back to 'pending' so journal/idempotency logic cleanly resumes
  const steps = await db
    .select()
    .from(erenWorkflowStepsTable)
    .where(eq(erenWorkflowStepsTable.workflowId, wf.id));
  for (const s of steps) {
    if (s.status === "running") {
      await db
        .update(erenWorkflowStepsTable)
        .set({ status: "pending", updatedAt: new Date() })
        .where(eq(erenWorkflowStepsTable.id, s.id));
    }
  }

  const prevRec = (wf.recoveryState ?? {}) as Record<string, unknown>;
  const recoveryCount = Number(prevRec.recoveryCount ?? 0) + 1;
  await db
    .update(erenWorkflowsTable)
    .set({
      status: "RECOVERY_PENDING",
      recoveryState: {
        ...prevRec,
        recoveryCount,
        lastRecoveredAt: new Date().toISOString(),
      },
      updatedAt: new Date(),
    })
    .where(eq(erenWorkflowsTable.id, wf.id));

  await appendTaskJournalAndEvent({
    taskId: wf.taskId,
    userId: input.userId,
    eventType: "workflow_crash_recovery",
    message: `Recovered workflow after interruption (recoveryCount=${recoveryCount}); continuing from durable journal.`,
    checkpointLabel: `recovery:${recoveryCount}`,
    checkpointSnapshot: { workflowId: wf.id, recoveryCount },
  });

  return advanceWorkflowExecution({
    userId: input.userId,
    workflowId: wf.id,
    browserPolicyOptions: input.browserPolicyOptions,
    browserManager: input.browserManager,
    mcpPolicyOptions: input.mcpPolicyOptions,
  });
}

export async function decideWorkflowApprovalAndAdvance(input: {
  userId: string;
  approvalId: string;
  decision: "approved" | "rejected";
  note?: string;
  expectedParamsHash?: string;
  browserPolicyOptions?: CloudBrowserPolicyOptions;
  browserManager?: CloudBrowserSessionManager;
  mcpPolicyOptions?: McpTransportPolicyOptions;
}): Promise<{
  approval: Awaited<ReturnType<typeof decideParameterBoundApproval>>;
  workflow: WorkflowStateSnapshot | null;
}> {
  const approval = await decideParameterBoundApproval({
    approvalId: input.approvalId,
    userId: input.userId,
    decision: input.decision,
    note: input.note,
    expectedParamsHash: input.expectedParamsHash,
  });

  if (!approval.workflowId) {
    return { approval, workflow: null };
  }

  if (approval.decisionNote && approval.status === "rejected" && approval.stepId) {
    await db
      .update(erenWorkflowStepsTable)
      .set({
        status: "failed",
        error: `Rejected by user: ${approval.decisionNote}`,
        updatedAt: new Date(),
      })
      .where(eq(erenWorkflowStepsTable.id, approval.stepId));
  } else if (approval.status === "approved" && approval.stepId) {
    await db
      .update(erenWorkflowStepsTable)
      .set({
        status: "pending",
        error: null,
        updatedAt: new Date(),
      })
      .where(eq(erenWorkflowStepsTable.id, approval.stepId));
    await db
      .update(erenWorkflowsTable)
      .set({ status: "RUNNING", updatedAt: new Date() })
      .where(eq(erenWorkflowsTable.id, approval.workflowId));
  }

  if (approval.status === "rejected") {
    await db
      .update(erenWorkflowsTable)
      .set({
        status: "CANCELLED",
        updatedAt: new Date(),
      })
      .where(eq(erenWorkflowsTable.id, approval.workflowId));
    const snap = await getWorkflowSnapshotForUser(input.userId, approval.workflowId);
    return { approval, workflow: snap };
  }

  const workflow = await advanceWorkflowExecution({
    userId: input.userId,
    workflowId: approval.workflowId,
    browserPolicyOptions: input.browserPolicyOptions,
    browserManager: input.browserManager,
    mcpPolicyOptions: input.mcpPolicyOptions,
  });
  return { approval, workflow };
}
