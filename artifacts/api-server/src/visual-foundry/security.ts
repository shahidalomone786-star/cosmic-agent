import { createHash } from "node:crypto";
import path from "node:path";
import {
  defaultPerformHttpsGet,
  resolveAndValidatePublicHost,
  type HttpsGetResponse,
  type WebFetchHooks,
} from "../eren/eren-web";
import type { LicenseEvaluationResult, LicenseSnapshot, NormalizedVisualAsset } from "./types";

export const APPROVED_FOUNDRY_HOSTS = new Set([
  "api.iconify.design",
  "ui.shadcn.com",
  "api.openverse.org",
  "fonts.google.com",
  "fonts.googleapis.com",
]);

export const MAX_SVG_BYTES = 256 * 1024;
export const MAX_LOTTIE_BYTES = 512 * 1024;
export const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;
export const MAX_REGISTRY_ITEM_BYTES = 512 * 1024;
export const FOUNDRY_HTTP_TIMEOUT_MS = 10_000;
export const FOUNDRY_HTTP_MAX_BYTES = 2 * 1024 * 1024;

const PROTECTED_TARGET_PATTERN =
  /(^|\/)(\.env(?:\..+)?|\.git|node_modules|\.npmrc|\.netrc|id_rsa(?:\..+)?|(?:secrets?|credentials?|client_secret|service[-_]?account)(?:\.[a-z0-9]+)?|authStore\.(?:[cm]?[jt]sx?)|AuthContext\.(?:[cm]?[jt]sx?)|auth(?:-middleware|-config|-secret|-service)?\.(?:[cm]?[jt]sx?|json|ya?ml))(\/|$)|(^|\/).*?\.(pem|key|p12|pfx|crt|env|sh|bash|zsh|bat|cmd|ps1|exe|dll|so|dylib|msi|vbs)$/i;

export function sha256Hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

export function isApprovedFoundryHost(hostname: string): boolean {
  const clean = hostname.trim().toLowerCase().replace(/\.$/, "");
  return APPROVED_FOUNDRY_HOSTS.has(clean);
}

export async function foundrySafeHttpsGet(
  rawUrl: string,
  options?: {
    timeoutMs?: number;
    maxBytes?: number;
    maxRedirects?: number;
    headers?: Record<string, string>;
    signal?: AbortSignal;
    hooks?: WebFetchHooks;
  },
): Promise<HttpsGetResponse & { finalUrl: string }> {
  const maxRedirects = options?.maxRedirects ?? 3;
  const timeoutMs = options?.timeoutMs ?? FOUNDRY_HTTP_TIMEOUT_MS;
  const maxBytes = options?.maxBytes ?? FOUNDRY_HTTP_MAX_BYTES;
  let currentUrl = rawUrl;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    let urlObj: URL;
    try {
      urlObj = new URL(currentUrl);
    } catch {
      throw new Error(`Visual Foundry rejected invalid URL '${currentUrl}'.`);
    }

    if (urlObj.protocol !== "https:") {
      throw new Error(
        `Visual Foundry rejected non-HTTPS URL '${urlObj.protocol}'. Only HTTPS requests to approved hosts are allowed.`,
      );
    }

    if (!isApprovedFoundryHost(urlObj.hostname)) {
      throw new Error(
        `Visual Foundry blocked request to unapproved remote host '${urlObj.hostname}'.`,
      );
    }

    const pinnedAddress = await resolveAndValidatePublicHost(
      urlObj,
      options?.hooks?.lookupAll,
      "visual_foundry",
    );

    const doGet =
      options?.hooks?.performHttpsGet ??
      ((reqInput) =>
        defaultPerformHttpsGet({
          ...reqInput,
          toolLabel: "visual_foundry",
        }));

    const res = await doGet({
      url: urlObj,
      pinnedAddress,
      timeoutMs,
      maxBytes,
      headers: {
        "User-Agent": "CosmicVisualFoundry/1.0 (+https://cosmicagent.dev)",
        Accept: "application/json, text/css, image/svg+xml, text/plain, */*;q=0.5",
        ...(options?.headers ?? {}),
      },
      method: "GET",
      signal: options?.signal,
    });

    const isRedirect =
      res.statusCode === 301 ||
      res.statusCode === 302 ||
      res.statusCode === 303 ||
      res.statusCode === 307 ||
      res.statusCode === 308;

    if (isRedirect) {
      const locHeader = res.headers.location;
      const location = Array.isArray(locHeader) ? locHeader[0] : locHeader;
      if (!location) {
        throw new Error("Visual Foundry redirect response omitted Location header.");
      }
      const nextUrl = new URL(location, urlObj);
      if (nextUrl.protocol !== "https:") {
        throw new Error(
          `Visual Foundry blocked redirect to non-HTTPS URL '${nextUrl.protocol}'.`,
        );
      }
      if (!isApprovedFoundryHost(nextUrl.hostname)) {
        throw new Error(
          `Visual Foundry blocked redirect to unapproved remote host '${nextUrl.hostname}'.`,
        );
      }
      currentUrl = nextUrl.toString();
      continue;
    }

    return {
      ...res,
      finalUrl: urlObj.toString(),
    };
  }

  throw new Error(`Visual Foundry exceeded maximum redirect limit (${maxRedirects}).`);
}

