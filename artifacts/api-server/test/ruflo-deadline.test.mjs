import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

execFileSync("pnpm", [
  "exec",
  "esbuild",
  "src/ruflo/ruflo-runtime.ts",
  "--bundle",
  "--platform=node",
  "--format=cjs",
  "--external:pino",
  "--external:pino-pretty",
  "--outfile=test-dist/ruflo-deadline-runtime.cjs",
], { cwd: process.cwd(), stdio: "ignore" });
execFileSync("pnpm", [
  "exec",
  "esbuild",
  "src/ruflo/ruflo-planner.ts",
  "--bundle",
  "--platform=node",
  "--format=cjs",
  "--external:pino",
  "--external:pino-pretty",
  "--outfile=test-dist/ruflo-deadline-planner.cjs",
], { cwd: process.cwd(), stdio: "ignore" });

const {
  DEFAULT_RUFLO_LIMITS,
  calculateRufloRemainingBudget,
  createRufloToolExecutor,
  listRufloAuditRecords,
  runRufloSession,
} = await import("../test-dist/ruflo-deadline-runtime.cjs");
const { ModelRufloPlanner } = await import("../test-dist/ruflo-deadline-planner.cjs");

const repository = {
  id: "deadline-test",
  owner: "owner",
  name: "repo",
  branch: "main",
  defaultBranch: "main",
  webUrl: "https://github.com/owner/repo",
};

function inspectionResult() {
  return {
    name: "inspect_repository",
    summary: "inspected",
    data: { context: "PROJECT STRUCTURE\nFILE src/App.tsx" },
    files: ["src/App.tsx"],
  };
}

function baseInput(overrides = {}) {
  return {
    task: "Fix the app",
    model: "test",
    provider: {
      id: "gemini",
      chat: async () => ({ id: "unused", model: "test", provider: "gemini", content: "{}" }),
      stream: async () => ({ id: "unused", model: "test", provider: "gemini", content: "" }),
      getModels: () => [],
      healthCheck: () => ({ available: true, configured: true, message: "test" }),
    },
    repository,
    ...overrides,
  };
}

test("normal proposal preparation reaches proposal-ready within its parent deadline", async () => {
  let plannerCalls = 0;
  const session = await runRufloSession(baseInput({
    planner: {
      createPlanAndDecide: async () => {
        plannerCalls += 1;
        return {
          plan: {
            goal: "Fix the app",
            steps: [{ id: "inspect", title: "Inspect", description: "Read evidence", status: "active" }],
          },
          decision: { action: "prepare_proposal", reasoning: "Evidence is sufficient." },
        };
      },
      createPlan: async () => {
        throw new Error("the combined planner path should be used");
      },
      decide: async () => {
        throw new Error("the combined planner path should be used");
      },
    },
    tools: { execute: async () => inspectionResult() },
    limits: { maxRuntimeMs: 250 },
  }));

  assert.equal(session.status, "proposal_ready");
  assert.equal(session.proposalReady, true);
  assert.equal(plannerCalls, 1);
});

test("the production model planner reaches proposal-ready with one post-inspection provider call", async () => {
  let providerCalls = 0;
  const session = await runRufloSession(baseInput({
    task: "Create a new helper file.",
    planner: new ModelRufloPlanner(),
    provider: {
      id: "gemini",
      chat: async () => {
        providerCalls += 1;
        return {
          id: "combined-plan",
          model: "test",
          provider: "gemini",
          content: JSON.stringify({
            plan: {
              outcome: "Create the requested helper file.",
              steps: [{ id: "inspect", title: "Inspect", description: "Read evidence" }],
              acceptanceCriteria: ["The helper file exists with the requested behavior."],
              affectedFiles: [{
                path: "src/new-helper.ts",
                operation: "create",
                reason: "The user requested a new helper file.",
              }],
              integrationPoints: ["No existing integration point is required."],
              edgeCases: ["Preserve the existing app while adding the helper."],
              compatibility: ["The helper must remain compatible with the existing TypeScript target."],
              validationPlan: ["Run the relevant typecheck and tests."],
              specializedAgents: [],
            },
            decision: { action: "prepare_proposal", reasoning: "Evidence is sufficient." },
          }),
        };
      },
      stream: async () => ({ id: "unused", model: "test", provider: "gemini", content: "" }),
      getModels: () => [],
      healthCheck: () => ({ available: true, configured: true, message: "test" }),
    },
    limits: { maxRuntimeMs: 250 },
    tools: { execute: async () => inspectionResult() },
  }));

  assert.equal(session.status, "proposal_ready");
  assert.equal(providerCalls, 1);
});

test("nested operations receive a child signal bounded by the remaining parent budget", async () => {
  let childSignal;
  const session = await runRufloSession(baseInput({
    planner: {
      createPlan: async () => ({ goal: "Fix", steps: [{ id: "inspect", title: "Inspect", description: "Read", status: "active" }] }),
      decide: async () => ({ action: "prepare_proposal", reasoning: "unreachable" }),
    },
    tools: {
      execute: async (request) => {
        childSignal = request.cancellation?.signal;
        await new Promise((resolve) => {
          childSignal.addEventListener("abort", resolve, { once: true });
        });
        throw new Error("child cancelled");
      },
    },
    limits: { maxRuntimeMs: 30, maxRetries: 0 },
  }));

  assert.equal(session.status, "limit_reached", JSON.stringify(session.error));
  assert.equal(session.error.code, "runtime_limit");
  assert.equal(session.error.deadlineSource, "session_parent_deadline_timer");
  assert.equal(childSignal.aborted, true);
});

