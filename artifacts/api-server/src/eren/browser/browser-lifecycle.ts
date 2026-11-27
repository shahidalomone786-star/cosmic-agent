import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import {
  EREN_CHROMIUM_LAUNCH_ARGS,
  resolveChromiumExecutable,
} from "../eren-browser";
import {
  DEFAULT_IDLE_CONTEXT_TTL_MS,
  isSubresourceSchemeAllowed,
  redactUrlSecrets,
  validateBrowserNavigationUrl,
} from "./browser-policy";
import type {
  BrowserViewportSpec,
  CapturedBrowserDownload,
  CloudBrowserPolicyOptions,
  NetworkIntelligenceSnapshot,
} from "./browser-types";

const requireFromHere = createRequire(import.meta.url);

export interface PlaywrightPageLike {
  goto: (
    url: string,
    options?: Record<string, unknown>,
  ) => Promise<{ status: () => number; url: () => string } | null>;
  reload: (
    options?: Record<string, unknown>,
  ) => Promise<{ status: () => number; url: () => string } | null>;
  goBack?: (
    options?: Record<string, unknown>,
  ) => Promise<{ status: () => number; url: () => string } | null>;
  goForward?: (
    options?: Record<string, unknown>,
  ) => Promise<{ status: () => number; url: () => string } | null>;
  url: () => string;
  title: () => Promise<string>;
  close: () => Promise<void>;
  bringToFront: () => Promise<void>;
  setViewportSize: (size: { width: number; height: number }) => Promise<void>;
  screenshot: (options?: Record<string, unknown>) => Promise<Buffer>;
  evaluate: <T, Arg = unknown>(fn: (arg: Arg) => T, arg?: Arg) => Promise<T>;
  waitForLoadState?: (
    state?: "load" | "domcontentloaded" | "networkidle",
    options?: { timeout?: number },
  ) => Promise<void>;
  waitForTimeout: (timeout: number) => Promise<void>;
  locator: (selector: string) => PlaywrightLocatorLike;
  getByRole: (role: string, options?: Record<string, unknown>) => PlaywrightLocatorLike;
  getByLabel: (text: string | RegExp, options?: Record<string, unknown>) => PlaywrightLocatorLike;
  getByPlaceholder: (text: string | RegExp, options?: Record<string, unknown>) => PlaywrightLocatorLike;
  getByText: (text: string | RegExp, options?: Record<string, unknown>) => PlaywrightLocatorLike;
  getByTestId: (testId: string) => PlaywrightLocatorLike;
  mouse: {
    click: (x: number, y: number, options?: Record<string, unknown>) => Promise<void>;
    dblclick?: (x: number, y: number, options?: Record<string, unknown>) => Promise<void>;
    move: (x: number, y: number, options?: { steps?: number }) => Promise<void>;
    down?: (options?: Record<string, unknown>) => Promise<void>;
    up?: (options?: Record<string, unknown>) => Promise<void>;
    wheel?: (deltaX: number, deltaY: number) => Promise<void>;
  };
  keyboard: {
    press: (key: string) => Promise<void>;
    type: (text: string, options?: { delay?: number }) => Promise<void>;
    down?: (key: string) => Promise<void>;
    up?: (key: string) => Promise<void>;
    insertText?: (text: string) => Promise<void>;
  };
  on: (event: string, listener: (...args: any[]) => void) => void;
  off?: (event: string, listener: (...args: any[]) => void) => void;
  isClosed?: () => boolean;
  accessibility?: {
    snapshot?: (options?: { interestingOnly?: boolean }) => Promise<unknown>;
  };
}

