import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { db, eq } from "@workspace/db";
import { independentAgentSessionsTable, usersTable } from "@workspace/db/schema";
import { createIndependentAgentTools } from "../test-dist/independent-agent-tools.mjs";

const baseUrl = (process.env.PIX_AGENT_API_URL ?? "http://127.0.0.1:80").replace(/\/$/, "");
const appUrl = `${baseUrl}/`;
const suffix = randomUUID().replaceAll("-", "").slice(0, 18);
const accountPassword = `PixMaster-${randomUUID()}-Test!`;
const accountA = { cookie: "", userId: "", workspacePath: "" };
const accountB = { cookie: "", userId: "", workspacePath: "" };
const projectPaths = [];
let browserProfile;
let chromiumProcess;
let devToolsPage;
const evidence = {
  runningApplication: appUrl,
  isolatedFixture: "temporary registered account and its private default workspace",
  provider: "",
  model: "",
  sessionId: "",
  modelCalls: 0,
  toolSequence: [],
  filesRead: [],
  filesChanged: [],
  terminalCommands: [],
  validation: "",
  readBack: false,
  finalStatus: "",
  persistedEvents: 0,
  refreshedSessionRestored: false,
  replayedEvents: 0,
  ui: {},
  security: {},
  cancellation: {},
};

function check(condition, message) {
  assert.ok(condition, message);
}

async function request(client, route, options = {}) {
  const headers = new Headers(options.headers ?? {});
  if (client?.cookie) headers.set("cookie", client.cookie);
  if (options.body !== undefined && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  const response = await fetch(`${baseUrl}${route}`, {
    ...options,
    headers,
    body: options.body === undefined || typeof options.body === "string"
      ? options.body
      : JSON.stringify(options.body),
  });
  const setCookie = response.headers.get("set-cookie");
  if (client && setCookie) client.cookie = setCookie.split(";")[0];
  const text = await response.text();
  let body;
  try { body = text ? JSON.parse(text) : undefined; } catch { body = text; }
  return { response, body, text };
}

async function register(client, label) {
  const result = await request(client, "/api/auth/register", {
    method: "POST",
    body: {
      email: `pix-master-${label}-${suffix}@example.invalid`,
      password: accountPassword,
    },
  });
  check(result.response.status === 201, `Temporary ${label} account registration failed (${result.response.status}).`);
  client.userId = result.body?.user?.id ?? "";
  check(client.userId && client.cookie, `Temporary ${label} account did not receive a real authenticated session.`);
  const authenticated = await request(client, "/api/auth/me");
  check(authenticated.response.ok, `Temporary ${label} registration cookie was not accepted by the authenticated API.`);
  const workspace = await request(client, "/api/workspace/default", { method: "POST" });
  check(workspace.response.status === 201, `Temporary ${label} workspace could not be prepared.`);
  client.workspacePath = workspace.body?.path ?? "";
  if (client.workspacePath) projectPaths.push(client.workspacePath);
}

async function writeFixture(client, projectId, filePath, content) {
  const result = await request(client, `/api/workspace/${encodeURIComponent(projectId)}/file`, {
    method: "POST",
    body: { path: filePath, content },
  });
  check(result.response.status === 201, `Fixture file ${filePath} could not be written (${result.response.status}).`);
}

async function createProject(client, name) {
  const result = await request(client, "/api/workspace-projects", {
    method: "POST",
    body: { name },
  });
  check(result.response.status === 201, `Temporary workspace project could not be created (${result.response.status}).`);
  const projectId = result.body?.project?.projectId;
  check(typeof projectId === "string" && projectId.length > 0, "Temporary workspace project has no project ID.");
  const workspace = await request(client, `/api/workspace/${encodeURIComponent(projectId)}`, { method: "POST" });
  check(workspace.response.status === 201, `Temporary project workspace could not be created (${workspace.response.status}).`);
  if (workspace.body?.path) projectPaths.push(workspace.body.path);
  return projectId;
}

async function getSession(client, sessionId) {
  const result = await request(client, `/api/independent-agent/sessions/${encodeURIComponent(sessionId)}`);
  check(result.response.ok, `Session lookup failed (${result.response.status}): ${result.text.slice(0, 500)}`);
  return result.body;
}

async function waitForSession(client, sessionId, timeoutMs = 240_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const session = await getSession(client, sessionId);
    if (["completed", "failed", "cancelled", "interrupted"].includes(session.status)) return session;
    await new Promise((resolve) => setTimeout(resolve, 350));
  }
  throw new Error(`Session ${sessionId} did not reach a terminal state within ${timeoutMs} ms.`);
}

