import { createHash } from "node:crypto";
import dns from "node:dns/promises";
import { promises as fs } from "node:fs";
import * as https from "node:https";
import net from "node:net";
import path from "node:path";
import { redactIndependentAgentText } from "../independent-agent/security";
import { redactSecrets } from "../lib/redact-secrets";
import { assertWorkspacePath, ensureWorkspace } from "../workspace/local-workspace";
import type { ErenChangedFile, ErenSessionState } from "./eren-types";

export const EREN_WEB_FETCH_MAX_BYTES = 1_048_576; // 1 MB
export const EREN_WEB_FETCH_TIMEOUT_MS = 10_000;
export const EREN_WEB_SEARCH_TIMEOUT_MS = 12_000;
export const EREN_WEB_SEARCH_MAX_BYTES = 1_048_576; // 1 MB
export const EREN_MAX_DOWNLOAD_FILE_CALLS = 10;
export const EREN_DOWNLOAD_FILE_MAX_BYTES = 10 * 1024 * 1024; // 10 MB
export const EREN_DOWNLOAD_FILE_TIMEOUT_MS = 20_000;

const BLOCKED_WORKSPACE_PATHS =
  /(^|\/)(\.git|node_modules|\.env(?:\..*)?|secrets?|credentials?)(\/|$)|(^|\/).*?\.(pem|key|p12|pfx|crt|p8|jks|keystore)$/i;
const PROTECTED_AUTH_PATHS = /(^|\/)(authStore|AuthContext)\.(ts|tsx|js|jsx)$/;
const DISALLOWED_DOWNLOAD_EXTENSIONS = /\.(exe|dll|so|dylib|bat|cmd|msi|com|scr|vbs|ps1)$/i;
const RASTER_IMAGE_EXTENSIONS = /\.(png|jpe?g|gif|webp|ico|avif|bmp)$/i;

// ============================================================================
// SSRF & Public IP / DNS Validation (shared by web_fetch, web_search, download_file)
// ============================================================================
function ipv4ToInt(ip: string): number {
  const parts = ip.split(".").map((p) => Number.parseInt(p, 10));
  return (((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3]) >>> 0;
}

export function isPublicIpv4(ip: string): boolean {
  if (net.isIPv4(ip) === false) return false;
  const n = ipv4ToInt(ip);
  const inRange = (cidrBase: string, prefixLen: number) => {
    const mask = prefixLen === 0 ? 0 : (~((1 << (32 - prefixLen)) - 1)) >>> 0;
    return (n & mask) === (ipv4ToInt(cidrBase) & mask);
  };
  if (inRange("0.0.0.0", 8)) return false; // Unspecified
  if (inRange("10.0.0.0", 8)) return false; // RFC1918
  if (inRange("100.64.0.0", 10)) return false; // CGNAT
  if (inRange("127.0.0.0", 8)) return false; // Loopback
  if (inRange("169.254.0.0", 16)) return false; // Link-local & cloud metadata (169.254.169.254)
  if (inRange("172.16.0.0", 12)) return false; // RFC1918
  if (inRange("192.0.0.0", 24)) return false; // IETF
  if (inRange("192.0.2.0", 24)) return false; // TEST-NET-1
  if (inRange("192.168.0.0", 16)) return false; // RFC1918
  if (inRange("198.18.0.0", 15)) return false; // Benchmark
  if (inRange("198.51.100.0", 24)) return false; // TEST-NET-2
  if (inRange("203.0.113.0", 24)) return false; // TEST-NET-3
  if (inRange("224.0.0.0", 4)) return false; // Multicast
  if (inRange("240.0.0.0", 4)) return false; // Reserved / Broadcast
  return true;
}

export function isPublicIpAddress(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/%.+$/, "");
  const version = net.isIP(ip);
  if (version === 4) return isPublicIpv4(ip);
  if (version !== 6) return false;

  if (ip === "::" || ip === "::1") return false; // Unspecified or loopback
  if (ip.startsWith("::ffff:")) {
    const mapped = ip.slice(7);
    if (net.isIPv4(mapped)) return isPublicIpv4(mapped);
  }
  const firstHextet = Number.parseInt(ip.split(":")[0] || "0", 16);
  if ((firstHextet & 0xfe00) === 0xfc00) return false; // Unique local fc00::/7
  if ((firstHextet & 0xffc0) === 0xfe80) return false; // Link-local fe80::/10
  if ((firstHextet & 0xff00) === 0xff00) return false; // Multicast ff00::/8
  if (ip.startsWith("2001:db8:")) return false; // Documentation
  if (ip === "::ffff:0:0" || ip.startsWith("64:ff9b::")) return false; // NAT64 local
  return true;
}

export function decodeHtmlEntities(text: string): string {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : "";
    });
}

export function stripHtmlToText(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<(script|style|noscript|svg|template)\b[\s\S]*?<\/\1>/gi, " ")
      .replace(/<\/(p|div|li|tr|h[1-6]|section|article|br|header|footer)>/gi, "\n")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export interface HttpsGetResponse {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  truncatedByBytes: boolean;
}

export interface WebFetchHooks {
  lookupAll?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
  performHttpsGet?: (input: {
    url: URL;
    pinnedAddress: { address: string; family: number };
    timeoutMs: number;
    maxBytes: number;
    headers?: Record<string, string>;
    method?: "GET" | "POST";
    requestBody?: string;
    signal?: AbortSignal;
  }) => Promise<HttpsGetResponse>;
}

