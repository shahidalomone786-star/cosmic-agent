import type {
  McpAuthMode,
  McpCategory,
  McpConnectionStatus,
  McpHealthStatus,
  McpRiskTier,
  McpTransportType,
  McpTrustTier,
} from "@workspace/db";

export type {
  McpAuthMode,
  McpCategory,
  McpConnectionStatus,
  McpHealthStatus,
  McpRiskTier,
  McpTransportType,
  McpTrustTier,
};

export interface McpTransportPolicyOptions {
  /** Only intended for explicit unit/integration tests spinning up a local 127.0.0.1 SDK HTTP server. */
  allowLoopbackForTest?: boolean;
  /** Optional explicit host allowlist override (otherwise uses curated catalog + server host + COSMIC_MCP_ALLOWED_HOSTS). */
  allowedHosts?: string[];
  /** Timeout in milliseconds for outbound MCP calls (default 15_000, max 45_000). */
  timeoutMs?: number;
  /** Maximum response size in bytes (default 4 MiB). */
  maxResponseBytes?: number;
}

export interface McpCatalogToolPreview {
  name: string;
  title: string;
  description: string;
  riskTier: McpRiskTier;
  requiredPermissions: string[];
  inputSchema: Record<string, unknown>;
}

export interface McpMarketplaceCatalogEntry {
  slug: string;
  name: string;
  publisher: string;
  description: string;
  category: McpCategory;
  trustTier: McpTrustTier;
  transport: McpTransportType;
  endpointUrl: string | null;
  authMode: McpAuthMode;
  oauthProvider?: string;
  scopes: string[];
  requiredPermissions: string[];
  documentationUrl: string;
  installNotes: string;
  previewTools: McpCatalogToolPreview[];
}

export interface McpDecryptedCredentials {
  bearerToken?: string;
  oauthAccessToken?: string;
  headers?: Record<string, string>;
}

export interface McpPublicServerRecord {
  id: string;
  userId: string;
  slug: string;
  name: string;
  publisher: string;
  description: string;
  category: McpCategory;
  trustTier: McpTrustTier;
  sourceKind: "curated" | "custom";
  transport: McpTransportType;
  endpointUrl: string | null;
  command: string | null;
  authMode: McpAuthMode;
  oauthConnected: boolean;
  hasCredentials: boolean;
  scopes: string[];
  status: McpConnectionStatus;
  healthStatus: McpHealthStatus;
  serverVersion: string | null;
  protocolVersion: string | null;
  capabilities: Record<string, unknown>;
  schemaHash: string | null;
  lastHealthCheckAt: string | null;
  lastConnectedAt: string | null;
  lastError: string | null;
  latencyMs: number | null;
  isCustom: boolean;
  userConsented: boolean;
  consentedAt: string | null;
  revokedAt: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface McpPublicToolRecord {
  id: string;
  serverId: string;
  serverSlug?: string;
  serverName?: string;
  userId: string;
  toolName: string;
  capabilityId: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  schemaHash: string;
  annotations: Record<string, unknown>;
  riskTier: McpRiskTier;
  requiredPermissions: string[];
  requiresConsent: boolean;
  userApproved: boolean;
  approvedSchemaHash: string | null;
  approvedAt: string | null;
  enabled: boolean;
  lastCalledAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface McpResourceDescriptor {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
}

export interface McpPromptDescriptor {
  name: string;
  title?: string;
  description?: string;
  arguments?: Array<{
    name: string;
    description?: string;
    required?: boolean;
  }>;
}

export interface McpDiscoveryResult {
  server: McpPublicServerRecord;
  tools: McpPublicToolRecord[];
  resources: McpResourceDescriptor[];
  prompts: McpPromptDescriptor[];
  schemaChangedToolNames: string[];
  revokedApprovalToolNames: string[];
}

export interface McpToolExecutionResult {
  ok: boolean;
  serverId: string;
  serverSlug: string;
  toolName: string;
  capabilityId: string;
  riskTier: McpRiskTier;
  isError: boolean;
  durationMs: number;
  rawText: string;
  framedOutput: string;
  structuredContent: Record<string, unknown> | null;
  contentItems: Array<Record<string, unknown>>;
  schemaHash: string;
  auditId: string;
  error?: string;
}

export interface McpAuditLogRecord {
  id: string;
  userId: string;
  serverId: string | null;
  serverSlug: string | null;
  action: string;
  toolName: string | null;
  capabilityId: string | null;
  riskTier: McpRiskTier | null;
  status: string;
  durationMs: number | null;
  error: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export class McpSecurityError extends Error {
  readonly code: string;
  constructor(message: string, code = "mcp_security_blocked") {
    super(message);
    this.name = "McpSecurityError";
    this.code = code;
  }
}

export class McpApprovalRequiredError extends Error {
  readonly code = "mcp_tool_consent_required";
  readonly serverId: string;
  readonly toolName: string;
  readonly schemaHash: string;
  constructor(input: {
    serverId: string;
    toolName: string;
    schemaHash: string;
    reason?: string;
  }) {
    super(
      input.reason ??
        `MCP tool '${input.toolName}' requires explicit user consent before execution.`,
    );
    this.name = "McpApprovalRequiredError";
    this.serverId = input.serverId;
    this.toolName = input.toolName;
    this.schemaHash = input.schemaHash;
  }
}

export class McpSchemaValidationError extends Error {
  readonly code = "mcp_schema_validation_failed";
  readonly details: string[];
  constructor(toolName: string, details: string[]) {
    super(`Arguments rejected for MCP tool '${toolName}': ${details.join("; ")}`);
    this.name = "McpSchemaValidationError";
    this.details = details;
  }
}

export class McpUnavailableError extends Error {
  readonly code = "mcp_server_unavailable";
  constructor(message: string) {
    super(message);
    this.name = "McpUnavailableError";
  }
}
