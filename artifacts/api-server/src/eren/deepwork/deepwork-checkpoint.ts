import { createHash, randomUUID } from "node:crypto";
import {
  and,
  asc,
  db,
  desc,
  eq,
  erenBackgroundCheckpointsTable,
  erenBackgroundRunsTable,
} from "@workspace/db";
import { logger } from "../../lib/logger";
import { redactSecretsInObject } from "../../lib/redact-secrets";
import {
  DeepWorkLeaseLostError,
  DeepWorkRunCancelledError,
  buildDeepWorkLogContext,
  type DeepWorkCheckpointPayload,
  type DeepWorkCheckpointRecord,
} from "./deepwork-types";

export function computeCheckpointPayloadSha256(
  state: DeepWorkCheckpointPayload | Record<string, unknown>,
): string {
  return createHash("sha256").update(JSON.stringify(state)).digest("hex");
}

export function isValidCheckpointPayload(
  payload: unknown,
): payload is DeepWorkCheckpointPayload {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return false;
  }
  const rec = payload as Record<string, unknown>;
  return (
    typeof rec.stage === "string" &&
    typeof rec.turn === "number" &&
    Number.isFinite(rec.turn) &&
    rec.turn >= 0 &&
    typeof rec.stepsCompleted === "number" &&
    Number.isFinite(rec.stepsCompleted) &&
    rec.stepsCompleted >= 0 &&
    Array.isArray(rec.contents) &&
    Array.isArray(rec.findingsDraft) &&
    Array.isArray(rec.sourcesDraft) &&
    Array.isArray(rec.workspaceLocations) &&
    Array.isArray(rec.changedFiles) &&
    Array.isArray(rec.unresolvedErrors)
  );
}

export async function saveDeepWorkCheckpoint(input: {
  runId: string;
  userId: string;
  stage: string;
  state: DeepWorkCheckpointPayload;
  summary: string;
  expectedLeaseOwner?: string;
  expectedLeaseGeneration?: number;
  allowWhenPausedOrCancelled?: boolean;
}): Promise<DeepWorkCheckpointRecord> {
  const sanitizedState = redactSecretsInObject(
    input.state,
  ) as unknown as DeepWorkCheckpointPayload;
  const payloadSha256 = computeCheckpointPayloadSha256(sanitizedState);
  const now = new Date();

  const created = await db.transaction(async (tx) => {
    const [run] = await tx
      .select()
      .from(erenBackgroundRunsTable)
      .where(eq(erenBackgroundRunsTable.id, input.runId))
      .for("update");

    if (!run) {
      throw new DeepWorkLeaseLostError(
        `DeepWork run '${input.runId}' no longer exists.`,
      );
    }
    if (run.status === "cancelled" && !input.allowWhenPausedOrCancelled) {
      throw new DeepWorkRunCancelledError();
    }
    if (input.expectedLeaseOwner !== undefined) {
      if (
        run.leaseOwner !== input.expectedLeaseOwner ||
        (typeof input.expectedLeaseGeneration === "number" &&
          (run.leaseGeneration ?? 0) !== input.expectedLeaseGeneration)
      ) {
        throw new DeepWorkLeaseLostError(
          `Stale worker '${input.expectedLeaseOwner}' (gen=${input.expectedLeaseGeneration ?? "?"}) attempted checkpoint on run '${input.runId}' owned by '${run.leaseOwner ?? "none"}' (gen=${run.leaseGeneration ?? 0}).`,
        );
      }
      if (!input.allowWhenPausedOrCancelled && run.status !== "running") {
        throw new DeepWorkLeaseLostError(
          `Cannot save checkpoint while run '${input.runId}' is in status '${run.status}'.`,
        );
      }
    }

    const existing = await tx
      .select()
      .from(erenBackgroundCheckpointsTable)
      .where(eq(erenBackgroundCheckpointsTable.runId, input.runId))
      .orderBy(desc(erenBackgroundCheckpointsTable.sequence));

    const maxExistingSeq = (existing[0]?.sequence as number | undefined) ?? 0;
    const nextSequence = Math.max(run.lastCheckpointSeq ?? 0, maxExistingSeq) + 1;

    const [inserted] = await tx
      .insert(erenBackgroundCheckpointsTable)
      .values({
        id: randomUUID(),
        runId: input.runId,
        userId: input.userId,
        sequence: nextSequence,
        stage: input.stage,
        stateJson: sanitizedState as unknown as Record<string, unknown>,
        summary: input.summary.slice(0, 600),
        payloadSha256,
        createdAt: now,
      })
      .returning();

    const runUpdateCond =
      input.expectedLeaseOwner !== undefined &&
      typeof input.expectedLeaseGeneration === "number"
        ? and(
            eq(erenBackgroundRunsTable.id, input.runId),
            eq(erenBackgroundRunsTable.leaseOwner, input.expectedLeaseOwner),
            eq(
              erenBackgroundRunsTable.leaseGeneration,
              input.expectedLeaseGeneration,
            ),
          )
        : eq(erenBackgroundRunsTable.id, input.runId);

    const updatedRun = await tx
      .update(erenBackgroundRunsTable)
      .set({
        lastCheckpointSeq: nextSequence,
        currentStage: input.stage,
        updatedAt: now,
      })
      .where(runUpdateCond)
      .returning();

    if (updatedRun.length === 0) {
      throw new DeepWorkLeaseLostError(
        `Failed fenced checkpoint pointer update on run '${input.runId}'.`,
      );
    }

    return inserted as unknown as DeepWorkCheckpointRecord;
  });

  logger.debug(
    {
      ...buildDeepWorkLogContext({
        userId: input.userId,
        backgroundTaskId: input.runId,
        workerId: input.expectedLeaseOwner,
        leaseGeneration: input.expectedLeaseGeneration,
      }),
      checkpoint_seq: created.sequence,
      stage: created.stage,
    },
    "DeepWork checkpoint committed",
  );

  return created;
}

