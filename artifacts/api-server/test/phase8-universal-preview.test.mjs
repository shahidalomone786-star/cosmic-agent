import assert from "node:assert/strict";
import { promises as fs, existsSync } from "node:fs";
import http, { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { performance } from "node:perf_hooks";

const testWorkspaceRoot = await fs.mkdtemp(path.join(tmpdir(), "eren-phase8-ws-"));
process.env.COSMIC_WORKSPACE_ROOT = testWorkspaceRoot;
const prevMode = process.env.EREN_TERMINAL_MODE;
process.env.EREN_TERMINAL_MODE = "shell";

if (!process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
  const knownChrome =
    "/ms-playwright/chromium_headless_shell-1247/chrome-headless-shell-linux64/chrome-headless-shell";
  if (existsSync(knownChrome)) {
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = knownChrome;
  }
}

const {
  EREN_PREVIEW_CSP,
  attachErenPreviewWebSocketHandler,
  checkProcessHealth,
  createErenPreviewHttpHandler,
  createErenPreviewToken,
  createInitialErenSessionState,
  detectPreviewProjectRuntime,
  diagnoseProcessFailureLogs,
  executeErenPreviewCheck,
  executeErenPreviewScreenshot,
  executeErenToolCall,
  getBackendProcessForProject,
  getErenPreviewProjectInfo,
  getRunningProcessForProject,
  markProjectProcessesStale,
  notifyErenPreviewFileChanged,
  prepareDevServerProcessCommand,
  probeHttpEndpoint,
  safePreviewRelativePath,
  startProcessWithPort,
  stopProcess,
  stopProcessesForProject,
  subscribeErenPreviewEvents,
} = await import("../test-dist/eren.mjs");

const { workspacePath } = await import("../test-dist/local-workspace.mjs");
const { WebSocket } = await import("ws");

const ownerId = "phase8-user-1";
let proxyServer;
let proxyBaseUrl = "";
let proxyWsUrl = "";

const benchmarkMetrics = {
  viteColdStartMs: null,
  httpProxyP50Ms: null,
  httpProxyP95Ms: null,
  wsEchoLatencyMs: null,
  viteHmrLatencyMs: null,
  pythonColdStartMs: null,
  serverRssMb: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1)),
};

function percentile(sortedValues, p) {
  if (sortedValues.length === 0) return null;
  const idx = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedValues.length) - 1),
  );
  return Number(sortedValues[idx].toFixed(2));
}

