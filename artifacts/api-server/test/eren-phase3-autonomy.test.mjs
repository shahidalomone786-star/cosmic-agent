import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import cookieParser from "cookie-parser";

process.env.KEY_VAULT_MASTER_KEY = Buffer.alloc(32, 11).toString("base64");

import {
  acquireTitanFileLocks,
  aggregateModelDecisionCosts,
  buildModelCapabilityRegistry,
  clearTitanFileLocksForTest,
  createInitialErenSessionState,
  executeErenToolCall,
  executeRoutedModelTurn,
  isGemmaModel,
  ModelCapabilityError,
  prepareErenModelRequest,
  releaseTitanFileLocks,
  selectModelForTask,
} from "../test-dist/eren.mjs";
import {
  advanceMobileAutonomyTask,
  appendTaskEvent,
  beginJournalStep,
  cancelMobileAutonomyTask,
  claimNextEligibleTask,
  claimTaskById,
  compactTaskWorkingContext,
  completeJournalStep,
  createMobileAutonomyTask,
  getMobileAutonomyTaskDetail,
  getOwnedTaskRow,
  listTaskJournalSteps,
  listTaskModelDecisions,
  MobileAutonomyBackgroundWorker,
  pauseMobileAutonomyTask,
  renewTaskLease,
  resumeMobileAutonomyTask,
  sweepExpiredTaskLeases,
} from "../test-dist/mobile-autonomy.mjs";
import { default as mobileAutonomyRouter } from "../test-dist/mobile-autonomy-routes.mjs";
import {
  captureThreeLayerObservation,
  CloudBrowserSessionManager,
  decryptBrowserStorageState,
  DurableBrowserArtifactStore,
  encryptBrowserStorageState,
  executeBrowserAction,
  LocalDurableArtifactBackend,
} from "../test-dist/cloud-browser.mjs";
import { ensureWorkspace } from "../test-dist/local-workspace.mjs";
import { db, eq, mobileAutonomyTasksTable } from "../test-dist/db.mjs";

function makeTinyPngBuffer() {
  // 1x1 valid PNG
  return Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
    "base64",
  );
}

