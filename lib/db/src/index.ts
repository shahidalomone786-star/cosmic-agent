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
  if (isTestRunner) {
    const globalHolder = globalThis as { __cosmicTestMockTables?: Map<string, AnyRecord[]> };
    if (!globalHolder.__cosmicTestMockTables) {
      globalHolder.__cosmicTestMockTables = new Map<string, AnyRecord[]>();
    }
    return globalHolder.__cosmicTestMockTables;
  }
  const map = new Map<string, AnyRecord[]>();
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
  if (chunk === undefined || chunk === null) return out;
  if (Array.isArray(chunk)) {
    for (const c of chunk) extractConditionTokens(c, out);
    return out;
  }
  if (typeof chunk === "object" && chunk.queryChunks) {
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
        const str = item.value.join("").toLowerCase();
        if (str.includes("is not null")) op = "is_not_null";
        else if (str.includes("is null")) op = "is_null";
        else if (str.includes("<>") || str.includes("!=")) op = "!=";
        else if (str.includes("<=")) op = "<=";
        else if (str.includes(">=")) op = ">=";
        else if (str.includes("<")) op = "<";
        else if (str.includes(">")) op = ">";
        else if (/\bin\b/i.test(str)) op = "in";
        else if (str.includes("=")) op = "=";
      } else if (Array.isArray(item)) {
        params.push(item);
      } else if (item === null || typeof item === "string" || typeof item === "number" || typeof item === "boolean" || item instanceof Date) {
        params.push(item);
      }
    }
    if (cols.length >= 1) {
      const left = resolveVal(cols[0]);
      if (op === "is_null") return left === null || left === undefined;
      if (op === "is_not_null") return left !== null && left !== undefined;
      if (params.length >= 1) {
        const right = params[0];
        const toComparable = (val: unknown, peer: unknown): unknown => {
          if (val instanceof Date) return val.getTime();
          if (peer instanceof Date && typeof val === "string") {
            const ms = Date.parse(val);
            if (Number.isFinite(ms)) return ms;
          }
          return val;
        };
        const normLeft = toComparable(left, right);
        const normRight = toComparable(right, left);
        if (op === "=") return normLeft === normRight;
        if (op === "!=") return normLeft !== normRight;
        if (op === "<") return normLeft !== null && normLeft !== undefined && (normLeft as any) < (normRight as any);
        if (op === "<=") return normLeft !== null && normLeft !== undefined && (normLeft as any) <= (normRight as any);
        if (op === ">") return normLeft !== null && normLeft !== undefined && (normLeft as any) > (normRight as any);
        if (op === ">=") return normLeft !== null && normLeft !== undefined && (normLeft as any) >= (normRight as any);
        if (op === "in") {
          const arr = Array.isArray(right) ? right : params.flat();
          return arr.includes(left);
        }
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
        } else if (
          col.default !== undefined &&
          col.default !== null &&
          typeof col.default === "object" &&
          !Array.isArray(col.default) &&
          !(col.default instanceof Date) &&
          !("queryChunks" in col.default)
        ) {
          row[jsKey] = { ...col.default };
        } else if (col.hasDefault && /At$|created|updated/i.test(jsKey)) {
          row[jsKey] = now;
        } else if (col.hasDefault && jsKey === "error") {
          row[jsKey] = false;
        } else if (col.hasDefault && (jsKey === "metadata" || jsKey === "payload" || jsKey === "cooldowns")) {
          row[jsKey] = {};
        } else if (col.hasDefault && jsKey === "votes") {
          row[jsKey] = [];
        } else if (
          col.hasDefault &&
          (jsKey === "attempts" ||
            jsKey === "position" ||
            jsKey === "retryCount" ||
            jsKey === "successCount" ||
            jsKey === "failureCount" ||
            jsKey === "requests" ||
            jsKey === "tokens" ||
            jsKey === "errors")
        ) {
          row[jsKey] = 0;
        } else if (col.hasDefault && (jsKey === "version" || jsKey === "keyVersion")) {
          row[jsKey] = 1;
        } else if (col.hasDefault && jsKey === "id") {
          row[jsKey] = crypto.randomUUID();
        } else if (col.hasDefault) {
          row[jsKey] = null;
        }
      }
    }
    const tableName = getTableName(table);
    if (tableName !== "user_key_daily_usage") {
      if (row.createdAt === undefined && colMap.has("created_at")) row.createdAt = now;
      if (row.updatedAt === undefined && colMap.has("updated_at")) row.updatedAt = now;
    }
    return row;
  };

  const resolvePatchField = (existingRow: AnyRecord, table: any, key: string, value: any): any => {
    if (value && typeof value === "object" && Array.isArray(value.queryChunks)) {
      const flat = extractConditionTokens(value);
      const cols: any[] = [];
      const nums: number[] = [];
      for (const item of flat) {
        if (item && typeof item === "object" && "name" in item && "table" in item) {
          cols.push(item);
        } else if (item && typeof item === "object" && "value" in item && "encoder" in item && typeof item.value === "number") {
          nums.push(item.value);
        } else if (typeof item === "number") {
          nums.push(item);
        }
      }
      if (cols.length >= 1 && nums.length >= 1) {
        const colMap = getColumnMap(table);
        const jsKey = colMap.get(cols[0].name)?.jsKey ?? key;
        const base = typeof existingRow[jsKey] === "number" ? existingRow[jsKey] : 0;
        return base + nums.reduce((sum, n) => sum + n, 0);
      }
    }
    return value;
  };

  const applyPatch = (existingRow: AnyRecord, table: any, patch: AnyRecord): AnyRecord => {
    const out: AnyRecord = { ...existingRow };
    for (const [key, value] of Object.entries(patch)) {
      out[key] = resolvePatchField(existingRow, table, key, value);
    }
    return out;
  };

  const parseOrderSpecs = (orderArgs: any[]): Array<{ colName: string; jsKey?: string; dir: "asc" | "desc" }> => {
    const specs: Array<{ colName: string; jsKey?: string; dir: "asc" | "desc" }> = [];
    for (const arg of orderArgs) {
      if (!arg) continue;
      if (typeof arg === "object" && "name" in arg && "table" in arg) {
        const colMap = getColumnMap(arg.table);
        specs.push({ colName: arg.name, jsKey: colMap.get(arg.name)?.jsKey, dir: "asc" });
        continue;
      }
      const flat = extractConditionTokens(arg);
      let colObj: any = null;
      let dir: "asc" | "desc" = "asc";
      for (const item of flat) {
        if (item && typeof item === "object" && "name" in item && "table" in item) {
          colObj = item;
        } else if (item && typeof item === "object" && Array.isArray(item.value)) {
          const text = item.value.join("").toLowerCase();
          if (text.includes("desc")) dir = "desc";
        }
      }
      if (colObj) {
        const colMap = getColumnMap(colObj.table);
        specs.push({ colName: colObj.name, jsKey: colMap.get(colObj.name)?.jsKey, dir });
      }
    }
    return specs;
  };

  let txQueue = Promise.resolve<any>(undefined);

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
      let orderArgs: any[] = [];
      const joins: Array<{ table: any; cond: any }> = [];

      const executeSelect = () => {
        const baseRows = getRows(fromTable);
        const matchedPairs: Array<{ base: AnyRecord; projected: AnyRecord }> = [];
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
            matchedPairs.push({ base: combined, projected: projectRow(baseRow, shape, joinedMap) });
          }
        }
        const specs = parseOrderSpecs(orderArgs);
        if (specs.length > 0) {
          matchedPairs.sort((a, b) => {
            for (const spec of specs) {
              const av = (spec.jsKey ? a.base[spec.jsKey] : undefined) ?? a.base[spec.colName];
              const bv = (spec.jsKey ? b.base[spec.jsKey] : undefined) ?? b.base[spec.colName];
              if (av === bv) continue;
              if (av === null || av === undefined) return spec.dir === "asc" ? -1 : 1;
              if (bv === null || bv === undefined) return spec.dir === "asc" ? 1 : -1;
              const aVal = av instanceof Date ? av.getTime() : av;
              const bVal = bv instanceof Date ? bv.getTime() : bv;
              if (aVal < bVal) return spec.dir === "asc" ? -1 : 1;
              if (aVal > bVal) return spec.dir === "asc" ? 1 : -1;
            }
            return 0;
          });
        }
        const results = matchedPairs.map((p) => p.projected);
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
      chain.orderBy = (...args: any[]) => {
        orderArgs = args;
        return chain;
      };
      chain.limit = (n: number) => {
        limitCount = n;
        return chain;
      };
      chain.offset = () => chain;
      chain.for = () => chain;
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
          if (tableName === "eren_popup_requests") {
            const dup = rows.find((r) => r.requestId === item.requestId);
            if (dup && !conflictSet && !ignoreConflict) {
              const err: any = new Error(
                "duplicate key value violates unique constraint eren_popup_requests_request_id_unique",
              );
              err.code = "23505";
              throw err;
            }
          }
          if (tableName === "eren_background_continuations") {
            const dup = rows.find((r) => r.idempotencyKey === item.idempotencyKey);
            if (dup && !conflictSet && !ignoreConflict) {
              const err: any = new Error(
                "duplicate key value violates unique constraint eren_background_continuations_idem_unique",
              );
              err.code = "23505";
              throw err;
            }
          }
          if (tableName === "eren_background_steps") {
            const dup = rows.find(
              (r) => r.runId === item.runId && r.stepKey === item.stepKey,
            );
            if (dup && !conflictSet && !ignoreConflict) {
              const err: any = new Error(
                "duplicate key value violates unique constraint eren_background_steps_run_key_unique",
              );
              err.code = "23505";
              throw err;
            }
          }
          if (tableName === "eren_background_checkpoints") {
            const dup = rows.find(
              (r) => r.runId === item.runId && r.sequence === item.sequence,
            );
            if (dup && !conflictSet && !ignoreConflict) {
              const err: any = new Error(
                "duplicate key value violates unique constraint eren_background_checkpoints_run_seq_unique",
              );
              err.code = "23505";
              throw err;
            }
          }
          if (tableName === "eren_background_events") {
            const dup = rows.find(
              (r) => r.runId === item.runId && r.sequence === item.sequence,
            );
            if (dup && !conflictSet && !ignoreConflict) {
              const err: any = new Error(
                "duplicate key value violates unique constraint eren_background_events_run_seq_unique",
              );
              err.code = "23505";
              throw err;
            }
          }
          if (tableName === "eren_background_runs" && item.idempotencyKey != null) {
            const dup = rows.find(
              (r) =>
                r.userId === item.userId &&
                r.idempotencyKey != null &&
                r.idempotencyKey === item.idempotencyKey,
            );
            if (dup && !conflictSet && !ignoreConflict) {
              const err: any = new Error(
                "duplicate key value violates unique constraint eren_background_runs_user_idem_unique",
              );
              err.code = "23505";
              throw err;
            }
          }
          if (tableName === "eren_background_artifacts" && item.idempotencyKey != null) {
            const dup = rows.find(
              (r) =>
                r.runId === item.runId &&
                r.idempotencyKey != null &&
                r.idempotencyKey === item.idempotencyKey,
            );
            if (dup && !conflictSet && !ignoreConflict) {
              const err: any = new Error(
                "duplicate key value violates unique constraint eren_background_artifacts_run_idem_unique",
              );
              err.code = "23505";
              throw err;
            }
          }
          if (tableName === "user_api_keys") {
            const dup = rows.find(
              (r) =>
                r.ownerId === item.ownerId &&
                r.provider === item.provider &&
                r.fingerprint === item.fingerprint,
            );
            if (dup && !conflictSet && !ignoreConflict) {
              const err: any = new Error(
                "duplicate key value violates unique constraint user_api_keys_owner_provider_fingerprint_unique",
              );
              err.code = "23505";
              throw err;
            }
            const ownerCount = rows.filter((r) => r.ownerId === item.ownerId).length;
            if (!dup && ownerCount >= 100) {
              const err: any = new Error("Maximum of 100 API keys per user exceeded");
              err.code = "P0001";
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
              (tableName === "user_secrets" && item.userId && r.userId === item.userId && r.name === item.name) ||
              (tableName === "user_api_keys" &&
                item.ownerId &&
                r.ownerId === item.ownerId &&
                r.provider === item.provider &&
                r.fingerprint === item.fingerprint) ||
              (tableName === "user_key_settings" && item.ownerId && r.ownerId === item.ownerId) ||
              (tableName === "user_key_daily_usage" &&
                item.keyId &&
                item.day &&
                r.keyId === item.keyId &&
                r.day === item.day) ||
              (tableName === "provider_health_states" &&
                item.ownerScope &&
                item.provider &&
                r.ownerScope === item.ownerScope &&
                r.provider === item.provider) ||
              (tableName === "visual_asset_metadata" && item.assetId && r.assetId === item.assetId) ||
              (tableName === "visual_license_records" && item.assetId && r.assetId === item.assetId) ||
              (tableName === "visual_user_favorites" &&
                item.userId &&
                item.assetId &&
                r.userId === item.userId &&
                r.assetId === item.assetId) ||
              (tableName === "visual_collection_items" &&
                item.collectionId &&
                item.assetId &&
                r.collectionId === item.collectionId &&
                r.assetId === item.assetId) ||
              (tableName === "visual_project_design_briefs" &&
                item.userId &&
                item.projectId &&
                r.userId === item.userId &&
                r.projectId === item.projectId) ||
              (tableName === "visual_install_plans" && item.planId && r.planId === item.planId) ||
              (tableName === "mobile_autonomy_tasks" &&
                item.userId &&
                item.idempotencyKey &&
                r.userId === item.userId &&
                r.idempotencyKey === item.idempotencyKey) ||
              (tableName === "mobile_autonomy_checkpoints" &&
                item.taskId &&
                item.sequence !== undefined &&
                r.taskId === item.taskId &&
                r.sequence === item.sequence) ||
              (tableName === "mobile_autonomy_events" &&
                item.taskId &&
                item.sequence !== undefined &&
                r.taskId === item.taskId &&
                r.sequence === item.sequence) ||
              (tableName === "mobile_autonomy_integrations" &&
                item.userId &&
                item.provider &&
                r.userId === item.userId &&
                r.provider === item.provider) ||
              (tableName === "mobile_autonomy_journal_steps" &&
                item.taskId &&
                item.idempotencyKey &&
                r.taskId === item.taskId &&
                r.idempotencyKey === item.idempotencyKey) ||
              (tableName === "eren_workflows" &&
                item.taskId &&
                r.taskId === item.taskId) ||
              (tableName === "eren_workflow_steps" &&
                item.workflowId &&
                item.stepKey &&
                r.workflowId === item.workflowId &&
                r.stepKey === item.stepKey) ||
              (tableName === "eren_memory_preferences" &&
                item.userId &&
                r.userId === item.userId) ||
              (tableName === "eren_project_snapshots" &&
                item.userId &&
                item.projectId &&
                item.version !== undefined &&
                r.userId === item.userId &&
                r.projectId === item.projectId &&
                r.version === item.version) ||
              (tableName === "eren_memory_embeddings" &&
                item.memoryTable &&
                item.memoryId &&
                r.memoryTable === item.memoryTable &&
                r.memoryId === item.memoryId) ||
              (tableName === "eren_mcp_servers" &&
                item.userId &&
                item.slug &&
                r.userId === item.userId &&
                r.slug === item.slug) ||
              (tableName === "eren_mcp_tools" &&
                item.serverId &&
                item.toolName &&
                r.serverId === item.serverId &&
                r.toolName === item.toolName) ||
              (tableName === "eren_popup_requests" &&
                item.requestId &&
                r.requestId === item.requestId) ||
              (tableName === "android_pairing_codes" &&
                item.codeHash &&
                r.codeHash === item.codeHash) ||
              (tableName === "android_devices" &&
                item.hostId &&
                item.serial &&
                r.hostId === item.hostId &&
                r.serial === item.serial) ||
              (tableName === "eren_background_runs" &&
                item.idempotencyKey != null &&
                r.userId === item.userId &&
                r.idempotencyKey === item.idempotencyKey) ||
              (tableName === "eren_background_artifacts" &&
                item.idempotencyKey != null &&
                r.runId === item.runId &&
                r.idempotencyKey === item.idempotencyKey) ||
              (tableName === "eren_background_steps" &&
                item.runId &&
                item.stepKey &&
                r.runId === item.runId &&
                r.stepKey === item.stepKey) ||
              (tableName === "eren_background_checkpoints" &&
                item.runId &&
                item.sequence !== undefined &&
                r.runId === item.runId &&
                r.sequence === item.sequence) ||
              (tableName === "eren_background_events" &&
                item.runId &&
                item.sequence !== undefined &&
                r.runId === item.runId &&
                r.sequence === item.sequence) ||
              (tableName === "eren_background_continuations" &&
                item.idempotencyKey &&
                r.idempotencyKey === item.idempotencyKey) ||
              (tableName === "eren_worker_leases" &&
                item.workerId &&
                r.workerId === item.workerId),
          );
          if (existingIdx >= 0) {
            if (conflictSet) {
              rows[existingIdx] = applyPatch(rows[existingIdx], table, conflictSet);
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
            if (tableName === "user_key_events" && item.ownerId) {
              const ownerIndices: number[] = [];
              rows.forEach((r, idx) => {
                if (r.ownerId === item.ownerId) ownerIndices.push(idx);
              });
              if (ownerIndices.length > 200) {
                const sortedByNewest = ownerIndices.sort((ia, ib) => {
                  const ta = rows[ia].createdAt instanceof Date ? rows[ia].createdAt.getTime() : 0;
                  const tb = rows[ib].createdAt instanceof Date ? rows[ib].createdAt.getTime() : 0;
                  return tb - ta;
                });
                const toRemove = new Set(sortedByNewest.slice(200));
                for (let idx = rows.length - 1; idx >= 0; idx -= 1) {
                  if (toRemove.has(idx)) rows.splice(idx, 1);
                }
              }
            }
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
            rows[i] = applyPatch(rows[i], table, patch);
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
        const tableName = getTableName(table);
        const removed: AnyRecord[] = [];
        for (let i = rows.length - 1; i >= 0; i--) {
          if (evalWhere(rows[i], whereCond, table)) {
            const [del] = rows.splice(i, 1);
            removed.push(projectRow(del, returnShape));
            if (tableName === "users" && del?.id) {
              for (const childTableName of [
                "sessions",
                "workspace_projects",
                "workspace_members",
                "github_credentials",
                "user_secrets",
                "user_api_keys",
                "user_key_settings",
                "user_key_events",
                "user_key_daily_usage",
                "provider_health_states",
                "user_model_preferences",
                "cloud_browser_timeline_events",
                "cloud_browser_observations",
                "cloud_browser_tabs",
                "cloud_browser_sessions",
                "mobile_autonomy_model_decisions",
                "mobile_autonomy_journal_steps",
                "mobile_autonomy_artifacts",
                "mobile_autonomy_events",
                "mobile_autonomy_checkpoints",
                "mobile_autonomy_tasks",
                "mobile_autonomy_integrations",
                "mobile_autonomy_web_sessions",
                "eren_action_approvals",
                "eren_workflow_steps",
                "eren_workflows",
                "eren_memory_embeddings",
                "eren_memory_versions",
                "eren_memory_sources",
                "eren_project_snapshots",
                "eren_project_memories",
                "eren_user_memories",
                "eren_memory_preferences",
                "eren_mcp_audit_logs",
                "eren_mcp_tools",
                "eren_mcp_servers",
                "eren_popup_requests",
                "android_observations",
                "android_devices",
                "android_device_hosts",
                "android_pairing_codes",
                "eren_background_continuations",
                "eren_background_artifacts",
                "eren_background_events",
                "eren_background_checkpoints",
                "eren_background_steps",
                "eren_background_runs",
              ]) {
                const childRows = tables.get(childTableName);
                if (!childRows) continue;
                for (let j = childRows.length - 1; j >= 0; j -= 1) {
                  if (childRows[j]?.ownerId === del.id || childRows[j]?.userId === del.id) {
                    childRows.splice(j, 1);
                  }
                }
              }
            }
            if (tableName === "eren_background_runs" && del?.id) {
              for (const childTableName of [
                "eren_background_steps",
                "eren_background_checkpoints",
                "eren_background_events",
                "eren_background_artifacts",
                "eren_background_continuations",
              ]) {
                const childRows = tables.get(childTableName);
                if (!childRows) continue;
                for (let j = childRows.length - 1; j >= 0; j -= 1) {
                  if (childRows[j]?.runId === del.id) childRows.splice(j, 1);
                }
              }
            }
            if (tableName === "android_device_hosts" && del?.id) {
              for (const childTableName of ["android_devices", "android_observations"]) {
                const childRows = tables.get(childTableName);
                if (!childRows) continue;
                for (let j = childRows.length - 1; j >= 0; j -= 1) {
                  if (childRows[j]?.hostId === del.id) childRows.splice(j, 1);
                }
              }
            }
            if (tableName === "android_devices" && del?.id) {
              const obsRows = tables.get("android_observations");
              if (obsRows) {
                for (let j = obsRows.length - 1; j >= 0; j -= 1) {
                  if (obsRows[j]?.deviceId === del.id) obsRows.splice(j, 1);
                }
              }
            }
            if (tableName === "mobile_autonomy_tasks" && del?.id) {
              for (const childTableName of [
                "mobile_autonomy_checkpoints",
                "mobile_autonomy_events",
                "mobile_autonomy_artifacts",
                "mobile_autonomy_journal_steps",
                "mobile_autonomy_model_decisions",
                "eren_workflows",
                "eren_action_approvals",
              ]) {
                const childRows = tables.get(childTableName);
                if (!childRows) continue;
                for (let j = childRows.length - 1; j >= 0; j -= 1) {
                  if (childRows[j]?.taskId === del.id) childRows.splice(j, 1);
                }
              }
            }
            if (tableName === "eren_workflows" && del?.id) {
              for (const childTableName of [
                "eren_workflow_steps",
                "eren_action_approvals",
              ]) {
                const childRows = tables.get(childTableName);
                if (!childRows) continue;
                for (let j = childRows.length - 1; j >= 0; j -= 1) {
                  if (childRows[j]?.workflowId === del.id) childRows.splice(j, 1);
                }
              }
            }
            if (tableName === "eren_mcp_servers" && del?.id) {
              const mcpTools = tables.get("eren_mcp_tools");
              if (mcpTools) {
                for (let j = mcpTools.length - 1; j >= 0; j -= 1) {
                  if (mcpTools[j]?.serverId === del.id) mcpTools.splice(j, 1);
                }
              }
              const mcpLogs = tables.get("eren_mcp_audit_logs");
              if (mcpLogs) {
                for (const row of mcpLogs) {
                  if (row.serverId === del.id) row.serverId = null;
                }
              }
            }
            if (tableName === "cloud_browser_sessions" && del?.id) {
              for (const childTableName of [
                "cloud_browser_timeline_events",
                "cloud_browser_tabs",
                "cloud_browser_observations",
              ]) {
                const childRows = tables.get(childTableName);
                if (!childRows) continue;
                for (let j = childRows.length - 1; j >= 0; j -= 1) {
                  if (childRows[j]?.browserSessionId === del.id) childRows.splice(j, 1);
                }
              }
            }
            if (tableName === "user_api_keys" && del?.id) {
              const usageRows = tables.get("user_key_daily_usage");
              if (usageRows) {
                for (let j = usageRows.length - 1; j >= 0; j -= 1) {
                  if (usageRows[j]?.keyId === del.id) usageRows.splice(j, 1);
                }
              }
              const eventRows = tables.get("user_key_events");
              if (eventRows) {
                for (const ev of eventRows) {
                  if (ev.keyId === del.id) ev.keyId = null;
                }
              }
            }
            if (tableName === "visual_collections" && del?.id) {
              const colItems = tables.get("visual_collection_items");
              if (colItems) {
                for (let j = colItems.length - 1; j >= 0; j -= 1) {
                  if (colItems[j]?.collectionId === del.id) colItems.splice(j, 1);
                }
              }
            }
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
    transaction: async (fn: (tx: any) => Promise<any>) => {
      const run = txQueue.catch(() => undefined).then(async () => {
        const snapshot = new Map<string, AnyRecord[]>();
        for (const [tableName, tableRows] of tables.entries()) {
          snapshot.set(tableName, structuredClone(tableRows));
        }
        try {
          return await fn(mock);
        } catch (err) {
          tables.clear();
          for (const [tableName, tableRows] of snapshot.entries()) {
            tables.set(tableName, tableRows);
          }
          saveMockTables(tables);
          throw err;
        }
      });
      txQueue = run;
      return run;
    },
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
let dbStorageMode: "persistent" | "temporary" = "persistent";

try {
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL not set");
  }
  const req = getNodeRequire();
  const { Pool } = req("pg") as { Pool: new (opts: { connectionString: string }) => PgPoolLike };
  const { drizzle } = req("drizzle-orm/node-postgres") as typeof import("drizzle-orm/node-postgres");
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  db = drizzle(pool as any, { schema });
  dbStorageMode = "persistent";
} catch {
  console.warn("[AI Studio] Database not connected — using mock");
  dbStorageMode = "temporary";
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

export function getDbStorageMode(): "persistent" | "temporary" {
  return dbStorageMode;
}

export function isTemporaryDbFallback(): boolean {
  return dbStorageMode === "temporary";
}

export { pool, db };
export * from "./schema/index";
export * from "./schema/independent-agent";
export { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
