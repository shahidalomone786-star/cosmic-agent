import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  real,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import { usersTable } from "./auth";

export const CLOUD_BROWSER_SESSION_STATUSES = [
  "active",
  "paused",
  "waiting_for_user",
  "waiting_for_approval",
  "needs_reattach",
  "expired",
  "closed",
] as const;

export type CloudBrowserSessionStatus =
  (typeof CLOUD_BROWSER_SESSION_STATUSES)[number];

export const cloudBrowserSessionsTable = pgTable(
  "cloud_browser_sessions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    projectId: text("project_id").notNull().default("default"),
    autonomyTaskId: text("autonomy_task_id"),
    erenSessionId: text("eren_session_id"),
    status: text("status")
      .$type<CloudBrowserSessionStatus>()
      .notNull()
      .default("active"),
    activeTabId: text("active_tab_id"),
    viewportWidth: integer("viewport_width").notNull().default(1280),
    viewportHeight: integer("viewport_height").notNull().default(800),
    encryptedStorageState: text("encrypted_storage_state"),
    storageStateIv: text("storage_state_iv"),
    storageStateTag: text("storage_state_tag"),
    storageStateKeyVersion: integer("storage_state_key_version")
      .notNull()
      .default(1),
    lastUrl: text("last_url"),
    lastTitle: text("last_title"),
    lastScreenshotId: text("last_screenshot_id"),
    recoveryCount: integer("recovery_count").notNull().default(0),
    liveObservationEnabled: boolean("live_observation_enabled")
      .notNull()
      .default(true),
    screenshotRetentionMs: integer("screenshot_retention_ms")
      .notNull()
      .default(86400000),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    lastActivityAt: timestamp("last_activity_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    metadata: jsonb("metadata")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    userStatusActivityIdx: index("cloud_browser_sessions_user_status_idx").on(
      table.userId,
      table.status,
      table.lastActivityAt,
    ),
    userProjectIdx: index("cloud_browser_sessions_user_project_idx").on(
      table.userId,
      table.projectId,
    ),
    autonomyTaskIdx: index("cloud_browser_sessions_task_idx").on(
      table.autonomyTaskId,
    ),
  }),
);

export const cloudBrowserTabsTable = pgTable(
  "cloud_browser_tabs",
  {
    id: text("id").primaryKey(),
    browserSessionId: text("browser_session_id")
      .notNull()
      .references(() => cloudBrowserSessionsTable.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    tabIndex: integer("tab_index").notNull().default(0),
    title: text("title").notNull().default("New Tab"),
    url: text("url").notNull().default("about:blank"),
    active: boolean("active").notNull().default(false),
    history: jsonb("history")
      .$type<Array<{ url: string; title: string; visitedAt: string }>>()
      .notNull()
      .default([]),
    lastVisitedAt: timestamp("last_visited_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    sessionTabIdx: index("cloud_browser_tabs_session_tab_idx").on(
      table.browserSessionId,
      table.tabIndex,
    ),
    userSessionIdx: index("cloud_browser_tabs_user_session_idx").on(
      table.userId,
      table.browserSessionId,
    ),
  }),
);

export const cloudBrowserObservationsTable = pgTable(
  "cloud_browser_observations",
  {
    id: text("id").primaryKey(),
    browserSessionId: text("browser_session_id")
      .notNull()
      .references(() => cloudBrowserSessionsTable.id, { onDelete: "cascade" }),
    tabId: text("tab_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    url: text("url").notNull(),
    title: text("title").notNull().default(""),
    screenshotId: text("screenshot_id"),
    viewportWidth: integer("viewport_width").notNull(),
    viewportHeight: integer("viewport_height").notNull(),
    pageDescription: text("page_description").notNull().default(""),
    domSummary: jsonb("dom_summary")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    detectedElements: jsonb("detected_elements")
      .$type<Array<Record<string, unknown>>>()
      .notNull()
      .default([]),
    networkSummary: jsonb("network_summary")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    consoleErrors: jsonb("console_errors")
      .$type<string[]>()
      .notNull()
      .default([]),
    contentHash: text("content_hash").notNull(),
    modelUsed: text("model_used"),
    confidence: real("confidence").notNull().default(0),
    uncertainty: text("uncertainty"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    sessionCreatedIdx: index("cloud_browser_obs_session_created_idx").on(
      table.browserSessionId,
      table.createdAt,
    ),
  }),
);

export const cloudBrowserTimelineEventsTable = pgTable(
  "cloud_browser_timeline_events",
  {
    id: text("id").primaryKey(),
    browserSessionId: text("browser_session_id")
      .notNull()
      .references(() => cloudBrowserSessionsTable.id, { onDelete: "cascade" }),
    taskId: text("task_id"),
    tabId: text("tab_id"),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    sequence: integer("sequence").notNull().default(0),
    eventType: text("event_type").notNull(),
    target: text("target").notNull().default(""),
    result: text("result").notNull().default(""),
    verificationStatus: text("verification_status")
      .notNull()
      .default("NOT_VERIFIED"),
    screenshotId: text("screenshot_id"),
    durationMs: integer("duration_ms"),
    overlay: jsonb("overlay")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    metadata: jsonb("metadata")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    sessionSeqIdx: index("cloud_browser_timeline_session_seq_idx").on(
      table.browserSessionId,
      table.sequence,
    ),
    userSessionIdx: index("cloud_browser_timeline_user_session_idx").on(
      table.userId,
      table.browserSessionId,
      table.createdAt,
    ),
  }),
);

