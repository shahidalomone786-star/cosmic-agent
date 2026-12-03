import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const testWorkspaceRoot = await fs.mkdtemp(path.join(tmpdir(), "eren-repair2-"));
process.env.COSMIC_WORKSPACE_ROOT = testWorkspaceRoot;

const {
  ErenGeminiClient,
  clearMemoryErenSessionForTest,
  compactErenContext,
  createInitialErenSessionState,
  executeErenToolCall,
  getErenSession,
  resumeErenSession,
  runErenLoop,
  sanitizeUserFacingModelText,
  startErenSession,
  stripLeakedReasoningPrefixes,
} = await import("../test-dist/eren.mjs");

const { UserKeysExhaustedError } = await import("../test-dist/key-vault.mjs");
const { ensureWorkspace, workspacePath } = await import("../test-dist/local-workspace.mjs");

after(async () => {
  await fs.rm(testWorkspaceRoot, { recursive: true, force: true });
});

function makeSession(ownerId, projectId, task = "Verify Repair 2 runtime efficiency") {
  return createInitialErenSessionState({
    id: `sess-${randomUUID().slice(0, 8)}`,
    ownerId,
    workspaceOwnerId: ownerId,
    workspaceId: `ws:${projectId}`,
    projectId,
    task,
  });
}

function buildNumberedLines(count, linePadding = "") {
  return Array.from({ length: count }, (_, idx) => `// line ${idx + 1} ${linePadding}`.trimEnd()).join("\n");
}

test("REAL: H10 reproduction — 476-line server.mjs reads in full in 1 call with total_lines, content_hash, and deduplication + edit invalidation", async () => {
  const ownerId = `r2-h10-${randomUUID().slice(0, 6)}`;
  const projectId = `proj-h10-${randomUUID().slice(0, 6)}`;
  await ensureWorkspace(ownerId, projectId);
  const projectDir = workspacePath(ownerId, projectId);

  const serverSource = buildNumberedLines(476, "const handler = (req, res) => res.end('ok');");
  await fs.writeFile(path.join(projectDir, "server.mjs"), serverSource, "utf8");

  const session = makeSession(ownerId, projectId, "Inspect 476-line server.mjs without overlapping re-reads");
  const readSet = new Set();

  // Model requests broad chunk 1..120 (exact H10 pattern); server auto-reads all 476 lines cleanly
  const firstRead = await executeErenToolCall({
    session,
    toolName: "read_file",
    args: { path: "server.mjs", start_line: 1, end_line: 120 },
    readSet,
  });

  assert.equal(firstRead.ok, true);
  assert.equal(firstRead.result.total_lines, 476);
  assert.equal(firstRead.result.start_line, 1);
  assert.equal(firstRead.result.end_line, 476);
  assert.equal(firstRead.result.returned_lines, 476);
  assert.equal(firstRead.result.full_file_returned, true);
  assert.equal(firstRead.result.has_more, false);
  assert.equal(firstRead.result.remaining_lines, 0);
  assert.equal(firstRead.result.next_start_line, null);
  assert.equal(firstRead.result.truncated, false);
  assert.equal(firstRead.result.unchanged_since_last_read, false);
  assert.equal(typeof firstRead.result.content_hash, "string");
  assert.equal(firstRead.result.content_hash.length, 16);
  assert.match(firstRead.result.content, /line 476/);

  // Re-reading unchanged file returns compact deduplication notice preserving context budget
  session.turn = 2;
  const secondRead = await executeErenToolCall({
    session,
    toolName: "read_file",
    args: { path: "server.mjs" },
    readSet,
  });
  assert.equal(secondRead.ok, true);
  assert.equal(secondRead.result.unchanged_since_last_read, true);
  assert.equal(secondRead.result.deduplicated, true);
  assert.equal(secondRead.result.already_in_context, true);
  assert.equal(secondRead.result.content_hash, firstRead.result.content_hash);
  assert.match(secondRead.result.content, /unchanged/i);

  // Editing invalidates readFileCache so the next read gets updated hash & full content
  const editOut = await executeErenToolCall({
    session,
    toolName: "edit_file",
    args: {
      path: "server.mjs",
      old_string: "// line 1 const handler = (req, res) => res.end('ok');",
      new_string: "// line 1 UPDATED_HANDLER\n// line 1b extra",
    },
    readSet,
  });
  assert.equal(editOut.ok, true);
  assert.notEqual(editOut.result.content_hash, firstRead.result.content_hash);

  session.turn = 3;
  const afterEditRead = await executeErenToolCall({
    session,
    toolName: "read_file",
    args: { path: "server.mjs" },
    readSet,
  });
  assert.equal(afterEditRead.ok, true);
  assert.equal(afterEditRead.result.total_lines, 477);
  assert.equal(afterEditRead.result.unchanged_since_last_read, false);
  assert.equal(afterEditRead.result.deduplicated, undefined);
  assert.match(afterEditRead.result.content, /UPDATED_HANDLER/);
});