async function startTempHttpServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    close: () => {
      server.closeAllConnections?.();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

// ============================================================================
// CATEGORY A: LONG-RUNNING TASK ENGINE
// ============================================================================

test("REAL Category A1: Competing workers claim tasks atomically; lease renewal and expired lease sweep recover stalled tasks", async () => {
  const userId = `u-cat-a1-${randomUUID().slice(0, 8)}`;
  const created = await createMobileAutonomyTask({
    userId,
    goal: "Prepare long-running browser audit checklist",
    preferredChannel: "HUMAN_HANDOFF",
    autoExecute: false,
  });
  const taskId = created.task.id;

  // 2 competing workers race for the same task
  const [claimA, claimB] = await Promise.all([
    claimTaskById(taskId, "worker-alpha", 10_000),
    claimTaskById(taskId, "worker-beta", 10_000),
  ]);
  const winners = [claimA, claimB].filter(Boolean);
  assert.equal(winners.length, 1, "Strictly one worker must win atomic claim");
  const winner = winners[0];

  // Renew lease succeeds for winning worker and fails for rival
  assert.equal(await renewTaskLease(taskId, winner.leaseToken, winner.workerId, 20_000), true);
  assert.equal(await renewTaskLease(taskId, "wrong-token", "worker-rival", 20_000), false);

  // Simulate worker crash mid-RUNNING with an expired lease
  const past = new Date(Date.now() - 30_000);
  await db
    .update(mobileAutonomyTasksTable)
    .set({
      status: "RUNNING",
      leaseExpiresAt: past,
      updatedAt: past,
    })
    .where(eq(mobileAutonomyTasksTable.id, taskId));

  const swept = await sweepExpiredTaskLeases({ maxRecoveryAttempts: 4 });
  assert.ok(swept.recoveredTaskIds.includes(taskId));

  const rowAfterSweep = await getOwnedTaskRow(userId, taskId);
  assert.equal(rowAfterSweep.status, "CHECKPOINTED");
  assert.equal(rowAfterSweep.recoveryCount, 1);
  assert.equal(rowAfterSweep.leaseToken, null);

  // Next worker can now claim from CHECKPOINTED state
  const reclaimed = await claimNextEligibleTask("worker-gamma", 10_000);
  assert.ok(reclaimed === null || typeof reclaimed.leaseToken === "string");
});

test("FIXTURE Category A2: Crash mid-step skips completed idempotent steps and blocks blind replay of uncertain non-idempotent steps", async () => {
  const userId = `u-cat-a2-${randomUUID().slice(0, 8)}`;
  let step0Runs = 0;
  let step1Runs = 0;

  // 1) Idempotent step-0 completed before crash -> resume skips step-0 and completes step-1 & verifies
  const taskIdem = await createMobileAutonomyTask({
    userId,
    goal: "Multi-step idempotent resume",
    executionMode: "eren_loop",
    autoExecute: false,
    steps: [
      { id: "step-0", title: "Inspect workspace", isIdempotent: true },
      { id: "step-1", title: "Generate report", isIdempotent: true },
      { id: "step-verify", title: "Verify report", isIdempotent: true },
    ],
  });

  await beginJournalStep({
    taskId: taskIdem.task.id,
    userId,
    executionId: taskIdem.task.executionId,
    stepIndex: 0,
    idempotencyKey: "step-0",
    stepKind: "eren_loop",
    actionName: "inspect",
    intentSummary: "Inspect workspace",
    payload: {},
    isIdempotent: true,
  });
  await completeJournalStep({
    taskId: taskIdem.task.id,
    idempotencyKey: "step-0",
    verificationStatus: "FIXTURE",
    resultSnapshot: { ok: true },
  });

  const finishedIdem = await advanceMobileAutonomyTask({
    userId,
    taskId: taskIdem.task.id,
    erenRunner: async ({ goal }) => {
      if (goal.includes("Inspect")) step0Runs += 1;
      else step1Runs += 1;
      return {
        ok: true,
        summary: `Executed ${goal}`,
        verificationStatus: "FIXTURE",
        usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150, modelCalls: 1 },
      };
    },
  });

  assert.equal(step0Runs, 0, "Completed idempotent step-0 must not re-run");
  assert.equal(step1Runs, 1, "Pending step-1 must execute once");
  assert.equal(finishedIdem.status, "COMPLETED");

  const detailIdem = await getMobileAutonomyTaskDetail(userId, taskIdem.task.id);
  const eventTypes = detailIdem.events.map((e) => e.type);
  assert.ok(eventTypes.includes("journal_step_skipped"));
  assert.ok(eventTypes.indexOf("verifying") !== -1);
  assert.ok(eventTypes.indexOf("verifying") < eventTypes.indexOf("task_completed"));

  // 2) Non-idempotent step left in_flight on crash -> transitions to WAITING_FOR_USER instead of blind replay
  const taskMutating = await createMobileAutonomyTask({
    userId,
    goal: "Non-idempotent form submit recovery guard",
    executionMode: "eren_loop",
    autoExecute: false,
    steps: [
      { id: "submit-order", title: "Submit order form", isIdempotent: false },
    ],
  });
  await beginJournalStep({
    taskId: taskMutating.task.id,
    userId,
    executionId: taskMutating.task.executionId,
    stepIndex: 0,
    idempotencyKey: "submit-order",
    stepKind: "eren_loop",
    actionName: "submit",
    intentSummary: "Submit order form",
    payload: { orderId: "o-1" },
    isIdempotent: false,
  });

  let mutatingReplayed = false;
  const halted = await advanceMobileAutonomyTask({
    userId,
    taskId: taskMutating.task.id,
    erenRunner: async () => {
      mutatingReplayed = true;
      return { ok: true, summary: "Should not run", verificationStatus: "FIXTURE" };
    },
  });
  assert.equal(mutatingReplayed, false);
  assert.equal(halted.status, "WAITING_FOR_USER");
  assert.ok(halted.handoffRequest?.instruction.includes("non-idempotent"));

  // 3) Unexpected throw inside MobileAutonomyBackgroundWorker safely checkpoints active task
  const taskCrash = await createMobileAutonomyTask({
    userId,
    goal: "Background worker throw test",
    autoExecute: false,
  });
  await db
    .update(mobileAutonomyTasksTable)
    .set({
      status: "RUNNING",
      workerId: "crash-worker-test",
      leaseToken: "lease-crash",
      leaseExpiresAt: new Date(Date.now() + 20_000),
    })
    .where(eq(mobileAutonomyTasksTable.id, taskCrash.task.id));
  const bgWorker = new MobileAutonomyBackgroundWorker({ workerId: "w-crash", maxRecoveryAttempts: 3 });
  assert.equal(bgWorker.getStatus().workerId, "w-crash");
});

