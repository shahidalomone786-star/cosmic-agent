-- Migration: Cosmic Visual Foundry normalized catalog, attachments, plans, and provenance

CREATE TABLE IF NOT EXISTS "visual_asset_providers" (
  "id" text PRIMARY KEY NOT NULL,
  "name" text NOT NULL,
  "kind" text NOT NULL,
  "enabled" boolean NOT NULL DEFAULT true,
  "status" text NOT NULL DEFAULT 'healthy',
  "base_url" text,
  "supported_types" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "policy_notes" text NOT NULL DEFAULT '',
  "last_checked_at" timestamp with time zone NOT NULL DEFAULT now(),
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS "visual_asset_metadata" (
  "asset_id" text PRIMARY KEY NOT NULL,
  "provider_id" text NOT NULL,
  "provider_asset_id" text NOT NULL,
  "title" text NOT NULL,
  "description" text NOT NULL DEFAULT '',
  "asset_type" text NOT NULL,
  "category" text NOT NULL,
  "tags" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "preview_url" text,
  "source_url" text NOT NULL,
  "download_reference" text,
  "format" text NOT NULL,
  "dimensions" jsonb,
  "framework_compatibility" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "dependencies" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "version" text,
  "creator" text NOT NULL DEFAULT 'Unknown creator',
  "license_id" text NOT NULL DEFAULT 'unknown',
  "license_url" text,
  "attribution_required" boolean,
  "commercial_use" boolean,
  "modification_allowed" boolean,
  "redistribution_allowed" boolean,
  "license_verified_at" timestamp with time zone,
  "integrity_hash" text,
  "metadata_updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  "preview_svg" text,
  "owner_id" text,
  "project_id" text,
  "is_private_upload" boolean NOT NULL DEFAULT false,
  "payload_json" jsonb,
  "created_at" timestamp with time zone NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "visual_asset_metadata_provider_idx" ON "visual_asset_metadata" ("provider_id", "provider_asset_id");
CREATE INDEX IF NOT EXISTS "visual_asset_metadata_owner_project_idx" ON "visual_asset_metadata" ("owner_id", "project_id");

CREATE TABLE IF NOT EXISTS "visual_license_records" (
  "id" text PRIMARY KEY NOT NULL,
  "asset_id" text NOT NULL,
  "license_id" text NOT NULL,
  "license_name" text,
  "license_url" text,
  "attribution_required" boolean,
  "commercial_use" boolean,
  "modification_allowed" boolean,
  "redistribution_allowed" boolean,
  "attribution_text" text,
  "verification_source" text NOT NULL DEFAULT 'provider_api',
  "verified_at" timestamp with time zone,
  "notes" text,
  "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "visual_license_records_asset_unique" ON "visual_license_records" ("asset_id");

CREATE TABLE IF NOT EXISTS "visual_project_attachments" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL,
  "project_id" text NOT NULL,
  "session_id" text,
  "asset_id" text NOT NULL,
  "scope" text NOT NULL DEFAULT 'project',
  "intended_role" text NOT NULL DEFAULT 'Visual asset',
  "intended_usage" text NOT NULL DEFAULT '',
  "asset_snapshot" jsonb NOT NULL,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "visual_project_attachments_proj_user_idx" ON "visual_project_attachments" ("user_id", "project_id");

CREATE TABLE IF NOT EXISTS "visual_user_favorites" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL,
  "asset_id" text NOT NULL,
  "asset_snapshot" jsonb NOT NULL,
  "created_at" timestamp with time zone NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "visual_user_favorites_user_asset_unique" ON "visual_user_favorites" ("user_id", "asset_id");

CREATE TABLE IF NOT EXISTS "visual_collections" (
  "id" text PRIMARY KEY NOT NULL,
  "owner_id" text,
  "kind" text NOT NULL DEFAULT 'user',
  "name" text NOT NULL,
  "description" text NOT NULL DEFAULT '',
  "tags" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "visual_collections_owner_kind_idx" ON "visual_collections" ("owner_id", "kind");

CREATE TABLE IF NOT EXISTS "visual_collection_items" (
  "id" text PRIMARY KEY NOT NULL,
  "collection_id" text NOT NULL REFERENCES "visual_collections" ("id") ON DELETE CASCADE,
  "asset_id" text NOT NULL,
  "asset_snapshot" jsonb NOT NULL,
  "added_by_user_id" text,
  "created_at" timestamp with time zone NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "visual_collection_items_col_asset_unique" ON "visual_collection_items" ("collection_id", "asset_id");

CREATE TABLE IF NOT EXISTS "visual_project_design_briefs" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL,
  "project_id" text NOT NULL,
  "visual_style" text NOT NULL DEFAULT '',
  "brand_personality" text NOT NULL DEFAULT '',
  "color_palette" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "typography_direction" text NOT NULL DEFAULT '',
  "icon_style" text NOT NULL DEFAULT '',
  "motion_preference" text NOT NULL DEFAULT 'subtle',
  "layout_density" text NOT NULL DEFAULT 'balanced',
  "notes" text NOT NULL DEFAULT '',
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "visual_design_briefs_user_project_unique" ON "visual_project_design_briefs" ("user_id", "project_id");

CREATE TABLE IF NOT EXISTS "visual_install_plans" (
  "plan_id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL,
  "project_id" text NOT NULL,
  "session_id" text,
  "asset_ids" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "plan_snapshot" jsonb NOT NULL,
  "can_apply" boolean NOT NULL DEFAULT false,
  "status" text NOT NULL DEFAULT 'planned',
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "applied_at" timestamp with time zone
);
CREATE INDEX IF NOT EXISTS "visual_install_plans_user_project_idx" ON "visual_install_plans" ("user_id", "project_id");

CREATE TABLE IF NOT EXISTS "visual_asset_provenance" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL,
  "project_id" text NOT NULL,
  "session_id" text,
  "plan_id" text,
  "asset_id" text NOT NULL,
  "provider_id" text NOT NULL,
  "title" text NOT NULL,
  "asset_type" text NOT NULL,
  "creator" text NOT NULL DEFAULT 'Unknown creator',
  "license_id" text NOT NULL,
  "license_url" text,
  "attribution_required" boolean,
  "source_url" text NOT NULL,
  "integrity_hash" text,
  "installed_paths" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "intended_usage" text,
  "installed_at" timestamp with time zone NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "visual_asset_provenance_user_project_idx" ON "visual_asset_provenance" ("user_id", "project_id");
