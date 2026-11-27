import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  real,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { usersTable } from "./auth";

export const MOBILE_AUTONOMY_TASK_STATUSES = [
  "CREATED",
  "PLANNING",
  "RUNNING",
  "WAITING_FOR_USER",
  "WAITING_FOR_APPROVAL",
  "CHECKPOINTED",
  "RECOVERY_PENDING",
  "PAUSED",
  "VERIFYING",
  "COMPLETED",
  "FAILED",
  "CANCELLED",
] as const;

export type MobileAutonomyTaskStatus =
  (typeof MOBILE_AUTONOMY_TASK_STATUSES)[number];

export const EXECUTION_CHANNELS = [
  "CLOUD_BROWSER",
  "OFFICIAL_API",
  "ANDROID_WEB_BRIDGE",
  "ANDROID_DEVICE_HOST",
  "HUMAN_HANDOFF",
  "MCP",
] as const;

export type ExecutionChannel = (typeof EXECUTION_CHANNELS)[number];

export const MODEL_ROUTING_CATEGORIES = [
  "flash_lite",
  "gemma",
  "vision",
  "advanced",
] as const;

export type ModelRoutingCategory = (typeof MODEL_ROUTING_CATEGORIES)[number];

export interface MobileAutonomyResourceUsage {
  tokensUsed: number;
  inputTokensUsed: number;
  outputTokensUsed: number;
  cachedTokensUsed: number;
  modelCalls: number;
  visionRequests: number;
  screenshotCount: number;
  screenshotBytes: number;
  browserActions: number;
  toolDurationMs: number;
  retries: number;
  titanCalls: number;
  estimatedCostMicroUsd: number;
}

export interface MobileAutonomyResourceBudgets {
  maxTokens: number;
  maxModelCalls: number;
  maxVisionRequests: number;
  maxScreenshots: number;
  maxScreenshotBytes: number;
  maxBrowserActions: number;
  maxToolDurationMs: number;
  maxRetries: number;
  maxRuntimeMs: number;
}

export const DEFAULT_AUTONOMY_RESOURCE_USAGE: MobileAutonomyResourceUsage = {
  tokensUsed: 0,
  inputTokensUsed: 0,
  outputTokensUsed: 0,
  cachedTokensUsed: 0,
  modelCalls: 0,
  visionRequests: 0,
  screenshotCount: 0,
  screenshotBytes: 0,
  browserActions: 0,
  toolDurationMs: 0,
  retries: 0,
  titanCalls: 0,
  estimatedCostMicroUsd: 0,
};

export const DEFAULT_AUTONOMY_RESOURCE_BUDGETS: MobileAutonomyResourceBudgets = {
  maxTokens: 120_000,
  maxModelCalls: 120,
  maxVisionRequests: 24,
  maxScreenshots: 40,
  maxScreenshotBytes: 25 * 1024 * 1024,
  maxBrowserActions: 80,
  maxToolDurationMs: 20 * 60 * 1000,
  maxRetries: 5,
  maxRuntimeMs: 30 * 60 * 1000,
};

