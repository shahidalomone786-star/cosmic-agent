import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function registerAuthenticatedSession(baseUrl) {
  const identity = randomUUID();
  const email = `authenticated-browser-${identity}@example.invalid`;
  const password = `Smoke-${randomUUID()}-Pass!`;
  const response = await fetch(new URL("/api/auth/register", baseUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });

  if (response.status !== 201) {
    throw new Error(`Temporary screenshot account registration failed with HTTP ${response.status}.`);
  }

  const setCookies = typeof response.headers.getSetCookie === "function"
    ? response.headers.getSetCookie()
    : [response.headers.get("set-cookie") ?? ""];
  const sessionSetCookie = setCookies.find((value) => value.startsWith("cosmic_session="));
  const sessionValue = sessionSetCookie?.slice("cosmic_session=".length).split(";", 1)[0];
  if (!sessionValue) throw new Error("Temporary screenshot account did not receive a cosmic_session cookie.");

  const authenticatedCheck = await fetch(new URL("/api/auth/me", baseUrl), {
    headers: { cookie: `cosmic_session=${sessionValue}` },
  });
  if (!authenticatedCheck.ok) {
    throw new Error(`The registration session was rejected by /api/auth/me (HTTP ${authenticatedCheck.status}).`);
  }

  return sessionValue;
}

async function readDevToolsPort(profilePath, timeoutMs = 10_000) {
  const activePortPath = path.join(profilePath, "DevToolsActivePort");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const port = Number((await readFile(activePortPath, "utf8")).split("\n", 1)[0]);
      if (Number.isInteger(port) && port > 0) return port;
    } catch {
      // Chromium creates this file after its remote-debugging endpoint starts.
    }
    await sleep(100);
  }
  throw new Error("Timed out waiting for Chromium's DevTools endpoint.");
}

async function waitForPageTarget(port, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (response.ok) {
        const targets = await response.json();
        const page = targets.find((target) => target.type === "page" && target.webSocketDebuggerUrl);
        if (page) return page;
      }
    } catch {
      // Chromium may be starting or the DevTools listener may not be ready yet.
    }
    await sleep(100);
  }
  throw new Error("Timed out waiting for Chromium's page target.");
}

function createCdpClient(webSocketUrl) {
  const socket = new WebSocket(webSocketUrl);
  let nextId = 0;
  const pending = new Map();
  const events = [];
  const ready = new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", () => reject(new Error("Chromium DevTools connection failed.")), { once: true });
  });

  socket.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve, reject, timer } = pending.get(message.id);
      clearTimeout(timer);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
    } else {
      events.push(message);
    }
  });

  const command = async (method, params = {}) => {
    await ready;
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Chromium DevTools command timed out: ${method}.`));
      }, 20_000);
      pending.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, params }));
    });
  };

  return {
    command,
    events,
    close: () => socket.close(),
  };
}

async function evaluate(client, expression) {
  const result = await client.command("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description ?? "Browser evaluation failed.");
  }
  return result.result?.value;
}

async function stopChromium(child) {
  if (!child) return;
  const signalGroup = (signal) => {
    try {
      process.kill(-child.pid, signal);
    } catch (error) {
      if (error?.code !== "ESRCH") throw error;
    }
  };
  const waitForExit = (timeoutMs) => Promise.race([
    child.exitCode !== null
      ? Promise.resolve()
      : new Promise((resolve) => child.once("exit", resolve)),
    sleep(timeoutMs),
  ]);

  signalGroup("SIGTERM");
  await waitForExit(1_500);
  signalGroup("SIGKILL");
  if (child.exitCode === null) child.kill("SIGKILL");
  await waitForExit(1_000);
  await sleep(200);
}

/**
 * Registers an isolated smoke account, verifies its API session, injects the
 * same cookie into a fresh Chromium context, and only then navigates to targetUrl.
 */
export async function startAuthenticatedBrowserSession({
  baseUrl = process.env.COSMIC_SMOKE_URL ?? "http://127.0.0.1:80",
  targetUrl = baseUrl,
  chromiumPath = process.env.CHROMIUM_BIN
    ?? (existsSync("/repl/tools/bin/chromium") ? "/repl/tools/bin/chromium" : "chromium"),
  width = 1280,
  height = 900,
  mobile = false,
} = {}) {
  const normalizedBaseUrl = new URL(baseUrl).toString();
  const normalizedTargetUrl = new URL(targetUrl, normalizedBaseUrl).toString();
  const cookieOrigin = new URL(normalizedBaseUrl).origin;
  const sessionValue = await registerAuthenticatedSession(normalizedBaseUrl);
  const profilePath = await mkdtemp(path.join(os.tmpdir(), "cosmic-authenticated-browser-"));
  const child = spawn(chromiumPath, [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--remote-debugging-port=0",
    `--user-data-dir=${profilePath}`,
    "about:blank",
  ], { stdio: "ignore", detached: true });

  let client;
  let closed = false;
  try {
    const port = await readDevToolsPort(profilePath);
    const target = await waitForPageTarget(port);
    client = createCdpClient(target.webSocketDebuggerUrl);
    await client.command("Runtime.enable");
    await client.command("Network.enable");
    await client.command("Page.enable");
    await client.command("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile,
    });

    const cookieResult = await client.command("Network.setCookie", {
      name: "cosmic_session",
      value: sessionValue,
      url: cookieOrigin,
      path: "/",
      httpOnly: true,
      sameSite: "Lax",
    });
    if (!cookieResult.success) throw new Error("Chromium rejected the authenticated session cookie.");

    const browserCookies = await client.command("Network.getCookies", { urls: [cookieOrigin] });
    if (!browserCookies.cookies?.some((cookie) => cookie.name === "cosmic_session" && cookie.value === sessionValue)) {
      throw new Error("The authenticated session cookie was not present in Chromium before navigation.");
    }

    await client.command("Page.navigate", { url: normalizedTargetUrl });
    const targetOrigin = JSON.stringify(new URL(normalizedTargetUrl).origin);
    const deadline = Date.now() + 15_000;
    const pageLoaded = `location.origin === ${targetOrigin} && location.href !== "about:blank" && document.readyState === "complete"`;
    while (Date.now() < deadline && !(await evaluate(client, pageLoaded))) {
      await sleep(100);
    }
    if (!(await evaluate(client, pageLoaded))) {
      throw new Error("The authenticated page did not finish loading.");
    }

    return {
      client,
      evaluate: (expression) => evaluate(client, expression),
      waitFor: async (expression, timeoutMs = 12_000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (await evaluate(client, expression)) return;
          await sleep(100);
        }
        throw new Error(`Timed out waiting for authenticated browser state: ${expression}`);
      },
      captureScreenshot: async (filePath) => {
        const screenshot = await client.command("Page.captureScreenshot", {
          format: "png",
          captureBeyondViewport: true,
        });
        const resolvedPath = path.resolve(filePath);
        await mkdir(path.dirname(resolvedPath), { recursive: true });
        await writeFile(resolvedPath, Buffer.from(screenshot.data, "base64"));
        return resolvedPath;
      },
      close: async () => {
        if (closed) return;
        closed = true;
        client.close();
        await stopChromium(child);
        await rm(profilePath, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      },
    };
  } catch (error) {
    client?.close();
    await stopChromium(child);
    await rm(profilePath, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    throw error;
  }
}
