import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import test from "node:test";
import express from "express";

process.env.KEY_VAULT_MASTER_KEY =
  process.env.KEY_VAULT_MASTER_KEY || Buffer.alloc(32, 13).toString("base64");

import {
  assertModelSupportsPayloadImages,
  CloudBrowserSessionManager,
  compactComputerUseHistory,
  compareScreenshotBuffers,
  resolveCloudBrowserChromium,
  resolveElementTarget,
  runVisualComputerUseLoop,
  selectVisionCapableModel,
  summarizePageVisually,
  validateCoordinateFreshness,
  verifyScreenshotTransitionVisually,
  VisionModelRequiredError,
} from "../test-dist/cloud-browser.mjs";
import { createCloudBrowserRouter } from "../test-dist/cloud-browser-routes.mjs";
import {
  cloudBrowserObservationsTable,
  db,
  eq,
  mobileAutonomyJournalStepsTable,
  mobileAutonomyModelDecisionsTable,
} from "../test-dist/db.mjs";
import {
  ModelCapabilityError,
  selectModelForTask,
} from "../test-dist/eren.mjs";
import {
  advanceMobileAutonomyTask,
  createMobileAutonomyTask,
  decideTaskApproval,
  getCapabilityRegistrySnapshot,
  getMobileAutonomyTaskDetail,
  listTaskJournalSteps,
  listTaskModelDecisions,
  pauseMobileAutonomyTask,
  resumeHumanHandoffTask,
  resumeMobileAutonomyTask,
  routeGoalToCapability,
  UNSUPPORTED_ANDROID_CAPABILITIES,
} from "../test-dist/mobile-autonomy.mjs";

const TEST_MASTER_KEY = Buffer.alloc(32, 9);

/**
 * Controlled local HTTP fixture websites for real headless Chromium testing.
 * Explicit FIXTURE scope: local web server substituting for remote third-party websites.
 */