export function assertSafeFoundryTargetPath(rawPath: unknown): string {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    throw new Error("A non-empty workspace-relative target path is required.");
  }
  if (rawPath.includes("\0")) {
    throw new Error("Unsafe target path containing null byte rejected.");
  }
  const trimmed = rawPath.trim();
  let decoded = trimmed;
  try {
    decoded = decodeURIComponent(trimmed);
  } catch {
    throw new Error("Unsafe percent-encoded target path rejected.");
  }
  const normalizedSlash = decoded.replaceAll("\\", "/");
  if (
    normalizedSlash.startsWith("/") ||
    path.isAbsolute(trimmed) ||
    path.win32.isAbsolute(trimmed)
  ) {
    throw new Error(`Unsafe target path rejected (absolute paths disallowed): '${rawPath}'.`);
  }
  const segments = normalizedSlash.split("/").filter(Boolean);
  if (segments.includes("..")) {
    throw new Error(`Unsafe path traversal segment '..' rejected: '${rawPath}'.`);
  }
  const normalized = path.posix.normalize(normalizedSlash);
  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../")) {
    throw new Error(`Unsafe target path normalized outside project root: '${rawPath}'.`);
  }
  if (PROTECTED_TARGET_PATTERN.test(normalized)) {
    throw new Error(`Protected or executable target path disallowed: '${normalized}'.`);
  }
  return normalized;
}

export function sanitizeSvgContent(rawSvg: string): {
  ok: boolean;
  sanitized: string;
  removedCount: number;
  error?: string;
} {
  if (typeof rawSvg !== "string" || !rawSvg.trim()) {
    return { ok: false, sanitized: "", removedCount: 0, error: "SVG content is empty." };
  }
  if (Buffer.byteLength(rawSvg, "utf8") > MAX_SVG_BYTES) {
    return {
      ok: false,
      sanitized: "",
      removedCount: 0,
      error: `SVG exceeds maximum permitted size (${MAX_SVG_BYTES} bytes).`,
    };
  }

  let removedCount = 0;
  let svg = rawSvg.trim();

  // Strip UTF-8 BOM
  svg = svg.replace(/^\uFEFF/, "");

  // Strip DTD / ENTITY / XML processing instructions (XXE mitigation)
  const beforeDtd = svg;
  svg = svg
    .replace(/<!DOCTYPE[\s\S]*?(?:\]>|>)/gi, () => {
      removedCount += 1;
      return "";
    })
    .replace(/<!ENTITY[\s\S]*?>/gi, () => {
      removedCount += 1;
      return "";
    })
    .replace(/<\?xml-stylesheet[\s\S]*?\?>/gi, () => {
      removedCount += 1;
      return "";
    })
    .replace(/<\?xml[\s\S]*?\?>/gi, "")
    .trim();
  if (beforeDtd !== svg && removedCount === 0) removedCount += 1;

  // Strip HTML comments that might smuggle markup
  svg = svg.replace(/<!--[\s\S]*?-->/g, "");

  // Remove dangerous elements & nested contents
  const blockedTagPairs = [
    "script",
    "foreignObject",
    "iframe",
    "object",
    "embed",
    "applet",
    "audio",
    "video",
  ];
  for (const tag of blockedTagPairs) {
    const pairRe = new RegExp(`<${tag}\\b[\\s\\S]*?<\\/${tag}>`, "gi");
    const selfRe = new RegExp(`<${tag}\\b[^>]*\\/?>`, "gi");
    svg = svg.replace(pairRe, () => {
      removedCount += 1;
      return "";
    });
    svg = svg.replace(selfRe, () => {
      removedCount += 1;
      return "";
    });
  }

  // Strip event handler attributes (onload, onclick, onerror, etc.)
  svg = svg.replace(/\s+on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, () => {
    removedCount += 1;
    return "";
  });

  // Strip dangerous URI schemes in attributes
  svg = svg.replace(
    /\s+(?:href|xlink:href|src|action|formaction)\s*=\s*(?:"\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^"]*"|'\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^']*')/gi,
    () => {
      removedCount += 1;
      return "";
    },
  );

  // Strip external URL references in <use href="..."> / <image href="...">
  svg = svg.replace(
    /\s+(?:href|xlink:href|src)\s*=\s*(?:"\s*https?:\/\/[^"]*"|'\s*https?:\/\/[^']*')/gi,
    () => {
      removedCount += 1;
      return "";
    },
  );

  // Strip javascript:/expression()/external url(http...) inside inline style attributes
  svg = svg.replace(/style\s*=\s*("([^"]*)"|'([^']*)')/gi, (full, _q, dq, sq) => {
    const val = typeof dq === "string" ? dq : typeof sq === "string" ? sq : "";
    if (/javascript\s*:|expression\s*\(|url\s*\(\s*['"]?\s*https?:/i.test(val)) {
      removedCount += 1;
      return "";
    }
    return full;
  });

  svg = svg.trim();
  const svgStart = svg.search(/<svg\b/i);
  const svgEnd = svg.toLowerCase().lastIndexOf("</svg>");
  if (svgStart === -1 || svgEnd === -1) {
    return {
      ok: false,
      sanitized: "",
      removedCount,
      error: "Input does not contain a valid <svg>...</svg> element.",
    };
  }
  svg = svg.slice(svgStart, svgEnd + "</svg>".length);

  return {
    ok: true,
    sanitized: svg,
    removedCount,
  };
}

