import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { test } from 'node:test';
import { Router } from 'wouter';
import { ApiKeysView } from '../test-dist/api-keys.mjs';
import {
  TRUST_HONEST_LIMIT,
  TRUST_PANEL_ITEMS,
  computeVaultStatusSummary,
  deriveKeyDisplayStatus,
  filterAndSortKeys,
  parseKeyLines,
} from '../test-dist/api-keys-model.mjs';

function renderPage(props) {
  return renderToStaticMarkup(
    createElement(
      Router,
      { ssrPath: '/settings/api-keys' },
      createElement(ApiKeysView, props),
    ),
  );
}

const BASE_NOW = Date.parse('2026-11-20T12:00:00.000Z');

const sampleUser = {
  id: 'user-1',
  email: 'engineer@example.invalid',
};

const defaultSettings = {
  strategy: 'round_robin',
  fallbackPolicy: 'platform_when_empty',
  allowPlatformKeys: true,
};

function makeKey(overrides = {}) {
  return {
    id: 'k-1',
    provider: 'gemini',
    label: 'Primary Gemini',
    last4: 'x7Qa',
    status: 'healthy',
    statusReason: null,
    cooldowns: {},
    position: 1,
    createdAt: '2026-11-20T10:00:00.000Z',
    lastValidatedAt: '2026-11-20T10:00:00.000Z',
    lastUsedAt: '2026-11-20T11:55:00.000Z',
    dailyUsage: {
      date: '2026-11-20',
      requests: 12,
      tokens: 18500,
      errors: 0,
    },
    ...overrides,
  };
}

test('model helpers derive status chips, vault summary lines, line parsing, and filtering accurately', () => {
  const coolingKey = makeKey({
    id: 'k-cool',
    label: 'Rate Limited',
    last4: 'm9Zp',
    status: 'healthy',
    statusReason: 'HTTP 429 Retry-After 240s',
    cooldowns: {
      'gemini-2.5-flash': { until: BASE_NOW + 4 * 60_000, count: 1 },
    },
  });
  const invalidKey = makeKey({
    id: 'k-inv',
    label: 'Revoked Key',
    last4: '00Ab',
    status: 'invalid',
    statusReason: 'API_KEY_INVALID (401)',
  });
  const disabledKey = makeKey({
    id: 'k-dis',
    label: 'Backup Groq',
    provider: 'groq',
    last4: 'k8Lm',
    status: 'disabled',
  });
  const uncheckedKey = makeKey({
    id: 'k-unch',
    label: 'Fresh Key',
    last4: 'q1Rt',
    status: 'unchecked',
  });
  const healthyKey = makeKey();

  assert.deepEqual(deriveKeyDisplayStatus(healthyKey, BASE_NOW), {
    kind: 'healthy',
    label: 'Healthy',
    cooldownUntil: null,
  });
  assert.deepEqual(deriveKeyDisplayStatus(coolingKey, BASE_NOW), {
    kind: 'cooling_down',
    label: 'Cooling down 4m',
    cooldownUntil: BASE_NOW + 4 * 60_000,
  });
  assert.equal(deriveKeyDisplayStatus(invalidKey, BASE_NOW).kind, 'invalid');
  assert.equal(deriveKeyDisplayStatus(disabledKey, BASE_NOW).kind, 'disabled');
  assert.equal(deriveKeyDisplayStatus(uncheckedKey, BASE_NOW).kind, 'unchecked');

  // Vault status summaries
  assert.equal(
    computeVaultStatusSummary([], defaultSettings, { nowMs: BASE_NOW }).headline,
    'Using: shared platform keys',
  );
  assert.equal(
    computeVaultStatusSummary([], { ...defaultSettings, fallbackPolicy: 'strict_user_only' }, { nowMs: BASE_NOW }).headline,
    'No enabled keys — requests blocked (strict mode)',
  );
  assert.equal(
    computeVaultStatusSummary([healthyKey, coolingKey, disabledKey], defaultSettings, { nowMs: BASE_NOW }).headline,
    'Using: your keys (1 of 3 healthy)',
  );
  assert.equal(
    computeVaultStatusSummary([coolingKey, invalidKey], defaultSettings, { nowMs: BASE_NOW }).headline,
    'Using: your keys (0 of 2 available — all cooling down or invalid)',
  );

  // Line parsing clamps to 100
  const lines105 = Array.from({ length: 105 }, (_, i) => `AIzaKey_${i}`).join('\n');
  const parsed = parseKeyLines(`\n  \n${lines105}\n`);
  assert.equal(parsed.lines.length, 100);
  assert.equal(parsed.totalNonEmpty, 105);
  assert.equal(parsed.truncatedCount, 5);

  // Filtering and sorting
  const filtered = filterAndSortKeys([healthyKey, coolingKey, invalidKey, disabledKey], {
    search: 'rate',
    statusFilter: 'cooling_down',
    sortBy: 'label',
    nowMs: BASE_NOW,
  });
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].id, 'k-cool');
});

