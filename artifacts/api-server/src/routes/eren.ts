import { Router, type IRouter, type Request, type Response } from "express";
import { randomUUID } from "node:crypto";
import { and, desc, eq } from "@workspace/db";
import { chatConversationsTable, db } from "@workspace/db";
import {
  acknowledgeErenSessionPopupLifecycle,
  answerErenSession,
  cancelErenSession,
  computeErenPromptHash,
  ErenError,
  getErenSession,
  getPopupRequestStatusForUser,
  listErenSessions,
  lookupPersistedClientSession,
  lookupRecentConvPromptSession,
  pauseErenSession,
  persistErenSession,
  resolveErenSessionPopup,
  resumeErenSession,
  startErenSession,
  subscribeErenSessionEvents,
  undoErenSession,
  queueErenSteer,
  acquireProjectLock,
  releaseProjectLock,
} from "../eren/eren-service";
import { getErenLiveStatusSnapshot } from "../eren/popup-orchestrator";
import type { ErenPopupResolution, ErenSessionState } from "../eren/eren-types";
import { evaluateErenExecutionGate } from "../eren/intent";
import {
  checkProcessHealth,
  runCommand,
  startProcessWithPort,
  readProcessLogs,
  stopProcess,
  stopProcessesForProject,
  getRunningProcessForProject,
  getRunningProcessesForProject,
  isShellTerminalMode,
  getTerminalMode,
} from "../eren/eren-terminal";
import {
  applyPreviewSecurityHeaders,
  getErenPreviewProjectInfo,
  issuePreviewTokenForUser,
  listPreviewWorkspaceTree,
  readPreviewWorkspaceFileText,
  serveErenPreviewRequest,
  subscribeErenPreviewEvents,
} from "../eren/eren-preview";
import {
  canReadWorkspace,
  canWriteWorkspace,
  resolveWorkspaceAccess,
} from "../ruflo/phase13-governance";
import { getFreeCodingModel } from "@workspace/api-zod";
import { EREN_DEFAULT_MODEL, type ErenFollowUpContextTurn } from "../eren/eren-types";
import { redactSecrets, redactSecretsInObject } from "../lib/redact-secrets";
import {
  createMobileAutonomyTask,
  getMobileAutonomyTaskDetail,
} from "../mobile-autonomy";
import {
  advanceWorkflowExecution,
  createAutonomousWorkflow,
} from "../eren/workflows/workflow-orchestrator";
import type { WorkflowDomain } from "../eren/workflows/types";
import { getApprovedModel } from "../ai/model-registry";
import { parseProviderPrefixedModelId } from "../ai/provider-manager";
import { listOwnerKeys } from "../keys/key-vault-service";
import {
  cancelDeepWorkRunForUser,
  getDeepWorkReportForUser,
  getDeepWorkRunDetailForUser,
  listDeepWorkRunsForUser,
  pauseDeepWorkRunForUser,
  resolveDeepWorkApprovalForUser,
  resumeDeepWorkRunForUser,
  subscribeDeepWorkRunEventsForUser,
  updateDeepWorkBudgetForUser,
} from "../eren/deepwork";

const router: IRouter = Router();

function requireUserId(req: Request, res: Response): string | null {
  const userId = req.authUser?.id;
  if (!userId) {
    res.status(401).json({ error: "Authenticated user required." });
    return null;
  }
  return userId;
}

async function isSupportedUniversalModel(
  trimmed: string,
  ownerId: string,
): Promise<{ ok: true; model: string } | { ok: false; error: string }> {
  const freeSpec = getFreeCodingModel(trimmed);
  if (freeSpec) {
    return { ok: true, model: freeSpec.id };
  }

  const prefixed = parseProviderPrefixedModelId(trimmed);
  if (prefixed) {
    return { ok: true, model: `${prefixed.provider}::${prefixed.rawModelId}` };
  }

  const approved = getApprovedModel(trimmed);
  if (approved && approved.provider !== "antigravity") {
    return { ok: true, model: approved.id };
  }

  const ownerKeys = await listOwnerKeys(ownerId).catch(() => []);
  for (const key of ownerKeys) {
    if (key.status === "disabled" || key.status === "revoked") continue;
    if (key.availableModels?.some((m) => m.id === trimmed)) {
      return { ok: true, model: `${key.provider}::${trimmed}` };
    }
  }

  return {
    ok: false,
    error: `Model '${trimmed}' is not in the approved AI model registry or your active discovered provider models.`,
  };
}

async function resolveRequestedErenModel(
  raw: unknown,
  ownerId: string,
): Promise<{ ok: true; model: string } | { ok: false; error: string }> {
  if (raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "")) {
    return { ok: true, model: EREN_DEFAULT_MODEL };
  }
  if (typeof raw !== "string") {
    return { ok: false, error: "Invalid model parameter: expected a string model ID." };
  }
  return isSupportedUniversalModel(raw.trim(), ownerId);
}

type RouteStartOutcome = {
  session: ErenSessionState;
  conversationId: string;
  turnOrder: number;
};

const routeInFlightStarts = new Map<string, Promise<RouteStartOutcome>>();

