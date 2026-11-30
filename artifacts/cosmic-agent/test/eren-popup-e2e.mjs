import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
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

const MASTER_KEY_B64 = crypto.randomBytes(32).toString('base64');
const FINGERPRINT_KEY_B64 = crypto.randomBytes(32).toString('base64');
const SESSION_SECRET = crypto.randomBytes(32).toString('hex');

async function buildBundles() {
  const outDir = path.resolve(apiServerDir, 'test-dist');
  await mkdir(outDir, { recursive: true });
  const appOut = path.resolve(outDir, 'eren-popup-e2e-app.mjs');
  const erenOut = path.resolve(outDir, 'eren-popup-e2e-eren.mjs');
  const hostOut = path.resolve(outDir, 'eren-popup-e2e-host.mjs');

  const commonExternal = [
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
    'ws',
    '@modelcontextprotocol/sdk',
    '@modelcontextprotocol/sdk/*',
  ];
  const banner = {
    js: `import { createRequire as __bannerCrReq } from 'node:module';
import __bannerPath from 'node:path';
import __bannerUrl from 'node:url';
globalThis.require = __bannerCrReq(import.meta.url);
globalThis.__filename = __bannerUrl.fileURLToPath(import.meta.url);
globalThis.__dirname = __bannerPath.dirname(globalThis.__filename);`,
  };

  await Promise.all([
    esbuild({
      entryPoints: [path.resolve(apiServerDir, 'src/app.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      outfile: appOut,
      external: commonExternal,
      banner,
    }),
    esbuild({
      entryPoints: [path.resolve(apiServerDir, 'src/eren/index.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      outfile: erenOut,
      external: commonExternal,
      banner,
    }),
    esbuild({
      entryPoints: [path.resolve(repoRoot, 'packages/eren-android-host/src/index.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      outfile: hostOut,
      external: ['ws'],
    }),
  ]);
  return { appOut, erenOut, hostOut };
}

function installFixtureGeminiFetch() {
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
    if (parsedUrl.hostname === 'generativelanguage.googleapis.com') {
      if (parsedUrl.pathname.endsWith('/models')) {
        return new Response(
          JSON.stringify({ models: [{ name: 'models/gemini-2.5-flash' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (
        parsedUrl.pathname.includes(':generateContent') ||
        parsedUrl.pathname.includes(':streamGenerateContent')
      ) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [
                    {
                      text: 'Fixture Gemini response: completed cleanly.',
                    },
                  ],
                },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: {
              promptTokenCount: 100,
              cachedContentTokenCount: 0,
              candidatesTokenCount: 18,
              totalTokenCount: 118,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
    }

    throw new Error(`Unexpected outbound request in E2E test: ${urlStr}`);
  };
  return () => {
    globalThis.fetch = originalFetch;
  };
}

function createHostDriver() {
  return {
    detectAdb: async () => ({
      available: true,
      adbPath: '/usr/local/bin/adb',
      version: '1.0.41',
      error: null,
    }),
    discoverDevices: async () => [
      {
        serial: 'emulator-5554',
        transportId: '7',
        transport: 'emulator',
        model: 'Pixel 8',
        manufacturer: 'Google',
        androidVersion: '15',
        sdkInt: 35,
        connectionState: 'online',
        screenWidth: 1080,
        screenHeight: 2400,
      },
    ],
  };
}

async function sendErenMessage(page, text) {
  const composer = page.locator('textarea[aria-label="Message Cosmic Agent"]');
  await composer.waitFor({ state: 'visible', timeout: 15_000 });
  await composer.click();
  await composer.fill(text);
  const sendBtn = page.locator('button[aria-label="Send message"]');
  await sendBtn.waitFor({ state: 'visible', timeout: 10_000 });
  await sendBtn.click();
}

async function waitForNoRunningComposer(page) {
  await page.waitForFunction(
    () => {
      const btn = document.querySelector('button[aria-label="Starting Eren"]');
      const runningStatus = document.querySelector('[data-testid="status-eren-header"].status-running');
      return !btn && !runningStatus;
    },
    null,
    { timeout: 25_000 },
  );
}

async function createAuthenticatedPage(browser, baseUrl, viewport) {
  const regRes = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({
      email: `e2e-popup-${crypto.randomUUID().slice(0, 8)}@example.invalid`,
      password: 'PopupBrowserE2E!2026',
    }),
  });
  assert.equal(regRes.status, 201, `Expected 201 on register, got ${regRes.status}`);
  const setCookie = regRes.headers.get('set-cookie');
  assert.ok(setCookie, 'Missing session cookie');
  const sessionValue = setCookie.slice('cosmic_session='.length).split(';', 1)[0];

  const context = await browser.newContext({ viewport });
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
  const ackCalls = [];
  const sseEventTypes = [];

  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('response', async (res) => {
    const url = res.url();
    if (url.includes('/popup-ack') && res.request().method() === 'POST') {
      try {
        const body = JSON.parse(res.request().postData() || '{}');
        ackCalls.push({ stage: body.stage, status: res.status(), popupId: body.popupId });
      } catch {
        // ignore
      }
    }
    if (url.includes('/events') && res.headers()['content-type']?.includes('text/event-stream')) {
      sseEventTypes.push('sse-connected');
    }
  });

  await page.goto(baseUrl, { waitUntil: 'networkidle' });
  await page.evaluate((token) => {
    window.localStorage.setItem('cosmic_session_token', token);
  }, sessionValue);

  return { context, page, pageErrors, ackCalls, sseEventTypes, sessionValue };
}

async function main() {
  const builtIndex = path.resolve(cosmicDir, 'dist/public/index.html');
  if (!existsSync(builtIndex)) {
    throw new Error(`Expected built frontend at ${builtIndex}. Run npm --prefix artifacts/cosmic-agent run build first.`);
  }

  const tmpDataDir = mkdtempSync(path.join(os.tmpdir(), 'cosmic-e2e-popup-'));
  process.env.NODE_TEST_CONTEXT = '1';
  process.env.NODE_ENV = 'production';
  process.env.KEY_VAULT_MASTER_KEY = MASTER_KEY_B64;
  process.env.KEY_VAULT_FINGERPRINT_KEY = FINGERPRINT_KEY_B64;
  process.env.SESSION_SECRET = SESSION_SECRET;
  process.env.ALLOW_PLATFORM_KEYS = 'true';
  process.env.GEMINI_API_KEY = 'AIzaSyMockPlatformKeyErenPopupE2E123';
  process.env.COSMIC_DATA_DIR = tmpDataDir;

  const restoreFetch = installFixtureGeminiFetch();
  const { appOut, erenOut, hostOut } = await buildBundles();
  const { default: app } = await import(appOut);
  const { handleAndroidDeviceWebSocketUpgrade } = await import(erenOut);
  const { ErenAndroidDeviceHostClient } = await import(hostOut);

  const server = http.createServer(app);
  server.on('upgrade', (req, socket, head) => {
    if (handleAndroidDeviceWebSocketUpgrade(req, socket, head)) {
      return;
    }
    socket.destroy();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  let browser;
  const hostClients = [];
  try {
    browser = await chromium.launch({
      headless: true,
      executablePath: CHROMIUM_PATH,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
    });

    // =========================================================================
    // DESKTOP VIEWPORT (1280x800)
    // =========================================================================
    const desktop = await createAuthenticatedPage(browser, baseUrl, { width: 1280, height: 800 });

    // 10. Ordinary greetings NEVER trigger a popup
    await sendErenMessage(desktop.page, 'Hello Eren');
    await waitForNoRunningComposer(desktop.page);
    assert.equal(
      await desktop.page.locator('[data-testid^="modal-eren-popup-"]').count(),
      0,
      'Greeting must NEVER open a popup modal',
    );

    // 1–8. Explicit Android pairing popup -> UI_POPUP_REQUEST -> SSE/Trace -> Modal visible -> Pairing code -> Instructions & status -> Retry -> Cancel
    const firstSessionRespPromise = desktop.page.waitForResponse(
      (res) => res.url().endsWith('/api/eren/sessions') && res.request().method() === 'POST',
    );
    await sendErenMessage(desktop.page, 'Open Android Device pairing popup');
    const firstSessionResp = await firstSessionRespPromise;
    const firstSessionJson = await firstSessionResp.json();
    const firstSessionId = firstSessionJson.sessionId;
    assert.ok(firstSessionId, 'Expected sessionId for pairing popup request');

    const modal = desktop.page.getByTestId('modal-eren-popup-android_device_pairing');
    await modal.waitFor({ state: 'visible', timeout: 20_000 });
    assert.equal(await modal.count(), 1, 'Expected exactly one pairing modal');

    // Verify backend emitted UI_POPUP_REQUEST & frontend ACKed RECEIVED + RENDERED
    const traceRes1 = await fetch(`${baseUrl}/api/eren/sessions/${firstSessionId}/trace`, {
      headers: { Cookie: `cosmic_session=${desktop.sessionValue}` },
    });
    const traceJson1 = await traceRes1.json();
    assert.ok(
      traceJson1.trace.some((ev) => ev.type === 'UI_POPUP_REQUEST'),
      'Backend must emit typed UI_POPUP_REQUEST event',
    );

    await desktop.page.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="text-android-pairing-code"]');
        return Boolean(el && /^EREN-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(el.textContent?.trim() || ''));
      },
      null,
      { timeout: 15_000 },
    );
    const code1 = (await desktop.page.getByTestId('text-android-pairing-code').innerText()).trim();
    assert.match(code1, /^EREN-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);

    // Verify instructions & real disconnected host/device status
    await desktop.page.getByTestId('list-android-pairing-instructions').waitFor({ state: 'visible' });
    assert.match(
      await desktop.page.getByTestId('text-android-host-status').innerText(),
      /Disconnected \(0 hosts online\)/,
    );
    assert.match(
      await desktop.page.getByTestId('text-android-device-offline').innerText(),
      /Waiting for ADB device/,
    );

    // Wait briefly for RENDERED ack to land
    await desktop.page.waitForTimeout(300);
    assert.ok(
      desktop.ackCalls.some((c) => c.stage === 'RECEIVED' && c.status === 200),
      'Frontend must ACK RECEIVED lifecycle stage',
    );
    assert.ok(
      desktop.ackCalls.some((c) => c.stage === 'RENDERED' && c.status === 200),
      'Frontend must ACK RENDERED lifecycle stage',
    );

    // 8. Retry works (including real transient backend error recovery & fresh pairing code generation)
    let failNextPair = true;
    await desktop.page.route('**/api/eren/android/hosts/pair', async (route) => {
      if (failNextPair) {
        failNextPair = false;
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Simulated transient pairing outage' }),
        });
        return;
      }
      await route.continue();
    });

    await desktop.page.getByTestId('button-android-pairing-retry').click();
    await desktop.page.getByTestId('text-android-pairing-error').waitFor({ state: 'visible', timeout: 10_000 });
    assert.match(
      await desktop.page.getByTestId('text-android-pairing-error').innerText(),
      /Simulated transient pairing outage/,
    );

    await desktop.page.getByTestId('button-android-pairing-retry').click();
    await desktop.page.waitForFunction(
      (prev) => {
        const el = document.querySelector('[data-testid="text-android-pairing-code"]');
        const txt = el?.textContent?.trim() || '';
        return Boolean(txt && /^EREN-/.test(txt) && txt !== prev);
      },
      code1,
      { timeout: 15_000 },
    );
    await desktop.page.unroute('**/api/eren/android/hosts/pair');

    // 7. Cancel works
    await desktop.page.getByTestId('button-eren-popup-cancel').click();
    await modal.waitFor({ state: 'hidden', timeout: 15_000 });
    await waitForNoRunningComposer(desktop.page);

    // 4 & 9. Explicit Hinglish follow-up "Ui me pop-up do" + live connection & reconnection updates SAME modal
    const desktop2 = await createAuthenticatedPage(browser, baseUrl, { width: 1280, height: 800 });
    await sendErenMessage(desktop2.page, 'Explain Live Cockpit -> Android Device pairing conceptually');
    await waitForNoRunningComposer(desktop2.page);
    assert.equal(
      await desktop2.page.locator('[data-testid^="modal-eren-popup-"]').count(),
      0,
      'Conceptual explanation must not open popup yet',
    );

    await sendErenMessage(desktop2.page, 'Ui me pop-up do');
    const modal2 = desktop2.page.getByTestId('modal-eren-popup-android_device_pairing');
    await modal2.waitFor({ state: 'visible', timeout: 20_000 });
    await desktop2.page.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="text-android-pairing-code"]');
        return Boolean(el && /^EREN-/.test(el.textContent?.trim() || ''));
      },
      null,
      { timeout: 15_000 },
    );
    const liveCode = (await desktop2.page.getByTestId('text-android-pairing-code').innerText()).trim();

    // Pair & connect a real ErenAndroidDeviceHostClient over WebSocket
    const creds = await ErenAndroidDeviceHostClient.claimPairingCode({
      serverUrl: baseUrl,
      pairingCode: liveCode,
      hostName: 'E2E-Browser-Workstation',
    });
    let hostClient = new ErenAndroidDeviceHostClient(creds, { driver: createHostDriver() });
    hostClients.push(hostClient);
    await hostClient.start();

    await desktop2.page.getByTestId('text-android-device-online').waitFor({ state: 'visible', timeout: 15_000 });
    assert.match(
      await desktop2.page.getByTestId('text-android-host-status').innerText(),
      /Connected \(1 host online\)/,
    );
    assert.match(
      await desktop2.page.getByTestId('text-android-device-online').innerText(),
      /Online: Pixel 8/,
    );

    // Simulate disconnect + reconnect and verify SAME modal updates smoothly without duplicating or closing
    await hostClient.stop();
    await desktop2.page.waitForFunction(
      () => {
        const st = document.querySelector('[data-testid="text-android-host-status"]')?.textContent || '';
        return /Reconnecting/i.test(st);
      },
      null,
      { timeout: 15_000 },
    );
    assert.equal(await desktop2.page.locator('[data-testid^="modal-eren-popup-"]').count(), 1);

    hostClient = new ErenAndroidDeviceHostClient(creds, { driver: createHostDriver() });
    hostClients.push(hostClient);
    await hostClient.start();
    await desktop2.page.getByTestId('text-android-device-online').waitFor({ state: 'visible', timeout: 15_000 });
    assert.equal(await desktop2.page.locator('[data-testid^="modal-eren-popup-"]').count(), 1);

    // Complete pairing via Submit button inside same modal
    await desktop2.page.getByTestId('button-eren-popup-submit').click();
    await modal2.waitFor({ state: 'hidden', timeout: 15_000 });
    await waitForNoRunningComposer(desktop2.page);
    await hostClient.stop();

    // =========================================================================
    // MOBILE VIEWPORT (390x844)
    // =========================================================================
    const mobile = await createAuthenticatedPage(browser, baseUrl, { width: 390, height: 844 });

    await sendErenMessage(mobile.page, 'Hello Eren');
    await waitForNoRunningComposer(mobile.page);
    assert.equal(await mobile.page.locator('[data-testid^="modal-eren-popup-"]').count(), 0);

    await sendErenMessage(mobile.page, 'Open Android Device pairing popup');
    const mobileModal = mobile.page.getByTestId('modal-eren-popup-android_device_pairing');
    await mobileModal.waitFor({ state: 'visible', timeout: 20_000 });
    await mobile.page.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="text-android-pairing-code"]');
        return Boolean(el && /^EREN-/.test(el.textContent?.trim() || ''));
      },
      null,
      { timeout: 15_000 },
    );

    // Verify no horizontal overflow and buttons reachable in mobile viewport
    const mobileLayout = await mobile.page.evaluate(() => {
      const dialog = document.querySelector('[data-testid="modal-eren-popup-android_device_pairing"] > div');
      const rect = dialog?.getBoundingClientRect();
      return {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        dialogHeight: rect?.height ?? 0,
        innerHeight: window.innerHeight,
      };
    });
    assert.ok(
      mobileLayout.scrollWidth <= mobileLayout.innerWidth + 2,
      `Mobile horizontal overflow: ${mobileLayout.scrollWidth} > ${mobileLayout.innerWidth}`,
    );
    assert.ok(
      mobileLayout.dialogHeight <= mobileLayout.innerHeight,
      `Mobile modal overflows viewport height: ${mobileLayout.dialogHeight} > ${mobileLayout.innerHeight}`,
    );

    await mobile.page.getByTestId('button-android-pairing-retry').click();
    await mobile.page.waitForFunction(
      () => Boolean(document.querySelector('[data-testid="text-android-pairing-code"]')?.textContent?.trim()),
      null,
      { timeout: 15_000 },
    );
    await mobile.page.getByTestId('button-eren-popup-cancel').click();
    await mobileModal.waitFor({ state: 'hidden', timeout: 15_000 });

    assert.deepEqual(
      [...desktop.pageErrors, ...desktop2.pageErrors, ...mobile.pageErrors],
      [],
      'Expected zero browser runtime errors across all viewports',
    );

    console.log(
      JSON.stringify(
        {
          ok: true,
          viewports: ['1280x800', '390x844'],
          scenariosPassed: 10,
          greetingPopupCount: 0,
          desktopRetryRecovered: true,
          desktopCancelWorks: true,
          hinglishFollowUpInferred: true,
          liveWebSocketHostReconnectUpdatedSameModal: true,
          mobileNoOverflow: true,
        },
        null,
        2,
      ),
    );
  } finally {
    for (const c of hostClients) {
      await c?.stop?.().catch(() => {});
    }
    await browser?.close();
    await new Promise((resolve) => server.close(resolve));
    restoreFetch();
    rmSync(tmpDataDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
