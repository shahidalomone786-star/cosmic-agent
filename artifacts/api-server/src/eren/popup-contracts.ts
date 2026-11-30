import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import dns from "node:dns/promises";
import net from "node:net";
import path from "node:path";
import { redactSecrets } from "../lib/redact-secrets";
import { safeWorkspaceRelative, workspacePath } from "../workspace/local-workspace";
import type {
  ErenQuestionOption,
  ErenQuestionPopupInput,
  ErenQuestionPopupResult,
  ErenQuestionSelectionMode,
  ErenVisualDemoPopupInput,
  ErenVisualDemoPopupResult,
  ErenVisualDemoPreviewItem,
  ErenVisualPreviewAssetKind,
} from "./eren-types";

export class PopupContractError extends Error {
  status: number;
  code: string;

  constructor(message: string, status = 400, code = "invalid_popup_contract") {
    super(message);
    this.name = "PopupContractError";
    this.status = status;
    this.code = code;
  }
}

const REQUEST_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/;

const DISALLOWED_STOCK_OR_PLACEHOLDER_HOST_RE =
  /(?:^|\.)(?:unsplash\.com|pexels\.com|pixabay\.com|shutterstock\.com|istockphoto\.com|gettyimages\.com|dreamstime\.com|123rf\.com|depositphotos\.com|picsum\.photos|placeholder\.com|via\.placeholder\.com|placehold\.co|placekitten\.com|dummyimage\.com|lorempixel\.com|loremflickr\.com|fakeimg\.pl|stockcake\.com|freepik\.com)$/i;

const PLACEHOLDER_PATH_RE =
  /(?:^|\/|_|-)(?:placeholder|dummy[-_]?img|stock[-_]?(?:photo|image)|no[-_]?image|missing[-_]?image|blank\.(?:png|gif|jpe?g)|spacer\.gif|1x1\.(?:png|gif))(?:\.|\/|$|\?)/i;

const PLACEHOLDER_COPY_RE =
  /\b(?:lorem\s+ipsum|dolor\s+sit\s+amet|tbd|placeholder\s+(?:text|image|preview|card)|fake\s+(?:screenshot|preview|image)|coming\s+soon\s+placeholder)\b/i;

const MISMATCHED_GENERIC_STOCK_WORDS = new Set([
  "mountain",
  "landscape",
  "forest",
  "beach",
  "kitten",
  "puppy",
  "sunset",
  "waterfall",
  "nature",
  "stock",
]);

let allowLoopbackAssetFetchForTest = false;
let assetFetchOverrideForTest: typeof fetch | null = null;

export function setVisualPreviewAssetFetchForTest(
  opts: { fetchFn?: typeof fetch | null; allowLoopback?: boolean } = {},
): void {
  assetFetchOverrideForTest = opts.fetchFn ?? null;
  allowLoopbackAssetFetchForTest = opts.allowLoopback === true;
}

function isPrivateOrBlockedIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const parts = ip.split(".").map((n) => Number.parseInt(n, 10));
    if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return true;
    const [a, b] = parts;
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a >= 224) return true;
    return false;
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    if (
      lower === "::1" ||
      lower === "::" ||
      lower.startsWith("fe80:") ||
      lower.startsWith("fc") ||
      lower.startsWith("fd") ||
      lower.startsWith("::ffff:127.") ||
      lower.startsWith("::ffff:10.") ||
      lower.startsWith("::ffff:192.168.") ||
      lower.startsWith("::ffff:169.254.")
    ) {
      return true;
    }
    return false;
  }
  return true;
}

async function assertSafeRemoteAssetUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new PopupContractError(
      `Invalid preview image URL '${rawUrl}'.`,
      400,
      "invalid_preview_url",
    );
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new PopupContractError(
      `Unsupported preview image URL protocol '${parsed.protocol}'.`,
      400,
      "invalid_preview_url",
    );
  }
  const host = parsed.hostname.toLowerCase();
  if (DISALLOWED_STOCK_OR_PLACEHOLDER_HOST_RE.test(host)) {
    throw new PopupContractError(
      `Preview URL host '${host}' is a stock/placeholder image provider. Provide a genuine application screenshot, project asset, or rendered HTML/CSS preview instead.`,
      400,
      "disallowed_placeholder_asset",
    );
  }
  if (PLACEHOLDER_PATH_RE.test(parsed.pathname + parsed.search)) {
    throw new PopupContractError(
      `Preview URL '${rawUrl}' points to a placeholder/spacer asset, which is not permitted.`,
      400,
      "disallowed_placeholder_asset",
    );
  }

  if (!allowLoopbackAssetFetchForTest) {
    if (
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      host.endsWith(".internal")
    ) {
      throw new PopupContractError(
        `Private/local preview URL host '${host}' is not allowed for remote fetches.`,
        400,
        "blocked_private_asset_url",
      );
    }
    if (net.isIP(host)) {
      if (isPrivateOrBlockedIp(host)) {
        throw new PopupContractError(
          `Private IP '${host}' is blocked for remote preview verification.`,
          400,
          "blocked_private_asset_url",
        );
      }
    } else {
      try {
        const records = await dns.lookup(host, { all: true });
        if (!records.length || records.some((r) => isPrivateOrBlockedIp(r.address))) {
          throw new PopupContractError(
            `Preview URL host '${host}' resolved to a blocked private/internal address.`,
            400,
            "blocked_private_asset_url",
          );
        }
      } catch (err) {
        if (err instanceof PopupContractError) throw err;
        throw new PopupContractError(
          `Could not resolve preview URL host '${host}'.`,
          400,
          "unreachable_preview_asset",
        );
      }
    }
  }
  return parsed;
}

