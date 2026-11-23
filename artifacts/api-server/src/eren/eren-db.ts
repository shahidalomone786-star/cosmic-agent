import fsSync, { promises as fs } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { logger } from "../lib/logger";
import { clearProjectEnv, getProjectEnvRecord, setProjectEnvVar } from "./eren-env";

export const EREN_DB_IDLE_TTL_MS = 15 * 60 * 1000; // 15 minutes
const EREN_DB_REAP_INTERVAL_MS = 60_000;
const EREN_DB_MAX_QUERY_CHARS = 100_000;
const EREN_DB_MAX_ROWS_RETURNED = 200;

interface NodeSqliteStatement {
  all: (...params: unknown[]) => Array<Record<string, unknown>>;
  run: (...params: unknown[]) => { changes: number | bigint; lastInsertRowid: number | bigint };
}

interface NodeSqliteDatabase {
  exec: (sql: string) => void;
  prepare: (sql: string) => NodeSqliteStatement;
  close: () => void;
}

interface NodeSqliteModule {
  DatabaseSync: new (location: string) => NodeSqliteDatabase;
}

let cachedSqliteModule: NodeSqliteModule | null | undefined;

function loadNodeSqlite(): NodeSqliteModule {
  if (cachedSqliteModule) return cachedSqliteModule;
  const req = createRequire(import.meta.url);
  const mod = req("node:sqlite") as NodeSqliteModule;
  if (!mod || typeof mod.DatabaseSync !== "function") {
    throw new Error("Built-in node:sqlite DatabaseSync is unavailable in this Node.js runtime.");
  }
  cachedSqliteModule = mod;
  return mod;
}

function cleanSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80) || "default";
}

function dbPoolKey(ownerId: string, projectId: string): string {
  return `${cleanSegment(ownerId)}::${cleanSegment(projectId)}`;
}

export function erenDbRoot(): string {
  if (process.env.COSMIC_EREN_DB_DIR?.trim()) {
    return path.resolve(process.env.COSMIC_EREN_DB_DIR.trim());
  }
  const dataDir = process.env.COSMIC_DATA_DIR?.trim()
    ? path.resolve(process.env.COSMIC_DATA_DIR.trim())
    : path.resolve(process.cwd(), ".cosmic-data");
  return path.join(dataDir, "dbs");
}

export function getProjectDatabaseDir(ownerId: string, projectId: string): string {
  const safeOwner = cleanSegment(ownerId);
  const safeProject = cleanSegment(projectId);
  return path.join(erenDbRoot(), `${safeOwner}__${safeProject}`);
}

export function getProjectDatabaseFilePath(ownerId: string, projectId: string): string {
  const safeOwner = cleanSegment(ownerId);
  const safeProject = cleanSegment(projectId);
  return path.join(getProjectDatabaseDir(ownerId, projectId), `${safeOwner}__${safeProject}.db`);
}

export function getJailedProjectDatabaseDir(ownerId: string, projectId: string): string {
  const safeOwner = cleanSegment(ownerId);
  const safeProject = cleanSegment(projectId);
  return `/.cosmic-data/dbs/${safeOwner}__${safeProject}`;
}

export function getJailedProjectDatabaseUrl(ownerId: string, projectId: string): string {
  const safeOwner = cleanSegment(ownerId);
  const safeProject = cleanSegment(projectId);
  return `file:${getJailedProjectDatabaseDir(ownerId, projectId)}/${safeOwner}__${safeProject}.db`;
}

export function formatSqliteDatabaseUrl(dbPath: string): string {
  return `file:${path.resolve(dbPath)}`;
}

interface ProjectDbEntry {
  key: string;
  ownerId: string;
  projectId: string;
  dbPath: string;
  databaseUrl: string;
  db: NodeSqliteDatabase;
  createdAt: number;
  lastUsedAt: number;
}

const activeDbPool = new Map<string, ProjectDbEntry>();
let dbReaperTimer: NodeJS.Timeout | null = null;

function ensureDbReaperRunning(): void {
  if (dbReaperTimer) return;
  dbReaperTimer = setInterval(() => {
    reapIdleProjectDatabases();
  }, EREN_DB_REAP_INTERVAL_MS);
  if (typeof dbReaperTimer.unref === "function") {
    dbReaperTimer.unref();
  }
}

