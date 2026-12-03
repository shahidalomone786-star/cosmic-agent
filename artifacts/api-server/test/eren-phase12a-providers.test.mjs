import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";

import app from "../test-dist/app.mjs";
import { db, usersTable } from "../test-dist/db.mjs";
import { createSession, destroySession } from "../test-dist/auth-lib.mjs";
import {
  buildDeepWorkModelSnapshot,
  buildPopupRequest,
  evaluateContextualPopupForPrompt,
  executeDeepWorkModelTurn,
  ErenUniversalClient,
  normalizeToolParametersSchema,
  resolveUniversalProviderForModel,
  translateGeminiContentsToAiMessages,
  translateGeminiToolsToAiDefinitions,
} from "../test-dist/eren.mjs";
import {
  checkModelRuntimeReadiness,
  getCapabilitySpecForModelId,
  selectModelForTask,
} from "../test-dist/model-router.mjs";
import { GeminiProvider } from "../test-dist/gemini-provider.mjs";
import { GroqProvider } from "../test-dist/groq-provider.mjs";
import { NvidiaProvider } from "../test-dist/nvidia-provider.mjs";
import { OpenAIProvider } from "../test-dist/openai-provider.mjs";
import { AnthropicProvider } from "../test-dist/anthropic-provider.mjs";
import {
  ANTHROPIC_MODELS,
  GEMINI_MODELS,
  GROQ_MODELS,
  NVIDIA_MODELS,
  OPENAI_MODELS,
} from "../test-dist/model-registry.mjs";
import {
  canAttemptProvider,
  getProviderCircuitSnapshot,
  recordProviderFailure,
  recordProviderSuccess,
  resetProviderResilienceForTests,
} from "../test-dist/provider-resilience.mjs";
import {
  acquireKeyLease,
  addOwnerKeysBulk,
  deleteAllOwnerKeys,
  KEY_VAULT_PROVIDERS,
  listOwnerKeys,
  PROVIDER_DEFAULT_BASE_URLS,
  PROVIDER_SUPPORTED_COMPATIBILITY_MODES,
  resetUserKeyPoolCoordinatorsForTest,
  resolveKeySource,
  revokeOwnerKey,
  updateOwnerKey,
  validateCandidateKey,
  validateProviderBaseUrl,
} from "../test-dist/key-vault.mjs";
import { resetUserRateLimitsForTest } from "../test-dist/phase13-governance.mjs";

const TEST_MASTER_KEY = crypto.randomBytes(32).toString("base64");

function makeKeyManager(provider, entries) {
  const keys = entries.map((secret, idx) => ({
    id: `${provider}-test-key-${idx + 1}`,
    secret,
    label: `${provider}-key-${idx + 1}`,
    cooldownUntil: 0,
    invalid: false,
  }));
  let cursor = 0;
  return {
    isUserKeyPool: false,
    getStatus() {
      const now = Date.now();
      const usable = keys.filter((k) => !k.invalid && k.cooldownUntil <= now);
      return {
        configured: keys.length,
        available: usable.length,
        configuredKeyCount: keys.length,
        loadedKeyCount: keys.length,
        usableKeyCount: usable.length,
        keys: keys.map((k) => ({
          id: k.id,
          status: k.invalid
            ? "unavailable"
            : k.cooldownUntil > now
              ? "rate_limited"
              : "available",
          cooldownUntil: k.cooldownUntil || undefined,
          rateLimitCount: 0,
        })),
      };
    },
    acquire(modelId) {
      void modelId;
      const now = Date.now();
      for (let i = 0; i < keys.length; i += 1) {
        const candidate = keys[(cursor + i) % keys.length];
        if (!candidate.invalid && candidate.cooldownUntil <= now) {
          cursor = (cursor + i + 1) % keys.length;
          return {
            id: candidate.id,
            secret: candidate.secret,
            label: candidate.label,
          };
        }
      }
      return undefined;
    },
    markSuccess(keyId) {
      const target = keys.find((k) => k.id === keyId);
      if (target) target.cooldownUntil = 0;
    },
    markRateLimited(keyId, _failure, _model, retryAfterMs) {
      const target = keys.find((k) => k.id === keyId);
      if (target) target.cooldownUntil = Date.now() + (retryAfterMs ?? 30_000);
    },
    markFailure(keyId, permanent) {
      const target = keys.find((k) => k.id === keyId);
      if (target) {
        if (permanent) target.invalid = true;
        else target.cooldownUntil = Date.now() + 5_000;
      }
    },
    recordAttempt() {},
  };
}

function sseResponse(events, status = 200) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of events) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { "Content-Type": "text/event-stream" },
  });
}

async function withMasterKey(fn, extraEnv = {}) {
  const prev = {
    KEY_VAULT_MASTER_KEY: process.env.KEY_VAULT_MASTER_KEY,
    ALLOW_PLATFORM_KEYS: process.env.ALLOW_PLATFORM_KEYS,
    SESSION_SECRET: process.env.SESSION_SECRET,
  };
  process.env.KEY_VAULT_MASTER_KEY = TEST_MASTER_KEY;
  for (const [k, v] of Object.entries(extraEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    for (const k of Object.keys(extraEnv)) {
      if (!(k in prev)) delete process.env[k];
    }
  }
}

async function withMockGlobalFetch(mockFetch, fn) {
  const orig = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    if (url.startsWith("http://127.0.0.1:") || url.startsWith("http://localhost:")) {
      return orig(input, init);
    }
    return mockFetch(url, init);
  };
  try {
    return await fn();
  } finally {
    globalThis.fetch = orig;
  }
}

