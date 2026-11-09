import test from "node:test";
import assert from "node:assert/strict";
import {
  RufloSequentialCoordinator,
  RufloReviewerAgent,
  RufloValidatorAgent,
  runRufloPreApproval,
  runRufloPreparationAgents,
  runRufloPostApproval,
} from "../test-dist/ruflo-workflow.cjs";

const proposal = (id = "proposal-1") => ({
  proposalId: id,
  status: "proposal",
  summary: "Bounded change",
  explanation: "A focused change",
  risk: "LOW",
  affectedFiles: ["src/example.ts"],
  addedLines: 1,
  removedLines: 1,
  plan: ["Inspect", "Apply"],
  validationPlan: ["Typecheck", "Build"],
  files: [{
    path: "src/example.ts",
    operation: "edit",
    language: "typescript",
    originalCode: "export const value = 1;\n",
    proposedCode: "export const value = 2;\n",
    diff: "-export const value = 1;\n+export const value = 2;\n",
    explanation: "Update the value",
    addedLines: 1,
    removedLines: 1,
  }],
});

const session = {
  id: "session-1",
  task: "update the example",
  status: "proposal_ready",
  plan: {
    goal: "update the example",
    steps: [{ id: "step-1", title: "Inspect", description: "Inspect", status: "active" }],
  },
  iteration: 1,
  toolCalls: 1,
  retries: 0,
  selectedFiles: ["src/example.ts"],
  discoveredFiles: ["src/example.ts"],
  context: "{\"path\":\"src/example.ts\"}",
  observations: [],
  events: [],
  proposalReady: true,
  providerAttempts: [],
  agentExecutions: [],
  agentLimits: { maxAgentsPerSession: 5, maxRetries: 1, maxTotalIterations: 10 },
  createdAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString(),
};

test("Planner delegates a structured handoff that the Coder consumes", async () => {
  let receivedDelegation;
  const prepared = await runRufloPreparationAgents({
    session,
    createProposal: async (delegation) => {
      receivedDelegation = delegation;
      return proposal();
    },
  });

  assert.equal(prepared.planner.role, "planner");
  assert.equal(prepared.planner.status, "completed");
  assert.equal(prepared.planner.output.delegation.role, "coder");
  assert.equal(prepared.coder.role, "coder");
  assert.equal(prepared.coder.input.sourceExecutionIds[0], prepared.planner.executionId);
  assert.equal(receivedDelegation, prepared.planner.output.delegation);
  assert.equal(prepared.coder.output.proposal.proposalId, "proposal-1");
});

test("self-review catches a shallow draft, refines it, and reviews the replacement before return", async () => {
  const roles = [];
  let reviewCalls = 0;
  const prepared = await runRufloPreparationAgents({
    session: { ...session, task: "Build the requested interaction and connect it to the existing page." },
    createProposal: async () => proposal("draft-1"),
    reviewProposal: async (currentProposal, coderExecution, delegation) => {
      reviewCalls += 1;
      assert.equal(coderExecution.output.proposal.proposalId, currentProposal.proposalId);
      assert.equal(delegation.task, "Build the requested interaction and connect it to the existing page.");
      return reviewCalls === 1
        ? {
            status: "fail",
            summary: "The visual change is present, but the interaction is not wired to the existing page.",
            gaps: ["Connect the control to the requested page behavior and preserve the existing state flow."],
          }
        : { status: "pass", summary: "The interaction and existing state flow are both covered.", gaps: [] };
    },
    refineProposal: async ({ proposal: previous, review, attempt }) => {
      assert.equal(previous.proposalId, "draft-1");
      assert.equal(review.gaps.length, 1);
      assert.equal(attempt, 1);
      return proposal("draft-2");
    },
    onExecution: (execution) => roles.push(execution.role),
  });

  assert.equal(reviewCalls, 2);
  assert.equal(prepared.coder.output.proposal.proposalId, "draft-2");
  assert.deepEqual(roles, ["planner", "coder", "reviewer", "coder", "reviewer"]);
});

