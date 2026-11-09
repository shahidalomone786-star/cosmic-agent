import { spawn } from "node:child_process";

const baseUrl = (process.env.COSMIC_SMOKE_URL ?? "http://127.0.0.1:80").replace(/\/$/, "");
const chromium = process.env.CHROMIUM_BIN ?? "chromium";
const debugPort = Number(process.env.COSMIC_CHAT_SMOKE_DEBUG_PORT ?? 9231);
const userDataDir = `/tmp/cosmic-agent-chat-smoke-${process.pid}`;
const suffix = `${process.pid}-${Date.now()}`;
const email = `chat-refresh-${suffix}@example.invalid`;
const password = `ChatRefresh-${process.pid}-Ready!`;
const conversationId = `chat-refresh-${suffix}`;
const userMessageId = `chat-refresh-user-${suffix}`;
const assistantMessageId = `chat-refresh-assistant-${suffix}`;
let cookie = "";

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function request(path, options = {}) {
  const headers = new Headers(options.headers);
  if (cookie) headers.set("cookie", cookie);
  const response = await fetch(`${baseUrl}${path}`, { ...options, headers });
  const setCookie = response.headers.get("set-cookie");
  if (setCookie) cookie = setCookie.split(";")[0];
  const text = await response.text();
  let body;
  try { body = text ? JSON.parse(text) : undefined; } catch { body = text; }
  return { response, body };
}

async function waitForJson(url, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return response.json();
    } catch {}
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${url}.`);
}

function createCdpClient(webSocketUrl) {
  const socket = new WebSocket(webSocketUrl);
  let nextId = 0;
  const pending = new Map();
  const ready = new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", () => reject(new Error("Chromium DevTools connection failed.")), { once: true });
  });
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (!message.id || !pending.has(message.id)) return;
    const { resolve, reject } = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) reject(new Error(message.error.message));
    else resolve(message.result);
  });
  const command = async (method, params = {}) => {
    await ready;
    const id = ++nextId;
    socket.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
  };
  return { command, close: () => socket.close() };
}

async function evaluate(client, expression) {
  const result = await client.command("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? "Browser evaluation failed.");
  return result.result?.value;
}

async function waitFor(client, expression, timeout = 12_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await evaluate(client, expression)) return;
    await sleep(100);
  }
  throw new Error(`Timed out waiting for browser condition: ${expression}`);
}

async function main() {
  const registered = await request("/api/auth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  assert(registered.response.status === 201, `Registration failed with HTTP ${registered.response.status}.`);
  const conversation = await request("/api/chat/conversations", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: conversationId, title: "Browser refresh regression", modelId: "gemini-2.5-flash" }),
  });
  assert(conversation.response.status === 201, `Conversation creation failed with HTTP ${conversation.response.status}.`);
  for (const message of [
    { id: userMessageId, role: "user", content: "This message must survive a browser refresh." },
    { id: assistantMessageId, role: "assistant", content: "The durable history was restored after refresh." },
  ]) {
    const saved = await request(`/api/chat/conversations/${conversationId}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(message),
    });
    assert(saved.response.status === 201, `Message ${message.id} failed with HTTP ${saved.response.status}.`);
  }

  const child = spawn(chromium, [
    "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage",
    `--remote-debugging-port=${debugPort}`, `--user-data-dir=${userDataDir}`, baseUrl,
  ], { stdio: ["ignore", "ignore", "ignore"] });
  const targets = await waitForJson(`http://127.0.0.1:${debugPort}/json`);
  const target = targets.find((item) => item.type === "page");
  assert(target?.webSocketDebuggerUrl, "Chromium did not expose a page target.");
  const client = createCdpClient(target.webSocketDebuggerUrl);
  try {
    await client.command("Runtime.enable");
    await client.command("Network.enable");
    await client.command("Network.setCookie", {
      name: "cosmic_session", value: cookie.slice("cosmic_session=".length),
      url: baseUrl, path: "/", httpOnly: true, sameSite: "Lax",
    });
    await client.command("Page.navigate", { url: baseUrl });
    await waitFor(client, "Boolean(document.querySelector('.chat-app'))");
    await waitFor(client, `Boolean(document.body?.innerText?.includes("This message must survive a browser refresh."))`);
    const before = await evaluate(client, "document.body?.innerText ?? ''");
    assert(before.includes("The durable history was restored after refresh."), "The assistant message was not visible before refresh.");

    await client.command("Page.reload", { ignoreCache: true });
    await waitFor(client, "Boolean(document.querySelector('.chat-app'))");
    await waitFor(client, `Boolean(document.body?.innerText?.includes("This message must survive a browser refresh."))`);
    const after = await evaluate(client, "document.body?.innerText ?? ''");
    assert(after.includes("The durable history was restored after refresh."), "Chat history disappeared after browser refresh.");
    console.log(JSON.stringify({ registration: "pass", send: "pass", browserLoad: "pass", refresh: "pass", assistantRestored: "pass" }));
  } finally {
    client.close();
    child.kill("SIGTERM");
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});