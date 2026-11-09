import { randomUUID } from "node:crypto";
import {
  AgentRuntime,
  type AgentRuntimeEvent,
  type AgentRuntimeStateSnapshot,
  type AgentTool,
} from "@cline/agents";
import type { AgentMessage } from "@cline/shared";
import {
  and,
  desc,
  db,
  eq,
} from "@workspace/db";
import { independentAgentSessionsTable } from "@workspace/db/schema";
import type { AiProvider } from "../ai/ai-provider";
import { logger } from "../lib/logger";
import { providerManager } from "../ai/provider-manager";
import { canWriteWorkspace, resolveWorkspaceAccess } from "../ruflo/phase13-governance";
import { redactIndependentAgentText, redactIndependentAgentValue } from "./security";
import { createIndependentAgentRuntime } from "./runtime-core";
import { createIndependentAgentTools, ensureAgentWorkspace } from "./tools";
import {
  MAX_INDEPENDENT_AGENT_EVENTS,
  MAX_INDEPENDENT_AGENT_RUNTIME_MS,
  MAX_INDEPENDENT_AGENT_SESSIONS,
  type IndependentAgentChangedFile,
  type IndependentAgentEvent,
  type IndependentAgentEventListener,
  type IndependentAgentEventType,
  type IndependentAgentPublicSession,
  type IndependentAgentSessionState,
  type IndependentAgentStatus,
  type IndependentAgentUsage,
} from "./types";

type ActiveRun = {
  runtime: AgentRuntime;
  cancelRequested: boolean;
  timeoutRequested: boolean;
};

type PersistedRow = typeof independentAgentSessionsTable.$inferSelect;

const activeRuns = new Map<string, ActiveRun>();
const sessions = new Map<string, IndependentAgentSessionState>();
const persistTimers = new Map<string, NodeJS.Timeout>();
const persistChains = new Map<string, Promise<void>>();
const eventListeners = new Map<string, Set<IndependentAgentEventListener>>();
const subscriberCounts = new Map<string, number>();

function zeroUsage(): IndependentAgentUsage {
  return { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
}

function validState(value: unknown): value is IndependentAgentSessionState {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<IndependentAgentSessionState>;
  return typeof candidate.id === "string"
    && typeof candidate.projectId === "string"
    && typeof candidate.task === "string"
    && typeof candidate.status === "string"
    && Array.isArray(candidate.events)
    && Array.isArray(candidate.changedFiles)
    && Array.isArray(candidate.transcript);
}

function sanitizeTranscript(messages: readonly AgentMessage[]): AgentMessage[] {
  return messages.slice(-240).map((message) => {
    const content: AgentMessage["content"] = [];
    for (const part of message.content) {
      if (part.type === "reasoning" || part.type === "image" || part.type === "media") continue;
      if (part.type === "text") content.push({ ...part, text: redactIndependentAgentText(part.text) });
      else if (part.type === "file") content.push({
        ...part,
        path: redactIndependentAgentText(part.path),
        content: redactIndependentAgentText(part.content).slice(0, 24_000),
      });
      else if (part.type === "tool-call") content.push({
        ...part,
        toolName: redactIndependentAgentText(part.toolName),
        input: redactIndependentAgentValue(part.input),
      });
      else if (part.type === "tool-result") content.push({
        ...part,
        toolName: redactIndependentAgentText(part.toolName),
        output: redactIndependentAgentValue(part.output),
      });
    }
    return {
      ...message,
      content,
      ...(message.metadata ? { metadata: redactIndependentAgentValue(message.metadata) as Record<string, unknown> } : {}),
    };
  });
}

function serializeState(session: IndependentAgentSessionState): IndependentAgentSessionState {
  return JSON.parse(JSON.stringify({
    ...session,
    task: redactIndependentAgentText(session.task),
    response: session.response ? redactIndependentAgentText(session.response) : undefined,
    error: session.error ? redactIndependentAgentText(session.error) : undefined,
    events: session.events.map((event) => sanitizeEvent(event)),
    changedFiles: session.changedFiles.map((file) => ({
      ...file,
      diff: redactIndependentAgentText(file.diff),
    })),
    transcript: sanitizeTranscript(session.transcript),
    fileBaselines: Object.fromEntries(Object.entries(session.fileBaselines).map(([filePath, baseline]) => [
      filePath,
      baseline ? {
        content: redactIndependentAgentText(baseline.content),
        hash: baseline.hash,
      } : null,
    ])),
  })) as IndependentAgentSessionState;
}

function sanitizeEvent(event: IndependentAgentEvent): IndependentAgentEvent {
  const safe = redactIndependentAgentValue(event) as IndependentAgentEvent;
  return {
    ...safe,
    message: redactIndependentAgentText(safe.message).slice(0, 4000),
    ...(safe.output ? { output: redactIndependentAgentText(safe.output).slice(0, 24_000) } : {}),
    ...(safe.diff ? { diff: redactIndependentAgentText(safe.diff).slice(0, 12_000) } : {}),
  };
}

function publicSession(session: IndependentAgentSessionState): IndependentAgentPublicSession {
  return {
    id: session.id,
    projectId: session.projectId,
    task: redactIndependentAgentText(session.task),
    status: session.status,
    model: session.model,
    provider: session.provider,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    ...(session.completedAt ? { completedAt: session.completedAt } : {}),
    ...(session.response ? { response: redactIndependentAgentText(session.response) } : {}),
    ...(session.error ? { error: redactIndependentAgentText(session.error) } : {}),
    iteration: session.iteration,
    usage: { ...session.usage },
    changedFiles: session.changedFiles.map((file) => ({
      ...file,
      diff: redactIndependentAgentText(file.diff),
    })),
    events: session.events.map(sanitizeEvent),
  };
}

function schedulePersist(session: IndependentAgentSessionState): void {
  const existing = persistTimers.get(session.id);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    persistTimers.delete(session.id);
    void persistSession(session).catch((error) => {
      logger.error({ err: error, sessionId: session.id }, "Independent Agent session persistence failed");
    });
  }, 160);
  timer.unref();
  persistTimers.set(session.id, timer);
}

