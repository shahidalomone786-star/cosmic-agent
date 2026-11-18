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
  groupConsecutiveToolCalls,
} from '../test-dist/agent-ui-foundation.mjs';

const REQUIRED_ICONS = [
  'read', 'list', 'search', 'edit', 'create', 'delete', 'rename', 'command',
  'process', 'plan', 'thinking', 'preview', 'screenshot', 'test', 'undo',
  'checkpoint', 'error', 'done', 'stop', 'resume', 'time',
];

test('ToolIcon map has one entry per required icon name', () => {
  for (const name of REQUIRED_ICONS) {
    assert.ok(name in TOOL_ICONS, `missing icon for ${name}`);
  }
  assert.equal(Object.keys(TOOL_ICONS).length, REQUIRED_ICONS.length);
  const svgHtml = renderToStaticMarkup(createElement(ToolIcon, { kind: 'read' }));
  assert.match(svgHtml, /<svg/);
});

test('iconKindForTool maps tool names to icon kinds', () => {
  assert.equal(iconKindForTool('read_file'), 'read');
  assert.equal(iconKindForTool('list_files'), 'list');
  assert.equal(iconKindForTool('search_code'), 'search');
  assert.equal(iconKindForTool('search_files'), 'search');
  assert.equal(iconKindForTool('edit_file'), 'edit');
  assert.equal(iconKindForTool('write_file'), 'create');
  assert.equal(iconKindForTool('delete_file'), 'delete');
  assert.equal(iconKindForTool('rename_file'), 'rename');
  assert.equal(iconKindForTool('run_command'), 'command');
  assert.equal(iconKindForTool('update_plan'), 'plan');
  assert.equal(iconKindForTool('unknown_tool_xyz'), undefined);
});

test('toolCallHumanLine renders human lines per kind', () => {
  const read = { id: '1', tool: 'read_file', kind: 'read', verb: 'Read', target: 'src/App.tsx', status: 'success', summary: 'lines 1-120', durationMs: 1200 };
  assert.equal(toolCallHumanLine(read), 'Read src/App.tsx (lines 1-120) 1.2 s');

  const edit = { id: '2', tool: 'edit_file', kind: 'edit', verb: 'Edit', target: 'style.css', status: 'success', diffFile: { addedLines: 12, removedLines: 3 } };
  assert.equal(toolCallHumanLine(edit), 'Edited style.css +12 -3');

  const create = { id: '3', tool: 'write_file', kind: 'create', verb: 'Create', target: 'index.html', status: 'success', summary: '184 lines' };
  assert.equal(toolCallHumanLine(create), 'Created index.html (184 lines)');

  const search = { id: '4', tool: 'search_code', kind: 'search', verb: 'Search', status: 'success', summary: "'useState'" };
  assert.equal(toolCallHumanLine(search), "Searched 'useState'");

  const searchWithCounts = {
    id: '4b',
    tool: 'search_files',
    kind: 'search',
    verb: 'Search',
    status: 'success',
    args: { query: 'useState' },
    result: {
      filesCount: 12,
      total_matches: 5,
      matches: [{ path: 'src/App.tsx', line: 10, context: 'const [x, setX] = useState(0);' }],
    },
  };
  assert.equal(toolCallHumanLine(searchWithCounts), "Searched 'useState' in 12 files, 5 matches");

  const command = { id: '5', tool: 'run_command', kind: 'command', verb: 'Run', status: 'success', args: { command: 'npm test', exitCode: 0, passed: 14 }, durationMs: 3200 };
  assert.equal(toolCallHumanLine(command), 'Ran `npm test` exit 0 (14 passed) 3.2 s');

  const preview = { id: '6', tool: 'preview_check', kind: 'preview', verb: 'View', status: 'success', summary: '390px' };
  assert.equal(toolCallHumanLine(preview), 'Viewed preview (390px)');

  const plan = {
    id: '6b',
    tool: 'update_plan',
    kind: 'plan',
    verb: 'Update',
    status: 'success',
    result: { completedCount: 3, stepsCount: 6 },
  };
  assert.equal(toolCallHumanLine(plan), 'Updated plan 3/6');

  const error = { id: '7', tool: 'edit_file', kind: 'error', verb: 'Edit', status: 'failed', error: 'conflict on line 10' };
  assert.equal(toolCallHumanLine(error), 'Error: conflict on line 10');
});

test('ToolCallView renders human summary, no raw JSON by default, clickable file path, and Raw toggle', () => {
  const call = {
    id: 'c1',
    tool: 'read_file',
    kind: 'read',
    verb: 'Read',
    target: 'src/App.tsx',
    status: 'success',
    args: { path: 'src/App.tsx', start_line: 1, end_line: 120 },
    result: { content: 'import React from "react";\nexport function App() {}', start_line: 1, end_line: 120, total_lines: 180 },
    durationMs: 800,
  };
  const html = renderToStaticMarkup(createElement(ToolCallView, { call, open: true, onOpenFile: () => undefined }));
  assert.match(html, /Read src\/App\.tsx/);
  assert.match(html, /0\.8 s/);
  assert.match(html, /Show raw/);
  assert.doesNotMatch(html, /data-testid="agent-tool-call-raw"/);
  assert.match(html, /class="agent-tool-call-file-link"/);
  assert.match(html, /lines 1-120 of 180/);
  assert.match(html, /export function App/);
});

