-- EREN 8B: Additive migration for encrypted user API key vault

CREATE TABLE IF NOT EXISTS user_api_keys (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('gemini', 'groq')),
  label TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  iv TEXT NOT NULL,
  key_version INTEGER NOT NULL DEFAULT 1 CHECK (key_version >= 1),
  fingerprint TEXT NOT NULL,
  last4 TEXT NOT NULL CHECK (char_length(last4) <= 8),
  status TEXT NOT NULL DEFAULT 'unchecked' CHECK (status IN ('unchecked', 'healthy', 'invalid', 'disabled')),
  status_reason TEXT,
  cooldowns JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_validated_at TIMESTAMPTZ,
  last_used_at TIMESTAMPTZ,
  position INTEGER NOT NULL DEFAULT 0 CHECK (position >= 0)
);

CREATE UNIQUE INDEX IF NOT EXISTS user_api_keys_owner_provider_fingerprint_unique
  ON user_api_keys (owner_id, provider, fingerprint);

CREATE INDEX IF NOT EXISTS user_api_keys_owner_position_idx
  ON user_api_keys (owner_id, provider, position, created_at);

CREATE OR REPLACE FUNCTION enforce_user_api_keys_max_100()
RETURNS TRIGGER AS $$
DECLARE
  existing_count INTEGER;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext(NEW.owner_id));
  SELECT COUNT(*) INTO existing_count
  FROM user_api_keys
  WHERE owner_id = NEW.owner_id;
  IF existing_count >= 100 THEN
    RAISE EXCEPTION 'Maximum of 100 API keys per user exceeded'
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_enforce_user_api_keys_max_100 ON user_api_keys;
CREATE TRIGGER trg_enforce_user_api_keys_max_100
  BEFORE INSERT ON user_api_keys
  FOR EACH ROW
  EXECUTE FUNCTION enforce_user_api_keys_max_100();

CREATE TABLE IF NOT EXISTS user_key_settings (
  owner_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  strategy TEXT NOT NULL DEFAULT 'round_robin' CHECK (strategy IN ('round_robin', 'priority_failover', 'least_used')),
  fallback_policy TEXT NOT NULL DEFAULT 'platform_when_empty' CHECK (fallback_policy IN ('strict_user_only', 'platform_when_empty')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS user_key_events (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key_id TEXT REFERENCES user_api_keys(id) ON DELETE SET NULL,
  provider TEXT NOT NULL CHECK (provider IN ('gemini', 'groq')),
  event_type TEXT NOT NULL CHECK (event_type IN ('key.added', 'key.removed', 'key.disabled', 'key.validated', 'key.failed')),
  fingerprint TEXT NOT NULL,
  detail TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS user_key_events_owner_created_idx
  ON user_key_events (owner_id, created_at DESC);

CREATE OR REPLACE FUNCTION trim_user_key_events_200()
RETURNS TRIGGER AS $$
BEGIN
  DELETE FROM user_key_events
  WHERE id IN (
    SELECT id FROM user_key_events
    WHERE owner_id = NEW.owner_id
    ORDER BY created_at DESC, id DESC
    OFFSET 200
  );
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_trim_user_key_events_200 ON user_key_events;
CREATE TRIGGER trg_trim_user_key_events_200
  AFTER INSERT ON user_key_events
  FOR EACH ROW
  EXECUTE FUNCTION trim_user_key_events_200();

CREATE TABLE IF NOT EXISTS user_key_daily_usage (
  key_id TEXT NOT NULL REFERENCES user_api_keys(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0 CHECK (requests >= 0),
  tokens INTEGER NOT NULL DEFAULT 0 CHECK (tokens >= 0),
  errors INTEGER NOT NULL DEFAULT 0 CHECK (errors >= 0),
  PRIMARY KEY (key_id, day)
);

CREATE INDEX IF NOT EXISTS user_key_daily_usage_owner_day_idx
  ON user_key_daily_usage (owner_id, day DESC);
