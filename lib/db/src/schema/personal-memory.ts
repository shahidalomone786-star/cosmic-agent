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

export const MEMORY_CATEGORIES = [
  "user_profile",
  "project",
  "episodic",
  "procedural",
] as const;

export type ErenMemoryCategory = (typeof MEMORY_CATEGORIES)[number];

export const PROJECT_MEMORY_KINDS = [
  "architecture",
  "tech_stack",
  "decision",
  "constraint",
  "completed_feature",
  "known_bug",
  "outstanding_work",
  "convention",
  "rejected_approach",
  "successful_pattern",
  "correction",
] as const;

export type ErenProjectMemoryKind = (typeof PROJECT_MEMORY_KINDS)[number];

export const MEMORY_SOURCE_PRECEDENCE = [
  "explicit_user",
  "user_edit",
  "verified_workflow",
  "inferred_conversation",
] as const;

export type ErenMemorySourcePrecedence = (typeof MEMORY_SOURCE_PRECEDENCE)[number];

export const MEMORY_STATUSES = [
  "active",
  "superseded",
  "archived",
] as const;

export type ErenMemoryStatus = (typeof MEMORY_STATUSES)[number];

export const erenMemoryPreferencesTable = pgTable("eren_memory_preferences", {
  userId: text("user_id")
    .primaryKey()
    .references(() => usersTable.id, { onDelete: "cascade" }),
  autoMemoryEnabled: boolean("auto_memory_enabled").notNull().default(true),
  captureProfileMemory: boolean("capture_profile_memory").notNull().default(true),
  captureProjectMemory: boolean("capture_project_memory").notNull().default(true),
  captureEpisodicMemory: boolean("capture_episodic_memory").notNull().default(true),
  captureProceduralMemory: boolean("capture_procedural_memory").notNull().default(true),
  captureProjectSnapshots: boolean("capture_project_snapshots").notNull().default(true),
  allowEmbeddings: boolean("allow_embeddings").notNull().default(false),
  defaultRetentionDays: integer("default_retention_days"),
  preferredResponseStyle: jsonb("preferred_response_style")
    .$type<Record<string, unknown>>()
    .notNull()
    .default({}),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const erenUserMemoriesTable = pgTable(
  "eren_user_memories",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    category: text("category").$type<ErenMemoryCategory>().notNull().default("user_profile"),
    memoryKind: text("memory_kind").notNull().default("preference"),
    title: text("title").notNull(),
    searchText: text("search_text").notNull().default(""),
    contentEncrypted: text("content_encrypted"),
    contentPlain: text("content_plain"),
    encryptionIv: text("encryption_iv"),
    encryptionTag: text("encryption_tag"),
    keyVersion: integer("key_version").notNull().default(1),
    isSensitive: boolean("is_sensitive").notNull().default(true),
    normalizedHash: text("normalized_hash").notNull(),
    keywords: jsonb("keywords").$type<string[]>().notNull().default([]),
    importance: integer("importance").notNull().default(60),
    confidence: real("confidence").notNull().default(0.8),
    sourcePrecedence: text("source_precedence")
      .$type<ErenMemorySourcePrecedence>()
      .notNull()
      .default("inferred_conversation"),
    status: text("status").$type<ErenMemoryStatus>().notNull().default("active"),
    supersededById: text("superseded_by_id"),
    contradictionGroup: text("contradiction_group"),
    correctionCount: integer("correction_count").notNull().default(0),
    usageCount: integer("usage_count").notNull().default(0),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    userStatusCategoryIdx: index("eren_user_memories_user_status_cat_idx").on(
      table.userId,
      table.status,
      table.category,
    ),
    userHashIdx: index("eren_user_memories_user_hash_idx").on(
      table.userId,
      table.normalizedHash,
    ),
    expiresIdx: index("eren_user_memories_expires_idx").on(table.expiresAt),
  }),
);

export const erenProjectMemoriesTable = pgTable(
  "eren_project_memories",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    projectId: text("project_id").notNull().default("default"),
    category: text("category").$type<ErenMemoryCategory>().notNull().default("project"),
    memoryKind: text("memory_kind")
      .$type<ErenProjectMemoryKind>()
      .notNull()
      .default("decision"),
    title: text("title").notNull(),
    searchText: text("search_text").notNull().default(""),
    contentEncrypted: text("content_encrypted"),
    contentPlain: text("content_plain"),
    encryptionIv: text("encryption_iv"),
    encryptionTag: text("encryption_tag"),
    keyVersion: integer("key_version").notNull().default(1),
    isSensitive: boolean("is_sensitive").notNull().default(true),
    normalizedHash: text("normalized_hash").notNull(),
    keywords: jsonb("keywords").$type<string[]>().notNull().default([]),
    importance: integer("importance").notNull().default(65),
    confidence: real("confidence").notNull().default(0.8),
    sourcePrecedence: text("source_precedence")
      .$type<ErenMemorySourcePrecedence>()
      .notNull()
      .default("inferred_conversation"),
    status: text("status").$type<ErenMemoryStatus>().notNull().default("active"),
    supersededById: text("superseded_by_id"),
    contradictionGroup: text("contradiction_group"),
    correctionCount: integer("correction_count").notNull().default(0),
    usageCount: integer("usage_count").notNull().default(0),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    userProjectStatusIdx: index("eren_project_memories_user_proj_status_idx").on(
      table.userId,
      table.projectId,
      table.status,
    ),
    userProjectHashIdx: index("eren_project_memories_user_proj_hash_idx").on(
      table.userId,
      table.projectId,
      table.normalizedHash,
    ),
    expiresIdx: index("eren_project_memories_expires_idx").on(table.expiresAt),
  }),
);

