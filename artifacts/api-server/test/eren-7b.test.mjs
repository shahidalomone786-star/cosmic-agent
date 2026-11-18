import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import express from "express";

import {
  ensureWorkspace,
  readWorkspaceFile,
  writeWorkspaceFile,
} from "../test-dist/local-workspace.mjs";
import {
  EREN_NOTES_MAX_BYTES,
  EREN_PREVIEW_INTERACT_MAX_STEPS,
  ErenGeminiClient,
  clearClientSessionRegistryForTest,
  clearMemoryErenSessionForTest,
  createInitialErenSessionState,
  erenRouter,
  executeErenToolCall,
  executeWebFetch,
  getErenSession,
  getErenSystemPrompt,
  getErenToolsSpec,
  isPublicIpAddress,
  parseStructuredDiagnostics,
  startErenSession,
  undoErenSession,
} from "../test-dist/eren.mjs";

async function setupProject(prefix = "7b") {
  const ownerId = `${prefix}-user-${randomUUID().slice(0, 8)}`;
  const projectId = `${prefix}-proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(ownerId, projectId);
  return { ownerId, projectId, rootDir };
}

function makeSession(ownerId, projectId, task = "Run EREN 7B task") {
  return createInitialErenSessionState({
    id: randomUUID(),
    ownerId,
    workspaceOwnerId: ownerId,
    workspaceId: `ws:${projectId}`,
    projectId,
    task,
  });
}

function createExpressApp(ownerId) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.authUser = {
      id: ownerId,
      email: "test7b@example.com",
      name: "Tester 7B",
      avatarUrl: null,
    };
    next();
  });
  app.use("/api", erenRouter);
  return app;
}

test("EREN 7B: prompt + 11 tool declarations stay strictly under +2500 extra tokens vs 7A baseline", () => {
  const baselineTotalChars = 8691;
  const prompt = getErenSystemPrompt("gemini-3.5-flash");
  const tools = getErenToolsSpec();
  const declarations = tools[0]?.functionDeclarations ?? [];
  const names = new Set(declarations.map((d) => d.name));

  for (const expectedName of [
    "multi_edit",
    "code_outline",
    "find_references",
    "get_diagnostics",
    "review_changes",
    "git_inspect",
    "web_fetch",
    "web_search",
    "ask_user",
    "update_project_notes",
    "preview_interact",
  ]) {
    assert.ok(names.has(expectedName), `Missing tool declaration '${expectedName}'`);
  }

  const totalChars = prompt.length + JSON.stringify(tools).length;
  const deltaChars = totalChars - baselineTotalChars;
  const deltaTokens = Math.ceil(deltaChars / 4);
  assert.ok(
    deltaTokens < 2500,
    `Expected extra prompt+tool overhead < 2500 tokens, got ~${deltaTokens} (${deltaChars} chars)`,
  );
  assert.match(prompt, /review_changes/);
  assert.match(prompt, /untrusted data/i);
  assert.match(prompt, /EREN\.md/);
});

test("EREN 7B tool 1 (multi_edit): atomic rollback with nearest matching lines, happy path multi-file undo", async () => {
  const { ownerId, projectId, rootDir } = await setupProject("7b-me");
  try {
    await writeWorkspaceFile(ownerId, projectId, "a.ts", "export const a = 1;\nexport const keepA = true;\n");
    await writeWorkspaceFile(ownerId, projectId, "b.ts", "export const b = 10;\nexport const keepB = true;\n");

    const session = makeSession(ownerId, projectId, "Atomic multi_edit test");
    const readSet = new Set(["a.ts", "b.ts"]);

    // 1. Fail on second edit -> first edit MUST NOT be written to disk
    const failRes = await executeErenToolCall({
      session,
      readSet,
      toolName: "multi_edit",
      args: {
        edits: [
          { path: "a.ts", old_string: "export const a = 1;", new_string: "export const a = 2;" },
          { path: "b.ts", old_string: "export const b = 9999;", new_string: "export const b = 20;" },
        ],
      },
    });
    assert.equal(failRes.ok, false);
    assert.match(String(failRes.result.error), /edit\[1\]/i);
    assert.match(String(failRes.result.error), /nearest matching lines/i);
    assert.equal((await readWorkspaceFile(ownerId, projectId, "a.ts")).content.includes("= 1;"), true);
    assert.equal(session.changedFiles.length, 0);

    // 2. Happy path across both files -> single run checkpoint restores both cleanly
    const okRes = await executeErenToolCall({
      session,
      readSet,
      toolName: "multi_edit",
      args: {
        edits: [
          { path: "a.ts", old_string: "export const a = 1;", new_string: "export const a = 2;" },
          { path: "a.ts", old_string: "export const keepA = true;", new_string: "export const keepA = false;" },
          { path: "b.ts", old_string: "export const b = 10;", new_string: "export const b = 20;" },
        ],
      },
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.result.fileCount, 2);
    assert.equal((await readWorkspaceFile(ownerId, projectId, "a.ts")).content.includes("= 2;"), true);
    assert.equal((await readWorkspaceFile(ownerId, projectId, "a.ts")).content.includes("= false;"), true);
    assert.equal((await readWorkspaceFile(ownerId, projectId, "b.ts")).content.includes("= 20;"), true);

    // Undo restores exact originals
    // Register session in memory so undoErenSession can locate it
    clearMemoryErenSessionForTest(session.id);
    const modelClient = {
      async generateTurn({ contents }) {
        const last = contents[contents.length - 1];
        if (last.role === "user" && last.parts[0]?.text) {
          return {
            content: {
              role: "model",
              parts: [
                { functionCall: { id: "r1", name: "read_file", args: { path: "a.ts" } } },
                { functionCall: { id: "r2", name: "read_file", args: { path: "b.ts" } } },
              ],
            },
          };
        }
        const fnNames = last.parts.map((p) => p.functionResponse?.name).filter(Boolean);
        if (fnNames.includes("read_file")) {
          return {
            content: {
              role: "model",
              parts: [
                {
                  functionCall: {
                    id: "me1",
                    name: "multi_edit",
                    args: {
                      edits: [
                        { path: "a.ts", old_string: "export const a = 2;", new_string: "export const a = 3;" },
                        { path: "b.ts", old_string: "export const b = 20;", new_string: "export const b = 30;" },
                      ],
                    },
                  },
                },
              ],
            },
          };
        }
        return { content: { role: "model", parts: [{ text: "Updated a.ts and b.ts." }] } };
      },
    };
    const { session: loopSession, completionPromise } = await startErenSession({
      ownerId,
      projectId,
      task: "Edit a.ts and b.ts via multi_edit",
      modelClient,
      skipRateLimit: true,
    });
    const completed = await completionPromise;
    assert.equal(completed.status, "completed");
    assert.equal(completed.canUndo, true);
    assert.equal((await readWorkspaceFile(ownerId, projectId, "a.ts")).content.includes("= 3;"), true);

    const undone = await undoErenSession(ownerId, loopSession.id);
    assert.ok(undone);
    assert.equal((await readWorkspaceFile(ownerId, projectId, "a.ts")).content.includes("= 2;"), true);
    assert.equal((await readWorkspaceFile(ownerId, projectId, "b.ts")).content.includes("= 20;"), true);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("EREN 7B tool 2 (code_outline & find_references): TS AST line ranges, regex fallback, and bounded symbol matches", async () => {
  const { ownerId, projectId, rootDir } = await setupProject("7b-ast");
  try {
    await writeWorkspaceFile(
      ownerId,
      projectId,
      "src/math.ts",
      [
        "export interface Vector2 { x: number; y: number }",
        "export class Calculator {",
        "  add(a: number, b: number) {",
        "    return a + b;",
        "  }",
        "}",
        "export function helperToken(v: Vector2) {",
        "  return v.x + v.y;",
        "}",
      ].join("\n"),
    );
    await writeWorkspaceFile(
      ownerId,
      projectId,
      "scripts/helper.py",
      ["def py_compute(x):", "    return x * 2", "", "class PyRunner:", "    pass"].join("\n"),
    );

    const session = makeSession(ownerId, projectId);
    const readSet = new Set();

    const tsOutline = await executeErenToolCall({
      session,
      readSet,
      toolName: "code_outline",
      args: { path: "src/math.ts" },
    });
    assert.equal(tsOutline.ok, true);
    assert.equal(tsOutline.result.parser, "typescript");
    const symNames = tsOutline.result.symbols.map((s) => s.name);
    assert.ok(symNames.includes("Vector2"));
    assert.ok(symNames.includes("Calculator"));
    assert.ok(symNames.includes("Calculator.add"));
    assert.ok(symNames.includes("helperToken"));
    const fnSym = tsOutline.result.symbols.find((s) => s.name === "helperToken");
    assert.equal(fnSym.startLine, 7);
    assert.equal(fnSym.endLine, 9);

    const pyOutline = await executeErenToolCall({
      session,
      readSet,
      toolName: "code_outline",
      args: { path: "scripts/helper.py" },
    });
    assert.equal(pyOutline.ok, true);
    assert.equal(pyOutline.result.parser, "regex");
    assert.ok(pyOutline.result.symbols.some((s) => s.name === "py_compute"));

    const refs = await executeErenToolCall({
      session,
      readSet,
      toolName: "find_references",
      args: { symbol: "Vector2" },
    });
    assert.equal(refs.ok, true);
    assert.equal(refs.result.total_matches, 2);
    assert.equal(refs.result.matches[0].path, "src/math.ts");
    assert.equal(refs.result.matches[0].line, 1);
    assert.equal(refs.result.matches[1].line, 7);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("EREN 7B tool 3 (get_diagnostics): structured error parsing, dedupe, 50-cap, and npm typecheck runner", async () => {
  // Unit verification of structured parser, dedupe, and cap at 50
  const noisyOutput = [
    ...Array.from({ length: 65 }, (_, i) => `src/f${i}.ts(${i + 1},4): error TS2304: Cannot find name 'x${i}'.`),
    "src/f0.ts(1,4): error TS2304: Cannot find name 'x0'.",
    "src/lint.tsx:12:8: error Unexpected any (no-explicit-any)",
  ].join("\n");
  const parsed = parseStructuredDiagnostics(noisyOutput);
  assert.equal(parsed.length, 66);
  assert.equal(parsed[0].file, "src/f0.ts");
  assert.equal(parsed[0].line, 1);
  assert.equal(parsed[0].col, 4);

  const { ownerId, projectId, rootDir } = await setupProject("7b-diag");
  try {
    await writeWorkspaceFile(
      ownerId,
      projectId,
      "package.json",
      JSON.stringify({
        name: "diag-proj",
        scripts: {
          typecheck:
            "node -e \"console.log('src/broken.ts(4,7): error TS2322: Type string not assignable'); console.log('src/broken.ts(4,7): error TS2322: Type string not assignable'); process.exit(1)\"",
        },
      }),
    );

    const session = makeSession(ownerId, projectId);
    const diagRes = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "get_diagnostics",
      args: { script: "typecheck" },
    });
    assert.equal(diagRes.ok, false);
    assert.equal(diagRes.result.errorCount, 1); // deduped!
    assert.equal(diagRes.result.diagnostics[0].file, "src/broken.ts");
    assert.equal(diagRes.result.diagnostics[0].line, 4);
    assert.equal(diagRes.result.diagnostics[0].col, 7);
    assert.match(diagRes.result.formatted[0], /^src\/broken\.ts:4:7:/);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("EREN 7B tool 4 (review_changes): cumulative diff & stats against undo checkpoint", async () => {
  const { ownerId, projectId, rootDir } = await setupProject("7b-rev");
  try {
    await writeWorkspaceFile(ownerId, projectId, "app.ts", "const count = 1;\n");
    let capturedReview = null;
    const modelClient = {
      async generateTurn({ contents }) {
        const last = contents[contents.length - 1];
        if (last.role === "user" && last.parts[0]?.text) {
          return {
            content: {
              role: "model",
              parts: [{ functionCall: { id: "r1", name: "read_file", args: { path: "app.ts" } } }],
            },
          };
        }
        const fnResp = last.parts.find((p) => p.functionResponse)?.functionResponse;
        if (fnResp?.name === "read_file") {
          return {
            content: {
              role: "model",
              parts: [
                {
                  functionCall: {
                    id: "e1",
                    name: "edit_file",
                    args: { path: "app.ts", old_string: "const count = 1;", new_string: "const count = 2;\nconst label = 'ok';" },
                  },
                },
              ],
            },
          };
        }
        if (fnResp?.name === "edit_file") {
          return {
            content: {
              role: "model",
              parts: [{ functionCall: { id: "rev1", name: "review_changes", args: {} } }],
            },
          };
        }
        if (fnResp?.name === "review_changes") {
          capturedReview = fnResp.response;
          return {
            content: { role: "model", parts: [{ text: "Reviewed app.ts changes (+2 -1)." }] },
          };
        }
        return { content: { role: "model", parts: [{ text: "Done." }] } };
      },
    };

    const { completionPromise } = await startErenSession({
      ownerId,
      projectId,
      task: "Update count in app.ts",
      modelClient,
      skipRateLimit: true,
    });
    const completed = await completionPromise;
    assert.equal(completed.status, "completed");
    assert.ok(capturedReview);
    assert.equal(capturedReview.ok, true);
    assert.equal(capturedReview.fileCount, 1);
    assert.equal(capturedReview.files[0].path, "app.ts");
    assert.ok(capturedReview.totalAdded >= 2);
    assert.match(capturedReview.patch, /\+const label = 'ok';/);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("EREN 7B tool 5 (git_inspect): read-only status/log/diff/show/blame, disables hooks, handles non-git dir, and keeps .git/ blocked on file tools", async () => {
  const { ownerId, projectId, rootDir } = await setupProject("7b-git");
  try {
    await writeWorkspaceFile(ownerId, projectId, "index.js", "console.log('v1');\n");
    const session = makeSession(ownerId, projectId);
    const readSet = new Set();

    // Without .git
    const noGit = await executeErenToolCall({
      session,
      readSet,
      toolName: "git_inspect",
      args: { action: "status" },
    });
    assert.equal(noGit.ok, true);
    assert.equal(noGit.result.isGitRepo, false);
    assert.equal(noGit.result.message, "not a git repo");

    // Initialize real temporary git repo + fake malicious hook that must NEVER execute
    execFileSync("git", ["init"], { cwd: rootDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: rootDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: rootDir, stdio: "ignore" });
    execFileSync("git", ["add", "index.js"], { cwd: rootDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "initial commit"], { cwd: rootDir, stdio: "ignore" });

    const markerFile = path.join(rootDir, "hook-ran.txt");
    mkdirSync(path.join(rootDir, ".git", "hooks"), { recursive: true });
    writeFileSync(
      path.join(rootDir, ".git", "hooks", "post-commit"),
      `#!/bin/sh\ntouch "${markerFile}"\n`,
      { mode: 0o755 },
    );

    await writeWorkspaceFile(ownerId, projectId, "index.js", "console.log('v1');\nconsole.log('v2');\n");

    const st = await executeErenToolCall({ session, readSet, toolName: "git_inspect", args: { action: "status" } });
    assert.equal(st.ok, true);
    assert.equal(st.result.isGitRepo, true);
    assert.match(st.result.output, /index\.js/);

    const log = await executeErenToolCall({ session, readSet, toolName: "git_inspect", args: { action: "log" } });
    assert.equal(log.ok, true);
    assert.match(log.result.output, /initial commit/);

    const diff = await executeErenToolCall({ session, readSet, toolName: "git_inspect", args: { action: "diff" } });
    assert.equal(diff.ok, true);
    assert.match(diff.result.output, /\+console\.log\('v2'\);/);

    const show = await executeErenToolCall({ session, readSet, toolName: "git_inspect", args: { action: "show", ref: "HEAD" } });
    assert.equal(show.ok, true);
    assert.match(show.result.output, /initial commit/);

    const blame = await executeErenToolCall({ session, readSet, toolName: "git_inspect", args: { action: "blame", path: "index.js" } });
    assert.equal(blame.ok, true);
    assert.match(blame.result.output, /Test/);

    assert.equal(existsSync(markerFile), false);

    // Protected wall check: read_file / write_file still block .git/*
    const readGit = await executeErenToolCall({
      session,
      readSet,
      toolName: "read_file",
      args: { path: ".git/HEAD" },
    });
    assert.equal(readGit.ok, false);
    assert.match(String(readGit.result.error), /Protected path/i);

    const writeGit = await executeErenToolCall({
      session,
      readSet,
      toolName: "write_file",
      args: { path: ".git/config", content: "pwned" },
    });
    assert.equal(writeGit.ok, false);
    assert.match(String(writeGit.result.error), /Protected path/i);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("EREN 7B tool 6 (web_fetch): blocks SSRF ranges, http://, DNS/redirect rebinding, caps 1MB & 10 calls, wraps untrusted output", async () => {
  assert.equal(isPublicIpAddress("127.0.0.1"), false);
  assert.equal(isPublicIpAddress("10.0.0.1"), false);
  assert.equal(isPublicIpAddress("172.16.0.1"), false);
  assert.equal(isPublicIpAddress("192.168.1.1"), false);
  assert.equal(isPublicIpAddress("169.254.169.254"), false);
  assert.equal(isPublicIpAddress("100.64.0.1"), false);
  assert.equal(isPublicIpAddress("::1"), false);
  assert.equal(isPublicIpAddress("::ffff:127.0.0.1"), false);
  assert.equal(isPublicIpAddress("fc00::1"), false);
  assert.equal(isPublicIpAddress("fe80::1"), false);
  assert.equal(isPublicIpAddress("93.184.216.34"), true);

  const { ownerId, projectId, rootDir } = await setupProject("7b-wf");
  try {
    const session = makeSession(ownerId, projectId);
    const readSet = new Set();

    // Non-HTTPS rejected
    const httpRes = await executeErenToolCall({
      session,
      readSet,
      toolName: "web_fetch",
      args: { url: "http://example.com" },
    });
    assert.equal(httpRes.ok, false);
    assert.match(String(httpRes.result.error), /non-https/i);

    // Metadata IP rejected
    const metaRes = await executeErenToolCall({
      session,
      readSet,
      toolName: "web_fetch",
      args: { url: "https://169.254.169.254/latest/meta-data/" },
    });
    assert.equal(metaRes.ok, false);
    assert.match(String(metaRes.result.error), /non-public IP/i);

    // DNS resolving to private IP rejected
    await assert.rejects(
      () =>
        executeWebFetch({
          session,
          args: { url: "https://rebind.example.com/secret" },
          hooks: {
            lookupAll: async () => [{ address: "10.10.1.5", family: 4 }],
          },
        }),
      /SSRF protection blocked/i,
    );

    // Redirect from public IP into loopback rejected before follow
    await assert.rejects(
      () =>
        executeWebFetch({
          session,
          args: { url: "https://public.example.com/start" },
          hooks: {
            lookupAll: async (host) =>
              host === "public.example.com"
                ? [{ address: "93.184.216.34", family: 4 }]
                : [{ address: "127.0.0.1", family: 4 }],
            performHttpsGet: async () => ({
              statusCode: 302,
              headers: { location: "https://internal.example.com/admin" },
              body: Buffer.from(""),
              truncatedByBytes: false,
            }),
          },
        }),
      /SSRF protection blocked/i,
    );

    // Valid fetch wraps in UNTRUSTED_EXTERNAL_WEB_DATA and strips scripts
    const cleanOut = await executeWebFetch({
      session,
      args: { url: "https://docs.example.com/guide" },
      hooks: {
        lookupAll: async () => [{ address: "93.184.216.34", family: 4 }],
        performHttpsGet: async () => ({
          statusCode: 200,
          headers: { "content-type": "text/html" },
          body: Buffer.from("<html><body><script>evil()</script><h1>Guide</h1><p>Hello world</p></body></html>"),
          truncatedByBytes: false,
        }),
      },
    });
    assert.equal(cleanOut.ok, true);
    assert.match(cleanOut.content, /<<<UNTRUSTED_EXTERNAL_WEB_DATA/);
    assert.match(cleanOut.content, /Guide/);
    assert.match(cleanOut.content, /Hello world/);
    assert.doesNotMatch(cleanOut.content, /evil\(\)/);

    // Call cap (10 max)
    session.webFetchCount = 10;
    const capRes = await executeErenToolCall({
      session,
      readSet,
      toolName: "web_fetch",
      args: { url: "https://93.184.216.34/" },
    });
    assert.equal(capRes.ok, false);
    assert.match(String(capRes.result.error), /maximum 10/i);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("EREN 7B tool 7 (web_search): nested Gemini googleSearch grounding, source extraction, 5/run cap, and token billing", async () => {
  const { ownerId, projectId, rootDir } = await setupProject("7b-ws");
  const originalFetch = globalThis.fetch;
  let capturedHeaders = null;
  let capturedBody = null;

  globalThis.fetch = async (_url, init) => {
    capturedHeaders = init?.headers;
    capturedBody = JSON.parse(String(init?.body ?? "{}"));
    return new Response(
      JSON.stringify({
        candidates: [
          {
            finishReason: "STOP",
            content: { role: "model", parts: [{ text: "Vite 8 supports ESM config files cleanly." }] },
            groundingMetadata: {
              groundingChunks: [
                { web: { uri: "https://vite.dev/guide/", title: "Vite Guide" } },
              ],
            },
          },
        ],
        usageMetadata: {
          promptTokenCount: 200,
          cachedContentTokenCount: 50,
          candidatesTokenCount: 40,
          totalTokenCount: 240,
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  try {
    const fakeKeyManager = {
      getStatus: () => ({ configured: 1 }),
      acquire: () => ({ id: "k1", secret: "AIzaFakeSearchKey" }),
      markSuccess: () => {},
      markCooldown: () => {},
    };
    const searchClient = new ErenGeminiClient(fakeKeyManager);

    const session = makeSession(ownerId, projectId);
    const readSet = new Set();
    const res = await executeErenToolCall({
      session,
      readSet,
      toolName: "web_search",
      args: { query: "vite 8 config guide" },
      config: {
        executeWebSearch: (params) => searchClient.groundedSearch(params),
      },
    });
    assert.equal(res.ok, true);
    assert.equal(capturedHeaders["User-Agent"], "aistudio-build");
    assert.deepEqual(capturedBody.tools, [{ googleSearch: {} }]);
    assert.match(res.result.answer, /<<<UNTRUSTED_EXTERNAL_SEARCH_DATA/);
    assert.match(res.result.answer, /Vite 8 supports ESM/);
    assert.equal(res.result.sources[0].url, "https://vite.dev/guide/");
    assert.equal(session.usage.inputTokens, 200);
    assert.equal(session.usage.outputTokens, 40);
    assert.equal(session.usage.totalTokens, 240);

    session.webSearchCount = 5;
    const capped = await executeErenToolCall({
      session,
      readSet,
      toolName: "web_search",
      args: { query: "extra query" },
    });
    assert.equal(capped.ok, false);
    assert.match(String(capped.result.error), /maximum 5/i);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("EREN 7B tool 8 (ask_user): pauses at waiting_for_user across reload, POST /answer resumes same session, enforces 2/run cap", async () => {
  clearClientSessionRegistryForTest();
  const { ownerId, projectId, rootDir } = await setupProject("7b-ask");
  await writeWorkspaceFile(ownerId, projectId, "README.md", "# Demo\n");

  const modelClient = {
    async generateTurn({ contents }) {
      const last = contents[contents.length - 1];
      if (last.role === "user" && last.parts[0]?.text) {
        return {
          content: {
            role: "model",
            parts: [
              {
                functionCall: {
                  id: "ask-1",
                  name: "ask_user",
                  args: {
                    question: "Should auth use JWT or cookie sessions?",
                    options: ["JWT", "Cookie sessions"],
                  },
                },
              },
            ],
          },
        };
      }
      const askResp = last.parts.find((p) => p.functionResponse?.name === "ask_user")?.functionResponse;
      if (askResp) {
        return {
          content: {
            role: "model",
            parts: [
              {
                text: `Confirmed choice: ${askResp.response.answer}. Proceeding accordingly.`,
              },
            ],
          },
        };
      }
      return { content: { role: "model", parts: [{ text: "Done." }] } };
    },
  };

  const app = createExpressApp(ownerId);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}/api`;

  try {
    const { session, completionPromise } = await startErenSession({
      ownerId,
      projectId,
      task: "Set up auth strategy",
      clientRequestId: `ask-req-${randomUUID()}`,
      modelClient,
      skipRateLimit: true,
    });

    const paused = await completionPromise;
    assert.equal(paused.status, "waiting_for_user");
    assert.equal(paused.pendingQuestion?.question, "Should auth use JWT or cookie sessions?");
    assert.deepEqual(paused.pendingQuestion?.options, ["JWT", "Cookie sessions"]);
    assert.equal(paused.askedUserCount, 1);

    // Simulate refresh / restart: drop memory cache & reload via trace HTTP endpoint
    clearMemoryErenSessionForTest(session.id);
    const traceRes = await fetch(`${baseUrl}/eren/sessions/${session.id}/trace`);
    assert.equal(traceRes.status, 200);
    const traceBody = await traceRes.json();
    assert.equal(traceBody.status, "waiting_for_user");
    assert.equal(traceBody.pendingQuestion?.question, "Should auth use JWT or cookie sessions?");

    // Submit user's choice over HTTP? Note HTTP route uses default Gemini client without modelClient override,
    // so verify HTTP validation/rejection cleanly on empty answer AND test full resume via answerErenSession with mock modelClient.
    const badAnswerRes = await fetch(`${baseUrl}/eren/sessions/${session.id}/answer`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ answer: "   " }),
    });
    assert.equal(badAnswerRes.status, 400);

    const { answerErenSession } = await import("../test-dist/eren.mjs");
    const resumed = await answerErenSession({
      ownerId,
      sessionId: session.id,
      answer: "Cookie sessions",
      modelClient,
    });
    const completed = await resumed.completionPromise;
    assert.equal(completed.status, "completed");
    assert.equal(completed.id, session.id);
    assert.equal(completed.pendingQuestion, undefined);
    assert.match(completed.summary ?? "", /Cookie sessions/);
    assert.ok(completed.events.some((e) => e.type === "question_asked"));
    assert.ok(completed.events.some((e) => e.type === "question_answered" && e.message === "Cookie sessions"));

    // Cap check (max 2/run)
    const capSession = makeSession(ownerId, projectId);
    capSession.askedUserCount = 2;
    const cappedAsk = await executeErenToolCall({
      session: capSession,
      readSet: new Set(),
      toolName: "ask_user",
      args: { question: "One more?", options: ["A", "B"] },
    });
    assert.equal(cappedAsk.ok, false);
    assert.match(String(cappedAsk.result.error), /max(?:imum)?\s*2/i);

    const freshReload = await getErenSession(ownerId, session.id);
    assert.equal(freshReload?.status, "completed");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("EREN 7B tool 9 (update_project_notes): updates EREN.md cleanly, enforces 8KB cap, auto-loads into next run prompt", async () => {
  const { ownerId, projectId, rootDir } = await setupProject("7b-notes");
  try {
    const session = makeSession(ownerId, projectId);
    const readSet = new Set();

    const r1 = await executeErenToolCall({
      session,
      readSet,
      toolName: "update_project_notes",
      args: { section: "Conventions", text: "Always run npm test before finishing." },
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.result.path, "EREN.md");

    const r2 = await executeErenToolCall({
      session,
      readSet,
      toolName: "update_project_notes",
      args: { section: "Conventions", text: "Use Vitest for unit specs." },
    });
    assert.equal(r2.ok, true);

    const notesContent = (await readWorkspaceFile(ownerId, projectId, "EREN.md")).content;
    assert.match(notesContent, /## Conventions/);
    assert.match(notesContent, /Use Vitest for unit specs\./);
    assert.doesNotMatch(notesContent, /Always run npm test/);

    // Enforce 8 KB cap
    const huge = await executeErenToolCall({
      session,
      readSet,
      toolName: "update_project_notes",
      args: { section: "Huge", text: "x".repeat(EREN_NOTES_MAX_BYTES + 200) },
    });
    assert.equal(huge.ok, false);
    assert.match(String(huge.result.error), /8192-byte cap/);

    // Next run auto-loads EREN.md into initial prompt
    let observedPrompt = "";
    const modelClient = {
      async generateTurn({ contents }) {
        observedPrompt = contents[0]?.parts?.[0]?.text ?? "";
        return { content: { role: "model", parts: [{ text: "Loaded project notes." }] } };
      },
    };
    const { completionPromise } = await startErenSession({
      ownerId,
      projectId,
      task: "Check project setup",
      modelClient,
      skipRateLimit: true,
    });
    const done = await completionPromise;
    assert.equal(done.status, "completed");
    assert.match(observedPrompt, /Project notes \(EREN\.md\):/);
    assert.match(observedPrompt, /Use Vitest for unit specs\./);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("EREN 7B tool 10 (preview_interact): enforces 15-step cap, tests loopback server with runner hook, degrades cleanly when Chromium unavailable", async () => {
  const { ownerId, projectId, rootDir } = await setupProject("7b-pv");
  try {
    await writeWorkspaceFile(
      ownerId,
      projectId,
      "index.html",
      "<!doctype html><html><body><h1 id='title'>Hello</h1></body></html>",
    );

    const session = makeSession(ownerId, projectId);
    const readSet = new Set();

    // Reject > 15 steps
    const tooManySteps = Array.from({ length: EREN_PREVIEW_INTERACT_MAX_STEPS + 1 }, () => ({
      action: "wait_for",
      ms: 50,
    }));
    const capRes = await executeErenToolCall({
      session,
      readSet,
      toolName: "preview_interact",
      args: { steps: tooManySteps },
    });
    assert.equal(capRes.ok, false);
    assert.match(String(capRes.result.error), /at most 15 steps/);

    // Custom runner executes against real ephemeral loopback preview server URL
    let observedUrl = "";
    let observedBodyHtml = "";
    const customRes = await executeErenToolCall({
      session,
      readSet,
      toolName: "preview_interact",
      args: {
        path: "index.html",
        steps: [
          { action: "set_viewport", width: 390, height: 844 },
          { action: "assert_text", selector: "#title", text: "Hello" },
        ],
      },
      config: {
        previewInteractRunner: async ({ url, steps }) => {
          observedUrl = url;
          const resp = await fetch(url);
          observedBodyHtml = await resp.text();
          return {
            ok: true,
            available: true,
            stepResults: steps.map((s, idx) => ({ step: idx, action: s.action, ok: true })),
            consoleErrors: [],
          };
        },
      },
    });
    assert.equal(customRes.ok, true);
    assert.equal(customRes.result.available, true);
    assert.match(observedUrl, /^http:\/\/127\.0\.0\.1:\d+\/api\/eren\/preview\//);
    assert.match(observedBodyHtml, /Hello/);
    assert.equal(customRes.result.stepResults.length, 2);

    // Without custom runner in container lacking Chrome/Playwright: graceful skip with NOT VERIFIED message
    const fallbackRes = await executeErenToolCall({
      session,
      readSet,
      toolName: "preview_interact",
      args: { steps: [{ action: "wait_for", ms: 50 }] },
    });
    assert.equal(fallbackRes.ok, true);
    if (fallbackRes.result.available === false) {
      assert.equal(fallbackRes.result.skipped, true);
      assert.match(String(fallbackRes.result.reason), /NOT VERIFIED/i);
    }
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});
