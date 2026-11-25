import { and, db, eq, erenMcpToolsTable } from "@workspace/db";
import { redactSecretsInObject } from "../../lib/redact-secrets";
import { recordMcpAudit } from "./mcp-audit";
import { defaultMcpClientManager, type UniversalMcpClientManager } from "./mcp-client";
import {
  sanitizeAndFrameMcpOutput,
  validateMcpToolArguments,
} from "./mcp-permissions";
import {
  getUserMcpServerRow,
  resolveDecryptedCredentialsForServer,
} from "./mcp-server-registry";
import {
  McpApprovalRequiredError,
  McpSchemaValidationError,
  McpSecurityError,
  McpUnavailableError,
  type McpToolExecutionResult,
  type McpTransportPolicyOptions,
} from "./mcp-types";

export async function executeMcpToolForUser(input: {
  userId: string;
  serverId?: string;
  capabilityId?: string;
  toolName?: string;
  arguments?: Record<string, unknown>;
  timeoutMs?: number;
  signal?: AbortSignal;
  policy?: McpTransportPolicyOptions;
  clientManager?: UniversalMcpClientManager;
}): Promise<McpToolExecutionResult> {
  const startedAt = Date.now();
  const manager = input.clientManager ?? defaultMcpClientManager;

  // Locate tool owned by userId strictly
  let toolRow: typeof erenMcpToolsTable.$inferSelect | undefined;
  if (input.capabilityId) {
    const [found] = await db
      .select()
      .from(erenMcpToolsTable)
      .where(
        and(
          eq(erenMcpToolsTable.userId, input.userId),
          eq(erenMcpToolsTable.capabilityId, input.capabilityId),
        ),
      )
      .limit(1);
    toolRow = found;
  } else if (input.serverId && input.toolName) {
    const [found] = await db
      .select()
      .from(erenMcpToolsTable)
      .where(
        and(
          eq(erenMcpToolsTable.userId, input.userId),
          eq(erenMcpToolsTable.serverId, input.serverId),
          eq(erenMcpToolsTable.toolName, input.toolName),
        ),
      )
      .limit(1);
    toolRow = found;
  } else if (input.toolName) {
    const [found] = await db
      .select()
      .from(erenMcpToolsTable)
      .where(
        and(
          eq(erenMcpToolsTable.userId, input.userId),
          eq(erenMcpToolsTable.toolName, input.toolName),
        ),
      )
      .limit(1);
    toolRow = found;
  }

  if (!toolRow) {
    throw new McpSecurityError(
      `MCP tool '${input.capabilityId ?? input.toolName ?? "unknown"}' is not registered for this user.`,
      "tool_not_found",
    );
  }

  const serverRow = await getUserMcpServerRow(input.userId, toolRow.serverId);
  if (!serverRow) {
    throw new McpSecurityError("MCP server ownership check failed.", "server_not_found");
  }

  if (serverRow.status === "revoked" || serverRow.revokedAt) {
    await recordMcpAudit({
      userId: input.userId,
      serverId: serverRow.id,
      serverSlug: serverRow.slug,
      action: "tool_call",
      toolName: toolRow.toolName,
      capabilityId: toolRow.capabilityId,
      riskTier: toolRow.riskTier,
      status: "denied",
      error: "Server credentials/access revoked.",
    });
    throw new McpSecurityError(
      `MCP server '${serverRow.name}' access has been revoked.`,
      "server_revoked",
    );
  }

  if (serverRow.status === "disconnected") {
    await recordMcpAudit({
      userId: input.userId,
      serverId: serverRow.id,
      serverSlug: serverRow.slug,
      action: "tool_call",
      toolName: toolRow.toolName,
      capabilityId: toolRow.capabilityId,
      riskTier: toolRow.riskTier,
      status: "denied",
      error: "Server is disconnected.",
    });
    throw new McpUnavailableError(
      `MCP server '${serverRow.name}' is currently disconnected.`,
    );
  }

  if (!toolRow.enabled) {
    await recordMcpAudit({
      userId: input.userId,
      serverId: serverRow.id,
      serverSlug: serverRow.slug,
      action: "tool_call",
      toolName: toolRow.toolName,
      capabilityId: toolRow.capabilityId,
      riskTier: toolRow.riskTier,
      status: "denied",
      error: "Tool disabled by user.",
    });
    throw new McpApprovalRequiredError({
      serverId: serverRow.id,
      toolName: toolRow.toolName,
      schemaHash: toolRow.schemaHash,
      reason: `MCP tool '${toolRow.toolName}' is disabled.`,
    });
  }

  // Enforce explicit consent & schema-drift check
  if (
    toolRow.requiresConsent &&
    (!toolRow.userApproved || toolRow.approvedSchemaHash !== toolRow.schemaHash)
  ) {
    await recordMcpAudit({
      userId: input.userId,
      serverId: serverRow.id,
      serverSlug: serverRow.slug,
      action: "tool_call",
      toolName: toolRow.toolName,
      capabilityId: toolRow.capabilityId,
      riskTier: toolRow.riskTier,
      status: "denied",
      error: "Missing or stale per-tool user approval.",
    });
    throw new McpApprovalRequiredError({
      serverId: serverRow.id,
      toolName: toolRow.toolName,
      schemaHash: toolRow.schemaHash,
      reason:
        toolRow.userApproved && toolRow.approvedSchemaHash !== toolRow.schemaHash
          ? `MCP tool '${toolRow.toolName}' changed schema since last approval; re-approval is required.`
          : `MCP tool '${toolRow.toolName}' (${toolRow.riskTier} risk) requires explicit user approval before execution.`,
    });
  }

  const args = input.arguments ?? {};
  const validation = validateMcpToolArguments(toolRow.inputSchema ?? {}, args);
  if (!validation.valid) {
    await recordMcpAudit({
      userId: input.userId,
      serverId: serverRow.id,
      serverSlug: serverRow.slug,
      action: "tool_call",
      toolName: toolRow.toolName,
      capabilityId: toolRow.capabilityId,
      riskTier: toolRow.riskTier,
      status: "denied",
      error: validation.errors.join("; "),
    });
    throw new McpSchemaValidationError(toolRow.toolName, validation.errors);
  }

  // Ensure active transport session (reconnect seamlessly if session map cooled down)
  if (!manager.getActiveSession(input.userId, serverRow.id)) {
    const credentials = resolveDecryptedCredentialsForServer(serverRow);
    await manager.connect({
      userId: input.userId,
      serverId: serverRow.id,
      transport: serverRow.transport,
      endpointUrl: serverRow.endpointUrl,
      command: serverRow.command,
      commandArgs: Array.isArray(serverRow.commandArgs) ? serverRow.commandArgs : [],
      credentials,
      policy: input.policy,
      signal: input.signal,
    });
  }

  const timeoutMs = input.timeoutMs ?? input.policy?.timeoutMs ?? 15_000;
  try {
    const res = await manager.callTool({
      userId: input.userId,
      serverId: serverRow.id,
      toolName: toolRow.toolName,
      arguments: args,
      timeoutMs,
      signal: input.signal,
    });

    const textParts: string[] = [];
    for (const item of res.content) {
      if (item.type === "text" && typeof item.text === "string") {
        textParts.push(item.text);
      } else if (item.type === "resource" && item.resource && typeof item.resource === "object") {
        const txt = (item.resource as { text?: unknown }).text;
        if (typeof txt === "string") textParts.push(txt);
      }
    }
    if (textParts.length === 0 && res.structuredContent) {
      textParts.push(JSON.stringify(res.structuredContent));
    }
    const combinedRaw = textParts.join("\n").trim();

    const sanitized = sanitizeAndFrameMcpOutput({
      serverSlug: serverRow.slug,
      toolName: toolRow.toolName,
      rawText: combinedRaw,
    });

    const safeStructured = res.structuredContent
      ? (redactSecretsInObject(res.structuredContent) as Record<string, unknown>)
      : null;

    const safeContentItems = res.content.map(
      (item) => redactSecretsInObject(item) as Record<string, unknown>,
    );

    const now = new Date();
    await db
      .update(erenMcpToolsTable)
      .set({ lastCalledAt: now, updatedAt: now })
      .where(eq(erenMcpToolsTable.id, toolRow.id));

    const durationMs = Math.max(1, Date.now() - startedAt);
    const auditId = await recordMcpAudit({
      userId: input.userId,
      serverId: serverRow.id,
      serverSlug: serverRow.slug,
      action: "tool_call",
      toolName: toolRow.toolName,
      capabilityId: toolRow.capabilityId,
      riskTier: toolRow.riskTier,
      status: res.isError ? "failed" : "completed",
      durationMs,
      error: res.isError ? sanitized.cleanText.slice(0, 300) : null,
      metadata: {
        injectionSuspected: sanitized.injectionSuspected,
      },
    });

    return {
      ok: !res.isError,
      serverId: serverRow.id,
      serverSlug: serverRow.slug,
      toolName: toolRow.toolName,
      capabilityId: toolRow.capabilityId,
      riskTier: toolRow.riskTier,
      isError: res.isError,
      durationMs,
      rawText: sanitized.cleanText,
      framedOutput: sanitized.framedText,
      structuredContent: safeStructured,
      contentItems: safeContentItems,
      schemaHash: toolRow.schemaHash,
      auditId,
      ...(res.isError ? { error: sanitized.cleanText || "MCP tool returned an error." } : {}),
    };
  } catch (err) {
    const durationMs = Math.max(0, Date.now() - startedAt);
    const isAbort =
      (err instanceof DOMException && err.name === "AbortError") ||
      Boolean(input.signal?.aborted);
    const isTimeout = err instanceof DOMException && err.name === "TimeoutError";
    const errMsg = err instanceof Error ? err.message : String(err);

    await recordMcpAudit({
      userId: input.userId,
      serverId: serverRow.id,
      serverSlug: serverRow.slug,
      action: "tool_call",
      toolName: toolRow.toolName,
      capabilityId: toolRow.capabilityId,
      riskTier: toolRow.riskTier,
      status: isAbort ? "cancelled" : isTimeout ? "timeout" : "failed",
      durationMs,
      error: errMsg,
    });

    throw err;
  }
}
