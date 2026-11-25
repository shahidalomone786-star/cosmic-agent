import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { createMcpClientTransport } from "./mcp-transport";
import {
  McpUnavailableError,
  type McpDecryptedCredentials,
  type McpPromptDescriptor,
  type McpResourceDescriptor,
  type McpTransportPolicyOptions,
  type McpTransportType,
} from "./mcp-types";

export interface ManagedMcpSession {
  key: string;
  userId: string;
  serverId: string;
  client: Client;
  transport: Transport;
  connectedAt: string;
  serverVersion: string | null;
  capabilities: Record<string, unknown>;
}

const DEFAULT_TIMEOUT_MS = 15_000;

async function withTimeoutAndAbort<T>(
  op: (signal: AbortSignal) => Promise<T>,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  externalSignal?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  const boundedMs = Math.max(500, Math.min(45_000, Math.floor(timeoutMs)));
  let timer: ReturnType<typeof setTimeout> | undefined;

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason ?? new DOMException("MCP operation cancelled.", "AbortError"));
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      throw externalSignal.reason instanceof Error
        ? externalSignal.reason
        : new DOMException("MCP operation cancelled.", "AbortError");
    }
    externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }

  const abortPromise = new Promise<never>((_, reject) => {
    controller.signal.addEventListener(
      "abort",
      () => {
        const reason = controller.signal.reason;
        reject(
          reason instanceof Error
            ? reason
            : new DOMException("MCP operation aborted or timed out.", "AbortError"),
        );
      },
      { once: true },
    );
  });

  timer = setTimeout(() => {
    controller.abort(new DOMException(`MCP call timed out after ${boundedMs}ms.`, "TimeoutError"));
  }, boundedMs);
  timer.unref?.();

  try {
    return await Promise.race([op(controller.signal), abortPromise]);
  } finally {
    if (timer) clearTimeout(timer);
    externalSignal?.removeEventListener("abort", onExternalAbort);
  }
}

export class UniversalMcpClientManager {
  private readonly sessions = new Map<string, ManagedMcpSession>();

  private sessionKey(userId: string, serverId: string): string {
    return `${userId}:${serverId}`;
  }

  getActiveSession(userId: string, serverId: string): ManagedMcpSession | undefined {
    return this.sessions.get(this.sessionKey(userId, serverId));
  }

  async connect(input: {
    userId: string;
    serverId: string;
    transport: McpTransportType;
    endpointUrl?: string | null;
    command?: string | null;
    commandArgs?: string[];
    credentials?: McpDecryptedCredentials | null;
    policy?: McpTransportPolicyOptions;
    signal?: AbortSignal;
  }): Promise<ManagedMcpSession> {
    const key = this.sessionKey(input.userId, input.serverId);
    await this.disconnect(input.userId, input.serverId).catch(() => undefined);

    const { transport } = await createMcpClientTransport({
      transport: input.transport,
      endpointUrl: input.endpointUrl,
      command: input.command,
      commandArgs: input.commandArgs,
      credentials: input.credentials,
      policy: input.policy,
    });

    const client = new Client(
      {
        name: "cosmic-eren-universal-mcp",
        version: "1.0.0",
      },
      {
        capabilities: {},
      },
    );

    const timeoutMs = input.policy?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    try {
      await withTimeoutAndAbort(
        (sig) => client.connect(transport, { signal: sig, timeout: timeoutMs }),
        timeoutMs,
        input.signal,
      );
    } catch (err) {
      await transport.close().catch(() => undefined);
      if (err instanceof DOMException && err.name === "AbortError") {
        throw err;
      }
      throw new McpUnavailableError(
        err instanceof Error ? err.message : String(err),
      );
    }

    const versionInfo = client.getServerVersion();
    const caps = (client.getServerCapabilities() ?? {}) as Record<string, unknown>;
    const session: ManagedMcpSession = {
      key,
      userId: input.userId,
      serverId: input.serverId,
      client,
      transport,
      connectedAt: new Date().toISOString(),
      serverVersion: versionInfo?.version
        ? `${versionInfo.name ?? "mcp"}@${versionInfo.version}`
        : versionInfo?.name ?? null,
      capabilities: caps,
    };

    transport.onclose = () => {
      if (this.sessions.get(key) === session) {
        this.sessions.delete(key);
      }
    };

    this.sessions.set(key, session);
    return session;
  }

  async disconnect(userId: string, serverId: string): Promise<void> {
    const key = this.sessionKey(userId, serverId);
    const existing = this.sessions.get(key);
    this.sessions.delete(key);
    if (!existing) return;
    await existing.client.close().catch(() => undefined);
    await existing.transport.close().catch(() => undefined);
  }

  async closeAllForUser(userId: string): Promise<void> {
    for (const [key, sess] of this.sessions.entries()) {
      if (sess.userId === userId) {
        this.sessions.delete(key);
        await sess.client.close().catch(() => undefined);
        await sess.transport.close().catch(() => undefined);
      }
    }
  }

