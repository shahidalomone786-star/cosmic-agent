import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";

import {
  ErenGeminiClient,
  EREN_PREVIEW_CSP,
  MAX_PROCESSES_PER_PROJECT,
  attachErenPreviewWebSocketHandler,
  createErenPreviewHttpHandler,
  createErenPreviewToken,
  createInitialErenSessionState,
  createLiveStreamLimiter,
  filterForwardCookies,
  getErenPreviewProjectInfo,
  getRunningProcessForProject,
  getRunningProcessesForProject,
  getTerminalMode,
  isShellTerminalMode,
  reapIdleProcesses,
  runCommand,
  runErenLoop,
  sanitizePreviewSetCookie,
  startProcessWithPort,
  stopProcess,
  stopProcessesForProject,
  subscribeErenSessionEvents,
  subscribeProcessUpdates,
  touchProcessActivity,
} from "../test-dist/eren.mjs";
import { ensureWorkspace } from "../test-dist/local-workspace.mjs";

async function withTerminalMode(mode, fn) {
  const prev = process.env.EREN_TERMINAL_MODE;
  if (mode === undefined) delete process.env.EREN_TERMINAL_MODE;
  else process.env.EREN_TERMINAL_MODE = mode;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.EREN_TERMINAL_MODE;
    else process.env.EREN_TERMINAL_MODE = prev;
  }
}

/**
 * Minimal RFC 6455 masked client text frame encoder (for real WS upgrade & echo verification).
 */
function encodeWsClientTextFrame(text) {
  const payload = Buffer.from(text, "utf8");
  assert.ok(payload.length < 126, "Test helper supports payloads < 126 bytes");
  const mask = randomBytes(4);
  const frame = Buffer.alloc(2 + 4 + payload.length);
  frame[0] = 0x81; // FIN + text opcode
  frame[1] = 0x80 | payload.length; // MASK bit + length
  mask.copy(frame, 2);
  for (let i = 0; i < payload.length; i += 1) {
    frame[6 + i] = payload[i] ^ mask[i % 4];
  }
  return frame;
}

/**
 * Minimal RFC 6455 server unmasked text frame decoder.
 */
function decodeWsServerTextFrame(buf) {
  if (buf.length < 2) return null;
  const opcode = buf[0] & 0x0f;
  if (opcode !== 0x01) return null;
  const len = buf[1] & 0x7f;
  if (len >= 126 || buf.length < 2 + len) return null;
  return buf.subarray(2, 2 + len).toString("utf8");
}

/**
 * Opens a real raw TCP WebSocket upgrade against `127.0.0.1:port`, sends a message,
 * and returns the HTTP upgrade response status/headers plus echoed text payload.
 */
async function performRealWebSocketRoundTrip({ port, reqPath, message, extraHeaders = {} }) {
  const wsKey = randomBytes(16).toString("base64");
  const expectedAccept = createHash("sha1")
    .update(`${wsKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest("base64");

  return await new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("WebSocket round-trip timed out"));
    }, 5_000);

    let buffer = Buffer.alloc(0);
    let handshakeComplete = false;
    let statusLine = "";
    let headersRaw = "";

    socket.once("connect", () => {
      const lines = [
        `GET ${reqPath} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${wsKey}`,
        "Sec-WebSocket-Version: 13",
        ...Object.entries(extraHeaders).map(([k, v]) => `${k}: ${v}`),
      ];
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
    });

    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!handshakeComplete) {
        const sepIdx = buffer.indexOf("\r\n\r\n");
        if (sepIdx === -1) return;
        const headerBlock = buffer.subarray(0, sepIdx).toString("utf8");
        buffer = buffer.subarray(sepIdx + 4);
        const lines = headerBlock.split("\r\n");
        statusLine = lines[0] ?? "";
        headersRaw = lines.slice(1).join("\r\n");
        handshakeComplete = true;

        if (!statusLine.includes("101")) {
          clearTimeout(timer);
          socket.destroy();
          resolve({ statusLine, headersRaw, echoed: null, expectedAccept });
          return;
        }
        socket.write(encodeWsClientTextFrame(message));
      }

      if (handshakeComplete && buffer.length >= 2) {
        const echoed = decodeWsServerTextFrame(buffer);
        if (echoed !== null) {
          clearTimeout(timer);
          socket.destroy();
          resolve({ statusLine, headersRaw, echoed, expectedAccept });
        }
      }
    });

    socket.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

/**
 * Reusable mock full-stack HTTP + WebSocket Node.js server script (runs inside workspace).
 * Supports POST/PUT/PATCH/DELETE JSON echo, Set-Cookie scoping verification, header echo,
 * and RFC 6455 WebSocket upgrade + message echo.
 */
const MOCK_FULLSTACK_SERVER_SOURCE = `
const http = require("node:http");
const crypto = require("node:crypto");

const items = [];
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const rawBody = Buffer.concat(chunks).toString("utf8");
    let parsedBody = rawBody;
    try { parsedBody = rawBody ? JSON.parse(rawBody) : null; } catch {}

    if (req.url === "/api/login" && req.method === "POST") {
      res.setHeader("Set-Cookie", [
        "preview_auth=token123; Domain=evil.example; Path=/; HttpOnly",
        "cosmic_session=hijack_attempt; Path=/",
      ]);
      res.setHeader("Content-Type", "application/json");
      res.statusCode = 200;
      res.end(JSON.stringify({
        ok: true,
        method: req.method,
        body: parsedBody,
        seenCookie: req.headers.cookie || null,
        seenHostSessionHeader: req.headers["x-cosmic-session"] || null,
      }));
      return;
    }

    if (req.url.startsWith("/api/items")) {
      if (req.method === "POST") {
        const entry = { id: items.length + 1, ...(parsedBody && typeof parsedBody === "object" ? parsedBody : { raw: rawBody }) };
        items.push(entry);
        res.statusCode = 201;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ ok: true, method: "POST", item: entry, count: items.length }));
        return;
      }
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({
        ok: true,
        method: req.method,
        url: req.url,
        body: parsedBody,
        seenCookie: req.headers.cookie || null,
        seenAuth: req.headers.authorization || null,
        seenHostSessionHeader: req.headers["x-cosmic-session"] || null,
      }));
      return;
    }

    res.statusCode = 200;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end("<html><body><h1>FULLSTACK_LIVE</h1></body></html>");
  });
});

