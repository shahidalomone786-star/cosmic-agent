import { Router, type IRouter, type Request, type Response } from "express";
import type {
  ExecutionChannel,
  McpAuthMode,
  McpCategory,
  McpTransportType,
  McpTrustTier,
} from "@workspace/db";
import { KeyVaultDisabledError } from "../keys/key-vault-crypto";
import { enforceUserRateLimit, UserRateLimitError } from "../ruflo/phase13-governance";
import { discoverCapabilitiesForUser } from "../eren/capabilities";
import {
  checkMcpServerHealth,
  connectAndDiscoverMcpServer,
  decideMcpToolConsent,
  disconnectUserMcpServer,
  executeMcpToolForUser,
  getUserMcpServer,
  listMcpAuditLogsForUser,
  listMcpResourcesAndPromptsForUser,
  listUserMcpServers,
  listUserMcpTools,
  McpApprovalRequiredError,
  McpSchemaValidationError,
  McpSecurityError,
  McpUnavailableError,
  readMcpResourceForUser,
  registerOrUpdateMcpServer,
  searchMarketplaceCatalog,
} from "../eren/mcp";

const router: IRouter = Router();

function requireUserId(req: Request, res: Response): string | undefined {
  const userId = req.authUser?.id;
  if (!userId) {
    res.status(401).json({ error: "Authentication required.", code: "unauthorized" });
    return undefined;
  }
  return userId;
}

function sendRouteError(res: Response, error: unknown) {
  if (error instanceof UserRateLimitError) {
    res.status(429).json({
      error: error.message,
      code: "rate_limited",
      retryAfterSeconds: error.retryAfterSeconds,
    });
    return;
  }
  if (error instanceof McpApprovalRequiredError) {
    res.status(403).json({
      error: error.message,
      code: error.code,
      serverId: error.serverId,
      toolName: error.toolName,
      schemaHash: error.schemaHash,
    });
    return;
  }
  if (error instanceof McpSchemaValidationError) {
    res.status(400).json({
      error: error.message,
      code: error.code,
      details: error.details,
    });
    return;
  }
  if (error instanceof McpSecurityError) {
    const status =
      error.code === "server_not_found" || error.code === "tool_not_found"
        ? 404
        : 400;
    res.status(status).json({
      error: error.message,
      code: error.code,
    });
    return;
  }
  if (error instanceof McpUnavailableError) {
    res.status(503).json({
      error: error.message,
      code: error.code,
    });
    return;
  }
  if (error instanceof KeyVaultDisabledError) {
    res.status(503).json({
      error: error.message,
      code: "key_vault_unavailable",
    });
    return;
  }
  res.status(500).json({
    error: error instanceof Error ? error.message : "MCP operation failed.",
    code: "mcp_internal_error",
  });
}

router.use("/mcp-store", (req, res, next) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  try {
    enforceUserRateLimit(userId, "api");
    next();
  } catch (err) {
    sendRouteError(res, err);
  }
});

router.get("/mcp-store/catalog", (req, res) => {
  const query = typeof req.query.q === "string" ? req.query.q : undefined;
  const category = typeof req.query.category === "string" ? (req.query.category as McpCategory | "all") : "all";
  const trustTier = typeof req.query.trustTier === "string" ? (req.query.trustTier as McpTrustTier | "all") : "all";
  const entries = searchMarketplaceCatalog({ query, category, trustTier });
  res.json({ entries, totalCount: entries.length });
});

router.get("/mcp-store/servers", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  try {
    const servers = await listUserMcpServers(userId);
    res.json({ servers });
  } catch (err) {
    sendRouteError(res, err);
  }
});

router.post("/mcp-store/servers", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const catalogSlug = typeof body.catalogSlug === "string" ? body.catalogSlug : undefined;
    const credentials =
      body.credentials && typeof body.credentials === "object" && !Array.isArray(body.credentials)
        ? (body.credentials as { bearerToken?: string; oauthAccessToken?: string; headers?: Record<string, string> })
        : undefined;

    const server = await registerOrUpdateMcpServer({
      userId,
      catalogSlug,
      slug: typeof body.slug === "string" ? body.slug : undefined,
      name: typeof body.name === "string" ? body.name : undefined,
      publisher: typeof body.publisher === "string" ? body.publisher : undefined,
      description: typeof body.description === "string" ? body.description : undefined,
      category: typeof body.category === "string" ? (body.category as McpCategory) : undefined,
      transport: typeof body.transport === "string" ? (body.transport as McpTransportType) : undefined,
      endpointUrl: typeof body.endpointUrl === "string" ? body.endpointUrl : undefined,
      command: typeof body.command === "string" ? body.command : undefined,
      commandArgs: Array.isArray(body.commandArgs)
        ? body.commandArgs.map((x) => String(x))
        : undefined,
      authMode: typeof body.authMode === "string" ? (body.authMode as McpAuthMode) : undefined,
      scopes: Array.isArray(body.scopes) ? body.scopes.map((x) => String(x)) : undefined,
      credentials,
      userConsented: body.userConsented === true,
    });

    if (body.connectNow === true) {
      try {
        const discovery = await connectAndDiscoverMcpServer({
          userId,
          serverId: server.id,
        });
        res.status(201).json({
          server: discovery.server,
          discovery,
          connected: true,
        });
        return;
      } catch (connErr) {
        const updated = await getUserMcpServer(userId, server.id);
        res.status(201).json({
          server: updated ?? server,
          connected: false,
          connectionError:
            connErr instanceof Error ? connErr.message : String(connErr),
        });
        return;
      }
    }

    res.status(201).json({ server, connected: server.status === "connected" });
  } catch (err) {
    sendRouteError(res, err);
  }
});

