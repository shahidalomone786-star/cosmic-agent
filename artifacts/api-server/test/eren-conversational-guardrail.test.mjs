import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync, rmSync } from "node:fs";
import test from "node:test";

import { ensureWorkspace } from "../test-dist/local-workspace.mjs";
import {
  buildErenGeminiRequestBody,
  EREN_SYSTEM_PROMPT,
  getErenSystemPrompt,
  isSimpleConversationalPrompt,
  startErenSession,
} from "../test-dist/eren.mjs";

test("REAL system prompt guardrail: Section 3 user intent classification enforces conversational guardrail without tool/scaffold abuse", () => {
  const prompt = getErenSystemPrompt("gemini-2.5-flash-lite");
  const intentIdx = prompt.indexOf("3. USER INTENT CLASSIFICATION");
  const runtimeIdx = prompt.indexOf("RUNTIME CONTEXT");
  assert.ok(intentIdx !== -1, "Missing Section 3 USER INTENT CLASSIFICATION in EREN_SYSTEM_PROMPT");
  assert.ok(runtimeIdx !== -1, "Missing RUNTIME CONTEXT in getErenSystemPrompt");
  assert.ok(intentIdx < runtimeIdx, "Master system instructions must precede RUNTIME CONTEXT");
  assert.match(EREN_SYSTEM_PROMPT, /A\. CONVERSATIONAL/);
  assert.match(EREN_SYSTEM_PROMPT, /Do not invoke workspace tools/i);
  assert.match(EREN_SYSTEM_PROMPT, /Never infer permission to scaffold a default React/i);
  assert.match(EREN_SYSTEM_PROMPT, /Do not create files/i);
});

test("REAL greeting classifier & Gemini request builder: omits tools for pure greetings, preserves tools for actionable prompts", () => {
  for (const greeting of [
    "Hlo",
    "hlo!",
    "Hi",
    "Hello",
    "Hey Eren",
    "Good morning",
    "How are you?",
    "Thanks!",
    "ok",
  ]) {
    assert.equal(
      isSimpleConversationalPrompt(greeting),
      true,
      `Expected '${greeting}' to be classified as simple conversational prompt`,
    );
  }

  for (const actionable of [
    "Hlo, build a React app",
    "Hi fix src/index.ts",
    "Create a landing page",
    "Read package.json",
    "List workspace files",
    "Explain why the test failed",
    "Summon Attack Titan to inspect routes",
  ]) {
    assert.equal(
      isSimpleConversationalPrompt(actionable),
      false,
      `Expected '${actionable}' to remain actionable (tools enabled)`,
    );
  }

  const noToolsBody = buildErenGeminiRequestBody({
    systemInstruction: "sys",
    tools: [],
    contents: [{ role: "user", parts: [{ text: "Hlo" }] }],
  });
  assert.equal("tools" in noToolsBody, false, "Empty tools array must be omitted from Gemini payload");

  const withToolsBody = buildErenGeminiRequestBody({
    systemInstruction: "sys",
    tools: [{ functionDeclarations: [{ name: "read_file" }] }],
    contents: [{ role: "user", parts: [{ text: "Read package.json" }] }],
  });
  assert.equal(Array.isArray(withToolsBody.tools), true);
  assert.equal(withToolsBody.tools.length, 1);
});

test("FIXTURE Eren session with exact prompt 'Hlo': 0 tools declared, 0 tools called, 0 files created, simple greeting returned", async () => {
  const ownerId = `greet-user-${randomUUID().slice(0, 8)}`;
  const projectId = `greet-proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(ownerId, projectId);
  try {
    let seenTools = null;
    let seenSystem = "";
    let seenUserText = "";

    const stubClient = {
      async generateTurn({ systemInstruction, tools, contents }) {
        seenSystem = systemInstruction;
        seenTools = tools;
        seenUserText = contents[0]?.parts?.[0]?.text ?? "";
        return {
          content: {
            role: "model",
            parts: [{ text: "Hello! How can I help you with your workspace today?" }],
          },
          usage: { inputTokens: 120, outputTokens: 12, totalTokens: 132 },
        };
      },
    };

    const started = await startErenSession({
      ownerId,
      projectId,
      task: "Hlo",
      model: "gemini-2.5-flash-lite",
      modelClient: stubClient,
      skipRateLimit: true,
    });
    const finalSession = await started.completionPromise;

    assert.equal(finalSession.status, "completed");
    assert.equal(seenUserText, "Hlo");
    assert.deepEqual(seenTools, [], "Pure greeting 'Hlo' must pass 0 tools to the model");
    assert.match(seenSystem, /3\. USER INTENT CLASSIFICATION/);
    assert.match(seenSystem, new RegExp(`Project ID: ${projectId}`));
    assert.equal(finalSession.summary, "Hello! How can I help you with your workspace today?");
    assert.deepEqual(finalSession.changedFiles, []);

    const toolEvents = finalSession.events.filter((e) =>
      ["tool_started", "tool_completed", "tool_failed", "file_changed"].includes(e.type),
    );
    assert.equal(toolEvents.length, 0, "Zero tool or file_changed events must occur for 'Hlo'");
    assert.deepEqual(readdirSync(rootDir), [], "Empty workspace must remain untouched");
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});