test('renders loading skeleton, vault-not-configured, error, and empty states cleanly', () => {
  const loadingHtml = renderPage({
    user: sampleUser,
    skipInitialFetch: true,
    initialData: { loading: true },
  });
  assert.match(loadingHtml, /data-testid="skeleton-api-keys"/);
  assert.match(loadingHtml, /Checking key vault status/);

  const vaultDisabledHtml = renderPage({
    user: sampleUser,
    skipInitialFetch: true,
    initialData: {
      loading: false,
      vaultDisabled: true,
      vaultDisabledMessage: 'KEY_VAULT_MASTER_KEY is missing in production.',
    },
  });
  assert.match(vaultDisabledHtml, /data-testid="panel-vault-not-configured"/);
  assert.match(vaultDisabledHtml, /KEY_VAULT_MASTER_KEY/);
  assert.match(vaultDisabledHtml, /data-testid="button-retry-vault-config"/);

  const errorHtml = renderPage({
    user: sampleUser,
    skipInitialFetch: true,
    initialData: {
      loading: false,
      loadError: 'Database connection timed out',
    },
  });
  assert.match(errorHtml, /data-testid="error-api-keys"/);
  assert.match(errorHtml, /Database connection timed out/);
  assert.match(errorHtml, /data-testid="button-retry-api-keys"/);

  const emptyHtml = renderPage({
    user: sampleUser,
    skipInitialFetch: true,
    initialData: {
      loading: false,
      keys: [],
      settings: defaultSettings,
      events: [],
      nowMs: BASE_NOW,
    },
  });
  assert.match(emptyHtml, /Using: shared platform keys/);
  assert.match(emptyHtml, /data-testid="empty-keys-list"/);
  assert.match(emptyHtml, /No personal API keys stored yet/);
});

