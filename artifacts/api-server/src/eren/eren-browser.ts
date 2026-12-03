import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import {
  createErenPreviewHttpHandler,
  createErenPreviewToken,
} from "./eren-preview";
import type { VisualQaViewportWorkerCapture } from "./eren-visual-qa";

const requireFromHere = createRequire(import.meta.url);

export const EREN_CHROMIUM_LAUNCH_ARGS = [
  "--no-sandbox",
  "--disable-setuid-sandbox",
  "--disable-dev-shm-usage",
  "--disable-gpu",
] as const;

export const EREN_MAX_SCREENSHOT_WIDTH = 1280;
export const EREN_DEFAULT_JPEG_QUALITY = 85;
export const EREN_BROWSER_DEFAULT_TIMEOUT_MS = 25_000;
export const EREN_BROWSER_MAX_TIMEOUT_MS = 30_000;
export const EREN_BROWSER_KILL_GRACE_MS = 1_500;
export const EREN_BROWSER_RESULT_PREFIX = "__EREN_BROWSER_RESULT__:";

export type ErenViewportPresetName = "mobile" | "tablet" | "desktop";

export interface ErenViewportSpec {
  preset: ErenViewportPresetName | "custom";
  width: number;
  height: number;
  deviceScaleFactor: number;
  label: string;
}

export const EREN_VIEWPORT_PRESETS: Record<
  ErenViewportPresetName,
  ErenViewportSpec
> = {
  mobile: {
    preset: "mobile",
    width: 390,
    height: 844,
    deviceScaleFactor: 1,
    label: "mobile-390x844",
  },
  tablet: {
    preset: "tablet",
    width: 768,
    height: 1024,
    deviceScaleFactor: 1,
    label: "tablet-768x1024",
  },
  desktop: {
    preset: "desktop",
    width: 1440,
    height: 900,
    deviceScaleFactor: EREN_MAX_SCREENSHOT_WIDTH / 1440,
    label: "desktop-1440x900",
  },
};

export function resolveViewportSpec(input?: {
  preset?: unknown;
  width?: unknown;
  height?: unknown;
  fallback?: ErenViewportPresetName;
}): ErenViewportSpec {
  const fallback = input?.fallback ?? "mobile";
  const rawPreset =
    typeof input?.preset === "string" ? input.preset.trim().toLowerCase() : "";
  if (rawPreset === "mobile" || rawPreset === "tablet" || rawPreset === "desktop") {
    return { ...EREN_VIEWPORT_PRESETS[rawPreset] };
  }
  const hasWidth =
    typeof input?.width === "number" && Number.isFinite(input.width);
  const hasHeight =
    typeof input?.height === "number" && Number.isFinite(input.height);
  if (hasWidth || hasHeight) {
    const base = EREN_VIEWPORT_PRESETS[fallback];
    const width = Math.max(
      320,
      Math.min(1920, Math.round(hasWidth ? (input!.width as number) : base.width)),
    );
    const height = Math.max(
      320,
      Math.min(1920, Math.round(hasHeight ? (input!.height as number) : base.height)),
    );
    const deviceScaleFactor =
      width > EREN_MAX_SCREENSHOT_WIDTH
        ? EREN_MAX_SCREENSHOT_WIDTH / width
        : 1;
    return {
      preset: "custom",
      width,
      height,
      deviceScaleFactor,
      label: `custom-${width}x${height}`,
    };
  }
  return { ...EREN_VIEWPORT_PRESETS[fallback] };
}

export type ChromiumExecutableSource =
  | "env"
  | "system_chromium"
  | "system_chromium_browser"
  | "system_google_chrome"
  | "playwright_bundled"
  | "none";

export interface ChromiumResolutionResult {
  executablePath: string | null;
  source: ChromiumExecutableSource;
  playwrightAvailable: boolean;
  playwrightModulePath: string | null;
  checkedPaths: string[];
  reason?: string;
}

export function resolvePlaywrightCorePath(): string | null {
  try {
    return requireFromHere.resolve("playwright-core");
  } catch {
    // Walk up from process.cwd() as a fallback for bundled outputs
    let dir = process.cwd();
    for (let i = 0; i < 6; i += 1) {
      const candidate = path.join(dir, "node_modules", "playwright-core", "index.js");
      if (existsSync(candidate)) {
        return candidate;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return null;
  }
}

function defaultResolvePlaywrightBundledPath(
  playwrightModulePath: string | null,
): string | null {
  if (!playwrightModulePath) return null;
  try {
    const pw = requireFromHere(playwrightModulePath) as {
      chromium?: { executablePath?: () => string };
    };
    const bundled = pw?.chromium?.executablePath?.();
    return typeof bundled === "string" && bundled.trim() ? bundled.trim() : null;
  } catch {
    return null;
  }
}

/**
 * Resolves a headless Chromium executable in strict priority order:
 * 1. PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
 * 2. /usr/bin/chromium
 * 3. /usr/bin/chromium-browser
 * 4. /usr/bin/google-chrome
 * 5. Playwright's bundled chromium.executablePath()
 * Returns a structured diagnostic reason when none are usable.
 */
export function resolveChromiumExecutable(options?: {
  env?: NodeJS.ProcessEnv;
  fileExists?: (filePath: string) => boolean;
  playwrightModulePath?: string | null;
  resolvePlaywrightBundled?: () => string | null;
}): ChromiumResolutionResult {
  const env = options?.env ?? process.env;
  const fileExists = options?.fileExists ?? existsSync;
  const playwrightModulePath =
    options && "playwrightModulePath" in options
      ? (options.playwrightModulePath ?? null)
      : resolvePlaywrightCorePath();
  const playwrightAvailable = Boolean(playwrightModulePath);

  const checkedPaths: string[] = [];

  const envPath = env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?.trim();
  if (envPath) {
    checkedPaths.push(envPath);
    if (fileExists(envPath)) {
      return {
        executablePath: envPath,
        source: "env",
        playwrightAvailable,
        playwrightModulePath,
        checkedPaths,
        ...(!playwrightAvailable
          ? {
              reason:
                "Chromium binary found via PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, but playwright-core package is not installed.",
            }
          : {}),
      };
    }
  }

  const systemCandidates: Array<{
    path: string;
    source: ChromiumExecutableSource;
  }> = [
    { path: "/usr/bin/chromium", source: "system_chromium" },
    { path: "/usr/bin/chromium-browser", source: "system_chromium_browser" },
    { path: "/usr/bin/google-chrome", source: "system_google_chrome" },
  ];

  for (const candidate of systemCandidates) {
    if (!checkedPaths.includes(candidate.path)) {
      checkedPaths.push(candidate.path);
    }
    if (fileExists(candidate.path)) {
      return {
        executablePath: candidate.path,
        source: candidate.source,
        playwrightAvailable,
        playwrightModulePath,
        checkedPaths,
        ...(!playwrightAvailable
          ? {
              reason: `Chromium binary found at ${candidate.path}, but playwright-core package is not installed.`,
            }
          : {}),
      };
    }
  }

  const bundledPath = options?.resolvePlaywrightBundled
    ? options.resolvePlaywrightBundled()
    : defaultResolvePlaywrightBundledPath(playwrightModulePath);

  if (bundledPath) {
    if (!checkedPaths.includes(bundledPath)) {
      checkedPaths.push(bundledPath);
    }
    if (fileExists(bundledPath)) {
      return {
        executablePath: bundledPath,
        source: "playwright_bundled",
        playwrightAvailable,
        playwrightModulePath,
        checkedPaths,
        ...(!playwrightAvailable
          ? {
              reason:
                "Playwright bundled Chromium found, but playwright-core package could not be resolved.",
            }
          : {}),
      };
    }
  }

  const headlessShellPath = "/ms-playwright/chrome-headless-shell-linux64/chrome-headless-shell";
  if (!checkedPaths.includes(headlessShellPath)) {
    checkedPaths.push(headlessShellPath);
  }
  if (fileExists(headlessShellPath)) {
    return {
      executablePath: headlessShellPath,
      source: "playwright_bundled",
      playwrightAvailable,
      playwrightModulePath,
      checkedPaths,
      ...(!playwrightAvailable
        ? {
            reason:
              "Playwright headless shell found, but playwright-core package could not be resolved.",
          }
        : {}),
    };
  }

  // Scan versioned /ms-playwright/chromium_headless_shell-* and /ms-playwright/chromium-* installs
  // (respecting explicit test overrides via fileExists/resolvePlaywrightBundled when provided).
  if (!options?.fileExists && existsSync("/ms-playwright")) {
    try {
      const entries = readdirSync("/ms-playwright").sort().reverse();
      for (const entry of entries) {
        const candidates = entry.startsWith("chromium_headless_shell-")
          ? [
              path.join(
                "/ms-playwright",
                entry,
                "chrome-headless-shell-linux64",
                "chrome-headless-shell",
              ),
            ]
          : entry.startsWith("chromium-")
            ? [
                path.join("/ms-playwright", entry, "chrome-linux", "chrome"),
                path.join("/ms-playwright", entry, "chrome-linux64", "chrome"),
              ]
            : [];
        for (const candidate of candidates) {
          if (!checkedPaths.includes(candidate)) {
            checkedPaths.push(candidate);
          }
          if (fileExists(candidate)) {
            return {
              executablePath: candidate,
              source: "playwright_bundled",
              playwrightAvailable,
              playwrightModulePath,
              checkedPaths,
              ...(!playwrightAvailable
                ? {
                    reason:
                      "Playwright versioned Chromium binary found, but playwright-core package could not be resolved.",
                  }
                : {}),
            };
          }
        }
      }
    } catch {
      // Ignore directory enumeration errors and report missing below.
    }
  }

  return {
    executablePath: null,
    source: "none",
    playwrightAvailable,
    playwrightModulePath,
    checkedPaths,
    reason: `NOT VERIFIED: No Chromium executable found (checked: ${checkedPaths.join(", ") || "none"}).${
      playwrightAvailable ? "" : " playwright-core package is also missing."
    }`,
  };
}

export function parseImageDimensions(
  buffer: Buffer,
  mimeType: string,
): { width: number; height: number } | null {
  if (!Buffer.isBuffer(buffer) || buffer.length < 24) return null;
  if (mimeType === "image/png") {
    // PNG signature (8 bytes) + IHDR length (4) + "IHDR" (4) + width (4 BE) + height (4 BE)
    if (
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47
    ) {
      return {
        width: buffer.readUInt32BE(16),
        height: buffer.readUInt32BE(20),
      };
    }
    return null;
  }

  if (mimeType === "image/jpeg") {
    if (buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;
    let offset = 2;
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      while (offset < buffer.length && buffer[offset] === 0xff) {
        offset += 1;
      }
      if (offset >= buffer.length) break;
      const marker = buffer[offset]!;
      offset += 1;
      if (marker === 0xd9 || marker === 0xda) break; // EOI / SOS
      if (offset + 2 > buffer.length) break;
      const segmentLength = buffer.readUInt16BE(offset);
      if (segmentLength < 2 || offset + segmentLength > buffer.length) break;
      // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && offset + 7 <= buffer.length) {
        return {
          height: buffer.readUInt16BE(offset + 3),
          width: buffer.readUInt16BE(offset + 5),
        };
      }
      offset += segmentLength;
    }
  }
  return null;
}

export interface BrowserConcurrencyLimiter {
  readonly maxConcurrent: number;
  getStats(): { maxConcurrent: number; active: number; queued: number };
  run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T>;
}

export function createBrowserConcurrencyLimiter(
  rawMaxConcurrent = 2,
): BrowserConcurrencyLimiter {
  const maxConcurrent = Math.max(1, Math.min(2, Math.floor(rawMaxConcurrent) || 1));
  let active = 0;
  const queue: Array<{
    resolve: () => void;
    reject: (err: unknown) => void;
    cleanup?: () => void;
  }> = [];

  const acquire = (signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) {
      return Promise.reject(
        new DOMException("Browser task aborted while waiting for slot.", "AbortError"),
      );
    }
    if (active < maxConcurrent) {
      active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: {
        resolve: () => void;
        reject: (err: unknown) => void;
        cleanup?: () => void;
      } = {
        resolve: () => {
          waiter.cleanup?.();
          active += 1;
          resolve();
        },
        reject: (err: unknown) => {
          waiter.cleanup?.();
          reject(err);
        },
      };
      if (signal) {
        const onAbort = () => {
          const idx = queue.indexOf(waiter);
          if (idx >= 0) {
            queue.splice(idx, 1);
            waiter.reject(
              new DOMException(
                "Browser task aborted while queued.",
                "AbortError",
              ),
            );
          }
        };
        signal.addEventListener("abort", onAbort, { once: true });
        waiter.cleanup = () => signal.removeEventListener("abort", onAbort);
      }
      queue.push(waiter);
    });
  };

  const release = () => {
    active = Math.max(0, active - 1);
    const next = queue.shift();
    if (next) {
      next.resolve();
    }
  };

  return {
    maxConcurrent,
    getStats() {
      return {
        maxConcurrent,
        active,
        queued: queue.length,
      };
    },
    async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
      await acquire(signal);
      try {
        return await fn();
      } finally {
        release();
      }
    },
  };
}

