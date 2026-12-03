import type {
  DeepWorkContinuationStatus,
  DeepWorkExecutionMode,
  DeepWorkExecutionType,
  DeepWorkRunStatus,
} from "@workspace/db";
import type { ErenModelClient, GeminiContent } from "../eren-types";

export type {
  DeepWorkContinuationStatus,
  DeepWorkExecutionMode,
  DeepWorkExecutionType,
  DeepWorkRunStatus,
};

export type DeepWorkPriority = "low" | "normal" | "high";

export const DEEPWORK_DEFAULT_MAX_DURATION_MS = 2 * 60 * 60 * 1000; // 2 hours
export const DEEPWORK_HARD_MAX_DURATION_MS = 12 * 60 * 60 * 1000; // 12 hours
export const DEEPWORK_DEFAULT_MAX_TOKENS = 400_000;
export const DEEPWORK_HARD_MAX_TOKENS = 4_000_000;
export const DEEPWORK_DEFAULT_MAX_STEPS = 40;
export const DEEPWORK_HARD_MAX_STEPS = 250;
export const DEEPWORK_DEFAULT_MAX_COST_USD = 5.0;
export const DEEPWORK_HARD_MAX_COST_USD = 50.0;
export const DEEPWORK_DEFAULT_LEASE_TTL_MS = 90_000;
export const DEEPWORK_DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
export const DEEPWORK_MAX_ACTIVE_RUNS_PER_USER = 5;

export interface DeepWorkModelSnapshot {
  providerId: string;
  modelId: string;
  apiModelId: string;
  modelDisplayName: string;
  generationSettings: {
    temperature?: number;
    thinkingMode?: string;
    stripSamplingParams?: boolean;
  };
  contextWindow: number;
  supportedModalities: string[];
  supportedTools: boolean;
  supportsVision: boolean;
  credentialSourceReference: string;
  routingPreferences: {
    allowModelFallback: boolean;
    allowModelEscalation: boolean;
    strictUserSelection: boolean;
  };
  capturedAt: string;
}

export interface DeepWorkCapabilityGrant {
  executionMode: DeepWorkExecutionMode;
  allowedToolNames: string[];
  deniedToolNames: string[];
  allowBrowser: boolean;
  allowMcp: boolean;
  allowTitans: boolean;
  allowWorkspaceWrites: boolean;
  maxTitanCalls: number;
  requireApprovalForHighRisk: boolean;
  requiresVision: boolean;
}

export interface DeepWorkBudget {
  maxDurationMs: number;
  maxTokens: number;
  maxSteps: number;
  maxCostUsd: number;
  maxToolCalls: number;
  maxRateLimitRetries: number;
  maxTransientRetries?: number;
}

export interface DeepWorkUsage {
  stepsExecuted: number;
  turnsExecuted: number;
  toolCallsExecuted: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  totalTokens: number;
  estimatedCostMicroUsd: number;
  elapsedMs: number;
  rateLimitRetries: number;
  transientRetries?: number;
  titanCalls: number;
}

export interface DeepWorkApprovalState {
  approvalId: string;
  actionName: string;
  riskTier: "medium" | "high";
  paramsSummary: Record<string, unknown>;
  reason: string;
  status: "pending" | "approved" | "rejected";
  requestedAt: string;
  decidedAt?: string;
  decisionNote?: string;
}

export interface DeepWorkFinding {
  title: string;
  detail: string;
  category?: string;
  confidence?: "high" | "medium" | "low";
  evidenceRefs?: string[];
}

export interface DeepWorkSourceCitation {
  title: string;
  urlOrPath: string;
  verificationStatus: "REAL" | "FIXTURE" | "NOT_VERIFIED";
  excerpt?: string;
}

export interface DeepWorkReport {
  reportVersion: number;
  runId: string;
  objective: string;
  status: "completed" | "partial" | "failed" | "cancelled";
  summary: string;
  findings: DeepWorkFinding[];
  sources: DeepWorkSourceCitation[];
  workspaceLocations: string[];
  artifacts: Array<{
    id: string;
    kind: string;
    title: string;
    path?: string | null;
  }>;
  changedFiles: string[];
  confidenceAssessment: {
    level: "high" | "medium" | "low";
    notes: string;
    knowledgeGaps: string[];
  };
  unresolvedErrors: string[];
  recommendedNextSteps: string[];
  usage: DeepWorkUsage;
  modelSnapshot: DeepWorkModelSnapshot;
  generatedAt: string;
}

