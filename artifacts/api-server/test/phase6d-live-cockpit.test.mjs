import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import cookieParser from "cookie-parser";
import express from "express";
import WebSocket from "ws";

process.env.KEY_VAULT_MASTER_KEY =
  process.env.KEY_VAULT_MASTER_KEY || Buffer.alloc(32, 13).toString("base64");

import {
  CloudBrowserSessionManager,
  VisionModelRequiredError,
  assessCanvasCompatibility,
  assertModelSupportsPayloadImages,
  createLiveStreamWebSocketUpgradeHandler,
  resolveCloudBrowserChromium,
  selectVisionCapableModel,
} from "../test-dist/cloud-browser.mjs";
import { createCloudBrowserRouter } from "../test-dist/cloud-browser-routes.mjs";
import {
  createMobileAutonomyTask,
  getMobileAutonomyTaskDetail,
  pauseMobileAutonomyTask,
  resumeMobileAutonomyTask,
} from "../test-dist/mobile-autonomy.mjs";
import { default as mobileAutonomyRouter } from "../test-dist/mobile-autonomy-routes.mjs";
import {
  SESSION_COOKIE,
  createSession,
  getUserForSession,
  registerUser,
} from "../test-dist/auth-lib.mjs";
import { selectModelForTask } from "../test-dist/model-router.mjs";
import {
  mapDisplayToViewport,
  mapViewportToDisplay,
} from "../test-dist/live-screen-overlay.mjs";

const requireFromHere = createRequire(import.meta.url);
const TEST_MASTER_KEY = Buffer.alloc(32, 19);

async function startFixtureHttpServer() {
  const srv = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");

    if (reqUrl.pathname === "/long") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html>
<head><title>Long Interaction Fixture</title></head>
<body style="margin:0;padding:24px;height:2600px;font-family:sans-serif;background:#f8fafc;">
  <h1 id="heading">Fixture Landing Page</h1>
  <nav style="margin-bottom:16px;"><a href="/second">Go Second Page</a></nav>
  <label for="query-box">Search Query</label>
  <input id="query-box" placeholder="Type search text" style="display:block;width:280px;height:40px;margin:8px 0;" />
  <label for="secret-pin">API Token</label>
  <input id="secret-pin" type="password" placeholder="Secret pin" style="display:block;width:280px;height:40px;margin:8px 0;" />
  <button id="primary-btn" style="padding:10px 18px;" onclick="document.getElementById('click-status').textContent='Clicked Once'" ondblclick="document.getElementById('click-status').textContent='Double Clicked'" oncontextmenu="event.preventDefault();document.getElementById('click-status').textContent='Right Clicked'">Interactive Button</button>
  <button id="send-msg-btn" style="padding:10px 18px;margin-left:12px;" onclick="document.getElementById('send-status').textContent='Message Dispatched'">Send Message</button>
  <div id="click-status" style="margin-top:12px;font-weight:bold;">Initial</div>
  <div id="send-status" style="margin-top:8px;">Draft</div>
  <div id="drag-pad" style="margin-top:18px;width:320px;height:120px;border:2px dashed #64748b;display:flex;align-items:center;justify-content:center;">Drag Area</div>
  <script>
    const pad = document.getElementById('drag-pad');
    let dragging = false;
    pad.addEventListener('mousedown', () => { dragging = true; pad.textContent = 'Drag Started'; });
    window.addEventListener('mouseup', () => { if (dragging) { dragging = false; pad.textContent = 'Drag Completed'; } });
  </script>
</body>
</html>`);
      return;
    }

    if (reqUrl.pathname === "/second") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html>
<head><title>Second Navigation Fixture</title></head>
<body style="margin:0;padding:24px;font-family:sans-serif;background:#e0f2fe;">
  <h1>Second Page Active</h1>
  <p>History transition target.</p>
  <a href="/long">Back Home Link</a>
</body>
</html>`);
      return;
    }

    if (reqUrl.pathname === "/canvas-game") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html>
