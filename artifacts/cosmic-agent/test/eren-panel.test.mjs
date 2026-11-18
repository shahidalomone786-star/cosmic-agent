import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { test } from 'node:test';
import {
  ErenTranscriptView,
  ErenMultiTurnThread,
  buildErenNarrativeRun,
  dedupeErenEvents,
  dedupeErenStoredTurns,
  resolveErenTurnSessionId,
  normalizeErenEvent,
  formatErenDuration,
  formatErenTokens,
} from '../test-dist/eren-panel.mjs';

const sampleCompletedTrace = {
  sessionId: 'eren-session-01',
  projectId: 'default',
  task: 'Update the retry constant in `src/config/retry.ts` and verify the test suite.',
  status: 'completed',
  createdAt: '2026-11-07T10:00:00.000Z',
  completedAt: '2026-11-07T10:02:14.000Z',
  summary:
    'I updated the retry policy in `src/config/retry.ts` and verified the test suite.\n\n1. Changed `MAX_RETRIES` from `3` to `5` in `src/config/retry.ts`.\n2. Ran `npm test` and confirmed all retry unit tests pass.',
  narration: [
    'I will read `src/config/retry.ts` to inspect the current retry constant.',
    'Now I will update `src/config/retry.ts` to set `MAX_RETRIES = 5` and run the test suite.',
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
        '@@ -1,3 +1,4 @@',
        '-export const MAX_RETRIES = 3;',
        '+// Updated retry ceiling',
        '+export const MAX_RETRIES = 5;',
      ].join('\n'),
      timestamp: '2026-11-07T10:01:10.000Z',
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
  undoAvailable: true,
  events: [
    {
      id: 1,
      sessionId: 'eren-session-01',
      type: 'narration',
      status: 'thinking',
      text: 'Checking where MAX_RETRIES is defined before editing.',
      timestamp: '2026-11-07T10:00:02.000Z',
    },
    {
      id: 2,
      sessionId: 'eren-session-01',
      type: 'narration',
      text: 'I will read `src/config/retry.ts` to inspect the current retry constant.',
      timestamp: '2026-11-07T10:00:03.000Z',
    },
    {
      id: 3,
      sessionId: 'eren-session-01',
      type: 'tool_started',
      toolName: 'read_file',
      toolCallId: 'call-read-1',
      toolArgs: { path: 'src/config/retry.ts' },
      timestamp: '2026-11-07T10:00:04.000Z',
    },
    {
      id: 4,
      sessionId: 'eren-session-01',
      type: 'tool_completed',
      toolName: 'read_file',
      toolCallId: 'call-read-1',
      toolArgs: { path: 'src/config/retry.ts' },
      status: 'success',
      summary: 'Read src/config/retry.ts (12 lines)',
      timestamp: '2026-11-07T10:00:05.000Z',
    },
    {
      id: 5,
      sessionId: 'eren-session-01',
      type: 'tool_started',
      toolName: 'read_file',
      toolCallId: 'call-read-2',
      toolArgs: { path: 'src/config/retry.ts' },
      timestamp: '2026-11-07T10:00:06.000Z',
    },
    {
      id: 6,
      sessionId: 'eren-session-01',
      type: 'tool_completed',
      toolName: 'read_file',
      toolCallId: 'call-read-2',
      toolArgs: { path: 'src/config/retry.ts' },
      status: 'success',
      summary: 'Read src/config/retry.ts (12 lines)',
      timestamp: '2026-11-07T10:00:07.000Z',
    },
    {
      id: 7,
      sessionId: 'eren-session-01',
      type: 'narration',
      text: 'Now I will update `src/config/retry.ts` to set `MAX_RETRIES = 5` and run the test suite.',
      timestamp: '2026-11-07T10:01:00.000Z',
    },
    {
      id: 8,
      sessionId: 'eren-session-01',
      type: 'tool_started',
      toolName: 'edit_file',
      toolCallId: 'call-edit-1',
      toolArgs: { path: 'src/config/retry.ts' },
      timestamp: '2026-11-07T10:01:05.000Z',
    },
    {
      id: 9,
      sessionId: 'eren-session-01',
      type: 'file_changed',
      toolCallId: 'call-edit-1',
      filePath: 'src/config/retry.ts',
      operation: 'updated',
      addedLines: 2,
      removedLines: 1,
      diff: [
        '--- a/src/config/retry.ts',
        '+++ b/src/config/retry.ts',
        '@@ -1,3 +1,4 @@',
        '-export const MAX_RETRIES = 3;',
        '+// Updated retry ceiling',
        '+export const MAX_RETRIES = 5;',
      ].join('\n'),
      timestamp: '2026-11-07T10:01:10.000Z',
    },
    {
      id: 10,
      sessionId: 'eren-session-01',
      type: 'tool_completed',
      toolName: 'edit_file',
      toolCallId: 'call-edit-1',
      toolArgs: { path: 'src/config/retry.ts' },
      status: 'success',
      summary: 'Updated src/config/retry.ts',
      timestamp: '2026-11-07T10:01:11.000Z',
    },
    {
      id: 11,
      sessionId: 'eren-session-01',
      type: 'tool_started',
      toolName: 'run_command',
      toolCallId: 'call-cmd-1',
      toolArgs: { command: 'npm test' },
      timestamp: '2026-11-07T10:01:20.000Z',
    },
    {
      id: 12,
      sessionId: 'eren-session-01',
      type: 'tool_completed',
      toolName: 'run_command',
      toolCallId: 'call-cmd-1',
      toolArgs: { command: 'npm test' },
      status: 'success',
      summary: 'npm test exited with code 0',
      timestamp: '2026-11-07T10:01:45.000Z',
    },
  ],
};