export const mobileAutonomyTasksTable = pgTable(
  "mobile_autonomy_tasks",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    projectId: text("project_id").notNull().default("default"),
    erenSessionId: text("eren_session_id"),
    idempotencyKey: text("idempotency_key"),
    title: text("title").notNull(),
    goal: text("goal").notNull(),
    status: text("status")
      .$type<MobileAutonomyTaskStatus>()
      .notNull()
      .default("CREATED"),
    executionChannel: text("execution_channel")
      .$type<ExecutionChannel>()
      .notNull()
      .default("CLOUD_BROWSER"),
    capabilityId: text("capability_id"),
    executionId: text("execution_id"),
    currentObjective: text("current_objective"),
    currentSubtask: text("current_subtask"),
    modelCategory: text("model_category").$type<ModelRoutingCategory>(),
    activeModelId: text("active_model_id"),
    steps: jsonb("steps")
      .$type<Array<Record<string, unknown>>>()
      .notNull()
      .default([]),
    currentStepIndex: integer("current_step_index").notNull().default(0),
    retryCount: integer("retry_count").notNull().default(0),
    recoveryCount: integer("recovery_count").notNull().default(0),
    maxRetries: integer("max_retries").notNull().default(3),
    maxRuntimeMs: integer("max_runtime_ms").notNull().default(1_800_000),
    tokenBudget: integer("token_budget").notNull().default(120_000),
    tokensUsed: integer("tokens_used").notNull().default(0),
    inputTokensUsed: integer("input_tokens_used").notNull().default(0),
    outputTokensUsed: integer("output_tokens_used").notNull().default(0),
    estimatedCostMicroUsd: integer("estimated_cost_micro_usd").notNull().default(0),
    resourceUsage: jsonb("resource_usage")
      .$type<MobileAutonomyResourceUsage>()
      .notNull()
      .default(DEFAULT_AUTONOMY_RESOURCE_USAGE),
    resourceBudgets: jsonb("resource_budgets")
      .$type<MobileAutonomyResourceBudgets>()
      .notNull()
      .default(DEFAULT_AUTONOMY_RESOURCE_BUDGETS),
    browserSessionId: text("browser_session_id"),
    activeTabId: text("active_tab_id"),
    deadlineAt: timestamp("deadline_at", { withTimezone: true }).notNull(),
    workerId: text("worker_id"),
    leaseToken: text("lease_token"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    lastHeartbeatAt: timestamp("last_heartbeat_at", { withTimezone: true }),
    handoffRequest: jsonb("handoff_request").$type<Record<string, unknown> | null>(),
    pendingApproval: jsonb("pending_approval").$type<Record<string, unknown> | null>(),
    verificationReport: jsonb("verification_report").$type<Record<string, unknown> | null>(),
    resultSummary: text("result_summary"),
    error: text("error"),
    sourceSurface: text("source_surface").notNull().default("api"),
    selectedEnvironment: text("selected_environment"),
    environmentCapabilities: jsonb("environment_capabilities")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    checkpointId: text("checkpoint_id"),
    approvalState: text("approval_state").notNull().default("none"),
    approvalParameterHash: text("approval_parameter_hash"),
    evidenceReferences: jsonb("evidence_references")
      .$type<Array<Record<string, unknown>>>()
      .notNull()
      .default([]),
    errorCode: text("error_code"),
    recoveryState: jsonb("recovery_state")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    metadata: jsonb("metadata")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    pausedAt: timestamp("paused_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table) => ({
    userStatusUpdatedIdx: index("mobile_autonomy_tasks_user_status_idx").on(
      table.userId,
      table.status,
      table.updatedAt,
    ),
    workerLeaseIdx: index("mobile_autonomy_tasks_status_lease_idx").on(
      table.status,
      table.leaseExpiresAt,
    ),
    userIdempotencyUnique: uniqueIndex(
      "mobile_autonomy_tasks_user_idempotency_unique",
    ).on(table.userId, table.idempotencyKey),
  }),
);

export const mobileAutonomyCheckpointsTable = pgTable(
  "mobile_autonomy_checkpoints",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => mobileAutonomyTasksTable.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    sequence: integer("sequence").notNull(),
    label: text("label").notNull(),
    stateSnapshot: jsonb("state_snapshot")
      .$type<Record<string, unknown>>()
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    taskSequenceIdx: uniqueIndex("mobile_autonomy_checkpoints_task_seq_idx").on(
      table.taskId,
      table.sequence,
    ),
  }),
);

export const mobileAutonomyEventsTable = pgTable(
  "mobile_autonomy_events",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => mobileAutonomyTasksTable.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    sequence: integer("sequence").notNull(),
    type: text("type").notNull(),
    channel: text("channel"),
    message: text("message").notNull(),
    payload: jsonb("payload")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    taskSequenceIdx: uniqueIndex("mobile_autonomy_events_task_seq_idx").on(
      table.taskId,
      table.sequence,
    ),
  }),
);

export const mobileAutonomyArtifactsTable = pgTable(
  "mobile_autonomy_artifacts",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => mobileAutonomyTasksTable.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    browserSessionId: text("browser_session_id"),
    kind: text("kind").notNull(),
    mimeType: text("mime_type").notNull(),
    byteLength: integer("byte_length").notNull(),
    width: integer("width"),
    height: integer("height"),
    sha256: text("sha256").notNull(),
    storageBackend: text("storage_backend").notNull().default("inline"),
    storageKey: text("storage_key"),
    storageRedacted: boolean("storage_redacted").notNull().default(true),
    ocrText: text("ocr_text"),
    structuredContext: jsonb("structured_context")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    redactionSummary: jsonb("redaction_summary")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    confidence: real("confidence").notNull().default(0),
    uncertaintyNotes: text("uncertainty_notes"),
    analysisStatus: text("analysis_status").notNull().default("NOT_VERIFIED"),
    rawDataBase64: text("raw_data_base64"),
    retentionPolicy: text("retention_policy").notNull().default("ttl_24h"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    taskCreatedIdx: index("mobile_autonomy_artifacts_task_idx").on(
      table.taskId,
      table.createdAt,
    ),
    userExpiresIdx: index("mobile_autonomy_artifacts_user_expires_idx").on(
      table.userId,
      table.expiresAt,
    ),
  }),
);

