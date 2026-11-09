import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startAuthenticatedBrowserSession } from "./helpers/authenticated-browser.mjs";

const baseUrl = (process.env.COSMIC_SMOKE_URL ?? "http://127.0.0.1:80").replace(/\/$/, "");
const screenshotsDir = resolve(dirname(fileURLToPath(import.meta.url)), "../screenshots");
const suffix = `${process.pid}-${Date.now()}`;
const screenshotPhase = process.env.COSMIC_SMOKE_PHASE ?? "all";
assert(["all", "checkpoint", "final"].includes(screenshotPhase), `Unknown screenshot phase ${screenshotPhase}.`);
const antigravityScenario = process.env.COSMIC_SMOKE_ANTIGRAVITY_SCENARIO ?? "edit";
assert(["edit", "read-only"].includes(antigravityScenario), `Unknown Antigravity scenario ${antigravityScenario}.`);
const supportEntryPath = "index.html";
let supportEntryCreated = false;
const sleep = (milliseconds) => new Promise((resolveSleep) => setTimeout(resolveSleep, milliseconds));

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function authenticatedFetch(browser, endpoint, options = {}) {
  const request = JSON.stringify({ credentials: "include", ...options });
  return browser.evaluate(`fetch(${JSON.stringify(endpoint)}, ${request}).then(async (response) => ({
    status: response.status,
    body: await response.text(),
  }))`);
}

async function seedWorkspace(browser, index, createProject) {
  if (createProject) {
    const workspace = await authenticatedFetch(browser, "/api/workspace/default", {
      method: "POST",
      headers: { "content-type": "application/json" },
    });
    assert(workspace.status === 201, `Authenticated run ${index} default workspace setup failed with HTTP ${workspace.status}.`);
    const existingEntry = await authenticatedFetch(browser, `/api/workspace/default/file?path=${encodeURIComponent(supportEntryPath)}`);
    assert(existingEntry.status === 404, `Authenticated run ${index} test workspace already contains ${supportEntryPath}; refusing to overwrite it.`);
    const entry = await authenticatedFetch(browser, "/api/workspace/default/file", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        path: supportEntryPath,
        content: "<!doctype html>\n<html lang=\"en\"><head><meta charset=\"utf-8\"><title>Smoke fixture</title></head><body><main><h1>Smoke fixture</h1></main></body></html>\n",
      }),
    });
    assert(entry.status === 201, `Authenticated run ${index} could not create its temporary HTML entry point (HTTP ${entry.status}).`);
    supportEntryCreated = true;
  }
  const path = `narrative-live-smoke-${suffix}-${index}.md`;
  const file = await authenticatedFetch(browser, "/api/workspace/default/file", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path, content: "# Narrative live-run fixture\nA temporary file used only to verify authenticated agent transcripts.\n" }),
  });
  assert(file.status === 201, `Authenticated run ${index} could not create its isolated workspace fixture (HTTP ${file.status}).`);
  return path;
}

async function removeWorkspaceFixture(browser, path) {
  const response = await authenticatedFetch(browser, `/api/workspace/default/file?path=${encodeURIComponent(path)}`, {
    method: "DELETE",
  });
  assert(response.status >= 200 && response.status < 300, `Temporary authenticated smoke fixture ${path} could not be removed (HTTP ${response.status}).`);
}

async function evaluate(client, expression) {
  const result = await client.command("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description ?? `Browser evaluation failed: ${expression}`);
  }
  return result.result?.value;
}

async function waitFor(client, expression, timeout = 180_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await evaluate(client, expression)) return;
    await sleep(200);
  }
  throw new Error(`Timed out waiting for browser condition: ${expression}`);
}

async function click(client, selector) {
  await evaluate(client, `(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element) throw new Error(${JSON.stringify(`Missing ${selector}`)});
    element.click();
    return true;
  })()`);
}

async function fillComposer(client, value) {
  await evaluate(client, `(() => {
    const element = document.querySelector('textarea[aria-label="Message Cosmic Agent"]');
    if (!element) throw new Error("Message composer was not found.");
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    setter.call(element, ${JSON.stringify(value)});
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  })()`);
}