async function startControlledVisualTestServer() {
  let igSentMessages = [];
  const srv = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    const cookieHeader = String(req.headers.cookie || "");
    const igAuthed = cookieHeader.includes("ig_web_session=valid_demo_session");

    if (reqUrl.pathname === "/ig-auth" && req.method === "POST") {
      res.writeHead(302, {
        Location: "/ig",
        "Set-Cookie": "ig_web_session=valid_demo_session; Path=/; HttpOnly; SameSite=Lax",
      });
      res.end();
      return;
    }

    if (reqUrl.pathname === "/ig-reset") {
      igSentMessages = [];
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (reqUrl.pathname === "/ig") {
      if (!igAuthed) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
<html>
<head><title>Instagram • Log In</title></head>
<body style="font-family:sans-serif; padding:24px;">
  <h1>Instagram Web</h1>
  <p>Log in to continue messaging friends.</p>
  <form method="POST" action="/ig-auth">
    <label for="ig-user">Username</label>
    <input id="ig-user" name="username" type="text" placeholder="Phone number, username, or email" />
    <label for="ig-pass">Password</label>
    <input id="ig-pass" name="password" type="password" placeholder="Password" />
    <button type="submit">Log in</button>
  </form>
</body>
</html>`);
        return;
      }

      const q = (reqUrl.searchParams.get("q") || "").trim().toLowerCase();
      const selected = reqUrl.searchParams.get("thread") || "";
      const sentJson = JSON.stringify(igSentMessages);

      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html>
<head><title>Instagram • Direct</title>
<style>
  body { font-family: sans-serif; margin: 0; padding: 16px; background: #fafafa; }
  .shell { max-width: 720px; border: 1px solid #ddd; background: #fff; padding: 16px; border-radius: 8px; }
  .row { margin: 10px 0; }
  .candidate { padding: 8px 12px; border: 1px solid #ccc; margin: 6px 0; display: flex; justify-content: space-between; align-items: center; }
  .thread-box { border: 1px solid #bbb; padding: 12px; margin-top: 12px; background: #f5f7ff; }
</style>
</head>
<body>
  <div class="shell">
    <h1>Instagram Direct (Authenticated)</h1>
    <div id="search-bar" class="row">
      <label for="ig-search">Search people</label>
      <input id="ig-search" type="text" value="${q}" placeholder="Search" />
      <button id="ig-search-btn" type="button" onclick="window.runSearch()">Search People</button>
    </div>

    <div id="results" class="row">
      ${
        q === "anshuu" && !selected
          ? `
            <p>2 matching accounts found for "Anshuu":</p>
            <div class="candidate">
              <span><strong>@anshuu.design</strong> — Anshuu Verma · Product Designer</span>
              <button type="button" data-testid="pick-anshuu-design" onclick="window.location='/ig?q=anshuu&thread=%40anshuu.design'">Message @anshuu.design</button>
            </div>
            <div class="candidate">
              <span><strong>@anshuu.dev</strong> — Anshuu Sharma · Systems Engineer</span>
              <button type="button" data-testid="pick-anshuu-dev" onclick="window.location='/ig?q=anshuu&thread=%40anshuu.dev'">Message @anshuu.dev</button>
            </div>
          `
          : "<p>Type a name and search to start a conversation.</p>"
      }
    </div>

    ${
      selected
        ? `
      <div class="thread-box" data-testid="dm-thread">
        <h2>Direct Chat with <span id="recipient-handle">${selected}</span></h2>
        <div id="thread-messages">${igSentMessages.map((m) => `<p class="sent-msg">${m}</p>`).join("") || "<p>No messages yet.</p>"}</div>
        <label for="dm-draft">Message ${selected}</label>
        <input id="dm-draft" type="text" placeholder="Message..." />
        <button id="dm-send-btn" type="button" data-testid="send-dm-btn" onclick="window.sendDm()">Send Message</button>
      </div>
    `
        : ""
    }
  </div>
  <script>
    window.runSearch = function() {
      var val = document.getElementById('ig-search').value.trim();
      window.location = '/ig?q=' + encodeURIComponent(val);
    };
    window.sendDm = function() {
      var input = document.getElementById('dm-draft');
      var txt = (input && input.value || '').trim();
      if (!txt) return;
      var box = document.getElementById('thread-messages');
      var p = document.createElement('p');
      p.className = 'sent-msg';
      p.textContent = 'Sent to ' + document.getElementById('recipient-handle').textContent + ': ' + txt;
      box.appendChild(p);
      input.value = '';
    };
    window.__INITIAL_SENT = ${sentJson};
  </script>
</body>
</html>`);
      return;
    }

    const pages = {
      "/lab": `<!doctype html>
<html>
<head><title>Universal Visual Lab</title>
<style>
  body { font-family: sans-serif; margin: 0; padding: 20px; width: 1800px; min-height: 2200px; }
  .zone { display: inline-block; vertical-align: top; width: 180px; height: 90px; border: 2px solid #2b6cb0; margin-right: 24px; padding: 8px; }
  #drag-source { background: #ebf8ff; cursor: grab; display: flex; align-items: center; justify-content: center; font-weight: bold; }
  #drop-target { background: #f0fff4; border-color: #2f855a; }
  #hover-card { margin-top: 18px; width: 260px; padding: 14px; background: #fefcbf; border: 2px solid #b7791f; }
  #far-right-btn { position: absolute; left: 1450px; top: 80px; padding: 12px 18px; background: #805ad5; color: #fff; border: none; }
  #deep-bottom-btn { margin-top: 1500px; padding: 14px 22px; background: #dd6b20; color: #fff; border: none; font-size: 16px; }
</style>
</head>
<body>
  <h1 id="lab-title">Universal Computer Use Lab</h1>

  <div style="margin: 12px 0;">
    <button id="coord-btn" data-testid="coord-target" style="width: 180px; height: 48px; background:#2b6cb0; color:#fff; border:none;" onclick="document.getElementById('coord-status').textContent='Coordinate Clicked OK'">Visual Target Button</button>
    <span id="coord-status" style="margin-left:12px;">Coord Idle</span>
  </div>

  <div style="margin: 12px 0;">
    <label for="shortcut-input">Shortcut Field</label>
    <input id="shortcut-input" type="text" value="REPLACE_ME_OLD" style="width: 260px; height: 36px; font-size: 15px;" />
    <span id="shortcut-status">Draft</span>
    <script>
      document.getElementById('shortcut-input').addEventListener('keydown', function(e) {
        if (e.key === 'Enter') {
          document.getElementById('shortcut-status').textContent = 'Committed: ' + this.value;
        }
      });
    </script>
  </div>

  <div id="hover-card" onmouseenter="document.getElementById('hover-status').textContent='Hovered Details Visible'">
    Hover Inspection Box: <strong id="hover-status">Not Hovered</strong>
  </div>

  <div style="margin-top: 18px;">
    <div id="drag-source" class="zone">Drag Card</div>
    <div id="drop-target" class="zone">Drop Zone</div>
    <div id="drag-status">Not Dropped</div>
    <script>
      var dragging = false;
      var src = document.getElementById('drag-source');
      var dst = document.getElementById('drop-target');
      src.addEventListener('mousedown', function() { dragging = true; });
      window.addEventListener('mouseup', function(ev) {
        if (!dragging) return;
        dragging = false;
        var rect = dst.getBoundingClientRect();
        if (ev.clientX >= rect.left && ev.clientX <= rect.right && ev.clientY >= rect.top && ev.clientY <= rect.bottom) {
          dst.style.background = '#c6f6d5';
          document.getElementById('drag-status').textContent = 'Dropped Into Target Zone';
        }
      });
    </script>
  </div>

  <div style="margin-top: 20px;">
    <button id="async-btn" type="button" onclick="setTimeout(function() { document.getElementById('async-out').textContent = 'Async Panel Loaded #42'; document.getElementById('async-banner').style.display = 'block'; }, 140)">Trigger Dynamic Update</button>
    <div id="async-out">Pending Async</div>
    <div id="async-banner" style="display:none; margin-top:8px; padding:16px; background:#22543d; color:#fff; font-size:20px;">DYNAMIC VISUAL TRANSITION COMPLETE</div>
  </div>

  <button id="far-right-btn" type="button" onclick="document.getElementById('right-status').textContent='Far Right Activated'">Far Right Action</button>
  <div id="right-status" style="position:absolute; left:1450px; top:140px;">Right Idle</div>

  <button id="deep-bottom-btn" type="button" onclick="document.getElementById('bottom-status').textContent='Bottom Reached'">Deep Bottom Button</button>
  <div id="bottom-status">Bottom Idle</div>
</body>
</html>`,
      "/mobile-page": `<!doctype html>
<html>
<head><title>Responsive Mobile Store</title>
<meta name="viewport" content="width=device-width, initial-scale=1" />
<style>
  body { margin: 0; padding: 14px; font-family: sans-serif; max-width: 100%; box-sizing: border-box; }
  button, input { width: 100%; min-height: 44px; margin-bottom: 10px; box-sizing: border-box; }
</style>
</head>
<body>
  <h1>Mobile Quick Order</h1>
  <label for="m-note">Order Note</label>
  <input id="m-note" placeholder="Add pickup note" />
  <button type="button" onclick="document.getElementById('m-status').textContent='Updated: ' + document.getElementById('m-note').value">Save Mobile Note</button>
  <div id="m-status">Ready</div>
</body>
</html>`,
      "/modal-recovery": `<!doctype html>
<html>
<head><title>Modal Interception Recovery</title>
<style>
  body { margin: 0; font-family: sans-serif; padding: 20px; }
  #blocker { position: fixed; inset: 0; background: rgba(10,15,25,0.85); color: #fff; display: flex; flex-direction: column; align-items: center; justify-content: center; z-index: 9999; }
</style>
</head>
<body>
  <button id="underlying-btn" data-testid="underlying-btn" style="padding:14px 22px;" onclick="document.getElementById('modal-status').textContent='Underlying Action Completed'">Run Underlying Task</button>
  <div id="modal-status">Blocked</div>
  <div id="blocker" role="dialog" aria-modal="true">
    <h2>Blocking Announcement</h2>
    <p>Press Escape or close this modal.</p>
    <button aria-label="Close" onclick="document.getElementById('blocker').style.display='none'">Close</button>
  </div>
  <script>
    window.addEventListener('keydown', function(e) {
      if (e.key === 'Escape') document.getElementById('blocker').style.display = 'none';
    });
  </script>
</body>
</html>`,
    };

    const html = pages[reqUrl.pathname] ?? pages["/lab"];
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
  });

  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  const addr = srv.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    close: () =>
      new Promise((resolve) => {
        srv.close(() => resolve());
      }),
  };
}