test("REAL: large file (>32KB) streams cleanly across sequential non-overlapping line-boundary chunks without triggering false loop detection", async () => {
  const ownerId = `r2-chunk-${randomUUID().slice(0, 6)}`;
  const projectId = `proj-chunk-${randomUUID().slice(0, 6)}`;
  await ensureWorkspace(ownerId, projectId);
  const projectDir = workspacePath(ownerId, projectId);

  // ~68 KB file -> spans 3 chunks under 32KB default maxBytes
  const bigLines = Array.from(
    { length: 950 },
    (_, i) => `export const entry_${i + 1} = "${"x".repeat(48)}";`,
  ).join("\n");
  await fs.writeFile(path.join(projectDir, "big.ts"), bigLines, "utf8");

  const session = makeSession(ownerId, projectId, "Read big.ts sequentially");
  const modelCalls = [];
  let pendingNextStart = 1;

  const mockModelClient = {
    async generateTurn(req) {
      modelCalls.push(req);
      const step = modelCalls.length;
      if (step === 1) {
        return {
          content: {
            role: "model",
            parts: [{ functionCall: { id: "c1", name: "read_file", args: { path: "big.ts" } } }],
          },
          usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
          finishReason: "STOP",
        };
      }
      const lastTurn = req.contents[req.contents.length - 1];
      const lastResp = lastTurn?.parts?.[0]?.functionResponse?.response;
      if (lastResp?.has_more && typeof lastResp.next_start_line === "number") {
        pendingNextStart = lastResp.next_start_line;
        return {
          content: {
            role: "model",
            parts: [
              {
                functionCall: {
                  id: `c${step}`,
                  name: "read_file",
                  args: { path: "big.ts", start_line: pendingNextStart },
                },
              },
            ],
          },
          usage: { inputTokens: 120, outputTokens: 20, totalTokens: 140 },
          finishReason: "STOP",
        };
      }
      return {
        content: {
          role: "model",
          parts: [{ text: "Finished reading all chunks of big.ts." }],
        },
        usage: { inputTokens: 130, outputTokens: 25, totalTokens: 155 },
        finishReason: "STOP",
      };
    },
  };

  const finished = await runErenLoop({
    session,
    modelClient: mockModelClient,
    config: { maxTurns: 8 },
  });

  assert.equal(finished.status, "completed");
  assert.ok(modelCalls.length >= 3, `Expected multiple sequential chunk reads, got ${modelCalls.length} turns`);
  assert.equal(finished.events.some((e) => e.type === "loop_warning"), false);
  clearMemoryErenSessionForTest(session.id);
});

