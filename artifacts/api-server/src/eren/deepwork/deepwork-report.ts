import { createHash, randomUUID } from "node:crypto";
import { and, asc, db, eq, erenBackgroundArtifactsTable } from "@workspace/db";
import { redactSecrets, redactSecretsInObject } from "../../lib/redact-secrets";
import type {
  DeepWorkArtifactRecord,
  DeepWorkFinding,
  DeepWorkReport,
  DeepWorkRunRecord,
  DeepWorkSourceCitation,
} from "./deepwork-types";

export function parseStructuredReportFromText(text: string): {
  summary?: string;
  findings?: DeepWorkFinding[];
  sources?: DeepWorkSourceCitation[];
  workspaceLocations?: string[];
  confidenceLevel?: "high" | "medium" | "low";
  confidenceNotes?: string;
  knowledgeGaps?: string[];
  unresolvedErrors?: string[];
  recommendedNextSteps?: string[];
} | null {
  if (!text || typeof text !== "string") return null;
  const fencedMatches = [...text.matchAll(/```json\s*([\s\S]*?)```/gi)];
  const rawCandidate =
    fencedMatches.length > 0
      ? fencedMatches[fencedMatches.length - 1]?.[1]
      : text.trim().startsWith("{")
        ? text.trim()
        : null;
  if (!rawCandidate) return null;
  try {
    const parsed = JSON.parse(rawCandidate) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const normalizeFindings = Array.isArray(parsed.findings)
      ? parsed.findings
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
          .map((item): DeepWorkFinding => ({
            title: String(item.title ?? "Finding"),
            detail: String(item.detail ?? item.summary ?? ""),
            ...(typeof item.category === "string" ? { category: item.category } : {}),
            ...(item.confidence === "high" || item.confidence === "medium" || item.confidence === "low"
              ? { confidence: item.confidence }
              : {}),
            ...(Array.isArray(item.evidenceRefs)
              ? { evidenceRefs: item.evidenceRefs.map(String) }
              : {}),
          }))
      : undefined;

    const normalizeSources = Array.isArray(parsed.sources)
      ? parsed.sources
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
          .map((item): DeepWorkSourceCitation => ({
            title: String(item.title ?? item.urlOrPath ?? item.url ?? "Source"),
            urlOrPath: String(item.urlOrPath ?? item.url ?? item.path ?? ""),
            verificationStatus:
              item.verificationStatus === "REAL" ||
              item.verificationStatus === "FIXTURE" ||
              item.verificationStatus === "NOT_VERIFIED"
                ? item.verificationStatus
                : "NOT_VERIFIED",
            ...(typeof item.excerpt === "string" ? { excerpt: item.excerpt } : {}),
          }))
      : undefined;

    return {
      ...(typeof parsed.summary === "string" ? { summary: parsed.summary } : {}),
      ...(normalizeFindings ? { findings: normalizeFindings } : {}),
      ...(normalizeSources ? { sources: normalizeSources } : {}),
      ...(Array.isArray(parsed.workspaceLocations)
        ? { workspaceLocations: parsed.workspaceLocations.map(String) }
        : {}),
      ...(parsed.confidenceLevel === "high" ||
      parsed.confidenceLevel === "medium" ||
      parsed.confidenceLevel === "low"
        ? { confidenceLevel: parsed.confidenceLevel }
        : {}),
      ...(typeof parsed.confidenceNotes === "string"
        ? { confidenceNotes: parsed.confidenceNotes }
        : {}),
      ...(Array.isArray(parsed.knowledgeGaps)
        ? { knowledgeGaps: parsed.knowledgeGaps.map(String) }
        : {}),
      ...(Array.isArray(parsed.unresolvedErrors)
        ? { unresolvedErrors: parsed.unresolvedErrors.map(String) }
        : {}),
      ...(Array.isArray(parsed.recommendedNextSteps)
        ? { recommendedNextSteps: parsed.recommendedNextSteps.map(String) }
        : {}),
    };
  } catch {
    return null;
  }
}

export async function saveDeepWorkArtifactTx(
  tx: any,
  input: {
    runId: string;
    userId: string;
    kind: "report" | "deliverable" | "workspace_diff" | "citation_bundle" | "analysis";
    title: string;
    path?: string | null;
    mimeType?: string;
    contentText?: string | null;
    metadataJson?: Record<string, unknown>;
    idempotencyKey?: string | null;
  },
): Promise<DeepWorkArtifactRecord> {
  const safeContent = input.contentText ? redactSecrets(input.contentText) : null;
  const safeMetadata = redactSecretsInObject(input.metadataJson ?? {}) as Record<
    string,
    unknown
  >;
  const sha256 = createHash("sha256")
    .update(safeContent ?? JSON.stringify(safeMetadata))
    .digest("hex");

  if (input.idempotencyKey) {
    const existing = await tx
      .select()
      .from(erenBackgroundArtifactsTable)
      .where(
        and(
          eq(erenBackgroundArtifactsTable.runId, input.runId),
          eq(erenBackgroundArtifactsTable.idempotencyKey, input.idempotencyKey),
        ),
      );
    if (existing[0]) {
      return existing[0] as unknown as DeepWorkArtifactRecord;
    }
  }

  const inserted = await tx
    .insert(erenBackgroundArtifactsTable)
    .values({
      id: randomUUID(),
      runId: input.runId,
      userId: input.userId,
      kind: input.kind,
      title: redactSecrets(input.title).slice(0, 240),
      path: input.path ?? null,
      mimeType: input.mimeType ?? "application/json",
      contentText: safeContent,
      metadataJson: safeMetadata,
      sha256,
      idempotencyKey: input.idempotencyKey ?? null,
      createdAt: new Date(),
    })
    .onConflictDoNothing()
    .returning();

  if (inserted[0]) {
    return inserted[0] as unknown as DeepWorkArtifactRecord;
  }

  if (input.idempotencyKey) {
    const existing = await tx
      .select()
      .from(erenBackgroundArtifactsTable)
      .where(
        and(
          eq(erenBackgroundArtifactsTable.runId, input.runId),
          eq(erenBackgroundArtifactsTable.idempotencyKey, input.idempotencyKey),
        ),
      );
    if (existing[0]) {
      return existing[0] as unknown as DeepWorkArtifactRecord;
    }
  }

  throw new Error("Failed to persist DeepWork artifact.");
}

