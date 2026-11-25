import crypto from "node:crypto";
import {
  and,
  db,
  desc,
  eq,
  erenMemoryEmbeddingsTable,
  erenMemoryPreferencesTable,
  erenMemorySourcesTable,
  erenMemoryVersionsTable,
  erenProjectMemoriesTable,
  erenProjectSnapshotsTable,
  erenUserMemoriesTable,
  type ErenMemoryCategory,
  type ErenMemorySourcePrecedence,
  type ErenMemoryStatus,
  type ErenProjectMemoryKind,
  inArray,
} from "@workspace/db";
import {
  buildSearchIndexText,
  computeNormalizedMemoryHash,
  decryptMemoryContent,
  detectPromptInjection,
  detectSensitiveSecret,
  encryptMemoryContent,
  sanitizeMemoryText,
  tokenizeForMemorySearch,
} from "./security";
import type {
  ErenMemoryItem,
  ErenMemoryPreferencesRecord,
  ErenMemorySourceRecord,
  ErenMemoryVersionRecord,
  MemoryCandidateInput,
} from "./types";

const SOURCE_PRECEDENCE_RANK: Record<ErenMemorySourcePrecedence, number> = {
  explicit_user: 4,
  user_edit: 3,
  verified_workflow: 2,
  inferred_conversation: 1,
};

export function getSourcePrecedenceRank(
  precedence: ErenMemorySourcePrecedence,
): number {
  return SOURCE_PRECEDENCE_RANK[precedence] ?? 1;
}

function toIsoString(val: Date | string | null | undefined): string {
  if (!val) return new Date().toISOString();
  if (val instanceof Date) return val.toISOString();
  return String(val);
}

function toIsoOrNull(val: Date | string | null | undefined): string | null {
  if (!val) return null;
  if (val instanceof Date) return val.toISOString();
  return String(val);
}

export function isMemoryExpired(
  expiresAt: Date | string | null | undefined,
  nowMs = Date.now(),
): boolean {
  if (!expiresAt) return false;
  const ts =
    expiresAt instanceof Date ? expiresAt.getTime() : Date.parse(String(expiresAt));
  return Number.isFinite(ts) && ts <= nowMs;
}

function mapUserMemoryRow(
  row: typeof erenUserMemoriesTable.$inferSelect,
): ErenMemoryItem {
  const plaintext = decryptMemoryContent({
    userId: row.userId,
    memoryId: row.id,
    contentEncrypted: row.contentEncrypted,
    contentPlain: row.contentPlain,
    encryptionIv: row.encryptionIv,
    encryptionTag: row.encryptionTag,
    keyVersion: row.keyVersion,
  });
  return {
    id: row.id,
    memoryTable: "user",
    userId: row.userId,
    projectId: null,
    category: row.category,
    memoryKind: row.memoryKind,
    title: row.title,
    content: plaintext,
    keywords: Array.isArray(row.keywords) ? row.keywords : [],
    importance: row.importance,
    confidence: row.confidence,
    sourcePrecedence: row.sourcePrecedence,
    status: row.status,
    supersededById: row.supersededById ?? null,
    contradictionGroup: row.contradictionGroup ?? null,
    correctionCount: row.correctionCount ?? 0,
    usageCount: row.usageCount ?? 0,
    lastUsedAt: toIsoOrNull(row.lastUsedAt),
    expiresAt: toIsoOrNull(row.expiresAt),
    createdAt: toIsoString(row.createdAt),
    updatedAt: toIsoString(row.updatedAt),
  };
}

function mapProjectMemoryRow(
  row: typeof erenProjectMemoriesTable.$inferSelect,
): ErenMemoryItem {
  const plaintext = decryptMemoryContent({
    userId: row.userId,
    memoryId: row.id,
    contentEncrypted: row.contentEncrypted,
    contentPlain: row.contentPlain,
    encryptionIv: row.encryptionIv,
    encryptionTag: row.encryptionTag,
    keyVersion: row.keyVersion,
  });
  return {
    id: row.id,
    memoryTable: "project",
    userId: row.userId,
    projectId: row.projectId,
    category: row.category,
    memoryKind: row.memoryKind,
    title: row.title,
    content: plaintext,
    keywords: Array.isArray(row.keywords) ? row.keywords : [],
    importance: row.importance,
    confidence: row.confidence,
    sourcePrecedence: row.sourcePrecedence,
    status: row.status,
    supersededById: row.supersededById ?? null,
    contradictionGroup: row.contradictionGroup ?? null,
    correctionCount: row.correctionCount ?? 0,
    usageCount: row.usageCount ?? 0,
    lastUsedAt: toIsoOrNull(row.lastUsedAt),
    expiresAt: toIsoOrNull(row.expiresAt),
    createdAt: toIsoString(row.createdAt),
    updatedAt: toIsoString(row.updatedAt),
  };
}

function mapSourceRow(
  row: typeof erenMemorySourcesTable.$inferSelect,
): ErenMemorySourceRecord {
  return {
    id: row.id,
    userId: row.userId,
    memoryTable: row.memoryTable,
    memoryId: row.memoryId,
    projectId: row.projectId ?? null,
    sourceType: row.sourceType,
    sessionId: row.sessionId ?? null,
    workflowId: row.workflowId ?? null,
    taskId: row.taskId ?? null,
    excerpt: row.excerpt,
    trustLevel: row.trustLevel,
    createdAt: toIsoString(row.createdAt),
  };
}

