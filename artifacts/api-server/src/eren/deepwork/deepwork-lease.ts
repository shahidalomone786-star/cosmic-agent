import {
  and,
  asc,
  db,
  eq,
  erenBackgroundRunsTable,
  erenWorkerLeasesTable,
  inArray,
  isNull,
  lt,
  lte,
  or,
} from "@workspace/db";
import { logger } from "../../lib/logger";
import { commitDeepWorkCompletionWithOutbox } from "./deepwork-completion";
import {
  appendDeepWorkEventTx,
  publishDeepWorkLiveEvent,
} from "./deepwork-progress";
import { getDeepWorkPriorityRank } from "./deepwork-queue";
import {
  DEEPWORK_DEFAULT_LEASE_TTL_MS,
  buildDeepWorkLogContext,
  type DeepWorkEventRecord,
  type DeepWorkRunRecord,
} from "./deepwork-types";

export async function registerDeepWorkWorker(input: {
  workerId: string;
  maxConcurrency: number;
  metadata?: Record<string, unknown>;
}): Promise<void> {
  const now = new Date();
  await db
    .insert(erenWorkerLeasesTable)
    .values({
      workerId: input.workerId,
      workerKind: "deepwork",
      status: "active",
      activeRunCount: 0,
      maxConcurrency: input.maxConcurrency,
      heartbeatAt: now,
      metadataJson: input.metadata ?? {},
      startedAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: erenWorkerLeasesTable.workerId,
      set: {
        status: "active",
        maxConcurrency: input.maxConcurrency,
        heartbeatAt: now,
        metadataJson: input.metadata ?? {},
        updatedAt: now,
      },
    });
}

export async function heartbeatDeepWorkWorker(input: {
  workerId: string;
  activeRunCount: number;
  status?: "active" | "draining" | "offline";
}): Promise<void> {
  const now = new Date();
  await db
    .update(erenWorkerLeasesTable)
    .set({
      activeRunCount: input.activeRunCount,
      ...(input.status ? { status: input.status } : {}),
      heartbeatAt: now,
      updatedAt: now,
    })
    .where(eq(erenWorkerLeasesTable.workerId, input.workerId));
}

export async function claimNextDeepWorkRun(input: {
  workerId: string;
  leaseTtlMs?: number;
}): Promise<DeepWorkRunRecord | null> {
  const now = new Date();
  const ttl = Math.max(5_000, input.leaseTtlMs ?? DEEPWORK_DEFAULT_LEASE_TTL_MS);
  const leaseExpiresAt = new Date(now.getTime() + ttl);

  const claimed = await db.transaction(async (tx) => {
    const candidates = await tx
      .select()
      .from(erenBackgroundRunsTable)
      .where(
        and(
          eq(erenBackgroundRunsTable.status, "queued"),
          or(
            isNull(erenBackgroundRunsTable.nextRetryAt),
            lte(erenBackgroundRunsTable.nextRetryAt, now),
          ),
          or(
            isNull(erenBackgroundRunsTable.leaseExpiresAt),
            lt(erenBackgroundRunsTable.leaseExpiresAt, now),
          ),
        ),
      )
      .orderBy(asc(erenBackgroundRunsTable.createdAt))
      .for("update", { skipLocked: true });

    const eligible = candidates
      .filter((row) => (row.attemptCount ?? 0) <= (row.maxRetries ?? 3))
      .sort((a, b) => {
        const pr =
          getDeepWorkPriorityRank(a.priority) - getDeepWorkPriorityRank(b.priority);
        if (pr !== 0) return pr;
        return (
          new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
        );
      });

    for (const candidate of eligible) {
      const nextGeneration = (candidate.leaseGeneration ?? 0) + 1;
      const updatedRows = await tx
        .update(erenBackgroundRunsTable)
        .set({
          status: "running",
          currentStage:
            candidate.lastCheckpointSeq > 0
              ? "resuming_from_checkpoint"
              : "initializing",
          workerId: input.workerId,
          leaseOwner: input.workerId,
          leaseGeneration: nextGeneration,
          leaseExpiresAt,
          heartbeatAt: now,
          attemptCount: (candidate.attemptCount ?? 0) + 1,
          nextRetryAt: null,
          startedAt: candidate.startedAt ?? now,
          updatedAt: now,
        })
        .where(
          and(
            eq(erenBackgroundRunsTable.id, candidate.id),
            eq(erenBackgroundRunsTable.status, "queued"),
            eq(
              erenBackgroundRunsTable.leaseGeneration,
              candidate.leaseGeneration ?? 0,
            ),
          ),
        )
        .returning();

      if (updatedRows[0]) {
        return updatedRows[0] as unknown as DeepWorkRunRecord;
      }
    }

    return null;
  });

  if (claimed) {
    logger.info(
      buildDeepWorkLogContext({
        userId: claimed.userId,
        projectId: claimed.workspaceId,
        backgroundTaskId: claimed.id,
        parentTaskId: claimed.parentTaskId,
        workerId: input.workerId,
        leaseGeneration: claimed.leaseGeneration,
      }),
      "DeepWork worker claimed run",
    );
  }

  return claimed;
}

