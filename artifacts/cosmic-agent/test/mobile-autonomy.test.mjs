import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { test } from 'node:test';
import { Router } from 'wouter';

import {
  MobileAutonomyView,
} from '../test-dist/mobile-autonomy-page.mjs';
import {
  UNSUPPORTED_BROWSER_ANDROID_CAPABILITIES,
  detectAndroidWebBridge,
} from '../test-dist/android-web-bridge.mjs';

const PUBLIC_DIR = path.resolve(import.meta.dirname, '../public');

function renderMobileAutonomy(props = {}) {
  return renderToStaticMarkup(
    createElement(
      Router,
      { ssrPath: '/mobile-autonomy' },
      createElement(MobileAutonomyView, {
        user: { id: 'u-1', email: 'mobile@example.test' },
        skipInitialFetch: true,
        ...props,
      }),
    ),
  );
}

test('REAL PWA manifest & service worker meet Android Chrome installability & Share Target requirements', () => {
  const manifestPath = path.join(PUBLIC_DIR, 'site.webmanifest');
  const swPath = path.join(PUBLIC_DIR, 'sw.js');
  assert.equal(fs.existsSync(manifestPath), true, 'site.webmanifest must exist');
  assert.equal(fs.existsSync(swPath), true, 'public/sw.js must exist');

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.start_url, '/');
  assert.equal(manifest.scope, '/');

  // Verify required PNG icons exist on disk and purpose does not mix "any maskable"
  const icons = manifest.icons || [];
  const png192 = icons.find((i) => i.sizes === '192x192' && i.type === 'image/png' && i.purpose === 'any');
  const png512 = icons.find((i) => i.sizes === '512x512' && i.type === 'image/png' && i.purpose === 'any');
  const maskable512 = icons.find((i) => i.sizes === '512x512' && i.type === 'image/png' && i.purpose === 'maskable');
  assert.ok(png192, 'Must declare 192x192 PNG icon with purpose=any');
  assert.ok(png512, 'Must declare 512x512 PNG icon with purpose=any');
  assert.ok(maskable512, 'Must declare separate 512x512 PNG icon with purpose=maskable');
  for (const entry of icons) {
    assert.notEqual(entry.purpose, 'any maskable', 'Icons must separate any and maskable purposes');
    const iconFile = path.join(PUBLIC_DIR, entry.src.replace(/^\//, ''));
    assert.equal(fs.existsSync(iconFile), true, `Missing manifest icon file ${entry.src}`);
  }

  // Verify Web Share Target points to /mobile-autonomy
  assert.equal(manifest.share_target?.action, '/mobile-autonomy?shareTarget=1');
  assert.equal(manifest.share_target?.method, 'POST');
  assert.equal(manifest.share_target?.enctype, 'multipart/form-data');

  const swCode = fs.readFileSync(swPath, 'utf8');
  assert.match(swCode, /cosmic-share-target-v1/);
  assert.match(swCode, /\/api\//);
});

test('REAL Android Web Bridge feature detection reports SSR-safe baseline and unsupported OS boundaries', () => {
  const caps = detectAndroidWebBridge();
  assert.equal(caps.platform, 'other');
  assert.equal(caps.supportsServiceWorker, false);
  assert.ok(
    UNSUPPORTED_BROWSER_ANDROID_CAPABILITIES.some((c) => c.id === 'android_screen_capture'),
  );
  assert.ok(
    UNSUPPORTED_BROWSER_ANDROID_CAPABILITIES.some((c) => c.id === 'silent_native_app_control'),
  );
});

test('FIXTURE /mobile-autonomy SSR renders human handoff, visual redaction evidence, approvals, and action trace cleanly', () => {
  const html = renderMobileAutonomy({
    initialTasks: [
      {
        id: 'task-handoff-1',
        userId: 'u-1',
        projectId: 'default',
        title: 'Publish Instagram Personal Story',
        goal: 'Post update to personal IG account',
        status: 'WAITING_FOR_USER',
        channel: 'HUMAN_HANDOFF',
        capabilityId: 'handoff.user_assisted',
        verificationStatus: 'NOT_VERIFIED',
        currentStep: 'Waiting for user completion',
        stepCount: 2,
        maxSteps: 12,
        retryCount: 0,
        maxRetries: 3,
        tokensUsed: 150,
        inputTokensUsed: 100,
        outputTokensUsed: 50,
        tokenBudget: 25000,
        deadlineAt: '2026-11-22T18:00:00.000Z',
        pendingApproval: null,
        handoffRequest: {
          instruction: 'Open Instagram, post the story, and attach a confirmation screenshot.',
          targetUrl: 'https://www.instagram.com/',
          safeUriType: 'https',
          requiresScreenshot: true,
          reason: 'Personal Instagram accounts are unsupported by Meta Graph API.',
          requestedAt: '2026-11-22T12:00:00.000Z',
        },
        outcomeSummary: null,
        lastError: null,
        createdAt: '2026-11-22T12:00:00.000Z',
        updatedAt: '2026-11-22T12:00:00.000Z',
      },
    ],
    initialDetail: {
      task: {
        id: 'task-handoff-1',
        userId: 'u-1',
        projectId: 'default',
        title: 'Publish Instagram Personal Story',
        goal: 'Post update to personal IG account',
        status: 'WAITING_FOR_USER',
        channel: 'HUMAN_HANDOFF',
        capabilityId: 'handoff.user_assisted',
        verificationStatus: 'NOT_VERIFIED',
        currentStep: 'Waiting for user completion',
        stepCount: 2,
        maxSteps: 12,
        retryCount: 0,
        maxRetries: 3,
        tokensUsed: 150,
        inputTokensUsed: 100,
        outputTokensUsed: 50,
        tokenBudget: 25000,
        deadlineAt: '2026-11-22T18:00:00.000Z',
        pendingApproval: null,
        handoffRequest: {
          instruction: 'Open Instagram, post the story, and attach a confirmation screenshot.',
          targetUrl: 'https://www.instagram.com/',
          safeUriType: 'https',
          requiresScreenshot: true,
          reason: 'Personal Instagram accounts are unsupported by Meta Graph API.',
          requestedAt: '2026-11-22T12:00:00.000Z',
        },
        outcomeSummary: null,
        lastError: null,
        createdAt: '2026-11-22T12:00:00.000Z',
        updatedAt: '2026-11-22T12:00:00.000Z',
      },
      checkpoints: [
        {
          id: 'cp-1',
          taskId: 'task-handoff-1',
          sequence: 1,
          phase: 'handoff_wait',
          status: 'WAITING_FOR_USER',
          stateSnapshot: {},
          createdAt: '2026-11-22T12:00:00.000Z',
        },
      ],
      events: [
        {
          id: 'ev-1',
          taskId: 'task-handoff-1',
          sequence: 1,
          type: 'handoff',
          channel: 'HUMAN_HANDOFF',
          status: 'WAITING_FOR_USER',
          message: 'Paused cleanly for user handoff.',
          metadata: null,
          createdAt: '2026-11-22T12:00:00.000Z',
        },
      ],
      artifacts: [
        {
          id: 'art-1',
          taskId: 'task-handoff-1',
          kind: 'screenshot',
          mimeType: 'image/png',
          width: 390,
          height: 844,
          sizeBytes: 24576,
          sha256: 'abc123',
          retentionPolicy: 'ttl_24h',
          expiresAt: '2026-11-23T12:00:00.000Z',
          extractedText: null,
          redactedText: 'Code: [REDACTED_OTP]',
          redactionCount: 1,
          extractedSummary: { screen: 'Story posted' },
          confidence: 82,
          uncertaintyNotes: 'Timestamp crop partial.',
          analysisStatus: 'FIXTURE',
          createdAt: '2026-11-22T12:01:00.000Z',
        },
      ],
      journalSteps: [
        {
          id: 'js-1',
          taskId: 'task-handoff-1',
          executionId: 'exec-1',
          stepIndex: 0,
          idempotencyKey: 'step-route',
          stepKind: 'capability',
          actionName: 'handoff.user_assisted',
          intentSummary: 'Prepare user handoff',
          isIdempotent: true,
          status: 'completed',
          attemptCount: 1,
          modelCategory: 'gemma',
          modelUsed: 'gemma-4-31b-it',
          verificationStatus: 'FIXTURE',
          error: null,
          createdAt: '2026-11-22T12:00:00.000Z',
          updatedAt: '2026-11-22T12:00:05.000Z',
        },
      ],
      modelDecisions: [
        {
          id: 'md-1',
          taskId: 'task-handoff-1',
          executionId: 'exec-1',
          stepIndex: 0,
          taskType: 'summarization',
          requestedCategory: 'gemma',
          selectedCategory: 'gemma',
          selectedModelId: 'gemma-4-31b-it',
          provider: 'gemma',
          capabilityCheckPassed: true,
          capabilityCheckReason: null,
          escalatedFromModel: null,
          fallbackFromModel: null,
          reason: 'Gemma sufficient for structured summary.',
          totalTokens: 240,
          estimatedCostMicroUsd: 20,
          latencyMs: 145,
          status: 'succeeded',
          createdAt: '2026-11-22T12:00:01.000Z',
        },
      ],
    },
  });

  assert.match(html, /Mobile Autonomy Console/);
  assert.match(html, /Human Handoff Step Required/);
  assert.match(html, /https:\/\/www\.instagram\.com\//);
  assert.match(html, /Redactions: 1/);
  assert.match(html, /\[REDACTED_OTP\]/);
  assert.match(html, /Paused cleanly for user handoff/);
  assert.match(html, /Unavailable on Android Chrome \/ PWA/);
  assert.match(html, /data-testid="execution-journal-list"/);
  assert.match(html, /data-testid="model-decisions-list"/);
  assert.match(html, /data-testid="per-model-cost-summary"/);
  assert.match(html, /gemma-4-31b-it/);
});

test('REAL CSS enforces mobile >=44px touch targets and prevents horizontal overflow on /mobile-autonomy', () => {
  const cssPath = path.resolve(import.meta.dirname, '../src/index.css');
  const css = fs.readFileSync(cssPath, 'utf8');
  assert.match(css, /\.ma-page\s*\{[\s\S]*overflow-x:\s*clip;/);
  assert.match(css, /@media\s*\(max-width:\s*768px\)[\s\S]*\.ma-page button[\s\S]*min-height:\s*44px;/);
});

