import { promises as fs } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  findReferencedProjectPaths,
  normalizeRufloRelativePath,
} from "../ruflo/ruflo-path";
import {
  deleteDurableWorkspacePath,
  persistWorkspaceDirectoryRecord,
  persistWorkspaceFileRecord,
  renameDurableWorkspacePath,
  restoreWorkspaceFromDurableStoreIfNeeded,
} from "./durable-workspace-store";

const blocked =
  /(^|\/)(\.git|node_modules|\.env(?:\..*)?|\.npmrc|\.netrc|\.aws|\.ssh|id_rsa(?:\..+)?|id_ed25519(?:\..+)?|secrets?|credentials?|(?:secrets?|credentials?|client[-_]?secret|service[-_]?account|auth[-_]?secret|private[-_]?key|keystore)(?:[._-][a-z0-9._-]+)?\.(?:json|ya?ml|toml|ini|txt|conf|cfg|xml|properties|env))(\/|$)|(^|\/).*?\.(pem|key|p12|pfx|crt|jks)$/i;
const binary = /\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|tar|woff2?|mp[34-9]|exe|dll|so|dylib)$/i;
const disallowedAssetExtensions = /\.(exe|dll|so|dylib|bat|cmd|msi|com|scr|vbs|ps1|sh|bash|zsh)$/i;
const ASSET_MIME_MAP: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tar": "application/x-tar",
  ".csv": "text/csv; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
};
const SAFE_INLINE_MEDIA_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".avif",
  ".bmp",
  ".mp4",
  ".webm",
  ".mp3",
  ".wav",
  ".ogg",
]);

export type WorkspaceFile = { path: string; type: "file" | "directory"; size?: number; modifiedAt?: string };
export type WorkspaceInspection = {
  structure: WorkspaceFile[];
  relevantFiles: string[];
  entryPoints: string[];
  dependencies: { name: string; version: string; kind: "dependency" | "devDependency" }[];
  filesRead: string[];
  context: string;
};

export function workspacePath(userId: string, projectId: string): string {
  const clean = (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80) || "default";
  return path.join(workspaceRoot(), clean(userId), clean(projectId));
}

export function safeWorkspaceRelative(input: string): string {
  if (typeof input !== "string" || input.includes("\0")) throw new Error("Unsafe workspace path rejected.");
  const decoded = decodePathForValidation(input);
  const normalizedInput = decoded.replaceAll("\\", "/");
  const segments = normalizedInput.split("/");
  const normalized = path.posix.normalize(normalizedInput);
  if (
    !normalized ||
    normalized === "." ||
    normalizedInput.startsWith("/") ||
    normalizedInput.startsWith("\\") ||
    segments.includes("..") ||
    normalized.startsWith("../") ||
    normalized === ".." ||
    path.isAbsolute(input) ||
    path.win32.isAbsolute(input) ||
    blocked.test(normalized) ||
    binary.test(normalized)
  ) {
    throw new Error("Unsafe workspace path rejected.");
  }
  return normalized;
}

export async function ensureWorkspace(userId: string, projectId: string): Promise<string> {
  const directory = workspacePath(userId, projectId);
  const root = workspaceRoot();
  await fs.mkdir(root, { recursive: true });
  await fs.mkdir(directory, { recursive: true });
  const verified = await assertWorkspacePath(root, path.relative(root, directory), true);
  await restoreWorkspaceFromDurableStoreIfNeeded(userId, projectId, verified);
  return verified;
}

export async function listWorkspace(userId: string, projectId: string, relative = ""): Promise<WorkspaceFile[]> {
  const base = await ensureWorkspace(userId, projectId);
  const safe = relative ? safeWorkspaceRelative(relative) : "";
  const directory = safe ? await assertWorkspacePath(base, safe, true) : base;
  const entries = await fs.readdir(directory, { withFileTypes: true });
  return Promise.all(entries.sort((a, b) => a.name.localeCompare(b.name)).filter((entry) => {
    const candidate = path.posix.join(safe.replaceAll("\\", "/"), entry.name);
    return !blocked.test(candidate) && !entry.isSymbolicLink();
  }).map(async (entry) => {
    const relativePath = path.posix.join(safe.replaceAll("\\", "/"), entry.name);
    if (entry.isDirectory()) return { path: relativePath, type: "directory" as const };
    const stat = await fs.stat(path.join(directory, entry.name));
    return { path: relativePath, type: "file" as const, size: stat.size, modifiedAt: stat.mtime.toISOString() };
  }));
}