test("REAL Model routing enforces Gemma text-only safety & VisionModelRequiredError blocks non-vision payloads", () => {
  const gemmaSpec = selectModelForTask({
    taskType: "extraction",
    requiresVision: false,
    preferredCategory: "gemma",
  });
  assert.equal(gemmaSpec.selectedCategory, "gemma");
  assert.equal(gemmaSpec.selectedSpec.supportsVision, false);

  assert.throws(
    () => assertModelSupportsPayloadImages(gemmaSpec.selectedSpec, true),
    (err) => err?.name === "ModelCapabilityError" && err?.code === "CAPABILITY_MISMATCH",
  );
  assert.doesNotThrow(() =>
    assertModelSupportsPayloadImages(gemmaSpec.selectedSpec, false),
  );

  // Vision screenshot tasks automatically route away from Gemma to a vision-capable model
  const upgradedSpec = selectModelForTask({
    taskType: "screenshot_understanding",
    requiresVision: true,
    preferredCategory: "gemma",
  });
  assert.equal(upgradedSpec.selectedSpec.supportsVision, true);
  assert.notEqual(upgradedSpec.selectedCategory, "gemma");

  const defaultVisionSpec = selectModelForTask({
    taskType: "screenshot_understanding",
    requiresVision: true,
  });
  assert.equal(defaultVisionSpec.selectedCategory, "vision");
  assert.equal(defaultVisionSpec.selectedSpec.supportsVision, true);

  assert.throws(
    () =>
      selectModelForTask({
        taskType: "visual_grounding",
        requiresVision: true,
        explicitModelId: "gemma-3-27b-it",
      }),
    (err) => err instanceof ModelCapabilityError,
  );
});

