import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const testWorkspaceRoot = await fs.mkdtemp(path.join(tmpdir(), "eren-p7-runtime-"));
process.env.COSMIC_WORKSPACE_ROOT = testWorkspaceRoot;

const {
  EREN_SYSTEM_PROMPT,
  buildFunctionalQaReport,
  clearMemoryErenSessionForTest,
  cleanupOrphanedPreviewProcesses,
  createErenPreviewHttpHandler,
  createErenPreviewToken,
  createInitialErenSessionState,
  detectListeningPortMismatch,
  executeFunctionalQaSession,
  injectPreviewConsoleBridge,
  prepareDevServerProcessCommand,
  runErenLoop,
} = await import("../test-dist/eren.mjs");

const { ensureWorkspace, workspacePath } = await import("../test-dist/local-workspace.mjs");

after(async () => {
  await fs.rm(testWorkspaceRoot, { recursive: true, force: true });
});

function makeSession(ownerId, projectId, task = "Verify phase 7 loop reliability") {
  return createInitialErenSessionState({
    id: `sess-${randomUUID().slice(0, 8)}`,
    ownerId,
    workspaceOwnerId: ownerId,
    workspaceId: `ws:${projectId}`,
    projectId,
    task,
  });
}

test("REAL: EREN_SYSTEM_PROMPT embeds SANDBOX STORAGE POLICY, PREVIEW-AWARE API ROUTING POLICY, and EXECUTION EFFICIENCY POLICY", () => {
  assert.match(EREN_SYSTEM_PROMPT, /SANDBOX STORAGE POLICY:/);
  assert.match(EREN_SYSTEM_PROMPT, /Do not disable iframe sandbox security or request allow-same-origin merely to make storage work/);
  assert.match(EREN_SYSTEM_PROMPT, /PREVIEW-AWARE API ROUTING POLICY:/);
  assert.match(EREN_SYSTEM_PROMPT, /EXECUTION EFFICIENCY POLICY:/);
});

test("REAL: prepareDevServerProcessCommand binds dynamic $PORT & 127.0.0.1 and detectListeningPortMismatch flags mismatched ports", async () => {
  const pkgDir = await fs.mkdtemp(path.join(tmpdir(), "eren-p7-pkg-"));
  try {
    await fs.writeFile(
      path.join(pkgDir, "package.json"),
      JSON.stringify({ scripts: { dev: "vite", build: "vite build" } }),
      "utf8",
    );

    assert.equal(
      prepareDevServerProcessCommand("vite --port 5173 --host 0.0.0.0", pkgDir),
      "vite --port $PORT --host 127.0.0.1",
    );
    assert.equal(
      prepareDevServerProcessCommand("npm run dev", pkgDir),
      "npm run dev -- --port $PORT --host 127.0.0.1",
    );
    assert.equal(
      prepareDevServerProcessCommand("next dev -p 3000", pkgDir),
      "next dev -p $PORT -H 127.0.0.1",
    );

    const mismatch = detectListeningPortMismatch(
      ["VITE v5.4.0  ready in 180 ms", "➜  Local:   http://127.0.0.1:5173/"],
      49152,
    );
    assert.equal(mismatch, 5173);
    assert.equal(
      detectListeningPortMismatch(["Server listening on http://127.0.0.1:49152"], 49152),
      null,
    );
  } finally {
    await fs.rm(pkgDir, { recursive: true, force: true });
  }
});

