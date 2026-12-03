-- Eren DeepWork: Persistent Background Runs, Steps, Checkpoints, Events, Artifacts, Continuations & Worker Leases

CREATE TABLE IF NOT EXISTS eren_background_runs (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id text NOT NULL DEFAULT 'default',
  conversation_id text NOT NULL,
  parent_task_id text NOT NULL,
  objective text NOT NULL,
  directive text NOT NULL,
  execution_type text NOT NULL DEFAULT 'research',
  execution_mode text NOT NULL DEFAULT 'read_only',
  status text NOT NULL DEFAULT 'queued',
  current_stage text NOT NULL DEFAULT 'queued',
  priority text NOT NULL DEFAULT 'normal',
  model_snapshot_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  capability_grant_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  budget_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  usage_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  approval_state_json jsonb,
  report_version integer NOT NULL DEFAULT 0,
  report_json jsonb,
  error_summary text,
  worker_id text,
  lease_owner text,
  lease_expires_at timestamptz,
  heartbeat_at timestamptz,
  attempt_count integer NOT NULL DEFAULT 0,
  max_retries integer NOT NULL DEFAULT 3,
  last_checkpoint_seq integer NOT NULL DEFAULT 0,
  next_retry_at timestamptz,
  started_at timestamptz,
  completed_at timestamptz,
  cancelled_at timestamptz,
  deadline_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS eren_background_runs_user_status_idx
  ON eren_background_runs (user_id, status, updated_at);

CREATE INDEX IF NOT EXISTS eren_background_runs_conversation_idx
  ON eren_background_runs (user_id, conversation_id, created_at);

CREATE INDEX IF NOT EXISTS eren_background_runs_status_lease_idx
  ON eren_background_runs (status, lease_expires_at);

CREATE TABLE IF NOT EXISTS eren_background_steps (
  id text PRIMARY KEY,
  run_id text NOT NULL REFERENCES eren_background_runs(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  step_key text NOT NULL,
  sequence integer NOT NULL,
  title text NOT NULL,
  step_kind text NOT NULL,
  tool_name text,
  idempotency_key text NOT NULL,
  status text NOT NULL DEFAULT 'running',
  attempt_count integer NOT NULL DEFAULT 1,
  input_summary jsonb NOT NULL DEFAULT '{}'::jsonb,
  output_summary jsonb,
  error text,
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS eren_background_steps_run_key_unique
  ON eren_background_steps (run_id, step_key);

CREATE INDEX IF NOT EXISTS eren_background_steps_run_seq_idx
  ON eren_background_steps (run_id, sequence);

CREATE TABLE IF NOT EXISTS eren_background_checkpoints (
  id text PRIMARY KEY,
  run_id text NOT NULL REFERENCES eren_background_runs(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sequence integer NOT NULL,
  stage text NOT NULL,
  state_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  summary text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS eren_background_checkpoints_run_seq_unique
  ON eren_background_checkpoints (run_id, sequence);

CREATE TABLE IF NOT EXISTS eren_background_events (
  id text PRIMARY KEY,
  run_id text NOT NULL REFERENCES eren_background_runs(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sequence integer NOT NULL,
  type text NOT NULL,
  stage text,
  message text NOT NULL,
  payload_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS eren_background_events_run_seq_unique
  ON eren_background_events (run_id, sequence);

CREATE TABLE IF NOT EXISTS eren_background_artifacts (
  id text PRIMARY KEY,
  run_id text NOT NULL REFERENCES eren_background_runs(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind text NOT NULL,
  title text NOT NULL,
  path text,
  mime_type text NOT NULL DEFAULT 'application/json',
  content_text text,
  metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  sha256 text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS eren_background_artifacts_run_created_idx
  ON eren_background_artifacts (run_id, created_at);

CREATE TABLE IF NOT EXISTS eren_background_continuations (
  id text PRIMARY KEY,
  run_id text NOT NULL REFERENCES eren_background_runs(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id text NOT NULL,
  conversation_id text NOT NULL,
  parent_task_id text NOT NULL,
  report_version integer NOT NULL,
  idempotency_key text NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  resumed_session_id text,
  claim_owner text,
  claimed_at timestamptz,
  next_attempt_at timestamptz,
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  payload_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  dispatched_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS eren_background_continuations_idem_unique
  ON eren_background_continuations (idempotency_key);

CREATE INDEX IF NOT EXISTS eren_background_continuations_status_idx
  ON eren_background_continuations (status, next_attempt_at, created_at);

CREATE TABLE IF NOT EXISTS eren_worker_leases (
  worker_id text PRIMARY KEY,
  worker_kind text NOT NULL DEFAULT 'deepwork',
  status text NOT NULL DEFAULT 'active',
  active_run_count integer NOT NULL DEFAULT 0,
  max_concurrency integer NOT NULL DEFAULT 3,
  heartbeat_at timestamptz NOT NULL DEFAULT now(),
  metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  started_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS eren_worker_leases_status_heartbeat_idx
  ON eren_worker_leases (status, heartbeat_at);
