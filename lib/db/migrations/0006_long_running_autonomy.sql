ALTER TABLE mobile_autonomy_tasks
  ADD COLUMN IF NOT EXISTS execution_id text,
  ADD COLUMN IF NOT EXISTS current_objective text,
  ADD COLUMN IF NOT EXISTS current_subtask text,
  ADD COLUMN IF NOT EXISTS model_category text,
  ADD COLUMN IF NOT EXISTS active_model_id text,
  ADD COLUMN IF NOT EXISTS recovery_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS max_runtime_ms integer NOT NULL DEFAULT 1800000,
  ADD COLUMN IF NOT EXISTS estimated_cost_micro_usd integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS resource_usage jsonb NOT NULL DEFAULT '{"tokensUsed":0,"inputTokensUsed":0,"outputTokensUsed":0,"cachedTokensUsed":0,"modelCalls":0,"visionRequests":0,"screenshotCount":0,"screenshotBytes":0,"browserActions":0,"toolDurationMs":0,"retries":0,"titanCalls":0,"estimatedCostMicroUsd":0}'::jsonb,
  ADD COLUMN IF NOT EXISTS resource_budgets jsonb NOT NULL DEFAULT '{"maxTokens":120000,"maxModelCalls":120,"maxVisionRequests":24,"maxScreenshots":40,"maxScreenshotBytes":26214400,"maxBrowserActions":80,"maxToolDurationMs":1200000,"maxRetries":5,"maxRuntimeMs":1800000}'::jsonb,
  ADD COLUMN IF NOT EXISTS browser_session_id text,
  ADD COLUMN IF NOT EXISTS active_tab_id text,
  ADD COLUMN IF NOT EXISTS lease_token text,
  ADD COLUMN IF NOT EXISTS last_heartbeat_at timestamptz;

CREATE INDEX IF NOT EXISTS mobile_autonomy_tasks_status_lease_idx
  ON mobile_autonomy_tasks (status, lease_expires_at);

ALTER TABLE mobile_autonomy_artifacts
  ADD COLUMN IF NOT EXISTS browser_session_id text,
  ADD COLUMN IF NOT EXISTS storage_backend text NOT NULL DEFAULT 'inline',
  ADD COLUMN IF NOT EXISTS storage_key text;

CREATE TABLE IF NOT EXISTS mobile_autonomy_journal_steps (
  id text PRIMARY KEY,
  task_id text NOT NULL REFERENCES mobile_autonomy_tasks(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  execution_id text NOT NULL,
  step_index integer NOT NULL,
  idempotency_key text NOT NULL,
  step_kind text NOT NULL,
  action_name text NOT NULL,
  intent_summary text NOT NULL,
  payload_hash text NOT NULL,
  is_idempotent boolean NOT NULL DEFAULT true,
  status text NOT NULL DEFAULT 'pending',
  attempt_count integer NOT NULL DEFAULT 0,
  model_category text,
  model_used text,
  verification_status text,
  result_snapshot jsonb,
  error text,
  started_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS mobile_autonomy_journal_task_idem_unique
  ON mobile_autonomy_journal_steps (task_id, idempotency_key);

CREATE INDEX IF NOT EXISTS mobile_autonomy_journal_task_step_idx
  ON mobile_autonomy_journal_steps (task_id, step_index);

CREATE TABLE IF NOT EXISTS mobile_autonomy_model_decisions (
  id text PRIMARY KEY,
  task_id text NOT NULL REFERENCES mobile_autonomy_tasks(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  execution_id text,
  step_index integer,
  task_type text NOT NULL,
  requested_category text NOT NULL,
  selected_category text NOT NULL,
  selected_model_id text NOT NULL,
  provider text NOT NULL,
  capability_check_passed boolean NOT NULL DEFAULT true,
  capability_check_reason text,
  escalated_from_model text,
  fallback_from_model text,
  reason text NOT NULL,
  input_tokens integer NOT NULL DEFAULT 0,
  output_tokens integer NOT NULL DEFAULT 0,
  cached_tokens integer NOT NULL DEFAULT 0,
  total_tokens integer NOT NULL DEFAULT 0,
  estimated_cost_micro_usd integer NOT NULL DEFAULT 0,
  latency_ms integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'selected',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS mobile_autonomy_model_decisions_task_idx
  ON mobile_autonomy_model_decisions (task_id, created_at);
