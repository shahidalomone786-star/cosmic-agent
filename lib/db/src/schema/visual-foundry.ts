import {
  boolean,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

export const visualAssetProvidersTable = pgTable("visual_asset_providers", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  kind: text("kind").notNull(), // 'external_api' | 'registry' | 'curated' | 'user_upload'
  enabled: boolean("enabled").notNull().default(true),
  status: text("status").notNull().default("healthy"),
  baseUrl: text("base_url"),
  supportedTypes: jsonb("supported_types").$type<string[]>().notNull().default([]),
  policyNotes: text("policy_notes").notNull().default(""),
  lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }).notNull().defaultNow(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const visualAssetMetadataTable = pgTable(
  "visual_asset_metadata",
  {
    assetId: text("asset_id").primaryKey(),
    providerId: text("provider_id").notNull(),
    providerAssetId: text("provider_asset_id").notNull(),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    assetType: text("asset_type").notNull(),
    category: text("category").notNull(),
    tags: jsonb("tags").$type<string[]>().notNull().default([]),
    previewUrl: text("preview_url"),
    sourceUrl: text("source_url").notNull(),
    downloadReference: text("download_reference"),
    format: text("format").notNull(),
    dimensions: jsonb("dimensions").$type<{ width?: number; height?: number } | null>(),
    frameworkCompatibility: jsonb("framework_compatibility").$type<string[]>().notNull().default([]),
    dependencies: jsonb("dependencies").$type<string[]>().notNull().default([]),
    version: text("version"),
    creator: text("creator").notNull().default("Unknown creator"),
    licenseId: text("license_id").notNull().default("unknown"),
    licenseUrl: text("license_url"),
    attributionRequired: boolean("attribution_required"),
    commercialUse: boolean("commercial_use"),
    modificationAllowed: boolean("modification_allowed"),
    redistributionAllowed: boolean("redistribution_allowed"),
    licenseVerifiedAt: timestamp("license_verified_at", { withTimezone: true }),
    integrityHash: text("integrity_hash"),
    metadataUpdatedAt: timestamp("metadata_updated_at", { withTimezone: true }).notNull().defaultNow(),
    previewSvg: text("preview_svg"),
    ownerId: text("owner_id"),
    projectId: text("project_id"),
    isPrivateUpload: boolean("is_private_upload").notNull().default(false),
    payloadJson: jsonb("payload_json").$type<Record<string, unknown> | null>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    providerAssetIdx: index("visual_asset_metadata_provider_idx").on(
      table.providerId,
      table.providerAssetId,
    ),
    ownerProjectIdx: index("visual_asset_metadata_owner_project_idx").on(
      table.ownerId,
      table.projectId,
    ),
  }),
);

export const visualLicenseRecordsTable = pgTable(
  "visual_license_records",
  {
    id: text("id").primaryKey(),
    assetId: text("asset_id").notNull(),
    licenseId: text("license_id").notNull(),
    licenseName: text("license_name"),
    licenseUrl: text("license_url"),
    attributionRequired: boolean("attribution_required"),
    commercialUse: boolean("commercial_use"),
    modificationAllowed: boolean("modification_allowed"),
    redistributionAllowed: boolean("redistribution_allowed"),
    attributionText: text("attribution_text"),
    verificationSource: text("verification_source").notNull().default("provider_api"),
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    notes: text("notes"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    assetUnique: uniqueIndex("visual_license_records_asset_unique").on(table.assetId),
  }),
);

export const visualProjectAttachmentsTable = pgTable(
  "visual_project_attachments",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    projectId: text("project_id").notNull(),
    sessionId: text("session_id"),
    assetId: text("asset_id").notNull(),
    scope: text("scope").notNull().default("project"), // 'project' | 'session'
    intendedRole: text("intended_role").notNull().default("Visual asset"),
    intendedUsage: text("intended_usage").notNull().default(""),
    assetSnapshot: jsonb("asset_snapshot").$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    projectUserIdx: index("visual_project_attachments_proj_user_idx").on(
      table.userId,
      table.projectId,
    ),
  }),
);

