import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getDbStorageMode } from "@workspace/db";

export const KEY_VAULT_PROVIDERS = ["gemini", "groq"] as const;
export type KeyVaultProvider = (typeof KEY_VAULT_PROVIDERS)[number];

export const KEY_VAULT_STRATEGIES = [
  "round_robin",
  "priority_failover",
  "least_used",
] as const;
export type KeyVaultStrategy = (typeof KEY_VAULT_STRATEGIES)[number];

export const KEY_VAULT_STATUSES = [
  "unchecked",
  "healthy",
  "invalid",
  "disabled",
] as const;
export type KeyVaultStatus = (typeof KEY_VAULT_STATUSES)[number];

export const KEY_VAULT_MAX_KEYS_PER_OWNER = 100;

export interface KeyVaultStatusInfo {
  enabled: boolean;
  reason: string | null;
  storage: "persistent" | "temporary";
  devKey: boolean;
}

export class KeyVaultDisabledError extends Error {
  readonly statusCode = 503;
  readonly code = "key_vault_disabled";

  constructor(
    message = "API Key Vault is disabled because KEY_VAULT_MASTER_KEY is not configured with a valid 32-byte base64 key.",
  ) {
    super(message);
    this.name = "KeyVaultDisabledError";
  }
}

export class KeyVaultCryptoError extends Error {
  readonly statusCode = 500;
  readonly code = "key_vault_crypto_error";

  constructor(message: string) {
    super(message);
    this.name = "KeyVaultCryptoError";
  }
}

const DEK_SALT = Buffer.from("eren-key-vault-dek-v1", "utf8");
const HMAC_SALT = Buffer.from("eren-key-vault-hmac-v1", "utf8");
const HMAC_INFO = Buffer.from("fingerprint-v1", "utf8");

let cachedDevKeyPath: string | null = null;
let cachedDevKeyBuffer: Buffer | null = null;

function isTestRunnerProcess(): boolean {
  if (process.env.NODE_ENV === "test") return true;
  if (process.env.NODE_TEST_CONTEXT) return true;
  if (process.env.VITEST || process.env.JEST_WORKER_ID) return true;
  return process.execArgv.some(
    (arg) => arg === "--test" || arg.startsWith("--test-"),
  );
}

export function getDevVaultKeyFilePath(): string {
  const dataDir =
    process.env.COSMIC_DATA_DIR?.trim() ||
    path.resolve(process.cwd(), ".cosmic-data");
  return path.join(dataDir, ".dev-key-vault-master.key");
}

export function resetDevVaultKeyCacheForTests(): void {
  cachedDevKeyPath = null;
  cachedDevKeyBuffer = null;
}

function shouldAllowDevVaultKey(): boolean {
  if (process.env.NODE_ENV === "production") {
    return false;
  }
  if (process.env.KEY_VAULT_DISABLE_DEV_KEY === "1") {
    return false;
  }
  if (
    isTestRunnerProcess() &&
    process.env.KEY_VAULT_ALLOW_DEV_KEY_IN_TEST !== "1"
  ) {
    return false;
  }
  return true;
}

function loadOrCreateDevVaultMasterKey(): Buffer | null {
  if (!shouldAllowDevVaultKey()) {
    return null;
  }
  const keyFile = getDevVaultKeyFilePath();
  if (cachedDevKeyBuffer && cachedDevKeyPath === keyFile) {
    return cachedDevKeyBuffer;
  }

  try {
    if (fs.existsSync(keyFile)) {
      const existingRaw = fs.readFileSync(keyFile, "utf8").trim();
      const parsed = parseMasterKeyBase64(existingRaw);
      if (parsed) {
        try {
          fs.chmodSync(keyFile, 0o600);
        } catch {
          // Ignore chmod errors on non-POSIX filesystems
        }
        cachedDevKeyPath = keyFile;
        cachedDevKeyBuffer = parsed;
        return parsed;
      }
    }

    const dir = path.dirname(keyFile);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const generated = crypto.randomBytes(32);
    const encoded = generated.toString("base64");
    const tmpFile = `${keyFile}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmpFile, `${encoded}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    try {
      fs.chmodSync(tmpFile, 0o600);
    } catch {
      // Ignore chmod errors on non-POSIX filesystems
    }
    fs.renameSync(tmpFile, keyFile);
    try {
      fs.chmodSync(keyFile, 0o600);
    } catch {
      // Ignore chmod errors on non-POSIX filesystems
    }
    cachedDevKeyPath = keyFile;
    cachedDevKeyBuffer = generated;
    return generated;
  } catch {
    return null;
  }
}

export function parseMasterKeyBase64(raw: string | undefined | null): Buffer | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!/^[A-Za-z0-9+/=]+$/.test(trimmed)) return null;
  let decoded: Buffer;
  try {
    decoded = Buffer.from(trimmed, "base64");
  } catch {
    return null;
  }
  if (decoded.length !== 32) {
    return null;
  }
  return decoded;
}

