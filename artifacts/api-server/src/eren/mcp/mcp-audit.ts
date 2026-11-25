import crypto from "node:crypto";
import {
  and,
  db,
  desc,
  eq,
  erenMcpAuditLogsTable,
  type McpRiskTier,
} from "@workspace/db";
import { redactSecrets, redactSecretsInObject } from "../../lib/redact-secrets";
import { recordGovernanceAudit } from "../../ruflo/phase13-governance";
import type { McpAuditLogRecord } from "./mcp-types";

export async function recordMcpAudit(input: {
  userId: string;
  serverId?: string | null;
  serverSlug?: string | null;
  action:
    | "register"
    | "connect"
    | "disconnect"
    | "revoke"
    | "discover"
    | "tool_approve"
    | "tool_revoke"
    | "tool_call"
    | "resource_read"
    | "prompt_get"
    | "health_check"
    | "policy_block";
  toolName?: string | null;
  capabilityId?: string | null;
  riskTier?: McpRiskTier | null;
  status: "allowed" | "completed" | "denied" | "failed" | "timeout" | "cancelled";
  durationMs?: number | null;
  error?: string | null;
  metadata?: Record<string, unknown>;
}): Promise<string> {
  const id = `mcpaud-${crypto.randomUUID().slice(0, 14)}`;
  const now = new Date();
  const safeError = input.error ? redactSecrets(input.error).slice(0, 600) : null;
  const safeMeta = redactSecretsInObject(input.metadata ?? {}) as Record<string, unknown>;

  await db.insert(erenMcpAuditLogsTable).values({
    id,
    userId: input.userId,
    serverId: input.serverId ?? null,
    serverSlug: input.serverSlug ?? null,
    action: input.action,
    toolName: input.toolName ?? null,
    capabilityId: input.capabilityId ?? null,
    riskTier: input.riskTier ?? null,
    status: input.status,
    durationMs: typeof input.durationMs === "number" ? Math.max(0, Math.round(input.durationMs)) : null,
    error: safeError,
    metadata: safeMeta,
    createdAt: now,
  });

  await recordGovernanceAudit({
    userId: input.userId,
    action: `eren_mcp:${input.action}`,
    resourceType: "eren_mcp_server",
    resourceId: input.serverId ?? input.serverSlug ?? id,
    status:
      input.status === "denied"
        ? "denied"
        : input.status === "failed" || input.status === "timeout"
          ? "failed"
          : input.status === "cancelled"
            ? "failed"
            : "completed",
    metadata: {
      serverSlug: input.serverSlug ?? null,
      toolName: input.toolName ?? null,
      capabilityId: input.capabilityId ?? null,
      riskTier: input.riskTier ?? null,
      durationMs: input.durationMs ?? null,
      ...(safeError ? { error: safeError } : {}),
    },
  }).catch(() => undefined);

  return id;
}

export async function listMcpAuditLogsForUser(input: {
  userId: string;
  serverId?: string;
  limit?: number;
}): Promise<McpAuditLogRecord[]> {
  const limit = Math.max(1, Math.min(200, input.limit ?? 50));
  const cond = input.serverId
    ? and(
        eq(erenMcpAuditLogsTable.userId, input.userId),
        eq(erenMcpAuditLogsTable.serverId, input.serverId),
      )
    : eq(erenMcpAuditLogsTable.userId, input.userId);

  const rows = await db
    .select()
    .from(erenMcpAuditLogsTable)
    .where(cond)
    .orderBy(desc(erenMcpAuditLogsTable.createdAt))
    .limit(limit);

  return rows.map((row) => ({
    id: row.id,
    userId: row.userId,
    serverId: row.serverId ?? null,
    serverSlug: row.serverSlug ?? null,
    action: row.action,
    toolName: row.toolName ?? null,
    capabilityId: row.capabilityId ?? null,
    riskTier: row.riskTier ?? null,
    status: row.status,
    durationMs: row.durationMs ?? null,
    error: row.error ?? null,
    metadata:
      row.metadata && typeof row.metadata === "object"
        ? (redactSecretsInObject(row.metadata) as Record<string, unknown>)
        : {},
    createdAt: new Date(row.createdAt).toISOString(),
  }));
}
