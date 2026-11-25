import express, {
  Router,
  type IRouter,
  type NextFunction,
  type Request,
  type Response,
} from "express";
import {
  defaultCloudBrowserManager,
  type BrowserObservationMode,
} from "../eren/browser";
import {
  advanceWorkflowExecution,
  cancelWorkflowExecution,
  createAutonomousWorkflow,
  decideWorkflowApprovalAndAdvance,
  getWorkflowSnapshotForUser,
  listWorkflowsForUser,
  pauseWorkflowExecution,
  recoverWorkflowAfterCrash,
  resumeWorkflowExecution,
  type WorkflowDomain,
} from "../eren/workflows";
import {
  checkModelRuntimeReadiness,
  listAllSupportedModelCapabilities,
} from "../eren/model-router";
import { SESSION_COOKIE } from "../lib/auth";
import { logger } from "../lib/logger";
import {
  enforceUserRateLimit,
  UserRateLimitError,
} from "../ruflo/phase13-governance";
import {
  advanceMobileAutonomyTask,
  cancelMobileAutonomyTask,
  createMobileAutonomyTask,
  decideTaskApproval,
  deleteVisualArtifact,
  disconnectUserIntegration,
  discoverExecutionEnvironments,
  getCapabilityRegistrySnapshot,
  getVisualArtifactContent,
  getWorkerStatus,
  listMobileAutonomyTasks,
  getMobileAutonomyTaskDetail,
  listUserIntegrations,
  listUserWebSessions,
  OFFICIAL_PROVIDERS,
  orchestrateExecutionEnvironment,
  pauseMobileAutonomyTask,
  registerOrUpdateWebSession,
  resumeHumanHandoffTask,
  resumeMobileAutonomyTask,
  revokeUserWebSession,
  subscribeTaskEvents,
  upsertUserIntegration,
  ingestVisualArtifact,
  wakeMobileAutonomyWorker,
  type OfficialIntegrationProvider,
  type RetentionPolicy,
} from "../mobile-autonomy";
import type {
  ExecutionChannel,
  MobileAutonomyTaskStatus,
  ModelRoutingCategory,
} from "@workspace/db";

const router: IRouter = Router();
const uploadJsonParser = express.json({ limit: "8mb" });

function requireUserId(req: Request, res: Response): string | undefined {
  const userId = req.authUser?.id;
  if (!userId) {
    res
      .status(401)
      .json({ error: "Authentication required.", code: "unauthorized" });
    return undefined;
  }
  return userId;
}

function isMutatingMethod(method: string): boolean {
  return (
    method === "POST" ||
    method === "PUT" ||
    method === "PATCH" ||
    method === "DELETE"
  );
}

function enforceRouteRateLimit(
  res: Response,
  userId: string,
  bucket: "mobile_autonomy_mutation" | "mobile_autonomy_upload",
): boolean {
  try {
    enforceUserRateLimit(userId, bucket);
    return true;
  } catch (err) {
    if (err instanceof UserRateLimitError) {
      res.setHeader("Retry-After", String(err.retryAfterSeconds));
      res.status(429).json({
        error: err.message,
        code: "rate_limited",
        retryAfterSeconds: err.retryAfterSeconds,
      });
      return false;
    }
    throw err;
  }
}

/**
 * CSRF & Origin verification for cookie-authenticated mutations.
 * Allows requests using explicit X-Cosmic-Session / Bearer token or
 * exact same-host / APP_URL / localhost-to-localhost Origin headers.
 */
