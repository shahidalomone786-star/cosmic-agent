import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const testWorkspaceRoot = await fs.mkdtemp(path.join(tmpdir(), "eren-6b-api-"));
const outsideSecretDir = await fs.mkdtemp(path.join(tmpdir(), "eren-6b-secret-"));
await fs.writeFile(path.join(outsideSecretDir, "secret.txt"), "TOP_SECRET_OUTSIDE", "utf8");

process.env.COSMIC_WORKSPACE_ROOT = testWorkspaceRoot;

const {
  EREN_PREVIEW_CSP,
  createErenPreviewHttpHandler,
  createErenPreviewToken,
  executeErenPreviewCheck,
  executeErenPreviewScreenshot,
  getErenPreviewProjectInfo,
  getRunningProcessForProject,
  listPreviewWorkspaceTree,
  notifyErenPreviewFileChanged,
  startProcessWithPort,
  stopProcess,
  subscribeErenPreviewEvents,
  verifyErenPreviewToken,
} = await import("../test-dist/eren.mjs");

const { workspacePath } = await import("../test-dist/local-workspace.mjs");

const ownerId = "user-preview-1";
const projectId = "proj-preview-6b";
const otherProjectId = "proj-other-6b";
const projDir = workspacePath(ownerId, projectId);

let server;
let baseUrl = "";

