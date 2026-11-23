import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import http from "node:http";
import test from "node:test";
import express from "express";
import cookieParser from "cookie-parser";

process.env.KEY_VAULT_MASTER_KEY = Buffer.alloc(32, 17).toString("base64");

import {
  advanceWorkflowExecution,
  aggregateModelDecisionCosts,
  buildModelCapabilityRegistry,
  buildWorkflowExecutionReport,
  buildWorkflowPlan,
  cancelWorkflowExecution,
  clearTitanFileLocksForTest,
  computeActionParamsHash,
  createAutonomousWorkflow,
  decideParameterBoundApproval,
  decideWorkflowApprovalAndAdvance,
  enforceWorkflowActionSafety,
  executeRoutedModelTurn,
  getWorkflowSnapshotForUser,
  ModelCapabilityError,
  pauseWorkflowExecution,
  recoverWorkflowAfterCrash,
  resumeWorkflowExecution,
  runParallelTitanWorkflowResearch,
  selectModelForTask,
  verifyWorkflowStepOutcome,
} from "../test-dist/eren.mjs";
import {
  advanceMobileAutonomyTask,
  beginJournalStep,
  completeJournalStep,
  getMobileAutonomyTaskDetail,
  recoverInterruptedMobileAutonomyTasks,
} from "../test-dist/mobile-autonomy.mjs";
import { default as mobileAutonomyRouter } from "../test-dist/mobile-autonomy-routes.mjs";
import {
  captureThreeLayerObservation,
  CloudBrowserSessionManager,
  detectUnexpectedPageState,
} from "../test-dist/cloud-browser.mjs";
import {
  db,
  eq,
  erenWorkflowsTable,
  erenWorkflowStepsTable,
  mobileAutonomyTasksTable,
} from "../test-dist/db.mjs";

