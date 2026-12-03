import { randomUUID } from "node:crypto";
import {
  and,
  asc,
  db,
  desc,
  eq,
  erenBackgroundEventsTable,
  gt,
} from "@workspace/db";
import { logger } from "../../lib/logger";
import { redactSecrets, redactSecretsInObject } from "../../lib/redact-secrets";
import { rufloLiveEventHub, type RufloLiveStatus } from "../../ruflo/ruflo-live-events";
import { buildDeepWorkLogContext, type DeepWorkEventRecord } from "./deepwork-types";

export function deepworkStreamKey(runId: string): string {
  return `deepwork:${runId}`;
}

export function publishDeepWorkLiveEvent(
  record: DeepWorkEventRecord,
  liveStatus?: RufloLiveStatus,
): void {
  try {
    rufloLiveEventHub.publish(
      deepworkStreamKey(record.runId),
      record.type === "deepwork_completed"
        ? "task_completed"
        : record.type === "deepwork_failed"
          ? "task_failed"
          : record.type === "approval_requested"
            ? "approval_requested"
            : "task_running",
      liveStatus ?? "running",
      {
        deepworkEvent: record,
      },
      record.runId,
    );
  } catch (err) {
    logger.warn(
      {
        err,
        ...buildDeepWorkLogContext({
          userId: record.userId,
          backgroundTaskId: record.runId,
          eventId: record.id,
        }),
      },
      "DeepWork live SSE hub publish failed non-fatally after DB commit",
    );
  }
}

export async function appendDeepWorkEventTx(
  tx: any,
  input: {
    runId: string;
    userId: string;
    type: string;
    stage?: string | null;
    message: string;
    payload?: Record<string, unknown>;
  },
): Promise<DeepWorkEventRecord> {
  const sanitizedMessage = redactSecrets(input.message).slice(0, 1_000);
  const sanitizedPayload = redactSecretsInObject(input.payload ?? {}) as Record<
    string,
    unknown
  >;

  const existing = await tx
    .select()
    .from(erenBackgroundEventsTable)
    .where(eq(erenBackgroundEventsTable.runId, input.runId))
    .orderBy(desc(erenBackgroundEventsTable.sequence));
  const nextSeq = ((existing[0]?.sequence as number | undefined) ?? 0) + 1;

  const [row] = await tx
    .insert(erenBackgroundEventsTable)
    .values({
      id: randomUUID(),
      runId: input.runId,
      userId: input.userId,
      sequence: nextSeq,
      type: input.type,
      stage: input.stage ?? null,
      message: sanitizedMessage,
      payloadJson: sanitizedPayload,
      createdAt: new Date(),
    })
    .returning();

  return row as unknown as DeepWorkEventRecord;
}

export async function appendDeepWorkEvent(input: {
  runId: string;
  userId: string;
  type: string;
  stage?: string | null;
  message: string;
  payload?: Record<string, unknown>;
  liveStatus?: RufloLiveStatus;
}): Promise<DeepWorkEventRecord> {
  let created: DeepWorkEventRecord | null = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      created = await db.transaction(async (tx) =>
        appendDeepWorkEventTx(tx, input),
      );
      break;
    } catch (err: any) {
      const isUniqueConflict =
        err?.code === "23505" ||
        String(err?.message ?? "").includes("eren_background_events_run_seq_unique");
      if (!isUniqueConflict || attempt === 4) {
        throw err;
      }
    }
  }

  const record = created!;
  publishDeepWorkLiveEvent(record, input.liveStatus);
  return record;
}

export async function listDeepWorkEvents(
  runId: string,
  afterSequence?: number,
): Promise<DeepWorkEventRecord[]> {
  const cond =
    typeof afterSequence === "number" && Number.isFinite(afterSequence)
      ? and(
          eq(erenBackgroundEventsTable.runId, runId),
          gt(erenBackgroundEventsTable.sequence, afterSequence),
        )
      : eq(erenBackgroundEventsTable.runId, runId);

  const rows = await db
    .select()
    .from(erenBackgroundEventsTable)
    .where(cond)
    .orderBy(asc(erenBackgroundEventsTable.sequence));
  return rows as unknown as DeepWorkEventRecord[];
}

export function subscribeDeepWorkEvents(
  runId: string,
  onEvent: (event: DeepWorkEventRecord) => void,
  snapshot: Record<string, unknown> = {},
): { unsubscribe: () => void } {
  const sub = rufloLiveEventHub.subscribe(
    deepworkStreamKey(runId),
    undefined,
    { runId, ...snapshot },
    (liveEvent) => {
      const candidate = (liveEvent.payload as { deepworkEvent?: DeepWorkEventRecord })
        ?.deepworkEvent;
      if (candidate) {
        onEvent(candidate);
      }
    },
  );
  return { unsubscribe: sub.unsubscribe };
}
