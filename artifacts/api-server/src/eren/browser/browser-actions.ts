import crypto from "node:crypto";
import type {
  LiveSessionRuntime,
  LiveTabRuntime,
  PlaywrightLocatorLike,
  PlaywrightPageLike,
} from "./browser-lifecycle";
import {
  BrowserObservationStore,
  captureThreeLayerObservation,
  detectUnexpectedPageState,
  isObservationFresh,
} from "./browser-observation";
import {
  classifyConsequentialBrowserAction,
  detectHumanHandoffCondition,
  extractConsequentialApprovalDetails,
  redactUrlSecrets,
  validateBrowserNavigationUrl,
} from "./browser-policy";
import {
  attemptBoundedBrowserRecovery,
  classifyBrowserFailure,
} from "./browser-recovery";
import {
  persistEncryptedStorageStateForSession,
  updateSessionRow,
} from "./browser-session-storage";
import {
  closeBrowserTab,
  createBrowserTab,
  switchBrowserTab,
  syncAllTabs,
} from "./browser-tab-manager";
import type {
  BrowserActionRequest,
  BrowserActionResult,
  BrowserApprovalGatePayload,
  BrowserFailureClassification,
  BrowserHandoffPayload,
  BrowserObservationSnapshot,
  BrowserOverlayState,
  BrowserRecoveryAttempt,
  BrowserScreenshotArtifact,
  BrowserTracePayload,
  DomInteractiveElement,
  GroundedElementResolution,
} from "./browser-types";
import { verifyBrowserActionOutcome } from "./browser-verification";
import {
  matchDomElementDeterministically,
  resolveElementTarget,
  type VisionModelRunner,
} from "./browser-visual-grounding";

function buildPlaywrightLocator(
  page: PlaywrightPageLike,
  element?: DomInteractiveElement,
  explicitSelector?: string,
): PlaywrightLocatorLike {
  if (explicitSelector && explicitSelector.trim()) {
    return page.locator(explicitSelector.trim()).first();
  }
  if (!element) {
    throw new Error("Neither resolved element nor explicit selector provided.");
  }
  if (element.testId) {
    return page.getByTestId(element.testId).first();
  }
  if (element.label) {
    return page.getByLabel(element.label, { exact: false }).first();
  }
  if (
    element.accessibleName &&
    element.role &&
    element.role !== "generic"
  ) {
    return page
      .getByRole(element.role, {
        name: element.accessibleName,
        exact: false,
      })
      .first();
  }
  if (element.placeholder) {
    return page.getByPlaceholder(element.placeholder, { exact: false }).first();
  }
  if (element.text) {
    return page.getByText(element.text, { exact: false }).first();
  }
  return page.locator(element.selectorHint).first();
}

function makeTrace(input: {
  browserSessionId: string;
  url: string;
  tabId: string;
  tabTitle: string;
  actionType: BrowserActionRequest["action"];
  targetDescription: string;
  status: BrowserTracePayload["status"];
  durationMs: number;
  verificationStatus: BrowserTracePayload["verificationStatus"];
  screenshotId: string | null;
  modelUsed?: string;
  confidence?: number;
  error?: string;
}): BrowserTracePayload {
  return {
    browserSessionId: input.browserSessionId,
    url: redactUrlSecrets(input.url),
    tabId: input.tabId,
    tabTitle: input.tabTitle,
    actionType: input.actionType,
    targetDescription: input.targetDescription,
    status: input.status,
    durationMs: input.durationMs,
    verificationStatus: input.verificationStatus,
    screenshotId: input.screenshotId,
    ...(input.modelUsed ? { modelUsed: input.modelUsed } : {}),
    ...(typeof input.confidence === "number"
      ? { confidence: input.confidence }
      : {}),
    ...(input.error ? { error: input.error } : {}),
  };
}