export function getCurrentMasterKeyVersion(): number {
  const raw = process.env.KEY_VAULT_MASTER_KEY_VERSION?.trim();
  if (!raw) return 1;
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 1;
}

function resolveActiveMasterKey(): {
  masterKey: Buffer | null;
  devKey: boolean;
  reason: string | null;
} {
  const rawEnv = process.env.KEY_VAULT_MASTER_KEY;
  if (rawEnv && rawEnv.trim().length > 0) {
    const parsed = parseMasterKeyBase64(rawEnv);
    if (!parsed) {
      return {
        masterKey: null,
        devKey: false,
        reason:
          "KEY_VAULT_MASTER_KEY is invalid. Expected a base64-encoded 32-byte key (`openssl rand -base64 32`).",
      };
    }
    return {
      masterKey: parsed,
      devKey: false,
      reason: null,
    };
  }

  // Missing KEY_VAULT_MASTER_KEY: fail closed in production, auto-generate local 0600 dev key outside production
  const devKeyBuffer = loadOrCreateDevVaultMasterKey();
  if (devKeyBuffer) {
    return {
      masterKey: devKeyBuffer,
      devKey: true,
      reason: null,
    };
  }

  return {
    masterKey: null,
    devKey: false,
    reason:
      "KEY_VAULT_MASTER_KEY is not set. Generate one with `openssl rand -base64 32` and add it to your environment before starting the server.",
  };
}

export function isUsingDevVaultKey(): boolean {
  return resolveActiveMasterKey().devKey;
}

export function isKeyVaultConfigured(): boolean {
  return resolveActiveMasterKey().masterKey !== null;
}

export function getKeyVaultUnavailableReason(): string | null {
  return resolveActiveMasterKey().reason;
}

export function getKeyVaultStatus(): KeyVaultStatusInfo {
  const resolved = resolveActiveMasterKey();
  return {
    enabled: resolved.masterKey !== null,
    reason: resolved.reason,
    storage: getDbStorageMode(),
    devKey: resolved.devKey,
  };
}

export function assertKeyVaultConfigured(): {
  masterKey: Buffer;
  keyVersion: number;
  devKey: boolean;
} {
  const resolved = resolveActiveMasterKey();
  if (!resolved.masterKey) {
    throw new KeyVaultDisabledError(resolved.reason ?? undefined);
  }
  return {
    masterKey: resolved.masterKey,
    keyVersion: getCurrentMasterKeyVersion(),
    devKey: resolved.devKey,
  };
}

function resolveMasterKeyForVersion(version: number): Buffer {
  const current = assertKeyVaultConfigured();
  if (version === current.keyVersion) {
    return current.masterKey;
  }
  const previousRaw = process.env.KEY_VAULT_PREVIOUS_MASTER_KEYS?.trim();
  if (previousRaw) {
    try {
      const parsed = JSON.parse(previousRaw) as Record<string, string>;
      const candidate = parseMasterKeyBase64(parsed[String(version)]);
      if (candidate) {
        return candidate;
      }
    } catch {
      // fall through
    }
  }
  throw new KeyVaultCryptoError(
    `Master key for key_version=${version} is not available.`,
  );
}

export function deriveOwnerSubkey(
  ownerId: string,
  keyVersion: number,
  masterKeyOverride?: Buffer,
): Buffer {
  if (!ownerId || typeof ownerId !== "string") {
    throw new KeyVaultCryptoError("Owner id is required for key derivation.");
  }
  const masterKey = masterKeyOverride ?? resolveMasterKeyForVersion(keyVersion);
  const info = Buffer.from(`${ownerId}|v${keyVersion}`, "utf8");
  const rawDerived = crypto.hkdfSync("sha256", masterKey, DEK_SALT, info, 32);
  return Buffer.from(rawDerived);
}

function resolveFingerprintHmacKey(masterKeyOverride?: Buffer): Buffer {
  const dedicated = process.env.KEY_VAULT_FINGERPRINT_KEY?.trim();
  if (dedicated) {
    const asB64 = parseMasterKeyBase64(dedicated);
    if (asB64) return asB64;
    if (Buffer.byteLength(dedicated, "utf8") >= 32) {
      return crypto.createHash("sha256").update(dedicated, "utf8").digest();
    }
  }
  const masterKey = masterKeyOverride ?? assertKeyVaultConfigured().masterKey;
  return Buffer.from(crypto.hkdfSync("sha256", masterKey, HMAC_SALT, HMAC_INFO, 32));
}

/**
 * Deterministic keyed HMAC-SHA256 fingerprint for duplicate detection &
 * audit correlation without revealing key material. Never uses SESSION_SECRET.
 */
