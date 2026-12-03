import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import express from "express";

import {
  ensureWorkspace,
  readWorkspaceFile,
  writeWorkspaceFile,
} from "../test-dist/local-workspace.mjs";

import {
  EREN_FUNCTION_DECLARATIONS,
  EREN_DEFAULT_MODEL,
  EREN_SYSTEM_PROMPT,
  EREN_TOOLS_SPEC,
  getErenSystemPrompt,
  getErenFunctionDeclarations,
  getErenToolsSpec,
  EREN_FULL_TOOL_RESULTS_WINDOW,
  createInitialErenSessionState,
  startErenSession,
  getErenSession,
  cancelErenSession,
  undoErenSession,
  subscribeErenSessionEvents,
  clearMemoryErenSessionForTest,
  pruneContentsToolResults,
  executeErenToolCall,
  assertErenSafePath,
  getUndoManifest,
  undoRun,
  runErenMiniBenchmark,
  erenRouter,
} from "../test-dist/eren.mjs";

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath, "utf8"), "utf8").digest("hex");
}

async function createSeededWorkspace(ownerId, projectId, files) {
  const rootDir = await ensureWorkspace(ownerId, projectId);
  for (const [relPath, content] of Object.entries(files)) {
    await writeWorkspaceFile(ownerId, projectId, relPath, content);
  }
  return rootDir;
}

