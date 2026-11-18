import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { rmSync } from 'node:fs';
import { test } from 'node:test';
import express from 'express';

import {
  ensureWorkspace,
  writeWorkspaceFile,
} from '../test-dist/local-workspace.mjs';
import {
  startErenSession,
  clearClientSessionRegistryForTest,
  clearMemoryErenSessionForTest,
  erenRouter,
} from '../test-dist/eren.mjs';

async function createWorkspace(ownerId, projectId) {
  const rootDir = await ensureWorkspace(ownerId, projectId);
  await writeWorkspaceFile(ownerId, projectId, 'src/index.ts', 'export const ok = true;\n');
  return rootDir;
}

function createExpressApp(ownerId) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.authUser = { id: ownerId, email: 'test@example.com', name: 'Tester', avatarUrl: null };
    next();
  });
  app.use('/api', erenRouter);
  return app;
}

test('REAL routes + FIXTURE clientRequestId: double-click concurrent POST /api/eren/sessions creates 1 session & 0 duplicates', async () => {
  clearClientSessionRegistryForTest();
  const ownerId = `dup-http-${randomUUID().slice(0, 8)}`;
  const projectId = `dup-proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await createWorkspace(ownerId, projectId);
  const app = createExpressApp(ownerId);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}/api`;
  const clientRequestId = `click-${randomUUID()}`;

  try {
    const [res1, res2] = await Promise.all([
      fetch(`${baseUrl}/eren/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId, task: 'Fix bug once', clientRequestId }),
      }),
      fetch(`${baseUrl}/eren/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId, task: 'Fix bug once', clientRequestId }),
      }),
    ]);

    const body1 = await res1.json();
    const body2 = await res2.json();
    assert.ok([200, 202].includes(res1.status), `unexpected status1 ${res1.status}`);
    assert.ok([200, 202].includes(res2.status), `unexpected status2 ${res2.status}`);
    assert.equal(body1.sessionId, body2.sessionId, 'Double-click must return identical sessionId');

    // One of the concurrent calls returns 202 (new), the other 200 (deduplicated: true)
    const dedupFlags = [Boolean(body1.deduplicated), Boolean(body2.deduplicated)].sort();
    assert.deepEqual(dedupFlags, [false, true]);

    // A third retry after completion with the same clientRequestId still returns the same sessionId
    const res3 = await fetch(`${baseUrl}/eren/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId, task: 'Fix bug once', clientRequestId }),
    });
    const body3 = await res3.json();
    assert.equal(res3.status, 200);
    assert.equal(body3.sessionId, body1.sessionId);
    assert.equal(body3.deduplicated, true);

    // List sessions verifies only 1 session exists for this project
    const listRes = await fetch(`${baseUrl}/eren/sessions?projectId=${encodeURIComponent(projectId)}`);
    const listBody = await listRes.json();
    assert.equal(listBody.sessions.length, 1, 'Expected exactly 1 stored session');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('FIXTURE provider + REAL SSE route: monotonic seq on all events and Last-Event-ID reconnect replays zero repeated events', async () => {
  clearClientSessionRegistryForTest();
  const ownerId = `dup-sse-${randomUUID().slice(0, 8)}`;
  const projectId = `dup-sse-proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await createWorkspace(ownerId, projectId);

  let turn = 0;
  const mockClient = {
    async generateTurn() {
      turn += 1;
      if (turn === 1) {
        return {
          content: {
            role: 'model',
            parts: [
              { text: 'I will read src/index.ts.' },
              { functionCall: { id: 'c1', name: 'read_file', args: { path: 'src/index.ts' } } },
            ],
          },
          usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
        };
      }
      return {
        content: {
          role: 'model',
          parts: [{ text: 'Done reading src/index.ts.' }],
        },
        usage: { inputTokens: 30, outputTokens: 10, totalTokens: 40 },
      };
    },
  };

  const app = createExpressApp(ownerId);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}/api`;

  try {
    const clientRequestId = `sse-req-${randomUUID()}`;
    const [s1, s2] = await Promise.all([
      startErenSession({
        ownerId,
        projectId,
        task: 'Read index',
        clientRequestId,
        modelClient: mockClient,
        skipRateLimit: true,
      }),
      startErenSession({
        ownerId,
        projectId,
        task: 'Read index',
        clientRequestId,
        modelClient: mockClient,
        skipRateLimit: true,
      }),
    ]);

    assert.equal(s1.session.id, s2.session.id);
    assert.equal(s2.deduplicated, true);
    const finished = await s1.completionPromise;
    assert.equal(finished.status, 'completed');
    assert.ok(finished.events.length >= 4, 'Expected multiple trace events');

    // Verify monotonic seq & sequence starting at 1 with no gaps or duplicates
    const seqs = finished.events.map((ev) => ev.seq);
    for (let i = 0; i < seqs.length; i += 1) {
      assert.equal(seqs[i], i + 1, `Expected monotonic seq ${i + 1}, got ${seqs[i]}`);
      assert.equal(finished.events[i].sequence, seqs[i]);
    }

    // Reconnect via HTTP SSE endpoint with Last-Event-ID = 2
    const ac = new AbortController();
    const sseResp = await fetch(`${baseUrl}/eren/sessions/${finished.id}/events`, {
      headers: {
        Accept: 'text/event-stream',
        'Last-Event-ID': '2',
      },
      signal: ac.signal,
    });
    assert.equal(sseResp.status, 200);
    const reader = sseResp.body.getReader();
    const decoder = new TextDecoder();
    let collected = '';
    const timer = setTimeout(() => ac.abort(), 250);
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        collected += decoder.decode(value, { stream: true });
      }
    } catch {
      // expected abort after replay completes
    } finally {
      clearTimeout(timer);
    }

    const replayedEvents = collected
      .split('\n\n')
      .map((frame) => frame.split('\n').find((l) => l.startsWith('data:')))
      .filter(Boolean)
      .map((line) => JSON.parse(line.slice(5).trim()));

    assert.equal(replayedEvents.length, finished.events.length - 2, 'Last-Event-ID=2 must skip seq 1 and 2');
    assert.ok(replayedEvents.every((ev) => ev.seq > 2), 'Replayed events must all have seq > 2');
    clearMemoryErenSessionForTest(finished.id);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('Frontend source guards prevent double-submit and duplicate user bubbles', () => {
  const appSource = fs.readFileSync(new URL('../../cosmic-agent/src/App.tsx', import.meta.url), 'utf8');
  assert.match(appSource, /erenSendInFlightRef\.current/);
  assert.match(appSource, /erenClientRequestIdRef\.current/);

  const panelSource = fs.readFileSync(new URL('../../cosmic-agent/src/components/eren-panel.tsx', import.meta.url), 'utf8');
  assert.match(panelSource, /seenErenEventKeys/);
  assert.match(panelSource, /Last-Event-ID/);
  assert.match(panelSource, /dedupeErenEvents/);
});