async function selectMode(client, label) {
  await click(client, ".mode-trigger");
  await waitFor(client, "Boolean(document.querySelector('.composer-mode-menu [role=\"option\"]'))", 8_000);
  await evaluate(client, `(() => {
    const option = [...document.querySelectorAll('.composer-mode-menu [role="option"]')]
      .find((element) => element.textContent?.includes(${JSON.stringify(label)}));
    if (!option) throw new Error(${JSON.stringify(`Mode not found: ${label}`)});
    option.click();
    return true;
  })()`);
  await waitFor(client, `document.querySelector('.mode-trigger')?.textContent?.includes(${JSON.stringify(label)})`, 8_000);
}

async function capture(browser, filePath) {
  return browser.captureScreenshot(filePath);
}

async function captureMidrunCheckpoint(browser, client, mode, label, prompt) {
  const deadline = Date.now() + 240_000;
  while (Date.now() < deadline) {
    const state = await evaluate(client, `(() => {
      const run = document.querySelector('.narrative-run-page.is-live');
      const status = run?.querySelector('.narrative-subline')?.textContent?.trim() ?? '';
      const assistant = document.querySelector('.message.assistant .message-content');
      const streaming = Boolean(document.querySelector('.message.assistant .generation-cursor'));
      const activeMode = ${JSON.stringify(mode)};
      const expectedPrompt = ${JSON.stringify(prompt)};
      const userMessages = activeMode === 'chat'
        ? [...document.querySelectorAll('.message.user')].map((element) => element.textContent?.trim() ?? '')
        : [...(run?.querySelectorAll('.narrative-user-bubble p') ?? [])].map((element) => element.textContent?.trim() ?? '');
      const progressText = [...(run?.querySelectorAll('.narrative-entry-beat .narrative-beat') ?? [])]
        .map((element) => element.textContent?.trim() ?? '')
        .filter(Boolean);
      const hasRunActivity = Boolean(run?.querySelector('.narrative-actions, .narrative-subagents'));
      const currentPromptVisible = userMessages.some((text) => text.includes(expectedPrompt));
      const awaitingApproval = Boolean(document.querySelector('[data-testid="change-proposal-review"]'));
      const terminal = !awaitingApproval && /\\b(finished|complete|completed|run stopped safely|proposal rejected|failed|cancelled)\\b/i.test(status);
      return {
        status,
        streaming,
        chatText: assistant?.textContent?.trim() ?? '',
        progressText,
        hasRunActivity,
        currentPromptVisible,
        awaitingApproval,
        terminal,
      };
    })()`);
    const isMidrun = mode === "chat"
      ? state.streaming && state.chatText.length > 0
      : state.currentPromptVisible && state.status.length > 0 && !state.terminal
        && (state.progressText.length > 0 || state.hasRunActivity || state.awaitingApproval);
    if (isMidrun) {
      await sleep(100);
      const stillRunning = await evaluate(client, `(() => {
        const mode = ${JSON.stringify(mode)};
        const expectedPrompt = ${JSON.stringify(prompt)};
        if (mode === 'chat') return Boolean(document.querySelector('.message.assistant .generation-cursor'));
        const run = document.querySelector('.narrative-run-page.is-live');
        const status = run?.querySelector('.narrative-subline')?.textContent?.trim() ?? '';
        const currentPromptVisible = [...(run?.querySelectorAll('.narrative-user-bubble p') ?? [])]
          .some((element) => (element.textContent?.trim() ?? '').includes(expectedPrompt));
        const awaitingApproval = Boolean(document.querySelector('[data-testid="change-proposal-review"]'));
        return currentPromptVisible && status.length > 0
          && (awaitingApproval || !/\\b(finished|complete|completed|run stopped safely|proposal rejected|failed|cancelled)\\b/i.test(status));
      })()`);
      if (stillRunning) {
        const screenshotName = `narrative-checkpoint-${mode}-desktop.png`;
        const screenshot = await capture(browser, resolve(screenshotsDir, screenshotName));
        const audit = await evaluate(client, `(() => {
          const run = document.querySelector('.narrative-run-page.is-live');
          const action = run?.querySelector('.narrative-actions > summary');
          const thinking = run?.querySelector('.narrative-thinking-tool > summary');
          const style = (element) => {
            if (!element) return null;
            const computed = getComputedStyle(element);
            return {
              fontSize: computed.fontSize,
              gap: computed.gap,
              borderTopWidth: computed.borderTopWidth,
              backgroundColor: computed.backgroundColor,
            };
          };
          return {
            mode: ${JSON.stringify(mode)},
            status: ${JSON.stringify(state.status)},
            actionSummary: style(action),
            thinkingSummary: style(thinking),
            unrelatedSurfaceCount: run?.querySelectorAll('.agent-ui-card, .agent-ui-run-summary, .agent-overview-strip, .proposal-stats, .ruflo-metrics, .antigravity-step-card').length ?? 0,
            visibleActionGroups: run?.querySelectorAll('.narrative-actions').length ?? 0,
            visibleSubagentGroups: run?.querySelectorAll('.narrative-subagent-tool').length ?? 0,
            visibleEditDiffs: run?.querySelectorAll('.narrative-edit-card').length ?? 0,
          };
        })()`);
        return { captured: true, screenshot: `artifacts/cosmic-agent/screenshots/${screenshotName}`, path: screenshot, audit };
      }
    }
    if (state.terminal || (mode === "chat" && !state.streaming && state.chatText.length > 0)) {
      return { captured: false, reason: `${label} reached its terminal response before a mid-run checkpoint was captured.` };
    }
    await sleep(120);
  }
  return { captured: false, reason: `${label} did not expose a mid-run state before the screenshot deadline.` };
}

