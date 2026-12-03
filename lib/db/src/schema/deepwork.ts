import { sql } from "drizzle-orm";
import {
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { usersTable } from "./auth";

export const DEEPWORK_RUN_STATUSES = [
  "queued",
  "running",
  "waiting_for_approval",
  "paused",
  "completing",
  "completed",
  "partial",
  "failed",
  "cancelled",
] as const;

export type DeepWorkRunStatus = (typeof DEEPWORK_RUN_STATUSES)[number];

export const DEEPWORK_EXECUTION_TYPES = [
  "research",
  "analysis",
  "codebase_audit",
  "implementation",
  "verification",
  "monitoring",
  "general",
] as const;

export type DeepWorkExecutionType = (typeof DEEPWORK_EXECUTION_TYPES)[number];

export const DEEPWORK_EXECUTION_MODES = ["read_only", "write_enabled"] as const;
export type DeepWorkExecutionMode = (typeof DEEPWORK_EXECUTION_MODES)[number];

export const DEEPWORK_CONTINUATION_STATUSES = [
  "pending",
  "claimed",
  "dispatched",
  "failed",
  "skipped",
] as const;

export type DeepWorkContinuationStatus = (typeof DEEPWORK_CONTINUATION_STATUSES)[number];

export const erenBackgroundRunsTable = pgTable(
  "eren_background_runs",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id").notNull().default("default"),
    conversationId: text("conversation_id").notNull(),
    parentTaskId: text("parent_task_id").notNull(),
    objective: text("objective").notNull(),
    directive: text("directive").notNull(),
    executionType: text("execution_type")
      .$type<DeepWorkExecutionType>()
      .notNull()
      .default("research"),
    executionMode: text("execution_mode")
      .$type<DeepWorkExecutionMode>()
      .notNull()
      .default("read_only"),
    status: text("status")
      .$type<DeepWorkRunStatus>()
      .notNull()
      .default("queued"),
    currentStage: text("current_stage").notNull().default("queued"),
    priority: text("priority").notNull().default("normal"),
    modelSnapshotJson: jsonb("model_snapshot_json")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    capabilityGrantJson: jsonb("capability_grant_json")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    budgetJson: jsonb("budget_json")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    usageJson: jsonb("usage_json")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    approvalStateJson: jsonb("approval_state_json").$type<Record<string, unknown> | null>(),
    reportVersion: integer("report_version").notNull().default(0),
    reportJson: jsonb("report_json").$type<Record<string, unknown> | null>(),
    errorSummary: text("error_summary"),
    workerId: text("worker_id"),
    leaseOwner: text("lease_owner"),
    leaseGeneration: integer("lease_generation").notNull().default(0),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    heartbeatAt: timestamp("heartbeat_at", { withTimezone: true }),
    attemptCount: integer("attempt_count").notNull().default(0),
    maxRetries: integer("max_retries").notNull().default(3),
    lastCheckpointSeq: integer("last_checkpoint_seq").notNull().default(0),
    idempotencyKey: text("idempotency_key"),
    nextRetryAt: timestamp("next_retry_at", { withTimezone: true }),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    deadlineAt: timestamp("deadline_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    userIdemUnique: uniqueIndex("eren_background_runs_user_idem_unique")
      .on(table.userId, table.idempotencyKey)
      .where(sql`idempotency_key IS NOT NULL`),
    userStatusIdx: index("eren_background_runs_user_status_idx").on(
      table.userId,
      table.status,
      table.updatedAt,
    ),
    conversationIdx: index("eren_background_runs_conversation_idx").on(
      table.userId,
      table.conversationId,
      table.createdAt,
    ),
    statusLeaseIdx: index("eren_background_runs_status_lease_idx").on(
      table.status,
      table.leaseExpiresAt,
    ),
  }),
);

