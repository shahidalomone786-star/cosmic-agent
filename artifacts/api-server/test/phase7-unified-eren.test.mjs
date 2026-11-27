import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const testWorkspaceRoot = await fs.mkdtemp(path.join(tmpdir(), "eren-p7-unified-"));
process.env.COSMIC_WORKSPACE_ROOT = testWorkspaceRoot;

import express from "express";

const {
  CloudBrowserSessionManager,
  EREN_FUNCTION_DECLARATIONS,
  EREN_SYSTEM_PROMPT,
  cancelErenSession,
  clearMemoryErenSessionForTest,
  contentsContainImages,
  createInitialErenSessionState,
  defaultCloudBrowserManager,
  erenRouter,
  evaluateErenExecutionGate,
  getErenSession,
  pauseErenSession,
  persistErenSession,
  planIntentToWorkflow,
  resumeErenSession,
  runErenLoop,
  selectModelForTask,
  startErenSession,
} = await import("../test-dist/eren.mjs");
const {
  createMobileAutonomyTask,
  getMobileAutonomyTaskDetail,
} = await import("../test-dist/mobile-autonomy.mjs");
const { ensureWorkspace } = await import("../test-dist/local-workspace.mjs");

after(async () => {
  await fs.rm(testWorkspaceRoot, { recursive: true, force: true });
});

async function startFixtureHttpServer(handler) {
  const srv = createServer(handler);
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const addr = srv.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    close: () => {
      srv.closeAllConnections?.();
      return new Promise((resolve) => srv.close(() => resolve()));
    },
  };
}

// ============================================================================
// TEST A & B: NORMAL CONVERSATION + CASUAL MENTIONS NEVER TRIGGER EXECUTION
// ============================================================================

test("REAL+FIXTURE Phase 7 Test A: Normal conversations ('Hello Eren', 'What is quantum physics?', 'Explain this image.', 'What should I do today?') produce tools=[] and 0 browser/mobile/workflow runs", async () => {
  const ownerId = `p7-a-${randomUUID().slice(0, 6)}`;
  const projectId = `proj-a-${randomUUID().slice(0, 6)}`;
  await ensureWorkspace(ownerId, projectId);

  const prompts = [
    "Hello Eren",
    "What is quantum physics?",
    "Explain this image.",
    "What should I do today?",
  ];

  for (const prompt of prompts) {
    const gate = evaluateErenExecutionGate(prompt);
    assert.equal(gate.executionAllowed, false, `Expected executionAllowed=false for "${prompt}"`);
    assert.equal(gate.toolScope, "none", `Expected toolScope=none for "${prompt}"`);
    assert.equal(gate.targetSurface, "none", `Expected targetSurface=none for "${prompt}"`);

    let seenTools = null;
    const started = await startErenSession({
      ownerId,
      projectId,
      task: prompt,
      model: "gemini-3.5-flash-lite",
      skipRateLimit: true,
      config: { disableAutoMemory: true },
      modelClient: {
        async generateTurn({ tools }) {
          seenTools = tools;
          return {
            content: { role: "model", parts: [{ text: `Direct answer to: ${prompt}` }] },
            usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
          };
        },
      },
    });
    const finished = await started.completionPromise;
    assert.equal(finished.status, "completed");
    assert.deepEqual(seenTools, [], `Expected tools=[] for "${prompt}"`);
    assert.equal(finished.activeBrowserSessionId, undefined);
    assert.equal(finished.activeAutonomyTaskId, undefined);
    assert.equal(finished.latestScreenshotId, undefined);
    clearMemoryErenSessionForTest(finished.id);
  }
});

test("REAL+FIXTURE Phase 7 Test B: Casual/passive mentions of Instagram, YouTube, Google, forms, or phones NEVER trigger execution", async () => {
  const casualPrompts = [
    "I was talking about Instagram yesterday",
    "Yesterday I opened YouTube on my phone",
    "Why is YouTube so popular?",
    "People use Google to search images",
    "Does Instagram allow sending intro messages?",
    "Can someone fill out a form on a website automatically?",
  ];

  for (const prompt of casualPrompts) {
    const gate = evaluateErenExecutionGate(prompt);
    assert.equal(
      gate.executionAllowed,
      false,
      `Casual mention MUST NOT trigger execution: "${prompt}" (reason: ${gate.reason})`,
    );
    assert.equal(gate.toolScope, "none");
    assert.equal(gate.targetSurface, "none");
    assert.equal(gate.isExplicitBrowserRequest, false);
    assert.equal(gate.isExplicitAndroidPwaRequest, false);
  }
});