<head><title>HTML5 Canvas Game Fixture</title></head>
<body style="margin:0;padding:20px;background:#09090b;color:#f4f4f5;font-family:sans-serif;">
  <h1 style="margin:0 0 8px 0;font-size:18px;">Target Orbit Canvas Game</h1>
  <div id="game-hud" style="margin-bottom:8px;font-family:monospace;">Score: <span id="score">0</span> · X: <span id="tx">180</span></div>
  <canvas id="game-canvas" width="520" height="320" style="display:block;border:1px solid #3f3f46;background:#18181b;cursor:crosshair;"></canvas>
  <script>
    const canvas = document.getElementById('game-canvas');
    const ctx = canvas.getContext('2d');
    let targetX = 180;
    let targetY = 160;
    let score = 0;

    function draw() {
      ctx.fillStyle = '#0f172a';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.strokeStyle = '#1e293b';
      for (let x = 0; x < canvas.width; x += 40) {
        ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, canvas.height); ctx.stroke();
      }
      ctx.fillStyle = score > 0 ? '#10b981' : '#f59e0b';
      ctx.beginPath();
      ctx.arc(targetX, targetY, 36, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.font = 'bold 16px monospace';
      ctx.fillText('SCORE:' + score, 20, 32);
      document.getElementById('score').textContent = String(score);
      document.getElementById('tx').textContent = String(targetX);
    }

    canvas.addEventListener('click', (e) => {
      const rect = canvas.getBoundingClientRect();
      const cx = e.clientX - rect.left;
      const cy = e.clientY - rect.top;
      if (Math.hypot(cx - targetX, cy - targetY) <= 44) {
        score += 10;
        targetX = Math.min(460, targetX + 60);
        draw();
      }
    });

    window.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight') {
        targetX = Math.min(460, targetX + 35);
        score += 5;
        draw();
      }
    });

    draw();
  </script>
</body>
</html>`);
      return;
    }

    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end("<!doctype html><html><head><title>Default Fixture</title></head><body><h1>Fixture Root</h1></body></html>");
  });

  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  const port = srv.address().port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => srv.close(() => resolve())),
  };
}

function connectWs(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    const messages = [];
    ws.on("message", (raw) => {
      try {
        messages.push(JSON.parse(raw.toString()));
      } catch {
        // ignore
      }
    });
    ws.once("open", () => resolve({ ws, messages }));
    ws.once("unexpected-response", (_req, res) => {
      reject(Object.assign(new Error(`WS unexpected HTTP ${res.statusCode}`), { statusCode: res.statusCode }));
    });
    ws.once("error", (err) => reject(err));
  });
}

async function waitForMessage(messages, predicate, timeoutMs = 8_000, label = "message") {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const match = messages.find(predicate);
    if (match) return match;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for WebSocket ${label}`);
}

