import type {
  ActionApprovalStatus,
  ActionRiskTier,
  ExecutionChannel,
  MobileAutonomyResourceBudgets,
  MobileAutonomyResourceUsage,
  MobileAutonomyTaskStatus,
  ModelRoutingCategory,
} from "@workspace/db";
import type { VerificationStatus } from "../../mobile-autonomy/types";

export type { ActionApprovalStatus, ActionRiskTier };

export type WorkflowDomain =
  | "research"
  | "content_creation"
  | "communication"
  | "productivity"
  | "general_web";

export type WorkflowStepKind =
  | "navigate_research"
  | "extract_structured"
  | "compare_sources"
  | "draft_content"
  | "prepare_calendar"
  | "preview_content"
  | "publish_content"
  | "categorize_messages"
  | "draft_reply"
  | "send_message"
  | "workspace_read"
  | "workspace_write"
  | "form_fill"
  | "form_submit"
  | "mcp_call"
  | "verify_outcome";

export type WorkflowStepStatus =
  | "pending"
  | "running"
  | "waiting_approval"
  | "waiting_user"
  | "completed"
  | "failed"
  | "skipped";

export interface StepSuccessCriterion {
  id: string;
  description: string;
  checkType:
    | "url_reachable"
    | "min_sources"
    | "dom_changed"
    | "expected_text"
    | "expected_url_includes"
    | "artifact_created"
    | "api_resource_id"
    | "approval_matched"
    | "post_action_readback";
  expectedValue?: string | number | boolean;
}

export interface WorkflowStepSpec {
  stepKey: string;
  title: string;
  stepKind: WorkflowStepKind;
  dependsOn: string[];
  riskTier: ActionRiskTier;
  channel: ExecutionChannel;
  capabilityId: string;
  actionName: string;
  actionParams: Record<string, unknown>;
  paramsHash: string;
  successCriteria: StepSuccessCriterion[];
  maxRetries: number;
  isIdempotent: boolean;
  modelCategoryHint?: ModelRoutingCategory;
}

export interface WorkflowPlan {
  workflowId: string;
  domain: WorkflowDomain;
  objective: string;
  steps: WorkflowStepSpec[];
  dagValid: boolean;
  topologicalOrder: string[];
  adaptiveGuidance?: string[];
  memoryContextSummary?: string;
  createdAt: string;
}

export interface ActionSafetyDecision {
  allowed: boolean;
  riskTier: ActionRiskTier;
  requiresApproval: boolean;
  blockedReason?: string;
  policyCode:
    | "low_risk_allowed"
    | "medium_risk_allowed"
    | "approval_required"
    | "approval_valid"
    | "approval_param_mismatch"
    | "approval_rejected_or_expired"
    | "blocked_unsafe_bypass"
    | "blocked_ssrf";
  paramsHash: string;
  canonicalParams: Record<string, unknown>;
}

