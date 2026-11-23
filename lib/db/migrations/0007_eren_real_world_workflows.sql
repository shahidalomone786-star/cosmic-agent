-- Phase 4: Eren Autonomous Real-World Workflow Execution Engine
-- Backward-compatible additive migration for eren_workflows, eren_workflow_steps, and eren_action_approvals

CREATE TABLE IF NOT EXISTS "eren_workflows" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "project_id" text NOT NULL DEFAULT 'default',
  "task_id" text REFERENCES "mobile_autonomy_tasks"("id") ON DELETE CASCADE,
  "objective" text NOT NULL,
  "status" text NOT NULL DEFAULT 'CREATED',
  "execution_plan" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "current_step_id" text,
  "completed_steps" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "pending_steps" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "failed_steps" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "verification_results" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "approval_requirements" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "execution_budget" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "deadline_at" timestamptz NOT NULL,
  "recovery_state" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "evidence_report" jsonb,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "eren_workflows_task_unique"
  ON "eren_workflows" ("task_id");

CREATE INDEX IF NOT EXISTS "eren_workflows_user_status_idx"
  ON "eren_workflows" ("user_id", "status", "updated_at");

CREATE TABLE IF NOT EXISTS "eren_workflow_steps" (
  "id" text PRIMARY KEY NOT NULL,
  "workflow_id" text NOT NULL REFERENCES "eren_workflows"("id") ON DELETE CASCADE,
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "step_key" text NOT NULL,
  "title" text NOT NULL,
  "step_kind" text NOT NULL,
  "depends_on" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "status" text NOT NULL DEFAULT 'pending',
  "risk_tier" text NOT NULL DEFAULT 'low',
  "channel" text NOT NULL DEFAULT 'CLOUD_BROWSER',
  "capability_id" text,
  "action_name" text NOT NULL,
  "action_params" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "params_hash" text NOT NULL,
  "success_criteria" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "retry_count" integer NOT NULL DEFAULT 0,
  "max_retries" integer NOT NULL DEFAULT 2,
  "idempotency_key" text NOT NULL,
  "model_category" text,
  "model_used" text,
  "verification_status" text,
  "verification_evidence" jsonb,
  "error" text,
  "started_at" timestamptz,
  "completed_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "eren_workflow_steps_wf_key_unique"
  ON "eren_workflow_steps" ("workflow_id", "step_key");

CREATE INDEX IF NOT EXISTS "eren_workflow_steps_wf_status_idx"
  ON "eren_workflow_steps" ("workflow_id", "status");

CREATE TABLE IF NOT EXISTS "eren_action_approvals" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "workflow_id" text REFERENCES "eren_workflows"("id") ON DELETE CASCADE,
  "step_id" text,
  "task_id" text REFERENCES "mobile_autonomy_tasks"("id") ON DELETE CASCADE,
  "action_name" text NOT NULL,
  "capability_id" text,
  "risk_tier" text NOT NULL DEFAULT 'high',
  "canonical_params" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "params_hash" text NOT NULL,
  "status" text NOT NULL DEFAULT 'pending',
  "summary" text NOT NULL,
  "decision_note" text,
  "audit_trail" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "expires_at" timestamptz NOT NULL,
  "decided_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "eren_action_approvals_user_status_idx"
  ON "eren_action_approvals" ("user_id", "status", "created_at");

CREATE INDEX IF NOT EXISTS "eren_action_approvals_wf_status_idx"
  ON "eren_action_approvals" ("workflow_id", "status");