export function safeWorkspaceAssetRelative(input: string): string {
  if (typeof input !== "string" || input.includes("\0")) throw new Error("Unsafe workspace path rejected.");
  const decoded = decodePathForValidation(input);
  const normalizedInput = decoded.replaceAll("\\", "/");
  const segments = normalizedInput.split("/");
  const normalized = path.posix.normalize(normalizedInput);
  if (
    !normalized ||
    normalized === "." ||
    normalizedInput.startsWith("/") ||
    normalizedInput.startsWith("\\") ||
    segments.includes("..") ||
    normalized.startsWith("../") ||
    normalized === ".." ||
    path.isAbsolute(input) ||
    path.win32.isAbsolute(input) ||
    blocked.test(normalized) ||
    disallowedAssetExtensions.test(normalized)
  ) {
    throw new Error("Unsafe workspace asset path rejected.");
  }
  return normalized;
}

export async function getWorkspaceAssetFile(
  userId: string,
  projectId: string,
  relative: string,
): Promise<{
  path: string;
  filename: string;
  absolute: string;
  size: number;
  mimeType: string;
  isSafeInlineMedia: boolean;
}> {
  const base = await ensureWorkspace(userId, projectId);
  const safe = safeWorkspaceAssetRelative(relative);
  const absolute = await assertWorkspacePath(base, safe, true);
  const stat = await fs.lstat(absolute);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error("Only regular workspace files can be downloaded.");
  }
  if (stat.size > 100 * 1024 * 1024) {
    throw new Error("Workspace artifact exceeds maximum download size (100 MB).");
  }
  const ext = path.posix.extname(safe).toLowerCase();
  const mimeType = ASSET_MIME_MAP[ext] ?? "application/octet-stream";
  const filename = path.posix.basename(safe).replace(/[\r\n"\\]/g, "_") || "artifact.bin";
  return {
    path: safe,
    filename,
    absolute,
    size: stat.size,
    mimeType,
    isSafeInlineMedia: SAFE_INLINE_MEDIA_EXTS.has(ext),
  };
}

export async function readWorkspaceFile(userId: string, projectId: string, relative: string): Promise<{ path: string; content: string; size: number }> {
  const base = await ensureWorkspace(userId, projectId);
  const safe = safeWorkspaceRelative(relative);
  const absolute = await assertWorkspacePath(base, safe, true);
  const stat = await fs.stat(absolute);
  if (!stat.isFile()) throw new Error("Only regular text files can be read.");
  if (stat.size > 500_000) throw new Error("Workspace file is too large to read.");
  const content = await fs.readFile(absolute, "utf8");
  return { path: safe, content, size: Buffer.byteLength(content) };
}

export async function writeWorkspaceFile(userId: string, projectId: string, relative: string, content: string): Promise<WorkspaceFile> {
  if (typeof content !== "string" || Buffer.byteLength(content) > 500_000) throw new Error("Workspace files must be text smaller than 500 KB.");
  const base = await ensureWorkspace(userId, projectId);
  const safe = safeWorkspaceRelative(relative);
  assertWritablePath(safe);
  const absolute = path.join(base, safe);
  await assertWorkspacePath(base, safe, await pathExists(absolute));
  await assertWorkspacePath(base, path.dirname(safe), false);
  await fs.mkdir(path.dirname(absolute), { recursive: true });
  await assertWorkspacePath(base, path.dirname(safe), false);
  const temporary = `${absolute}.cosmic-${process.pid}-${Date.now()}.tmp`;
  await fs.writeFile(temporary, content, "utf8");
  await assertWorkspacePath(base, path.dirname(safe), true);
  await fs.rename(temporary, absolute);
  await persistWorkspaceFileRecord(userId, projectId, safe, content);
  const stat = await fs.stat(await assertWorkspacePath(base, safe, true));
  return { path: safe, type: "file", size: stat.size, modifiedAt: stat.mtime.toISOString() };
}

export async function removeWorkspacePath(userId: string, projectId: string, relative: string): Promise<void> {
  const base = await ensureWorkspace(userId, projectId);
  const safe = safeWorkspaceRelative(relative);
  assertWritablePath(safe);
  const absolute = await assertWorkspacePath(base, safe, false);
  if (await pathExists(absolute)) await assertWorkspacePath(base, safe, true);
  await assertWorkspacePath(base, path.dirname(safe), true);
  if (await pathExists(absolute)) await assertWorkspacePath(base, safe, true);
  await fs.rm(absolute, { recursive: true, force: false });
  await deleteDurableWorkspacePath(userId, projectId, safe);
}

export async function createWorkspaceDirectory(userId: string, projectId: string, relative: string): Promise<void> {
  const base = await ensureWorkspace(userId, projectId);
  const safe = safeWorkspaceRelative(relative);
  assertWritablePath(safe);
  const absolute = path.join(base, safe);
  await assertWorkspacePath(base, safe, await pathExists(absolute));
  await assertWorkspacePath(base, path.dirname(safe), true);
  await fs.mkdir(absolute, { recursive: true });
  await assertWorkspacePath(base, safe, true);
  await persistWorkspaceDirectoryRecord(userId, projectId, safe);
}

export async function renameWorkspacePath(userId: string, projectId: string, from: string, to: string): Promise<void> {
  const base = await ensureWorkspace(userId, projectId);
  const source = safeWorkspaceRelative(from);
  const target = safeWorkspaceRelative(to);
  assertWritablePath(source);
  assertWritablePath(target);
  const absoluteSource = path.join(base, source);
  const absoluteTarget = path.join(base, target);
  await assertWorkspacePath(base, source, await pathExists(absoluteSource));
  await assertWorkspacePath(base, target, await pathExists(absoluteTarget));
  await fs.mkdir(path.dirname(absoluteTarget), { recursive: true });
  await assertWorkspacePath(base, path.dirname(target), true);
  await assertWorkspacePath(base, source, await pathExists(absoluteSource));
  await assertWorkspacePath(base, target, await pathExists(absoluteTarget));
  await fs.rename(absoluteSource, absoluteTarget);
  await renameDurableWorkspacePath(userId, projectId, source, target);
}

/**
 * Resolve a workspace-relative path only after checking every existing
 * ancestor. The final component is followed for reads and deliberately not
 * followed for replacement/removal/rename so an internal symlink can be
 * safely replaced or moved without ever following an external target.
 */
export async function assertWorkspacePath(base: string, relative: string, followFinal: boolean): Promise<string> {
  const canonicalBase = await fs.realpath(base);
  const absolute = path.resolve(base, relative);
  if (!isWithin(canonicalBase, absolute)) throw new Error("Workspace path escaped its boundary.");

  // "." identifies the workspace root itself. Treat it as the final
  // directory so callers can validate a top-level create/save parent without
  // accidentally checking the workspace's parent directory.
  const candidate = followFinal || relative === "." || relative === "" ? absolute : path.dirname(absolute);
  const existing = await nearestExistingPath(candidate);
  const canonicalExisting = await fs.realpath(existing);
  if (!isWithin(canonicalBase, canonicalExisting)) throw new Error("Workspace symlink escaped its boundary.");
  if (followFinal) {
    const canonicalTarget = await fs.realpath(absolute);
    if (!isWithin(canonicalBase, canonicalTarget)) throw new Error("Workspace symlink escaped its boundary.");
  }
  return absolute;
}

function assertWritablePath(relative: string): void {
  if (blocked.test(relative)) throw new Error("Protected secret or infrastructure paths cannot be changed.");
}

export async function searchWorkspace(userId: string, projectId: string, query: string): Promise<Array<{ path: string; line: number; context: string }>> {
  const results: Array<{ path: string; line: number; context: string }> = [];
  const walk = async (relative: string): Promise<void> => {
    for (const item of await listWorkspace(userId, projectId, relative)) {
      if (item.type === "directory") await walk(item.path);
      else if (item.size && item.size <= 240_000) {
        const file = await readWorkspaceFile(userId, projectId, item.path);
        file.content.split("\n").forEach((line, index) => {
          if (line.toLowerCase().includes(query.toLowerCase())) results.push({ path: item.path, line: index + 1, context: line.slice(0, 300) });
        });
      }
    }
  };
  if (!query.trim()) return [];
  await walk("");
  return results.slice(0, 100);
}

export async function inspectWorkspace(userId: string, projectId: string, requestedPaths: string[] = [], request = ""): Promise<WorkspaceInspection> {
  const structure: WorkspaceFile[] = [];
  const walk = async (relative: string): Promise<void> => {
    if (structure.length >= 500) return;
    for (const entry of await listWorkspace(userId, projectId, relative)) {
      structure.push(entry);
      if (entry.type === "directory") await walk(entry.path);
      if (structure.length >= 500) return;
    }
  };
  await walk("");
  const filePaths = structure.filter((entry) => entry.type === "file").map((entry) => entry.path);
  const knownByNormalizedPath = new Map<string, string>();
  for (const item of filePaths) {
    const normalized = normalizeRufloRelativePath(item);
    if (normalized && !knownByNormalizedPath.has(normalized)) knownByNormalizedPath.set(normalized, item);
  }
  const explicit = requestedPaths
    .map((item) => safeWorkspaceRelative(item))
    .map((item) => knownByNormalizedPath.get(normalizeRufloRelativePath(item) ?? ""))
    .filter((item): item is string => Boolean(item));
  const taskNamed = findTaskNamedFiles(filePaths, request);
  const searchTerms = request.toLowerCase().match(/[a-z][a-z0-9_-]{2,}/g) ?? [];
  const matches = new Set<string>();
  for (const term of [...new Set(searchTerms)].slice(0, 12)) {
    for (const result of await searchWorkspace(userId, projectId, term)) matches.add(result.path);
  }
  const entryPoints = filePaths.filter((item) =>
    /(^|\/)(index\.html|package\.json|vite\.config\.[cm]?[jt]s|tsconfig\.json|src\/(main|app)\.[cm]?[jt]sx?|app\.[cm]?js|style\.css|styles\.css|readme(?:\.md)?)$/i.test(item),
  );
  const candidateFiles = [...new Set([...explicit, ...taskNamed, ...entryPoints, ...matches])].slice(0, 20);
  const relevantFiles: string[] = [];
  const queued = [...candidateFiles];
  const queuedPaths = new Set(candidateFiles.map((item) => normalizeRufloRelativePath(item)).filter(Boolean));
  const filesRead: string[] = [];
  const snippets: string[] = [];
  const dependencies: WorkspaceInspection["dependencies"] = [];
  while (queued.length && filesRead.length < 20) {
    const requested = queued.shift()!;
    const normalized = normalizeRufloRelativePath(requested);
    const item = normalized ? knownByNormalizedPath.get(normalized) : undefined;
    if (!item || relevantFiles.includes(item)) continue;
    try {
      const file = await readWorkspaceFile(userId, projectId, item);
      relevantFiles.push(file.path);
      filesRead.push(file.path);
      snippets.push(`### FILE: ${file.path}\n${file.content.slice(0, 12_000)}`);
      if (file.path === "package.json" || file.path.endsWith("/package.json")) {
        try {
          const manifest = JSON.parse(file.content) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
          for (const kind of ["dependency", "devDependency"] as const) {
            const values = kind === "dependency" ? manifest.dependencies : manifest.devDependencies;
            for (const [name, version] of Object.entries(values ?? {})) dependencies.push({ name, version, kind });
          }
        } catch {
          snippets.push("Manifest is not valid JSON.");
        }
      }
      if (filesRead.length < 20) {
        const newReferences: string[] = [];
        for (const reference of findReferencedProjectPaths(file.path, file.content, filePaths)) {
          const referenceKey = normalizeRufloRelativePath(reference);
          if (referenceKey && !queuedPaths.has(referenceKey)) {
            queuedPaths.add(referenceKey);
            newReferences.push(reference);
          }
        }
        queued.unshift(...newReferences);
      }
    } catch {
      // A file can disappear between the bounded listing and the read. It is
      // intentionally omitted rather than represented as fabricated context.
    }
  }
  const structureText = structure.slice(0, 300).map((item) => `${item.type === "directory" ? "DIR " : "FILE"} ${item.path}`).join("\n") || "(empty workspace)";
  const dependencyText = dependencies.length ? dependencies.map((item) => `${item.name}@${item.version} (${item.kind})`).join(", ") : "(none discovered)";
  return {
    structure,
    relevantFiles,
    entryPoints,
    dependencies: dependencies.slice(0, 120),
    filesRead,
    context: `RELEVANT FILE CONTENT\n${snippets.join("\n\n") || "(no readable source files yet)"}\n\nPROJECT STRUCTURE\n${structureText}\n\nENTRY POINTS\n${entryPoints.join(", ") || "(none discovered)"}\n\nDEPENDENCIES\n${dependencyText}`.slice(0, 64_000),
  };
}

function findTaskNamedFiles(filePaths: string[], request: string): string[] {
  const task = request.replaceAll("\\", "/").toLowerCase();
  const matches = filePaths.filter((file) => {
    const candidate = file.toLowerCase();
    const index = task.indexOf(candidate);
    if (index < 0) return false;
    const before = task[index - 1] ?? " ";
    const after = task[index + candidate.length] ?? " ";
    return !/[a-z0-9_.-]/i.test(before) && !/[a-z0-9_.-]/i.test(after);
  });
  if (matches.length) return matches;

  const byBasename = new Map<string, string[]>();
  for (const file of filePaths) {
    const basename = path.posix.basename(file).toLowerCase();
    byBasename.set(basename, [...(byBasename.get(basename) ?? []), file]);
  }
  const mentioned: string[] = [];
  for (const [basename, candidates] of byBasename) {
    if (candidates.length !== 1) continue;
    const index = task.indexOf(basename);
    if (index < 0) continue;
    const before = task[index - 1] ?? " ";
    const after = task[index + basename.length] ?? " ";
    if (!/[a-z0-9_.-]/i.test(before) && !/[a-z0-9_.-]/i.test(after)) {
      mentioned.push(candidates[0]!);
    }
  }
  return mentioned;
}

export function changeStats(original: string, proposed: string) {
  const oldLines = original.split("\n");
  const newLines = proposed.split("\n");
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix++;
  let suffix = 0;
  while (suffix < oldLines.length - prefix && suffix < newLines.length - prefix && oldLines[oldLines.length - suffix - 1] === newLines[newLines.length - suffix - 1]) suffix++;
  return { removedLines: oldLines.length - prefix - suffix, addedLines: newLines.length - prefix - suffix };
}

export function workspaceProposalId(files: Array<{ path: string; proposedCode: string }>, workspaceIdentity = ""): string {
  return createHash("sha256").update(`${workspaceIdentity}\n${files.map((file) => `${file.path}\0${"operation" in file ? String(file.operation) : ""}\0${"fromPath" in file ? String(file.fromPath ?? "") : ""}\0${file.proposedCode}`).join("\n")}`).digest("hex").slice(0, 16);
}

function decodePathForValidation(input: string): string {
  let decoded = input;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let next: string;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      break;
    }
    if (next === decoded) break;
    decoded = next;
  }
  return decoded;
}

async function nearestExistingPath(target: string): Promise<string> {
  let current = path.resolve(target);
  while (true) {
    try {
      await fs.lstat(current);
      return current;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) throw new Error("Workspace path could not be resolved.");
      current = parent;
    }
  }
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch {
    return false;
  }
}

function isWithin(base: string, candidate: string): boolean {
  const relative = path.relative(base, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function workspaceRoot(): string {
  return path.resolve(process.env.COSMIC_WORKSPACE_ROOT ?? path.join(process.cwd(), ".cosmic-workspaces"));
}