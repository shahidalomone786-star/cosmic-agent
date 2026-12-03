import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import test from "node:test";

process.env.KEY_VAULT_MASTER_KEY = Buffer.alloc(32, 31).toString("base64");

import {
  assessModelSuitabilityForEffort,
  buildAutonomousErenContinuationPrompt,
  classifyErenTaskEffort,
  evaluateDeepWorkDelegationPolicy,
  evaluateQualityCompletionGate,
  resolveTaskEffortBudgets,
  runErenLoop,
  runPhase13QualityBenchmarkSuite,
  startErenSession,
} from "../test-dist/eren.mjs";
import { ensureWorkspace, readWorkspaceFile, writeWorkspaceFile } from "../test-dist/local-workspace.mjs";

function makeSessionStub(ownerId, projectId, task, model = "gemini-3.5-flash-lite") {
  const now = new Date().toISOString();
  return {
    mode: "eren",
    id: `sess-${randomUUID().slice(0, 8)}`,
    ownerId,
    workspaceOwnerId: ownerId,
    workspaceId: projectId,
    projectId,
    task,
    model,
    requestedModel: model,
    effectiveModel: model,
    modelNotices: [],
    status: "queued",
    turn: 0,
    maxTurns: 40,
    createdAt: now,
    updatedAt: now,
    canUndo: false,
    usage: {
      inputTokens: 0,
      cachedTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      turns: 0,
      toolCallCount: 0,
      estimatedCostUsd: 0,
    },
    toolCallCount: 0,
    estimatedCostUsd: 0,
    changedFiles: [],
    narrationLog: [],
    events: [],
    eventSequence: 0,
    readFilesInRun: [],
  };
}