export const erenMemorySourcesTable = pgTable(
  "eren_memory_sources",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    memoryTable: text("memory_table").$type<"user" | "project">().notNull(),
    memoryId: text("memory_id").notNull(),
    projectId: text("project_id"),
    sourceType: text("source_type")
      .$type<
        | "explicit_command"
        | "conversation"
        | "workflow"
        | "task"
        | "ui_edit"
        | "tool_call"
        | "adaptive_signal"
      >()
      .notNull(),
    sessionId: text("session_id"),
    workflowId: text("workflow_id"),
    taskId: text("task_id"),
    excerpt: text("excerpt").notNull(),
    trustLevel: text("trust_level")
      .$type<"user" | "verified_system" | "inferred">()
      .notNull()
      .default("inferred"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    memoryIdx: index("eren_memory_sources_memory_idx").on(
      table.userId,
      table.memoryTable,
      table.memoryId,
    ),
  }),
);

export const erenMemoryVersionsTable = pgTable(
  "eren_memory_versions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    memoryTable: text("memory_table").$type<"user" | "project">().notNull(),
    memoryId: text("memory_id").notNull(),
    versionNumber: integer("version_number").notNull().default(1),
    changeType: text("change_type")
      .$type<
        | "created"
        | "updated"
        | "contradiction_resolved"
        | "corrected"
        | "expired"
        | "deleted"
      >()
      .notNull(),
    previousSummary: text("previous_summary"),
    newSummary: text("new_summary"),
    reason: text("reason").notNull(),
    actor: text("actor").notNull().default("eren"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    memoryVersionIdx: index("eren_memory_versions_memory_idx").on(
      table.userId,
      table.memoryTable,
      table.memoryId,
      table.versionNumber,
    ),
  }),
);

export const erenProjectSnapshotsTable = pgTable(
  "eren_project_snapshots",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    projectId: text("project_id").notNull(),
    version: integer("version").notNull().default(1),
    projectName: text("project_name").notNull(),
    architectureSummary: text("architecture_summary").notNull().default(""),
    techStack: jsonb("tech_stack").$type<string[]>().notNull().default([]),
    currentPhase: text("current_phase").notNull().default("active_development"),
    completedFeatures: jsonb("completed_features").$type<string[]>().notNull().default([]),
    pendingFeatures: jsonb("pending_features").$type<string[]>().notNull().default([]),
    importantFiles: jsonb("important_files").$type<string[]>().notNull().default([]),
    knownLimitations: jsonb("known_limitations").$type<string[]>().notNull().default([]),
    recentDecisions: jsonb("recent_decisions").$type<string[]>().notNull().default([]),
    outstandingBugs: jsonb("outstanding_bugs").$type<string[]>().notNull().default([]),
    lastVerification: jsonb("last_verification")
      .$type<{
        status: "REAL" | "FIXTURE" | "NOT_VERIFIED";
        summary: string;
        verifiedAt: string;
      } | null>()
      .default(null),
    sourceTimestamp: timestamp("source_timestamp", { withTimezone: true })
      .notNull()
      .defaultNow(),
    sourceWorkflowId: text("source_workflow_id"),
    sourceSessionId: text("source_session_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    userProjectVersionUnique: uniqueIndex("eren_project_snapshots_user_proj_ver_unique").on(
      table.userId,
      table.projectId,
      table.version,
    ),
    userProjectIdx: index("eren_project_snapshots_user_proj_idx").on(
      table.userId,
      table.projectId,
      table.sourceTimestamp,
    ),
  }),
);

export const erenMemoryEmbeddingsTable = pgTable(
  "eren_memory_embeddings",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    memoryTable: text("memory_table").$type<"user" | "project">().notNull(),
    memoryId: text("memory_id").notNull(),
    projectId: text("project_id"),
    modelId: text("model_id").notNull(),
    dimensions: integer("dimensions").notNull(),
    embedding: jsonb("embedding").$type<number[]>().notNull(),
    contentHash: text("content_hash").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    memoryUnique: uniqueIndex("eren_memory_embeddings_mem_unique").on(
      table.memoryTable,
      table.memoryId,
    ),
    userProjectIdx: index("eren_memory_embeddings_user_proj_idx").on(
      table.userId,
      table.projectId,
    ),
  }),
);