export const visualUserFavoritesTable = pgTable(
  "visual_user_favorites",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    assetId: text("asset_id").notNull(),
    assetSnapshot: jsonb("asset_snapshot").$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    userAssetUnique: uniqueIndex("visual_user_favorites_user_asset_unique").on(
      table.userId,
      table.assetId,
    ),
  }),
);

export const visualCollectionsTable = pgTable(
  "visual_collections",
  {
    id: text("id").primaryKey(),
    ownerId: text("owner_id"), // null for first-party curated collections
    kind: text("kind").notNull().default("user"), // 'curated' | 'user'
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    tags: jsonb("tags").$type<string[]>().notNull().default([]),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    ownerKindIdx: index("visual_collections_owner_kind_idx").on(table.ownerId, table.kind),
  }),
);

export const visualCollectionItemsTable = pgTable(
  "visual_collection_items",
  {
    id: text("id").primaryKey(),
    collectionId: text("collection_id")
      .notNull()
      .references(() => visualCollectionsTable.id, { onDelete: "cascade" }),
    assetId: text("asset_id").notNull(),
    assetSnapshot: jsonb("asset_snapshot").$type<Record<string, unknown>>().notNull(),
    addedByUserId: text("added_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    collectionAssetUnique: uniqueIndex("visual_collection_items_col_asset_unique").on(
      table.collectionId,
      table.assetId,
    ),
  }),
);

export const visualProjectDesignBriefsTable = pgTable(
  "visual_project_design_briefs",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    projectId: text("project_id").notNull(),
    visualStyle: text("visual_style").notNull().default(""),
    brandPersonality: text("brand_personality").notNull().default(""),
    colorPalette: jsonb("color_palette").$type<string[]>().notNull().default([]),
    typographyDirection: text("typography_direction").notNull().default(""),
    iconStyle: text("icon_style").notNull().default(""),
    motionPreference: text("motion_preference").notNull().default("subtle"),
    layoutDensity: text("layout_density").notNull().default("balanced"),
    notes: text("notes").notNull().default(""),
    designDna: jsonb("design_dna").$type<Record<string, unknown> | null>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    userProjectUnique: uniqueIndex("visual_design_briefs_user_project_unique").on(
      table.userId,
      table.projectId,
    ),
  }),
);

export const visualInstallPlansTable = pgTable(
  "visual_install_plans",
  {
    planId: text("plan_id").primaryKey(),
    userId: text("user_id").notNull(),
    projectId: text("project_id").notNull(),
    sessionId: text("session_id"),
    assetIds: jsonb("asset_ids").$type<string[]>().notNull().default([]),
    planSnapshot: jsonb("plan_snapshot").$type<Record<string, unknown>>().notNull(),
    canApply: boolean("can_apply").notNull().default(false),
    status: text("status").notNull().default("planned"), // 'planned' | 'applied' | 'blocked'
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    appliedAt: timestamp("applied_at", { withTimezone: true }),
  },
  (table) => ({
    userProjectIdx: index("visual_install_plans_user_project_idx").on(
      table.userId,
      table.projectId,
    ),
  }),
);

export const visualAssetProvenanceTable = pgTable(
  "visual_asset_provenance",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    projectId: text("project_id").notNull(),
    sessionId: text("session_id"),
    planId: text("plan_id"),
    assetId: text("asset_id").notNull(),
    providerId: text("provider_id").notNull(),
    title: text("title").notNull(),
    assetType: text("asset_type").notNull(),
    creator: text("creator").notNull().default("Unknown creator"),
    licenseId: text("license_id").notNull(),
    licenseUrl: text("license_url"),
    attributionRequired: boolean("attribution_required"),
    sourceUrl: text("source_url").notNull(),
    integrityHash: text("integrity_hash"),
    installedPaths: jsonb("installed_paths").$type<string[]>().notNull().default([]),
    intendedUsage: text("intended_usage"),
    installedAt: timestamp("installed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    userProjectIdx: index("visual_asset_provenance_user_project_idx").on(
      table.userId,
      table.projectId,
    ),
  }),
);