server.on("upgrade", (req, socket) => {
  const key = req.headers["sec-websocket-key"];
  if (!key) {
    socket.destroy();
    return;
  }
  const accept = crypto
    .createHash("sha1")
    .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
    .digest("base64");
  const cookieHeader = String(req.headers.cookie || "");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\\r\\n" +
    "Upgrade: websocket\\r\\n" +
    "Connection: Upgrade\\r\\n" +
    "Sec-WebSocket-Accept: " + accept + "\\r\\n" +
    "X-Seen-Cookie: " + cookieHeader + "\\r\\n\\r\\n"
  );

  socket.on("data", (buf) => {
    if (buf.length < 6) return;
    const masked = (buf[1] & 0x80) !== 0;
    const len = buf[1] & 0x7f;
    if (!masked || len >= 126 || buf.length < 6 + len) return;
    const mask = buf.subarray(2, 6);
    const decoded = Buffer.alloc(len);
    for (let i = 0; i < len; i += 1) {
      decoded[i] = buf[6 + i] ^ mask[i % 4];
    }
    const reply = Buffer.from("ECHO:" + decoded.toString("utf8"), "utf8");
    const out = Buffer.alloc(2 + reply.length);
    out[0] = 0x81;
    out[1] = reply.length;
    reply.copy(out, 2);
    socket.write(out);
  });
});