test("a complete small change passes self-review without being expanded", async () => {
  let refineCalls = 0;
  const prepared = await runRufloPreparationAgents({
    session: { ...session, task: "Fix the typo in this one label." },
    createProposal: async () => proposal("small-fix"),
    reviewProposal: async (currentProposal) => {
      assert.equal(currentProposal.proposalId, "small-fix");
      return { status: "pass", summary: "The one-line correction satisfies the request.", gaps: [] };
    },
    refineProposal: async () => {
      refineCalls += 1;
      return proposal("unnecessary-expansion");
    },
  });

  assert.equal(prepared.coder.output.proposal.proposalId, "small-fix");
  assert.equal(refineCalls, 0);
});

test("self-review stops after two refinements when every replacement still has gaps", async () => {
  let reviewCalls = 0;
  let refineCalls = 0;
  await assert.rejects(
    () => runRufloPreparationAgents({
      session: { ...session, task: "Implement the full requested behavior." },
      createProposal: async () => proposal("draft-0"),
      reviewProposal: async () => {
        reviewCalls += 1;
        return {
          status: "fail",
          summary: `Draft ${reviewCalls} remains incomplete.`,
          gaps: ["Connect the requested behavior to its existing integration."],
        };
      },
      refineProposal: async ({ attempt }) => {
        refineCalls += 1;
        return proposal(`draft-${attempt}`);
      },
    }),
    /after 2 refinement attempts/,
  );

  assert.equal(reviewCalls, 3, "initial draft and both refined drafts receive review");
  assert.equal(refineCalls, 2, "no third refinement is generated");
});

test("late provider failure preserves completed work and never crosses the Git approval boundary", async () => {
  const workspace = new Map([["src/completed.ts", "export const completed = true;\n"]]);
  const activity = [];
  let applyCalls = 0;
  let commitCalls = 0;
  let pushCalls = 0;

  await assert.rejects(
    () => runRufloPreparationAgents({
      session: {
        ...session,
        observations: [{
          id: "observation-1",
          tool: "read_file",
          status: "completed",
          summary: "Read the completed workspace change.",
          result: { path: "src/completed.ts" },
        }],
        events: [{
          id: "event-1",
          type: "tool_completed",
          message: "Completed read_file for src/completed.ts.",
          iteration: 1,
          timestamp: new Date(0).toISOString(),
        }],
      },
      onStart: (start) => activity.push(`${start.role}:started`),
      onExecution: (execution) => activity.push(`${execution.role}:${execution.status}`),
      createProposal: async () => {
        workspace.set("src/completed.ts", "export const completed = true;\n");
        throw new Error("Gemini provider failed after planning: HTTP 503 — overloaded");
      },
    }),
    /Gemini provider failed after planning: HTTP 503/,
  );

  assert.deepEqual(activity, ["planner:started", "planner:completed", "coder:started", "coder:failed"]);
  assert.equal(workspace.get("src/completed.ts"), "export const completed = true;\n");
  assert.equal(applyCalls, 0);
  assert.equal(commitCalls, 0);
  assert.equal(pushCalls, 0);
});

test("Reviewer consumes the Coder proposal and Validator consumes the applied result", async () => {
  const coder = {
    executionId: "coder-1",
    role: "coder",
    status: "completed",
    iteration: 1,
    attempts: 1,
    input: { sourceExecutionIds: ["planner-1"], summary: "coder" },
    output: { proposal: proposal(), sourceRole: "coder", sourceExecutionId: "planner-1" },
    startedAt: new Date(0).toISOString(),
    completedAt: new Date(0).toISOString(),
  };
  const appliedResult = { status: "applied", proposalId: "proposal-1", files: ["src/example.ts"] };
  let reviewerInput;
  let validatorInput;
  const result = await runRufloPostApproval({
    proposal: proposal(),
    proposalAgent: coder,
    agentExecutions: [coder],
    appliedResult,
    recoveryAttempts: 0,
    reviewer: async (currentProposal, proposalAgent) => {
      reviewerInput = { currentProposal, proposalAgent };
      return { status: "pass", summary: "Reviewer passed." };
    },
    validator: async (currentProposal, currentAppliedResult, reviewerExecution) => {
      validatorInput = { currentProposal, currentAppliedResult, reviewerExecution };
      return { status: "pass", summary: "Validator passed." };
    },
    rollback: async () => {},
    createFixProposal: async () => proposal("unexpected-fix"),
  });

  assert.equal(result.status, "completed");
  assert.equal(reviewerInput.currentProposal.proposalId, "proposal-1");
  assert.equal(reviewerInput.proposalAgent.executionId, coder.executionId);
  assert.equal(validatorInput.currentAppliedResult, appliedResult);
  assert.equal(validatorInput.reviewerExecution.role, "reviewer");
  assert.deepEqual(result.agentExecutions.map((execution) => execution.role), ["coder", "reviewer", "validator"]);
});

