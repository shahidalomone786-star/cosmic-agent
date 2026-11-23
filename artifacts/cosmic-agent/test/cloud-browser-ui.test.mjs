import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { test } from 'node:test';

import {
  CloudBrowserPreviewPanel,
  formatBrowserSessionStatus,
  getBrowserSessionTone,
} from '../test-dist/cloud-browser-preview-panel.mjs';
import {
  ToolCallView,
  toolCallHumanLine,
} from '../test-dist/agent-ui-foundation.mjs';

function makeSession(overrides = {}) {
  return {
    id: 'bs-ui-1',
    projectId: 'proj-ui',
    autonomyTaskId: null,
    erenSessionId: 'eren-1',
    status: 'active',
    viewport: { width: 1280, height: 800 },
    activeTabId: 'tab-1',
    lastUrl: 'https://example.com/pricing',
    lastTitle: 'Pricing — Example',
    lastScreenshotId: 'shot-ui-1',
    recoveryCount: 0,
    hasEncryptedStorageState: true,
    pendingApproval: null,
    pendingHandoff: null,
    metadata: {},
    expiresAt: '2026-11-22T20:00:00.000Z',
    createdAt: '2026-11-22T18:00:00.000Z',
    updatedAt: '2026-11-22T18:01:00.000Z',
    ...overrides,
  };
}

test('REAL Cloud Browser status helpers map all session states accurately', () => {
  assert.equal(formatBrowserSessionStatus('active'), 'Active');
  assert.equal(formatBrowserSessionStatus('paused'), 'Paused');
  assert.equal(formatBrowserSessionStatus('waiting_for_user'), 'Human handoff');
  assert.equal(formatBrowserSessionStatus('waiting_for_approval'), 'Approval required');
  assert.equal(formatBrowserSessionStatus('needs_reattach'), 'Needs reattach');
  assert.equal(formatBrowserSessionStatus('expired'), 'Expired');
  assert.equal(formatBrowserSessionStatus('closed'), 'Closed');

  assert.equal(getBrowserSessionTone('active'), 'live');
  assert.equal(getBrowserSessionTone('paused'), 'updating');
  assert.equal(getBrowserSessionTone('waiting_for_user'), 'updating');
  assert.equal(getBrowserSessionTone('waiting_for_approval'), 'updating');
  assert.equal(getBrowserSessionTone('needs_reattach'), 'updating');
  assert.equal(getBrowserSessionTone('closed'), 'error');
});

