import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  FreeLLMAPIProvider,
  OmniRouteProvider,
  gatewayProviderIdForModel,
} from "../test-dist/openai-compatible-gateway-provider.mjs";
import { ProviderManager } from "../test-dist/provider-manager.mjs";

const gatewaySpecs = [
  {
    id: "freellmapi",
    displayName: "FreeLLMAPI",
    baseUrl: "https://freellmapi.test",
    modelPath: "FREELLMAPI_BASE_URL",
    keyPath: "FREELLMAPI_API_KEY",
    idsPath: "FREELLMAPI_MODEL_IDS",
    secret: "free-test-secret",
    authModePath: undefined,
    create: (env, fetcher, extra = {}) => new FreeLLMAPIProvider({ env, fetcher, ...extra }),
    headers: (secret) => ({ Authorization: `Bearer ${secret}` }),
  },
  {
    id: "omniroute",
    displayName: "OmniRoute",
    baseUrl: "https://omniroute.test",
    modelPath: "OMNIROUTE_BASE_URL",
    keyPath: "OMNIROUTE_API_KEY",
    idsPath: "OMNIROUTE_MODEL_IDS",
    secret: "omni-test-secret",
    authModePath: "OMNIROUTE_AUTH_MODE",
    create: (env, fetcher, extra = {}) => new OmniRouteProvider({ env, fetcher, ...extra }),
    headers: (secret, mode = "bearer") => mode === "x-api-key"
      ? { "X-API-Key": secret }
      : mode === "none"
        ? {}
        : { Authorization: `Bearer ${secret}` },
  },
];

function configuredEnv(spec, extra = {}) {
  return {
    [spec.modelPath]: spec.baseUrl,
    [spec.keyPath]: spec.secret,
    ...(spec.authModePath ? { [spec.authModePath]: "bearer" } : {}),
    ...extra,
  };
}

function jsonResponse(body, status = 200) {
  return Response.json(body, { status });
}

function completionResponse(body, status = 200) {
  return jsonResponse(body, status);
}

function modelList(models = [{ id: "vendor/chat-model", name: "Chat Model", context_length: 64000 }]) {
  return { object: "list", data: models };
}

function toolRequest(model) {
  return {
    model,
    messages: [
      {
        role: "assistant",
        content: "",
        toolCalls: [{
          id: "prior-call",
          type: "function",
          function: { name: "lookup", arguments: "{\"key\":\"value\"}" },
        }],
      },
      { role: "tool", toolCallId: "prior-call", name: "lookup", content: "found" },
      { role: "user", content: "Continue." },
    ],
    tools: [{
      type: "function",
      function: {
        name: "lookup",
        description: "Look up a record.",
        parameters: { type: "object", properties: { key: { type: "string" } } },
      },
    }],
    toolChoice: { type: "function", function: { name: "lookup" } },
  };
}

function containsSecret(value, secret) {
  return JSON.stringify(value).includes(secret);
}