function mapVersionRow(
  row: typeof erenMemoryVersionsTable.$inferSelect,
): ErenMemoryVersionRecord {
  return {
    id: row.id,
    userId: row.userId,
    memoryTable: row.memoryTable,
    memoryId: row.memoryId,
    versionNumber: row.versionNumber,
    changeType: row.changeType,
    previousSummary: row.previousSummary ?? null,
    newSummary: row.newSummary ?? null,
    reason: row.reason,
    actor: row.actor,
    createdAt: toIsoString(row.createdAt),
  };
}

export async function getMemoryPreferences(
  userId: string,
): Promise<ErenMemoryPreferencesRecord> {
  const [row] = await db
    .select()
    .from(erenMemoryPreferencesTable)
    .where(eq(erenMemoryPreferencesTable.userId, userId))
    .limit(1);

  if (!row) {
    return {
      userId,
      autoMemoryEnabled: true,
      captureProfileMemory: true,
      captureProjectMemory: true,
      captureEpisodicMemory: true,
      captureProceduralMemory: true,
      captureProjectSnapshots: true,
      allowEmbeddings: false,
      defaultRetentionDays: null,
      preferredResponseStyle: {},
      updatedAt: new Date().toISOString(),
    };
  }

  return {
    userId: row.userId,
    autoMemoryEnabled: row.autoMemoryEnabled,
    captureProfileMemory: row.captureProfileMemory,
    captureProjectMemory: row.captureProjectMemory,
    captureEpisodicMemory: row.captureEpisodicMemory,
    captureProceduralMemory: row.captureProceduralMemory,
    captureProjectSnapshots: row.captureProjectSnapshots,
    allowEmbeddings: row.allowEmbeddings,
    defaultRetentionDays: row.defaultRetentionDays ?? null,
    preferredResponseStyle:
      row.preferredResponseStyle && typeof row.preferredResponseStyle === "object"
        ? row.preferredResponseStyle
        : {},
    updatedAt: toIsoString(row.updatedAt),
  };
}

export async function updateMemoryPreferences(
  userId: string,
  patch: Partial<Omit<ErenMemoryPreferencesRecord, "userId" | "updatedAt">>,
): Promise<ErenMemoryPreferencesRecord> {
  const current = await getMemoryPreferences(userId);
  const now = new Date();
  const next = {
    userId,
    autoMemoryEnabled: patch.autoMemoryEnabled ?? current.autoMemoryEnabled,
    captureProfileMemory:
      patch.captureProfileMemory ?? current.captureProfileMemory,
    captureProjectMemory:
      patch.captureProjectMemory ?? current.captureProjectMemory,
    captureEpisodicMemory:
      patch.captureEpisodicMemory ?? current.captureEpisodicMemory,
    captureProceduralMemory:
      patch.captureProceduralMemory ?? current.captureProceduralMemory,
    captureProjectSnapshots:
      patch.captureProjectSnapshots ?? current.captureProjectSnapshots,
    allowEmbeddings: patch.allowEmbeddings ?? current.allowEmbeddings,
    defaultRetentionDays:
      patch.defaultRetentionDays !== undefined
        ? patch.defaultRetentionDays
        : current.defaultRetentionDays,
    preferredResponseStyle:
      patch.preferredResponseStyle ?? current.preferredResponseStyle,
    updatedAt: now,
  };

  await db
    .insert(erenMemoryPreferencesTable)
    .values(next)
    .onConflictDoUpdate({
      target: erenMemoryPreferencesTable.userId,
      set: {
        autoMemoryEnabled: next.autoMemoryEnabled,
        captureProfileMemory: next.captureProfileMemory,
        captureProjectMemory: next.captureProjectMemory,
        captureEpisodicMemory: next.captureEpisodicMemory,
        captureProceduralMemory: next.captureProceduralMemory,
        captureProjectSnapshots: next.captureProjectSnapshots,
        allowEmbeddings: next.allowEmbeddings,
        defaultRetentionDays: next.defaultRetentionDays,
        preferredResponseStyle: next.preferredResponseStyle,
        updatedAt: now,
      },
    });

  return {
    ...next,
    updatedAt: now.toISOString(),
  };
}

export function validateMemoryWriteContent(input: {
  title: string;
  content: string;
  untrustedExternalSource?: boolean;
}): { title: string; content: string } {
  const title = sanitizeMemoryText(input.title).slice(0, 200);
  const content = sanitizeMemoryText(input.content).slice(0, 4000);
  if (!title || !content) {
    throw new Error("Memory title and content must be non-empty.");
  }

  const combined = `${title}\n${content}`;
  const secretCheck = detectSensitiveSecret(combined);
  if (secretCheck.detected) {
    throw new Error(secretCheck.reason!);
  }

  if (input.untrustedExternalSource) {
    const injectionCheck = detectPromptInjection(combined);
    if (injectionCheck.detected) {
      throw new Error(
        "Refused to store prompt-injection instructions extracted from an untrusted external source.",
      );
    }
  }

  return { title, content };
}

