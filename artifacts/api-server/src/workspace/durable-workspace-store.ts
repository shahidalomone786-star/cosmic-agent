import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { and, db, eq, workspaceFilesTable } from "@workspace/db";

export const DURABLE_UNDO_PROJECT_ID = "__eren_undo__";
export const DURABLE_UNDO_RECORD_TYPE = "undo_manifest";

const fallbackDurableUndoMap = new Map<string, string>();

function recordId(userId: string, projectId: string, relPath: string): string {
  return `${userId}::${projectId}::${relPath}`;
}

function undoRecordPath(sessionId: string): string {
  const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 100) || "default";
  return `eren-undo/${safeId}.json`;
}

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

const restoredWorkspacesInProcess = new Set<string>();

export function markWorkspaceNeedsRestore(userId: string, projectId: string): void {
  restoredWorkspacesInProcess.delete(`${userId}::${projectId}`);
}

export async function persistWorkspaceFileRecord(
  userId: string,
  projectId: string,
  relPath: string,
  content: string,
): Promise<void> {
  try {
    const id = recordId(userId, projectId, relPath);
    const hash = sha256(content);
    const size = Buffer.byteLength(content, "utf8");
    const now = new Date();
    await db
      .insert(workspaceFilesTable)
      .values({
        id,
        userId,
        projectId,
        path: relPath,
        type: "file",
        content,
        sha256: hash,
        size,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: workspaceFilesTable.id,
        set: {
          content,
          sha256: hash,
          size,
          type: "file",
          updatedAt: now,
        },
      });
  } catch {
    // Non-fatal if DB unavailable in unit test stub
  }
}

export async function persistWorkspaceDirectoryRecord(
  userId: string,
  projectId: string,
  relPath: string,
): Promise<void> {
  try {
    const id = recordId(userId, projectId, relPath);
    const now = new Date();
    await db
      .insert(workspaceFilesTable)
      .values({
        id,
        userId,
        projectId,
        path: relPath,
        type: "directory",
        content: "",
        sha256: "",
        size: 0,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: workspaceFilesTable.id,
        set: {
          type: "directory",
          updatedAt: now,
        },
      });
  } catch {
    // Non-fatal
  }
}

export async function deleteDurableWorkspacePath(
  userId: string,
  projectId: string,
  relPath: string,
): Promise<void> {
  try {
    const rows = await db
      .select()
      .from(workspaceFilesTable)
      .where(
        and(
          eq(workspaceFilesTable.userId, userId),
          eq(workspaceFilesTable.projectId, projectId),
        ),
      );
    for (const row of rows) {
      if (row.type === DURABLE_UNDO_RECORD_TYPE) continue;
      if (row.path === relPath || row.path.startsWith(`${relPath}/`)) {
        await db.delete(workspaceFilesTable).where(eq(workspaceFilesTable.id, row.id));
      }
    }
  } catch {
    // Non-fatal
  }
}

export async function renameDurableWorkspacePath(
  userId: string,
  projectId: string,
  fromRel: string,
  toRel: string,
): Promise<void> {
  try {
    const rows = await db
      .select()
      .from(workspaceFilesTable)
      .where(
        and(
          eq(workspaceFilesTable.userId, userId),
          eq(workspaceFilesTable.projectId, projectId),
        ),
      );
    for (const row of rows) {
      if (row.type === DURABLE_UNDO_RECORD_TYPE) continue;
      if (row.path === fromRel || row.path.startsWith(`${fromRel}/`)) {
        const suffix = row.path.slice(fromRel.length);
        const nextPath = `${toRel}${suffix}`;
        await db.delete(workspaceFilesTable).where(eq(workspaceFilesTable.id, row.id));
        await db.insert(workspaceFilesTable).values({
          id: recordId(userId, projectId, nextPath),
          userId,
          projectId,
          path: nextPath,
          type: row.type,
          content: row.content,
          sha256: row.sha256,
          size: row.size,
          updatedAt: new Date(),
        });
      }
    }
  } catch {
    // Non-fatal
  }
}

