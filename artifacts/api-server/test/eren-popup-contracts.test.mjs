import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { deflateSync } from "node:zlib";
import express from "express";
import cookieParser from "cookie-parser";

process.env.KEY_VAULT_MASTER_KEY =
  process.env.KEY_VAULT_MASTER_KEY || Buffer.alloc(32, 42).toString("base64");

const {
  PopupContractError,
  discoverCapabilitiesForUser,
  erenRouter,
  executeErenToolCall,
  getErenFunctionDeclarations,
  getErenFunctionDeclarationsForModel,
  getErenSession,
  getErenSystemPrompt,
  getPopupRequestRecord,
  resolveErenSessionPopup,
  setVisualPreviewAssetFetchForTest,
  startErenSession,
  validateAndBuildQuestionResult,
  validateAndBuildVisualDemoResult,
  validateQuestionPopupInput,
  validateVisualDemoPopupInput,
} = await import("../test-dist/eren.mjs");
const { SESSION_COOKIE, createSession, registerUser } = await import(
  "../test-dist/auth-lib.mjs"
);
const { authMiddleware } = await import("../test-dist/auth-middleware.mjs");
const { ensureWorkspace } = await import("../test-dist/local-workspace.mjs");
const {
  db,
  eq,
  erenPopupRequestsTable,
  usersTable,
} = await import("../test-dist/db.mjs");

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function makeTestPng(width, height, rgba = [37, 99, 235, 255]) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // filter none
    for (let x = 0; x < width; x += 1) {
      const px = rowStart + 1 + x * 4;
      raw[px] = rgba[0];
      raw[px + 1] = rgba[1];
      raw[px + 2] = rgba[2];
      raw[px + 3] = rgba[3];
    }
  }
  const idat = deflateSync(raw);
  return Buffer.concat([
    signature,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", idat),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

async function createTempTestUser() {
  const email = `popup-contract-${randomUUID().slice(0, 8)}@example.com`;
  const user = await registerUser(email, "ContractTest!123");
  const sessionToken = await createSession(user.id);
  return { user, sessionToken };
}

async function cleanupUserData(userId) {
  try {
    await db.delete(erenPopupRequestsTable).where(eq(erenPopupRequestsTable.ownerId, userId));
    await db.delete(usersTable).where(eq(usersTable.id, userId));
  } catch {
    // ignore cleanup failures
  }
}

async function startTestHttpServer() {
  const app = express();
  app.use(express.json({ limit: "4mb" }));
  app.use(cookieParser());
  app.use(authMiddleware);
  app.use("/api", erenRouter);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => {
      server.closeAllConnections?.();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

test("Section 7: question_popup and visual_demo_popup are registered Eren-native tools with strict backend validation", async () => {
  const toolNames = getErenFunctionDeclarations().map((d) => d.name);
  assert.ok(toolNames.includes("question_popup"), "question_popup missing from getErenFunctionDeclarations()");
  assert.ok(toolNames.includes("visual_demo_popup"), "visual_demo_popup missing from getErenFunctionDeclarations()");
  const gemmaToolNames = getErenFunctionDeclarationsForModel("gemma-3-27b").map((d) => d.name);
  assert.ok(gemmaToolNames.includes("question_popup"), "question_popup missing from Gemma core declarations");
  assert.ok(gemmaToolNames.includes("visual_demo_popup"), "visual_demo_popup missing from Gemma core declarations");

  const { user } = await createTempTestUser();
  try {
    const capsRes = await discoverCapabilitiesForUser({ userId: user.id });
    const caps = capsRes.capabilities;
    assert.ok(
      caps.some((c) => c.id === "eren.question_popup" && c.popupProfile?.popupType === "question_popup"),
      "Capability registry should expose eren.question_popup",
    );
    assert.ok(
      caps.some((c) => c.id === "eren.visual_demo_popup" && c.popupProfile?.popupType === "visual_demo_popup"),
      "Capability registry should expose eren.visual_demo_popup",
    );

    const validatedQ = validateQuestionPopupInput({
      request_id: "q-contract-1",
      question: "Which framework should we scaffold?",
      explanation: "Pick one framework to initialize your project.",
      options: [
        { id: "opt-next", label: "Next.js App Router", value: "nextjs_app_router" },
        { id: "opt-vite", label: "React + Vite", value: "react_vite" },
      ],
      allow_other: false,
      allow_skip: false,
      selection_mode: "single",
    });

    // Never trust client-supplied values or unlisted option IDs
    assert.throws(
      () =>
        validateAndBuildQuestionResult(validatedQ, {
          status: "submitted",
          selected_option_id: "spoofed_option",
        }),
      (err) => err instanceof PopupContractError && err.code === "invalid_option_id",
    );

    assert.throws(
      () =>
        validateAndBuildQuestionResult(validatedQ, {
          status: "skipped",
        }),
      (err) => err instanceof PopupContractError && err.code === "skip_not_allowed",
    );

    assert.throws(
      () =>
        validateAndBuildQuestionResult(validatedQ, {
          status: "submitted",
          selected_option_id: "__other__",
          other_text: "Remix",
        }),
      (err) => err instanceof PopupContractError && err.code === "other_not_allowed",
    );

    // Valid submission derives selected_value exclusively from server stored option.value
    const validRes = validateAndBuildQuestionResult(validatedQ, {
      status: "submitted",
      selected_option_id: "opt-vite",
      result: { selected_value: "spoofed_value_ignored" },
    });
    assert.deepEqual(validRes, {
      request_id: "q-contract-1",
      status: "submitted",
      selected_option_id: "opt-vite",
      selected_value: "react_vite",
    });
  } finally {
    await cleanupUserData(user.id);
  }
});

test("Section 9: Visual Preview Integrity accepts genuine PNG, workspace assets & HTML previews, and rejects broken/stock/placeholder/duplicate assets", async () => {
  const { user } = await createTempTestUser();
  const projectId = `proj-vis-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(user.id, projectId);

  const pngBlue = makeTestPng(64, 64, [37, 99, 235, 255]);
  const pngGreen = makeTestPng(72, 72, [16, 185, 129, 255]);
  const pngTiny1x1 = makeTestPng(1, 1, [255, 255, 255, 255]);

  mkdirSync(path.join(rootDir, "public"), { recursive: true });
  writeFileSync(path.join(rootDir, "public", "hero-dashboard.png"), pngGreen);

  // Local test asset HTTP server
  const assetServer = http.createServer((req, res) => {
    if (req.url === "/assets/checkout-screen.png") {
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(pngBlue);
      return;
    }
    if (req.url === "/assets/tiny-pixel.png") {
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(pngTiny1x1);
      return;
    }
    if (req.url === "/assets/not-an-image") {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<html><body>Hello</body></html>");
      return;
    }
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found");
  });
  await new Promise((resolve) => assetServer.listen(0, "127.0.0.1", resolve));
  const assetBase = `http://127.0.0.1:${assetServer.address().port}`;
  setVisualPreviewAssetFetchForTest({ fetchFn: fetch, allowLoopback: true });

  try {
    const valid = await validateVisualDemoPopupInput(
      {
        request_id: "vis-valid-1",
        title: "Choose checkout layout",
        description: "Compare verified previews generated from your project.",
        previews: [
          {
            id: "card-remote",
            title: "Checkout Screen",
            description: "Stripe-ready checkout screen preview",
            image_url: `${assetBase}/assets/checkout-screen.png`,
          },
          {
            id: "card-project",
            title: "Hero Dashboard",
            description: "Workspace dashboard design asset",
            asset_ref: "public/hero-dashboard.png",
          },
          {
            id: "card-html",
            title: "Compact Pricing Card",
            description: "Rendered HTML/CSS pricing table preview",
            html_preview: {
              html: '<div class="card"><h3>Pro Plan</h3><p>$19/mo</p><script>alert(1)</script></div>',
              css: ".card { padding: 12px; }</style><script>alert(2)</script>",
            },
          },
        ],
      },
      { userId: user.id, projectId },
    );

    assert.equal(valid.previews.length, 3);
    assert.equal(valid.previews[0].asset_kind, "verified_url");
    assert.equal(valid.previews[1].asset_kind, "project_asset");
    assert.equal(valid.previews[2].asset_kind, "html_preview");
    assert.doesNotMatch(valid.previews[2].html_preview.html, /<script/i, "HTML preview must strip scripts");
    assert.doesNotMatch(valid.previews[2].html_preview.css || "", /<\/style/i, "CSS preview must strip closing style breakout");

    // Reject broken URL (404)
    await assert.rejects(
      () =>
        validateVisualDemoPopupInput(
          {
            request_id: "vis-broken",
            title: "Broken preview",
            description: "Check error handling",
            previews: [
              {
                id: "broken-1",
                title: "Broken asset",
                description: "Should fail cleanly",
                image_url: `${assetBase}/assets/does-not-exist.png`,
              },
            ],
          },
          { userId: user.id, projectId },
        ),
      (err) => err instanceof PopupContractError && err.code === "broken_preview_url",
    );

    // Reject stock/placeholder domains
    await assert.rejects(
      () =>
        validateVisualDemoPopupInput(
          {
            request_id: "vis-stock",
            title: "Stock preview",
            description: "Reject stock sites",
            previews: [
              {
                id: "stock-1",
                title: "Pricing screen",
                description: "Pricing tier layout",
                image_url: "https://images.unsplash.com/photo-12345",
              },
            ],
          },
          { userId: user.id, projectId },
        ),
      (err) => err instanceof PopupContractError && err.code === "disallowed_placeholder_asset",
    );

    // Reject tiny 1x1 spacer PNG
    await assert.rejects(
      () =>
        validateVisualDemoPopupInput(
          {
            request_id: "vis-1x1",
            title: "1x1 spacer",
            description: "Reject tiny images",
            previews: [
              {
                id: "tiny-1",
                title: "App screen",
                description: "Real screen preview",
                image_url: `${assetBase}/assets/tiny-pixel.png`,
              },
            ],
          },
          { userId: user.id, projectId },
        ),
      (err) => err instanceof PopupContractError && err.code === "fabricated_preview_asset",
    );

    // Reject missing workspace project asset
    await assert.rejects(
      () =>
        validateVisualDemoPopupInput(
          {
            request_id: "vis-missing-file",
            title: "Missing local asset",
            description: "Missing file should fail cleanly",
            previews: [
              {
                id: "missing-1",
                title: "Missing asset",
                description: "Non-existent workspace screenshot",
                asset_ref: "public/missing-screen.png",
              },
            ],
          },
          { userId: user.id, projectId },
        ),
      (err) => err instanceof PopupContractError && err.code === "missing_preview_asset",
    );

    // Reject duplicate asset hash reused across multiple preview cards
    await assert.rejects(
      () =>
        validateVisualDemoPopupInput(
          {
            request_id: "vis-dup-hash",
            title: "Duplicate asset check",
            description: "Two cards cannot share identical image bytes",
            previews: [
              {
                id: "dup-a",
                title: "Variant A",
                description: "First card",
                screenshot_base64: pngBlue.toString("base64"),
              },
              {
                id: "dup-b",
                title: "Variant B",
                description: "Second card reusing first image",
                screenshot_base64: pngBlue.toString("base64"),
              },
            ],
          },
          { userId: user.id, projectId },
        ),
      (err) => err instanceof PopupContractError && err.code === "duplicate_preview_asset",
    );

    // Reject untrusted selected_preview_id on visual demo output
    assert.throws(
      () =>
        validateAndBuildVisualDemoResult(valid, {
          status: "submitted",
          selected_preview_id: "nonexistent-card",
        }),
      (err) => err instanceof PopupContractError && err.code === "invalid_preview_id",
    );
  } finally {
    setVisualPreviewAssetFetchForTest({ fetchFn: null, allowLoopback: false });
    assetServer.closeAllConnections?.();
    await new Promise((resolve) => assetServer.close(() => resolve()));
    await cleanupUserData(user.id);
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Sections 8 & 11: Exactly-once duplicate submission protection, cross-user request ID block, reconnect recovery & task delivery", async () => {
  const { user: userA, sessionToken: tokenA } = await createTempTestUser();
  const { user: userB, sessionToken: tokenB } = await createTempTestUser();
  const projectA = `proj-idem-a-${randomUUID().slice(0, 6)}`;
  const projectB = `proj-idem-b-${randomUUID().slice(0, 6)}`;
  const rootA = await ensureWorkspace(userA.id, projectA);
  const rootB = await ensureWorkspace(userB.id, projectB);
  const server = await startTestHttpServer();

  try {
    const reqId = `q-idem-${randomUUID().slice(0, 8)}`;
    let turnCount = 0;
    const capturedResumeContents = [];

    const stubClientA = {
      async generateTurn({ contents }) {
        turnCount += 1;
        if (turnCount === 1) {
          return {
            content: {
              role: "model",
              parts: [
                {
                  functionCall: {
                    name: "question_popup",
                    args: {
                      request_id: reqId,
                      question: "Choose deployment region",
                      explanation: "Select primary region for your API deployment.",
                      options: [
                        { id: "us-east", label: "US East (Virginia)", value: "us-east-1" },
                        { id: "eu-west", label: "EU West (Dublin)", value: "eu-west-1" },
                      ],
                      allow_other: true,
                      allow_skip: true,
                      selection_mode: "single",
                    },
                  },
                },
              ],
            },
            usage: { inputTokens: 80, outputTokens: 25, totalTokens: 105 },
          };
        }
        capturedResumeContents.push(contents);
        return {
          content: {
            role: "model",
            parts: [{ text: "Deploying to eu-west-1 as selected." }],
          },
          usage: { inputTokens: 100, outputTokens: 16, totalTokens: 116 },
        };
      },
    };

    const sessionAStart = await startErenSession({
      ownerId: userA.id,
      projectId: projectA,
      conversationId: `conv-idem-${randomUUID().slice(0, 6)}`,
      task: "Deploy my API service",
      model: "gemini-2.5-flash",
      modelClient: stubClientA,
      skipRateLimit: true,
    });
    const waitingA = await sessionAStart.completionPromise;
    assert.equal(waitingA.status, "waiting_for_user");
    assert.equal(waitingA.pendingPopup?.popupType, "question_popup");
    assert.equal(waitingA.pendingPopup?.requestId, reqId);
    assert.equal(turnCount, 1);

    // Duplicate request_id tool invocation must be rejected while active/persisted
    const dupToolRes = await executeErenToolCall({
      session: {
        ...waitingA,
        ownerId: userA.id,
        projectId: projectA,
      },
      readSet: new Set(),
      toolName: "question_popup",
      args: {
        request_id: reqId,
        question: "Duplicate request id",
        explanation: "Should fail",
        options: [{ id: "a", label: "A", value: "a" }],
        allow_other: false,
        allow_skip: false,
        selection_mode: "single",
      },
    });
    assert.equal(dupToolRes.ok, false);
    assert.match(String(dupToolRes.result?.error || ""), /already exists/i);

    // Reconnection recovery via GET /api/eren/sessions/:sessionId, /trace, & GET /api/eren/popups/:requestId
    const reconnectSessionRes = await fetch(
      `${server.baseUrl}/api/eren/sessions/${encodeURIComponent(waitingA.id)}`,
      { headers: { Cookie: `${SESSION_COOKIE}=${tokenA}` } },
    );
    assert.equal(reconnectSessionRes.status, 200);
    const reconnectSessionJson = await reconnectSessionRes.json();
    assert.equal(reconnectSessionJson.session?.pendingPopup?.requestId, reqId);
    assert.equal(reconnectSessionJson.session?.pendingPopup?.questionPayload?.options?.length, 2);

    const reconnectTraceRes = await fetch(
      `${server.baseUrl}/api/eren/sessions/${encodeURIComponent(waitingA.id)}/trace`,
      { headers: { Cookie: `${SESSION_COOKIE}=${tokenA}` } },
    );
    assert.equal(reconnectTraceRes.status, 200);
    const reconnectTraceJson = await reconnectTraceRes.json();
    assert.equal(reconnectTraceJson.pendingPopup?.requestId, reqId);
    assert.equal(reconnectTraceJson.pendingPopup?.questionPayload?.options?.length, 2);

    const popupGetA = await fetch(
      `${server.baseUrl}/api/eren/popups/${encodeURIComponent(reqId)}`,
      { headers: { Cookie: `${SESSION_COOKIE}=${tokenA}` } },
    );
    assert.equal(popupGetA.status, 200);
    const popupGetAJson = await popupGetA.json();
    assert.equal(popupGetAJson.pending, true);
    assert.equal(popupGetAJson.requestId, reqId);

    // Cross-user access checks: User B gets 403 on GET /api/eren/popups/:requestId
    const popupGetB = await fetch(
      `${server.baseUrl}/api/eren/popups/${encodeURIComponent(reqId)}`,
      { headers: { Cookie: `${SESSION_COOKIE}=${tokenB}` } },
    );
    assert.equal(popupGetB.status, 403, "User B must not inspect User A's popup request");

    const originalPopupId = waitingA.pendingPopup.popupId;

    // Cross-user submission check: User B starts own session and tries passing User A's reqId
    const sessionBStart = await startErenSession({
      ownerId: userB.id,
      projectId: projectB,
      task: "Hello",
      model: "gemini-2.5-flash",
      modelClient: {
        async generateTurn() {
          return { content: { role: "model", parts: [{ text: "Hi User B" }] }, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
        },
      },
      skipRateLimit: true,
    });
    const sessionB = await sessionBStart.completionPromise;
    const crossResolveRes = await fetch(
      `${server.baseUrl}/api/eren/sessions/${encodeURIComponent(sessionB.id)}/popup-resolve`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: `${SESSION_COOKIE}=${tokenB}`,
        },
        body: JSON.stringify({
          requestId: reqId,
          popupId: originalPopupId,
          popupType: "question_popup",
          status: "submitted",
          selected_option_id: "eu-west",
        }),
      },
    );
    assert.equal(crossResolveRes.status, 403, "User B cannot resolve User A's popup request ID");

    // Also test direct service call concurrent duplicate submission (exactly-once execution)
    const [r1, r2] = await Promise.all([
      resolveErenSessionPopup({
        ownerId: userA.id,
        sessionId: waitingA.id,
        resolution: {
          requestId: reqId,
          popupId: originalPopupId,
          popupType: "question_popup",
          status: "submitted",
          selected_option_id: "eu-west",
        },
        modelClient: stubClientA,
      }),
      resolveErenSessionPopup({
        ownerId: userA.id,
        sessionId: waitingA.id,
        resolution: {
          requestId: reqId,
          popupId: originalPopupId,
          popupType: "question_popup",
          status: "submitted",
          selected_option_id: "eu-west",
        },
        modelClient: stubClientA,
      }),
    ]);

    const finalSessionA = await (r1.completionPromise ?? r2.completionPromise);
    assert.equal(finalSessionA.status, "completed");
    assert.equal(turnCount, 2, "Duplicate concurrent submission MUST NOT execute the resumed model turn twice");
    assert.ok(r1.duplicate || r2.duplicate, "One of the concurrent submissions must be marked duplicate");
    assert.equal(capturedResumeContents.length, 1);

    const joinedResume = JSON.stringify(capturedResumeContents[0]);
    assert.match(joinedResume, /"name":"question_popup"/);
    assert.match(joinedResume, /"selected_option_id":"eu-west"/);
    assert.match(joinedResume, /"selected_value":"eu-west-1"/);

    // Reconnect / replay after resolution via HTTP with SAME payload returns idempotent duplicate without re-running
    const replayHttp = await fetch(
      `${server.baseUrl}/api/eren/sessions/${encodeURIComponent(waitingA.id)}/popup-resolve`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: `${SESSION_COOKIE}=${tokenA}`,
        },
        body: JSON.stringify({
          requestId: reqId,
          popupId: originalPopupId,
          popupType: "question_popup",
          status: "submitted",
          selected_option_id: "eu-west",
        }),
      },
    );
    assert.equal(replayHttp.status, 200);
    const replayJson = await replayHttp.json();
    assert.equal(replayJson.duplicate, true);
    assert.equal(replayJson.alreadyResolved, true);
    assert.equal(replayJson.executionCount, 1);
    assert.equal(turnCount, 2, "Replay after reconnect must NOT increment model execution count");

    // Reconnect HTTP with DIFFERENT conflicting answer returns 409 popup_already_resolved
    const conflictHttp = await fetch(
      `${server.baseUrl}/api/eren/sessions/${encodeURIComponent(waitingA.id)}/popup-resolve`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: `${SESSION_COOKIE}=${tokenA}`,
        },
        body: JSON.stringify({
          requestId: reqId,
          popupId: originalPopupId,
          popupType: "question_popup",
          status: "submitted",
          selected_option_id: "us-east",
        }),
      },
    );
    assert.equal(conflictHttp.status, 409);

    const persisted = await getPopupRequestRecord(reqId);
    assert.equal(persisted?.status, "submitted");
    assert.equal(persisted?.executionCount, 1);

    const popupAfterReconnect = await fetch(
      `${server.baseUrl}/api/eren/popups/${encodeURIComponent(reqId)}`,
      { headers: { Cookie: `${SESSION_COOKIE}=${tokenA}` } },
    );
    assert.equal(popupAfterReconnect.status, 200);
    const popupAfterJson = await popupAfterReconnect.json();
    assert.equal(popupAfterJson.status, "submitted");
    assert.equal(popupAfterJson.pending, false);
    assert.equal(popupAfterJson.executionCount, 1);
    assert.equal(popupAfterJson.pendingPopup, null);
  } finally {
    await server.close();
    await cleanupUserData(userA.id);
    await cleanupUserData(userB.id);
    rmSync(rootA, { recursive: true, force: true });
    rmSync(rootB, { recursive: true, force: true });
  }
});