test('renders populated desktop table, trust panel honesty, activity log, danger zone, and security attributes', () => {
  const keys = [
    makeKey({ id: 'k1', label: 'Primary Gemini', last4: 'x7Qa', status: 'healthy', position: 1 }),
    makeKey({
      id: 'k2',
      label: 'Burst Gemini',
      last4: 'b2Cd',
      status: 'healthy',
      statusReason: 'HTTP 429 Retry-After 240',
      cooldowns: { 'gemini-2.5-flash': { until: BASE_NOW + 4 * 60_000, count: 1 } },
      position: 2,
    }),
    makeKey({ id: 'k3', provider: 'groq', label: 'Groq Fast', last4: 'z9Kp', status: 'disabled', position: 3 }),
  ];

  const html = renderPage({
    user: sampleUser,
    skipInitialFetch: true,
    initialData: {
      loading: false,
      isMobile: false,
      nowMs: BASE_NOW,
      keys,
      settings: { ...defaultSettings, allowPlatformKeys: false, fallbackPolicy: 'strict_user_only' },
      events: [
        {
          id: 'ev-1',
          keyId: 'k1',
          provider: 'gemini',
          eventType: 'key.added',
          fingerprint: 'a1b2c3d4e5f6',
          details: 'Added Primary Gemini',
          createdAt: '2026-11-20T11:50:00.000Z',
        },
      ],
      addResults: [
        { line: 1, provider: 'gemini', status: 'added', last4: 'x7Qa', reason: 'Verified' },
        { line: 2, provider: 'gemini', status: 'invalid', reason: 'Unrecognized Gemini key format' },
        { line: 3, provider: 'gemini', status: 'duplicate', last4: 'x7Qa', reason: 'Duplicate key already stored' },
      ],
    },
  });

  // Header status line
  assert.match(html, /Using: your keys \(1 of 3 healthy\)/);

  // Trust panel exact claims & verbatim honest limit
  for (const item of TRUST_PANEL_ITEMS) {
    assert.ok(html.includes(item.title), `Missing trust panel item: ${item.title}`);
  }
  assert.ok(html.includes(TRUST_HONEST_LIMIT), 'Missing verbatim honest limit statement');

  // Form hygiene & anti-password-manager attributes
  assert.match(html, /id="ak-keys-textarea"[^>]*autoComplete="off"|id="ak-keys-textarea"[^>]*autocomplete="off"/i);
  assert.match(html, /id="ak-keys-textarea"[^>]*spellCheck="false"|id="ak-keys-textarea"[^>]*spellcheck="false"/i);
  assert.match(html, /data-1p-ignore="true"/);
  assert.match(html, /data-lpignore="true"/);

  // Add result table rows
  assert.match(html, /data-testid="table-add-results"/);
  assert.match(html, /data-testid="row-add-result-1"/);
  assert.match(html, /data-testid="row-add-result-2"/);
  assert.match(html, /data-testid="row-add-result-3"/);

  // Rotation settings: allowPlatformKeys=false disables platform option cleanly
  assert.match(html, /Disabled by server administrator \(ALLOW_PLATFORM_KEYS=false\)/);
  assert.match(html, /Google Cloud project share a single quota/);

  // Desktop table rendered, not mobile cards
  assert.match(html, /data-testid="table-keys-desktop"/);
  assert.doesNotMatch(html, /data-testid="list-keys-mobile"/);

  // Hints and accessible status chips (icons + text)
  assert.match(html, /\.\.\.x7Qa/);
  assert.match(html, /data-testid="chip-key-status-healthy"[^>]*>.*Healthy/);
  assert.match(html, /data-testid="chip-key-status-cooling_down"[^>]*>.*Cooling down 4m/);
  assert.match(html, /data-testid="chip-key-status-disabled"[^>]*>.*Disabled/);

  // Activity log & danger zone
  assert.match(html, /data-testid="panel-key-activity"/);
  assert.match(html, /Added Primary Gemini/);
  assert.match(html, /data-testid="panel-danger-zone"/);
  assert.match(html, /data-testid="button-delete-all-keys"/);

  // Security check: NO reveal or export controls exist
  assert.doesNotMatch(html, /reveal key|export keys|download keys|copy secret/i);
});

test('renders mobile card layout at mobile breakpoint without duplicate desktop table', () => {
  const html = renderPage({
    user: sampleUser,
    skipInitialFetch: true,
    initialData: {
      loading: false,
      isMobile: true,
      nowMs: BASE_NOW,
      keys: [makeKey({ id: 'm1', label: 'Mobile Key', last4: 'q9Wx' })],
      settings: defaultSettings,
      events: [],
    },
  });

  assert.match(html, /data-testid="list-keys-mobile"/);
  assert.match(html, /data-testid="card-key-m1"/);
  assert.doesNotMatch(html, /data-testid="table-keys-desktop"/);
  assert.match(html, /\.\.\.q9Wx/);
});

