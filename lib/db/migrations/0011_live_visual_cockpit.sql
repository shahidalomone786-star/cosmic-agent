-- Phase 6D: Live Visual Cockpit Timeline Events & Privacy Controls

ALTER TABLE cloud_browser_sessions
  ADD COLUMN IF NOT EXISTS live_observation_enabled boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS screenshot_retention_ms integer NOT NULL DEFAULT 86400000;

CREATE TABLE IF NOT EXISTS cloud_browser_timeline_events (
  id text PRIMARY KEY,
  browser_session_id text NOT NULL REFERENCES cloud_browser_sessions(id) ON DELETE CASCADE,
  task_id text,
  tab_id text,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sequence integer NOT NULL DEFAULT 0,
  event_type text NOT NULL,
  target text NOT NULL DEFAULT '',
  result text NOT NULL DEFAULT '',
  verification_status text NOT NULL DEFAULT 'NOT_VERIFIED',
  screenshot_id text,
  duration_ms integer,
  overlay jsonb NOT NULL DEFAULT '{}'::jsonb,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS cloud_browser_timeline_session_seq_idx
  ON cloud_browser_timeline_events (browser_session_id, sequence ASC);

CREATE INDEX IF NOT EXISTS cloud_browser_timeline_user_session_idx
  ON cloud_browser_timeline_events (user_id, browser_session_id, created_at DESC);
