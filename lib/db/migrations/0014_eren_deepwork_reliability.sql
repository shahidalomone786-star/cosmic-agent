-- Eren DeepWork Phase 11 Reliability Hardening (non-destructive additive migration)

ALTER TABLE eren_background_runs
  ADD COLUMN IF NOT EXISTS lease_generation integer NOT NULL DEFAULT 0;

ALTER TABLE eren_background_runs
  ADD COLUMN IF NOT EXISTS idempotency_key text;

CREATE UNIQUE INDEX IF NOT EXISTS eren_background_runs_user_idem_unique
  ON eren_background_runs (user_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

ALTER TABLE eren_background_checkpoints
  ADD COLUMN IF NOT EXISTS payload_sha256 text;

ALTER TABLE eren_background_artifacts
  ADD COLUMN IF NOT EXISTS idempotency_key text;

CREATE UNIQUE INDEX IF NOT EXISTS eren_background_artifacts_run_idem_unique
  ON eren_background_artifacts (run_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
