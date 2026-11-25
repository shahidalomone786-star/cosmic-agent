import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { test } from 'node:test';
import { Router } from 'wouter';

import MemoryPage, { formatCategoryLabel } from '../test-dist/memory-page.mjs';
import {
  ErenTranscriptView,
  buildErenNarrativeRun,
  formatErenToolLabel,
} from '../test-dist/eren-panel.mjs';

test('REAL ErenPanel renders collapsible memory attribution summary and provenance sources in Action Trace', () => {
  const traceWithMemory = {
    sessionId: 'eren-mem-trace-01',
    projectId: 'proj-alpha',
    task: 'Refactor auth session verification using project conventions',
    status: 'completed',
    createdAt: '2026-11-23T01:00:00.000Z',
    completedAt: '2026-11-23T01:01:05.000Z',
    summary: 'Updated auth session middleware and ran tests.',
    narration: [],
    changedFiles: [],
    memoryAttribution: {
      projectMemoriesCount: 2,
      userPreferencesCount: 1,
      episodicMemoriesCount: 0,
      proceduralMemoriesCount: 1,
      snapshotVersion: 4,
      summaryLabel: 'Used 2 project memories and 1 user preference.',
      sources: [
        {
          id: 'mem-proj-1',
          memoryTable: 'project',
          category: 'project',
          memoryKind: 'architecture',
          title: 'HttpOnly Cookie Auth Architecture',
          projectId: 'proj-alpha',
          sourcePrecedence: 'explicit_user',
          confidence: 0.98,
          importance: 95,
          relevanceScore: 0.91,
          updatedAt: '2026-11-22T22:00:00.000Z',
          excerpt: 'Use PostgreSQL sessions with HttpOnly SameSite cookies.',
        },
        {
          id: 'mem-user-1',
          memoryTable: 'user',
          category: 'user_profile',
          memoryKind: 'preference',
          title: 'Concise TypeScript Response Style',
          projectId: null,
          sourcePrecedence: 'explicit_user',
          confidence: 0.96,
          importance: 90,
          relevanceScore: 0.85,
          updatedAt: '2026-11-22T20:00:00.000Z',
          excerpt: 'Keep explanations crisp and strongly typed.',
        },
      ],
    },
    usage: {
      inputTokens: 1200,
      cachedTokens: 300,
      outputTokens: 400,
      totalTokens: 1600,
      durationMs: 65000,
      turnCount: 2,
      toolCallCount: 2,
    },
    undoAvailable: false,
    events: [
      {
        id: 1,
        seq: 1,
        sessionId: 'eren-mem-trace-01',
        type: 'tool_started',
        toolName: 'search_memory',
        toolCallId: 'call-mem-1',
        toolArgs: { query: 'cookie auth' },
        timestamp: '2026-11-23T01:00:02.000Z',
      },
      {
        id: 2,
        seq: 2,
        sessionId: 'eren-mem-trace-01',
        type: 'tool_completed',
        toolName: 'search_memory',
        toolCallId: 'call-mem-1',
        toolArgs: { query: 'cookie auth' },
        status: 'success',
        timestamp: '2026-11-23T01:00:03.000Z',
      },
    ],
  };

  const runData = buildErenNarrativeRun(traceWithMemory);
  const memoryItem = runData.items.find((item) => item.id === 'eren-memory-eren-mem-trace-01');
  assert.ok(memoryItem, 'Memory attribution item must be injected into narrative trace');

  const html = renderToStaticMarkup(createElement(ErenTranscriptView, { trace: traceWithMemory }));
  assert.match(html, /Used 2 project memories and 1 user preference\./);
  assert.match(html, /Project continuity snapshot v4 attached/);
  assert.match(html, /HttpOnly Cookie Auth Architecture/);
  assert.match(html, /Concise TypeScript Response Style/);
  assert.equal(formatErenToolLabel('search_memory', { query: 'auth' }), 'Search memory "auth"');
  assert.equal(formatErenToolLabel('get_project_context'), 'Read project continuity snapshot');
  assert.equal(formatErenToolLabel('update_project_context'), 'Update project continuity snapshot');
});

test('REAL Rule 0 empty memory attribution renders zero memory attribution row for simple greeting', () => {
  const greetingTrace = {
    sessionId: 'eren-greeting-01',
    projectId: 'default',
    task: 'hello',
    status: 'completed',
    createdAt: '2026-11-23T01:00:00.000Z',
    completedAt: '2026-11-23T01:00:01.000Z',
    summary: 'Hi! How can I help?',
    narration: [],
    changedFiles: [],
    usage: {
      inputTokens: 40,
      cachedTokens: 0,
      outputTokens: 6,
      totalTokens: 46,
      durationMs: 1000,
      turnCount: 1,
      toolCallCount: 0,
    },
    undoAvailable: false,
    events: [],
  };
  const html = renderToStaticMarkup(createElement(ErenTranscriptView, { trace: greetingTrace }));
  assert.equal(html.includes('details-eren-memory'), false);
});

test('REAL MemoryPage renders SSR view cleanly without errors and mounts navigation links & privacy messaging', () => {
  assert.equal(formatCategoryLabel('user_profile'), 'User Profile');
  assert.equal(formatCategoryLabel('project'), 'Project');
  assert.equal(formatCategoryLabel('episodic'), 'Episodic');
  assert.equal(formatCategoryLabel('procedural'), 'Procedural');

  const html = renderToStaticMarkup(
    createElement(
      Router,
      { ssrPath: '/memory' },
      createElement(MemoryPage, { user: { id: 'u-ui-1', email: 'phase5@cosmic.local' } }),
    ),
  );
  assert.match(html, /Memory &amp; Intelligence/);
  assert.match(html, /phase5@cosmic\.local/);
  assert.match(html, /Add memory/);
  assert.match(html, /Preferences &amp; Privacy/);

  // Confirm App.tsx mounts /memory and Sidebar/Explore links exist
  const appSource = fs.readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.match(appSource, /path="\/memory"/);
  assert.match(appSource, /data-testid="link-sidebar-memory"/);
  assert.match(appSource, /data-testid="button-explore-memory"/);
});
