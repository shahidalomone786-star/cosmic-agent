export const EREN_DEFAULT_MODEL =
  process.env.EREN_DEFAULT_MODEL?.trim() || "gemini-3.5-flash-lite";

export const EREN_BENCHMARK_MODELS = [
  "gemini-3.5-flash-lite",
  "gemini-3.5-flash",
] as const;

export const EREN_MAX_TURNS = 40;
export const EREN_MAX_RUNTIME_MS = 10 * 60 * 1000; // 10 minutes wall clock
export const EREN_FULL_TOOL_RESULTS_WINDOW = 6;
export const EREN_MAX_EVENTS = 250;
export const EREN_MAX_UNDO_FILES = 32;
export const EREN_MAX_UNDO_BYTES = 2_000_000; // 2 MB rolling soft budget in durable store
export const EREN_SOFT_UNDO_FILES = EREN_MAX_UNDO_FILES;
export const EREN_SOFT_UNDO_BYTES = EREN_MAX_UNDO_BYTES;
export const EREN_COMPACTION_TOKEN_THRESHOLD = 48_000;
export const EREN_COMPACTION_MODEL =
  process.env.EREN_COMPACTION_MODEL?.trim() || "gemini-3.5-flash-lite";
export const EREN_MAX_PREVIEW_SCREENSHOTS = 2;
export const EREN_MAX_INLINE_IMAGES_IN_CONTEXT = 2;
export { EREN_MAX_VISUAL_QA_ITERATIONS } from "./eren-visual-qa";
import type { ModelRoutingCategory } from "./model-router";
import type { MemoryAttributionSummary } from "./memory/types";
import type { VisualQaRunRecord, VisualQaViewportWorkerCapture } from "./eren-visual-qa";
export type { VisualQaRunRecord } from "./eren-visual-qa";
export { EREN_MAX_FUNCTIONAL_QA_ITERATIONS } from "./eren-functional-qa";
import type {
  FunctionalQaRunRecord,
  FunctionalQaRunnerInput,
  FunctionalQaRunnerOutput,
  FunctionalTestPlan,
} from "./eren-functional-qa";
export type {
  FunctionalCleanupStatus,
  FunctionalFailureCategory,
  FunctionalFailureRecord,
  FunctionalQaMilestone,
  FunctionalQaRepairMode,
  FunctionalQaRunRecord,
  FunctionalQaRunnerInput,
  FunctionalQaRunnerOutput,
  FunctionalQaScope,
  FunctionalRegressionRecord,
  FunctionalRepairAttempt,
  FunctionalRequirementTrace,
  FunctionalTestPlan,
  FunctionalTestScenario,
  FunctionalTestSuiteResult,
} from "./eren-functional-qa";
import type {
  ErenRecordedToolOutcome,
  ErenToolErrorCategory,
  ErenToolExecutionState,
  ErenToolExecutionTrace,
} from "./tool-execution-contract";
export type {
  ErenRecordedToolOutcome,
  ErenToolErrorCategory,
  ErenToolExecutionState,
  ErenToolExecutionTrace,
} from "./tool-execution-contract";
import type {
  ErenLifecyclePhase,
  ErenTaskEffortAssessment,
  ErenTaskEffortBudgets,
  ErenTaskEffortSignals,
  ErenTaskEffortTier,
} from "./intent/intent-types";
export type {
  ErenLifecyclePhase,
  ErenTaskEffortAssessment,
  ErenTaskEffortBudgets,
  ErenTaskEffortSignals,
  ErenTaskEffortTier,
} from "./intent/intent-types";

export type ErenStatus =
  | "queued"
  | "running"
  | "waiting_for_user"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted"
  | "paused";

export type ErenEventType =
  | "session_started"
  | "intent_classified"
  | "environment_selected"
  | "turn_started"
  | "narration"
  | "tool_started"
  | "tool_completed"
  | "tool_failed"
  | "file_changed"
  | "check_completed"
  | "loop_warning"
  | "plan_updated"
  | "question_asked"
  | "question_answered"
  | "narration_chunk"
  | "terminal_output"
  | "model_fallback"
  | "model_escalated"
  | "final_summary"
  | "session_completed"
  | "session_failed"
  | "session_cancelled"
  | "session_paused"
  | "session_resumed"
  | "context_compacted"
  | "memory_retrieved"
  | "usage_recorded"
  | "undo_completed"
  | "android_action"
  | "android_approval_required"
  | "popup_requested"
  | "popup_resolved"
  | "UI_POPUP_REQUEST"
  | "popup_lifecycle"
  | "background_task_delegated"
  | "background_task_completed"
  | "effort_classified"
  | "milestone_progress"
  | "quality_gate_checked"
  | "capability_advisory";

