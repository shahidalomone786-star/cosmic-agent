-- Migration: Cloud Browser Intelligence & Persistent Session tables

CREATE TABLE IF NOT EXISTS "cloud_browser_sessions" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "project_id" text NOT NULL DEFAULT 'default',
  "autonomy_task_id" text,
  "eren_session_id" text,
  "status" text NOT NULL DEFAULT 'active',
  "active_tab_id" text,
  "viewport_width" integer NOT NULL DEFAULT 1280,
  "viewport_height" integer NOT NULL DEFAULT 800,
  "encrypted_storage_state" text,
  "storage_state_iv" text,
  "storage_state_tag" text,
  "storage_state_key_version" integer NOT NULL DEFAULT 1,
  "last_url" text,
  "last_title" text,
  "last_screenshot_id" text,
  "recovery_count" integer NOT NULL DEFAULT 0,
  "expires_at" timestamptz NOT NULL,
  "last_activity_at" timestamptz NOT NULL DEFAULT now(),
  "closed_at" timestamptz,
  "metadata" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "cloud_browser_sessions_user_status_idx"
  ON "cloud_browser_sessions" ("user_id", "status", "last_activity_at");

CREATE INDEX IF NOT EXISTS "cloud_browser_sessions_user_project_idx"
  ON "cloud_browser_sessions" ("user_id", "project_id");

CREATE INDEX IF NOT EXISTS "cloud_browser_sessions_task_idx"
  ON "cloud_browser_sessions" ("autonomy_task_id");

CREATE TABLE IF NOT EXISTS "cloud_browser_tabs" (
  "id" text PRIMARY KEY NOT NULL,
  "browser_session_id" text NOT NULL REFERENCES "cloud_browser_sessions"("id") ON DELETE CASCADE,
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "tab_index" integer NOT NULL DEFAULT 0,
  "title" text NOT NULL DEFAULT 'New Tab',
  "url" text NOT NULL DEFAULT 'about:blank',
  "active" boolean NOT NULL DEFAULT false,
  "history" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "last_visited_at" timestamptz NOT NULL DEFAULT now(),
  "closed_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "cloud_browser_tabs_session_tab_idx"
  ON "cloud_browser_tabs" ("browser_session_id", "tab_index");

CREATE INDEX IF NOT EXISTS "cloud_browser_tabs_user_session_idx"
  ON "cloud_browser_tabs" ("user_id", "browser_session_id");

CREATE TABLE IF NOT EXISTS "cloud_browser_observations" (
  "id" text PRIMARY KEY NOT NULL,
  "browser_session_id" text NOT NULL REFERENCES "cloud_browser_sessions"("id") ON DELETE CASCADE,
  "tab_id" text NOT NULL,
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "url" text NOT NULL,
  "title" text NOT NULL DEFAULT '',
  "screenshot_id" text,
  "viewport_width" integer NOT NULL,
  "viewport_height" integer NOT NULL,
  "page_description" text NOT NULL DEFAULT '',
  "dom_summary" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "detected_elements" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "network_summary" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "console_errors" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "content_hash" text NOT NULL,
  "model_used" text,
  "confidence" real NOT NULL DEFAULT 0,
  "uncertainty" text,
  "created_at" timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "cloud_browser_obs_session_created_idx"
  ON "cloud_browser_observations" ("browser_session_id", "created_at");