interface ParsedRasterInfo {
  format: "png" | "jpeg" | "gif" | "webp";
  width: number;
  height: number;
}

function inspectRasterBytes(buf: Buffer): ParsedRasterInfo | null {
  if (buf.length < 32) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A + IHDR (16..23)
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a &&
    buf.toString("ascii", 12, 16) === "IHDR"
  ) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    return { format: "png", width, height };
  }

  // GIF87a / GIF89a
  if (
    buf.length >= 10 &&
    (buf.toString("ascii", 0, 6) === "GIF87a" || buf.toString("ascii", 0, 6) === "GIF89a")
  ) {
    const width = buf.readUInt16LE(6);
    const height = buf.readUInt16LE(8);
    return { format: "gif", width, height };
  }

  // WEBP: RIFF....WEBP
  if (
    buf.length >= 30 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  ) {
    const chunk = buf.toString("ascii", 12, 16);
    if (chunk === "VP8X" && buf.length >= 30) {
      const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      return { format: "webp", width, height };
    }
    if (chunk === "VP8 " && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      return { format: "webp", width, height };
    }
    if (chunk === "VP8L" && buf.length >= 25 && buf[20] === 0x2f) {
      const b0 = buf[21];
      const b1 = buf[22];
      const b2 = buf[23];
      const b3 = buf[24];
      const width = 1 + (((b1 & 0x3f) << 8) | b0);
      const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
      return { format: "webp", width, height };
    }
    return { format: "webp", width: 64, height: 64 };
  }

  // JPEG: FF D8 FF ... scan SOF0..SOF2
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    let offset = 2;
    while (offset + 9 < buf.length) {
      if (buf[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const marker = buf[offset + 1];
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2;
        continue;
      }
      if (offset + 4 >= buf.length) break;
      const segLen = buf.readUInt16BE(offset + 2);
      if (segLen < 2) break;
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        if (offset + 8 < buf.length) {
          const height = buf.readUInt16BE(offset + 5);
          const width = buf.readUInt16BE(offset + 7);
          return { format: "jpeg", width, height };
        }
      }
      offset += 2 + segLen;
    }
    return null;
  }

  return null;
}

