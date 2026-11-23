import assert from "node:assert/strict";
import crypto from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";
import { chromium } from "playwright-core";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const cosmicDir = path.resolve(__dirname, "..");
const repoRoot = path.resolve(cosmicDir, "../..");
const apiServerDir = path.resolve(repoRoot, "artifacts/api-server");

const CHROMIUM_CANDIDATES = [
  process.env.CHROMIUM_BIN,
  "/ms-playwright/chromium_headless_shell-1247/chrome-headless-shell-linux64/chrome-headless-shell",
  "/repl/tools/bin/chromium",
].filter(Boolean);

const CHROMIUM_PATH = CHROMIUM_CANDIDATES.find((p) => existsSync(p));
if (!CHROMIUM_PATH) {
  throw new Error(
    `Could not locate Chromium binary. Checked: ${CHROMIUM_CANDIDATES.join(", ")}`,
  );
}

async function buildApiAppBundle() {
  const outFile = path.resolve(
    apiServerDir,
    "test-dist/mobile-autonomy-p4-app.mjs",
  );
  await mkdir(path.dirname(outFile), { recursive: true });
  await esbuild({
    entryPoints: [path.resolve(apiServerDir, "src/app.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile: outFile,
    external: [
      "pino",
      "pino-pretty",
      "pg",
      "pg-native",
      "express",
      "playwright-core",
      "bcryptjs",
      "pino-http",
      "cors",
      "cookie-parser",
      "typescript",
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

async function assertLayoutAndTouchTargets(page, label) {
  const layout = await page.evaluate(() => {
    const scrollWidth = document.documentElement.scrollWidth;
    const innerWidth = window.innerWidth;
    const interactiveButtons = Array.from(
      document.querySelectorAll(".ma-page button, .ma-page select, .ma-page input[type='text']"),
    ).filter((el) => {
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return (
        style.display !== "none" &&
        style.visibility !== "hidden" &&
        rect.width > 0 &&
        rect.height > 0
      );
    });
    const smallTargets = interactiveButtons
      .map((el) => {
        const rect = el.getBoundingClientRect();
        return {
          testId: el.getAttribute("data-testid") || el.tagName,
          height: Math.round(rect.height),
          width: Math.round(rect.width),
        };
      })
      .filter((t) => t.height < 40); // Check touch height constraint carefully on mobile
    return {
      scrollWidth,
      innerWidth,
      overflowPx: scrollWidth - innerWidth,
      interactiveCount: interactiveButtons.length,
      smallTargets,
    };
  });

  assert.ok(
    layout.overflowPx <= 2,
    `${label}: horizontal overflow detected (scrollWidth=${layout.scrollWidth} > innerWidth=${layout.innerWidth})`,
  );
  if (layout.innerWidth <= 480) {
    const mobileSmall = await page.evaluate(() => {
      return Array.from(document.querySelectorAll(".ma-page button"))
        .filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        })
        .map((el) => ({
          id: el.getAttribute("data-testid") || el.textContent?.trim(),
          h: Math.round(el.getBoundingClientRect().height),
        }))
        .filter((b) => b.h < 44);
    });
    assert.deepEqual(
      mobileSmall,
      [],
      `${label}: mobile touch buttons below 44px: ${JSON.stringify(mobileSmall)}`,
    );
  }
}

async function main() {
  const builtIndex = path.resolve(cosmicDir, "dist/public/index.html");
  if (!existsSync(builtIndex)) {
    throw new Error(
      `Expected built frontend at ${builtIndex}. Run npm --prefix artifacts/cosmic-agent run build first.`,
    );
  }

  const tmpDataDir = mkdtempSync(path.join(os.tmpdir(), "cosmic-p4-ui-"));
  process.env.NODE_TEST_CONTEXT = "1";
  process.env.NODE_ENV = "production";
  process.env.KEY_VAULT_MASTER_KEY = crypto.randomBytes(32).toString("base64");
  process.env.KEY_VAULT_FINGERPRINT_KEY = crypto
    .randomBytes(32)
    .toString("base64");
  process.env.SESSION_SECRET = crypto.randomBytes(32).toString("hex");
  process.env.ALLOW_PLATFORM_KEYS = "true";
  process.env.COSMIC_DATA_DIR = tmpDataDir;

  const appBundlePath = await buildApiAppBundle();
  const { default: app } = await import(appBundlePath);

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  let browser;
  try {
    const regRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: baseUrl },
      body: JSON.stringify({
        email: `p4-ui-${crypto.randomUUID().slice(0, 8)}@example.invalid`,
        password: "BrowserPhase4Password!2026",
      }),
    });
    assert.equal(regRes.status, 201);
    const setCookie = regRes.headers.get("set-cookie");
    assert.ok(setCookie, "Missing cosmic_session cookie");
    const sessionValue = setCookie.slice("cosmic_session=".length).split(";", 1)[0];

    browser = await chromium.launch({
      headless: true,
      executablePath: CHROMIUM_PATH,
      args: ["--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage"],
    });

    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    await context.addCookies([
      {
        name: "cosmic_session",
        value: sessionValue,
        url: baseUrl,
        httpOnly: true,
        sameSite: "Lax",
      },
    ]);

    const page = await context.newPage();
    const pageErrors = [];
    const consoleErrors = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    // IMPORTANT: Never use networkidle when SSE event streams stay open; use domcontentloaded + explicit selector
    await page.goto(`${baseUrl}/mobile-autonomy`, {
      waitUntil: "domcontentloaded",
    });
    await page
      .getByTestId("page-mobile-autonomy")
      .waitFor({ state: "visible", timeout: 15_000 });
    await page
      .getByTestId("select-run-mode")
      .waitFor({ state: "visible", timeout: 10_000 });

    // Desktop layout check
    await assertLayoutAndTouchTargets(page, "Desktop 1440x900 initial");

    // Mobile 390x844 check (overflow + >=44px touch targets)
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(150);
    await assertLayoutAndTouchTargets(page, "Mobile 390x844 initial");

    // Create Phase 4 Autonomous Workflow with gated high-risk publish action in mobile viewport!
    await page.getByTestId("select-run-mode").selectOption("workflow");
    await page.getByTestId("select-workflow-domain").selectOption("content_creation");
    await page
      .getByTestId("input-task-goal")
      .fill("Draft and publish Phase 4 UI E2E release update");
    await page.getByTestId("checkbox-workflow-gated-action").check();

    await page.getByTestId("button-launch-task").click();

    // Verify Workflow DAG Panel & Step Timeline render
    await page
      .getByTestId("workflow-dag-panel")
      .waitFor({ state: "visible", timeout: 15_000 });
    await page
      .getByTestId("workflow-dag-steps")
      .waitFor({ state: "visible", timeout: 10_000 });

    // Verify Explicit Parameter-Bound Approval Card + SHA-256 paramsHash + canonical params render
    await page
      .getByTestId("card-pending-approval")
      .waitFor({ state: "visible", timeout: 10_000 });
    const paramsHashText = await page
      .getByTestId("approval-params-hash")
      .innerText();
    assert.ok(
      paramsHashText.trim().length >= 16,
      `Expected SHA-256 paramsHash in approval card, got: ${paramsHashText}`,
    );
    const boundParamsText = await page
      .getByTestId("approval-bound-params")
      .innerText();
    assert.match(boundParamsText, /Draft and publish Phase 4 UI E2E release update/);

    await assertLayoutAndTouchTargets(page, "Mobile 390x844 approval gate");

    // Approve & execute remaining gated workflow step
    await page.getByTestId("button-approve-task").click();

    // Wait for Structured Evidence & Verification Report + Approval Audit to update & render
    await page
      .getByTestId("structured-evidence-report")
      .waitFor({ state: "visible", timeout: 15_000 });
    await page
      .getByTestId("approval-audit-panel")
      .waitFor({ state: "visible", timeout: 10_000 });

    const reportText = await page
      .getByTestId("structured-evidence-report")
      .innerText();
    assert.match(reportText, /VERIFIED|FIXTURE|REAL/);

    // Switch back to Desktop 1440x900 and verify report & tabs cleanly
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(150);
    await assertLayoutAndTouchTargets(page, "Desktop 1440x900 completed");

    assert.deepEqual(
      pageErrors,
      [],
      `Unexpected uncaught page errors: ${pageErrors.join("; ")}`,
    );
    assert.deepEqual(
      consoleErrors,
      [],
      `Unexpected browser console errors: ${consoleErrors.join("; ")}`,
    );

    console.log(
      JSON.stringify(
        {
          ok: true,
          route: "/mobile-autonomy",
          viewportsVerified: ["390x844", "1440x900"],
          workflowDagRendered: true,
          parameterBoundApprovalVerified: true,
          structuredEvidenceReportRendered: true,
          pageErrors: pageErrors.length,
          consoleErrors: consoleErrors.length,
        },
        null,
        2,
      ),
    );
  } finally {
    await browser?.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    rmSync(tmpDataDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
