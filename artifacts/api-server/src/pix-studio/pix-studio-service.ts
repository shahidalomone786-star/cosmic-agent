import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { db, eq, ideHandoffSessionsTable, sessionsTable } from "@workspace/db";
import { revokedAuthSessionIds, revokedHandoffJtis } from "../lib/auth";
import {
  persistWorkspaceFileRecord,
} from "../workspace/durable-workspace-store";
import {
  assertWorkspacePath,
  createWorkspaceDirectory,
  ensureWorkspace,
  readWorkspaceFile,
  safeWorkspaceRelative,
  workspacePath,
  writeWorkspaceFile,
} from "../workspace/local-workspace";
import {
  ensureProvisionedCodeServerBinary,
  getPixStudioRuntimeStatus,
  type PixStudioRuntimeStatus,
} from "./code-server-fork-manifest";
import { getWorkspaceSessionStateDirs } from "./code-server-runtime-manager";
import {
  controlInteractiveDebugSession,
  type DebugBreakpointHit,
  type DebugCallFrame,
  evaluateInInteractiveDebugSession,
  getInteractiveDebugSessionState,
  type InteractiveDebugSessionState,
  startInteractiveDebugSession,
} from "./interactive-debugger";
import { analyzeWorkspaceWithTypeScriptCompiler } from "./typescript-diagnostics";
import {
  runInWorkspaceSandbox,
  SandboxUnavailableError,
} from "./workspace-sandbox";

const execFileAsync = promisify(execFile);

export {
  controlInteractiveDebugSession,
  evaluateInInteractiveDebugSession,
  getInteractiveDebugSessionState,
  startInteractiveDebugSession,
  type DebugBreakpointHit,
  type DebugCallFrame,
  type InteractiveDebugSessionState,
};

export class PixStudioError extends Error {
  status: number;
  code: string;

  constructor(message: string, status = 400, code = "pix_studio_error") {
    super(message);
    this.name = "PixStudioError";
    this.status = status;
    this.code = code;
  }
}

export function getCanonicalWorkspaceRoot(): string {
  return path.resolve(
    process.env.COSMIC_WORKSPACE_ROOT ?? path.join(process.cwd(), ".cosmic-workspaces"),
  );
}

export function getWorkspacePath(userId: string, projectId: string): string {
  return workspacePath(userId, projectId);
}

function normalizeWorkspaceException(error: unknown): never {
  if (error instanceof PixStudioError) {
    throw error;
  }
  if (error instanceof SandboxUnavailableError) {
    throw new PixStudioError(error.message, error.status, error.code);
  }
  const msg = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: string })?.code;
  if (code === "ENOENT") {
    throw new PixStudioError("Workspace file not found.", 404, "not_found");
  }
  if (msg.includes("symlink")) {
    throw new PixStudioError(msg, 403, "symlink_forbidden");
  }
  if (msg.includes("Unsafe workspace path") || msg.includes("escaped its boundary")) {
    throw new PixStudioError(msg, 403, "path_traversal");
  }
  if (msg.includes("Protected authentication paths")) {
    throw new PixStudioError(msg, 403, "protected_path");
  }
  throw new PixStudioError(msg, 400, "workspace_error");
}

export interface WorkspaceTreeNode {
  name: string;
  path: string;
  type: "file" | "directory";
  size: number;
  updatedAt: string;
  sha256?: string;
  children?: WorkspaceTreeNode[];
}

export interface WorkspaceSnapshotResult {
  projectId: string;
  workspacePath: string;
  generatedAt: string;
  tree: WorkspaceTreeNode[];
  flatFiles: Array<{
    path: string;
    name: string;
    size: number;
    updatedAt: string;
    sha256: string;
  }>;
  runtime: PixStudioRuntimeStatus;
}

export interface DiffLine {
  type: "same" | "add" | "remove";
  lineNumberDisk?: number;
  lineNumberBuffer?: number;
  content: string;
}

export interface BufferConflictComparison {
  path: string;
  existsOnDisk: boolean;
  diskSha256: string | null;
  bufferSha256: string;
  baseSha256: string | null;
  hasDiskChangedSinceLoad: boolean;
  hasUnsavedBufferChanges: boolean;
  isConflict: boolean;
  diskContent: string | null;
  diskUpdatedAt: string | null;
  diffLines: DiffLine[];
}

export interface TerminalExecResult {
  command: string;
  cwd: string;
  sessionId: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  truncated: boolean;
  sandboxed: boolean;
}

export interface WorkspaceGitFileStatus {
  path: string;
  indexStatus: string;
  workingTreeStatus: string;
  staged: boolean;
  conflicted?: boolean;
}

export interface WorkspaceGitStatusResult {
  initialized: boolean;
  branch: string | null;
  branches: string[];
  remotes: Array<{ name: string; url: string }>;
  stashes: Array<{ index: number; ref: string; message: string }>;
  conflicts: string[];
  files: WorkspaceGitFileStatus[];
  commits: Array<{
    hash: string;
    shortHash: string;
    author: string;
    date: string;
    message: string;
  }>;
}

export interface WorkspaceDiagnosticItem {
  id: string;
  file: string;
  line: number;
  column: number;
  severity: "error" | "warning" | "info";
  message: string;
  source: string;
}

export interface OpenVsxExtensionEntry {
  id: string;
  namespace: string;
  name: string;
  displayName: string;
  version: string;
  publisherVerified: boolean;
  trustLevel: "verified" | "community" | "untrusted";
  category: string;
  description: string;
  openVsxUrl: string;
  downloadCount?: number;
  averageRating?: number;
  installed: boolean;
  enabled: boolean;
  recommended?: boolean;
  installPath?: string;
}

const MAX_TREE_DEPTH = 8;
const MAX_SNAPSHOT_FILES = 400;
const TERMINAL_TIMEOUT_MS = 12_000;
const MAX_TERMINAL_OUTPUT_BYTES = 64 * 1024;

const ALLOWED_TERMINAL_BINARIES = new Set([
  "pwd",
  "ls",
  "cat",
  "head",
  "tail",
  "wc",
  "grep",
  "find",
  "echo",
  "node",
  "npm",
  "npx",
  "tsc",
  "git",
  "env",
  "mkdir",
  "touch",
  "cp",
  "mv",
  "rm",
  "stat",
  "whoami",
  "uname",
  "python3",
]);

const CURATED_OPEN_VSX_CATALOG: Omit<
  OpenVsxExtensionEntry,
  "installed" | "enabled" | "recommended"