export type ErenPopupLifecycleStage =
  | "REQUESTED"
  | "EMITTED"
  | "RECEIVED"
  | "RENDERED"
  | "SUBMITTED"
  | "COMPLETED"
  | "CANCELLED"
  | "FAILED"
  | "EXPIRED";

export type ErenPopupType =
  | "api_key_config"
  | "ai_provider_connect"
  | "android_device_pairing"
  | "cloud_browser_config"
  | "mcp_server_config"
  | "oauth_authorization"
  | "tool_integration_setup"
  | "permission_approval"
  | "missing_parameters"
  | "workflow_config"
  | "connection_diagnostics"
  | "error_resolution"
  | "feature_settings"
  | "question_popup"
  | "visual_demo_popup";

export type ErenQuestionSelectionMode = "single" | "multiple";

export interface ErenQuestionOption {
  id: string;
  label: string;
  value: string;
}

export interface ErenQuestionPopupInput {
  request_id: string;
  question: string;
  explanation: string;
  options: ErenQuestionOption[];
  allow_other: boolean;
  allow_skip: boolean;
  selection_mode: ErenQuestionSelectionMode;
  expires_in_ms?: number;
}

export interface ErenQuestionPopupResult {
  request_id: string;
  status: "submitted" | "skipped" | "cancelled";
  selected_option_id: string | null;
  selected_value: string | string[] | null;
  selected_option_ids?: string[];
  other_text?: string;
}

export type ErenVisualPreviewAssetKind =
  | "screenshot"
  | "html_preview"
  | "project_asset"
  | "verified_url"
  | "generated_design";

export interface ErenVisualDemoPreviewItem {
  id: string;
  title: string;
  description: string;
  image_url?: string;
  asset_ref?: string;
  asset_kind?: ErenVisualPreviewAssetKind;
  html_preview?: {
    html: string;
    css?: string;
  };
  resolved_src?: string;
  verified_hash?: string;
  width?: number;
  height?: number;
}

export interface ErenVisualDemoPopupInput {
  request_id: string;
  title: string;
  description: string;
  previews: ErenVisualDemoPreviewItem[];
  expires_in_ms?: number;
}

export interface ErenVisualDemoPopupResult {
  request_id: string;
  status: "submitted" | "cancelled";
  selected_preview_id: string | null;
}

export type ErenPopupSecurityClassification =
  | "secret_credential"
  | "oauth_token"
  | "device_pairing"
  | "approval_gate"
  | "standard_input"
  | "diagnostic";

export interface ErenPopupFieldValidation {
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  patternMessage?: string;
  enumValues?: string[];
  mustBeHttpsOrUrl?: boolean;
}

export interface ErenPopupField {
  name: string;
  label: string;
  type: "text" | "password" | "select" | "url" | "textarea" | "checkbox" | "number";
  required?: boolean;
  sensitive?: boolean;
  placeholder?: string;
  helperText?: string;
  defaultValue?: string | boolean | number;
  options?: Array<{ value: string; label: string; description?: string }>;
  validation?: ErenPopupFieldValidation;
}

export interface ErenPopupRequest {
  requestId?: string;
  popupId: string;
  popupType: ErenPopupType;
  title: string;
  description?: string;
  explanation: string;
  requiredFields: ErenPopupField[];
  questionPayload?: ErenQuestionPopupInput;
  visualDemoPayload?: ErenVisualDemoPopupInput;
  conversationId?: string;
  validationRules?: {
    requireBackendVerification?: boolean;
    requireExplicitConsent?: boolean;
    confirmButtonLabel?: string;
    cancelButtonLabel?: string;
  };
  securityClassification: ErenPopupSecurityClassification;
  relatedCapability?: string;
  relatedTool?: string;
  capabilityId?: string;
  provider?: string;
  serverId?: string;
  approvalId?: string;
  taskId?: string;
  paramsHash?: string;
  actionSummary?: string;
  riskTier?: "low" | "medium" | "high";
  diagnosticsContext?: Record<string, unknown>;
  originalTaskId?: string;
  toolCallId?: string;
  triggerSource?: "preflight" | "tool_call" | "approval_gate" | "error_recovery" | "user_request";
  metadata?: Record<string, unknown>;
  requestedAt: string;
  expiresAt?: string;
  cancelledAt?: string;
  lifecycleState?: ErenPopupLifecycleStage;
  lifecycleTimestamps?: Partial<Record<ErenPopupLifecycleStage, string>>;
  renderError?: string;
}

