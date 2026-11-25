import crypto from "node:crypto";
import {
  defaultDurableBrowserArtifactStore,
  type DurableBrowserArtifactStore,
} from "./browser-artifact-store";
import { collectDomIntelligence } from "./browser-dom-intelligence";
import type {
  LiveSessionRuntime,
  LiveTabRuntime,
  PlaywrightLocatorLike,
} from "./browser-lifecycle";
import { redactUrlSecrets, wrapUntrustedWebContent } from "./browser-policy";
import {
  persistObservationRecord,
  updateSessionRow,
} from "./browser-session-storage";
import type {
  BrowserObservationMode,
  BrowserObservationSnapshot,
  BrowserScreenshotArtifact,
  BrowserScreenshotTrigger,
} from "./browser-types";

const MAX_STORED_SCREENSHOTS = 80;
const CACHE_DEDUPE_WINDOW_MS = 4_000;
export const DEFAULT_MAX_OBSERVATION_AGE_MS = 30_000;

export class BrowserObservationStore {
  private readonly screenshots = new Map<string, BrowserScreenshotArtifact>();
  private readonly latestObservationByTab = new Map<
    string,
    { snapshot: BrowserObservationSnapshot; capturedAtMs: number }
  >();
  readonly artifactStore: DurableBrowserArtifactStore;

  constructor(artifactStore: DurableBrowserArtifactStore = defaultDurableBrowserArtifactStore) {
    this.artifactStore = artifactStore;
  }

  storeScreenshot(artifact: BrowserScreenshotArtifact): void {
    if (this.screenshots.size >= MAX_STORED_SCREENSHOTS) {
      const oldestKey = this.screenshots.keys().next().value;
      if (oldestKey) {
        this.screenshots.delete(oldestKey);
      }
    }
    this.screenshots.set(artifact.screenshotId, artifact);
  }

  async persistScreenshotDurable(
    artifact: BrowserScreenshotArtifact,
    ttlMs?: number,
    options?: { encrypt?: boolean; masterKeyOverride?: Buffer },
  ): Promise<BrowserScreenshotArtifact> {
    this.storeScreenshot(artifact);
    try {
      const buffer = Buffer.from(artifact.base64Data, "base64");
      const saved = await this.artifactStore.saveScreenshotArtifact({
        screenshotId: artifact.screenshotId,
        userId: artifact.userId,
        browserSessionId: artifact.browserSessionId,
        tabId: artifact.tabId,
        mimeType: artifact.mimeType,
        buffer,
        width: artifact.width,
        height: artifact.height,
        capturedAt: artifact.capturedAt,
        ttlMs,
        fullPage: artifact.fullPage,
        isElementScreenshot: artifact.isElementScreenshot,
        encrypt: options?.encrypt,
        masterKeyOverride: options?.masterKeyOverride,
      });
      const enriched: BrowserScreenshotArtifact = {
        ...artifact,
        storageBackend: saved.storageBackend,
        storageKey: saved.storageKey,
        sha256: saved.sha256,
      };
      this.screenshots.set(enriched.screenshotId, enriched);
      return enriched;
    } catch {
      return artifact;
    }
  }

  getScreenshotForUser(
    userId: string,
    screenshotId: string,
  ): BrowserScreenshotArtifact | null {
    const item = this.screenshots.get(screenshotId);
    if (!item || item.userId !== userId) {
      return null;
    }
    return item;
  }

  async loadScreenshotAsync(
    userId: string,
    screenshotId: string,
    browserSessionId?: string,
    fallbackStorageKey?: string,
    masterKeyOverride?: Buffer,
  ): Promise<BrowserScreenshotArtifact | null> {
    const cached = this.getScreenshotForUser(userId, screenshotId);
    if (cached && (!browserSessionId || cached.browserSessionId === browserSessionId)) {
      return cached;
    }
    const loaded = await this.artifactStore.loadByScreenshotId(
      userId,
      screenshotId,
      fallbackStorageKey,
      browserSessionId,
      masterKeyOverride,
    );
    if (!loaded) return null;
    const restored: BrowserScreenshotArtifact = {
      screenshotId,
      browserSessionId: browserSessionId ?? "",
      tabId: "",
      userId,
      mimeType: loaded.mimeType === "image/png" ? "image/png" : "image/jpeg",
      base64Data: loaded.buffer.toString("base64"),
      width: loaded.width ?? 1280,
      height: loaded.height ?? 800,
      byteLength: loaded.buffer.byteLength,
      capturedAt: loaded.capturedAt ?? new Date().toISOString(),
      fullPage: false,
      storageBackend: this.artifactStore.getBackend().name,
      storageKey: loaded.storageKey,
      sha256: crypto.createHash("sha256").update(loaded.buffer).digest("hex"),
    };
    this.storeScreenshot(restored);
    return restored;
  }

