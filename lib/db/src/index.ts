import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import * as schema from "./schema/index";

export interface PgPoolLike {
  query: (...args: any[]) => Promise<any>;
  connect: (...args: any[]) => Promise<any>;
  end: () => Promise<void>;
  on: (...args: any[]) => any;
}

function getNodeRequire() {
  try {
    if (typeof import.meta?.url === "string" && import.meta.url) {
      return createRequire(import.meta.url);
    }
  } catch {
    // ignore
  }
  return createRequire(path.join(process.cwd(), "package.json"));
}

type AnyRecord = Record<string, any>;

function resolveDurableStoreFile(): string {
  if (process.env.COSMIC_DURABLE_DB_FILE?.trim()) {
    return path.resolve(process.env.COSMIC_DURABLE_DB_FILE.trim());
  }
  const dataDir = process.env.COSMIC_DATA_DIR?.trim()
    ? path.resolve(process.env.COSMIC_DATA_DIR.trim())
    : path.resolve(process.cwd(), ".cosmic-data");
  try {
    fs.mkdirSync(dataDir, { recursive: true });
  } catch {
    // ignore
  }
  return path.join(dataDir, "cosmic-durable-db.json");
}

const isTestRunner =
  (Boolean(process.env.NODE_TEST_CONTEXT) ||
    process.execArgv.some((arg) => arg.includes("--test")) ||
    process.argv.some((arg) => arg.includes("--test") || arg.endsWith(".test.mjs"))) &&
  process.env.COSMIC_ENABLE_DURABLE_STORE_IN_TEST !== "1";

function reviveDates(obj: any): any {
  if (obj === null || obj === undefined) return obj;
  if (typeof obj === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(obj)) {
    return new Date(obj);
  }
  if (Array.isArray(obj)) return obj.map(reviveDates);
  if (typeof obj === "object") {
    const out: AnyRecord = {};
    for (const [k, v] of Object.entries(obj)) {
      out[k] = reviveDates(v);
    }
    return out;
  }
  return obj;
}

function loadMockTables(): Map<string, AnyRecord[]> {
  const map = new Map<string, AnyRecord[]>();
  if (isTestRunner) return map;
  const storeFile = resolveDurableStoreFile();
  try {
    if (fs.existsSync(storeFile)) {
      const raw = JSON.parse(fs.readFileSync(storeFile, "utf8"));
      if (raw && typeof raw === "object") {
        for (const [k, rows] of Object.entries(raw)) {
          if (Array.isArray(rows)) {
            map.set(k, rows.map(reviveDates));
          }
        }
      }
    }
  } catch {
    // Ignore corrupt store file
  }
  return map;
}

