import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startAuthenticatedBrowserSession } from './helpers/authenticated-browser.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.resolve(__dirname, '../dist/public');
const artifactDir =
  process.env.EREN_SCREENSHOT_DIR ||
  '/.aistudio/artifacts/brain/f3706a24-ea0a-40cf-ab96-bffe719a9bd2';
const chromiumBinary =
  process.env.CHROMIUM_BIN ||
  '/ms-playwright/chromium_headless_shell-1247/chrome-headless-shell-linux64/chrome-headless-shell';

const localScreenshotDir = path.resolve(__dirname, '../screenshots');
const VIEWPORTS = [
  { name: '360', width: 360, height: 1040 },
  { name: '390', width: 390, height: 1040 },
  { name: '768', width: 768, height: 1040 },
  { name: 'desktop-1440', width: 1440, height: 960 },
];

const MIME_BY_EXT = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
};

function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function createVerificationServer() {
  let phase = 'running';
  let undone = false;

  const runningEvents = [
    {
      id: 1,
      sessionId: 'eren-live-01',
      type: 'narration',
      status: 'thinking',
      text: 'Inspecting `src/config/retry.ts` and `test/retry.test.ts` before updating the retry ceiling.',
      timestamp: '2026-11-07T10:00:01.000Z',
    },
    {
      id: 2,
      sessionId: 'eren-live-01',
      type: 'narration',
      text: 'I will read `src/config/retry.ts` to inspect the current retry constant before making the edit.',
      timestamp: '2026-11-07T10:00:02.000Z',
    },
    {
      id: 3,
      sessionId: 'eren-live-01',
      type: 'tool_started',
      toolName: 'read_file',
      toolCallId: 'call-read-1',
      toolArgs: { path: 'src/config/retry.ts' },
      timestamp: '2026-11-07T10:00:03.000Z',
    },
    {
      id: 4,
      sessionId: 'eren-live-01',
      type: 'tool_completed',
      toolName: 'read_file',
      toolCallId: 'call-read-1',
      toolArgs: { path: 'src/config/retry.ts' },
      status: 'success',
      summary: 'Read src/config/retry.ts (18 lines)',
      timestamp: '2026-11-07T10:00:04.000Z',
    },
    {
      id: 5,
      sessionId: 'eren-live-01',
      type: 'tool_started',
      toolName: 'read_file',
      toolCallId: 'call-read-2',
      toolArgs: { path: 'src/config/retry.ts' },
      timestamp: '2026-11-07T10:00:05.000Z',
    },
    {
      id: 6,
      sessionId: 'eren-live-01',
      type: 'tool_completed',
      toolName: 'read_file',
      toolCallId: 'call-read-2',
      toolArgs: { path: 'src/config/retry.ts' },
      status: 'success',
      summary: 'Read src/config/retry.ts (18 lines)',
      timestamp: '2026-11-07T10:00:06.000Z',
    },
    {
      id: 7,
      sessionId: 'eren-live-01',
      type: 'narration',
      text: 'Now I am updating `src/config/retry.ts` to set `MAX_RETRIES = 5` and running the verification suite.',
      timestamp: '2026-11-07T10:00:08.000Z',
    },
    {
      id: 8,
      sessionId: 'eren-live-01',
      type: 'tool_started',
      toolName: 'edit_file',
      toolCallId: 'call-edit-1',
      toolArgs: { path: 'src/config/retry.ts' },
      timestamp: '2026-11-07T10:00:09.000Z',
    },
    {
      id: 9,
      sessionId: 'eren-live-01',
      type: 'file_changed',
      toolCallId: 'call-edit-1',
      filePath: 'src/config/retry.ts',
      operation: 'updated',
      addedLines: 2,
      removedLines: 1,
      diff: [
        '--- a/src/config/retry.ts',
        '+++ b/src/config/retry.ts',
        '@@ -1,4 +1,5 @@',
        '-export const MAX_RETRIES = 3;',
        '+// Increased retry ceiling for transient network errors',
        '+export const MAX_RETRIES = 5;',
        ' export const BACKOFF_MS = 250;',
      ].join('\n'),
      timestamp: '2026-11-07T10:00:10.000Z',
    },
    {
      id: 10,
      sessionId: 'eren-live-01',
      type: 'tool_completed',
      toolName: 'edit_file',
      toolCallId: 'call-edit-1',
      toolArgs: { path: 'src/config/retry.ts' },
      status: 'success',
      summary: 'Updated src/config/retry.ts',
      timestamp: '2026-11-07T10:00:11.000Z',
    },
    {
      id: 11,
      sessionId: 'eren-live-01',
      type: 'tool_started',
      toolName: 'run_command',
      toolCallId: 'call-cmd-1',
      toolArgs: { command: 'npm test' },
      timestamp: '2026-11-07T10:00:12.000Z',
    },
  ];

  const completedOnlyEvents = [
    {
      id: 12,
      sessionId: 'eren-live-01',
      type: 'tool_completed',
      toolName: 'run_command',
      toolCallId: 'call-cmd-1',
      toolArgs: { command: 'npm test' },
      status: 'success',
      summary: 'npm test passed (14 tests)',
      timestamp: '2026-11-07T10:02:10.000Z',
    },
    {
      id: 13,
      sessionId: 'eren-live-01',
      type: 'session_completed',
      summary:
        'I updated `src/config/retry.ts` and verified the test suite.\n\n1. Updated `MAX_RETRIES` from `3` to `5` in `src/config/retry.ts`.\n2. Executed `npm test` and verified all 14 retry tests pass with zero errors.',
      usage: {
        inputTokens: 31200,
        outputTokens: 6800,
        totalTokens: 38000,
        durationMs: 134000,
        turnCount: 3,
        toolCallCount: 4,
      },
      timestamp: '2026-11-07T10:02:14.000Z',
    },
  ];

  const getTracePayload = () => {
    const isDone = phase === 'completed';
    const events = isDone ? [...runningEvents, ...completedOnlyEvents] : [...runningEvents];
    if (undone) {
      events.push({
        id: 14,
        sessionId: 'eren-live-01',
        type: 'undo_completed',
        summary: 'Reverted 1 file',
        timestamp: '2026-11-07T10:02:30.000Z',
      });
    }
    return {
      sessionId: 'eren-live-01',
      projectId: 'default',
      userId: 'user-eren-1',
      task: 'Update `MAX_RETRIES` to `5` in `src/config/retry.ts` and run `npm test`.',
      status: isDone ? 'completed' : 'running',
      createdAt: '2026-11-07T10:00:00.000Z',
      completedAt: isDone ? '2026-11-07T10:02:14.000Z' : undefined,
      summary: isDone
        ? 'I updated `src/config/retry.ts` and verified the test suite.\n\n1. Updated `MAX_RETRIES` from `3` to `5` in `src/config/retry.ts`.\n2. Executed `npm test` and verified all 14 retry tests pass with zero errors.'
        : undefined,
      narration: [
        'I will read `src/config/retry.ts` to inspect the current retry constant before making the edit.',
        'Now I am updating `src/config/retry.ts` to set `MAX_RETRIES = 5` and running the verification suite.',
      ],
      changedFiles: [
        {
          path: 'src/config/retry.ts',
          operation: 'updated',
          addedLines: 2,
          removedLines: 1,
          diff: [
            '--- a/src/config/retry.ts',
            '+++ b/src/config/retry.ts',
            '@@ -1,4 +1,5 @@',
            '-export const MAX_RETRIES = 3;',
            '+// Increased retry ceiling for transient network errors',
            '+export const MAX_RETRIES = 5;',
            ' export const BACKOFF_MS = 250;',
          ].join('\n'),
          timestamp: '2026-11-07T10:00:10.000Z',
        },
      ],
      usage: {
        inputTokens: 31200,
        outputTokens: 6800,
        totalTokens: 38000,
        durationMs: 134000,
        turnCount: 3,
        toolCallCount: 4,
      },
      undoAvailable: !undone,
      events,
    };
  };

  const server = http.createServer((req, res) => {
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;

    if (req.method === 'POST' && pathname === '/api/auth/register') {
      res.writeHead(201, {
        'Content-Type': 'application/json; charset=utf-8',
        'Set-Cookie': 'cosmic_session=eren-verify-cookie; Path=/; HttpOnly',
      });
      res.end(
        JSON.stringify({
          user: { id: 'user-eren-1', email: 'eren-auditor@cosmic.dev' },
        }),
      );
      return;
    }
    if (req.method === 'GET' && pathname === '/api/auth/me') {
      return sendJson(res, 200, {
        user: { id: 'user-eren-1', email: 'eren-auditor@cosmic.dev' },
      });
    }
    if (req.method === 'GET' && pathname === '/api/workspace-projects') {
      return sendJson(res, 200, {
        projects: [{ projectId: 'default', name: 'Default project', role: 'owner' }],
      });
    }
    if (req.method === 'GET' && pathname === '/api/chat/conversations') {
      return sendJson(res, 200, { conversations: [] });
    }
    if (req.method === 'POST' && pathname.startsWith('/api/chat/conversations')) {
      return sendJson(res, 201, { ok: true });
    }
    if (req.method === 'GET' && pathname === '/api/ai/models') {
      return sendJson(res, 200, [
        {
          id: 'gemini-2.5-flash',
          displayName: 'Gemini 2.5 Flash',
          provider: 'gemini',
          releaseStage: 'stable',
          capabilities: ['coding', 'reasoning', 'fast'],
          contextWindow: 1048576,
          enabled: true,
          recommended: true,
        },
      ]);
    }
    if (req.method === 'GET' && pathname === '/api/ai/providers/status') {
      return sendJson(res, 200, [
        {
          provider: 'gemini',
          displayName: 'Google Gemini',
          configured: true,
          available: true,
          modelCount: 1,
          message: 'Ready',
        },
      ]);
    }
    if (req.method === 'GET' && pathname === '/api/settings/github') {
      return sendJson(res, 200, { connected: false, status: 'not_connected' });
    }
    if (req.method === 'POST' && pathname === '/api/eren/sessions') {
      return sendJson(res, 202, { sessionId: 'eren-live-01', status: 'running' });
    }
    if (req.method === 'GET' && /^\/api\/eren\/sessions\/[^/]+\/trace$/.test(pathname)) {
      return sendJson(res, 200, getTracePayload());
    }
    if (req.method === 'GET' && /^\/api\/eren\/sessions\/[^/]+\/events$/.test(pathname)) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      const lastId = Number.parseInt(String(req.headers['last-event-id'] ?? '0'), 10) || 0;
      const payload = getTracePayload();
      for (const ev of payload.events) {
        if (ev.id > lastId) {
          res.write(`id: ${ev.id}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
        }
      }
      // End the SSE response chunk cleanly so headless Chromium does not block subsequent navigations
      res.end();
      return;
    }
    if (req.method === 'POST' && /^\/api\/eren\/sessions\/[^/]+\/undo$/.test(pathname)) {
      undone = true;
      return sendJson(res, 200, { revertedFiles: ['src/config/retry.ts'], revertedCount: 1 });
    }
    if (req.method === 'POST' && /^\/api\/eren\/sessions\/[^/]+\/cancel$/.test(pathname)) {
      phase = 'completed';
      return sendJson(res, 200, { cancelled: true });
    }
    if (pathname.startsWith('/api/')) {
      return sendJson(res, 404, { error: 'Not found' });
    }

    const serveIndexHtml = () => {
      const rawHtml = fs.readFileSync(path.join(distDir, 'index.html'), 'utf8');
      const offlineSafeHtml = rawHtml.replace(
        /<link[^>]*fonts\.g(oogleapis|static)\.com[^>]*>/gi,
        '',
      );
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(offlineSafeHtml);
    };

    if (pathname === '/' || pathname === '/index.html') {
      serveIndexHtml();
      return;
    }

    const relativePath = pathname.replace(/^\/+/, '');
    const candidatePath = path.resolve(distDir, relativePath);
    if (
      candidatePath.startsWith(distDir) &&
      fs.existsSync(candidatePath) &&
      fs.statSync(candidatePath).isFile()
    ) {
      const ext = path.extname(candidatePath).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_BY_EXT[ext] ?? 'application/octet-stream',
      });
      res.end(fs.readFileSync(candidatePath));
      return;
    }

    serveIndexHtml();
  });

  return {
    server,
    setPhase: (nextPhase) => {
      phase = nextPhase;
    },
    setUndone: (val) => {
      undone = val;
    },
  };
}

async function run() {
  fs.mkdirSync(artifactDir, { recursive: true });
  fs.mkdirSync(localScreenshotDir, { recursive: true });
  const { server, setPhase } = createVerificationServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const session = await startAuthenticatedBrowserSession({
    baseUrl,
    targetUrl: `${baseUrl}/`,
    chromiumPath: chromiumBinary,
    width: 1440,
    height: 960,
  });

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const saveShot = async (filename) => {
    const out1 = path.join(artifactDir, filename);
    const out2 = path.join(localScreenshotDir, filename);
    await session.captureScreenshot(out1);
    fs.copyFileSync(out1, out2);
    console.log(`Captured screenshot: ${out2}`);
  };

  try {
    setPhase('running');

    // 1. Wait for Home and open the mode switcher to verify Eren is the 5th mode with the exact spec label
    await session.waitFor(
      `Boolean(document.querySelector('[data-testid="button-mode-switcher"]'))`,
      15_000,
    );
    await sleep(1000);
    await session.waitFor(
      `(() => {
        if (document.querySelector('[data-testid="option-mode-eren"]')) return true;
        document.querySelector('[data-testid="button-mode-switcher"]')?.click();
        return Boolean(document.querySelector('[data-testid="option-mode-eren"]'));
      })()`,
      10_000,
    );

    const modeMenuCheck = await session.evaluate(`(() => {
      const options = Array.from(document.querySelectorAll('.composer-mode-menu [role="option"]'));
      const erenOption = document.querySelector('[data-testid="option-mode-eren"]');
      return {
        optionTests: options.map((el) => el.getAttribute('data-testid')),
        erenText: erenOption?.innerText ?? '',
      };
    })()`);

    assert.equal(
      modeMenuCheck.optionTests[4],
      'option-mode-eren',
      `Expected Eren to be the 5th item in the mode switcher, got: ${JSON.stringify(modeMenuCheck.optionTests)}`,
    );
    assert.ok(
      modeMenuCheck.erenText.includes('Eren: fast single agent, edits files directly, undo available'),
      `Expected Eren mode option label, got: ${modeMenuCheck.erenText}`,
    );

    // 2. Select Eren mode and start an Eren run via the composer
    await session.evaluate(`(() => {
      document.querySelector('[data-testid="option-mode-eren"]')?.click();
      return true;
    })()`);
    await sleep(150);

    await session.evaluate(`(() => {
      const textarea = document.querySelector('form.composer textarea');
      if (!textarea) return false;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
      setter?.call(textarea, 'Update \`MAX_RETRIES\` to \`5\` in \`src/config/retry.ts\` and run \`npm test\`.');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await sleep(150);
    await session.evaluate(`(() => {
      const submitBtn = document.querySelector('form.composer button[type="submit"]');
      submitBtn?.click();
      return true;
    })()`);

    await session.waitFor(
      `Boolean(document.body) && (document.body.innerText ?? '').includes('Checkpoint made') && Boolean(document.querySelector('[data-testid="status-eren-running"]'))`,
      15_000,
    );

    // 3. Capture running screenshots across all 4 viewports (360, 390, 768, 1440)
    for (const vp of VIEWPORTS) {
      await session.client.command('Emulation.setDeviceMetricsOverride', {
        width: vp.width,
        height: vp.height,
        deviceScaleFactor: 1,
        mobile: vp.width < 768,
      });
      await sleep(250);
      await saveShot(`eren_running_${vp.name}.png`);
    }

    // 4. Refresh mid-run and verify transcript + running stream restore automatically
    await session.client.command('Page.reload', { ignoreCache: false });
    await session.waitFor(
      `Boolean(document.body) && (document.body.innerText ?? '').includes('Checkpoint made') && Boolean(document.querySelector('[data-testid="status-eren-running"]'))`,
      15_000,
    );
    console.log('Verified mid-run browser reload restored transcript and running stream');

    // 5. Transition server to Completed State and let live polling update the UI automatically
    setPhase('completed');
    await session.waitFor(
      `Boolean(document.body) && (document.body.innerText ?? '').includes('Worked for 2m 14s - 38K tokens') && Boolean(document.querySelector('[data-testid="button-eren-open-preview"]'))`,
      15_000,
    );

    // Capture finished screenshots across all 4 viewports (360, 390, 768, 1440) showing full completed transcript
    for (const vp of VIEWPORTS) {
      await session.client.command('Emulation.setDeviceMetricsOverride', {
        width: vp.width,
        height: vp.height,
        deviceScaleFactor: 1,
        mobile: vp.width < 768,
      });
      await sleep(250);
      await saveShot(`eren_finished_${vp.name}.png`);
    }

    // 6. Expand both action batches to verify "x 2" consecutive grouping, "+2 -1" diff stat, and inline DiffView
    await session.evaluate(`(() => {
      const actionGroups = document.querySelectorAll('details.narrative-actions');
      actionGroups.forEach((group) => { group.open = true; });
      const diffDetails = document.querySelector('details.narrative-action-diff-details');
      if (diffDetails) {
        diffDetails.open = true;
      }
      return true;
    })()`);
    await sleep(300);

    const domCheck = await session.evaluate(`(() => {
      const bodyText = document.body?.innerText ?? '';
      return {
        hasUserPrompt: bodyText.includes('Update') && bodyText.includes('MAX_RETRIES'),
        hasCollapsedFirstBatch: bodyText.includes('2 actions'),
        hasGroupedConsecutive: bodyText.includes('x 2'),
        hasCheckpointUndo: bodyText.includes('Checkpoint made') && Boolean(document.querySelector('[data-testid="button-eren-undo"]')),
        hasWorkedRow: bodyText.includes('Worked for 2m 14s - 38K tokens'),
        hasOpenPreview: Boolean(document.querySelector('[data-testid="button-eren-open-preview"]')),
        hasDiffView: Boolean(document.querySelector('[data-testid="view-diff"]')),
        hasApprovalCard: Boolean(document.querySelector('[data-testid="card-approval"]')),
        hasStageLedger: Boolean(document.querySelector('[data-testid="ledger-stages"]')),
      };
    })()`);

    assert.equal(domCheck.hasUserPrompt, true, 'Expected user prompt bubble in DOM');
    assert.equal(domCheck.hasCollapsedFirstBatch, true, 'Expected "2 actions" batch in DOM');
    assert.equal(domCheck.hasGroupedConsecutive, true, 'Expected "x 2" grouped consecutive calls in DOM');
    assert.equal(domCheck.hasCheckpointUndo, true, 'Expected "Checkpoint made" + Undo button in DOM');
    assert.equal(domCheck.hasWorkedRow, true, 'Expected "Worked for 2m 14s - 38K tokens" row in DOM');
    assert.equal(domCheck.hasOpenPreview, true, 'Expected "Open preview" button in DOM');
    assert.equal(domCheck.hasDiffView, true, 'Expected expanded DiffView inside action batch');
    assert.equal(domCheck.hasApprovalCard, false, 'Expected zero approval UI in Eren mode');
    assert.equal(domCheck.hasStageLedger, false, 'Expected zero stage ledger in Eren mode');

    await saveShot('eren_expanded_diff_desktop-1440.png');

    // 7. Click Undo and verify "Reverted 1 file" appears in the live browser DOM
    await session.evaluate(`(() => {
      document.querySelector('[data-testid="button-eren-undo"]')?.click();
      return true;
    })()`);
    await session.waitFor(`(document.body?.innerText ?? '').includes('Reverted 1 file')`, 10_000);
    console.log('Verified Undo -> Reverted 1 file in live browser DOM');
  } finally {
    await session.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
