import { spawn } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type tsTypes from "typescript";
import { logger } from "../lib/logger";
import {
  assertWorkspacePath,
  ensureWorkspace,
  safeWorkspaceRelative,
} from "../workspace/local-workspace";
import { redactIndependentAgentText } from "../independent-agent/security";

type TypeScriptModule = typeof tsTypes;

export const EREN_TS_WORKER_IDLE_MS = 5 * 60 * 1000; // 5 minutes inactivity self-termination
const EREN_TS_WORKER_REAP_INTERVAL_MS = 30_000;
const MAX_WORKSPACE_FILES_INDEXED = 2_500;
const MAX_FILE_BYTES_INDEXED = 512_000;

const TS_JS_EXT_RE = /\.(?:[cm]?tsx?|[cm]?jsx?)$/i;
const BINARY_EXT_RE =
  /\.(?:png|jpe?g|gif|webp|ico|bmp|svgz|pdf|zip|tar|gz|tgz|bz2|xz|7z|woff2?|ttf|otf|eot|mp3|wav|ogg|mp4|webm|mov|avi|wasm|exe|dll|so|dylib|bin|db|sqlite3?|class|jar|pyc)$/i;
const ALWAYS_IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".cache",
  ".vite",
  "coverage",
  "dist",
  "build",
  "out",
  "__pycache__",
  ".venv",
  "venv",
  ".cosmic-data",
]);

let cachedTsModule: TypeScriptModule | null | undefined;

export function loadWarmTypeScript(): TypeScriptModule | null {
  if (cachedTsModule !== undefined) return cachedTsModule;
  const candidates = [
    () => {
      const req = createRequire(import.meta.url);
      return req("typescript") as TypeScriptModule;
    },
    () => {
      const req = createRequire(path.join(process.cwd(), "package.json"));
      return req("typescript") as TypeScriptModule;
    },
    () => {
      const req = createRequire("/app/applet/package.json");
      return req("typescript") as TypeScriptModule;
    },
  ];
  for (const loader of candidates) {
    try {
      const mod = loader();
      if (mod && typeof mod.createLanguageService === "function") {
        cachedTsModule = mod;
        return cachedTsModule;
      }
    } catch {
      // try next candidate
    }
  }
  cachedTsModule = null;
  return null;
}

// ============================================================================
// .gitignore & Glob Pattern Matching Helpers
// ============================================================================

interface GitIgnoreRule {
  negated: boolean;
  dirOnly: boolean;
  anchored: boolean;
  baseDir: string; // "" for root, or "sub/dir"
  regex: RegExp;
}

function globToRegExpBody(pattern: string): string {
  let out = "";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 3;
          continue;
        }
        out += ".*";
        i += 2;
        continue;
      }
      out += "[^/]*";
      i += 1;
      continue;
    }
    if (ch === "?") {
      out += "[^/]";
      i += 1;
      continue;
    }
    if (ch === "{") {
      const closeIdx = pattern.indexOf("}", i + 1);
      if (closeIdx > i + 1) {
        const inner = pattern.slice(i + 1, closeIdx);
        const parts = inner
          .split(",")
          .map((p) => globToRegExpBody(p.trim()))
          .filter(Boolean);
        if (parts.length > 0) {
          out += `(?:${parts.join("|")})`;
          i = closeIdx + 1;
          continue;
        }
      }
    }
    if ("\\^$.|+()[]{}".includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
    i += 1;
  }
  return out;
}

