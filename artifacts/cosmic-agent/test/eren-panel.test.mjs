import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { test } from 'node:test';
import {
  ErenTranscriptView,
  buildErenNarrativeRun,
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

  // 8. Final summary is model's own prose (numbered list), no generated summary box or stage ledger or approval card
  assert.match(html, /data-testid="prose-eren-final-summary"/);
  assert.match(html, /<ol class="eren-prose-list">/);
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
