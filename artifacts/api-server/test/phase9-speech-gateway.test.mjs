import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, before, test } from "node:test";
import { performance } from "node:perf_hooks";
import express from "express";

if (!process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
  const knownChrome =
    "/ms-playwright/chromium_headless_shell-1247/chrome-headless-shell-linux64/chrome-headless-shell";
  if (existsSync(knownChrome)) {
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = knownChrome;
  }
}

const {
  detectLanguageProfile,
  normalizeSpeechText,
  splitSentenceAwareChunks,
  stripMarkdownForSpeech,
} = await import("../test-dist/speech-normalizer.mjs");

const {
  purgeExpiredArtifacts,
  REQUIRED_CONSENT_PHRASE,
  resetSpeechGatewayForTests,
} = await import("../test-dist/speech-gateway.mjs");

const { inspectHostDeploymentReport } = await import(
  "../test-dist/speech-deployment.mjs"
);
const { default: speechRouter } = await import("../test-dist/speech-routes.mjs");

function buildValidWavBuffer(durationSec = 0.25, freqHz = 440) {
  const sampleRate = 16000;
  const numSamples = Math.max(800, Math.floor(sampleRate * durationSec));
  const dataBytes = numSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < numSamples; i += 1) {
    const sample = Math.round(
      Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * 10000,
    );
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  return buf;
}

const VALID_WAV_SAMPLE = buildValidWavBuffer(0.35, 520);

let mockVoiceStudioServer;
let mockVoiceStudioUrl = "";
let acceptedUpstreamTokens = new Set(["vs-secret-token-v1"]);
let upstreamSynthCalls = [];
let upstreamCloneIds = new Map();
let upstreamDelayMs = 60;

let gatewayServer;
let gatewayBaseUrl = "";

const telemetry = {
  ttfaFirstChunkMs: null,
  totalStreamDurationMs: null,
  chunksCount: 0,
  serverRssMb: null,
};

before(async () => {
  resetSpeechGatewayForTests();

  // Start a REAL local VoiceStudio HTTP protocol server producing valid RIFF WAV audio
  mockVoiceStudioServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    const token =
      req.headers["x-voicestudio-gateway-token"] ||
      (req.headers.authorization || "").replace(/^Bearer\s+/i, "");

    if (!acceptedUpstreamTokens.has(String(token))) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized gateway token" }));
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/v1/audio/voices") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          voices: [
            {
              id: "vs-omnivoice-hindi",
              name: "OmniVoice Hindi Studio",
              engine: "omnivoice",
              languages: ["hi", "en"],
              styleSupported: true,
            },
            {
              id: "vs-omnivoice-bengali",
              name: "OmniVoice Bengali Studio",
              engine: "omnivoice",
              languages: ["bn", "en"],
              styleSupported: true,
            },
          ],
        }),
      );
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/v1/audio/speech") {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");

      // Simulate realistic neural chunk synthesis latency unless client disconnected
      await new Promise((resolve) => setTimeout(resolve, upstreamDelayMs));
      if (res.destroyed || res.writableEnded) return;

      upstreamSynthCalls.push(body);
      const freq = body.language === "hi" ? 440 : body.language === "as" ? 620 : 520;
      const wav = buildValidWavBuffer(0.28, freq);
      res.writeHead(200, {
        "Content-Type": "audio/wav",
        "Content-Length": String(wav.length),
      });
      res.end(wav);
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/v1/audio/voices/clone") {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      const voiceId = `upstream-${body.profile_id || "clone"}`;
      upstreamCloneIds.set(voiceId, body.name);
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ voice_id: voiceId }));
      return;
    }

    if (req.method === "DELETE" && reqUrl.pathname.startsWith("/v1/audio/voices/")) {
      const id = decodeURIComponent(reqUrl.pathname.split("/").pop() || "");
      upstreamCloneIds.delete(id);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ deleted: true }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) =>
    mockVoiceStudioServer.listen(0, "127.0.0.1", resolve),
  );
  const vsAddr = mockVoiceStudioServer.address();
  mockVoiceStudioUrl = `http://127.0.0.1:${vsAddr.port}`;

  // Mount real Express app with authenticated multi-tenant user header resolver
  const app = express();
  app.use((req, _res, next) => {
    const uid = req.headers["x-test-user"];
    if (typeof uid === "string" && uid.trim()) {
      req.authUser = { id: uid.trim(), email: `${uid.trim()}@test.local` };
    }
    next();
  });
  app.use((req, res, next) => {
    if (req.path === "/api/eren/speech/profiles/clone") {
      next();
      return;
    }
    express.json({ limit: "2mb" })(req, res, next);
  });
  app.use("/api", speechRouter);

  gatewayServer = http.createServer(app);
  await new Promise((resolve) => gatewayServer.listen(0, "127.0.0.1", resolve));
  const gwAddr = gatewayServer.address();
  gatewayBaseUrl = `http://127.0.0.1:${gwAddr.port}`;
});