function sanitizeJsonValue(value: unknown): unknown {
  if (typeof value === "bigint") {
    const asNum = Number(value);
    return Number.isSafeInteger(asNum) ? asNum : value.toString();
  }
  if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
    return `<Buffer ${value.byteLength} bytes>`;
  }
  if (Array.isArray(value)) {
    return value.map(sanitizeJsonValue);
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = sanitizeJsonValue(v);
    }
    return out;
  }
  return value;
}

/**
 * Ensures the project's isolated ephemeral SQLite database exists on disk,
 * opens a pooled `DatabaseSync` connection with WAL + foreign keys enabled,
 * and injects `DATABASE_URL` into the project's ephemeral environment store.
 */
export async function ensureProjectDatabase(
  ownerId: string,
  projectId: string,
): Promise<{
  dbPath: string;
  databaseUrl: string;
  created: boolean;
}> {
  const key = dbPoolKey(ownerId, projectId);
  const dbPath = getProjectDatabaseFilePath(ownerId, projectId);
  const databaseUrl = formatSqliteDatabaseUrl(dbPath);
  const existing = activeDbPool.get(key);

  if (existing && fsSync.existsSync(existing.dbPath)) {
    existing.lastUsedAt = Date.now();
    if (getProjectEnvRecord(ownerId, projectId).DATABASE_URL !== databaseUrl) {
      await setProjectEnvVar(ownerId, projectId, "DATABASE_URL", databaseUrl, {
        secret: false,
        source: "system_db",
      });
    }
    return { dbPath: existing.dbPath, databaseUrl: existing.databaseUrl, created: false };
  }

  if (existing) {
    try {
      existing.db.close();
    } catch {
      // ignore
    }
    activeDbPool.delete(key);
  }

  const existedOnDisk = fsSync.existsSync(dbPath);
  await fs.mkdir(path.dirname(dbPath), { recursive: true });
  const { DatabaseSync } = loadNodeSqlite();
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");

  const now = Date.now();
  activeDbPool.set(key, {
    key,
    ownerId,
    projectId,
    dbPath,
    databaseUrl,
    db,
    createdAt: now,
    lastUsedAt: now,
  });
  ensureDbReaperRunning();

  await setProjectEnvVar(ownerId, projectId, "DATABASE_URL", databaseUrl, {
    secret: false,
    source: "system_db",
  });

  return { dbPath, databaseUrl, created: !existedOnDisk };
}

async function getOpenDbEntry(ownerId: string, projectId: string): Promise<ProjectDbEntry> {
  await ensureProjectDatabase(ownerId, projectId);
  const entry = activeDbPool.get(dbPoolKey(ownerId, projectId));
  if (!entry) {
    throw new Error(`Failed to open ephemeral database for project '${projectId}'.`);
  }
  entry.lastUsedAt = Date.now();
  return entry;
}

/**
 * Prevents SQL queries from escaping the project-scoped SQLite file via
 * ATTACH/DETACH, load_extension, or unsafe schema corruption pragmas.
 */
export function assertSafeScopedSql(query: string): void {
  const trimmed = query.trim();
  if (!trimmed) {
    throw new Error("db_execute requires a non-empty SQL query.");
  }
  if (trimmed.length > EREN_DB_MAX_QUERY_CHARS) {
    throw new Error(`SQL query exceeds maximum length of ${EREN_DB_MAX_QUERY_CHARS} characters.`);
  }

  // Strip SQL comments and string literals before checking dangerous keywords
  const stripped = trimmed
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/'(?:''|[^'])*'/g, "''")
    .replace(/"(?:""|[^"])*"/g, "\"\"");

  if (/\bATTACH\s+(?:DATABASE\s+)?/i.test(stripped)) {
    throw new Error(
      "SQL safety guard blocked ATTACH DATABASE: queries are strictly confined to the project's ephemeral database.",
    );
  }
  if (/\bDETACH\s+(?:DATABASE\s+)?/i.test(stripped)) {
    throw new Error(
      "SQL safety guard blocked DETACH DATABASE: queries are strictly confined to the project's ephemeral database.",
    );
  }
  if (/\bload_extension\s*\(/i.test(stripped)) {
    throw new Error("SQL safety guard blocked load_extension().");
  }
  if (/\bPRAGMA\s+writable_schema\b/i.test(stripped)) {
    throw new Error("SQL safety guard blocked PRAGMA writable_schema.");
  }
  if (/\bDROP\s+DATABASE\b/i.test(stripped)) {
    throw new Error(
      "SQL safety guard blocked DROP DATABASE. Use db_execute with reset: true to recreate this project's ephemeral database cleanly.",
    );
  }
  if (/\bVACUUM\s+INTO\b/i.test(stripped)) {
    throw new Error(
      "SQL safety guard blocked VACUUM INTO to prevent writing files outside the scoped database.",
    );
  }
}