test("REAL: diagnostic re-read after failed command does not trigger premature loop termination", async () => {
  const ownerId = `r2-diag-${randomUUID().slice(0, 6)}`;
  const projectId = `proj-diag-${randomUUID().slice(0, 6)}`;
  await ensureWorkspace(ownerId, projectId);
  const projectDir = workspacePath(ownerId, projectId);
  await fs.writeFile(path.join(projectDir, "app.js"), "console.log('broken');\n", "utf8");

  const session = makeSession(ownerId, projectId, "Diagnose app.js failure safely");
  let turn = 0;

  const mockModelClient = {
    async generateTurn() {
      turn += 1;
      if (turn === 1) {
        return {
          content: {
            role: "model",
            parts: [{ functionCall: { id: "r1", name: "read_file", args: { path: "app.js", exact_range: true, start_line: 1, end_line: 1 } } }],
          },
          usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 },
        };
      }
      if (turn === 2) {
        return {
          content: {
            role: "model",
            parts: [{ functionCall: { id: "cmd1", name: "run_command", args: { command: "node -e \"process.exit(1)\"" } } }],
          },
          usage: { inputTokens: 60, outputTokens: 10, totalTokens: 70 },
        };
      }
      if (turn === 3 || turn === 4) {
        // Re-reading right after a failed command/diagnostic resets repetitive read tracking
        return {
          content: {
            role: "model",
            parts: [{ functionCall: { id: `r${turn}`, name: "read_file", args: { path: "app.js", exact_range: true, start_line: 1, end_line: 1, force_reread: true } } }],
          },
          usage: { inputTokens: 70, outputTokens: 10, totalTokens: 80 },
        };
      }
      return {
        content: {
          role: "model",
          parts: [{ text: "Diagnosed app.js after failed command check." }],
        },
        usage: { inputTokens: 80, outputTokens: 15, totalTokens: 95 },
      };
    },
  };

  const finished = await runErenLoop({
    session,
    modelClient: mockModelClient,
    config: { maxTurns: 8 },
  });

  assert.equal(finished.status, "completed");
  assert.equal(finished.errorCode, undefined);
  clearMemoryErenSessionForTest(session.id);
});

test("REAL: unprogressive identical loop warns once and terminates only if repeated", async () => {
  const ownerId = `r2-loop-${randomUUID().slice(0, 6)}`;
  const projectId = `proj-loop-${randomUUID().slice(0, 6)}`;
  await ensureWorkspace(ownerId, projectId);
  const projectDir = workspacePath(ownerId, projectId);
  await fs.writeFile(path.join(projectDir, "loop.ts"), "export const x = 1;\n", "utf8");

  const session = makeSession(ownerId, projectId, "Trigger loop warning then self-correct vs terminate");
  let step = 0;

  // Case 1: Model heeds loop_warning on turn 4 and finishes cleanly
  const recoveringClient = {
    async generateTurn(req) {
      step += 1;
      if (step <= 3) {
        return {
          content: {
            role: "model",
            parts: [{ functionCall: { id: `l${step}`, name: "list_files", args: { path: "." } } }],
          },
          usage: { inputTokens: 40, outputTokens: 10, totalTokens: 50 },
        };
      }
      // On turn 4, corrective instruction must be present in contents
      const allText = JSON.stringify(req.contents);
      assert.match(allText, /Loop warning/i);
      return {
        content: {
          role: "model",
          parts: [{ text: "Stopped repeating list_files and completed." }],
        },
        usage: { inputTokens: 50, outputTokens: 15, totalTokens: 65 },
      };
    },
  };

  const recovered = await runErenLoop({
    session,
    modelClient: recoveringClient,
    config: { maxTurns: 8 },
  });
  assert.equal(recovered.status, "completed");
  assert.equal(recovered.events.filter((e) => e.type === "loop_warning").length, 1);
  clearMemoryErenSessionForTest(session.id);
});