// POST /api/eren/sessions -> 202 with session id immediately (or 200 on idempotent replay)
router.post("/eren/sessions", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  try {
    const projectId =
      typeof req.body?.projectId === "string" && req.body.projectId.trim()
        ? req.body.projectId.trim()
        : "default";
    const task =
      typeof req.body?.task === "string" && req.body.task.trim()
        ? req.body.task.trim()
        : typeof req.body?.goal === "string"
          ? req.body.goal.trim()
          : "";
    const resolvedModel = await resolveRequestedErenModel(req.body?.model, userId);
    if (!resolvedModel.ok) {
      res.status(400).json({ error: resolvedModel.error, code: "invalid_model" });
      return;
    }
    const model = resolvedModel.model;
    const rawSelectedModelId =
      typeof req.body?.selectedModelId === "string" && req.body.selectedModelId.trim()
        ? req.body.selectedModelId.trim()
        : undefined;
    const resolvedSelectedModel = rawSelectedModelId
      ? await isSupportedUniversalModel(rawSelectedModelId, userId)
      : null;
    const selectedDeepWorkModelId =
      resolvedSelectedModel && resolvedSelectedModel.ok
        ? resolvedSelectedModel.model
        : undefined;
    const clientRequestId =
      typeof req.body?.clientRequestId === "string" &&
      req.body.clientRequestId.trim()
        ? req.body.clientRequestId.trim()
        : undefined;
    const rawConversationId =
      typeof req.body?.conversationId === "string" && req.body.conversationId.trim()
        ? req.body.conversationId.trim()
        : undefined;

    if (!task) {
      res.status(400).json({ error: "task (or goal) is required." });
      return;
    }

    const access = await resolveWorkspaceAccess(userId, projectId);
    if (!access) {
      res.status(404).json({ error: "Workspace project not found.", code: "workspace_not_found" });
      return;
    }
    if (!canWriteWorkspace(access.role)) {
      res.status(403).json({ error: "Your workspace role is read-only.", code: "workspace_forbidden" });
      return;
    }

    const promptHash = computeErenPromptHash(task);
    const clientFlightKey = clientRequestId ? `cid:${userId}:${clientRequestId}` : undefined;
    const convPromptFlightKey = rawConversationId
      ? `cp:${userId}:${rawConversationId}:${promptHash}`
      : undefined;

    // Synchronously join any in-flight POST for the same clientRequestId or (conversationId, promptHash)
    const inFlight =
      (clientFlightKey ? routeInFlightStarts.get(clientFlightKey) : undefined) ??
      (convPromptFlightKey ? routeInFlightStarts.get(convPromptFlightKey) : undefined);

    if (inFlight) {
      try {
        const resolved = await inFlight;
        res.status(200).json({
          sessionId: resolved.session.id,
          id: resolved.session.id,
          conversationId: resolved.conversationId,
          turnOrder: resolved.turnOrder,
          status: resolved.session.status,
          deduplicated: true,
          replayed: true,
          clientRequestId,
          session: resolved.session,
        });
        return;
      } catch {
        // Fall through if the prior flight errored before creating a session.
      }
    }

    let resolveFlight!: (val: RouteStartOutcome) => void;
    let rejectFlight!: (err: unknown) => void;
    const flightPromise = new Promise<RouteStartOutcome>((resolve, reject) => {
      resolveFlight = resolve;
      rejectFlight = reject;
    });
    // Avoid unhandled rejections if no secondary waiter attached.
    flightPromise.catch(() => undefined);

    if (clientFlightKey) routeInFlightStarts.set(clientFlightKey, flightPromise);
    if (convPromptFlightKey) routeInFlightStarts.set(convPromptFlightKey, flightPromise);

    let conversationLockKey: string | undefined;
    let lockConvId: string | undefined;

    try {
      // Idempotency FIRST: check persisted/memory clientRequestId, then 5s (conversationId, promptHash) fallback
      if (clientRequestId) {
        const existing = await lookupPersistedClientSession(userId, clientRequestId);
        if (existing) {
          const session = await getErenSession(userId, existing.sessionId);
          if (session) {
            const outcome: RouteStartOutcome = {
              session,
              conversationId: session.conversationId ?? rawConversationId ?? session.id,
              turnOrder: session.turnOrder ?? 1,
            };
            resolveFlight(outcome);
            res.status(200).json({
              sessionId: session.id,
              id: session.id,
              conversationId: outcome.conversationId,
              turnOrder: outcome.turnOrder,
              status: session.status,
              deduplicated: true,
              replayed: true,
              clientRequestId,
              session,
            });
            return;
          }
        }
      }

      if (rawConversationId) {
        const recent = await lookupRecentConvPromptSession(userId, rawConversationId, promptHash);
        if (recent) {
          const session = await getErenSession(userId, recent.sessionId);
          if (session) {
            const outcome: RouteStartOutcome = {
              session,
              conversationId: session.conversationId ?? rawConversationId,
              turnOrder: session.turnOrder ?? 1,
            };
            resolveFlight(outcome);
            res.status(200).json({
              sessionId: session.id,
              id: session.id,
              conversationId: outcome.conversationId,
              turnOrder: outcome.turnOrder,
              status: session.status,
              deduplicated: true,
              replayed: true,
              clientRequestId,
              session,
            });
            return;
          }
        }
      }

      const conversationId = rawConversationId || randomUUID();
      const priorTurns: ErenFollowUpContextTurn[] = [];
      const priorDismissedKeys = new Set<string>();
      let turnOrder = 1;

      if (rawConversationId) {
        const allSessions = await listErenSessions(userId, projectId);
        const convSessions = allSessions
          .filter((s) => s.conversationId === conversationId)
          .sort((a, b) => (a.turnOrder ?? 0) - (b.turnOrder ?? 0));
        turnOrder = convSessions.length + 1;
        for (const s of convSessions) {
          priorTurns.push({
            order: s.turnOrder ?? priorTurns.length + 1,
            prompt: s.task,
            summary: s.summary,
            changedFiles: s.changedFiles.map((cf) => cf.path),
          });
          for (const key of s.dismissedPopupKeys ?? []) {
            priorDismissedKeys.add(key);
          }
        }
      }

      // Per-conversation run lock prevents conflicting turns on the same conversation
      // while permitting independent clientRequestIds across separate conversations.
      conversationLockKey = `${projectId}:${conversationId}`;
      lockConvId = conversationId;
      const lockAcquired = acquireProjectLock(conversationLockKey, conversationId);
      if (!lockAcquired) {
        rejectFlight(new Error("conversation_locked"));
        res.status(409).json({
          error: "A run is already in progress in this conversation. Please wait for it to complete.",
          code: "project_locked",
        });
        return;
      }

      const allowModelFallback = req.body?.allowModelFallback !== false;
      const taskEffortOverride =
        req.body?.taskEffortOverride === "conversation" ||
        req.body?.taskEffortOverride === "small_execution" ||
        req.body?.taskEffortOverride === "standard_engineering" ||
        req.body?.taskEffortOverride === "deep_engineering" ||
        req.body?.taskEffortOverride === "long_horizon_engineering"
          ? req.body.taskEffortOverride
          : undefined;
      const strictQualityGate = req.body?.strictQualityGate === true ? true : undefined;

      const startedResult = await startErenSession({
        ownerId: userId,
        projectId,
        conversationId,
        turnOrder,
        task,
        model,
        selectedDeepWorkModelId,
        priorTurns,
        priorDismissedPopupKeys: Array.from(priorDismissedKeys),
        clientRequestId,
        config: {
          enableModelRouting: allowModelFallback,
          allowModelFallback,
          ...(allowModelFallback ? {} : { allowModelEscalation: false }),
          ...(taskEffortOverride ? { taskEffortOverride } : {}),
          ...(strictQualityGate !== undefined ? { strictQualityGate } : {}),
        },
      });

      const {
        session,
        deduplicated,
        conversationId: resolvedConversationId,
        turnOrder: resolvedTurnOrder,
      } = startedResult;

      resolveFlight({
        session,
        conversationId: resolvedConversationId,
        turnOrder: resolvedTurnOrder,
      });

      if (deduplicated) {
        if (resolvedConversationId !== conversationId) {
          releaseProjectLock(conversationLockKey, conversationId);
        }
        res.status(200).json({
          sessionId: session.id,
          id: session.id,
          conversationId: resolvedConversationId,
          turnOrder: resolvedTurnOrder,
          status: session.status,
          deduplicated: true,
          replayed: true,
          clientRequestId,
          session,
        });
        return;
      }

      await db
        .insert(chatConversationsTable)
        .values({
          id: resolvedConversationId,
          ownerId: userId,
          projectId,
          mode: "eren",
          title: task.slice(0, 100),
          modelId: model,
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: chatConversationsTable.id,
          set: {
            updatedAt: new Date(),
          },
        })
        .catch(() => undefined);

      const syncAutonomyTask = req.body?.syncAutonomyTask === true;
      const requestedSourceSurface =
        req.body?.sourceSurface === "pwa" ||
        req.body?.sourceSurface === "api" ||
        req.body?.sourceSurface === "website"
          ? req.body.sourceSurface
          : "website";
      const rawWorkflowSpec =
        req.body?.workflowSpec &&
        typeof req.body.workflowSpec === "object" &&
        !Array.isArray(req.body.workflowSpec)
          ? (req.body.workflowSpec as Record<string, unknown>)
          : null;
      const executionGate = evaluateErenExecutionGate(task, {
        hasPriorActionableContext: priorTurns.length > 0,
      });
      let syncedAutonomyTask = null;
      let syncedWorkflow = null;
      if (
        syncAutonomyTask &&
        !deduplicated &&
        executionGate.executionAllowed &&
        !executionGate.requiresClarification
      ) {
        try {
          if (rawWorkflowSpec) {
            const wfObjective =
              typeof rawWorkflowSpec.objective === "string" && rawWorkflowSpec.objective.trim()
                ? rawWorkflowSpec.objective.trim()
                : task;
            const createdWf = await createAutonomousWorkflow({
              userId,
              projectId,
              erenSessionId: session.id,
              sourceSurface: requestedSourceSurface,
              title:
                typeof rawWorkflowSpec.title === "string" && rawWorkflowSpec.title.trim()
                  ? rawWorkflowSpec.title.trim()
                  : undefined,
              objective: wfObjective,
              domain:
                typeof rawWorkflowSpec.domain === "string"
                  ? (rawWorkflowSpec.domain as WorkflowDomain)
                  : undefined,
              urls: Array.isArray(rawWorkflowSpec.urls)
                ? rawWorkflowSpec.urls.filter((u: unknown): u is string => typeof u === "string")
                : undefined,
              targetUrl:
                typeof rawWorkflowSpec.targetUrl === "string" && rawWorkflowSpec.targetUrl.trim()
                  ? rawWorkflowSpec.targetUrl.trim()
                  : undefined,
              publishRequested: rawWorkflowSpec.publishRequested === true,
              sendRequested: rawWorkflowSpec.sendRequested === true,
              maxRuntimeMs:
                typeof rawWorkflowSpec.maxRuntimeMs === "number"
                  ? rawWorkflowSpec.maxRuntimeMs
                  : undefined,
            });
            syncedWorkflow =
              rawWorkflowSpec.autoExecute !== false
                ? await advanceWorkflowExecution({
                    userId,
                    workflowId: createdWf.workflow.workflowId,
                  })
                : createdWf.workflow;
            const wfTaskDetail = await getMobileAutonomyTaskDetail(userId, createdWf.taskId);
            if (wfTaskDetail) {
              syncedAutonomyTask = wfTaskDetail;
            }
            session.activeAutonomyTaskId = createdWf.taskId;
            await persistErenSession(session);
          } else {
            syncedAutonomyTask = await createMobileAutonomyTask({
              userId,
              projectId,
              title: task.slice(0, 120),
              goal: task,
              sourceSurface: requestedSourceSurface,
              erenSessionId: session.id,
              executionMode: "eren_loop",
              autoExecute: false,
            });
            session.activeAutonomyTaskId = syncedAutonomyTask.task.id;
            await persistErenSession(session);
          }
        } catch {
          // Non-fatal: Eren session still succeeds independently
        }
      }

      res.status(202).json({
        sessionId: session.id,
        id: session.id,
        conversationId: resolvedConversationId,
        turnOrder: resolvedTurnOrder,
        status: session.status,
        deduplicated,
        clientRequestId,
        session,
        ...(syncedAutonomyTask ? { syncedAutonomyTask } : {}),
        ...(syncedWorkflow ? { syncedWorkflow } : {}),
      });
    } catch (innerError) {
      if (conversationLockKey && lockConvId) {
        releaseProjectLock(conversationLockKey, lockConvId);
      }
      rejectFlight(innerError);
      throw innerError;
    } finally {
      if (clientFlightKey && routeInFlightStarts.get(clientFlightKey) === flightPromise) {
        routeInFlightStarts.delete(clientFlightKey);
      }
      if (convPromptFlightKey && routeInFlightStarts.get(convPromptFlightKey) === flightPromise) {
        routeInFlightStarts.delete(convPromptFlightKey);
      }
    }
  } catch (error) {
    if (error instanceof ErenError) {
      if (error.retryAfterSeconds) {
        res.setHeader("Retry-After", String(error.retryAfterSeconds));
      }
      res.status(error.status).json({ error: error.message, code: error.code });
      return;
    }
    const message =
      error instanceof Error ? error.message : "Failed to start Eren session.";
    res.status(400).json({ error: redactSecrets(message) });
  }
});