export function compileGlobMatcher(globPattern: string): (relPath: string) => boolean {
  const normalized = globPattern.trim().replaceAll("\\", "/").replace(/^\.\//, "");
  if (!normalized) return () => true;
  const hasSlash = normalized.includes("/");
  const body = globToRegExpBody(normalized);
  const fullRe = hasSlash
    ? new RegExp(`^${body}$`, "i")
    : new RegExp(`(?:^|/)${body}$`, "i");
  return (relPath: string) => fullRe.test(relPath.replaceAll("\\", "/"));
}

function parseGitIgnoreContent(content: string, baseDir: string): GitIgnoreRule[] {
  const rules: GitIgnoreRule[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    let negated = false;
    let pat = trimmed;
    if (pat.startsWith("!")) {
      negated = true;
      pat = pat.slice(1);
    }
    if (!pat) continue;
    let dirOnly = false;
    if (pat.endsWith("/")) {
      dirOnly = true;
      pat = pat.slice(0, -1);
    }
    let anchored = false;
    if (pat.startsWith("/")) {
      anchored = true;
      pat = pat.slice(1);
    } else if (pat.includes("/")) {
      anchored = true;
    }
    if (!pat) continue;
    const body = globToRegExpBody(pat);
    const regex = anchored
      ? new RegExp(`^${body}(?:/.*)?$`)
      : new RegExp(`(?:^|/)${body}(?:/.*)?$`);
    rules.push({ negated, dirOnly, anchored, baseDir, regex });
  }
  return rules;
}

function isIgnoredByGitRules(
  relPath: string,
  isDirectory: boolean,
  rules: GitIgnoreRule[],
): boolean {
  const norm = relPath.replaceAll("\\", "/");
  let ignored = false;
  for (const rule of rules) {
    let target = norm;
    if (rule.baseDir) {
      if (norm !== rule.baseDir && !norm.startsWith(`${rule.baseDir}/`)) {
        continue;
      }
      target = norm.slice(rule.baseDir.length + 1);
      if (!target) continue;
    }
    if (rule.dirOnly && !isDirectory) {
      // A directory-only ignore rule also ignores files nested inside that directory
      const parts = target.split("/");
      let matchedDir = false;
      for (let i = 1; i < parts.length; i += 1) {
        const prefix = parts.slice(0, i).join("/");
        if (rule.regex.test(prefix)) {
          matchedDir = true;
          break;
        }
      }
      if (matchedDir) {
        ignored = !rule.negated;
      }
      continue;
    }
    if (rule.regex.test(target)) {
      ignored = !rule.negated;
    }
  }
  return ignored;
}

async function loadGitIgnoreRulesForDir(
  absDir: string,
  relDir: string,
): Promise<GitIgnoreRule[]> {
  try {
    const content = await fs.readFile(path.join(absDir, ".gitignore"), "utf8");
    return parseGitIgnoreContent(content, relDir);
  } catch {
    return [];
  }
}

async function walkWorkspaceFilesFiltered(input: {
  rootDir: string;
  startRelDir?: string;
  protectedPathPattern?: RegExp;
  maxFiles?: number;
  respectGitIgnore?: boolean;
}): Promise<Array<{ relPath: string; absPath: string; size: number; mtimeMs: number }>> {
  const maxFiles = input.maxFiles ?? MAX_WORKSPACE_FILES_INDEXED;
  const respectGitIgnore = input.respectGitIgnore !== false;
  const results: Array<{ relPath: string; absPath: string; size: number; mtimeMs: number }> = [];

  const rootRules = respectGitIgnore ? await loadGitIgnoreRulesForDir(input.rootDir, "") : [];

  const walk = async (absDir: string, relDir: string, inheritedRules: GitIgnoreRule[]): Promise<void> => {
    if (results.length >= maxFiles) return;
    let activeRules = inheritedRules;
    if (respectGitIgnore && relDir) {
      const localRules = await loadGitIgnoreRulesForDir(absDir, relDir);
      if (localRules.length > 0) {
        activeRules = [...inheritedRules, ...localRules];
      }
    }

    let entries;
    try {
      entries = await fs.readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      if (entry.isSymbolicLink()) continue;
      const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
      const absPath = path.join(absDir, entry.name);

      if (entry.isDirectory()) {
        if (ALWAYS_IGNORED_DIRS.has(entry.name)) continue;
        if (input.protectedPathPattern?.test(relPath)) continue;
        if (respectGitIgnore && isIgnoredByGitRules(relPath, true, activeRules)) continue;
        await walk(absPath, relPath, activeRules);
      } else if (entry.isFile()) {
        if (input.protectedPathPattern?.test(relPath)) continue;
        if (respectGitIgnore && isIgnoredByGitRules(relPath, false, activeRules)) continue;
        try {
          const stat = await fs.stat(absPath);
          results.push({
            relPath,
            absPath,
            size: stat.size,
            mtimeMs: stat.mtimeMs,
          });
        } catch {
          // skip unreadable file
        }
      }
    }
  };

  if (input.startRelDir) {
    const startAbs = path.join(input.rootDir, input.startRelDir);
    try {
      const stat = await fs.stat(startAbs);
      if (stat.isFile()) {
        if (!input.protectedPathPattern?.test(input.startRelDir)) {
          results.push({
            relPath: input.startRelDir,
            absPath: startAbs,
            size: stat.size,
            mtimeMs: stat.mtimeMs,
          });
        }
        return results;
      }
      if (stat.isDirectory()) {
        await walk(startAbs, input.startRelDir, rootRules);
      }
    } catch {
      // path not found
    }
  } else {
    await walk(input.rootDir, "", rootRules);
  }

  return results;
}

// ============================================================================
// Warm In-Process TypeScript Language Service Worker Pool
// ============================================================================

interface CachedTsFile {
  version: number;
  mtimeMs: number;
  size: number;
  content: string;
  dirty: boolean;
}

interface WorkspaceLanguageServiceEntry {
  key: string;
  ownerId: string;
  projectId: string;
  rootDir: string;
  service: tsTypes.LanguageService;
  documentRegistry: tsTypes.DocumentRegistry;
  files: Map<string, CachedTsFile>; // normalized absolute path -> file state
  rootFileNames: string[];
  compilerOptions: tsTypes.CompilerOptions;
  tsconfigMtimeMs: number | null;
  createdAt: number;
  lastUsedAt: number;
  syncCount: number;
}

const languageServicePool = new Map<string, WorkspaceLanguageServiceEntry>();
let reaperTimer: NodeJS.Timeout | null = null;

function workspacePoolKey(ownerId: string, projectId: string): string {
  return `${ownerId}::${projectId}`;
}

function normalizePosixPath(p: string): string {
  return path.resolve(p).replaceAll("\\", "/");
}

function defaultCompilerOptions(ts: TypeScriptModule): tsTypes.CompilerOptions {
  return {
    allowJs: true,
    checkJs: false,
    jsx: ts.JsxEmit.Preserve,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    esModuleInterop: true,
    allowSyntheticDefaultImports: true,
    resolveJsonModule: true,
    isolatedModules: true,
    noEmit: true,
    skipLibCheck: true,
    strict: false,
    allowImportingTsExtensions: true,
  };
}

function loadCompilerOptionsForWorkspace(
  ts: TypeScriptModule,
  rootDir: string,
): { options: tsTypes.CompilerOptions; tsconfigMtimeMs: number | null } {
  const tsconfigPath = path.join(rootDir, "tsconfig.json");
  if (!existsSync(tsconfigPath)) {
    return { options: defaultCompilerOptions(ts), tsconfigMtimeMs: null };
  }
  try {
    const readRes = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
    if (readRes.error || !readRes.config) {
      return { options: defaultCompilerOptions(ts), tsconfigMtimeMs: null };
    }
    const parsed = ts.parseJsonConfigFileContent(
      readRes.config,
      ts.sys,
      rootDir,
      { noEmit: true, skipLibCheck: true },
      tsconfigPath,
    );
    const merged: tsTypes.CompilerOptions = {
      ...defaultCompilerOptions(ts),
      ...parsed.options,
      noEmit: true,
      skipLibCheck: true,
    };
    return { options: merged, tsconfigMtimeMs: Date.now() };
  } catch {
    return { options: defaultCompilerOptions(ts), tsconfigMtimeMs: null };
  }
}

function ensureReaperRunning(): void {
  if (reaperTimer) return;
  reaperTimer = setInterval(() => {
    reapIdleLanguageServices();
  }, EREN_TS_WORKER_REAP_INTERVAL_MS);
  if (typeof reaperTimer.unref === "function") {
    reaperTimer.unref();
  }
}

export function reapIdleLanguageServices(options?: {
  nowMs?: number;
  ttlMs?: number;
}): string[] {
  const nowMs = options?.nowMs ?? Date.now();
  const ttlMs = options?.ttlMs ?? EREN_TS_WORKER_IDLE_MS;
  const disposed: string[] = [];

  for (const [key, entry] of languageServicePool.entries()) {
    if (nowMs - entry.lastUsedAt >= ttlMs) {
      try {
        entry.service.dispose();
      } catch {
        // ignore dispose errors
      }
      languageServicePool.delete(key);
      disposed.push(key);
    }
  }

  if (disposed.length > 0) {
    logger.info(
      { disposedCount: disposed.length, remaining: languageServicePool.size },
      "Reaped idle Eren TypeScript language service workers",
    );
  }

  if (languageServicePool.size === 0 && reaperTimer) {
    clearInterval(reaperTimer);
    reaperTimer = null;
  }

  return disposed;
}

export function disposeLanguageServiceForWorkspace(ownerId: string, projectId: string): boolean {
  const key = workspacePoolKey(ownerId, projectId);
  const entry = languageServicePool.get(key);
  if (!entry) return false;
  try {
    entry.service.dispose();
  } catch {
    // ignore
  }
  languageServicePool.delete(key);
  if (languageServicePool.size === 0 && reaperTimer) {
    clearInterval(reaperTimer);
    reaperTimer = null;
  }
  return true;
}

export function disposeAllLanguageServices(): number {
  const count = languageServicePool.size;
  for (const entry of languageServicePool.values()) {
    try {
      entry.service.dispose();
    } catch {
      // ignore
    }
  }
  languageServicePool.clear();
  if (reaperTimer) {
    clearInterval(reaperTimer);
    reaperTimer = null;
  }
  return count;
}

export function getActiveLanguageServiceStats(): {
  activeCount: number;
  workspaces: Array<{
    key: string;
    ownerId: string;
    projectId: string;
    fileCount: number;
    createdAt: number;
    lastUsedAt: number;
    syncCount: number;
  }>;
} {
  return {
    activeCount: languageServicePool.size,
    workspaces: Array.from(languageServicePool.values()).map((e) => ({
      key: e.key,
      ownerId: e.ownerId,
      projectId: e.projectId,
      fileCount: e.rootFileNames.length,
      createdAt: e.createdAt,
      lastUsedAt: e.lastUsedAt,
      syncCount: e.syncCount,
    })),
  };
}

/**
 * Mark a modified/created/deleted file dirty on an active warm TS worker so the
 * next semantic query immediately re-reads it even if mtimeMs didn't tick.
 */
export function invalidateWorkspaceLanguageServiceFile(
  ownerId: string,
  projectId: string,
  relPath?: string,
): void {
  const entry = languageServicePool.get(workspacePoolKey(ownerId, projectId));
  if (!entry) return;
  if (!relPath) {
    for (const cached of entry.files.values()) {
      cached.dirty = true;
    }
    return;
  }
  const absNorm = normalizePosixPath(path.join(entry.rootDir, relPath));
  const cached = entry.files.get(absNorm);
  if (cached) {
    cached.dirty = true;
    cached.version += 1;
  }
}

async function ensureWarmLanguageService(
  ownerId: string,
  projectId: string,
  protectedPathPattern?: RegExp,
): Promise<{ ts: TypeScriptModule; entry: WorkspaceLanguageServiceEntry } | null> {
  const ts = loadWarmTypeScript();
  if (!ts) return null;

  const rootDir = await ensureWorkspace(ownerId, projectId);
  const key = workspacePoolKey(ownerId, projectId);
  let entry = languageServicePool.get(key);

  if (!entry || entry.rootDir !== rootDir) {
    if (entry) {
      try {
        entry.service.dispose();
      } catch {
        // ignore
      }
      languageServicePool.delete(key);
    }

    const { options, tsconfigMtimeMs } = loadCompilerOptionsForWorkspace(ts, rootDir);
    const files = new Map<string, CachedTsFile>();
    const documentRegistry = ts.createDocumentRegistry();

    const state: WorkspaceLanguageServiceEntry = {
      key,
      ownerId,
      projectId,
      rootDir,
      service: null as unknown as tsTypes.LanguageService,
      documentRegistry,
      files,
      rootFileNames: [],
      compilerOptions: options,
      tsconfigMtimeMs,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      syncCount: 0,
    };

    const host: tsTypes.LanguageServiceHost = {
      getScriptFileNames: () => state.rootFileNames,
      getScriptVersion: (fileName) => {
        const norm = normalizePosixPath(fileName);
        const rec = state.files.get(norm);
        return rec ? String(rec.version) : "0";
      },
      getScriptSnapshot: (fileName) => {
        const norm = normalizePosixPath(fileName);
        const rec = state.files.get(norm);
        if (rec) {
          return ts.ScriptSnapshot.fromString(rec.content);
        }
        // Fallback to TypeScript stdlib / installed node_modules type definitions
        const content = ts.sys.readFile(fileName);
        if (typeof content === "string") {
          return ts.ScriptSnapshot.fromString(content);
        }
        return undefined;
      },
      getCurrentDirectory: () => state.rootDir,
      getCompilationSettings: () => state.compilerOptions,
      getDefaultLibFileName: (opts) => ts.getDefaultLibFilePath(opts),
      fileExists: (fileName) => {
        const norm = normalizePosixPath(fileName);
        if (state.files.has(norm)) return true;
        return ts.sys.fileExists(fileName);
      },
      readFile: (fileName) => {
        const norm = normalizePosixPath(fileName);
        const rec = state.files.get(norm);
        if (rec) return rec.content;
        return ts.sys.readFile(fileName);
      },
      readDirectory: ts.sys.readDirectory,
      directoryExists: ts.sys.directoryExists,
      getDirectories: ts.sys.getDirectories,
      realpath: ts.sys.realpath,
    };

    state.service = ts.createLanguageService(host, documentRegistry);
    languageServicePool.set(key, state);
    ensureReaperRunning();
    entry = state;
  }

  // Incrementally sync workspace TS/JS files into the warm Language Service
  const walked = await walkWorkspaceFilesFiltered({
    rootDir: entry.rootDir,
    protectedPathPattern,
    maxFiles: MAX_WORKSPACE_FILES_INDEXED,
    respectGitIgnore: true,
  });

  const seenAbs = new Set<string>();
  const nextRootFiles: string[] = [];

  for (const file of walked) {
    if (!TS_JS_EXT_RE.test(file.relPath)) continue;
    if (file.size > MAX_FILE_BYTES_INDEXED) continue;
    const absNorm = normalizePosixPath(file.absPath);
    seenAbs.add(absNorm);
    nextRootFiles.push(absNorm);

    const existing = entry.files.get(absNorm);
    if (
      !existing ||
      existing.dirty ||
      existing.mtimeMs !== file.mtimeMs ||
      existing.size !== file.size
    ) {
      try {
        const content = await fs.readFile(file.absPath, "utf8");
        entry.files.set(absNorm, {
          version: (existing?.version ?? 0) + 1,
          mtimeMs: file.mtimeMs,
          size: file.size,
          content,
          dirty: false,
        });
      } catch {
        // skip unreadable
      }
    }
  }

  for (const cachedPath of Array.from(entry.files.keys())) {
    if (!seenAbs.has(cachedPath)) {
      entry.files.delete(cachedPath);
    }
  }

  // Reload tsconfig.json if it appeared or changed
  const tsconfigPath = path.join(entry.rootDir, "tsconfig.json");
  try {
    const stat = await fs.stat(tsconfigPath);
    if (entry.tsconfigMtimeMs === null || Math.abs(stat.mtimeMs - entry.tsconfigMtimeMs) > 1) {
      const reloaded = loadCompilerOptionsForWorkspace(ts, entry.rootDir);
      entry.compilerOptions = reloaded.options;
      entry.tsconfigMtimeMs = stat.mtimeMs;
    }
  } catch {
    if (entry.tsconfigMtimeMs !== null) {
      entry.compilerOptions = defaultCompilerOptions(ts);
      entry.tsconfigMtimeMs = null;
    }
  }

  entry.rootFileNames = nextRootFiles;
  entry.lastUsedAt = Date.now();
  entry.syncCount += 1;

  return { ts, entry };
}

// ============================================================================
// Semantic find_references powered by Warm TS Language Service
// ============================================================================

export interface SemanticReferenceMatch {
  path: string;
  line: number;
  col: number;
  snippet: string;
  isDefinition?: boolean;
  isWriteAccess?: boolean;
}

export interface SemanticReferencesResult {
  ok: boolean;
  symbol: string;
  engine: "typescript-language-service" | "hybrid" | "text-fallback";
  matches: SemanticReferenceMatch[];
  total_matches: number;
  truncated: boolean;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isLikelyBinaryBuffer(buf: Buffer): boolean {
  const limit = Math.min(buf.length, 512);
  for (let i = 0; i < limit; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export async function findSemanticReferences(input: {
  ownerId: string;
  projectId: string;
  symbol: string;
  filterPath?: string;
  protectedPathPattern?: RegExp;
  maxMatches?: number;
}): Promise<SemanticReferencesResult> {
  const symbol = input.symbol.trim();
  const maxMatches = input.maxMatches ?? 50;
  const filterPath = input.filterPath
    ? safeWorkspaceRelative(input.filterPath).replace(/\/+$/, "")
    : "";

  const matchesFilterPath = (relPath: string): boolean => {
    if (!filterPath) return true;
    return relPath === filterPath || relPath.startsWith(`${filterPath}/`);
  };

  const warm = await ensureWarmLanguageService(
    input.ownerId,
    input.projectId,
    input.protectedPathPattern,
  );

  const collectedMap = new Map<string, SemanticReferenceMatch>();
  let usedTsLsp = false;

  if (warm && warm.entry.rootFileNames.length > 0) {
    const { ts, entry } = warm;
    const program = entry.service.getProgram();
    const rootNorm = normalizePosixPath(entry.rootDir);

    if (program) {
      usedTsLsp = true;
      const visitedPositions = new Set<string>();
      const candidateNodes: Array<{
        absFile: string;
        pos: number;
        isDeclaration: boolean;
      }> = [];

      // Collect AST Identifier nodes matching `symbol` (comments & string literals are NEVER Identifiers)
      for (const absFile of entry.rootFileNames) {
        const sf = program.getSourceFile(absFile);
        if (!sf) continue;

        const visit = (node: tsTypes.Node): void => {
          if (ts.isIdentifier(node) && node.text === symbol) {
            const parent = node.parent;
            const isDeclaration =
              Boolean(parent) &&
              ((ts.isFunctionDeclaration(parent) && parent.name === node) ||
                (ts.isClassDeclaration(parent) && parent.name === node) ||
                (ts.isInterfaceDeclaration(parent) && parent.name === node) ||
                (ts.isTypeAliasDeclaration(parent) && parent.name === node) ||
                (ts.isEnumDeclaration(parent) && parent.name === node) ||
                (ts.isVariableDeclaration(parent) && parent.name === node) ||
                (ts.isMethodDeclaration(parent) && parent.name === node) ||
                (ts.isPropertyDeclaration(parent) && parent.name === node) ||
                (ts.isPropertySignature(parent) && parent.name === node) ||
                (ts.isMethodSignature(parent) && parent.name === node) ||
                (ts.isParameter(parent) && parent.name === node));
            candidateNodes.push({
              absFile,
              pos: node.getStart(sf),
              isDeclaration,
            });
          }
          ts.forEachChild(node, visit);
        };
        visit(sf);
      }

      // Prioritize declaration nodes first so LanguageService.findReferences groups each symbol cleanly
      candidateNodes.sort((a, b) => Number(b.isDeclaration) - Number(a.isDeclaration));

      for (const cand of candidateNodes) {
        const posKey = `${cand.absFile}:${cand.pos}`;
        if (visitedPositions.has(posKey)) continue;

        let referencedSymbols: tsTypes.ReferencedSymbol[] | undefined;
        try {
          referencedSymbols = entry.service.findReferences(cand.absFile, cand.pos);
        } catch {
          referencedSymbols = undefined;
        }

        if (!referencedSymbols || referencedSymbols.length === 0) {
          continue;
        }

        for (const refSym of referencedSymbols) {
          for (const ref of refSym.references) {
            const refAbs = normalizePosixPath(ref.fileName);
            visitedPositions.add(`${refAbs}:${ref.textSpan.start}`);
            if (!refAbs.startsWith(`${rootNorm}/`)) continue;
            const relPath = refAbs.slice(rootNorm.length + 1);
            if (input.protectedPathPattern?.test(relPath)) continue;
            if (!matchesFilterPath(relPath)) continue;

            const refSf = program.getSourceFile(refAbs);
            if (!refSf) continue;

            const lc = refSf.getLineAndCharacterOfPosition(ref.textSpan.start);
            const lineNum = lc.line + 1;
            const colNum = lc.character + 1;
            const lineStart = refSf.getPositionOfLineAndCharacter(lc.line, 0);
            const lineEnd =
              lc.line + 1 < refSf.getLineStarts().length
                ? refSf.getLineStarts()[lc.line + 1]!
                : refSf.text.length;
            const rawLineText = refSf.text.slice(lineStart, lineEnd).replace(/\r?\n$/, "");
            const dedupeKey = `${relPath}:${lineNum}:${colNum}`;

            const existing = collectedMap.get(dedupeKey);
            const isDef = Boolean(
              (ref as unknown as { isDefinition?: boolean }).isDefinition ||
                (refSym.definition.fileName === ref.fileName &&
                  refSym.definition.textSpan.start === ref.textSpan.start),
            );
            if (!existing || (isDef && !existing.isDefinition)) {
              collectedMap.set(dedupeKey, {
                path: relPath,
                line: lineNum,
                col: colNum,
                snippet: redactIndependentAgentText(rawLineText.trim().slice(0, 180)),
                isDefinition: isDef,
                isWriteAccess: Boolean(ref.isWriteAccess),
              });
            }
          }
        }
      }
    }
  }

  // For non-TS/JS files (e.g. Python, Go, CSS) ONLY when no TS/JS matches were found
  // or when filterPath explicitly points to a non-TS/JS file.
  const filterTargetsNonTs = Boolean(filterPath && !TS_JS_EXT_RE.test(filterPath) && path.extname(filterPath));
  let usedTextFallback = false;

  if ((!usedTsLsp || collectedMap.size === 0 || filterTargetsNonTs)) {
    const rootDir = await ensureWorkspace(input.ownerId, input.projectId);
    const walked = await walkWorkspaceFilesFiltered({
      rootDir,
      startRelDir: filterPath || undefined,
      protectedPathPattern: input.protectedPathPattern,
      maxFiles: 1_000,
      respectGitIgnore: true,
    });

    const isSimpleWord = /^[A-Za-z0-9_$]+$/.test(symbol);
    const escaped = escapeRegExp(symbol);
    const matcher = isSimpleWord
      ? new RegExp(`(?<![A-Za-z0-9_$])${escaped}(?![A-Za-z0-9_$])`, "g")
      : new RegExp(escaped, "g");

    for (const file of walked) {
      // Never pollute TS/JS results with naive regex scans if TS LSP already analyzed TS/JS files
      if (usedTsLsp && TS_JS_EXT_RE.test(file.relPath)) continue;
      if (BINARY_EXT_RE.test(file.relPath)) continue;
      if (file.size > MAX_FILE_BYTES_INDEXED) continue;
      if (!matchesFilterPath(file.relPath)) continue;

      let buf: Buffer;
      try {
        buf = await fs.readFile(file.absPath);
      } catch {
        continue;
      }
      if (isLikelyBinaryBuffer(buf)) continue;
      const content = buf.toString("utf8");
      const lines = content.split("\n");
      for (let li = 0; li < lines.length; li += 1) {
        const lineText = lines[li]!;
        if (!lineText.includes(symbol)) continue;
        matcher.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = matcher.exec(lineText)) !== null) {
          usedTextFallback = true;
          const dedupeKey = `${file.relPath}:${li + 1}:${m.index + 1}`;
          if (!collectedMap.has(dedupeKey)) {
            collectedMap.set(dedupeKey, {
              path: file.relPath,
              line: li + 1,
              col: m.index + 1,
              snippet: redactIndependentAgentText(lineText.trim().slice(0, 180)),
            });
          }
          if (m[0].length === 0) break;
        }
      }
    }
  }

  const allMatches = Array.from(collectedMap.values()).sort((a, b) => {
    if (a.path !== b.path) return a.path.localeCompare(b.path);
    if (a.line !== b.line) return a.line - b.line;
    return a.col - b.col;
  });

  const engine: SemanticReferencesResult["engine"] =
    usedTsLsp && usedTextFallback
      ? "hybrid"
      : usedTsLsp
        ? "typescript-language-service"
        : "text-fallback";

  return {
    ok: true,
    symbol,
    engine,
    matches: allMatches.slice(0, maxMatches),
    total_matches: allMatches.length,
    truncated: allMatches.length > maxMatches,
  };
}

// ============================================================================
// Warm TypeScript Diagnostics (In-Process, Zero Cold `tsc` Spawn)
// ============================================================================

export interface WarmDiagnosticItem {
  file: string;
  line: number;
  col: number;
  message: string;
  code?: number;
}

export async function getWarmTypeScriptDiagnostics(input: {
  ownerId: string;
  projectId: string;
  protectedPathPattern?: RegExp;
  cap?: number;
}): Promise<{
  available: boolean;
  diagnostics: WarmDiagnosticItem[];
  fileCount: number;
}> {
  const cap = input.cap ?? 50;
  const warm = await ensureWarmLanguageService(
    input.ownerId,
    input.projectId,
    input.protectedPathPattern,
  );
  if (!warm) {
    return { available: false, diagnostics: [], fileCount: 0 };
  }

  const { ts, entry } = warm;
  const tsFiles = entry.rootFileNames.filter((f) => /\.(?:[cm]?tsx?)$/i.test(f));
  if (tsFiles.length === 0) {
    return { available: false, diagnostics: [], fileCount: 0 };
  }

  const rootNorm = normalizePosixPath(entry.rootDir);
  const seen = new Set<string>();
  const out: WarmDiagnosticItem[] = [];

  for (const absFile of tsFiles) {
    if (out.length >= cap * 2) break;
    let fileDiags: tsTypes.Diagnostic[] = [];
    try {
      fileDiags = [
        ...entry.service.getSyntacticDiagnostics(absFile),
        ...entry.service.getSemanticDiagnostics(absFile),
      ];
    } catch {
      continue;
    }

    for (const diag of fileDiags) {
      if (diag.category !== ts.DiagnosticCategory.Error) continue;
      const sf = diag.file;
      let relPath = absFile.startsWith(`${rootNorm}/`)
        ? absFile.slice(rootNorm.length + 1)
        : path.basename(absFile);
      let line = 1;
      let col = 1;
      if (sf) {
        const sfNorm = normalizePosixPath(sf.fileName);
        if (sfNorm.startsWith(`${rootNorm}/`)) {
          relPath = sfNorm.slice(rootNorm.length + 1);
        }
        if (typeof diag.start === "number") {
          const lc = sf.getLineAndCharacterOfPosition(diag.start);
          line = lc.line + 1;
          col = lc.character + 1;
        }
      }
      if (input.protectedPathPattern?.test(relPath)) continue;

      const msgText = ts.flattenDiagnosticMessageText(diag.messageText, " ");
      const cleanMsg = redactIndependentAgentText(`TS${diag.code}: ${msgText}`).slice(0, 240);
      const dedupeKey = `${relPath}:${line}:${col}:${cleanMsg}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      out.push({
        file: relPath,
        line,
        col,
        message: cleanMsg,
        code: diag.code,
      });
    }
  }

  return {
    available: true,
    diagnostics: out,
    fileCount: tsFiles.length,
  };
}

// ============================================================================
// Fast Workspace Search (`ripgrep` / `rg` with .gitignore + Glob + Regex Node Fallback)
// ============================================================================

export interface FastSearchMatch {
  path: string;
  line: number;
  context: string;
}

export interface FastSearchResult {
  engine: "ripgrep" | "node-fast-search";
  matches: FastSearchMatch[];
  total_matches: number;
  truncated: boolean;
}

let cachedSystemRgPath: string | null | undefined;

export function resolveRipgrepBinary(): string | null {
  const envOverride = process.env.EREN_RG_BIN?.trim();
  if (envOverride) {
    return existsSync(envOverride) ? envOverride : null;
  }
  if (cachedSystemRgPath !== undefined) return cachedSystemRgPath;
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, process.platform === "win32" ? "rg.exe" : "rg");
    if (existsSync(candidate)) {
      cachedSystemRgPath = candidate;
      return cachedSystemRgPath;
    }
  }
  cachedSystemRgPath = null;
  return null;
}

async function runRipgrepSearch(input: {
  rgBin: string;
  rootDir: string;
  query: string;
  filterPath?: string;
  glob?: string;
  isRegex: boolean;
  maxResults: number;
  protectedPathPattern?: RegExp;
  signal?: AbortSignal;
}): Promise<FastSearchResult> {
  const args: string[] = [
    "--json",
    "--line-number",
    "--no-heading",
    "--color=never",
    "--ignore-case",
    "--max-filesize",
    "512K",
    "--glob",
    "!.git",
    "--glob",
    "!node_modules",
  ];
  if (!input.isRegex) {
    args.push("--fixed-strings");
  }
  if (input.glob?.trim()) {
    args.push("--glob", input.glob.trim());
  }
  args.push("--", input.query);
  if (input.filterPath) {
    args.push(input.filterPath);
  } else {
    args.push(".");
  }

  return await new Promise<FastSearchResult>((resolve, reject) => {
    const child = spawn(input.rgBin, args, {
      cwd: input.rootDir,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        HOME: process.env.HOME ?? "/tmp",
      },
    });

    const matches: FastSearchMatch[] = [];
    let totalMatches = 0;
    let buffer = "";
    let stderrBuf = "";
    let killedEarly = false;

    const hardTimeout = setTimeout(() => {
      killedEarly = true;
      child.kill("SIGKILL");
    }, 15_000);

    const onAbort = () => {
      killedEarly = true;
      child.kill("SIGKILL");
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });

    const processLine = (line: string) => {
      if (!line.trim()) return;
      try {
        const parsed = JSON.parse(line) as {
          type?: string;
          data?: {
            path?: { text?: string };
            line_number?: number;
            lines?: { text?: string };
          };
        };
        if (parsed.type !== "match" || !parsed.data?.path?.text) return;
        const relPath = parsed.data.path.text
          .replaceAll("\\", "/")
          .replace(/^\.\//, "");
        if (input.protectedPathPattern?.test(relPath)) return;
        totalMatches += 1;
        if (matches.length < input.maxResults) {
          matches.push({
            path: relPath,
            line: parsed.data.line_number ?? 1,
            context: redactIndependentAgentText(
              (parsed.data.lines?.text ?? "").trim().slice(0, 300),
            ),
          });
        } else if (totalMatches >= input.maxResults + 200 && !killedEarly) {
          killedEarly = true;
          child.kill("SIGTERM");
        }
      } catch {
        // ignore non-JSON lines
      }
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      let nlIdx = buffer.indexOf("\n");
      while (nlIdx !== -1) {
        processLine(buffer.slice(0, nlIdx));
        buffer = buffer.slice(nlIdx + 1);
        nlIdx = buffer.indexOf("\n");
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (stderrBuf.length < 2048) stderrBuf += chunk;
    });

    child.on("error", (err) => {
      clearTimeout(hardTimeout);
      input.signal?.removeEventListener("abort", onAbort);
      reject(err);
    });

    child.on("close", (code) => {
      clearTimeout(hardTimeout);
      input.signal?.removeEventListener("abort", onAbort);
      if (buffer.trim()) processLine(buffer);
      // rg exit codes: 0 = matches found, 1 = no matches, 2 = error
      if (code === 2 && !killedEarly) {
        reject(new Error(stderrBuf.trim() || "ripgrep search error"));
        return;
      }
      resolve({
        engine: "ripgrep",
        matches,
        total_matches: totalMatches,
        truncated: totalMatches > input.maxResults,
      });
    });
  });
}

export async function fastSearchWorkspace(input: {
  ownerId: string;
  projectId: string;
  query: string;
  filterPath?: string;
  glob?: string;
  isRegex?: boolean;
  maxResults?: number;
  protectedPathPattern?: RegExp;
  signal?: AbortSignal;
}): Promise<FastSearchResult> {
  const query = input.query;
  const maxResults = Math.max(1, Math.min(100, input.maxResults ?? 50));
  const isRegex = Boolean(input.isRegex);
  const filterPath = input.filterPath
    ? safeWorkspaceRelative(input.filterPath).replace(/\/+$/, "")
    : "";

  // Validate regex up front so both rg and fallback behave identically on invalid patterns
  let compiledRegex: RegExp | null = null;
  if (isRegex) {
    try {
      compiledRegex = new RegExp(query, "i");
    } catch (err) {
      throw new Error(
        `Invalid regular expression '${query}': ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const rootDir = await ensureWorkspace(input.ownerId, input.projectId);
  if (filterPath) {
    await assertWorkspacePath(rootDir, filterPath, true).catch(() => null);
  }

  // 1. Prefer native ripgrep (`rg`) when installed on PATH (or configured via EREN_RG_BIN)
  const rgBin = resolveRipgrepBinary();
  if (rgBin) {
    try {
      return await runRipgrepSearch({
        rgBin,
        rootDir,
        query,
        filterPath: filterPath || undefined,
        glob: input.glob,
        isRegex,
        maxResults,
        protectedPathPattern: input.protectedPathPattern,
        signal: input.signal,
      });
    } catch (err) {
      logger.warn({ err, rgBin }, "ripgrep invocation failed; falling back to fast Node search");
    }
  }

  // 2. Fast .gitignore-aware, glob + regex Node fallback
  const globMatcher = input.glob?.trim() ? compileGlobMatcher(input.glob) : null;
  const walked = await walkWorkspaceFilesFiltered({
    rootDir,
    startRelDir: filterPath || undefined,
    protectedPathPattern: input.protectedPathPattern,
    maxFiles: MAX_WORKSPACE_FILES_INDEXED,
    respectGitIgnore: true,
  });

  const candidates = walked.filter((f) => {
    if (f.size > MAX_FILE_BYTES_INDEXED) return false;
    if (BINARY_EXT_RE.test(f.relPath)) return false;
    if (globMatcher && !globMatcher(f.relPath)) return false;
    return true;
  });

  const needleLower = query.toLowerCase();
  const matches: FastSearchMatch[] = [];
  let totalMatches = 0;

  const CONCURRENCY = 16;
  let cursor = 0;

  const worker = async (): Promise<void> => {
    while (cursor < candidates.length) {
      if (input.signal?.aborted) break;
      const idx = cursor;
      cursor += 1;
      const file = candidates[idx]!;
      let buf: Buffer;
      try {
        buf = await fs.readFile(file.absPath);
      } catch {
        continue;
      }
      if (isLikelyBinaryBuffer(buf)) continue;
      const text = buf.toString("utf8");
      const lines = text.split("\n");
      for (let li = 0; li < lines.length; li += 1) {
        const lineText = lines[li]!;
        const matched = compiledRegex
          ? compiledRegex.test(lineText)
          : lineText.toLowerCase().includes(needleLower);
        if (!matched) continue;
        totalMatches += 1;
        if (matches.length < maxResults) {
          matches.push({
            path: file.relPath,
            line: li + 1,
            context: redactIndependentAgentText(lineText.trim().slice(0, 300)),
          });
        }
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, Math.max(1, candidates.length)) }, () => worker()),
  );

  matches.sort((a, b) => {
    if (a.path !== b.path) return a.path.localeCompare(b.path);
    return a.line - b.line;
  });

  return {
    engine: "node-fast-search",
    matches: matches.slice(0, maxResults),
    total_matches: totalMatches,
    truncated: totalMatches > maxResults,
  };
}
