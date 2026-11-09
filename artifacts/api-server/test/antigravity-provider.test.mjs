import assert from "node:assert/strict";
import test from "node:test";
import { AntigravityProvider, ANTIGRAVITY_PROJECT_INSTRUCTIONS, ANTIGRAVITY_PROJECT_TOOLS, ANTIGRAVITY_TOOLS } from "../test-dist/antigravity-provider.mjs";

function fakeKeyManager() {
  return {
    getStatus: () => ({ configured: 1, available: 1, loadedKeyCount: 1, usableKeyCount: 1 }),
    acquire: () => ({ id: "test-key", secret: "test-secret" }),
    markSuccess: () => undefined,
    markFailure: () => undefined,
    markRateLimited: () => undefined,
  };
}

function response(body) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

test("resends every project tool on every continuation with bridge instructions", async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  let postCount = 0;
  globalThis.fetch = async (_input, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    requests.push({ method: init.method, body });
    if (init.method === "GET") return response({ id: "interaction-1", status: "completed", output_text: "done" });
    postCount += 1;
    if (postCount === 1) {
      return response({
        id: "interaction-1",
        status: "in_progress",
        steps: [{ id: "list-1", type: "function_call", name: "list_project_files", arguments: { directory: "" } }],
      });
    }
    return response({
      id: `interaction-${postCount}`,
      status: "completed",
      steps: [{ id: "read-1", type: "function_call", name: "read_project_file", arguments: { path: "index.html" } }],
      output_text: "done",
    });
  };
  try {
    const provider = new AntigravityProvider([], fakeKeyManager());
    const calls = [];
    const result = await provider.runInteraction({
       input: "Inspect the existing website.",
      onFunctionCall: async (call) => {
        calls.push(call.name);
        return call.name === "list_project_files"
          ? { ok: true, files: [{ path: "index.html", type: "file" }] }
          : { ok: true, path: "index.html", content: "<html />" };
      },
    });
    assert.equal(result.status, "completed");
    assert.deepEqual(calls, ["list_project_files", "read_project_file"]);
    assert.equal(requests.length, 3);
    const expectedTools = [
      ...ANTIGRAVITY_TOOLS.map((tool) => tool.type),
      ...ANTIGRAVITY_PROJECT_TOOLS.map((tool) => tool.name),
    ];
    assert.deepEqual(requests[0].body.tools.map((tool) => tool.type === "function" ? tool.name : tool.type), expectedTools);
    assert.deepEqual(requests[1].body.tools.map((tool) => tool.type === "function" ? tool.name : tool.type), expectedTools);
    assert.match(requests[0].body.input, /code_execution sandbox is isolated/);
    assert.equal(requests[1].body.previous_interaction_id, "interaction-1");
    assert.deepEqual(requests[1].body.input.map((item) => item.type), ["text", "function_result"]);
    assert.match(requests[1].body.input[0].text, /read_project_file/);
    assert.deepEqual(requests[2].body.tools.map((tool) => tool.type === "function" ? tool.name : tool.type), expectedTools);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("stops after a corrective instruction fails to break an identical tool loop", async () => {
  const originalFetch = globalThis.fetch;
  let postCount = 0;
  let cancelCount = 0;
  globalThis.fetch = async (_input, init = {}) => {
    if (init.method === "GET") return response({ id: "interaction-1", status: "completed" });
    if (!init.body) {
      cancelCount += 1;
      return response({ id: "interaction-1", status: "cancelled" });
    }
    postCount += 1;
    const isList = postCount === 1 || postCount === 3 || postCount === 5 || postCount === 6;
    return response({
      id: `interaction-${postCount}`,
      status: "in_progress",
      steps: [{
        id: `${isList ? "list" : "read"}-${postCount}`,
        type: "function_call",
        name: isList ? "list_project_files" : "read_project_file",
        arguments: isList && postCount !== 1 && postCount !== 3 ? { directory: "" } : isList ? {} : { path: "index.html" },
      }],
    });
  };
  try {
    const provider = new AntigravityProvider([], fakeKeyManager());
    await assert.rejects(
      provider.runInteraction({
        input: "Update the existing website.",
        onFunctionCall: async (call) => call.name === "list_project_files"
          ? { ok: true, files: [{ path: "index.html", type: "file" }] }
          : { ok: false, error: "The requested file was not found." },
      }),
      (error) => error?.code === "loop_detected" && /identical list_project_files/.test(error.message),
    );
    assert.equal(postCount, 5);
    assert.equal(cancelCount, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("stops a non-repeating runaway interaction at the hard step limit", async () => {
  const originalFetch = globalThis.fetch;
  const originalMaxSteps = process.env.ANTIGRAVITY_MAX_STEPS;
  process.env.ANTIGRAVITY_MAX_STEPS = "10";
  let postCount = 0;
  globalThis.fetch = async (_input, init = {}) => {
    if (init.method === "POST" && !init.body) return response({ id: "interaction-1", status: "cancelled" });
    if (init.method === "POST") {
      postCount += 1;
      return response({
        id: `interaction-${postCount}`,
        status: "in_progress",
        steps: [{
          id: `read-${postCount}`,
          type: "function_call",
          name: "read_project_file",
          arguments: { path: `file-${postCount}.txt` },
        }],
      });
    }
    return response({ id: "interaction-1", status: "in_progress" });
  };
  try {
    const provider = new AntigravityProvider([], fakeKeyManager());
    await assert.rejects(
      provider.runInteraction({
        input: "Keep inspecting without finishing.",
        onFunctionCall: async () => ({ ok: true, path: "file.txt", content: "content" }),
      }),
      (error) => error?.code === "step_limit" && /hard limit of 10 provider steps/.test(error.message),
    );
    assert.equal(postCount, 11);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalMaxSteps === undefined) delete process.env.ANTIGRAVITY_MAX_STEPS;
    else process.env.ANTIGRAVITY_MAX_STEPS = originalMaxSteps;
  }
});

test("polling and status-omitting responses do not consume the provider step budget", async () => {
  const originalFetch = globalThis.fetch;
  const originalSetTimeout = globalThis.setTimeout;
  const originalMaxSteps = process.env.ANTIGRAVITY_MAX_STEPS;
  process.env.ANTIGRAVITY_MAX_STEPS = "2";
  let polls = 0;
  globalThis.setTimeout = (callback) => {
    callback();
    return 0;
  };
  globalThis.fetch = async (_input, init = {}) => {
    if (init.method === "POST" && !init.body) return response({ id: "polling-1", status: "cancelled" });
    if (init.method === "POST") return response({
      id: "polling-1",
      status: "in_progress",
      steps: [{ id: "stable-step", type: "model_output", content: "Still working." }],
    });
    polls += 1;
    if (polls === 1 || polls === 3) return response({ id: "polling-1", steps: [{ id: "stable-step", type: "model_output", content: "Still working." }] });
    if (polls < 6) return response({ id: "polling-1", status: "in_progress", steps: [{ id: "stable-step", type: "model_output", content: "Still working." }] });
    return response({
      id: "polling-1",
      status: "completed",
      output_text: "Finished after polling.",
      steps: [{ id: "stable-step", type: "model_output", content: "Still working." }],
    });
  };
  try {
    const result = await new AntigravityProvider([], fakeKeyManager()).runInteraction({ input: "Wait for completion." });
    assert.equal(result.status, "completed");
    assert.equal(result.output, "Finished after polling.");
    assert.equal(polls, 6);
    assert.equal(result.steps.length, 1);
    assert.deepEqual(result.statusTransitions.map((transition) => transition.status), ["in_progress", "completed"]);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.setTimeout = originalSetTimeout;
    if (originalMaxSteps === undefined) delete process.env.ANTIGRAVITY_MAX_STEPS;
    else process.env.ANTIGRAVITY_MAX_STEPS = originalMaxSteps;
  }
});

test("provider retries share one runtime deadline across configured keys", async () => {
  const originalFetch = globalThis.fetch;
  const originalDateNow = Date.now;
  const originalMaxRuntime = process.env.ANTIGRAVITY_MAX_RUNTIME_MS;
  let now = 1_000_000;
  let acquireCount = 0;
  let fetchCount = 0;
  process.env.ANTIGRAVITY_MAX_RUNTIME_MS = "30000";
  Date.now = () => now;
  globalThis.fetch = async () => {
    fetchCount += 1;
    now += 30_001;
    throw new Error("simulated retryable network failure");
  };
  const keyManager = {
    getStatus: () => ({ configured: 2, available: 2, loadedKeyCount: 2, usableKeyCount: 2 }),
    acquire: () => ({ id: `test-key-${++acquireCount}`, secret: "test-secret" }),
    markSuccess: () => undefined,
    markFailure: () => undefined,
    markRateLimited: () => undefined,
  };
  try {
    await assert.rejects(
      new AntigravityProvider([], keyManager).runInteraction({ input: "Retry within the session deadline." }),
      (error) => error?.code === "timeout" && /maximum runtime across provider retries/.test(error.message),
    );
    assert.equal(fetchCount, 1);
    assert.equal(acquireCount, 1);
  } finally {
    globalThis.fetch = originalFetch;
    Date.now = originalDateNow;
    if (originalMaxRuntime === undefined) delete process.env.ANTIGRAVITY_MAX_RUNTIME_MS;
    else process.env.ANTIGRAVITY_MAX_RUNTIME_MS = originalMaxRuntime;
  }
});

test("provider cancels a started interaction instead of restarting it on another key", async () => {
  const originalFetch = globalThis.fetch;
  let acquireCount = 0;
  let startCount = 0;
  let cancelCount = 0;
  globalThis.fetch = async (_input, init = {}) => {
    if (init.method === "GET") throw new Error("simulated transient poll failure");
    if (!init.body) {
      cancelCount += 1;
      return response({ id: "interaction-1", status: "cancelled" });
    }
    startCount += 1;
    return response({ id: "interaction-1", status: "in_progress" });
  };
  const keyManager = {
    getStatus: () => ({ configured: 2, available: 2, loadedKeyCount: 2, usableKeyCount: 2 }),
    acquire: () => ({ id: `test-key-${++acquireCount}`, secret: "test-secret" }),
    markSuccess: () => undefined,
    markFailure: () => undefined,
    markRateLimited: () => undefined,
  };
  try {
    await assert.rejects(
      new AntigravityProvider([], keyManager).runInteraction({ input: "Finish one bounded interaction." }),
      (error) => error?.code === "temporary_failure" && error.retryable === false,
    );
    assert.equal(startCount, 1);
    assert.equal(cancelCount, 1);
    assert.equal(acquireCount, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("recovers a premature modification final answer into a proposal", async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  let postCount = 0;
  globalThis.fetch = async (_input, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    requests.push({ method: init.method, body });
    if (init.method === "GET") return response({ id: "interaction-1", status: "completed" });
    postCount += 1;
    if (postCount === 1) {
      return response({
        id: "interaction-1",
        status: "in_progress",
        steps: [{ id: "list-1", type: "function_call", name: "list_project_files", arguments: {} }],
      });
    }
    if (postCount === 2) {
      return response({ id: "interaction-2", status: "completed", output_text: "I am done." });
    }
    if (postCount === 3) {
      return response({
        id: "interaction-3",
        status: "in_progress",
        steps: [{ id: "read-1", type: "function_call", name: "read_project_file", arguments: { path: "index.html" } }],
      });
    }
    if (postCount === 4) {
      return response({ id: "interaction-4", status: "completed", output_text: "I am done again." });
    }
    if (postCount === 5) {
      return response({
        id: "interaction-5",
        status: "in_progress",
        steps: [{
          id: "proposal-1",
          type: "function_call",
          name: "propose_file_change",
          arguments: { path: "index.html", new_content: "<html>premium</html>", description: "Make the page premium." },
        }],
      });
    }
    return response({ id: "interaction-6", status: "completed", output_text: "Proposal prepared." });
  };
  try {
    const provider = new AntigravityProvider([], fakeKeyManager());
    const calls = [];
    const result = await provider.runInteraction({
      input: "Update the existing website.",
      onFunctionCall: async (call) => {
        calls.push(call.name);
        if (call.name === "list_project_files") return { ok: true, files: [{ path: "index.html", type: "file" }] };
        if (call.name === "read_project_file") return { ok: true, path: "index.html", content: "<html />" };
        return { ok: true, status: "draft_updated", revision: { revision: 1, path: "index.html", operation: "edit" } };
      },
    });
    assert.equal(result.status, "completed");
    assert.deepEqual(calls, ["list_project_files", "read_project_file", "propose_file_change"]);
    assert.match(requests[2].body.input, /Call read_project_file now/);
    assert.match(requests[4].body.input, /call propose_file_change/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("executes batched project tool calls in provider response order", async () => {
  const originalFetch = globalThis.fetch;
  let postCount = 0;
  globalThis.fetch = async (_input, init = {}) => {
    if (init.method !== "POST") return response({ id: "batch-1", status: "completed" });
    postCount += 1;
    if (postCount === 1) {
      return response({
        id: "batch-1",
        status: "in_progress",
        steps: [
          { id: "step-first", call_id: "first", type: "function_call", name: "read_project_file", arguments: { path: "first.txt" } },
          { id: "step-second", call_id: "second", type: "function_call", name: "read_project_file", arguments: { path: "second.txt" } },
        ],
      });
    }
    return response({ id: "batch-2", status: "completed", output_text: "Read complete." });
  };

  try {
    const provider = new AntigravityProvider([], fakeKeyManager());
    const order = [];
    const result = await provider.runInteraction({
      input: "Read both files and summarize them.",
      onFunctionCall: async (call) => {
        const path = String(call.arguments.path);
        order.push(`start:${path}`);
        if (path === "first.txt") await new Promise((resolve) => setTimeout(resolve, 10));
        order.push(`end:${path}`);
        return { ok: true, path };
      },
    });
    assert.equal(result.status, "completed");
    assert.deepEqual(order, ["start:first.txt", "end:first.txt", "start:second.txt", "end:second.txt"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("preserves model-authored progress and final output text from text-part responses", async () => {
  const originalFetch = globalThis.fetch;
  const progress = "I read src/App.tsx and found the existing proposal flow.";
  const final = "1. Updated src/App.tsx to preserve the approval boundary.";
  globalThis.fetch = async () => response({
    id: "interaction-narration",
    status: "completed",
    steps: [
      {
        id: "progress-1",
        type: "model_output",
        content: [{ type: "output_text", text: progress }],
      },
      {
        id: "final-1",
        type: "final_output",
        content: [{ type: "output_text", text: final }],
      },
    ],
  });
  try {
    const result = await new AntigravityProvider([], fakeKeyManager()).runInteraction({
      input: "Improve the proposal flow.",
    });
    assert.equal(result.status, "completed");
    assert.deepEqual(result.steps.map((step) => step.type), ["narration", "final_output"]);
    assert.equal(result.steps[0].summary, progress);
    assert.equal(result.output, final);
    assert.match(ANTIGRAVITY_PROJECT_INSTRUCTIONS, /first-person progress updates as ordinary user-facing text/i);
    assert.match(ANTIGRAVITY_PROJECT_INSTRUCTIONS, /not private chain-of-thought/i);
  } finally {
    globalThis.fetch = originalFetch;
  }
});