import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import express from "express";

const testWorkspaceRoot = await fs.mkdtemp(
  path.join(tmpdir(), "eren-deepwork-reliability-"),
);
process.env.COSMIC_WORKSPACE_ROOT = testWorkspaceRoot;
process.env.JWT_SECRET =
  process.env.JWT_SECRET || "deepwork-reliability-jwt-secret-0123456789";

const dbMod = await import("../test-dist/db.mjs");
const erenMod = await import("../test-dist/eren.mjs");
const workspaceMod = await import("../test-dist/local-workspace.mjs");
const authMod = await import("../test-dist/auth-lib.mjs");
const authMiddlewareMod = await import("../test-dist/auth-middleware.mjs");

const {
  db,
  eq,
  erenBackgroundArtifactsTable,
  erenBackgroundCheckpointsTable,
  erenBackgroundContinuationsTable,
  erenBackgroundRunsTable,
  erenClientRequestsTable,
  usersTable,
} = dbMod;

const {
  DeepWorkBackgroundWorker,
  DeepWorkLeaseLostError,
  DeepWorkRunCancelledError,
  beginDeepWorkStep,
  cancelDeepWorkRun,
  claimDeepWorkRunById,
  claimNextDeepWorkRun,
  classifyDeepWorkProviderError,
  commitDeepWorkCompletionWithOutbox,
  compactDeepWorkContents,
  completeDeepWorkStep,
  delegateBackgroundTask,
  erenRouter,
  getDeepWorkRunDetailForUser,
  getDeepWorkWorkerHealthSnapshot,
  getLatestDeepWorkCheckpoint,
  processPendingDeepWorkContinuations,
  recoverInterruptedDeepWorkOnStartup,
  releaseDeepWorkRunLease,
  renewDeepWorkRunLease,
  saveDeepWorkCheckpoint,
  sweepExpiredDeepWorkLeases,
  sweepStaleClaimedContinuations,
} = erenMod;

const { ensureWorkspace } = workspaceMod;
const { createSession } = authMod;
const { authMiddleware } = authMiddlewareMod;

after(async () => {
  await fs.rm(testWorkspaceRoot, { recursive: true, force: true });
});