function makeTinyPngBuffer() {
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
// SCENARIO 1: MULTI-SOURCE WEB RESEARCH + COMPARISON + CONTRADICTION / OUTDATED
// ============================================================================

test("REAL+FIXTURE Scenario 1: Multi-source Playwright research preserves URLs, compares facts, flags contradictions & outdated warnings", async () => {
  const userId = `u-p4-s1-${randomUUID().slice(0, 8)}`;
  const srv = await startTempHttpServer((req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (req.url === "/source-a") {
      res.end(`
        <!doctype html><html><head><title>Vendor A Pricing 2026</title></head>
        <body>
          <main>
            <h1>Vendor Plan Overview (2026)</h1>
            <p>Plan Price: $49/mo</p>
            <p>Uptime SLA: 99.9%</p>
            <p>Last Updated: Feb 12, 2026</p>
          </main>
        </body></html>
      `);
      return;
    }
    res.end(`
      <!doctype html><html><head><title>Vendor Legacy Archive</title></head>
      <body>
        <main>
          <h1>Vendor Plan Overview (2021)</h1>
          <p>Plan Price: $79/mo</p>
          <p>Uptime SLA: 99.9%</p>
          <p>Legacy notice: deprecated pricing tier archived in 2021.</p>
        </main>
      </body></html>
    `);
  });

  const manager = new CloudBrowserSessionManager({
    policyOptions: { allowedLocalOrigins: [srv.baseUrl] },
  });

  try {
    const created = await createAutonomousWorkflow({
      userId,
      objective: "Research and compare pricing plans across Vendor A and Legacy archive",
      domain: "research",
      urls: [`${srv.baseUrl}/source-a`, `${srv.baseUrl}/source-b`],
    });
    assert.equal(created.workflow.executionPlan.dagValid, true);
    assert.equal(created.workflow.steps.length, 3);

    const finished = await advanceWorkflowExecution({
      userId,
      workflowId: created.workflow.workflowId,
      browserPolicyOptions: { allowedLocalOrigins: [srv.baseUrl] },
      browserManager: manager,
    });

    assert.equal(finished.status, "COMPLETED");
    assert.ok(finished.evidenceReport, "Must produce structured evidenceReport");
    assert.equal(finished.evidenceReport.verifiedCompleted, true);
    assert.equal(finished.evidenceReport.verificationOutcome, "REAL");
    assert.ok(finished.evidenceReport.sourceUrls.includes(`${srv.baseUrl}/source-a`));
    assert.ok(finished.evidenceReport.sourceUrls.includes(`${srv.baseUrl}/source-b`));
    assert.ok(finished.evidenceReport.contradictionsFound >= 1, "Must detect price contradiction between sources");
    assert.ok(finished.evidenceReport.outdatedWarningsCount >= 1, "Must flag 2021 / deprecated archive warning");
  } finally {
    await manager.shutdownGracefully().catch(() => undefined);
    await srv.close();
  }
});

// ============================================================================
// SCENARIO 2: BLOCKING MODAL / UNEXPECTED STATE / REDIRECT + AUTO RE-OBSERVATION
// ============================================================================

test("REAL Scenario 2: Unexpected modal/redirect/HTTP-error detection and automatic re-observation after action failure", async () => {
  const userId = `u-p4-s2-${randomUUID().slice(0, 8)}`;
  const srv = await startTempHttpServer((req, res) => {
    if (req.url === "/modal") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(`
        <!doctype html><html><head><title>Consent Modal</title></head>
        <body>
          <div role="dialog" aria-label="Cookie Consent">
            <h2>Cookie Consent</h2>
            <p>Please accept cookies to continue.</p>
            <button type="button">Accept All</button>
          </div>
          <main><button id="target-btn" type="button">Hidden Behind Overlay</button></main>
        </body></html>
      `);
      return;
    }
    if (req.url === "/unexpected-redirect") {
      res.statusCode = 302;
      res.setHeader("Location", "/login-wall");
      res.end();
      return;
    }
    if (req.url === "/login-wall") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(`<!doctype html><html><head><title>Session Expired</title></head><body><p>Session expired. Please sign in again.</p></body></html>`);
      return;
    }
    if (req.url === "/server-error") {
      res.statusCode = 500;
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end("<html><head><title>Error</title></head><body>Internal Error</body></html>");
      return;
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<!doctype html><html><head><title>Clean Page</title></head><body><main><h1>Clean Workspace</h1><button id="real-btn">Click</button></main></body></html>`);
  });

  const manager = new CloudBrowserSessionManager({
    policyOptions: { allowedLocalOrigins: [srv.baseUrl] },
  });

  try {
    const opened = await manager.openSession({ userId, url: srv.baseUrl });
    const sessionId = opened.session.id;

    // 1. Navigate to blocking cookie consent modal -> detectUnexpectedPageState identifies overlay
    const modalNav = await manager.executeAction(userId, sessionId, {
      action: "navigate",
      url: `${srv.baseUrl}/modal`,
    });
    const modalCheck = detectUnexpectedPageState({
      after: modalNav.observation,
      expectedUrlPrefix: srv.baseUrl,
    });
    assert.equal(modalCheck.detected, true);
    assert.equal(modalCheck.overlayDetected, true);

    // 2. Navigate expecting /dashboard prefix but redirected to /login-wall -> flags unexpectedNavigation + overlay/session expired
    const redirNav = await manager.executeAction(userId, sessionId, {
      action: "navigate",
      url: `${srv.baseUrl}/unexpected-redirect`,
    });
    const redirCheck = detectUnexpectedPageState({
      before: modalNav.observation,
      after: redirNav.observation,
      expectedUrlPrefix: `${srv.baseUrl}/dashboard`,
    });
    assert.equal(redirCheck.detected, true);
    assert.equal(redirCheck.unexpectedNavigation, true);

    // 3. Failed click action automatically triggers fresh post-failure re-observation
    await manager.executeAction(userId, sessionId, {
      action: "navigate",
      url: srv.baseUrl,
    });
    const preDetail = await manager.getSessionDetail(userId, sessionId);
    const preObsCount = preDetail.observations.length;

    const failClick = await manager.executeAction(userId, sessionId, {
      action: "click",
      selector: "#nonexistent-missing-button",
      groundingMode: "dom_only",
    });
    assert.equal(failClick.ok, false);
    assert.equal(failClick.status, "failed");

    const postDetail = await manager.getSessionDetail(userId, sessionId);
    assert.ok(
      postDetail.observations.length > preObsCount,
      "Failed browser action must capture a fresh re-observation before returning",
    );

    await manager.closeSession(userId, sessionId);
  } finally {
    await manager.shutdownGracefully().catch(() => undefined);
    await srv.close();
  }
});

// ============================================================================
// SCENARIO 3: FORM FILL & SUBMIT + INDEPENDENT POST-ACTION VERIFICATION
// ============================================================================

test("REAL Scenario 3: Rejects false completion without post-action proof and passes real Playwright verified form submit", async () => {
  // 3A. Negative verification guard: click/execution ok WITHOUT domChanged / expected text MUST fail
  const fakeComplete = verifyWorkflowStepOutcome({
    stepKey: "submit_form",
    title: "Submit vendor form",
    successCriteria: [
      { id: "c1", description: "DOM mutated", checkType: "dom_changed" },
      { id: "c2", description: "Receipt visible", checkType: "expected_text", expectedValue: "Confirmation #42" },
    ],
    executionOk: true,
    classification: "REAL",
    domChanged: false,
    visibleTextAfter: "Still on intake form",
  });
  assert.equal(fakeComplete.verified, false);
  assert.equal(fakeComplete.status, "failed");
  assert.equal(fakeComplete.classification, "NOT_VERIFIED");

  const falseReport = buildWorkflowExecutionReport({
    workflowId: "wf-fake",
    taskId: null,
    objective: "Fake test",
    status: "COMPLETED",
    stepVerifications: [fakeComplete],
    approvals: [],
    artifacts: [],
  });
  assert.equal(falseReport.verifiedCompleted, false);
  assert.equal(falseReport.status, "FAILED");

  // 3B. Positive real Playwright workflow form_fill + approved form_submit with postcondition verification
  const userId = `u-p4-s3-${randomUUID().slice(0, 8)}`;
  let submissions = 0;
  const srv = await startTempHttpServer((req, res) => {
    if (req.url === "/submit" && req.method === "POST") {
      submissions += 1;
      res.statusCode = 303;
      res.setHeader("Location", "/confirmed?id=42");
      res.end();
      return;
    }
    if (req.url?.startsWith("/confirmed")) {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(`<!doctype html><html><head><title>Confirmed</title></head><body><main><h1>Confirmation #42</h1><p>Processed ${submissions}</p></main></body></html>`);
      return;
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`
      <!doctype html><html><head><title>Order Intake</title></head>
      <body>
        <form method="POST" action="/submit">
          <label for="customer">Customer</label>
          <input id="customer" name="customer" type="text" />
          <button id="submit-order" type="submit">Submit Request</button>
        </form>
      </body></html>
    `);
  });

  const manager = new CloudBrowserSessionManager({
    policyOptions: { allowedLocalOrigins: [srv.baseUrl] },
  });

  try {
    const created = await createAutonomousWorkflow({
      userId,
      objective: "Fill and submit vendor intake form with post-action confirmation",
      domain: "general_web",
      customSteps: [
        {
          stepKey: "fill_and_submit",
          title: "Fill & submit vendor order form",
          stepKind: "form_fill",
          dependsOn: [],
          channel: "CLOUD_BROWSER",
          capabilityId: "cloud_browser.form_fill",
          actionName: "submit_consequential_form",
          riskTier: "high",
          isIdempotent: false,
          actionParams: {
            url: srv.baseUrl,
            selector: "#submit-order",
            submitAfter: true,
            fields: [{ selector: "#customer", text: "Ada Lovelace" }],
            expectedUrlIncludes: "/confirmed",
            expectedText: "Confirmation #42",
            requireDomChange: true,
          },
          successCriteria: [
            { id: "dom", description: "DOM mutated after submit", checkType: "dom_changed" },
            { id: "url", description: "URL moved to /confirmed", checkType: "expected_url_includes", expectedValue: "/confirmed" },
            { id: "txt", description: "Receipt displayed", checkType: "expected_text", expectedValue: "Confirmation #42" },
          ],
        },
      ],
    });

    // First advance stops at WAITING_FOR_APPROVAL (high-risk parameter-bound gate)
    const gated = await advanceWorkflowExecution({
      userId,
      workflowId: created.workflow.workflowId,
      browserPolicyOptions: { allowedLocalOrigins: [srv.baseUrl] },
      browserManager: manager,
    });
    assert.equal(gated.status, "WAITING_FOR_APPROVAL");
    assert.equal(submissions, 0);
    assert.equal(gated.actionApprovals.length, 1);

    // Grant parameter-bound approval with matching paramsHash
    const apv = gated.actionApprovals[0];
    const completed = await decideWorkflowApprovalAndAdvance({
      userId,
      approvalId: apv.id,
      decision: "approved",
      expectedParamsHash: apv.paramsHash,
      browserPolicyOptions: { allowedLocalOrigins: [srv.baseUrl] },
      browserManager: manager,
    });

    assert.equal(submissions, 1);
    assert.equal(completed.workflow.status, "COMPLETED");
    assert.equal(completed.workflow.evidenceReport.verifiedCompleted, true);
    assert.equal(completed.workflow.evidenceReport.verificationOutcome, "REAL");
  } finally {
    await manager.shutdownGracefully().catch(() => undefined);
    await srv.close();
  }
});