async function createTempProjectDir(projectId) {
  const dir = workspacePath(ownerId, projectId);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

function findWorkspaceNodeModules() {
  const thisDir = path.dirname(new URL(import.meta.url).pathname);
  const candidates = [
    path.resolve(thisDir, "../../../node_modules"),
    path.resolve(process.cwd(), "node_modules"),
    path.resolve(process.cwd(), "../../node_modules"),
  ];
  for (const c of candidates) {
    if (existsSync(path.join(c, "vite")) && existsSync(path.join(c, "express"))) {
      return c;
    }
  }
  throw new Error("Could not locate workspace node_modules directory.");
}

async function copyJailedNodePackages(targetNmDir, entryPkgNames) {
  const rootNm = findWorkspaceNodeModules();
  await fs.mkdir(path.join(targetNmDir, ".bin"), { recursive: true });
  const visited = new Set();

  const resolvePkgDir = async (pkgName, parentNmDir) => {
    for (const baseNm of [parentNmDir, rootNm]) {
      const candidate = path.join(baseNm, ...pkgName.split("/"));
      if (existsSync(candidate)) {
        return await fs.realpath(candidate);
      }
    }
    return null;
  };

  const copyRecursive = async (pkgName, parentNmDir) => {
    if (visited.has(pkgName)) return;
    const realSrc = await resolvePkgDir(pkgName, parentNmDir);
    if (!realSrc) return;
    visited.add(pkgName);
    const dest = path.join(targetNmDir, ...pkgName.split("/"));
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.cp(realSrc, dest, { recursive: true, dereference: true });

    try {
      const pkgJson = JSON.parse(await fs.readFile(path.join(realSrc, "package.json"), "utf8"));
      if (pkgJson.bin) {
        const bins =
          typeof pkgJson.bin === "string" ? { [pkgName.split("/").pop()]: pkgJson.bin } : pkgJson.bin;
        for (const [binName, relBin] of Object.entries(bins)) {
          const srcBin = path.join(dest, relBin);
          const linkBin = path.join(targetNmDir, ".bin", binName);
          if (existsSync(srcBin)) {
            await fs.rm(linkBin, { force: true });
            await fs.symlink(path.relative(path.join(targetNmDir, ".bin"), srcBin), linkBin);
            await fs.chmod(srcBin, 0o755).catch(() => {});
          }
        }
      }
      const nextParentNm = path.dirname(pkgName.startsWith("@") ? path.dirname(realSrc) : realSrc);
      for (const depName of Object.keys(pkgJson.dependencies ?? {})) {
        await copyRecursive(depName, nextParentNm);
      }
      for (const optDepName of Object.keys(pkgJson.optionalDependencies ?? {})) {
        await copyRecursive(optDepName, nextParentNm);
      }
    } catch {
      // ignore missing/malformed package.json
    }
  };

  for (const name of entryPkgNames) {
    await copyRecursive(name, rootNm);
  }
}

before(async () => {
  const handler = createErenPreviewHttpHandler();
  proxyServer = createServer((req, res) => {
    void handler(req, res);
  });
  attachErenPreviewWebSocketHandler(proxyServer);
  await new Promise((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
  const addr = proxyServer.address();
  proxyBaseUrl = `http://127.0.0.1:${addr.port}`;
  proxyWsUrl = `ws://127.0.0.1:${addr.port}`;
});

after(async () => {
  if (proxyServer) {
    await new Promise((resolve) => proxyServer.close(resolve));
  }
  await fs.rm(testWorkspaceRoot, { recursive: true, force: true });
  if (prevMode === undefined) delete process.env.EREN_TERMINAL_MODE;
  else process.env.EREN_TERMINAL_MODE = prevMode;
  console.log("[Phase 8 Benchmark Metrics]", JSON.stringify(benchmarkMetrics));
});

async function createFakeInstalledNodeModules(dir) {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, ".installed"), "1", "utf8");
}

test("FIXTURE (1/20): Universal runtime detector identifies Vite+React, Next.js, Vue, Nuxt, Angular, SvelteKit, Astro, Remix, Express, and Python frameworks", async () => {
  const fixtureCases = [
    {
      name: "static-html",
      setup: async (d) => {
        await fs.writeFile(path.join(d, "index.html"), "<h1>Static</h1>", "utf8");
      },
      assertFn: (r) => {
        assert.equal(r.framework, "static-html");
        assert.equal(r.appKind, "static");
        assert.equal(r.entryHtmlPath, "index.html");
      },
    },
    {
      name: "vite-react-monorepo-pnpm",
      setup: async (d) => {
        await createFakeInstalledNodeModules(path.join(d, "web", "node_modules"));
        await fs.writeFile(path.join(d, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n", "utf8");
        await fs.writeFile(
          path.join(d, "web", "package.json"),
          JSON.stringify({
            scripts: { dev: "vite" },
            dependencies: { react: "^19.0.0", "react-dom": "^19.0.0" },
            devDependencies: { vite: "^7.0.0" },
          }),
          "utf8",
        );
      },
      assertFn: (r, d) => {
        assert.equal(r.framework, "react-vite");
        assert.equal(r.packageManager, "pnpm");
        assert.equal(r.rootSubdir, "web");
        assert.equal(r.hmrSupported, true);
        assert.equal(r.missingDependencies, false);
        assert.match(String(r.startPlan?.command), /pnpm run dev/);
        assert.match(
          prepareDevServerProcessCommand(r.startPlan.command, path.join(d, "web")),
          /--port \$PORT --host 127\.0\.0\.1/,
        );
      },
    },
    {
      name: "nextjs-yarn",
      setup: async (d) => {
        await createFakeInstalledNodeModules(path.join(d, "node_modules"));
        await fs.writeFile(path.join(d, "yarn.lock"), "", "utf8");
        await fs.writeFile(path.join(d, "next.config.mjs"), "export default {};\n", "utf8");
        await fs.writeFile(
          path.join(d, "package.json"),
          JSON.stringify({ scripts: { dev: "next dev" }, dependencies: { next: "^15.0.0" } }),
          "utf8",
        );
      },
      assertFn: (r, d) => {
        assert.equal(r.framework, "next");
        assert.equal(r.packageManager, "yarn");
        assert.equal(r.hmrSupported, true);
        assert.equal(r.missingDependencies, false);
        assert.match(String(r.startPlan?.command), /yarn dev/);
        assert.match(
          prepareDevServerProcessCommand(r.startPlan.command, d),
          /-p \$PORT -H 127\.0\.0\.1/,
        );
      },
    },
    {
      name: "vue-vite",
      setup: async (d) => {
        await createFakeInstalledNodeModules(path.join(d, "node_modules"));
        await fs.writeFile(
          path.join(d, "package.json"),
          JSON.stringify({ scripts: { dev: "vite" }, dependencies: { vue: "^3.5.0" }, devDependencies: { vite: "^7.0.0" } }),
          "utf8",
        );
      },
      assertFn: (r) => assert.equal(r.framework, "vue-vite"),
    },
    {
      name: "nuxt",
      setup: async (d) => {
        await createFakeInstalledNodeModules(path.join(d, "node_modules"));
        await fs.writeFile(path.join(d, "nuxt.config.ts"), "export default defineNuxtConfig({});", "utf8");
        await fs.writeFile(
          path.join(d, "package.json"),
          JSON.stringify({ scripts: { dev: "nuxt dev" }, dependencies: { nuxt: "^3.14.0" } }),
          "utf8",
        );
      },
      assertFn: (r, d) => {
        assert.equal(r.framework, "nuxt");
        assert.match(
          prepareDevServerProcessCommand(r.startPlan.command, d),
          /--port \$PORT --host 127\.0\.0\.1/,
        );
      },
    },
    {
      name: "angular",
      setup: async (d) => {
        await createFakeInstalledNodeModules(path.join(d, "node_modules"));
        await fs.writeFile(path.join(d, "angular.json"), "{}", "utf8");
        await fs.writeFile(
          path.join(d, "package.json"),
          JSON.stringify({ scripts: { start: "ng serve" }, dependencies: { "@angular/core": "^19.0.0" } }),
          "utf8",
        );
      },
      assertFn: (r, d) => {
        assert.equal(r.framework, "angular");
        assert.match(
          prepareDevServerProcessCommand(r.startPlan.command, d),
          /--port \$PORT --host 127\.0\.0\.1/,
        );
      },
    },
    {
      name: "sveltekit",
      setup: async (d) => {
        await createFakeInstalledNodeModules(path.join(d, "node_modules"));
        await fs.writeFile(path.join(d, "svelte.config.js"), "export default {};", "utf8");
        await fs.writeFile(
          path.join(d, "package.json"),
          JSON.stringify({ scripts: { dev: "vite dev" }, devDependencies: { "@sveltejs/kit": "^2.0.0" } }),
          "utf8",
        );
      },
      assertFn: (r) => assert.equal(r.framework, "sveltekit"),
    },
    {
      name: "astro-bun",
      setup: async (d) => {
        await createFakeInstalledNodeModules(path.join(d, "node_modules"));
        await fs.writeFile(path.join(d, "bun.lockb"), "bun", "utf8");
        await fs.writeFile(path.join(d, "astro.config.mjs"), "export default {};", "utf8");
        await fs.writeFile(
          path.join(d, "package.json"),
          JSON.stringify({ scripts: { dev: "astro dev" }, dependencies: { astro: "^5.0.0" } }),
          "utf8",
        );
      },
      assertFn: (r, d) => {
        assert.equal(r.framework, "astro");
        assert.equal(r.packageManager, "bun");
        assert.match(
          prepareDevServerProcessCommand(r.startPlan.command, d),
          /--port \$PORT --host 127\.0\.0\.1/,
        );
      },
    },
    {
      name: "remix",
      setup: async (d) => {
        await createFakeInstalledNodeModules(path.join(d, "node_modules"));
        await fs.writeFile(
          path.join(d, "package.json"),
          JSON.stringify({ scripts: { dev: "remix dev" }, dependencies: { "@remix-run/dev": "^2.0.0" } }),
          "utf8",
        );
      },
      assertFn: (r, d) => {
        assert.equal(r.framework, "remix");
        assert.match(
          prepareDevServerProcessCommand(r.startPlan.command, d),
          /--port \$PORT/,
        );
      },
    },
    {
      name: "express-backend",
      setup: async (d) => {
        await createFakeInstalledNodeModules(path.join(d, "node_modules"));
        await fs.writeFile(path.join(d, "server.js"), "console.log('hi');", "utf8");
        await fs.writeFile(
          path.join(d, "package.json"),
          JSON.stringify({ scripts: { start: "node server.js" }, dependencies: { express: "^5.0.0" } }),
          "utf8",
        );
      },
      assertFn: (r) => {
        assert.equal(r.framework, "express");
        assert.equal(r.startPlan?.role, "backend");
      },
    },
    {
      name: "python-fastapi",
      setup: async (d) => {
        await fs.writeFile(path.join(d, "requirements.txt"), "fastapi==0.115.0\nuvicorn==0.30.0\n", "utf8");
        await fs.writeFile(path.join(d, "main.py"), "from fastapi import FastAPI\napp = FastAPI()\n", "utf8");
      },
      assertFn: (r) => {
        assert.equal(r.framework, "python-fastapi");
        assert.match(String(r.startPlan?.command), /uvicorn main:app --host 127\.0\.0\.1 --port \$PORT/);
      },
    },
    {
      name: "python-flask",
      setup: async (d) => {
        await fs.writeFile(path.join(d, "requirements.txt"), "flask==3.0.0\n", "utf8");
        await fs.writeFile(path.join(d, "app.py"), "from flask import Flask\napp = Flask(__name__)\n", "utf8");
      },
      assertFn: (r) => {
        assert.equal(r.framework, "python-flask");
        assert.match(String(r.startPlan?.command), /FLASK_APP=app\.py python3 -m flask run --host=127\.0\.0\.1 --port=\$PORT/);
      },
    },
    {
      name: "python-django",
      setup: async (d) => {
        await fs.writeFile(path.join(d, "manage.py"), "#!/usr/bin/env python3\n", "utf8");
        await fs.writeFile(path.join(d, "requirements.txt"), "django==5.1\n", "utf8");
      },
      assertFn: (r) => {
        assert.equal(r.framework, "python-django");
        assert.match(String(r.startPlan?.command), /manage\.py runserver 127\.0\.0\.1:\$PORT/);
      },
    },
    {
      name: "fullstack-split",
      setup: async (d) => {
        await createFakeInstalledNodeModules(path.join(d, "frontend", "node_modules"));
        await createFakeInstalledNodeModules(path.join(d, "backend", "node_modules"));
        await fs.writeFile(
          path.join(d, "frontend", "package.json"),
          JSON.stringify({ scripts: { dev: "vite" }, dependencies: { react: "^19.0.0" }, devDependencies: { vite: "^7.0.0" } }),
          "utf8",
        );
        await fs.writeFile(
          path.join(d, "backend", "package.json"),
          JSON.stringify({ scripts: { dev: "node server.js" }, dependencies: { express: "^5.0.0" } }),
          "utf8",
        );
      },
      assertFn: (r) => {
        assert.equal(r.isFullStack, true);
        assert.equal(r.rootSubdir, "frontend");
        assert.equal(r.backendSubdir, "backend");
        assert.equal(r.startPlan?.role, "frontend");
        assert.equal(r.backendStartPlan?.role, "backend");
      },
    },
    {
      name: "missing-deps",
      setup: async (d) => {
        await fs.writeFile(path.join(d, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n", "utf8");
        await fs.writeFile(
          path.join(d, "package.json"),
          JSON.stringify({ scripts: { dev: "vite" }, dependencies: { vite: "^7.0.0" } }),
          "utf8",
        );
      },
      assertFn: (r) => {
        assert.equal(r.missingDependencies, true);
        assert.equal(r.installCommand, "pnpm install");
      },
    },
  ];

  for (const tc of fixtureCases) {
    const dir = await createTempProjectDir(`detector-${tc.name}`);
    await tc.setup(dir);
    const detected = await detectPreviewProjectRuntime(dir);
    tc.assertFn(detected, dir);
  }
});

test("REAL (2/20): Launches real Vite dev server on dynamic port, rewrites /@vite/client & HMR WebSocket, and updates DOM without full reload", async () => {
  const projectId = "phase8-real-vite";
  const dir = await createTempProjectDir(projectId);
  await copyJailedNodePackages(path.join(dir, "node_modules"), ["vite"]);
  await fs.writeFile(
    path.join(dir, "package.json"),
    JSON.stringify({
      name: "real-vite-test",
      type: "module",
      scripts: { dev: "vite" },
      devDependencies: { vite: "^7.0.0" },
    }),
    "utf8",
  );
  await fs.writeFile(
    path.join(dir, "index.html"),
    `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Real Vite Phase8</title></head>
  <body>
    <div id="app">Loading</div>
    <script type="module" src="/main.js"></script>
  </body>
</html>`,
    "utf8",
  );
  await fs.writeFile(
    path.join(dir, "main.js"),
    `export function render() {
  document.getElementById("app").textContent = "VITE_HMR_V1";
}
render();
if (import.meta.hot) {
  import.meta.hot.accept();
}`,
    "utf8",
  );

  try {
    const info = await getErenPreviewProjectInfo(ownerId, projectId);
    assert.equal(info.runtime.framework, "vite");
    assert.equal(info.runtime.hmrSupported, true);
    assert.equal(info.runtime.missingDependencies, false);

    const t0 = performance.now();
    const started = await startProcessWithPort({
      userId: ownerId,
      projectId,
      name: info.runtime.startPlan.name,
      command: info.runtime.startPlan.command,
      cwd: info.runtime.startPlan.cwd,
      isPreviewServer: true,
      role: info.runtime.startPlan.role,
      framework: info.runtime.framework,
      probePath: info.runtime.startPlan.probePath,
      readinessTimeoutMs: 25_000,
    });
    benchmarkMetrics.viteColdStartMs = Number((performance.now() - t0).toFixed(1));
    assert.ok(started.port > 0);
    assert.notEqual(started.port, 3000);
    assert.notEqual(started.port, 5173);

    const { token } = createErenPreviewToken({ ownerId, projectId });
    const latencies = [];
    let html = "";
    for (let i = 0; i < 12; i += 1) {
      const r0 = performance.now();
      const res = await fetch(`${proxyBaseUrl}/api/eren/preview/${encodeURIComponent(token)}/`);
      latencies.push(performance.now() - r0);
      assert.equal(res.status, 200);
      if (i === 0) html = await res.text();
    }
    latencies.sort((a, b) => a - b);
    benchmarkMetrics.httpProxyP50Ms = percentile(latencies, 50);
    benchmarkMetrics.httpProxyP95Ms = percentile(latencies, 95);

    assert.equal(
      html.includes(`/api/eren/preview/${encodeURIComponent(token)}/@vite/client`) ||
        html.includes(`/@vite/client`),
      true,
    );
    assert.match(html, /data-eren-preview-bridge="1"/);

    // Fetch Vite client module and /node_modules/vite/dist/client/env.mjs via proxy (HTTP 200, not 403!)
    const viteClientRes = await fetch(
      `${proxyBaseUrl}/api/eren/preview/${encodeURIComponent(token)}/@vite/client`,
    );
    assert.equal(viteClientRes.status, 200);
    assert.match(viteClientRes.headers.get("content-type") ?? "", /javascript/);
    const viteClientJs = await viteClientRes.text();
    const wsTokenMatch = /const\s+wsToken\s*=\s*["']([^"']+)["']/.exec(viteClientJs);
    assert.ok(wsTokenMatch && wsTokenMatch[1], "Vite client must expose wsToken");
    const wsTokenQuery = `?token=${encodeURIComponent(wsTokenMatch[1])}`;

    const viteEnvRes = await fetch(
      `${proxyBaseUrl}/api/eren/preview/${encodeURIComponent(token)}/node_modules/vite/dist/client/env.mjs`,
    );
    assert.equal(viteEnvRes.status, 200, "Active Vite proxy must serve /node_modules/vite/dist/client/env.mjs");
    assert.equal(
      safePreviewRelativePath("node_modules/.vite/deps/react.js", { forDevServerProxy: true }),
      "node_modules/.vite/deps/react.js",
    );
    assert.throws(() => safePreviewRelativePath("node_modules/.vite/deps/react.js"), /Unsafe or blocked/);
    const blockedEnvRes = await fetch(
      `${proxyBaseUrl}/api/eren/preview/${encodeURIComponent(token)}/.env`,
    );
    assert.equal(blockedEnvRes.status, 403, "Active proxy must still reject .env secrets");

    // Verify WebSocket Origin protection (untrusted Origin rejected 403 before upstream Vite)
    await assert.rejects(
      () =>
        new Promise((resolve, reject) => {
          const evilWs = new WebSocket(
            `${proxyWsUrl}/api/eren/preview/${encodeURIComponent(token)}/${wsTokenQuery}`,
            "vite-hmr",
            { origin: "https://evil.example" },
          );
          evilWs.on("open", () => {
            evilWs.close();
            resolve("unexpected-open");
          });
          evilWs.on("unexpected-response", (_req, res) => {
            reject(new Error(`HTTP_${res.statusCode}`));
          });
          evilWs.on("error", reject);
        }),
      /HTTP_403/,
    );

    // Verify real WebSocket HMR connection via proxy (Origin: null simulates opaque sandbox iframe!)
    const hmrMessages = [];
    const ws = new WebSocket(
      `${proxyWsUrl}/api/eren/preview/${encodeURIComponent(token)}/${wsTokenQuery}`,
      "vite-hmr",
      { origin: "null" },
    );
    ws.on("message", (buf) => {
      hmrMessages.push(buf.toString("utf8"));
    });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("WS HMR connect timeout")), 6_000);
      ws.on("open", () => {
        clearTimeout(timer);
        resolve();
      });
      ws.on("unexpected-response", (_req, res) => {
        clearTimeout(timer);
        reject(new Error(`WS unexpected HTTP_${res.statusCode}`));
      });
      ws.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    // Request /main.js via proxy so Vite registers main.js in its HMR moduleGraph
    const mainJsRes = await fetch(
      `${proxyBaseUrl}/api/eren/preview/${encodeURIComponent(token)}/main.js`,
    );
    assert.equal(mainJsRes.status, 200);
    assert.match(await mainJsRes.text(), /VITE_HMR_V1/);

    // Wait briefly for initial Vite "connected" handshake before modifying main.js
    for (let i = 0; i < 20; i += 1) {
      if (hmrMessages.some((m) => m.includes('"connected"'))) break;
      await new Promise((r) => setTimeout(r, 40));
    }

    // Mutate main.js and measure real Vite HMR update notification arrival time
    const hmrT0 = performance.now();
    await fs.writeFile(
      path.join(dir, "main.js"),
      `export function render() {
  document.getElementById("app").textContent = "VITE_HMR_V2";
}
render();
if (import.meta.hot) {
  import.meta.hot.accept();
}`,
      "utf8",
    );

    let updateMsg;
    for (let i = 0; i < 60; i += 1) {
      updateMsg = hmrMessages.find((m) => m.includes('"update"') || m.includes('"full-reload"'));
      if (updateMsg) break;
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.ok(updateMsg, `Expected real Vite HMR update message, got: ${JSON.stringify(hmrMessages)}`);
    benchmarkMetrics.viteHmrLatencyMs = Number((performance.now() - hmrT0).toFixed(1));
    ws.close();

    // Transient Vite config timestamp files must NOT mark the running dev server stale
    const previewEvents = [];
    const unsubPreview = await subscribeErenPreviewEvents({
      ownerId,
      projectId,
      onEvent: (ev) => previewEvents.push(ev),
    });
    try {
      notifyErenPreviewFileChanged(
        ownerId,
        projectId,
        "vite.config.ts.timestamp-1795856323078-e55bc2984824b.mjs",
        60,
      );
      await new Promise((r) => setTimeout(r, 150));
      const postInfo = await getErenPreviewProjectInfo(ownerId, projectId, { probeHttp: true });
      assert.equal(postInfo.diagnostics.httpHealthStatus, "healthy");
      assert.equal(postInfo.diagnostics.httpStatusCode, 200);
      assert.equal(
        postInfo.diagnostics.stale,
        false,
        `Vite timestamp temp file must not trigger stale warning (got ${postInfo.diagnostics.staleReason})`,
      );
      assert.equal(
        previewEvents.some((e) => e.type === "file_changed"),
        false,
        "Vite timestamp temp file must not emit file_changed reload",
      );
    } finally {
      unsubPreview();
    }
  } finally {
    stopProcessesForProject(projectId, ownerId);
  }
});

test("REAL (3/20): Full-stack dual-process (frontend + Express backend) routes /api/* and /ws seamlessly via proxy with cookie scoping", async () => {
  const projectId = "phase8-real-fullstack";
  const dir = await createTempProjectDir(projectId);
  await createFakeInstalledNodeModules(path.join(dir, "frontend", "node_modules"));
  await copyJailedNodePackages(path.join(dir, "backend", "node_modules"), ["express", "ws"]);

  await fs.writeFile(
    path.join(dir, "frontend", "package.json"),
    JSON.stringify({
      name: "fs-frontend",
      scripts: { dev: "node fe.mjs" },
      dependencies: { react: "^19.0.0" },
    }),
    "utf8",
  );
  await fs.writeFile(
    path.join(dir, "frontend", "fe.mjs"),
    `import http from "node:http";
const s = http.createServer((req, res) => {
  res.setHeader("Content-Type", "text/html");
  res.end('<html><body><h1>FS_FRONTEND</h1><script>fetch("/api/hello")</script></body></html>');
});
s.listen(Number(process.env.PORT), "127.0.0.1", () => console.log("FE_READY_" + process.env.PORT));`,
    "utf8",
  );

  await fs.writeFile(
    path.join(dir, "backend", "package.json"),
    JSON.stringify({
      name: "fs-backend",
      scripts: { dev: "node be.mjs" },
      dependencies: { express: "^5.0.0" },
    }),
    "utf8",
  );
  await fs.writeFile(
    path.join(dir, "backend", "be.mjs"),
    `import http from "node:http";
import express from "express";
import { WebSocketServer } from "ws";
const app = express();
app.get("/api/hello", (_req, res) => {
  res.setHeader("Set-Cookie", ["app_tok=ok; Path=/", "cosmic_session=strip; Path=/"]);
  res.json({ ok: true, source: "EXPRESS_BACKEND" });
});
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });
wss.on("connection", (ws) => {
  ws.on("message", (d) => ws.send("ECHO:" + d.toString()));
});
server.listen(Number(process.env.PORT), "127.0.0.1", () => console.log("BE_READY_" + process.env.PORT));`,
    "utf8",
  );

  try {
    const info = await getErenPreviewProjectInfo(ownerId, projectId);
    assert.equal(info.runtime.isFullStack, true);
    assert.ok(info.runtime.startPlan);
    assert.ok(info.runtime.backendStartPlan);

    const be = await startProcessWithPort({
      userId: ownerId,
      projectId,
      name: info.runtime.backendStartPlan.name,
      command: info.runtime.backendStartPlan.command,
      cwd: info.runtime.backendStartPlan.cwd,
      isPreviewServer: true,
      role: "backend",
      framework: "express",
      probePath: "/api/hello",
    });
    const fe = await startProcessWithPort({
      userId: ownerId,
      projectId,
      name: info.runtime.startPlan.name,
      command: info.runtime.startPlan.command,
      cwd: info.runtime.startPlan.cwd,
      isPreviewServer: true,
      role: "frontend",
      framework: info.runtime.framework,
      probePath: "/",
    });
    assert.notEqual(be.port, fe.port);
    assert.equal(getBackendProcessForProject(projectId, ownerId)?.port, be.port);

    const { token } = createErenPreviewToken({ ownerId, projectId });
    const feRes = await fetch(`${proxyBaseUrl}/api/eren/preview/${encodeURIComponent(token)}/`);
    assert.equal(feRes.status, 200);
    assert.match(await feRes.text(), /FS_FRONTEND/);

    const apiRes = await fetch(
      `${proxyBaseUrl}/api/eren/preview/${encodeURIComponent(token)}/api/hello`,
    );
    assert.equal(apiRes.status, 200);
    const setCookie = apiRes.headers.get("set-cookie") ?? "";
    assert.match(setCookie, /app_tok=ok/);
    assert.doesNotMatch(setCookie, /cosmic_session=/);
    const apiJson = await apiRes.json();
    assert.equal(apiJson.source, "EXPRESS_BACKEND");

    // Test real /ws echo routed to backend process & measure round-trip latency
    const ws = new WebSocket(`${proxyWsUrl}/api/eren/preview/${encodeURIComponent(token)}/ws`, {
      origin: proxyBaseUrl,
    });
    const echoResult = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("WS echo timeout")), 5_000);
      let tWs = 0;
      ws.on("open", () => {
        tWs = performance.now();
        ws.send("PING_PHASE8");
      });
      ws.on("message", (data) => {
        benchmarkMetrics.wsEchoLatencyMs = Number((performance.now() - tWs).toFixed(2));
        clearTimeout(timer);
        ws.close();
        resolve(data.toString("utf8"));
      });
      ws.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    assert.equal(echoResult, "ECHO:PING_PHASE8");

    const diagInfo = await getErenPreviewProjectInfo(ownerId, projectId, { probeHttp: true });
    assert.equal(diagInfo.diagnostics.backendProcess?.port, be.port);
    assert.equal(diagInfo.diagnostics.backendProcess?.running, true);
  } finally {
    stopProcessesForProject(projectId, ownerId);
  }
});

test("REAL (4/20): Launches real Python web server (`python3 -m http.server $PORT`) dynamically and proxies response", async () => {
  const projectId = "phase8-real-python";
  const dir = await createTempProjectDir(projectId);
  await fs.writeFile(
    path.join(dir, "app.py"),
    "from http.server import HTTPServer\nprint('python web placeholder')\n",
    "utf8",
  );
  await fs.writeFile(
    path.join(dir, "index.html"),
    "<html><body><h1>PYTHON_LIVE_OK</h1></body></html>",
    "utf8",
  );

  try {
    const info = await getErenPreviewProjectInfo(ownerId, projectId);
    assert.equal(info.runtime.framework, "python-static");
    assert.ok(info.runtime.startPlan);
    const t0 = performance.now();
    const started = await startProcessWithPort({
      userId: ownerId,
      projectId,
      name: info.runtime.startPlan.name,
      command: info.runtime.startPlan.command,
      cwd: info.runtime.startPlan.cwd,
      isPreviewServer: true,
      role: info.runtime.startPlan.role,
      framework: info.runtime.framework,
      probePath: "/",
    });
    benchmarkMetrics.pythonColdStartMs = Number((performance.now() - t0).toFixed(1));
    assert.ok(started.port > 0);

    const { token } = createErenPreviewToken({ ownerId, projectId });
    const res = await fetch(`${proxyBaseUrl}/api/eren/preview/${encodeURIComponent(token)}/`);
    assert.equal(res.status, 200);
    assert.match(await res.text(), /PYTHON_LIVE_OK/);
  } finally {
    stopProcessesForProject(projectId, ownerId);
  }
});

test("REAL (5/20): Static SPA fallback routes extensionless paths to built dist/index.html while keeping missing .html as 404, plus HTTP Range 206 media streaming", async () => {
  const projectId = "phase8-static-spa-range";
  const dir = await createTempProjectDir(projectId);
  await fs.mkdir(path.join(dir, "dist"), { recursive: true });
  await fs.writeFile(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "built-spa", scripts: { build: "vite build" } }),
    "utf8",
  );
  await fs.writeFile(
    path.join(dir, "dist", "index.html"),
    "<html><body><div id='spa'>BUILT_SPA_ROOT</div></body></html>",
    "utf8",
  );
  await fs.writeFile(path.join(dir, "sample.mp4"), "0123456789ABCDEFGHIJ", "utf8");

  const { token } = createErenPreviewToken({ ownerId, projectId });
  const rootRes = await fetch(`${proxyBaseUrl}/api/eren/preview/${encodeURIComponent(token)}/`);
  assert.equal(rootRes.status, 200);
  assert.match(await rootRes.text(), /BUILT_SPA_ROOT/);

  // Extensionless CSR route falls back to dist/index.html
  const spaRouteRes = await fetch(
    `${proxyBaseUrl}/api/eren/preview/${encodeURIComponent(token)}/users/42/profile`,
  );
  assert.equal(spaRouteRes.status, 200);
  assert.match(await spaRouteRes.text(), /BUILT_SPA_ROOT/);

  // Explicit .html 404 still returns 404
  const missingHtml = await fetch(
    `${proxyBaseUrl}/api/eren/preview/${encodeURIComponent(token)}/does-not-exist.html`,
  );
  assert.equal(missingHtml.status, 404);

  // HTTP Range streaming
  const rangeRes = await fetch(
    `${proxyBaseUrl}/api/eren/preview/${encodeURIComponent(token)}/sample.mp4`,
    { headers: { Range: "bytes=0-9" } },
  );
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get("accept-ranges"), "bytes");
  assert.equal(rangeRes.headers.get("content-range"), "bytes 0-9/20");
  assert.equal(await rangeRes.text(), "0123456789");

  const badRange = await fetch(
    `${proxyBaseUrl}/api/eren/preview/${encodeURIComponent(token)}/sample.mp4`,
    { headers: { Range: "bytes=100-200" } },
  );
  assert.equal(badRange.status, 416);
});