const configuredConcurrency = Number(process.env.EREN_MAX_CONCURRENT_BROWSERS ?? 2);
export const erenBrowserLimiter = createBrowserConcurrencyLimiter(
  Number.isFinite(configuredConcurrency) ? configuredConcurrency : 2,
);

export function getErenBrowserConcurrencyStats(): {
  maxConcurrent: number;
  active: number;
  queued: number;
} {
  return erenBrowserLimiter.getStats();
}

export async function startEphemeralErenPreviewServer(input: {
  ownerId: string;
  projectId: string;
  rootDir: string;
  entryRelPath: string;
}): Promise<{
  port: number;
  url: string;
  origin: string;
  token: string;
  close: () => Promise<void>;
}> {
  const { token } = createErenPreviewToken({
    ownerId: input.ownerId,
    projectId: input.projectId,
    ttlMs: 120_000,
  });
  const handler = createErenPreviewHttpHandler({
    workspaceRootOverride: input.rootDir,
  });
  const srv = createServer((req, res) => {
    const clientIp = req.socket.remoteAddress || "";
    if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(clientIp)) {
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }
    void handler(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end("Preview internal error");
    });
  });

  const port = await new Promise<number>((resolve, reject) => {
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (addr && typeof addr === "object") resolve(addr.port);
      else reject(new Error("Failed to bind ephemeral preview port"));
    });
  });

  const cleanRel = input.entryRelPath.replace(/^\/+/, "");
  const origin = `http://127.0.0.1:${port}`;
  const url = `${origin}/api/eren/preview/${encodeURIComponent(token)}/${cleanRel}`;
  const close = () =>
    new Promise<void>((resolve) => {
      srv.close(() => resolve());
      // Ensure idle keep-alive sockets from Chromium close promptly
      if (typeof srv.closeAllConnections === "function") {
        srv.closeAllConnections();
      }
    });
  return { port, url, origin, token, close };
}

export interface ErenBrowserScreenshotCapture {
  label: string;
  viewport: ErenViewportPresetName | "custom";
  cssWidth: number;
  cssHeight: number;
  width: number;
  height: number;
  mimeType: "image/jpeg" | "image/png";
  byteLength: number;
  dataBase64: string;
  horizontalOverflow: boolean;
  scrollWidth: number;
  innerWidth: number;
}

export interface ErenBrowserCheckWorkerResult {
  ok: boolean;
  available: boolean;
  pageTitle?: string;
  viewport?: ErenViewportSpec;
  consoleErrors: string[];
  pageErrors: string[];
  failedRequests: string[];
  outline: string[];
  horizontalOverflow: boolean;
  scrollWidth?: number;
  innerWidth?: number;
  domSummary?: {
    buttons: number;
    links: number;
    inputs: number;
    images: number;
    brokenImages: number;
  };
  error?: string;
}

export interface ErenBrowserScreenshotWorkerResult {
  ok: boolean;
  available: boolean;
  pageTitle?: string;
  screenshots: ErenBrowserScreenshotCapture[];
  consoleErrors: string[];
  pageErrors: string[];
  failedRequests: string[];
  overflow390px: boolean;
  horizontalOverflow: boolean;
  error?: string;
}

export interface ErenBrowserNetworkEvent {
  method: string;
  url: string;
  status: number | null;
  ok: boolean;
  resourceType: string;
  failureText?: string;
  responseSnippet?: string;
}

export interface ErenBrowserFunctionalQaStepInput {
  action: string;
  selector?: string;
  role?: string;
  name?: string;
  label?: string;
  testId?: string;
  placeholder?: string;
  semantic?: string;
  target?: {
    selector?: string;
    role?: string;
    name?: string;
    label?: string;
    testId?: string;
    placeholder?: string;
    text?: string;
    semantic?: string;
  };
  text?: string;
  value?: string;
  url?: string;
  key?: string;
  ms?: number;
  clear?: boolean;
  wait_state?: "visible" | "hidden" | "attached" | "detached" | "networkidle" | "load" | "url" | "loading_done";
  loading_selector?: string;
  direction?: "up" | "down" | "top" | "bottom";
  amount?: number;
  preset?: string;
  width?: number;
  height?: number;
  expected?: boolean | string;
}

export interface ErenBrowserFunctionalQaScenarioInput {
  id: string;
  suite: string;
  title: string;
  route?: string;
  viewport?: ErenViewportSpec;
  allowHttpStatuses?: number[];
  requiredSelectors?: string[];
  minInteractiveCount?: number;
  steps: ErenBrowserFunctionalQaStepInput[];
  captureScreenshotOnFailure?: boolean;
}

export interface ErenBrowserFunctionalQaScenarioResult {
  id: string;
  suite: string;
  title: string;
  ok: boolean;
  httpStatus?: number | null;
  viewport: string;
  routeUrl: string;
  finalUrl: string;
  durationMs: number;
  stepResults: Array<{
    step: number;
    action: string;
    target?: string;
    ok: boolean;
    durationMs: number;
    urlBefore?: string;
    urlAfter?: string;
    domChanged?: boolean;
    error?: string;
    detail?: string;
  }>;
  consoleErrors: string[];
  pageErrors: string[];
  failedRequests: string[];
  networkEvents: ErenBrowserNetworkEvent[];
  domSummary: {
    title: string;
    bodyTextLength: number;
    bodyTextSnapshot: string;
    interactiveCount: number;
    formCount: number;
    brokenImages?: number;
    missingControls?: string[];
    horizontalOverflow: boolean;
    scrollWidth: number;
    innerWidth: number;
    mathCheck?: {
      hasRenderedMath: boolean;
      hasUnrenderedMath: boolean;
      unrenderedTokens: string[];
    };
  };
  screenshot?: ErenBrowserScreenshotCapture;
  error?: string;
}

export interface ErenBrowserInteractWorkerResult {
  ok: boolean;
  available: boolean;
  stepResults: Array<Record<string, unknown>>;
  consoleErrors: string[];
  pageErrors: string[];
  failedRequests: string[];
  networkEvents?: ErenBrowserNetworkEvent[];
  screenshots: ErenBrowserScreenshotCapture[];
  bodyTextSnapshot?: string;
  finalUrl?: string;
  domChanged?: boolean;
  horizontalOverflow?: boolean;
  error?: string;
}