function csrfOriginGuard(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (!isMutatingMethod(req.method)) {
    next();
    return;
  }
  const hasCookieAuth = Boolean(req.cookies?.[SESSION_COOKIE]);
  const hasTokenHeader = Boolean(
    req.headers["x-cosmic-session"] || req.headers.authorization,
  );
  if (!hasCookieAuth && hasTokenHeader) {
    next();
    return;
  }
  const origin = typeof req.headers.origin === "string" ? req.headers.origin : "";
  const forwardedHost =
    typeof req.headers["x-forwarded-host"] === "string"
      ? req.headers["x-forwarded-host"].split(",")[0]?.trim()
      : "";
  const host = (
    forwardedHost ||
    (typeof req.headers.host === "string" ? req.headers.host : "")
  ).toLowerCase();

  if (origin) {
    try {
      const originUrl = new URL(origin);
      const originHost = originUrl.host.toLowerCase();
      const originHostname = originUrl.hostname.toLowerCase();
      const hostNameOnly = host.split(":")[0] || "";
      const isSameHost = Boolean(host) && originHost === host;
      const isAppUrl = Boolean(
        process.env.APP_URL &&
          new URL(process.env.APP_URL).origin.toLowerCase() ===
            originUrl.origin.toLowerCase(),
      );
      const isLocalPair =
        (originHostname === "localhost" || originHostname === "127.0.0.1") &&
        (hostNameOnly === "localhost" || hostNameOnly === "127.0.0.1");

      if (isSameHost || isAppUrl || isLocalPair) {
        next();
        return;
      }
    } catch {
      res.status(403).json({ error: "Invalid Origin header.", code: "csrf_rejected" });
      return;
    }
    res.status(403).json({ error: "Cross-origin mutation rejected.", code: "csrf_rejected" });
    return;
  }

  if (hasCookieAuth && !hasTokenHeader) {
    const secFetchSite = String(req.headers["sec-fetch-site"] ?? "").toLowerCase();
    if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "same-site") {
      res.status(403).json({
        error: "CSRF validation failed for cross-site request.",
        code: "csrf_rejected",
      });
      return;
    }
    if (req.headers["x-requested-with"] !== "cosmic-agent" && !secFetchSite) {
      res.status(403).json({
        error: "CSRF verification requires same-origin header or X-Requested-With.",
        code: "csrf_rejected",
      });
      return;
    }
  }
  next();
}

router.use("/mobile-autonomy", csrfOriginGuard);

router.get("/mobile-autonomy/capabilities", (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  res.json(getCapabilityRegistrySnapshot());
});

router.get("/mobile-autonomy/environments", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const discovered = await discoverExecutionEnvironments(userId);
  res.json(discovered);
});

router.post("/mobile-autonomy/orchestrate", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const goal = typeof req.body?.goal === "string" ? req.body.goal.trim() : "";
  if (!goal) {
    res.status(400).json({ error: "goal is required.", code: "invalid_request" });
    return;
  }
  const decision = await orchestrateExecutionEnvironment({
    userId,
    goal,
    preferredChannel:
      typeof req.body?.preferredChannel === "string"
        ? (req.body.preferredChannel as ExecutionChannel)
        : undefined,
    capabilityId:
      typeof req.body?.capabilityId === "string"
        ? req.body.capabilityId.trim()
        : undefined,
    targetUrl:
      typeof req.body?.targetUrl === "string"
        ? req.body.targetUrl.trim()
        : undefined,
    sourceSurface:
      req.body?.sourceSurface === "website" || req.body?.sourceSurface === "pwa"
        ? req.body.sourceSurface
        : "api",
  });
  res.json(decision);
});

router.get("/mobile-autonomy/models", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  res.json({
    models: listAllSupportedModelCapabilities(),
    worker: getWorkerStatus(),
    readiness: await checkModelRuntimeReadiness(userId),
  });
});

router.get("/mobile-autonomy/tasks", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const status =
    typeof req.query.status === "string" && req.query.status.trim()
      ? (req.query.status.trim() as MobileAutonomyTaskStatus)
      : undefined;
  const tasks = await listMobileAutonomyTasks(userId, { status });
  const usageSummary = tasks.reduce(
    (acc, t) => {
      acc.totalTokens += t.tokensUsed;
      acc.inputTokens += t.inputTokensUsed;
      acc.outputTokens += t.outputTokensUsed;
      acc.estimatedCostMicroUsd += t.estimatedCostMicroUsd ?? 0;
      acc.modelCalls += t.resourceUsage?.modelCalls ?? 0;
      acc.browserActions += t.resourceUsage?.browserActions ?? 0;
      acc.activeCount +=
        t.status !== "COMPLETED" && t.status !== "FAILED" && t.status !== "CANCELLED"
          ? 1
          : 0;
      return acc;
    },
    {
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      estimatedCostMicroUsd: 0,
      modelCalls: 0,
      browserActions: 0,
      activeCount: 0,
    },
  );
  res.json({ tasks, usageSummary, worker: getWorkerStatus() });
});