export async function resolveAndValidatePublicHost(
  urlObj: URL,
  lookupAll?: WebFetchHooks["lookupAll"],
  toolLabel = "web_fetch",
): Promise<{ address: string; family: number }> {
  if (urlObj.protocol !== "https:") {
    throw new Error(
      `${toolLabel} rejected non-https URL protocol '${urlObj.protocol}'. Only public https:// URLs are allowed.`,
    );
  }
  if (urlObj.username || urlObj.password) {
    throw new Error(`${toolLabel} rejects URLs with embedded credentials.`);
  }
  const hostname = urlObj.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    !hostname ||
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal")
  ) {
    throw new Error(`${toolLabel} blocked private or local hostname '${hostname}'.`);
  }

  if (net.isIP(hostname)) {
    if (!isPublicIpAddress(hostname)) {
      throw new Error(`${toolLabel} blocked non-public IP address '${hostname}'.`);
    }
    return { address: hostname, family: net.isIPv6(hostname) ? 6 : 4 };
  }

  const records = lookupAll
    ? await lookupAll(hostname)
    : await dns.lookup(hostname, { all: true, verbatim: true });
  if (!records || records.length === 0) {
    throw new Error(`${toolLabel} DNS resolution returned no addresses for '${hostname}'.`);
  }
  for (const rec of records) {
    if (!isPublicIpAddress(rec.address)) {
      throw new Error(
        `${toolLabel} SSRF protection blocked '${hostname}': resolved to non-public IP '${rec.address}'.`,
      );
    }
  }
  return { address: records[0].address, family: records[0].family };
}

export function defaultPerformHttpsGet(input: {
  url: URL;
  pinnedAddress: { address: string; family: number };
  timeoutMs: number;
  maxBytes: number;
  headers?: Record<string, string>;
  method?: "GET" | "POST";
  requestBody?: string;
  signal?: AbortSignal;
  toolLabel?: string;
}): Promise<HttpsGetResponse> {
  const toolLabel = input.toolLabel ?? "web_fetch";
  const method = input.method ?? "GET";
  const bodyBuf =
    method === "POST" && typeof input.requestBody === "string"
      ? Buffer.from(input.requestBody, "utf8")
      : null;

  return new Promise((resolve, reject) => {
    const reqHeaders: Record<string, string> = {
      "User-Agent": "CosmicAgent-Eren/1.0 (https://cosmicagent.dev)",
      Accept: "text/html, text/plain, application/json, application/xml;q=0.9, */*;q=0.8",
      ...input.headers,
    };
    if (bodyBuf) {
      reqHeaders["Content-Length"] = String(bodyBuf.byteLength);
    }

    const req = https.request(
      {
        protocol: "https:",
        hostname: input.url.hostname,
        port: input.url.port ? Number(input.url.port) : 443,
        path: `${input.url.pathname}${input.url.search}`,
        method,
        servername: net.isIP(input.url.hostname) ? undefined : input.url.hostname,
        headers: reqHeaders,
        lookup: (_hostname, opts, cb) => {
          if (opts && typeof opts === "object" && (opts as { all?: boolean }).all) {
            (
              cb as unknown as (
                err: NodeJS.ErrnoException | null,
                addresses: Array<{ address: string; family: number }>,
              ) => void
            )(null, [
              {
                address: input.pinnedAddress.address,
                family: input.pinnedAddress.family,
              },
            ]);
            return;
          }
          cb(null, input.pinnedAddress.address, input.pinnedAddress.family);
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        let truncatedByBytes = false;
        let settled = false;

        res.on("data", (chunk: Buffer) => {
          const remaining = input.maxBytes - totalBytes;
          if (remaining <= 0) {
            truncatedByBytes = true;
            res.destroy();
            return;
          }
          if (chunk.length > remaining) {
            chunks.push(chunk.subarray(0, remaining));
            totalBytes += remaining;
            truncatedByBytes = true;
            res.destroy();
          } else {
            chunks.push(chunk);
            totalBytes += chunk.length;
          }
        });

        const finish = () => {
          if (settled) return;
          settled = true;
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
            truncatedByBytes,
          });
        };

        res.once("end", finish);
        res.once("close", finish);
        res.once("error", (err) => {
          if (settled) return;
          settled = true;
          reject(err);
        });
      },
    );

    const timer = setTimeout(() => {
      req.destroy(new Error(`${toolLabel} timed out after ${input.timeoutMs}ms.`));
    }, input.timeoutMs);
    timer.unref();

    const onAbort = () => req.destroy(new DOMException("Aborted", "AbortError"));
    if (input.signal?.aborted) {
      clearTimeout(timer);
      req.destroy(new DOMException("Aborted", "AbortError"));
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    input.signal?.addEventListener("abort", onAbort, { once: true });

    req.once("error", (err) => {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
      reject(err);
    });
    req.once("close", () => {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
    });

    if (bodyBuf) {
      req.write(bodyBuf);
    }
    req.end();
  });
}

export async function performPublicHttpsRequest(input: {
  url: string;
  maxBytes: number;
  timeoutMs: number;
  maxRedirects?: number;
  headers?: Record<string, string>;
  method?: "GET" | "POST";
  requestBody?: string;
  signal?: AbortSignal;
  hooks?: WebFetchHooks;
  toolLabel?: string;
}): Promise<HttpsGetResponse & { finalUrl: string }> {
  const toolLabel = input.toolLabel ?? "web_fetch";
  let currentUrl: URL;
  try {
    currentUrl = new URL(input.url);
  } catch {
    throw new Error(`Invalid URL '${input.url}'.`);
  }

  const deadline = Date.now() + input.timeoutMs;
  const maxRedirects = input.maxRedirects ?? 5;
  const doGet = input.hooks?.performHttpsGet ?? defaultPerformHttpsGet;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const pinnedAddress = await resolveAndValidatePublicHost(
      currentUrl,
      input.hooks?.lookupAll,
      toolLabel,
    );
    const remainingMs = Math.max(500, deadline - Date.now());
    const resp = await doGet({
      url: currentUrl,
      pinnedAddress,
      timeoutMs: remainingMs,
      maxBytes: input.maxBytes,
      headers: input.headers,
      method: hop === 0 ? input.method ?? "GET" : "GET",
      requestBody: hop === 0 ? input.requestBody : undefined,
      signal: input.signal,
    });

    if (resp.statusCode >= 300 && resp.statusCode < 400 && resp.headers.location) {
      const locHeader = Array.isArray(resp.headers.location)
        ? resp.headers.location[0]
        : resp.headers.location;
      if (!locHeader) {
        return { ...resp, finalUrl: currentUrl.toString() };
      }
      currentUrl = new URL(locHeader, currentUrl);
      continue;
    }

    return { ...resp, finalUrl: currentUrl.toString() };
  }

  throw new Error(`${toolLabel} exceeded maximum redirect hops (${maxRedirects}).`);
}

