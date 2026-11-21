import { randomUUID } from "node:crypto";
import { redactSecrets } from "../lib/redact-secrets";
import type { RufloRiskLevel, RufloToolSource } from "./ruflo-tool-registry";
import type {
  RufloToolErrorCategory,
  RufloToolAuditMetadata,
} from "./ruflo-tool-contract";

export type RufloToolAuditRecord = {
  id: string;
  executionId: string;
  sessionId: string;
  taskId?: string;
  userId: string;
  agentId?: string;
  jobId?: string;
  requestId?: string;
  toolId: string;
  source: RufloToolSource;
  implementationKind?: string;
  sourceRevision?: string;
  mcpServer?: string;
  timestamp: string;
  riskLevel: RufloRiskLevel;
  approvalStatus: "not_required" | "required" | "approved" | "rejected";
  authorizationResult: RufloToolAuditMetadata["authorizationResult"];
  executionStatus:
    | "authorized"
    | "started"
    | "completed"
    | "failed"
    | "rejected"
    | "cancelled";
  durationMs?: number;
  errorCategory?: RufloToolErrorCategory;
  retryCount: number;
  metadata?: Record<string, unknown>;
};

const MAX_RECORDS = 2_000;
export type RufloToolAuditSink = (
  record: RufloToolAuditRecord,
) => Promise<void> | void;

export class RufloToolAuditLog {
  private readonly records: RufloToolAuditRecord[] = [];
  private readonly pendingWrites = new Set<Promise<void>>();
  private readonly durableRecordIds = new Set<string>();
  private durableSink?: RufloToolAuditSink;

  setDurableSink(sink: RufloToolAuditSink | undefined): void {
    this.durableSink = sink;
  }

  record(
    record: Omit<
      RufloToolAuditRecord,
      "id" | "timestamp" | "executionId" | "retryCount" | "authorizationResult"
    > & {
      timestamp?: string;
      executionId?: string;
      retryCount?: number;
      authorizationResult?: RufloToolAuditMetadata["authorizationResult"];
    },
  ): RufloToolAuditRecord {
    const safe: RufloToolAuditRecord = {
      ...record,
      id: randomUUID(),
      executionId: record.executionId ?? randomUUID(),
      timestamp: record.timestamp ?? new Date().toISOString(),
      sessionId: record.sessionId.slice(0, 120),
      taskId: record.taskId?.slice(0, 120),
      userId: record.userId.slice(0, 200),
      agentId: record.agentId?.slice(0, 120),
      jobId: record.jobId?.slice(0, 120),
      requestId: record.requestId?.slice(0, 120),
      toolId: record.toolId.slice(0, 160),
      mcpServer: record.mcpServer?.slice(0, 120),
      implementationKind: record.implementationKind?.slice(0, 40),
      sourceRevision: record.sourceRevision?.slice(0, 80),
      authorizationResult:
        record.authorizationResult ??
        (record.approvalStatus === "rejected"
          ? "denied"
          : record.approvalStatus === "approved"
            ? "allowed"
            : "not_checked"),
      errorCategory: record.errorCategory,
      retryCount: Math.max(0, Math.floor(record.retryCount ?? 0)),
      metadata: record.metadata
        ? sanitizeAuditMetadata(record.metadata)
        : undefined,
    };
    this.records.push(safe);
    if (this.records.length > MAX_RECORDS)
      this.records.splice(0, this.records.length - MAX_RECORDS);
    if (this.durableSink) {
      const pending = Promise.resolve(this.durableSink(safe))
        .then(() => {
          this.durableRecordIds.add(safe.id);
        })
        .catch(() => undefined)
        .finally(() => {
          this.pendingWrites.delete(pending);
        });
      this.pendingWrites.add(pending);
    }
    return { ...safe };
  }

  async flush(): Promise<void> {
    await Promise.all([...this.pendingWrites]);
  }

  /**
   * A record is durable only after the configured sink resolves successfully.
   * This is intentionally separate from the in-memory list so callers cannot
   * promote an attempted write into live evidence.
   */
  isDurablyRecorded(recordId: string): boolean {
    return this.durableRecordIds.has(recordId);
  }

  listDurable(
    filter: { sessionId?: string; userId?: string } = {},
  ): RufloToolAuditRecord[] {
    return this.list(filter).filter((record) =>
      this.durableRecordIds.has(record.id),
    );
  }

  list(
    filter: { sessionId?: string; userId?: string } = {},
  ): RufloToolAuditRecord[] {
    return this.records
      .filter(
        (record) =>
          (!filter.sessionId || record.sessionId === filter.sessionId) &&
          (!filter.userId || record.userId === filter.userId),
      )
      .map((record) => ({ ...record }));
  }
}

export const rufloToolAuditLog = new RufloToolAuditLog();

function sanitizeAuditMetadata(
  metadata: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(metadata).slice(0, 24)) {
    if (/token|secret|password|credential|authorization|cookie|key/i.test(key))
      continue;
    if (typeof value === "string") result[key] = redactSecrets(value).slice(0, 300);
    else if (
      typeof value === "number" ||
      typeof value === "boolean" ||
      value === null
    )
      result[key] = value;
  }
  return result;
}