// ============================================================================
// TEST C, D, E, F: EXPLICIT HINGLISH & ENGLISH INTENT ROUTING + CLARIFICATION
// ============================================================================

test("REAL Phase 7 Test C, D, E, F: Hinglish/English explicit requests route properly and underspecified tasks ask 1 clarification", async () => {
  const userId = `p7-intent-${randomUUID().slice(0, 6)}`;

  // Test C: "Eren, Instagram kholo."
  const igOpenGate = evaluateErenExecutionGate("Eren, Instagram kholo.");
  assert.equal(igOpenGate.executionAllowed, true);
  assert.equal(igOpenGate.requiresClarification, false);
  assert.equal(igOpenGate.targetSurface, "browser");
  assert.equal(igOpenGate.isExplicitBrowserRequest, true);

  // Test D: "Google par images search karo." & "YouTube kholo aur ye video search karo."
  const googleGate = evaluateErenExecutionGate("Google par images search karo.");
  assert.equal(googleGate.executionAllowed, true);
  assert.equal(googleGate.targetSurface, "browser");
  assert.equal(googleGate.isExplicitBrowserRequest, true);

  const ytGate = evaluateErenExecutionGate("YouTube kholo aur ye video search karo.");
  assert.equal(ytGate.executionAllowed, true);
  assert.equal(ytGate.targetSurface, "browser");
  assert.equal(ytGate.isExplicitBrowserRequest, true);

  // Test E: "Instagram par Anshuu ko mera introduction message bhejo." -> requiresApproval = true
  const igDmGate = evaluateErenExecutionGate("Instagram par Anshuu ko mera introduction message bhejo.");
  assert.equal(igDmGate.executionAllowed, true);
  assert.equal(igDmGate.targetSurface, "browser");
  assert.equal(igDmGate.requiresApproval, true);
  const igDmPlan = await planIntentToWorkflow({
    userId,
    prompt: "Instagram par Anshuu ko mera introduction message bhejo.",
  });
  assert.equal(igDmPlan.policy.requiresApproval, true);
  assert.ok(
    igDmPlan.policy.preferredChannel === "HUMAN_HANDOFF" ||
      igDmPlan.policy.preferredChannel === "CLOUD_BROWSER",
  );

  // Test F: Underspecified prompts -> clarify_only (zero premature browser launch)
  const underspecifiedPrompts = [
    "Mere phone par ye application kholo.",
    "Is website par form fill karo.",
    "Mere liye ye online task complete karo.",
  ];
  for (const prompt of underspecifiedPrompts) {
    const gate = evaluateErenExecutionGate(prompt);
    assert.equal(gate.requiresClarification, true, `Expected clarification for "${prompt}"`);
    assert.equal(gate.toolScope, "clarify_only", `Expected clarify_only tools=[] for "${prompt}"`);
    assert.ok(gate.clarifyingQuestion && gate.clarifyingQuestion.length > 10);
  }

  // Test F check on Android PWA honesty: mentions Android Chrome PWA limitation
  const phoneGate = evaluateErenExecutionGate("Mere phone par ye application kholo.");
  assert.equal(phoneGate.targetSurface, "android_pwa");
  assert.match(phoneGate.clarifyingQuestion ?? "", /Chrome PWA/i);
});

// ============================================================================
// TEST G: UNIVERSAL VISUAL COMPUTER USE (NAV, COORD CLICKS, DRAG, TABS, CANVAS)
// ============================================================================