test('formats Eren run duration and token counts to match "Worked for 2m 14s - 38K tokens"', () => {
  assert.equal(formatErenDuration(134000), '2m 14s');
  assert.equal(formatErenDuration(45000), '45s');
  assert.equal(formatErenTokens(38000), '38K tokens');
  assert.equal(formatErenTokens(420), '420 tokens');
});

test('renders Eren completed transcript according to the Claude Code-style spec without approval UI or stage ledgers', () => {
  const html = renderToStaticMarkup(
    createElement(ErenTranscriptView, {
      trace: sampleCompletedTrace,
      onUndo: () => undefined,
      onOpenPreview: () => undefined,
    }),
  );

  // 1. User message in soft rounded bubble
  assert.match(html, /class="narrative-user-bubble"/);
  assert.match(html, /Update the retry constant/);

  // 2. Plain prose narration with subtle monospace inline code spans
  assert.match(html, /class="narrative-beat"/);
  assert.match(html, /<code class="narrative-inline-code">src\/config\/retry\.ts<\/code>/);

  // 3. Thinking block: one icon + short label + chevron, collapsed by default
  const thinkingMatches = [...html.matchAll(/<details class="narrative-thinking-tool"([^>]*)>/g)];
  assert.equal(thinkingMatches.length, 1);
  assert.ok(!thinkingMatches[0][1].includes(' open'));
  assert.match(html, /class="narrative-thinking-label">Thinking<\/span>/);

  // 4. Collapsed tool batches ("2 actions") with consecutive identical calls grouped as "x 2"
  assert.match(html, /2 actions/);
  assert.match(html, /x 2/);

  // 5. File edit inside expanded batch shows compact diff stat (+2 -1) that expands to DiffView
  assert.match(html, /data-testid="button-action-diff-call-edit-1"/);
  assert.match(html, /\+2/);
  assert.match(html, /-1/);
  assert.match(html, /data-testid="view-diff"/);

  // 6. Right after first file change: "Checkpoint made" with Undo action
  assert.match(html, /Checkpoint made/);
  assert.match(html, /data-testid="button-eren-undo"/);

  // 7. End of run row: "Worked for 2m 14s - 38K tokens" with chevron expanding to details
  assert.match(html, /Worked for 2m 14s - 38K tokens/);
  assert.match(html, /data-testid="details-eren-worked"/);

  // 8. Final summary renders via MarkdownRenderer (numbered list), no generated summary box or stage ledger or approval card
  assert.match(html, /data-testid="prose-eren-final-summary"/);
  assert.match(html, /class="markdown-content prose-cosmic"/);
  assert.match(html, /<ol[^>]*>/);
  assert.doesNotMatch(html, /data-testid="card-approval"/);
  assert.doesNotMatch(html, /data-testid="ledger-stages"/);
  assert.doesNotMatch(html, /data-testid="summary-run"/);

  // 9. Open preview action present after run that changed files
  assert.match(html, /data-testid="button-eren-open-preview"/);
  assert.match(html, /Open preview/);
});

