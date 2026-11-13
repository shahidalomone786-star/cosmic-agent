import { Router, type IRouter, type Request, type Response } from "express";
import { randomUUID } from "node:crypto";
import { and, desc, eq } from "@workspace/db";
import { chatConversationsTable, db } from "@workspace/db";
import {
  cancelErenSession,
  ErenError,
  getErenSession,
  listErenSessions,
  lookupClientSession,
  registerClientSession,
  resumeErenSession,
  startErenSession,
  subscribeErenSessionEvents,
  undoErenSession,
  queueErenSteer,
  acquireProjectLock,
  releaseProjectLock,
  runCommand,
  startProcessWithPort,
  readProcessLogs,
  stopProcess,
  stopProcessesForProject,
  isShellTerminalMode,
  getTerminalMode,
} from "../eren/eren-terminal";
import { EREN_BENCHMARK_MODELS, EREN_DEFAULT_MODEL, type ErenFollowUpContextTurn } from "../eren/eren-types";

const router: IRouter = Router();

function requireUserId(req: Request, res: Response): string | null {
  const userId = req.authUser?.id;
  if (!userId) {
    res.status(401).json({ error: "Authenticated user required." });
    return null;
  }
  return userId;
}

function normalizeModel(raw: unknown): string {
  if (
    typeof raw === "string" &&
    (EREN_BENCHMARK_MODELS as readonly string[]).includes(raw.trim())
  ) {
    return raw.trim();
  }
  return EREN_DEFAULT_MODEL;
}

// POST /api/eren/sessions -> 202 with session id immediately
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
    const model = normalizeModel(req.body?.model);
    const clientRequestId =
      typeof req.body?.clientRequestId === "string" &&
      req.body.clientRequestId.trim()
        ? req.body.clientRequestId.trim()
        : undefined;

    if (!task) {
      res.status(400).json({ error: "task (or goal) is required." });
      return;
    }

    let conversationId =
      typeof req.body?.conversationId === "string" && req.body.conversationId.trim()
        ? req.body.conversationId.trim()
        : "";

    const priorTurns: ErenFollowUpContextTurn[] = [];
    let turnOrder = 1;

    if (conversationId) {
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
      }
    } else {
      conversationId = randomUUID();
      await db
        .insert(chatConversationsTable)
        .values({
          id: conversationId,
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
            title: task.slice(0, 100),
            updatedAt: new Date(),
          },
        })
        .catch(() => undefined);
    }


    // Idempotency: if this clientRequestId already produced a session, return it
    // instead of starting a duplicate run (covers double submit / page resubmit).
    if (clientRequestId) {
      const existing = lookupClientSession(clientRequestId);
      if (existing) {
        const session = await getErenSession(userId, existing.sessionId);
        if (session) {
          res.status(200).json({
            sessionId: session.id,
            id: session.id,
            conversationId: session.conversationId,
            turnOrder: session.turnOrder,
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

    // Enforce per-project run lock
    if (!acquireProjectLock(projectId, conversationId)) {
      res.status(409).json({
        error: "A run is already in progress on this project. Please wait for it to complete.",
        code: "project_locked",
      });
      return;
    }

    const { session, deduplicated } = await startErenSession({
      ownerId: userId,
      projectId,
      conversationId,
      turnOrder,
      task,
      model,
      priorTurns,
      clientRequestId,
    });

    await db
      .update(chatConversationsTable)
      .set({ updatedAt: new Date() })
      .where(and(eq(chatConversationsTable.id, conversationId), eq(chatConversationsTable.ownerId, userId)))
      .catch(() => undefined);

    res.status(202).json({
      sessionId: session.id,
      id: session.id,
      conversationId,
      turnOrder,
      status: session.status,
      deduplicated,
      clientRequestId,
      session,
    });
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
    res.status(400).json({ error: message });
  }
});

// GET /api/eren/sessions -> list user's Eren sessions
router.get("/eren/sessions", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const projectId =
    typeof req.query.projectId === "string" ? req.query.projectId : undefined;
  const sessions = await listErenSessions(userId, projectId);
  res.json({ sessions });
});

// GET /api/eren/sessions/:sessionId -> get session & trace (works after refresh or restart)
router.get("/eren/sessions/:sessionId", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const session = await getErenSession(userId, req.params.sessionId);
  if (!session) {
    res.status(404).json({ error: "Eren session not found." });
    return;
  }
  res.json({
    session,
    trace: session.events,
    events: session.events,
    narrationLog: session.narrationLog,
    changedFiles: session.changedFiles,
    usage: session.usage,
  });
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
  res.json({
    sessionId: session.id,
    task: session.task,
    conversationId: session.conversationId,
    turnOrder: session.turnOrder,
    status: session.status,
    model: session.model,
    turn: session.turn,
    usage: session.usage,
    narrationLog: session.narrationLog,
    summary: session.summary,
    changedFiles: session.changedFiles,
    trace: session.events,
    events: session.events,
    error: session.error,
    errorCode: session.errorCode,
  });
});

// GET /api/eren/conversations/:conversationId -> return all turns in conversation
router.get("/eren/conversations/:conversationId", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const conversationId = req.params.conversationId;
  const projectId =
    typeof req.query.projectId === "string" ? req.query.projectId : undefined;
  const allSessions = await listErenSessions(userId, projectId);
  const turns = allSessions
    .filter((s) => s.conversationId === conversationId)
    .sort((a, b) => (a.turnOrder ?? 0) - (b.turnOrder ?? 0));

  res.json({
    conversationId,
    turns,
    runs: turns,
  });
});

// POST /api/eren/sessions/:sessionId/resume -> resume a paused run
router.post("/eren/sessions/:sessionId/resume", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  try {
    const { session } = await resumeErenSession({
      ownerId: userId,
      sessionId: req.params.sessionId,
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

  const sub = await subscribeErenSessionEvents(
    userId,
    req.params.sessionId,
    lastEventId,
    (erenEvent) => {
      res.write(
        `id: ${erenEvent.sequence}\nevent: ${erenEvent.type}\ndata: ${JSON.stringify(erenEvent)}\n\n`,
      );
    },
  );

  if (!sub) {
    res.status(404).json({ error: "Eren session not found." });
    return;
  }

  res.status(200);
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  for (const ev of sub.replay) {
    res.write(
      `id: ${ev.sequence}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`,
    );
  }

  const heartbeat = setInterval(() => {
    res.write(": heartbeat\n\n");
  }, 15_000);

  req.on("close", () => {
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

  const session = await getErenSession(sessionId);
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
    typeof req.query.projectId === "string" ? req.query.projectId : "default";
  const name = req.params.name;
  const tail =
    typeof req.query.tail === "string" ? parseInt(req.query.tail, 10) : 50;

  const logs = readProcessLogs({ userId, projectId, name, tail });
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
  const name = req.params.name;

  const result = stopProcess({ userId, projectId, name });
  res.status(200).json(result);
});

// GET /api/eren/terminal/mode -> report current terminal mode
router.get("/eren/terminal/mode", (_req, res) => {
  res.status(200).json({ mode: getTerminalMode(), shell: isShellTerminalMode() });
});

export default router;