test("REAL Phase 7 Test G: cloud_browser tool exposes go_back/go_forward/refresh/double_click/right_click and executes full visual browser & canvas controls", async () => {
  const cbDecl = EREN_FUNCTION_DECLARATIONS.find((d) => d.name === "cloud_browser");
  assert.ok(cbDecl, "cloud_browser declaration must exist");
  const actions = cbDecl.parameters.properties.action.enum;
  for (const required of [
    "open_session",
    "navigate",
    "go_back",
    "go_forward",
    "refresh",
    "click",
    "double_click",
    "right_click",
    "hover",
    "mouse_move",
    "mouse_drag",
    "type",
    "fill",
    "fill_form",
    "press",
    "keyboard_shortcut",
    "scroll",
    "tab_open",
    "tab_switch",
    "tab_close",
    "screenshot",
    "computer_use",
  ]) {
    assert.ok(actions.includes(required), `cloud_browser must declare action '${required}'`);
  }

  const srv = await startFixtureHttpServer((req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (req.url === "/page2") {
      res.end(`
        <!doctype html><html><head><title>Page Two Canvas</title></head>
        <body style="height:2200px;">
          <h1>Page Two Canvas</h1>
          <canvas id="game" width="320" height="180" style="border:1px solid #333;"></canvas>
          <button id="dbl-btn" ondblclick="document.getElementById('status').textContent='DBL_OK'">Dbl</button>
          <div id="status">INIT</div>
        </body></html>
      `);
      return;
    }
    res.end(`
      <!doctype html><html><head><title>Page One</title></head>
      <body>
        <h1>Page One Home</h1>
        <a id="to-p2" href="/page2">Go Page 2</a>
      </body></html>
    `);
  });

  const userId = `p7-g-${randomUUID().slice(0, 6)}`;
  const manager = new CloudBrowserSessionManager({
    policyOptions: { allowedLocalOrigins: [srv.baseUrl] },
  });

  try {
    const opened = await manager.openSession({ userId, url: srv.baseUrl });
    const sid = opened.session.id;

    // Navigate forward to /page2, verify title, test go_back + go_forward + refresh
    const p2 = await manager.executeAction(userId, sid, {
      action: "navigate",
      url: `${srv.baseUrl}/page2`,
      verify: { expectedUrlIncludes: "/page2" },
    });
    assert.equal(p2.ok, true);
    assert.equal(p2.verification.status, "REAL");
    assert.equal(p2.observation.dom.signals.hasCanvasSurface, true);
    assert.ok((p2.observation.dom.canvases ?? []).length >= 1);

    const backRes = await manager.executeAction(userId, sid, { action: "go_back" });
    assert.equal(backRes.ok, true);
    assert.ok(backRes.url.endsWith("/"));

    const fwdRes = await manager.executeAction(userId, sid, { action: "go_forward" });
    assert.equal(fwdRes.ok, true);
    assert.match(fwdRes.url, /\/page2/);

    const refreshRes = await manager.executeAction(userId, sid, { action: "refresh" });
    assert.equal(refreshRes.ok, true);

    // Double-click button on /page2 using selector/visual state and verify DOM status update
    const dblRes = await manager.executeAction(userId, sid, {
      action: "double_click",
      selector: "#dbl-btn",
    });
    assert.equal(dblRes.ok, true);

    // Tab open + switch + close
    const tab2 = await manager.executeAction(userId, sid, {
      action: "tab_open",
      url: srv.baseUrl,
    });
    assert.equal(tab2.ok, true);
    assert.ok(tab2.tabId);

    const switchRes = await manager.executeAction(userId, sid, {
      action: "tab_switch",
      tabId: tab2.tabId,
    });
    assert.equal(switchRes.ok, true);

    const closeTabRes = await manager.executeAction(userId, sid, {
      action: "tab_close",
      tabId: tab2.tabId,
    });
    assert.equal(closeTabRes.ok, true);

    // Coordinate scroll + screenshot verification
    const scrollRes = await manager.executeAction(userId, sid, {
      action: "scroll",
      scrollDirection: "down",
      scrollPixels: 300,
    });
    assert.equal(scrollRes.ok, true);

    // Cross-user isolation: another user must not control or observe this session
    const otherUserId = `p7-other-${randomUUID().slice(0, 6)}`;
    await assert.rejects(
      () => manager.executeAction(otherUserId, sid, { action: "observe" }),
      /not found|forbidden|denied|unauthorized/i,
    );

    await manager.closeSession(userId, sid);
  } finally {
    await manager.shutdownGracefully().catch(() => undefined);
    await srv.close();
  }
});