export function computeLocalSemanticEmbedding(
  text: string,
  dimensions = 64,
): number[] {
  const vec = new Array<number>(dimensions).fill(0);
  const normalized = text.toLowerCase().replace(/[^a-z0-9\s]/g, " ");
  const tokens = normalized.split(/\s+/).filter(Boolean);
  for (const token of tokens) {
    const padded = `^${token}$`;
    const grams =
      padded.length <= 3
        ? [padded]
        : Array.from(
            { length: padded.length - 2 },
            (_, idx) => padded.slice(idx, idx + 3),
          );
    for (const gram of grams) {
      const digest = crypto.createHash("sha256").update(gram).digest();
      const bucket = digest.readUInt16BE(0) % dimensions;
      const sign = digest[2]! % 2 === 0 ? 1 : -1;
      vec[bucket]! += sign;
    }
  }
  const norm = Math.sqrt(vec.reduce((sum, v) => sum + v * v, 0));
  if (norm === 0) return vec;
  return vec.map((v) => Number((v / norm).toFixed(6)));
}

export async function upsertMemoryEmbedding(input: {
  userId: string;
  memoryTable: "user" | "project";
  memoryId: string;
  projectId: string | null;
  title: string;
  content: string;
}): Promise<void> {
  const embedding = computeLocalSemanticEmbedding(
    `${input.title} ${input.content}`,
    64,
  );
  const contentHash = computeNormalizedMemoryHash(
    input.memoryTable,
    `${input.title} ${input.content}`,
  );
  const now = new Date();
  await db
    .insert(erenMemoryEmbeddingsTable)
    .values({
      id: `emb-${crypto.randomUUID().slice(0, 12)}`,
      userId: input.userId,
      memoryTable: input.memoryTable,
      memoryId: input.memoryId,
      projectId: input.projectId,
      modelId: "local-trigram-hash-v1",
      dimensions: 64,
      embedding,
      contentHash,
      createdAt: now,
    })
    .onConflictDoUpdate({
      target: [
        erenMemoryEmbeddingsTable.memoryTable,
        erenMemoryEmbeddingsTable.memoryId,
      ],
      set: {
        embedding,
        contentHash,
        createdAt: now,
      },
    });
}

export async function listMemoryEmbeddingsForUser(input: {
  userId: string;
  projectId?: string;
}): Promise<Map<string, number[]>> {
  const rows = await db
    .select()
    .from(erenMemoryEmbeddingsTable)
    .where(eq(erenMemoryEmbeddingsTable.userId, input.userId));
  const out = new Map<string, number[]>();
  for (const row of rows) {
    if (
      row.memoryTable === "project" &&
      input.projectId &&
      row.projectId !== input.projectId
    ) {
      continue;
    }
    if (Array.isArray(row.embedding)) {
      out.set(`${row.memoryTable}:${row.memoryId}`, row.embedding);
    }
  }
  return out;
}

export async function addMemorySource(input: {
  userId: string;
  memoryTable: "user" | "project";
  memoryId: string;
  projectId: string | null;
  sourceType: ErenMemorySourceRecord["sourceType"];
  sessionId?: string | null;
  workflowId?: string | null;
  taskId?: string | null;
  excerpt: string;
  trustLevel?: ErenMemorySourceRecord["trustLevel"];
}): Promise<ErenMemorySourceRecord> {
  const secretCheck = detectSensitiveSecret(input.excerpt);
  const safeExcerpt = secretCheck.detected
    ? "[Redacted excerpt containing secret pattern]"
    : sanitizeMemoryText(input.excerpt).slice(0, 600);
  const record = {
    id: `msrc-${crypto.randomUUID().slice(0, 12)}`,
    userId: input.userId,
    memoryTable: input.memoryTable,
    memoryId: input.memoryId,
    projectId: input.projectId,
    sourceType: input.sourceType,
    sessionId: input.sessionId ?? null,
    workflowId: input.workflowId ?? null,
    taskId: input.taskId ?? null,
    excerpt: safeExcerpt || "Memory recorded",
    trustLevel: input.trustLevel ?? "inferred",
    createdAt: new Date(),
  };
  await db.insert(erenMemorySourcesTable).values(record);
  return mapSourceRow(record);
}

export async function addMemoryVersion(input: {
  userId: string;
  memoryTable: "user" | "project";
  memoryId: string;
  changeType: ErenMemoryVersionRecord["changeType"];
  previousSummary?: string | null;
  newSummary?: string | null;
  reason: string;
  actor?: string;
}): Promise<ErenMemoryVersionRecord> {
  const existingVersions = await db
    .select()
    .from(erenMemoryVersionsTable)
    .where(
      and(
        eq(erenMemoryVersionsTable.userId, input.userId),
        eq(erenMemoryVersionsTable.memoryTable, input.memoryTable),
        eq(erenMemoryVersionsTable.memoryId, input.memoryId),
      ),
    );
  const nextVersionNumber = existingVersions.length + 1;
  const row = {
    id: `mver-${crypto.randomUUID().slice(0, 12)}`,
    userId: input.userId,
    memoryTable: input.memoryTable,
    memoryId: input.memoryId,
    versionNumber: nextVersionNumber,
    changeType: input.changeType,
    previousSummary: input.previousSummary?.slice(0, 500) ?? null,
    newSummary: input.newSummary?.slice(0, 500) ?? null,
    reason: sanitizeMemoryText(input.reason).slice(0, 400),
    actor: input.actor ?? "eren",
    createdAt: new Date(),
  };
  await db.insert(erenMemoryVersionsTable).values(row);
  return mapVersionRow(row);
}

