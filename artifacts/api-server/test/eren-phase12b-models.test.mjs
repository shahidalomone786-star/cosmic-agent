import assert from "node:assert/strict";
import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import app from "../test-dist/app.mjs";
import { db, usersTable } from "../test-dist/db.mjs";
import { createSession, destroySession } from "../test-dist/auth-lib.mjs";
import {
  ALL_MODELS,
  ANTHROPIC_MODELS,
  CANDIDATE_MODEL_AUDIT,
  describeModelForDiscovery,
  GEMINI_MODELS,
  getApprovedModel,
  getCandidateModelAudit,
  getModelCatalogStats,
  GROQ_MODELS,
  listEnabledModels,
  NVIDIA_MODELS,
  OPENAI_MODELS,
} from "../test-dist/model-registry.mjs";
import {
  assertVisionCapabilityForMessages,
  normalizeToolCallsForTurn,
  parseAndRecoverToolArguments,
  StreamingToolCallAssembler,
  validateToolCallExecutionArgs,
} from "../test-dist/tool-calling-compatibility.mjs";
import { probeModelAvailability } from "../test-dist/model-health-service.mjs";
import {
  canAttemptModel,
  getModelHealthSnapshot,
  resetProviderResilienceForTests,
} from "../test-dist/provider-resilience.mjs";
import { NvidiaProvider } from "../test-dist/nvidia-provider.mjs";
import { OpenAIProvider } from "../test-dist/openai-provider.mjs";
import { AnthropicProvider } from "../test-dist/anthropic-provider.mjs";
import { GroqProvider } from "../test-dist/groq-provider.mjs";
import { GeminiProvider } from "../test-dist/gemini-provider.mjs";
import {
  ErenUniversalClient,
  ModelCapabilityError,
  buildDeepWorkModelSnapshot,
  createInitialErenSessionState,
  delegateBackgroundTask,
  resolveTitanResourceAllocation,
  runErenLoop,
  runGeminiVisionInference,
  selectCapableModelForWorkload,
  selectDeepWorkModelSnapshot,
} from "../test-dist/eren.mjs";
import {
  addOwnerKeysBulk,
  deleteAllOwnerKeys,
  resetUserKeyPoolCoordinatorsForTest,
} from "../test-dist/key-vault.mjs";
import { ensureWorkspace } from "../test-dist/local-workspace.mjs";

const TEST_MASTER_KEY = crypto.randomBytes(32).toString("base64");

function makeKeyManager(provider, secret) {
  return {
    isUserKeyPool: false,
    getStatus() {
      return {
        configured: 1,
        available: 1,
        configuredKeyCount: 1,
        loadedKeyCount: 1,
        usableKeyCount: 1,
        cooldownKeys: 0,
        invalidKeys: 0,
        exhaustedKeys: 0,
        nextCooldownResetAt: null,
        keys: [
          {
            id: `${provider}-key-1`,
            label: `${provider}-key-1`,
            source: "user",
            status: "available",
            cooldownUntil: undefined,
            rateLimitCount: 0,
          },
        ],
      };
    },
    acquire() {
      return {
        id: `${provider}-key-1`,
        secret,
        label: `${provider}-key-1`,
        source: "user",
      };
    },
    markSuccess() {},
    markRateLimited() {},
    markFailure() {},
  };
}

async function createAuthedTestUser(label) {
  const userId = `u-${label}-${crypto.randomUUID().slice(0, 8)}`;
  const email = `${userId}@example.test`;
  await db.insert(usersTable).values({
    id: userId,
    email,
    passwordHash: "scrypt:test:hash",
  });
  const session = await createSession({ id: userId, email });
  return { userId, email, token: session.token };
}

