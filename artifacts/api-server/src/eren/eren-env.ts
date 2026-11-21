import fsSync, { promises as fs } from "node:fs";
import path from "node:path";
import { Transform, type TransformCallback } from "node:stream";
import { logger } from "../lib/logger";
import {
  getActiveRedactionSecrets,
  redactSecrets,
  redactSecretsInObject,
} from "../lib/redact-secrets";

export const EREN_ENV_MAX_VARS_PER_PROJECT = 100;
export const EREN_ENV_MAX_VALUE_BYTES = 16_384;
export const EREN_SECRET_MASK = "[REDACTED_SECRET]";

const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

const FORBIDDEN_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "SHELL",
  "USER",
  "LOGNAME",
  "PWD",
  "OLDPWD",
  "IFS",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "NODE_OPTIONS",
  "NODE_EXTRA_CA_CERTS",
  "BASH_ENV",
  "ENV",
  "ZDOTDIR",
]);

const NON_SECRET_DEFAULT_KEYS = new Set([
  "PORT",
  "HOST",
  "HOSTNAME",
  "NODE_ENV",
  "CI",
  "TZ",
  "LANG",
  "DEBUG",
  "LOG_LEVEL",
  "DATABASE_URL",
  "PUBLIC_URL",
  "NEXT_PUBLIC_APP_URL",
  "VITE_APP_TITLE",
]);

export interface ProjectEnvEntry {
  value: string;
  secret: boolean;
  updatedAt: string;
  source: "set_env" | "dotenv" | "system_db";
}

interface StoredEnvMap {
  ownerId: string;
  projectId: string;
  entries: Record<string, ProjectEnvEntry>;
}

const projectEnvMemoryStore = new Map<string, Map<string, ProjectEnvEntry>>();

function cleanSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80) || "default";
}

function projectEnvKey(ownerId: string, projectId: string): string {
  return `${cleanSegment(ownerId)}::${cleanSegment(projectId)}`;
}

export function erenEnvStoreRoot(): string {
  if (process.env.COSMIC_EREN_ENV_DIR?.trim()) {
    return path.resolve(process.env.COSMIC_EREN_ENV_DIR.trim());
  }
  const dataDir = process.env.COSMIC_DATA_DIR?.trim()
    ? path.resolve(process.env.COSMIC_DATA_DIR.trim())
    : path.resolve(process.cwd(), ".cosmic-data");
  return path.join(dataDir, "eren-env");
}

function projectEnvFilePath(ownerId: string, projectId: string): string {
  return path.join(
    erenEnvStoreRoot(),
    `${cleanSegment(ownerId)}__${cleanSegment(projectId)}.json`,
  );
}

function loadProjectEnvSync(ownerId: string, projectId: string): Map<string, ProjectEnvEntry> {
  const key = projectEnvKey(ownerId, projectId);
  const existing = projectEnvMemoryStore.get(key);
  if (existing) return existing;

  const map = new Map<string, ProjectEnvEntry>();
  const filePath = projectEnvFilePath(ownerId, projectId);
  try {
    if (fsSync.existsSync(filePath)) {
      const raw = JSON.parse(fsSync.readFileSync(filePath, "utf8")) as Partial<StoredEnvMap>;
      if (raw && raw.entries && typeof raw.entries === "object") {
        for (const [k, entry] of Object.entries(raw.entries)) {
          if (
            ENV_KEY_PATTERN.test(k) &&
            !FORBIDDEN_ENV_KEYS.has(k.toUpperCase()) &&
            entry &&
            typeof entry.value === "string"
          ) {
            map.set(k, {
              value: entry.value,
              secret: typeof entry.secret === "boolean" ? entry.secret : !NON_SECRET_DEFAULT_KEYS.has(k.toUpperCase()),
              updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : new Date().toISOString(),
              source:
                entry.source === "dotenv" || entry.source === "system_db"
                  ? entry.source
                  : "set_env",
            });
          }
        }
      }
    }
  } catch (err) {
    logger.warn({ err, projectId }, "Failed to read persisted Eren project env store; starting empty");
  }

  projectEnvMemoryStore.set(key, map);
  return map;
}

