import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { promises as fs } from "node:fs";
import path from "node:path";

import { ensureWorkspace } from "../test-dist/local-workspace.mjs";
import { GeminiProvider } from "../test-dist/gemini-provider.mjs";
import { GeminiKeyManager } from "../test-dist/gemini-key-manager.mjs";
import {
  ErenGeminiClient,
  McpApprovalRequiredError,
  McpSchemaValidationError,
  McpSecurityError,
  McpUnavailableError,
  assertErenSafePath,
  buildToolResponseParts,
  classifyToolError,
  classifyToolOutcomeContract,
  clearMemoryErenSessionForTest,
  createInitialErenSessionState,
  executeErenToolCall,
  executeWebFetch,
  executeWebSearch,
  getErenFunctionDeclarations,
  parseGeminiSseStream,
  resumeErenSession,
  startErenSession,
  stopProcessesForProject,
  validateErenToolArguments,
  verifyAndPushToolResponses,
} from "../test-dist/eren.mjs";

function makeSession(ownerId, projectId, task = "Reliability verification run") {
  return createInitialErenSessionState({
    ownerId,
    workspaceOwnerId: ownerId,
    workspaceId: `ws-${ownerId}`,
    projectId,
    task,
  });
}

async function withShellMode(fn) {
  const prev = process.env.EREN_TERMINAL_MODE;
  process.env.EREN_TERMINAL_MODE = "shell";
  try {
    return await fn();
  } finally {
    if (prev === undefined) {
      delete process.env.EREN_TERMINAL_MODE;
    } else {
      process.env.EREN_TERMINAL_MODE = prev;
    }
  }
}

// ============================================================================
// LEVEL 1: MOCKED — Strict Contracts, Schema Validation, Provider & SSE Stream
// ============================================================================

test("[MOCKED] Centralized schema validator validates all 73 tool declarations and catches missing/malformed inputs", () => {
  const declarations = getErenFunctionDeclarations();
  assert.ok(declarations.length >= 73, `Expected >=73 declared tools, got ${declarations.length}`);

  // 1. Unknown tool -> unknown_tool (BLOCKED)
  const unknown = validateErenToolArguments("non_existent_tool_xyz", {}, declarations);
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, "unknown_tool");
  assert.match(unknown.error, /Unknown or disallowed tool/i);

  // 2. Non-object args -> validation_failure
  const arrayArgs = validateErenToolArguments("read_file", ["invalid"], declarations);
  assert.equal(arrayArgs.ok, false);
  assert.equal(arrayArgs.code, "validation_failure");

  // 3. Semantic contracts for set_env, db_execute, execute_mcp_tool, run_check, edit_file, rename_file
  assert.equal(validateErenToolArguments("set_env", {}, declarations).ok, false);
  assert.equal(validateErenToolArguments("set_env", { key: "MY_VAR", value: "abc" }, declarations).ok, true);
  assert.equal(validateErenToolArguments("set_env", { key: "MY_VAR", value: "" }, declarations).ok, true);
  assert.equal(validateErenToolArguments("set_env", { list: true }, declarations).ok, true);

  assert.equal(validateErenToolArguments("db_execute", {}, declarations).ok, false);
  assert.equal(validateErenToolArguments("db_execute", { query: "SELECT 1;" }, declarations).ok, true);
  assert.equal(validateErenToolArguments("db_execute", { reset: true }, declarations).ok, true);

  const badMcpJson = validateErenToolArguments(
    "execute_mcp_tool",
    { capability_id: "mcp.demo.tool", arguments_json: "{broken json" },
    declarations,
  );
  assert.equal(badMcpJson.ok, false);
  assert.match(badMcpJson.error, /invalid JSON/i);

  const badCheck = validateErenToolArguments("run_check", { check: "arbitrary" }, declarations);
  assert.equal(badCheck.ok, false);
  assert.match(badCheck.error, /Invalid check/i);

  const nanLine = validateErenToolArguments("read_file", { path: "index.html", start_line: Number.NaN }, declarations);
  assert.equal(nanLine.ok, false);

  // 4. Empty string is explicitly permitted for content/new_string
  assert.equal(validateErenToolArguments("write_file", { path: "empty.txt", content: "" }, declarations).ok, true);
  assert.equal(
    validateErenToolArguments("edit_file", { path: "a.txt", old_string: "foo", new_string: "" }, declarations).ok,
    true,
  );
  assert.equal(
    validateErenToolArguments("edit_file", { path: "a.txt", old_string: "", new_string: "bar" }, declarations).ok,
    false,
  );
});

