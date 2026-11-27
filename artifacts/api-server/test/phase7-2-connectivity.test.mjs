import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const testWorkspaceRoot = await fs.mkdtemp(path.join(tmpdir(), "eren-p72-conn-"));
process.env.COSMIC_WORKSPACE_ROOT = testWorkspaceRoot;

import express from "express";

const {
  CloudBrowserSessionManager,
  createInitialErenSessionState,
  createAutonomousWorkflow,
  advanceWorkflowExecution,
  defaultCloudBrowserManager,
  evaluateErenExecutionGate,
  executeErenToolCall,
  getErenSystemPrompt,
  getErenToolsSpec,
  parseJsonObjectFromVisionModel,
  planIntentToWorkflow,
  resolveCloudBrowserChromium,
  runErenLoop,
} = await import("../test-dist/eren.mjs");

const { ensureWorkspace, safeWorkspaceAssetRelative, getWorkspaceAssetFile } = await import(
  "../test-dist/local-workspace.mjs"
);
const { default: workspaceRouter } = await import("../test-dist/workspace-routes.mjs");
const { registerUser, createSession } = await import("../test-dist/auth-lib.mjs");
const { authMiddleware } = await import("../test-dist/auth-middleware.mjs");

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

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+lm5cAAAAASUVORK5CYII=",
  "base64",
);