test("REAL (6/20): Handles EADDRINUSE auto port retry, failure log diagnosis, and non-HMR stale invalidation", async () => {
  const projectId = "phase8-eaddrinuse-stale";
  await createTempProjectDir(projectId);

  // Occupy a busy port briefly with an external server to confirm startProcessWithPort allocates cleanly and starts
  const blocker = http.createServer((_req, res) => res.end("busy"));
  await new Promise((resolve) => blocker.listen(0, "127.0.0.1", resolve));
  const occupiedPort = blocker.address().port;

  try {
    // Pass a script that simulates EADDRINUSE only on first run (when relative .retried flag absent) then binds $PORT on retry
    const dir = workspacePath(ownerId, projectId);
    await fs.writeFile(
      path.join(dir, "server.mjs"),
      `import http from "node:http";
import fs from "node:fs";
const flag = ".retried";
if (!fs.existsSync(flag)) {
  fs.writeFileSync(flag, "1");
  console.error("Error: listen EADDRINUSE: address already in use 127.0.0.1:${occupiedPort}");
  process.exit(1);
}
const s = http.createServer((_req, res) => { res.setHeader("Content-Type", "text/html"); res.end("RECOVERED_OK"); });
s.listen(Number(process.env.PORT), "127.0.0.1", () => console.log("READY_" + process.env.PORT));`,
      "utf8",
    );

    const started = await startProcessWithPort({
      userId: ownerId,
      projectId,
      name: "eren-preview-dev",
      command: "node server.mjs",
      isPreviewServer: true,
      role: "backend",
      probePath: "/",
    });
    assert.ok(started.port > 0);
    assert.notEqual(started.port, occupiedPort);
    const probe = await probeHttpEndpoint("127.0.0.1", started.port, "/", 1000);
    assert.equal(probe.ok, true);
    assert.equal(probe.statusCode, 200);

    markProjectProcessesStale(projectId, ownerId, "vite.config.ts changed; restart recommended");
    const staleInfo = await getErenPreviewProjectInfo(ownerId, projectId);
    assert.equal(staleInfo.diagnostics.stale, true);
    assert.match(String(staleInfo.diagnostics.staleReason), /vite\.config\.ts/);

    const diagErr = diagnoseProcessFailureLogs([
      "Error: Cannot find module 'react-router-dom'",
      "Require stack: /app/index.js",
    ]);
    assert.match(String(diagErr), /react-router-dom/);
    const checked = await checkProcessHealth(projectId, ownerId, "eren-preview-dev");
    assert.equal(checked?.httpHealthStatus, "healthy");
  } finally {
    stopProcessesForProject(projectId, ownerId);
    await new Promise((resolve) => blocker.close(resolve));
  }
});

