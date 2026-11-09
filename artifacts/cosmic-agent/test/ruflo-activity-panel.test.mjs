import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { RufloActivityPanel, normalizeRufloSession } from '../test-dist/ruflo-activity-panel.mjs';

const partialSession = {
  id: 'ruflo-partial-fixture',
  task: 'Audit a partial Ruflo payload',
  status: 'running',
  activity: undefined,
  affectedFiles: undefined,
  tasks: [{ id: 'task-1', title: 'Inspect payload', status: 'active', dependencies: undefined }],
  agents: [{ id: 'agent-1', role: 'Planner', status: undefined }],
  executionWaves: [{ id: 'wave-1', label: 'Wave 1', taskIds: undefined }],
  routing: { primary: undefined, fallbacks: undefined },
  usage: { providerModels: undefined },
  memory: undefined,
  git: undefined,
};

test('RufloActivityPanel renders a deliberately partial payload without throwing', () => {
  assert.doesNotThrow(() => {
    const markup = renderToStaticMarkup(React.createElement(RufloActivityPanel, {
      session: partialSession,
      connection: 'closed',
    }));
    assert.match(markup, /panel-ruflo-activity/);
    assert.match(markup, /Audit a partial Ruflo payload/);
    assert.match(markup, /LIVE RUN/);
    assert.doesNotMatch(markup, /narrative-stage-sentence|The run is in progress/);
    assert.doesNotMatch(markup, /Execution stages|ledger-stages|live event stream has not reported a tool call yet/);
    assert.doesNotMatch(markup, /panel-ruflo-dashboard|ruflo-agent-roster|ruflo-task-graph/);
  });
});

test('Ruflo runtime agent statuses render as collapsible subagent rows with their recorded activity', () => {
  const markup = renderToStaticMarkup(React.createElement(RufloActivityPanel, {
    session: {
      ...partialSession,
      agents: [
        { id: 'planner-1', role: 'Planner', status: 'complete' },
        { id: 'coder-1', role: 'Coder', status: 'active' },
      ],
      activity: [
        { id: 'inspect-1', label: 'Inspect repository', status: 'complete' },
        { id: 'proposal-1', label: 'Prepare proposal', status: 'active' },
      ],
    },
    connection: 'live',
  }));
  assert.match(markup, /Completed Subagent/);
  assert.match(markup, /Running Subagent/);
  assert.match(markup, /Inspect repository/);
  assert.match(markup, /Prepare proposal/);
  assert.match(markup, /<details class="narrative-subagent"/);
});

test('RufloActivityPanel shows a safe loading state before session data exists', () => {
  const markup = renderToStaticMarkup(React.createElement(RufloActivityPanel, {
    session: undefined,
    connection: 'connecting',
  }));
  assert.match(markup, /Waiting for Ruflo session data/);
});

test('Ruflo session normalization defaults every audited collection and nested object', () => {
  const normalized = normalizeRufloSession(partialSession);
  assert.deepEqual(normalized.activity, []);
  assert.deepEqual(normalized.affectedFiles, []);
  assert.deepEqual(normalized.routing, {
    primary: { provider: 'unknown', model: 'unknown' },
    reason: 'Provider route details unavailable.',
  });
  assert.deepEqual(normalized.usage, { totalTokens: 0 });
  assert.deepEqual(normalized.agents, [{ id: 'agent-1', role: 'Planner', status: 'idle' }]);
  assert.equal(Object.hasOwn(normalized, 'tasks'), false);
  assert.equal(Object.hasOwn(normalized, 'executionWaves'), false);
  assert.equal(Object.hasOwn(normalized, 'memory'), false);
  assert.equal(Object.hasOwn(normalized, 'git'), false);
});