test("REAL Phase 7.2 Test 1: Reported browser+download+video prompt passes intent gate, updates system prompt directives, and registers cloud_browser/download_file/run_command tools", async () => {
  const prompt =
    "Google kholo, 5 black hole images download karo, kisi free online video editor without sign-in par jao, images se video banao aur mujhe deliver karo.";

  const gate = evaluateErenExecutionGate(prompt);
  assert.equal(gate.executionAllowed, true);
  assert.equal(gate.requiresClarification, false);
  assert.equal(gate.toolScope, "workspace_and_browser");
  assert.equal(gate.targetSurface, "browser");
  assert.equal(gate.isExplicitBrowserRequest, true);

  const plan = await planIntentToWorkflow({ userId: "p72-u1", prompt });
  assert.equal(plan.classification.category, "actionable");

  const sysPrompt = getErenSystemPrompt({ model: "gemini-3.5-flash-lite" });
  assert.match(sysPrompt, /NEVER falsely claim "I don't have direct interactive control/i);
  assert.match(sysPrompt, /cloud_browser/);
  assert.match(sysPrompt, /download_file/);

  const decls = getErenToolsSpec()[0].functionDeclarations.map((d) => d.name);
  for (const requiredTool of [
    "cloud_browser",
    "web_search",
    "web_fetch",
    "download_file",
    "run_command",
    "mobile_autonomy_task",
  ]) {
    assert.ok(decls.includes(requiredTool), `Missing required tool: ${requiredTool}`);
  }

  // Verify runErenLoop passes non-empty tool declarations + actionable directive for the prompt
  const ownerId = `p72-loop-${randomUUID().slice(0, 6)}`;
  const projectId = `proj-${randomUUID().slice(0, 6)}`;
  await ensureWorkspace(ownerId, projectId);
  const session = createInitialErenSessionState({
    id: `sess-${randomUUID().slice(0, 8)}`,
    ownerId,
    workspaceOwnerId: ownerId,
    projectId,
    task: prompt,
  });

  let capturedSystem = "";
  let capturedToolNames = [];
  await runErenLoop({
    session,
    modelClient: {
      async generateTurn(req) {
        capturedSystem = req.systemInstruction;
        capturedToolNames = (req.tools ?? []).flatMap((t) =>
          (t.functionDeclarations ?? []).map((f) => f.name),
        );
        return {
          text: "Starting browser & download workflow now.",
          functionCalls: [],
        };
      },
    },
  });

  assert.match(capturedSystem, /Execution is AUTHORIZED \(executionAllowed=true\)/);
  assert.match(capturedSystem, /Do NOT claim that you lack interactive browser control/);
  assert.ok(capturedToolNames.includes("cloud_browser"), "cloud_browser must be registered on model turn");
  assert.ok(capturedToolNames.includes("download_file"), "download_file must be registered on model turn");
  assert.ok(capturedToolNames.includes("run_command"), "run_command must be registered on model turn");
});

test("REAL Phase 7.2 Test 2: parseJsonObjectFromVisionModel strips markdown code fences and prose around JSON", () => {
  const fenced = "Here is the decision:\n```json\n{\"kind\":\"complete\",\"summary\":\"Done\"}\n```\n";
  const parsed = parseJsonObjectFromVisionModel(fenced);
  assert.equal(parsed.kind, "complete");
  assert.equal(parsed.summary, "Done");
});

test("REAL+FIXTURE Phase 7.2 Test 3: Cloud Browser workspace download capture saves safe PNG into downloads/, blocks .exe, and keeps default standalone download-blocking intact", async (t) => {
  const chromiumCheck = resolveCloudBrowserChromium();
  if (!chromiumCheck.available) {
    t.skip(`Chromium unavailable: ${chromiumCheck.reason || "missing binary"}`);
    return;
  }

  const srv = await startFixtureHttpServer((req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    if (reqUrl.pathname === "/") {
      res.setHeader("Content-Type", "text/html");
      res.end(`<!doctype html><html><body>
        <h1>Black Hole Gallery</h1>
        <a id="dl-img" href="/blackhole.png" download="blackhole-1.png">Download Image</a>
        <a id="dl-exe" href="/bad.exe" download="malware.exe">Download Binary</a>
      </body></html>`);
      return;
    }
    if (reqUrl.pathname === "/blackhole.png") {
      res.setHeader("Content-Type", "image/png");
      res.setHeader("Content-Disposition", 'attachment; filename="blackhole-1.png"');
      res.end(PNG_1X1);
      return;
    }
    if (reqUrl.pathname === "/bad.exe") {
      res.setHeader("Content-Type", "application/octet-stream");
      res.setHeader("Content-Disposition", 'attachment; filename="malware.exe"');
      res.end("MZ-disallowed-exe");
      return;
    }
    res.statusCode = 404;
    res.end("Not found");
  });

  const ownerId = `p72-dl-${randomUUID().slice(0, 6)}`;
  const projectId = `proj-dl-${randomUUID().slice(0, 6)}`;
  const workspaceDir = await ensureWorkspace(ownerId, projectId);
  const downloadDir = path.join(workspaceDir, "downloads");

  const manager = new CloudBrowserSessionManager({
    policyOptions: {
      allowedLocalOrigins: [srv.baseUrl],
      allowWorkspaceDownloads: true,
      downloadRootDir: downloadDir,
      downloadRelativeBase: "downloads",
    },
  });

  try {
    const opened = await manager.openSession({
      userId: ownerId,
      projectId,
      url: srv.baseUrl,
    });
    const clickImg = await manager.executeAction(ownerId, opened.session.id, {
      action: "click",
      selector: "#dl-img",
    });
    assert.equal(clickImg.ok, true);
    assert.ok(
      Array.isArray(clickImg.capturedDownloads) && clickImg.capturedDownloads.length === 1,
      `Expected capturedDownloads to contain 1 file, got: ${JSON.stringify(clickImg.capturedDownloads)}`,
    );
    assert.equal(clickImg.capturedDownloads[0].relativePath, "downloads/blackhole-1.png");
    const savedBytes = await fs.readFile(path.join(workspaceDir, "downloads/blackhole-1.png"));
    assert.deepEqual(savedBytes, PNG_1X1);

    const clickExe = await manager.executeAction(ownerId, opened.session.id, {
      action: "click",
      selector: "#dl-exe",
    });
    assert.ok(
      clickExe.observation.network.blockedRequests.some((r) => /download blocked/i.test(r)),
      "Executable .exe downloads must still be blocked even when allowWorkspaceDownloads=true",
    );
    await manager.closeSession(ownerId, opened.session.id);
  } finally {
    await srv.close();
  }
});

test("REAL Phase 7.2 Test 4: run_command tracks newly created binary media artifacts (.mp4 / .png) in session.changedFiles and GET /workspace/:projectId/file/raw serves them securely", async () => {
  const owner = await registerUser(`p72-owner-${randomUUID().slice(0, 6)}@example.test`, "TestPass!234");
  const ownerId = owner.id;
  const projectId = `proj-bin-${randomUUID().slice(0, 6)}`;
  const workspaceDir = await ensureWorkspace(ownerId, projectId);
  const session = createInitialErenSessionState({
    id: `sess-${randomUUID().slice(0, 8)}`,
    ownerId,
    workspaceOwnerId: ownerId,
    projectId,
    task: "Create black hole image and video artifact",
  });

  const fileEvents = [];
  const res = await executeErenToolCall({
    session,
    readSet: new Set(),
    toolName: "run_command",
    args: {
      command:
        "mkdir -p output && node -e \"const fs=require('fs'); fs.writeFileSync('output/blackhole.png', Buffer.from('89504e470d0a1a0a', 'hex')); fs.writeFileSync('output/blackhole.mp4', Buffer.from([0x00,0x00,0x00,0x18,0x66,0x74,0x79,0x70,0x6d,0x70,0x34,0x32]));\"",
    },
    onEvent: (type, _msg, extra) => {
      if (type === "file_changed") fileEvents.push(extra?.filePath);
    },
  });
  assert.equal(res.ok, true, `run_command failed: ${JSON.stringify(res.result)}`);
  const paths = session.changedFiles.map((f) => f.path);
  assert.ok(paths.includes("output/blackhole.mp4"), `Expected output/blackhole.mp4 in changedFiles, got ${JSON.stringify(paths)}`);
  assert.ok(paths.includes("output/blackhole.png"), `Expected output/blackhole.png in changedFiles, got ${JSON.stringify(paths)}`);
  assert.ok(fileEvents.includes("output/blackhole.mp4"));

  // Verify safe asset validation & authenticated raw download route
  assert.throws(() => safeWorkspaceAssetRelative("../etc/passwd"), /unsafe/i);
  assert.throws(() => safeWorkspaceAssetRelative(".env"), /unsafe/i);
  assert.throws(() => safeWorkspaceAssetRelative("payload.exe"), /unsafe/i);
  const assetMeta = await getWorkspaceAssetFile(ownerId, projectId, "output/blackhole.mp4");
  assert.equal(assetMeta.mimeType, "video/mp4");
  assert.equal(assetMeta.isSafeInlineMedia, true);

  const app = express();
  app.use("/api", authMiddleware, workspaceRouter);
  const srv = await startFixtureHttpServer(app);
  try {
    // 1) Unauthenticated request must fail with 401
    const unauth = await fetch(
      `${srv.baseUrl}/api/workspace/${encodeURIComponent(projectId)}/file/raw?path=${encodeURIComponent("output/blackhole.mp4")}`,
    );
    assert.equal(unauth.status, 401);

    // 2) Authenticated owner receives raw mp4 bytes + nosniff + attachment disposition
    const token = await createSession(ownerId);
    const okRes = await fetch(
      `${srv.baseUrl}/api/workspace/${encodeURIComponent(projectId)}/file/raw?path=${encodeURIComponent("output/blackhole.mp4")}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get("x-content-type-options"), "nosniff");
    assert.match(okRes.headers.get("content-type") || "", /^video\/mp4/);
    assert.match(okRes.headers.get("content-disposition") || "", /^attachment; filename="blackhole\.mp4"/);
    const body = Buffer.from(await okRes.arrayBuffer());
    assert.deepEqual(body, await fs.readFile(path.join(workspaceDir, "output/blackhole.mp4")));

    // 3) Inline preview allowed for safe raster/video media when inline=1
    const inlineRes = await fetch(
      `${srv.baseUrl}/api/workspace/${encodeURIComponent(projectId)}/file/raw?path=${encodeURIComponent("output/blackhole.mp4")}&inline=1`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    assert.equal(inlineRes.status, 200);
    assert.match(inlineRes.headers.get("content-disposition") || "", /^inline; filename="blackhole\.mp4"/);

    // 4) Other authenticated user cannot access owner's project workspace
    const otherUser = await registerUser(`p72-other-${randomUUID().slice(0, 6)}@example.test`, "TestPass!234");
    const otherToken = await createSession(otherUser.id);
    const crossUserRes = await fetch(
      `${srv.baseUrl}/api/workspace/${encodeURIComponent(projectId)}/file/raw?path=${encodeURIComponent("output/blackhole.mp4")}`,
      { headers: { Authorization: `Bearer ${otherToken}` } },
    );
    assert.equal(crossUserRes.status, 404);

    // 5) Traversal attack via HTTP route rejected (400)
    const traversal = await fetch(
      `${srv.baseUrl}/api/workspace/${encodeURIComponent(projectId)}/file/raw?path=${encodeURIComponent("../secret.txt")}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    assert.equal(traversal.status, 400);
  } finally {
    await srv.close();
  }
});

test("REAL Phase 7.2 Test 5: navigate_research without URL no longer marks fake REAL completion, and Phase 7 negative conversational gates remain intact", async () => {
  for (const casual of [
    "Hello Eren",
    "What is quantum physics?",
    "Explain this image.",
    "What should I do today?",
  ]) {
    const gate = evaluateErenExecutionGate(casual);
    assert.equal(gate.executionAllowed, false, `Expected conversational gate block for "${casual}"`);
  }

  for (const vague of [
    "Is website par form fill karo.",
    "Mere phone par ye application kholo.",
  ]) {
    const gate = evaluateErenExecutionGate(vague);
    assert.equal(gate.requiresClarification, true, `Expected clarification gate for "${vague}"`);
    assert.ok(gate.clarifyingQuestion);
  }

  const userId = `p72-wf-${randomUUID().slice(0, 6)}`;
  const wfCreated = await createAutonomousWorkflow({
    userId,
    objective: "Empty navigate check",
    domain: "general_web",
    customSteps: [
      {
        stepKey: "nav_empty",
        title: "Navigate without URL",
        stepKind: "navigate_research",
        dependsOn: [],
        channel: "CLOUD_BROWSER",
        capabilityId: "cloud_browser.research",
        actionName: "browser_research",
        isIdempotent: true,
        actionParams: { url: "" },
        successCriteria: [{ id: "ok", description: "Check source", checkType: "post_action_readback" }],
      },
    ],
  });
  const wfRes = await advanceWorkflowExecution({
    userId,
    workflowId: wfCreated.workflow.workflowId,
    browserManager: defaultCloudBrowserManager,
  });
  assert.notEqual(wfRes.status, "COMPLETED", "Empty navigate_research must never succeed as a fake REAL no-op");
});