test('renders "Reverted N files" after Undo and renders pulsing running line + Stop button while running', () => {
  const revertedHtml = renderToStaticMarkup(
    createElement(ErenTranscriptView, {
      trace: sampleCompletedTrace,
      revertedFileCount: 2,
      onUndo: () => undefined,
    }),
  );
  assert.match(revertedHtml, /Reverted 2 files/);
  assert.doesNotMatch(revertedHtml, /data-testid="button-eren-undo"/);

  const runningHtml = renderToStaticMarkup(
    createElement(ErenTranscriptView, {
      trace: {
        ...sampleCompletedTrace,
        status: 'running',
      },
      onStop: () => undefined,
    }),
  );
  assert.match(runningHtml, /data-testid="status-eren-running"/);
  assert.match(runningHtml, /class="eren-running-pulse"/);
  assert.match(runningHtml, /data-testid="button-eren-stop"/);
  assert.match(runningHtml, /Stop/);
});

test('App.tsx mode switcher includes Eren as the 5th item with exact required label', () => {
  const appSource = fs.readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.match(
    appSource,
    /Eren: fast single agent, edits files directly, undo available/,
  );
});

test('ErenTranscriptView renders "Paused: AI provider rate limit" banner with Resume and Open preview buttons', () => {
  const pausedTrace = {
    sessionId: 'eren-paused-session',
    projectId: 'default',
    task: 'Create login page in `src/pages/login.tsx`',
    status: 'paused',
    createdAt: '2026-11-10T12:00:00.000Z',
    pausedAt: '2026-11-10T12:01:00.000Z',
    pauseReason: 'AI provider rate limit',
    narration: ['I will create src/pages/login.tsx'],
    changedFiles: [
      {
        path: 'src/pages/login.tsx',
        operation: 'created',
        addedLines: 30,
        removedLines: 0,
        diff: '+export default function Login() {}',
        timestamp: '2026-11-10T12:00:45.000Z',
      },
    ],
    usage: {
      inputTokens: 5000,
      outputTokens: 1200,
      totalTokens: 6200,
      durationMs: 45000,
      turnCount: 1,
      toolCallCount: 1,
    },
    undoAvailable: true,
    events: [
      {
        id: 1,
        sessionId: 'eren-paused-session',
        type: 'file_changed',
        filePath: 'src/pages/login.tsx',
        operation: 'created',
        diff: '+export default function Login() {}',
        addedLines: 30,
        removedLines: 0,
        timestamp: '2026-11-10T12:00:45.000Z',
      },
    ],
  };

  const html = renderToStaticMarkup(
    createElement(ErenTranscriptView, {
      trace: pausedTrace,
      onResume: () => {},
      onOpenPreview: () => {},
    })
  );

  assert.match(html, /data-testid="status-eren-paused"/);
  assert.match(html, /Paused: AI provider rate limit/);
  assert.match(html, /data-testid="button-eren-resume"/);
  assert.match(html, /Resume/);
  assert.match(html, /data-testid="button-eren-open-preview"/);
  assert.match(html, /Open preview/);
});

test('buildErenNarrativeRun formats inline code within user bubbles', () => {
  const codeTrace = {
    sessionId: 'eren-code-prompt',
    projectId: 'default',
    task: 'Please edit `src/main.ts` and update `const count = 0;`',
    status: 'completed',
    createdAt: '2026-11-10T12:00:00.000Z',
    narration: [],
    changedFiles: [],
    usage: {
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
      durationMs: 1000,
      turnCount: 1,
      toolCallCount: 0,
    },
    undoAvailable: false,
    events: [],
  };

  const run = buildErenNarrativeRun(codeTrace);
  const userItem = run.items.find((item) => item.kind === 'user');
  assert.equal(userItem?.text, 'Please edit `src/main.ts` and update `const count = 0;`');
});

