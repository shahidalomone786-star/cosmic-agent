import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { ensureWorkspace } from '../test-dist/local-workspace.mjs';
import {
  clearProjectEnv,
  closeProjectDatabase,
  destroyProjectDatabaseAndEnv,
  ensureProjectDatabase,
  EREN_SECRET_MASK,
  getActiveProjectDatabaseStats,
  getProjectDatabaseFilePath,
  reapIdleProjectDatabases,
  startErenSession,
  stopProcessesForProject,
  startProcessWithPort,
  readProcessLogs,
} from '../test-dist/eren.mjs';

function withTerminalMode(mode, fn) {
  const prev = process.env.EREN_TERMINAL_MODE;
  if (mode === undefined) delete process.env.EREN_TERMINAL_MODE;
  else process.env.EREN_TERMINAL_MODE = mode;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (prev === undefined) delete process.env.EREN_TERMINAL_MODE;
      else process.env.EREN_TERMINAL_MODE = prev;
    });
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

test('REAL: set_env injects vars into run_command & redacts secrets across live SSE stream (even split across chunks) and history', async () => {
  const ownerId = `env-sec-${randomUUID().slice(0, 8)}`;
  const projectId = `env-proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(ownerId, projectId);
  const secretValue = `sk_live_ErenUltraSecret_${randomUUID().replace(/-/g, '')}`;
  const dotenvSecret = `whsec_ErenWebhook_${randomUUID().replace(/-/g, '')}`;
  const expectedSecretHash = sha256(secretValue);

  try {
    await withTerminalMode('shell', async () => {
      let step = 0;
      const mockClient = {
        async generateTurn() {
          step += 1;
          if (step === 1) {
            return {
              content: {
                role: 'model',
                parts: [
                  { text: 'Setting project secrets via set_env.' },
                  {
                    functionCall: {
                      id: 'env-1',
                      name: 'set_env',
                      args: { key: 'MY_SECRET', value: secretValue },
                    },
                  },
                  {
                    functionCall: {
                      id: 'env-2',
                      name: 'set_env',
                      args: {
                        dotenv: `# comment line\nWEBHOOK_SECRET="${dotenvSecret}"\nPUBLIC_TAG=hello_world\n`,
                      },
                    },
                  },
                  {
                    functionCall: {
                      id: 'env-bad',
                      name: 'set_env',
                      args: { key: 'LD_PRELOAD', value: '/tmp/evil.so' },
                    },
                  },
                ],
              },
              usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
            };
          }
          if (step === 2) {
            // Print SHA-256 hash to PROVE injection succeeded, plus echo raw secret both intact AND split across two chunks!
            const cmd = [
              `node -e "`,
              `const crypto = require('node:crypto');`,
              `const s = process.env.MY_SECRET || '';`,
              `const w = process.env.WEBHOOK_SECRET || '';`,
              `const hash = crypto.createHash('sha256').update(s).digest('hex');`,
              `process.stdout.write('HASH=' + hash + '\\n');`,
              `process.stdout.write('TAG=' + process.env.PUBLIC_TAG + '\\n');`,
              `process.stdout.write('INTACT=' + s + ' WH=' + w + '\\n');`,
              `process.stdout.write('SPLIT=' + s.slice(0, 12));`,
              `setTimeout(() => { process.stdout.write(s.slice(12) + '\\n'); process.stderr.write('ERR_LEAK=' + s + '\\n'); }, 35);`,
              `"`,
            ].join('');
            return {
              content: {
                role: 'model',
                parts: [
                  { text: 'Running command to verify injection and redaction.' },
                  {
                    functionCall: {
                      id: 'cmd-redaction',
                      name: 'run_command',
                      args: { command: cmd },
                    },
                  },
                ],
              },
              usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
            };
          }
          if (step === 3) {
            return {
              content: {
                role: 'model',
                parts: [
                  { text: 'Deleting MY_SECRET and verifying removal.' },
                  {
                    functionCall: {
                      id: 'env-del',
                      name: 'set_env',
                      args: { key: 'MY_SECRET', delete: true },
                    },
                  },
                ],
              },
              usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
            };
          }
          if (step === 4) {
            return {
              content: {
                role: 'model',
                parts: [
                  {
                    functionCall: {
                      id: 'cmd-after-del',
                      name: 'run_command',
                      args: {
                        command: `node -e "console.log('AFTER_DEL=' + String(process.env.MY_SECRET || 'MISSING'))"`,
                      },
                    },
                  },
                ],
              },
              usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
            };
          }
          return {
            content: { role: 'model', parts: [{ text: 'Env verification complete.' }] },
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        },
      };

      const { completionPromise } = await startErenSession({
        ownerId,
        projectId,
        task: 'Verify set_env injection and log redaction',
        modelClient: mockClient,
        skipRateLimit: true,
      });

      const finished = await completionPromise;
      assert.equal(finished.status, 'completed');

      // 1. Blocked dangerous key LD_PRELOAD must fail
      const badEnvEvent = finished.events.find(
        (ev) => ev.type === 'tool_failed' && ev.toolCallId === 'env-bad',
      );
      assert.ok(badEnvEvent, 'LD_PRELOAD must be rejected by set_env');
      assert.match(String(badEnvEvent.output?.error || ''), /cannot be overridden/i);

      // 2. set_env tool_started & tool_completed events must mask value/dotenv
      const setEnvStarted = finished.events.find(
        (ev) => ev.type === 'tool_started' && ev.toolCallId === 'env-1',
      );
      assert.equal(setEnvStarted?.input?.value, EREN_SECRET_MASK);

      // 3. Injection proved via SHA-256 hash inside run_command stdout
      const cmdCompleted = finished.events.find(
        (ev) => ev.type === 'tool_completed' && ev.toolCallId === 'cmd-redaction',
      );
      assert.ok(cmdCompleted?.output);
      assert.equal(cmdCompleted.output.exitCode, 0);
      assert.match(cmdCompleted.output.stdout, new RegExp(`HASH=${expectedSecretHash}`));
      assert.match(cmdCompleted.output.stdout, /INTACT=\[REDACTED_SECRET\] WH=\[REDACTED_SECRET\]/);
      assert.match(cmdCompleted.output.stdout, /SPLIT=\[REDACTED_SECRET\]/);
      assert.match(cmdCompleted.output.stderr, /ERR_LEAK=\[REDACTED_SECRET\]/);

      // 4. Live terminal_output SSE events were emitted AND contain zero leaked secret bytes
      const liveChunks = finished.events.filter(
        (ev) => ev.type === 'terminal_output' && ev.toolCallId === 'cmd-redaction',
      );
      assert.ok(liveChunks.length >= 1, 'Expected live terminal_output SSE chunks');
      const joinedLive = liveChunks.map((c) => c.message).join('');
      assert.ok(joinedLive.includes(EREN_SECRET_MASK), 'Live SSE chunks must show [REDACTED_SECRET]');

      // 5. Global audit across EVERY event in session history: zero raw secret leaks anywhere!
      const serializedHistory = JSON.stringify(finished.events);
      assert.equal(
        serializedHistory.includes(secretValue),
        false,
        'Raw MY_SECRET leaked into session event history!',
      );
      assert.equal(
        serializedHistory.includes(dotenvSecret),
        false,
        'Raw WEBHOOK_SECRET leaked into session event history!',
      );

      // 6. Verify delete removed MY_SECRET from subsequent run_command
      const afterDel = finished.events.find(
        (ev) => ev.type === 'tool_completed' && ev.toolCallId === 'cmd-after-del',
      );
      assert.match(String(afterDel?.output?.stdout || ''), /AFTER_DEL=MISSING/);
    });
  } finally {
    await destroyProjectDatabaseAndEnv(ownerId, projectId);
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('REAL: start_process injects DATABASE_URL & project env vars and redacts secret output in process logs & live SSE', async () => {
  const ownerId = `proc-env-${randomUUID().slice(0, 8)}`;
  const projectId = `proc-proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(ownerId, projectId);
  const procSecret = `jwt_secret_proc_${randomUUID().replace(/-/g, '')}`;
  const expectedHash = sha256(procSecret);

  try {
    await withTerminalMode('shell', async () => {
      // Seed secret via setProjectEnv through session tool or direct ensure + set_env
      const { setProjectEnvVar } = await import('../test-dist/eren.mjs');
      await setProjectEnvVar(ownerId, projectId, 'JWT_SECRET', procSecret);

      const liveChunks = [];
      const started = await startProcessWithPort({
        userId: ownerId,
        projectId,
        name: 'api-server',
        command: `node -e "const c=require('node:crypto'); console.log('DB=' + process.env.DATABASE_URL); console.log('HASH=' + c.createHash('sha256').update(process.env.JWT_SECRET||'').digest('hex')); console.log('RAW=' + process.env.JWT_SECRET); setInterval(() => {}, 10000);"`,
        onOutput: (chunk) => liveChunks.push(chunk.text),
      });

      assert.ok(started.port > 0);
      await new Promise((r) => setTimeout(r, 350));

      const snap = readProcessLogs({ userId: ownerId, ownerId, projectId, name: 'api-server' });
      assert.ok(snap);
      const joinedLogs = snap.logs.join('\n');
      assert.match(joinedLogs, /DB=file:.*\.db/);
      assert.match(joinedLogs, new RegExp(`HASH=${expectedHash}`));
      assert.match(joinedLogs, /RAW=\[REDACTED_SECRET\]/);
      assert.equal(joinedLogs.includes(procSecret), false, 'Raw JWT_SECRET must not appear in process logs');

      const joinedLive = liveChunks.join('');
      assert.equal(joinedLive.includes(procSecret), false, 'Raw JWT_SECRET must not appear in live chunks');
      assert.ok(joinedLive.includes(EREN_SECRET_MASK));

      // Verify stopProcessesForProject also closes active project DB connections cleanly
      stopProcessesForProject(projectId, ownerId);
      const statsAfterStop = getActiveProjectDatabaseStats();
      assert.equal(
        statsAfterStop.databases.some((s) => s.ownerId === ownerId && s.projectId === projectId),
        false,
        'Project DB handle should be closed on stopProcessesForProject',
      );
    });
  } finally {
    stopProcessesForProject(projectId, ownerId);
    await destroyProjectDatabaseAndEnv(ownerId, projectId);
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('REAL: db_execute & db_inspect create relational schema, block SQL escapes, support clean reset & idle reaping', async () => {
  const ownerId = `db-test-${randomUUID().slice(0, 8)}`;
  const projectId = `db-proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(ownerId, projectId);

  try {
    let step = 0;
    const mockClient = {
      async generateTurn() {
        step += 1;
        if (step === 1) {
          return {
            content: {
              role: 'model',
              parts: [
                { text: 'Creating users and posts tables with foreign keys and index.' },
                {
                  functionCall: {
                    id: 'ddl-1',
                    name: 'db_execute',
                    args: {
                      query: `
                        CREATE TABLE users (
                          id INTEGER PRIMARY KEY AUTOINCREMENT,
                          email TEXT NOT NULL UNIQUE,
                          name TEXT NOT NULL
                        );
                        CREATE TABLE posts (
                          id INTEGER PRIMARY KEY AUTOINCREMENT,
                          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                          title TEXT NOT NULL,
                          published INTEGER NOT NULL DEFAULT 0
                        );
                        CREATE INDEX idx_posts_user_id ON posts(user_id);
                        INSERT INTO users (email, name) VALUES ('ada@example.com', 'Ada'), ('grace@example.com', 'Grace');
                        INSERT INTO posts (user_id, title, published) VALUES (1, 'First Post', 1);
                      `,
                    },
                  },
                },
              ],
            },
            usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
          };
        }
        if (step === 2) {
          return {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'inspect-1',
                    name: 'db_inspect',
                    args: {},
                  },
                },
                {
                  functionCall: {
                    id: 'select-1',
                    name: 'db_execute',
                    args: {
                      query: 'SELECT u.name, p.title FROM posts p JOIN users u ON u.id = p.user_id;',
                    },
                  },
                },
                {
                  functionCall: {
                    id: 'escape-attach',
                    name: 'db_execute',
                    args: {
                      query: "ATTACH DATABASE '/tmp/escape.db' AS pwn;",
                    },
                  },
                },
              ],
            },
            usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
          };
        }
        if (step === 3) {
          return {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'reset-1',
                    name: 'db_execute',
                    args: { reset: true },
                  },
                },
              ],
            },
            usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
          };
        }
        if (step === 4) {
          return {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'inspect-after-reset',
                    name: 'db_inspect',
                    args: {},
                  },
                },
              ],
            },
            usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
          };
        }
        return {
          content: { role: 'model', parts: [{ text: 'DB schema verified and reset.' }] },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
    };

    const { completionPromise } = await startErenSession({
      ownerId,
      projectId,
      task: 'Create schema, inspect, block escapes, and reset DB',
      modelClient: mockClient,
      skipRateLimit: true,
    });

    const finished = await completionPromise;
    assert.equal(finished.status, 'completed');

    // 1. DDL + DML executed cleanly
    const ddlEv = finished.events.find((e) => e.type === 'tool_completed' && e.toolCallId === 'ddl-1');
    assert.equal(ddlEv?.output?.ok, true);
    assert.equal(ddlEv?.output?.engine, 'sqlite');
    assert.equal(ddlEv?.output?.statementCount, 5);
    assert.equal(ddlEv?.output?.changes, 3);

    // 2. db_inspect returns structured schema dump (tables, columns, PKs, FKs, indexes, row counts)
    const inspectEv = finished.events.find((e) => e.type === 'tool_completed' && e.toolCallId === 'inspect-1');
    assert.equal(inspectEv?.output?.ok, true);
    assert.equal(inspectEv?.output?.tableCount, 2);
    const tables = inspectEv.output.tables;
    const usersTable = tables.find((t) => t.name === 'users');
    const postsTable = tables.find((t) => t.name === 'posts');
    assert.ok(usersTable && postsTable);
    assert.equal(usersTable.rowCount, 2);
    assert.equal(postsTable.rowCount, 1);
    assert.equal(usersTable.columns.find((c) => c.name === 'id')?.primaryKey, true);
    assert.equal(usersTable.columns.find((c) => c.name === 'email')?.notNull, true);
    assert.equal(postsTable.foreignKeys.length, 1);
    assert.equal(postsTable.foreignKeys[0].column, 'user_id');
    assert.equal(postsTable.foreignKeys[0].referencesTable, 'users');
    assert.equal(postsTable.foreignKeys[0].referencesColumn, 'id');
    assert.equal(postsTable.foreignKeys[0].onDelete, 'CASCADE');
    assert.ok(postsTable.indexes.some((idx) => idx.name === 'idx_posts_user_id' && idx.columns.includes('user_id')));

    // 3. SELECT query returns joined rows
    const selectEv = finished.events.find((e) => (e.type === 'tool_completed' || e.type === 'tool_failed') && e.toolCallId === 'select-1');
    assert.equal(selectEv?.type, 'tool_completed', `select-1 failed: ${JSON.stringify(selectEv)}`);
    assert.deepEqual(selectEv?.output?.rows, [{ name: 'Ada', title: 'First Post' }]);

    // 4. ATTACH DATABASE escape blocked
    const escapeEv = finished.events.find((e) => e.type === 'tool_failed' && e.toolCallId === 'escape-attach');
    assert.ok(escapeEv, 'ATTACH DATABASE must be blocked');
    assert.match(String(escapeEv.output?.error || ''), /SQL safety guard blocked/i);

    // 5. DB reset wiped tables cleanly
    const resetEv = finished.events.find((e) => e.type === 'tool_completed' && e.toolCallId === 'reset-1');
    assert.equal(resetEv?.output?.reset, true);
    const inspectAfterReset = finished.events.find(
      (e) => e.type === 'tool_completed' && e.toolCallId === 'inspect-after-reset',
    );
    assert.equal(inspectAfterReset?.output?.tableCount, 0);
    assert.deepEqual(inspectAfterReset?.output?.tables, []);

    // 6. Idle DB reaper closes inactive DB connections cleanly
    const reaped = reapIdleProjectDatabases({ nowMs: Date.now() + 20 * 60 * 1000 });
    assert.ok(reaped.some((k) => k.includes(projectId)));
    assert.equal(
      getActiveProjectDatabaseStats().databases.some((s) => s.ownerId === ownerId && s.projectId === projectId),
      false,
    );
    // DB file still persists on disk until explicitly destroyed
    assert.equal(existsSync(getProjectDatabaseFilePath(ownerId, projectId)), true);
  } finally {
    await destroyProjectDatabaseAndEnv(ownerId, projectId);
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('REAL LIVE E2E: db_execute seeds DB -> Node.js script via run_command reads process.env.DATABASE_URL via node:sqlite and prints row', async () => {
  const ownerId = `e2e-db-${randomUUID().slice(0, 8)}`;
  const projectId = `e2e-proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(ownerId, projectId);

  try {
    await withTerminalMode('shell', async () => {
      let step = 0;
      const mockClient = {
        async generateTurn() {
          step += 1;
          if (step === 1) {
            return {
              content: {
                role: 'model',
                parts: [
                  { text: 'Creating and seeding todos table in ephemeral DB.' },
                  {
                    functionCall: {
                      id: 'e2e-seed',
                      name: 'db_execute',
                      args: {
                        query: `
                          CREATE TABLE todos (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            title TEXT NOT NULL,
                            done INTEGER NOT NULL DEFAULT 0
                          );
                          INSERT INTO todos (title, done) VALUES ('Ship ephemeral DB', 0), ('Wire secret redaction', 1);
                        `,
                      },
                    },
                  },
                ],
              },
              usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
            };
          }
          if (step === 2) {
            return {
              content: {
                role: 'model',
                parts: [
                  { text: 'Running real Node.js script to read from process.env.DATABASE_URL.' },
                  {
                    functionCall: {
                      id: 'e2e-node-read',
                      name: 'run_command',
                      args: {
                        command: `node -e "const { DatabaseSync } = require('node:sqlite'); const url = process.env.DATABASE_URL; if (!url || !url.startsWith('file:')) throw new Error('Missing DATABASE_URL'); const db = new DatabaseSync(url.slice('file:'.length)); const rows = db.prepare('SELECT id, title, done FROM todos ORDER BY id').all(); db.close(); console.log(JSON.stringify({ urlOk: true, rows }));"`,
                      },
                    },
                  },
                ],
              },
              usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
            };
          }
          return {
            content: { role: 'model', parts: [{ text: 'Full-stack E2E DB check succeeded.' }] },
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        },
      };

      const { completionPromise } = await startErenSession({
        ownerId,
        projectId,
        task: 'Seed todos and read via Node.js script using DATABASE_URL',
        modelClient: mockClient,
        skipRateLimit: true,
      });

      const finished = await completionPromise;
      assert.equal(finished.status, 'completed');

      const nodeEv = finished.events.find(
        (ev) => ev.type === 'tool_completed' && ev.toolCallId === 'e2e-node-read',
      );
      assert.ok(nodeEv?.output);
      assert.equal(nodeEv.output.exitCode, 0, `Node script failed: ${nodeEv.output.stderr}`);
      const parsed = JSON.parse(nodeEv.output.stdout.trim());
      assert.equal(parsed.urlOk, true);
      assert.deepEqual(parsed.rows, [
        { id: 1, title: 'Ship ephemeral DB', done: 0 },
        { id: 2, title: 'Wire secret redaction', done: 1 },
      ]);
    });
  } finally {
    closeProjectDatabase(ownerId, projectId);
    await clearProjectEnv(ownerId, projectId);
    await destroyProjectDatabaseAndEnv(ownerId, projectId);
    rmSync(rootDir, { recursive: true, force: true });
  }
});
