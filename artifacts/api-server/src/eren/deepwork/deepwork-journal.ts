import { randomUUID } from "node:crypto";
import {
  and,
  asc,
  db,
  eq,
  erenBackgroundStepsTable,
  ne,
} from "@workspace/db";
import { redactSecretsInObject } from "../../lib/redact-secrets";
import type { DeepWorkStepRecord } from "./deepwork-types";

export async function beginDeepWorkStep(input: {
  runId: string;
  userId: string;
  stepKey: string;
  sequence: number;
  title: string;
  stepKind: string;
  toolName?: string | null;
  idempotencyKey: string;
  inputSummary?: Record<string, unknown>;
}): Promise<{
  decision: "proceed" | "already_completed";
  step: DeepWorkStepRecord;
}> {
  const sanitizedInput = redactSecretsInObject(input.inputSummary ?? {}) as Record<
    string,
    unknown
  >;

  return db.transaction(async (tx) => {
    const now = new Date();
    await tx
      .insert(erenBackgroundStepsTable)
      .values({
        id: randomUUID(),
        runId: input.runId,
        userId: input.userId,
        stepKey: input.stepKey,
        sequence: input.sequence,
        title: input.title,
        stepKind: input.stepKind,
        toolName: input.toolName ?? null,
        idempotencyKey: input.idempotencyKey,
        status: "running",
        attemptCount: 1,
        inputSummary: sanitizedInput,
        outputSummary: null,
        error: null,
        startedAt: now,
        completedAt: null,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing();

    const existingRows = await tx
      .select()
      .from(erenBackgroundStepsTable)
      .where(
        and(
          eq(erenBackgroundStepsTable.runId, input.runId),
          eq(erenBackgroundStepsTable.stepKey, input.stepKey),
        ),
      );
    const existing = existingRows[0];

    if (existing && existing.status === "completed") {
      return {
        decision: "already_completed" as const,
        step: existing as unknown as DeepWorkStepRecord,
      };
    }

    if (existing && existing.status !== "running") {
      const [updated] = await tx
        .update(erenBackgroundStepsTable)
        .set({
          status: "running",
          attemptCount: (existing.attemptCount ?? 0) + 1,
          updatedAt: now,
        })
        .where(
          and(
            eq(erenBackgroundStepsTable.id, existing.id),
            ne(erenBackgroundStepsTable.status, "completed"),
          ),
        )
        .returning();
      return {
        decision: "proceed" as const,
        step: (updated ?? existing) as unknown as DeepWorkStepRecord,
      };
    }

    return {
      decision: "proceed" as const,
      step: existing as unknown as DeepWorkStepRecord,
    };
  });
}

export async function completeDeepWorkStep(input: {
  runId: string;
  stepKey: string;
  outputSummary?: Record<string, unknown> | null;
}): Promise<void> {
  const sanitizedOutput = input.outputSummary
    ? (redactSecretsInObject(input.outputSummary) as Record<string, unknown>)
    : null;
  const now = new Date();
  await db
    .update(erenBackgroundStepsTable)
    .set({
      status: "completed",
      outputSummary: sanitizedOutput,
      error: null,
      completedAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(erenBackgroundStepsTable.runId, input.runId),
        eq(erenBackgroundStepsTable.stepKey, input.stepKey),
        ne(erenBackgroundStepsTable.status, "completed"),
      ),
    );
}

export async function failDeepWorkStep(input: {
  runId: string;
  stepKey: string;
  error: string;
  status?: "failed" | "blocked";
}): Promise<void> {
  const now = new Date();
  await db
    .update(erenBackgroundStepsTable)
    .set({
      status: input.status ?? "failed",
      error: input.error.slice(0, 2_000),
      completedAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(erenBackgroundStepsTable.runId, input.runId),
        eq(erenBackgroundStepsTable.stepKey, input.stepKey),
        ne(erenBackgroundStepsTable.status, "completed"),
      ),
    );
}

export async function listDeepWorkSteps(runId: string): Promise<DeepWorkStepRecord[]> {
  const rows = await db
    .select()
    .from(erenBackgroundStepsTable)
    .where(eq(erenBackgroundStepsTable.runId, runId))
    .orderBy(asc(erenBackgroundStepsTable.sequence));
  return rows as unknown as DeepWorkStepRecord[];
}