const port = Number(process.env.PORT);
server.listen(port, "127.0.0.1", () => {
  console.log("FULLSTACK_SERVER_READY:" + port);
});
`;

async function waitForPreviewHttp200(url, maxAttempts = 30) {
  for (let i = 0; i < maxAttempts; i += 1) {
    try {
      const res = await fetch(url);
      if (res.status === 200) return res;
    } catch {
      // retry until server binds
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error(`Preview URL ${url} did not return 200 in time`);
}

// ============================================================================
// 1. FIXTURE: True Gemini SSE Streaming Adapter + Function Call Buffering
// ============================================================================

test("FIXTURE: ErenGeminiClient streams SSE chunks via :streamGenerateContent?alt=sse in real time and buffers complete functionCalls", async () => {
  const prevKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "test-fixture-gemini-key";

  const seenUrls = [];
  const seenHeaders = [];
  const emittedChunks = [];
  const encoder = new TextEncoder();
  let streamClosedAt = 0;

  const mockFetch = async (url, init) => {
    seenUrls.push(String(url));
    seenHeaders.push(init?.headers ?? {});
    const stream = new ReadableStream({
      async start(controller) {
        // Frame 1: thought (must NOT stream to narration) + first narration token
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              responseId: "resp-sse-1",
              modelVersion: "gemini-2.5-flash",
              candidates: [
                {
                  content: {
                    role: "model",
                    parts: [
                      { text: "Internal chain of thought...", thought: true },
                      { text: "Checking " },
                    ],
                  },
                },
              ],
            })}\n\n`,
          ),
        );
        await new Promise((r) => setTimeout(r, 50));

        // Frame 2: second narration token
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              candidates: [
                {
                  content: {
                    role: "model",
                    parts: [{ text: "workspace files now." }],
                  },
                },
              ],
            })}\n\n`,
          ),
        );
        await new Promise((r) => setTimeout(r, 50));

        // Frame 3: complete functionCall + thoughtSignature + usageMetadata
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              candidates: [
                {
                  content: {
                    role: "model",
                    parts: [
                      {
                        functionCall: {
                          id: "fc-stream-1",
                          name: "read_file",
                          args: { path: "index.html" },
                        },
                        thoughtSignature: "sig-stream-abc",
                      },
                    ],
                  },
                  finishReason: "STOP",
                },
              ],
              usageMetadata: {
                promptTokenCount: 120,
                cachedContentTokenCount: 40,
                candidatesTokenCount: 25,
                totalTokenCount: 145,
              },
            })}\n\n`,
          ),
        );
        streamClosedAt = Date.now();
        controller.close();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: { "Content-Type": "text/event-stream; charset=utf-8" },
    });
  };

  const origFetch = globalThis.fetch;
  globalThis.fetch = mockFetch;
  try {
    const client = new ErenGeminiClient();
    const startedAt = Date.now();
    const result = await client.generateTurn({
      model: "gemini-2.5-flash",
      systemInstruction: "You are Eren.",
      tools: [],
      contents: [{ role: "user", parts: [{ text: "Read index.html" }] }],
      deadlineAt: Date.now() + 10_000,
      onNarrationChunk: (chunk) => {
        emittedChunks.push({ text: chunk, at: Date.now() });
      },
    });

    assert.equal(seenUrls.length, 1);
    assert.match(seenUrls[0], /:streamGenerateContent\?alt=sse$/);
    assert.equal(seenUrls[0].includes("key="), false);
    assert.equal(seenHeaders[0]["x-goog-api-key"], "test-fixture-gemini-key");

    // Chunks must arrive incrementally BEFORE stream closes
    assert.deepEqual(
      emittedChunks.map((c) => c.text),
      ["Checking ", "workspace files now."],
    );
    assert.ok(emittedChunks[0].at - startedAt < 500, "First chunk must arrive well under 1s");
    assert.ok(
      emittedChunks[0].at < streamClosedAt,
      "First chunk must be emitted before SSE stream finishes",
    );
    assert.ok(
      emittedChunks[1].at > emittedChunks[0].at,
      "Chunks must stream incrementally rather than all at once",
    );

    // Thought part preserved separately, prose merged, functionCall + signature buffered intact
    const parts = result.content.parts;
    assert.equal(parts.length, 3);
    assert.equal(parts[0].thought, true);
    assert.equal(parts[0].text, "Internal chain of thought...");
    assert.equal(parts[1].text, "Checking workspace files now.");
    assert.equal(parts[2].functionCall?.name, "read_file");
    assert.deepEqual(parts[2].functionCall?.args, { path: "index.html" });
    assert.equal(parts[2].thoughtSignature, "sig-stream-abc");
    assert.equal(result.usage?.inputTokens, 120);
    assert.equal(result.usage?.cachedTokens, 40);
    assert.equal(result.usage?.outputTokens, 25);
  } finally {
    globalThis.fetch = origFetch;
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
  }
});

// ============================================================================
// 2. REAL: Live Terminal Streaming Before Exit + Runaway Spam Cap + SSE
// ============================================================================

