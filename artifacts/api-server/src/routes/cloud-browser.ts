import {
  Router,
  type IRouter,
  type NextFunction,
  type Request,
  type Response,
} from "express";
import {
  ANDROID_CAPABILITY_BOUNDARY_AUDIT,
  defaultCloudBrowserManager,
  runVisualComputerUseLoop,
  type BrowserActionRequest,
  type BrowserObservationMode,
  type BrowserViewportPreset,
  type CloudBrowserSessionManager,
} from "../eren/browser";
import { SESSION_COOKIE } from "../lib/auth";
import { redactSecrets } from "../lib/redact-secrets";
import {
  enforceUserRateLimit,
  UserRateLimitError,
} from "../ruflo/phase13-governance";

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

function enforceBrowserRateLimit(
  res: Response,
  userId: string,
  bucket: "cloud_browser_mutation" | "cloud_browser_action",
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
      const appUrlOrigin = process.env.APP_URL
        ? new URL(process.env.APP_URL).origin.toLowerCase()
        : null;
      const isLocalPair =
        (originUrl.hostname === "localhost" ||
          originUrl.hostname === "127.0.0.1") &&
        (host.startsWith("localhost:") ||
          host.startsWith("127.0.0.1:") ||
          host === "localhost" ||
          host === "127.0.0.1");

      if (
        originHost === host ||
        (appUrlOrigin && originUrl.origin.toLowerCase() === appUrlOrigin) ||
        isLocalPair
      ) {
        next();
        return;
      }
      res.status(403).json({
        error: "Cross-origin browser session mutation blocked.",
        code: "csrf_origin_mismatch",
      });
      return;
    } catch {
      res.status(403).json({
        error: "Invalid Origin header.",
        code: "csrf_invalid_origin",
      });
      return;
    }
  }

  if (hasCookieAuth && !hasTokenHeader) {
    const fetchSite = req.headers["sec-fetch-site"];
    if (
      typeof fetchSite === "string" &&
      fetchSite !== "same-origin" &&
      fetchSite !== "same-site" &&
      fetchSite !== "none"
    ) {
      res.status(403).json({
        error: "Cross-site cookie mutation rejected.",
        code: "csrf_cross_site_blocked",
      });
      return;
    }
  }

  next();
}