  getLatestObservationForTab(
    browserSessionId: string,
    tabId: string,
  ): BrowserObservationSnapshot | null {
    return (
      this.latestObservationByTab.get(`${browserSessionId}:${tabId}`)
        ?.snapshot ?? null
    );
  }

  setLatestObservationForTab(
    browserSessionId: string,
    tabId: string,
    snapshot: BrowserObservationSnapshot,
  ): void {
    this.latestObservationByTab.set(`${browserSessionId}:${tabId}`, {
      snapshot,
      capturedAtMs: Date.now(),
    });
  }

  clearSessionArtifacts(browserSessionId: string): void {
    for (const [id, art] of this.screenshots.entries()) {
      if (art.browserSessionId === browserSessionId) {
        this.screenshots.delete(id);
      }
    }
    for (const key of this.latestObservationByTab.keys()) {
      if (key.startsWith(`${browserSessionId}:`)) {
        this.latestObservationByTab.delete(key);
      }
    }
  }

  /**
   * Bounded observation compaction for long-running sessions:
   * retains only the newest `keepLatestScreenshots` in memory per session,
   * releasing old base64 buffers while leaving durable store entries intact.
   */
  compactSessionObservations(
    browserSessionId: string,
    keepLatestScreenshots = 4,
  ): {
    compactedCount: number;
    retainedCount: number;
    freedBytes: number;
  } {
    const keep = Math.max(1, keepLatestScreenshots);
    const matching: Array<[string, BrowserScreenshotArtifact]> = [];
    for (const [id, art] of this.screenshots.entries()) {
      if (art.browserSessionId === browserSessionId) {
        matching.push([id, art]);
      }
    }
    if (matching.length <= keep) {
      return {
        compactedCount: 0,
        retainedCount: matching.length,
        freedBytes: 0,
      };
    }

    const toDrop = matching.slice(0, matching.length - keep);
    let freedBytes = 0;
    for (const [id, art] of toDrop) {
      freedBytes += art.byteLength ?? 0;
      this.screenshots.delete(id);
    }
    return {
      compactedCount: toDrop.length,
      retainedCount: keep,
      freedBytes,
    };
  }

  getStoredScreenshotCount(browserSessionId?: string): number {
    if (!browserSessionId) return this.screenshots.size;
    let count = 0;
    for (const art of this.screenshots.values()) {
      if (art.browserSessionId === browserSessionId) count += 1;
    }
    return count;
  }

  async deleteDurableSessionArtifacts(
    userId: string,
    browserSessionId: string,
  ): Promise<number> {
    this.clearSessionArtifacts(browserSessionId);
    return this.artifactStore.deleteForSession(userId, browserSessionId);
  }
}

export function readImageDimensionsFromBuffer(
  buf: Buffer,
  mimeType: "image/jpeg" | "image/png",
): { width: number; height: number } | null {
  if (!buf || buf.byteLength < 24) return null;
  if (mimeType === "image/png") {
    // PNG IHDR chunk starts at byte 16 (width uint32 BE, height uint32 BE)
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      const width = buf.readUInt32BE(16);
      const height = buf.readUInt32BE(20);
      if (width > 0 && height > 0) return { width, height };
    }
    return null;
  }

  // JPEG SOF0/SOF1/SOF2 marker scan (0xFF 0xC0..0xC3)
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buf.byteLength) {
      if (buf[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const marker = buf[offset + 1]!;
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2;
        continue;
      }
      const segLen = buf.readUInt16BE(offset + 2);
      if (marker >= 0xc0 && marker <= 0xc3) {
        const height = buf.readUInt16BE(offset + 5);
        const width = buf.readUInt16BE(offset + 7);
        if (width > 0 && height > 0) return { width, height };
        return null;
      }
      if (segLen < 2) break;
      offset += 2 + segLen;
    }
  }
  return null;
}

