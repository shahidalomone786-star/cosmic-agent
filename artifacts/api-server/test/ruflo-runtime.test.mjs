import test from "node:test";
import assert from "node:assert/strict";
import { getRufloInspectionScope, runRufloSession } from "../test-dist/ruflo-runtime.cjs";

function provider(id = "gemini") {
  return {
    id,
    chat: async () => ({ id: "test", model: "test", provider: id, content: "{}" }),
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

function planner(decisions) {
  let index = 0;
  return {
    createPlan: async () => plan(),
    decide: async () => decisions[Math.min(index++, decisions.length - 1)],
  };
}

function tools(log, failure) {
  return {
    execute: async (request) => {
      log.push(request.name);
      if (failure) throw failure;
      if (request.name === "inspect_repository") {
        return { name: request.name, summary: "inspected", data: { files: ["src/App.tsx"] }, files: ["src/App.tsx"] };
      }
      if (request.name === "read_file") {
        return { name: request.name, summary: "read", data: { path: request.input.path, content: "const app = true;" }, files: [request.input.path] };
      }
      return { name: request.name, summary: "searched", data: [{ path: "src/App.tsx", line: 1, context: "app" }], files: ["src/App.tsx"] };
    },
  };
}

const repository = { id: "1", owner: "owner", name: "repo", branch: "main", defaultBranch: "main", webUrl: "https://github.com/owner/repo" };

test("proposal scope includes later bounded reads without allowing unrelated files", () => {
  const scope = getRufloInspectionScope({
    selectedFiles: ["index.html", "style.css"],
    discoveredFiles: ["style.css", "script.js"],
  });
  assert.deepEqual(scope, ["index.html", "style.css", "script.js"]);
  assert.equal(scope.includes("uninspected.js"), false);
});

test("proposal scope tolerates an omitted discovered-files list without widening inspection", () => {
  assert.deepEqual(
    getRufloInspectionScope({ selectedFiles: ["index.html"] }),
    ["index.html"],
  );
  assert.deepEqual(
    getRufloInspectionScope({ discoveredFiles: ["script.js"] }),
    ["script.js"],
  );
});

test("answers the exact repository visibility question without creating a proposal", async () => {
  const calls = [];
  const session = await runRufloSession({
    task: "Can you see my repo and file's code",
    model: "test",
    provider: provider(),
    repository,
    planner: planner([
      { action: "prepare_proposal", reasoning: "incorrectly suggested proposal preparation" },
    ]),
    tools: tools(calls),
  });

  assert.equal(session.intent, "informational");
  assert.equal(session.status, "completed");
  assert.equal(session.proposalReady, false);
  assert.deepEqual(calls, ["inspect_repository", "read_file"]);
  assert.match(session.informationalResult.summary, /No change proposal was created/);
  assert.match(session.informationalResult.context, /const app = true/);
  assert.ok(session.events.some((event) => event.type === "completed"));
});

test("does not read stale client file pins before current inspection results", async () => {
  const calls = [];
  const session = await runRufloSession({
    task: "Can you see my repo and file's code",
    model: "test",
    provider: provider(),
    repository,
    selectedFiles: ["index.html", "style.css", "index.htm"],
    planner: planner([{ action: "prepare_proposal", reasoning: "proposal must be rejected for informational work" }]),
    tools: {
      execute: async (request) => {
        calls.push(request.name === "read_file" ? `${request.name}:${request.input.path}` : request.name);
        if (request.name === "inspect_repository") {
          return {
            name: request.name,
            summary: "inspected current repository",
            data: { files: ["src/App.tsx"] },
            files: ["src/App.tsx"],
          };
        }
        if (request.name === "read_file" && request.input.path !== "src/App.tsx") {
          throw new Error(`unexpected unverified path: ${request.input.path}`);
        }
        return {
          name: request.name,
          summary: "read current repository file",
          data: { path: "src/App.tsx", content: "export const App = true;" },
          files: ["src/App.tsx"],
        };
      },
    },
  });

  assert.equal(session.status, "completed");
  assert.deepEqual(calls, ["inspect_repository", "read_file:src/App.tsx"]);
  assert.deepEqual(session.informationalResult.files, ["src/App.tsx"]);
  assert.doesNotMatch(session.informationalResult.context, /index\.html|style\.css|index\.htm/);
});

test("returns to the planner after each tool and reaches proposal-ready state", async () => {
  const calls = [];
  const session = await runRufloSession({
    task: "Fix the app",
    model: "test",
    provider: provider(),
    repository,
    planner: planner([
      { action: "inspect_repository", reasoning: "start" },
      { action: "read_file", reasoning: "read evidence", input: { path: "src/App.tsx" } },
      { action: "prepare_proposal", reasoning: "enough evidence" },
    ]),
    tools: tools(calls),
  });

  assert.equal(session.status, "proposal_ready");
  assert.equal(session.proposalReady, true);
  assert.deepEqual(calls, ["inspect_repository", "read_file"]);
  assert.equal(session.observations.length, 2);
  assert.ok(session.events.some((event) => event.type === "decision"));
});

test("reads every existing file named in the implementation plan before proposal-ready", async () => {
  const calls = [];
  const session = await runRufloSession({
    task: "Fix the app",
    model: "test",
    provider: provider(),
    repository,
    planner: {
      createPlan: async () => ({
        ...plan(),
        affectedFiles: [{
          path: "src/App.tsx",
          operation: "edit",
          reason: "This file contains the requested behavior.",
        }],
      }),
      decide: async () => ({ action: "prepare_proposal", reasoning: "The plan is ready." }),
    },
    tools: tools(calls),
  });

  assert.equal(session.status, "proposal_ready");
  assert.deepEqual(calls, ["inspect_repository", "read_file"]);
  assert.ok(session.observations.some((item) =>
    item.tool === "read_file" &&
    item.status === "completed" &&
    item.result?.path === "src/App.tsx",
  ));
});

test("reads all planned existing files without a new LLM decision for each required read", async () => {
  const calls = [];
  let decisionCalls = 0;
  const session = await runRufloSession({
    task: "Update the shared form and its validation helper.",
    model: "test",
    provider: provider(),
    repository,
    planner: {
      createPlan: async () => ({
        ...plan(),
        affectedFiles: ["src/App.tsx", "src/form-validation.ts"].map((path) => ({
          path,
          operation: "edit",
          reason: `This inspected file participates in the requested behavior: ${path}.`,
        })),
      }),
      decide: async () => {
        decisionCalls += 1;
        return { action: "prepare_proposal", reasoning: "The bounded plan is ready." };
      },
    },
    tools: {
      execute: async (request) => {
        calls.push(request.name === "read_file" ? `${request.name}:${request.input.path}` : request.name);
        if (request.name === "inspect_repository") {
          return {
            name: request.name,
            summary: "inspected",
            data: { files: ["src/App.tsx", "src/form-validation.ts"] },
            files: ["src/App.tsx", "src/form-validation.ts"],
          };
        }
        return {
          name: request.name,
          summary: "read",
          data: { path: request.input.path, content: `export const path = "${request.input.path}";` },
          files: [request.input.path],
        };
      },
    },
  });

  assert.equal(session.status, "proposal_ready");
  assert.deepEqual(calls, [
    "inspect_repository",
    "read_file:src/App.tsx",
    "read_file:src/form-validation.ts",
  ]);
  assert.equal(decisionCalls, 1);
});

test("fails closed when a server-required planned-file read fails", async () => {
  const calls = [];
  const session = await runRufloSession({
    task: "Fix the app.",
    model: "test",
    provider: provider(),
    repository,
    planner: {
      createPlan: async () => ({
        ...plan(),
        affectedFiles: ["src/App.tsx", "src/form-validation.ts"].map((path) => ({
          path,
          operation: "edit",
          reason: `This inspected file participates in the requested behavior: ${path}.`,
        })),
      }),
      decide: async () => ({ action: "prepare_proposal", reasoning: "The bounded plan is ready." }),
    },
    tools: {
      execute: async (request) => {
        calls.push(request.name === "read_file" ? `${request.name}:${request.input.path}` : request.name);
        if (request.name === "inspect_repository") {
          return {
            name: request.name,
            summary: "inspected",
            data: { files: ["src/App.tsx", "src/form-validation.ts"] },
            files: ["src/App.tsx", "src/form-validation.ts"],
          };
        }
        if (request.input.path === "src/form-validation.ts") throw new Error("The planned file could not be read.");
        return {
          name: request.name,
          summary: "read",
          data: { path: request.input.path, content: "export const app = true;" },
          files: [request.input.path],
        };
      },
    },
  });

  assert.equal(session.status, "failed");
  assert.equal(session.error.code, "tool_failure");
  assert.equal(session.proposalReady, false);
  assert.deepEqual(calls, [
    "inspect_repository",
    "read_file:src/App.tsx",
    "read_file:src/form-validation.ts",
  ]);
});

test("stops at the iteration limit instead of looping forever", async () => {
  const calls = [];
  const session = await runRufloSession({
    task: "Fix the app",
    model: "test",
    provider: provider(),
    repository,
    planner: planner([{ action: "search_repository", reasoning: "keep inspecting", input: { query: "app" } }]),
    tools: tools(calls),
    limits: { maxIterations: 2, maxToolCalls: 10 },
  });

  assert.equal(session.status, "limit_reached");
  assert.equal(session.error.code, "iteration_limit");
  assert.equal(session.iteration, 2);
});

test("stops before exceeding the tool-call limit", async () => {
  const calls = [];
  const session = await runRufloSession({
    task: "Fix the app",
    model: "test",
    provider: provider(),
    repository,
    planner: planner([
      { action: "read_file", reasoning: "read", input: { path: "src/App.tsx" } },
      { action: "search_repository", reasoning: "search", input: { query: "app" } },
      { action: "search_repository", reasoning: "search again", input: { query: "app" } },
    ]),
    tools: tools(calls),
    limits: { maxToolCalls: 2, maxIterations: 4 },
  });

  assert.equal(session.status, "limit_reached");
  assert.equal(session.error.code, "tool_call_limit");
  assert.equal(session.toolCalls, 2);
  assert.equal(calls.length, 2);
});

test("fails closed when inspection returns no readable context", async () => {
  const session = await runRufloSession({
    task: "Fix the app",
    model: "test",
    provider: provider(),
    repository,
    planner: planner([
      { action: "inspect_repository", reasoning: "start" },
      { action: "prepare_proposal", reasoning: "finish" },
    ]),
    tools: {
      execute: async () => ({ name: "inspect_repository", summary: "empty", data: {}, files: [] }),
    },
  });

  assert.equal(session.status, "failed");
  assert.equal(session.error.code, "empty_context");
  assert.equal(session.proposalReady, false);
});

test("treats an explicitly empty workspace as valid evidence for a creation task", async () => {
  const calls = [];
  const session = await runRufloSession({
    task: "Create a premium website with working buttons",
    model: "test",
    provider: provider(),
    workspace: { userId: "user", projectId: "empty-project" },
    planner: planner([
      { action: "inspect_repository", reasoning: "start" },
      { action: "prepare_proposal", reasoning: "empty workspace is a valid creation starting point" },
    ]),
    tools: {
      execute: async (request) => {
        calls.push(request.name);
        return {
          name: "inspect_repository",
          summary: "Inspected an empty workspace.",
          data: { structure: [], entryPoints: [], context: "PROJECT STRUCTURE\n(empty workspace)" },
          files: [],
        };
      },
    },
  });

  assert.equal(session.status, "proposal_ready");
  assert.equal(session.proposalReady, true);
  assert.equal(session.contextState, "empty_workspace");
  assert.deepEqual(calls, ["inspect_repository"]);
});

test("still fails clearly when a modification task has no workspace to modify", async () => {
  const session = await runRufloSession({
    task: "Fix the bug in the payment module",
    model: "test",
    provider: provider(),
    workspace: { userId: "user", projectId: "empty-payment-project" },
    planner: planner([{ action: "inspect_repository", reasoning: "start" }]),
    tools: {
      execute: async () => ({
        name: "inspect_repository",
        summary: "Inspected an empty workspace.",
        data: { structure: [], entryPoints: [], context: "PROJECT STRUCTURE\n(empty workspace)" },
        files: [],
      }),
    },
  });

  assert.equal(session.status, "failed");
  assert.equal(session.error.code, "empty_context");
  assert.match(session.error.message, /no readable repository or workspace files/i);
});

test("performs the first bounded inspection before asking the planner for a decision", async () => {
  const order = [];
  let decisionCalls = 0;
  const session = await runRufloSession({
    task: "Fix the app",
    model: "test",
    provider: {
      ...provider(),
      chat: async () => { throw new Error("provider unavailable"); },
    },
    repository,
    planner: {
      createPlan: async () => plan(),
      decide: async () => {
        decisionCalls += 1;
        order.push("decision");
        return { action: "prepare_proposal", reasoning: "inspection is complete" };
      },
    },
    tools: {
      execute: async (request) => {
        order.push(request.name);
        return { name: request.name, summary: "inspected", data: { files: ["src/App.tsx"] }, files: ["src/App.tsx"] };
      },
    },
  });

  assert.equal(session.status, "proposal_ready");
  assert.equal(decisionCalls, 1);
  assert.deepEqual(order, ["inspect_repository", "decision"]);
});

test("answers an informational question honestly when the workspace is empty", async () => {
  const calls = [];
  const session = await runRufloSession({
    task: "Can you see my GitHub repo and files code",
    model: "test",
    provider: provider(),
    workspace: { userId: "user", projectId: "empty-informational-project" },
    planner: planner([{ action: "inspect_repository", reasoning: "start" }]),
    tools: {
      execute: async (request) => {
        calls.push(request.name);
        return {
          name: "inspect_repository",
          summary: "Inspected an empty workspace.",
          data: { structure: [], entryPoints: [], context: "PROJECT STRUCTURE\n(empty workspace)" },
          files: [],
        };
      },
    },
  });

  assert.equal(session.intent, "informational");
  assert.equal(session.status, "completed");
  assert.equal(session.proposalReady, false);
  assert.deepEqual(calls, ["inspect_repository"]);
  assert.match(session.informationalResult.summary, /No change proposal was created/);
  assert.match(session.informationalResult.summary, /identified 0 bounded file/);
});

test("stops when the bounded runtime window expires", async () => {
  let time = 0;
  const session = await runRufloSession({
    task: "Fix the app",
    model: "test",
    provider: provider(),
    repository,
    planner: planner([{ action: "inspect_repository", reasoning: "start" }]),
    tools: tools([]),
    limits: { maxRuntimeMs: 1, maxIterations: 10 },
    now: () => {
      time += 2;
      return time;
    },
  });

  assert.equal(session.status, "limit_reached");
  assert.equal(session.error.code, "runtime_limit");
});

test("retries a recoverable tool failure within the retry bound and preserves the real error", async () => {
  let attempts = 0;
  const session = await runRufloSession({
    task: "Fix the app",
    model: "test",
    provider: provider("gemini"),
    fallbackProviders: [provider("groq")],
    repository,
    planner: planner([{ action: "inspect_repository", reasoning: "start" }]),
    tools: {
      execute: async () => {
        attempts += 1;
        const error = new Error("GitHub temporarily unavailable");
        error.retryable = true;
        throw error;
      },
    },
    limits: { maxIterations: 2, maxToolCalls: 4, maxRetries: 1 },
  });

  assert.equal(session.status, "failed");
  assert.equal(session.error.code, "tool_failure");
  assert.match(session.error.message, /GitHub temporarily unavailable/);
  assert.equal(attempts, 2);
  assert.equal(session.retries, 1);
});

test("fails provider planning without hiding the provider error", async () => {
  const failing = {
    ...provider("gemini"),
    chat: async () => {
      const error = new Error("provider quota exhausted");
      error.retryable = true;
      throw error;
    },
  };
  const fallback = {
    ...provider("groq"),
    chat: async () => {
      const error = new Error("fallback unavailable");
      error.retryable = false;
      throw error;
    },
  };
  const session = await runRufloSession({
    task: "Fix the app",
    model: "test",
    provider: failing,
    fallbackProviders: [fallback],
    repository,
    limits: { maxRetries: 1 },
    tools: {
      execute: async () => ({
        name: "inspect_repository",
        summary: "inspected",
        data: { context: "PROJECT STRUCTURE\nFILE src/App.tsx" },
        files: ["src/App.tsx"],
      }),
    },
  });

  assert.equal(session.status, "failed");
  assert.equal(session.error.code, "planner_failure");
  assert.match(session.error.message, /fallback unavailable/);
  assert.equal(session.providerAttempts.length, 2);
});

test("publishes a terminal planner failure snapshot", async () => {
  const snapshots = [];
  const session = await runRufloSession({
    task: "Fix the app",
    model: "test",
    provider: {
      ...provider("gemini"),
      chat: async () => {
        throw new Error("provider unavailable");
      },
    },
    repository,
    limits: { maxRetries: 0 },
    tools: {
      execute: async () => ({
        name: "inspect_repository",
        summary: "inspected",
        data: { context: "PROJECT STRUCTURE\nFILE src/App.tsx" },
        files: ["src/App.tsx"],
      }),
    },
    onUpdate: (snapshot) => snapshots.push(snapshot),
  });

  assert.equal(session.status, "failed");
  assert.equal(snapshots.at(-1).status, "failed");
  assert.equal(snapshots.at(-1).error.code, "planner_failure");
  assert.ok(snapshots.at(-1).events.some((event) => event.type === "failed"));
});
