import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getDbStorageMode } from "@workspace/db";

export const KEY_VAULT_PROVIDERS = [
  "gemini",
  "groq",
  "nvidia",
  "openai",
  "anthropic",
] as const;
export type KeyVaultProvider = (typeof KEY_VAULT_PROVIDERS)[number];

export const PROVIDER_COMPATIBILITY_MODES = [
  "native",
  "openai_compatible",
  "anthropic_compatible",
] as const;
export type ProviderCompatibilityMode =
  (typeof PROVIDER_COMPATIBILITY_MODES)[number];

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
  "revoked",
] as const;
export type KeyVaultStatus = (typeof KEY_VAULT_STATUSES)[number];

export const PROVIDER_DISPLAY_NAMES: Record<KeyVaultProvider, string> = {
  gemini: "Google Gemini",
  groq: "Groq",
  nvidia: "NVIDIA NIM",
  openai: "OpenAI",
  anthropic: "Anthropic Claude",
};

export const PROVIDER_DEFAULT_BASE_URLS: Record<KeyVaultProvider, string> = {
  gemini: "https://generativelanguage.googleapis.com",
  groq: "https://api.groq.com/openai/v1",
  nvidia: "https://integrate.api.nvidia.com/v1",
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com",
};

export const PROVIDER_SUPPORTED_COMPATIBILITY_MODES: Record<
  KeyVaultProvider,
  readonly ProviderCompatibilityMode[]
> = {
  gemini: ["native"],
  groq: ["native", "openai_compatible"],
  nvidia: ["native", "openai_compatible"],
  openai: ["native", "openai_compatible"],
  anthropic: ["native", "anthropic_compatible"],
};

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

function isPrivateOrDisallowedHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return true;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "0.0.0.0" ||
    host === "::" ||
    host === "::1"
  ) {
    return true;
  }

  // IPv4 literal check
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4Match) {
    const octets = ipv4Match.slice(1).map((v) => Number.parseInt(v, 10));
    if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return true;
    }
    const [a, b] = octets as [number, number, number, number];
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return true;
    }
  }

  // IPv6 private/link-local/mapped prefixes
  if (host.includes(":")) {
    if (
      host === "::1" ||
      host.startsWith("fe80:") ||
      host.startsWith("fc") ||
      host.startsWith("fd") ||
      host.startsWith("::ffff:127.") ||
      host.startsWith("::ffff:10.") ||
      host.startsWith("::ffff:192.168.") ||
      host.startsWith("::ffff:169.254.")
    ) {
      return true;
    }
  }

  return false;
}

export function normalizeProviderCompatibilityMode(
  provider: KeyVaultProvider,
  requested?: ProviderCompatibilityMode | null,
): ProviderCompatibilityMode {
  const supported = PROVIDER_SUPPORTED_COMPATIBILITY_MODES[provider];
  if (requested && supported.includes(requested)) {
    return requested;
  }
  return supported[0] ?? "native";
}

export function validateProviderBaseUrl(
  rawUrl: string | null | undefined,
  options?: { allowInsecureForTest?: boolean },
): { ok: true; baseUrl: string | null } | { ok: false; reason: string } {
  if (rawUrl === undefined || rawUrl === null) {
    return { ok: true, baseUrl: null };
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: true, baseUrl: null };
  }
  if (trimmed.length > 500 || /[\s\r\n\0]/.test(trimmed)) {
    return {
      ok: false,
      reason: "Endpoint base URL must be a valid URL under 500 characters without whitespace.",
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "Endpoint base URL is malformed." };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, reason: "Endpoint base URL must not contain embedded credentials." };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, reason: "Endpoint base URL must not contain query parameters or fragments." };
  }

  const allowHttp = options?.allowInsecureForTest === true;
  if (parsed.protocol !== "https:" && !(allowHttp && parsed.protocol === "http:")) {
    return { ok: false, reason: "Endpoint base URL must use HTTPS." };
  }
  if (!allowHttp && isPrivateOrDisallowedHostname(parsed.hostname)) {
    return {
      ok: false,
      reason: "Endpoint base URL cannot target localhost or private/internal network addresses.",
    };
  }

  const normalizedPath = parsed.pathname.replace(/\/+$/, "");
  return {
    ok: true,
    baseUrl: `${parsed.origin}${normalizedPath}`,
  };
}

export function validateProviderKeyFormat(
  provider: KeyVaultProvider,
  rawKey: string,
  options?: {
    compatibilityMode?: ProviderCompatibilityMode;
    hasCustomBaseUrl?: boolean;
  },
): { ok: true; key: string } | { ok: false; reason: string } {
  const key = rawKey.trim();
  if (!key) {
    return { ok: false, reason: "Empty key line." };
  }
  if (/[\s\r\n\0]/.test(key)) {
    return { ok: false, reason: "Key contains whitespace or control characters." };
  }
  if (key.length < 8 || key.length > 500) {
    return { ok: false, reason: "Key length must be between 8 and 500 characters." };
  }

  const compatibleCustom =
    Boolean(options?.hasCustomBaseUrl) &&
    options?.compatibilityMode !== undefined &&
    options.compatibilityMode !== "native";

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
    if (compatibleCustom) {
      if (!/^[0-9A-Za-z_.-]{12,400}$/.test(key)) {
        return {
          ok: false,
          reason: "Compatible endpoint keys must be 12-400 URL-safe characters.",
        };
      }
      return { ok: true, key };
    }
    if (!/^gsk_[0-9A-Za-z_-]{20,200}$/.test(key)) {
      return {
        ok: false,
        reason: "Groq keys must begin with 'gsk_' and contain 24-204 URL-safe characters.",
      };
    }
    return { ok: true, key };
  }
  if (provider === "nvidia") {
    if (compatibleCustom) {
      if (!/^[0-9A-Za-z_.-]{12,400}$/.test(key)) {
        return {
          ok: false,
          reason: "NVIDIA NIM compatible keys must be 12-400 URL-safe characters.",
        };
      }
      return { ok: true, key };
    }
    if (!/^nvapi-[0-9A-Za-z_-]{16,250}$/.test(key)) {
      return {
        ok: false,
        reason: "NVIDIA NIM keys must begin with 'nvapi-' and contain valid token characters.",
      };
    }
    return { ok: true, key };
  }
  if (provider === "openai") {
    if (compatibleCustom) {
      if (!/^[0-9A-Za-z_.:-]{12,400}$/.test(key)) {
        return {
          ok: false,
          reason: "OpenAI-compatible endpoint keys must be 12-400 non-whitespace characters.",
        };
      }
      return { ok: true, key };
    }
    if (!/^sk-(?:proj-|svcacct-|admin-|live-|test-)?[0-9A-Za-z_.-]{16,300}$/.test(key)) {
      return {
        ok: false,
        reason: "OpenAI keys must begin with 'sk-' (or 'sk-proj-') and contain valid key characters.",
      };
    }
    return { ok: true, key };
  }
  if (provider === "anthropic") {
    if (compatibleCustom) {
      if (!/^[0-9A-Za-z_.:-]{12,400}$/.test(key)) {
        return {
          ok: false,
          reason: "Anthropic-compatible endpoint keys must be 12-400 non-whitespace characters.",
        };
      }
      return { ok: true, key };
    }
    if (!/^sk-ant-(?:api\d+-|admin\d+-)?[0-9A-Za-z_-]{16,300}$/.test(key)) {
      return {
        ok: false,
        reason: "Anthropic keys must begin with 'sk-ant-' and contain valid key characters.",
      };
    }
    return { ok: true, key };
  }
  return { ok: false, reason: "Unsupported provider." };
}
