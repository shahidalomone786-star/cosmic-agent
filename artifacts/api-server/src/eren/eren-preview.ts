import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import fsSync, { promises as fs } from "node:fs";
import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import net from "node:net";
import path from "node:path";
import type { Request, Response } from "express";
import {
  assertWorkspacePath,
  ensureWorkspace,
  workspacePath,
} from "../workspace/local-workspace";
import { canReadWorkspace, resolveWorkspaceAccess } from "../ruflo/phase13-governance";
import {
  getLastProcessHistoryForProject,
  getRunningProcessesForProject,
  getRunningProcessForProject,
  isShellTerminalMode,
  probeTcpPort,
  subscribeProcessUpdates,
  touchProcessActivity,
  type TerminalProcessHealthStatus,
  type TerminalProcessState,
} from "./eren-terminal";

export const EREN_PREVIEW_CSP =
  "sandbox allow-scripts allow-forms allow-modals allow-popups";
export const EREN_PREVIEW_TOKEN_TTL_MS = 60 * 60 * 1000; // 1 hour
export const EREN_PREVIEW_WATCH_DEBOUNCE_MS = 300;
export const EREN_PREVIEW_MAX_FILE_BYTES = 20 * 1024 * 1024;
export const ALLOWED_DEV_PROXY_METHODS = new Set([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
]);

const RESERVED_PREVIEW_PATH_SEGMENTS = new Set([
  "token",
  "info",
  "files",
  "file",
  "events",
  "dev-server",
]);

const BLOCKED_HOST_COOKIE_NAMES = new Set([
  "cosmic_session",
  "pix_studio_handoff",
]);

function isBlockedHostCookieName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  if (!lower) return true;
  if (BLOCKED_HOST_COOKIE_NAMES.has(lower)) return true;
  if (lower.startsWith("__host-") || lower.startsWith("__secure-cosmic")) return true;
  return false;
}

/**
 * Strip host platform session cookies so proxied preview apps cannot read
 * Cosmic Agent / Pix Studio credentials, while allowing the preview app's own cookies.
 */
export function filterForwardCookies(cookieHeader: string | undefined): string | undefined {
  if (!cookieHeader || typeof cookieHeader !== "string") return undefined;
  const kept: string[] = [];
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const name = trimmed.slice(0, eqIdx).trim();
    if (isBlockedHostCookieName(name)) continue;
    kept.push(trimmed);
  }
  return kept.length > 0 ? kept.join("; ") : undefined;
}

/**
 * Scope upstream dev-server Set-Cookie headers strictly to the token prefix path,
 * strip Domain attributes, block attempts to overwrite host cookies, and enforce SameSite.
 */
export function sanitizePreviewSetCookie(
  rawSetCookie: string | string[] | undefined,
  baseTokenPrefix: string,
): string[] {
  if (!rawSetCookie) return [];
  const list = Array.isArray(rawSetCookie) ? rawSetCookie : [rawSetCookie];
  const normalizedPrefix = baseTokenPrefix.startsWith("/")
    ? baseTokenPrefix.replace(/\/+$/, "") || "/"
    : `/${baseTokenPrefix.replace(/\/+$/, "")}`;
  const out: string[] = [];

  for (const entry of list) {
    if (typeof entry !== "string" || !entry.trim()) continue;
    const segments = entry.split(";").map((s) => s.trim()).filter(Boolean);
    if (segments.length === 0) continue;
    const [pair, ...attrs] = segments;
    const eqIdx = pair.indexOf("=");
    if (eqIdx <= 0) continue;
    const name = pair.slice(0, eqIdx).trim();
    if (isBlockedHostCookieName(name)) continue;

    const keptAttrs: string[] = [];
    let sameSiteValue: string | undefined;
    for (const attr of attrs) {
      const attrEq = attr.indexOf("=");
      const attrName = (attrEq >= 0 ? attr.slice(0, attrEq) : attr).trim().toLowerCase();
      const attrVal = attrEq >= 0 ? attr.slice(attrEq + 1).trim() : "";
      if (attrName === "domain" || attrName === "path") {
        continue;
      }
      if (attrName === "samesite") {
        const lowerVal = attrVal.toLowerCase();
        sameSiteValue = lowerVal === "strict" ? "Strict" : "Lax";
        continue;
      }
      keptAttrs.push(attr);
    }

    keptAttrs.push(`Path=${normalizedPrefix}`);
    keptAttrs.push(`SameSite=${sameSiteValue ?? "Lax"}`);
    out.push(`${pair}; ${keptAttrs.join("; ")}`);
  }

  return out;
}

const BLOCKED_PREVIEW_SEGMENTS =
  /(^|\/)(\.git|node_modules|\.env(?:\..*)?|secrets?|credentials?)(\/|$)|(^|\/).*?\.(pem|key|p12|pfx|crt)$/i;
const PROTECTED_AUTH_FILE =
  /(^|\/)(authStore|AuthContext|auth-[^/]+)\.(ts|tsx|js|jsx|mjs|cjs)$/i;

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".cjs": "application/javascript; charset=utf-8",
  ".jsx": "text/javascript; charset=utf-8",
  ".ts": "text/plain; charset=utf-8",
  ".tsx": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".eot": "application/vnd.ms-fontobject",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".pdf": "application/pdf",
};

let ephemeralFallbackSecret: string | null = null;

function getPreviewTokenSecret(): string {
  const configured =
    process.env.EREN_PREVIEW_SECRET?.trim() ||
    process.env.SESSION_SECRET?.trim();
  if (configured) return configured;
  if (!ephemeralFallbackSecret) {
    ephemeralFallbackSecret = randomBytes(32).toString("hex");
  }
  return ephemeralFallbackSecret;
}

export interface ErenPreviewTokenPayload {
  o: string;
  p: string;
  iat: number;
  exp: number;
  n: string;
}

export function createErenPreviewToken(input: {
  ownerId: string;
  projectId: string;
  ttlMs?: number;
  nowMs?: number;
}): { token: string; expiresAt: number } {
  const nowMs = input.nowMs ?? Date.now();
  const ttlMs =
    typeof input.ttlMs === "number" && Number.isFinite(input.ttlMs)
      ? Math.max(100, input.ttlMs)
      : EREN_PREVIEW_TOKEN_TTL_MS;
  const payload: ErenPreviewTokenPayload = {
    o: input.ownerId,
    p: input.projectId,
    iat: nowMs,
    exp: nowMs + ttlMs,
    n: randomBytes(8).toString("hex"),
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url",
  );
  const sig = createHmac("sha256", getPreviewTokenSecret())
    .update(encoded)
    .digest("base64url");
  return {
    token: `${encoded}.${sig}`,
    expiresAt: payload.exp,
  };
}

export function verifyErenPreviewToken(
  token: string,
  nowMs = Date.now(),
): { valid: true; ownerId: string; projectId: string; expiresAt: number } | { valid: false; reason: string } {
  if (typeof token !== "string" || !token.includes(".")) {
    return { valid: false, reason: "malformed_token" };
  }
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { valid: false, reason: "malformed_token" };
  }
  const [encoded, sig] = parts;
  const expectedSig = createHmac("sha256", getPreviewTokenSecret())
    .update(encoded)
    .digest();
  let actualSig: Buffer;
  try {
    actualSig = Buffer.from(sig, "base64url");
  } catch {
    return { valid: false, reason: "invalid_signature" };
  }
  if (
    actualSig.length !== expectedSig.length ||
    !timingSafeEqual(actualSig, expectedSig)
  ) {
    return { valid: false, reason: "invalid_signature" };
  }

  let payload: ErenPreviewTokenPayload;
  try {
    payload = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf8"),
    ) as ErenPreviewTokenPayload;
  } catch {
    return { valid: false, reason: "invalid_payload" };
  }
  if (
    !payload ||
    typeof payload.o !== "string" ||
    !payload.o ||
    typeof payload.p !== "string" ||
    !payload.p ||
    typeof payload.exp !== "number"
  ) {
    return { valid: false, reason: "invalid_payload" };
  }
  if (payload.exp <= nowMs) {
    return { valid: false, reason: "expired_token" };
  }
  return {
    valid: true,
    ownerId: payload.o,
    projectId: payload.p,
    expiresAt: payload.exp,
  };
}

export function applyPreviewSecurityHeaders(
  target: Pick<ServerResponse, "setHeader" | "removeHeader">,
  options?: { preserveScopedSetCookie?: boolean },
): void {
  if (!options?.preserveScopedSetCookie) {
    target.removeHeader("set-cookie");
    target.removeHeader("Set-Cookie");
  }
  target.removeHeader("x-frame-options");
  target.removeHeader("X-Frame-Options");
  target.setHeader("Content-Security-Policy", EREN_PREVIEW_CSP);
  target.setHeader("X-Content-Type-Options", "nosniff");
  target.setHeader("Cache-Control", "no-store");
  target.setHeader("Referrer-Policy", "no-referrer");
}