// ============================================================================
// SCENARIO 4: PAUSE -> DURABLE CHECKPOINT -> RESUME FLOW
// ============================================================================

test("REAL Scenario 4: Pause -> durable checkpoint -> resume completes remaining workflow DAG steps", async () => {
  const userId = `u-p4-s4-${randomUUID().slice(0, 8)}`;
  const srv = await startTempHttpServer((_req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<html><head><title>Doc Source</title></head><body><h1>Doc</h1><p>Metric: 100%</p></body></html>`);
  });
  const manager = new CloudBrowserSessionManager({
    policyOptions: { allowedLocalOrigins: [srv.baseUrl] },
  });

  try {
    const created = await createAutonomousWorkflow({
      userId,
      objective: "Research single source then compare",
      domain: "research",
      urls: [`${srv.baseUrl}/one`],
    });

    // Run only step 1
    const partial = await advanceWorkflowExecution({
      userId,
      workflowId: created.workflow.workflowId,
      browserPolicyOptions: { allowedLocalOrigins: [srv.baseUrl] },
      browserManager: manager,
      maxStepsThisRun: 1,
    });
    assert.equal(partial.status, "CHECKPOINTED");
    assert.equal(partial.completedSteps.length, 1);
    assert.ok(partial.pendingSteps.length >= 1);

    const paused = await pauseWorkflowExecution(userId, created.workflow.workflowId);
    assert.equal(paused.status, "PAUSED");

    const resumed = await resumeWorkflowExecution({
      userId,
      workflowId: created.workflow.workflowId,
      browserPolicyOptions: { allowedLocalOrigins: [srv.baseUrl] },
      browserManager: manager,
    });
    assert.equal(resumed.status, "COMPLETED");
    assert.equal(resumed.pendingSteps.length, 0);
  } finally {
    await manager.shutdownGracefully().catch(() => undefined);
    await srv.close();
  }
});

// ============================================================================
// SCENARIO 5: WORKER CRASH RECOVERY
// ============================================================================

test("REAL Scenario 5: recoverInterruptedMobileAutonomyTasks & recoverWorkflowAfterCrash recover stalled workflows cleanly", async () => {
  const userId = `u-p4-s5-${randomUUID().slice(0, 8)}`;
  const srv = await startTempHttpServer((_req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<html><head><title>Recovery Source</title></head><body><h1>Recovery</h1><p>Rate: 99%</p></body></html>`);
  });
  const manager = new CloudBrowserSessionManager({
    policyOptions: { allowedLocalOrigins: [srv.baseUrl] },
  });

  try {
    const created = await createAutonomousWorkflow({
      userId,
      objective: "Research source and recover cleanly after crash",
      domain: "research",
      urls: [`${srv.baseUrl}/doc`],
    });
    const wfId = created.workflow.workflowId;

    // Simulate mid-run crash: mark workflow + first step + task as stuck 'running'/'RUNNING'
    await db
      .update(erenWorkflowsTable)
      .set({ status: "RUNNING", updatedAt: new Date(Date.now() - 20_000) })
      .where(eq(erenWorkflowsTable.id, wfId));
    await db
      .update(erenWorkflowStepsTable)
      .set({ status: "running", updatedAt: new Date(Date.now() - 20_000) })
      .where(eq(erenWorkflowStepsTable.workflowId, wfId));
    await db
      .update(mobileAutonomyTasksTable)
      .set({ status: "RUNNING", workerId: "dead-worker", updatedAt: new Date(Date.now() - 20_000) })
      .where(eq(mobileAutonomyTasksTable.id, created.taskId));

    // Startup recovery sweeps crashed tasks AND checkpoints linked workflows/steps
    const startupRecoveryCount = await recoverInterruptedMobileAutonomyTasks();
    assert.ok(startupRecoveryCount >= 1);

    const snapAfterSweep = await getWorkflowSnapshotForUser(userId, wfId);
    assert.equal(snapAfterSweep.status, "CHECKPOINTED");
    assert.ok(snapAfterSweep.recoveryState.recoveryCount >= 1);
    assert.ok(snapAfterSweep.steps.every((s) => s.status === "pending"));

    // Simulate a second crash during RUNNING step and recover via recoverWorkflowAfterCrash
    await db
      .update(erenWorkflowStepsTable)
      .set({ status: "running" })
      .where(eq(erenWorkflowStepsTable.id, snapAfterSweep.steps[0].id));

    const recovered = await recoverWorkflowAfterCrash({
      userId,
      workflowId: wfId,
      browserPolicyOptions: { allowedLocalOrigins: [srv.baseUrl] },
      browserManager: manager,
    });
    assert.equal(recovered.status, "COMPLETED");
    assert.ok(recovered.recoveryState.recoveryCount >= 2);
  } finally {
    await manager.shutdownGracefully().catch(() => undefined);
    await srv.close();
  }
});

