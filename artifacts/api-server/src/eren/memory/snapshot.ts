import crypto from "node:crypto";
import {
  and,
  db,
  desc,
  eq,
  erenProjectSnapshotsTable,
} from "@workspace/db";
import { detectSensitiveSecret, sanitizeMemoryText } from "./security";
import { getMemoryPreferences, listMemoriesForUser } from "./store";
import type { ErenProjectSnapshotRecord } from "./types";

function toIsoString(val: Date | string | null | undefined): string {
  if (!val) return new Date().toISOString();
  if (val instanceof Date) return val.toISOString();
  return String(val);
}

function toMs(val: Date | string | null | undefined): number {
  if (!val) return 0;
  return val instanceof Date ? val.getTime() : Date.parse(String(val));
}

function cleanList(list: string[] | undefined, max = 16): string[] {
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of list) {
    const trimmed = sanitizeMemoryText(String(entry ?? "")).slice(0, 240);
    if (!trimmed) continue;
    if (detectSensitiveSecret(trimmed).detected) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= max) break;
  }
  return out;
}

function mergeLists(
  base: string[],
  incoming: string[] | undefined,
  max = 16,
): string[] {
  return cleanList([...(incoming ?? []), ...base], max);
}

function mapSnapshotRow(
  row: typeof erenProjectSnapshotsTable.$inferSelect,
): ErenProjectSnapshotRecord {
  return {
    id: row.id,
    userId: row.userId,
    projectId: row.projectId,
    version: row.version,
    projectName: row.projectName,
    architectureSummary: row.architectureSummary,
    techStack: Array.isArray(row.techStack) ? row.techStack : [],
    currentPhase: row.currentPhase,
    completedFeatures: Array.isArray(row.completedFeatures)
      ? row.completedFeatures
      : [],
    pendingFeatures: Array.isArray(row.pendingFeatures)
      ? row.pendingFeatures
      : [],
    importantFiles: Array.isArray(row.importantFiles) ? row.importantFiles : [],
    knownLimitations: Array.isArray(row.knownLimitations)
      ? row.knownLimitations
      : [],
    recentDecisions: Array.isArray(row.recentDecisions)
      ? row.recentDecisions
      : [],
    outstandingBugs: Array.isArray(row.outstandingBugs)
      ? row.outstandingBugs
      : [],
    lastVerification: row.lastVerification ?? null,
    sourceTimestamp: toIsoString(row.sourceTimestamp),
    sourceWorkflowId: row.sourceWorkflowId ?? null,
    sourceSessionId: row.sourceSessionId ?? null,
    createdAt: toIsoString(row.createdAt),
    updatedAt: toIsoString(row.updatedAt),
  };
}

export async function getLatestProjectSnapshot(
  userId: string,
  projectId: string,
): Promise<ErenProjectSnapshotRecord | null> {
  const [row] = await db
    .select()
    .from(erenProjectSnapshotsTable)
    .where(
      and(
        eq(erenProjectSnapshotsTable.userId, userId),
        eq(erenProjectSnapshotsTable.projectId, projectId),
      ),
    )
    .orderBy(desc(erenProjectSnapshotsTable.version))
    .limit(1);

  return row ? mapSnapshotRow(row) : null;
}

export async function listProjectSnapshots(
  userId: string,
  projectId?: string,
  limit = 20,
): Promise<ErenProjectSnapshotRecord[]> {
  const conds = [eq(erenProjectSnapshotsTable.userId, userId)];
  if (projectId) {
    conds.push(eq(erenProjectSnapshotsTable.projectId, projectId));
  }
  const rows = await db
    .select()
    .from(erenProjectSnapshotsTable)
    .where(and(...conds))
    .orderBy(desc(erenProjectSnapshotsTable.version))
    .limit(limit);
  return rows.map(mapSnapshotRow);
}