router.post("/mobile-autonomy/tasks", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  if (!enforceRouteRateLimit(res, userId, "mobile_autonomy_mutation")) return;

  const goal = typeof req.body?.goal === "string" ? req.body.goal.trim() : "";
  if (!goal) {
    res.status(400).json({ error: "Task 'goal' is required.", code: "invalid_request" });
    return;
  }

  try {
    const preferredChannel =
      typeof req.body?.preferredChannel === "string"
        ? (req.body.preferredChannel as ExecutionChannel)
        : undefined;
    const capabilityId =
      typeof req.body?.capabilityId === "string"
        ? req.body.capabilityId.trim()
        : undefined;
    const targetUrl =
      typeof req.body?.targetUrl === "string"
        ? req.body.targetUrl.trim()
        : undefined;
    const idempotencyKey =
      typeof req.body?.idempotencyKey === "string"
        ? req.body.idempotencyKey.trim()
        : undefined;
    const title =
      typeof req.body?.title === "string" ? req.body.title.trim() : undefined;
    const projectId =
      typeof req.body?.projectId === "string" ? req.body.projectId.trim() : "default";
    const tokenBudget =
      typeof req.body?.tokenBudget === "number" ? req.body.tokenBudget : undefined;
    const deadlineMs =
      typeof req.body?.deadlineMs === "number" ? req.body.deadlineMs : undefined;
    const maxRuntimeMs =
      typeof req.body?.maxRuntimeMs === "number" ? req.body.maxRuntimeMs : undefined;
    const modelCategory =
      req.body?.modelCategory === "flash_lite" ||
      req.body?.modelCategory === "gemma" ||
      req.body?.modelCategory === "vision" ||
      req.body?.modelCategory === "advanced"
        ? (req.body.modelCategory as ModelRoutingCategory)
        : undefined;
    const executionMode =
      req.body?.executionMode === "eren_loop" ? "eren_loop" : "capability";
    const observationMode =
      req.body?.observationMode === "adaptive" ||
      req.body?.observationMode === "dom_only" ||
      req.body?.observationMode === "full_visual"
        ? (req.body.observationMode as BrowserObservationMode)
        : undefined;
    const browserSessionId =
      typeof req.body?.browserSessionId === "string" &&
      req.body.browserSessionId.trim()
        ? req.body.browserSessionId.trim()
        : undefined;
    const sourceSurface =
      req.body?.sourceSurface === "website" || req.body?.sourceSurface === "pwa"
        ? req.body.sourceSurface
        : undefined;
    const provider =
      req.body?.provider === "instagram_professional" ||
      req.body?.provider === "google_workspace" ||
      req.body?.provider === "webhook_official"
        ? req.body.provider
        : undefined;

    const result = await createMobileAutonomyTask({
      userId,
      projectId,
      sourceSurface,
      title,
      goal,
      preferredChannel,
      capabilityId,
      targetUrl,
      provider,
      actionPayload:
        req.body?.actionPayload && typeof req.body.actionPayload === "object"
          ? req.body.actionPayload
          : undefined,
      idempotencyKey,
      tokenBudget,
      deadlineMs,
      maxRuntimeMs,
      modelCategory,
      executionMode,
      observationMode,
      browserSessionId,
      resourceBudgets:
        req.body?.resourceBudgets && typeof req.body.resourceBudgets === "object"
          ? req.body.resourceBudgets
          : undefined,
      steps: Array.isArray(req.body?.steps) ? req.body.steps : undefined,
      autoExecute: req.body?.autoExecute !== false,
      hasApproval: req.body?.hasApproval === true,
    });
    if (req.body?.autoExecute === false) {
      wakeMobileAutonomyWorker();
    }
    res.status(result.deduplicated ? 200 : 201).json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to create task.";
    res.status(400).json({ error: message, code: "task_creation_failed" });
  }
});

router.get("/mobile-autonomy/tasks/:taskId", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const detail = await getMobileAutonomyTaskDetail(userId, req.params.taskId);
  if (!detail) {
    res.status(404).json({ error: "Task not found.", code: "not_found" });
    return;
  }
  const browserDetail = detail.task.browserSessionId
    ? await defaultCloudBrowserManager
        .getSessionDetail(userId, detail.task.browserSessionId)
        .catch(() => null)
    : null;
  res.json({
    ...detail,
    browserSession: browserDetail?.session ?? null,
    browserTabs: browserDetail?.tabs ?? [],
  });
});

