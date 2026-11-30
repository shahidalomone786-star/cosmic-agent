import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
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

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function makeTestPng(width, height, rgba = [37, 99, 235, 255]) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0;
    for (let x = 0; x < width; x += 1) {
      const px = rowStart + 1 + x * 4;
      raw[px] = rgba[0];
      raw[px + 1] = rgba[1];
      raw[px + 2] = rgba[2];
      raw[px + 3] = rgba[3];
    }
  }
  const idat = deflateSync(raw);
  return Buffer.concat([
    signature,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', idat),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function makeLargeNoisyPng(width, height) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height);
  let seed = 0x9e3779b9;
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0;
    for (let x = 0; x < width; x += 1) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      const px = rowStart + 1 + x * 4;
      raw[px] = seed & 0xff;
      raw[px + 1] = (seed >>> 8) & 0xff;
      raw[px + 2] = (seed >>> 16) & 0xff;
      raw[px + 3] = 255;
    }
  }
  const idat = deflateSync(raw, { level: 0 });
  return Buffer.concat([
    signature,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', idat),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const PNG_BLUE = makeTestPng(64, 48, [37, 99, 235, 255]);
const PNG_EMERALD = makeTestPng(64, 48, [16, 185, 129, 255]);
const PNG_AMBER = makeTestPng(64, 48, [245, 158, 11, 255]);
const PNG_SLATE = makeTestPng(64, 48, [51, 65, 85, 255]);
const PNG_BROKEN_LARGE = makeLargeNoisyPng(320, 240);

async function buildBundles() {
  const outDir = path.resolve(apiServerDir, 'test-dist');
  await mkdir(outDir, { recursive: true });
  const appOut = path.resolve(outDir, 'eren-interactive-popups-app.mjs');
  const workspaceOut = path.resolve(outDir, 'eren-interactive-popups-workspace.mjs');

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
      entryPoints: [path.resolve(apiServerDir, 'src/workspace/local-workspace.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      outfile: workspaceOut,
      external: commonExternal,
      banner,
    }),
  ]);
  return { appOut, workspaceOut };
}

