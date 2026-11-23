import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import process from "node:process";
import { chromium } from "playwright-core";

const baseUrl = (process.env.COSMIC_SMOKE_URL ?? "http://127.0.0.1:3000").replace(/\/$/, "");

async function registerAuthenticatedCookie() {
  const email = `vf-ui-${randomUUID().slice(0, 8)}@example.invalid`;
  const password = `StrongPass-${randomUUID()}-!1`;
  const res = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: baseUrl },
    body: JSON.stringify({ email, password }),
  });
  assert.equal(res.status, 201, `Expected 201 on register, got ${res.status}`);
  const setCookie = res.headers.get("set-cookie") ?? "";
  const match = setCookie.match(/cosmic_session=([^;]+)/);
  assert.ok(match, "Expected cosmic_session cookie");
  return match[1];
}

async function run() {
  const sessionCookie = await registerAuthenticatedCookie();
  const candidates = [
    process.env.CHROMIUM_BIN,
    "/ms-playwright/chrome-headless-shell-linux64/chrome-headless-shell",
    chromium.executablePath(),
  ].filter(Boolean);
  const executablePath = candidates.find((p) => existsSync(p)) ?? chromium.executablePath();
  const browser = await chromium.launch({
    executablePath,
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });

  const consoleErrors = [];
  const apiFailures = [];

  try {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    const urlObj = new URL(baseUrl);
    await context.addCookies([
      {
        name: "cosmic_session",
        value: sessionCookie,
        domain: urlObj.hostname,
        path: "/",
        httpOnly: true,
        sameSite: "Lax",
      },
    ]);

    const page = await context.newPage();
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        const text = msg.text();
        if (!text.includes("WebSocket")) consoleErrors.push(text);
      }
    });
    page.on("pageerror", (err) => {
      consoleErrors.push(String(err));
    });
    page.on("response", (res) => {
      if (res.url().includes("/api/visual-foundry") && res.status() >= 400) {
        apiFailures.push(`${res.status()} ${res.url()}`);
      }
    });

    // 1. Land on root `/` and verify quick triggers above composer are removed while Explore dialog exposes Visual Foundry
    await page.goto(baseUrl, { waitUntil: "networkidle" });
    await page.locator(".composer-input-row .explore-trigger").waitFor({ state: "visible", timeout: 15000 });
    assert.equal(
      await page.locator(".composer-input-row .library-quick-trigger").count(),
      0,
      "Expected Skills and Visuals quick-trigger buttons to be removed from composer row",
    );
    await page.locator(".composer-input-row .explore-trigger").click();
    await page.locator('[data-testid="button-explore-visual-foundry"]').waitFor({ state: "visible", timeout: 10000 });
    await page.locator('[data-testid="button-explore-visual-foundry"]').click();

    // 2. Visual Foundry page loads on desktop dark mode
    await page.locator('[data-testid="page-visual-foundry"]').waitFor({ state: "visible", timeout: 15000 });
    await page.locator('[data-testid="vf-asset-grid"] .vf-card').first().waitFor({ state: "visible", timeout: 15000 });

    const desktopDarkOverflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    assert.ok(
      desktopDarkOverflow.scrollWidth <= desktopDarkOverflow.innerWidth + 1,
      `Desktop dark overflow: ${JSON.stringify(desktopDarkOverflow)}`,
    );

    // 3. Search Iconify + switch category Tabs
    await page.locator('[data-testid="cat-vf-icons"]').click();
    await page.locator('[data-testid="input-vf-search"]').fill("home");
    await page.locator('[data-testid="button-vf-search"]').click();
    await page.locator('[data-testid="vf-asset-grid"] .vf-card').first().waitFor({ state: "visible", timeout: 15000 });

    // 4. Open Asset Detail Drawer & run Dry-Run Install Plan
    await page.locator('[data-testid="vf-asset-grid"] .vf-card button.vf-card-preview').first().click();
    await page.locator('[data-testid="vf-detail-drawer"]').waitFor({ state: "visible", timeout: 10000 });
    await page.getByRole("button", { name: "Preview Install Plan" }).click();
    await page.locator('[data-testid="vf-plan-preview"]').waitFor({ state: "visible", timeout: 15000 });

    // Favorite & close drawer
    await page.locator('[data-testid="vf-detail-drawer"]').getByRole("button", { name: /^Favorite$/ }).click();
    await page.getByText(/Saved .* to favorites/i).waitFor({ state: "visible", timeout: 10000 });
    await page.locator('[aria-label="Close asset detail"]').click();

    // 5. Verify Favorites tab renders saved asset
    await page.locator('[data-testid="tab-vf-favorites"]').click();
    await page.locator(".vf-workspace-section .vf-grid .vf-card").first().waitFor({ state: "visible", timeout: 10000 });

    // 6. Collections tab: create user collection
    await page.locator('[data-testid="tab-vf-collections"]').click();
    await page.getByPlaceholder("e.g. Fintech Dark UI Kit").fill("Cosmic Playwright Kit");
    await page.getByRole("button", { name: /Create Collection/i }).click();
    await page.getByText("Cosmic Playwright Kit", { exact: true }).waitFor({ state: "visible", timeout: 10000 });

    // 7. Workspace & DNA tab: save Design Brief + Design DNA + Lock + upload private SVG
    await page.locator('[data-testid="tab-vf-workspace"]').click();
    await page.getByPlaceholder("e.g. Editorial Brutalist / Obsidian Glass").fill("Architectural Ocean Glass");
    await page.locator('[data-testid="button-save-design-brief"]').click();
    await page.getByText(/Saved project Design Brief/i).waitFor({ state: "visible", timeout: 10000 });

    await page.locator('[data-testid="section-design-dna"]').waitFor({ state: "visible", timeout: 10000 });
    await page.getByPlaceholder("e.g. Quiet architectural precision").fill("Calm precision obsidian telemetry");
    await page.locator('[data-testid="section-design-dna"] .vf-dna-lock-btn').first().click();
    await page.locator('[data-testid="button-save-design-dna"]').click();
    await page.getByText(/Saved Design DNA/i).waitFor({ state: "visible", timeout: 10000 });
    await page.getByText("Detected Workspace Design System", { exact: true }).waitFor({ state: "visible", timeout: 10000 });

    const svgPayload = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/></svg>',
      "utf8",
    );
    await page.locator('input[type="file"]').setInputFiles({
      name: "playwright-mark.svg",
      mimeType: "image/svg+xml",
      buffer: svgPayload,
    });
    await page.getByRole("button", { name: /Upload Private Asset/i }).click();
    await page.getByText(/Uploaded .* privately to project/i).waitFor({ state: "visible", timeout: 10000 });
    await page.locator('[data-testid="vf-asset-grid"] .vf-card').first().waitFor({ state: "visible", timeout: 10000 });

    // 8. Catalog -> Sections -> Use in Project (Open Eren) handoff
    await page.locator('[data-testid="input-vf-search"]').fill("");
    await page.locator('[data-testid="button-vf-search"]').click();
    await page.locator('[data-testid="cat-vf-sections"]').click();
    await page.locator('[data-testid="vf-card-cosmic_curated:editorial-hero-split-section"] button.vf-card-preview').waitFor({ state: "visible", timeout: 15000 });
    await page.locator('[data-testid="vf-card-cosmic_curated:editorial-hero-split-section"] button.vf-card-preview').click();
    await page.locator('[data-testid="button-vf-use-in-project"]').click();

    await page.waitForURL((url) => url.pathname === "/" && url.search.includes("mode=eren"), {
      timeout: 15000,
    });
    await page.locator(".composer-attachments-row").waitFor({ state: "visible", timeout: 15000 });

    // 9. Switch to Sky Glass light mode via real UI toggle & check Visual Foundry on desktop + mobile (390x844)
    await page.goto(`${baseUrl}/visual-foundry`, { waitUntil: "networkidle" });
    await page.locator('[data-testid="vf-asset-grid"] .vf-card').first().waitFor({ state: "visible", timeout: 15000 });
    await page.locator(".route-theme-toggle button").click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === "light", null, {
      timeout: 5000,
    });

    const desktopLightOverflow = await page.evaluate(() => ({
      theme: document.documentElement.dataset.theme,
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    assert.equal(desktopLightOverflow.theme, "light");
    assert.ok(
      desktopLightOverflow.scrollWidth <= desktopLightOverflow.innerWidth + 1,
      `Desktop light overflow: ${JSON.stringify(desktopLightOverflow)}`,
    );

    // Mobile 390x844 light & dark
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(400);
    const mobileLightOverflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    assert.ok(
      mobileLightOverflow.scrollWidth <= mobileLightOverflow.innerWidth + 1,
      `Mobile light overflow: ${JSON.stringify(mobileLightOverflow)}`,
    );

    await page.locator(".route-theme-toggle button").click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === "dark", null, {
      timeout: 5000,
    });
    await page.waitForTimeout(300);
    const mobileDarkOverflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    assert.ok(
      mobileDarkOverflow.scrollWidth <= mobileDarkOverflow.innerWidth + 1,
      `Mobile dark overflow: ${JSON.stringify(mobileDarkOverflow)}`,
    );

    assert.equal(consoleErrors.length, 0, `Console errors: ${consoleErrors.join(" | ")}`);
    assert.equal(apiFailures.length, 0, `API failures: ${apiFailures.join(" | ")}`);

    console.log(
      JSON.stringify({
        ok: true,
        desktopDarkOverflow,
        desktopLightOverflow,
        mobileLightOverflow,
        mobileDarkOverflow,
        consoleErrors: 0,
        apiFailures: 0,
      }),
    );
  } finally {
    await browser.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