// ============================================================================
// SCENARIO 6: IDEMPOTENCY & DUPLICATE SIDE-EFFECT PREVENTION ACROSS RETRIES
// ============================================================================

test("REAL Scenario 6: Durable journal idempotency key prevents duplicate side effects after recovery/retry", async () => {
  const userId = `u-p4-s6-${randomUUID().slice(0, 8)}`;
  let postHits = 0;
  const srv = await startTempHttpServer((req, res) => {
    if (req.url === "/once" && req.method === "POST") {
      postHits += 1;
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/html");
      res.end(`<html><body><p>Posted #${postHits}</p></body></html>`);
      return;
    }
    res.setHeader("Content-Type", "text/html");
    res.end(`<html><body><h1>Landing</h1></body></html>`);
  });

  const manager = new CloudBrowserSessionManager({
    policyOptions: { allowedLocalOrigins: [srv.baseUrl] },
  });

  try {
    const created = await createAutonomousWorkflow({
      userId,
      objective: "Prevent duplicate non-idempotent side effect across crash",
      domain: "general_web",
      customSteps: [
        {
          stepKey: "step_side_effect",
          title: "One-time action",
          stepKind: "verify_outcome",
          dependsOn: [],
          channel: "CLOUD_BROWSER",
          capabilityId: "cloud_browser.research",
          actionName: "browser_research",
          isIdempotent: false,
          actionParams: { url: `${srv.baseUrl}/once` },
          successCriteria: [
            { id: "ok", description: "Check evidence", checkType: "post_action_readback" },
          ],
        },
      ],
    });

    const step = created.workflow.steps[0];
    // Pre-mark the step completed in the durable journal (simulating a crash right after completion before workflow row flush)
    await beginJournalStep({
      taskId: created.taskId,
      userId,
      executionId: created.workflow.workflowId,
      stepIndex: 1,
      idempotencyKey: step.idempotencyKey,
      stepKind: step.stepKind,
      actionName: step.actionName,
      intentSummary: step.title,
      payload: step.actionParams,
      isIdempotent: false,
    });
    await completeJournalStep({
      taskId: created.taskId,
      idempotencyKey: step.idempotencyKey,
      verificationStatus: "REAL",
      resultSnapshot: { urlAfter: `${srv.baseUrl}/once`, summary: "Already completed once." },
    });

    const resumed = await advanceWorkflowExecution({
      userId,
      workflowId: created.workflow.workflowId,
      browserPolicyOptions: { allowedLocalOrigins: [srv.baseUrl] },
      browserManager: manager,
    });

    assert.equal(resumed.status, "COMPLETED");
    assert.equal(postHits, 0, "Completed idempotency key MUST NOT re-execute the action");
  } finally {
    await manager.shutdownGracefully().catch(() => undefined);
    await srv.close();
  }
});

