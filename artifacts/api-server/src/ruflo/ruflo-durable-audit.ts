import { db, rufloToolExecutionAuditTable } from "@workspace/db";
import type { RufloToolAuditRecord } from "./ruflo-audit";

/**
 * Persists bounded tool lifecycle records. The in-memory log remains the
 * immediate read path; this sink is deliberately best-effort so a database
 * outage cannot grant, deny, or mutate tool authority.
 */
export async function persistRufloToolAudit(
  record: RufloToolAuditRecord,
): Promise<void> {
  await db.insert(rufloToolExecutionAuditTable).values({
    id: record.id,
    executionId: record.executionId,
    sessionId: record.sessionId,
    taskId: record.taskId,
    userId: record.userId,
    agentId: record.agentId,
    jobId: record.jobId,
    requestId: record.requestId,
    toolId: record.toolId,
    source: record.source,
    implementationKind: record.implementationKind,
    sourceRevision: record.sourceRevision,
    mcpServer: record.mcpServer,
    riskLevel: record.riskLevel,
    approvalStatus: record.approvalStatus,
    authorizationResult: record.authorizationResult,
    executionStatus: record.executionStatus,
    errorCategory: record.errorCategory,
    retryCount: record.retryCount,
    durationMs: record.durationMs,
    metadata: record.metadata ?? {},
    createdAt: new Date(record.timestamp),
  });
}