export async function persistSession(session: IndependentAgentSessionState): Promise<void> {
  const timer = persistTimers.get(session.id);
  if (timer) {
    clearTimeout(timer);
    persistTimers.delete(session.id);
  }
  const previous = persistChains.get(session.id) ?? Promise.resolve();
  const snapshot = serializeState(session);
  const next = previous.catch(() => undefined).then(async () => {
    await db.update(independentAgentSessionsTable)
      .set({
        status: snapshot.status,
        state: snapshot,
        updatedAt: new Date(snapshot.updatedAt),
      })
      .where(and(
        eq(independentAgentSessionsTable.id, session.id),
        eq(independentAgentSessionsTable.ownerId, session.ownerId),
      ));
  });
  persistChains.set(session.id, next);
  await next;
  if (persistChains.get(session.id) === next) persistChains.delete(session.id);
}

function appendEvent(
  session: IndependentAgentSessionState,
  type: IndependentAgentEventType,
  message: string,
  data: Partial<IndependentAgentEvent> = {},
): IndependentAgentEvent {
  session.eventSequence += 1;
  const event: IndependentAgentEvent = sanitizeEvent({
    id: String(session.eventSequence),
    type,
    timestamp: new Date().toISOString(),
    message,
    ...data,
  });
  session.events.push(event);
  if (session.events.length > MAX_INDEPENDENT_AGENT_EVENTS) {
    session.events.splice(0, session.events.length - MAX_INDEPENDENT_AGENT_EVENTS);
  }
  session.updatedAt = event.timestamp;
  sessions.set(session.id, session);
  schedulePersist(session);
  for (const listener of [...(eventListeners.get(session.id) ?? [])]) {
    try {
      listener(event);
    } catch {
      eventListeners.get(session.id)?.delete(listener);
    }
  }
  return event;
}

function setStatus(session: IndependentAgentSessionState, status: IndependentAgentStatus): void {
  session.status = status;
  session.updatedAt = new Date().toISOString();
  if (["completed", "failed", "cancelled"].includes(status)) {
    session.completedAt = session.updatedAt;
  }
  sessions.set(session.id, session);
  schedulePersist(session);
}

function updateRuntimeSnapshot(
  session: IndependentAgentSessionState,
  snapshot: AgentRuntimeStateSnapshot,
  iterationBase: number,
  usageBase: IndependentAgentUsage,
): void {
  session.iteration = iterationBase + snapshot.iteration;
  session.usage = {
    inputTokens: usageBase.inputTokens + Math.max(0, snapshot.usage.inputTokens ?? 0),
    outputTokens: usageBase.outputTokens + Math.max(0, snapshot.usage.outputTokens ?? 0),
    totalTokens: usageBase.totalTokens + Math.max(
      0,
      (snapshot.usage.inputTokens ?? 0) + (snapshot.usage.outputTokens ?? 0),
    ),
  };
  session.transcript = sanitizeTranscript(snapshot.messages);
}