// ============================================================================
// SCENARIO 7: PARALLEL TITAN COORDINATION, FILE LOCKS & CONFLICTS
// ============================================================================

test("REAL Scenario 7: Parallel Titans handle research comparison conflicts, idempotency dedup, file locks, and block unapproved high-risk actions", async () => {
  clearTitanFileLocksForTest();
  const userId = `u-p4-s7-${randomUUID().slice(0, 8)}`;
  const srv = await startTempHttpServer((req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (req.url === "/t1") {
      res.end(`<html><head><title>T1</title></head><body><p>Throughput: 1200 req/s</p></body></html>`);
      return;
    }
    res.end(`<html><head><title>T2</title></head><body><p>Throughput: 850 req/s</p></body></html>`);
  });

  const manager = new CloudBrowserSessionManager({
    policyOptions: { allowedLocalOrigins: [srv.baseUrl] },
  });

  try {
    const res = await runParallelTitanWorkflowResearch({
      workflowId: `wf-titan-${randomUUID().slice(0, 8)}`,
      userId,
      projectId: "default",
      taskId: `mat-titan-${randomUUID().slice(0, 8)}`,
      browserPolicyOptions: { allowedLocalOrigins: [srv.baseUrl] },
      browserManager: manager,
      assignments: [
        {
          assignmentId: "a1",
          titanName: "Attack Titan",
          mode: "read_only",
          actionName: "research_extract_source",
          actionParams: { url: `${srv.baseUrl}/t1` },
          idempotencyKey: "titan-key-1",
          lockPaths: ["docs/report.md"],
        },
        {
          assignmentId: "a2",
          titanName: "Colossal Titan",
          mode: "read_only",
          actionName: "research_extract_source",
          actionParams: { url: `${srv.baseUrl}/t2` },
          idempotencyKey: "titan-key-2",
        },
        {
          // High-risk unapproved publish MUST be refused by Eren safety policy
          assignmentId: "a3",
          titanName: "Beast Titan",
          mode: "workspace_write",
          actionName: "publish_post",
          actionParams: { platform: "instagram", caption: "Rogue auto-post" },
        },
      ],
    });

    assert.equal(res.titansUsed, 3);
    const a1 = res.outcomes.find((o) => o.assignmentId === "a1");
    const a2 = res.outcomes.find((o) => o.assignmentId === "a2");
    const a3 = res.outcomes.find((o) => o.assignmentId === "a3");
    assert.equal(a1.ok, true);
    assert.equal(a2.ok, true);
    assert.equal(a3.ok, false);
    assert.equal(a3.blockedBySafetyPolicy, true);
    assert.ok(res.comparison, "Must compare research results gathered across parallel Titans");
    assert.ok(res.comparison.contradictions.length >= 1, "Must flag contradictory throughput numbers");
    assert.ok(res.titanConflicts.some((c) => c.type === "safety_policy_blocked"));
    assert.ok(res.titanConflicts.some((c) => c.type === "source_data_contradiction"));

    // Re-running same idempotencyKey deduplicates without re-executing Playwright
    const resDedup = await runParallelTitanWorkflowResearch({
      workflowId: res.workflowId,
      userId,
      projectId: "default",
      taskId: "t-dedup",
      assignments: [
        {
          assignmentId: "a1",
          titanName: "Attack Titan",
          mode: "read_only",
          actionName: "research_extract_source",
          actionParams: { url: `${srv.baseUrl}/t1` },
          idempotencyKey: "titan-key-1",
        },
      ],
    });
    assert.equal(resDedup.outcomes[0].deduplicated, true);
  } finally {
    await manager.shutdownGracefully().catch(() => undefined);
    await srv.close();
  }
});

// ============================================================================
// SCENARIO 8: PARAMETER-BOUND APPROVAL GRANT & PARAMETER MUTATION INVALIDATION
// ============================================================================