// GET /api/eren/sessions -> list user's Eren sessions
router.get("/eren/sessions", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const projectId =
    typeof req.query.projectId === "string" ? req.query.projectId : undefined;
  const sessions = await listErenSessions(userId, projectId);
  res.json(redactSecretsInObject({ sessions }));
});

function deriveSessionObservability(s: ErenSessionState) {
  const executionState =
    s.status === "completed"
      ? "completed"
      : s.status === "failed" || s.status === "cancelled" || s.status === "interrupted"
        ? "failed"
        : s.status === "waiting_for_user" || s.status === "paused"
          ? "blocked"
          : "active";
  const latestQa =
    s.functionalQaRuns && s.functionalQaRuns.length > 0
      ? s.functionalQaRuns[s.functionalQaRuns.length - 1]
      : undefined;
  const qaVerdict = latestQa
    ? latestQa.verdict ??
      (latestQa.verification_status === "NOT_VERIFIED"
        ? "NOT_VERIFIED"
        : latestQa.status === "passed"
          ? "PASS"
          : latestQa.status === "blocked"
            ? "BLOCKED"
            : "FAIL")
    : undefined;
  const toolCallCount =
    s.toolCallCount ??
    s.usage.toolCallCount ??
    s.events.filter((ev) => ev.type === "tool_started").length;
  const estimatedCostUsd = s.estimatedCostUsd ?? s.usage.estimatedCostUsd ?? 0;
  return {
    executionState,
    ...(qaVerdict ? { qaVerdict } : {}),
    toolCallCount,
    estimatedCostUsd,
    modelRoutingDecisions: s.modelRoutingDecisions ?? [],
    recoveryAttempts: s.recoveryAttempts ?? [],
    ...(s.executionGate ? { executionGate: s.executionGate } : {}),
    ...(s.activeEnvironment ? { activeEnvironment: s.activeEnvironment } : {}),
    ...(s.unifiedEnvironment ? { unifiedEnvironment: s.unifiedEnvironment } : {}),
    ...(s.activeBrowserSessionId ? { activeBrowserSessionId: s.activeBrowserSessionId } : {}),
    ...(s.activeTabId ? { activeTabId: s.activeTabId } : {}),
    ...(s.latestBrowserUrl ? { latestBrowserUrl: s.latestBrowserUrl } : {}),
    ...(s.latestScreenshotId !== undefined ? { latestScreenshotId: s.latestScreenshotId } : {}),
    ...(s.latestVerificationStatus ? { latestVerificationStatus: s.latestVerificationStatus } : {}),
    ...(s.activeAutonomyTaskId ? { activeAutonomyTaskId: s.activeAutonomyTaskId } : {}),
  };
}

// GET /api/eren/sessions/:sessionId -> get session & trace (works after refresh or restart)
router.get("/eren/sessions/:sessionId", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const session = await getErenSession(userId, req.params.sessionId);
  if (!session) {
    res.status(404).json({ error: "Eren session not found." });
    return;
  }
  const obs = deriveSessionObservability(session);
  res.json(
    redactSecretsInObject({
      session,
      ...obs,
      trace: session.events,
      events: session.events,
      narrationLog: session.narrationLog,
      changedFiles: session.changedFiles,
      visualQaRuns: session.visualQaRuns ?? [],
      functionalQaRuns: session.functionalQaRuns ?? [],
      memoryAttribution: session.memoryAttribution,
      usage: {
        ...session.usage,
        toolCallCount: obs.toolCallCount,
        estimatedCostUsd: obs.estimatedCostUsd,
      },
    }),
  );
});

// GET /api/eren/sessions/:sessionId/trace -> trace endpoint working after refresh or restart
router.get("/eren/sessions/:sessionId/trace", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const session = await getErenSession(userId, req.params.sessionId);
  if (!session) {
    res.status(404).json({ error: "Eren session not found." });
    return;
  }
  const obs = deriveSessionObservability(session);
  res.json(
    redactSecretsInObject({
      sessionId: session.id,
      projectId: session.projectId,
      task: session.task,
      conversationId: session.conversationId,
      turnOrder: session.turnOrder,
      status: session.status,
      ...obs,
      model: session.model,
      requestedModel: session.requestedModel ?? session.model,
      effectiveModel: session.effectiveModel ?? session.model,
      modelNotices: session.modelNotices ?? [],
      turn: session.turn,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      completedAt: session.completedAt,
      pausedAt: session.pausedAt,
      pauseReason: session.pauseReason,
      pendingQuestion: session.pendingQuestion,
      pendingPopup: session.pendingPopup,
      popupQueueLength: session.popupQueue?.length ?? 0,
      resolvedPopups: session.resolvedPopups ?? [],
      plan: session.plan,
      undoAvailable: session.canUndo,
      usage: {
        ...session.usage,
        toolCallCount: obs.toolCallCount,
        estimatedCostUsd: obs.estimatedCostUsd,
      },
      narrationLog: session.narrationLog,
      summary: session.summary,
      changedFiles: session.changedFiles,
      visualQaRuns: session.visualQaRuns ?? [],
      functionalQaRuns: session.functionalQaRuns ?? [],
      memoryAttribution: session.memoryAttribution,
      trace: session.events,
      events: session.events,
      error: session.error,
      errorCode: session.errorCode,
    }),
  );
});

// GET /api/eren/conversations/:conversationId -> return all turns in conversation
router.get("/eren/conversations/:conversationId", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const conversationId = req.params.conversationId;
  const projectId =
    typeof req.query.projectId === "string" ? req.query.projectId : undefined;
  const allSessions = await listErenSessions(userId, projectId);
  const seenIds = new Set<string>();
  const turns = allSessions
    .filter((s) => s.conversationId === conversationId)
    .sort((a, b) => (a.turnOrder ?? 0) - (b.turnOrder ?? 0))
    .filter((s) => {
      if (seenIds.has(s.id)) return false;
      seenIds.add(s.id);
      return true;
    })
    .map((s) => {
      const obs = deriveSessionObservability(s);
      return {
        ...s,
        sessionId: s.id,
        undoAvailable: s.canUndo,
        ...obs,
        usage: {
          ...s.usage,
          cachedTokens: s.usage.cachedTokens ?? 0,
          turnCount: s.usage.turns ?? 0,
          toolCallCount: obs.toolCallCount,
          estimatedCostUsd: obs.estimatedCostUsd,
          durationMs:
            s.completedAt && s.createdAt
              ? Math.max(0, Date.parse(s.completedAt) - Date.parse(s.createdAt))
              : Math.max(0, Date.parse(s.updatedAt) - Date.parse(s.createdAt)),
        },
      };
    });

  res.json(
    redactSecretsInObject({
      conversationId,
      turns,
      runs: turns,
    }),
  );
});