// ============================================================================
// Live Web Search Engine (Brave / Serper / Bing RSS / DuckDuckGo / Wikimedia / Wikipedia)
// ============================================================================
export type WebSearchType = "web" | "images";

export type WebSearchProviderName =
  | "brave"
  | "serper"
  | "bing_rss"
  | "duckduckgo_html"
  | "duckduckgo_instant"
  | "wikimedia_commons"
  | "wikipedia";

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
  displayUrl?: string;
  imageUrl?: string;
  mimeType?: string;
  width?: number;
  height?: number;
  byteSize?: number;
}

export interface LiveWebSearchResponse {
  ok: boolean;
  query: string;
  searchType: WebSearchType;
  provider: WebSearchProviderName;
  results: WebSearchResultItem[];
  resultCount: number;
  sources: Array<{ title: string; url: string }>;
  answer: string;
  untrustedExternalData: true;
}

function sanitizeSearchText(text: string, maxLen = 400): string {
  const cleaned = redactSecrets(redactIndependentAgentText(text))
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function unwrapSearchRedirectUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  try {
    const parsed = new URL(trimmed);
    // DuckDuckGo redirect wrapper: //duckduckgo.com/l/?uddg=https%3A%2F%2F...
    if (parsed.hostname.includes("duckduckgo.com") && parsed.searchParams.has("uddg")) {
      const decoded = parsed.searchParams.get("uddg");
      if (decoded && /^https?:\/\//i.test(decoded)) {
        return decoded;
      }
    }
    // Bing click-tracking redirect wrapper: https://www.bing.com/ck/a?...&u=a1<base64>
    if (parsed.hostname.includes("bing.com") && parsed.pathname.startsWith("/ck/a")) {
      const u = parsed.searchParams.get("u");
      if (u && u.startsWith("a1")) {
        const b64 = u.slice(2).replace(/-/g, "+").replace(/_/g, "/");
        const decoded = Buffer.from(b64, "base64").toString("utf8");
        if (/^https?:\/\//i.test(decoded)) {
          return decoded;
        }
      }
    }
  } catch {
    // keep raw
  }
  return trimmed;
}

