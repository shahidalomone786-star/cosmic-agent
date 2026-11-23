import { randomUUID } from "node:crypto";
import type { ProjectDesignDna } from "../visual-foundry/design-dna";

export const EREN_MAX_VISUAL_QA_ITERATIONS = 3;

export type VisualQaViewportKey = "desktop" | "tablet" | "mobile";
export type VisualQaSeverity = "critical" | "high" | "medium" | "low";
export type VisualQaAssessmentSource = "automated_browser" | "ai_multimodal";
export type VisualQaVerificationStatus = "REAL" | "FIXTURE" | "NOT_VERIFIED";

export interface VisualQaScores {
  visual_hierarchy: number;
  typography: number;
  spacing: number;
  color_contrast: number;
  asset_consistency: number;
  responsiveness: number;
  interaction_quality: number;
  overall_score: number;
}

export interface VisualQaIssue {
  id: string;
  severity: VisualQaSeverity;
  category:
    | "visual_hierarchy"
    | "typography"
    | "spacing"
    | "color_contrast"
    | "asset_consistency"
    | "responsiveness"
    | "interaction_quality"
    | "accessibility"
    | "runtime";
  viewport: VisualQaViewportKey | "all";
  title: string;
  description: string;
  selector?: string;
  suggested_fix: string;
  assessment_source: VisualQaAssessmentSource;
}

export interface VisualQaFix {
  title: string;
  description: string;
  status: "applied" | "suggested";
  file_paths?: string[];
}

export interface VisualQaViewportDomMetrics {
  mainCount: number;
  navCount: number;
  headerCount: number;
  footerCount: number;
  h1Count: number;
  headingOrderSkips: number;
  unlabeledButtons: number;
  unlabeledLinks: number;
  unlabeledInputs: number;
  missingFocusVisibleTargets: number;
  smallMobileTapTargets: number;
  totalImages: number;
  brokenImages: number;
  missingAltImages: number;
  emptySections: number;
  clippedElements: number;
  overlappingPairs: number;
  lowContrastCount: number;
  lowContrastSamples: Array<{
    selector: string;
    ratio: number;
    required: number;
    textSample: string;
  }>;
  hasReducedMotionRule: boolean;
  hasAnimations: boolean;
  loadedFonts: string[];
  bodyFontSizePx: number;
  h1FontSizePx: number;
  interactiveControlsCount: number;
}

export interface VisualQaViewportWorkerCapture {
  viewport: VisualQaViewportKey;
  label: string;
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
  consoleErrors: string[];
  pageErrors: string[];
  failedRequests: string[];
  metrics: VisualQaViewportDomMetrics;
}

export interface VisualQaViewportSummary {
  viewport: VisualQaViewportKey;
  label: string;
  width: number;
  height: number;
  captured: boolean;
  horizontalOverflow: boolean;
  scrollWidth: number;
  innerWidth: number;
  consoleErrorCount: number;
  pageErrorCount: number;
  failedRequestCount: number;
  brokenImageCount: number;
  lowContrastCount: number;
  overlappingPairs: number;
  clippedElements: number;
  thumbnailBase64?: string;
  thumbnailMimeType?: "image/jpeg" | "image/png";
}

export interface VisualQaAutomatedChecksSummary {
  assessment_source: "automated_browser";
  target_url: string;
  viewports_checked: VisualQaViewportKey[];
  console_error_count: number;
  page_error_count: number;
  failed_request_count: number;
  horizontal_overflow_viewports: VisualQaViewportKey[];
  broken_images: number;
  missing_alt_images: number;
  low_contrast_samples_count: number;
  overlapping_pairs: number;
  clipped_elements: number;
  small_mobile_tap_targets: number;
  unlabeled_controls: number;
  missing_landmarks: string[];
  heading_hierarchy_ok: boolean;
  reduced_motion_supported: boolean;
  loaded_fonts: string[];
  checks_performed: string[];
  limitations: string[];
}

export interface VisualQaAiAssessment {
  assessment_source: "ai_multimodal";
  summary?: string;
  scores?: Partial<VisualQaScores>;
  observations?: string[];
  design_dna_alignment?: string;
}

