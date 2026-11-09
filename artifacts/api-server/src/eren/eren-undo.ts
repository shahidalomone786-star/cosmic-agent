import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  assertWorkspacePath,
  ensureWorkspace,
  readWorkspaceFile,
  removeWorkspacePath,
  safeWorkspaceRelative,
  writeWorkspaceFile,
} from "../workspace/local-workspace";
import {
  EREN_MAX_UNDO_BYTES,
  EREN_MAX_UNDO_FILES,
  type ErenUndoFileEntry,
  type ErenUndoManifest,
  type ErenUndoResult,
} from "./eren-types";

const memoryUndoStore = new Map<string, ErenUndoManifest>();

export function sha256Text(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function cleanSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80) || "default";
}

export function erenUndoRoot(): string {
  if (process.env.COSMIC_EREN_UNDO_DIR?.trim()) {
    return path.resolve(process.env.COSMIC_EREN_UNDO_DIR.trim());
  }
  const dataDir = process.env.COSMIC_DATA_DIR?.trim()
    ? path.resolve(process.env.COSMIC_DATA_DIR.trim())
    : path.resolve(process.cwd(), ".cosmic-data");
  return path.join(dataDir, "eren-undo");
}

export function erenUndoFilePath(ownerId: string, sessionId: string): string {
  return path.join(
    erenUndoRoot(),
    cleanSegment(ownerId),
    `${cleanSegment(sessionId)}.json`,
  );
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
  const file = erenUndoFilePath(input.ownerId, input.sessionId);
  try {
    const raw = await fs.readFile(file, "utf8");
    const parsed = JSON.parse(raw) as ErenUndoManifest;
    if (parsed && parsed.sessionId === input.sessionId && parsed.ownerId === input.ownerId) {
      memoryUndoStore.set(input.sessionId, parsed);
      return parsed;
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
  };
  memoryUndoStore.set(input.sessionId, fresh);
  return fresh;
}

async function persistManifest(manifest: ErenUndoManifest): Promise<void> {
  memoryUndoStore.set(manifest.sessionId, manifest);
  const target = erenUndoFilePath(manifest.ownerId, manifest.sessionId);
  await fs.mkdir(path.dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(temp, JSON.stringify(manifest, null, 2), "utf8");
  await fs.rename(temp, target);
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

  const maxFiles = input.maxUndoFiles ?? EREN_MAX_UNDO_FILES;
  const maxBytes = input.maxUndoBytes ?? EREN_MAX_UNDO_BYTES;

  if (Object.keys(manifest.entries).length >= maxFiles) {
    throw new Error(
      `Undo snapshot limit reached (max ${maxFiles} files per run). Finish or undo the current run before changing more files.`,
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
    if (manifest.totalBytes + byteLength > maxBytes) {
      throw new Error(
        `Undo snapshot byte budget exceeded (${manifest.totalBytes + byteLength} > ${maxBytes} bytes).`,
      );
    }
    entry = {
      path: safePath,
      existed: true,
      content: current.content,
      sha256: sha256Text(current.content),
      byteLength,
      recordedAt: new Date().toISOString(),
    };
    manifest.totalBytes += byteLength;
  } else {
    entry = {
      path: safePath,
      existed: false,
      content: null,
      sha256: null,
      byteLength: 0,
      recordedAt: new Date().toISOString(),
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
  const file = erenUndoFilePath(ownerId, sessionId);
  try {
    const raw = await fs.readFile(file, "utf8");
    const parsed = JSON.parse(raw) as ErenUndoManifest;
    if (parsed && parsed.sessionId === sessionId && parsed.ownerId === ownerId) {
      memoryUndoStore.set(sessionId, parsed);
      return parsed;
    }
  } catch {
    return undefined;
  }
  return undefined;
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
  for (const entry of entries.filter((item) => item.existed)) {
    const safePath = safeWorkspaceRelative(entry.path);
    const expectedContent = entry.content ?? "";
    const expectedHash = entry.sha256 ?? sha256Text(expectedContent);
    await writeWorkspaceFile(
      manifest.workspaceOwnerId,
      manifest.projectId,
      safePath,
      expectedContent,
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