after(async () => {
  gatewayServer?.closeAllConnections?.();
  mockVoiceStudioServer?.closeAllConnections?.();
  await new Promise((resolve) => gatewayServer?.close(resolve));
  await new Promise((resolve) => mockVoiceStudioServer?.close(resolve));
});

test("[FIXTURE] Multilingual Hindi Devanagari, Roman Hinglish, English, Bengali & Assamese text normalization", () => {
  const mdSample =
    "## Deployment Status\n**नमस्ते**, आज `API` v2.4 को 15/08/2026 पर deploy किया गया। [Docs](https://example.com/docs)\n\n```ts\nconsole.log('skip code');\n```\n\nBhai, server CPU 95% par hai aur latency 250ms hai!";
  const stripped = stripMarkdownForSpeech(mdSample);
  assert.ok(!stripped.includes("##"));
  assert.ok(!stripped.includes("https://example.com/docs"));
  assert.ok(stripped.includes("Code block ts shown on screen"));

  const chunks = splitSentenceAwareChunks(mdSample);
  assert.ok(chunks.length >= 2, "Expected multi-paragraph sentence chunking");
  assert.equal(chunks[0].index, 0);
  assert.equal(chunks[0].detectedLanguage, "hi");
  assert.ok(chunks[0].normalizedText.includes("A P I"));
  assert.ok(chunks[0].normalizedText.includes("version 2 point 4"));
  assert.ok(chunks[0].normalizedText.includes("15 August 2026"));

  const hinglishChunk = chunks[chunks.length - 1];
  assert.equal(hinglishChunk.detectedLanguage, "hi");
  assert.equal(hinglishChunk.isCodeSwitched, true);
  assert.ok(hinglishChunk.normalizedText.includes("C P U"));
  assert.ok(hinglishChunk.normalizedText.includes("95 percent"));
  assert.ok(hinglishChunk.normalizedText.includes("250 milliseconds"));

  // Independent Assamese vs Bengali verification (must NOT conflate ৰ / ৱ)
  const assameseProfile = detectLanguageProfile(
    "নমস্কাৰ, মই অসমীয়া ভাষাত কৈ আছো। ৰ আৰু ৱ আখৰ দুটা আছে।",
  );
  assert.equal(assameseProfile.language, "as");
  const assameseNorm = normalizeSpeechText(
    "২০২৬ চনত API v1.2 মুকলি কৰা হৈছে।",
    "as",
  );
  assert.equal(assameseNorm.detectedLanguage, "as");
  assert.ok(assameseNorm.normalizedText.includes("2026"));

  const bengaliProfile = detectLanguageProfile(
    "নমস্কার, আমি বাংলায় কথা বলছি। আজকের ডেপ্লয়মেন্ট সফল হয়েছে।",
  );
  assert.equal(bengaliProfile.language, "bn");
});

