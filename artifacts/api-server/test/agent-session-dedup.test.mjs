import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

execFileSync("pnpm", [
  "exec", "esbuild", "src/ai/agent-session-dedup.ts",
  "--bundle", "--platform=node", "--format=esm",
  "--external:pino", "--external:pino-pretty",
  "--outfile=test-dist/agent-session-dedup.mjs",
], { cwd: process.cwd(), stdio: "ignore" });

const { AgentSessionDeduplicator, createAgentSessionFingerprint } = await import("../test-dist/agent-session-dedup.mjs");

const input = (projectId) => ({
  task: "Update the selected file",
  model: "test-model",
  ownerId: "user-1",
  repository: { id: "repo-1", owner: "owner", name: "repo", branch: "main", defaultBranch: "main", webUrl: "https://example.test/repo" },
  paths: ["src/example.ts"],
  workspace: { userId: "user-1", projectId },
});

const session = (id, workspace) => ({ id, workspace });

test("deduplicates concurrent identical Normal Agent requests", async () => {
  const deduplicator = new AgentSessionDeduplicator();
  let executions = 0;
  const execute = async () => {
    executions += 1;
    await new Promise((resolve) => setTimeout(resolve, 15));
    return session("session-one", input("project-a").workspace);
  };

  const request = input("project-a");
  const [first, second] = await Promise.all([
    deduplicator.run(request, execute),
    deduplicator.run({ ...request, task: ` ${request.task} ` }, execute),
  ]);

  assert.equal(executions, 1);
  assert.strictEqual(first, second);
  assert.equal(first.workspace.projectId, "project-a");
});

test("does not deduplicate identical tasks across projects", async () => {
  const deduplicator = new AgentSessionDeduplicator();
  let executions = 0;
  const executeFor = (request, id) => async () => {
    executions += 1;
    await new Promise((resolve) => setTimeout(resolve, 15));
    return session(id, request.workspace);
  };

  const projectA = input("project-a");
  const projectB = input("project-b");
  const [first, second] = await Promise.all([
    deduplicator.run(projectA, executeFor(projectA, "session-a")),
    deduplicator.run(projectB, executeFor(projectB, "session-b")),
  ]);

  assert.equal(executions, 2);
  assert.notEqual(createAgentSessionFingerprint(projectA), createAgentSessionFingerprint(projectB));
  assert.equal(first.workspace.projectId, "project-a");
  assert.equal(second.workspace.projectId, "project-b");
  assert.notStrictEqual(first, second);
});

test("retrieves a proposal after three simulated provider failures and a late success", async () => {
  const deduplicator = new AgentSessionDeduplicator();
  const request = input("project-a");
  let completeBackground;
  let executions = 0;
  let providerAttempts = 0;
  const providerFailures = [];

  const started = deduplicator.start(request, async (onSessionReady) => {
    executions += 1;
    const current = { id: "session-running", status: "running", proposal: undefined };
    onSessionReady(current);
    for (const code of ["rate_limited", "temporary_failure", "timeout"]) {
      try {
        await Promise.reject(Object.assign(new Error(`simulated ${code}`), { code }));
      } catch (error) {
        providerAttempts += 1;
        providerFailures.push(error.code);
      }
    }
    providerAttempts += 1;
    await new Promise((resolve) => { completeBackground = resolve; });
    current.status = "waiting_approval";
    current.proposal = { proposalId: "proposal-ready" };
    return current;
  });

  assert.equal(started.session.id, "session-running");
  assert.equal(started.session.status, "running");

  const duplicate = deduplicator.start(request, async () => {
    throw new Error("an identical active request must not start again");
  });
  assert.strictEqual(duplicate.session, started.session);
  assert.strictEqual(duplicate.promise, started.promise);
  assert.equal(executions, 1);

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(providerAttempts, 4);
  assert.deepEqual(providerFailures, ["rate_limited", "temporary_failure", "timeout"]);
  completeBackground();
  const completed = await started.promise;
  assert.strictEqual(completed, started.session);
  assert.equal(completed.status, "waiting_approval");
  assert.equal(completed.proposal.proposalId, "proposal-ready");
});