test("pre-approval gates execute Reviewer and Validator before exposing approval", async () => {
  const prepared = await runRufloPreparationAgents({
    session,
    createProposal: async () => proposal(),
  });
  const roles = [];
  const result = await runRufloPreApproval({
    proposal: prepared.coder.output.proposal,
    boundedPaths: ["src/example.ts"],
    proposalAgent: prepared.coder,
    agentExecutions: prepared.executions,
    reviewer: async (currentProposal, proposalAgent) => {
      assert.equal(currentProposal.proposalId, "proposal-1");
      assert.equal(proposalAgent.executionId, prepared.coder.executionId);
      return { status: "pass", summary: "Reviewer passed before approval." };
    },
    validator: async (currentProposal, reviewerExecution) => {
      assert.equal(currentProposal.proposalId, "proposal-1");
      assert.equal(reviewerExecution.role, "reviewer");
      return { status: "pass", summary: "Static proposal checks passed." };
    },
    createFixProposal: async () => {
      throw new Error("Fixer must not run after a passing validation.");
    },
    onAgent: (execution) => roles.push(execution.role),
  });

  assert.equal(result.status, "waiting_approval");
  assert.equal(result.approvalRequired, true);
  assert.deepEqual(roles, ["reviewer", "validator"]);
  assert.equal(result.review.status, "pass");
  assert.equal(result.validation.status, "pass");
  assert.equal(result.agentExecutions.at(-1).role, "validator");
});

test("pre-approval Fixer recovery is bounded and re-runs Reviewer and Validator", async () => {
  const prepared = await runRufloPreparationAgents({
    session,
    createProposal: async () => proposal(),
  });
  const roles = [];
  let validationCalls = 0;
  let fixCalls = 0;
  const result = await runRufloPreApproval({
    proposal: prepared.coder.output.proposal,
    boundedPaths: ["src/example.ts"],
    proposalAgent: prepared.coder,
    agentExecutions: prepared.executions,
    reviewer: async () => ({ status: "pass", summary: "Reviewer passed." }),
    validator: async () => {
      validationCalls += 1;
      return validationCalls === 1
        ? { status: "fail", summary: "Proposal shape needs one bounded correction." }
        : { status: "pass", summary: "Replacement proposal passed." };
    },
    createFixProposal: async (diagnosis, attempt, validationOutput) => {
      fixCalls += 1;
      assert.equal(diagnosis, "Proposal shape needs one bounded correction.");
      assert.equal(attempt, 1);
      assert.equal(validationOutput.validation.status, "fail");
      return proposal("fix-1");
    },
    onAgent: (execution) => roles.push(execution.role),
  });

  assert.equal(result.status, "waiting_approval");
  assert.equal(result.recoveryAttempts, 1);
  assert.equal(fixCalls, 1);
  assert.deepEqual(roles, ["reviewer", "validator", "fixer", "reviewer", "validator"]);
  assert.equal(result.proposal.proposalId, "fix-1");
  assert.equal(result.proposalAgent.role, "fixer");
});

