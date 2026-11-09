import { createHash } from "node:crypto";
import type { AgentRunInput, AgentSession } from "./agent-runtime";

export function createAgentSessionFingerprint(input: AgentRunInput): string {
  return createHash("sha256").update(JSON.stringify({
    ownerId: input.ownerId ?? null,
    task: input.task.trim(),
    model: input.model,
    repository: input.repository ?? null,
    workspace: input.workspace
      ? { userId: input.workspace.userId, projectId: input.workspace.projectId }
      : null,
    paths: input.paths ?? [],
  })).digest("hex");
}

export class AgentSessionDeduplicator {
  private readonly inFlight = new Map<string, {
    session?: AgentSession;
    promise: Promise<AgentSession>;
  }>();

  start(
    input: AgentRunInput,
    execute: (onSessionReady: (session: AgentSession) => void) => Promise<AgentSession>,
  ): { session?: AgentSession; promise: Promise<AgentSession> } {
    const key = createAgentSessionFingerprint(input);
    const existing = this.inFlight.get(key);
    if (existing) return existing;

    let resolveRun!: (session: AgentSession) => void;
    let rejectRun!: (error: unknown) => void;
    const promise = new Promise<AgentSession>((resolve, reject) => {
      resolveRun = resolve;
      rejectRun = reject;
    });
    const entry: { session?: AgentSession; promise: Promise<AgentSession> } = { promise };
    this.inFlight.set(key, entry);

    try {
      const run = execute((session) => {
        entry.session = session;
      });
      void run.then(resolveRun, rejectRun).finally(() => {
        if (this.inFlight.get(key) === entry) this.inFlight.delete(key);
      });
    } catch (error) {
      rejectRun(error);
      if (this.inFlight.get(key) === entry) this.inFlight.delete(key);
    }
    return entry;
  }

  run(input: AgentRunInput, execute: () => Promise<AgentSession>): Promise<AgentSession> {
    return this.start(input, async (onSessionReady) => {
      const session = await execute();
      onSessionReady(session);
      return session;
    }).promise;
  }
}