async function withServer(handler) {
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    return await handler(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("Phase 12B catalog: 40+ verified models, 18 audited candidates, zero name-based inference", () => {
  const selectable = listEnabledModels().filter((m) => m.provider !== "antigravity");
  assert.ok(selectable.length >= 40, `Expected >=40 verified models, got ${selectable.length}`);

  const stats = getModelCatalogStats();
  assert.ok(stats.totalSelectableModels >= 40);
  assert.ok(stats.byProvider.nvidia >= 15);
  assert.ok(stats.byProvider.gemini >= 10);
  assert.ok(stats.byProvider.openai >= 8);
  assert.ok(stats.byProvider.anthropic >= 6);
  assert.ok(stats.byProvider.groq >= 4);

  const audit = getCandidateModelAudit();
  assert.equal(audit.length, 18);
  assert.equal(CANDIDATE_MODEL_AUDIT.length, 18);
  assert.equal(audit.find((a) => a.requestedId === "z-ai/glm-5-3")?.status, "deprecated");
  assert.equal(getApprovedModel("z-ai/glm-5-3"), undefined);

  // Prefix disambiguation for openai/gpt-oss-20b across Groq and NVIDIA NIM
  assert.equal(getApprovedModel("openai/gpt-oss-20b")?.provider, "groq");
  assert.equal(getApprovedModel("nvidia::openai/gpt-oss-20b")?.provider, "nvidia");
  assert.equal(getApprovedModel("nvidia::openai/gpt-oss-20b")?.apiModelId, "openai/gpt-oss-20b");

  // Unknown model name with "vision" / "pro" / "vl" must NOT infer vision/tools
  const unknown = describeModelForDiscovery("nvidia", "vendor/custom-vision-vl-pro-99b");
  assert.equal(unknown.supportsVision, false);
  assert.equal(unknown.supportsTools, false);
  assert.equal(unknown.supportsStructuredOutput, false);
  assert.equal(unknown.capabilitiesVerified, false);

  // Verified metadata required on every selectable production model
  for (const m of ALL_MODELS.filter((x) => x.enabled && x.provider !== "antigravity")) {
    assert.equal(m.capabilitiesVerified, true, `${m.id} must have capabilitiesVerified=true`);
    assert.ok(m.endpoint, `${m.id} must declare verified endpoint`);
    assert.ok(m.verifiedAt, `${m.id} must record verifiedAt timestamp`);
  }
});

test("Tool calling compatibility layer: recovery, validation, ID preservation, streaming assembly & refusal", () => {
  const gemmaRecovered = parseAndRecoverToolArguments(
    '<|"|>path<|"|>: <|"|>src/app.ts<|"|>, <|"|>line<|"|>: 12,',
    "read_file",
  );
  // Missing outer braces is unrecoverable unless braced, test braced recovery:
  assert.equal(gemmaRecovered.ok, false);

  const fencedRecovered = parseAndRecoverToolArguments(
    '```json\n{<|"|>path<|"|>: <|"|>src/app.ts<|"|>, <|"|>startLine<|"|>: 5,}\n```',
    "read_file",
  );
  assert.equal(fencedRecovered.ok, true);
  assert.equal(fencedRecovered.recovered, true);
  assert.deepEqual(fencedRecovered.args, { path: "src/app.ts", startLine: 5 });

  const unclosedRecovered = parseAndRecoverToolArguments('{"query": "eren tools"', "search_files");
  assert.equal(unclosedRecovered.ok, true);
  assert.equal(unclosedRecovered.recovered, true);
  assert.deepEqual(unclosedRecovered.args, { query: "eren tools" });

  const unrecoverable = parseAndRecoverToolArguments("not-json-at-all", "write_file");
  assert.equal(unrecoverable.ok, false);
  const validation = validateToolCallExecutionArgs("write_file", unrecoverable.args, {
    required: ["path", "content"],
  });
  assert.equal(validation.valid, false);
  assert.equal(validation.code, "INVALID_TOOL_ARGUMENTS");

  const missingReq = validateToolCallExecutionArgs("write_file", { path: "a.txt" }, {
    required: ["path", "content"],
  });
  assert.equal(missingReq.valid, false);
  assert.equal(missingReq.code, "MISSING_REQUIRED_ARGUMENT");

  const batch = normalizeToolCallsForTurn(
    [
      { id: "tc-1", name: "read_file", arguments: '{"path":"a.ts"}' },
      { id: "tc-2", name: "read_file", arguments: '{"path":"a.ts"}' },
      { id: "tc-3", name: "read_file", arguments: '{"path":"b.ts"}' },
    ],
    { supportsTools: true, supportsParallelTools: false, modelId: "test-seq" },
  );
  assert.equal(batch.calls.length, 2);
  assert.equal(batch.dedupedCount, 1);
  assert.equal(batch.parallelSerialized, true);
  assert.equal(batch.calls[0].id, "tc-1");
  assert.equal(batch.calls[1].id, "tc-3");

  assert.throws(
    () =>
      normalizeToolCallsForTurn([{ id: "tc-x", name: "read_file", arguments: "{}" }], {
        supportsTools: false,
        modelId: "nvidia/cosmos-reason2-8b",
      }),
    /does not support native tool\/function calling/,
  );

  const assembler = new StreamingToolCallAssembler();
  assembler.pushDelta({ index: 0, id: "call_stream_1", nameChunk: "read_", argumentsChunk: '{"path":' });
  assembler.pushDelta({ index: 0, nameChunk: "file", argumentsChunk: '"README.md",}' });
  const finalized = assembler.finalize({ supportsTools: true, modelId: "gpt-4.1" });
  assert.equal(finalized.length, 1);
  assert.equal(finalized[0].id, "call_stream_1");
  assert.equal(finalized[0].function.name, "read_file");
  assert.equal(finalized[0].function.arguments, '{"path":"README.md"}');

  assert.throws(
    () =>
      assertVisionCapabilityForMessages({
        modelId: "deepseek-ai/deepseek-v3.2",
        providerLabel: "NVIDIA NIM",
        supportsVision: false,
        messages: [
          {
            role: "user",
            content: "inspect screenshot",
            parts: [{ type: "image_base64", mimeType: "image/png", data: "AAAA" }],
          },
        ],
      }),
    /not verified for vision\/image inputs/,
  );
});

test("Multi-provider adapters execute across NIM, OpenAI reasoning/GPT-5, Anthropic, Groq, Gemini + streaming/cancel", async () => {
  resetProviderResilienceForTests();

  const seenBodies = [];
  const makeOpenAiLikeFetch = (content) => async (_url, init) => {
    seenBodies.push(JSON.parse(String(init.body)));
    return new Response(
      JSON.stringify({
        id: "resp-1",
        model: seenBodies[seenBodies.length - 1].model,
        choices: [
          {
            message: {
              role: "assistant",
              content,
              tool_calls: [
                {
                  id: "call_abc",
                  type: "function",
                  function: { name: "read_file", arguments: '{"path":"package.json"}' },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  // 1. NVIDIA NIM
  const nvidia = new NvidiaProvider(
    [...NVIDIA_MODELS],
    makeKeyManager("nvidia", "nvapi-test-1"),
    { fetcher: makeOpenAiLikeFetch("nim ok") },
  );
  const nimResp = await nvidia.chat({
    model: "nvidia::openai/gpt-oss-20b",
    messages: [{ role: "user", content: "read package.json" }],
    tools: [{ type: "function", function: { name: "read_file", parameters: { type: "object" } } }],
    ownerId: "u-exec",
  });
  assert.equal(nimResp.provider, "nvidia");
  assert.equal(seenBodies[0].model, "openai/gpt-oss-20b");
  assert.equal(nimResp.toolCalls?.[0]?.id, "call_abc");
  assert.equal(getModelHealthSnapshot("u-exec", "nvidia", "openai/gpt-oss-20b")?.status, "available");

  // 2. OpenAI GPT-5 reasoning series (max_completion_tokens & no temperature)
  const openai = new OpenAIProvider(
    [...OPENAI_MODELS],
    makeKeyManager("openai", "sk-test-1"),
    { fetcher: makeOpenAiLikeFetch("gpt5 ok") },
  );
  await openai.chat({
    model: "gpt-5.4",
    temperature: 0.7,
    messages: [{ role: "user", content: "plan" }],
    tools: [{ type: "function", function: { name: "read_file", parameters: { type: "object" } } }],
    ownerId: "u-exec",
  });
  assert.equal(seenBodies[1].temperature, undefined);
  assert.ok(seenBodies[1].max_completion_tokens > 0);

  // 3. Groq
  const groq = new GroqProvider(
    [...GROQ_MODELS],
    makeKeyManager("groq", "gsk-test-1"),
    { fetcher: makeOpenAiLikeFetch("groq ok") },
  );
  const groqResp = await groq.chat({
    model: "openai/gpt-oss-20b",
    messages: [{ role: "user", content: "hi" }],
    ownerId: "u-exec",
  });
  assert.equal(groqResp.provider, "groq");

  // 4. Anthropic Claude 5.5
  const anthropic = new AnthropicProvider(
    [...ANTHROPIC_MODELS],
    makeKeyManager("anthropic", "sk-ant-test-1"),
    {
      fetcher: async (_url, init) => {
        const body = JSON.parse(String(init.body));
        assert.equal(body.model, "claude-sonnet-5-5");
        return new Response(
          JSON.stringify({
            id: "msg_1",
            model: "claude-sonnet-5-5",
            content: [
              { type: "text", text: "Checking file" },
              { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "README.md" } },
            ],
            usage: { input_tokens: 10, output_tokens: 5 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    },
  );
  const antResp = await anthropic.chat({
    model: "claude-sonnet-5-5",
    messages: [{ role: "user", content: "inspect README" }],
    tools: [{ type: "function", function: { name: "read_file", parameters: { type: "object" } } }],
    ownerId: "u-exec",
  });
  assert.equal(antResp.provider, "anthropic");
  assert.equal(antResp.toolCalls?.[0]?.id, "toolu_1");

  // 5. Gemini multi-turn tool call + image translation
  let capturedGeminiBody;
  const gemini = new GeminiProvider(
    [...GEMINI_MODELS],
    makeKeyManager("gemini", "AIza-test-1"),
    {
      fetcher: async (_url, init) => {
        capturedGeminiBody = JSON.parse(String(init.body));
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [{ text: "Verified image and tool output." }],
                },
              },
            ],
            usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 6, totalTokenCount: 26 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    },
  );
  const gemResp = await gemini.chat({
    model: "gemini-3-flash",
    messages: [
      {
        role: "user",
        content: "see screenshot",
        parts: [
          { type: "text", text: "see screenshot" },
          { type: "image_base64", mimeType: "image/png", data: "iVBORw0KGgo=" },
        ],
      },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "g-1", type: "function", function: { name: "read_file", arguments: '{"path":"a.txt"}' } }],
      },
      {
        role: "tool",
        toolCallId: "g-1",
        name: "read_file",
        content: '{"ok":true}',
      },
    ],
    ownerId: "u-exec",
  });
  assert.equal(gemResp.content, "Verified image and tool output.");
  assert.ok(capturedGeminiBody.contents[0].parts.some((p) => Boolean(p.inlineData)));
  assert.equal(capturedGeminiBody.contents[1].parts[0].functionCall.name, "read_file");
  assert.equal(capturedGeminiBody.contents[2].parts[0].functionResponse.name, "read_file");

  // 6. Streaming + Abort cancellation
  const abortController = new AbortController();
  abortController.abort(new DOMException("Cancelled by test", "AbortError"));
  const abortOpenai = new OpenAIProvider(
    [...OPENAI_MODELS],
    makeKeyManager("openai", "sk-test-abort"),
    {
      fetcher: async (_url, init) => {
        if (init.signal?.aborted) throw new DOMException("Aborted", "AbortError");
        return new Response("data: [DONE]\n\n", { status: 200 });
      },
    },
  );
  await assert.rejects(
    () =>
      abortOpenai.stream(
        {
          model: "gpt-4.1",
          messages: [{ role: "user", content: "stream" }],
          signal: abortController.signal,
        },
        () => {},
      ),
    (err) => err?.name === "AbortError" || /Aborted/i.test(String(err?.message)),
  );
});

test("HTTP routes: /ai/models, /ai/models/health, /ai/models/probe & per-user model preferences", async () => {
  const prevMasterKey = process.env.KEY_VAULT_MASTER_KEY;
  process.env.KEY_VAULT_MASTER_KEY = TEST_MASTER_KEY;
  resetProviderResilienceForTests();
  resetUserKeyPoolCoordinatorsForTest();

  const userA = await createAuthedTestUser("pref-a");
  const userB = await createAuthedTestUser("pref-b");

  await addOwnerKeysBulk(userA.userId, {
    provider: "openai",
    lines: ["sk-proj-test-user-a-00000001"],
    label: "UserA OpenAI",
    fetchImpl: async () =>
      new Response(JSON.stringify({ data: [{ id: "gpt-4.1" }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  });

  try {
    await withServer(async (baseUrl) => {
      // 1. /api/ai/models returns 40+ verified models with availability & metadata
      const modelsRes = await fetch(`${baseUrl}/api/ai/models`, {
        headers: { Authorization: `Bearer ${userA.token}` },
      });
      assert.equal(modelsRes.status, 200);
      const modelsList = await modelsRes.json();
      assert.ok(Array.isArray(modelsList));
      const prodModels = modelsList.filter((m) => m.enabled && m.provider !== "antigravity");
      assert.ok(prodModels.length >= 40, `Expected >=40 models from HTTP endpoint, got ${prodModels.length}`);
      const gpt41 = modelsList.find((m) => m.id === "gpt-4.1");
      assert.equal(gpt41?.availability, "configured");
      const claude = modelsList.find((m) => m.id === "claude-sonnet-4-20250514");
      assert.equal(claude?.availability, "requires_key");

      // 2. /api/ai/models/health returns catalog stats + candidate audit + provider status
      const healthRes = await fetch(`${baseUrl}/api/ai/models/health`, {
        headers: { Authorization: `Bearer ${userA.token}` },
      });
      assert.equal(healthRes.status, 200);
      const health = await healthRes.json();
      assert.ok(health.catalogStats.totalSelectableModels >= 40);
      assert.equal(health.candidateAudit.length, 18);
      assert.equal(health.providers.find((p) => p.provider === "openai")?.status, "ready");
      assert.equal(health.providers.find((p) => p.provider === "anthropic")?.status, "requires_key");

      // 3. Unauthenticated probe is rejected; authenticated live probe with mocked fetch updates model health
      const unauthProbe = await fetch(`${baseUrl}/api/ai/models/probe`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ modelId: "gpt-4.1" }),
      });
      assert.equal(unauthProbe.status, 401);

      const probed = await probeModelAvailability({
        ownerId: userA.userId,
        modelId: "gpt-4.1",
        livePing: true,
        fetchImpl: async () =>
          new Response(JSON.stringify({ id: "probe-ok", choices: [{ message: { content: "ok" } }] }), {
            status: 200,
          }),
      });
      assert.equal(probed.ok, true);
      assert.equal(probed.verificationStatus, "REAL");
      assert.equal(probed.availability, "verified_available");

      const modelsAfterProbeRes = await fetch(`${baseUrl}/api/ai/models`, {
        headers: { Authorization: `Bearer ${userA.token}` },
      });
      const modelsAfterProbe = await modelsAfterProbeRes.json();
      assert.equal(modelsAfterProbe.find((m) => m.id === "gpt-4.1")?.availability, "verified_available");

      // 4. Per-user model preference persistence & user isolation + unverified rejection
      const putBadRes = await fetch(`${baseUrl}/api/settings/model-preference`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${userA.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ selectedModelId: "poolside/laguna-xs-2.1" }),
      });
      assert.equal(putBadRes.status, 400);
      const badJson = await putBadRes.json();
      assert.equal(badJson.code, "unverified_model");

      const putARes = await fetch(`${baseUrl}/api/settings/model-preference`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${userA.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          selectedModelId: "nvidia::openai/gpt-oss-20b",
          allowModelFallback: false,
          preferredProviderFilter: "nvidia",
          preferredCapabilities: ["coding", "reasoning"],
        }),
      });
      assert.equal(putARes.status, 200);

      const getARes = await fetch(`${baseUrl}/api/settings/model-preference`, {
        headers: { Authorization: `Bearer ${userA.token}` },
      });
      const prefA = await getARes.json();
      assert.equal(prefA.selectedModelId, "nvidia::openai/gpt-oss-20b");
      assert.equal(prefA.allowModelFallback, false);
      assert.equal(prefA.preferredProviderFilter, "nvidia");
      assert.deepEqual(prefA.preferredCapabilities, ["coding", "reasoning"]);

      // User B remains completely isolated with default preference
      const getBRes = await fetch(`${baseUrl}/api/settings/model-preference`, {
        headers: { Authorization: `Bearer ${userB.token}` },
      });
      const prefB = await getBRes.json();
      assert.notEqual(prefB.selectedModelId, "nvidia::openai/gpt-oss-20b");
      assert.equal(prefB.allowModelFallback, true);
    });
  } finally {
    await deleteAllOwnerKeys(userA.userId);
    await destroySession(userA.token).catch(() => {});
    await destroySession(userB.token).catch(() => {});
    if (prevMasterKey === undefined) {
      delete process.env.KEY_VAULT_MASTER_KEY;
    } else {
      process.env.KEY_VAULT_MASTER_KEY = prevMasterKey;
    }
  }
});

test("Eren loop, Titans, Visual Grounding & DeepWork enforce strict fallback policy, capabilities & tool compatibility", async () => {
  const workspaceRoot = await fs.mkdtemp(path.join(tmpdir(), "eren-12b-"));
  process.env.COSMIC_WORKSPACE_ROOT = workspaceRoot;
  const ownerId = `u-12b-${crypto.randomUUID().slice(0, 8)}`;
  const projectId = `p-12b-${crypto.randomUUID().slice(0, 8)}`;
  await ensureWorkspace(ownerId, projectId);

  try {
    // 1. Strict allowModelFallback: false blocks silent substitution when user picks a text-only model for an image turn
    const visionSession = createInitialErenSessionState({
      id: `sess-vis-${crypto.randomUUID().slice(0, 6)}`,
      ownerId,
      workspaceOwnerId: ownerId,
      workspaceId: `ws:${projectId}`,
      projectId,
      model: "deepseek-ai/deepseek-v3.2",
      task: "Inspect attached screenshot",
    });
    visionSession.savedContents = [
      {
        role: "user",
        parts: [
          { text: "What is in this screenshot?" },
          { inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" } },
        ],
      },
    ];
    const failedVisionSession = await runErenLoop({
      session: visionSession,
      modelClient: {
        async generateTurn() {
          throw new Error("Should not call model turn when strict capability check fails");
        },
      },
      config: {
        enableModelRouting: true,
        allowModelFallback: false,
        allowModelEscalation: false,
      },
    });
    assert.equal(failedVisionSession.status, "failed");
    assert.equal(failedVisionSession.errorCode, "CAPABILITY_MISMATCH");
    assert.match(String(failedVisionSession.error), /does not support vision/i);

    // 2. Eren loop rejects unrecoverable malformed tool args with INVALID_TOOL_ARGUMENTS without crashing
    let toolLoopTurn = 0;
    const toolValidationSession = createInitialErenSessionState({
      id: `sess-tools-${crypto.randomUUID().slice(0, 6)}`,
      ownerId,
      workspaceOwnerId: ownerId,
      workspaceId: `ws:${projectId}`,
      projectId,
      model: "gpt-4.1",
      task: "Read a file safely",
    });
    const completedToolSession = await runErenLoop({
      session: toolValidationSession,
      modelClient: {
        async generateTurn(req) {
          toolLoopTurn += 1;
          assert.equal(req.strictModelPolicy, true);
          if (toolLoopTurn === 1) {
            return {
              effectiveModel: "gpt-4.1",
              content: {
                role: "model",
                parts: [
                  {
                    functionCall: {
                      id: "call_bad_1",
                      name: "read_file",
                      args: {
                        __parseError: "Malformed JSON tool arguments for 'read_file'",
                        __rawArguments: "{bad json",
                      },
                    },
                  },
                ],
              },
            };
          }
          // Verify functionResponse reported INVALID_TOOL_ARGUMENTS back to the model
          const lastUser = req.contents[req.contents.length - 1];
          const fnResp = lastUser.parts.find((p) => p.functionResponse?.name === "read_file")?.functionResponse;
          assert.equal(fnResp?.response?.code, "INVALID_TOOL_ARGUMENTS");
          return {
            effectiveModel: "gpt-4.1",
            content: {
              role: "model",
              parts: [{ text: "Handled invalid tool call cleanly." }],
            },
          };
        },
      },
      config: {
        allowModelFallback: false,
        allowModelEscalation: false,
      },
    });
    assert.equal(completedToolSession.status, "completed");

    // 3. Browser Visual Grounding rejects text-only model and executes verified non-Gemini vision model via universal client
    await assert.rejects(
      () =>
        runGeminiVisionInference({
          ownerId,
          model: "deepseek-ai/deepseek-v3.2",
          prompt: "Locate button",
          screenshotBase64: "iVBORw0KGgo=",
        }),
      /does not support vision/i,
    );

    const universalVisionClient = new ErenUniversalClient({
      chatCompletion: async (req) => {
        assert.equal(req.model, "gpt-4o");
        return {
          id: "vis-1",
          model: "gpt-4o",
          provider: "openai",
          content: '{"x":120,"y":80}',
        };
      },
    });
    const groundedText = await runGeminiVisionInference({
      ownerId,
      model: "gpt-4o",
      prompt: "Find click point",
      screenshotBase64: "iVBORw0KGgo=",
      universalClient: universalVisionClient,
    });
    assert.equal(groundedText, '{"x":120,"y":80}');

    // 4. Titans respect allowModelFallback: false and disallow tool-less models when tools are required
    const noToolSession = createInitialErenSessionState({
      id: `sess-titan-${crypto.randomUUID().slice(0, 6)}`,
      ownerId,
      workspaceOwnerId: ownerId,
      workspaceId: `ws:${projectId}`,
      projectId,
      model: "nvidia/cosmos-reason2-8b",
      task: "Run Titan",
    });
    assert.throws(
      () =>
        resolveTitanResourceAllocation({
          directive: "Inspect files and report",
          contextFiles: ["README.md"],
          executionMode: "read_only",
          priority: "normal",
          allowedToolCount: 5,
          session: noToolSession,
          config: { allowModelFallback: false, enableModelRouting: true },
        }),
      (err) => err instanceof ModelCapabilityError,
    );

    // Titan with explicit tool-capable model + allowModelFallback: false keeps that exact model
    const pinnedSession = createInitialErenSessionState({
      id: `sess-titan-pin-${crypto.randomUUID().slice(0, 6)}`,
      ownerId,
      workspaceOwnerId: ownerId,
      workspaceId: `ws:${projectId}`,
      projectId,
      model: "claude-sonnet-4-20250514",
      task: "Analyze repo",
    });
    const pinnedAlloc = resolveTitanResourceAllocation({
      directive: "Deep architectural security review",
      contextFiles: ["a.ts", "b.ts", "c.ts"],
      executionMode: "read_only",
      priority: "high",
      allowedToolCount: 8,
      session: pinnedSession,
      config: { allowModelFallback: false, enableModelRouting: true },
    });
    assert.equal(pinnedAlloc.selectedModelId, "claude-sonnet-4-20250514");

    // 5. DeepWork workload selection & strict no-fallback enforcement
    const dwSnapStrict = buildDeepWorkModelSnapshot({
      selectedModelId: "gpt-4.1",
      allowModelFallback: false,
    });
    assert.equal(dwSnapStrict.routingPreferences.allowModelFallback, false);
    assert.equal(dwSnapStrict.routingPreferences.strictUserSelection, true);

    const dwWorkload = selectDeepWorkModelSnapshot({
      userId: ownerId,
      workload: "research",
      requiresTools: true,
      allowModelFallback: true,
    });
    assert.equal(dwWorkload.supportedTools, true);

    await db.insert(usersTable).values({
      id: ownerId,
      email: `${ownerId}@example.test`,
      passwordHash: "scrypt:test:hash",
    }).catch(() => {});

    const delegated = await delegateBackgroundTask({
      userId: ownerId,
      workspaceId: projectId,
      conversationId: `conv-${crypto.randomUUID().slice(0, 6)}`,
      objective: "Deep codebase research across architecture and API layers",
      detailedDirective: "Read server files, map routes, and produce structured report.",
      executionType: "research",
      executionMode: "read_only",
      selectedModel: "claude-sonnet-4-20250514",
      allowModelFallback: false,
      forcePolicyBypass: true,
    });
    assert.equal(delegated.delegated, true);
    assert.equal(delegated.run?.modelSnapshotJson?.modelId, "claude-sonnet-4-20250514");
    assert.equal(delegated.run?.modelSnapshotJson?.routingPreferences?.allowModelFallback, false);

    // Workload capability selector respects circuit/model health
    resetProviderResilienceForTests();
    const planningSpec = selectCapableModelForWorkload({
      ownerId,
      workload: "planning",
      requiresTools: true,
      allowModelFallback: true,
    });
    assert.equal(planningSpec.supportsTools, true);
    assert.ok(canAttemptModel(ownerId, planningSpec.provider, planningSpec.apiModelId).allowed);
  } finally {
    await fs.rm(workspaceRoot, { recursive: true, force: true });
  }
});
