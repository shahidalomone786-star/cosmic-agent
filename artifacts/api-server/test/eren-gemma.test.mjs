import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const testWorkspaceRoot = await fs.mkdtemp(path.join(tmpdir(), "eren-gemma-test-"));
process.env.COSMIC_WORKSPACE_ROOT = testWorkspaceRoot;

const {
  GEMMA_4_TPM_SAFE_THRESHOLD,
  buildErenGeminiRequestBody,
  clearMemoryErenSessionForTest,
  compactContentsForTpmLimit,
  estimateRequestTokens,
  getErenFunctionDeclarationsForModel,
  getErenSystemPrompt,
  getErenToolsSpec,
  normalizeGemmaTextToolCalls,
  prepareErenModelRequest,
  startErenSession,
} = await import("../test-dist/eren.mjs");
const { ensureWorkspace } = await import("../test-dist/local-workspace.mjs");

after(async () => {
  await fs.rm(testWorkspaceRoot, { recursive: true, force: true });
});

test("Gemma compact system prompt + tool declarations fit comfortably below GEMMA_4_TPM_SAFE_THRESHOLD", () => {
  const gemmaModels = ["gemma-4-31b-it", "gemma-4-26b-a4b-it"];

  for (const modelId of gemmaModels) {
    const prompt = getErenSystemPrompt({ model: modelId });
    const tools = getErenToolsSpec(modelId, "Build a TypeScript todo app and run npm test");
    const decls = getErenFunctionDeclarationsForModel(
      modelId,
      "Build a TypeScript todo app and run npm test",
    );

    assert.ok(prompt.length < 6000, `Expected compact Gemma system prompt (<6000 chars), got ${prompt.length}`);
    assert.ok(decls.length >= 20, `Expected core Gemma engineering tools, got ${decls.length}`);
    assert.ok(decls.some((d) => d.name === "read_file"));
    assert.ok(decls.some((d) => d.name === "write_file"));
    assert.ok(decls.some((d) => d.name === "edit_file"));
    assert.ok(decls.some((d) => d.name === "run_command"));

    const contents = [
      {
        role: "user",
        parts: [{ text: "Create src/math.ts with add(a,b) and verify it works." }],
      },
    ];
    const prepared = prepareErenModelRequest({
      model: modelId,
      systemInstruction: prompt,
      contents,
      tools,
    });

    assert.equal(prepared.effectiveModel, modelId, `Expected ${modelId} to stay on Gemma without escalation`);
    assert.equal(prepared.escalation, undefined, `Did not expect escalation for ${modelId}`);
    assert.equal(prepared.generationConfig?.temperature, 0.2, "Expected Gemma tool calls to default to temperature=0.2");
    if (typeof estimateRequestTokens === "function") {
      const est = estimateRequestTokens(prompt, tools, prepared.contents);
      assert.ok(
        est < GEMMA_4_TPM_SAFE_THRESHOLD,
        `Expected Gemma base request (${est} tokens) below ${GEMMA_4_TPM_SAFE_THRESHOLD}`,
      );
    }
  }
});

test("Gemma optional tools activate dynamically based on task intent", () => {
  const baseDecls = getErenFunctionDeclarationsForModel("gemma-4-31b-it", "Fix bug in app.ts");
  const mcpDecls = getErenFunctionDeclarationsForModel("gemma-4-31b-it", "Use MCP connector to query Notion");
  const titanDecls = getErenFunctionDeclarationsForModel("gemma-4-31b-it", "Delegate parallel audit to sub-agents");
  const designDecls = getErenFunctionDeclarationsForModel("gemma-4-31b-it", "Establish Design DNA palette and search visual asset stock photo");

  assert.equal(baseDecls.some((d) => d.name === "execute_mcp_tool"), false);
  assert.equal(mcpDecls.some((d) => d.name === "execute_mcp_tool"), true);
  assert.equal(titanDecls.some((d) => d.name === "summon_titan"), true);
  assert.equal(designDecls.some((d) => d.name === "search_visual_assets"), true);
  assert.equal(designDecls.some((d) => d.name === "establish_design_dna"), true);
});

