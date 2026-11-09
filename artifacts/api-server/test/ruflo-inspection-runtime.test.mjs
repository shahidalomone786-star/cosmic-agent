import test from "node:test";
import assert from "node:assert/strict";
import { runRufloSession } from "../test-dist/ruflo-runtime.cjs";

const repository = {
  id: "inspection-runtime",
  owner: "owner",
  name: "repo",
  branch: "main",
  defaultBranch: "main",
  webUrl: "https://github.com/owner/repo",
};

function provider(id = "gemini", chat = async () => ({
  id: "test",
  model: "test",
  provider: id,
  content: "{}",
})) {
  return {
    id,
    chat,
    stream: async () => ({ id: "test", model: "test", provider: id, content: "" }),
    getModels: () => [],
    healthCheck: () => ({ available: true, configured: true, message: "test" }),
  };
}

function plan() {
  return {
    goal: "inspect",
    steps: [{ id: "inspect", title: "Inspect", description: "Inspect evidence", status: "active" }],
  };
}

function inspectionResult() {
  return {
    name: "inspect_repository",
    summary: "inspected",
    data: { context: "PROJECT STRUCTURE\nFILE src/App.tsx" },
    files: ["src/App.tsx"],
  };
}

test("runs the bounded inspection before provider-backed plan creation", async () => {
  const order = [];
  const session = await runRufloSession({
    task: "Create a premium website",
    model: "test",
    provider: provider(),
    repository,
    planner: {
      createPlan: async () => {
        order.push("plan");
        return plan();
      },
      decide: async () => {
        order.push("decision");
        return { action: "prepare_proposal", reasoning: "inspection is complete" };
      },
    },
    tools: {
      execute: async (request) => {
        order.push(request.name);
        return inspectionResult();
      },
    },
  });

  assert.equal(session.status, "proposal_ready");
  assert.deepEqual(order, ["inspect_repository", "plan", "decision"]);
  assert.ok(session.observations.some((observation) => observation.tool === "inspect_repository"));
});

test("still records local inspection when the provider is unavailable", async () => {
  const calls = [];
  const session = await runRufloSession({
    task: "Create a premium website",
    model: "test",
    provider: provider("gemini", async () => {
      throw new Error("provider unavailable");
    }),
    repository,
    planner: {
      createPlan: async () => {
        calls.push("plan");
        throw new Error("provider unavailable");
      },
      decide: async () => {
        calls.push("decision");
        return { action: "prepare_proposal", reasoning: "unreachable" };
      },
    },
    tools: {
      execute: async (request) => {
        calls.push(request.name);
        return inspectionResult();
      },
    },
  });

  assert.equal(session.status, "failed");
  assert.equal(session.error.code, "planner_failure");
  assert.deepEqual(calls, ["inspect_repository", "plan"]);
  assert.equal(session.observations[0].status, "completed");
});

test("does not let a slow inspection exceed the parent runtime deadline", async () => {
  const startedAt = Date.now();
  const session = await runRufloSession({
    task: "Create a premium website",
    model: "test",
    provider: provider(),
    repository,
    limits: { maxRuntimeMs: 40, maxRetries: 0 },
    planner: {
      createPlan: async () => plan(),
      decide: async () => ({ action: "prepare_proposal", reasoning: "unreachable" }),
    },
    tools: {
      execute: async () => new Promise((resolve) => {
        setTimeout(() => resolve(inspectionResult()), 200);
      }),
    },
  });

  assert.equal(session.status, "limit_reached");
  assert.equal(session.error.code, "runtime_limit");
  assert.ok(Date.now() - startedAt < 150, "the parent runtime should stop waiting for the child operation");
  assert.ok(session.events.some((event) => event.type === "limit_reached"));
});

test("preserves the runtime-limit reason and does not fabricate completion", async () => {
  let time = 0;
  const session = await runRufloSession({
    task: "Create a premium website",
    model: "test",
    provider: provider(),
    repository,
    limits: { maxRuntimeMs: 3 },
    now: () => {
      time += 2;
      return time;
    },
    tools: {
      execute: async () => inspectionResult(),
    },
  });

  assert.equal(session.status, "limit_reached");
  assert.equal(session.error.code, "runtime_limit");
  assert.equal(session.proposalReady, false);
  assert.ok(!session.events.some((event) => event.type === "completed" || event.type === "proposal_ready"));
});

test("reroutes a repeated inspection request to another bounded evidence action", async () => {
  const calls = [];
  const session = await runRufloSession({
    task: "Fix the app",
    model: "test",
    provider: provider(),
    repository,
    planner: {
      createPlan: async () => plan(),
      decide: async () => ({ action: "inspect_repository", reasoning: "reinspect" }),
    },
    tools: {
      execute: async (request) => {
        calls.push(request.name);
        return inspectionResult();
      },
    },
    limits: { maxIterations: 2, maxToolCalls: 2 },
  });

  assert.equal(session.status, "limit_reached");
  assert.deepEqual(calls, ["inspect_repository", "read_file"]);
});

test("stops before provider planning when the initial inspection already exhausts runtime", async () => {
  let time = 0;
  let planCalls = 0;
  const session = await runRufloSession({
    task: "Fix the app",
    model: "test",
    provider: provider(),
    repository,
    limits: { maxRuntimeMs: 4 },
    now: () => {
      time += 3;
      return time;
    },
    planner: {
      createPlan: async () => {
        planCalls += 1;
        return plan();
      },
      decide: async () => ({ action: "prepare_proposal", reasoning: "unreachable" }),
    },
    tools: {
      execute: async () => inspectionResult(),
    },
  });

  assert.equal(session.status, "limit_reached");
  assert.equal(session.error.code, "runtime_limit");
  assert.equal(planCalls, 0);
});