test("REAL + FIXTURE Universal Visual Computer Use Primitives in real headless Chromium (screenshots, coordinates, drag, hover, shortcuts, scrolling, modals, dynamic updates, stale rejection, compaction, mobile)", async (t) => {
  const chromiumCheck = resolveCloudBrowserChromium();
  if (!chromiumCheck.available) {
    t.skip(`Chromium unavailable in environment: ${chromiumCheck.reason || "missing binary"}`);
    return;
  }

  const srv = await startControlledVisualTestServer();
  const manager = new CloudBrowserSessionManager({
    masterKeyOverride: TEST_MASTER_KEY,
    policyOptions: {
      maxSessionsPerUser: 4,
      allowedLocalOrigins: [srv.baseUrl],
    },
  });
  const userId = `vcu-user-${randomUUID().slice(0, 8)}`;
  const openedIds = [];

  try {
    // 1. Open desktop session & capture initial screenshot + bounding boxes
    const opened = await manager.openSession({
      userId,
      projectId: "proj-vcu",
      url: `${srv.baseUrl}/lab`,
      viewportPreset: "desktop",
      observationMode: "full_visual",
    });
    openedIds.push(opened.session.id);

    const obs1 = opened.observation;
    assert.ok(obs1.screenshotId, "Initial observation must include screenshotId");
    const coordEl = obs1.dom.interactiveElements.find(
      (e) => e.testId === "coord-target",
    );
    assert.ok(coordEl, "Interactive elements must expose coord-target");
    assert.ok(
      coordEl.boundingBox.width > 10 && coordEl.boundingBox.height > 10,
      "REAL DOM bounding box dimensions must be captured",
    );

    // Full-page screenshot capture + Element screenshot capture
    const fullPageRes = await manager.executeAction(userId, opened.session.id, {
      action: "screenshot",
      fullPage: true,
    });
    assert.equal(fullPageRes.ok, true);
    assert.ok(fullPageRes.observation.screenshotId);
    const fullShot = await manager.getScreenshot(
      userId,
      opened.session.id,
      fullPageRes.observation.screenshotId,
    );
    assert.ok(fullShot && fullShot.byteLength > 1000);

    const elementShotRes = await manager.executeAction(userId, opened.session.id, {
      action: "screenshot",
      target: "Visual Target Button",
    });
    assert.equal(elementShotRes.ok, true);
    const elemShot = await manager.getScreenshot(
      userId,
      opened.session.id,
      elementShotRes.observation.screenshotId,
    );
    assert.ok(elemShot && elemShot.width < fullShot.width);

    // Refresh clean viewport screenshot observation
    const obsView = await manager.executeAction(userId, opened.session.id, {
      action: "observe",
      observationMode: "full_visual",
    });
    const freshObs = obsView.observation;
    const freshShot = await manager.getScreenshot(
      userId,
      opened.session.id,
      freshObs.screenshotId,
    );

    // 2. FIXTURE Vision Grounding & REAL Bounding-Box Resolution
    assert.throws(
      () =>
        selectVisionCapableModel({
          tier: "complex_visual",
          requestedModelId: "gemma-3-27b-it",
          strictRequestedModel: true,
        }),
      (err) => err instanceof VisionModelRequiredError,
    );

    const summary = await summarizePageVisually({
      userId,
      observation: freshObs,
      screenshot: freshShot,
      visionRunner: async () => ({
        text: JSON.stringify({
          pageDescription: "Visual lab with Coordinate button, Drag Card, Hover Box, and Async trigger.",
          ocrTextExcerpt: "Visual Target Button",
          detectedElements: [{ label: "Visual Target Button", role: "button", x: 100, y: 60 }],
          candidateActions: ["Click Visual Target Button"],
          confidence: 0.93,
          uncertainty: null,
        }),
        modelUsed: "fixture-vision-stub",
      }),
    });
    assert.match(summary.pageDescription, /Visual lab/);

    const groundedCoordTarget = await resolveElementTarget({
      userId,
      targetDescription: "blue visual target button",
      observation: freshObs,
      screenshot: freshShot,
      groundingMode: "vision",
      visionRunner: async () => ({
        text: JSON.stringify({
          found: true,
          x: Math.round(coordEl.boundingBox.x + coordEl.boundingBox.width / 2),
          y: Math.round(coordEl.boundingBox.y + coordEl.boundingBox.height / 2),
          confidence: 0.94,
          targetLabel: "Visual Target Button",
          reason: "Centered inside blue button box.",
        }),
        modelUsed: "fixture-vision-stub",
      }),
    });
    assert.equal(groundedCoordTarget.ok, true);
    assert.ok(groundedCoordTarget.coordinate);

    // 3. Stale screenshot / coordinate / observation / viewport rejection
    const staleCoordCheck = validateCoordinateFreshness({
      coordinate: {
        x: Math.round(coordEl.boundingBox.x + coordEl.boundingBox.width / 2),
        y: Math.round(coordEl.boundingBox.y + coordEl.boundingBox.height / 2),
        screenshotId: "stale-shot-999",
      },
      currentObservation: freshObs,
    });
    assert.equal(staleCoordCheck.ok, false);
    assert.equal(staleCoordCheck.staleReason, "screenshot_mismatch");

    const staleExec = await manager.executeAction(userId, opened.session.id, {
      action: "click",
      expectedObservationId: "stale-obs-id",
      target: "Visual Target Button",
    });
    assert.equal(staleExec.ok, false);
    assert.match(staleExec.error || "", /stale/i);

    const staleVpExec = await manager.executeAction(userId, opened.session.id, {
      action: "click",
      expectedViewport: { width: 390, height: 844 },
      target: "Visual Target Button",
    });
    assert.equal(staleVpExec.ok, false);
    assert.match(staleVpExec.error || "", /viewport/i);

    // 4. REAL Coordinate click + Visual State Verification
    const clickByCoord = await manager.executeAction(userId, opened.session.id, {
      action: "click",
      observationMode: "full_visual",
      coordinates: groundedCoordTarget.coordinate,
      verify: {
        expectedText: "Coordinate Clicked OK",
        requireDomChange: true,
      },
    });
    assert.equal(clickByCoord.ok, true);
    assert.equal(clickByCoord.verification.verified, true);
    assert.equal(clickByCoord.verification.status, "REAL");

    // 5. REAL Hover + Mouse Move
    const hoverRes = await manager.executeAction(userId, opened.session.id, {
      action: "hover",
      selector: "#hover-card",
      verify: {
        expectedText: "Hovered Details Visible",
        requireDomChange: true,
      },
    });
    assert.equal(hoverRes.ok, true);
    assert.equal(hoverRes.verification.verified, true);

    const moveRes = await manager.executeAction(userId, opened.session.id, {
      action: "mouse_move",
      selector: "#async-btn",
    });
    assert.equal(moveRes.ok, true);

    // 6. REAL Mouse Drag-and-Drop
    const dragRes = await manager.executeAction(userId, opened.session.id, {
      action: "mouse_drag",
      observationMode: "full_visual",
      dragFrom: { selector: "#drag-source" },
      dragTo: { selector: "#drop-target" },
      verify: {
        expectedText: "Dropped Into Target Zone",
        requireDomChange: true,
        requireVisualChange: true,
      },
    });
    assert.equal(dragRes.ok, true);
    assert.equal(dragRes.verification.verified, true);
    assert.equal(dragRes.verification.visualChanged, true);

    // 7. REAL Keyboard shortcuts + Text typing + Enter press
    await manager.executeAction(userId, opened.session.id, {
      action: "click",
      selector: "#shortcut-input",
    });
    await manager.executeAction(userId, opened.session.id, {
      action: "keyboard_shortcut",
      key: "a",
      modifiers: ["Control"],
    });
    await manager.executeAction(userId, opened.session.id, {
      action: "type",
      text: "Hello Shortcuts",
    });
    const enterRes = await manager.executeAction(userId, opened.session.id, {
      action: "press",
      observationMode: "full_visual",
      key: "Enter",
      verify: { expectedText: "Committed: Hello Shortcuts" },
    });
    assert.equal(enterRes.ok, true);
    assert.equal(enterRes.verification.verified, true);

    // 8. REAL Dynamic page update + visual state transition comparison
    const beforeAsyncShot = await manager.getScreenshot(
      userId,
      opened.session.id,
      enterRes.observation.screenshotId,
    );
    const asyncClickRes = await manager.executeAction(userId, opened.session.id, {
      action: "click",
      observationMode: "full_visual",
      selector: "#async-btn",
    });
    assert.equal(asyncClickRes.ok, true);
    const waitAsyncRes = await manager.executeAction(userId, opened.session.id, {
      action: "wait",
      observationMode: "full_visual",
      waitForText: "Async Panel Loaded #42",
      waitMs: 500,
    });
    assert.equal(waitAsyncRes.ok, true);
    const afterAsyncShot = await manager.getScreenshot(
      userId,
      opened.session.id,
      waitAsyncRes.observation.screenshotId,
    );
    const bufCmp = compareScreenshotBuffers(beforeAsyncShot, afterAsyncShot);
    assert.equal(bufCmp.visualChanged, true);
    assert.ok(bufCmp.diffRatio > 0);

    const visualTransitionCheck = await verifyScreenshotTransitionVisually({
      userId,
      actionDescription: "click #async-btn",
      expectedOutcome: "DYNAMIC VISUAL TRANSITION COMPLETE",
      beforeObservation: enterRes.observation,
      afterObservation: waitAsyncRes.observation,
      beforeScreenshot: beforeAsyncShot,
      afterScreenshot: afterAsyncShot,
    });
    assert.equal(visualTransitionCheck.verified, true);

    // 9. REAL Scrolling (horizontal right/left + long-page down/bottom/up)
    const rightScroll = await manager.executeAction(userId, opened.session.id, {
      action: "scroll",
      scrollDirection: "right",
      scrollPixels: 700,
    });
    assert.equal(rightScroll.ok, true);
    assert.ok(rightScroll.observation.scroll.x > 0);

    const farRightClick = await manager.executeAction(userId, opened.session.id, {
      action: "click",
      selector: "#far-right-btn",
      verify: { expectedText: "Far Right Activated" },
    });
    assert.equal(farRightClick.ok, true);
    assert.equal(farRightClick.verification.verified, true);

    const leftScroll = await manager.executeAction(userId, opened.session.id, {
      action: "scroll",
      scrollDirection: "left",
      scrollPixels: 700,
    });
    assert.equal(leftScroll.ok, true);

    const bottomScroll = await manager.executeAction(userId, opened.session.id, {
      action: "scroll",
      scrollDirection: "bottom",
    });
    assert.equal(bottomScroll.ok, true);
    assert.ok(bottomScroll.observation.scroll.y > 400);

    const deepClick = await manager.executeAction(userId, opened.session.id, {
      action: "click",
      selector: "#deep-bottom-btn",
      verify: { expectedText: "Bottom Reached" },
    });
    assert.equal(deepClick.ok, true);
    assert.equal(deepClick.verification.verified, true);

    // 10. Observation compaction retains latest N screenshots and prunes older in-memory artifacts
    const countBefore = manager.observations.getStoredScreenshotCount(opened.session.id);
    assert.ok(countBefore > 2, `Expected >2 screenshots before compaction, got ${countBefore}`);
    const compacted = manager.observations.compactSessionObservations(
      opened.session.id,
      2,
    );
    assert.equal(compacted.retainedCount, 2);
    assert.ok(compacted.compactedCount >= 1);
    assert.ok(compacted.freedBytes > 0);

    // 11. REAL Modal interception recovery
    const modalSession = await manager.openSession({
      userId,
      projectId: "proj-vcu",
      url: `${srv.baseUrl}/modal-recovery`,
      viewportPreset: "desktop",
      observationMode: "full_visual",
    });
    openedIds.push(modalSession.session.id);
    const modalRecoverClick = await manager.executeAction(
      userId,
      modalSession.session.id,
      {
        action: "click",
        selector: "#underlying-btn",
        verify: { expectedText: "Underlying Action Completed" },
      },
    );
    assert.equal(modalRecoverClick.ok, true);
    assert.equal(modalRecoverClick.verification.verified, true);
    assert.ok((modalRecoverClick.recoveryAttempts?.length ?? 0) >= 1);

    // 12. REAL Mobile viewport (390x844) interaction + responsive zero-overflow check
    const mobileSess = await manager.openSession({
      userId,
      projectId: "proj-vcu",
      url: `${srv.baseUrl}/mobile-page`,
      viewportPreset: "mobile",
      observationMode: "full_visual",
    });
    openedIds.push(mobileSess.session.id);
    assert.equal(mobileSess.session.viewport.width, 390);
    assert.equal(mobileSess.session.viewport.height, 844);

    await manager.executeAction(userId, mobileSess.session.id, {
      action: "fill",
      selector: "#m-note",
      text: "Order #77",
    });
    const mSave = await manager.executeAction(userId, mobileSess.session.id, {
      action: "click",
      target: "Save Mobile Note",
      verify: { expectedText: "Updated: Order #77" },
    });
    assert.equal(mSave.ok, true);
    assert.equal(mSave.verification.verified, true);

    const mobileRt = manager.lifecycle.getRuntime(userId, mobileSess.session.id);
    assert.ok(mobileRt);
    const hasMobileOverflow = await mobileRt.tabs
      .get(mobileRt.activeTabId)
      .page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    assert.equal(hasMobileOverflow, false);

    // Android Architecture Boundary check: PWA/Web Bridge only, cannot claim arbitrary app control
    assert.ok(
      UNSUPPORTED_ANDROID_CAPABILITIES.some((c) => /arbitrary installed/i.test(c)) ||
        UNSUPPORTED_ANDROID_CAPABILITIES.length > 0,
    );
    const capSnapshot = getCapabilityRegistrySnapshot({
      runtimeConfig: { chromiumAvailable: true },
    });
    assert.ok(
      capSnapshot.capabilities.some((c) => c.id === "cloud_browser.computer_use"),
    );

    // 13. HTTP API routes for /computer-use and /compact (auth, CSRF, ownership)
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.authUser = {
        id: String(req.headers["x-test-user"] || userId),
        email: "vcu@example.com",
      };
      next();
    });
    app.use("/api", createCloudBrowserRouter(manager));
    const apiSrv = app.listen(0, "127.0.0.1");
    await once(apiSrv, "listening");
    const apiBase = `http://127.0.0.1:${apiSrv.address().port}/api/eren/browser`;

    try {
      const compactRes = await fetch(
        `${apiBase}/sessions/${opened.session.id}/compact`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-test-user": userId,
            "x-cosmic-session": "t",
          },
          body: JSON.stringify({ keepLatestScreenshots: 1 }),
        },
      );
      assert.equal(compactRes.status, 200);
      const compactJson = await compactRes.json();
      assert.equal(compactJson.ok, true);
      assert.equal(compactJson.retainedCount, 1);

      const otherUserCompact = await fetch(
        `${apiBase}/sessions/${opened.session.id}/compact`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-test-user": "other-user-blocked",
            "x-cosmic-session": "t",
          },
          body: JSON.stringify({ keepLatestScreenshots: 1 }),
        },
      );
      assert.equal(otherUserCompact.status, 404);

      const cuMissingGoal = await fetch(
        `${apiBase}/sessions/${opened.session.id}/computer-use`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-test-user": userId,
            "x-cosmic-session": "t",
          },
          body: JSON.stringify({}),
        },
      );
      assert.equal(cuMissingGoal.status, 400);

      const cuCsrfBlocked = await fetch(
        `${apiBase}/sessions/${opened.session.id}/computer-use`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-test-user": userId,
            Origin: "https://untrusted.example",
          },
          body: JSON.stringify({ goal: "Click button" }),
        },
      );
      assert.equal(cuCsrfBlocked.status, 403);

      const cuOtherUser = await fetch(
        `${apiBase}/sessions/${opened.session.id}/computer-use`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-test-user": "other-user-blocked",
            "x-cosmic-session": "t",
          },
          body: JSON.stringify({ goal: "Click button", url: `${srv.baseUrl}/lab` }),
        },
      );
      assert.equal(cuOtherUser.status, 404);
    } finally {
      await new Promise((resolve) => apiSrv.close(() => resolve()));
    }
  } finally {
    manager.lifecycle.stopReaper();
    for (const sid of openedIds) {
      await manager.closeSession(userId, sid).catch(() => undefined);
    }
    await srv.close();
  }
});

