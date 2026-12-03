import {
  and,
  db,
  eq,
  erenBackgroundContinuationsTable,
  erenBackgroundRunsTable,
  erenWorkerLeasesTable,
  lt,
} from "@workspace/db";
import { logger } from "../../lib/logger";
import { buildContinuationIdempotencyKey } from "./deepwork-completion";
import { sweepStaleClaimedContinuations } from "./deepwork-continuation";
import { sweepExpiredDeepWorkLeases } from "./deepwork-lease";
import { appendDeepWorkEvent } from "./deepwork-progress";
import { buildDeepWorkLogContext } from "./deepwork-types";

export async function recoverInterruptedDeepWorkOnStartup(): Promise<{
  requeuedRuns: number;
  failedRuns: number;
  recoveredContinuations: number;
  orphanedWorkersMarkedOffline: number;
}> {
  const now = new Date();
  let requeuedRuns = 0;
  let failedRuns = 0;
  let recoveredContinuations = 0;
  let orphanedWorkersMarkedOffline = 0;

  try {
    // 1. Mark stale workers offline
    const staleThreshold = new Date(now.getTime() - 120_000);
    const staleWorkers = await db
      .update(erenWorkerLeasesTable)
      .set({
        status: "offline",
        activeRunCount: 0,
        updatedAt: now,
      })
      .where(
        and(
          eq(erenWorkerLeasesTable.status, "active"),
          lt(erenWorkerLeasesTable.heartbeatAt, staleThreshold),
        ),
      )
      .returning();
    orphanedWorkersMarkedOffline = staleWorkers.length;

    // 2. Recover active runs whose worker process died (expired or cold-boot active leases)
    const sweepResult = await sweepExpiredDeepWorkLeases({
      now: new Date(now.getTime() + 10 * 365 * 24 * 60 * 60 * 1000),
    });
    requeuedRuns = sweepResult.requeuedRunIds.length;
    failedRuns = sweepResult.failedRunIds.length;

    // 3. Recover any 'completing' runs that crashed before writing outbox continuation
    const completingRuns = await db
      .select()
      .from(erenBackgroundRunsTable)
      .where(eq(erenBackgroundRunsTable.status, "completing"));

    for (const run of completingRuns) {
      const reportVersion = Math.max(1, run.reportVersion ?? 1);
      const idempotencyKey = buildContinuationIdempotencyKey(
        run.parentTaskId,
        run.id,
        reportVersion,
      );
      const existingCont = await db
        .select()
        .from(erenBackgroundContinuationsTable)
        .where(eq(erenBackgroundContinuationsTable.idempotencyKey, idempotencyKey));
      if (existingCont.length === 0) {
        await db
          .update(erenBackgroundRunsTable)
          .set({
            status: "queued",
            currentStage: "recovered_from_completing",
            leaseOwner: null,
            leaseGeneration: (run.leaseGeneration ?? 0) + 1,
            leaseExpiresAt: null,
            nextRetryAt: now,
            updatedAt: now,
          })
          .where(eq(erenBackgroundRunsTable.id, run.id));
        await appendDeepWorkEvent({
          runId: run.id,
          userId: run.userId,
          type: "startup_recovered",
          stage: "recovered_from_completing",
          message: "Recovered DeepWork run interrupted during completion phase.",
        }).catch(() => undefined);
        requeuedRuns += 1;
      }
    }

    // 4. Reset any 'claimed' continuations interrupted mid-dispatch back to 'pending'
    const contRec = await sweepStaleClaimedContinuations({
      now,
      claimTtlMs: 0,
    });
    recoveredContinuations = contRec.recoveredIds.length;

    logger.info(
      {
        requeuedRuns,
        failedRuns,
        recoveredContinuations,
        orphanedWorkersMarkedOffline,
      },
      "DeepWork startup recovery finished",
    );
  } catch (err) {
    logger.warn(
      {
        err,
        ...buildDeepWorkLogContext({}),
      },
      "DeepWork startup recovery encountered an error (non-fatal if migrations are pending)",
    );
  }

  return {
    requeuedRuns,
    failedRuns,
    recoveredContinuations,
    orphanedWorkersMarkedOffline,
  };
}