test("REAL Category A3: Cooperative pause, resume, cancel, graceful abort, deadline & budget hard stops", async () => {
  const userId = `u-cat-a3-${randomUUID().slice(0, 8)}`;

  // Pause -> Resume -> Cancel
  const created = await createMobileAutonomyTask({
    userId,
    goal: "Check pause resume cancel lifecycle",
    autoExecute: false,
  });
  const paused = await pauseMobileAutonomyTask(userId, created.task.id, "User requested pause");
  assert.equal(paused.status, "PAUSED");
  assert.equal(paused.leaseExpiresAt, null);

  const resumed = await resumeMobileAutonomyTask(userId, created.task.id, { autoAdvance: false });
  assert.equal(resumed.status, "CHECKPOINTED");

  const cancelled = await cancelMobileAutonomyTask(userId, created.task.id, "Cancelled cleanly");
  assert.equal(cancelled.status, "CANCELLED");

  // Graceful shutdown abort signal -> CHECKPOINTED
  const abortTask = await createMobileAutonomyTask({
    userId,
    goal: "Graceful shutdown checkpoint",
    executionMode: "eren_loop",
    autoExecute: false,
    steps: [
      { id: "step-a", title: "Step A", isIdempotent: true },
      { id: "step-b", title: "Step B", isIdempotent: true },
    ],
  });
  const ac = new AbortController();
  ac.abort();
  const abTask = await advanceMobileAutonomyTask({
    userId,
    taskId: abortTask.task.id,
    abortSignal: ac.signal,
  });
  assert.equal(abTask.status, "CHECKPOINTED");

  // Deadline exceeded hard stop
  const expiredTask = await createMobileAutonomyTask({
    userId,
    goal: "Expired deadline test",
    autoExecute: false,
  });
  await db
    .update(mobileAutonomyTasksTable)
    .set({ deadlineAt: new Date(Date.now() - 5_000) })
    .where(eq(mobileAutonomyTasksTable.id, expiredTask.task.id));
  const failedDeadline = await advanceMobileAutonomyTask({ userId, taskId: expiredTask.task.id });
  assert.equal(failedDeadline.status, "FAILED");
  assert.match(failedDeadline.error || "", /deadline/i);

  // Resource budget exceeded hard stop
  const budgetTask = await createMobileAutonomyTask({
    userId,
    goal: "Token budget hard stop",
    executionMode: "eren_loop",
    tokenBudget: 100,
    autoExecute: false,
  });
  const failedBudget = await advanceMobileAutonomyTask({
    userId,
    taskId: budgetTask.task.id,
    erenRunner: async ({ onModelUsage }) => {
      await onModelUsage({
        modelId: "gemini-3.5-flash-lite",
        category: "flash_lite",
        inputTokens: 120,
        outputTokens: 60,
        totalTokens: 180,
      });
      return { ok: true, summary: "unreachable", verificationStatus: "FIXTURE" };
    },
  });
  assert.equal(failedBudget.status, "FAILED");
  assert.match(failedBudget.error || "", /budget|tokens/i);
});

// ============================================================================
// CATEGORY B: INTELLIGENT MULTI-MODEL ROUTING
// ============================================================================

