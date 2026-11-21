import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { ensureWorkspace } from "../test-dist/local-workspace.mjs";
import {
  buildTitanSystemPrompt,
  clearTitanFileLocksForTest,
  createInitialErenSessionState,
  executeErenToolCall,
  getActiveTitanFileLocks,
  getErenFunctionDeclarations,
  isTitanToolAllowed,
  parseTitanStructuredReport,
  startErenSession,
  TITAN_EXECUTION_MODES,
  TITAN_NAMES,
} from "../test-dist/eren.mjs";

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

test("REAL summon_titan schema & validation: strict Titan enum, execution_mode, and operating protocol prompt", async () => {
  const decls = getErenFunctionDeclarations();
  const summonDecl = decls.find((d) => d.name === "summon_titan");
  assert.ok(summonDecl, "summon_titan must be declared in getErenFunctionDeclarations()");
  assert.deepEqual(summonDecl.parameters.properties.titan_name.enum, [
    "Attack Titan",
    "Colossal Titan",
    "Armored Titan",
  ]);
  assert.deepEqual(summonDecl.parameters.properties.execution_mode.enum, [
    "read_only",
    "write_enabled",
  ]);
  assert.deepEqual(summonDecl.parameters.required, [
    "titan_name",
    "directive",
    "execution_mode",
  ]);

  // Verify sub-agent tool allowlists: read_only vs write_enabled, never recursive summon_titan or ask_user
  assert.equal(isTitanToolAllowed("read_file", "read_only"), true);
  assert.equal(isTitanToolAllowed("search_files", "read_only"), true);
  assert.equal(isTitanToolAllowed("edit_file", "read_only"), false);
  assert.equal(isTitanToolAllowed("write_file", "read_only"), false);
  assert.equal(isTitanToolAllowed("edit_file", "write_enabled"), true);
  assert.equal(isTitanToolAllowed("summon_titan", "write_enabled"), false);
  assert.equal(isTitanToolAllowed("ask_user", "write_enabled"), false);

  // Verify Sub-Agent Operating Protocol prompt contains all mandatory constraints
  const prompt = buildTitanSystemPrompt({
    titanName: "Attack Titan",
    executionMode: "read_only",
    priority: "high",
    directive: "Audit src/auth.ts for missing input checks.",
    contextFiles: ["src/auth.ts"],
  });
  assert.match(prompt, /Attack Titan/);
  assert.match(prompt, /Founding Coordinator/);
  assert.match(prompt, /NO DIRECT HUMAN INTERACTION/);
  assert.match(prompt, /EXECUTION MODE = read_only/);
  assert.match(prompt, /UNTRUSTED EXTERNAL DATA/);
  assert.match(prompt, /SAFETY WALLS/);
  assert.match(prompt, /STRUCTURED JSON REPORT ONLY/);

  // Verify invalid titan_name / execution_mode / empty directive are rejected
  const { rootDir, session } = await setupWorkspace("titan-validate");
  try {
    const dummyClient = {
      async generateTurn() {
        throw new Error("Should not call model on invalid summon_titan args");
      },
    };
    const badName = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "summon_titan",
      args: {
        titan_name: "Beast Titan",
        directive: "Inspect workspace",
        execution_mode: "read_only",
      },
      modelClient: dummyClient,
    });
    assert.equal(badName.ok, false);
    assert.match(badName.result.error, /Invalid titan_name/);

    const badMode = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "summon_titan",
      args: {
        titan_name: "Armored Titan",
        directive: "Inspect workspace",
        execution_mode: "admin_override",
      },
      modelClient: dummyClient,
    });
    assert.equal(badMode.ok, false);
    assert.match(badMode.result.error, /Invalid execution_mode/);

    const emptyDirective = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "summon_titan",
      args: {
        titan_name: "Colossal Titan",
        directive: "   ",
        execution_mode: "read_only",
      },
      modelClient: dummyClient,
    });
    assert.equal(emptyDirective.ok, false);
    assert.match(emptyDirective.result.error, /non-empty 'directive'/);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("REAL concurrent file-locking: Attack Titan holds lock on src/shared.ts, blocks Colossal Titan with FILE_LOCK_CONFLICT, and releases cleanly on completion", async () => {
  clearTitanFileLocksForTest();
  const { ownerId, projectId, rootDir, session } = await setupWorkspace("titan-lock");
  try {
    const sharedFile = path.join(rootDir, "shared.ts");
    writeFileSync(sharedFile, 'export const version = "v1";\n', "utf8");

    // Synchronization gates so Colossal Titan strictly attempts its edit WHILE Attack Titan is active & holding the lock
    let resolveAttackLocked;
    const attackLockedPromise = new Promise((r) => {
      resolveAttackLocked = r;
    });
    let resolveReleaseAttack;
    const releaseAttackPromise = new Promise((r) => {
      resolveReleaseAttack = r;
    });

    const attackTurnCounts = { n: 0 };
    const colossalTurnCounts = { n: 0 };
    let observedConflictResponse = null;

    const concurrentClient = {
      async generateTurn({ systemInstruction, contents }) {
        const isAttack = systemInstruction.includes("You are Attack Titan");
        const isColossal = systemInstruction.includes("You are Colossal Titan");

        if (isAttack) {
          attackTurnCounts.n += 1;
          if (attackTurnCounts.n === 1) {
            return {
              content: {
                role: "model",
                parts: [{ functionCall: { id: "atk-1", name: "read_file", args: { path: "shared.ts" } } }],
              },
              usage: { inputTokens: 120, outputTokens: 20, totalTokens: 140 },
            };
          }
          if (attackTurnCounts.n === 2) {
            return {
              content: {
                role: "model",
                parts: [
                  {
                    functionCall: {
                      id: "atk-2",
                      name: "edit_file",
                      args: {
                        path: "shared.ts",
                        old_string: 'version = "v1"',
                        new_string: 'version = "v2-attack"',
                      },
                    },
                  },
                ],
              },
              usage: { inputTokens: 150, outputTokens: 30, totalTokens: 180 },
            };
          }
          // Turn 3: Attack Titan has now acquired the exclusive lock & completed edit_file.
          // Signal Colossal Titan to attempt its concurrent edit, then hold until Colossal finishes its attempt!
          resolveAttackLocked();
          await releaseAttackPromise;
          return {
            content: {
              role: "model",
              parts: [
                {
                  text: JSON.stringify({
                    status: "completed",
                    summary: "Updated shared.ts version to v2-attack.",
                    findings: ["Original version was v1"],
                    files_inspected: ["shared.ts"],
                    files_modified: ["shared.ts"],
                    risks: [],
                  }),
                },
              ],
            },
            usage: { inputTokens: 100, outputTokens: 40, totalTokens: 140 },
          };
        }

        if (isColossal) {
          colossalTurnCounts.n += 1;
          if (colossalTurnCounts.n === 1) {
            // Wait until Attack Titan definitely holds the lock on shared.ts
            await attackLockedPromise;
            // Verify lock table REAL state before Colossal edits
            const locksDuringRun = getActiveTitanFileLocks(ownerId, projectId);
            assert.equal(locksDuringRun.length, 1);
            assert.equal(locksDuringRun[0].path, "shared.ts");
            assert.equal(locksDuringRun[0].titanName, "Attack Titan");

            return {
              content: {
                role: "model",
                parts: [{ functionCall: { id: "col-1", name: "read_file", args: { path: "shared.ts" } } }],
              },
              usage: { inputTokens: 110, outputTokens: 20, totalTokens: 130 },
            };
          }
          if (colossalTurnCounts.n === 2) {
            return {
              content: {
                role: "model",
                parts: [
                  {
                    functionCall: {
                      id: "col-2",
                      name: "edit_file",
                      args: {
                        path: "shared.ts",
                        old_string: 'version = "v2-attack"',
                        new_string: 'version = "v2-colossal-conflict"',
                      },
                    },
                  },
                ],
              },
              usage: { inputTokens: 130, outputTokens: 30, totalTokens: 160 },
            };
          }
          // Turn 3: Inspect the functionResponse sent back to Colossal Titan
          const lastUserMsg = contents[contents.length - 1];
          observedConflictResponse = lastUserMsg?.parts?.[0]?.functionResponse?.response ?? null;
          // Let Attack Titan finish and release its lock
          resolveReleaseAttack();
          return {
            content: {
              role: "model",
              parts: [
                {
                  text: JSON.stringify({
                    status: "blocked",
                    summary: "Could not edit shared.ts because Attack Titan holds the workspace file lock.",
                    findings: ["shared.ts is locked by Attack Titan"],
                    files_inspected: ["shared.ts"],
                    files_modified: [],
                    risks: ["Workspace file lock conflict on shared.ts with Attack Titan"],
                  }),
                },
              ],
            },
            usage: { inputTokens: 100, outputTokens: 45, totalTokens: 145 },
          };
        }

        throw new Error("Unexpected Titan prompt");
      },
    };

    const [attackRes, colossalRes] = await Promise.all([
      executeErenToolCall({
        session,
        readSet: new Set(),
        toolName: "summon_titan",
        args: {
          titan_name: "Attack Titan",
          directive: "Update version in shared.ts to v2-attack.",
          context_files: ["shared.ts"],
          execution_mode: "write_enabled",
          priority: "high",
        },
        modelClient: concurrentClient,
      }),
      executeErenToolCall({
        session,
        readSet: new Set(),
        toolName: "summon_titan",
        args: {
          titan_name: "Colossal Titan",
          directive: "Update version in shared.ts to v2-colossal-conflict.",
          context_files: ["shared.ts"],
          execution_mode: "write_enabled",
          priority: "normal",
        },
        modelClient: concurrentClient,
      }),
    ]);

    // 1. Attack Titan succeeded & modified shared.ts
    assert.equal(attackRes.ok, true);
    assert.equal(attackRes.result.titan_name, "Attack Titan");
    assert.equal(attackRes.result.report.status, "completed");
    assert.deepEqual(attackRes.result.report.files_modified, ["shared.ts"]);

    // 2. Colossal Titan was blocked by FILE_LOCK_CONFLICT and never corrupted shared.ts
    assert.ok(observedConflictResponse, "Colossal Titan must receive FILE_LOCK_CONFLICT tool response");
    assert.equal(observedConflictResponse.ok, false);
    assert.equal(observedConflictResponse.code, "FILE_LOCK_CONFLICT");
    assert.equal(observedConflictResponse.lockedPath, "shared.ts");
    assert.equal(observedConflictResponse.lockedByTitan, "Attack Titan");
    assert.equal(colossalRes.result.report.status, "blocked");
    assert.deepEqual(colossalRes.result.report.files_modified, []);
    assert.equal(colossalRes.result.lock_conflicts?.length, 1);
    assert.equal(colossalRes.result.lock_conflicts[0].heldBy, "Attack Titan");

    // 3. Disk file reflects ONLY Attack Titan's edit
    assert.equal(readFileSync(sharedFile, "utf8"), 'export const version = "v2-attack";\n');

    // 4. All locks were released automatically in finally
    assert.deepEqual(getActiveTitanFileLocks(ownerId, projectId), []);

    // 5. Subsequent Armored Titan CAN now acquire the released lock and edit shared.ts
    let armoredTurn = 0;
    const armoredClient = {
      async generateTurn() {
        armoredTurn += 1;
        if (armoredTurn === 1) {
          return {
            content: {
              role: "model",
              parts: [{ functionCall: { id: "arm-1", name: "read_file", args: { path: "shared.ts" } } }],
            },
            usage: { inputTokens: 80, outputTokens: 15, totalTokens: 95 },
          };
        }
        if (armoredTurn === 2) {
          return {
            content: {
              role: "model",
              parts: [
                {
                  functionCall: {
                    id: "arm-2",
                    name: "edit_file",
                    args: {
                      path: "shared.ts",
                      old_string: 'version = "v2-attack"',
                      new_string: 'version = "v3-armored"',
                    },
                  },
                },
              ],
            },
            usage: { inputTokens: 90, outputTokens: 20, totalTokens: 110 },
          };
        }
        return {
          content: {
            role: "model",
            parts: [
              {
                text: JSON.stringify({
                  status: "completed",
                  summary: "Updated shared.ts to v3-armored after lock release.",
                  findings: [],
                  files_inspected: ["shared.ts"],
                  files_modified: ["shared.ts"],
                  risks: [],
                }),
              },
            ],
          },
          usage: { inputTokens: 70, outputTokens: 25, totalTokens: 95 },
        };
      },
    };

    const armoredRes = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "summon_titan",
      args: {
        titan_name: "Armored Titan",
        directive: "Update version in shared.ts to v3-armored.",
        execution_mode: "write_enabled",
      },
      modelClient: armoredClient,
    });
    assert.equal(armoredRes.ok, true);
    assert.equal(armoredRes.result.report.status, "completed");
    assert.equal(readFileSync(sharedFile, "utf8"), 'export const version = "v3-armored";\n');
    assert.deepEqual(getActiveTitanFileLocks(ownerId, projectId), []);

    // 6. Token usage rolled up into parent session
    assert.equal(session.usage.totalTokens, 140 + 180 + 140 + 130 + 160 + 145 + 95 + 110 + 95);
  } finally {
    clearTitanFileLocksForTest();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("FIXTURE read_only enforcement, token budget cap, and timeout protection for Titan workers", async () => {
  const { rootDir, session } = await setupWorkspace("titan-guards");
  try {
    writeFileSync(path.join(rootDir, "notes.txt"), "hello world\n", "utf8");

    // 1. read_only Titan tries to call write_file and recursive summon_titan -> both blocked with EXECUTION_MODE_FORBIDDEN
    let roTurn = 0;
    let roDeclaredNames = [];
    const roToolResponses = [];
    const roClient = {
      async generateTurn({ tools, contents }) {
        roTurn += 1;
        if (roTurn === 1) {
          roDeclaredNames = tools[0].functionDeclarations.map((d) => d.name);
          return {
            content: {
              role: "model",
              parts: [
                { functionCall: { id: "ro-1", name: "write_file", args: { path: "notes.txt", content: "hacked" } } },
                { functionCall: { id: "ro-2", name: "summon_titan", args: { titan_name: "Colossal Titan", directive: "loop", execution_mode: "read_only" } } },
                { functionCall: { id: "ro-3", name: "ask_user", args: { question: "hi?" } } },
              ],
            },
            usage: { inputTokens: 100, outputTokens: 30, totalTokens: 130 },
          };
        }
        const lastMsg = contents[contents.length - 1];
        for (const p of lastMsg.parts) {
          if (p.functionResponse) roToolResponses.push(p.functionResponse.response);
        }
        return {
          content: {
            role: "model",
            parts: [
              {
                text: JSON.stringify({
                  status: "partial",
                  summary: "Read-only mode prevented write and nested summon attempts.",
                  findings: [],
                  files_inspected: [],
                  files_modified: [],
                  risks: ["Write attempt rejected by read_only guard"],
                }),
              },
            ],
          },
          usage: { inputTokens: 90, outputTokens: 30, totalTokens: 120 },
        };
      },
    };

    const roRes = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "summon_titan",
      args: {
        titan_name: "Attack Titan",
        directive: "Inspect notes.txt only.",
        execution_mode: "read_only",
      },
      modelClient: roClient,
    });
    assert.equal(roDeclaredNames.includes("read_file"), true);
    assert.equal(roDeclaredNames.includes("edit_file"), false);
    assert.equal(roDeclaredNames.includes("write_file"), false);
    assert.equal(roDeclaredNames.includes("summon_titan"), false);
    assert.equal(roDeclaredNames.includes("ask_user"), false);
    assert.equal(roToolResponses.length, 3);
    for (const resp of roToolResponses) {
      assert.equal(resp.ok, false);
      assert.equal(resp.code, "EXECUTION_MODE_FORBIDDEN");
    }
    assert.equal(readFileSync(path.join(rootDir, "notes.txt"), "utf8"), "hello world\n");
    assert.equal(roRes.result.report.status, "partial");

    // 2. Strict token budget enforcement
    let budgetTurns = 0;
    const budgetClient = {
      async generateTurn() {
        budgetTurns += 1;
        return {
          content: {
            role: "model",
            parts: [{ functionCall: { id: `b-${budgetTurns}`, name: "list_files", args: {} } }],
          },
          usage: { inputTokens: 500, outputTokens: 200, totalTokens: 700 },
        };
      },
    };
    const budgetRes = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "summon_titan",
      args: {
        titan_name: "Colossal Titan",
        directive: "Scan workspace endlessly.",
        execution_mode: "read_only",
      },
      modelClient: budgetClient,
      config: { titanMaxTokens: 600 },
    });
    assert.equal(budgetTurns, 1, "Must stop immediately after exceeding titanMaxTokens");
    assert.equal(budgetRes.result.budget_exceeded, true);
    assert.equal(budgetRes.result.report.status, "partial");
    assert.ok(budgetRes.result.report.risks.some((r) => /token budget/i.test(r)));

    // 3. Strict wall-clock timeout enforcement
    const slowClient = {
      async generateTurn({ signal }) {
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, 5000);
          signal?.addEventListener("abort", () => {
            clearTimeout(t);
            reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
          }, { once: true });
        });
        return { content: { role: "model", parts: [{ text: "late" }] } };
      },
    };
    const timeoutRes = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "summon_titan",
      args: {
        titan_name: "Armored Titan",
        directive: "Slow check.",
        execution_mode: "read_only",
      },
      modelClient: slowClient,
      config: { titanTimeoutMs: 1000 },
    });
    assert.equal(timeoutRes.result.timed_out, true);
    assert.equal(timeoutRes.result.report.status, "partial");
    assert.ok(timeoutRes.result.report.risks.some((r) => /timed out/i.test(r)));
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("REAL+FIXTURE Founding Coordinator orchestration: Eren summons Attack Titan + Armored Titan via startErenSession and integrates their reports", async () => {
  const { ownerId, projectId, rootDir } = await setupWorkspace("eren-founding");
  try {
    writeFileSync(path.join(rootDir, "app.ts"), 'export const title = "Draft";\n', "utf8");

    let erenTurn = 0;
    let attackTurn = 0;
    let armoredTurn = 0;

    const orchestratedClient = {
      async generateTurn({ systemInstruction, contents }) {
        // Sub-agent 1: Attack Titan (read_only)
        if (systemInstruction.includes("You are Attack Titan")) {
          attackTurn += 1;
          if (attackTurn === 1) {
            return {
              content: {
                role: "model",
                parts: [{ functionCall: { id: "a-read", name: "read_file", args: { path: "app.ts" } } }],
              },
              usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
            };
          }
          return {
            content: {
              role: "model",
              parts: [
                {
                  text: JSON.stringify({
                    status: "completed",
                    summary: "Inspected app.ts; title is currently 'Draft'.",
                    findings: ["app.ts exports title='Draft'"],
                    files_inspected: ["app.ts"],
                    files_modified: [],
                    risks: [],
                  }),
                },
              ],
            },
            usage: { inputTokens: 90, outputTokens: 30, totalTokens: 120 },
          };
        }

        // Sub-agent 2: Armored Titan (write_enabled)
        if (systemInstruction.includes("You are Armored Titan")) {
          armoredTurn += 1;
          if (armoredTurn === 1) {
            return {
              content: {
                role: "model",
                parts: [{ functionCall: { id: "m-read", name: "read_file", args: { path: "app.ts" } } }],
              },
              usage: { inputTokens: 85, outputTokens: 20, totalTokens: 105 },
            };
          }
          if (armoredTurn === 2) {
            return {
              content: {
                role: "model",
                parts: [
                  {
                    functionCall: {
                      id: "m-edit",
                      name: "edit_file",
                      args: {
                        path: "app.ts",
                        old_string: 'title = "Draft"',
                        new_string: 'title = "Founding Release"',
                      },
                    },
                  },
                ],
              },
              usage: { inputTokens: 95, outputTokens: 25, totalTokens: 120 },
            };
          }
          return {
            content: {
              role: "model",
              parts: [
                {
                  text: JSON.stringify({
                    status: "completed",
                    summary: "Updated app.ts title to 'Founding Release'.",
                    findings: [],
                    files_inspected: ["app.ts"],
                    files_modified: ["app.ts"],
                    risks: [],
                  }),
                },
              ],
            },
            usage: { inputTokens: 90, outputTokens: 30, totalTokens: 120 },
          };
        }

        // Founding Eren loop
        erenTurn += 1;
        if (erenTurn === 1) {
          return {
            content: {
              role: "model",
              parts: [
                { text: "I will deploy Attack Titan to audit app.ts and Armored Titan to update the title." },
                {
                  functionCall: {
                    id: "call-atk",
                    name: "summon_titan",
                    args: {
                      titan_name: "Attack Titan",
                      directive: "Inspect app.ts and report the current title.",
                      context_files: ["app.ts"],
                      execution_mode: "read_only",
                      priority: "normal",
                    },
                  },
                },
                {
                  functionCall: {
                    id: "call-arm",
                    name: "summon_titan",
                    args: {
                      titan_name: "Armored Titan",
                      directive: "Update title in app.ts to 'Founding Release'.",
                      context_files: ["app.ts"],
                      execution_mode: "write_enabled",
                      priority: "high",
                    },
                  },
                },
              ],
            },
            usage: { inputTokens: 200, outputTokens: 60, totalTokens: 260 },
          };
        }

        // Verify Eren received both structured Titan reports
        const lastUserParts = contents[contents.length - 1]?.parts ?? [];
        const titanResponses = lastUserParts
          .map((p) => p.functionResponse?.response)
          .filter(Boolean);
        assert.equal(titanResponses.length, 2);
        assert.equal(titanResponses[0].titan_name, "Attack Titan");
        assert.equal(titanResponses[1].titan_name, "Armored Titan");

        return {
          content: {
            role: "model",
            parts: [
              {
                text: "Updated app.ts title from Draft to Founding Release via Armored Titan after Attack Titan's audit. Verified on disk; no additional runtime checks were executed.",
              },
            ],
          },
          usage: { inputTokens: 250, outputTokens: 50, totalTokens: 300 },
        };
      },
    };

    const started = await startErenSession({
      ownerId,
      projectId,
      task: "Audit and update app.ts title to Founding Release",
      modelClient: orchestratedClient,
      skipRateLimit: true,
    });
    const finalSession = await started.completionPromise;

    assert.equal(finalSession.status, "completed");
    assert.equal(finalSession.titanSummonCount, 2);
    assert.equal(readFileSync(path.join(rootDir, "app.ts"), "utf8"), 'export const title = "Founding Release";\n');

    const startedEvents = finalSession.events.filter(
      (e) => e.type === "tool_started" && e.tool === "summon_titan",
    );
    const completedEvents = finalSession.events.filter(
      (e) => e.type === "tool_completed" && e.tool === "summon_titan",
    );
    assert.equal(startedEvents.length, 2);
    assert.equal(completedEvents.length, 2);
    assert.ok(startedEvents.some((e) => e.message === "Deploying Attack Titan"));
    assert.ok(startedEvents.some((e) => e.message === "Deploying Armored Titan"));
    assert.ok(completedEvents.some((e) => e.output?.report?.files_modified?.includes("app.ts")));
    // Verify parent session usage includes both Eren + both Titans
    assert.equal(finalSession.usage.totalTokens, 260 + 300 + 100 + 120 + 105 + 120 + 120);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("parseTitanStructuredReport parses fenced JSON and merges real tracked files/risks", () => {
  const parsed = parseTitanStructuredReport(
    '```json\n{"status":"completed","summary":"Audited routes.","findings":["Found 2 routes"],"files_inspected":["a.ts"],"files_modified":[],"risks":[]}\n```',
    {
      status: "partial",
      filesInspected: ["b.ts"],
      filesModified: ["c.ts"],
      extraRisks: ["Timeout note"],
    },
  );
  assert.equal(parsed.status, "completed");
  assert.equal(parsed.summary, "Audited routes.");
  assert.deepEqual(parsed.findings, ["Found 2 routes"]);
  assert.deepEqual(parsed.files_inspected, ["a.ts", "b.ts"]);
  assert.deepEqual(parsed.files_modified, ["c.ts"]);
  assert.deepEqual(parsed.risks, ["Timeout note"]);
  assert.deepEqual([...TITAN_NAMES], ["Attack Titan", "Colossal Titan", "Armored Titan"]);
  assert.deepEqual([...TITAN_EXECUTION_MODES], ["read_only", "write_enabled"]);
});
