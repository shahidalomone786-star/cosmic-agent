import type { LiveSessionRuntime, LiveTabRuntime } from "./browser-lifecycle";
import {
  BrowserObservationStore,
  captureThreeLayerObservation,
} from "./browser-observation";
import type {
  BrowserActionRequest,
  BrowserFailureClassification,
  BrowserObservationSnapshot,
  BrowserRecoveryAttempt,
  DomIntelligenceSnapshot,
} from "./browser-types";

const DISMISS_SELECTORS = [
  'button[aria-label*="close" i]',
  'button[aria-label*="dismiss" i]',
  'button:has-text("Close")',
  'button:has-text("Dismiss")',
  '[data-testid*="close"]',
  ".modal-close",
];

export function computeRetryBackoffMs(input: {
  attempt: number;
  baseMs?: number;
  maxMs?: number;
  jitterRatio?: number;
  randomValue?: number;
}): number {
  const attempt = Math.max(0, Math.floor(input.attempt));
  const baseMs = Math.max(25, input.baseMs ?? 300);
  const maxMs = Math.max(baseMs, input.maxMs ?? 15_000);
  const exponential = Math.min(maxMs, baseMs * 2 ** attempt);
  const jitterRatio = Math.max(0, Math.min(0.5, input.jitterRatio ?? 0.2));
  const rnd =
    typeof input.randomValue === "number" && Number.isFinite(input.randomValue)
      ? input.randomValue
      : Math.random();
  const jitterOffset = (rnd * 2 - 1) * jitterRatio * exponential;
  return Math.max(10, Math.min(maxMs, Math.round(exponential + jitterOffset)));
}

export function classifyBrowserFailure(
  reason: string,
  domSignals?: DomIntelligenceSnapshot["signals"],
): BrowserFailureClassification {
  if (
    domSignals?.captchaDetected ||
    domSignals?.mfaDetected ||
    domSignals?.loginWallDetected ||
    /captcha|mfa|2fa|otp|login required|human verification|authentication required|approval required/i.test(
      reason,
    )
  ) {
    return "human_handoff";
  }
  if (
    /SSRF|blocked by browser policy|non-idempotent.*uncertain|BudgetExceeded|maxRuntimeMs|cancelled|aborted|closed|expired/i.test(
      reason,
    )
  ) {
    return "fatal";
  }
  if (
    /low_confidence|ambiguous|target_not_found|could not locate|stale_coordinates|unparseable/i.test(
      reason,
    )
  ) {
    return "escalate_model";
  }
  return "retryable";
}

export async function attemptBoundedBrowserRecovery(input: {
  runtime: LiveSessionRuntime;
  tab: LiveTabRuntime;
  request: BrowserActionRequest;
  store: BrowserObservationStore;
  failureReason: string;
  attemptIndex?: number;
  enableBackoff?: boolean;
  backoffBaseMs?: number;
}): Promise<{
  recovered: boolean;
  classification: BrowserFailureClassification;
  attempts: BrowserRecoveryAttempt[];
  observation: BrowserObservationSnapshot;
}> {
  const attempts: BrowserRecoveryAttempt[] = [];
  const { page, telemetry } = input.tab;

  // 0. Optional exponential backoff + jitter for transient network / timing failures
  if (
    input.enableBackoff &&
    /timeout|network|ECONN|5\d\d|loading|temporar/i.test(input.failureReason)
  ) {
    const backoffMs = computeRetryBackoffMs({
      attempt: input.attemptIndex ?? 0,
      baseMs: input.backoffBaseMs ?? 250,
      maxMs: 4_000,
    });
    await page.waitForTimeout(backoffMs);
    attempts.push({
      strategy: "backoff_wait",
      attempted: true,
      recovered: true,
      backoffMs,
      detail: `Applied exponential backoff (${backoffMs}ms) before retrying.`,
    });
  }

  // 1. Settle wait if page still has inflight requests
  if (telemetry.isLikelyLoading) {
    await page.waitForTimeout(800);
    attempts.push({
      strategy: "settle_wait",
      attempted: true,
      recovered: !telemetry.isLikelyLoading,
      detail: telemetry.isLikelyLoading
        ? "Waited 800ms; requests still active."
        : "Page settled after inflight network activity finished.",
    });
  }

  // 2. Dismiss blocking modal / overlay if obscured or intercepted
  if (/obscured|intercept|overlay|timeout|not visible/i.test(input.failureReason)) {
    let dismissed = false;
    try {
      await page.keyboard.press("Escape");
      await page.waitForTimeout(200);
      dismissed = true;
    } catch {
      dismissed = false;
    }
    if (!dismissed) {
      for (const sel of DISMISS_SELECTORS) {
        try {
          const loc = page.locator(sel).first();
          if ((await loc.count()) > 0 && (await loc.isVisible())) {
            await loc.click({ timeout: 1500 });
            dismissed = true;
            break;
          }
        } catch {
          // continue trying safe close buttons
        }
      }
    }
    attempts.push({
      strategy: "dismiss_overlay",
      attempted: true,
      recovered: dismissed,
      detail: dismissed
        ? "Attempted overlay dismissal via Escape / close control."
        : "No dismissible overlay control found.",
    });
  }

  // 3. Scroll viewport slightly if target might be below fold
  if (/not found|outside viewport|not visible/i.test(input.failureReason)) {
    try {
      await page.evaluate(() => {
        const win = (globalThis as any).window;
        win?.scrollBy?.(0, Math.round((win?.innerHeight || 800) * 0.6));
      });
      await page.waitForTimeout(200);
      attempts.push({
        strategy: "scroll_into_view",
        attempted: true,
        recovered: true,
        detail: "Scrolled viewport to expose off-screen interactive controls.",
      });
    } catch {
      attempts.push({
        strategy: "scroll_into_view",
        attempted: true,
        recovered: false,
        detail: "Viewport scroll failed.",
      });
    }
  }

  // 4. Reload ONLY for strictly read-only operations (never blindly resubmit mutations)
  const isReadOnlyAction =
    input.request.action === "navigate" ||
    input.request.action === "observe" ||
    input.request.action === "wait" ||
    input.request.action === "screenshot";
  if (isReadOnlyAction && /timeout|crashed|blank/i.test(input.failureReason)) {
    try {
      await page.reload({ waitUntil: "domcontentloaded", timeout: 12_000 });
      attempts.push({
        strategy: "reload_reobserve",
        attempted: true,
        recovered: true,
        detail: "Reloaded non-mutating page and refreshed observation.",
      });
    } catch {
      attempts.push({
        strategy: "reload_reobserve",
        attempted: true,
        recovered: false,
        detail: "Page reload failed.",
      });
    }
  }

  const captured = await captureThreeLayerObservation({
    runtime: input.runtime,
    tab: input.tab,
    store: input.store,
    forceFresh: true,
    observationMode: input.request.observationMode,
    screenshotTrigger: "verification",
  });

  const classification = classifyBrowserFailure(
    input.failureReason,
    captured.observation.dom.signals,
  );
  if (classification === "human_handoff") {
    attempts.push({
      strategy: "escalate_handoff",
      attempted: true,
      recovered: false,
      detail: "Recovery halted: human verification or authentication required.",
    });
  }

  const recovered =
    classification !== "human_handoff" &&
    classification !== "fatal" &&
    attempts.some((a) => a.recovered);
  return {
    recovered,
    classification,
    attempts,
    observation: captured.observation,
  };
}