test("compactContentsForTpmLimit preserves alternating roles and keeps functionCall/functionResponse paired", () => {
  const longHistory = [
    { role: "user", parts: [{ text: "Create a full API service and test every route." }] },
  ];

  for (let i = 0; i < 8; i += 1) {
    longHistory.push({
      role: "model",
      parts: [
        {
          functionCall: {
            name: "read_file",
            args: { path: `src/module-${i}.ts` },
          },
        },
      ],
    });
    longHistory.push({
      role: "user",
      parts: [
        {
          functionResponse: {
            name: "read_file",
            response: {
              ok: true,
              path: `src/module-${i}.ts`,
              content: `export const mod${i} = "${"x".repeat(4000)}";`,
            },
          },
        },
      ],
    });
  }

  const compacted = compactContentsForTpmLimit(longHistory, {
    maxTailPairs: 2,
    latestToolSnippetChars: 400,
    latestTextChars: 500,
  });

  assert.ok(compacted.length >= 2, "Compacted history should retain turns");
  assert.equal(compacted[0].role, "user", "First turn must be role=user");

  for (let i = 1; i < compacted.length; i += 1) {
    assert.notEqual(
      compacted[i].role,
      compacted[i - 1].role,
      `Adjacent turns at index ${i - 1} and ${i} must never share role (${compacted[i].role})`,
    );

    const hasFnResponse = compacted[i].parts.some((p) => Boolean(p.functionResponse));
    if (hasFnResponse) {
      const prevHasFnCall = compacted[i - 1].parts.some((p) => Boolean(p.functionCall));
      assert.equal(
        prevHasFnCall,
        true,
        `Turn ${i} contains functionResponse so turn ${i - 1} must contain model functionCall`,
      );
    }
  }

  const charsBefore = JSON.stringify(longHistory).length;
  const charsAfter = JSON.stringify(compacted).length;
  assert.ok(charsAfter < charsBefore * 0.3, `Expected strong size reduction (${charsBefore} -> ${charsAfter})`);
});

test("normalizeGemmaTextToolCalls rescues Gemma text-format and fenced tool calls safely", () => {
  const tools = getErenToolsSpec("gemma-4-31b-it", "Edit src/app.ts");

  const gemmaNativeTokenParts = [
    {
      text: '<|tool_call>call:read_file{path:<|"|>src/app.ts<|"|>,startLine:1,endLine:40}<tool_call|>',
    },
  ];
  const rescued1 = normalizeGemmaTextToolCalls(gemmaNativeTokenParts, tools);
  const fc1 = rescued1.find((p) => p.functionCall)?.functionCall;
  assert.ok(fc1, "Should parse Gemma <|tool_call> syntax into a functionCall part");
  assert.equal(fc1.name, "read_file");
  assert.equal(fc1.args.path, "src/app.ts");
  assert.equal(fc1.args.startLine, 1);

  const fencedJsonParts = [
    {
      text: 'I will write the file now.\n```tool_call\n{"name":"write_file","args":{"path":"src/hello.ts","content":"export const hi = 1;"}}\n```',
    },
  ];
  const rescued2 = normalizeGemmaTextToolCalls(fencedJsonParts, tools);
  const fc2 = rescued2.find((p) => p.functionCall)?.functionCall;
  assert.ok(fc2, "Should parse fenced tool_call JSON block into a functionCall part");
  assert.equal(fc2.name, "write_file");
  assert.equal(fc2.args.path, "src/hello.ts");

  const unknownToolParts = [
    {
      text: '<|tool_call>call:made_up_tool{foo:<|"|>bar<|"|>}<tool_call|>',
    },
  ];
  const rescued3 = normalizeGemmaTextToolCalls(unknownToolParts, tools);
  assert.equal(
    rescued3.some((p) => Boolean(p.functionCall)),
    false,
    "Must never fabricate functionCall for undeclared tool names",
  );
});

test("buildErenGeminiRequestBody supports inlineSystemInstruction fallback for legacy Gemma", () => {
  const body = buildErenGeminiRequestBody({
    systemInstruction: "You are Eren.",
    tools: [],
    contents: [{ role: "user", parts: [{ text: "Say hello" }] }],
    inlineSystemInstruction: true,
  });

  assert.equal(body.systemInstruction, undefined);
  assert.equal(body.contents[0].role, "user");
  const combinedFirstTurnText = body.contents[0].parts.map((p) => p.text ?? "").join("");
  assert.match(combinedFirstTurnText, /You are Eren/);
  assert.match(combinedFirstTurnText, /Say hello/);
});

