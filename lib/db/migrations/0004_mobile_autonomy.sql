-- Migration: Web-Native Mobile Autonomy Foundation tables

CREATE TABLE IF NOT EXISTS "mobile_autonomy_tasks" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "project_id" text NOT NULL DEFAULT 'default',
  "eren_session_id" text,
  "idempotency_key" text,
  "title" text NOT NULL,
  "goal" text NOT NULL,
  "status" text NOT NULL DEFAULT 'CREATED',
  "execution_channel" text NOT NULL DEFAULT 'CLOUD_BROWSER',
  "capability_id" text,
  "steps" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "current_step_index" integer NOT NULL DEFAULT 0,
  "retry_count" integer NOT NULL DEFAULT 0,
  "max_retries" integer NOT NULL DEFAULT 2,
  "token_budget" integer NOT NULL DEFAULT 120000,
  "tokens_used" integer NOT NULL DEFAULT 0,
  "input_tokens_used" integer NOT NULL DEFAULT 0,
  "output_tokens_used" integer NOT NULL DEFAULT 0,
  "deadline_at" timestamptz NOT NULL,
  "worker_id" text,
  "lease_expires_at" timestamptz,
  "handoff_request" jsonb,
  "pending_approval" jsonb,
  "verification_report" jsonb,
  "result_summary" text,
  "error" text,
  "metadata" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  "started_at" timestamptz,
  "paused_at" timestamptz,
  "completed_at" timestamptz
);

CREATE INDEX IF NOT EXISTS "mobile_autonomy_tasks_user_status_idx"
  ON "mobile_autonomy_tasks" ("user_id", "status", "updated_at");

CREATE UNIQUE INDEX IF NOT EXISTS "mobile_autonomy_tasks_user_idempotency_unique"
  ON "mobile_autonomy_tasks" ("user_id", "idempotency_key");

CREATE TABLE IF NOT EXISTS "mobile_autonomy_checkpoints" (
  "id" text PRIMARY KEY NOT NULL,
  "task_id" text NOT NULL REFERENCES "mobile_autonomy_tasks"("id") ON DELETE CASCADE,
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "sequence" integer NOT NULL,
  "label" text NOT NULL,
  "state_snapshot" jsonb NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "mobile_autonomy_checkpoints_task_seq_idx"
  ON "mobile_autonomy_checkpoints" ("task_id", "sequence");

CREATE TABLE IF NOT EXISTS "mobile_autonomy_events" (
  "id" text PRIMARY KEY NOT NULL,
  "task_id" text NOT NULL REFERENCES "mobile_autonomy_tasks"("id") ON DELETE CASCADE,
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "sequence" integer NOT NULL,
  "type" text NOT NULL,
  "channel" text,
  "message" text NOT NULL,
  "payload" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "created_at" timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "mobile_autonomy_events_task_seq_idx"
  ON "mobile_autonomy_events" ("task_id", "sequence");

CREATE TABLE IF NOT EXISTS "mobile_autonomy_artifacts" (
  "id" text PRIMARY KEY NOT NULL,
  "task_id" text NOT NULL REFERENCES "mobile_autonomy_tasks"("id") ON DELETE CASCADE,
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "kind" text NOT NULL,
  "mime_type" text NOT NULL,
  "byte_length" integer NOT NULL,
  "width" integer,
  "height" integer,
  "sha256" text NOT NULL,
  "storage_redacted" boolean NOT NULL DEFAULT true,
  "ocr_text" text,
  "structured_context" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "redaction_summary" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "confidence" real NOT NULL DEFAULT 0,
  "uncertainty_notes" text,
  "analysis_status" text NOT NULL DEFAULT 'NOT_VERIFIED',
  "raw_data_base64" text,
  "retention_policy" text NOT NULL DEFAULT 'ttl_24h',
  "expires_at" timestamptz NOT NULL,
  "deleted_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "mobile_autonomy_artifacts_task_idx"
  ON "mobile_autonomy_artifacts" ("task_id", "created_at");

CREATE INDEX IF NOT EXISTS "mobile_autonomy_artifacts_user_expires_idx"
  ON "mobile_autonomy_artifacts" ("user_id", "expires_at");

CREATE TABLE IF NOT EXISTS "mobile_autonomy_integrations" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "provider" text NOT NULL,
  "account_label" text NOT NULL,
  "account_type" text NOT NULL,
  "eligible" boolean NOT NULL DEFAULT false,
  "eligibility_reason" text,
  "scopes" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "encrypted_secret" text,
  "nonce" text,
  "auth_tag" text,
  "status" text NOT NULL DEFAULT 'disconnected',
  "expires_at" timestamptz,
  "last_verified_at" timestamptz,
  "metadata" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "mobile_autonomy_integrations_user_provider_unique"
  ON "mobile_autonomy_integrations" ("user_id", "provider");

CREATE TABLE IF NOT EXISTS "mobile_autonomy_web_sessions" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "device_label" text NOT NULL,
  "user_agent_summary" text NOT NULL,
  "platform" text NOT NULL,
  "pwa_installed" boolean NOT NULL DEFAULT false,
  "display_mode" text NOT NULL DEFAULT 'browser',
  "capabilities" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "push_subscription_encrypted" text,
  "push_nonce" text,
  "push_auth_tag" text,
  "last_seen_at" timestamptz NOT NULL DEFAULT now(),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "revoked_at" timestamptz
);

CREATE INDEX IF NOT EXISTS "mobile_autonomy_web_sessions_user_seen_idx"
  ON "mobile_autonomy_web_sessions" ("user_id", "last_seen_at");
