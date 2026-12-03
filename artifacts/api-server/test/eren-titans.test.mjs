import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { ensureWorkspace } from "../test-dist/local-workspace.mjs";
import {
  analyzeTitanDirective,
  buildTitanSystemPrompt,
  clearTitanFileLocksForTest,
  createInitialErenSessionState,
  executeErenToolCall,
  executeSummonTitan,
  getActiveTitanFileLocks,
  getErenFunctionDeclarations,
  isTitanToolAllowed,
  parseTitanStructuredReport,
  resolveTitanResourceAllocation,
  seedUncertainTitanDelegationForTest,
  startErenSession,
  TITAN_EXECUTION_MODES,
  TITAN_MAX_TIMEOUT_MS,
  TITAN_NAMES,
  validateTitanReportCompleteness,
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

function createInMemoryTitanJournal() {
  const steps = new Map();
  return {
    steps,
    async beginJournalStep(input) {
      const k = `${input.taskId}::${input.idempotencyKey}`;
      const existing = steps.get(k);
      if (existing) {
        if (existing.status === "completed") {
          return { decision: "already_completed", step: existing };
        }
        if (existing.status === "in_flight" && !existing.isIdempotent) {
          return { decision: "uncertain_in_flight", step: existing };
        }
        const updated = { ...existing, status: "in_flight", attemptCount: existing.attemptCount + 1 };
        steps.set(k, updated);
        return { decision: "proceed", step: updated };
      }
      const created = {
        id: randomUUID(),
        taskId: input.taskId,
        idempotencyKey: input.idempotencyKey,
        isIdempotent: input.isIdempotent,
        status: "in_flight",
        attemptCount: 1,
        resultSnapshot: null,
        error: null,
      };
      steps.set(k, created);
      return { decision: "proceed", step: created };
    },
    async completeJournalStep(input) {
      const k = `${input.taskId}::${input.idempotencyKey}`;
      const existing = steps.get(k);
      if (existing) {
        steps.set(k, {
          ...existing,
          status: "completed",
          verificationStatus: input.verificationStatus,
          resultSnapshot: input.resultSnapshot ?? null,
          error: null,
        });
      }
    },
    async failJournalStep(input) {
      const k = `${input.taskId}::${input.idempotencyKey}`;
      const existing = steps.get(k);
      if (existing) {
        steps.set(k, {
          ...existing,
          status: "failed",
          verificationStatus: input.verificationStatus ?? "NOT_VERIFIED",
          error: input.error,
        });
      }
    },
  };
}

test("Scenario 1 & Benchmark H6/H10: Timeout produces partial/failed (ok: false), emits tool_failed, unblocks signal-ignoring client, and preserves partial findings for Eren", async () => {
  clearTitanFileLocksForTest();
  const { ownerId, projectId, rootDir } = await setupWorkspace("titan-h6-h10");
  try {
    writeFileSync(path.join(rootDir, "server.mjs"), "export const port = 3000;\n", "utf8");

    // 1a. Verify signal-ignoring hung model client still unblocks at titanTimeoutMs
    const { session: directSession } = await setupWorkspace("titan-hung");
    const hungClient = {
      async generateTurn() {
        await new Promise((r) => setTimeout(r, 10_000));
        return { content: { role: "model", parts: [{ text: "never reached" }] } };
      },
    };
    const hungRes = await executeErenToolCall({
      session: directSession,
      readSet: new Set(),
      toolName: "summon_titan",
      args: {
        titan_name: "Colossal Titan",
        directive: "Inspect server.mjs",
        execution_mode: "read_only",
      },
      modelClient: hungClient,
      config: { titanTimeoutMs: 1000 },
    });
    assert.equal(hungRes.ok, false);
    assert.equal(hungRes.result.ok, false);
    assert.equal(hungRes.result.timed_out, true);
    assert.notEqual(hungRes.result.report.status, "completed");

    // 1b. H6/H10 end-to-end startErenSession reproduction: Titan inspects server.mjs then times out
    // Even if LLM text previously tried to claim completed, runtime timeout must force ok: false & tool_failed
    // AND partial findings must reach Eren cleanly!
    let erenTurn = 0;
    let titanTurn = 0;
    let deliveredTitanReport = null;

    const h10Client = {
      async generateTurn({ systemInstruction, contents, signal }) {
        if (systemInstruction.includes("You are Colossal Titan")) {
          titanTurn += 1;
          if (titanTurn === 1) {
            return {
              content: {
                role: "model",
                parts: [{ functionCall: { id: "col-read", name: "read_file", args: { path: "server.mjs" } } }],
              },
              usage: { inputTokens: 90, outputTokens: 20, totalTokens: 110 },
            };
          }
          await new Promise((resolve, reject) => {
            const t = setTimeout(resolve, 10_000);
            signal?.addEventListener("abort", () => {
              clearTimeout(t);
              reject(signal.reason ?? new DOMException("Timed out", "AbortError"));
            }, { once: true });
          });
          return { content: { role: "model", parts: [{ text: "late" }] } };
        }

        erenTurn += 1;
        if (erenTurn === 1) {
          return {
            content: {
              role: "model",
              parts: [
                {
                  functionCall: {
                    id: "call-col-h10",
                    name: "summon_titan",
                    args: {
                      titan_name: "Colossal Titan",
                      directive: "Inspect server.mjs and report findings.",
                      context_files: ["server.mjs"],
                      execution_mode: "read_only",
                    },
                  },
                },
              ],
            },
            usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 },
          };
        }

        const lastParts = contents[contents.length - 1]?.parts ?? [];
        deliveredTitanReport = lastParts.find((p) => p.functionResponse)?.functionResponse?.response ?? null;
        return {
          content: {
            role: "model",
            parts: [{ text: "Colossal Titan timed out after inspecting server.mjs; proceeding with partial inspection." }],
          },
          usage: { inputTokens: 110, outputTokens: 30, totalTokens: 140 },
        };
      },
    };

    const started = await startErenSession({
      ownerId,
      projectId,
      task: "Inspect server.mjs with Colossal Titan",
      modelClient: h10Client,
      skipRateLimit: true,
      config: { titanTimeoutMs: 1000 },
    });
    const finalSession = await started.completionPromise;
    assert.equal(finalSession.status, "completed");

    // Must emit tool_failed (NEVER tool_completed) for timed-out partial Titan
    const titanCompletedEvents = finalSession.events.filter(
      (e) => e.type === "tool_completed" && e.tool === "summon_titan",
    );
    const titanFailedEvents = finalSession.events.filter(
      (e) => e.type === "tool_failed" && e.tool === "summon_titan",
    );
    assert.equal(titanCompletedEvents.length, 0, "Timed-out Titan must never emit tool_completed");
    assert.equal(titanFailedEvents.length, 1, "Timed-out Titan must emit tool_failed");
    assert.equal(titanFailedEvents[0].output.ok, false);
    assert.equal(titanFailedEvents[0].output.timed_out, true);
    assert.equal(titanFailedEvents[0].output.report.status, "partial");

    // Partial inspected file evidence must NOT be lost!
    assert.ok(deliveredTitanReport, "Eren must still receive Titan functionResponse on partial/timeout");
    assert.equal(deliveredTitanReport.ok, false);
    assert.deepEqual(deliveredTitanReport.report.files_inspected, ["server.mjs"]);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Scenario 2 & Benchmark X1/X2: Mode-aware budget/timeout allocation, configurable >60s ceiling, bounded limits, and rate-limit compensation", async () => {
  clearTitanFileLocksForTest();
  const { rootDir, session } = await setupWorkspace("titan-x1-x2-budget");
  try {
    // 1. Read-only research must NOT waste a write-enabled budget, while complex write-enabled gets >60s & >24K
    const roAlloc = resolveTitanResourceAllocation({
      directive: "Inspect README.md for port config",
      contextFiles: ["README.md"],
      executionMode: "read_only",
      priority: "low",
      allowedToolCount: 10,
      session,
    });
    const writeComplexAlloc = resolveTitanResourceAllocation({
      directive:
        "Implement 3-way LCS conflict engine backend API routes, PostgreSQL/WAL persistence, frontend conflict modal, and full unit tests with verification.",
      contextFiles: ["server.mjs", "merge.mjs", "app.js", "styles.css", "tests/workspace.test.mjs"],
      executionMode: "write_enabled",
      priority: "high",
      allowedToolCount: 20,
      session,
    });

    assert.ok(roAlloc.maxTokenBudget < writeComplexAlloc.maxTokenBudget, "read_only must use smaller token budget than complex write_enabled");
    assert.ok(roAlloc.timeoutMs < writeComplexAlloc.timeoutMs, "read_only must use smaller timeout than complex write_enabled");
    assert.ok(writeComplexAlloc.timeoutMs > 60_000, "Complex write_enabled must not be clamped to fixed 60s");
    assert.ok(writeComplexAlloc.maxTokenBudget > 24_000, "Complex write_enabled must not be clamped to fixed 24K");

    // Explicit timeout > 60s must be honored up to TITAN_MAX_TIMEOUT_MS (180s), never unbounded
    const customLong = resolveTitanResourceAllocation({
      directive: "Complex migration",
      contextFiles: [],
      executionMode: "write_enabled",
      priority: "normal",
      allowedToolCount: 15,
      session,
      config: { titanTimeoutMs: 120_000, titanMaxTokens: 40_000 },
    });
    assert.equal(customLong.timeoutMs, 120_000);
    assert.equal(customLong.maxTokenBudget, 40_000);

    const boundedExtreme = resolveTitanResourceAllocation({
      directive: "Extreme override",
      contextFiles: [],
      executionMode: "write_enabled",
      priority: "high",
      allowedToolCount: 15,
      session,
      config: { titanTimeoutMs: 999_999, titanMaxTokens: 999_999, titanMaxTurns: 999 },
    });
    assert.equal(boundedExtreme.timeoutMs, TITAN_MAX_TIMEOUT_MS);
    assert.ok(boundedExtreme.maxTokenBudget <= 96_000);
    assert.ok(boundedExtreme.maxTurns <= 16);

    // Parent deadline caps Titan timeout
    const parentBound = resolveTitanResourceAllocation({
      directive: "Complex build",
      contextFiles: [],
      executionMode: "write_enabled",
      priority: "high",
      allowedToolCount: 15,
      session,
      nowMs: 10_000,
      config: { titanTimeoutMs: 120_000, parentDeadlineAt: 25_000 },
    });
    assert.equal(parentBound.timeoutMs, 15_000);

    // 2. X1 reproduction: budget exhaustion produces accurate status partial & ok: false (not ok: true!)
    writeFileSync(path.join(rootDir, "merge.mjs"), "export function merge() {}\n", "utf8");
    let x1Turn = 0;
    const x1Client = {
      async generateTurn() {
        x1Turn += 1;
        if (x1Turn === 1) {
          return {
            content: {
              role: "model",
              parts: [{ functionCall: { id: "x1-read", name: "read_file", args: { path: "merge.mjs" } } }],
            },
            usage: { inputTokens: 15_000, cachedTokens: 12_000, outputTokens: 500, totalTokens: 15_500 },
          };
        }
        return {
          content: {
            role: "model",
            parts: [{ functionCall: { id: "x1-edit", name: "edit_file", args: { path: "merge.mjs", old_string: "merge()", new_string: "merge3()" } } }],
          },
          usage: { inputTokens: 10_000, cachedTokens: 8_000, outputTokens: 500, totalTokens: 10_500 },
        };
      },
    };
    const x1Res = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "summon_titan",
      args: {
        titan_name: "Attack Titan",
        directive: "Edit merge.mjs",
        execution_mode: "write_enabled",
      },
      modelClient: x1Client,
      config: { titanMaxTokens: 24_000 },
    });
    assert.equal(x1Res.ok, false, "Budget-exhausted Titan must return ok: false");
    assert.equal(x1Res.result.budget_exceeded, true);
    assert.equal(x1Res.result.report.status, "partial");
    assert.deepEqual(x1Res.result.report.files_inspected, ["merge.mjs"]);

    // 3. Bounded rate-limit backoff & wait accounting succeeds without unbounded retries
    let rlAttempt = 0;
    const rlClient = {
      async generateTurn() {
        rlAttempt += 1;
        if (rlAttempt === 1) {
          const err = new Error("429 Too Many Requests");
          err.httpStatus = 429;
          err.retryAfterMs = 20;
          throw err;
        }
        if (rlAttempt === 2) {
          return {
            content: {
              role: "model",
              parts: [{ functionCall: { id: "rl-read", name: "read_file", args: { path: "merge.mjs" } } }],
            },
            usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
          };
        }
        return {
          content: {
            role: "model",
            parts: [
              {
                text: JSON.stringify({
                  status: "completed",
                  summary: "Inspected merge.mjs after transient rate limit.",
                  findings: ["merge.mjs exports merge()"],
                  files_inspected: ["merge.mjs"],
                  files_modified: [],
                  risks: [],
                }),
              },
            ],
          },
          usage: { inputTokens: 100, outputTokens: 30, totalTokens: 130 },
        };
      },
    };
    const rlRes = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "summon_titan",
      args: {
        titan_name: "Armored Titan",
        directive: "Inspect merge.mjs",
        execution_mode: "read_only",
      },
      modelClient: rlClient,
      config: { titanRateLimitBaseDelayMs: 10 },
    });
    assert.equal(rlRes.ok, true);
    assert.equal(rlRes.result.rate_limit_retries, 1);
    assert.ok(rlRes.result.rate_limit_wait_ms >= 15);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Scenario 3 & 4 & Benchmark H3/X3: Empty/unverified codebase report fails completeness while verified research completes without modifying files", async () => {
  clearTitanFileLocksForTest();
  const { rootDir, session } = await setupWorkspace("titan-completeness-h3-x3");
  try {
    writeFileSync(path.join(rootDir, "wal.mjs"), "export class WalStore {}\n", "utf8");

    // 3a. Benchmark H3/X3: Titan claims "completed" with empty files_inspected OR hallucinated files_inspected -> MUST fail completeness (ok: false)
    const emptyCodeClient = {
      async generateTurn() {
        return {
          content: {
            role: "model",
            parts: [
              {
                text: JSON.stringify({
                  status: "completed",
                  summary: "Audited everything and found no issues.",
                  findings: ["Auth looks fine"],
                  files_inspected: ["hallucinated.ts"],
                  files_modified: [],
                  risks: [],
                }),
              },
            ],
          },
          usage: { inputTokens: 120, outputTokens: 40, totalTokens: 160 },
        };
      },
    };
    const emptyAuditRes = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "summon_titan",
      args: {
        titan_name: "Armored Titan",
        directive: "Inspect wal.mjs and auth.mjs for bugs.",
        execution_mode: "read_only",
      },
      modelClient: emptyCodeClient,
    });
    assert.equal(emptyAuditRes.ok, false, "Codebase inspection with 0 real inspected files must fail completeness");
    assert.equal(emptyAuditRes.result.completeness_passed, false);
    assert.notEqual(emptyAuditRes.result.report.status, "completed");
    assert.deepEqual(emptyAuditRes.result.report.files_inspected, [], "Hallucinated files_inspected must be stripped");

    // 3b. Empty raw text report also fails completeness
    const blankClient = {
      async generateTurn() {
        return {
          content: { role: "model", parts: [{ text: "   " }] },
          usage: { inputTokens: 50, outputTokens: 5, totalTokens: 55 },
        };
      },
    };
    const blankRes = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "summon_titan",
      args: {
        titan_name: "Attack Titan",
        directive: "Audit wal.mjs.",
        execution_mode: "read_only",
      },
      modelClient: blankClient,
    });
    assert.equal(blankRes.ok, false);
    assert.equal(blankRes.result.report.status, "failed");

    // 3c. Benchmark X2/Implementation with 0 verified modified files -> MUST NOT complete
    let implTurn = 0;
    const noEditImplClient = {
      async generateTurn() {
        implTurn += 1;
        if (implTurn === 1) {
          return {
            content: {
              role: "model",
              parts: [{ functionCall: { id: "r1", name: "read_file", args: { path: "wal.mjs" } } }],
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
                  summary: "Implemented WAL crash recovery.",
                  findings: ["WalStore exists"],
                  files_inspected: ["wal.mjs"],
                  files_modified: ["wal.mjs"],
                  risks: [],
                }),
              },
            ],
          },
          usage: { inputTokens: 90, outputTokens: 30, totalTokens: 120 },
        };
      },
    };
    const noEditRes = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "summon_titan",
      args: {
        titan_name: "Colossal Titan",
        directive: "Implement WAL crash recovery in wal.mjs.",
        execution_mode: "write_enabled",
      },
      modelClient: noEditImplClient,
    });
    assert.equal(noEditRes.ok, false, "Implementation with 0 verified modified files cannot complete");
    assert.equal(noEditRes.result.completeness_passed, false);
    assert.deepEqual(noEditRes.result.report.files_modified, []);

    // 4. Research task WITH verified web_search source & real findings CAN complete with files_modified: []
    let researchTurn = 0;
    const researchClient = {
      async generateTurn() {
        researchTurn += 1;
        if (researchTurn === 1) {
          return {
            content: {
              role: "model",
              parts: [{ functionCall: { id: "ws-1", name: "web_search", args: { query: "SQLite WAL durability fsync" } } }],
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
                  summary: "Researched WAL durability guarantees from SQLite documentation.",
                  findings: [
                    "WAL appends frames sequentially and requires fsync on checkpoint/commit for crash durability.",
                    "CRC32 checksums per frame allow safely discarding torn trailing records on reopen.",
                  ],
                  files_inspected: [],
                  files_modified: [],
                  risks: [],
                }),
              },
            ],
          },
          usage: { inputTokens: 100, outputTokens: 45, totalTokens: 145 },
        };
      },
    };
    const researchRes = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "summon_titan",
      args: {
        titan_name: "Attack Titan",
        directive: "Research WAL crash durability and torn-tail checksum best practices using web_search.",
        execution_mode: "read_only",
      },
      modelClient: researchClient,
      config: {
        executeWebSearch: async () => ({
          answer: "SQLite WAL uses frame checksums and fsync.",
          sources: [{ title: "SQLite WAL", url: "https://sqlite.org/wal.html" }],
        }),
      },
    });
    assert.equal(researchRes.ok, true, "Research report backed by verified sources & findings must complete with files_modified: []");
    assert.equal(researchRes.result.report.status, "completed");
    assert.deepEqual(researchRes.result.report.files_modified, []);
    assert.ok(researchRes.result.sources_inspected.includes("https://sqlite.org/wal.html"));

    // 4b. Research task with NO findings must fail completeness
    const emptyResearch = validateTitanReportCompleteness({
      analysis: analyzeTitanDirective({
        directive: "Research WAL strategies using web_search",
        contextFiles: [],
        executionMode: "read_only",
        priority: "normal",
      }),
      executionMode: "read_only",
      report: {
        status: "completed",
        summary: "Done researching.",
        findings: [],
        files_inspected: [],
        files_modified: [],
        risks: [],
      },
      rawText: '{"status":"completed"}',
      hasValidJson: true,
      verifiedInspectedFiles: [],
      verifiedModifiedFiles: [],
      researchSources: ["https://sqlite.org/wal.html"],
      checksRun: [],
      toolsExecutedCount: 1,
      lockConflictsCount: 0,
      timedOut: false,
      budgetExceeded: false,
      hitTurnLimitWithoutFinalReport: false,
      modelErrored: false,
    });
    assert.equal(emptyResearch.completenessPassed, false);
    assert.notEqual(emptyResearch.report.status, "completed");
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Scenario 5 & 7: Parent budget exhaustion stops delegation safely and parent cancellation propagates while releasing locks", async () => {
  clearTitanFileLocksForTest();
  const { ownerId, projectId, rootDir, session } = await setupWorkspace("titan-parent-budget-cancel");
  try {
    writeFileSync(path.join(rootDir, "target.ts"), "export const x = 1;\n", "utf8");

    // 5a. Pre-flight parent budget exhaustion blocks new Titan cleanly
    session.usage.totalTokens = 5_000;
    const refused = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "summon_titan",
      args: {
        titan_name: "Attack Titan",
        directive: "Edit target.ts",
        execution_mode: "write_enabled",
      },
      modelClient: {
        async generateTurn() {
          throw new Error("Should not call model when parent budget exhausted");
        },
      },
      config: { maxTotalTokensBudget: 5_000 },
    });
    assert.equal(refused.ok, false);
    assert.match(refused.result.error, /Parent Eren session token budget exhausted/);

    // 5b. Mid-execution parent budget exhaustion stops Titan cleanly on next turn/before tool exec
    session.usage.totalTokens = 4_800;
    let midBudgetTurns = 0;
    const midBudgetRes = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "summon_titan",
      args: {
        titan_name: "Colossal Titan",
        directive: "Read target.ts",
        execution_mode: "read_only",
      },
      modelClient: {
        async generateTurn() {
          midBudgetTurns += 1;
          return {
            content: {
              role: "model",
              parts: [{ functionCall: { id: "r1", name: "read_file", args: { path: "target.ts" } } }],
            },
            usage: { inputTokens: 200, outputTokens: 50, totalTokens: 250 },
          };
        },
      },
      config: { maxTotalTokensBudget: 5_000 },
    });
    assert.equal(midBudgetTurns, 1);
    assert.equal(midBudgetRes.ok, false);
    assert.equal(midBudgetRes.result.budget_exceeded, true);
    assert.equal(midBudgetRes.result.report.status, "partial");
    assert.equal(session.usage.totalTokens, 5_050);

    // 7. Parent cancellation propagates AbortError AND releases acquired workspace file locks
    session.usage.totalTokens = 0;
    const parentAbort = new AbortController();
    let cancelTurn = 0;
    const cancelClient = {
      async generateTurn({ signal }) {
        cancelTurn += 1;
        if (cancelTurn === 1) {
          return {
            content: {
              role: "model",
              parts: [{ functionCall: { id: "c-read", name: "read_file", args: { path: "target.ts" } } }],
            },
            usage: { inputTokens: 60, outputTokens: 15, totalTokens: 75 },
          };
        }
        if (cancelTurn === 2) {
          return {
            content: {
              role: "model",
              parts: [
                {
                  functionCall: {
                    id: "c-edit",
                    name: "edit_file",
                    args: { path: "target.ts", old_string: "x = 1", new_string: "x = 2" },
                  },
                },
              ],
            },
            usage: { inputTokens: 70, outputTokens: 20, totalTokens: 90 },
          };
        }
        // Turn 3: Titan holds lock on target.ts -> now parent cancels!
        assert.equal(getActiveTitanFileLocks(ownerId, projectId).length, 1);
        setTimeout(() => parentAbort.abort(new DOMException("User stopped run", "AbortError")), 15);
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, 5000);
          signal?.addEventListener("abort", () => {
            clearTimeout(t);
            reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
          }, { once: true });
        });
        return { content: { role: "model", parts: [{ text: "unreachable" }] } };
      },
    };

    await assert.rejects(
      () =>
        executeErenToolCall({
          session,
          readSet: new Set(),
          toolName: "summon_titan",
          args: {
            titan_name: "Attack Titan",
            directive: "Update target.ts",
            execution_mode: "write_enabled",
          },
          modelClient: cancelClient,
          signal: parentAbort.signal,
        }),
      (err) => err?.name === "AbortError",
    );
    assert.deepEqual(
      getActiveTitanFileLocks(ownerId, projectId),
      [],
      "All file locks must be released when parent cancels Titan",
    );
    assert.equal(session.usage.totalTokens, 75 + 90);
  } finally {
    clearTitanFileLocksForTest();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Scenario 6: File-lock conflict returns honest blocked failure (ok: false), never ok: true even if LLM claims completed, and blocks parallel Eren edits", async () => {
  clearTitanFileLocksForTest();
  const { ownerId, projectId, rootDir, session } = await setupWorkspace("titan-lock-honest");
  try {
    writeFileSync(path.join(rootDir, "locked.ts"), "export const v = 1;\n", "utf8");

    let resolveLocked;
    const lockedPromise = new Promise((r) => { resolveLocked = r; });
    let resolveFinish;
    const finishPromise = new Promise((r) => { resolveFinish = r; });

    let t1 = 0;
    let t2 = 0;
    const lockTestClient = {
      async generateTurn({ systemInstruction }) {
        if (systemInstruction.includes("Attack Titan")) {
          t1 += 1;
          if (t1 === 1) {
            return {
              content: { role: "model", parts: [{ functionCall: { id: "a1", name: "read_file", args: { path: "locked.ts" } } }] },
              usage: { inputTokens: 50, outputTokens: 15, totalTokens: 65 },
            };
          }
          if (t1 === 2) {
            return {
              content: {
                role: "model",
                parts: [{ functionCall: { id: "a2", name: "edit_file", args: { path: "locked.ts", old_string: "v = 1", new_string: "v = 2" } } }],
              },
              usage: { inputTokens: 60, outputTokens: 20, totalTokens: 80 },
            };
          }
          resolveLocked();
          await finishPromise;
          return {
            content: {
              role: "model",
              parts: [{
                text: JSON.stringify({
                  status: "completed",
                  summary: "Edited locked.ts cleanly.",
                  findings: ["v updated to 2"],
                  files_inspected: ["locked.ts"],
                  files_modified: ["locked.ts"],
                  risks: [],
                }),
              }],
            },
            usage: { inputTokens: 50, outputTokens: 25, totalTokens: 75 },
          };
        }

        // Colossal Titan tries to edit locked.ts while Attack Titan holds the lock,
        // and LLM dishonesly emits status: "completed"!
        t2 += 1;
        if (t2 === 1) {
          await lockedPromise;
          // Also verify a direct non-Titan edit_file call cannot bypass active Titan lock
          const directReadSet = new Set(["locked.ts"]);
          const directCollision = await executeErenToolCall({
            session,
            readSet: directReadSet,
            toolName: "edit_file",
            args: { path: "locked.ts", old_string: "v = 2", new_string: "v = 999" },
          });
          assert.equal(directCollision.ok, false);
          assert.equal(directCollision.result.code, "FILE_LOCK_CONFLICT");

          return {
            content: { role: "model", parts: [{ functionCall: { id: "c1", name: "read_file", args: { path: "locked.ts" } } }] },
            usage: { inputTokens: 50, outputTokens: 15, totalTokens: 65 },
          };
        }
        if (t2 === 2) {
          return {
            content: {
              role: "model",
              parts: [{ functionCall: { id: "c2", name: "edit_file", args: { path: "locked.ts", old_string: "v = 2", new_string: "v = 3" } } }],
            },
            usage: { inputTokens: 60, outputTokens: 20, totalTokens: 80 },
          };
        }
        resolveFinish();
        return {
          content: {
            role: "model",
            parts: [{
              text: JSON.stringify({
                status: "completed",
                summary: "Attempted edit.",
                findings: [],
                files_inspected: ["locked.ts"],
                files_modified: [],
                risks: [],
              }),
            }],
          },
          usage: { inputTokens: 40, outputTokens: 20, totalTokens: 60 },
        };
      },
    };

    const [res1, res2] = await Promise.all([
      executeErenToolCall({
        session,
        readSet: new Set(),
        toolName: "summon_titan",
        args: { titan_name: "Attack Titan", directive: "Update locked.ts to v=2", execution_mode: "write_enabled" },
        modelClient: lockTestClient,
      }),
      executeErenToolCall({
        session,
        readSet: new Set(),
        toolName: "summon_titan",
        args: { titan_name: "Colossal Titan", directive: "Update locked.ts to v=3", execution_mode: "write_enabled" },
        modelClient: lockTestClient,
      }),
    ]);

    assert.equal(res1.ok, true);
    assert.equal(res2.ok, false, "Blocked Titan must NEVER return ok: true");
    assert.equal(res2.result.report.status, "blocked");
    assert.equal(readFileSync(path.join(rootDir, "locked.ts"), "utf8"), "export const v = 2;\n");
    assert.deepEqual(getActiveTitanFileLocks(ownerId, projectId), []);
  } finally {
    clearTitanFileLocksForTest();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Scenario 8, 9 & 10: Completed delegation deduplicated, partial NOT cached/journal-completed, and crash recovery blocks uncertain mutation replay", async () => {
  clearTitanFileLocksForTest();
  const { rootDir, session } = await setupWorkspace("titan-idem-journal");
  try {
    writeFileSync(path.join(rootDir, "app.ts"), "export const state = 'init';\n", "utf8");
    const journal = createInMemoryTitanJournal();

    // 8. Completed delegation IS cached & journal-completed -> second summon deduplicated
    let okCalls = 0;
    const okClient = {
      async generateTurn() {
        okCalls += 1;
        if (okCalls === 1) {
          return {
            content: { role: "model", parts: [{ functionCall: { id: "r", name: "read_file", args: { path: "app.ts" } } }] },
            usage: { inputTokens: 40, outputTokens: 15, totalTokens: 55 },
          };
        }
        return {
          content: {
            role: "model",
            parts: [{
              text: JSON.stringify({
                status: "completed",
                summary: "Inspected app.ts state.",
                findings: ["state is init"],
                files_inspected: ["app.ts"],
                files_modified: [],
                risks: [],
              }),
            }],
          },
          usage: { inputTokens: 50, outputTokens: 20, totalTokens: 70 },
        };
      },
    };
    const d1 = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "summon_titan",
      args: {
        titan_name: "Attack Titan",
        directive: "Inspect app.ts",
        execution_mode: "read_only",
        idempotency_key: "done-key",
      },
      modelClient: okClient,
      config: { autonomyTaskId: "task-1", titanJournal: journal },
    });
    assert.equal(d1.ok, true);
    assert.equal(okCalls, 2);
    assert.equal(journal.steps.get("task-1::titan:done-key").status, "completed");

    const d2 = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "summon_titan",
      args: {
        titan_name: "Attack Titan",
        directive: "Inspect app.ts",
        execution_mode: "read_only",
        idempotency_key: "done-key",
      },
      modelClient: okClient,
      config: { autonomyTaskId: "task-1", titanJournal: journal },
    });
    assert.equal(d2.ok, true);
    assert.equal(d2.result.deduplicated, true);
    assert.equal(okCalls, 2, "Completed delegation must not re-run model");

    // 9. Partial delegation is NOT cached as completed, does NOT mark journal complete, and CAN be safely retried
    let partialAttempt = 0;
    const retryAfterPartialClient = {
      async generateTurn() {
        partialAttempt += 1;
        if (partialAttempt === 1) {
          return {
            content: { role: "model", parts: [{ functionCall: { id: "p1", name: "read_file", args: { path: "app.ts" } } }] },
            usage: { inputTokens: 400, outputTokens: 150, totalTokens: 550 },
          };
        }
        if (partialAttempt === 2) {
          return {
            content: { role: "model", parts: [{ functionCall: { id: "p2", name: "read_file", args: { path: "app.ts" } } }] },
            usage: { inputTokens: 50, outputTokens: 15, totalTokens: 65 },
          };
        }
        return {
          content: {
            role: "model",
            parts: [{
              text: JSON.stringify({
                status: "completed",
                summary: "Retry succeeded after earlier budget partial.",
                findings: ["state='init'"],
                files_inspected: ["app.ts"],
                files_modified: [],
                risks: [],
              }),
            }],
          },
          usage: { inputTokens: 50, outputTokens: 20, totalTokens: 70 },
        };
      },
    };
    const p1 = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "summon_titan",
      args: {
        titan_name: "Colossal Titan",
        directive: "Inspect app.ts",
        execution_mode: "read_only",
        idempotency_key: "retry-key",
      },
      modelClient: retryAfterPartialClient,
      config: { autonomyTaskId: "task-1", titanJournal: journal, titanMaxTokens: 500 },
    });
    assert.equal(p1.ok, false);
    assert.equal(p1.result.report.status, "partial");
    assert.equal(journal.steps.get("task-1::titan:retry-key").status, "failed", "Partial run must NOT mark journal step completed");

    const p2 = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "summon_titan",
      args: {
        titan_name: "Colossal Titan",
        directive: "Inspect app.ts",
        execution_mode: "read_only",
        idempotency_key: "retry-key",
      },
      modelClient: retryAfterPartialClient,
      config: { autonomyTaskId: "task-1", titanJournal: journal, titanMaxTokens: 5_000 },
    });
    assert.equal(p2.ok, true);
    assert.equal(p2.result.deduplicated, undefined, "Partial run must NOT be cached as completed");
    assert.equal(partialAttempt, 3);
    assert.equal(journal.steps.get("task-1::titan:retry-key").status, "completed");

    // 10. Crash recovery never blindly repeats an uncertain mutation
    // 10a. Simulated journal crash state (in_flight + write_enabled)
    journal.steps.set("task-1::titan:crash-mut-key", {
      id: randomUUID(),
      taskId: "task-1",
      idempotencyKey: "titan:crash-mut-key",
      isIdempotent: false,
      status: "in_flight",
      attemptCount: 1,
      resultSnapshot: null,
      error: null,
    });
    let crashReplayCalled = 0;
    const crashReplayRes = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "summon_titan",
      args: {
        titan_name: "Armored Titan",
        directive: "Edit app.ts",
        execution_mode: "write_enabled",
        idempotency_key: "crash-mut-key",
      },
      modelClient: {
        async generateTurn() {
          crashReplayCalled += 1;
          return { content: { role: "model", parts: [{ text: "{}" }] } };
        },
      },
      config: { autonomyTaskId: "task-1", titanJournal: journal },
    });
    assert.equal(crashReplayRes.ok, false);
    assert.match(crashReplayRes.result.error, /interrupted mid-flight/i);
    assert.equal(crashReplayCalled, 0, "Must never blindly replay uncertain in-flight mutation");

    // 10b. Mid-mutation crash inside executeSummonTitan also marks delegation uncertain and blocks blind replay
    let mutCrashTurn = 0;
    const crashingMutClient = {
      async generateTurn() {
        mutCrashTurn += 1;
        if (mutCrashTurn === 1) {
          return {
            content: { role: "model", parts: [{ functionCall: { id: "mr", name: "read_file", args: { path: "app.ts" } } }] },
            usage: { inputTokens: 30, outputTokens: 10, totalTokens: 40 },
          };
        }
        return {
          content: {
            role: "model",
            parts: [{ functionCall: { id: "me", name: "edit_file", args: { path: "app.ts", old_string: "init", new_string: "done" } } }],
          },
          usage: { inputTokens: 40, outputTokens: 15, totalTokens: 55 },
        };
      },
    };
    await assert.rejects(() =>
      executeSummonTitan({
        session,
        args: {
          titan_name: "Armored Titan",
          directive: "Edit app.ts",
          execution_mode: "write_enabled",
          idempotency_key: "mid-mut-crash",
        },
        modelClient: crashingMutClient,
        allDeclarations: getErenFunctionDeclarations(),
        executeTool: async (tInput) => {
          if (tInput.toolName === "edit_file") {
            throw new Error("Simulated worker crash during edit_file");
          }
          return executeErenToolCall(tInput);
        },
        config: { autonomyTaskId: "task-1", titanJournal: journal },
      }),
    );
    const replayBlocked = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "summon_titan",
      args: {
        titan_name: "Armored Titan",
        directive: "Edit app.ts",
        execution_mode: "write_enabled",
        idempotency_key: "mid-mut-crash",
      },
      modelClient: crashingMutClient,
      config: { autonomyTaskId: "task-1", titanJournal: journal },
    });
    assert.equal(replayBlocked.ok, false);
    assert.match(replayBlocked.result.error, /uncertain mutating state|interrupted mid-flight/i);

    // Also test explicit seed helper
    seedUncertainTitanDelegationForTest({ scopeKey: session.id, idempotencyKey: "seeded-uncertain" });
    const seededBlocked = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "summon_titan",
      args: {
        titan_name: "Attack Titan",
        directive: "Edit app.ts",
        execution_mode: "write_enabled",
        idempotency_key: "seeded-uncertain",
      },
      modelClient: okClient,
    });
    assert.equal(seededBlocked.ok, false);
    assert.match(seededBlocked.result.error, /uncertain mutating state/i);
  } finally {
    clearTitanFileLocksForTest();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Scenario 11 & 12 & Benchmark X3: Concurrent disjoint Titans preserve isolation, enforce approvals/auth/nesting, and roll up child tokens/cost", async () => {
  clearTitanFileLocksForTest();
  const { ownerId, projectId, rootDir, session } = await setupWorkspace("titan-isolation-x3");
  try {
    writeFileSync(path.join(rootDir, "fileA.ts"), "export const a = 1;\n", "utf8");
    writeFileSync(path.join(rootDir, "fileB.ts"), "export const b = 1;\n", "utf8");

    // Enforce Eren's approval gate: write_enabled Titan cannot bypass pending requiresApproval
    const gatedSession = {
      ...session,
      executionGate: {
        executionAllowed: true,
        requiresClarification: false,
        clarifyingQuestion: null,
        category: "actionable",
        toolScope: "workspace_and_browser",
        targetSurface: "workspace",
        isExplicitBrowserRequest: false,
        isExplicitAndroidPwaRequest: false,
        requiresApproval: true,
        reason: "Requires explicit user approval",
      },
      resolvedPopups: [],
    };
    const approvalBlocked = await executeErenToolCall({
      session: gatedSession,
      readSet: new Set(),
      toolName: "summon_titan",
      args: {
        titan_name: "Attack Titan",
        directive: "Modify fileA.ts",
        execution_mode: "write_enabled",
      },
      modelClient: {
        async generateTurn() {
          throw new Error("Should not execute unapproved write_enabled Titan");
        },
      },
    });
    assert.equal(approvalBlocked.ok, false);
    assert.match(approvalBlocked.result.error, /Approval required/i);

    // Enforce nested delegation depth guard
    await assert.rejects(
      () =>
        executeSummonTitan({
          session,
          args: {
            titan_name: "Colossal Titan",
            directive: "Nested run",
            execution_mode: "read_only",
          },
          modelClient: { async generateTurn() { throw new Error("unreachable"); } },
          allDeclarations: getErenFunctionDeclarations(),
          executeTool: executeErenToolCall,
          config: { titanDepth: 1 },
        }),
      /Nested Titan delegation is forbidden/i,
    );

    // Enforce cross-user workspace authorization boundary
    const unauthorizedSession = {
      ...session,
      ownerId: `intruder-${randomUUID().slice(0, 6)}`,
    };
    const authDenied = await executeErenToolCall({
      session: unauthorizedSession,
      readSet: new Set(),
      toolName: "summon_titan",
      args: {
        titan_name: "Attack Titan",
        directive: "Modify fileA.ts",
        execution_mode: "write_enabled",
      },
      modelClient: { async generateTurn() { throw new Error("unreachable"); } },
    });
    assert.equal(authDenied.ok, false);
    assert.match(authDenied.result.error, /Workspace access denied/i);

    // Concurrent execution of all 3 Titans: 2 disjoint write_enabled + 1 read_only inspection
    let atkTurn = 0;
    let colTurn = 0;
    let armTurn = 0;
    const concurrentX3Client = {
      async generateTurn({ systemInstruction }) {
        if (systemInstruction.includes("Attack Titan")) {
          atkTurn += 1;
          if (atkTurn === 1) {
            return {
              content: { role: "model", parts: [{ functionCall: { id: "a1", name: "read_file", args: { path: "fileA.ts" } } }] },
              usage: { inputTokens: 100, cachedTokens: 20, outputTokens: 25, totalTokens: 125 },
            };
          }
          if (atkTurn === 2) {
            return {
              content: {
                role: "model",
                parts: [{ functionCall: { id: "a2", name: "edit_file", args: { path: "fileA.ts", old_string: "a = 1", new_string: "a = 2" } } }],
              },
              usage: { inputTokens: 120, cachedTokens: 30, outputTokens: 30, totalTokens: 150 },
            };
          }
          return {
            content: {
              role: "model",
              parts: [{
                text: JSON.stringify({
                  status: "completed",
                  summary: "Updated fileA.ts cleanly.",
                  findings: ["a updated to 2"],
                  files_inspected: ["fileA.ts"],
                  files_modified: ["fileA.ts"],
                  risks: [],
                }),
              }],
            },
            usage: { inputTokens: 90, outputTokens: 30, totalTokens: 120 },
          };
        }

        if (systemInstruction.includes("Colossal Titan")) {
          colTurn += 1;
          if (colTurn === 1) {
            return {
              content: { role: "model", parts: [{ functionCall: { id: "b1", name: "read_file", args: { path: "fileB.ts" } } }] },
              usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
            };
          }
          if (colTurn === 2) {
            return {
              content: {
                role: "model",
                parts: [{ functionCall: { id: "b2", name: "edit_file", args: { path: "fileB.ts", old_string: "b = 1", new_string: "b = 2" } } }],
              },
              usage: { inputTokens: 110, outputTokens: 30, totalTokens: 140 },
            };
          }
          return {
            content: {
              role: "model",
              parts: [{
                text: JSON.stringify({
                  status: "completed",
                  summary: "Updated fileB.ts cleanly.",
                  findings: ["b updated to 2"],
                  files_inspected: ["fileB.ts"],
                  files_modified: ["fileB.ts"],
                  risks: [],
                }),
              }],
            },
            usage: { inputTokens: 80, outputTokens: 25, totalTokens: 105 },
          };
        }

        // Armored Titan read_only tries edit_file (blocked by read_only) after reading fileA.ts
        armTurn += 1;
        if (armTurn === 1) {
          return {
            content: { role: "model", parts: [{ functionCall: { id: "m1", name: "read_file", args: { path: "fileA.ts" } } }] },
            usage: { inputTokens: 70, outputTokens: 15, totalTokens: 85 },
          };
        }
        return {
          content: {
            role: "model",
            parts: [{
              text: JSON.stringify({
                status: "completed",
                summary: "Inspected fileA.ts in read_only mode.",
                findings: ["fileA.ts exports constant a"],
                files_inspected: ["fileA.ts"],
                files_modified: [],
                risks: [],
              }),
            }],
          },
          usage: { inputTokens: 75, outputTokens: 25, totalTokens: 100 },
        };
      },
    };

    const [rAtk, rCol, rArm] = await Promise.all([
      executeErenToolCall({
        session,
        readSet: new Set(),
        toolName: "summon_titan",
        args: { titan_name: "Attack Titan", directive: "Update fileA.ts", execution_mode: "write_enabled" },
        modelClient: concurrentX3Client,
      }),
      executeErenToolCall({
        session,
        readSet: new Set(),
        toolName: "summon_titan",
        args: { titan_name: "Colossal Titan", directive: "Update fileB.ts", execution_mode: "write_enabled" },
        modelClient: concurrentX3Client,
      }),
      executeErenToolCall({
        session,
        readSet: new Set(),
        toolName: "summon_titan",
        args: { titan_name: "Armored Titan", directive: "Audit fileA.ts", execution_mode: "read_only" },
        modelClient: concurrentX3Client,
      }),
    ]);

    assert.equal(rAtk.ok, true);
    assert.equal(rCol.ok, true);
    assert.equal(rArm.ok, true);
    assert.equal(readFileSync(path.join(rootDir, "fileA.ts"), "utf8"), "export const a = 2;\n");
    assert.equal(readFileSync(path.join(rootDir, "fileB.ts"), "utf8"), "export const b = 2;\n");
    assert.deepEqual(getActiveTitanFileLocks(ownerId, projectId), []);

    // Accurate parent token & cached token rollup across all 3 workers
    const expectedTotal = 125 + 150 + 120 + 120 + 140 + 105 + 85 + 100;
    assert.equal(session.usage.totalTokens, expectedTotal);
    assert.equal(session.usage.cachedTokens, 50);
  } finally {
    clearTitanFileLocksForTest();
    rmSync(rootDir, { recursive: true, force: true });
  }
});