export interface ParameterBoundApprovalRecord {
  id: string;
  userId: string;
  workflowId: string | null;
  stepId: string | null;
  taskId: string | null;
  actionName: string;
  capabilityId: string | null;
  riskTier: ActionRiskTier;
  canonicalParams: Record<string, unknown>;
  paramsHash: string;
  status: ActionApprovalStatus;
  summary: string;
  decisionNote: string | null;
  auditTrail: Array<Record<string, unknown>>;
  expiresAt: string;
  decidedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ResearchSourceRecord {
  url: string;
  title: string;
  capturedAt: string;
  contentHash: string;
  headings: string[];
  facts: Array<{ key: string; value: string }>;
  datesDetected: string[];
  pricesOrMetrics: string[];
  excerpt: string;
  verificationStatus: VerificationStatus;
}

export interface ResearchContradiction {
  topicKey: string;
  severity: "info" | "warning" | "conflict";
  values: Array<{ url: string; value: string; datesDetected: string[] }>;
  summary: string;
}

export interface SourceComparisonResult {
  sourcesCount: number;
  sources: ResearchSourceRecord[];
  contradictions: ResearchContradiction[];
  outdatedWarnings: Array<{ url: string; reason: string }>;
  consensusFacts: Array<{ key: string; value: string; sourceCount: number }>;
  summary: string;
}

export interface ContentDraftArtifact {
  draftId: string;
  platform: string;
  title: string;
  caption: string;
  hashtags: string[];
  mediaUrls: string[];
  scheduledFor?: string;
  calendarEntries: Array<{
    slot: string;
    title: string;
    platform: string;
    status: "draft" | "scheduled_pending_approval";
  }>;
  previewHtml: string;
  createdAt: string;
}

export interface CommunicationTriageResult {
  totalMessages: number;
  categories: Array<{
    category: "urgent" | "action_required" | "fyi" | "newsletter_or_low";
    count: number;
    messageIds: string[];
  }>;
  draftReplies: Array<{
    messageId: string;
    to: string;
    subject: string;
    body: string;
    paramsHash: string;
    status: "prepared_for_approval";
  }>;
  summary: string;
}

export interface WorkflowStepVerificationResult {
  stepKey: string;
  title: string;
  status: WorkflowStepStatus;
  verified: boolean;
  classification: VerificationStatus;
  checks: Array<{
    criterionId: string;
    description: string;
    passed: boolean;
    detail: string;
  }>;
  evidenceUrls: string[];
  screenshotIds: string[];
  modelUsed?: string;
  modelCategory?: ModelRoutingCategory;
  error?: string;
}

export interface WorkflowExecutionReport {
  workflowId: string;
  taskId: string | null;
  objective: string;
  status: MobileAutonomyTaskStatus;
  verificationOutcome: VerificationStatus;
  verifiedCompleted: boolean;
  summary: string;
  totalSteps: number;
  completedCount: number;
  failedCount: number;
  waitingApprovalCount: number;
  sourceUrls: string[];
  contradictionsFound: number;
  outdatedWarningsCount: number;
  artifacts: Array<{
    kind: string;
    id: string;
    summary: string;
  }>;
  stepVerifications: WorkflowStepVerificationResult[];
  approvalAudit: Array<{
    approvalId: string;
    actionName: string;
    status: ActionApprovalStatus;
    paramsHash: string;
    decidedAt: string | null;
  }>;
  modelTelemetry: {
    totalTokens: number;
    totalCostMicroUsd: number;
    byModel: Array<{
      modelId: string;
      category: string;
      calls: number;
      totalTokens: number;
      estimatedCostMicroUsd: number;
    }>;
  };
  generatedAt: string;
}

export interface WorkflowStateSnapshot {
  workflowId: string;
  userId: string;
  projectId: string;
  taskId: string | null;
  objective: string;
  status: MobileAutonomyTaskStatus;
  executionPlan: WorkflowPlan;
  currentStep: string | null;
  completedSteps: string[];
  pendingSteps: string[];
  failedSteps: string[];
  verificationResults: WorkflowStepVerificationResult[];
  approvalRequirements: Array<{
    approvalId: string;
    stepKey: string;
    actionName: string;
    riskTier: ActionRiskTier;
    paramsHash: string;
    status: ActionApprovalStatus;
    summary: string;
  }>;
  executionBudget: {
    usage: MobileAutonomyResourceUsage;
    budgets: MobileAutonomyResourceBudgets;
  };
  deadline: string;
  recoveryState: {
    recoveryCount: number;
    lastCheckpointSequence: number;
    lastRecoveredAt?: string;
    lastError?: string;
  };
  steps: Array<{
    id: string;
    stepKey: string;
    title: string;
    stepKind: string;
    dependsOn: string[];
    status: WorkflowStepStatus;
    riskTier: ActionRiskTier;
    channel: ExecutionChannel;
    capabilityId: string | null;
    actionName: string;
    actionParams: Record<string, unknown>;
    paramsHash: string;
    successCriteria: StepSuccessCriterion[];
    retryCount: number;
    maxRetries: number;
    idempotencyKey: string;
    modelCategory: ModelRoutingCategory | null;
    modelUsed: string | null;
    verificationStatus: string | null;
    verificationEvidence: Record<string, unknown> | null;
    error: string | null;
  }>;
  actionApprovals: ParameterBoundApprovalRecord[];
  evidenceReport: WorkflowExecutionReport | null;
  createdAt: string;
  updatedAt: string;
}