export async function upsertProjectSnapshot(input: {
  userId: string;
  projectId: string;
  projectName?: string;
  architectureSummary?: string;
  techStack?: string[];
  currentPhase?: string;
  completedFeatures?: string[];
  pendingFeatures?: string[];
  importantFiles?: string[];
  knownLimitations?: string[];
  recentDecisions?: string[];
  outstandingBugs?: string[];
  lastVerification?: ErenProjectSnapshotRecord["lastVerification"];
  sourceTimestamp?: Date | string;
  sourceWorkflowId?: string | null;
  sourceSessionId?: string | null;
  mergeWithExisting?: boolean;
}): Promise<{
  snapshot: ErenProjectSnapshotRecord;
  staleRejected: boolean;
  versioned: boolean;
}> {
  const latest = await getLatestProjectSnapshot(input.userId, input.projectId);
  const incomingSourceDate = input.sourceTimestamp
    ? new Date(input.sourceTimestamp)
    : new Date();
  const incomingTsMs = incomingSourceDate.getTime();

  // Stale snapshot prevention: reject snapshots older than the latest persisted sourceTimestamp
  if (latest && Number.isFinite(incomingTsMs)) {
    const latestTsMs = toMs(latest.sourceTimestamp);
    if (incomingTsMs < latestTsMs) {
      return {
        snapshot: latest,
        staleRejected: true,
        versioned: false,
      };
    }
  }

  const merge = input.mergeWithExisting !== false && Boolean(latest);
  const nextVersion = (latest?.version ?? 0) + 1;
  const now = new Date();
  const archRaw =
    input.architectureSummary !== undefined
      ? sanitizeMemoryText(input.architectureSummary).slice(0, 1200)
      : latest?.architectureSummary ?? "";
  const archSafe = detectSensitiveSecret(archRaw).detected
    ? latest?.architectureSummary ?? ""
    : archRaw;

  const row = {
    id: `psnap-${crypto.randomUUID().slice(0, 12)}`,
    userId: input.userId,
    projectId: input.projectId,
    version: nextVersion,
    projectName:
      sanitizeMemoryText(
        input.projectName ?? latest?.projectName ?? input.projectId,
      ).slice(0, 120) || input.projectId,
    architectureSummary: archSafe,
    techStack: merge
      ? mergeLists(latest!.techStack, input.techStack, 16)
      : cleanList(input.techStack ?? latest?.techStack, 16),
    currentPhase: sanitizeMemoryText(
      input.currentPhase ?? latest?.currentPhase ?? "active_development",
    ).slice(0, 80),
    completedFeatures: merge
      ? mergeLists(latest!.completedFeatures, input.completedFeatures, 16)
      : cleanList(input.completedFeatures ?? latest?.completedFeatures, 16),
    pendingFeatures:
      input.pendingFeatures !== undefined
        ? cleanList(input.pendingFeatures, 16)
        : latest?.pendingFeatures ?? [],
    importantFiles: merge
      ? mergeLists(latest!.importantFiles, input.importantFiles, 20)
      : cleanList(input.importantFiles ?? latest?.importantFiles, 20),
    knownLimitations: merge
      ? mergeLists(latest!.knownLimitations, input.knownLimitations, 12)
      : cleanList(input.knownLimitations ?? latest?.knownLimitations, 12),
    recentDecisions: merge
      ? mergeLists(latest!.recentDecisions, input.recentDecisions, 14)
      : cleanList(input.recentDecisions ?? latest?.recentDecisions, 14),
    outstandingBugs:
      input.outstandingBugs !== undefined
        ? cleanList(input.outstandingBugs, 12)
        : latest?.outstandingBugs ?? [],
    lastVerification:
      input.lastVerification !== undefined
        ? input.lastVerification
        : latest?.lastVerification ?? null,
    sourceTimestamp: Number.isFinite(incomingTsMs) ? incomingSourceDate : now,
    sourceWorkflowId:
      input.sourceWorkflowId ?? latest?.sourceWorkflowId ?? null,
    sourceSessionId: input.sourceSessionId ?? latest?.sourceSessionId ?? null,
    createdAt: now,
    updatedAt: now,
  };

  await db.insert(erenProjectSnapshotsTable).values(row);

  return {
    snapshot: mapSnapshotRow(row),
    staleRejected: false,
    versioned: true,
  };
}