test("REAL: runCommand emits live stdout/stderr chunks BEFORE process exits and caps runaway spam in real time", async () => {
  const ownerId = `live-term-${randomUUID().slice(0, 8)}`;
  const projectId = `live-proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(ownerId, projectId);

  try {
    await withTerminalMode("shell", async () => {
      const received = [];
      const res = await runCommand({
        userId: ownerId,
        projectId,
        command: `node -e "console.log('LIVE_LINE_1'); setTimeout(() => { console.error('LIVE_ERR_2'); }, 120); setTimeout(() => { console.log('LIVE_LINE_3'); }, 240);"`,
        onOutput: (chunk) => {
          received.push({ ...chunk, at: Date.now() });
        },
      });
      const finishedAt = Date.now();

      assert.equal(res.ok, true);
      assert.equal(res.exitCode, 0);
      const firstStdout = received.find((c) => c.stream === "stdout" && c.text.includes("LIVE_LINE_1"));
      const stderrChunk = received.find((c) => c.stream === "stderr" && c.text.includes("LIVE_ERR_2"));
      const lastStdout = received.find((c) => c.stream === "stdout" && c.text.includes("LIVE_LINE_3"));

      assert.ok(firstStdout, "Expected LIVE_LINE_1 via onOutput");
      assert.ok(stderrChunk, "Expected LIVE_ERR_2 via onOutput stderr");
      assert.ok(lastStdout, "Expected LIVE_LINE_3 via onOutput");
      assert.ok(
        finishedAt - firstStdout.at >= 120,
        `First stdout chunk must arrive live before exit (delta=${finishedAt - firstStdout.at}ms)`,
      );

      // Runaway spam capping test (real 200KB stdout generator)
      const spamChunks = [];
      const spamRes = await runCommand({
        userId: ownerId,
        projectId,
        command: `node -e "for (let i = 0; i < 4000; i++) console.log('SPAM_ROW_' + i + '_' + 'X'.repeat(50));"`,
        liveStreamOptions: {
          maxTotalBytes: 2048,
          maxChunkBytes: 512,
          maxChunksPerWindow: 6,
          windowMs: 5000,
        },
        onOutput: (chunk) => spamChunks.push(chunk),
      });

      assert.equal(spamRes.ok, true);
      assert.equal(spamRes.liveStreamTruncated, true);
      const totalStreamedChars = spamChunks.reduce((acc, c) => acc + c.text.length, 0);
      assert.ok(
        totalStreamedChars < 4096,
        `Runaway console spam must be capped in real time (got ${totalStreamedChars} chars)`,
      );
      assert.ok(
        spamChunks.some((c) => c.truncated),
        "At least one live chunk should report truncated=true",
      );

      // Unit check on createLiveStreamLimiter rate window notice
      const rateChunks = [];
      const limiter = createLiveStreamLimiter((c) => rateChunks.push(c), {
        maxTotalBytes: 10_000,
        maxChunkBytes: 256,
        maxChunksPerWindow: 2,
        windowMs: 5_000,
      });
      limiter.push("stdout", "a");
      limiter.push("stdout", "b");
      limiter.push("stdout", "c");
      limiter.push("stdout", "d");
      assert.equal(limiter.wasTruncated(), true);
      assert.ok(rateChunks.some((c) => c.text.includes("rate-throttled")));
    });
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 3. REAL: Full-HTTP Proxy (POST/PUT/PATCH/DELETE), Cookie Sandbox & WS HMR
// ============================================================================

test("REAL: Preview proxy forwards POST/PUT/PATCH/DELETE, isolates host cookies, scopes Set-Cookie, and proxies WebSocket upgrades", async () => {
  const ownerId = `proxy-full-${randomUUID().slice(0, 8)}`;
  const projectId = `proxy-proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(ownerId, projectId);
  await fs.writeFile(path.join(rootDir, "server.cjs"), MOCK_FULLSTACK_SERVER_SOURCE, "utf8");

  const previewServer = http.createServer(createErenPreviewHttpHandler());
  attachErenPreviewWebSocketHandler(previewServer);
  await new Promise((resolve) => previewServer.listen(0, "127.0.0.1", resolve));
  const proxyPort = previewServer.address().port;
  const proxyOrigin = `http://127.0.0.1:${proxyPort}`;

  try {
    await withTerminalMode("shell", async () => {
      const { token } = createErenPreviewToken({ ownerId, projectId });
      const basePrefix = `/api/eren/preview/${encodeURIComponent(token)}`;

      // Before dev server starts: static fallback still blocks POST with 405
      const staticPost = await fetch(`${proxyOrigin}${basePrefix}/api/items`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "blocked" }),
      });
      assert.equal(staticPost.status, 405);

      // Invalid token rejected on WS upgrade with 403
      const badWs = await performRealWebSocketRoundTrip({
        port: proxyPort,
        reqPath: `/api/eren/preview/invalid.token/hmr`,
        message: "NOPE",
      });
      assert.match(badWs.statusLine, /403/);

      // Start real mock full-stack HTTP + WS server
      const started = await startProcessWithPort({
        userId: ownerId,
        projectId,
        name: "eren-preview-dev",
        command: "node server.cjs",
      });
      assert.ok(started.port > 0);

      await waitForPreviewHttp200(`${proxyOrigin}${basePrefix}/`);

      // POST JSON mutation through preview proxy
      const postRes = await fetch(`${proxyOrigin}${basePrefix}/api/items`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: "cosmic_session=SUPER_SECRET_HOST; app_theme=dark",
          "X-Cosmic-Session": "SUPER_SECRET_HOST",
          Authorization: "Bearer app-jwt-123",
        },
        body: JSON.stringify({ title: "Milk", qty: 2 }),
      });
      assert.equal(postRes.status, 201);
      assert.equal(postRes.headers.get("content-security-policy"), EREN_PREVIEW_CSP);
      const postJson = await postRes.json();
      assert.equal(postJson.ok, true);
      assert.equal(postJson.method, "POST");
      assert.equal(postJson.item.title, "Milk");
      assert.equal(postJson.item.qty, 2);

      // PUT / PATCH / DELETE mutations + header/cookie boundary check
      for (const method of ["PUT", "PATCH", "DELETE"]) {
        const res = await fetch(`${proxyOrigin}${basePrefix}/api/items/1`, {
          method,
          headers: {
            "Content-Type": "application/json",
            Cookie: "cosmic_session=HOST_TOKEN; pix_studio_handoff=PIX_SECRET; app_sid=USER_OK",
            "X-Cosmic-Session": "HOST_TOKEN",
            Authorization: "Bearer preview-app-token",
          },
          body: JSON.stringify({ op: method }),
        });
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.method, method);
        assert.equal(body.body.op, method);
        assert.equal(body.seenHostSessionHeader, null, "Host session header must never reach upstream");
        assert.equal(body.seenCookie, "app_sid=USER_OK", "Host cookies must be stripped; app cookies forwarded");
        assert.equal(body.seenAuth, "Bearer preview-app-token");
      }

      // Login POST with Set-Cookie scoping verification
      const loginRes = await fetch(`${proxyOrigin}${basePrefix}/api/login`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: "cosmic_session=HOST_SECRET; app_pref=1",
        },
        body: JSON.stringify({ email: "dev@example.com" }),
      });
      assert.equal(loginRes.status, 200);
      const loginJson = await loginRes.json();
      assert.equal(loginJson.seenCookie, "app_pref=1");
      const setCookieHeader = loginRes.headers.get("set-cookie") ?? "";
      assert.match(setCookieHeader, /preview_auth=token123/);
      assert.match(setCookieHeader, /HttpOnly/i);
      assert.match(setCookieHeader, /SameSite=Lax/i);
      assert.ok(setCookieHeader.includes(`Path=${basePrefix}`), `Set-Cookie must be scoped to ${basePrefix}`);
      assert.doesNotMatch(setCookieHeader, /Domain=/i);
      assert.doesNotMatch(setCookieHeader, /cosmic_session=/i);

      // Transparent WebSocket (HMR) upgrade + bidirectional frame echo
      const wsResult = await performRealWebSocketRoundTrip({
        port: proxyPort,
        reqPath: `${basePrefix}/vite-hmr?t=1`,
        message: "HMR_PING_42",
        extraHeaders: {
          Cookie: "cosmic_session=HOST_LEAK; ws_app=ok",
        },
      });
      assert.match(wsResult.statusLine, /101 Switching Protocols/);
      assert.ok(wsResult.headersRaw.includes(wsResult.expectedAccept));
      assert.equal(wsResult.echoed, "ECHO:HMR_PING_42");
      assert.match(wsResult.headersRaw, /X-Seen-Cookie: ws_app=ok/);
      assert.doesNotMatch(wsResult.headersRaw, /cosmic_session/);

      // Direct unit assertions on cookie helpers
      assert.equal(filterForwardCookies("cosmic_session=a; __Host-x=b; app=1"), "app=1");
      const scoped = sanitizePreviewSetCookie(
        ["session=xyz; Domain=example.com; Path=/admin; SameSite=None", "cosmic_session=bad"],
        "/api/eren/preview/tok123",
      );
      assert.deepEqual(scoped, ["session=xyz; Path=/api/eren/preview/tok123; SameSite=Lax"]);
    });
  } finally {
    stopProcessesForProject(projectId, ownerId);
    await new Promise((resolve) => previewServer.close(resolve));
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 4. REAL: Multi-Process Concurrency + Mocked TTL Idle Reaper
// ============================================================================

test("REAL: 2-3 concurrent processes run simultaneously, survive active periods, and are terminated by Idle Reaper after mocked TTL", async () => {
  const ownerId = `multi-proc-${randomUUID().slice(0, 8)}`;
  const projectId = `multi-proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(ownerId, projectId);
  const stoppedEvents = [];
  const unsubscribe = subscribeProcessUpdates(
    projectId,
    (ev) => {
      if (ev.type === "stopped") stoppedEvents.push(ev.name);
    },
    ownerId,
  );

  try {
    await withTerminalMode("shell", async () => {
      assert.equal(MAX_PROCESSES_PER_PROJECT, 3);

      const p1 = await startProcessWithPort({
        userId: ownerId,
        projectId,
        name: "api",
        command: `node -e "setInterval(() => {}, 1000)"`,
      });
      const p2 = await startProcessWithPort({
        userId: ownerId,
        projectId,
        name: "frontend",
        command: `node -e "setInterval(() => {}, 1000)"`,
      });
      assert.notEqual(p1.port, p2.port);
      assert.equal(p2.activeProcessCount, 2);

      // Primary process prefers frontend over api
      assert.equal(getRunningProcessForProject(projectId, ownerId)?.name, "frontend");
      assert.equal(getRunningProcessesForProject(projectId, ownerId).length, 2);

      // 3rd slot allowed, 4th rejected
      const p3 = await startProcessWithPort({
        userId: ownerId,
        projectId,
        name: "worker",
        command: `node -e "setInterval(() => {}, 1000)"`,
      });
      assert.equal(p3.activeProcessCount, 3);
      await assert.rejects(
        () => startProcessWithPort({ userId: ownerId, projectId, name: "extra", command: "sleep 10" }),
        /max 3 running processes per project/i,
      );

      // Touch 'frontend' at T+8m so at T+12m (ttl=10m) only 'api' and 'worker' are reaped
      const baseTime = Date.now();
      touchProcessActivity(projectId, ownerId, "frontend", baseTime + 8 * 60_000);
      const firstReap = reapIdleProcesses({
        nowMs: baseTime + 12 * 60_000,
        ttlMs: 10 * 60_000,
      });
      const firstReapedNames = firstReap.filter((r) => r.projectId === projectId).map((r) => r.name).sort();
      assert.deepEqual(firstReapedNames, ["api", "worker"]);
      assert.equal(getRunningProcessesForProject(projectId, ownerId).length, 1);
      assert.equal(getRunningProcessForProject(projectId, ownerId)?.name, "frontend");

      // Advance past frontend's TTL -> frontend is reaped too
      const secondReap = reapIdleProcesses({
        nowMs: baseTime + 20 * 60_000,
        ttlMs: 10 * 60_000,
      });
      assert.deepEqual(
        secondReap.filter((r) => r.projectId === projectId).map((r) => r.name),
        ["frontend"],
      );
      assert.equal(getRunningProcessesForProject(projectId, ownerId).length, 0);

      // Verify OS PIDs actually died and stopped events fired
      await new Promise((r) => setTimeout(r, 250));
      for (const pid of [p1.pid, p2.pid, p3.pid]) {
        let alive = true;
        try {
          process.kill(pid, 0);
        } catch {
          alive = false;
        }
        assert.equal(alive, false, `Reaped PID ${pid} must no longer be running`);
      }
      assert.ok(stoppedEvents.includes("api"));
      assert.ok(stoppedEvents.includes("frontend"));
      assert.ok(stoppedEvents.includes("worker"));
    });
  } finally {
    unsubscribe();
    stopProcessesForProject(projectId, ownerId);
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 5. REAL LIVE E2E: Eren Turn Starts Persistent Server -> Survives Turn ->
//    Handles Live POST & WS Through Preview Proxy -> Live SSE terminal_output
// ============================================================================

test("REAL LIVE E2E: Eren run_command streams live terminal_output SSE, start_process survives turn end, and serves POST + WS through preview proxy", async () => {
  const ownerId = `e2e-eren-${randomUUID().slice(0, 8)}`;
  const projectId = `e2e-proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(ownerId, projectId);
  await fs.writeFile(path.join(rootDir, "server.cjs"), MOCK_FULLSTACK_SERVER_SOURCE, "utf8");

  const previewServer = http.createServer(createErenPreviewHttpHandler());
  attachErenPreviewWebSocketHandler(previewServer);
  await new Promise((resolve) => previewServer.listen(0, "127.0.0.1", resolve));
  const proxyPort = previewServer.address().port;
  const proxyOrigin = `http://127.0.0.1:${proxyPort}`;

  try {
    await withTerminalMode("shell", async () => {
      let turnIdx = 0;
      const scriptedModel = {
        async generateTurn({ onNarrationChunk }) {
          turnIdx += 1;
          if (turnIdx === 1) {
            onNarrationChunk?.("Running quick check ");
            onNarrationChunk?.("and starting dev server.");
            return {
              content: {
                role: "model",
                parts: [
                  { text: "Running quick check and starting dev server." },
                  {
                    functionCall: {
                      id: "e2e-cmd-1",
                      name: "run_command",
                      args: {
                        command: `node -e "console.log('E2E_STREAM_A'); setTimeout(() => console.log('E2E_STREAM_B'), 120);"`,
                      },
                    },
                  },
                  {
                    functionCall: {
                      id: "e2e-proc-1",
                      name: "start_process",
                      args: {
                        name: "frontend",
                        command: "node server.cjs",
                      },
                    },
                  },
                ],
              },
              usage: { inputTokens: 20, outputTokens: 15, totalTokens: 35 },
            };
          }
          onNarrationChunk?.("Dev server is live!");
          return {
            content: {
              role: "model",
              parts: [{ text: "Dev server is live!" }],
            },
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        },
      };

      const session = createInitialErenSessionState({
        ownerId,
        workspaceOwnerId: ownerId,
        workspaceId: `ws-${ownerId}`,
        projectId,
        task: "Start the full-stack server and leave it running for preview",
      });

      const sseEvents = [];
      const sub = await subscribeErenSessionEvents(ownerId, session.id, undefined, (ev) => {
        sseEvents.push({ type: ev.type, message: ev.message, tool: ev.tool, at: Date.now() });
      });
      assert.ok(sub);

      try {
        const finalSession = await runErenLoop({
          session,
          modelClient: scriptedModel,
          config: { maxTurns: 4, maxRuntimeMs: 15_000 },
        });
        assert.equal(finalSession.status, "completed");
      } finally {
        sub.unsubscribe();
      }

      // Verify live SSE narration_chunk and terminal_output arrived BEFORE tool_completed
      const narrationChunks = sseEvents.filter((e) => e.type === "narration_chunk");
      assert.ok(narrationChunks.length >= 2, "Expected live narration_chunk SSE events");

      const termChunkA = sseEvents.find(
        (e) => e.type === "terminal_output" && e.message.includes("E2E_STREAM_A"),
      );
      const cmdCompleted = sseEvents.find(
        (e) => e.type === "tool_completed" && e.tool === "run_command",
      );
      assert.ok(termChunkA, "Expected live terminal_output SSE event for E2E_STREAM_A");
      assert.ok(cmdCompleted, "Expected run_command tool_completed SSE event");
      assert.ok(
        termChunkA.at <= cmdCompleted.at,
        "Live terminal_output must stream before run_command completes",
      );

      // CRITICAL: Dev server MUST STILL BE ALIVE after runErenLoop finished!
      const surviving = getRunningProcessForProject(projectId, ownerId);
      assert.ok(surviving && surviving.running, "Dev server must survive after runErenLoop completes");
      assert.equal(surviving.name, "frontend");

      // Exercise live POST + WebSocket against the surviving server via preview proxy
      const { token } = createErenPreviewToken({ ownerId, projectId });
      const basePrefix = `/api/eren/preview/${encodeURIComponent(token)}`;
      await waitForPreviewHttp200(`${proxyOrigin}${basePrefix}/`);

      const postRes = await fetch(`${proxyOrigin}${basePrefix}/api/items`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ createdAfterTurn: true, label: "Persistent!" }),
      });
      assert.equal(postRes.status, 201);
      const postData = await postRes.json();
      assert.equal(postData.ok, true);
      assert.equal(postData.item.createdAfterTurn, true);
      assert.equal(postData.item.label, "Persistent!");

      const wsRes = await performRealWebSocketRoundTrip({
        port: proxyPort,
        reqPath: `${basePrefix}/hmr`,
        message: "PERSIST_WS_OK",
      });
      assert.match(wsRes.statusLine, /101 Switching Protocols/);
      assert.equal(wsRes.echoed, "ECHO:PERSIST_WS_OK");

      // Reap idle server after mocked 16-minute TTL -> verify cleanup
      const reaped = reapIdleProcesses({
        nowMs: Date.now() + 16 * 60_000,
        ttlMs: 15 * 60_000,
      });
      assert.ok(reaped.some((r) => r.projectId === projectId && r.name === "frontend"));
      assert.equal(getRunningProcessForProject(projectId, ownerId), undefined);

      // Post-reap static fallback returns 405 on POST
      const afterReapPost = await fetch(`${proxyOrigin}${basePrefix}/api/items`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ nope: true }),
      });
      assert.equal(afterReapPost.status, 405);
    });
  } finally {
    stopProcessesForProject(projectId, ownerId);
    await new Promise((resolve) => previewServer.close(resolve));
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 6. REAL: Default Unlocked Shell Mode + Mock Vite `npm run dev` Persistence + 200 OK
// ============================================================================

test("REAL: Default unset EREN_TERMINAL_MODE unlocks shell mode, Eren runs `npm run dev` in mock Vite project, process persists after turn, and GET returns 200 OK", async () => {
  const ownerId = `vite-e2e-${randomUUID().slice(0, 8)}`;
  const projectId = `vite-proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(ownerId, projectId);

  // Create a mock Vite/React workspace with package.json `"dev": "vite"` + local `.bin/vite` CLI
  await fs.mkdir(path.join(rootDir, "node_modules", ".bin"), { recursive: true });
  await fs.mkdir(path.join(rootDir, "src"), { recursive: true });
  await fs.writeFile(
    path.join(rootDir, "package.json"),
    JSON.stringify(
      {
        name: "mock-vite-app",
        version: "0.0.0",
        scripts: {
          dev: "vite",
          build: "vite build",
        },
      },
      null,
      2,
    ),
    "utf8",
  );
  await fs.writeFile(
    path.join(rootDir, "index.html"),
    `<!doctype html><html><head><script type="module" src="/@vite/client"></script></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>`,
    "utf8",
  );
  await fs.writeFile(
    path.join(rootDir, "src", "main.tsx"),
    `import "/src/App.css"; console.log("VITE_REACT_BOOTED");`,
    "utf8",
  );

  // Local mock `vite` binary that requires `--port <N>` (matching real Vite ignoring env.PORT unless passed)
  const mockViteBin = `#!/usr/bin/env node
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const portIdx = args.indexOf("--port");
const port = portIdx >= 0 ? Number(args[portIdx + 1]) : 5173;
const hostIdx = args.indexOf("--host");
const host = hostIdx >= 0 ? args[hostIdx + 1] : "127.0.0.1";

const server = http.createServer((req, res) => {
  const urlPath = (req.url || "/").split("?")[0];
  if (urlPath === "/" || urlPath === "/index.html") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(fs.readFileSync(path.join(process.cwd(), "index.html"), "utf8"));
    return;
  }
  if (urlPath === "/@vite/client") {
    res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
    res.end('export function createHotContext() { return {}; }\\nfetch("/__vite_ping");');
    return;
  }
  if (urlPath === "/src/main.tsx") {
    res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
    res.end('import { createHotContext } from "/@vite/client";\\nconsole.log("MOCK_VITE_APP_READY");');
    return;
  }
  if (urlPath === "/__vite_ping") {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("pong");
    return;
  }
  res.writeHead(404);
  res.end("Not found");
});
server.listen(port, host, () => {
  console.log("VITE_DEV_READY http://" + host + ":" + port);
});
`;
  const viteBinPath = path.join(rootDir, "node_modules", ".bin", "vite");
  await fs.writeFile(viteBinPath, mockViteBin, { mode: 0o755 });

  const previewServer = http.createServer(createErenPreviewHttpHandler());
  attachErenPreviewWebSocketHandler(previewServer);
  await new Promise((resolve) => previewServer.listen(0, "127.0.0.1", resolve));
  const proxyPort = previewServer.address().port;
  const proxyOrigin = `http://127.0.0.1:${proxyPort}`;

  try {
    // Verify with EREN_TERMINAL_MODE UNSET (default behavior)
    await withTerminalMode(undefined, async () => {
      assert.equal(getTerminalMode(), "shell");
      assert.equal(isShellTerminalMode(), true);

      let turn = 0;
      const scriptedModel = {
        async generateTurn() {
          turn += 1;
          if (turn === 1) {
            return {
              content: {
                role: "model",
                parts: [
                  { text: "Starting the Vite dev server with npm run dev." },
                  {
                    functionCall: {
                      id: "vite-dev-start",
                      name: "start_process",
                      args: {
                        name: "dev",
                        command: "npm run dev",
                      },
                    },
                  },
                ],
              },
              usage: { inputTokens: 15, outputTokens: 10, totalTokens: 25 },
            };
          }
          return {
            content: {
              role: "model",
              parts: [{ text: "Vite dev server started and ready for preview." }],
            },
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        },
      };

      const session = createInitialErenSessionState({
        ownerId,
        workspaceOwnerId: ownerId,
        workspaceId: `ws-${ownerId}`,
        projectId,
        task: "Boot the Vite dev server for live preview",
      });

      const finalSession = await runErenLoop({
        session,
        modelClient: scriptedModel,
        config: { maxTurns: 4, maxRuntimeMs: 15_000 },
      });
      assert.equal(finalSession.status, "completed");

      // Process MUST stay alive after runErenLoop completes!
      const running = getRunningProcessForProject(projectId, ownerId);
      assert.ok(running && running.running, "Vite dev server must persist after Eren turn ends");
      assert.equal(running.name, "dev");
      assert.ok(running.port > 0 && running.port !== 5173, "Must bind dynamically allocated free port");

      const info = await getErenPreviewProjectInfo(ownerId, projectId);
      assert.equal(info.terminalMode, "shell");
      assert.equal(info.hasDevScript, true);
      assert.equal(info.hasEntryFile, true);
      assert.equal(info.devServer.running, true);
      assert.equal(info.devServer.port, running.port);

      // Subsequent HTTP GET directly to the preview port returns 200 OK
      const directRes = await waitForPreviewHttp200(`http://127.0.0.1:${running.port}/`);
      assert.equal(directRes.status, 200);
      const directHtml = await directRes.text();
      assert.match(directHtml, /\/src\/main\.tsx/);

      // Subsequent HTTP GET through the preview proxy returns 200 OK and rewrites Vite module URLs
      const { token } = createErenPreviewToken({ ownerId, projectId });
      const basePrefix = `/api/eren/preview/${encodeURIComponent(token)}`;
      const proxyRes = await waitForPreviewHttp200(`${proxyOrigin}${basePrefix}/`);
      assert.equal(proxyRes.status, 200);
      const proxyHtml = await proxyRes.text();
      assert.match(proxyHtml, /data-eren-preview-bridge="1"/);
      assert.ok(
        proxyHtml.includes(`src="${basePrefix}/@vite/client"`),
        "Proxy HTML must rewrite /@vite/client under token prefix",
      );
      assert.ok(
        proxyHtml.includes(`src="${basePrefix}/src/main.tsx"`),
        "Proxy HTML must rewrite /src/main.tsx under token prefix",
      );

      // Proxied JS module fetch ALSO returns 200 OK and rewrites internal ESM imports
      const mainJsRes = await fetch(`${proxyOrigin}${basePrefix}/src/main.tsx`);
      assert.equal(mainJsRes.status, 200);
      const mainJs = await mainJsRes.text();
      assert.ok(
        mainJs.includes(`from "${basePrefix}/@vite/client"`),
        "Proxy JS must rewrite root-relative Vite ESM imports under token prefix",
      );
    });
  } finally {
    stopProcessesForProject(projectId, ownerId);
    await new Promise((resolve) => previewServer.close(resolve));
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