// POST /api/eren/sessions/:sessionId/pause -> pause active run
router.post("/eren/sessions/:sessionId/pause", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const reason =
    typeof req.body?.reason === "string" && req.body.reason.trim()
      ? req.body.reason.trim()
      : undefined;

  try {
    const session = await pauseErenSession({
      ownerId: userId,
      sessionId: req.params.sessionId,
      reason,
    });
    if (!session) {
      res.status(404).json({ error: "Eren session not found." });
      return;
    }
    res.json({
      sessionId: session.id,
      status: session.status,
      session,
    });
  } catch (error) {
    if (error instanceof ErenError) {
      res.status(error.status).json({ error: error.message, code: error.code });
      return;
    }
    const message =
      error instanceof Error ? error.message : "Failed to pause Eren session.";
    res.status(400).json({ error: redactSecrets(message) });
  }
});

// POST /api/eren/sessions/:sessionId/resume -> resume a paused run
router.post("/eren/sessions/:sessionId/resume", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  try {
    const { session } = await resumeErenSession({
      ownerId: userId,
      sessionId: req.params.sessionId,
      config: { enableModelRouting: true },
    });

    res.json({
      sessionId: session.id,
      status: session.status,
      session,
    });
  } catch (error) {
    if (error instanceof ErenError) {
      res.status(error.status).json({ error: error.message, code: error.code });
      return;
    }
    const message =
      error instanceof Error ? error.message : "Failed to resume Eren session.";
    res.status(400).json({ error: message });
  }
});

// POST /api/eren/sessions/:sessionId/answer -> submit answer for waiting_for_user ask_user tool call
router.post("/eren/sessions/:sessionId/answer", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const answer =
    typeof req.body?.answer === "string" ? req.body.answer.trim() : "";
  if (!answer) {
    res.status(400).json({ error: "A non-empty answer is required.", code: "invalid_request" });
    return;
  }

  try {
    const { session } = await answerErenSession({
      ownerId: userId,
      sessionId: req.params.sessionId,
      answer,
      config: { enableModelRouting: true },
    });
    res.status(200).json({
      sessionId: session.id,
      status: session.status,
      session,
    });
  } catch (error) {
    if (error instanceof ErenError) {
      res.status(error.status).json({ error: error.message, code: error.code });
      return;
    }
    const message =
      error instanceof Error ? error.message : "Failed to submit answer.";
    res.status(400).json({ error: message });
  }
});

// GET /api/eren/status/live -> real backend connection status for Android Host, Cloud Browser, AI Providers, MCP, Integrations, Permissions
router.get("/eren/status/live", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  try {
    res.setHeader("Cache-Control", "no-store");
    const snapshot = await getErenLiveStatusSnapshot(userId);
    res.status(200).json(redactSecretsInObject(snapshot));
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to inspect live subsystem status.";
    res.status(500).json({ error: redactSecrets(message) });
  }
});

// POST /api/eren/sessions/:sessionId/popup-ack -> confirm frontend popup receipt / render / submit / failure lifecycle
router.post("/eren/sessions/:sessionId/popup-ack", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const popupId =
    typeof req.body?.popupId === "string" && req.body.popupId.trim()
      ? req.body.popupId.trim()
      : undefined;
  const requestId =
    typeof req.body?.requestId === "string" && req.body.requestId.trim()
      ? req.body.requestId.trim()
      : undefined;
  if (!popupId && !requestId) {
    res.status(400).json({
      error: "popupId or requestId is required.",
      code: "invalid_request",
    });
    return;
  }

  const rawStage = req.body?.stage;
  if (
    rawStage !== "RECEIVED" &&
    rawStage !== "RENDERED" &&
    rawStage !== "RENDER_FAILED" &&
    rawStage !== "SUBMITTED"
  ) {
    res.status(400).json({
      error: "stage must be one of RECEIVED, RENDERED, RENDER_FAILED, or SUBMITTED.",
      code: "invalid_stage",
    });
    return;
  }

  try {
    const result = await acknowledgeErenSessionPopupLifecycle({
      ownerId: userId,
      sessionId: req.params.sessionId,
      popupId,
      requestId,
      stage: rawStage,
      error: typeof req.body?.error === "string" ? req.body.error : undefined,
    });
    res.status(result.expired ? 409 : 200).json(
      redactSecretsInObject({
        ok: result.ok,
        expired: result.expired === true,
        lifecycleState: result.lifecycleState,
        pendingPopup: result.session.pendingPopup ?? null,
        sessionStatus: result.session.status,
      }),
    );
  } catch (error) {
    if (error instanceof ErenError) {
      res.status(error.status).json({ error: error.message, code: error.code });
      return;
    }
    const message =
      error instanceof Error ? error.message : "Failed to acknowledge popup lifecycle.";
    res.status(400).json({ error: redactSecrets(message) });
  }
});

// GET /api/eren/popups/:requestId -> inspect/recover popup state across reconnects (strictly owner-scoped)
router.get("/eren/popups/:requestId", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  try {
    res.setHeader("Cache-Control", "no-store");
    const status = await getPopupRequestStatusForUser(userId, req.params.requestId);
    res.status(200).json(
      redactSecretsInObject({
        requestId: status.record.requestId,
        sessionId: status.record.sessionId,
        conversationId: status.record.conversationId,
        toolName: status.record.toolName,
        popupType: status.record.popupType,
        status: status.expired ? "expired" : status.record.status,
        pending: !status.expired && status.record.status === "pending",
        expired: status.expired,
        executionCount: status.record.executionCount,
        requestPayload: status.record.requestPayload,
        responsePayload: status.record.responsePayload,
        expiresAt: status.record.expiresAt,
        resolvedAt: status.record.resolvedAt,
        pendingPopup: status.session?.pendingPopup ?? null,
      }),
    );
  } catch (error) {
    if (error instanceof ErenError) {
      res.status(error.status).json({ error: error.message, code: error.code });
      return;
    }
    const message =
      error instanceof Error ? error.message : "Failed to load popup request.";
    res.status(400).json({ error: redactSecrets(message) });
  }
});

// POST /api/eren/sessions/:sessionId/popup-resolve -> resolve contextual/question/visual_demo popup safely & idempotently
router.post("/eren/sessions/:sessionId/popup-resolve", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const requestId =
    typeof req.body?.requestId === "string" && req.body.requestId.trim()
      ? req.body.requestId.trim()
      : typeof req.body?.request_id === "string" && req.body.request_id.trim()
        ? req.body.request_id.trim()
        : undefined;
  const popupId =
    typeof req.body?.popupId === "string" && req.body.popupId.trim()
      ? req.body.popupId.trim()
      : requestId || "";
  if (!popupId) {
    res.status(400).json({ error: "popupId or requestId is required.", code: "invalid_request" });
    return;
  }
  const rawStatus = req.body?.status;
  const status: ErenPopupResolution["status"] =
    rawStatus === "completed" ||
    rawStatus === "submitted" ||
    rawStatus === "skipped" ||
    rawStatus === "cancelled" ||
    rawStatus === "failed"
      ? rawStatus
      : "cancelled";

  const selectedOptionId =
    typeof req.body?.selected_option_id === "string"
      ? req.body.selected_option_id
      : typeof req.body?.selectedOptionId === "string"
        ? req.body.selectedOptionId
        : undefined;
  const selectedOptionIds = Array.isArray(req.body?.selected_option_ids)
    ? req.body.selected_option_ids.filter((v: unknown): v is string => typeof v === "string")
    : Array.isArray(req.body?.selectedOptionIds)
      ? req.body.selectedOptionIds.filter((v: unknown): v is string => typeof v === "string")
      : undefined;
  const otherText =
    typeof req.body?.other_text === "string"
      ? req.body.other_text
      : typeof req.body?.otherText === "string"
        ? req.body.otherText
        : undefined;
  const selectedPreviewId =
    typeof req.body?.selected_preview_id === "string"
      ? req.body.selected_preview_id
      : typeof req.body?.selectedPreviewId === "string"
        ? req.body.selectedPreviewId
        : undefined;

  try {
    const resolved = await resolveErenSessionPopup({
      ownerId: userId,
      sessionId: req.params.sessionId,
      resolution: {
        ...(requestId ? { requestId } : {}),
        popupId,
        popupType:
          typeof req.body?.popupType === "string"
            ? (req.body.popupType as ErenPopupResolution["popupType"])
            : undefined,
        status,
        verified: req.body?.verified === true,
        summary:
          typeof req.body?.summary === "string" ? req.body.summary : undefined,
        unavailableReason:
          typeof req.body?.unavailableReason === "string"
            ? req.body.unavailableReason
            : undefined,
        ...(selectedOptionId !== undefined ? { selected_option_id: selectedOptionId } : {}),
        ...(selectedOptionIds !== undefined ? { selected_option_ids: selectedOptionIds } : {}),
        ...(otherText !== undefined ? { other_text: otherText } : {}),
        ...(selectedPreviewId !== undefined ? { selected_preview_id: selectedPreviewId } : {}),
        result:
          req.body?.result &&
          typeof req.body.result === "object" &&
          !Array.isArray(req.body.result)
            ? (req.body.result as Record<string, unknown>)
            : undefined,
      },
      config: { enableModelRouting: true },
    });
    res.status(200).json(
      redactSecretsInObject({
        sessionId: resolved.session.id,
        status: resolved.session.status,
        duplicate: resolved.duplicate === true,
        alreadyResolved: resolved.alreadyResolved === true,
        executionCount: resolved.executionCount ?? 1,
        resolution: resolved.resolution ?? null,
        pendingPopup: resolved.session.pendingPopup ?? null,
        popupQueueLength: resolved.session.popupQueue?.length ?? 0,
        session: resolved.session,
      }),
    );
  } catch (error) {
    if (error instanceof ErenError) {
      res.status(error.status).json({ error: error.message, code: error.code });
      return;
    }
    const message =
      error instanceof Error ? error.message : "Failed to resolve popup.";
    res.status(400).json({ error: redactSecrets(message) });
  }
});