test('FIXTURE CloudBrowserPreviewPanel renders empty, active multi-tab, approval, handoff, needs_reattach, and zero raw cookie leakage', () => {
  const emptyHtml = renderToStaticMarkup(
    createElement(CloudBrowserPreviewPanel, {
      projectId: 'proj-ui',
      testInitialState: { sessions: [], activeSession: null, tabs: [] },
    }),
  );
  assert.match(emptyHtml, /data-testid="cb-empty-state"/);
  assert.match(emptyHtml, /Start Desktop Session/);
  assert.match(emptyHtml, /Start Mobile \(390px\) Session/);

  const activeHtml = renderToStaticMarkup(
    createElement(CloudBrowserPreviewPanel, {
      projectId: 'proj-ui',
      browserSessionId: 'bs-ui-1',
      testInitialState: {
        activeSession: makeSession({
          metadata: {
            cookies: [{ name: 'sid', value: 'NEVER_SHOW_COOKIE_123' }],
          },
        }),
        tabs: [
          {
            id: 'tab-1',
            browserSessionId: 'bs-ui-1',
            tabIndex: 0,
            title: 'Pricing',
            url: 'https://example.com/pricing',
            active: true,
            createdAt: '2026-11-22T18:00:00.000Z',
          },
          {
            id: 'tab-2',
            browserSessionId: 'bs-ui-1',
            tabIndex: 1,
            title: 'Checkout',
            url: 'https://example.com/checkout',
            active: false,
            createdAt: '2026-11-22T18:00:30.000Z',
          },
        ],
        observation: {
          browserSessionId: 'bs-ui-1',
          tabId: 'tab-1',
          screenshotId: 'shot-ui-1',
          url: 'https://example.com/pricing',
          title: 'Pricing',
          network: { consoleErrors: ['warn'], failedRequestCount: 0, httpErrorCount: 0 },
        },
        screenshot: {
          screenshotId: 'shot-ui-1',
          browserSessionId: 'bs-ui-1',
          tabId: 'tab-1',
          mimeType: 'image/jpeg',
          base64Data: 'AQID',
          width: 1280,
          height: 800,
          capturedAt: '2026-11-22T18:01:00.000Z',
        },
      },
    }),
  );
  assert.match(activeHtml, /data-testid="cb-tab-strip"/);
  assert.match(activeHtml, /Pricing/);
  assert.match(activeHtml, /Checkout/);
  assert.match(activeHtml, /data-testid="img-cb-screenshot"/);
  assert.match(activeHtml, /1280×800/);
  assert.match(activeHtml, /Encrypted state/);
  assert.match(activeHtml, /data-testid="button-cb-pause"/);
  assert.doesNotMatch(activeHtml, /NEVER_SHOW_COOKIE_123/);

  const approvalHtml = renderToStaticMarkup(
    createElement(CloudBrowserPreviewPanel, {
      projectId: 'proj-ui',
      browserSessionId: 'bs-ui-1',
      testInitialState: {
        activeSession: makeSession({
          status: 'waiting_for_approval',
          pendingApproval: {
            approvalId: 'appr-1',
            actionType: 'click',
            category: 'purchase_checkout',
            reason: 'Financial checkout action requires explicit user confirmation.',
            riskTier: 'high',
          },
        }),
      },
    }),
  );
  assert.match(approvalHtml, /data-testid="cb-approval-gate"/);
  assert.match(approvalHtml, /Financial checkout action requires explicit user confirmation/);
  assert.match(approvalHtml, /data-testid="button-cb-approve"/);
  assert.match(approvalHtml, /data-testid="button-cb-reject"/);

  const handoffHtml = renderToStaticMarkup(
    createElement(CloudBrowserPreviewPanel, {
      projectId: 'proj-ui',
      browserSessionId: 'bs-ui-1',
      testInitialState: {
        activeSession: makeSession({
          status: 'waiting_for_user',
          pendingHandoff: {
            reason: 'captcha',
            message: 'Complete human CAPTCHA verification in the target website.',
            url: 'https://example.com/verify',
          },
        }),
      },
    }),
  );
  assert.match(handoffHtml, /data-testid="cb-handoff-gate"/);
  assert.match(handoffHtml, /Complete human CAPTCHA verification/);
  assert.match(handoffHtml, /data-testid="button-cb-resume-handoff"/);

  const reattachHtml = renderToStaticMarkup(
    createElement(CloudBrowserPreviewPanel, {
      projectId: 'proj-ui',
      browserSessionId: 'bs-ui-1',
      testInitialState: {
        activeSession: makeSession({ status: 'needs_reattach' }),
      },
    }),
  );
  assert.match(reattachHtml, /Needs reattach/);
  assert.match(reattachHtml, /Reattach/);
});

test('FIXTURE ToolCallView & toolCallHumanLine render structured cloud_browser trace, verification, grounding, and thumbnail', () => {
  const runningLine = toolCallHumanLine({
    id: 'cb-run-1',
    tool: 'cloud_browser',
    kind: 'preview',
    status: 'running',
    args: { action: 'navigate', url: 'https://example.com/pricing' },
  });
  assert.equal(runningLine, 'Running Cloud Browser (navigate) → https://example.com/pricing');

  const completedCall = {
    id: 'cb-done-1',
    tool: 'cloud_browser',
    kind: 'preview',
    status: 'success',
    durationMs: 650,
    args: { action: 'click', target: 'Annual Plan' },
    result: {
      browserSessionId: 'bs-ui-1',
      actionType: 'click',
      targetDescription: 'Annual Plan',
      url: 'https://example.com/pricing',
      activeTabId: 'tab-1',
      tabCount: 2,
      tabTitle: 'Pricing — Example',
      status: 'active',
      verification: { status: 'REAL', reason: 'DOM transitioned to Annual Plan' },
      grounding: { method: 'visual_grounding', modelUsed: 'gemini-4-hydrogen', confidence: 0.94 },
      previewThumbnailBase64: 'AQID',
      previewThumbnailMimeType: 'image/jpeg',
    },
  };

  assert.equal(
    toolCallHumanLine(completedCall),
    'Cloud Browser (click) → https://example.com/pricing 0.7 s',
  );

  const detailHtml = renderToStaticMarkup(
    createElement(ToolCallView, { call: completedCall, open: true }),
  );
  assert.match(detailHtml, /bs-ui-1/);
  assert.match(detailHtml, /Annual Plan/);
  assert.match(detailHtml, /Pricing — Example \(tab-1\) · 2 open/);
  assert.match(detailHtml, /REAL · DOM transitioned to Annual Plan/);
  assert.match(detailHtml, /visual_grounding · gemini-4-hydrogen · 94%/);
  assert.match(detailHtml, /data:image\/jpeg;base64,AQID/);

  const approvalLine = toolCallHumanLine({
    id: 'cb-appr-1',
    tool: 'cloud_browser',
    kind: 'preview',
    status: 'success',
    args: { action: 'click' },
    result: { status: 'waiting_for_approval', url: 'https://example.com/checkout' },
  });
  assert.match(approvalLine, /Approval required/);
});
