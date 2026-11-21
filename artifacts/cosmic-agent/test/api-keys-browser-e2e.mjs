import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { build as esbuild } from 'esbuild';
import { chromium } from 'playwright-core';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const cosmicDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(cosmicDir, '../..');
const apiServerDir = path.resolve(repoRoot, 'artifacts/api-server');
const screenshotsDir = path.resolve(cosmicDir, 'screenshots/api-keys');

const CHROMIUM_CANDIDATES = [
  process.env.CHROMIUM_BIN,
  '/ms-playwright/chromium_headless_shell-1247/chrome-headless-shell-linux64/chrome-headless-shell',
  '/repl/tools/bin/chromium',
].filter(Boolean);

const CHROMIUM_PATH = CHROMIUM_CANDIDATES.find((p) => existsSync(p));
if (!CHROMIUM_PATH) {
  throw new Error(
    `Could not locate Chromium binary. Checked: ${CHROMIUM_CANDIDATES.join(', ')}`,
  );
}

// Synthetic test-only placeholder credentials (never real keys)
const KEY_1 = 'AIzaSyMockE2EKeyAlpha111111111x7Qa';
const KEY_2 = 'AIzaSyMockE2EKeyBravo222222222k9Bm';
const KEY_3 = 'AIzaSyMockE2EKeyGamma333333333p4Vz';
const INVALID_KEY = 'not-a-valid-gemini-key';
const ERROR_CHECK_KEY = 'AIzaSyMockSubmitErrorCheck99999999';
const ALL_SECRET_VALUES = [KEY_1, KEY_2, KEY_3, INVALID_KEY, ERROR_CHECK_KEY];

const MASTER_KEY_B64 = crypto.randomBytes(32).toString('base64');
const FINGERPRINT_KEY_B64 = crypto.randomBytes(32).toString('base64');
const SESSION_SECRET = crypto.randomBytes(32).toString('hex');

const mockState = {
  /** 'normal' | 'rate_limit_key1_then_ok_key2' | 'rate_limit_all' */
  mode: 'normal',
  providerCalls: [],
};

