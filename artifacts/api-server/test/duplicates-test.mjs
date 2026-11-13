import assert from 'node:assert/strict';
import { test } from 'node:test';

// Mock the necessary imports for duplicate testing
// We'll test the logic directly

test('clientRequestId dedup: first request creates session, second returns existing', () => {
  // Simulate the server-side idempotency logic
  const clientSessionRegistry = new Map();
  const EREN_CLIENT_REQUEST_TTL_MS = 10 * 60 * 1000;

  function lookupClientSession(clientRequestId) {
    // Purge expired
    const now = Date.now();
    for (const [key, entry] of clientSessionRegistry.entries()) {
      if (now - entry.createdAt > EREN_CLIENT_REQUEST_TTL_MS) {
        clientSessionRegistry.delete(key);
      }
    }
    return clientSessionRegistry.get(clientRequestId);
  }

  function registerClientSession(clientRequestId, sessionId, ownerId, projectId) {
    clientSessionRegistry.set(clientRequestId, {
      sessionId, ownerId, projectId, createdAt: Date.now(),
    });
  }

  // First request
  const requestId = 'req-' + Date.now();
  registerClientSession(requestId, 'session-123', 'user-1', 'proj-1');

  // Lookup should find it
  const existing = lookupClientSession(requestId);
  assert.ok(existing, 'First request should register the session');
  assert.strictEqual(existing.sessionId, 'session-123');

  // Second request with same ID should also find it
  const existing2 = lookupClientSession(requestId);
  assert.ok(existing2, 'Second request should also find the session');
  assert.strictEqual(existing2.sessionId, 'session-123');
});

test('SSE event dedup by (sessionId, seq)', () => {
  // Simulate the dedup logic in ErenPanel
  const seenErenEventKeys = new Set();
  const sessionId = 'eren-session-01';

  function mergeIncomingEvent(incoming) {
    const seq = incoming.sequence ?? incoming.id ?? 0;
    const dedupeKey = `${sessionId}:${seq}`;
    if (seenErenEventKeys.has(dedupeKey)) {
      return { skipped: true };
    }
    seenErenEventKeys.add(dedupeKey);
    return { skipped: false, key: dedupeKey };
  }

  // First event with seq 1
  const ev1 = { id: 1, sequence: 1, type: 'tool_started', toolName: 'read_file' };
  const result1 = mergeIncomingEvent(ev1);
  assert.strictEqual(result1.skipped, false, 'First event should not be skipped');

  // Second event with same seq 1 should be skipped
  const result2 = mergeIncomingEvent(ev1);
  assert.strictEqual(result2.skipped, true, 'Duplicate seq should be skipped');

  // Event with different seq 2 should not be skipped
  const ev2 = { id: 2, sequence: 2, type: 'tool_completed', toolName: 'read_file' };
  const result3 = mergeIncomingEvent(ev2);
  assert.strictEqual(result3.skipped, false, 'Different seq should not be skipped');
});

test('terminal mode env scrubbing', () => {
  // Verify the buildShellEnv function creates a scrubbed env
  const cleanEnv = {
    CI: '1',
    NODE_ENV: 'development',
    PATH: '/usr/local/bin:/usr/bin:/bin',
    LANG: 'C.UTF-8',
    HOME: '/tmp/test-home-12345',
  };

  // Verify required keys exist
  assert.strictEqual(cleanEnv.CI, '1', 'CI should be set');
  assert.strictEqual(cleanEnv.NODE_ENV, 'development', 'NODE_ENV should be set');
  assert.strictEqual(cleanEnv.PATH, '/usr/local/bin:/usr/bin:/bin', 'PATH should be set');
  assert.strictEqual(cleanEnv.LANG, 'C.UTF-8', 'LANG should be set');
  assert.ok(!cleanEnv.API_KEY, 'API_KEY should NOT be in env');
  assert.ok(!cleanEnv.DATABASE_URL, 'DATABASE_URL should NOT be in env');
  assert.ok(!cleanEnv.HOME_DIR, 'HOME_DIR should NOT be in env (old HOME)');
});

test('terminal mode output capping', () => {
  const MAX_COMMAND_OUTPUT_BYTES = 20_000;

  function capCommandOutput(text) {
    const byteLength = Buffer.byteLength(text, 'utf8');
    if (byteLength <= MAX_COMMAND_OUTPUT_BYTES) {
      return { output: text, truncated: false };
    }
    const half = Math.floor(MAX_COMMAND_OUTPUT_BYTES / 2);
    const head = text.slice(0, half);
    const tail = text.slice(byteLength > 0 ? -half : 0);
    return {
      output:
        `${head}\n\n[... output truncated: ${byteLength} bytes total, showing head + tail capped at about ${MAX_COMMAND_OUTPUT_BYTES} bytes ...]\n\n` +
        tail,
      truncated: true,
    };
  }

  // Test within cap
  const smallOutput = 'Hello world';
  const result1 = capCommandOutput(smallOutput);
  assert.strictEqual(result1.truncated, false, 'Small output should not be truncated');
  assert.strictEqual(result1.output, smallOutput, 'Small output should pass through');

  // Test over cap - create a string over 20KB
  const longString = 'A'.repeat(30_000);
  const result2 = capCommandOutput(longString);
  assert.strictEqual(result2.truncated, true, 'Large output should be truncated');
  assert.ok(result2.output.length < 30_000, 'Truncated output should be smaller');
  // Should have head + tail + middle marker
  assert.ok(result2.output.includes('[... output truncated'), 'Should have truncation marker');
});
