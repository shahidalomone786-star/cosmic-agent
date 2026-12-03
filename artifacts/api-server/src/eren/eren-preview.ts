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
  checkProcessHealth,
  diagnoseProcessFailureLogs,
  getBackendProcessForProject,
  getLastProcessHistoryForProject,
  getRunningProcessesForProject,
  getRunningProcessForProject,
  isShellTerminalMode,
  markProjectProcessesStale,
  probeHttpEndpoint,
  probeTcpPort,
  recordPreviewWsEvent,
  subscribeProcessUpdates,
  type PreviewHttpHealthStatus,
  type PreviewProcessRole,
  type PreviewWsConnectionStatus,
  touchProcessActivity,
  type TerminalProcessHealthStatus,
  type TerminalProcessState,
} from "./eren-terminal";
import {
  detectPreviewProjectRuntime,
  type PreviewProjectRuntimeDetection,
} from "./preview-runtime-detector";

export const EREN_PREVIEW_CSP =
  "sandbox allow-scripts allow-forms allow-modals allow-popups";
export const EREN_PREVIEW_TOKEN_TTL_MS = 60 * 60 * 1000; // 1 hour
export const EREN_PREVIEW_WATCH_DEBOUNCE_MS = 300;
export const EREN_PREVIEW_MAX_FILE_BYTES = 50 * 1024 * 1024;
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
  "diagnostics",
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
const BLOCKED_DEV_PROXY_SEGMENTS =
  /(^|\/)(\.git|\.env(?:\..*)?|secrets?|credentials?)(\/|$)|(^|\/).*?\.(pem|key|p12|pfx|crt)$/i;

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
  // Sandboxed preview iframes omit allow-same-origin, so Chromium/Firefox/Safari
  // run the document with an opaque `Origin: null` and enforce CORS on ESM scripts,
  // fetch(), XHR, and EventSource requests back to `/api/eren/preview/<token>/*`.
  target.setHeader("Access-Control-Allow-Origin", "*");
  target.setHeader(
    "Access-Control-Allow-Methods",
    "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS",
  );
  target.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, X-Requested-With, Accept, Range, X-Eren-Process",
  );
  target.setHeader(
    "Access-Control-Expose-Headers",
    "Content-Range, Accept-Ranges, Content-Length, Content-Type",
  );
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