export async function createMemoryItem(input: {
  userId: string;
  candidate: MemoryCandidateInput;
  allowEmbeddings?: boolean;
}): Promise<ErenMemoryItem> {
  const { candidate } = input;
  const { title, content } = validateMemoryWriteContent({
    title: candidate.title,
    content: candidate.content,
    untrustedExternalSource: candidate.untrustedExternalSource,
  });

  const memoryTable: "user" | "project" =
    candidate.scope === "project" ? "project" : "user";
  const projectId =
    memoryTable === "project" ? candidate.projectId?.trim() || "default" : null;
  const id = `mem-${crypto.randomUUID().slice(0, 14)}`;
  const now = new Date();
  const normalizedHash = computeNormalizedMemoryHash(candidate.category, content);
  const keywords = Array.from(
    new Set([
      ...(candidate.keywords ?? []),
      ...tokenizeForMemorySearch(`${title} ${content}`),
    ]),
  ).slice(0, 24);
  const searchText = buildSearchIndexText(title, content);
  const encrypted = encryptMemoryContent({
    userId: input.userId,
    memoryId: id,
    plaintext: content,
  });
  const importance = Math.max(1, Math.min(100, Math.round(candidate.importance ?? 65)));
  const confidence = Math.max(
    0.05,
    Math.min(1, Number((candidate.confidence ?? 0.8).toFixed(3))),
  );
  const expiresAt = candidate.expiresAt ? new Date(candidate.expiresAt) : null;

  if (memoryTable === "user") {
    const row = {
      id,
      userId: input.userId,
      category: candidate.category,
      memoryKind: candidate.memoryKind || "preference",
      title,
      searchText,
      contentEncrypted: encrypted.contentEncrypted,
      contentPlain: null,
      encryptionIv: encrypted.encryptionIv,
      encryptionTag: encrypted.encryptionTag,
      keyVersion: encrypted.keyVersion,
      isSensitive: true,
      normalizedHash,
      keywords,
      importance,
      confidence,
      sourcePrecedence: candidate.sourcePrecedence,
      status: "active" as ErenMemoryStatus,
      supersededById: null,
      contradictionGroup: candidate.contradictionGroup ?? null,
      correctionCount: 0,
      usageCount: 0,
      lastUsedAt: null,
      expiresAt,
      createdAt: now,
      updatedAt: now,
    };
    await db.insert(erenUserMemoriesTable).values(row);
  } else {
    const row = {
      id,
      userId: input.userId,
      projectId: projectId!,
      category: candidate.category,
      memoryKind: (candidate.memoryKind || "decision") as ErenProjectMemoryKind,
      title,
      searchText,
      contentEncrypted: encrypted.contentEncrypted,
      contentPlain: null,
      encryptionIv: encrypted.encryptionIv,
      encryptionTag: encrypted.encryptionTag,
      keyVersion: encrypted.keyVersion,
      isSensitive: true,
      normalizedHash,
      keywords,
      importance,
      confidence,
      sourcePrecedence: candidate.sourcePrecedence,
      status: "active" as ErenMemoryStatus,
      supersededById: null,
      contradictionGroup: candidate.contradictionGroup ?? null,
      correctionCount: 0,
      usageCount: 0,
      lastUsedAt: null,
      expiresAt,
      createdAt: now,
      updatedAt: now,
    };
    await db.insert(erenProjectMemoriesTable).values(row);
  }

  await addMemorySource({
    userId: input.userId,
    memoryTable,
    memoryId: id,
    projectId,
    sourceType: candidate.sourceType,
    sessionId: candidate.sessionId,
    workflowId: candidate.workflowId,
    taskId: candidate.taskId,
    excerpt: candidate.excerpt ?? content.slice(0, 280),
    trustLevel:
      candidate.trustLevel ??
      (candidate.sourcePrecedence === "explicit_user" ||
      candidate.sourcePrecedence === "user_edit"
        ? "user"
        : candidate.sourcePrecedence === "verified_workflow"
          ? "verified_system"
          : "inferred"),
  });

  await addMemoryVersion({
    userId: input.userId,
    memoryTable,
    memoryId: id,
    changeType: "created",
    previousSummary: null,
    newSummary: `${title}: ${content.slice(0, 180)}`,
    reason: `Created from ${candidate.sourceType} (${candidate.sourcePrecedence})`,
    actor:
      candidate.sourcePrecedence === "explicit_user" ||
      candidate.sourcePrecedence === "user_edit"
        ? "user"
        : "eren",
  });

  if (input.allowEmbeddings) {
    await upsertMemoryEmbedding({
      userId: input.userId,
      memoryTable,
      memoryId: id,
      projectId,
      title,
      content,
    });
  }

  const created = await getMemoryById(input.userId, id);
  if (!created) {
    throw new Error("Failed to read back created memory item.");
  }
  return created;
}

