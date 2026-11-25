import type {
  ExecutionChannel,
  MobileAutonomyResourceBudgets,
  MobileAutonomyResourceUsage,
  MobileAutonomyTaskStatus,
  ModelRoutingCategory,
} from "@workspace/db";

export type {
  MobileAutonomyResourceBudgets,
  MobileAutonomyResourceUsage,
  ModelRoutingCategory,
};

export type VerificationStatus = "REAL" | "FIXTURE" | "NOT_VERIFIED";

export type RetentionPolicy = "ephemeral_context_only" | "ttl_24h" | "ttl_7d";

export interface CapabilityDefinition {
  id: string;
  version: string;
  title: string;
  name?: string;
  description: string;
  executionChannel: ExecutionChannel;
  channel?: ExecutionChannel;
  requiredPermissions: string[];
  preconditions: string[];
  requiresApproval: boolean;
  riskLevel: "low" | "medium" | "high";
  riskTier?: "low" | "medium" | "high";
  expectedPostconditions: string[];
  verificationStrategy: string;
  availability: "available" | "conditional" | "requires_user_gesture" | "unavailable";
  availabilityReason?: string;
  supportsOffline?: boolean;
}

export interface UnsupportedAndroidCapability {
  id: string;
  title: string;
  label?: string;
  reason: string;
  alternative: string;
}

export interface TaskStepSpec {
  id: string;
  title: string;
  capabilityId: string;
  executionChannel: ExecutionChannel;
  status:
    | "pending"
    | "running"
    | "waiting_user"
    | "waiting_approval"
    | "completed"
    | "failed"
    | "skipped";
  requiresApproval: boolean;
  isIdempotent?: boolean;
  targetUrl?: string;
  instruction?: string;
  verificationNote?: string;
  verificationStatus?: VerificationStatus;
  modelCategory?: ModelRoutingCategory;
  modelUsed?: string;
  retryCount?: number;
  paramsHash?: string;
}

export interface HandoffRequestPayload {
  id: string;
  instruction: string;
  actionLabel: string;
  targetUrl?: string;
  intentUri?: string;
  safeUriType?: "https" | "mailto" | "intent" | "none";
  expectedPostcondition: string;
  requiresScreenshotEvidence: boolean;
  requiresScreenshot?: boolean;
  reason?: string;
  candidates?: Array<{ label: string; detail?: string; target?: string }>;
  requestedAt: string;
  resumedAt?: string;
  userNote?: string;
  evidenceArtifactId?: string;
}

export interface PendingApprovalPayload {
  id: string;
  capabilityId: string;
  action?: string;
  executionChannel: ExecutionChannel;
  riskLevel: "low" | "medium" | "high";
  riskTier?: "low" | "medium" | "high";
  summary: string;
  actionDetails: Record<string, unknown>;
  requestedAt: string;
  paramsHash?: string;
  approvalId?: string;
  decision?: "approved" | "rejected" | "invalidated";
  decidedAt?: string;
  decisionNote?: string;
}

export interface VerificationReportPayload {
  outcome: VerificationStatus;
  verifiedAt: string;
  summary: string;
  checks: Array<{
    name: string;
    passed: boolean;
    classification: VerificationStatus;
    detail: string;
  }>;
  uncertainties: string[];
}

