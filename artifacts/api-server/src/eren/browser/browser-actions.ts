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
      request.expectedViewport,
  );
  const beforeObservation =
    cachedBefore && beforeObservationFresh && !hasStalePrecondition
      ? cachedBefore
      : (
          await captureThreeLayerObservation({
            runtime,
            tab,
            store,
            persist: false,
            forceFresh: !beforeObservationFresh && !hasStalePrecondition,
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

  // Scroll
  if (request.action === "scroll") {
    const dir = request.scrollDirection ?? "down";
    const px = Math.max(80, Math.min(4000, request.scrollPixels ?? 520));
    await tab.page.evaluate(
      (arg: { dir: string; px: number }) => {
        const win = (globalThis as any).window;
        const doc = (globalThis as any).document;
        if (!win) return;
        if (arg.dir === "top") win.scrollTo(0, 0);
        else if (arg.dir === "bottom")
          win.scrollTo(0, doc?.documentElement?.scrollHeight || 99999);
        else if (arg.dir === "up") win.scrollBy(0, -arg.px);
        else win.scrollBy(0, arg.px);
      },
      { dir, px },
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
      actionType: "scroll",
      targetDescription: trace.targetDescription,
      durationMs: trace.durationMs,
      observation: captured.observation,
      verification,
      trace,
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

  // Interactive element actions: click, type, fill, select, press, submit
  const needsElementTarget =
    request.action !== "press" || Boolean(request.target || request.selector || request.coordinates);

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

  // Execute the grounded action in Playwright
  const performExecution = async () => {
    if (request.action === "press" && !grounding?.element && !request.selector) {
      await tab!.page.keyboard.press(request.key || "Enter");
      return;
    }

    if (grounding?.coordinate) {
      await tab!.page.mouse.click(grounding.coordinate.x, grounding.coordinate.y);
      if ((request.action === "fill" || request.action === "type") && request.text !== undefined) {
        await tab!.page.keyboard.type(request.text, { delay: 15 });
      }
      return;
    }

    const locator = buildPlaywrightLocator(
      tab!.page,
      grounding?.element,
      request.selector,
    );
    await locator.scrollIntoViewIfNeeded({ timeout: 4000 }).catch(() => undefined);

    if (request.action === "click" || request.action === "submit") {
      await locator.click({ timeout: 6000 });
    } else if (request.action === "fill") {
      await locator.fill(request.text ?? request.value ?? "", { timeout: 6000 });
    } else if (request.action === "type") {
      await locator.click({ timeout: 4000 }).catch(() => undefined);
      await locator.type(request.text ?? request.value ?? "", { delay: 15 });
    } else if (request.action === "select") {
      await locator.selectOption(request.value ?? request.text ?? "", {
        timeout: 6000,
      });
    } else if (request.action === "press") {
      await locator.click({ timeout: 4000 }).catch(() => undefined);
      await tab!.page.keyboard.press(request.key || "Enter");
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
    ...(unexpectedState.detected ? { unexpectedState } : {}),
    ...(recoveryAttempts ? { recoveryAttempts } : {}),
    ...(failureClassification ? { failureClassification } : {}),
    trace,
    ...(trace.error ? { error: trace.error } : {}),
  };
}