test("[MOCKED] Strict outcome contract enforces all 7 execution states and never coerces missing ok to SUCCESS", () => {
  // Omitting ok MUST NOT pass as SUCCESS
  const missingOk = classifyToolOutcomeContract("start_process", { name: "dev", port: 3000 });
  assert.equal(missingOk.ok, false);
  assert.equal(missingOk.executionState, "FAILED");
  assert.match(missingOk.reason, /omitted required ok=true/i);

  // Explicit ok: true -> SUCCESS
  assert.equal(classifyToolOutcomeContract("write_file", { ok: true, path: "a.txt" }).executionState, "SUCCESS");

  // Unavailable/skipped browser verification -> NOT_VERIFIED (ok: false)
  for (const browserTool of ["preview_check", "preview_screenshot", "preview_interact"]) {
    const res = classifyToolOutcomeContract(browserTool, {
      ok: true,
      available: false,
      skipped: true,
      reason: "NOT VERIFIED: missing chromium",
    });
    assert.equal(res.ok, false);
    assert.equal(res.executionState, "NOT_VERIFIED");
    assert.equal(res.errorCategory, "infrastructure_unavailable");
  }

  // Titan partial -> PARTIAL (ok: false)
  const titanPartial = classifyToolOutcomeContract("summon_titan", {
    ok: false,
    report: { status: "partial", summary: "Ran out of turns" },
  });
  assert.equal(titanPartial.ok, false);
  assert.equal(titanPartial.executionState, "PARTIAL");

  // File lock -> BLOCKED (ok: false)
  const lockBlocked = classifyToolOutcomeContract("write_file", {
    ok: false,
    code: "FILE_LOCK_CONFLICT",
    error: "locked",
  });
  assert.equal(lockBlocked.ok, false);
  assert.equal(lockBlocked.executionState, "BLOCKED");
  assert.equal(lockBlocked.errorCategory, "lock_conflict");

  // Timeout -> TIMEOUT
  const timedOut = classifyToolOutcomeContract("run_check", { ok: false, timedOut: true, stderr: "timeout" });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.executionState, "TIMEOUT");

  // Interrupted -> CANCELLED
  const cancelled = classifyToolOutcomeContract("run_command", { ok: false, interrupted: true });
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.executionState, "CANCELLED");

  // classifyToolError classifies 401 vs 429 vs AbortError accurately
  const abortClass = classifyToolError(new DOMException("aborted", "AbortError"), "web_fetch");
  assert.equal(abortClass.executionState, "CANCELLED");
  const authClass = classifyToolError(Object.assign(new Error("API_KEY_INVALID"), { code: "invalid_configuration" }));
  assert.equal(authClass.executionState, "BLOCKED");
  assert.equal(authClass.errorCategory, "authentication_failure");
});

