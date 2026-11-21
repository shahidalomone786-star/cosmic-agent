import test from "node:test";
import assert from "node:assert/strict";
import { GeminiProvider } from "../test-dist/gemini-provider.mjs";

function fakeKeyManager() {
  const leases = [
    { id: "gemini-key-1", secret: "server-secret-1" },
    { id: "gemini-key-2", secret: "server-secret-2" },
  ];
  const state = { index: 0, rateLimited: [], failures: [] };
  return {
    state,
    getStatus: () => ({ configured: 5, available: 5, keys: [] }),
    acquire: () => leases[state.index++],
    markSuccess: () => undefined,
    markRateLimited: (id) => state.rateLimited.push(id),
    markFailure: (id) => state.failures.push(id),
  };
}

function providerWith(keyManager) {
  return new GeminiProvider([{
    id: "gemini-3.5-flash",
    displayName: "Gemini 3.5 Flash",
    provider: "gemini",
    capabilities: ["fast"],
    contextWindow: 1_048_576,
    enabled: true,
    recommended: false,
  }], keyManager);
}

test("Gemini 429 cools down one key and performs only one bounded fallback attempt", async () => {
  const keyManager = fakeKeyManager();
  const requests = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const headers = init?.headers instanceof Headers
      ? Object.fromEntries(init.headers.entries())
      : (init?.headers ?? {});
    requests.push({ url: String(input), headers });
    if (requests.length === 1) return new Response(JSON.stringify({ error: { message: "rate limit exceeded" } }), { status: 429 });
    return new Response(JSON.stringify({
      responseId: "response-1",
      candidates: [{ content: { parts: [{ text: "GEMINI_OK" }] } }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const provider = providerWith(keyManager);
    const result = await provider.chat({ model: "gemini-3.5-flash", messages: [{ role: "user", content: "hello" }] });
    assert.equal(result.content, "GEMINI_OK");
    assert.equal(requests.length, 2);
    assert.deepEqual(keyManager.state.rateLimited, ["gemini-key-1"]);
    assert.match(requests[0].url, /generativelanguage\.googleapis\.com\/v1beta\/models\/gemini-3\.5-flash:generateContent/);
    assert.equal(requests[0].url.includes("key="), false);
    assert.equal(requests[1].url.includes("key="), false);
    assert.equal(requests[0].headers["x-goog-api-key"], "server-secret-1");
    assert.equal(requests[1].headers["x-goog-api-key"], "server-secret-2");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Gemini attempts every eligible numbered slot after repeated 429 responses", async () => {
  const leases = Array.from({ length: 12 }, (_, index) => ({
    id: `gemini-key-${index + 1}`,
    secret: `placeholder-${index + 1}`,
  }));
  const state = { index: 0, rateLimited: [], statuses: leases.map((lease) => ({ id: lease.id, lastFailureCategory: undefined })) };
  const keyManager = {
    getStatus: () => ({
      configured: leases.length,
      available: leases.length - state.rateLimited.length,
      keys: state.statuses.map((key) => ({ ...key, status: "rate_limited", rateLimitCount: 1 })),
    }),
    acquire: () => leases[state.index++],
    markSuccess: () => undefined,
    markRateLimited: (id) => {
      state.rateLimited.push(id);
      const key = state.statuses.find((item) => item.id === id);
      if (key) key.lastFailureCategory = "RATE_LIMITED_429";
    },
    markFailure: () => undefined,
    recordAttempt: () => undefined,
  };
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => {
    requests += 1;
    return new Response(JSON.stringify({ error: { message: "rate limit exceeded" } }), { status: 429 });
  };
  try {
    await assert.rejects(
      () => providerWith(keyManager).chat({ model: "gemini-3.5-flash", messages: [{ role: "user", content: "hello" }] }),
      (error) => error.code === "rate_limited" && /12 attempt/.test(error.message),
    );
    assert.equal(requests, 12);
    assert.deepEqual(state.rateLimited, leases.map((lease) => lease.id));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Gemini retries transient network failures and 5xx responses across independent slots", async () => {
  const leases = [
    { id: "gemini-key-1", secret: "network-key" },
    { id: "gemini-key-2", secret: "server-key" },
    { id: "gemini-key-3", secret: "five-hundred-key" },
    { id: "gemini-key-4", secret: "success-key" },
  ];
  const state = { index: 0, failures: [] };
  const keyManager = {
    getStatus: () => ({ configured: leases.length, available: leases.length, keys: [] }),
    acquire: () => leases[state.index++],
    markSuccess: () => undefined,
    markRateLimited: () => undefined,
    markFailure: (id) => state.failures.push(id),
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    if (state.failures.length === 0) throw new Error("socket reset");
    if (state.failures.length === 1) return new Response("upstream unavailable", { status: 503 });
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "RECOVERED" }] } }] }), { status: 200 });
  };
  try {
    const result = await providerWith(keyManager).chat({ model: "gemini-3.5-flash", role: "backend", messages: [{ role: "user", content: "hello" }] });
    assert.equal(result.content, "RECOVERED");
    assert.deepEqual(state.failures, ["gemini-key-1", "gemini-key-2"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("quota-style 403 responses are treated as rate limits and fail cleanly when all slots are unavailable", async () => {
  const state = { index: 0, rateLimited: [] };
  const leases = [
    { id: "gemini-key-1", secret: "quota-key-1" },
    { id: "gemini-key-2", secret: "quota-key-2" },
  ];
  const keyManager = {
    getStatus: () => ({ configured: 2, available: 2, keys: [] }),
    acquire: () => leases[state.index++],
    markSuccess: () => undefined,
    markRateLimited: (id) => state.rateLimited.push(id),
    markFailure: () => undefined,
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: "quota resource exhausted" } }), { status: 403 });
  try {
    await assert.rejects(
      () => providerWith(keyManager).chat({ model: "gemini-3.5-flash", messages: [{ role: "user", content: "hello" }] }),
      (error) => error.code === "temporary_failure" && /all configured Gemini keys/i.test(error.message),
    );
    assert.deepEqual(state.rateLimited, ["gemini-key-1", "gemini-key-2"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("five concurrent role requests acquire separate key slots", async () => {
  const leases = Array.from({ length: 5 }, (_, index) => ({ id: `gemini-key-${index + 1}`, secret: `concurrent-${index + 1}` }));
  const state = { index: 0, used: [] };
  const keyManager = {
    getStatus: () => ({ configured: 5, available: 5, keys: [] }),
    acquire: () => {
      const lease = leases[state.index++];
      if (lease) state.used.push(lease.id);
      return lease;
    },
    markSuccess: () => undefined,
    markRateLimited: () => undefined,
    markFailure: () => undefined,
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const headers = init?.headers ?? {};
    assert.equal(String(input).includes("key="), false);
    assert.match(String(headers["x-goog-api-key"] ?? ""), /^concurrent-/);
    await new Promise((resolve) => setTimeout(resolve, 2));
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "ROLE_OK" }] } }] }), { status: 200 });
  };
  try {
    const roles = ["manager", "frontend", "backend", "reviewer", "validator"];
    const results = await Promise.all(roles.map((role) => providerWith(keyManager).chat({ model: "gemini-3.5-flash", role, messages: [{ role: "user", content: role }] })));
    assert.deepEqual(results.map((result) => result.content), ["ROLE_OK", "ROLE_OK", "ROLE_OK", "ROLE_OK", "ROLE_OK"]);
    assert.deepEqual(state.used, leases.map((lease) => lease.id));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Gemini sends native JSON MIME and schema configuration and reports normal completion metadata", async () => {
  const keyManager = fakeKeyManager();
  const originalFetch = globalThis.fetch;
  let body;
  globalThis.fetch = async (_input, init) => {
    body = JSON.parse(init.body);
    return new Response(JSON.stringify({
      responseId: "structured-response",
      candidates: [{
        finishReason: "STOP",
        content: { parts: [{ text: "{\"files\":[]}" }] },
      }],
      usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 7, totalTokenCount: 18 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const result = await providerWith(keyManager).chat({
      model: "gemini-3.5-flash",
      messages: [{ role: "user", content: "proposal" }],
      maxOutputTokens: 8000,
      structuredOutput: {
        mimeType: "application/json",
        schema: {
          type: "OBJECT",
          properties: { files: { type: "ARRAY", items: { type: "OBJECT" } } },
          required: ["files"],
        },
      },
    });
    assert.equal(body.generationConfig.responseMimeType, "application/json");
    assert.deepEqual(body.generationConfig.responseSchema.required, ["files"]);
    assert.deepEqual(result.usage, { inputTokens: 11, outputTokens: 7, totalTokens: 18, exact: true });
    assert.deepEqual(result.termination, { classification: "normal_completion", finishReason: "STOP" });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Gemini structured-output request shape is model-agnostic", async () => {
  const modelIds = [
    "gemini-3.8-flash",
    "gemini-3.7-flash",
    "gemini-3.6-flash",
    "gemini-3.5-flash",
    "gemini-3.5-flash-lite",
    "gemini-3.1-flash-lite",
    "gemini-3.1-pro-preview",
    "gemini-3-flash-preview",
    "gemini-2.5-pro",
    "gemini-2.5-flash",
    "gemini-2.5-flash-lite",
  ];
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (input, init) => {
    requests.push({ url: String(input), body: JSON.parse(init.body) });
    return new Response(JSON.stringify({
      responseId: "model-agnostic-response",
      candidates: [{ content: { parts: [{ text: "{\"ok\":true}" }] } }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    for (const model of modelIds) {
      await providerWith(fakeKeyManager()).chat({
        model,
        messages: [{ role: "user", content: "return JSON" }],
        structuredOutput: {
          mimeType: "application/json",
          schema: { type: "OBJECT", properties: { ok: { type: "BOOLEAN" } }, required: ["ok"] },
        },
      });
    }
    assert.equal(requests.length, modelIds.length);
    for (const [index, request] of requests.entries()) {
      assert.match(request.url, new RegExp(`/models/${modelIds[index]}:generateContent`));
      assert.deepEqual(request.body.generationConfig, {
        responseMimeType: "application/json",
        responseSchema: { type: "OBJECT", properties: { ok: { type: "BOOLEAN" } }, required: ["ok"] },
      });
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Gemini classifies MAX_TOKENS without treating it as a normal completion", async () => {
  const keyManager = fakeKeyManager();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    candidates: [{
      finishReason: "MAX_TOKENS",
      finishMessage: "Output limit reached.",
      content: { parts: [{ text: "{\"summary\":\"partial\"" }] },
    }],
    usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 8000, totalTokenCount: 8100 },
  }), { status: 200 });
  try {
    const result = await providerWith(keyManager).chat({
      model: "gemini-3.5-flash",
      messages: [{ role: "user", content: "proposal" }],
      maxOutputTokens: 8000,
    });
    assert.equal(result.termination.classification, "max_tokens");
    assert.equal(result.termination.finishReason, "MAX_TOKENS");
    assert.equal(result.termination.finishMessage, "Output limit reached.");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Gemini provider errors remain classified without exposing response details", async () => {
  const keyManager = fakeKeyManager();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    error: { message: "authorization=server-secret-value" },
  }), { status: 400 });
  try {
    await assert.rejects(
      () => providerWith(keyManager).chat({ model: "gemini-3.5-flash", messages: [{ role: "user", content: "proposal" }] }),
      (error) => error.code === "provider_error" && !error.message.includes("server-secret-value"),
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});