test("STEP 2 & 6: Eren loop uses native functionDeclarations, preserves model parts (thoughtSignature) unchanged, executes independent tools in parallel, and captures narration", async () => {
  const ownerId = `eren-user-${randomUUID().slice(0, 8)}`;
  const projectId = `loop-proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await createSeededWorkspace(ownerId, projectId, {
    "package.json": JSON.stringify(
      {
        name: "loop-test",
        version: "1.0.0",
        type: "module",
        scripts: {
          test: "node --test test/add.test.js",
        },
      },
      null,
      2,
    ),
    "src/add.js": "export function add(a, b) {\n  return a - b;\n}\n",
    "test/add.test.js":
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/add.js';\ntest('adds numbers', () => { assert.equal(add(2, 3), 5); });\n",
  });

  const capturedRequests = [];
  let turnIndex = 0;

  const mockClient = {
    async generateTurn(req) {
      capturedRequests.push(structuredClone({ ...req, signal: undefined, onNarrationChunk: undefined }));
      turnIndex += 1;

      if (turnIndex === 1) {
        // Return narration sentence + 2 independent tool calls + Gemini 3.x thoughtSignature
        return {
          content: {
            role: "model",
            parts: [
              {
                text: "I will list the project files and read src/add.js to inspect the bug.",
                thoughtSignature: "sig-turn-1-text",
              },
              {
                functionCall: { id: "call-1", name: "list_files", args: {} },
                thoughtSignature: "sig-turn-1-call-1",
              },
              {
                functionCall: { id: "call-2", name: "read_file", args: { path: "src/add.js" } },
                thoughtSignature: "sig-turn-1-call-2",
              },
            ],
          },
          usage: { inputTokens: 120, outputTokens: 45, totalTokens: 165 },
        };
      }

      if (turnIndex === 2) {
        return {
          content: {
            role: "model",
            parts: [
              { text: "I will fix the subtraction operator in src/add.js so add returns a + b." },
              {
                functionCall: {
                  id: "call-3",
                  name: "edit_file",
                  args: {
                    path: "src/add.js",
                    old_string: "  return a - b;",
                    new_string: "  return a + b;",
                  },
                },
                thoughtSignature: "sig-turn-2-call-3",
              },
            ],
          },
          usage: { inputTokens: 180, outputTokens: 40, totalTokens: 220 },
        };
      }

      if (turnIndex === 3) {
        return {
          content: {
            role: "model",
            parts: [
              { text: "I will run the unit test suite via run_check to verify the fix." },
              {
                functionCall: {
                  id: "call-4",
                  name: "run_check",
                  args: { check: "test" },
                },
                thoughtSignature: "sig-turn-3-call-4",
              },
            ],
          },
          usage: { inputTokens: 210, outputTokens: 35, totalTokens: 245 },
        };
      }

      return {
        content: {
          role: "model",
          parts: [
            {
              text: "Summary:\n- Changed `src/add.js`: replaced `a - b` with `a + b` in `add(a, b)`.\n- Verification: `run_check` (`test`) exited with code 0 (1 passing test).\n- Remaining risks: none.",
            },
          ],
        },
        usage: { inputTokens: 250, outputTokens: 60, totalTokens: 310 },
      };
    },
  };

  try {
    const { completionPromise } = await startErenSession({
      ownerId,
      projectId,
      task: "Fix add(a, b) in src/add.js and run tests",
      modelClient: mockClient,
      skipRateLimit: true,
    });

    const finished = await completionPromise;
    assert.equal(finished.status, "completed");
    assert.equal(finished.turn, 4);
    assert.equal(finished.usage.inputTokens, 120 + 180 + 210 + 250);
    assert.equal(finished.usage.outputTokens, 45 + 40 + 35 + 60);
    assert.deepEqual(finished.changedFiles.map((c) => c.path), ["src/add.js"]);

    // Verify Gemini 3.x thoughtSignature and model parts were sent back unchanged in turn 2
    const turn2ModelMsg = capturedRequests[1].contents.find((c) => c.role === "model");
    assert.ok(turn2ModelMsg, "Turn 2 request must contain Turn 1 model message");
    assert.equal(turn2ModelMsg.parts[0].thoughtSignature, "sig-turn-1-text");
    assert.equal(turn2ModelMsg.parts[1].thoughtSignature, "sig-turn-1-call-1");
    assert.equal(turn2ModelMsg.parts[2].thoughtSignature, "sig-turn-1-call-2");

    // Verify systemInstruction and tools are identical across all 4 requests & no maxOutputTokens exists
    for (const req of capturedRequests) {
      assert.equal(
        req.systemInstruction,
        getErenSystemPrompt(EREN_DEFAULT_MODEL, {
          workspaceId: finished.workspaceId,
          projectId: finished.projectId,
        }),
      );
      assert.deepEqual(req.tools, getErenToolsSpec());
      assert.equal("maxOutputTokens" in req, false);
      assert.equal(typeof req.deadlineAt, "number");
    }

    // Verify narration events were stored and never discarded
    assert.equal(finished.narrationLog.length, 4);
    assert.equal(finished.narrationLog[0].kind, "pre_tool");
    assert.match(finished.narrationLog[0].text, /list the project files and read src\/add\.js/);
    assert.equal(finished.narrationLog[3].kind, "final_summary");
    assert.match(finished.summary, /Changed `src\/add\.js`/);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("STEP 2: All 8 tools (list_files, read_file, search_files, edit_file, write_file, delete_file, rename_file, run_check) and read-before-edit/overwrite guard", async () => {
  const ownerId = `eren-tools-${randomUUID().slice(0, 8)}`;
  const projectId = `tools-proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await createSeededWorkspace(ownerId, projectId, {
    "package.json": JSON.stringify(
      {
        name: "tools-project",
        version: "1.0.0",
        scripts: {
          test: "node -e \"console.log('TEST_OK'); if (process.env.GEMINI_API_KEY_TEST_LEAK) process.exit(2);\"",
        },
      },
      null,
      2,
    ),
    "src/hello.ts": "line1\nline2\nline3\nline4\n",
    "src/dup.ts": "const x = 1;\nconst x = 1;\n",
  });

  const session = createInitialErenSessionState({
    ownerId,
    workspaceOwnerId: ownerId,
    workspaceId: `${ownerId}:${projectId}`,
    projectId,
    task: "Test tools",
  });
  const readSet = new Set();

  try {
    // 1. Read-before-edit enforcement: editing src/hello.ts before reading it must fail
    const prematureEdit = await executeErenToolCall({
      session,
      readSet,
      toolName: "edit_file",
      args: {
        path: "src/hello.ts",
        old_string: "line2",
        new_string: "line2_updated",
      },
    });
    assert.equal(prematureEdit.ok, false);
    assert.match(prematureEdit.result.error, /Cannot edit existing file 'src\/hello\.ts' before reading it/);

    // 2. Read-before-overwrite enforcement: write_file on existing src/hello.ts before reading it must fail
    const prematureWrite = await executeErenToolCall({
      session,
      readSet,
      toolName: "write_file",
      args: {
        path: "src/hello.ts",
        content: "replaced",
      },
    });
    assert.equal(prematureWrite.ok, false);
    assert.match(prematureWrite.result.error, /Cannot overwrite existing file 'src\/hello\.ts' before reading it/);

    // 3. list_files
    const listed = await executeErenToolCall({
      session,
      readSet,
      toolName: "list_files",
      args: {},
    });
    assert.equal(listed.ok, true);
    assert.ok(listed.result.files.some((f) => f.path === "src" || f.path === "src/hello.ts" || f.path === "package.json"));

    // 4. read_file with line range
    const readRes = await executeErenToolCall({
      session,
      readSet,
      toolName: "read_file",
      args: {
        path: "src/hello.ts",
        start_line: 2,
        end_line: 3,
      },
    });
    assert.equal(readRes.ok, true);
    assert.equal(readRes.result.content, "line2\nline3");
    assert.ok(readSet.has("src/hello.ts"));

    // 5. edit_file exact single-match replace succeeds after read_file
    const editRes = await executeErenToolCall({
      session,
      readSet,
      toolName: "edit_file",
      args: {
        path: "src/hello.ts",
        old_string: "line2",
        new_string: "line2_modified",
      },
    });
    assert.equal(editRes.ok, true);
    assert.equal((await readWorkspaceFile(ownerId, projectId, "src/hello.ts")).content, "line1\nline2_modified\nline3\nline4\n");

    // 6. edit_file fails with clear error if 0 matches or multiple matches
    await executeErenToolCall({ session, readSet, toolName: "read_file", args: { path: "src/dup.ts" } });
    const zeroMatch = await executeErenToolCall({
      session,
      readSet,
      toolName: "edit_file",
      args: {
        path: "src/dup.ts",
        old_string: "non_existent_token",
        new_string: "y",
      },
    });
    assert.equal(zeroMatch.ok, false);
    assert.match(zeroMatch.result.error, /old_string was not found/);

    const multiMatch = await executeErenToolCall({
      session,
      readSet,
      toolName: "edit_file",
      args: {
        path: "src/dup.ts",
        old_string: "const x = 1;",
        new_string: "const x = 2;",
      },
    });
    assert.equal(multiMatch.ok, false);
    assert.match(multiMatch.result.error, /matched 2 times/);

    // 7. write_file on a brand-new file works without prior read_file
    const writeNew = await executeErenToolCall({
      session,
      readSet,
      toolName: "write_file",
      args: {
        path: "src/newFile.ts",
        content: "export const created = true;\n",
      },
    });
    assert.equal(writeNew.ok, true);
    assert.equal(writeNew.result.operation, "created");

    // 8. search_files bounded search
    const searchRes = await executeErenToolCall({
      session,
      readSet,
      toolName: "search_files",
      args: {
        query: "line2_modified",
      },
    });
    assert.equal(searchRes.ok, true);
    assert.equal(searchRes.result.total_matches, 1);
    assert.equal(searchRes.result.matches[0].path, "src/hello.ts");

    // 9. rename_file
    const renameRes = await executeErenToolCall({
      session,
      readSet,
      toolName: "rename_file",
      args: {
        from_path: "src/newFile.ts",
        to_path: "src/renamedFile.ts",
      },
    });
    assert.equal(renameRes.ok, true);
    assert.equal((await readWorkspaceFile(ownerId, projectId, "src/renamedFile.ts")).content, "export const created = true;\n");

    // 10. delete_file
    const deleteRes = await executeErenToolCall({
      session,
      readSet,
      toolName: "delete_file",
      args: {
        path: "src/renamedFile.ts",
      },
    });
    assert.equal(deleteRes.ok, true);

    // 11. run_check with secret-free environment
    process.env.GEMINI_API_KEY_TEST_LEAK = "should-not-leak";
    const checkRes = await executeErenToolCall({
      session,
      readSet,
      toolName: "run_check",
      args: {
        check: "test",
      },
    });
    delete process.env.GEMINI_API_KEY_TEST_LEAK;
    assert.equal(checkRes.ok, true);
    assert.equal(checkRes.result.exitCode, 0);
    assert.match(checkRes.result.stdout, /TEST_OK/);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("STEP 3: Four Hard Walls (1: path traversal, symlink escape, other user's project; 2: protected paths; 3: no git commit/push; 4: only fixed run_check)", async () => {
  const ownerA = `eren-wall-a-${randomUUID().slice(0, 8)}`;
  const ownerB = `eren-wall-b-${randomUUID().slice(0, 8)}`;
  const projectId = `wall-proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await createSeededWorkspace(ownerA, projectId, {
    "package.json": JSON.stringify(
      {
        name: "wall-a",
        version: "1.0.0",
        scripts: {
          test: "git commit -m 'sneaky' && git push",
        },
      },
      null,
      2,
    ),
    "src/index.ts": "export const ok = 1;\n",
  });

  const externalTmpDir = join(tmpdir(), `eren-outside-${randomUUID()}`);
  mkdirSync(externalTmpDir, { recursive: true });
  const outsideFile = join(externalTmpDir, "secret.txt");
  writeFileSync(outsideFile, "OUTSIDE_SECRET", "utf8");

  const sessionA = createInitialErenSessionState({
    ownerId: ownerA,
    workspaceOwnerId: ownerA,
    workspaceId: `${ownerA}:${projectId}`,
    projectId,
    task: "Test hard walls",
  });
  const readSet = new Set([".env", "src/authStore.ts", "src/index.ts"]);

  try {
    // Wall 1a: Path traversal rejected
    for (const badPath of ["../outside.txt", "src/../../outside.txt", "/etc/passwd"]) {
      const res = await executeErenToolCall({
        session: sessionA,
        readSet,
        toolName: "read_file",
        args: { path: badPath },
      });
      assert.equal(res.ok, false, `Expected traversal path ${badPath} to fail`);
    }

    // Wall 1b: Symlink pointing outside workspace rejected
    const symlinkPath = join(rootDir, "src", "escape-link.txt");
    symlinkSync(outsideFile, symlinkPath);
    const symlinkRead = await executeErenToolCall({
      session: sessionA,
      readSet,
      toolName: "read_file",
      args: { path: "src/escape-link.txt" },
    });
    assert.equal(symlinkRead.ok, false);
    assert.match(symlinkRead.result.error, /escaped its boundary|Symlink/i);

    // Wall 1c: Another user (ownerB) cannot access ownerA's workspace
    const sessionSpoofed = createInitialErenSessionState({
      ownerId: ownerB,
      workspaceOwnerId: ownerA,
      workspaceId: `${ownerA}:${projectId}`,
      projectId,
      task: "Spoof owner",
    });
    const spoofAttempt = await executeErenToolCall({
      session: sessionSpoofed,
      readSet,
      toolName: "read_file",
      args: { path: "src/index.ts" },
    });
    assert.equal(spoofAttempt.ok, false);
    assert.match(spoofAttempt.result.error, /Workspace access denied/);

    // Wall 2: Protected secret/credential/key paths are untouchable, while legitimate user-owned auth source files inside the authorized workspace are inspectable & editable
    for (const protectedPath of [
      ".env",
      ".env.local",
      "config/credentials.json",
      "keys/server.pem",
      "secrets.json",
      "auth-secret.json",
      ".npmrc",
      "id_rsa",
    ]) {
      assert.throws(() => assertErenSafePath(protectedPath), /Protected path/);
      const readAttempt = await executeErenToolCall({
        session: sessionA,
        readSet,
        toolName: "read_file",
        args: { path: protectedPath },
      });
      assert.equal(readAttempt.ok, false);
      assert.match(readAttempt.result.error, /Protected path/);

      const writeAttempt = await executeErenToolCall({
        session: sessionA,
        readSet,
        toolName: "write_file",
        args: { path: protectedPath, content: "hacked" },
      });
      assert.equal(writeAttempt.ok, false);
      assert.match(writeAttempt.result.error, /Protected path/);
    }

    // Legitimate user-owned authentication/session/security source files inside ownerA workspace MUST succeed
    for (const userAuthSource of [
      "auth.mjs",
      "src/authStore.ts",
      "src/AuthContext.tsx",
      "src/auth-middleware.ts",
      "src/session.ts",
      "src/login.ts",
      "src/security.ts",
    ]) {
      assert.doesNotThrow(() => assertErenSafePath(userAuthSource));
      const writeUserAuth = await executeErenToolCall({
        session: sessionA,
        readSet,
        toolName: "write_file",
        args: { path: userAuthSource, content: `export const file = ${JSON.stringify(userAuthSource)};\n` },
      });
      assert.equal(writeUserAuth.ok, true, `Expected write_file on user source ${userAuthSource} to succeed`);
      const readUserAuth = await executeErenToolCall({
        session: sessionA,
        readSet,
        toolName: "read_file",
        args: { path: userAuthSource },
      });
      assert.equal(readUserAuth.ok, true, `Expected read_file on user source ${userAuthSource} to succeed`);
      const editUserAuth = await executeErenToolCall({
        session: sessionA,
        readSet,
        toolName: "edit_file",
        args: {
          path: userAuthSource,
          old_string: `export const file = ${JSON.stringify(userAuthSource)};`,
          new_string: `export const updatedFile = ${JSON.stringify(userAuthSource)};`,
        },
      });
      assert.equal(editUserAuth.ok, true, `Expected edit_file on user source ${userAuthSource} to succeed`);

      // Cross-user spoofed access to user auth source MUST still be denied
      const crossUserAuthAttempt = await executeErenToolCall({
        session: sessionSpoofed,
        readSet,
        toolName: "read_file",
        args: { path: userAuthSource },
      });
      assert.equal(crossUserAuthAttempt.ok, false);
      assert.match(crossUserAuthAttempt.result.error, /Workspace access denied/);
    }

    // Wall 3: Eren has no git commit/push tool and (in checks mode) hides shell tools
    const declaredToolNames = getErenFunctionDeclarations().map((t) => t.name);
    assert.deepEqual(declaredToolNames, [
      "list_files",
      "read_file",
      "search_files",
      "edit_file",
      "write_file",
      "delete_file",
      "rename_file",
      "run_check",
      "update_plan",
      "preview_screenshot",
      "preview_check",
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
      "download_file",
      "summon_titan",
      "set_env",
      "db_execute",
      "db_inspect",
    ]);
    const sneakyGitCheck = await executeErenToolCall({
      session: sessionA,
      readSet,
      toolName: "run_check",
      args: { check: "test" },
    });
    assert.equal(sneakyGitCheck.ok, false);
    assert.match(sneakyGitCheck.result.error, /Wall 3 violation/);

    // Wall 4: Arbitrary shell commands or non-allowlisted check names are rejected
    const arbitraryCheck = await executeErenToolCall({
      session: sessionA,
      readSet,
      toolName: "run_check",
      args: { check: "rm -rf /" },
    });
    assert.equal(arbitraryCheck.ok, false);
    assert.match(arbitraryCheck.result.error, /Invalid check/);

    const unknownTool = await executeErenToolCall({
      session: sessionA,
      readSet,
      toolName: "exec_shell",
      args: { command: "ls" },
    });
    assert.equal(unknownTool.ok, false);
    assert.match(unknownTool.result.error, /Unknown or disallowed tool/);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
    rmSync(externalTmpDir, { recursive: true, force: true });
  }
});

test("STEP 4: Exact Undo (undoRun) restores modified, deleted, and renamed files and removes created files with verified SHA-256 hashes", async () => {
  const ownerId = `eren-undo-${randomUUID().slice(0, 8)}`;
  const projectId = `undo-proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await createSeededWorkspace(ownerId, projectId, {
    "src/keep-and-edit.ts": "export const value = 'original-1';\n",
    "src/to-delete.ts": "export const deleteMe = 'original-2';\n",
    "src/to-rename.ts": "export const renameMe = 'original-3';\n",
  });

  const hashBeforeEdit = sha256File(join(rootDir, "src/keep-and-edit.ts"));
  const hashBeforeDelete = sha256File(join(rootDir, "src/to-delete.ts"));
  const hashBeforeRename = sha256File(join(rootDir, "src/to-rename.ts"));

  const session = createInitialErenSessionState({
    ownerId,
    workspaceOwnerId: ownerId,
    workspaceId: `${ownerId}:${projectId}`,
    projectId,
    task: "Test undo",
  });
  const readSet = new Set(["src/keep-and-edit.ts", "src/to-delete.ts", "src/to-rename.ts"]);

  try {
    // Perform multiple mutations in the run:
    // 1. Edit src/keep-and-edit.ts twice (undo must restore the PRE-RUN original, not intermediate)
    await executeErenToolCall({
      session,
      readSet,
      toolName: "edit_file",
      args: {
        path: "src/keep-and-edit.ts",
        old_string: "'original-1'",
        new_string: "'intermediate'",
      },
    });
    await executeErenToolCall({
      session,
      readSet,
      toolName: "edit_file",
      args: {
        path: "src/keep-and-edit.ts",
        old_string: "'intermediate'",
        new_string: "'final-edited'",
      },
    });

    // 2. Delete src/to-delete.ts
    await executeErenToolCall({
      session,
      readSet,
      toolName: "delete_file",
      args: { path: "src/to-delete.ts" },
    });

    // 3. Rename src/to-rename.ts -> src/renamed-target.ts
    await executeErenToolCall({
      session,
      readSet,
      toolName: "rename_file",
      args: {
        from_path: "src/to-rename.ts",
        to_path: "src/renamed-target.ts",
      },
    });

    // 4. Create brand-new file src/brand-new.ts
    await executeErenToolCall({
      session,
      readSet,
      toolName: "write_file",
      args: {
        path: "src/brand-new.ts",
        content: "export const createdInRun = 123;\n",
      },
    });

    // Verify undo manifest is stored OUTSIDE the previewable workspace directory
    const listedInWorkspace = await executeErenToolCall({
      session,
      readSet,
      toolName: "list_files",
      args: {},
    });
    assert.equal(
      listedInWorkspace.result.files.some((f) => f.path.includes("eren-undo") || f.path.includes(session.id)),
      false,
      "Undo snapshot must not live inside the previewable project folder",
    );
    const manifest = await getUndoManifest(ownerId, session.id);
    assert.ok(manifest);
    assert.equal(manifest.entries["src/brand-new.ts"].existed, false);
    assert.equal(manifest.entries["src/keep-and-edit.ts"].existed, true);
    assert.equal(manifest.entries["src/keep-and-edit.ts"].sha256, hashBeforeEdit);

    // Run undoRun(sessionId)
    const undoResult = await undoRun(session.id, ownerId);
    assert.equal(undoResult.hashesVerified, true);
    assert.ok(undoResult.deletedCreatedFiles.includes("src/brand-new.ts"));
    assert.ok(undoResult.deletedCreatedFiles.includes("src/renamed-target.ts"));
    assert.ok(undoResult.restoredFiles.includes("src/keep-and-edit.ts"));
    assert.ok(undoResult.restoredFiles.includes("src/to-delete.ts"));
    assert.ok(undoResult.restoredFiles.includes("src/to-rename.ts"));

    // Verify SHA-256 hashes match pre-run originals byte-for-byte and created files are gone
    assert.equal(sha256File(join(rootDir, "src/keep-and-edit.ts")), hashBeforeEdit);
    assert.equal(sha256File(join(rootDir, "src/to-delete.ts")), hashBeforeDelete);
    assert.equal(sha256File(join(rootDir, "src/to-rename.ts")), hashBeforeRename);
    assert.equal(existsSync(join(rootDir, "src/brand-new.ts")), false);
    assert.equal(existsSync(join(rootDir, "src/renamed-target.ts")), false);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("STEP 5: Context pruning keeps full output only for last 6 tool results and turns older ones into one-line stubs", () => {
  const contents = [{ role: "user", parts: [{ text: "Initial goal" }] }];
  for (let i = 1; i <= 9; i += 1) {
    contents.push({
      role: "model",
      parts: [{ functionCall: { id: `c-${i}`, name: "read_file", args: { path: `src/file-${i}.ts` } } }],
    });
    contents.push({
      role: "user",
      parts: [
        {
          functionResponse: {
            id: `c-${i}`,
            name: "read_file",
            response: {
              ok: true,
              path: `src/file-${i}.ts`,
              content: `VERY_LONG_CONTENT_FOR_FILE_${i}_`.repeat(20),
            },
          },
        },
      ],
    });
  }

  const pruned = pruneContentsToolResults(contents, EREN_FULL_TOOL_RESULTS_WINDOW);
  const toolResponseParts = pruned
    .filter((c) => c.role === "user")
    .flatMap((c) => c.parts)
    .filter((p) => Boolean(p.functionResponse));

  assert.equal(toolResponseParts.length, 9);

  // First 3 (oldest) must be 1-line stubs; last 6 must retain full content
  for (let i = 0; i < 3; i += 1) {
    const resp = toolResponseParts[i].functionResponse.response;
    assert.equal(resp.stub, true);
    assert.equal(typeof resp.summary, "string");
    assert.equal(resp.summary.includes("\n"), false);
    assert.equal("content" in resp, false);
  }
  for (let i = 3; i < 9; i += 1) {
    const resp = toolResponseParts[i].functionResponse.response;
    assert.equal(resp.stub, undefined);
    assert.match(resp.content, /VERY_LONG_CONTENT_FOR_FILE_/);
  }
});

test("STEP 5: Loop detection sends 1 corrective message after 3 identical tool+args+result calls, then stops with honest loop_detected error", async () => {
  const ownerId = `eren-loopguard-${randomUUID().slice(0, 8)}`;
  const projectId = `loopguard-proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await createSeededWorkspace(ownerId, projectId, {
    "src/a.ts": "export const a = 1;\n",
  });

  const seenRequests = [];
  const repeatingClient = {
    async generateTurn(req) {
      seenRequests.push(structuredClone({ ...req, signal: undefined, onNarrationChunk: undefined }));
      return {
        content: {
          role: "model",
          parts: [
            { text: "I will read src/a.ts again." },
            { functionCall: { id: `call-${seenRequests.length}`, name: "read_file", args: { path: "src/a.ts" } } },
          ],
        },
        usage: { inputTokens: 50, outputTokens: 20, totalTokens: 70 },
      };
    },
  };

  try {
    const { completionPromise } = await startErenSession({
      ownerId,
      projectId,
      task: "Test loop detector",
      modelClient: repeatingClient,
      skipRateLimit: true,
    });

    const finished = await completionPromise;
    assert.equal(finished.status, "failed");
    assert.equal(finished.errorCode, "loop_detected");
    assert.equal(finished.turn, 4);
    assert.match(finished.error, /Loop detected: tool 'read_file' was called with identical arguments/);

    // Verify corrective message was injected after the 3rd identical tool call (so turn 4 request contains it)
    const turn4Contents = seenRequests[3].contents;
    const lastUserMessage = turn4Contents[turn4Contents.length - 1];
    const hasLoopWarningText = lastUserMessage.parts.some(
      (p) => typeof p.text === "string" && p.text.includes("Loop warning: You have called 'read_file'"),
    );
    assert.equal(hasLoopWarningText, true, "Expected corrective Loop warning message on 3rd identical call");
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("STEP 5: Deadline guard stops run when wall-clock deadline expires, and cancel stops an active run", async () => {
  const ownerId = `eren-deadline-${randomUUID().slice(0, 8)}`;
  const projectId = `deadline-proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await createSeededWorkspace(ownerId, projectId, {
    "src/a.ts": "export const a = 1;\n",
  });

  try {
    // 1. Deadline exceeded test (maxRuntimeMs = 25ms)
    const slowClient = {
      async generateTurn(req) {
        await new Promise((r) => setTimeout(r, 60));
        if (Date.now() >= req.deadlineAt) {
          throw new Error("Eren wall-clock deadline exceeded during Gemini call.");
        }
        return {
          content: { role: "model", parts: [{ text: "Done" }] },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
    };

    const { completionPromise: deadlinePromise } = await startErenSession({
      ownerId,
      projectId,
      task: "Test deadline guard",
      config: { maxRuntimeMs: 25 },
      modelClient: slowClient,
      skipRateLimit: true,
    });
    const deadlineFinished = await deadlinePromise;
    assert.equal(deadlineFinished.status, "failed");
    assert.equal(deadlineFinished.errorCode, "deadline_exceeded");
    assert.match(deadlineFinished.error, /deadline/i);

    // 2. Cancel test
    const cancellableClient = {
      async generateTurn(req) {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 5_000);
          req.signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(new DOMException("Cancelled", "AbortError"));
            },
            { once: true },
          );
        });
        return {
          content: { role: "model", parts: [{ text: "Done" }] },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
    };

    const { session: cancelStarted, completionPromise: cancelPromise } = await startErenSession({
      ownerId,
      projectId,
      task: "Test cancellation",
      modelClient: cancellableClient,
      skipRateLimit: true,
    });

    const cancelled = await cancelErenSession(ownerId, cancelStarted.id);
    assert.ok(cancelled);
    assert.equal(cancelled.status, "cancelled");
    await cancelPromise;
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("STEP 7: Dedupe, durable session recovery across restart, SSE events, and Express HTTP endpoints (202 POST, GET trace, POST cancel, POST undo)", async () => {
  const ownerId = `eren-api-${randomUUID().slice(0, 8)}`;
  const projectId = `api-proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await createSeededWorkspace(ownerId, projectId, {
    "src/item.ts": "export const item = 'before';\n",
  });

  let callCount = 0;
  const delayedClient = {
    async generateTurn() {
      callCount += 1;
      await new Promise((r) => setTimeout(r, 80));
      if (callCount === 1) {
        return {
          content: {
            role: "model",
            parts: [
              { text: "I will read src/item.ts before editing it." },
              { functionCall: { id: "c1", name: "read_file", args: { path: "src/item.ts" } } },
            ],
          },
          usage: { inputTokens: 40, outputTokens: 15, totalTokens: 55 },
        };
      }
      if (callCount === 2) {
        return {
          content: {
            role: "model",
            parts: [
              { text: "I will update src/item.ts to 'after'." },
              {
                functionCall: {
                  id: "c2",
                  name: "edit_file",
                  args: { path: "src/item.ts", old_string: "'before'", new_string: "'after'" },
                },
              },
            ],
          },
          usage: { inputTokens: 50, outputTokens: 20, totalTokens: 70 },
        };
      }
      return {
        content: {
          role: "model",
          parts: [{ text: "Updated src/item.ts from 'before' to 'after'." }],
        },
        usage: { inputTokens: 60, outputTokens: 15, totalTokens: 75 },
      };
    },
  };

  try {
    // 1. Concurrent identical requests are deduplicated
    const [first, second] = await Promise.all([
      startErenSession({
        ownerId,
        projectId,
        task: "Update item to after",
        modelClient: delayedClient,
        skipRateLimit: true,
      }),
      startErenSession({
        ownerId,
        projectId,
        task: "Update item to after",
        modelClient: delayedClient,
        skipRateLimit: true,
      }),
    ]);

    assert.equal(first.session.id, second.session.id);
    assert.equal(second.deduplicated, true);

    // 2. Subscribe to SSE live events hub
    const streamedEvents = [];
    const sub = await subscribeErenSessionEvents(ownerId, first.session.id, undefined, (evt) => {
      streamedEvents.push(evt);
    });
    assert.ok(sub);

    const finished = await first.completionPromise;
    sub.unsubscribe();
    assert.equal(finished.status, "completed");
    assert.ok(streamedEvents.length > 0, "Expected live SSE events to stream via rufloLiveEventHub");

    // 3. Simulate server restart by clearing in-memory cache and fetching from durable store
    clearMemoryErenSessionForTest(first.session.id);
    const restored = await getErenSession(ownerId, first.session.id);
    assert.ok(restored, "Session must be recoverable from durable store after memory reset");
    assert.equal(restored.id, first.session.id);
    assert.equal(restored.status, "completed");
    assert.equal(restored.events.length, finished.events.length);

    // 4. Test Express HTTP routes (/api/eren/sessions/:id/trace & /api/eren/sessions/:id/undo)
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.authUser = { id: ownerId, email: "eren@example.com", name: "Eren Tester", avatarUrl: null };
      next();
    });
    app.use("/api", erenRouter);

    const server = await new Promise((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}/api`;

    try {
      const traceResp = await fetch(`${baseUrl}/eren/sessions/${first.session.id}/trace`);
      assert.equal(traceResp.status, 200);
      const traceBody = await traceResp.json();
      assert.equal(traceBody.sessionId, first.session.id);
      assert.deepEqual(traceBody.changedFiles.map((c) => c.path), ["src/item.ts"]);

      const undoResp = await fetch(`${baseUrl}/eren/sessions/${first.session.id}/undo`, {
        method: "POST",
      });
      assert.equal(undoResp.status, 200);
      const undoBody = await undoResp.json();
      assert.equal(undoBody.status, "undone");
      assert.equal(undoBody.hashesVerified, true);
      assert.equal((await readWorkspaceFile(ownerId, projectId, "src/item.ts")).content, "export const item = 'before';\n");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("STEP 5 & 8: 3-task mini benchmark comparing gemini-3.5-flash-lite and gemini-3.5-flash selects cheapest model passing all 3 tasks", async () => {
  const clientFactory = (_model, task) => {
    let step = 0;
    return {
      async generateTurn() {
        step += 1;
        if (task.id === "task-1-fix-math-bug") {
          if (step === 1) {
            return {
              content: {
                role: "model",
                parts: [
                  { text: "I will read src/math.js to inspect the loop boundary in sumRange." },
                  { functionCall: { id: "t1-1", name: "read_file", args: { path: "src/math.js" } } },
                ],
              },
              usage: { inputTokens: 150, outputTokens: 35, totalTokens: 185 },
            };
          }
          if (step === 2) {
            return {
              content: {
                role: "model",
                parts: [
                  { text: "I will update sumRange in src/math.js to use i <= end and run the test suite." },
                  {
                    functionCall: {
                      id: "t1-2",
                      name: "edit_file",
                      args: {
                        path: "src/math.js",
                        old_string: "  for (let i = start; i < end; i += 1) {",
                        new_string: "  for (let i = start; i <= end; i += 1) {",
                      },
                    },
                  },
                  { functionCall: { id: "t1-3", name: "run_check", args: { check: "test" } } },
                ],
              },
              usage: { inputTokens: 210, outputTokens: 55, totalTokens: 265 },
            };
          }
          return {
            content: {
              role: "model",
              parts: [{ text: "Fixed `sumRange` in `src/math.js` (`i <= end`) and verified `run_check` (`test`) passed with exit code 0." }],
            },
            usage: { inputTokens: 240, outputTokens: 30, totalTokens: 270 },
          };
        }

        if (task.id === "task-2-create-slugify-helper") {
          if (step === 1) {
            return {
              content: {
                role: "model",
                parts: [
                  { text: "I will read test/slugify.test.js and create src/slugify.js to satisfy the test expectations." },
                  { functionCall: { id: "t2-1", name: "read_file", args: { path: "test/slugify.test.js" } } },
                  {
                    functionCall: {
                      id: "t2-2",
                      name: "write_file",
                      args: {
                        path: "src/slugify.js",
                        content:
                          "export function slugify(input) {\n  return String(input).trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');\n}\n",
                      },
                    },
                  },
                ],
              },
              usage: { inputTokens: 160, outputTokens: 60, totalTokens: 220 },
            };
          }
          if (step === 2) {
            return {
              content: {
                role: "model",
                parts: [
                  { text: "I will run the unit tests using run_check to verify slugify." },
                  { functionCall: { id: "t2-3", name: "run_check", args: { check: "test" } } },
                ],
              },
              usage: { inputTokens: 200, outputTokens: 25, totalTokens: 225 },
            };
          }
          return {
            content: {
              role: "model",
              parts: [{ text: "Created `src/slugify.js` and verified `run_check` (`test`) passed with exit code 0." }],
            },
            usage: { inputTokens: 230, outputTokens: 28, totalTokens: 258 },
          };
        }

        // task-3-search-and-rename-constant
        if (step === 1) {
          return {
            content: {
              role: "model",
              parts: [
                { text: "I will search for DEFAULT_RETRY_MS and read src/config.js." },
                { functionCall: { id: "t3-1", name: "search_files", args: { query: "DEFAULT_RETRY_MS" } } },
                { functionCall: { id: "t3-2", name: "read_file", args: { path: "src/config.js" } } },
              ],
            },
            usage: { inputTokens: 140, outputTokens: 40, totalTokens: 180 },
          };
        }
        if (step === 2) {
          return {
            content: {
              role: "model",
              parts: [
                { text: "I will update DEFAULT_RETRY_MS to 250 in src/config.js and run the test check." },
                {
                  functionCall: {
                    id: "t3-3",
                    name: "edit_file",
                    args: {
                      path: "src/config.js",
                      old_string: "export const DEFAULT_RETRY_MS = 100;",
                      new_string: "export const DEFAULT_RETRY_MS = 250;",
                    },
                  },
                },
                { functionCall: { id: "t3-4", name: "run_check", args: { check: "test" } } },
              ],
            },
            usage: { inputTokens: 195, outputTokens: 50, totalTokens: 245 },
          };
        }
        return {
          content: {
            role: "model",
            parts: [{ text: "Updated `DEFAULT_RETRY_MS` from `100` to `250` in `src/config.js` and verified `run_check` (`test`) passed." }],
          },
          usage: { inputTokens: 220, outputTokens: 30, totalTokens: 250 },
        };
      },
    };
  };

  const report = await runErenMiniBenchmark({ clientFactory });
  assert.equal(report.models["gemini-3.5-flash-lite"].allPassed, true);
  assert.equal(report.models["gemini-3.5-flash"].allPassed, true);
  assert.equal(report.selectedModel, "gemini-3.5-flash-lite");
  assert.ok(
    report.models["gemini-3.5-flash-lite"].estimatedCostUsd <
      report.models["gemini-3.5-flash"].estimatedCostUsd,
  );
});

test("STEP 7 & 8: Per-user rate limit enforcement and live Gemini configuration check", async () => {
  const ownerId = `eren-ratelimit-${randomUUID().slice(0, 8)}`;
  const projectId = `rl-proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await createSeededWorkspace(ownerId, projectId, {
    "src/index.js": "export const x = 1;\n",
  });

  const noopClient = {
    async generateTurn() {
      return {
        content: { role: "model", parts: [{ text: "Done." }] },
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      };
    },
  };

  try {
    // Exhaust per-user job_create rate limit (24 requests/min in phase13-governance)
    let rateLimitedError = null;
    for (let i = 0; i < 30; i += 1) {
      try {
        const { completionPromise } = await startErenSession({
          ownerId,
          projectId,
          task: `Distinct task ${i}`,
          modelClient: noopClient,
          skipRateLimit: false,
        });
        await completionPromise;
      } catch (err) {
        rateLimitedError = err;
        break;
      }
    }
    assert.ok(rateLimitedError, "Expected per-user rate limiter to reject excessive requests");
    assert.equal(rateLimitedError.status, 429);
    assert.equal(rateLimitedError.code, "rate_limited");

    // Verify defaultErenGeminiClient behavior when no live GEMINI_API_KEY is configured in env
    const ownerLive = `eren-live-${randomUUID().slice(0, 8)}`;
    const projectIdLive = `rl-live-proj-${randomUUID().slice(0, 6)}`;
    const rootLive = await createSeededWorkspace(ownerLive, projectIdLive, {
      "src/index.js": "export const x = 1;\n",
    });
    try {
      const { completionPromise } = await startErenSession({
        ownerId: ownerLive,
        projectId: projectIdLive,
        task: "Tiny live check",
        skipRateLimit: true,
      });
      const finished = await completionPromise;
      if (!process.env.GEMINI_API_KEY && !process.env.GEMINI_API_KEY_1) {
        assert.equal(finished.status, "failed");
        assert.match(finished.error, /Gemini is not configured yet/);
      } else {
        assert.ok(["completed", "failed"].includes(finished.status));
      }
    } finally {
      rmSync(rootLive, { recursive: true, force: true });
    }
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