// GET /api/eren/sessions/:sessionId/events -> SSE stream reusing rufloLiveEventHub
router.get("/eren/sessions/:sessionId/events", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const lastEventId =
    typeof req.headers["last-event-id"] === "string"
      ? req.headers["last-event-id"]
      : typeof req.query.lastEventId === "string"
        ? req.query.lastEventId
        : undefined;

  let clientClosed = false;
  req.on("close", () => {
    clientClosed = true;
  });

  const sub = await subscribeErenSessionEvents(
    userId,
    req.params.sessionId,
    lastEventId,
    (erenEvent) => {
      if (res.writableEnded || clientClosed) return;
      const safeEvent = redactSecretsInObject(erenEvent);
      res.write(
        `id: ${safeEvent.sequence}\nevent: ${safeEvent.type}\ndata: ${JSON.stringify(safeEvent)}\n\n`,
      );
    },
  );

  if (!sub) {
    if (!res.writableEnded) {
      res.status(404).json({ error: "Eren session not found." });
    }
    return;
  }

  if (clientClosed || res.writableEnded) {
    sub.unsubscribe();
    return;
  }

  res.status(200);
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  for (const ev of sub.replay) {
    if (res.writableEnded || clientClosed) break;
    const safeEvent = redactSecretsInObject(ev);
    res.write(
      `id: ${safeEvent.sequence}\nevent: ${safeEvent.type}\ndata: ${JSON.stringify(safeEvent)}\n\n`,
    );
  }

  const heartbeat = setInterval(() => {
    if (!res.writableEnded && !clientClosed) {
      res.write(": heartbeat\n\n");
    }
  }, 15_000);

  req.on("close", () => {
    clientClosed = true;
    clearInterval(heartbeat);
    sub.unsubscribe();
  });
});

// POST /api/eren/sessions/:sessionId/cancel -> cancel active run
router.post("/eren/sessions/:sessionId/cancel", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const session = await cancelErenSession(userId, req.params.sessionId);
  if (!session) {
    res.status(404).json({ error: "Eren session not found." });
    return;
  }
  res.json({
    sessionId: session.id,
    status: session.status,
    session,
  });
});

// POST /api/eren/sessions/:sessionId/undo -> exact byte-for-byte undo
router.post("/eren/sessions/:sessionId/undo", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  try {
    const result = await undoErenSession(userId, req.params.sessionId);
    if (!result) {
      res.status(404).json({ error: "Eren session not found." });
      return;
    }
    res.json({
      status: result.undo.status,
      sessionId: result.session.id,
      restoredFiles: result.undo.restoredFiles,
      deletedCreatedFiles: result.undo.deletedCreatedFiles,
      hashesVerified: result.undo.hashesVerified,
      session: result.session,
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to undo Eren session.";
    const status = message.includes("not found") ? 404 : 409;
    res.status(status).json({ error: message });
  }
});


// POST /api/eren/sessions/:sessionId/steer -> steer agent mid-run
router.post("/eren/sessions/:sessionId/steer", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const sessionId = req.params.sessionId;
  const instruction = typeof req.body?.instruction === "string" ? req.body.instruction.trim() : "";
  if (!instruction) {
    res.status(400).json({ error: "Instruction string is required." });
    return;
  }

  const session = await getErenSession(userId, sessionId);
  if (!session) {
    res.status(404).json({ error: "Eren session not found." });
    return;
  }
  if (session.ownerId !== userId) {
    res.status(403).json({ error: "Access denied." });
    return;
  }

  queueErenSteer(sessionId, instruction);
  res.status(200).json({ ok: true, queued: true, instruction });
});

// Require shell mode for all terminal routes.
function requireShellMode(res: Response): boolean {
  if (!isShellTerminalMode()) {
    res.status(403).json({
      error: "Terminal shell mode is not enabled. Set EREN_TERMINAL_MODE=shell.",
      code: "terminal_mode_not_shell",
    });
    return false;
  }
  return true;
}

// POST /api/eren/terminal/run -> run a non-interactive shell command
router.post("/eren/terminal/run", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  if (!requireShellMode(res)) return;

  const projectId =
    typeof req.body?.projectId === "string" && req.body.projectId.trim()
      ? req.body.projectId.trim()
      : "default";
  const command =
    typeof req.body?.command === "string" ? req.body.command : "";
  const cwd =
    typeof req.body?.cwd === "string" && req.body.cwd.trim()
      ? req.body.cwd.trim()
      : undefined;
  const timeoutMs =
    typeof req.body?.timeoutMs === "number" && Number.isFinite(req.body.timeoutMs)
      ? req.body.timeoutMs
      : undefined;

  if (!command.trim()) {
    res.status(400).json({ error: "command is required." });
    return;
  }

  try {
    const result = await runCommand({ userId, projectId, command, cwd, timeoutMs });
    res.status(200).json(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : "run_command failed.";
    res.status(400).json({ error: message, code: "run_command_failed" });
  }
});

// POST /api/eren/terminal/start -> start a long-lived process (max 1 per project)
router.post("/eren/terminal/start", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  if (!requireShellMode(res)) return;

  const projectId =
    typeof req.body?.projectId === "string" && req.body.projectId.trim()
      ? req.body.projectId.trim()
      : "default";
  const name =
    typeof req.body?.name === "string" && req.body.name.trim()
      ? req.body.name.trim()
      : `proc-${Date.now()}`;
  const command =
    typeof req.body?.command === "string" ? req.body.command : "";
  const cwd =
    typeof req.body?.cwd === "string" && req.body.cwd.trim()
      ? req.body.cwd.trim()
      : undefined;

  if (!command.trim()) {
    res.status(400).json({ error: "command is required." });
    return;
  }

  try {
    const result = await startProcessWithPort({
      userId,
      projectId,
      name,
      command,
      cwd,
    });
    res.status(200).json(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : "start_process failed.";
    res.status(400).json({ error: message, code: "start_process_failed" });
  }
});

// GET /api/eren/terminal/logs/:name -> read process logs
router.get("/eren/terminal/logs/:name", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  if (!requireShellMode(res)) return;

  const projectId =
    typeof req.query.projectId === "string" && req.query.projectId.trim()
      ? req.query.projectId.trim()
      : "default";
  const access = await resolveWorkspaceAccess(userId, projectId);
  if (!access || !canReadWorkspace(access.role)) {
    res.status(403).json({ error: "Workspace access denied.", code: "workspace_forbidden" });
    return;
  }
  const name = req.params.name;
  const tail =
    typeof req.query.tail === "string" ? parseInt(req.query.tail, 10) : 50;

  const logs = readProcessLogs({ userId, ownerId: access.ownerId, projectId: access.projectId, name, tail });
  if (!logs) {
    res.status(404).json({ error: "Process not found.", code: "process_not_found" });
    return;
  }
  res.status(200).json(logs);
});

