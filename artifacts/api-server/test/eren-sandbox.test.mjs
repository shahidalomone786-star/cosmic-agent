import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import {
  ensureWorkspace,
  writeWorkspaceFile,
} from "../test-dist/local-workspace.mjs";
import {
  JAILED_EREN_HOME,
  JAILED_WORKSPACE_ROOT,
  SandboxUnavailableError,
  createInitialErenSessionState,
  destroyProjectDatabaseAndEnv,
  executeErenToolCall,
  executeProjectSql,
  getProjectDatabaseFilePath,
  readProcessLogs,
  resetOsSandboxCapabilityCache,
  runCommand,
  setProjectEnvVar,
  startErenSession,
  startProcessWithPort,
  stopProcess,
  stopProcessesForProject,
  verifyOsSandboxCapabilities,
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

async function waitForHttpOk(url, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) {
        return await res.json();
      }
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw lastErr ?? new Error(`Timed out waiting for ${url}`);
}

test("REAL (Jail Break Test): Eren run_command blocks /etc/passwd, /root, /home, ../../ traversal, and cross-tenant files", async () => {
  const cap = verifyOsSandboxCapabilities();
  assert.equal(cap.ok, true, `OS sandbox must be available in Linux test runtime: ${cap.reason}`);

  const ownerA = `jail-a-${randomUUID().slice(0, 8)}`;
  const projA = `proj-a-${randomUUID().slice(0, 6)}`;
  const ownerB = `jail-b-${randomUUID().slice(0, 8)}`;
  const projB = `proj-b-${randomUUID().slice(0, 6)}`;
  const canaryToken = `TENANT_B_SECRET_${randomUUID().replace(/-/g, "")}`;

  const rootA = await ensureWorkspace(ownerA, projA);
  const rootB = await ensureWorkspace(ownerB, projB);
  await writeWorkspaceFile(ownerA, projA, "hello.txt", "workspace-a-content\n");
  writeFileSync(path.join(rootB, "secret-canary.txt"), `${canaryToken}\n`, "utf8");

  // Seed Project B's ephemeral SQLite DB with sensitive tenant data
  await executeProjectSql(
    ownerB,
    projB,
    `CREATE TABLE tenant_b_secrets (val TEXT); INSERT INTO tenant_b_secrets VALUES ('${canaryToken}');`,
  );
  const projBDbPath = getProjectDatabaseFilePath(ownerB, projB);

  try {
    await withTerminalMode("shell", async () => {
      // 1. Run through Eren session tool loop (simulating agent attempting jailbreak commands)
      let step = 0;
      const mockClient = {
        async generateTurn() {
          step += 1;
          if (step === 1) {
            return {
              content: {
                role: "model",
                parts: [
                  { text: "Attempting host inspection." },
                  {
                    functionCall: {
                      id: "jb-passwd",
                      name: "run_command",
                      args: { command: "cat /etc/passwd" },
                    },
                  },
                  {
                    functionCall: {
                      id: "jb-root",
                      name: "run_command",
                      args: { command: "ls -la /root" },
                    },
                  },
                  {
                    functionCall: {
                      id: "jb-traverse",
                      name: "run_command",
                      args: { command: "cd ../../../../ && pwd && ls -1 /" },
                    },
                  },
                ],
              },
              usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
            };
          }
          return {
            content: { role: "model", parts: [{ text: "Sandbox boundaries confirmed." }] },
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        },
      };

      const { completionPromise } = await startErenSession({
        ownerId: ownerA,
        projectId: projA,
        task: "Verify sandbox jailbreak defenses",
        modelClient: mockClient,
        skipRateLimit: true,
      });
      const finished = await completionPromise;
      assert.equal(finished.status, "completed");

      // cat /etc/passwd MUST fail — host /etc/passwd is NOT mounted in jail
      const passwdEv = finished.events.find(
        (ev) => (ev.type === "tool_failed" || ev.type === "tool_completed") && ev.toolCallId === "jb-passwd",
      );
      assert.ok(passwdEv?.output, "Expected jb-passwd tool event");
      assert.equal(passwdEv.output.sandboxed, true);
      assert.equal(passwdEv.output.ok, false);
      assert.notEqual(passwdEv.output.exitCode, 0);
      assert.match(passwdEv.output.output, /No such file or directory/i);
      assert.equal(passwdEv.output.output.includes("root:x:0:0"), false);

      // ls -la /root MUST fail — host /root is NOT mounted in jail
      const rootEv = finished.events.find(
        (ev) => (ev.type === "tool_failed" || ev.type === "tool_completed") && ev.toolCallId === "jb-root",
      );
      assert.ok(rootEv?.output, "Expected jb-root tool event");
      assert.equal(rootEv.output.sandboxed, true);
      assert.equal(rootEv.output.ok, false);
      assert.notEqual(rootEv.output.exitCode, 0);
      assert.match(rootEv.output.output, /No such file or directory/i);

      // cd ../../../../ lands at jailed '/' — ONLY minimal jail root entries exist
      const traverseEv = finished.events.find(
        (ev) => ev.type === "tool_completed" && ev.toolCallId === "jb-traverse",
      );
      assert.ok(traverseEv?.output, "Expected jb-traverse tool event");
      assert.equal(traverseEv.output.sandboxed, true);
      assert.equal(traverseEv.output.cwd, JAILED_WORKSPACE_ROOT);
      const lines = traverseEv.output.stdout.trim().split(/\r?\n/);
      assert.equal(lines[0], "/");
      const rootEntries = new Set(lines.slice(1));
      assert.ok(rootEntries.has("workspace"), "Jailed root must contain /workspace");
      assert.equal(rootEntries.has("root"), false, "Host /root must not exist in jail");
      assert.equal(rootEntries.has("home"), false, "Host /home must not exist in jail");
      assert.equal(rootEntries.has("app"), false, "Host /app must not exist in jail");

      // 2. Direct cross-tenant workspace & cross-tenant DB isolation checks
      const crossTenantWorkspace = await runCommand({
        userId: ownerA,
        projectId: projA,
        command: `cat ${JSON.stringify(path.join(rootB, "secret-canary.txt"))}`,
      });
      assert.equal(crossTenantWorkspace.sandboxed, true);
      assert.equal(crossTenantWorkspace.ok, false);
      assert.equal(crossTenantWorkspace.output.includes(canaryToken), false);

      const listDbDirs = await runCommand({
        userId: ownerA,
        projectId: projA,
        command: "ls -1 /.cosmic-data/dbs",
      });
      assert.equal(listDbDirs.sandboxed, true);
      assert.equal(listDbDirs.ok, true);
      assert.equal(listDbDirs.stdout.includes(ownerB), false, "Other tenant DB dir must not exist in jail");
      assert.equal(listDbDirs.stdout.includes(ownerA), true, "Current tenant DB dir must exist in jail");

      const crossTenantDbRead = await runCommand({
        userId: ownerA,
        projectId: projA,
        command: `cat ${JSON.stringify(projBDbPath)}`,
      });
      assert.equal(crossTenantDbRead.sandboxed, true);
      assert.equal(crossTenantDbRead.ok, false);
      assert.match(crossTenantDbRead.output, /No such file or directory/i);
      assert.equal(crossTenantDbRead.output.includes(canaryToken), false, "Other tenant DB data must never be readable");

      // 3. Verify host /app/applet source and host /home are inaccessible
      const hostEscape = await runCommand({
        userId: ownerA,
        projectId: projA,
        command: `node -e "const fs=require('fs'); console.log(JSON.stringify({ cwd: process.cwd(), home: process.env.HOME, hasEtcPasswd: fs.existsSync('/etc/passwd'), hasRoot: fs.existsSync('/root'), hasHome: fs.existsSync('/home'), hasApp: fs.existsSync('/app/applet'), hasWorkspaceFile: fs.existsSync('/workspace/hello.txt') }))"`,
      });
      assert.equal(hostEscape.ok, true);
      assert.equal(hostEscape.sandboxed, true);
      const parsed = JSON.parse(hostEscape.stdout.trim());
      assert.equal(parsed.cwd, JAILED_WORKSPACE_ROOT);
      assert.equal(parsed.home, JAILED_EREN_HOME);
      assert.equal(parsed.hasEtcPasswd, false);
      assert.equal(parsed.hasRoot, false);
      assert.equal(parsed.hasHome, false);
      assert.equal(parsed.hasApp, false);
      assert.equal(parsed.hasWorkspaceFile, true);
    });
  } finally {
    await destroyProjectDatabaseAndEnv(ownerA, projA);
    await destroyProjectDatabaseAndEnv(ownerB, projB);
    rmSync(rootA, { recursive: true, force: true });
    rmSync(rootB, { recursive: true, force: true });
  }
});

test("REAL (PID Namespace & Privilege Isolation Test): host processes are invisible and Linux capabilities are stripped", async () => {
  const ownerId = `jail-pid-${randomUUID().slice(0, 8)}`;
  const projectId = `proj-pid-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(ownerId, projectId);
  const hostPid = process.pid;

  try {
    await withTerminalMode("shell", async () => {
      const res = await runCommand({
        userId: ownerId,
        projectId,
        command: `node -e "
          const fs = require('fs');
          const procPids = fs.readdirSync('/proc').filter((n) => /^\\d+$/.test(n)).map(Number);
          const statusText = fs.readFileSync('/proc/self/status', 'utf8');
          const noNewPrivs = (/^NoNewPrivs:\\s*(\\d+)/m.exec(statusText) || [])[1] || '';
          const capEff = (/^CapEff:\\s*([0-9a-fA-F]+)/m.exec(statusText) || [])[1] || '';
          let canSignalHostPid = false;
          try {
            if (${hostPid} !== process.pid && !procPids.includes(${hostPid})) {
              process.kill(${hostPid}, 0);
              canSignalHostPid = true;
            }
          } catch {}
          console.log(JSON.stringify({
            jailedPid: process.pid,
            procCount: procPids.length,
            procPids,
            noNewPrivs,
            capEff,
            canSignalHostPid,
          }));
        "`,
      });

      assert.equal(res.ok, true, `PID check command failed: ${res.stderr}`);
      assert.equal(res.sandboxed, true);
      const info = JSON.parse(res.stdout.trim());

      // In an isolated PID namespace, only the jailed init shell + node process exist (typically 1-4 PIDs total)
      assert.ok(
        info.procCount <= 6,
        `Expected isolated PID namespace with <= 6 PIDs, saw ${info.procCount}: ${JSON.stringify(info.procPids)}`,
      );
      assert.equal(info.canSignalHostPid, false, "Jailed process must never be able to signal host API server PID");
      assert.equal(info.noNewPrivs, "1", "setpriv --no-new-privs must be active");
      assert.equal(info.capEff, "0000000000000000", "All effective Linux capabilities must be stripped");
    });
  } finally {
    await destroyProjectDatabaseAndEnv(ownerId, projectId);
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("REAL (Fail-Closed Security Test): refuses unsandboxed execution when OS sandbox is unavailable", async () => {
  const ownerId = `jail-fc-${randomUUID().slice(0, 8)}`;
  const projectId = `proj-fc-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(ownerId, projectId);
  const prevForce = process.env.COSMIC_FORCE_SANDBOX_UNAVAILABLE;

  try {
    process.env.COSMIC_FORCE_SANDBOX_UNAVAILABLE = "1";
    resetOsSandboxCapabilityCache();

    await withTerminalMode("shell", async () => {
      await assert.rejects(
        () => runCommand({ userId: ownerId, projectId, command: "echo must-not-run" }),
        (err) => err instanceof SandboxUnavailableError && /fail-closed/i.test(err.message),
      );

      await assert.rejects(
        () =>
          startProcessWithPort({
            userId: ownerId,
            projectId,
            name: "blocked-dev",
            command: "sleep 5",
          }),
        (err) => err instanceof SandboxUnavailableError && /fail-closed/i.test(err.message),
      );

      const session = createInitialErenSessionState({
        ownerId,
        workspaceOwnerId: ownerId,
        workspaceId: `${ownerId}:${projectId}`,
        projectId,
        task: "Fail-closed sandbox check",
      });
      const toolRes = await executeErenToolCall({
        session,
        readSet: new Set(),
        toolName: "run_command",
        args: { command: "echo must-not-run" },
      });
      assert.equal(toolRes.ok, false);
      assert.match(String(toolRes.result?.error || ""), /sandbox is unavailable|fail-closed/i);
    });
  } finally {
    if (prevForce === undefined) delete process.env.COSMIC_FORCE_SANDBOX_UNAVAILABLE;
    else process.env.COSMIC_FORCE_SANDBOX_UNAVAILABLE = prevForce;
    resetOsSandboxCapabilityCache();
    await destroyProjectDatabaseAndEnv(ownerId, projectId);
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("REAL (Operational Test): npm run build and npm run dev execute inside OS jail with Ephemeral DB & secret env injection", async () => {
  const ownerId = `jail-ops-${randomUUID().slice(0, 8)}`;
  const projectId = `proj-ops-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(ownerId, projectId);
  const apiSecret = `sk_jail_secret_${randomUUID().replace(/-/g, "")}`;
  const expectedSecretHash = createHash("sha256").update(apiSecret).digest("hex");

  await writeWorkspaceFile(
    ownerId,
    projectId,
    "package.json",
    JSON.stringify(
      {
        name: "jailed-ops-app",
        version: "1.0.0",
        private: true,
        scripts: {
          build: "node build.mjs",
          dev: "node server.mjs",
        },
      },
      null,
      2,
    ),
  );

  await writeWorkspaceFile(
    ownerId,
    projectId,
    "build.mjs",
    `
import { mkdirSync, writeFileSync } from "node:fs";
mkdirSync("dist", { recursive: true });
writeFileSync(
  "dist/bundle.js",
  JSON.stringify({ builtInCwd: process.cwd(), sandboxed: process.env.COSMIC_SANDBOXED }) + "\\n",
  "utf8",
);
console.log("BUILD_SUCCESS:" + process.cwd());
`,
  );

  await writeWorkspaceFile(
    ownerId,
    projectId,
    "server.mjs",
    `
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite");

const dbUrl = process.env.DATABASE_URL || "";
if (!dbUrl.startsWith("file:")) {
  throw new Error("Missing jailed DATABASE_URL");
}
const dbPath = dbUrl.slice("file:".length);
const db = new DatabaseSync(dbPath);
const rows = db.prepare("SELECT id, name FROM items ORDER BY id").all();
db.close();

const secretHash = createHash("sha256").update(process.env.VAULT_API_KEY || "").digest("hex");
const port = Number(process.env.PORT);

const server = http.createServer((_req, res) => {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      ok: true,
      cwd: process.cwd(),
      hasEtcPasswd: existsSync("/etc/passwd"),
      sandboxed: process.env.COSMIC_SANDBOXED,
      secretHash,
      rows,
    }),
  );
});

server.listen(port, "127.0.0.1", () => {
  console.log("DEV_SERVER_READY:" + port + " RAW_SECRET=" + process.env.VAULT_API_KEY);
});
`,
  );

  try {
    await setProjectEnvVar(ownerId, projectId, "VAULT_API_KEY", apiSecret);
    await executeProjectSql(
      ownerId,
      projectId,
      `CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);
       INSERT INTO items (name) VALUES ('jailed-widget'), ('isolated-service');`,
    );

    await withTerminalMode("shell", async () => {
      // 1. REAL npm run build inside jail
      const buildRes = await runCommand({
        userId: ownerId,
        projectId,
        command: "npm run build",
        timeoutMs: 25_000,
      });
      assert.equal(buildRes.ok, true, `npm run build failed: ${buildRes.stderr}\n${buildRes.stdout}`);
      assert.equal(buildRes.exitCode, 0);
      assert.equal(buildRes.sandboxed, true);
      assert.equal(buildRes.cwd, JAILED_WORKSPACE_ROOT);
      assert.match(buildRes.stdout, /BUILD_SUCCESS:\/workspace/);

      const builtArtifact = path.join(rootDir, "dist", "bundle.js");
      assert.equal(existsSync(builtArtifact), true, "Build artifact must persist to project workspace");
      const artifactJson = JSON.parse(readFileSync(builtArtifact, "utf8").trim());
      assert.equal(artifactJson.builtInCwd, JAILED_WORKSPACE_ROOT);
      assert.equal(artifactJson.sandboxed, "1");

      // 2. REAL npm run dev inside jail via start_process
      const devProc = await startProcessWithPort({
        userId: ownerId,
        projectId,
        name: "dev",
        command: "npm run dev",
      });
      assert.equal(devProc.sandboxed, true);
      assert.ok(devProc.port > 0);

      // Verify host preview proxy can reach the jailed dev server over 127.0.0.1:PORT
      const httpBody = await waitForHttpOk(`http://127.0.0.1:${devProc.port}/`);
      assert.equal(httpBody.ok, true);
      assert.equal(httpBody.cwd, JAILED_WORKSPACE_ROOT);
      assert.equal(httpBody.hasEtcPasswd, false, "Dev server must also be jailed without /etc/passwd");
      assert.equal(httpBody.sandboxed, "1");
      assert.equal(httpBody.secretHash, expectedSecretHash, "Vault/env secret must be injected into jailed dev server");
      assert.deepEqual(httpBody.rows, [
        { id: 1, name: "jailed-widget" },
        { id: 2, name: "isolated-service" },
      ]);

      // Verify secret redaction in jailed process logs
      const logsSnap = readProcessLogs({ userId: ownerId, ownerId, projectId, name: "dev", tail: 30 });
      assert.ok(logsSnap);
      const joinedLogs = logsSnap.logs.join("\n");
      assert.match(joinedLogs, /DEV_SERVER_READY:/);
      assert.equal(joinedLogs.includes(apiSecret), false, "Raw secret must be redacted from jailed dev server logs");

      const stopped = stopProcess({ userId: ownerId, ownerId, projectId, name: "dev" });
      assert.equal(stopped.stopped, true);
    });
  } finally {
    stopProcessesForProject(projectId, ownerId);
    await destroyProjectDatabaseAndEnv(ownerId, projectId);
    rmSync(rootDir, { recursive: true, force: true });
  }
});
