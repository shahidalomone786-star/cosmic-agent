import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import {
  createErenPreviewHttpHandler,
  createErenPreviewToken,
} from "./eren-preview";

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

export interface ErenBrowserInteractWorkerResult {
  ok: boolean;
  available: boolean;
  stepResults: Array<Record<string, unknown>>;
  consoleErrors: string[];
  pageErrors: string[];
  failedRequests: string[];
  screenshots: ErenBrowserScreenshotCapture[];
  bodyTextSnapshot?: string;
  horizontalOverflow?: boolean;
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

function attachPageMonitors(page, consoleErrors, pageErrors, failedRequests) {
  page.on("console", (msg) => {
    if (msg.type() === "error" && consoleErrors.length < 50) {
      consoleErrors.push(String(msg.text() || "").slice(0, 300));
    }
  });
  page.on("pageerror", (err) => {
    if (pageErrors.length < 50) {
      const text = err && err.message ? err.message : String(err);
      pageErrors.push(String(text).slice(0, 300));
    }
  });
  page.on("requestfailed", (req) => {
    if (failedRequests.length < 50) {
      const failure = req.failure();
      const errText = failure && failure.errorText ? failure.errorText : "failed";
      failedRequests.push(req.url() + " (" + errText + ")");
    }
  });
  page.on("response", (res) => {
    if (res.status() >= 400 && isAllowedPreviewUrl(res.url()) && failedRequests.length < 50) {
      failedRequests.push(res.url() + " (HTTP " + res.status() + ")");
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

    if (task.mode === "interact") {
      const consoleErrors = [];
      const pageErrors = [];
      const failedRequests = [];
      const stepResults = [];
      const screenshots = [];

      const presets = {
        mobile: { preset: "mobile", width: 390, height: 844, deviceScaleFactor: 1, label: "mobile-390x844" },
        tablet: { preset: "tablet", width: 768, height: 1024, deviceScaleFactor: 1, label: "tablet-768x1024" },
        desktop: { preset: "desktop", width: 1440, height: 900, deviceScaleFactor: MAX_WIDTH / 1440, label: "desktop-1440x900" },
      };

      let activeVp = task.initialViewport || presets.desktop;
      const context = await createGuardedContext(browser, activeVp);
      const page = await context.newPage();
      attachPageMonitors(page, consoleErrors, pageErrors, failedRequests);

      await page.goto(task.url, { waitUntil: "load", timeout: task.timeoutMs });
      await settleNetwork(page, Math.min(2000, task.timeoutMs));

      let shotCount = 0;
      for (let idx = 0; idx < task.steps.length; idx += 1) {
        const st = task.steps[idx];
        const act = st.action;
        if (act === "click") {
          await page.click(String(st.selector), { timeout: 5000 });
        } else if (act === "type") {
          if (st.clear) {
            await page.fill(String(st.selector), "", { timeout: 5000 });
          }
          await page.fill(String(st.selector), String(st.text ?? ""), { timeout: 5000 });
        } else if (act === "press") {
          if (st.selector) {
            await page.press(String(st.selector), String(st.key), { timeout: 5000 });
          } else {
            await page.keyboard.press(String(st.key));
          }
        } else if (act === "wait_for") {
          if (st.selector) {
            await page.waitForSelector(String(st.selector), {
              timeout: Math.min(5000, Number(st.ms) || 5000),
            });
          } else {
            await page.waitForTimeout(Math.min(5000, Math.max(50, Number(st.ms) || 300)));
          }
        } else if (act === "assert_text") {
          const expected = String(st.text ?? "");
          const txt = st.selector
            ? await page.innerText(String(st.selector), { timeout: 5000 })
            : await page.innerText("body", { timeout: 5000 });
          if (!txt.includes(expected)) {
            throw new Error("Expected text " + JSON.stringify(expected) + " not found in " + (st.selector || "body"));
          }
        } else if (act === "set_viewport") {
          const presetName = typeof st.preset === "string" ? st.preset.trim().toLowerCase() : "";
          if (presets[presetName]) {
            activeVp = presets[presetName];
          } else {
            const w = Math.max(320, Math.min(1920, Math.round(Number(st.width) || 390)));
            const h = Math.max(320, Math.min(1920, Math.round(Number(st.height) || 844)));
            activeVp = {
              preset: "custom",
              width: w,
              height: h,
              deviceScaleFactor: w > MAX_WIDTH ? MAX_WIDTH / w : 1,
              label: "custom-" + w + "x" + h,
            };
          }
          await page.setViewportSize({ width: activeVp.width, height: activeVp.height });
        } else if (act === "screenshot") {
          if (shotCount < 2) {
            shotCount += 1;
            const shot = await capturePageImage(
              page,
              activeVp,
              task.format,
              task.quality,
              "step-" + idx + "-" + activeVp.label
            );
            screenshots.push(shot);
          }
        }
        stepResults.push({ step: idx, action: act, ok: true });
      }

      const bodyText = await page.innerText("body").catch(() => "");
      const layout = await readLayoutMetrics(page);
      await context.close();

      process.stdout.write(RESULT_PREFIX + JSON.stringify({
        ok: true,
        available: true,
        stepResults,
        consoleErrors,
        pageErrors,
        failedRequests,
        screenshots,
        bodyTextSnapshot: String(bodyText || "").slice(0, 1500),
        horizontalOverflow: Boolean(layout.horizontalOverflow),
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