export async function claimDeepWorkRunById(input: {
  runId: string;
  workerId: string;
  leaseTtlMs?: number;
}): Promise<DeepWorkRunRecord | null> {
  const now = new Date();
  const ttl = Math.max(5_000, input.leaseTtlMs ?? DEEPWORK_DEFAULT_LEASE_TTL_MS);
  const leaseExpiresAt = new Date(now.getTime() + ttl);

  const claimed = await db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(erenBackgroundRunsTable)
      .where(eq(erenBackgroundRunsTable.id, input.runId))
      .for("update");

    if (!existing || existing.status !== "queued") {
      return null;
    }
    if ((existing.attemptCount ?? 0) > (existing.maxRetries ?? 3)) {
      return null;
    }

    const nextGeneration = (existing.leaseGeneration ?? 0) + 1;
    const updatedRows = await tx
      .update(erenBackgroundRunsTable)
      .set({
        status: "running",
        currentStage:
          existing.lastCheckpointSeq > 0
            ? "resuming_from_checkpoint"
            : "initializing",
        workerId: input.workerId,
        leaseOwner: input.workerId,
        leaseGeneration: nextGeneration,
        leaseExpiresAt,
        heartbeatAt: now,
        attemptCount: (existing.attemptCount ?? 0) + 1,
        nextRetryAt: null,
        startedAt: existing.startedAt ?? now,
        updatedAt: now,
      })
      .where(
        and(
          eq(erenBackgroundRunsTable.id, input.runId),
          eq(erenBackgroundRunsTable.status, "queued"),
          eq(
            erenBackgroundRunsTable.leaseGeneration,
            existing.leaseGeneration ?? 0,
          ),
        ),
      )
      .returning();

    return (updatedRows[0] as unknown as DeepWorkRunRecord) ?? null;
  });

  if (claimed) {
    logger.info(
      buildDeepWorkLogContext({
        userId: claimed.userId,
        projectId: claimed.workspaceId,
        backgroundTaskId: claimed.id,
        parentTaskId: claimed.parentTaskId,
        workerId: input.workerId,
        leaseGeneration: claimed.leaseGeneration,
      }),
      "DeepWork worker claimed run by id",
    );
  }

  return claimed;
}

export async function renewDeepWorkRunLease(input: {
  runId: string;
  workerId: string;
  leaseGeneration: number;
  leaseTtlMs?: number;
}): Promise<boolean> {
  const now = new Date();
  const ttl = Math.max(5_000, input.leaseTtlMs ?? DEEPWORK_DEFAULT_LEASE_TTL_MS);
  const leaseExpiresAt = new Date(now.getTime() + ttl);
  const updated = await db
    .update(erenBackgroundRunsTable)
    .set({
      leaseExpiresAt,
      heartbeatAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(erenBackgroundRunsTable.id, input.runId),
        eq(erenBackgroundRunsTable.leaseOwner, input.workerId),
        eq(erenBackgroundRunsTable.leaseGeneration, input.leaseGeneration),
        eq(erenBackgroundRunsTable.status, "running"),
      ),
    )
    .returning();
  return updated.length > 0;
}

export async function releaseDeepWorkRunLease(
  runId: string,
  workerId: string,
  leaseGeneration?: number,
): Promise<void> {
  const cond =
    typeof leaseGeneration === "number"
      ? and(
          eq(erenBackgroundRunsTable.id, runId),
          eq(erenBackgroundRunsTable.leaseOwner, workerId),
          eq(erenBackgroundRunsTable.leaseGeneration, leaseGeneration),
        )
      : and(
          eq(erenBackgroundRunsTable.id, runId),
          eq(erenBackgroundRunsTable.leaseOwner, workerId),
        );

  await db
    .update(erenBackgroundRunsTable)
    .set({
      leaseOwner: null,
      leaseExpiresAt: null,
      updatedAt: new Date(),
    })
    .where(cond);
}

