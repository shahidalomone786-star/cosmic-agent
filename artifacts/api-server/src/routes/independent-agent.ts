import { Router, type IRouter, type Request, type Response } from "express";
import {
  ContinueIndependentAgentSessionBody,
  CreateIndependentAgentSessionBody,
  CreateIndependentAgentSessionResponse,
  GetIndependentAgentSessionResponse,
  ListIndependentAgentSessionsResponse,
  CancelIndependentAgentSessionResponse,
  ContinueIndependentAgentSessionResponse,
} from "@workspace/api-zod";
import { requireAuthenticatedUser } from "../middlewares/auth-middleware";
import { redactIndependentAgentText } from "../independent-agent/security";
import {
  cancelIndependentAgentSession,
  continueIndependentAgentSession,
  createIndependentAgentSession,
  getIndependentAgentSession,
  IndependentAgentError,
  listIndependentAgentSessions,
  subscribeIndependentAgentEvents,
} from "../independent-agent/session-store";

const router: IRouter = Router();

router.use("/independent-agent", (req, res, next) => requireAuthenticatedUser(req, res) ? next() : undefined);
router.use("/independent-agent", (_req, res) => {
  res.status(403).json({
    error: "Incomplete agent — maybe available in the future.",
    code: "agent_disabled",
  });
});

function parameter(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value[0] ?? "" : value ?? "";
}

function sendError(req: Request, res: Response, error: unknown): void {
  if (error instanceof IndependentAgentError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  const message = redactIndependentAgentText(error instanceof Error ? error.message : "Independent Agent Mode is unavailable.");
  const status = /model|provider|available|configured/i.test(message) ? 503 : 400;
  if (status >= 500) req.log.error({ err: error }, "Independent Agent request failed");
  res.status(status).json({
    error: message.slice(0, 1200) || "Independent Agent Mode is unavailable.",
    code: status === 503 ? "provider_unavailable" : "invalid_request",
  });
}

router.get("/independent-agent/sessions", async (req, res): Promise<void> => {
  const projectId = typeof req.query.projectId === "string" ? req.query.projectId.trim() : "";
  if (!projectId || projectId.length > 120) {
    res.status(400).json({ error: "A valid projectId is required.", code: "invalid_project" });
    return;
  }
  try {
    const sessions = await listIndependentAgentSessions(req.authUser!.id, projectId);
    res.json(ListIndependentAgentSessionsResponse.parse({ sessions }));
  } catch (error) {
    sendError(req, res, error);
  }
});

router.post("/independent-agent/sessions", async (req, res): Promise<void> => {
  const parsed = CreateIndependentAgentSessionBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "A task, enabled model, and projectId are required.", code: "invalid_request" });
    return;
  }
  try {
    const session = await createIndependentAgentSession({
      ownerId: req.authUser!.id,
      projectId: parsed.data.projectId,
      task: parsed.data.task,
      model: parsed.data.model,
    });
    res.status(201).json(CreateIndependentAgentSessionResponse.parse(session));
  } catch (error) {
    sendError(req, res, error);
  }
});

router.get("/independent-agent/sessions/:sessionId", async (req, res): Promise<void> => {
  try {
    const session = await getIndependentAgentSession(req.authUser!.id, parameter(req.params.sessionId));
    if (!session) {
      res.status(404).json({ error: "Agent session not found.", code: "not_found" });
      return;
    }
    res.json(GetIndependentAgentSessionResponse.parse(session));
  } catch (error) {
    sendError(req, res, error);
  }
});

router.post("/independent-agent/sessions/:sessionId/cancel", async (req, res): Promise<void> => {
  try {
    const session = await cancelIndependentAgentSession(req.authUser!.id, parameter(req.params.sessionId));
    if (!session) {
      res.status(404).json({ error: "Agent session not found.", code: "not_found" });
      return;
    }
    res.json(CancelIndependentAgentSessionResponse.parse(session));
  } catch (error) {
    sendError(req, res, error);
  }
});

router.post("/independent-agent/sessions/:sessionId/continue", async (req, res): Promise<void> => {
  const parsed = ContinueIndependentAgentSessionBody.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: "Continuation message is invalid.", code: "invalid_request" });
    return;
  }
  try {
    const session = await continueIndependentAgentSession(
      req.authUser!.id,
      parameter(req.params.sessionId),
      parsed.data.message,
    );
    if (!session) {
      res.status(404).json({ error: "Agent session not found.", code: "not_found" });
      return;
    }
    res.status(202).json(ContinueIndependentAgentSessionResponse.parse(session));
  } catch (error) {
    sendError(req, res, error);
  }
});

router.get("/independent-agent/sessions/:sessionId/events", async (req, res): Promise<void> => {
  const sessionId = parameter(req.params.sessionId);
  const lastEventId = req.get("Last-Event-ID") ?? undefined;
  let subscription: Awaited<ReturnType<typeof subscribeIndependentAgentEvents>>;
  try {
    subscription = await subscribeIndependentAgentEvents(
      req.authUser!.id,
      sessionId,
      lastEventId,
      (event) => {
        if (res.writableEnded) return;
        res.write(`id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      },
    );
  } catch (error) {
    sendError(req, res, error);
    return;
  }
  if (!subscription) {
    res.status(404).json({ error: "Agent session not found.", code: "not_found" });
    return;
  }

  res.status(200);
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();
  res.write("retry: 1500\n\n");
  for (const event of subscription.events) {
    if (!res.writableEnded) {
      res.write(`id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    }
  }
  const heartbeat = setInterval(() => {
    if (!res.writableEnded) res.write(`: heartbeat ${new Date().toISOString()}\n\n`);
  }, 15_000);
  const close = () => {
    clearInterval(heartbeat);
    subscription?.unsubscribe();
  };
  res.on("close", close);
});

export default router;