export const mobileAutonomyJournalStepsTable = pgTable(
  "mobile_autonomy_journal_steps",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => mobileAutonomyTasksTable.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    executionId: text("execution_id").notNull(),
    stepIndex: integer("step_index").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    stepKind: text("step_kind").notNull(),
    actionName: text("action_name").notNull(),
    intentSummary: text("intent_summary").notNull(),
    payloadHash: text("payload_hash").notNull(),
    isIdempotent: boolean("is_idempotent").notNull().default(true),
    status: text("status").notNull().default("pending"),
    attemptCount: integer("attempt_count").notNull().default(0),
    modelCategory: text("model_category"),
    modelUsed: text("model_used"),
    verificationStatus: text("verification_status"),
    resultSnapshot: jsonb("result_snapshot").$type<Record<string, unknown> | null>(),
    error: text("error"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    taskIdemUnique: uniqueIndex("mobile_autonomy_journal_task_idem_unique").on(
      table.taskId,
      table.idempotencyKey,
    ),
    taskStepIdx: index("mobile_autonomy_journal_task_step_idx").on(
      table.taskId,
      table.stepIndex,
    ),
  }),
);

export const mobileAutonomyModelDecisionsTable = pgTable(
  "mobile_autonomy_model_decisions",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => mobileAutonomyTasksTable.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    executionId: text("execution_id"),
    stepIndex: integer("step_index"),
    taskType: text("task_type").notNull(),
    requestedCategory: text("requested_category").notNull(),
    selectedCategory: text("selected_category").notNull(),
    selectedModelId: text("selected_model_id").notNull(),
    provider: text("provider").notNull(),
    capabilityCheckPassed: boolean("capability_check_passed").notNull().default(true),
    capabilityCheckReason: text("capability_check_reason"),
    escalatedFromModel: text("escalated_from_model"),
    fallbackFromModel: text("fallback_from_model"),
    reason: text("reason").notNull(),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    cachedTokens: integer("cached_tokens").notNull().default(0),
    totalTokens: integer("total_tokens").notNull().default(0),
    estimatedCostMicroUsd: integer("estimated_cost_micro_usd").notNull().default(0),
    latencyMs: integer("latency_ms").notNull().default(0),
    status: text("status").notNull().default("selected"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    taskCreatedIdx: index("mobile_autonomy_model_decisions_task_idx").on(
      table.taskId,
      table.createdAt,
    ),
  }),
);

export const mobileAutonomyIntegrationsTable = pgTable(
  "mobile_autonomy_integrations",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    accountLabel: text("account_label").notNull(),
    accountType: text("account_type").notNull(),
    eligible: boolean("eligible").notNull().default(false),
    eligibilityReason: text("eligibility_reason"),
    scopes: jsonb("scopes").$type<string[]>().notNull().default([]),
    encryptedSecret: text("encrypted_secret"),
    nonce: text("nonce"),
    authTag: text("auth_tag"),
    status: text("status").notNull().default("disconnected"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    lastVerifiedAt: timestamp("last_verified_at", { withTimezone: true }),
    metadata: jsonb("metadata")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    userProviderUnique: uniqueIndex(
      "mobile_autonomy_integrations_user_provider_unique",
    ).on(table.userId, table.provider),
  }),
);

export const mobileAutonomyWebSessionsTable = pgTable(
  "mobile_autonomy_web_sessions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    deviceLabel: text("device_label").notNull(),
    userAgentSummary: text("user_agent_summary").notNull(),
    platform: text("platform").notNull(),
    pwaInstalled: boolean("pwa_installed").notNull().default(false),
    displayMode: text("display_mode").notNull().default("browser"),
    capabilities: jsonb("capabilities")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    pushSubscriptionEncrypted: text("push_subscription_encrypted"),
    pushNonce: text("push_nonce"),
    pushAuthTag: text("push_auth_tag"),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (table) => ({
    userSeenIdx: index("mobile_autonomy_web_sessions_user_seen_idx").on(
      table.userId,
      table.lastSeenAt,
    ),
  }),
);

export const ACTION_RISK_TIERS = ["low", "medium", "high"] as const;
export type ActionRiskTier = (typeof ACTION_RISK_TIERS)[number];

export const ACTION_APPROVAL_STATUSES = [
  "pending",
  "approved",
  "rejected",
  "invalidated",
  "expired",
] as const;
export type ActionApprovalStatus = (typeof ACTION_APPROVAL_STATUSES)[number];