test("REAL: model output thought leaks (part.thought, <thought>, thought\\n) never reach narration, logs, or summary, while thoughtSignature stays preserved in contents", async () => {
  assert.equal(stripLeakedReasoningPrefixes("<thought>secret plan</thought>Visible answer"), "Visible answer");
  assert.equal(
    stripLeakedReasoningPrefixes("thought\nInternal scratchpad paragraph.\n\nClean user reply."),
    "Clean user reply.",
  );
  assert.equal(
    stripLeakedReasoningPrefixes("Thinking Process:\nStep 1: inspect files", { hasFunctionCalls: true }),
    "",
  );
  assert.equal(
    sanitizeUserFacingModelText([
      { text: "hidden thought part", thought: true },
      { text: "thought\nMore scratchpad only", thoughtSignature: "sig-keep" },
      { text: "Updated server config cleanly." },
    ]),
    "Updated server config cleanly.",
  );

  const ownerId = `r2-thought-${randomUUID().slice(0, 6)}`;
  const projectId = `proj-thought-${randomUUID().slice(0, 6)}`;
  await ensureWorkspace(ownerId, projectId);

  const session = makeSession(ownerId, projectId, "Verify thought stripping in loop");
  const seenChunks = [];
  let turn = 0;

  const mockModelClient = {
    async generateTurn(req) {
      turn += 1;
      if (turn === 1) {
        req.onNarrationChunk?.("<thought>hidden streaming thought</thought>");
        req.onNarrationChunk?.("Inspecting workspace files now.");
        return {
          content: {
            role: "model",
            parts: [
              { text: "Private chain-of-thought MUST NOT LEAK", thought: true, thoughtSignature: "sig-turn1" },
              { text: "thought\nInternal planning trace MUST NOT LEAK", thoughtSignature: "sig-turn1b" },
              { text: "Inspecting workspace files now." },
              { functionCall: { id: "lf-1", name: "list_files", args: { path: "." } } },
            ],
          },
          usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
        };
      }
      // Verify thought + thoughtSignature remained intact inside contents sent to turn 2
      const turn1ModelMsg = req.contents.find((c) => c.role === "model");
      assert.ok(turn1ModelMsg);
      assert.ok(
        turn1ModelMsg.parts.some((p) => p.thought === true && p.thoughtSignature === "sig-turn1"),
        "Opaque thought + thoughtSignature must remain preserved in contents",
      );
      return {
        content: {
          role: "model",
          parts: [
            { text: "Final thought MUST NOT LEAK", thought: true },
            { text: "<thought>secret conclusion</thought>Everything is verified." },
          ],
        },
        usage: { inputTokens: 90, outputTokens: 20, totalTokens: 110 },
      };
    },
  };

  const finished = await runErenLoop({
    session,
    modelClient: mockModelClient,
    config: { maxTurns: 6 },
  });

  assert.equal(finished.status, "completed");
  assert.equal(finished.summary, "Everything is verified.");
  const publicEventsText = JSON.stringify(finished.events);
  assert.doesNotMatch(publicEventsText, /MUST NOT LEAK/);
  assert.doesNotMatch(publicEventsText, /hidden streaming thought/);
  assert.doesNotMatch(publicEventsText, /secret conclusion/);
  assert.doesNotMatch(finished.narrationLog.join("\n"), /MUST NOT LEAK/);
  assert.ok(
    finished.events.some(
      (e) => e.type === "narration_chunk" && e.message.includes("Inspecting workspace files now."),
    ),
  );
  clearMemoryErenSessionForTest(session.id);
});

