import crypto from "node:crypto";
import {
  and,
  db,
  eq,
  erenMcpServersTable,
  erenMcpToolsTable,
} from "@workspace/db";
import { recordMcpAudit } from "./mcp-audit";
import { defaultMcpClientManager, type UniversalMcpClientManager } from "./mcp-client";
import { classifyMcpToolRisk, computeToolSchemaHash } from "./mcp-permissions";
import {
  getUserMcpServer,
  getUserMcpServerRow,
  listUserMcpTools,
  resolveDecryptedCredentialsForServer,
} from "./mcp-server-registry";
import {
  McpSecurityError,
  type McpDiscoveryResult,
  type McpTransportPolicyOptions,
} from "./mcp-types";

export async function connectAndDiscoverMcpServer(input: {
  userId: string;
  serverId: string;
  policy?: McpTransportPolicyOptions;
  clientManager?: UniversalMcpClientManager;
  signal?: AbortSignal;
}): Promise<McpDiscoveryResult> {
  const row = await getUserMcpServerRow(input.userId, input.serverId);
  if (!row) {
    throw new McpSecurityError("MCP server not found for user.", "server_not_found");
  }
  if (row.isCustom && !row.userConsented) {
    throw new McpSecurityError(
      "Custom MCP server requires explicit user consent before connecting.",
      "custom_server_consent_required",
    );
  }
  if (row.status === "revoked") {
    throw new McpSecurityError(
      "MCP server access was revoked. Re-authorize the connection before connecting.",
      "server_revoked",
    );
  }

  const startedAt = Date.now();
  const manager = input.clientManager ?? defaultMcpClientManager;
  const credentials = resolveDecryptedCredentialsForServer(row);

  await db
    .update(erenMcpServersTable)
    .set({ status: "connecting", lastError: null, updatedAt: new Date() })
    .where(eq(erenMcpServersTable.id, row.id));

  try {
    const session = await manager.connect({
      userId: input.userId,
      serverId: row.id,
      transport: row.transport,
      endpointUrl: row.endpointUrl,
      command: row.command,
      commandArgs: Array.isArray(row.commandArgs) ? row.commandArgs : [],
      credentials,
      policy: input.policy,
      signal: input.signal,
    });

    const timeoutMs = input.policy?.timeoutMs ?? 15_000;
    const [remoteTools, remoteResources, remotePrompts] = await Promise.all([
      manager.listTools({
        userId: input.userId,
        serverId: row.id,
        timeoutMs,
        signal: input.signal,
      }),
      manager.listResources({
        userId: input.userId,
        serverId: row.id,
        timeoutMs,
        signal: input.signal,
      }),
      manager.listPrompts({
        userId: input.userId,
        serverId: row.id,
        timeoutMs,
        signal: input.signal,
      }),
    ]);

    const existingTools = await db
      .select()
      .from(erenMcpToolsTable)
      .where(
        and(
          eq(erenMcpToolsTable.serverId, row.id),
          eq(erenMcpToolsTable.userId, input.userId),
        ),
      );
    const existingByName = new Map(existingTools.map((t) => [t.toolName, t]));

    const now = new Date();
    const schemaChangedToolNames: string[] = [];
    const revokedApprovalToolNames: string[] = [];
    const discoveredNames = new Set<string>();

    for (const remoteTool of remoteTools) {
      discoveredNames.add(remoteTool.name);
      const capabilityId = `mcp.${row.slug}.${remoteTool.name}`;
      const schemaHash = computeToolSchemaHash({
        toolName: remoteTool.name,
        description: remoteTool.description,
        inputSchema: remoteTool.inputSchema,
      });
      const risk = classifyMcpToolRisk({
        toolName: remoteTool.name,
        description: remoteTool.description,
        annotations: remoteTool.annotations,
        trustTier: row.trustTier,
      });

      const prev = existingByName.get(remoteTool.name);
      const schemaChanged = Boolean(prev && prev.schemaHash !== schemaHash);
      if (schemaChanged) {
        schemaChangedToolNames.push(remoteTool.name);
      }

      // If schema changed on a consent-gated tool, invalidate previous approval immediately
      const keepApproval =
        Boolean(prev?.userApproved) &&
        !schemaChanged &&
        (!prev?.approvedSchemaHash || prev.approvedSchemaHash === schemaHash);

      if (prev?.userApproved && !keepApproval) {
        revokedApprovalToolNames.push(remoteTool.name);
      }

      // Read-only low-risk tools on official/verified servers auto-enable safely; custom/sensitive tools await user consent
      const autoApproved = !risk.requiresConsent && row.userConsented;
      const effectiveApproved = keepApproval || (prev ? false : autoApproved);
      const effectiveEnabled = prev ? prev.enabled : true;

      if (prev) {
        await db
          .update(erenMcpToolsTable)
          .set({
            capabilityId,
            title: (remoteTool.title ?? remoteTool.name).slice(0, 140),
            description: (remoteTool.description ?? "").slice(0, 1000),
            inputSchema: remoteTool.inputSchema,
            schemaHash,
            annotations: remoteTool.annotations ?? {},
            riskTier: risk.riskTier,
            requiredPermissions: risk.requiredPermissions,
            requiresConsent: risk.requiresConsent,
            userApproved: effectiveApproved,
            approvedSchemaHash: effectiveApproved ? schemaHash : null,
            enabled: effectiveEnabled,
            updatedAt: now,
          })
          .where(eq(erenMcpToolsTable.id, prev.id));
      } else {
        await db.insert(erenMcpToolsTable).values({
          id: `mcptool-${crypto.randomUUID().slice(0, 14)}`,
          serverId: row.id,
          userId: input.userId,
          toolName: remoteTool.name,
          capabilityId,
          title: (remoteTool.title ?? remoteTool.name).slice(0, 140),
          description: (remoteTool.description ?? "").slice(0, 1000),
          inputSchema: remoteTool.inputSchema,
          schemaHash,
          annotations: remoteTool.annotations ?? {},
          riskTier: risk.riskTier,
          requiredPermissions: risk.requiredPermissions,
          requiresConsent: risk.requiresConsent,
          userApproved: effectiveApproved,
          approvedSchemaHash: effectiveApproved ? schemaHash : null,
          approvedAt: effectiveApproved ? now : null,
          enabled: effectiveEnabled,
          createdAt: now,
          updatedAt: now,
        });
      }
    }

    // Disable tools no longer advertised by the server
    for (const prev of existingTools) {
      if (!discoveredNames.has(prev.toolName)) {
        await db
          .update(erenMcpToolsTable)
          .set({ enabled: false, updatedAt: now })
          .where(eq(erenMcpToolsTable.id, prev.id));
      }
    }

    const serverSchemaHash = crypto
      .createHash("sha256")
      .update(
        remoteTools
          .map((t) => `${t.name}:${computeToolSchemaHash({ toolName: t.name, description: t.description, inputSchema: t.inputSchema })}`)
          .sort()
          .join("|"),
        "utf8",
      )
      .digest("hex");

    const latencyMs = Math.max(1, Date.now() - startedAt);
    await db
      .update(erenMcpServersTable)
      .set({
        status: "connected",
        healthStatus: "healthy",
        serverVersion: session.serverVersion,
        capabilities: session.capabilities,
        schemaHash: serverSchemaHash,
        latencyMs,
        lastConnectedAt: now,
        lastHealthCheckAt: now,
        lastError: null,
        metadata: {
          ...(row.metadata ?? {}),
          resourcesCount: remoteResources.length,
          promptsCount: remotePrompts.length,
        },
        updatedAt: now,
      })
      .where(eq(erenMcpServersTable.id, row.id));

    await recordMcpAudit({
      userId: input.userId,
      serverId: row.id,
      serverSlug: row.slug,
      action: "discover",
      status: "completed",
      durationMs: latencyMs,
      metadata: {
        toolsCount: remoteTools.length,
        resourcesCount: remoteResources.length,
        promptsCount: remotePrompts.length,
        schemaChangedToolNames,
        revokedApprovalToolNames,
      },
    });

    const [server, tools] = await Promise.all([
      getUserMcpServer(input.userId, row.id),
      listUserMcpTools({ userId: input.userId, serverId: row.id }),
    ]);

    return {
      server: server!,
      tools,
      resources: remoteResources,
      prompts: remotePrompts,
      schemaChangedToolNames,
      revokedApprovalToolNames,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    await db
      .update(erenMcpServersTable)
      .set({
        status: "error",
        healthStatus: "unreachable",
        lastError: errMsg.slice(0, 600),
        lastHealthCheckAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(erenMcpServersTable.id, row.id));

    await recordMcpAudit({
      userId: input.userId,
      serverId: row.id,
      serverSlug: row.slug,
      action: "connect",
      status: "failed",
      durationMs: Date.now() - startedAt,
      error: errMsg,
    });

    throw err;
  }
}
