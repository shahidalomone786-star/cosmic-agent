import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import express from "express";

import {
  ensureWorkspace,
  writeWorkspaceFile,
} from "../test-dist/local-workspace.mjs";
import {
  ErenGeminiClient,
  clearClientSessionRegistryForTest,
  clearMemoryErenSessionForTest,
  erenRouter,
  getErenSystemPrompt,
  startErenSession,
} from "../test-dist/eren.mjs";

async function createWorkspace(ownerId, projectId) {
  const rootDir = await ensureWorkspace(ownerId, projectId);
  await writeWorkspaceFile(ownerId, projectId, "src/index.ts", "export const ok = true;\n");
  return rootDir;
}

function createExpressApp(ownerId) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.authUser = {
      id: ownerId,
      email: "test7a@example.com",
      name: "Tester 7A",
      avatarUrl: null,
    };
    next();
  });
  app.use("/api", erenRouter);
  return app;
}

test("EREN 7A: two parallel POST /api/eren/sessions with same clientRequestId create 1 session", async () => {
  clearClientSessionRegistryForTest();
  const ownerId = `7a-same-${randomUUID().slice(0, 8)}`;
  const projectId = `7a-proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await createWorkspace(ownerId, projectId);
  const app = createExpressApp(ownerId);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}/api`;
  const clientRequestId = `same-req-${randomUUID()}`;

  try {
    const [res1, res2] = await Promise.all([
      fetch(`${baseUrl}/eren/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId,
          task: "Build one clean card",
          clientRequestId,
        }),
      }),
      fetch(`${baseUrl}/eren/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId,
          task: "Build one clean card",
          clientRequestId,
        }),
      }),
    ]);

    const body1 = await res1.json();
    const body2 = await res2.json();
    assert.ok([200, 202].includes(res1.status));
    assert.ok([200, 202].includes(res2.status));
    assert.equal(body1.sessionId, body2.sessionId);

    const dedupFlags = [Boolean(body1.deduplicated), Boolean(body2.deduplicated)].sort();
    assert.deepEqual(dedupFlags, [false, true]);

    // Clearing in-memory registry still resolves from persisted eren_client_requests DB table
    clearClientSessionRegistryForTest();
    const resAfterClear = await fetch(`${baseUrl}/eren/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        projectId,
        task: "Build one clean card",
        clientRequestId,
      }),
    });
    const bodyAfterClear = await resAfterClear.json();
    assert.equal(resAfterClear.status, 200);
    assert.equal(bodyAfterClear.sessionId, body1.sessionId);
    assert.equal(bodyAfterClear.deduplicated, true);

    const listRes = await fetch(
      `${baseUrl}/eren/sessions?projectId=${encodeURIComponent(projectId)}`,
    );
    const listBody = await listRes.json();
    assert.equal(listBody.sessions.length, 1);

    // Conversation GET normalizes sessionId & cachedTokens cleanly
    const convRes = await fetch(
      `${baseUrl}/eren/conversations/${encodeURIComponent(body1.conversationId)}`,
    );
    const convBody = await convRes.json();
    assert.equal(convRes.status, 200);
    assert.equal(convBody.turns.length, 1);
    assert.equal(convBody.turns[0].sessionId, body1.sessionId);
    assert.equal(typeof convBody.turns[0].usage?.cachedTokens, "number");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("EREN 7A: two parallel POST /api/eren/sessions with different clientRequestIds create 2 distinct sessions", async () => {
  clearClientSessionRegistryForTest();
  const ownerId = `7a-diff-${randomUUID().slice(0, 8)}`;
  const projectId = `7a-proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await createWorkspace(ownerId, projectId);
  const app = createExpressApp(ownerId);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}/api`;

  try {
    const [res1, res2] = await Promise.all([
      fetch(`${baseUrl}/eren/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId,
          task: "First independent prompt",
          clientRequestId: `req-a-${randomUUID()}`,
        }),
      }),
      fetch(`${baseUrl}/eren/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId,
          task: "Second independent prompt",
          clientRequestId: `req-b-${randomUUID()}`,
        }),
      }),
    ]);

    const body1 = await res1.json();
    const body2 = await res2.json();
    assert.equal(res1.status, 202, `expected 202 for req 1, got ${res1.status}: ${JSON.stringify(body1)}`);
    assert.equal(res2.status, 202, `expected 202 for req 2, got ${res2.status}: ${JSON.stringify(body2)}`);
    assert.notEqual(body1.sessionId, body2.sessionId);
    assert.notEqual(body1.conversationId, body2.conversationId);

    const listRes = await fetch(
      `${baseUrl}/eren/sessions?projectId=${encodeURIComponent(projectId)}`,
    );
    const listBody = await listRes.json();
    assert.equal(listBody.sessions.length, 2);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("EREN 7A: fallback dedup returns existing session for same conversationId and prompt hash within 5s", async () => {
  clearClientSessionRegistryForTest();
  const ownerId = `7a-conv-${randomUUID().slice(0, 8)}`;
  const projectId = `7a-proj-${randomUUID().slice(0, 6)}`;
  const conversationId = `eren-conv-${randomUUID()}`;
  const rootDir = await createWorkspace(ownerId, projectId);
  const app = createExpressApp(ownerId);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}/api`;

  try {
    const res1 = await fetch(`${baseUrl}/eren/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        projectId,
        conversationId,
        task: "  Same   prompt within 5s ",
        clientRequestId: `req-1-${randomUUID()}`,
      }),
    });
    const body1 = await res1.json();
    assert.equal(res1.status, 202);

    const res2 = await fetch(`${baseUrl}/eren/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        projectId,
        conversationId,
        task: "Same prompt within 5s",
        clientRequestId: `req-2-${randomUUID()}`,
      }),
    });
    const body2 = await res2.json();
    assert.equal(res2.status, 200);
    assert.equal(body2.sessionId, body1.sessionId);
    assert.equal(body2.deduplicated, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("EREN 7A: ErenGeminiClient parses cachedContentTokenCount, runErenLoop accumulates cachedTokens, and getErenSystemPrompt enforces identity & summary rules", async () => {
  const prompt = getErenSystemPrompt("gemini-3.5-flash");
  assert.match(prompt, /Eren, the primary AI engineering agent inside Cosmic Agent/);
  assert.match(prompt, /Selected model: gemini-3\.5-flash/);
  assert.match(prompt, /claim "no risks" without evidence/i);
  assert.match(prompt, /Never say "verified" when an operation was only written, mocked, assumed or described/);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        modelVersion: "gemini-3.5-flash",
        candidates: [
          {
            finishReason: "STOP",
            content: {
              role: "model",
              parts: [{ text: "Updated src/index.ts. Verified with read_file." }],
            },
          },
        ],
        usageMetadata: {
          promptTokenCount: 1000,
          cachedContentTokenCount: 750,
          candidatesTokenCount: 120,
          totalTokenCount: 1120,
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );

  const fakeKeyManager = {
    getStatus: () => ({ configured: 1 }),
    acquire: () => ({ id: "gemini-key-test", secret: "AIzaFakeKeyForUnitTest" }),
    markSuccess: () => {},
    markCooldown: () => {},
  };

  try {
    const client = new ErenGeminiClient(fakeKeyManager);
    const ownerId = `7a-cache-${randomUUID().slice(0, 8)}`;
    const projectId = `7a-proj-${randomUUID().slice(0, 6)}`;
    const rootDir = await createWorkspace(ownerId, projectId);
    try {
      const { session, completionPromise } = await startErenSession({
        ownerId,
        projectId,
        model: "gemini-3.5-flash",
        task: "Inspect src/index.ts",
        clientRequestId: `cache-req-${randomUUID()}`,
        modelClient: client,
        skipRateLimit: true,
      });
      const finished = await completionPromise;
      assert.equal(finished.status, "completed");
      assert.equal(finished.usage.inputTokens, 1000);
      assert.equal(finished.usage.cachedTokens, 750);
      assert.equal(finished.usage.outputTokens, 120);
      clearMemoryErenSessionForTest(session.id);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});