// POST /api/eren/terminal/stop/:name -> stop a long-lived process
router.post("/eren/terminal/stop/:name", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  if (!requireShellMode(res)) return;

  const projectId =
    typeof req.body?.projectId === "string" && req.body.projectId.trim()
      ? req.body.projectId.trim()
      : "default";
  const access = await resolveWorkspaceAccess(userId, projectId);
  if (!access || !canWriteWorkspace(access.role)) {
    res.status(403).json({ error: "Workspace write access required.", code: "workspace_forbidden" });
    return;
  }
  const name = req.params.name;

  const result = stopProcess({ userId, ownerId: access.ownerId, projectId: access.projectId, name });
  res.status(200).json(result);
});

// GET /api/eren/terminal/mode -> report current terminal mode
router.get("/eren/terminal/mode", (_req, res) => {
  res.status(200).json({ mode: getTerminalMode(), shell: isShellTerminalMode() });
});

// ============================================================================
// EREN 6B: LIVE PREVIEW ROUTES (strictly separate from proposal-gated /preview)
// ============================================================================

// POST /api/eren/preview/token -> mint short-lived signed single-project token
router.post("/eren/preview/token", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const projectId =
    typeof req.body?.projectId === "string" && req.body.projectId.trim()
      ? req.body.projectId.trim()
      : "default";

  try {
    const issued = await issuePreviewTokenForUser(userId, projectId);
    res.status(200).json(issued);
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to issue preview token.";
    res.status(403).json({ error: message });
  }
});

// GET /api/eren/preview/info -> project entry files, dev script status, terminal mode
router.get("/eren/preview/info", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const projectId =
    typeof req.query.projectId === "string" && req.query.projectId.trim()
      ? req.query.projectId.trim()
      : "default";

  const access = await resolveWorkspaceAccess(userId, projectId);
  if (!access || !canReadWorkspace(access.role)) {
    res.status(403).json({ error: "Workspace access denied." });
    return;
  }

  try {
    const info = await getErenPreviewProjectInfo(access.ownerId, access.projectId);
    res.status(200).json(info);
  } catch (error) {
    res.status(500).json({
      error: error instanceof Error ? error.message : "Failed to inspect preview project.",
    });
  }
});

// GET /api/eren/preview/files -> safe workspace file tree for Preview Files tab
router.get("/eren/preview/files", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const projectId =
    typeof req.query.projectId === "string" && req.query.projectId.trim()
      ? req.query.projectId.trim()
      : "default";

  const access = await resolveWorkspaceAccess(userId, projectId);
  if (!access || !canReadWorkspace(access.role)) {
    res.status(403).json({ error: "Workspace access denied." });
    return;
  }

  try {
    const [files, info] = await Promise.all([
      listPreviewWorkspaceTree(access.ownerId, access.projectId),
      getErenPreviewProjectInfo(access.ownerId, access.projectId),
    ]);
    res.status(200).json({ files, info });
  } catch (error) {
    res.status(500).json({
      error: error instanceof Error ? error.message : "Failed to list preview files.",
    });
  }
});

// GET /api/eren/preview/file -> read-only single file content for Preview Files tab viewer
router.get("/eren/preview/file", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const projectId =
    typeof req.query.projectId === "string" && req.query.projectId.trim()
      ? req.query.projectId.trim()
      : "default";
  const filePath =
    typeof req.query.path === "string" ? req.query.path.trim() : "";

  const access = await resolveWorkspaceAccess(userId, projectId);
  if (!access || !canReadWorkspace(access.role)) {
    res.status(403).json({ error: "Workspace access denied." });
    return;
  }

  try {
    const file = await readPreviewWorkspaceFileText(
      access.ownerId,
      access.projectId,
      filePath,
    );
    res.status(200).json(file);
  } catch (error) {
    res.status(400).json({
      error: error instanceof Error ? error.message : "Could not read file.",
    });
  }
});

// GET /api/eren/preview/events -> debounced (300ms) live reload + dev server SSE stream
router.get("/eren/preview/events", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const projectId =
    typeof req.query.projectId === "string" && req.query.projectId.trim()
      ? req.query.projectId.trim()
      : "default";

  const access = await resolveWorkspaceAccess(userId, projectId);
  if (!access || !canReadWorkspace(access.role)) {
    res.status(403).json({ error: "Workspace access denied." });
    return;
  }

  res.status(200);
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  res.write(
    `event: connected\ndata: ${JSON.stringify({ projectId: access.projectId, timestamp: new Date().toISOString() })}\n\n`,
  );

  const unsubscribe = await subscribeErenPreviewEvents({
    ownerId: access.ownerId,
    projectId: access.projectId,
    onEvent: (ev) => {
      if (res.writableEnded) return;
      res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
    },
  });

  const heartbeat = setInterval(() => {
    if (!res.writableEnded) {
      res.write(": heartbeat\n\n");
    }
  }, 15_000);

  req.on("close", () => {
    clearInterval(heartbeat);
    unsubscribe();
  });
});

// POST /api/eren/preview/dev-server/start -> start detected framework/backend preview servers in shell mode
router.post("/eren/preview/dev-server/start", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const projectId =
    typeof req.body?.projectId === "string" && req.body.projectId.trim()
      ? req.body.projectId.trim()
      : "default";

  if (!isShellTerminalMode()) {
    res.status(403).json({
      error: "This project needs a dev server (enable shell mode, or ask Eren for a static version).",
      code: "terminal_mode_not_shell",
    });
    return;
  }

  const access = await resolveWorkspaceAccess(userId, projectId);
  if (!access || !canWriteWorkspace(access.role)) {
    res.status(403).json({ error: "Workspace write access required." });
    return;
  }

  const existing = getRunningProcessForProject(access.projectId, access.ownerId);
  if (existing && existing.running) {
    res.status(200).json({
      running: true,
      name: existing.name,
      port: existing.port,
      pid: existing.pid,
      state: existing.state,
      healthStatus: existing.healthStatus,
      restartCount: existing.restartCount,
      ...(existing.lastRestartAt ? { lastRestartAt: existing.lastRestartAt } : {}),
      logs: existing.logs,
    });
    return;
  }

  const info = await getErenPreviewProjectInfo(access.ownerId, access.projectId);
  const startPlan = info.runtime?.startPlan;
  if (!startPlan && (!info.hasDevScript || !info.devScriptName)) {
    res.status(400).json({
      error: "No runnable server configuration or dev/start script detected in workspace.",
      code: "no_dev_script",
    });
    return;
  }

  if (info.runtime?.missingDependencies && req.body?.autoInstall !== true) {
    res.status(400).json({
      error:
        info.runtime.missingDependencyReason ||
        "Project dependencies are not installed yet.",
      code: "missing_dependencies",
      installCommand: info.runtime.installCommand,
      cwd: info.runtime.rootSubdir,
    });
    return;
  }

  const primaryCmd = startPlan?.command ?? `npm run ${info.devScriptName}`;
  const primaryCwd = startPlan?.cwd ?? ".";
  const primaryName = startPlan?.name ?? "eren-preview-dev";

  try {
    let backendResult: Record<string, unknown> | null = null;
    if (info.runtime?.isFullStack && info.runtime.backendStartPlan) {
      const bp = info.runtime.backendStartPlan;
      try {
        const startedBackend = await startProcessWithPort({
          userId: access.ownerId,
          projectId: access.projectId,
          name: bp.name || "eren-preview-backend",
          command: bp.command,
          cwd: bp.cwd,
          isPreviewServer: true,
          role: "backend",
          framework: bp.framework,
          probePath: bp.probePath,
          readinessTimeoutMs: bp.readinessTimeoutMs,
        });
        backendResult = {
          running: true,
          name: startedBackend.name,
          port: startedBackend.port,
          pid: startedBackend.pid,
          state: startedBackend.state,
        };
      } catch (backendErr) {
        // Record but allow primary launch error or diagnostics to surface cleanly
        backendResult = {
          running: false,
          name: bp.name || "eren-preview-backend",
          error: backendErr instanceof Error ? backendErr.message : "Backend start failed",
        };
      }
    }

    const started = await startProcessWithPort({
      userId: access.ownerId,
      projectId: access.projectId,
      name: primaryName,
      command: primaryCmd,
      cwd: primaryCwd,
      isPreviewServer: true,
      role: startPlan?.role ?? "other",
      framework: startPlan?.framework ?? info.runtime?.framework,
      probePath: startPlan?.probePath ?? "/",
      readinessTimeoutMs: startPlan?.readinessTimeoutMs,
    });
    res.status(200).json({
      running: true,
      name: started.name,
      port: started.port,
      pid: started.pid,
      role: started.role,
      framework: started.framework,
      state: started.state,
      healthStatus: started.healthStatus,
      httpHealthStatus: started.httpHealthStatus,
      httpStatusCode: started.httpStatusCode,
      lastHealthLatencyMs: started.lastHealthLatencyMs,
      restartCount: started.restartCount,
      executedCommand: started.executedCommand,
      ...(backendResult ? { backend: backendResult } : {}),
    });
  } catch (error) {
    res.status(400).json({
      error: error instanceof Error ? error.message : "Failed to start dev server.",
    });
  }
});