async function withProcessEnvironment(values, run) {
  const names = [
    "FREELLMAPI_BASE_URL",
    "FREELLMAPI_API_KEY",
    "FREELLMAPI_MODEL_IDS",
    "OMNIROUTE_BASE_URL",
    "OMNIROUTE_API_KEY",
    "OMNIROUTE_MODEL_IDS",
    "OMNIROUTE_AUTH_MODE",
  ];
  const previous = new Map(names.map((name) => [name, process.env[name]]));
  for (const name of names) {
    if (Object.hasOwn(values, name) && values[name] !== undefined) process.env[name] = values[name];
    else delete process.env[name];
  }
  const previousFetch = globalThis.fetch;
  try {
    globalThis.fetch = values.fetcher ?? previousFetch;
    return await run();
  } finally {
    globalThis.fetch = previousFetch;
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

for (const spec of gatewaySpecs) {
  describe(`${spec.displayName} gateway`, () => {
    it("validates server-side configuration without exposing credentials", async () => {
      const absent = spec.create({}, async () => { throw new Error("must not fetch"); });
      assert.equal(absent.healthCheck().configured, false);
      assert.match(absent.healthCheck().message, new RegExp(spec.modelPath));
      assert.equal(containsSecret(absent.healthCheck(), spec.secret), false);

      const invalid = spec.create(configuredEnv(spec, { [spec.modelPath]: "file:///unsafe" }), async () => {
        throw new Error("must not fetch");
      });
      assert.equal(invalid.healthCheck().configured, false);
      assert.match(invalid.healthCheck().message, /HTTP\(S\) URL/);
      await assert.rejects(
        invalid.chat({ model: `${spec.id}::auto`, messages: [{ role: "user", content: "test" }] }),
        (error) => error?.code === "not_configured" && !error.message.includes(spec.secret),
      );
    });

    it("discovers and normalizes current model IDs, including auto when exposed, with a bounded cache", async () => {
      let requests = 0;
      let now = 10_000;
      const provider = spec.create(configuredEnv(spec), async (url, init) => {
        requests += 1;
        assert.equal(String(url), `${spec.baseUrl}/v1/models`);
        assert.equal(init.method, "GET");
        assert.equal(init.redirect, "error");
        assert.deepEqual(
          Object.fromEntries(Object.entries(spec.headers(spec.secret))),
          Object.fromEntries(Object.entries(init.headers).filter(([key]) => key !== "Accept")),
        );
        return jsonResponse(modelList([
          { id: "vendor/chat-model", name: "Chat Model", context_length: 64000 },
          { id: "auto" },
          { id: spec.secret, name: "must not be returned" },
          { id: "vendor/echoed-secret", name: spec.secret },
          { id: `${spec.baseUrl}/v1/models`, name: "URL-shaped ID" },
        ]));
      }, { now: () => now, catalogTtlMs: 1000 });

      await provider.refreshModels();
      assert.equal(requests, 1);
      const catalog = provider.getModels();
      assert.deepEqual(catalog.map((model) => model.id), [
        `${spec.id}::vendor/chat-model`,
        `${spec.id}::auto`,
        `${spec.id}::vendor/echoed-secret`,
      ]);
      assert.equal(catalog[0].displayName, "Chat Model");
      assert.equal(catalog[0].contextWindow, 64000);
      assert.equal(catalog[2].displayName, "vendor/echoed-secret");
      assert.equal(catalog[0].provider, spec.id);
      assert.equal(gatewayProviderIdForModel(catalog[0].id), spec.id);
      assert.equal(containsSecret(catalog, spec.secret), false);
      assert.equal(JSON.stringify(catalog).includes(spec.baseUrl), false);
      assert.equal(provider.getGatewayStatus().available, true);

      await provider.refreshModels();
      assert.equal(requests, 1);
      now += 1001;
      await provider.refreshModels();
      assert.equal(requests, 2);
      await provider.refreshModels(true);
      assert.equal(requests, 3);
    });

    it("sends non-streaming completions to its own endpoint and returns safe provider metadata", async () => {
      let requestInit;
      const provider = spec.create(configuredEnv(spec), async (url, init) => {
        assert.equal(String(url), `${spec.baseUrl}/v1/chat/completions`);
        assert.equal(init.redirect, "error");
        requestInit = init;
        return completionResponse({
          id: "chatcmpl-test",
          model: "vendor/actual-model",
          choices: [{ message: { content: "Gateway answer." } }],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
        });
      });
      const response = await provider.chat({
        model: `${spec.id}::vendor/requested-model`,
        messages: [{ role: "user", content: "hello" }],
        maxOutputTokens: 256,
      });
      const body = JSON.parse(requestInit.body);
      assert.equal(body.model, "vendor/requested-model");
      assert.equal(body.max_tokens, 256);
      assert.deepEqual(
        Object.fromEntries(Object.entries(spec.headers(spec.secret))),
        Object.fromEntries(Object.entries(requestInit.headers).filter(([key]) => key !== "Accept" && key !== "Content-Type")),
      );
      assert.equal(response.provider, spec.id);
      assert.equal(response.model, "vendor/actual-model");
      assert.equal(response.content, "Gateway answer.");
      assert.deepEqual(response.usage, { inputTokens: 3, outputTokens: 2, totalTokens: 5, exact: true });
      assert.equal(containsSecret(response, spec.secret), false);
    });

    it("does not return credential- or URL-shaped model metadata from the gateway response", async () => {
      const provider = spec.create(configuredEnv(spec), async () => completionResponse({
        id: spec.secret,
        model: spec.baseUrl,
        choices: [{ message: { content: "Safe answer." } }],
      }));
      const response = await provider.chat({
        model: `${spec.id}::vendor/requested-model`,
        messages: [{ role: "user", content: "hello" }],
      });
      assert.equal(response.id.startsWith(`${spec.id}-`), true);
      assert.equal(response.model, "vendor/requested-model");
      assert.equal(containsSecret(response, spec.secret), false);
      assert.equal(JSON.stringify(response).includes(spec.baseUrl), false);
    });

    it("redacts echoed credentials and gateway URLs from response text and tool-call data", async () => {
      const echoedUrl = spec.baseUrl.toUpperCase();
      const provider = spec.create(configuredEnv(spec), async () => completionResponse({
        choices: [{
          message: {
            content: `Credential ${spec.secret}; gateway ${echoedUrl}`,
            tool_calls: [{
              id: `call-${spec.secret}`,
              type: "function",
              function: {
                name: `lookup-${spec.secret}`,
                arguments: JSON.stringify({ credential: spec.secret, gateway: echoedUrl }),
              },
            }],
          },
        }],
      }));
      const response = await provider.chat({
        model: `${spec.id}::vendor/requested-model`,
        messages: [{ role: "user", content: "hello" }],
      });

      assert.equal(containsSecret(response, spec.secret), false);
      assert.equal(JSON.stringify(response).toLowerCase().includes(spec.baseUrl.toLowerCase()), false);
      assert.equal(response.content.includes("*".repeat(spec.secret.length)), true);
      assert.equal(response.toolCalls[0].function.arguments.includes("*".repeat(spec.secret.length)), true);
    });

    it("preserves streamed content, function-call arguments, and tool messages", async () => {
      let requestBody;
      const frames = [
        { id: "stream-1", model: "vendor/stream-model", choices: [{ delta: { content: "streamed " } }] },
        { id: "stream-1", choices: [{ delta: { content: "answer" } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, id: "call-1", type: "function", function: { name: "lookup", arguments: "{\"key\"" } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: ":\"value\"}" } }] } }] },
        { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
      ];
      const sse = `${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("")}data: [DONE]\n\n`;
      const provider = spec.create(configuredEnv(spec), async (_url, init) => {
        requestBody = JSON.parse(init.body);
        return new Response(sse, { headers: { "Content-Type": "text/event-stream" } });
      });
      const tokens = [];
      const response = await provider.stream(toolRequest(`${spec.id}::vendor/stream-model`), (token) => tokens.push(token));

      assert.equal(tokens.join(""), "streamed answer");
      assert.equal(response.content, "streamed answer");
      assert.deepEqual(response.toolCalls, [{
        id: "call-1",
        type: "function",
        function: { name: "lookup", arguments: "{\"key\":\"value\"}" },
      }]);
      assert.equal(requestBody.model, "vendor/stream-model");
      assert.equal(requestBody.tool_choice.function.name, "lookup");
      assert.equal(requestBody.tools[0].function.name, "lookup");
      assert.equal(requestBody.messages[0].tool_calls[0].id, "prior-call");
      assert.equal(requestBody.messages[1].tool_call_id, "prior-call");
      assert.equal(response.provider, spec.id);
    });

    it("redacts credentials and gateway URLs split across streamed content chunks", async () => {
      const echoedUrl = spec.baseUrl.toUpperCase();
      const parts = [
        `Credential ${spec.secret.slice(0, 5)}`,
        `${spec.secret.slice(5)}; gateway ${echoedUrl.slice(0, 11)}`,
        `${echoedUrl.slice(11)}.`,
      ];
      const sse = `${parts.map((content) => `data: ${JSON.stringify({
        choices: [{ delta: { content } }],
      })}\n\n`).join("")}data: [DONE]\n\n`;
      const provider = spec.create(configuredEnv(spec), async () => new Response(sse, {
        headers: { "Content-Type": "text/event-stream" },
      }));
      const tokens = [];
      const response = await provider.stream({
        model: `${spec.id}::vendor/stream-model`,
        messages: [{ role: "user", content: "hello" }],
      }, (token) => tokens.push(token));

      const streamedText = tokens.join("");
      assert.equal(streamedText, response.content);
      assert.equal(streamedText.includes(spec.secret), false);
      assert.equal(streamedText.toLowerCase().includes(spec.baseUrl.toLowerCase()), false);
      assert.equal(streamedText.includes("*".repeat(spec.secret.length)), true);
      assert.equal(streamedText.includes("*".repeat(spec.baseUrl.length)), true);
    });

    it("reports authentication errors without echoing credentials or gateway response details", async () => {
      const provider = spec.create(configuredEnv(spec), async () => jsonResponse({
        error: { message: `credential leaked: ${spec.secret}` },
      }, 401));
      await assert.rejects(
        provider.chat({ model: `${spec.id}::model`, messages: [{ role: "user", content: "test" }] }),
        (error) => error?.code === "invalid_configuration"
          && !error.message.includes(spec.secret)
          && !error.message.includes("credential leaked"),
      );
    });

    it("handles unavailable gateways, malformed responses, and empty model catalogs without invented models", async () => {
      const unavailable = spec.create(configuredEnv(spec), async () => { throw new Error(spec.secret); });
      await unavailable.refreshModels(true);
      assert.equal(unavailable.getModels().length, 0);
      assert.equal(unavailable.getGatewayStatus().available, false);
      assert.equal(containsSecret(unavailable.getGatewayStatus(), spec.secret), false);

      const malformed = spec.create(configuredEnv(spec), async () => new Response("not-json"));
      await malformed.refreshModels(true);
      assert.deepEqual(malformed.getModels(), []);
      assert.equal(malformed.getGatewayStatus().available, false);

      const empty = spec.create(configuredEnv(spec), async () => jsonResponse(modelList([])));
      await empty.refreshModels(true);
      assert.deepEqual(empty.getModels(), []);
      assert.equal(empty.getGatewayStatus().available, false);
      assert.match(empty.getGatewayStatus().message, /empty model catalog/);
    });

    it("uses only explicitly configured manual IDs when discovery is unavailable", async () => {
      const provider = spec.create(configuredEnv(spec, {
        [spec.idsPath]: "auto, vendor/explicit-model",
      }), async () => { throw new Error("discovery unavailable"); });
      await provider.refreshModels(true);
      assert.deepEqual(provider.getModels().map((model) => model.id), [
        `${spec.id}::auto`,
        `${spec.id}::vendor/explicit-model`,
      ]);
      assert.equal(provider.getGatewayStatus().available, true);
      assert.match(provider.getGatewayStatus().message, /manual model IDs/);
    });

    it("preserves caller cancellation and applies a bounded request timeout", async () => {
      let called = false;
      const provider = spec.create(configuredEnv(spec), async (_url, init) => new Promise((_resolve, reject) => {
        called = true;
        init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      }), { requestTimeoutMs: 10 });
      await assert.rejects(
        provider.chat({ model: `${spec.id}::model`, messages: [{ role: "user", content: "test" }] }),
        (error) => error?.code === "timeout",
      );
      assert.equal(called, true);

      const controller = new AbortController();
      controller.abort();
      const cancelled = spec.create(configuredEnv(spec), async () => { throw new Error("must not fetch"); });
      await assert.rejects(
        cancelled.stream({ model: `${spec.id}::model`, messages: [{ role: "user", content: "test" }], signal: controller.signal }, () => {}),
        (error) => error instanceof DOMException && error.name === "AbortError",
      );
    });
  });
}

