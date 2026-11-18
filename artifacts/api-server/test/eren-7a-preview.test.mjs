import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import express from "express";

import {
  ensureWorkspace,
  writeWorkspaceFile,
} from "../test-dist/local-workspace.mjs";
import {
  EREN_CHROMIUM_LAUNCH_ARGS,
  EREN_MAX_PREVIEW_SCREENSHOTS,
  EREN_MAX_SCREENSHOT_WIDTH,
  EREN_VIEWPORT_PRESETS,
  buildToolResponseParts,
  createBrowserConcurrencyLimiter,
  createInitialErenSessionState,
  executeErenPreviewCheck,
  executeErenPreviewScreenshot,
  executeErenToolCall,
  parseImageDimensions,
  pruneContentsToolResults,
  resolveChromiumExecutable,
  runErenBrowserWorker,
  runErenLoop,
} from "../test-dist/eren.mjs";

async function createPreviewWorkspace(prefix = "eren7a-pv") {
  const ownerId = `${prefix}-user-${randomUUID().slice(0, 8)}`;
  const projectId = `${prefix}-proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(ownerId, projectId);
  return { ownerId, projectId, rootDir };
}

function makeSession(ownerId, projectId, task = "Verify preview tools") {
  return createInitialErenSessionState({
    id: randomUUID(),
    ownerId,
    workspaceOwnerId: ownerId,
    workspaceId: `ws:${projectId}`,
    projectId,
    task,
  });
}

test("FIXTURE: browser path resolver enforces strict fallback order and container-safe launch flags", () => {
  assert.deepEqual(
    [...EREN_CHROMIUM_LAUNCH_ARGS],
    [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu",
    ],
  );

  // 1. PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH wins first
  const r1 = resolveChromiumExecutable({
    env: { PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: "/custom/bin/chrome" },
    fileExists: (p) => p === "/custom/bin/chrome" || p === "/usr/bin/chromium",
    playwrightModulePath: "/fake/playwright-core/index.js",
    resolvePlaywrightBundled: () => "/bundled/chrome",
  });
  assert.equal(r1.executablePath, "/custom/bin/chrome");
  assert.equal(r1.source, "env");
  assert.equal(r1.playwrightAvailable, true);

  // 2. Falls back to /usr/bin/chromium when env var missing or invalid
  const r2 = resolveChromiumExecutable({
    env: { PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: "/nonexistent/chrome" },
    fileExists: (p) => p === "/usr/bin/chromium" || p === "/usr/bin/google-chrome",
    playwrightModulePath: "/fake/playwright-core/index.js",
    resolvePlaywrightBundled: () => "/bundled/chrome",
  });
  assert.equal(r2.executablePath, "/usr/bin/chromium");
  assert.equal(r2.source, "system_chromium");
  assert.deepEqual(r2.checkedPaths.slice(0, 2), ["/nonexistent/chrome", "/usr/bin/chromium"]);

  // 3. Falls back to /usr/bin/chromium-browser
  const r3 = resolveChromiumExecutable({
    env: {},
    fileExists: (p) => p === "/usr/bin/chromium-browser" || p === "/usr/bin/google-chrome",
    playwrightModulePath: "/fake/playwright-core/index.js",
    resolvePlaywrightBundled: () => "/bundled/chrome",
  });
  assert.equal(r3.executablePath, "/usr/bin/chromium-browser");
  assert.equal(r3.source, "system_chromium_browser");

  // 4. Falls back to /usr/bin/google-chrome
  const r4 = resolveChromiumExecutable({
    env: {},
    fileExists: (p) => p === "/usr/bin/google-chrome",
    playwrightModulePath: "/fake/playwright-core/index.js",
    resolvePlaywrightBundled: () => "/bundled/chrome",
  });
  assert.equal(r4.executablePath, "/usr/bin/google-chrome");
  assert.equal(r4.source, "system_google_chrome");

  // 5. Falls back to Playwright bundled chromium.executablePath()
  const r5 = resolveChromiumExecutable({
    env: {},
    fileExists: (p) => p === "/ms-playwright/chromium-123/chrome",
    playwrightModulePath: "/fake/playwright-core/index.js",
    resolvePlaywrightBundled: () => "/ms-playwright/chromium-123/chrome",
  });
  assert.equal(r5.executablePath, "/ms-playwright/chromium-123/chrome");
  assert.equal(r5.source, "playwright_bundled");

  // 6. Graceful skip with diagnostic reason when none exist
  const r6 = resolveChromiumExecutable({
    env: {},
    fileExists: () => false,
    playwrightModulePath: "/fake/playwright-core/index.js",
    resolvePlaywrightBundled: () => "/ms-playwright/missing/chrome",
  });
  assert.equal(r6.executablePath, null);
  assert.equal(r6.source, "none");
  assert.match(String(r6.reason), /NOT VERIFIED/i);
  assert.ok(r6.checkedPaths.includes("/usr/bin/chromium"));
  assert.ok(r6.checkedPaths.includes("/usr/bin/google-chrome"));
  assert.ok(r6.checkedPaths.includes("/ms-playwright/missing/chrome"));
});

test("FIXTURE: concurrency semaphore caps parallel browsers and supports queued AbortSignal cancellation", async () => {
  const limiter = createBrowserConcurrencyLimiter(2);
  let active = 0;
  let peakActive = 0;

  const work = async (ms) =>
    limiter.run(async () => {
      active += 1;
      peakActive = Math.max(peakActive, active);
      await new Promise((r) => setTimeout(r, ms));
      active -= 1;
      return "done";
    });

  // Start 2 slow tasks filling both slots, plus 1 aborted queued task, plus 2 normal queued tasks
  const abortCtrl = new AbortController();
  const p1 = work(120);
  const p2 = work(120);
  const pAborted = limiter.run(async () => "should-not-run", abortCtrl.signal);
  const p3 = work(40);
  const p4 = work(40);

  const statsWhileBusy = limiter.getStats();
  assert.equal(statsWhileBusy.active, 2);
  assert.equal(statsWhileBusy.queued, 3);

  abortCtrl.abort();
  await assert.rejects(pAborted, /aborted/i);

  const results = await Promise.all([p1, p2, p3, p4]);
  assert.deepEqual(results, ["done", "done", "done", "done"]);
  assert.equal(peakActive, 2);
  assert.deepEqual(limiter.getStats(), { maxConcurrent: 2, active: 0, queued: 0 });
});

test("FIXTURE: runErenBrowserWorker cleans up hanging subprocess on timeout and on AbortSignal", async () => {
  const fakeResolution = {
    executablePath: "/usr/bin/chromium",
    source: "system_chromium",
    playwrightAvailable: true,
    playwrightModulePath: "/fake/pw",
    checkedPaths: ["/usr/bin/chromium"],
  };
  const hangingScript = `
    process.stdin.resume();
    process.on("SIGTERM", () => { /* ignore SIGTERM to test SIGKILL escalation */ });
    setInterval(() => {}, 1000);
  `;

  // 1. Timeout cleanup (SIGTERM -> SIGKILL)
  const tStart = Date.now();
  const timeoutRes = await runErenBrowserWorker(
    {
      mode: "check",
      url: "http://127.0.0.1:1/",
      timeoutMs: 500,
      viewport: EREN_VIEWPORT_PRESETS.mobile,
    },
    {
      resolution: fakeResolution,
      timeoutMs: 500,
      killGraceMs: 120,
      workerScriptOverride: hangingScript,
    },
  );
  const timeoutElapsed = Date.now() - tStart;
  assert.equal(timeoutRes.timedOut, true);
  assert.equal(timeoutRes.result, null);
  assert.ok(timeoutElapsed < 2500, `Expected prompt timeout cleanup, took ${timeoutElapsed}ms`);

  // 2. AbortSignal cleanup
  const abortCtrl = new AbortController();
  setTimeout(() => abortCtrl.abort(), 120);
  const aStart = Date.now();
  const abortRes = await runErenBrowserWorker(
    {
      mode: "check",
      url: "http://127.0.0.1:1/",
      timeoutMs: 5_000,
      viewport: EREN_VIEWPORT_PRESETS.mobile,
    },
    {
      resolution: fakeResolution,
      timeoutMs: 5_000,
      killGraceMs: 120,
      signal: abortCtrl.signal,
      workerScriptOverride: hangingScript,
    },
  );
  const abortElapsed = Date.now() - aStart;
  assert.equal(abortRes.aborted, true);
  assert.equal(abortRes.result, null);
  assert.ok(abortElapsed < 2000, `Expected prompt abort cleanup, took ${abortElapsed}ms`);
});

test("FIXTURE: multimodal inlineData parts keep functionResponse base64-free and pruneContentsToolResults strips older images while preserving model thoughtSignature", () => {
  const sampleBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");

  const makeTurnParts = (labelA, labelB) =>
    buildToolResponseParts([
      {
        call: { id: `call-${labelA}`, name: "preview_screenshot", args: { path: "index.html" } },
        ok: true,
        result: {
          ok: true,
          available: true,
          entryPath: "index.html",
          consoleErrorCount: 0,
          screenshots: [
            { label: labelA, width: 1280, height: 800, mimeType: "image/jpeg" },
            { label: labelB, width: 390, height: 844, mimeType: "image/jpeg" },
          ],
        },
        media: [
          {
            mimeType: "image/jpeg",
            data: sampleBase64,
            label: labelA,
            viewport: "desktop",
            cssWidth: 1440,
            cssHeight: 900,
            width: 1280,
            height: 800,
            byteLength: 1024,
            entryPath: "index.html",
          },
          {
            mimeType: "image/jpeg",
            data: sampleBase64,
            label: labelB,
            viewport: "mobile",
            cssWidth: 390,
            cssHeight: 844,
            width: 390,
            height: 844,
            byteLength: 800,
            entryPath: "index.html",
          },
        ],
      },
    ]);

  const turn1Parts = makeTurnParts("turn1-desktop", "turn1-mobile");
  const turn2Parts = makeTurnParts("turn2-desktop", "turn2-mobile");

  // Verify functionResponse has ZERO raw base64 while sibling inlineData carries the images
  const frPart = turn1Parts.find((p) => p.functionResponse);
  assert.ok(frPart);
  assert.equal(JSON.stringify(frPart.functionResponse.response).includes(sampleBase64), false);
  const inlineParts = turn1Parts.filter((p) => p.inlineData);
  assert.equal(inlineParts.length, 2);
  assert.equal(inlineParts[0].inlineData.mimeType, "image/jpeg");
  assert.equal(inlineParts[0].inlineData.data, sampleBase64);

  const history = [
    { role: "user", parts: [{ text: "Build and check UI" }] },
    {
      role: "model",
      parts: [
        { thought: true, text: "Need screenshot 1" },
        {
          thoughtSignature: "sig-turn-1-immutable",
          functionCall: { id: "call-turn1-desktop", name: "preview_screenshot", args: {} },
        },
      ],
    },
    { role: "user", parts: turn1Parts },
    {
      role: "model",
      parts: [
        { thought: true, text: "Need screenshot 2" },
        {
          thoughtSignature: "sig-turn-2-immutable",
          functionCall: { id: "call-turn2-desktop", name: "preview_screenshot", args: {} },
        },
      ],
    },
    { role: "user", parts: turn2Parts },
  ];

  // Prune keeping max 2 inline images -> Turn 1's 2 inlineData stripped, Turn 2's 2 retained
  const pruned = pruneContentsToolResults(history, 6, 2);
  const turn1RemainingImages = pruned[2].parts.filter((p) => p.inlineData);
  const turn2RemainingImages = pruned[4].parts.filter((p) => p.inlineData);
  assert.equal(turn1RemainingImages.length, 0, "Earlier turn inlineData must be stripped");
  assert.equal(turn2RemainingImages.length, 2, "Latest 2 inlineData screenshots must be preserved");

  // Model thoughtSignature parts must be completely untouched
  assert.equal(pruned[1].parts[1].thoughtSignature, "sig-turn-1-immutable");
  assert.equal(pruned[3].parts[1].thoughtSignature, "sig-turn-2-immutable");

  // Verify original history was NOT mutated
  assert.equal(history[2].parts.filter((p) => p.inlineData).length, 2);
});

test("REAL: non-blocking concurrency benchmark — /api/healthz and live SSE respond <100ms while real Chromium captures screenshots", async () => {
  const resolution = resolveChromiumExecutable();
  assert.ok(
    resolution.executablePath && resolution.playwrightAvailable,
    `Expected live Chromium + playwright-core in container, got: ${JSON.stringify(resolution)}`,
  );

  const { ownerId, projectId, rootDir } = await createPreviewWorkspace("eren7a-nonblock");
  const app = express();
  app.get("/api/healthz", (_req, res) => {
    res.json({ ok: true, ts: Date.now() });
  });
  app.get("/api/sse-heartbeat", (req, res) => {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();
    let seq = 0;
    const interval = setInterval(() => {
      seq += 1;
      res.write(`data: ${JSON.stringify({ seq, ts: Date.now() })}\n\n`);
    }, 25);
    req.on("close", () => clearInterval(interval));
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    await writeWorkspaceFile(
      ownerId,
      projectId,
      "index.html",
      `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Non-blocking Benchmark</title>
  <style>
    body { margin: 0; font-family: sans-serif; background: linear-gradient(135deg, #0f172a, #1e293b); color: #f8fafc; padding: 32px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 16px; }
    .card { padding: 20px; border-radius: 12px; background: rgba(255,255,255,0.08); }
  </style>
</head>
<body>
  <header><h1>Cosmic Preview Benchmark</h1></header>
  <main class="grid">
    <section class="card"><h2>Card 1</h2><p>Responsive layout card</p></section>
    <section class="card"><h2>Card 2</h2><p>No horizontal overflow</p></section>
    <section class="card"><h2>Card 3</h2><p>Zero external assets</p></section>
  </main>
</body>
</html>`,
    );

    // Start SSE listener BEFORE starting real headless Chromium capture
    const sseAbort = new AbortController();
    const sseTimestamps = [];
    const ssePromise = (async () => {
      const resp = await fetch(`${baseUrl}/api/sse-heartbeat`, { signal: sseAbort.signal });
      const reader = resp.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          const parts = buf.split("\n\n");
          buf = parts.pop() || "";
          for (const part of parts) {
            if (part.startsWith("data: ")) {
              sseTimestamps.push(Date.now());
            }
          }
        }
      } catch {
        // Expected on abort
      }
    })();

    // Launch real Chromium screenshot capture asynchronously
    let shotDone = false;
    const shotStart = Date.now();
    const shotPromise = executeErenPreviewScreenshot({
      workspaceOwnerId: ownerId,
      projectId,
      path: "index.html",
      viewport: "both",
    }).finally(() => {
      shotDone = true;
    });

    // Continuously poll /api/healthz while Chromium is actively running
    const healthLatencies = [];
    while (!shotDone) {
      const t0 = performance.now();
      const res = await fetch(`${baseUrl}/api/healthz`);
      const body = await res.json();
      const elapsedMs = performance.now() - t0;
      assert.equal(res.status, 200);
      assert.equal(body.ok, true);
      healthLatencies.push(elapsedMs);
      await new Promise((r) => setTimeout(r, 30));
    }

    const shotRes = await shotPromise;
    const shotDurationMs = Date.now() - shotStart;
    sseAbort.abort();
    await ssePromise;

    assert.equal(shotRes.ok, true);
    assert.equal(shotRes.available, true);
    assert.equal(shotRes.screenshots.length, 2);
    assert.equal(shotRes.media.length, 2);
    assert.ok(healthLatencies.length >= 3, `Expected multiple concurrent /api/healthz probes during ${shotDurationMs}ms capture, got ${healthLatencies.length}`);

    const maxHealthMs = Math.max(...healthLatencies);
    const avgHealthMs = healthLatencies.reduce((a, b) => a + b, 0) / healthLatencies.length;
    assert.ok(
      maxHealthMs < 100,
      `Expected /api/healthz max latency < 100ms while Chromium runs, got ${maxHealthMs.toFixed(2)}ms (avg ${avgHealthMs.toFixed(2)}ms)`,
    );

    assert.ok(
      sseTimestamps.length >= 5,
      `Expected live SSE stream to deliver >= 5 heartbeats during Chromium run, got ${sseTimestamps.length}`,
    );
    let maxSseGapMs = 0;
    for (let i = 1; i < sseTimestamps.length; i += 1) {
      maxSseGapMs = Math.max(maxSseGapMs, sseTimestamps[i] - sseTimestamps[i - 1]);
    }
    assert.ok(
      maxSseGapMs < 150,
      `Expected SSE inter-event gap < 150ms (no event-loop freeze), got ${maxSseGapMs}ms`,
    );

    console.log(
      `[REAL CONCURRENCY BENCHMARK] Chromium capture=${shotDurationMs}ms | /api/healthz probes=${healthLatencies.length} avg=${avgHealthMs.toFixed(2)}ms max=${maxHealthMs.toFixed(2)}ms | SSE heartbeats=${sseTimestamps.length} maxGap=${maxSseGapMs}ms`,
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("REAL: preview_screenshot exact 2-call cap (no off-by-one) + multimodal Gemini inlineData delivery + context pruning in runErenLoop", async () => {
  const { ownerId, projectId, rootDir } = await createPreviewWorkspace("eren7a-cap");
  try {
    await writeWorkspaceFile(
      ownerId,
      projectId,
      "index.html",
      `<!doctype html><html><head><title>Cap Test Page</title></head><body><h1>Visual Cap Test</h1><p>Testing exact 2-call cap.</p></body></html>`,
    );

    const observedContentsPerTurn = [];
    let modelTurn = 0;

    const mockClient = {
      async generateTurn(input) {
        observedContentsPerTurn.push(structuredClone(input.contents));
        modelTurn += 1;
        if (modelTurn === 1) {
          return {
            content: {
              role: "model",
              parts: [
                { text: "Taking first visual screenshot (desktop + mobile)." },
                {
                  thoughtSignature: "sig-cap-1",
                  functionCall: {
                    id: "shot-1",
                    name: "preview_screenshot",
                    args: { path: "index.html", viewport: "both" },
                  },
                },
              ],
            },
          };
        }
        if (modelTurn === 2) {
          return {
            content: {
              role: "model",
              parts: [
                { text: "Taking second visual screenshot (mobile PNG)." },
                {
                  thoughtSignature: "sig-cap-2",
                  functionCall: {
                    id: "shot-2",
                    name: "preview_screenshot",
                    args: { path: "index.html", viewport: "mobile", format: "png" },
                  },
                },
              ],
            },
          };
        }
        if (modelTurn === 3) {
          return {
            content: {
              role: "model",
              parts: [
                { text: "Attempting third screenshot to verify cap enforcement." },
                {
                  thoughtSignature: "sig-cap-3",
                  functionCall: {
                    id: "shot-3",
                    name: "preview_screenshot",
                    args: { path: "index.html", viewport: "mobile" },
                  },
                },
              ],
            },
          };
        }
        return {
          content: {
            role: "model",
            parts: [{ text: "Verified screenshots with real headless Chromium." }],
          },
        };
      },
    };

    const session = makeSession(ownerId, projectId, "Verify screenshot cap and vision");
    const done = await runErenLoop({
      session,
      modelClient: mockClient,
      config: { maxTurns: 6, maxInlineImagesInContext: 2 },
    });

    assert.equal(done.status, "completed");
    assert.equal(done.previewScreenshotCount, EREN_MAX_PREVIEW_SCREENSHOTS);
    assert.equal(observedContentsPerTurn.length, 4);

    // Turn 2 received Turn 1's screenshot response: ok=true, used=1, 2 real JPEG inlineData parts, ZERO base64 in functionResponse!
    const turn2UserTurn = observedContentsPerTurn[1][observedContentsPerTurn[1].length - 1];
    assert.equal(turn2UserTurn.role, "user");
    const fr1 = turn2UserTurn.parts.find((p) => p.functionResponse?.id === "shot-1")?.functionResponse;
    assert.ok(fr1);
    assert.equal(fr1.response.ok, true);
    assert.equal(fr1.response.available, true);
    assert.equal(fr1.response.used, 1);
    assert.equal(fr1.response.attachedImageCount, 2);
    assert.equal(fr1.response.screenshots.length, 2);
    assert.equal(fr1.response.desktopScreenshotBase64, undefined);
    assert.equal(fr1.response.mobileScreenshotBase64, undefined);
    assert.ok(JSON.stringify(fr1.response).length < 4000, "functionResponse JSON must remain compact");

    const turn2Images = turn2UserTurn.parts.filter((p) => p.inlineData);
    assert.equal(turn2Images.length, 2);
    for (const imgPart of turn2Images) {
      assert.equal(imgPart.inlineData.mimeType, "image/jpeg");
      const buf = Buffer.from(imgPart.inlineData.data, "base64");
      assert.equal(buf[0], 0xff);
      assert.equal(buf[1], 0xd8);
      const dims = parseImageDimensions(buf, "image/jpeg");
      assert.ok(dims && dims.width <= EREN_MAX_SCREENSHOT_WIDTH, `Expected width <= 1280, got ${JSON.stringify(dims)}`);
    }

    // Turn 3 received Turn 2's screenshot response (2nd call MUST SUCCEED — off-by-one fixed!)
    const turn3Contents = observedContentsPerTurn[2];
    const turn3UserTurn = turn3Contents[turn3Contents.length - 1];
    const fr2 = turn3UserTurn.parts.find((p) => p.functionResponse?.id === "shot-2")?.functionResponse;
    assert.ok(fr2);
    assert.equal(fr2.response.ok, true, "2nd preview_screenshot call must succeed");
    assert.equal(fr2.response.available, true);
    assert.equal(fr2.response.used, 2);
    assert.equal(fr2.response.attachedImageCount, 1);

    const turn3Images = turn3UserTurn.parts.filter((p) => p.inlineData);
    assert.equal(turn3Images.length, 1);
    assert.equal(turn3Images[0].inlineData.mimeType, "image/png");
    const pngBuf = Buffer.from(turn3Images[0].inlineData.data, "base64");
    assert.deepEqual([...pngBuf.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
    const pngDims = parseImageDimensions(pngBuf, "image/png");
    assert.deepEqual(pngDims, { width: 390, height: 844 });

    // Context pruning: across Turn 3 contents (which had 2 images from turn 1 + 1 from turn 2 = 3 total),
    // only the latest 2 inlineData parts remain in active context!
    const totalInlineInTurn3 = turn3Contents
      .filter((c) => c.role === "user")
      .flatMap((c) => c.parts)
      .filter((p) => p.inlineData).length;
    assert.equal(totalInlineInTurn3, 2, "Pruning must keep only latest 2 inlineData images in context");

    // Turn 4 received Turn 3's response: 3rd call MUST be rejected with clear cap message!
    const turn4UserTurn = observedContentsPerTurn[3][observedContentsPerTurn[3].length - 1];
    const fr3 = turn4UserTurn.parts.find((p) => p.functionResponse?.id === "shot-3")?.functionResponse;
    assert.ok(fr3);
    assert.equal(fr3.response.ok, false);
    assert.equal(fr3.response.capReached, true);
    assert.match(String(fr3.response.error), /cap is 2/i);
    assert.equal(turn4UserTurn.parts.filter((p) => p.inlineData).length, 0);

    // Verify UI SSE tool_completed event received compact previewThumbnailBase64 without polluting Gemini functionResponse
    const completedShotEvent = done.events.find(
      (e) => e.type === "tool_completed" && e.tool === "preview_screenshot" && e.toolCallId === "shot-1",
    );
    assert.ok(completedShotEvent?.output?.previewThumbnailBase64);
    assert.equal(completedShotEvent.output.previewThumbnailMimeType, "image/jpeg");

    // Also test race-free cap enforcement when 3 preview_screenshot calls arrive in parallel
    const parallelSession = makeSession(ownerId, projectId, "Parallel cap check");
    const readSet = new Set();
    const parallelResults = await Promise.all([
      executeErenToolCall({
        session: parallelSession,
        readSet,
        toolName: "preview_screenshot",
        args: { path: "index.html", viewport: "mobile" },
        config: {
          previewScreenshotRunner: async () => ({
            ok: true,
            available: true,
            screenshots: [],
          }),
        },
      }),
      executeErenToolCall({
        session: parallelSession,
        readSet,
        toolName: "preview_screenshot",
        args: { path: "index.html", viewport: "mobile" },
        config: {
          previewScreenshotRunner: async () => ({
            ok: true,
            available: true,
            screenshots: [],
          }),
        },
      }),
      executeErenToolCall({
        session: parallelSession,
        readSet,
        toolName: "preview_screenshot",
        args: { path: "index.html", viewport: "mobile" },
        config: {
          previewScreenshotRunner: async () => ({
            ok: true,
            available: true,
            screenshots: [],
          }),
        },
      }),
    ]);
    const succeededCount = parallelResults.filter((r) => r.ok).length;
    const capRejectedCount = parallelResults.filter((r) => !r.ok && r.result.capReached === true).length;
    assert.equal(succeededCount, 2);
    assert.equal(capRejectedCount, 1);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("REAL: live headless Chromium E2E across preview_check, preview_screenshot (desktop/tablet/mobile), and preview_interact (console/page errors, external block, overflow, DOM)", async () => {
  const { ownerId, projectId, rootDir } = await createPreviewWorkspace("eren7a-e2e");
  try {
    await writeWorkspaceFile(
      ownerId,
      projectId,
      "index.html",
      `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Eren 7A Live Fixture</title>
  <style>
    body { margin: 0; font-family: sans-serif; background: #111827; color: #f9fafb; padding: 16px; }
    .wide-banner { width: 520px; background: #1d4ed8; padding: 12px; }
  </style>
</head>
<body>
  <header><h1>Live Fixture Header</h1></header>
  <main>
    <div class="wide-banner">Intentional 520px box overflows 390px mobile but fits 768px/1440px</div>
    <input id="name-input" type="text" placeholder="Enter name" />
    <button id="greet-btn" type="button">Greet</button>
    <p id="output">Idle</p>
  </main>
  <script>
    console.error("EREN_TEST_CONSOLE_ERROR");
    fetch("https://external-blocked.example.invalid/ping").catch(() => {});
    setTimeout(() => { throw new Error("EREN_TEST_UNCAUGHT_PAGE_ERROR"); }, 20);
    document.getElementById("greet-btn").addEventListener("click", () => {
      const val = document.getElementById("name-input").value || "World";
      document.getElementById("output").textContent = "Hello, " + val + "!";
    });
  </script>
</body>
</html>`,
    );

    // 1. preview_check at mobile 390x844 (should detect overflow, consoleError, pageError, blocked external request)
    const mobileCheck = await executeErenPreviewCheck({
      workspaceOwnerId: ownerId,
      projectId,
      path: "index.html",
      viewport: "mobile",
    });
    assert.equal(mobileCheck.ok, true);
    assert.equal(mobileCheck.available, true);
    assert.equal(mobileCheck.previewServerUsed, true);
    assert.equal(mobileCheck.device, "390px");
    assert.equal(mobileCheck.pageTitle, "Eren 7A Live Fixture");
    assert.equal(mobileCheck.horizontalOverflow, true, "520px box must overflow 390px mobile");
    assert.ok(mobileCheck.consoleErrors.some((e) => e.includes("EREN_TEST_CONSOLE_ERROR")));
    assert.ok(mobileCheck.pageErrors.some((e) => e.includes("EREN_TEST_UNCAUGHT_PAGE_ERROR")));
    assert.ok(
      mobileCheck.failedRequests.some((r) => r.includes("external-blocked.example.invalid")),
      `Expected external request to be blocked and recorded, got: ${JSON.stringify(mobileCheck.failedRequests)}`,
    );
    assert.ok(mobileCheck.outline.some((item) => item.includes("Live Fixture Header")));
    assert.equal(mobileCheck.domSummary.buttons, 1);
    assert.equal(mobileCheck.domSummary.inputs, 1);

    // 2. preview_check at tablet 768x1024 (520px box fits cleanly, no overflow)
    const tabletCheck = await executeErenPreviewCheck({
      workspaceOwnerId: ownerId,
      projectId,
      path: "index.html",
      viewport: "tablet",
    });
    assert.equal(tabletCheck.ok, true);
    assert.equal(tabletCheck.device, "768px");
    assert.equal(tabletCheck.horizontalOverflow, false, "520px box should not overflow 768px tablet");

    // 3. preview_screenshot across all 3 safe presets (desktop 1440->1280, tablet 768, mobile 390)
    const shotAll = await executeErenPreviewScreenshot({
      workspaceOwnerId: ownerId,
      projectId,
      path: "index.html",
      viewport: "all",
      format: "jpeg",
    });
    assert.equal(shotAll.ok, true);
    assert.equal(shotAll.available, true);
    assert.equal(shotAll.overflow390px, true);
    assert.equal(shotAll.screenshots.length, 3);
    assert.equal(shotAll.media.length, 3);

    const desktopMeta = shotAll.screenshots.find((s) => s.viewport === "desktop");
    const tabletMeta = shotAll.screenshots.find((s) => s.viewport === "tablet");
    const mobileMeta = shotAll.screenshots.find((s) => s.viewport === "mobile");
    assert.ok(desktopMeta && desktopMeta.cssWidth === 1440 && desktopMeta.width <= EREN_MAX_SCREENSHOT_WIDTH);
    assert.ok(tabletMeta && tabletMeta.width === 768 && tabletMeta.height === 1024);
    assert.ok(mobileMeta && mobileMeta.width === 390 && mobileMeta.height === 844);

    // 4. preview_interact via executeErenToolCall (type + click + assert_text + set_viewport preset + screenshot)
    const session = makeSession(ownerId, projectId, "Run live preview_interact");
    const interactOutcome = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "preview_interact",
      args: {
        path: "index.html",
        steps: [
          { action: "type", selector: "#name-input", text: "Eren" },
          { action: "click", selector: "#greet-btn" },
          { action: "assert_text", selector: "#output", text: "Hello, Eren!" },
          { action: "set_viewport", preset: "mobile" },
          { action: "screenshot" },
        ],
      },
    });
    assert.equal(interactOutcome.ok, true);
    assert.equal(interactOutcome.result.available, true);
    assert.equal(interactOutcome.result.previewServerUsed, true);
    assert.equal(interactOutcome.result.stepResults.length, 5);
    assert.match(String(interactOutcome.result.bodyTextSnapshot), /Hello, Eren!/);
    assert.equal(interactOutcome.result.attachedImageCount, 1);
    assert.equal(interactOutcome.media?.length, 1);
    assert.equal(interactOutcome.media[0].mimeType, "image/jpeg");
    // Ensure result JSON contains NO raw base64 string!
    assert.equal(
      JSON.stringify(interactOutcome.result).includes(interactOutcome.media[0].data.slice(0, 40)),
      false,
      "preview_interact functionResponse result must NOT contain raw base64",
    );
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});