export interface ErenPopupResolution {
  requestId?: string;
  popupId: string;
  popupType: ErenPopupType;
  status: "completed" | "submitted" | "skipped" | "cancelled" | "failed";
  verified: boolean;
  summary: string;
  unavailableReason?: string;
  selected_option_id?: string | null;
  selected_option_ids?: string[];
  selected_value?: string | string[] | null;
  other_text?: string;
  selected_preview_id?: string | null;
  duplicate?: boolean;
  alreadyResolved?: boolean;
  executionCount?: number;
  result?: Record<string, unknown>;
  resolvedAt?: string;
}

export interface ErenLiveSubsystemStatus {
  id:
    | "android_device_host"
    | "cloud_browser"
    | "ai_providers"
    | "mcp_servers"
    | "external_integrations"
    | "permissions";
  label: string;
  status: "ready" | "degraded" | "disconnected" | "attention_needed";
  summary: string;
  popupType: ErenPopupType;
  details: Record<string, unknown>;
}

export interface ErenLiveStatusSnapshot {
  checkedAt: string;
  subsystems: ErenLiveSubsystemStatus[];
  android: {
    connectedHosts: number;
    onlineDevices: number;
    selectedDevice: {
      id: string;
      model: string;
      serial: string;
      backend: string;
      connectionState: string;
    } | null;
  };
  cloudBrowser: {
    available: boolean;
    executableSource: string | null;
    activeSessions: number;
    error?: string;
  };
  aiProviders: {
    vaultEnabled: boolean;
    credentialSource: "user_vault" | "platform_env" | "none";
    activeUserKeys: number;
    coolingOrInvalidKeys: number;
    providers: Array<{ provider: string; activeCount: number; maskedLabels: string[] }>;
    ready: boolean;
  };
  mcpServers: {
    total: number;
    connected: number;
    degraded: number;
    unconsentedTools: number;
    servers: Array<{
      id: string;
      slug: string;
      name: string;
      status: string;
      healthStatus: string;
    }>;
  };
  externalIntegrations: {
    github: { connected: boolean; status: string };
    integrations: Array<{
      provider: string;
      status: string;
      eligible: boolean;
      accountLabel: string;
    }>;
  };
  permissions: {
    pendingApprovalsCount: number;
    pendingApprovalIds: string[];
  };
}

export interface ErenModelNotice {
  type: "model_fallback" | "model_escalated" | "capability_advisory";
  fromModel: string;
  toModel: string;
  reason: string;
  timestamp: string;
}

export interface ErenRequirementTraceItem {
  id: string;
  requirement: string;
  implementationLocation?: string;
  verificationMethod?: string;
  actualResult?: string;
  status: "pending" | "in_progress" | "implemented" | "verified" | "failed" | "not_verified";
}

export interface ErenQualityGateState {
  passed: boolean;
  continuationCount: number;
  lastCheckedAt: string;
  missingItems: string[];
  staleVerification: boolean;
  staleReview: boolean;
  reviewCompleted: boolean;
  blockedReason?: string;
}

export interface ErenModelSuitabilityAdvisory {
  modelId: string;
  suitable: boolean;
  severity: "none" | "advisory" | "warning";
  message?: string;
  reasons: string[];
  recommendedModels: string[];
  checkedAt: string;
}

export interface ErenEvent {
  id: string;
  sequence: number;
  seq?: number;
  sessionId: string;
  turn: number;
  type: ErenEventType;
  timestamp: string;
  message: string;
  tool?: string;
  toolCallId?: string;
  input?: Record<string, unknown>;
  output?: unknown;
  filePath?: string;
  diff?: string;
  addedLines?: number;
  removedLines?: number;
  status?: string;
  requestId?: string;
  lifecycleStage?: ErenPopupLifecycleStage;
  fromModel?: string;
  toModel?: string;
  reason?: string;
  keyId?: string;
  keyLabel?: string;
  usage?: {
    inputTokens?: number;
    cachedTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
  };
  verificationGate?: ErenVerificationGateSummary;
  backgroundTaskId?: string;
}

