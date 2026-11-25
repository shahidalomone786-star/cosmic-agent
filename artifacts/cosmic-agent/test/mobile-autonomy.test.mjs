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
  buildWebSessionCapabilitiesPayload,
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

  const indexHtml = fs.readFileSync(path.resolve(PUBLIC_DIR, '../index.html'), 'utf8');
  assert.match(indexHtml, /apple-mobile-web-app-capable/);
  assert.match(indexHtml, /apple-mobile-web-app-title/);
  assert.match(indexHtml, /rel="manifest"/);
});

test('REAL Android Web Bridge feature detection reports SSR-safe baseline, audited flags, and unsupported OS boundaries', () => {
  const caps = detectAndroidWebBridge();
  assert.equal(caps.platform, 'other');
  assert.equal(caps.supportsServiceWorker, false);
  assert.equal(caps.supportsFileSelection, false);
  assert.equal(caps.supportsAuthorizedExternalLink, false);
  assert.equal(caps.supportsUserMediatedAuthHandoff, false);
  assert.equal(caps.supportsInstallPrompt, false);
  assert.equal(caps.supportsClipboardReadPermissionCheck, false);

  const payload = buildWebSessionCapabilitiesPayload(caps);
  assert.equal(payload.fileSelection, false);
  assert.equal(payload.authorizedExternalLink, false);
  assert.equal(payload.userMediatedAuthHandoff, false);

  for (const requiredId of [
    'silent_native_instagram_control',
    'android_screen_capture',
    'silent_native_app_control',
    'sms_interception',
    'notification_interception',
    'background_webview_automation',
    'cross_app_private_storage_access',
  ]) {
    assert.ok(
      UNSUPPORTED_BROWSER_ANDROID_CAPABILITIES.some((c) => c.id === requiredId),
      `Expected unsupported browser/Android capability '${requiredId}'`,
    );
  }
});