test("REAL (7/20): Headless Chromium verifies active running server, sandboxed iframe localStorage shim, and desktop/mobile checks + preview_diagnostics tool", async () => {
  const projectId = "phase8-real-chromium";
  const dir = await createTempProjectDir(projectId);
  await fs.writeFile(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "chromium-live", scripts: { dev: "node app.mjs" } }),
    "utf8",
  );
  await fs.writeFile(
    path.join(dir, "app.mjs"),
    `import http from "node:http";
const server = http.createServer((req, res) => {
  if (req.url === "/api/ping") {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ ok: true, pong: 42 }));
    return;
  }
  if (req.url === "/api/echo" && req.method === "POST") {
    let body = "";
    req.on("data", (c) => { body += c.toString("utf8"); });
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ echoed: JSON.parse(body || "{}").msg || "" }));
    });
    return;
  }
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.end(\`<!doctype html>
<html>
  <head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Chromium Live</title></head>
  <body style="margin:0;padding:24px;font-family:sans-serif;background:#101418;color:#f3f4f6;">
    <main><h1>CHROMIUM_LIVE_SERVER</h1><p id="store-out">pending</p><p id="api-out">pending</p><p id="post-out">pending</p></main>
    <script>
      localStorage.setItem("eren_test_key", "SHIM_OK");
      document.getElementById("store-out").textContent = localStorage.getItem("eren_test_key");
      fetch("/api/ping").then(r => r.json()).then(d => {
        document.getElementById("api-out").textContent = "PONG_" + d.pong;
      });
      fetch("/api/echo", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ msg: "POST_OK" })
      }).then(r => r.json()).then(d => {
        document.getElementById("post-out").textContent = d.echoed;
      });
    </script>
  </body>
</html>\`);
});
server.listen(Number(process.env.PORT), "127.0.0.1", () => console.log("CHROMIUM_READY_" + process.env.PORT));`,
    "utf8",
  );

  try {
    await startProcessWithPort({
      userId: ownerId,
      projectId,
      name: "eren-preview-dev",
      command: "node app.mjs",
      isPreviewServer: true,
      role: "backend",
      probePath: "/",
    });

    const desktopCheck = await executeErenPreviewCheck({
      workspaceOwnerId: ownerId,
      projectId,
      viewport: "desktop",
    });
    assert.equal(desktopCheck.ok, true);
    assert.equal(desktopCheck.previewServerUsed, true);
    assert.equal(desktopCheck.targetSource, "active_dev_server");
    assert.equal(desktopCheck.device, "1440px");
    assert.equal(desktopCheck.consoleErrors.length, 0);

    const mobileShot = await executeErenPreviewScreenshot({
      workspaceOwnerId: ownerId,
      projectId,
      viewport: "mobile",
    });
    assert.equal(mobileShot.ok, true);
    assert.equal(mobileShot.targetSource, "active_dev_server");
    assert.equal(mobileShot.device, "390px");
    assert.ok(Array.isArray(mobileShot.screenshots) && mobileShot.screenshots.length > 0);
    assert.ok(mobileShot.screenshots[0].byteLength > 100);

    // Also verify sandboxed iframe execution (NO allow-same-origin) in real Chromium using proxy!
    const chromePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
    if (chromePath && existsSync(chromePath)) {
      const { chromium } = await import("playwright-core");
      const browser = await chromium.launch({
        executablePath: chromePath,
        headless: true,
        args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
      });
      try {
        const page = await browser.newPage();
        const pageErrors = [];
        page.on("pageerror", (e) => pageErrors.push(e.message));
        const { token } = createErenPreviewToken({ ownerId, projectId });
        const iframeSrc = `${proxyBaseUrl}/api/eren/preview/${encodeURIComponent(token)}/`;
        await page.setContent(
          `<iframe sandbox="allow-scripts allow-forms allow-modals allow-popups" src="${iframeSrc}" style="width:800px;height:600px"></iframe>`,
        );
        const frame =
          page.mainFrame().childFrames()[0] ??
          page.frames().find((f) => f.url().includes("/api/eren/preview/"));
        assert.ok(frame, "Sandboxed iframe frame must load");
        await frame.waitForFunction(
          () =>
            document.getElementById("store-out")?.textContent === "SHIM_OK" &&
            document.getElementById("api-out")?.textContent === "PONG_42" &&
            document.getElementById("post-out")?.textContent === "POST_OK",
          { timeout: 6_000 },
        );
        assert.equal(pageErrors.length, 0);
        assert.doesNotMatch(EREN_PREVIEW_CSP, /allow-same-origin/i);
      } finally {
        await browser.close();
      }
    }

    // Verify preview_diagnostics Eren tool returns structured health & runtime info without mutating/popups
    const session = createInitialErenSessionState({
      id: "sess-p8-diag",
      ownerId,
      workspaceOwnerId: ownerId,
      workspaceId: `ws:${projectId}`,
      projectId,
      task: "Check preview diagnostics",
    });
    const diagCall = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "preview_diagnostics",
      args: {},
    });
    assert.equal(diagCall.ok, true);
    const parsed = diagCall.result;
    assert.equal(parsed.ok, true);
    assert.equal(parsed.devServer.running, true);
    assert.equal(parsed.diagnostics.httpHealthStatus, "healthy");
  } finally {
    stopProcessesForProject(projectId, ownerId);
  }
});