export async function executeBrowserAction(input: {
  runtime: LiveSessionRuntime;
  request: BrowserActionRequest;
  store: BrowserObservationStore;
  sessionMetadata: Record<string, unknown>;
  pendingApproval?: BrowserApprovalGatePayload | null;
  masterKeyOverride?: Buffer;
  visionRunner?: VisionModelRunner;
  isFixture?: boolean;
  onScreenshotBudgetCheck?: (estimatedBytes: number) => Promise<boolean> | boolean;
  onScreenshotCaptured?: (artifact: BrowserScreenshotArtifact) => Promise<void> | void;
}): Promise<BrowserActionResult> {
  const startedAt = Date.now();
  const { runtime, request, store } = input;
  if (request.signal?.aborted) {
    throw new DOMException("Cloud Browser action aborted.", "AbortError");
  }
  runtime.lastActivityAtMs = Date.now();

  let tab: LiveTabRuntime | undefined = request.tabId
    ? runtime.tabs.get(request.tabId)
    : runtime.tabs.get(runtime.activeTabId);

  if (!tab) {
    const firstKey = runtime.tabs.keys().next().value;
    if (firstKey) {
      tab = runtime.tabs.get(firstKey);
      runtime.activeTabId = firstKey;
    }
  }
  if (!tab) {
    throw new Error("No open tabs exist in this Cloud Browser session.");
  }

  const persistCookies = async () => {
    const state = await runtime.context.storageState().catch(() => null);
    if (state) {
      await persistEncryptedStorageStateForSession({
        userId: runtime.userId,
        browserSessionId: runtime.browserSessionId,
        storageState: state,
        masterKeyOverride: input.masterKeyOverride,
      }).catch(() => undefined);
    }
  };

  // Tab management operations
  if (request.action === "tab_open") {
    const created = await createBrowserTab({
      runtime,
      initialUrl: request.url,
      activate: true,
    });
    const captured = await captureThreeLayerObservation({
      runtime,
      tab: created.tab,
      store,
      forceFresh: true,
    });
    await persistCookies();
    const verification = verifyBrowserActionOutcome({
      request,
      beforeObservation: null,
      afterObservation: captured.observation,
      actionSucceeded: true,
      isFixture: input.isFixture,
    });
    const trace = makeTrace({
      browserSessionId: runtime.browserSessionId,
      url: captured.observation.url,
      tabId: created.tab.tabId,
      tabTitle: captured.observation.title || created.record.title,
      actionType: "tab_open",
      targetDescription: request.url ? redactUrlSecrets(request.url) : "New Tab",
      status: "completed",
      durationMs: Date.now() - startedAt,
      verificationStatus: verification.status,
      screenshotId: captured.observation.screenshotId,
    });
    const navOverlay: Partial<BrowserOverlayState> = {
      viewport: captured.observation.viewport,
      activeTabId: created.tab.tabId,
      navigation: {
        url: captured.observation.url,
        title: captured.observation.title,
        transitionType: "tab_open",
        timestamp: new Date().toISOString(),
      },
      activeInputElement: captured.observation.dom.activeInputElement ?? null,
    };
    return {
      ok: true,
      status: "completed",
      browserSessionId: runtime.browserSessionId,
      tabId: created.tab.tabId,
      tabTitle: captured.observation.title,
      url: captured.observation.url,
      actionType: "tab_open",
      targetDescription: trace.targetDescription,
      durationMs: trace.durationMs,
      observation: captured.observation,
      verification,
      overlay: navOverlay,
      trace,
    };
  }

  if (request.action === "tab_switch") {
    if (!request.tabId) {
      throw new Error("tabId is required for tab_switch.");
    }
    const switched = await switchBrowserTab(runtime, request.tabId);
    const nextTab = runtime.tabs.get(switched.id)!;
    const captured = await captureThreeLayerObservation({
      runtime,
      tab: nextTab,
      store,
      forceFresh: true,
    });
    const verification = verifyBrowserActionOutcome({
      request,
      beforeObservation: null,
      afterObservation: captured.observation,
      actionSucceeded: true,
      isFixture: input.isFixture,
    });
    const trace = makeTrace({
      browserSessionId: runtime.browserSessionId,
      url: captured.observation.url,
      tabId: switched.id,
      tabTitle: captured.observation.title || switched.title,
      actionType: "tab_switch",
      targetDescription: `Tab ${switched.tabIndex + 1} (${switched.title})`,
      status: "completed",
      durationMs: Date.now() - startedAt,
      verificationStatus: verification.status,
      screenshotId: captured.observation.screenshotId,
    });
    const switchOverlay: Partial<BrowserOverlayState> = {
      viewport: captured.observation.viewport,
      activeTabId: switched.id,
      navigation: {
        url: captured.observation.url,
        title: captured.observation.title,
        transitionType: "tab_switch",
        timestamp: new Date().toISOString(),
      },
      activeInputElement: captured.observation.dom.activeInputElement ?? null,
    };
    return {
      ok: true,
      status: "completed",
      browserSessionId: runtime.browserSessionId,
      tabId: switched.id,
      tabTitle: captured.observation.title,
      url: captured.observation.url,
      actionType: "tab_switch",
      targetDescription: trace.targetDescription,
      durationMs: trace.durationMs,
      observation: captured.observation,
      verification,
      overlay: switchOverlay,
      trace,
    };
  }

  if (request.action === "tab_close") {
    const targetTabId = request.tabId ?? runtime.activeTabId;
    const closed = await closeBrowserTab(runtime, targetTabId);
    const activeTab = runtime.tabs.get(closed.activeTabId)!;
    const captured = await captureThreeLayerObservation({
      runtime,
      tab: activeTab,
      store,
      forceFresh: true,
    });
    await persistCookies();
    const verification = verifyBrowserActionOutcome({
      request,
      beforeObservation: null,
      afterObservation: captured.observation,
      actionSucceeded: true,
      isFixture: input.isFixture,
    });
    const trace = makeTrace({
      browserSessionId: runtime.browserSessionId,
      url: captured.observation.url,
      tabId: closed.activeTabId,
      tabTitle: captured.observation.title,
      actionType: "tab_close",
      targetDescription: `Closed tab ${targetTabId}`,
      status: "completed",
      durationMs: Date.now() - startedAt,
      verificationStatus: verification.status,
      screenshotId: captured.observation.screenshotId,
    });
    return {
      ok: true,
      status: "completed",
      browserSessionId: runtime.browserSessionId,
      tabId: closed.activeTabId,
      tabTitle: captured.observation.title,
      url: captured.observation.url,
      actionType: "tab_close",
      targetDescription: trace.targetDescription,
      durationMs: trace.durationMs,
      observation: captured.observation,
      verification,
      overlay: {
        viewport: captured.observation.viewport,
        activeTabId: closed.activeTabId,
        navigation: {
          url: captured.observation.url,
          title: captured.observation.title,
          transitionType: "tab_switch",
          timestamp: new Date().toISOString(),
        },
        activeInputElement: captured.observation.dom.activeInputElement ?? null,
      },
      trace,
    };
  }

  const cachedBefore = store.getLatestObservationForTab(
    runtime.browserSessionId,
    tab.tabId,
  );
  const beforeObservationFresh = isObservationFresh(
    cachedBefore,
    request.maxObservationAgeMs,
  );
  const hasStalePrecondition = Boolean(
    request.expectedObservationId ||
      request.expectedContentHash ||
      request.expectedViewport ||
      request.expectedScroll,
  );
  const needsBeforeScreenshot =
    request.observationMode === "full_visual" ||
    Boolean(request.verify?.requireVisualChange);
  const missingNeededScreenshot =
    needsBeforeScreenshot && !cachedBefore?.screenshotId;
  const beforeObservation =
    cachedBefore &&
    beforeObservationFresh &&
    !hasStalePrecondition &&
    !missingNeededScreenshot
      ? cachedBefore
      : (
          await captureThreeLayerObservation({
            runtime,
            tab,
            store,
            persist: false,
            forceFresh:
              (!beforeObservationFresh && !hasStalePrecondition) ||
              missingNeededScreenshot,
            forceScreenshot: missingNeededScreenshot,
            observationMode: request.observationMode,
            screenshotTrigger: request.screenshotTrigger,
            allowScreenshotCapture: request.allowScreenshotCapture,
            onScreenshotBudgetCheck: input.onScreenshotBudgetCheck,
            onScreenshotCaptured: input.onScreenshotCaptured,
          })
        ).observation;

  if (hasStalePrecondition) {
    let staleReason: string | null = null;
    if (
      request.expectedObservationId &&
      beforeObservation.observationId !== request.expectedObservationId
    ) {
      staleReason = `Stale observation rejected: expected observationId '${request.expectedObservationId}', got '${beforeObservation.observationId}'.`;
    } else if (
      request.expectedContentHash &&
      beforeObservation.contentHash !== request.expectedContentHash
    ) {
      staleReason = `Stale observation rejected: expected contentHash '${request.expectedContentHash}', got '${beforeObservation.contentHash}'.`;
    } else if (
      request.expectedViewport &&
      (beforeObservation.viewport.width !== request.expectedViewport.width ||
        beforeObservation.viewport.height !== request.expectedViewport.height)
    ) {
      staleReason = `Stale viewport rejected: expected ${request.expectedViewport.width}x${request.expectedViewport.height}, got ${beforeObservation.viewport.width}x${beforeObservation.viewport.height}.`;
    } else if (
      request.expectedScroll &&
      (beforeObservation.scroll.x !== request.expectedScroll.x ||
        beforeObservation.scroll.y !== request.expectedScroll.y)
    ) {
      staleReason = `Stale scroll position rejected: expected (${request.expectedScroll.x}, ${request.expectedScroll.y}), got (${beforeObservation.scroll.x}, ${beforeObservation.scroll.y}).`;
    }
    if (staleReason) {
      const trace = makeTrace({
        browserSessionId: runtime.browserSessionId,
        url: beforeObservation.url,
        tabId: tab.tabId,
        tabTitle: beforeObservation.title,
        actionType: request.action,
        targetDescription: request.target || request.selector || request.action,
        status: "failed",
        durationMs: Date.now() - startedAt,
        verificationStatus: "NOT_VERIFIED",
        screenshotId: beforeObservation.screenshotId,
        error: staleReason,
      });
      return {
        ok: false,
        status: "failed",
        browserSessionId: runtime.browserSessionId,
        tabId: tab.tabId,
        tabTitle: beforeObservation.title,
        url: beforeObservation.url,
        actionType: request.action,
        targetDescription: trace.targetDescription,
        durationMs: trace.durationMs,
        observation: beforeObservation,
        verification: {
          status: "NOT_VERIFIED",
          verified: false,
          reason: staleReason,
          checks: [
            { name: "observation_freshness", passed: false, detail: staleReason },
          ],
          urlChanged: false,
          domChanged: false,
          networkOk: true,
        },
        failureClassification: "retryable",
        trace,
        error: staleReason,
      };
    }
  }

  // Navigation action
  if (request.action === "navigate") {
    if (!request.url?.trim()) {
      throw new Error("url is required for navigate.");
    }
    const urlCheck = await validateBrowserNavigationUrl(
      request.url,
      runtime.policyOptions,
    );
    if (!urlCheck.ok || !urlCheck.normalizedUrl) {
      const trace = makeTrace({
        browserSessionId: runtime.browserSessionId,
        url: redactUrlSecrets(request.url),
        tabId: tab.tabId,
        tabTitle: beforeObservation.title,
        actionType: "navigate",
        targetDescription: redactUrlSecrets(request.url),
        status: "blocked",
        durationMs: Date.now() - startedAt,
        verificationStatus: "NOT_VERIFIED",
        screenshotId: beforeObservation.screenshotId,
        error: urlCheck.reason,
      });
      return {
        ok: false,
        status: "blocked",
        browserSessionId: runtime.browserSessionId,
        tabId: tab.tabId,
        tabTitle: beforeObservation.title,
        url: redactUrlSecrets(request.url),
        actionType: "navigate",
        targetDescription: trace.targetDescription,
        durationMs: trace.durationMs,
        observation: beforeObservation,
        verification: {
          status: "NOT_VERIFIED",
          verified: false,
          reason: urlCheck.reason || "Navigation blocked by SSRF policy.",
          checks: [
            {
              name: "ssrf_policy",
              passed: false,
              detail: urlCheck.reason || "Blocked URL",
            },
          ],
          urlChanged: false,
          domChanged: false,
          networkOk: false,
        },
        trace,
        error: urlCheck.reason,
      };
    }

    let navError: string | undefined;
    try {
      await tab.page.goto(urlCheck.normalizedUrl, {
        waitUntil: "domcontentloaded",
        timeout: 22_000,
      });
    } catch (err) {
      navError = err instanceof Error ? err.message : String(err);
    }

    const landedUrl = tab.page.url();
    const landedCheck = await validateBrowserNavigationUrl(
      landedUrl,
      runtime.policyOptions,
    );
    const blockedByRoute =
      !landedCheck.ok ||
      (Boolean(navError) && /ERR_BLOCKED_BY_CLIENT/i.test(navError!));
    if (blockedByRoute) {
      const safePrevCheck = await validateBrowserNavigationUrl(
        beforeObservation.url,
        runtime.policyOptions,
      );
      const revertUrl =
        safePrevCheck.ok && safePrevCheck.normalizedUrl
          ? safePrevCheck.normalizedUrl
          : "about:blank";
      await tab.page
        .goto(revertUrl, { waitUntil: "domcontentloaded", timeout: 5_000 })
        .catch(() => undefined);
      await syncAllTabs(runtime);
      const blockedReason = !landedCheck.ok
        ? landedCheck.reason || "Redirect target blocked by Cloud Browser SSRF policy."
        : "Navigation or redirect target blocked by Cloud Browser SSRF policy.";
      const trace = makeTrace({
        browserSessionId: runtime.browserSessionId,
        url: beforeObservation.url,
        tabId: tab.tabId,
        tabTitle: beforeObservation.title,
        actionType: "navigate",
        targetDescription: redactUrlSecrets(landedUrl || request.url),
        status: "blocked",
        durationMs: Date.now() - startedAt,
        verificationStatus: "NOT_VERIFIED",
        screenshotId: beforeObservation.screenshotId,
        error: blockedReason,
      });
      return {
        ok: false,
        status: "blocked",
        browserSessionId: runtime.browserSessionId,
        tabId: tab.tabId,
        tabTitle: beforeObservation.title,
        url: beforeObservation.url,
        actionType: "navigate",
        targetDescription: trace.targetDescription,
        durationMs: trace.durationMs,
        observation: beforeObservation,
        verification: {
          status: "NOT_VERIFIED",
          verified: false,
          reason: blockedReason,
          checks: [
            {
              name: "ssrf_redirect_policy",
              passed: false,
              detail: blockedReason,
            },
          ],
          urlChanged: false,
          domChanged: false,
          networkOk: false,
        },
        trace,
        error: blockedReason,
      };
    }

    await syncAllTabs(runtime);
    const captured = await captureThreeLayerObservation({
      runtime,
      tab,
      store,
      forceFresh: true,
      observationMode: request.observationMode,
      screenshotTrigger: request.screenshotTrigger ?? "initial_load",
      allowScreenshotCapture: request.allowScreenshotCapture,
      onScreenshotBudgetCheck: input.onScreenshotBudgetCheck,
      onScreenshotCaptured: input.onScreenshotCaptured,
    });
    await persistCookies();

    const handoffCheck = detectHumanHandoffCondition(captured.observation.dom);
    if (handoffCheck.requiresHandoff && handoffCheck.reason) {
      const handoffPayload: BrowserHandoffPayload = {
        handoffId: `hnd-${crypto.randomUUID().slice(0, 10)}`,
        browserSessionId: runtime.browserSessionId,
        tabId: tab.tabId,
        reason: handoffCheck.reason,
        message: handoffCheck.message || "Human verification required.",
        url: captured.observation.url,
        screenshotId: captured.observation.screenshotId,
        requestedAt: new Date().toISOString(),
      };
      await updateSessionRow(runtime.userId, runtime.browserSessionId, {
        status: "waiting_for_user",
        metadata: {
          ...input.sessionMetadata,
          pendingHandoff: handoffPayload,
        },
      });
      const trace = makeTrace({
        browserSessionId: runtime.browserSessionId,
        url: captured.observation.url,
        tabId: tab.tabId,
        tabTitle: captured.observation.title,
        actionType: "navigate",
        targetDescription: captured.observation.url,
        status: "waiting_for_user",
        durationMs: Date.now() - startedAt,
        verificationStatus: input.isFixture ? "FIXTURE" : "REAL",
        screenshotId: captured.observation.screenshotId,
        error: handoffPayload.message,
      });
      return {
        ok: true,
        status: "waiting_for_user",
        browserSessionId: runtime.browserSessionId,
        tabId: tab.tabId,
        tabTitle: captured.observation.title,
        url: captured.observation.url,
        actionType: "navigate",
        targetDescription: trace.targetDescription,
        durationMs: trace.durationMs,
        observation: captured.observation,
        verification: {
          status: input.isFixture ? "FIXTURE" : "REAL",
          verified: true,
          reason: handoffPayload.message,
          checks: [
            {
              name: "human_handoff_detected",
              passed: true,
              detail: handoffPayload.message,
            },
          ],
          urlChanged: beforeObservation.url !== captured.observation.url,
          domChanged: true,
          networkOk: true,
        },
        handoffRequired: handoffPayload,
        trace,
      };
    }

    const verification = verifyBrowserActionOutcome({
      request,
      beforeObservation,
      afterObservation: captured.observation,
      actionSucceeded: !navError,
      actionError: navError,
      isFixture: input.isFixture,
    });
    const trace = makeTrace({
      browserSessionId: runtime.browserSessionId,
      url: captured.observation.url,
      tabId: tab.tabId,
      tabTitle: captured.observation.title,
      actionType: "navigate",
      targetDescription: redactUrlSecrets(urlCheck.normalizedUrl),
      status: verification.verified ? "completed" : "failed",
      durationMs: Date.now() - startedAt,
      verificationStatus: verification.status,
      screenshotId: captured.observation.screenshotId,
      error: navError ?? (!verification.verified ? verification.reason : undefined),
    });
    return {
      ok: verification.verified,
      status: verification.verified ? "completed" : "failed",
      browserSessionId: runtime.browserSessionId,
      tabId: tab.tabId,
      tabTitle: captured.observation.title,
      url: captured.observation.url,
      actionType: "navigate",
      targetDescription: trace.targetDescription,
      durationMs: trace.durationMs,
      observation: captured.observation,
      verification,
      overlay: {
        viewport: captured.observation.viewport,
        activeTabId: tab.tabId,
        navigation: {
          url: captured.observation.url,
          title: captured.observation.title,
          transitionType: "navigate",
          timestamp: new Date().toISOString(),
        },
        activeInputElement: captured.observation.dom.activeInputElement ?? null,
      },
      trace,
      ...(trace.error ? { error: trace.error } : {}),
    };
  }

  // History & Reload Navigation: go_back, go_forward, refresh
  if (
    request.action === "go_back" ||
    request.action === "go_forward" ||
    request.action === "refresh"
  ) {
    let navErr: string | undefined;
    try {
      if (request.action === "go_back") {
        if (typeof tab.page.goBack === "function") {
          await tab.page.goBack({ waitUntil: "domcontentloaded", timeout: 15_000 });
        } else {
          await tab.page.evaluate(() => {
            (globalThis as any).window?.history?.back?.();
          });
          await tab.page.waitForTimeout(250);
        }
      } else if (request.action === "go_forward") {
        if (typeof tab.page.goForward === "function") {
          await tab.page.goForward({ waitUntil: "domcontentloaded", timeout: 15_000 });
        } else {
          await tab.page.evaluate(() => {
            (globalThis as any).window?.history?.forward?.();
          });
          await tab.page.waitForTimeout(250);
        }
      } else {
        await tab.page.reload({ waitUntil: "domcontentloaded", timeout: 18_000 });
      }
    } catch (err) {
      navErr = err instanceof Error ? err.message : String(err);
    }

    // Re-validate landed URL against SSRF policy
    const landedUrl = tab.page.url() || beforeObservation.url;
    if (landedUrl && landedUrl !== "about:blank") {
      const landedCheck = await validateBrowserNavigationUrl(
        landedUrl,
        runtime.policyOptions,
      );
      if (!landedCheck.ok) {
        await tab.page.goto("about:blank", { waitUntil: "domcontentloaded", timeout: 5_000 }).catch(() => undefined);
        navErr = landedCheck.reason || "Blocked navigation destination by SSRF policy.";
      }
    }

    await syncAllTabs(runtime);
    const captured = await captureThreeLayerObservation({
      runtime,
      tab,
      store,
      forceFresh: true,
      observationMode: request.observationMode,
      screenshotTrigger: request.screenshotTrigger ?? "verification",
      allowScreenshotCapture: request.allowScreenshotCapture,
      onScreenshotBudgetCheck: input.onScreenshotBudgetCheck,
      onScreenshotCaptured: input.onScreenshotCaptured,
    });
    await persistCookies();
    const verification = verifyBrowserActionOutcome({
      request,
      beforeObservation,
      afterObservation: captured.observation,
      actionSucceeded: !navErr,
      actionError: navErr,
      isFixture: input.isFixture,
    });
    const transitionType =
      request.action === "go_back"
        ? "back"
        : request.action === "go_forward"
          ? "forward"
          : "refresh";
    const trace = makeTrace({
      browserSessionId: runtime.browserSessionId,
      url: captured.observation.url,
      tabId: tab.tabId,
      tabTitle: captured.observation.title,
      actionType: request.action,
      targetDescription:
        request.action === "go_back"
          ? `Back -> ${captured.observation.url}`
          : request.action === "go_forward"
            ? `Forward -> ${captured.observation.url}`
            : `Refresh ${captured.observation.url}`,
      status: verification.verified ? "completed" : "failed",
      durationMs: Date.now() - startedAt,
      verificationStatus: verification.status,
      screenshotId: captured.observation.screenshotId,
      error: navErr ?? (!verification.verified ? verification.reason : undefined),
    });
    return {
      ok: verification.verified,
      status: verification.verified ? "completed" : "failed",
      browserSessionId: runtime.browserSessionId,
      tabId: tab.tabId,
      tabTitle: captured.observation.title,
      url: captured.observation.url,
      actionType: request.action,
      targetDescription: trace.targetDescription,
      durationMs: trace.durationMs,
      observation: captured.observation,
      verification,
      overlay: {
        viewport: captured.observation.viewport,
        activeTabId: tab.tabId,
        navigation: {
          url: captured.observation.url,
          title: captured.observation.title,
          transitionType,
          timestamp: new Date().toISOString(),
        },
        activeInputElement: captured.observation.dom.activeInputElement ?? null,
      },
      trace,
      ...(trace.error ? { error: trace.error } : {}),
    };
  }

  // Observe / Screenshot (including element screenshots)
  if (request.action === "observe" || request.action === "screenshot") {
    let elementLocator: PlaywrightLocatorLike | undefined;
    let targetLabel = request.fullPage ? "Full-page screenshot" : "Current viewport";

    if (request.action === "screenshot" && (request.target || request.selector)) {
      if (request.selector?.trim()) {
        elementLocator = tab.page.locator(request.selector.trim()).first();
        targetLabel = `Element screenshot (${request.selector.trim()})`;
      } else if (request.target?.trim()) {
        const shot = beforeObservation.screenshotId
          ? store.getScreenshotForUser(runtime.userId, beforeObservation.screenshotId)
          : null;
        const resolved = await resolveElementTarget({
          userId: runtime.userId,
          targetDescription: request.target,
          observation: beforeObservation,
          screenshot: shot,
          groundingMode: request.groundingMode ?? "auto",
          modelId: request.modelId,
          visionRunner: input.visionRunner,
        });
        if (resolved.ok && resolved.element) {
          elementLocator = buildPlaywrightLocator(tab.page, resolved.element);
          targetLabel = `Element screenshot (${resolved.targetDescription})`;
        }
      }
    }

    const captured = await captureThreeLayerObservation({
      runtime,
      tab,
      store,
      forceFresh: request.action === "screenshot",
      forceScreenshot: request.action === "screenshot",
      fullPageScreenshot: Boolean(request.fullPage),
      elementLocator,
      observationMode:
        request.action === "screenshot" ? "full_visual" : request.observationMode,
      screenshotTrigger:
        request.action === "screenshot"
          ? (request.screenshotTrigger ?? "explicit")
          : request.screenshotTrigger,
      allowScreenshotCapture: request.allowScreenshotCapture,
      onScreenshotBudgetCheck: input.onScreenshotBudgetCheck,
      onScreenshotCaptured: input.onScreenshotCaptured,
    });
    const verification = verifyBrowserActionOutcome({
      request,
      beforeObservation,
      afterObservation: captured.observation,
      actionSucceeded: true,
      isFixture: input.isFixture,
    });
    const trace = makeTrace({
      browserSessionId: runtime.browserSessionId,
      url: captured.observation.url,
      tabId: tab.tabId,
      tabTitle: captured.observation.title,
      actionType: request.action,
      targetDescription: targetLabel,
      status: "completed",
      durationMs: Date.now() - startedAt,
      verificationStatus: verification.status,
      screenshotId: captured.observation.screenshotId,
    });
    return {
      ok: true,
      status: "completed",
      browserSessionId: runtime.browserSessionId,
      tabId: tab.tabId,
      tabTitle: captured.observation.title,
      url: captured.observation.url,
      actionType: request.action,
      targetDescription: trace.targetDescription,
      durationMs: trace.durationMs,
      observation: captured.observation,
      verification,
      trace,
    };
  }

  // Multi-field Form Filling (fill_form)
  if (request.action === "fill_form") {
    const fields = Array.isArray(request.fields) ? request.fields : [];
    if (fields.length === 0) {
      throw new Error("fill_form requires a non-empty 'fields' array.");
    }

    if (beforeObservation.dom.signals.captchaDetected) {
      const handoffPayload: BrowserHandoffPayload = {
        handoffId: `hnd-${crypto.randomUUID().slice(0, 10)}`,
        browserSessionId: runtime.browserSessionId,
        tabId: tab.tabId,
        reason: "captcha",
        message: "CAPTCHA challenge detected on form; human handoff required.",
        url: beforeObservation.url,
        screenshotId: beforeObservation.screenshotId,
        requestedAt: new Date().toISOString(),
      };
      await updateSessionRow(runtime.userId, runtime.browserSessionId, {
        status: "waiting_for_user",
        metadata: {
          ...input.sessionMetadata,
          pendingHandoff: handoffPayload,
        },
      });
      const trace = makeTrace({
        browserSessionId: runtime.browserSessionId,
        url: beforeObservation.url,
        tabId: tab.tabId,
        tabTitle: beforeObservation.title,
        actionType: "fill_form",
        targetDescription: `Fill ${fields.length} form fields`,
        status: "waiting_for_user",
        durationMs: Date.now() - startedAt,
        verificationStatus: "NOT_VERIFIED",
        screenshotId: beforeObservation.screenshotId,
        error: handoffPayload.message,
      });
      return {
        ok: false,
        status: "waiting_for_user",
        browserSessionId: runtime.browserSessionId,
        tabId: tab.tabId,
        tabTitle: beforeObservation.title,
        url: beforeObservation.url,
        actionType: "fill_form",
        targetDescription: trace.targetDescription,
        durationMs: trace.durationMs,
        observation: beforeObservation,
        handoffRequired: handoffPayload,
        verification: {
          status: "NOT_VERIFIED",
          verified: false,
          reason: handoffPayload.message,
          checks: [{ name: "captcha_handoff", passed: false, detail: handoffPayload.message }],
          urlChanged: false,
          domChanged: false,
          networkOk: true,
        },
        trace,
        error: handoffPayload.message,
      };
    }

    // Gate consequential submission if submitAfter is requested
    if (request.submitAfter) {
      const submitCheck = classifyConsequentialBrowserAction({
        request: {
          action: "submit",
          target: request.target,
          selector: request.selector,
        },
        targetDescription: request.target || request.selector || "Form Submit",
        currentUrl: beforeObservation.url,
      });
      const currentRequestHash = crypto
        .createHash("sha256")
        .update(
          JSON.stringify({
            action: "fill_form",
            target: request.target ?? null,
            selector: request.selector ?? null,
            fields: request.fields ?? [],
            submitAfter: Boolean(request.submitAfter),
            url: beforeObservation.url,
          }),
        )
        .digest("hex");
      const approvalMatches =
        Boolean(request.approvedActionId) &&
        input.pendingApproval?.approvalId === request.approvedActionId &&
        (!input.pendingApproval?.paramsHash ||
          (request.approvedParamsHash
            ? request.approvedParamsHash === input.pendingApproval.paramsHash &&
              request.approvedParamsHash === currentRequestHash
            : currentRequestHash === input.pendingApproval.paramsHash));
      if (
        submitCheck.requiresApproval &&
        submitCheck.category &&
        !approvalMatches &&
        !request.bypassApprovalForTest
      ) {
        const approvalPayload: BrowserApprovalGatePayload = {
          approvalId: `apr-${crypto.randomUUID().slice(0, 10)}`,
          browserSessionId: runtime.browserSessionId,
          tabId: tab.tabId,
          actionType: "fill_form",
          category: submitCheck.category,
          targetDescription: request.target || request.selector || "Form Submit",
          url: beforeObservation.url,
          riskTier: "high",
          paramsHash: currentRequestHash,
          reason:
            input.pendingApproval?.approvalId === request.approvedActionId &&
            input.pendingApproval?.paramsHash
              ? "Previously granted approval is invalid because action parameters or target URL changed."
              : submitCheck.reason ||
                "Consequential form submission requires explicit user approval.",
          requestedAt: new Date().toISOString(),
          pendingRequest: request,
        };
        await updateSessionRow(runtime.userId, runtime.browserSessionId, {
          status: "waiting_for_approval",
          metadata: {
            ...input.sessionMetadata,
            pendingApproval: approvalPayload,
          },
        });
        const trace = makeTrace({
          browserSessionId: runtime.browserSessionId,
          url: beforeObservation.url,
          tabId: tab.tabId,
          tabTitle: beforeObservation.title,
          actionType: "fill_form",
          targetDescription: approvalPayload.targetDescription,
          status: "waiting_for_approval",
          durationMs: Date.now() - startedAt,
          verificationStatus: "NOT_VERIFIED",
          screenshotId: beforeObservation.screenshotId,
          error: approvalPayload.reason,
        });
        return {
          ok: false,
          status: "waiting_for_approval",
          browserSessionId: runtime.browserSessionId,
          tabId: tab.tabId,
          tabTitle: beforeObservation.title,
          url: beforeObservation.url,
          actionType: "fill_form",
          targetDescription: approvalPayload.targetDescription,
          durationMs: trace.durationMs,
          observation: beforeObservation,
          approvalRequired: approvalPayload,
          verification: {
            status: "NOT_VERIFIED",
            verified: false,
            reason: approvalPayload.reason,
            checks: [
              {
                name: "consequential_approval_gate",
                passed: false,
                detail: approvalPayload.reason,
              },
            ],
            urlChanged: false,
            domChanged: false,
            networkOk: true,
          },
          trace,
        };
      }
    }

    const appliedLabels: string[] = [];
    let formError: string | undefined;
    try {
      for (const field of fields) {
        if (request.signal?.aborted) {
          throw new DOMException("Cloud Browser form fill aborted.", "AbortError");
        }
        const fieldQuery = field.target?.trim() || field.selector?.trim() || "";
        const fieldResolution = field.selector?.trim()
          ? null
          : await resolveElementTarget({
              userId: runtime.userId,
              targetDescription: field.target,
              preferredTags:
                field.mode === "select" ? ["select"] : ["input", "textarea", "select"],
              observation: beforeObservation,
              groundingMode: request.groundingMode ?? "dom_only",
              modelId: request.modelId,
              visionRunner: input.visionRunner,
            });
        if (!field.selector?.trim() && (!fieldResolution || !fieldResolution.ok)) {
          throw new Error(
            fieldResolution?.message ||
              `Could not locate form field '${fieldQuery}'.`,
          );
        }
        if (fieldResolution?.element?.isSensitive) {
          const handoffCheck = detectHumanHandoffCondition(beforeObservation.dom);
          if (handoffCheck.requiresHandoff && handoffCheck.reason) {
            const handoffPayload: BrowserHandoffPayload = {
              handoffId: `hnd-${crypto.randomUUID().slice(0, 10)}`,
              browserSessionId: runtime.browserSessionId,
              tabId: tab.tabId,
              reason: handoffCheck.reason,
              message:
                handoffCheck.message ||
                "Sensitive credential entry requires Human Handoff.",
              url: beforeObservation.url,
              screenshotId: beforeObservation.screenshotId,
              requestedAt: new Date().toISOString(),
            };
            await updateSessionRow(runtime.userId, runtime.browserSessionId, {
              status: "waiting_for_user",
              metadata: {
                ...input.sessionMetadata,
                pendingHandoff: handoffPayload,
              },
            });
            const trace = makeTrace({
              browserSessionId: runtime.browserSessionId,
              url: beforeObservation.url,
              tabId: tab.tabId,
              tabTitle: beforeObservation.title,
              actionType: "fill_form",
              targetDescription: `Fill ${fields.length} form fields`,
              status: "waiting_for_user",
              durationMs: Date.now() - startedAt,
              verificationStatus: "NOT_VERIFIED",
              screenshotId: beforeObservation.screenshotId,
              error: handoffPayload.message,
            });
            return {
              ok: false,
              status: "waiting_for_user",
              browserSessionId: runtime.browserSessionId,
              tabId: tab.tabId,
              tabTitle: beforeObservation.title,
              url: beforeObservation.url,
              actionType: "fill_form",
              targetDescription: trace.targetDescription,
              durationMs: trace.durationMs,
              observation: beforeObservation,
              handoffRequired: handoffPayload,
              verification: {
                status: "NOT_VERIFIED",
                verified: false,
                reason: handoffPayload.message,
                checks: [
                  {
                    name: "auth_or_captcha_handoff",
                    passed: false,
                    detail: handoffPayload.message,
                  },
                ],
                urlChanged: false,
                domChanged: false,
                networkOk: true,
              },
              trace,
              error: handoffPayload.message,
            };
          }
        }
        const locator = buildPlaywrightLocator(
          tab.page,
          fieldResolution?.element,
          field.selector,
        );
        await locator.scrollIntoViewIfNeeded({ timeout: 4000 }).catch(() => undefined);
        const val = field.value ?? field.text ?? "";
        if (field.mode === "select" || fieldResolution?.element?.tag === "select") {
          await locator.selectOption(val, { timeout: 6000 });
        } else if (field.mode === "type") {
          await locator.click({ timeout: 4000 }).catch(() => undefined);
          await locator.type(val, { delay: 15 });
        } else {
          await locator.fill(val, { timeout: 6000 });
        }
        appliedLabels.push(
          fieldResolution?.targetDescription || fieldQuery || "field",
        );
      }

      if (request.submitAfter) {
        const submitQuery = request.target?.trim() || request.selector?.trim() || "submit";
        if (request.selector?.trim()) {
          await tab.page.locator(request.selector.trim()).first().click({ timeout: 6000 });
        } else {
          const submitRes = await resolveElementTarget({
            userId: runtime.userId,
            targetDescription: submitQuery,
            preferredTags: ["button", "input"],
            observation: beforeObservation,
            groundingMode: request.groundingMode ?? "auto",
            modelId: request.modelId,
            visionRunner: input.visionRunner,
          });
          if (submitRes.ok && submitRes.element) {
            await buildPlaywrightLocator(tab.page, submitRes.element).click({
              timeout: 6000,
            });
          } else {
            await tab.page.keyboard.press("Enter");
          }
        }
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        throw err;
      }
      formError = err instanceof Error ? err.message : String(err);
    }

    await tab.page.waitForTimeout(200);
    await syncAllTabs(runtime);
    const afterCaptured = await captureThreeLayerObservation({
      runtime,
      tab,
      store,
      forceFresh: true,
      observationMode: request.observationMode,
      screenshotTrigger: request.verify ? "verification" : request.screenshotTrigger,
      allowScreenshotCapture: request.allowScreenshotCapture,
      onScreenshotBudgetCheck: input.onScreenshotBudgetCheck,
      onScreenshotCaptured: input.onScreenshotCaptured,
    });
    await persistCookies();

    const verification = verifyBrowserActionOutcome({
      request,
      beforeObservation,
      afterObservation: afterCaptured.observation,
      actionSucceeded: !formError,
      actionError: formError,
      isFixture: input.isFixture,
    });
    const targetSummary =
      appliedLabels.length > 0
        ? `Form (${appliedLabels.join(", ")})${request.submitAfter ? " + submit" : ""}`
        : `Form (${fields.length} fields)`;
    const trace = makeTrace({
      browserSessionId: runtime.browserSessionId,
      url: afterCaptured.observation.url,
      tabId: tab.tabId,
      tabTitle: afterCaptured.observation.title,
      actionType: "fill_form",
      targetDescription: targetSummary,
      status: verification.verified ? "completed" : "failed",
      durationMs: Date.now() - startedAt,
      verificationStatus: verification.status,
      screenshotId: afterCaptured.observation.screenshotId,
      error: formError ?? (!verification.verified ? verification.reason : undefined),
    });
    return {
      ok: verification.verified,
      status: verification.verified ? "completed" : "failed",
      browserSessionId: runtime.browserSessionId,
      tabId: tab.tabId,
      tabTitle: afterCaptured.observation.title,
      url: afterCaptured.observation.url,
      actionType: "fill_form",
      targetDescription: targetSummary,
      durationMs: trace.durationMs,
      observation: afterCaptured.observation,
      verification,
      trace,
      ...(trace.error ? { error: trace.error } : {}),
    };
  }

  // Scroll (supports vertical, horizontal left/right, top/bottom, and mouse wheel)
  if (request.action === "scroll") {
    const beforeShot = beforeObservation.screenshotId
      ? await store.loadScreenshotAsync(
          runtime.userId,
          beforeObservation.screenshotId,
          runtime.browserSessionId,
          beforeObservation.storageKey,
        )
      : null;
    const dir = request.scrollDirection ?? "down";
    const px = Math.max(80, Math.min(4000, request.scrollPixels ?? 520));
    const dx = dir === "right" ? px : dir === "left" ? -px : 0;
    const dy = dir === "down" ? px : dir === "up" ? -px : 0;
    if ((request.target || request.selector) && tab.page.locator) {
      const scrollLoc = request.selector
        ? tab.page.locator(request.selector).first()
        : null;
      await scrollLoc?.scrollIntoViewIfNeeded({ timeout: 4000 }).catch(() => undefined);
    }
    if ((dx !== 0 || dy !== 0) && typeof tab.page.mouse.wheel === "function") {
      await tab.page.mouse.wheel(dx, dy).catch(() => undefined);
    }
    await tab.page.evaluate(
      (arg: { dir: string; px: number; dx: number; dy: number }) => {
        const win = (globalThis as any).window;
        const doc = (globalThis as any).document;
        if (!win) return;
        if (arg.dir === "top") win.scrollTo(0, 0);
        else if (arg.dir === "bottom")
          win.scrollTo(0, doc?.documentElement?.scrollHeight || 99999);
        else if (arg.dx !== 0 || arg.dy !== 0) {
          win.scrollBy(arg.dx, arg.dy);
        }
      },
      { dir, px, dx, dy },
    );
    await tab.page.waitForTimeout(150);
    const captured = await captureThreeLayerObservation({
      runtime,
      tab,
      store,
      forceFresh: true,
      observationMode: request.observationMode,
      screenshotTrigger: request.screenshotTrigger,
      allowScreenshotCapture: request.allowScreenshotCapture,
      onScreenshotBudgetCheck: input.onScreenshotBudgetCheck,
      onScreenshotCaptured: input.onScreenshotCaptured,
    });
    const verification = verifyBrowserActionOutcome({
      request,
      beforeObservation,
      afterObservation: captured.observation,
      beforeScreenshot: beforeShot,
      afterScreenshot: captured.screenshot,
      actionSucceeded: true,
      isFixture: input.isFixture,
    });
    const trace = makeTrace({
      browserSessionId: runtime.browserSessionId,
      url: captured.observation.url,
      tabId: tab.tabId,
      tabTitle: captured.observation.title,
      actionType: "scroll",
      targetDescription: `Scroll ${dir}`,
      status: verification.verified ? "completed" : "failed",
      durationMs: Date.now() - startedAt,
      verificationStatus: verification.status,
      screenshotId: captured.observation.screenshotId,
      ...(verification.verified ? {} : { error: verification.reason }),
    });
    return {
      ok: verification.verified,
      status: verification.verified ? "completed" : "failed",
      browserSessionId: runtime.browserSessionId,
      tabId: tab.tabId,
      tabTitle: captured.observation.title,
      url: captured.observation.url,
      actionType: "scroll",
      targetDescription: trace.targetDescription,
      durationMs: trace.durationMs,
      observation: captured.observation,
      verification,
      overlay: {
        viewport: captured.observation.viewport,
        activeTabId: tab.tabId,
        scroll: {
          direction: dir,
          deltaX: dx,
          deltaY: dy,
          scrollX: captured.observation.scroll.x,
          scrollY: captured.observation.scroll.y,
          timestamp: new Date().toISOString(),
        },
        activeInputElement: captured.observation.dom.activeInputElement ?? null,
      },
      trace,
      ...(trace.error ? { error: trace.error } : {}),
    };
  }

  // Wait
  if (request.action === "wait") {
    const waitMs = Math.max(100, Math.min(10_000, request.waitMs ?? 800));
    if (request.waitForText) {
      const deadline = Date.now() + waitMs;
      while (Date.now() < deadline) {
        const textNow = await tab.page.evaluate(() =>
          String((globalThis as any).document?.body?.innerText || ""),
        );
        if (textNow.toLowerCase().includes(request.waitForText.toLowerCase())) {
          break;
        }
        await tab.page.waitForTimeout(150);
      }
    } else {
      await tab.page.waitForTimeout(waitMs);
    }
    const captured = await captureThreeLayerObservation({
      runtime,
      tab,
      store,
      forceFresh: true,
      observationMode: request.observationMode,
      screenshotTrigger: request.waitForText ? "verification" : request.screenshotTrigger,
      allowScreenshotCapture: request.allowScreenshotCapture,
      onScreenshotBudgetCheck: input.onScreenshotBudgetCheck,
      onScreenshotCaptured: input.onScreenshotCaptured,
    });
    const verification = verifyBrowserActionOutcome({
      request: {
        ...request,
        verify: {
          ...request.verify,
          ...(request.waitForText ? { expectedText: request.waitForText } : {}),
        },
      },
      beforeObservation,
      afterObservation: captured.observation,
      actionSucceeded: true,
      isFixture: input.isFixture,
    });
    const trace = makeTrace({
      browserSessionId: runtime.browserSessionId,
      url: captured.observation.url,
      tabId: tab.tabId,
      tabTitle: captured.observation.title,
      actionType: "wait",
      targetDescription: request.waitForText
        ? `Wait for "${request.waitForText}"`
        : `Wait ${waitMs}ms`,
      status: verification.verified ? "completed" : "failed",
      durationMs: Date.now() - startedAt,
      verificationStatus: verification.status,
      screenshotId: captured.observation.screenshotId,
      error: !verification.verified ? verification.reason : undefined,
    });
    return {
      ok: verification.verified,
      status: verification.verified ? "completed" : "failed",
      browserSessionId: runtime.browserSessionId,
      tabId: tab.tabId,
      tabTitle: captured.observation.title,
      url: captured.observation.url,
      actionType: "wait",
      targetDescription: trace.targetDescription,
      durationMs: trace.durationMs,
      observation: captured.observation,
      verification,
      trace,
      ...(trace.error ? { error: trace.error } : {}),
    };
  }

  // Mouse drag operation (supports dragFrom / dragTo coordinates, selectors, or visual targets)
  if (request.action === "mouse_drag") {
    const beforeShot = beforeObservation.screenshotId
      ? await store.loadScreenshotAsync(
          runtime.userId,
          beforeObservation.screenshotId,
          runtime.browserSessionId,
          beforeObservation.storageKey,
        )
      : null;
    if (!request.dragFrom || !request.dragTo) {
      throw new Error("mouse_drag requires both dragFrom and dragTo endpoints.");
    }

    const resolveEndpointCenter = async (endpoint: NonNullable<BrowserActionRequest["dragFrom"]>) => {
      if (endpoint.coordinates) {
        if (endpoint.coordinates.screenshotId) {
          const check = await resolveElementTarget({
            userId: runtime.userId,
            explicitCoordinates: {
              ...endpoint.coordinates,
              screenshotId: endpoint.coordinates.screenshotId,
            },
            observation: beforeObservation,
            groundingMode: "auto",
          });
          if (!check.ok || !check.coordinate) {
            throw new Error(check.message || "Stale drag endpoint coordinates.");
          }
          return { x: check.coordinate.x, y: check.coordinate.y, label: endpoint.target || "coord" };
        }
        return { x: Math.round(endpoint.coordinates.x), y: Math.round(endpoint.coordinates.y), label: "coord" };
      }
      if (endpoint.selector?.trim()) {
        const loc = tab!.page.locator(endpoint.selector.trim()).first();
        await loc.scrollIntoViewIfNeeded({ timeout: 4000 }).catch(() => undefined);
        const box = await loc.boundingBox?.({ timeout: 4000 });
        if (box) {
          return {
            x: Math.round(box.x + box.width / 2),
            y: Math.round(box.y + box.height / 2),
            label: endpoint.selector.trim(),
          };
        }
      }
      const res = await resolveElementTarget({
        userId: runtime.userId,
        targetDescription: endpoint.target,
        selector: endpoint.selector,
        observation: beforeObservation,
        screenshot: beforeShot,
        groundingMode: request.groundingMode ?? "auto",
        modelId: request.modelId,
        visionRunner: input.visionRunner,
      });
      if (res.ok && res.coordinate) {
        return { x: res.coordinate.x, y: res.coordinate.y, label: res.targetDescription };
      }
      if (res.ok && res.element) {
        return {
          x: Math.round(res.element.boundingBox.x + res.element.boundingBox.width / 2),
          y: Math.round(res.element.boundingBox.y + res.element.boundingBox.height / 2),
          label: res.targetDescription,
        };
      }
      throw new Error(res.message || `Could not locate drag endpoint '${endpoint.target || endpoint.selector}'.`);
    };

    const approvalClass = classifyConsequentialBrowserAction({
      request,
      targetDescription: `Drag ${request.dragFrom.target || request.dragFrom.selector || "item"} to ${request.dragTo.target || request.dragTo.selector || "destination"}`,
      currentUrl: beforeObservation.url,
    });
    if (approvalClass.requiresApproval && approvalClass.category && !request.bypassApprovalForTest && !request.approvedActionId) {
      const approvalPayload: BrowserApprovalGatePayload = {
        approvalId: `apr-${crypto.randomUUID().slice(0, 10)}`,
        browserSessionId: runtime.browserSessionId,
        tabId: tab.tabId,
        actionType: "mouse_drag",
        category: approvalClass.category,
        targetDescription: `Drag to ${request.dragTo.target || request.dragTo.selector || "target"}`,
        url: beforeObservation.url,
        riskTier: "high",
        reason: approvalClass.reason || "Consequential drag action requires explicit approval.",
        requestedAt: new Date().toISOString(),
        pendingRequest: request,
      };
      await updateSessionRow(runtime.userId, runtime.browserSessionId, {
        status: "waiting_for_approval",
        metadata: { ...input.sessionMetadata, pendingApproval: approvalPayload },
      });
      return {
        ok: false,
        status: "waiting_for_approval",
        browserSessionId: runtime.browserSessionId,
        tabId: tab.tabId,
        tabTitle: beforeObservation.title,
        url: beforeObservation.url,
        actionType: "mouse_drag",
        targetDescription: approvalPayload.targetDescription,
        durationMs: Date.now() - startedAt,
        observation: beforeObservation,
        approvalRequired: approvalPayload,
        verification: {
          status: "NOT_VERIFIED",
          verified: false,
          reason: approvalPayload.reason,
          checks: [{ name: "consequential_approval_gate", passed: false, detail: approvalPayload.reason }],
          urlChanged: false,
          domChanged: false,
          networkOk: true,
        },
        trace: makeTrace({
          browserSessionId: runtime.browserSessionId,
          url: beforeObservation.url,
          tabId: tab.tabId,
          tabTitle: beforeObservation.title,
          actionType: "mouse_drag",
          targetDescription: approvalPayload.targetDescription,
          status: "waiting_for_approval",
          durationMs: Date.now() - startedAt,
          verificationStatus: "NOT_VERIFIED",
          screenshotId: beforeObservation.screenshotId,
          error: approvalPayload.reason,
        }),
      };
    }

    let dragError: string | undefined;
    let dragLabel = "Mouse drag";
    let dragOverlay: Partial<BrowserOverlayState> | undefined;
    try {
      const fromPt = await resolveEndpointCenter(request.dragFrom);
      const toPt = await resolveEndpointCenter(request.dragTo);
      dragLabel = `Drag ${fromPt.label} (${fromPt.x},${fromPt.y}) -> ${toPt.label} (${toPt.x},${toPt.y})`;
      const nowStr = new Date().toISOString();
      dragOverlay = {
        cursor: { x: toPt.x, y: toPt.y, timestamp: nowStr },
        drag: {
          fromX: fromPt.x,
          fromY: fromPt.y,
          toX: toPt.x,
          toY: toPt.y,
          label: dragLabel,
          timestamp: nowStr,
        },
      };
      await tab.page.mouse.move(fromPt.x, fromPt.y);
      if (typeof tab.page.mouse.down === "function") {
        await tab.page.mouse.down();
      }
      await tab.page.mouse.move(toPt.x, toPt.y, { steps: 10 });
      if (typeof tab.page.mouse.up === "function") {
        await tab.page.mouse.up();
      }
    } catch (err) {
      dragError = err instanceof Error ? err.message : String(err);
    }

    await tab.page.waitForTimeout(180);
    await syncAllTabs(runtime);
    const afterCaptured = await captureThreeLayerObservation({
      runtime,
      tab,
      store,
      forceFresh: true,
      observationMode: request.observationMode,
      screenshotTrigger: request.verify ? "verification" : request.screenshotTrigger,
      allowScreenshotCapture: request.allowScreenshotCapture,
      onScreenshotBudgetCheck: input.onScreenshotBudgetCheck,
      onScreenshotCaptured: input.onScreenshotCaptured,
    });
    const verification = verifyBrowserActionOutcome({
      request,
      beforeObservation,
      afterObservation: afterCaptured.observation,
      beforeScreenshot: beforeShot,
      afterScreenshot: afterCaptured.screenshot,
      actionSucceeded: !dragError,
      actionError: dragError,
      isFixture: input.isFixture,
    });
    const trace = makeTrace({
      browserSessionId: runtime.browserSessionId,
      url: afterCaptured.observation.url,
      tabId: tab.tabId,
      tabTitle: afterCaptured.observation.title,
      actionType: "mouse_drag",
      targetDescription: dragLabel,
      status: verification.verified ? "completed" : "failed",
      durationMs: Date.now() - startedAt,
      verificationStatus: verification.status,
      screenshotId: afterCaptured.observation.screenshotId,
      error: dragError ?? (!verification.verified ? verification.reason : undefined),
    });
    return {
      ok: verification.verified,
      status: verification.verified ? "completed" : "failed",
      browserSessionId: runtime.browserSessionId,
      tabId: tab.tabId,
      tabTitle: afterCaptured.observation.title,
      url: afterCaptured.observation.url,
      actionType: "mouse_drag",
      targetDescription: dragLabel,
      durationMs: trace.durationMs,
      observation: afterCaptured.observation,
      verification,
      ...(dragOverlay
        ? {
            overlay: {
              ...dragOverlay,
              viewport: afterCaptured.observation.viewport,
              activeTabId: tab.tabId,
            },
          }
        : {}),
      trace,
      ...(trace.error ? { error: trace.error } : {}),
    };
  }

  // Interactive element actions: click, hover, mouse_move, type, fill, select, press, keyboard_shortcut, submit
  const needsElementTarget =
    (request.action !== "press" &&
      request.action !== "keyboard_shortcut" &&
      request.action !== "type") ||
    Boolean(request.target || request.selector || request.coordinates);

  let grounding: GroundedElementResolution | undefined;
  if (needsElementTarget) {
    const preferredTags =
      request.action === "fill" || request.action === "type"
        ? ["input", "textarea"]
        : request.action === "select"
          ? ["select"]
          : request.action === "submit"
            ? ["button", "input"]
            : undefined;

    let effectiveObservation = beforeObservation;
    let latestShot = effectiveObservation.screenshotId
      ? await store.loadScreenshotAsync(
          runtime.userId,
          effectiveObservation.screenshotId,
          runtime.browserSessionId,
          effectiveObservation.storageKey,
        )
      : null;

    // On-demand visual grounding escalation if adaptive mode skipped screenshot initially
    const explicitSelector = request.selector?.trim() || "";
    const explicitSelectorPresent =
      explicitSelector.length > 0 &&
      (request.groundingMode ?? "auto") !== "visual" &&
      (await tab.page
        .locator(explicitSelector)
        .count()
        .catch(() => 0)) > 0;

    const queryText = request.target?.trim() || explicitSelector;
    const domHit =
      (request.groundingMode ?? "auto") !== "visual" && queryText
        ? matchDomElementDeterministically(
            effectiveObservation.dom.interactiveElements,
            queryText,
            preferredTags,
          )
        : null;
    if (
      !latestShot &&
      !request.coordinates &&
      !domHit &&
      !explicitSelectorPresent &&
      (request.groundingMode ?? "auto") !== "dom_only" &&
      request.allowScreenshotCapture !== false
    ) {
      const escalatedCapture = await captureThreeLayerObservation({
        runtime,
        tab,
        store,
        forceFresh: true,
        forceScreenshot: true,
        observationMode: "full_visual",
        screenshotTrigger: "ambiguity",
        allowScreenshotCapture: request.allowScreenshotCapture,
        onScreenshotBudgetCheck: input.onScreenshotBudgetCheck,
        onScreenshotCaptured: input.onScreenshotCaptured,
      });
      effectiveObservation = escalatedCapture.observation;
      latestShot = escalatedCapture.screenshot ?? null;
    }

    if (explicitSelectorPresent && !domHit && !request.coordinates) {
      let resolvedLabel = "";
      try {
        const loc = tab.page.locator(explicitSelector).first();
        const txt = (await loc.innerText?.({ timeout: 500 }).catch(() => "")) || "";
        const aria = (await loc.getAttribute?.("aria-label", { timeout: 300 }).catch(() => "")) || "";
        resolvedLabel = (aria || txt).trim().slice(0, 120);
      } catch {
        resolvedLabel = "";
      }
      grounding = {
        ok: true,
        method: "semantic_dom",
        confidence: 0.9,
        targetDescription: resolvedLabel
          ? `${resolvedLabel} (${explicitSelector})`
          : explicitSelector,
        latencyMs: 0,
      };
    } else {
      grounding = await resolveElementTarget({
        userId: runtime.userId,
        targetDescription: request.target,
        selector: request.selector,
        preferredTags,
        explicitCoordinates: request.coordinates,
        observation: effectiveObservation,
        screenshot: latestShot,
        groundingMode: request.groundingMode ?? "auto",
        modelId: request.modelId,
        visionRunner: input.visionRunner,
      });
    }

    // Fallback to explicit CSS selector if caller provided one directly and deterministic score missed
    if (!grounding.ok && explicitSelector && grounding.refusalReason === "target_not_found") {
      grounding = {
        ok: true,
        method: "semantic_dom",
        confidence: 0.75,
        targetDescription: explicitSelector,
        latencyMs: grounding.latencyMs,
      };
    }

    if (!grounding.ok) {
      if (grounding.refusalReason === "low_confidence") {
        const handoffPayload: BrowserHandoffPayload = {
          handoffId: `hnd-${crypto.randomUUID().slice(0, 10)}`,
          browserSessionId: runtime.browserSessionId,
          tabId: tab.tabId,
          reason: "low_confidence",
          message:
            grounding.message ||
            "Visual grounding confidence too low for safe interaction.",
          url: beforeObservation.url,
          screenshotId: beforeObservation.screenshotId,
          requestedAt: new Date().toISOString(),
        };
        await updateSessionRow(runtime.userId, runtime.browserSessionId, {
          status: "waiting_for_user",
          metadata: {
            ...input.sessionMetadata,
            pendingHandoff: handoffPayload,
          },
        });
        const trace = makeTrace({
          browserSessionId: runtime.browserSessionId,
          url: beforeObservation.url,
          tabId: tab.tabId,
          tabTitle: beforeObservation.title,
          actionType: request.action,
          targetDescription: grounding.targetDescription,
          status: "waiting_for_user",
          durationMs: Date.now() - startedAt,
          verificationStatus: "NOT_VERIFIED",
          screenshotId: beforeObservation.screenshotId,
          modelUsed: grounding.modelUsed,
          confidence: grounding.confidence,
          error: handoffPayload.message,
        });
        return {
          ok: false,
          status: "waiting_for_user",
          browserSessionId: runtime.browserSessionId,
          tabId: tab.tabId,
          tabTitle: beforeObservation.title,
          url: beforeObservation.url,
          actionType: request.action,
          targetDescription: grounding.targetDescription,
          durationMs: trace.durationMs,
          observation: beforeObservation,
          grounding,
          handoffRequired: handoffPayload,
          verification: {
            status: "NOT_VERIFIED",
            verified: false,
            reason: handoffPayload.message,
            checks: [
              {
                name: "confidence_threshold",
                passed: false,
                detail: handoffPayload.message,
              },
            ],
            urlChanged: false,
            domChanged: false,
            networkOk: true,
          },
          trace,
          error: handoffPayload.message,
        };
      }

      const trace = makeTrace({
        browserSessionId: runtime.browserSessionId,
        url: beforeObservation.url,
        tabId: tab.tabId,
        tabTitle: beforeObservation.title,
        actionType: request.action,
        targetDescription: grounding.targetDescription,
        status: "failed",
        durationMs: Date.now() - startedAt,
        verificationStatus: "NOT_VERIFIED",
        screenshotId: beforeObservation.screenshotId,
        modelUsed: grounding.modelUsed,
        confidence: grounding.confidence,
        error: grounding.message || "Target element could not be grounded.",
      });
      return {
        ok: false,
        status: "failed",
        browserSessionId: runtime.browserSessionId,
        tabId: tab.tabId,
        tabTitle: beforeObservation.title,
        url: beforeObservation.url,
        actionType: request.action,
        targetDescription: grounding.targetDescription,
        durationMs: trace.durationMs,
        observation: beforeObservation,
        grounding,
        ...(grounding.refusalReason === "stale_coordinates"
          ? { failureClassification: "retryable" as const }
          : {}),
        verification: {
          status: "NOT_VERIFIED",
          verified: false,
          reason: trace.error!,
          checks: [
            { name: "target_grounding", passed: false, detail: trace.error! },
          ],
          urlChanged: false,
          domChanged: false,
          networkOk: true,
        },
        trace,
        error: trace.error,
      };
    }
  }

  const targetDesc =
    grounding?.targetDescription ||
    request.target ||
    request.selector ||
    request.key ||
    request.action;

  // Check if page currently demands CAPTCHA/MFA/login handoff before mutating sensitive fields
  if (grounding?.element?.isSensitive || beforeObservation.dom.signals.captchaDetected) {
    const handoffCheck = detectHumanHandoffCondition(beforeObservation.dom);
    if (handoffCheck.requiresHandoff && handoffCheck.reason) {
      const handoffPayload: BrowserHandoffPayload = {
        handoffId: `hnd-${crypto.randomUUID().slice(0, 10)}`,
        browserSessionId: runtime.browserSessionId,
        tabId: tab.tabId,
        reason: handoffCheck.reason,
        message: handoffCheck.message || "Human handoff required.",
        url: beforeObservation.url,
        screenshotId: beforeObservation.screenshotId,
        requestedAt: new Date().toISOString(),
      };
      await updateSessionRow(runtime.userId, runtime.browserSessionId, {
        status: "waiting_for_user",
        metadata: {
          ...input.sessionMetadata,
          pendingHandoff: handoffPayload,
        },
      });
      const trace = makeTrace({
        browserSessionId: runtime.browserSessionId,
        url: beforeObservation.url,
        tabId: tab.tabId,
        tabTitle: beforeObservation.title,
        actionType: request.action,
        targetDescription: targetDesc,
        status: "waiting_for_user",
        durationMs: Date.now() - startedAt,
        verificationStatus: "NOT_VERIFIED",
        screenshotId: beforeObservation.screenshotId,
        error: handoffPayload.message,
      });
      return {
        ok: false,
        status: "waiting_for_user",
        browserSessionId: runtime.browserSessionId,
        tabId: tab.tabId,
        tabTitle: beforeObservation.title,
        url: beforeObservation.url,
        actionType: request.action,
        targetDescription: targetDesc,
        durationMs: trace.durationMs,
        observation: beforeObservation,
        grounding,
        handoffRequired: handoffPayload,
        verification: {
          status: "NOT_VERIFIED",
          verified: false,
          reason: handoffPayload.message,
          checks: [
            {
              name: "auth_or_captcha_handoff",
              passed: false,
              detail: handoffPayload.message,
            },
          ],
          urlChanged: false,
          domChanged: false,
          networkOk: true,
        },
        trace,
        error: handoffPayload.message,
      };
    }
  }

  // Consequential action approval gate
  const approvalClass = classifyConsequentialBrowserAction({
    request,
    targetDescription: targetDesc,
    currentUrl: beforeObservation.url,
  });
  const currentRequestHash = crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        action: request.action,
        target: request.target ?? null,
        selector: request.selector ?? null,
        text: request.text ?? null,
        value: request.value ?? null,
        key: request.key ?? null,
        url: beforeObservation.url,
      }),
    )
    .digest("hex");

  const approvalMatches =
    Boolean(request.approvedActionId) &&
    input.pendingApproval?.approvalId === request.approvedActionId &&
    (!input.pendingApproval?.paramsHash ||
      (request.approvedParamsHash
        ? request.approvedParamsHash === input.pendingApproval.paramsHash &&
          request.approvedParamsHash === currentRequestHash
        : currentRequestHash === input.pendingApproval.paramsHash));

  if (
    approvalClass.requiresApproval &&
    approvalClass.category &&
    !approvalMatches &&
    !request.bypassApprovalForTest
  ) {
    const activeInputValues = await tab.page
      .evaluate(() => {
        const doc = (globalThis as any).document;
        const nodes = doc?.querySelectorAll?.("textarea, input, [contenteditable='true']") ?? [];
        const scored: Array<{ score: number; text: string }> = [];
        for (let i = 0; i < nodes.length && scored.length < 10; i += 1) {
          const el = nodes[i];
          const tag = String(el?.tagName || "").toLowerCase();
          const t = String(el?.getAttribute?.("type") || "text").toLowerCase();
          if (t === "password" || t === "hidden" || t === "search") continue;
          const v = String(
            tag === "input" || tag === "textarea" ? el?.value || "" : el?.innerText || "",
          ).trim();
          if (!v) continue;
          const hint = [
            el?.getAttribute?.("id") || "",
            el?.getAttribute?.("name") || "",
            el?.getAttribute?.("placeholder") || "",
            el?.getAttribute?.("aria-label") || "",
          ]
            .join(" ")
            .toLowerCase();
          if (/\b(search|filter|query)\b/.test(hint)) continue;
          let score = tag === "textarea" || el?.isContentEditable ? 3 : 1;
          if (/\b(message|dm|draft|compose|reply|comment|post|body|caption)\b/.test(hint)) {
            score += 4;
          }
          scored.push({ score, text: v.slice(0, 280) });
        }
        scored.sort((a, b) => b.score - a.score || b.text.length - a.text.length);
        return scored.slice(0, 6).map((s) => s.text);
      })
      .catch(() => [] as string[]);

    const approvalDetails = extractConsequentialApprovalDetails({
      request,
      targetDescription: targetDesc,
      visibleTextExcerpt: beforeObservation.dom.visibleTextExcerpt,
      activeInputValues,
    });
    const approvalPayload: BrowserApprovalGatePayload = {
      approvalId: `apr-${crypto.randomUUID().slice(0, 10)}`,
      browserSessionId: runtime.browserSessionId,
      tabId: tab.tabId,
      actionType: request.action,
      category: approvalClass.category,
      targetDescription: targetDesc,
      url: beforeObservation.url,
      riskTier: "high",
      paramsHash: currentRequestHash,
      ...(Object.keys(approvalDetails).length > 0
        ? { actionDetails: approvalDetails }
        : {}),
      reason:
        input.pendingApproval?.approvalId === request.approvedActionId &&
        input.pendingApproval?.paramsHash
          ? "Previously granted approval is invalid because action parameters or target URL changed."
          : approvalClass.reason ||
            "Consequential browser action requires explicit user approval.",
      requestedAt: new Date().toISOString(),
      pendingRequest: request,
    };
    await updateSessionRow(runtime.userId, runtime.browserSessionId, {
      status: "waiting_for_approval",
      metadata: {
        ...input.sessionMetadata,
        pendingApproval: approvalPayload,
      },
    });
    const trace = makeTrace({
      browserSessionId: runtime.browserSessionId,
      url: beforeObservation.url,
      tabId: tab.tabId,
      tabTitle: beforeObservation.title,
      actionType: request.action,
      targetDescription: targetDesc,
      status: "waiting_for_approval",
      durationMs: Date.now() - startedAt,
      verificationStatus: "NOT_VERIFIED",
      screenshotId: beforeObservation.screenshotId,
      modelUsed: grounding?.modelUsed,
      confidence: grounding?.confidence,
      error: approvalPayload.reason,
    });
    return {
      ok: false,
      status: "waiting_for_approval",
      browserSessionId: runtime.browserSessionId,
      tabId: tab.tabId,
      tabTitle: beforeObservation.title,
      url: beforeObservation.url,
      actionType: request.action,
      targetDescription: targetDesc,
      durationMs: trace.durationMs,
      observation: beforeObservation,
      grounding,
      approvalRequired: approvalPayload,
      verification: {
        status: "NOT_VERIFIED",
        verified: false,
        reason: approvalPayload.reason,
        checks: [
          {
            name: "consequential_approval_gate",
            passed: false,
            detail: approvalPayload.reason,
          },
        ],
        urlChanged: false,
        domChanged: false,
        networkOk: true,
      },
      trace,
    };
  }

  const beforeShotForDiff = beforeObservation.screenshotId
    ? await store.loadScreenshotAsync(
        runtime.userId,
        beforeObservation.screenshotId,
        runtime.browserSessionId,
        beforeObservation.storageKey,
      )
    : null;

  const formatKeyCombo = (key?: string, modifiers?: string[]): string => {
    const cleanKey = (key || "Enter").trim();
    if (modifiers && modifiers.length > 0 && !cleanKey.includes("+")) {
      return `${modifiers.join("+")}+${cleanKey}`;
    }
    return cleanKey;
  };

  let actionOverlay: Partial<BrowserOverlayState> = {};

  // Execute the grounded action in Playwright
  const performExecution = async () => {
    const nowStr = new Date().toISOString();
    const isSensitiveTarget = Boolean(
      grounding?.element?.isSensitive || beforeObservation.dom.activeInputElement?.isSensitive,
    );

    if (
      (request.action === "press" || request.action === "keyboard_shortcut") &&
      !grounding?.element &&
      !request.selector &&
      !grounding?.coordinate
    ) {
      const combo = formatKeyCombo(request.key, request.modifiers);
      await tab!.page.keyboard.press(combo);
      actionOverlay.keyboard = {
        kind: request.action === "keyboard_shortcut" ? "shortcut" : "press",
        label: combo,
        isSensitive: isSensitiveTarget,
        timestamp: nowStr,
      };
      return;
    }

    if (request.action === "type" && !grounding?.element && !request.selector && !grounding?.coordinate) {
      const typed = request.text ?? request.value ?? "";
      await tab!.page.keyboard.type(typed, { delay: 15 });
      actionOverlay.keyboard = {
        kind: "type",
        label: isSensitiveTarget ? "Typed into sensitive field" : `Typed ${typed.length} chars`,
        isSensitive: isSensitiveTarget,
        timestamp: nowStr,
      };
      return;
    }

    if (grounding?.coordinate) {
      const cx = grounding.coordinate.x;
      const cy = grounding.coordinate.y;
      actionOverlay.cursor = { x: cx, y: cy, timestamp: nowStr };

      if (request.action === "hover" || request.action === "mouse_move") {
        await tab!.page.mouse.move(cx, cy, { steps: 6 });
        return;
      }
      if (request.action === "double_click") {
        if (typeof tab!.page.mouse.dblclick === "function") {
          await tab!.page.mouse.dblclick(cx, cy);
        } else {
          await tab!.page.mouse.click(cx, cy, { clickCount: 2 });
        }
        actionOverlay.lastClick = {
          x: cx,
          y: cy,
          button: "left",
          clickCount: 2,
          label: targetDesc,
          timestamp: nowStr,
        };
        return;
      }
      if (request.action === "right_click") {
        await tab!.page.mouse.click(cx, cy, { button: "right" });
        actionOverlay.lastClick = {
          x: cx,
          y: cy,
          button: "right",
          clickCount: 1,
          label: targetDesc,
          timestamp: nowStr,
        };
        return;
      }
      await tab!.page.mouse.click(cx, cy);
      actionOverlay.lastClick = {
        x: cx,
        y: cy,
        button: "left",
        clickCount: 1,
        label: targetDesc,
        timestamp: nowStr,
      };
      if ((request.action === "fill" || request.action === "type") && (request.text !== undefined || request.value !== undefined)) {
        const val = request.text ?? request.value ?? "";
        await tab!.page.keyboard.type(val, { delay: 15 });
        actionOverlay.keyboard = {
          kind: request.action,
          label: isSensitiveTarget ? "Entered sensitive input" : `Entered ${val.length} chars`,
          isSensitive: isSensitiveTarget,
          timestamp: nowStr,
        };
      } else if (request.action === "press" || request.action === "keyboard_shortcut") {
        const combo = formatKeyCombo(request.key, request.modifiers);
        await tab!.page.keyboard.press(combo);
        actionOverlay.keyboard = {
          kind: request.action === "keyboard_shortcut" ? "shortcut" : "press",
          label: combo,
          isSensitive: isSensitiveTarget,
          timestamp: nowStr,
        };
      }
      return;
    }

    const locator = buildPlaywrightLocator(
      tab!.page,
      grounding?.element,
      request.selector,
    );
    await locator.scrollIntoViewIfNeeded({ timeout: 4000 }).catch(() => undefined);
    const resolvedBox =
      (await locator.boundingBox?.({ timeout: 2500 }).catch(() => null)) ??
      grounding?.element?.boundingBox ??
      null;
    const centerPt = resolvedBox
      ? {
          x: Math.round(resolvedBox.x + resolvedBox.width / 2),
          y: Math.round(resolvedBox.y + resolvedBox.height / 2),
        }
      : null;
    if (centerPt) {
      actionOverlay.cursor = { x: centerPt.x, y: centerPt.y, timestamp: nowStr };
    }

    if (request.action === "hover") {
      if (typeof locator.hover === "function") {
        await locator.hover({ timeout: 6000 });
      } else if (centerPt) {
        await tab!.page.mouse.move(centerPt.x, centerPt.y, { steps: 5 });
      }
    } else if (request.action === "mouse_move") {
      if (!centerPt) {
        throw new Error("Could not resolve bounding box for mouse_move target.");
      }
      await tab!.page.mouse.move(centerPt.x, centerPt.y, { steps: 6 });
    } else if (request.action === "double_click") {
      if (typeof locator.dblclick === "function") {
        await locator.dblclick({ timeout: 6000 });
      } else if (centerPt) {
        await tab!.page.mouse.click(centerPt.x, centerPt.y, { clickCount: 2 });
      } else {
        await locator.click({ clickCount: 2, timeout: 6000 });
      }
      if (centerPt) {
        actionOverlay.lastClick = {
          x: centerPt.x,
          y: centerPt.y,
          button: "left",
          clickCount: 2,
          label: targetDesc,
          timestamp: nowStr,
        };
      }
    } else if (request.action === "right_click") {
      await locator.click({ button: "right", timeout: 6000 });
      if (centerPt) {
        actionOverlay.lastClick = {
          x: centerPt.x,
          y: centerPt.y,
          button: "right",
          clickCount: 1,
          label: targetDesc,
          timestamp: nowStr,
        };
      }
    } else if (request.action === "click" || request.action === "submit") {
      await locator.click({ timeout: 6000 });
      if (centerPt) {
        actionOverlay.lastClick = {
          x: centerPt.x,
          y: centerPt.y,
          button: "left",
          clickCount: 1,
          label: targetDesc,
          timestamp: nowStr,
        };
      }
    } else if (request.action === "fill") {
      const val = request.text ?? request.value ?? "";
      await locator.fill(val, { timeout: 6000 });
      if (centerPt) {
        actionOverlay.lastClick = {
          x: centerPt.x,
          y: centerPt.y,
          button: "left",
          clickCount: 1,
          label: targetDesc,
          timestamp: nowStr,
        };
      }
      actionOverlay.keyboard = {
        kind: "fill",
        label: isSensitiveTarget ? "Filled sensitive field" : `Filled ${val.length} chars`,
        isSensitive: isSensitiveTarget,
        timestamp: nowStr,
      };
    } else if (request.action === "type") {
      const val = request.text ?? request.value ?? "";
      await locator.click({ timeout: 4000 }).catch(() => undefined);
      await locator.type(val, { delay: 15 });
      if (centerPt) {
        actionOverlay.lastClick = {
          x: centerPt.x,
          y: centerPt.y,
          button: "left",
          clickCount: 1,
          label: targetDesc,
          timestamp: nowStr,
        };
      }
      actionOverlay.keyboard = {
        kind: "type",
        label: isSensitiveTarget ? "Typed sensitive input" : `Typed ${val.length} chars`,
        isSensitive: isSensitiveTarget,
        timestamp: nowStr,
      };
    } else if (request.action === "select") {
      await locator.selectOption(request.value ?? request.text ?? "", {
        timeout: 6000,
      });
      if (centerPt) {
        actionOverlay.lastClick = {
          x: centerPt.x,
          y: centerPt.y,
          button: "left",
          clickCount: 1,
          label: targetDesc,
          timestamp: nowStr,
        };
      }
    } else if (request.action === "press" || request.action === "keyboard_shortcut") {
      const combo = formatKeyCombo(request.key, request.modifiers);
      await locator.click({ timeout: 4000 }).catch(() => undefined);
      await tab!.page.keyboard.press(combo);
      actionOverlay.keyboard = {
        kind: request.action === "keyboard_shortcut" ? "shortcut" : "press",
        label: combo,
        isSensitive: isSensitiveTarget,
        timestamp: nowStr,
      };
    }
  };

  let actionSucceeded = false;
  let actionError: string | undefined;
  let recoveryAttempts: BrowserRecoveryAttempt[] | undefined;
  let failureClassification: BrowserFailureClassification | undefined;

  try {
    await performExecution();
    actionSucceeded = true;
  } catch (err) {
    actionError = err instanceof Error ? err.message : String(err);
    const recovery = await attemptBoundedBrowserRecovery({
      runtime,
      tab,
      request,
      store,
      failureReason: actionError,
      enableBackoff: true,
    });
    recoveryAttempts = recovery.attempts;
    failureClassification = recovery.classification;
    // Re-observe explicitly after any failed action before recovery retry
    await captureThreeLayerObservation({
      runtime,
      tab,
      store,
      forceFresh: true,
      observationMode: request.observationMode,
      screenshotTrigger: "ambiguity",
      allowScreenshotCapture: request.allowScreenshotCapture,
    }).catch(() => undefined);

    if (
      recovery.recovered &&
      request.action !== "submit" &&
      recovery.classification !== "human_handoff" &&
      recovery.classification !== "fatal"
    ) {
      try {
        await performExecution();
        actionSucceeded = true;
        actionError = undefined;
        failureClassification = undefined;
      } catch (retryErr) {
        actionError =
          retryErr instanceof Error ? retryErr.message : String(retryErr);
        failureClassification = classifyBrowserFailure(actionError);
      }
    }
  }

  await tab.page.waitForTimeout(200);
  if (runtime.inFlightDownloadPromises && runtime.inFlightDownloadPromises.length > 0) {
    const inFlight = runtime.inFlightDownloadPromises.splice(
      0,
      runtime.inFlightDownloadPromises.length,
    );
    await Promise.allSettled(inFlight);
  }
  const capturedDownloads =
    runtime.pendingCapturedDownloads && runtime.pendingCapturedDownloads.length > 0
      ? runtime.pendingCapturedDownloads.splice(0, runtime.pendingCapturedDownloads.length)
      : undefined;
  await syncAllTabs(runtime);
  const afterCaptured = await captureThreeLayerObservation({
    runtime,
    tab,
    store,
    forceFresh: true,
    observationMode: request.observationMode,
    screenshotTrigger: request.verify ? "verification" : request.screenshotTrigger,
    allowScreenshotCapture: request.allowScreenshotCapture,
    onScreenshotBudgetCheck: input.onScreenshotBudgetCheck,
    onScreenshotCaptured: input.onScreenshotCaptured,
  });
  await persistCookies();

  const unexpectedState = detectUnexpectedPageState({
    before: beforeObservation,
    after: afterCaptured.observation,
    expectedUrlPrefix: request.expectedUrlPrefix,
  });

  const verification = verifyBrowserActionOutcome({
    request,
    beforeObservation,
    afterObservation: afterCaptured.observation,
    beforeScreenshot: beforeShotForDiff,
    afterScreenshot: afterCaptured.screenshot,
    actionSucceeded,
    actionError:
      actionError ||
      (unexpectedState.unexpectedNavigation
        ? unexpectedState.reasons.join(" ")
        : undefined),
    isFixture: input.isFixture,
  });

  const finalStatus: BrowserActionResult["status"] = verification.verified
    ? "completed"
    : "failed";
  const trace = makeTrace({
    browserSessionId: runtime.browserSessionId,
    url: afterCaptured.observation.url,
    tabId: tab.tabId,
    tabTitle: afterCaptured.observation.title,
    actionType: request.action,
    targetDescription: targetDesc,
    status: finalStatus,
    durationMs: Date.now() - startedAt,
    verificationStatus: verification.status,
    screenshotId: afterCaptured.observation.screenshotId,
    modelUsed: grounding?.modelUsed,
    confidence: grounding?.confidence,
    error: !verification.verified ? verification.reason : undefined,
  });

  actionOverlay.viewport = afterCaptured.observation.viewport;
  actionOverlay.activeTabId = tab.tabId;
  actionOverlay.activeInputElement =
    afterCaptured.observation.dom.activeInputElement ?? null;
  if (afterCaptured.observation.url !== beforeObservation.url) {
    actionOverlay.navigation = {
      url: afterCaptured.observation.url,
      title: afterCaptured.observation.title,
      transitionType: "page_load",
      timestamp: new Date().toISOString(),
    };
  }

  return {
    ok: verification.verified,
    status: finalStatus,
    browserSessionId: runtime.browserSessionId,
    tabId: tab.tabId,
    tabTitle: afterCaptured.observation.title,
    url: afterCaptured.observation.url,
    actionType: request.action,
    targetDescription: targetDesc,
    durationMs: trace.durationMs,
    observation: afterCaptured.observation,
    verification,
    grounding,
    overlay: actionOverlay,
    ...(capturedDownloads ? { capturedDownloads } : {}),
    ...(unexpectedState.detected ? { unexpectedState } : {}),
    ...(recoveryAttempts ? { recoveryAttempts } : {}),
    ...(failureClassification ? { failureClassification } : {}),
    trace,
    ...(trace.error ? { error: trace.error } : {}),
  };
}