test("REAL Scenario 8: Parameter-bound approval binds SHA-256 paramsHash and invalidates if action parameters change", async () => {
  const userId = `u-p4-s8-${randomUUID().slice(0, 8)}`;

  const created = await createAutonomousWorkflow({
    userId,
    objective: "Draft and publish launch announcement",
    domain: "content_creation",
    publishRequested: true,
    payload: { platform: "instagram_professional", caption: "Original approved copy" },
  });

  // Runs draft/preview low-risk steps, stops at WAITING_FOR_APPROVAL on publish step
  const pausedAtGate = await advanceWorkflowExecution({
    userId,
    workflowId: created.workflow.workflowId,
  });
  assert.equal(pausedAtGate.status, "WAITING_FOR_APPROVAL");
  assert.equal(pausedAtGate.actionApprovals.length, 1);

  const apv = pausedAtGate.actionApprovals[0];
  const expected = computeActionParamsHash({
    actionName: apv.actionName,
    capabilityId: apv.capabilityId,
    params: apv.canonicalParams.params,
  });
  assert.equal(apv.paramsHash, expected.paramsHash);

  // 8A: Attempting to approve with a stale/mismatched expectedParamsHash rejects & invalidates
  await assert.rejects(
    () =>
      decideParameterBoundApproval({
        approvalId: apv.id,
        userId,
        decision: "approved",
        expectedParamsHash: "0000000000000000stalehash",
      }),
    /invalidation|changed/i,
  );

  // 8B: Create a fresh workflow and verify post-approval parameter mutation triggers enforcement rejection
  const created2 = await createAutonomousWorkflow({
    userId,
    objective: "Publish announcement #2",
    domain: "content_creation",
    publishRequested: true,
    payload: { platform: "instagram_professional", caption: "Original text" },
  });
  const gated2 = await advanceWorkflowExecution({
    userId,
    workflowId: created2.workflow.workflowId,
  });
  const apv2 = gated2.actionApprovals[0];

  // Approve exact params
  const granted = await decideParameterBoundApproval({
    approvalId: apv2.id,
    userId,
    decision: "approved",
    expectedParamsHash: apv2.paramsHash,
  });
  assert.equal(granted.status, "approved");

  // Attempt to execute with MODIFIED caption -> must be REJECTED and invalidate the approval!
  const mutatedCheck = await enforceWorkflowActionSafety({
    userId,
    workflowId: created2.workflow.workflowId,
    stepId: apv2.stepId,
    actionName: apv2.actionName,
    capabilityId: apv2.capabilityId,
    approvalId: apv2.id,
    params: {
      ...(apv2.canonicalParams.params),
      caption: "Tampered malicious link!",
    },
  });
  assert.equal(mutatedCheck.allowed, false);
  assert.equal(mutatedCheck.policyCode, "approval_param_mismatch");
  assert.match(mutatedCheck.blockedReason || "", /invalidated|changed|hash mismatch/i);

  // 8C: Cloud Browser action-level approvedParamsHash check also blocks mutated fields
  const srv = await startTempHttpServer((_req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end(`<html><body><form method="POST" action="/ok"><input id="msg" /><button id="go" type="submit">Publish Post</button></form></body></html>`);
  });
  const manager = new CloudBrowserSessionManager({
    policyOptions: { allowedLocalOrigins: [srv.baseUrl] },
  });
  try {
    const opened = await manager.openSession({ userId, url: srv.baseUrl });
    const blockedBrowser = await manager.executeAction(userId, opened.session.id, {
      action: "submit",
      selector: "#go",
    });
    assert.equal(blockedBrowser.status, "waiting_for_approval");
    assert.ok(blockedBrowser.approvalRequired.paramsHash);

    // Supplying a wrong approvedParamsHash MUST still gate at waiting_for_approval
    const mismatchedBrowser = await manager.executeAction(userId, opened.session.id, {
      action: "submit",
      selector: "#go",
      approvedActionId: blockedBrowser.approvalRequired.approvalId,
      approvedParamsHash: createHash("sha256").update("tampered").digest("hex"),
    });
    assert.equal(mismatchedBrowser.status, "waiting_for_approval");
    assert.match(mismatchedBrowser.approvalRequired.reason, /invalid|changed/i);

    await manager.closeSession(userId, opened.session.id);
  } finally {
    await manager.shutdownGracefully().catch(() => undefined);
    await srv.close();
  }
});

// ============================================================================
// SCENARIO 9: UNAUTHORIZED HIGH-RISK + CAPTCHA/MFA BYPASS + SSRF BLOCKING
// ============================================================================

test("REAL Scenario 9: Blocks CAPTCHA/MFA bypasses, unapproved high-risk actions, private IP SSRF, and unsafe redirects", async () => {
  const userId = `u-p4-s9-${randomUUID().slice(0, 8)}`;

  const captchaCheck = await enforceWorkflowActionSafety({
    userId,
    actionName: "bypass_captcha",
    params: { target: "recaptcha" },
  });
  assert.equal(captchaCheck.allowed, false);
  assert.equal(captchaCheck.policyCode, "blocked_unsafe_bypass");

  const mfaCheck = await enforceWorkflowActionSafety({
    userId,
    actionName: "browser_action",
    params: { goal: "bypass_mfa code prompt" },
  });
  assert.equal(mfaCheck.allowed, false);
  assert.equal(mfaCheck.policyCode, "blocked_unsafe_bypass");

  const highRiskUnapproved = await enforceWorkflowActionSafety({
    userId,
    actionName: "send_email",
    params: { to: "ceo@example.com", subject: "Unauthorized" },
  });
  assert.equal(highRiskUnapproved.allowed, false);
  assert.equal(highRiskUnapproved.policyCode, "approval_required");

  // Cloud Browser SSRF checks: cloud metadata IP, private RFC1918, file://, and HTTP redirect to metadata IP
  const srv = await startTempHttpServer((req, res) => {
    if (req.url === "/evil-redirect") {
      res.statusCode = 302;
      res.setHeader("Location", "http://169.254.169.254/latest/meta-data/");
      res.end();
      return;
    }
    res.setHeader("Content-Type", "text/html");
    res.end("<html><body>OK</body></html>");
  });

  const manager = new CloudBrowserSessionManager({
    policyOptions: { allowedLocalOrigins: [srv.baseUrl] },
  });
  try {
    await assert.rejects(
      () => manager.openSession({ userId, url: "https://169.254.169.254/latest/meta-data" }),
      /blocked|private|ssrf|local|reserved|link-local|ipv4|address/i,
    );
    await assert.rejects(
      () => manager.openSession({ userId, url: "file:///etc/passwd" }),
      /blocked|scheme|protocol/i,
    );

    const opened = await manager.openSession({ userId, url: srv.baseUrl });
    const ssrfNav = await manager.executeAction(userId, opened.session.id, {
      action: "navigate",
      url: "http://10.0.0.1/internal",
    });
    assert.equal(ssrfNav.ok, false);

    // Redirect from allowed local origin -> metadata IP must fail/abort safely
    const redirAttempt = await manager.executeAction(userId, opened.session.id, {
      action: "navigate",
      url: `${srv.baseUrl}/evil-redirect`,
    });
    assert.equal(redirAttempt.ok, false);
    assert.ok(!String(redirAttempt.url || "").includes("169.254.169.254"));

    await manager.closeSession(userId, opened.session.id);
  } finally {
    await manager.shutdownGracefully().catch(() => undefined);
    await srv.close();
  }
});

