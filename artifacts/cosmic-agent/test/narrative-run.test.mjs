import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { test } from 'node:test';
import { NarrativeRun, narrativeRunFixtures } from '../test-dist/narrative-run.mjs';

test('renders a local, narrative-first Ruflo approval transcript by default', () => {
  const html = renderToStaticMarkup(createElement(NarrativeRun));
  assert.match(html, /LOCAL FIXTURE/);
  assert.match(html, /not connected to a live agent run/i);
  assert.match(html, /Make tool results traceable/);
  assert.match(html, /Update runtime trace recording/);
  assert.match(html, /button-approval-approve/);
  assert.match(html, /src\/runtime\/agent-trace\.ts/);
  assert.match(html, /class="narrative-user-bubble"/);
  assert.match(html, /class="narrative-action-count">3 actions/);
  assert.match(html, /class="narrative-thinking-label"/);
  assert.doesNotMatch(html, /ledger-stages|summary-metrics|3\/4 stages/);
  assert.match(html, /<details class="narrative-actions" data-testid=/);
  assert.match(html, /<details class="narrative-thinking-tool"/);
  assert.doesNotMatch(html, /Show more reasoning/);
});

test('exposes three strictly local typed mock scenarios, including all requested agent modes', () => {
  assert.deepEqual(narrativeRunFixtures.map((run) => run.mode), ['Ruflo', 'Normal Agent', 'Antigravity']);
  assert.ok(narrativeRunFixtures.every((run) => run.items.length > 0 && run.stages.length > 0));
  const antigravity = narrativeRunFixtures.find((run) => run.mode === 'Antigravity');
  assert.ok(antigravity?.items.some((item) => item.kind === 'actions' && item.calls.some((call) => call.tool === 'execute_code')));
  assert.ok(antigravity?.items.some((item) => item.kind === 'beat' && item.code?.value));
  assert.equal(narrativeRunFixtures.filter((run) => run.approval).length, 1);
});

test('live run rendering uses a user turn and does not repeat it as a heading', () => {
  const normalRun = narrativeRunFixtures.find((run) => run.mode === 'Normal Agent');
  assert.ok(normalRun);
  const html = renderToStaticMarkup(createElement(NarrativeRun, {
    run: { ...normalRun, status: 'running', stages: [{ id: 'inspect', label: 'Inspect the worker config', status: 'active' }] },
  }));
  assert.match(html, /class="narrative-user-bubble"/);
  assert.match(html, /Find the retry policy default/);
  assert.doesNotMatch(html, /narrative-stage-sentence|The run is in progress/);
  assert.doesNotMatch(html, /<h1|narrative-mode-title|ledger-stages/);
});

test('renders the source-shaped edit diff card and subagent disclosures from supplied runtime data', () => {
  const normalRun = narrativeRunFixtures.find((run) => run.mode === 'Normal Agent');
  assert.ok(normalRun);
  const html = renderToStaticMarkup(createElement(NarrativeRun, {
    run: {
      ...normalRun,
      items: [
        ...normalRun.items,
        {
          kind: 'edit',
          id: 'runtime-edit',
          file: {
            path: 'src/worker/config.ts',
            operation: 'edit',
            addedLines: 1,
            removedLines: 1,
            diff: '@@ -1 +1 @@\n-attempts: 3\n+attempts: 4',
          },
        },
        {
          kind: 'subagents',
          id: 'runtime-agents',
          agents: [{
            id: 'planner',
            role: 'Planner',
            status: 'complete',
            activities: [{ id: 'inspect', label: 'Inspect config', status: 'complete' }],
          }],
        },
      ],
    },
  }));
  assert.match(html, /an-edit-tool-card narrative-edit-tool/);
  assert.match(html, /Edited config\.ts/);
  assert.match(html, /attempts: 4/);
  assert.match(html, /Completed Subagent/);
  assert.match(html, /Inspect config/);
});