export async function saveDeepWorkArtifact(input: {
  runId: string;
  userId: string;
  kind: "report" | "deliverable" | "workspace_diff" | "citation_bundle" | "analysis";
  title: string;
  path?: string | null;
  mimeType?: string;
  contentText?: string | null;
  metadataJson?: Record<string, unknown>;
  idempotencyKey?: string | null;
}): Promise<DeepWorkArtifactRecord> {
  return db.transaction(async (tx) => saveDeepWorkArtifactTx(tx, input));
}

export async function listDeepWorkArtifacts(
  runId: string,
): Promise<DeepWorkArtifactRecord[]> {
  const rows = await db
    .select()
    .from(erenBackgroundArtifactsTable)
    .where(eq(erenBackgroundArtifactsTable.runId, runId))
    .orderBy(asc(erenBackgroundArtifactsTable.createdAt));
  return rows as unknown as DeepWorkArtifactRecord[];
}

export function buildDeepWorkReport(input: {
  run: DeepWorkRunRecord;
  reportVersion: number;
  status: "completed" | "partial" | "failed" | "cancelled";
  summary: string;
  findings: DeepWorkFinding[];
  sources: DeepWorkSourceCitation[];
  workspaceLocations: string[];
  changedFiles: string[];
  artifacts: Array<{ id: string; kind: string; title: string; path?: string | null }>;
  confidenceLevel?: "high" | "medium" | "low";
  confidenceNotes?: string;
  knowledgeGaps?: string[];
  unresolvedErrors?: string[];
  recommendedNextSteps?: string[];
}): DeepWorkReport {
  const dedupSources = Array.from(
    new Map(
      input.sources.map((src) => [
        `${src.title}::${src.urlOrPath}`,
        {
          title: redactSecrets(src.title),
          urlOrPath: redactSecrets(src.urlOrPath),
          verificationStatus: src.verificationStatus,
          ...(src.excerpt ? { excerpt: redactSecrets(src.excerpt).slice(0, 400) } : {}),
        },
      ]),
    ).values(),
  );

  const report: DeepWorkReport = {
    reportVersion: input.reportVersion,
    runId: input.run.id,
    objective: redactSecrets(input.run.objective),
    status: input.status,
    summary: redactSecrets(input.summary).slice(0, 6_000),
    findings: input.findings.map((f) => ({
      title: redactSecrets(f.title).slice(0, 240),
      detail: redactSecrets(f.detail).slice(0, 3_000),
      ...(f.category ? { category: f.category } : {}),
      ...(f.confidence ? { confidence: f.confidence } : {}),
      ...(f.evidenceRefs ? { evidenceRefs: f.evidenceRefs.map((ref) => redactSecrets(ref)) } : {}),
    })),
    sources: dedupSources,
    workspaceLocations: Array.from(new Set(input.workspaceLocations)),
    artifacts: input.artifacts,
    changedFiles: Array.from(new Set(input.changedFiles)),
    confidenceAssessment: {
      level:
        input.confidenceLevel ??
        (input.status === "completed" && input.findings.length > 0
          ? "high"
          : input.status === "partial"
            ? "medium"
            : "low"),
      notes: redactSecrets(
        input.confidenceNotes ??
          (input.status === "completed"
            ? "Background investigation completed within configured budgets."
            : input.status === "partial"
              ? "Stopped cleanly on budget/timeout limit with partial checkpointed findings."
              : "Run ended with unresolved errors."),
      ),
      knowledgeGaps: (input.knowledgeGaps ?? []).map((gap) => redactSecrets(gap)),
    },
    unresolvedErrors: (input.unresolvedErrors ?? []).map((err) => redactSecrets(err)),
    recommendedNextSteps: (
      input.recommendedNextSteps && input.recommendedNextSteps.length > 0
        ? input.recommendedNextSteps
        : [
            "Review the DeepWork findings and verified sources above.",
            "Integrate concrete recommendations into foreground user deliverables.",
          ]
    ).map((step) => redactSecrets(step)),
    usage: input.run.usageJson,
    modelSnapshot: input.run.modelSnapshotJson,
    generatedAt: new Date().toISOString(),
  };

  return redactSecretsInObject(report) as DeepWorkReport;
}