export interface VisualQaRunRecord {
  id: string;
  iteration: number;
  max_iterations: number;
  entry_path: string;
  target_url: string;
  target_source: "active_dev_server" | "static_preview" | "fixture";
  verification_status: VisualQaVerificationStatus;
  passed: boolean;
  should_stop: boolean;
  stop_reason?:
    | "passed"
    | "max_iterations_reached"
    | "regression_detected"
    | "no_meaningful_delta"
    | "browser_unavailable"
    | "missing_screenshots"
    | "aborted";
  assessment_boundary: string;
  automated_checks: VisualQaAutomatedChecksSummary;
  automated_scores: VisualQaScores;
  ai_visual_assessment?: VisualQaAiAssessment | null;
  scores: VisualQaScores;
  critical_issues: VisualQaIssue[];
  issues: VisualQaIssue[];
  suggested_fixes: VisualQaFix[];
  fixes_applied: VisualQaFix[];
  viewports: VisualQaViewportSummary[];
  previous_overall_score?: number;
  score_delta?: number;
  warnings: string[];
  created_at: string;
  duration_ms: number;
}

export const VISUAL_QA_ASSESSMENT_BOUNDARY =
  "Automated browser checks inspect live DOM geometry, computed typography, image loading, landmarks, and luminance contrast heuristics in headless Chromium. They are NOT a substitute for full legal WCAG certification or human screen-reader testing; visual hierarchy and aesthetic taste judgments require multimodal screenshot review.";