test("REAL + FIXTURE Phase 6D Live Visual Cockpit (all 18 criteria across 1440x900, 768x1024, 390x844 in real Chromium)", async (t) => {
  const chromiumCheck = resolveCloudBrowserChromium();
  if (!chromiumCheck.available || !chromiumCheck.executablePath || !chromiumCheck.playwrightModulePath) {
    t.skip(`Chromium unavailable: ${chromiumCheck.reason || "missing binary"}`);
    return;
  }

  const fixtureSrv = await startFixtureHttpServer();
  const manager = new CloudBrowserSessionManager({
    masterKeyOverride: TEST_MASTER_KEY,
    policyOptions: {
      allowedLocalOrigins: [fixtureSrv.baseUrl],
      encryptEvidence: true,
      evidenceMasterKeyOverride: TEST_MASTER_KEY,
      maxSessionsPerUser: 4,
      maxTabsPerSession: 4,
      maxActionsPerTask: 60,
    },
  });

  // Create Alice & Bob authenticated sessions in shared DB
  const alice = await registerUser(`p6d-alice-${randomUUID().slice(0, 8)}@example.test`, "TestPass!234");
  const aliceToken = await createSession(alice.id);
  const bob = await registerUser(`p6d-bob-${randomUUID().slice(0, 8)}@example.test`, "TestPass!234");
  const bobToken = await createSession(bob.id);

  // Build test Express + HTTP + WebSocket server also serving built Cosmic Agent SPA
  const cosmicPublicDir = path.resolve(import.meta.dirname, "../../cosmic-agent/dist/public");
  const hasBuiltUi = fs.existsSync(path.join(cosmicPublicDir, "index.html"));

  const app = express();
  app.use(cookieParser());
  app.use(express.json({ limit: "2mb" }));
  app.use("/api", async (req, _res, next) => {
    const cookieTok = req.cookies?.[SESSION_COOKIE];
    const headerTok = typeof req.headers["x-cosmic-session"] === "string" ? req.headers["x-cosmic-session"].trim() : "";
    const authHeader = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
    const bearerTok = authHeader.toLowerCase().startsWith("bearer ") ? authHeader.slice(7).trim() : "";
    const tok = cookieTok || headerTok || bearerTok;
    if (tok) {
      const user = await getUserForSession(tok);
      if (user) {
        req.authUser = user;
        req.authSessionId = tok;
      }
    }
    next();
  });
  app.get("/api/auth/me", (req, res) => {
    res.json({ user: req.authUser ?? null });
  });
  app.use("/api", createCloudBrowserRouter(manager));
  app.use("/api", mobileAutonomyRouter);

  if (hasBuiltUi) {
    app.use(express.static(cosmicPublicDir));
    app.get("/{*path}", (req, res, next) => {
      if (req.path.startsWith("/api")) {
        next();
        return;
      }
      res.sendFile(path.join(cosmicPublicDir, "index.html"));
    });
  }

  const httpServer = http.createServer(app);
  const handleUpgrade = createLiveStreamWebSocketUpgradeHandler(manager.liveStream);
  httpServer.on("upgrade", (req, socket, head) => {
    if (!handleUpgrade(req, socket, head)) {
      socket.destroy();
    }
  });
  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const apiPort = httpServer.address().port;
  const apiOrigin = `http://127.0.0.1:${apiPort}`;
  const wsOrigin = `ws://127.0.0.1:${apiPort}`;

  const aliceHeaders = {
    "Content-Type": "application/json",
    Cookie: `${SESSION_COOKIE}=${aliceToken}`,
    Origin: apiOrigin,
  };
  const bobHeaders = {
    "Content-Type": "application/json",
    Cookie: `${SESSION_COOKIE}=${bobToken}`,
    Origin: apiOrigin,
  };

  let viewerBrowser = null;
  let sessionId = "";
  let linkedTaskId = "";

  try {
    // Criterion 17: Model vision capability enforcement (Gemma blocked from images; Vision/Advanced allowed)
    assert.throws(
      () =>
        assertModelSupportsPayloadImages(
          { modelId: "gemma-4-31b-it", category: "gemma", supportsVision: false },
          true,
        ),
      /non-vision model/i,
    );
    assert.throws(
      () =>
        selectVisionCapableModel({
          tier: "complex_visual",
          requestedModelId: "gemma-4-31b-it",
          strictRequestedModel: true,
        }),
      VisionModelRequiredError,
    );
    const routedVision = selectModelForTask({
      taskType: "visual_grounding",
      preferredCategory: "gemma",
      requiresVision: true,
    });
    assert.equal(routedVision.selectedSpec.supportsVision, true);
    assert.notEqual(routedVision.selectedSpec.provider, "gemma");

    // Criterion 2 (math verification): Pure aspect-ratio coordinate mapping across all 3 viewports
    for (const [vw, vh, rw, rh, cx, cy] of [
      [1280, 800, 960, 600, 640, 400],
      [768, 1024, 576, 768, 384, 512],
      [390, 844, 292.5, 633, 195, 422],
    ]) {
      const disp = mapViewportToDisplay({ x: cx, y: cy }, { width: vw, height: vh }, { width: rw, height: rh });
      const back = mapDisplayToViewport({ x: disp.x, y: disp.y }, { width: vw, height: vh }, { width: rw, height: rh });
      assert.ok(Math.abs(back.x - cx) <= 1);
      assert.ok(Math.abs(back.y - cy) <= 1);
    }

    // Create a linked Mobile Autonomy task so Website + PWA share the exact same task & browser session
    const createdTask = await createMobileAutonomyTask({
      userId: alice.id,
      title: "Phase 6D Shared Browser Task",
      goal: "Operate Cloud Browser visually across desktop and Android PWA",
      preferredChannel: "CLOUD_BROWSER",
      capabilityId: "cloud_browser.computer_use",
      targetUrl: `${fixtureSrv.baseUrl}/long`,
      sourceSurface: "pwa",
      autoExecute: false,
    });
    linkedTaskId = createdTask.task.id;

    // Open Cloud Browser session linked to taskId via manager (with allowedLocalOrigins)
    const opened = await manager.openSession({
      userId: alice.id,
      projectId: "default",
      autonomyTaskId: linkedTaskId,
      url: `${fixtureSrv.baseUrl}/long?access_token=secret_query_tok`,
      viewportPreset: "desktop",
      observationMode: "full_visual",
      policyOptions: {
        allowedLocalOrigins: [fixtureSrv.baseUrl],
        encryptEvidence: true,
        evidenceMasterKeyOverride: TEST_MASTER_KEY,
      },
    });
    sessionId = opened.session.id;

    // Criterion 13: Verify evidence screenshot stored in artifact store is AES-256-GCM encrypted & cross-user isolated
    assert.ok(opened.observation.screenshotId);
    const encKey = `${alice.id}/${sessionId}/${opened.observation.screenshotId}.jpg.enc`;
    const rawCipherBuf = await manager.observations.artifactStore.getBackend().getObject(encKey);
    assert.ok(rawCipherBuf && rawCipherBuf.length > 32, `Expected encrypted artifact at '${encKey}'`);
    assert.notEqual(rawCipherBuf.slice(0, 3).toString("hex"), "ffd8ff", "Stored encrypted evidence must not contain raw JPEG magic bytes");
    const wrongOwnerArt = await manager.observations.artifactStore.loadByScreenshotId(bob.id, opened.observation.screenshotId, encKey, sessionId, TEST_MASTER_KEY);
    assert.equal(wrongOwnerArt, null);

    const decryptedShot = await manager.getScreenshot(alice.id, sessionId, opened.observation.screenshotId);
    assert.ok(decryptedShot);
    assert.equal(decryptedShot.mimeType, "image/jpeg");
    assert.equal(Buffer.from(decryptedShot.base64Data, "base64").slice(0, 2).toString("hex"), "ffd8");

    const bobStateRes = await fetch(`${apiOrigin}/api/eren/browser/sessions/${sessionId}/live-state`, {
      headers: bobHeaders,
    });
    assert.equal(bobStateRes.status, 404);
    const bobShotRes = await fetch(`${apiOrigin}/api/eren/browser/sessions/${sessionId}/screenshots/${opened.observation.screenshotId}`, {
      headers: bobHeaders,
    });
    assert.equal(bobShotRes.status, 404);

    // Criterion 7: WebSocket authentication & Origin security checks
    await assert.rejects(
      () => connectWs(`${wsOrigin}/api/eren/browser/sessions/${sessionId}/live-stream`),
      (err) => err.statusCode === 401,
    );
    await assert.rejects(
      () =>
        connectWs(`${wsOrigin}/api/eren/browser/sessions/${sessionId}/live-stream`, {
          Cookie: `${SESSION_COOKIE}=${aliceToken}`,
          Origin: "https://evil.example",
        }),
      (err) => err.statusCode === 403,
    );
    await assert.rejects(
      () =>
        connectWs(`${wsOrigin}/api/eren/browser/sessions/${sessionId}/live-stream`, {
          Cookie: `${SESSION_COOKIE}=${bobToken}`,
          Origin: apiOrigin,
        }),
      (err) => err.statusCode === 404,
    );

    // SSE Fallback check
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${apiOrigin}/api/eren/browser/sessions/${sessionId}/events`, {
      headers: { Cookie: `${SESSION_COOKIE}=${aliceToken}` },
      signal: sseAbort.signal,
    });
    assert.equal(sseRes.status, 200);
    const sseReader = sseRes.body.getReader();
    const firstChunk = await sseReader.read();
    const sseText = new TextDecoder().decode(firstChunk.value || new Uint8Array());
    assert.match(sseText, /event: hydrate/);
    sseAbort.abort();

    // Connect authenticated WebSocket via query sessionToken & verify Criterion 1, 9
    const ws1Conn = await connectWs(
      `${wsOrigin}/api/eren/browser/sessions/${sessionId}/live-stream?sessionToken=${encodeURIComponent(aliceToken)}`,
      { Origin: apiOrigin },
    );
    const hydrate1 = await waitForMessage(ws1Conn.messages, (m) => m.type === "hydrate", 8_000, "hydrate1");
    assert.equal(hydrate1.transport, "websocket_adaptive_jpeg");
    assert.equal(hydrate1.session.id, sessionId);
    const frame1 = await waitForMessage(ws1Conn.messages, (m) => m.type === "frame", 8_000, "frame1");
    assert.ok(frame1.frameSeq >= 1);
    assert.ok(frame1.base64Data && frame1.base64Data.length > 500);
    assert.ok(frame1.capturedAt && frame1.sentAt);

    // Real Chromium Cosmic Agent Live Cockpit UI test across 3 viewports: 1440x900, 768x1024, 390x844
    if (hasBuiltUi) {
      const pw = requireFromHere(chromiumCheck.playwrightModulePath);
      viewerBrowser = await pw.chromium.launch({
        headless: true,
        executablePath: chromiumCheck.executablePath,
        args: ["--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage"],
      });

      const uiContext = await viewerBrowser.newContext({
        viewport: { width: 1440, height: 900 },
      });
      await uiContext.addCookies([
        {
          name: SESSION_COOKIE,
          value: aliceToken,
          domain: "127.0.0.1",
          path: "/",
          httpOnly: true,
          sameSite: "Lax",
        },
      ]);
      const uiPage = await uiContext.newPage();
      await uiPage.goto(`${apiOrigin}/eren/live/${sessionId}`, { waitUntil: "domcontentloaded" });
      await uiPage.waitForSelector('[data-testid="eren-live-cockpit"]', { timeout: 15_000 });
      await uiPage.waitForSelector('[data-testid="live-screen-image"]', { timeout: 15_000 });

      // Criterion 2 & 3 & 4 in real Chromium UI at 1440x900
      const boxDesktop = await uiPage.locator('[data-testid="live-viewport-stage"]').boundingBox();
      assert.ok(boxDesktop && boxDesktop.width > 300);
      assert.ok(
        Math.abs(boxDesktop.width / boxDesktop.height - 1280 / 800) < 0.05,
        `Desktop live-viewport-stage must preserve 1280x800 aspect ratio (${boxDesktop.width}x${boxDesktop.height})`,
      );
      const desktopOverflow = await uiPage.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth,
      );
      assert.equal(desktopOverflow, false, "Desktop 1440x900 Live Cockpit must not overflow horizontally");

      // Execute mouse_move, click, double_click, right_click, mouse_drag, type, scroll
      const moveObs = await manager.getLatestObservation(alice.id, sessionId);
      const moveRes = await manager.executeAction(alice.id, sessionId, {
        action: "mouse_move",
        coordinates: { screenshotId: moveObs.screenshotId, x: 340, y: 220 },
      });
      assert.equal(moveRes.ok, true, moveRes.error);
      await uiPage.waitForSelector('[data-testid="overlay-cursor-indicator"]', { state: "attached", timeout: 8_000 });
      const scaledCx = await uiPage.locator('[data-testid="overlay-cursor-indicator"] circle').getAttribute("cx");
      const expectedScaledX = boxDesktop.width * (340 / 1280);
      assert.ok(Math.abs(Number(scaledCx) - expectedScaledX) < 3, `Expected scaled cursor x ~${expectedScaledX}, got ${scaledCx}`);

      await manager.executeAction(alice.id, sessionId, { action: "click", selector: "#primary-btn" });
      await uiPage.waitForSelector('[data-testid="overlay-click-indicator"]', { state: "attached", timeout: 8_000 });

      await manager.executeAction(alice.id, sessionId, { action: "double_click", selector: "#primary-btn" });
      await uiPage.waitForFunction(
        () => document.querySelector('[data-testid="overlay-click-badge"]')?.textContent?.includes("DBL"),
        undefined,
        { timeout: 8_000 },
      );
      const dblText = await uiPage.locator('[data-testid="overlay-click-badge"]').textContent();
      assert.match(dblText || "", /DBL/);

      await manager.executeAction(alice.id, sessionId, { action: "right_click", selector: "#primary-btn" });
      const dragObs = await manager.getLatestObservation(alice.id, sessionId);
      await manager.executeAction(alice.id, sessionId, {
        action: "mouse_drag",
        dragFrom: { coordinates: { screenshotId: dragObs.screenshotId, x: 80, y: 360 } },
        dragTo: { coordinates: { screenshotId: dragObs.screenshotId, x: 260, y: 360 } },
      });
      await uiPage.waitForSelector('[data-testid="overlay-drag-vector"]', { state: "attached", timeout: 8_000 });

      // Criterion 13: Sensitive password field redaction in timeline & overlay
      await manager.executeAction(alice.id, sessionId, {
        action: "type",
        target: "Search Query",
        text: "Bearer super_secret_token_999",
      });
      await uiPage.waitForSelector('[data-testid="overlay-keyboard-indicator"]', { timeout: 8_000 });

      await manager.executeAction(alice.id, sessionId, {
        action: "scroll",
        scrollDirection: "down",
        scrollPixels: 420,
      });
      await uiPage.waitForSelector('[data-testid="overlay-scroll-indicator"]', { timeout: 8_000 });

      // Test Tablet 768x1024 and Android 390x844 viewports on REAL Cosmic Agent UI
      await uiPage.setViewportSize({ width: 768, height: 1024 });
      await uiPage.waitForTimeout(200);
      const tabletBox = await uiPage.locator('[data-testid="live-viewport-stage"]').boundingBox();
      assert.ok(tabletBox && Math.abs(tabletBox.width / tabletBox.height - 1280 / 800) < 0.05);
      assert.equal(
        await uiPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth),
        false,
        "Tablet 768x1024 Live Cockpit must not overflow horizontally",
      );

      await uiPage.setViewportSize({ width: 390, height: 844 });
      await uiPage.waitForTimeout(200);
      const mobileBox = await uiPage.locator('[data-testid="live-viewport-stage"]').boundingBox();
      assert.ok(mobileBox && mobileBox.width <= 390);
      assert.ok(Math.abs(mobileBox.width / mobileBox.height - 1280 / 800) < 0.05);
      assert.equal(
        await uiPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth),
        false,
        "Android 390x844 Live Cockpit must not overflow horizontally",
      );

      // Verify Android capability boundary card is honestly rendered
      await uiPage.click('[data-testid="cockpit-tab-audit"]');
      await uiPage.waitForSelector('[data-testid="android-boundary-audit"]', { timeout: 5_000 });
      assert.ok(await uiPage.locator('[data-testid="android-boundary-audit"]').isVisible());

      await uiContext.close();
      await viewerBrowser.close().catch(() => undefined);
      viewerBrowser = null;
    }

    // Criterion 5: Back / Forward / Refresh synchronization
    const navSecond = await manager.executeAction(alice.id, sessionId, {
      action: "navigate",
      url: `${fixtureSrv.baseUrl}/second`,
    });
    assert.equal(navSecond.ok, true);
    assert.match(navSecond.url, /\/second/);

    const backed = await manager.executeAction(alice.id, sessionId, { action: "go_back" });
    assert.equal(backed.ok, true);
    assert.match(backed.url, /\/long/);

    const forwarded = await manager.executeAction(alice.id, sessionId, { action: "go_forward" });
    assert.equal(forwarded.ok, true);
    assert.match(forwarded.url, /\/second/);

    const refreshed = await manager.executeAction(alice.id, sessionId, { action: "refresh" });
    assert.equal(refreshed.ok, true);

    // Criterion 6: Multi-tab open, switch, close visualization
    const tab2 = await manager.executeAction(alice.id, sessionId, {
      action: "tab_open",
      url: `${fixtureSrv.baseUrl}/canvas-game`,
    });
    assert.equal(tab2.ok, true);
    const canvasTabId = tab2.tabId;
    await manager.executeAction(alice.id, sessionId, { action: "tab_switch", tabId: opened.tabs[0].id });
    await manager.executeAction(alice.id, sessionId, { action: "tab_switch", tabId: canvasTabId });

    // Criterion 14 & 15: Canvas interaction & HTML5 browser game fixture visual change verification
    const liveBeforeCanvas = await manager.getLiveState(alice.id, sessionId);
    assert.equal(liveBeforeCanvas.canvasCompatibility.hasCanvas, true);
    assert.equal(liveBeforeCanvas.canvasCompatibility.mode, "canvas_visual_grounding");
    assert.ok(liveBeforeCanvas.canvasCompatibility.limitations.length >= 2);

    const canvasBox = liveBeforeCanvas.canvasCompatibility.canvases[0].boundingBox;
    const targetHitX = Math.round(canvasBox.x + 180);
    const targetHitY = Math.round(canvasBox.y + 160);
    const canvasClick = await manager.executeAction(alice.id, sessionId, {
      action: "click",
      coordinates: {
        x: targetHitX,
        y: targetHitY,
        screenshotId: liveBeforeCanvas.latestObservation.screenshotId,
        viewportWidth: liveBeforeCanvas.session.viewport.width,
        viewportHeight: liveBeforeCanvas.session.viewport.height,
      },
      expectedViewport: liveBeforeCanvas.session.viewport,
    });
    assert.equal(canvasClick.ok, true);
    await manager.executeAction(alice.id, sessionId, {
      action: "press",
      key: "ArrowRight",
    });
    const postGameObs = await manager.executeAction(alice.id, sessionId, { action: "observe" });
    assert.match(postGameObs.observation.dom.visibleTextExcerpt, /Score: 15/);

    // Close second tab and return to first tab
    await manager.executeAction(alice.id, sessionId, { action: "tab_close", tabId: canvasTabId });
    await manager.executeAction(alice.id, sessionId, { action: "go_back" });

    // Criterion 16: Approval-bound consequential action ("Send Message") -> approve -> verify
    const gated = await manager.executeAction(alice.id, sessionId, {
      action: "click",
      target: "Send Message",
    });
    assert.equal(gated.status, "waiting_for_approval");
    assert.ok(gated.approvalRequired?.approvalId);

    const approveControlRes = await fetch(`${apiOrigin}/api/eren/browser/sessions/${sessionId}/task-control`, {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({
        command: "approve",
        approvalId: gated.approvalRequired.approvalId,
      }),
    });
    assert.equal(approveControlRes.status, 200);
    const afterApproveObs = await manager.executeAction(alice.id, sessionId, { action: "observe" });
    assert.match(afterApproveObs.observation.dom.visibleTextExcerpt, /Message Dispatched/);

    // Criterion 1: Verify frames updated with monotonic sequence numbers
    const recentFrame = await waitForMessage(
      ws1Conn.messages,
      (m) => m.type === "frame" && m.frameSeq > frame1.frameSeq,
      8_000,
      "updated frame",
    );
    assert.ok(recentFrame.frameSeq > frame1.frameSeq);
    assert.notEqual(recentFrame.base64Data, frame1.base64Data);

    // Criterion 9: Visibility-aware streaming pause + Monotonic ordering check
    let prevSeq = 0;
    for (const m of ws1Conn.messages) {
      if (m.type === "frame") {
        assert.ok(m.frameSeq > prevSeq, `Expected strictly increasing frameSeq (${m.frameSeq} <= ${prevSeq})`);
        prevSeq = m.frameSeq;
      }
    }

    // Criterion 8: Stream reconnection + last-known screenshot recovery
    const reconnStart = Date.now();
    ws1Conn.ws.close();
    await new Promise((r) => setTimeout(r, 80));
    const ws2Conn = await connectWs(
      `${wsOrigin}/api/eren/browser/sessions/${sessionId}/live-stream`,
      {
        Cookie: `${SESSION_COOKIE}=${aliceToken}`,
        Origin: apiOrigin,
      },
    );
    const hydrate2 = await waitForMessage(ws2Conn.messages, (m) => m.type === "hydrate", 8_000, "hydrate2");
    const reconnMs = Date.now() - reconnStart;
    assert.equal(hydrate2.lastFrame?.recoveredFromCache, true);
    assert.ok(hydrate2.lastFrame.frameSeq >= prevSeq);
    assert.ok(reconnMs < 5_000);

    // Criterion 10: Privacy opt-out stops frame transmission & deletes evidence cleanly
    const optOutRes = await fetch(`${apiOrigin}/api/eren/browser/sessions/${sessionId}/privacy`, {
      method: "PATCH",
      headers: aliceHeaders,
      body: JSON.stringify({ liveObservationEnabled: false, screenshotRetentionMs: 3_600_000 }),
    });
    assert.equal(optOutRes.status, 200);
    await waitForMessage(
      ws2Conn.messages,
      (m) => m.type === "privacy_state" && m.liveObservationEnabled === false,
      5_000,
      "privacy opt-out",
    );
    const frameCountAtOptOut = ws2Conn.messages.filter((m) => m.type === "frame").length;
    ws2Conn.ws.send(JSON.stringify({ type: "request_frame" }));
    await new Promise((r) => setTimeout(r, 350));
    assert.equal(
      ws2Conn.messages.filter((m) => m.type === "frame").length,
      frameCountAtOptOut,
      "Must NOT transmit screenshots while liveObservationEnabled is false",
    );

    const delEvidenceRes = await fetch(`${apiOrigin}/api/eren/browser/sessions/${sessionId}/evidence`, {
      method: "DELETE",
      headers: aliceHeaders,
    });
    assert.equal(delEvidenceRes.status, 200);
    const stateAfterDel = await (
      await fetch(`${apiOrigin}/api/eren/browser/sessions/${sessionId}/live-state`, { headers: aliceHeaders })
    ).json();
    assert.equal(stateAfterDel.session.liveObservationEnabled, false);
    assert.ok(
      stateAfterDel.latestObservation === null ||
        stateAfterDel.latestObservation.screenshotId === null,
    );
    assert.equal(stateAfterDel.timeline.some((e) => Boolean(e.screenshotId)), false);

    // Re-enable live observation and confirm frames resume
    const optInRes = await fetch(`${apiOrigin}/api/eren/browser/sessions/${sessionId}/privacy`, {
      method: "PATCH",
      headers: aliceHeaders,
      body: JSON.stringify({ liveObservationEnabled: true }),
    });
    assert.equal(optInRes.status, 200);
    await waitForMessage(
      ws2Conn.messages,
      (m) => m.type === "frame" && m.frameSeq > prevSeq,
      8_000,
      "resumed frame",
    );

    // Criterion 11 & 12: Shared Website/PWA pause & resume control + Mobile Autonomy task sync
    const sharedPause = await fetch(`${apiOrigin}/api/eren/browser/sessions/${sessionId}/task-control`, {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({ command: "pause", note: "Paused from PWA Live Viewer" }),
    });
    assert.equal(sharedPause.status, 200);
    const sharedPauseJson = await sharedPause.json();
    assert.equal(sharedPauseJson.session.status, "paused");
    assert.equal(sharedPauseJson.taskSynced, true);
    assert.equal(sharedPauseJson.taskStatus, "PAUSED");

    const taskWhilePaused = await getMobileAutonomyTaskDetail(alice.id, linkedTaskId);
    assert.equal(taskWhilePaused.task.status, "PAUSED");

    const sharedResume = await fetch(`${apiOrigin}/api/eren/browser/sessions/${sessionId}/task-control`, {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({ command: "resume", note: "Resumed from Website Live Cockpit" }),
    });
    assert.equal(sharedResume.status, 200);
    const sharedResumeJson = await sharedResume.json();
    assert.equal(sharedResumeJson.session.status, "active");
    assert.equal(sharedResumeJson.taskSynced, true);

    // Reverse direction: pause/resume via Mobile Autonomy Engine syncs Cloud Browser session
    await pauseMobileAutonomyTask(alice.id, linkedTaskId, "Paused from Task Engine", {
      browserManager: manager,
    });
    const browserPaused = await manager.getSessionDetail(alice.id, sessionId);
    assert.equal(browserPaused.session.status, "paused");
    await resumeMobileAutonomyTask(alice.id, linkedTaskId, { autoAdvance: false, browserManager: manager });
    const browserResumed = await manager.getSessionDetail(alice.id, sessionId);
    assert.equal(browserResumed.session.status, "active");

    // Criterion 13: Timeline contains no secret leaks and all expected real action event types
    const finalLive = await manager.getLiveState(alice.id, sessionId);
    const serializedLive = JSON.stringify(finalLive);
    assert.doesNotMatch(serializedLive, /secret_query_tok|super_secret_token_999/);
    const types = new Set(finalLive.timeline.map((e) => e.eventType));
    for (const expectedType of [
      "browser_opened",
      "page_loading",
      "screenshot_captured",
      "visual_observation_completed",
      "mouse_moved",
      "element_clicked",
      "double_clicked",
      "right_clicked",
      "drag_performed",
      "text_typed",
      "page_scrolled",
      "back_navigation",
      "forward_navigation",
      "refresh",
      "tab_opened",
      "tab_switched",
      "tab_closed",
      "human_approval_requested",
      "task_paused",
      "task_resumed",
    ]) {
      assert.ok(types.has(expectedType), `Expected real timeline event '${expectedType}'`);
    }

    // Criterion 18: Session termination closes Chromium runtime, emits task_stopped & closes WS cleanly
    const stopRes = await fetch(`${apiOrigin}/api/eren/browser/sessions/${sessionId}/task-control`, {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({ command: "stop" }),
    });
    assert.equal(stopRes.status, 200);
    await waitForMessage(ws2Conn.messages, (m) => m.type === "session_closed", 5_000, "session_closed");
    assert.equal(manager.lifecycle.getRuntime(alice.id, sessionId), null);
    ws2Conn.ws.close();
  } finally {
    if (viewerBrowser) {
      await viewerBrowser.close().catch(() => undefined);
    }
    if (sessionId) {
      await manager.closeSession(alice.id, sessionId).catch(() => undefined);
    }
    manager.lifecycle.stopReaper();
    await new Promise((resolve) => httpServer.close(() => resolve()));
    await fixtureSrv.close();
  }
});