export async function getMemoryById(
  userId: string,
  memoryId: string,
): Promise<ErenMemoryItem | null> {
  const [userRow] = await db
    .select()
    .from(erenUserMemoriesTable)
    .where(
      and(
        eq(erenUserMemoriesTable.id, memoryId),
        eq(erenUserMemoriesTable.userId, userId),
      ),
    )
    .limit(1);

  if (userRow) {
    const item = mapUserMemoryRow(userRow);
    const [sources, versions] = await Promise.all([
      getMemorySourcesForUser(userId, "user", memoryId),
      getMemoryVersionsForUser(userId, "user", memoryId),
    ]);
    item.sources = sources;
    item.versions = versions;
    return item;
  }

  const [projRow] = await db
    .select()
    .from(erenProjectMemoriesTable)
    .where(
      and(
        eq(erenProjectMemoriesTable.id, memoryId),
        eq(erenProjectMemoriesTable.userId, userId),
      ),
    )
    .limit(1);

  if (projRow) {
    const item = mapProjectMemoryRow(projRow);
    const [sources, versions] = await Promise.all([
      getMemorySourcesForUser(userId, "project", memoryId),
      getMemoryVersionsForUser(userId, "project", memoryId),
    ]);
    item.sources = sources;
    item.versions = versions;
    return item;
  }

  return null;
}

export async function getMemorySourcesForUser(
  userId: string,
  memoryTable: "user" | "project",
  memoryId: string,
): Promise<ErenMemorySourceRecord[]> {
  const rows = await db
    .select()
    .from(erenMemorySourcesTable)
    .where(
      and(
        eq(erenMemorySourcesTable.userId, userId),
        eq(erenMemorySourcesTable.memoryTable, memoryTable),
        eq(erenMemorySourcesTable.memoryId, memoryId),
      ),
    )
    .orderBy(desc(erenMemorySourcesTable.createdAt));
  return rows.map(mapSourceRow);
}

export async function getMemoryVersionsForUser(
  userId: string,
  memoryTable: "user" | "project",
  memoryId: string,
): Promise<ErenMemoryVersionRecord[]> {
  const rows = await db
    .select()
    .from(erenMemoryVersionsTable)
    .where(
      and(
        eq(erenMemoryVersionsTable.userId, userId),
        eq(erenMemoryVersionsTable.memoryTable, memoryTable),
        eq(erenMemoryVersionsTable.memoryId, memoryId),
      ),
    )
    .orderBy(desc(erenMemoryVersionsTable.versionNumber));
  return rows.map(mapVersionRow);
}

export async function listMemoriesForUser(input: {
  userId: string;
  projectId?: string;
  scope?: "all" | "user" | "project";
  category?: ErenMemoryCategory;
  status?: ErenMemoryStatus | "all";
  includeExpired?: boolean;
  includeSources?: boolean;
  limit?: number;
}): Promise<ErenMemoryItem[]> {
  const scope = input.scope ?? "all";
  const statusFilter = input.status ?? "active";
  const nowMs = Date.now();
  const items: ErenMemoryItem[] = [];

  if (scope === "all" || scope === "user") {
    const userConds = [eq(erenUserMemoriesTable.userId, input.userId)];
    if (statusFilter !== "all") {
      userConds.push(eq(erenUserMemoriesTable.status, statusFilter));
    }
    if (input.category) {
      userConds.push(eq(erenUserMemoriesTable.category, input.category));
    }
    const rows = await db
      .select()
      .from(erenUserMemoriesTable)
      .where(and(...userConds))
      .orderBy(desc(erenUserMemoriesTable.updatedAt));
    for (const row of rows) {
      if (!input.includeExpired && isMemoryExpired(row.expiresAt, nowMs)) {
        continue;
      }
      items.push(mapUserMemoryRow(row));
    }
  }

  if (scope === "all" || scope === "project") {
    const projConds = [eq(erenProjectMemoriesTable.userId, input.userId)];
    if (input.projectId) {
      projConds.push(eq(erenProjectMemoriesTable.projectId, input.projectId));
    }
    if (statusFilter !== "all") {
      projConds.push(eq(erenProjectMemoriesTable.status, statusFilter));
    }
    if (input.category) {
      projConds.push(eq(erenProjectMemoriesTable.category, input.category));
    }
    const rows = await db
      .select()
      .from(erenProjectMemoriesTable)
      .where(and(...projConds))
      .orderBy(desc(erenProjectMemoriesTable.updatedAt));
    for (const row of rows) {
      if (!input.includeExpired && isMemoryExpired(row.expiresAt, nowMs)) {
        continue;
      }
      items.push(mapProjectMemoryRow(row));
    }
  }

  items.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  const bounded = input.limit ? items.slice(0, input.limit) : items;

  if (input.includeSources && bounded.length > 0) {
    const allSources = await db
      .select()
      .from(erenMemorySourcesTable)
      .where(eq(erenMemorySourcesTable.userId, input.userId));
    const sourceMap = new Map<string, ErenMemorySourceRecord[]>();
    for (const src of allSources) {
      const k = `${src.memoryTable}:${src.memoryId}`;
      const list = sourceMap.get(k) ?? [];
      list.push(mapSourceRow(src));
      sourceMap.set(k, list);
    }
    for (const item of bounded) {
      item.sources = sourceMap.get(`${item.memoryTable}:${item.id}`) ?? [];
    }
  }

  return bounded;
}