test('ErenTranscriptView renders mid-run steer input while running', () => {
  const runningTrace = {
    sessionId: 'eren-test-running',
    projectId: 'p1',
    status: 'running',
    turn: 2,
    maxTurns: 40,
    startTime: new Date().toISOString(),
    events: [],
    toolCalls: [],
    changedFiles: [],
    usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150, durationMs: 2000, turnCount: 2, toolCallCount: 1 },
    plan: { steps: [] },
  };

  const html = renderToStaticMarkup(
    createElement(ErenTranscriptView, {
      trace: runningTrace,
      onStop: () => {},
      onSteer: () => {},
    }),
  );

  assert.match(html, /data-testid="status-eren-running"/);
  assert.match(html, /data-testid="input-eren-steer"/);
  assert.match(html, /data-testid="button-eren-steer"/);
});

test('ErenTranscriptView shows "Terminal: shell (trusted instance)" banner only in shell mode', () => {
  const shellHtml = renderToStaticMarkup(
    createElement(ErenTranscriptView, {
      trace: sampleCompletedTrace,
      terminalMode: 'shell',
    }),
  );
  assert.match(shellHtml, /data-testid="terminal-mode-banner"/);
  assert.match(shellHtml, /Terminal: shell \(trusted instance\)/);

  const checksHtml = renderToStaticMarkup(
    createElement(ErenTranscriptView, {
      trace: sampleCompletedTrace,
      terminalMode: 'checks',
    }),
  );
  assert.doesNotMatch(checksHtml, /data-testid="terminal-mode-banner"/);
  assert.doesNotMatch(checksHtml, /Terminal: shell \(trusted instance\)/);
});

test('dedupeErenEvents deduplicates by (sessionId, seq) across StrictMode double mount and SSE Last-Event-ID reconnect', () => {
  const seenKeys = new Set();
  const initialEvents = [
    { id: '1', seq: 1, sequence: 1, sessionId: 'sess-dup', type: 'session_started', message: 'Started', timestamp: '2026-11-10T10:00:00Z' },
    { id: '2', seq: 2, sequence: 2, sessionId: 'sess-dup', type: 'tool_started', tool: 'edit_file', input: { path: 'style.css' }, timestamp: '2026-11-10T10:00:01Z' },
  ];
  const firstPass = dedupeErenEvents('sess-dup', initialEvents, seenKeys);
  assert.equal(firstPass.length, 2);

  // StrictMode double effect + SSE reconnect replaying seq 1 & 2 alongside new seq 3
  const replayAndNew = [
    { id: '1', seq: 1, sequence: 1, sessionId: 'sess-dup', type: 'session_started', message: 'Started', timestamp: '2026-11-10T10:00:00Z' },
    { id: '2', seq: 2, sequence: 2, sessionId: 'sess-dup', type: 'tool_started', tool: 'edit_file', input: { path: 'style.css' }, timestamp: '2026-11-10T10:00:01Z' },
    { id: '3', seq: 3, sequence: 3, sessionId: 'sess-dup', type: 'tool_completed', tool: 'edit_file', input: { path: 'style.css' }, output: { ok: true, durationMs: 250 }, timestamp: '2026-11-10T10:00:02Z' },
  ];
  const secondPass = dedupeErenEvents('sess-dup', replayAndNew, seenKeys);
  assert.equal(secondPass.length, 1);
  assert.equal(secondPass[0].seq, 3);

  const normalized = normalizeErenEvent(secondPass[0], 'sess-dup');
  assert.equal(normalized.toolName, 'edit_file');
  assert.equal(normalized.filePath, 'style.css');
  assert.equal(normalized.durationMs, 250);
});