test('FIXTURE /mobile-autonomy SSR renders environment orchestrator, sourceSurface, inline screenshot preview, handoff, redaction, and trace', () => {
  const html = renderMobileAutonomy({
    initialEnvironments: {
      discoveredAt: '2026-11-24T00:00:00.000Z',
      cloudBrowserActiveCount: 1,
      modelReadiness: {
        available: false,
        hasCredentials: false,
        credentialSource: 'none',
        errorCode: 'MISSING_MODEL_CREDENTIALS',
        message: 'Gemini / Gemma API credentials are not configured in user vault or server environment.',
        tiers: {
          gemma: { modelId: 'gemma-4-31b-it', apiModelId: 'gemma-4-31b-it', supportsVision: false, ready: false },
          flash_lite: { modelId: 'gemini-3.5-flash-lite', apiModelId: 'gemini-2.5-flash-lite', supportsVision: true, ready: false },
          vision: { modelId: 'gemini-4-hydrogen', apiModelId: 'gemini-2.5-flash', supportsVision: true, ready: false },
          advanced: { modelId: 'gemini-4-hydrogen', apiModelId: 'gemini-2.5-flash', supportsVision: true, ready: false },
        },
      },
      environments: {},
      environmentList: [
        {
          environment: 'CLOUD_BROWSER',
          label: 'Cloud Browser (Visual Computer Use)',
          supportedCapabilities: ['cloud_browser.computer_use'],
          unsupportedCapabilities: ['native_android_app_control'],
          authRequirements: [],
          sessionAvailability: { available: true, activeSessionCount: 1, status: 'ready', detail: 'Chromium ready' },
          screenshotAvailability: true,
          inputActionSupport: ['coordinate_mouse_click'],
          executionLimitations: [],
          permissionRequirements: [],
          healthStatus: 'healthy',
        },
        {
          environment: 'ANDROID_WEB_BRIDGE',
          label: 'Android Chrome PWA Bridge',
          supportedCapabilities: ['android_web_bridge.open_link'],
          unsupportedCapabilities: ['android_screen_capture'],
          authRequirements: [],
          sessionAvailability: { available: true, activeSessionCount: 1, status: 'ready', detail: 'PWA connected' },
          screenshotAvailability: false,
          inputActionSupport: ['web_share_user_gesture'],
          executionLimitations: [],
          permissionRequirements: [],
          healthStatus: 'healthy',
        },
        {
          environment: 'OFFICIAL_API',
          label: 'Official OAuth / Graph API Connectors',
          supportedCapabilities: ['official.webhook_dispatch'],
          unsupportedCapabilities: [],
          authRequirements: [],
          sessionAvailability: { available: false, activeSessionCount: 0, status: 'none', detail: 'Optional connector' },
          screenshotAvailability: false,
          inputActionSupport: [],
          executionLimitations: [],
          permissionRequirements: [],
          healthStatus: 'degraded',
        },
        {
          environment: 'HUMAN_HANDOFF',
          label: 'Human Handoff & Evidence Collaboration',
          supportedCapabilities: ['human_handoff.request_action'],
          unsupportedCapabilities: [],
          authRequirements: [],
          sessionAvailability: { available: true, activeSessionCount: 1, status: 'ready', detail: 'Always ready' },
          screenshotAvailability: false,
          inputActionSupport: ['user_confirmation'],
          executionLimitations: [],
          permissionRequirements: [],
          healthStatus: 'healthy',
        },
      ],
    },
    initialTasks: [
      {
        id: 'task-handoff-1',
        userId: 'u-1',
        projectId: 'default',
        title: 'Publish Instagram Personal Story',
        goal: 'Post update to personal IG account',
        status: 'WAITING_FOR_USER',
        channel: 'HUMAN_HANDOFF',
        selectedEnvironment: 'HUMAN_HANDOFF',
        sourceSurface: 'pwa',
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
        checkpointId: 'cp-1',
        errorCode: null,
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
        selectedEnvironment: 'HUMAN_HANDOFF',
        sourceSurface: 'pwa',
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
        checkpointId: 'cp-1',
        errorCode: null,
        pendingApproval: null,
        handoffRequest: {
          instruction: 'Open Instagram, post the story, and attach a confirmation screenshot.',
          targetUrl: 'https://www.instagram.com/',
          safeUriType: 'https',
          requiresScreenshot: true,
          reason: 'Personal Instagram accounts are unsupported by Meta Graph API.',
          candidates: [
            { label: 'Anshuu Sharma', detail: '@anshuu.sharma', target: '@anshuu.sharma' },
            { label: 'Anshuu Verma', detail: '@anshuu.v', target: '@anshuu.v' },
          ],
          requestedAt: '2026-11-22T12:00:00.000Z',
        },
        evidenceReferences: [
          { type: 'observation', screenshotId: 'shot-live-01', url: 'https://www.instagram.com/' },
        ],
        recoveryState: {
          recoverable: true,
          errorCode: 'HUMAN_HANDOFF_REQUIRED',
          recoveryAction: 'complete_user_handoff',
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
  assert.match(html, /Unified Execution Environments/);
  assert.match(html, /data-testid="env-card-CLOUD_BROWSER"/);
  assert.match(html, /MISSING_MODEL_CREDENTIALS/);
  assert.match(html, /Gemini \/ Gemma API credentials are not configured/);
  assert.match(html, /data-testid="model-readiness-tiers"/);
  assert.match(html, /data-testid="handoff-candidates"/);
  assert.match(html, /Anshuu Sharma/);
  assert.match(html, /data-testid="task-evidence-references"/);
  assert.match(html, /shot-live-01/);
  assert.match(html, /data-testid="task-recovery-state"/);
  assert.match(html, /data-testid="task-surface-task-handoff-1"/);
  assert.match(html, /data-testid="artifact-preview-art-1"/);
  assert.match(html, /\/api\/mobile-autonomy\/artifacts\/art-1\?raw=1/);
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