test("the external parent deadline cancels an in-flight planner request and fails closed", async () => {
  const controller = new AbortController();
  let plannerSignal;
  const sessionPromise = runRufloSession(baseInput({
    parentSignal: controller.signal,
    planner: {
      createPlanAndDecide: async (input) => {
        plannerSignal = input.cancellation.signal;
        return new Promise((_resolve, reject) => {
          plannerSignal.addEventListener("abort", () => reject(new Error("parent deadline aborted planner")), { once: true });
        });
      },
      createPlan: async () => { throw new Error("unexpected fallback plan call"); },
      decide: async () => { throw new Error("unexpected decision call"); },
    },
    tools: { execute: async () => inspectionResult() },
    limits: { maxRuntimeMs: 5_000 },
  }));
  setTimeout(() => controller.abort(), 10);
  const session = await sessionPromise;

  assert.equal(session.status, "limit_reached", JSON.stringify(session.error));
  assert.equal(session.proposalReady, false);
  assert.equal(session.error.code, "runtime_limit");
  assert.equal(session.error.deadlineSource, "session_parent_deadline_timer");
  assert.equal(plannerSignal.aborted, true);
});

test("default Ruflo parent runtime covers the measured planning and two-refinement path", () => {
  assert.equal(DEFAULT_RUFLO_LIMITS.maxRuntimeMs, 180_000);
});

test("remaining-budget calculation never reuses the original parent duration", () => {
  assert.equal(calculateRufloRemainingBudget(45_000, 0), 45_000);
  assert.equal(calculateRufloRemainingBudget(45_000, 12_345), 32_655);
  assert.equal(calculateRufloRemainingBudget(45_000, 50_000), 0);
  assert.equal(calculateRufloRemainingBudget(45_000, -10), 45_000);
});

test("deadline reached before proposal generation is terminal and fail-closed", async () => {
  let time = 0;
  let combinedPlannerCalls = 0;
  const session = await runRufloSession(baseInput({
    planner: {
      createPlan: async () => ({ goal: "Fix", steps: [{ id: "inspect", title: "Inspect", description: "Read", status: "active" }] }),
      decide: async () => ({ action: "prepare_proposal", reasoning: "unreachable" }),
      createPlanAndDecide: async () => {
        combinedPlannerCalls += 1;
        return {
          plan: { goal: "Fix", steps: [{ id: "inspect", title: "Inspect", description: "Read", status: "active" }] },
          decision: { action: "prepare_proposal", reasoning: "unreachable" },
        };
      },
    },
    tools: { execute: async () => inspectionResult() },
    limits: { maxRuntimeMs: 4 },
    now: () => {
      time += 3;
      return time;
    },
  }));

  assert.equal(session.status, "limit_reached");
  assert.equal(session.proposalReady, false);
  assert.equal(session.error.code, "runtime_limit");
  assert.equal(combinedPlannerCalls, 0);
  assert.ok(session.events.some((event) => event.type === "limit_reached"));
});

test("cancelled bounded tools remain correlated and durably classifiable in audit records", async () => {
  const controller = new AbortController();
  controller.abort();
  const sessionId = "deadline-audit-session";
  const executor = createRufloToolExecutor();
  await assert.rejects(
    executor.execute({
      name: "system_info",
      input: {},
      task: "deadline audit",
      sessionId,
      userId: "deadline-user",
      agentId: "deadline-agent",
      jobId: "deadline-job",
      requestId: "deadline-request",
      executionId: "deadline-execution",
      cancellation: { signal: controller.signal },
    }),
    /cancelled/i,
  );
  const records = listRufloAuditRecords({ sessionId });
  const failed = records.at(-1);
  assert.equal(failed.executionId, "deadline-execution");
  assert.equal(failed.requestId, "deadline-request");
  assert.equal(failed.agentId, "deadline-agent");
  assert.equal(failed.jobId, "deadline-job");
  assert.equal(failed.executionStatus, "cancelled");
  assert.equal(failed.errorCategory, "CANCELLED");
  assert.equal(Object.keys(failed.metadata ?? {}).some((key) => /secret|token|password|key/i.test(key)), false);
});

test("runtime completion does not perform unauthorized recovery or approval", async () => {
  const calls = [];
  const session = await runRufloSession(baseInput({
    planner: {
      createPlanAndDecide: async () => ({
        plan: { goal: "Fix", steps: [{ id: "inspect", title: "Inspect", description: "Read", status: "active" }] },
        decision: { action: "prepare_proposal", reasoning: "Evidence is sufficient." },
      }),
      createPlan: async () => { throw new Error("unexpected"); },
      decide: async () => { throw new Error("unexpected"); },
    },
    tools: {
      execute: async (request) => {
        calls.push(request.name);
        return inspectionResult();
      },
    },
  }));

  assert.equal(session.status, "proposal_ready");
  assert.deepEqual(calls, ["inspect_repository"]);
  assert.equal(session.events.some((event) => event.type === "completed"), false);
});