const DISALLOWED_LOTTIE_SCRIPT_PATTERN =
  /\b(?:eval|Function|setTimeout|setInterval|XMLHttpRequest|fetch|document\.cookie|window\.location)\s*(?:\(|=)|<script\b|javascript\s*:/i;

export function validateLottieJson(rawInput: string | Record<string, unknown>): {
  ok: boolean;
  parsed?: Record<string, unknown>;
  serialized?: string;
  error?: string;
} {
  let serialized: string;
  let parsed: unknown;

  if (typeof rawInput === "string") {
    if (Buffer.byteLength(rawInput, "utf8") > MAX_LOTTIE_BYTES) {
      return {
        ok: false,
        error: `Lottie JSON exceeds maximum allowed size (${MAX_LOTTIE_BYTES} bytes).`,
      };
    }
    if (DISALLOWED_LOTTIE_SCRIPT_PATTERN.test(rawInput)) {
      return {
        ok: false,
        error: "Lottie JSON contains disallowed script or expression patterns.",
      };
    }
    try {
      parsed = JSON.parse(rawInput);
    } catch {
      return { ok: false, error: "Invalid Lottie JSON syntax." };
    }
    serialized = rawInput;
  } else if (rawInput && typeof rawInput === "object") {
    serialized = JSON.stringify(rawInput);
    if (Buffer.byteLength(serialized, "utf8") > MAX_LOTTIE_BYTES) {
      return {
        ok: false,
        error: `Lottie JSON exceeds maximum allowed size (${MAX_LOTTIE_BYTES} bytes).`,
      };
    }
    if (DISALLOWED_LOTTIE_SCRIPT_PATTERN.test(serialized)) {
      return {
        ok: false,
        error: "Lottie JSON contains disallowed script or expression patterns.",
      };
    }
    parsed = rawInput;
  } else {
    return { ok: false, error: "Lottie JSON payload must be a string or object." };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "Lottie JSON root must be an object." };
  }

  const obj = parsed as Record<string, unknown>;
  if (!Array.isArray(obj.layers)) {
    return { ok: false, error: "Lottie JSON must define a 'layers' array." };
  }

  return {
    ok: true,
    parsed: obj,
    serialized,
  };
}