test("REAL (8/20): Sandboxed iframe normalizes SPA paths (/, /index.html, /sub), shims document.cookie, resolves dynamic assets & Request/fetch, safe __EREN_RELOAD__, and blocks cross-token proxy escape", async () => {
  const projectId = "phase8-spa-cookie-assets";
  const dir = await createTempProjectDir(projectId);
  await fs.writeFile(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "spa-cookie-assets", scripts: { dev: "node app.mjs" } }),
    "utf8",
  );
  await fs.writeFile(
    path.join(dir, "app.mjs"),
    `import http from "node:http";
const png1x1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");
const server = http.createServer((req, res) => {
  const urlPath = (req.url || "/").split("?")[0];
  if (urlPath === "/logo.png" || urlPath === "/sub/badge.png") {
    res.setHeader("Content-Type", "image/png");
    res.end(png1x1);
    return;
  }
  if (urlPath === "/data/hello.json") {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ greeting: "SPA_DATA_OK" }));
    return;
  }
  if (urlPath === "/assets/app.js") {
    res.setHeader("Content-Type", "application/javascript; charset=utf-8");
    res.end("window.__TRIGGER_SAFE_RELOAD__ = function(){ location.reload(); };");
    return;
  }
  if (urlPath === "/sub/page.html") {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end('<!doctype html><html><body><h1 id="sub-title">SUB_PAGE_OK</h1><img id="sub-img" src="badge.png"></body></html>');
    return;
  }
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.end(\`<!doctype html>
<html>
  <head><meta charset="utf-8"><title>SPA Proxy Verification</title></head>
  <body style="background:#0a0b0e;color:#fff;">
    <div id="app-root">booting</div>
    <p id="cookie-out">pending</p>
    <p id="data-out">pending</p>
    <p id="req-out">pending</p>
    <p id="scope-out">pending</p>
    <a id="sub-link" href="/sub/page.html">Go Sub</a>
    <script src="/assets/app.js"></script>
    <script>
      var p = location.pathname;
      if (p === "/" || p === "/about") {
        document.getElementById("app-root").textContent = "SPA_ROUTE_OK:" + p;
      } else {
        document.getElementById("app-root").textContent = "ROUTER_MISMATCH:" + p;
      }
      document.cookie = "eren_theme=cyberlux; path=/";
      document.getElementById("cookie-out").textContent = document.cookie;
      fetch("/data/hello.json").then(function(r){ return r.json(); }).then(function(d){
        document.getElementById("data-out").textContent = d.greeting;
      });
      fetch(new Request("/data/hello.json")).then(function(r){ return r.json(); }).then(function(d){
        document.getElementById("req-out").textContent = d.greeting + "_REQ";
      });
      try {
        window.__EREN_RESOLVE_API_URL__("/api/eren/preview/other-token-999/secret");
        document.getElementById("scope-out").textContent = "ESCAPED";
      } catch (err) {
        document.getElementById("scope-out").textContent = String(err && err.message || err);
      }
      var dynImg = document.createElement("img");
      dynImg.id = "dyn-logo";
      dynImg.src = "/logo.png";
      document.body.appendChild(dynImg);
    </script>
  </body>
</html>\`);
});
server.listen(Number(process.env.PORT), "127.0.0.1", () => console.log("SPA_READY_" + process.env.PORT));`,
    "utf8",
  );

  try {
    await startProcessWithPort({
      userId: ownerId,
      projectId,
      name: "eren-preview-dev",
      command: "node app.mjs",
      isPreviewServer: true,
      role: "frontend",
      probePath: "/",
    });

    const chromePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
    assert.ok(chromePath && existsSync(chromePath), "Chromium must be available for iframe regression test");
    const { chromium } = await import("playwright-core");
    const browser = await chromium.launch({
      executablePath: chromePath,
      headless: true,
      args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
    });
    try {
      const page = await browser.newPage();
      const pageErrors = [];
      page.on("pageerror", (e) => pageErrors.push(e.message));
      const { token } = createErenPreviewToken({ ownerId, projectId });
      // Intentionally load /index.html to prove previewContextScript normalizes /index.html -> /
      const iframeSrc = `${proxyBaseUrl}/api/eren/preview/${encodeURIComponent(token)}/index.html?_r=1`;
      const requestedUrls = [];
      page.on("request", (req) => {
        if (req.isNavigationRequest()) requestedUrls.push(req.url());
      });
      await page.setContent(
        `<iframe sandbox="allow-scripts allow-forms allow-modals allow-popups" src="${iframeSrc}" style="width:800px;height:600px"></iframe>`,
      );
      const frame =
        page.mainFrame().childFrames()[0] ??
        page.frames().find((f) => f.url().includes("/api/eren/preview/"));
      assert.ok(frame, "Sandboxed SPA iframe frame must load");
      await frame.waitForFunction(
        () =>
          document.getElementById("app-root")?.textContent === "SPA_ROUTE_OK:/" &&
          String(document.getElementById("cookie-out")?.textContent || "").includes("eren_theme=cyberlux") &&
          document.getElementById("data-out")?.textContent === "SPA_DATA_OK" &&
          document.getElementById("req-out")?.textContent === "SPA_DATA_OK_REQ" &&
          String(document.getElementById("scope-out")?.textContent || "").includes("PREVIEW_URL_SCOPE_VIOLATION") &&
          document.getElementById("dyn-logo")?.complete === true &&
          (document.getElementById("dyn-logo")?.naturalWidth || 0) > 0,
        { timeout: 8_000 },
      );

      // Verify rewritten location.reload() requests the preview proxy URL instead of navigating to host /
      const navCountBeforeReload = requestedUrls.length;
      await frame.evaluate(() => {
        window.__TRIGGER_SAFE_RELOAD__();
      });
      await frame.waitForFunction(
        () => document.getElementById("app-root")?.textContent === "SPA_ROUTE_OK:/",
        { timeout: 8_000 },
      );
      const reloadNavUrl = requestedUrls.slice(navCountBeforeReload).find((u) => u.includes("/api/eren/preview/"));
      assert.ok(reloadNavUrl, "Rewritten location.reload() must navigate via /api/eren/preview/ proxy");
      assert.equal(
        requestedUrls.slice(navCountBeforeReload).some((u) => new URL(u).pathname === "/"),
        false,
        "Rewritten location.reload() must NOT escape to host /",
      );

      // Verify plain <a href="/sub/page.html"> stays inside preview proxy and relative img badge.png loads 200
      await frame.click("#sub-link");
      await frame.waitForFunction(
        () =>
          document.getElementById("sub-title")?.textContent === "SUB_PAGE_OK" &&
          document.getElementById("sub-img")?.complete === true &&
          (document.getElementById("sub-img")?.naturalWidth || 0) > 0,
        { timeout: 8_000 },
      );
      assert.equal(pageErrors.length, 0);
    } finally {
      await browser.close();
    }
  } finally {
    stopProcessesForProject(projectId, ownerId);
  }
});