function clampScore(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

export function buildVisualQaReport(input: {
  iteration: number;
  entryPath: string;
  targetUrl: string;
  targetSource: "active_dev_server" | "static_preview" | "fixture";
  verificationStatus: VisualQaVerificationStatus;
  captures: VisualQaViewportWorkerCapture[];
  designDna?: ProjectDesignDna | null;
  aiAssessment?: VisualQaAiAssessment | null;
  fixesApplied?: VisualQaFix[];
  previousRuns?: VisualQaRunRecord[];
  durationMs: number;
}): VisualQaRunRecord {
  const issues: VisualQaIssue[] = [];
  const viewports: VisualQaViewportSummary[] = [];
  const allConsoleErrors = new Set<string>();
  const allPageErrors = new Set<string>();
  const allFailedRequests = new Set<string>();
  const overflowViewports: VisualQaViewportKey[] = [];
  const loadedFonts = new Set<string>();

  let brokenImages = 0;
  let missingAltImages = 0;
  let lowContrastCount = 0;
  let overlappingPairs = 0;
  let clippedElements = 0;
  let smallTapTargets = 0;
  let unlabeledControls = 0;
  let missingMain = false;
  let missingNav = false;
  let missingH1 = false;
  let headingSkips = 0;
  let missingFocusVisible = 0;
  let hasAnimations = false;
  let hasReducedMotionRule = true;
  let emptySections = 0;

  let badTypographyScale = false;

  for (const cap of input.captures) {
    const m = cap.metrics;
    for (const e of cap.consoleErrors) allConsoleErrors.add(e);
    for (const e of cap.pageErrors) allPageErrors.add(e);
    for (const e of cap.failedRequests) allFailedRequests.add(e);
    for (const f of m.loadedFonts) loadedFonts.add(f);

    if (cap.horizontalOverflow) {
      overflowViewports.push(cap.viewport);
      issues.push({
        id: `overflow-${cap.viewport}`,
        severity: cap.viewport === "mobile" ? "critical" : "high",
        category: "responsiveness",
        viewport: cap.viewport,
        title: `Horizontal overflow detected at ${cap.cssWidth}px (${cap.viewport})`,
        description: `scrollWidth (${cap.scrollWidth}px) exceeds viewport width (${cap.innerWidth}px).`,
        suggested_fix:
          "Ensure containers use max-width: 100%, min-width: 0 on grid/flex children, and avoid fixed widths wider than viewport.",
        assessment_source: "automated_browser",
      });
    }

    if (m.brokenImages > 0) {
      brokenImages = Math.max(brokenImages, m.brokenImages);
      issues.push({
        id: `broken-img-${cap.viewport}`,
        severity: "critical",
        category: "asset_consistency",
        viewport: cap.viewport,
        title: `${m.brokenImages} broken image(s) failed to load`,
        description: "One or more <img> elements finished loading with naturalWidth === 0.",
        suggested_fix: "Verify local asset paths or Visual Foundry installs and provide valid image sources.",
        assessment_source: "automated_browser",
      });
    }

    if (m.missingAltImages > 0) {
      missingAltImages = Math.max(missingAltImages, m.missingAltImages);
      issues.push({
        id: `missing-alt-${cap.viewport}`,
        severity: "medium",
        category: "accessibility",
        viewport: cap.viewport,
        title: `${m.missingAltImages} image(s) missing alt attribute`,
        description: "Images without alt text fail basic screen-reader semantics.",
        suggested_fix: 'Add descriptive alt text or alt="" for purely decorative images.',
        assessment_source: "automated_browser",
      });
    }

    if (m.lowContrastCount > 0) {
      lowContrastCount = Math.max(lowContrastCount, m.lowContrastCount);
      const firstSample = m.lowContrastSamples[0];
      issues.push({
        id: `contrast-${cap.viewport}`,
        severity: m.lowContrastCount >= 3 || (firstSample && firstSample.ratio < 3.0) ? "critical" : "high",
        category: "color_contrast",
        viewport: cap.viewport,
        title: `${m.lowContrastCount} low-contrast text element(s) detected`,
        description: firstSample
          ? `Example '${firstSample.selector}' measured ~${firstSample.ratio}:1 vs ${firstSample.required}:1 heuristic target ("${firstSample.textSample}").`
          : "Computed text foreground vs background luminance fell below heuristic readability threshold.",
        selector: firstSample?.selector,
        suggested_fix: "Increase contrast between foreground text color and effective surface background.",
        assessment_source: "automated_browser",
      });
    }

    if (m.overlappingPairs > 0) {
      overlappingPairs = Math.max(overlappingPairs, m.overlappingPairs);
      issues.push({
        id: `overlap-${cap.viewport}`,
        severity: "high",
        category: "spacing",
        viewport: cap.viewport,
        title: `${m.overlappingPairs} overlapping layout element pair(s)`,
        description: `Sibling or interactive containers overlapped visibly at ${cap.cssWidth}px.`,
        suggested_fix: "Use explicit grid/flex gap spacing and avoid negative margins or unguarded absolute positioning.",
        assessment_source: "automated_browser",
      });
    }

    if (m.clippedElements > 0) {
      clippedElements = Math.max(clippedElements, m.clippedElements);
      issues.push({
        id: `clipped-${cap.viewport}`,
        severity: "high",
        category: "spacing",
        viewport: cap.viewport,
        title: `${m.clippedElements} clipped text/content box(es)`,
        description: "Container with overflow: hidden clips child content horizontally or vertically.",
        suggested_fix: "Allow container height to grow with content or handle text truncation cleanly with visible tooltip/wrap.",
        assessment_source: "automated_browser",
      });
    }

    if (cap.viewport === "mobile" && m.smallMobileTapTargets > 0) {
      smallTapTargets = m.smallMobileTapTargets;
      issues.push({
        id: "mobile-tap-targets",
        severity: "medium",
        category: "responsiveness",
        viewport: "mobile",
        title: `${m.smallMobileTapTargets} small mobile interactive target(s) (<40px)`,
        description: "Buttons or navigation links smaller than 40×40px are difficult to tap reliably on touch screens.",
        suggested_fix: "Ensure interactive buttons and links on mobile maintain at least 40×40px or 44×44px hit area.",
        assessment_source: "automated_browser",
      });
    }

    const unlabeledHere = m.unlabeledButtons + m.unlabeledLinks + m.unlabeledInputs;
    if (unlabeledHere > 0) {
      unlabeledControls = Math.max(unlabeledControls, unlabeledHere);
      issues.push({
        id: `unlabeled-${cap.viewport}`,
        severity: "high",
        category: "accessibility",
        viewport: cap.viewport,
        title: `${unlabeledHere} interactive control(s) lack accessible name`,
        description: `Found ${m.unlabeledButtons} unlabeled buttons, ${m.unlabeledLinks} unlabeled links, and ${m.unlabeledInputs} unlabeled inputs.`,
        suggested_fix: "Provide visible label text, <label for=...>, or aria-label on every interactive control.",
        assessment_source: "automated_browser",
      });
    }

    if (m.missingFocusVisibleTargets > 0) {
      missingFocusVisible = Math.max(missingFocusVisible, m.missingFocusVisibleTargets);
      issues.push({
        id: `focus-ring-${cap.viewport}`,
        severity: "medium",
        category: "interaction_quality",
        viewport: cap.viewport,
        title: `${m.missingFocusVisibleTargets} control(s) show no visible keyboard focus ring`,
        description: "Keyboard Tab probe detected interactive targets suppressing outline without focus-visible styling.",
        suggested_fix: "Define clear :focus-visible outline or ring styling on interactive elements.",
        assessment_source: "automated_browser",
      });
    }

    if (m.mainCount === 0) missingMain = true;
    if (m.navCount === 0 && m.interactiveControlsCount >= 4) missingNav = true;
    if (m.h1Count === 0) missingH1 = true;
    headingSkips = Math.max(headingSkips, m.headingOrderSkips);
    emptySections = Math.max(emptySections, m.emptySections);
    if (m.hasAnimations) {
      hasAnimations = true;
      if (!m.hasReducedMotionRule) hasReducedMotionRule = false;
    }
    if (m.h1FontSizePx > 0 && m.bodyFontSizePx > 0 && m.h1FontSizePx <= m.bodyFontSizePx * 1.15) {
      badTypographyScale = true;
    }

    viewports.push({
      viewport: cap.viewport,
      label: cap.label,
      width: cap.cssWidth,
      height: cap.cssHeight,
      captured: cap.dataBase64.length > 0,
      horizontalOverflow: cap.horizontalOverflow,
      scrollWidth: cap.scrollWidth,
      innerWidth: cap.innerWidth,
      consoleErrorCount: cap.consoleErrors.length,
      pageErrorCount: cap.pageErrors.length,
      failedRequestCount: cap.failedRequests.length,
      brokenImageCount: m.brokenImages,
      lowContrastCount: m.lowContrastCount,
      overlappingPairs: m.overlappingPairs,
      clippedElements: m.clippedElements,
      ...(cap.dataBase64
        ? {
            thumbnailBase64: cap.dataBase64,
            thumbnailMimeType: cap.mimeType,
          }
        : {}),
    });
  }

  if (allConsoleErrors.size > 0 || allPageErrors.size > 0) {
    issues.push({
      id: "runtime-errors",
      severity: "critical",
      category: "runtime",
      viewport: "all",
      title: `${allConsoleErrors.size + allPageErrors.size} runtime console/page error(s)`,
      description: [...allPageErrors, ...allConsoleErrors].slice(0, 3).join(" | "),
      suggested_fix: "Fix uncaught JavaScript exceptions and console errors before declaring QA passed.",
      assessment_source: "automated_browser",
    });
  }

  if (allFailedRequests.size > 0) {
    issues.push({
      id: "failed-network",
      severity: "high",
      category: "asset_consistency",
      viewport: "all",
      title: `${allFailedRequests.size} failed asset or network request(s)`,
      description: [...allFailedRequests].slice(0, 3).join(" | "),
      suggested_fix: "Ensure referenced scripts, stylesheets, fonts, and images resolve with HTTP 2xx.",
      assessment_source: "automated_browser",
    });
  }

  const missingLandmarks: string[] = [];
  if (missingMain) missingLandmarks.push("<main>");
  if (missingNav) missingLandmarks.push("<nav>");
  if (missingH1) missingLandmarks.push("<h1>");

  if (missingMain || missingH1) {
    issues.push({
      id: "semantic-landmarks",
      severity: "medium",
      category: "visual_hierarchy",
      viewport: "all",
      title: `Missing semantic landmark(s): ${missingLandmarks.join(", ")}`,
      description: "Primary document structure should include <main> and a single clear <h1> display heading.",
      suggested_fix: "Wrap primary content in <main> and ensure one visible <h1> defines the page hierarchy.",
      assessment_source: "automated_browser",
    });
  }

  if (headingSkips > 0) {
    issues.push({
      id: "heading-hierarchy",
      severity: "low",
      category: "accessibility",
      viewport: "all",
      title: `${headingSkips} skipped heading level(s)`,
      description: "Heading tags jump levels (e.g., h1 straight to h4) instead of descending cleanly.",
      suggested_fix: "Keep heading hierarchy sequential (h1 → h2 → h3) while using CSS classes for visual scale.",
      assessment_source: "automated_browser",
    });
  }

  if (badTypographyScale) {
    issues.push({
      id: "weak-type-scale",
      severity: "medium",
      category: "typography",
      viewport: "all",
      title: "Weak heading-to-body type contrast",
      description: "<h1> computed font size is too close to body font size, flattening hierarchy.",
      suggested_fix: "Increase <h1> display scale (e.g. >= 1.6x body font size) with tighter display tracking.",
      assessment_source: "automated_browser",
    });
  }

  if (hasAnimations && !hasReducedMotionRule) {
    issues.push({
      id: "missing-reduced-motion",
      severity: "medium",
      category: "interaction_quality",
      viewport: "all",
      title: "CSS animations lack prefers-reduced-motion media query",
      description: "Active CSS animations/transitions were detected without a prefers-reduced-motion override.",
      suggested_fix: "Add @media (prefers-reduced-motion: reduce) to disable non-essential transitions/animations.",
      assessment_source: "automated_browser",
    });
  }

  if (emptySections > 0) {
    issues.push({
      id: "empty-sections",
      severity: "medium",
      category: "visual_hierarchy",
      viewport: "all",
      title: `${emptySections} empty or collapsed visible section(s)`,
      description: "Rendered <section> or <main> container has minimal/zero text and zero media elements.",
      suggested_fix: "Populate the section or remove dead placeholder containers.",
      assessment_source: "automated_browser",
    });
  }

  // Deterministic automated scores (strictly computed from browser facts)
  const runtimePenalty = (allConsoleErrors.size + allPageErrors.size) * 18 + allFailedRequests.size * 10;
  const hierarchyScore = clampScore(
    100 - (missingMain ? 12 : 0) - (missingH1 ? 15 : 0) - emptySections * 10 - headingSkips * 6,
  );
  const typographyScore = clampScore(
    100 - (badTypographyScale ? 22 : 0) - headingSkips * 5 - (loadedFonts.size === 0 ? 4 : 0),
  );
  const spacingScore = clampScore(
    100 - overlappingPairs * 18 - clippedElements * 12 - overflowViewports.length * 10,
  );
  const contrastScore = clampScore(100 - lowContrastCount * 16);
  const assetScore = clampScore(
    100 - brokenImages * 25 - allFailedRequests.size * 14 - missingAltImages * 6 - runtimePenalty * 0.4,
  );
  const responsivenessScore = clampScore(
    100 - overflowViewports.length * 28 - smallTapTargets * 8,
  );
  const interactionScore = clampScore(
    100 - unlabeledControls * 10 - missingFocusVisible * 7 - (hasAnimations && !hasReducedMotionRule ? 12 : 0),
  );

  const automatedOverall = clampScore(
    hierarchyScore * 0.14 +
      typographyScore * 0.14 +
      spacingScore * 0.16 +
      contrastScore * 0.18 +
      assetScore * 0.12 +
      responsivenessScore * 0.16 +
      interactionScore * 0.10 -
      Math.min(35, runtimePenalty * 0.5),
  );

  const automatedScores: VisualQaScores = {
    visual_hierarchy: hierarchyScore,
    typography: typographyScore,
    spacing: spacingScore,
    color_contrast: contrastScore,
    asset_consistency: assetScore,
    responsiveness: responsivenessScore,
    interaction_quality: interactionScore,
    overall_score: automatedOverall,
  };

  // Consolidate AI multimodal scores if provided, never fabricating them when absent
  const aiScores = input.aiAssessment?.scores;
  const consolidatedScores: VisualQaScores = aiScores
    ? {
        visual_hierarchy: clampScore(
          typeof aiScores.visual_hierarchy === "number"
            ? (automatedScores.visual_hierarchy + aiScores.visual_hierarchy) / 2
            : automatedScores.visual_hierarchy,
        ),
        typography: clampScore(
          typeof aiScores.typography === "number"
            ? (automatedScores.typography + aiScores.typography) / 2
            : automatedScores.typography,
        ),
        spacing: clampScore(
          typeof aiScores.spacing === "number"
            ? (automatedScores.spacing + aiScores.spacing) / 2
            : automatedScores.spacing,
        ),
        color_contrast: automatedScores.color_contrast,
        asset_consistency: automatedScores.asset_consistency,
        responsiveness: automatedScores.responsiveness,
        interaction_quality: clampScore(
          typeof aiScores.interaction_quality === "number"
            ? (automatedScores.interaction_quality + aiScores.interaction_quality) / 2
            : automatedScores.interaction_quality,
        ),
        overall_score: 0,
      }
    : { ...automatedScores };

  if (aiScores) {
    consolidatedScores.overall_score = clampScore(
      consolidatedScores.visual_hierarchy * 0.14 +
        consolidatedScores.typography * 0.14 +
        consolidatedScores.spacing * 0.16 +
        consolidatedScores.color_contrast * 0.18 +
        consolidatedScores.asset_consistency * 0.12 +
        consolidatedScores.responsiveness * 0.16 +
        consolidatedScores.interaction_quality * 0.10,
    );
  }

  const criticalIssues = issues.filter((i) => i.severity === "critical");
  const highIssues = issues.filter((i) => i.severity === "high");

  const suggestedFixes: VisualQaFix[] = Array.from(
    new Map(
      issues.map((issue) => [
        issue.title,
        {
          title: issue.title,
          description: issue.suggested_fix,
          status: "suggested" as const,
        },
      ]),
    ).values(),
  );

  // Bounded progression / regression / stagnation evaluation across iterations
  const prevRun =
    input.previousRuns && input.previousRuns.length > 0
      ? input.previousRuns[input.previousRuns.length - 1]
      : undefined;
  const prevScore = prevRun?.scores.overall_score;
  const scoreDelta =
    typeof prevScore === "number" ? consolidatedScores.overall_score - prevScore : undefined;

  const passed =
    input.captures.some((c) => c.dataBase64.length > 0) &&
    criticalIssues.length === 0 &&
    highIssues.length === 0 &&
    consolidatedScores.overall_score >= 82;

  const warnings: string[] = [];
  if (input.designDna?.source_precedence === "user") {
    warnings.push(
      `Design DNA precedence = user (${input.designDna.user_locked_fields.length} locked field(s) respected).`,
    );
  }

  let shouldStop = passed;
  let stopReason: VisualQaRunRecord["stop_reason"] = passed ? "passed" : undefined;

  if (!passed && prevRun) {
    const prevCriticalCount = prevRun.critical_issues.length;
    if (
      (typeof scoreDelta === "number" && scoreDelta <= -5) ||
      criticalIssues.length > prevCriticalCount
    ) {
      shouldStop = true;
      stopReason = "regression_detected";
      warnings.push(
        `Visual QA detected a regression (score ${prevScore} → ${consolidatedScores.overall_score}, critical issues ${prevCriticalCount} → ${criticalIssues.length}); stopping autonomous loop so Eren can review or revert.`,
      );
    } else if (
      typeof scoreDelta === "number" &&
      Math.abs(scoreDelta) < 2 &&
      criticalIssues.length >= prevCriticalCount &&
      input.iteration >= 2
    ) {
      shouldStop = true;
      stopReason = "no_meaningful_delta";
      warnings.push(
        `Visual QA score changed by ${scoreDelta >= 0 ? `+${scoreDelta}` : scoreDelta} (no meaningful improvement across iterations); stopping autonomous polish loop.`,
      );
    }
  }

  if (!shouldStop && input.iteration >= EREN_MAX_VISUAL_QA_ITERATIONS) {
    shouldStop = true;
    stopReason = "max_iterations_reached";
    warnings.push(
      `Reached maximum Visual QA iteration budget (${EREN_MAX_VISUAL_QA_ITERATIONS}/${EREN_MAX_VISUAL_QA_ITERATIONS}).`,
    );
  }

  const automatedChecks: VisualQaAutomatedChecksSummary = {
    assessment_source: "automated_browser",
    target_url: input.targetUrl,
    viewports_checked: input.captures.map((c) => c.viewport),
    console_error_count: allConsoleErrors.size,
    page_error_count: allPageErrors.size,
    failed_request_count: allFailedRequests.size,
    horizontal_overflow_viewports: overflowViewports,
    broken_images: brokenImages,
    missing_alt_images: missingAltImages,
    low_contrast_samples_count: lowContrastCount,
    overlapping_pairs: overlappingPairs,
    clipped_elements: clippedElements,
    small_mobile_tap_targets: smallTapTargets,
    unlabeled_controls: unlabeledControls,
    missing_landmarks: missingLandmarks,
    heading_hierarchy_ok: headingSkips === 0 && !missingH1,
    reduced_motion_supported: !hasAnimations || hasReducedMotionRule,
    loaded_fonts: [...loadedFonts],
    checks_performed: [
      "Viewport capture & horizontal overflow (1440×900, 768×1024, 390×844)",
      "Console, uncaught pageerror, and failed HTTP request listener",
      "Broken image (naturalWidth === 0) & alt attribute check",
      "Semantic landmarks (<main>, <nav>, <h1>) & heading level sequence",
      "Visible text contrast luminance heuristic against effective background",
      "Sibling bounding-box overlap & overflow-hidden text clipping detection",
      "Interactive control accessible name, mobile tap target size (≥40px), and focus-visible probe",
      "CSS animation prefers-reduced-motion detection",
    ],
    limitations: [
      "Contrast sampling covers visible text nodes against ancestor backgrounds; complex gradients/images may require human visual review.",
      "Does not perform legal WCAG 2.1 AA/AAA certification or screen-reader AT traversal.",
    ],
  };

  return {
    id: `vqa_${randomUUID().slice(0, 12)}`,
    iteration: input.iteration,
    max_iterations: EREN_MAX_VISUAL_QA_ITERATIONS,
    entry_path: input.entryPath,
    target_url: input.targetUrl,
    target_source: input.targetSource,
    verification_status: input.verificationStatus,
    passed,
    should_stop: shouldStop,
    ...(stopReason ? { stop_reason: stopReason } : {}),
    assessment_boundary: VISUAL_QA_ASSESSMENT_BOUNDARY,
    automated_checks: automatedChecks,
    automated_scores: automatedScores,
    ai_visual_assessment: input.aiAssessment ?? null,
    scores: consolidatedScores,
    critical_issues: criticalIssues,
    issues,
    suggested_fixes: suggestedFixes,
    fixes_applied: input.fixesApplied ?? [],
    viewports,
    ...(typeof prevScore === "number" ? { previous_overall_score: prevScore } : {}),
    ...(typeof scoreDelta === "number" ? { score_delta: scoreDelta } : {}),
    warnings,
    created_at: new Date().toISOString(),
    duration_ms: input.durationMs,
  };
}

export function buildUnavailableVisualQaReport(input: {
  iteration: number;
  entryPath: string;
  targetUrl: string;
  targetSource: "active_dev_server" | "static_preview" | "fixture";
  reason: string;
  stopReason: "browser_unavailable" | "missing_screenshots" | "aborted";
  durationMs: number;
}): VisualQaRunRecord {
  const zeroScores: VisualQaScores = {
    visual_hierarchy: 0,
    typography: 0,
    spacing: 0,
    color_contrast: 0,
    asset_consistency: 0,
    responsiveness: 0,
    interaction_quality: 0,
    overall_score: 0,
  };

  return {
    id: `vqa_${randomUUID().slice(0, 12)}`,
    iteration: input.iteration,
    max_iterations: EREN_MAX_VISUAL_QA_ITERATIONS,
    entry_path: input.entryPath,
    target_url: input.targetUrl,
    target_source: input.targetSource,
    verification_status: "NOT_VERIFIED",
    passed: false,
    should_stop: true,
    stop_reason: input.stopReason,
    assessment_boundary: VISUAL_QA_ASSESSMENT_BOUNDARY,
    automated_checks: {
      assessment_source: "automated_browser",
      target_url: input.targetUrl,
      viewports_checked: [],
      console_error_count: 0,
      page_error_count: 0,
      failed_request_count: 0,
      horizontal_overflow_viewports: [],
      broken_images: 0,
      missing_alt_images: 0,
      low_contrast_samples_count: 0,
      overlapping_pairs: 0,
      clipped_elements: 0,
      small_mobile_tap_targets: 0,
      unlabeled_controls: 0,
      missing_landmarks: [],
      heading_hierarchy_ok: false,
      reduced_motion_supported: false,
      loaded_fonts: [],
      checks_performed: [],
      limitations: [input.reason],
    },
    automated_scores: zeroScores,
    ai_visual_assessment: null,
    scores: zeroScores,
    critical_issues: [],
    issues: [],
    suggested_fixes: [],
    fixes_applied: [],
    viewports: [],
    warnings: [input.reason],
    created_at: new Date().toISOString(),
    duration_ms: input.durationMs,
  };
}
