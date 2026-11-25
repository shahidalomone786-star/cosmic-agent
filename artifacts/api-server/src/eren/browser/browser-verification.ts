import {
  compareObservationSnapshots,
  compareScreenshotBuffers,
} from "./browser-observation";
import type {
  BrowserActionRequest,
  BrowserObservationSnapshot,
  BrowserScreenshotArtifact,
  BrowserVerificationReport,
} from "./browser-types";

export function verifyBrowserActionOutcome(input: {
  request: BrowserActionRequest;
  beforeObservation: BrowserObservationSnapshot | null;
  afterObservation: BrowserObservationSnapshot;
  beforeScreenshot?: BrowserScreenshotArtifact | null;
  afterScreenshot?: BrowserScreenshotArtifact | null;
  actionSucceeded: boolean;
  actionError?: string;
  isFixture?: boolean;
}): BrowserVerificationReport {
  const { request, beforeObservation, afterObservation } = input;
  const diff = compareObservationSnapshots(beforeObservation, afterObservation);
  const visualDiff = compareScreenshotBuffers(
    input.beforeScreenshot,
    input.afterScreenshot,
  );
  const checks: Array<{ name: string; passed: boolean; detail: string }> = [];

  if (!input.actionSucceeded) {
    return {
      status: "NOT_VERIFIED",
      verified: false,
      reason: input.actionError || `Action '${request.action}' failed before verification.`,
      checks: [
        {
          name: "action_execution",
          passed: false,
          detail: input.actionError || "Execution failed.",
        },
      ],
      urlChanged: diff.urlChanged,
      domChanged: diff.domChanged,
      visualChanged: visualDiff.visualChanged,
      visualDiffRatio: visualDiff.diffRatio,
      beforeScreenshotId: beforeObservation?.screenshotId ?? null,
      afterScreenshotId: afterObservation.screenshotId ?? null,
      networkOk: false,
    };
  }

  const mainStatus = afterObservation.network.mainDocumentStatus;
  const httpOk =
    typeof mainStatus === "number" ? mainStatus >= 200 && mainStatus < 400 : true;
  if (request.action === "navigate" || request.verify?.requireHttpOk) {
    checks.push({
      name: "http_status",
      passed: httpOk,
      detail:
        typeof mainStatus === "number"
          ? `Main document HTTP ${mainStatus}`
          : "No main HTTP error recorded",
    });
  }

  if (request.verify?.expectedUrlIncludes) {
    const needle = request.verify.expectedUrlIncludes.toLowerCase();
    const matched = afterObservation.url.toLowerCase().includes(needle);
    checks.push({
      name: "expected_url",
      passed: matched,
      detail: matched
        ? `URL includes '${request.verify.expectedUrlIncludes}'`
        : `Expected URL to include '${request.verify.expectedUrlIncludes}', got '${afterObservation.url}'`,
    });
  }

  if (request.verify?.expectedText) {
    const needle = request.verify.expectedText.toLowerCase();
    const haystack = [
      afterObservation.title,
      ...afterObservation.dom.headings,
      afterObservation.dom.visibleTextExcerpt,
      afterObservation.ocrTextExcerpt ?? "",
    ]
      .join(" ")
      .toLowerCase();
    const matched = haystack.includes(needle);
    checks.push({
      name: "expected_text",
      passed: matched,
      detail: matched
        ? `Visible text contains '${request.verify.expectedText}'`
        : `Expected visible text '${request.verify.expectedText}' not found`,
    });
  }

  if (request.verify?.expectedSelector) {
    const sel = request.verify.expectedSelector.toLowerCase();
    const matched = afterObservation.dom.interactiveElements.some(
      (e) =>
        e.selectorHint.toLowerCase().includes(sel) ||
        e.accessibleName.toLowerCase().includes(sel) ||
        (e.testId?.toLowerCase() ?? "") === sel,
    );
    checks.push({
      name: "expected_selector",
      passed: matched,
      detail: matched
        ? `Element matching '${request.verify.expectedSelector}' is present`
        : `Element matching '${request.verify.expectedSelector}' was not found`,
    });
  }

  if (request.verify?.requireDomChange) {
    const changed = diff.domChanged || diff.urlChanged;
    checks.push({
      name: "state_transition",
      passed: changed,
      detail: changed
        ? "Page DOM or URL changed after action"
        : "No DOM or URL change detected after action",
    });
  }

  if (request.verify?.requireVisualChange) {
    const changed = visualDiff.visualChanged || diff.urlChanged || diff.domChanged;
    checks.push({
      name: "visual_state_transition",
      passed: changed,
      detail: changed
        ? `Visual state transitioned (visualChanged=${visualDiff.visualChanged}, diffRatio=${visualDiff.diffRatio})`
        : "No visual screenshot or DOM change detected after action",
    });
  }

  if (diff.newValidationErrors.length > 0) {
    checks.push({
      name: "form_validation",
      passed: false,
      detail: `Form validation errors appeared: ${diff.newValidationErrors.join("; ")}`,
    });
  }

  if (checks.length === 0) {
    checks.push({
      name: "observation_captured",
      passed: true,
      detail: `Observed ${afterObservation.url} (${afterObservation.dom.interactiveElements.length} interactive elements)`,
    });
  }

  const allPassed = checks.every((c) => c.passed);
  const failedChecks = checks.filter((c) => !c.passed);

  return {
    status: !allPassed ? "NOT_VERIFIED" : input.isFixture ? "FIXTURE" : "REAL",
    verified: allPassed,
    reason: allPassed
      ? checks.map((c) => c.detail).join(" · ")
      : failedChecks.map((c) => c.detail).join(" · "),
    checks,
    urlChanged: diff.urlChanged,
    domChanged: diff.domChanged,
    visualChanged: visualDiff.visualChanged,
    visualDiffRatio: visualDiff.diffRatio,
    beforeScreenshotId: beforeObservation?.screenshotId ?? null,
    afterScreenshotId: afterObservation.screenshotId ?? null,
    networkOk: httpOk && diff.newHttpErrorsCount === 0,
  };
}