export interface ScreenshotVisualDiffResult {
  compared: boolean;
  visualChanged: boolean;
  diffRatio: number;
  beforeSha256?: string;
  afterSha256?: string;
}

/**
 * Compares before/after screenshot buffers (bytes/SHA-256 + strided byte sampling)
 * to produce objective visual state-transition evidence alongside DOM diffs.
 */
export function compareScreenshotBuffers(
  before?: BrowserScreenshotArtifact | Buffer | null,
  after?: BrowserScreenshotArtifact | Buffer | null,
): ScreenshotVisualDiffResult {
  const beforeBuf = !before
    ? null
    : Buffer.isBuffer(before)
      ? before
      : Buffer.from(before.base64Data, "base64");
  const afterBuf = !after
    ? null
    : Buffer.isBuffer(after)
      ? after
      : Buffer.from(after.base64Data, "base64");

  if (!beforeBuf || !afterBuf || beforeBuf.byteLength === 0 || afterBuf.byteLength === 0) {
    return {
      compared: false,
      visualChanged: false,
      diffRatio: 0,
    };
  }

  const beforeSha = crypto.createHash("sha256").update(beforeBuf).digest("hex");
  const afterSha = crypto.createHash("sha256").update(afterBuf).digest("hex");
  if (beforeSha === afterSha) {
    return {
      compared: true,
      visualChanged: false,
      diffRatio: 0,
      beforeSha256: beforeSha,
      afterSha256: afterSha,
    };
  }

  const minLen = Math.min(beforeBuf.byteLength, afterBuf.byteLength);
  const maxLen = Math.max(beforeBuf.byteLength, afterBuf.byteLength);
  const sampleTarget = Math.min(4096, minLen);
  const stride = Math.max(1, Math.floor(minLen / Math.max(1, sampleTarget)));
  let sampled = 0;
  let diffs = 0;
  for (let i = 0; i < minLen; i += stride) {
    sampled += 1;
    if (Math.abs(beforeBuf[i]! - afterBuf[i]!) > 3) {
      diffs += 1;
    }
  }
  const lenDeltaRatio = maxLen > 0 ? Math.abs(afterBuf.byteLength - beforeBuf.byteLength) / maxLen : 0;
  const byteDiffRatio = sampled > 0 ? diffs / sampled : 0;
  const diffRatio = Number(
    Math.min(1, Math.max(0.001, byteDiffRatio * 0.7 + lenDeltaRatio * 0.3)).toFixed(4),
  );

  return {
    compared: true,
    visualChanged: true,
    diffRatio,
    beforeSha256: beforeSha,
    afterSha256: afterSha,
  };
}

export function isObservationFresh(
  snapshot: BrowserObservationSnapshot | null | undefined,
  maxAgeMs = DEFAULT_MAX_OBSERVATION_AGE_MS,
): boolean {
  if (!snapshot) return false;
  const capturedMs = Date.parse(snapshot.capturedAt);
  if (!Number.isFinite(capturedMs)) return false;
  return Date.now() - capturedMs <= Math.max(250, maxAgeMs);
}

export function computeDomContentHash(input: {
  url: string;
  title: string;
  scroll: { x: number; y: number };
  visibleTextExcerpt: string;
  interactiveSignature: string;
}): string {
  return crypto
    .createHash("sha256")
    .update(
      `${input.url}|${input.title}|${input.scroll.x},${input.scroll.y}|${input.visibleTextExcerpt.slice(0, 1200)}|${input.interactiveSignature}`,
      "utf8",
    )
    .digest("hex")
    .slice(0, 24);
}