test('resilience: normalizers and client fetchers never throw on {}, null, [], {keys:null}, 500 HTML, or timeout, and Add panel stays rendered', async () => {
  const model = await import('../test-dist/api-keys-model.mjs');
  const malformedPayloads = [
    undefined,
    null,
    [],
    {},
    { keys: null },
    { vault: null, keys: null, settings: null },
    '<!doctype html><html><body>500 Internal Server Error</body></html>',
  ];

  for (const payload of malformedPayloads) {
    const vaultRes = model.normalizeVaultResponse(payload, 200);
    assert.equal(vaultRes.ok, false);
    assert.ok(Array.isArray(vaultRes.keys));
    assert.equal(vaultRes.keys.length, 0);
    assert.ok(typeof vaultRes.error === 'string' && vaultRes.error.length > 0);

    const settingsRes = model.normalizeSettingsResponse(payload, 200);
    assert.equal(settingsRes.ok, false);
    assert.ok(typeof settingsRes.error === 'string' && settingsRes.error.length > 0);

    const activityRes = model.normalizeActivityResponse(payload, 200);
    assert.equal(activityRes.ok, false);
    assert.ok(Array.isArray(activityRes.events));
    assert.equal(activityRes.events.length, 0);

    // Render ApiKeysView with normalized error state -> must never throw and Add panel must remain rendered
    const html = renderPage({
      user: sampleUser,
      skipInitialFetch: true,
      initialData: {
        loading: false,
        vault: vaultRes.vault,
        keys: vaultRes.keys,
        settings: settingsRes.settings,
        events: activityRes.events,
        loadError: vaultRes.error,
        settingsError: settingsRes.error,
        activityError: activityRes.error,
      },
    });
    assert.match(html, /data-testid="panel-add-keys"/, 'Add panel must always render');
    assert.match(html, /data-testid="textarea-add-keys"/, 'Add textarea must stay present');
    assert.match(html, /data-testid="error-api-keys"/, 'Top error banner must render');
    assert.match(html, /data-testid="button-retry-api-keys"/, 'Retry button must render');
    assert.match(html, /data-testid="button-retry-settings"/, 'Settings section retry must render');
    assert.match(html, /data-testid="button-retry-activity"/, 'Activity section retry must render');
  }

  // Test live fetch wrappers against 500 HTML, {}, null, [], {keys:null}, and real AbortController timeout
  const originalFetch = globalThis.fetch;
  try {
    const scenarios = [
      {
        name: 'empty object {}',
        handler: async () => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }),
      },
      {
        name: 'null body',
        handler: async () => new Response('null', { status: 200, headers: { 'Content-Type': 'application/json' } }),
      },
      {
        name: 'array body []',
        handler: async () => new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } }),
      },
      {
        name: '{keys:null}',
        handler: async () => new Response('{"keys":null}', { status: 200, headers: { 'Content-Type': 'application/json' } }),
      },
      {
        name: '500 with HTML error page',
        handler: async () => new Response('<html><body><h1>500 Internal Server Error</h1></body></html>', { status: 500, headers: { 'Content-Type': 'text/html' } }),
      },
      {
        name: 'network timeout',
        handler: async (_url, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              const err = new Error('The operation was aborted.');
              err.name = 'AbortError';
              reject(err);
            });
          }),
      },
    ];

    for (const scenario of scenarios) {
      globalThis.fetch = scenario.handler;
      const res = await model.fetchApiKeysVaultSection({ timeoutMs: 25 });
      assert.equal(res.ok, false, `Expected ok=false for ${scenario.name}`);
      assert.ok(Array.isArray(res.keys), `Expected keys array for ${scenario.name}`);
      assert.ok(res.error && res.error.length > 0, `Expected readable error for ${scenario.name}`);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }

  // Corrupt initialData passed directly to ApiKeysView must never throw
  const corruptHtml = renderPage({
    user: sampleUser,
    skipInitialFetch: true,
    initialData: {
      loading: false,
      keys: null,
      settings: null,
      events: null,
    },
  });
  assert.match(corruptHtml, /data-testid="panel-add-keys"/);
});

test('environment banners and disabled Add panel render DEV key notice, temporary storage notice, and setup steps', () => {
  const devTempHtml = renderPage({
    user: sampleUser,
    skipInitialFetch: true,
    initialData: {
      loading: false,
      vault: {
        enabled: true,
        reason: null,
        storage: 'temporary',
        devKey: true,
      },
      keys: [],
      settings: defaultSettings,
      events: [],
    },
  });
  assert.match(devTempHtml, /data-testid="banner-dev-vault-key"/);
  assert.match(devTempHtml, /DEV vault key \(not for production\)/);
  assert.match(devTempHtml, /data-testid="banner-temporary-storage"/);
  assert.match(devTempHtml, /Temporary storage: keys will be lost when the server restarts/);
  assert.match(devTempHtml, /data-testid="panel-add-keys"/);

  const disabledHtml = renderPage({
    user: sampleUser,
    skipInitialFetch: true,
    initialData: {
      loading: false,
      vault: {
        enabled: false,
        reason: 'KEY_VAULT_MASTER_KEY is not set.',
        storage: 'persistent',
        devKey: false,
      },
      keys: [],
      settings: defaultSettings,
      events: [],
    },
  });
  assert.match(disabledHtml, /data-testid="panel-add-keys"/);
  assert.match(disabledHtml, /data-testid="panel-vault-not-configured"/);
  assert.match(disabledHtml, /KEY_VAULT_MASTER_KEY/);
  assert.match(disabledHtml, /openssl rand -base64 32/);
  assert.match(disabledHtml, /<fieldset[^>]*disabled/);
});

