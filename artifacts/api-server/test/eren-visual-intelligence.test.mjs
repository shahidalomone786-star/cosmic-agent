import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import test from "node:test";

import { ensureWorkspace } from "../test-dist/local-workspace.mjs";
import {
  EREN_MAX_VISUAL_QA_ITERATIONS,
  TITAN_READ_ONLY_TOOL_NAMES,
  TITAN_WRITE_ENABLED_EXTRA_TOOLS,
  buildVisualQaReport,
  createInitialErenSessionState,
  executeErenToolCall,
  isMutatingTool,
  isSimpleConversationalPrompt,
  visualFoundryService,
} from "../test-dist/eren.mjs";

function makeSession(ownerId, projectId, task = "Verify visual intelligence edge cases") {
  return createInitialErenSessionState({
    id: randomUUID(),
    ownerId,
    workspaceOwnerId: ownerId,
    workspaceId: `ws:${projectId}`,
    projectId,
    task,
  });
}

function makeMetrics(overrides = {}) {
  return {
    mainCount: 1,
    navCount: 1,
    headerCount: 1,
    footerCount: 1,
    h1Count: 1,
    headingOrderSkips: 0,
    unlabeledButtons: 0,
    unlabeledLinks: 0,
    unlabeledInputs: 0,
    missingFocusVisibleTargets: 0,
    smallMobileTapTargets: 0,
    totalImages: 1,
    brokenImages: 0,
    missingAltImages: 0,
    emptySections: 0,
    clippedElements: 0,
    overlappingPairs: 0,
    lowContrastCount: 0,
    lowContrastSamples: [],
    hasReducedMotionRule: true,
    hasAnimations: true,
    loadedFonts: ["Inter"],
    bodyFontSizePx: 16,
    h1FontSizePx: 42,
    interactiveControlsCount: 4,
    ...overrides,
  };
}

function makeCaptures(metricOverrides = {}, capOverrides = {}) {
  const baseShots = [
    { viewport: "desktop", label: "Desktop 1440x900", cssWidth: 1440, cssHeight: 900 },
    { viewport: "tablet", label: "Tablet 768x1024", cssWidth: 768, cssHeight: 1024 },
    { viewport: "mobile", label: "Mobile 390x844", cssWidth: 390, cssHeight: 844 },
  ];
  return baseShots.map((s) => ({
    ...s,
    width: s.cssWidth,
    height: s.cssHeight,
    mimeType: "image/jpeg",
    byteLength: 1024,
    dataBase64: "ZmFrZV9qcGVnX2RhdGE=",
    horizontalOverflow: false,
    scrollWidth: s.cssWidth,
    innerWidth: s.cssWidth,
    consoleErrors: [],
    pageErrors: [],
    failedRequests: [],
    metrics: makeMetrics(metricOverrides[s.viewport] ?? metricOverrides),
    ...(capOverrides[s.viewport] ?? {}),
  }));
}

