import {
  and,
  db,
  desc,
  eq,
  erenActionApprovalsTable,
  mobileAutonomyTasksTable,
} from "@workspace/db";
import { Router, type IRouter, type NextFunction, type Request, type Response } from "express";
import {
  callAndroidHostRpc,
  claimAndroidPairingCode,
  controlAndroidTask,
  createAndroidPairingCode,
  diagnoseAndroidDeviceForUser,
  executeAndroidDeviceAction,
  getLatestAndroidObservation,
  getUserAndroidDevice,
  listUserAndroidDevices,
  listUserAndroidHosts,
  observeAndroidDeviceForUser,
  retrieveAndroidTaskEvidence,
  revokeAndroidHostForUser,
  selectAndroidDeviceForUser,
  submitAndroidDeviceTask,
  type AndroidActionRequest,
} from "../eren/android";
import { decideParameterBoundApproval } from "../eren/workflows/action-safety";
import { SESSION_COOKIE } from "../lib/auth";
import { enforceUserRateLimit, UserRateLimitError } from "../ruflo/phase13-governance";

const router: IRouter = Router();

function requireUserId(req: Request, res: Response): string | undefined {
  const userId = req.authUser?.id;
  if (!userId) {
    res.status(401).json({ error: "Authentication required.", code: "unauthorized" });
    return undefined;
  }
  return userId;
}

function enforceRateLimit(res: Response, userId: string): boolean {
  try {
    enforceUserRateLimit(userId, "mobile_autonomy_mutation");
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

function csrfGuard(req: Request, res: Response, next: NextFunction): void {
  if (!req.path.startsWith("/eren/android")) {
    next();
    return;
  }
  const m = req.method;
  if (m !== "POST" && m !== "PUT" && m !== "PATCH" && m !== "DELETE") {
    next();
    return;
  }
  if (req.path === "/eren/android/hosts/pair/claim") {
    next();
    return;
  }
  if (
    req.headers["x-cosmic-session"] ||
    (typeof req.headers.authorization === "string" &&
      req.headers.authorization.startsWith("Bearer "))
  ) {
    next();
    return;
  }
  if (!req.cookies?.[SESSION_COOKIE]) {
    next();
    return;
  }
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (origin && host) {
    try {
      const originHost = new URL(origin).host.toLowerCase();
      if (originHost === host.toLowerCase()) {
        next();
        return;
      }
      if (
        (originHost.startsWith("localhost:") || originHost.startsWith("127.0.0.1:")) &&
        (host.startsWith("localhost:") || host.startsWith("127.0.0.1:"))
      ) {
        next();
        return;
      }
    } catch {
      // reject below
    }
    res.status(403).json({ error: "Cross-origin state mutation blocked.", code: "csrf_rejected" });
    return;
  }
  next();
}

router.use(csrfGuard);

// Short-lived pairing claim called by the local Eren Android Device Host CLI (unauthenticated by user cookie; relies on pairing code proof)
router.post("/eren/android/hosts/pair/claim", async (req, res) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const pairingCode = typeof body.pairingCode === "string" ? body.pairingCode : "";
    if (!pairingCode.trim()) {
      res.status(400).json({ error: "pairingCode is required." });
      return;
    }
    const claimed = await claimAndroidPairingCode({
      pairingCode,
      hostName: typeof body.hostName === "string" ? body.hostName : undefined,
      platform: typeof body.platform === "string" ? body.platform : undefined,
      hostVersion: typeof body.hostVersion === "string" ? body.hostVersion : undefined,
      adbVersion: typeof body.adbVersion === "string" ? body.adbVersion : null,
      adbPath: typeof body.adbPath === "string" ? body.adbPath : null,
    });
    res.status(201).json(claimed);
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : "Pairing claim failed.",
    });
  }
});

// Authenticated user routes
router.post("/eren/android/hosts/pair", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId || !enforceRateLimit(res, userId)) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const hostNameHint = typeof body.hostNameHint === "string" ? body.hostNameHint : undefined;
  const code = await createAndroidPairingCode(userId, hostNameHint);
  res.status(201).json(code);
});

router.get("/eren/android/hosts", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const [hosts, devices] = await Promise.all([
    listUserAndroidHosts(userId),
    listUserAndroidDevices(userId),
  ]);
  res.json({ hosts, devices });
});

router.delete("/eren/android/hosts/:hostId", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId || !enforceRateLimit(res, userId)) return;
  try {
    await revokeAndroidHostForUser(userId, req.params.hostId);
    res.json({ ok: true, hostId: req.params.hostId });
  } catch (err) {
    res.status(404).json({ error: err instanceof Error ? err.message : "Host not found." });
  }
});

router.get("/eren/android/devices", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const devices = await listUserAndroidDevices(userId);
  res.json({ devices });
});

router.post("/eren/android/devices/:deviceId/select", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId || !enforceRateLimit(res, userId)) return;
  try {
    const device = await selectAndroidDeviceForUser(userId, req.params.deviceId);
    res.json({ ok: true, device });
  } catch (err) {
    res.status(404).json({ error: err instanceof Error ? err.message : "Device not found." });
  }
});

router.get("/eren/android/devices/:deviceId/diagnostics", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  try {
    const report = await diagnoseAndroidDeviceForUser({
      userId,
      deviceId: req.params.deviceId,
    });
    res.json(report);
  } catch (err) {
    res.status(502).json({ error: err instanceof Error ? err.message : "Diagnostics failed." });
  }
});