describe("gateway provider registration and routing", () => {
  it("registers exactly FreeLLMAPI and OmniRoute as separate providers", async () => {
    const manager = new ProviderManager();
    assert.equal(manager.getProvider("freellmapi").id, "freellmapi");
    assert.equal(manager.getProvider("omniroute").id, "omniroute");
    assert.deepEqual(manager.getGatewayStatuses().map((item) => item.provider), ["freellmapi", "omniroute"]);
    assert.throws(() => manager.getProvider("not-a-provider"), (error) => error?.code === "provider_error");
  });

  it("routes each selected model only to its own gateway and never forwards the other credential", async () => {
    const configured = {
      FREELLMAPI_BASE_URL: "https://free-route.test",
      FREELLMAPI_API_KEY: "free-route-secret",
      OMNIROUTE_BASE_URL: "https://omni-route.test",
      OMNIROUTE_API_KEY: "omni-route-secret",
      OMNIROUTE_AUTH_MODE: "x-api-key",
    };
    const calls = [];
    await withProcessEnvironment({
      ...configured,
      fetcher: async (url, init) => {
        const address = String(url);
        calls.push({ address, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined });
        if (address.endsWith("/models")) {
          const id = address.includes("free-route") ? "free-model" : "vendor/omni-model";
          return jsonResponse(modelList([{ id }]));
        }
        const model = JSON.parse(init.body).model;
        return completionResponse({
          id: `response-${model}`,
          model,
          choices: [{ message: { content: `served by ${model}` } }],
        });
      },
    }, async () => {
      const manager = new ProviderManager();
      await manager.refreshGatewayModels(true);
      const freeModel = manager.getModels().find((model) => model.id === "freellmapi::free-model");
      const omniModel = manager.getModels().find((model) => model.id === "omniroute::vendor/omni-model");
      assert.ok(freeModel);
      assert.ok(omniModel);

      const freeProvider = manager.getProviderForModel(freeModel.id);
      const omniProvider = manager.getProviderForModel(omniModel.id);
      assert.equal(freeProvider.id, "freellmapi");
      assert.equal(omniProvider.id, "omniroute");
      await freeProvider.chat({ model: freeModel.id, messages: [{ role: "user", content: "free" }] });
      await omniProvider.chat({ model: omniModel.id, messages: [{ role: "user", content: "omni" }] });

      const freeCall = calls.find((call) => call.address === "https://free-route.test/v1/chat/completions");
      const omniCall = calls.find((call) => call.address === "https://omni-route.test/v1/chat/completions");
      assert.equal(freeCall.headers.Authorization, "Bearer free-route-secret");
      assert.equal(freeCall.headers["X-API-Key"], undefined);
      assert.equal(omniCall.headers["X-API-Key"], "omni-route-secret");
      assert.equal(omniCall.headers.Authorization, undefined);
      assert.equal(calls.filter((call) => call.address.endsWith("/chat/completions")).length, 2);
      assert.equal(containsSecret(manager.getModels(), configured.FREELLMAPI_API_KEY), false);
      assert.equal(containsSecret(manager.getModels(), configured.OMNIROUTE_API_KEY), false);
    });
  });
});