async function chooseHealthyProvider(client) {
  const [modelsResult, providersResult] = await Promise.all([
    request(client, "/api/ai/models"),
    request(client, "/api/ai/providers/status"),
  ]);
  check(modelsResult.response.ok, "The real application model catalog could not be loaded.");
  check(providersResult.response.ok, "Authenticated provider status could not be loaded.");
  const models = Array.isArray(modelsResult.body) ? modelsResult.body : [];
  const providerPayload = providersResult.body;
  const providerData = providerPayload?.providers ?? providerPayload;
  const providerRows = Array.isArray(providerData)
    ? providerData
    : Object.entries(providerData ?? {}).map(([name, status]) => ({
      provider: status?.provider ?? status?.id ?? name,
      ...status,
    }));
  const eligible = models.filter((model) => model.enabled && ["gemini", "groq"].includes(model.provider));
  const providerSummary = providerRows.map((row) => ({
    provider: row?.provider ?? row?.id ?? "",
    available: row?.available === true,
  }));
  check(
    eligible.length > 0,
    `The running API has no enabled Gemini/Groq model in its catalog. Safe provider status: ${JSON.stringify(providerSummary)}`,
  );
  const chosen = eligible.find((model) => model.provider === "gemini" && model.id === "gemini-3.5-flash")
    ?? eligible.find((model) => model.provider === "gemini" && model.recommended)
    ?? eligible.find((model) => model.provider === "gemini")
    ?? eligible.find((model) => model.provider === "groq" && model.id === "openai/gpt-oss-120b")
    ?? eligible.find((model) => model.provider === "groq")
    ?? eligible[0];
  return { provider: chosen.provider, model: chosen.id, models, gatewayProviderStatus: providerSummary };
}