export interface PlaywrightLocatorLike {
  first: () => PlaywrightLocatorLike;
  count: () => Promise<number>;
  isVisible: () => Promise<boolean>;
  click: (options?: Record<string, unknown>) => Promise<void>;
  dblclick?: (options?: Record<string, unknown>) => Promise<void>;
  hover?: (options?: Record<string, unknown>) => Promise<void>;
  boundingBox?: (options?: Record<string, unknown>) => Promise<{ x: number; y: number; width: number; height: number } | null>;
  fill: (value: string, options?: Record<string, unknown>) => Promise<void>;
  type: (text: string, options?: Record<string, unknown>) => Promise<void>;
  selectOption: (value: string, options?: Record<string, unknown>) => Promise<unknown>;
  scrollIntoViewIfNeeded: (options?: Record<string, unknown>) => Promise<void>;
  screenshot?: (options?: Record<string, unknown>) => Promise<Buffer>;
  innerText?: (options?: Record<string, unknown>) => Promise<string>;
  getAttribute?: (name: string, options?: Record<string, unknown>) => Promise<string | null>;
}

export interface PlaywrightRequestLike {
  url: () => string;
  method: () => string;
  resourceType: () => string;
  isNavigationRequest: () => boolean;
  redirectedFrom: () => PlaywrightRequestLike | null;
}

export interface PlaywrightContextLike {
  newPage: () => Promise<PlaywrightPageLike>;
  pages: () => PlaywrightPageLike[];
  storageState: () => Promise<Record<string, unknown>>;
  close: () => Promise<void>;
  route: (
    url: string,
    handler: (route: {
      request: () => PlaywrightRequestLike;
      abort: (errorCode?: string) => Promise<void>;
      continue: () => Promise<void>;
    }) => Promise<void>,
  ) => Promise<void>;
  on?: (event: string, listener: (...args: any[]) => void) => void;
}

export interface PlaywrightBrowserLike {
  newContext: (options?: Record<string, unknown>) => Promise<PlaywrightContextLike>;
  close: () => Promise<void>;
  isConnected?: () => boolean;
  on?: (event: string, listener: (...args: any[]) => void) => void;
}

export interface LiveTabRuntime {
  tabId: string;
  page: PlaywrightPageLike;
  telemetry: NetworkIntelligenceSnapshot;
  history: Array<{ url: string; title: string; visitedAt: string }>;
}

export interface LiveSessionRuntime {
  browserSessionId: string;
  userId: string;
  browser: PlaywrightBrowserLike;
  context: PlaywrightContextLike;
  viewport: BrowserViewportSpec;
  tabs: Map<string, LiveTabRuntime>;
  activeTabId: string;
  policyOptions: CloudBrowserPolicyOptions;
  lastActivityAtMs: number;
  idleTtlMs: number;
  disconnected: boolean;
  creatingExplicitTabCount?: number;
  pendingCapturedDownloads?: CapturedBrowserDownload[];
  inFlightDownloadPromises?: Promise<void>[];
}

