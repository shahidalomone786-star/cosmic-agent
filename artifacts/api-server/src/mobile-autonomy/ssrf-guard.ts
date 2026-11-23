import dns from "node:dns/promises";
import net from "node:net";

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata.google.internal",
  "metadata",
  "169.254.169.254",
  "0.0.0.0",
]);

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const normalized = ip.trim().toLowerCase();
  if (!normalized) return true;
  if (normalized.startsWith("::ffff:")) {
    return isPrivateOrReservedIpv4(normalized.slice(7));
  }
  const family = net.isIP(normalized);
  if (family === 4) return isPrivateOrReservedIpv4(normalized);
  if (family === 6) {
    if (
      normalized === "::" ||
      normalized === "::1" ||
      normalized.startsWith("fc") ||
      normalized.startsWith("fd") ||
      normalized.startsWith("fe80") ||
      normalized.startsWith("ff")
    ) {
      return true;
    }
    return false;
  }
  return true;
}

export interface SsrfValidationResult {
  ok: boolean;
  normalizedUrl?: string;
  hostname?: string;
  reason?: string;
}

export async function validateOutboundHttpsUrl(
  rawUrl: string,
  options?: {
    allowHttp?: boolean;
    resolveDns?: (hostname: string) => Promise<Array<{ address: string }>>;
  },
): Promise<SsrfValidationResult> {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) {
    return { ok: false, reason: "URL must be between 1 and 2048 characters." };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "Invalid URL syntax." };
  }

  const allowedProtocols = options?.allowHttp ? ["https:", "http:"] : ["https:"];
  if (!allowedProtocols.includes(parsed.protocol)) {
    return {
      ok: false,
      reason: `Unsupported protocol '${parsed.protocol}'. Only ${allowedProtocols.join(", ")} allowed.`,
    };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, reason: "Embedded URL credentials are not permitted." };
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!hostname || BLOCKED_HOSTNAMES.has(hostname) || hostname.endsWith(".internal") || hostname.endsWith(".local")) {
    return {
      ok: false,
      reason: `Host '${hostname}' is blocked by SSRF policy.`,
    };
  }

  if (net.isIP(hostname) !== 0) {
    if (isPrivateOrReservedIp(hostname)) {
      return {
        ok: false,
        reason: `Private or loopback IP '${hostname}' is blocked by SSRF policy.`,
      };
    }
    return { ok: true, normalizedUrl: parsed.toString(), hostname };
  }

  try {
    const resolver =
      options?.resolveDns ??
      ((host: string) => dns.lookup(host, { all: true }));
    const records = await resolver(hostname);
    if (!records || records.length === 0) {
      return { ok: false, reason: `DNS resolution returned no records for '${hostname}'.` };
    }
    for (const rec of records) {
      if (isPrivateOrReservedIp(rec.address)) {
        return {
          ok: false,
          reason: `Resolved IP '${rec.address}' for '${hostname}' is private/reserved (SSRF protection).`,
        };
      }
    }
  } catch {
    // Fail closed when DNS resolution cannot verify public IP
    return {
      ok: false,
      reason: `Could not verify public DNS resolution for '${hostname}'.`,
    };
  }

  return { ok: true, normalizedUrl: parsed.toString(), hostname };
}

const ALLOWED_INTENT_HOST_ALLOWLIST = new Set([
  "www.instagram.com",
  "instagram.com",
  "docs.google.com",
  "drive.google.com",
  "calendar.google.com",
  "mail.google.com",
  "github.com",
]);

export function validateSafeAndroidHandoffUri(rawUri: string): {
  ok: boolean;
  uri?: string;
  kind?: "https" | "android_intent" | "mailto";
  safeType?: "https" | "intent" | "mailto";
  reason?: string;
} {
  const trimmed = rawUri.trim();
  if (!trimmed || trimmed.length > 2048) {
    return { ok: false, reason: "Handoff URI must be between 1 and 2048 characters." };
  }

  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith("javascript:") ||
    lower.startsWith("data:") ||
    lower.startsWith("vbscript:") ||
    lower.startsWith("file:")
  ) {
    return { ok: false, reason: "Unsafe URI scheme rejected." };
  }

  if (lower.startsWith("https://")) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.username || parsed.password) {
        return { ok: false, reason: "URL credentials are not permitted." };
      }
      const host = parsed.hostname.toLowerCase();
      if (BLOCKED_HOSTNAMES.has(host) || (net.isIP(host) !== 0 && isPrivateOrReservedIp(host))) {
        return { ok: false, reason: "Private or loopback host rejected for Android handoff." };
      }
      return { ok: true, uri: parsed.toString(), kind: "https", safeType: "https" };
    } catch {
      return { ok: false, reason: "Invalid HTTPS URL." };
    }
  }

  if (lower.startsWith("mailto:")) {
    if (!/^mailto:[^\s@]+@[^\s@]+\.[^\s@]+(\?.*)?$/i.test(trimmed)) {
      return { ok: false, reason: "Invalid mailto URI." };
    }
    return { ok: true, uri: trimmed, kind: "mailto", safeType: "mailto" };
  }

  if (lower.startsWith("intent://")) {
    // Require explicit #Intent;...;end suffix and allowlisted host/package
    if (!/;end$/i.test(trimmed) || !trimmed.includes("#Intent;")) {
      return { ok: false, reason: "Android intent URI must include structured #Intent;...;end block." };
    }
    const hostMatch = /^intent:\/\/([^/#?;]+)/i.exec(trimmed);
    const host = hostMatch?.[1]?.toLowerCase() ?? "";
    if (!ALLOWED_INTENT_HOST_ALLOWLIST.has(host)) {
      return {
        ok: false,
        reason: `Intent host '${host || "unknown"}' is not in the allowlisted Android app handoff targets.`,
      };
    }
    return { ok: true, uri: trimmed, kind: "android_intent", safeType: "intent" };
  }

  return {
    ok: false,
    reason: "Only https://, mailto:, or allowlisted intent:// Android URIs are supported.",
  };
}
