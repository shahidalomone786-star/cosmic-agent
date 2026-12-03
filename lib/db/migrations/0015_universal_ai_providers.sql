-- EREN 12A: Additive, non-destructive migration for Universal AI Provider Infrastructure
-- Supports Gemini, Groq, NVIDIA NIM, OpenAI, Anthropic Claude, compatible endpoints,
-- key revocation, discovered model capabilities, and provider health circuit states.

-- 1. Safely widen provider CHECK constraints on user_api_keys without dropping table/data
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'user_api_keys'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%provider%'
  LOOP
    EXECUTE format('ALTER TABLE user_api_keys DROP CONSTRAINT IF EXISTS %I', r.conname);
  END LOOP;

  FOR r IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'user_api_keys'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%status%'
  LOOP
    EXECUTE format('ALTER TABLE user_api_keys DROP CONSTRAINT IF EXISTS %I', r.conname);
  END LOOP;
END $$;

ALTER TABLE user_api_keys
  ADD COLUMN IF NOT EXISTS base_url TEXT,
  ADD COLUMN IF NOT EXISTS compatibility_mode TEXT NOT NULL DEFAULT 'native',
  ADD COLUMN IF NOT EXISTS available_models JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ;

ALTER TABLE user_api_keys
  ADD CONSTRAINT user_api_keys_provider_check
    CHECK (provider IN ('gemini', 'groq', 'nvidia', 'openai', 'anthropic')),
  ADD CONSTRAINT user_api_keys_status_check
    CHECK (status IN ('unchecked', 'healthy', 'invalid', 'disabled', 'revoked')),
  ADD CONSTRAINT user_api_keys_compatibility_mode_check
    CHECK (compatibility_mode IN ('native', 'openai_compatible', 'anthropic_compatible'));

-- 2. Safely widen provider & event_type CHECK constraints on user_key_events
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'user_key_events'::regclass
      AND contype = 'c'
      AND (
        pg_get_constraintdef(oid) ILIKE '%provider%'
        OR pg_get_constraintdef(oid) ILIKE '%event_type%'
      )
  LOOP
    EXECUTE format('ALTER TABLE user_key_events DROP CONSTRAINT IF EXISTS %I', r.conname);
  END LOOP;
END $$;

ALTER TABLE user_key_events
  ADD CONSTRAINT user_key_events_provider_check
    CHECK (provider IN ('gemini', 'groq', 'nvidia', 'openai', 'anthropic')),
  ADD CONSTRAINT user_key_events_event_type_check
    CHECK (
      event_type IN (
        'key.added',
        'key.removed',
        'key.disabled',
        'key.revoked',
        'key.edited',
        'key.validated',
        'key.failed'
      )
    );

-- 3. Persistent provider circuit-breaker and health state table
CREATE TABLE IF NOT EXISTS provider_health_states (
  id TEXT PRIMARY KEY,
  owner_scope TEXT NOT NULL,
  owner_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('gemini', 'groq', 'nvidia', 'openai', 'anthropic')),
  circuit_state TEXT NOT NULL DEFAULT 'closed' CHECK (circuit_state IN ('closed', 'open', 'half_open')),
  failure_count INTEGER NOT NULL DEFAULT 0 CHECK (failure_count >= 0),
  consecutive_rate_limits INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_rate_limits >= 0),
  last_error_code TEXT,
  last_error_message TEXT,
  last_checked_at TIMESTAMPTZ,
  last_success_at TIMESTAMPTZ,
  open_until TIMESTAMPTZ,
  available_models JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS provider_health_states_owner_scope_provider_unique
  ON provider_health_states (owner_scope, provider);

CREATE INDEX IF NOT EXISTS provider_health_states_owner_idx
  ON provider_health_states (owner_id);

-- ROLLBACK (non-destructive where possible; only run if reverting 0015 safely):
-- DROP TABLE IF EXISTS provider_health_states;
-- ALTER TABLE user_api_keys DROP CONSTRAINT IF EXISTS user_api_keys_compatibility_mode_check;
-- ALTER TABLE user_api_keys DROP COLUMN IF EXISTS revoked_at, DROP COLUMN IF EXISTS available_models, DROP COLUMN IF EXISTS compatibility_mode, DROP COLUMN IF EXISTS base_url;
