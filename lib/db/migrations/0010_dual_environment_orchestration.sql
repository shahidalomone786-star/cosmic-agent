-- Phase 6C: Dual-Environment Orchestration & Shared Task Contract columns

ALTER TABLE mobile_autonomy_tasks
  ADD COLUMN IF NOT EXISTS source_surface text NOT NULL DEFAULT 'api',
  ADD COLUMN IF NOT EXISTS selected_environment text,
  ADD COLUMN IF NOT EXISTS environment_capabilities jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS checkpoint_id text,
  ADD COLUMN IF NOT EXISTS approval_state text NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS approval_parameter_hash text,
  ADD COLUMN IF NOT EXISTS evidence_references jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS error_code text,
  ADD COLUMN IF NOT EXISTS recovery_state jsonb NOT NULL DEFAULT '{}'::jsonb;

UPDATE mobile_autonomy_tasks
SET selected_environment = execution_channel
WHERE selected_environment IS NULL;

CREATE INDEX IF NOT EXISTS mobile_autonomy_tasks_user_surface_updated_idx
  ON mobile_autonomy_tasks (user_id, source_surface, updated_at DESC);