export async function getLatestDeepWorkCheckpoint(
  runId: string,
): Promise<DeepWorkCheckpointRecord | null> {
  const rows = await db
    .select()
    .from(erenBackgroundCheckpointsTable)
    .where(eq(erenBackgroundCheckpointsTable.runId, runId))
    .orderBy(desc(erenBackgroundCheckpointsTable.sequence));

  for (const row of rows) {
    const cp = row as unknown as DeepWorkCheckpointRecord;
    if (!isValidCheckpointPayload(cp.stateJson)) {
      logger.warn(
        {
          ...buildDeepWorkLogContext({
            userId: cp.userId,
            backgroundTaskId: runId,
          }),
          checkpoint_id: cp.id,
          checkpoint_seq: cp.sequence,
        },
        "DeepWork checkpoint failed structural validation; falling back to previous valid checkpoint",
      );
      continue;
    }
    if (
      cp.payloadSha256 &&
      computeCheckpointPayloadSha256(cp.stateJson) !== cp.payloadSha256
    ) {
      logger.warn(
        {
          ...buildDeepWorkLogContext({
            userId: cp.userId,
            backgroundTaskId: runId,
          }),
          checkpoint_id: cp.id,
          checkpoint_seq: cp.sequence,
        },
        "DeepWork checkpoint failed SHA-256 integrity check; falling back to previous valid checkpoint",
      );
      continue;
    }
    return cp;
  }

  return null;
}

export async function listDeepWorkCheckpoints(
  runId: string,
): Promise<DeepWorkCheckpointRecord[]> {
  const rows = await db
    .select()
    .from(erenBackgroundCheckpointsTable)
    .where(eq(erenBackgroundCheckpointsTable.runId, runId))
    .orderBy(asc(erenBackgroundCheckpointsTable.sequence));
  return rows as unknown as DeepWorkCheckpointRecord[];
}