router.post(
  "/mobile-autonomy/tasks/:taskId/browser/reattach",
  async (req, res) => {
    const userId = requireUserId(req, res);
    if (!userId) return;
    if (!enforceRouteRateLimit(res, userId, "mobile_autonomy_mutation")) return;

    const detail = await getMobileAutonomyTaskDetail(userId, req.params.taskId);
    if (!detail) {
      res.status(404).json({ error: "Task not found.", code: "not_found" });
      return;
    }
    if (!detail.task.browserSessionId) {
      res.status(400).json({
        error: "This task does not have an attached Cloud Browser session.",
      });
      return;
    }
    try {
      const resumed = await defaultCloudBrowserManager.resumeSession(
        userId,
        detail.task.browserSessionId,
      );
      res.json(resumed);
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : "Failed to reattach browser session.";
      res.status(/not found/i.test(msg) ? 404 : 400).json({ error: msg });
    }
  },
);

router.get("/mobile-autonomy/tasks/:taskId/events", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const detail = await getMobileAutonomyTaskDetail(userId, req.params.taskId);
  if (!detail) {
    res.status(404).json({ error: "Task not found.", code: "not_found" });
    return;
  }

  const headerLastId = Number.parseInt(
    String(req.headers["last-event-id"] ?? "0"),
    10,
  );
  const queryAfterSeq = Number.parseInt(
    String(req.query.afterSequence ?? "0"),
    10,
  );
  const afterSequence = Math.max(
    0,
    Number.isFinite(headerLastId) ? headerLastId : 0,
    Number.isFinite(queryAfterSeq) ? queryAfterSeq : 0,
  );

  res.status(200);
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();
  res.write("retry: 3000\n\n");

  let lastSentSeq = afterSequence;
  for (const ev of detail.events) {
    if (ev.sequence > afterSequence) {
      res.write(
        `id: ${ev.sequence}\nevent: snapshot_event\ndata: ${JSON.stringify(ev)}\n\n`,
      );
      lastSentSeq = Math.max(lastSentSeq, ev.sequence);
    }
  }

  let closed = false;
  const unsub = subscribeTaskEvents(req.params.taskId, (ev) => {
    if (
      closed ||
      res.writableEnded ||
      ev.userId !== userId ||
      ev.sequence <= lastSentSeq
    ) {
      return;
    }
    lastSentSeq = ev.sequence;
    res.write(
      `id: ${ev.sequence}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`,
    );
  });

  const heartbeat = setInterval(() => {
    if (!closed && !res.writableEnded) {
      res.write(": heartbeat\n\n");
    }
  }, 15_000);

  req.on("close", () => {
    closed = true;
    clearInterval(heartbeat);
    unsub();
  });
});

router.post("/mobile-autonomy/tasks/:taskId/pause", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  if (!enforceRouteRateLimit(res, userId, "mobile_autonomy_mutation")) return;
  try {
    const reason =
      typeof req.body?.reason === "string" ? req.body.reason.trim() : undefined;
    const task = await pauseMobileAutonomyTask(userId, req.params.taskId, reason);
    res.json({ task });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to pause task.";
    res.status(msg.includes("not found") ? 404 : 400).json({ error: msg });
  }
});

router.post("/mobile-autonomy/tasks/:taskId/resume", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  if (!enforceRouteRateLimit(res, userId, "mobile_autonomy_mutation")) return;
  try {
    const task = await resumeMobileAutonomyTask(userId, req.params.taskId, {
      autoAdvance: req.body?.autoAdvance !== false,
    });
    res.json({ task });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to resume task.";
    res.status(msg.includes("not found") ? 404 : 400).json({ error: msg });
  }
});

router.post("/mobile-autonomy/tasks/:taskId/cancel", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  if (!enforceRouteRateLimit(res, userId, "mobile_autonomy_mutation")) return;
  try {
    const task = await cancelMobileAutonomyTask(userId, req.params.taskId);
    res.json({ task });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to cancel task.";
    res.status(msg.includes("not found") ? 404 : 400).json({ error: msg });
  }
});

router.post("/mobile-autonomy/tasks/:taskId/approve", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  if (!enforceRouteRateLimit(res, userId, "mobile_autonomy_mutation")) return;
  const approved = req.body?.approved === true;
  const note =
    typeof req.body?.note === "string" ? req.body.note.trim() : undefined;
  const expectedParamsHash =
    typeof req.body?.expectedParamsHash === "string"
      ? req.body.expectedParamsHash.trim()
      : undefined;
  try {
    const task = await decideTaskApproval({
      userId,
      taskId: req.params.taskId,
      approved,
      note,
      expectedParamsHash,
    });
    res.json({ task });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Approval decision failed.";
    res.status(msg.includes("not found") ? 404 : 400).json({ error: msg });
  }
});