async function createAuthedTestApp() {
  const userId = `u-p12a-${crypto.randomUUID().slice(0, 8)}`;
  const email = `${userId}@example.com`;
  await db.insert(usersTable).values({
    id: userId,
    email,
    passwordHash: "test-hash",
  });
  const token = await createSession(userId);
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    userId,
    email,
    token,
    baseUrl,
    async request(path, init = {}) {
      const headers = new Headers(init.headers ?? {});
      headers.set("Authorization", `Bearer ${token}`);
      if (!headers.has("Origin")) {
        headers.set("Origin", baseUrl);
      }
      const method = (init.method ?? "GET").toUpperCase();
      if ((init.body || method === "POST" || method === "PUT" || method === "PATCH") && !headers.has("Content-Type")) {
        headers.set("Content-Type", "application/json");
      }
      const res = await fetch(`${baseUrl}${path}`, { ...init, headers });
      const data = await res.json().catch(() => ({}));
      return { status: res.status, data };
    },
    async close() {
      await deleteAllOwnerKeys(userId).catch(() => undefined);
      await destroySession(token).catch(() => undefined);
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test("Phase 12A FIXTURE: All 5 provider adapters (Gemini, Groq, NVIDIA NIM, OpenAI, Anthropic Claude) execute chat, streaming, tools, vision, structured outputs, cancellation & secret redaction", async () => {
  resetProviderResilienceForTests();

  // 1. Google Gemini
  {
    const geminiSecret = "AIzaSyGeminiFixtureSecret9988776655";
    const captured = [];
    const provider = new GeminiProvider(
      [...GEMINI_MODELS],
      makeKeyManager("gemini", [geminiSecret]),
      {
        fetcher: async (url, init) => {
          captured.push({ url: String(url), init });
          if (String(url).includes("streamGenerateContent")) {
            return sseResponse([
              'data: {"candidates":[{"content":{"parts":[{"text":"Gemini "}]},"finishReason":null}]}\n\n',
              'data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":2,"totalTokenCount":7}}\n\n',
            ]);
          }
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        functionCall: {
                          name: "read_workspace_file",
                          args: { path: "README.md" },
                        },
                      },
                    ],
                  },
                  finishReason: "STOP",
                },
              ],
              usageMetadata: {
                promptTokenCount: 12,
                candidatesTokenCount: 8,
                totalTokenCount: 20,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        },
      },
    );

    const chatRes = await provider.chat({
      model: "gemini-2.5-flash",
      messages: [{ role: "user", content: "Inspect README" }],
      tools: [
        {
          type: "function",
          function: {
            name: "read_workspace_file",
            parameters: { type: "object", properties: { path: { type: "string" } } },
          },
        },
      ],
    });
    assert.equal(chatRes.provider, "gemini");
    assert.equal(chatRes.toolCalls?.[0]?.function?.name, "read_workspace_file");
    assert.equal(chatRes.usage?.totalTokens, 20);

    let streamed = "";
    const streamRes = await provider.stream(
      {
        model: "gemini-2.5-flash",
        messages: [{ role: "user", content: "Stream check" }],
      },
      (tok) => {
        streamed += tok;
      },
    );
    assert.equal(streamed, "Gemini ok");
    assert.equal(streamRes.content, "Gemini ok");
    assert.ok(
      captured.every(
        (c) =>
          c.init?.headers?.["x-goog-api-key"] === geminiSecret &&
          !c.url.includes(geminiSecret),
      ),
    );
  }

  // 2. Groq (with 429 key failover + custom OpenAI-compatible baseUrl)
  {
    const k1 = "gsk_GroqFixtureRateLimited111111111111";
    const k2 = "gsk_GroqFixtureHealthy2222222222222222";
    const calls = [];
    const provider = new GroqProvider(
      [...GROQ_MODELS],
      makeKeyManager("groq", [k1, k2]),
      {
        fetcher: async (url, init) => {
          const auth = init?.headers?.Authorization;
          calls.push({ url: String(url), auth });
          if (auth === `Bearer ${k1}`) {
            return new Response(
              JSON.stringify({ error: { message: `Rate limited for ${k1}` } }),
              { status: 429, headers: { "Retry-After": "12" } },
            );
          }
          return new Response(
            JSON.stringify({
              id: "groq-chat-1",
              model: "openai/gpt-oss-120b",
              choices: [
                {
                  message: { content: "Groq failover succeeded" },
                  finish_reason: "stop",
                },
              ],
              usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        },
      },
    );

    const res = await provider.chat({
      model: "openai/gpt-oss-120b",
      baseUrl: "https://proxy.groq.example.com/v1",
      compatibilityMode: "openai_compatible",
      messages: [{ role: "user", content: "hi" }],
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, "https://proxy.groq.example.com/v1/chat/completions");
    assert.equal(res.provider, "groq");
    assert.equal(res.content, "Groq failover succeeded");
    assert.equal(res.usage?.totalTokens, 13);
  }

  // 3. NVIDIA NIM (native chat, streaming tool delta, honest capability refusal)
  {
    const nvKey = "nvapi-NvidiaFixtureKey0011223344556677";
    const seenUrls = [];
    const provider = new NvidiaProvider(
      [...NVIDIA_MODELS],
      makeKeyManager("nvidia", [nvKey]),
      {
        fetcher: async (url, init) => {
          seenUrls.push(String(url));
          const body = JSON.parse(String(init?.body ?? "{}"));
          if (body.stream) {
            return sseResponse([
              'data: {"id":"nv-1","model":"nvidia/llama-3.1-nemotron-70b-instruct","choices":[{"delta":{"content":"NIM "}}]}\n\n',
              'data: {"id":"nv-1","choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_nv_1","type":"function","function":{"name":"list_dir","arguments":"{\\"path\\":"}}]}}]}\n\n',
              'data: {"id":"nv-1","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\".\\"}"}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":14,"completion_tokens":7,"total_tokens":21}}\n\n',
              "data: [DONE]\n\n",
            ]);
          }
          return new Response(
            JSON.stringify({
              id: "nv-chat-1",
              model: "nvidia/llama-3.1-nemotron-70b-instruct",
              choices: [{ message: { content: "Nemotron ok" }, finish_reason: "stop" }],
              usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        },
      },
    );

    let streamed = "";
    const streamRes = await provider.stream(
      {
        model: "nvidia/llama-3.1-nemotron-70b-instruct",
        messages: [{ role: "user", content: "List root dir" }],
        tools: [
          {
            type: "function",
            function: {
              name: "list_dir",
              parameters: { type: "object", properties: { path: { type: "string" } } },
            },
          },
        ],
      },
      (tok) => {
        streamed += tok;
      },
    );
    assert.equal(seenUrls[0], "https://integrate.api.nvidia.com/v1/chat/completions");
    assert.equal(streamed, "NIM ");
    assert.equal(streamRes.provider, "nvidia");
    assert.equal(streamRes.toolCalls?.[0]?.function?.name, "list_dir");
    assert.equal(streamRes.toolCalls?.[0]?.function?.arguments, '{"path":"."}');

    // DeepSeek R1 on NVIDIA NIM explicitly marks supportsTools: false and supportsVision: false
    await assert.rejects(
      () =>
        provider.chat({
          model: "deepseek-ai/deepseek-r1",
          messages: [{ role: "user", content: "Use tool" }],
          tools: [{ type: "function", function: { name: "x" } }],
        }),
      /does not support tool\/function calling/i,
    );
    await assert.rejects(
      () =>
        provider.chat({
          model: "nvidia/llama-3.1-nemotron-70b-instruct",
          messages: [
            {
              role: "user",
              content: "Analyze image",
              parts: [{ type: "image_base64", mimeType: "image/png", data: "AAAA" }],
            },
          ],
        }),
      /does not support image or vision/i,
    );
  }

  // 4. OpenAI (vision, o3-mini max_completion_tokens + abort cancellation)
  {
    const oaiKey = "sk-OpenAIFixtureKey998877665544332211";
    const capturedBodies = [];
    const provider = new OpenAIProvider(
      [...OPENAI_MODELS],
      makeKeyManager("openai", [oaiKey]),
      {
        fetcher: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? "{}"));
          capturedBodies.push(body);
          return new Response(
            JSON.stringify({
              id: "oai-1",
              model: body.model,
              choices: [
                {
                  message: { content: JSON.stringify({ status: "ok" }) },
                  finish_reason: "stop",
                },
              ],
              usage: { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        },
      },
    );

    const visionRes = await provider.chat({
      model: "gpt-4.1",
      messages: [
        {
          role: "user",
          content: "Describe screenshot",
          parts: [
            { type: "text", text: "What is in this screenshot?" },
            { type: "image_base64", mimeType: "image/png", data: "iVBORw0KGgo=" },
          ],
        },
      ],
      structuredOutput: {
        mimeType: "application/json",
        schema: { type: "object", properties: { status: { type: "string" } } },
      },
    });
    assert.equal(visionRes.provider, "openai");
    assert.equal(visionRes.content, '{"status":"ok"}');
    assert.equal(capturedBodies[0].messages[0].content[1].type, "image_url");
    assert.equal(capturedBodies[0].response_format.type, "json_schema");

    await provider.chat({
      model: "o3-mini",
      temperature: 0.7,
      maxOutputTokens: 2048,
      messages: [{ role: "user", content: "Solve puzzle" }],
    });
    assert.equal(capturedBodies[1].max_completion_tokens, 2048);
    assert.equal(capturedBodies[1].max_tokens, undefined);
    assert.equal(capturedBodies[1].temperature, undefined);

    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () =>
        provider.chat({
          model: "gpt-4.1",
          messages: [{ role: "user", content: "cancel" }],
          signal: ac.signal,
        }),
      (err) => err?.name === "AbortError",
    );
  }

  // 5. Anthropic Claude (x-api-key, alternating turns, structured tool, SSE, 529 retry, compatible baseUrl)
  {
    const claudeKey = "sk-ant-AnthropicFixtureKey554433221100";
    const capturedRequests = [];
    let attempt529 = 0;
    const provider = new AnthropicProvider(
      [...ANTHROPIC_MODELS],
      makeKeyManager("anthropic", [claudeKey]),
      {
        fetcher: async (url, init) => {
          const body = JSON.parse(String(init?.body ?? "{}"));
          capturedRequests.push({
            url: String(url),
            headers: init?.headers,
            body,
          });
          if (body.stream) {
            return sseResponse([
              'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_stream_1","model":"claude-sonnet-4-20250514","usage":{"input_tokens":18}}}\n\n',
              'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
              'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Claude "}}\n\n',
              'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"streams"}}\n\n',
              'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"search_code","input":{}}}\n\n',
              'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"q\\":\\"auth\\"}"}}\n\n',
              'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":11}}\n\n',
            ]);
          }
          if (attempt529 === 0) {
            attempt529 += 1;
            return new Response(
              JSON.stringify({
                error: {
                  type: "overloaded_error",
                  message: `Overloaded secret ${claudeKey}`,
                },
              }),
              { status: 529 },
            );
          }
          return new Response(
            JSON.stringify({
              id: "msg_json_1",
              model: "claude-sonnet-4-20250514",
              stop_reason: "tool_use",
              content: [
                {
                  type: "tool_use",
                  id: "toolu_struct",
                  name: "__structured_output",
                  input: { summary: "verified", ok: true },
                },
              ],
              usage: { input_tokens: 22, output_tokens: 9 },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        },
      },
    );

    // Consecutive user & tool turns should be coalesced into strictly alternating user/assistant messages
    const structuredRes = await provider.chat({
      model: "claude-sonnet-4-20250514",
      baseUrl: "https://claude-proxy.example.com",
      compatibilityMode: "anthropic_compatible",
      messages: [
        { role: "system", content: "You are helpful." },
        { role: "user", content: "First user note" },
        { role: "user", content: "Second user note" },
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "c1", type: "function", function: { name: "ping", arguments: "{}" } }],
        },
        { role: "tool", toolCallId: "c1", name: "ping", content: '{"pong":true}' },
        { role: "user", content: "Summarize now" },
      ],
      structuredOutput: {
        mimeType: "application/json",
        schema: { type: "object", properties: { ok: { type: "boolean" } } },
      },
    });
    assert.equal(attempt529, 1); // Retried once after 529 overloaded
    assert.equal(structuredRes.provider, "anthropic");
    assert.deepEqual(JSON.parse(structuredRes.content), { summary: "verified", ok: true });
    assert.equal(
      capturedRequests[0].url,
      "https://claude-proxy.example.com/v1/messages",
    );
    assert.equal(capturedRequests[0].headers["x-api-key"], claudeKey);
    assert.equal(capturedRequests[0].headers["anthropic-version"], "2023-06-01");
    assert.equal(capturedRequests[0].body.system, "You are helpful.");
    assert.deepEqual(
      capturedRequests[0].body.messages.map((m) => m.role),
      ["user", "assistant", "user"],
    );

    let claudeTokens = "";
    const streamRes = await provider.stream(
      {
        model: "claude-sonnet-4-20250514",
        messages: [{ role: "user", content: "Stream with tool" }],
        tools: [{ type: "function", function: { name: "search_code" } }],
      },
      (tok) => {
        claudeTokens += tok;
      },
    );
    assert.equal(claudeTokens, "Claude streams");
    assert.equal(streamRes.toolCalls?.[0]?.function?.name, "search_code");
    assert.equal(streamRes.usage?.totalTokens, 29);
  }
});

test("Phase 12A: Circuit breaker state transitions & cross-provider fault isolation", () => {
  resetProviderResilienceForTests();
  const ownerId = "owner-circuit-test";

  assert.equal(canAttemptProvider(ownerId, "openai").allowed, true);
  assert.equal(canAttemptProvider(ownerId, "nvidia").allowed, true);

  // Trigger threshold (3 consecutive failures) on OpenAI only
  recordProviderFailure(ownerId, "openai", {
    code: "temporary_failure",
    message: "OpenAI 503 #1",
  });
  recordProviderFailure(ownerId, "openai", {
    code: "temporary_failure",
    message: "OpenAI 503 #2",
  });
  assert.equal(canAttemptProvider(ownerId, "openai").state, "closed");

  recordProviderFailure(ownerId, "openai", {
    code: "temporary_failure",
    message: "OpenAI 503 #3 sk-ShouldRedactSecretValue1234567890",
  });

  const openDecision = canAttemptProvider(ownerId, "openai");
  assert.equal(openDecision.allowed, false);
  assert.equal(openDecision.state, "open");
  assert.ok(!String(openDecision.reason).includes("sk-ShouldRedactSecretValue"));

  // Other 4 providers must remain closed and usable!
  for (const healthy of ["gemini", "groq", "nvidia", "anthropic"]) {
    const decision = canAttemptProvider(ownerId, healthy);
    assert.equal(decision.allowed, true);
    assert.equal(decision.state, "closed");
  }

  // Record success closes circuit cleanly
  recordProviderSuccess(ownerId, "openai", {
    availableModels: [{ id: "gpt-4.1", label: "GPT-4.1", supportsStreaming: true }],
  });
  const recovered = getProviderCircuitSnapshot(ownerId, "openai");
  assert.equal(recovered.circuitState, "closed");
  assert.equal(recovered.failureCount, 0);
  assert.equal(recovered.availableModels.length, 1);
});

test("Phase 12A: SSRF baseUrl validation, KeyVault multi-provider CRUD, pre-save validate, revoke isolation, and /api/keys routes", async () => {
  resetUserKeyPoolCoordinatorsForTest();
  resetUserRateLimitsForTest();
  resetProviderResilienceForTests();

  // SSRF checks
  assert.equal(validateProviderBaseUrl("https://integrate.api.nvidia.com/v1").ok, true);
  assert.equal(validateProviderBaseUrl("http://integrate.api.nvidia.com/v1").ok, false);
  assert.equal(validateProviderBaseUrl("https://127.0.0.1/v1").ok, false);
  assert.equal(validateProviderBaseUrl("https://localhost:8080/v1").ok, false);
  assert.equal(validateProviderBaseUrl("https://169.254.169.254/latest").ok, false);
  assert.equal(validateProviderBaseUrl("https://10.0.0.5/v1").ok, false);
  assert.equal(validateProviderBaseUrl("https://user:pass@api.openai.com/v1").ok, false);
  assert.equal(validateProviderBaseUrl("https://api.openai.com/v1?foo=bar").ok, false);

  assert.deepEqual(KEY_VAULT_PROVIDERS, [
    "gemini",
    "groq",
    "nvidia",
    "openai",
    "anthropic",
  ]);
  assert.ok(PROVIDER_DEFAULT_BASE_URLS.nvidia.startsWith("https://"));
  assert.ok(PROVIDER_SUPPORTED_COMPATIBILITY_MODES.anthropic.includes("anthropic_compatible"));

  await withMasterKey(async () => {
    // Test pre-save candidate validation without storing in DB
    const nvCandidateKey = "nvapi-CandidateValidation1234567890abcd";
    const validated = await validateCandidateKey({
      provider: "nvidia",
      apiKey: nvCandidateKey,
      fetchImpl: async (url) => {
        assert.equal(String(url), "https://integrate.api.nvidia.com/v1/models");
        return new Response(
          JSON.stringify({
            data: [
              { id: "nvidia/llama-3.1-nemotron-70b-instruct" },
              { id: "qwen/qwen2.5-coder-32b-instruct" },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });
    assert.equal(validated.status, "healthy");
    assert.equal(validated.availableModels.length, 2);
    assert.equal(validated.last4, nvCandidateKey.slice(-4));

    const authedA = await createAuthedTestApp();
    const authedB = await createAuthedTestApp();
    try {
      await withMockGlobalFetch(
        async (url, init) => {
          if (url.includes("integrate.api.nvidia.com")) {
            return new Response(
              JSON.stringify({
                data: [{ id: "nvidia/llama-3.1-nemotron-70b-instruct" }],
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          if (url.includes("api.anthropic.com")) {
            assert.equal(init?.headers?.["anthropic-version"], "2023-06-01");
            return new Response(
              JSON.stringify({
                data: [{ id: "claude-sonnet-4-20250514", display_name: "Claude Sonnet 4" }],
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          if (url.includes("api.openai.com")) {
            return new Response(
              JSON.stringify({
                data: [{ id: "gpt-4.1" }, { id: "gpt-4o" }],
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response(JSON.stringify({ data: [] }), { status: 200 });
        },
        async () => {
          // Validate via HTTP without saving
          const nvKey = "nvapi-HttpVaultSecretKey009988776655";
          const valRes = await authedA.request("/api/keys/validate", {
            method: "POST",
            body: JSON.stringify({ provider: "nvidia", apiKey: nvKey }),
          });
          assert.equal(valRes.status, 200);
          assert.equal(valRes.data.provider, "nvidia");
          assert.equal(valRes.data.status, "healthy");
          assert.ok(valRes.data.availableModels.length > 0);
          assert.ok(!JSON.stringify(valRes.data).includes(nvKey));

          // Save NVIDIA, OpenAI, and Anthropic keys
          const addNv = await authedA.request("/api/keys", {
            method: "POST",
            body: JSON.stringify({
              provider: "nvidia",
              keys: nvKey,
              label: "Primary NIM",
            }),
          });
          assert.equal(addNv.status, 201);
          assert.equal(addNv.data.summary.added, 1);
          const nvKeyId = addNv.data.results[0].key.id;
          assert.ok(!JSON.stringify(addNv.data).includes(nvKey));

          const claudeKey = "sk-ant-HttpClaudeSecretKey112233445566";
          const addAnthropic = await authedA.request("/api/keys", {
            method: "POST",
            body: JSON.stringify({
              provider: "anthropic",
              keys: claudeKey,
              label: "Claude Team",
            }),
          });
          assert.equal(addAnthropic.status, 201);
          assert.equal(addAnthropic.data.summary.added, 1);

          // Update/rotate label & custom HTTPS baseUrl
          const patchRes = await authedA.request(`/api/keys/${encodeURIComponent(nvKeyId)}`, {
            method: "PATCH",
            body: JSON.stringify({
              label: "NIM Custom Proxy",
              compatibilityMode: "openai_compatible",
              baseUrl: "https://nim-gateway.example.com/v1",
            }),
          });
          assert.equal(patchRes.status, 200);
          assert.equal(patchRes.data.key.label, "NIM Custom Proxy");
          assert.equal(patchRes.data.key.compatibilityMode, "openai_compatible");
          assert.equal(patchRes.data.key.baseUrl, "https://nim-gateway.example.com/v1");

          // Cross-owner isolation: user B cannot patch/revoke/delete user A's key
          const crossPatch = await authedB.request(`/api/keys/${encodeURIComponent(nvKeyId)}`, {
            method: "PATCH",
            body: JSON.stringify({ label: "Hijack" }),
          });
          assert.equal(crossPatch.status, 404);
          const crossRevoke = await authedB.request(`/api/keys/${encodeURIComponent(nvKeyId)}/revoke`, {
            method: "POST",
          });
          assert.equal(crossRevoke.status, 404);

          // KeyPool acquires active NVIDIA key
          const poolBefore = await resolveKeySource(authedA.userId, "nvidia");
          assert.equal(poolBefore.getStatus().available, 1);
          const leased = await acquireKeyLease(poolBefore);
          assert.equal(leased?.secret, nvKey);

          // Revoke NVIDIA key: excluded from active leases, retained in listing with revoked status
          const revokeRes = await authedA.request(`/api/keys/${encodeURIComponent(nvKeyId)}/revoke`, {
            method: "POST",
          });
          assert.equal(revokeRes.status, 200);
          assert.equal(revokeRes.data.key.status, "revoked");
          assert.ok(revokeRes.data.key.revokedAt);

          await assert.rejects(
            () => resolveKeySource(authedA.userId, "nvidia"),
            (err) => err && err.code === "platform_keys_disabled",
          );

          // Provider health summary reports all 5 providers cleanly
          const providersRes = await authedA.request("/api/keys/providers");
          assert.equal(providersRes.status, 200);
          assert.equal(providersRes.data.providers.length, 5);
          const nvSummary = providersRes.data.providers.find((p) => p.provider === "nvidia");
          const anthSummary = providersRes.data.providers.find((p) => p.provider === "anthropic");
          assert.equal(nvSummary.revokedKeyCount, 1);
          assert.equal(nvSummary.activeKeyCount, 0);
          assert.equal(anthSummary.healthyKeyCount, 1);
          assert.equal(anthSummary.availableModels[0].id, "claude-sonnet-4-20250514");

          // Also verify programmatic updateOwnerKey + revokeOwnerKey + listOwnerKeys
          const allKeys = await listOwnerKeys(authedA.userId);
          assert.equal(allKeys.length, 2);
          const rotated = await updateOwnerKey(authedA.userId, nvKeyId, { label: "Rotated Revoked" });
          assert.equal(rotated?.label, "Rotated Revoked");
          const alreadyRevoked = await revokeOwnerKey(authedA.userId, nvKeyId);
          assert.equal(alreadyRevoked?.status, "revoked");
        },
      );
    } finally {
      await authedB.close();
      await authedA.close();
    }
  }, { ALLOW_PLATFORM_KEYS: "false" });
});

test("Phase 12A: Unified Eren architecture — ErenUniversalClient, DeepWork session, ModelRouter & popup-orchestrator", async () => {
  resetProviderResilienceForTests();

  // 1. Gemini schema & conversation translation helpers
  const normalizedSchema = normalizeToolParametersSchema({
    type: "OBJECT",
    properties: {
      path: { type: "STRING", nullable: true },
      depth: { type: "INTEGER" },
    },
    required: ["path"],
  });
  assert.equal(normalizedSchema.type, "object");
  assert.equal(normalizedSchema.properties.path.type, "string");
  assert.equal("nullable" in normalizedSchema.properties.path, false);
  assert.equal(normalizedSchema.properties.depth.type, "integer");

  const aiDefs = translateGeminiToolsToAiDefinitions([
    {
      functionDeclarations: [
        {
          name: "read_file",
          description: "Read workspace file",
          parameters: { type: "OBJECT", properties: { path: { type: "STRING" } } },
        },
      ],
    },
  ]);
  assert.equal(aiDefs[0].function.parameters.type, "object");

  const translatedMsgs = translateGeminiContentsToAiMessages("System prompt", [
    { role: "user", parts: [{ text: "Check README" }] },
    {
      role: "model",
      parts: [{ functionCall: { id: "fc_1", name: "read_file", args: { path: "README.md" } } }],
    },
    {
      role: "user",
      parts: [{ functionResponse: { name: "read_file", response: { content: "hi" } } }],
    },
  ]);
  assert.equal(translatedMsgs[0].role, "system");
  assert.equal(translatedMsgs[1].role, "user");
  assert.equal(translatedMsgs[2].role, "assistant");
  assert.equal(translatedMsgs[3].role, "tool");
  assert.equal(translatedMsgs[3].toolCallId, "fc_1");

  // 2. Provider model resolution
  assert.equal((await resolveUniversalProviderForModel("gemini-2.5-flash")).providerId, "gemini");
  assert.equal((await resolveUniversalProviderForModel("openai/gpt-oss-120b")).providerId, "groq");
  assert.equal(
    (await resolveUniversalProviderForModel("nvidia/llama-3.1-nemotron-70b-instruct")).providerId,
    "nvidia",
  );
  assert.equal((await resolveUniversalProviderForModel("gpt-4.1")).providerId, "openai");
  assert.equal(
    (await resolveUniversalProviderForModel("claude-sonnet-4-20250514")).providerId,
    "anthropic",
  );
  assert.deepEqual(
    await resolveUniversalProviderForModel("nvidia::custom/my-nim-model"),
    { providerId: "nvidia", effectiveModelId: "custom/my-nim-model" },
  );

  // 3. ErenUniversalClient runs unified turns across NVIDIA, OpenAI, and Anthropic behind one ErenModelClient
  const seenProviders = [];
  const fakeProviderRegistry = {
    nvidia: new NvidiaProvider(
      [...NVIDIA_MODELS],
      makeKeyManager("nvidia", ["nvapi-UnifiedClientKey1234567890"]),
      {
        fetcher: async () => {
          seenProviders.push("nvidia");
          return new Response(
            JSON.stringify({
              id: "nv-uni",
              model: "nvidia/llama-3.1-nemotron-70b-instruct",
              choices: [
                {
                  message: {
                    content: "",
                    tool_calls: [
                      {
                        id: "nv_call_1",
                        type: "function",
                        function: { name: "read_file", arguments: '{"path":"README.md"}' },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
              usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        },
      },
    ),
    openai: new OpenAIProvider(
      [...OPENAI_MODELS],
      makeKeyManager("openai", ["sk-UnifiedOpenAIKey1234567890"]),
      {
        fetcher: async () => {
          seenProviders.push("openai");
          return new Response(
            JSON.stringify({
              id: "oai-uni",
              model: "gpt-4.1",
              choices: [{ message: { content: "OpenAI unified turn" }, finish_reason: "stop" }],
              usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        },
      },
    ),
    anthropic: new AnthropicProvider(
      [...ANTHROPIC_MODELS],
      makeKeyManager("anthropic", ["sk-ant-UnifiedAnthropic1234567890"]),
      {
        fetcher: async () => {
          seenProviders.push("anthropic");
          return new Response(
            JSON.stringify({
              id: "anth-uni",
              model: "claude-sonnet-4-20250514",
              stop_reason: "end_turn",
              content: [{ type: "text", text: "Anthropic unified turn" }],
              usage: { input_tokens: 11, output_tokens: 6 },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        },
      },
    ),
  };
  const universalClient = new ErenUniversalClient({
    resolveProvider: (id) => fakeProviderRegistry[id],
  });

  const nvTurn = await universalClient.generateTurn({
    model: "nvidia/llama-3.1-nemotron-70b-instruct",
    systemInstruction: "Assist cleanly",
    contents: [{ role: "user", parts: [{ text: "Read readme" }] }],
    deadlineAt: Date.now() + 30_000,
    tools: [
      {
        functionDeclarations: [
          {
            name: "read_file",
            parameters: { type: "OBJECT", properties: { path: { type: "STRING" } } },
          },
        ],
      },
    ],
  });
  assert.equal(nvTurn.effectiveModel, "nvidia/llama-3.1-nemotron-70b-instruct");
  assert.equal(nvTurn.content.parts[0]?.functionCall?.name, "read_file");

  const oaiTurn = await universalClient.generateTurn({
    model: "gpt-4.1",
    systemInstruction: "Assist cleanly",
    contents: [{ role: "user", parts: [{ text: "Hello OpenAI" }] }],
    deadlineAt: Date.now() + 30_000,
    allowModelFallback: false,
    strictModelPolicy: true,
  });
  assert.equal(oaiTurn.effectiveModel, "gpt-4.1");
  assert.equal(oaiTurn.content.parts[0]?.text, "OpenAI unified turn");

  // 4. DeepWork uses the exact same unified ErenUniversalClient without split assistants
  const dwSnapshot = buildDeepWorkModelSnapshot({
    selectedModelId: "claude-sonnet-4-20250514",
    allowModelFallback: false,
  });
  assert.equal(dwSnapshot.providerId, "anthropic");
  assert.equal(dwSnapshot.supportsVision, true);
  assert.equal(dwSnapshot.supportedTools, true);

  const dwTurn = await executeDeepWorkModelTurn({
    snapshot: dwSnapshot,
    userId: "user-dw-test",
    systemInstruction: "Execute background task",
    tools: [],
    contents: [{ role: "user", parts: [{ text: "Audit repo" }] }],
    deadlineAt: Date.now() + 30_000,
    modelClient: universalClient,
  });
  assert.equal(dwTurn.response.content.parts[0]?.text, "Anthropic unified turn");
  assert.equal(dwTurn.usageDelta.totalTokens, 17);
  assert.deepEqual(seenProviders, ["nvidia", "openai", "anthropic"]);

  // 5. ModelRouter capability checks & readiness summary across all 5 providers
  const nimSpec = getCapabilitySpecForModelId("nvidia/llama-3.1-nemotron-70b-instruct");
  assert.equal(nimSpec?.provider, "nvidia");
  assert.equal(nimSpec?.supportsVision, false);
  assert.throws(
    () =>
      selectModelForTask({
        taskType: "screenshot_understanding",
        requiresVision: true,
        explicitModelId: "nvidia/llama-3.1-nemotron-70b-instruct",
        allowEscalation: false,
      }),
    { name: "ModelCapabilityError" },
  );
  const escalated = selectModelForTask({
    taskType: "screenshot_understanding",
    requiresVision: true,
    explicitModelId: "nvidia/llama-3.1-nemotron-70b-instruct",
    allowEscalation: true,
  });
  assert.equal(escalated.escalatedFromModel, "nvidia/llama-3.1-nemotron-70b-instruct");

  const readiness = await checkModelRuntimeReadiness(undefined);
  for (const p of KEY_VAULT_PROVIDERS) {
    assert.ok(readiness.providers?.[p], `readiness missing provider summary for ${p}`);
  }

  // 6. Contextual popup triggers ONLY on explicit user setup requests, NEVER on ordinary/coding prompts
  const popupSessionBase = {
    id: "sess-p12a-popup",
    ownerId: "u-p12a-popup",
    projectId: "default",
    dismissedPopupKeys: [],
    resolvedPopups: [],
  };
  const actionableGate = {
    executionAllowed: true,
    category: "actionable",
    toolScope: "full",
    requiresClarification: false,
    reason: "actionable",
  };
  for (const [prompt, expectedProvider, expectedPopupType] of [
    ["add my nvidia api key", "nvidia", "api_key_config"],
    ["connect my openai account", "openai", "ai_provider_connect"],
    ["configure anthropic claude api key", "anthropic", "api_key_config"],
    ["set up groq api key", "groq", "api_key_config"],
  ]) {
    const decision = await evaluateContextualPopupForPrompt({
      session: { ...popupSessionBase, task: prompt },
      userId: "u-p12a-popup",
      executionGate: actionableGate,
      hasCustomModelClient: false,
    });
    assert.equal(decision.queue.length, 1, `Expected popup trigger for "${prompt}"`);
    assert.equal(decision.queue[0]?.popupType, expectedPopupType);
    assert.equal(decision.queue[0]?.provider, expectedProvider);
  }

  for (const benignPrompt of [
    "hello, can you explain how async/await works?",
    "build a settings dashboard where users can store an openai api key and nvidia nim endpoint",
    "fix a typescript bug in anthropic-provider.ts",
  ]) {
    const decision = await evaluateContextualPopupForPrompt({
      session: { ...popupSessionBase, task: benignPrompt },
      userId: "u-p12a-popup",
      executionGate: actionableGate,
      hasCustomModelClient: true,
    });
    assert.equal(
      decision.queue.length,
      0,
      `Must NOT open popup during ordinary/software-building prompt: "${benignPrompt}"`,
    );
  }

  const nvPopup = buildPopupRequest({
    popupType: "api_key_config",
    provider: "nvidia",
    reason: "User explicitly requested NVIDIA NIM configuration.",
  });
  const providerField = nvPopup.requiredFields.find((f) => f.name === "provider");
  assert.deepEqual(
    providerField?.options?.map((o) => o.value),
    ["gemini", "groq", "nvidia", "openai", "anthropic"],
  );
  assert.equal(providerField?.defaultValue, "nvidia");
});

test(
  "Phase 12A Optional Live Provider Smoke (gated behind RUN_LIVE_PROVIDER_SMOKE=1)",
  {
    skip:
      process.env.RUN_LIVE_PROVIDER_SMOKE === "1"
        ? false
        : "NOT_VERIFIED live external provider smoke skipped (set RUN_LIVE_PROVIDER_SMOKE=1 with real API keys to run).",
  },
  async () => {
    const checks = [
      {
        provider: "openai",
        env: "OPENAI_API_KEY",
        model: "gpt-4o-mini",
        instance: new OpenAIProvider([...OPENAI_MODELS]),
      },
      {
        provider: "anthropic",
        env: "ANTHROPIC_API_KEY",
        model: "claude-3-5-haiku-20241022",
        instance: new AnthropicProvider([...ANTHROPIC_MODELS]),
      },
      {
        provider: "nvidia",
        env: "NVIDIA_API_KEY",
        model: "meta/llama-3.3-70b-instruct",
        instance: new NvidiaProvider([...NVIDIA_MODELS]),
      },
    ];
    let ran = 0;
    for (const c of checks) {
      if (!process.env[c.env]?.trim()) continue;
      const res = await c.instance.chat({
        model: c.model,
        messages: [{ role: "user", content: "Reply with OK only." }],
        maxOutputTokens: 16,
      });
      assert.ok(res.content.length > 0);
      ran += 1;
    }
    assert.ok(ran > 0, "RUN_LIVE_PROVIDER_SMOKE=1 was set, but no live provider env keys were provided.");
  },
);