export async function sweepExpiredDeepWorkLeases(input?: {
  now?: Date;
}): Promise<{
  requeuedRunIds: string[];
  failedRunIds: string[];
}> {
  const now = input?.now ?? new Date();
  const expired = await db
    .select()
    .from(erenBackgroundRunsTable)
    .where(
      and(
        inArray(erenBackgroundRunsTable.status, ["running", "completing"]),
        lt(erenBackgroundRunsTable.leaseExpiresAt, now),
      ),
    );

  const requeuedRunIds: string[] = [];
  const failedRunIds: string[] = [];

  for (const cand of expired) {
    const txOutcome = await db.transaction(async (tx) => {
      const [run] = await tx
        .select()
        .from(erenBackgroundRunsTable)
        .where(eq(erenBackgroundRunsTable.id, cand.id))
        .for("update");

      if (
        !run ||
        (run.status !== "running" && run.status !== "completing") ||
        !run.leaseExpiresAt ||
        new Date(run.leaseExpiresAt).getTime() >= now.getTime()
      ) {
        return { action: "skip" as const };
      }

      const attemptCount = run.attemptCount ?? 0;
      const maxRetries = run.maxRetries ?? 3;
      const nextGeneration = (run.leaseGeneration ?? 0) + 1;

      if (attemptCount <= maxRetries) {
        await tx
          .update(erenBackgroundRunsTable)
          .set({
            status: "queued",
            currentStage: "recovered_from_expired_lease",
            leaseOwner: null,
            leaseGeneration: nextGeneration,
            leaseExpiresAt: null,
            nextRetryAt: now,
            updatedAt: now,
          })
          .where(
            and(
              eq(erenBackgroundRunsTable.id, run.id),
              eq(erenBackgroundRunsTable.leaseGeneration, run.leaseGeneration ?? 0),
            ),
          );

        const event = await appendDeepWorkEventTx(tx, {
          runId: run.id,
          userId: run.userId,
          type: "lease_recovered",
          stage: "recovered_from_expired_lease",
          message: `Worker lease expired; re-queued run from checkpoint ${run.lastCheckpointSeq}.`,
          payload: {
            previousWorkerId: run.workerId,
            previousLeaseGeneration: run.leaseGeneration ?? 0,
            newLeaseGeneration: nextGeneration,
            lastCheckpointSeq: run.lastCheckpointSeq,
          },
        });

        return {
          action: "requeued" as const,
          run: run as unknown as DeepWorkRunRecord,
          event,
          newGeneration: nextGeneration,
        };
      }

      return {
        action: "exhausted" as const,
        run: run as unknown as DeepWorkRunRecord,
      };
    });

    if (txOutcome.action === "requeued") {
      publishDeepWorkLiveEvent(txOutcome.event, "queued");
      logger.warn(
        buildDeepWorkLogContext({
          userId: txOutcome.run.userId,
          projectId: txOutcome.run.workspaceId,
          backgroundTaskId: txOutcome.run.id,
          parentTaskId: txOutcome.run.parentTaskId,
          workerId: txOutcome.run.workerId,
          leaseGeneration: txOutcome.newGeneration,
          eventId: txOutcome.event.id,
        }),
        "Swept expired DeepWork lease and re-queued run",
      );
      requeuedRunIds.push(cand.id);
    } else if (txOutcome.action === "exhausted") {
      await commitDeepWorkCompletionWithOutbox({
        run: txOutcome.run,
        terminalStatus: "failed",
        summary: "Exceeded maximum worker lease recovery retries.",
        findings: [],
        sources: [],
        workspaceLocations: [],
        changedFiles: [],
        unresolvedErrors: ["Exceeded maximum worker lease recovery retries."],
        recommendedNextSteps: [
          "Inspect worker logs for repeated crashes and retry the task cleanly.",
        ],
        expectedLeaseOwner: txOutcome.run.leaseOwner ?? undefined,
        expectedLeaseGeneration: txOutcome.run.leaseGeneration,
      }).catch((err) => {
        logger.error(
          {
            err,
            ...buildDeepWorkLogContext({
              userId: txOutcome.run.userId,
              backgroundTaskId: txOutcome.run.id,
            }),
          },
          "Failed to commit lease-exhausted failure with outbox",
        );
      });
      failedRunIds.push(cand.id);
    }
  }

  return { requeuedRunIds, failedRunIds };
}
