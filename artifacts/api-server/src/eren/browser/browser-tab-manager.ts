import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  createEmptyNetworkTelemetry,
  type LiveSessionRuntime,
  type LiveTabRuntime,
  type PlaywrightPageLike,
} from "./browser-lifecycle";
import {
  DEFAULT_MAX_TABS_PER_SESSION,
  redactUrlSecrets,
  scrubUntrustedBrowserText,
  validateBrowserNavigationUrl,
} from "./browser-policy";
import {
  listSessionTabs,
  updateSessionRow,
  upsertTabRow,
} from "./browser-session-storage";
import type { CloudBrowserTabRecord } from "./browser-types";

const DISALLOWED_BROWSER_DOWNLOAD_EXTENSIONS =
  /\.(exe|dll|so|dylib|bat|cmd|msi|com|scr|vbs|ps1|sh|bash|zsh|svg|html?|xhtml)$/i;
const DEFAULT_MAX_BROWSER_DOWNLOAD_BYTES = 10 * 1024 * 1024;

function sanitizeBrowserDownloadFilename(rawName: string): string {
  const base = path.posix
    .basename(String(rawName || "").replaceAll("\\", "/"))
    .replace(/[\0<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/^\.+/, "")
    .trim();
  if (!base || base === "." || base === "..") {
    return `download-${crypto.randomUUID().slice(0, 8)}.bin`;
  }
  return base.slice(0, 120);
}

export function attachPageTelemetry(
  tabRuntime: LiveTabRuntime,
  runtime?: LiveSessionRuntime,
): void {
  const { page, telemetry } = tabRuntime;
  const inflight = new Set<unknown>();

  page.on("request", (req: any) => {
    inflight.add(req);
    telemetry.inflightCount = inflight.size;
    telemetry.isLikelyLoading = inflight.size > 0;
  });

  page.on("requestfinished", (req: any) => {
    inflight.delete(req);
    telemetry.inflightCount = inflight.size;
    telemetry.isLikelyLoading = inflight.size > 0;
  });

  page.on("requestfailed", (req: any) => {
    inflight.delete(req);
    telemetry.inflightCount = inflight.size;
    telemetry.isLikelyLoading = inflight.size > 0;
    const rawUrl = typeof req?.url === "function" ? req.url() : "";
    const method = typeof req?.method === "function" ? req.method() : "GET";
    const resourceType =
      typeof req?.resourceType === "function" ? req.resourceType() : "other";
    const failureText =
      typeof req?.failure === "function"
        ? req.failure()?.errorText || "request_failed"
        : "request_failed";

    telemetry.failedRequestCount += 1;
    telemetry.recentRequests = [
      ...telemetry.recentRequests.slice(-39),
      {
        url: redactUrlSecrets(String(rawUrl)),
        method,
        resourceType,
        ok: false,
        failedReason: scrubUntrustedBrowserText(String(failureText), 160),
        timestamp: new Date().toISOString(),
      },
    ];
  });

  page.on("response", (res: any) => {
    try {
      const req = typeof res?.request === "function" ? res.request() : null;
      const rawUrl = typeof res?.url === "function" ? res.url() : "";
      const status = typeof res?.status === "function" ? Number(res.status()) : 0;
      const method = typeof req?.method === "function" ? req.method() : "GET";
      const resourceType =
        typeof req?.resourceType === "function" ? req.resourceType() : "other";
      const isMainNav =
        typeof req?.isNavigationRequest === "function" &&
        req.isNavigationRequest() &&
        resourceType === "document";
      const redirectedFrom =
        typeof req?.redirectedFrom === "function" ? req.redirectedFrom() : null;
      const redirectedFromUrl =
        redirectedFrom && typeof redirectedFrom.url === "function"
          ? redactUrlSecrets(String(redirectedFrom.url()))
          : undefined;

      if (isMainNav && status > 0) {
        telemetry.mainDocumentStatus = status;
        if (redirectedFromUrl) {
          telemetry.redirectChain = [
            ...telemetry.redirectChain.slice(-9),
            redirectedFromUrl,
          ];
        }
      }
      if (status >= 400) {
        telemetry.httpErrorCount += 1;
      }
      telemetry.recentRequests = [
        ...telemetry.recentRequests.slice(-39),
        {
          url: redactUrlSecrets(String(rawUrl)),
          method,
          resourceType,
          status,
          ok: status >= 200 && status < 400,
          ...(redirectedFromUrl ? { redirectedFromUrl } : {}),
          timestamp: new Date().toISOString(),
        },
      ];
    } catch {
      // ignore telemetry formatting errors
    }
  });

  page.on("console", (msg: any) => {
    try {
      const type = typeof msg?.type === "function" ? msg.type() : "log";
      if (type === "error") {
        const text = typeof msg?.text === "function" ? String(msg.text()) : "";
        telemetry.consoleErrors = [
          ...telemetry.consoleErrors.slice(-24),
          scrubUntrustedBrowserText(text, 300),
        ];
      }
    } catch {
      // ignore
    }
  });

  page.on("pageerror", (err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    telemetry.pageErrors = [
      ...telemetry.pageErrors.slice(-19),
      scrubUntrustedBrowserText(message, 300),
    ];
  });

  page.on("download", (download: any) => {
    try {
      const suggestedRaw =
        typeof download?.suggestedFilename === "function"
          ? String(download.suggestedFilename())
          : "unknown-file";
      const safeName = sanitizeBrowserDownloadFilename(suggestedRaw);
      const sourceUrl =
        typeof download?.url === "function" ? redactUrlSecrets(String(download.url())) : "";

      const policy = runtime?.policyOptions;
      if (
        !runtime ||
        !policy?.allowWorkspaceDownloads ||
        !policy?.downloadRootDir ||
        DISALLOWED_BROWSER_DOWNLOAD_EXTENSIONS.test(safeName)
      ) {
        telemetry.blockedRequests = [
          ...telemetry.blockedRequests.slice(-19),
          `download blocked: ${scrubUntrustedBrowserText(suggestedRaw, 120)}`,
        ];
        if (typeof download?.cancel === "function") {
          void Promise.resolve(download.cancel()).catch(() => undefined);
        }
        return;
      }

      const maxBytes = policy.maxDownloadBytes ?? DEFAULT_MAX_BROWSER_DOWNLOAD_BYTES;
      const rootDir = path.resolve(policy.downloadRootDir);
      const relBase = (policy.downloadRelativeBase || "downloads")
        .replaceAll("\\", "/")
        .replace(/^\/+|\/+$/g, "");

      const task = (async () => {
        try {
          await fs.mkdir(rootDir, { recursive: true });
          const parsed = path.posix.parse(safeName);
          let candidateName = safeName;
          let destAbs = path.resolve(rootDir, candidateName);
          for (let attempt = 1; attempt <= 25; attempt += 1) {
            const exists = await fs.lstat(destAbs).then(() => true).catch(() => false);
            if (!exists) break;
            candidateName = `${parsed.name}-${attempt}${parsed.ext}`;
            destAbs = path.resolve(rootDir, candidateName);
          }
          if (!destAbs.startsWith(`${rootDir}${path.sep}`)) {
            throw new Error("Download destination escapes confined workspace directory.");
          }
          if (typeof download?.saveAs !== "function") {
            throw new Error("Download object does not support saveAs.");
          }
          await download.saveAs(destAbs);
          const stat = await fs.lstat(destAbs);
          if (stat.size > maxBytes) {
            await fs.unlink(destAbs).catch(() => undefined);
            telemetry.blockedRequests = [
              ...telemetry.blockedRequests.slice(-19),
              `download blocked (exceeded max bytes): ${scrubUntrustedBrowserText(candidateName, 120)}`,
            ];
            return;
          }
          const buf = await fs.readFile(destAbs);
          const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
          const relativePath = relBase ? `${relBase}/${candidateName}` : candidateName;
          runtime.pendingCapturedDownloads = [
            ...(runtime.pendingCapturedDownloads ?? []).slice(-19),
            {
              relativePath,
              filename: candidateName,
              byteLength: buf.byteLength,
              sha256,
              sourceUrl,
              savedAt: new Date().toISOString(),
            },
          ];
        } catch (err) {
          telemetry.blockedRequests = [
            ...telemetry.blockedRequests.slice(-19),
            `download failed: ${scrubUntrustedBrowserText(err instanceof Error ? err.message : String(err), 120)}`,
          ];
        }
      })();
      runtime.inFlightDownloadPromises = [
        ...(runtime.inFlightDownloadPromises ?? []),
        task,
      ];
    } catch {
      // ignore
    }
  });

  page.on("filechooser", (chooser: any) => {
    telemetry.blockedRequests = [
      ...telemetry.blockedRequests.slice(-19),
      "file upload blocked (arbitrary OS filechooser disabled by Cloud Browser policy)",
    ];
    if (typeof chooser?.setFiles === "function") {
      void Promise.resolve(chooser.setFiles([])).catch(() => undefined);
    }
  });
}

export async function createBrowserTab(input: {
  runtime: LiveSessionRuntime;
  initialUrl?: string;
  activate?: boolean;
  tabIdOverride?: string;
}): Promise<{ tab: LiveTabRuntime; record: CloudBrowserTabRecord }> {
  const maxTabs =
    input.runtime.policyOptions.maxTabsPerSession ?? DEFAULT_MAX_TABS_PER_SESSION;
  if (input.runtime.tabs.size >= maxTabs) {
    throw new Error(
      `Browser tab limit (${maxTabs}) reached for session '${input.runtime.browserSessionId}'. Close a tab first.`,
    );
  }

  let validatedUrl = "about:blank";
  if (input.initialUrl && input.initialUrl.trim() && input.initialUrl !== "about:blank") {
    const check = await validateBrowserNavigationUrl(
      input.initialUrl,
      input.runtime.policyOptions,
    );
    if (!check.ok || !check.normalizedUrl) {
      throw new Error(check.reason || "Blocked initial tab URL.");
    }
    validatedUrl = check.normalizedUrl;
  }

  input.runtime.creatingExplicitTabCount =
    (input.runtime.creatingExplicitTabCount ?? 0) + 1;
  let page: PlaywrightPageLike;
  try {
    page = await input.runtime.context.newPage();
  } finally {
    input.runtime.creatingExplicitTabCount = Math.max(
      0,
      (input.runtime.creatingExplicitTabCount ?? 1) - 1,
    );
  }
  const tabId =
    input.tabIdOverride && input.tabIdOverride.trim()
      ? input.tabIdOverride.trim()
      : `tab-${crypto.randomUUID().slice(0, 12)}`;
  const tabRuntime: LiveTabRuntime = {
    tabId,
    page,
    telemetry: createEmptyNetworkTelemetry(),
    history: [],
  };
  attachPageTelemetry(tabRuntime, input.runtime);
  input.runtime.tabs.set(tabId, tabRuntime);

  const activate = input.activate !== false || !input.runtime.activeTabId;
  if (activate) {
    input.runtime.activeTabId = tabId;
    await page.bringToFront().catch(() => undefined);
  }

  if (validatedUrl !== "about:blank") {
    await page.goto(validatedUrl, {
      waitUntil: "domcontentloaded",
      timeout: 20_000,
    });
  }

  const record = await syncTabRecord(input.runtime, tabId);
  await updateSessionRow(input.runtime.userId, input.runtime.browserSessionId, {
    activeTabId: input.runtime.activeTabId,
    lastUrl: record.url,
    lastTitle: record.title,
    lastActivityAt: new Date(),
  });

  return { tab: tabRuntime, record };
}

export async function registerPopupPageAsTab(
  runtime: LiveSessionRuntime,
  page: PlaywrightPageLike,
): Promise<LiveTabRuntime | null> {
  for (const existing of runtime.tabs.values()) {
    if (existing.page === page) {
      return existing;
    }
  }
  const maxTabs = runtime.policyOptions.maxTabsPerSession ?? DEFAULT_MAX_TABS_PER_SESSION;
  if (runtime.tabs.size >= maxTabs) {
    await page.close().catch(() => undefined);
    return null;
  }
  const tabId = `tab-${crypto.randomUUID().slice(0, 12)}`;
  const tabRuntime: LiveTabRuntime = {
    tabId,
    page,
    telemetry: createEmptyNetworkTelemetry(),
    history: [],
  };
  attachPageTelemetry(tabRuntime, runtime);
  runtime.tabs.set(tabId, tabRuntime);
  runtime.activeTabId = tabId;
  await syncTabRecord(runtime, tabId);
  return tabRuntime;
}

export async function switchBrowserTab(
  runtime: LiveSessionRuntime,
  tabId: string,
): Promise<CloudBrowserTabRecord> {
  const target = runtime.tabs.get(tabId);
  if (!target) {
    throw new Error(`Tab '${tabId}' was not found in browser session.`);
  }
  runtime.activeTabId = tabId;
  await target.page.bringToFront().catch(() => undefined);
  const record = await syncAllTabs(runtime);
  const active = record.find((t) => t.id === tabId);
  if (!active) {
    throw new Error(`Failed to activate tab '${tabId}'.`);
  }
  await updateSessionRow(runtime.userId, runtime.browserSessionId, {
    activeTabId: tabId,
    lastUrl: active.url,
    lastTitle: active.title,
    lastActivityAt: new Date(),
  });
  return active;
}

export async function closeBrowserTab(
  runtime: LiveSessionRuntime,
  tabId: string,
): Promise<{ closedTabId: string; remainingTabs: CloudBrowserTabRecord[]; activeTabId: string }> {
  const target = runtime.tabs.get(tabId);
  if (!target) {
    throw new Error(`Tab '${tabId}' was not found in browser session.`);
  }
  if (runtime.tabs.size <= 1) {
    throw new Error("Cannot close the last open tab in an active browser session.");
  }

  const currentUrl = redactUrlSecrets(target.page.url() || "about:blank");
  const currentTitle = await target.page.title().catch(() => "Closed Tab");
  await target.page.close().catch(() => undefined);
  runtime.tabs.delete(tabId);

  await upsertTabRow({
    id: tabId,
    browserSessionId: runtime.browserSessionId,
    userId: runtime.userId,
    tabIndex: 0,
    title: currentTitle,
    url: currentUrl,
    active: false,
    history: target.history,
    closedAt: new Date(),
  });

  if (runtime.activeTabId === tabId) {
    const nextTabId = [...runtime.tabs.keys()][0]!;
    runtime.activeTabId = nextTabId;
    const nextTab = runtime.tabs.get(nextTabId);
    await nextTab?.page.bringToFront().catch(() => undefined);
  }

  const remainingTabs = await syncAllTabs(runtime);
  const active = remainingTabs.find((t) => t.id === runtime.activeTabId);
  await updateSessionRow(runtime.userId, runtime.browserSessionId, {
    activeTabId: runtime.activeTabId,
    ...(active ? { lastUrl: active.url, lastTitle: active.title } : {}),
    lastActivityAt: new Date(),
  });

  return {
    closedTabId: tabId,
    remainingTabs,
    activeTabId: runtime.activeTabId,
  };
}

export async function syncTabRecord(
  runtime: LiveSessionRuntime,
  tabId: string,
): Promise<CloudBrowserTabRecord> {
  const tab = runtime.tabs.get(tabId);
  if (!tab) {
    throw new Error(`Tab '${tabId}' not found.`);
  }
  const orderedIds = [...runtime.tabs.keys()];
  const tabIndex = Math.max(0, orderedIds.indexOf(tabId));
  const rawUrl = tab.page.url() || "about:blank";
  const url = redactUrlSecrets(rawUrl);
  const title = scrubUntrustedBrowserText(
    await tab.page.title().catch(() => "Untitled"),
    200,
  ) || "Untitled";

  const lastEntry = tab.history[tab.history.length - 1];
  if (!lastEntry || lastEntry.url !== url) {
    tab.history.push({
      url,
      title,
      visitedAt: new Date().toISOString(),
    });
    if (tab.history.length > 25) {
      tab.history = tab.history.slice(-25);
    }
  } else if (lastEntry.title !== title) {
    lastEntry.title = title;
  }

  return upsertTabRow({
    id: tabId,
    browserSessionId: runtime.browserSessionId,
    userId: runtime.userId,
    tabIndex,
    title,
    url,
    active: runtime.activeTabId === tabId,
    history: tab.history,
  });
}

export async function syncAllTabs(
  runtime: LiveSessionRuntime,
): Promise<CloudBrowserTabRecord[]> {
  const records: CloudBrowserTabRecord[] = [];
  for (const tabId of runtime.tabs.keys()) {
    records.push(await syncTabRecord(runtime, tabId));
  }
  return records.sort((a, b) => a.tabIndex - b.tabIndex);
}

export async function getSessionTabsWithFallback(
  userId: string,
  browserSessionId: string,
  runtime: LiveSessionRuntime | null,
): Promise<CloudBrowserTabRecord[]> {
  if (runtime) {
    return syncAllTabs(runtime);
  }
  return listSessionTabs(userId, browserSessionId);
}
