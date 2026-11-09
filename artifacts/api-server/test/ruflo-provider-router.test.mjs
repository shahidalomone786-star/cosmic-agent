import test from "node:test";
import assert from "node:assert/strict";
import {
  RufloModelRouter,
  RufloProviderGateway,
  RufloRoutingError,
  classifyRufloProviderFailure,
} from "../test-dist/ruflo-provider-router.mjs";
import { RufloCostTracker, RufloBudgetLimitError } from "../test-dist/ruflo-cost-tracker.mjs";

function model(id, capabilityClasses, strength, costTier, contextWindow = 16_000) {
  return {
    id,
    displayName: id,
    provider: id.startsWith("gemini") ? "gemini" : "groq",
    capabilities: ["coding", "reasoning"],
    capabilityClasses,
    strength,
    costTier,
    contextWindow,
    enabled: true,
    recommended: false,
  };
}

function provider(id, models, health = { available: true, configured: true, message: "configured" }) {
  return {
    id,
    getModels: () => models,
    healthCheck: () => health,
    chat: async () => ({ id: "ok", model: models[0].id, provider: id, content: "ok" }),
    stream: async () => ({ id: "ok", model: models[0].id, provider: id, content: "ok" }),
  };
}

test("provider discovery records health and models without credentials", () => {
  const router = new RufloModelRouter([
    provider("groq", [model("fast", ["light"], 1, "low")]),
    provider("gemini", [model("strong", ["heavy"], 3, "high")], {
      available: false,
      configured: true,
      message: "temporarily unavailable",
    }),
  ]);
  const discovered = router.discover();
  assert.deepEqual(discovered.map((item) => [item.provider, item.health.available]), [
    ["groq", true],
    ["gemini", false],
  ]);
  assert.equal(discovered[0].models[0].id, "fast");
  assert.doesNotMatch(JSON.stringify(discovered), /secret|key-\d/i);
});

test("light, medium, and heavy tasks choose transparent capability routes", () => {
  const router = new RufloModelRouter([
    provider("groq", [
      model("cheap-light", ["light", "medium"], 1, "low"),
      model("balanced", ["medium"], 2, "low"),
      model("strong", ["heavy"], 3, "medium"),
    ]),
  ]);
  assert.equal(router.select({ task: "classify these files", capability: "light" }).primary.model.id, "cheap-light");
  assert.equal(router.select({ task: "debug the API", capability: "medium" }).primary.model.id, "balanced");
  assert.equal(router.select({ task: "design a complex architecture", capability: "heavy" }).primary.model.id, "strong");
  assert.match(router.select({ task: "summarize", capability: "light" }).reason, /LIGHT/);
});

test("a configured eligible Gemini model remains routable for a medium task", () => {
  const gemini = provider("gemini", [
    model("gemini-3.5-flash", ["light", "medium", "heavy"], 3, "high", 1_048_576),
  ]);
  const decision = new RufloModelRouter([gemini]).select({
    task: "Create a premium website",
    capability: "medium",
    requestedModel: "gemini-3.5-flash",
    contextTokens: 2_000,
    outputTokens: 2_048,
    remainingTokens: 72_000,
  });
  assert.equal(decision.primary.provider.id, "gemini");
  assert.equal(decision.primary.model.id, "gemini-3.5-flash");
  assert.match(decision.reason, /available for medium capability/);
});

test("an explicitly selected gateway stays pinned and does not fall back to another provider", async () => {
  const gatewayModel = model("freellmapi::vendor/model", ["medium"], 2, "low");
  gatewayModel.provider = "freellmapi";
  const alternateModel = model("groq-alternative", ["medium"], 2, "low");
  const gatewayProvider = provider("freellmapi", [gatewayModel]);
  const alternateProvider = provider("groq", [alternateModel]);
  const calls = [];
  gatewayProvider.chat = async () => {
    calls.push("freellmapi");
    const error = new Error("gateway unavailable");
    error.code = "temporary_failure";
    throw error;
  };
  alternateProvider.chat = async () => {
    calls.push("groq");
    return { id: "alternate", model: alternateModel.id, provider: "groq", content: "must not be used" };
  };

  const decision = new RufloModelRouter([gatewayProvider, alternateProvider]).select({
    task: "debug the application",
    capability: "medium",
    requestedModel: gatewayModel.id,
  });
  assert.equal(decision.primary.provider.id, "freellmapi");
  assert.deepEqual(decision.fallbacks, []);
  assert.match(decision.reason, /no cross-provider fallback/);

  const routedProvider = new RufloProviderGateway(decision, new RufloCostTracker({
    limits: { maxProviderRetries: 3, maxSessionTokens: 20_000 },
  }), {
    sessionId: "gateway-pinned",
    capability: "medium",
  });
  await assert.rejects(
    routedProvider.chat({
      model: gatewayModel.id,
      messages: [{ role: "user", content: "debug the application" }],
    }),
    /All compatible Ruflo providers failed/,
  );
  assert.deepEqual(calls, ["freellmapi"]);
  assert.equal(routedProvider.getRetryCount(), 0);
});