export function fingerprintApiKey(
  provider: KeyVaultProvider,
  rawKey: string,
  masterKeyOverride?: Buffer,
): string {
  const hmacKey = resolveFingerprintHmacKey(masterKeyOverride);
  return crypto
    .createHmac("sha256", hmacKey)
    .update(`${provider}|${rawKey.trim()}`, "utf8")
    .digest("hex");
}

export function extractKeyLast4(rawKey: string): string {
  const trimmed = rawKey.trim();
  return trimmed.slice(-4);
}

export function buildKeyAad(input: {
  ownerId: string;
  keyId: string;
  provider: KeyVaultProvider;
  keyVersion: number;
}): Buffer {
  return Buffer.from(
    `${input.ownerId}|${input.keyId}|${input.provider}|${input.keyVersion}`,
    "utf8",
  );
}

export function encryptApiKey(input: {
  ownerId: string;
  keyId: string;
  provider: KeyVaultProvider;
  plaintext: string;
  keyVersion?: number;
  masterKeyOverride?: Buffer;
}): { ciphertext: string; iv: string; keyVersion: number } {
  const trimmed = input.plaintext.trim();
  if (!trimmed) {
    throw new KeyVaultCryptoError("Cannot encrypt an empty API key.");
  }
  const active = input.masterKeyOverride
    ? {
        masterKey: input.masterKeyOverride,
        keyVersion: input.keyVersion ?? getCurrentMasterKeyVersion(),
      }
    : assertKeyVaultConfigured();
  const keyVersion = input.keyVersion ?? active.keyVersion;
  const subkey = deriveOwnerSubkey(
    input.ownerId,
    keyVersion,
    input.masterKeyOverride ?? active.masterKey,
  );
  // Fresh 96-bit random IV per encryption
  const iv = crypto.randomBytes(12);
  const aad = buildKeyAad({
    ownerId: input.ownerId,
    keyId: input.keyId,
    provider: input.provider,
    keyVersion,
  });

  const cipher = crypto.createCipheriv("aes-256-gcm", subkey, iv, {
    authTagLength: 16,
  });
  cipher.setAAD(aad);
  const encrypted = Buffer.concat([
    cipher.update(trimmed, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();

  return {
    ciphertext: `${encrypted.toString("base64")}.${tag.toString("base64")}`,
    iv: iv.toString("base64"),
    keyVersion,
  };
}

export function decryptApiKey(input: {
  ownerId: string;
  keyId: string;
  provider: KeyVaultProvider;
  ciphertext: string;
  iv: string;
  keyVersion: number;
  masterKeyOverride?: Buffer;
}): string {
  const parts = input.ciphertext.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new KeyVaultCryptoError("Stored key ciphertext format is invalid.");
  }
  const encrypted = Buffer.from(parts[0], "base64");
  const authTag = Buffer.from(parts[1], "base64");
  const iv = Buffer.from(input.iv, "base64");
  if (iv.length !== 12 || authTag.length !== 16 || encrypted.length === 0) {
    throw new KeyVaultCryptoError("Stored key cryptographic envelope is invalid.");
  }

  const subkey = deriveOwnerSubkey(
    input.ownerId,
    input.keyVersion,
    input.masterKeyOverride,
  );
  const aad = buildKeyAad({
    ownerId: input.ownerId,
    keyId: input.keyId,
    provider: input.provider,
    keyVersion: input.keyVersion,
  });

  const decipher = crypto.createDecipheriv("aes-256-gcm", subkey, iv, {
    authTagLength: 16,
  });
  decipher.setAAD(aad);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([
    decipher.update(encrypted),
    decipher.final(),
  ]);
  return decrypted.toString("utf8");
}

export function validateProviderKeyFormat(
  provider: KeyVaultProvider,
  rawKey: string,
): { ok: true; key: string } | { ok: false; reason: string } {
  const key = rawKey.trim();
  if (!key) {
    return { ok: false, reason: "Empty key line." };
  }
  if (/[\s\r\n\0]/.test(key)) {
    return { ok: false, reason: "Key contains whitespace or control characters." };
  }
  if (provider === "gemini") {
    if (!/^(?:AIza[0-9A-Za-z_-]{20,200}|AQ\.[0-9A-Za-z_-]{20,200})$/.test(key)) {
      return {
        ok: false,
        reason: "Gemini keys must begin with 'AIza' or 'AQ.' and contain URL-safe characters.",
      };
    }
    return { ok: true, key };
  }
  if (provider === "groq") {
    if (!/^gsk_[0-9A-Za-z_-]{20,200}$/.test(key)) {
      return {
        ok: false,
        reason: "Groq keys must begin with 'gsk_' and contain 24-204 URL-safe characters.",
      };
    }
    return { ok: true, key };
  }
  return { ok: false, reason: "Unsupported provider." };
}