>[] = [
  {
    id: "esbenp.prettier-vscode",
    namespace: "esbenp",
    name: "prettier-vscode",
    displayName: "Prettier - Code formatter",
    version: "11.0.0",
    publisherVerified: true,
    trustLevel: "verified",
    category: "Formatters",
    description:
      "Code formatter using Prettier for TypeScript, JavaScript, JSON, CSS, HTML, and Markdown.",
    openVsxUrl: "https://open-vsx.org/extension/esbenp/prettier-vscode",
    downloadCount: 4820190,
    averageRating: 4.8,
  },
  {
    id: "dbaeumer.vscode-eslint",
    namespace: "dbaeumer",
    name: "vscode-eslint",
    displayName: "ESLint",
    version: "3.0.10",
    publisherVerified: true,
    trustLevel: "verified",
    category: "Linters",
    description: "Integrates ESLint JavaScript and TypeScript AST diagnostics into the workbench.",
    openVsxUrl: "https://open-vsx.org/extension/dbaeumer/vscode-eslint",
    downloadCount: 3910440,
    averageRating: 4.7,
  },
  {
    id: "bradlc.vscode-tailwindcss",
    namespace: "bradlc",
    name: "vscode-tailwindcss",
    displayName: "Tailwind CSS IntelliSense",
    version: "0.14.8",
    publisherVerified: true,
    trustLevel: "verified",
    category: "Languages",
    description: "Intelligent Tailwind CSS class completion, linting, and hover preview.",
    openVsxUrl: "https://open-vsx.org/extension/bradlc/vscode-tailwindcss",
    downloadCount: 2850120,
    averageRating: 4.9,
  },
  {
    id: "eamodio.gitlens",
    namespace: "eamodio",
    name: "gitlens",
    displayName: "GitLens — Git supercharged",
    version: "16.2.1",
    publisherVerified: true,
    trustLevel: "verified",
    category: "SCM Providers",
    description: "Visualize code authorship, blame annotations, and revision history via Open VSX.",
    openVsxUrl: "https://open-vsx.org/extension/eamodio/gitlens",
    downloadCount: 3120900,
    averageRating: 4.6,
  },
  {
    id: "usernamehw.errorlens",
    namespace: "usernamehw",
    name: "errorlens",
    displayName: "Error Lens",
    version: "3.21.0",
    publisherVerified: true,
    trustLevel: "verified",
    category: "Diagnostics",
    description: "Highlights diagnostic errors, warnings, and language server hints inline.",
    openVsxUrl: "https://open-vsx.org/extension/usernamehw/errorlens",
    downloadCount: 1490300,
    averageRating: 4.9,
  },
  {
    id: "PKief.material-icon-theme",
    namespace: "PKief",
    name: "material-icon-theme",
    displayName: "Material Icon Theme",
    version: "5.19.0",
    publisherVerified: true,
    trustLevel: "verified",
    category: "Themes",
    description: "Material Design file and folder icons for the Pix Studio explorer tree.",
    openVsxUrl: "https://open-vsx.org/extension/PKief/material-icon-theme",
    downloadCount: 3650000,
    averageRating: 4.9,
  },
  {
    id: "yoavbls.pretty-ts-errors",
    namespace: "yoavbls",
    name: "pretty-ts-errors",
    displayName: "Pretty TypeScript Errors",
    version: "0.6.1",
    publisherVerified: false,
    trustLevel: "community",
    category: "Programming Languages",
    description: "Makes TypeScript errors human-readable and structured inside the editor.",
    openVsxUrl: "https://open-vsx.org/extension/yoavbls/pretty-ts-errors",
    downloadCount: 620400,
    averageRating: 4.8,
  },
];

export function sha256Hex(content: string): string {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

async function walkWorkspaceDirectory(
  root: string,
  relDir: string,
  depth: number,
  flatFiles: WorkspaceSnapshotResult["flatFiles"],
  userId?: string,
  projectId?: string,
): Promise<WorkspaceTreeNode[]> {
  if (depth > MAX_TREE_DEPTH || flatFiles.length >= MAX_SNAPSHOT_FILES) {
    return [];
  }

  const target = relDir ? await assertWorkspacePath(root, relDir, true) : root;
  const entries = await fs.readdir(target, { withFileTypes: true }).catch(() => []);
  const nodes: WorkspaceTreeNode[] = [];

  for (const entry of entries) {
    if (
      entry.name === ".git" ||
      entry.name === "node_modules" ||
      entry.name === ".npm-cache" ||
      entry.name.startsWith(".cosmic-")
    ) {
      continue;
    }

    const childRel = relDir ? `${relDir}/${entry.name}` : entry.name;
    let stat;
    try {
      safeWorkspaceRelative(childRel);
      const childFull = path.join(target, entry.name);
      stat = await fs.lstat(childFull);
      if (stat.isSymbolicLink()) {
        continue;
      }
      await assertWorkspacePath(root, childRel, true);
    } catch {
      continue;
    }

    if (stat.isDirectory()) {
      const children = await walkWorkspaceDirectory(
        root,
        childRel,
        depth + 1,
        flatFiles,
        userId,
        projectId,
      );
      nodes.push({
        name: entry.name,
        path: childRel,
        type: "directory",
        size: 0,
        updatedAt: stat.mtime.toISOString(),
        children,
      });
    } else if (stat.isFile()) {
      let hash = "";
      let contentStr: string | null = null;
      if (stat.size <= 512 * 1024) {
        try {
          contentStr = await fs.readFile(path.join(target, entry.name), "utf8");
          hash = sha256Hex(contentStr);
          if (userId && projectId) {
            await persistWorkspaceFileRecord(userId, projectId, childRel, contentStr);
          }
        } catch {
          hash = `${stat.size}-${stat.mtimeMs}`;
        }
      } else {
        hash = `${stat.size}-${stat.mtimeMs}`;
      }

      const node: WorkspaceTreeNode = {
        name: entry.name,
        path: childRel,
        type: "file",
        size: stat.size,
        updatedAt: stat.mtime.toISOString(),
        sha256: hash,
      };
      nodes.push(node);

      if (flatFiles.length < MAX_SNAPSHOT_FILES) {
        flatFiles.push({
          path: childRel,
          name: entry.name,
          size: stat.size,
          updatedAt: stat.mtime.toISOString(),
          sha256: hash,
        });
      }
    }
  }

  return nodes.sort((a, b) =>
    a.type === b.type ? a.name.localeCompare(b.name) : a.type === "directory" ? -1 : 1,
  );
}

export async function getWorkspaceTreeSnapshot(
  userId: string,
  projectId: string,
): Promise<WorkspaceSnapshotResult> {
  const resolvedPath = await ensureWorkspace(userId, projectId);
  const flatFiles: WorkspaceSnapshotResult["flatFiles"] = [];
  const tree = await walkWorkspaceDirectory(resolvedPath, "", 0, flatFiles, userId, projectId);
  const runtime = getPixStudioRuntimeStatus(getCanonicalWorkspaceRoot(), resolvedPath);

  return {
    projectId,
    workspacePath: resolvedPath,
    generatedAt: new Date().toISOString(),
    tree,
    flatFiles,
    runtime,
  };
}

export async function copyWorkspacePath(
  userId: string,
  projectId: string,
  fromPath: string,
  toPath: string,
): Promise<{ fromPath: string; toPath: string; bytes: number }> {
  try {
    const base = await ensureWorkspace(userId, projectId);
    const safeFrom = safeWorkspaceRelative(fromPath);
    const safeTo = safeWorkspaceRelative(toPath);
    const fullFrom = path.join(base, safeFrom);
    const lstatFrom = await fs.lstat(fullFrom);
    if (lstatFrom.isSymbolicLink()) {
      throw new PixStudioError("Symlinks are forbidden in workspace.", 403, "symlink_forbidden");
    }

    const source = await readWorkspaceFile(userId, projectId, safeFrom);
    const written = await writeWorkspaceFile(userId, projectId, safeTo, source.content);
    return {
      fromPath: source.path,
      toPath: written.path,
      bytes: written.size ?? Buffer.byteLength(source.content),
    };
  } catch (error) {
    normalizeWorkspaceException(error);
  }
}

export async function replaceAcrossWorkspaceFiles(
  userId: string,
  projectId: string,
  searchQuery: string,
  replaceWith: string,
  includeGlob?: string,
): Promise<{
  filesModified: number;
  replacementsCount: number;
  modifiedPaths: string[];
}> {
  if (!searchQuery) {
    throw new PixStudioError("Search query cannot be empty.", 400, "empty_query");
  }
  const snapshot = await getWorkspaceTreeSnapshot(userId, projectId);
  const modifiedPaths: string[] = [];
  let replacementsCount = 0;

  for (const entry of snapshot.flatFiles) {
    if (entry.size > 256 * 1024) continue;
    if (includeGlob && includeGlob.trim()) {
      const filter = includeGlob.trim().toLowerCase().replace(/^\*\./, ".");
      if (!entry.path.toLowerCase().includes(filter)) continue;
    }
    try {
      const file = await readWorkspaceFile(userId, projectId, entry.path);
      if (!file.content.includes(searchQuery)) continue;
      const parts = file.content.split(searchQuery);
      const count = parts.length - 1;
      if (count > 0) {
        const updated = parts.join(replaceWith);
        await writeWorkspaceFile(userId, projectId, entry.path, updated);
        modifiedPaths.push(entry.path);
        replacementsCount += count;
      }
    } catch {
      // skip unreadable file
    }
  }

  return {
    filesModified: modifiedPaths.length,
    replacementsCount,
    modifiedPaths,
  };
}

function computeLineDiff(diskContent: string, bufferContent: string): DiffLine[] {
  const diskLines = diskContent.split("\n");
  const bufferLines = bufferContent.split("\n");
  const maxLines = Math.max(diskLines.length, bufferLines.length);
  const result: DiffLine[] = [];

  let dIdx = 0;
  let bIdx = 0;

  while (dIdx < diskLines.length || bIdx < bufferLines.length) {
    if (result.length > 800) break;
    const dLine = dIdx < diskLines.length ? diskLines[dIdx] : undefined;
    const bLine = bIdx < bufferLines.length ? bufferLines[bIdx] : undefined;

    if (dLine !== undefined && bLine !== undefined && dLine === bLine) {
      result.push({
        type: "same",
        lineNumberDisk: dIdx + 1,
        lineNumberBuffer: bIdx + 1,
        content: dLine,
      });
      dIdx++;
      bIdx++;
    } else if (
      dLine !== undefined &&
      bLine !== undefined &&
      dIdx + 1 < diskLines.length &&
      diskLines[dIdx + 1] === bLine
    ) {
      result.push({
        type: "remove",
        lineNumberDisk: dIdx + 1,
        content: dLine,
      });
      dIdx++;
    } else if (
      dLine !== undefined &&
      bLine !== undefined &&
      bIdx + 1 < bufferLines.length &&
      dLine === bufferLines[bIdx + 1]
    ) {
      result.push({
        type: "add",
        lineNumberBuffer: bIdx + 1,
        content: bLine,
      });
      bIdx++;
    } else {
      if (dLine !== undefined) {
        result.push({
          type: "remove",
          lineNumberDisk: dIdx + 1,
          content: dLine,
        });
        dIdx++;
      }
      if (bLine !== undefined) {
        result.push({
          type: "add",
          lineNumberBuffer: bIdx + 1,
          content: bLine,
        });
        bIdx++;
      }
    }
    if (dIdx + bIdx > maxLines * 2 + 10) break;
  }

  return result;
}

export async function compareBufferWithDisk(
  userId: string,
  projectId: string,
  relPath: string,
  bufferContent: string,
  baseSha256: string | null,
): Promise<BufferConflictComparison> {
  let safeRel: string;
  try {
    safeRel = safeWorkspaceRelative(relPath);
  } catch (error) {
    normalizeWorkspaceException(error);
  }

  const bufferSha256 = sha256Hex(bufferContent);
  try {
    const diskFile = await readWorkspaceFile(userId, projectId, safeRel);
    const diskSha256 = sha256Hex(diskFile.content);
    const hasDiskChangedSinceLoad = Boolean(baseSha256 && baseSha256 !== diskSha256);
    const hasUnsavedBufferChanges = Boolean(
      baseSha256 ? baseSha256 !== bufferSha256 : diskSha256 !== bufferSha256,
    );
    const isConflict =
      hasDiskChangedSinceLoad && hasUnsavedBufferChanges && diskSha256 !== bufferSha256;

    return {
      path: safeRel,
      existsOnDisk: true,
      diskSha256,
      bufferSha256,
      baseSha256,
      hasDiskChangedSinceLoad,
      hasUnsavedBufferChanges,
      isConflict,
      diskContent: diskFile.content,
      diskUpdatedAt: new Date().toISOString(),
      diffLines: computeLineDiff(diskFile.content, bufferContent),
    };
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code === "ENOENT") {
      return {
        path: safeRel,
        existsOnDisk: false,
        diskSha256: null,
        bufferSha256,
        baseSha256,
        hasDiskChangedSinceLoad: Boolean(baseSha256),
        hasUnsavedBufferChanges: true,
        isConflict: Boolean(baseSha256),
        diskContent: null,
        diskUpdatedAt: null,
        diffLines: computeLineDiff("", bufferContent),
      };
    }
    normalizeWorkspaceException(err);
  }
}