export function findInstalledMsPlaywrightShell(): string | null {
  try {
    const base = "/ms-playwright";
    if (!fs.existsSync(base)) return null;
    for (const entry of fs.readdirSync(base)) {
      if (entry.startsWith("chromium_headless_shell-")) {
        const candidate = path.join(
          base,
          entry,
          "chrome-headless-shell-linux64",
          "chrome-headless-shell",
        );
        if (fs.existsSync(candidate)) return candidate;
      }
      if (entry.startsWith("chromium-")) {
        const candidate = path.join(base, entry, "chrome-linux", "chrome");
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function resolveCloudBrowserChromium(): {
  available: boolean;
  executablePath: string | null;
  playwrightModulePath: string | null;
  reason?: string;
} {
  const base = resolveChromiumExecutable();
  const executablePath = base.executablePath ?? findInstalledMsPlaywrightShell();
  const available = Boolean(
    base.playwrightAvailable && base.playwrightModulePath && executablePath,
  );
  return {
    available,
    executablePath,
    playwrightModulePath: base.playwrightModulePath,
    reason: available
      ? undefined
      : base.reason || "Playwright or headless Chromium executable unavailable.",
  };
}

export function createEmptyNetworkTelemetry(): NetworkIntelligenceSnapshot {
  return {
    redirectChain: [],
    recentRequests: [],
    failedRequestCount: 0,
    httpErrorCount: 0,
    consoleErrors: [],
    pageErrors: [],
    blockedRequests: [],
    inflightCount: 0,
    isLikelyLoading: false,
  };
}

export function resolveViewport(input?: {
  preset?: "desktop" | "mobile" | "tablet" | "custom";
  width?: number;
  height?: number;
}): BrowserViewportSpec {
  const preset = input?.preset ?? "desktop";
  if (preset === "mobile") {
    return { preset: "mobile", width: 390, height: 844, deviceScaleFactor: 1 };
  }
  if (preset === "tablet") {
    return { preset: "tablet", width: 768, height: 1024, deviceScaleFactor: 1 };
  }
  if (
    preset === "custom" &&
    typeof input?.width === "number" &&
    typeof input?.height === "number"
  ) {
    return {
      preset: "custom",
      width: Math.max(320, Math.min(1920, Math.round(input.width))),
      height: Math.max(320, Math.min(1920, Math.round(input.height))),
      deviceScaleFactor: 1,
    };
  }
  return { preset: "desktop", width: 1280, height: 800, deviceScaleFactor: 1 };
}

export class BrowserLifecycleManager {
  private readonly sessions = new Map<string, LiveSessionRuntime>();
  private reaperTimer: NodeJS.Timeout | null = null;
  private onContextIdleReaped?: (
    userId: string,
    browserSessionId: string,
  ) => Promise<void>;

  constructor(options?: {
    onContextIdleReaped?: (
      userId: string,
      browserSessionId: string,
    ) => Promise<void>;
  }) {
    this.onContextIdleReaped = options?.onContextIdleReaped;
  }

  startReaper(intervalMs = 60_000): void {
    if (this.reaperTimer) return;
    this.reaperTimer = setInterval(() => {
      void this.reapIdleContexts();
    }, intervalMs);
    this.reaperTimer.unref();
  }

  stopReaper(): void {
    if (this.reaperTimer) {
      clearInterval(this.reaperTimer);
      this.reaperTimer = null;
    }
  }

  getRuntime(userId: string, browserSessionId: string): LiveSessionRuntime | null {
    const runtime = this.sessions.get(browserSessionId);
    if (!runtime || runtime.userId !== userId || runtime.disconnected) {
      return null;
    }
    if (runtime.browser.isConnected && !runtime.browser.isConnected()) {
      runtime.disconnected = true;
      return null;
    }
    return runtime;
  }

  touch(browserSessionId: string): void {
    const runtime = this.sessions.get(browserSessionId);
    if (runtime) {
      runtime.lastActivityAtMs = Date.now();
    }
  }

  async launchSessionRuntime(input: {
    browserSessionId: string;
    userId: string;
    viewport: BrowserViewportSpec;
    storageState?: Record<string, unknown> | null;
    policyOptions?: CloudBrowserPolicyOptions;
    idleTtlMs?: number;
    chromiumLauncher?: () => Promise<PlaywrightBrowserLike>;
    onPopupPage?: (
      runtime: LiveSessionRuntime,
      page: PlaywrightPageLike,
    ) => Promise<void>;
  }): Promise<LiveSessionRuntime> {
    let browser: PlaywrightBrowserLike;
    if (input.chromiumLauncher) {
      browser = await input.chromiumLauncher();
    } else {
      const resolved = resolveCloudBrowserChromium();
      if (!resolved.available || !resolved.executablePath || !resolved.playwrightModulePath) {
        throw new Error(
          resolved.reason || "Headless Chromium is unavailable for Cloud Browser.",
        );
      }
      const pw = requireFromHere(resolved.playwrightModulePath) as {
        chromium: {
          launch: (opts: Record<string, unknown>) => Promise<PlaywrightBrowserLike>;
        };
      };
      browser = await pw.chromium.launch({
        headless: true,
        executablePath: resolved.executablePath,
        args: [...EREN_CHROMIUM_LAUNCH_ARGS],
      });
    }

    const policyOptions = input.policyOptions ?? {};
    const acceptDownloads = Boolean(
      policyOptions.allowWorkspaceDownloads && policyOptions.downloadRootDir,
    );
    const contextOptions: Record<string, unknown> = {
      viewport: {
        width: input.viewport.width,
        height: input.viewport.height,
      },
      deviceScaleFactor: input.viewport.deviceScaleFactor,
      acceptDownloads,
      ignoreHTTPSErrors: false,
    };
    if (input.storageState) {
      contextOptions.storageState = input.storageState;
    }

    const context = await browser.newContext(contextOptions);
    const runtime: LiveSessionRuntime = {
      browserSessionId: input.browserSessionId,
      userId: input.userId,
      browser,
      context,
      viewport: input.viewport,
      tabs: new Map(),
      activeTabId: "",
      policyOptions,
      lastActivityAtMs: Date.now(),
      idleTtlMs: input.idleTtlMs ?? DEFAULT_IDLE_CONTEXT_TTL_MS,
      disconnected: false,
      creatingExplicitTabCount: 0,
      pendingCapturedDownloads: [],
      inFlightDownloadPromises: [],
    };

    browser.on?.("disconnected", () => {
      runtime.disconnected = true;
    });

    // Enforce SSRF validation on all requests & redirect chains inside Chromium
    await context.route("**/*", async (route) => {
      const req = route.request();
      const targetUrl = req.url();
      const isNav = req.isNavigationRequest();

      if (!isNav && isSubresourceSchemeAllowed(targetUrl)) {
        await route.continue();
        return;
      }

      // Validate the current request AND any upstream redirect hops
      const urlsToCheck: string[] = [targetUrl];
      let hop = typeof req.redirectedFrom === "function" ? req.redirectedFrom() : null;
      let hops = 0;
      while (hop && hops < 10) {
        const hopUrl = typeof hop.url === "function" ? hop.url() : "";
        if (hopUrl) urlsToCheck.push(hopUrl);
        hop = typeof hop.redirectedFrom === "function" ? hop.redirectedFrom() : null;
        hops += 1;
      }

      for (const candidateUrl of urlsToCheck) {
        if (!isNav && isSubresourceSchemeAllowed(candidateUrl)) continue;
        const check = await validateBrowserNavigationUrl(
          candidateUrl,
          runtime.policyOptions,
        );
        if (!check.ok) {
          const activeTab = runtime.tabs.get(runtime.activeTabId);
          if (activeTab) {
            activeTab.telemetry.blockedRequests = [
              ...activeTab.telemetry.blockedRequests.slice(-19),
              `${redactUrlSecrets(candidateUrl)} (${check.reason ?? "SSRF blocked"})`,
            ];
          }
          await route.abort("blockedbyclient");
          return;
        }
      }
      await route.continue();
    });

    context.on?.("page", (popupPage: PlaywrightPageLike) => {
      if ((runtime.creatingExplicitTabCount ?? 0) > 0) {
        return;
      }
      if (input.onPopupPage) {
        void input.onPopupPage(runtime, popupPage).catch(() => undefined);
      }
    });

    this.sessions.set(input.browserSessionId, runtime);
    this.startReaper();
    return runtime;
  }

  async closeRuntime(
    browserSessionId: string,
    reason: "closed" | "idle_reaped" | "crash" = "closed",
  ): Promise<void> {
    const runtime = this.sessions.get(browserSessionId);
    if (!runtime) return;
    this.sessions.delete(browserSessionId);
    runtime.disconnected = true;
    try {
      await runtime.context.close();
    } catch {
      // ignore
    }
    try {
      await runtime.browser.close();
    } catch {
      // ignore
    }
    if (reason === "idle_reaped" && this.onContextIdleReaped) {
      await this.onContextIdleReaped(runtime.userId, browserSessionId).catch(
        () => undefined,
      );
    }
  }

  async reapIdleContexts(nowMs = Date.now()): Promise<string[]> {
    const reaped: string[] = [];
    for (const [id, runtime] of this.sessions.entries()) {
      if (nowMs - runtime.lastActivityAtMs > runtime.idleTtlMs) {
        reaped.push(id);
        await this.closeRuntime(id, "idle_reaped");
      }
    }
    return reaped;
  }

  async shutdownAll(): Promise<void> {
    this.stopReaper();
    const ids = [...this.sessions.keys()];
    for (const id of ids) {
      await this.closeRuntime(id, "closed");
    }
  }
}