export interface ErenBrowserVisualQaWorkerResult {
  ok: boolean;
  available: boolean;
  pageTitle?: string;
  captures: VisualQaViewportWorkerCapture[];
  error?: string;
}

export interface ErenBrowserFunctionalQaWorkerResult {
  ok: boolean;
  available: boolean;
  scenarioResults: ErenBrowserFunctionalQaScenarioResult[];
  consoleErrors: string[];
  pageErrors: string[];
  failedRequests: string[];
  networkEvents: ErenBrowserNetworkEvent[];
  error?: string;
}

export type ErenBrowserWorkerTask =
  | {
      mode: "check";
      url: string;
      timeoutMs: number;
      viewport: ErenViewportSpec;
    }
  | {
      mode: "screenshot";
      url: string;
      timeoutMs: number;
      viewports: ErenViewportSpec[];
      format: "jpeg" | "png";
      quality: number;
    }
  | {
      mode: "interact";
      url: string;
      timeoutMs: number;
      initialViewport: ErenViewportSpec;
      steps: Array<Record<string, unknown>>;
      format: "jpeg" | "png";
      quality: number;
    }
  | {
      mode: "visual_qa";
      url: string;
      timeoutMs: number;
      viewports: ErenViewportSpec[];
      format: "jpeg" | "png";
      quality: number;
    }
  | {
      mode: "functional_qa";
      baseUrl: string;
      timeoutMs: number;
      scenarios: ErenBrowserFunctionalQaScenarioInput[];
      format: "jpeg" | "png";
      quality: number;
    };

/**
 * Self-contained async Node.js worker executed in an isolated child process.
 * Using a detached child process guarantees clean process-tree cleanup (SIGTERM -> SIGKILL)
 * on timeout or session cancellation without ever blocking the main API event loop.
 */