export interface DeepWorkDelegationEvaluation {
  shouldDelegate: boolean;
  score: number;
  reason: string;
  rejectionCategory?:
    | "conversational_or_greeting"
    | "simple_informational"
    | "small_quick_task"
    | "foreground_sufficient";
  recommendedExecutionType: DeepWorkExecutionType;
  recommendedMode: DeepWorkExecutionMode;
  factors: {
    estimatedDurationCategory: "trivial" | "short" | "extended" | "hours_long";
    independentSubtasks: boolean;
    manySourcesOrLargeScope: boolean;
    parallelForegroundBenefit: boolean;
    explicitBackgroundRequest: boolean;
  };
}

export interface DelegateBackgroundTaskInput {
  userId: string;
  workspaceId?: string;
  conversationId: string;
  parentTaskId: string;
  objective: string;
  detailedDirective: string;
  executionType?: DeepWorkExecutionType;
  executionMode?: DeepWorkExecutionMode;
  contextFiles?: string[];
  researchScope?: string;
  selectedModel?: string;
  allowModelFallback?: boolean;
  priority?: DeepWorkPriority;
  requiresVision?: boolean;
  allowBrowser?: boolean;
  allowMcp?: boolean;
  allowTitans?: boolean;
  budgets?: Partial<DeepWorkBudget>;
  effortTier?:
    | "conversation"
    | "small_execution"
    | "standard_engineering"
    | "deep_engineering"
    | "long_horizon_engineering";
  forcePolicyBypass?: boolean;
  idempotencyKey?: string;
}

export interface DeepWorkCheckpointPayload {
  stage: string;
  turn: number;
  stepsCompleted: number;
  contents: GeminiContent[];
  findingsDraft: DeepWorkFinding[];
  sourcesDraft: DeepWorkSourceCitation[];
  workspaceLocations: string[];
  changedFiles: string[];
  unresolvedErrors: string[];
  pendingToolCall?: {
    id?: string;
    name: string;
    args: Record<string, unknown>;
  } | null;
  summary: string;
}