export async function updateMemoryItem(input: {
  userId: string;
  memoryId: string;
  title?: string;
  content?: string;
  category?: ErenMemoryCategory;
  memoryKind?: string;
  importance?: number;
  confidence?: number;
  status?: ErenMemoryStatus;
  supersededById?: string | null;
  expiresAt?: string | null;
  isUserEdit?: boolean;
  reason?: string;
  allowEmbeddings?: boolean;
}): Promise<ErenMemoryItem> {
  const existing = await getMemoryById(input.userId, input.memoryId);
  if (!existing) {
    throw new Error("Memory item not found for this user.");
  }

  const nextTitle =
    input.title !== undefined ? input.title : existing.title;
  const nextContent =
    input.content !== undefined ? input.content : existing.content;
  const validated = validateMemoryWriteContent({
    title: nextTitle,
    content: nextContent,
  });

  const now = new Date();
  const encrypted = encryptMemoryContent({
    userId: input.userId,
    memoryId: existing.id,
    plaintext: validated.content,
  });
  const nextCategory = input.category ?? existing.category;
  const normalizedHash = computeNormalizedMemoryHash(
    nextCategory,
    validated.content,
  );
  const searchText = buildSearchIndexText(validated.title, validated.content);
  const keywords = tokenizeForMemorySearch(
    `${validated.title} ${validated.content}`,
  ).slice(0, 24);
  const nextPrecedence: ErenMemorySourcePrecedence = input.isUserEdit
    ? existing.sourcePrecedence === "explicit_user"
      ? "explicit_user"
      : "user_edit"
    : existing.sourcePrecedence;
  const nextCorrectionCount =
    input.isUserEdit &&
    (validated.content !== existing.content || validated.title !== existing.title)
      ? existing.correctionCount + 1
      : existing.correctionCount;

  const patch = {
    category: nextCategory,
    title: validated.title,
    searchText,
    contentEncrypted: encrypted.contentEncrypted,
    contentPlain: null,
    encryptionIv: encrypted.encryptionIv,
    encryptionTag: encrypted.encryptionTag,
    keyVersion: encrypted.keyVersion,
    normalizedHash,
    keywords,
    importance:
      typeof input.importance === "number"
        ? Math.max(1, Math.min(100, Math.round(input.importance)))
        : existing.importance,
    confidence:
      typeof input.confidence === "number"
        ? Math.max(0.05, Math.min(1, Number(input.confidence.toFixed(3))))
        : input.isUserEdit
          ? Math.max(existing.confidence, 0.95)
          : existing.confidence,
    sourcePrecedence: nextPrecedence,
    status: input.status ?? existing.status,
    supersededById:
      input.supersededById !== undefined
        ? input.supersededById
        : existing.supersededById,
    correctionCount: nextCorrectionCount,
    expiresAt:
      input.expiresAt !== undefined
        ? input.expiresAt
          ? new Date(input.expiresAt)
          : null
        : existing.expiresAt
          ? new Date(existing.expiresAt)
          : null,
    updatedAt: now,
  };

  if (existing.memoryTable === "user") {
    await db
      .update(erenUserMemoriesTable)
      .set({
        ...patch,
        memoryKind: input.memoryKind ?? existing.memoryKind,
      })
      .where(
        and(
          eq(erenUserMemoriesTable.id, existing.id),
          eq(erenUserMemoriesTable.userId, input.userId),
        ),
      );
  } else {
    await db
      .update(erenProjectMemoriesTable)
      .set({
        ...patch,
        memoryKind: (input.memoryKind ??
          existing.memoryKind) as ErenProjectMemoryKind,
      })
      .where(
        and(
          eq(erenProjectMemoriesTable.id, existing.id),
          eq(erenProjectMemoriesTable.userId, input.userId),
        ),
      );
  }

  if (input.isUserEdit) {
    await addMemorySource({
      userId: input.userId,
      memoryTable: existing.memoryTable,
      memoryId: existing.id,
      projectId: existing.projectId,
      sourceType: "ui_edit",
      excerpt: validated.content.slice(0, 280),
      trustLevel: "user",
    });
  }

  await addMemoryVersion({
    userId: input.userId,
    memoryTable: existing.memoryTable,
    memoryId: existing.id,
    changeType:
      input.status === "superseded"
        ? "contradiction_resolved"
        : input.isUserEdit
          ? "corrected"
          : "updated",
    previousSummary: `${existing.title}: ${existing.content.slice(0, 180)}`,
    newSummary: `${validated.title}: ${validated.content.slice(0, 180)}`,
    reason:
      input.reason ??
      (input.isUserEdit ? "Edited/corrected by user" : "Memory updated"),
    actor: input.isUserEdit ? "user" : "eren",
  });

  if (input.allowEmbeddings) {
    await upsertMemoryEmbedding({
      userId: input.userId,
      memoryTable: existing.memoryTable,
      memoryId: existing.id,
      projectId: existing.projectId,
      title: validated.title,
      content: validated.content,
    });
  }

  return (await getMemoryById(input.userId, existing.id))!;
}