test("Fixer is invoked only after a validation failure", async () => {
  let fixCalls = 0;
  const result = await runRufloPostApproval({
    proposal: proposal(),
    proposalAgent: {
      executionId: "coder-1",
      role: "coder",
      status: "completed",
      iteration: 1,
      attempts: 1,
      input: { sourceExecutionIds: ["planner-1"], summary: "coder" },
      output: { proposal: proposal(), sourceRole: "coder", sourceExecutionId: "planner-1" },
      startedAt: new Date(0).toISOString(),
      completedAt: new Date(0).toISOString(),
    },
    appliedResult: { status: "applied" },
    recoveryAttempts: 0,
    reviewer: async () => ({ status: "pass", summary: "Reviewer passed." }),
    validator: async () => ({ status: "fail", summary: "Typecheck failed." }),
    rollback: async () => {},
    createFixProposal: async (diagnosis, attempt, validationOutput) => {
      fixCalls += 1;
      assert.equal(diagnosis, "Typecheck failed.");
      assert.equal(attempt, 1);
      assert.equal(validationOutput.validation.status, "fail");
      return proposal("fix-1");
    },
  });

  assert.equal(result.status, "waiting_approval");
  assert.equal(fixCalls, 1);
  assert.equal(result.proposalAgent.role, "fixer");
  assert.equal(result.proposalAgent.input.sourceExecutionIds[0], result.agentExecutions.find((execution) => execution.role === "validator").executionId);
});

test("Reviewer failure stops safely without invoking the Fixer", async () => {
  let fixCalls = 0;
  const result = await runRufloPostApproval({
    proposal: proposal(),
    appliedResult: { status: "applied" },
    recoveryAttempts: 0,
    reviewer: async () => ({ status: "fail", summary: "Unsafe scope." }),
    validator: async () => ({ status: "pass", summary: "Should not run." }),
    rollback: async () => {},
    createFixProposal: async () => {
      fixCalls += 1;
      return proposal("unexpected-fix");
    },
  });

  assert.equal(result.status, "failed");
  assert.equal(result.phase, "failed");
  assert.equal(fixCalls, 0);
  assert.deepEqual(result.agentExecutions.map((execution) => execution.role), ["reviewer"]);
});

test("Sequential coordinator stops after the bounded total iterations", async () => {
  const coordinator = new RufloSequentialCoordinator({
    limits: { maxTotalIterations: 2, maxRetries: 1 },
  });
  const first = await coordinator.run("planner", [], "first", async () => "done");
  const second = await coordinator.run("coder", [first.executionId], "second", async () => "done");

  assert.equal(first.status, "completed");
  assert.equal(second.status, "completed");
  await assert.rejects(
    coordinator.run("reviewer", [second.executionId], "third", async () => "never"),
    /total agent iteration limit/,
  );
  assert.equal(coordinator.snapshot.length, 2);
});

test("Agent classes preserve structured outputs between explicit stages", async () => {
  const coder = {
    executionId: "coder-1",
    role: "coder",
    status: "completed",
    iteration: 1,
    attempts: 1,
    input: { sourceExecutionIds: ["planner-1"], summary: "coder" },
    output: { proposal: proposal(), sourceRole: "coder", sourceExecutionId: "planner-1" },
    startedAt: new Date(0).toISOString(),
    completedAt: new Date(0).toISOString(),
  };
  const reviewer = await new RufloReviewerAgent().run({
    proposalAgent: coder,
    proposal: coder.output.proposal,
    boundedPaths: ["src/example.ts"],
    review: async (currentProposal, proposalAgent) => ({
      status: currentProposal === proposalAgent.output.proposal ? "pass" : "fail",
      summary: "structured",
    }),
  });
  const reviewerExecution = {
    executionId: "reviewer-1",
    role: "reviewer",
    status: "completed",
    iteration: 2,
    attempts: 1,
    input: { sourceExecutionIds: [coder.executionId], summary: "reviewer" },
    output: reviewer,
    startedAt: new Date(0).toISOString(),
    completedAt: new Date(0).toISOString(),
  };
  const appliedResult = { status: "applied" };
  const validator = await new RufloValidatorAgent().run({
    reviewerExecution,
    proposal: coder.output.proposal,
    appliedResult,
    validate: async (currentProposal, currentAppliedResult, currentReviewer) => ({
      status: currentProposal === coder.output.proposal && currentAppliedResult === appliedResult && currentReviewer === reviewerExecution
        ? "pass"
        : "fail",
      summary: "structured",
    }),
  });

  assert.equal(reviewer.proposalAgentExecutionId, coder.executionId);
  assert.equal(validator.reviewerExecutionId, reviewerExecution.executionId);
  assert.equal(validator.appliedResult, appliedResult);
  assert.equal(validator.validation.status, "pass");
});