router.post("/eren/android/devices/:deviceId/install-helper", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId || !enforceRateLimit(res, userId)) return;
  try {
    const result = await callAndroidHostRpc({
      userId,
      deviceId: req.params.deviceId,
      method: "install_helper",
      timeoutMs: 65_000,
    });
    res.json(result);
  } catch (err) {
    res.status(502).json({
      error: err instanceof Error ? err.message : "Helper installation failed.",
    });
  }
});

router.post("/eren/android/devices/:deviceId/observe", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId || !enforceRateLimit(res, userId)) return;
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const obs = await observeAndroidDeviceForUser({
      userId,
      deviceId: req.params.deviceId,
      taskId: typeof body.taskId === "string" ? body.taskId : null,
    });
    res.json({ observation: obs });
  } catch (err) {
    res.status(502).json({ error: err instanceof Error ? err.message : "Observation failed." });
  }
});

router.get("/eren/android/devices/:deviceId/observation/latest", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const device = await getUserAndroidDevice(userId, req.params.deviceId);
  if (!device) {
    res.status(404).json({ error: "Android device not found." });
    return;
  }
  const obs = await getLatestAndroidObservation(userId, req.params.deviceId);
  res.json({ observation: obs ?? null });
});

router.post("/eren/android/devices/:deviceId/act", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId || !enforceRateLimit(res, userId)) return;
  const body = (req.body ?? {}) as AndroidActionRequest;
  if (!body || typeof body.action !== "string") {
    res.status(400).json({ error: "action is required." });
    return;
  }
  const result = await executeAndroidDeviceAction({
    userId,
    deviceId: req.params.deviceId,
    request: body,
  });
  const status = result.requiresApproval ? 202 : result.ok ? 200 : 400;
  res.status(status).json(result);
});

router.get("/eren/android/tasks", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const rows = await db
    .select()
    .from(mobileAutonomyTasksTable)
    .where(
      and(
        eq(mobileAutonomyTasksTable.userId, userId),
        eq(mobileAutonomyTasksTable.executionChannel, "ANDROID_DEVICE_HOST"),
      ),
    )
    .orderBy(desc(mobileAutonomyTasksTable.createdAt))
    .limit(30);
  res.json({ tasks: rows });
});

router.post("/eren/android/tasks", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId || !enforceRateLimit(res, userId)) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const goal = typeof body.goal === "string" ? body.goal.trim() : "";
  if (!goal) {
    res.status(400).json({ error: "goal is required." });
    return;
  }
  try {
    const resObj = await submitAndroidDeviceTask({
      userId,
      projectId: typeof body.projectId === "string" ? body.projectId : undefined,
      erenSessionId: typeof body.erenSessionId === "string" ? body.erenSessionId : null,
      goal,
      deviceId: typeof body.deviceId === "string" ? body.deviceId : null,
      initialAction:
        body.initialAction && typeof body.initialAction === "object"
          ? (body.initialAction as AndroidActionRequest)
          : undefined,
    });
    res.status(201).json(resObj);
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : "Failed to start Android device task.",
    });
  }
});

router.get("/eren/android/tasks/:taskId", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  try {
    const evidence = await retrieveAndroidTaskEvidence({
      userId,
      taskId: req.params.taskId,
    });
    res.json(evidence);
  } catch (err) {
    res.status(404).json({ error: err instanceof Error ? err.message : "Task not found." });
  }
});

router.post("/eren/android/tasks/:taskId/control", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId || !enforceRateLimit(res, userId)) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const action = body.action;
  if (
    action !== "pause" &&
    action !== "resume" &&
    action !== "cancel" &&
    action !== "inject_instruction"
  ) {
    res.status(400).json({ error: "Invalid control action." });
    return;
  }
  try {
    const updated = await controlAndroidTask({
      userId,
      taskId: req.params.taskId,
      action,
      instruction: typeof body.instruction === "string" ? body.instruction : undefined,
    });
    res.json(updated);
  } catch (err) {
    res.status(404).json({ error: err instanceof Error ? err.message : "Task not found." });
  }
});

router.post("/eren/android/approvals/:approvalId/decide", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId || !enforceRateLimit(res, userId)) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const decision = body.decision;
  if (decision !== "approved" && decision !== "rejected") {
    res.status(400).json({ error: "decision must be 'approved' or 'rejected'." });
    return;
  }
  try {
    const record = await decideParameterBoundApproval({
      approvalId: req.params.approvalId,
      userId,
      decision,
      note: typeof body.note === "string" ? body.note : undefined,
      expectedParamsHash:
        typeof body.expectedParamsHash === "string" ? body.expectedParamsHash : undefined,
    });
    if (record.taskId) {
      await db
        .update(mobileAutonomyTasksTable)
        .set({
          approvalState: decision,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(mobileAutonomyTasksTable.id, record.taskId),
            eq(mobileAutonomyTasksTable.userId, userId),
          ),
        );
    }
    res.json({ approval: record });
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : "Failed to decide Android action approval.",
    });
  }
});

router.get("/eren/android/approvals", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const rows = await db
    .select()
    .from(erenActionApprovalsTable)
    .where(eq(erenActionApprovalsTable.userId, userId))
    .orderBy(desc(erenActionApprovalsTable.createdAt))
    .limit(30);
  res.json({
    approvals: rows.filter((r) => r.actionName.startsWith("android_")),
  });
});

export default router;