// POST /api/eren/preview/dev-server/install -> install dependencies using detected package manager
router.post("/eren/preview/dev-server/install", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const projectId =
    typeof req.body?.projectId === "string" && req.body.projectId.trim()
      ? req.body.projectId.trim()
      : "default";

  if (!isShellTerminalMode()) {
    res.status(403).json({
      error: "Terminal shell mode is required to install dependencies.",
      code: "terminal_mode_not_shell",
    });
    return;
  }

  const access = await resolveWorkspaceAccess(userId, projectId);
  if (!access || !canWriteWorkspace(access.role)) {
    res.status(403).json({ error: "Workspace write access required." });
    return;
  }

  const info = await getErenPreviewProjectInfo(access.ownerId, access.projectId);
  const installCmd =
    typeof req.body?.command === "string" && req.body.command.trim()
      ? req.body.command.trim()
      : info.runtime?.installCommand;
  if (!installCmd) {
    res.status(400).json({
      error: "No install command detected for this project.",
      code: "no_install_command",
    });
    return;
  }

  try {
    const result = await runCommand({
      userId: access.ownerId,
      projectId: access.projectId,
      command: installCmd,
      cwd: info.runtime?.rootSubdir ?? ".",
      timeoutMs: 120_000,
    });
    const refreshed = await getErenPreviewProjectInfo(access.ownerId, access.projectId);
    res.status(result.exitCode === 0 ? 200 : 400).json({
      ok: result.exitCode === 0,
      exitCode: result.exitCode,
      command: installCmd,
      stdout: result.stdout,
      stderr: result.stderr,
      info: refreshed,
    });
  } catch (error) {
    res.status(400).json({
      error: error instanceof Error ? error.message : "Failed to install dependencies.",
    });
  }
});

// POST /api/eren/preview/dev-server/restart -> cleanly restart all preview processes for project
router.post("/eren/preview/dev-server/restart", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const projectId =
    typeof req.body?.projectId === "string" && req.body.projectId.trim()
      ? req.body.projectId.trim()
      : "default";

  if (!isShellTerminalMode()) {
    res.status(403).json({
      error: "Terminal shell mode is not enabled.",
      code: "terminal_mode_not_shell",
    });
    return;
  }

  const access = await resolveWorkspaceAccess(userId, projectId);
  if (!access || !canWriteWorkspace(access.role)) {
    res.status(403).json({ error: "Workspace write access required." });
    return;
  }

  stopProcessesForProject(access.projectId, access.ownerId);

  const info = await getErenPreviewProjectInfo(access.ownerId, access.projectId);
  const startPlan = info.runtime?.startPlan;
  if (!startPlan && (!info.hasDevScript || !info.devScriptName)) {
    res.status(400).json({
      error: "No runnable server configuration found to restart.",
      code: "no_dev_script",
    });
    return;
  }

  try {
    if (info.runtime?.isFullStack && info.runtime.backendStartPlan) {
      const bp = info.runtime.backendStartPlan;
      await startProcessWithPort({
        userId: access.ownerId,
        projectId: access.projectId,
        name: bp.name || "eren-preview-backend",
        command: bp.command,
        cwd: bp.cwd,
        isPreviewServer: true,
        role: "backend",
        framework: bp.framework,
        probePath: bp.probePath,
        readinessTimeoutMs: bp.readinessTimeoutMs,
      }).catch(() => {});
    }

    const started = await startProcessWithPort({
      userId: access.ownerId,
      projectId: access.projectId,
      name: startPlan?.name ?? "eren-preview-dev",
      command: startPlan?.command ?? `npm run ${info.devScriptName}`,
      cwd: startPlan?.cwd ?? ".",
      isPreviewServer: true,
      role: startPlan?.role ?? "other",
      framework: startPlan?.framework ?? info.runtime?.framework,
      probePath: startPlan?.probePath ?? "/",
      readinessTimeoutMs: startPlan?.readinessTimeoutMs,
    });
    res.status(200).json({
      restarted: true,
      running: true,
      name: started.name,
      port: started.port,
      pid: started.pid,
      state: started.state,
      healthStatus: started.healthStatus,
      httpHealthStatus: started.httpHealthStatus,
      lastHealthLatencyMs: started.lastHealthLatencyMs,
      executedCommand: started.executedCommand,
    });
  } catch (error) {
    res.status(400).json({
      error: error instanceof Error ? error.message : "Failed to restart preview server.",
    });
  }
});

// POST /api/eren/preview/dev-server/stop -> stop running dev server
router.post("/eren/preview/dev-server/stop", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const projectId =
    typeof req.body?.projectId === "string" && req.body.projectId.trim()
      ? req.body.projectId.trim()
      : "default";

  if (!isShellTerminalMode()) {
    res.status(403).json({
      error: "Terminal shell mode is not enabled.",
      code: "terminal_mode_not_shell",
    });
    return;
  }

  const access = await resolveWorkspaceAccess(userId, projectId);
  if (!access || !canWriteWorkspace(access.role)) {
    res.status(403).json({ error: "Workspace write access required." });
    return;
  }

  const requestedName =
    typeof req.body?.name === "string" && req.body.name.trim()
      ? req.body.name.trim()
      : null;

  if (!requestedName && getRunningProcessesForProject(access.projectId, access.ownerId).length > 1) {
    stopProcessesForProject(access.projectId, access.ownerId);
    res.status(200).json({ stopped: true, name: "all" });
    return;
  }

  const result = stopProcess({
    userId: access.ownerId,
    projectId: access.projectId,
    name:
      requestedName ??
      getRunningProcessForProject(access.projectId, access.ownerId)?.name ??
      "eren-preview-dev",
  });
  res.status(200).json(result);
});

// GET /api/eren/preview/diagnostics -> live HTTP + WS + runtime diagnostics snapshot
router.get("/eren/preview/diagnostics", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const projectId =
    typeof req.query.projectId === "string" && req.query.projectId.trim()
      ? req.query.projectId.trim()
      : "default";

  const access = await resolveWorkspaceAccess(userId, projectId);
  if (!access || !canReadWorkspace(access.role)) {
    res.status(403).json({ error: "Workspace access denied." });
    return;
  }

  try {
    const procs = getRunningProcessesForProject(access.projectId, access.ownerId);
    for (const proc of procs) {
      if (proc.running) {
        await checkProcessHealth(access.projectId, access.ownerId, proc.name);
      }
    }
    const info = await getErenPreviewProjectInfo(access.ownerId, access.projectId, {
      probeHttp: true,
    });
    res.status(200).json({
      projectId: access.projectId,
      runtime: info.runtime,
      diagnostics: info.diagnostics,
      devServer: info.devServer,
      processes: info.processes ?? [],
    });
  } catch (error) {
    res.status(500).json({
      error: error instanceof Error ? error.message : "Failed to collect preview diagnostics.",
    });
  }
});

// ---------------------------------------------------------------------------
// Eren DeepWork Background Runs API (owner-scoped)
// ---------------------------------------------------------------------------

router.get("/eren/deepwork", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const conversationId =
    typeof req.query.conversationId === "string" && req.query.conversationId.trim()
      ? req.query.conversationId.trim()
      : undefined;
  const workspaceId =
    typeof req.query.workspaceId === "string" && req.query.workspaceId.trim()
      ? req.query.workspaceId.trim()
      : undefined;
  const limitRaw =
    typeof req.query.limit === "string" ? Number(req.query.limit) : undefined;
  const limit =
    typeof limitRaw === "number" && Number.isFinite(limitRaw)
      ? Math.max(1, Math.min(100, Math.floor(limitRaw)))
      : 30;

  try {
    const runs = await listDeepWorkRunsForUser({
      userId,
      conversationId,
      workspaceId,
      limit,
    });
    res.status(200).json({ runs });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : "Failed to list DeepWork runs.",
    });
  }
});