function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i]!;
    const next = sql[i + 1] ?? "";

    if (inLineComment) {
      current += ch;
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      current += ch;
      if (ch === "*" && next === "/") {
        current += "/";
        i += 1;
        inBlockComment = false;
      }
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === "-" && next === "-") {
        inLineComment = true;
        current += "--";
        i += 1;
        continue;
      }
      if (ch === "/" && next === "*") {
        inBlockComment = true;
        current += "/*";
        i += 1;
        continue;
      }
    }
    if (ch === "'" && !inDouble) {
      current += ch;
      if (inSingle && next === "'") {
        current += "'";
        i += 1;
      } else {
        inSingle = !inSingle;
      }
      continue;
    }
    if (ch === "\"" && !inSingle) {
      current += ch;
      if (inDouble && next === "\"") {
        current += "\"";
        i += 1;
      } else {
        inDouble = !inDouble;
      }
      continue;
    }
    if (ch === ";" && !inSingle && !inDouble) {
      const trimmed = current.trim();
      if (trimmed) statements.push(trimmed);
      current = "";
      continue;
    }
    current += ch;
  }

  const tail = current.trim();
  if (tail) statements.push(tail);
  return statements;
}

function statementReturnsRows(stmt: string): boolean {
  const cleaned = stmt
    .replace(/^(?:\s*(?:--[^\n]*\n|\/\*[\s\S]*?\*\/)\s*)+/g, "")
    .trim();
  if (/^(?:SELECT|WITH|PRAGMA|EXPLAIN|VALUES)\b/i.test(cleaned)) {
    return true;
  }
  return /\bRETURNING\b/i.test(cleaned);
}

export interface DbExecuteResult {
  ok: boolean;
  engine: "sqlite";
  databaseUrl: string;
  statementCount: number;
  rows?: Array<Record<string, unknown>>;
  rowCount?: number;
  truncated?: boolean;
  changes?: number;
  lastInsertRowid?: number | string;
  reset?: boolean;
}

export async function executeProjectSql(
  ownerId: string,
  projectId: string,
  query: string,
): Promise<DbExecuteResult> {
  assertSafeScopedSql(query);
  const entry = await getOpenDbEntry(ownerId, projectId);
  const statements = splitSqlStatements(query);
  if (statements.length === 0) {
    throw new Error("db_execute requires at least one SQL statement.");
  }

  let lastRows: Array<Record<string, unknown>> | undefined;
  let totalChanges = 0;
  let lastRowId: number | string | undefined;

  for (const stmt of statements) {
    if (statementReturnsRows(stmt)) {
      const rawRows = entry.db.prepare(stmt).all();
      lastRows = rawRows.map((r) => sanitizeJsonValue(r) as Record<string, unknown>);
    } else {
      const runRes = entry.db.prepare(stmt).run();
      totalChanges += Number(runRes.changes ?? 0);
      if (runRes.lastInsertRowid !== undefined && runRes.lastInsertRowid !== null) {
        const cleanId = sanitizeJsonValue(runRes.lastInsertRowid);
        if (typeof cleanId === "number" || typeof cleanId === "string") {
          lastRowId = cleanId;
        }
      }
    }
  }

  entry.lastUsedAt = Date.now();

  if (lastRows !== undefined) {
    const truncated = lastRows.length > EREN_DB_MAX_ROWS_RETURNED;
    return {
      ok: true,
      engine: "sqlite",
      databaseUrl: entry.databaseUrl,
      statementCount: statements.length,
      rowCount: lastRows.length,
      rows: truncated ? lastRows.slice(0, EREN_DB_MAX_ROWS_RETURNED) : lastRows,
      truncated,
      ...(totalChanges > 0 ? { changes: totalChanges } : {}),
    };
  }

  return {
    ok: true,
    engine: "sqlite",
    databaseUrl: entry.databaseUrl,
    statementCount: statements.length,
    changes: totalChanges,
    ...(lastRowId !== undefined ? { lastInsertRowid: lastRowId } : {}),
  };
}

