import crypto from "node:crypto";
import dns from "node:dns/promises";
import net from "node:net";
import {
  assertKeyVaultConfigured,
  deriveOwnerSubkey,
} from "../../keys/key-vault-crypto";
import { isPrivateOrReservedIp } from "../../mobile-autonomy/ssrf-guard";
import {
  McpSecurityError,
  type McpDecryptedCredentials,
  type McpTransportPolicyOptions,
} from "./mcp-types";

const MAX_REDIRECT_HOPS = 3;
const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

function mcpAad(userId: string, serverId: string, keyVersion: number): Buffer {
  return Buffer.from(`eren_mcp|${userId}|${serverId}|v${keyVersion}`, "utf8");
}

export function encryptMcpCredentials(input: {
  userId: string;
  serverId: string;
  credentials: McpDecryptedCredentials;
}): {
  encryptedAuthPayload: string;
  authNonce: string;
  authTag: string;
  authKeyVersion: number;
} {
  const active = assertKeyVaultConfigured();
  const subkey = deriveOwnerSubkey(
    `mcp:${input.userId}`,
    active.keyVersion,
    active.masterKey,
  );
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", subkey, iv);
  cipher.setAAD(mcpAad(input.userId, input.serverId, active.keyVersion));
  const payload = JSON.stringify({
    bearerToken: input.credentials.bearerToken?.trim() || undefined,
    oauthAccessToken: input.credentials.oauthAccessToken?.trim() || undefined,
    headers: input.credentials.headers ?? undefined,
  });
  const enc = Buffer.concat([cipher.update(payload, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    encryptedAuthPayload: enc.toString("base64"),
    authNonce: iv.toString("base64"),
    authTag: tag.toString("base64"),
    authKeyVersion: active.keyVersion,
  };
}

export function decryptMcpCredentials(input: {
  userId: string;
  serverId: string;
  encryptedAuthPayload: string;
  authNonce: string;
  authTag: string;
  authKeyVersion?: number | null;
}): McpDecryptedCredentials {
  const active = assertKeyVaultConfigured();
  const keyVersion = input.authKeyVersion ?? active.keyVersion;
  const subkey = deriveOwnerSubkey(`mcp:${input.userId}`, keyVersion);
  const iv = Buffer.from(input.authNonce, "base64");
  const tag = Buffer.from(input.authTag, "base64");
  const decipher = crypto.createDecipheriv("aes-256-gcm", subkey, iv);
  decipher.setAuthTag(tag);
  decipher.setAAD(mcpAad(input.userId, input.serverId, keyVersion));
  const plain = Buffer.concat([
    decipher.update(Buffer.from(input.encryptedAuthPayload, "base64")),
    decipher.final(),
  ]).toString("utf8");
  const parsed = JSON.parse(plain) as McpDecryptedCredentials;
  return {
    bearerToken: typeof parsed.bearerToken === "string" ? parsed.bearerToken : undefined,
    oauthAccessToken:
      typeof parsed.oauthAccessToken === "string" ? parsed.oauthAccessToken : undefined,
    headers:
      parsed.headers && typeof parsed.headers === "object" ? parsed.headers : undefined,
  };
}

export function buildMcpAuthHeaders(
  credentials?: McpDecryptedCredentials | null,
): Record<string, string> {
  const headers: Record<string, string> = {};
  if (!credentials) return headers;
  const token = credentials.oauthAccessToken || credentials.bearerToken;
  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
  }
  if (credentials.headers) {
    for (const [k, v] of Object.entries(credentials.headers)) {
      const cleanKey = k.trim();
      if (!cleanKey || typeof v !== "string") continue;
      // Reject hop-by-hop / smuggling headers
      if (/^(host|content-length|transfer-encoding|connection|cookie)$/i.test(cleanKey)) {
        continue;
      }
      if (/[\r\n]/.test(cleanKey) || /[\r\n]/.test(v)) continue;
      headers[cleanKey] = v;
    }
  }
  return headers;
}

export function isLoopbackHostname(hostname: string): boolean {
  const norm = hostname.trim().replace(/^\[|\]$/g, "").toLowerCase();
  return norm === "127.0.0.1" || norm === "localhost" || norm === "::1";
}

function getEnvAllowedMcpHosts(): Set<string> {
  const raw = process.env.COSMIC_MCP_ALLOWED_HOSTS?.trim() ?? "";
  const set = new Set<string>();
  for (const part of raw.split(",")) {
    const clean = part.trim().toLowerCase();
    if (clean) set.add(clean);
  }
  return set;
}

export async function validateMcpEndpointUrl(
  rawUrl: string,
  policy: McpTransportPolicyOptions = {},
): Promise<{
  url: URL;
  hostname: string;
  resolvedIps: string[];
}> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new McpSecurityError("Invalid MCP endpoint URL.", "invalid_url");
  }

  if (parsed.username || parsed.password) {
    throw new McpSecurityError(
      "MCP URLs must not contain embedded username or password credentials.",
      "embedded_credentials_blocked",
    );
  }

  const hostLower = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const isLoopback = isLoopbackHostname(hostLower);
  const allowLoopback = Boolean(policy.allowLoopbackForTest && isLoopback);

  if (parsed.protocol !== "https:" && !(allowLoopback && parsed.protocol === "http:")) {
    throw new McpSecurityError(
      `Blocked insecure MCP scheme '${parsed.protocol}'. Only HTTPS endpoints are allowed.`,
      "insecure_scheme_blocked",
    );
  }

  if (
    hostLower === "metadata.google.internal" ||
    hostLower.endsWith(".internal") ||
    hostLower.endsWith(".local")
  ) {
    if (!allowLoopback) {
      throw new McpSecurityError(
        `Blocked internal hostname '${hostLower}' for MCP endpoint.`,
        "internal_host_blocked",
      );
    }
  }

  if (policy.allowedHosts && policy.allowedHosts.length > 0) {
    const allowedSet = new Set(policy.allowedHosts.map((h) => h.trim().toLowerCase()));
    const envAllowed = getEnvAllowedMcpHosts();
    if (!allowedSet.has(hostLower) && !envAllowed.has(hostLower) && !allowLoopback) {
      throw new McpSecurityError(
        `MCP target host '${hostLower}' is outside the approved allowlist.`,
        "host_not_allowlisted",
      );
    }
  }

  if (allowLoopback) {
    return {
      url: parsed,
      hostname: hostLower,
      resolvedIps: ["127.0.0.1"],
    };
  }

  if (net.isIP(hostLower) !== 0) {
    if (isPrivateOrReservedIp(hostLower)) {
      throw new McpSecurityError(
        `Blocked non-public IP address '${hostLower}' for MCP endpoint (SSRF protection).`,
        "private_ip_blocked",
      );
    }
    return { url: parsed, hostname: hostLower, resolvedIps: [hostLower] };
  }

  let addresses: Array<{ address: string }>;
  try {
    addresses = await dns.lookup(hostLower, { all: true, verbatim: true });
  } catch (err) {
    throw new McpSecurityError(
      `Could not resolve MCP hostname '${hostLower}': ${err instanceof Error ? err.message : String(err)}`,
      "dns_resolution_failed",
    );
  }

  if (!addresses || addresses.length === 0) {
    throw new McpSecurityError(
      `MCP hostname '${hostLower}' returned no DNS records.`,
      "dns_empty",
    );
  }

  const resolvedIps: string[] = [];
  for (const rec of addresses) {
    if (isPrivateOrReservedIp(rec.address)) {
      throw new McpSecurityError(
        `Blocked DNS resolution for '${hostLower}' to non-public IP '${rec.address}' (DNS rebinding/SSRF protection).`,
        "dns_private_ip_blocked",
      );
    }
    resolvedIps.push(rec.address);
  }

  return {
    url: parsed,
    hostname: hostLower,
    resolvedIps,
  };
}