router.post("/mcp-store/servers/:serverId/discover", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  try {
    const discovery = await connectAndDiscoverMcpServer({
      userId,
      serverId: req.params.serverId,
    });
    res.json({ discovery });
  } catch (err) {
    sendRouteError(res, err);
  }
});

router.post("/mcp-store/servers/:serverId/health", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  try {
    const health = await checkMcpServerHealth({
      userId,
      serverId: req.params.serverId,
    });
    res.json(health);
  } catch (err) {
    sendRouteError(res, err);
  }
});

router.post("/mcp-store/servers/:serverId/disconnect", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const server = await disconnectUserMcpServer({
      userId,
      serverId: req.params.serverId,
      revokeCredentials: body.revokeCredentials === true,
    });
    res.json({ server });
  } catch (err) {
    sendRouteError(res, err);
  }
});

router.get("/mcp-store/servers/:serverId/tools", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  try {
    const server = await getUserMcpServer(userId, req.params.serverId);
    if (!server) {
      res.status(404).json({ error: "MCP server not found.", code: "server_not_found" });
      return;
    }
    const tools = await listUserMcpTools({ userId, serverId: server.id });
    res.json({ server, tools });
  } catch (err) {
    sendRouteError(res, err);
  }
});

router.get("/mcp-store/tools", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  try {
    const tools = await listUserMcpTools({ userId });
    res.json({ tools });
  } catch (err) {
    sendRouteError(res, err);
  }
});

router.post("/mcp-store/servers/:serverId/tools/:toolName/consent", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (typeof body.approved !== "boolean") {
      res.status(400).json({ error: "Boolean 'approved' field is required." });
      return;
    }
    const tool = await decideMcpToolConsent({
      userId,
      serverId: req.params.serverId,
      toolName: req.params.toolName,
      approved: body.approved,
      enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
    });
    res.json({ tool });
  } catch (err) {
    sendRouteError(res, err);
  }
});

router.get("/mcp-store/servers/:serverId/resources", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  try {
    const result = await listMcpResourcesAndPromptsForUser({
      userId,
      serverId: req.params.serverId,
    });
    res.json(result);
  } catch (err) {
    sendRouteError(res, err);
  }
});

router.post("/mcp-store/servers/:serverId/resources/read", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const uri = typeof body.uri === "string" ? body.uri.trim() : "";
    if (!uri) {
      res.status(400).json({ error: "Resource 'uri' is required." });
      return;
    }
    const result = await readMcpResourceForUser({
      userId,
      serverId: req.params.serverId,
      uri,
    });
    res.json(result);
  } catch (err) {
    sendRouteError(res, err);
  }
});

router.post("/mcp-store/tools/execute", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const result = await executeMcpToolForUser({
      userId,
      serverId: typeof body.serverId === "string" ? body.serverId : undefined,
      capabilityId: typeof body.capabilityId === "string" ? body.capabilityId : undefined,
      toolName: typeof body.toolName === "string" ? body.toolName : undefined,
      arguments:
        body.arguments && typeof body.arguments === "object" && !Array.isArray(body.arguments)
          ? (body.arguments as Record<string, unknown>)
          : {},
    });
    res.json({ result });
  } catch (err) {
    sendRouteError(res, err);
  }
});

router.get("/mcp-store/capabilities", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  try {
    const query = typeof req.query.q === "string" ? req.query.q : undefined;
    const channel =
      typeof req.query.channel === "string" && req.query.channel.trim()
        ? (req.query.channel as ExecutionChannel)
        : undefined;
    const includeUnavailable = req.query.includeUnavailable !== "false";
    const result = await discoverCapabilitiesForUser({
      userId,
      query,
      channel,
      includeUnavailable,
    });
    res.json(result);
  } catch (err) {
    sendRouteError(res, err);
  }
});

router.get("/mcp-store/audit", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  try {
    const serverId = typeof req.query.serverId === "string" ? req.query.serverId : undefined;
    const limit =
      typeof req.query.limit === "string"
        ? Number.parseInt(req.query.limit, 10) || 40
        : 40;
    const logs = await listMcpAuditLogsForUser({ userId, serverId, limit });
    res.json({ logs });
  } catch (err) {
    sendRouteError(res, err);
  }
});

export default router;
