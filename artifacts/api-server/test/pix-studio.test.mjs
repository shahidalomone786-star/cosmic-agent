import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { build as esbuild } from "esbuild";

const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cosmic-pix-studio-test-"));
const tempDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cosmic-pix-studio-db-"));
process.env.COSMIC_WORKSPACE_ROOT = tempRoot;
process.env.COSMIC_DATA_DIR = tempDataDir;
process.env.COSMIC_ENABLE_DURABLE_STORE_IN_TEST = "1";
process.env.SESSION_SECRET = "pix-studio-test-session-secret";

const apiServerDir = path.resolve(import.meta.dirname, "..");

await esbuild({
  entryPoints: [path.resolve(apiServerDir, "src/workspace/local-workspace.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  external: ["typescript"],
  outfile: path.resolve(apiServerDir, "test-dist/local-workspace-pix.mjs"),
});

await esbuild({
  entryPoints: [path.resolve(apiServerDir, "src/pix-studio/pix-studio-service.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  external: ["typescript"],
  outfile: path.resolve(apiServerDir, "test-dist/pix-studio-service.mjs"),
});

const workspace = await import("../test-dist/local-workspace-pix.mjs");
const pixStudio = await import("../test-dist/pix-studio-service.mjs");

test("1. Shared Workspace Synchronization: IDE and Agent read/write the exact same canonical directory", async () => {
  const userId = "user-sync-1";
  const projectId = "proj-shared";

  await workspace.writeWorkspaceFile(
    userId,
    projectId,
    "src/agent-module.ts",
    "export const agentVersion = 1;\n",
  );

  const snap1 = await pixStudio.getWorkspaceTreeSnapshot(userId, projectId);
  const agentFileEntry = snap1.flatFiles.find((f) => f.path === "src/agent-module.ts");
  assert.ok(agentFileEntry, "Pix Studio snapshot must include file created by agent");
  assert.equal(snap1.workspacePath, workspace.workspacePath(userId, projectId));

  await pixStudio.copyWorkspacePath(
    userId,
    projectId,
    "src/agent-module.ts",
    "src/ide-copy.ts",
  );

  const readByAgent = await workspace.readWorkspaceFile(userId, projectId, "src/ide-copy.ts");
  assert.equal(readByAgent.content, "export const agentVersion = 1;\n");

  await workspace.renameWorkspacePath(userId, projectId, "src/ide-copy.ts", "src/ide-renamed.ts");
  const snap2 = await pixStudio.getWorkspaceTreeSnapshot(userId, projectId);
  assert.ok(snap2.flatFiles.some((f) => f.path === "src/ide-renamed.ts"));
  assert.ok(!snap2.flatFiles.some((f) => f.path === "src/ide-copy.ts"));

  await workspace.removeWorkspacePath(userId, projectId, "src/ide-renamed.ts");
  const snap3 = await pixStudio.getWorkspaceTreeSnapshot(userId, projectId);
  assert.ok(!snap3.flatFiles.some((f) => f.path === "src/ide-renamed.ts"));
});

test("2. Unsaved Editor Buffer Conflict Detection when Agent modifies open file on disk", async () => {
  const userId = "user-conflict";
  const projectId = "proj-conflict";

  const initialContent = "export const count = 1;\n";
  await workspace.writeWorkspaceFile(userId, projectId, "src/counter.ts", initialContent);
  const baseSha256 = pixStudio.sha256Hex(initialContent);

  const unsavedBuffer = "export const count = 2; // user unsaved edit\n";
  const agentDiskUpdate = "export const count = 99; // agent disk update\n";
  await workspace.writeWorkspaceFile(userId, projectId, "src/counter.ts", agentDiskUpdate);

  const comparison = await pixStudio.compareBufferWithDisk(
    userId,
    projectId,
    "src/counter.ts",
    unsavedBuffer,
    baseSha256,
  );

  assert.equal(comparison.existsOnDisk, true);
  assert.equal(comparison.hasDiskChangedSinceLoad, true);
  assert.equal(comparison.hasUnsavedBufferChanges, true);
  assert.equal(comparison.isConflict, true);
  assert.equal(comparison.diskContent, agentDiskUpdate);
  assert.ok(comparison.diffLines.some((d) => d.type === "remove"));
  assert.ok(comparison.diffLines.some((d) => d.type === "add"));
});

test("3. Security Boundaries (Tests B & C): User isolation, Project isolation, Path Traversal, Symlink escape, and Handoff Token scoping", async () => {
  await workspace.writeWorkspaceFile("alice", "proj-a", "secret.txt", "alice-project-a-data");
  await workspace.writeWorkspaceFile("alice", "proj-b", "secret.txt", "alice-project-b-data");
  await workspace.writeWorkspaceFile("bob", "proj-a", "secret.txt", "bob-project-a-data");

  const aliceSnapA = await pixStudio.getWorkspaceTreeSnapshot("alice", "proj-a");
  const aliceSnapB = await pixStudio.getWorkspaceTreeSnapshot("alice", "proj-b");
  const bobSnapA = await pixStudio.getWorkspaceTreeSnapshot("bob", "proj-a");

  assert.notEqual(aliceSnapA.workspacePath, aliceSnapB.workspacePath);
  assert.notEqual(aliceSnapA.workspacePath, bobSnapA.workspacePath);

  await assert.rejects(
    () => pixStudio.copyWorkspacePath("alice", "proj-a", "../proj-b/secret.txt", "stolen.txt"),
    { code: "path_traversal" },
  );
  await assert.rejects(
    () => pixStudio.compareBufferWithDisk("alice", "proj-a", "../../etc/passwd", "x", null),
    { code: "path_traversal" },
  );

  const outsideFile = path.join(tempRoot, "outside-host-secret.txt");
  await fs.writeFile(outsideFile, "host-secret", "utf8");
  const aliceRoot = await workspace.ensureWorkspace("alice", "proj-a");
  const symlinkPath = path.join(aliceRoot, "escape-link.txt");
  await fs.symlink(outsideFile, symlinkPath);

  await assert.rejects(
    () => pixStudio.copyWorkspacePath("alice", "proj-a", "escape-link.txt", "copied.txt"),
    { code: "symlink_forbidden" },
  );

  const handoff = await pixStudio.createIdeSessionHandoff("alice", "proj-a", "owner", "sess-alice-1");
  const validCheck = await pixStudio.verifyIdeSessionHandoffAsync(handoff.token, "alice", "proj-a");
  assert.equal(validCheck.valid, true);

  const wrongUserCheck = await pixStudio.verifyIdeSessionHandoffAsync(handoff.token, "bob", "proj-a");
  assert.equal(wrongUserCheck.valid, false);
  assert.equal(wrongUserCheck.reason, "scope_mismatch");

  const wrongProjectCheck = await pixStudio.verifyIdeSessionHandoffAsync(handoff.token, "alice", "proj-b");
  assert.equal(wrongProjectCheck.valid, false);
  assert.equal(wrongProjectCheck.reason, "scope_mismatch");

  // Revoke session and verify immediate revocation
  await pixStudio.revokeIdeHandoffByAuthSession("sess-alice-1");
  const afterRevoke = await pixStudio.verifyIdeSessionHandoffAsync(handoff.token, "alice", "proj-a");
  assert.equal(afterRevoke.valid, false);
  assert.equal(afterRevoke.reason, "session_revoked");
});

test("4. OS-Level Terminal Sandbox Escape Prevention (Tests A, B, C): Blocks /app/applet, sibling workspaces, /usr writes, drops all capabilities, and fails closed", async () => {
  const userId = "user-term";
  const projectId = "proj-term";
  await workspace.writeWorkspaceFile(
    userId,
    projectId,
    "hello.mjs",
    "console.log('PIX_TERMINAL_OK', process.env.SESSION_SECRET ?? 'REDACTED');\n",
  );
  // Create sibling user & project workspace to attempt escape into
  const bobWorkspacePath = await workspace.ensureWorkspace("bob-victim", "proj-secret");
  await workspace.writeWorkspaceFile("bob-victim", "proj-secret", "vault.txt", "TOP_SECRET_BOB");

  const pwdRes = await pixStudio.executeWorkspaceTerminalCommand(userId, projectId, "pwd");
  assert.equal(pwdRes.exitCode, 0);
  assert.equal(pwdRes.stdout.trim(), workspace.workspacePath(userId, projectId));

  const nodeRes = await pixStudio.executeWorkspaceTerminalCommand(
    userId,
    projectId,
    "node hello.mjs",
  );
  assert.equal(nodeRes.exitCode, 0);
  assert.match(nodeRes.stdout, /PIX_TERMINAL_OK REDACTED/);

  // Test A1: Attempt to read /app/applet via Node inside the OS chroot/namespace sandbox
  await workspace.writeWorkspaceFile(
    userId,
    projectId,
    "escape-app.mjs",
    "import fs from 'node:fs';\nconsole.log(fs.readdirSync('/app/applet'));\n",
  );
  const escapeAppRes = await pixStudio.executeWorkspaceTerminalCommand(
    userId,
    projectId,
    "node escape-app.mjs",
  );
  assert.notEqual(escapeAppRes.exitCode, 0, "Reading /app/applet inside sandbox must fail");
  assert.match(escapeAppRes.stderr, /ENOENT/);

  // Test A2: Attempt to read sibling user's workspace via Node inside the OS sandbox
  await workspace.writeWorkspaceFile(
    userId,
    projectId,
    "escape-sibling.mjs",
    `import fs from 'node:fs';\nconsole.log(fs.readFileSync(${JSON.stringify(path.join(bobWorkspacePath, "vault.txt"))}, 'utf8'));\n`,
  );
  const escapeSiblingRes = await pixStudio.executeWorkspaceTerminalCommand(
    userId,
    projectId,
    "node escape-sibling.mjs",
  );
  assert.notEqual(escapeSiblingRes.exitCode, 0, "Reading sibling user workspace must fail");
  assert.match(escapeSiblingRes.stderr, /ENOENT/);

  // Test A3: Attempt to list parent directory '..' via Node inside the OS sandbox
  await workspace.writeWorkspaceFile(
    userId,
    projectId,
    "escape-parent.mjs",
    "import fs from 'node:fs';\nconsole.log(JSON.stringify(fs.readdirSync('..')));\n",
  );
  const escapeParentRes = await pixStudio.executeWorkspaceTerminalCommand(
    userId,
    projectId,
    "node escape-parent.mjs",
  );
  assert.equal(escapeParentRes.exitCode, 0);
  const parentEntries = JSON.parse(escapeParentRes.stdout.trim());
  assert.deepEqual(
    parentEntries,
    [projectId],
    "Parent directory inside chroot jail must only contain the single mounted project directory",
  );

  // Test A4: Attempt to write to /usr inside the read-only bind mount
  await workspace.writeWorkspaceFile(
    userId,
    projectId,
    "escape-write-usr.mjs",
    "import fs from 'node:fs';\nfs.writeFileSync('/usr/evil.txt', 'pwn');\n",
  );
  const escapeWriteRes = await pixStudio.executeWorkspaceTerminalCommand(
    userId,
    projectId,
    "node escape-write-usr.mjs",
  );
  assert.notEqual(escapeWriteRes.exitCode, 0, "Writing to /usr must fail with EROFS");
  assert.match(escapeWriteRes.stderr, /EROFS|EACCES/);

  // Test A5: Verify Linux capabilities are completely zeroed (CapEff: 0000000000000000, NoNewPrivs: 1)
  await workspace.writeWorkspaceFile(
    userId,
    projectId,
    "check-caps.mjs",
    "import fs from 'node:fs';\nconst st = fs.readFileSync('/proc/self/status', 'utf8');\nconsole.log(st);\n",
  );
  const capsRes = await pixStudio.executeWorkspaceTerminalCommand(
    userId,
    projectId,
    "node check-caps.mjs",
  );
  assert.equal(capsRes.exitCode, 0);
  assert.match(capsRes.stdout, /NoNewPrivs:\s*1/);
  assert.match(capsRes.stdout, /CapEff:\s*0000000000000000/);
  assert.match(capsRes.stdout, /CapBnd:\s*0000000000000000/);

  // Test A6: Fail closed when OS sandbox is unavailable
  process.env.COSMIC_FORCE_SANDBOX_UNAVAILABLE = "1";
  try {
    await assert.rejects(
      () => pixStudio.executeWorkspaceTerminalCommand(userId, projectId, "pwd"),
      { code: "sandbox_unavailable" },
    );
  } finally {
    delete process.env.COSMIC_FORCE_SANDBOX_UNAVAILABLE;
  }
});

test("5. Real TypeScript Compiler Diagnostics, Interactive CDP Debugger, Full Git Source Control, and Open VSX VSIX Installation (Tests G, H, I, J)", async () => {
  const userId = "user-ide";
  const projectId = "proj-ide";

  await workspace.writeWorkspaceFile(
    userId,
    projectId,
    "app.js",
    "const alpha = 21;\nconst beta = alpha * 2;\nconsole.log('RESULT:', beta);\n",
  );
  await workspace.writeWorkspaceFile(userId, projectId, "broken.json", "{ invalid json ");
  await workspace.writeWorkspaceFile(
    userId,
    projectId,
    "src/type-check.ts",
    "const unusedVar = 999;\nexport const numVal: number = 'wrong-type';\n",
  );

  // Test H: Real TypeScript Compiler API diagnostics (type error TS2322 + unused local TS6133 + JSON error)
  const diags = await pixStudio.getWorkspaceDiagnostics(userId, projectId);
  assert.ok(diags.some((d) => d.file === "broken.json" && d.severity === "error"));
  const tsTypeErr = diags.find(
    (d) => d.file === "src/type-check.ts" && d.source.includes("TS2322"),
  );
  assert.ok(tsTypeErr, "TypeScript compiler must report TS2322 type mismatch on src/type-check.ts");
  const tsUnusedWarn = diags.find(
    (d) => d.file === "src/type-check.ts" && d.source.includes("TS6133"),
  );
  assert.ok(tsUnusedWarn, "TypeScript compiler must report TS6133 unused local on src/type-check.ts");

  // Fix src/type-check.ts and verify TS errors clear
  await workspace.writeWorkspaceFile(
    userId,
    projectId,
    "src/type-check.ts",
    "export const numVal: number = 42;\n",
  );
  const diagsAfterFix = await pixStudio.getWorkspaceDiagnostics(userId, projectId);
  assert.ok(!diagsAfterFix.some((d) => d.file === "src/type-check.ts"));

  // Test I: Real Interactive Node.js Inspector (CDP) Debugger inside OS sandbox
  const dbgSession = await pixStudio.startInteractiveDebugSession(
    userId,
    projectId,
    "app.js",
    [2],
  );
  assert.equal(dbgSession.status, "paused", "Debugger must pause at breakpoint line 2");
  assert.equal(dbgSession.pausedLine, 2);
  assert.ok(dbgSession.callStack.length >= 1, "Call stack must be populated when paused");
  assert.equal(dbgSession.locals.alpha, "21", "Scope local 'alpha' must be 21 at line 2");

  // Evaluate watch expression on paused call frame
  const afterEval = await pixStudio.evaluateInDebugSession(
    userId,
    projectId,
    dbgSession.sessionId,
    "alpha + 100",
  );
  assert.equal(afterEval.evaluations[0].result, "121");

  // Step over to line 3
  const afterStep = await pixStudio.stepInteractiveDebugSession(
    userId,
    projectId,
    dbgSession.sessionId,
    "stepOver",
  );
  assert.equal(afterStep.status, "paused");
  assert.equal(afterStep.pausedLine, 3);
  assert.equal(afterStep.locals.beta, "42", "Scope local 'beta' must be 42 after stepping over line 2");

  // Continue to completion
  const afterContinue = await pixStudio.stepInteractiveDebugSession(
    userId,
    projectId,
    dbgSession.sessionId,
    "continue",
  );
  assert.equal(afterContinue.status, "terminated");
  assert.match(afterContinue.stdout, /RESULT: 42/);

  // Test J: Full Git Source Control (init, stage, commit, branch create/checkout, discard, stash push/pop, remote)
  const gitInit = await pixStudio.initWorkspaceGitRepo(userId, projectId);
  assert.equal(gitInit.initialized, true);
  assert.ok(gitInit.files.some((f) => f.path === "app.js"));

  await pixStudio.stageWorkspaceFile(userId, projectId, "*");
  const gitAfterCommit = await pixStudio.commitWorkspaceStaged(
    userId,
    projectId,
    "Initial workspace revision",
  );
  assert.ok(gitAfterCommit.commits.length >= 1);
  assert.equal(gitAfterCommit.commits[0].message, "Initial workspace revision");

  // Create and checkout branch 'feature-x'
  const gitAfterBranch = await pixStudio.manageWorkspaceGitBranch(
    userId,
    projectId,
    "feature-x",
    "create",
  );
  assert.equal(gitAfterBranch.branch, "feature-x");
  assert.ok(gitAfterBranch.branches.includes("feature-x"));

  // Modify file and test stash push + pop
  await workspace.writeWorkspaceFile(userId, projectId, "app.js", "// stashed edit\n");
  const afterStashPush = await pixStudio.stashWorkspaceGitChanges(
    userId,
    projectId,
    "push",
    "wip-stash",
  );
  assert.equal(afterStashPush.files.length, 0);
  assert.ok(afterStashPush.stashes.length >= 1);

  const afterStashPop = await pixStudio.stashWorkspaceGitChanges(userId, projectId, "pop");
  assert.ok(afterStashPop.files.some((f) => f.path === "app.js"));

  // Discard working tree changes on app.js
  const afterDiscard = await pixStudio.discardWorkspaceFileChanges(userId, projectId, "app.js");
  assert.ok(!afterDiscard.files.some((f) => f.path === "app.js"));

  // Configure remote
  const afterRemote = await pixStudio.configureWorkspaceGitRemote(
    userId,
    projectId,
    "origin",
    "https://github.com/shahidalomone786-star/cosmic-agent.git",
    "set",
  );
  assert.ok(afterRemote.remotes.some((r) => r.name === "origin"));

  // Test G: Open VSX Extensions — recommendations in .vscode/extensions.json are NOT reported as installed unless physically in extensionsDir
  await workspace.writeWorkspaceFile(
    userId,
    projectId,
    ".vscode/extensions.json",
    JSON.stringify({ recommendations: ["esbenp.prettier-vscode"] }, null, 2),
  );
  const extBeforeInstall = await pixStudio.listWorkspaceExtensions(userId, projectId);
  const prettierBefore = extBeforeInstall.find((e) => e.id === "esbenp.prettier-vscode");
  assert.equal(
    prettierBefore?.installed,
    false,
    "Recommended extension in .vscode/extensions.json must NOT be marked installed before VSIX installation",
  );
  assert.equal(prettierBefore?.recommended, true);

  // Physically install extension into workspace extensionsDir
  const afterInstall = await pixStudio.setWorkspaceExtensionState(
    userId,
    projectId,
    "bradlc.vscode-tailwindcss",
    "install",
  );
  const tw = afterInstall.extensions.find((e) => e.id === "bradlc.vscode-tailwindcss");
  assert.equal(tw?.installed, true);
  assert.equal(tw?.enabled, true);
  assert.ok(tw?.installPath, "Installed extension must have a physical installPath in extensionsDir");
  const pkgStat = await fs.stat(path.join(tw.installPath, "package.json"));
  assert.ok(pkgStat.isFile(), "Extension package.json must exist on disk inside extensionsDir");

  // Disable & re-enable extension
  const afterDisable = await pixStudio.setWorkspaceExtensionState(
    userId,
    projectId,
    "bradlc.vscode-tailwindcss",
    "disable",
  );
  assert.equal(
    afterDisable.extensions.find((e) => e.id === "bradlc.vscode-tailwindcss")?.enabled,
    false,
  );
});

test("6. Durable Workspace Persistence & Cold-Start Recovery (Test K): Files survive local workspace directory deletion", async () => {
  const userId = "user-durable";
  const projectId = "proj-durable";

  await workspace.writeWorkspaceFile(
    userId,
    projectId,
    "src/persistent.ts",
    "export const durable = 'SURVIVED_RESTART';\n",
  );
  const physicalDir = workspace.workspacePath(userId, projectId);

  // Simulate container restart / ephemeral filesystem wipe by deleting the physical workspace directory
  await fs.rm(physicalDir, { recursive: true, force: true });

  // Reading or listing workspace automatically restores from durable database table workspace_files
  const restoredFile = await workspace.readWorkspaceFile(userId, projectId, "src/persistent.ts");
  assert.equal(restoredFile.content, "export const durable = 'SURVIVED_RESTART';\n");
});

test("7. Live HTTP API, Session Revocation on Logout, WebSocket Origin & Auth, Proxy Body Integrity, and Concurrent Users (Tests D, E, F, L)", async () => {
  const apiDir = path.resolve(import.meta.dirname, "..");
  execFileSync("node", ["./build.mjs"], { cwd: apiDir, stdio: "inherit" });

  const { spawn } = await import("node:child_process");
  const port = 34500 + Math.floor(Math.random() * 1000);
  const baseUrl = `http://127.0.0.1:${port}`;

  const serverProc = spawn("node", ["./dist/index.mjs"], {
    cwd: apiDir,
    env: {
      ...process.env,
      PORT: String(port),
      SESSION_SECRET: "pix-studio-http-test-secret",
      COSMIC_WORKSPACE_ROOT: tempRoot,
      COSMIC_DATA_DIR: tempDataDir,
    },
    stdio: "ignore",
  });

  const deadline = Date.now() + 10_000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      const h = await fetch(`${baseUrl}/api/healthz`);
      if (h.ok) {
        ready = true;
        break;
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.equal(ready, true, "API server failed to start for HTTP test");

  try {
    // 1. Unauthenticated request to Pix Studio must be rejected with 401
    const unauthRes = await fetch(`${baseUrl}/api/pix-studio/default/snapshot`);
    assert.equal(unauthRes.status, 401);

    // 2. Register User A and User B (Test L: Concurrent users)
    const regA = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: `pix-alice-${Date.now()}@example.com`,
        password: "Password123!",
      }),
    });
    assert.equal(regA.status, 201);
    const cookieA = (regA.headers.get("set-cookie") ?? "").split(";")[0];

    const regB = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: `pix-bob-${Date.now()}@example.com`,
        password: "Password123!",
      }),
    });
    assert.equal(regB.status, 201);
    const cookieB = (regB.headers.get("set-cookie") ?? "").split(";")[0];

    // 3. Start real code-server v4.99.0 runtime for User A
    const startRtRes = await fetch(`${baseUrl}/api/pix-studio/default/runtime/start`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: cookieA },
    });
    assert.equal(startRtRes.status, 200);
    const startRtBody = await startRtRes.json();
    assert.equal(startRtBody.status, "running");
    assert.ok(startRtBody.pid > 0, "code-server PID must be > 0");
    assert.equal(startRtBody.healthzStatus, "alive");
    assert.ok(startRtBody.handoffToken, "Signed session handoff token must be returned");

    // 4. User B cannot access User A's workbench using User A's handoff token or Cookie B
    const crossUserWb = await fetch(`${baseUrl}/api/pix-studio/default/workbench/healthz`, {
      headers: { cookie: `${cookieB}; pix_studio_handoff=${startRtBody.handoffToken}` },
    });
    assert.equal(
      crossUserWb.status,
      403,
      "User B must be forbidden from using User A's handoff token",
    );

    // 5. Fetch actual VS Code Workbench HTML & healthz through authenticated reverse proxy
    const wbRes = await fetch(`${baseUrl}/api/pix-studio/default/workbench/`, {
      headers: { cookie: `${cookieA}; pix_studio_handoff=${startRtBody.handoffToken}` },
      redirect: "manual",
    });
    assert.ok(wbRes.status === 200 || wbRes.status === 302);

    // Test F: Proxy Request Body Integrity — POST JSON body through /workbench/* does not hang or get swallowed by express.json()
    const postProxyRes = await fetch(`${baseUrl}/api/pix-studio/default/workbench/healthz`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: `${cookieA}; pix_studio_handoff=${startRtBody.handoffToken}`,
      },
      body: JSON.stringify({ testPayload: "raw-stream-intact" }),
    });
    assert.ok(
      postProxyRes.status >= 200 && postProxyRes.status < 500,
      `POST request with JSON body through proxy must complete without hanging (got ${postProxyRes.status})`,
    );

    // 6. Test E: Verify WebSocket upgrade security (unauthenticated -> 401, cross-origin -> 403, missing Origin with Cookie -> 403)
    const net = await import("node:net");
    const sendRawUpgrade = (headers) =>
      new Promise((resolve) => {
        const sock = net.connect(port, "127.0.0.1", () => {
          sock.write(
            "GET /api/pix-studio/default/workbench/ HTTP/1.1\r\n" +
              `Host: 127.0.0.1:${port}\r\n` +
              headers.join("\r\n") +
              "\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
          );
        });
        sock.once("data", (buf) => {
          const firstLine = buf.toString("utf8").split("\r\n")[0] ?? "";
          sock.destroy();
          resolve(firstLine);
        });
      });

    const unauthWsStatus = await sendRawUpgrade(["Origin: http://127.0.0.1:" + port]);
    assert.match(String(unauthWsStatus), /401 Unauthorized/);

    const badOriginWsStatus = await sendRawUpgrade([
      "Origin: https://evil.example.com",
      `Cookie: pix_studio_handoff=${startRtBody.handoffToken}`,
    ]);
    assert.match(String(badOriginWsStatus), /403 Forbidden/);

    const missingOriginBrowserWsStatus = await sendRawUpgrade([
      `Cookie: pix_studio_handoff=${startRtBody.handoffToken}`,
    ]);
    assert.match(
      String(missingOriginBrowserWsStatus),
      /403 Forbidden/,
      "Browser cookie WebSocket upgrade without Origin header must be rejected with 403",
    );

    // 7. Test D: Session Revocation on Logout — logging out immediately invalidates handoff token for HTTP and WebSocket
    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: "POST",
      headers: { cookie: cookieA },
    });
    assert.ok(logoutRes.status === 200 || logoutRes.status === 204);

    const wbAfterLogout = await fetch(`${baseUrl}/api/pix-studio/default/workbench/healthz`, {
      headers: { cookie: `pix_studio_handoff=${startRtBody.handoffToken}` },
    });
    assert.equal(
      wbAfterLogout.status,
      401,
      "Handoff token must be rejected with 401 immediately after session logout",
    );

    const wsAfterLogout = await sendRawUpgrade([
      `Origin: http://127.0.0.1:${port}`,
      `Cookie: pix_studio_handoff=${startRtBody.handoffToken}`,
    ]);
    assert.match(
      String(wsAfterLogout),
      /401 Unauthorized/,
      "WebSocket upgrade with handoff token from logged-out session must be rejected with 401",
    );

    if (startRtBody.pid) {
      try {
        process.kill(startRtBody.pid, "SIGKILL");
      } catch {
        // ignore
      }
    }
  } finally {
    serverProc.kill("SIGKILL");
  }
});