const EREN_BROWSER_WORKER_SCRIPT = `
const RESULT_PREFIX = ${JSON.stringify(EREN_BROWSER_RESULT_PREFIX)};
const MAX_WIDTH = ${EREN_MAX_SCREENSHOT_WIDTH};

function parseDims(buf, mimeType) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) return null;
  if (mimeType === "image/png") {
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    return null;
  }
  if (mimeType === "image/jpeg") {
    if (buf[0] !== 0xff || buf[1] !== 0xd8) return null;
    let offset = 2;
    while (offset + 9 < buf.length) {
      if (buf[offset] !== 0xff) { offset += 1; continue; }
      while (offset < buf.length && buf[offset] === 0xff) offset += 1;
      if (offset >= buf.length) break;
      const marker = buf[offset++];
      if (marker === 0xd9 || marker === 0xda) break;
      if (offset + 2 > buf.length) break;
      const len = buf.readUInt16BE(offset);
      if (len < 2 || offset + len > buf.length) break;
      const isSof = (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf);
      if (isSof && offset + 7 <= buf.length) {
        return { height: buf.readUInt16BE(offset + 3), width: buf.readUInt16BE(offset + 5) };
      }
      offset += len;
    }
  }
  return null;
}

function isAllowedPreviewUrl(u) {
  return (
    u.startsWith("http://127.0.0.1") ||
    u.startsWith("http://localhost") ||
    u.startsWith("data:") ||
    u.startsWith("blob:") ||
    u === "about:blank"
  );
}

async function readStdinJson() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function sanitizeObservedUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ""));
    if (parsed.searchParams && parsed.searchParams.has("token")) {
      parsed.searchParams.set("token", "[REDACTED]");
    }
    return parsed.toString().slice(0, 260);
  } catch {
    return String(rawUrl || "").slice(0, 260);
  }
}

function redactWorkerText(input) {
  return String(input || "")
    .replace(/(bearer\\s+)[A-Za-z0-9._-]+/gi, "$1[REDACTED]")
    .replace(/("(?:password|token|secret|apiKey|authorization|cookie)"\\s*:\\s*")([^"]+)(")/gi, "$1[REDACTED]$3")
    .slice(0, 320);
}

function attachPageMonitors(page, consoleErrors, pageErrors, failedRequests, networkEvents) {
  page.on("console", (msg) => {
    if (msg.type() === "error" && consoleErrors.length < 50) {
      consoleErrors.push(redactWorkerText(msg.text() || ""));
    }
  });
  page.on("pageerror", (err) => {
    if (pageErrors.length < 50) {
      const text = err && err.message ? err.message : String(err);
      pageErrors.push(redactWorkerText(text));
    }
  });
  page.on("requestfailed", (req) => {
    const failure = req.failure();
    const errText = failure && failure.errorText ? failure.errorText : "failed";
    const safeUrl = sanitizeObservedUrl(req.url());
    if (failedRequests.length < 50) {
      failedRequests.push(safeUrl + " (" + errText + ")");
    }
    if (Array.isArray(networkEvents) && networkEvents.length < 150) {
      networkEvents.push({
        method: req.method(),
        url: safeUrl,
        status: null,
        ok: false,
        resourceType: req.resourceType(),
        failureText: redactWorkerText(errText),
      });
    }
  });
  page.on("response", async (res) => {
    const resUrl = res.url();
    const safeUrl = sanitizeObservedUrl(resUrl);
    const status = res.status();
    const rType = res.request().resourceType();
    if (status >= 400 && isAllowedPreviewUrl(resUrl) && failedRequests.length < 50) {
      failedRequests.push(safeUrl + " (HTTP " + status + ")");
    }
    if (Array.isArray(networkEvents) && isAllowedPreviewUrl(resUrl) && networkEvents.length < 150) {
      const isInteresting = status >= 400 || rType === "xhr" || rType === "fetch" || rType === "document";
      if (isInteresting) {
        let snippet;
        if (status >= 400) {
          try {
            const ct = String(res.headers()["content-type"] || "");
            if (/json|text/i.test(ct)) {
              const txt = await res.text();
              snippet = redactWorkerText(txt).slice(0, 200);
            }
          } catch {
            // ignore response body read errors
          }
        }
        networkEvents.push({
          method: res.request().method(),
          url: safeUrl,
          status,
          ok: status >= 200 && status < 400,
          resourceType: rType,
          ...(snippet ? { responseSnippet: snippet } : {}),
        });
      }
    }
  });
}

async function createGuardedContext(browser, viewportSpec) {
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    javaScriptEnabled: true,
    viewport: { width: viewportSpec.width, height: viewportSpec.height },
    deviceScaleFactor: viewportSpec.deviceScaleFactor || 1,
  });
  await context.route("**/*", (route) => {
    const reqUrl = route.request().url();
    if (!isAllowedPreviewUrl(reqUrl)) {
      return route.abort("blockedbyclient");
    }
    return route.continue();
  });
  return context;
}

async function readLayoutMetrics(page) {
  return page.evaluate(() => {
    const docEl = document.documentElement;
    const body = document.body;
    const scrollWidth = Math.max(
      docEl ? docEl.scrollWidth : 0,
      body ? body.scrollWidth : 0
    );
    const innerWidth = window.innerWidth || 0;
    return {
      scrollWidth,
      innerWidth,
      horizontalOverflow: scrollWidth > innerWidth,
    };
  });
}

async function settleNetwork(page, maxWaitMs) {
  try {
    await page.waitForLoadState("networkidle", { timeout: Math.min(2500, maxWaitMs) });
  } catch {
    // Ignore if page keeps a long-lived connection open
  }
}

async function capturePageImage(page, viewportSpec, format, quality, labelOverride) {
  const shotOpts = format === "png"
    ? { type: "png", fullPage: false }
    : { type: "jpeg", quality: quality || 85, fullPage: false };
  const buf = await page.screenshot(shotOpts);
  const mimeType = format === "png" ? "image/png" : "image/jpeg";
  const parsedDims = parseDims(buf, mimeType);
  const fallbackWidth = Math.round(viewportSpec.width * (viewportSpec.deviceScaleFactor || 1));
  const fallbackHeight = Math.round(viewportSpec.height * (viewportSpec.deviceScaleFactor || 1));
  const layout = await readLayoutMetrics(page);
  return {
    label: labelOverride || viewportSpec.label,
    viewport: viewportSpec.preset,
    cssWidth: viewportSpec.width,
    cssHeight: viewportSpec.height,
    width: parsedDims ? parsedDims.width : fallbackWidth,
    height: parsedDims ? parsedDims.height : fallbackHeight,
    mimeType,
    byteLength: buf.byteLength,
    dataBase64: buf.toString("base64"),
    horizontalOverflow: Boolean(layout.horizontalOverflow),
    scrollWidth: layout.scrollWidth,
    innerWidth: layout.innerWidth,
  };
}

async function main() {
  const payload = await readStdinJson();
  const pw = require(payload.playwrightModulePath || "playwright-core");
  const { chromium } = pw;
  const task = payload.task;
  let browser;

  try {
    browser = await chromium.launch({
      executablePath: payload.executablePath,
      headless: true,
      args: payload.launchArgs,
    });

    if (task.mode === "check") {
      const consoleErrors = [];
      const pageErrors = [];
      const failedRequests = [];
      const context = await createGuardedContext(browser, task.viewport);
      const page = await context.newPage();
      attachPageMonitors(page, consoleErrors, pageErrors, failedRequests);

      await page.goto(task.url, { waitUntil: "load", timeout: task.timeoutMs });
      await settleNetwork(page, task.timeoutMs);

      const pageTitle = await page.title();
      const layout = await readLayoutMetrics(page);
      const outline = await page.evaluate(() => {
        return Array.from(
          document.querySelectorAll("h1, h2, h3, h4, h5, h6, header, nav, main, section, footer, form")
        )
          .map((el) => {
            const tag = el.tagName.toLowerCase();
            const text = (el.innerText || el.getAttribute("aria-label") || "")
              .trim()
              .replace(/\\s+/g, " ")
              .slice(0, 80);
            return tag + (text ? ": " + text : "");
          })
          .filter(Boolean)
          .slice(0, 40);
      });
      const domSummary = await page.evaluate(() => {
        const imgs = Array.from(document.querySelectorAll("img"));
        const brokenImages = imgs.filter((img) => !img.complete || img.naturalWidth === 0).length;
        return {
          buttons: document.querySelectorAll("button, [role='button']").length,
          links: document.querySelectorAll("a[href]").length,
          inputs: document.querySelectorAll("input, textarea, select").length,
          images: imgs.length,
          brokenImages,
        };
      });

      await context.close();
      process.stdout.write(RESULT_PREFIX + JSON.stringify({
        ok: true,
        available: true,
        pageTitle,
        viewport: task.viewport,
        consoleErrors,
        pageErrors,
        failedRequests,
        outline,
        horizontalOverflow: Boolean(layout.horizontalOverflow),
        scrollWidth: layout.scrollWidth,
        innerWidth: layout.innerWidth,
        domSummary,
      }) + "\\n");
      return;
    }

    if (task.mode === "screenshot") {
      const consoleErrors = [];
      const pageErrors = [];
      const failedRequests = [];
      const screenshots = [];
      let pageTitle = "";
      let overflow390px = false;
      let anyOverflow = false;
      let checkedMobileOverflow = false;

      for (const vp of task.viewports) {
        const context = await createGuardedContext(browser, vp);
        const page = await context.newPage();
        attachPageMonitors(page, consoleErrors, pageErrors, failedRequests);

        await page.goto(task.url, { waitUntil: "load", timeout: task.timeoutMs });
        await settleNetwork(page, Math.min(2000, task.timeoutMs));
        await page.waitForTimeout(150);

        if (!pageTitle) {
          pageTitle = await page.title();
        }
        const shot = await capturePageImage(page, vp, task.format, task.quality);
        screenshots.push(shot);
        if (shot.horizontalOverflow) anyOverflow = true;
        if (vp.width === 390) {
          overflow390px = shot.horizontalOverflow;
          checkedMobileOverflow = true;
        }
        await context.close();
      }

      if (!checkedMobileOverflow) {
        const mobileCtx = await createGuardedContext(browser, {
          preset: "mobile",
          width: 390,
          height: 844,
          deviceScaleFactor: 1,
          label: "mobile-390x844",
        });
        const mobilePage = await mobileCtx.newPage();
        await mobilePage.goto(task.url, { waitUntil: "load", timeout: task.timeoutMs });
        const mLayout = await readLayoutMetrics(mobilePage);
        overflow390px = Boolean(mLayout.horizontalOverflow);
        await mobileCtx.close();
      }

      process.stdout.write(RESULT_PREFIX + JSON.stringify({
        ok: true,
        available: true,
        pageTitle,
        screenshots,
        consoleErrors,
        pageErrors,
        failedRequests,
        overflow390px,
        horizontalOverflow: anyOverflow || overflow390px,
      }) + "\\n");
      return;
    }

    function describeStepTarget(st) {
      const t = (st && st.target && typeof st.target === "object") ? st.target : st;
      if (!t) return undefined;
      if (t.selector) return String(t.selector);
      if (t.testId) return "testId=" + String(t.testId);
      if (t.label) return "label=" + String(t.label);
      if (t.role) return "role=" + String(t.role) + (t.name ? "[" + String(t.name) + "]" : "");
      if (t.placeholder) return "placeholder=" + String(t.placeholder);
      if (t.semantic) return "semantic=" + String(t.semantic);
      if (t.text && (st.action === "click" || st.action === "submit" || st.action === "assert_visible")) return "text=" + String(t.text);
      if (st.url) return String(st.url);
      return undefined;
    }

    async function resolveLocator(page, st) {
      const t = (st && st.target && typeof st.target === "object") ? st.target : st;
      if (!t) throw new Error("Missing target specification.");
      if (t.selector && typeof t.selector === "string") {
        return page.locator(t.selector).first();
      }
      if (t.testId && typeof t.testId === "string") {
        return page.getByTestId(t.testId).first();
      }
      if (t.role && typeof t.role === "string") {
        const opts = t.name ? { name: String(t.name) } : undefined;
        return page.getByRole(t.role, opts).first();
      }
      if (t.label && typeof t.label === "string") {
        return page.getByLabel(t.label).first();
      }
      if (t.placeholder && typeof t.placeholder === "string") {
        return page.getByPlaceholder(t.placeholder).first();
      }
      if (t.semantic && typeof t.semantic === "string") {
        const q = String(t.semantic).trim();
        const roleBtn = page.getByRole("button", { name: q }).first();
        if (await roleBtn.count().catch(() => 0)) return roleBtn;
        const roleLink = page.getByRole("link", { name: q }).first();
        if (await roleLink.count().catch(() => 0)) return roleLink;
        const byLbl = page.getByLabel(q).first();
        if (await byLbl.count().catch(() => 0)) return byLbl;
        const byPh = page.getByPlaceholder(q).first();
        if (await byPh.count().catch(() => 0)) return byPh;
        return page.getByText(q).first();
      }
      if (t.text && typeof t.text === "string" && st.action !== "type" && st.action !== "fill" && st.action !== "assert_text") {
        return page.getByText(t.text).first();
      }
      throw new Error("Target locator is missing selector/testId/role/label/placeholder/semantic.");
    }

    async function captureDomFingerprint(page) {
      return page.evaluate(() => {
        const htmlLen = document.body ? document.body.innerHTML.length : 0;
        const text = document.body ? (document.body.innerText || "").slice(0, 600) : "";
        return {
          url: window.location.href,
          title: document.title || "",
          htmlLen,
          textHash: htmlLen + ":" + text.length + ":" + text.slice(0, 120),
          interactiveCount: document.querySelectorAll("button, a[href], input, select, textarea").length,
          formCount: document.querySelectorAll("form").length,
        };
      }).catch(() => ({ url: "", title: "", htmlLen: 0, textHash: "", interactiveCount: 0, formCount: 0 }));
    }

    function resolveStepUrl(baseUrl, rawUrl) {
      const u = String(rawUrl || "").trim();
      if (!u) return baseUrl;
      if (u.startsWith("http://") || u.startsWith("https://")) {
        if (!isAllowedPreviewUrl(u)) {
          throw new Error("Disallowed non-loopback navigation URL: " + u);
        }
        return u;
      }
      const parsed = new URL(u, baseUrl);
      if (!isAllowedPreviewUrl(parsed.toString())) {
        throw new Error("Disallowed navigation target: " + parsed.toString());
      }
      return parsed.toString();
    }

    async function executeInteractionStep(page, st, idx, state, format, quality, baseUrl, maxTimeoutMs) {
      const stepStarted = Date.now();
      const act = String(st.action || "").trim();
      const stepTimeout = Math.min(8000, Math.max(500, Number(st.ms) || 5000));
      const beforeFp = await captureDomFingerprint(page);
      let detail;

      if (act === "navigate" || act === "goto") {
        const targetUrl = resolveStepUrl(baseUrl || page.url(), st.url || st.text || "/");
        await page.goto(targetUrl, { waitUntil: "load", timeout: Math.min(maxTimeoutMs, 12000) });
        await settleNetwork(page, 1800);
        detail = "Navigated to " + page.url();
      } else if (act === "click") {
        const loc = await resolveLocator(page, st);
        await loc.waitFor({ state: "visible", timeout: stepTimeout });
        await loc.click({ timeout: stepTimeout });
        await page.waitForTimeout(80);
      } else if (act === "type" || act === "fill") {
        const loc = await resolveLocator(page, st);
        await loc.waitFor({ state: "visible", timeout: stepTimeout });
        const val = String(st.value !== undefined ? st.value : (st.text ?? ""));
        if (st.clear !== false) {
          await loc.fill("", { timeout: stepTimeout });
        }
        await loc.fill(val, { timeout: stepTimeout });
      } else if (act === "select") {
        const loc = await resolveLocator(page, st);
        await loc.waitFor({ state: "visible", timeout: stepTimeout });
        const opt = st.value !== undefined ? String(st.value) : String(st.text ?? "");
        await loc.selectOption(opt, { timeout: stepTimeout });
      } else if (act === "submit") {
        const t = (st && st.target && typeof st.target === "object") ? st.target : st;
        if (t.selector || t.testId || t.role || t.label || t.semantic || t.text) {
          const loc = await resolveLocator(page, st);
          const tagName = await loc.evaluate((el) => el.tagName.toLowerCase()).catch(() => "");
          if (tagName === "form") {
            await loc.evaluate((form) => {
              if (typeof form.requestSubmit === "function") form.requestSubmit();
              else form.submit();
            });
          } else {
            await loc.click({ timeout: stepTimeout });
          }
        } else {
          const submitBtn = page.locator("button[type='submit'], input[type='submit']").first();
          if (await submitBtn.count().catch(() => 0)) {
            await submitBtn.click({ timeout: stepTimeout });
          } else {
            await page.locator("form").first().evaluate((form) => {
              if (typeof form.requestSubmit === "function") form.requestSubmit();
              else form.submit();
            });
          }
        }
        await page.waitForTimeout(120);
      } else if (act === "press") {
        const t = (st && st.target && typeof st.target === "object") ? st.target : st;
        if (t.selector || t.testId || t.role || t.label || t.semantic) {
          const loc = await resolveLocator(page, st);
          await loc.press(String(st.key || "Enter"), { timeout: stepTimeout });
        } else {
          await page.keyboard.press(String(st.key || "Enter"));
        }
      } else if (act === "scroll") {
        const dir = String(st.direction || "down").toLowerCase();
        const amt = Number.isFinite(Number(st.amount)) ? Number(st.amount) : 500;
        const t = (st && st.target && typeof st.target === "object") ? st.target : st;
        if (t.selector || t.testId || t.role || t.label || t.semantic) {
          const loc = await resolveLocator(page, st);
          await loc.scrollIntoViewIfNeeded({ timeout: stepTimeout });
        } else if (dir === "top") {
          await page.evaluate(() => window.scrollTo(0, 0));
        } else if (dir === "bottom") {
          await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
        } else {
          await page.evaluate((delta) => window.scrollBy(0, delta), dir === "up" ? -amt : amt);
        }
      } else if (act === "wait_for") {
        const waitState = String(st.wait_state || "").toLowerCase();
        const ms = Math.min(8000, Math.max(50, Number(st.ms) || 4000));
        if (waitState === "networkidle") {
          await settleNetwork(page, ms);
        } else if (waitState === "url" && (st.url || st.text)) {
          const fragment = String(st.url || st.text);
          await page.waitForURL((u) => u.toString().includes(fragment), { timeout: ms });
        } else if (waitState === "loading_done") {
          const loadSel = st.loading_selector || st.selector || "[aria-busy='true'], .loading, [data-loading='true']";
          const loadLoc = page.locator(String(loadSel)).first();
          await loadLoc.waitFor({ state: "hidden", timeout: ms }).catch(() => undefined);
          await settleNetwork(page, 1200);
        } else {
          const t = (st && st.target && typeof st.target === "object") ? st.target : st;
          if (t.selector || t.testId || t.role || t.label || t.placeholder || t.semantic) {
            const loc = await resolveLocator(page, st);
            const targetState = (waitState === "hidden" || waitState === "detached" || waitState === "attached") ? waitState : "visible";
            await loc.waitFor({ state: targetState, timeout: ms });
          } else if (st.text) {
            await page.getByText(String(st.text)).first().waitFor({ state: "visible", timeout: ms });
          } else {
            await page.waitForTimeout(Math.min(5000, Number(st.ms) || 300));
          }
        }
      } else if (act === "assert_text") {
        const expected = String(st.text !== undefined ? st.text : (st.value ?? ""));
        const t = (st && st.target && typeof st.target === "object") ? st.target : st;
        const deadline = Date.now() + Math.min(3500, stepTimeout);
        let txt = "";
        while (true) {
          if (t.selector || t.testId || t.role || t.label || t.semantic) {
            const loc = await resolveLocator(page, st);
            txt = await loc.innerText({ timeout: stepTimeout }).catch(() => "");
          } else {
            txt = await page.innerText("body", { timeout: stepTimeout }).catch(() => "");
          }
          if (txt.includes(expected) || Date.now() >= deadline) {
            break;
          }
          await page.waitForTimeout(60);
        }
        if (!txt.includes(expected)) {
          throw new Error("Expected text " + JSON.stringify(expected) + " not found (observed: " + JSON.stringify(txt.slice(0, 140)) + ")");
        }
      } else if (act === "assert_url") {
        const expectedUrlPart = String(st.url || st.text || "");
        const currentUrl = page.url();
        if (!currentUrl.includes(expectedUrlPart)) {
          throw new Error("Expected URL to include " + JSON.stringify(expectedUrlPart) + ", got " + JSON.stringify(currentUrl));
        }
      } else if (act === "assert_visible") {
        const loc = await resolveLocator(page, st);
        const expectedVis = st.expected !== false;
        if (expectedVis) {
          await loc.waitFor({ state: "visible", timeout: stepTimeout });
        } else {
          await loc.waitFor({ state: "hidden", timeout: stepTimeout });
        }
      } else if (act === "assert_dom_changed") {
        if (!state.hadDomChange && !state.lastStepDomChanged) {
          throw new Error("Expected DOM or route change after interaction, but state remained unchanged.");
        }
      } else if (act === "set_viewport") {
        const presets = {
          mobile: { preset: "mobile", width: 390, height: 844, deviceScaleFactor: 1, label: "mobile-390x844" },
          tablet: { preset: "tablet", width: 768, height: 1024, deviceScaleFactor: 1, label: "tablet-768x1024" },
          desktop: { preset: "desktop", width: 1440, height: 900, deviceScaleFactor: MAX_WIDTH / 1440, label: "desktop-1440x900" },
        };
        const presetName = typeof st.preset === "string" ? st.preset.trim().toLowerCase() : "";
        if (presets[presetName]) {
          state.activeVp = presets[presetName];
        } else {
          const w = Math.max(320, Math.min(1920, Math.round(Number(st.width) || 390)));
          const h = Math.max(320, Math.min(1920, Math.round(Number(st.height) || 844)));
          state.activeVp = {
            preset: "custom",
            width: w,
            height: h,
            deviceScaleFactor: w > MAX_WIDTH ? MAX_WIDTH / w : 1,
            label: "custom-" + w + "x" + h,
          };
        }
        await page.setViewportSize({ width: state.activeVp.width, height: state.activeVp.height });
      } else if (act === "screenshot") {
        if (state.screenshots.length < 3) {
          const shot = await capturePageImage(
            page,
            state.activeVp,
            format,
            quality,
            "step-" + idx + "-" + state.activeVp.label
          );
          state.screenshots.push(shot);
        }
      } else {
        throw new Error("Unsupported browser action: " + act);
      }

      const afterFp = await captureDomFingerprint(page);
      const changed = beforeFp.textHash !== afterFp.textHash || beforeFp.url !== afterFp.url || beforeFp.htmlLen !== afterFp.htmlLen;
      if (act !== "assert_dom_changed") {
        state.lastStepDomChanged = changed;
        if (changed) state.hadDomChange = true;
      }

      return {
        step: idx,
        action: act,
        ...(describeStepTarget(st) ? { target: describeStepTarget(st) } : {}),
        ok: true,
        durationMs: Date.now() - stepStarted,
        urlBefore: beforeFp.url,
        urlAfter: afterFp.url,
        domChanged: changed,
        ...(detail ? { detail } : {}),
      };
    }

    if (task.mode === "interact") {
      const consoleErrors = [];
      const pageErrors = [];
      const failedRequests = [];
      const networkEvents = [];
      const stepResults = [];
      const initialVp = task.initialViewport || { preset: "desktop", width: 1440, height: 900, deviceScaleFactor: MAX_WIDTH / 1440, label: "desktop-1440x900" };
      const state = {
        activeVp: initialVp,
        screenshots: [],
        hadDomChange: false,
        lastStepDomChanged: false,
      };

      const context = await createGuardedContext(browser, state.activeVp);
      try {
        const page = await context.newPage();
        attachPageMonitors(page, consoleErrors, pageErrors, failedRequests, networkEvents);

        await page.goto(task.url, { waitUntil: "load", timeout: task.timeoutMs });
        await settleNetwork(page, Math.min(2000, task.timeoutMs));

        for (let idx = 0; idx < task.steps.length; idx += 1) {
          const st = task.steps[idx];
          const stepRes = await executeInteractionStep(
            page,
            st,
            idx,
            state,
            task.format,
            task.quality,
            task.url,
            task.timeoutMs
          );
          stepResults.push(stepRes);
        }

        const bodyText = await page.innerText("body").catch(() => "");
        const layout = await readLayoutMetrics(page);

        process.stdout.write(RESULT_PREFIX + JSON.stringify({
          ok: true,
          available: true,
          stepResults,
          consoleErrors,
          pageErrors,
          failedRequests,
          networkEvents,
          screenshots: state.screenshots,
          bodyTextSnapshot: String(bodyText || "").slice(0, 1500),
          finalUrl: page.url(),
          domChanged: state.hadDomChange,
          horizontalOverflow: Boolean(layout.horizontalOverflow),
        }) + "\\n");
        return;
      } finally {
        await context.close().catch(() => undefined);
      }
    }

    if (task.mode === "functional_qa") {
      const scenarioResults = [];
      const allConsoleErrors = [];
      const allPageErrors = [];
      const allFailedRequests = [];
      const allNetworkEvents = [];
      const defaultDesktop = { preset: "desktop", width: 1440, height: 900, deviceScaleFactor: MAX_WIDTH / 1440, label: "desktop-1440x900" };

      for (const sc of (Array.isArray(task.scenarios) ? task.scenarios : [])) {
        const scStarted = Date.now();
        const scConsole = [];
        const scPageErr = [];
        const scFailedReq = [];
        const scNetwork = [];
        const stepResults = [];
        const vpSpec = sc.viewport || defaultDesktop;
        const routeUrl = resolveStepUrl(task.baseUrl, sc.route || task.baseUrl);
        const state = {
          activeVp: vpSpec,
          screenshots: [],
          hadDomChange: false,
          lastStepDomChanged: false,
        };

        const context = await createGuardedContext(browser, vpSpec);
        let scOk = true;
        let scError;
        let initialHttpStatus = null;
        let finalUrl = routeUrl;
        let domSummary = {
          title: "",
          bodyTextLength: 0,
          bodyTextSnapshot: "",
          interactiveCount: 0,
          formCount: 0,
          horizontalOverflow: false,
          scrollWidth: 0,
          innerWidth: vpSpec.width,
          mathCheck: {
            hasRenderedMath: false,
            hasUnrenderedMath: false,
            unrenderedTokens: [],
          },
        };
        let failureScreenshot;

        try {
          const page = await context.newPage();
          attachPageMonitors(page, scConsole, scPageErr, scFailedReq, scNetwork);
          const navResponse = await page.goto(routeUrl, { waitUntil: "load", timeout: Math.min(task.timeoutMs, 15000) });
          initialHttpStatus = navResponse ? navResponse.status() : null;
          await settleNetwork(page, 1800);

          const steps = Array.isArray(sc.steps) ? sc.steps : [];
          for (let idx = 0; idx < steps.length; idx += 1) {
            const st = steps[idx];
            try {
              const stepRes = await executeInteractionStep(
                page,
                st,
                idx,
                state,
                task.format,
                task.quality,
                routeUrl,
                task.timeoutMs
              );
              stepResults.push(stepRes);
            } catch (stepErr) {
              const msg = redactWorkerText(stepErr && stepErr.message ? stepErr.message : String(stepErr));
              stepResults.push({
                step: idx,
                action: String(st && st.action ? st.action : "unknown"),
                ...(describeStepTarget(st) ? { target: describeStepTarget(st) } : {}),
                ok: false,
                durationMs: 0,
                urlBefore: page.url(),
                urlAfter: page.url(),
                error: msg,
              });
              scOk = false;
              scError = msg;
              break;
            }
          }

          finalUrl = page.url();
          const metrics = await readLayoutMetrics(page);
          const reqSelectors = Array.isArray(sc.requiredSelectors) ? sc.requiredSelectors : [];
          const pageStats = await page.evaluate((selectorsToCheck) => {
            const txt = document.body ? (document.body.innerText || "").trim() : "";
            const hasRenderedMath = document.querySelectorAll(".katex, .MathJax, mjx-container").length > 0;
            const visibleProseChunks = [];
            if (document.body) {
              const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
              let node;
              while ((node = walker.nextNode())) {
                const parent = node.parentElement;
                if (!parent) continue;
                if (parent.closest("script, style, noscript, code, pre, textarea, input, select, .katex, .MathJax, mjx-container")) {
                  continue;
                }
                const st = getComputedStyle(parent);
                if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0) {
                  continue;
                }
                const val = (node.nodeValue || "").trim();
                if (val) visibleProseChunks.push(val);
              }
            }
            const visibleProse = visibleProseChunks.join(" ");
            const unrenderedTokens = [];
            const latexCmdRe = /\\\\(?:frac|sum|int|sqrt|alpha|beta|gamma|delta|theta|lambda|pi|sigma|omega|infty|rightarrow|leftarrow|times|div|cdot|pm|leq|geq|neq|approx)\\b/g;
            const blockMathRe = /\\$\\$[\\s\\S]{1,120}?\\$\\$/g;
            const inlineLatexRe = /\\\\\\([\\s\\S]{1,80}?\\\\\\)|\\\\\\[[\\s\\S]{1,120}?\\\\\\]/g;
            const inlineDollarMathRe = /\\$[^$\\n]{1,60}(?:=|\\\\|\\^|_)[^$\\n]{1,60}\\$/g;
            for (const re of [latexCmdRe, blockMathRe, inlineLatexRe, inlineDollarMathRe]) {
              const matches = visibleProse.match(re);
              if (matches) {
                for (const m of matches) {
                  if (unrenderedTokens.length < 4 && !unrenderedTokens.includes(m.slice(0, 48))) {
                    unrenderedTokens.push(m.slice(0, 48));
                  }
                }
              }
            }
            const imgs = Array.from(document.querySelectorAll("img"));
            const brokenImages = imgs.filter((img) => !img.complete || img.naturalWidth === 0).length;
            const missingControls = [];
            for (const sel of (Array.isArray(selectorsToCheck) ? selectorsToCheck : [])) {
              if (typeof sel !== "string" || !sel.trim()) continue;
              try {
                if (!document.querySelector(sel)) missingControls.push(sel);
              } catch {
                missingControls.push(sel);
              }
            }
            return {
              title: document.title || "",
              bodyTextLength: txt.length,
              bodyTextSnapshot: txt.slice(0, 600),
              interactiveCount: document.querySelectorAll("button, a[href], input, select, textarea, [role='button']").length,
              formCount: document.querySelectorAll("form").length,
              brokenImages,
              missingControls,
              mathCheck: {
                hasRenderedMath,
                hasUnrenderedMath: unrenderedTokens.length > 0,
                unrenderedTokens,
              },
            };
          }, reqSelectors).catch(() => ({
            title: "",
            bodyTextLength: 0,
            bodyTextSnapshot: "",
            interactiveCount: 0,
            formCount: 0,
            brokenImages: 0,
            missingControls: [],
            mathCheck: { hasRenderedMath: false, hasUnrenderedMath: false, unrenderedTokens: [] },
          }));
          domSummary = {
            ...pageStats,
            horizontalOverflow: Boolean(metrics.horizontalOverflow),
            scrollWidth: metrics.scrollWidth,
            innerWidth: metrics.innerWidth,
          };

          if ((!scOk || sc.captureScreenshotOnFailure) && !failureScreenshot && state.screenshots.length === 0) {
            failureScreenshot = await capturePageImage(page, state.activeVp, task.format, task.quality, "fqa-" + sc.id).catch(() => undefined);
          } else if (state.screenshots.length > 0) {
            failureScreenshot = state.screenshots[0];
          }
        } catch (err) {
          scOk = false;
          scError = redactWorkerText(err && err.message ? err.message : String(err));
        } finally {
          await context.close().catch(() => undefined);
        }

        const allowSet = new Set(Array.isArray(sc.allowHttpStatuses) ? sc.allowHttpStatuses : []);
        if (scOk && initialHttpStatus !== null && initialHttpStatus >= 400 && !allowSet.has(initialHttpStatus)) {
          scOk = false;
          scError = "HTTP " + initialHttpStatus + " returned on navigation to " + sanitizeObservedUrl(routeUrl);
        }

        if (scOk && scPageErr.length > 0) {
          scOk = false;
          scError = "Uncaught page error: " + scPageErr[0];
        }

        if (scOk) {
          const criticalConsole = scConsole.find((c) => /SecurityError|Uncaught|TypeError|ReferenceError|SyntaxError|ChunkLoadError/i.test(c));
          if (criticalConsole) {
            scOk = false;
            scError = "Browser console error: " + criticalConsole;
          }
        }

        if (scOk) {
          let lastAuthRecoveryIdx = -1;
          for (let i = 0; i < scNetwork.length; i += 1) {
            const ev = scNetwork[i];
            if (ev && ev.ok && ev.status >= 200 && ev.status < 300 && /\\/(login|register|signup|signin|session|me|auth|token)\\b/i.test(ev.url)) {
              lastAuthRecoveryIdx = i;
            }
          }
          const failingNet = scNetwork.find((ev, i) => {
            if (!ev || ev.ok) return false;
            if (ev.status !== null && allowSet.has(ev.status)) return false;
            if (/\\/favicon\\.ico(?:$|\\?)/i.test(ev.url) && (ev.status === 404 || ev.status === null)) return false;
            if ((ev.status === 401 || ev.status === 403) && i < lastAuthRecoveryIdx) return false;
            if (
              lastAuthRecoveryIdx === -1 &&
              ev.method === "GET" &&
              (ev.status === 401 || ev.status === 403) &&
              /\\/(?:me|session|whoami|current-user|auth\\/(?:me|session|status))(?:\\?|$)/i.test(ev.url)
            ) {
              return false;
            }
            const isRequiredAsset =
              ev.resourceType === "script" ||
              ev.resourceType === "stylesheet" ||
              ev.resourceType === "font" ||
              ev.resourceType === "media" ||
              ev.resourceType === "manifest" ||
              (ev.resourceType === "image" && !/\\/favicon\\.ico(?:$|\\?)/i.test(ev.url));
            return (
              ev.resourceType === "xhr" ||
              ev.resourceType === "fetch" ||
              ev.resourceType === "document" ||
              isRequiredAsset ||
              /\\/api\\//i.test(ev.url)
            );
          });
          if (failingNet) {
            scOk = false;
            scError = "Internal request failed: " + failingNet.method + " " + failingNet.url + " -> " + (failingNet.status ?? failingNet.failureText ?? "network error");
          }
        }

        if (scOk && domSummary.bodyTextLength === 0) {
          scOk = false;
          scError = "Rendered page body was empty (0 visible characters).";
        }

        if (scOk && (domSummary.brokenImages || 0) > 0) {
          scOk = false;
          scError = "Broken image(s) detected on rendered page (" + domSummary.brokenImages + ").";
        }

        if (scOk && Array.isArray(domSummary.missingControls) && domSummary.missingControls.length > 0) {
          scOk = false;
          scError = "Missing required interactive control(s): " + domSummary.missingControls.join(", ");
        }

        if (
          scOk &&
          ((typeof sc.minInteractiveCount === "number" && domSummary.interactiveCount < sc.minInteractiveCount) ||
            ((sc.suite === "interactive_components" || sc.suite === "authentication") && domSummary.interactiveCount === 0))
        ) {
          scOk = false;
          scError = "Missing required interactive controls (interactiveCount=" + domSummary.interactiveCount + ").";
        }

        if (scOk && domSummary.mathCheck && domSummary.mathCheck.hasUnrenderedMath) {
          scOk = false;
          scError = "Unrendered LaTeX math syntax visible in UI: " + domSummary.mathCheck.unrenderedTokens.join(", ");
        }

        for (const e of scConsole) if (allConsoleErrors.length < 50 && !allConsoleErrors.includes(e)) allConsoleErrors.push(e);
        for (const e of scPageErr) if (allPageErrors.length < 50 && !allPageErrors.includes(e)) allPageErrors.push(e);
        for (const e of scFailedReq) if (allFailedRequests.length < 50 && !allFailedRequests.includes(e)) allFailedRequests.push(e);
        for (const ev of scNetwork) if (allNetworkEvents.length < 200) allNetworkEvents.push(ev);

        scenarioResults.push({
          id: String(sc.id),
          suite: String(sc.suite || "workflows"),
          title: String(sc.title || sc.id),
          ok: scOk,
          httpStatus: initialHttpStatus,
          viewport: state.activeVp.label,
          routeUrl: sanitizeObservedUrl(routeUrl),
          finalUrl: sanitizeObservedUrl(finalUrl),
          durationMs: Date.now() - scStarted,
          stepResults,
          consoleErrors: scConsole,
          pageErrors: scPageErr,
          failedRequests: scFailedReq,
          networkEvents: scNetwork,
          domSummary,
          ...(failureScreenshot ? { screenshot: failureScreenshot } : {}),
          ...(scError ? { error: scError } : {}),
        });
      }

      process.stdout.write(RESULT_PREFIX + JSON.stringify({
        ok: scenarioResults.every((r) => r.ok),
        available: true,
        scenarioResults,
        consoleErrors: allConsoleErrors,
        pageErrors: allPageErrors,
        failedRequests: allFailedRequests,
        networkEvents: allNetworkEvents,
      }) + "\\n");
      return;
    }

    if (task.mode === "visual_qa") {
      const captures = [];
      let pageTitle = "";

      for (const vp of task.viewports) {
        const vpConsoleErrors = [];
        const vpPageErrors = [];
        const vpFailedRequests = [];
        const context = await createGuardedContext(browser, vp);
        const page = await context.newPage();
        attachPageMonitors(page, vpConsoleErrors, vpPageErrors, vpFailedRequests);

        await page.goto(task.url, { waitUntil: "load", timeout: task.timeoutMs });
        await settleNetwork(page, Math.min(2000, task.timeoutMs));
        await page.waitForTimeout(160);

        if (!pageTitle) {
          pageTitle = await page.title();
        }

        const metrics = await page.evaluate(async (isMobile) => {
          function parseCssColor(str) {
            if (!str || typeof str !== "string") return null;
            const m = str.match(/rgba?\\(\\s*(\\d+(?:\\.\\d+)?)[,\\s]+(\\d+(?:\\.\\d+)?)[,\\s]+(\\d+(?:\\.\\d+)?)(?:[,\\s/]+(\\d+(?:\\.\\d+)?))?\\s*\\)/i);
            if (!m) return null;
            return {
              r: Number(m[1]),
              g: Number(m[2]),
              b: Number(m[3]),
              a: m[4] !== undefined ? Number(m[4]) : 1,
            };
          }
          function relLuminance(c) {
            const chan = [c.r, c.g, c.b].map((v) => {
              const s = v / 255;
              return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
            });
            return 0.2126 * chan[0] + 0.7152 * chan[1] + 0.0722 * chan[2];
          }
          function contrastRatio(c1, c2) {
            const l1 = relLuminance(c1);
            const l2 = relLuminance(c2);
            const hi = Math.max(l1, l2);
            const lo = Math.min(l1, l2);
            return (hi + 0.05) / (lo + 0.05);
          }
          function effectiveBg(el) {
            let cur = el;
            while (cur) {
              const bg = parseCssColor(getComputedStyle(cur).backgroundColor);
              if (bg && bg.a > 0.15) return bg;
              cur = cur.parentElement;
            }
            return { r: 255, g: 255, b: 255, a: 1 };
          }
          function describeSelector(el) {
            const tag = el.tagName.toLowerCase();
            if (el.id) return tag + "#" + el.id;
            const cls = typeof el.className === "string"
              ? el.className.trim().split(/\\s+/).filter(Boolean).slice(0, 2).join(".")
              : "";
            return cls ? tag + "." + cls : tag;
          }
          function isVisible(el) {
            const st = getComputedStyle(el);
            if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0.5 && r.height > 0.5;
          }

          const mainCount = document.querySelectorAll("main, [role='main']").length;
          const navCount = document.querySelectorAll("nav, [role='navigation']").length;
          const headerCount = document.querySelectorAll("header").length;
          const footerCount = document.querySelectorAll("footer").length;
          const h1s = Array.from(document.querySelectorAll("h1"));
          const h1Count = h1s.length;

          const headings = Array.from(document.querySelectorAll("h1,h2,h3,h4,h5,h6"));
          let headingOrderSkips = 0;
          let prevLevel = 0;
          for (const h of headings) {
            const lvl = Number(h.tagName.slice(1));
            if (prevLevel > 0 && lvl - prevLevel > 1) headingOrderSkips += 1;
            prevLevel = lvl;
          }

          const buttons = Array.from(document.querySelectorAll("button, [role='button'], input[type='submit'], input[type='button']"));
          let unlabeledButtons = 0;
          for (const b of buttons) {
            if (!isVisible(b)) continue;
            const label = (b.innerText || b.getAttribute("aria-label") || b.getAttribute("title") || b.getAttribute("value") || "").trim();
            if (!label) unlabeledButtons += 1;
          }

          const links = Array.from(document.querySelectorAll("a[href]"));
          let unlabeledLinks = 0;
          for (const a of links) {
            if (!isVisible(a)) continue;
            const imgAlt = Array.from(a.querySelectorAll("img[alt]")).map((im) => im.getAttribute("alt") || "").join("").trim();
            const label = (a.innerText || a.getAttribute("aria-label") || a.getAttribute("title") || imgAlt || "").trim();
            if (!label) unlabeledLinks += 1;
          }

          const inputs = Array.from(document.querySelectorAll("input:not([type='hidden']):not([type='submit']):not([type='button']), textarea, select"));
          let unlabeledInputs = 0;
          for (const inp of inputs) {
            if (!isVisible(inp)) continue;
            const id = inp.id;
            const hasFor = id ? Boolean(document.querySelector("label[for='" + CSS.escape(id) + "']")) : false;
            const insideLabel = Boolean(inp.closest("label"));
            const aria = (inp.getAttribute("aria-label") || inp.getAttribute("aria-labelledby") || inp.getAttribute("placeholder") || "").trim();
            if (!hasFor && !insideLabel && !aria) unlabeledInputs += 1;
          }

          const imgs = Array.from(document.querySelectorAll("img"));
          let brokenImages = 0;
          let missingAltImages = 0;
          for (const im of imgs) {
            if (!im.complete || im.naturalWidth === 0) brokenImages += 1;
            if (!im.hasAttribute("alt")) missingAltImages += 1;
          }

          let smallMobileTapTargets = 0;
          if (isMobile) {
            const interactive = Array.from(document.querySelectorAll("button, a[href], input:not([type='hidden']), select, textarea, [role='button']"));
            for (const el of interactive) {
              if (!isVisible(el)) continue;
              const r = el.getBoundingClientRect();
              if (r.width < 40 && r.height < 40) {
                smallMobileTapTargets += 1;
              }
            }
          }

          let emptySections = 0;
          for (const sec of Array.from(document.querySelectorAll("section, main"))) {
            const r = sec.getBoundingClientRect();
            const txt = (sec.innerText || "").trim();
            const mediaCount = sec.querySelectorAll("img, svg, canvas, video, table, form").length;
            if ((r.height === 0 || txt.length === 0) && mediaCount === 0) {
              emptySections += 1;
            }
          }

          let clippedElements = 0;
          const allTextHolders = Array.from(document.querySelectorAll("div, section, article, p, span, h1, h2, h3, a, button")).slice(0, 180);
          for (const el of allTextHolders) {
            if (!isVisible(el)) continue;
            const st = getComputedStyle(el);
            if ((st.overflowX === "hidden" || st.overflowY === "hidden") && el.scrollWidth > el.clientWidth + 4 && el.clientWidth > 20) {
              clippedElements += 1;
            }
          }

          let overlappingPairs = 0;
          const blockBoxes = Array.from(document.querySelectorAll("header, nav, main section, main article, footer, button, a[href]"))
            .filter((el) => isVisible(el))
            .slice(0, 50)
            .map((el) => ({ el, rect: el.getBoundingClientRect() }));
          for (let i = 0; i < blockBoxes.length; i += 1) {
            for (let j = i + 1; j < blockBoxes.length; j += 1) {
              const a = blockBoxes[i];
              const b = blockBoxes[j];
              if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
              const xOverlap = Math.max(0, Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left));
              const yOverlap = Math.max(0, Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top));
              if (xOverlap > 8 && yOverlap > 8) {
                overlappingPairs += 1;
              }
            }
          }

          const lowContrastSamples = [];
          let lowContrastCount = 0;
          const textEls = Array.from(document.querySelectorAll("h1,h2,h3,h4,p,a,button,label,li,span,td,th")).slice(0, 140);
          for (const el of textEls) {
            if (!isVisible(el)) continue;
            const directText = Array.from(el.childNodes)
              .filter((n) => n.nodeType === 3)
              .map((n) => (n.textContent || "").trim())
              .join(" ");
            if (!directText) continue;
            const st = getComputedStyle(el);
            const fg = parseCssColor(st.color);
            const bg = effectiveBg(el);
            if (!fg || !bg || fg.a < 0.1) continue;
            const fontSize = parseFloat(st.fontSize) || 16;
            const fontWeight = parseInt(st.fontWeight, 10) || 400;
            const isLarge = fontSize >= 24 || (fontSize >= 18.66 && fontWeight >= 700);
            const required = isLarge ? 3.0 : 4.5;
            const ratio = Math.round(contrastRatio(fg, bg) * 100) / 100;
            if (ratio < required) {
              lowContrastCount += 1;
              if (lowContrastSamples.length < 6) {
                lowContrastSamples.push({
                  selector: describeSelector(el),
                  ratio,
                  required,
                  textSample: directText.slice(0, 48),
                });
              }
            }
          }

          let hasReducedMotionRule = false;
          let hasAnimations = false;
          for (const sheet of Array.from(document.styleSheets)) {
            try {
              for (const rule of Array.from(sheet.cssRules || [])) {
                const txt = rule.cssText || "";
                if (txt.includes("prefers-reduced-motion")) hasReducedMotionRule = true;
                if (txt.includes("animation") || txt.includes("transition") || rule.type === 7) hasAnimations = true;
              }
            } catch {
              // Cross-origin CSS rule read ignored
            }
          }

          const loadedFonts = [];
          if (document.fonts && typeof document.fonts.forEach === "function") {
            document.fonts.forEach((ff) => {
              if (ff.status === "loaded" && ff.family && !loadedFonts.includes(ff.family)) {
                loadedFonts.push(ff.family.replace(/['"]/g, ""));
              }
            });
          }

          const bodyFontSizePx = document.body ? Math.round((parseFloat(getComputedStyle(document.body).fontSize) || 16) * 10) / 10 : 16;
          const h1FontSizePx = h1s[0] ? Math.round((parseFloat(getComputedStyle(h1s[0]).fontSize) || 0) * 10) / 10 : 0;

          return {
            mainCount,
            navCount,
            headerCount,
            footerCount,
            h1Count,
            headingOrderSkips,
            unlabeledButtons,
            unlabeledLinks,
            unlabeledInputs,
            missingFocusVisibleTargets: 0,
            smallMobileTapTargets,
            totalImages: imgs.length,
            brokenImages,
            missingAltImages,
            emptySections,
            clippedElements,
            overlappingPairs,
            lowContrastCount,
            lowContrastSamples,
            hasReducedMotionRule,
            hasAnimations,
            loadedFonts: loadedFonts.slice(0, 12),
            bodyFontSizePx,
            h1FontSizePx,
            interactiveControlsCount: buttons.length + links.length + inputs.length,
          };
        }, vp.width <= 480);

        // Quick focus-visible outline probe on first few focusable elements
        let missingFocusVisibleTargets = 0;
        if (metrics.interactiveControlsCount > 0) {
          for (let t = 0; t < Math.min(3, metrics.interactiveControlsCount); t += 1) {
            await page.keyboard.press("Tab").catch(() => undefined);
            const hasRing = await page.evaluate(() => {
              const ae = document.activeElement;
              if (!ae || ae === document.body || ae === document.documentElement) return true;
              const st = getComputedStyle(ae);
              const outlineWidth = parseFloat(st.outlineWidth) || 0;
              const outlineNone = st.outlineStyle === "none" || outlineWidth <= 0;
              const hasShadow = st.boxShadow && st.boxShadow !== "none";
              return !outlineNone || Boolean(hasShadow);
            }).catch(() => true);
            if (!hasRing) missingFocusVisibleTargets += 1;
          }
        }
        metrics.missingFocusVisibleTargets = missingFocusVisibleTargets;

        const shot = await capturePageImage(page, vp, task.format, task.quality);
        captures.push({
          ...shot,
          consoleErrors: vpConsoleErrors,
          pageErrors: vpPageErrors,
          failedRequests: vpFailedRequests,
          metrics,
        });
        await context.close();
      }

      process.stdout.write(RESULT_PREFIX + JSON.stringify({
        ok: true,
        available: true,
        pageTitle,
        captures,
      }) + "\\n");
      return;
    }

    throw new Error("Unknown browser worker mode: " + String(task.mode));
  } catch (err) {
    process.stdout.write(RESULT_PREFIX + JSON.stringify({
      ok: false,
      available: true,
      consoleErrors: [],
      pageErrors: [],
      failedRequests: [],
      screenshots: [],
      stepResults: [],
      outline: [],
      horizontalOverflow: false,
      overflow390px: false,
      error: err && err.message ? err.message : String(err),
    }) + "\\n");
  } finally {
    if (browser) {
      await browser.close().catch(() => undefined);
    }
  }
}

main().catch((err) => {
  process.stdout.write(RESULT_PREFIX + JSON.stringify({
    ok: false,
    available: true,
    error: err && err.message ? err.message : String(err),
  }) + "\\n");
  process.exitCode = 1;
});
`;

