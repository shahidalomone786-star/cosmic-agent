CREATE TABLE IF NOT EXISTS "user_model_preferences" (
  "user_id" text PRIMARY KEY NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "selected_model_id" text NOT NULL,
  "allow_model_fallback" integer NOT NULL DEFAULT 1,
  "preferred_provider_filter" text NOT NULL DEFAULT 'all',
  "preferred_capabilities" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
