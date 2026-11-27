import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { logger } from "../lib/logger";
import {
  deleteDurableUndoManifest,
  loadDurableUndoManifest,
  persistDurableUndoManifest,
} from "../workspace/durable-workspace-store";
import {
  assertWorkspacePath,
  ensureWorkspace,
  readWorkspaceFile,
  removeWorkspacePath,
  safeWorkspaceRelative,
  writeWorkspaceFile,
} from "../workspace/local-workspace";
import { invalidateWorkspaceLanguageServiceFile } from "./eren-code-intel";
import {
  EREN_SOFT_UNDO_BYTES,
  EREN_SOFT_UNDO_FILES,
  type ErenUndoFileEntry,
  type ErenUndoManifest,
  type ErenUndoResult,
} from "./eren-types";

const memoryUndoStore = new Map<string, ErenUndoManifest>();

export function sha256Text(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

/**
 * Clears the in-memory undo cache to simulate a cloud container restart in tests.
 * Manifests must reload cleanly from `durable-workspace-store.ts`.
 */
export function clearUndoMemoryCacheForTest(sessionId?: string): void {
  if (sessionId) {
    memoryUndoStore.delete(sessionId);
  } else {
    memoryUndoStore.clear();
  }
}

async function loadOrInitManifest(input: {
  sessionId: string;
  ownerId: string;
  workspaceOwnerId: string;
  projectId: string;
}): Promise<ErenUndoManifest> {
  const existingMem = memoryUndoStore.get(input.sessionId);
  if (existingMem && existingMem.ownerId === input.ownerId) {
    return existingMem;
  }
  try {
    const raw = await loadDurableUndoManifest(input.ownerId, input.sessionId);
    if (raw) {
      const parsed = JSON.parse(raw) as ErenUndoManifest;
      if (parsed && parsed.sessionId === input.sessionId && parsed.ownerId === input.ownerId) {
        memoryUndoStore.set(input.sessionId, parsed);
        return parsed;
      }
    }
  } catch {
    // Initialize fresh manifest
  }
  const fresh: ErenUndoManifest = {
    sessionId: input.sessionId,
    ownerId: input.ownerId,
    workspaceOwnerId: input.workspaceOwnerId,
    projectId: input.projectId,
    createdAt: new Date().toISOString(),
    totalBytes: 0,
    entries: {},
    prunedCount: 0,
    prunedPaths: [],
    oversizedSkippedPaths: [],
    nextSeq: 1,
  };
  memoryUndoStore.set(input.sessionId, fresh);
  return fresh;
}

async function persistManifest(manifest: ErenUndoManifest): Promise<void> {
  memoryUndoStore.set(manifest.sessionId, manifest);
  await persistDurableUndoManifest(
    manifest.ownerId,
    manifest.sessionId,
    JSON.stringify(manifest),
  );
}

async function fileExistsInWorkspace(
  workspaceOwnerId: string,
  projectId: string,
  safeRelPath: string,
): Promise<boolean> {
  const base = await ensureWorkspace(workspaceOwnerId, projectId);
  const abs = path.join(base, safeRelPath);
  try {
    const stat = await fs.lstat(abs);
    if (stat.isSymbolicLink()) {
      await assertWorkspacePath(base, safeRelPath, true);
    }
    return stat.isFile();
  } catch {
    return false;
  }
}

function evictOldestUndoEntry(manifest: ErenUndoManifest): ErenUndoFileEntry | null {
  const entries = Object.values(manifest.entries);
  if (entries.length === 0) return null;
  entries.sort((a, b) => {
    const seqA = a.seq ?? Number.MAX_SAFE_INTEGER;
    const seqB = b.seq ?? Number.MAX_SAFE_INTEGER;
    if (seqA !== seqB) return seqA - seqB;
    return a.recordedAt.localeCompare(b.recordedAt);
  });
  const oldest = entries[0]!;
  delete manifest.entries[oldest.path];
  manifest.totalBytes = Math.max(0, manifest.totalBytes - (oldest.byteLength ?? 0));
  manifest.prunedCount = (manifest.prunedCount ?? 0) + 1;
  if (!Array.isArray(manifest.prunedPaths)) {
    manifest.prunedPaths = [];
  }
  manifest.prunedPaths.push(oldest.path);
  return oldest;
}

/**
 * Records a pre-run baseline snapshot in the cloud-durable undo store.
 * Enforces rolling soft limits (`maxUndoFiles` / `maxUndoBytes`) by gracefully
 * pruning the oldest snapshot entries instead of hard-crashing the run.
 */
export async function recordUndoBaselineBeforeChange(input: {
  sessionId: string;
  ownerId: string;
  workspaceOwnerId: string;
  projectId: string;
  relativePath: string;
  maxUndoFiles?: number;
  maxUndoBytes?: number;
}): Promise<ErenUndoFileEntry> {
  const safePath = safeWorkspaceRelative(input.relativePath);
  const manifest = await loadOrInitManifest(input);
  if (Object.hasOwn(manifest.entries, safePath)) {
    return manifest.entries[safePath]!;
  }

  const maxFiles = Math.max(1, input.maxUndoFiles ?? EREN_SOFT_UNDO_FILES);
  const maxBytes = Math.max(1, input.maxUndoBytes ?? EREN_SOFT_UNDO_BYTES);
  const seq = manifest.nextSeq ?? Object.keys(manifest.entries).length + 1;
  manifest.nextSeq = seq + 1;

  // Rolling soft cap on file count: prune oldest snapshots to make room
  while (Object.keys(manifest.entries).length >= maxFiles) {
    const evicted = evictOldestUndoEntry(manifest);
    if (!evicted) break;
    logger.info(
      { sessionId: manifest.sessionId, evictedPath: evicted.path, reason: "soft_file_limit" },
      "Pruned oldest undo snapshot entry under rolling soft file limit",
    );
  }

  const exists = await fileExistsInWorkspace(
    input.workspaceOwnerId,
    input.projectId,
    safePath,
  );
  let entry: ErenUndoFileEntry;
  if (exists) {
    const current = await readWorkspaceFile(
      input.workspaceOwnerId,
      input.projectId,
      safePath,
    );
    const byteLength = Buffer.byteLength(current.content, "utf8");
    const contentHash = sha256Text(current.content);

    if (byteLength > maxBytes) {
      // Single file exceeds entire soft byte budget: never hard-crash the run.
      // Record metadata with oversizedSkipped=true so newer edits continue cleanly.
      if (!Array.isArray(manifest.oversizedSkippedPaths)) {
        manifest.oversizedSkippedPaths = [];
      }
      if (!manifest.oversizedSkippedPaths.includes(safePath)) {
        manifest.oversizedSkippedPaths.push(safePath);
      }
      entry = {
        path: safePath,
        existed: true,
        content: null,
        sha256: contentHash,
        byteLength: 0,
        recordedAt: new Date().toISOString(),
        seq,
        oversizedSkipped: true,
      };
      logger.warn(
        { sessionId: manifest.sessionId, path: safePath, byteLength, maxBytes },
        "Single file exceeds soft undo byte budget; skipped storing baseline body without crashing run",
      );
    } else {
      // Rolling soft cap on byte budget: prune oldest entries until new snapshot fits
      while (
        manifest.totalBytes + byteLength > maxBytes &&
        Object.keys(manifest.entries).length > 0
      ) {
        const evicted = evictOldestUndoEntry(manifest);
        if (!evicted) break;
        logger.info(
          {
            sessionId: manifest.sessionId,
            evictedPath: evicted.path,
            freedBytes: evicted.byteLength,
            reason: "soft_byte_limit",
          },
          "Pruned oldest undo snapshot entry under rolling soft byte budget",
        );
      }

      entry = {
        path: safePath,
        existed: true,
        content: current.content,
        sha256: contentHash,
        byteLength,
        recordedAt: new Date().toISOString(),
        seq,
      };
      manifest.totalBytes += byteLength;
    }
  } else {
    entry = {
      path: safePath,
      existed: false,
      content: null,
      sha256: null,
      byteLength: 0,
      recordedAt: new Date().toISOString(),
      seq,
    };
  }

  manifest.entries[safePath] = entry;
  await persistManifest(manifest);
  return entry;
}

/**
 * Records a pre-command baseline snapshot when a file was modified, created, or
 * deleted externally (e.g. via `run_command` shell execution).
 */
export async function recordUndoBaselineSnapshot(input: {
  sessionId: string;
  ownerId: string;
  workspaceOwnerId: string;
  projectId: string;
  relativePath: string;
  existed: boolean;
  content: string | null;
  sha256?: string | null;
  maxUndoFiles?: number;
  maxUndoBytes?: number;
}): Promise<ErenUndoFileEntry> {
  const safePath = safeWorkspaceRelative(input.relativePath);
  const manifest = await loadOrInitManifest(input);
  if (Object.hasOwn(manifest.entries, safePath)) {
    return manifest.entries[safePath]!;
  }

  const maxFiles = Math.max(1, input.maxUndoFiles ?? EREN_SOFT_UNDO_FILES);
  const maxBytes = Math.max(1, input.maxUndoBytes ?? EREN_SOFT_UNDO_BYTES);
  const seq = manifest.nextSeq ?? Object.keys(manifest.entries).length + 1;
  manifest.nextSeq = seq + 1;

  while (Object.keys(manifest.entries).length >= maxFiles) {
    const evicted = evictOldestUndoEntry(manifest);
    if (!evicted) break;
  }

  let entry: ErenUndoFileEntry;
  if (input.existed) {
    const text = input.content ?? "";
    const byteLength = Buffer.byteLength(text, "utf8");
    const contentHash = input.sha256 ?? sha256Text(text);
    if (byteLength > maxBytes) {
      if (!Array.isArray(manifest.oversizedSkippedPaths)) {
        manifest.oversizedSkippedPaths = [];
      }
      if (!manifest.oversizedSkippedPaths.includes(safePath)) {
        manifest.oversizedSkippedPaths.push(safePath);
      }
      entry = {
        path: safePath,
        existed: true,
        content: null,
        sha256: contentHash,
        byteLength: 0,
        recordedAt: new Date().toISOString(),
        seq,
        oversizedSkipped: true,
      };
    } else {
      while (
        manifest.totalBytes + byteLength > maxBytes &&
        Object.keys(manifest.entries).length > 0
      ) {
        const evicted = evictOldestUndoEntry(manifest);
        if (!evicted) break;
      }
      entry = {
        path: safePath,
        existed: true,
        content: text,
        sha256: contentHash,
        byteLength,
        recordedAt: new Date().toISOString(),
        seq,
      };
      manifest.totalBytes += byteLength;
    }
  } else {
    entry = {
      path: safePath,
      existed: false,
      content: null,
      sha256: null,
      byteLength: 0,
      recordedAt: new Date().toISOString(),
      seq,
    };
  }

  manifest.entries[safePath] = entry;
  await persistManifest(manifest);
  return entry;
}

export async function getUndoManifest(
  ownerId: string,
  sessionId: string,
): Promise<ErenUndoManifest | undefined> {
  const mem = memoryUndoStore.get(sessionId);
  if (mem && mem.ownerId === ownerId) return mem;
  try {
    const raw = await loadDurableUndoManifest(ownerId, sessionId);
    if (raw) {
      const parsed = JSON.parse(raw) as ErenUndoManifest;
      if (parsed && parsed.sessionId === sessionId && parsed.ownerId === ownerId) {
        memoryUndoStore.set(sessionId, parsed);
        return parsed;
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export async function deleteUndoManifest(
  ownerId: string,
  sessionId: string,
): Promise<void> {
  memoryUndoStore.delete(sessionId);
  await deleteDurableUndoManifest(ownerId, sessionId);
}

export async function undoRun(
  sessionId: string,
  ownerId?: string,
): Promise<ErenUndoResult> {
  let manifest: ErenUndoManifest | undefined;
  if (ownerId) {
    manifest = await getUndoManifest(ownerId, sessionId);
  } else {
    manifest = memoryUndoStore.get(sessionId);
  }
  if (!manifest) {
    throw new Error(`No undo snapshot found for Eren session '${sessionId}'.`);
  }

  const restoredFiles: string[] = [];
  const deletedCreatedFiles: string[] = [];
  const entries = Object.values(manifest.entries);

  // First remove files that did not exist before the run (e.g. rename destinations or newly created files)
  for (const entry of entries.filter((item) => !item.existed)) {
    const safePath = safeWorkspaceRelative(entry.path);
    const existsNow = await fileExistsInWorkspace(
      manifest.workspaceOwnerId,
      manifest.projectId,
      safePath,
    );
    if (existsNow) {
      await removeWorkspacePath(
        manifest.workspaceOwnerId,
        manifest.projectId,
        safePath,
      );
      invalidateWorkspaceLanguageServiceFile(
        manifest.workspaceOwnerId,
        manifest.projectId,
        safePath,
      );
    }
    const stillExists = await fileExistsInWorkspace(
      manifest.workspaceOwnerId,
      manifest.projectId,
      safePath,
    );
    if (stillExists) {
      throw new Error(`Undo verification failed: created file '${safePath}' still exists.`);
    }
    deletedCreatedFiles.push(safePath);
  }

  // Next restore all files that existed before the run and verify exact SHA-256 hash match
  for (const entry of entries.filter((item) => item.existed && !item.oversizedSkipped)) {
    const safePath = safeWorkspaceRelative(entry.path);
    const expectedContent = entry.content ?? "";
    const expectedHash = entry.sha256 ?? sha256Text(expectedContent);
    await writeWorkspaceFile(
      manifest.workspaceOwnerId,
      manifest.projectId,
      safePath,
      expectedContent,
    );
    invalidateWorkspaceLanguageServiceFile(
      manifest.workspaceOwnerId,
      manifest.projectId,
      safePath,
    );
    const restored = await readWorkspaceFile(
      manifest.workspaceOwnerId,
      manifest.projectId,
      safePath,
    );
    const actualHash = sha256Text(restored.content);
    if (actualHash !== expectedHash) {
      throw new Error(
        `Undo SHA-256 verification failed for '${safePath}': expected ${expectedHash}, got ${actualHash}.`,
      );
    }
    restoredFiles.push(safePath);
  }

  return {
    sessionId: manifest.sessionId,
    status: "undone",
    restoredFiles: restoredFiles.sort(),
    deletedCreatedFiles: deletedCreatedFiles.sort(),
    hashesVerified: true,
    undoneAt: new Date().toISOString(),
  };
}