test("[MOCKED] GeminiProvider & ErenGeminiClient handle single-key 429 inline retry without self-cooldown, SSE errors, malformed chunks, and abort", async () => {
  const originalFetch = globalThis.fetch;

  try {
    // 1. Single-key GeminiProvider recovers on attempt 2 without calling markRateLimited on attempt 1
    let attemptCount = 0;
    let markedRateLimited = 0;
    let markedFailure = 0;
    let markedSuccess = 0;
    let recordedAttempts = 0;
    const singleKeyKm = {
      getStatus: () => ({ configured: 1, available: 1, keys: [{ id: "only-key" }] }),
      acquire: () => ({ id: "only-key", label: "Key-1", secret: "AIzaFakeSingleKey123456" }),
      recordAttempt: () => {
        recordedAttempts += 1;
      },
      markSuccess: () => {
        markedSuccess += 1;
      },
      markRateLimited: () => {
        markedRateLimited += 1;
      },
      markFailure: () => {
        markedFailure += 1;
      },
    };
    const provider = new GeminiProvider(
      [{ id: "gemini-3-flash-preview", displayName: "Flash", provider: "gemini", capabilities: ["fast"], contextWindow: 1_000_000, enabled: true, recommended: true }],
      singleKeyKm,
    );

    globalThis.fetch = async () => {
      attemptCount += 1;
      if (attemptCount === 1) {
        return new Response(JSON.stringify({ error: { message: "rate limit" } }), {
          status: 429,
          headers: { "retry-after": "0" },
        });
      }
      return new Response(
        JSON.stringify({
          candidates: [{ finishReason: "STOP", content: { parts: [{ text: "SINGLE_KEY_RECOVERED" }] } }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const recovered = await provider.chat({
      model: "gemini-3-flash-preview",
      messages: [{ role: "user", content: "ping" }],
    });
    assert.equal(recovered.content, "SINGLE_KEY_RECOVERED");
    assert.equal(attemptCount, 2);
    assert.equal(markedRateLimited, 0, "Intermediate single-key 429 must not trigger self-cooldown");
    assert.equal(markedFailure, 0);
    assert.equal(recordedAttempts, 1);
    assert.equal(markedSuccess, 1);

    // 2. HTTP 401/403 invalid_configuration fails immediately without burning retry budget
    let authAttempts = 0;
    globalThis.fetch = async () => {
      authAttempts += 1;
      return new Response(JSON.stringify({ error: { status: "PERMISSION_DENIED", message: "API key not valid" } }), {
        status: 401,
      });
    };
    await assert.rejects(
      () => provider.chat({ model: "gemini-3-flash-preview", messages: [{ role: "user", content: "hi" }] }),
      (err) => err?.code === "invalid_configuration",
    );
    assert.equal(authAttempts, 1, "Auth failure must fail immediately on single attempt");

    // 3. Streaming SSE: embedded { error } payload is rejected & classified, not swallowed
    const sseErrorStream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            'data: {"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"Quota exceeded mid-stream"}}\n\n',
          ),
        );
        controller.close();
      },
    });
    await assert.rejects(
      () => parseGeminiSseStream(new Response(sseErrorStream, { status: 200 })),
      (err) => err?.code === "rate_limited" && /Quota exceeded/i.test(err.message),
    );

    // 4. Streaming SSE: malformed non-keepalive JSON triggers retryable incomplete_response
    const corruptSse = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"candidates":[{"content":\n\n'));
        controller.close();
      },
    });
    await assert.rejects(
      () => parseGeminiSseStream(new Response(corruptSse, { status: 200 })),
      (err) => err?.code === "incomplete_response",
    );

    // 5. Streaming SSE: GeminiProvider.stream forwards trailing non-newline buffer + final usageMetadata
    const trailingStream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            'data: {"candidates":[{"content":{"parts":[{"text":"Hello "}]}}]}\n\n' +
              'data: {"candidates":[{"finishReason":"STOP","content":{"parts":[{"text":"world"}]}}],"usageMetadata":{"promptTokenCount":12,"candidatesTokenCount":4,"totalTokenCount":16}}',
          ),
        );
        controller.close();
      },
    });
    globalThis.fetch = async () =>
      new Response(trailingStream, { status: 200, headers: { "content-type": "text/event-stream" } });
    const streamedChunks = [];
    const streamRes = await provider.stream(
      {
        model: "gemini-3-flash-preview",
        messages: [{ role: "user", content: "stream" }],
      },
      (token) => {
        streamedChunks.push(token);
      },
    );
    assert.equal(streamedChunks.join(""), "Hello world");
    assert.equal(streamRes.content, "Hello world");
    assert.equal(streamRes.usage?.totalTokens, 16);

    // 6. AbortSignal cancellation during backoff sleep does not spin further attempts
    let cancelAttempts = 0;
    const ac = new AbortController();
    const client = new ErenGeminiClient({
      getStatus: () => ({ configured: 1, available: 1, keys: [] }),
      acquire: () => ({ id: "k-abort", label: "Key-Abort", secret: "AIzaFakeAbortKey12345" }),
      recordAttempt: () => {},
      markSuccess: () => {},
      markFailure: () => {},
      markRateLimited: () => {},
    });
    globalThis.fetch = async () => {
      cancelAttempts += 1;
      setTimeout(() => ac.abort(), 10);
      return new Response(JSON.stringify({ error: { message: "transient 503" } }), { status: 503 });
    };
    await assert.rejects(
      () =>
        client.generateTurn({
          model: "gemini-3-flash-preview",
          systemInstruction: "sys",
          contents: [{ role: "user", parts: [{ text: "hi" }] }],
          tools: [],
          deadlineAt: Date.now() + 10_000,
          signal: ac.signal,
        }),
      (err) => err?.name === "AbortError",
    );
    assert.equal(cancelAttempts, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("[MOCKED] GeminiProvider & ErenGeminiClient failover across bad keys on 401/403 and honor Retry-After timing", async () => {
  const originalFetch = globalThis.fetch;
  try {
    // 1. Multi-key failover across 401 and 403 before succeeding on key 3 (GeminiProvider)
    const leases = [
      { id: "bad-401", label: "K1", secret: "AIzaFakeBadKey401" },
      { id: "bad-403", label: "K2", secret: "AIzaFakeBadKey403" },
      { id: "good-key", label: "K3", secret: "AIzaFakeGoodKey200" },
    ];
    let idx = 0;
    const failedPermanent = [];
    const succeededIds = [];
    const multiKm = {
      getStatus: () => ({ configured: leases.length, available: leases.length - failedPermanent.length, keys: [] }),
      acquire: () => leases[idx++],
      recordAttempt: () => {},
      markSuccess: (id) => succeededIds.push(id),
      markRateLimited: () => {},
      markFailure: (id, permanent) => {
        if (permanent) failedPermanent.push(id);
      },
    };
    const provider = new GeminiProvider(
      [{ id: "gemini-3-flash-preview", displayName: "Flash", provider: "gemini", capabilities: ["fast"], contextWindow: 1_000_000, enabled: true, recommended: true }],
      multiKm,
    );
    globalThis.fetch = async (_url, init) => {
      const apiKey = init?.headers?.["x-goog-api-key"] ?? init?.headers?.get?.("x-goog-api-key");
      if (apiKey === "AIzaFakeBadKey401") {
        return new Response(JSON.stringify({ error: { message: "API_KEY_INVALID" } }), { status: 401 });
      }
      if (apiKey === "AIzaFakeBadKey403") {
        return new Response(JSON.stringify({ error: { message: "Permission denied" } }), { status: 403 });
      }
      return new Response(
        JSON.stringify({
          candidates: [{ finishReason: "STOP", content: { parts: [{ text: "FAILOVER_MULTI_KEY_OK" }] } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const res = await provider.chat({
      model: "gemini-3-flash-preview",
      messages: [{ role: "user", content: "hello" }],
    });
    assert.equal(res.content, "FAILOVER_MULTI_KEY_OK");
    assert.deepEqual(failedPermanent, ["bad-401", "bad-403"]);
    assert.deepEqual(succeededIds, ["good-key"]);

    // 2. ErenGeminiClient also fails over across 401 keys AND honors Retry-After >= 650ms (not clipped to 500ms)
    let erenIdx = 0;
    const erenLeases = [
      { id: "e-bad", label: "E1", secret: "AIzaFakeErenBadKey1" },
      { id: "e-good", label: "E2", secret: "AIzaFakeErenGoodKey2" },
    ];
    const erenFailed = [];
    const erenKm = {
      getStatus: () => ({ configured: 2, available: 2 - erenFailed.length, keys: [] }),
      acquire: () => erenLeases[erenIdx++],
      recordAttempt: () => {},
      markSuccess: () => {},
      markRateLimited: () => {},
      markFailure: (id, permanent) => {
        if (permanent) erenFailed.push(id);
      },
    };
    const client = new ErenGeminiClient(erenKm);
    globalThis.fetch = async (_url, init) => {
      const headers = init?.headers instanceof Headers ? Object.fromEntries(init.headers.entries()) : (init?.headers ?? {});
      if (headers["x-goog-api-key"] === "AIzaFakeErenBadKey1") {
        return new Response(JSON.stringify({ error: { message: "API key not valid" } }), { status: 401 });
      }
      return new Response(
        JSON.stringify({
          candidates: [{ finishReason: "STOP", content: { parts: [{ text: "EREN_FAILOVER_OK" }] } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const turnOut = await client.generateTurn({
      model: "gemini-3-flash-preview",
      systemInstruction: "sys",
      contents: [{ role: "user", parts: [{ text: "hi" }] }],
      tools: [],
      deadlineAt: Date.now() + 10_000,
    });
    assert.equal(turnOut.content.parts[0]?.text, "EREN_FAILOVER_OK");
    assert.deepEqual(erenFailed, ["e-bad"]);

    // 3. Single-key 429 with Retry-After: 1 honors >= 950ms delay (not clipped to 500ms)
    let raAttempts = 0;
    const singleRaKm = {
      getStatus: () => ({ configured: 1, available: 1, keys: [] }),
      acquire: () => ({ id: "ra-1", label: "RA1", secret: "AIzaFakeRetryAfter1" }),
      recordAttempt: () => {},
      markSuccess: () => {},
      markRateLimited: () => {},
      markFailure: () => {},
    };
    const raClient = new ErenGeminiClient(singleRaKm);
    globalThis.fetch = async () => {
      raAttempts += 1;
      if (raAttempts === 1) {
        return new Response(JSON.stringify({ error: { message: "slow down" } }), {
          status: 429,
          headers: { "retry-after": "1" },
        });
      }
      return new Response(
        JSON.stringify({
          candidates: [{ finishReason: "STOP", content: { parts: [{ text: "RETRY_AFTER_RESPECTED" }] } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const t0 = Date.now();
    const raTurn = await raClient.generateTurn({
      model: "gemini-3-flash-preview",
      systemInstruction: "sys",
      contents: [{ role: "user", parts: [{ text: "hi" }] }],
      tools: [],
      deadlineAt: Date.now() + 10_000,
    });
    const elapsedMs = Date.now() - t0;
    assert.equal(raTurn.content.parts[0]?.text, "RETRY_AFTER_RESPECTED");
    assert.equal(raAttempts, 2);
    assert.ok(elapsedMs >= 900, `Expected Retry-After: 1 delay >= 900ms, got ${elapsedMs}ms`);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("[MOCKED] MCP error contracts, web_fetch Retry-After/HTTP errors, and empty web_search rejection", async () => {
  // 1. All 4 MCP exception classes classify cleanly with exact executionState & errorCategory
  const consentErr = classifyToolError(
    new McpApprovalRequiredError({ serverId: "srv-1", toolName: "deploy", schemaHash: "h1" }),
    "execute_mcp_tool",
  );
  assert.equal(consentErr.executionState, "BLOCKED");
  assert.equal(consentErr.errorCategory, "permission_denied");

  const unavailErr = classifyToolError(
    new McpUnavailableError("MCP server offline"),
    "execute_mcp_tool",
  );
  assert.equal(unavailErr.executionState, "BLOCKED");
  assert.equal(unavailErr.errorCategory, "infrastructure_unavailable");

  const schemaErr = classifyToolError(
    new McpSchemaValidationError("create_issue", ["title is required"]),
    "execute_mcp_tool",
  );
  assert.equal(schemaErr.executionState, "FAILED");
  assert.equal(schemaErr.errorCategory, "validation_failure");

  const notFoundErr = classifyToolError(
    new McpSecurityError("MCP tool not registered", "tool_not_found"),
    "execute_mcp_tool",
  );
  assert.equal(notFoundErr.executionState, "FAILED");
  assert.equal(notFoundErr.errorCategory, "not_found");

  const revokedErr = classifyToolError(
    new McpSecurityError("MCP server access revoked", "server_revoked"),
    "execute_mcp_tool",
  );
  assert.equal(revokedErr.executionState, "BLOCKED");
  assert.equal(revokedErr.errorCategory, "permission_denied");

  // 2. web_fetch respects Retry-After header and reports explicit HTTP error on final 404
  const ownerId = `rel-web-${randomUUID().slice(0, 6)}`;
  const projectId = `proj-web-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(ownerId, projectId);
  try {
    const session = makeSession(ownerId, projectId);
    let calls429 = 0;
    const t0 = Date.now();
    const okAfter429 = await executeWebFetch({
      session,
      args: { url: "https://example.org/ra" },
      hooks: {
        lookupAll: async () => [{ address: "93.184.216.34", family: 4 }],
        performHttpsGet: async () => {
          calls429 += 1;
          if (calls429 === 1) {
            return {
              statusCode: 429,
              headers: { "content-type": "text/plain", "retry-after": "0.15" },
              body: Buffer.from("slow down"),
              truncatedByBytes: false,
            };
          }
          return {
            statusCode: 200,
            headers: { "content-type": "text/plain" },
            body: Buffer.from("OK_AFTER_RA"),
            truncatedByBytes: false,
          };
        },
      },
    });
    assert.equal(okAfter429.ok, true);
    assert.ok(Date.now() - t0 >= 120, "Expected web_fetch Retry-After delay >= 120ms");

    const notFoundFetch = await executeWebFetch({
      session,
      args: { url: "https://example.org/missing" },
      hooks: {
        lookupAll: async () => [{ address: "93.184.216.34", family: 4 }],
        performHttpsGet: async () => ({
          statusCode: 404,
          headers: { "content-type": "text/plain" },
          body: Buffer.from("Not Found"),
          truncatedByBytes: false,
        }),
      },
    });
    assert.equal(notFoundFetch.ok, false);
    assert.match(String(notFoundFetch.error), /HTTP 404/);

    // 3. web_search rejects empty answer + zero sources instead of coercing to ok=true
    const emptySearch = await executeWebSearch({
      session,
      args: { query: "nonexistent answer" },
      config: {
        executeWebSearch: async () => ({
          answer: "   ",
          sources: [],
        }),
      },
    });
    assert.equal(emptySearch.ok, false);
    assert.match(String(emptySearch.error), /empty answer/i);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("[MOCKED] Retry-safe web_fetch retries HTTP 503 transients; mutating tools never blind-retry", async () => {
  const ownerId = `rel-m-${randomUUID().slice(0, 6)}`;
  const projectId = `proj-m-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(ownerId, projectId);
  const session = makeSession(ownerId, projectId);

  try {
    let calls = 0;
    const out = await executeWebFetch({
      session,
      args: { url: "https://example.org/status" },
      hooks: {
        lookupAll: async () => [{ address: "93.184.216.34", family: 4 }],
        performHttpsGet: async () => {
          calls += 1;
          if (calls < 3) {
            return {
              statusCode: 503,
              headers: { "content-type": "text/plain" },
              body: Buffer.from("upstream overloaded"),
              truncatedByBytes: false,
            };
          }
          return {
            statusCode: 200,
            headers: { "content-type": "text/plain" },
            body: Buffer.from("RECOVERED_WEB_FETCH"),
            truncatedByBytes: false,
          };
        },
      },
    });
    assert.equal(out.ok, true);
    assert.equal(out.attemptCount, 3);
    assert.equal(calls, 3);
    assert.match(String(out.content), /RECOVERED_WEB_FETCH/);

    // Transient search recovery on executeWebSearch
    let searchCalls = 0;
    const searchOut = await executeWebSearch({
      session,
      args: { query: "reliable agents" },
      config: {
        executeWebSearch: async () => {
          searchCalls += 1;
          if (searchCalls === 1) {
            throw Object.assign(new Error("ECONNRESET socket hang up"), { code: "ECONNRESET" });
          }
          return {
            answer: "Found result after retry.",
            sources: [{ title: "Doc", url: "https://example.org/doc" }],
          };
        },
      },
    });
    assert.equal(searchOut.ok, true);
    assert.equal(searchOut.attemptCount, 2);
    assert.equal(searchCalls, 2);

    // Mutating edit_file without reading first fails once (never blindly retried or coerced)
    const readSet = new Set();
    await fs.writeFile(path.join(rootDir, "sample.txt"), "hello\n", "utf8");
    const editFail = await executeErenToolCall({
      session,
      readSet,
      toolName: "edit_file",
      args: { path: "sample.txt", old_string: "hello", new_string: "world" },
      toolCallId: "tc-edit-fail",
    });
    assert.equal(editFail.ok, false);
    assert.equal(editFail.executionState, "FAILED");
    assert.ok(editFail.executionId.startsWith("exec_edit_file_"));
    const trace = session.toolExecutionTraces?.find((t) => t.executionId === editFail.executionId);
    assert.equal(trace?.attemptCount, 1);
    assert.equal(trace?.ok, false);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

// ============================================================================
// LEVEL 2: INTEGRATION_VERIFIED — Real Workspace, SQLite DB, Terminal, Check & Browser
// ============================================================================

test("[INTEGRATION_VERIFIED] Real workspace lifecycle across file, code-intel, env/secret redaction, sqlite db, terminal, run_check, and browser preview tools", async () => {
  const ownerId = `rel-int-${randomUUID().slice(0, 8)}`;
  const projectId = `proj-int-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(ownerId, projectId);
  const session = makeSession(ownerId, projectId);
  const readSet = new Set();

  try {
    await withShellMode(async () => {
      // 1. Write package.json, src app, and real test file
      const pkg = await executeErenToolCall({
        session,
        readSet,
        toolName: "write_file",
        args: {
          path: "package.json",
          content: JSON.stringify({ name: "rel-int-app", version: "1.0.0", type: "module" }, null, 2),
        },
      });
      assert.equal(pkg.ok, true);
      assert.equal(pkg.executionState, "SUCCESS");

      const code = await executeErenToolCall({
        session,
        readSet,
        toolName: "write_file",
        args: {
          path: "math.mjs",
          content: "export function add(a, b) {\n  return a + b;\n}\n",
        },
      });
      assert.equal(code.ok, true);

      const html = await executeErenToolCall({
        session,
        readSet,
        toolName: "write_file",
        args: {
          path: "index.html",
          content:
            "<!doctype html><html><head><title>Reliability App</title></head><body><main><h1>Reliability OK</h1><button id=\"btn\" onclick=\"document.querySelector('#out').textContent='clicked'\">Click</button><p id=\"out\">idle</p></main></body></html>",
        },
      });
      assert.equal(html.ok, true);

      const testFile = await executeErenToolCall({
        session,
        readSet,
        toolName: "write_file",
        args: {
          path: "math.test.mjs",
          content:
            "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from './math.mjs';\ntest('adds numbers', () => { assert.equal(add(2, 3), 5); });\n",
        },
      });
      assert.equal(testFile.ok, true);

      // 2. read_file, edit_file, multi_edit, list_files, search_files, code_outline, find_references, get_diagnostics, review_changes
      const readRes = await executeErenToolCall({ session, readSet, toolName: "read_file", args: { path: "math.mjs" } });
      assert.equal(readRes.ok, true);

      const editRes = await executeErenToolCall({
        session,
        readSet,
        toolName: "edit_file",
        args: { path: "math.mjs", old_string: "return a + b;", new_string: "return Number(a) + Number(b);" },
      });
      assert.equal(editRes.ok, true);

      const listRes = await executeErenToolCall({ session, readSet, toolName: "list_files", args: { path: "." } });
      assert.equal(listRes.ok, true);

      const searchRes = await executeErenToolCall({ session, readSet, toolName: "search_files", args: { query: "Number(a)" } });
      assert.equal(searchRes.ok, true);

      const outlineRes = await executeErenToolCall({ session, readSet, toolName: "code_outline", args: { path: "math.mjs" } });
      assert.equal(outlineRes.ok, true);

      const refsRes = await executeErenToolCall({ session, readSet, toolName: "find_references", args: { symbol: "add" } });
      assert.equal(refsRes.ok, true);

      const reviewRes = await executeErenToolCall({ session, readSet, toolName: "review_changes", args: {} });
      assert.equal(reviewRes.ok, true);

      // 3. set_env stores & redacts secrets
      const secretVal = `rel_secret_${randomUUID()}`;
      const envSet = await executeErenToolCall({
        session,
        readSet,
        toolName: "set_env",
        args: { key: "MY_API_TOKEN", value: secretVal },
      });
      assert.equal(envSet.ok, true);
      assert.equal(envSet.result.redacted, true);

      // 4. db_execute + db_inspect (real SQLite)
      const sqlCreate = await executeErenToolCall({
        session,
        readSet,
        toolName: "db_execute",
        args: { query: "CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT); INSERT INTO items (label) VALUES ('alpha');" },
      });
      assert.equal(sqlCreate.ok, true);
      const dbInfo = await executeErenToolCall({ session, readSet, toolName: "db_inspect", args: {} });
      assert.equal(dbInfo.ok, true);

      // 5. run_command + real start_process / read_process_logs / stop_process
      const cmdRes = await executeErenToolCall({
        session,
        readSet,
        toolName: "run_command",
        args: { command: "node -e \"console.log('REL_CMD_OK')\"" },
      });
      assert.equal(cmdRes.ok, true);
      assert.match(String(cmdRes.result.stdout), /REL_CMD_OK/);

      const procStart = await executeErenToolCall({
        session,
        readSet,
        toolName: "start_process",
        args: { name: "rel-srv", command: "sleep 3" },
      });
      assert.equal(procStart.ok, true);
      assert.equal(procStart.executionState, "SUCCESS");

      const procLogs = await executeErenToolCall({
        session,
        readSet,
        toolName: "read_process_logs",
        args: { name: "rel-srv", tail: 10 },
      });
      assert.equal(procLogs.ok, true);
      assert.equal(procLogs.result.found, true);

      const procStop = await executeErenToolCall({
        session,
        readSet,
        toolName: "stop_process",
        args: { name: "rel-srv" },
      });
      assert.equal(procStop.ok, true);

      // Stopping again when not running MUST be FAILED (ok: false), not fake SUCCESS
      const missingStop = await executeErenToolCall({
        session,
        readSet,
        toolName: "stop_process",
        args: { name: "rel-srv" },
      });
      assert.equal(missingStop.ok, false);
      assert.equal(missingStop.executionState, "FAILED");

      // 6. run_check(test) executes real test & passes quality gate
      const testCheck = await executeErenToolCall({
        session,
        readSet,
        toolName: "run_check",
        args: { check: "test" },
      });
      assert.equal(testCheck.ok, true);
      assert.equal(testCheck.executionState, "SUCCESS");

      // 7. Browser preview tools (honest check: PASS if Chromium available, NOT_VERIFIED if missing)
      const prevCheck = await executeErenToolCall({
        session,
        readSet,
        toolName: "preview_check",
        args: { path: "index.html", viewport: "desktop" },
      });
      if (prevCheck.result.available === false) {
        assert.equal(prevCheck.ok, false);
        assert.equal(prevCheck.executionState, "NOT_VERIFIED");
      } else {
        assert.equal(prevCheck.ok, true);
        assert.equal(prevCheck.executionState, "SUCCESS");
      }

      // 8. Secret value must never leak into toolExecutionTraces
      const serializedTraces = JSON.stringify(session.toolExecutionTraces ?? []);
      assert.equal(serializedTraces.includes(secretVal), false);
      assert.ok((session.toolExecutionTraces?.length ?? 0) >= 15);
      for (const t of session.toolExecutionTraces ?? []) {
        assert.ok(t.executionId);
        assert.ok(t.executionState);
      }
    });
  } finally {
    stopProcessesForProject(projectId);
    rmSync(rootDir, { recursive: true, force: true });
  }
});

// ============================================================================
// LEVEL 3: E2E_VERIFIED — Multi-turn Orchestration, Delivery & Non-Masking Replay
// ============================================================================

test("[E2E_VERIFIED] Multi-turn startErenSession delivers verified functionResponses and resume replay only skips prior SUCCESS", async () => {
  const ownerId = `rel-e2e-${randomUUID().slice(0, 8)}`;
  const projectId = `proj-e2e-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(ownerId, projectId);
  let sessionId = "";
  let sessionObj = null;

  try {
    let turnIndex = 0;
    const observedFunctionResponses = [];

    const mockClient = {
      async generateTurn(req) {
        turnIndex += 1;
        // Inspect functionResponses delivered back to Eren on turn >= 2
        const lastUser = req.contents.at(-1);
        if (lastUser?.role === "user") {
          for (const part of lastUser.parts ?? []) {
            if (part.functionResponse) {
              observedFunctionResponses.push(part.functionResponse);
            }
          }
        }

        if (turnIndex === 1) {
          return {
            content: {
              role: "model",
              parts: [
                {
                  functionCall: {
                    id: "fc-bad-check",
                    name: "run_check",
                    args: { check: "not_allowed" },
                  },
                },
                {
                  functionCall: {
                    id: "fc-write-e2e",
                    name: "write_file",
                    args: { path: "e2e.txt", content: "initial e2e payload" },
                  },
                },
              ],
            },
            usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
          };
        }

        if (turnIndex === 2) {
          return {
            content: {
              role: "model",
              parts: [
                {
                  functionCall: {
                    id: "fc-read-e2e",
                    name: "read_file",
                    args: { path: "e2e.txt" },
                  },
                },
              ],
            },
            usage: { inputTokens: 120, outputTokens: 15, totalTokens: 135 },
          };
        }

        return {
          content: {
            role: "model",
            parts: [{ text: "Created and verified e2e.txt cleanly." }],
          },
          usage: { inputTokens: 140, outputTokens: 15, totalTokens: 155 },
        };
      },
    };

    const started = await startErenSession({
      ownerId,
      projectId,
      task: "Create e2e.txt and verify it",
      modelClient: mockClient,
      config: { maxTurns: 5, disableAutoMemory: true },
    });
    sessionId = started.session.id;
    sessionObj = await started.completionPromise;

    assert.equal(sessionObj.status, "completed");
    assert.equal(observedFunctionResponses.length, 3);

    const badResp = observedFunctionResponses.find((r) => r.id === "fc-bad-check");
    const writeResp = observedFunctionResponses.find((r) => r.id === "fc-write-e2e");
    const readResp = observedFunctionResponses.find((r) => r.id === "fc-read-e2e");
    assert.equal(badResp?.response?.ok, false);
    assert.equal(badResp?.response?.executionState, "FAILED");
    assert.equal(badResp?.response?.errorCategory, "validation_failure");
    assert.equal(writeResp?.response?.ok, true);
    assert.equal(writeResp?.response?.executionState, "SUCCESS");
    assert.equal(readResp?.response?.ok, true);
    assert.match(String(readResp?.response?.content), /initial e2e payload/);

    // Every trace recorded for this run MUST have deliveredToCaller === true
    // and strict boolean fidelity (resultValidated === true ONLY on SUCCESS)
    assert.equal((sessionObj.toolExecutionTraces ?? []).length, 3);
    for (const tr of sessionObj.toolExecutionTraces ?? []) {
      assert.equal(tr.deliveredToCaller, true, `Trace ${tr.executionId} must be marked deliveredToCaller`);
      assert.equal(tr.resultValidated, tr.executionState === "SUCCESS");
    }

    // Resume safety check: ONLY fc-write-e2e (SUCCESS) enters executedToolCallIds; fc-bad-check (FAILED) MUST NOT!
    assert.equal(sessionObj.executedToolCallIds?.includes("fc-write-e2e"), true);
    assert.equal(sessionObj.executedToolCallIds?.includes("fc-bad-check"), false);
    assert.equal(sessionObj.recordedToolOutcomes?.["fc-bad-check"]?.ok, false);

    // Explicitly verify non-serializable tool response updates trace to FAILED/result_delivery_failure and throws without marking delivered
    const deliverySession = makeSession(ownerId, projectId);
    deliverySession.toolExecutionTraces = [
      {
        executionId: "exec_circ_1",
        toolCallId: "fc-circ",
        toolName: "list_files",
        idempotencyKey: "k-circ",
        executionState: "SUCCESS",
        ok: true,
        invoked: true,
        validated: true,
        authenticated: true,
        completed: true,
        resultValidated: true,
        deliveredToCaller: false,
        attemptCount: 1,
        durationMs: 1,
        startedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
      },
    ];
    const circularObj = { ok: true };
    circularObj.self = circularObj;
    assert.throws(
      () =>
        verifyAndPushToolResponses({
          session: deliverySession,
          contents: [],
          outcomes: [
            {
              call: { id: "fc-circ", name: "list_files", args: {} },
              executionId: "exec_circ_1",
              executionState: "SUCCESS",
              ok: true,
              result: circularObj,
            },
          ],
        }),
      (err) => err?.code === "result_delivery_failure",
    );
    const circTrace = deliverySession.toolExecutionTraces[0];
    assert.equal(circTrace.ok, false);
    assert.equal(circTrace.executionState, "FAILED");
    assert.equal(circTrace.errorCategory, "result_delivery_failure");
    assert.equal(circTrace.deliveredToCaller, false);
  } finally {
    if (sessionId) clearMemoryErenSessionForTest(sessionId);
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("[INTEGRATION_VERIFIED] Terminal run_command AbortSignal produces CANCELLED executionState and non-completed trace", async () => {
  const ownerId = `rel-abort-${randomUUID().slice(0, 8)}`;
  const projectId = `proj-abort-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(ownerId, projectId);
  const session = makeSession(ownerId, projectId);
  const readSet = new Set();

  try {
    await withShellMode(async () => {
      // 1. Mid-execution AbortSignal during run_command -> CANCELLED (never FAILED)
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 80);
      const cancelRes = await executeErenToolCall({
        session,
        readSet,
        toolName: "run_command",
        args: { command: "sleep 3" },
        toolCallId: "tc-abort-cmd",
        signal: ac.signal,
      });
      assert.equal(cancelRes.ok, false);
      assert.equal(cancelRes.executionState, "CANCELLED");
      assert.equal(cancelRes.errorCategory, "cancelled");
      assert.equal(cancelRes.result.interrupted, true);
      const tr = session.toolExecutionTraces?.find((t) => t.executionId === cancelRes.executionId);
      assert.equal(tr?.executionState, "CANCELLED");
      assert.equal(tr?.completed, false);
      assert.equal(tr?.resultValidated, false);

      // 2. Pre-aborted signal throws AbortError cleanly with invoked=false trace
      const preAc = new AbortController();
      preAc.abort();
      await assert.rejects(
        () =>
          executeErenToolCall({
            session,
            readSet,
            toolName: "list_files",
            args: {},
            toolCallId: "tc-pre-abort",
            signal: preAc.signal,
          }),
        (err) => err?.name === "AbortError",
      );
      const preTr = session.toolExecutionTraces?.find((t) => t.toolCallId === "tc-pre-abort");
      assert.equal(preTr?.executionState, "CANCELLED");
      assert.equal(preTr?.invoked, false);
    });
  } finally {
    stopProcessesForProject(projectId);
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("[E2E_VERIFIED] Pause and resume replay skips prior SUCCESS calls without masking prior FAILED calls", async () => {
  const ownerId = `rel-resume-${randomUUID().slice(0, 8)}`;
  const projectId = `proj-resume-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(ownerId, projectId);
  let sessionId = "";

  try {
    let phase = 1;
    let turn = 0;
    let resumeResponses = [];

    const mockClient = {
      async generateTurn(req) {
        turn += 1;
        if (phase === 1) {
          if (turn === 1) {
            return {
              content: {
                role: "model",
                parts: [
                  {
                    functionCall: {
                      id: "call-ok-once",
                      name: "write_file",
                      args: { path: "note.txt", content: "v1-original" },
                    },
                  },
                  {
                    functionCall: {
                      id: "call-fail-once",
                      name: "edit_file",
                      args: { path: "missing.txt", old_string: "a", new_string: "b" },
                    },
                  },
                ],
              },
            };
          }
          // Turn 2: call ask_user so session cleanly enters waiting_for_user -> can inspect/resume via startErenSession or replay
          return {
            content: {
              role: "model",
              parts: [
                {
                  functionCall: {
                    id: "call-ask-pause",
                    name: "ask_user",
                    args: { question: "Proceed to replay?", options: ["Yes"] },
                  },
                },
              ],
            },
          };
        }

        // Phase 2 (resumed): model attempts duplicate call-ok-once AND retries previously failed call-fail-once
        const lastUser = req.contents.at(-1);
        if (lastUser?.role === "user") {
          for (const p of lastUser.parts ?? []) {
            if (p.functionResponse) resumeResponses.push(p.functionResponse);
          }
        }
        if (turn === 3) {
          // Modify note.txt externally? No, we assert v1-original was preserved and call-ok-once was deduplicated
          return {
            content: {
              role: "model",
              parts: [
                {
                  functionCall: {
                    id: "call-ok-once",
                    name: "write_file",
                    args: { path: "note.txt", content: "v2-should-not-overwrite" },
                  },
                },
                {
                  functionCall: {
                    id: "call-fail-once",
                    name: "edit_file",
                    args: { path: "missing.txt", old_string: "a", new_string: "b" },
                  },
                },
              ],
            },
          };
        }
        return {
          content: {
            role: "model",
            parts: [{ text: "Resume replay verification finished." }],
          },
        };
      },
    };

    const started = await startErenSession({
      ownerId,
      projectId,
      task: "Pause and test replay",
      modelClient: mockClient,
      config: { maxTurns: 6, disableAutoMemory: true },
    });
    sessionId = started.session.id;
    const pausedSession = await started.completionPromise;
    assert.equal(pausedSession.status, "waiting_for_user");

    // Flip into paused state with answer injected into savedContents so resumeErenSession replays cleanly
    phase = 2;
    pausedSession.status = "paused";
    pausedSession.pendingQuestion = undefined;
    pausedSession.savedContents = [
      ...(pausedSession.savedContents ?? []),
      {
        role: "user",
        parts: [
          {
            functionResponse: {
              id: "call-ask-pause",
              name: "ask_user",
              response: { ok: true, answer: "Yes" },
            },
          },
        ],
      },
    ];

    const resumed = await resumeErenSession({
      ownerId,
      sessionId,
      modelClient: mockClient,
      config: { maxTurns: 6, disableAutoMemory: true },
      skipBrowserSync: true,
      skipTaskSync: true,
    });
    const finalSession = await resumed.completionPromise;
    assert.equal(finalSession.status, "completed");

    // 1. write_file ("call-ok-once") MUST NOT overwrite v1-original because it succeeded before pause
    const diskContent = await fs.readFile(path.join(rootDir, "note.txt"), "utf8");
    assert.equal(diskContent, "v1-original");
    const dedupResp = resumeResponses.find((r) => r.id === "call-ok-once");
    assert.equal(dedupResp?.response?.deduplicated, true);
    assert.equal(dedupResp?.response?.alreadyExecuted, true);

    // 2. edit_file ("call-fail-once") MUST NOT be masked by cache; it must genuinely re-execute & report FAILED
    const retriedFailResp = resumeResponses.find((r) => r.id === "call-fail-once");
    assert.equal(retriedFailResp?.response?.ok, false);
    assert.equal(retriedFailResp?.response?.executionState, "FAILED");
    assert.equal(retriedFailResp?.response?.deduplicated, undefined);

    const failTraces = (finalSession.toolExecutionTraces ?? []).filter(
      (t) => t.toolCallId === "call-fail-once",
    );
    assert.equal(failTraces.length, 2, "Failed tool call must be genuinely re-invoked on resume");
  } finally {
    if (sessionId) clearMemoryErenSessionForTest(sessionId);
    rmSync(rootDir, { recursive: true, force: true });
  }
});

// ============================================================================
// REAL GOOGLE AI STUDIO CREDENTIAL CHECK (Honest NOT_VERIFIED if unconfigured)
// ============================================================================

test("[LIVE_API_CHECK] GeminiKeyManager reports configured env credential availability honestly without mocking success", () => {
  const km = new GeminiKeyManager();
  const status = km.getStatus();
  assert.equal(typeof status.configured, "number");
  assert.equal(typeof status.available, "number");

  // Confirm that acquiring without valid configured credentials returns undefined / NOT_VERIFIED cleanly
  if (status.configured === 0) {
    const lease = km.acquire();
    assert.equal(lease, undefined);
    assert.equal(status.available, 0);
  } else {
    assert.ok(status.keys.every((k) => !/AIza[0-9A-Za-z_-]{20,}/.test(JSON.stringify(k))));
    assert.ok(status.keys.every((k) => !/AQ\.[0-9A-Za-z_-]{20,}/.test(JSON.stringify(k))));
  }
});
