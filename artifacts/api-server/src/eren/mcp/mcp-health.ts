import { db, eq, erenMcpServersTable } from "@workspace/db";
import { recordMcpAudit } from "./mcp-audit";
import { defaultMcpClientManager, type UniversalMcpClientManager } from "./mcp-client";
import {
  getUserMcpServer,
  getUserMcpServerRow,
  resolveDecryptedCredentialsForServer,
} from "./mcp-server-registry";
import {
  McpSecurityError,
  type McpHealthStatus,
  type McpPublicServerRecord,
  type McpTransportPolicyOptions,
} from "./mcp-types";

export async function checkMcpServerHealth(input: {
  userId: string;
  serverId: string;
  policy?: McpTransportPolicyOptions;
  clientManager?: UniversalMcpClientManager;
  attemptReconnect?: boolean;
}): Promise<{
  server: McpPublicServerRecord;
  healthStatus: McpHealthStatus;
  latencyMs: number;
  error?: string;
}> {
  const row = await getUserMcpServerRow(input.userId, input.serverId);
  if (!row) {
    throw new McpSecurityError("MCP server not found for user.", "server_not_found");
  }
  const manager = input.clientManager ?? defaultMcpClientManager;

  if (row.status === "revoked" || row.status === "disconnected") {
    return {
      server: (await getUserMcpServer(input.userId, row.id))!,
      healthStatus: "unknown",
      latencyMs: 0,
      error: `Server is ${row.status}.`,
    };
  }

  let pingRes = await manager.ping({
    userId: input.userId,
    serverId: row.id,
    timeoutMs: input.policy?.timeoutMs ?? 8_000,
  });

  if (!pingRes.ok && input.attemptReconnect !== false) {
    try {
      const credentials = resolveDecryptedCredentialsForServer(row);
      await manager.connect({
        userId: input.userId,
        serverId: row.id,
        transport: row.transport,
        endpointUrl: row.endpointUrl,
        command: row.command,
        commandArgs: Array.isArray(row.commandArgs) ? row.commandArgs : [],
        credentials,
        policy: input.policy,
      });
      pingRes = await manager.ping({
        userId: input.userId,
        serverId: row.id,
        timeoutMs: input.policy?.timeoutMs ?? 8_000,
      });
    } catch (reconnectErr) {
      pingRes = {
        ok: false,
        latencyMs: pingRes.latencyMs,
        error: reconnectErr instanceof Error ? reconnectErr.message : String(reconnectErr),
      };
    }
  }

  const now = new Date();
  const healthStatus: McpHealthStatus = pingRes.ok
    ? pingRes.latencyMs > 4000
      ? "degraded"
      : "healthy"
    : "unreachable";

  await db
    .update(erenMcpServersTable)
    .set({
      status: pingRes.ok ? "connected" : "degraded",
      healthStatus,
      latencyMs: pingRes.latencyMs,
      lastHealthCheckAt: now,
      lastError: pingRes.ok ? null : (pingRes.error ?? "Health ping failed").slice(0, 600),
      updatedAt: now,
    })
    .where(eq(erenMcpServersTable.id, row.id));

  await recordMcpAudit({
    userId: input.userId,
    serverId: row.id,
    serverSlug: row.slug,
    action: "health_check",
    status: pingRes.ok ? "completed" : "failed",
    durationMs: pingRes.latencyMs,
    error: pingRes.error ?? null,
    metadata: { healthStatus },
  });

  const server = (await getUserMcpServer(input.userId, row.id))!;
  return {
    server,
    healthStatus,
    latencyMs: pingRes.latencyMs,
    ...(pingRes.error ? { error: pingRes.error } : {}),
  };
}