before(async () => {
  await fs.mkdir(path.join(projDir, "assets"), { recursive: true });
  await fs.mkdir(path.join(projDir, "sub"), { recursive: true });
  await fs.mkdir(path.join(projDir, ".git"), { recursive: true });

  await fs.writeFile(
    path.join(projDir, "index.html"),
    `<!doctype html>
<html>
  <head><title>Eren 6B Test</title><link rel="stylesheet" href="assets/style.css"></head>
  <body>
    <h1>Hello Eren Preview</h1>
    <script src="assets/app.js"></script>
  </body>
</html>`,
    "utf8",
  );
  await fs.writeFile(
    path.join(projDir, "about.html"),
    "<html><body><h2>About Page</h2></body></html>",
    "utf8",
  );
  await fs.writeFile(
    path.join(projDir, "assets", "style.css"),
    "body { background: #111; color: #eee; }",
    "utf8",
  );
  await fs.writeFile(
    path.join(projDir, "assets", "app.js"),
    "console.log('app loaded');",
    "utf8",
  );
  await fs.writeFile(
    path.join(projDir, "assets", "logo.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>',
    "utf8",
  );
  await fs.writeFile(path.join(projDir, "sub", "note.txt"), "hello sub", "utf8");
  await fs.writeFile(path.join(projDir, ".env"), "SECRET_KEY=leaked", "utf8");
  await fs.writeFile(path.join(projDir, ".git", "config"), "[core]\n", "utf8");
  await fs.writeFile(path.join(projDir, "private.pem"), "PRIVATE KEY", "utf8");

  // External symlink + dangling external symlink inside project directory
  await fs.symlink(
    path.join(outsideSecretDir, "secret.txt"),
    path.join(projDir, "escape-link.txt"),
  );
  await fs.symlink(
    path.join(outsideSecretDir, "nonexistent-target.txt"),
    path.join(projDir, "broken-escape-link.txt"),
  );

  const handler = createErenPreviewHttpHandler();
  server = createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  await fs.rm(testWorkspaceRoot, { recursive: true, force: true });
  await fs.rm(outsideSecretDir, { recursive: true, force: true });
});

test("EREN 6B CSP constant omits allow-same-origin", () => {
  assert.equal(
    EREN_PREVIEW_CSP,
    "sandbox allow-scripts allow-forms allow-modals allow-popups",
  );
  assert.doesNotMatch(EREN_PREVIEW_CSP, /allow-same-origin/i);
});

test("preview token verification enforces scope, signature integrity, and expiry", async () => {
  const { token } = createErenPreviewToken({ ownerId, projectId, ttlMs: 5_000 });
  const verified = verifyErenPreviewToken(token);
  assert.equal(verified.valid, true);
  assert.equal(verified.ownerId, ownerId);
  assert.equal(verified.projectId, projectId);

  const [b64, sig] = token.split(".");
  assert.ok(b64 && sig);
  const tamperedSig = `${b64}.${sig.slice(0, -2)}XX`;
  assert.equal(verifyErenPreviewToken(tamperedSig).valid, false);

  const { token: shortToken } = createErenPreviewToken({
    ownerId,
    projectId,
    ttlMs: 100,
    nowMs: Date.now() - 10_000,
  });
  assert.equal(verifyErenPreviewToken(shortToken).valid, false);

  // Scope check against another project token
  const { token: otherToken } = createErenPreviewToken({ ownerId, projectId: otherProjectId });
  const otherRes = await fetch(`${baseUrl}/api/eren/preview/${encodeURIComponent(otherToken)}/index.html`);
  assert.equal(otherRes.status, 404); // otherProject workspace has no index.html
  assert.doesNotMatch(await otherRes.text(), /Hello Eren Preview/);
});

test("preview server serves files with MIME types, directory index, friendly 404, console bridge, and required headers", async () => {
  const { token } = createErenPreviewToken({ ownerId, projectId });
  const rootUrl = `${baseUrl}/api/eren/preview/${encodeURIComponent(token)}`;

  // 302 redirect from /<token> -> /<token>/ preserves security headers
  const redirectRes = await fetch(`${rootUrl}?_r=1`, { redirect: "manual" });
  assert.equal(redirectRes.status, 302);
  assert.equal(redirectRes.headers.get("content-security-policy"), EREN_PREVIEW_CSP);
  assert.equal(redirectRes.headers.get("x-content-type-options"), "nosniff");
  assert.equal(redirectRes.headers.get("cache-control"), "no-store");

  // Index HTML gets injected console bridge + security headers
  const htmlRes = await fetch(`${rootUrl}/index.html`);
  assert.equal(htmlRes.status, 200);
  assert.match(htmlRes.headers.get("content-type") || "", /^text\/html/);
  assert.equal(htmlRes.headers.get("content-security-policy"), EREN_PREVIEW_CSP);
  assert.equal(htmlRes.headers.get("x-content-type-options"), "nosniff");
  assert.equal(htmlRes.headers.get("cache-control"), "no-store");
  const htmlBody = await htmlRes.text();
  assert.match(htmlBody, /Hello Eren Preview/);
  assert.match(htmlBody, /data-eren-preview-bridge="1"/);
  assert.match(htmlBody, /resource_error/);
  assert.match(htmlBody, /unhandledrejection/);
  assert.match(htmlBody, /eren-preview-bridge/);

  // CSS & JS & SVG MIME types
  const cssRes = await fetch(`${rootUrl}/assets/style.css`);
  assert.equal(cssRes.status, 200);
  assert.match(cssRes.headers.get("content-type") || "", /^text\/css/);

  const jsRes = await fetch(`${rootUrl}/assets/app.js`);
  assert.equal(jsRes.status, 200);
  assert.match(jsRes.headers.get("content-type") || "", /javascript/);

  const svgRes = await fetch(`${rootUrl}/assets/logo.svg`);
  assert.equal(svgRes.status, 200);
  assert.match(svgRes.headers.get("content-type") || "", /image\/svg\+xml/);

  // Subdirectory index listing (when no sub/index.html exists)
  const dirRes = await fetch(`${rootUrl}/sub/`);
  assert.equal(dirRes.status, 200);
  const dirHtml = await dirRes.text();
  assert.match(dirHtml, /note\.txt/);

  // Friendly 404 HTML page with security headers
  const missingRes = await fetch(`${rootUrl}/does-not-exist.html`);
  assert.equal(missingRes.status, 404);
  assert.equal(missingRes.headers.get("content-security-policy"), EREN_PREVIEW_CSP);
  assert.equal(missingRes.headers.get("x-content-type-options"), "nosniff");
  assert.equal(missingRes.headers.get("cache-control"), "no-store");
  const missingHtml = await missingRes.text();
  assert.match(missingHtml, /404 — Page Not Found/);
  assert.match(missingHtml, /Page not found \(404\)/);
});

test("preview server blocks traversal, sensitive files, and symlink escapes (including broken symlinks)", async () => {
  const { token } = createErenPreviewToken({ ownerId, projectId });
  const rootUrl = `${baseUrl}/api/eren/preview/${encodeURIComponent(token)}`;

  const blockedPaths = [
    "/../outside.txt",
    "/%2e%2e/outside.txt",
    "/%252e%252e/outside.txt",
    "/.env",
    "/.git/config",
    "/private.pem",
    "/escape-link.txt",
    "/broken-escape-link.txt",
  ];

  for (const p of blockedPaths) {
    const res = await fetch(`${rootUrl}${p}`);
    assert.equal(res.status, 403, `expected 403 for blocked path ${p}, got ${res.status}`);
    assert.equal(res.headers.get("content-security-policy"), EREN_PREVIEW_CSP);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("cache-control"), "no-store");
    const text = await res.text();
    assert.doesNotMatch(text, /TOP_SECRET_OUTSIDE|SECRET_KEY=leaked|PRIVATE KEY/);
  }
});