function decodeMultiPass(raw: string): string {
  let current = raw;
  for (let i = 0; i < 4; i += 1) {
    try {
      const next = decodeURIComponent(current);
      if (next === current) break;
      current = next;
    } catch {
      throw new Error("Invalid URL encoding in preview path.");
    }
  }
  return current;
}

export function safePreviewRelativePath(rawPath: string): string {
  if (typeof rawPath !== "string" || rawPath.includes("\0")) {
    throw new Error("Unsafe preview path rejected.");
  }
  const decoded = decodeMultiPass(rawPath);
  if (decoded.includes("\0")) {
    throw new Error("Unsafe preview path rejected.");
  }
  const slashed = decoded.replaceAll("\\", "/").replace(/^\/+/, "");
  if (!slashed || slashed === "." || slashed === "./") {
    return "";
  }
  const rawSegments = slashed.split("/");
  if (rawSegments.some((seg) => seg === ".." || seg === ".")) {
    // Allow trailing empty segment from directory URL like "sub/"
    const nonEmpty = rawSegments.filter(Boolean);
    if (nonEmpty.some((seg) => seg === "..")) {
      throw new Error("Path traversal in preview URL rejected.");
    }
  }
  const normalized = path.posix
    .normalize(slashed)
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
  if (
    !normalized ||
    normalized === "."
  ) {
    return "";
  }
  if (
    normalized === ".." ||
    normalized.startsWith("../") ||
    path.posix.isAbsolute(normalized) ||
    /^[a-zA-Z]:/.test(slashed) ||
    BLOCKED_PREVIEW_SEGMENTS.test(normalized) ||
    PROTECTED_AUTH_FILE.test(normalized)
  ) {
    throw new Error("Unsafe or blocked preview path rejected.");
  }
  return normalized;
}

export function getMimeTypeForPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] ?? "application/octet-stream";
}

export const EREN_PREVIEW_CONSOLE_BRIDGE_SCRIPT = `<script data-eren-preview-bridge="1">
(function(){
  if (window.__erenPreviewBridgeInstalled) return;
  window.__erenPreviewBridgeInstalled = true;
  function send(payload) {
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage(Object.assign({ source: "eren-preview-bridge", timestamp: Date.now() }, payload), "*");
      }
    } catch (_) {}
  }
  function formatArg(val) {
    if (val === null) return "null";
    if (val === undefined) return "undefined";
    if (typeof val === "string") return val;
    if (val instanceof Error) return (val.name ? val.name + ": " : "") + (val.message || String(val));
    if (typeof val === "object") {
      try { return JSON.stringify(val); } catch (_) { return String(val); }
    }
    return String(val);
  }
  ["log", "info", "warn", "error", "debug"].forEach(function(level) {
    var orig = console[level];
    console[level] = function() {
      var args = Array.prototype.slice.call(arguments);
      send({
        type: "console",
        level: level === "debug" ? "log" : level,
        message: args.map(formatArg).join(" ")
      });
      if (typeof orig === "function") {
        return orig.apply(console, arguments);
      }
    };
  });
  window.addEventListener("error", function(event) {
    var target = event && event.target;
    if (target && target !== window && target.tagName) {
      var src = target.src || target.href || "";
      send({
        type: "resource_error",
        level: "error",
        message: "Failed to load <" + String(target.tagName).toLowerCase() + ">" + (src ? " (" + src + ")" : ""),
        url: src || location.href,
        line: event.lineno || undefined,
        column: event.colno || undefined
      });
      return;
    }
    send({
      type: "error",
      level: "error",
      message: (event && event.message) ? event.message : "Uncaught error",
      url: (event && event.filename) || location.href,
      line: (event && event.lineno) || undefined,
      column: (event && event.colno) || undefined
    });
  }, true);
  window.addEventListener("unhandledrejection", function(event) {
    var reason = event ? event.reason : undefined;
    var msg = reason instanceof Error
      ? ((reason.name ? reason.name + ": " : "") + reason.message)
      : formatArg(reason);
    send({
      type: "unhandledrejection",
      level: "error",
      message: "Unhandled promise rejection: " + msg,
      url: location.href
    });
  });
  function notifyReady() {
    send({ type: "ready", level: "info", message: "Preview ready", url: location.pathname });
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", notifyReady);
  } else {
    notifyReady();
  }
})();
</script>`;

