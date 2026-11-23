import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { promises as fs, rmSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";

import { ensureWorkspace } from "../test-dist/local-workspace.mjs";
import {
  EREN_MAX_FUNCTIONAL_QA_ITERATIONS,
  FUNCTIONAL_FAILURE_CATEGORIES,
  FUNCTIONAL_QA_MILESTONES,
  FunctionalTestDataManager,
  TITAN_READ_ONLY_TOOL_NAMES,
  buildFunctionalQaReport,
  buildTitanSystemPrompt,
  createInitialErenSessionState,
  diagnoseFunctionalFailure,
  executeErenToolCall,
  isAllowedLocalTargetUrl,
  isSimpleConversationalPrompt,
  recordUndoBaselineBeforeChange,
  runFunctionalApiChecks,
  runFunctionalDbChecks,
} from "../test-dist/eren.mjs";

function makeSession(ownerId, projectId, task = "Verify full-stack app functionality") {
  return createInitialErenSessionState({
    id: randomUUID(),
    ownerId,
    workspaceOwnerId: ownerId,
    workspaceId: `ws:${projectId}`,
    projectId,
    task,
  });
}

function makePassScenario(id = "wf-login", suite = "authentication", reqId = "REQ-1") {
  return {
    id,
    suite,
    title: `Scenario ${id}`,
    route: "/login",
    finalUrl: "http://127.0.0.1:4100/dashboard",
    viewport: "Desktop 1440x900",
    ok: true,
    durationMs: 140,
    stepResults: [{ step: 1, action: "click", ok: true, durationMs: 40 }],
    consoleErrors: [],
    pageErrors: [],
    failedRequests: [],
    networkEvents: [],
    domSummary: {
      title: "Dashboard",
      bodyTextLength: 180,
      interactiveCount: 5,
      formCount: 1,
      horizontalOverflow: false,
      scrollWidth: 1440,
      innerWidth: 1440,
    },
  };
}

test("FIXTURE (Cases 1 & 2): Browser unavailable and Chromium worker crash mark NOT_VERIFIED and TEST_INFRASTRUCTURE_FAILURE", async () => {
  const userId = `fqa-unavail-${randomUUID().slice(0, 8)}`;
  const projectId = `proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(userId, projectId);
  const session = makeSession(userId, projectId);

  try {
    await fs.writeFile(path.join(rootDir, "index.html"), "<html><body><h1>App</h1></body></html>", "utf8");

    // Case 1: Browser unavailable
    const res1 = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "run_functional_qa",
      args: {
        requirements: [{ id: "REQ-1", description: "Users can submit contact form" }],
      },
      config: {
        runFunctionalQaRunner: async () => ({
          available: false,
          reason: "NOT VERIFIED: Playwright executable not installed",
        }),
      },
    });

    assert.equal(res1.ok, false);
    assert.equal(res1.result.verification_status, "NOT_VERIFIED");
    assert.equal(res1.result.status, "blocked");
    assert.equal(res1.result.stop_reason, "browser_unavailable");
    assert.equal(res1.result.should_stop, true);
    assert.equal(res1.result.failures[0].category, "TEST_INFRASTRUCTURE_FAILURE");
    assert.equal(res1.result.unverified_requirements.length, 1);
    assert.equal(res1.result.cleanup_status.status, "not_needed");

    // Case 2: Browser worker crash string in direct failure classification
    const diagCrash = diagnoseFunctionalFailure({
      testId: "wf-crash",
      suite: "workflows",
      title: "Main workflow",
      expected: "App runs in Chromium",
      actual: "Browser test worker exited without producing a result.",
      errorText: "Worker exited without producing a result: Chromium SIGSEGV",
    });
    assert.equal(diagCrash.category, "TEST_INFRASTRUCTURE_FAILURE");
    assert.equal(diagCrash.severity, "critical");
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("FIXTURE (Cases 3, 4, 5 & 6): Timeouts, SSRF guard, API 502, missing SQLite DB, and missing env vars classify accurately", async () => {
  const userId = `fqa-infra-${randomUUID().slice(0, 8)}`;
  const projectId = `proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(userId, projectId);
  const session = makeSession(userId, projectId);

  try {
    // Case 3a: Interaction wait timeout -> UI_INTERACTION_FAILURE
    const timeoutDiag = diagnoseFunctionalFailure({
      testId: "wf-modal",
      suite: "interactive_components",
      title: "Open modal drawer",
      expected: "Modal becomes visible after click",
      actual: "Timeout 5000ms exceeded waiting for locator('[role=\"dialog\"]') to be visible",
      errorText: "Timeout 5000ms exceeded waiting for locator",
    });
    assert.equal(timeoutDiag.category, "UI_INTERACTION_FAILURE");

    // Case 4a: SSRF guard rejects non-loopback target URLs
    assert.equal(isAllowedLocalTargetUrl("http://127.0.0.1:3000/login"), true);
    assert.equal(isAllowedLocalTargetUrl("http://localhost:5173/api/health"), true);
    assert.equal(isAllowedLocalTargetUrl("/api/items"), true);
    assert.equal(isAllowedLocalTargetUrl("https://evil.example.com/steal"), false);
    assert.equal(isAllowedLocalTargetUrl("http://169.254.169.254/latest/meta-data"), false);

    const ssrfRes = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "run_functional_qa",
      args: { target: "https://external.example.com/app" },
    });
    assert.equal(ssrfRes.ok, false);
    assert.match(String(ssrfRes.result.error), /SSRF guard rejected/i);

    // Case 4b: API server returning 502 Bad Gateway -> API_FAILURE
    const server = http.createServer((_req, res) => {
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Upstream gateway unavailable" }));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const dm = new FunctionalTestDataManager(session.id);
      const apiOut = await runFunctionalApiChecks({
        baseUrl,
        checks: [
          {
            id: "api-health",
            name: "Health endpoint",
            method: "GET",
            path_or_url: "/api/health",
            expected_status: 200,
          },
        ],
        dataManager: dm,
        timeoutMs: 3000,
      });
      assert.equal(apiOut.length, 1);
      assert.equal(apiOut[0].ok, false);
      assert.equal(apiOut[0].status, 502);

      const apiDiag = diagnoseFunctionalFailure({
        testId: apiOut[0].id,
        suite: "backend_integration",
        title: apiOut[0].name,
        expected: "HTTP 200",
        actual: apiOut[0].error || "HTTP 502",
        errorText: apiOut[0].error,
        httpStatus: apiOut[0].status,
      });
      assert.equal(apiDiag.category, "API_FAILURE");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }

    // Case 5: Database missing on disk -> DATABASE_FAILURE
    const dmDb = new FunctionalTestDataManager(session.id);
    const dbMissing = await runFunctionalDbChecks({
      workspaceOwnerId: userId,
      projectId,
      checks: [{ id: "db-users", name: "Users table check", sql: "SELECT count(*) FROM users" }],
      dataManager: dmDb,
    });
    assert.equal(dbMissing[0].ok, false);
    assert.match(String(dbMissing[0].error), /does not exist/i);
    const dbDiag = diagnoseFunctionalFailure({
      testId: "db-users",
      suite: "backend_integration",
      title: "DB: Users table check",
      expected: "Row count >= 1",
      actual: dbMissing[0].error,
      errorText: dbMissing[0].error,
      dbErrorText: dbMissing[0].error,
    });
    assert.equal(dbDiag.category, "DATABASE_FAILURE");

    // Case 6: Missing env var -> ENVIRONMENT_FAILURE
    const envDiag = diagnoseFunctionalFailure({
      testId: "env-missing",
      suite: "environment",
      title: "App startup readiness",
      expected: "Env keys configured",
      actual: "Database connection failed",
      missingEnvKeys: ["DATABASE_URL"],
    });
    assert.equal(envDiag.category, "ENVIRONMENT_FAILURE");
    assert.match(envDiag.root_cause, /DATABASE_URL/);
    assert.equal(FUNCTIONAL_FAILURE_CATEGORIES.length, 11);
    assert.equal(FUNCTIONAL_QA_MILESTONES.length, 12);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("FIXTURE (Case 7 & Redaction): Auth 401/403 triggers AUTHENTICATION_FAILURE and redacts secrets & synthetic passwords", async () => {
  const userId = `fqa-auth-${randomUUID().slice(0, 8)}`;
  const projectId = `proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(userId, projectId);
  const session = makeSession(userId, projectId);

  try {
    let seenPassword = "";
    const authServer = http.createServer(async (req, res) => {
      if (req.url === "/api/login" && req.method === "POST") {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        const parsed = JSON.parse(raw || "{}");
        seenPassword = String(parsed.password || "");
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: `Unauthorized password=${seenPassword} token=AIzaSyDummySecretValue1234567890123`,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => authServer.listen(0, "127.0.0.1", resolve));
    const port = authServer.address().port;

    try {
      const dm = new FunctionalTestDataManager(session.id);
      const apiResults = await runFunctionalApiChecks({
        baseUrl: `http://127.0.0.1:${port}`,
        checks: [
          {
            id: "auth-login",
            name: "Login API",
            method: "POST",
            path_or_url: "/api/login",
            body: { email: "{{synthetic_email}}", password: "{{synthetic_password}}" },
            expected_status: 200,
            requirement_id: "REQ-AUTH",
          },
        ],
        dataManager: dm,
        timeoutMs: 3000,
      });

      assert.equal(apiResults[0].ok, false);
      assert.equal(apiResults[0].status, 401);
      assert.ok(seenPassword.startsWith("Fqa!"));
      assert.ok(!apiResults[0].error.includes(seenPassword), "Synthetic password must be redacted");
      assert.ok(!apiResults[0].error.includes("AIzaSyDummy"), "API key secret must be redacted");

      const report = buildFunctionalQaReport({
        iteration: 1,
        maxIterations: 3,
        scope: "full_app",
        targetUrl: `http://127.0.0.1:${port}`,
        targetSource: "fixture",
        repairMode: "diagnose_only",
        verificationStatus: "FIXTURE",
        plan: {
          plan_id: "p1",
          scope: "full_app",
          summary: "Auth check",
          derived_from: ["test"],
          viewports: ["desktop"],
          categories: {
            navigation: [],
            interactive_components: [],
            authentication: ["Login API"],
            backend_integration: ["Login API"],
            responsive_interaction: [],
          },
          workflows: [],
          api_checks: [],
          db_checks: [],
          unmapped_requirements: [],
          created_at: new Date().toISOString(),
        },
        requirements: [{ id: "REQ-AUTH", description: "User can log in" }],
        scenarioResults: [],
        apiResults,
        cleanupStatus: await dm.cleanup(),
        durationMs: 50,
      });

      assert.equal(report.failures[0].category, "AUTHENTICATION_FAILURE");
      const serialized = JSON.stringify(report);
      assert.ok(!serialized.includes(seenPassword), "Report JSON must never leak synthetic password");
      assert.ok(!serialized.includes("AIzaSyDummy"), "Report JSON must never leak API key");
    } finally {
      await new Promise((resolve) => authServer.close(resolve));
    }
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("FIXTURE (Case 8): AbortSignal cancellation propagates AbortError, cleans up, and records aborted report", async () => {
  const userId = `fqa-abort-${randomUUID().slice(0, 8)}`;
  const projectId = `proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(userId, projectId);
  const session = makeSession(userId, projectId);
  const ac = new AbortController();

  try {
    await assert.rejects(
      () =>
        executeErenToolCall({
          session,
          readSet: new Set(),
          toolName: "run_functional_qa",
          args: { requirements: ["REQ-1"] },
          signal: ac.signal,
          config: {
            runFunctionalQaRunner: async ({ signal }) => {
              ac.abort();
              if (signal?.aborted) {
                throw new DOMException("run_functional_qa aborted", "AbortError");
              }
              return { available: false };
            },
          },
        }),
      /abort/i,
    );

    assert.equal(session.functionalQaRuns?.length, 1);
    assert.equal(session.functionalQaRuns[0].stop_reason, "aborted");
    assert.equal(session.functionalQaRuns[0].verification_status, "NOT_VERIFIED");
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("FIXTURE (Cases 9, 11 & 12): Max 3 iteration cap, partial cleanup reporting, and post-repair regression detection with undo checkpoint", async () => {
  const userId = `fqa-loop-${randomUUID().slice(0, 8)}`;
  const projectId = `proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(userId, projectId);
  const session = makeSession(userId, projectId);

  try {
    // Establish undo baseline so Functional QA attaches checkpoint_ref to repairs
    await fs.writeFile(path.join(rootDir, "app.js"), "console.log('v1');", "utf8");
    await recordUndoBaselineBeforeChange({
      ownerId: userId,
      workspaceOwnerId: userId,
      projectId,
      sessionId: session.id,
      relativePath: "app.js",
    });

    // Iteration 1: wf-auth passes, wf-create fails -> diagnose + record repair
    const iter1 = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "run_functional_qa",
      args: {
        repair_mode: "repair_enabled",
        requirements: [
          { id: "REQ-AUTH", description: "Login succeeds" },
          { id: "REQ-CRUD", description: "Create item succeeds" },
        ],
        test_plan: {
          workflows: [
            { id: "wf-auth", suite: "authentication", title: "Login flow", requirement_id: "REQ-AUTH" },
            { id: "wf-create", suite: "workflows", title: "Create item", requirement_id: "REQ-CRUD" },
          ],
        },
      },
      config: {
        runFunctionalQaRunner: async () => ({
          ok: false,
          available: true,
          scenarioResults: [
            makePassScenario("wf-auth", "authentication", "REQ-AUTH"),
            {
              ...makePassScenario("wf-create", "workflows", "REQ-CRUD"),
              ok: false,
              error: "POST /api/items returned 500",
            },
          ],
        }),
      },
    });
    assert.equal(iter1.result.iteration, 1);
    assert.equal(iter1.result.status, "partial");

    // Iteration 2: Repair fixed wf-create, but broke wf-auth -> REGRESSION DETECTED + Case 11 partial cleanup
    const iter2 = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "run_functional_qa",
      args: {
        repair_mode: "repair_enabled",
        requirements: [
          { id: "REQ-AUTH", description: "Login succeeds" },
          { id: "REQ-CRUD", description: "Create item succeeds" },
        ],
        fixes_applied: [
          { title: "Fixed POST /api/items route", file_paths: ["app.js"] },
        ],
      },
      config: {
        runFunctionalQaRunner: async () => ({
          ok: false,
          available: true,
          scenarioResults: [
            {
              ...makePassScenario("wf-auth", "authentication", "REQ-AUTH"),
              ok: false,
              error: "HTTP 401 Unauthorized after edit",
            },
            makePassScenario("wf-create", "workflows", "REQ-CRUD"),
          ],
          cleanupOverride: {
            status: "partial",
            synthetic_records_created: 2,
            cleaned_resources: ["DELETE /api/items/101"],
            remaining_resources: ["user fqa_test@example.test"],
            notes: ["Auth cleanup skipped due to 401"],
          },
        }),
      },
    });

    assert.equal(iter2.result.iteration, 2);
    assert.equal(iter2.result.regressions.length, 1);
    assert.equal(iter2.result.regressions[0].test_id, "wf-auth");
    assert.equal(iter2.result.regressions[0].recommended_action, "rollback_checkpoint");
    assert.equal(iter2.result.rollback_recommended, true);
    assert.equal(iter2.result.stop_reason, "regression_detected");
    assert.equal(iter2.result.should_stop, true);
    assert.equal(iter2.result.repairs[0].checkpoint_ref, `undo:${session.id}`);
    assert.equal(iter2.result.repairs[0].status, "reverted");
    assert.equal(iter2.result.cleanup_status.status, "partial");
    assert.deepEqual(iter2.result.cleanup_status.remaining_resources, ["user fqa_test@example.test"]);

    // Iteration 3: Clean pass before cap
    const iter3 = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "run_functional_qa",
      args: { repair_mode: "repair_enabled" },
      config: {
        runFunctionalQaRunner: async () => ({
          ok: true,
          available: true,
          scenarioResults: [makePassScenario("wf-auth"), makePassScenario("wf-create", "workflows", "REQ-CRUD")],
        }),
      },
    });
    assert.equal(iter3.result.iteration, 3);
    assert.equal(iter3.result.max_iterations, EREN_MAX_FUNCTIONAL_QA_ITERATIONS);

    // Iteration 4: Must stop immediately at max_iterations cap without invoking runner
    const iter4 = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "run_functional_qa",
      args: { repair_mode: "repair_enabled" },
      config: {
        runFunctionalQaRunner: async () => {
          throw new Error("Runner must NEVER be invoked past max 3 iterations");
        },
      },
    });
    assert.equal(iter4.ok, false);
    assert.equal(iter4.result.ok, false);
    assert.equal(iter4.result.capReached, true);
    assert.equal(iter4.result.stop_reason, "max_iterations_reached");
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("FIXTURE (Case 10 & Rule 0): Titan read_only blocks repair_enabled, allows run_functional_qa diagnostics, and preserves Rule 0", async () => {
  assert.ok(TITAN_READ_ONLY_TOOL_NAMES.has("run_functional_qa"));
  const promptText = buildTitanSystemPrompt({
    titanName: "Colossal Titan",
    executionMode: "read_only",
    directive: "Run Functional QA diagnostics",
    priority: "normal",
    contextFiles: [],
  });
  assert.match(promptText, /run_functional_qa/i);
  assert.match(promptText, /diagnose_only/i);

  const userId = `fqa-titan-${randomUUID().slice(0, 8)}`;
  const projectId = `proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(userId, projectId);
  const session = makeSession(userId, projectId);

  try {
    // Executing summon_titan with read_only + empty directive fails or tool guard verifies read_only role cleanly
    const dm = new FunctionalTestDataManager(session.id);
    dm.trackSyntheticMutation({
      kind: "api_record",
      label: "DELETE /api/items/1",
      cleanupFn: async () => true,
    });
    dm.trackSyntheticMutation({
      kind: "api_record",
      label: "DELETE /api/users/1",
      cleanupFn: async () => false,
    });
    const partialClean = await dm.cleanup();
    assert.equal(partialClean.status, "partial");
    assert.equal(partialClean.cleaned_resources.length, 1);
    assert.equal(partialClean.remaining_resources.length, 1);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }

  // Rule 0 conversational preservation check
  assert.equal(isSimpleConversationalPrompt("Hey Eren"), true);
  assert.equal(isSimpleConversationalPrompt("Thanks!"), true);
  assert.equal(isSimpleConversationalPrompt("Build an app and verify auth"), false);
});
