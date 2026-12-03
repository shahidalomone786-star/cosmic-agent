import { randomUUID } from "node:crypto";
import {
  and,
  asc,
  db,
  eq,
  erenBackgroundArtifactsTable,
  erenBackgroundContinuationsTable,
  erenBackgroundRunsTable,
} from "@workspace/db";
import { logger } from "../../lib/logger";
import { appendDeepWorkEventTx, publishDeepWorkLiveEvent } from "./deepwork-progress";
import {
  buildDeepWorkReport,
  saveDeepWorkArtifactTx,
} from "./deepwork-report";
import {
  DeepWorkLeaseLostError,
  DeepWorkRunCancelledError,
  buildDeepWorkLogContext,
  isTerminalDeepWorkStatus,
  type DeepWorkArtifactRecord,
  type DeepWorkContinuationRecord,
  type DeepWorkFinding,
  type DeepWorkReport,
  type DeepWorkRunRecord,
  type DeepWorkSourceCitation,
} from "./deepwork-types";

export function buildContinuationIdempotencyKey(
  parentTaskId: string,
  runId: string,
  reportVersion: number,
): string {
  return `${parentTaskId}:${runId}:v${reportVersion}`;
}

export async function commitDeepWorkCompletionWithOutbox(input: {
  run: DeepWorkRunRecord;
  terminalStatus: "completed" | "partial" | "failed";
  summary: string;
  findings: DeepWorkFinding[];
  sources: DeepWorkSourceCitation[];
  workspaceLocations: string[];
  changedFiles: string[];
  confidenceLevel?: "high" | "medium" | "low";
  confidenceNotes?: string;
  knowledgeGaps?: string[];
  unresolvedErrors?: string[];
  recommendedNextSteps?: string[];
  expectedLeaseOwner?: string;
  expectedLeaseGeneration?: number;
}): Promise<{
  run: DeepWorkRunRecord;
  report: DeepWorkReport;
  continuation: DeepWorkContinuationRecord;
}> {
  const txOutcome = await db.transaction(async (tx) => {
    const [currentRaw] = await tx
      .select()
      .from(erenBackgroundRunsTable)
      .where(eq(erenBackgroundRunsTable.id, input.run.id))
      .for("update");

    if (!currentRaw) {
      throw new DeepWorkLeaseLostError(
        `DeepWork run '${input.run.id}' missing during completion commit.`,
      );
    }

    const current = currentRaw as unknown as DeepWorkRunRecord;

    if (current.status === "cancelled") {
      throw new DeepWorkRunCancelledError(
        `DeepWork run '${current.id}' was cancelled before completion could commit.`,
      );
    }

    if (isTerminalDeepWorkStatus(current.status)) {
      const existingContRows = await tx
        .select()
        .from(erenBackgroundContinuationsTable)
        .where(eq(erenBackgroundContinuationsTable.runId, current.id))
        .orderBy(asc(erenBackgroundContinuationsTable.createdAt));

      const existingReport =
        current.reportJson ??
        buildDeepWorkReport({
          run: current,
          reportVersion: Math.max(1, current.reportVersion ?? 1),
          status:
            current.status === "completed" ||
            current.status === "partial" ||
            current.status === "failed"
              ? current.status
              : "failed",
          summary: current.errorSummary ?? input.summary,
          findings: input.findings,
          sources: input.sources,
          workspaceLocations: input.workspaceLocations,
          changedFiles: input.changedFiles,
          artifacts: [],
        });

      return {
        run: current,
        report: existingReport,
        continuation: existingContRows[0] as unknown as DeepWorkContinuationRecord,
        event: null,
        idempotentReplay: true,
      };
    }

    if (input.expectedLeaseOwner !== undefined) {
      if (
        current.leaseOwner !== input.expectedLeaseOwner ||
        (typeof input.expectedLeaseGeneration === "number" &&
          (current.leaseGeneration ?? 0) !== input.expectedLeaseGeneration)
      ) {
        throw new DeepWorkLeaseLostError(
          `Stale worker '${input.expectedLeaseOwner}' (gen=${input.expectedLeaseGeneration ?? "?"}) attempted completion on run '${current.id}' owned by '${current.leaseOwner ?? "none"}' (gen=${current.leaseGeneration ?? 0}).`,
        );
      }
    }

    const mergedRun: DeepWorkRunRecord = {
      ...current,
      usageJson: input.run.usageJson ?? current.usageJson,
    };

    const nextReportVersion = (current.reportVersion ?? 0) + 1;
    const existingArtifacts = (await tx
      .select()
      .from(erenBackgroundArtifactsTable)
      .where(eq(erenBackgroundArtifactsTable.runId, current.id))
      .orderBy(asc(erenBackgroundArtifactsTable.createdAt))) as unknown as DeepWorkArtifactRecord[];

    const report = buildDeepWorkReport({
      run: mergedRun,
      reportVersion: nextReportVersion,
      status: input.terminalStatus,
      summary: input.summary,
      findings: input.findings,
      sources: input.sources,
      workspaceLocations: input.workspaceLocations,
      changedFiles: input.changedFiles,
      artifacts: existingArtifacts.map((a) => ({
        id: a.id,
        kind: a.kind,
        title: a.title,
        path: a.path,
      })),
      confidenceLevel: input.confidenceLevel,
      confidenceNotes: input.confidenceNotes,
      knowledgeGaps: input.knowledgeGaps,
      unresolvedErrors: input.unresolvedErrors,
      recommendedNextSteps: input.recommendedNextSteps,
    });

    const reportArtifact = await saveDeepWorkArtifactTx(tx, {
      runId: current.id,
      userId: current.userId,
      kind: "report",
      title: `DeepWork Report v${nextReportVersion}: ${current.objective.slice(0, 120)}`,
      mimeType: "application/json",
      contentText: JSON.stringify(report, null, 2),
      metadataJson: {
        reportVersion: nextReportVersion,
        status: input.terminalStatus,
        findingsCount: report.findings.length,
        sourcesCount: report.sources.length,
      },
      idempotencyKey: `report:${current.id}:v${nextReportVersion}`,
    });

    if (!report.artifacts.some((a) => a.id === reportArtifact.id)) {
      report.artifacts = [
        ...report.artifacts,
        {
          id: reportArtifact.id,
          kind: reportArtifact.kind,
          title: reportArtifact.title,
          path: reportArtifact.path,
        },
      ];
    }

    const idempotencyKey = buildContinuationIdempotencyKey(
      current.parentTaskId,
      current.id,
      nextReportVersion,
    );
    const now = new Date();

    const runWhereCond =
      input.expectedLeaseOwner !== undefined &&
      typeof input.expectedLeaseGeneration === "number"
        ? and(
            eq(erenBackgroundRunsTable.id, current.id),
            eq(erenBackgroundRunsTable.leaseOwner, input.expectedLeaseOwner),
            eq(
              erenBackgroundRunsTable.leaseGeneration,
              input.expectedLeaseGeneration,
            ),
          )
        : eq(erenBackgroundRunsTable.id, current.id);

    const [updatedRun] = await tx
      .update(erenBackgroundRunsTable)
      .set({
        status: input.terminalStatus,
        currentStage: input.terminalStatus,
        reportVersion: nextReportVersion,
        reportJson: report as unknown as Record<string, unknown>,
        usageJson: mergedRun.usageJson as unknown as Record<string, unknown>,
        errorSummary:
          input.terminalStatus === "failed"
            ? (input.unresolvedErrors?.[0] ?? input.summary.slice(0, 500))
            : null,
        leaseOwner: null,
        leaseGeneration: (current.leaseGeneration ?? 0) + 1,
        leaseExpiresAt: null,
        completedAt: now,
        updatedAt: now,
      })
      .where(runWhereCond)
      .returning();

    if (!updatedRun) {
      throw new DeepWorkLeaseLostError(
        `Fenced completion update lost race on run '${current.id}'.`,
      );
    }

    const continuationValues = {
      id: randomUUID(),
      runId: current.id,
      userId: current.userId,
      workspaceId: current.workspaceId,
      conversationId: current.conversationId,
      parentTaskId: current.parentTaskId,
      reportVersion: nextReportVersion,
      idempotencyKey,
      status: "pending" as const,
      resumedSessionId: null,
      claimOwner: null,
      claimedAt: null,
      nextAttemptAt: now,
      attempts: 0,
      lastError: null,
      payloadJson: {
        runId: current.id,
        objective: current.objective,
        terminalStatus: input.terminalStatus,
        reportVersion: nextReportVersion,
      },
      dispatchedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    await tx
      .insert(erenBackgroundContinuationsTable)
      .values(continuationValues)
      .onConflictDoNothing();

    const contRows = await tx
      .select()
      .from(erenBackgroundContinuationsTable)
      .where(eq(erenBackgroundContinuationsTable.idempotencyKey, idempotencyKey));

    const terminalEvent = await appendDeepWorkEventTx(tx, {
      runId: current.id,
      userId: current.userId,
      type:
        input.terminalStatus === "failed"
          ? "deepwork_failed"
          : input.terminalStatus === "partial"
            ? "deepwork_partial_completed"
            : "deepwork_completed",
      stage: input.terminalStatus,
      message: `DeepWork finalized with status='${input.terminalStatus}' (report v${nextReportVersion}, ${report.findings.length} findings, ${report.sources.length} sources). Outbox continuation queued.`,
      payload: {
        reportVersion: nextReportVersion,
        continuationId: contRows[0]?.id,
        findingsCount: report.findings.length,
        sourcesCount: report.sources.length,
      },
    });

    return {
      run: updatedRun as unknown as DeepWorkRunRecord,
      report,
      continuation: contRows[0] as unknown as DeepWorkContinuationRecord,
      event: terminalEvent,
      idempotentReplay: false,
    };
  });

  if (txOutcome.event) {
    publishDeepWorkLiveEvent(
      txOutcome.event,
      input.terminalStatus === "failed" ? "failed" : "completed",
    );
    logger.info(
      {
        ...buildDeepWorkLogContext({
          userId: txOutcome.run.userId,
          projectId: txOutcome.run.workspaceId,
          backgroundTaskId: txOutcome.run.id,
          parentTaskId: txOutcome.run.parentTaskId,
          workerId: input.expectedLeaseOwner,
          leaseGeneration: input.expectedLeaseGeneration,
          eventId: txOutcome.event.id,
          continuationId: txOutcome.continuation?.id,
        }),
        terminal_status: input.terminalStatus,
        report_version: txOutcome.report.reportVersion,
      },
      "DeepWork completion, report artifact, terminal event, and outbox continuation committed atomically",
    );
  }

  return {
    run: txOutcome.run,
    report: txOutcome.report,
    continuation: txOutcome.continuation,
  };
}