  async listTools(input: {
    userId: string;
    serverId: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<
    Array<{
      name: string;
      title?: string;
      description?: string;
      inputSchema: Record<string, unknown>;
      annotations?: Record<string, unknown>;
    }>
  > {
    const sess = this.getActiveSession(input.userId, input.serverId);
    if (!sess) {
      throw new McpUnavailableError("MCP server session is not connected.");
    }
    const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const res = await withTimeoutAndAbort(
      (sig) => sess.client.listTools(undefined, { signal: sig, timeout: timeoutMs }),
      timeoutMs,
      input.signal,
    );
    return (res.tools ?? []).map((t) => ({
      name: t.name,
      title: t.title,
      description: t.description,
      inputSchema: (t.inputSchema ?? { type: "object" }) as Record<string, unknown>,
      annotations: (t.annotations ?? {}) as Record<string, unknown>,
    }));
  }

  async callTool(input: {
    userId: string;
    serverId: string;
    toolName: string;
    arguments: Record<string, unknown>;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<{
    isError: boolean;
    content: Array<Record<string, unknown>>;
    structuredContent: Record<string, unknown> | null;
  }> {
    const sess = this.getActiveSession(input.userId, input.serverId);
    if (!sess) {
      throw new McpUnavailableError("MCP server session is not connected.");
    }
    const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const res = await withTimeoutAndAbort(
      (sig) =>
        sess.client.callTool(
          {
            name: input.toolName,
            arguments: input.arguments,
          },
          undefined,
          { signal: sig, timeout: timeoutMs },
        ),
      timeoutMs,
      input.signal,
    );
    const content = Array.isArray((res as { content?: unknown }).content)
      ? ((res as { content: Array<Record<string, unknown>> }).content)
      : [];
    const structuredContent =
      (res as { structuredContent?: unknown }).structuredContent &&
      typeof (res as { structuredContent?: unknown }).structuredContent === "object"
        ? ((res as { structuredContent: Record<string, unknown> }).structuredContent)
        : null;
    return {
      isError: Boolean((res as { isError?: boolean }).isError),
      content,
      structuredContent,
    };
  }

  async listResources(input: {
    userId: string;
    serverId: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<McpResourceDescriptor[]> {
    const sess = this.getActiveSession(input.userId, input.serverId);
    if (!sess) return [];
    const caps = sess.capabilities;
    if (!caps || !caps.resources) return [];
    const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const res = await withTimeoutAndAbort(
      (sig) => sess.client.listResources(undefined, { signal: sig, timeout: timeoutMs }),
      timeoutMs,
      input.signal,
    ).catch(() => ({ resources: [] }));
    return (res.resources ?? []).map((r) => ({
      uri: r.uri,
      name: r.name,
      title: r.title,
      description: r.description,
      mimeType: r.mimeType,
    }));
  }

  async readResource(input: {
    userId: string;
    serverId: string;
    uri: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<Array<{ uri: string; text?: string; blob?: string; mimeType?: string }>> {
    const sess = this.getActiveSession(input.userId, input.serverId);
    if (!sess) {
      throw new McpUnavailableError("MCP server session is not connected.");
    }
    const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const res = await withTimeoutAndAbort(
      (sig) => sess.client.readResource({ uri: input.uri }, { signal: sig, timeout: timeoutMs }),
      timeoutMs,
      input.signal,
    );
    return (res.contents ?? []).map((c) => ({
      uri: c.uri,
      text: "text" in c ? c.text : undefined,
      blob: "blob" in c ? c.blob : undefined,
      mimeType: c.mimeType,
    }));
  }

  async listPrompts(input: {
    userId: string;
    serverId: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<McpPromptDescriptor[]> {
    const sess = this.getActiveSession(input.userId, input.serverId);
    if (!sess) return [];
    const caps = sess.capabilities;
    if (!caps || !caps.prompts) return [];
    const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const res = await withTimeoutAndAbort(
      (sig) => sess.client.listPrompts(undefined, { signal: sig, timeout: timeoutMs }),
      timeoutMs,
      input.signal,
    ).catch(() => ({ prompts: [] }));
    return (res.prompts ?? []).map((p) => ({
      name: p.name,
      title: p.title,
      description: p.description,
      arguments: p.arguments,
    }));
  }

  async getPrompt(input: {
    userId: string;
    serverId: string;
    name: string;
    arguments?: Record<string, string>;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<{ description?: string; messages: Array<Record<string, unknown>> }> {
    const sess = this.getActiveSession(input.userId, input.serverId);
    if (!sess) {
      throw new McpUnavailableError("MCP server session is not connected.");
    }
    const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const res = await withTimeoutAndAbort(
      (sig) =>
        sess.client.getPrompt(
          { name: input.name, arguments: input.arguments },
          { signal: sig, timeout: timeoutMs },
        ),
      timeoutMs,
      input.signal,
    );
    return {
      description: res.description,
      messages: (res.messages ?? []) as Array<Record<string, unknown>>,
    };
  }

  async ping(input: {
    userId: string;
    serverId: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
    const sess = this.getActiveSession(input.userId, input.serverId);
    if (!sess) {
      return { ok: false, latencyMs: 0, error: "MCP server session is not connected." };
    }
    const started = Date.now();
    try {
      await withTimeoutAndAbort(
        (sig) => sess.client.ping({ signal: sig, timeout: input.timeoutMs ?? 8_000 }),
        input.timeoutMs ?? 8_000,
        input.signal,
      );
      return { ok: true, latencyMs: Math.max(1, Date.now() - started) };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Math.max(0, Date.now() - started),
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}

export const defaultMcpClientManager = new UniversalMcpClientManager();
