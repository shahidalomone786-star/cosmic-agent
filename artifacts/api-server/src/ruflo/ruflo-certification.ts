import type { RufloToolAuditRecord } from "./ruflo-audit";
import type {
  RufloToolRegistry,
  RufloUnifiedToolDefinition,
} from "./ruflo-tool-registry";

export const RUFLO_CERTIFICATION_STATUSES = [
  "CERTIFIED",
  "PARTIALLY_VERIFIED",
  "IMPLEMENTED_UNVERIFIED",
  "INTENTIONALLY_DISABLED",
  "BROKEN",
  "BLOCKED_BY_EXTERNAL_DEPENDENCY",
] as const;

export type RufloCertificationStatus =
  (typeof RUFLO_CERTIFICATION_STATUSES)[number];

export type RufloCertificationEvidence = {
  toolId: string;
  executionId?: string;
  sessionId?: string;
  agentId?: string;
  status?: RufloToolAuditRecord["executionStatus"];
  durationMs?: number;
  errorCategory?: RufloToolAuditRecord["errorCategory"];
  durableAuditReference?: string;
  verificationMode: "live" | "controlled_dry_run" | "none";
};

export type RufloCertificationRecord = {
  toolId: string;
  name: string;
  category: string;
  enabled: boolean;
  implementationKind?: string;
  adapter?: string;
  status: RufloCertificationStatus;
  evidence: RufloCertificationEvidence[];
  reason: string;
};

export type RufloCertificationReport = {
  schemaVersion: 1;
  generatedAt: string;
  canonicalCounts: {
    registered: number;
    enabled: number;
    disabled: number;
  };
  statusCounts: Record<RufloCertificationStatus, number>;
  realExecutionsRecorded: number;
  durableAuditCoverage: {
    completedExecutions: number;
    completedExecutionsWithDurableAudit: number;
    percentage: number;
  };
  categoryCounts: Record<string, number>;
  matrix: RufloCertificationRecord[];
};

/**
 * Build the final matrix only from server-created audit records. Registry
 * presence, implementation metadata, and unit-test metadata never create live
 * evidence here.
 */
export function buildRufloCertificationReport(
  registry: RufloToolRegistry,
  records: readonly RufloToolAuditRecord[],
  durableRecordIds: ReadonlySet<string>,
  generatedAt = new Date().toISOString(),
): RufloCertificationReport {
  const matrix = registry.list("ruflo").map((definition) =>
    certifyDefinition(definition, records, durableRecordIds),
  );
  const statusCounts = Object.fromEntries(
    RUFLO_CERTIFICATION_STATUSES.map((status) => [
      status,
      matrix.filter((record) => record.status === status).length,
    ]),
  ) as Record<RufloCertificationStatus, number>;
  const completed = records.filter(
    (record) => record.executionStatus === "completed",
  );
  const completedDurable = completed.filter((record) =>
    durableRecordIds.has(record.id),
  );
  const categoryCounts: Record<string, number> = {};
  for (const record of matrix)
    categoryCounts[record.category] = (categoryCounts[record.category] ?? 0) + 1;

  return {
    schemaVersion: 1,
    generatedAt,
    canonicalCounts: {
      registered: matrix.length,
      enabled: matrix.filter((record) => record.enabled).length,
      disabled: matrix.filter((record) => !record.enabled).length,
    },
    statusCounts,
    realExecutionsRecorded: new Set(
      records
        .filter((record) => record.executionStatus !== "authorized" && record.executionStatus !== "started")
        .map((record) => record.executionId),
    ).size,
    durableAuditCoverage: {
      completedExecutions: new Set(completed.map((record) => record.executionId)).size,
      completedExecutionsWithDurableAudit: new Set(
        completedDurable.map((record) => record.executionId),
      ).size,
      percentage: completed.length
        ? Math.round((completedDurable.length / completed.length) * 10000) / 100
        : 0,
    },
    categoryCounts,
    matrix,
  };
}

function certifyDefinition(
  definition: RufloUnifiedToolDefinition,
  records: readonly RufloToolAuditRecord[],
  durableRecordIds: ReadonlySet<string>,
): RufloCertificationRecord {
  const toolRecords = records.filter((record) => record.toolId === definition.id);
  const evidence = toolRecords
    .filter(
      (record) =>
        record.executionStatus === "completed" ||
        record.executionStatus === "failed" ||
        record.executionStatus === "cancelled" ||
        record.executionStatus === "rejected",
    )
    .map((record) => ({
      toolId: definition.id,
      executionId: record.executionId,
      sessionId: record.sessionId,
      agentId: record.agentId,
      status: record.executionStatus,
      durationMs: record.durationMs,
      errorCategory: record.errorCategory,
      durableAuditReference: durableRecordIds.has(record.id) ? record.id : undefined,
      verificationMode: record.executionStatus === "completed"
        ? (definition.riskLevel === "HIGH" || definition.riskLevel === "DESTRUCTIVE"
          ? "controlled_dry_run"
          : "live")
        : "none",
    } satisfies RufloCertificationEvidence));

  const completed = evidence.find(
    (item) => item.status === "completed" && item.durableAuditReference,
  );
  const failed = evidence.find((item) => item.status === "failed");
  const blocked = evidence.find((item) =>
    item.errorCategory === "AUTH_FAILURE" ||
    item.errorCategory === "DEPENDENCY_FAILURE" ||
    item.errorCategory === "RATE_LIMITED",
  );

  if (!definition.enabled || definition.executionAdapter === "disabled") {
    return baseRecord(
      definition,
      "INTENTIONALLY_DISABLED",
      evidence,
      definition.implementationKind === "metadata-only"
        ? "Metadata-only provenance is intentionally unavailable for execution."
        : "Canonical registry policy intentionally disables this authority surface.",
    );
  }
  if (completed) {
    return baseRecord(
      definition,
      "CERTIFIED",
      evidence,
      "A server-owned live execution completed and its matching audit record was durably persisted.",
    );
  }
  if (blocked) {
    return baseRecord(
      definition,
      "BLOCKED_BY_EXTERNAL_DEPENDENCY",
      evidence,
      `Execution was blocked by ${blocked.errorCategory?.toLowerCase().replaceAll("_", " ")}.`,
    );
  }
  if (failed) {
    return baseRecord(
      definition,
      "BROKEN",
      evidence,
      "A server-owned execution failed without a completed execution for this tool.",
    );
  }
  return baseRecord(
    definition,
    "IMPLEMENTED_UNVERIFIED",
    evidence,
    "The tool is enabled and has an execution adapter, but no live completed execution evidence was retained.",
  );
}

function baseRecord(
  definition: RufloUnifiedToolDefinition,
  status: RufloCertificationStatus,
  evidence: RufloCertificationEvidence[],
  reason: string,
): RufloCertificationRecord {
  return {
    toolId: definition.id,
    name: definition.name,
    category: definition.name.split(/[:/_-]/)[0] || "uncategorized",
    enabled: definition.enabled,
    implementationKind: definition.implementationKind,
    adapter: definition.executionAdapter,
    status,
    evidence: evidence.slice(-8),
    reason,
  };
}