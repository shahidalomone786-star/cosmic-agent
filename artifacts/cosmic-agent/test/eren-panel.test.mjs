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
  hasTruncatedErenEventFields,
  parseErenSseFrames,
  formatErenDuration,
  formatErenTokens,
  buildErenAuthHeaders,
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

test('ErenTranscriptView keeps chat clean without rendering the Terminal: shell (trusted instance) status banner', () => {
  const html = renderToStaticMarkup(
    createElement(ErenTranscriptView, {
      trace: sampleCompletedTrace,
    }),
  );
  assert.doesNotMatch(html, /data-testid="terminal-mode-banner"/);
  assert.doesNotMatch(html, /Terminal: shell \(trusted instance\)/);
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

test('EREN 8C: paused state links to /settings/api-keys and Worked details list used personal key labels without secrets', () => {
  const pausedWithReason = {
    sessionId: 'eren-8c-paused',
    projectId: 'default',
    task: 'Build feature',
    status: 'paused',
    createdAt: '2026-11-20T10:00:00.000Z',
    pauseReason: 'all your keys are cooling down or invalid',
    narration: [],
    changedFiles: [],
    usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120, durationMs: 2000, turnCount: 1, toolCallCount: 0 },
    undoAvailable: false,
    events: [],
  };

  const pausedHtml = renderToStaticMarkup(
    createElement(ErenTranscriptView, {
      trace: pausedWithReason,
      onResume: () => undefined,
      onOpenApiKeys: () => undefined,
    }),
  );
  assert.match(pausedHtml, /data-testid="link-eren-add-keys"/);
  assert.match(pausedHtml, /href="\/settings\/api-keys"/);
  assert.match(pausedHtml, /Add your own keys/);
  assert.match(pausedHtml, /all your keys are cooling down or invalid/);

  const multiKeyTrace = {
    ...sampleCompletedTrace,
    sessionId: 'eren-8c-keys',
    events: [
      ...sampleCompletedTrace.events,
      { id: 90, sessionId: 'eren-8c-keys', type: 'usage_recorded', keyId: 'k1', keyLabel: 'Primary', timestamp: '2026-11-20T10:00:08Z' },
      { id: 91, sessionId: 'eren-8c-keys', type: 'usage_recorded', keyId: 'k2', keyLabel: 'Backup', timestamp: '2026-11-20T10:00:09Z' },
      { id: 92, sessionId: 'eren-8c-keys', type: 'usage_recorded', keyId: 'k1', keyLabel: 'Primary', timestamp: '2026-11-20T10:00:10Z' },
      { id: 93, sessionId: 'eren-8c-keys', type: 'usage_recorded', keyId: 'k3', keyLabel: 'Work', timestamp: '2026-11-20T10:00:11Z' },
    ],
  };

  const workedHtml = renderToStaticMarkup(
    createElement(ErenTranscriptView, {
      trace: multiKeyTrace,
    }),
  );
  assert.match(workedHtml, /data-testid="text-eren-used-keys"/);
  assert.match(workedHtml, /Used 3 of your keys \(<!-- -->Primary, Backup, Work<!-- -->\)|Used 3 of your keys \(Primary, Backup, Work\)/);
  assert.doesNotMatch(workedHtml, /AIza/);
});

test('EREN TRACE FIX: parseErenSseFrames handles LF/CRLF, chunk boundaries, multi-line data, wrapped payloads, and EOF flush', () => {
  const chunk1 = [
    ': keepalive',
    'id: 1',
    'event: tool_started',
    'data: {"sessionId":"s1","tool":"read_file",',
    'data: "input":{"path":"style.css"}}',
    '',
    'id: 2\r',
    'event: terminal_output\r',
    'data: {"erenEvent":{"sessionId":"s1","type":"terminal_output","tool":"run_command","output":{"chunk":"PASS"}}}',
  ].join('\n');

  const first = parseErenSseFrames(chunk1, '', false);
  assert.equal(first.events.length, 1);
  assert.equal(first.events[0].type, 'tool_started');
  assert.equal(first.events[0].seq, 1);
  assert.equal(first.events[0].input.path, 'style.css');

  // Second frame arrives split across chunks and closes at EOF without trailing blank line
  const second = parseErenSseFrames('', first.remainder, true);
  assert.equal(second.events.length, 1);
  assert.equal(second.events[0].type, 'terminal_output');
  assert.equal(second.events[0].seq, 2);
  assert.equal(second.events[0].output.chunk, 'PASS');
});

test('EREN TRACE FIX: strips depth-truncated SSE placeholders and flags truncated events for fast trace hydration', () => {
  const truncatedRaw = {
    id: '4',
    seq: 4,
    sessionId: 's-trunc',
    type: 'tool_started',
    tool: 'edit_file',
    toolCallId: 'tc-edit',
    input: { path: '[truncated]', old_string: '[truncated]' },
    timestamp: '2026-11-20T12:00:00Z',
  };
  assert.equal(hasTruncatedErenEventFields(truncatedRaw), true);
  const normalized = normalizeErenEvent(truncatedRaw, 's-trunc');
  assert.equal(normalized.filePath, undefined);
  assert.equal(normalized.toolArgs?.path, undefined);

  const cleanRaw = {
    id: '5',
    seq: 5,
    sessionId: 's-trunc',
    type: 'tool_started',
    tool: 'edit_file',
    toolCallId: 'tc-edit',
    input: { path: 'style.css' },
    timestamp: '2026-11-20T12:00:01Z',
  };
  assert.equal(hasTruncatedErenEventFields(cleanRaw), false);
  assert.equal(normalizeErenEvent(cleanRaw, 's-trunc').filePath, 'style.css');
});

test('EREN TRACE FIX: live running trace auto-expands ActionGroup, keeps active tool status across file_changed/terminal_output, strips boilerplate messages, and collapses on completion', () => {
  const liveTrace = {
    sessionId: 'eren-live-trace-fix',
    projectId: 'default',
    task: 'Edit style.css and run checks',
    status: 'running',
    createdAt: '2026-11-20T12:00:00.000Z',
    narration: [],
    changedFiles: [],
    usage: { inputTokens: 200, outputTokens: 40, totalTokens: 240, durationMs: 1200, turnCount: 1, toolCallCount: 2 },
    undoAvailable: false,
    events: [
      {
        id: '1',
        seq: 1,
        sessionId: 'eren-live-trace-fix',
        type: 'tool_started',
        tool: 'read_file',
        toolCallId: 'tc-read',
        input: { path: 'style.css', start_line: 1, end_line: 10 },
        message: 'Running read_file',
        timestamp: '2026-11-20T12:00:01.000Z',
      },
      {
        id: '2',
        seq: 2,
        sessionId: 'eren-live-trace-fix',
        type: 'tool_completed',
        tool: 'read_file',
        toolCallId: 'tc-read',
        input: { path: 'style.css', start_line: 1, end_line: 10 },
        output: { ok: true, durationMs: 120, start_line: 1, end_line: 10, content: 'body { color: #fff; }' },
        message: 'read_file completed.',
        timestamp: '2026-11-20T12:00:01.120Z',
      },
      {
        id: '3',
        seq: 3,
        sessionId: 'eren-live-trace-fix',
        type: 'tool_started',
        tool: 'edit_file',
        toolCallId: 'tc-edit',
        input: { path: 'style.css' },
        message: 'Running edit_file',
        timestamp: '2026-11-20T12:00:02.000Z',
      },
      {
        id: '4',
        seq: 4,
        sessionId: 'eren-live-trace-fix',
        type: 'file_changed',
        toolCallId: 'tc-edit',
        filePath: 'style.css',
        operation: 'updated',
        addedLines: 3,
        removedLines: 1,
        timestamp: '2026-11-20T12:00:02.200Z',
      },
    ],
  };

  const liveHtml = renderToStaticMarkup(
    createElement(ErenTranscriptView, {
      trace: liveTrace,
      onStop: () => undefined,
      onOpenFile: () => undefined,
    }),
  );

  // ActionGroup auto-opens while running so live ToolCallView rows are immediately visible
  assert.match(liveHtml, /<details class="narrative-actions" data-testid="[^"]+" open="">/);
  // Boilerplate "read_file completed." stripped so rich line range summary renders
  assert.match(liveHtml, /Read style\.css \(lines 1-10\)/);
  assert.doesNotMatch(liveHtml, /read_file completed\./);
  // Active running tool row uses present-continuous phrasing + Running status
  assert.match(liveHtml, /Editing style\.css/);
  assert.match(liveHtml, /data-testid="agent-tool-call-running"/);
  // Running status row keeps "Editing style.css…" instead of reverting to generic "Working on workspace files…"
  assert.match(liveHtml, /data-testid="status-eren-running"[\s\S]*Editing style\.css…/);

  // Once the run completes, the ActionGroup defaults back to collapsed
  const completedTrace = {
    ...liveTrace,
    status: 'completed',
    events: [
      ...liveTrace.events,
      {
        id: '5',
        seq: 5,
        sessionId: 'eren-live-trace-fix',
        type: 'tool_completed',
        tool: 'edit_file',
        toolCallId: 'tc-edit',
        input: { path: 'style.css' },
        output: { ok: true, durationMs: 280 },
        timestamp: '2026-11-20T12:00:02.280Z',
      },
    ],
  };
  const completedHtml = renderToStaticMarkup(
    createElement(ErenTranscriptView, {
      trace: completedTrace,
      onOpenFile: () => undefined,
    }),
  );
  assert.match(completedHtml, /<details class="narrative-actions" data-testid="[^"]+">/);
  assert.doesNotMatch(completedHtml, /<details class="narrative-actions" data-testid="[^"]+" open="">/);
  assert.match(completedHtml, /Edited style\.css \+3 -1/);
});

test('EREN BRANDING: renders theme-aware custom logo, continuous loading.json, and active-only wave.json over running tool icons', () => {
  const liveTrace = {
    sessionId: 'eren-brand-live',
    projectId: 'default',
    task: 'Edit style.css',
    status: 'running',
    createdAt: '2026-11-20T12:00:00.000Z',
    narration: [],
    changedFiles: [],
    usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120, durationMs: 800, turnCount: 1, toolCallCount: 2 },
    undoAvailable: false,
    events: [
      {
        id: '1',
        seq: 1,
        sessionId: 'eren-brand-live',
        type: 'tool_started',
        tool: 'read_file',
        toolCallId: 'tc-done',
        input: { path: 'style.css' },
        timestamp: '2026-11-20T12:00:01.000Z',
      },
      {
        id: '2',
        seq: 2,
        sessionId: 'eren-brand-live',
        type: 'tool_completed',
        tool: 'read_file',
        toolCallId: 'tc-done',
        input: { path: 'style.css' },
        output: { ok: true, durationMs: 90 },
        timestamp: '2026-11-20T12:00:01.090Z',
      },
      {
        id: '3',
        seq: 3,
        sessionId: 'eren-brand-live',
        type: 'tool_started',
        tool: 'edit_file',
        toolCallId: 'tc-active',
        input: { path: 'style.css' },
        timestamp: '2026-11-20T12:00:02.000Z',
      },
    ],
  };

  const liveHtml = renderToStaticMarkup(
    createElement(ErenTranscriptView, {
      trace: liveTrace,
      onStop: () => undefined,
    }),
  );

  // 1. Custom logo renders in running status row (defaults to dark theme in Node SSR)
  assert.match(liveHtml, /data-testid="img-eren-status-logo"/);
  assert.match(liveHtml, /src="\/assets\/eren\/logo-dark\.png"/);

  // 2. loading.json renders inside status-eren-running with its 3 colored ring strokes
  assert.match(liveHtml, /data-testid="eren-loading-animation"/);
  assert.match(liveHtml, /class="eren-loading-lottie"/);
  assert.match(liveHtml, /#f203d0|#f9a806|#00a8f2/i);

  // 3. wave.json renders ONLY for the active running tool icon (1 in ActionGroup summary + 1 in ToolCallView row = 2), NOT for the completed read_file tool
  const waveMatches = [...liveHtml.matchAll(/data-testid="eren-tool-wave-animation"/g)];
  assert.equal(waveMatches.length, 2, 'Expected wave.json exclusively on the 1 active tool icon (summary + row)');
  assert.match(liveHtml, /<linearGradient/);

  // 4. Once all tools complete and session finishes, logo, loading.json, and wave.json all unmount
  const completedTrace = {
    ...liveTrace,
    status: 'completed',
    events: [
      ...liveTrace.events,
      {
        id: '4',
        seq: 4,
        sessionId: 'eren-brand-live',
        type: 'tool_completed',
        tool: 'edit_file',
        toolCallId: 'tc-active',
        input: { path: 'style.css' },
        output: { ok: true, durationMs: 210 },
        timestamp: '2026-11-20T12:00:02.210Z',
      },
    ],
  };

  const completedHtml = renderToStaticMarkup(
    createElement(ErenTranscriptView, {
      trace: completedTrace,
    }),
  );
  assert.doesNotMatch(completedHtml, /data-testid="img-eren-status-logo"/);
  assert.doesNotMatch(completedHtml, /data-testid="eren-loading-animation"/);
  assert.doesNotMatch(completedHtml, /data-testid="eren-tool-wave-animation"/);
});

test('EREN AUTH HEADERS: attaches x-cosmic-session and Bearer headers from prop or localStorage for iframe trace/SSE auth', () => {
  const explicit = buildErenAuthHeaders('sess-prop-token', { Accept: 'text/event-stream' });
  assert.equal(explicit['x-cosmic-session'], 'sess-prop-token');
  assert.equal(explicit.Authorization, 'Bearer sess-prop-token');
  assert.equal(explicit.Accept, 'text/event-stream');

  const prevWindow = globalThis.window;
  try {
    globalThis.window = {
      localStorage: {
        getItem: (key) => (key === 'cosmic_session_token' ? 'sess-storage-token' : null),
      },
    };
    const fromStorage = buildErenAuthHeaders(undefined, { 'Last-Event-ID': '4' });
    assert.equal(fromStorage['x-cosmic-session'], 'sess-storage-token');
    assert.equal(fromStorage.Authorization, 'Bearer sess-storage-token');
    assert.equal(fromStorage['Last-Event-ID'], '4');
  } finally {
    if (prevWindow === undefined) {
      delete globalThis.window;
    } else {
      globalThis.window = prevWindow;
    }
  }
});

test('EREN TITAN UI: theme-aware Titan icons, active-only wave.json overlay, and structured Titan report details', () => {
  for (const file of [
    'attack-titan-dark.png',
    'attack-titan-light.png',
    'colossal-titan-dark.png',
    'colossal-titan-light.png',
    'armored-titan-dark.png',
    'armored-titan-light.png',
  ]) {
    assert.equal(
      fs.existsSync(new URL(`../public/assets/eren/titans/${file}`, import.meta.url)),
      true,
      `Missing Titan icon asset: ${file}`,
    );
  }

  const runningTitanTrace = {
    sessionId: 'eren-titan-ui-01',
    projectId: 'default',
    task: 'Audit routes and refactor parser using Titan sub-agents',
    status: 'running',
    createdAt: '2026-11-21T10:00:00.000Z',
    narration: ['I will deploy Colossal Titan to audit routes and Attack Titan to refactor parser.ts.'],
    changedFiles: [],
    usage: { inputTokens: 200, outputTokens: 50, totalTokens: 250, durationMs: 1200, turnCount: 1, toolCallCount: 2 },
    undoAvailable: false,
    events: [
      {
        id: '1',
        seq: 1,
        sessionId: 'eren-titan-ui-01',
        type: 'tool_started',
        tool: 'summon_titan',
        toolCallId: 'tc-colossal',
        input: {
          titan_name: 'Colossal Titan',
          directive: 'Audit API route validation.',
          execution_mode: 'read_only',
          priority: 'normal',
        },
        timestamp: '2026-11-21T10:00:01.000Z',
      },
      {
        id: '2',
        seq: 2,
        sessionId: 'eren-titan-ui-01',
        type: 'tool_completed',
        tool: 'summon_titan',
        toolCallId: 'tc-colossal',
        input: {
          titan_name: 'Colossal Titan',
          directive: 'Audit API route validation.',
          execution_mode: 'read_only',
          priority: 'normal',
        },
        output: {
          ok: true,
          titan_name: 'Colossal Titan',
          execution_mode: 'read_only',
          priority: 'normal',
          directive: 'Audit API route validation.',
          turns: 2,
          usage: { inputTokens: 120, outputTokens: 40, totalTokens: 160 },
          durationMs: 420,
          report: {
            status: 'completed',
            summary: 'Audited routes/api.ts and found 1 missing schema check.',
            findings: ['POST /items missing title length guard'],
            files_inspected: ['src/routes/api.ts'],
            files_modified: [],
            risks: ['Unbounded title string'],
          },
        },
        timestamp: '2026-11-21T10:00:01.420Z',
      },
      {
        id: '3',
        seq: 3,
        sessionId: 'eren-titan-ui-01',
        type: 'tool_started',
        tool: 'summon_titan',
        toolCallId: 'tc-attack',
        input: {
          titan_name: 'Attack Titan',
          directive: 'Refactor src/parser.ts to handle empty inputs safely.',
          execution_mode: 'write_enabled',
          priority: 'high',
        },
        timestamp: '2026-11-21T10:00:02.000Z',
      },
    ],
  };

  // Dark theme (default SSR)
  const darkHtml = renderToStaticMarkup(
    createElement(ErenTranscriptView, {
      trace: runningTitanTrace,
      onStop: () => undefined,
    }),
  );
  assert.match(darkHtml, /Deploying Attack Titan/);
  assert.match(darkHtml, /Colossal Titan reported \(completed\)/);
  assert.match(darkHtml, /src="\/assets\/eren\/titans\/attack-titan-dark\.png"/);
  assert.match(darkHtml, /src="\/assets\/eren\/titans\/colossal-titan-dark\.png"/);
  // Wave overlay appears ONLY on the 1 running Titan (1 in summary strip + 1 in row = 2), NOT on completed Colossal Titan
  const darkWaves = [...darkHtml.matchAll(/data-testid="eren-tool-wave-animation"/g)];
  assert.equal(darkWaves.length, 2, 'Expected wave.json exclusively on running Attack Titan icon');
  // Structured Titan report details render cleanly
  assert.match(darkHtml, /data-testid="agent-tool-call-titan-report"/);
  assert.match(darkHtml, /Audited routes\/api\.ts and found 1 missing schema check\./);
  assert.match(darkHtml, /POST \/items missing title length guard/);
  assert.match(darkHtml, /src\/routes\/api\.ts/);
  assert.match(darkHtml, /Unbounded title string/);

  // Light theme (documentElement data-theme="light")
  const prevDoc = globalThis.document;
  try {
    globalThis.document = {
      documentElement: {
        getAttribute: (name) => (name === 'data-theme' ? 'light' : null),
      },
    };
    const lightHtml = renderToStaticMarkup(
      createElement(ErenTranscriptView, {
        trace: runningTitanTrace,
        onStop: () => undefined,
      }),
    );
    assert.match(lightHtml, /src="\/assets\/eren\/titans\/attack-titan-light\.png"/);
    assert.match(lightHtml, /src="\/assets\/eren\/titans\/colossal-titan-light\.png"/);
  } finally {
    if (prevDoc === undefined) {
      delete globalThis.document;
    } else {
      globalThis.document = prevDoc;
    }
  }

  // Once Attack Titan completes, wave.json unmounts immediately while Titan icons remain
  const finishedTitanTrace = {
    ...runningTitanTrace,
    status: 'completed',
    events: [
      ...runningTitanTrace.events,
      {
        id: '4',
        seq: 4,
        sessionId: 'eren-titan-ui-01',
        type: 'tool_completed',
        tool: 'summon_titan',
        toolCallId: 'tc-attack',
        input: {
          titan_name: 'Attack Titan',
          directive: 'Refactor src/parser.ts to handle empty inputs safely.',
          execution_mode: 'write_enabled',
          priority: 'high',
        },
        output: {
          ok: true,
          titan_name: 'Attack Titan',
          execution_mode: 'write_enabled',
          turns: 3,
          usage: { inputTokens: 180, outputTokens: 60, totalTokens: 240 },
          durationMs: 650,
          report: {
            status: 'completed',
            summary: 'Refactored parser.ts with empty-input guard.',
            findings: [],
            files_inspected: ['src/parser.ts'],
            files_modified: ['src/parser.ts'],
            risks: [],
          },
        },
        timestamp: '2026-11-21T10:00:02.650Z',
      },
    ],
  };

  const finishedHtml = renderToStaticMarkup(
    createElement(ErenTranscriptView, {
      trace: finishedTitanTrace,
    }),
  );
  assert.doesNotMatch(finishedHtml, /data-testid="eren-tool-wave-animation"/);
  assert.match(finishedHtml, /Attack Titan reported \(completed\)/);
  assert.match(finishedHtml, /src="\/assets\/eren\/titans\/attack-titan-dark\.png"/);
  assert.match(finishedHtml, /src\/parser\.ts/);
});

test('EREN VISUAL INTELLIGENCE UI: renders Design DNA & Visual QA tool rows and expandable VisualQaReportDisclosure with automated/AI separation', () => {
  const traceWithVisualQa = {
    sessionId: 'eren-vqa-ui-01',
    projectId: 'default',
    task: 'Establish Design DNA, build hero, and run Visual QA',
    status: 'completed',
    createdAt: '2026-11-22T10:00:00.000Z',
    narration: ['Establishing project Design DNA and running responsive visual checks.'],
    changedFiles: [
      {
        path: 'index.html',
        operation: 'updated',
        addedLines: 40,
        removedLines: 5,
        timestamp: '2026-11-22T10:00:10.000Z',
      },
    ],
    usage: { inputTokens: 800, outputTokens: 200, totalTokens: 1000, durationMs: 4200, turnCount: 2, toolCallCount: 3 },
    undoAvailable: true,
    visualQaRuns: [
      {
        id: 'vqa-iter-1',
        iteration: 1,
        max_iterations: 3,
        timestamp: '2026-11-22T10:00:20.000Z',
        entry_path: 'index.html',
        target_url: 'http://127.0.0.1:4100/index.html',
        target_source: 'static_preview',
        verification_status: 'REAL',
        passed: true,
        scores: {
          visual_hierarchy: 92,
          typography: 90,
          spacing: 91,
          color_contrast: 95,
          asset_consistency: 88,
          responsiveness: 94,
          interaction_quality: 89,
          overall_score: 91,
        },
        score_delta: 12,
        issues: [
          {
            id: 'contrast-hint-1',
            severity: 'low',
            category: 'contrast',
            viewport: 'mobile',
            title: 'Subcaption near borderline contrast',
            description: 'Secondary helper caption measured 4.3:1 on elevated surface.',
            suggested_fix: 'Increase text luminance slightly for crisp legibility.',
            assessment_source: 'automated_browser',
          },
        ],
        critical_issues: [],
        fixes_applied: [
          {
            title: 'Fixed mobile padding overflow',
            description: 'Constrained hero container width cleanly at 390px.',
            file_paths: ['index.html'],
          },
        ],
        warnings: [],
        assessment_boundary: 'Automated checks report deterministic Chromium DOM & contrast metrics; AI multimodal critique reflects visual composition review.',
        automated_checks: {
          assessment_source: 'automated_browser',
          summary: 'All 3 viewports rendered cleanly with zero overflow or broken images.',
          scores: { color_contrast: 95, responsiveness: 94 },
        },
        ai_visual_assessment: {
          assessment_source: 'ai_multimodal',
          summary: 'Clean typographic hierarchy and disciplined spacing rhythm.',
          scores: { visual_hierarchy: 92, typography: 90, spacing: 91, interaction_quality: 89 },
        },
        viewports: [
          {
            viewport: 'desktop',
            label: 'Desktop 1440x900',
            width: 1440,
            height: 900,
            horizontalOverflow: false,
            brokenImageCount: 0,
            lowContrastCount: 0,
            unlabeledControlCount: 0,
            thumbnailBase64: 'ZmFrZV90aHVtYg==',
            thumbnailMimeType: 'image/jpeg',
          },
          {
            viewport: 'mobile',
            label: 'Mobile 390x844',
            width: 390,
            height: 844,
            horizontalOverflow: false,
            brokenImageCount: 0,
            lowContrastCount: 1,
            unlabeledControlCount: 0,
            thumbnailBase64: 'ZmFrZV90aHVtYl9tb2I=',
            thumbnailMimeType: 'image/jpeg',
          },
        ],
        should_stop: true,
        stop_reason: 'passed',
        durationMs: 1120,
      },
    ],
    events: [
      { id: '1', seq: 1, sessionId: 'eren-vqa-ui-01', type: 'tool_completed', tool: 'get_design_dna', toolCallId: 'tc-dna-get', input: {}, output: { ok: true }, timestamp: '2026-11-22T10:00:01Z' },
      { id: '2', seq: 2, sessionId: 'eren-vqa-ui-01', type: 'tool_completed', tool: 'establish_design_dna', toolCallId: 'tc-dna-set', input: {}, output: { ok: true }, timestamp: '2026-11-22T10:00:02Z' },
      { id: '3', seq: 3, sessionId: 'eren-vqa-ui-01', type: 'tool_completed', tool: 'run_visual_qa', toolCallId: 'tc-vqa', input: { path: 'index.html' }, output: { ok: true, passed: true, verification_status: 'REAL', scores: { overall_score: 91 } }, timestamp: '2026-11-22T10:00:20Z' },
    ],
  };

  const html = renderToStaticMarkup(
    createElement(ErenTranscriptView, {
      trace: traceWithVisualQa,
      onOpenPreview: () => undefined,
    }),
  );

  // Tool action labels for Design DNA + Visual QA
  assert.match(html, /Inspected Project Design DNA/);
  assert.match(html, /Established Project Design DNA/);
  assert.match(html, /Visual QA index\.html/);

  // Compact expandable Visual QA disclosure footer (collapsed by default)
  assert.match(html, /data-testid="details-eren-visual-qa"/);
  assert.match(html, /Iter 1\/3 · 91\/100 \(Passed\) · \+12 vs prev · REAL/);
  assert.match(html, /Automated vs AI Assessment/);
  assert.match(html, /AI Multimodal Critique:/);
  assert.match(html, /Clean typographic hierarchy/);
  assert.match(html, /data-testid="card-visual-qa-desktop"/);
  assert.match(html, /data-testid="card-visual-qa-mobile"/);
  assert.match(html, /data-testid="grid-visual-qa-scores"/);
  assert.match(html, /data-testid="list-visual-qa-issues"/);
  assert.match(html, /Subcaption near borderline contrast/);
  assert.match(html, /Fixes applied before this check/);
});

test('EREN FUNCTIONAL QA UI: renders milestones, run_functional_qa rows, and FunctionalQaReportDisclosure across Dark and Light themes', () => {
  const runningFqaTrace = {
    sessionId: 'eren-fqa-live-01',
    projectId: 'default',
    task: 'Verify registration, API, and database persistence',
    status: 'running',
    createdAt: '2026-11-22T12:00:00.000Z',
    narration: ['Running functional verification against the active app server.'],
    changedFiles: [],
    usage: { inputTokens: 400, outputTokens: 80, totalTokens: 480, durationMs: 1800, turnCount: 1, toolCallCount: 1 },
    undoAvailable: false,
    events: [
      {
        id: '1',
        seq: 1,
        sessionId: 'eren-fqa-live-01',
        type: 'tool_started',
        tool: 'run_functional_qa',
        toolCallId: 'tc-fqa-live',
        input: { scope: 'full_app', target: 'http://127.0.0.1:3000' },
        timestamp: '2026-11-22T12:00:01Z',
      },
      {
        id: '2',
        seq: 2,
        sessionId: 'eren-fqa-live-01',
        type: 'check_completed',
        functionalQaMilestone: 'Testing Registration',
        detail: 'Submitting synthetic account form',
        timestamp: '2026-11-22T12:00:02Z',
      },
    ],
  };

  const runningHtml = renderToStaticMarkup(
    createElement(ErenTranscriptView, {
      trace: runningFqaTrace,
      onStop: () => undefined,
    }),
  );
  assert.match(runningHtml, /data-testid="status-eren-functional-qa-milestones"/);
  assert.match(runningHtml, /Testing Registration/);
  assert.match(runningHtml, /Running Functional QA http:\/\/127\.0\.0\.1:3000 · Testing Registration: Submitting synthetic account form/);

  const completedFqaTrace = {
    sessionId: 'eren-fqa-done-01',
    projectId: 'default',
    task: 'Run functional QA and fix failed API call',
    status: 'completed',
    createdAt: '2026-11-22T12:05:00.000Z',
    narration: [],
    changedFiles: [],
    usage: { inputTokens: 900, outputTokens: 210, totalTokens: 1110, durationMs: 3600, turnCount: 2, toolCallCount: 2 },
    undoAvailable: true,
    functionalQaRuns: [
      {
        id: 'fqa-run-1',
        iteration: 1,
        max_iterations: 3,
        scope: 'full_app',
        target: 'http://127.0.0.1:3000',
        target_url: 'http://127.0.0.1:3000',
        target_source: 'active_dev_server',
        repair_mode: 'repair_enabled',
        verification_status: 'REAL',
        status: 'partial',
        overall_summary: 'Functional QA partial: 1/2 passed, 1 failed, 1 failure(s) diagnosed',
        requirements_tested: [
          {
            requirement_id: 'REQ-1',
            description: 'Users can register and create tasks',
            status: 'failed',
            test_ids: ['wf-task'],
            evidence: ['wf-task: failed (HTTP 500)'],
          },
        ],
        test_suites: [
          {
            name: 'backend_integration',
            status: 'partial',
            passed_count: 1,
            failed_count: 1,
            skipped_count: 0,
            tests: [
              {
                id: 'wf-task',
                suite: 'backend_integration',
                title: 'POST /api/tasks persists task',
                requirement_id: 'REQ-1',
                status: 'failed',
                expected_outcome: 'HTTP 201 and SQLite row inserted',
                actual_outcome: 'HTTP 500 Internal Server Error',
                viewport: 'Desktop 1440x900',
                duration_ms: 145,
                console_errors: [],
                page_errors: [],
                failed_requests: ['POST /api/tasks -> 500'],
              },
            ],
          },
        ],
        failures: [
          {
            id: 'fqa_fail_1',
            test_id: 'wf-task',
            suite: 'backend_integration',
            requirement_id: 'REQ-1',
            category: 'API_FAILURE',
            severity: 'critical',
            title: 'POST /api/tasks failed',
            expected: 'HTTP 201',
            actual: 'HTTP 500',
            root_cause: 'Backend SQL INSERT referenced missing column.',
            suspected_files: ['server/routes.ts'],
            suggested_fix: 'Align SQL INSERT column list with schema.',
          },
        ],
        repairs: [
          {
            iteration: 1,
            title: 'Fixed INSERT columns in server/routes.ts',
            description: 'Updated query parameters',
            files_modified: ['server/routes.ts'],
            checkpoint_ref: 'undo:eren-fqa-done-01',
            status: 'verified',
          },
        ],
        regressions: [],
        unverified_requirements: [
          {
            requirement_id: 'REQ-2',
            description: 'Email notifications',
            reason: 'SMTP server not configured in sandbox',
          },
        ],
        cleanup_status: {
          status: 'completed',
          synthetic_records_created: 1,
          cleaned_resources: ['DELETE /api/tasks/12'],
          remaining_resources: [],
          notes: [],
        },
        should_stop: false,
        viewports_checked: ['desktop'],
        warnings: [],
        created_at: '2026-11-22T12:05:10.000Z',
        duration_ms: 1200,
      },
      {
        id: 'fqa-run-2',
        iteration: 2,
        max_iterations: 3,
        scope: 'full_app',
        target: 'http://127.0.0.1:3000',
        target_url: 'http://127.0.0.1:3000',
        target_source: 'active_dev_server',
        repair_mode: 'repair_enabled',
        verification_status: 'REAL',
        status: 'passed',
        overall_summary: 'Functional QA passed (2/2 checks passed across desktop, 0 regressions).',
        requirements_tested: [
          {
            requirement_id: 'REQ-1',
            description: 'Users can register and create tasks',
            status: 'verified',
            test_ids: ['wf-task'],
            evidence: ['wf-task: passed (HTTP 201)'],
          },
        ],
        test_suites: [
          {
            name: 'backend_integration',
            status: 'passed',
            passed_count: 2,
            failed_count: 0,
            skipped_count: 0,
            tests: [],
          },
        ],
        failures: [],
        repairs: [
          {
            iteration: 2,
            title: 'Verified SQL INSERT fix',
            description: 'Zero regressions',
            files_modified: ['server/routes.ts'],
            checkpoint_ref: 'undo:eren-fqa-done-01',
            status: 'verified',
          },
        ],
        regressions: [],
        unverified_requirements: [],
        cleanup_status: {
          status: 'completed',
          synthetic_records_created: 1,
          cleaned_resources: ['DELETE /api/tasks/13'],
          remaining_resources: [],
          notes: [],
        },
        should_stop: true,
        stop_reason: 'passed',
        viewports_checked: ['desktop'],
        warnings: [],
        created_at: '2026-11-22T12:05:25.000Z',
        duration_ms: 980,
      },
    ],
    events: [
      {
        id: '1',
        seq: 1,
        sessionId: 'eren-fqa-done-01',
        type: 'check_completed',
        functionalQaMilestone: 'Preparing Functional Test Plan',
        timestamp: '2026-11-22T12:05:01Z',
      },
      {
        id: '2',
        seq: 2,
        sessionId: 'eren-fqa-done-01',
        type: 'tool_completed',
        tool: 'run_functional_qa',
        toolCallId: 'tc-fqa-done',
        input: { scope: 'full_app', target: 'http://127.0.0.1:3000' },
        output: {
          ok: true,
          status: 'passed',
          verification_status: 'REAL',
          test_suites: [{ name: 'backend_integration', passed_count: 2, failed_count: 0 }],
          failures: [],
        },
        timestamp: '2026-11-22T12:05:25Z',
      },
    ],
  };

  const darkHtml = renderToStaticMarkup(
    createElement(ErenTranscriptView, {
      trace: completedFqaTrace,
      onOpenFile: () => undefined,
    }),
  );

  // Collapsed by default
  const disclosureMatch = darkHtml.match(/<details class="eren-qa-disclosure eren-fqa-disclosure"([^>]*)>/);
  assert.ok(disclosureMatch && !disclosureMatch[1].includes(' open'));
  assert.match(darkHtml, /Functional QA http:\/\/127\.0\.0\.1:3000 \(passed · 2 tests · REAL\)/);
  assert.match(darkHtml, /data-testid="details-eren-functional-qa"/);
  assert.match(darkHtml, /Iter 2\/3 · PASSED · 2\/2 passed · REAL/);
  assert.match(darkHtml, /data-testid="button-functional-qa-iter-1"/);
  assert.match(darkHtml, /data-testid="button-functional-qa-iter-2"/);
  assert.match(darkHtml, /data-testid="list-functional-qa-milestones"/);
  assert.match(darkHtml, /data-testid="list-functional-qa-requirements"/);
  assert.match(darkHtml, /data-testid="list-functional-qa-suites"/);
  assert.match(darkHtml, /data-testid="list-functional-qa-repairs"/);
  assert.match(darkHtml, /data-testid="text-functional-qa-cleanup"/);
  assert.match(darkHtml, /Test data cleanup: COMPLETED · 1 synthetic record\(s\)/);

  // Also test failed iteration 1 disclosure in Light theme
  const prevDoc = globalThis.document;
  try {
    globalThis.document = {
      documentElement: {
        getAttribute: (name) => (name === 'data-theme' ? 'light' : null),
      },
    };
    const failedOnlyTrace = {
      ...completedFqaTrace,
      functionalQaRuns: [completedFqaTrace.functionalQaRuns[0]],
    };
    const lightFailedHtml = renderToStaticMarkup(
      createElement(ErenTranscriptView, {
        trace: failedOnlyTrace,
        onOpenFile: () => undefined,
      }),
    );
    assert.match(lightFailedHtml, /Iter 1\/3 · PARTIAL · 1\/2 passed · 1 failure · REAL/);
    assert.match(lightFailedHtml, /data-testid="card-functional-qa-failure-fqa_fail_1"/);
    assert.match(lightFailedHtml, /API_FAILURE · CRITICAL/);
    assert.match(lightFailedHtml, /server\/routes\.ts/);
    assert.match(lightFailedHtml, /data-testid="list-functional-qa-unverified"/);
    assert.match(lightFailedHtml, /SMTP server not configured in sandbox/);
  } finally {
    if (prevDoc === undefined) {
      delete globalThis.document;
    } else {
      globalThis.document = prevDoc;
    }
  }
});

test('EREN Phase 7 UI: ErenTranscriptView renders execution state, QA verdict, estimated cost, routing decisions, and recovery attempts', () => {
  const phase7Trace = {
    ...sampleCompletedTrace,
    sessionId: 'eren-p7-obs',
    executionState: 'completed',
    qaVerdict: 'PASS',
    usage: {
      ...sampleCompletedTrace.usage,
      estimatedCostUsd: 0.0425,
    },
    modelRoutingDecisions: [
      {
        turn: 1,
        selectedCategory: 'flash_lite',
        selectedModelId: 'gemini-3.5-flash-lite',
        reason: 'Low-complexity inspection turn',
        inputTokens: 1200,
        outputTokens: 150,
        estimatedCostMicroUsd: 400,
        timestamp: '2026-11-25T10:00:01Z',
      },
      {
        turn: 2,
        selectedCategory: 'pro',
        selectedModelId: 'gemini-2.5-pro',
        reason: 'Complex code synthesis turn',
        inputTokens: 4500,
        outputTokens: 800,
        estimatedCostMicroUsd: 42100,
        timestamp: '2026-11-25T10:00:15Z',
      },
    ],
    recoveryAttempts: [
      {
        turn: 2,
        signature: 'identical_tool_call:read_file',
        reason: 'identical_tool_call',
        attempt: 1,
        action: 'warning',
        tool: 'read_file',
        timestamp: '2026-11-25T10:01:00Z',
      },
    ],
    functionalQaRuns: [
      {
        id: 'fqa-p7-1',
        iteration: 1,
        max_iterations: 3,
        scope: 'full_app',
        target_url: 'http://127.0.0.1:4199/',
        target_source: 'active_dev_server',
        repair_mode: 'repair_enabled',
        verification_status: 'REAL',
        verdict: 'NOT_VERIFIED',
        status: 'blocked',
        overall_summary: 'Headless Chromium unavailable.',
        requirements_tested: [],
        test_suites: [],
        failures: [],
        repairs: [],
        regressions: [],
        unverified_requirements: [],
        cleanup_status: {
          status: 'not_needed',
          synthetic_records_created: 0,
          cleaned_resources: [],
          remaining_resources: [],
          notes: [],
        },
        should_stop: true,
        stop_reason: 'browser_unavailable',
        viewports_checked: [],
        warnings: [],
        created_at: '2026-11-25T10:01:30Z',
        duration_ms: 120,
      },
    ],
  };

  const html = renderToStaticMarkup(
    createElement(ErenTranscriptView, {
      trace: phase7Trace,
      onOpenFile: () => undefined,
    }),
  );

  assert.match(html, /Worked for 2m 14s - 38K tokens/);
  assert.match(html, /data-testid="text-eren-execution-state"[^>]*>State: completed</);
  assert.match(html, /data-testid="text-eren-qa-verdict"[^>]*>QA: PASS</);
  assert.match(html, /data-testid="text-eren-estimated-cost"[^>]*>Est\. cost: \$0\.0425</);
  assert.match(html, /data-testid="text-eren-model-routes"[^>]*>Model routes: 2 \(gemini-2\.5-pro\)</);
  assert.match(html, /data-testid="text-eren-recovery-attempts"[^>]*>Recovery attempts: 1</);
  assert.match(html, /Verdict NOT_VERIFIED/);
});

test('EREN Phase 7 UI: ErenTranscriptView renders Pause button while running and displays user pauseReason honestly without pretending rate limit', () => {
  const runningHtml = renderToStaticMarkup(
    createElement(ErenTranscriptView, {
      trace: {
        ...sampleCompletedTrace,
        status: 'running',
      },
      onPause: () => undefined,
      onStop: () => undefined,
    }),
  );
  assert.match(runningHtml, /data-testid="button-eren-pause"/);
  assert.match(runningHtml, /Pause/);
  assert.match(runningHtml, /data-testid="button-eren-stop"/);

  const userPausedHtml = renderToStaticMarkup(
    createElement(ErenTranscriptView, {
      trace: {
        ...sampleCompletedTrace,
        status: 'paused',
        pauseReason: 'Paused by user',
      },
      onResume: () => undefined,
      onStop: () => undefined,
    }),
  );
  assert.match(userPausedHtml, /data-testid="status-eren-paused"/);
  assert.match(userPausedHtml, /Paused: Paused by user/);
  assert.doesNotMatch(userPausedHtml, /Paused: AI provider rate limit/);
  assert.match(userPausedHtml, /data-testid="button-eren-resume"/);
  assert.match(userPausedHtml, /data-testid="button-eren-stop"/);

  const maSource = fs.readFileSync(new URL('../src/pages/mobile-autonomy.tsx', import.meta.url), 'utf8');
  assert.match(maSource, /\/api\/eren\/sessions/);
  assert.match(maSource, /syncAutonomyTask:\s*true/);
});

test('EREN CONTEXTUAL POPUP UI: renders in-chat popup modal, masked password inputs, approval gate, and avoids chat settings redirect', () => {
  const apiKeyPopup = {
    popupId: 'popup-key-1',
    popupType: 'api_key_config',
    title: 'Configure Gemini API Key',
    explanation: 'Add and verify a Gemini key inside chat without leaving the conversation.',
    securityClassification: 'secret_credential',
    provider: 'gemini',
    requestedAt: '2026-11-27T00:00:00.000Z',
    validationRules: {
      requireBackendVerification: true,
      confirmButtonLabel: 'Save & Verify Key',
      cancelButtonLabel: 'Cancel',
    },
    requiredFields: [
      {
        name: 'provider',
        label: 'Provider',
        type: 'select',
        defaultValue: 'gemini',
        options: [{ value: 'gemini', label: 'Google Gemini' }],
      },
      {
        name: 'apiKey',
        label: 'API Key',
        type: 'password',
        required: true,
        sensitive: true,
        placeholder: 'Paste your API key',
      },
    ],
  };

  const apiKeyHtml = renderToStaticMarkup(
    createElement(ErenTranscriptView, {
      trace: {
        ...sampleCompletedTrace,
        status: 'waiting_for_user',
        pendingPopup: apiKeyPopup,
      },
      onResolvePopup: () => undefined,
      onStop: () => undefined,
    }),
  );

  assert.match(apiKeyHtml, /data-testid="card-eren-popup-pending"/);
  assert.match(apiKeyHtml, /data-testid="modal-eren-popup-api_key_config"/);
  assert.match(apiKeyHtml, /Configure Gemini API Key/);
  assert.match(apiKeyHtml, /Encrypted Key Vault · Masked &amp; never logged in chat|Encrypted Key Vault/);
  assert.match(apiKeyHtml, /type="password"[^>]*data-testid="input-eren-popup-apiKey"|data-testid="input-eren-popup-apiKey"[^>]*type="password"/);
  assert.match(apiKeyHtml, /Save &amp; Verify Key/);
  assert.match(apiKeyHtml, /Cancel/);

  const approvalHtml = renderToStaticMarkup(
    createElement(ErenTranscriptView, {
      trace: {
        ...sampleCompletedTrace,
        status: 'waiting_for_user',
        pendingPopup: {
          popupId: 'popup-perm-1',
          popupType: 'permission_approval',
          title: 'Action Approval Required',
          explanation: 'Approve external write action.',
          securityClassification: 'approval_gate',
          actionSummary: 'Publish release announcement',
          riskTier: 'high',
          relatedTool: 'webhook_official',
          requestedAt: '2026-11-27T00:00:00.000Z',
          validationRules: {
            confirmButtonLabel: 'Approve Action',
            cancelButtonLabel: 'Deny Action',
          },
          requiredFields: [],
        },
      },
      onResolvePopup: () => undefined,
    }),
  );

  assert.match(approvalHtml, /data-testid="modal-eren-popup-permission_approval"/);
  assert.match(approvalHtml, /Publish release announcement/);
  assert.match(approvalHtml, /Approve Action/);
  assert.match(approvalHtml, /Deny Action/);

  // Verify App.tsx no longer passes out-of-chat setLocation('/settings/api-keys') to Eren chat components
  const appSource = fs.readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(appSource, /<ErenMultiTurnThread[\s\S]{0,1200}onOpenApiKeys=/);
  assert.doesNotMatch(appSource, /<ErenPanel[\s\S]{0,1200}onOpenApiKeys=/);

  // Verify popup manager routes to real backend secret/pairing/live-status endpoints
  const popupSource = fs.readFileSync(new URL('../src/components/eren-popup-manager.tsx', import.meta.url), 'utf8');
  assert.match(popupSource, /\/api\/eren\/status\/live/);
  assert.match(popupSource, /\/api\/keys/);
  assert.match(popupSource, /\/api\/eren\/android\/hosts\/pair/);
  assert.match(popupSource, /\/api\/mcp-store\/servers/);
  assert.match(popupSource, /\/api\/mobile-autonomy\/integrations/);
  assert.doesNotMatch(popupSource, /window\.alert|window\.open/);
});