async function seedTestUser(suffix = randomUUID().slice(0, 8)) {
  const userId = `dw-rel-user-${suffix}`;
  const projectId = `dw-rel-proj-${suffix}`;
  await db
    .insert(usersTable)
    .values({
      id: userId,
      username: `rel_user_${suffix}`,
      passwordHash: "not-used",
      email: `${userId}@example.test`,
      role: "user",
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    .onConflictDoNothing();
  await ensureWorkspace(userId, projectId);
  return { userId, projectId };
}

async function clearQueuedRunsForCleanQueueTest() {
  await db
    .update(erenBackgroundRunsTable)
    .set({ status: "cancelled", currentStage: "test_cleanup", updatedAt: new Date() })
    .where(eq(erenBackgroundRunsTable.status, "queued"));
}

async function startTestAppServer() {
  const app = express();
  app.use(express.json());
  app.use("/api", authMiddleware, erenRouter);
  const srv = createServer(app);
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const addr = srv.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    close: () =>
      new Promise((resolve) => {
        srv.closeAllConnections?.();
        srv.close(() => resolve());
      }),
  };
}

// ============================================================================
// 1. IDEMPOTENT DELEGATION & TRANSACTIONAL ROLLBACK
// ============================================================================

test("R1: Idempotent delegation deduplicates same user+key, isolates across users, and mockDb.transaction rolls back on failure", async () => {
  const userA = await seedTestUser("idem-a");
  const userB = await seedTestUser("idem-b");
  const sharedKey = `delegation-${randomUUID()}`;

  const first = await delegateBackgroundTask({
    userId: userA.userId,
    workspaceId: userA.projectId,
    conversationId: "conv-idem-1",
    parentTaskId: "parent-idem-1",
    objective: "Conduct deep architectural audit across 20 services in the background",
    detailedDirective: "Audit all 20 services in depth and report findings.",
    selectedModel: "gemini-3.5-flash-lite",
    idempotencyKey: sharedKey,
    forcePolicyBypass: true,
  });
  assert.equal(first.delegated, true);
  assert.ok(first.backgroundTaskId);
  assert.equal(Boolean(first.deduplicated), false);

  const replay = await delegateBackgroundTask({
    userId: userA.userId,
    workspaceId: userA.projectId,
    conversationId: "conv-idem-1",
    parentTaskId: "parent-idem-1",
    objective: "Conduct deep architectural audit across 20 services in the background",
    detailedDirective: "Audit all 20 services in depth and report findings.",
    selectedModel: "gemini-3.5-flash-lite",
    idempotencyKey: sharedKey,
    forcePolicyBypass: true,
  });
  assert.equal(replay.delegated, true);
  assert.equal(replay.deduplicated, true);
  assert.equal(replay.backgroundTaskId, first.backgroundTaskId);

  const otherUserRun = await delegateBackgroundTask({
    userId: userB.userId,
    workspaceId: userB.projectId,
    conversationId: "conv-idem-2",
    parentTaskId: "parent-idem-2",
    objective: "Conduct deep architectural audit across 20 services in the background",
    detailedDirective: "Audit all 20 services in depth and report findings.",
    selectedModel: "gemini-3.5-flash-lite",
    idempotencyKey: sharedKey,
    forcePolicyBypass: true,
  });
  assert.equal(otherUserRun.delegated, true);
  assert.notEqual(otherUserRun.backgroundTaskId, first.backgroundTaskId);

  // Verify transaction rollback removes uncommitted writes on exception
  const rollbackRunId = randomUUID();
  await assert.rejects(async () => {
    await db.transaction(async (tx) => {
      await tx.insert(erenBackgroundRunsTable).values({
        id: rollbackRunId,
        userId: userA.userId,
        workspaceId: userA.projectId,
        conversationId: "conv-rollback",
        parentTaskId: "parent-rollback",
        objective: "Should rollback",
        directive: "Should rollback",
        executionType: "research",
        executionMode: "read_only",
        priority: "normal",
        status: "queued",
        currentStage: "queued",
        modelSnapshotJson: first.run.modelSnapshotJson,
        capabilityGrantJson: first.run.capabilityGrantJson,
        budgetJson: first.run.budgetJson,
        usageJson: first.run.usageJson,
        approvalStateJson: null,
        reportVersion: 0,
        reportJson: null,
        errorSummary: null,
        workerId: null,
        leaseOwner: null,
        leaseGeneration: 0,
        leaseExpiresAt: null,
        heartbeatAt: null,
        attemptCount: 0,
        maxRetries: 3,
        lastCheckpointSeq: 0,
        nextRetryAt: null,
        startedAt: null,
        completedAt: null,
        cancelledAt: null,
        deadlineAt: new Date(Date.now() + 60_000),
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      throw new Error("Simulated DB crash inside transaction");
    });
  }, /Simulated DB crash/);

  const shouldNotExist = await db
    .select()
    .from(erenBackgroundRunsTable)
    .where(eq(erenBackgroundRunsTable.id, rollbackRunId));
  assert.equal(shouldNotExist.length, 0);
});

// ============================================================================
// 2. FENCING & SPLIT-BRAIN PROTECTION (SCENARIOS G, H, I) + CRASH RECOVERY (A-D)
// ============================================================================

test("R2: Stale worker leaseGeneration fencing blocks split-brain checkpoints, renewals, lease releases, and completions", async () => {
  await clearQueuedRunsForCleanQueueTest();
  const { userId, projectId } = await seedTestUser("fencing");
  const delegated = await delegateBackgroundTask({
    userId,
    workspaceId: projectId,
    conversationId: "conv-fence",
    parentTaskId: "parent-fence",
    objective: "Comprehensive security audit of backend in the background",
    detailedDirective: "Audit endpoints and permissions in depth.",
    selectedModel: "gemini-3.5-flash-lite",
    forcePolicyBypass: true,
  });
  const runId = delegated.backgroundTaskId;

  // Worker 1 claims run (leaseGeneration -> 1)
  const w1Claim = await claimNextDeepWorkRun({
    workerId: "worker-stale-1",
    leaseTtlMs: 5_000,
  });
  assert.ok(w1Claim);
  assert.equal(w1Claim.id, runId);
  assert.equal(w1Claim.leaseGeneration, 1);

  // Backdate W1's lease expiry to simulate W1 stalling / GC pause
  await db
    .update(erenBackgroundRunsTable)
    .set({ leaseExpiresAt: new Date(Date.now() - 10_000) })
    .where(eq(erenBackgroundRunsTable.id, runId));

  // Sweeper fences W1 (leaseGeneration -> 2) and re-queues
  const swept = await sweepExpiredDeepWorkLeases();
  assert.ok(swept.requeuedRunIds.includes(runId));

  // Worker 2 claims run (leaseGeneration -> 3)
  const w2Claim = await claimNextDeepWorkRun({
    workerId: "worker-fresh-2",
    leaseTtlMs: 30_000,
  });
  assert.ok(w2Claim);
  assert.equal(w2Claim.id, runId);
  assert.equal(w2Claim.leaseGeneration, 3);
  assert.equal(w2Claim.leaseOwner, "worker-fresh-2");

  // Stale W1 attempts renewal, checkpoint, lease release, and completion -> ALL fenced out
  const w1Renewed = await renewDeepWorkRunLease({
    runId,
    workerId: "worker-stale-1",
    leaseGeneration: 1,
    leaseTtlMs: 30_000,
  });
  assert.equal(w1Renewed, false);

  await assert.rejects(
    () =>
      saveDeepWorkCheckpoint({
        runId,
        userId,
        stage: "stale_write",
        state: {
          stage: "stale_write",
          turn: 99,
          stepsCompleted: 99,
          contents: [{ role: "user", parts: [{ text: "stale" }] }],
          findingsDraft: [],
          sourcesDraft: [],
          workspaceLocations: [],
          changedFiles: [],
          unresolvedErrors: [],
          summary: "Stale checkpoint should fail",
        },
        summary: "Stale",
        expectedLeaseOwner: "worker-stale-1",
        expectedLeaseGeneration: 1,
      }),
    DeepWorkLeaseLostError,
  );

  await assert.rejects(
    () =>
      commitDeepWorkCompletionWithOutbox({
        run: w1Claim,
        terminalStatus: "completed",
        summary: "Stale worker completion must never overwrite",
        findings: [{ title: "Stale", detail: "Invalid", confidence: "low" }],
        sources: [],
        workspaceLocations: [],
        changedFiles: [],
        expectedLeaseOwner: "worker-stale-1",
        expectedLeaseGeneration: 1,
      }),
    DeepWorkLeaseLostError,
  );

  // Stale lease release must NOT clear W2's lease
  await releaseDeepWorkRunLease(runId, "worker-stale-1", 1);
  const afterStaleRelease = await getDeepWorkRunDetailForUser(userId, runId);
  assert.equal(afterStaleRelease.run.leaseOwner, "worker-fresh-2");
  assert.equal(afterStaleRelease.run.leaseGeneration, 3);
  assert.equal(afterStaleRelease.run.status, "running");

  // Fresh W2 succeeds cleanly
  const committed = await commitDeepWorkCompletionWithOutbox({
    run: w2Claim,
    terminalStatus: "completed",
    summary: "Authoritative W2 audit completed cleanly.",
    findings: [{ title: "Authoritative", detail: "Verified by W2", confidence: "high" }],
    sources: [],
    workspaceLocations: [],
    changedFiles: [],
    expectedLeaseOwner: "worker-fresh-2",
    expectedLeaseGeneration: 3,
  });
  assert.equal(committed.run.status, "completed");
  assert.equal(committed.report.summary, "Authoritative W2 audit completed cleanly.");
});

test("R3: Crash recovery preserves completed journal steps, skips duplicate tool calls, and resumes from checkpoint", async () => {
  const { userId, projectId } = await seedTestUser("crash-rec");
  const delegated = await delegateBackgroundTask({
    userId,
    workspaceId: projectId,
    conversationId: "conv-crash",
    parentTaskId: "parent-crash",
    objective: "Deep investigation across 15 endpoints with recovery checkpointing",
    detailedDirective: "Investigate 15 endpoints in depth.",
    selectedModel: "gemini-3.5-flash-lite",
    forcePolicyBypass: true,
  });
  const runId = delegated.backgroundTaskId;

  // Simulate worker 1 executing tool step 1 and saving checkpoint #1, then crashing before turn 2
  const firstClaim = await claimDeepWorkRunById({
    runId,
    workerId: "worker-crash-1",
    leaseTtlMs: 5_000,
  });
  assert.ok(firstClaim);

  const step1 = await beginDeepWorkStep({
    runId,
    userId,
    stepKey: "turn-1-call-1-web_search",
    sequence: 1,
    title: "Execute web_search",
    stepKind: "tool_call",
    toolName: "web_search",
    idempotencyKey: `${runId}:turn-1-call-1-web_search`,
    inputSummary: { query: "test query" },
  });
  assert.equal(step1.decision, "proceed");
  await completeDeepWorkStep({
    runId,
    stepKey: "turn-1-call-1-web_search",
    outputSummary: { ok: true, cachedResult: "from-step-1" },
  });

  // Verify completed step is idempotent on replay
  const step1Replay = await beginDeepWorkStep({
    runId,
    userId,
    stepKey: "turn-1-call-1-web_search",
    sequence: 1,
    title: "Execute web_search",
    stepKind: "tool_call",
    toolName: "web_search",
    idempotencyKey: `${runId}:turn-1-call-1-web_search`,
    inputSummary: { query: "test query" },
  });
  assert.equal(step1Replay.decision, "already_completed");

  await saveDeepWorkCheckpoint({
    runId,
    userId,
    stage: "turn_1_completed",
    state: {
      stage: "turn_1_completed",
      turn: 1,
      stepsCompleted: 1,
      contents: [
        { role: "user", parts: [{ text: "Investigate" }] },
        { role: "model", parts: [{ functionCall: { id: "c1", name: "web_search", args: { query: "test query" } } }] },
        { role: "user", parts: [{ functionResponse: { id: "c1", name: "web_search", response: { ok: true, cachedResult: "from-step-1" } } }] },
      ],
      findingsDraft: [{ title: "Initial Finding", detail: "Preserved across crash", confidence: "medium" }],
      sourcesDraft: [],
      workspaceLocations: [],
      changedFiles: [],
      unresolvedErrors: [],
      summary: "Turn 1 completed before crash",
    },
    summary: "Turn 1 checkpoint",
    expectedLeaseOwner: "worker-crash-1",
    expectedLeaseGeneration: firstClaim.leaseGeneration,
  });

  // Expire lease & run sweeper (Scenario D recovery)
  await db
    .update(erenBackgroundRunsTable)
    .set({ leaseExpiresAt: new Date(Date.now() - 5_000) })
    .where(eq(erenBackgroundRunsTable.id, runId));
  await sweepExpiredDeepWorkLeases();

  let seenResumeHistory = false;
  const continuations = [];
  const worker2 = new DeepWorkBackgroundWorker({
    workerId: "worker-crash-2",
    deps: {
      modelClient: {
        async generateTurn(req) {
          seenResumeHistory = req.contents.some((c) =>
            c.parts.some((p) => JSON.stringify(p).includes("from-step-1")),
          );
          return {
            content: {
              role: "model",
              parts: [
                {
                  text: JSON.stringify({
                    summary: "Recovered from checkpoint #1 and finalized.",
                    findings: [{ title: "Final", detail: "Resumed cleanly", confidence: "high" }],
                  }),
                },
              ],
            },
            usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
          };
        },
      },
      continuationStarter: async (input) => {
        continuations.push(input);
        return { sessionId: `resumed-${randomUUID().slice(0, 6)}` };
      },
    },
  });

  const finalRun = await worker2.processRunById(runId);
  assert.equal(seenResumeHistory, true);
  assert.equal(finalRun.status, "completed");
  assert.equal(
    continuations.filter((c) => c.deepworkContinuation?.runId === runId).length,
    1,
  );
});

// ============================================================================
// 3. CHECKPOINT CORRUPTION & FALLBACK
// ============================================================================

test("R4: Corrupted checkpoint payload (SHA-256 mismatch) falls back safely to previous intact checkpoint", async () => {
  const { userId, projectId } = await seedTestUser("cp-corrupt");
  const delegated = await delegateBackgroundTask({
    userId,
    workspaceId: projectId,
    conversationId: "conv-cp",
    parentTaskId: "parent-cp",
    objective: "Deep codebase audit for checkpoint integrity verification",
    detailedDirective: "Verify checkpoint SHA-256 integrity.",
    selectedModel: "gemini-3.5-flash-lite",
    forcePolicyBypass: true,
  });
  const runId = delegated.backgroundTaskId;

  const cp1 = await saveDeepWorkCheckpoint({
    runId,
    userId,
    stage: "turn_1_completed",
    state: {
      stage: "turn_1_completed",
      turn: 1,
      stepsCompleted: 2,
      contents: [{ role: "user", parts: [{ text: "step1" }] }],
      findingsDraft: [{ title: "Intact Finding", detail: "Verified", confidence: "high" }],
      sourcesDraft: [],
      workspaceLocations: [],
      changedFiles: [],
      unresolvedErrors: [],
      summary: "Intact checkpoint 1",
    },
    summary: "Intact checkpoint 1",
  });

  const cp2 = await saveDeepWorkCheckpoint({
    runId,
    userId,
    stage: "turn_2_completed",
    state: {
      stage: "turn_2_completed",
      turn: 2,
      stepsCompleted: 4,
      contents: [{ role: "user", parts: [{ text: "step2" }] }],
      findingsDraft: [],
      sourcesDraft: [],
      workspaceLocations: [],
      changedFiles: [],
      unresolvedErrors: [],
      summary: "Checkpoint 2 before corruption",
    },
    summary: "Checkpoint 2",
  });

  // Corrupt cp2 payload directly without updating payloadSha256
  await db
    .update(erenBackgroundCheckpointsTable)
    .set({
      stateJson: {
        ...cp2.stateJson,
        summary: "TAMPERED CORRUPTED PAYLOAD",
      },
    })
    .where(eq(erenBackgroundCheckpointsTable.id, cp2.id));

  const recoveredCp = await getLatestDeepWorkCheckpoint(runId);
  assert.ok(recoveredCp);
  assert.equal(recoveredCp.id, cp1.id);
  assert.equal(recoveredCp.sequence, 1);
  assert.equal(recoveredCp.stateJson.summary, "Intact checkpoint 1");
});

// ============================================================================
// 4. CONCURRENT WORKER CLAIMS & PRIORITY ORDERING
// ============================================================================

test("R5: Competing workers claim distinct runs without duplicates and respect high > normal > low priority", async () => {
  await clearQueuedRunsForCleanQueueTest();
  const { userId, projectId } = await seedTestUser("concurrency");
  const priorities = ["low", "normal", "high", "low", "high"];
  const createdIds = [];

  for (let i = 0; i < priorities.length; i += 1) {
    const res = await delegateBackgroundTask({
      userId,
      workspaceId: projectId,
      conversationId: `conv-conc-${i}`,
      parentTaskId: `parent-conc-${i}`,
      objective: `In-depth audit job #${i} across 15 modules in the background`,
      detailedDirective: `Execute concurrent test job #${i}.`,
      selectedModel: "gemini-3.5-flash-lite",
      priority: priorities[i],
      forcePolicyBypass: true,
    });
    assert.equal(res.delegated, true);
    createdIds.push(res.backgroundTaskId);
  }

  // First sequential claim must pick a "high" priority run
  const firstClaim = await claimNextDeepWorkRun({
    workerId: "conc-worker-0",
    leaseTtlMs: 30_000,
  });
  assert.ok(firstClaim);
  assert.equal(firstClaim.priority, "high");

  // Race 6 concurrent claim calls for remaining 4 queued jobs
  const raceClaims = await Promise.all(
    Array.from({ length: 6 }, (_, idx) =>
      claimNextDeepWorkRun({
        workerId: `conc-worker-${idx + 1}`,
        leaseTtlMs: 30_000,
      }),
    ),
  );

  const nonNullClaims = raceClaims.filter(Boolean);
  assert.equal(nonNullClaims.length, 4);
  const allClaimedIds = [firstClaim.id, ...nonNullClaims.map((r) => r.id)];
  assert.equal(new Set(allClaimedIds).size, 5);
  for (const r of nonNullClaims) {
    assert.equal(r.attemptCount, 1);
    assert.ok(createdIds.includes(r.id));
  }
});

// ============================================================================
// 5. PROVIDER FAILURE HARDENING MATRIX (429, 503, EMPTY RESPONSE, CONTEXT LIMIT, 401)
// ============================================================================

test("R6: Provider failure matrix handles 429 Retry-After, transient 503 retries, empty response guard, context compaction, and permanent 401", async () => {
  const { userId, projectId } = await seedTestUser("provider-matrix");

  // Verify classifier accuracy directly
  assert.equal(
    classifyDeepWorkProviderError({ status: 429, headers: { "retry-after": "2" } }).category,
    "rate_limit",
  );
  assert.equal(
    classifyDeepWorkProviderError({ status: 503, message: "Service Unavailable" }).category,
    "transient_network",
  );
  assert.equal(
    classifyDeepWorkProviderError(new Error("prompt exceeds maximum context length")).category,
    "context_length",
  );
  assert.equal(
    classifyDeepWorkProviderError({ status: 401, message: "Invalid API key" }).category,
    "permanent",
  );

  // A) Empty / malformed response MUST NOT mark run completed
  const emptyDelegated = await delegateBackgroundTask({
    userId,
    workspaceId: projectId,
    conversationId: "conv-empty",
    parentTaskId: "parent-empty",
    objective: "Deep codebase research on error handling in the background",
    detailedDirective: "Verify empty response handling.",
    selectedModel: "gemini-3.5-flash-lite",
    forcePolicyBypass: true,
  });

  const emptyWorker = new DeepWorkBackgroundWorker({
    workerId: "empty-resp-worker",
    deps: {
      modelClient: {
        async generateTurn() {
          return {
            content: { role: "model", parts: [{ text: "   " }] },
            usage: { inputTokens: 20, outputTokens: 0, totalTokens: 20 },
          };
        },
      },
      continuationStarter: async () => ({ sessionId: "cont-empty-failed" }),
    },
  });

  const emptyResult = await emptyWorker.processRunById(emptyDelegated.backgroundTaskId);
  assert.equal(emptyResult.status, "failed");
  assert.match(emptyResult.errorSummary ?? "", /empty|malformed/i);

  // B) Transient 503 + 429 Retry-After recover cleanly without false failure
  const retryDelegated = await delegateBackgroundTask({
    userId,
    workspaceId: projectId,
    conversationId: "conv-retry",
    parentTaskId: "parent-retry",
    objective: "Comprehensive provider resilience verification in the background",
    detailedDirective: "Test 429 and 503 backoff recovery.",
    selectedModel: "gemini-3.5-flash-lite",
    forcePolicyBypass: true,
  });

  let callNum = 0;
  const retryWorker = new DeepWorkBackgroundWorker({
    workerId: "retry-worker",
    rateLimitBaseDelayMs: 50,
    transientRetryBaseDelayMs: 50,
    deps: {
      modelClient: {
        async generateTurn() {
          callNum += 1;
          if (callNum === 1) {
            const err = new Error("503 temporarily unavailable");
            err.status = 503;
            throw err;
          }
          if (callNum === 2) {
            const err = new Error("429 Too Many Requests");
            err.status = 429;
            err.retryAfterMs = 200;
            throw err;
          }
          return {
            content: {
              role: "model",
              parts: [{ text: JSON.stringify({ summary: "Recovered after 503 + 429.", findings: [] }) }],
            },
            usage: { inputTokens: 80, outputTokens: 40, totalTokens: 120 },
          };
        },
      },
      continuationStarter: async () => ({ sessionId: "cont-retry-ok" }),
    },
  });

  const attempt1 = await retryWorker.processRunById(retryDelegated.backgroundTaskId);
  assert.equal(attempt1.status, "queued");
  assert.equal(attempt1.currentStage, "transient_retry_backoff");
  assert.equal(attempt1.usageJson.transientRetries, 1);

  // Force nextRetryAt ready so attempt 2 can run immediately
  await db
    .update(erenBackgroundRunsTable)
    .set({ nextRetryAt: new Date(Date.now() - 10) })
    .where(eq(erenBackgroundRunsTable.id, retryDelegated.backgroundTaskId));

  const attempt2 = await retryWorker.processRunById(retryDelegated.backgroundTaskId);
  assert.equal(attempt2.status, "queued");
  assert.equal(attempt2.currentStage, "rate_limit_backoff");
  assert.equal(attempt2.usageJson.rateLimitRetries, 1);

  await db
    .update(erenBackgroundRunsTable)
    .set({ nextRetryAt: new Date(Date.now() - 10) })
    .where(eq(erenBackgroundRunsTable.id, retryDelegated.backgroundTaskId));

  const attempt3 = await retryWorker.processRunById(retryDelegated.backgroundTaskId);
  assert.equal(attempt3.status, "completed");
  assert.equal(attempt3.reportJson.summary, "Recovered after 503 + 429.");

  // C) Context-length error triggers compaction and recovery
  const ctxDelegated = await delegateBackgroundTask({
    userId,
    workspaceId: projectId,
    conversationId: "conv-ctx",
    parentTaskId: "parent-ctx",
    objective: "Exhaustive multi-step audit testing context length recovery in the background",
    detailedDirective: "Verify context compaction retry.",
    selectedModel: "gemini-3.5-flash-lite",
    forcePolicyBypass: true,
  });
  await saveDeepWorkCheckpoint({
    runId: ctxDelegated.backgroundTaskId,
    userId,
    stage: "turn_14_completed",
    state: {
      stage: "turn_14_completed",
      turn: 14,
      stepsCompleted: 14,
      contents: Array.from({ length: 16 }, (_, i) => ({
        role: i % 2 === 0 ? "user" : "model",
        parts: [{ text: `Historical context block ${i}: ${"x".repeat(200)}` }],
      })),
      findingsDraft: [],
      sourcesDraft: [],
      workspaceLocations: [],
      changedFiles: [],
      unresolvedErrors: [],
      summary: "Large history",
    },
    summary: "Large history checkpoint",
  });

  let ctxCalls = 0;
  const ctxWorker = new DeepWorkBackgroundWorker({
    workerId: "ctx-worker",
    deps: {
      modelClient: {
        async generateTurn(req) {
          ctxCalls += 1;
          if (ctxCalls === 1) {
            throw new Error("prompt exceeds maximum context length");
          }
          assert.ok(req.contents.length < 16, "Expected compacted history on retry");
          return {
            content: {
              role: "model",
              parts: [{ text: JSON.stringify({ summary: "Completed after context compaction.", findings: [] }) }],
            },
          };
        },
      },
      continuationStarter: async () => ({ sessionId: "cont-ctx-ok" }),
    },
  });

  const ctxRun1 = await ctxWorker.processRunById(ctxDelegated.backgroundTaskId);
  assert.equal(ctxRun1.status, "queued");
  assert.equal(ctxRun1.currentStage, "context_compaction_retry");
  const ctxRun2 = await ctxWorker.processRunById(ctxDelegated.backgroundTaskId);
  assert.equal(ctxRun2.status, "completed");

  // D) Permanent 401 fails immediately without retrying
  const permDelegated = await delegateBackgroundTask({
    userId,
    workspaceId: projectId,
    conversationId: "conv-401",
    parentTaskId: "parent-401",
    objective: "Deep analysis checking permanent 401 failure in the background",
    detailedDirective: "Verify permanent failure short-circuit.",
    selectedModel: "gemini-3.5-flash-lite",
    forcePolicyBypass: true,
  });
  let permCalls = 0;
  const permWorker = new DeepWorkBackgroundWorker({
    workerId: "perm-worker",
    deps: {
      modelClient: {
        async generateTurn() {
          permCalls += 1;
          const err = new Error("401 Invalid API key");
          err.status = 401;
          throw err;
        },
      },
      continuationStarter: async () => ({ sessionId: "cont-perm-fail" }),
    },
  });
  const permFinal = await permWorker.processRunById(permDelegated.backgroundTaskId);
  assert.equal(permFinal.status, "failed");
  assert.equal(permCalls, 1);
});

// ============================================================================
// 6. CONTINUATION OUTBOX: DUPLICATE PREVENTION, STALE SWEEPER & PRE-CRASH RECONCILIATION
// ============================================================================

test("R7: Continuation dispatcher sweeps stale claimed items without restart and reconciles pre-crash eren_client_requests", async () => {
  const { userId, projectId } = await seedTestUser("cont-reconcile");
  const delegated = await delegateBackgroundTask({
    userId,
    workspaceId: projectId,
    conversationId: "conv-reconcile",
    parentTaskId: "parent-reconcile",
    objective: "Comprehensive reliability audit of continuation reconciliation in the background",
    detailedDirective: "Verify crash-safe continuation dispatch.",
    selectedModel: "gemini-3.5-flash-lite",
    forcePolicyBypass: true,
  });
  const run = delegated.run;

  const firstCommit = await commitDeepWorkCompletionWithOutbox({
    run,
    terminalStatus: "completed",
    summary: "Report committed once.",
    findings: [{ title: "F1", detail: "D1", confidence: "high" }],
    sources: [],
    workspaceLocations: [],
    changedFiles: [],
  });

  // Duplicate completion call returns idempotently without creating second report or outbox row
  const secondCommit = await commitDeepWorkCompletionWithOutbox({
    run: firstCommit.run,
    terminalStatus: "completed",
    summary: "Duplicate call",
    findings: [],
    sources: [],
    workspaceLocations: [],
    changedFiles: [],
  });
  assert.equal(secondCommit.continuation.id, firstCommit.continuation.id);

  const artifacts = await db
    .select()
    .from(erenBackgroundArtifactsTable)
    .where(eq(erenBackgroundArtifactsTable.runId, run.id));
  assert.equal(artifacts.length, 1);

  // Simulate worker claiming continuation, calling startErenSession (creating eren_client_requests row), and crashing BEFORE marking continuation dispatched
  const existingSessionId = `pre-crash-session-${randomUUID().slice(0, 8)}`;
  await db
    .insert(erenClientRequestsTable)
    .values({
      id: randomUUID(),
      userId,
      clientRequestId: `deepwork-cont:${firstCommit.continuation.idempotencyKey}`,
      conversationId: run.conversationId,
      projectId,
      promptHash: "pre-crash-hash",
      sessionId: existingSessionId,
      createdAt: new Date(),
    })
    .onConflictDoNothing();

  await db
    .update(erenBackgroundContinuationsTable)
    .set({
      status: "claimed",
      claimOwner: "crashed-cont-worker",
      claimedAt: new Date(Date.now() - 120_000), // stale > 60s
      updatedAt: new Date(Date.now() - 120_000),
    })
    .where(eq(erenBackgroundContinuationsTable.id, firstCommit.continuation.id));

  // Sweeper resets stale claimed item without needing server restart, and dispatcher reconciles via eren_client_requests
  let starterCalls = 0;
  const sweptStale = await sweepStaleClaimedContinuations({ staleAfterMs: 60_000 });
  assert.ok(sweptStale.recoveredIds.includes(firstCommit.continuation.id));

  const dispatched = await processPendingDeepWorkContinuations({
    workerId: "recovery-cont-worker",
    deps: {
      continuationStarter: async () => {
        starterCalls += 1;
        return { sessionId: "should-not-create-duplicate" };
      },
    },
  });

  assert.equal(starterCalls, 0);
  assert.ok(dispatched >= 1);

  const detail = await getDeepWorkRunDetailForUser(userId, run.id);
  assert.equal(detail.continuations.length, 1);
  assert.equal(detail.continuations[0].status, "dispatched");
  assert.equal(detail.continuations[0].resumedSessionId, existingSessionId);
});

// ============================================================================
// 7. CANCELLATION VS COMPLETION RACE (SCENARIO R) & GRACEFUL SHUTDOWN DRAIN
// ============================================================================

test("R8: Cancellation blocks completion commit and graceful worker stop checkpoints & re-queues active runs", async () => {
  await clearQueuedRunsForCleanQueueTest();
  const { userId, projectId } = await seedTestUser("cancel-drain");

  // A) Cancellation vs Completion race
  const cancelDelegated = await delegateBackgroundTask({
    userId,
    workspaceId: projectId,
    conversationId: "conv-cancel-race",
    parentTaskId: "parent-cancel-race",
    objective: "In-depth audit interrupted by user cancellation in the background",
    detailedDirective: "Verify cancellation stops completion commit.",
    selectedModel: "gemini-3.5-flash-lite",
    forcePolicyBypass: true,
  });
  const claimedForCancel = await claimDeepWorkRunById({
    runId: cancelDelegated.backgroundTaskId,
    workerId: "cancel-race-worker",
    leaseTtlMs: 30_000,
  });
  assert.ok(claimedForCancel);

  await cancelDeepWorkRun(userId, cancelDelegated.backgroundTaskId, "User cancelled");

  await assert.rejects(
    () =>
      commitDeepWorkCompletionWithOutbox({
        run: claimedForCancel,
        terminalStatus: "completed",
        summary: "Should be blocked by cancelled guard",
        findings: [],
        sources: [],
        workspaceLocations: [],
        changedFiles: [],
        expectedLeaseOwner: "cancel-race-worker",
        expectedLeaseGeneration: claimedForCancel.leaseGeneration,
      }),
    DeepWorkRunCancelledError,
  );

  const cancelledDetail = await getDeepWorkRunDetailForUser(
    userId,
    cancelDelegated.backgroundTaskId,
  );
  assert.equal(cancelledDetail.run.status, "cancelled");
  assert.equal(cancelledDetail.continuations.length, 0);

  // B) Graceful shutdown drain saves checkpoint and re-queues immediately
  const drainDelegated = await delegateBackgroundTask({
    userId,
    workspaceId: projectId,
    conversationId: "conv-drain",
    parentTaskId: "parent-drain",
    objective: "Long-running benchmark drained cleanly on worker stop in the background",
    detailedDirective: "Test graceful shutdown checkpoint + requeue.",
    selectedModel: "gemini-3.5-flash-lite",
    forcePolicyBypass: true,
  });

  let resolveModelWaiting;
  const modelStarted = new Promise((r) => {
    resolveModelWaiting = r;
  });

  const drainWorker = new DeepWorkBackgroundWorker({
    workerId: "drain-worker-1",
    pollIntervalMs: 50,
    shutdownDrainTimeoutMs: 1_500,
    deps: {
      modelClient: {
        async generateTurn(req) {
          resolveModelWaiting();
          return new Promise((_, reject) => {
            req.signal?.addEventListener("abort", () => {
              reject(req.signal.reason ?? new Error("aborted"));
            });
          });
        },
      },
    },
  });

  await drainWorker.start();
  await modelStarted;
  await drainWorker.stop();

  const afterStop = await getDeepWorkRunDetailForUser(userId, drainDelegated.backgroundTaskId);
  assert.equal(afterStop.run.status, "queued");
  assert.equal(afterStop.run.currentStage, "graceful_shutdown_requeued");
  assert.equal(afterStop.run.leaseOwner, null);
  assert.ok(afterStop.checkpoints.some((cp) => cp.stage === "worker_shutdown"));
});

// ============================================================================
// 8. SUSTAINED MULTI-STEP EXECUTION, COMPACTION, SECRET REDACTION & BUDGET BOUNDARIES
// ============================================================================

test("R9: Sustained 14-step tool execution compacts context cleanly, truncates huge outputs, redacts secrets, and enforces maxSteps partial completion", async () => {
  const { userId, projectId } = await seedTestUser("sustained");
  const secretToken = "AIzaSyTestSecretTokenShouldBeRedacted123456";
  const delegated = await delegateBackgroundTask({
    userId,
    workspaceId: projectId,
    conversationId: "conv-sustained",
    parentTaskId: "parent-sustained",
    objective: "Multi-hour exhaustive 25-platform benchmark in the background",
    detailedDirective: "Run many turns and test memory bounds.",
    selectedModel: "gemini-3.5-flash-lite",
    forcePolicyBypass: true,
    budgets: {
      maxSteps: 14,
      maxRateLimitRetries: 2,
    },
  });

  let maxObservedContentsLen = 0;
  let turnCounter = 0;
  const sustainedWorker = new DeepWorkBackgroundWorker({
    workerId: "sustained-worker",
    deps: {
      modelClient: {
        async generateTurn(req) {
          turnCounter += 1;
          maxObservedContentsLen = Math.max(maxObservedContentsLen, req.contents.length);
          return {
            content: {
              role: "model",
              parts: [
                {
                  functionCall: {
                    id: `call-${turnCounter}`,
                    name: "web_search",
                    args: { query: `platform batch ${turnCounter}` },
                  },
                },
              ],
            },
            usage: { inputTokens: 200, outputTokens: 50, totalTokens: 250 },
          };
        },
      },
      executeWebSearch: async ({ query }) => ({
        answer: `Large result for ${query} with leaked token ${secretToken} ` + "A".repeat(30_000),
        sources: [{ title: `Source for ${query}`, url: "https://example.test/doc" }],
      }),
      continuationStarter: async () => ({ sessionId: "cont-sustained-partial" }),
    },
  });

  const finalRun = await sustainedWorker.processRunById(delegated.backgroundTaskId);
  assert.equal(finalRun.status, "partial");
  assert.equal(finalRun.usageJson.stepsExecuted, 14);
  assert.match(finalRun.reportJson.summary, /Step budget reached/i);

  // Verify secret token never appears in persisted checkpoints, steps, or artifacts
  const detail = await getDeepWorkRunDetailForUser(userId, delegated.backgroundTaskId);
  assert.equal(JSON.stringify(detail).includes(secretToken), false);

  // Verify compaction unit behavior directly on 40-message history
  const longHistory = Array.from({ length: 40 }, (_, i) => ({
    role: i % 2 === 0 ? "user" : "model",
    parts: [{ text: `turn ${i}` }],
  }));
  const compacted = compactDeepWorkContents(longHistory, 131_072, 28);
  assert.equal(compacted.compacted, true);
  assert.ok(compacted.contents.length <= 16);
  assert.equal(compacted.contents[0].parts[0].text, "turn 0");
});

// ============================================================================
// 9. SECURITY ISOLATION, STARTUP RECOVERY, & WORKER HEALTH SNAPSHOT
// ============================================================================

test("R10: HTTP RBAC enforces strict owner isolation across all DeepWork endpoints and worker health snapshot is non-PII", async () => {
  const userA = await seedTestUser("sec-a");
  const userB = await seedTestUser("sec-b");
  const server = await startTestAppServer();
  try {
    const delegated = await delegateBackgroundTask({
      userId: userA.userId,
      workspaceId: userA.projectId,
      conversationId: "conv-sec-http",
      parentTaskId: "parent-sec-http",
      objective: "Private deep security audit in the background",
      detailedDirective: "Must stay private to userA.",
      selectedModel: "gemini-3.5-flash-lite",
      forcePolicyBypass: true,
    });
    const runId = delegated.backgroundTaskId;

    const tokenB = await createSession(userB.userId);
    const headersB = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${tokenB}`,
    };

    const getRes = await fetch(`${server.baseUrl}/api/eren/deepwork/${runId}`, { headers: headersB });
    assert.equal(getRes.status, 404);

    const reportRes = await fetch(`${server.baseUrl}/api/eren/deepwork/${runId}/report`, { headers: headersB });
    assert.equal(reportRes.status, 404);

    const pauseRes = await fetch(`${server.baseUrl}/api/eren/deepwork/${runId}/pause`, {
      method: "POST",
      headers: headersB,
    });
    assert.equal(pauseRes.status, 404);

    const cancelRes = await fetch(`${server.baseUrl}/api/eren/deepwork/${runId}/cancel`, {
      method: "POST",
      headers: headersB,
    });
    assert.equal(cancelRes.status, 404);

    const budgetRes = await fetch(`${server.baseUrl}/api/eren/deepwork/${runId}/budget`, {
      method: "PATCH",
      headers: headersB,
      body: JSON.stringify({ maxSteps: 99 }),
    });
    assert.equal(budgetRes.status, 404);

    const approveRes = await fetch(`${server.baseUrl}/api/eren/deepwork/${runId}/approve`, {
      method: "POST",
      headers: headersB,
      body: JSON.stringify({ decision: "approved" }),
    });
    assert.equal(approveRes.status, 404);

    // Health snapshot contains operational counters only, zero PII
    const health = getDeepWorkWorkerHealthSnapshot();
    assert.equal(typeof health.running, "boolean");
    assert.equal(typeof health.activeRunCount, "number");
    assert.equal("objective" in health, false);
    assert.equal("userId" in health, false);

    // Startup recovery cleanly handles completing runs & stale continuations
    const recovery = await recoverInterruptedDeepWorkOnStartup();
    assert.equal(typeof recovery.requeuedRuns, "number");
    assert.equal(typeof recovery.recoveredContinuations, "number");
  } finally {
    await server.close();
  }
});