function eventFromRuntime(
  session: IndependentAgentSessionState,
  event: AgentRuntimeEvent,
  iterationBase: number,
  usageBase: IndependentAgentUsage,
): void {
  updateRuntimeSnapshot(session, event.snapshot, iterationBase, usageBase);
  switch (event.type) {
    case "run-started":
      appendEvent(session, "agent_started", "The coding agent started working on this task.");
      return;
    case "turn-started":
      appendEvent(session, "model_started", `Model step ${event.iteration} started.`, { status: "running" });
      return;
    case "assistant-text-delta":
      appendEvent(session, "model_stream", redactIndependentAgentText(event.text), { output: redactIndependentAgentText(event.text) });
      return;
    case "assistant-reasoning-delta":
      return;
    case "tool-started": {
      const safeInput = redactIndependentAgentValue(event.toolCall.input);
      appendEvent(session, "tool_started", `Running ${event.toolCall.toolName}.`, {
        tool: event.toolCall.toolName,
        ...(safeInput && typeof safeInput === "object" && !Array.isArray(safeInput)
          ? { input: safeInput as Record<string, unknown> }
          : {}),
        status: "running",
      });
      return;
    }
    case "tool-updated": {
      const update = redactIndependentAgentValue(event.update);
      const updateRecord = update && typeof update === "object" && !Array.isArray(update)
        ? update as Record<string, unknown>
        : {};
      if (typeof updateRecord.text === "string" && ["stdout", "stderr"].includes(String(updateRecord.channel))) return;
      appendEvent(session, "tool_progress", `Working in ${event.toolCall.toolName}.`, {
        tool: event.toolCall.toolName,
        status: typeof updateRecord.status === "string" ? updateRecord.status : "running",
      });
      return;
    }
    case "tool-finished": {
      const resultPart = event.message.content.find((part) => part.type === "tool-result");
      const output = resultPart?.type === "tool-result"
        ? redactIndependentAgentText(typeof resultPart.output === "string" ? resultPart.output : JSON.stringify(resultPart.output))
        : "";
      const isError = resultPart?.type === "tool-result" && resultPart.isError;
      appendEvent(session, "tool_completed", isError
        ? `${event.toolCall.toolName} reported an error; the agent can use it to recover.`
        : `${event.toolCall.toolName} completed.`, {
        tool: event.toolCall.toolName,
        status: isError ? "failed" : "completed",
        output: output.slice(0, 24_000),
      });
      return;
    }
    case "usage-updated":
      appendEvent(session, "usage_updated", "Provider usage updated.", { usage: session.usage });
      return;
    case "status-notice":
      appendEvent(session, "recovery", "The agent is adjusting its request and will retry.", {
        status: "recovering",
      });
      return;
    case "run-failed":
      appendEvent(session, "recovery", "The agent encountered an error and stopped safely.", {
        status: "failed",
      });
      return;
    case "run-finished":
    case "assistant-message":
    case "message-added":
    case "turn-finished":
    case "assistant-media":
      return;
    default:
      return;
  }
}

function makeSession(input: {
  id?: string;
  ownerId: string;
  workspaceOwnerId: string;
  projectId: string;
  task: string;
  model: string;
  provider: string;
}): IndependentAgentSessionState {
  const timestamp = new Date().toISOString();
  const session: IndependentAgentSessionState = {
    id: input.id ?? randomUUID(),
    ownerId: input.ownerId,
    workspaceOwnerId: input.workspaceOwnerId,
    projectId: input.projectId,
    task: redactIndependentAgentText(input.task),
    status: "queued",
    model: input.model,
    provider: input.provider,
    createdAt: timestamp,
    updatedAt: timestamp,
    iteration: 0,
    usage: zeroUsage(),
    changedFiles: [],
    events: [],
    eventSequence: 0,
    transcript: [],
    fileBaselines: {},
  };
  sessions.set(session.id, session);
  appendEvent(session, "session_started", "Task accepted and saved to session history.", {
    status: "queued",
  });
  return session;
}