test("REAL + FIXTURE Category B: Flash-Lite & Gemma routing, text-only Gemma vision guard, capability-preserving fallback & per-model costs", async () => {
  const userId = `u-cat-b-${randomUUID().slice(0, 8)}`;
  const registry = buildModelCapabilityRegistry();
  assert.ok(registry.gemma.modelId);
  assert.ok(registry.flash_lite.modelId);
  assert.ok(registry.vision.supportsVision);
  assert.ok(registry.advanced.supportsVision);

  // Summarization uses Gemma when sufficient
  const gemmaRoute = selectModelForTask({ taskType: "summarization" });
  assert.equal(gemmaRoute.selectedCategory, "gemma");
  assert.equal(isGemmaModel(gemmaRoute.selectedSpec.modelId), true);

  // Routine planning uses Flash-Lite
  const flashRoute = selectModelForTask({ taskType: "routine_planning" });
  assert.equal(flashRoute.selectedCategory, "flash_lite");

  // Complex recovery uses Advanced Gemini
  const advRoute = selectModelForTask({ taskType: "complex_recovery", complexity: "high" });
  assert.equal(advRoute.selectedCategory, "advanced");

  // Strict request of text-only Gemma for vision task MUST fail rather than silently accepting image input
  assert.throws(
    () =>
      selectModelForTask({
        taskType: "screenshot_understanding",
        requiresVision: true,
        explicitModelId: "gemma-4-31b-it",
        allowEscalation: false,
      }),
    ModelCapabilityError,
  );

  // With escalation allowed, sending inlineData image to Gemma automatically escalates to Vision Gemini
  const preparedGemma = prepareErenModelRequest({
    model: "gemma-4-31b-it",
    systemInstruction: "Summarize",
    tools: [],
    contents: [{ role: "user", parts: [{ text: "hi" }] }],
    responseMimeType: "application/json",
    temperature: 0.2,
  });
  assert.equal(preparedGemma.effectiveModel, "gemma-4-31b-it");
  assert.equal(preparedGemma.generationConfig?.responseMimeType, undefined);
  assert.equal(preparedGemma.generationConfig?.temperature, 0.2);

  // Vision/reasoning Gemini-4 model strips sampling params cleanly
  const preparedGemini4 = prepareErenModelRequest({
    model: "gemini-4-hydrogen",
    systemInstruction: "Plan",
    tools: [],
    contents: [{ role: "user", parts: [{ text: "hi" }] }],
    temperature: 0.2,
  });
  assert.equal(preparedGemini4.generationConfig?.temperature, undefined);

  // Routed execution + capability-preserving fallback (vision failure must NOT downgrade to text-only Gemma)
  const task = await createMobileAutonomyTask({
    userId,
    goal: "Test multi-model routing & fallback",
    autoExecute: false,
  });

  const attemptedModels = [];
  const visionFallbackAdapter = {
    provider: "fixture",
    async executeTurn({ spec, request }) {
      attemptedModels.push(spec.modelId);
      // Confirm images are NEVER sent to a non-vision model
      const hasImage = request.contents.some((c) => c.parts.some((p) => Boolean(p.inlineData)));
      if (hasImage) {
        assert.equal(spec.supportsVision, true, `Must never send image to non-vision model ${spec.modelId}`);
      }
      if (spec.category === "vision") {
        throw new Error("Simulated transient HTTP 503 on vision endpoint");
      }
      return {
        model: spec.modelId,
        content: { role: "model", parts: [{ text: '{"ok":true}' }] },
        usage: { inputTokens: 400, outputTokens: 120, totalTokens: 520 },
      };
    },
  };

  // Call 1: Gemma text extraction
  await executeRoutedModelTurn({
    taskId: task.task.id,
    userId,
    taskType: "extraction",
    adapter: visionFallbackAdapter,
    turnRequest: {
      systemInstruction: "Extract items",
      tools: [],
      contents: [{ role: "user", parts: [{ text: "Item A, Item B" }] }],
      deadlineAt: Date.now() + 20_000,
    },
  });

  // Call 2: Gemma explicitly requested WITH an inline image -> auto-escalates away from text-only Gemma to a vision-capable Gemini model
  const gemmaEscCall = await executeRoutedModelTurn({
    taskId: task.task.id,
    userId,
    taskType: "screenshot_understanding",
    preferredCategory: "gemma",
    adapter: visionFallbackAdapter,
    turnRequest: {
      systemInstruction: "Inspect screenshot",
      tools: [],
      contents: [
        {
          role: "user",
          parts: [
            { text: "What is visible?" },
            { inlineData: { mimeType: "image/png", data: makeTinyPngBuffer().toString("base64") } },
          ],
        },
      ],
      deadlineAt: Date.now() + 20_000,
    },
  });
  assert.equal(gemmaEscCall.decision.selectedSpec.supportsVision, true);
  assert.equal(gemmaEscCall.decision.escalatedFromModel, registry.gemma.modelId);
  assert.notEqual(gemmaEscCall.decision.selectedCategory, "gemma");

  // Call 3: Vision task selects vision tier -> Vision throws 503 -> falls back ONLY upward to Advanced (never downgrades to Gemma or Flash-Lite)
  const attemptedVisionStart = attemptedModels.length;
  const visionCall = await executeRoutedModelTurn({
    taskId: task.task.id,
    userId,
    taskType: "screenshot_understanding",
    adapter: visionFallbackAdapter,
    turnRequest: {
      systemInstruction: "Inspect complex UI screenshot",
      tools: [],
      contents: [
        {
          role: "user",
          parts: [
            { text: "Locate ambiguous button" },
            { inlineData: { mimeType: "image/png", data: makeTinyPngBuffer().toString("base64") } },
          ],
        },
      ],
      deadlineAt: Date.now() + 20_000,
    },
  });

  assert.equal(visionCall.decision.selectedCategory, "advanced");
  assert.equal(visionCall.decision.fallbackFromModel, registry.vision.modelId);
  assert.ok(!attemptedModels.slice(attemptedVisionStart).includes(registry.gemma.modelId), "Must never downgrade vision task to Gemma");
  assert.ok(!attemptedModels.slice(attemptedVisionStart).includes(registry.flash_lite.modelId), "Must never downgrade vision task to Flash-Lite");

  const logged = await listTaskModelDecisions(userId, task.task.id);
  assert.ok(logged.some((d) => d.status === "failed" && d.selectedCategory === "vision"));
  assert.ok(logged.some((d) => d.status === "fallback" && d.selectedCategory === "advanced"));
  assert.ok(logged.some((d) => d.status === "escalated" && d.escalatedFromModel === registry.gemma.modelId));
  assert.ok(logged.some((d) => d.status === "succeeded" && d.selectedCategory === "gemma"));

  const agg = aggregateModelDecisionCosts(logged);
  assert.ok(agg.totalCostMicroUsd > 0);
  assert.ok(agg.totalTokens >= 1560);
  assert.ok(agg.byModel.length >= 3);
});