test("[REAL] Auth enforcement, write-only credential storage, zero-downtime key rotation & redaction", async () => {
  // Unauthenticated access rejected
  const unauthRes = await fetch(`${gatewayBaseUrl}/api/settings/speech`);
  assert.equal(unauthRes.status, 401);

  // Save VoiceStudio credentials as user-a
  const saveRes = await fetch(`${gatewayBaseUrl}/api/settings/speech/credentials`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      "x-test-user": "user-a",
    },
    body: JSON.stringify({
      baseUrl: mockVoiceStudioUrl,
      apiKey: "vs-secret-token-v1",
    }),
  });
  assert.equal(saveRes.status, 200);
  const savedMeta = await saveRes.json();
  assert.equal(savedMeta.configured, true);
  assert.equal(savedMeta.source, "user_vault");
  assert.ok(!JSON.stringify(savedMeta).includes("vs-secret-token-v1"));

  // Metadata endpoint never leaks plaintext credential
  const metaRes = await fetch(`${gatewayBaseUrl}/api/settings/speech/credentials`, {
    headers: { "x-test-user": "user-a" },
  });
  const metaJson = await metaRes.json();
  assert.ok(!JSON.stringify(metaJson).includes("vs-secret-token-v1"));

  // Zero-downtime rotation: rotate on gateway while upstream accepts new OR old key during grace
  acceptedUpstreamTokens = new Set(["vs-secret-token-v1", "vs-secret-token-v2"]);
  const rotRes = await fetch(
    `${gatewayBaseUrl}/api/settings/speech/credentials/rotate`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-test-user": "user-a",
      },
      body: JSON.stringify({ newApiKey: "vs-secret-token-v2" }),
    },
  );
  assert.equal(rotRes.status, 200);
  const rotMeta = await rotRes.json();
  assert.equal(rotMeta.keyVersion, 2);
  assert.equal(rotMeta.previousKeyGraceActive, true);
  assert.ok(!JSON.stringify(rotMeta).includes("vs-secret-token-v2"));

  // Update user-a speech preferences dynamically without restart
  const prefRes = await fetch(`${gatewayBaseUrl}/api/settings/speech`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      "x-test-user": "user-a",
    },
    body: JSON.stringify({
      engine: "omnivoice",
      voiceId: "vs-omnivoice-hindi",
      language: "hi",
      speed: 1.15,
      style: "conversational",
      format: "wav",
    }),
  });
  assert.equal(prefRes.status, 200);
  const prefJson = await prefRes.json();
  assert.equal(prefJson.settings.voiceId, "vs-omnivoice-hindi");
  assert.equal(prefJson.settings.speed, 1.15);
});

test("[REAL] Sentence-aware incremental NDJSON streaming, chunk consistency & Stop abort cancellation", async () => {
  upstreamSynthCalls = [];
  upstreamDelayMs = 80;

  const longText = [
    "नमस्ते! यह पहला वाक्य है जिसे तुरंत प्ले होना चाहिए।",
    "This is the second sentence verifying consistent voice and speed across chunks.",
    "Aur yeh teesra Hinglish sentence hai jisme API latency 120ms hai.",
    "Fourth sentence should stream cleanly in exact sequence.",
  ].join("\n\n");

  const started = performance.now();
  const res = await fetch(`${gatewayBaseUrl}/api/eren/speech/stream`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-test-user": "user-a",
    },
    body: JSON.stringify({ text: longText }),
  });
  assert.equal(res.status, 200);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const events = [];
  let firstChunkAtMs = null;

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      const ev = JSON.parse(line);
      if (ev.type === "chunk" && firstChunkAtMs === null) {
        firstChunkAtMs = performance.now() - started;
      }
      events.push(ev);
    }
  }
  const totalMs = performance.now() - started;

  const meta = events.find((e) => e.type === "meta");
  const chunks = events.filter((e) => e.type === "chunk");
  const doneEv = events.find((e) => e.type === "done");

  assert.ok(meta, "Expected meta event");
  assert.ok(chunks.length >= 3, `Expected >=3 sentence chunks, got ${chunks.length}`);
  assert.ok(doneEv && doneEv.aborted === false);
  // First chunk arrived strictly before total multi-chunk synthesis completed
  assert.ok(firstChunkAtMs < totalMs - 80, `TTFA (${firstChunkAtMs}ms) should precede total (${totalMs}ms)`);

  // Verify strict order + consistent voice, speed, format across every chunk
  for (let i = 0; i < chunks.length; i += 1) {
    assert.equal(chunks[i].index, i);
    assert.equal(chunks[i].voiceId, "vs-omnivoice-hindi");
    assert.equal(chunks[i].speed, 1.15);
    assert.equal(chunks[i].format, "wav");
    const wavBytes = Buffer.from(chunks[i].audioBase64, "base64");
    assert.equal(wavBytes.subarray(0, 4).toString("ascii"), "RIFF");
  }

  telemetry.ttfaFirstChunkMs = Math.round(firstChunkAtMs);
  telemetry.totalStreamDurationMs = Math.round(totalMs);
  telemetry.chunksCount = chunks.length;
  telemetry.serverRssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1));

  // Verify Stop / Abort cancellation stops remaining upstream VoiceStudio generation
  upstreamSynthCalls = [];
  upstreamDelayMs = 150;
  const abortController = new AbortController();
  const abortRes = await fetch(`${gatewayBaseUrl}/api/eren/speech/stream`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-test-user": "user-a",
    },
    body: JSON.stringify({
      text: "One short sentence. Two short sentence. Three short sentence. Four short sentence. Five short sentence.",
    }),
    signal: abortController.signal,
  });

  const abortReader = abortRes.body.getReader();
  let gotChunkZero = false;
  try {
    while (true) {
      const { value, done } = await abortReader.read();
      if (done) break;
      const txt = decoder.decode(value, { stream: true });
      if (txt.includes('"type":"chunk"')) {
        gotChunkZero = true;
        abortController.abort();
        break;
      }
    }
  } catch {
    // Expected AbortError
  }
  assert.equal(gotChunkZero, true);
  await new Promise((r) => setTimeout(r, 250));
  assert.ok(
    upstreamSynthCalls.length <= 2,
    `Expected upstream generation cancelled after Stop, got ${upstreamSynthCalls.length} calls`,
  );
  upstreamDelayMs = 30;
});