test("provider-unavailable routing is distinct from an incompatible model", () => {
  const router = new RufloModelRouter([
    provider("gemini", [
      model("gemini-3.5-flash", ["light", "medium", "heavy"], 3, "high", 1_048_576),
    ], {
      available: false,
      configured: false,
      message: "not configured",
    }),
  ]);
  assert.throws(
    () => router.select({
      task: "Create a premium website",
      capability: "medium",
      requestedModel: "gemini-3.5-flash",
      contextTokens: 2_000,
      outputTokens: 2_048,
      remainingTokens: 72_000,
    }),
    (error) => error instanceof RufloRoutingError
      && error.code === "provider_unavailable"
      && /configured/i.test(error.message)
      && error.diagnostics?.providers[0]?.provider === "gemini",
  );
});

test("unavailable providers and context-incompatible models are excluded", () => {
  const router = new RufloModelRouter([
    provider("groq", [model("offline", ["medium"], 2, "low")], {
      available: false,
      configured: true,
      message: "offline",
    }),
    provider("gemini", [model("too-small", ["medium"], 2, "low", 100)]),
  ]);
  assert.throws(
    () => router.select({ task: "debug", capability: "medium", contextTokens: 90, outputTokens: 20 }),
    /No available configured model/,
  );
});

test("primary retries are bounded before a compatible fallback is used", async () => {
  const calls = [];
  const primaryModel = model("primary", ["medium"], 2, "low");
  const fallbackModel = model("fallback", ["medium"], 2, "low");
  const primary = provider("groq", [primaryModel]);
  primary.chat = async () => {
    calls.push("primary");
    const error = new Error("timed out");
    error.code = "timeout";
    error.retryable = true;
    throw error;
  };
  const fallback = provider("gemini", [fallbackModel]);
  fallback.chat = async () => {
    calls.push("fallback");
    return { id: "fallback", model: "fallback", provider: "gemini", content: "recovered" };
  };
  const decision = new RufloModelRouter([primary, fallback]).select({
    task: "debug",
    capability: "medium",
    requestedModel: "primary",
  });
  const tracker = new RufloCostTracker({
    limits: { maxProviderRetries: 1, maxSessionTokens: 20_000 },
  });
  const gateway = new RufloProviderGateway(decision, tracker, {
    sessionId: "session-1",
    capability: "medium",
  });
  const response = await gateway.chat({
    model: decision.primary.model.id,
    messages: [{ role: "user", content: "debug this" }],
  });
  assert.equal(response.content, "recovered");
  assert.deepEqual(calls, ["primary", "primary", "fallback"]);
  assert.equal(tracker.getSessionTotals("session-1").requests, 3);
  assert.equal(tracker.getWorkflowEfficiency("session-1").retryRequests, 2);
});

test("provider gateway retains safe original failure metadata for late proposal failures", async () => {
  const primaryModel = model("primary", ["medium"], 2, "low");
  const primary = provider("groq", [primaryModel]);
  primary.chat = async () => {
    const error = new Error("Gemini quota response");
    error.code = "rate_limited";
    error.httpStatus = 429;
    error.retryable = true;
    error.providerDetail = "RESOURCE_EXHAUSTED: quota exceeded";
    throw error;
  };
  const decision = new RufloModelRouter([primary]).select({ task: "prepare a proposal", capability: "medium" });
  const attempts = [];
  const gateway = new RufloProviderGateway(decision, new RufloCostTracker({
    limits: { maxProviderRetries: 0 },
  }), {
    sessionId: "late-failure-session",
    capability: "medium",
    onAttempt: (attempt) => attempts.push(attempt),
  });

  await assert.rejects(
    () => gateway.chat({
      model: "primary",
      role: "manager",
      messages: [{ role: "user", content: "prepare" }],
    }),
    (error) => error.failures?.[0]?.httpStatus === 429
      && error.failures[0].classification === "rate_limit"
      && error.failures[0].providerDetail === "RESOURCE_EXHAUSTED: quota exceeded",
  );
  assert.equal(attempts[0].failure.httpStatus, 429);
  assert.equal(attempts[0].failure.stage, "manager");
  assert.equal(attempts[0].failure.providerDetail, "RESOURCE_EXHAUSTED: quota exceeded");
});

