import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { ensureWorkspace } from "../test-dist/local-workspace.mjs";
import {
  analyzeTerminalFailure,
  applyHeadlessCommandFlags,
  assertErenSafeBinaryPath,
  createInitialErenSessionState,
  detectBinarySignature,
  executeDownloadFile,
  executeErenToolCall,
  getErenFunctionDeclarations,
  isMutatingTool,
  runCommand,
} from "../test-dist/eren.mjs";

async function withTerminalMode(mode, fn) {
  const prev = process.env.EREN_TERMINAL_MODE;
  if (mode === undefined) delete process.env.EREN_TERMINAL_MODE;
  else process.env.EREN_TERMINAL_MODE = mode;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.EREN_TERMINAL_MODE;
    else process.env.EREN_TERMINAL_MODE = prev;
  }
}

async function setupWorkspace(prefix) {
  const ownerId = `${prefix}-user-${randomUUID().slice(0, 8)}`;
  const projectId = `${prefix}-proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(ownerId, projectId);
  const session = createInitialErenSessionState({
    id: randomUUID(),
    ownerId,
    workspaceOwnerId: ownerId,
    workspaceId: `ws:${projectId}`,
    projectId,
    task: `Test ${prefix}`,
  });
  return { ownerId, projectId, rootDir, session };
}

test("REAL terminal mastery: headless flag injection, CI=true env, and intelligent auto-recovery diagnostics", async () => {
  // 1. Verify automatic non-interactive flag injection (preserves quoted strings)
  const npxRes = applyHeadlessCommandFlags("npx tsc --noEmit");
  assert.equal(npxRes.command, "npx --yes tsc --noEmit");
  assert.deepEqual(npxRes.appliedFlags, ["npx --yes"]);

  const npmInitRes = applyHeadlessCommandFlags("npm init && apt-get install jq");
  assert.equal(npmInitRes.command, "npm init -y && apt-get -y install jq");
  assert.deepEqual(npmInitRes.appliedFlags, ["npm -y", "apt -y"]);

  const quotedRes = applyHeadlessCommandFlags(`node -e "console.log('npx foo && npm init')"`);
  assert.equal(quotedRes.command, `node -e "console.log('npx foo && npm init')"`);
  assert.deepEqual(quotedRes.appliedFlags, []);

  // 2. REAL shell executions inside a temporary workspace
  const { ownerId, projectId, rootDir, session } = await setupWorkspace("term-mastery");
  try {
    await withTerminalMode("shell", async () => {
      // 2a. Verify CI=true and non-interactive env vars
      const envRes = await runCommand({
        userId: ownerId,
        projectId,
        command: `node -e "console.log(JSON.stringify({CI:process.env.CI,DEBIAN_FRONTEND:process.env.DEBIAN_FRONTEND,NPM_CONFIG_YES:process.env.NPM_CONFIG_YES,PIP_NO_INPUT:process.env.PIP_NO_INPUT,GIT_TERMINAL_PROMPT:process.env.GIT_TERMINAL_PROMPT}))"`,
      });
      assert.equal(envRes.ok, true);
      assert.equal(envRes.exitCode, 0);
      assert.equal(envRes.recovery, undefined);
      const parsedEnv = JSON.parse(envRes.stdout.trim());
      assert.equal(parsedEnv.CI, "true");
      assert.equal(parsedEnv.DEBIAN_FRONTEND, "noninteractive");
      assert.equal(parsedEnv.NPM_CONFIG_YES, "true");
      assert.equal(parsedEnv.PIP_NO_INPUT, "1");
      assert.equal(parsedEnv.GIT_TERMINAL_PROMPT, "0");

      // 2b. REAL failing command: command not found -> structured recovery diagnostics
      const notFoundCall = await executeErenToolCall({
        session,
        readSet: new Set(),
        toolName: "run_command",
        args: { command: "nonexistent_eren_cli_98765 --version" },
      });
      assert.equal(notFoundCall.ok, false, "Failing shell command reports ok=false with structured diagnostics");
      assert.equal(notFoundCall.result.ok, false);
      assert.equal(notFoundCall.result.exitCode, 127);
      assert.ok(notFoundCall.result.recovery, "Must attach structured recovery diagnostics");
      assert.equal(notFoundCall.result.recovery.category, "command_not_found");
      assert.equal(notFoundCall.result.recovery.missingEntity, "nonexistent_eren_cli_98765");
      assert.ok(notFoundCall.result.recovery.suggestedFixes.length >= 1);

      // 2c. REAL failing command: missing Node module -> suggests `npm install <pkg>`
      const missingPkgRes = await runCommand({
        userId: ownerId,
        projectId,
        command: `node -e "require('nonexistent-eren-pkg-42/subpath')"`,
      });
      assert.equal(missingPkgRes.ok, false);
      assert.notEqual(missingPkgRes.exitCode, 0);
      assert.ok(missingPkgRes.recovery);
      assert.equal(missingPkgRes.recovery.category, "missing_node_module");
      assert.equal(missingPkgRes.recovery.missingEntity, "nonexistent-eren-pkg-42");
      assert.ok(
        missingPkgRes.recovery.suggestedFixes.some((fix) =>
          fix.includes("npm install nonexistent-eren-pkg-42"),
        ),
        `Expected npm install suggestion, got: ${JSON.stringify(missingPkgRes.recovery.suggestedFixes)}`,
      );

      // 2d. REAL timeout with interactive [y/N] prompt -> interactive_prompt_hang recovery
      const hangRes = await runCommand({
        userId: ownerId,
        projectId,
        timeoutMs: 300,
        command: `node -e "process.stdout.write('Do you want to continue? [y/N] '); setInterval(() => {}, 1000);"`,
      });
      assert.equal(hangRes.ok, false);
      assert.equal(hangRes.timedOut, true);
      assert.equal(hangRes.exitCode, 124);
      assert.ok(hangRes.recovery);
      assert.equal(hangRes.recovery.category, "interactive_prompt_hang");
      assert.ok(hangRes.recovery.suggestedFixes.some((f) => /-y|--yes/i.test(f)));
    });
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }

  // 3. Unit coverage of additional failure categories
  const pyDiag = analyzeTerminalFailure({
    command: "python3 app.py",
    exitCode: 1,
    timedOut: false,
    stdout: "",
    stderr: "ModuleNotFoundError: No module named 'requests'",
  });
  assert.equal(pyDiag.category, "missing_python_module");
  assert.equal(pyDiag.missingEntity, "requests");
  assert.ok(pyDiag.suggestedFixes.some((f) => f.includes("pip install requests")));

  const portDiag = analyzeTerminalFailure({
    command: "node server.js",
    exitCode: 1,
    timedOut: false,
    stdout: "",
    stderr: "Error: listen EADDRINUSE: address already in use :::3000",
  });
  assert.equal(portDiag.category, "port_in_use");
  assert.equal(portDiag.missingEntity, "3000");
});

test("REAL live web_search: executes real web and image searches and returns structured JSON results", async () => {
  const { rootDir, session } = await setupWorkspace("web-search-live");
  try {
    // Web search (live network)
    const webRes = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "web_search",
      args: { query: "Node.js official website", max_results: 4 },
    });
    assert.equal(webRes.ok, true, `Live web_search failed: ${JSON.stringify(webRes.result)}`);
    assert.equal(webRes.result.ok, true);
    assert.equal(webRes.result.untrustedExternalData, true);
    assert.ok(typeof webRes.result.provider === "string" && webRes.result.provider.length > 0);
    assert.ok(Array.isArray(webRes.result.results), "results must be an array");
    assert.ok(
      webRes.result.results.length >= 1,
      `Expected >= 1 live search result, got: ${JSON.stringify(webRes.result)}`,
    );
    const first = webRes.result.results[0];
    assert.ok(typeof first.title === "string" && first.title.length > 0);
    assert.match(first.url, /^https?:\/\//i);
    assert.equal(typeof first.snippet, "string");
    assert.match(webRes.result.answer, /<<<UNTRUSTED_EXTERNAL_SEARCH_DATA/);

    // Image search (live network via Wikimedia Commons / configured search API)
    const imgRes = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "web_search",
      args: { query: "sports car", search_type: "images", max_results: 3 },
    });
    assert.equal(imgRes.ok, true, `Live image web_search failed: ${JSON.stringify(imgRes.result)}`);
    assert.equal(imgRes.result.searchType, "images");
    assert.ok(Array.isArray(imgRes.result.results) && imgRes.result.results.length >= 1);
    assert.match(imgRes.result.results[0].url, /^https:\/\//i);
    assert.match(String(imgRes.result.results[0].imageUrl || ""), /^https:\/\//i);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("REAL binary download_file: fetches public PNG intact on disk, verifies magic bytes, and enforces SSRF & path guards", async () => {
  // Declaration & mutating registry checks
  const decls = getErenFunctionDeclarations();
  assert.ok(
    decls.some((d) => d.name === "download_file"),
    "download_file must be registered in Eren function declarations",
  );
  assert.equal(isMutatingTool("download_file"), true);

  // Path validation checks
  assert.equal(assertErenSafeBinaryPath("assets/car.jpg"), "assets/car.jpg");
  assert.throws(() => assertErenSafeBinaryPath("../escape.png"), /Path traversal/i);
  assert.throws(() => assertErenSafeBinaryPath("/etc/passwd"), /Path traversal/i);
  assert.throws(() => assertErenSafeBinaryPath(".env"), /Protected path/i);
  assert.throws(() => assertErenSafeBinaryPath(".git/config"), /Protected path/i);
  assert.throws(() => assertErenSafeBinaryPath("payload.exe"), /Executable extension/i);

  const { rootDir, session } = await setupWorkspace("download-live");
  try {
    const emittedEvents = [];
    // 1. REAL download of public PNG image (https://httpbin.org/image/png)
    const dlRes = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "download_file",
      args: {
        url: "https://httpbin.org/image/png",
        path: "assets/test-car.png",
      },
      onEvent: (type, message, extra) => {
        emittedEvents.push({ type, message, extra });
      },
    });

    assert.equal(dlRes.ok, true, `Real download_file failed: ${JSON.stringify(dlRes.result)}`);
    assert.equal(dlRes.result.ok, true);
    assert.equal(dlRes.result.path, "assets/test-car.png");
    assert.equal(dlRes.result.detectedFormat, "png");
    assert.equal(dlRes.result.detectedMimeType, "image/png");
    assert.ok(dlRes.result.bytes > 100, `Expected PNG > 100 bytes, got ${dlRes.result.bytes}`);

    const savedAbs = path.join(rootDir, "assets/test-car.png");
    assert.equal(existsSync(savedAbs), true, "Downloaded binary file must exist on workspace disk");
    const diskBytes = readFileSync(savedAbs);
    assert.equal(diskBytes.byteLength, dlRes.result.bytes);

    // Exact PNG magic bytes: 89 50 4E 47 0D 0A 1A 0A (proves zero UTF-8 corruption!)
    assert.equal(diskBytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    assert.equal(detectBinarySignature(diskBytes).format, "png");
    const diskSha = createHash("sha256").update(diskBytes).digest("hex");
    assert.equal(diskSha, dlRes.result.sha256);

    assert.ok(
      session.changedFiles.some((f) => f.path === "assets/test-car.png"),
      "Downloaded asset must be tracked in session.changedFiles",
    );
    assert.ok(
      emittedEvents.some((e) => e.type === "file_changed" && e.extra?.filePath === "assets/test-car.png"),
      "download_file must emit file_changed event",
    );

    // 2. REAL SSRF protections on download_file
    const httpErr = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "download_file",
      args: { url: "http://example.com/car.jpg", path: "assets/http.jpg" },
    });
    assert.equal(httpErr.ok, false);
    assert.match(String(httpErr.result.error), /non-https/i);

    const loopbackErr = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "download_file",
      args: { url: "https://127.0.0.1/secret.png", path: "assets/loopback.png" },
    });
    assert.equal(loopbackErr.ok, false);
    assert.match(String(loopbackErr.result.error), /non-public IP/i);

    const metadataErr = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "download_file",
      args: { url: "https://169.254.169.254/latest/meta-data/", path: "assets/meta.txt" },
    });
    assert.equal(metadataErr.ok, false);
    assert.match(String(metadataErr.result.error), /non-public IP/i);

    // 3. FIXTURE check: HTML error page returned for a .jpg target is rejected instead of saving corrupt file
    await assert.rejects(
      () =>
        executeDownloadFile({
          session,
          args: { url: "https://cdn.example.com/car.jpg", path: "assets/bad-car.jpg" },
          hooks: {
            lookupAll: async () => [{ address: "93.184.216.34", family: 4 }],
            performHttpsGet: async () => ({
              statusCode: 200,
              headers: { "content-type": "text/html; charset=utf-8" },
              body: Buffer.from("<!DOCTYPE html><html><body>Access denied</body></html>"),
              truncatedByBytes: false,
            }),
          },
        }),
      /returned HTML/i,
    );
    assert.equal(existsSync(path.join(rootDir, "assets/bad-car.jpg")), false);

    // 4. REAL path traversal blocked through tool call
    const traversalErr = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "download_file",
      args: { url: "https://httpbin.org/image/png", path: "../../outside.png" },
    });
    assert.equal(traversalErr.ok, false);
    assert.match(String(traversalErr.result.error), /Path traversal/i);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});