export function createCloudBrowserRouter(
  manager: CloudBrowserSessionManager = defaultCloudBrowserManager,
): IRouter {
  const router: IRouter = Router();
  router.use("/eren/browser", csrfOriginGuard);

  router.get("/eren/browser/sessions", async (req, res) => {
    const userId = requireUserId(req, res);
    if (!userId) return;
    try {
      const projectId =
        typeof req.query.projectId === "string"
          ? req.query.projectId.trim()
          : undefined;
      const autonomyTaskId =
        typeof req.query.autonomyTaskId === "string"
          ? req.query.autonomyTaskId.trim()
          : undefined;
      const sessions = await manager.listSessions(userId, {
        projectId,
        autonomyTaskId,
      });
      res.json({ sessions });
    } catch (err) {
      res.status(500).json({
        error: redactSecrets(
          err instanceof Error
            ? err.message
            : "Failed to list Cloud Browser sessions.",
        ),
      });
    }
  });

  router.post("/eren/browser/sessions", async (req, res) => {
    const userId = requireUserId(req, res);
    if (!userId) return;
    if (!enforceBrowserRateLimit(res, userId, "cloud_browser_mutation")) return;

    try {
      const url =
        typeof req.body?.url === "string" ? req.body.url.trim() : undefined;
      const projectId =
        typeof req.body?.projectId === "string" && req.body.projectId.trim()
          ? req.body.projectId.trim()
          : "default";
      const autonomyTaskId =
        typeof req.body?.autonomyTaskId === "string" &&
        req.body.autonomyTaskId.trim()
          ? req.body.autonomyTaskId.trim()
          : undefined;
      const erenSessionId =
        typeof req.body?.erenSessionId === "string" &&
        req.body.erenSessionId.trim()
          ? req.body.erenSessionId.trim()
          : undefined;
      const viewportPreset =
        req.body?.viewportPreset === "mobile" ||
        req.body?.viewportPreset === "tablet" ||
        req.body?.viewportPreset === "desktop" ||
        req.body?.viewportPreset === "custom"
          ? (req.body.viewportPreset as BrowserViewportPreset)
          : "desktop";

      const result = await manager.openSession({
        userId,
        projectId,
        autonomyTaskId,
        erenSessionId,
        url,
        viewportPreset,
        viewportWidth:
          typeof req.body?.viewportWidth === "number"
            ? req.body.viewportWidth
            : undefined,
        viewportHeight:
          typeof req.body?.viewportHeight === "number"
            ? req.body.viewportHeight
            : undefined,
        liveObservationEnabled:
          typeof req.body?.liveObservationEnabled === "boolean"
            ? req.body.liveObservationEnabled
            : undefined,
        screenshotRetentionMs:
          typeof req.body?.screenshotRetentionMs === "number"
            ? req.body.screenshotRetentionMs
            : undefined,
      });
      res.status(201).json(result);
    } catch (err) {
      const msg = redactSecrets(
        err instanceof Error ? err.message : "Failed to open browser session.",
      );
      const status = /SSRF|blocked|Invalid|scheme|Maximum/i.test(msg)
        ? 400
        : 500;
      res.status(status).json({ error: msg });
    }
  });

  router.get("/eren/browser/sessions/:id", async (req, res) => {
    const userId = requireUserId(req, res);
    if (!userId) return;
    try {
      const detail = await manager.getSessionDetail(userId, req.params.id);
      if (!detail) {
        res.status(404).json({ error: "Cloud Browser session not found." });
        return;
      }
      const latestObservation = await manager.getLatestObservation(
        userId,
        req.params.id,
      );
      res.json({
        ...detail,
        latestObservation,
      });
    } catch (err) {
      res.status(500).json({
        error: redactSecrets(
          err instanceof Error
            ? err.message
            : "Failed to load browser session detail.",
        ),
      });
    }
  });

  router.get("/eren/browser/sessions/:id/screenshot", async (req, res) => {
    const userId = requireUserId(req, res);
    if (!userId) return;
    try {
      const screenshotId =
        typeof req.query.screenshotId === "string"
          ? req.query.screenshotId.trim()
          : undefined;
      const art = await manager.getScreenshot(
        userId,
        req.params.id,
        screenshotId,
      );
      if (!art) {
        res.status(404).json({ error: "Screenshot artifact not found." });
        return;
      }
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "no-store");
      if (req.query.raw === "1") {
        res.setHeader("Content-Type", art.mimeType);
        res.send(Buffer.from(art.base64Data, "base64"));
        return;
      }
      res.json({
        screenshotId: art.screenshotId,
        browserSessionId: art.browserSessionId,
        tabId: art.tabId,
        mimeType: art.mimeType,
        base64Data: art.base64Data,
        width: art.width,
        height: art.height,
        byteLength: art.byteLength,
        capturedAt: art.capturedAt,
      });
    } catch (err) {
      res.status(500).json({
        error: redactSecrets(
          err instanceof Error ? err.message : "Failed to load screenshot.",
        ),
      });
    }
  });

  router.post("/eren/browser/sessions/:id/actions", async (req, res) => {
    const userId = requireUserId(req, res);
    if (!userId) return;
    if (!enforceBrowserRateLimit(res, userId, "cloud_browser_action")) return;

    try {
      const actionReq = req.body as BrowserActionRequest | undefined;
      if (!actionReq || typeof actionReq.action !== "string") {
        res.status(400).json({ error: "Request body must specify 'action'." });
        return;
      }
      const result = await manager.executeAction(
        userId,
        req.params.id,
        actionReq,
      );
      const detail = await manager.getSessionDetail(userId, req.params.id);
      res.json({
        result,
        session: detail?.session ?? null,
        tabs: detail?.tabs ?? [],
      });
    } catch (err) {
      const msg = redactSecrets(
        err instanceof Error ? err.message : "Browser action failed.",
      );
      const status = /not found/i.test(msg)
        ? 404
        : /paused|closed|expired|SSRF|blocked/i.test(msg)
          ? 400
          : 500;
      res.status(status).json({ error: msg });
    }
  });

  router.post("/eren/browser/sessions/:id/computer-use", async (req, res) => {
    const userId = requireUserId(req, res);
    if (!userId) return;
    if (!enforceBrowserRateLimit(res, userId, "cloud_browser_action")) return;

    try {
      const goal = typeof req.body?.goal === "string" ? req.body.goal.trim() : "";
      if (!goal) {
        res.status(400).json({ error: "Request body must specify 'goal'." });
        return;
      }
      const result = await runVisualComputerUseLoop({
        userId,
        goal,
        url: typeof req.body?.url === "string" ? req.body.url.trim() : undefined,
        browserManager: manager,
        browserSessionId: req.params.id,
        observationMode:
          req.body?.observationMode === "adaptive" ||
          req.body?.observationMode === "dom_only" ||
          req.body?.observationMode === "full_visual"
            ? (req.body.observationMode as BrowserObservationMode)
            : "full_visual",
        maxSteps:
          typeof req.body?.maxSteps === "number" ? req.body.maxSteps : undefined,
        keepLatestScreenshots:
          typeof req.body?.keepLatestScreenshots === "number"
            ? req.body.keepLatestScreenshots
            : undefined,
        useGemmaDomCompression: req.body?.useGemmaDomCompression === true,
        userHandoffNote:
          typeof req.body?.note === "string" ? req.body.note.trim() : undefined,
      });
      const detail = await manager.getSessionDetail(userId, req.params.id);
      res.json({
        result,
        session: detail?.session ?? null,
        tabs: detail?.tabs ?? [],
      });
    } catch (err) {
      const msg = redactSecrets(
        err instanceof Error ? err.message : "Visual computer-use execution failed.",
      );
      const status = /not found/i.test(msg) ? 404 : /SSRF|blocked|paused|closed|expired/i.test(msg) ? 400 : 500;
      res.status(status).json({ error: msg });
    }
  });

  router.post("/eren/browser/sessions/:id/compact", async (req, res) => {
    const userId = requireUserId(req, res);
    if (!userId) return;
    if (!enforceBrowserRateLimit(res, userId, "cloud_browser_mutation")) return;

    try {
      const detail = await manager.getSessionDetail(userId, req.params.id);
      if (!detail) {
        res.status(404).json({ error: "Cloud Browser session not found." });
        return;
      }
      const keepLatest =
        typeof req.body?.keepLatestScreenshots === "number"
          ? Math.max(1, Math.min(20, Math.floor(req.body.keepLatestScreenshots)))
          : 4;
      const compacted = manager.observations.compactSessionObservations(
        req.params.id,
        keepLatest,
      );
      res.json({ ok: true, ...compacted });
    } catch (err) {
      res.status(500).json({
        error: redactSecrets(
          err instanceof Error ? err.message : "Failed to compact observations.",
        ),
      });
    }
  });

  router.post("/eren/browser/sessions/:id/tabs", async (req, res) => {
    const userId = requireUserId(req, res);
    if (!userId) return;
    if (!enforceBrowserRateLimit(res, userId, "cloud_browser_action")) return;

    try {
      const op = typeof req.body?.op === "string" ? req.body.op : "open";
      const action: BrowserActionRequest =
        op === "switch"
          ? { action: "tab_switch", tabId: req.body?.tabId }
          : op === "close"
            ? { action: "tab_close", tabId: req.body?.tabId }
            : { action: "tab_open", url: req.body?.url };
      const result = await manager.executeAction(userId, req.params.id, action);
      const detail = await manager.getSessionDetail(userId, req.params.id);
      res.json({
        result,
        session: detail?.session ?? null,
        tabs: detail?.tabs ?? [],
      });
    } catch (err) {
      const msg = redactSecrets(
        err instanceof Error ? err.message : "Tab operation failed.",
      );
      res.status(/not found/i.test(msg) ? 404 : 400).json({ error: msg });
    }
  });

  router.post("/eren/browser/sessions/:id/pause", async (req, res) => {
    const userId = requireUserId(req, res);
    if (!userId) return;
    if (!enforceBrowserRateLimit(res, userId, "cloud_browser_mutation")) return;

    try {
      const session = await manager.pauseSession(userId, req.params.id);
      res.json({ session });
    } catch (err) {
      const msg = redactSecrets(
        err instanceof Error ? err.message : "Failed to pause session.",
      );
      res.status(/not found/i.test(msg) ? 404 : 400).json({ error: msg });
    }
  });

  router.post("/eren/browser/sessions/:id/resume", async (req, res) => {
    const userId = requireUserId(req, res);
    if (!userId) return;
    if (!enforceBrowserRateLimit(res, userId, "cloud_browser_mutation")) return;

    try {
      const resumed = await manager.resumeSession(userId, req.params.id);
      res.json(resumed);
    } catch (err) {
      const msg = redactSecrets(
        err instanceof Error ? err.message : "Failed to resume session.",
      );
      res.status(/not found/i.test(msg) ? 404 : 400).json({ error: msg });
    }
  });

  router.post("/eren/browser/sessions/:id/approve", async (req, res) => {
    const userId = requireUserId(req, res);
    if (!userId) return;
    if (!enforceBrowserRateLimit(res, userId, "cloud_browser_mutation")) return;

    try {
      const approvalId =
        typeof req.body?.approvalId === "string"
          ? req.body.approvalId.trim()
          : "";
      if (!approvalId) {
        res.status(400).json({ error: "approvalId is required." });
        return;
      }
      const approve = req.body?.approve !== false;
      const note =
        typeof req.body?.note === "string" ? req.body.note.trim() : undefined;
      const out = await manager.decideApproval(userId, req.params.id, {
        approvalId,
        approve,
        note,
      });
      res.json(out);
    } catch (err) {
      const msg = redactSecrets(
        err instanceof Error ? err.message : "Approval decision failed.",
      );
      res.status(/not found/i.test(msg) ? 404 : 400).json({ error: msg });
    }
  });

  router.post(
    "/eren/browser/sessions/:id/handoff/resume",
    async (req, res) => {
      const userId = requireUserId(req, res);
      if (!userId) return;
      if (!enforceBrowserRateLimit(res, userId, "cloud_browser_mutation"))
        return;

      try {
        const note =
          typeof req.body?.note === "string" ? req.body.note.trim() : undefined;
        const out = await manager.resumeFromHandoff(userId, req.params.id, {
          note,
        });
        res.json(out);
      } catch (err) {
        const msg = redactSecrets(
          err instanceof Error ? err.message : "Handoff resume failed.",
        );
        res.status(/not found/i.test(msg) ? 404 : 400).json({ error: msg });
      }
    },
  );

  router.get("/eren/browser/capabilities/android-boundary", async (req, res) => {
    const userId = requireUserId(req, res);
    if (!userId) return;
    res.json(ANDROID_CAPABILITY_BOUNDARY_AUDIT);
  });

  router.get("/eren/browser/sessions/:id/live-state", async (req, res) => {
    const userId = requireUserId(req, res);
    if (!userId) return;
    try {
      const state = await manager.getLiveState(userId, req.params.id);
      if (!state) {
        res.status(404).json({ error: "Cloud Browser session not found." });
        return;
      }
      res.json(state);
    } catch (err) {
      res.status(500).json({
        error: redactSecrets(
          err instanceof Error
            ? err.message
            : "Failed to load live cockpit state.",
        ),
      });
    }
  });

  router.get("/eren/browser/sessions/:id/events", async (req, res) => {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const state = await manager.getLiveState(userId, req.params.id);
    if (!state) {
      res.status(404).json({ error: "Cloud Browser session not found." });
      return;
    }

    res.status(200);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();

    const cleanup = await manager.liveStream.registerSseClient(
      userId,
      req.params.id,
      res,
    );
    req.on("close", () => {
      cleanup();
    });
  });

  router.patch("/eren/browser/sessions/:id/privacy", async (req, res) => {
    const userId = requireUserId(req, res);
    if (!userId) return;
    if (!enforceBrowserRateLimit(res, userId, "cloud_browser_mutation")) return;

    try {
      const updated = await manager.setPrivacySettings(userId, req.params.id, {
        liveObservationEnabled:
          typeof req.body?.liveObservationEnabled === "boolean"
            ? req.body.liveObservationEnabled
            : undefined,
        screenshotRetentionMs:
          typeof req.body?.screenshotRetentionMs === "number"
            ? req.body.screenshotRetentionMs
            : undefined,
      });
      res.json({ session: updated });
    } catch (err) {
      const msg = redactSecrets(
        err instanceof Error ? err.message : "Failed to update privacy settings.",
      );
      res.status(/not found/i.test(msg) ? 404 : 400).json({ error: msg });
    }
  });

  router.delete("/eren/browser/sessions/:id/evidence", async (req, res) => {
    const userId = requireUserId(req, res);
    if (!userId) return;
    if (!enforceBrowserRateLimit(res, userId, "cloud_browser_mutation")) return;

    try {
      const out = await manager.deleteEvidence(userId, req.params.id);
      res.json(out);
    } catch (err) {
      const msg = redactSecrets(
        err instanceof Error ? err.message : "Failed to delete retained evidence.",
      );
      res.status(/not found/i.test(msg) ? 404 : 400).json({ error: msg });
    }
  });

  router.post("/eren/browser/sessions/:id/handoff", async (req, res) => {
    const userId = requireUserId(req, res);
    if (!userId) return;
    if (!enforceBrowserRateLimit(res, userId, "cloud_browser_mutation")) return;

    try {
      const message =
        typeof req.body?.message === "string" ? req.body.message.trim() : undefined;
      const session = await manager.requestHumanHandoff(
        userId,
        req.params.id,
        message,
      );
      res.json({ session });
    } catch (err) {
      const msg = redactSecrets(
        err instanceof Error ? err.message : "Failed to request human handoff.",
      );
      res.status(/not found/i.test(msg) ? 404 : 400).json({ error: msg });
    }
  });

  router.post("/eren/browser/sessions/:id/task-control", async (req, res) => {
    const userId = requireUserId(req, res);
    if (!userId) return;
    if (!enforceBrowserRateLimit(res, userId, "cloud_browser_mutation")) return;

    try {
      const command =
        typeof req.body?.command === "string" ? req.body.command.trim() : "";
      if (
        command !== "pause" &&
        command !== "resume" &&
        command !== "stop" &&
        command !== "handoff" &&
        command !== "resume_handoff" &&
        command !== "approve" &&
        command !== "reject"
      ) {
        res.status(400).json({
          error:
            "command must be one of pause, resume, stop, handoff, resume_handoff, approve, reject.",
        });
        return;
      }
      const out = await manager.executeSharedControl(userId, req.params.id, {
        command,
        note: typeof req.body?.note === "string" ? req.body.note.trim() : undefined,
        approvalId:
          typeof req.body?.approvalId === "string"
            ? req.body.approvalId.trim()
            : undefined,
      });
      res.json(out);
    } catch (err) {
      const msg = redactSecrets(
        err instanceof Error ? err.message : "Shared control command failed.",
      );
      res.status(/not found/i.test(msg) ? 404 : 400).json({ error: msg });
    }
  });

  router.delete("/eren/browser/sessions/:id", async (req, res) => {
    const userId = requireUserId(req, res);
    if (!userId) return;
    if (!enforceBrowserRateLimit(res, userId, "cloud_browser_mutation")) return;

    try {
      const closed = await manager.closeSession(userId, req.params.id);
      if (!closed) {
        res.status(404).json({ error: "Cloud Browser session not found." });
        return;
      }
      res.json({ session: closed });
    } catch (err) {
      res.status(500).json({
        error: redactSecrets(
          err instanceof Error ? err.message : "Failed to close session.",
        ),
      });
    }
  });

  return router;
}

export default createCloudBrowserRouter();