export function safePreviewRelativePath(
  rawPath: string,
  options?: { forDevServerProxy?: boolean },
): string {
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
  const blockedPattern = options?.forDevServerProxy
    ? BLOCKED_DEV_PROXY_SEGMENTS
    : BLOCKED_PREVIEW_SEGMENTS;
  if (
    normalized === ".." ||
    normalized.startsWith("../") ||
    path.posix.isAbsolute(normalized) ||
    /^[a-zA-Z]:/.test(slashed) ||
    blockedPattern.test(normalized)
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
  function installSafeStorage(name) {
    try {
      var s = window[name];
      var k = "__eren_probe__";
      s.setItem(k, "1");
      s.removeItem(k);
    } catch (_) {
      var store = Object.create(null);
      var shim = {
        getItem: function(key) { return Object.prototype.hasOwnProperty.call(store, String(key)) ? store[String(key)] : null; },
        setItem: function(key, val) { store[String(key)] = String(val); },
        removeItem: function(key) { delete store[String(key)]; },
        clear: function() { store = Object.create(null); },
        key: function(i) { var keys = Object.keys(store); return i >= 0 && i < keys.length ? keys[i] : null; },
        get length() { return Object.keys(store).length; }
      };
      try {
        Object.defineProperty(window, name, { value: shim, configurable: true });
      } catch (_) {}
    }
  }
  installSafeStorage("localStorage");
  installSafeStorage("sessionStorage");
  (function installSafeCookie() {
    try {
      void document.cookie;
    } catch (_) {
      var jar = Object.create(null);
      try {
        Object.defineProperty(document, "cookie", {
          configurable: true,
          get: function() {
            return Object.keys(jar).map(function(k) { return k + "=" + jar[k]; }).join("; ");
          },
          set: function(val) {
            var first = String(val).split(";")[0] || "";
            var eq = first.indexOf("=");
            if (eq > 0) {
              var key = first.slice(0, eq).trim();
              var v = first.slice(eq + 1).trim();
              if (/max-age\s*=\s*0/i.test(String(val))) {
                delete jar[key];
              } else if (key) {
                jar[key] = v;
              }
            }
          }
        });
      } catch (_) {}
    }
  })();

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
      var msg = args.map(formatArg).join(" ");
      send({
        type: "console",
        level: level === "debug" ? "log" : level,
        message: msg
      });
      if (/\\[vite\\]\\s+connected\\./i.test(msg)) {
        send({ type: "hmr_status", level: "info", status: "connected", message: msg });
      } else if (/\\[vite\\]\\s+hot updated/i.test(msg) || /\\[HMR\\]/i.test(msg)) {
        send({ type: "hmr_status", level: "info", status: "connected", message: msg });
      } else if (/\\[vite\\]\\s+server connection lost/i.test(msg)) {
        send({ type: "hmr_status", level: "warn", status: "disconnected", message: msg });
      }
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
  function emitNav() {
    send({ type: "navigation", level: "info", url: location.pathname + location.search + location.hash });
  }
  window.addEventListener("popstate", emitNav);
  window.addEventListener("hashchange", emitNav);
  try {
    ["pushState", "replaceState"].forEach(function(fn) {
      var origHist = history[fn];
      if (typeof origHist === "function") {
        history[fn] = function() {
          var r = origHist.apply(this, arguments);
          emitNav();
          return r;
        };
      }
    });
  } catch (_) {}
  function notifyReady() {
    send({ type: "ready", level: "info", message: "Preview ready", url: location.pathname + location.search });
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
  var initialAppPath = "/";
  try {
    var curPath = String(location.pathname || "/");
    if (curPath === basePath || curPath.indexOf(basePath + "/") === 0) {
      initialAppPath = curPath.slice(basePath.length) || "/";
      if (initialAppPath === "/index.html") initialAppPath = "/";
      var normalizedHref = initialAppPath + (location.search || "") + (location.hash || "");
      if (window.history && typeof window.history.replaceState === "function") {
        window.history.replaceState(window.history.state, "", normalizedHref);
      }
    } else if (curPath) {
      initialAppPath = curPath === "/index.html" ? "/" : curPath;
    }
  } catch (_) {}
  function getHttpOrigin() {
    try {
      if (location.origin && location.origin !== "null") return location.origin;
      var parsed = new URL(location.href);
      return parsed.protocol + "//" + parsed.host;
    } catch (_) {
      return "";
    }
  }
  function getHttpHost() {
    try {
      return location.host || new URL(location.href).host;
    } catch (_) {
      return "";
    }
  }
  function sendNetError(message, url) {
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({
          source: "eren-preview-bridge",
          type: "network_error",
          level: "error",
          message: message,
          url: url,
          timestamp: Date.now()
        }, "*");
      }
    } catch (_) {}
  }
  function getCurrentAppPath() {
    try {
      var p = String(location.pathname || "/");
      if (p === basePath || p.indexOf(basePath + "/") === 0) {
        return p.slice(basePath.length) || "/";
      }
      return p || initialAppPath || "/";
    } catch (_) {
      return initialAppPath || "/";
    }
  }
  function resolvePreviewUrl(raw) {
    if (typeof raw !== "string") return raw;
    var trimmed = raw.trim();
    if (!trimmed) return raw;
    if (/^(?:\\/\\/|data:|blob:|mailto:|tel:|javascript:|about:|ws:|wss:|#)/i.test(trimmed)) return raw;
    var activeTokenMatch = /^\\/api\\/eren\\/preview\\/([^/?#]+)/.exec(basePath);
    if (/^https?:\\/\\//i.test(trimmed)) {
      try {
        var absParsed = new URL(trimmed);
        var hostOrigin = getHttpOrigin();
        if (!hostOrigin || absParsed.origin !== hostOrigin) return raw;
        var absTokenMatch = /^\\/api\\/eren\\/preview\\/([^/?#]+)/.exec(absParsed.pathname);
        if (absTokenMatch) {
          if (activeTokenMatch && absTokenMatch[1] !== activeTokenMatch[1]) {
            throw new Error("PREVIEW_URL_SCOPE_VIOLATION: Cross-token preview access rejected.");
          }
          return raw;
        }
        return hostOrigin + basePath + absParsed.pathname + absParsed.search + absParsed.hash;
      } catch (absErr) {
        if (absErr && absErr.message && absErr.message.indexOf("PREVIEW_URL_SCOPE_VIOLATION") !== -1) throw absErr;
        return raw;
      }
    }
    var targetTokenMatch = /^\\/api\\/eren\\/preview\\/([^/?#]+)/.exec(trimmed);
    if (targetTokenMatch) {
      if (activeTokenMatch && targetTokenMatch[1] !== activeTokenMatch[1]) {
        throw new Error("PREVIEW_URL_SCOPE_VIOLATION: Cross-token preview access rejected.");
      }
      return raw;
    }
    if (trimmed.charAt(0) === "/") {
      return basePath + trimmed;
    }
    if (trimmed.charAt(0) === "?") {
      return basePath + getCurrentAppPath() + trimmed;
    }
    try {
      var relResolved = new URL(trimmed, "http://eren.preview" + getCurrentAppPath());
      return basePath + relResolved.pathname + relResolved.search + relResolved.hash;
    } catch (_) {
      return basePath + "/" + trimmed.replace(/^\\.\\//, "");
    }
  }
  window.__EREN_RELOAD__ = function() {
    try {
      var curApp = getCurrentAppPath() + String(location.search || "") + String(location.hash || "");
      var target = resolvePreviewUrl(curApp);
      if (target && target !== String(location.pathname || "/") + String(location.search || "") + String(location.hash || "")) {
        location.replace(target);
        return;
      }
    } catch (_) {}
    location.reload();
  };
  function resolvePreviewWsUrl(raw) {
    if (typeof raw !== "string") return raw;
    var trimmed = raw.trim();
    if (!trimmed) return raw;
    var httpOrigin = getHttpOrigin();
    var wsProto = /^https:/i.test(httpOrigin) ? "wss:" : "ws:";
    var host = getHttpHost();
    if (trimmed.indexOf("/") === 0 && trimmed.indexOf("//") !== 0) {
      var cleanPath = trimmed.indexOf(basePath) === 0 ? trimmed : (basePath + trimmed);
      return host ? (wsProto + "//" + host + cleanPath) : cleanPath;
    }
    try {
      var parsed = new URL(trimmed, httpOrigin || "http://127.0.0.1");
      var isLoopback =
        parsed.hostname === "127.0.0.1" ||
        parsed.hostname === "localhost" ||
        parsed.hostname === "::1" ||
        parsed.hostname === "[::1]";
      if (host && (parsed.host === host || isLoopback) && parsed.pathname.indexOf("/api/eren/preview/") !== 0) {
        parsed.protocol = wsProto;
        parsed.host = host;
        parsed.pathname = basePath + (parsed.pathname.charAt(0) === "/" ? parsed.pathname : "/" + parsed.pathname);
        return parsed.toString();
      }
    } catch (_) {}
    return raw;
  }
  window.__EREN_RESOLVE_API_URL__ = resolvePreviewUrl;
  window.__EREN_RESOLVE_PREVIEW_URL__ = resolvePreviewUrl;
  window.__EREN_RESOLVE_SHARE_URL__ = function(raw) {
    var resolved = resolvePreviewUrl(raw);
    if (typeof resolved !== "string") return resolved;
    if (/^https?:\\/\\//i.test(resolved)) return resolved;
    var origin = getHttpOrigin();
    return origin ? (origin + (resolved.charAt(0) === "/" ? resolved : "/" + resolved)) : resolved;
  };
  function rewriteDomUrlAttr(el, attr) {
    if (!el || !el.getAttribute) return;
    var cur = el.getAttribute(attr);
    if (!cur) return;
    try {
      var next = resolvePreviewUrl(cur);
      if (typeof next === "string" && next !== cur) {
        el.setAttribute(attr, next);
      }
    } catch (_) {}
  }
  function rewriteElementAssets(node) {
    if (!node || node.nodeType !== 1) return;
    var tag = node.tagName;
    if (tag === "IMG" || tag === "SOURCE" || tag === "VIDEO" || tag === "AUDIO" || tag === "TRACK" || tag === "SCRIPT") {
      rewriteDomUrlAttr(node, "src");
      if (tag === "VIDEO") rewriteDomUrlAttr(node, "poster");
      if ((tag === "IMG" || tag === "SOURCE") && node.getAttribute("srcset")) {
        var rawSet = node.getAttribute("srcset");
        var nextSet = rawSet.split(",").map(function(part) {
          var m = /^(\\s*)(\\S+)([\\s\\S]*)$/.exec(part);
          if (!m) return part;
          try {
            return m[1] + resolvePreviewUrl(m[2]) + m[3];
          } catch (_) {
            return part;
          }
        }).join(",");
        if (nextSet !== rawSet) node.setAttribute("srcset", nextSet);
      }
    } else if (tag === "LINK" || (tag === "A" && !node.hasAttribute("download"))) {
      rewriteDomUrlAttr(node, "href");
    } else if (tag === "FORM") {
      rewriteDomUrlAttr(node, "action");
    }
  }
  if (typeof MutationObserver === "function" && !window.__erenDomUrlObserver) {
    try {
      var obs = new MutationObserver(function(mutations) {
        for (var i = 0; i < mutations.length; i++) {
          var m = mutations[i];
          if (m.type === "attributes" && m.target) {
            rewriteElementAssets(m.target);
          } else if (m.addedNodes && m.addedNodes.length) {
            for (var j = 0; j < m.addedNodes.length; j++) {
              var added = m.addedNodes[j];
              if (added && added.nodeType === 1) {
                rewriteElementAssets(added);
                if (added.querySelectorAll) {
                  var kids = added.querySelectorAll("img,source,video,audio,track,script,link,a,form");
                  for (var k = 0; k < kids.length; k++) rewriteElementAssets(kids[k]);
                }
              }
            }
          }
        }
      });
      obs.observe(document.documentElement || document, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ["src", "poster", "srcset", "href", "action"]
      });
      window.__erenDomUrlObserver = obs;
    } catch (_) {}
  }
  if (!window.__erenOpenWrapped && typeof window.open === "function") {
    window.__erenOpenWrapped = true;
    var origWindowOpen = window.open.bind(window);
    window.open = function(url, target, features) {
      var next = typeof url === "string" ? resolvePreviewUrl(url) : url;
      return origWindowOpen(next, target, features);
    };
  }
  try {
    if (navigator && navigator.clipboard && typeof navigator.clipboard.writeText === "function" && !window.__erenClipboardWrapped) {
      window.__erenClipboardWrapped = true;
      var origWriteText = navigator.clipboard.writeText.bind(navigator.clipboard);
      navigator.clipboard.writeText = function(text) {
        var nextText = text;
        if (typeof text === "string") {
          var trimmedText = text.trim();
          var origin = getHttpOrigin();
          if (origin && trimmedText.indexOf(origin + "/") === 0 && trimmedText.indexOf("/api/eren/preview/") === -1) {
            try { nextText = resolvePreviewUrl(trimmedText); } catch (_) {}
          } else if (trimmedText.charAt(0) === "/" && trimmedText.charAt(1) !== "/" && trimmedText.indexOf("/api/eren/preview/") !== 0) {
            try { nextText = window.__EREN_RESOLVE_SHARE_URL__(trimmedText); } catch (_) {}
          }
        }
        return origWriteText(nextText);
      };
    }
  } catch (_) {}
  if (!window.__erenNavListenersAttached) {
    window.__erenNavListenersAttached = true;
    document.addEventListener("click", function(event) {
      if (!event || event.defaultPrevented) return;
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      var target = event.target;
      while (target && target !== document && target.tagName !== "A") {
        target = target.parentElement;
      }
      if (!target || target.tagName !== "A") return;
      if (target.hasAttribute("download")) return;
      var targetAttr = (target.getAttribute("target") || "").trim();
      if (targetAttr && targetAttr !== "_self") return;
      var hrefAttr = target.getAttribute("href");
      if (!hrefAttr || hrefAttr.charAt(0) === "#") return;
      try {
        var resolvedHref = resolvePreviewUrl(hrefAttr);
        if (resolvedHref && resolvedHref !== hrefAttr) {
          event.preventDefault();
          location.href = resolvedHref;
        }
      } catch (_) {}
    }, false);
    document.addEventListener("submit", function(event) {
      if (!event || event.defaultPrevented) return;
      var form = event.target;
      if (!form || form.tagName !== "FORM") return;
      var rawAction = form.getAttribute("action");
      var toResolve = rawAction || (getCurrentAppPath() + (location.search || ""));
      try {
        var resolvedAction = resolvePreviewUrl(toResolve);
        if (resolvedAction && resolvedAction !== rawAction) {
          form.setAttribute("action", resolvedAction);
        }
      } catch (_) {}
    }, false);
  }
  if (typeof window.fetch === "function" && !window.__erenFetchWrapped) {
    window.__erenFetchWrapped = true;
    var origFetch = window.fetch.bind(window);
    window.fetch = function(input, init) {
      var reqUrl = typeof input === "string" ? input : (input && input.url ? input.url : "");
      var headersObj = init && init.headers;
      var acceptHdr = "";
      try {
        if (headersObj && typeof headersObj.get === "function") {
          acceptHdr = String(headersObj.get("Accept") || headersObj.get("accept") || "");
        } else if (headersObj && typeof headersObj === "object") {
          acceptHdr = String(headersObj.Accept || headersObj.accept || "");
        }
      } catch (_) {}
      if (typeof input === "string") {
        if (acceptHdr.indexOf("text/x-vite-ping") !== -1 && input.indexOf("/api/eren/preview/") === -1) {
          var hostOrigin = getHttpOrigin();
          input = (hostOrigin ? hostOrigin : "") + basePath + "/";
        } else {
          input = resolvePreviewUrl(input);
        }
        reqUrl = input;
      } else if (input && typeof input === "object" && typeof input.url === "string" && typeof Request === "function" && input instanceof Request) {
        try {
          if (!acceptHdr && input.headers && typeof input.headers.get === "function") {
            acceptHdr = String(input.headers.get("Accept") || input.headers.get("accept") || "");
          }
          var nextUrl = acceptHdr.indexOf("text/x-vite-ping") !== -1 && input.url.indexOf("/api/eren/preview/") === -1
            ? ((getHttpOrigin() || "") + basePath + "/")
            : resolvePreviewUrl(input.url);
          if (nextUrl !== input.url) {
            input = new Request(nextUrl, input);
            reqUrl = nextUrl;
          }
        } catch (err) {
          return Promise.reject(err);
        }
      }
      return origFetch(input, init).then(function(response) {
        if (response && response.status >= 400 && String(reqUrl).indexOf("favicon.ico") === -1) {
          sendNetError("HTTP " + response.status + " " + (response.statusText || "") + " (" + reqUrl + ")", String(reqUrl));
        }
        return response;
      }, function(err) {
        sendNetError("Fetch failed: " + (err && err.message ? err.message : String(err)) + " (" + reqUrl + ")", String(reqUrl));
        throw err;
      });
    };
  }
  if (typeof window.XMLHttpRequest === "function" && !window.__erenXhrWrapped) {
    window.__erenXhrWrapped = true;
    var origOpen = window.XMLHttpRequest.prototype.open;
    var origSend = window.XMLHttpRequest.prototype.send;
    window.XMLHttpRequest.prototype.open = function(method, url) {
      var resolved = typeof url === "string" ? resolvePreviewUrl(url) : url;
      this.__erenUrl = resolved;
      var args = Array.prototype.slice.call(arguments);
      args[1] = resolved;
      return origOpen.apply(this, args);
    };
    window.XMLHttpRequest.prototype.send = function() {
      var xhr = this;
      xhr.addEventListener("loadend", function() {
        if (xhr.status >= 400) {
          sendNetError("XHR HTTP " + xhr.status + " (" + (xhr.__erenUrl || "") + ")", String(xhr.__erenUrl || ""));
        }
      });
      xhr.addEventListener("error", function() {
        sendNetError("XHR network error (" + (xhr.__erenUrl || "") + ")", String(xhr.__erenUrl || ""));
      });
      return origSend.apply(this, arguments);
    };
  }
  if (typeof window.EventSource === "function" && !window.__erenEsWrapped) {
    window.__erenEsWrapped = true;
    var OrigES = window.EventSource;
    window.EventSource = function(url, eventSourceInitDict) {
      var next = typeof url === "string" ? resolvePreviewUrl(url) : url;
      var es = new OrigES(next, eventSourceInitDict);
      es.addEventListener("error", function() {
        sendNetError("EventSource error (" + next + ")", String(next));
      });
      return es;
    };
    window.EventSource.prototype = OrigES.prototype;
  }
  if (typeof window.WebSocket === "function" && !window.__erenWsWrapped) {
    window.__erenWsWrapped = true;
    var OrigWS = window.WebSocket;
    window.WebSocket = function(url, protocols) {
      var rewritten = typeof url === "string" ? resolvePreviewWsUrl(url) : url;
      var ws = protocols !== undefined ? new OrigWS(rewritten, protocols) : new OrigWS(rewritten);
      if (String(rewritten).indexOf("vite") !== -1 || String(rewritten).indexOf("hmr") !== -1 || String(rewritten).indexOf("webpack") !== -1) {
        ws.addEventListener("open", function() {
          try {
            window.parent.postMessage({ source: "eren-preview-bridge", type: "hmr_status", level: "info", status: "connected", message: "HMR WebSocket connected", timestamp: Date.now() }, "*");
          } catch (_) {}
        });
        ws.addEventListener("close", function() {
          try {
            window.parent.postMessage({ source: "eren-preview-bridge", type: "hmr_status", level: "warn", status: "disconnected", message: "HMR WebSocket closed", timestamp: Date.now() }, "*");
          } catch (_) {}
        });
        ws.addEventListener("error", function() {
          try {
            window.parent.postMessage({ source: "eren-preview-bridge", type: "hmr_status", level: "error", status: "error", message: "HMR WebSocket error", timestamp: Date.now() }, "*");
          } catch (_) {}
        });
      }
      return ws;
    };
    window.WebSocket.prototype = OrigWS.prototype;
    window.WebSocket.CONNECTING = OrigWS.CONNECTING;
    window.WebSocket.OPEN = OrigWS.OPEN;
    window.WebSocket.CLOSING = OrigWS.CLOSING;
    window.WebSocket.CLOSED = OrigWS.CLOSED;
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

function isBrowserHtmlPreviewNavigation(req: IncomingMessage | Request): boolean {
  const accept = String(req.headers.accept ?? "").toLowerCase();
  if (accept.includes("application/json")) return false;
  const dest = String(req.headers["sec-fetch-dest"] ?? "").toLowerCase();
  return accept.includes("text/html") || dest === "iframe" || dest === "document";
}

export function rewriteRootRelativePreviewUrlsInHtml(
  html: string,
  baseTokenPrefix: string,
  requestAppPath = "/",
): string {
  const normalizedPrefix = baseTokenPrefix.replace(/\/+$/, "");
  if (!normalizedPrefix || normalizedPrefix === "/") return html;
  const escapedPrefix = normalizedPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const alreadyPrefixedRe = new RegExp(`^${escapedPrefix}(?:/|$)`);
  const cleanAppPath = requestAppPath.startsWith("/") ? requestAppPath : `/${requestAppPath}`;
  const resolveRelativeHtmlAsset = (rawRel: string): string | null => {
    const trimmed = rawRel.trim();
    if (
      !trimmed ||
      trimmed.startsWith("/") ||
      trimmed.startsWith("#") ||
      trimmed.startsWith("?") ||
      /^[a-z][a-z0-9+.-]*:/i.test(trimmed)
    ) {
      return null;
    }
    try {
      const u = new URL(trimmed, `http://eren.preview${cleanAppPath}`);
      if (alreadyPrefixedRe.test(u.pathname)) return null;
      return `${normalizedPrefix}${u.pathname}${u.search}${u.hash}`;
    } catch {
      return null;
    }
  };

  // Rewrite root-relative src/href/action/poster="/..." (skip protocol-relative "//..." and already prefixed).
  let out = html.replace(
    /(\b(?:src|href|action|poster)\s*=\s*["'])\/(?!\/)([^"']*["'])/gi,
    (full, attrHead: string, rest: string) => {
      const candidate = `/${rest.slice(0, -1)}`;
      if (alreadyPrefixedRe.test(candidate)) return full;
      return `${attrHead}${normalizedPrefix}/${rest}`;
    },
  );

  // Rewrite relative src/poster on media/script tags and href on <link> tags so assets work after history.replaceState.
  out = out.replace(
    /(<(?:script|img|source|video|audio|track)\b[^>]*\b(?:src|poster)\s*=\s*)(["'])([^"']+)\2/gi,
    (full, prefix: string, quote: string, val: string) => {
      const rewritten = resolveRelativeHtmlAsset(val);
      return rewritten ? `${prefix}${quote}${rewritten}${quote}` : full;
    },
  );
  out = out.replace(
    /(<link\b[^>]*\bhref\s*=\s*)(["'])([^"']+)\2/gi,
    (full, prefix: string, quote: string, val: string) => {
      const rewritten = resolveRelativeHtmlAsset(val);
      return rewritten ? `${prefix}${quote}${rewritten}${quote}` : full;
    },
  );

  // Rewrite root-relative entries inside srcset="..."
  out = out.replace(
    /(\bsrcset\s*=\s*["'])([^"']+)(["'])/gi,
    (_full, head: string, list: string, quote: string) => {
      const rewrittenList = list
        .split(",")
        .map((part) => {
          const m = /^(\s*)(\S+)([\s\S]*)$/.exec(part);
          if (!m) return part;
          const urlPart = m[2]!;
          if (urlPart.startsWith("/")) {
            if (urlPart.startsWith("//") || alreadyPrefixedRe.test(urlPart)) return part;
            return `${m[1]}${normalizedPrefix}${urlPart}${m[3]}`;
          }
          const rewritten = resolveRelativeHtmlAsset(urlPart);
          return rewritten ? `${m[1]}${rewritten}${m[3]}` : part;
        })
        .join(",");
      return `${head}${rewrittenList}${quote}`;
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

export function rewriteRootRelativePreviewUrlsInJs(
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

  // Rewrite `new URL("/...", import.meta.url)`
  out = out.replace(
    /(\bnew\s+URL\(\s*["'])\/(?!\/)([^"'\n]*["']\s*,\s*import\.meta\.url)/g,
    (full, head: string, rest: string) => {
      const urlCandidate = `/${rest.split(/["']/)[0] ?? ""}`;
      if (alreadyPrefixedRe.test(urlCandidate)) return full;
      return `${head}${normalizedPrefix}/${rest}`;
    },
  );

  // Rewrite Vite / Next framework root-relative internal endpoints when referenced as string literals
  out = out.replace(
    /(["'])\/(?:__vite_ping|@vite\/client|@vite\/env|@react-refresh|@fs\/|@id\/|node_modules\/|_next\/)([^"'\n]*)\1/g,
    (full, quote: string) => {
      if (full.includes(normalizedPrefix)) return full;
      const matched = full.slice(1, -1);
      if (alreadyPrefixedRe.test(matched)) return full;
      return `${quote}${normalizedPrefix}${matched}${quote}`;
    },
  );

  // Rewrite Vite HMR client `const base = "/" || "/"` so dynamic HMR module & CSS updates route via proxy prefix
  out = out.replace(
    /(\b(?:const|let|var)\s+base(?:\$\d+)?\s*=\s*["'])\/(["']\s*\|\|\s*["'])\/(["'])/g,
    `$1${normalizedPrefix}/$2${normalizedPrefix}/$3`,
  );

  // Route JS/Vite `location.reload()` through __EREN_RELOAD__ so normalized SPA routes don't reload `/`
  out = out.replace(
    /(^|[^\w$.])(?:window\.)?location\.reload\(\s*\)/g,
    "$1(window.__EREN_RELOAD__?window.__EREN_RELOAD__():location.reload())",
  );
  return out;
}

export function rewriteRootRelativePreviewUrlsInCss(
  css: string,
  baseTokenPrefix: string,
): string {
  const normalizedPrefix = baseTokenPrefix.replace(/\/+$/, "");
  if (!normalizedPrefix || normalizedPrefix === "/") return css;
  const escapedPrefix = normalizedPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const alreadyPrefixedRe = new RegExp(`^${escapedPrefix}(?:/|$)`);

  let out = css.replace(
    /(\burl\(\s*["']?)\/(?!\/)([^"')]+["']?\s*\))/gi,
    (full, head: string, rest: string) => {
      const candidate = `/${rest}`;
      if (alreadyPrefixedRe.test(candidate)) return full;
      return `${head}${normalizedPrefix}/${rest}`;
    },
  );

  out = out.replace(
    /(@import\s+["'])\/(?!\/)([^"']+["'])/gi,
    (full, head: string, rest: string) => {
      const candidate = `/${rest.slice(0, -1)}`;
      if (alreadyPrefixedRe.test(candidate)) return full;
      return `${head}${normalizedPrefix}/${rest}`;
    },
  );

  return out;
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
              lower === "connection" ||
              lower === "access-control-allow-origin" ||
              lower === "access-control-allow-credentials" ||
              lower === "access-control-allow-methods" ||
              lower === "access-control-allow-headers"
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

          const sendTransformedText = (rawText: string, detectedHtml: boolean) => {
            const effectiveHtml = isHtml || detectedHtml;
            let transformed = rawText;
            if (effectiveHtml) {
              transformed = injectPreviewConsoleBridge(
                rewriteRootRelativePreviewUrlsInHtml(rawText, baseTokenPrefix, targetUrl.pathname),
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
              detectedHtml
                ? "text/html; charset=utf-8"
                : contentType ||
                    (isHtml
                      ? "text/html; charset=utf-8"
                      : isJs
                        ? "application/javascript; charset=utf-8"
                        : "text/css; charset=utf-8"),
            );
            res.setHeader("Content-Length", String(buf.byteLength));
            const upstreamErrorStatus =
              effectiveHtml &&
              (statusCode === 502 || statusCode === 503 || statusCode === 504) &&
              isBrowserHtmlPreviewNavigation(req);
            res.statusCode = upstreamErrorStatus ? 200 : statusCode;
            if (upstreamErrorStatus) {
              res.setHeader("X-Eren-Preview-Status", String(statusCode));
            }
            res.end(buf);
            resolve("done");
          };

          if (shouldRewriteText) {
            const chunks: Buffer[] = [];
            let total = 0;
            upstreamRes.on("data", (chunk: Buffer) => {
              total += chunk.length;
              if (total <= 15 * 1024 * 1024) {
                chunks.push(chunk);
              }
            });
            upstreamRes.on("end", () => {
              sendTransformedText(Buffer.concat(chunks).toString("utf8"), false);
            });
            upstreamRes.on("error", () => {
              if (!res.headersSent) {
                const isHtmlNav = isBrowserHtmlPreviewNavigation(req);
                res.statusCode = isHtmlNav ? 200 : 502;
                if (isHtmlNav) {
                  res.setHeader("X-Eren-Preview-Status", "502");
                }
                applyPreviewSecurityHeaders(res);
                res.setHeader("Content-Type", "text/html; charset=utf-8");
              }
              res.end(
                injectPreviewConsoleBridge(
                  `<!doctype html><html><body style="background:#09090b;color:#f4f4f5;font-family:system-ui,sans-serif;padding:24px;"><h2>Bad Gateway from local preview dev server (502)</h2><p>The local dev server closed the response stream before finishing.</p></body></html>`,
                  baseTokenPrefix,
                ),
              );
              resolve("done");
            });
            return;
          }

          const contentDisposition = String(upstreamRes.headers["content-disposition"] ?? "").toLowerCase();
          const canSniffHtml =
            method !== "HEAD" &&
            !contentDisposition.includes("attachment") &&
            (!lowerCt || lowerCt.startsWith("text/plain") || lowerCt === "application/octet-stream");

          if (canSniffHtml) {
            const peekChunks: Buffer[] = [];
            let peekBytes = 0;
            let resolvedAsStream = false;
            const looksLikeHtmlDoc = (buf: Buffer): boolean => {
              const lead = buf.toString("utf8").replace(/^\uFEFF/, "").trimStart();
              return /^(?:<!doctype\s+html\b|<html\b)/i.test(lead);
            };
            const onPeekData = (chunk: Buffer) => {
              if (resolvedAsStream) return;
              if (peekBytes < 15 * 1024 * 1024) {
                peekChunks.push(chunk);
              }
              peekBytes += chunk.length;
              const combined = Buffer.concat(peekChunks);
              const trimmed = combined.toString("utf8").replace(/^\uFEFF/, "").trimStart();
              if (trimmed.length >= 16 || peekBytes >= 4096) {
                if (looksLikeHtmlDoc(combined)) {
                  return;
                }
                resolvedAsStream = true;
                upstreamRes.removeListener("data", onPeekData);
                upstreamRes.removeListener("end", onPeekEnd);
                const rawLen = upstreamRes.headers["content-length"];
                if (rawLen) res.setHeader("Content-Length", rawLen);
                res.statusCode = statusCode;
                res.write(combined);
                upstreamRes.pipe(res);
              }
            };
            const onPeekEnd = () => {
              if (resolvedAsStream) return;
              const combined = Buffer.concat(peekChunks);
              if (looksLikeHtmlDoc(combined)) {
                sendTransformedText(combined.toString("utf8"), true);
              } else {
                const rawLen = upstreamRes.headers["content-length"];
                if (rawLen) res.setHeader("Content-Length", rawLen);
                res.statusCode = statusCode;
                if (combined.length > 0) res.write(combined);
                res.end();
                resolve("done");
              }
            };
            upstreamRes.on("data", onPeekData);
            upstreamRes.on("end", onPeekEnd);
            upstreamRes.on("error", () => {
              if (!res.headersSent) res.statusCode = 502;
              res.end();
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
          const prefersJson =
            String(req.headers.accept ?? "").includes("application/json") ||
            targetUrl.pathname.startsWith("/api/");
          const isHtmlNav = !prefersJson && isBrowserHtmlPreviewNavigation(req);
          res.statusCode = isHtmlNav ? 200 : 502;
          if (isHtmlNav) {
            res.setHeader("X-Eren-Preview-Status", "502");
          }
          applyPreviewSecurityHeaders(res);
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

function isAllowedPreviewWsOrigin(
  rawOrigin: string | string[] | undefined,
  reqHost: string | undefined,
  forwardedHost?: string | string[] | undefined,
): boolean {
  const originStr = Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin;
  if (!originStr) return true; // non-browser / direct WS clients without Origin header
  const trimmed = originStr.trim();
  if (!trimmed || trimmed === "null") {
    // Sandboxed iframe without allow-same-origin produces literal Origin: null,
    // and requests are already authenticated via HMAC-signed preview token.
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    const hostname = parsed.hostname.toLowerCase();
    if (
      hostname === "127.0.0.1" ||
      hostname === "localhost" ||
      hostname === "::1" ||
      hostname === "[::1]"
    ) {
      return true;
    }
    const parsedHost = parsed.host.toLowerCase();
    if (reqHost && parsedHost === reqHost.trim().toLowerCase()) {
      return true;
    }
    const fwdRaw = Array.isArray(forwardedHost) ? forwardedHost[0] : forwardedHost;
    if (fwdRaw) {
      for (const candidate of fwdRaw.split(",")) {
        if (candidate.trim().toLowerCase() === parsedHost) {
          return true;
        }
      }
    }
    return false;
  } catch {
    return false;
  }
}

function isBackendRoutedPath(pathnamePart: string): boolean {
  const normalized = pathnamePart.startsWith("/") ? pathnamePart : `/${pathnamePart}`;
  return (
    normalized === "/api" ||
    normalized.startsWith("/api/") ||
    normalized === "/ws" ||
    normalized.startsWith("/ws/") ||
    normalized.startsWith("/socket.io")
  );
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

  if (!isAllowedPreviewWsOrigin(req.headers.origin, req.headers.host, req.headers["x-forwarded-host"])) {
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
    safePreviewRelativePath(pathnamePart || "/", { forDevServerProxy: true });
  } catch {
    socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return true;
  }

  const { processName, cleanedQuery } = extractRequestedProcessName(req, queryPart);
  let runningProc = getRunningProcessForProject(
    verified.projectId,
    verified.ownerId,
    processName,
  );
  if (!processName && runningProc && runningProc.role !== "backend" && isBackendRoutedPath(pathnamePart)) {
    const backendProc = getBackendProcessForProject(verified.projectId, verified.ownerId);
    if (backendProc && backendProc.running && backendProc.port > 0) {
      runningProc = backendProc;
    }
  }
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
  let recordedOpen = false;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (recordedOpen) {
      recordPreviewWsEvent(verified.projectId, verified.ownerId, runningProc.name, "close");
    }
    if (!upstreamSocket.destroyed) upstreamSocket.destroy();
    if (!socket.destroyed) socket.destroy();
  };

  upstreamSocket.once("connect", () => {
    recordedOpen = true;
    recordPreviewWsEvent(verified.projectId, verified.ownerId, runningProc.name, "open");
    upstreamSocket.write(`${headerLines.join("\r\n")}\r\n\r\n`);
    if (head && head.length > 0) {
      upstreamSocket.write(head);
    }
    upstreamSocket.pipe(socket);
    socket.pipe(upstreamSocket);
  });

  socket.on("data", maybeTouch);
  upstreamSocket.on("data", maybeTouch);

  upstreamSocket.on("error", (err: Error) => {
    recordPreviewWsEvent(
      verified.projectId,
      verified.ownerId,
      runningProc.name,
      "error",
      err?.message || "WebSocket upstream error",
    );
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
    const isHtmlNav = isBrowserHtmlPreviewNavigation(req);
    res.statusCode = isHtmlNav ? 200 : 403;
    if (isHtmlNav) {
      res.setHeader("X-Eren-Preview-Status", "403");
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(
      injectPreviewConsoleBridge(
        `<!doctype html><html><body style="background:#09090b;color:#fca5a5;font-family:system-ui,sans-serif;padding:24px;"><h2>Preview token ${escapeHtml(verified.reason)}</h2><p>Refresh the preview panel to request a new preview token.</p></body></html>`,
      ),
    );
    return;
  }

  // Answer CORS preflight OPTIONS from opaque sandboxed iframe cleanly for both static & dev proxies
  if (method === "OPTIONS" && req.headers["access-control-request-method"]) {
    res.statusCode = 204;
    res.setHeader("Access-Control-Max-Age", "600");
    res.end();
    return;
  }

  // Check if an active dev-server process is running for this project (full-stack HTTP proxy).
  const queryIdx = rawSubpath.indexOf("?");
  const pathnamePart = queryIdx >= 0 ? rawSubpath.slice(0, queryIdx) : rawSubpath;
  const queryPart = queryIdx >= 0 ? rawSubpath.slice(queryIdx) : "";

  // Never let host-injected /_aistudio-iframe.js execute or 404 inside nested preview iframes.
  if (pathnamePart === "/_aistudio-iframe.js" || pathnamePart === "_aistudio-iframe.js") {
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/javascript; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.end("/* Nested preview iframe isolation */\n");
    return;
  }
  const { processName, cleanedQuery } = extractRequestedProcessName(req, queryPart);
  let runningProc = getRunningProcessForProject(
    verified.projectId,
    verified.ownerId,
    processName,
  );
  if (!processName && runningProc && runningProc.role !== "backend" && isBackendRoutedPath(pathnamePart)) {
    const backendProc = getBackendProcessForProject(verified.projectId, verified.ownerId);
    if (backendProc && backendProc.running && backendProc.port > 0) {
      runningProc = backendProc;
    }
  }

  if (
    runningProc &&
    runningProc.running &&
    runningProc.port > 0 &&
    runningProc.ownerId === verified.ownerId
  ) {
    // Still run traversal & secret checks on the pathname before proxying (allowing node_modules & user source files)
    try {
      safePreviewRelativePath(pathnamePart || "/", { forDevServerProxy: true });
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
          requestAppPath: `/${candidateBuildRel}`,
        });
        return;
      }
    }
  }

  // SPA client-side route fallback for extensionless paths when a built SPA (dist/build/out) or SPA root index.html exists.
  if (resolved.status === "not_found" && safeRel && !path.posix.extname(safeRel)) {
    for (const spaCandidate of ["dist/index.html", "build/index.html", "out/index.html"]) {
      const spaRes = await resolveSafeFileOrDir(rootDir, spaCandidate);
      if (spaRes.status === "file" && spaRes.absolutePath) {
        await sendStaticFile({
          res,
          req,
          absolutePath: spaRes.absolutePath,
          baseTokenPrefix,
        });
        return;
      }
    }
    const pkgExists = fsSync.existsSync(path.join(rootDir, "package.json"));
    if (pkgExists) {
      const rootIndexRes = await resolveSafeFileOrDir(rootDir, "index.html");
      if (rootIndexRes.status === "file" && rootIndexRes.absolutePath) {
        await sendStaticFile({
          res,
          req,
          absolutePath: rootIndexRes.absolutePath,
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
            requestAppPath: `/${candidateRel}`,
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

      const prefersJson = String(req.headers.accept ?? "").includes("application/json");
      const isHtmlNav = !prefersJson && isBrowserHtmlPreviewNavigation(req);
      res.statusCode = isHtmlNav ? 200 : 503;
      if (isHtmlNav) {
        res.setHeader("X-Eren-Preview-Status", "503");
      }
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
      if (BLOCKED_PREVIEW_SEGMENTS.test(candidateRel)) {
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
    requestAppPath: safeRel ? `/${safeRel}` : "/",
  });
}

async function sendStaticFile(input: {
  res: ServerResponse | Response;
  req: IncomingMessage | Request;
  absolutePath: string;
  baseTokenPrefix?: string;
  requestAppPath?: string;
}): Promise<void> {
  const { res, req, absolutePath, baseTokenPrefix, requestAppPath } = input;
  const stat = await fs.stat(absolutePath);
  if (stat.size > EREN_PREVIEW_MAX_FILE_BYTES) {
    res.statusCode = 413;
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.end("Preview file exceeds 50 MB limit.");
    return;
  }

  const mime = getMimeTypeForPath(absolutePath);
  const ext = path.extname(absolutePath).toLowerCase();
  const isHtml =
    mime.startsWith("text/html") || ext === ".html" || ext === ".htm";
  const isJs =
    ext === ".js" || ext === ".mjs" || mime.includes("javascript");
  const isCss = ext === ".css" || mime.startsWith("text/css");

  if (isHtml) {
    const rawHtml = await fs.readFile(absolutePath, "utf8");
    const rewrittenHtml = baseTokenPrefix
      ? rewriteRootRelativePreviewUrlsInHtml(rawHtml, baseTokenPrefix, requestAppPath || "/")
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

  const rangeHeaderRaw =
    typeof req.headers.range === "string" ? req.headers.range.trim() : "";
  if (
    baseTokenPrefix &&
    !rangeHeaderRaw &&
    stat.size <= 5 * 1024 * 1024 &&
    (isJs || isCss)
  ) {
    const rawText = await fs.readFile(absolutePath, "utf8");
    const transformed = isJs
      ? rewriteRootRelativePreviewUrlsInJs(rawText, baseTokenPrefix)
      : rewriteRootRelativePreviewUrlsInCss(rawText, baseTokenPrefix);
    const buf = Buffer.from(transformed, "utf8");
    res.statusCode = 200;
    res.setHeader("Content-Type", mime);
    res.setHeader("Content-Length", String(buf.byteLength));
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    res.end(buf);
    return;
  }

  res.setHeader("Content-Type", mime);
  res.setHeader("Accept-Ranges", "bytes");

  const rangeHeader =
    typeof req.headers.range === "string" ? req.headers.range.trim() : "";
  if (rangeHeader && stat.size > 0 && req.method !== "HEAD") {
    const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader);
    if (m) {
      let start = m[1] ? Number(m[1]) : 0;
      let end = m[2] ? Number(m[2]) : stat.size - 1;
      if (!m[1] && m[2]) {
        const suffixLen = Number(m[2]);
        start = Math.max(0, stat.size - suffixLen);
        end = stat.size - 1;
      }
      if (
        !Number.isFinite(start) ||
        !Number.isFinite(end) ||
        start < 0 ||
        end < start ||
        start >= stat.size
      ) {
        res.statusCode = 416;
        res.setHeader("Content-Range", `bytes */${stat.size}`);
        res.end();
        return;
      }
      end = Math.min(end, stat.size - 1);
      const chunkLen = end - start + 1;
      res.statusCode = 206;
      res.setHeader("Content-Range", `bytes ${start}-${end}/${stat.size}`);
      res.setHeader("Content-Length", String(chunkLen));
      await new Promise<void>((resolve) => {
        const stream = fsSync.createReadStream(absolutePath, { start, end });
        const done = () => resolve();
        res.once("finish", done);
        res.once("close", done);
        stream.once("error", () => {
          if (!res.headersSent) res.statusCode = 500;
          if (!res.writableEnded) res.end();
          resolve();
        });
        stream.pipe(res);
      });
      return;
    }
  }

  res.statusCode = 200;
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

function isTransientOrBuildArtifactPath(filePath: string): boolean {
  const normalized = filePath.replaceAll("\\", "/");
  const lower = normalized.toLowerCase();
  const base = path.posix.basename(lower);
  if (
    /\.timestamp-\d+(?:-[a-z0-9]+)?\.(?:mjs|js|cjs|mts|cts)$/i.test(base) ||
    base.endsWith(".tmp") ||
    base.endsWith(".swp") ||
    base.endsWith(".swo") ||
    base.endsWith("~") ||
    base.endsWith(".pyc") ||
    base === ".ds_store"
  ) {
    return true;
  }
  return /(?:^|\/)(?:\.vite|\.next|\.nuxt|\.svelte-kit|\.astro|\.parcel-cache|\.turbo|__pycache__|\.pytest_cache|dist|build|out)(?:\/|$)/.test(
    lower,
  );
}

function isConfigOrServerFile(filePath: string): boolean {
  const lower = filePath.replaceAll("\\", "/").toLowerCase();
  if (isTransientOrBuildArtifactPath(lower)) {
    return false;
  }
  const base = path.posix.basename(lower);
  if (
    base === "package.json" ||
    base === "package-lock.json" ||
    base === "pnpm-lock.yaml" ||
    base === "yarn.lock" ||
    base.startsWith("vite.config.") ||
    base.startsWith("next.config.") ||
    base.startsWith("nuxt.config.") ||
    base.startsWith("svelte.config.") ||
    base.startsWith("astro.config.") ||
    base === "tsconfig.json" ||
    base === "requirements.txt" ||
    base === "pyproject.toml"
  ) {
    return true;
  }
  return /(?:^|\/)(?:server|app|index|main)\.(?:py|rb|go)$/.test(lower);
}

function flushDebouncedPreviewReload(channel: PreviewChannel): void {
  if (channel.debounceTimer) {
    clearTimeout(channel.debounceTimer);
    channel.debounceTimer = null;
  }
  if (channel.pendingPaths.size === 0) return;
  const paths = Array.from(channel.pendingPaths);
  channel.pendingPaths.clear();
  const activeProc = getRunningProcessForProject(channel.projectId, channel.ownerId);
  if (activeProc && activeProc.running) {
    const nonHmrFramework =
      activeProc.role === "backend" ||
      activeProc.framework === "express" ||
      activeProc.framework === "node" ||
      activeProc.framework === "python-flask" ||
      activeProc.framework === "python-fastapi" ||
      activeProc.framework === "python-django" ||
      activeProc.framework === "python-static" ||
      activeProc.framework === "static-html";
    if (nonHmrFramework || paths.some(isConfigOrServerFile)) {
      markProjectProcessesStale(
        channel.projectId,
        channel.ownerId,
        paths.some(isConfigOrServerFile)
          ? `Configuration or server dependency changed (${paths.slice(0, 2).join(", ")}); restart recommended.`
          : `Files changed (${paths.slice(0, 2).join(", ")}) while non-HMR runtime is active; restart recommended if changes do not appear.`,
      );
    }
  }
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
  const normalized = changedPath.replaceAll("\\", "/");
  if (
    !changedPath ||
    (changedPath.includes(".cosmic-") && changedPath.endsWith(".tmp")) ||
    isTransientOrBuildArtifactPath(normalized) ||
    BLOCKED_PREVIEW_SEGMENTS.test(normalized)
  ) {
    return;
  }
  channel.pendingPaths.add(normalized);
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

export interface ErenPreviewDiagnosticsSnapshot {
  framework: string;
  frameworkLabel: string;
  appKind: string;
  packageManager: string;
  rootSubdir: string;
  backendSubdir: string | null;
  isFullStack: boolean;
  hmrSupported: boolean;
  httpHealthStatus: PreviewHttpHealthStatus;
  httpStatusCode: number | null;
  latencyMs: number | null;
  lastHealthyAt: number | null;
  lastHttpCheckAt: number | null;
  wsStatus: PreviewWsConnectionStatus;
  wsActiveConnections: number;
  wsLastError: string | null;
  stale: boolean;
  staleReason: string | null;
  missingDependencies: boolean;
  missingDependencyReason: string | null;
  installCommand: string | null;
  actionableError: string | null;
  recoveryHint: string | null;
  backendProcess: {
    name: string;
    port: number;
    running: boolean;
    state: TerminalProcessState;
    healthStatus: TerminalProcessHealthStatus;
  } | null;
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
  runtime: PreviewProjectRuntimeDetection;
  diagnostics: ErenPreviewDiagnosticsSnapshot;
  devServer: {
    running: boolean;
    name?: string;
    port?: number;
    pid?: number;
    role?: PreviewProcessRole;
    framework?: string;
    state?: TerminalProcessState;
    healthStatus?: TerminalProcessHealthStatus;
    httpHealthStatus?: PreviewHttpHealthStatus;
    httpStatusCode?: number | null;
    lastHealthLatencyMs?: number | null;
    wsStatus?: PreviewWsConnectionStatus;
    wsActiveConnections?: number;
    staleSince?: number;
    staleReason?: string;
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
    role?: PreviewProcessRole;
    framework?: string;
    state: TerminalProcessState;
    healthStatus: TerminalProcessHealthStatus;
    httpHealthStatus?: PreviewHttpHealthStatus;
    lastHealthLatencyMs?: number | null;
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
      if (BLOCKED_PREVIEW_SEGMENTS.test(rel)) {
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
  options?: { probeHttp?: boolean },
): Promise<ErenPreviewProjectInfo> {
  const rootDir = await ensureWorkspace(ownerId, projectId);
  const [tree, runtime] = await Promise.all([
    listPreviewWorkspaceTree(ownerId, projectId, 500),
    detectPreviewProjectRuntime(rootDir),
  ]);
  const filePaths = tree.filter((n) => n.type === "file").map((n) => n.path);

  const htmlFiles = filePaths.filter((p) => /\.html?$/i.test(p));
  const preferredOrder = [
    ...(runtime.entryHtmlPath ? [runtime.entryHtmlPath] : []),
    "index.html",
    "index.htm",
    "public/index.html",
    "dist/index.html",
    "build/index.html",
    "out/index.html",
  ];
  const dedupedPreferred = Array.from(new Set(preferredOrder));
  const entryFiles = [
    ...dedupedPreferred.filter((p) => htmlFiles.includes(p)),
    ...htmlFiles.filter((p) => !dedupedPreferred.includes(p)),
  ];

  let hasDevScript = false;
  let hasStartScript = false;
  let devScriptName: "dev" | "start" | null = null;
  let devScriptCommand: string | null = null;

  const targetPkgPath = path.join(
    rootDir,
    runtime.rootSubdir === "." ? "" : runtime.rootSubdir,
    "package.json",
  );
  const fallbackPkgPath = path.join(rootDir, "package.json");
  const pkgPath = fsSync.existsSync(targetPkgPath) ? targetPkgPath : fallbackPkgPath;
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

  // Also allow universal non-npm servers (Python / standalone Node / fullstack) to trigger Dev Server Controls cleanly
  if (!hasDevScript && runtime.canStartServer && runtime.startPlan) {
    hasDevScript = true;
    devScriptName = "start";
    devScriptCommand = runtime.startPlan.command;
  }

  let runningProc = getRunningProcessForProject(projectId, ownerId);
  if (options?.probeHttp && runningProc && runningProc.running) {
    runningProc = (await checkProcessHealth(projectId, ownerId, runningProc.name)) ?? runningProc;
  }
  const backendProc = getBackendProcessForProject(projectId, ownerId);
  const runningProcs = getRunningProcessesForProject(projectId, ownerId);
  const history = getLastProcessHistoryForProject(projectId, ownerId);

  let devServer: ErenPreviewProjectInfo["devServer"];
  let httpHealthStatus: PreviewHttpHealthStatus = "unknown";
  let httpStatusCode: number | null = null;
  let latencyMs: number | null = null;
  let lastHealthyAt: number | null = null;
  let lastHttpCheckAt: number | null = null;

  if (runningProc && runningProc.running) {
    const tcpAlive = runningProc.port > 0 ? await probeTcpPort("127.0.0.1", runningProc.port, 120) : false;
    if (tcpAlive && runningProc.port > 0 && runningProc.httpHealthStatus === undefined) {
      const probe = await probeHttpEndpoint("127.0.0.1", runningProc.port, runtime.startPlan?.probePath || "/", 600);
      httpHealthStatus = probe.ok ? "healthy" : probe.statusCode !== null ? "degraded" : "unreachable";
      httpStatusCode = probe.statusCode;
      latencyMs = probe.latencyMs;
      lastHttpCheckAt = Date.now();
      if (probe.ok) lastHealthyAt = lastHttpCheckAt;
    } else {
      httpHealthStatus = runningProc.httpHealthStatus ?? (tcpAlive ? "healthy" : "unreachable");
      httpStatusCode = runningProc.httpStatusCode ?? null;
      latencyMs = runningProc.lastHealthLatencyMs ?? null;
      lastHealthyAt = runningProc.lastHealthyAt ?? null;
      lastHttpCheckAt = runningProc.lastHttpCheckAt ?? null;
    }
    devServer = {
      running: true,
      name: runningProc.name,
      port: runningProc.port,
      pid: runningProc.pid,
      role: runningProc.role ?? runtime.startPlan?.role,
      framework: runningProc.framework ?? runtime.framework,
      state: tcpAlive ? "listening" : runningProc.state,
      healthStatus:
        runningProc.healthStatus === "unhealthy" ||
        httpHealthStatus === "degraded" ||
        httpHealthStatus === "unreachable"
          ? "unhealthy"
          : tcpAlive
            ? "healthy"
            : runningProc.healthStatus,
      httpHealthStatus,
      httpStatusCode,
      lastHealthLatencyMs: latencyMs,
      wsStatus: runningProc.wsStatus ?? "none",
      wsActiveConnections: runningProc.wsActiveConnections ?? 0,
      ...(runningProc.staleSince ? { staleSince: runningProc.staleSince } : {}),
      ...(runningProc.staleReason ? { staleReason: runningProc.staleReason } : {}),
      exitCode: runningProc.exitCode,
      ...(runningProc.failureReason ? { failureReason: runningProc.failureReason } : {}),
      restartCount: runningProc.restartCount,
      ...(runningProc.lastRestartAt ? { lastRestartAt: runningProc.lastRestartAt } : {}),
      startedAt: runningProc.startedAt,
      logs: runningProc.logs.slice(-200),
    };
  } else if (history) {
    httpHealthStatus = "unreachable";
    devServer = {
      running: false,
      name: history.name,
      port: history.port,
      pid: history.pid,
      role: history.role ?? runtime.startPlan?.role,
      framework: history.framework ?? runtime.framework,
      state: history.state,
      healthStatus: history.healthStatus,
      httpHealthStatus: "unreachable",
      httpStatusCode: history.httpStatusCode ?? null,
      lastHealthLatencyMs: history.lastHealthLatencyMs ?? null,
      wsStatus: history.wsStatus ?? "none",
      wsActiveConnections: 0,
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
      role: runtime.startPlan?.role,
      framework: runtime.framework,
      state: "stopped",
      healthStatus: "dead",
      httpHealthStatus: "unknown",
      wsStatus: "none",
      wsActiveConnections: 0,
      restartCount: 0,
      logs: [],
    };
  }

  const logDiagnosis = diagnoseProcessFailureLogs(devServer.logs);
  const actionableError =
    runtime.missingDependencies && !devServer.running
      ? runtime.missingDependencyReason
      : devServer.failureReason ?? logDiagnosis ?? null;
  const recoveryHint =
    runtime.missingDependencies && runtime.installCommand
      ? `Run '${runtime.installCommand}' to install project dependencies.`
      : devServer.state === "crashed" || devServer.state === "failed"
        ? "Inspect logs below, click Restart Server, or ask Eren to fix the failing startup error."
        : devServer.staleReason
          ? devServer.staleReason
          : null;

  const diagnostics: ErenPreviewDiagnosticsSnapshot = {
    framework: runtime.framework,
    frameworkLabel: runtime.frameworkLabel,
    appKind: runtime.appKind,
    packageManager: runtime.packageManager,
    rootSubdir: runtime.rootSubdir,
    backendSubdir: runtime.backendSubdir,
    isFullStack: runtime.isFullStack,
    hmrSupported: runtime.hmrSupported,
    httpHealthStatus,
    httpStatusCode,
    latencyMs,
    lastHealthyAt,
    lastHttpCheckAt,
    wsStatus: runningProc?.wsStatus ?? "none",
    wsActiveConnections: runningProc?.wsActiveConnections ?? 0,
    wsLastError: runningProc?.wsLastError ?? null,
    stale: Boolean(runningProc?.staleSince),
    staleReason: runningProc?.staleReason ?? null,
    missingDependencies: runtime.missingDependencies,
    missingDependencyReason: runtime.missingDependencyReason,
    installCommand: runtime.installCommand,
    actionableError,
    recoveryHint,
    backendProcess: backendProc
      ? {
          name: backendProc.name,
          port: backendProc.port,
          running: backendProc.running,
          state: backendProc.state,
          healthStatus: backendProc.healthStatus,
        }
      : null,
  };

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
    runtime,
    diagnostics,
    devServer,
    processes: runningProcs.map((proc) => ({
      name: proc.name,
      port: proc.port,
      running: proc.running,
      ...(proc.role ? { role: proc.role } : {}),
      ...(proc.framework ? { framework: proc.framework } : {}),
      state: proc.state,
      healthStatus: proc.healthStatus,
      ...(proc.httpHealthStatus ? { httpHealthStatus: proc.httpHealthStatus } : {}),
      ...(proc.lastHealthLatencyMs !== undefined ? { lastHealthLatencyMs: proc.lastHealthLatencyMs } : {}),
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