export function inspectUploadedAssetBuffer(
  filename: string,
  buf: Buffer,
): {
  ok: boolean;
  format: string;
  mimeType: string;
  isBinary: boolean;
  sanitizedText?: string;
  error?: string;
} {
  if (buf.byteLength === 0) {
    return { ok: false, format: "unknown", mimeType: "application/octet-stream", isBinary: true, error: "Uploaded file is empty." };
  }
  if (buf.byteLength > MAX_UPLOAD_BYTES) {
    return {
      ok: false,
      format: "unknown",
      mimeType: "application/octet-stream",
      isBinary: true,
      error: `Uploaded file exceeds maximum allowed size (${MAX_UPLOAD_BYTES} bytes).`,
    };
  }

  const ext = path.extname(filename).toLowerCase();

  if (ext === ".svg") {
    const text = buf.toString("utf8");
    const svgCheck = sanitizeSvgContent(text);
    if (!svgCheck.ok) {
      return { ok: false, format: "svg", mimeType: "image/svg+xml", isBinary: false, error: svgCheck.error };
    }
    return {
      ok: true,
      format: "svg",
      mimeType: "image/svg+xml",
      isBinary: false,
      sanitizedText: svgCheck.sanitized,
    };
  }

  if (ext === ".json") {
    const text = buf.toString("utf8");
    const lottieCheck = validateLottieJson(text);
    if (!lottieCheck.ok) {
      return {
        ok: false,
        format: "lottie-json",
        mimeType: "application/json",
        isBinary: false,
        error: lottieCheck.error,
      };
    }
    return {
      ok: true,
      format: "lottie-json",
      mimeType: "application/json",
      isBinary: false,
      sanitizedText: lottieCheck.serialized,
    };
  }

  if (ext === ".png") {
    const isPng =
      buf.length >= 8 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a;
    if (!isPng) {
      return {
        ok: false,
        format: "png",
        mimeType: "image/png",
        isBinary: true,
        error: "Unsupported or unrecognized binary file signature for .png.",
      };
    }
    return { ok: true, format: "png", mimeType: "image/png", isBinary: true };
  }

  if (ext === ".jpg" || ext === ".jpeg") {
    const isJpg = buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    if (!isJpg) {
      return {
        ok: false,
        format: "jpg",
        mimeType: "image/jpeg",
        isBinary: true,
        error: "Unsupported or unrecognized binary file signature for .jpg/.jpeg.",
      };
    }
    return { ok: true, format: "jpg", mimeType: "image/jpeg", isBinary: true };
  }

  if (ext === ".webp") {
    const isWebp =
      buf.length >= 12 &&
      buf.subarray(0, 4).toString("ascii") === "RIFF" &&
      buf.subarray(8, 12).toString("ascii") === "WEBP";
    if (!isWebp) {
      return {
        ok: false,
        format: "webp",
        mimeType: "image/webp",
        isBinary: true,
        error: "Unsupported or unrecognized binary file signature for .webp.",
      };
    }
    return { ok: true, format: "webp", mimeType: "image/webp", isBinary: true };
  }

  return {
    ok: false,
    format: "unknown",
    mimeType: "application/octet-stream",
    isBinary: true,
    error: `Unsupported or unrecognized upload file extension '${ext}'. Allowed: .svg, .json (Lottie), .png, .jpg, .webp.`,
  };
}

export function buildLicenseSnapshot(
  asset: Pick<
    NormalizedVisualAsset,
    | "asset_id"
    | "title"
    | "creator"
    | "source_url"
    | "license_id"
    | "license_url"
    | "attribution_required"
    | "commercial_use"
    | "modification_allowed"
    | "redistribution_allowed"
    | "license_verified_at"
  >,
): LicenseSnapshot {
  const attributionText = asset.attribution_required
    ? `${asset.title} by ${asset.creator} (${asset.license_id}) — ${asset.source_url}`
    : null;
  return {
    asset_id: asset.asset_id,
    title: asset.title,
    license_id: asset.license_id || "unknown",
    license_url: asset.license_url ?? null,
    attribution_required: asset.attribution_required ?? null,
    commercial_use: asset.commercial_use ?? null,
    modification_allowed: asset.modification_allowed ?? null,
    redistribution_allowed: asset.redistribution_allowed ?? null,
    license_verified_at: asset.license_verified_at ?? null,
    attribution_text: attributionText,
  };
}

export function evaluateLicenseForInstall(snapshot: LicenseSnapshot): LicenseEvaluationResult {
  const licenseId = (snapshot.license_id ?? "unknown").trim();
  const normalizedLower = licenseId.toLowerCase();

  if (!licenseId || normalizedLower === "unknown" || normalizedLower === "unverified") {
    return {
      permitted: false,
      requires_attribution: snapshot.attribution_required ?? true,
      warning: `License is ${licenseId || "unknown"}. Manual review required before installation.`,
      reason: `Blocked installation for '${snapshot.asset_id}': unknown or unverified license metadata.`,
    };
  }

  if (snapshot.commercial_use === false || /\bnc\b/i.test(normalizedLower)) {
    return {
      permitted: false,
      requires_attribution: snapshot.attribution_required ?? true,
      warning: `License '${licenseId}' restricts commercial use.`,
      reason: `Blocked installation for '${snapshot.asset_id}': license '${licenseId}' restricts commercial use.`,
    };
  }

  if (snapshot.commercial_use === null) {
    return {
      permitted: false,
      requires_attribution: snapshot.attribution_required ?? true,
      warning: `License '${licenseId}' has unverified commercial-use terms.`,
      reason: `Blocked installation for '${snapshot.asset_id}': unknown or unverified commercial-use permission.`,
    };
  }

  const requiresAttribution = snapshot.attribution_required === true;
  return {
    permitted: true,
    requires_attribution: requiresAttribution,
    warning: requiresAttribution
      ? `License '${licenseId}' requires attribution in THIRD_PARTY_NOTICES.md.`
      : null,
    reason: null,
  };
}