export interface ErenPlanStep {
  description: string;
  status: "pending" | "in_progress" | "completed";
}

export interface ErenPlan {
  steps: ErenPlanStep[];
  architectureSummary?: string;
  affectedFiles?: string[];
  verificationStrategy?: string;
  requirements?: ErenRequirementTraceItem[];
  reviewChecklist?: Record<string, boolean>;
  updatedAt: string;
}

export interface ErenUsage {
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  totalTokens: number;
  turns: number;
  toolCallCount?: number;
  estimatedCostUsd?: number;
  failedModelAttempts?: number;
  recoveryCalls?: number;
  screenshotPayloads?: number;
  compactionCount?: number;
}

export interface ErenModelRoutingDecisionRecord {
  turn: number;
  selectedCategory: ModelRoutingCategory;
  selectedModelId: string;
  escalatedFromModel?: string | null;
  fallbackFromModel?: string | null;
  reason: string;
  inputTokens: number;
  outputTokens: number;
  estimatedCostMicroUsd: number;
  timestamp: string;
}

export interface ErenRecoveryAttemptRecord {
  turn: number;
  signature: string;
  reason:
    | "identical_tool_call"
    | "repeated_failed_strategy"
    | "self_correction_verified"
    | "passive_read_search_streak"
    | "redundant_range_read"
    | "unchanged_plan_update"
    | "model_rate_limit"
    | "model_retry"
    | "budget_checkpoint";
  attempt: number;
  action: "warning" | "terminated" | "recovered" | "paused";
  tool?: string;
  timestamp: string;
}

export interface ErenChangedFile {
  path: string;
  operation: "create" | "edit" | "delete" | "rename";
  fromPath?: string;
  beforeSha256: string | null;
  afterSha256: string | null;
  diff?: string;
  addedLines?: number;
  removedLines?: number;
  updatedAt: string;
}

export interface ErenUndoFileEntry {
  path: string;
  existed: boolean;
  content: string | null;
  sha256: string | null;
  byteLength: number;
  recordedAt: string;
  seq?: number;
  oversizedSkipped?: boolean;
}

export interface ErenUndoManifest {
  sessionId: string;
  ownerId: string;
  workspaceOwnerId: string;
  projectId: string;
  createdAt: string;
  totalBytes: number;
  entries: Record<string, ErenUndoFileEntry>;
  prunedCount?: number;
  prunedPaths?: string[];
  oversizedSkippedPaths?: string[];
  nextSeq?: number;
}

export interface ErenUndoResult {
  sessionId: string;
  status: "undone";
  restoredFiles: string[];
  deletedCreatedFiles: string[];
  hashesVerified: boolean;
  undoneAt: string;
}

export interface GeminiInlineData {
  mimeType: string;
  data: string;
}

export interface ErenToolMediaAttachment {
  mimeType: "image/png" | "image/jpeg" | "image/webp";
  data: string;
  label: string;
  viewport?: string;
  cssWidth?: number;
  cssHeight?: number;
  width?: number;
  height?: number;
  byteLength?: number;
  entryPath?: string;
}

export interface GeminiPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  inlineData?: GeminiInlineData;
  functionCall?: {
    id?: string;
    name: string;
    args?: Record<string, unknown>;
  };
  functionResponse?: {
    id?: string;
    name: string;
    response: Record<string, unknown>;
  };
  [key: string]: unknown;
}

export interface GeminiContent {
  role: "user" | "model";
  parts: GeminiPart[];
}

export interface ErenModelTransition {
  fromModel: string;
  toModel: string;
  reason: string;
}

export interface ErenModelTurnResponse {
  content: GeminiContent;
  usage?: {
    inputTokens: number;
    cachedTokens?: number;
    outputTokens: number;
    totalTokens: number;
  };
  finishReason?: string;
  modelVersion?: string;
  effectiveModel?: string;
  fallback?: ErenModelTransition;
  escalation?: ErenModelTransition;
  keyId?: string;
  keyLabel?: string;
  failedAttempts?: number;
  recoveryCalls?: number;
  retryDelaysMs?: number[];
}