test('ErenTranscriptView renders running peek "Editing style.css", clickable paths, and exactly one user bubble', () => {
  const liveBackendTrace = {
    sessionId: 'eren-live-1',
    projectId: 'default',
    task: 'Update style.css and run tests',
    status: 'running',
    createdAt: '2026-11-10T10:00:00.000Z',
    narration: [],
    changedFiles: [],
    usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120, durationMs: 500, turnCount: 1, toolCallCount: 2 },
    undoAvailable: false,
    events: [
      { id: '1', seq: 1, sessionId: 'eren-live-1', type: 'tool_started', tool: 'read_file', toolCallId: 'tc1', input: { path: 'style.css' }, timestamp: '2026-11-10T10:00:01.000Z' },
      { id: '2', seq: 2, sessionId: 'eren-live-1', type: 'tool_completed', tool: 'read_file', toolCallId: 'tc1', input: { path: 'style.css' }, output: { ok: true, durationMs: 120, content: 'body { color: red; }' }, timestamp: '2026-11-10T10:00:01.120Z' },
      { id: '3', seq: 3, sessionId: 'eren-live-1', type: 'tool_started', tool: 'edit_file', toolCallId: 'tc2', input: { path: 'style.css' }, timestamp: '2026-11-10T10:00:02.000Z' },
    ],
  };

  const html = renderToStaticMarkup(
    createElement(ErenTranscriptView, {
      trace: liveBackendTrace,
      onStop: () => undefined,
      onOpenFile: () => undefined,
    }),
  );

  const userBubbles = [...html.matchAll(/class="narrative-user-bubble"/g)];
  assert.equal(userBubbles.length, 1, 'Expected exactly one user bubble per turn');
  assert.match(html, /2 actions/);
  assert.match(html, /data-testid="narrative-action-peek">Editing style\.css</);
  assert.match(html, /class="agent-tool-call-file-link"[^>]*aria-label="style\.css"/);
});

test('ErenTranscriptView handles backend tool_failed events as failed tool calls with error detail', () => {
  const failedToolTrace = {
    sessionId: 'eren-fail-1',
    projectId: 'default',
    task: 'Read protected .env',
    status: 'completed',
    createdAt: '2026-11-10T10:00:00.000Z',
    narration: [],
    changedFiles: [],
    usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120, durationMs: 300, turnCount: 1, toolCallCount: 1 },
    undoAvailable: false,
    events: [
      { id: '1', seq: 1, sessionId: 'eren-fail-1', type: 'tool_started', tool: 'read_file', toolCallId: 'tc-fail', input: { path: '.env' }, timestamp: '2026-11-10T10:00:01.000Z' },
      { id: '2', seq: 2, sessionId: 'eren-fail-1', type: 'tool_failed', tool: 'read_file', toolCallId: 'tc-fail', input: { path: '.env' }, output: { ok: false, error: 'Protected path rejected' }, status: 'failed', timestamp: '2026-11-10T10:00:01.200Z' },
    ],
  };

  const run = buildErenNarrativeRun(failedToolTrace);
  const actionBatch = run.items.find((item) => item.kind === 'actions');
  assert.ok(actionBatch && actionBatch.kind === 'actions');
  assert.equal(actionBatch.calls[0].status, 'failed');
  assert.equal(actionBatch.calls[0].error, 'Protected path rejected');

  const html = renderToStaticMarkup(createElement(ErenTranscriptView, { trace: failedToolTrace }));
  assert.match(html, /Protected path rejected/);
});

test('EREN 7A: Final summary MarkdownRenderer renders headings, bold, lists, code blocks, preserved line breaks, and strips unsafe links/HTML', () => {
  const mdTrace = {
    sessionId: 'eren-md-1',
    projectId: 'default',
    task: 'Summarize changes safely',
    status: 'completed',
    createdAt: '2026-11-10T10:00:00.000Z',
    summary: [
      '### Changes applied',
      '**Primary file**: `src/app.ts`',
      'Line one inside paragraph',
      'Line two preserved',
      '',
      '- Bullet one with *italic*',
      '- Safe link: [Docs](https://example.com/docs) and blocked: [Bad](javascript:alert(1))',
      '- Raw HTML: <script>alert("xss")</script>',
      '',
      '```ts',
      'export const answer = 42;',
      '```',
    ].join('\n'),
    narration: [],
    changedFiles: [],
    usage: {
      inputTokens: 1000,
      cachedTokens: 600,
      outputTokens: 200,
      totalTokens: 1200,
      durationMs: 12000,
      turnCount: 2,
      toolCallCount: 1,
    },
    undoAvailable: false,
    events: [],
  };

  const html = renderToStaticMarkup(createElement(ErenTranscriptView, { trace: mdTrace }));
  assert.match(html, /<h3[^>]*>Changes applied<\/h3>/);
  assert.match(html, /<strong[^>]*>Primary file<\/strong>/);
  assert.match(html, /<em[^>]*>italic<\/em>/);
  assert.match(html, /Line one inside paragraph<br\/>Line two preserved/);
  assert.match(html, /href="https:\/\/example\.com\/docs"/);
  assert.doesNotMatch(html, /javascript:/i);
  assert.match(html, /class="inline-link-blocked">Bad<\/span>/);
  assert.doesNotMatch(html, /<script>/i);
  assert.match(html, /&lt;script&gt;alert/);
  assert.match(html, /class="code-block"/);
  assert.match(html, /Copy/);
  // Cached token percentage share shown in Worked for details
  assert.match(html, /Cached: 600 tokens \(60%\)/);
});