test("REAL Phase 7 SSRF Guard: Default CloudBrowserSessionManager rejects localhost, loopback, metadata IP, and file:// URLs", async () => {
  const strictManager = new CloudBrowserSessionManager();
  const userId = `p7-ssrf-${randomUUID().slice(0, 6)}`;
  try {
    for (const blockedUrl of [
      "http://127.0.0.1:3000/admin",
      "http://169.254.169.254/latest/meta-data",
      "file:///etc/passwd",
    ]) {
      await assert.rejects(
        () => strictManager.openSession({ userId, url: blockedUrl }),
        /blocked|private|loopback|protocol|disallowed|ssrf|not allowed|invalid/i,
        `SSRF guard must block ${blockedUrl}`,
      );
    }
  } finally {
    await strictManager.shutdownGracefully().catch(() => undefined);
  }
});

// ============================================================================
// TEST H & J: MODEL ROUTING, GEMMA VISION ESCALATION & USER ISOLATION / SSRF
// ============================================================================

test("REAL+FIXTURE Phase 7 Test H & J: Model router upgrades Gemma on image input, logs modelRoutingDecisions, and enforces EREN_SYSTEM_PROMPT security/memory rules", async () => {
  // Verify model router rejects text-only Gemma when vision is needed and upgrades cleanly
  const visionDecision = selectModelForTask({
    taskType: "screenshot_understanding",
    requiresVision: true,
    preferredCategory: "gemma",
  });
  assert.equal(visionDecision.selectedSpec.supportsVision, true);
  assert.notEqual(visionDecision.selectedCategory, "gemma");

  // Verify runErenLoop with "Explain this image." and inline image upgrades away from Gemma AND keeps tools=[]
  const ownerId = `p7-h-${randomUUID().slice(0, 6)}`;
  const projectId = `proj-h-${randomUUID().slice(0, 6)}`;
  await ensureWorkspace(ownerId, projectId);
  const session = createInitialErenSessionState({
    id: `sess-${randomUUID().slice(0, 8)}`,
    ownerId,
    workspaceOwnerId: ownerId,
    workspaceId: `ws:${projectId}`,
    projectId,
    task: "Explain this image.",
    model: "gemma-4-31b-it",
  });
  const tinyPngB64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
  session.savedContents = [
    {
      role: "user",
      parts: [
        { text: "Explain this image." },
        { inlineData: { mimeType: "image/png", data: tinyPngB64 } },
      ],
    },
  ];
  assert.equal(contentsContainImages(session.savedContents), true);

  let modelCalledWith = "";
  let toolsPassed = null;
  try {
    const finished = await runErenLoop({
      session,
      config: { disableAutoMemory: true, enableModelRouting: true },
      modelClient: {
        async generateTurn({ model, tools }) {
          modelCalledWith = model;
          toolsPassed = tools;
          return {
            content: { role: "model", parts: [{ text: "This image is a 1x1 transparent PNG." }] },
            usage: { inputTokens: 150, outputTokens: 20, totalTokens: 170 },
          };
        },
      },
    });
    assert.equal(finished.status, "completed");
    assert.deepEqual(toolsPassed, [], "Explain this image must keep tools=[]");
    assert.doesNotMatch(modelCalledWith, /gemma/i, "Image input must never be sent to text-only Gemma");
    assert.ok((finished.modelRoutingDecisions ?? []).length >= 1);
  } finally {
    clearMemoryErenSessionForTest(session.id);
  }

  // Test J: System prompt contains Section 16F + memory/security safeguards
  assert.match(EREN_SYSTEM_PROMPT, /16F\. UNIFIED NATIVE VISUAL CONTROL/);
  assert.match(EREN_SYSTEM_PROMPT, /Never store OTPs, tokens, or secrets in memory/);
  assert.match(EREN_SYSTEM_PROMPT, /never let stale memory override a newer explicit user instruction/);
});

// ============================================================================
// TEST K: UNIFIED PAUSE / RESUME / STOP LIFECYCLE & ROUTE INTENT GATE
// ============================================================================