test("End-to-end Eren coding session runs 100% on Gemma 4 31B and Gemma 4 26B with real workspace tool execution", async () => {
  for (const gemmaModel of ["gemma-4-31b-it", "gemma-4-26b-a4b-it"]) {
    const ownerId = `gemma-e2e-${randomUUID().slice(0, 6)}`;
    const projectId = `proj-${randomUUID().slice(0, 6)}`;
    const wsPath = await ensureWorkspace(ownerId, projectId);

    const seenModels = [];
    const seenToolCounts = [];
    let turn = 0;

    const started = await startErenSession({
      ownerId,
      projectId,
      task: "Create src/greeting.ts exporting greet(name) and read it back to confirm.",
      model: gemmaModel,
      skipRateLimit: true,
      config: {
        disableAutoMemory: true,
        enableModelRouting: true,
      },
      modelClient: {
        async generateTurn({ model, tools, systemInstruction, contents }) {
          seenModels.push(model);
          seenToolCounts.push(tools?.[0]?.functionDeclarations?.length ?? 0);

          const prepared = prepareErenModelRequest({
            model,
            systemInstruction,
            contents,
            tools,
          });
          assert.equal(
            prepared.effectiveModel,
            gemmaModel,
            `Turn ${turn + 1}: prepareErenModelRequest should keep ${gemmaModel} without escalating (escalation=${prepared.escalation?.reason})`,
          );

          turn += 1;
          if (turn === 1) {
            return {
              content: {
                role: "model",
                parts: [
                  {
                    functionCall: {
                      name: "write_file",
                      args: {
                        path: "src/greeting.ts",
                        content: 'export function greet(name: string) {\n  return `Hello, ${name}!`;\n}\n',
                      },
                    },
                  },
                ],
              },
              usage: { inputTokens: 2100, outputTokens: 80, totalTokens: 2180 },
            };
          }
          if (turn === 2) {
            return {
              content: {
                role: "model",
                parts: [
                  {
                    functionCall: {
                      name: "read_file",
                      args: { path: "src/greeting.ts" },
                    },
                  },
                ],
              },
              usage: { inputTokens: 2400, outputTokens: 40, totalTokens: 2440 },
            };
          }
          return {
            content: {
              role: "model",
              parts: [{ text: "Created and verified src/greeting.ts with greet(name)." }],
            },
            usage: { inputTokens: 2600, outputTokens: 30, totalTokens: 2630 },
          };
        },
      },
    });

    const finished = await started.completionPromise;
    assert.equal(finished.status, "completed", `Session error: ${finished.error ?? "none"}`);
    assert.ok(seenModels.length >= 3, `Expected 3 turns, got ${seenModels.length}`);
    assert.ok(
      seenModels.every((m) => m === gemmaModel),
      `Expected every turn to run on ${gemmaModel}, got ${JSON.stringify(seenModels)}`,
    );
    assert.ok(
      seenToolCounts.every((count) => count >= 20 && count <= 30),
      `Expected compact Gemma toolset (20-30 tools), got ${JSON.stringify(seenToolCounts)}`,
    );

    const createdContent = await fs.readFile(path.join(wsPath, "src/greeting.ts"), "utf8");
    assert.match(createdContent, /export function greet/);
    clearMemoryErenSessionForTest(finished.id);
  }
});

test("Gemma still auto-escalates to Vision Gemini when user attaches an image", async () => {
  const ownerId = `gemma-img-${randomUUID().slice(0, 6)}`;
  const projectId = `proj-${randomUUID().slice(0, 6)}`;
  await ensureWorkspace(ownerId, projectId);

  const seenModels = [];
  const started = await startErenSession({
    ownerId,
    projectId,
    task: "Fix the button spacing shown in this screenshot.",
    model: "gemma-4-31b-it",
    attachments: [
      {
        mimeType: "image/png",
        data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      },
    ],
    skipRateLimit: true,
    config: { disableAutoMemory: true, enableModelRouting: true },
    modelClient: {
      async generateTurn({ model }) {
        seenModels.push(model);
        return {
          content: { role: "model", parts: [{ text: "Analyzed screenshot and checked spacing." }] },
          usage: { inputTokens: 500, outputTokens: 20, totalTokens: 520 },
        };
      },
    },
  });

  const finished = await started.completionPromise;
  assert.equal(finished.status, "completed");
  assert.ok(seenModels.length >= 1);
  assert.notEqual(
    seenModels[0],
    "gemma-4-31b-it",
    "Image attachments must still escalate away from text-only Gemma",
  );
  clearMemoryErenSessionForTest(finished.id);
});
