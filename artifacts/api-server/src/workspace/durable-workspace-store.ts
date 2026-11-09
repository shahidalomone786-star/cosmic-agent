import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { and, db, eq, workspaceFilesTable } from "@workspace/db";

function recordId(userId: string, projectId: string, relPath: string): string {
  return `${userId}::${projectId}::${relPath}`;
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