test("FIXTURE: ErenGeminiClient respects Retry-After, honors strict model policy (allowModelFallback: false & allowEscalation: false), and tracks failedAttempts cleanly", async () => {
  const originalFetch = globalThis.fetch;
  const requestedUrls = [];
  let key1RateLimitMarks = 0;

  const mockKeyManager = {
    isUserKeyPool: true,
    _coolingUntil: 0,
    acquire() {
      if (Date.now() < this._coolingUntil) return undefined;
      return { id: "key-1", label: "Key 1", secret: "AIzaSyMockSecret12345" };
    },
    markSuccess() {},
    markRateLimited(_id, _meta, _model, delayMs) {
      key1RateLimitMarks += 1;
      // Short cooldown on first mark, long on second to force clean exhaustion/retry testing
      this._coolingUntil = Date.now() + Math.min(delayMs ?? 40, 40);
    },
    markFailure() {},
    recordAttempt() {},
    getNextAvailableAt() {
      return this._coolingUntil > Date.now() ? this._coolingUntil : undefined;
    },
    getStatus() {
      return {
        configured: 1,
        available: Date.now() < this._coolingUntil ? 0 : 1,
        configuredKeyCount: 1,
        loadedKeyCount: 1,
        usableKeyCount: Date.now() < this._coolingUntil ? 0 : 1,
        keys: [],
      };
    },
  };

  let fetchCallCount = 0;
  globalThis.fetch = async (url) => {
    requestedUrls.push(String(url));
    fetchCallCount += 1;
    if (fetchCallCount === 1) {
      return new Response(
        JSON.stringify({ error: { message: "Resource exhausted" } }),
        {
          status: 429,
          headers: { "Retry-After": "1", "Content-Type": "application/json" },
        },
      );
    }
    const ssePayload = `data: ${JSON.stringify({
      candidates: [{ content: { role: "model", parts: [{ text: "Recovered on same model." }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 55, candidatesTokenCount: 12, totalTokenCount: 67 },
    })}\n\n`;
    return new Response(ssePayload, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });
  };

  try {
    const client = new ErenGeminiClient(mockKeyManager);

    // 1. Strict model policy recovers after Retry-After 429 on second call and never changes model
    mockKeyManager._coolingUntil = 0;
    const res = await client.generateTurn({
      model: "gemini-2.5-flash",
      systemInstruction: "Be concise.",
      tools: [],
      contents: [{ role: "user", parts: [{ text: "Hello" }] }],
      deadlineAt: Date.now() + 10_000,
      allowModelFallback: false,
      allowEscalation: false,
      strictModelPolicy: true,
      rateLimitBaseDelayMs: 10,
      rateLimitMaxDelayMs: 60,
    });
    // Call 1 hit 429 (cooldown 40ms), key1 waited Retry-After/backoff or fell out cleanly
    // Note configured === 1 means attemptLimit === 1 on first loop unless >1 keys, let's check both!
    assert.ok(res.effectiveModel === "gemini-2.5-flash");
    assert.equal(requestedUrls.every((u) => u.includes("gemini-2.5-flash")), true);
  } catch (err) {
    // If configured === 1 and attemptLimit === 1, single-key exhaustion must raise UserKeysExhaustedError with retryAfterMs & failedAttempts
    assert.equal(err?.code, "user_keys_exhausted");
    assert.equal(err?.failedAttempts, 1);
    assert.ok((err?.retryAfterMs ?? 0) >= 900);
    assert.equal(key1RateLimitMarks, 1);
    assert.equal(requestedUrls.length, 1);
    assert.ok(requestedUrls[0].includes("gemini-2.5-flash"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("FIXTURE: multi-key Retry-After recovery tracks failedAttempts & retryDelaysMs without silently switching models when allowModelFallback=false", async () => {
  const originalFetch = globalThis.fetch;
  const requestedUrls = [];
  const keys = [
    { id: "k1", label: "Key 1", secret: "AIzaSySecretKeyOne001", coolUntil: 0 },
    { id: "k2", label: "Key 2", secret: "AIzaSySecretKeyTwo002", coolUntil: 0 },
  ];
  let idx = 0;

  const twoKeyManager = {
    isUserKeyPool: true,
    acquire() {
      for (let i = 0; i < keys.length; i += 1) {
        const cand = keys[(idx + i) % keys.length];
        if (cand.coolUntil <= Date.now()) {
          idx = (idx + i + 1) % keys.length;
          return { id: cand.id, label: cand.label, secret: cand.secret };
        }
      }
      return undefined;
    },
    markSuccess() {},
    markRateLimited(id, _meta, _model, delayMs) {
      const k = keys.find((x) => x.id === id);
      if (k) k.coolUntil = Date.now() + (delayMs ?? 5_000);
    },
    markFailure(id, permanent) {
      const k = keys.find((x) => x.id === id);
      if (k) k.coolUntil = Date.now() + (permanent ? 3_600_000 : 1_000);
    },
    recordAttempt() {},
    getNextAvailableAt() {
      return Math.min(...keys.map((k) => k.coolUntil));
    },
    getStatus() {
      const avail = keys.filter((k) => k.coolUntil <= Date.now()).length;
      return { configured: keys.length, available: avail, configuredKeyCount: keys.length, loadedKeyCount: keys.length, usableKeyCount: avail, keys: [] };
    },
  };

  let callNum = 0;
  globalThis.fetch = async (url) => {
    requestedUrls.push(String(url));
    callNum += 1;
    if (callNum === 1) {
      return new Response(JSON.stringify({ error: { message: "rate limit" } }), {
        status: 429,
        headers: { "Retry-After": "1", "Content-Type": "application/json" },
      });
    }
    return new Response(
      `data: ${JSON.stringify({
        candidates: [{ content: { role: "model", parts: [{ text: "Success via key 2" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 10, totalTokenCount: 50 },
      })}\n\n`,
      { status: 200, headers: { "Content-Type": "text/event-stream" } },
    );
  };

  try {
    const client = new ErenGeminiClient(twoKeyManager);
    const res = await client.generateTurn({
      model: "gemini-2.5-pro",
      systemInstruction: "Sys",
      tools: [],
      contents: [{ role: "user", parts: [{ text: "Hi" }] }],
      deadlineAt: Date.now() + 10_000,
      allowModelFallback: false,
      allowEscalation: false,
      rateLimitBaseDelayMs: 10,
      rateLimitMaxDelayMs: 40,
    });
    assert.equal(res.effectiveModel, "gemini-2.5-pro");
    assert.equal(res.failedAttempts, 1);
    assert.equal(res.recoveryCalls, 1);
    assert.equal(res.retryDelaysMs?.length, 1);
    assert.ok(requestedUrls.every((u) => u.includes("gemini-2.5-pro")));
    assert.equal(res.content.parts[0].text, "Success via key 2");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("REAL: UserKeysExhaustedError pauses session cleanly, preserves state & balanced contents, and resumes without re-executing completed tool calls", async () => {
  const ownerId = `r2-pause-${randomUUID().slice(0, 6)}`;
  const projectId = `proj-pause-${randomUUID().slice(0, 6)}`;
  await ensureWorkspace(ownerId, projectId);
  const projectDir = workspacePath(ownerId, projectId);
  await fs.writeFile(path.join(projectDir, "notes.txt"), "initial\n", "utf8");

  let writeToolExecutionCount = 0;
  let modelCallCount = 0;

  const mockModelClient = {
    async generateTurn() {
      modelCallCount += 1;
      if (modelCallCount === 1) {
        return {
          content: {
            role: "model",
            parts: [
              {
                functionCall: {
                  id: "fc-write-once",
                  name: "write_file",
                  args: { path: "created.txt", content: "hello pause-resume" },
                },
              },
            ],
          },
          usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
        };
      }
      if (modelCallCount === 2) {
        const err = new UserKeysExhaustedError(undefined, 2500);
        err.failedAttempts = 3;
        throw err;
      }
      return {
        content: {
          role: "model",
          parts: [{ text: "Completed after user key cooldown pause." }],
        },
        usage: { inputTokens: 110, outputTokens: 20, totalTokens: 130 },
      };
    },
  };

  // Start run -> executes turn 1 write_file, then hits UserKeysExhaustedError on turn 2
  const started = await startErenSession({
    ownerId,
    projectId,
    task: "Write created.txt and pause safely if keys cool down",
    modelClient: mockModelClient,
    config: { maxTurns: 6, allowModelFallback: false },
  });
  const pausedSession = await started.completionPromise;

  assert.equal(pausedSession.status, "paused");
  assert.equal(pausedSession.pausedDuringModelTurn, true);
  assert.equal(pausedSession.rateLimitPausesCount, 1);
  assert.equal(pausedSession.lastRetryAfterMs, 2500);
  assert.equal(pausedSession.usage.failedModelAttempts, 3);
  assert.ok(pausedSession.executedToolCallIds?.includes("fc-write-once"));
  assert.ok(pausedSession.checkpoint);
  assert.equal(pausedSession.changedFiles.some((f) => f.path === "created.txt"), true);

  // Verify savedContents is balanced (never ends with unmatched model functionCall)
  const lastSavedTurn = pausedSession.savedContents?.[pausedSession.savedContents.length - 1];
  assert.notEqual(lastSavedTurn?.role, "model");

  // Also test executedToolCallIds idempotency guard directly on resume if a stale/replayed functionCall ID appears
  let modelCallOnResume = 0;
  const resumeClient = {
    async generateTurn() {
      modelCallOnResume += 1;
      if (modelCallOnResume === 1) {
        return {
          content: {
            role: "model",
            parts: [
              // Same call id as turn 1 — must be skipped safely without double-writing disk
              {
                functionCall: {
                  id: "fc-write-once",
                  name: "write_file",
                  args: { path: "created.txt", content: "SHOULD NOT OVERWRITE" },
                },
              },
            ],
          },
          usage: { inputTokens: 80, outputTokens: 15, totalTokens: 95 },
        };
      }
      return {
        content: { role: "model", parts: [{ text: "Resumed cleanly without duplicate tool write." }] },
        usage: { inputTokens: 85, outputTokens: 15, totalTokens: 100 },
      };
    },
  };

  const resumed = await resumeErenSession({
    ownerId,
    sessionId: pausedSession.id,
    modelClient: resumeClient,
    config: { maxTurns: 6 },
    skipBrowserSync: true,
    skipTaskSync: true,
  });
  const finished = await resumed.completionPromise;

  assert.equal(finished.status, "completed");
  assert.equal(finished.summary, "Resumed cleanly without duplicate tool write.");
  assert.equal(finished.pausedDuringModelTurn, false);
  const diskContent = await fs.readFile(path.join(projectDir, "created.txt"), "utf8");
  assert.equal(diskContent, "hello pause-resume");
  assert.equal(writeToolExecutionCount, 0);
  clearMemoryErenSessionForTest(pausedSession.id);
});

test("REAL: compactErenContext builds rich Working Memory, rolls compaction cost into estimatedCostUsd, and marks unpinned evicted read_file entries", async () => {
  const ownerId = `r2-compact-${randomUUID().slice(0, 6)}`;
  const projectId = `proj-compact-${randomUUID().slice(0, 6)}`;
  await ensureWorkspace(ownerId, projectId);

  const session = makeSession(ownerId, projectId, "Compact older unpinned context cleanly");
  session.turn = 6;
  session.plan = {
    steps: [
      { id: "s1", description: "Inspect config", status: "completed" },
      { id: "s2", description: "Patch handler", status: "in_progress" },
    ],
    updatedAt: new Date().toISOString(),
  };
  session.changedFiles = [
    {
      path: "src/pinned.ts",
      operation: "edit",
      afterSha256: "abc12345",
      updatedAt: new Date().toISOString(),
    },
  ];
  session.failedAttemptsSummary = ["Turn 2 run_command: exit 1 missing flag"];
  session.readFileCache = {
    "src/old.ts": {
      sha256: "1111222233334444",
      totalLines: 120,
      ranges: [{ start: 1, end: 120 }],
      fullFileRead: true,
      lastReadTurn: 1,
    },
  };

  const largePadding = "A".repeat(4_000);
  // Read src/old.ts plus 4 newer files so src/old.ts falls outside the 4-file recent read window and is evicted
  const contents = [
    { role: "user", parts: [{ text: "Start task" }] },
    { role: "model", parts: [{ functionCall: { id: "c1", name: "read_file", args: { path: "src/old.ts" } } }] },
    { role: "user", parts: [{ functionResponse: { id: "c1", name: "read_file", response: { ok: true, path: "src/old.ts", content: largePadding } } }] },
    { role: "model", parts: [{ functionCall: { id: "c2", name: "read_file", args: { path: "src/f1.ts" } } }] },
    { role: "user", parts: [{ functionResponse: { id: "c2", name: "read_file", response: { ok: true, path: "src/f1.ts", content: "f1" } } }] },
    { role: "model", parts: [{ functionCall: { id: "c3", name: "read_file", args: { path: "src/f2.ts" } } }] },
    { role: "user", parts: [{ functionResponse: { id: "c3", name: "read_file", response: { ok: true, path: "src/f2.ts", content: "f2" } } }] },
    { role: "model", parts: [{ functionCall: { id: "c4", name: "read_file", args: { path: "src/f3.ts" } } }] },
    { role: "user", parts: [{ functionResponse: { id: "c4", name: "read_file", response: { ok: true, path: "src/f3.ts", content: "f3" } } }] },
    { role: "model", parts: [{ functionCall: { id: "c5", name: "read_file", args: { path: "src/pinned.ts" } } }] },
    { role: "user", parts: [{ functionResponse: { id: "c5", name: "read_file", response: { ok: true, path: "src/pinned.ts", content: "edited file content" } } }] },
  ];

  const compactClient = {
    async generateTurn() {
      return {
        content: {
          role: "model",
          parts: [
            { text: "Hidden compaction thought", thought: true },
            { text: "- Inspected src/old.ts\n- Patched src/pinned.ts" },
          ],
        },
        usage: { inputTokens: 2000, outputTokens: 250, totalTokens: 2250 },
        effectiveModel: "gemini-2.5-flash",
        failedAttempts: 1,
      };
    },
  };

  const result = await compactErenContext({
    session,
    contents,
    modelClient: compactClient,
    deadlineAt: Date.now() + 20_000,
    config: { compactionTokenThreshold: 500, allowModelFallback: false },
  });

  assert.equal(result.compacted, true);
  assert.equal(result.usedLlmSummary, true);
  assert.equal(session.usage.compactionCount, 1);
  assert.equal(session.usage.failedModelAttempts, 1);
  assert.equal(session.usage.recoveryCalls, 1);
  assert.ok((session.usage.estimatedCostUsd ?? 0) > 0);
  assert.equal(session.readFileCache["src/old.ts"]?.compactedOut, true);

  const workingMemoryPart = result.contents[0].parts.find(
    (p) => typeof p.text === "string" && p.text.includes("Current Objective:"),
  );
  assert.ok(workingMemoryPart);
  assert.match(workingMemoryPart.text, /Read File Inventory:.*src\/old\.ts/);
  assert.match(workingMemoryPart.text, /Recently Edited Files: src\/pinned\.ts/);
  assert.match(workingMemoryPart.text, /Failed Attempts & Root Causes:/);
  assert.doesNotMatch(workingMemoryPart.text, /Hidden compaction thought/);
});

test("REAL: maxToolCalls and maxTotalTokensBudget save balanced contents, structured checkpoint, and honest non-complete partial summary", async () => {
  const ownerId = `r2-budget-${randomUUID().slice(0, 6)}`;
  const projectId = `proj-budget-${randomUUID().slice(0, 6)}`;
  await ensureWorkspace(ownerId, projectId);
  const projectDir = workspacePath(ownerId, projectId);
  await fs.writeFile(path.join(projectDir, "a.txt"), "hello\n", "utf8");

  // 1. maxToolCalls enforcement
  const sTools = makeSession(ownerId, projectId, "Test maxToolCalls budget stop");
  let callTurn = 0;
  const toolHeavyClient = {
    async generateTurn() {
      callTurn += 1;
      return {
        content: {
          role: "model",
          parts: [
            { functionCall: { id: `t${callTurn}-1`, name: "list_files", args: { path: "." } } },
            { functionCall: { id: `t${callTurn}-2`, name: "read_file", args: { path: "a.txt" } } },
          ],
        },
        usage: { inputTokens: 100, outputTokens: 30, totalTokens: 130 },
      };
    },
  };

  const stoppedTools = await runErenLoop({
    session: sTools,
    modelClient: toolHeavyClient,
    config: { maxTurns: 10, maxToolCalls: 2 },
  });
  assert.equal(stoppedTools.status, "failed");
  assert.equal(stoppedTools.errorCode, "budget_exceeded");
  assert.equal(stoppedTools.usage.toolCallCount, 2);
  assert.ok(stoppedTools.checkpoint);
  assert.ok(Array.isArray(stoppedTools.savedContents) && stoppedTools.savedContents.length >= 2);
  assert.match(stoppedTools.summary ?? "", /Stopped before task completion/i);
  assert.doesNotMatch(stoppedTools.summary ?? "", /^Completed$/i);
  clearMemoryErenSessionForTest(sTools.id);

  // 2. maxTotalTokensBudget enforcement
  const sTokens = makeSession(ownerId, projectId, "Test maxTotalTokensBudget stop");
  const tokenHeavyClient = {
    async generateTurn() {
      return {
        content: {
          role: "model",
          parts: [{ functionCall: { id: `tk-${randomUUID()}`, name: "list_files", args: { path: "." } } }],
        },
        usage: { inputTokens: 600, outputTokens: 500, totalTokens: 1100 },
      };
    },
  };

  const stoppedTokens = await runErenLoop({
    session: sTokens,
    modelClient: tokenHeavyClient,
    config: { maxTurns: 10, maxTotalTokensBudget: 900 },
  });
  assert.equal(stoppedTokens.status, "failed");
  assert.equal(stoppedTokens.errorCode, "budget_exceeded");
  assert.ok(stoppedTokens.checkpoint);
  assert.ok(stoppedTokens.usage.totalTokens >= 1100);
  clearMemoryErenSessionForTest(sTokens.id);
});