export interface ErenPendingQuestion {
  toolCallId: string;
  question: string;
  options: string[];
  requestedAt: string;
}

export interface ErenWebSearchResult {
  answer: string;
  sources: Array<{ title: string; url: string }>;
  effectiveModel?: string;
  fallback?: ErenModelTransition;
  keyId?: string;
  keyLabel?: string;
  usage?: {
    inputTokens: number;
    cachedTokens?: number;
    outputTokens: number;
    totalTokens: number;
  };
  failedAttempts?: number;
}

export interface ErenModelTurnRequest {
  model: string;
  systemInstruction: string;
  tools: Array<{ functionDeclarations: unknown[] }>;
  contents: GeminiContent[];
  deadlineAt: number;
  ownerId?: string;
  userId?: string;
  signal?: AbortSignal;
  thinkingOptions?: unknown;
  responseMimeType?: string;
  temperature?: number;
  allowModelFallback?: boolean;
  allowEscalation?: boolean;
  strictModelPolicy?: boolean;
  rateLimitBaseDelayMs?: number;
  rateLimitMaxDelayMs?: number;
  onNarrationChunk?: (chunk: string) => void;
}

export interface ErenModelClient {
  generateTurn(input: ErenModelTurnRequest): Promise<ErenModelTurnResponse>;
  groundedSearch?(input: {
    model: string;
    query: string;
    deadlineAt?: number;
    ownerId?: string;
    signal?: AbortSignal;
    allowModelFallback?: boolean;
  }): Promise<ErenWebSearchResult>;
}

export interface ErenLoopConfig {
  maxTurns?: number;
  maxRuntimeMs?: number;
  fullToolResultsWindow?: number;
  maxInlineImagesInContext?: number;
  maxUndoFiles?: number;
  maxUndoBytes?: number;
  checkTimeoutMs?: number;
  compactionTokenThreshold?: number;
  compactionModel?: string;
  enableSmartCompaction?: boolean;
  enableModelRouting?: boolean;
  allowModelFallback?: boolean;
  allowModelEscalation?: boolean;
  strictUserOnly?: boolean;
  preferredModelCategory?: ModelRoutingCategory;
  maxTotalTokensBudget?: number;
  maxEstimatedCostUsd?: number;
  maxToolCalls?: number;
  maxRecoveryCalls?: number;
  maxConsecutiveReadSearchOps?: number;
  maxIdenticalToolCalls?: number;
  maxConsecutiveUnchangedPlanUpdates?: number;
  maxRecoveryAttemptsPerSignature?: number;
  taskEffortOverride?: ErenTaskEffortTier;
  checkpointIntervalTurns?: number;
  enableQualityCompletionGate?: boolean;
  strictQualityGate?: boolean;
  maxQualityGateContinuations?: number;
  requirePostEditVerification?: boolean;
  rateLimitBaseDelayMs?: number;
  rateLimitMaxDelayMs?: number;
  autonomyTaskId?: string;
  disableAutoMemory?: boolean;
  enforceAiCredentialPreflight?: boolean;
  onModelDecision?: (decision: {
    selectedCategory: ModelRoutingCategory;
    selectedModelId: string;
    escalatedFromModel?: string | null;
    fallbackFromModel?: string | null;
    reason: string;
    inputTokens?: number;
    outputTokens?: number;
    estimatedCostMicroUsd?: number;
  }) => Promise<void> | void;
  titanMaxTurns?: number;
  titanMaxTokens?: number;
  titanTimeoutMs?: number;
  parentDeadlineAt?: number;
  titanDepth?: number;
  titanWorkerId?: string;
  deepworkRunId?: string;
  titanRateLimitBaseDelayMs?: number;
  titanJournal?: {
    beginJournalStep: (input: {
      taskId: string;
      userId: string;
      executionId: string;
      stepIndex: number;
      idempotencyKey: string;
      stepKind: string;
      actionName: string;
      intentSummary: string;
      payload: unknown;
      isIdempotent: boolean;
      modelCategory?: string | null;
      modelUsed?: string | null;
    }) => Promise<{
      decision: "proceed" | "already_completed" | "uncertain_in_flight";
      step: { resultSnapshot?: Record<string, unknown> | null };
    }>;
    completeJournalStep: (input: {
      taskId: string;
      idempotencyKey: string;
      verificationStatus: "REAL" | "FIXTURE" | "NOT_VERIFIED";
      resultSnapshot?: Record<string, unknown> | null;
      modelCategory?: string | null;
      modelUsed?: string | null;
    }) => Promise<void>;
    failJournalStep: (input: {
      taskId: string;
      idempotencyKey: string;
      error: string;
      verificationStatus?: "REAL" | "FIXTURE" | "NOT_VERIFIED";
    }) => Promise<void>;
  };
  executeWebSearch?: (input: {
    query: string;
    model: string;
    ownerId?: string;
    signal?: AbortSignal;
  }) => Promise<ErenWebSearchResult>;
  previewCheckRunner?: (input: {
    url: string;
    viewport: string;
    timeoutMs: number;
    signal?: AbortSignal;
  }) => Promise<Record<string, unknown>>;
  previewScreenshotRunner?: (input: {
    url: string;
    entryPath: string;
    viewports: string[];
    format: "jpeg" | "png";
    timeoutMs: number;
    signal?: AbortSignal;
  }) => Promise<{
    ok: boolean;
    available: boolean;
    pageTitle?: string;
    consoleErrors?: string[];
    pageErrors?: string[];
    failedRequests?: string[];
    overflow390px?: boolean;
    horizontalOverflow?: boolean;
    screenshots?: Array<{
      label: string;
      viewport: string;
      cssWidth: number;
      cssHeight: number;
      width: number;
      height: number;
      mimeType: "image/jpeg" | "image/png";
      byteLength: number;
      dataBase64: string;
      horizontalOverflow?: boolean;
    }>;
    error?: string;
  }>;
  previewInteractRunner?: (input: {
    url: string;
    steps: Array<Record<string, unknown>>;
    timeoutMs: number;
    signal?: AbortSignal;
  }) => Promise<Record<string, unknown>>;
  runVisualQaRunner?: (input: {
    url: string;
    entryPath: string;
    viewports: Array<"desktop" | "tablet" | "mobile">;
    timeoutMs: number;
    signal?: AbortSignal;
  }) => Promise<{
    ok: boolean;
    available: boolean;
    captures?: VisualQaViewportWorkerCapture[];
    reason?: string;
    error?: string;
  }>;
  runFunctionalQaRunner?: (
    input: FunctionalQaRunnerInput,
  ) => Promise<FunctionalQaRunnerOutput>;
}

