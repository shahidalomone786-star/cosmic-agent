import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { test } from 'node:test';
import {
  ToolIcon,
  TOOL_ICONS,
  iconKindForTool,
  toolCallHumanLine,
  ToolCallView,
  type ToolCall,
} from '../test-dist/agent-ui-foundation.mjs';

const REQUIRED_ICONS = [
  'read', 'list', 'search', 'edit', 'create', 'delete', 'rename', 'command',
  'process', 'plan', 'thinking', 'preview', 'screenshot', 'test', 'undo',
  'checkpoint', 'error', 'done', 'stop', 'resume', 'time',
] as const;

test('ToolIcon map has one entry per required icon name', () => {
  for (const name of REQUIRED_ICONS) {
    assert.ok(name in TOOL_ICONS, `missing icon for ${name}`);
  }
  assert.equal(Object.keys(TOOL_ICONS).length, REQUIRED_ICONS.length);
});

test('iconKindForTool maps tool names to icon kinds', () => {
  assert.equal(iconKindForTool('read_file'), 'read');
  assert.equal(iconKindForTool('list_files'), 'list');
  assert.equal(iconKindForTool('search_code'), 'search');
  assert.equal(iconKindForTool('edit_file'), 'edit');
  assert.equal(iconKindForTool('write_file'), 'create');
  assert.equal(iconKindForTool('delete_file'), 'delete');
  assert.equal(iconKindForTool('rename_file'), 'rename');
  assert.equal(iconKindForTool('run_command'), 'command');
  assert.equal(iconKindForTool('unknown_tool_xyz'), undefined);
});

test('toolCallHumanLine renders human lines per kind', () => {
  const read: ToolCall = { id: '1', tool: 'read_file', kind: 'read', verb: 'Read', target: 'src/App.tsx', status: 'success', summary: 'lines 1-120', durationMs: 1200 };
  assert.equal(toolCallHumanLine(read), 'Read src/App.tsx (lines 1-120) 1.2 s');

  const edit: ToolCall = { id: '2', tool: 'edit_file', kind: 'edit', verb: 'Edit', target: 'style.css', status: 'success', diffFile: { addedLines: 12, removedLines: 3 } };
  assert.equal(toolCallHumanLine(edit), 'Edited style.css +12 -3');

  const create: ToolCall = { id: '3', tool: 'write_file', kind: 'create', verb: 'Create', target: 'index.html', status: 'success', summary: '184 lines' };
  assert.equal(toolCallHumanLine(create), 'Created index.html (184 lines)');

  const search: ToolCall = { id: '4', tool: 'search_code', kind: 'search', verb: 'Search', status: 'success', summary: "'useState'" };
  assert.equal(toolCallHumanLine(search), "Searched 'useState'");

  const command: ToolCall = { id: '5', tool: 'run_command', kind: 'command', verb: 'Run', status: 'success', args: { command: 'npm test', exitCode: 0, passed: 14 }, durationMs: 3200 };
  assert.equal(toolCallHumanLine(command), 'Ran `npm test` exit 0 (14 passed) 3.2 s');

  const preview: ToolCall = { id: '6', tool: 'preview_check', kind: 'preview', verb: 'View', status: 'success', summary: '390px' };
  assert.equal(toolCallHumanLine(preview), 'Viewed preview (390px)');

  const error: ToolCall = { id: '7', tool: 'edit_file', kind: 'error', verb: 'Edit', status: 'failed', error: 'conflict on line 10' };
  assert.equal(toolCallHumanLine(error), 'Error: conflict on line 10');
});

test('ToolCallView renders the human summary and raw toggle', () => {
  const call: ToolCall = { id: 'c1', tool: 'read_file', kind: 'read', verb: 'Read', target: 'src/App.tsx', status: 'success', durationMs: 800 };
  const html = renderToStaticMarkup(createElement(ToolCallView, { call }));
  assert.match(html, /Read src\.App\.tsx/);
  assert.match(html, /0\.8 s/);
  assert.match(html, /Show raw/);
});
