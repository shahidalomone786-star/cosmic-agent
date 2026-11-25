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

export const MCP_TRUST_TIERS = [
  "official",
  "verified",
  "community",
  "unverified",
] as const;
export type McpTrustTier = (typeof MCP_TRUST_TIERS)[number];

export const MCP_CATEGORIES = [
  "Research",
  "Productivity",
  "Communication",
  "Development",
  "Files",
  "Databases",
] as const;
export type McpCategory = (typeof MCP_CATEGORIES)[number];

export const MCP_TRANSPORT_TYPES = [
  "streamable_http",
  "stdio",
] as const;
export type McpTransportType = (typeof MCP_TRANSPORT_TYPES)[number];

export const MCP_AUTH_MODES = [
  "none",
  "bearer",
  "oauth",
  "header",
] as const;
export type McpAuthMode = (typeof MCP_AUTH_MODES)[number];

export const MCP_CONNECTION_STATUSES = [
  "disconnected",
  "connecting",
  "connected",
  "degraded",
  "error",
  "revoked",
] as const;
export type McpConnectionStatus = (typeof MCP_CONNECTION_STATUSES)[number];

export const MCP_HEALTH_STATUSES = [
  "unknown",
  "healthy",
  "degraded",
  "unreachable",
] as const;
export type McpHealthStatus = (typeof MCP_HEALTH_STATUSES)[number];

export const MCP_RISK_TIERS = ["low", "medium", "high"] as const;
export type McpRiskTier = (typeof MCP_RISK_TIERS)[number];

export const erenMcpServersTable = pgTable(
  "eren_mcp_servers",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    publisher: text("publisher").notNull(),
    description: text("description").notNull(),
    category: text("category").$type<McpCategory>().notNull().default("Productivity"),
    trustTier: text("trust_tier").$type<McpTrustTier>().notNull().default("community"),
    sourceKind: text("source_kind").notNull().default("curated"), // "curated" | "custom"
    transport: text("transport").$type<McpTransportType>().notNull().default("streamable_http"),
    endpointUrl: text("endpoint_url"),
    command: text("command"),
    commandArgs: jsonb("command_args").$type<string[]>().notNull().default([]),
    authMode: text("auth_mode").$type<McpAuthMode>().notNull().default("none"),
    oauthConnected: boolean("oauth_connected").notNull().default(false),
    scopes: jsonb("scopes").$type<string[]>().notNull().default([]),
    encryptedAuthPayload: text("encrypted_auth_payload"),
    authNonce: text("auth_nonce"),
    authTag: text("auth_tag"),
    authKeyVersion: integer("auth_key_version"),
    status: text("status").$type<McpConnectionStatus>().notNull().default("disconnected"),
    healthStatus: text("health_status").$type<McpHealthStatus>().notNull().default("unknown"),
    serverVersion: text("server_version"),
    protocolVersion: text("protocol_version"),
    capabilities: jsonb("capabilities").$type<Record<string, unknown>>().notNull().default({}),
    schemaHash: text("schema_hash"),
    lastHealthCheckAt: timestamp("last_health_check_at", { withTimezone: true }),
    lastConnectedAt: timestamp("last_connected_at", { withTimezone: true }),
    lastError: text("last_error"),
    latencyMs: integer("latency_ms"),
    isCustom: boolean("is_custom").notNull().default(false),
    userConsented: boolean("user_consented").notNull().default(false),
    consentedAt: timestamp("consented_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    userSlugUnique: uniqueIndex("eren_mcp_servers_user_slug_unique").on(
      table.userId,
      table.slug,
    ),
    userStatusIdx: index("eren_mcp_servers_user_status_idx").on(
      table.userId,
      table.status,
      table.updatedAt,
    ),
  }),
);

export const erenMcpToolsTable = pgTable(
  "eren_mcp_tools",
  {
    id: text("id").primaryKey(),
    serverId: text("server_id")
      .notNull()
      .references(() => erenMcpServersTable.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    toolName: text("tool_name").notNull(),
    capabilityId: text("capability_id").notNull(),
    title: text("title").notNull(),
    description: text("description").notNull(),
    inputSchema: jsonb("input_schema").$type<Record<string, unknown>>().notNull().default({}),
    schemaHash: text("schema_hash").notNull(),
    annotations: jsonb("annotations").$type<Record<string, unknown>>().notNull().default({}),
    riskTier: text("risk_tier").$type<McpRiskTier>().notNull().default("medium"),
    requiredPermissions: jsonb("required_permissions").$type<string[]>().notNull().default([]),
    requiresConsent: boolean("requires_consent").notNull().default(true),
    userApproved: boolean("user_approved").notNull().default(false),
    approvedSchemaHash: text("approved_schema_hash"),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    enabled: boolean("enabled").notNull().default(true),
    lastCalledAt: timestamp("last_called_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    serverToolUnique: uniqueIndex("eren_mcp_tools_server_tool_unique").on(
      table.serverId,
      table.toolName,
    ),
    userCapabilityIdx: index("eren_mcp_tools_user_cap_idx").on(
      table.userId,
      table.capabilityId,
    ),
  }),
);

export const erenMcpAuditLogsTable = pgTable(
  "eren_mcp_audit_logs",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    serverId: text("server_id").references(() => erenMcpServersTable.id, {
      onDelete: "set null",
    }),
    serverSlug: text("server_slug"),
    action: text("action").notNull(), // "connect" | "disconnect" | "revoke" | "discover" | "tool_approve" | "tool_revoke" | "tool_call" | "resource_read" | "health_check" | "policy_block"
    toolName: text("tool_name"),
    capabilityId: text("capability_id"),
    riskTier: text("risk_tier").$type<McpRiskTier>(),
    status: text("status").notNull(), // "allowed" | "completed" | "denied" | "failed" | "timeout" | "cancelled"
    durationMs: integer("duration_ms"),
    error: text("error"),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    userCreatedIdx: index("eren_mcp_audit_logs_user_created_idx").on(
      table.userId,
      table.createdAt,
    ),
    serverCreatedIdx: index("eren_mcp_audit_logs_server_created_idx").on(
      table.serverId,
      table.createdAt,
    ),
  }),
);