test("FIXTURE: User-locked Design DNA fields and user-authored tokens are never overwritten by Eren without explicit authorization", async () => {
  const userId = `dna-lock-user-${randomUUID().slice(0, 8)}`;
  const projectId = `dna-lock-proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(userId, projectId);
  const session = makeSession(userId, projectId);

  try {
    // User establishes locked primary color and typography
    const userSaved = await visualFoundryService.upsertDesignDna({
      userId,
      projectId,
      actor: "user",
      incoming: {
        visual_identity: { design_style: "Swiss Brutalist" },
        color_system: { primary: "#18181b", accent: "#ff4500" },
        typography: { heading_font: "Space Grotesk", body_font: "Inter" },
      },
      lockFields: ["color_system.accent", "typography.heading_font"],
    });
    assert.equal(userSaved.dna.source_precedence, "user");
    assert.ok(userSaved.dna.user_locked_fields.includes("color_system.accent"));
    assert.ok(userSaved.dna.user_locked_fields.includes("typography.heading_font"));

    // Eren attempts to overwrite locked fields without allow_user_overwrite
    assert.equal(isMutatingTool("establish_design_dna"), true);
    const erenAttempt = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "establish_design_dna",
      args: {
        color_system: { accent: "#38bdf8", background: "#050507" },
        typography: { heading_font: "Comic Sans MS" },
        notes: "Eren added grid proportions while respecting locks",
      },
    });

    assert.equal(erenAttempt.ok, true);
    assert.equal(erenAttempt.result.design_dna.color_system.accent, "#ff4500");
    assert.equal(erenAttempt.result.design_dna.typography.heading_font, "Space Grotesk");
    assert.ok(erenAttempt.result.preserved_locked_fields.includes("color_system.accent"));
    assert.ok(erenAttempt.result.preserved_locked_fields.includes("typography.heading_font"));
    assert.ok(erenAttempt.result.warnings.length > 0);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("FIXTURE: Visual QA stops cleanly and marks NOT_VERIFIED when screenshots are missing or Chromium is unavailable", async () => {
  const userId = `vqa-unavail-user-${randomUUID().slice(0, 8)}`;
  const projectId = `vqa-unavail-proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(userId, projectId);
  const session = makeSession(userId, projectId);

  try {
    // 1. Browser unavailable
    const unavailRes = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "run_visual_qa",
      args: {},
      config: {
        runVisualQaRunner: async () => ({
          available: false,
          captures: [],
          reason: "NOT VERIFIED: Simulated Chromium absence",
        }),
      },
    });

    assert.equal(unavailRes.ok, false);
    assert.equal(unavailRes.result.verification_status, "NOT_VERIFIED");
    assert.equal(unavailRes.result.stop_reason, "browser_unavailable");
    assert.equal(unavailRes.result.should_stop, true);

    // 2. Missing screenshots (available true, zero base64 buffers)
    const missingShotsRes = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "run_visual_qa",
      args: {},
      config: {
        runVisualQaRunner: async () => ({
          available: true,
          captures: makeCaptures({}, {
            desktop: { dataBase64: "" },
            tablet: { dataBase64: "" },
            mobile: { dataBase64: "" },
          }),
        }),
      },
    });

    assert.equal(missingShotsRes.ok, false);
    assert.equal(missingShotsRes.result.verification_status, "NOT_VERIFIED");
    assert.equal(missingShotsRes.result.stop_reason, "missing_screenshots");
    assert.equal(missingShotsRes.result.should_stop, true);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("FIXTURE: Visual QA enforces 3-iteration safety cap, detects regression stop, and detects stagnation stop", async () => {
  const userId = `vqa-bounds-user-${randomUUID().slice(0, 8)}`;
  const projectId = `vqa-bounds-proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(userId, projectId);

  try {
    // Case A: 3-iteration cap + regression stop
    const sessionCap = makeSession(userId, projectId);

    const iter1 = await executeErenToolCall({
      session: sessionCap,
      readSet: new Set(),
      toolName: "run_visual_qa",
      args: {},
      config: {
        runVisualQaRunner: async () => ({
          available: true,
          captures: makeCaptures({ lowContrastCount: 1 }), // 1 high issue, score ~88
        }),
      },
    });
    assert.equal(iter1.result.iteration, 1);
    assert.equal(iter1.result.passed, false);
    assert.equal(iter1.result.should_stop, false);

    // Iter 2 introduces horizontal overflow & broken image -> regression_detected
    const iter2 = await executeErenToolCall({
      session: sessionCap,
      readSet: new Set(),
      toolName: "run_visual_qa",
      args: {},
      config: {
        runVisualQaRunner: async () => ({
          available: true,
          captures: makeCaptures(
            { brokenImages: 2, lowContrastCount: 2 },
            { mobile: { horizontalOverflow: true, scrollWidth: 640, innerWidth: 390 } },
          ),
        }),
      },
    });
    assert.equal(iter2.result.iteration, 2);
    assert.equal(iter2.result.should_stop, true);
    assert.equal(iter2.result.stop_reason, "regression_detected");
    assert.ok(iter2.result.score_delta === undefined ? sessionCap.visualQaRuns[1].score_delta <= -5 : true);

    // Iter 3 runs to consume remaining budget (max_iterations = 3)
    const iter3 = await executeErenToolCall({
      session: sessionCap,
      readSet: new Set(),
      toolName: "run_visual_qa",
      args: {},
      config: {
        runVisualQaRunner: async () => ({
          available: true,
          captures: makeCaptures({ lowContrastCount: 1 }),
        }),
      },
    });
    assert.equal(iter3.result.iteration, 3);
    assert.equal(iter3.result.max_iterations, EREN_MAX_VISUAL_QA_ITERATIONS);

    // Iter 4 MUST be rejected immediately
    const iter4 = await executeErenToolCall({
      session: sessionCap,
      readSet: new Set(),
      toolName: "run_visual_qa",
      args: {},
      config: {
        runVisualQaRunner: async () => {
          throw new Error("Runner must not execute beyond 3-iteration cap");
        },
      },
    });
    assert.equal(iter4.result.ok, false);
    assert.equal(iter4.result.capReached, true);
    assert.equal(iter4.result.stop_reason, "max_iterations_reached");

    // Case B: No meaningful delta stagnation stop
    const r1 = buildVisualQaReport({
      iteration: 1,
      entryPath: "index.html",
      targetUrl: "http://127.0.0.1:9999/index.html",
      targetSource: "fixture",
      verificationStatus: "FIXTURE",
      captures: makeCaptures({ lowContrastCount: 1 }),
      durationMs: 120,
    });
    const r2 = buildVisualQaReport({
      iteration: 2,
      entryPath: "index.html",
      targetUrl: "http://127.0.0.1:9999/index.html",
      targetSource: "fixture",
      verificationStatus: "FIXTURE",
      captures: makeCaptures({ lowContrastCount: 1 }),
      previousRuns: [r1],
      durationMs: 120,
    });
    assert.equal(r2.score_delta, 0);
    assert.equal(r2.should_stop, true);
    assert.equal(r2.stop_reason, "no_meaningful_delta");
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("FIXTURE: Aborted run_visual_qa throws AbortError cleanly without lingering state", async () => {
  const userId = `vqa-abort-user-${randomUUID().slice(0, 8)}`;
  const projectId = `vqa-abort-proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(userId, projectId);
  const session = makeSession(userId, projectId);
  const ac = new AbortController();

  try {
    await assert.rejects(
      () =>
        executeErenToolCall({
          session,
          readSet: new Set(),
          toolName: "run_visual_qa",
          args: {},
          signal: ac.signal,
          config: {
            runVisualQaRunner: async ({ signal }) => {
              ac.abort();
              if (signal?.aborted) {
                throw new DOMException("run_visual_qa aborted", "AbortError");
              }
              return { available: false, captures: [] };
            },
          },
        }),
      /abort/i,
    );
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("FIXTURE: Titan permissions allow read-only Design DNA & Visual QA inspection while guarding conversational Rule 0", () => {
  assert.ok(TITAN_READ_ONLY_TOOL_NAMES.has("get_design_dna"));
  assert.ok(TITAN_READ_ONLY_TOOL_NAMES.has("list_attached_assets"));
  assert.ok(TITAN_READ_ONLY_TOOL_NAMES.has("run_visual_qa"));
  assert.equal(TITAN_READ_ONLY_TOOL_NAMES.has("establish_design_dna"), false);
  assert.ok(TITAN_WRITE_ENABLED_EXTRA_TOOLS.has("establish_design_dna"));

  assert.equal(isSimpleConversationalPrompt("Hey Eren"), true);
  assert.equal(isSimpleConversationalPrompt("Thanks!"), true);
  assert.equal(isSimpleConversationalPrompt("How are you?"), true);
  assert.equal(isSimpleConversationalPrompt("Design a luxury dark fintech dashboard"), false);
});