router.get("/mobile-autonomy/workflows", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const limitRaw = Number.parseInt(String(req.query.limit ?? "20"), 10);
  const workflows = await listWorkflowsForUser(
    userId,
    Number.isFinite(limitRaw) ? limitRaw : 20,
  );
  res.json({ workflows });
});

router.post("/mobile-autonomy/workflows", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  if (!enforceRouteRateLimit(res, userId, "mobile_autonomy_mutation")) return;

  const objective =
    typeof req.body?.objective === "string" ? req.body.objective.trim() : "";
  if (!objective) {
    res.status(400).json({ error: "objective is required.", code: "invalid_input" });
    return;
  }

  try {
    const created = await createAutonomousWorkflow({
      userId,
      projectId:
        typeof req.body?.projectId === "string" ? req.body.projectId.trim() : "default",
      title: typeof req.body?.title === "string" ? req.body.title.trim() : undefined,
      objective,
      domain:
        typeof req.body?.domain === "string"
          ? (req.body.domain as WorkflowDomain)
          : undefined,
      urls: Array.isArray(req.body?.urls)
        ? req.body.urls.filter((u: unknown): u is string => typeof u === "string")
        : undefined,
      targetUrl:
        typeof req.body?.targetUrl === "string" ? req.body.targetUrl.trim() : undefined,
      publishRequested: req.body?.publishRequested === true,
      sendRequested: req.body?.sendRequested === true,
      customSteps: Array.isArray(req.body?.customSteps) ? req.body.customSteps : undefined,
      payload:
        req.body?.payload && typeof req.body.payload === "object"
          ? req.body.payload
          : undefined,
      maxRuntimeMs:
        typeof req.body?.maxRuntimeMs === "number" ? req.body.maxRuntimeMs : undefined,
    });

    const workflow =
      req.body?.autoExecute !== false
        ? await advanceWorkflowExecution({
            userId,
            workflowId: created.workflow.workflowId,
          })
        : created.workflow;
    res.status(201).json({ workflow, taskId: created.taskId });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to create workflow.";
    res.status(400).json({ error: msg, code: "workflow_creation_failed" });
  }
});

router.get("/mobile-autonomy/workflows/:workflowId", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const workflow = await getWorkflowSnapshotForUser(userId, req.params.workflowId);
  if (!workflow) {
    res.status(404).json({ error: "Workflow not found.", code: "not_found" });
    return;
  }
  res.json({ workflow });
});

router.post("/mobile-autonomy/workflows/:workflowId/pause", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  if (!enforceRouteRateLimit(res, userId, "mobile_autonomy_mutation")) return;
  try {
    const workflow = await pauseWorkflowExecution(userId, req.params.workflowId);
    res.json({ workflow });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Pause workflow failed.";
    res.status(msg.includes("not found") ? 404 : 400).json({ error: msg });
  }
});

router.post("/mobile-autonomy/workflows/:workflowId/resume", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  if (!enforceRouteRateLimit(res, userId, "mobile_autonomy_mutation")) return;
  try {
    const workflow = await resumeWorkflowExecution({
      userId,
      workflowId: req.params.workflowId,
    });
    res.json({ workflow });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Resume workflow failed.";
    res.status(msg.includes("not found") ? 404 : 400).json({ error: msg });
  }
});

router.post("/mobile-autonomy/workflows/:workflowId/cancel", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  if (!enforceRouteRateLimit(res, userId, "mobile_autonomy_mutation")) return;
  try {
    const workflow = await cancelWorkflowExecution(userId, req.params.workflowId);
    res.json({ workflow });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Cancel workflow failed.";
    res.status(msg.includes("not found") ? 404 : 400).json({ error: msg });
  }
});

router.post("/mobile-autonomy/workflows/:workflowId/recover", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  if (!enforceRouteRateLimit(res, userId, "mobile_autonomy_mutation")) return;
  try {
    const workflow = await recoverWorkflowAfterCrash({
      userId,
      workflowId: req.params.workflowId,
    });
    res.json({ workflow });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Recover workflow failed.";
    res.status(msg.includes("not found") ? 404 : 400).json({ error: msg });
  }
});