export const erenWorkflowsTable = pgTable(
  "eren_workflows",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    projectId: text("project_id").notNull().default("default"),
    taskId: text("task_id").references(() => mobileAutonomyTasksTable.id, {
      onDelete: "cascade",
    }),
    objective: text("objective").notNull(),
    status: text("status")
      .$type<MobileAutonomyTaskStatus>()
      .notNull()
      .default("CREATED"),
    executionPlan: jsonb("execution_plan")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    currentStepId: text("current_step_id"),
    completedSteps: jsonb("completed_steps").$type<string[]>().notNull().default([]),
    pendingSteps: jsonb("pending_steps").$type<string[]>().notNull().default([]),
    failedSteps: jsonb("failed_steps").$type<string[]>().notNull().default([]),
    verificationResults: jsonb("verification_results")
      .$type<Array<Record<string, unknown>>>()
      .notNull()
      .default([]),
    approvalRequirements: jsonb("approval_requirements")
      .$type<Array<Record<string, unknown>>>()
      .notNull()
      .default([]),
    executionBudget: jsonb("execution_budget")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    deadlineAt: timestamp("deadline_at", { withTimezone: true }).notNull(),
    recoveryState: jsonb("recovery_state")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    evidenceReport: jsonb("evidence_report").$type<Record<string, unknown> | null>(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    taskUnique: uniqueIndex("eren_workflows_task_unique").on(table.taskId),
    userStatusIdx: index("eren_workflows_user_status_idx").on(
      table.userId,
      table.status,
      table.updatedAt,
    ),
  }),
);

export const erenWorkflowStepsTable = pgTable(
  "eren_workflow_steps",
  {
    id: text("id").primaryKey(),
    workflowId: text("workflow_id")
      .notNull()
      .references(() => erenWorkflowsTable.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    stepKey: text("step_key").notNull(),
    title: text("title").notNull(),
    stepKind: text("step_kind").notNull(),
    dependsOn: jsonb("depends_on").$type<string[]>().notNull().default([]),
    status: text("status").notNull().default("pending"),
    riskTier: text("risk_tier").$type<ActionRiskTier>().notNull().default("low"),
    channel: text("channel")
      .$type<ExecutionChannel>()
      .notNull()
      .default("CLOUD_BROWSER"),
    capabilityId: text("capability_id"),
    actionName: text("action_name").notNull(),
    actionParams: jsonb("action_params")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    paramsHash: text("params_hash").notNull(),
    successCriteria: jsonb("success_criteria")
      .$type<Array<Record<string, unknown>>>()
      .notNull()
      .default([]),
    retryCount: integer("retry_count").notNull().default(0),
    maxRetries: integer("max_retries").notNull().default(2),
    idempotencyKey: text("idempotency_key").notNull(),
    modelCategory: text("model_category").$type<ModelRoutingCategory | null>(),
    modelUsed: text("model_used"),
    verificationStatus: text("verification_status"),
    verificationEvidence: jsonb("verification_evidence").$type<Record<string, unknown> | null>(),
    error: text("error"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    workflowStepKeyUnique: uniqueIndex("eren_workflow_steps_wf_key_unique").on(
      table.workflowId,
      table.stepKey,
    ),
    workflowStatusIdx: index("eren_workflow_steps_wf_status_idx").on(
      table.workflowId,
      table.status,
    ),
  }),
);

export const erenActionApprovalsTable = pgTable(
  "eren_action_approvals",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    workflowId: text("workflow_id").references(() => erenWorkflowsTable.id, {
      onDelete: "cascade",
    }),
    stepId: text("step_id"),
    taskId: text("task_id").references(() => mobileAutonomyTasksTable.id, {
      onDelete: "cascade",
    }),
    actionName: text("action_name").notNull(),
    capabilityId: text("capability_id"),
    riskTier: text("risk_tier").$type<ActionRiskTier>().notNull().default("high"),
    canonicalParams: jsonb("canonical_params")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    paramsHash: text("params_hash").notNull(),
    status: text("status")
      .$type<ActionApprovalStatus>()
      .notNull()
      .default("pending"),
    summary: text("summary").notNull(),
    decisionNote: text("decision_note"),
    auditTrail: jsonb("audit_trail")
      .$type<Array<Record<string, unknown>>>()
      .notNull()
      .default([]),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    userStatusIdx: index("eren_action_approvals_user_status_idx").on(
      table.userId,
      table.status,
      table.createdAt,
    ),
    workflowStatusIdx: index("eren_action_approvals_wf_status_idx").on(
      table.workflowId,
      table.status,
    ),
  }),
);