export function injectPreviewConsoleBridge(
  html: string,
  baseTokenPrefix?: string,
): string {
  if (!html) return html;
  const cleanBase =
    typeof baseTokenPrefix === "string" && baseTokenPrefix.trim()
      ? `/${baseTokenPrefix.trim().replace(/^\/+|\/+$/g, "")}`
      : "";

  const previewContextScript =
    cleanBase && !html.includes('data-eren-preview-env="1"')
      ? `<script data-eren-preview-env="1">
(function(){
  var basePath = ${JSON.stringify(cleanBase)};
  if (!window.__EREN_PREVIEW_CONTEXT__) {
    window.__EREN_PREVIEW_CONTEXT__ = Object.freeze({
      basePath: basePath,
      apiBase: basePath,
      mode: "preview"
    });
  }
  function resolvePreviewUrl(raw) {
    if (typeof raw !== "string") return raw;
    var trimmed = raw.trim();
    if (!trimmed) return raw;
    if (/^(?:https?:\\/\\/|\\/\\/|data:|blob:|mailto:|tel:|javascript:|#)/i.test(trimmed)) return raw;
    var activeTokenMatch = /^\\/api\\/eren\\/preview\\/([^/?#]+)/.exec(basePath);
    var targetTokenMatch = /^\\/api\\/eren\\/preview\\/([^/?#]+)/.exec(trimmed);
    if (targetTokenMatch) {
      if (activeTokenMatch && targetTokenMatch[1] !== activeTokenMatch[1]) {
        throw new Error("PREVIEW_URL_SCOPE_VIOLATION: Cross-token preview access rejected.");
      }
      return raw;
    }
    var appRel = trimmed.indexOf("./") === 0 ? "/" + trimmed.slice(2) : (trimmed.charAt(0) === "/" ? trimmed : "/" + trimmed);
    if (appRel.indexOf("/api/") === 0 || appRel === "/api") {
      return basePath + appRel;
    }
    return raw;
  }
  window.__EREN_RESOLVE_API_URL__ = resolvePreviewUrl;
  if (typeof window.fetch === "function" && !window.__erenFetchWrapped) {
    window.__erenFetchWrapped = true;
    var origFetch = window.fetch.bind(window);
    window.fetch = function(input, init) {
      if (typeof input === "string") {
        input = resolvePreviewUrl(input);
      } else if (input && typeof input === "object" && typeof input.url === "string" && typeof Request === "function" && input instanceof Request) {
        try {
          var nextUrl = resolvePreviewUrl(input.url);
          if (nextUrl !== input.url) {
            input = new Request(nextUrl, input);
          }
        } catch (err) {
          return Promise.reject(err);
        }
      }
      return origFetch(input, init);
    };
  }
})();
</script>`
      : "";

  const alreadyHasBridge = html.includes('data-eren-preview-bridge="1"');
  const combinedInjection = alreadyHasBridge
    ? previewContextScript
    : [previewContextScript, EREN_PREVIEW_CONSOLE_BRIDGE_SCRIPT].filter(Boolean).join("\n");

  if (!combinedInjection) {
    return html;
  }

  const headMatch = /<head\b[^>]*>/i.exec(html);
  if (headMatch) {
    const idx = headMatch.index + headMatch[0].length;
    return `${html.slice(0, idx)}\n${combinedInjection}\n${html.slice(idx)}`;
  }
  const htmlMatch = /<html\b[^>]*>/i.exec(html);
  if (htmlMatch) {
    const idx = htmlMatch.index + htmlMatch[0].length;
    return `${html.slice(0, idx)}\n<head>${combinedInjection}</head>\n${html.slice(idx)}`;
  }
  const bodyCloseIdx = html.toLowerCase().lastIndexOf("</body>");
  if (bodyCloseIdx >= 0) {
    return `${html.slice(0, bodyCloseIdx)}\n${combinedInjection}\n${html.slice(bodyCloseIdx)}`;
  }
  return `${combinedInjection}\n${html}`;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function renderFriendly404Html(
  requestedPath: string,
  baseTokenPrefix: string,
): string {
  const safePath = escapeHtml(requestedPath || "/");
  const rootHref = escapeHtml(baseTokenPrefix.endsWith("/") ? baseTokenPrefix : `${baseTokenPrefix}/`);
  return injectPreviewConsoleBridge(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>404 — Page Not Found</title>
  <style>
    :root { color-scheme: dark; }
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #09090b; color: #f4f4f5; min-height: 100vh; display: grid; place-items: center; padding: 24px; }
    main { max-width: 460px; width: 100%; border: 1px solid #27272a; border-radius: 10px; padding: 24px; background: #111114; }
    code { font-family: ui-monospace, monospace; background: #18181b; padding: 2px 6px; border-radius: 4px; color: #e4e4e7; word-break: break-all; }
    h1 { margin: 0 0 8px; font-size: 18px; font-weight: 600; }
    p { margin: 0 0 16px; color: #a1a1aa; font-size: 14px; line-height: 1.5; }
    a { display: inline-block; padding: 8px 14px; border-radius: 6px; border: 1px solid #3f3f46; color: #f4f4f5; text-decoration: none; font-size: 13px; }
    a:hover { background: #18181b; }
  </style>
</head>
<body>
  <main>
    <h1>Page not found (404)</h1>
    <p>No file or directory index exists at <code>${safePath}</code> in this project.</p>
    <a href="${rootHref}">Go to project root</a>
  </main>
</body>
</html>`);
}

function renderDirectoryIndexHtml(
  relativeDir: string,
  entries: Array<{ name: string; isDir: boolean; size?: number }>,
  baseTokenPrefix: string,
): string {
  const titlePath = relativeDir ? `/${relativeDir}` : "/";
  const normalizedBase = baseTokenPrefix.endsWith("/")
    ? baseTokenPrefix
    : `${baseTokenPrefix}/`;
  const dirPrefix = relativeDir ? `${relativeDir.replace(/\/+$/, "")}/` : "";
  const parentLink = relativeDir
    ? `<li><a href="${escapeHtml(normalizedBase + (relativeDir.includes("/") ? relativeDir.slice(0, relativeDir.lastIndexOf("/") + 1) : ""))}">.. (Parent directory)</a></li>`
    : "";
  const rows = entries
    .map((entry) => {
      const href = `${normalizedBase}${encodeURI(dirPrefix + entry.name)}${entry.isDir ? "/" : ""}`;
      const sizeLabel = entry.isDir
        ? "dir"
        : entry.size !== undefined
          ? `${entry.size} B`
          : "";
      return `<li><a href="${escapeHtml(href)}">${escapeHtml(entry.name)}${entry.isDir ? "/" : ""}</a><span>${escapeHtml(sizeLabel)}</span></li>`;
    })
    .join("\n");

  return injectPreviewConsoleBridge(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Index of ${escapeHtml(titlePath)}</title>
  <style>
    :root { color-scheme: dark; }
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #09090b; color: #f4f4f5; padding: 28px; }
    main { max-width: 720px; margin: 0 auto; border: 1px solid #27272a; border-radius: 10px; background: #111114; overflow: hidden; }
    header { padding: 14px 18px; border-bottom: 1px solid #27272a; font-family: ui-monospace, monospace; font-size: 13px; color: #e4e4e7; }
    ul { list-style: none; margin: 0; padding: 8px 0; }
    li { display: flex; justify-content: space-between; align-items: center; padding: 8px 18px; font-size: 13px; }
    li:hover { background: #18181b; }
    a { color: #93c5fd; text-decoration: none; font-family: ui-monospace, monospace; }
    a:hover { text-decoration: underline; }
    span { color: #71717a; font-family: ui-monospace, monospace; font-size: 12px; }
    .empty { padding: 20px 18px; color: #71717a; font-size: 13px; }
  </style>
</head>
<body>
  <main>
    <header>Index of ${escapeHtml(titlePath)}</header>
    ${entries.length === 0 && !parentLink ? '<div class="empty">This directory is empty. No entry HTML file (index.html) found yet.</div>' : `<ul>${parentLink}${rows}</ul>`}
  </main>
</body>
</html>`);
}

async function resolveSafeFileOrDir(
  workspaceRootDir: string,
  safeRel: string,
): Promise<{
  status: "file" | "dir" | "not_found" | "forbidden";
  absolutePath?: string;
  reason?: string;
}> {
  let canonicalBase: string;
  try {
    canonicalBase = await fs.realpath(workspaceRootDir);
  } catch {
    return { status: "not_found" };
  }

  try {
    await assertWorkspacePath(workspaceRootDir, safeRel || ".", false);
  } catch (err) {
    return {
      status: "forbidden",
      reason: err instanceof Error ? err.message : "Forbidden path",
    };
  }

  const target = safeRel
    ? path.resolve(workspaceRootDir, safeRel)
    : workspaceRootDir;

  let lstat: fsSync.Stats;
  try {
    lstat = await fs.lstat(target);
  } catch {
    return { status: "not_found" };
  }

  if (lstat.isSymbolicLink()) {
    try {
      const linkTarget = await fs.readlink(target);
      const resolvedLink = path.resolve(path.dirname(target), linkTarget);
      const rel = path.relative(canonicalBase, resolvedLink);
      if (rel.startsWith("..") || path.isAbsolute(rel)) {
        return {
          status: "forbidden",
          reason: "Symlink pointing outside workspace rejected.",
        };
      }
    } catch {
      return {
        status: "forbidden",
        reason: "Unreadable symlink rejected.",
      };
    }
  }

  try {
    await assertWorkspacePath(workspaceRootDir, safeRel || ".", true);
  } catch (err) {
    return {
      status: "forbidden",
      reason: err instanceof Error ? err.message : "Symlink escaped workspace",
    };
  }

  const canonicalTarget = await fs.realpath(target);
  const stat = await fs.stat(canonicalTarget);
  if (stat.isDirectory()) {
    return { status: "dir", absolutePath: canonicalTarget };
  }
  if (stat.isFile()) {
    return { status: "file", absolutePath: canonicalTarget };
  }
  return { status: "not_found" };
}

function extractRequestedProcessName(
  req: IncomingMessage | Request,
  rawQuery: string,
): { processName?: string; cleanedQuery: string } {
  const headerVal = req.headers["x-eren-process"];
  const headerName =
    typeof headerVal === "string" && headerVal.trim() ? headerVal.trim() : undefined;

  if (!rawQuery || !rawQuery.includes("__eren_proc=")) {
    return { processName: headerName, cleanedQuery: rawQuery };
  }

  try {
    const params = new URLSearchParams(rawQuery.startsWith("?") ? rawQuery.slice(1) : rawQuery);
    const queryName = params.get("__eren_proc")?.trim() || undefined;
    params.delete("__eren_proc");
    const serialized = params.toString();
    return {
      processName: queryName ?? headerName,
      cleanedQuery: serialized ? `?${serialized}` : "",
    };
  } catch {
    return { processName: headerName, cleanedQuery: rawQuery };
  }
}

function serializeParsedBodyFallback(req: IncomingMessage | Request): Buffer | null {
  const expressReq = req as Request;
  if (expressReq.body === undefined || expressReq.body === null) return null;
  if (Buffer.isBuffer(expressReq.body)) return expressReq.body;
  if (typeof expressReq.body === "string") return Buffer.from(expressReq.body, "utf8");
  const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
  if (contentType.includes("application/x-www-form-urlencoded") && typeof expressReq.body === "object") {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(expressReq.body as Record<string, unknown>)) {
      if (v === undefined || v === null) continue;
      params.append(k, String(v));
    }
    return Buffer.from(params.toString(), "utf8");
  }
  return Buffer.from(JSON.stringify(expressReq.body), "utf8");
}

function rewriteRootRelativePreviewUrlsInHtml(
  html: string,
  baseTokenPrefix: string,
): string {
  const normalizedPrefix = baseTokenPrefix.replace(/\/+$/, "");
  if (!normalizedPrefix || normalizedPrefix === "/") return html;
  const escapedPrefix = normalizedPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const alreadyPrefixedRe = new RegExp(`^${escapedPrefix}(?:/|$)`);

  // Rewrite root-relative src/href/action/poster="/..." (skip protocol-relative "//..." and already prefixed).
  let out = html.replace(
    /(\b(?:src|href|action|poster)\s*=\s*["'])\/(?!\/)([^"']*["'])/gi,
    (full, attrHead: string, rest: string) => {
      const candidate = `/${rest.slice(0, -1)}`;
      if (alreadyPrefixedRe.test(candidate)) return full;
      return `${attrHead}${normalizedPrefix}/${rest}`;
    },
  );

  // Rewrite inline module imports like `import RefreshRuntime from "/@react-refresh"`
  out = out.replace(
    /(\b(?:from|import)\s*\(?\s*["'])\/(?!\/)([^"']*["'])/g,
    (full, head: string, rest: string) => {
      const candidate = `/${rest.slice(0, -1)}`;
      if (alreadyPrefixedRe.test(candidate)) return full;
      return `${head}${normalizedPrefix}/${rest}`;
    },
  );

  return out;
}

function rewriteRootRelativePreviewUrlsInJs(
  js: string,
  baseTokenPrefix: string,
): string {
  const normalizedPrefix = baseTokenPrefix.replace(/\/+$/, "");
  if (!normalizedPrefix || normalizedPrefix === "/") return js;
  const escapedPrefix = normalizedPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const alreadyPrefixedRe = new RegExp(`^${escapedPrefix}(?:/|$)`);

  // Rewrite Vite / ESM root-relative imports & exports (`from "/..."`, `import "/..."`, `import("/...")`)
  let out = js.replace(
    /(\b(?:from|import)\s*\(?\s*["'])\/(?!\/)([^"'\n]*["'])/g,
    (full, head: string, rest: string) => {
      const candidate = `/${rest.slice(0, -1)}`;
      if (alreadyPrefixedRe.test(candidate)) return full;
      return `${head}${normalizedPrefix}/${rest}`;
    },
  );

  // Rewrite Vite client internal ping / base path constants if present
  out = out.replace(
    /(["'])\/__vite_ping\1/g,
    `$1${normalizedPrefix}/__vite_ping$1`,
  );
  return out;
}

function rewriteRootRelativePreviewUrlsInCss(
  css: string,
  baseTokenPrefix: string,
): string {
  const normalizedPrefix = baseTokenPrefix.replace(/\/+$/, "");
  if (!normalizedPrefix || normalizedPrefix === "/") return css;
  const escapedPrefix = normalizedPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const alreadyPrefixedRe = new RegExp(`^${escapedPrefix}(?:/|$)`);

  return css.replace(
    /(\burl\(\s*["']?)\/(?!\/)([^"')]+["']?\s*\))/gi,
    (full, head: string, rest: string) => {
      const candidate = `/${rest}`;
      if (alreadyPrefixedRe.test(candidate)) return full;
      return `${head}${normalizedPrefix}/${rest}`;
    },
  );
}

async function proxyToLocalDevServer(input: {
  req: IncomingMessage | Request;
  res: ServerResponse | Response;
  port: number;
  subpathWithQuery: string;
  baseTokenPrefix: string;
  processStartedAt?: number;
}): Promise<void> {
  const { req, res, port, subpathWithQuery, baseTokenPrefix, processStartedAt } = input;
  const method = (req.method || "GET").toUpperCase();
  const targetUrl = new URL(
    subpathWithQuery.startsWith("/") ? subpathWithQuery : `/${subpathWithQuery}`,
    `http://127.0.0.1:${port}`,
  );

  const hostAuthSessionId = (req as Request & { authSessionId?: string }).authSessionId;
  const forwardHeaders: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    const lower = k.toLowerCase();
    if (
      v === undefined ||
      lower === "host" ||
      lower === "connection" ||
      lower === "keep-alive" ||
      lower === "proxy-authenticate" ||
      lower === "proxy-authorization" ||
      lower === "te" ||
      lower === "trailer" ||
      lower === "upgrade" ||
      lower === "accept-encoding" ||
      lower === "x-cosmic-session" ||
      lower === "x-forwarded-user" ||
      lower === "x-forwarded-email" ||
      lower === "x-eren-process"
    ) {
      continue;
    }
    if (lower === "cookie") {
      const safeCookies = filterForwardCookies(Array.isArray(v) ? v.join("; ") : v);
      if (safeCookies) {
        forwardHeaders.cookie = safeCookies;
      }
      continue;
    }
    if (lower === "authorization") {
      const rawAuth = Array.isArray(v) ? v[0] ?? "" : v;
      if (hostAuthSessionId && rawAuth.includes(hostAuthSessionId)) {
        continue;
      }
      forwardHeaders[k] = v;
      continue;
    }
    if (lower === "origin") {
      forwardHeaders.origin = `http://127.0.0.1:${port}`;
      continue;
    }
    if (lower === "referer") {
      forwardHeaders.referer = `http://127.0.0.1:${port}${targetUrl.pathname}`;
      continue;
    }
    forwardHeaders[k] = v;
  }
  forwardHeaders.host = `127.0.0.1:${port}`;
  forwardHeaders["accept-encoding"] = "identity";
  forwardHeaders["x-forwarded-prefix"] = baseTokenPrefix;

  const hasBody = method !== "GET" && method !== "HEAD";
  const parsedFallbackBody =
    hasBody && req.readableEnded ? serializeParsedBodyFallback(req) : null;
  if (parsedFallbackBody) {
    delete forwardHeaders["transfer-encoding"];
    delete forwardHeaders["Transfer-Encoding"];
    forwardHeaders["content-length"] = String(parsedFallbackBody.byteLength);
  }

  const canRetryConnection =
    (method === "GET" || method === "HEAD") &&
    typeof processStartedAt === "number" &&
    Date.now() - processStartedAt < 10_000;
  const maxAttempts = canRetryConnection ? 12 : 1;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const outcome = await new Promise<"done" | "retry_connrefused">((resolve) => {
      const upstreamReq = http.request(
        {
          hostname: "127.0.0.1",
          port,
          method,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          headers: forwardHeaders,
          timeout: 30_000,
        },
        (upstreamRes) => {
          const statusCode = upstreamRes.statusCode ?? 200;
          const contentType = String(upstreamRes.headers["content-type"] ?? "");
          const lowerCt = contentType.toLowerCase();
          const isHtml = lowerCt.includes("text/html");
          const isJs =
            lowerCt.includes("javascript") ||
            lowerCt.includes("ecmascript") ||
            /\.(?:[mc]?js|tsx?|jsx)(\?|$)/i.test(targetUrl.pathname);
          const isCss =
            lowerCt.includes("text/css") ||
            /\.css(\?|$)/i.test(targetUrl.pathname);
          const shouldRewriteText = method !== "HEAD" && (isHtml || isJs || isCss);

          const sanitizedSetCookies = sanitizePreviewSetCookie(
            upstreamRes.headers["set-cookie"],
            baseTokenPrefix,
          );

          for (const [k, v] of Object.entries(upstreamRes.headers)) {
            const lower = k.toLowerCase();
            if (
              v === undefined ||
              lower === "set-cookie" ||
              lower === "content-security-policy" ||
              lower === "content-security-policy-report-only" ||
              lower === "x-frame-options" ||
              lower === "x-content-type-options" ||
              lower === "cache-control" ||
              lower === "content-length" ||
              lower === "transfer-encoding" ||
              lower === "connection"
            ) {
              continue;
            }
            if (lower === "location" && typeof v === "string") {
              const normalizedPrefix = baseTokenPrefix.replace(/\/+$/, "");
              if (v.startsWith("/") && !v.startsWith("//") && !v.startsWith(`${normalizedPrefix}/`) && v !== normalizedPrefix) {
                res.setHeader("Location", `${normalizedPrefix}${v}`);
                continue;
              }
            }
            res.setHeader(k, v);
          }

          if (sanitizedSetCookies.length > 0) {
            res.setHeader("Set-Cookie", sanitizedSetCookies);
          }
          applyPreviewSecurityHeaders(res, {
            preserveScopedSetCookie: sanitizedSetCookies.length > 0,
          });

          if (shouldRewriteText) {
            const chunks: Buffer[] = [];
            let total = 0;
            upstreamRes.on("data", (chunk: Buffer) => {
              total += chunk.length;
              if (total <= 5 * 1024 * 1024) {
                chunks.push(chunk);
              }
            });
            upstreamRes.on("end", () => {
              const rawText = Buffer.concat(chunks).toString("utf8");
              let transformed = rawText;
              if (isHtml) {
                transformed = injectPreviewConsoleBridge(
                  rewriteRootRelativePreviewUrlsInHtml(rawText, baseTokenPrefix),
                  baseTokenPrefix,
                );
              } else if (isJs) {
                transformed = rewriteRootRelativePreviewUrlsInJs(rawText, baseTokenPrefix);
              } else if (isCss) {
                transformed = rewriteRootRelativePreviewUrlsInCss(rawText, baseTokenPrefix);
              }
              const buf = Buffer.from(transformed, "utf8");
              res.setHeader(
                "Content-Type",
                contentType ||
                  (isHtml
                    ? "text/html; charset=utf-8"
                    : isJs
                      ? "application/javascript; charset=utf-8"
                      : "text/css; charset=utf-8"),
              );
              res.setHeader("Content-Length", String(buf.byteLength));
              res.statusCode = statusCode;
              res.end(buf);
              resolve("done");
            });
            upstreamRes.on("error", () => {
              if (!res.headersSent) {
                res.statusCode = 502;
                applyPreviewSecurityHeaders(res);
                res.setHeader("Content-Type", "text/html; charset=utf-8");
              }
              res.end("Bad Gateway from local preview dev server.");
              resolve("done");
            });
            return;
          }

          const rawLen = upstreamRes.headers["content-length"];
          if (rawLen) res.setHeader("Content-Length", rawLen);
          res.statusCode = statusCode;
          if (method === "HEAD") {
            upstreamRes.resume();
            res.end();
            resolve("done");
            return;
          }
          upstreamRes.pipe(res);
          upstreamRes.on("end", () => resolve("done"));
          upstreamRes.on("error", () => resolve("done"));
        },
      );

      upstreamReq.on("timeout", () => {
        upstreamReq.destroy(new Error("Dev server proxy timeout"));
      });

      upstreamReq.on("error", (err: NodeJS.ErrnoException) => {
        if (
          err?.code === "ECONNREFUSED" &&
          attempt + 1 < maxAttempts &&
          !res.headersSent
        ) {
          resolve("retry_connrefused");
          return;
        }
        if (!res.headersSent) {
          res.statusCode = 502;
          applyPreviewSecurityHeaders(res);
          const prefersJson =
            String(req.headers.accept ?? "").includes("application/json") ||
            targetUrl.pathname.startsWith("/api/");
          if (prefersJson) {
            res.setHeader("Content-Type", "application/json; charset=utf-8");
            res.end(
              JSON.stringify({
                ok: false,
                errorCode: "PREVIEW_SERVER_UNREACHABLE",
                error: `Local dev server unreachable on 127.0.0.1:${port} (${err?.code || err?.message || "connection error"}).`,
                port,
              }),
            );
          } else {
            res.setHeader("Content-Type", "text/html; charset=utf-8");
            res.end(
              injectPreviewConsoleBridge(
                `<!doctype html><html><body style="background:#09090b;color:#f4f4f5;font-family:system-ui,sans-serif;padding:24px;"><h2>Dev server unreachable (502)</h2><p>Waiting for local dev server on <code>127.0.0.1:${port}</code> (${escapeHtml(err?.code || err?.message || "unreachable")}).</p></body></html>`,
                baseTokenPrefix,
              ),
            );
          }
        }
        resolve("done");
      });

      if (hasBody) {
        if (parsedFallbackBody) {
          upstreamReq.end(parsedFallbackBody);
        } else if (!req.readableEnded) {
          const onAborted = () => upstreamReq.destroy();
          req.once("aborted", onAborted);
          upstreamReq.once("close", () => req.removeListener("aborted", onAborted));
          req.pipe(upstreamReq);
        } else {
          upstreamReq.end();
        }
      } else {
        upstreamReq.end();
      }
    });

    if (outcome === "done") {
      return;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
}

/**
 * Transparent WebSocket (HMR & full-stack WS) upgrade proxy for `/api/eren/preview/<token>/*`.
 * Returns true if the URL matched the preview token route and was handled (upgraded or rejected).
 */
export function handleErenPreviewWebSocketUpgrade(
  req: IncomingMessage,
  socket: net.Socket,
  head: Buffer,
): boolean {
  const url = req.url ?? "";
  const match = /^\/api\/eren\/preview\/([^/]+)(\/.*|\?.*|$)/.exec(url);
  if (!match) return false;

  const rawParam = match[1] ?? "";
  if (RESERVED_PREVIEW_PATH_SEGMENTS.has(rawParam)) {
    return false;
  }

  let token: string;
  try {
    token = decodeURIComponent(rawParam);
  } catch {
    socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return true;
  }

  const verified = verifyErenPreviewToken(token);
  if (!verified.valid) {
    socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return true;
  }

  const rawRest = match[2] || "/";
  const normalizedRest = rawRest.startsWith("?") ? `/${rawRest}` : rawRest || "/";
  const qIdx = normalizedRest.indexOf("?");
  const pathnamePart = qIdx >= 0 ? normalizedRest.slice(0, qIdx) : normalizedRest;
  const queryPart = qIdx >= 0 ? normalizedRest.slice(qIdx) : "";

  try {
    safePreviewRelativePath(pathnamePart || "/");
  } catch {
    socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return true;
  }

  const { processName, cleanedQuery } = extractRequestedProcessName(req, queryPart);
  const runningProc = getRunningProcessForProject(
    verified.projectId,
    verified.ownerId,
    processName,
  );
  if (
    !runningProc ||
    !runningProc.running ||
    runningProc.port <= 0 ||
    runningProc.ownerId !== verified.ownerId
  ) {
    socket.write("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return true;
  }

  touchProcessActivity(verified.projectId, verified.ownerId, runningProc.name);
  const upstreamPath = `${pathnamePart.startsWith("/") ? pathnamePart : `/${pathnamePart}`}${cleanedQuery}`;
  const headerLines: string[] = [
    `GET ${upstreamPath} HTTP/1.1`,
    `Host: 127.0.0.1:${runningProc.port}`,
    `Origin: http://127.0.0.1:${runningProc.port}`,
  ];

  for (const [k, v] of Object.entries(req.headers)) {
    const lower = k.toLowerCase();
    if (
      v === undefined ||
      lower === "host" ||
      lower === "origin" ||
      lower === "x-cosmic-session" ||
      lower === "x-forwarded-user" ||
      lower === "x-forwarded-email" ||
      lower === "x-eren-process"
    ) {
      continue;
    }
    if (lower === "cookie") {
      const safeCookies = filterForwardCookies(Array.isArray(v) ? v.join("; ") : v);
      if (safeCookies) {
        headerLines.push(`Cookie: ${safeCookies}`);
      }
      continue;
    }
    if (Array.isArray(v)) {
      for (const item of v) {
        headerLines.push(`${k}: ${item}`);
      }
    } else {
      headerLines.push(`${k}: ${v}`);
    }
  }

  const upstreamSocket = net.connect(runningProc.port, "127.0.0.1");
  upstreamSocket.setNoDelay(true);
  socket.setNoDelay(true);

  let lastTouchAt = Date.now();
  const maybeTouch = () => {
    const now = Date.now();
    if (now - lastTouchAt >= 10_000) {
      lastTouchAt = now;
      touchProcessActivity(verified.projectId, verified.ownerId, runningProc.name, now);
    }
  };

  let closed = false;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (!upstreamSocket.destroyed) upstreamSocket.destroy();
    if (!socket.destroyed) socket.destroy();
  };

  upstreamSocket.once("connect", () => {
    upstreamSocket.write(`${headerLines.join("\r\n")}\r\n\r\n`);
    if (head && head.length > 0) {
      upstreamSocket.write(head);
    }
    upstreamSocket.pipe(socket);
    socket.pipe(upstreamSocket);
  });

  socket.on("data", maybeTouch);
  upstreamSocket.on("data", maybeTouch);

  upstreamSocket.on("error", () => {
    if (!closed && !socket.destroyed && !socket.writableEnded) {
      try {
        socket.write("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
      } catch {
        // ignore write after close
      }
    }
    cleanup();
  });
  socket.on("error", cleanup);
  upstreamSocket.on("close", cleanup);
  socket.on("close", cleanup);

  return true;
}

export function attachErenPreviewWebSocketHandler(server: http.Server): void {
  server.on("upgrade", (req, socket, head) => {
    handleErenPreviewWebSocketUpgrade(req, socket as net.Socket, head);
  });
}

export async function serveErenPreviewRequest(input: {
  token: string;
  rawSubpath: string;
  baseTokenPrefix: string;
  req: IncomingMessage | Request;
  res: ServerResponse | Response;
  workspaceRootOverride?: string;
}): Promise<void> {
  const { token, rawSubpath, baseTokenPrefix, req, res, workspaceRootOverride } = input;
  applyPreviewSecurityHeaders(res);

  const method = (req.method || "GET").toUpperCase();
  if (!ALLOWED_DEV_PROXY_METHODS.has(method)) {
    res.statusCode = 405;
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.end(`Method '${method}' is not allowed on the preview server.`);
    return;
  }

  const verified = verifyErenPreviewToken(token);
  if (!verified.valid) {
    res.statusCode = 403;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(
      injectPreviewConsoleBridge(
        `<!doctype html><html><body style="background:#09090b;color:#fca5a5;font-family:system-ui,sans-serif;padding:24px;"><h2>Preview token ${escapeHtml(verified.reason)}</h2><p>Refresh the preview panel to request a new preview token.</p></body></html>`,
      ),
    );
    return;
  }

  // Check if an active dev-server process is running for this project (full-stack HTTP proxy).
  const queryIdx = rawSubpath.indexOf("?");
  const pathnamePart = queryIdx >= 0 ? rawSubpath.slice(0, queryIdx) : rawSubpath;
  const queryPart = queryIdx >= 0 ? rawSubpath.slice(queryIdx) : "";
  const { processName, cleanedQuery } = extractRequestedProcessName(req, queryPart);
  const runningProc = getRunningProcessForProject(
    verified.projectId,
    verified.ownerId,
    processName,
  );

  if (
    runningProc &&
    runningProc.running &&
    runningProc.port > 0 &&
    runningProc.ownerId === verified.ownerId
  ) {
    // Still run traversal check on the pathname before proxying
    try {
      safePreviewRelativePath(pathnamePart || "/");
    } catch {
      res.statusCode = 403;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end("Unsafe path rejected.");
      return;
    }
    touchProcessActivity(verified.projectId, verified.ownerId, runningProc.name);
    await proxyToLocalDevServer({
      req,
      res,
      port: runningProc.port,
      subpathWithQuery: `${pathnamePart.startsWith("/") ? pathnamePart : `/${pathnamePart}`}${cleanedQuery}`,
      baseTokenPrefix,
      processStartedAt: runningProc.startedAt,
    });
    return;
  }

  // Static workspace fallback remains read-only (GET/HEAD only).
  if (method !== "GET" && method !== "HEAD") {
    res.statusCode = 405;
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.end("Static preview server is read-only (GET/HEAD only). Start a dev server to proxy API mutations.");
    return;
  }

  let safeRel: string;
  try {
    safeRel = safePreviewRelativePath(pathnamePart);
  } catch (err) {
    res.statusCode = 403;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(
      injectPreviewConsoleBridge(
        `<!doctype html><html><body style="background:#09090b;color:#fca5a5;font-family:system-ui,sans-serif;padding:24px;"><h2>Access denied</h2><p>${escapeHtml(err instanceof Error ? err.message : "Unsafe path")}</p></body></html>`,
      ),
    );
    return;
  }

  const rootDir =
    workspaceRootOverride ??
    workspacePath(verified.ownerId, verified.projectId);
  if (!fsSync.existsSync(rootDir)) {
    try {
      await ensureWorkspace(verified.ownerId, verified.projectId);
    } catch {
      // ignore if workspace doesn't exist yet
    }
  }

  const resolved = await resolveSafeFileOrDir(rootDir, safeRel);
  if (resolved.status === "forbidden") {
    res.statusCode = 403;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(
      injectPreviewConsoleBridge(
        `<!doctype html><html><body style="background:#09090b;color:#fca5a5;font-family:system-ui,sans-serif;padding:24px;"><h2>Forbidden</h2><p>${escapeHtml(resolved.reason || "Blocked path")}</p></body></html>`,
        baseTokenPrefix,
      ),
    );
    return;
  }

  // If requesting an unprefixed asset/file and a verified build folder (dist/ or build/ or out/) exists, resolve within it cleanly.
  if (resolved.status === "not_found" && safeRel && !safeRel.startsWith("dist/") && !safeRel.startsWith("build/") && !safeRel.startsWith("out/")) {
    for (const buildRoot of ["dist", "build", "out"]) {
      const candidateBuildRel = `${buildRoot}/${safeRel}`;
      const buildAsset = await resolveSafeFileOrDir(rootDir, candidateBuildRel);
      if (buildAsset.status === "file" && buildAsset.absolutePath) {
        await sendStaticFile({
          res,
          req,
          absolutePath: buildAsset.absolutePath,
          baseTokenPrefix,
        });
        return;
      }
    }
  }

  if (resolved.status === "not_found" || !resolved.absolutePath) {
    res.statusCode = 404;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(renderFriendly404Html(safeRel || "/", baseTokenPrefix));
    return;
  }

  if (resolved.status === "dir") {
    const candidateEntries =
      safeRel === ""
        ? [
            "index.html",
            "index.htm",
            "dist/index.html",
            "build/index.html",
            "out/index.html",
            "public/index.html",
          ]
        : ["index.html", "index.htm"];

    for (const candidate of candidateEntries) {
      const candidateRel = safeRel ? `${safeRel}/${candidate}` : candidate;
      const indexRes = await resolveSafeFileOrDir(rootDir, candidateRel);
      if (indexRes.status === "file" && indexRes.absolutePath) {
        const st = await fs.stat(indexRes.absolutePath).catch(() => null);
        if (st && st.size > 0) {
          await sendStaticFile({
            res,
            req,
            absolutePath: indexRes.absolutePath,
            baseTokenPrefix,
          });
          return;
        }
      }
    }

    // Never silently serve a directory listing or blank page on root `/` when no verified static build/entry exists.
    if (safeRel === "") {
      const lastHistory = getLastProcessHistoryForProject(verified.projectId, verified.ownerId);
      const pkgPath = path.join(rootDir, "package.json");
      let hasServerScript = false;
      if (fsSync.existsSync(pkgPath)) {
        try {
          const pkg = JSON.parse(await fs.readFile(pkgPath, "utf8")) as {
            scripts?: Record<string, string>;
          };
          hasServerScript = Boolean(pkg?.scripts?.dev?.trim() || pkg?.scripts?.start?.trim());
        } catch {
          // ignore
        }
      }

      const crashed = lastHistory && !lastHistory.running && lastHistory.state === "crashed";
      const errorCode = crashed
        ? "PREVIEW_SERVER_CRASHED"
        : hasServerScript
          ? "PREVIEW_SERVER_STOPPED"
          : "PREVIEW_STATIC_FALLBACK_UNAVAILABLE";
      const diagnosticMessage = crashed
        ? `Preview dev server '${lastHistory.name}' crashed unexpectedly (exit code ${lastHistory.exitCode ?? "unknown"}): ${lastHistory.failureReason || "process terminated"}.`
        : hasServerScript
          ? "No active dev server is running and no verified static build (dist/index.html or build/index.html) exists."
          : "No verified static entry file (index.html, dist/index.html, build/index.html) exists in this project yet.";

      res.statusCode = 503;
      const prefersJson = String(req.headers.accept ?? "").includes("application/json");
      if (prefersJson) {
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.end(
          JSON.stringify({
            ok: false,
            errorCode,
            error: diagnosticMessage,
            ...(lastHistory
              ? {
                  processName: lastHistory.name,
                  port: lastHistory.port,
                  state: lastHistory.state,
                  exitCode: lastHistory.exitCode,
                  restartCount: lastHistory.restartCount,
                  logsTail: lastHistory.logs.slice(-8),
                }
              : {}),
          }),
        );
      } else {
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end(
          injectPreviewConsoleBridge(
            `<!doctype html><html lang="en"><head><meta charset="utf-8"/><title>Preview Unavailable</title><style>body{margin:0;font-family:system-ui,-apple-system,sans-serif;background:#09090b;color:#f4f4f5;padding:28px;}main{max-width:580px;margin:0 auto;border:1px solid #27272a;border-radius:10px;background:#111114;padding:20px;}h1{margin:0 0 8px;font-size:17px;}p{color:#a1a1aa;font-size:13px;line-height:1.5;}code{font-family:ui-monospace,monospace;background:#18181b;padding:2px 6px;border-radius:4px;}</style></head><body><main><h1>Preview server not ready</h1><p><code>${escapeHtml(errorCode)}</code>: ${escapeHtml(diagnosticMessage)}</p>${lastHistory?.logs.length ? `<pre style="background:#18181b;padding:10px;border-radius:6px;overflow:auto;font-size:11px;color:#d4d4d8;">${escapeHtml(lastHistory.logs.slice(-6).join("\n"))}</pre>` : ""}</main></body></html>`,
            baseTokenPrefix,
          ),
        );
      }
      return;
    }

    const entriesRaw = await fs.readdir(resolved.absolutePath, {
      withFileTypes: true,
    });
    const visible: Array<{ name: string; isDir: boolean; size?: number }> = [];
    for (const entry of entriesRaw.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isSymbolicLink()) continue;
      const candidateRel = safeRel ? `${safeRel}/${entry.name}` : entry.name;
      if (
        BLOCKED_PREVIEW_SEGMENTS.test(candidateRel) ||
        PROTECTED_AUTH_FILE.test(candidateRel)
      ) {
        continue;
      }
      if (entry.isDirectory()) {
        visible.push({ name: entry.name, isDir: true });
      } else if (entry.isFile()) {
        const st = await fs.stat(path.join(resolved.absolutePath, entry.name));
        visible.push({ name: entry.name, isDir: false, size: st.size });
      }
    }
    const indexHtml = renderDirectoryIndexHtml(safeRel, visible, baseTokenPrefix);
    const buf = Buffer.from(indexHtml, "utf8");
    res.statusCode = 200;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Content-Length", String(buf.byteLength));
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    res.end(buf);
    return;
  }

  await sendStaticFile({
    res,
    req,
    absolutePath: resolved.absolutePath,
    baseTokenPrefix,
  });
}

async function sendStaticFile(input: {
  res: ServerResponse | Response;
  req: IncomingMessage | Request;
  absolutePath: string;
  baseTokenPrefix?: string;
}): Promise<void> {
  const { res, req, absolutePath, baseTokenPrefix } = input;
  const stat = await fs.stat(absolutePath);
  if (stat.size > EREN_PREVIEW_MAX_FILE_BYTES) {
    res.statusCode = 413;
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.end("Preview file exceeds 20 MB limit.");
    return;
  }

  const mime = getMimeTypeForPath(absolutePath);
  const isHtml =
    mime.startsWith("text/html") ||
    path.extname(absolutePath).toLowerCase() === ".html" ||
    path.extname(absolutePath).toLowerCase() === ".htm";

  if (isHtml) {
    const rawHtml = await fs.readFile(absolutePath, "utf8");
    const rewrittenHtml = baseTokenPrefix
      ? rewriteRootRelativePreviewUrlsInHtml(rawHtml, baseTokenPrefix)
      : rawHtml;
    const bridgedHtml = injectPreviewConsoleBridge(rewrittenHtml, baseTokenPrefix);
    const buf = Buffer.from(bridgedHtml, "utf8");
    res.statusCode = 200;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Content-Length", String(buf.byteLength));
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    res.end(buf);
    return;
  }

  res.statusCode = 200;
  res.setHeader("Content-Type", mime);
  res.setHeader("Content-Length", String(stat.size));
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  await new Promise<void>((resolve) => {
    const stream = fsSync.createReadStream(absolutePath);
    const done = () => resolve();
    res.once("finish", done);
    res.once("close", done);
    stream.once("error", () => {
      if (!res.headersSent) {
        res.statusCode = 500;
      }
      if (!res.writableEnded) {
        res.end();
      }
      resolve();
    });
    stream.pipe(res);
  });
}

/**
 * Reusable standalone HTTP handler for `/api/eren/preview/<token>/*`.
 * Also used by 5A agent preview_check / preview_screenshot tools so they exercise
 * the exact same preview server, headers, and console bridge.
 */
export function createErenPreviewHttpHandler(options?: {
  workspaceRootOverride?: string;
}): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    const prefixMatch = /^\/api\/eren\/preview\/([^/]+)(\/.*)?$/.exec(
      parsed.pathname,
    );
    if (!prefixMatch) {
      applyPreviewSecurityHeaders(res);
      res.statusCode = 404;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end("Not found");
      return;
    }
    let token: string;
    try {
      token = decodeURIComponent(prefixMatch[1]!);
    } catch {
      applyPreviewSecurityHeaders(res);
      res.statusCode = 400;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end("Invalid preview token encoding");
      return;
    }
    const rest = prefixMatch[2];
    if (rest === undefined) {
      applyPreviewSecurityHeaders(res);
      res.statusCode = 302;
      res.setHeader(
        "Location",
        `/api/eren/preview/${encodeURIComponent(token)}/${parsed.search}`,
      );
      res.end();
      return;
    }
    await serveErenPreviewRequest({
      token,
      rawSubpath: `${rest}${parsed.search}`,
      baseTokenPrefix: `/api/eren/preview/${encodeURIComponent(token)}`,
      req,
      res,
      workspaceRootOverride: options?.workspaceRootOverride,
    });
  };
}

// ============================================================================
// Live Reload Debounced Watcher + Event Hub
// ============================================================================

export type ErenPreviewSseEvent =
  | {
      type: "file_changed";
      projectId: string;
      paths: string[];
      timestamp: string;
    }
  | {
      type: "process_status";
      projectId: string;
      name: string;
      running: boolean;
      port: number;
      state?: TerminalProcessState;
      healthStatus?: TerminalProcessHealthStatus;
      restartCount?: number;
      lastRestartAt?: number;
      exitCode?: number | null;
      failureReason?: string;
      timestamp: string;
    }
  | {
      type: "process_log";
      projectId: string;
      name: string;
      line: string;
      timestamp: string;
    };

type PreviewChannel = {
  ownerId: string;
  projectId: string;
  listeners: Set<(ev: ErenPreviewSseEvent) => void>;
  watcher: fsSync.FSWatcher | null;
  unsubscribeProc: (() => void) | null;
  debounceTimer: NodeJS.Timeout | null;
  pendingPaths: Set<string>;
};

const previewChannels = new Map<string, PreviewChannel>();

function previewChannelKey(ownerId: string, projectId: string): string {
  return `${ownerId}::${projectId}`;
}

function flushDebouncedPreviewReload(channel: PreviewChannel): void {
  if (channel.debounceTimer) {
    clearTimeout(channel.debounceTimer);
    channel.debounceTimer = null;
  }
  if (channel.pendingPaths.size === 0) return;
  const paths = Array.from(channel.pendingPaths);
  channel.pendingPaths.clear();
  const ev: ErenPreviewSseEvent = {
    type: "file_changed",
    projectId: channel.projectId,
    paths,
    timestamp: new Date().toISOString(),
  };
  for (const listener of channel.listeners) {
    try {
      listener(ev);
    } catch {
      // ignore subscriber failure
    }
  }
}

function scheduleDebouncedPreviewReload(
  channel: PreviewChannel,
  changedPath: string,
  debounceMs = EREN_PREVIEW_WATCH_DEBOUNCE_MS,
): void {
  if (
    !changedPath ||
    changedPath.includes(".cosmic-") && changedPath.endsWith(".tmp") ||
    BLOCKED_PREVIEW_SEGMENTS.test(changedPath.replaceAll("\\", "/"))
  ) {
    return;
  }
  channel.pendingPaths.add(changedPath.replaceAll("\\", "/"));
  if (channel.debounceTimer) {
    clearTimeout(channel.debounceTimer);
  }
  channel.debounceTimer = setTimeout(() => {
    flushDebouncedPreviewReload(channel);
  }, debounceMs);
  channel.debounceTimer.unref?.();
}

export function notifyErenPreviewFileChanged(
  ownerId: string,
  projectId: string,
  filePath = "",
  debounceMs = EREN_PREVIEW_WATCH_DEBOUNCE_MS,
): void {
  const channel = previewChannels.get(previewChannelKey(ownerId, projectId));
  if (!channel) return;
  scheduleDebouncedPreviewReload(
    channel,
    filePath || "index.html",
    debounceMs,
  );
}

export async function subscribeErenPreviewEvents(input: {
  ownerId: string;
  projectId: string;
  debounceMs?: number;
  workspaceRootOverride?: string;
  onEvent: (ev: ErenPreviewSseEvent) => void;
}): Promise<() => void> {
  const {
    ownerId,
    projectId,
    debounceMs = EREN_PREVIEW_WATCH_DEBOUNCE_MS,
    workspaceRootOverride,
    onEvent,
  } = input;
  const key = previewChannelKey(ownerId, projectId);
  let channel = previewChannels.get(key);
  if (!channel) {
    const dir = workspaceRootOverride ?? (await ensureWorkspace(ownerId, projectId));
    channel = {
      ownerId,
      projectId,
      listeners: new Set(),
      watcher: null,
      unsubscribeProc: null,
      debounceTimer: null,
      pendingPaths: new Set(),
    };
    const capturedChannel = channel;
    try {
      capturedChannel.watcher = fsSync.watch(
        dir,
        { recursive: true },
        (_eventType, filename) => {
          const rel = filename ? String(filename) : "";
          if (!rel) return;
          scheduleDebouncedPreviewReload(capturedChannel, rel, debounceMs);
        },
      );
      capturedChannel.watcher.on("error", () => {
        // Ignore transient watch errors on deleted subdirs
      });
    } catch {
      try {
        capturedChannel.watcher = fsSync.watch(dir, (_eventType, filename) => {
          const rel = filename ? String(filename) : "index.html";
          scheduleDebouncedPreviewReload(capturedChannel, rel, debounceMs);
        });
      } catch {
        capturedChannel.watcher = null;
      }
    }

    capturedChannel.unsubscribeProc = subscribeProcessUpdates(
      projectId,
      (procEv) => {
        const now = new Date().toISOString();
        let sseEv: ErenPreviewSseEvent;
        if (procEv.type === "log") {
          sseEv = {
            type: "process_log",
            projectId,
            name: procEv.name,
            line: procEv.line,
            timestamp: now,
          };
        } else {
          sseEv = {
            type: "process_status",
            projectId,
            name: procEv.name,
            running: procEv.type === "started",
            port: procEv.type === "started" || procEv.type === "restarting" ? procEv.port : 0,
            ...(procEv.type === "restarting" ? { state: "restarting" as const, healthStatus: "starting" as const } : {}),
            ...(procEv.type !== "restarting" && procEv.state ? { state: procEv.state } : {}),
            ...(procEv.type !== "restarting" && procEv.healthStatus ? { healthStatus: procEv.healthStatus } : {}),
            ...(typeof procEv.restartCount === "number" ? { restartCount: procEv.restartCount } : {}),
            ...(procEv.type !== "restarting" && procEv.lastRestartAt ? { lastRestartAt: procEv.lastRestartAt } : {}),
            ...(procEv.type === "stopped" && procEv.code !== undefined ? { exitCode: procEv.code } : {}),
            ...(procEv.type === "stopped" && procEv.failureReason ? { failureReason: procEv.failureReason } : {}),
            ...(procEv.type === "restarting" && procEv.reason ? { failureReason: procEv.reason } : {}),
            timestamp: now,
          };
        }
        for (const listener of capturedChannel.listeners) {
          try {
            listener(sseEv);
          } catch {
            // ignore
          }
        }
      },
      ownerId,
    );
    previewChannels.set(key, capturedChannel);
  }

  channel.listeners.add(onEvent);

  return () => {
    const current = previewChannels.get(key);
    if (!current) return;
    current.listeners.delete(onEvent);
    if (current.listeners.size === 0) {
      if (current.debounceTimer) clearTimeout(current.debounceTimer);
      current.watcher?.close();
      current.unsubscribeProc?.();
      previewChannels.delete(key);
    }
  };
}

// ============================================================================
// Project Preview Info + Safe Read-Only Tree
// ============================================================================

export interface ErenPreviewFileNode {
  path: string;
  name: string;
  type: "file" | "directory";
  size?: number;
  modifiedAt?: string;
}

export interface ErenPreviewProjectInfo {
  projectId: string;
  hasEntryFile: boolean;
  entryFiles: string[];
  defaultEntryPath: string;
  hasDevScript: boolean;
  hasStartScript: boolean;
  devScriptName: "dev" | "start" | null;
  devScriptCommand: string | null;
  terminalMode: "shell" | "checks";
  devServer: {
    running: boolean;
    name?: string;
    port?: number;
    pid?: number;
    state?: TerminalProcessState;
    healthStatus?: TerminalProcessHealthStatus;
    exitCode?: number | null;
    failureReason?: string;
    restartCount?: number;
    lastRestartAt?: number;
    startedAt?: number;
    logs: string[];
  };
  processes?: Array<{
    name: string;
    port: number;
    running: boolean;
    state: TerminalProcessState;
    healthStatus: TerminalProcessHealthStatus;
    restartCount: number;
    startedAt: number;
    lastActivityAt: number;
  }>;
}

export async function listPreviewWorkspaceTree(
  ownerId: string,
  projectId: string,
  maxEntries = 1000,
): Promise<ErenPreviewFileNode[]> {
  const rootDir = await ensureWorkspace(ownerId, projectId);
  const out: ErenPreviewFileNode[] = [];

  const walk = async (absDir: string, relDir: string): Promise<void> => {
    if (out.length >= maxEntries) return;
    let entries: fsSync.Dirent[];
    try {
      entries = await fs.readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    const sorted = entries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    for (const entry of sorted) {
      if (out.length >= maxEntries) break;
      if (entry.isSymbolicLink()) continue;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (
        BLOCKED_PREVIEW_SEGMENTS.test(rel) ||
        PROTECTED_AUTH_FILE.test(rel)
      ) {
        continue;
      }
      if (entry.isDirectory()) {
        out.push({ path: rel, name: entry.name, type: "directory" });
        await walk(path.join(absDir, entry.name), rel);
      } else if (entry.isFile()) {
        try {
          const st = await fs.stat(path.join(absDir, entry.name));
          out.push({
            path: rel,
            name: entry.name,
            type: "file",
            size: st.size,
            modifiedAt: st.mtime.toISOString(),
          });
        } catch {
          // skip disappearing file
        }
      }
    }
  };

  await walk(rootDir, "");
  return out;
}

export async function readPreviewWorkspaceFileText(
  ownerId: string,
  projectId: string,
  rawPath: string,
): Promise<{ path: string; content: string; size: number; isBinary: boolean }> {
  const rootDir = await ensureWorkspace(ownerId, projectId);
  const safeRel = safePreviewRelativePath(rawPath);
  if (!safeRel) {
    throw new Error("A file path is required.");
  }
  const resolved = await resolveSafeFileOrDir(rootDir, safeRel);
  if (resolved.status !== "file" || !resolved.absolutePath) {
    throw new Error("File not found or not readable.");
  }
  const st = await fs.stat(resolved.absolutePath);
  if (st.size > 500_000) {
    return {
      path: safeRel,
      content: `/* File is ${Math.round(st.size / 1024)} KB — too large to display inline. */`,
      size: st.size,
      isBinary: true,
    };
  }
  const buf = await fs.readFile(resolved.absolutePath);
  if (buf.includes(0)) {
    return {
      path: safeRel,
      content: `/* Binary asset (${safeRel}, ${st.size} bytes). */`,
      size: st.size,
      isBinary: true,
    };
  }
  return {
    path: safeRel,
    content: buf.toString("utf8"),
    size: st.size,
    isBinary: false,
  };
}

export async function getErenPreviewProjectInfo(
  ownerId: string,
  projectId: string,
): Promise<ErenPreviewProjectInfo> {
  const rootDir = await ensureWorkspace(ownerId, projectId);
  const tree = await listPreviewWorkspaceTree(ownerId, projectId, 500);
  const filePaths = tree.filter((n) => n.type === "file").map((n) => n.path);

  const htmlFiles = filePaths.filter((p) => /\.html?$/i.test(p));
  const preferredOrder = [
    "index.html",
    "index.htm",
    "public/index.html",
    "dist/index.html",
  ];
  const entryFiles = [
    ...preferredOrder.filter((p) => htmlFiles.includes(p)),
    ...htmlFiles.filter((p) => !preferredOrder.includes(p)),
  ];

  let hasDevScript = false;
  let hasStartScript = false;
  let devScriptName: "dev" | "start" | null = null;
  let devScriptCommand: string | null = null;

  const pkgPath = path.join(rootDir, "package.json");
  if (fsSync.existsSync(pkgPath)) {
    try {
      const raw = await fs.readFile(pkgPath, "utf8");
      const pkg = JSON.parse(raw) as {
        scripts?: Record<string, string>;
      };
      const devCmd = pkg?.scripts?.dev;
      const startCmd = pkg?.scripts?.start;
      hasStartScript = typeof startCmd === "string" && startCmd.trim().length > 0;
      if (typeof devCmd === "string" && devCmd.trim()) {
        hasDevScript = true;
        devScriptName = "dev";
        devScriptCommand = devCmd.trim();
      } else if (hasStartScript) {
        hasDevScript = true;
        devScriptName = "start";
        devScriptCommand = startCmd!.trim();
      }
    } catch {
      // ignore invalid package.json
    }
  }

  const runningProc = getRunningProcessForProject(projectId, ownerId);
  const runningProcs = getRunningProcessesForProject(projectId, ownerId);
  const history = getLastProcessHistoryForProject(projectId, ownerId);

  let devServer: ErenPreviewProjectInfo["devServer"];
  if (runningProc && runningProc.running) {
    const tcpAlive = runningProc.port > 0 ? await probeTcpPort("127.0.0.1", runningProc.port, 120) : false;
    devServer = {
      running: true,
      name: runningProc.name,
      port: runningProc.port,
      pid: runningProc.pid,
      state: tcpAlive ? "listening" : runningProc.state,
      healthStatus: tcpAlive ? "healthy" : runningProc.healthStatus,
      exitCode: runningProc.exitCode,
      ...(runningProc.failureReason ? { failureReason: runningProc.failureReason } : {}),
      restartCount: runningProc.restartCount,
      ...(runningProc.lastRestartAt ? { lastRestartAt: runningProc.lastRestartAt } : {}),
      startedAt: runningProc.startedAt,
      logs: runningProc.logs.slice(-200),
    };
  } else if (history) {
    devServer = {
      running: false,
      name: history.name,
      port: history.port,
      pid: history.pid,
      state: history.state,
      healthStatus: history.healthStatus,
      exitCode: history.exitCode,
      ...(history.failureReason ? { failureReason: history.failureReason } : {}),
      restartCount: history.restartCount,
      ...(history.lastRestartAt ? { lastRestartAt: history.lastRestartAt } : {}),
      startedAt: history.startedAt,
      logs: history.logs.slice(-200),
    };
  } else {
    devServer = {
      running: false,
      state: "stopped",
      healthStatus: "dead",
      restartCount: 0,
      logs: [],
    };
  }

  return {
    projectId,
    hasEntryFile: entryFiles.length > 0,
    entryFiles,
    defaultEntryPath: entryFiles[0] ?? "",
    hasDevScript,
    hasStartScript,
    devScriptName,
    devScriptCommand,
    terminalMode: isShellTerminalMode() ? "shell" : "checks",
    devServer,
    processes: runningProcs.map((proc) => ({
      name: proc.name,
      port: proc.port,
      running: proc.running,
      state: proc.state,
      healthStatus: proc.healthStatus,
      restartCount: proc.restartCount,
      startedAt: proc.startedAt,
      lastActivityAt: proc.lastActivityAt,
    })),
  };
}

export async function issuePreviewTokenForUser(
  userId: string,
  projectId: string,
): Promise<{
  token: string;
  expiresAt: number;
  previewBaseUrl: string;
  info: ErenPreviewProjectInfo;
}> {
  const access = await resolveWorkspaceAccess(userId, projectId);
  if (!access || !canReadWorkspace(access.role)) {
    throw new Error("Workspace access denied for preview.");
  }
  const { token, expiresAt } = createErenPreviewToken({
    ownerId: access.ownerId,
    projectId: access.projectId,
  });
  const info = await getErenPreviewProjectInfo(
    access.ownerId,
    access.projectId,
  );
  return {
    token,
    expiresAt,
    previewBaseUrl: `/api/eren/preview/${encodeURIComponent(token)}/`,
    info,
  };
}