router.post("/mobile-autonomy/approvals/:approvalId/decide", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  if (!enforceRouteRateLimit(res, userId, "mobile_autonomy_mutation")) return;
  const approved =
    req.body?.approved === true || req.body?.decision === "approved";
  try {
    const result = await decideWorkflowApprovalAndAdvance({
      userId,
      approvalId: req.params.approvalId,
      decision: approved ? "approved" : "rejected",
      note: typeof req.body?.note === "string" ? req.body.note.trim() : undefined,
      expectedParamsHash:
        typeof req.body?.expectedParamsHash === "string"
          ? req.body.expectedParamsHash.trim()
          : undefined,
    });
    res.json(result);
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Approval decision failed.";
    res.status(msg.includes("not found") ? 404 : 400).json({ error: msg });
  }
});

router.post("/mobile-autonomy/tasks/:taskId/advance", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  if (!enforceRouteRateLimit(res, userId, "mobile_autonomy_mutation")) return;
  try {
    const task = await advanceMobileAutonomyTask({
      userId,
      taskId: req.params.taskId,
      hasApproval: req.body?.hasApproval === true,
    });
    res.json({ task });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Advance failed.";
    res.status(msg.includes("not found") ? 404 : 400).json({ error: msg });
  }
});

router.post(
  "/mobile-autonomy/tasks/:taskId/handoff/resume",
  uploadJsonParser,
  async (req, res) => {
    const userId = requireUserId(req, res);
    if (!userId) return;
    if (!enforceRouteRateLimit(res, userId, "mobile_autonomy_upload")) return;
    try {
      const note =
        typeof req.body?.note === "string" ? req.body.note.trim() : undefined;
      const screenshotBase64 =
        typeof req.body?.screenshotBase64 === "string"
          ? req.body.screenshotBase64
          : undefined;
      const screenshotMime =
        typeof req.body?.screenshotMime === "string"
          ? req.body.screenshotMime
          : undefined;
      const retentionPolicy =
        typeof req.body?.retentionPolicy === "string"
          ? (req.body.retentionPolicy as RetentionPolicy)
          : undefined;

      const result = await resumeHumanHandoffTask({
        userId,
        taskId: req.params.taskId,
        note,
        screenshotBase64,
        screenshotMime,
        retentionPolicy,
      });
      res.json(result);
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : "Failed to resume handoff.";
      res.status(msg.includes("not found") ? 404 : 400).json({ error: msg });
    }
  },
);

router.post(
  "/mobile-autonomy/tasks/:taskId/artifacts",
  uploadJsonParser,
  async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  if (!enforceRouteRateLimit(res, userId, "mobile_autonomy_upload")) return;

  const detail = await getMobileAutonomyTaskDetail(userId, req.params.taskId);
  if (!detail) {
    res.status(404).json({ error: "Task not found.", code: "not_found" });
    return;
  }

  const base64Data =
    typeof req.body?.base64Data === "string" ? req.body.base64Data : "";
  const declaredMime =
    typeof req.body?.mimeType === "string" ? req.body.mimeType : undefined;
  const retentionPolicy =
    typeof req.body?.retentionPolicy === "string"
      ? (req.body.retentionPolicy as RetentionPolicy)
      : "ttl_24h";
  const kind =
    req.body?.kind === "share_target" ? "share_target" : "screenshot";

  try {
    const artifact = await ingestVisualArtifact({
      taskId: detail.task.id,
      userId,
      kind,
      base64Data,
      declaredMime,
      retentionPolicy,
      promptHint: detail.task.goal,
    });
    res.status(201).json({ artifact });
  } catch (err) {
    const msg =
      err instanceof Error ? err.message : "Visual artifact ingestion failed.";
    res.status(400).json({ error: msg, code: "invalid_visual_artifact" });
  }
});

router.get("/mobile-autonomy/artifacts/:artifactId", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const loaded = await getVisualArtifactContent(userId, req.params.artifactId);
  if (!loaded) {
    res.status(404).json({ error: "Artifact not found or expired.", code: "not_found" });
    return;
  }
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "no-store");
  if (req.query.raw === "1") {
    if (!loaded.buffer) {
      res.status(404).json({ error: "Raw image binary unavailable (ephemeral policy)." });
      return;
    }
    res.setHeader("Content-Type", loaded.artifact.mimeType);
    res.send(loaded.buffer);
    return;
  }
  res.json({
    artifact: loaded.artifact,
    base64Data: loaded.buffer ? loaded.buffer.toString("base64") : null,
  });
});

