import crypto from "node:crypto";
import {
  and,
  asc,
  db,
  desc,
  eq,
  erenMcpServersTable,
  erenMcpToolsTable,
  type McpAuthMode,
  type McpCategory,
  type McpTransportType,
  type McpTrustTier,
} from "@workspace/db";
import { recordMcpAudit } from "./mcp-audit";
import {
  decryptMcpCredentials,
  encryptMcpCredentials,
  validateMcpEndpointUrl,
} from "./mcp-auth";
import { defaultMcpClientManager, type UniversalMcpClientManager } from "./mcp-client";
import {
  McpSecurityError,
  type McpDecryptedCredentials,
  type McpMarketplaceCatalogEntry,
  type McpPublicServerRecord,
  type McpPublicToolRecord,
  type McpTransportPolicyOptions,
} from "./mcp-types";

export const CURATED_MCP_MARKETPLACE: readonly McpMarketplaceCatalogEntry[] = [
  {
    slug: "cosmic-web-research",
    name: "Web & Docs Research MCP",
    publisher: "Cosmic Verified Connectors",
    description:
      "Structured multi-source documentation search, page metadata extraction, and citation comparison over public HTTPS endpoints.",
    category: "Research",
    trustTier: "verified",
    transport: "streamable_http",
    endpointUrl: "https://mcp.cosmic-connectors.example/research/mcp",
    authMode: "bearer",
    scopes: ["research:read", "citations:extract"],
    requiredPermissions: ["authenticated_user", "outbound_https_public"],
    documentationUrl: "https://modelcontextprotocol.io/docs",
    installNotes:
      "Connects via Streamable HTTP. Read-only search tools inspect public documentation with full source attribution.",
    previewTools: [
      {
        name: "search_sources",
        title: "Search Web & Docs Sources",
        description: "Queries public documentation sources and returns structured citations.",
        riskTier: "low",
        requiredPermissions: ["authenticated_user", "mcp_tool:search_sources"],
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", minLength: 2 },
            maxResults: { type: "integer", minimum: 1, maximum: 10 },
          },
          required: ["query"],
        },
      },
      {
        name: "compare_records",
        title: "Compare Product / Spec Records",
        description: "Produces a structured feature and price comparison matrix.",
        riskTier: "low",
        requiredPermissions: ["authenticated_user", "mcp_tool:compare_records"],
        inputSchema: {
          type: "object",
          properties: { items: { type: "array" } },
          required: ["items"],
        },
      },
    ],
  },
  {
    slug: "google-workspace-mcp",
    name: "Google Workspace MCP",
    publisher: "Official Google Workspace OAuth Connector",
    description:
      "Access authorized Google Docs, Sheets, Calendar, Drive, and Gmail operations scoped by per-user OAuth permissions.",
    category: "Productivity",
    trustTier: "official",
    transport: "streamable_http",
    endpointUrl: "https://mcp.workspace.example/google/mcp",
    authMode: "oauth",
    oauthProvider: "google_workspace",
    scopes: [
      "https://www.googleapis.com/auth/drive.file",
      "https://www.googleapis.com/auth/calendar.events",
      "https://www.googleapis.com/auth/gmail.compose",
    ],
    requiredPermissions: ["authenticated_user", "google_workspace_oauth"],
    documentationUrl: "https://developers.google.com/workspace",
    installNotes:
      "Uses existing Google Workspace OAuth tokens. Drafts require review; sending emails remains approval-gated.",
    previewTools: [
      {
        name: "list_calendar_events",
        title: "List Calendar Events",
        description: "Reads upcoming events from the user's primary calendar.",
        riskTier: "low",
        requiredPermissions: ["authenticated_user", "mcp_tool:list_calendar_events"],
        inputSchema: {
          type: "object",
          properties: { timeMin: { type: "string" }, maxResults: { type: "integer" } },
        },
      },
      {
        name: "create_google_doc",
        title: "Create Google Doc",
        description: "Creates or appends a document in Google Drive.",
        riskTier: "medium",
        requiredPermissions: ["authenticated_user", "explicit_tool_consent"],
        inputSchema: {
          type: "object",
          properties: { title: { type: "string" }, content: { type: "string" } },
          required: ["title", "content"],
        },
      },
    ],
  },
  {
    slug: "notion-notionhq-mcp",
    name: "Notion Workspace MCP",
    publisher: "Notion Labs (Official)",
    description:
      "Search Notion pages and databases, inspect project specs, and create structured task pages with explicit tool consent.",
    category: "Productivity",
    trustTier: "official",
    transport: "streamable_http",
    endpointUrl: "https://mcp.notion.com/mcp",
    authMode: "oauth",
    oauthProvider: "notion",
    scopes: ["pages:read", "pages:write", "databases:read"],
    requiredPermissions: ["authenticated_user", "notion_oauth"],
    documentationUrl: "https://developers.notion.com",
    installNotes:
      "Official Streamable HTTP connector. Writing or updating Notion pages requires explicit user tool consent.",
    previewTools: [
      {
        name: "notion_search",
        title: "Search Notion Pages",
        description: "Searches authorized pages and databases.",
        riskTier: "low",
        requiredPermissions: ["authenticated_user", "mcp_tool:notion_search"],
        inputSchema: {
          type: "object",
          properties: { query: { type: "string" } },
          required: ["query"],
        },
      },
      {
        name: "notion_create_page",
        title: "Create Notion Page",
        description: "Creates a new Notion page inside an authorized database.",
        riskTier: "medium",
        requiredPermissions: ["authenticated_user", "explicit_tool_consent"],
        inputSchema: {
          type: "object",
          properties: { parentId: { type: "string" }, title: { type: "string" } },
          required: ["parentId", "title"],
        },
      },
    ],
  },
  {
    slug: "slack-comms-mcp",
    name: "Slack Team Messaging MCP",
    publisher: "Slack Technologies (Official)",
    description:
      "Read channel summaries, categorize threads, draft replies, and send channel updates only after explicit approval.",
    category: "Communication",
    trustTier: "official",
    transport: "streamable_http",
    endpointUrl: "https://mcp.slack.com/mcp",
    authMode: "oauth",
    oauthProvider: "slack",
    scopes: ["channels:history", "chat:write"],
    requiredPermissions: ["authenticated_user", "slack_oauth", "explicit_tool_consent"],
    documentationUrl: "https://api.slack.com",
    installNotes:
      "Channel reading is read-only. Posting messages is classified high-risk and blocked without explicit tool approval.",
    previewTools: [
      {
        name: "list_channel_messages",
        title: "Read Channel History",
        description: "Fetches recent messages from a permitted Slack channel.",
        riskTier: "low",
        requiredPermissions: ["authenticated_user", "mcp_tool:list_channel_messages"],
        inputSchema: {
          type: "object",
          properties: { channelId: { type: "string" }, limit: { type: "integer" } },
          required: ["channelId"],
        },
      },
      {
        name: "send_slack_message",
        title: "Post Slack Message",
        description: "Posts a message to a Slack channel or thread.",
        riskTier: "high",
        requiredPermissions: ["authenticated_user", "explicit_tool_consent", "explicit_action_approval"],
        inputSchema: {
          type: "object",
          properties: { channelId: { type: "string" }, text: { type: "string" } },
          required: ["channelId", "text"],
        },
      },
    ],
  },
  {
    slug: "github-dev-mcp",
    name: "GitHub Engineering MCP",
    publisher: "GitHub (Official)",
    description:
      "Inspect repositories, search issues and pull requests, review diffs, and draft PR comments cleanly via HTTPS MCP.",
    category: "Development",
    trustTier: "official",
    transport: "streamable_http",
    endpointUrl: "https://api.githubcopilot.com/mcp/",
    authMode: "bearer",
    scopes: ["repo:status", "pull_requests:read"],
    requiredPermissions: ["authenticated_user", "github_token"],
    documentationUrl: "https://docs.github.com",
    installNotes:
      "Bearer token is encrypted per-user in KeyVault and injected strictly server-side.",
    previewTools: [
      {
        name: "list_pull_requests",
        title: "List Pull Requests",
        description: "Lists open or closed pull requests on an authorized repository.",
        riskTier: "low",
        requiredPermissions: ["authenticated_user", "mcp_tool:list_pull_requests"],
        inputSchema: {
          type: "object",
          properties: { owner: { type: "string" }, repo: { type: "string" } },
          required: ["owner", "repo"],
        },
      },
      {
        name: "create_issue_comment",
        title: "Create Issue/PR Comment",
        description: "Posts a comment on a GitHub issue or pull request.",
        riskTier: "high",
        requiredPermissions: ["authenticated_user", "explicit_tool_consent"],
        inputSchema: {
          type: "object",
          properties: {
            owner: { type: "string" },
            repo: { type: "string" },
            issueNumber: { type: "integer" },
            body: { type: "string" },
          },
          required: ["owner", "repo", "issueNumber", "body"],
        },
      },
    ],
  },
  {
    slug: "cloud-files-storage-mcp",
    name: "Cloud Files & Documents MCP",
    publisher: "Cosmic Verified Connectors",
    description:
      "Inspect project files, organize document folders, and generate clean downloadable export bundles via scoped APIs.",
    category: "Files",
    trustTier: "verified",
    transport: "streamable_http",
    endpointUrl: "https://mcp.cosmic-connectors.example/files/mcp",
    authMode: "bearer",
    scopes: ["files:read", "files:organize"],
    requiredPermissions: ["authenticated_user", "explicit_tool_consent"],
    documentationUrl: "https://modelcontextprotocol.io/docs",
    installNotes:
      "File deletion is blocked without explicit approval; path traversal is rejected server-side.",
    previewTools: [
      {
        name: "list_cloud_files",
        title: "List Cloud Files",
        description: "Lists files in an authorized cloud directory.",
        riskTier: "low",
        requiredPermissions: ["authenticated_user", "mcp_tool:list_cloud_files"],
        inputSchema: {
          type: "object",
          properties: { folder: { type: "string" } },
        },
      },
      {
        name: "delete_cloud_file",
        title: "Delete Cloud File",
        description: "Deletes a specified file from cloud storage.",
        riskTier: "high",
        requiredPermissions: ["authenticated_user", "explicit_tool_consent", "explicit_action_approval"],
        inputSchema: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        },
      },
    ],
  },
  {
    slug: "postgres-analytics-mcp",
    name: "PostgreSQL Read-Only Analytics MCP",
    publisher: "Community Verified Maintainers",
    description:
      "Inspect database schemas, run read-only analytical SELECT queries, and summarize table statistics safely.",
    category: "Databases",
    trustTier: "community",
    transport: "streamable_http",
    endpointUrl: "https://mcp.cosmic-connectors.example/postgres/mcp",
    authMode: "header",
    scopes: ["sql:read_only"],
    requiredPermissions: ["authenticated_user", "explicit_tool_consent"],
    documentationUrl: "https://modelcontextprotocol.io/docs",
    installNotes:
      "Community connector: every tool requires explicit user consent before enabling.",
    previewTools: [
      {
        name: "inspect_schema",
        title: "Inspect Database Schema",
        description: "Returns tables, columns, and index definitions.",
        riskTier: "low",
        requiredPermissions: ["authenticated_user", "explicit_tool_consent"],
        inputSchema: {
          type: "object",
          properties: { schema: { type: "string" } },
        },
      },
      {
        name: "run_readonly_query",
        title: "Execute Read-Only Query",
        description: "Executes a read-only SELECT query with row limit enforcement.",
        riskTier: "medium",
        requiredPermissions: ["authenticated_user", "explicit_tool_consent"],
        inputSchema: {
          type: "object",
          properties: { sql: { type: "string" }, limit: { type: "integer" } },
          required: ["sql"],
        },
      },
    ],
  },
];