test("Section 11: Expired popup cannot submit an answer & sequential popup invocations have zero stale state", async () => {
  const { user, sessionToken } = await createTempTestUser();
  const projectId = `proj-seq-exp-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(user.id, projectId);
  const server = await startTestHttpServer();

  const pngA = makeTestPng(64, 64, [220, 38, 38, 255]);
  const pngB = makeTestPng(64, 64, [22, 163, 74, 255]);

  try {
    // 1. Expired popup rejection test
    const expReqId = `q-exp-${randomUUID().slice(0, 8)}`;
    const expStart = await startErenSession({
      ownerId: user.id,
      projectId,
      task: "Expire test",
      model: "gemini-2.5-flash",
      modelClient: {
        async generateTurn() {
          return {
            content: {
              role: "model",
              parts: [
                {
                  functionCall: {
                    name: "question_popup",
                    args: {
                      request_id: expReqId,
                      question: "Short-lived choice",
                      explanation: "Expires quickly",
                      options: [{ id: "only", label: "Only Option", value: "only" }],
                      allow_other: false,
                      allow_skip: false,
                      selection_mode: "single",
                      expires_in_ms: 80,
                    },
                  },
                },
              ],
            },
            usage: { inputTokens: 30, outputTokens: 15, totalTokens: 45 },
          };
        },
      },
      skipRateLimit: true,
    });
    const expWaiting = await expStart.completionPromise;
    assert.equal(expWaiting.status, "waiting_for_user");

    await new Promise((r) => setTimeout(r, 130));

    const expHttpRes = await fetch(
      `${server.baseUrl}/api/eren/sessions/${encodeURIComponent(expWaiting.id)}/popup-resolve`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: `${SESSION_COOKIE}=${sessionToken}`,
        },
        body: JSON.stringify({
          requestId: expReqId,
          popupId: expWaiting.pendingPopup.popupId,
          popupType: "question_popup",
          status: "submitted",
          selected_option_id: "only",
        }),
      },
    );
    assert.equal(expHttpRes.status, 409, "Expired popup must fail with 409");
    const expJson = await expHttpRes.json();
    assert.equal(expJson.code, "popup_expired");
    const expRecord = await getPopupRequestRecord(expReqId);
    assert.equal(expRecord?.status, "expired");

    // 2. Sequential popup invocations in one active session: question_popup -> visual_demo_popup -> completed
    const seqQId = `q-seq-${randomUUID().slice(0, 8)}`;
    const seqVId = `v-seq-${randomUUID().slice(0, 8)}`;
    let seqTurn = 0;

    const seqClient = {
      async generateTurn({ contents }) {
        seqTurn += 1;
        if (seqTurn === 1) {
          return {
            content: {
              role: "model",
              parts: [
                {
                  functionCall: {
                    name: "question_popup",
                    args: {
                      request_id: seqQId,
                      question: "Pick features to include",
                      explanation: "Choose one or more modules.",
                      options: [
                        { id: "auth", label: "Auth", value: "auth_module" },
                        { id: "billing", label: "Billing", value: "billing_module" },
                      ],
                      allow_other: true,
                      allow_skip: false,
                      selection_mode: "multiple",
                    },
                  },
                },
              ],
            },
            usage: { inputTokens: 40, outputTokens: 20, totalTokens: 60 },
          };
        }
        if (seqTurn === 2) {
          // Assert question_popup response arrived cleanly, now invoke visual_demo_popup next!
          const textified = JSON.stringify(contents);
          assert.match(textified, /"auth_module"/);
          assert.match(textified, /"billing_module"/);
          return {
            content: {
              role: "model",
              parts: [
                {
                  functionCall: {
                    name: "visual_demo_popup",
                    args: {
                      request_id: seqVId,
                      title: "Select theme preview",
                      description: "Pick the visual theme preview for your app.",
                      previews: [
                        {
                          id: "crimson",
                          title: "Crimson Studio",
                          description: "Bold red accent layout",
                          screenshot_base64: pngA.toString("base64"),
                        },
                        {
                          id: "emerald",
                          title: "Emerald Studio",
                          description: "Calm green accent layout",
                          screenshot_base64: pngB.toString("base64"),
                        },
                      ],
                    },
                  },
                },
              ],
            },
            usage: { inputTokens: 60, outputTokens: 25, totalTokens: 85 },
          };
        }
        const textified = JSON.stringify(contents);
        assert.match(textified, /"selected_preview_id":"emerald"/);
        return {
          content: {
            role: "model",
            parts: [{ text: "Built app with Auth, Billing, and Emerald Studio layout." }],
          },
          usage: { inputTokens: 80, outputTokens: 18, totalTokens: 98 },
        };
      },
    };

    const seqStart = await startErenSession({
      ownerId: user.id,
      projectId,
      task: "Scaffold app interactively",
      model: "gemini-2.5-flash",
      modelClient: seqClient,
      skipRateLimit: true,
    });

    const step1 = await seqStart.completionPromise;
    assert.equal(step1.status, "waiting_for_user");
    assert.equal(step1.pendingPopup?.popupType, "question_popup");
    assert.equal(step1.pendingPopup?.requestId, seqQId);
    assert.equal(step1.pendingPopup?.visualDemoPayload, undefined);

    // Submit multiple selection for step 1
    const res1 = await resolveErenSessionPopup({
      ownerId: user.id,
      sessionId: step1.id,
      resolution: {
        requestId: seqQId,
        popupId: step1.pendingPopup.popupId,
        popupType: "question_popup",
        status: "submitted",
        selected_option_ids: ["auth", "billing"],
      },
      modelClient: seqClient,
    });
    const step2 = await res1.completionPromise;

    assert.equal(step2.status, "waiting_for_user");
    assert.equal(step2.pendingPopup?.popupType, "visual_demo_popup");
    assert.equal(step2.pendingPopup?.requestId, seqVId);
    assert.equal(step2.pendingPopup?.questionPayload, undefined, "Stale questionPayload must not leak into second popup");
    assert.equal(step2.pendingPopup?.visualDemoPayload?.previews.length, 2);

    // Submit preview choice for step 2
    const res2 = await resolveErenSessionPopup({
      ownerId: user.id,
      sessionId: step2.id,
      resolution: {
        requestId: seqVId,
        popupId: step2.pendingPopup.popupId,
        popupType: "visual_demo_popup",
        status: "submitted",
        selected_preview_id: "emerald",
      },
      modelClient: seqClient,
    });
    const finalSeq = await res2.completionPromise;
    assert.equal(finalSeq.status, "completed");
    assert.equal(finalSeq.pendingPopup, undefined);
    assert.equal(seqTurn, 3);
    assert.match(finalSeq.summary || "", /Emerald Studio layout/);
  } finally {
    await server.close();
    await cleanupUserData(user.id);
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("5. Optional question_popup explanation & intelligent invocation system prompt policy", async () => {
  const noExplain = validateQuestionPopupInput({
    request_id: "q-no-explain-1",
    question: "Which state management library should we use?",
    options: [
      { id: "zustand", label: "Zustand", value: "zustand" },
      { id: "redux", label: "Redux Toolkit", value: "redux_toolkit" },
      { id: "jotai", label: "Jotai", value: "jotai" },
      { id: "context", label: "React Context", value: "react_context" },
    ],
  });
  assert.equal(noExplain.explanation, "");
  assert.equal(noExplain.options.length, 4);

  const fullPrompt = getErenSystemPrompt("gemini-2.5-flash");
  assert.match(fullPrompt, /question_popup/);
  assert.match(fullPrompt, /visual_demo_popup/);
  assert.match(fullPrompt, /NEVER invoke popups for/i);
  assert.match(fullPrompt, /NEVER open multiple popups simultaneously/i);
  assert.match(fullPrompt, /Unlimited Across Turns/i);

  const gemmaPrompt = getErenSystemPrompt("gemma-4-31b-it");
  assert.match(gemmaPrompt, /question_popup/);
  assert.match(gemmaPrompt, /visual_demo_popup/);

  const qDecl = getErenFunctionDeclarations().find((d) => d.name === "question_popup");
  assert.ok(qDecl);
  assert.deepEqual(qDecl.parameters.required, ["question", "options"]);
});

test("6. Runtime enforcement: single popup per turn/conversation, no repeat of skipped/cancelled popups, unlimited new decisions", async () => {
  const { user } = await createTempTestUser();
  const projectId = `proj-policy-${randomUUID().slice(0, 8)}`;
  const rootDir = await ensureWorkspace(user.id, projectId);
  const pngA = makeTestPng(64, 48, [20, 90, 200, 255]);
  const pngB = makeTestPng(64, 48, [220, 70, 90, 255]);
  const pngC = makeTestPng(64, 48, [40, 180, 120, 255]);
  const pngD = makeTestPng(64, 48, [240, 180, 50, 255]);

  try {
    // A. Simultaneous two popup calls in one batch -> only first opens, second is rejected cleanly
    const simQId = `q-sim-${randomUUID().slice(0, 8)}`;
    const simVId = `v-sim-${randomUUID().slice(0, 8)}`;
    let simTurn = 0;

    const simultaneousClient = {
      async generateTurn({ contents }) {
        simTurn += 1;
        if (simTurn === 1) {
          return {
            content: {
              role: "model",
              parts: [
                {
                  functionCall: {
                    name: "question_popup",
                    args: {
                      request_id: simQId,
                      question: "Choose app database",
                      options: [
                        { id: "pg", label: "PostgreSQL", value: "postgres" },
                        { id: "sqlite", label: "SQLite", value: "sqlite" },
                        { id: "mysql", label: "MySQL", value: "mysql" },
                        { id: "mongo", label: "MongoDB", value: "mongodb" },
                      ],
                      allow_skip: true,
                    },
                  },
                },
                {
                  functionCall: {
                    name: "visual_demo_popup",
                    args: {
                      request_id: simVId,
                      title: "Simultaneous visual picker",
                      description: "Should be blocked while first popup is opening",
                      previews: [
                        { id: "a", title: "A", description: "Theme A", screenshot_base64: pngA.toString("base64") },
                        { id: "b", title: "B", description: "Theme B", screenshot_base64: pngB.toString("base64") },
                      ],
                    },
                  },
                },
              ],
            },
            usage: { inputTokens: 40, outputTokens: 20, totalTokens: 60 },
          };
        }
        const serialized = JSON.stringify(contents);
        assert.match(serialized, /concurrent_popup_not_allowed/);
        assert.match(serialized, /"selected_value":"postgres"/);
        return {
          content: {
            role: "model",
            parts: [{ text: "Confirmed PostgreSQL and respected single-popup limit." }],
          },
          usage: { inputTokens: 60, outputTokens: 15, totalTokens: 75 },
        };
      },
    };

    const simStart = await startErenSession({
      ownerId: user.id,
      projectId,
      task: "Set up backend database and UI theme",
      model: "gemini-2.5-flash",
      modelClient: simultaneousClient,
      skipRateLimit: true,
    });
    const simWaiting = await simStart.completionPromise;
    assert.equal(simWaiting.status, "waiting_for_user");
    assert.equal(simWaiting.pendingPopup?.requestId, simQId);
    assert.equal(await getPopupRequestRecord(simVId), null, "Second simultaneous popup must never be registered");

    const simResolved = await resolveErenSessionPopup({
      ownerId: user.id,
      sessionId: simWaiting.id,
      resolution: {
        requestId: simQId,
        popupId: simWaiting.pendingPopup.popupId,
        popupType: "question_popup",
        status: "submitted",
        selected_option_id: "pg",
      },
      modelClient: simultaneousClient,
    });
    const simFinal = await simResolved.completionPromise;
    assert.equal(simFinal.status, "completed");

    // B. Skip/cancel repeat suppression + unlimited future new decisions across turns
    const convId = `conv-policy-${randomUUID().slice(0, 8)}`;
    const skipQ1 = `q-skip1-${randomUUID().slice(0, 8)}`;
    const repeatQ1 = `q-skip-dup-${randomUUID().slice(0, 8)}`;
    const newQ2 = `q-new2-${randomUUID().slice(0, 8)}`;
    const newV3 = `v-new3-${randomUUID().slice(0, 8)}`;
    let skipTurn = 0;

    const repeatGuardClient = {
      async generateTurn({ contents }) {
        skipTurn += 1;
        if (skipTurn === 1) {
          return {
            content: {
              role: "model",
              parts: [
                {
                  functionCall: {
                    name: "question_popup",
                    args: {
                      request_id: skipQ1,
                      question: "Pick analytics provider",
                      options: [
                        { id: "ph", label: "PostHog", value: "posthog" },
                        { id: "pl", label: "Plausible", value: "plausible" },
                        { id: "ga", label: "Google Analytics", value: "ga4" },
                        { id: "none", label: "No Analytics", value: "none" },
                      ],
                      allow_skip: true,
                    },
                  },
                },
              ],
            },
            usage: { inputTokens: 30, outputTokens: 15, totalTokens: 45 },
          };
        }
        if (skipTurn === 2) {
          // Try repeating the exact same skipped question with a new request_id -> must be rejected by tool handler!
          return {
            content: {
              role: "model",
              parts: [
                {
                  functionCall: {
                    name: "question_popup",
                    args: {
                      request_id: repeatQ1,
                      question: "Pick analytics provider",
                      options: [
                        { id: "ph", label: "PostHog", value: "posthog" },
                        { id: "pl", label: "Plausible", value: "plausible" },
                        { id: "ga", label: "Google Analytics", value: "ga4" },
                        { id: "none", label: "No Analytics", value: "none" },
                      ],
                      allow_skip: true,
                    },
                  },
                },
              ],
            },
            usage: { inputTokens: 40, outputTokens: 15, totalTokens: 55 },
          };
        }
        if (skipTurn === 3) {
          // Verify repeat was rejected, then ask a GENUINELY DIFFERENT question!
          const serialized = JSON.stringify(contents);
          assert.match(serialized, /popup_previously_dismissed/);
          return {
            content: {
              role: "model",
              parts: [
                {
                  functionCall: {
                    name: "question_popup",
                    args: {
                      request_id: newQ2,
                      question: "Pick deployment target",
                      options: [
                        { id: "fly", label: "Fly.io", value: "fly" },
                        { id: "render", label: "Render", value: "render" },
                        { id: "cloudrun", label: "Cloud Run", value: "cloud_run" },
                        { id: "docker", label: "Self-hosted Docker", value: "docker" },
                      ],
                      allow_skip: false,
                    },
                  },
                },
              ],
            },
            usage: { inputTokens: 50, outputTokens: 15, totalTokens: 65 },
          };
        }
        if (skipTurn === 4) {
          return {
            content: {
              role: "model",
              parts: [
                {
                  functionCall: {
                    name: "visual_demo_popup",
                    args: {
                      request_id: newV3,
                      title: "Select hero showcase design",
                      description: "Compare four verified landing concepts.",
                      previews: [
                        { id: "v1", title: "Minimal Grid", description: "Clean grid card layout", screenshot_base64: pngA.toString("base64") },
                        { id: "v2", title: "Split Hero", description: "Two-column split layout", screenshot_base64: pngB.toString("base64") },
                        { id: "v3", title: "Editorial Focus", description: "Typography-led showcase", screenshot_base64: pngC.toString("base64") },
                        { id: "v4", title: "Product Spotlight", description: "Interactive card showcase", screenshot_base64: pngD.toString("base64") },
                      ],
                    },
                  },
                },
              ],
            },
            usage: { inputTokens: 60, outputTokens: 20, totalTokens: 80 },
          };
        }
        const serialized = JSON.stringify(contents);
        assert.match(serialized, /"selected_preview_id":"v3"/);
        return {
          content: {
            role: "model",
            parts: [{ text: "Skipped analytics, deployed on Cloud Run with Editorial Focus visual direction." }],
          },
          usage: { inputTokens: 70, outputTokens: 15, totalTokens: 85 },
        };
      },
    };

    const s1 = await startErenSession({
      ownerId: user.id,
      projectId,
      conversationId: convId,
      turnOrder: 1,
      task: "Build and deploy marketing site",
      model: "gemini-2.5-flash",
      modelClient: repeatGuardClient,
      skipRateLimit: true,
    });
    const w1 = await s1.completionPromise;
    assert.equal(w1.status, "waiting_for_user");
    assert.equal(w1.pendingPopup?.requestId, skipQ1);

    // User clicks Skip on question 1 -> model tries repeating question 1 -> blocked -> model asks genuinely new question 2
    const r1 = await resolveErenSessionPopup({
      ownerId: user.id,
      sessionId: w1.id,
      resolution: {
        requestId: skipQ1,
        popupId: w1.pendingPopup.popupId,
        popupType: "question_popup",
        status: "skipped",
      },
      modelClient: repeatGuardClient,
    });
    const w2 = await r1.completionPromise;
    assert.equal(w2.status, "waiting_for_user");
    assert.equal(w2.pendingPopup?.requestId, newQ2, "Different follow-up question must open after repeat was blocked");
    assert.equal(await getPopupRequestRecord(repeatQ1), null);

    // User answers question 2 -> model opens 3rd popup (visual_demo_popup) in same session -> proves >1 popup per conversation
    const r2 = await resolveErenSessionPopup({
      ownerId: user.id,
      sessionId: w2.id,
      resolution: {
        requestId: newQ2,
        popupId: w2.pendingPopup.popupId,
        popupType: "question_popup",
        status: "submitted",
        selected_option_id: "cloudrun",
      },
      modelClient: repeatGuardClient,
    });
    const w3 = await r2.completionPromise;
    assert.equal(w3.status, "waiting_for_user");
    assert.equal(w3.pendingPopup?.requestId, newV3);
    assert.equal(w3.pendingPopup?.visualDemoPayload?.previews.length, 4);

    // User selects preview v3 -> session completes
    const r3 = await resolveErenSessionPopup({
      ownerId: user.id,
      sessionId: w3.id,
      resolution: {
        requestId: newV3,
        popupId: w3.pendingPopup.popupId,
        popupType: "visual_demo_popup",
        status: "submitted",
        selected_preview_id: "v3",
      },
      modelClient: repeatGuardClient,
    });
    const finalTurn = await r3.completionPromise;
    assert.equal(finalTurn.status, "completed");
    assert.match(finalTurn.summary || "", /Editorial Focus/);

    // Next turn in same conversation inherits dismissedPopupKeys so skipped analytics popup is still suppressed
    const followUp = await startErenSession({
      ownerId: user.id,
      projectId,
      conversationId: convId,
      turnOrder: 2,
      task: "Refine analytics settings",
      model: "gemini-2.5-flash",
      modelClient: {
        async generateTurn({ contents }) {
          if (JSON.stringify(contents).includes("popup_previously_dismissed")) {
            return {
              content: { role: "model", parts: [{ text: "Respected prior analytics skip." }] },
              usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
            };
          }
          return {
            content: {
              role: "model",
              parts: [
                {
                  functionCall: {
                    name: "question_popup",
                    args: {
                      request_id: `q-follow-${randomUUID().slice(0, 8)}`,
                      question: "Pick analytics provider",
                      options: [
                        { id: "ph", label: "PostHog", value: "posthog" },
                        { id: "pl", label: "Plausible", value: "plausible" },
                        { id: "ga", label: "Google Analytics", value: "ga4" },
                        { id: "none", label: "No Analytics", value: "none" },
                      ],
                    },
                  },
                },
              ],
            },
            usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
          };
        },
      },
      skipRateLimit: true,
    });
    const followDone = await followUp.completionPromise;
    assert.equal(followDone.status, "completed");
    assert.match(followDone.summary || "", /Respected prior analytics skip/);
  } finally {
    await cleanupUserData(user.id);
    rmSync(rootDir, { recursive: true, force: true });
  }
});