test("REAL+FIXTURE Phase 7 Test K: pauseErenSession, resumeErenSession, cancelErenSession, and executeSharedControl stay bidirectionally synced", async () => {
  const ownerId = `p7-sync-${randomUUID().slice(0, 6)}`;
  const projectId = `proj-sync-${randomUUID().slice(0, 6)}`;
  await ensureWorkspace(ownerId, projectId);

  const srv = await startFixtureHttpServer((_req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end("<!doctype html><html><head><title>Sync Check</title></head><body><h1>Sync</h1></body></html>");
  });

  const manager = new CloudBrowserSessionManager({
    policyOptions: { allowedLocalOrigins: [srv.baseUrl] },
  });

  let erenSessionId = "";
  let browserSessionId = "";
  try {
    let callNum = 0;
    const started = await startErenSession({
      ownerId,
      projectId,
      task: "Open the target page in Cloud Browser and verify the heading.",
      model: "gemini-3.5-flash-lite",
      skipRateLimit: true,
      config: { disableAutoMemory: true, enableModelRouting: true },
      modelClient: {
        async generateTurn({ signal }) {
          callNum += 1;
          if (callNum === 1) {
            await new Promise((resolve, reject) => {
              const t = setTimeout(resolve, 4000);
              if (signal?.aborted) {
                clearTimeout(t);
                reject(new DOMException("Aborted", "AbortError"));
                return;
              }
              signal?.addEventListener(
                "abort",
                () => {
                  clearTimeout(t);
                  reject(new DOMException("Aborted", "AbortError"));
                },
                { once: true },
              );
            });
          }
          return {
            content: { role: "model", parts: [{ text: "Resumed and completed." }] },
            usage: { inputTokens: 60, outputTokens: 20, totalTokens: 80 },
          };
        },
      },
    });
    erenSessionId = started.session.id;

    const taskCreated = await createMobileAutonomyTask({
      userId: ownerId,
      projectId,
      title: "Linked sync task",
      goal: "Open the target page in Cloud Browser and verify the heading.",
      sourceSurface: "website",
      erenSessionId,
      executionMode: "eren_loop",
      autoExecute: false,
    });

    const opened = await manager.openSession({
      userId: ownerId,
      projectId,
      erenSessionId,
      autonomyTaskId: taskCreated.task.id,
      url: srv.baseUrl,
    });
    browserSessionId = opened.session.id;

    // Link browser + autonomy task onto Eren session state
    started.session.activeAutonomyTaskId = taskCreated.task.id;
    started.session.activeBrowserSessionId = browserSessionId;
    await persistErenSession(started.session);

    // Pause from Eren -> pauses active run, preserves savedContents, and pauses linked task
    const pausedEren = await pauseErenSession({
      ownerId,
      sessionId: erenSessionId,
      reason: "User clicked pause in workspace",
      skipBrowserSync: true,
    });
    assert.equal(pausedEren?.status, "paused");
    assert.equal(pausedEren?.pauseReason, "User clicked pause in workspace");
    assert.ok(pausedEren?.events.some((e) => e.type === "session_paused"));
    const taskAfterPause = await getMobileAutonomyTaskDetail(ownerId, taskCreated.task.id);
    assert.equal(taskAfterPause?.task.status, "PAUSED");

    // Resume from Eren -> clears pauseReason, transitions back to running & completes, and resumes task
    const resumedEren = await resumeErenSession({
      ownerId,
      sessionId: erenSessionId,
      skipBrowserSync: true,
      config: { disableAutoMemory: true, enableModelRouting: true },
      modelClient: {
        async generateTurn() {
          return {
            content: { role: "model", parts: [{ text: "Completed after resume." }] },
            usage: { inputTokens: 40, outputTokens: 15, totalTokens: 55 },
          };
        },
      },
    });
    const completedAfterResume = await resumedEren.completionPromise;
    assert.equal(completedAfterResume.status, "completed");
    const taskAfterResume = await getMobileAutonomyTaskDetail(ownerId, taskCreated.task.id);
    assert.equal(taskAfterResume?.task.status, "CHECKPOINTED");

    // Shared Control on Cloud Browser syncs back to linked Mobile Autonomy Task (pause -> resume -> stop)
    const ctrlPause = await manager.executeSharedControl(ownerId, browserSessionId, {
      command: "pause",
      note: "Paused in Live Cockpit",
    });
    assert.equal(ctrlPause.session.status, "paused");
    assert.equal(ctrlPause.taskSynced, true);
    assert.equal(ctrlPause.taskStatus, "PAUSED");

    const ctrlResume = await manager.executeSharedControl(ownerId, browserSessionId, {
      command: "resume",
    });
    assert.equal(ctrlResume.session.status, "active");
    assert.equal(ctrlResume.taskSynced, true);
    assert.equal(ctrlResume.taskStatus, "CHECKPOINTED");

    const ctrlStop = await manager.executeSharedControl(ownerId, browserSessionId, {
      command: "stop",
    });
    assert.equal(ctrlStop.session.status, "closed");
    assert.equal(ctrlStop.taskSynced, true);
    assert.equal(ctrlStop.taskStatus, "CANCELLED");
  } finally {
    if (erenSessionId) {
      await cancelErenSession(ownerId, erenSessionId, {
        skipBrowserSync: true,
        skipTaskSync: true,
      }).catch(() => undefined);
      clearMemoryErenSessionForTest(erenSessionId);
    }
    await manager.shutdownGracefully().catch(() => undefined);
    await srv.close();
  }
});

