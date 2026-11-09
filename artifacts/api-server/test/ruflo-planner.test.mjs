import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_RUFLO_ACCEPTANCE_CRITERIA,
  ModelRufloPlanner,
} from "../test-dist/ruflo-planner.mjs";

function responseFor(criteria, overrides = {}) {
  return JSON.stringify({
    outcome: "Complete the requested change.",
    steps: [{ id: "implement", title: "Implement the request", description: "Make the focused change." }],
    acceptanceCriteria: criteria,
    affectedFiles: [{
      path: "src/App.tsx",
      operation: "edit",
      reason: "This is the inspected implementation file.",
    }],
    integrationPoints: ["Use the existing application entry point."],
    edgeCases: ["Preserve existing behavior outside the requested change."],
    compatibility: ["Keep the current React application compatible."],
    validationPlan: ["Run the relevant checks for the changed behavior."],
    specializedAgents: [],
    ...overrides,
  });
}

function plannerInput(task, provider) {
  return {
    provider,
    model: "test-model",
    task,
    selectedFiles: ["src/App.tsx"],
    context: "Observed source context for src/App.tsx.",
  };
}

function fakeProvider(content) {
  const calls = [];
  return {
    calls,
    provider: {
      id: "test",
      chat: async (request) => {
        calls.push(request);
        return { id: "plan", model: "test-model", provider: "test", content };
      },
    },
  };
}

test("large tasks retain all request text and more than twelve explicit criteria", async () => {
  const requirements = Array.from(
    { length: 16 },
    (_, index) => `Requirement ${index + 1}: support independently requested behavior ${String.fromCharCode(65 + index)}.`,
  );
  const criteria = requirements.map((requirement) => `The proposal implements ${requirement}`);
  const { provider, calls } = fakeProvider(responseFor(criteria));
  const task = requirements.map((requirement, index) => `${index + 1}. ${requirement}`).join("\n");

  const plan = await new ModelRufloPlanner().createPlan(plannerInput(task, provider));

  assert.equal(plan.acceptanceCriteria.length, requirements.length);
  for (const requirement of requirements) {
    assert.ok(calls[0].messages.at(-1).content.includes(requirement), `Planner prompt omitted: ${requirement}`);
  }
  for (const criterion of criteria) assert.ok(plan.acceptanceCriteria.includes(criterion));
  assert.equal(calls[0].maxOutputTokens, 8_192);
  assert.match(calls[0].messages[0].content, /every distinct requested outcome or behavior/i);
});

test("small tasks remain proportionate instead of receiving speculative criteria", async () => {
  const { provider, calls } = fakeProvider(responseFor([
    "The label reads 'Save changes'.",
  ]));

  const plan = await new ModelRufloPlanner().createPlan(
    plannerInput("Change the button label to 'Save changes'.", provider),
  );

  assert.equal(plan.steps.length, 1);
  assert.deepEqual(plan.acceptanceCriteria, ["The label reads 'Save changes'."]);
  assert.match(calls[0].messages[0].content, /Keep a simple task proportionate, with no speculative requirements/i);
});

test("combined planner and decision responses preserve bounded user-facing narration", async () => {
  const plan = JSON.parse(responseFor(["The requested behavior is implemented."]));
  plan.narration = "I found the existing entry point and will read it before selecting the smallest change.";
  const { provider } = fakeProvider(JSON.stringify({
    plan,
    decision: {
      action: "read_file",
      reasoning: "Inspect the selected implementation source.",
      narration: "I will read src/App.tsx next. ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456",
      input: { path: "src/App.tsx" },
    },
  }));
  const result = await new ModelRufloPlanner().createPlanAndDecide({
    ...plannerInput("Inspect the existing behavior.", provider),
    plan: { goal: "Inspect the existing behavior.", steps: [] },
    observations: [],
    iteration: 1,
  });
  assert.equal(result.plan.narration, plan.narration);
  assert.equal(result.decision.narration, "I will read src/App.tsx next. [redacted]");
});

test("planner fails closed instead of sending a clipped oversized task", async () => {
  const { provider, calls } = fakeProvider(responseFor(["The requested change is present."]));

  await assert.rejects(
    () => new ModelRufloPlanner().createPlan(plannerInput("x".repeat(30_000), provider)),
    /stopped rather than omitting task requirements/,
  );
  assert.equal(calls.length, 0);
});

test("planner rejects placeholder or over-limit acceptance criteria rather than truncating them", async () => {
  const placeholder = fakeProvider(responseFor(["none identified"]));
  await assert.rejects(
    () => new ModelRufloPlanner().createPlan(plannerInput("Fix the requested behavior.", placeholder.provider)),
    /placeholder acceptance criterion/,
  );

  const overLimit = fakeProvider(responseFor(
    Array.from({ length: MAX_RUFLO_ACCEPTANCE_CRITERIA + 1 }, (_, index) => `Criterion ${index + 1} is met.`),
  ));
  await assert.rejects(
    () => new ModelRufloPlanner().createPlan(plannerInput("Implement many requested behaviors.", overLimit.provider)),
    /rather than truncating the plan/,
  );

  const overlong = fakeProvider(responseFor(["The proposal implements " + "x".repeat(501)]));
  await assert.rejects(
    () => new ModelRufloPlanner().createPlan(plannerInput("Implement the requested behavior.", overlong.provider)),
    /overlong acceptanceCriteria entry/,
  );
});