async function scrubDeletedMemoryFromSnapshots(input: {
  userId: string;
  projectId: string | null;
  title: string;
  content: string;
}): Promise<number> {
  if (!input.projectId) return 0;
  const snapshots = await db
    .select()
    .from(erenProjectSnapshotsTable)
    .where(
      and(
        eq(erenProjectSnapshotsTable.userId, input.userId),
        eq(erenProjectSnapshotsTable.projectId, input.projectId),
      ),
    );
  if (snapshots.length === 0) return 0;

  const needleTitle = input.title.trim().toLowerCase();
  const needleSnippet = input.content.trim().toLowerCase().slice(0, 80);
  const matchesDeleted = (entry: string) => {
    const low = entry.trim().toLowerCase();
    if (!low) return false;
    return (
      (needleTitle.length >= 4 && low.includes(needleTitle)) ||
      (needleSnippet.length >= 8 && low.includes(needleSnippet))
    );
  };

  let scrubbedCount = 0;
  for (const snap of snapshots) {
    const nextDecisions = (snap.recentDecisions ?? []).filter(
      (d) => !matchesDeleted(d),
    );
    const nextCompleted = (snap.completedFeatures ?? []).filter(
      (d) => !matchesDeleted(d),
    );
    const nextPending = (snap.pendingFeatures ?? []).filter(
      (d) => !matchesDeleted(d),
    );
    const nextLimitations = (snap.knownLimitations ?? []).filter(
      (d) => !matchesDeleted(d),
    );
    const nextBugs = (snap.outstandingBugs ?? []).filter(
      (d) => !matchesDeleted(d),
    );
    const nextArch =
      matchesDeleted(snap.architectureSummary) && snap.architectureSummary.length < 240
        ? ""
        : snap.architectureSummary;

    const changed =
      nextDecisions.length !== (snap.recentDecisions ?? []).length ||
      nextCompleted.length !== (snap.completedFeatures ?? []).length ||
      nextPending.length !== (snap.pendingFeatures ?? []).length ||
      nextLimitations.length !== (snap.knownLimitations ?? []).length ||
      nextBugs.length !== (snap.outstandingBugs ?? []).length ||
      nextArch !== snap.architectureSummary;

    if (changed) {
      scrubbedCount += 1;
      await db
        .update(erenProjectSnapshotsTable)
        .set({
          architectureSummary: nextArch,
          recentDecisions: nextDecisions,
          completedFeatures: nextCompleted,
          pendingFeatures: nextPending,
          knownLimitations: nextLimitations,
          outstandingBugs: nextBugs,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(erenProjectSnapshotsTable.id, snap.id),
            eq(erenProjectSnapshotsTable.userId, input.userId),
          ),
        );
    }
  }
  return scrubbedCount;
}

export async function deleteMemoryForUser(
  userId: string,
  memoryId: string,
): Promise<{
  deleted: boolean;
  memoryTable?: "user" | "project";
  projectId?: string | null;
  snapshotsUpdated: number;
}> {
  const existing = await getMemoryById(userId, memoryId);
  if (!existing) {
    return { deleted: false, snapshotsUpdated: 0 };
  }

  await db
    .delete(erenMemorySourcesTable)
    .where(
      and(
        eq(erenMemorySourcesTable.userId, userId),
        eq(erenMemorySourcesTable.memoryTable, existing.memoryTable),
        eq(erenMemorySourcesTable.memoryId, existing.id),
      ),
    );
  await db
    .delete(erenMemoryVersionsTable)
    .where(
      and(
        eq(erenMemoryVersionsTable.userId, userId),
        eq(erenMemoryVersionsTable.memoryTable, existing.memoryTable),
        eq(erenMemoryVersionsTable.memoryId, existing.id),
      ),
    );
  await db
    .delete(erenMemoryEmbeddingsTable)
    .where(
      and(
        eq(erenMemoryEmbeddingsTable.userId, userId),
        eq(erenMemoryEmbeddingsTable.memoryTable, existing.memoryTable),
        eq(erenMemoryEmbeddingsTable.memoryId, existing.id),
      ),
    );

  if (existing.memoryTable === "user") {
    await db
      .delete(erenUserMemoriesTable)
      .where(
        and(
          eq(erenUserMemoriesTable.id, existing.id),
          eq(erenUserMemoriesTable.userId, userId),
        ),
      );
  } else {
    await db
      .delete(erenProjectMemoriesTable)
      .where(
        and(
          eq(erenProjectMemoriesTable.id, existing.id),
          eq(erenProjectMemoriesTable.userId, userId),
        ),
      );
  }

  const snapshotsUpdated = await scrubDeletedMemoryFromSnapshots({
    userId,
    projectId: existing.projectId,
    title: existing.title,
    content: existing.content,
  });

  return {
    deleted: true,
    memoryTable: existing.memoryTable,
    projectId: existing.projectId,
    snapshotsUpdated,
  };
}