test("8. Frontend FileExplorerPage & Pix Studio Contract Preservation Check", async () => {
  const explorerPath = path.resolve(
    import.meta.dirname,
    "../../cosmic-agent/src/pages/file-explorer.tsx",
  );
  const explorerSource = await fs.readFile(explorerPath, "utf8");

  const requiredSelectors = [
    'data-testid="page-file-explorer"',
    'data-testid="button-new-workspace-file"',
    'data-testid="button-new-workspace-folder"',
    'data-testid="input-file-explorer-dialog"',
    'data-testid="button-save-file-explorer"',
    'data-testid="tab-file-source-workspace"',
    'data-testid="tab-file-source-github"',
    'aria-label="Rename selected file"',
    'aria-label="Delete selected file"',
    'aria-label="Refresh file tree"',
    "same existing server authorization boundary",
    "PixStudioBottomDock",
    "PixStudioDiffView",
    "PixStudioSidebarPanel",
    'data-testid="pix-conflict-banner"',
    'data-testid="iframe-pix-vscode-workbench"',
    'data-testid="button-pix-split-editor"',
  ];

  for (const selector of requiredSelectors) {
    assert.ok(
      explorerSource.includes(selector),
      `FileExplorerPage must preserve required contract element: ${selector}`,
    );
  }
});