function recoverPersistedState(row: PersistedRow): IndependentAgentSessionState | undefined {
  if (!validState(row.state)) return undefined;
  const state = {
    ...row.state,
    ownerId: row.ownerId,
    workspaceOwnerId: row.state.workspaceOwnerId,
    projectId: row.projectId,
  };
  state.events = state.events.map(sanitizeEvent);
  state.transcript = sanitizeTranscript(state.transcript);
  state.fileBaselines ??= {};
  state.eventSequence = Math.max(state.eventSequence ?? 0, ...state.events.map((event: IndependentAgentEvent) => Number(event.id) || 0));
  return state;
}

async function ownedRow(ownerId: string, sessionId: string): Promise<IndependentAgentSessionState | undefined> {
  const [row] = await db.select()
    .from(independentAgentSessionsTable)
    .where(and(
      eq(independentAgentSessionsTable.id, sessionId),
      eq(independentAgentSessionsTable.ownerId, ownerId),
    ))
    .limit(1);
  if (!row) return undefined;
  const cached = sessions.get(sessionId);
  const state = cached?.ownerId === ownerId ? cached : recoverPersistedState(row);
  if (!state) return undefined;
  sessions.set(sessionId, state);
  if (state.status === "running" && !activeRuns.has(sessionId)) {
    state.status = "interrupted";
    state.error = "The server restarted while this task was active. Continue the saved task to resume from its persisted transcript.";
    state.updatedAt = new Date().toISOString();
    appendEvent(state, "recovery", "The saved task was restored after an interrupted run. Continue it to resume.", { status: "interrupted" });
    await persistSession(state);
  }
  return state;
}

async function workspaceAccessibleSession(
  ownerId: string,
  sessionId: string,
): Promise<IndependentAgentSessionState | undefined> {
  const state = await ownedRow(ownerId, sessionId);
  if (!state) return undefined;
  const access = await resolveWorkspaceAccess(ownerId, state.projectId);
  return access?.ownerId === state.workspaceOwnerId ? state : undefined;
}

function providerForModel(modelId: string): AiProvider {
  const model = providerManager.getModels().find((candidate) => candidate.id === modelId && candidate.enabled);
  if (!model || model.provider === "antigravity") {
    throw new Error("Choose an enabled model supported by the independent Agent Mode.");
  }
  const provider = providerManager.getProviderForModel(modelId);
  if (!provider.healthCheck().available) {
    throw new Error(provider.healthCheck().message || "The selected AI provider is not currently available.");
  }
  return provider;
}

