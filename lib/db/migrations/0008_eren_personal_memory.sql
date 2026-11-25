-- Phase 5: Eren Persistent Personal Memory, Context Intelligence & Adaptive Autonomy
-- Backward-compatible additive migration

CREATE TABLE IF NOT EXISTS "eren_memory_preferences" (
  "user_id" text PRIMARY KEY NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "auto_memory_enabled" boolean NOT NULL DEFAULT true,
  "capture_profile_memory" boolean NOT NULL DEFAULT true,
  "capture_project_memory" boolean NOT NULL DEFAULT true,
  "capture_episodic_memory" boolean NOT NULL DEFAULT true,
  "capture_procedural_memory" boolean NOT NULL DEFAULT true,
  "capture_project_snapshots" boolean NOT NULL DEFAULT true,
  "allow_embeddings" boolean NOT NULL DEFAULT false,
  "default_retention_days" integer,
  "preferred_response_style" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "updated_at" timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS "eren_user_memories" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "category" text NOT NULL DEFAULT 'user_profile',
  "memory_kind" text NOT NULL DEFAULT 'preference',
  "title" text NOT NULL,
  "search_text" text NOT NULL DEFAULT '',
  "content_encrypted" text,
  "content_plain" text,
  "encryption_iv" text,
  "encryption_tag" text,
  "key_version" integer NOT NULL DEFAULT 1,
  "is_sensitive" boolean NOT NULL DEFAULT true,
  "normalized_hash" text NOT NULL,
  "keywords" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "importance" integer NOT NULL DEFAULT 60,
  "confidence" real NOT NULL DEFAULT 0.8,
  "source_precedence" text NOT NULL DEFAULT 'inferred_conversation',
  "status" text NOT NULL DEFAULT 'active',
  "superseded_by_id" text,
  "contradiction_group" text,
  "correction_count" integer NOT NULL DEFAULT 0,
  "usage_count" integer NOT NULL DEFAULT 0,
  "last_used_at" timestamptz,
  "expires_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "eren_user_memories_user_status_cat_idx"
  ON "eren_user_memories" ("user_id", "status", "category");

CREATE INDEX IF NOT EXISTS "eren_user_memories_user_hash_idx"
  ON "eren_user_memories" ("user_id", "normalized_hash");

CREATE INDEX IF NOT EXISTS "eren_user_memories_expires_idx"
  ON "eren_user_memories" ("expires_at");

CREATE INDEX IF NOT EXISTS "eren_user_memories_fts_idx"
  ON "eren_user_memories"
  USING gin (to_tsvector('english', coalesce("title", '') || ' ' || coalesce("search_text", '')));

CREATE TABLE IF NOT EXISTS "eren_project_memories" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "project_id" text NOT NULL DEFAULT 'default',
  "category" text NOT NULL DEFAULT 'project',
  "memory_kind" text NOT NULL DEFAULT 'decision',
  "title" text NOT NULL,
  "search_text" text NOT NULL DEFAULT '',
  "content_encrypted" text,
  "content_plain" text,
  "encryption_iv" text,
  "encryption_tag" text,
  "key_version" integer NOT NULL DEFAULT 1,
  "is_sensitive" boolean NOT NULL DEFAULT true,
  "normalized_hash" text NOT NULL,
  "keywords" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "importance" integer NOT NULL DEFAULT 65,
  "confidence" real NOT NULL DEFAULT 0.8,
  "source_precedence" text NOT NULL DEFAULT 'inferred_conversation',
  "status" text NOT NULL DEFAULT 'active',
  "superseded_by_id" text,
  "contradiction_group" text,
  "correction_count" integer NOT NULL DEFAULT 0,
  "usage_count" integer NOT NULL DEFAULT 0,
  "last_used_at" timestamptz,
  "expires_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "eren_project_memories_user_proj_status_idx"
  ON "eren_project_memories" ("user_id", "project_id", "status");

CREATE INDEX IF NOT EXISTS "eren_project_memories_user_proj_hash_idx"
  ON "eren_project_memories" ("user_id", "project_id", "normalized_hash");

CREATE INDEX IF NOT EXISTS "eren_project_memories_expires_idx"
  ON "eren_project_memories" ("expires_at");

CREATE INDEX IF NOT EXISTS "eren_project_memories_fts_idx"
  ON "eren_project_memories"
  USING gin (to_tsvector('english', coalesce("title", '') || ' ' || coalesce("search_text", '')));

CREATE TABLE IF NOT EXISTS "eren_memory_sources" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "memory_table" text NOT NULL,
  "memory_id" text NOT NULL,
  "project_id" text,
  "source_type" text NOT NULL,
  "session_id" text,
  "workflow_id" text,
  "task_id" text,
  "excerpt" text NOT NULL,
  "trust_level" text NOT NULL DEFAULT 'inferred',
  "created_at" timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "eren_memory_sources_memory_idx"
  ON "eren_memory_sources" ("user_id", "memory_table", "memory_id");

CREATE TABLE IF NOT EXISTS "eren_memory_versions" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "memory_table" text NOT NULL,
  "memory_id" text NOT NULL,
  "version_number" integer NOT NULL DEFAULT 1,
  "change_type" text NOT NULL,
  "previous_summary" text,
  "new_summary" text,
  "reason" text NOT NULL,
  "actor" text NOT NULL DEFAULT 'eren',
  "created_at" timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "eren_memory_versions_memory_idx"
  ON "eren_memory_versions" ("user_id", "memory_table", "memory_id", "version_number");

CREATE TABLE IF NOT EXISTS "eren_project_snapshots" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "project_id" text NOT NULL,
  "version" integer NOT NULL DEFAULT 1,
  "project_name" text NOT NULL,
  "architecture_summary" text NOT NULL DEFAULT '',
  "tech_stack" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "current_phase" text NOT NULL DEFAULT 'active_development',
  "completed_features" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "pending_features" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "important_files" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "known_limitations" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "recent_decisions" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "outstanding_bugs" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "last_verification" jsonb,
  "source_timestamp" timestamptz NOT NULL DEFAULT now(),
  "source_workflow_id" text,
  "source_session_id" text,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "eren_project_snapshots_user_proj_ver_unique"
  ON "eren_project_snapshots" ("user_id", "project_id", "version");

CREATE INDEX IF NOT EXISTS "eren_project_snapshots_user_proj_idx"
  ON "eren_project_snapshots" ("user_id", "project_id", "source_timestamp");

CREATE TABLE IF NOT EXISTS "eren_memory_embeddings" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "memory_table" text NOT NULL,
  "memory_id" text NOT NULL,
  "project_id" text,
  "model_id" text NOT NULL,
  "dimensions" integer NOT NULL,
  "embedding" jsonb NOT NULL,
  "content_hash" text NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "eren_memory_embeddings_mem_unique"
  ON "eren_memory_embeddings" ("memory_table", "memory_id");

CREATE INDEX IF NOT EXISTS "eren_memory_embeddings_user_proj_idx"
  ON "eren_memory_embeddings" ("user_id", "project_id");