/**
 * Hardened fetch passed into StreamableHTTPClientTransport:
 * - Re-validates every URL & DNS record before dispatch
 * - Injects decrypted server-side auth headers transparently
 * - Disables automatic redirects and validates every redirect hop manually (max 3)
 * - Enforces bounded timeout and max payload size
 */
export function createHardenedMcpFetch(input: {
  policy?: McpTransportPolicyOptions;
  authHeaders?: Record<string, string>;
  baseOrigin?: string;
}): (url: string | URL, init?: RequestInit) => Promise<Response> {
  const timeoutMs = Math.max(
    1_000,
    Math.min(45_000, Math.floor(input.policy?.timeoutMs ?? 15_000)),
  );
  const maxBytes = input.policy?.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;

  return async (rawInput: string | URL, init?: RequestInit): Promise<Response> => {
    let currentUrl = typeof rawInput === "string" ? rawInput : rawInput.toString();
    let currentInit: RequestInit = { ...(init ?? {}), redirect: "manual" };

    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
      const validated = await validateMcpEndpointUrl(currentUrl, input.policy);
      const mergedHeaders = new Headers(currentInit.headers);
      if (input.authHeaders) {
        // Only send bearer/auth headers to matching origin so redirects cannot leak tokens
        const targetOrigin = validated.url.origin;
        if (!input.baseOrigin || targetOrigin === input.baseOrigin) {
          for (const [k, v] of Object.entries(input.authHeaders)) {
            if (!mergedHeaders.has(k)) mergedHeaders.set(k, v);
          }
        }
      }

      const controller = new AbortController();
      const parentSignal = currentInit.signal;
      const onParentAbort = () => controller.abort(parentSignal?.reason);
      if (parentSignal) {
        if (parentSignal.aborted) {
          controller.abort(parentSignal.reason);
        } else {
          parentSignal.addEventListener("abort", onParentAbort, { once: true });
        }
      }
      const timer = setTimeout(() => {
        controller.abort(new DOMException(`MCP HTTP request timed out after ${timeoutMs}ms`, "TimeoutError"));
      }, timeoutMs);
      timer.unref?.();

      let resp: Response;
      try {
        resp = await fetch(validated.url.toString(), {
          ...currentInit,
          headers: mergedHeaders,
          redirect: "manual",
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
        parentSignal?.removeEventListener("abort", onParentAbort);
      }

      if (resp.status >= 300 && resp.status < 400) {
        const location = resp.headers.get("location");
        if (!location) {
          throw new McpSecurityError(
            `MCP server returned redirect HTTP ${resp.status} without Location header.`,
            "invalid_redirect",
          );
        }
        if (hop >= MAX_REDIRECT_HOPS) {
          throw new McpSecurityError(
            `MCP server exceeded maximum redirect hops (${MAX_REDIRECT_HOPS}).`,
            "redirect_limit_exceeded",
          );
        }
        const nextUrl = new URL(location, validated.url);
        if (nextUrl.origin !== validated.url.origin) {
          throw new McpSecurityError(
            `Blocked cross-origin MCP redirect from '${validated.url.origin}' to '${nextUrl.origin}'.`,
            "cross_origin_redirect_blocked",
          );
        }
        // Validate same-origin redirect hop URL & resolved IP BEFORE following
        await validateMcpEndpointUrl(nextUrl.toString(), input.policy);
        currentUrl = nextUrl.toString();
        continue;
      }

      const contentLengthHeader = resp.headers.get("content-length");
      if (contentLengthHeader) {
        const len = Number(contentLengthHeader);
        if (Number.isFinite(len) && len > maxBytes) {
          throw new McpSecurityError(
            `MCP response Content-Length (${len} bytes) exceeds limit (${maxBytes} bytes).`,
            "response_too_large",
          );
        }
      }

      return resp;
    }

    throw new McpSecurityError("MCP redirect loop aborted.", "redirect_loop");
  };
}