export interface DbColumnSchema {
  name: string;
  type: string;
  notNull: boolean;
  defaultValue: unknown;
  primaryKey: boolean;
}

export interface DbForeignKeySchema {
  column: string;
  referencesTable: string;
  referencesColumn: string;
  onUpdate: string;
  onDelete: string;
}

export interface DbIndexSchema {
  name: string;
  unique: boolean;
  columns: string[];
}

export interface DbTableSchema {
  name: string;
  type: "table" | "view";
  rowCount: number;
  columns: DbColumnSchema[];
  foreignKeys: DbForeignKeySchema[];
  indexes: DbIndexSchema[];
}

export interface DbInspectResult {
  ok: boolean;
  engine: "sqlite";
  databaseUrl: string;
  tableCount: number;
  tables: DbTableSchema[];
}

function quoteIdent(name: string): string {
  return `"${name.replaceAll("\"", "\"\"")}"`;
}

export async function inspectProjectDatabase(
  ownerId: string,
  projectId: string,
): Promise<DbInspectResult> {
  const entry = await getOpenDbEntry(ownerId, projectId);
  const masterRows = entry.db
    .prepare(
      "SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY type, name",
    )
    .all() as Array<{ name: string; type: "table" | "view" }>;

  const tables: DbTableSchema[] = [];

  for (const row of masterRows) {
    const quoted = quoteIdent(row.name);
    const colRows = entry.db.prepare(`PRAGMA table_info(${quoted})`).all() as Array<{
      name: string;
      type: string;
      notnull: number;
      dflt_value: unknown;
      pk: number;
    }>;

    const fkRows =
      row.type === "table"
        ? (entry.db.prepare(`PRAGMA foreign_key_list(${quoted})`).all() as Array<{
            from: string;
            table: string;
            to: string;
            on_update: string;
            on_delete: string;
          }>)
        : [];

    const idxRows =
      row.type === "table"
        ? (entry.db.prepare(`PRAGMA index_list(${quoted})`).all() as Array<{
            name: string;
            unique: number;
          }>)
        : [];

    const indexes: DbIndexSchema[] = [];
    for (const idx of idxRows) {
      const idxCols = entry.db
        .prepare(`PRAGMA index_info(${quoteIdent(idx.name)})`)
        .all() as Array<{ name: string }>;
      indexes.push({
        name: idx.name,
        unique: Boolean(idx.unique),
        columns: idxCols.map((c) => c.name).filter(Boolean),
      });
    }

    let rowCount = 0;
    try {
      const countRows = entry.db
        .prepare(`SELECT COUNT(*) AS count FROM ${quoted}`)
        .all() as Array<{ count: number | bigint }>;
      rowCount = Number(countRows[0]?.count ?? 0);
    } catch {
      rowCount = 0;
    }

    tables.push({
      name: row.name,
      type: row.type,
      rowCount,
      columns: colRows.map((c) => ({
        name: c.name,
        type: c.type || "ANY",
        notNull: Boolean(c.notnull),
        defaultValue: sanitizeJsonValue(c.dflt_value ?? null),
        primaryKey: Number(c.pk ?? 0) > 0,
      })),
      foreignKeys: fkRows.map((fk) => ({
        column: fk.from,
        referencesTable: fk.table,
        referencesColumn: fk.to,
        onUpdate: fk.on_update,
        onDelete: fk.on_delete,
      })),
      indexes,
    });
  }

  entry.lastUsedAt = Date.now();
  return {
    ok: true,
    engine: "sqlite",
    databaseUrl: entry.databaseUrl,
    tableCount: tables.length,
    tables,
  };
}

export function closeProjectDatabase(ownerId: string, projectId: string): boolean {
  const key = dbPoolKey(ownerId, projectId);
  const entry = activeDbPool.get(key);
  if (!entry) return false;
  try {
    entry.db.close();
  } catch {
    // ignore close errors
  }
  activeDbPool.delete(key);
  if (activeDbPool.size === 0 && dbReaperTimer) {
    clearInterval(dbReaperTimer);
    dbReaperTimer = null;
  }
  return true;
}