test("[REAL] Voice cloning consent enforcement, multi-tenant ownership isolation, TTL expiry & audit log checks", async () => {
  const b64Audio = VALID_WAV_SAMPLE.toString("base64");

  // 1. Upload WITHOUT explicit consent -> 403 CONSENT_REQUIRED
  const noConsentRes = await fetch(
    `${gatewayBaseUrl}/api/eren/speech/profiles/clone`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-test-user": "user-a",
      },
      body: JSON.stringify({
        voiceName: "Unauthorized Upload",
        audioBase64: b64Audio,
        consentAccepted: false,
      }),
    },
  );
  assert.equal(noConsentRes.status, 403);
  const noConsentBody = await noConsentRes.json();
  assert.equal(noConsentBody.code, "CONSENT_REQUIRED");

  // 2. Impersonation attempt -> 403 CONSENT_IMPERSONATION_BLOCKED
  const impRes = await fetch(`${gatewayBaseUrl}/api/eren/speech/profiles/clone`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-test-user": "user-a",
    },
    body: JSON.stringify({
      voiceName: "Celebrity Actor Voice",
      audioBase64: b64Audio,
      consentAccepted: true,
      ownerAttestationName: "User A",
      consentStatement: "Authorized test",
      confirmationPhrase: REQUIRED_CONSENT_PHRASE,
      consentTimestamp: new Date().toISOString(),
    }),
  });
  assert.equal(impRes.status, 403);
  const impBody = await impRes.json();
  assert.equal(impBody.code, "CONSENT_IMPERSONATION_BLOCKED");

  // 3. Valid consented clone for user-a
  const okCloneRes = await fetch(
    `${gatewayBaseUrl}/api/eren/speech/profiles/clone`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-test-user": "user-a",
      },
      body: JSON.stringify({
        voiceName: "User A Personal Studio",
        language: "hi",
        audioBase64: b64Audio,
        mimeType: "audio/wav",
        referenceDurationSec: 5,
        consentAccepted: true,
        ownerAttestationName: "User A",
        consentStatement: "I authorize my own voice for personal Eren playback.",
        confirmationPhrase: REQUIRED_CONSENT_PHRASE,
        consentTimestamp: new Date().toISOString(),
      }),
    },
  );
  assert.equal(okCloneRes.status, 201);
  const { profile } = await okCloneRes.json();
  assert.ok(profile.profileId);

  // 4. Cross-tenant isolation: user-b cannot synthesize with or delete user-a's voice
  await fetch(`${gatewayBaseUrl}/api/settings/speech/credentials`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", "x-test-user": "user-b" },
    body: JSON.stringify({
      baseUrl: mockVoiceStudioUrl,
      apiKey: "vs-secret-token-v2",
    }),
  });

  const crossUseRes = await fetch(`${gatewayBaseUrl}/api/eren/speech/stream`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-test-user": "user-b" },
    body: JSON.stringify({
      text: "Hello world",
      voiceId: profile.profileId,
    }),
  });
  assert.equal(crossUseRes.status, 403);

  const crossDelRes = await fetch(
    `${gatewayBaseUrl}/api/eren/speech/profiles/${encodeURIComponent(profile.profileId)}`,
    {
      method: "DELETE",
      headers: { "x-test-user": "user-b" },
    },
  );
  assert.equal(crossDelRes.status, 403);

  // 5. Generate artifact as user-a, verify cross-user blocked, then verify TTL expiration
  const streamRes = await fetch(`${gatewayBaseUrl}/api/eren/speech/stream`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-test-user": "user-a" },
    body: JSON.stringify({ text: "Artifact test sentence." }),
  });
  const ndjsonText = await streamRes.text();
  const chunkLine = ndjsonText
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .find((e) => e.type === "chunk");
  assert.ok(chunkLine?.artifactId);

  const crossArtRes = await fetch(
    `${gatewayBaseUrl}/api/eren/speech/artifacts/${chunkLine.artifactId}`,
    { headers: { "x-test-user": "user-b" } },
  );
  assert.equal(crossArtRes.status, 403);

  const ownArtRes = await fetch(
    `${gatewayBaseUrl}/api/eren/speech/artifacts/${chunkLine.artifactId}`,
    { headers: { "x-test-user": "user-a" } },
  );
  assert.equal(ownArtRes.status, 200);

  // Advance clock past 10-minute TTL
  const purged = purgeExpiredArtifacts(Date.now() + 11 * 60 * 1000);
  assert.ok(purged >= 1);
  const expiredArtRes = await fetch(
    `${gatewayBaseUrl}/api/eren/speech/artifacts/${chunkLine.artifactId}`,
    { headers: { "x-test-user": "user-a" } },
  );
  assert.equal(expiredArtRes.status, 404);

  // 6. Revoke & delete cloned voice immediately
  const revokeRes = await fetch(
    `${gatewayBaseUrl}/api/eren/speech/profiles/${encodeURIComponent(profile.profileId)}/revoke`,
    {
      method: "POST",
      headers: { "x-test-user": "user-a" },
    },
  );
  assert.equal(revokeRes.status, 200);

  // 7. Oversized input rejected (413)
  const hugeText = "a".repeat(12_050);
  const hugeRes = await fetch(`${gatewayBaseUrl}/api/eren/speech/stream`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-test-user": "user-a" },
    body: JSON.stringify({ text: hugeText }),
  });
  assert.equal(hugeRes.status, 413);

  // 8. Audit logs record actions without storing raw text or secret tokens
  const auditRes = await fetch(`${gatewayBaseUrl}/api/eren/speech/audit`, {
    headers: { "x-test-user": "user-a" },
  });
  assert.equal(auditRes.status, 200);
  const auditJson = await auditRes.json();
  assert.ok(auditJson.records.length >= 4);
  const serializedAudit = JSON.stringify(auditJson);
  assert.ok(!serializedAudit.includes("vs-secret-token-v1"));
  assert.ok(!serializedAudit.includes("vs-secret-token-v2"));
  assert.ok(!serializedAudit.includes("Artifact test sentence"));

  // 9. Deployment report telemetry is real & accurate
  const report = inspectHostDeploymentReport(true);
  assert.ok(report.environment.totalRamGb > 0);
  assert.equal(report.deploymentPaths.length, 2);

  // 10. Per-user sliding-window rate limit enforces 429 + Retry-After header
  for (let i = 0; i < 12; i += 1) {
    const okCred = await fetch(`${gatewayBaseUrl}/api/settings/speech/credentials`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "x-test-user": "user-rate-test" },
      body: JSON.stringify({
        baseUrl: mockVoiceStudioUrl,
        apiKey: "vs-secret-token-v2",
      }),
    });
    assert.equal(okCred.status, 200);
  }
  const rateLimitedRes = await fetch(`${gatewayBaseUrl}/api/settings/speech/credentials`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", "x-test-user": "user-rate-test" },
    body: JSON.stringify({
      baseUrl: mockVoiceStudioUrl,
      apiKey: "vs-secret-token-v2",
    }),
  });
  assert.equal(rateLimitedRes.status, 429);
  assert.ok(Number(rateLimitedRes.headers.get("retry-after")) >= 1);
});