const envWriteQueues = new Map<string, Promise<void>>();
let persistTmpSeq = 0;

async function persistProjectEnv(
  ownerId: string,
  projectId: string,
  map: Map<string, ProjectEnvEntry>,
): Promise<void> {
  const key = projectEnvKey(ownerId, projectId);
  const filePath = projectEnvFilePath(ownerId, projectId);
  const prev = envWriteQueues.get(key) ?? Promise.resolve();

  const next = prev
    .catch(() => undefined)
    .then(async () => {
      const payload: StoredEnvMap = {
        ownerId,
        projectId,
        entries: Object.fromEntries(map.entries()),
      };
      await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
      persistTmpSeq += 1;
      const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${persistTmpSeq}.tmp`;
      await fs.writeFile(tmpPath, JSON.stringify(payload, null, 2), {
        encoding: "utf8",
        mode: 0o600,
      });
      await fs.rename(tmpPath, filePath);
    });

  envWriteQueues.set(key, next);
  try {
    await next;
  } finally {
    if (envWriteQueues.get(key) === next) {
      envWriteQueues.delete(key);
    }
  }
}

export function validateEnvKey(rawKey: string): string {
  const key = rawKey.trim();
  if (!ENV_KEY_PATTERN.test(key)) {
    throw new Error(
      `Invalid environment variable name '${rawKey}'. Use letters, digits, and underscores (starting with a letter or underscore).`,
    );
  }
  if (FORBIDDEN_ENV_KEYS.has(key.toUpperCase())) {
    throw new Error(
      `Environment variable '${key}' is protected by the sandbox runtime and cannot be overridden.`,
    );
  }
  return key;
}

/**
 * Parses standard `.env` formatted text into a key-value map.
 */
export function parseDotEnvContent(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const withoutExport = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
    const eqIdx = withoutExport.indexOf("=");
    if (eqIdx <= 0) continue;
    const rawKey = withoutExport.slice(0, eqIdx).trim();
    let val = withoutExport.slice(eqIdx + 1).trim();

    if (val.startsWith("\"") && val.endsWith("\"") && val.length >= 2) {
      val = val
        .slice(1, -1)
        .replace(/\\n/g, "\n")
        .replace(/\\r/g, "\r")
        .replace(/\\t/g, "\t")
        .replace(/\\"/g, "\"")
        .replace(/\\\\/g, "\\");
    } else if (val.startsWith("'") && val.endsWith("'") && val.length >= 2) {
      val = val.slice(1, -1);
    } else {
      const commentIdx = val.indexOf(" #");
      if (commentIdx >= 0) {
        val = val.slice(0, commentIdx).trim();
      }
    }
    const validKey = validateEnvKey(rawKey);
    out[validKey] = val;
  }
  return out;
}

export async function setProjectEnvVar(
  ownerId: string,
  projectId: string,
  rawKey: string,
  value: string,
  options?: { secret?: boolean; source?: ProjectEnvEntry["source"] },
): Promise<{ key: string; secret: boolean; activeKeys: string[] }> {
  const key = validateEnvKey(rawKey);
  if (typeof value !== "string") {
    throw new Error(`Environment variable '${key}' value must be a string.`);
  }
  if (Buffer.byteLength(value, "utf8") > EREN_ENV_MAX_VALUE_BYTES) {
    throw new Error(
      `Environment variable '${key}' exceeds maximum size of ${EREN_ENV_MAX_VALUE_BYTES} bytes.`,
    );
  }

  const map = loadProjectEnvSync(ownerId, projectId);
  if (!map.has(key) && map.size >= EREN_ENV_MAX_VARS_PER_PROJECT) {
    throw new Error(
      `Project environment variable limit reached (max ${EREN_ENV_MAX_VARS_PER_PROJECT} variables).`,
    );
  }

  const secret =
    typeof options?.secret === "boolean"
      ? options.secret
      : !NON_SECRET_DEFAULT_KEYS.has(key.toUpperCase());

  map.set(key, {
    value,
    secret,
    updatedAt: new Date().toISOString(),
    source: options?.source ?? "set_env",
  });
  await persistProjectEnv(ownerId, projectId, map);

  return {
    key,
    secret,
    activeKeys: Array.from(map.keys()).sort(),
  };
}

export async function setProjectEnvVars(
  ownerId: string,
  projectId: string,
  vars: Record<string, string>,
  options?: { secret?: boolean; source?: ProjectEnvEntry["source"] },
): Promise<{ updatedKeys: string[]; activeKeys: string[] }> {
  const map = loadProjectEnvSync(ownerId, projectId);
  const updatedKeys: string[] = [];

  for (const [rawKey, value] of Object.entries(vars)) {
    const key = validateEnvKey(rawKey);
    if (typeof value !== "string") {
      throw new Error(`Environment variable '${key}' value must be a string.`);
    }
    if (Buffer.byteLength(value, "utf8") > EREN_ENV_MAX_VALUE_BYTES) {
      throw new Error(
        `Environment variable '${key}' exceeds maximum size of ${EREN_ENV_MAX_VALUE_BYTES} bytes.`,
      );
    }
    if (!map.has(key) && map.size >= EREN_ENV_MAX_VARS_PER_PROJECT) {
      throw new Error(
        `Project environment variable limit reached (max ${EREN_ENV_MAX_VARS_PER_PROJECT} variables).`,
      );
    }
    const secret =
      typeof options?.secret === "boolean"
        ? options.secret
        : !NON_SECRET_DEFAULT_KEYS.has(key.toUpperCase());
    map.set(key, {
      value,
      secret,
      updatedAt: new Date().toISOString(),
      source: options?.source ?? "dotenv",
    });
    updatedKeys.push(key);
  }

  if (updatedKeys.length > 0) {
    await persistProjectEnv(ownerId, projectId, map);
  }

  return {
    updatedKeys: updatedKeys.sort(),
    activeKeys: Array.from(map.keys()).sort(),
  };
}

export async function deleteProjectEnvVar(
  ownerId: string,
  projectId: string,
  rawKey: string,
): Promise<{ deleted: boolean; key: string; activeKeys: string[] }> {
  const key = validateEnvKey(rawKey);
  const map = loadProjectEnvSync(ownerId, projectId);
  const deleted = map.delete(key);
  if (deleted) {
    await persistProjectEnv(ownerId, projectId, map);
  }
  return {
    deleted,
    key,
    activeKeys: Array.from(map.keys()).sort(),
  };
}

export function getProjectEnvRecord(
  ownerId: string,
  projectId: string,
): Record<string, string> {
  const map = loadProjectEnvSync(ownerId, projectId);
  const out: Record<string, string> = {};
  for (const [k, entry] of map.entries()) {
    out[k] = entry.value;
  }
  return out;
}

export function getProjectEnvKeys(ownerId: string, projectId: string): string[] {
  const map = loadProjectEnvSync(ownerId, projectId);
  return Array.from(map.keys()).sort();
}

export function getProjectSecretValues(ownerId: string, projectId: string): string[] {
  const map = loadProjectEnvSync(ownerId, projectId);
  const secrets = new Set<string>();
  for (const entry of map.values()) {
    if (!entry.secret) continue;
    const raw = entry.value;
    if (raw.length >= 3) {
      secrets.add(raw);
    }
    const trimmed = raw.trim();
    if (trimmed.length >= 3) {
      secrets.add(trimmed);
    }
    if (raw.length >= 6) {
      try {
        const urlEncoded = encodeURIComponent(raw);
        if (urlEncoded !== raw) secrets.add(urlEncoded);
      } catch {
        // ignore encoding errors
      }
      const b64 = Buffer.from(raw, "utf8").toString("base64");
      if (b64.length >= 8) secrets.add(b64);
    }
  }
  // Sort longest first so shorter substrings never interfere with longer secret masking
  return Array.from(secrets).sort((a, b) => b.length - a.length);
}

export async function clearProjectEnv(ownerId: string, projectId: string): Promise<void> {
  const key = projectEnvKey(ownerId, projectId);
  projectEnvMemoryStore.delete(key);
  const filePath = projectEnvFilePath(ownerId, projectId);
  await fs.rm(filePath, { force: true }).catch(() => undefined);
}

export function clearProjectEnvMemoryCacheForTest(ownerId?: string, projectId?: string): void {
  if (ownerId && projectId) {
    projectEnvMemoryStore.delete(projectEnvKey(ownerId, projectId));
  } else {
    projectEnvMemoryStore.clear();
  }
}

// ============================================================================
// Secret Log-Redaction Stream Transform & Synchronous Scrubber
// ============================================================================

export function redactSecretsInText(text: string, secretValues: string[]): string {
  if (!text) return text;
  let out = text;
  const combined = Array.from(
    new Set([...(secretValues ?? []), ...getActiveRedactionSecrets()]),
  ).sort((a, b) => b.length - a.length);
  for (const secret of combined) {
    if (!secret || secret.length < 3) continue;
    if (out.includes(secret)) {
      out = out.split(secret).join(EREN_SECRET_MASK);
    }
  }
  return redactSecrets(out, combined);
}

export function redactSecretsInValue<T>(value: T, secretValues: string[]): T {
  const combined = Array.from(
    new Set([...(secretValues ?? []), ...getActiveRedactionSecrets()]),
  ).sort((a, b) => b.length - a.length);
  if (typeof value === "string") {
    return redactSecretsInText(value, combined) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSecretsInValue(item, combined)) as unknown as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactSecretsInValue(v, combined);
    }
    return redactSecretsInObject(out as T, combined);
  }
  return value;
}

/**
 * Node.js Transform stream that scrubs any injected secret value from streaming
 * `stdout`/`stderr` chunks — including secrets split across chunk boundaries —
 * before chunks are emitted via SSE or saved to terminal history.
 */
export function createSecretRedactionTransform(
  getSecrets: () => string[],
  extraTransform?: (text: string) => string,
): Transform {
  let pendingTail = "";

  const applyMask = (input: string): string => {
    const secrets = getSecrets();
    let masked = redactSecretsInText(input, secrets);
    if (extraTransform) {
      masked = extraTransform(masked);
    }
    return masked;
  };

  return new Transform({
    decodeStrings: false,
    transform(chunk: Buffer | string, _encoding: BufferEncoding, callback: TransformCallback) {
      const incoming = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const secrets = getSecrets();
      if (secrets.length === 0) {
        const combined = pendingTail + incoming;
        pendingTail = "";
        const redacted = redactSecrets(combined);
        const out = extraTransform ? extraTransform(redacted) : redacted;
        if (out) this.push(out);
        callback();
        return;
      }

      const maxSecretLen = secrets[0]!.length; // sorted longest-first
      const hasMultilineSecret = secrets.some((s) => s.includes("\n"));
      const combined = pendingTail + incoming;
      const masked = applyMask(combined);

      // Keep a short tail window only if the chunk doesn't end with a newline (and no secret
      // spans multiple lines), so line-based output streams immediately while split secrets are caught.
      const lastNewline = hasMultilineSecret ? -1 : masked.lastIndexOf("\n");
      if (lastNewline >= 0) {
        const safePrefix = masked.slice(0, lastNewline + 1);
        const remainder = masked.slice(lastNewline + 1);
        const holdLen = Math.min(remainder.length, Math.max(0, maxSecretLen - 1));
        const flushMid = remainder.slice(0, remainder.length - holdLen);
        pendingTail = remainder.slice(remainder.length - holdLen);
        const toEmit = safePrefix + flushMid;
        if (toEmit) this.push(toEmit);
      } else {
        const holdLen = Math.min(masked.length, Math.max(0, maxSecretLen - 1));
        const toEmit = masked.slice(0, masked.length - holdLen);
        pendingTail = masked.slice(masked.length - holdLen);
        if (toEmit) this.push(toEmit);
      }
      callback();
    },
    flush(callback: TransformCallback) {
      if (pendingTail) {
        const out = applyMask(pendingTail);
        pendingTail = "";
        if (out) this.push(out);
      }
      callback();
    },
  });
}