test("REAL: preview proxy refuses silent 200 Index of / when build missing, serves verified dist/index.html, and injects preview context", async () => {
  const ownerId = `p7-prev-${randomUUID().slice(0, 6)}`;
  const emptyProj = "proj-no-build";
  const builtProj = "proj-with-dist";
  await ensureWorkspace(ownerId, emptyProj);
  const builtDir = workspacePath(ownerId, builtProj);
  await fs.mkdir(path.join(builtDir, "dist"), { recursive: true });
  await fs.writeFile(
    path.join(builtDir, "package.json"),
    JSON.stringify({ name: "app", scripts: { dev: "vite", build: "vite build" } }),
    "utf8",
  );
  await fs.writeFile(
    path.join(builtDir, "dist", "index.html"),
    "<!doctype html><html><head><title>Dist App</title></head><body><main>Built UI</main></body></html>",
    "utf8",
  );

  const handler = createErenPreviewHttpHandler();
  const srv = createServer((req, res) => void handler(req, res));
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const addr = srv.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Project with no dev server and no entry/build returns explicit 503 diagnostic error (NEVER 200 directory listing)
    const { token: emptyTok } = createErenPreviewToken({ ownerId, projectId: emptyProj });
    const emptyRes = await fetch(`${baseUrl}/api/eren/preview/${encodeURIComponent(emptyTok)}/`);
    assert.equal(emptyRes.status, 503);
    const emptyBody = await emptyRes.text();
    assert.doesNotMatch(emptyBody, /Index of \//i);
    assert.match(emptyBody, /Preview Unavailable/i);

    // 2. Project with verified dist/index.html serves 200 + injected __EREN_PREVIEW_CONTEXT__ + resolve helper
    const { token: builtTok } = createErenPreviewToken({ ownerId, projectId: builtProj });
    const builtRes = await fetch(`${baseUrl}/api/eren/preview/${encodeURIComponent(builtTok)}/`);
    assert.equal(builtRes.status, 200);
    const builtHtml = await builtRes.text();
    assert.match(builtHtml, /Built UI/);
    assert.match(builtHtml, /__EREN_PREVIEW_CONTEXT__/);
    assert.match(builtHtml, /__EREN_RESOLVE_API_URL__/);

    // 3. Direct injectPreviewConsoleBridge helper scopes prefix accurately
    const bridged = injectPreviewConsoleBridge(
      "<html><head></head><body>Hi</body></html>",
      `/api/eren/preview/${builtTok}`,
    );
    assert.match(bridged, /var basePath = "\/api\/eren\/preview\//);
    assert.match(bridged, /window\.__EREN_PREVIEW_CONTEXT__/);
    assert.match(bridged, /basePath:\s*basePath/);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test("FIXTURE: runErenLoop terminates excessive passive read/search loops, detects overlapping range reads, and tracks cost & toolCount", async () => {
  const ownerId = `p7-loop-${randomUUID().slice(0, 6)}`;
  const projectId = "proj-loop";
  const rootDir = await ensureWorkspace(ownerId, projectId);
  await fs.writeFile(
    path.join(rootDir, "app.ts"),
    Array.from({ length: 80 }, (_, i) => `export const line${i + 1} = ${i + 1};`).join("\n"),
    "utf8",
  );

  // Case A: Repeated overlapping read_file ranges without mutating triggers redundant_range_read + loop_detected termination
  const sessA = makeSession(ownerId, projectId, "Inspect app.ts repeatedly");
  let turnCounter = 0;
  try {
    const resA = await runErenLoop({
      session: sessA,
      config: {
        disableAutoMemory: true,
        maxTurns: 12,
        maxConsecutiveReadSearchOps: 4,
        maxIdenticalToolCalls: 2,
      },
      modelClient: {
        async generateTurn() {
          turnCounter += 1;
          return {
            effectiveModel: "gemini-3.5-flash-lite",
            usage: { inputTokens: 800, cachedTokens: 0, outputTokens: 120, totalTokens: 920 },
            content: {
              role: "model",
              parts: [
                {
                  functionCall: {
                    id: `tc-${turnCounter}`,
                    name: "read_file",
                    args: {
                      path: "app.ts",
                      start_line: 1,
                      end_line: 20 + turnCounter, // shifting end_line still overlaps 1..20!
                    },
                  },
                },
              ],
            },
          };
        },
      },
    });

    assert.equal(resA.status, "failed");
    assert.equal(resA.errorCode, "loop_detected");
    assert.ok((resA.toolCallCount ?? 0) >= 2);
    assert.ok((resA.estimatedCostUsd ?? 0) > 0);
    assert.ok((resA.recoveryAttempts ?? []).length >= 1);
    assert.ok(resA.events.some((ev) => ev.type === "loop_warning"));
  } finally {
    clearMemoryErenSessionForTest(sessA.id);
    cleanupOrphanedPreviewProcesses({ ownerId, projectId });
  }

  // Case B: Cost ceiling guardrail halts runaway spend
  const sessB = makeSession(ownerId, projectId, "Test cost ceiling");
  try {
    const resB = await runErenLoop({
      session: sessB,
      config: {
        disableAutoMemory: true,
        maxTurns: 10,
        maxEstimatedCostUsd: 0.00001,
      },
      modelClient: {
        async generateTurn() {
          return {
            effectiveModel: "gemini-3.5-flash-lite",
            usage: { inputTokens: 50_000, cachedTokens: 0, outputTokens: 10_000, totalTokens: 60_000 },
            content: {
              role: "model",
              parts: [{ functionCall: { id: "tc-cost", name: "list_files", args: {} } }],
            },
          };
        },
      },
    });
    assert.equal(resB.status, "failed");
    assert.equal(resB.errorCode, "budget_exceeded");
    assert.match(String(resB.error), /estimated cost budget exhausted/i);
  } finally {
    clearMemoryErenSessionForTest(sessB.id);
  }
});

test("FIXTURE: Functional QA enforces strict PASS|FAIL|BLOCKED|NOT_VERIFIED verdict, rejects HTTP 500/SecurityError/unrendered LaTeX, and caps repeated failures at 3", async () => {
  const ownerId = `p7-fqa-${randomUUID().slice(0, 6)}`;
  const projectId = "proj-fqa";
  const rootDir = await ensureWorkspace(ownerId, projectId);
  await fs.writeFile(path.join(rootDir, "index.html"), "<html><body><h1>App</h1></body></html>", "utf8");
  const session = makeSession(ownerId, projectId, "Run strict QA checks");

  try {
    // 1. Browser unavailable MUST produce verdict = "NOT_VERIFIED" (never PASS)
    const unverifiedOut = await executeFunctionalQaSession({
      session,
      args: { requirements: [{ id: "REQ-1", description: "Render app" }] },
      config: {
        runFunctionalQaRunner: async () => ({
          available: false,
          reason: "Playwright binary not installed",
        }),
      },
    });
    assert.equal(unverifiedOut.report.verdict, "NOT_VERIFIED");
    assert.equal(unverifiedOut.report.verification_status, "NOT_VERIFIED");

    // 2. HTTP 502 / SecurityError / empty DOM / unrendered math MUST produce verdict = "FAIL"
    const failScenario = {
      id: "wf-main",
      suite: "workflows",
      title: "Main page health & math render",
      route: "/",
      finalUrl: "http://127.0.0.1:4199/",
      viewport: "Desktop 1440x900",
      ok: false,
      httpStatus: 502,
      error: "HTTP 502 returned on navigation",
      durationMs: 90,
      stepResults: [],
      consoleErrors: ["Uncaught SecurityError: document is sandboxed"],
      pageErrors: [],
      failedRequests: ["GET /api/data -> 502"],
      networkEvents: [],
      domSummary: {
        title: "502",
        bodyTextLength: 0,
        interactiveCount: 0,
        formCount: 0,
        horizontalOverflow: false,
        scrollWidth: 1440,
        innerWidth: 1440,
        mathCheck: {
          hasRenderedMath: false,
          hasUnrenderedMath: true,
          unrenderedTokens: ["\\frac{1}{2}"],
        },
      },
    };

    const failReport = buildFunctionalQaReport({
      session,
      iteration: 1,
      maxIterations: 3,
      scope: "full_app",
      targetUrl: "http://127.0.0.1:4199/",
      targetSource: "fixture",
      repairMode: "repair_enabled",
      verificationStatus: "FIXTURE",
      plan: {
        scope: "full_app",
        target_summary: "http://127.0.0.1:4199/",
        viewports: ["desktop"],
        requirements: [{ id: "REQ-1", description: "Render app & math", suite: "workflows" }],
        workflows: [{ id: "wf-main", suite: "workflows", title: "Main page health & math render", steps: [] }],
        api_checks: [],
        db_checks: [],
      },
      scenarioResults: [failScenario],
      apiResults: [],
      dbResults: [],
      fixesApplied: [],
      dataManager: {
        getStats: () => ({ createdCount: 0, cleanedCount: 0, remainingResources: [], notes: [] }),
        verifyCleanup: () => ({ status: "not_needed", synthetic_records_created: 0, cleaned_resources: [], remaining_resources: [], notes: [] }),
      },
      durationMs: 120,
    });
    assert.equal(failReport.verdict, "FAIL");
    assert.ok(failReport.failures.length >= 1);

    // 3. Repeated identical failure signature stops cleanly after 3 attempts
    session.functionalQaRuns = [];
    let thirdReport;
    for (let i = 1; i <= 3; i += 1) {
      const out = await executeFunctionalQaSession({
        session,
        args: {
          repair_mode: "repair_enabled",
          requirements: [{ id: "REQ-1", description: "Render app" }],
          test_plan: {
            workflows: [{ id: "wf-repeat", suite: "workflows", title: "Same failing check", steps: [] }],
          },
        },
        config: {
          runFunctionalQaRunner: async () => ({
            available: true,
            scenarioResults: [{ ...failScenario, id: "wf-repeat", title: "Same failing check" }],
            apiResults: [],
            dbResults: [],
          }),
        },
      });
      session.functionalQaRuns.push(out.report);
      thirdReport = out.report;
    }
    assert.equal(thirdReport.verdict, "FAIL");
    assert.equal(thirdReport.should_stop, true);
    assert.ok(
      thirdReport.stop_reason === "repeated_failure_limit_reached" ||
        thirdReport.stop_reason === "max_iterations_reached",
    );
  } finally {
    clearMemoryErenSessionForTest(session.id);
  }
});
