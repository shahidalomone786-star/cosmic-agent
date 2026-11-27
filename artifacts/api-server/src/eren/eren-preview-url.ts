export class PreviewUrlSecurityError extends Error {
  readonly code = "PREVIEW_URL_SCOPE_VIOLATION";

  constructor(message: string) {
    super(message);
    this.name = "PreviewUrlSecurityError";
  }
}

export interface PreviewUrlContext {
  previewBasePath?: string | null;
  apiBase?: string | null;
  basePath?: string | null;
  currentPathname?: string | null;
  origin?: string | null;
}

const PREVIEW_TOKEN_PREFIX_RE = /^(\/api\/eren\/preview\/([^/?#]+))(\/.*)?$/i;
const EXTERNAL_OR_SPECIAL_SCHEME_RE = /^(?:https?:\/\/|\/\/|data:|blob:|mailto:|tel:|javascript:|#)/i;

export function extractPreviewTokenPrefix(rawPath?: string | null): {
  prefix: string;
  token: string;
} | null {
  if (!rawPath || typeof rawPath !== "string") return null;
  let pathname = rawPath.trim();
  if (/^https?:\/\//i.test(pathname)) {
    try {
      pathname = new URL(pathname).pathname;
    } catch {
      return null;
    }
  }
  const match = PREVIEW_TOKEN_PREFIX_RE.exec(pathname);
  if (!match) return null;
  const prefix = match[1]!.replace(/\/+$/, "");
  const token = match[2]!;
  // Do not treat reserved preview API routes as token prefixes
  if (["token", "info", "files", "file", "events", "dev-server"].includes(token.toLowerCase())) {
    return null;
  }
  return { prefix, token };
}

function normalizePathSegments(rawPath: string): string {
  const isAbs = rawPath.startsWith("/");
  const segments = rawPath.split("/");
  const stack: string[] = [];
  for (const seg of segments) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length > 0) stack.pop();
      continue;
    }
    stack.push(seg);
  }
  const joined = `${isAbs ? "/" : ""}${stack.join("/")}`;
  return joined || (isAbs ? "/" : "");
}

function getInjectedPreviewContext(): PreviewUrlContext | undefined {
  try {
    const g = globalThis as {
      window?: {
        __EREN_PREVIEW_CONTEXT__?: PreviewUrlContext;
        location?: { pathname?: string; origin?: string };
      };
      __EREN_PREVIEW_CONTEXT__?: PreviewUrlContext;
    };
    const ctx = g.window?.__EREN_PREVIEW_CONTEXT__ ?? g.__EREN_PREVIEW_CONTEXT__;
    const currentPathname = g.window?.location?.pathname;
    const origin = g.window?.location?.origin;
    if (!ctx && !currentPathname) return undefined;
    return {
      ...ctx,
      ...(currentPathname ? { currentPathname } : {}),
      ...(origin && origin !== "null" ? { origin } : {}),
    };
  } catch {
    return undefined;
  }
}

export function resolvePreviewBasePrefix(context?: PreviewUrlContext): string {
  const injected = getInjectedPreviewContext();
  const merged: PreviewUrlContext = {
    ...injected,
    ...context,
  };

  if (merged.previewBasePath && merged.previewBasePath.trim()) {
    const extracted = extractPreviewTokenPrefix(merged.previewBasePath.trim());
    if (extracted) return extracted.prefix;
    return `/${merged.previewBasePath.trim().replace(/^\/+|\/+$/g, "")}`;
  }

  if (merged.apiBase && merged.apiBase.trim()) {
    const clean = merged.apiBase.trim();
    if (/^https?:\/\//i.test(clean)) {
      return clean.replace(/\/+$/, "");
    }
    return `/${clean.replace(/^\/+|\/+$/g, "")}`;
  }

  const fromPathname = extractPreviewTokenPrefix(merged.currentPathname);
  if (fromPathname) {
    return fromPathname.prefix;
  }

  if (merged.basePath && merged.basePath.trim() && merged.basePath.trim() !== "/") {
    return `/${merged.basePath.trim().replace(/^\/+|\/+$/g, "")}`;
  }

  return "";
}

export function resolvePreviewApiUrl(
  target: string,
  context?: PreviewUrlContext,
): string {
  const raw = typeof target === "string" ? target.trim() : "";
  if (!raw) {
    return resolvePreviewBasePrefix(context) || "/";
  }

  // External HTTP(S), protocol-relative, data/blob/mailto/hash URLs pass through untouched
  if (EXTERNAL_OR_SPECIAL_SCHEME_RE.test(raw)) {
    // Check if an explicit same-origin preview URL attempts cross-token escape
    if (/^https?:\/\//i.test(raw)) {
      try {
        const parsed = new URL(raw);
        const targetToken = extractPreviewTokenPrefix(parsed.pathname);
        const activeBase = resolvePreviewBasePrefix(context);
        const activeToken = extractPreviewTokenPrefix(activeBase);
        if (targetToken && activeToken && targetToken.token !== activeToken.token) {
          throw new PreviewUrlSecurityError(
            `Cross-token preview request rejected ('${targetToken.token}' !== '${activeToken.token}').`,
          );
        }
      } catch (err) {
        if (err instanceof PreviewUrlSecurityError) throw err;
      }
    }
    return raw;
  }

  const basePrefix = resolvePreviewBasePrefix(context);
  const activeTokenInfo = extractPreviewTokenPrefix(basePrefix);

  // Split query/hash carefully before normalizing path
  const qIdx = raw.indexOf("?");
  const hIdx = raw.indexOf("#");
  const cutIdx =
    qIdx >= 0 && hIdx >= 0
      ? Math.min(qIdx, hIdx)
      : qIdx >= 0
        ? qIdx
        : hIdx;
  const rawPath = cutIdx >= 0 ? raw.slice(0, cutIdx) : raw;
  const suffix = cutIdx >= 0 ? raw.slice(cutIdx) : "";

  // Check if target already names a preview token route
  const explicitTargetToken = extractPreviewTokenPrefix(rawPath);
  if (explicitTargetToken) {
    if (activeTokenInfo && explicitTargetToken.token !== activeTokenInfo.token) {
      throw new PreviewUrlSecurityError(
        `Cross-token preview escape rejected: cannot target token '${explicitTargetToken.token}' from '${activeTokenInfo.token}'.`,
      );
    }
    // Idempotent normalization inside matching preview scope
    const rest = rawPath.slice(explicitTargetToken.prefix.length);
    const cleanRest = normalizePathSegments(rest.startsWith("/") ? rest : `/${rest}`);
    return `${explicitTargetToken.prefix}${cleanRest === "/" && !rawPath.endsWith("/") ? "/" : cleanRest}${suffix}`;
  }

  // Strip leading ./ so nested routes like /items/42 NEVER produce /items/42/api/...
  const appRootRelative = rawPath.startsWith("./")
    ? `/${rawPath.slice(2)}`
    : rawPath.startsWith("/")
      ? rawPath
      : `/${rawPath}`;

  const cleanAppPath = normalizePathSegments(appRootRelative);

  if (!basePrefix) {
    return `${cleanAppPath}${suffix}`;
  }

  if (/^https?:\/\//i.test(basePrefix)) {
    return `${basePrefix.replace(/\/+$/, "")}${cleanAppPath}${suffix}`;
  }

  const cleanBase = `/${basePrefix.replace(/^\/+|\/+$/g, "")}`;
  // Avoid double-prefixing if caller passed `${basePath}/api/...` when basePath is non-empty
  if (cleanBase !== "/" && (cleanAppPath === cleanBase || cleanAppPath.startsWith(`${cleanBase}/`))) {
    return `${cleanAppPath}${suffix}`;
  }

  return `${cleanBase}${cleanAppPath === "/" ? "/" : cleanAppPath}${suffix}`;
}

export type PreviewHeadersInput = Headers | Record<string, string> | Array<[string, string]>;

export function resolvePreviewFetchHeaders(
  resolvedUrl: string,
  headers?: PreviewHeadersInput,
  options?: { csrfToken?: string; authToken?: string },
): Headers {
  const out = new Headers(headers ?? {});
  const isExternal = /^https?:\/\//i.test(resolvedUrl) || resolvedUrl.startsWith("//");
  if (!isExternal) {
    if (options?.csrfToken && !out.has("X-CSRF-Token")) {
      out.set("X-CSRF-Token", options.csrfToken);
    }
    if (options?.authToken && !out.has("Authorization")) {
      out.set("Authorization", options.authToken.startsWith("Bearer ") ? options.authToken : `Bearer ${options.authToken}`);
    }
  }
  return out;
}