export function terminateProcessTree(
  child: ReturnType<typeof spawn>,
  graceMs = EREN_BROWSER_KILL_GRACE_MS,
): void {
  const sendSignal = (sig: NodeJS.Signals) => {
    try {
      if (child.pid && process.platform !== "win32") {
        process.kill(-child.pid, sig);
      } else {
        child.kill(sig);
      }
    } catch {
      try {
        child.kill(sig);
      } catch {
        // Process already exited
      }
    }
  };

  sendSignal("SIGTERM");
  const forceTimer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      sendSignal("SIGKILL");
    }
  }, Math.max(50, graceMs));
  forceTimer.unref();
}

export async function runErenBrowserWorker<
  T extends { ok: boolean; available: boolean; error?: string },
>(
  task: ErenBrowserWorkerTask,
  options?: {
    signal?: AbortSignal;
    timeoutMs?: number;
    killGraceMs?: number;
    limiter?: BrowserConcurrencyLimiter;
    resolution?: ChromiumResolutionResult;
    workerScriptOverride?: string;
  },
): Promise<{
  result: T | null;
  resolution: ChromiumResolutionResult;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
  stderr: string;
}> {
  const startedAt = Date.now();
  const resolution = options?.resolution ?? resolveChromiumExecutable();
  if (!resolution.executablePath || !resolution.playwrightAvailable) {
    return {
      result: null,
      resolution,
      timedOut: false,
      aborted: false,
      durationMs: Date.now() - startedAt,
      stderr: resolution.reason ?? "Headless browser unavailable.",
    };
  }

  const limiter = options?.limiter ?? erenBrowserLimiter;
  const timeoutMs = Math.max(
    500,
    Math.min(
      EREN_BROWSER_MAX_TIMEOUT_MS,
      Math.floor(options?.timeoutMs ?? task.timeoutMs ?? EREN_BROWSER_DEFAULT_TIMEOUT_MS),
    ),
  );
  const killGraceMs = options?.killGraceMs ?? EREN_BROWSER_KILL_GRACE_MS;

  try {
    return await limiter.run(async () => {
      if (options?.signal?.aborted) {
        return {
          result: null,
          resolution,
          timedOut: false,
          aborted: true,
          durationMs: Date.now() - startedAt,
          stderr: "Browser task aborted.",
        };
      }

      return await new Promise((resolve) => {
        const script = options?.workerScriptOverride ?? EREN_BROWSER_WORKER_SCRIPT;
        const child = spawn(process.execPath, ["-e", script], {
          detached: process.platform !== "win32",
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
          env: {
            ...process.env,
            PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
          },
        });

        let stdout = "";
        let stderr = "";
        let timedOut = false;
        let aborted = false;
        let settled = false;

        const finish = (value: {
          result: T | null;
          resolution: ChromiumResolutionResult;
          timedOut: boolean;
          aborted: boolean;
          durationMs: number;
          stderr: string;
        }) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          options?.signal?.removeEventListener("abort", onAbort);
          resolve(value);
        };

        const timer = setTimeout(() => {
          timedOut = true;
          terminateProcessTree(child, killGraceMs);
        }, timeoutMs);
        timer.unref();

        const onAbort = () => {
          aborted = true;
          terminateProcessTree(child, killGraceMs);
        };
        options?.signal?.addEventListener("abort", onAbort, { once: true });

        child.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
        });
        child.stderr.on("data", (chunk: Buffer) => {
          if (stderr.length < 16_000) {
            stderr += chunk.toString("utf8").slice(0, 16_000 - stderr.length);
          }
        });

        child.once("error", (err) => {
          finish({
            result: null,
            resolution,
            timedOut,
            aborted,
            durationMs: Date.now() - startedAt,
            stderr: err.message,
          });
        });

        child.once("close", () => {
          const durationMs = Date.now() - startedAt;
          if (aborted) {
            finish({
              result: null,
              resolution,
              timedOut: false,
              aborted: true,
              durationMs,
              stderr: stderr.trim() || "Browser task cancelled.",
            });
            return;
          }
          if (timedOut) {
            finish({
              result: null,
              resolution,
              timedOut: true,
              aborted: false,
              durationMs,
              stderr:
                stderr.trim() ||
                `Headless browser timed out after ${timeoutMs}ms.`,
            });
            return;
          }

          const lines = stdout
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean);
          const markerLine = [...lines]
            .reverse()
            .find((line) => line.startsWith(EREN_BROWSER_RESULT_PREFIX));

          if (!markerLine) {
            finish({
              result: null,
              resolution,
              timedOut: false,
              aborted: false,
              durationMs,
              stderr:
                stderr.trim() ||
                stdout.trim().slice(0, 500) ||
                "Headless browser worker exited without returning a result.",
            });
            return;
          }

          try {
            const parsed = JSON.parse(
              markerLine.slice(EREN_BROWSER_RESULT_PREFIX.length),
            ) as T;
            finish({
              result: parsed,
              resolution,
              timedOut: false,
              aborted: false,
              durationMs,
              stderr: stderr.trim(),
            });
          } catch (parseErr) {
            finish({
              result: null,
              resolution,
              timedOut: false,
              aborted: false,
              durationMs,
              stderr: `Invalid browser worker JSON output: ${
                parseErr instanceof Error ? parseErr.message : String(parseErr)
              }`,
            });
          }
        });

        const payloadJson = JSON.stringify({
          executablePath: resolution.executablePath,
          playwrightModulePath: resolution.playwrightModulePath,
          launchArgs: [...EREN_CHROMIUM_LAUNCH_ARGS],
          task: {
            ...task,
            timeoutMs: Math.max(1_000, timeoutMs - 2_000),
          },
        });
        child.stdin.end(payloadJson);
      });
    }, options?.signal);
  } catch (err) {
    if (
      options?.signal?.aborted ||
      (err instanceof DOMException && err.name === "AbortError")
    ) {
      return {
        result: null,
        resolution,
        timedOut: false,
        aborted: true,
        durationMs: Date.now() - startedAt,
        stderr: "Browser task aborted while queued.",
      };
    }
    throw err;
  }
}