test('ToolCallView renders per-kind details for search, create, rename, command, preview, and error', () => {
  const searchHtml = renderToStaticMarkup(createElement(ToolCallView, {
    open: true,
    onOpenFile: () => undefined,
    call: {
      id: 's1',
      tool: 'search_files',
      kind: 'search',
      status: 'success',
      args: { query: 'useState' },
      result: {
        filesCount: 2,
        total_matches: 2,
        matches: [
          { path: 'src/App.tsx', line: 14, context: 'useState(0)' },
          { path: 'src/Main.tsx', line: 3, context: 'useState(false)' },
        ],
      },
    },
  }));
  assert.match(searchHtml, /src\/App\.tsx/);
  assert.match(searchHtml, /:14/);
  assert.match(searchHtml, /src\/Main\.tsx/);
  assert.match(searchHtml, /:3/);

  const createHtml = renderToStaticMarkup(createElement(ToolCallView, {
    open: true,
    call: {
      id: 'cr1',
      tool: 'write_file',
      kind: 'create',
      target: 'index.html',
      status: 'success',
      result: { linesCount: 184, firstLines: '<!doctype html>\n<html>' },
    },
  }));
  assert.match(createHtml, /Created index\.html \(184 lines\)/);
  assert.match(createHtml, /&lt;!doctype html&gt;/);

  const renameHtml = renderToStaticMarkup(createElement(ToolCallView, {
    open: true,
    onOpenFile: () => undefined,
    call: {
      id: 'rn1',
      tool: 'rename_file',
      kind: 'rename',
      target: 'src/old.ts',
      status: 'success',
      args: { from_path: 'src/old.ts', to_path: 'src/new.ts' },
    },
  }));
  assert.match(renameHtml, /From/);
  assert.match(renameHtml, /src\/old\.ts/);
  assert.match(renameHtml, /To/);
  assert.match(renameHtml, /src\/new\.ts/);

  const cmdHtml = renderToStaticMarkup(createElement(ToolCallView, {
    open: true,
    call: {
      id: 'cmd1',
      tool: 'run_command',
      kind: 'command',
      status: 'success',
      args: { command: 'npm test' },
      result: {
        exitCode: 0,
        durationMs: 3200,
        stdout: 'all tests passed',
        stderr: '',
        truncated: true,
      },
      durationMs: 3200,
    },
  }));
  assert.match(cmdHtml, /data-testid="agent-tool-call-copy"/);
  assert.match(cmdHtml, /Copy/);
  assert.match(cmdHtml, /data-testid="agent-tool-call-exit-code">0</);
  assert.match(cmdHtml, /3\.2 s/);
  assert.match(cmdHtml, /data-testid="agent-tool-call-truncated"/);
  const outputMatch = cmdHtml.match(/<details class="agent-tool-call-output-details"([^>]*)>/);
  assert.ok(outputMatch, 'command stdout/stderr details should render');
  assert.ok(!outputMatch[1].includes(' open'), 'stdout/stderr should be collapsed by default');

  const previewHtml = renderToStaticMarkup(createElement(ToolCallView, {
    open: true,
    call: {
      id: 'pv1',
      tool: 'preview_check',
      kind: 'preview',
      status: 'success',
      summary: '390px',
      result: { consoleErrors: ['TypeError: x'] },
    },
  }));
  assert.match(previewHtml, /Viewed preview \(390px\)/);
  assert.match(previewHtml, /Console errors/);
  assert.match(previewHtml, />1</);

  const errorHtml = renderToStaticMarkup(createElement(ToolCallView, {
    open: true,
    call: {
      id: 'err1',
      tool: 'edit_file',
      kind: 'error',
      status: 'failed',
      error: 'old_string not found',
    },
  }));
  assert.match(errorHtml, /Error: old_string not found/);
});

test('groupConsecutiveToolCalls groups identical consecutive calls as x N', () => {
  const groups = groupConsecutiveToolCalls([
    { id: '1', tool: 'read_file', kind: 'read', target: 'a.ts', status: 'success', args: { path: 'a.ts' } },
    { id: '2', tool: 'read_file', kind: 'read', target: 'a.ts', status: 'success', args: { path: 'a.ts' } },
    { id: '3', tool: 'read_file', kind: 'read', target: 'b.ts', status: 'success', args: { path: 'b.ts' } },
  ]);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].count, 2);
  const html = renderToStaticMarkup(createElement(ToolCallView, { call: groups[0] }));
  assert.match(html, /x 2/);
});
