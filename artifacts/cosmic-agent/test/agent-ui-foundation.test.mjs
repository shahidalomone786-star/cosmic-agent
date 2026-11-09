import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { test } from 'node:test';
import { AgentUiFoundationPreview, groupEquivalentToolCalls, normalizeToolCallKey } from '../test-dist/agent-ui-foundation.mjs';

test('groups equivalent tool calls by normalized tool and arguments', () => {
  const groups = groupEquivalentToolCalls([
    { id: 'a', tool: ' Read_File ', status: 'success', args: { path: 'src/App.tsx', range: { end: 2, start: 1 } } },
    { id: 'b', tool: 'read_file', status: 'success', args: { range: { start: 1, end: 2 }, path: 'src/App.tsx' } },
    { id: 'c', tool: 'read_file', status: 'success', args: { path: 'src/other.tsx' } },
  ]);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].count, 2);
  assert.deepEqual(groups[0].callIds, ['a', 'b']);
  assert.equal(normalizeToolCallKey('READ_FILE', { b: 2, a: 1 }), normalizeToolCallKey('read_file', { a: 1, b: 2 }));
});

test('renders all standalone mock states, including repeated calls, long reasoning, large diff, and failed stages', () => {
  const html = renderToStaticMarkup(createElement(AgentUiFoundationPreview));
  assert.match(html, /Standalone foundation preview/);
  assert.match(html, /2 calls/i);
  assert.match(html, /Planning the smallest safe change/);
  assert.match(html, /Review 2 changed files/);
  assert.doesNotMatch(html, /Line-level diff/);
  assert.match(html, /Review proposal/);
  assert.match(html, /Validation stopped safely/);
  assert.match(html, /button-approval-approve/);
});