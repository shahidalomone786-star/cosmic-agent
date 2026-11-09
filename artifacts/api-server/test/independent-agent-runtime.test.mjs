import assert from "node:assert/strict";
import test from "node:test";

const { createIndependentAgentRuntime } = await import("../test-dist/independent-agent-runtime-core.mjs");

test("Cline AgentRuntime uses the host provider bridge and executes real registered tools", async () => {
  let modelTurns = 0;
  let executedInput;
  const toolResultsObserved = [];
  const provider = {
    id: "groq",
    async stream(request, onToken) {
      modelTurns += 1;
      if (modelTurns === 1) {
        onToken("Inspecting the project before making the requested change. ");
        return {
          id: "mock-turn-1",
          model: "mock-model",
          provider: "groq",
          content: "",
          toolCalls: [{
            id: "write-note-1",
            type: "function",
            function: { name: "write_note", arguments: JSON.stringify({ text: "changed by actual Cline runtime" }) },
          }],
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, exact: true },
          termination: { classification: "normal_completion" },
        };
      }
      toolResultsObserved.push(...request.messages.filter((message) => message.role === "tool").map((message) => message.content));
      onToken("The requested file was written and checked.");
      return {
        id: "mock-turn-2",
        model: "mock-model",
        provider: "groq",
        content: "The requested file was written and checked.",
        usage: { inputTokens: 12, outputTokens: 9, totalTokens: 21, exact: true },
        termination: { classification: "normal_completion" },
      };
    },
  };
  const tools = [{
    name: "write_note",
    description: "Write one test note.",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
      additionalProperties: false,
    },
    timeoutMs: 2000,
    executionMode: "sequential",
    async execute(input) {
      executedInput = input;
      return { ok: true, path: "agent-note.txt", written: input.text };
    },
  }];
  const runtime = createIndependentAgentRuntime({
    sessionId: "cline-runtime-test",
    userId: "test-user",
    modelId: "mock-model",
    provider,
    tools,
  });
  const events = [];
  const unsubscribe = runtime.subscribe((event) => events.push(event));
  const result = await runtime.run("Create and verify the note.");
  unsubscribe();

  assert.equal(result.status, "completed");
  assert.match(result.outputText, /written and checked/);
  assert.equal(modelTurns, 2);
  assert.deepEqual(executedInput, { text: "changed by actual Cline runtime" });
  assert.ok(toolResultsObserved.some((content) => content.includes("agent-note.txt")));
  assert.ok(events.some((event) => event.type === "tool-started"));
  assert.ok(events.some((event) => event.type === "tool-finished"));
  assert.ok(events.some((event) => event.type === "assistant-text-delta"));
});
