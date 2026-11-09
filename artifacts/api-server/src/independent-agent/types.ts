import type { AgentMessage } from "@cline/agents";

export type IndependentAgentStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export type IndependentAgentEventType =
  | "session_started"
  | "agent_started"
  | "model_started"
  | "model_stream"
  | "tool_started"
  | "tool_progress"
  | "tool_completed"
  | "terminal_output"
  | "file_changed"
  | "recovery"
  | "verification_started"
  | "verification_completed"
  | "agent_completed"
  | "agent_failed"
  | "agent_cancelled"
  | "usage_updated"
  | "session_resumed";

export type IndependentAgentUsage = {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
};

export type IndependentAgentEvent = {
  id: string;
  type: IndependentAgentEventType;
  timestamp: string;
  message: string;
  tool?: string;
  input?: Record<string, unknown>;
  output?: string;
  filePath?: string;
  diff?: string;
  status?: string;
  exitCode?: number;
  durationMs?: number;
  usage?: IndependentAgentUsage;
};

export type IndependentAgentChangedFile = {
  path: string;
  operation: "create" | "edit" | "delete" | "move";
  diff: string;
  updatedAt: string;
};

export type IndependentAgentFileBaseline = {
  content: string;
  hash: string;
} | null;

export type IndependentAgentSessionState = {
  id: string;
  ownerId: string;
  workspaceOwnerId: string;
  projectId: string;
  task: string;
  status: IndependentAgentStatus;
  model: string;
  provider: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string | null;
  response?: string;
  error?: string;
  iteration: number;
  usage: IndependentAgentUsage;
  changedFiles: IndependentAgentChangedFile[];
  events: IndependentAgentEvent[];
  eventSequence: number;
  transcript: AgentMessage[];
  fileBaselines: Record<string, IndependentAgentFileBaseline>;
};

export type IndependentAgentPublicSession = Omit<
  IndependentAgentSessionState,
  "ownerId" | "workspaceOwnerId" | "eventSequence" | "transcript" | "fileBaselines"
>;

export type IndependentAgentEventListener = (event: IndependentAgentEvent) => void;

export const MAX_INDEPENDENT_AGENT_SESSIONS = 40;
export const MAX_INDEPENDENT_AGENT_EVENTS = 500;
export const MAX_INDEPENDENT_AGENT_ITERATIONS = 28;
export const MAX_INDEPENDENT_AGENT_RUNTIME_MS = 12 * 60 * 1000;