router.delete("/mobile-autonomy/artifacts/:artifactId", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const deleted = await deleteVisualArtifact(userId, req.params.artifactId);
  if (!deleted) {
    res.status(404).json({ error: "Artifact not found.", code: "not_found" });
    return;
  }
  res.json({ deleted: true });
});

router.get("/mobile-autonomy/integrations", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const integrations = await listUserIntegrations(userId);
  res.json({ integrations });
});

router.post("/mobile-autonomy/integrations", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  if (!enforceRouteRateLimit(res, userId, "mobile_autonomy_mutation")) return;

  const provider =
    typeof req.body?.provider === "string" ? req.body.provider.trim() : "";
  if (
    !OFFICIAL_PROVIDERS.includes(provider as OfficialIntegrationProvider)
  ) {
    res.status(400).json({
      error: `Unsupported provider '${provider}'. Allowed: ${OFFICIAL_PROVIDERS.join(", ")}.`,
      code: "invalid_provider",
    });
    return;
  }

  const accountLabel =
    typeof req.body?.accountLabel === "string"
      ? req.body.accountLabel.trim()
      : provider;
  const accountType =
    typeof req.body?.accountType === "string"
      ? req.body.accountType.trim()
      : "standard";
  const scopes = Array.isArray(req.body?.scopes)
    ? req.body.scopes.map((s: unknown) => String(s).trim()).filter(Boolean)
    : [];
  const accessToken =
    typeof req.body?.accessToken === "string"
      ? req.body.accessToken.trim()
      : undefined;

  try {
    const integration = await upsertUserIntegration({
      userId,
      provider: provider as OfficialIntegrationProvider,
      accountLabel,
      accountType,
      scopes,
      accessToken,
      expiresAt:
        typeof req.body?.expiresAt === "string" ? req.body.expiresAt : null,
      metadata:
        req.body?.metadata && typeof req.body.metadata === "object"
          ? req.body.metadata
          : undefined,
      verifyRemote: req.body?.verifyRemote === true,
    });
    res.status(integration.eligible ? 200 : 422).json({ integration });
  } catch (err) {
    logger.warn({ err }, "Integration upsert failed");
    res.status(400).json({
      error: err instanceof Error ? err.message : "Failed to save integration.",
    });
  }
});

router.delete("/mobile-autonomy/integrations/:provider", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const provider = req.params.provider as OfficialIntegrationProvider;
  const removed = await disconnectUserIntegration(userId, provider);
  if (!removed) {
    res.status(404).json({ error: "Integration not found.", code: "not_found" });
    return;
  }
  res.json({ disconnected: true });
});

router.get("/mobile-autonomy/web-sessions", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const sessions = await listUserWebSessions(userId);
  res.json({ sessions });
});

router.post("/mobile-autonomy/web-sessions/heartbeat", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const platformRaw = String(req.body?.platform ?? "other");
  const platform =
    platformRaw === "android_chrome" ||
    platformRaw === "desktop_browser" ||
    platformRaw === "pwa_standalone"
      ? platformRaw
      : "other";

  const pushSubscription =
    req.body?.pushSubscription &&
    typeof req.body.pushSubscription === "object" &&
    !Array.isArray(req.body.pushSubscription)
      ? (req.body.pushSubscription as Record<string, unknown>)
      : null;

  const session = await registerOrUpdateWebSession({
    userId,
    sessionId:
      typeof req.body?.sessionId === "string" ? req.body.sessionId : undefined,
    deviceLabel:
      typeof req.body?.deviceLabel === "string" && req.body.deviceLabel.trim()
        ? req.body.deviceLabel.trim()
        : "Connected browser session",
    userAgentSummary: String(req.headers["user-agent"] ?? "Unknown UA").slice(
      0,
      180,
    ),
    platform,
    pwaInstalled: req.body?.pwaInstalled === true,
    displayMode:
      typeof req.body?.displayMode === "string"
        ? req.body.displayMode
        : "browser",
    capabilities:
      req.body?.capabilities && typeof req.body.capabilities === "object"
        ? req.body.capabilities
        : {},
    pushSubscription,
  });
  res.json({ session });
});

router.delete("/mobile-autonomy/web-sessions/:sessionId", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const revoked = await revokeUserWebSession(userId, req.params.sessionId);
  if (!revoked) {
    res.status(404).json({ error: "Web session not found." });
    return;
  }
  res.json({ revoked: true });
});

export default router;