export function closeProjectDatabasesByProjectId(projectId: string, ownerId?: string): number {
  let closed = 0;
  for (const [key, entry] of Array.from(activeDbPool.entries())) {
    if (entry.projectId !== projectId) continue;
    if (ownerId && entry.ownerId !== ownerId) continue;
    try {
      entry.db.close();
    } catch {
      // ignore
    }
    activeDbPool.delete(key);
    closed += 1;
  }
  if (activeDbPool.size === 0 && dbReaperTimer) {
    clearInterval(dbReaperTimer);
    dbReaperTimer = null;
  }
  return closed;
}

/**
 * Drops and recreates a clean empty ephemeral SQLite database for the project.
 */
export async function resetProjectDatabase(
  ownerId: string,
  projectId: string,
): Promise<{ ok: true; engine: "sqlite"; databaseUrl: string; reset: true }> {
  closeProjectDatabase(ownerId, projectId);
  const dbPath = getProjectDatabaseFilePath(ownerId, projectId);
  await Promise.all([
    fs.rm(dbPath, { force: true }).catch(() => undefined),
    fs.rm(`${dbPath}-wal`, { force: true }).catch(() => undefined),
    fs.rm(`${dbPath}-shm`, { force: true }).catch(() => undefined),
  ]);
  const initialized = await ensureProjectDatabase(ownerId, projectId);
  return {
    ok: true,
    engine: "sqlite",
    databaseUrl: initialized.databaseUrl,
    reset: true,
  };
}

/**
 * Tears down both the ephemeral SQLite files and ephemeral env store for a deleted/cleared project.
 */
export async function destroyProjectDatabaseAndEnv(
  ownerId: string,
  projectId: string,
): Promise<void> {
  closeProjectDatabase(ownerId, projectId);
  const dbDir = getProjectDatabaseDir(ownerId, projectId);
  const dbPath = getProjectDatabaseFilePath(ownerId, projectId);
  await Promise.all([
    fs.rm(dbPath, { force: true }).catch(() => undefined),
    fs.rm(`${dbPath}-wal`, { force: true }).catch(() => undefined),
    fs.rm(`${dbPath}-shm`, { force: true }).catch(() => undefined),
    fs.rm(dbDir, { recursive: true, force: true }).catch(() => undefined),
    clearProjectEnv(ownerId, projectId),
  ]);
}

export function reapIdleProjectDatabases(options?: {
  nowMs?: number;
  ttlMs?: number;
}): string[] {
  const nowMs = options?.nowMs ?? Date.now();
  const ttlMs = options?.ttlMs ?? EREN_DB_IDLE_TTL_MS;
  const closedKeys: string[] = [];

  for (const [key, entry] of Array.from(activeDbPool.entries())) {
    if (nowMs - entry.lastUsedAt >= ttlMs) {
      try {
        entry.db.close();
      } catch {
        // ignore
      }
      activeDbPool.delete(key);
      closedKeys.push(key);
    }
  }

  if (closedKeys.length > 0) {
    logger.info(
      { closedCount: closedKeys.length, remaining: activeDbPool.size },
      "Reaped idle Eren ephemeral SQLite database connections",
    );
  }

  if (activeDbPool.size === 0 && dbReaperTimer) {
    clearInterval(dbReaperTimer);
    dbReaperTimer = null;
  }

  return closedKeys;
}

export function closeAllProjectDatabases(): number {
  const count = activeDbPool.size;
  for (const entry of activeDbPool.values()) {
    try {
      entry.db.close();
    } catch {
      // ignore
    }
  }
  activeDbPool.clear();
  if (dbReaperTimer) {
    clearInterval(dbReaperTimer);
    dbReaperTimer = null;
  }
  return count;
}

export function getActiveProjectDatabaseStats(): {
  activeCount: number;
  databases: Array<{
    key: string;
    ownerId: string;
    projectId: string;
    dbPath: string;
    databaseUrl: string;
    createdAt: number;
    lastUsedAt: number;
  }>;
} {
  return {
    activeCount: activeDbPool.size,
    databases: Array.from(activeDbPool.values()).map((e) => ({
      key: e.key,
      ownerId: e.ownerId,
      projectId: e.projectId,
      dbPath: e.dbPath,
      databaseUrl: e.databaseUrl,
      createdAt: e.createdAt,
      lastUsedAt: e.lastUsedAt,
    })),
  };
}