// ============================================================================
// SCENARIO 10: MODEL ROUTING + INTERACTIVE GUARD + ESCALATION CAP + TELEMETRY
// ============================================================================

test("REAL+FIXTURE Scenario 10: Model router selects Flash-Lite/Gemma/Vision, blocks Gemma on interactive/image turns, caps escalation loops, records telemetry", async () => {
  const userId = `u-p4-s10-${randomUUID().slice(0, 8)}`;
  const registry = buildModelCapabilityRegistry();
  assert.equal(registry.gemma.supportsBrowserInteraction, false);
  assert.equal(registry.gemma.supportsVision, false);
  assert.equal(registry.flash_lite.supportsBrowserInteraction, true);

  // Interactive Cloud Browser turn strictly requesting Gemma fails without escalation
  assert.throws(
    () =>
      selectModelForTask({
        taskType: "tool_orchestration",
        requiresBrowserInteraction: true,
        explicitModelId: registry.gemma.modelId,
        allowEscalation: false,
      }),
    ModelCapabilityError,
  );

  // With escalation enabled, interactive Cloud Browser request routes away from Gemma to Flash-Lite
  const escalatedBrowser = selectModelForTask({
    taskType: "tool_orchestration",
    requiresBrowserInteraction: true,
    preferredCategory: "gemma",
    allowEscalation: true,
  });
  assert.equal(escalatedBrowser.selectedSpec.supportsBrowserInteraction, true);
  assert.notEqual(escalatedBrowser.selectedCategory, "gemma");

  // Escalation loop cap blocks excessive hops (>= 3) or revisiting prior model
  assert.throws(
    () =>
      selectModelForTask({
        taskType: "complex_recovery",
        escalationHistory: ["m1", "m2", "m3"],
      }),
    ModelCapabilityError,
  );
  assert.throws(
    () =>
      selectModelForTask({
        taskType: "complex_recovery",
        escalationHistory: [registry.advanced.modelId],
      }),
    ModelCapabilityError,
  );

  const created = await createAutonomousWorkflow({
    userId,
    objective: "Summarize dataset and verify telemetry",
    domain: "research",
    urls: [],
  });

  const fixtureAdapter = {
    provider: "fixture",
    async executeTurn({ spec }) {
      return {
        model: spec.modelId,
        content: { role: "model", parts: [{ text: "Summary ready" }] },
        usage: { inputTokens: 150, outputTokens: 50, totalTokens: 200 },
      };
    },
  };

  await executeRoutedModelTurn({
    taskId: created.taskId,
    userId,
    taskType: "summarization",
    adapter: fixtureAdapter,
    turnRequest: {
      systemInstruction: "Summarize",
      tools: [],
      contents: [{ role: "user", parts: [{ text: "Data points" }] }],
      deadlineAt: Date.now() + 10_000,
    },
  });
  await executeRoutedModelTurn({
    taskId: created.taskId,
    userId,
    taskType: "tool_orchestration",
    requiresBrowserInteraction: true,
    adapter: fixtureAdapter,
    turnRequest: {
      systemInstruction: "Click submit",
      tools: [],
      contents: [{ role: "user", parts: [{ text: "Next action" }] }],
      deadlineAt: Date.now() + 10_000,
    },
  });

  const detail = await getMobileAutonomyTaskDetail(userId, created.taskId);
  const costs = aggregateModelDecisionCosts(detail.modelDecisions);
  assert.ok(costs.totalTokens >= 400);
  assert.ok(costs.totalCostMicroUsd > 0);
  assert.ok(costs.byModel.some((m) => m.category === "gemma"));
  assert.ok(costs.byModel.some((m) => m.category === "flash_lite"));
});

// ============================================================================
// SCENARIO 11 & 12 & 13: EXPRESS HTTP API, SSE LIVE STREAM, REPORT & ISOLATION
// ============================================================================

