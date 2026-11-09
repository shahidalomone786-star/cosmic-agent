import { fileURLToPath } from "node:url";
import path from "node:path";
import process from "node:process";
import { startAuthenticatedBrowserSession } from "./helpers/authenticated-browser.mjs";

const baseUrl = (process.env.COSMIC_SMOKE_URL ?? "http://127.0.0.1:80").replace(/\/$/, "");
const screenshotPath = path.resolve(process.env.COSMIC_AUTH_SCREENSHOT_PATH
  ?? fileURLToPath(new URL("../screenshots/authenticated-control-center.png", import.meta.url)));

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function evaluate(client, expression) {
  const result = await client.command("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? "Browser evaluation failed.");
  return result.result?.value;
}

async function main() {
  const browser = await startAuthenticatedBrowserSession({
    baseUrl,
    targetUrl: baseUrl,
    width: 390,
    height: 844,
    mobile: true,
  });
  const { client } = browser;
  try {
    await sleep(2_000);
    const initialText = await evaluate(client, "document.body.innerText");
    if (!initialText.includes("Cosmic Agent")) throw new Error("Authenticated app shell did not render.");
    const settingsButton = await evaluate(client, "document.querySelector('[aria-label=\"Open settings\"]') !== null");
    if (!settingsButton) throw new Error("Authenticated account settings control did not render.");
    await evaluate(client, "document.querySelector('[aria-label=\"Open settings\"]').click()");
    await sleep(1_500);

    const text = await evaluate(client, "document.body.innerText");
    for (const category of ["DEVELOPMENT", "SOURCE CONTROL", "DATA & INTEGRATIONS", "SECURITY", "ACCOUNT"]) {
      if (!text.includes(category)) throw new Error(`Control Center category missing: ${category}.`);
    }
    if (!text.includes("DISABLED — INTENTIONALLY RESTRICTED")) {
      throw new Error("Control Center disabled-module reason text is missing.");
    }
    const drawerState = await evaluate(client, `(() => {
      const drawer = document.querySelector('.control-center');
      const backdrop = document.querySelector('.settings-overlay');
      if (!drawer || !backdrop) return { ok: false, reason: 'drawer or backdrop missing' };
      const drawerRect = drawer.getBoundingClientRect();
      const backdropRect = backdrop.getBoundingClientRect();
      const drawerStyle = getComputedStyle(drawer);
      const backdropStyle = getComputedStyle(backdrop);
      const topLayer = document.elementFromPoint(5, 5);
      const mainStyle = getComputedStyle(document.querySelector('.control-center-main'));
      return {
        ok: drawerRect.width >= window.innerWidth && drawerRect.height >= window.innerHeight
          && backdropRect.width >= window.innerWidth && backdropRect.height >= window.innerHeight
          && drawerStyle.position === 'fixed'
          && Number(drawerStyle.zIndex) > Number(backdropStyle.zIndex)
          && backdropStyle.backdropFilter !== 'none'
          && document.body.style.overflow === 'hidden'
          && (topLayer === drawer || drawer.contains(topLayer))
          && drawerStyle.overflow === 'hidden'
          && mainStyle.overflowY === 'auto',
        drawerWidth: drawerRect.width,
        drawerHeight: drawerRect.height,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        drawerZ: drawerStyle.zIndex,
        backdropZ: backdropStyle.zIndex,
        topLayer: topLayer?.className ?? topLayer?.tagName,
        bodyOverflow: document.body.style.overflow,
        mainOverflow: mainStyle.overflowY,
      };
    })()`);
    if (!drawerState.ok) throw new Error(`Control Center modal layering failed: ${JSON.stringify(drawerState)}.`);
    const savedScreenshot = await browser.captureScreenshot(screenshotPath);
    await evaluate(client, "document.querySelector('[aria-label=\"Close Control Center\"]').click()");
    await sleep(400);
    const closedState = await evaluate(client, `({
      drawer: Boolean(document.querySelector('.control-center')),
      backdrop: Boolean(document.querySelector('.settings-overlay')),
      bodyOverflow: document.body.style.overflow,
    })`);
    if (closedState.drawer || closedState.backdrop || closedState.bodyOverflow) {
      throw new Error(`Control Center did not fully close and restore page interaction: ${JSON.stringify(closedState)}.`);
    }
    const errors = client.events.filter((event) => event.method === "Runtime.consoleAPICalled" && event.params?.type === "error");
    const exceptions = client.events.filter((event) => event.method === "Runtime.exceptionThrown");
    if (errors.length || exceptions.length) {
      throw new Error(`Browser console errors detected (${errors.length} console errors, ${exceptions.length} exceptions).`);
    }
    console.log(`Control Center authenticated smoke passed; screenshot saved to ${savedScreenshot}.`);
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});