export function shouldCaptureAdaptiveScreenshot(input: {
  observationMode: BrowserObservationMode;
  requestedTrigger?: BrowserScreenshotTrigger;
  forceScreenshot?: boolean;
  fullPageScreenshot?: boolean;
  elementLocator?: PlaywrightLocatorLike;
  allowScreenshotCapture?: boolean;
  dom: Awaited<ReturnType<typeof collectDomIntelligence>>;
}): { capture: boolean; trigger: BrowserScreenshotTrigger } {
  if (input.allowScreenshotCapture === false || input.observationMode === "dom_only") {
    return { capture: false, trigger: "skipped_dom_sufficient" };
  }
  if (input.observationMode === "full_visual") {
    return {
      capture: true,
      trigger: input.requestedTrigger ?? "explicit",
    };
  }
  if (input.forceScreenshot || input.fullPageScreenshot || input.elementLocator) {
    return {
      capture: true,
      trigger: input.requestedTrigger ?? "explicit",
    };
  }
  if (
    input.requestedTrigger === "visual_grounding" ||
    input.requestedTrigger === "handoff_inspection" ||
    input.requestedTrigger === "verification" ||
    input.requestedTrigger === "ambiguity" ||
    input.requestedTrigger === "explicit"
  ) {
    return { capture: true, trigger: input.requestedTrigger };
  }
  if (
    input.dom.signals.captchaDetected ||
    input.dom.signals.mfaDetected ||
    input.dom.signals.loginWallDetected
  ) {
    return { capture: true, trigger: "handoff_inspection" };
  }
  if (
    input.dom.interactiveElements.length === 0 &&
    input.dom.visibleTextExcerpt.trim().length > 0
  ) {
    return { capture: true, trigger: "ambiguity" };
  }
  return { capture: false, trigger: "skipped_dom_sufficient" };
}