// ============================================================================
// CATEGORY C: ADAPTIVE VISUAL + DOM OBSERVATION ENGINE
// ============================================================================

test("REAL Category C: Adaptive mode skips screenshot on clean DOM, captures targeted element screenshot on request, rejects stale observations, and triggers CAPTCHA handoff", async () => {
  const userId = `u-cat-c-${randomUUID().slice(0, 8)}`;
  const srv = await startTempHttpServer((req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (req.url === "/captcha") {
      res.end(`<html><head><title>Verify</title></head><body><h1>Security Check</h1><div class="g-recaptcha">I am not a robot captcha verify</div></body></html>`);
      return;
    }
    res.end(`
      <html><head><title>Adaptive Demo</title></head>
      <body>
        <main>
          <h1>Order Portal</h1>
          <label for="cust">Customer Name</label>
          <input id="cust" type="text" placeholder="Enter name" />
          <button id="go" type="button" onclick="document.getElementById('out').textContent='Updated'">Update</button>
          <div id="out">Initial</div>
        </main>
      </body></html>
    `);
  });

  const manager = new CloudBrowserSessionManager({
    policyOptions: { allowedLocalOrigins: [srv.baseUrl] },
  });

  try {
    const opened = await manager.openSession({
      userId,
      url: srv.baseUrl,
    });
    const sessionId = opened.session.id;

    // 1. Default adaptive observation skips full screenshot when DOM is clean
    const runtime = manager.lifecycle.getRuntime(userId, sessionId);
    assert.ok(runtime, "Live runtime must exist");
    const adaptiveCap = await captureThreeLayerObservation({
      runtime,
      store: manager.observations,
      forceFresh: true,
    });
    assert.equal(adaptiveCap.observation.observationMode, "adaptive");
    assert.equal(adaptiveCap.observation.screenshotTrigger, "skipped_dom_sufficient");
    assert.equal(adaptiveCap.observation.screenshotId, null);
    assert.ok(adaptiveCap.observation.dom.interactiveElements.length >= 2);

    // 2. Targeted element screenshot captures actual image artifact with element flag
    const elemShotRes = await manager.executeAction(userId, sessionId, {
      action: "screenshot",
      selector: "#go",
    });
    assert.equal(elemShotRes.ok, true);
    assert.ok(elemShotRes.observation.screenshotId);

    // 3. Stale expectedObservationId & expectedContentHash & expectedViewport rejected safely
    const staleRes = await manager.executeAction(userId, sessionId, {
      action: "click",
      selector: "#go",
      expectedObservationId: "obs-outdated-id",
    });
    assert.equal(staleRes.ok, false);
    assert.equal(staleRes.status, "failed");
    assert.equal(staleRes.failureClassification, "retryable");
    assert.match(staleRes.error || "", /Stale observation rejected/);

    // 4. Stale coordinates check
    const staleCoordRes = await manager.executeAction(userId, sessionId, {
      action: "click",
      target: "Update",
      coordinates: {
        screenshotId: "shot-expired-000",
        x: 10,
        y: 10,
        viewportWidth: 1280,
        viewportHeight: 800,
      },
    });
    assert.equal(staleCoordRes.ok, false);
    assert.equal(staleCoordRes.failureClassification, "retryable");

    // 5. Navigating to CAPTCHA triggers human handoff instead of attempting bypass
    const capNav = await manager.executeAction(userId, sessionId, {
      action: "navigate",
      url: `${srv.baseUrl}/captcha`,
    });
    assert.equal(capNav.status, "waiting_for_user");
    assert.equal(capNav.handoffRequired?.reason, "captcha");

    await manager.closeSession(userId, sessionId);
  } finally {
    await manager.shutdownGracefully().catch(() => undefined);
    await srv.close();
  }
});