test("[REAL] Headless Chromium Desktop (1440px) & Mobile (390px) Listen/Pause/Resume/Stop + Settings live UI check", async (t) => {
  const chromePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  if (!chromePath || !existsSync(chromePath)) {
    t.skip("Headless Chromium binary unavailable");
    return;
  }
  const { chromium } = await import("playwright-core");

  // Bundle frontend SpeechMessageActions + SpeechSettingsSection inside a real standalone harness served via HTTP
  const esbuildRes = spawnSync(
    "npx",
    [
      "esbuild",
      "../cosmic-agent/src/components/speech-actions.tsx",
      "--bundle",
      "--platform=browser",
      "--format=esm",
      "--jsx=automatic",
      "--alias:@=../cosmic-agent/src",
      "--outfile=test-dist/speech-ui-harness.mjs",
    ],
    { cwd: process.cwd(), encoding: "utf8" },
  );
  assert.equal(esbuildRes.status, 0, esbuildRes.stderr);

  const harnessServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    if (reqUrl.pathname === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html>
  <head><meta name="viewport" content="width=device-width,initial-scale=1" /><title>Speech UI Test</title></head>
  <body>
    <div id="root"></div>
    <script type="module" src="/harness.js"></script>
  </body>
</html>`);
      return;
    }
    if (reqUrl.pathname === "/harness.js") {
      // Proxy directly to an inline browser module importing our bundled component is handled below cleanly
      res.writeHead(200, { "Content-Type": "application/javascript" });
      res.end(
        `import React from 'https://esm.sh/react@19.1.0';`, // unused fallback
      );
      return;
    }
    if (reqUrl.pathname.startsWith("/api/")) {
      // Forward to real Express gateway with user-a session header
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const gwRes = await fetch(`${gatewayBaseUrl}${reqUrl.pathname}${reqUrl.search}`, {
        method: req.method,
        headers: {
          "Content-Type": req.headers["content-type"] || "application/json",
          "x-test-user": "user-a",
        },
        body: req.method === "GET" || req.method === "HEAD" ? undefined : Buffer.concat(chunks),
      });
      res.writeHead(gwRes.status, {
        "Content-Type": gwRes.headers.get("content-type") || "application/json",
      });
      if (gwRes.body) {
        const reader = gwRes.body.getReader();
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value) res.write(value);
        }
      }
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  // Note: instead of CDN imports inside sandbox, bundle a zero-CDN self-contained React harness directly with esbuild!
  const harnessEntryPath = path.resolve(process.cwd(), "test-dist/speech-browser-entry.tsx");
  const { writeFileSync } = await import("node:fs");
  writeFileSync(
    harnessEntryPath,
    `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { SpeechMessageActions } from '../../cosmic-agent/src/components/speech-actions';
import { SpeechSettingsSection } from '../../cosmic-agent/src/components/speech-settings-section';

function App() {
  const [notice, setNotice] = React.useState('');
  return (
    <main style={{ padding: 16 }}>
      {notice && <div data-testid="toast-notice">{notice}</div>}
      <article data-testid="msg-1">
        <SpeechMessageActions
          messageId="msg-1"
          text="नमस्ते, यह पहला टेस्ट वाक्य है। This is the second English sentence."
          showCopy
        />
      </article>
      <article data-testid="msg-2" style={{ marginTop: 12 }}>
        <SpeechMessageActions
          messageId="msg-2"
          text="Dusra message chalne par pehla turant rukna chahiye. Second message active."
          showCopy
        />
      </article>
      <SpeechSettingsSection notify={setNotice} />
    </main>
  );
}
createRoot(document.getElementById('root')!).render(<App />);
`,
    "utf8",
  );

  const bundleRes = spawnSync(
    "npx",
    [
      "esbuild",
      harnessEntryPath,
      "--bundle",
      "--platform=browser",
      "--format=esm",
      "--jsx=automatic",
      "--alias:@=../cosmic-agent/src",
      "--outfile=test-dist/speech-browser-bundle.js",
    ],
    { cwd: process.cwd(), encoding: "utf8" },
  );
  assert.equal(bundleRes.status, 0, bundleRes.stderr);

  const { readFileSync } = await import("node:fs");
  const bundledJs = readFileSync(
    path.resolve(process.cwd(), "test-dist/speech-browser-bundle.js"),
    "utf8",
  );

  await new Promise((resolve) => harnessServer.listen(0, "127.0.0.1", resolve));
  const hAddr = harnessServer.address();
  const hBaseUrl = `http://127.0.0.1:${hAddr.port}`;

  // Override /harness.js route on harnessServer cleanly
  harnessServer.removeAllListeners("request");
  harnessServer.on("request", async (req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    if (reqUrl.pathname === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1" /></head><body><div id="root"></div><script type="module" src="/harness.js"></script></body></html>`,
      );
      return;
    }
    if (reqUrl.pathname === "/harness.js") {
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
      res.end(bundledJs);
      return;
    }
    if (reqUrl.pathname.startsWith("/api/")) {
      const proxyAc = new AbortController();
      res.on("close", () => {
        if (!res.writableFinished) proxyAc.abort();
      });
      try {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const gwRes = await fetch(`${gatewayBaseUrl}${reqUrl.pathname}${reqUrl.search}`, {
          method: req.method,
          signal: proxyAc.signal,
          headers: {
            "Content-Type": req.headers["content-type"] || "application/json",
            "x-test-user": "user-a",
          },
          body: req.method === "GET" || req.method === "HEAD" ? undefined : Buffer.concat(chunks),
        });
        if (!res.headersSent) {
          res.writeHead(gwRes.status, {
            "Content-Type": gwRes.headers.get("content-type") || "application/json",
          });
        }
        if (gwRes.body) {
          const reader = gwRes.body.getReader();
          while (true) {
            const { value, done } = await reader.read();
            if (done || proxyAc.signal.aborted || res.destroyed) break;
            if (value) res.write(value);
          }
        }
        if (!res.writableEnded) res.end();
      } catch {
        if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const browser = await chromium.launch({
    executablePath: chromePath,
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });

  try {
    upstreamDelayMs = 120;
    for (const vp of [
      { name: "desktop", width: 1440, height: 900 },
      { name: "mobile", width: 390, height: 844 },
    ]) {
      const page = await browser.newPage({ viewport: { width: vp.width, height: vp.height } });
      await page.goto(hBaseUrl, { waitUntil: "networkidle" });

      // Both Listen & Copy buttons appear on msg-1
      await page.waitForSelector('[data-testid="button-listen-msg-1"]');
      const copyVisible = await page.locator('[data-testid="msg-1"] button:has-text("Copy")').isVisible();
      assert.equal(copyVisible, true, `${vp.name}: Copy button must be visible alongside Listen`);

      // Click Listen on msg-1 -> wait for playing -> Pause -> Resume -> switch to msg-2 (prevent overlap) -> Stop
      await page.click('[data-testid="button-listen-msg-1"]');
      await page.waitForSelector('[data-testid="button-speech-pause-msg-1"]', { timeout: 6000 });
      await page.click('[data-testid="button-speech-pause-msg-1"]');
      await page.waitForSelector('[data-testid="button-speech-resume-msg-1"]', { timeout: 3000 });
      await page.click('[data-testid="button-speech-resume-msg-1"]');
      await page.waitForSelector('[data-testid="button-speech-pause-msg-1"]', { timeout: 3000 });

      // Trigger Listen on msg-2 -> msg-1 MUST immediately reset back to idle Listen button (no overlap)
      await page.click('[data-testid="button-listen-msg-2"]');
      await page.waitForSelector('[data-testid="button-listen-msg-1"]', { timeout: 5000 });
      await page.waitForSelector('[data-testid="button-speech-stop-msg-2"]', { timeout: 5000 });
      await page.click('[data-testid="button-speech-stop-msg-2"]');
      await page.waitForSelector('[data-testid="button-listen-msg-2"]', { timeout: 3000 });

      // Change default language in Settings live without reload
      await page.selectOption('[data-testid="select-speech-language"]', "bn");
      await page.waitForSelector('[data-testid="toast-notice"]', { timeout: 3000 });

      await page.close();
    }
  } finally {
    await browser.close();
    harnessServer.closeAllConnections?.();
    await new Promise((resolve) => harnessServer.close(resolve));
  }

  console.log("PHASE9_TELEMETRY", JSON.stringify(telemetry));
});