async function executeSession(
  session: IndependentAgentSessionState,
  provider: AiProvider,
  continuationMessage?: string,
): Promise<void> {
  const iterationBase = session.iteration;
  const usageBase = { ...session.usage };
  setStatus(session, "running");
  const tools: AgentTool[] = createIndependentAgentTools({
    session,
    assertWorkspaceAccess: async (write) => {
      const access = await resolveWorkspaceAccess(session.ownerId, session.projectId);
      if (!access || access.ownerId !== session.workspaceOwnerId) {
        throw new Error("Workspace access changed; this task can no longer access the selected project.");
      }
      if (write && !canWriteWorkspace(access.role)) {
        throw new Error("Workspace access is now read-only; the agent cannot make further changes.");
      }
    },
    emit: (type, message, data) => appendEvent(session, type, message, data),
  });
  const runtime = createIndependentAgentRuntime({
    sessionId: session.id,
    userId: session.ownerId,
    modelId: session.model,
    provider,
    tools,
    initialMessages: session.transcript,
  });
  const active: ActiveRun = {
    runtime,
    cancelRequested: false,
    timeoutRequested: false,
  };
  activeRuns.set(session.id, active);
  const unsubscribe = runtime.subscribe((event) => {
    if (!active.cancelRequested) eventFromRuntime(session, event, iterationBase, usageBase);
  });
  const timeout = setTimeout(() => {
    active.timeoutRequested = true;
    runtime.abort("The task reached its 12-minute runtime limit.");
  }, MAX_INDEPENDENT_AGENT_RUNTIME_MS);
  timeout.unref();
  try {
    if (session.transcript.length || continuationMessage) {
      appendEvent(session, "session_resumed", "Resuming from the saved transcript and prior tool results.", { status: "running" });
    }
    const prompt = continuationMessage
      || (session.transcript.length
        ? "Continue the original task from the saved conversation and real tool results. Inspect the current files again before making further changes, then complete relevant verification."
        : session.task);
    const result = await runtime.run(prompt);
    updateRuntimeSnapshot(session, runtime.snapshot(), iterationBase, usageBase);
    session.response = redactIndependentAgentText(result.outputText).slice(0, 24_000);
    if (active.cancelRequested || result.status === "aborted" && !active.timeoutRequested) {
      setStatus(session, "cancelled");
      session.error = undefined;
      if (!session.events.some((event) => event.type === "agent_cancelled")) {
        appendEvent(session, "agent_cancelled", "Task cancelled. Completed file changes remain in the workspace.", { status: "cancelled" });
      }
    } else if (active.timeoutRequested) {
      setStatus(session, "failed");
      session.error = "The task reached its 12-minute runtime limit.";
      appendEvent(session, "agent_failed", session.error, { status: "failed" });
    } else if (result.status === "completed") {
      setStatus(session, "completed");
      session.error = undefined;
      appendEvent(session, "agent_completed", "Task completed.", { status: "completed" });
    } else {
      setStatus(session, "failed");
      session.error = redactIndependentAgentText(result.error?.message ?? "The agent stopped without completing the task.");
      appendEvent(session, "agent_failed", session.error, { status: "failed" });
    }
  } catch (error) {
    const message = redactIndependentAgentText(error instanceof Error ? error.message : String(error));
    if (active.cancelRequested) {
      setStatus(session, "cancelled");
      if (!session.events.some((event) => event.type === "agent_cancelled")) {
        appendEvent(session, "agent_cancelled", "Task cancelled. Completed file changes remain in the workspace.", { status: "cancelled" });
      }
    } else {
      setStatus(session, "failed");
      session.error = active.timeoutRequested ? "The task reached its 12-minute runtime limit." : message.slice(0, 1600);
      appendEvent(session, "agent_failed", session.error || "The agent failed.", { status: "failed" });
    }
  } finally {
    clearTimeout(timeout);
    unsubscribe();
    activeRuns.delete(session.id);
    await persistSession(session);
  }
}

export class IndependentAgentError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
    this.name = "IndependentAgentError";
  }
}

export async function createIndependentAgentSession(input: {
  ownerId: string;
  projectId: string;
  task: string;
  model: string;
}): Promise<IndependentAgentPublicSession> {
  await providerManager.refreshGatewayModels();
  const provider = providerForModel(input.model);
  const workspace = await resolveWorkspaceAccess(input.ownerId, input.projectId);
  if (!workspace) throw new IndependentAgentError("Workspace project not found.", 404, "workspace_not_found");
  if (!canWriteWorkspace(workspace.role)) {
    throw new IndependentAgentError("This workspace is read-only for your account.", 403, "workspace_forbidden");
  }
  await ensureAgentWorkspace(workspace.ownerId, workspace.projectId);
  const activeCount = [...activeRuns.keys()].filter((sessionId) => sessions.get(sessionId)?.ownerId === input.ownerId).length;
  if (activeCount >= 3) {
    throw new IndependentAgentError("This account already has three active Agent Mode tasks.", 429, "agent_session_limit");
  }
  const session = makeSession({
    ownerId: input.ownerId,
    workspaceOwnerId: workspace.ownerId,
    projectId: workspace.projectId,
    task: input.task,
    model: input.model,
    provider: provider.id,
  });
  await db.insert(independentAgentSessionsTable).values({
    id: session.id,
    ownerId: input.ownerId,
    projectId: session.projectId,
    status: session.status,
    state: serializeState(session),
    createdAt: new Date(session.createdAt),
    updatedAt: new Date(session.updatedAt),
  });
  const run = executeSession(session, provider);
  void run.catch((error) => {
    logger.error({ err: error, sessionId: session.id }, "Independent Agent background task escaped its runtime boundary");
  });
  return publicSession(session);
}