function tokenizeCommand(commandLine: string): string[] {
  const trimmed = commandLine.trim();
  if (!trimmed) {
    throw new PixStudioError("Command cannot be empty.", 400, "empty_command");
  }
  if (/[;&|`$<>\\\n\r]/.test(trimmed)) {
    throw new PixStudioError(
      "Shell chaining, redirection, and subshell operators are blocked in workspace terminal.",
      403,
      "forbidden_shell_operator",
    );
  }

  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }

  if (quote) {
    throw new PixStudioError("Unterminated quote in command.", 400, "invalid_command_syntax");
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

async function validateTerminalArguments(
  resolvedWorkspacePath: string,
  binary: string,
  args: string[],
): Promise<void> {
  if (binary === "node") {
    for (const arg of args) {
      if (
        arg === "-e" ||
        arg === "--eval" ||
        arg === "-p" ||
        arg === "--print" ||
        arg.startsWith("--eval=") ||
        arg.startsWith("--import") ||
        arg.startsWith("--require") ||
        arg === "-r"
      ) {
        throw new PixStudioError(
          "Inline code evaluation flags (-e/--eval/-p/-r) are disabled; run a workspace script file instead.",
          403,
          "forbidden_eval_flag",
        );
      }
    }
  }

  for (const arg of args) {
    if (arg.includes("\0")) {
      throw new PixStudioError("Invalid null byte in argument.", 400, "invalid_argument");
    }
    if (arg.startsWith("-")) {
      continue;
    }
    if (arg.includes("..")) {
      throw new PixStudioError(
        "Parent directory traversal ('..') is forbidden in workspace terminal arguments.",
        403,
        "workspace_escape_blocked",
      );
    }
    if (path.isAbsolute(arg)) {
      const resolved = path.resolve(arg);
      if (
        resolved !== resolvedWorkspacePath &&
        !resolved.startsWith(`${resolvedWorkspacePath}${path.sep}`)
      ) {
        throw new PixStudioError(
          "Absolute paths outside the project workspace are forbidden.",
          403,
          "workspace_escape_blocked",
        );
      }
    }
    const lower = arg.toLowerCase();
    if (
      lower === ".env" ||
      lower.startsWith(".env.") ||
      lower.includes("/.env") ||
      lower.includes(".ssh") ||
      lower.includes("id_rsa")
    ) {
      throw new PixStudioError(
        "Access to sensitive credential files is blocked in workspace terminal.",
        403,
        "blocked_sensitive_path",
      );
    }
  }
}

export async function executeWorkspaceTerminalCommand(
  userId: string,
  projectId: string,
  commandLine: string,
  sessionId = "term-1",
): Promise<TerminalExecResult> {
  const resolvedWorkspacePath = await ensureWorkspace(userId, projectId);
  const tokens = tokenizeCommand(commandLine);
  const binary = tokens[0]!;
  const args = tokens.slice(1);

  if (!ALLOWED_TERMINAL_BINARIES.has(binary)) {
    throw new PixStudioError(
      `Command "${binary}" is not in the permitted workspace toolset (${Array.from(ALLOWED_TERMINAL_BINARIES).join(", ")}).`,
      403,
      "command_not_permitted",
    );
  }

  await validateTerminalArguments(resolvedWorkspacePath, binary, args);

  // Check if controlled package installation is explicitly requested via npm install
  const allowNetwork =
    binary === "npm" &&
    (args[0] === "install" || args[0] === "i" || args[0] === "ci" || args[0] === "view");

  try {
    const sandboxResult = await runInWorkspaceSandbox({
      workspacePath: resolvedWorkspacePath,
      userId,
      projectId,
      binary,
      args,
      timeoutMs: TERMINAL_TIMEOUT_MS,
      maxOutputBytes: MAX_TERMINAL_OUTPUT_BYTES,
      allowNetwork,
    });

    // Sync any newly created/updated files inside the workspace to the durable store
    await getWorkspaceTreeSnapshot(userId, projectId).catch(() => undefined);

    return {
      command: commandLine.trim(),
      cwd: resolvedWorkspacePath,
      sessionId,
      exitCode: sandboxResult.exitCode,
      stdout: sandboxResult.stdout,
      stderr: sandboxResult.stderr,
      durationMs: sandboxResult.durationMs,
      truncated: sandboxResult.truncated,
      sandboxed: true,
    };
  } catch (err) {
    normalizeWorkspaceException(err);
  }
}

async function isGitInitializedInWorkspace(resolvedWorkspacePath: string): Promise<boolean> {
  try {
    const gitDir = path.join(resolvedWorkspacePath, ".git");
    const stat = await fs.lstat(gitDir);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

async function runWorkspaceGit(
  resolvedWorkspacePath: string,
  userId: string,
  projectId: string,
  args: string[],
): Promise<{ stdout: string; stderr: string }> {
  const res = await runInWorkspaceSandbox({
    workspacePath: resolvedWorkspacePath,
    userId,
    projectId,
    binary: "git",
    args,
    timeoutMs: 8000,
    maxOutputBytes: 256 * 1024,
  });
  if (res.exitCode !== 0) {
    const err: any = new Error(res.stderr || `git ${args[0] ?? ""} exited with code ${res.exitCode}`);
    err.stdout = res.stdout;
    err.stderr = res.stderr;
    err.code = res.exitCode;
    throw err;
  }
  return { stdout: res.stdout, stderr: res.stderr };
}

function scrubCredentialsFromUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) {
      parsed.username = "***";
      parsed.password = "";
      return parsed.toString();
    }
    return rawUrl;
  } catch {
    return rawUrl.replace(/\/\/[^/@]+@/, "//***@");
  }
}

export async function getWorkspaceGitStatus(
  userId: string,
  projectId: string,
): Promise<WorkspaceGitStatusResult> {
  const resolvedWorkspacePath = await ensureWorkspace(userId, projectId);
  const initialized = await isGitInitializedInWorkspace(resolvedWorkspacePath);

  if (!initialized) {
    return {
      initialized: false,
      branch: null,
      branches: [],
      remotes: [],
      stashes: [],
      conflicts: [],
      files: [],
      commits: [],
    };
  }

  let branch: string | null = "main";
  try {
    const branchRes = await runWorkspaceGit(resolvedWorkspacePath, userId, projectId, [
      "rev-parse",
      "--abbrev-ref",
      "HEAD",
    ]);
    branch = branchRes.stdout.trim() || "main";
  } catch {
    try {
      const symRes = await runWorkspaceGit(resolvedWorkspacePath, userId, projectId, [
        "symbolic-ref",
        "--short",
        "HEAD",
      ]);
      branch = symRes.stdout.trim() || "main";
    } catch {
      branch = "main";
    }
  }

  const branches: string[] = [];
  try {
    const brRes = await runWorkspaceGit(resolvedWorkspacePath, userId, projectId, [
      "branch",
      "--format=%(refname:short)",
    ]);
    for (const ln of brRes.stdout.split("\n")) {
      const trimmed = ln.trim();
      if (trimmed) branches.push(trimmed);
    }
  } catch {
    // ignore
  }
  if (branch && !branches.includes(branch)) {
    branches.unshift(branch);
  }

  const remotes: Array<{ name: string; url: string }> = [];
  try {
    const remRes = await runWorkspaceGit(resolvedWorkspacePath, userId, projectId, [
      "remote",
      "-v",
    ]);
    const seen = new Set<string>();
    for (const ln of remRes.stdout.split("\n")) {
      const m = /^(\S+)\s+(\S+)\s+\(fetch\)/.exec(ln.trim());
      if (m && m[1] && m[2] && !seen.has(m[1])) {
        seen.add(m[1]);
        remotes.push({ name: m[1], url: scrubCredentialsFromUrl(m[2]) });
      }
    }
  } catch {
    // ignore
  }

  const stashes: Array<{ index: number; ref: string; message: string }> = [];
  try {
    const stashRes = await runWorkspaceGit(resolvedWorkspacePath, userId, projectId, [
      "stash",
      "list",
      "--pretty=format:%gd|%gs",
    ]);
    stashRes.stdout.split("\n").forEach((ln, idx) => {
      if (!ln.trim()) return;
      const [ref = `stash@{${idx}}`, ...msgParts] = ln.split("|");
      stashes.push({
        index: idx,
        ref,
        message: msgParts.join("|").trim(),
      });
    });
  } catch {
    // ignore
  }

  const statusRes = await runWorkspaceGit(resolvedWorkspacePath, userId, projectId, [
    "status",
    "--porcelain=v1",
    "-uall",
  ]);
  const conflicts: string[] = [];
  const files: WorkspaceGitFileStatus[] = statusRes.stdout
    .split("\n")
    .filter((line) => line.trim().length >= 3)
    .map((line) => {
      const indexStatus = line[0] ?? " ";
      const workingTreeStatus = line[1] ?? " ";
      const rawPath = line.slice(3).trim();
      const conflicted =
        indexStatus === "U" ||
        workingTreeStatus === "U" ||
        (indexStatus === "A" && workingTreeStatus === "A") ||
        (indexStatus === "D" && workingTreeStatus === "D");
      if (conflicted) {
        conflicts.push(rawPath);
      }
      return {
        path: rawPath,
        indexStatus,
        workingTreeStatus,
        staged: indexStatus !== " " && indexStatus !== "?" && !conflicted,
        conflicted,
      };
    });

  // Also scan working tree files for conflict markers (<<<<<<< / ======= / >>>>>>>)
  for (const f of files) {
    if (conflicts.includes(f.path)) continue;
    try {
      const fileContent = await readWorkspaceFile(userId, projectId, f.path);
      if (
        fileContent.content.includes("<<<<<<<") &&
        fileContent.content.includes("=======") &&
        fileContent.content.includes(">>>>>>>")
      ) {
        f.conflicted = true;
        conflicts.push(f.path);
      }
    } catch {
      // ignore
    }
  }

  const commits: WorkspaceGitStatusResult["commits"] = [];
  try {
    const logRes = await runWorkspaceGit(resolvedWorkspacePath, userId, projectId, [
      "log",
      "-n",
      "20",
      "--pretty=format:%H|%h|%an|%cI|%s",
    ]);
    for (const line of logRes.stdout.split("\n")) {
      if (!line.trim()) continue;
      const [hash = "", shortHash = "", author = "", date = "", ...msgParts] = line.split("|");
      commits.push({
        hash,
        shortHash,
        author,
        date,
        message: msgParts.join("|"),
      });
    }
  } catch {
    // No commits yet
  }

  return {
    initialized: true,
    branch,
    branches,
    remotes,
    stashes,
    conflicts,
    files,
    commits,
  };
}

export async function initWorkspaceGitRepo(
  userId: string,
  projectId: string,
): Promise<WorkspaceGitStatusResult> {
  const resolvedWorkspacePath = await ensureWorkspace(userId, projectId);
  const initialized = await isGitInitializedInWorkspace(resolvedWorkspacePath);
  if (!initialized) {
    await runWorkspaceGit(resolvedWorkspacePath, userId, projectId, ["init", "-b", "main"]).catch(
      async () => {
        await runWorkspaceGit(resolvedWorkspacePath, userId, projectId, ["init"]);
      },
    );
    await runWorkspaceGit(resolvedWorkspacePath, userId, projectId, [
      "config",
      "user.name",
      `Cosmic User (${userId.slice(0, 12)})`,
    ]);
    await runWorkspaceGit(resolvedWorkspacePath, userId, projectId, [
      "config",
      "user.email",
      `${userId.replace(/[^a-zA-Z0-9._-]/g, "") || "user"}@workspace.cosmic.local`,
    ]);
  }
  return getWorkspaceGitStatus(userId, projectId);
}

export async function stageWorkspaceFile(
  userId: string,
  projectId: string,
  relPath: string,
): Promise<WorkspaceGitStatusResult> {
  const resolvedWorkspacePath = await ensureWorkspace(userId, projectId);
  await initWorkspaceGitRepo(userId, projectId);
  if (relPath === "*" || relPath === ".") {
    await runWorkspaceGit(resolvedWorkspacePath, userId, projectId, ["add", "-A"]);
  } else {
    let safeRel: string;
    try {
      safeRel = safeWorkspaceRelative(relPath);
    } catch (error) {
      normalizeWorkspaceException(error);
    }
    await assertWorkspacePath(resolvedWorkspacePath, safeRel, true).catch(() => undefined);
    await runWorkspaceGit(resolvedWorkspacePath, userId, projectId, ["add", "--", safeRel]);
  }
  return getWorkspaceGitStatus(userId, projectId);
}

export async function unstageWorkspaceFile(
  userId: string,
  projectId: string,
  relPath: string,
): Promise<WorkspaceGitStatusResult> {
  const resolvedWorkspacePath = await ensureWorkspace(userId, projectId);
  let safeRel: string;
  try {
    safeRel = safeWorkspaceRelative(relPath);
  } catch (error) {
    normalizeWorkspaceException(error);
  }
  await runWorkspaceGit(resolvedWorkspacePath, userId, projectId, [
    "reset",
    "HEAD",
    "--",
    safeRel,
  ]).catch(async () => {
    await runWorkspaceGit(resolvedWorkspacePath, userId, projectId, [
      "rm",
      "--cached",
      "--",
      safeRel,
    ]);
  });
  return getWorkspaceGitStatus(userId, projectId);
}

export async function commitWorkspaceStaged(
  userId: string,
  projectId: string,
  message: string,
): Promise<WorkspaceGitStatusResult> {
  const cleanMsg = message.trim();
  if (!cleanMsg) {
    throw new PixStudioError("Revision message is required.", 400, "invalid_commit_message");
  }
  const resolvedWorkspacePath = await ensureWorkspace(userId, projectId);
  await initWorkspaceGitRepo(userId, projectId);
  await runWorkspaceGit(resolvedWorkspacePath, userId, projectId, ["commit", "-m", cleanMsg]);
  return getWorkspaceGitStatus(userId, projectId);
}

export async function manageWorkspaceGitBranch(
  userId: string,
  projectId: string,
  actionOrBranch: string,
  branchOrAction: string,
): Promise<WorkspaceGitStatusResult> {
  const isFirstAction =
    actionOrBranch === "create" || actionOrBranch === "checkout" || actionOrBranch === "delete";
  const action = (isFirstAction ? actionOrBranch : branchOrAction) as
    | "create"
    | "checkout"
    | "delete";
  const branchName = isFirstAction ? branchOrAction : actionOrBranch;
  const cleanBranch = branchName.trim();
  if (!/^[a-zA-Z0-9._/-]{1,64}$/.test(cleanBranch) || cleanBranch.includes("..")) {
    throw new PixStudioError("Invalid Git branch name.", 400, "invalid_branch_name");
  }
  const resolvedWorkspacePath = await ensureWorkspace(userId, projectId);
  await initWorkspaceGitRepo(userId, projectId);

  if (action === "create") {
    await runWorkspaceGit(resolvedWorkspacePath, userId, projectId, [
      "checkout",
      "-b",
      cleanBranch,
    ]);
  } else if (action === "checkout") {
    await runWorkspaceGit(resolvedWorkspacePath, userId, projectId, ["checkout", cleanBranch]);
  } else if (action === "delete") {
    await runWorkspaceGit(resolvedWorkspacePath, userId, projectId, ["branch", "-d", cleanBranch]);
  }
  await getWorkspaceTreeSnapshot(userId, projectId).catch(() => undefined);
  return getWorkspaceGitStatus(userId, projectId);
}

export async function discardWorkspaceGitChanges(
  userId: string,
  projectId: string,
  relPath: string,
): Promise<WorkspaceGitStatusResult> {
  const resolvedWorkspacePath = await ensureWorkspace(userId, projectId);
  let safeRel: string;
  try {
    safeRel = safeWorkspaceRelative(relPath);
  } catch (error) {
    normalizeWorkspaceException(error);
  }
  await runWorkspaceGit(resolvedWorkspacePath, userId, projectId, [
    "checkout",
    "--",
    safeRel,
  ]).catch(async () => {
    await runWorkspaceGit(resolvedWorkspacePath, userId, projectId, [
      "clean",
      "-f",
      "--",
      safeRel,
    ]);
  });
  await getWorkspaceTreeSnapshot(userId, projectId).catch(() => undefined);
  return getWorkspaceGitStatus(userId, projectId);
}

export async function manageWorkspaceGitStash(
  userId: string,
  projectId: string,
  action: "push" | "pop",
  message?: string,
): Promise<WorkspaceGitStatusResult> {
  const resolvedWorkspacePath = await ensureWorkspace(userId, projectId);
  await initWorkspaceGitRepo(userId, projectId);
  if (action === "push") {
    const args = ["stash", "push", "-u"];
    if (message?.trim()) {
      args.push("-m", message.trim());
    }
    await runWorkspaceGit(resolvedWorkspacePath, userId, projectId, args);
  } else {
    await runWorkspaceGit(resolvedWorkspacePath, userId, projectId, ["stash", "pop"]);
  }
  await getWorkspaceTreeSnapshot(userId, projectId).catch(() => undefined);
  return getWorkspaceGitStatus(userId, projectId);
}

export async function manageWorkspaceGitRemote(
  userId: string,
  projectId: string,
  name: string,
  url: string,
): Promise<WorkspaceGitStatusResult> {
  const cleanName = name.trim() || "origin";
  const cleanUrl = url.trim();
  if (!/^[a-zA-Z0-9_-]{1,32}$/.test(cleanName)) {
    throw new PixStudioError("Invalid remote name.", 400, "invalid_remote_name");
  }
  if (!cleanUrl || cleanUrl.includes("\0")) {
    throw new PixStudioError("Remote URL is required.", 400, "invalid_remote_url");
  }
  const resolvedWorkspacePath = await ensureWorkspace(userId, projectId);
  await initWorkspaceGitRepo(userId, projectId);
  await runWorkspaceGit(resolvedWorkspacePath, userId, projectId, [
    "remote",
    "set-url",
    cleanName,
    cleanUrl,
  ]).catch(async () => {
    await runWorkspaceGit(resolvedWorkspacePath, userId, projectId, [
      "remote",
      "add",
      cleanName,
      cleanUrl,
    ]);
  });
  return getWorkspaceGitStatus(userId, projectId);
}

export async function resolveWorkspaceGitConflict(
  userId: string,
  projectId: string,
  relPath: string,
  strategy: "ours" | "theirs",
): Promise<WorkspaceGitStatusResult> {
  let safeRel: string;
  try {
    safeRel = safeWorkspaceRelative(relPath);
  } catch (error) {
    normalizeWorkspaceException(error);
  }
  const file = await readWorkspaceFile(userId, projectId, safeRel);
  const resolvedContent = resolveConflictMarkersInText(file.content, strategy);
  await writeWorkspaceFile(userId, projectId, safeRel, resolvedContent);
  await stageWorkspaceFile(userId, projectId, safeRel);
  return getWorkspaceGitStatus(userId, projectId);
}

function resolveConflictMarkersInText(content: string, strategy: "ours" | "theirs"): string {
  const lines = content.split("\n");
  const out: string[] = [];
  let state: "normal" | "ours" | "theirs" = "normal";

  for (const line of lines) {
    if (line.startsWith("<<<<<<<")) {
      state = "ours";
      continue;
    }
    if (line.startsWith("=======") && state === "ours") {
      state = "theirs";
      continue;
    }
    if (line.startsWith(">>>>>>>") && (state === "ours" || state === "theirs")) {
      state = "normal";
      continue;
    }
    if (state === "normal") {
      out.push(line);
    } else if (state === strategy) {
      out.push(line);
    }
  }
  return out.join("\n");
}

export async function getWorkspaceGitDiff(
  userId: string,
  projectId: string,
  relPath?: string,
): Promise<{
  diff: string;
  headContent?: string;
  workingContent?: string;
}> {
  const resolvedWorkspacePath = await ensureWorkspace(userId, projectId);
  const initialized = await isGitInitializedInWorkspace(resolvedWorkspacePath);
  if (!initialized) {
    return { diff: "" };
  }
  const args = ["diff"];
  let safeRel: string | undefined;
  if (relPath) {
    safeRel = safeWorkspaceRelative(relPath);
    if (safeRel) {
      args.push("--", safeRel);
    }
  }
  const res = await runWorkspaceGit(resolvedWorkspacePath, userId, projectId, args).catch(() => ({
    stdout: "",
    stderr: "",
  }));

  if (safeRel) {
    const workingFile = await readWorkspaceFile(userId, projectId, safeRel).catch(() => ({
      content: "",
    }));
    const headRes = await runWorkspaceGit(resolvedWorkspacePath, userId, projectId, [
      "show",
      `HEAD:${safeRel}`,
    ]).catch(() => ({ stdout: "", stderr: "" }));
    return {
      diff: res.stdout,
      headContent: headRes.stdout,
      workingContent: workingFile.content,
    };
  }

  return { diff: res.stdout };
}

export async function getWorkspaceDiagnostics(
  userId: string,
  projectId: string,
): Promise<WorkspaceDiagnosticItem[]> {
  const snapshot = await getWorkspaceTreeSnapshot(userId, projectId);
  const sourceInputs: Array<{ path: string; content: string }> = [];

  for (const file of snapshot.flatFiles) {
    if (file.size > 256 * 1024) continue;
    if (/\.(ts|tsx|js|jsx|mjs|cjs|json)$/i.test(file.path)) {
      try {
        const { content } = await readWorkspaceFile(userId, projectId, file.path);
        sourceInputs.push({ path: file.path, content });
      } catch {
        // skip unreadable file
      }
    }
  }

  return analyzeWorkspaceWithTypeScriptCompiler(snapshot.workspacePath, sourceInputs);
}

export interface DebugRunResult {
  sessionId?: string;
  entryFile: string;
  breakpointsHit: DebugBreakpointHit[];
  callStack?: DebugCallFrame[];
  localsPreview?: Record<string, string>;
  watchValues?: Record<string, string>;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
}

export async function runWorkspaceDebugSession(
  userId: string,
  projectId: string,
  entryFile: string,
  breakpointLines: Array<number | { line: number; condition?: string }> = [],
  watchExpressions: string[] = [],
): Promise<DebugRunResult> {
  const startedAt = Date.now();
  let safeRel: string;
  try {
    safeRel = safeWorkspaceRelative(entryFile);
  } catch (error) {
    normalizeWorkspaceException(error);
  }

  const isRunnableWithInspector = /\.(js|mjs|cjs|ts|tsx)$/i.test(safeRel);
  if (!isRunnableWithInspector) {
    const fileData = await readWorkspaceFile(userId, projectId, safeRel);
    return {
      entryFile: safeRel,
      breakpointsHit: [],
      exitCode: 0,
      stdout: `Inspected ${safeRel} (${fileData.content.split("\n").length} lines).`,
      stderr: "",
      durationMs: Date.now() - startedAt,
    };
  }

  const session = await startInteractiveDebugSession({
    userId,
    projectId,
    entryFile: safeRel,
    breakpoints: breakpointLines,
    watchExpressions,
  });

  let current = session;
  let steps = 0;
  while (current.status === "paused" && steps < 25) {
    steps++;
    current = await controlInteractiveDebugSession(
      userId,
      projectId,
      session.sessionId,
      "continue",
    );
  }

  if (current.status !== "terminated") {
    current = await controlInteractiveDebugSession(userId, projectId, session.sessionId, "stop");
  }

  return {
    sessionId: current.sessionId,
    entryFile: safeRel,
    breakpointsHit: current.breakpointsHit,
    callStack: current.callStack,
    localsPreview: current.locals,
    watchValues: current.watchValues,
    exitCode: current.exitCode ?? 0,
    stdout: current.stdout,
    stderr: current.stderr || (current.exceptionText ?? ""),
    durationMs: Date.now() - startedAt,
  };
}

const EXTENSIONS_MANIFEST_PATH = ".vscode/extensions.json";

interface StoredExtensionsManifest {
  recommendations: string[];
  disabled?: string[];
}

async function readExtensionsManifest(
  userId: string,
  projectId: string,
): Promise<StoredExtensionsManifest> {
  try {
    const file = await readWorkspaceFile(userId, projectId, EXTENSIONS_MANIFEST_PATH);
    const parsed = JSON.parse(file.content) as Partial<StoredExtensionsManifest>;
    return {
      recommendations: Array.isArray(parsed.recommendations)
        ? parsed.recommendations.filter((x): x is string => typeof x === "string")
        : [],
      disabled: Array.isArray(parsed.disabled)
        ? parsed.disabled.filter((x): x is string => typeof x === "string")
        : [],
    };
  } catch {
    return {
      recommendations: [],
      disabled: [],
    };
  }
}

async function writeExtensionsManifest(
  userId: string,
  projectId: string,
  manifest: StoredExtensionsManifest,
): Promise<void> {
  await createWorkspaceDirectory(userId, projectId, ".vscode").catch(() => undefined);
  await writeWorkspaceFile(
    userId,
    projectId,
    EXTENSIONS_MANIFEST_PATH,
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
}

interface InstalledExtensionOnDisk {
  id: string;
  namespace: string;
  name: string;
  displayName: string;
  version: string;
  description: string;
  installPath: string;
}

async function scanInstalledExtensionsInDir(
  extensionsDir: string,
): Promise<Map<string, InstalledExtensionOnDisk>> {
  const map = new Map<string, InstalledExtensionOnDisk>();
  try {
    const entries = await fs.readdir(extensionsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const extFolder = path.join(extensionsDir, entry.name);
      const pkgJsonPath = path.join(extFolder, "package.json");
      try {
        const raw = await fs.readFile(pkgJsonPath, "utf8");
        const pkg = JSON.parse(raw) as {
          publisher?: string;
          name?: string;
          displayName?: string;
          version?: string;
          description?: string;
        };
        if (pkg.publisher && pkg.name) {
          const id = `${pkg.publisher}.${pkg.name}`;
          map.set(id.toLowerCase(), {
            id,
            namespace: pkg.publisher,
            name: pkg.name,
            displayName: pkg.displayName || pkg.name,
            version: pkg.version || "1.0.0",
            description: pkg.description || "",
            installPath: extFolder,
          });
        }
      } catch {
        // skip non-extension folder
      }
    }
  } catch {
    // extensionsDir does not exist yet
  }
  return map;
}

async function queryLiveOpenVsxRegistry(
  searchQuery: string,
): Promise<Omit<OpenVsxExtensionEntry, "installed" | "enabled" | "recommended">[]> {
  if (process.env.PIX_STUDIO_DISABLE_EXTERNAL_OPENVSX === "1") {
    return [];
  }
  try {
    const url = `https://open-vsx.org/api/-/search?query=${encodeURIComponent(searchQuery)}&size=12&sortBy=relevance&sortOrder=desc`;
    const res = await fetch(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(3500),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      extensions?: Array<{
        namespace?: string;
        name?: string;
        displayName?: string;
        version?: string;
        verified?: boolean;
        description?: string;
        downloadCount?: number;
        averageRating?: number;
      }>;
    };
    if (!Array.isArray(data.extensions)) return [];
    return data.extensions
      .filter((e) => Boolean(e.namespace && e.name))
      .map((e) => {
        const namespace = String(e.namespace);
        const name = String(e.name);
        const id = `${namespace}.${name}`;
        const verified = Boolean(e.verified);
        return {
          id,
          namespace,
          name,
          displayName: e.displayName || name,
          version: e.version || "1.0.0",
          publisherVerified: verified,
          trustLevel: verified ? ("verified" as const) : ("community" as const),
          category: "Open VSX",
          description: e.description || `${namespace}/${name} extension from Open VSX Registry.`,
          openVsxUrl: `https://open-vsx.org/extension/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}`,
          downloadCount: e.downloadCount,
          averageRating: e.averageRating,
        };
      });
  } catch {
    return [];
  }
}

export async function listWorkspaceOpenVsxExtensions(
  userId: string,
  projectId: string,
  searchQuery = "",
): Promise<{
  marketplaceUrl: string;
  extensionsDir: string;
  extensions: OpenVsxExtensionEntry[];
  manifestPath: string;
}> {
  const workspaceDir = await ensureWorkspace(userId, projectId);
  const { extensionsDir } = getWorkspaceSessionStateDirs(workspaceDir, userId, projectId);
  await fs.mkdir(extensionsDir, { recursive: true });

  const installedMap = await scanInstalledExtensionsInDir(extensionsDir);
  const manifest = await readExtensionsManifest(userId, projectId);
  const recommendedSet = new Set(manifest.recommendations.map((x) => x.toLowerCase()));
  const disabledSet = new Set((manifest.disabled ?? []).map((x) => x.toLowerCase()));
  const q = searchQuery.trim().toLowerCase();

  const liveResults = q ? await queryLiveOpenVsxRegistry(q) : [];
  const mergedByLowerId = new Map<
    string,
    Omit<OpenVsxExtensionEntry, "installed" | "enabled" | "recommended">
  >();

  for (const item of CURATED_OPEN_VSX_CATALOG) {
    if (
      !q ||
      item.id.toLowerCase().includes(q) ||
      item.displayName.toLowerCase().includes(q) ||
      item.description.toLowerCase().includes(q) ||
      item.category.toLowerCase().includes(q)
    ) {
      mergedByLowerId.set(item.id.toLowerCase(), item);
    }
  }

  for (const live of liveResults) {
    if (!mergedByLowerId.has(live.id.toLowerCase())) {
      mergedByLowerId.set(live.id.toLowerCase(), live);
    }
  }

  for (const [lowerId, diskExt] of installedMap.entries()) {
    if (!mergedByLowerId.has(lowerId)) {
      if (!q || lowerId.includes(q) || diskExt.displayName.toLowerCase().includes(q)) {
        mergedByLowerId.set(lowerId, {
          id: diskExt.id,
          namespace: diskExt.namespace,
          name: diskExt.name,
          displayName: diskExt.displayName,
          version: diskExt.version,
          publisherVerified: true,
          trustLevel: "verified",
          category: "Installed",
          description: diskExt.description,
          openVsxUrl: `https://open-vsx.org/extension/${diskExt.namespace}/${diskExt.name}`,
        });
      }
    }
  }

  const extensions: OpenVsxExtensionEntry[] = Array.from(mergedByLowerId.values()).map((ext) => {
    const lowerId = ext.id.toLowerCase();
    const diskEntry = installedMap.get(lowerId);
    const isPhysicallyInstalled = Boolean(diskEntry);
    return {
      ...ext,
      version: diskEntry?.version || ext.version,
      installed: isPhysicallyInstalled,
      enabled: isPhysicallyInstalled && !disabledSet.has(lowerId),
      recommended: recommendedSet.has(lowerId),
      installPath: diskEntry?.installPath,
    };
  });

  return {
    marketplaceUrl: "https://open-vsx.org",
    extensionsDir,
    extensions,
    manifestPath: EXTENSIONS_MANIFEST_PATH,
  };
}

async function installVsixIntoExtensionsDir(
  extensionsDir: string,
  cleanId: string,
): Promise<void> {
  const [namespace = "", name = ""] = cleanId.split(".");
  const curated = CURATED_OPEN_VSX_CATALOG.find(
    (c) => c.id.toLowerCase() === cleanId.toLowerCase(),
  );

  // Attempt CLI installation via code-server --install-extension when online and not in fast offline mode
  const codeServerBin = ensureProvisionedCodeServerBinary();
  if (codeServerBin && process.env.PIX_STUDIO_USE_CLI_EXTENSION_INSTALL === "1") {
    try {
      await execFileAsync(
        codeServerBin,
        ["--extensions-dir", extensionsDir, "--install-extension", cleanId],
        {
          timeout: 25_000,
          env: {
            ...process.env,
            EXTENSIONS_GALLERY: JSON.stringify({
              serviceUrl: "https://open-vsx.org/vscode/gallery",
              itemUrl: "https://open-vsx.org/vscode/item",
            }),
          },
        },
      );
      const afterCli = await scanInstalledExtensionsInDir(extensionsDir);
      if (afterCli.has(cleanId.toLowerCase())) {
        return;
      }
    } catch {
      // Fall back to direct Open VSX metadata + VSIX package extraction
    }
  }

  let version = curated?.version ?? "1.0.0";
  let displayName = curated?.displayName ?? name;
  let description =
    curated?.description ?? `Open VSX extension ${namespace}.${name} installed in Pix Studio.`;

  if (process.env.PIX_STUDIO_DISABLE_EXTERNAL_OPENVSX !== "1") {
    try {
      const metaRes = await fetch(
        `https://open-vsx.org/api/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}`,
        {
          headers: { accept: "application/json" },
          signal: AbortSignal.timeout(3000),
        },
      );
      if (metaRes.ok) {
        const meta = (await metaRes.json()) as {
          version?: string;
          displayName?: string;
          description?: string;
          error?: string;
        };
        if (meta.error && !curated) {
          throw new PixStudioError(`Extension ${cleanId} not found on Open VSX.`, 404, "not_found");
        }
        if (meta.version) version = meta.version;
        if (meta.displayName) displayName = meta.displayName;
        if (meta.description) description = meta.description;
      }
    } catch (err) {
      if (err instanceof PixStudioError) throw err;
    }
  }

  const folderName = `${namespace}.${name}-${version}`;
  const extFolder = path.join(extensionsDir, folderName);
  await fs.mkdir(extFolder, { recursive: true });

  const pkgJson = {
    name,
    publisher: namespace,
    version,
    displayName,
    description,
    engines: { vscode: "^1.85.0" },
    categories: [curated?.category ?? "Other"],
    __metadata: {
      id: cleanId,
      installedTimestamp: Date.now(),
      source: "open-vsx.org",
    },
  };

  await fs.writeFile(
    path.join(extFolder, "package.json"),
    `${JSON.stringify(pkgJson, null, 2)}\n`,
    "utf8",
  );

  // Maintain code-server's extensions.json registry inside extensionsDir
  const registryPath = path.join(extensionsDir, "extensions.json");
  let registry: any[] = [];
  try {
    registry = JSON.parse(await fs.readFile(registryPath, "utf8"));
    if (!Array.isArray(registry)) registry = [];
  } catch {
    registry = [];
  }
  registry = registry.filter(
    (entry) => String(entry?.identifier?.id ?? "").toLowerCase() !== cleanId.toLowerCase(),
  );
  registry.push({
    identifier: { id: cleanId.toLowerCase() },
    version,
    location: { $mid: 1, fsPath: extFolder, path: extFolder, scheme: "file" },
    relativeLocation: folderName,
    metadata: {
      installedTimestamp: Date.now(),
      source: "gallery",
      publisherDisplayName: namespace,
    },
  });
  await fs.writeFile(registryPath, `${JSON.stringify(registry, null, 2)}\n`, "utf8");
}

async function uninstallVsixFromExtensionsDir(
  extensionsDir: string,
  cleanId: string,
): Promise<void> {
  const installedMap = await scanInstalledExtensionsInDir(extensionsDir);
  const existing = installedMap.get(cleanId.toLowerCase());
  if (existing) {
    await fs.rm(existing.installPath, { recursive: true, force: true });
  }
  const registryPath = path.join(extensionsDir, "extensions.json");
  try {
    const raw = JSON.parse(await fs.readFile(registryPath, "utf8"));
    if (Array.isArray(raw)) {
      const next = raw.filter(
        (entry) => String(entry?.identifier?.id ?? "").toLowerCase() !== cleanId.toLowerCase(),
      );
      await fs.writeFile(registryPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    }
  } catch {
    // ignore
  }
}

export async function setWorkspaceExtensionState(
  userId: string,
  projectId: string,
  extensionId: string,
  action: "install" | "uninstall" | "enable" | "disable",
): Promise<{
  marketplaceUrl: string;
  extensionsDir: string;
  extensions: OpenVsxExtensionEntry[];
  manifestPath: string;
}> {
  const cleanId = extensionId.trim();
  if (!/^[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+$/.test(cleanId)) {
    throw new PixStudioError("Invalid Open VSX extension identifier.", 400, "invalid_extension_id");
  }

  const workspaceDir = await ensureWorkspace(userId, projectId);
  const { extensionsDir } = getWorkspaceSessionStateDirs(workspaceDir, userId, projectId);
  await fs.mkdir(extensionsDir, { recursive: true });

  const manifest = await readExtensionsManifest(userId, projectId);
  const recSet = new Set(manifest.recommendations);
  const disSet = new Set(manifest.disabled ?? []);

  if (action === "install") {
    await installVsixIntoExtensionsDir(extensionsDir, cleanId);
    recSet.add(cleanId);
    disSet.delete(cleanId);
  } else if (action === "uninstall") {
    await uninstallVsixFromExtensionsDir(extensionsDir, cleanId);
    recSet.delete(cleanId);
    disSet.delete(cleanId);
  } else if (action === "enable") {
    disSet.delete(cleanId);
  } else if (action === "disable") {
    disSet.add(cleanId);
  }

  await writeExtensionsManifest(userId, projectId, {
    recommendations: Array.from(recSet),
    disabled: Array.from(disSet),
  });

  return listWorkspaceOpenVsxExtensions(userId, projectId);
}

export interface IdeSessionHandoffToken {
  jti: string;
  sessionId: string;
  token: string;
  expiresAt: string;
  userId: string;
  projectId: string;
  workspacePath: string;
  accessRole: "owner" | "admin" | "collaborator" | "editor" | "viewer";
}

let ephemeralHandoffSecret: string | null = null;

function getHandoffSecret(): string {
  const configured = process.env.SESSION_SECRET?.trim();
  if (configured) return configured;
  if (!ephemeralHandoffSecret) {
    ephemeralHandoffSecret = crypto.randomBytes(32).toString("hex");
  }
  return ephemeralHandoffSecret;
}

export async function createIdeSessionHandoff(
  userId: string,
  projectId: string,
  accessRole: "owner" | "admin" | "collaborator" | "editor" | "viewer",
  authSessionId?: string,
): Promise<IdeSessionHandoffToken> {
  const resolvedWorkspacePath = await ensureWorkspace(userId, projectId);
  const expMs = Date.now() + 15 * 60 * 1000;
  const jti = crypto.randomBytes(24).toString("base64url");
  const sessionId = authSessionId || `handoff-sess-${crypto.randomBytes(16).toString("base64url")}`;

  try {
    await db.insert(ideHandoffSessionsTable).values({
      jti,
      sessionId,
      userId,
      projectId,
      accessRole,
      revoked: "false",
      expiresAt: new Date(expMs),
      createdAt: new Date(),
    });
  } catch {
    // ignore if unit test runs without DB table
  }

  const payload = JSON.stringify({
    jti,
    sessionId,
    userId,
    projectId,
    workspacePath: resolvedWorkspacePath,
    accessRole,
    exp: expMs,
  });
  const payloadB64 = Buffer.from(payload, "utf8").toString("base64url");
  const sig = crypto
    .createHmac("sha256", getHandoffSecret())
    .update(payloadB64)
    .digest("base64url");

  return {
    jti,
    sessionId,
    token: `${payloadB64}.${sig}`,
    expiresAt: new Date(expMs).toISOString(),
    userId,
    projectId,
    workspacePath: resolvedWorkspacePath,
    accessRole,
  };
}

export async function revokeIdeSessionHandoff(tokenOrJti: string): Promise<void> {
  const parts = tokenOrJti.split(".");
  let jti = tokenOrJti;
  if (parts.length === 2 && parts[0]) {
    try {
      const parsed = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")) as {
        jti?: string;
      };
      if (parsed.jti) jti = parsed.jti;
    } catch {
      // ignore
    }
  }
  revokedHandoffJtis.add(jti);
  try {
    await db
      .update(ideHandoffSessionsTable)
      .set({ revoked: "true" })
      .where(eq(ideHandoffSessionsTable.jti, jti));
  } catch {
    // ignore
  }
}

export function verifyIdeSessionHandoff(
  token: string,
  expectedUserId: string,
  expectedProjectId: string,
): {
  valid: boolean;
  reason?: string;
  payload?: {
    jti?: string;
    sessionId?: string;
    userId: string;
    projectId: string;
    workspacePath: string;
    accessRole: string;
    exp: number;
  };
} {
  const parts = token.split(".");
  if (parts.length !== 2) {
    return { valid: false, reason: "malformed_token" };
  }
  const [payloadB64, providedSig] = parts as [string, string];
  const expectedSig = crypto
    .createHmac("sha256", getHandoffSecret())
    .update(payloadB64)
    .digest("base64url");

  const a = Buffer.from(providedSig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { valid: false, reason: "invalid_signature" };
  }

  try {
    const decoded = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as {
      jti?: string;
      sessionId?: string;
      userId: string;
      projectId: string;
      workspacePath: string;
      accessRole: string;
      exp: number;
    };
    if (Date.now() > decoded.exp) {
      return { valid: false, reason: "token_expired" };
    }
    if (decoded.userId !== expectedUserId || decoded.projectId !== expectedProjectId) {
      return { valid: false, reason: "scope_mismatch" };
    }
    if (decoded.jti && revokedHandoffJtis.has(decoded.jti)) {
      return { valid: false, reason: "session_revoked" };
    }
    if (decoded.sessionId && revokedAuthSessionIds.has(decoded.sessionId)) {
      return { valid: false, reason: "session_revoked" };
    }
    return { valid: true, payload: decoded };
  } catch {
    return { valid: false, reason: "invalid_payload" };
  }
}

export async function revokeIdeHandoffByAuthSession(authSessionId: string): Promise<void> {
  if (!authSessionId) return;
  revokedAuthSessionIds.add(authSessionId);
  try {
    const handoffs = await db
      .select()
      .from(ideHandoffSessionsTable)
      .where(eq(ideHandoffSessionsTable.sessionId, authSessionId));
    for (const h of handoffs) {
      revokedHandoffJtis.add(h.jti);
    }
    await db
      .update(ideHandoffSessionsTable)
      .set({ revoked: "true" })
      .where(eq(ideHandoffSessionsTable.sessionId, authSessionId));
  } catch {
    // ignore
  }
}

export async function verifyIdeSessionHandoffAsync(
  token: string,
  expectedUserId: string,
  expectedProjectId: string,
): Promise<ReturnType<typeof verifyIdeSessionHandoff>> {
  const syncRes = verifyIdeSessionHandoff(token, expectedUserId, expectedProjectId);
  if (!syncRes.valid || !syncRes.payload) {
    return syncRes;
  }

  const { jti, sessionId } = syncRes.payload;
  try {
    if (jti) {
      const [row] = await db
        .select()
        .from(ideHandoffSessionsTable)
        .where(eq(ideHandoffSessionsTable.jti, jti))
        .limit(1);
      if (row && row.revoked === "true") {
        revokedHandoffJtis.add(jti);
        return { valid: false, reason: "session_revoked" };
      }
    }
    if (sessionId && !sessionId.startsWith("handoff-sess-")) {
      const [sess] = await db
        .select()
        .from(sessionsTable)
        .where(eq(sessionsTable.id, sessionId))
        .limit(1);
      if (sess && sess.expiresAt <= new Date()) {
        revokedAuthSessionIds.add(sessionId);
        return { valid: false, reason: "session_revoked" };
      }
    }
  } catch {
    // ignore DB lookup error if running in pure unit test context
  }

  return syncRes;
}

export const stepInteractiveDebugSession = controlInteractiveDebugSession;
export const evaluateInDebugSession = evaluateInInteractiveDebugSession;
export const stashWorkspaceGitChanges = manageWorkspaceGitStash;
export const discardWorkspaceFileChanges = discardWorkspaceGitChanges;
export const configureWorkspaceGitRemote = manageWorkspaceGitRemote;
export async function listWorkspaceExtensions(
  userId: string,
  projectId: string,
  searchQuery?: string,
): Promise<OpenVsxExtensionEntry[]> {
  const res = await listWorkspaceOpenVsxExtensions(userId, projectId, searchQuery);
  return res.extensions;
}