export function findCatalogEntry(slug: string): McpMarketplaceCatalogEntry | undefined {
  return CURATED_MCP_MARKETPLACE.find((e) => e.slug === slug);
}

export function searchMarketplaceCatalog(input?: {
  query?: string;
  category?: string;
  trustTier?: string;
}): McpMarketplaceCatalogEntry[] {
  const q = input?.query?.trim().toLowerCase() ?? "";
  const cat = input?.category?.trim().toLowerCase() ?? "";
  const tier = input?.trustTier?.trim().toLowerCase() ?? "";
  return CURATED_MCP_MARKETPLACE.filter((entry) => {
    if (cat && cat !== "all" && entry.category.toLowerCase() !== cat) return false;
    if (tier && tier !== "all" && entry.trustTier.toLowerCase() !== tier) return false;
    if (!q) return true;
    const hay = `${entry.name} ${entry.publisher} ${entry.description} ${entry.category} ${entry.previewTools.map((t) => `${t.name} ${t.description}`).join(" ")}`.toLowerCase();
    return hay.includes(q);
  });
}

export function serializeMcpServer(
  row: typeof erenMcpServersTable.$inferSelect,
): McpPublicServerRecord {
  return {
    id: row.id,
    userId: row.userId,
    slug: row.slug,
    name: row.name,
    publisher: row.publisher,
    description: row.description,
    category: row.category,
    trustTier: row.trustTier,
    sourceKind: row.sourceKind === "custom" ? "custom" : "curated",
    transport: row.transport,
    endpointUrl: row.endpointUrl ?? null,
    command: row.command ?? null,
    authMode: row.authMode,
    oauthConnected: Boolean(row.oauthConnected),
    hasCredentials: Boolean(row.encryptedAuthPayload && row.authNonce && row.authTag),
    scopes: Array.isArray(row.scopes) ? row.scopes : [],
    status: row.status,
    healthStatus: row.healthStatus,
    serverVersion: row.serverVersion ?? null,
    protocolVersion: row.protocolVersion ?? null,
    capabilities:
      row.capabilities && typeof row.capabilities === "object" ? row.capabilities : {},
    schemaHash: row.schemaHash ?? null,
    lastHealthCheckAt: row.lastHealthCheckAt
      ? new Date(row.lastHealthCheckAt).toISOString()
      : null,
    lastConnectedAt: row.lastConnectedAt
      ? new Date(row.lastConnectedAt).toISOString()
      : null,
    lastError: row.lastError ?? null,
    latencyMs: typeof row.latencyMs === "number" ? row.latencyMs : null,
    isCustom: Boolean(row.isCustom),
    userConsented: Boolean(row.userConsented),
    consentedAt: row.consentedAt ? new Date(row.consentedAt).toISOString() : null,
    revokedAt: row.revokedAt ? new Date(row.revokedAt).toISOString() : null,
    metadata: row.metadata && typeof row.metadata === "object" ? row.metadata : {},
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
}

export function serializeMcpTool(
  row: typeof erenMcpToolsTable.$inferSelect,
  server?: Pick<McpPublicServerRecord, "slug" | "name">,
): McpPublicToolRecord {
  return {
    id: row.id,
    serverId: row.serverId,
    ...(server ? { serverSlug: server.slug, serverName: server.name } : {}),
    userId: row.userId,
    toolName: row.toolName,
    capabilityId: row.capabilityId,
    title: row.title,
    description: row.description,
    inputSchema:
      row.inputSchema && typeof row.inputSchema === "object" ? row.inputSchema : {},
    schemaHash: row.schemaHash,
    annotations:
      row.annotations && typeof row.annotations === "object" ? row.annotations : {},
    riskTier: row.riskTier,
    requiredPermissions: Array.isArray(row.requiredPermissions)
      ? row.requiredPermissions
      : [],
    requiresConsent: Boolean(row.requiresConsent),
    userApproved: Boolean(row.userApproved),
    approvedSchemaHash: row.approvedSchemaHash ?? null,
    approvedAt: row.approvedAt ? new Date(row.approvedAt).toISOString() : null,
    enabled: Boolean(row.enabled),
    lastCalledAt: row.lastCalledAt ? new Date(row.lastCalledAt).toISOString() : null,
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
}

export async function listUserMcpServers(
  userId: string,
): Promise<McpPublicServerRecord[]> {
  const rows = await db
    .select()
    .from(erenMcpServersTable)
    .where(eq(erenMcpServersTable.userId, userId))
    .orderBy(desc(erenMcpServersTable.updatedAt));
  return rows.map(serializeMcpServer);
}

export async function getUserMcpServer(
  userId: string,
  serverId: string,
): Promise<McpPublicServerRecord | null> {
  const [row] = await db
    .select()
    .from(erenMcpServersTable)
    .where(
      and(
        eq(erenMcpServersTable.id, serverId),
        eq(erenMcpServersTable.userId, userId),
      ),
    )
    .limit(1);
  return row ? serializeMcpServer(row) : null;
}

export async function getUserMcpServerRow(
  userId: string,
  serverId: string,
): Promise<typeof erenMcpServersTable.$inferSelect | null> {
  const [row] = await db
    .select()
    .from(erenMcpServersTable)
    .where(
      and(
        eq(erenMcpServersTable.id, serverId),
        eq(erenMcpServersTable.userId, userId),
      ),
    )
    .limit(1);
  return row ?? null;
}

export async function registerOrUpdateMcpServer(input: {
  userId: string;
  catalogSlug?: string;
  slug?: string;
  name?: string;
  publisher?: string;
  description?: string;
  category?: McpCategory;
  trustTier?: McpTrustTier;
  transport?: McpTransportType;
  endpointUrl?: string | null;
  command?: string | null;
  commandArgs?: string[];
  authMode?: McpAuthMode;
  oauthConnected?: boolean;
  scopes?: string[];
  credentials?: McpDecryptedCredentials | null;
  userConsented?: boolean;
  policy?: McpTransportPolicyOptions;
}): Promise<McpPublicServerRecord> {
  const catalog = input.catalogSlug ? findCatalogEntry(input.catalogSlug) : undefined;
  if (input.catalogSlug && !catalog) {
    throw new McpSecurityError(
      `Unknown curated MCP catalog slug '${input.catalogSlug}'.`,
      "unknown_catalog_slug",
    );
  }

  const isCustom = !catalog;
  if (isCustom && !input.userConsented) {
    throw new McpSecurityError(
      "Custom MCP servers cannot be auto-installed; explicit user consent is required.",
      "custom_server_consent_required",
    );
  }

  const slug = (catalog?.slug ?? input.slug ?? "").trim().toLowerCase();
  if (!slug || !/^[a-z0-9][a-z0-9-_]{1,63}$/.test(slug)) {
    throw new McpSecurityError(
      "MCP server slug must be 2–64 lowercase alphanumeric characters, hyphens, or underscores.",
      "invalid_slug",
    );
  }

  const transport: McpTransportType = catalog?.transport ?? input.transport ?? "streamable_http";
  const endpointUrl = input.endpointUrl ?? catalog?.endpointUrl ?? null;

  if (transport === "streamable_http") {
    if (!endpointUrl) {
      throw new McpSecurityError(
        "Streamable HTTP MCP servers require a valid endpoint URL.",
        "missing_endpoint_url",
      );
    }
    await validateMcpEndpointUrl(endpointUrl, input.policy);
  }

  const now = new Date();
  const [existing] = await db
    .select()
    .from(erenMcpServersTable)
    .where(
      and(
        eq(erenMcpServersTable.userId, input.userId),
        eq(erenMcpServersTable.slug, slug),
      ),
    )
    .limit(1);

  const serverId = existing?.id ?? `mcpsrv-${crypto.randomUUID().slice(0, 14)}`;

  let encryptedAuthPayload = existing?.encryptedAuthPayload ?? null;
  let authNonce = existing?.authNonce ?? null;
  let authTag = existing?.authTag ?? null;
  let authKeyVersion = existing?.authKeyVersion ?? null;

  if (
    input.credentials &&
    (input.credentials.bearerToken ||
      input.credentials.oauthAccessToken ||
      (input.credentials.headers && Object.keys(input.credentials.headers).length > 0))
  ) {
    const enc = encryptMcpCredentials({
      userId: input.userId,
      serverId,
      credentials: input.credentials,
    });
    encryptedAuthPayload = enc.encryptedAuthPayload;
    authNonce = enc.authNonce;
    authTag = enc.authTag;
    authKeyVersion = enc.authKeyVersion;
  }

  const recordValues = {
    id: serverId,
    userId: input.userId,
    slug,
    name: (catalog?.name ?? input.name ?? slug).trim().slice(0, 120),
    publisher: (catalog?.publisher ?? input.publisher ?? "Custom Publisher").trim().slice(0, 120),
    description: (catalog?.description ?? input.description ?? "User-registered MCP server").trim().slice(0, 800),
    category: catalog?.category ?? input.category ?? "Development",
    trustTier: catalog?.trustTier ?? (isCustom ? "unverified" : "community"),
    sourceKind: isCustom ? "custom" : "curated",
    transport,
    endpointUrl,
    command: input.command ?? existing?.command ?? null,
    commandArgs: input.commandArgs ?? existing?.commandArgs ?? [],
    authMode: catalog?.authMode ?? input.authMode ?? "none",
    oauthConnected: input.oauthConnected ?? existing?.oauthConnected ?? false,
    scopes: input.scopes ?? catalog?.scopes ?? existing?.scopes ?? [],
    encryptedAuthPayload,
    authNonce,
    authTag,
    authKeyVersion,
    status: existing?.status === "revoked" ? "disconnected" : existing?.status ?? "disconnected",
    healthStatus: existing?.healthStatus ?? "unknown",
    isCustom,
    userConsented: Boolean(catalog ? input.userConsented ?? true : input.userConsented),
    consentedAt: existing?.consentedAt ?? now,
    revokedAt: null,
    updatedAt: now,
  };

  if (existing) {
    await db
      .update(erenMcpServersTable)
      .set(recordValues)
      .where(eq(erenMcpServersTable.id, serverId));
  } else {
    await db.insert(erenMcpServersTable).values({
      ...recordValues,
      createdAt: now,
    });
  }

  await recordMcpAudit({
    userId: input.userId,
    serverId,
    serverSlug: slug,
    action: "register",
    status: "completed",
    metadata: {
      sourceKind: recordValues.sourceKind,
      trustTier: recordValues.trustTier,
      transport: recordValues.transport,
    },
  });

  return (await getUserMcpServer(input.userId, serverId))!;
}

export async function listUserMcpTools(input: {
  userId: string;
  serverId?: string;
}): Promise<McpPublicToolRecord[]> {
  const servers = await listUserMcpServers(input.userId);
  const serverById = new Map(servers.map((s) => [s.id, s]));

  const cond = input.serverId
    ? and(
        eq(erenMcpToolsTable.userId, input.userId),
        eq(erenMcpToolsTable.serverId, input.serverId),
      )
    : eq(erenMcpToolsTable.userId, input.userId);

  const rows = await db
    .select()
    .from(erenMcpToolsTable)
    .where(cond)
    .orderBy(asc(erenMcpToolsTable.toolName));

  return rows.map((row) => serializeMcpTool(row, serverById.get(row.serverId)));
}

export async function decideMcpToolConsent(input: {
  userId: string;
  serverId: string;
  toolName: string;
  approved: boolean;
  enabled?: boolean;
}): Promise<McpPublicToolRecord> {
  const server = await getUserMcpServer(input.userId, input.serverId);
  if (!server) {
    throw new McpSecurityError("MCP server not found for user.", "server_not_found");
  }

  const [toolRow] = await db
    .select()
    .from(erenMcpToolsTable)
    .where(
      and(
        eq(erenMcpToolsTable.serverId, input.serverId),
        eq(erenMcpToolsTable.userId, input.userId),
        eq(erenMcpToolsTable.toolName, input.toolName),
      ),
    )
    .limit(1);

  if (!toolRow) {
    throw new McpSecurityError(
      `MCP tool '${input.toolName}' not found on server '${server.slug}'.`,
      "tool_not_found",
    );
  }

  const now = new Date();
  await db
    .update(erenMcpToolsTable)
    .set({
      userApproved: input.approved,
      approvedSchemaHash: input.approved ? toolRow.schemaHash : null,
      approvedAt: input.approved ? now : null,
      enabled: typeof input.enabled === "boolean" ? input.enabled : input.approved,
      updatedAt: now,
    })
    .where(eq(erenMcpToolsTable.id, toolRow.id));

  await recordMcpAudit({
    userId: input.userId,
    serverId: server.id,
    serverSlug: server.slug,
    action: input.approved ? "tool_approve" : "tool_revoke",
    toolName: toolRow.toolName,
    capabilityId: toolRow.capabilityId,
    riskTier: toolRow.riskTier,
    status: input.approved ? "allowed" : "denied",
    metadata: { schemaHash: toolRow.schemaHash },
  });

  const [updated] = await db
    .select()
    .from(erenMcpToolsTable)
    .where(eq(erenMcpToolsTable.id, toolRow.id))
    .limit(1);

  return serializeMcpTool(updated ?? toolRow, server);
}

export async function disconnectUserMcpServer(input: {
  userId: string;
  serverId: string;
  revokeCredentials?: boolean;
  clientManager?: UniversalMcpClientManager;
}): Promise<McpPublicServerRecord> {
  const row = await getUserMcpServerRow(input.userId, input.serverId);
  if (!row) {
    throw new McpSecurityError("MCP server not found for user.", "server_not_found");
  }

  const manager = input.clientManager ?? defaultMcpClientManager;
  await manager.disconnect(input.userId, row.id);

  const now = new Date();
  const revoke = Boolean(input.revokeCredentials);

  await db
    .update(erenMcpServersTable)
    .set({
      status: revoke ? "revoked" : "disconnected",
      healthStatus: "unknown",
      ...(revoke
        ? {
            encryptedAuthPayload: null,
            authNonce: null,
            authTag: null,
            authKeyVersion: null,
            oauthConnected: false,
            userConsented: false,
            revokedAt: now,
          }
        : {}),
      updatedAt: now,
    })
    .where(eq(erenMcpServersTable.id, row.id));

  if (revoke) {
    // Immediately revoke all tool approvals & disable tools on revocation
    const tools = await db
      .select()
      .from(erenMcpToolsTable)
      .where(
        and(
          eq(erenMcpToolsTable.serverId, row.id),
          eq(erenMcpToolsTable.userId, input.userId),
        ),
      );
    for (const tool of tools) {
      await db
        .update(erenMcpToolsTable)
        .set({
          userApproved: false,
          approvedSchemaHash: null,
          enabled: false,
          updatedAt: now,
        })
        .where(eq(erenMcpToolsTable.id, tool.id));
    }
  }

  await recordMcpAudit({
    userId: input.userId,
    serverId: row.id,
    serverSlug: row.slug,
    action: revoke ? "revoke" : "disconnect",
    status: "completed",
  });

  return (await getUserMcpServer(input.userId, row.id))!;
}

export function resolveDecryptedCredentialsForServer(
  row: typeof erenMcpServersTable.$inferSelect,
): McpDecryptedCredentials | null {
  if (!row.encryptedAuthPayload || !row.authNonce || !row.authTag) {
    return null;
  }
  return decryptMcpCredentials({
    userId: row.userId,
    serverId: row.id,
    encryptedAuthPayload: row.encryptedAuthPayload,
    authNonce: row.authNonce,
    authTag: row.authTag,
    authKeyVersion: row.authKeyVersion,
  });
}