export const erenBackgroundStepsTable = pgTable(
  "eren_background_steps",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => erenBackgroundRunsTable.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    stepKey: text("step_key").notNull(),
    sequence: integer("sequence").notNull(),
    title: text("title").notNull(),
    stepKind: text("step_kind").notNull(),
    toolName: text("tool_name"),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull().default("running"),
    attemptCount: integer("attempt_count").notNull().default(1),
    inputSummary: jsonb("input_summary")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    outputSummary: jsonb("output_summary").$type<Record<string, unknown> | null>(),
    error: text("error"),
    startedAt: timestamp("started_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    runStepKeyUnique: uniqueIndex("eren_background_steps_run_key_unique").on(
      table.runId,
      table.stepKey,
    ),
    runSeqIdx: index("eren_background_steps_run_seq_idx").on(
      table.runId,
      table.sequence,
    ),
  }),
);

export const erenBackgroundCheckpointsTable = pgTable(
  "eren_background_checkpoints",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => erenBackgroundRunsTable.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    sequence: integer("sequence").notNull(),
    stage: text("stage").notNull(),
    stateJson: jsonb("state_json")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    summary: text("summary").notNull(),
    payloadSha256: text("payload_sha256"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    runSeqUnique: uniqueIndex("eren_background_checkpoints_run_seq_unique").on(
      table.runId,
      table.sequence,
    ),
  }),
);

export const erenBackgroundEventsTable = pgTable(
  "eren_background_events",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => erenBackgroundRunsTable.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    sequence: integer("sequence").notNull(),
    type: text("type").notNull(),
    stage: text("stage"),
    message: text("message").notNull(),
    payloadJson: jsonb("payload_json")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    runSeqUnique: uniqueIndex("eren_background_events_run_seq_unique").on(
      table.runId,
      table.sequence,
    ),
  }),
);

export const erenBackgroundArtifactsTable = pgTable(
  "eren_background_artifacts",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => erenBackgroundRunsTable.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    title: text("title").notNull(),
    path: text("path"),
    mimeType: text("mime_type").notNull().default("application/json"),
    contentText: text("content_text"),
    metadataJson: jsonb("metadata_json")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    sha256: text("sha256").notNull(),
    idempotencyKey: text("idempotency_key"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    runIdemUnique: uniqueIndex("eren_background_artifacts_run_idem_unique")
      .on(table.runId, table.idempotencyKey)
      .where(sql`idempotency_key IS NOT NULL`),
    runCreatedIdx: index("eren_background_artifacts_run_created_idx").on(
      table.runId,
      table.createdAt,
    ),
  }),
);

export const erenBackgroundContinuationsTable = pgTable(
  "eren_background_continuations",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => erenBackgroundRunsTable.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id").notNull(),
    conversationId: text("conversation_id").notNull(),
    parentTaskId: text("parent_task_id").notNull(),
    reportVersion: integer("report_version").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status")
      .$type<DeepWorkContinuationStatus>()
      .notNull()
      .default("pending"),
    resumedSessionId: text("resumed_session_id"),
    claimOwner: text("claim_owner"),
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    payloadJson: jsonb("payload_json")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    dispatchedAt: timestamp("dispatched_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    idempotencyUnique: uniqueIndex("eren_background_continuations_idem_unique").on(
      table.idempotencyKey,
    ),
    statusIdx: index("eren_background_continuations_status_idx").on(
      table.status,
      table.nextAttemptAt,
      table.createdAt,
    ),
  }),
);

export const erenWorkerLeasesTable = pgTable(
  "eren_worker_leases",
  {
    workerId: text("worker_id").primaryKey(),
    workerKind: text("worker_kind").notNull().default("deepwork"),
    status: text("status").notNull().default("active"),
    activeRunCount: integer("active_run_count").notNull().default(0),
    maxConcurrency: integer("max_concurrency").notNull().default(3),
    heartbeatAt: timestamp("heartbeat_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    metadataJson: jsonb("metadata_json")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    startedAt: timestamp("started_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    statusHeartbeatIdx: index("eren_worker_leases_status_heartbeat_idx").on(
      table.status,
      table.heartbeatAt,
    ),
  }),
);