test("Phase 13 (1 & 2): Conversation stays fast/no-tools and small 1-file fix stays focused", async () => {
  const convEffort = classifyErenTaskEffort("Hello Eren, how are you?");
  assert.equal(convEffort.tier, "conversation");
  assert.equal(convEffort.shouldPlan, false);
  assert.equal(convEffort.shouldConsiderDeepWork, false);
  assert.equal(convEffort.recommendedBudgets.maxTurns, 6);
  assert.equal(convEffort.recommendedBudgets.maxToolCalls, 0);

  const smallEffort = classifyErenTaskEffort("Fix the typo in src/header.tsx");
  assert.equal(smallEffort.tier, "small_execution");
  assert.equal(smallEffort.shouldPlan, false);
  assert.equal(smallEffort.recommendedBudgets.maxTurns, 24);

  const ownerId = `p13-conv-${randomUUID().slice(0, 8)}`;
  const projectId = `proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(ownerId, projectId);
  try {
    let seenToolsLen = -1;
    const { completionPromise } = await startErenSession({
      ownerId,
      projectId,
      task: "Hi Eren!",
      skipRateLimit: true,
      config: { disableAutoMemory: true },
      modelClient: {
        async generateTurn(req) {
          seenToolsLen = req.tools.length;
          return {
            content: { role: "model", parts: [{ text: "Hello! How can I help today?" }] },
            usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
          };
        },
      },
    });
    const convSession = await completionPromise;
    assert.equal(convSession.status, "completed");
    assert.equal(seenToolsLen, 0);
    assert.equal(convSession.taskEffort?.tier, "conversation");
    assert.equal(convSession.budgets?.maxTurns, 6);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Phase 13 (3 & 4): Complex full-stack feature activates deep engineering mode and brownfield project preserves API", async () => {
  const deepEffort = classifyErenTaskEffort(
    "Build a full-stack multi-tenant SaaS application with PostgreSQL database migrations, REST API routes, authentication, and responsive React dashboard with visual QA.",
  );
  assert.equal(deepEffort.tier, "deep_engineering");
  assert.equal(deepEffort.shouldPlan, true);
  assert.equal(deepEffort.shouldReviewChanges, true);
  assert.equal(deepEffort.shouldRunVisualQa, true);
  assert.ok(deepEffort.recommendedBudgets.maxTurns >= 80);
  assert.ok(deepEffort.recommendedBudgets.maxConsecutiveReadSearchOps >= 20);

  const longEffort = classifyErenTaskEffort(
    "Perform an exhaustive large codebase audit across 30+ modules in the background while building the billing integration concurrently, inform me when finished.",
  );
  assert.equal(longEffort.tier, "long_horizon_engineering");
  assert.equal(longEffort.shouldConsiderDeepWork, true);
  assert.ok(longEffort.recommendedBudgets.maxTurns >= 100);

  // Brownfield workspace preservation test
  const ownerId = `p13-brown-${randomUUID().slice(0, 8)}`;
  const projectId = `proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(ownerId, projectId);
  try {
    await writeWorkspaceFile(
      ownerId,
      projectId,
      "package.json",
      JSON.stringify({ name: "brown-svc", type: "module", scripts: { test: "node --test calc.test.mjs" } }),
    );
    await writeWorkspaceFile(
      ownerId,
      projectId,
      "EREN.md",
      "Preserve `computeTotal(items)` signature across all consumers.",
    );
    await writeWorkspaceFile(
      ownerId,
      projectId,
      "calc.mjs",
      "export function computeTotal(items) { return items.reduce((a, b) => a + b, 0); }\n",
    );
    await writeWorkspaceFile(
      ownerId,
      projectId,
      "calc.test.mjs",
      "import test from 'node:test'; import assert from 'node:assert/strict'; import { computeTotal } from './calc.mjs'; test('sum', () => assert.equal(computeTotal([1,2]), 3));\n",
    );

    let turn = 0;
    let sawErenNotes = false;
    const { completionPromise } = await startErenSession({
      ownerId,
      projectId,
      task: "Inspect existing calc.mjs, EREN.md, and tests, add computeTax helper while keeping computeTotal intact, and verify tests pass.",
      skipRateLimit: true,
      config: { disableAutoMemory: true },
      modelClient: {
        async generateTurn(req) {
          turn += 1;
          const allText = JSON.stringify(req.contents);
          if (allText.includes("Preserve `computeTotal(items)`")) sawErenNotes = true;
          if (turn === 1) {
            return {
              content: {
                role: "model",
                parts: [
                  { functionCall: { id: "br-1", name: "read_file", args: { path: "calc.mjs" } } },
                ],
              },
              usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
            };
          }
          if (turn === 2) {
            return {
              content: {
                role: "model",
                parts: [
                  {
                    functionCall: {
                      id: "br-2",
                      name: "edit_file",
                      args: {
                        path: "calc.mjs",
                        old_string: "export function computeTotal(items) { return items.reduce((a, b) => a + b, 0); }",
                        new_string:
                          "export function computeTotal(items) { return items.reduce((a, b) => a + b, 0); }\nexport function computeTax(amount, rate = 0.1) { return Number((amount * rate).toFixed(2)); }",
                      },
                    },
                  },
                ],
              },
              usage: { inputTokens: 80, outputTokens: 30, totalTokens: 110 },
            };
          }
          if (turn === 3) {
            return {
              content: {
                role: "model",
                parts: [{ functionCall: { id: "br-3", name: "run_check", args: { check: "test" } } }],
              },
              usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
            };
          }
          return {
            content: {
              role: "model",
              parts: [{ text: "Preserved computeTotal, added computeTax in calc.mjs, and verified run_check(test) passes." }],
            },
            usage: { inputTokens: 70, outputTokens: 20, totalTokens: 90 },
          };
        },
      },
    });
    const res = await completionPromise;
    assert.equal(res.status, "completed");
    assert.equal(sawErenNotes, true);
    const updated = await readWorkspaceFile(ownerId, projectId, "calc.mjs");
    assert.match(updated.content, /computeTotal/);
    assert.match(updated.content, /computeTax/);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Phase 13 (5, 6, 8, 12, 13): Requirement traceability, Quality Completion Gate, stale post-edit invalidation, review_changes, and incomplete_execution guard", async () => {
  const ownerId = `p13-gate-${randomUUID().slice(0, 8)}`;
  const projectId = `proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(ownerId, projectId);
  try {
    await writeWorkspaceFile(
      ownerId,
      projectId,
      "package.json",
      JSON.stringify({ name: "gate-app", type: "module", scripts: { test: "node --test app.test.mjs" } }),
    );
    await writeWorkspaceFile(
      ownerId,
      projectId,
      "app.test.mjs",
      "import test from 'node:test'; import assert from 'node:assert/strict'; import { val } from './app.mjs'; test('val', () => assert.equal(val(), 2));\n",
    );

    // Case A: Agent skips review & leaves stale post-edit verification on turn 2; Quality Gate forces remediation -> agent runs review_changes + run_check + updates plan/requirements -> passes!
    let turnA = 0;
    const { completionPromise: pA } = await startErenSession({
      ownerId,
      projectId,
      task: "Build a multi-file backend API integration and database workflow across modules, review changes, and verify all requirements pass.",
      skipRateLimit: true,
      config: { disableAutoMemory: true, taskEffortOverride: "deep_engineering" },
      modelClient: {
        async generateTurn() {
          turnA += 1;
          if (turnA === 1) {
            return {
              content: {
                role: "model",
                parts: [
                  {
                    functionCall: {
                      id: "g-1",
                      name: "update_plan",
                      args: {
                        architecture_summary: "Two-module calculation with verified unit test.",
                        affected_files: ["app.mjs", "helper.mjs"],
                        verification_strategy: "review_changes + run_check(test)",
                        steps: [
                          { description: "Implement helper.mjs & app.mjs", status: "completed" },
                          { description: "Verify tests and review changes", status: "in_progress" },
                        ],
                        requirements: [
                          {
                            id: "REQ-A",
                            requirement: "Export val() returning 2",
                            implementation_location: "app.mjs",
                            verification_method: "run_check(test)",
                            status: "pending",
                          },
                        ],
                      },
                    },
                  },
                  { functionCall: { id: "g-2", name: "write_file", args: { path: "helper.mjs", content: "export const TWO = 2;\n" } } },
                  { functionCall: { id: "g-3", name: "write_file", args: { path: "app.mjs", content: "import { TWO } from './helper.mjs'; export const val = () => TWO;\n" } } },
                ],
              },
              usage: { inputTokens: 90, outputTokens: 40, totalTokens: 130 },
            };
          }
          if (turnA === 2) {
            // Premature final response while step is still in_progress, REQ-A is pending, review_changes not run, run_check not run!
            return {
              content: { role: "model", parts: [{ text: "All done prematurely!" }] },
              usage: { inputTokens: 60, outputTokens: 15, totalTokens: 75 },
            };
          }
          if (turnA === 3) {
            // Remediation turn prompted by Quality Gate!
            return {
              content: {
                role: "model",
                parts: [
                  { functionCall: { id: "g-4", name: "review_changes", args: {} } },
                  { functionCall: { id: "g-5", name: "run_check", args: { check: "test" } } },
                  {
                    functionCall: {
                      id: "g-6",
                      name: "update_plan",
                      args: {
                        steps: [
                          { description: "Implement helper.mjs & app.mjs", status: "completed" },
                          { description: "Verify tests and review changes", status: "completed" },
                        ],
                        requirements: [
                          {
                            id: "REQ-A",
                            requirement: "Export val() returning 2",
                            implementation_location: "app.mjs",
                            verification_method: "run_check(test)",
                            actual_result: "1/1 test passed",
                            status: "verified",
                          },
                        ],
                      },
                    },
                  },
                ],
              },
              usage: { inputTokens: 100, outputTokens: 45, totalTokens: 145 },
            };
          }
          return {
            content: { role: "model", parts: [{ text: "Completed helper.mjs + app.mjs, ran review_changes, and passed run_check(test)." }] },
            usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
          };
        },
      },
    });
    const resA = await pA;
    assert.equal(resA.status, "completed");
    assert.ok(turnA >= 4);
    assert.equal(resA.qualityGateState?.passed, true);
    assert.ok((resA.qualityGateState?.continuationCount ?? 0) >= 1);
    assert.equal(resA.requirementTraceability?.[0]?.status, "verified");
    assert.ok((resA.reviewChangesCount ?? 0) >= 1);
    assert.ok(resA.events.some((e) => e.type === "quality_gate_checked"));

    // Case B: Persistent incomplete plan / unresolved requirement MUST fail with incomplete_execution (NEVER completed)
    const { completionPromise: pB } = await startErenSession({
      ownerId,
      projectId,
      task: "Implement multi-file system with plan requirements",
      skipRateLimit: true,
      config: { disableAutoMemory: true, maxQualityGateContinuations: 1 },
      modelClient: (() => {
        let tb = 0;
        return {
          async generateTurn() {
            tb += 1;
            if (tb === 1) {
              return {
                content: {
                  role: "model",
                  parts: [
                    {
                      functionCall: {
                        id: "inc-1",
                        name: "update_plan",
                        args: {
                          steps: [{ description: "Implement persistence", status: "pending" }],
                          requirements: [{ id: "REQ-1", requirement: "Persist data", status: "pending" }],
                        },
                      },
                    },
                  ],
                },
                usage: { inputTokens: 50, outputTokens: 20, totalTokens: 70 },
              };
            }
            return {
              content: { role: "model", parts: [{ text: "Claiming complete even though nothing ran." }] },
              usage: { inputTokens: 50, outputTokens: 15, totalTokens: 65 },
            };
          },
        };
      })(),
    });
    const resB = await pB;
    assert.equal(resB.status, "failed");
    assert.equal(resB.errorCode, "incomplete_execution");
    assert.ok(resB.checkpoint);

    // Case C: Stale verification detection after post-test edit
    const staleSess = makeSessionStub(ownerId, projectId, "Multi-file refactor");
    staleSess.taskEffort = classifyErenTaskEffort("Multi-file refactor across server and UI");
    staleSess.changedFiles = [
      {
        path: "app.mjs",
        operation: "edit",
        beforeSha256: "a",
        afterSha256: "b",
        updatedAt: new Date().toISOString(),
      },
    ];
    staleSess.lastVerificationTurn = 2;
    staleSess.lastMutationTurn = 3; // edited AFTER verification!
    const staleGate = evaluateQualityCompletionGate(staleSess, { requirePostEditVerification: true });
    assert.equal(staleGate.passed, false);
    assert.equal(staleGate.staleVerification, true);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Phase 13 (7): UI task runs responsive visual + functional QA and records desktop/tablet/mobile captures", async () => {
  const ownerId = `p13-ui-${randomUUID().slice(0, 8)}`;
  const projectId = `proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(ownerId, projectId);
  try {
    const seenViewports = [];
    let turn = 0;
    const { completionPromise } = await startErenSession({
      ownerId,
      projectId,
      task: "Design and build a responsive UI landing page with Design DNA and verify desktop/tablet/mobile layout via visual QA.",
      skipRateLimit: true,
      config: {
        disableAutoMemory: true,
        taskEffortOverride: "deep_engineering",
        runVisualQaRunner: async ({ viewports }) => {
          seenViewports.push(...viewports);
          return {
            ok: true,
            available: true,
            captures: viewports.map((vp) => {
              const cssWidth = vp === "desktop" ? 1440 : vp === "tablet" ? 768 : 390;
              const cssHeight = vp === "desktop" ? 900 : vp === "tablet" ? 1024 : 844;
              return {
                viewport: vp,
                label: vp === "desktop" ? "Desktop" : vp === "tablet" ? "Tablet" : "Mobile",
                cssWidth,
                cssHeight,
                width: cssWidth,
                height: cssHeight,
                mimeType: "image/png",
                byteLength: 68,
                dataBase64:
                  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=",
                horizontalOverflow: false,
                scrollWidth: cssWidth,
                innerWidth: cssWidth,
                consoleErrors: [],
                pageErrors: [],
                failedRequests: [],
                metrics: {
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
                  totalImages: 0,
                  brokenImages: 0,
                  missingAltImages: 0,
                  emptySections: 0,
                  clippedElements: 0,
                  overlappingPairs: 0,
                  lowContrastCount: 0,
                  lowContrastSamples: [],
                  hasReducedMotionRule: true,
                  hasAnimations: false,
                  loadedFonts: ["Inter"],
                  bodyFontSizePx: 16,
                  h1FontSizePx: 36,
                  interactiveControlsCount: 4,
                },
              };
            }),
          };
        },
      },
      modelClient: {
        async generateTurn() {
          turn += 1;
          if (turn === 1) {
            return {
              content: {
                role: "model",
                parts: [
                  {
                    functionCall: {
                      id: "ui-1",
                      name: "write_file",
                      args: {
                        path: "index.html",
                        content: "<!doctype html><html><head><meta name='viewport' content='width=device-width,initial-scale=1'></head><body><main><h1>Craft UI</h1></main></body></html>\n",
                      },
                    },
                  },
                  {
                    functionCall: {
                      id: "ui-2",
                      name: "write_file",
                      args: {
                        path: "styles.css",
                        content: "body{margin:0;background:#0a0e14;color:#f1f5f9;}\n",
                      },
                    },
                  },
                ],
              },
              usage: { inputTokens: 90, outputTokens: 40, totalTokens: 130 },
            };
          }
          if (turn === 2) {
            return {
              content: {
                role: "model",
                parts: [
                  { functionCall: { id: "ui-3", name: "review_changes", args: {} } },
                  { functionCall: { id: "ui-4", name: "run_visual_qa", args: { path: "index.html" } } },
                ],
              },
              usage: { inputTokens: 90, outputTokens: 30, totalTokens: 120 },
            };
          }
          return {
            content: { role: "model", parts: [{ text: "Built responsive landing UI and passed visual QA across desktop, tablet, and mobile." }] },
            usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
          };
        },
      },
    });
    const res = await completionPromise;
    assert.equal(res.status, "completed");
    assert.ok(seenViewports.includes("desktop"));
    assert.ok(seenViewports.includes("tablet"));
    assert.ok(seenViewports.includes("mobile"));
    assert.equal(res.verificationGate?.qaVerdict, "PASS");
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Phase 13 (9 & 10): Model capability advisory warns without silently switching strict selection, and DeepWork remains selective", async () => {
  const advisory = assessModelSuitabilityForEffort({
    modelId: "gemma-4-31b-it",
    effortTier: "deep_engineering",
    hasUiScope: true,
    allowModelFallback: false,
  });
  assert.equal(advisory.suitable, false);
  assert.ok(advisory.reasons.length >= 1);
  assert.match(String(advisory.message), /Strict user model selection/i);

  const ownerId = `p13-adv-${randomUUID().slice(0, 8)}`;
  const projectId = `proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(ownerId, projectId);
  try {
    let seenModel = "";
    const { completionPromise } = await startErenSession({
      ownerId,
      projectId,
      task: "Design and build a complex full-stack dashboard application with multiple modules and responsive design.",
      model: "gemma-4-31b-it",
      skipRateLimit: true,
      config: { disableAutoMemory: true, allowModelFallback: false },
      modelClient: {
        async generateTurn(req) {
          seenModel = req.model;
          return {
            content: { role: "model", parts: [{ text: "Acknowledged deep task advisory using gemma-4-31b-it." }] },
            usage: { inputTokens: 60, outputTokens: 20, totalTokens: 80 },
          };
        },
      },
    });
    const session = await completionPromise;
    assert.equal(seenModel, "gemma-4-31b-it");
    assert.equal(session.modelSuitabilityAdvisory?.suitable, false);
    assert.ok(session.events.some((e) => e.type === "capability_advisory"));
    assert.ok(session.modelNotices?.some((n) => n.type === "capability_advisory"));
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }

  // DeepWork selective policy + wake-up verification instructions
  assert.equal(
    evaluateDeepWorkDelegationPolicy({ objective: "Hello", effortTier: "conversation" }).shouldDelegate,
    false,
  );
  assert.equal(
    evaluateDeepWorkDelegationPolicy({ objective: "Fix typo in src/a.ts", effortTier: "small_execution" }).shouldDelegate,
    false,
  );
  assert.equal(
    evaluateDeepWorkDelegationPolicy({
      objective: "Comprehensive architectural audit across entire codebase in the background while I work on UI",
      effortTier: "long_horizon_engineering",
    }).shouldDelegate,
    true,
  );

  const contPrompt = buildAutonomousErenContinuationPrompt(
    {
      id: "dw-1",
      userId: "u1",
      workspaceId: "w1",
      conversationId: "c1",
      parentTaskId: "p1",
      objective: "Audit auth architecture",
      directive: "Check all auth modules",
      executionType: "codebase_audit",
      executionMode: "read_only",
      status: "completed",
      currentStage: "completed",
      priority: "normal",
      modelSnapshotJson: {
        providerId: "gemini",
        modelId: "gemini-3.5-flash",
        apiModelId: "gemini-3.5-flash",
        modelDisplayName: "Gemini 3.5 Flash",
        generationSettings: {},
        contextWindow: 128000,
        supportedModalities: ["text"],
        supportedTools: true,
        supportsVision: true,
        credentialSourceReference: "platform",
        routingPreferences: { allowModelFallback: true, allowModelEscalation: true, strictUserSelection: false },
        capturedAt: new Date().toISOString(),
      },
      capabilityGrantJson: {
        executionMode: "read_only",
        allowedToolNames: ["read_file"],
        deniedToolNames: [],
        allowBrowser: false,
        allowMcp: false,
        allowTitans: false,
        allowWorkspaceWrites: false,
        maxTitanCalls: 0,
        requireApprovalForHighRisk: true,
        requiresVision: false,
      },
      budgetJson: { maxDurationMs: 60000, maxTokens: 10000, maxSteps: 10, maxCostUsd: 1, maxToolCalls: 10, maxRateLimitRetries: 1 },
      usageJson: { stepsExecuted: 1, turnsExecuted: 1, toolCallsExecuted: 1, inputTokens: 10, outputTokens: 10, cachedTokens: 0, totalTokens: 20, estimatedCostMicroUsd: 1, elapsedMs: 10, rateLimitRetries: 0, titanCalls: 0 },
      approvalStateJson: null,
      reportVersion: 1,
      reportJson: null,
      errorSummary: null,
      workerId: null,
      leaseOwner: null,
      leaseGeneration: 1,
      leaseExpiresAt: null,
      heartbeatAt: null,
      attemptCount: 1,
      maxRetries: 2,
      lastCheckpointSeq: 1,
      nextRetryAt: null,
      startedAt: new Date(),
      completedAt: new Date(),
      cancelledAt: null,
      deadlineAt: new Date(Date.now() + 60000),
      createdAt: new Date(),
      updatedAt: new Date(),
    },
    null,
  );
  assert.match(contPrompt, /Verify any file paths, architectural findings, or code changes/i);
});

test("Phase 13 (11): Periodic checkpointing saves progress and exhausted budgets fail cleanly with checkpoint (never completed)", async () => {
  const budgets = resolveTaskEffortBudgets("deep_engineering");
  assert.equal(budgets.maxTurns, 85);
  assert.equal(budgets.checkpointIntervalTurns, 10);

  const ownerId = `p13-ckpt-${randomUUID().slice(0, 8)}`;
  const projectId = `proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(ownerId, projectId);
  try {
    let t = 0;
    const sess = makeSessionStub(ownerId, projectId, "Long refactoring across modules");
    const res = await runErenLoop({
      session: sess,
      config: {
        disableAutoMemory: true,
        maxTurns: 4,
        checkpointIntervalTurns: 1,
        maxTotalTokensBudget: 250,
      },
      modelClient: {
        async generateTurn() {
          t += 1;
          return {
            content: {
              role: "model",
              parts: [{ functionCall: { id: `ck-${t}`, name: "list_files", args: {} } }],
            },
            usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
          };
        },
      },
    });
    assert.equal(res.status, "failed");
    assert.equal(res.errorCode, "budget_exceeded");
    assert.ok(res.checkpoint);
    assert.equal(res.checkpoint.taskEffortTier, "deep_engineering");
    assert.ok((res.milestones ?? []).length >= 1);
    assert.ok(res.events.some((e) => e.type === "milestone_progress"));
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Phase 13 (14): Controlled Phase 13 Quality Benchmark Suite executes all 6 categories in FIXTURE mode accurately", async () => {
  const report = await runPhase13QualityBenchmarkSuite({ mode: "fixture" });
  assert.equal(report.suite, "eren-phase13-quality-benchmark");
  assert.equal(report.verificationBasis, "FIXTURE");
  assert.equal(report.totals.totalTasks, 6);
  assert.equal(report.totals.passCount, 6);
  assert.equal(report.totals.failCount, 0);
  assert.equal(report.totals.firstPassSuccessRate, 100);
  assert.ok(report.totals.totalTokens > 0);
  for (const r of report.results) {
    assert.equal(r.verificationBasis, "FIXTURE");
    assert.equal(r.verdict, "PASS");
  }
});