export async function captureThreeLayerObservation(input: {
  runtime: LiveSessionRuntime;
  tab?: LiveTabRuntime;
  store: BrowserObservationStore;
  forceFresh?: boolean;
  forceScreenshot?: boolean;
  fullPageScreenshot?: boolean;
  elementLocator?: PlaywrightLocatorLike;
  imageFormat?: "jpeg" | "png";
  persist?: boolean;
  observationMode?: BrowserObservationMode;
  screenshotTrigger?: BrowserScreenshotTrigger;
  allowScreenshotCapture?: boolean;
  screenshotTtlMs?: number;
  encryptEvidence?: boolean;
  masterKeyOverride?: Buffer;
  onScreenshotBudgetCheck?: (estimatedBytes: number) => Promise<boolean> | boolean;
  onScreenshotCaptured?: (artifact: BrowserScreenshotArtifact) => Promise<void> | void;
}): Promise<{
  observation: BrowserObservationSnapshot;
  screenshot?: BrowserScreenshotArtifact;
}> {
  const tab =
    input.tab ?? input.runtime.tabs.get(input.runtime.activeTabId);
  if (!tab) {
    throw new Error("No active browser tab available for observation.");
  }

  const observationMode: BrowserObservationMode = input.observationMode ?? "adaptive";
  const dom = await collectDomIntelligence(tab.page);
  const interactiveSignature = dom.interactiveElements
    .slice(0, 25)
    .map(
      (e) =>
        `${e.role}:${e.accessibleName}:${e.disabled ? 1 : 0}:${e.boundingBox.x},${e.boundingBox.y}`,
    )
    .join(";");
  const contentHash = computeDomContentHash({
    url: dom.url,
    title: dom.title,
    scroll: dom.scroll,
    visibleTextExcerpt: dom.visibleTextExcerpt,
    interactiveSignature,
  });

  const decision = shouldCaptureAdaptiveScreenshot({
    observationMode,
    requestedTrigger: input.screenshotTrigger,
    forceScreenshot: input.forceScreenshot,
    fullPageScreenshot: input.fullPageScreenshot,
    elementLocator: input.elementLocator,
    allowScreenshotCapture: input.allowScreenshotCapture,
    dom,
  });

  const cachedEntry = input.store.getLatestObservationForTab(
    input.runtime.browserSessionId,
    tab.tabId,
  );
  if (
    !input.forceFresh &&
    !input.forceScreenshot &&
    !input.fullPageScreenshot &&
    !input.elementLocator &&
    cachedEntry &&
    cachedEntry.contentHash === contentHash &&
    Date.now() - Date.parse(cachedEntry.capturedAt) < CACHE_DEDUPE_WINDOW_MS &&
    (!decision.capture || Boolean(cachedEntry.screenshotId))
  ) {
    const cachedScreenshot = cachedEntry.screenshotId
      ? ((await input.store.loadScreenshotAsync(
          input.runtime.userId,
          cachedEntry.screenshotId,
          input.runtime.browserSessionId,
          cachedEntry.storageKey,
        )) ?? undefined)
      : undefined;
    return {
      observation: {
        ...cachedEntry,
        cached: true,
        network: structuredClone(tab.telemetry),
      },
      screenshot: cachedScreenshot,
    };
  }

  let shouldCapture = decision.capture;
  let trigger = decision.trigger;
  if (shouldCapture && input.onScreenshotBudgetCheck) {
    const allowed = await input.onScreenshotBudgetCheck(120_000);
    if (!allowed) {
      shouldCapture = false;
      trigger = "budget_skipped";
    }
  }

  const nowIso = new Date().toISOString();
  let screenshot: BrowserScreenshotArtifact | undefined;

  if (shouldCapture) {
    const format = input.imageFormat === "png" ? "png" : "jpeg";
    const mimeType: "image/jpeg" | "image/png" =
      format === "png" ? "image/png" : "image/jpeg";
    let isElementScreenshot = false;
    let buffer: Buffer;

    if (
      input.elementLocator &&
      typeof input.elementLocator.screenshot === "function"
    ) {
      try {
        buffer = await input.elementLocator.screenshot({
          type: format,
          ...(format === "jpeg" ? { quality: 75 } : {}),
          timeout: 6000,
        });
        isElementScreenshot = true;
      } catch {
        buffer = await tab.page.screenshot({
          type: format,
          ...(format === "jpeg" ? { quality: 75 } : {}),
          fullPage: Boolean(input.fullPageScreenshot),
        });
      }
    } else {
      buffer = await tab.page.screenshot({
        type: format,
        ...(format === "jpeg" ? { quality: 75 } : {}),
        fullPage: Boolean(input.fullPageScreenshot),
      });
    }

    // Adaptive image compression cap so screenshots stay safely under 900KB
    if (format === "jpeg" && buffer.byteLength > 900_000 && !isElementScreenshot) {
      for (const q of [55, 40]) {
        const compressed = await tab.page
          .screenshot({
            type: "jpeg",
            quality: q,
            fullPage: q === 40 ? false : Boolean(input.fullPageScreenshot),
          })
          .catch(() => null);
        if (compressed && compressed.byteLength < buffer.byteLength) {
          buffer = compressed;
          if (buffer.byteLength <= 900_000) break;
        }
      }
    }

    const parsedDims = readImageDimensionsFromBuffer(buffer, mimeType);
    const screenshotId = `shot-${crypto.randomUUID().slice(0, 12)}`;
    const draftArtifact: BrowserScreenshotArtifact = {
      screenshotId,
      browserSessionId: input.runtime.browserSessionId,
      tabId: tab.tabId,
      userId: input.runtime.userId,
      mimeType,
      base64Data: buffer.toString("base64"),
      width: parsedDims?.width ?? dom.viewport.width,
      height: parsedDims?.height ?? dom.viewport.height,
      byteLength: buffer.byteLength,
      capturedAt: nowIso,
      fullPage: Boolean(input.fullPageScreenshot),
      ...(isElementScreenshot ? { isElementScreenshot: true } : {}),
    };
    screenshot = await input.store.persistScreenshotDurable(
      draftArtifact,
      input.screenshotTtlMs,
      {
        encrypt: input.encryptEvidence ?? input.runtime.policyOptions.encryptEvidence,
        masterKeyOverride:
          input.masterKeyOverride ??
          input.runtime.policyOptions.evidenceMasterKeyOverride,
      },
    );
    if (input.onScreenshotCaptured) {
      await input.onScreenshotCaptured(screenshot);
    }
  }

  const untrustedPageContext = wrapUntrustedWebContent({
    url: dom.url,
    title: dom.title,
    visibleTextExcerpt: dom.visibleTextExcerpt,
    headings: dom.headings,
    formErrors: dom.formValidationErrors,
  });

  const ocrTextParts = [
    ...dom.headings,
    dom.visibleTextExcerpt,
    ...dom.interactiveElements
      .slice(0, 20)
      .map((e) => e.accessibleName || e.text || "")
      .filter(Boolean),
  ]
    .join(" ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 1200);

  const snapshot: BrowserObservationSnapshot = {
    observationId: `obs-${crypto.randomUUID().slice(0, 12)}`,
    browserSessionId: input.runtime.browserSessionId,
    tabId: tab.tabId,
    url: redactUrlSecrets(dom.url),
    title: dom.title,
    viewport: dom.viewport,
    scroll: dom.scroll,
    screenshotId: screenshot?.screenshotId ?? null,
    ...(screenshot
      ? {
          screenshotMimeType: screenshot.mimeType,
          screenshotByteLength: screenshot.byteLength,
          storageBackend: screenshot.storageBackend,
          storageKey: screenshot.storageKey,
          sha256: screenshot.sha256,
        }
      : {}),
    screenshotTrigger: trigger,
    observationMode,
    screenshotCaptured: Boolean(screenshot),
    contentHash,
    cached: false,
    capturedAt: nowIso,
    dom,
    network: structuredClone(tab.telemetry),
    ocrTextExcerpt: ocrTextParts,
    untrustedPageContext,
  };

  input.store.setLatestObservationForTab(
    input.runtime.browserSessionId,
    tab.tabId,
    snapshot,
  );

  if (input.persist !== false) {
    await persistObservationRecord({
      userId: input.runtime.userId,
      snapshot,
    });
    await updateSessionRow(input.runtime.userId, input.runtime.browserSessionId, {
      lastUrl: snapshot.url,
      lastTitle: snapshot.title,
      ...(screenshot ? { lastScreenshotId: screenshot.screenshotId } : {}),
      lastActivityAt: new Date(),
    });
  }

  return { observation: snapshot, screenshot };
}

export function compareObservationSnapshots(
  before: BrowserObservationSnapshot | null,
  after: BrowserObservationSnapshot,
): {
  urlChanged: boolean;
  domChanged: boolean;
  titleChanged: boolean;
  newValidationErrors: string[];
  newConsoleErrorsCount: number;
  newHttpErrorsCount: number;
} {
  if (!before) {
    return {
      urlChanged: true,
      domChanged: true,
      titleChanged: true,
      newValidationErrors: after.dom.formValidationErrors,
      newConsoleErrorsCount: after.network.consoleErrors.length,
      newHttpErrorsCount: after.network.httpErrorCount,
    };
  }
  const beforeErrors = new Set(before.dom.formValidationErrors);
  return {
    urlChanged: before.url !== after.url,
    domChanged: before.contentHash !== after.contentHash,
    titleChanged: before.title !== after.title,
    newValidationErrors: after.dom.formValidationErrors.filter(
      (e) => !beforeErrors.has(e),
    ),
    newConsoleErrorsCount: Math.max(
      0,
      after.network.consoleErrors.length - before.network.consoleErrors.length,
    ),
    newHttpErrorsCount: Math.max(
      0,
      after.network.httpErrorCount - before.network.httpErrorCount,
    ),
  };
}

export interface UnexpectedPageStateReport {
  detected: boolean;
  reasons: string[];
  overlayDetected: boolean;
  unexpectedNavigation: boolean;
  loadingStalled: boolean;
}

export function detectUnexpectedPageState(input: {
  before?: BrowserObservationSnapshot | null;
  after: BrowserObservationSnapshot;
  expectedUrlPrefix?: string;
  allowUrlChange?: boolean;
}): UnexpectedPageStateReport {
  const reasons: string[] = [];
  const afterText = (input.after.dom.visibleTextExcerpt || "").toLowerCase();

  const overlayKeywords = [
    "cookie consent",
    "accept cookies",
    "subscribe to continue",
    "verify you are human",
    "session expired",
    "please sign in again",
  ];
  const dialogCount = input.after.dom.interactiveElements.filter(
    (e) =>
      e.role === "dialog" ||
      /dismiss|close modal|accept all|reject all/i.test(e.accessibleName || e.text || ""),
  ).length;
  const obscuredFraction =
    input.after.dom.interactiveElements.length > 0
      ? input.after.dom.interactiveElements.filter((e) => e.obscured).length /
        input.after.dom.interactiveElements.length
      : 0;
  const overlayDetected =
    dialogCount > 0 ||
    obscuredFraction >= 0.45 ||
    overlayKeywords.some((kw) => afterText.includes(kw));
  if (overlayDetected) {
    reasons.push("Blocking modal, dialog, or obscured viewport overlay detected.");
  }

  let unexpectedNavigation = false;
  if (input.expectedUrlPrefix) {
    const normalizedExpected = input.expectedUrlPrefix.trim().toLowerCase();
    if (
      normalizedExpected &&
      !input.after.url.toLowerCase().startsWith(normalizedExpected)
    ) {
      unexpectedNavigation = true;
      reasons.push(
        `Unexpected navigation: page moved to '${input.after.url}' outside expected '${input.expectedUrlPrefix}'.`,
      );
    }
  } else if (
    input.before &&
    input.allowUrlChange === false &&
    input.before.url !== input.after.url
  ) {
    unexpectedNavigation = true;
    reasons.push(
      `Unexpected URL transition from '${input.before.url}' to '${input.after.url}'.`,
    );
  }

  const loadingStalled =
    Boolean(input.after.network.isLikelyLoading) &&
    input.after.dom.visibleTextExcerpt.trim().length < 20;
  if (loadingStalled) {
    reasons.push("Page appears still loading with minimal rendered content.");
  }

  if (
    typeof input.after.network.mainDocumentStatus === "number" &&
    input.after.network.mainDocumentStatus >= 400
  ) {
    reasons.push(
      `HTTP error status ${input.after.network.mainDocumentStatus} on active document.`,
    );
  }

  return {
    detected: reasons.length > 0,
    reasons,
    overlayDetected,
    unexpectedNavigation,
    loadingStalled,
  };
}

export interface StructuredResearchSnapshot {
  url: string;
  title: string;
  capturedAt: string;
  contentHash: string;
  headings: string[];
  links: Array<{ text: string; href: string }>;
  facts: Array<{ key: string; value: string }>;
  datesDetected: string[];
  pricesOrMetrics: string[];
  excerpt: string;
}

export function extractStructuredResearchSnapshot(
  observation: BrowserObservationSnapshot,
  maxLinks = 20,
): StructuredResearchSnapshot {
  const seenHref = new Set<string>();
  const links: Array<{ text: string; href: string }> = [];

  for (const item of observation.dom.navItems ?? []) {
    if (item.href && !seenHref.has(item.href)) {
      seenHref.add(item.href);
      links.push({ text: (item.text || "").slice(0, 120), href: item.href });
    }
    if (links.length >= maxLinks) break;
  }
  if (links.length < maxLinks) {
    for (const el of observation.dom.interactiveElements ?? []) {
      if (el.href && !seenHref.has(el.href)) {
        seenHref.add(el.href);
        links.push({
          text: (el.accessibleName || el.text || el.href).slice(0, 120),
          href: el.href,
        });
      }
      if (links.length >= maxLinks) break;
    }
  }

  const text = observation.dom.visibleTextExcerpt || "";
  const datesDetected = Array.from(
    new Set(
      text.match(
        /\b(?:20\d{2}[-/](?:0?[1-9]|1[0-2])(?:[-/](?:0?[1-9]|[12]\d|3[01]))?|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},?\s+20\d{2}|20\d{2})\b/gi,
      ) ?? [],
    ),
  ).slice(0, 12);

  const pricesOrMetrics = Array.from(
    new Set(
      text.match(
        /(?:\$\s?\d+(?:,\d{3})*(?:\.\d+)?|\b\d+(?:\.\d+)?%|\bv\d+\.\d+(?:\.\d+)?\b)/gi,
      ) ?? [],
    ),
  ).slice(0, 16);

  const facts: Array<{ key: string; value: string }> = [];
  for (const line of text.split(/\r?\n|•|\|/)) {
    const colon = line.indexOf(":");
    if (colon > 1 && colon < 48) {
      const k = line.slice(0, colon).trim();
      const v = line.slice(colon + 1).trim();
      if (k && v && v.length <= 160) {
        facts.push({ key: k, value: v });
      }
    }
    if (facts.length >= 20) break;
  }

  return {
    url: observation.url,
    title: observation.title,
    capturedAt: observation.capturedAt,
    contentHash: observation.contentHash,
    headings: (observation.dom.headings ?? []).slice(0, 16),
    links,
    facts,
    datesDetected,
    pricesOrMetrics,
    excerpt: text.slice(0, 1600),
  };
}