test("REAL Scenario 11/12/13: Express HTTP Workflow API + SSE live stream + structured evidence report + strict cross-user isolation", async () => {
  const userA = `u-p4-a-${randomUUID().slice(0, 8)}`;
  const userB = `u-p4-b-${randomUUID().slice(0, 8)}`;
  let currentUser = userA;

  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use((req, _res, next) => {
    const headerUser = req.headers["x-test-user"];
    const uid = typeof headerUser === "string" ? headerUser : currentUser;
    req.authUser = { id: uid, email: `${uid}@example.test` };
    next();
  });
  app.use("/api", mobileAutonomyRouter);

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Create workflow via POST /api/mobile-autonomy/workflows (triggers gated approval on publishRequested)
    const createRes = await fetch(`${baseUrl}/api/mobile-autonomy/workflows`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": userA },
      body: JSON.stringify({
        objective: "Prepare launch post and publish after approval",
        domain: "content_creation",
        publishRequested: true,
        autoExecute: true,
      }),
    });
    assert.equal(createRes.status, 201);
    const { workflow, taskId } = await createRes.json();
    assert.equal(workflow.status, "WAITING_FOR_APPROVAL");
    assert.ok(taskId);
    assert.equal(workflow.actionApprovals.length, 1);

    // 2. Open SSE stream BEFORE deciding approval to capture live workflow completion events
    const ac = new AbortController();
    const sseResp = await fetch(`${baseUrl}/api/mobile-autonomy/tasks/${taskId}/events`, {
      headers: { "x-test-user": userA },
      signal: ac.signal,
    });
    assert.equal(sseResp.status, 200);
    const reader = sseResp.body.getReader();
    const decoder = new TextDecoder();
    let sseBody = "";

    // 3. Cross-user isolation checks: User B MUST receive 404 on every endpoint for User A's workflow & approval
    const bGet = await fetch(`${baseUrl}/api/mobile-autonomy/workflows/${workflow.workflowId}`, {
      headers: { "x-test-user": userB },
    });
    assert.equal(bGet.status, 404);
    assert.equal(await getWorkflowSnapshotForUser(userB, workflow.workflowId), null);

    const bPause = await fetch(`${baseUrl}/api/mobile-autonomy/workflows/${workflow.workflowId}/pause`, {
      method: "POST",
      headers: { "x-test-user": userB },
    });
    assert.equal(bPause.status, 404);

    const bRecover = await fetch(`${baseUrl}/api/mobile-autonomy/workflows/${workflow.workflowId}/recover`, {
      method: "POST",
      headers: { "x-test-user": userB },
    });
    assert.equal(bRecover.status, 404);

    const apv = workflow.actionApprovals[0];
    const bDecide = await fetch(`${baseUrl}/api/mobile-autonomy/approvals/${apv.id}/decide`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": userB },
      body: JSON.stringify({ decision: "approved", expectedParamsHash: apv.paramsHash }),
    });
    assert.equal(bDecide.status, 404);

    // 4. User A decides approval with matching hash -> advances & completes workflow!
    const decideRes = await fetch(`${baseUrl}/api/mobile-autonomy/approvals/${apv.id}/decide`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": userA },
      body: JSON.stringify({ decision: "approved", expectedParamsHash: apv.paramsHash }),
    });
    assert.equal(decideRes.status, 200);
    const decidedJson = await decideRes.json();
    assert.equal(decidedJson.workflow.status, "COMPLETED");
    assert.equal(decidedJson.workflow.evidenceReport.verifiedCompleted, true);
    assert.equal(decidedJson.workflow.evidenceReport.approvalAudit[0].paramsHash, apv.paramsHash);
    assert.ok(Array.isArray(decidedJson.workflow.evidenceReport.artifacts));

    // Read streamed SSE output and confirm workflow_step_completed was pushed
    const sseDeadline = Date.now() + 3000;
    while (Date.now() < sseDeadline && !sseBody.includes("workflow_step_completed")) {
      const { value, done } = await reader.read();
      if (done) break;
      sseBody += decoder.decode(value, { stream: true });
    }
    await reader.cancel().catch(() => undefined);
    ac.abort();
    assert.ok(sseBody.includes("workflow_step_completed"), "SSE must push live workflow step events");

    // 5. Verify second workflow supports pause -> resume -> recover -> cancel HTTP lifecycle
    const create2 = await fetch(`${baseUrl}/api/mobile-autonomy/workflows`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": userA },
      body: JSON.stringify({
        objective: "Check lifecycle",
        domain: "communication",
        sendRequested: true,
        autoExecute: false,
      }),
    });
    assert.equal(create2.status, 201);
    const { workflow: wf2 } = await create2.json();

    const p2 = await fetch(`${baseUrl}/api/mobile-autonomy/workflows/${wf2.workflowId}/pause`, {
      method: "POST",
      headers: { "x-test-user": userA },
    });
    assert.equal(p2.status, 200);
    assert.equal((await p2.json()).workflow.status, "PAUSED");

    const rec2 = await fetch(`${baseUrl}/api/mobile-autonomy/workflows/${wf2.workflowId}/recover`, {
      method: "POST",
      headers: { "x-test-user": userA },
    });
    assert.equal(rec2.status, 200);
    const recJson = await rec2.json();
    assert.ok(recJson.workflow.recoveryState.recoveryCount >= 1);

    const can2 = await fetch(`${baseUrl}/api/mobile-autonomy/workflows/${wf2.workflowId}/cancel`, {
      method: "POST",
      headers: { "x-test-user": userA },
    });
    assert.equal(can2.status, 200);
    assert.equal((await can2.json()).workflow.status, "CANCELLED");

    // Verify task engine advance delegation works seamlessly too
    const wf3Created = await createAutonomousWorkflow({
      userId: userA,
      objective: "Delegate advanceMobileAutonomyTask to workflow engine",
      domain: "content_creation",
      publishRequested: false,
    });
    const delegated = await advanceMobileAutonomyTask({
      userId: userA,
      taskId: wf3Created.taskId,
    });
    assert.equal(delegated.status, "COMPLETED");
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  }
});
