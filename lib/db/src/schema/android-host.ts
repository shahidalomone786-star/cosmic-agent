import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { usersTable } from "./auth";

export const androidPairingCodesTable = pgTable(
  "android_pairing_codes",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    codeHash: text("code_hash").notNull(),
    hostNameHint: text("host_name_hint"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    claimedHostId: text("claimed_host_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    codeHashUnique: uniqueIndex("android_pairing_codes_hash_unique").on(
      table.codeHash,
    ),
    userIdx: index("android_pairing_codes_user_idx").on(
      table.userId,
      table.expiresAt,
    ),
  }),
);

export const androidDeviceHostsTable = pgTable(
  "android_device_hosts",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    hostName: text("host_name").notNull(),
    platform: text("platform").notNull().default("linux"),
    hostVersion: text("host_version").notNull().default("1.0.0"),
    adbVersion: text("adb_version"),
    adbPath: text("adb_path"),
    tokenHash: text("token_hash").notNull(),
    status: text("status").notNull().default("disconnected"),
    lastHeartbeatAt: timestamp("last_heartbeat_at", { withTimezone: true }),
    capabilities: jsonb("capabilities")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    pairedAt: timestamp("paired_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    userStatusIdx: index("android_device_hosts_user_status_idx").on(
      table.userId,
      table.status,
    ),
  }),
);

export const androidDevicesTable = pgTable(
  "android_devices",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    hostId: text("host_id")
      .notNull()
      .references(() => androidDeviceHostsTable.id, { onDelete: "cascade" }),
    serial: text("serial").notNull(),
    transportId: text("transport_id"),
    transport: text("transport").notNull().default("usb"),
    model: text("model").notNull().default("Android Device"),
    manufacturer: text("manufacturer"),
    androidVersion: text("android_version"),
    sdkInt: integer("sdk_int"),
    connectionState: text("connection_state").notNull().default("offline"),
    helperInstalled: boolean("helper_installed").notNull().default(false),
    helperEnabled: boolean("helper_enabled").notNull().default(false),
    helperVersionCode: integer("helper_version_code"),
    helperProtocolVersion: integer("helper_protocol_version"),
    activeBackend: text("active_backend").notNull().default("unavailable"),
    screenWidth: integer("screen_width").notNull().default(1080),
    screenHeight: integer("screen_height").notNull().default(2400),
    foregroundPackage: text("foreground_package"),
    foregroundActivity: text("foreground_activity"),
    selectedForUser: boolean("selected_for_user").notNull().default(false),
    lastHeartbeatAt: timestamp("last_heartbeat_at", { withTimezone: true }),
    lastObservationAt: timestamp("last_observation_at", { withTimezone: true }),
    diagnostics: jsonb("diagnostics")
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
    hostSerialUnique: uniqueIndex("android_devices_host_serial_unique").on(
      table.hostId,
      table.serial,
    ),
    userSelectedIdx: index("android_devices_user_selected_idx").on(
      table.userId,
      table.selectedForUser,
      table.connectionState,
    ),
  }),
);

export const androidObservationsTable = pgTable(
  "android_observations",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    deviceId: text("device_id")
      .notNull()
      .references(() => androidDevicesTable.id, { onDelete: "cascade" }),
    hostId: text("host_id")
      .notNull()
      .references(() => androidDeviceHostsTable.id, { onDelete: "cascade" }),
    taskId: text("task_id"),
    artifactId: text("artifact_id"),
    backend: text("backend").notNull(),
    screenWidth: integer("screen_width").notNull(),
    screenHeight: integer("screen_height").notNull(),
    foregroundPackage: text("foreground_package"),
    foregroundActivity: text("foreground_activity"),
    elementsJson: jsonb("elements_json")
      .$type<Array<Record<string, unknown>>>()
      .notNull()
      .default([]),
    sanitizedSummary: text("sanitized_summary").notNull().default(""),
    screenshotMimeType: text("screenshot_mime_type").notNull().default("image/png"),
    screenshotSha256: text("screenshot_sha256").notNull(),
    screenshotByteLength: integer("screenshot_byte_length").notNull(),
    rawDataBase64: text("raw_data_base64").notNull(),
    verificationStatus: text("verification_status").notNull().default("REAL"),
    capturedAt: timestamp("captured_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    deviceCapturedIdx: index("android_observations_device_captured_idx").on(
      table.deviceId,
      table.capturedAt,
    ),
    userExpiresIdx: index("android_observations_user_expires_idx").on(
      table.userId,
      table.expiresAt,
    ),
  }),
);