test('EREN 7A: resolveErenTurnSessionId and dedupeErenStoredTurns collapse id-only duplicates and avoid double rendering', () => {
  assert.equal(resolveErenTurnSessionId({ id: 'sess-only-id', task: 'hello' }), 'sess-only-id');
  assert.equal(
    resolveErenTurnSessionId({ id: 'fallback', sessionId: 'sess-explicit', task: 'hello' }),
    'sess-explicit',
  );

  const rawTurns = [
    {
      id: 'sess-1',
      task: 'Build landing page',
      status: 'running',
      createdAt: '2026-11-10T10:00:00.000Z',
    },
    {
      // Same session appearing again with sessionId set
      sessionId: 'sess-1',
      task: 'Build landing page',
      status: 'completed',
      summary: 'Done',
      createdAt: '2026-11-10T10:00:00.000Z',
    },
    {
      // Legacy duplicate session created within 2s with identical trimmed prompt
      id: 'sess-2',
      task: 'Build landing page',
      status: 'running',
      createdAt: '2026-11-10T10:00:01.500Z',
    },
    {
      // Distinct follow-up turn later in the conversation
      id: 'sess-3',
      task: 'Add dark mode toggle',
      status: 'completed',
      createdAt: '2026-11-10T10:01:00.000Z',
    },
  ];

  const deduped = dedupeErenStoredTurns(rawTurns);
  assert.equal(deduped.length, 2);
  assert.equal(deduped[0].sessionId, 'sess-1');
  assert.equal(deduped[0].status, 'completed');
  assert.equal(deduped[1].sessionId, 'sess-3');
});

