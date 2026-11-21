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

export type KeyVaultProvider = "gemini" | "groq";
export type StoredKeyStatus = "unchecked" | "healthy" | "invalid" | "disabled";
export type KeySelectionStrategy = "round_robin" | "priority_failover" | "least_used";
export type KeyFallbackPolicy = "strict_user_only" | "platform_when_empty";
export type KeyVaultEventType =
  | "key.added"
  | "key.removed"
  | "key.disabled"
  | "key.validated"
  | "key.failed";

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
    cooldowns: jsonb("cooldowns").$type<KeyCooldownMap>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    lastValidatedAt: timestamp("last_validated_at", { withTimezone: true }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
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