export async function updateProjectSnapshotFromExecution(input: {
  userId: string;
  projectId: string;
  projectName?: string;
  summary?: string;
  changedFiles?: string[];
  completedStepTitles?: string[];
  pendingStepTitles?: string[];
  failedStepTitles?: string[];
  verificationStatus?: "REAL" | "FIXTURE" | "NOT_VERIFIED";
  verificationSummary?: string;
  sourceTimestamp?: Date | string;
  sourceWorkflowId?: string;
  sourceSessionId?: string;
}): Promise<ErenProjectSnapshotRecord | null> {
  const prefs = await getMemoryPreferences(input.userId);
  if (!prefs.autoMemoryEnabled || !prefs.captureProjectSnapshots) {
    return getLatestProjectSnapshot(input.userId, input.projectId);
  }

  const projectMemories = await listMemoriesForUser({
    userId: input.userId,
    projectId: input.projectId,
    scope: "project",
    status: "active",
    limit: 60,
  });

  const archMemories = projectMemories.filter(
    (m) => m.memoryKind === "architecture",
  );
  const stackMemories = projectMemories.filter(
    (m) => m.memoryKind === "tech_stack",
  );
  const decisionMemories = projectMemories.filter(
    (m) => m.memoryKind === "decision" || m.memoryKind === "convention",
  );
  const bugMemories = projectMemories.filter(
    (m) => m.memoryKind === "known_bug",
  );
  const constraintMemories = projectMemories.filter(
    (m) =>
      m.memoryKind === "constraint" || m.memoryKind === "rejected_approach",
  );
  const completedMemories = projectMemories.filter(
    (m) => m.memoryKind === "completed_feature",
  );
  const pendingMemories = projectMemories.filter(
    (m) => m.memoryKind === "outstanding_work",
  );

  const archSummary =
    archMemories[0]?.content ??
    (input.summary ? input.summary.slice(0, 600) : undefined);

  const { snapshot } = await upsertProjectSnapshot({
    userId: input.userId,
    projectId: input.projectId,
    projectName: input.projectName ?? input.projectId,
    architectureSummary: archSummary,
    techStack: stackMemories.flatMap((m) => m.keywords.slice(0, 6)),
    currentPhase:
      input.pendingStepTitles && input.pendingStepTitles.length > 0
        ? "in_progress"
        : "verified_continuity",
    completedFeatures: [
      ...(input.completedStepTitles ?? []),
      ...completedMemories.map((m) => m.title),
    ],
    pendingFeatures:
      input.pendingStepTitles !== undefined
        ? [
            ...input.pendingStepTitles,
            ...pendingMemories.map((m) => m.title),
          ]
        : pendingMemories.length > 0
          ? pendingMemories.map((m) => m.title)
          : undefined,
    importantFiles: input.changedFiles,
    knownLimitations: constraintMemories.map((m) => m.title),
    recentDecisions: decisionMemories.map((m) => `${m.title}: ${m.content.slice(0, 120)}`),
    outstandingBugs: [
      ...(input.failedStepTitles ?? []),
      ...bugMemories.map((m) => m.title),
    ],
    lastVerification: input.verificationStatus
      ? {
          status: input.verificationStatus,
          summary:
            input.verificationSummary ??
            input.summary?.slice(0, 240) ??
            "Execution snapshot recorded",
          verifiedAt: new Date().toISOString(),
        }
      : undefined,
    sourceTimestamp: input.sourceTimestamp ?? new Date(),
    sourceWorkflowId: input.sourceWorkflowId ?? null,
    sourceSessionId: input.sourceSessionId ?? null,
    mergeWithExisting: true,
  });

  return snapshot;
}