test('EREN 7B: renders crisp UI action rows for all 11 7B tools and interactive ask_user waiting card', () => {
  const trace7b = {
    sessionId: 'eren-7b-ui',
    projectId: 'default',
    task: 'Verify all EREN 7B tool rows and ask_user prompt',
    status: 'waiting_for_user',
    createdAt: '2026-11-18T10:00:00.000Z',
    pendingQuestion: {
      toolCallId: 'ask-ui-1',
      question: 'Which port should the preview use?',
      options: ['3000', '5173'],
      requestedAt: '2026-11-18T10:00:10.000Z',
    },
    narration: [],
    changedFiles: [],
    usage: { inputTokens: 1000, cachedTokens: 0, outputTokens: 200, totalTokens: 1200, durationMs: 4000, turnCount: 2, toolCallCount: 11 },
    undoAvailable: false,
    events: [
      { id: 1, seq: 1, sessionId: 'eren-7b-ui', type: 'tool_completed', tool: 'multi_edit', toolCallId: 't1', input: { edits: [{ path: 'a.ts' }, { path: 'b.ts' }] }, output: { ok: true, files: [{ path: 'a.ts' }, { path: 'b.ts' }] }, timestamp: '2026-11-18T10:00:01Z' },
      { id: 2, seq: 2, sessionId: 'eren-7b-ui', type: 'tool_completed', tool: 'code_outline', toolCallId: 't2', input: { path: 'src/App.tsx' }, output: { ok: true, symbols: [{ name: 'App', kind: 'function', startLine: 1, endLine: 20 }] }, timestamp: '2026-11-18T10:00:02Z' },
      { id: 3, seq: 3, sessionId: 'eren-7b-ui', type: 'tool_completed', tool: 'find_references', toolCallId: 't3', input: { symbol: 'useEren' }, output: { ok: true, total: 3, references: [{ path: 'src/App.tsx', line: 12, col: 4 }] }, timestamp: '2026-11-18T10:00:03Z' },
      { id: 4, seq: 4, sessionId: 'eren-7b-ui', type: 'tool_completed', tool: 'get_diagnostics', toolCallId: 't4', input: { script: 'typecheck' }, output: { ok: true, errorCount: 0, diagnostics: [] }, timestamp: '2026-11-18T10:00:04Z' },
      { id: 5, seq: 5, sessionId: 'eren-7b-ui', type: 'tool_completed', tool: 'review_changes', toolCallId: 't5', input: {}, output: { ok: true, files: [{ path: 'a.ts' }], totalAdded: 4, totalRemoved: 1 }, timestamp: '2026-11-18T10:00:05Z' },
      { id: 6, seq: 6, sessionId: 'eren-7b-ui', type: 'tool_completed', tool: 'git_inspect', toolCallId: 't6', input: { action: 'status' }, output: { ok: true, isGitRepo: false, message: 'not a git repo' }, timestamp: '2026-11-18T10:00:06Z' },
      { id: 7, seq: 7, sessionId: 'eren-7b-ui', type: 'tool_completed', tool: 'web_fetch', toolCallId: 't7', input: { url: 'https://example.com' }, output: { ok: true, url: 'https://example.com', statusCode: 200, bytesFetched: 512 }, timestamp: '2026-11-18T10:00:07Z' },
      { id: 8, seq: 8, sessionId: 'eren-7b-ui', type: 'tool_completed', tool: 'web_search', toolCallId: 't8', input: { query: 'vite config' }, output: { ok: true, sources: [{ title: 'Vite', url: 'https://vite.dev' }] }, timestamp: '2026-11-18T10:00:08Z' },
      { id: 9, seq: 9, sessionId: 'eren-7b-ui', type: 'tool_completed', tool: 'update_project_notes', toolCallId: 't9', input: { section: 'Setup' }, output: { ok: true, section: 'Setup', bytes: 128 }, timestamp: '2026-11-18T10:00:09Z' },
      { id: 10, seq: 10, sessionId: 'eren-7b-ui', type: 'tool_completed', tool: 'preview_interact', toolCallId: 't10', input: { steps: [{ action: 'wait_for', ms: 50 }] }, output: { ok: true, available: false, skipped: true }, timestamp: '2026-11-18T10:00:09.5Z' },
      { id: 11, seq: 11, sessionId: 'eren-7b-ui', type: 'tool_completed', tool: 'ask_user', toolCallId: 'ask-ui-1', input: { question: 'Which port should the preview use?' }, output: { ok: true, pendingUserAnswer: true, question: 'Which port should the preview use?', options: ['3000', '5173'] }, timestamp: '2026-11-18T10:00:10Z' },
    ],
  };

  const html = renderToStaticMarkup(
    createElement(ErenTranscriptView, {
      trace: trace7b,
      onAnswerQuestion: () => undefined,
      onStop: () => undefined,
      onOpenFile: () => undefined,
    }),
  );

  assert.match(html, /Multi-edited 2 files/);
  assert.match(html, /Outlined src\/App\.tsx \(1 symbols\)/);
  assert.match(html, /Found references for &#x27;useEren&#x27; \(3 matches\)/);
  assert.match(html, /Diagnostics: clean \(0 issues\)/);
  assert.match(html, /Reviewed changes \(1 file \+4 -1\)/);
  assert.match(html, /Git inspect \(status: not a git repo\)/);
  assert.match(html, /Fetched https:\/\/example\.com/);
  assert.match(html, /Searched web &#x27;vite config&#x27; \(1 sources\)/);
  assert.match(html, /Updated EREN\.md \(Setup\)/);
  assert.match(html, /Preview interact \(browser unavailable\)/);
  assert.match(html, /Asked user: Which port should the preview use\?/);

  assert.match(html, /data-testid="card-eren-ask-user"/);
  assert.match(html, /Which port should the preview use\?/);
  assert.match(html, /data-testid="button-eren-question-option-0"[^>]*>3000</);
  assert.match(html, /data-testid="button-eren-question-option-1"[^>]*>5173</);
  assert.match(html, /data-testid="input-eren-question-answer"/);
  assert.match(html, /data-testid="button-eren-question-submit"/);
});