function assertValidSvgContent(svgText: string, label: string): { width: number; height: number } {
  const trimmed = svgText.trim();
  if (!/<svg\b[^>]*>[\s\S]*<\/svg>/i.test(trimmed)) {
    throw new PopupContractError(
      `SVG asset for '${label}' is malformed or empty.`,
      400,
      "invalid_preview_asset",
    );
  }
  if (
    /<script\b|on[a-z]+\s*=|javascript:|<foreignObject\b/i.test(trimmed)
  ) {
    throw new PopupContractError(
      `SVG asset for '${label}' contains unsafe executable markup.`,
      400,
      "unsafe_preview_asset",
    );
  }
  if (!/<(?:path|rect|circle|polygon|polyline|ellipse|line|text|image|use)\b/i.test(trimmed)) {
    throw new PopupContractError(
      `SVG asset for '${label}' is an empty placeholder without visible vector elements.`,
      400,
      "empty_preview_placeholder",
    );
  }
  const wMatch = trimmed.match(/\bwidth\s*=\s*["']\s*(\d+(?:\.\d+)?)/i);
  const hMatch = trimmed.match(/\bheight\s*=\s*["']\s*(\d+(?:\.\d+)?)/i);
  const width = wMatch ? Math.round(Number(wMatch[1])) : 320;
  const height = hMatch ? Math.round(Number(hMatch[1])) : 200;
  if (width < 16 || height < 16) {
    throw new PopupContractError(
      `SVG asset for '${label}' dimensions (${width}x${height}) are too small to be a genuine UI preview.`,
      400,
      "fabricated_preview_asset",
    );
  }
  return { width, height };
}

export function sanitizePreviewHtmlAndCss(
  rawHtml: string,
  rawCss?: string,
  label = "preview",
): { html: string; css: string } {
  const html = typeof rawHtml === "string" ? rawHtml.trim() : "";
  if (!html || html.length < 12) {
    throw new PopupContractError(
      `HTML preview for '${label}' is empty or too short to represent a genuine rendered design.`,
      400,
      "empty_preview_placeholder",
    );
  }
  if (PLACEHOLDER_COPY_RE.test(html)) {
    throw new PopupContractError(
      `HTML preview for '${label}' contains placeholder copy instead of a genuine UI preview.`,
      400,
      "disallowed_placeholder_asset",
    );
  }
  // Strip executable / active tags and inline JS handlers
  const cleanedHtml = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe>/gi, "")
    .replace(/<object\b[^>]*>[\s\S]*?<\/object>/gi, "")
    .replace(/<embed\b[^>]*\/?>/gi, "")
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/\s(href|src)\s*=\s*(?:"\s*javascript:[^"]*"|'\s*javascript:[^']*')/gi, ' $1="#"')
    .trim();

  const textOnly = cleanedHtml.replace(/<[^>]+>/g, "").trim();
  const hasVisualElement = /<(?:div|section|header|nav|main|footer|button|input|img|svg|ul|ol|table|form|article|aside|card)\b/i.test(
    cleanedHtml,
  );
  if (!hasVisualElement || (!textOnly && !/<svg\b|<img\b/i.test(cleanedHtml))) {
    throw new PopupContractError(
      `HTML preview for '${label}' lacks genuine visible markup or content.`,
      400,
      "empty_preview_placeholder",
    );
  }

  const css = typeof rawCss === "string" ? rawCss.trim() : "";
  const cleanedCss = css
    .replace(/<\/style/gi, "")
    .replace(/@import\b[^;]*;?/gi, "")
    .replace(/expression\s*\([^)]*\)/gi, "")
    .replace(/url\s*\(\s*["']?\s*(?:javascript:|data:text\/html)[^)]*\)/gi, "")
    .slice(0, 24_000);

  return { html: cleanedHtml.slice(0, 64_000), css: cleanedCss };
}

function assertRelevanceBetweenTextAndAsset(
  preview: { title: string; description: string },
  assetHint: string,
): void {
  const combinedCopy = `${preview.title} ${preview.description}`.trim();
  if (PLACEHOLDER_COPY_RE.test(combinedCopy)) {
    throw new PopupContractError(
      `Preview '${preview.title}' uses placeholder copy ('${combinedCopy.slice(0, 80)}'). Provide a genuine description matching the asset.`,
      400,
      "disallowed_placeholder_asset",
    );
  }
  const cleanCopy = combinedCopy.toLowerCase();
  const cleanHint = assetHint.toLowerCase();
  const hintWords = cleanHint.split(/[^a-z0-9]+/).filter((w) => w.length >= 3);
  for (const stockWord of MISMATCHED_GENERIC_STOCK_WORDS) {
    if (hintWords.includes(stockWord) && !cleanCopy.includes(stockWord)) {
      throw new PopupContractError(
        `Preview asset '${assetHint}' appears to be an unrelated stock/generic image ('${stockWord}') that does not correspond to '${preview.title}'.`,
        400,
        "preview_asset_mismatch",
      );
    }
  }
}

export interface VisualPreviewVerificationContext {
  userId: string;
  projectId: string;
}

async function verifySingleVisualPreviewItem(
  raw: Record<string, unknown>,
  ctx: VisualPreviewVerificationContext,
): Promise<ErenVisualDemoPreviewItem> {
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  const description = typeof raw.description === "string" ? raw.description.trim() : "";

  if (!id || id.length > 120) {
    throw new PopupContractError(
      "Each visual preview requires a non-empty 'id' (max 120 chars).",
      400,
      "invalid_preview_id",
    );
  }
  if (!title || title.length > 200) {
    throw new PopupContractError(
      `Visual preview '${id}' requires a non-empty 'title'.`,
      400,
      "invalid_preview_title",
    );
  }
  if (!description || description.length > 2000) {
    throw new PopupContractError(
      `Visual preview '${id}' requires a non-empty 'description'.`,
      400,
      "invalid_preview_description",
    );
  }

  const imageUrlRaw =
    typeof raw.image_url === "string"
      ? raw.image_url.trim()
      : typeof raw.imageUrl === "string"
        ? raw.imageUrl.trim()
        : "";
  const assetRefRaw =
    typeof raw.asset_ref === "string"
      ? raw.asset_ref.trim()
      : typeof raw.assetRef === "string"
        ? raw.assetRef.trim()
        : typeof raw.workspace_path === "string"
          ? raw.workspace_path.trim()
          : "";
  const screenshotBase64Raw =
    typeof raw.screenshot_base64 === "string"
      ? raw.screenshot_base64.trim()
      : "";
  const htmlPreviewRaw =
    raw.html_preview && typeof raw.html_preview === "object" && !Array.isArray(raw.html_preview)
      ? (raw.html_preview as Record<string, unknown>)
      : raw.htmlPreview && typeof raw.htmlPreview === "object" && !Array.isArray(raw.htmlPreview)
        ? (raw.htmlPreview as Record<string, unknown>)
        : null;

  if (!imageUrlRaw && !assetRefRaw && !screenshotBase64Raw && !htmlPreviewRaw) {
    throw new PopupContractError(
      `Visual preview '${id}' has no visual asset reference ('image_url', 'asset_ref', 'screenshot_base64', or 'html_preview'). Cannot display an empty placeholder.`,
      400,
      "missing_preview_asset",
    );
  }

  // 1. Rendered HTML/CSS preview
  if (htmlPreviewRaw) {
    const htmlStr = typeof htmlPreviewRaw.html === "string" ? htmlPreviewRaw.html : "";
    const cssStr = typeof htmlPreviewRaw.css === "string" ? htmlPreviewRaw.css : undefined;
    const sanitized = sanitizePreviewHtmlAndCss(htmlStr, cssStr, title);
    assertRelevanceBetweenTextAndAsset({ title, description }, sanitized.html.slice(0, 300));
    const hash = createHash("sha256")
      .update(sanitized.html)
      .update("\n")
      .update(sanitized.css)
      .digest("hex");
    return {
      id,
      title,
      description,
      asset_kind: "html_preview",
      html_preview: sanitized,
      verified_hash: hash,
    };
  }

  // 2. Direct screenshot base64 or data:image/... URI
  const dataUriCandidate =
    screenshotBase64Raw
      ? screenshotBase64Raw.startsWith("data:")
        ? screenshotBase64Raw
        : `data:image/png;base64,${screenshotBase64Raw}`
      : imageUrlRaw.startsWith("data:")
        ? imageUrlRaw
        : "";

  if (dataUriCandidate) {
    const match = dataUriCandidate.match(
      /^data:(image\/(?:png|jpeg|jpg|webp|gif|svg\+xml));base64,([A-Za-z0-9+/=\s]+)$/i,
    );
    if (!match) {
      throw new PopupContractError(
        `Visual preview '${id}' has an invalid or unsupported inline image data URI.`,
        400,
        "invalid_preview_asset",
      );
    }
    const mime = match[1].toLowerCase() === "image/jpg" ? "image/jpeg" : match[1].toLowerCase();
    const buf = Buffer.from(match[2].replace(/\s+/g, ""), "base64");
    if (buf.length < 80) {
      throw new PopupContractError(
        `Visual preview '${id}' image payload is too small (${buf.length} bytes) and appears to be an empty/fabricated placeholder.`,
        400,
        "fabricated_preview_asset",
      );
    }
    let width = 0;
    let height = 0;
    if (mime === "image/svg+xml") {
      const dims = assertValidSvgContent(buf.toString("utf8"), title);
      width = dims.width;
      height = dims.height;
    } else {
      const info = inspectRasterBytes(buf);
      if (!info) {
        throw new PopupContractError(
          `Visual preview '${id}' data URI failed binary image signature verification.`,
          400,
          "fabricated_preview_asset",
        );
      }
      if (info.width < 32 || info.height < 32) {
        throw new PopupContractError(
          `Visual preview '${id}' image dimensions (${info.width}x${info.height}) are too small to be a genuine preview.`,
          400,
          "fabricated_preview_asset",
        );
      }
      width = info.width;
      height = info.height;
    }

    assertRelevanceBetweenTextAndAsset({ title, description }, id);
    const verifiedHash = createHash("sha256").update(buf).digest("hex");
    return {
      id,
      title,
      description,
      image_url: dataUriCandidate,
      resolved_src: dataUriCandidate,
      asset_kind: screenshotBase64Raw ? "screenshot" : "generated_design",
      verified_hash: verifiedHash,
      width,
      height,
    };
  }

  // 3. Project design asset reference (either explicit asset_ref or relative image_url / /api/workspace/:projectId/file/raw?path=...)
  let workspaceRelPath = assetRefRaw;
  if (!workspaceRelPath && imageUrlRaw) {
    if (imageUrlRaw.startsWith("/api/workspace/")) {
      try {
        const parsedLocal = new URL(imageUrlRaw, "http://localhost");
        const pathParam = parsedLocal.searchParams.get("path");
        if (pathParam) workspaceRelPath = pathParam;
      } catch {
        // handled below
      }
    } else if (!/^https?:\/\//i.test(imageUrlRaw)) {
      workspaceRelPath = imageUrlRaw;
    }
  }

  if (workspaceRelPath) {
    const cleanRel = workspaceRelPath.replace(/^\/+/, "");
    // Note: safeWorkspaceRelative blocks binary extensions for text edits; for assets we validate containment manually.
    if (
      !cleanRel ||
      cleanRel.includes("\0") ||
      cleanRel.includes("..") ||
      path.isAbsolute(workspaceRelPath)
    ) {
      throw new PopupContractError(
        `Preview asset path '${workspaceRelPath}' is unsafe or invalid.`,
        400,
        "invalid_preview_asset_path",
      );
    }
    const baseDir = path.resolve(workspacePath(ctx.userId, ctx.projectId));
    const resolvedFile = path.resolve(baseDir, cleanRel);
    if (
      resolvedFile !== baseDir &&
      !resolvedFile.startsWith(baseDir.endsWith(path.sep) ? baseDir : baseDir + path.sep)
    ) {
      throw new PopupContractError(
        `Preview asset path '${workspaceRelPath}' escapes the project workspace.`,
        400,
        "invalid_preview_asset_path",
      );
    }

    let fileBuf: Buffer;
    try {
      const realBase = await fs.realpath(baseDir);
      const realFile = await fs.realpath(resolvedFile);
      if (!realFile.startsWith(realBase.endsWith(path.sep) ? realBase : realBase + path.sep)) {
        throw new PopupContractError(
          `Preview asset path '${workspaceRelPath}' resolves outside the workspace.`,
          400,
          "invalid_preview_asset_path",
        );
      }
      fileBuf = await fs.readFile(realFile);
    } catch (err) {
      if (err instanceof PopupContractError) throw err;
      throw new PopupContractError(
        `Project preview asset '${cleanRel}' does not exist or cannot be read.`,
        400,
        "missing_preview_asset",
      );
    }

    if (fileBuf.length < 64) {
      throw new PopupContractError(
        `Project preview asset '${cleanRel}' is empty or too small (${fileBuf.length} bytes).`,
        400,
        "empty_preview_placeholder",
      );
    }

    const ext = path.extname(cleanRel).toLowerCase();
    assertRelevanceBetweenTextAndAsset({ title, description }, cleanRel);

    if (ext === ".html" || ext === ".htm") {
      const sanitized = sanitizePreviewHtmlAndCss(fileBuf.toString("utf8"), undefined, title);
      const verifiedHash = createHash("sha256").update(sanitized.html).digest("hex");
      return {
        id,
        title,
        description,
        asset_ref: cleanRel,
        asset_kind: "html_preview",
        html_preview: sanitized,
        verified_hash: verifiedHash,
      };
    }

    let width = 0;
    let height = 0;
    let mime = "image/png";
    if (ext === ".svg") {
      const dims = assertValidSvgContent(fileBuf.toString("utf8"), title);
      width = dims.width;
      height = dims.height;
      mime = "image/svg+xml";
    } else {
      const info = inspectRasterBytes(fileBuf);
      if (!info) {
        throw new PopupContractError(
          `Project asset '${cleanRel}' is not a valid image file (PNG, JPEG, WEBP, GIF, or SVG required).`,
          400,
          "invalid_preview_asset",
        );
      }
      if (info.width < 32 || info.height < 32) {
        throw new PopupContractError(
          `Project asset '${cleanRel}' dimensions (${info.width}x${info.height}) are too small to be a genuine preview.`,
          400,
          "fabricated_preview_asset",
        );
      }
      width = info.width;
      height = info.height;
      mime = `image/${info.format}`;
    }

    const safeEncodedSrc = `/api/workspace/${encodeURIComponent(ctx.projectId)}/file/raw?path=${encodeURIComponent(cleanRel)}`;
    // Validate cleanRel didn't fail standard non-binary path checks for non-asset files
    try {
      if (ext === ".txt") safeWorkspaceRelative(cleanRel);
    } catch {
      throw new PopupContractError(
        `Unsupported preview asset path '${cleanRel}'.`,
        400,
        "invalid_preview_asset_path",
      );
    }
    const verifiedHash = createHash("sha256").update(fileBuf).digest("hex");
    return {
      id,
      title,
      description,
      image_url: safeEncodedSrc,
      asset_ref: cleanRel,
      resolved_src:
        fileBuf.length <= 256 * 1024
          ? `data:${mime};base64,${fileBuf.toString("base64")}`
          : safeEncodedSrc,
      asset_kind: "project_asset",
      verified_hash: verifiedHash,
      width,
      height,
    };
  }

  // 4. Remote HTTP(S) image_url — verify reachability, content-type, magic bytes & non-placeholder
  const parsedUrl = await assertSafeRemoteAssetUrl(imageUrlRaw);
  assertRelevanceBetweenTextAndAsset({ title, description }, parsedUrl.pathname);

  const fetchImpl = assetFetchOverrideForTest ?? fetch;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5_000);
  let res: Response;
  try {
    res = await fetchImpl(parsedUrl.toString(), {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: { Accept: "image/*" },
    });
  } catch (err) {
    clearTimeout(timeout);
    throw new PopupContractError(
      `Failed to verify remote preview image '${imageUrlRaw}': ${err instanceof Error ? err.message : "network error"}.`,
      400,
      "broken_preview_url",
    );
  } finally {
    clearTimeout(timeout);
  }

  if (!res.ok) {
    throw new PopupContractError(
      `Remote preview image '${imageUrlRaw}' returned HTTP ${res.status}. Broken image URLs cannot be displayed.`,
      400,
      "broken_preview_url",
    );
  }

  const contentType = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (!contentType.startsWith("image/")) {
    throw new PopupContractError(
      `Remote preview URL '${imageUrlRaw}' returned non-image Content-Type '${contentType || "unknown"}'.`,
      400,
      "invalid_preview_asset",
    );
  }

  const arrayBuf = await res.arrayBuffer();
  if (arrayBuf.byteLength < 80 || arrayBuf.byteLength > 5 * 1024 * 1024) {
    throw new PopupContractError(
      `Remote preview image '${imageUrlRaw}' size (${arrayBuf.byteLength} bytes) is invalid for a genuine UI preview.`,
      400,
      "fabricated_preview_asset",
    );
  }
  const buf = Buffer.from(arrayBuf);
  let width = 0;
  let height = 0;
  if (contentType === "image/svg+xml") {
    const dims = assertValidSvgContent(buf.toString("utf8"), title);
    width = dims.width;
    height = dims.height;
  } else {
    const info = inspectRasterBytes(buf);
    if (!info) {
      throw new PopupContractError(
        `Remote preview image '${imageUrlRaw}' failed image binary signature verification.`,
        400,
        "invalid_preview_asset",
      );
    }
    if (info.width < 32 || info.height < 32) {
      throw new PopupContractError(
        `Remote preview image '${imageUrlRaw}' dimensions (${info.width}x${info.height}) are too small to be a genuine preview.`,
        400,
        "fabricated_preview_asset",
      );
    }
    width = info.width;
    height = info.height;
  }

  const assetKind: ErenVisualPreviewAssetKind = "verified_url";
  const verifiedHash = createHash("sha256").update(buf).digest("hex");
  return {
    id,
    title,
    description,
    image_url: imageUrlRaw,
    resolved_src: imageUrlRaw,
    asset_kind: assetKind,
    verified_hash: verifiedHash,
    width,
    height,
  };
}

export function validateQuestionPopupInput(raw: Record<string, unknown>): ErenQuestionPopupInput {
  const rawReqId = typeof raw.request_id === "string" ? raw.request_id.trim() : "";
  if (raw.request_id !== undefined && (!rawReqId || !REQUEST_ID_RE.test(rawReqId))) {
    throw new PopupContractError(
      "question_popup 'request_id' must be 1..128 characters matching [a-zA-Z0-9._:-].",
      400,
      "invalid_request_id",
    );
  }
  const request_id = rawReqId || `qreq_${randomUUID()}`;

  const question = typeof raw.question === "string" ? redactSecrets(raw.question.trim()) : "";
  if (!question || question.length > 1000) {
    throw new PopupContractError(
      "question_popup requires a non-empty 'question' (1..1000 chars).",
      400,
      "invalid_question",
    );
  }

  if (raw.explanation !== undefined && typeof raw.explanation !== "string") {
    throw new PopupContractError(
      "question_popup 'explanation' must be a string when provided.",
      400,
      "invalid_explanation",
    );
  }
  const explanation =
    typeof raw.explanation === "string" ? redactSecrets(raw.explanation.trim()) : "";
  if (explanation.length > 2000) {
    throw new PopupContractError(
      "question_popup 'explanation' must be at most 2000 chars.",
      400,
      "invalid_explanation",
    );
  }

  if (raw.allow_other !== undefined && typeof raw.allow_other !== "boolean") {
    throw new PopupContractError(
      "question_popup 'allow_other' must be a boolean.",
      400,
      "invalid_allow_other",
    );
  }
  if (raw.allow_skip !== undefined && typeof raw.allow_skip !== "boolean") {
    throw new PopupContractError(
      "question_popup 'allow_skip' must be a boolean.",
      400,
      "invalid_allow_skip",
    );
  }
  const allow_other = raw.allow_other === true;
  const allow_skip = raw.allow_skip === true;

  let selection_mode: ErenQuestionSelectionMode = "single";
  if (raw.selection_mode !== undefined) {
    if (raw.selection_mode !== "single" && raw.selection_mode !== "multiple") {
      throw new PopupContractError(
        "question_popup 'selection_mode' must be 'single' or 'multiple'.",
        400,
        "invalid_selection_mode",
      );
    }
    selection_mode = raw.selection_mode;
  }

  if (!Array.isArray(raw.options) || raw.options.length === 0 || raw.options.length > 12) {
    throw new PopupContractError(
      "question_popup 'options' must contain between 1 and 12 option objects.",
      400,
      "invalid_options",
    );
  }

  const seenIds = new Set<string>();
  const options: ErenQuestionOption[] = raw.options.map((entry, idx) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new PopupContractError(
        `question_popup options[${idx}] must be an object with { id, label, value }.`,
        400,
        "invalid_option",
      );
    }
    const rec = entry as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    const label = typeof rec.label === "string" ? redactSecrets(rec.label.trim()) : "";
    const value =
      typeof rec.value === "string" ? redactSecrets(rec.value.trim()) : "";

    if (!id || id.length > 120 || id === "__other__") {
      throw new PopupContractError(
        `question_popup options[${idx}].id must be a unique non-empty string (1..120 chars, not '__other__').`,
        400,
        "invalid_option_id",
      );
    }
    if (seenIds.has(id)) {
      throw new PopupContractError(
        `question_popup contains duplicate option.id '${id}'.`,
        400,
        "duplicate_option_id",
      );
    }
    seenIds.add(id);

    if (!label || label.length > 240) {
      throw new PopupContractError(
        `question_popup option '${id}' requires a non-empty 'label' (max 240 chars).`,
        400,
        "invalid_option_label",
      );
    }
    if (!value || value.length > 500) {
      throw new PopupContractError(
        `question_popup option '${id}' requires a non-empty 'value' (max 500 chars).`,
        400,
        "invalid_option_value",
      );
    }
    return { id, label, value };
  });

  let expires_in_ms: number | undefined;
  if (raw.expires_in_ms !== undefined) {
    if (
      typeof raw.expires_in_ms !== "number" ||
      !Number.isFinite(raw.expires_in_ms) ||
      raw.expires_in_ms < 50 ||
      raw.expires_in_ms > 24 * 60 * 60 * 1000
    ) {
      throw new PopupContractError(
        "question_popup 'expires_in_ms' must be a number between 50 and 86400000.",
        400,
        "invalid_expiry",
      );
    }
    expires_in_ms = Math.floor(raw.expires_in_ms);
  }

  return {
    request_id,
    question,
    explanation,
    options,
    allow_other,
    allow_skip,
    selection_mode,
    ...(expires_in_ms !== undefined ? { expires_in_ms } : {}),
  };
}

export async function validateVisualDemoPopupInput(
  raw: Record<string, unknown>,
  ctx: VisualPreviewVerificationContext,
): Promise<ErenVisualDemoPopupInput> {
  const rawReqId = typeof raw.request_id === "string" ? raw.request_id.trim() : "";
  if (raw.request_id !== undefined && (!rawReqId || !REQUEST_ID_RE.test(rawReqId))) {
    throw new PopupContractError(
      "visual_demo_popup 'request_id' must be 1..128 characters matching [a-zA-Z0-9._:-].",
      400,
      "invalid_request_id",
    );
  }
  const request_id = rawReqId || `vreq_${randomUUID()}`;

  const title = typeof raw.title === "string" ? redactSecrets(raw.title.trim()) : "";
  if (!title || title.length > 200) {
    throw new PopupContractError(
      "visual_demo_popup requires a non-empty 'title' (1..200 chars).",
      400,
      "invalid_title",
    );
  }

  const description =
    typeof raw.description === "string" ? redactSecrets(raw.description.trim()) : "";
  if (!description || description.length > 2000) {
    throw new PopupContractError(
      "visual_demo_popup requires a non-empty 'description' (1..2000 chars).",
      400,
      "invalid_description",
    );
  }

  if (!Array.isArray(raw.previews) || raw.previews.length === 0 || raw.previews.length > 8) {
    throw new PopupContractError(
      "visual_demo_popup 'previews' must contain between 1 and 8 verified preview objects.",
      400,
      "invalid_previews",
    );
  }

  const seenIds = new Set<string>();
  const seenAssetHashes = new Set<string>();
  const previews: ErenVisualDemoPreviewItem[] = [];

  for (let idx = 0; idx < raw.previews.length; idx += 1) {
    const entry = raw.previews[idx];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new PopupContractError(
        `visual_demo_popup previews[${idx}] must be an object.`,
        400,
        "invalid_preview_item",
      );
    }
    const verifiedItem = await verifySingleVisualPreviewItem(
      entry as Record<string, unknown>,
      ctx,
    );
    if (seenIds.has(verifiedItem.id)) {
      throw new PopupContractError(
        `visual_demo_popup contains duplicate preview.id '${verifiedItem.id}'.`,
        400,
        "duplicate_preview_id",
      );
    }
    seenIds.add(verifiedItem.id);

    if (verifiedItem.verified_hash) {
      if (seenAssetHashes.has(verifiedItem.verified_hash)) {
        throw new PopupContractError(
          `visual_demo_popup preview '${verifiedItem.id}' reuses the exact same asset as another card. Every preview option must display its own distinct verified asset.`,
          400,
          "duplicate_preview_asset",
        );
      }
      seenAssetHashes.add(verifiedItem.verified_hash);
    }

    previews.push(verifiedItem);
  }

  let expires_in_ms: number | undefined;
  if (raw.expires_in_ms !== undefined) {
    if (
      typeof raw.expires_in_ms !== "number" ||
      !Number.isFinite(raw.expires_in_ms) ||
      raw.expires_in_ms < 50 ||
      raw.expires_in_ms > 24 * 60 * 60 * 1000
    ) {
      throw new PopupContractError(
        "visual_demo_popup 'expires_in_ms' must be a number between 50 and 86400000.",
        400,
        "invalid_expiry",
      );
    }
    expires_in_ms = Math.floor(raw.expires_in_ms);
  }

  return {
    request_id,
    title,
    description,
    previews,
    ...(expires_in_ms !== undefined ? { expires_in_ms } : {}),
  };
}

export function validateQuestionPopupOutput(
  output: ErenQuestionPopupResult,
): ErenQuestionPopupResult {
  if (!output || typeof output !== "object") {
    throw new PopupContractError("Question output must be an object.", 500, "invalid_tool_output");
  }
  if (!output.request_id || !REQUEST_ID_RE.test(output.request_id)) {
    throw new PopupContractError("Question output missing valid request_id.", 500, "invalid_tool_output");
  }
  if (output.status !== "submitted" && output.status !== "skipped" && output.status !== "cancelled") {
    throw new PopupContractError("Question output has invalid status.", 500, "invalid_tool_output");
  }
  if (output.status === "submitted") {
    const hasSelection =
      (typeof output.selected_option_id === "string" && output.selected_option_id.length > 0) ||
      (Array.isArray(output.selected_option_ids) && output.selected_option_ids.length > 0) ||
      (typeof output.other_text === "string" && output.other_text.length > 0);
    if (!hasSelection) {
      throw new PopupContractError(
        "Submitted question output must contain a validated selection.",
        500,
        "invalid_tool_output",
      );
    }
  }
  return output;
}

export function validateVisualDemoPopupOutput(
  output: ErenVisualDemoPopupResult,
): ErenVisualDemoPopupResult {
  if (!output || typeof output !== "object") {
    throw new PopupContractError("Visual demo output must be an object.", 500, "invalid_tool_output");
  }
  if (!output.request_id || !REQUEST_ID_RE.test(output.request_id)) {
    throw new PopupContractError("Visual demo output missing valid request_id.", 500, "invalid_tool_output");
  }
  if (output.status !== "submitted" && output.status !== "cancelled") {
    throw new PopupContractError("Visual demo output has invalid status.", 500, "invalid_tool_output");
  }
  if (output.status === "submitted" && (!output.selected_preview_id || !output.selected_preview_id.trim())) {
    throw new PopupContractError(
      "Submitted visual demo output must contain selected_preview_id.",
      500,
      "invalid_tool_output",
    );
  }
  return output;
}

export function validateAndBuildQuestionResult(
  originalRequest: ErenQuestionPopupInput,
  clientSubmission: {
    status?: string;
    selected_option_id?: string | null;
    selected_option_ids?: string[];
    other_text?: string;
    result?: Record<string, unknown>;
  },
): ErenQuestionPopupResult {
  const rawStatus = (clientSubmission.status || "").trim().toLowerCase();
  const normalizedStatus =
    rawStatus === "completed" ? "submitted" : rawStatus;

  if (normalizedStatus === "cancelled") {
    return validateQuestionPopupOutput({
      request_id: originalRequest.request_id,
      status: "cancelled",
      selected_option_id: null,
      selected_value: null,
    });
  }

  if (normalizedStatus === "skipped") {
    if (!originalRequest.allow_skip) {
      throw new PopupContractError(
        "Skipping is not permitted for this question popup (allow_skip=false).",
        400,
        "skip_not_allowed",
      );
    }
    return validateQuestionPopupOutput({
      request_id: originalRequest.request_id,
      status: "skipped",
      selected_option_id: null,
      selected_value: null,
    });
  }

  if (normalizedStatus !== "submitted") {
    throw new PopupContractError(
      `Invalid question popup submission status '${clientSubmission.status ?? ""}'. Expected 'submitted', 'skipped', or 'cancelled'.`,
      400,
      "invalid_popup_status",
    );
  }

  const optionById = new Map(originalRequest.options.map((opt) => [opt.id, opt]));

  const rawOtherText =
    typeof clientSubmission.other_text === "string"
      ? clientSubmission.other_text
      : typeof clientSubmission.result?.other_text === "string"
        ? clientSubmission.result.other_text
        : "";
  const cleanOtherText = redactSecrets(rawOtherText.trim()).slice(0, 1000);

  const rawSingleId =
    typeof clientSubmission.selected_option_id === "string"
      ? clientSubmission.selected_option_id.trim()
      : typeof clientSubmission.result?.selected_option_id === "string"
        ? clientSubmission.result.selected_option_id.trim()
        : "";

  const rawMultiIdsSource = Array.isArray(clientSubmission.selected_option_ids)
    ? clientSubmission.selected_option_ids
    : Array.isArray(clientSubmission.result?.selected_option_ids)
      ? (clientSubmission.result.selected_option_ids as unknown[])
      : [];

  if (cleanOtherText && !originalRequest.allow_other) {
    throw new PopupContractError(
      "Custom 'other_text' is not permitted for this question popup (allow_other=false).",
      400,
      "other_not_allowed",
    );
  }
  if (rawSingleId === "__other__" && !originalRequest.allow_other) {
    throw new PopupContractError(
      "Custom 'Other' selection is not permitted for this question popup (allow_other=false).",
      400,
      "other_not_allowed",
    );
  }

  if (originalRequest.selection_mode === "single") {
    if (cleanOtherText && (!rawSingleId || rawSingleId === "__other__")) {
      return validateQuestionPopupOutput({
        request_id: originalRequest.request_id,
        status: "submitted",
        selected_option_id: "__other__",
        selected_value: cleanOtherText,
        other_text: cleanOtherText,
      });
    }
    if (rawSingleId === "__other__") {
      throw new PopupContractError(
        "Please enter non-empty 'other_text' when selecting Other.",
        400,
        "other_text_required",
      );
    }
    if (rawMultiIdsSource.length > 1) {
      throw new PopupContractError(
        "Multiple selections are not allowed when selection_mode is 'single'.",
        400,
        "multiple_selection_not_allowed",
      );
    }
    const candidateId =
      rawSingleId ||
      (typeof rawMultiIdsSource[0] === "string" ? rawMultiIdsSource[0].trim() : "");
    if (!candidateId) {
      throw new PopupContractError(
        "Please select an option before submitting.",
        400,
        "selection_required",
      );
    }
    const matched = optionById.get(candidateId);
    if (!matched) {
      throw new PopupContractError(
        `Selected option ID '${candidateId}' is not a valid option for request '${originalRequest.request_id}'.`,
        400,
        "invalid_option_id",
      );
    }
    return validateQuestionPopupOutput({
      request_id: originalRequest.request_id,
      status: "submitted",
      selected_option_id: matched.id,
      selected_value: matched.value,
    });
  }

  // selection_mode === "multiple"
  const rawList =
    rawMultiIdsSource.length > 0
      ? rawMultiIdsSource
      : rawSingleId && rawSingleId !== "__other__"
        ? [rawSingleId]
        : [];
  const validIds: string[] = [];
  const seen = new Set<string>();
  for (const item of rawList) {
    const id = typeof item === "string" ? item.trim() : "";
    if (!id || id === "__other__") continue;
    if (!optionById.has(id)) {
      throw new PopupContractError(
        `Selected option ID '${id}' is not a valid option for request '${originalRequest.request_id}'.`,
        400,
        "invalid_option_id",
      );
    }
    if (!seen.has(id)) {
      seen.add(id);
      validIds.push(id);
    }
  }

  if (validIds.length === 0 && !cleanOtherText) {
    throw new PopupContractError(
      "Please select at least one option (or provide other_text if allowed) before submitting.",
      400,
      "selection_required",
    );
  }

  const values = validIds.map((id) => optionById.get(id)!.value);
  if (cleanOtherText) values.push(cleanOtherText);

  return validateQuestionPopupOutput({
    request_id: originalRequest.request_id,
    status: "submitted",
    selected_option_id: validIds[0] ?? (cleanOtherText ? "__other__" : null),
    selected_option_ids: validIds,
    selected_value: values,
    ...(cleanOtherText ? { other_text: cleanOtherText } : {}),
  });
}

export function validateAndBuildVisualDemoResult(
  originalRequest: ErenVisualDemoPopupInput,
  clientSubmission: {
    status?: string;
    selected_preview_id?: string | null;
    result?: Record<string, unknown>;
  },
): ErenVisualDemoPopupResult {
  const rawStatus = (clientSubmission.status || "").trim().toLowerCase();
  const normalizedStatus = rawStatus === "completed" ? "submitted" : rawStatus;

  if (normalizedStatus === "cancelled") {
    return validateVisualDemoPopupOutput({
      request_id: originalRequest.request_id,
      status: "cancelled",
      selected_preview_id: null,
    });
  }

  if (normalizedStatus !== "submitted") {
    throw new PopupContractError(
      `Invalid visual demo popup submission status '${clientSubmission.status ?? ""}'. Expected 'submitted' or 'cancelled'.`,
      400,
      "invalid_popup_status",
    );
  }

  const rawPreviewId =
    typeof clientSubmission.selected_preview_id === "string"
      ? clientSubmission.selected_preview_id.trim()
      : typeof clientSubmission.result?.selected_preview_id === "string"
        ? clientSubmission.result.selected_preview_id.trim()
        : "";

  if (!rawPreviewId) {
    throw new PopupContractError(
      "Please select a visual preview option before submitting.",
      400,
      "preview_selection_required",
    );
  }

  const matched = originalRequest.previews.find((p) => p.id === rawPreviewId);
  if (!matched) {
    throw new PopupContractError(
      `Selected preview ID '${rawPreviewId}' does not exist on request '${originalRequest.request_id}'.`,
      400,
      "invalid_preview_id",
    );
  }

  return validateVisualDemoPopupOutput({
    request_id: originalRequest.request_id,
    status: "submitted",
    selected_preview_id: matched.id,
  });
}

function normalizeSignatureText(raw: string | undefined): string {
  return (raw ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

export function computePopupSemanticSignature(input: {
  popupType: "question_popup" | "visual_demo_popup";
  title?: string;
  questionPayload?: Pick<ErenQuestionPopupInput, "question" | "options">;
  visualDemoPayload?: Pick<ErenVisualDemoPopupInput, "title" | "previews">;
}): string {
  if (input.popupType === "question_popup") {
    const qText = normalizeSignatureText(input.questionPayload?.question ?? input.title);
    const optionKeys = (input.questionPayload?.options ?? [])
      .map((o) => normalizeSignatureText(o.label || o.value || o.id))
      .filter(Boolean)
      .sort();
    const digest = createHash("sha256")
      .update(JSON.stringify({ type: "question_popup", qText, optionKeys }))
      .digest("hex")
      .slice(0, 16);
    return `question_popup:sig:${digest}`;
  }

  const titleText = normalizeSignatureText(input.visualDemoPayload?.title ?? input.title);
  const previewKeys = (input.visualDemoPayload?.previews ?? [])
    .map((p) => normalizeSignatureText(p.title || p.id))
    .filter(Boolean)
    .sort();
  const digest = createHash("sha256")
    .update(JSON.stringify({ type: "visual_demo_popup", titleText, previewKeys }))
    .digest("hex")
    .slice(0, 16);
  return `visual_demo_popup:sig:${digest}`;
}