test("preview file tree excludes blocked secrets/symlinks and live reload debounces bursts at 300ms", async () => {
  const tree = await listPreviewWorkspaceTree(ownerId, projectId);
  const treePaths = tree.map((n) => n.path);
  assert.ok(treePaths.includes("index.html"));
  assert.ok(treePaths.includes("assets/style.css"));
  assert.ok(!treePaths.some((p) => p.includes(".env") || p.includes(".git") || p.includes("private.pem") || p.includes("escape-link")));

  const events = [];
  const unsubscribe = await subscribeErenPreviewEvents({
    ownerId,
    projectId,
    onEvent: (ev) => events.push(ev),
  });

  try {
    notifyErenPreviewFileChanged(ownerId, projectId, "assets/style.css");
    notifyErenPreviewFileChanged(ownerId, projectId, "assets/app.js");
    notifyErenPreviewFileChanged(ownerId, projectId, "assets/style.css");
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(events.length, 0, "should still be debounced at 100ms");
    await new Promise((r) => setTimeout(r, 320));
    const fileEvents = events.filter((e) => e.type === "file_changed");
    assert.equal(fileEvents.length, 1, "burst should collapse into 1 debounced event");
    assert.deepEqual(fileEvents[0].paths.sort(), ["assets/app.js", "assets/style.css"]);
  } finally {
    unsubscribe();
  }
});

test("shell dev-server proxy forwards HTML with sandbox headers and injected console bridge, scopes Set-Cookie safely, and cleans up", async () => {
  const devProject = "proj-dev-proxy-6b";
  const devDir = workspacePath(ownerId, devProject);
  await fs.mkdir(devDir, { recursive: true });
  await fs.writeFile(
    path.join(devDir, "package.json"),
    JSON.stringify({ name: "fixture-dev", scripts: { dev: "node server.mjs" } }),
    "utf8",
  );

  // Confirm getErenPreviewProjectInfo reflects package.json dev script
  const prevMode = process.env.EREN_TERMINAL_MODE;
  process.env.EREN_TERMINAL_MODE = "shell";
  try {
    const info = await getErenPreviewProjectInfo(ownerId, devProject);
    assert.equal(info.hasDevScript, true);
    assert.equal(info.devScriptName, "dev");
    assert.equal(info.terminalMode, "shell");

    const script =
      "const http=require('http');const s=http.createServer((req,res)=>{res.setHeader('Set-Cookie',['upstream=scoped; Domain=evil.test; Path=/','cosmic_session=blocked; Path=/']);res.setHeader('Content-Type','text/html');res.end('<html><body><div>PROXY_OK</div></body></html>');});s.listen(Number(process.env.PORT),'127.0.0.1',()=>console.log('DEV_READY_'+process.env.PORT));";
    const started = await startProcessWithPort({
      userId: ownerId,
      projectId: devProject,
      name: "eren-preview-dev",
      command: `node -e "${script}"`,
    });
    assert.ok(started.port > 0);
    assert.ok(getRunningProcessForProject(devProject)?.running);

    // Wait briefly for child node HTTP server to bind port
    for (let i = 0; i < 20; i += 1) {
      const { token } = createErenPreviewToken({ ownerId, projectId: devProject });
      const res = await fetch(`${baseUrl}/api/eren/preview/${encodeURIComponent(token)}/`);
      if (res.status === 200) {
        assert.equal(res.headers.get("content-security-policy"), EREN_PREVIEW_CSP);
        assert.equal(res.headers.get("x-content-type-options"), "nosniff");
        assert.equal(res.headers.get("cache-control"), "no-store");
        const setCookie = res.headers.get("set-cookie") ?? "";
        assert.match(setCookie, /upstream=scoped/);
        assert.match(setCookie, new RegExp(`Path=/api/eren/preview/${encodeURIComponent(token).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
        assert.doesNotMatch(setCookie, /Domain=/i);
        assert.doesNotMatch(setCookie, /cosmic_session=/i);
        const body = await res.text();
        assert.match(body, /PROXY_OK/);
        assert.match(body, /data-eren-preview-bridge="1"/);
        return;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.fail("Dev server proxy did not return 200 in time");
  } finally {
    stopProcess({ userId: ownerId, projectId: devProject, name: "eren-preview-dev" });
    if (prevMode === undefined) delete process.env.EREN_TERMINAL_MODE;
    else process.env.EREN_TERMINAL_MODE = prevMode;
  }
});

test("5A preview_check and preview_screenshot use EREN 6B preview server and return device metadata", async () => {
  const checkRes = await executeErenPreviewCheck({
    workspaceOwnerId: ownerId,
    projectId,
    path: "index.html",
  });
  assert.equal(checkRes.ok, true);
  assert.equal(checkRes.previewServerUsed, true);
  assert.equal(checkRes.device, "390px");
  assert.equal(checkRes.entryPath, "index.html");
  assert.equal(Array.isArray(checkRes.consoleErrors), true);
  assert.equal(checkRes.consoleErrors.length, 0);

  const shotRes = await executeErenPreviewScreenshot({
    workspaceOwnerId: ownerId,
    projectId,
    path: "index.html",
  });
  assert.equal(shotRes.ok, true);
  assert.equal(shotRes.previewServerUsed, true);
  assert.equal(shotRes.device, "390px");
  assert.equal(shotRes.entryPath, "index.html");
});