router.get("/eren/deepwork/:runId", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  try {
    const detail = await getDeepWorkRunDetailForUser(userId, req.params.runId);
    if (!detail) {
      res.status(404).json({ error: "DeepWork run not found." });
      return;
    }
    res.status(200).json(detail);
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : "Failed to load DeepWork run detail.",
    });
  }
});

router.get("/eren/deepwork/:runId/report", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  try {
    const detail = await getDeepWorkRunDetailForUser(userId, req.params.runId);
    if (!detail) {
      res.status(404).json({ error: "DeepWork run not found." });
      return;
    }
    const report = await getDeepWorkReportForUser(userId, req.params.runId);
    res.status(200).json({
      runId: detail.run.id,
      status: detail.run.status,
      reportVersion: detail.run.reportVersion,
      report,
    });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : "Failed to load DeepWork report.",
    });
  }
});

router.get("/eren/deepwork/:runId/events", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const afterSeqHeader = req.header("last-event-id") ?? req.query.afterSequence;
  const afterSequence =
    typeof afterSeqHeader === "string" && /^\d+$/.test(afterSeqHeader.trim())
      ? Number(afterSeqHeader.trim())
      : undefined;

  let clientClosed = false;
  req.on("close", () => {
    clientClosed = true;
  });

  try {
    const sub = await subscribeDeepWorkRunEventsForUser(
      userId,
      req.params.runId,
      afterSequence,
      (event) => {
        if (clientClosed || res.writableEnded) return;
        try {
          const safeEvent = redactSecretsInObject(event);
          res.write(`id: ${safeEvent.sequence}\n`);
          res.write(`event: ${safeEvent.type}\n`);
          res.write(`data: ${JSON.stringify(safeEvent)}\n\n`);
        } catch {
          // Ignore closed socket
        }
      },
    );

    if (!sub) {
      if (!res.writableEnded) {
        res.status(404).json({ error: "DeepWork run not found." });
      }
      return;
    }

    if (clientClosed || res.writableEnded) {
      sub.unsubscribe();
      return;
    }

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();

    for (const event of sub.replay) {
      if (clientClosed || res.writableEnded) break;
      const safeEvent = redactSecretsInObject(event);
      res.write(`id: ${safeEvent.sequence}\n`);
      res.write(`event: ${safeEvent.type}\n`);
      res.write(`data: ${JSON.stringify(safeEvent)}\n\n`);
    }

    const pingTimer = setInterval(() => {
      if (clientClosed || res.writableEnded) return;
      try {
        res.write(": ping\n\n");
      } catch {
        // Ignore closed socket
      }
    }, 15_000);
    pingTimer.unref?.();

    req.on("close", () => {
      clientClosed = true;
      clearInterval(pingTimer);
      sub.unsubscribe();
    });
  } catch (err) {
    if (!res.headersSent && !res.writableEnded) {
      res.status(500).json({
        error: redactSecrets(
          err instanceof Error ? err.message : "Failed to subscribe to DeepWork events.",
        ),
      });
    }
  }
});

router.post("/eren/deepwork/:runId/pause", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const reason =
    typeof req.body?.reason === "string" && req.body.reason.trim()
      ? req.body.reason.trim()
      : undefined;
  try {
    const run = await pauseDeepWorkRunForUser(userId, req.params.runId, reason);
    if (!run) {
      res.status(404).json({ error: "DeepWork run not found." });
      return;
    }
    res.status(200).json({ run });
  } catch (err) {
    res.status(500).json({
      error: redactSecrets(
        err instanceof Error ? err.message : "Failed to pause DeepWork run.",
      ),
    });
  }
});

router.post("/eren/deepwork/:runId/resume", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  try {
    const run = await resumeDeepWorkRunForUser(userId, req.params.runId);
    if (!run) {
      res.status(404).json({ error: "DeepWork run not found." });
      return;
    }
    res.status(200).json({ run });
  } catch (err) {
    res.status(500).json({
      error: redactSecrets(
        err instanceof Error ? err.message : "Failed to resume DeepWork run.",
      ),
    });
  }
});

router.post("/eren/deepwork/:runId/cancel", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const reason =
    typeof req.body?.reason === "string" && req.body.reason.trim()
      ? req.body.reason.trim()
      : undefined;
  try {
    const run = await cancelDeepWorkRunForUser(userId, req.params.runId, reason);
    if (!run) {
      res.status(404).json({ error: "DeepWork run not found." });
      return;
    }
    res.status(200).json({ run });
  } catch (err) {
    res.status(500).json({
      error: redactSecrets(
        err instanceof Error ? err.message : "Failed to cancel DeepWork run.",
      ),
    });
  }
});

router.patch("/eren/deepwork/:runId/budget", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const patch = {
    ...(typeof req.body?.maxDurationMs === "number"
      ? { maxDurationMs: req.body.maxDurationMs }
      : {}),
    ...(typeof req.body?.maxTokens === "number"
      ? { maxTokens: req.body.maxTokens }
      : {}),
    ...(typeof req.body?.maxSteps === "number"
      ? { maxSteps: req.body.maxSteps }
      : {}),
    ...(typeof req.body?.maxCostUsd === "number"
      ? { maxCostUsd: req.body.maxCostUsd }
      : {}),
  };
  try {
    const run = await updateDeepWorkBudgetForUser(userId, req.params.runId, patch);
    if (!run) {
      res.status(404).json({ error: "DeepWork run not found." });
      return;
    }
    res.status(200).json({ run });
  } catch (err) {
    res.status(500).json({
      error: redactSecrets(
        err instanceof Error ? err.message : "Failed to update DeepWork budget.",
      ),
    });
  }
});

router.post("/eren/deepwork/:runId/approve", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const decision =
    req.body?.decision === "approved" || req.body?.decision === "rejected"
      ? req.body.decision
      : null;
  if (!decision) {
    res.status(400).json({ error: "decision must be 'approved' or 'rejected'." });
    return;
  }
  const note =
    typeof req.body?.note === "string" && req.body.note.trim()
      ? req.body.note.trim()
      : undefined;
  try {
    const run = await resolveDeepWorkApprovalForUser({
      userId,
      runId: req.params.runId,
      decision,
      note,
    });
    if (!run) {
      res.status(404).json({ error: "DeepWork run not found." });
      return;
    }
    res.status(200).json({ run });
  } catch (err) {
    res.status(500).json({
      error: redactSecrets(
        err instanceof Error ? err.message : "Failed to resolve DeepWork approval.",
      ),
    });
  }
});

const RESERVED_EREN_PREVIEW_SEGMENTS = new Set([
  "token",
  "info",
  "files",
  "file",
  "events",
  "dev-server",
  "diagnostics",
]);

export const erenPreviewPublicRouter: IRouter = Router();

// ALL HTTP methods (GET/HEAD/POST/PUT/PATCH/DELETE/OPTIONS) on /api/eren/preview/<token>/*
// Token-authorized preview proxy (full HTTP methods + WS upgrade when a dev server is running;
// read-only GET/HEAD for static workspace fallback; no host cookie auth required because
// sandboxed iframes without allow-same-origin have an opaque null origin).
erenPreviewPublicRouter.use("/eren/preview/:token", async (req, res, next) => {
  const rawParam = req.params.token || "";
  if (RESERVED_EREN_PREVIEW_SEGMENTS.has(rawParam)) {
    next();
    return;
  }
  let token: string;
  try {
    token = decodeURIComponent(rawParam);
  } catch {
    applyPreviewSecurityHeaders(res);
    res.status(400).type("text/plain").send("Invalid preview token encoding.");
    return;
  }
  const fullOriginal = req.originalUrl || req.url || "/";
  const qIdx = fullOriginal.indexOf("?");
  const pathnameOnly = qIdx >= 0 ? fullOriginal.slice(0, qIdx) : fullOriginal;
  const searchOnly = qIdx >= 0 ? fullOriginal.slice(qIdx) : "";
  const encodedBase = `/api/eren/preview/${encodeURIComponent(token)}`;
  const rawBase = `/api/eren/preview/${rawParam}`;

  if (pathnameOnly === encodedBase || pathnameOnly === rawBase) {
    applyPreviewSecurityHeaders(res);
    res.redirect(302, `${encodedBase}/${searchOnly}`);
    return;
  }

  const subpath = req.url || "/";
  await serveErenPreviewRequest({
    token,
    rawSubpath: subpath,
    baseTokenPrefix: encodedBase,
    req,
    res,
  });
});

export default router;