export function parseBingRssXml(xml: string, maxResults: number): WebSearchResultItem[] {
  const items: WebSearchResultItem[] = [];
  const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
  let match: RegExpExecArray | null;
  while ((match = itemRegex.exec(xml)) !== null && items.length < maxResults) {
    const block = match[1] ?? "";
    const rawTitle = /<title>([\s\S]*?)<\/title>/i.exec(block)?.[1] ?? "";
    const rawLink = /<link>([\s\S]*?)<\/link>/i.exec(block)?.[1] ?? "";
    const rawDesc = /<description>([\s\S]*?)<\/description>/i.exec(block)?.[1] ?? "";

    const title = sanitizeSearchText(decodeHtmlEntities(rawTitle), 180);
    const url = unwrapSearchRedirectUrl(decodeHtmlEntities(rawLink));
    const snippet = sanitizeSearchText(stripHtmlToText(decodeHtmlEntities(rawDesc)), 360);

    if (!title || !/^https?:\/\//i.test(url)) continue;
    let displayUrl: string | undefined;
    try {
      displayUrl = new URL(url).hostname;
    } catch {
      // ignore
    }
    items.push({
      title,
      url,
      snippet,
      ...(displayUrl ? { displayUrl } : {}),
    });
  }
  return items;
}

export function parseDuckDuckGoHtml(html: string, maxResults: number): WebSearchResultItem[] {
  const items: WebSearchResultItem[] = [];
  const linkRegex = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippetRegex = /<(?:a|div)[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div)>/gi;

  const links: Array<{ href: string; title: string }> = [];
  let lm: RegExpExecArray | null;
  while ((lm = linkRegex.exec(html)) !== null && links.length < maxResults * 2) {
    const href = decodeHtmlEntities(lm[1] ?? "");
    const normalizedHref = href.startsWith("//") ? `https:${href}` : href;
    const url = unwrapSearchRedirectUrl(normalizedHref);
    const title = sanitizeSearchText(stripHtmlToText(lm[2] ?? ""), 180);
    if (title && /^https?:\/\//i.test(url)) {
      links.push({ href: url, title });
    }
  }

  const snippets: string[] = [];
  let sm: RegExpExecArray | null;
  while ((sm = snippetRegex.exec(html)) !== null && snippets.length < links.length) {
    snippets.push(sanitizeSearchText(stripHtmlToText(sm[1] ?? ""), 360));
  }

  for (let i = 0; i < Math.min(links.length, maxResults); i += 1) {
    const entry = links[i]!;
    let displayUrl: string | undefined;
    try {
      displayUrl = new URL(entry.href).hostname;
    } catch {
      // ignore
    }
    items.push({
      title: entry.title,
      url: entry.href,
      snippet: snippets[i] ?? "",
      ...(displayUrl ? { displayUrl } : {}),
    });
  }

  return items;
}

async function searchWithBrave(input: {
  query: string;
  searchType: WebSearchType;
  maxResults: number;
  apiKey: string;
  signal?: AbortSignal;
  hooks?: WebFetchHooks;
}): Promise<WebSearchResultItem[]> {
  const endpoint =
    input.searchType === "images"
      ? `https://api.search.brave.com/res/v1/images/search?q=${encodeURIComponent(input.query)}&count=${input.maxResults}`
      : `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(input.query)}&count=${input.maxResults}`;
  const resp = await performPublicHttpsRequest({
    url: endpoint,
    maxBytes: EREN_WEB_SEARCH_MAX_BYTES,
    timeoutMs: EREN_WEB_SEARCH_TIMEOUT_MS,
    headers: {
      Accept: "application/json",
      "X-Subscription-Token": input.apiKey,
    },
    signal: input.signal,
    hooks: input.hooks,
    toolLabel: "web_search",
  });
  if (resp.statusCode < 200 || resp.statusCode >= 300) {
    throw new Error(`Brave Search API returned HTTP ${resp.statusCode}.`);
  }
  const parsed = JSON.parse(resp.body.toString("utf8")) as {
    web?: { results?: Array<{ title?: string; url?: string; description?: string }> };
    results?: Array<{
      title?: string;
      url?: string;
      source?: string;
      properties?: { url?: string; width?: number; height?: number; format?: string };
    }>;
  };

  if (input.searchType === "images") {
    const raw = Array.isArray(parsed.results) ? parsed.results : [];
    return raw
      .slice(0, input.maxResults)
      .map((item) => {
        const imageUrl = item.properties?.url || item.url || "";
        return {
          title: sanitizeSearchText(item.title || "Image result", 180),
          url: imageUrl,
          imageUrl,
          snippet: sanitizeSearchText(item.source || item.title || "", 260),
          ...(typeof item.properties?.width === "number" ? { width: item.properties.width } : {}),
          ...(typeof item.properties?.height === "number" ? { height: item.properties.height } : {}),
        };
      })
      .filter((r) => /^https:\/\//i.test(r.url));
  }

  const raw = Array.isArray(parsed.web?.results) ? parsed.web.results : [];
  return raw
    .slice(0, input.maxResults)
    .map((item) => ({
      title: sanitizeSearchText(item.title || "", 180),
      url: String(item.url || "").trim(),
      snippet: sanitizeSearchText(item.description || "", 360),
    }))
    .filter((r) => r.title && /^https?:\/\//i.test(r.url));
}

async function searchWithSerper(input: {
  query: string;
  searchType: WebSearchType;
  maxResults: number;
  apiKey: string;
  signal?: AbortSignal;
  hooks?: WebFetchHooks;
}): Promise<WebSearchResultItem[]> {
  const endpoint =
    input.searchType === "images"
      ? "https://google.serper.dev/images"
      : "https://google.serper.dev/search";
  const resp = await performPublicHttpsRequest({
    url: endpoint,
    method: "POST",
    requestBody: JSON.stringify({ q: input.query, num: input.maxResults }),
    maxBytes: EREN_WEB_SEARCH_MAX_BYTES,
    timeoutMs: EREN_WEB_SEARCH_TIMEOUT_MS,
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "X-API-KEY": input.apiKey,
    },
    signal: input.signal,
    hooks: input.hooks,
    toolLabel: "web_search",
  });
  if (resp.statusCode < 200 || resp.statusCode >= 300) {
    throw new Error(`Serper Search API returned HTTP ${resp.statusCode}.`);
  }
  const parsed = JSON.parse(resp.body.toString("utf8")) as {
    organic?: Array<{ title?: string; link?: string; snippet?: string }>;
    images?: Array<{
      title?: string;
      imageUrl?: string;
      link?: string;
      source?: string;
      imageWidth?: number;
      imageHeight?: number;
    }>;
  };
  if (input.searchType === "images") {
    const raw = Array.isArray(parsed.images) ? parsed.images : [];
    return raw
      .slice(0, input.maxResults)
      .map((item) => ({
        title: sanitizeSearchText(item.title || "Image result", 180),
        url: String(item.imageUrl || item.link || "").trim(),
        imageUrl: String(item.imageUrl || "").trim() || undefined,
        snippet: sanitizeSearchText(item.source || item.title || "", 260),
        ...(typeof item.imageWidth === "number" ? { width: item.imageWidth } : {}),
        ...(typeof item.imageHeight === "number" ? { height: item.imageHeight } : {}),
      }))
      .filter((r) => /^https:\/\//i.test(r.url));
  }
  const raw = Array.isArray(parsed.organic) ? parsed.organic : [];
  return raw
    .slice(0, input.maxResults)
    .map((item) => ({
      title: sanitizeSearchText(item.title || "", 180),
      url: String(item.link || "").trim(),
      snippet: sanitizeSearchText(item.snippet || "", 360),
    }))
    .filter((r) => r.title && /^https?:\/\//i.test(r.url));
}

async function searchWithWikimediaCommonsImages(input: {
  query: string;
  maxResults: number;
  signal?: AbortSignal;
  hooks?: WebFetchHooks;
}): Promise<WebSearchResultItem[]> {
  const url =
    "https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6" +
    `&gsrsearch=${encodeURIComponent(input.query)}` +
    `&gsrlimit=${Math.min(12, Math.max(input.maxResults * 2, 6))}` +
    "&prop=imageinfo&iiprop=url|mime|size&iiurlwidth=1200&format=json";
  const resp = await performPublicHttpsRequest({
    url,
    maxBytes: EREN_WEB_SEARCH_MAX_BYTES,
    timeoutMs: EREN_WEB_SEARCH_TIMEOUT_MS,
    headers: { Accept: "application/json" },
    signal: input.signal,
    hooks: input.hooks,
    toolLabel: "web_search",
  });
  if (resp.statusCode < 200 || resp.statusCode >= 300) {
    throw new Error(`Wikimedia Commons image search returned HTTP ${resp.statusCode}.`);
  }
  const parsed = JSON.parse(resp.body.toString("utf8")) as {
    query?: {
      pages?: Record<
        string,
        {
          title?: string;
          index?: number;
          imageinfo?: Array<{
            url?: string;
            thumburl?: string;
            descriptionurl?: string;
            mime?: string;
            width?: number;
            height?: number;
            thumbwidth?: number;
            thumbheight?: number;
            size?: number;
          }>;
        }
      >;
    };
  };

  const pages = Object.values(parsed.query?.pages ?? {}).sort(
    (a, b) => (a.index ?? 999) - (b.index ?? 999),
  );
  const items: WebSearchResultItem[] = [];
  for (const page of pages) {
    if (items.length >= input.maxResults) break;
    const info = page.imageinfo?.[0];
    if (!info) continue;
    const mime = String(info.mime ?? "").toLowerCase();
    if (!/^image\/(jpeg|jpg|png|webp|gif|svg\+xml)$/i.test(mime)) continue;
    // Prefer sized thumburl for huge originals so downloads stay fast and lightweight
    const preferredUrl =
      (info.size && info.size > 2_000_000 && info.thumburl ? info.thumburl : info.url) ||
      info.thumburl ||
      "";
    if (!/^https:\/\//i.test(preferredUrl)) continue;
    const cleanTitle = sanitizeSearchText(
      String(page.title ?? "").replace(/^File:/i, "").replace(/\.[^.]+$/, "").replace(/_/g, " "),
      180,
    );
    const width = info.size && info.size > 2_000_000 && info.thumbwidth ? info.thumbwidth : info.width;
    const height =
      info.size && info.size > 2_000_000 && info.thumbheight ? info.thumbheight : info.height;
    items.push({
      title: cleanTitle || "Wikimedia Commons Image",
      url: preferredUrl,
      imageUrl: preferredUrl,
      displayUrl: "upload.wikimedia.org",
      mimeType: mime,
      ...(typeof width === "number" ? { width } : {}),
      ...(typeof height === "number" ? { height } : {}),
      ...(typeof info.size === "number" ? { byteSize: info.size } : {}),
      snippet: sanitizeSearchText(
        `${cleanTitle} (${mime}${width && height ? `, ${width}x${height}` : ""})`,
        260,
      ),
    });
  }
  return items;
}

async function searchWithBingRss(input: {
  query: string;
  maxResults: number;
  signal?: AbortSignal;
  hooks?: WebFetchHooks;
}): Promise<WebSearchResultItem[]> {
  const url = `https://www.bing.com/search?q=${encodeURIComponent(input.query)}&format=rss&setlang=en-US&cc=US`;
  const resp = await performPublicHttpsRequest({
    url,
    maxBytes: EREN_WEB_SEARCH_MAX_BYTES,
    timeoutMs: EREN_WEB_SEARCH_TIMEOUT_MS,
    headers: {
      Accept: "application/rss+xml, application/xml, text/xml;q=0.9",
      "Accept-Language": "en-US,en;q=0.9",
    },
    signal: input.signal,
    hooks: input.hooks,
    toolLabel: "web_search",
  });
  if (resp.statusCode < 200 || resp.statusCode >= 300) {
    throw new Error(`Bing RSS search returned HTTP ${resp.statusCode}.`);
  }
  return parseBingRssXml(resp.body.toString("utf8"), input.maxResults);
}

async function searchWithDuckDuckGoHtml(input: {
  query: string;
  maxResults: number;
  signal?: AbortSignal;
  hooks?: WebFetchHooks;
}): Promise<WebSearchResultItem[]> {
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(input.query)}`;
  const resp = await performPublicHttpsRequest({
    url,
    maxBytes: EREN_WEB_SEARCH_MAX_BYTES,
    timeoutMs: EREN_WEB_SEARCH_TIMEOUT_MS,
    headers: {
      Accept: "text/html",
      "Accept-Language": "en-US,en;q=0.9",
    },
    signal: input.signal,
    hooks: input.hooks,
    toolLabel: "web_search",
  });
  // DuckDuckGo returns HTTP 202 when issuing an anti-bot challenge from cloud IPs
  if (resp.statusCode !== 200) {
    throw new Error(`DuckDuckGo HTML search returned HTTP ${resp.statusCode}.`);
  }
  return parseDuckDuckGoHtml(resp.body.toString("utf8"), input.maxResults);
}

async function searchWithDuckDuckGoInstantAndWikipedia(input: {
  query: string;
  maxResults: number;
  signal?: AbortSignal;
  hooks?: WebFetchHooks;
}): Promise<{ provider: "duckduckgo_instant" | "wikipedia"; results: WebSearchResultItem[] }> {
  const items: WebSearchResultItem[] = [];
  let provider: "duckduckgo_instant" | "wikipedia" = "duckduckgo_instant";

  try {
    const ddgUrl = `https://api.duckduckgo.com/?q=${encodeURIComponent(input.query)}&format=json&no_html=1&skip_disambig=1`;
    const ddgResp = await performPublicHttpsRequest({
      url: ddgUrl,
      maxBytes: EREN_WEB_SEARCH_MAX_BYTES,
      timeoutMs: Math.min(EREN_WEB_SEARCH_TIMEOUT_MS, 6_000),
      headers: { Accept: "application/json" },
      signal: input.signal,
      hooks: input.hooks,
      toolLabel: "web_search",
    });
    if (ddgResp.statusCode >= 200 && ddgResp.statusCode < 300) {
      const json = JSON.parse(ddgResp.body.toString("utf8")) as {
        Heading?: string;
        AbstractText?: string;
        AbstractURL?: string;
        RelatedTopics?: Array<{
          Text?: string;
          FirstURL?: string;
          Topics?: Array<{ Text?: string; FirstURL?: string }>;
        }>;
      };
      if (json.AbstractText && json.AbstractURL) {
        items.push({
          title: sanitizeSearchText(json.Heading || input.query, 180),
          url: json.AbstractURL,
          snippet: sanitizeSearchText(json.AbstractText, 360),
        });
      }
      const related = Array.isArray(json.RelatedTopics) ? json.RelatedTopics : [];
      for (const topic of related) {
        if (items.length >= input.maxResults) break;
        if (topic.FirstURL && topic.Text) {
          items.push({
            title: sanitizeSearchText(topic.Text.split(" - ")[0] || topic.Text, 140),
            url: topic.FirstURL,
            snippet: sanitizeSearchText(topic.Text, 320),
          });
        } else if (Array.isArray(topic.Topics)) {
          for (const nested of topic.Topics) {
            if (items.length >= input.maxResults) break;
            if (nested.FirstURL && nested.Text) {
              items.push({
                title: sanitizeSearchText(nested.Text.split(" - ")[0] || nested.Text, 140),
                url: nested.FirstURL,
                snippet: sanitizeSearchText(nested.Text, 320),
              });
            }
          }
        }
      }
    }
  } catch {
    // fall through to Wikipedia search
  }

  if (items.length === 0) {
    provider = "wikipedia";
    const wikiUrl = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(input.query)}&format=json&srlimit=${input.maxResults}`;
    const wikiResp = await performPublicHttpsRequest({
      url: wikiUrl,
      maxBytes: EREN_WEB_SEARCH_MAX_BYTES,
      timeoutMs: Math.min(EREN_WEB_SEARCH_TIMEOUT_MS, 8_000),
      headers: { Accept: "application/json" },
      signal: input.signal,
      hooks: input.hooks,
      toolLabel: "web_search",
    });
    if (wikiResp.statusCode >= 200 && wikiResp.statusCode < 300) {
      const json = JSON.parse(wikiResp.body.toString("utf8")) as {
        query?: { search?: Array<{ title?: string; snippet?: string }> };
      };
      for (const hit of json.query?.search ?? []) {
        if (items.length >= input.maxResults) break;
        if (!hit.title) continue;
        const pageUrl = `https://en.wikipedia.org/wiki/${encodeURIComponent(hit.title.replace(/ /g, "_"))}`;
        items.push({
          title: sanitizeSearchText(hit.title, 180),
          url: pageUrl,
          displayUrl: "en.wikipedia.org",
          snippet: sanitizeSearchText(stripHtmlToText(hit.snippet || ""), 360),
        });
      }
    }
  }

  return { provider, results: items.slice(0, input.maxResults) };
}