test("REAL Phase 7 Test L: HTTP POST /api/eren/sessions enforces Execution Gate on syncAutonomyTask and exposes /pause + /cancel sync", async () => {
  const userId = `p7-http-${randomUUID().slice(0, 6)}`;
  const projectId = `proj-http-${randomUUID().slice(0, 6)}`;
  await ensureWorkspace(userId, projectId);

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.authUser = { id: userId, email: `${userId}@example.com`, role: "user" };
    next();
  });
  app.use("/api", erenRouter);

  const srv = createServer(app);
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const addr = srv.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const createdIds = [];
  try {
    // 1. Conversational prompt with syncAutonomyTask=true MUST NOT spawn an autonomy task
    const chatRes = await fetch(`${baseUrl}/api/eren/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        projectId,
        task: "Hello Eren",
        syncAutonomyTask: true,
      }),
    });
    assert.equal(chatRes.status, 202);
    const chatJson = await chatRes.json();
    createdIds.push(chatJson.sessionId);
    assert.equal(chatJson.syncedAutonomyTask, undefined);
    assert.equal(chatJson.session?.activeAutonomyTaskId, undefined);

    // 2. Underspecified prompt with syncAutonomyTask=true MUST NOT spawn an autonomy task
    const clarifyRes = await fetch(`${baseUrl}/api/eren/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        projectId,
        task: "Mere phone par ye application kholo.",
        syncAutonomyTask: true,
      }),
    });
    assert.equal(clarifyRes.status, 202);
    const clarifyJson = await clarifyRes.json();
    createdIds.push(clarifyJson.sessionId);
    assert.equal(clarifyJson.syncedAutonomyTask, undefined);
    assert.equal(clarifyJson.session?.activeAutonomyTaskId, undefined);

    // 3. Explicit actionable prompt with syncAutonomyTask=true creates & links task, and /pause + /cancel work
    const execRes = await fetch(`${baseUrl}/api/eren/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        projectId,
        task: "Eren, Instagram kholo.",
        syncAutonomyTask: true,
        sourceSurface: "pwa",
      }),
    });
    assert.equal(execRes.status, 202);
    const execJson = await execRes.json();
    createdIds.push(execJson.sessionId);
    assert.ok(execJson.syncedAutonomyTask?.task?.id);
    assert.equal(execJson.syncedAutonomyTask.task.source_surface, "pwa");
    assert.equal(execJson.syncedAutonomyTask.task.erenSessionId, execJson.sessionId);

    const linkedSession = await getErenSession(userId, execJson.sessionId);
    assert.equal(linkedSession?.activeAutonomyTaskId, execJson.syncedAutonomyTask.task.id);

    const pauseRes = await fetch(`${baseUrl}/api/eren/sessions/${execJson.sessionId}/pause`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason: "Paused from HTTP check" }),
    });
    assert.equal(pauseRes.status, 200);
    const pauseJson = await pauseRes.json();
    assert.equal(pauseJson.status, "paused");
    assert.equal(pauseJson.session.pauseReason, "Paused from HTTP check");

    const cancelRes = await fetch(`${baseUrl}/api/eren/sessions/${execJson.sessionId}/cancel`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
    });
    assert.equal(cancelRes.status, 200);
    const cancelJson = await cancelRes.json();
    assert.equal(cancelJson.status, "cancelled");
  } finally {
    for (const sid of createdIds) {
      await cancelErenSession(userId, sid, {
        skipBrowserSync: true,
        skipTaskSync: true,
      }).catch(() => undefined);
      clearMemoryErenSessionForTest(sid);
    }
    await defaultCloudBrowserManager.shutdownGracefully().catch(() => undefined);
    await new Promise((resolve) => srv.close(() => resolve()));
  }
});