export interface MobileAutonomyTaskRecord {
  id: string;
  userId: string;
  projectId: string;
  erenSessionId: string | null;
  idempotencyKey: string | null;
  title: string;
  goal: string;
  status: MobileAutonomyTaskStatus;
  executionChannel: ExecutionChannel;
  channel: ExecutionChannel;
  capabilityId: string | null;
  executionId: string | null;
  workflowId?: string | null;
  currentObjective: string | null;
  currentSubtask: string | null;
  modelCategory: ModelRoutingCategory | null;
  activeModelId: string | null;
  verificationStatus: VerificationStatus;
  currentStep: string | null;
  stepCount: number;
  maxSteps: number;
  steps: TaskStepSpec[];
  currentStepIndex: number;
  retryCount: number;
  recoveryCount: number;
  maxRetries: number;
  maxRuntimeMs: number;
  tokenBudget: number;
  tokensUsed: number;
  inputTokensUsed: number;
  outputTokensUsed: number;
  estimatedCostMicroUsd: number;
  resourceUsage: MobileAutonomyResourceUsage;
  resourceBudgets: MobileAutonomyResourceBudgets;
  browserSessionId: string | null;
  activeTabId: string | null;
  deadlineAt: string;
  workerId: string | null;
  leaseToken: string | null;
  leaseExpiresAt: string | null;
  lastHeartbeatAt: string | null;
  handoffRequest: HandoffRequestPayload | null;
  pendingApproval: PendingApprovalPayload | null;
  verificationReport: VerificationReportPayload | null;
  outcomeSummary: Record<string, unknown> | null;
  resultSummary: string | null;
  error: string | null;
  lastError: string | null;
  metadata: Record<string, unknown>;
  // Phase 6C Shared Dual-Environment Contract
  sourceSurface: "website" | "pwa" | "api";
  selectedEnvironment: ExecutionChannel;
  environmentCapabilities: Record<string, unknown>;
  checkpointId: string | null;
  approvalState: string;
  approvalParameterHash: string | null;
  evidenceReferences: Array<Record<string, unknown>>;
  errorCode: string | null;
  recoveryState: Record<string, unknown>;
  // Canonical Shared Contract aliases for cross-surface consumers (Website <-> PWA <-> API)
  task_id: string;
  user_id: string;
  intent: string;
  selected_environment: ExecutionChannel;
  environment_capabilities: Record<string, unknown>;
  task_status: MobileAutonomyTaskStatus;
  current_step: string | null;
  checkpoint_id: string | null;
  browser_session_id: string | null;
  approval_state: string;
  approval_parameter_hash: string | null;
  evidence_references: Array<Record<string, unknown>>;
  error_code: string | null;
  recovery_state: Record<string, unknown>;
  source_surface: "website" | "pwa" | "api";
  created_at: string;
  updated_at: string;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  pausedAt: string | null;
  completedAt: string | null;
}

export interface MobileAutonomyCheckpointRecord {
  id: string;
  taskId: string;
  userId: string;
  sequence: number;
  label: string;
  phase: string;
  status: string;
  stateSnapshot: Record<string, unknown>;
  createdAt: string;
}

export interface MobileAutonomyEventRecord {
  id: string;
  taskId: string;
  userId: string;
  sequence: number;
  type: string;
  channel: string | null;
  status: string | null;
  message: string;
  payload: Record<string, unknown>;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface MobileAutonomyArtifactRecord {
  id: string;
  taskId: string;
  userId: string;
  browserSessionId: string | null;
  kind: string;
  mimeType: string;
  byteLength: number;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  sha256: string;
  storageBackend: string;
  storageKey: string | null;
  storageRedacted: boolean;
  ocrText: string | null;
  extractedText: string | null;
  redactedText: string | null;
  redactionCount: number;
  structuredContext: Record<string, unknown>;
  extractedSummary: Record<string, unknown>;
  redactionSummary: Record<string, unknown>;
  confidence: number;
  uncertaintyNotes: string | null;
  analysisStatus: VerificationStatus;
  retentionPolicy: RetentionPolicy;
  expiresAt: string;
  deletedAt: string | null;
  createdAt: string;
}

export interface MobileAutonomyJournalStepRecord {
  id: string;
  taskId: string;
  userId: string;
  executionId: string;
  stepIndex: number;
  idempotencyKey: string;
  stepKind: string;
  actionName: string;
  intentSummary: string;
  payloadHash: string;
  isIdempotent: boolean;
  status: string;
  attemptCount: number;
  modelCategory: string | null;
  modelUsed: string | null;
  verificationStatus: string | null;
  resultSnapshot: Record<string, unknown> | null;
  error: string | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MobileAutonomyModelDecisionRecord {
  id: string;
  taskId: string;
  userId: string;
  executionId: string | null;
  stepIndex: number | null;
  taskType: string;
  requestedCategory: string;
  selectedCategory: string;
  selectedModelId: string;
  provider: string;
  capabilityCheckPassed: boolean;
  capabilityCheckReason: string | null;
  escalatedFromModel: string | null;
  fallbackFromModel: string | null;
  reason: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  totalTokens: number;
  estimatedCostMicroUsd: number;
  latencyMs: number;
  status: string;
  createdAt: string;
}

export interface PublicIntegrationRecord {
  id: string;
  provider: string;
  accountLabel: string;
  accountType: string;
  eligible: boolean;
  eligibilityReason: string | null;
  scopes: string[];
  hasSecret: boolean;
  hasEncryptedSecret: boolean;
  tokenHint: string | null;
  status: string;
  expiresAt: string | null;
  lastVerifiedAt: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface PublicWebSessionRecord {
  id: string;
  deviceLabel: string;
  userAgentSummary: string;
  platform: string;
  pwaInstalled: boolean;
  displayMode: string;
  capabilities: Record<string, unknown>;
  hasPushSubscription: boolean;
  revoked: boolean;
  lastSeenAt: string;
  createdAt: string;
  revokedAt: string | null;
}
