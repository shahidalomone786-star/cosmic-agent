import { recordMcpAudit } from "./mcp-audit";
import { defaultMcpClientManager, type UniversalMcpClientManager } from "./mcp-client";
import { sanitizeAndFrameMcpOutput } from "./mcp-permissions";
import {
  getUserMcpServerRow,
  resolveDecryptedCredentialsForServer,
} from "./mcp-server-registry";
import {
  McpSecurityError,
  McpUnavailableError,
  type McpPromptDescriptor,
  type McpResourceDescriptor,
  type McpTransportPolicyOptions,
} from "./mcp-types";

async function ensureConnectedServer(input: {
  userId: string;
  serverId: string;
  policy?: McpTransportPolicyOptions;
  clientManager?: UniversalMcpClientManager;
  signal?: AbortSignal;
}) {
  const row = await getUserMcpServerRow(input.userId, input.serverId);
  if (!row) {
    throw new McpSecurityError("MCP server not found for user.", "server_not_found");
  }
  if (row.status === "revoked" || row.status === "disconnected") {
    throw new McpUnavailableError(
      `MCP server '${row.name}' is ${row.status}.`,
    );
  }
  const manager = input.clientManager ?? defaultMcpClientManager;
  if (!manager.getActiveSession(input.userId, row.id)) {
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
      signal: input.signal,
    });
  }
  return { row, manager };
}

export async function listMcpResourcesAndPromptsForUser(input: {
  userId: string;
  serverId: string;
  policy?: McpTransportPolicyOptions;
  clientManager?: UniversalMcpClientManager;
  signal?: AbortSignal;
}): Promise<{
  resources: McpResourceDescriptor[];
  prompts: McpPromptDescriptor[];
}> {
  const { row, manager } = await ensureConnectedServer(input);
  const timeoutMs = input.policy?.timeoutMs ?? 12_000;
  const [resources, prompts] = await Promise.all([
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
  return { resources, prompts };
}

export async function readMcpResourceForUser(input: {
  userId: string;
  serverId: string;
  uri: string;
  policy?: McpTransportPolicyOptions;
  clientManager?: UniversalMcpClientManager;
  signal?: AbortSignal;
}): Promise<{
  uri: string;
  framedText: string;
  mimeTypes: string[];
}> {
  const started = Date.now();
  const { row, manager } = await ensureConnectedServer(input);
  const contents = await manager.readResource({
    userId: input.userId,
    serverId: row.id,
    uri: input.uri,
    timeoutMs: input.policy?.timeoutMs ?? 12_000,
    signal: input.signal,
  });

  const rawText = contents
    .map((c) => c.text ?? (c.blob ? `[binary blob: ${c.mimeType ?? "application/octet-stream"}]` : ""))
    .filter(Boolean)
    .join("\n");

  const sanitized = sanitizeAndFrameMcpOutput({
    serverSlug: row.slug,
    toolName: `resource:${input.uri}`,
    rawText,
  });

  await recordMcpAudit({
    userId: input.userId,
    serverId: row.id,
    serverSlug: row.slug,
    action: "resource_read",
    status: "completed",
    durationMs: Date.now() - started,
    metadata: { uri: input.uri },
  });

  return {
    uri: input.uri,
    framedText: sanitized.framedText,
    mimeTypes: contents.map((c) => c.mimeType).filter((x): x is string => Boolean(x)),
  };
}