test("FIXTURE + REAL Universal Visual Computer Use Loop: Gemma text-only DOM compression, low-confidence & failure escalation, stale coordinate recovery, and blind consequential retry block", async (t) => {
  const chromiumCheck = resolveCloudBrowserChromium();
  if (!chromiumCheck.available) {
    t.skip(`Chromium unavailable in environment: ${chromiumCheck.reason || "missing binary"}`);
    return;
  }

  const srv = await startControlledVisualTestServer();
  const manager = new CloudBrowserSessionManager({
    masterKeyOverride: TEST_MASTER_KEY,
    policyOptions: {
      maxSessionsPerUser: 2,
      allowedLocalOrigins: [srv.baseUrl],
    },
  });
  const userId = `vcu-loop-${randomUUID().slice(0, 8)}`;
  const openedIds = [];

  try {
    let gemmaSawSummaryCall = false;
    const seenCategories = [];
    const seenEscalations = [];
    const checkpoints = [];
    let plannerStep = 0;

    const loopRes = await runVisualComputerUseLoop({
      userId,
      projectId: "proj-vcu-loop",
      goal: "Click the visual target button and verify Coordinate Clicked OK",
      url: `${srv.baseUrl}/lab`,
      browserManager: manager,
      observationMode: "full_visual",
      keepLatestScreenshots: 2,
      useGemmaDomCompression: true,
      maxSteps: 8,
      textReasoner: async ({ modelId, prompt }) => {
        // Guaranteed text-only invocation with Gemma category
        assert.match(modelId, /gemma/i);
        assert.doesNotMatch(prompt, /data:image\//i);
        gemmaSawSummaryCall = true;
        return {
          text: "Summary: Universal Lab page with Visual Target Button (#coord-btn).",
          inputTokens: 90,
          outputTokens: 25,
          latencyMs: 12,
        };
      },
      onStep: (step) => {
        seenCategories.push({ phase: step.phase, cat: step.modelCategory, esc: step.escalatedFromModel });
        if (step.escalatedFromModel) {
          seenEscalations.push(step);
        }
      },
      onCheckpoint: (cp) => {
        checkpoints.push(cp);
      },
      planner: async (ctx) => {
        plannerStep += 1;
        // Planner receives Gemma-compressed summary cleanly
        assert.ok(ctx.compressedDomSummary?.includes("Visual Target Button"));

        // Planner call 1: deliberately return low confidence -> triggers escalation to 'advanced'
        if (plannerStep === 1) {
          return {
            kind: "act",
            confidence: 0.35,
            rationale: "Uncertain initially, should escalate to advanced model.",
            request: {
              action: "click",
              selector: "#coord-btn",
            },
          };
        }
        // Planner call 2 (same step after escalation to advanced!): provide stale coordinate first to test recovery
        if (plannerStep === 2) {
          assert.equal(ctx.selectedModel.category, "advanced");
          return {
            kind: "act",
            confidence: 0.92,
            rationale: "Intentionally inject stale coordinate to prove rejection & recovery.",
            request: {
              action: "click",
              coordinates: { x: 100, y: 50, screenshotId: "stale-shot-000" },
              target: "Visual Target Button",
            },
          };
        }
        // Planner call 3 (after stale rejection -> previousFailures >= 1 -> routed to complex_recovery/advanced): click valid selector!
        if (plannerStep === 3) {
          return {
            kind: "act",
            confidence: 0.95,
            expectedOutcome: "Coordinate Clicked OK",
            rationale: "Recover by clicking real #coord-btn.",
            request: {
              action: "click",
              selector: "#coord-btn",
              verify: { expectedText: "Coordinate Clicked OK", requireDomChange: true },
            },
          };
        }
        // Planner call 4: verify & complete
        return {
          kind: "complete",
          summary: "Clicked #coord-btn and verified 'Coordinate Clicked OK' in post-action observation.",
          verifiedEvidence: "Visible status updated to Coordinate Clicked OK.",
          verificationTarget: { expectedText: "Coordinate Clicked OK" },
        };
      },
    });

    assert.equal(loopRes.ok, true);
    openedIds.push(loopRes.browserSessionId);
    assert.equal(loopRes.status, "completed");
    assert.equal(loopRes.verificationStatus, "FIXTURE"); // fixture planner explicitly labeled
    assert.equal(gemmaSawSummaryCall, true);
    assert.ok(seenCategories.some((c) => c.phase === "summarize" && c.cat === "gemma"));
    assert.ok(seenEscalations.length >= 1, "Low confidence step must escalate to advanced model");
    assert.ok(checkpoints.length >= 1, "Loop must emit durable checkpoints");
    assert.ok(loopRes.modelUsage.totalTokens > 0);
    assert.ok(loopRes.modelUsage.totalCostMicroUsd >= 0);

    // Compact computer-use history drops screenshots beyond keepLatestScreenshots
    const hist = compactComputerUseHistory({
      prev: loopRes.compactedState,
      observation: loopRes.latestObservation,
      browserManager: manager,
      browserSessionId: loopRes.browserSessionId,
      keepLatestScreenshots: 1,
    });
    assert.equal(hist.retainedScreenshotIds.length <= 1, true);
  } finally {
    manager.lifecycle.stopReaper();
    for (const sid of openedIds) {
      await manager.closeSession(userId, sid).catch(() => undefined);
    }
    await srv.close();
  }
});

test("FIXTURE + REAL Instagram Web End-to-End Workflow (No IG API): route to CLOUD_BROWSER -> login handoff -> search Anshuu -> ambiguity candidates -> pause/resume -> param-bound approval -> verified send", async (t) => {
  const chromiumCheck = resolveCloudBrowserChromium();
  if (!chromiumCheck.available) {
    t.skip(`Chromium unavailable in environment: ${chromiumCheck.reason || "missing binary"}`);
    return;
  }

  const srv = await startControlledVisualTestServer();
  const manager = new CloudBrowserSessionManager({
    masterKeyOverride: TEST_MASTER_KEY,
    policyOptions: {
      maxSessionsPerUser: 3,
      allowedLocalOrigins: [srv.baseUrl],
    },
  });
  const userId = `ig-e2e-${randomUUID().slice(0, 8)}`;
  let activeSessionId = "";

  try {
    const goal = "Open Instagram, find Anshuu and send an introductory message";

    // Step A: Verify routing selects universal visual engine (cloud_browser.computer_use) with NO official Instagram API required
    const routing = routeGoalToCapability({ goal });
    assert.equal(routing.executionChannel, "CLOUD_BROWSER");
    assert.equal(routing.capabilityId, "cloud_browser.computer_use");

    // Step B: Create autonomy task and advance into unauthenticated /ig login gate -> HUMAN_HANDOFF (WAITING_FOR_USER)
    const { task: created } = await createMobileAutonomyTask({
      userId,
      projectId: "proj-ig-e2e",
      goal,
      targetUrl: `${srv.baseUrl}/ig`,
      autoExecute: false,
      actionPayload: {
        useGemmaDomCompression: true,
        keepLatestScreenshots: 3,
        policyOptions: {
          allowedLocalOrigins: [srv.baseUrl],
        },
      },
    });
    assert.equal(created.executionChannel, "CLOUD_BROWSER");

    const loginHandoffTask = await advanceMobileAutonomyTask({
      userId,
      taskId: created.id,
      browserManager: manager,
      planner: async (ctx) => {
        if (/Instagram • Log In/i.test(ctx.observation.title) || ctx.observation.dom.formsCount > 0) {
          return {
            kind: "handoff",
            reason: "login",
            message: "Instagram Web requires authentication. Please log in cleanly via Cloud Browser handoff.",
          };
        }
        return { kind: "complete", summary: "Unexpected auth" };
      },
    });

    assert.equal(loginHandoffTask.status, "WAITING_FOR_USER");
    assert.ok(loginHandoffTask.browserSessionId, "Cloud Browser session must be persisted on task");
    activeSessionId = loginHandoffTask.browserSessionId;

    // Simulate user manually completing login inside Cloud Browser context (respecting auth, never bypassing MFA/CAPTCHA)
    const rt = manager.lifecycle.getRuntime(userId, loginHandoffTask.browserSessionId);
    assert.ok(rt);
    const activePage = rt.tabs.get(rt.activeTabId).page;
    await activePage.fill("#ig-user", "cosmic_demo");
    await activePage.fill("#ig-pass", "demo_pass_unused");
    await Promise.all([
      activePage.waitForNavigation({ waitUntil: "domcontentloaded" }),
      activePage.click('button[type="submit"]'),
    ]);

    // Shared stateful fixture planner representing Eren's visual observation steps after auth
    const igPlanner = async (ctx) => {
      const text = ctx.observation.dom.visibleTextExcerpt || "";
      const url = ctx.observation.url;

      // After login: search for "Anshuu"
      if (url.endsWith("/ig")) {
        const searchBtn = ctx.observation.dom.interactiveElements.find(
          (e) =>
            e.selectorHint === "#ig-search-btn" ||
            /search people/i.test(e.accessibleName || e.text || ""),
        );
        const searchValMatch = text.includes("2 matching accounts");
        if (!searchValMatch) {
          // Check whether #ig-search was already filled in this session
          const alreadyTyped = ctx.compactedState.completedActions.some(
            (a) =>
              a.action === "fill" &&
              (a.target.includes("#ig-search") || /search people/i.test(a.target)),
          );
          if (!alreadyTyped) {
            return {
              kind: "act",
              confidence: 0.96,
              rationale: "Fill Instagram Direct search input with Anshuu.",
              request: {
                action: "fill",
                selector: "#ig-search",
                text: "Anshuu",
              },
            };
          }
          if (searchBtn) {
            return {
              kind: "act",
              confidence: 0.96,
              rationale: "Submit search for Anshuu.",
              request: {
                action: "click",
                selector: "#ig-search-btn",
                verify: { expectedText: "2 matching accounts found" },
              },
            };
          }
        }
      }

      // Multiple accounts match "Anshuu" -> ask user clarification if not yet selected
      if (
        url.toLowerCase().includes("q=anshuu") &&
        !url.includes("thread=") &&
        !ctx.pendingUserSelection
      ) {
        return {
          kind: "clarify",
          message: "Multiple accounts matched 'Anshuu'. Which account should I message?",
          rationale: "2 candidate accounts visible in screenshot and DOM.",
          candidates: [
            { id: "@anshuu.design", label: "@anshuu.design", detail: "Anshuu Verma · Product Designer" },
            { id: "@anshuu.dev", label: "@anshuu.dev", detail: "Anshuu Sharma · Systems Engineer" },
          ],
        };
      }

      // User selected @anshuu.design -> click thread button
      if (url.toLowerCase().includes("q=anshuu") && !url.includes("thread=") && ctx.pendingUserSelection) {
        const pickSel = ctx.pendingUserSelection.includes("design")
          ? '[data-testid="pick-anshuu-design"]'
          : '[data-testid="pick-anshuu-dev"]';
        return {
          kind: "act",
          confidence: 0.97,
          rationale: `Open thread for clarified account ${ctx.pendingUserSelection}.`,
          request: {
            action: "click",
            selector: pickSel,
            verify: { expectedText: "Direct Chat with" },
          },
        };
      }

      // Inside thread: compose intro message, then trigger parameter-bound approval on Send Message
      if (url.includes("thread=")) {
        if (text.includes("Sent to @anshuu.design: Hi Anshuu")) {
          return {
            kind: "complete",
            summary: "Verified introductory message delivered to @anshuu.design in Instagram Direct thread.",
            verifiedEvidence: "Post-action screenshot & DOM confirm: Sent to @anshuu.design: Hi Anshuu, great to connect!",
            verificationTarget: { expectedText: "Sent to @anshuu.design: Hi Anshuu" },
          };
        }

        const alreadyDrafted = ctx.compactedState.completedActions.some(
          (a) =>
            a.action === "fill" &&
            (a.target.includes("#dm-draft") || /message/i.test(a.target)),
        );
        if (!alreadyDrafted) {
          return {
            kind: "act",
            confidence: 0.96,
            rationale: "Draft introductory message in conversation input.",
            request: {
              action: "fill",
              selector: "#dm-draft",
              text: "Hi Anshuu, great to connect!",
            },
          };
        }

        return {
          kind: "act",
          confidence: 0.98,
          expectedOutcome: "Sent to @anshuu.design",
          rationale: "Send approved introductory message to @anshuu.design.",
          request: {
            action: "click",
            selector: '[data-testid="send-dm-btn"]',
            target: "Send Message to @anshuu.design",
            verify: {
              expectedText: "Sent to @anshuu.design: Hi Anshuu",
              requireDomChange: true,
              requireVisualChange: true,
            },
          },
        };
      }

      return { kind: "complete", summary: "Finished." };
    };

    // Step C: Resume login handoff -> searches "Anshuu" -> halts at WAITING_FOR_USER with ambiguity candidates!
    const { task: ambiguityTask } = await resumeHumanHandoffTask({
      userId,
      taskId: created.id,
      note: "Logged in to Instagram Web",
      browserManager: manager,
      planner: igPlanner,
    });

    assert.equal(
      ambiguityTask.status,
      "WAITING_FOR_USER",
      `Expected WAITING_FOR_USER at Step C, got ${ambiguityTask.status}: ${ambiguityTask.resultSummary} | data=${JSON.stringify(ambiguityTask.metadata?.executionData)}`,
    );
    assert.ok(ambiguityTask.handoffRequest?.candidates?.length === 2);
    assert.equal(ambiguityTask.handoffRequest.candidates[0].label, "@anshuu.design");

    // Step D: Test Pause / Resume checkpointing cleanly around ambiguity state
    const pausedTask = await pauseMobileAutonomyTask(userId, created.id);
    assert.equal(pausedTask.status, "PAUSED");
    const resumedAfterPause = await resumeMobileAutonomyTask(userId, created.id, {
      autoAdvance: true,
      browserManager: manager,
      planner: igPlanner,
    });
    assert.equal(
      resumedAfterPause.status,
      "WAITING_FOR_USER",
      `Expected WAITING_FOR_USER after pause/resume, got ${resumedAfterPause.status}: ${resumedAfterPause.resultSummary} | data=${JSON.stringify(resumedAfterPause.metadata?.executionData)}`,
    );

    // Step E: User picks @anshuu.design -> opens DM thread -> drafts message -> halts at WAITING_FOR_APPROVAL!
    const { task: approvalTask } = await resumeHumanHandoffTask({
      userId,
      taskId: created.id,
      selectedOption: "@anshuu.design",
      note: "Use @anshuu.design",
      browserManager: manager,
      planner: igPlanner,
    });

    assert.equal(approvalTask.status, "WAITING_FOR_APPROVAL");
    assert.ok(approvalTask.pendingApproval?.paramsHash, "Approval must carry parameter hash");
    assert.equal(
      approvalTask.pendingApproval.actionDetails?.recipient,
      "@anshuu.design",
    );
    assert.match(
      String(approvalTask.pendingApproval.actionDetails?.messagePreview || ""),
      /Hi Anshuu, great to connect!/,
    );

    // Step F: Parameter-bound approval tampering rejection test
    await assert.rejects(
      () =>
        decideTaskApproval({
          userId,
          taskId: created.id,
          approved: true,
          expectedParamsHash: "tampered_hash_deadbeef",
          browserManager: manager,
          planner: igPlanner,
        }),
      /hash changed|invalidation/i,
    );

    // Verify DM was NOT sent before approval
    const preSendDetail = await manager.getSessionDetail(
      userId,
      approvalTask.browserSessionId,
    );
    const preObs = await manager.getLatestObservation(
      userId,
      approvalTask.browserSessionId,
    );
    assert.ok(preSendDetail);
    assert.doesNotMatch(preObs?.dom.visibleTextExcerpt || "", /Sent to @anshuu\.design:/);

    // Step G: Approve with exact paramsHash -> sends DM -> post-action screenshot & DOM verify -> COMPLETED!
    const completedTask = await decideTaskApproval({
      userId,
      taskId: created.id,
      approved: true,
      note: "Confirmed intro message to @anshuu.design",
      expectedParamsHash: approvalTask.pendingApproval.paramsHash,
      browserManager: manager,
      planner: igPlanner,
    });

    assert.equal(completedTask.status, "COMPLETED");
    assert.equal(completedTask.verificationReport?.outcome, "FIXTURE");
    assert.match(
      completedTask.resultSummary || "",
      /@anshuu\.design/,
    );

    // Inspect durable journal steps, model decisions, and DB observations
    const detail = await getMobileAutonomyTaskDetail(userId, created.id);
    assert.ok(detail);
    assert.ok(detail.checkpoints.length >= 2, "Expected multiple durable task checkpoints");
    const journalSteps = await listTaskJournalSteps(userId, created.id);
    assert.ok(journalSteps.length >= 1);
    const modelDecisions = await listTaskModelDecisions(userId, created.id);
    assert.ok(modelDecisions.length >= 1);

    const dbObs = await db
      .select()
      .from(cloudBrowserObservationsTable)
      .where(eq(cloudBrowserObservationsTable.browserSessionId, completedTask.browserSessionId));
    assert.ok(dbObs.length >= 1);
    const dbJournalRows = await db
      .select()
      .from(mobileAutonomyJournalStepsTable)
      .where(eq(mobileAutonomyJournalStepsTable.taskId, created.id));
    assert.ok(dbJournalRows.length >= 1);
    const dbDecisionRows = await db
      .select()
      .from(mobileAutonomyModelDecisionsTable)
      .where(eq(mobileAutonomyModelDecisionsTable.taskId, created.id));
    assert.ok(dbDecisionRows.length >= 1);
  } finally {
    manager.lifecycle.stopReaper();
    if (activeSessionId) {
      await manager.closeSession(userId, activeSessionId).catch(() => undefined);
    }
    await srv.close();
  }
});