export async function restoreWorkspaceFromDurableStoreIfNeeded(
  userId: string,
  projectId: string,
  workspaceDir: string,
): Promise<void> {
  const key = `${userId}::${projectId}`;
  try {
    const existingEntries = await fs.readdir(workspaceDir).catch(() => []);
    if (existingEntries.length > 0 && restoredWorkspacesInProcess.has(key)) {
      return;
    }

    const rows = await db
      .select()
      .from(workspaceFilesTable)
      .where(
        and(
          eq(workspaceFilesTable.userId, userId),
          eq(workspaceFilesTable.projectId, projectId),
        ),
      );

    if (rows.length > 0) {
      for (const row of rows) {
        if (row.type === DURABLE_UNDO_RECORD_TYPE || projectId === DURABLE_UNDO_PROJECT_ID) continue;
        if (!row.path || row.path.includes("..") || path.isAbsolute(row.path)) continue;
        const target = path.resolve(workspaceDir, row.path);
        if (!target.startsWith(`${path.resolve(workspaceDir)}${path.sep}`)) continue;
        if (row.type === "directory") {
          await fs.mkdir(target, { recursive: true });
        } else {
          try {
            await fs.access(target);
          } catch {
            await fs.mkdir(path.dirname(target), { recursive: true });
            await fs.writeFile(target, row.content, "utf8");
          }
        }
      }
    }
    restoredWorkspacesInProcess.add(key);
  } catch {
    // Ignore restore errors
  }
}

export async function persistDurableUndoManifest(
  ownerId: string,
  sessionId: string,
  manifestJson: string,
): Promise<void> {
  const relPath = undoRecordPath(sessionId);
  const id = recordId(ownerId, DURABLE_UNDO_PROJECT_ID, relPath);
  const hash = sha256(manifestJson);
  const size = Buffer.byteLength(manifestJson, "utf8");
  const now = new Date();
  try {
    await db
      .insert(workspaceFilesTable)
      .values({
        id,
        userId: ownerId,
        projectId: DURABLE_UNDO_PROJECT_ID,
        path: relPath,
        type: DURABLE_UNDO_RECORD_TYPE,
        content: manifestJson,
        sha256: hash,
        size,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: workspaceFilesTable.id,
        set: {
          content: manifestJson,
          sha256: hash,
          size,
          type: DURABLE_UNDO_RECORD_TYPE,
          updatedAt: now,
        },
      });
    fallbackDurableUndoMap.set(id, manifestJson);
  } catch {
    fallbackDurableUndoMap.set(id, manifestJson);
  }
}

export async function loadDurableUndoManifest(
  ownerId: string,
  sessionId: string,
): Promise<string | null> {
  const relPath = undoRecordPath(sessionId);
  const id = recordId(ownerId, DURABLE_UNDO_PROJECT_ID, relPath);
  try {
    const rows = await db
      .select()
      .from(workspaceFilesTable)
      .where(
        and(
          eq(workspaceFilesTable.userId, ownerId),
          eq(workspaceFilesTable.projectId, DURABLE_UNDO_PROJECT_ID),
          eq(workspaceFilesTable.path, relPath),
        ),
      );
    const match = rows.find((r) => r.path === relPath);
    if (match && typeof match.content === "string" && match.content.length > 0) {
      return match.content;
    }
  } catch {
    // Fall through to in-process durable fallback
  }
  return fallbackDurableUndoMap.get(id) ?? null;
}

export async function deleteDurableUndoManifest(
  ownerId: string,
  sessionId: string,
): Promise<void> {
  const relPath = undoRecordPath(sessionId);
  const id = recordId(ownerId, DURABLE_UNDO_PROJECT_ID, relPath);
  fallbackDurableUndoMap.delete(id);
  try {
    await db.delete(workspaceFilesTable).where(eq(workspaceFilesTable.id, id));
  } catch {
    // Non-fatal
  }
}
