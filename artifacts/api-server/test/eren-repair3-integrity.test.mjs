import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { promises as fs, existsSync, symlinkSync, rmSync, writeFileSync } from "node:fs";
import http, { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import express from "express";

const prevWorkspaceRoot = process.env.COSMIC_WORKSPACE_ROOT;
const prevTerminalMode = process.env.EREN_TERMINAL_MODE;
const testWorkspaceRoot = await fs.mkdtemp(path.join(tmpdir(), "eren-repair3-ws-"));
process.env.COSMIC_WORKSPACE_ROOT = testWorkspaceRoot;
process.env.EREN_TERMINAL_MODE = "shell";
process.env.KEY_VAULT_MASTER_KEY =
  process.env.KEY_VAULT_MASTER_KEY || Buffer.alloc(32, 43).toString("base64");

const {
  EREN_PREVIEW_CSP,
  PreviewUrlSecurityError,
  assertErenSafePath,
  buildPreviewShareUrl,
  checkProcessHealth,
  correctUnsupportedPopupClaim,
  createErenPreviewHttpHandler,
  createErenPreviewToken,
  createInitialErenSessionState,
  detectPreviewProjectRuntime,
  evaluateContextualPopupForPrompt,
  evaluateErenExecutionGate,
  executeErenToolCall,
  getErenPreviewProjectInfo,
  inspectStructuredPopupLifecycleEvidence,
  resolvePreviewApiUrl,
  resolvePreviewNavigationUrl,
  startErenSession,
  startProcessWithPort,
  stopProcessesForProject,
} = await import("../test-dist/eren.mjs");

const { ensureWorkspace, readWorkspaceFile, writeWorkspaceFile } = await import(
  "../test-dist/local-workspace.mjs"
);
const { createSession, registerUser } = await import("../test-dist/auth-lib.mjs");
const { db, eq, userApiKeysTable, usersTable } = await import("../test-dist/db.mjs");

let previewServer;
let previewBaseUrl = "";

before(async () => {
  const app = express();
  app.use(createErenPreviewHttpHandler());
  previewServer = createServer(app);
  await new Promise((resolve) => previewServer.listen(0, "127.0.0.1", resolve));
  const addr = previewServer.address();
  previewBaseUrl = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  if (previewServer) {
    previewServer.closeAllConnections?.();
    await new Promise((resolve) => previewServer.close(() => resolve()));
  }
  if (prevWorkspaceRoot === undefined) {
    delete process.env.COSMIC_WORKSPACE_ROOT;
  } else {
    process.env.COSMIC_WORKSPACE_ROOT = prevWorkspaceRoot;
  }
  if (prevTerminalMode === undefined) {
    delete process.env.EREN_TERMINAL_MODE;
  } else {
    process.env.EREN_TERMINAL_MODE = prevTerminalMode;
  }
  rmSync(testWorkspaceRoot, { recursive: true, force: true });
});

async function createTempUser() {
  const email = `repair3-${randomUUID().slice(0, 8)}@example.com`;
  const user = await registerUser(email, "Repair3!Pass123");
  await createSession(user.id);
  return user;
}

async function cleanupTempUser(userId) {
  try {
    await db.delete(userApiKeysTable).where(eq(userApiKeysTable.ownerId, userId));
    await db.delete(usersTable).where(eq(usersTable.id, userId));
  } catch {
    // ignore cleanup failures
  }
}

test("Workstream 1: Explicit action-intent popup gating suppresses engineering prompts and opens explicit setup prompts", async () => {
  const user = await createTempUser();
  const prevGeminiKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "AIzaRepair3TestKeyValue1234567890";
  try {
    const actionableGate = evaluateErenExecutionGate(
      "Build a webhook and OAuth authorization application.",
    );
    assert.equal(actionableGate.executionAllowed, true);

    const makeSession = (task) =>
      createInitialErenSessionState({
        ownerId: user.id,
        workspaceOwnerId: user.id,
        workspaceId: "default",
        projectId: `popup-gate-${randomUUID().slice(0, 6)}`,
        task,
      });

    // Engineering prompts MUST NOT open popups
    for (const engineeringPrompt of [
      "Build a webhook and OAuth authorization application.",
      "Build a Webhook & SSE Event Inspector dashboard with signature verification and replay tools.",
      "Create an MCP inspector dashboard and OAuth token viewer web app.",
      "Build an API key manager web app in React with Gmail webhook simulator.",
    ]) {
      const gate = evaluateErenExecutionGate(engineeringPrompt);
      const res = await evaluateContextualPopupForPrompt({
        session: makeSession(engineeringPrompt),
        userId: user.id,
        executionGate: gate,
        hasCustomModelClient: true,
      });
      assert.equal(
        res.queue.length,
        0,
        `Engineering prompt should NOT open popup: ${engineeringPrompt}`,
      );
    }

    // Rule 0 conversational/informational negative controls MUST NOT open popups
    for (const chatPrompt of ["Hello Eren", "What is OAuth 2.0 and how do webhooks work?"]) {
      const gate = evaluateErenExecutionGate(chatPrompt);
      const res = await evaluateContextualPopupForPrompt({
        session: makeSession(chatPrompt),
        userId: user.id,
        executionGate: gate,
        hasCustomModelClient: true,
      });
      assert.equal(res.queue.length, 0, `Rule 0 prompt should NOT open popup: ${chatPrompt}`);
    }

    // Explicit setup commands MUST open the exact popup requested
    const oauthPrompt = "Connect my Google Workspace account.";
    const oauthRes = await evaluateContextualPopupForPrompt({
      session: makeSession(oauthPrompt),
      userId: user.id,
      executionGate: evaluateErenExecutionGate(oauthPrompt),
      hasCustomModelClient: true,
    });
    assert.equal(oauthRes.queue.length, 1);
    assert.equal(oauthRes.queue[0].popupType, "oauth_authorization");
    assert.equal(oauthRes.queue[0].provider, "google_workspace");

    const apiKeyPrompt = "Open the API key configuration popup so I can add my Gemini key.";
    const apiKeyRes = await evaluateContextualPopupForPrompt({
      session: makeSession(apiKeyPrompt),
      userId: user.id,
      executionGate: evaluateErenExecutionGate(apiKeyPrompt),
      hasCustomModelClient: true,
    });
    assert.equal(apiKeyRes.queue.length, 1);
    assert.equal(apiKeyRes.queue[0].popupType, "api_key_config");
    assert.equal(apiKeyRes.queue[0].provider, "gemini");

    const mcpPrompt = "Connect an MCP server";
    const mcpRes = await evaluateContextualPopupForPrompt({
      session: makeSession(mcpPrompt),
      userId: user.id,
      executionGate: evaluateErenExecutionGate(mcpPrompt),
      hasCustomModelClient: true,
    });
    assert.equal(mcpRes.queue.length, 1);
    assert.equal(mcpRes.queue[0].popupType, "mcp_server_config");
  } finally {
    if (prevGeminiKey === undefined) {
      delete process.env.GEMINI_API_KEY;
    } else {
      process.env.GEMINI_API_KEY = prevGeminiKey;
    }
    await cleanupTempUser(user.id);
  }
});

test("Workstream 2: FALSE_POPUP_CLAIM_RE preserves engineering summaries and scopes correction to unsupported popup claims", async () => {
  const user = await createTempUser();
  const projectId = `proj-summary-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(user.id, projectId);
  try {
    // 1. Generated frontend UI modal summary must NEVER trigger popup claim replacement
    const cleanUiSession = createInitialErenSessionState({
      ownerId: user.id,
      workspaceOwnerId: user.id,
      workspaceId: "default",
      projectId,
      task: "Build URL shortener",
    });
    const uiModalSummary =
      "Built src/App.tsx with a modal dialog showing short link QR analytics and a confirmation popup before deleting a link. Verified npm run build passed.";
    const cleanEvidence = inspectStructuredPopupLifecycleEvidence(cleanUiSession);
    assert.deepEqual(cleanEvidence, {
      requestCreated: false,
      requestEmitted: false,
      userResponded: false,
      verificationState: "none",
    });
    assert.equal(
      correctUnsupportedPopupClaim(uiModalSummary, cleanEvidence),
      uiModalSummary,
      "Ordinary app modal/popup engineering summary must never be altered",
    );

    // 2. Mixed real engineering work + unsupported in-chat popup claim preserves real work and appends honest correction
    const mixedText =
      "Updated auth.mjs to validate HMAC webhook signatures and wrote tests/webhook.test.mjs (all 4 assertions passing). I am triggering an in-chat popup right now for Android pairing.";
    const corrected = correctUnsupportedPopupClaim(mixedText, cleanEvidence);
    assert.match(corrected, /Updated auth\.mjs to validate HMAC webhook signatures/);
    assert.match(corrected, /tests\/webhook\.test\.mjs/);
    assert.doesNotMatch(corrected, /triggering an in-chat popup right now/);
    assert.match(corrected, /no verified UI_POPUP_REQUEST was triggered/i);

    // 3. Real end-to-end startErenSession preserves real file edit work when model emits an unsupported popup claim
    const started = await startErenSession({
      ownerId: user.id,
      projectId,
      task: "Fix auth.mjs helper",
      model: "gemini-2.5-flash",
      skipRateLimit: true,
      modelClient: {
        async generateTurn({ turn }) {
          if (turn === 1) {
            return {
              content: {
                role: "model",
                parts: [
                  {
                    functionCall: {
                      id: "call-write-1",
                      name: "write_file",
                      args: {
                        path: "auth.mjs",
                        content: "export function verifySig(v) { return Boolean(v); }\n",
                      },
                    },
                  },
                ],
              },
              usage: { inputTokens: 40, outputTokens: 20, totalTokens: 60 },
            };
          }
          return {
            content: {
              role: "model",
              parts: [
                {
                  text: "Implemented verifySig inside auth.mjs cleanly. I just triggered an in-chat popup for API key setup.",
                },
              ],
            },
            usage: { inputTokens: 40, outputTokens: 20, totalTokens: 60 },
          };
        },
      },
    });
    const completed = await started.completionPromise;
    assert.equal(completed.status, "completed", "Session must not hijack into waiting_for_user");
    assert.equal(completed.pendingPopup, undefined);
    assert.match(completed.summary || "", /Implemented verifySig inside auth\.mjs cleanly/);
    assert.match(completed.summary || "", /no verified UI_POPUP_REQUEST was triggered/i);
    assert.doesNotMatch(completed.summary || "", /just triggered an in-chat popup/);
  } finally {
    await cleanupTempUser(user.id);
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Workstream 3: User-owned auth source files are writable/readable inside workspace while secrets, keys, escapes, and cross-user paths remain blocked", async () => {
  const ownerA = `user-a-${randomUUID().slice(0, 8)}`;
  const ownerB = `user-b-${randomUUID().slice(0, 8)}`;
  const projectId = `ws-policy-${randomUUID().slice(0, 6)}`;
  const rootA = await ensureWorkspace(ownerA, projectId);
  const outsideDir = await fs.mkdtemp(path.join(tmpdir(), "eren-outside-"));
  const outsideFile = path.join(outsideDir, "secret-outside.txt");
  writeFileSync(outsideFile, "TOP_SECRET", "utf8");

  try {
    const sessionA = createInitialErenSessionState({
      ownerId: ownerA,
      workspaceOwnerId: ownerA,
      workspaceId: "default",
      projectId,
      task: "Edit user auth files",
    });
    const sessionSpoofed = createInitialErenSessionState({
      ownerId: ownerB,
      workspaceOwnerId: ownerA,
      workspaceId: "default",
      projectId,
      task: "Cross owner attempt",
    });
    const readSet = new Set();

    const authFiles = [
      "auth.mjs",
      "src/authStore.ts",
      "src/AuthContext.tsx",
      "src/auth-middleware.ts",
      "src/session.ts",
      "src/login.ts",
      "src/security.ts",
    ];
    for (const relPath of authFiles) {
      assert.doesNotThrow(() => assertErenSafePath(relPath));
      const writeRes = await executeErenToolCall({
        session: sessionA,
        readSet,
        toolName: "write_file",
        args: { path: relPath, content: `export const marker = "${relPath}";\n` },
      });
      assert.equal(writeRes.ok, true, `Expected write_file to allow ${relPath}: ${writeRes.result?.error}`);
      const readRes = await executeErenToolCall({
        session: sessionA,
        readSet,
        toolName: "read_file",
        args: { path: relPath },
      });
      assert.equal(readRes.ok, true, `Expected read_file to allow ${relPath}: ${readRes.result?.error}`);
      assert.match(String(readRes.result?.content ?? ""), new RegExp(relPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    }

    // Cross-owner isolation
    const crossRead = await executeErenToolCall({
      session: sessionSpoofed,
      readSet,
      toolName: "read_file",
      args: { path: "auth.mjs" },
    });
    assert.equal(crossRead.ok, false);
    assert.match(String(crossRead.result?.error ?? ""), /Workspace access denied/i);

    // Secrets, private keys, certificates, credentials, traversal, and symlink escapes must still be blocked
    const blockedPaths = [
      ".env",
      ".env.production",
      "config/service_account.json",
      "credentials.json",
      "client_secret_oauth.json",
      "auth-secret.json",
      "certs/server.pem",
      "certs/private.key",
      "certs/bundle.p12",
      "certs/cert.crt",
      "../escape.txt",
    ];
    for (const secretPath of blockedPaths) {
      assert.throws(() => assertErenSafePath(secretPath), /Protected path|traversal|Unsafe|escapes|blocked/i);
      const blockedWrite = await executeErenToolCall({
        session: sessionA,
        readSet,
        toolName: "write_file",
        args: { path: secretPath, content: "blocked" },
      });
      assert.equal(blockedWrite.ok, false, `Expected write_file to fail for ${secretPath}`);
      assert.match(
        String(blockedWrite.result?.error ?? ""),
        /Protected path|traversal|Unsafe|escapes|blocked|Access denied/i,
      );
    }

    // Symlink escape
    symlinkSync(outsideFile, path.join(rootA, "escape-link.txt"));
    const symlinkRead = await executeErenToolCall({
      session: sessionA,
      readSet,
      toolName: "read_file",
      args: { path: "escape-link.txt" },
    });
    assert.equal(symlinkRead.ok, false);
    assert.match(String(symlinkRead.result?.error ?? ""), /symlink|escapes|Access denied/i);
  } finally {
    rmSync(rootA, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test("Workstream 4: Static HTML/CSS/JS workspace classifies as static-html, never launches Vite or npm run dev, and serves static preview", async () => {
  const ownerId = `static-owner-${randomUUID().slice(0, 8)}`;
  const projectId = `static-proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(ownerId, projectId);
  try {
    await writeWorkspaceFile(
      ownerId,
      projectId,
      "index.html",
      `<!doctype html><html><head><link rel="stylesheet" href="/styles.css"></head><body><h1>Static App</h1><script src="/app.js"></script></body></html>`,
    );
    await writeWorkspaceFile(ownerId, projectId, "styles.css", "body { color: #111; }\n");
    await writeWorkspaceFile(
      ownerId,
      projectId,
      "app.js",
      `import { helper } from "/helper.js";\ndocument.getElementById('app')?.addEventListener('click', () => helper('/api/ping'));\n`,
    );
    await writeWorkspaceFile(
      ownerId,
      projectId,
      "helper.js",
      `export const helper = (p) => fetch(p);\n`,
    );

    const detected = await detectPreviewProjectRuntime(rootDir);
    assert.equal(detected.framework, "static-html");
    assert.equal(detected.appKind, "static");
    assert.equal(detected.isFullStack, false);
    assert.equal(detected.canStartServer, false);
    assert.equal(detected.startPlan, null);

    // Even a dependency-free metadata-only package.json must NOT fabricate `npm run dev`
    await writeWorkspaceFile(
      ownerId,
      projectId,
      "package.json",
      JSON.stringify({ name: "plain-static", private: true }),
    );
    const detectedWithPkg = await detectPreviewProjectRuntime(rootDir);
    assert.equal(detectedWithPkg.framework, "static-html");
    assert.equal(detectedWithPkg.canStartServer, false);
    assert.equal(detectedWithPkg.startPlan, null);

    await assert.rejects(
      () =>
        startProcessWithPort({
          userId: ownerId,
          projectId,
          name: "preview",
          command: "npx vite",
          isPreviewServer: true,
        }),
      /no valid package\.json dev script or Vite configuration exists/i,
    );
    await assert.rejects(
      () =>
        startProcessWithPort({
          userId: ownerId,
          projectId,
          name: "preview",
          command: "npm run dev",
          isPreviewServer: true,
        }),
      /no valid package\.json dev script or Vite configuration exists/i,
    );

    const { token } = createErenPreviewToken({ ownerId, projectId });
    const htmlRes = await fetch(`${previewBaseUrl}/api/eren/preview/${token}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get("content-type") || "", /text\/html/i);
    assert.equal(htmlRes.headers.get("content-security-policy"), EREN_PREVIEW_CSP);
    assert.equal(EREN_PREVIEW_CSP.includes("allow-same-origin"), false);
    const htmlBody = await htmlRes.text();
    assert.match(htmlBody, /Static App/);
    assert.match(htmlBody, /__EREN_PREVIEW_CONTEXT__/);
    assert.match(htmlBody, new RegExp(`/api/eren/preview/${token}/styles\\.css`));
    assert.match(htmlBody, new RegExp(`/api/eren/preview/${token}/app\\.js`));

    const jsRes = await fetch(`${previewBaseUrl}/api/eren/preview/${token}/app.js`);
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get("content-type") || "", /javascript/i);
    assert.match(await jsRes.text(), new RegExp(`/api/eren/preview/${token}/helper\\.js`));
  } finally {
    await stopProcessesForProject(projectId, ownerId);
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Workstream 5: Preview URL correctness (root, SPA nested paths, token prefix, basePath, deep links, copy-link, API fetch) and upstream HTML sniffing", async () => {
  const ctxToken = {
    previewBasePath: "/api/eren/preview/tok_abc123",
    currentPathname: "/api/eren/preview/tok_abc123/links/42/",
    origin: "http://127.0.0.1:3000",
  };
  assert.equal(resolvePreviewApiUrl("/", ctxToken), "/api/eren/preview/tok_abc123/");
  assert.equal(resolvePreviewApiUrl("/api/links", ctxToken), "/api/eren/preview/tok_abc123/api/links");
  assert.equal(resolvePreviewApiUrl("./api/links", ctxToken), "/api/eren/preview/tok_abc123/api/links");
  assert.equal(
    resolvePreviewApiUrl("http://127.0.0.1:3000/r/xyz", ctxToken),
    "http://127.0.0.1:3000/api/eren/preview/tok_abc123/r/xyz",
  );
  assert.equal(
    resolvePreviewNavigationUrl("edit", ctxToken),
    "/api/eren/preview/tok_abc123/links/42/edit",
  );
  assert.equal(
    resolvePreviewNavigationUrl("/r/deep-link?ref=share#top", ctxToken),
    "/api/eren/preview/tok_abc123/r/deep-link?ref=share#top",
  );
  assert.equal(
    buildPreviewShareUrl("/r/short1", ctxToken),
    "http://127.0.0.1:3000/api/eren/preview/tok_abc123/r/short1",
  );
  assert.equal(
    buildPreviewShareUrl("http://127.0.0.1:3000/r/short1", ctxToken),
    "http://127.0.0.1:3000/api/eren/preview/tok_abc123/r/short1",
  );

  const ctxBasePath = {
    basePath: "/cosmic",
    currentPathname: "/cosmic/dashboard",
    origin: "https://preview.example.com",
  };
  assert.equal(resolvePreviewApiUrl("/api/stats", ctxBasePath), "/cosmic/api/stats");
  assert.equal(
    buildPreviewShareUrl("/r/base", ctxBasePath),
    "https://preview.example.com/cosmic/r/base",
  );

  assert.throws(
    () =>
      resolvePreviewApiUrl("/api/eren/preview/other_token/secret", ctxToken),
    PreviewUrlSecurityError,
  );

  // Upstream proxy HTML Content-Type sniffing check with a REAL local HTTP upstream server
  const ownerId = `proxy-sniff-${randomUUID().slice(0, 8)}`;
  const projectId = `proxy-proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(ownerId, projectId);
  await writeWorkspaceFile(
    ownerId,
    projectId,
    "package.json",
    JSON.stringify({ name: "sniff-app", scripts: { dev: "node server.mjs" } }),
  );
  await writeWorkspaceFile(
    ownerId,
    projectId,
    "server.mjs",
    `
import http from "node:http";
const port = Number(process.env.PORT || 0);
const server = http.createServer((req, res) => {
  if (req.url === "/healthz") {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("ok");
    return;
  }
  if (req.url === "/mislabelled-html") {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("<!doctype html><html><body><h1>Sniffed HTML</h1><a href=\\"/r/demo\\">Go</a></body></html>");
    return;
  }
  if (req.url === "/no-ct-html") {
    res.writeHead(200);
    res.end("<!doctype html><html><body>" + "<!-- pad -->".repeat(900) + "<p>Large No-CT HTML</p></body></html>");
    return;
  }
  if (req.url === "/plain-data") {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("just plain text response");
    return;
  }
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ ok: true }));
});
server.listen(port, "127.0.0.1", () => console.log("listening on " + port));
`,
  );

  try {
    const proc = await startProcessWithPort({
      userId: ownerId,
      projectId,
      name: "preview",
      command: "node server.mjs",
      isPreviewServer: true,
      waitForListening: true,
    });
    assert.equal(proc.healthStatus, "healthy");
    const { token } = createErenPreviewToken({ ownerId, projectId });

    const r1 = await fetch(`${previewBaseUrl}/api/eren/preview/${token}/mislabelled-html`);
    assert.equal(r1.status, 200);
    assert.match(r1.headers.get("content-type") || "", /text\/html/i);
    assert.equal(r1.headers.get("content-security-policy"), EREN_PREVIEW_CSP);
    const b1 = await r1.text();
    assert.match(b1, /__EREN_PREVIEW_CONTEXT__/);
    assert.match(b1, new RegExp(`/api/eren/preview/${token}/r/demo`));

    const r2 = await fetch(`${previewBaseUrl}/api/eren/preview/${token}/no-ct-html`);
    assert.equal(r2.status, 200);
    assert.match(r2.headers.get("content-type") || "", /text\/html/i);
    const b2 = await r2.text();
    assert.match(b2, /Large No-CT HTML/);
    assert.match(b2, /__EREN_RESOLVE_SHARE_URL__/);

    const r3 = await fetch(`${previewBaseUrl}/api/eren/preview/${token}/plain-data`);
    assert.equal(r3.status, 200);
    assert.match(r3.headers.get("content-type") || "", /text\/plain/i);
    assert.equal(await r3.text(), "just plain text response");
  } finally {
    await stopProcessesForProject(projectId, ownerId);
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Workstream 6: HTTP 500 server marks healthStatus unhealthy, duplicate preview servers rejected, AbortSignal terminates startup cleanly", async () => {
  const ownerId = `proc-health-${randomUUID().slice(0, 8)}`;
  const projectId = `proc-proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(ownerId, projectId);
  await writeWorkspaceFile(
    ownerId,
    projectId,
    "err-server.mjs",
    `
import http from "node:http";
const port = Number(process.env.PORT || 0);
const server = http.createServer((_req, res) => {
  res.writeHead(500, { "Content-Type": "text/plain" });
  res.end("boom");
});
server.listen(port, "127.0.0.1", () => console.log("err server listening on " + port));
`,
  );

  try {
    const proc = await startProcessWithPort({
      userId: ownerId,
      projectId,
      name: "preview",
      command: "node err-server.mjs",
      isPreviewServer: true,
      waitForListening: false,
      readinessTimeoutMs: 4000,
    });
    assert.equal(proc.healthStatus, "unhealthy", "HTTP 500 upstream must NOT report healthy");
    assert.equal(proc.httpHealthStatus, "degraded");

    const checked = await checkProcessHealth(projectId, ownerId, "preview");
    assert.equal(checked?.healthStatus, "unhealthy");
    assert.equal(checked?.httpHealthStatus, "degraded");

    const info = await getErenPreviewProjectInfo(ownerId, projectId);
    assert.equal(info.devServer?.healthStatus, "unhealthy");
    assert.equal(info.devServer?.httpHealthStatus, "degraded");

    // Duplicate preview server must be rejected
    await assert.rejects(
      () =>
        startProcessWithPort({
          userId: ownerId,
          projectId,
          name: "preview-2",
          command: "node err-server.mjs",
          isPreviewServer: true,
        }),
      /already running/i,
    );

    await stopProcessesForProject(projectId, ownerId);

    // AbortSignal cancellation during slow startup must abort cleanly and clean up child process
    await writeWorkspaceFile(
      ownerId,
      projectId,
      "slow-server.mjs",
      `setTimeout(() => {}, 30000);\n`,
    );
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 200);
    await assert.rejects(
      () =>
        startProcessWithPort({
          userId: ownerId,
          projectId,
          name: "backend",
          command: "node slow-server.mjs",
          waitForListening: true,
          readinessTimeoutMs: 5000,
          signal: ac.signal,
        }),
      (err) => err?.name === "AbortError" || /aborted/i.test(String(err)),
    );
  } finally {
    await stopProcessesForProject(projectId, ownerId);
    rmSync(rootDir, { recursive: true, force: true });
  }
});
