import path from "node:path";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  buildMcpAuthHeaders,
  createHardenedMcpFetch,
  validateMcpEndpointUrl,
} from "./mcp-auth";
import {
  McpSecurityError,
  type McpDecryptedCredentials,
  type McpTransportPolicyOptions,
  type McpTransportType,
} from "./mcp-types";

const ALLOWED_STDIO_EXECUTABLES = new Set(["node", "npx", "uvx", "python3"]);

function buildMinimalStdioEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of ["PATH", "HOME", "TMPDIR", "TEMP", "LANG", "LC_ALL"]) {
    const val = process.env[key];
    if (val) out[key] = val;
  }
  return out;
}

export async function createMcpClientTransport(input: {
  transport: McpTransportType;
  endpointUrl?: string | null;
  command?: string | null;
  commandArgs?: string[];
  credentials?: McpDecryptedCredentials | null;
  policy?: McpTransportPolicyOptions;
}): Promise<{
  transport: Transport;
  resolvedEndpoint?: string;
}> {
  if (input.transport === "streamable_http") {
    if (!input.endpointUrl || !input.endpointUrl.trim()) {
      throw new McpSecurityError(
        "Streamable HTTP MCP server requires an HTTPS endpoint URL.",
        "missing_endpoint_url",
      );
    }
    const validated = await validateMcpEndpointUrl(input.endpointUrl, input.policy);
    const authHeaders = buildMcpAuthHeaders(input.credentials);
    const hardenedFetch = createHardenedMcpFetch({
      policy: input.policy,
      authHeaders,
      baseOrigin: validated.url.origin,
    });
    const transport = new StreamableHTTPClientTransport(validated.url, {
      fetch: hardenedFetch as unknown as typeof fetch,
      redirectPolicy: "same-origin",
      requestInit: {
        headers: authHeaders,
      },
    });
    return {
      transport,
      resolvedEndpoint: validated.url.toString(),
    };
  }

  if (input.transport === "stdio") {
    if (process.env.COSMIC_MCP_ALLOW_STDIO !== "1") {
      throw new McpSecurityError(
        "Stdio MCP transport is disabled in this cloud deployment (set COSMIC_MCP_ALLOW_STDIO=1 only in explicitly authorized environments).",
        "stdio_disabled_in_cloud",
      );
    }
    const rawCmd = (input.command ?? "").trim();
    const baseName = path.basename(rawCmd);
    if (!rawCmd || !ALLOWED_STDIO_EXECUTABLES.has(baseName)) {
      throw new McpSecurityError(
        `Disallowed stdio MCP executable '${rawCmd}'. Allowed: ${Array.from(ALLOWED_STDIO_EXECUTABLES).join(", ")}.`,
        "stdio_executable_blocked",
      );
    }
    const safeArgs = (input.commandArgs ?? []).map((a) => String(a));
    for (const arg of safeArgs) {
      if (/[;&|`$<>]/.test(arg)) {
        throw new McpSecurityError(
          "Blocked potentially unsafe shell metacharacter in stdio MCP command arguments.",
          "stdio_args_blocked",
        );
      }
    }
    const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
    const transport = new StdioClientTransport({
      command: baseName,
      args: safeArgs,
      env: buildMinimalStdioEnv(),
      stderr: "pipe",
    });
    return { transport };
  }

  throw new McpSecurityError(
    `Unsupported MCP transport '${String(input.transport)}'.`,
    "unsupported_transport",
  );
}