export interface DeepWorkRunRecord {
  id: string;
  userId: string;
  workspaceId: string;
  conversationId: string;
  parentTaskId: string;
  objective: string;
  directive: string;
  executionType: DeepWorkExecutionType;
  executionMode: DeepWorkExecutionMode;
  status: DeepWorkRunStatus;
  currentStage: string;
  priority: string;
  modelSnapshotJson: DeepWorkModelSnapshot;
  capabilityGrantJson: DeepWorkCapabilityGrant;
  budgetJson: DeepWorkBudget;
  usageJson: DeepWorkUsage;
  approvalStateJson: DeepWorkApprovalState | null;
  reportVersion: number;
  reportJson: DeepWorkReport | null;
  errorSummary: string | null;
  workerId: string | null;
  leaseOwner: string | null;
  leaseGeneration: number;
  leaseExpiresAt: Date | null;
  heartbeatAt: Date | null;
  attemptCount: number;
  maxRetries: number;
  lastCheckpointSeq: number;
  idempotencyKey?: string | null;
  nextRetryAt: Date | null;
  startedAt: Date | null;
  completedAt: Date | null;
  cancelledAt: Date | null;
  deadlineAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface DeepWorkStepRecord {
  id: string;
  runId: string;
  userId: string;
  stepKey: string;
  sequence: number;
  title: string;
  stepKind: string;
  toolName: string | null;
  idempotencyKey: string;
  status: "pending" | "running" | "completed" | "failed" | "blocked" | "skipped";
  attemptCount: number;
  inputSummary: Record<string, unknown>;
  outputSummary: Record<string, unknown> | null;
  error: string | null;
  startedAt: Date;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface DeepWorkCheckpointRecord {
  id: string;
  runId: string;
  userId: string;
  sequence: number;
  stage: string;
  stateJson: DeepWorkCheckpointPayload;
  summary: string;
  payloadSha256?: string | null;
  createdAt: Date;
}

export interface DeepWorkEventRecord {
  id: string;
  runId: string;
  userId: string;
  sequence: number;
  type: string;
  stage: string | null;
  message: string;
  payloadJson: Record<string, unknown>;
  createdAt: Date;
}

export interface DeepWorkArtifactRecord {
  id: string;
  runId: string;
  userId: string;
  kind: string;
  title: string;
  path: string | null;
  mimeType: string;
  contentText: string | null;
  metadataJson: Record<string, unknown>;
  sha256: string;
  idempotencyKey?: string | null;
  createdAt: Date;
}

export interface DeepWorkContinuationRecord {
  id: string;
  runId: string;
  userId: string;
  workspaceId: string;
  conversationId: string;
  parentTaskId: string;
  reportVersion: number;
  idempotencyKey: string;
  status: DeepWorkContinuationStatus;
  resumedSessionId: string | null;
  claimOwner: string | null;
  claimedAt: Date | null;
  nextAttemptAt: Date | null;
  attempts: number;
  lastError: string | null;
  payloadJson: Record<string, unknown>;
  dispatchedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface DeepWorkRunDetail {
  run: DeepWorkRunRecord;
  steps: DeepWorkStepRecord[];
  checkpoints: DeepWorkCheckpointRecord[];
  events: DeepWorkEventRecord[];
  artifacts: DeepWorkArtifactRecord[];
  continuations: DeepWorkContinuationRecord[];
}

export interface DeepWorkWorkerDependencies {
  modelClient?: ErenModelClient;
  executeWebSearch?: (input: {
    query: string;
    model: string;
    ownerId?: string;
    signal?: AbortSignal;
  }) => Promise<{
    answer: string;
    sources: Array<{ title: string; url: string }>;
  }>;
  toolExecutorOverride?: (input: {
    run: DeepWorkRunRecord;
    toolName: string;
    args: Record<string, unknown>;
    signal?: AbortSignal;
  }) => Promise<Record<string, unknown>>;
  continuationStarter?: (input: {
    ownerId: string;
    projectId: string;
    conversationId: string;
    turnOrder: number;
    task: string;
    model?: string;
    clientRequestId: string;
    deepworkContinuation: {
      runId: string;
      parentTaskId: string;
      reportVersion: number;
    };
  }) => Promise<{ sessionId: string }>;
}

export function isTerminalDeepWorkStatus(status: DeepWorkRunStatus): boolean {
  return (
    status === "completed" ||
    status === "partial" ||
    status === "failed" ||
    status === "cancelled"
  );
}

export class DeepWorkLeaseLostError extends Error {
  readonly code = "deepwork_lease_lost";
  constructor(message = "DeepWork worker lease was lost or fenced out by a newer generation.") {
    super(message);
    this.name = "DeepWorkLeaseLostError";
  }
}

export class DeepWorkRunCancelledError extends Error {
  readonly code = "deepwork_run_cancelled";
  constructor(message = "DeepWork run was cancelled.") {
    super(message);
    this.name = "DeepWorkRunCancelledError";
  }
}

export function buildDeepWorkLogContext(input: {
  userId?: string;
  projectId?: string;
  backgroundTaskId?: string;
  parentTaskId?: string;
  workerId?: string | null;
  leaseGeneration?: number | null;
  eventId?: string | null;
  continuationId?: string | null;
}): Record<string, unknown> {
  return {
    ...(input.userId ? { user_id: input.userId } : {}),
    ...(input.projectId ? { project_id: input.projectId } : {}),
    ...(input.backgroundTaskId ? { background_task_id: input.backgroundTaskId } : {}),
    ...(input.parentTaskId ? { parent_task_id: input.parentTaskId } : {}),
    ...(input.workerId ? { worker_id: input.workerId } : {}),
    ...(typeof input.leaseGeneration === "number"
      ? { lease_generation: input.leaseGeneration }
      : {}),
    ...(input.eventId ? { event_id: input.eventId } : {}),
    ...(input.continuationId ? { continuation_id: input.continuationId } : {}),
  };
}