function makeGeminiResponse(parts) {
  return new Response(
    JSON.stringify({
      candidates: [
        {
          content: {
            role: 'model',
            parts,
          },
          finishReason: 'STOP',
        },
      ],
      usageMetadata: {
        promptTokenCount: 120,
        cachedContentTokenCount: 0,
        candidatesTokenCount: 28,
        totalTokenCount: 148,
      },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

function getLatestUserText(contents) {
  for (let i = contents.length - 1; i >= 0; i -= 1) {
    const turn = contents[i];
    if (turn?.role !== 'user' || !Array.isArray(turn.parts)) continue;
    const text = turn.parts
      .map((p) => (typeof p?.text === 'string' ? p.text : ''))
      .filter(Boolean)
      .join('\n')
      .trim();
    if (text) return text;
  }
  return '';
}

function getFunctionResponsesInLatestBatch(contents) {
  const results = [];
  for (let i = contents.length - 1; i >= 0; i -= 1) {
    const turn = contents[i];
    if (!Array.isArray(turn?.parts)) continue;
    for (const part of turn.parts) {
      if (part?.functionResponse) {
        results.push(part.functionResponse);
      }
    }
    if (turn?.role === 'user' && turn.parts.some((p) => typeof p?.text === 'string' && p.text.trim())) {
      break;
    }
  }
  return results;
}

function detectActiveE2EMarker(prompt) {
  const markers = [
    'E2E_QUESTION_OTHER',
    'E2E_QUESTION_SKIP',
    'E2E_REPEAT_THEN_NEW',
    'E2E_VISUAL_RELOAD',
    'E2E_VISUAL_SUBMIT',
    'E2E_MOBILE_QUESTION',
  ];
  let best = null;
  let bestIdx = -1;
  for (const m of markers) {
    const idx = prompt.lastIndexOf(m);
    if (idx > bestIdx) {
      bestIdx = idx;
      best = m;
    }
  }
  return best;
}

function installInteractivePopupGeminiFetch() {
  const originalFetch = globalThis.fetch.bind(globalThis);
  const seenTurns = [];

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
        const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
        const contents = Array.isArray(body.contents) ? body.contents : [];
        const latestPrompt = getLatestUserText(contents);
        const fnResponses = getFunctionResponsesInLatestBatch(contents);
        const activeMarker = detectActiveE2EMarker(latestPrompt);
        seenTurns.push({
          latestPrompt,
          activeMarker,
          fnResponseCount: fnResponses.length,
        });

        // 1. Ordinary greeting -> zero popups
        if (!activeMarker && /hello eren\b/i.test(latestPrompt)) {
          return makeGeminiResponse([
            { text: 'Hello! Tell me what you would like to build and we can get started.' },
          ]);
        }

        // 2. Question Popup with 5 options, omitted explanation, and "Other"
        if (activeMarker === 'E2E_QUESTION_OTHER') {
          const qResp = fnResponses.find((r) => r.name === 'question_popup');
          if (!qResp) {
            return makeGeminiResponse([
              {
                functionCall: {
                  name: 'question_popup',
                  args: {
                    request_id: `q-other-${crypto.randomUUID().slice(0, 8)}`,
                    question: 'Which data stack should the SaaS dashboard target?',
                    options: [
                      { id: 'opt-1', label: 'PostgreSQL + Drizzle', value: 'postgres_drizzle' },
                      { id: 'opt-2', label: 'MySQL + Prisma', value: 'mysql_prisma' },
                      { id: 'opt-3', label: 'SQLite + Kysely', value: 'sqlite_kysely' },
                      { id: 'opt-4', label: 'MongoDB + Mongoose', value: 'mongodb_mongoose' },
                      { id: 'opt-5', label: 'CockroachDB + TypeORM', value: 'cockroach_typeorm' },
                    ],
                    allow_other: true,
                    allow_skip: true,
                    selection_mode: 'single',
                  },
                },
              },
            ]);
          }
          const resObj = qResp.response ?? {};
          return makeGeminiResponse([
            {
              text: `Question resolved (${resObj.status}): target stack is ${resObj.other_text || resObj.selected_value || resObj.selected_option_id}.`,
            },
          ]);
        }

        // 3. Question Popup with Skip
        if (activeMarker === 'E2E_QUESTION_SKIP') {
          const qResp = fnResponses.find((r) => r.name === 'question_popup');
          if (!qResp) {
            return makeGeminiResponse([
              {
                functionCall: {
                  name: 'question_popup',
                  args: {
                    request_id: `q-skip-${crypto.randomUUID().slice(0, 8)}`,
                    question: 'Which telemetry sink should be enabled?',
                    explanation: 'Optional metrics exporter for production logs.',
                    options: [
                      { id: 'otel', label: 'OpenTelemetry OTLP', value: 'otel' },
                      { id: 'prom', label: 'Prometheus', value: 'prometheus' },
                      { id: 'datadog', label: 'Datadog Agent', value: 'datadog' },
                      { id: 'stdout', label: 'Structured Stdout JSON', value: 'stdout' },
                    ],
                    allow_other: false,
                    allow_skip: true,
                    selection_mode: 'single',
                  },
                },
              },
            ]);
          }
          return makeGeminiResponse([
            {
              text: `Telemetry decision status=${qResp.response?.status}; proceeding with default structured logging.`,
            },
          ]);
        }

        // 4. Attempt repeating skipped popup -> backend blocks it -> then ask a genuinely NEW question
        if (activeMarker === 'E2E_REPEAT_THEN_NEW') {
          const dupBlocked = fnResponses.some(
            (r) => r.name === 'question_popup' && r.response?.code === 'popup_previously_dismissed',
          );
          const acceptedResp = fnResponses.find(
            (r) => r.name === 'question_popup' && r.response?.status === 'submitted',
          );
          if (acceptedResp) {
            return makeGeminiResponse([
              {
                text: `Deployment region confirmed: ${acceptedResp.response?.selected_value} (${acceptedResp.response?.selected_option_id}).`,
              },
            ]);
          }
          if (!dupBlocked) {
            return makeGeminiResponse([
              {
                functionCall: {
                  name: 'question_popup',
                  args: {
                    request_id: `q-dup-${crypto.randomUUID().slice(0, 8)}`,
                    question: 'Which telemetry sink should be enabled?',
                    options: [
                      { id: 'otel', label: 'OpenTelemetry OTLP', value: 'otel' },
                      { id: 'prom', label: 'Prometheus', value: 'prometheus' },
                      { id: 'datadog', label: 'Datadog Agent', value: 'datadog' },
                      { id: 'stdout', label: 'Structured Stdout JSON', value: 'stdout' },
                    ],
                  },
                },
              },
            ]);
          }
          return makeGeminiResponse([
            {
              functionCall: {
                name: 'question_popup',
                args: {
                  request_id: `q-region-${crypto.randomUUID().slice(0, 8)}`,
                  question: 'Choose primary deployment region',
                  explanation: 'Select the region closest to your customers.',
                  options: [
                    { id: 'us-east', label: 'US East (Virginia)', value: 'us_east' },
                    { id: 'eu-west', label: 'EU West (Dublin)', value: 'eu_west' },
                    { id: 'ap-south', label: 'Asia Pacific (Mumbai)', value: 'ap_south' },
                    { id: 'ap-northeast', label: 'Asia Pacific (Tokyo)', value: 'ap_northeast' },
                  ],
                  allow_other: false,
                  allow_skip: true,
                  selection_mode: 'single',
                },
              },
            },
          ]);
        }

        // 5. Visual Demo Popup (5 previews: real PNGs + HTML preview + simulated broken browser image)
        if (activeMarker === 'E2E_VISUAL_RELOAD' || activeMarker === 'E2E_VISUAL_SUBMIT') {
          const vResp = fnResponses.find((r) => r.name === 'visual_demo_popup');
          if (!vResp) {
            const isReloadFlow = activeMarker === 'E2E_VISUAL_RELOAD';
            return makeGeminiResponse([
              {
                functionCall: {
                  name: 'visual_demo_popup',
                  args: {
                    request_id: `v-${isReloadFlow ? 'reload' : 'final'}-${crypto.randomUUID().slice(0, 8)}`,
                    title: isReloadFlow
                      ? 'Choose hero layout prototype (v1)'
                      : 'Choose final color & hero direction (v2)',
                    description: 'Compare 5 visual previews before generating components.',
                    previews: [
                      {
                        id: 'preview-cobalt',
                        title: 'Cobalt Command Hero',
                        description: 'Deep cobalt gradient header with dual action buttons.',
                        screenshot_base64: PNG_BLUE.toString('base64'),
                      },
                      {
                        id: 'preview-emerald',
                        title: 'Emerald Metrics Split',
                        description: 'Split workspace hero with live emerald telemetry card.',
                        screenshot_base64: PNG_EMERALD.toString('base64'),
                      },
                      {
                        id: 'preview-amber',
                        title: 'Warm Amber Editorial',
                        description: 'Editorial serif layout with amber highlight rule.',
                        screenshot_base64: PNG_AMBER.toString('base64'),
                      },
                      {
                        id: 'preview-html',
                        title: 'Interactive Split Shell',
                        description: 'Clean split navigation shell rendered with crisp CSS.',
                        html_preview: {
                          html: '<div class="shell"><header>Workspace Nav</header><main><button>Launch Build</button></main></div>',
                          css: '.shell{background:#0f172a;color:#f8fafc;padding:12px;border-radius:8px}button{background:#2563eb;color:#fff;border:0;padding:6px 10px;border-radius:6px}',
                        },
                      },
                      {
                        id: 'broken-card',
                        title: 'Slate Minimal Hero',
                        description: 'Minimal slate header preview for edge resilience verification.',
                        ...(isReloadFlow
                          ? { asset_ref: 'assets/broken-hero.png' }
                          : { screenshot_base64: PNG_SLATE.toString('base64') }),
                      },
                    ],
                  },
                },
              },
            ]);
          }
          return makeGeminiResponse([
            {
              text: `Visual demo ${vResp.response?.status}: selected_preview_id=${vResp.response?.selected_preview_id ?? 'none'}.`,
            },
          ]);
        }

        // 6. Mobile Question + Visual Demo triggers
        if (activeMarker === 'E2E_MOBILE_QUESTION') {
          const qResp = fnResponses.find((r) => r.name === 'question_popup');
          if (!qResp) {
            return makeGeminiResponse([
              {
                functionCall: {
                  name: 'question_popup',
                  args: {
                    request_id: `q-mob-${crypto.randomUUID().slice(0, 8)}`,
                    question: 'Select mobile navigation architecture',
                    explanation: 'Choose the primary thumb-zone navigation layout.',
                    options: [
                      { id: 'bottom-tabs', label: 'Bottom 4-Tab Bar', value: 'bottom_tabs' },
                      { id: 'drawer', label: 'Slide-Out Drawer', value: 'drawer' },
                      { id: 'segmented', label: 'Top Segmented Switcher', value: 'segmented' },
                      { id: 'fab-hub', label: 'Floating Action Hub', value: 'fab_hub' },
                      { id: 'rail', label: 'Compact Edge Rail', value: 'rail' },
                    ],
                    allow_other: true,
                    allow_skip: true,
                    selection_mode: 'single',
                  },
                },
              },
            ]);
          }
          return makeGeminiResponse([
            {
              text: `Mobile navigation confirmed: ${qResp.response?.selected_value}.`,
            },
          ]);
        }

        return makeGeminiResponse([
          { text: 'Fixture Gemini response: completed cleanly.' },
        ]);
      }
    }

    throw new Error(`Unexpected outbound request in E2E test: ${urlStr}`);
  };

  return {
    seenTurns,
    restore: () => {
      globalThis.fetch = originalFetch;
    },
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

async function createAuthenticatedPage(browser, baseUrl, viewport, ensureWorkspaceFn) {
  const regRes = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({
      email: `e2e-ipopup-${crypto.randomUUID().slice(0, 8)}@example.invalid`,
      password: 'InteractivePopupE2E!2026',
    }),
  });
  assert.equal(regRes.status, 201, `Expected 201 on register, got ${regRes.status}`);
  const regJson = await regRes.json();
  const userId = regJson?.user?.id;
  assert.ok(userId, 'Missing registered user id');
  if (ensureWorkspaceFn) {
    const wsDir = await ensureWorkspaceFn(userId, 'default');
    const { writeFile } = await import('node:fs/promises');
    await mkdir(path.join(wsDir, 'assets'), { recursive: true });
    await writeFile(path.join(wsDir, 'assets/broken-hero.png'), PNG_BROKEN_LARGE);
  }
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
  const popupResolveCount = { count: 0 };

  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('response', (res) => {
    if (res.url().includes('/popup-resolve') && res.request().method() === 'POST') {
      popupResolveCount.count += 1;
    }
  });

  // Intentionally fail broken-hero.png asset fetch inside browser to verify UI error handling
  await page.route('**/file/raw**', async (route) => {
    const reqUrl = route.request().url();
    if (reqUrl.includes('broken-hero.png')) {
      await route.abort('failed');
      return;
    }
    await route.continue();
  });

  await page.goto(baseUrl, { waitUntil: 'networkidle' });
  await page.evaluate((token) => {
    window.localStorage.setItem('cosmic_session_token', token);
  }, sessionValue);

  return { context, page, pageErrors, popupResolveCount, sessionValue };
}

async function main() {
  const builtIndex = path.resolve(cosmicDir, 'dist/public/index.html');
  if (!existsSync(builtIndex)) {
    throw new Error(`Expected built frontend at ${builtIndex}. Run npm --prefix artifacts/cosmic-agent run build first.`);
  }

  const tmpDataDir = mkdtempSync(path.join(os.tmpdir(), 'cosmic-e2e-ipopup-'));
  process.env.NODE_TEST_CONTEXT = '1';
  process.env.NODE_ENV = 'production';
  process.env.KEY_VAULT_MASTER_KEY = MASTER_KEY_B64;
  process.env.KEY_VAULT_FINGERPRINT_KEY = FINGERPRINT_KEY_B64;
  process.env.SESSION_SECRET = SESSION_SECRET;
  process.env.ALLOW_PLATFORM_KEYS = 'true';
  process.env.GEMINI_API_KEY = 'AIzaSyMockPlatformKeyInteractivePopupE2E';
  process.env.COSMIC_DATA_DIR = tmpDataDir;

  const geminiMock = installInteractivePopupGeminiFetch();
  const { appOut, workspaceOut } = await buildBundles();
  const { default: app } = await import(appOut);
  const { ensureWorkspace } = await import(workspaceOut);

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      executablePath: CHROMIUM_PATH,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
    });

    // =========================================================================
    // 1. DESKTOP VIEWPORT (1280x800)
    // =========================================================================
    const desktop = await createAuthenticatedPage(browser, baseUrl, { width: 1280, height: 800 }, ensureWorkspace);

    // A. Greeting NEVER opens a popup
    await sendErenMessage(desktop.page, 'Hello Eren');
    await waitForNoRunningComposer(desktop.page);
    assert.equal(
      await desktop.page.locator('[data-testid^="modal-eren-popup-"]').count(),
      0,
      'Greeting must never open a popup',
    );

    // B. Question Popup with 5 options, omitted optional explanation, keyboard nav, Other text, and resume
    await sendErenMessage(desktop.page, 'E2E_QUESTION_OTHER Build a new dashboard for my SaaS');
    const qModal = desktop.page.getByTestId('modal-eren-popup-question_popup');
    await qModal.waitFor({ state: 'visible', timeout: 20_000 });

    // Optional explanation was omitted -> no description node & no aria-describedby
    assert.equal(
      await qModal.getAttribute('aria-describedby'),
      null,
      'Omitted explanation should omit aria-describedby',
    );
    assert.equal(
      await desktop.page.locator('#eren-popup-description').count(),
      0,
      'Omitted explanation should not render empty description paragraph',
    );

    // Verify 5 options + Other + Skip rendered, and Submit starts disabled
    const optionsList = desktop.page.getByTestId('list-eren-question-options');
    await optionsList.waitFor({ state: 'visible' });
    for (let i = 1; i <= 5; i += 1) {
      await desktop.page.getByTestId(`option-question-opt-${i}`).waitFor({ state: 'visible' });
    }
    assert.equal(
      await desktop.page.getByTestId('button-eren-popup-submit').isDisabled(),
      true,
      'Submit must start disabled until a selection is made',
    );

    // Keyboard navigation: focus opt-1, press ArrowDown -> opt-2 gets aria-checked="true"
    const opt1 = desktop.page.getByTestId('option-question-opt-1');
    await opt1.focus();
    await desktop.page.keyboard.press('ArrowDown');
    assert.equal(
      await desktop.page.getByTestId('option-question-opt-2').getAttribute('aria-checked'),
      'true',
      'ArrowDown should move selection to option 2',
    );
    assert.equal(
      await desktop.page.getByTestId('button-eren-popup-submit').isDisabled(),
      false,
      'Submit should enable after selecting an option',
    );

    // Pick "Other" custom answer and type custom text
    await desktop.page.getByTestId('option-question-other').click();
    assert.equal(
      await desktop.page.getByTestId('button-eren-popup-submit').isDisabled(),
      true,
      'Submit must stay disabled while Other text input is blank',
    );
    const otherInput = desktop.page.getByTestId('input-question-other-text');
    await otherInput.waitFor({ state: 'visible' });
    await otherInput.fill('Supabase + Drizzle ORM');
    assert.equal(
      await desktop.page.getByTestId('button-eren-popup-submit').isDisabled(),
      false,
    );

    await desktop.page.getByTestId('button-eren-popup-submit').click();
    await qModal.waitFor({ state: 'hidden', timeout: 15_000 });
    await waitForNoRunningComposer(desktop.page);
    await desktop.page.waitForFunction(
      () => document.body.innerText.includes('Supabase + Drizzle ORM'),
      null,
      { timeout: 15_000 },
    );

    // C. Skip flow + Repeat Guard + Genuinely NEW Sequential Question in SAME conversation
    await sendErenMessage(desktop.page, 'E2E_QUESTION_SKIP Pick a telemetry backend');
    await qModal.waitFor({ state: 'visible', timeout: 20_000 });
    // With explanation provided, aria-describedby IS present
    assert.equal(
      await qModal.getAttribute('aria-describedby'),
      'eren-popup-description',
    );
    await desktop.page.getByTestId('button-eren-popup-skip').click();
    await qModal.waitFor({ state: 'hidden', timeout: 15_000 });
    await waitForNoRunningComposer(desktop.page);

    await sendErenMessage(desktop.page, 'E2E_REPEAT_THEN_NEW Continue to deployment config');
    await qModal.waitFor({ state: 'visible', timeout: 20_000 });
    assert.match(
      await desktop.page.locator('#eren-popup-title').innerText(),
      /Choose primary deployment region/,
      'Skipped popup repeat must be suppressed and new decision question opened',
    );
    await desktop.page.getByTestId('option-question-eu-west').click();
    await desktop.page.getByTestId('button-eren-popup-submit').click();
    await qModal.waitFor({ state: 'hidden', timeout: 15_000 });
    await waitForNoRunningComposer(desktop.page);
    await desktop.page.waitForFunction(
      () => document.body.innerText.includes('eu_west'),
      null,
      { timeout: 15_000 },
    );

    // D. Visual Demo Popup (5 previews) + Page Reload Recovery + Broken Image Handling + Cancel
    await sendErenMessage(desktop.page, 'E2E_VISUAL_RELOAD Show me 5 landing page hero concepts');
    const vModal = desktop.page.getByTestId('modal-eren-popup-visual_demo_popup');
    await vModal.waitFor({ state: 'visible', timeout: 20_000 });

    // Simulate browser reconnection / full page reload while visual_demo_popup is pending
    await desktop.page.reload({ waitUntil: 'domcontentloaded' });
    await desktop.page.evaluate((token) => {
      window.localStorage.setItem('cosmic_session_token', token);
    }, desktop.sessionValue);
    await vModal.waitFor({ state: 'visible', timeout: 20_000 });

    // Confirm broken image card triggers real error UI & blocks Submit
    await desktop.page.getByTestId('error-visual-preview-broken-card').waitFor({ state: 'visible', timeout: 10_000 });
    await desktop.page.getByTestId('card-visual-preview-broken-card').click();
    assert.match(
      await desktop.page.getByTestId('text-eren-popup-error').innerText(),
      /failed to load and cannot be submitted/i,
    );
    assert.equal(
      await desktop.page.getByTestId('button-eren-popup-submit').isDisabled(),
      true,
      'Broken preview asset must not be submittable',
    );

    // Confirm valid HTML preview card has rendered sandboxed iframe and valid PNG cards loaded cleanly
    const imgDims = await desktop.page.evaluate(() => {
      const imgBlue = document.querySelector('[data-testid="img-visual-preview-preview-cobalt"]');
      const imgEmerald = document.querySelector('[data-testid="img-visual-preview-preview-emerald"]');
      const htmlIframe = document.querySelector('[data-testid="card-visual-preview-preview-html"] iframe');
      return {
        blueW: imgBlue?.naturalWidth ?? 0,
        blueH: imgBlue?.naturalHeight ?? 0,
        emeraldW: imgEmerald?.naturalWidth ?? 0,
        emeraldH: imgEmerald?.naturalHeight ?? 0,
        hasHtmlIframe: Boolean(htmlIframe && (htmlIframe.getAttribute('srcdoc') || '').includes('Workspace Nav')),
      };
    });
    assert.equal(imgDims.blueW, 64);
    assert.equal(imgDims.blueH, 48);
    assert.equal(imgDims.emeraldW, 64);
    assert.equal(imgDims.emeraldH, 48);
    assert.equal(imgDims.hasHtmlIframe, true);

    // Cancel visual popup #1 cleanly
    await desktop.page.getByTestId('button-eren-popup-cancel').click();
    await vModal.waitFor({ state: 'hidden', timeout: 15_000 });
    await waitForNoRunningComposer(desktop.page);

    // E. Sequential Visual Demo Popup #2 -> Select card -> Submit -> Reload does NOT re-execute or reopen
    const countBeforeSubmit = desktop.popupResolveCount.count;
    await sendErenMessage(desktop.page, 'E2E_VISUAL_SUBMIT Compare revised direction v2');
    await vModal.waitFor({ state: 'visible', timeout: 20_000 });
    await desktop.page.getByTestId('card-visual-preview-preview-cobalt').click();
    await desktop.page.getByTestId('badge-visual-preview-selected-preview-cobalt').waitFor({ state: 'visible' });
    await desktop.page.getByTestId('button-eren-popup-submit').click();
    await vModal.waitFor({ state: 'hidden', timeout: 15_000 });
    await waitForNoRunningComposer(desktop.page);
    await desktop.page.waitForFunction(
      () => document.body.innerText.includes('selected_preview_id=preview-cobalt'),
      null,
      { timeout: 15_000 },
    );
    assert.equal(desktop.popupResolveCount.count, countBeforeSubmit + 1);

    // Reload after submission -> no modal reopens, no duplicate popup-resolve
    await desktop.page.reload({ waitUntil: 'domcontentloaded' });
    await desktop.page.waitForTimeout(500);
    assert.equal(
      await desktop.page.locator('[data-testid^="modal-eren-popup-"]').count(),
      0,
      'Completed popup must not reopen after page reload',
    );
    assert.equal(desktop.popupResolveCount.count, countBeforeSubmit + 1);

    // =========================================================================
    // 2. MOBILE VIEWPORT (390x844)
    // =========================================================================
    const mobile = await createAuthenticatedPage(browser, baseUrl, { width: 390, height: 844 });

    // Mobile Question Popup (5 options + Other + Skip)
    await sendErenMessage(mobile.page, 'E2E_MOBILE_QUESTION Pick mobile nav style');
    const mobQModal = mobile.page.getByTestId('modal-eren-popup-question_popup');
    await mobQModal.waitFor({ state: 'visible', timeout: 20_000 });

    const mobQLayout = await mobile.page.evaluate(() => {
      const dialog = document.querySelector('[data-testid="modal-eren-popup-question_popup"] > div');
      const submitBtn = document.querySelector('[data-testid="button-eren-popup-submit"]');
      const dRect = dialog?.getBoundingClientRect();
      const sRect = submitBtn?.getBoundingClientRect();
      return {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        dialogHeight: dRect?.height ?? 0,
        innerHeight: window.innerHeight,
        submitBottom: sRect?.bottom ?? 9999,
      };
    });
    assert.ok(
      mobQLayout.scrollWidth <= mobQLayout.innerWidth + 2,
      `Mobile question popup overflowed horizontally: ${mobQLayout.scrollWidth} > ${mobQLayout.innerWidth}`,
    );
    assert.ok(
      mobQLayout.dialogHeight <= mobQLayout.innerHeight,
      `Mobile question popup exceeded viewport height: ${mobQLayout.dialogHeight} > ${mobQLayout.innerHeight}`,
    );
    assert.ok(
      mobQLayout.submitBottom <= mobQLayout.innerHeight,
      `Mobile Submit footer button is offscreen: ${mobQLayout.submitBottom} > ${mobQLayout.innerHeight}`,
    );

    await mobile.page.getByTestId('option-question-bottom-tabs').click();
    await mobile.page.getByTestId('button-eren-popup-submit').click();
    await mobQModal.waitFor({ state: 'hidden', timeout: 15_000 });
    await waitForNoRunningComposer(mobile.page);

    // Mobile Visual Demo Popup (5 preview cards)
    await sendErenMessage(mobile.page, 'E2E_VISUAL_SUBMIT Show final 5 visual themes on mobile');
    const mobVModal = mobile.page.getByTestId('modal-eren-popup-visual_demo_popup');
    await mobVModal.waitFor({ state: 'visible', timeout: 20_000 });

    const mobVLayout = await mobile.page.evaluate(() => {
      const dialog = document.querySelector('[data-testid="modal-eren-popup-visual_demo_popup"] > div');
      const submitBtn = document.querySelector('[data-testid="button-eren-popup-submit"]');
      const dRect = dialog?.getBoundingClientRect();
      const sRect = submitBtn?.getBoundingClientRect();
      return {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        dialogHeight: dRect?.height ?? 0,
        innerHeight: window.innerHeight,
        submitBottom: sRect?.bottom ?? 9999,
      };
    });
    assert.ok(
      mobVLayout.scrollWidth <= mobVLayout.innerWidth + 2,
      `Mobile visual popup overflowed horizontally: ${mobVLayout.scrollWidth} > ${mobVLayout.innerWidth}`,
    );
    assert.ok(
      mobVLayout.dialogHeight <= mobVLayout.innerHeight,
      `Mobile visual popup exceeded viewport height: ${mobVLayout.dialogHeight} > ${mobVLayout.innerHeight}`,
    );
    assert.ok(
      mobVLayout.submitBottom <= mobVLayout.innerHeight,
      `Mobile visual Submit footer button is offscreen: ${mobVLayout.submitBottom} > ${mobVLayout.innerHeight}`,
    );

    await mobile.page.getByTestId('card-visual-preview-preview-emerald').click();
    await mobile.page.getByTestId('button-eren-popup-submit').click();
    await mobVModal.waitFor({ state: 'hidden', timeout: 15_000 });
    await waitForNoRunningComposer(mobile.page);

    assert.deepEqual(
      [...desktop.pageErrors, ...mobile.pageErrors],
      [],
      'Expected zero browser runtime errors across desktop & mobile viewports',
    );

    console.log(
      JSON.stringify(
        {
          ok: true,
          mode: 'FIXTURE',
          viewports: ['1280x800', '390x844'],
          greetingPopupCount: 0,
          questionPopup5OptionsKeyboardOtherPassed: true,
          questionSkipAndRepeatSuppressionPassed: true,
          visualDemo5PreviewsBrokenCheckAndReloadPassed: true,
          sequentialPopupsNoStaleStatePassed: true,
          mobileStickyFooterWithinViewport: true,
        },
        null,
        2,
      ),
    );
  } finally {
    await browser?.close();
    await new Promise((resolve) => server.close(resolve));
    geminiMock.restore();
    rmSync(tmpDataDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