async function buildApiAppBundle() {
  const outFile = path.resolve(apiServerDir, 'test-dist/api-keys-browser-app.mjs');
  await mkdir(path.dirname(outFile), { recursive: true });
  await esbuild({
    entryPoints: [path.resolve(apiServerDir, 'src/app.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile: outFile,
    external: [
      'pino',
      'pino-pretty',
      'pg',
      'pg-native',
      'express',
      'playwright-core',
      'bcryptjs',
      'pino-http',
      'cors',
      'cookie-parser',
      'typescript',
    ],
    banner: {
      js: `import { createRequire as __bannerCrReq } from 'node:module';
import __bannerPath from 'node:path';
import __bannerUrl from 'node:url';
globalThis.require = __bannerCrReq(import.meta.url);
globalThis.__filename = __bannerUrl.fileURLToPath(import.meta.url);
globalThis.__dirname = __bannerPath.dirname(globalThis.__filename);`,
    },
  });
  return outFile;
}

function installFixtureFetch() {
  const originalFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = async (input, init) => {
    const urlStr =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    if (
      urlStr.startsWith('http://127.0.0.1:') ||
      urlStr.startsWith('http://localhost:') ||
      urlStr.startsWith('http://[::1]:')
    ) {
      return originalFetch(input, init);
    }

    const parsedUrl = new URL(urlStr);
    const headersObj = {};
    if (init?.headers) {
      const h = new Headers(init.headers);
      h.forEach((v, k) => {
        headersObj[k.toLowerCase()] = v;
      });
    }

    if (parsedUrl.hostname === 'generativelanguage.googleapis.com') {
      assert.equal(
        parsedUrl.searchParams.has('key'),
        false,
        `Gemini URL must never contain ?key= query param: ${urlStr}`,
      );
      const apiKey = headersObj['x-goog-api-key'] ?? '';

      // Live validation endpoint
      if (parsedUrl.pathname.endsWith('/models')) {
        mockState.providerCalls.push({ kind: 'validate', host: parsedUrl.hostname, last4: apiKey.slice(-4) });
        if (apiKey.includes('Bad')) {
          return new Response(
            JSON.stringify({
              error: {
                code: 401,
                status: 'UNAUTHENTICATED',
                message: 'API key not valid.',
              },
            }),
            { status: 401, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({ models: [{ name: 'models/gemini-2.5-flash' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      // generateContent or streamGenerateContent endpoint (Eren / Chat)
      if (
        parsedUrl.pathname.includes(':generateContent') ||
        parsedUrl.pathname.includes(':streamGenerateContent')
      ) {
        mockState.providerCalls.push({
          kind: 'generateContent',
          path: parsedUrl.pathname,
          last4: apiKey.slice(-4),
          mode: mockState.mode,
        });

        if (
          mockState.mode === 'rate_limit_all' ||
          (mockState.mode === 'rate_limit_key1_then_ok_key2' && apiKey === KEY_1)
        ) {
          return new Response(
            JSON.stringify({
              error: {
                code: 429,
                status: 'RESOURCE_EXHAUSTED',
                message: 'Quota exceeded for fixture key.',
                details: [
                  {
                    '@type': 'type.googleapis.com/google.rpc.RetryInfo',
                    retryDelay: '240s',
                  },
                ],
              },
            }),
            {
              status: 429,
              headers: {
                'Content-Type': 'application/json',
                'Retry-After': '240',
              },
            },
          );
        }

        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [
                    {
                      text: `Verified cleanly using personal key ending in ...${apiKey.slice(-4)}.`,
                    },
                  ],
                },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: {
              promptTokenCount: 180,
              cachedContentTokenCount: 0,
              candidatesTokenCount: 42,
              totalTokenCount: 222,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
    }

    if (parsedUrl.hostname === 'api.groq.com') {
      mockState.providerCalls.push({ kind: 'groq', path: parsedUrl.pathname });
      return new Response(
        JSON.stringify({ data: [{ id: 'llama-3.3-70b-versatile' }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    throw new Error(`Unexpected outbound network call in fixture E2E test: ${urlStr}`);
  };
  return () => {
    globalThis.fetch = originalFetch;
  };
}

async function captureResponsiveScreenshots(page, stateName) {
  const viewports = [
    { name: '1440', width: 1440, height: 900 },
    { name: '768', width: 768, height: 1024 },
    { name: '390', width: 390, height: 844 },
    { name: '360', width: 360, height: 800 },
  ];
  for (const vp of viewports) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(180);
    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    assert.ok(
      overflow.scrollWidth <= overflow.innerWidth + 2,
      `Horizontal overflow on ${stateName} at ${vp.name}px: scrollWidth=${overflow.scrollWidth} > innerWidth=${overflow.innerWidth}`,
    );
    await page.screenshot({
      path: path.join(screenshotsDir, `${stateName}-${vp.name}.png`),
      fullPage: true,
    });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(120);
}

async function assertSecurityInBrowser({ page, recordedRequests, allowedPostKeyUrls }) {
  const snapshot = await page.evaluate(() => ({
    href: window.location.href,
    html: document.documentElement.innerHTML,
    text: document.body.innerText,
    localStorageDump: JSON.stringify(window.localStorage),
    sessionStorageDump: JSON.stringify(window.sessionStorage),
    textareaValue: document.querySelector('[data-testid="textarea-add-keys"]')?.value ?? null,
    buttonsText: Array.from(document.querySelectorAll('button, a')).map((el) =>
      `${el.textContent ?? ''} ${el.getAttribute('aria-label') ?? ''}`.trim(),
    ),
  }));

  for (const secret of ALL_SECRET_VALUES) {
    assert.equal(snapshot.href.includes(secret), false, 'Secret key leaked into browser URL');
    assert.equal(snapshot.html.includes(secret), false, 'Secret key leaked into DOM HTML');
    assert.equal(snapshot.localStorageDump.includes(secret), false, 'Secret key leaked into localStorage');
    assert.equal(snapshot.sessionStorageDump.includes(secret), false, 'Secret key leaked into sessionStorage');
  }

  for (const btnLabel of snapshot.buttonsText) {
    assert.equal(
      /\b(reveal|export)\b/i.test(btnLabel),
      false,
      `Forbidden reveal/export interactive control found: "${btnLabel}"`,
    );
  }

  for (const req of recordedRequests) {
    for (const secret of ALL_SECRET_VALUES) {
      assert.equal(
        req.url.includes(secret),
        false,
        `Secret leaked into network request URL: ${req.method} ${req.url}`,
      );
      if (req.postData && req.postData.includes(secret)) {
        const pathname = new URL(req.url).pathname;
        assert.ok(
          req.method === 'POST' && allowedPostKeyUrls.has(pathname),
          `Secret found in non-add request body: ${req.method} ${pathname}`,
        );
      }
    }
  }
}

async function main() {
  const builtIndex = path.resolve(cosmicDir, 'dist/public/index.html');
  if (!existsSync(builtIndex)) {
    throw new Error(`Expected built frontend at ${builtIndex}. Run npm --prefix artifacts/cosmic-agent run build first.`);
  }

  await rm(screenshotsDir, { recursive: true, force: true });
  await mkdir(screenshotsDir, { recursive: true });

  const tmpDevKeyDir = mkdtempSync(path.join(os.tmpdir(), 'cosmic-e2e-devkey-'));

  process.env.NODE_TEST_CONTEXT = '1';
  process.env.NODE_ENV = 'production';
  process.env.KEY_VAULT_MASTER_KEY = MASTER_KEY_B64;
  process.env.KEY_VAULT_FINGERPRINT_KEY = FINGERPRINT_KEY_B64;
  process.env.SESSION_SECRET = SESSION_SECRET;
  process.env.ALLOW_PLATFORM_KEYS = 'true';
  process.env.COSMIC_DATA_DIR = tmpDevKeyDir;

  const restoreFetch = installFixtureFetch();
  const appBundlePath = await buildApiAppBundle();
  const { default: app } = await import(appBundlePath);

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  let browser;
  try {
    // Register isolated test user
    const regRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({
        email: `e2e-keys-${crypto.randomUUID().slice(0, 8)}@example.invalid`,
        password: 'BrowserTestPassword!2026',
      }),
    });
    assert.equal(regRes.status, 201, `Expected 201 on register, got ${regRes.status}`);
    const setCookie = regRes.headers.get('set-cookie');
    assert.ok(setCookie, 'Missing session cookie');
    const sessionValue = setCookie.slice('cosmic_session='.length).split(';', 1)[0];

    browser = await chromium.launch({
      headless: true,
      executablePath: CHROMIUM_PATH,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
    });
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    await context.addCookies([
      {
        name: 'cosmic_session',
        value: sessionValue,
        url: baseUrl,
        httpOnly: true,
        sameSite: 'Lax',
      },
    ]);

    const page = await context.newPage();
    const pageErrors = [];
    const recordedRequests = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('request', (req) => {
      recordedRequests.push({
        method: req.method(),
        url: req.url(),
        postData: req.postData() ?? '',
      });
    });

    // STATE 1: empty + enabled (reachable via user menu)
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await page.getByTestId('button-user-menu').click();
    await page.getByTestId('menu-user-account').waitFor({ state: 'visible' });
    await page.getByTestId('menuitem-user-api-keys').click();
    await page.getByTestId('page-api-keys').waitFor({ state: 'visible' });
    await page.getByTestId('empty-keys-list').waitFor({ state: 'visible' });
    await page.getByTestId('panel-add-keys').waitFor({ state: 'visible' });
    assert.equal(await page.getByTestId('textarea-add-keys').isDisabled(), false);

    const initialHeadline = await page.getByTestId('text-api-keys-status-line').innerText();
    assert.match(initialHeadline, /Using: shared platform keys/);

    await captureResponsiveScreenshots(page, 'empty-enabled');

    // Verify Control Center -> Integrations -> Manage AI keys entry point
    await page.getByTestId('link-api-keys-back-workspace').click();
    await page.locator('[aria-label="Open settings"]').waitFor({ state: 'visible' });
    await page.locator('[aria-label="Open settings"]').click();
    await page.getByTestId('button-open-api-keys-nav').waitFor({ state: 'visible' });
    await page.locator('[data-testid="button-open-api-keys-nav"]').first().click();
    await page.getByTestId('page-api-keys').waitFor({ state: 'visible' });
    await page.getByTestId('empty-keys-list').waitFor({ state: 'visible' });

    // Add 3 keys (1 valid, 1 invalid, 1 duplicate) + 2 additional valid keys for failover test
    const textarea = page.getByTestId('textarea-add-keys');
    assert.equal(await textarea.getAttribute('autocomplete'), 'off');
    assert.equal(await textarea.getAttribute('spellcheck'), 'false');
    assert.equal(await textarea.getAttribute('data-1p-ignore'), 'true');
    assert.equal(await textarea.getAttribute('data-lpignore'), 'true');

    await page.getByTestId('input-label-prefix').fill('TeamAlpha');
    await textarea.fill([KEY_1, INVALID_KEY, KEY_1, KEY_2, KEY_3].join('\n'));
    await page.getByTestId('button-add-and-validate').click();
    assert.equal(await textarea.inputValue(), '', 'Textarea must clear immediately on submit');

    await page.getByTestId('table-add-results').waitFor({ state: 'visible', timeout: 15_000 });
    await page.getByTestId('row-add-result-5').waitFor({ state: 'visible', timeout: 15_000 });

    assert.match(await page.getByTestId('row-add-result-1').innerText(), /Added/);
    assert.match(await page.getByTestId('row-add-result-1').innerText(), /\.\.\.x7Qa/);
    assert.match(await page.getByTestId('row-add-result-2').innerText(), /Invalid/);
    assert.match(await page.getByTestId('row-add-result-3').innerText(), /Duplicate/);
    assert.match(await page.getByTestId('row-add-result-4').innerText(), /Added/);
    assert.match(await page.getByTestId('row-add-result-5').innerText(), /Added/);

    await page.getByTestId('table-keys-desktop').waitFor({ state: 'visible' });
    assert.match(
      await page.getByTestId('text-api-keys-status-line').innerText(),
      /Using: your keys \(3 of 3 healthy\)/,
    );

    // Trigger 429 on key 1 via priority_failover so key 1 enters cooldown and key 2 succeeds
    await page.getByTestId('radio-strategy-priority_failover').click();
    await page.getByText('Rotation settings saved.').waitFor({ state: 'visible' });
    mockState.mode = 'rate_limit_key1_then_ok_key2';

    await page.getByTestId('link-api-keys-back-workspace').click();
    await page.getByTestId('button-mode-switcher').click();
    await page.getByTestId('option-mode-eren').click();
    await page.locator('.model-trigger').click();
    await page.locator('.model-option-btn', { hasText: /Gemini 4 Hydrogen|Gemini 3\.8 Flash|Gemini 2\.5 Flash/ }).first().click();

    const chatComposer = page.locator('textarea[aria-label="Message Cosmic Agent"]');
    await chatComposer.fill('Reply with a brief confirmation of the workspace status.');
    await chatComposer.press('Enter');
    await page.getByTestId('details-eren-worked').waitFor({ state: 'visible', timeout: 20_000 });
    await page.getByTestId('summary-eren-worked').click();
    await page.getByTestId('text-eren-used-keys').waitFor({ state: 'visible', timeout: 5_000 });
    assert.match(
      await page.getByTestId('text-eren-used-keys').innerText(),
      /Used 1 of your key \(TeamAlpha #4\)/,
    );

    // Return to /settings/api-keys -> Key 1 shows Cooling down 4m + Key 2 shows usage
    await page.goto(`${baseUrl}/settings/api-keys`, { waitUntil: 'networkidle' });
    await page.getByTestId('chip-key-status-cooling_down').waitFor({ state: 'visible' });
    assert.match(await page.getByTestId('chip-key-status-cooling_down').innerText(), /Cooling down 4m/);
    assert.match(await page.getByTestId('table-keys-desktop').innerText(), /1 req · 222 tok/);

    // STATE 2: populated (with healthy + cooling down + usage visible)
    await captureResponsiveScreenshots(page, 'populated');

    // Verify disable, rename, and delete work cleanly
    await page.locator('[data-testid^="button-toggle-key-"]').first().click();
    await page.getByTestId('chip-key-status-disabled').first().waitFor({ state: 'visible' });

    const firstDeleteBtn = page.locator('[data-testid^="button-delete-key-"]').first();
    await firstDeleteBtn.click();
    await page.getByTestId('dialog-delete-single-key').waitFor({ state: 'visible' });
    await page.getByTestId('button-confirm-delete-single').click();
    await page.getByText(/Your API keys \(2\)/).waitFor({ state: 'visible' });

    // Security check before switching environment modes
    await assertSecurityInBrowser({
      page,
      recordedRequests,
      allowedPostKeyUrls: new Set(['/api/keys']),
    });

    // STATE 3: dev-key banner (NODE_ENV=development, KEY_VAULT_MASTER_KEY unset, dev key auto-generated)
    process.env.NODE_ENV = 'development';
    process.env.KEY_VAULT_ALLOW_DEV_KEY_IN_TEST = '1';
    delete process.env.KEY_VAULT_MASTER_KEY;

    await page.goto(`${baseUrl}/settings/api-keys`, { waitUntil: 'networkidle' });
    await page.getByTestId('banner-dev-vault-key').waitFor({ state: 'visible' });
    assert.match(
      await page.getByTestId('banner-dev-vault-key').innerText(),
      /DEV vault key \(not for production\)/,
    );
    await page.getByTestId('banner-temporary-storage').waitFor({ state: 'visible' });
    assert.match(
      await page.getByTestId('banner-temporary-storage').innerText(),
      /Temporary storage: keys will be lost when the server restarts/,
    );
    assert.equal(await page.getByTestId('textarea-add-keys').isDisabled(), false);

    await captureResponsiveScreenshots(page, 'dev-key');

    // STATE 4: vault-disabled (NODE_ENV=production, KEY_VAULT_MASTER_KEY unset -> Add panel stays visible & disabled with setup steps)
    process.env.NODE_ENV = 'production';
    delete process.env.KEY_VAULT_MASTER_KEY;

    await page.goto(`${baseUrl}/settings/api-keys`, { waitUntil: 'networkidle' });
    await page.getByTestId('panel-add-keys').waitFor({ state: 'visible' });
    await page.getByTestId('panel-vault-not-configured').waitFor({ state: 'visible' });
    assert.equal(await page.getByTestId('textarea-add-keys').isDisabled(), true);
    assert.match(
      await page.getByTestId('panel-vault-not-configured').innerText(),
      /KEY_VAULT_MASTER_KEY/,
    );
    assert.match(
      await page.getByTestId('panel-vault-not-configured').innerText(),
      /openssl rand -base64 32/,
    );

    await captureResponsiveScreenshots(page, 'vault-disabled');

    // STATE 5: api-down (API endpoints fail with connection refused -> page renders layout + error banner + Retry + Add panel, zero crash)
    await page.route('**/api/keys**', async (route) => {
      await route.abort('connectionrefused');
    });
    await page.goto(`${baseUrl}/settings/api-keys`, { waitUntil: 'domcontentloaded' });
    await page.getByTestId('error-api-keys').waitFor({ state: 'visible', timeout: 10_000 });
    await page.getByTestId('button-retry-api-keys').waitFor({ state: 'visible' });
    await page.getByTestId('panel-add-keys').waitFor({ state: 'visible' });
    await page.getByTestId('error-settings-section').waitFor({ state: 'visible' });
    await page.getByTestId('error-activity-section').waitFor({ state: 'visible' });

    await captureResponsiveScreenshots(page, 'api-down');
    await page.unroute('**/api/keys**');

    // Final security check across all requests & zero runtime exceptions
    await assertSecurityInBrowser({
      page,
      recordedRequests,
      allowedPostKeyUrls: new Set(['/api/keys']),
    });
    assert.deepEqual(pageErrors, [], `Unexpected browser runtime errors: ${pageErrors.join('; ')}`);

    console.log(
      JSON.stringify(
        {
          ok: true,
          mode: 'FIXTURE (mock Gemini/Groq validation & generation fetch)',
          screenshotsDir,
          statesCaptured: ['empty-enabled', 'populated', 'dev-key', 'vault-disabled', 'api-down'],
          viewports: [360, 390, 768, 1440],
          providerCalls: mockState.providerCalls.length,
        },
        null,
        2,
      ),
    );
  } finally {
    await browser?.close();
    await new Promise((resolve) => server.close(resolve));
    restoreFetch();
    rmSync(tmpDevKeyDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