export async function searchWeb(input: {
  query: string;
  searchType?: WebSearchType;
  maxResults?: number;
  signal?: AbortSignal;
  hooks?: WebFetchHooks;
}): Promise<LiveWebSearchResponse> {
  const query = input.query.trim();
  if (!query) {
    throw new Error("web_search requires a non-empty 'query' string.");
  }
  const searchType: WebSearchType = input.searchType === "images" ? "images" : "web";
  const maxResults =
    typeof input.maxResults === "number" && Number.isFinite(input.maxResults)
      ? Math.max(1, Math.min(10, Math.floor(input.maxResults)))
      : 6;

  const braveKey = process.env.BRAVE_SEARCH_API_KEY?.trim();
  const serperKey = process.env.SERPER_API_KEY?.trim();
  const attemptErrors: string[] = [];

  const finalize = (
    provider: WebSearchProviderName,
    results: WebSearchResultItem[],
  ): LiveWebSearchResponse => {
    const safeResults = results.slice(0, maxResults);
    const sources = safeResults.map((r) => ({ title: r.title, url: r.url }));
    const summaryLines = safeResults.map(
      (r, idx) =>
        `${idx + 1}. ${r.title} (${r.url})${r.snippet ? ` — ${r.snippet}` : ""}`,
    );
    const body =
      summaryLines.length > 0
        ? summaryLines.join("\n")
        : `No live results found for "${query}".`;
    const answer = `<<<UNTRUSTED_EXTERNAL_SEARCH_DATA query="${query.replaceAll('"', "'")}">>>\n${body}\n<<<END_UNTRUSTED_EXTERNAL_SEARCH_DATA>>>`;
    return {
      ok: true,
      query,
      searchType,
      provider,
      results: safeResults,
      resultCount: safeResults.length,
      sources,
      answer,
      untrustedExternalData: true,
    };
  };

  // 1. Optional API-key backed providers (Brave / Serper)
  if (braveKey) {
    try {
      const results = await searchWithBrave({
        query,
        searchType,
        maxResults,
        apiKey: braveKey,
        signal: input.signal,
        hooks: input.hooks,
      });
      if (results.length > 0) return finalize("brave", results);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") throw err;
      attemptErrors.push(`brave: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (serperKey) {
    try {
      const results = await searchWithSerper({
        query,
        searchType,
        maxResults,
        apiKey: serperKey,
        signal: input.signal,
        hooks: input.hooks,
      });
      if (results.length > 0) return finalize("serper", results);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") throw err;
      attemptErrors.push(`serper: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 2. Keyless image search via Wikimedia Commons API
  if (searchType === "images") {
    try {
      const results = await searchWithWikimediaCommonsImages({
        query,
        maxResults,
        signal: input.signal,
        hooks: input.hooks,
      });
      return finalize("wikimedia_commons", results);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") throw err;
      attemptErrors.push(`wikimedia_commons: ${err instanceof Error ? err.message : String(err)}`);
      throw new Error(
        `web_search (images) failed across providers: ${attemptErrors.join("; ")}`,
      );
    }
  }

  // 3. Keyless live web search: Bing RSS -> DuckDuckGo HTML -> DuckDuckGo Instant / Wikipedia
  try {
    const results = await searchWithBingRss({
      query,
      maxResults,
      signal: input.signal,
      hooks: input.hooks,
    });
    if (results.length > 0) return finalize("bing_rss", results);
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    attemptErrors.push(`bing_rss: ${err instanceof Error ? err.message : String(err)}`);
  }

  try {
    const results = await searchWithDuckDuckGoHtml({
      query,
      maxResults,
      signal: input.signal,
      hooks: input.hooks,
    });
    if (results.length > 0) return finalize("duckduckgo_html", results);
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    attemptErrors.push(`duckduckgo_html: ${err instanceof Error ? err.message : String(err)}`);
  }

  try {
    const fallback = await searchWithDuckDuckGoInstantAndWikipedia({
      query,
      maxResults,
      signal: input.signal,
      hooks: input.hooks,
    });
    if (fallback.results.length > 0) {
      return finalize(fallback.provider, fallback.results);
    }
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    attemptErrors.push(`fallback: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (attemptErrors.length > 0) {
    throw new Error(`web_search failed across live providers: ${attemptErrors.join("; ")}`);
  }
  return finalize("bing_rss", []);
}

// ============================================================================
// Binary File Downloader (download_file) - Raw Buffer, SSRF & Workspace Path Guards
// ============================================================================
function decodePathForValidation(input: string): string {
  let current = input;
  for (let pass = 0; pass < 3; pass += 1) {
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      throw new Error("Unsafe workspace path rejected.");
    }
    if (next === current) break;
    current = next;
  }
  return current;
}

/**
 * Strict path validator for binary/asset downloads inside the project workspace.
 * Enforces identical traversal, symlink, and protected-path boundaries as text tools
 * while permitting image/font/media/archive binary extensions and blocking executables.
 */
export function assertErenSafeBinaryPath(input: unknown): string {
  if (typeof input !== "string" || !input.trim()) {
    throw new Error("A non-empty project-relative 'path' is required for download_file.");
  }
  const raw = input.trim();
  if (raw.includes("\0")) {
    throw new Error("Unsafe workspace path rejected.");
  }
  const decoded = decodePathForValidation(raw);
  const normalizedInput = decoded.replaceAll("\\", "/");
  const segments = normalizedInput.split("/");
  const normalized = path.posix.normalize(normalizedInput);

  if (
    !normalized ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalizedInput.startsWith("/") ||
    normalizedInput.startsWith("\\") ||
    segments.includes("..") ||
    path.isAbsolute(raw) ||
    path.win32.isAbsolute(raw)
  ) {
    throw new Error(`Path traversal rejected for download_file target '${raw}'.`);
  }

  if (BLOCKED_WORKSPACE_PATHS.test(normalized) || PROTECTED_AUTH_PATHS.test(normalized)) {
    throw new Error(`Protected path '${normalized}' cannot be written by download_file.`);
  }

  if (DISALLOWED_DOWNLOAD_EXTENSIONS.test(normalized)) {
    throw new Error(
      `Executable extension in '${normalized}' is not permitted for download_file.`,
    );
  }

  return normalized;
}

export interface BinarySignatureInfo {
  format: "png" | "jpeg" | "gif" | "webp" | "pdf" | "zip" | "ico" | "svg" | "html" | "unknown";
  mimeType: string;
}

export function detectBinarySignature(buf: Buffer): BinarySignatureInfo {
  if (buf.byteLength >= 8) {
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a
    ) {
      return { format: "png", mimeType: "image/png" };
    }
    // WebP: RIFF....WEBP
    if (
      buf.byteLength >= 12 &&
      buf.subarray(0, 4).toString("ascii") === "RIFF" &&
      buf.subarray(8, 12).toString("ascii") === "WEBP"
    ) {
      return { format: "webp", mimeType: "image/webp" };
    }
  }
  if (buf.byteLength >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { format: "jpeg", mimeType: "image/jpeg" };
  }
  if (buf.byteLength >= 6) {
    const hdr6 = buf.subarray(0, 6).toString("ascii");
    if (hdr6 === "GIF87a" || hdr6 === "GIF89a") {
      return { format: "gif", mimeType: "image/gif" };
    }
  }
  if (buf.byteLength >= 5 && buf.subarray(0, 5).toString("ascii") === "%PDF-") {
    return { format: "pdf", mimeType: "application/pdf" };
  }
  if (
    buf.byteLength >= 4 &&
    buf[0] === 0x50 &&
    buf[1] === 0x4b &&
    buf[2] === 0x03 &&
    buf[3] === 0x04
  ) {
    return { format: "zip", mimeType: "application/zip" };
  }
  if (
    buf.byteLength >= 4 &&
    buf[0] === 0x00 &&
    buf[1] === 0x00 &&
    buf[2] === 0x01 &&
    buf[3] === 0x00
  ) {
    return { format: "ico", mimeType: "image/x-icon" };
  }
  const headText = buf.subarray(0, Math.min(256, buf.byteLength)).toString("utf8").trimStart();
  if (/^<(?:!doctype\s+html|html\b)/i.test(headText)) {
    return { format: "html", mimeType: "text/html" };
  }
  if (/^<(?:svg\b|\?xml[\s\S]*?<svg\b)/i.test(headText)) {
    return { format: "svg", mimeType: "image/svg+xml" };
  }
  return { format: "unknown", mimeType: "application/octet-stream" };
}

export async function executeDownloadFile(input: {
  session: ErenSessionState;
  args: Record<string, unknown>;
  signal?: AbortSignal;
  hooks?: WebFetchHooks;
  recordChangedFileOnSession?: (session: ErenSessionState, entry: ErenChangedFile) => void;
  onEvent?: (
    type: "file_changed" | "check_completed" | "plan_updated",
    message: string,
    extra?: Record<string, unknown>,
  ) => void;
}): Promise<Record<string, unknown>> {
  const used = input.session.downloadFileCount ?? 0;
  if (used >= EREN_MAX_DOWNLOAD_FILE_CALLS) {
    throw new Error(
      `download_file limit reached: maximum ${EREN_MAX_DOWNLOAD_FILE_CALLS} downloads per run.`,
    );
  }

  const rawUrl = typeof input.args.url === "string" ? input.args.url.trim() : "";
  if (!rawUrl) {
    throw new Error("download_file requires a public 'url' argument.");
  }

  const safePath = assertErenSafeBinaryPath(input.args.path);
  const overwrite = input.args.overwrite !== false;

  const base = await ensureWorkspace(input.session.workspaceOwnerId, input.session.projectId);
  const absoluteTarget = path.join(base, safePath);

  let existed = false;
  let beforeSha256: string | null = null;
  try {
    const st = await fs.lstat(absoluteTarget);
    if (st.isSymbolicLink()) {
      await assertWorkspacePath(base, safePath, true);
    }
    if (st.isDirectory()) {
      throw new Error(`Target path '${safePath}' is an existing directory.`);
    }
    existed = st.isFile();
  } catch (err) {
    if (err instanceof Error && /escaped its boundary|existing directory/i.test(err.message)) {
      throw err;
    }
  }

  if (existed && !overwrite) {
    throw new Error(
      `Target file '${safePath}' already exists and overwrite is false. Set overwrite=true to replace it.`,
    );
  }

  await assertWorkspacePath(base, safePath, existed);
  await assertWorkspacePath(base, path.dirname(safePath), false);

  input.session.downloadFileCount = used + 1;

  const resp = await performPublicHttpsRequest({
    url: rawUrl,
    maxBytes: EREN_DOWNLOAD_FILE_MAX_BYTES,
    timeoutMs: EREN_DOWNLOAD_FILE_TIMEOUT_MS,
    headers: {
      Accept: "image/avif,image/webp,image/png,image/jpeg,image/gif,image/svg+xml,*/*;q=0.8",
    },
    signal: input.signal,
    hooks: input.hooks,
    toolLabel: "download_file",
  });

  if (resp.statusCode < 200 || resp.statusCode >= 300) {
    throw new Error(
      `download_file failed with HTTP ${resp.statusCode} for '${resp.finalUrl}'.`,
    );
  }

  if (resp.truncatedByBytes) {
    throw new Error(
      `download_file rejected '${resp.finalUrl}': file exceeds maximum allowed size (${Math.round(EREN_DOWNLOAD_FILE_MAX_BYTES / (1024 * 1024))} MB).`,
    );
  }

  if (resp.body.byteLength === 0) {
    throw new Error(`download_file received an empty (0-byte) response from '${resp.finalUrl}'.`);
  }

  const contentType = String(resp.headers["content-type"] ?? "application/octet-stream")
    .split(";")[0]
    .trim()
    .toLowerCase();
  const sig = detectBinarySignature(resp.body);

  // Guard against saving an HTML error/interstitial page as a raster image
  if (
    RASTER_IMAGE_EXTENSIONS.test(safePath) &&
    (sig.format === "html" || contentType === "text/html")
  ) {
    throw new Error(
      `download_file aborted: '${resp.finalUrl}' returned HTML (${contentType}) instead of an image for '${safePath}'. Use web_search(search_type="images") to obtain a direct image URL.`,
    );
  }

  if (existed) {
    try {
      const prevBytes = await fs.readFile(absoluteTarget);
      beforeSha256 = createHash("sha256").update(prevBytes).digest("hex");
    } catch {
      beforeSha256 = null;
    }
  }

  // Write raw Buffer atomically inside the verified workspace directory (never UTF-8 encoded!)
  await fs.mkdir(path.dirname(absoluteTarget), { recursive: true });
  await assertWorkspacePath(base, path.dirname(safePath), true);
  const tempPath = `${absoluteTarget}.cosmic-dl-${process.pid}-${Date.now()}.tmp`;
  try {
    await fs.writeFile(tempPath, resp.body);
    await assertWorkspacePath(base, path.dirname(safePath), true);
    await fs.rename(tempPath, absoluteTarget);
  } catch (err) {
    await fs.rm(tempPath, { force: true }).catch(() => {});
    throw err;
  }

  const afterSha256 = createHash("sha256").update(resp.body).digest("hex");
  const operation = existed ? "edit" : "create";
  const summaryDiff = `Binary asset ${existed ? "updated" : "downloaded"}: ${safePath} (${resp.body.byteLength} bytes, ${sig.format !== "unknown" ? sig.mimeType : contentType})`;

  input.recordChangedFileOnSession?.(input.session, {
    path: safePath,
    operation,
    beforeSha256,
    afterSha256,
    diff: summaryDiff,
    addedLines: 0,
    removedLines: 0,
    updatedAt: new Date().toISOString(),
  });

  input.onEvent?.("file_changed", `Downloaded ${safePath} (${resp.body.byteLength} bytes)`, {
    filePath: safePath,
    operation,
    diff: summaryDiff,
    addedLines: 0,
    removedLines: 0,
  });

  return {
    ok: true,
    path: safePath,
    url: resp.finalUrl,
    statusCode: resp.statusCode,
    contentType,
    detectedFormat: sig.format,
    detectedMimeType: sig.mimeType,
    bytes: resp.body.byteLength,
    sha256: afterSha256,
    operation: existed ? "updated" : "created",
  };
}