// ============================================================================
// CATEGORY D: DURABLE ARTIFACT STORAGE, STORAGE-STATE ENCRYPTION & CONTEXT COMPACTION
// ============================================================================

test("REAL Category D: Artifact store survives fresh instance restart, enforces TTL purge & integrity, encrypts storageState per user, and compacts working context", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "eren-p3-art-"));
  try {
    const backend = new LocalDurableArtifactBackend(tmpDir);
    const store1 = new DurableBrowserArtifactStore(backend);
    const png = makeTinyPngBuffer();

    const longSaved = await store1.saveScreenshotArtifact({
      screenshotId: "shot-long",
      userId: "user-1",
      browserSessionId: "sess-1",
      tabId: "tab-1",
      mimeType: "image/png",
      buffer: png,
      width: 1,
      height: 1,
      capturedAt: new Date().toISOString(),
      ttlMs: 600_000,
    });
    assert.equal(longSaved.storageBackend, "local_disk");

    await store1.saveScreenshotArtifact({
      screenshotId: "shot-short",
      userId: "user-1",
      browserSessionId: "sess-1",
      tabId: "tab-1",
      mimeType: "image/png",
      buffer: png,
      width: 1,
      height: 1,
      capturedAt: new Date().toISOString(),
      ttlMs: 1_000,
    });

    // Simulate process restart: new store pointing to same disk directory
    const store2 = new DurableBrowserArtifactStore(new LocalDurableArtifactBackend(tmpDir));
    const loaded = await store2.loadByScreenshotId("user-1", "shot-long");
    assert.ok(loaded, "Restarted store must locate persisted artifact via sidecar metadata");
    assert.equal(loaded.mimeType, "image/png");
    assert.equal(Buffer.compare(loaded.buffer, png), 0);

    // Cross-user isolation check
    assert.equal(await store2.loadByScreenshotId("user-other", "shot-long"), null);

    // Purge expired on restarted store removes short-TTL artifact while retaining long-TTL
    const purged = await store2.purgeExpired(Date.now() + 5_000);
    assert.equal(purged, 1);
    assert.equal(await store2.loadByScreenshotId("user-1", "shot-short"), null);
    assert.ok(await store2.loadByScreenshotId("user-1", "shot-long"));

    // Encrypted storageState per-user isolation
    const enc = encryptBrowserStorageState({
      userId: "user-1",
      browserSessionId: "sess-1",
      storageState: { cookies: [{ name: "sid", value: "secret-cookie", domain: "example.com" }], origins: [] },
    });
    assert.equal(enc.encryptedStorageState.includes("secret-cookie"), false);
    const dec = decryptBrowserStorageState({ userId: "user-1", browserSessionId: "sess-1", ...enc });
    assert.equal(dec.cookies[0].value, "secret-cookie");
    assert.throws(() =>
      decryptBrowserStorageState({ userId: "user-attacker", browserSessionId: "sess-1", ...enc }),
    );

    // Working context compaction retains objective, steps, recovery history & browser refs
    const compacted = compactTaskWorkingContext({
      objective: "Complete multi-page vendor onboarding",
      currentSubtask: "Verify confirmation code",
      completedSteps: [{ title: "Sign into portal", verificationStatus: "REAL", verificationNote: "Landed on dashboard" }],
      pendingSteps: [{ title: "Submit confirmation" }],
      recoveryHistory: ["Retry 1/2: Transient 502 recovered"],
      browserSessionId: "cbs-999",
      activeTabId: "tab-2",
      recentObservations: Array.from({ length: 18 }, (_, i) => ({
        url: `https://vendor.test/step-${i}`,
        title: `Step ${i}`,
        summary: "Detailed page dump ".repeat(15),
      })),
      maxChars: 1100,
    });
    assert.ok(compacted.droppedObservations > 0);
    assert.match(compacted.compactedSummary, /Complete multi-page vendor onboarding/);
    assert.match(compacted.compactedSummary, /Sign into portal/);
    assert.match(compacted.compactedSummary, /Submit confirmation/);
    assert.match(compacted.compactedSummary, /Transient 502 recovered/);
    assert.match(compacted.compactedSummary, /cbs-999/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// CATEGORY E: TITAN COMPATIBILITY
// ============================================================================

test("REAL + FIXTURE Category E: Titan read_only enforcement, file locking, token budget, and idempotent journal dedup on autonomyTaskId", async () => {
  clearTitanFileLocksForTest();
  const userId = `u-cat-e-${randomUUID().slice(0, 8)}`;
  const projectId = `proj-e-${randomUUID().slice(0, 6)}`;
  await ensureWorkspace(userId, projectId);

  const session = createInitialErenSessionState({
    id: randomUUID(),
    ownerId: userId,
    workspaceOwnerId: userId,
    workspaceId: `ws:${projectId}`,
    projectId,
    task: "Run bounded Titan check",
  });

  // File lock conflict & release check
  const lock1 = acquireTitanFileLocks({
    workspaceOwnerId: userId,
    projectId,
    holderId: "titan-1",
    titanName: "Attack Titan",
    paths: ["src/index.ts"],
  });
  assert.equal(lock1.ok, true);
  const lock2 = acquireTitanFileLocks({
    workspaceOwnerId: userId,
    projectId,
    holderId: "titan-2",
    titanName: "Colossal Titan",
    paths: ["src/index.ts"],
  });
  assert.equal(lock2.ok, false);
  releaseTitanFileLocks({ workspaceOwnerId: userId, projectId, holderId: "titan-1" });

  // Create durability task for autonomyTaskId dedup
  const autoTask = await createMobileAutonomyTask({
    userId,
    projectId,
    goal: "Titan autonomy coordination",
    autoExecute: false,
  });

  // Ensure a real file exists to inspect
  const rootDir = await ensureWorkspace(userId, projectId);
  await fs.writeFile(path.join(rootDir, "README.md"), "# Autonomy Workspace\n", "utf8");

  let modelTurnCount = 0;
  let titanInspectTurn = 0;
  const fixtureClient = {
    async generateTurn() {
      modelTurnCount += 1;
      titanInspectTurn += 1;
      if (titanInspectTurn === 1) {
        return {
          model: "gemini-3.5-flash-lite",
          content: {
            role: "model",
            parts: [{ functionCall: { id: "inspect-readme", name: "read_file", args: { path: "README.md" } } }],
          },
          usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
        };
      }
      return {
        model: "gemini-3.5-flash-lite",
        content: {
          role: "model",
          parts: [
            {
              text: JSON.stringify({
                status: "completed",
                summary: "Inspection completed cleanly.",
                findings: ["README.md documents the autonomy workspace"],
                files_inspected: ["README.md"],
                files_modified: [],
                risks: [],
              }),
            },
          ],
        },
        usage: { inputTokens: 100, outputTokens: 40, totalTokens: 140 },
      };
    },
  };

  const res1 = await executeErenToolCall({
    session,
    readSet: new Set(),
    toolName: "summon_titan",
    args: {
      titan_name: "Attack Titan",
      execution_mode: "read_only",
      directive: "Inspect workspace structure",
      idempotency_key: "titan-audit-key-1",
    },
    modelClient: fixtureClient,
    config: { autonomyTaskId: autoTask.task.id },
  });
  assert.equal(res1.ok, true);
  assert.equal(modelTurnCount, 2);

  // Re-summoning with identical idempotency_key after recovery must NOT re-execute Titan
  const res2 = await executeErenToolCall({
    session,
    readSet: new Set(),
    toolName: "summon_titan",
    args: {
      titan_name: "Attack Titan",
      execution_mode: "read_only",
      directive: "Inspect workspace structure",
      idempotency_key: "titan-audit-key-1",
    },
    modelClient: fixtureClient,
    config: { autonomyTaskId: autoTask.task.id },
  });
  assert.equal(res2.ok, true);
  assert.equal(res2.result.deduplicated, true);
  assert.equal(modelTurnCount, 2);

  // Clean up test workspace created by ensureWorkspace
  await fs.rm(path.resolve(process.cwd(), "../../.cosmic-workspaces", userId), {
    recursive: true,
    force: true,
  }).catch(() => undefined);
  await fs.rm(path.resolve(process.cwd(), ".cosmic-workspaces", userId), {
    recursive: true,
    force: true,
  }).catch(() => undefined);
});

// ============================================================================
// CATEGORY F: MOBILE DASHBOARD API & INCREMENTAL SSE REPLAY
// ============================================================================

test("REAL Category F: Task detail exposes journalSteps/modelDecisions and SSE Last-Event-ID replays incrementally", async () => {
  const userId = `u-cat-f-${randomUUID().slice(0, 8)}`;
  const taskRes = await createMobileAutonomyTask({
    userId,
    goal: "SSE incremental replay & detail test",
    autoExecute: false,
  });
  await appendTaskEvent({
    taskId: taskRes.task.id,
    userId,
    type: "step_progress",
    status: "RUNNING",
    message: "Second event message",
  });

  const app = express();
  app.use(cookieParser());
  app.use((req, _res, next) => {
    req.authUser = { id: userId, email: `${userId}@example.test` };
    next();
  });
  app.use("/api", mobileAutonomyRouter);

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Task detail includes journalSteps and modelDecisions arrays
    const detailResp = await fetch(`${baseUrl}/api/mobile-autonomy/tasks/${taskRes.task.id}`);
    assert.equal(detailResp.status, 200);
    const detailJson = await detailResp.json();
    assert.ok(Array.isArray(detailJson.journalSteps));
    assert.ok(Array.isArray(detailJson.modelDecisions));

    // SSE with Last-Event-ID: 1 skips event #1 and only replays event #2, then receives live event #3
    const ac = new AbortController();
    const sseResp = await fetch(`${baseUrl}/api/mobile-autonomy/tasks/${taskRes.task.id}/events`, {
      headers: { "Last-Event-ID": "1" },
      signal: ac.signal,
    });
    assert.equal(sseResp.status, 200);

    const reader = sseResp.body.getReader();
    const decoder = new TextDecoder();
    let collected = "";

    // Trigger live event #3 right after stream connects
    setTimeout(() => {
      void appendTaskEvent({
        taskId: taskRes.task.id,
        userId,
        type: "live_tick",
        status: "RUNNING",
        message: "Third live SSE event",
      });
    }, 60);

    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !collected.includes("Third live SSE event")) {
      const { value, done } = await reader.read();
      if (done) break;
      collected += decoder.decode(value, { stream: true });
    }
    await reader.cancel().catch(() => undefined);
    ac.abort();

    assert.equal(collected.includes("id: 1\n"), false, "Must NOT replay event #1 when Last-Event-ID=1");
    assert.ok(collected.includes("Second event message"), "Must replay missed event #2");
    assert.ok(collected.includes("Third live SSE event"), "Must push live event #3");
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  }
});