async function reservePort() {
  const server = createServer();
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

class DevToolsPage {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 0;
    this.pending = new Map();
    this.consoleErrors = [];
    socket.addEventListener("message", (message) => {
      const data = JSON.parse(message.data);
      if (data.id) {
        const pending = this.pending.get(data.id);
        if (!pending) return;
        this.pending.delete(data.id);
        if (data.error) pending.reject(new Error(data.error.message));
        else pending.resolve(data.result);
      } else if (data.method === "Runtime.exceptionThrown") {
        this.consoleErrors.push(data.params.exceptionDetails?.text ?? "Browser JavaScript exception");
      } else if (data.method === "Log.entryAdded" && data.params.entry?.level === "error") {
        this.consoleErrors.push(data.params.entry.text ?? "Browser console error");
      }
    });
  }

  static async connect(url) {
    const socket = new WebSocket(url);
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve, { once: true });
      socket.addEventListener("error", reject, { once: true });
    });
    return new DevToolsPage(socket);
  }

  send(method, params = {}) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Chromium command timed out: ${method}`));
      }, 20_000);
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const result = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.text ?? "Chromium evaluation failed.");
    return result.result?.value;
  }

  async waitFor(expression, label, timeoutMs = 25_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const result = await this.evaluate(expression);
      if (result) return result;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    const diagnostics = await this.evaluate(`({
      path: location.pathname,
      readyState: document.readyState,
      title: document.title,
      signedInComposer: Boolean(document.querySelector('button[aria-label="Choose agent mode"]')),
      signInForm: Boolean(document.querySelector('input[type="password"]')),
      agentWorkspace: Boolean(document.querySelector('[data-testid="independent-agent-workspace"]'))
    })`).catch(() => ({}));
    throw new Error(`Pix UI did not reach the expected state: ${label}; ${JSON.stringify(diagnostics)}.`);
  }

  async setSelect(testId, value) {
    const expression = `(() => {
      const element = document.querySelector('[data-testid="${testId}"]');
      if (!element) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
      setter.call(element, ${JSON.stringify(value)});
      element.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`;
    check(await this.evaluate(expression), `Pix UI control ${testId} was not found.`);
  }

  async setTextarea(testId, value) {
    const expression = `(() => {
      const element = document.querySelector('[data-testid="${testId}"]');
      if (!element) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(element, ${JSON.stringify(value)});
      element.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`;
    check(await this.evaluate(expression), `Pix UI field ${testId} was not found.`);
  }

  async click(testId) {
    const expression = `(() => {
      const element = document.querySelector('[data-testid="${testId}"]');
      if (!element || element.disabled) return false;
      element.click();
      return true;
    })()`;
    check(await this.evaluate(expression), `Pix UI action ${testId} was unavailable.`);
  }

  close() {
    this.socket.close();
  }
}

async function openPixUi(sessionCookie) {
  const chromiumPath = process.env.CHROMIUM_PATH
    ?? ["/repl/tools/bin/chromium", "/usr/bin/chromium", "/usr/bin/chromium-browser"]
      .find((candidate) => existsSync(candidate));
  check(chromiumPath, "Chromium is not installed; real UI verification cannot run.");
  const port = await reservePort();
  const browser = spawn(chromiumPath, [
    "--headless=new",
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--disable-gpu",
    "--remote-allow-origins=*",
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${browserProfile}`,
    "about:blank",
  ], { stdio: "ignore" });
  chromiumProcess = browser;
  let page;
  try {
  const versionUrl = `http://127.0.0.1:${port}/json/version`;
  let version;
  const readyDeadline = Date.now() + 15_000;
  while (!version && Date.now() < readyDeadline) {
    try {
      const response = await fetch(versionUrl);
      if (response.ok) version = await response.json();
    } catch {}
    if (!version) await new Promise((resolve) => setTimeout(resolve, 200));
  }
  check(version, "Chromium remote debugging did not start.");
  const targetsResponse = await fetch(`http://127.0.0.1:${port}/json/list`);
  const targets = await targetsResponse.json();
  const target = targets.find((item) => item.type === "page");
  check(target?.webSocketDebuggerUrl, "Chromium did not expose a page target.");
  page = await DevToolsPage.connect(target.webSocketDebuggerUrl);
  devToolsPage = page;
  await page.send("Page.enable");
  await page.send("Runtime.enable");
  await page.send("Log.enable");
  await page.send("Network.enable");
  const cookiePair = sessionCookie.split(";", 1)[0];
  const equals = cookiePair.indexOf("=");
  check(equals > 0, "Registration did not return an application session cookie.");
  const cookie = await page.send("Network.setCookie", {
    name: cookiePair.slice(0, equals),
    value: cookiePair.slice(equals + 1),
    url: `${baseUrl}/`,
    httpOnly: true,
    sameSite: "Lax",
  });
  check(cookie.success, "The temporary authenticated browser session could not be installed.");
  await page.send("Page.navigate", { url: appUrl });
  await page.waitFor(
    `Boolean(document.querySelector('button[aria-label="Choose agent mode"]'))`,
    "authenticated Pix composer",
  );
  return { page, browser };
  } catch (error) {
    page?.close();
    if (browser.exitCode === null) browser.kill("SIGTERM");
    throw error;
  }
}

async function enterAgentMode(page) {
  await page.evaluate(`document.querySelector('button[aria-label="Choose agent mode"]')?.click()`);
  const options = await page.waitFor(
    `Array.from(document.querySelectorAll('[role="option"]')).map((item) => item.innerText.trim().split('\\n')[0]).join('|')`,
    "agent mode selector",
  );
  const actual = options.split("|");
  for (const expected of ["Chat", "Normal Agent", "Agent Mode", "Ruflo Mode", "Antigravity"]) {
    check(actual.includes(expected), `The Pix mode selector is missing ${expected}.`);
  }
  await page.evaluate(`Array.from(document.querySelectorAll('[role="option"]')).find((item) => item.innerText.trim().startsWith('Agent Mode'))?.click()`);
  await page.waitFor(`Boolean(document.querySelector('[data-testid="independent-agent-workspace"]'))`, "Pix Agent Mode workspace");
  return actual;
}

async function startTaskFromUi(page, task) {
  await page.setTextarea("input-independent-agent-task", task);
  await page.click("button-start-independent-agent");
}

async function main() {
  let page;
  let browser;
  let liveSession;
  let terminalFailureSession;
  let cancellationSession;
  try {
    browserProfile = await mkdtemp(path.join(os.tmpdir(), "pix-master-chromium-"));
    const health = await request(null, "/api/healthz");
    check(health.response.ok && health.body?.database === "ok", "The running API/database health check failed.");
    await register(accountA, "primary");
    await register(accountB, "isolation");
    const chosen = await chooseHealthyProvider(accountA);
    evidence.provider = chosen.provider;
    evidence.model = chosen.model;

    const setupFiles = [
      ["README.md", "# Order total fixture\nThis is a temporary isolated project for a live agent verification.\n"],
      ["package.json", JSON.stringify({
        name: "pix-master-live-fixture",
        version: "1.0.0",
        private: true,
        type: "module",
        scripts: { test: "node --test tests/order-total.test.mjs" },
      }, null, 2)],
      ["src/order-total.mjs", [
        "export function calculateOrderTotal(items, taxRate = 0) {",
        "  const subtotal = items.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);",
        "  return subtotal + subtotal * taxRate;",
        "}",
        "",
      ].join("\n")],
      ["tests/order-total.test.mjs", [
        "import assert from 'node:assert/strict';",
        "import test from 'node:test';",
        "import { calculateOrderTotal } from '../src/order-total.mjs';",
        "",
        "test('calculates item totals and tax', () => {",
        "  assert.equal(calculateOrderTotal([{ unitPrice: 10, quantity: 2 }, { unitPrice: 5, quantity: 1 }], 0.1), 27.5);",
        "});",
        "",
        "test('an empty order totals zero', () => {",
        "  assert.equal(calculateOrderTotal([], 0.1), 0);",
        "});",
        "",
      ].join("\n")],
    ];
    for (const [filePath, content] of setupFiles) await writeFixture(accountA, "default", filePath, content);

    ({ page, browser } = await openPixUi(accountA.cookie));
    const modes = await enterAgentMode(page);
    const providerOptions = await page.evaluate(
      `Array.from(document.querySelector('[data-testid="select-independent-agent-provider"]')?.options ?? []).map((option) => option.value)`,
    );
    check(providerOptions.includes(chosen.provider), `Provider selector does not offer the enabled ${chosen.provider} provider.`);
    evidence.ui.modeOptions = modes;
    evidence.ui.providerOptions = providerOptions;
    evidence.ui.modelSelectorPresent = await page.evaluate(`Boolean(document.querySelector('[data-testid="select-independent-agent-model"]'))`);
    check(evidence.ui.modelSelectorPresent, "Pix Agent Mode model selector is missing.");

    await page.setSelect("select-independent-agent-provider", chosen.provider);
    await page.waitFor(
      `document.querySelector('[data-testid="select-independent-agent-provider"]')?.value === ${JSON.stringify(chosen.provider)}`,
      "provider selection",
    );
    const modelOptions = await page.evaluate(
      `Array.from(document.querySelector('[data-testid="select-independent-agent-model"]')?.options ?? []).map((option) => option.value)`,
    );
    check(modelOptions.includes(chosen.model), `The provider selection did not filter in the chosen model ${chosen.model}.`);
    await page.setSelect("select-independent-agent-model", chosen.model);
    evidence.ui.selectedProvider = await page.evaluate(`document.querySelector('[data-testid="select-independent-agent-provider"]')?.value`);
    evidence.ui.selectedModel = await page.evaluate(`document.querySelector('[data-testid="select-independent-agent-model"]')?.value`);

    const task = [
      "Inspect this small checkout project and its existing tests.",
      "Use the project file listing, search for the order-total calculation, and read both the implementation and current tests before editing.",
      "Identify one concrete money-calculation correctness issue, add a focused regression test, and make the smallest fix that preserves existing integer-price behavior.",
      "Run `pnpm test`, then re-read the implementation and test file and verify the exact result.",
      "Change only src/order-total.mjs and tests/order-total.test.mjs. Do not edit package.json or README.md.",
    ].join(" ");
    await startTaskFromUi(page, task);
    const sessionDeadline = Date.now() + 8_000;
    while (!liveSession && Date.now() < sessionDeadline) {
      const listed = await request(accountA, "/api/independent-agent/sessions?projectId=default");
      check(listed.response.ok, `The Pix UI could not load session history (${listed.response.status}).`);
      liveSession = listed.body?.sessions?.find((item) => item.task === task);
      if (!liveSession) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    check(liveSession?.id, "Run task did not create a persisted Agent Mode session.");
    evidence.sessionId = liveSession.id;
    evidence.sessionProvider = liveSession.provider;
    evidence.sessionModel = liveSession.model;
    check(liveSession.provider === chosen.provider && liveSession.model === chosen.model, "The created session did not use the UI-selected provider/model.");

    let liveActivitySeen = false;
    const deadline = Date.now() + 240_000;
    let completedSession;
    while (Date.now() < deadline) {
      completedSession = await getSession(accountA, liveSession.id);
      if (completedSession.events.some((event) => event.type === "tool_started")) {
        const visible = await page.evaluate(`Boolean(document.querySelector('[data-testid^="event-row-"]'))`);
        if (visible) liveActivitySeen = true;
      }
      if (["completed", "failed", "cancelled", "interrupted"].includes(completedSession.status)) break;
      await new Promise((resolve) => setTimeout(resolve, 350));
    }
    check(completedSession?.status === "completed", `Master session ended as ${completedSession?.status ?? "unknown"}: ${(completedSession?.error ?? "").slice(0, 400)}`);
    check(liveActivitySeen, "Live tool activity did not appear in the Pix UI while the session ran.");

    const persistedRows = await db.select()
      .from(independentAgentSessionsTable)
      .where(eq(independentAgentSessionsTable.id, liveSession.id))
      .limit(1);
    const persistedState = persistedRows[0]?.state;
    check(persistedRows[0]?.status === "completed" && persistedState?.status === "completed", "The completed session state was not persisted to the database.");
    const events = persistedState.events ?? [];
    evidence.persistedEvents = events.length;
    evidence.modelCalls = events.filter((event) => event.type === "model_started").length;
    evidence.toolSequence = events.filter((event) => event.type === "tool_started").map((event) => event.tool);
    const readCalls = events.filter((event) => event.type === "tool_started" && event.tool === "read_file");
    evidence.filesRead = [...new Set(readCalls.map((event) => event.input?.path).filter(Boolean))];
    evidence.filesChanged = (persistedState.changedFiles ?? []).map((file) => file.path);
    evidence.terminalCommands = events
      .filter((event) => event.type === "tool_started" && event.tool === "run_terminal")
      .map((event) => event.input);
    const terminalIndex = events.findIndex((event) => event.type === "tool_started" && event.tool === "run_terminal");
    const finalReads = readCalls.filter((event) => events.indexOf(event) > terminalIndex).map((event) => event.input?.path);
    evidence.readBack = ["src/order-total.mjs", "tests/order-total.test.mjs"].every((file) => finalReads.includes(file));
    const validation = events.find((event) => event.type === "verification_completed" && event.tool === "run_terminal");
    evidence.validation = validation ? `${validation.status}; exitCode=${validation.exitCode}` : "missing verification_completed event";
    evidence.finalStatus = persistedRows[0].status;
    evidence.finalResponseAvailable = typeof persistedState.response === "string" && persistedState.response.length > 0;

    for (const requiredTool of ["list_project_files", "search_project", "read_file", "edit_file", "run_terminal"]) {
      check(evidence.toolSequence.includes(requiredTool), `The real model-driven session did not select ${requiredTool}.`);
    }
    check(evidence.modelCalls >= 2, `Only ${evidence.modelCalls} provider turn(s) were recorded; a model observation/action cycle was not proven.`);
    check(["src/order-total.mjs", "tests/order-total.test.mjs"].every((file) => evidence.filesRead.includes(file)), "The agent did not inspect both implementation and test files.");
    check(["src/order-total.mjs", "tests/order-total.test.mjs"].every((file) => evidence.filesChanged.includes(file)), "The agent did not change both the implementation and regression test.");
    check(evidence.readBack, "The agent did not read both modified files again after validation.");
    check(validation?.status === "passed" && validation.exitCode === 0, "The real terminal validation did not pass.");
    check(evidence.finalResponseAvailable, "No final agent response was persisted.");

    await page.send("Page.reload", { ignoreCache: true });
    await page.waitFor(`Boolean(document.querySelector('button[aria-label="Choose agent mode"]'))`, "Pix page after refresh");
    await enterAgentMode(page);
    const sessionButtonId = `button-open-session-${liveSession.id}`;
    await page.waitFor(`Boolean(document.querySelector('[data-testid="${sessionButtonId}"]'))`, "saved session after refresh");
    await page.click(sessionButtonId);
    await page.waitFor(`Boolean(document.querySelector('[data-testid="text-agent-final-response"]'))`, "restored final response");
    const restoredUi = await page.evaluate(`({
      status: document.querySelector('[data-testid="status-independent-agent"]')?.innerText.trim(),
      response: document.querySelector('[data-testid="text-agent-final-response"]')?.innerText.trim(),
      provider: document.querySelector('[data-testid="text-session-provider-detail"]')?.innerText.trim(),
      eventCount: document.querySelector('[data-testid="text-event-count"]')?.innerText.trim(),
      changedFiles: document.querySelector('[data-testid="text-changed-file-count"]')?.innerText.trim(),
      text: document.body.innerText
    })`);
    check(restoredUi.status === "completed", "The refreshed Pix UI did not restore the completed status.");
    check(restoredUi.response === persistedState.response, "The refreshed Pix UI did not restore the persisted final response.");
    check(restoredUi.provider?.includes(chosen.provider), "The restored UI did not show the selected provider.");
    check(!/\\bcline\\b/i.test(restoredUi.text), "Cline branding appeared in the Pix UI.");
    evidence.ui.restoredStatus = restoredUi.status;
    evidence.ui.finalResponseRestored = restoredUi.response === persistedState.response;
    evidence.ui.noClineBranding = !/\\bcline\\b/i.test(restoredUi.text);
    evidence.ui.liveActivitySeen = liveActivitySeen;
    evidence.refreshedSessionRestored = true;

    const replay = await fetch(`${baseUrl}/api/independent-agent/sessions/${encodeURIComponent(liveSession.id)}/events`, {
      headers: { cookie: accountA.cookie, accept: "text/event-stream", "last-event-id": "0" },
      signal: AbortSignal.timeout(12_000),
    });
    check(replay.ok, `Event reconnect returned HTTP ${replay.status}.`);
    const reader = replay.body.getReader();
    let replayText = "";
    while (!replayText.includes("agent_completed")) {
      const chunk = await reader.read();
      if (chunk.done) break;
      replayText += new TextDecoder().decode(chunk.value);
      if (replayText.length > 2_000_000) break;
    }
    await reader.cancel().catch(() => {});
    evidence.replayedEvents = [...replayText.matchAll(/^id: /gm)].length;
    check(replayText.includes("agent_completed") && evidence.replayedEvents >= events.length, "Persisted events were not restored by the reconnect stream.");

    const fileListBefore = await request(accountA, "/api/workspace/default/files");
    check(fileListBefore.response.ok, "The isolated workspace could not be listed before boundary tests.");
    const traversal = await request(accountA, `/api/workspace/default/file?path=${encodeURIComponent("../outside-fixture.txt")}`);
    check(!traversal.response.ok, "Workspace traversal unexpectedly returned a file.");
    const otherOwnerRead = await request(accountB, `/api/independent-agent/sessions/${encodeURIComponent(liveSession.id)}`);
    check(otherOwnerRead.response.status === 404, `Session isolation failed (${otherOwnerRead.response.status}).`);
    const invalidModel = await request(accountA, "/api/independent-agent/sessions", {
      method: "POST",
      body: { task: "must not run", projectId: "default", model: "pix-invalid-test-model" },
    });
    check(invalidModel.response.status === 503, `Invalid provider/model was not rejected safely (${invalidModel.response.status}).`);
    evidence.security.workspaceTraversalRejected = true;
    evidence.security.sessionIsolation = true;
    evidence.security.invalidModelRejected = invalidModel.response.status === 503;

    const toolSession = {
      id: `boundary-${suffix}`,
      ownerId: accountA.userId,
      workspaceOwnerId: accountA.userId,
      projectId: "default",
      task: "isolated validation",
      status: "running",
      model: chosen.model,
      provider: chosen.provider,
      iteration: 0,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      changedFiles: [],
      events: [],
      eventSequence: 0,
      transcript: [],
      fileBaselines: {},
    };
    const tools = createIndependentAgentTools({
      session: toolSession,
      assertWorkspaceAccess: async () => undefined,
      emit: () => undefined,
    });
    const readTool = tools.find((tool) => tool.name === "read_file");
    const terminalTool = tools.find((tool) => tool.name === "run_terminal");
    check(readTool && terminalTool, "The production workspace tool registry is missing required tools.");
    await assert.rejects(readTool.execute({}, {}), "Malformed read input was not rejected.");
    await assert.rejects(readTool.execute({ path: "../outside-fixture.txt" }, {}), "Traversal through the file tool was not rejected.");
    await assert.rejects(
      terminalTool.execute({ executable: "node", args: ["-e", "process.exit(0)"] }, {}),
      "Shell-like terminal execution was not rejected.",
    );
    evidence.security.malformedToolInputRejected = true;
    evidence.security.terminalEscapeRejected = true;
    const fileListAfter = await request(accountA, "/api/workspace/default/files");
    check(JSON.stringify(fileListAfter.body) === JSON.stringify(fileListBefore.body), "A rejected malformed/traversal input changed workspace files.");

    const failureProjectId = await createProject(accountA, `Temporary terminal failure ${suffix}`);
    const failurePath = (await request(accountA, `/api/workspace/${encodeURIComponent(failureProjectId)}`, { method: "POST" })).body?.path;
    if (failurePath) projectPaths.push(failurePath);
    await writeFixture(accountA, failureProjectId, "package.json", JSON.stringify({
      name: "pix-intentional-terminal-failure",
      version: "1.0.0",
      private: true,
      type: "module",
      scripts: { test: "node --test tests/failing.test.mjs" },
    }));
    await writeFixture(accountA, failureProjectId, "tests/failing.test.mjs", [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "test('isolated failure fixture', () => assert.equal(1, 2, 'intentional verification failure'));",
      "",
    ].join("\n"));
    const failureTask = "Run pnpm test exactly once in this intentionally failing isolated fixture. Do not edit, create, or delete files. Report whether the command passed or failed and the actual exit code.";
    const failureCreated = await request(accountA, "/api/independent-agent/sessions", {
      method: "POST",
      body: { task: failureTask, projectId: failureProjectId, model: chosen.model },
    });
    check(failureCreated.response.status === 201, `The terminal-failure session could not start (${failureCreated.response.status}).`);
    terminalFailureSession = await waitForSession(accountA, failureCreated.body.id);
    const failureRow = (await db.select().from(independentAgentSessionsTable)
      .where(eq(independentAgentSessionsTable.id, failureCreated.body.id)).limit(1))[0];
    const failureEvents = failureRow?.state?.events ?? [];
    const failedVerification = failureEvents.find((event) => event.type === "verification_completed" && event.tool === "run_terminal");
    check(failedVerification?.status === "failed" && failedVerification.exitCode !== 0, "A real failing terminal command did not persist its failed validation result.");
    check((failureRow.state.changedFiles ?? []).length === 0, "The terminal-failure agent modified files despite the no-write instruction.");
    evidence.security.terminalFailureExitCode = failedVerification.exitCode;
    evidence.security.terminalFailureEventPersisted = true;
    evidence.security.terminalFailureSessionStatus = failureRow.status;

    const cancelTask = "Do not inspect or change files. Return a long explanation of how you would verify a small arithmetic helper, then stop.";
    await page.click("button-new-task");
    await startTaskFromUi(page, cancelTask);
    const cancelDeadline = Date.now() + 8_000;
    while (!cancellationSession && Date.now() < cancelDeadline) {
      const listed = await request(accountA, "/api/independent-agent/sessions?projectId=default");
      cancellationSession = listed.body?.sessions?.find((item) => item.task === cancelTask);
      if (!cancellationSession) await new Promise((resolve) => setTimeout(resolve, 80));
    }
    check(cancellationSession?.id, "Cancellation test task did not create a live session.");
    await page.waitFor(`Boolean(document.querySelector('[data-testid="button-cancel-independent-agent"]'))`, "active-session cancel control");
    await page.click("button-cancel-independent-agent");
    cancellationSession = await waitForSession(accountA, cancellationSession.id, 30_000);
    check(cancellationSession.status === "cancelled", `UI cancellation ended in ${cancellationSession.status}, not cancelled.`);
    const cancelRow = (await db.select().from(independentAgentSessionsTable)
      .where(eq(independentAgentSessionsTable.id, cancellationSession.id)).limit(1))[0];
    check(cancelRow?.state?.events?.some((event) => event.type === "agent_cancelled"), "Cancellation event was not persisted.");
    check((cancelRow.state.changedFiles ?? []).length === 0, "The cancelled run changed files.");
    evidence.cancellation = { uiStopUsed: true, status: cancelRow.status, eventPersisted: true, changedFiles: 0 };

    evidence.ui.stopControlPresent = true;
    evidence.ui.consoleErrors = page.consoleErrors;
    check(page.consoleErrors.length === 0, `Pix UI emitted browser errors: ${page.consoleErrors.join("; ").slice(0, 500)}`);
    evidence.status = "PASS";
    console.log(JSON.stringify(evidence, null, 2));
  } finally {
    for (const candidate of [liveSession, terminalFailureSession, cancellationSession]) {
      if (!candidate?.id || !accountA.cookie) continue;
      try {
        const latest = await request(accountA, `/api/independent-agent/sessions/${encodeURIComponent(candidate.id)}`);
        if (latest.response.ok && !["completed", "failed", "cancelled", "interrupted"].includes(latest.body?.status)) {
          await request(accountA, `/api/independent-agent/sessions/${encodeURIComponent(candidate.id)}/cancel`, { method: "POST" });
        }
      } catch {}
    }
    (page ?? devToolsPage)?.close();
    const activeBrowser = browser ?? chromiumProcess;
    if (activeBrowser && activeBrowser.exitCode === null) {
      activeBrowser.kill("SIGTERM");
      await Promise.race([
        new Promise((resolve) => activeBrowser.once("exit", resolve)),
        new Promise((resolve) => setTimeout(resolve, 2_000)),
      ]);
      if (activeBrowser.exitCode === null) activeBrowser.kill("SIGKILL");
    }
    for (const workspacePath of [...new Set(projectPaths)]) {
      await rm(workspacePath, { recursive: true, force: true }).catch(() => {});
    }
    for (const userId of [accountA.userId, accountB.userId].filter(Boolean)) {
      await db.delete(usersTable).where(eq(usersTable.id, userId)).catch(() => {});
    }
    if (browserProfile) await rm(browserProfile, { recursive: true, force: true }).catch(() => {});
    await db.$client?.end?.();
  }
}

main().catch(async (error) => {
  console.error(JSON.stringify({
    status: "FAIL",
    step: error instanceof Error ? error.message : String(error),
    partialEvidence: evidence,
  }, null, 2));
  process.exitCode = 1;
});