function saveMockTables(tables: Map<string, AnyRecord[]>): void {
  if (isTestRunner) return;
  const storeFile = resolveDurableStoreFile();
  try {
    const obj: Record<string, AnyRecord[]> = {};
    for (const [k, v] of tables.entries()) {
      obj[k] = v;
    }
    const tmpFile = `${storeFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(obj), "utf8");
    fs.renameSync(tmpFile, storeFile);
  } catch {
    // Ignore write errors
  }
}

function getTableName(table: any): string {
  if (!table || typeof table !== "object") return "unknown";
  const sym = Object.getOwnPropertySymbols(table).find((s) =>
    s.toString().includes("drizzle:Name"),
  );
  return (sym ? table[sym] : undefined) || "unknown";
}

function getColumnMap(table: any): Map<string, { jsKey: string; col: any }> {
  const map = new Map<string, { jsKey: string; col: any }>();
  if (!table || typeof table !== "object") return map;
  for (const [jsKey, col] of Object.entries(table)) {
    if (col && typeof col === "object" && "name" in col && typeof (col as any).name === "string") {
      map.set((col as any).name, { jsKey, col });
    }
  }
  return map;
}

function extractConditionTokens(chunk: any, out: any[] = []): any[] {
  if (!chunk) return out;
  if (Array.isArray(chunk)) {
    for (const c of chunk) extractConditionTokens(c, out);
    return out;
  }
  if (chunk.queryChunks) {
    return extractConditionTokens(chunk.queryChunks, out);
  }
  out.push(chunk);
  return out;
}

function evalWhere(
  row: AnyRecord,
  cond: any,
  table?: any,
  joinedMap?: Map<string, AnyRecord>,
): boolean {
  if (!cond) return true;
  const colMap = table ? getColumnMap(table) : new Map();
  const resolveVal = (colObj: any): any => {
    const colName = colObj?.name;
    if (colObj?.table && joinedMap) {
      const targetTableName = getTableName(colObj.table);
      const targetRow = joinedMap.get(targetTableName);
      if (targetRow) {
        const targetColMap = getColumnMap(colObj.table);
        if (colName && targetColMap.has(colName)) {
          return targetRow[targetColMap.get(colName)!.jsKey];
        }
        if (colName && colName in targetRow) return targetRow[colName];
      }
    }
    if (colName && colMap.has(colName)) {
      return row[colMap.get(colName)!.jsKey];
    }
    if (colName && colName in row) return row[colName];
    for (const [k, v] of Object.entries(row)) {
      if (k.toLowerCase() === String(colName ?? "").replace(/_/g, "").toLowerCase()) {
        return v;
      }
    }
    return undefined;
  };

  if (cond.queryChunks) {
    const chunks = cond.queryChunks;
    const subSqls = chunks.filter((c: any) => c && typeof c === "object" && Array.isArray(c.queryChunks));
    const hasAnd = chunks.some(
      (c: any) => c && Array.isArray(c.value) && c.value.some((s: string) => / and /i.test(s)),
    );
    const hasOr = chunks.some(
      (c: any) => c && Array.isArray(c.value) && c.value.some((s: string) => / or /i.test(s)),
    );
    if (hasAnd && subSqls.length > 0) {
      return subSqls.every((sub: any) => evalWhere(row, sub, table, joinedMap));
    }
    if (hasOr && subSqls.length > 0) {
      return subSqls.some((sub: any) => evalWhere(row, sub, table, joinedMap));
    }
    if (subSqls.length > 0) {
      return subSqls.every((sub: any) => evalWhere(row, sub, table, joinedMap));
    }
    const flat = extractConditionTokens(cond);
    const cols: any[] = [];
    const params: any[] = [];
    let op = "=";
    for (const item of flat) {
      if (item && typeof item === "object" && "name" in item && "table" in item) {
        cols.push(item);
      } else if (item && typeof item === "object" && "value" in item && "encoder" in item) {
        params.push(item.value);
      } else if (item && typeof item === "object" && Array.isArray(item.value)) {
        const str = item.value.join("");
        if (str.includes("<=")) op = "<=";
        else if (str.includes(">=")) op = ">=";
        else if (str.includes("<")) op = "<";
        else if (str.includes(">")) op = ">";
        else if (/\bin\b/i.test(str)) op = "in";
        else if (str.includes("=")) op = "=";
      } else if (Array.isArray(item)) {
        params.push(item);
      }
    }
    if (cols.length >= 1 && params.length >= 1) {
      const left = resolveVal(cols[0]);
      const right = params[0];
      if (op === "=") return left === right;
      if (op === "<") return left < right;
      if (op === "<=") return left <= right;
      if (op === ">") return left > right;
      if (op === ">=") return left >= right;
      if (op === "in") {
        const arr = Array.isArray(right) ? right : params;
        return arr.includes(left);
      }
    }
  }
  return true;
}

function createMockDb(): NodePgDatabase<typeof schema> {
  const tables = loadMockTables();
  const getRows = (table: any): AnyRecord[] => {
    const name = getTableName(table);
    if (!tables.has(name)) tables.set(name, []);
    return tables.get(name)!;
  };

  const applyDefaults = (table: any, values: AnyRecord): AnyRecord => {
    const now = new Date();
    const row: AnyRecord = { ...values };
    const colMap = getColumnMap(table);
    for (const [, { jsKey, col }] of colMap.entries()) {
      if (row[jsKey] === undefined) {
        if (col.default !== undefined && typeof col.default !== "object") {
          row[jsKey] = col.default;
        } else if (col.hasDefault && /At$|created|updated/i.test(jsKey)) {
          row[jsKey] = now;
        } else if (col.hasDefault && jsKey === "error") {
          row[jsKey] = false;
        } else if (col.hasDefault && (jsKey === "metadata" || jsKey === "payload")) {
          row[jsKey] = {};
        } else if (col.hasDefault && jsKey === "votes") {
          row[jsKey] = [];
        } else if (col.hasDefault && (jsKey === "attempts" || jsKey === "position" || jsKey === "retryCount" || jsKey === "successCount" || jsKey === "failureCount")) {
          row[jsKey] = 0;
        } else if (col.hasDefault && jsKey === "version") {
          row[jsKey] = 1;
        } else if (col.hasDefault && jsKey === "id") {
          row[jsKey] = crypto.randomUUID();
        } else if (col.hasDefault) {
          row[jsKey] = null;
        }
      }
    }
    if (row.createdAt === undefined) row.createdAt = now;
    if (row.updatedAt === undefined) row.updatedAt = now;
    return row;
  };

  const projectRow = (row: AnyRecord, shape?: AnyRecord, joinedRows?: Map<string, AnyRecord>): AnyRecord => {
    if (!shape) return { ...row };
    const out: AnyRecord = {};
    for (const [key, col] of Object.entries(shape)) {
      if (col && typeof col === "object" && "name" in col) {
        const tName = getTableName((col as any).table);
        const targetRow = joinedRows?.get(tName) ?? row;
        const colMap = getColumnMap((col as any).table);
        const jsKey = colMap.get((col as any).name)?.jsKey ?? key;
        out[key] = targetRow?.[jsKey] ?? row[jsKey] ?? row[key];
      } else {
        out[key] = row[key];
      }
    }
    return out;
  };

  const makeThenable = <T>(resolver: () => T | Promise<T>) => {
    const builder: AnyRecord = {
      then(onFulfilled?: any, onRejected?: any) {
        return Promise.resolve().then(resolver).then(onFulfilled, onRejected);
      },
      catch(onRejected?: any) {
        return Promise.resolve().then(resolver).catch(onRejected);
      },
      finally(onFinally?: any) {
        return Promise.resolve().then(resolver).finally(onFinally);
      },
    };
    return builder;
  };

  const mock: AnyRecord = {
    select(shape?: AnyRecord) {
      let fromTable: any = null;
      let whereCond: any = null;
      let limitCount: number | null = null;
      const joins: Array<{ table: any; cond: any }> = [];

      const executeSelect = () => {
        const baseRows = getRows(fromTable);
        const results: AnyRecord[] = [];
        for (const baseRow of baseRows) {
          const joinedMap = new Map<string, AnyRecord>();
          joinedMap.set(getTableName(fromTable), baseRow);
          let joinMatched = true;
          for (const j of joins) {
            const jRows = getRows(j.table);
            const jTableName = getTableName(j.table);
            const match = jRows.find((jr) => {
              if (jTableName === "users" && "userId" in baseRow) {
                return jr.id === baseRow.userId;
              }
              if (jTableName === "workspace_projects" && "workspaceId" in baseRow) {
                return jr.id === baseRow.workspaceId;
              }
              if (jTableName === "workspace_members" && "id" in baseRow) {
                return jr.workspaceId === baseRow.id;
              }
              return true;
            });
            if (!match) {
              joinMatched = false;
              break;
            }
            joinedMap.set(jTableName, match);
          }
          if (!joinMatched) continue;
          const combined = { ...baseRow };
          for (const jr of joinedMap.values()) Object.assign(combined, jr);
          if (evalWhere(combined, whereCond, fromTable, joinedMap)) {
            results.push(projectRow(baseRow, shape, joinedMap));
          }
        }
        return limitCount != null ? results.slice(0, limitCount) : results;
      };

      const chain = makeThenable(executeSelect);
      chain.from = (table: any) => {
        fromTable = table;
        return chain;
      };
      chain.innerJoin = (table: any, cond: any) => {
        joins.push({ table, cond });
        return chain;
      };
      chain.leftJoin = (table: any, cond: any) => {
        joins.push({ table, cond });
        return chain;
      };
      chain.where = (cond: any) => {
        whereCond = cond;
        return chain;
      };
      chain.orderBy = () => chain;
      chain.limit = (n: number) => {
        limitCount = n;
        return chain;
      };
      chain.offset = () => chain;
      return chain;
    },

    insert(table: any) {
      let toInsert: AnyRecord[] = [];
      let returnShape: AnyRecord | undefined;
      let conflictTarget: any = null;
      let conflictSet: AnyRecord | null = null;
      let ignoreConflict = false;

      const executeInsert = () => {
        const rows = getRows(table);
        const tableName = getTableName(table);
        const inserted: AnyRecord[] = [];
        for (const raw of toInsert) {
          const item = applyDefaults(table, raw);
          if (tableName === "users") {
            const dup = rows.find((r) => r.email === item.email);
            if (dup && !conflictSet && !ignoreConflict) {
              const err: any = new Error("duplicate key value violates unique constraint");
              err.code = "23505";
              throw err;
            }
          }
          if (tableName === "eren_client_requests") {
            const dup = rows.find(
              (r) => r.userId === item.userId && r.clientRequestId === item.clientRequestId,
            );
            if (dup && !conflictSet && !ignoreConflict) {
              const err: any = new Error(
                "duplicate key value violates unique constraint eren_client_requests_user_client_request_unique",
              );
              err.code = "23505";
              throw err;
            }
          }
          const existingIdx = rows.findIndex(
            (r) =>
              (item.id && r.id === item.id) ||
              (item.jti && r.jti === item.jti) ||
              (tableName === "eren_client_requests" &&
                item.userId &&
                item.clientRequestId &&
                r.userId === item.userId &&
                r.clientRequestId === item.clientRequestId) ||
              (tableName === "workspace_files" &&
                item.userId &&
                r.userId === item.userId &&
                r.projectId === item.projectId &&
                r.path === item.path) ||
              (tableName === "github_credentials" && item.userId && r.userId === item.userId) ||
              (tableName === "user_secrets" && item.userId && r.userId === item.userId && r.name === item.name),
          );
          if (existingIdx >= 0) {
            if (conflictSet) {
              rows[existingIdx] = { ...rows[existingIdx], ...conflictSet };
              inserted.push(projectRow(rows[existingIdx], returnShape));
            } else if (ignoreConflict) {
              inserted.push(projectRow(rows[existingIdx], returnShape));
            } else {
              rows[existingIdx] = { ...rows[existingIdx], ...item };
              inserted.push(projectRow(rows[existingIdx], returnShape));
            }
          } else {
            rows.push(item);
            inserted.push(projectRow(item, returnShape));
          }
        }
        saveMockTables(tables);
        return inserted;
      };

      const chain = makeThenable(executeInsert);
      chain.values = (val: AnyRecord | AnyRecord[]) => {
        toInsert = Array.isArray(val) ? val : [val];
        return chain;
      };
      chain.onConflictDoUpdate = (opts: any) => {
        conflictTarget = opts?.target;
        conflictSet = opts?.set ?? {};
        return chain;
      };
      chain.onConflictDoNothing = () => {
        ignoreConflict = true;
        return chain;
      };
      chain.returning = (shape?: AnyRecord) => {
        returnShape = shape;
        return chain;
      };
      return chain;
    },

    update(table: any) {
      let patch: AnyRecord = {};
      let whereCond: any = null;
      let returnShape: AnyRecord | undefined;

      const executeUpdate = () => {
        const rows = getRows(table);
        const updated: AnyRecord[] = [];
        for (let i = 0; i < rows.length; i++) {
          if (evalWhere(rows[i], whereCond, table)) {
            rows[i] = { ...rows[i], ...patch };
            updated.push(projectRow(rows[i], returnShape));
          }
        }
        saveMockTables(tables);
        return updated;
      };

      const chain = makeThenable(executeUpdate);
      chain.set = (vals: AnyRecord) => {
        patch = vals;
        return chain;
      };
      chain.where = (cond: any) => {
        whereCond = cond;
        return chain;
      };
      chain.returning = (shape?: AnyRecord) => {
        returnShape = shape;
        return chain;
      };
      return chain;
    },

    delete(table: any) {
      let whereCond: any = null;
      let returnShape: AnyRecord | undefined;

      const executeDelete = () => {
        const rows = getRows(table);
        const removed: AnyRecord[] = [];
        for (let i = rows.length - 1; i >= 0; i--) {
          if (evalWhere(rows[i], whereCond, table)) {
            const [del] = rows.splice(i, 1);
            removed.push(projectRow(del, returnShape));
          }
        }
        saveMockTables(tables);
        return removed;
      };

      const chain = makeThenable(executeDelete);
      chain.where = (cond: any) => {
        whereCond = cond;
        return chain;
      };
      chain.returning = (shape?: AnyRecord) => {
        returnShape = shape;
        return chain;
      };
      return chain;
    },

    execute: async () => ({ rows: [{ "?column?": 1 }], rowCount: 1 }),
    transaction: async (fn: (tx: any) => Promise<any>) => fn(mock),
    query: new Proxy(
      {},
      {
        get: () => ({
          findMany: async () => [],
          findFirst: async () => null,
          findUnique: async () => null,
          create: async (d: any) => d?.data ?? {},
          update: async (d: any) => d?.data ?? {},
          delete: async () => ({}),
        }),
      },
    ),
  };

  return mock as unknown as NodePgDatabase<typeof schema>;
}

let pool: PgPoolLike;
let db: NodePgDatabase<typeof schema>;

try {
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL not set");
  }
  const req = getNodeRequire();
  const { Pool } = req("pg") as { Pool: new (opts: { connectionString: string }) => PgPoolLike };
  const { drizzle } = req("drizzle-orm/node-postgres") as typeof import("drizzle-orm/node-postgres");
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  db = drizzle(pool as any, { schema });
} catch {
  console.warn("[AI Studio] Database not connected — using mock");
  pool = {
    query: async () => ({ rows: [], rowCount: 0 }),
    connect: async () => ({
      query: async () => ({ rows: [], rowCount: 0 }),
      release: () => {},
    }),
    end: async () => {},
    on: () => pool,
  };
  db = createMockDb();
}

export { pool, db };
export * from "./schema/index";
export * from "./schema/independent-agent";
export { and, desc, eq } from "drizzle-orm";