async function runMode(browser, client, mode, label, index, fixturePath) {
  const prompt = mode === "chat"
    ? "In one short sentence, explain why clear interfaces help people complete tasks."
    : mode === "agent"
      ? `In ${fixturePath}, replace only the first line with "# Verified narrative smoke fixture". Keep the second line unchanged. Prepare one proposal for review; do not apply it.`
      : mode === "ruflo"
        ? `Read ${fixturePath} and tell me the first sentence exactly. This is informational only; do not propose or apply changes.`
        : antigravityScenario === "read-only"
          ? `Read ${fixturePath} and tell me its first line exactly. Do not propose or apply changes.`
          : `In ${fixturePath}, replace only the first line with "# Verified Antigravity smoke fixture". Keep the second line unchanged. Prepare one approval-gated proposal; do not apply it.`;
  await selectMode(client, label);
  await fillComposer(client, prompt);
  await click(client, '.composer button[aria-label="Send message"]');
  const checkpointPromise = screenshotPhase === "final"
    ? Promise.resolve({ captured: false, skipped: true })
    : captureMidrunCheckpoint(browser, client, mode, label, prompt);

  if (mode === "chat") {
    await waitFor(client, `(() => {
      const answers = [...document.querySelectorAll('.narrative-run-page .message.assistant')];
      return answers.some((answer) => !answer.querySelector('.generation-cursor') && answer.textContent?.trim().length > 40);
    })()`, 180_000);
  } else if (mode === "agent") {
    await waitFor(client, `Boolean(document.querySelector('[data-testid="panel-agent-execution"]')) && (Boolean(document.querySelector('[data-testid="change-proposal-review"]')) || Boolean(document.querySelector('.agent-ui-run-summary')) || Boolean(document.querySelector('.narrative-inline-error')))`, 240_000);
  } else if (mode === "ruflo") {
    await waitFor(client, `Boolean(document.querySelector('[data-testid="panel-ruflo-activity"]')) && (Boolean(document.querySelector('[data-testid="change-proposal-review"]')) || Boolean(document.querySelector('.agent-ui-run-summary')))`, 240_000);
  } else {
    await waitFor(client, `Boolean(document.querySelector('[data-testid="panel-antigravity"]')) && (
      Boolean(document.querySelector('[data-testid="change-proposal-review"]'))
      || Boolean(document.querySelector('.agent-ui-run-summary'))
      || Boolean(document.querySelector('.narrative-inline-error'))
      || /\\b(Finished|Run stopped safely|Proposal rejected)\\b/i.test(document.querySelector('.narrative-subline')?.textContent ?? '')
    )`, 330_000);
  }
  const checkpoint = screenshotPhase === "final" ? null : await checkpointPromise;
  if (checkpoint) assert(checkpoint.captured, checkpoint.reason ?? `${label} mid-run checkpoint was not captured.`);

  const renderProof = await evaluate(client, `(() => {
    const narrativeRuns = [...document.querySelectorAll('.narrative-run-page.is-live')];
    const dashboards = [
      '.agent-overview-strip',
      '.agent-assigned-work',
      '.agent-activity-panel',
      '.ruflo-panel',
      '.ruflo-metrics',
      '.ruflo-dashboard-grid',
      '.ruflo-agent-roster',
      '.ruflo-task-graph',
      '.ruflo-safety-ledger',
      '.ruflo-telemetry',
      '.antigravity-trace-list',
      '.antigravity-step-card',
    ];
    const largeSurfaces = [...document.querySelectorAll('body *')].flatMap((element) => {
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      const selector = String(element.tagName).toLowerCase()
        + String(element.className?.baseVal ?? element.className ?? '')
          .split(/\s+/).filter(Boolean).map((name) => "." + name).join('');
      if (['html', 'body', '.chat-app', '.chat-main', '.message-scroll', '.message-column', '.conversation-sidebar'].includes(selector)) return [];
      if (rect.width < innerWidth * 0.12 || rect.height < innerHeight * 0.45 || style.display === 'none' || style.visibility === 'hidden') return [];
      if (style.backgroundColor === 'rgba(0, 0, 0, 0)' && style.backgroundImage === 'none') return [];
      return [{
        selector,
        position: style.position,
        left: Math.round(rect.left),
        top: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        background: style.backgroundColor,
        text: element.textContent?.trim().replace(/\s+/g, ' ').slice(0, 90),
      }];
    });
    return {
      narrativeCount: narrativeRuns.length,
      mode: document.querySelector('.chat-header .header-mode-name')?.textContent?.trim(),
      hasUserMessage: Boolean(document.querySelector('.narrative-user-bubble, .message.user')),
      hasActions: Boolean(document.querySelector('.narrative-actions')),
      modelNarrationText: ${JSON.stringify(mode)} === "chat"
        ? [...document.querySelectorAll('.message.assistant .message-content')].map((element) => element.textContent?.trim() ?? '').filter(Boolean).join('\\n')
        : [...document.querySelectorAll('.narrative-entry-beat .narrative-beat')].map((element) => element.textContent?.trim() ?? '').filter(Boolean).join('\\n'),
      hasStageLedger: Boolean(document.querySelector('.agent-ui-stage-ledger, .narrative-stage-disclosure, .narrative-entry-marker')),
      hasStatTiles: Boolean(document.querySelector('.agent-ui-summary-metrics, .proposal-stats, .proposal-audit-summary, .ruflo-metrics')),
      visibleDashboards: dashboards.filter((selector) => document.querySelector(selector)),
      largeSurfaces,
    };
  })()`);
  assert(renderProof.narrativeCount === 1, `${label} did not show exactly one live NarrativeRun: ${JSON.stringify(renderProof)}.`);
  const expectedMode = mode === "ruflo" ? "Ruflo Mode" : label;
  assert(renderProof.mode === expectedMode, `${label} run was rendered under the wrong mode: ${JSON.stringify(renderProof)}.`);
  assert(renderProof.hasUserMessage, `${label} did not render the request as a user message: ${JSON.stringify(renderProof)}.`);
  assert(!renderProof.hasStageLedger && !renderProof.hasStatTiles, `${label} still renders a stage ledger or stat tiles: ${JSON.stringify(renderProof)}.`);
  assert(!renderProof.visibleDashboards.length, `${label} still renders a legacy dashboard: ${JSON.stringify(renderProof.visibleDashboards)}.`);
  if (mode === "agent" || (mode === "antigravity" && antigravityScenario === "edit")) {
    assert(await evaluate(client, `Boolean(document.querySelector('[data-testid="change-proposal-review"]'))`), `${label} did not reach the approval and diff-review handoff.`);
  }
  if (mode !== "chat") {
    assert(renderProof.hasActions, `${label} did not display recorded activity as a collapsed narrative action group.`);
  }
  assert(renderProof.modelNarrationText.trim().length >= 20, `${label} did not visibly render real model narration in the live transcript.`);
  if (screenshotPhase === "checkpoint") {
    return { mode, checkpoint, renderProof, finalScreenshots: [], responsive: [] };
  }

  const content = await evaluate(client, `(() => {
    const root = document.querySelector('.message-scroll');
    if (root) root.scrollTop = 0;
    const column = document.querySelector('.message-column');
    if (column) column.scrollTop = 0;
    window.scrollTo(0, 0);
    return document.body.innerText;
  })()`);
  assert(content.includes(prompt), `${label} did not render the prompt from its authenticated live run.`);
  assert(!content.includes("The provider is unavailable right now."), `${label} did not complete a provider-backed run.`);
  assert(!content.includes("could not be generated"), `${label} did not complete a provider-backed run.`);
  assert(!content.includes("BROWSER ERROR CAPTURE") && !content.includes("no usable local file operations"), `${label} encountered a provider error instead of a clean live run.`);

  const responsive = [];
  const finalScreenshots = [];
  const screenshotScenario = mode === "antigravity" ? `-${antigravityScenario}` : "";
  for (const width of [360, 390, 768, 1440]) {
    await client.command("Emulation.setDeviceMetricsOverride", {
      width,
      height: width < 700 ? 844 : 1000,
      deviceScaleFactor: 1,
      mobile: width < 700,
    });
    await sleep(220);
    const screenshotName = `narrative-final-${mode}${screenshotScenario}-${width}.png`;
    const screenshot = await capture(browser, resolve(screenshotsDir, screenshotName));
    finalScreenshots.push(`artifacts/cosmic-agent/screenshots/${screenshotName}`);
    const metrics = await evaluate(client, `(() => {
      const names = ['.chat-app', '.chat-main', '.message-scroll', '.message-column', '.composer-wrap', '.narrative-run-page', '.narrative-run-shell'];
      const elements = names.map((selector) => {
        const element = document.querySelector(selector);
        if (!element) return { selector, found: false };
        const rect = element.getBoundingClientRect();
        return {
          selector,
          found: true,
          left: Math.round(rect.left),
          right: Math.round(rect.right),
          clientWidth: element.clientWidth,
          scrollWidth: element.scrollWidth,
        };
      });
      return {
        mode: ${JSON.stringify(mode)},
        width: window.innerWidth,
        documentWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
        elements,
        screenshot: ${JSON.stringify(`artifacts/cosmic-agent/screenshots/${screenshotName}`)},
      };
    })()`);
    responsive.push(metrics);
  }
  await client.command("Emulation.clearDeviceMetricsOverride");
  let handoffScreenshot;
  if (mode === "agent" || (mode === "antigravity" && antigravityScenario === "edit")) {
    await click(client, '[data-testid="button-approval-diff"]');
    await waitFor(client, `Boolean(document.querySelector('[data-testid="view-diff"]'))`, 15_000);
    await evaluate(client, `(() => {
      const root = document.querySelector('.message-scroll');
      const card = document.querySelector('.agent-ui-approval-card');
      if (root && card) root.scrollTop += card.getBoundingClientRect().top - 24;
      return true;
    })()`);
    await sleep(250);
    const handoffName = `narrative-live-${mode}${screenshotScenario}-approval-desktop.png`;
    await capture(browser, resolve(screenshotsDir, handoffName));
    handoffScreenshot = `artifacts/cosmic-agent/screenshots/${handoffName}`;
  }

  const overflow = responsive.filter((item) => item.documentWidth > item.clientWidth + 1
    || item.elements.some((element) => element.found && (element.left < -1 || element.right > item.width + 1)));
  assert(!overflow.length, `${label} has responsive overflow: ${JSON.stringify(overflow)}.`);
  const collapsed = responsive.filter((item) => {
    const shellWidth = item.elements.find((element) => element.selector === ".narrative-run-shell")?.clientWidth ?? 0;
    const minimumWidth = item.width < 500 ? 260 : item.width < 1000 ? 300 : 500;
    return shellWidth < minimumWidth;
  });
  assert(!collapsed.length, `${label} transcript content collapses at a supported viewport: ${JSON.stringify(collapsed)}.`);

  let approvalProof;
  let readOnlyProof;
  if (mode === "antigravity" && antigravityScenario === "read-only") {
    assert(process.env.COSMIC_SMOKE_APPROVE !== "1", "COSMIC_SMOKE_APPROVE is only valid for the isolated edit scenario.");
    readOnlyProof = await evaluate(client, `(() => {
      const subline = document.querySelector('.narrative-subline')?.textContent ?? '';
      const transcript = document.querySelector('.narrative-run-page.is-live')?.innerText ?? '';
      return {
        status: document.querySelector('.agent-ui-run-summary') || /\\bFinished\\b/i.test(subline) ? 'completed' : 'failed',
        hasProposal: Boolean(document.querySelector('[data-testid="change-proposal-review"]')),
        transcript,
      };
    })()`);
    assert(readOnlyProof.status === "completed" && !readOnlyProof.hasProposal, `Antigravity read-only task did not finish without a proposal: ${readOnlyProof.transcript}`);
    assert(readOnlyProof.transcript.includes("# Narrative live-run fixture"), "Antigravity read-only task did not return the exact first line from the isolated fixture.");
    const saved = await authenticatedFetch(browser, `/api/workspace/default/file?path=${encodeURIComponent(fixturePath)}`);
    assert(saved.status === 200, `Read-only Antigravity fixture could not be re-read (HTTP ${saved.status}).`);
    const savedFile = JSON.parse(saved.body);
    assert(savedFile.content === "# Narrative live-run fixture\nA temporary file used only to verify authenticated agent transcripts.\n", "Antigravity read-only task changed its isolated workspace fixture.");
  } else if (mode === "antigravity" && process.env.COSMIC_SMOKE_APPROVE === "1") {
    await click(client, '[data-testid="button-approval-approve"]');
    await waitFor(client, `Boolean(document.querySelector('[data-testid="change-proposal-review"] .execution-success')) || Boolean(document.querySelector('[data-testid="change-proposal-review"] .execution-failure'))`, 180_000);
    approvalProof = await evaluate(client, `(() => {
      const review = document.querySelector('[data-testid="change-proposal-review"]');
      const success = review?.querySelector('.execution-success');
      const failure = review?.querySelector('.execution-failure');
      return {
        status: success ? 'applied' : 'failed',
        summary: (success ?? failure)?.innerText ?? '',
        validation: review?.querySelector('.validation-summary')?.innerText ?? '',
      };
    })()`);
    assert(approvalProof?.status === "applied", `Antigravity approval did not apply successfully: ${approvalProof?.summary || "No execution result was rendered."}`);
    const saved = await authenticatedFetch(browser, `/api/workspace/default/file?path=${encodeURIComponent(fixturePath)}`);
    assert(saved.status === 200, `Approved Antigravity fixture could not be re-read (HTTP ${saved.status}).`);
    const savedFile = JSON.parse(saved.body);
    assert(
      typeof savedFile.content === "string"
        && savedFile.content.includes("# Verified Antigravity smoke fixture")
        && savedFile.content.includes("A temporary file used only to verify authenticated agent transcripts."),
      "Approved Antigravity result did not preserve the second line while updating the first.",
    );
  }

  if (mode === "antigravity") {
    const projectName = `narrative-switch-${suffix}`;
    await evaluate(client, `window.prompt = () => ${JSON.stringify(projectName)}`);
    await click(client, '.project-switcher button[aria-label="Create project"]');
    await waitFor(client, `(() => {
      const select = document.querySelector('.project-switcher select');
      return Boolean(select && select.value !== 'default' && [...select.options].some((option) => option.textContent?.includes(${JSON.stringify(projectName)})));
    })()`, 15_000);
    await waitFor(client, `!document.querySelector('[data-testid="panel-antigravity"]') && !document.querySelector('[data-testid="change-proposal-review"]')`, 8_000);
    await evaluate(client, `(() => {
      const select = document.querySelector('.project-switcher select');
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
      setter.call(select, 'default');
      select.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    await waitFor(client, `document.querySelector('.project-switcher select')?.value === 'default'`, 8_000);
    await waitFor(client, `!document.querySelector('[data-testid="panel-antigravity"]')`, 8_000);
  }

  if (mode !== "chat") {
    const panelSelector = mode === "agent"
      ? '[data-testid="panel-agent-execution"]'
      : mode === "ruflo"
        ? '[data-testid="panel-ruflo-activity"]'
        : '[data-testid="panel-antigravity"]';
    const nextMode = mode === "agent" ? "Ruflo Mode" : mode === "ruflo" ? "Antigravity" : "Chat";
    await selectMode(client, nextMode);
    await waitFor(client, `!document.querySelector(${JSON.stringify(panelSelector)}) && !document.querySelector('[data-testid="change-proposal-review"]')`, 8_000);
  }

  return { mode, checkpoint, finalScreenshots, handoffScreenshot, renderProof, responsive, approvalProof, readOnlyProof };
}

async function main() {
  await mkdir(screenshotsDir, { recursive: true });
  const browser = await startAuthenticatedBrowserSession({
    baseUrl,
    targetUrl: baseUrl,
    width: 1440,
    height: 1100,
    mobile: false,
  });
  const client = browser.client;
  const results = [];
  try {
    const modes = [
      { mode: "chat", label: "Chat" },
      { mode: "agent", label: "Normal Agent" },
      { mode: "ruflo", label: "Ruflo Mode" },
      { mode: "antigravity", label: "Antigravity" },
    ];
    const requestedModes = (process.env.COSMIC_SMOKE_MODES ?? "").split(",").map((mode) => mode.trim()).filter(Boolean);
    const unknownModes = requestedModes.filter((mode) => !modes.some((entry) => entry.mode === mode));
    assert(!unknownModes.length, `Unknown authenticated smoke mode(s): ${unknownModes.join(", ")}.`);
    const modesToRun = requestedModes.length ? modes.filter((entry) => requestedModes.includes(entry.mode)) : modes;
    let projectCreated = false;
    for (const entry of modesToRun) {
      const index = modes.indexOf(entry);
      const fixturePath = entry.mode === "chat" ? undefined : await seedWorkspace(browser, index + 1, !projectCreated);
      if (entry.mode !== "chat") projectCreated = true;
      try {
        results.push(await runMode(browser, client, entry.mode, entry.label, index + 1, fixturePath));
      } finally {
        if (fixturePath) await removeWorkspaceFixture(browser, fixturePath);
      }
    }

    const consoleErrors = client.events
      .filter((event) => event.method === "Runtime.consoleAPICalled" && event.params?.type === "error")
      .map((event) => event.params.args?.map((arg) => arg.value ?? arg.description).join(" "));
    const uncaught = client.events
      .filter((event) => event.method === "Runtime.exceptionThrown")
      .map((event) => event.params?.exceptionDetails?.text);
    assert(!uncaught.length, `Authenticated live-run browser raised uncaught errors: ${JSON.stringify(uncaught)}.`);
    console.log(JSON.stringify({ authenticated: true, screenshotsCapturedBy: "startAuthenticatedBrowserSession", liveModes: results, consoleErrors, uncaught }, null, 2));
  } finally {
    try {
      if (supportEntryCreated) await removeWorkspaceFixture(browser, supportEntryPath);
    } finally {
      await browser.close();
    }
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});