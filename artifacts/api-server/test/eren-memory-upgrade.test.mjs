import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  ensureWorkspace,
  readWorkspaceFile,
  writeWorkspaceFile,
} from "../test-dist/local-workspace.mjs";
import {
  EREN_SOFT_UNDO_BYTES,
  EREN_SOFT_UNDO_FILES,
  EREN_TS_WORKER_IDLE_MS,
  clearUndoMemoryCacheForTest,
  compactErenContext,
  computeDynamicPinnedWorkingSet,
  createInitialErenSessionState,
  disposeAllLanguageServices,
  estimateContentsTokens,
  executeErenToolCall,
  fastSearchWorkspace,
  getActiveLanguageServiceStats,
  getUndoManifest,
  loadDurableUndoManifest,
  reapIdleLanguageServices,
  recordUndoBaselineBeforeChange,
  restoreWorkspaceFromDurableStoreIfNeeded,
  startErenSession,
  undoRun,
} from "../test-dist/eren.mjs";

function sha256Text(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

async function setupProject(prefix) {
  const ownerId = `${prefix}-user-${randomUUID().slice(0, 8)}`;
  const projectId = `${prefix}-proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(ownerId, projectId);
  return { ownerId, projectId, rootDir };
}

function makeSession(ownerId, projectId, task = "Eren Part 2 memory upgrade test") {
  return createInitialErenSessionState({
    id: randomUUID(),
    ownerId,
    workspaceOwnerId: ownerId,
    workspaceId: `ws:${projectId}`,
    projectId,
    task,
  });
}

test("PART 2.1 (REAL): Warm TS Language Service resolves semantic AST references (ignoring comments & strings), reflects edits, and self-terminates after 5-min idle TTL", async () => {
  disposeAllLanguageServices();
  const { ownerId, projectId, rootDir } = await setupProject("p2-lsp");

  try {
    await writeWorkspaceFile(
      ownerId,
      projectId,
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
          strict: true,
          noEmit: true,
        },
        include: ["src/**/*"],
      }),
    );

    await writeWorkspaceFile(
      ownerId,
      projectId,
      "src/billing.ts",
      [
        "// Helper doc comment mentioning calculateInvoiceTotal (must be ignored)",
        "export function calculateInvoiceTotal(subtotal: number, taxRate: number): number {",
        "  const label = 'calculateInvoiceTotal'; // string literal (must be ignored)",
        "  return subtotal + subtotal * taxRate;",
        "}",
      ].join("\n"),
    );

    await writeWorkspaceFile(
      ownerId,
      projectId,
      "src/checkout.ts",
      [
        "import { calculateInvoiceTotal } from './billing';",
        "",
        "export function runCheckout(amount: number): number {",
        "  return calculateInvoiceTotal(amount, 0.1);",
        "}",
      ].join("\n"),
    );

    await writeWorkspaceFile(
      ownerId,
      projectId,
      "src/notes.ts",
      [
        "/* Multi-line comment: calculateInvoiceTotal */",
        "export const docNote = `Calling calculateInvoiceTotal in template string`;",
        "export const plain = \"calculateInvoiceTotal\";",
      ].join("\n"),
    );

    const session = makeSession(ownerId, projectId);
    const readSet = new Set(["src/checkout.ts"]);

    const refs = await executeErenToolCall({
      session,
      readSet,
      toolName: "find_references",
      args: { symbol: "calculateInvoiceTotal" },
    });

    assert.equal(refs.ok, true);
    assert.equal(refs.result.engine, "typescript-language-service");
    // Exact AST matches: declaration in billing.ts (line 2), import in checkout.ts (line 1), call in checkout.ts (line 4)
    assert.equal(refs.result.total_matches, 3);
    assert.ok(
      refs.result.matches.every((m) => m.path !== "src/notes.ts"),
      "Must NEVER match comments, string literals, or template literals in src/notes.ts",
    );
    assert.ok(
      refs.result.matches.some((m) => m.path === "src/billing.ts" && m.line === 2 && m.isDefinition === true),
      "Expected semantic definition on src/billing.ts:2",
    );
    assert.ok(
      refs.result.matches.some((m) => m.path === "src/checkout.ts" && m.line === 1),
      "Expected semantic import reference on src/checkout.ts:1",
    );
    assert.ok(
      refs.result.matches.some((m) => m.path === "src/checkout.ts" && m.line === 4),
      "Expected semantic call reference on src/checkout.ts:4",
    );

    // Warm worker must be active in pool
    const statsBefore = getActiveLanguageServiceStats();
    assert.equal(statsBefore.activeCount, 1);

    // Edit src/checkout.ts to add a second call -> warm worker invalidates & picks up edit immediately
    const editRes = await executeErenToolCall({
      session,
      readSet,
      toolName: "edit_file",
      args: {
        path: "src/checkout.ts",
        old_string: "  return calculateInvoiceTotal(amount, 0.1);",
        new_string: "  const first = calculateInvoiceTotal(amount, 0.1);\n  return calculateInvoiceTotal(first, 0.05);",
      },
    });
    assert.equal(editRes.ok, true);

    const refsAfterEdit = await executeErenToolCall({
      session,
      readSet,
      toolName: "find_references",
      args: { symbol: "calculateInvoiceTotal" },
    });
    assert.equal(refsAfterEdit.ok, true);
    assert.equal(refsAfterEdit.result.total_matches, 4);

    // Warm get_diagnostics runs in-process without cold tsc spawn & catches real TS type error
    await writeWorkspaceFile(
      ownerId,
      projectId,
      "src/broken.ts",
      "export const count: number = 'not-a-number';\n",
    );
    const diagRes = await executeErenToolCall({
      session,
      readSet,
      toolName: "get_diagnostics",
      args: {},
    });
    assert.equal(diagRes.ok, false);
    assert.ok(diagRes.result.runners.includes("ts-language-service"));
    assert.ok(diagRes.result.errorCount >= 1);
    assert.ok(
      diagRes.result.diagnostics.some(
        (d) => d.file === "src/broken.ts" && d.line === 1 && /TS2322/i.test(d.message),
      ),
    );

    // Mocked 5-minute inactivity TTL: worker must stay warm before 5 min, and self-terminate at >= 5 min
    const now = Date.now();
    const reapedEarly = reapIdleLanguageServices({
      nowMs: now + EREN_TS_WORKER_IDLE_MS - 10_000,
      ttlMs: EREN_TS_WORKER_IDLE_MS,
    });
    assert.equal(reapedEarly.length, 0);
    assert.equal(getActiveLanguageServiceStats().activeCount, 1);

    const reapedAfterTtl = reapIdleLanguageServices({
      nowMs: now + EREN_TS_WORKER_IDLE_MS + 1_000,
      ttlMs: EREN_TS_WORKER_IDLE_MS,
    });
    assert.equal(reapedAfterTtl.length, 1);
    assert.equal(getActiveLanguageServiceStats().activeCount, 0);
  } finally {
    disposeAllLanguageServices();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("PART 2.1 (REAL): search_files respects .gitignore, glob filtering, regex queries, protected paths, and parses ripgrep JSON output when rg binary is present", async () => {
  const { ownerId, projectId, rootDir } = await setupProject("p2-search");
  const fakeBinDir = path.join(tmpdir(), `eren-fake-rg-${randomUUID().slice(0, 8)}`);

  try {
    await writeWorkspaceFile(ownerId, projectId, ".gitignore", "ignored-cache/\n*.generated.ts\n");
    await writeWorkspaceFile(ownerId, projectId, "src/alpha.ts", "export const ORDER_STATUS_99 = 'paid';\n");
    await writeWorkspaceFile(ownerId, projectId, "src/beta.md", "Documentation mentions ORDER_STATUS_99\n");
    await writeWorkspaceFile(ownerId, projectId, "src/types.generated.ts", "export const ORDER_STATUS_99 = 'gen';\n");
    await writeWorkspaceFile(ownerId, projectId, "ignored-cache/dump.ts", "export const ORDER_STATUS_99 = 'cache';\n");
    writeFileSync(path.join(rootDir, ".env"), "ORDER_STATUS_99=super-secret\n", "utf8");

    const session = makeSession(ownerId, projectId);
    const readSet = new Set();

    // Regex + glob + .gitignore + protected path filtering via fast search
    const searchRes = await executeErenToolCall({
      session,
      readSet,
      toolName: "search_files",
      args: {
        query: "ORDER_STATUS_\\d+",
        glob: "*.ts",
        is_regex: true,
      },
    });
    assert.equal(searchRes.ok, true);
    assert.equal(searchRes.result.total_matches, 1);
    assert.equal(searchRes.result.matches[0].path, "src/alpha.ts");
    assert.equal(searchRes.result.matches[0].line, 1);

    // Verify ripgrep JSON streaming & parsing path using an executable rg wrapper script via EREN_RG_BIN
    mkdirSync(fakeBinDir, { recursive: true });
    const fakeRgPath = path.join(fakeBinDir, "rg");
    writeFileSync(
      fakeRgPath,
      [
        "#!/usr/bin/env node",
        "const out = [",
        "  JSON.stringify({ type: 'match', data: { path: { text: '.env' }, line_number: 1, lines: { text: 'SECRET=1\\n' } } }),",
        "  JSON.stringify({ type: 'match', data: { path: { text: 'src/alpha.ts' }, line_number: 1, lines: { text: \"export const ORDER_STATUS_99 = 'paid';\\n\" } } }),",
        "];",
        "process.stdout.write(out.join('\\n') + '\\n');",
      ].join("\n"),
      "utf8",
    );
    chmodSync(fakeRgPath, 0o755);

    const prevRgBin = process.env.EREN_RG_BIN;
    process.env.EREN_RG_BIN = fakeRgPath;
    try {
      const rgRes = await fastSearchWorkspace({
        ownerId,
        projectId,
        query: "ORDER_STATUS_99",
        glob: "*.ts",
        isRegex: false,
        protectedPathPattern: /(?:^|\/)\.env(?:\.|$)/i,
      });
      assert.equal(rgRes.engine, "ripgrep");
      assert.equal(rgRes.total_matches, 1);
      assert.equal(rgRes.matches[0].path, "src/alpha.ts");
    } finally {
      if (prevRgBin === undefined) delete process.env.EREN_RG_BIN;
      else process.env.EREN_RG_BIN = prevRgBin;
    }
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
    rmSync(fakeBinDir, { recursive: true, force: true });
  }
});

test("PART 2.2 (FIXTURE + REAL): Smart context compaction eliminates rigid 6-tool truncation, pins active files/diagnostics/plan, and invokes compact_context fast model above threshold", async () => {
  const { ownerId, projectId, rootDir } = await setupProject("p2-compact");
  try {
    const session = makeSession(ownerId, projectId, "Refactor billing and checkout modules");
    session.changedFiles.push({
      path: "src/billing.ts",
      operation: "edit",
      beforeSha256: "aaa",
      afterSha256: "bbb",
      updatedAt: new Date().toISOString(),
    });
    session.plan = {
      updatedAt: new Date().toISOString(),
      steps: [
        { description: "Inspect legacy helpers", status: "completed" },
        { description: "Refactor billing.ts calculation", status: "in_progress" },
        { description: "Verify diagnostics pass", status: "pending" },
      ],
    };

    const contents = [{ role: "user", parts: [{ text: "Refactor billing and checkout modules" }] }];

    // Add 10 turns (> old rigid 6-tool window!):
    // Turn 1: update_plan (old, MUST remain pinned)
    contents.push(
      { role: "model", parts: [{ functionCall: { id: "p1", name: "update_plan", args: {} }, thoughtSignature: "sig-plan" }] },
      { role: "user", parts: [{ functionResponse: { id: "p1", name: "update_plan", response: { ok: true, plan: session.plan } } }] },
    );
    // Turn 2: read_file on edited active file src/billing.ts (old, MUST remain pinned)
    contents.push(
      { role: "model", parts: [{ functionCall: { id: "b1", name: "read_file", args: { path: "src/billing.ts" } }, thoughtSignature: "sig-billing" }] },
      { role: "user", parts: [{ functionResponse: { id: "b1", name: "read_file", response: { ok: true, path: "src/billing.ts", content: "PINNED_BILLING_BODY_" + "x".repeat(400) } } }] },
    );
    // Turn 3: get_diagnostics (old, MUST remain pinned)
    contents.push(
      { role: "model", parts: [{ functionCall: { id: "d1", name: "get_diagnostics", args: {} } }] },
      { role: "user", parts: [{ functionResponse: { id: "d1", name: "get_diagnostics", response: { ok: false, errorCount: 1, formatted: ["src/billing.ts:4:1: TS2322 type mismatch"] } } }] },
    );
    // Turns 4-8: 5 older unpinned read_file & search_files outputs (bulky)
    for (let i = 1; i <= 5; i += 1) {
      contents.push(
        { role: "model", parts: [{ functionCall: { id: `u-${i}`, name: "read_file", args: { path: `src/legacy-${i}.ts` } } }] },
        { role: "user", parts: [{ functionResponse: { id: `u-${i}`, name: "read_file", response: { ok: true, path: `src/legacy-${i}.ts`, content: `UNPINNED_LEGACY_${i}_` + "y".repeat(900) } } }] },
      );
    }
    // Turns 9-10: heavily read file src/core.ts (read twice -> MUST be pinned)
    for (let r = 1; r <= 2; r += 1) {
      contents.push(
        { role: "model", parts: [{ functionCall: { id: `core-${r}`, name: "read_file", args: { path: "src/core.ts" } } }] },
        { role: "user", parts: [{ functionResponse: { id: `core-${r}`, name: "read_file", response: { ok: true, path: "src/core.ts", content: `HEAVILY_READ_CORE_V${r}_` + "z".repeat(200) } } }] },
      );
    }

    const rawTokens = estimateContentsTokens(contents);
    assert.ok(rawTokens > 1200, `Expected bulky context > 1200 tokens, got ${rawTokens}`);

    // A) Under threshold: ZERO results are blindly truncated even though there are 10 tool calls (> 6!)
    let compactionCalls = 0;
    const trackingClient = {
      async generateTurn(req) {
        compactionCalls += 1;
        assert.equal(req.model, "gemini-3.5-flash-lite");
        assert.deepEqual(req.tools, []);
        assert.match(req.contents[0].parts[0].text, /compact_context request/);
        return {
          content: {
            role: "model",
            parts: [
              {
                text: "Files & Symbols:\n- Inspected src/legacy-1.ts through src/legacy-5.ts.\nKey Findings:\n- Legacy helpers are pure and unused.\nOpen Items:\n- Fix TS2322 in src/billing.ts.",
              },
            ],
          },
          usage: { inputTokens: 150, outputTokens: 45, totalTokens: 195 },
        };
      },
    };

    const underRes = await compactErenContext({
      session,
      contents,
      modelClient: trackingClient,
      deadlineAt: Date.now() + 60_000,
      config: { compactionTokenThreshold: rawTokens + 10_000 },
    });
    assert.equal(underRes.compacted, false);
    assert.equal(compactionCalls, 0);
    const allToolResponsesUnder = underRes.contents
      .filter((c) => c.role === "user")
      .flatMap((c) => c.parts)
      .filter((p) => Boolean(p.functionResponse));
    assert.equal(allToolResponsesUnder.length, 10);
    assert.ok(
      allToolResponsesUnder.every((p) => !p.functionResponse.response.stub && !p.functionResponse.response.compacted),
      "Rigid 6-tool truncation must be eliminated when under token threshold",
    );

    // B) Crossing mocked token threshold: triggers compact_context on fast model, keeps pinned items verbatim, compresses older unpinned items
    const wsInfo = computeDynamicPinnedWorkingSet(session, contents);
    assert.ok(wsInfo.pinnedFiles.includes("src/billing.ts"));
    assert.ok(wsInfo.pinnedFiles.includes("src/core.ts"));

    const overRes = await compactErenContext({
      session,
      contents,
      modelClient: trackingClient,
      deadlineAt: Date.now() + 60_000,
      config: { compactionTokenThreshold: 600, compactionModel: "gemini-3.5-flash-lite" },
    });
    assert.equal(overRes.compacted, true);
    assert.equal(overRes.usedLlmSummary, true);
    assert.equal(compactionCalls, 1);
    assert.ok(overRes.summarizedToolCount >= 2, "Expected older unpinned tool results to be summarized");
    assert.ok(overRes.estimatedTokensAfter < overRes.estimatedTokensBefore, "Expected compaction to shrink context tokens");

    // Verify pinned items survived VERBATIM regardless of turn age:
    const byId = new Map();
    for (const turn of overRes.contents) {
      for (const part of turn.parts) {
        if (part.functionResponse?.id) {
          byId.set(part.functionResponse.id, part.functionResponse.response);
        }
      }
    }
    assert.equal(byId.get("p1").compacted, undefined, "update_plan must remain pinned");
    assert.match(byId.get("b1").content, /PINNED_BILLING_BODY_/, "edited file src/billing.ts must remain pinned");
    assert.equal(byId.get("d1").errorCount, 1, "latest get_diagnostics must remain pinned");
    assert.match(byId.get("core-2").content, /HEAVILY_READ_CORE_V2_/, "heavily read src/core.ts must remain pinned");

    // Verify older unpinned legacy-1 was compacted into Knowledge Summary
    assert.equal(byId.get("u-1").compacted, true);
    assert.equal("content" in byId.get("u-1"), false);

    // Verify Working Memory block contains pinned files, plan checklist, diagnostics, and LLM knowledge summary
    const workingMemPart = overRes.contents[0].parts.find(
      (p) => typeof p.text === "string" && p.text.includes("[EREN WORKING MEMORY"),
    );
    assert.ok(workingMemPart, "Expected Working Memory block on first user turn");
    assert.match(workingMemPart.text, /src\/billing\.ts/);
    assert.match(workingMemPart.text, /\[~\] Refactor billing\.ts calculation/);
    assert.match(workingMemPart.text, /TS2322/);
    assert.match(workingMemPart.text, /Legacy helpers are pure and unused/);

    // Verify Gemini 3.x thoughtSignature on model turns was preserved untouched
    const planModelMsg = overRes.contents.find((c) => c.role === "model" && c.parts[0]?.functionCall?.id === "p1");
    assert.equal(planModelMsg?.parts[0]?.thoughtSignature, "sig-plan");

    // C) Live runErenLoop integration: emits context_compacted event when threshold is crossed
    await writeWorkspaceFile(ownerId, projectId, "src/big1.ts", "export const big1 = '" + "a".repeat(2500) + "';\n");
    await writeWorkspaceFile(ownerId, projectId, "src/big2.ts", "export const big2 = '" + "b".repeat(2500) + "';\n");
    await writeWorkspaceFile(ownerId, projectId, "src/big3.ts", "export const big3 = '" + "c".repeat(2500) + "';\n");
    await writeWorkspaceFile(ownerId, projectId, "src/big4.ts", "export const big4 = '" + "d".repeat(2500) + "';\n");
    await writeWorkspaceFile(ownerId, projectId, "src/big5.ts", "export const big5 = '" + "e".repeat(2500) + "';\n");
    await writeWorkspaceFile(ownerId, projectId, "src/big6.ts", "export const big6 = '" + "f".repeat(2500) + "';\n");

    let loopStep = 0;
    let sawCompactionCallInLoop = false;
    const loopClient = {
      async generateTurn(req) {
        if (req.tools.length === 0 && req.contents[0]?.parts?.[0]?.text?.includes("compact_context request")) {
          sawCompactionCallInLoop = true;
          return {
            content: { role: "model", parts: [{ text: "Files & Symbols:\n- Read src/big1.ts..src/big6.ts" }] },
            usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
          };
        }
        loopStep += 1;
        if (loopStep <= 6) {
          return {
            content: {
              role: "model",
              parts: [
                { text: `Reading src/big${loopStep}.ts.` },
                { functionCall: { id: `r${loopStep}`, name: "read_file", args: { path: `src/big${loopStep}.ts` } } },
              ],
            },
            usage: { inputTokens: 200, outputTokens: 30, totalTokens: 230 },
          };
        }
        return {
          content: { role: "model", parts: [{ text: "Completed inspecting all big files." }] },
          usage: { inputTokens: 150, outputTokens: 20, totalTokens: 170 },
        };
      },
    };

    const { completionPromise } = await startErenSession({
      ownerId,
      projectId,
      task: "Inspect big1..big6 files",
      modelClient: loopClient,
      config: { compactionTokenThreshold: 1200, compactionModel: "gemini-3.5-flash-lite" },
      skipRateLimit: true,
    });
    const done = await completionPromise;
    assert.equal(done.status, "completed");
    assert.equal(sawCompactionCallInLoop, true, "Expected runErenLoop to invoke compact_context summarization");
    assert.ok((done.compactionCount ?? 0) >= 1);
    assert.ok(done.events.some((e) => e.type === "context_compacted"));
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("PART 2.3 (REAL): Cloud-durable undo uses durable-workspace-store (no local disk .cosmic-data/eren-undo), survives simulated container restart, and gracefully prunes oldest entries past 2 MB & 32 files without crashing", async () => {
  const { ownerId, projectId, rootDir } = await setupProject("p2-undo");
  const sessionId = `durable-undo-${randomUUID().slice(0, 8)}`;

  try {
    // 1. Real >2 MB rolling soft-limit test: 7 files x 400 KB = 2.8 MB (> EREN_SOFT_UNDO_BYTES = 2,000,000)
    const chunkSize = 400_000;
    const originals = {};
    for (let i = 1; i <= 7; i += 1) {
      const rel = `src/large-${i}.txt`;
      const content = `FILE_${i}_` + String(i).repeat(chunkSize - 7);
      originals[rel] = content;
      await writeWorkspaceFile(ownerId, projectId, rel, content);
    }

    // Record baselines for all 7 files (2.8 MB cumulative > 2 MB): MUST NOT throw!
    for (let i = 1; i <= 7; i += 1) {
      const rel = `src/large-${i}.txt`;
      await recordUndoBaselineBeforeChange({
        sessionId,
        ownerId,
        workspaceOwnerId: ownerId,
        projectId,
        relativePath: rel,
      });
      // Mutate file after recording baseline
      await writeWorkspaceFile(ownerId, projectId, rel, `MUTATED_${i}\n`);
    }

    const manifestBeforeRestart = await getUndoManifest(ownerId, sessionId);
    assert.ok(manifestBeforeRestart);
    assert.ok(
      manifestBeforeRestart.totalBytes <= EREN_SOFT_UNDO_BYTES,
      `Expected totalBytes (${manifestBeforeRestart.totalBytes}) <= soft cap (${EREN_SOFT_UNDO_BYTES})`,
    );
    assert.equal(manifestBeforeRestart.prunedCount, 2, "Expected oldest 2 of 7 x 400KB files to be gracefully pruned");
    assert.deepEqual(manifestBeforeRestart.prunedPaths, ["src/large-1.txt", "src/large-2.txt"]);
    for (let i = 3; i <= 7; i += 1) {
      assert.ok(manifestBeforeRestart.entries[`src/large-${i}.txt`]);
    }

    // 2. Verify NO local disk file was written under .cosmic-data/eren-undo
    const localUndoDir = path.resolve(process.cwd(), ".cosmic-data", "eren-undo");
    const legacyFile = path.join(localUndoDir, ownerId.replace(/[^a-zA-Z0-9_-]/g, ""), `${sessionId}.json`);
    assert.equal(existsSync(legacyFile), false, "Undo manifest must NOT be persisted to ephemeral local disk");

    // 3. Verify manifest exists in durable-workspace-store API
    const durableRaw = await loadDurableUndoManifest(ownerId, sessionId);
    assert.ok(durableRaw, "Undo manifest must exist in durable-workspace-store");
    const durableParsed = JSON.parse(durableRaw);
    assert.equal(durableParsed.sessionId, sessionId);

    // 4. Simulate container restart: wipe in-memory undo cache & verify getUndoManifest + undoRun recover from durable store!
    clearUndoMemoryCacheForTest(sessionId);
    const recovered = await getUndoManifest(ownerId, sessionId);
    assert.ok(recovered, "Undo manifest must survive container restart via durable-workspace-store");
    assert.equal(recovered.prunedCount, 2);

    const undoRes = await undoRun(sessionId, ownerId);
    assert.equal(undoRes.hashesVerified, true);
    assert.deepEqual(undoRes.restoredFiles, [
      "src/large-3.txt",
      "src/large-4.txt",
      "src/large-5.txt",
      "src/large-6.txt",
      "src/large-7.txt",
    ]);
    for (const rel of undoRes.restoredFiles) {
      const restoredContent = (await readWorkspaceFile(ownerId, projectId, rel)).content;
      assert.equal(sha256Text(restoredContent), sha256Text(originals[rel]));
    }

    // 5. Verify restoreWorkspaceFromDurableStoreIfNeeded never leaks undo manifest files into user workspace
    await restoreWorkspaceFromDurableStoreIfNeeded(ownerId, projectId, rootDir);
    assert.equal(existsSync(path.join(rootDir, "eren-undo")), false);

    // 6. Verify >32 file soft count limit + single oversized file NEVER crash the run
    const fileCapSessionId = `file-cap-${randomUUID().slice(0, 8)}`;
    for (let i = 1; i <= EREN_SOFT_UNDO_FILES + 4; i += 1) {
      const rel = `src/many/f-${String(i).padStart(2, "0")}.ts`;
      await writeWorkspaceFile(ownerId, projectId, rel, `export const v = ${i};\n`);
      await recordUndoBaselineBeforeChange({
        sessionId: fileCapSessionId,
        ownerId,
        workspaceOwnerId: ownerId,
        projectId,
        relativePath: rel,
      });
    }
    const manyManifest = await getUndoManifest(ownerId, fileCapSessionId);
    assert.ok(manyManifest);
    assert.equal(Object.keys(manyManifest.entries).length, EREN_SOFT_UNDO_FILES);
    assert.equal(manyManifest.prunedCount, 4);
    assert.deepEqual(manyManifest.prunedPaths, [
      "src/many/f-01.ts",
      "src/many/f-02.ts",
      "src/many/f-03.ts",
      "src/many/f-04.ts",
    ]);

    // Single file exceeding custom small soft budget (100 bytes) does not throw
    const oversizedSessionId = `oversized-${randomUUID().slice(0, 8)}`;
    await writeWorkspaceFile(ownerId, projectId, "src/huge.txt", "X".repeat(500));
    const oversizedEntry = await recordUndoBaselineBeforeChange({
      sessionId: oversizedSessionId,
      ownerId,
      workspaceOwnerId: ownerId,
      projectId,
      relativePath: "src/huge.txt",
      maxUndoBytes: 100,
    });
    assert.equal(oversizedEntry.oversizedSkipped, true);
    const oversizedManifest = await getUndoManifest(ownerId, oversizedSessionId);
    assert.ok(oversizedManifest?.oversizedSkippedPaths?.includes("src/huge.txt"));
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});
