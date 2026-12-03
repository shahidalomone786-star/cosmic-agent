import {
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { usersTable } from "./auth";

export const KEY_VAULT_PROVIDERS = [
  "gemini",
  "groq",
  "nvidia",
  "openai",
  "anthropic",
] as const;

export type KeyVaultProvider = (typeof KEY_VAULT_PROVIDERS)[number];

export const PROVIDER_COMPATIBILITY_MODES = [
  "native",
  "openai_compatible",
  "anthropic_compatible",
] as const;

export type ProviderCompatibilityMode = (typeof PROVIDER_COMPATIBILITY_MODES)[number];

export type StoredKeyStatus =
  | "unchecked"
  | "healthy"
  | "invalid"
  | "disabled"
  | "revoked";
export type KeySelectionStrategy = "round_robin" | "priority_failover" | "least_used";
export type KeyFallbackPolicy = "strict_user_only" | "platform_when_empty";
export type KeyVaultEventType =
  | "key.added"
  | "key.removed"
  | "key.disabled"
  | "key.revoked"
  | "key.edited"
  | "key.validated"
  | "key.failed";

export type ProviderCircuitState = "closed" | "open" | "half_open";

export interface ProviderAvailableModelMetadata {
  id: string;
  label: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  supportsStreaming?: boolean;
  supportsTools?: boolean;
  supportsVision?: boolean;
  supportsStructuredOutput?: boolean;
  capabilitiesVerified?: boolean;
}

export interface ModelCooldownEntry {
  until: number;
  count: number;
  consecutiveCount?: number;
  lastReason?: string;
}

export type KeyCooldownMap = Record<string, ModelCooldownEntry>;

export const userApiKeysTable = pgTable(
  "user_api_keys",
  {
    id: text("id").primaryKey(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    provider: text("provider").$type<KeyVaultProvider>().notNull(),
    label: text("label").notNull(),
    ciphertext: text("ciphertext").notNull(),
    iv: text("iv").notNull(),
    keyVersion: integer("key_version").notNull().default(1),
    fingerprint: text("fingerprint").notNull(),
    last4: text("last4").notNull(),
    status: text("status").$type<StoredKeyStatus>().notNull().default("unchecked"),
    statusReason: text("status_reason"),
    baseUrl: text("base_url"),
    compatibilityMode: text("compatibility_mode")
      .$type<ProviderCompatibilityMode>()
      .notNull()
      .default("native"),
    availableModels: jsonb("available_models")
      .$type<ProviderAvailableModelMetadata[]>()
      .notNull()
      .default([]),
    cooldowns: jsonb("cooldowns").$type<KeyCooldownMap>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    lastValidatedAt: timestamp("last_validated_at", { withTimezone: true }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    position: integer("position").notNull().default(0),
  },
  (table) => ({
    ownerProviderFingerprintUnique: uniqueIndex(
      "user_api_keys_owner_provider_fingerprint_unique",
    ).on(table.ownerId, table.provider, table.fingerprint),
    ownerPositionIdx: index("user_api_keys_owner_position_idx").on(
      table.ownerId,
      table.provider,
      table.position,
      table.createdAt,
    ),
  }),
);

export const userKeySettingsTable = pgTable("user_key_settings", {
  ownerId: text("owner_id")
    .primaryKey()
    .references(() => usersTable.id, { onDelete: "cascade" }),
  strategy: text("strategy").$type<KeySelectionStrategy>().notNull().default("round_robin"),
  fallbackPolicy: text("fallback_policy")
    .$type<KeyFallbackPolicy>()
    .notNull()
    .default("platform_when_empty"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const userKeyEventsTable = pgTable(
  "user_key_events",
  {
    id: text("id").primaryKey(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    keyId: text("key_id").references(() => userApiKeysTable.id, { onDelete: "set null" }),
    provider: text("provider").$type<KeyVaultProvider>().notNull(),
    eventType: text("event_type").$type<KeyVaultEventType>().notNull(),
    fingerprint: text("fingerprint").notNull(),
    detail: text("detail"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    ownerCreatedIdx: index("user_key_events_owner_created_idx").on(
      table.ownerId,
      table.createdAt,
    ),
  }),
);

export const userKeyDailyUsageTable = pgTable(
  "user_key_daily_usage",
  {
    keyId: text("key_id")
      .notNull()
      .references(() => userApiKeysTable.id, { onDelete: "cascade" }),
    ownerId: text("owner_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    day: text("day").notNull(),
    requests: integer("requests").notNull().default(0),
    tokens: integer("tokens").notNull().default(0),
    errors: integer("errors").notNull().default(0),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.keyId, table.day] }),
    ownerDayIdx: index("user_key_daily_usage_owner_day_idx").on(table.ownerId, table.day),
  }),
);

export const providerHealthStatesTable = pgTable(
  "provider_health_states",
  {
    id: text("id").primaryKey(),
    ownerScope: text("owner_scope").notNull(),
    ownerId: text("owner_id").references(() => usersTable.id, { onDelete: "cascade" }),
    provider: text("provider").$type<KeyVaultProvider>().notNull(),
    circuitState: text("circuit_state")
      .$type<ProviderCircuitState>()
      .notNull()
      .default("closed"),
    failureCount: integer("failure_count").notNull().default(0),
    consecutiveRateLimits: integer("consecutive_rate_limits").notNull().default(0),
    lastErrorCode: text("last_error_code"),
    lastErrorMessage: text("last_error_message"),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
    lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
    openUntil: timestamp("open_until", { withTimezone: true }),
    availableModels: jsonb("available_models")
      .$type<ProviderAvailableModelMetadata[]>()
      .notNull()
      .default([]),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    ownerScopeProviderUnique: uniqueIndex(
      "provider_health_states_owner_scope_provider_unique",
    ).on(table.ownerScope, table.provider),
    ownerIdx: index("provider_health_states_owner_idx").on(table.ownerId),
  }),
);

export const userModelPreferencesTable = pgTable("user_model_preferences", {
  userId: text("user_id")
    .primaryKey()
    .references(() => usersTable.id, { onDelete: "cascade" }),
  selectedModelId: text("selected_model_id").notNull(),
  allowModelFallback: integer("allow_model_fallback").notNull().default(1),
  preferredProviderFilter: text("preferred_provider_filter").notNull().default("all"),
  preferredCapabilities: jsonb("preferred_capabilities").$type<string[]>().notNull().default([]),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