export async function clearProjectMemoryForUser(
  userId: string,
  projectId: string,
): Promise<{
  deletedMemories: number;
  deletedSnapshots: number;
}> {
  const projRows = await db
    .select({ id: erenProjectMemoriesTable.id })
    .from(erenProjectMemoriesTable)
    .where(
      and(
        eq(erenProjectMemoriesTable.userId, userId),
        eq(erenProjectMemoriesTable.projectId, projectId),
      ),
    );
  const ids = projRows.map((r) => r.id);

  if (ids.length > 0) {
    await db
      .delete(erenMemorySourcesTable)
      .where(
        and(
          eq(erenMemorySourcesTable.userId, userId),
          eq(erenMemorySourcesTable.memoryTable, "project"),
          inArray(erenMemorySourcesTable.memoryId, ids),
        ),
      );
    await db
      .delete(erenMemoryVersionsTable)
      .where(
        and(
          eq(erenMemoryVersionsTable.userId, userId),
          eq(erenMemoryVersionsTable.memoryTable, "project"),
          inArray(erenMemoryVersionsTable.memoryId, ids),
        ),
      );
    await db
      .delete(erenMemoryEmbeddingsTable)
      .where(
        and(
          eq(erenMemoryEmbeddingsTable.userId, userId),
          eq(erenMemoryEmbeddingsTable.memoryTable, "project"),
          inArray(erenMemoryEmbeddingsTable.memoryId, ids),
        ),
      );
    await db
      .delete(erenProjectMemoriesTable)
      .where(
        and(
          eq(erenProjectMemoriesTable.userId, userId),
          eq(erenProjectMemoriesTable.projectId, projectId),
        ),
      );
  }

  const deletedSnapshots = await db
    .delete(erenProjectSnapshotsTable)
    .where(
      and(
        eq(erenProjectSnapshotsTable.userId, userId),
        eq(erenProjectSnapshotsTable.projectId, projectId),
      ),
    )
    .returning({ id: erenProjectSnapshotsTable.id });

  return {
    deletedMemories: ids.length,
    deletedSnapshots: deletedSnapshots.length,
  };
}

export async function clearAllPersonalMemoryForUser(userId: string): Promise<{
  deletedUserMemories: number;
  deletedProjectMemories: number;
  deletedSnapshots: number;
}> {
  await db
    .delete(erenMemoryEmbeddingsTable)
    .where(eq(erenMemoryEmbeddingsTable.userId, userId));
  await db
    .delete(erenMemoryVersionsTable)
    .where(eq(erenMemoryVersionsTable.userId, userId));
  await db
    .delete(erenMemorySourcesTable)
    .where(eq(erenMemorySourcesTable.userId, userId));

  const delUser = await db
    .delete(erenUserMemoriesTable)
    .where(eq(erenUserMemoriesTable.userId, userId))
    .returning({ id: erenUserMemoriesTable.id });
  const delProj = await db
    .delete(erenProjectMemoriesTable)
    .where(eq(erenProjectMemoriesTable.userId, userId))
    .returning({ id: erenProjectMemoriesTable.id });
  const delSnap = await db
    .delete(erenProjectSnapshotsTable)
    .where(eq(erenProjectSnapshotsTable.userId, userId))
    .returning({ id: erenProjectSnapshotsTable.id });

  return {
    deletedUserMemories: delUser.length,
    deletedProjectMemories: delProj.length,
    deletedSnapshots: delSnap.length,
  };
}

export async function purgeExpiredMemories(userId?: string): Promise<number> {
  const nowMs = Date.now();
  const userRows = userId
    ? await db
        .select()
        .from(erenUserMemoriesTable)
        .where(eq(erenUserMemoriesTable.userId, userId))
    : await db.select().from(erenUserMemoriesTable);
  const projRows = userId
    ? await db
        .select()
        .from(erenProjectMemoriesTable)
        .where(eq(erenProjectMemoriesTable.userId, userId))
    : await db.select().from(erenProjectMemoriesTable);

  let purged = 0;
  for (const row of [...userRows, ...projRows]) {
    if (isMemoryExpired(row.expiresAt, nowMs)) {
      const res = await deleteMemoryForUser(row.userId, row.id);
      if (res.deleted) purged += 1;
    }
  }
  return purged;
}

export async function markMemoriesUsed(
  userId: string,
  items: Array<{ id: string; memoryTable: "user" | "project" }>,
): Promise<void> {
  if (items.length === 0) return;
  const now = new Date();
  const userIds = items
    .filter((i) => i.memoryTable === "user")
    .map((i) => i.id);
  const projIds = items
    .filter((i) => i.memoryTable === "project")
    .map((i) => i.id);

  for (const id of userIds) {
    const [existing] = await db
      .select({ usageCount: erenUserMemoriesTable.usageCount })
      .from(erenUserMemoriesTable)
      .where(
        and(
          eq(erenUserMemoriesTable.id, id),
          eq(erenUserMemoriesTable.userId, userId),
        ),
      )
      .limit(1);
    if (existing) {
      await db
        .update(erenUserMemoriesTable)
        .set({
          usageCount: (existing.usageCount ?? 0) + 1,
          lastUsedAt: now,
        })
        .where(
          and(
            eq(erenUserMemoriesTable.id, id),
            eq(erenUserMemoriesTable.userId, userId),
          ),
        );
    }
  }

  for (const id of projIds) {
    const [existing] = await db
      .select({ usageCount: erenProjectMemoriesTable.usageCount })
      .from(erenProjectMemoriesTable)
      .where(
        and(
          eq(erenProjectMemoriesTable.id, id),
          eq(erenProjectMemoriesTable.userId, userId),
        ),
      )
      .limit(1);
    if (existing) {
      await db
        .update(erenProjectMemoriesTable)
        .set({
          usageCount: (existing.usageCount ?? 0) + 1,
          lastUsedAt: now,
        })
        .where(
          and(
            eq(erenProjectMemoriesTable.id, id),
            eq(erenProjectMemoriesTable.userId, userId),
          ),
        );
    }
  }
}