export interface ErenFollowUpContextTurn {
  order: number;
  prompt: string;
  summary?: string;
  changedFiles: string[];
}

export interface ErenSessionState {
  mode: "eren";
  id: string;
  conversationId?: string;
  turnOrder?: number;
  clientRequestId?: string;
  promptHash?: string;
  ownerId: string;
  workspaceOwnerId: string;
  workspaceId: string;
  projectId: string;
  task: string;
  model: string;
  requestedModel?: string;
  selectedDeepWorkModelId?: string;
  effectiveModel?: string;
  modelNotices?: ErenModelNotice[];
  status: ErenStatus;
  turn: number;
  maxTurns: number;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  undoneAt?: string;
  pausedAt?: string;
  pauseReason?: string;
  pendingQuestion?: ErenPendingQuestion;
  pendingPopup?: ErenPopupRequest;
  popupQueue?: ErenPopupRequest[];
  dismissedPopupKeys?: string[];
  resolvedPopups?: ErenPopupResolution[];
  askedUserCount?: number;
  webFetchCount?: number;
  webSearchCount?: number;
  downloadFileCount?: number;
  previewScreenshotCount?: number;
  visualQaCount?: number;
  visualQaRuns?: VisualQaRunRecord[];
  functionalQaCount?: number;
  functionalQaRuns?: FunctionalQaRunRecord[];
  functionalTestPlan?: FunctionalTestPlan;
  titanSummonCount?: number;
  canUndo: boolean;
  summary?: string;
  error?: string;
  errorCode?: string;
  usage: ErenUsage;
  toolCallCount?: number;
  estimatedCostUsd?: number;
  modelRoutingDecisions?: ErenModelRoutingDecisionRecord[];
  recoveryAttempts?: ErenRecoveryAttemptRecord[];
  changedFiles: ErenChangedFile[];
  plan?: ErenPlan;
  narrationLog: Array<{
    turn: number;
    kind: "pre_tool" | "final_summary";
    text: string;
    timestamp: string;
  }>;
  events: ErenEvent[];
  eventSequence: number;
  readFilesInRun: string[];
  readFileCache?: Record<
    string,
    {
      sha256: string;
      totalLines: number;
      fullFileRead: boolean;
      ranges: Array<{ start: number; end: number }>;
      lastReadTurn: number;
      compactedOut?: boolean;
    }
  >;
  executedToolCallIds?: string[];
  recordedToolOutcomes?: Record<string, ErenRecordedToolOutcome>;
  toolExecutionTraces?: ErenToolExecutionTrace[];
  failedAttemptsSummary?: string[];
  pinnedFiles?: string[];
  knowledgeSummary?: string;
  compactionCount?: number;
  savedContents?: GeminiContent[];
  pausedDuringModelTurn?: boolean;
  rateLimitPausesCount?: number;
  lastRetryAfterMs?: number;
  checkpoint?: {
    stoppedAtTurn: number;
    reason: string;
    errorCode?: string;
    taskEffortTier?: ErenTaskEffortTier;
    architectureSummary?: string;
    completedWork: string;
    changedFiles: string[];
    remainingWork?: string;
    readFiles?: string[];
    incompleteSteps?: string[];
    requirementTraceability?: ErenRequirementTraceItem[];
    lastVerificationTurn?: number;
    lastReviewTurn?: number;
    updatedAt: string;
  };
  taskEffort?: ErenTaskEffortAssessment;
  budgets?: ErenTaskEffortBudgets;
  requirementTraceability?: ErenRequirementTraceItem[];
  lastMutationTurn?: number;
  lastVerificationTurn?: number;
  lastReviewTurn?: number;
  reviewChangesCount?: number;
  qualityGateState?: ErenQualityGateState;
  modelSuitabilityAdvisory?: ErenModelSuitabilityAdvisory;
  milestones?: string[];
  priorTurnsSummary?: string;
  memoryAttribution?: MemoryAttributionSummary;
  executionGate?: {
    executionAllowed: boolean;
    requiresClarification: boolean;
    clarifyingQuestion: string | null;
    category: "conversational" | "informational" | "exploratory" | "actionable";
    toolScope: "none" | "workspace_and_browser" | "clarify_only";
    targetSurface: "none" | "workspace" | "browser" | "android_pwa" | "android_device" | "mcp" | "official_integration";
    isExplicitBrowserRequest: boolean;
    isExplicitAndroidPwaRequest: boolean;
    requiresApproval: boolean;
    reason: string;
  };
  activeEnvironment?: string;
  unifiedEnvironment?:
    | "CLOUD_BROWSER"
    | "ANDROID_WEB_BRIDGE"
    | "ANDROID_DEVICE_HOST"
    | "MCP"
    | "OFFICIAL_INTEGRATION"
    | "HUMAN_HANDOFF";
  activeBrowserSessionId?: string;
  activeTabId?: string;
  latestBrowserUrl?: string;
  latestScreenshotId?: string | null;
  latestVerificationStatus?: "REAL" | "FIXTURE" | "NOT_VERIFIED";
  activeAutonomyTaskId?: string;
  backgroundTaskIds?: string[];
  deepworkContinuation?: {
    runId: string;
    parentTaskId: string;
    reportVersion: number;
  };
  runCheckResults?: ErenRunCheckRecord[];
  verificationGate?: ErenVerificationGateSummary;
}

export interface ErenRunCheckRecord {
  check: "typecheck" | "build" | "test";
  ok: boolean;
  exitCode: number;
  runner: string;
  durationMs: number;
  timedOut?: boolean;
  qualityGateFailed?: boolean;
  testCounts?: {
    framework: string;
    tests: number;
    passed: number;
    failed: number;
    skipped: number;
  };
  testQualityValid?: boolean;
  testQualitySummary?: string;
  testQualityIssues?: string[];
  timestamp: string;
}

export interface ErenVerificationGateSummary {
  overallStatus: "PASS" | "PARTIAL" | "FAIL" | "NOT_VERIFIED";
  finalVerificationPassed: boolean;
  qaVerdict: "PASS" | "FAIL" | "BLOCKED" | "NOT_VERIFIED";
  visualQaCount: number;
  functionalQaCount: number;
  checksExecuted: number;
  failedChecks: number;
  fakeTestDetected: boolean;
  summaryCorrected: boolean;
  issues: string[];
  updatedAt: string;
}