export async function listIndependentAgentSessions(
  ownerId: string,
  projectId: string,
): Promise<IndependentAgentPublicSession[]> {
  const access = await resolveWorkspaceAccess(ownerId, projectId);
  if (!access) throw new IndependentAgentError("Workspace project not found.", 404, "workspace_not_found");
  const rows = await db.select()
    .from(independentAgentSessionsTable)
    .where(and(
      eq(independentAgentSessionsTable.ownerId, ownerId),
      eq(independentAgentSessionsTable.projectId, access.projectId),
    ))
    .orderBy(desc(independentAgentSessionsTable.updatedAt))
    .limit(MAX_INDEPENDENT_AGENT_SESSIONS);
  const result: IndependentAgentPublicSession[] = [];
  for (const row of rows) {
    const state = await ownedRow(ownerId, row.id);
    if (state) result.push(publicSession(state));
  }
  return result;
}

export async function getIndependentAgentSession(
  ownerId: string,
  sessionId: string,
): Promise<IndependentAgentPublicSession | undefined> {
  const state = await workspaceAccessibleSession(ownerId, sessionId);
  return state ? publicSession(state) : undefined;
}

export async function cancelIndependentAgentSession(
  ownerId: string,
  sessionId: string,
): Promise<IndependentAgentPublicSession | undefined> {
  const state = await workspaceAccessibleSession(ownerId, sessionId);
  if (!state) return undefined;
  const active = activeRuns.get(sessionId);
  if (!active || state.status !== "running") return publicSession(state);
  active.cancelRequested = true;
  active.runtime.abort("Cancelled by the user.");
  setStatus(state, "cancelled");
  appendEvent(state, "agent_cancelled", "Cancellation requested; the active tool is stopping safely.", { status: "cancelled" });
  await persistSession(state);
  return publicSession(state);
}

export async function continueIndependentAgentSession(
  ownerId: string,
  sessionId: string,
  message?: string,
): Promise<IndependentAgentPublicSession | undefined> {
  const state = await ownedRow(ownerId, sessionId);
  if (!state) return undefined;
  if (activeRuns.has(sessionId) || state.status === "running" || state.status === "queued") {
    throw new IndependentAgentError("This task is already active.", 409, "session_active");
  }
  if (message && !message.trim()) {
    throw new IndependentAgentError("Add a message describing how to continue this task.", 400, "message_required");
  }
  if (state.status === "completed" && !message?.trim()) {
    throw new IndependentAgentError("Add a message describing the next task or follow-up.", 400, "message_required");
  }
  const workspace = await resolveWorkspaceAccess(ownerId, state.projectId);
  if (!workspace) throw new IndependentAgentError("Workspace project not found.", 404, "workspace_not_found");
  if (!canWriteWorkspace(workspace.role)) {
    throw new IndependentAgentError("This workspace is read-only for your account.", 403, "workspace_forbidden");
  }
  state.workspaceOwnerId = workspace.ownerId;
  const provider = providerForModel(state.model);
  state.error = undefined;
  state.completedAt = undefined;
  state.response = undefined;
  setStatus(state, "running");
  const run = executeSession(state, provider, message?.trim() || undefined);
  void run.catch((error) => {
    logger.error({ err: error, sessionId }, "Independent Agent continuation escaped its runtime boundary");
  });
  await persistSession(state);
  return publicSession(state);
}

export async function subscribeIndependentAgentEvents(
  ownerId: string,
  sessionId: string,
  lastEventId: string | undefined,
  listener: IndependentAgentEventListener,
): Promise<{ events: IndependentAgentEvent[]; unsubscribe: () => void } | undefined> {
  const state = await workspaceAccessibleSession(ownerId, sessionId);
  if (!state) return undefined;
  const count = subscriberCounts.get(sessionId) ?? 0;
  if (count >= 12) {
    throw new IndependentAgentError("Too many live connections are open for this task.", 429, "live_connection_limit");
  }
  const lastSequence = lastEventId && /^\d{1,12}$/.test(lastEventId) ? Number(lastEventId) : undefined;
  const events = state.events.filter((event) => lastSequence === undefined || Number(event.id) > lastSequence);
  const subscribers = eventListeners.get(sessionId) ?? new Set<IndependentAgentEventListener>();
  subscribers.add(listener);
  eventListeners.set(sessionId, subscribers);
  subscriberCounts.set(sessionId, count + 1);
  let connected = true;
  return {
    events,
    unsubscribe: () => {
      if (!connected) return;
      connected = false;
      subscribers.delete(listener);
      if (!subscribers.size) eventListeners.delete(sessionId);
      const current = subscriberCounts.get(sessionId) ?? 1;
      if (current <= 1) subscriberCounts.delete(sessionId);
      else subscriberCounts.set(sessionId, current - 1);
    },
  };
}