test("deduplicates exact successful chat requests within the same workflow stage", async () => {
  const primaryModel = model("fast", ["medium"], 2, "low");
  const primary = provider("groq", [primaryModel]);
  let calls = 0;
  primary.chat = async () => {
    calls += 1;
    return { id: `response-${calls}`, model: "fast", provider: "groq", content: "ready" };
  };
  const tracker = new RufloCostTracker();
  const decision = new RufloModelRouter([primary]).select({
    task: "Implement a form state change",
    capability: "medium",
  });
  const gateway = new RufloProviderGateway(decision, tracker, {
    sessionId: "dedupe-session",
    capability: "medium",
  });
  gateway.setOperationStage("implementation");
  const request = {
    model: "fast",
    role: "frontend",
    messages: [{ role: "user", content: "Add the submitted state." }],
  };

  const first = await gateway.chat(request);
  const duplicate = await gateway.chat({
    role: request.role,
    messages: request.messages,
    model: request.model,
  });
  assert.equal(first.content, duplicate.content);
  assert.equal(calls, 1);
  assert.deepEqual(tracker.getWorkflowEfficiency("dedupe-session"), {
    totalLlmRequests: 1,
    planningRequests: 0,
    implementationRequests: 1,
    reviewRequests: 0,
    refinementRequests: 0,
    retryRequests: 0,
    deduplicatedRequests: 1,
    reusedContext: 0,
    deterministicValidations: 0,
  });
  tracker.recordContextReuse("dedupe-session");
  tracker.recordDeterministicValidation("dedupe-session");
  assert.equal(tracker.getWorkflowEfficiency("dedupe-session").reusedContext, 1);
  assert.equal(tracker.getWorkflowEfficiency("dedupe-session").deterministicValidations, 1);

  gateway.setOperationStage("review");
  await gateway.chat(request);
  await gateway.chat({
    ...request,
    messages: [{ role: "user", content: "Change the submit label." }],
  });
  assert.equal(calls, 3);
  assert.equal(tracker.getWorkflowEfficiency("dedupe-session").reviewRequests, 2);
  assert.equal(tracker.getWorkflowEfficiency("dedupe-session").totalLlmRequests, 3);
});

test("does not cache failed or streamed provider requests", async () => {
  const primaryModel = model("fast", ["medium"], 2, "low");
  const primary = provider("groq", [primaryModel]);
  let chatCalls = 0;
  let streamCalls = 0;
  primary.chat = async () => {
    chatCalls += 1;
    if (chatCalls === 1) throw new Error("temporary failure");
    return { id: "response", model: "fast", provider: "groq", content: "ready" };
  };
  primary.stream = async () => {
    streamCalls += 1;
    return { id: "stream", model: "fast", provider: "groq", content: "ready" };
  };
  const decision = new RufloModelRouter([primary]).select({
    task: "Implement a form state change",
    capability: "medium",
  });
  const gateway = new RufloProviderGateway(decision, new RufloCostTracker({
    limits: { maxProviderRetries: 0 },
  }), {
    sessionId: "no-cache-session",
    capability: "medium",
  });
  const request = { model: "fast", messages: [{ role: "user", content: "Build it." }] };

  await assert.rejects(() => gateway.chat(request));
  await gateway.chat(request);
  await gateway.stream(request);
  await gateway.stream(request);
  assert.equal(chatCalls, 2);
  assert.equal(streamCalls, 2);
});

test("budget limits stop before the provider call and classify failures", async () => {
  let called = false;
  const primaryModel = model("primary", ["medium"], 2, "low");
  const primary = provider("groq", [primaryModel]);
  primary.chat = async () => {
    called = true;
    return { id: "unexpected", model: "primary", provider: "groq", content: "unexpected" };
  };
  const decision = new RufloModelRouter([primary]).select({ task: "debug", capability: "medium" });
  const tracker = new RufloCostTracker({
    limits: { maxInputTokens: 1, maxSessionTokens: 20_000 },
  });
  const gateway = new RufloProviderGateway(decision, tracker, {
    sessionId: "budget-session",
    capability: "medium",
  });
  await assert.rejects(
    () => gateway.chat({ model: "primary", messages: [{ role: "user", content: "hello" }] }),
    (error) => error instanceof RufloBudgetLimitError && error.code === "input_token_budget",
  );
  assert.equal(called, false);
  assert.equal(classifyRufloProviderFailure({ code: "rate_limited" }), "rate_limit");
  assert.equal(classifyRufloProviderFailure({ code: "invalid_configuration" }), "authentication/configuration");
  assert.equal(classifyRufloProviderFailure({ code: "context_limit" }), "context_limit");
});