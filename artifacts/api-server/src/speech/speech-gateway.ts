import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  deriveOwnerSubkey,
  isKeyVaultConfigured,
} from "../keys/key-vault-crypto";
import {
  redactSecrets,
  redactSecretsInObject,
  registerActiveSecret,
} from "../lib/redact-secrets";
import { rufloToolAuditLog } from "../ruflo/ruflo-audit";
import {
  detectLanguageProfile,
  splitSentenceAwareChunks,
} from "./speech-text-normalizer";
import type {
  SpeechAudioFormat,
  SpeechAuditRecord,
  SpeechCredentialMetadata,
  SpeechEngineId,
  SpeechLanguageId,
  SpeechStreamEvent,
  SpeechStyleId,
  SpeechVoiceOption,
  UserClonedVoiceProfile,
  UserSpeechSettings,
} from "./speech-types";
import {
  deleteUpstreamClonedVoice,
  listUpstreamVoiceStudioVoices,
  registerUpstreamClonedVoice,
  SpeechGatewayError,
  synthesizeVoiceStudioChunk,
  validateVoiceStudioBaseUrl,
  type VoiceStudioConnectionConfig,
} from "./voicestudio-client";

export const MAX_SPEECH_INPUT_CHARS = 12_000;
export const MAX_CLONE_AUDIO_BYTES = 10 * 1024 * 1024; // 10 MiB
export const SPEECH_ARTIFACT_TTL_MS = 10 * 60 * 1000; // 10 minutes
export const MAX_ARTIFACT_CACHE_BYTES = 50 * 1024 * 1024; // 50 MiB total
export const MAX_AUDIT_RECORDS_PER_USER = 200;
export const PREVIOUS_KEY_GRACE_MS = 15 * 60 * 1000; // 15 minutes

const ALLOWED_ENGINES: readonly SpeechEngineId[] = [
  "auto",
  "omnivoice",
  "cosyvoice2",
  "voxcpm2",
  "kokoro",
  "piper",
];
const ALLOWED_LANGUAGES: readonly SpeechLanguageId[] = [
  "auto",
  "hi",
  "en",
  "bn",
  "as",
];
const ALLOWED_STYLES: readonly SpeechStyleId[] = [
  "neutral",
  "conversational",
  "clear",
  "expressive",
];
const ALLOWED_FORMATS: readonly SpeechAudioFormat[] = ["wav", "mp3", "opus"];

const REQUIRED_CONSENT_PHRASE =
  "I confirm I own this voice or have explicit documented permission to clone it";

const BLOCKED_IMPERSONATION_RE =
  /\b(celebrity|politician|president|prime minister|actor|actress|singer|impersonat|without permission|someone else|unauthorized|deepfake)\b/i;

export const SYSTEM_BASE_VOICES: SpeechVoiceOption[] = [
  {
    id: "eren-hindi-hi-default",
    name: "Ananya · Hindi / Hinglish (VoiceStudio)",
    engine: "omnivoice",
    languages: ["hi", "en"],
    source: "system",
    styleSupported: true,
  },
  {
    id: "eren-english-default",
    name: "Aria · English Clear (VoiceStudio)",
    engine: "omnivoice",
    languages: ["en", "hi"],
    source: "system",
    styleSupported: true,
  },
  {
    id: "eren-indic-bengali",
    name: "Nandini · Bengali (VoiceStudio)",
    engine: "omnivoice",
    languages: ["bn", "en"],
    source: "system",
    styleSupported: true,
  },
  {
    id: "eren-indic-assamese",
    name: "Prerona · Assamese (Normalized Bridge)",
    engine: "omnivoice",
    languages: ["as", "en"],
    source: "system",
    styleSupported: true,
  },
  {
    id: "kokoro-af-heart",
    name: "Kokoro · Heart (CPU Fast)",
    engine: "kokoro",
    languages: ["en", "hi"],
    source: "system",
    styleSupported: false,
  },
  {
    id: "piper-hi-pratham",
    name: "Piper · Pratham Hindi (Low-RAM CPU)",
    engine: "piper",
    languages: ["hi"],
    source: "system",
    styleSupported: false,
  },
];

interface EncryptedSecretEnvelope {
  ciphertext: string;
  iv: string;
  authTag: string;
  keyVersion: number;
  maskedValue: string;
}

interface StoredCredentialRecord {
  userId: string;
  baseUrl: string;
  current: EncryptedSecretEnvelope;
  previous: {
    envelope: EncryptedSecretEnvelope;
    expiresAt: string;
  } | null;
  keyVersion: number;
  rotatedAt: string | null;
  updatedAt: string;
}

interface StoredArtifact {
  artifactId: string;
  ownerId: string;
  voiceId: string;
  mimeType: string;
  format: SpeechAudioFormat;
  audio: Buffer;
  createdAtMs: number;
  expiresAtMs: number;
}

interface SpeechRateBucket {
  startedAt: number;
  count: number;
}

export class SpeechRateLimitError extends SpeechGatewayError {
  constructor(readonly retryAfterSeconds: number, action: string) {
    super(
      429,
      "SPEECH_RATE_LIMITED",
      `Speech rate limit exceeded for ${action}. Try again in ${retryAfterSeconds}s.`,
      { retryAfterSeconds, action },
    );
    this.name = "SpeechRateLimitError";
  }
}

const SPEECH_RATE_LIMITS: Record<string, { max: number; windowMs: number }> = {
  speech_stream: { max: 30, windowMs: 60_000 },
  speech_settings: { max: 40, windowMs: 60_000 },
  speech_clone: { max: 5, windowMs: 3_600_000 },
  speech_credentials: { max: 12, windowMs: 60_000 },
};

const GATEWAY_STATE_SYMBOL = Symbol.for("cosmic.speech.gateway.runtimeState");
interface SpeechGatewayRuntimeState {
  userSettingsStore: Map<string, UserSpeechSettings>;
  credentialStore: Map<string, StoredCredentialRecord>;
  clonedProfileStore: Map<string, UserClonedVoiceProfile>;
  artifactStore: Map<string, StoredArtifact>;
  auditStore: Map<string, SpeechAuditRecord[]>;
  speechRateBuckets: Map<string, SpeechRateBucket>;
}

const gObj = globalThis as typeof globalThis & {
  [GATEWAY_STATE_SYMBOL]?: SpeechGatewayRuntimeState;
};
const runtimeState: SpeechGatewayRuntimeState =
  gObj[GATEWAY_STATE_SYMBOL] ??
  (gObj[GATEWAY_STATE_SYMBOL] = {
    userSettingsStore: new Map<string, UserSpeechSettings>(),
    credentialStore: new Map<string, StoredCredentialRecord>(),
    clonedProfileStore: new Map<string, UserClonedVoiceProfile>(),
    artifactStore: new Map<string, StoredArtifact>(),
    auditStore: new Map<string, SpeechAuditRecord[]>(),
    speechRateBuckets: new Map<string, SpeechRateBucket>(),
  });

const {
  userSettingsStore,
  credentialStore,
  clonedProfileStore,
  artifactStore,
  auditStore,
  speechRateBuckets,
} = runtimeState;

let ephemeralFallbackKey: Buffer | null = null;
let loadedFromDisk = false;

function getSpeechStateFilePath(): string {
  const dataDir =
    process.env.COSMIC_DATA_DIR?.trim() ||
    path.resolve(process.cwd(), ".cosmic-data");
  return path.join(dataDir, "speech-gateway-state.json");
}

function getSpeechEncryptionKey(ownerId: string, keyVersion = 1): Buffer {
  if (isKeyVaultConfigured()) {
    return deriveOwnerSubkey(`speech:${ownerId}`, keyVersion);
  }
  const envSecret =
    process.env.VOICESTUDIO_CREDENTIAL_ENCRYPTION_KEY?.trim() ||
    process.env.SESSION_SECRET?.trim() ||
    process.env.GITHUB_CREDENTIAL_ENCRYPTION_KEY?.trim();
  if (envSecret) {
    return Buffer.from(
      crypto.hkdfSync(
        "sha256",
        Buffer.from(envSecret, "utf8"),
        Buffer.from("eren-speech-cred-v1", "utf8"),
        Buffer.from(`${ownerId}|v${keyVersion}`, "utf8"),
        32,
      ),
    );
  }
  if (process.env.NODE_ENV === "production") {
    throw new SpeechGatewayError(
      503,
      "SPEECH_CRYPTO_UNCONFIGURED",
      "Configure KEY_VAULT_MASTER_KEY or SESSION_SECRET before storing VoiceStudio credentials.",
    );
  }
  if (!ephemeralFallbackKey) {
    ephemeralFallbackKey = crypto.randomBytes(32);
  }
  return Buffer.from(
    crypto.hkdfSync(
      "sha256",
      ephemeralFallbackKey,
      Buffer.from("eren-speech-dev-v1", "utf8"),
      Buffer.from(`${ownerId}|v${keyVersion}`, "utf8"),
      32,
    ),
  );
}

function maskKey(rawKey: string): string {
  const clean = rawKey.trim();
  if (clean.length <= 6) return "••••••";
  return `${clean.slice(0, 3)}••••${clean.slice(-4)}`;
}

function encryptSpeechSecret(
  ownerId: string,
  plaintext: string,
  keyVersion = 1,
): EncryptedSecretEnvelope {
  const clean = plaintext.trim();
  if (!clean) {
    throw new SpeechGatewayError(
      400,
      "INVALID_CREDENTIAL",
      "VoiceStudio API key cannot be empty.",
    );
  }
  registerActiveSecret(clean);
  const key = getSpeechEncryptionKey(ownerId, keyVersion);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv, {
    authTagLength: 16,
  });
  cipher.setAAD(Buffer.from(`speech-cred|${ownerId}|v${keyVersion}`, "utf8"));
  const encrypted = Buffer.concat([
    cipher.update(clean, "utf8"),
    cipher.final(),
  ]);
  return {
    ciphertext: encrypted.toString("base64"),
    iv: iv.toString("base64"),
    authTag: cipher.getAuthTag().toString("base64"),
    keyVersion,
    maskedValue: maskKey(clean),
  };
}

function decryptSpeechSecret(
  ownerId: string,
  envelope: EncryptedSecretEnvelope,
): string | null {
  try {
    const key = getSpeechEncryptionKey(ownerId, envelope.keyVersion);
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(envelope.iv, "base64"),
      { authTagLength: 16 },
    );
    decipher.setAAD(
      Buffer.from(`speech-cred|${ownerId}|v${envelope.keyVersion}`, "utf8"),
    );
    decipher.setAuthTag(Buffer.from(envelope.authTag, "base64"));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(envelope.ciphertext, "base64")),
      decipher.final(),
    ]).toString("utf8");
    registerActiveSecret(plain);
    return plain;
  } catch {
    return null;
  }
}

function loadStateFromDisk(): void {
  if (loadedFromDisk) return;
  loadedFromDisk = true;
  if (process.env.NODE_ENV === "test" || process.env.NODE_TEST_CONTEXT) return;
  const filePath = getSpeechStateFilePath();
  if (!fs.existsSync(filePath)) return;
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as {
      settings?: Array<[string, UserSpeechSettings]>;
      credentials?: Array<[string, StoredCredentialRecord]>;
      profiles?: Array<[string, UserClonedVoiceProfile]>;
    };
    for (const [k, v] of parsed.settings ?? []) userSettingsStore.set(k, v);
    for (const [k, v] of parsed.credentials ?? []) credentialStore.set(k, v);
    for (const [k, v] of parsed.profiles ?? []) {
      if (!v.deletedAt) clonedProfileStore.set(k, v);
    }
  } catch {
    // Ignore corrupted state files gracefully
  }
}

function persistStateToDisk(): void {
  if (process.env.NODE_ENV === "test" || process.env.NODE_TEST_CONTEXT) return;
  try {
    const filePath = getSpeechStateFilePath();
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const snapshot = {
      settings: Array.from(userSettingsStore.entries()),
      credentials: Array.from(credentialStore.entries()),
      profiles: Array.from(clonedProfileStore.entries()),
    };
    fs.writeFileSync(filePath, JSON.stringify(snapshot, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
  } catch {
    // Do not crash speech calls if persistence write fails
  }
}

const sweepTimer = setInterval(() => {
  purgeExpiredArtifacts();
}, 60_000);
sweepTimer.unref();

export function enforceSpeechRateLimit(
  userId: string,
  action: keyof typeof SPEECH_RATE_LIMITS,
): void {
  const now = Date.now();
  const policy = SPEECH_RATE_LIMITS[action]!;
  const key = `${userId}:${action}`;
  const current = speechRateBuckets.get(key);
  if (!current || now - current.startedAt >= policy.windowMs) {
    speechRateBuckets.set(key, { startedAt: now, count: 1 });
    return;
  }
  if (current.count >= policy.max) {
    const retryAfter = Math.max(
      1,
      Math.ceil((policy.windowMs - (now - current.startedAt)) / 1000),
    );
    throw new SpeechRateLimitError(retryAfter, action);
  }
  current.count += 1;
}

export function recordSpeechAudit(entry: Omit<SpeechAuditRecord, "id" | "timestamp">): void {
  const record: SpeechAuditRecord = {
    id: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    userId: entry.userId,
    action: entry.action,
    status: entry.status,
    metadata: redactSecretsInObject(entry.metadata),
  };
  const existing = auditStore.get(entry.userId) ?? [];
  existing.unshift(record);
  if (existing.length > MAX_AUDIT_RECORDS_PER_USER) {
    existing.length = MAX_AUDIT_RECORDS_PER_USER;
  }
  auditStore.set(entry.userId, existing);

  rufloToolAuditLog.record({
    sessionId: `speech:${record.id}`,
    userId: entry.userId,
    toolId: entry.action,
    source: "ruflo",
    riskLevel: entry.action.includes("clone") || entry.action.includes("credentials")
      ? "DESTRUCTIVE"
      : "LOW",
    approvalStatus: "not_required",
    executionStatus:
      entry.status === "failed" || entry.status === "denied"
        ? "failed"
        : "completed",
  });
}

export function listSpeechAuditForUser(userId: string, limit = 50): SpeechAuditRecord[] {
  const records = auditStore.get(userId) ?? [];
  return records.slice(0, Math.min(Math.max(1, limit), MAX_AUDIT_RECORDS_PER_USER));
}

export function getUserSpeechSettings(userId: string): UserSpeechSettings {
  loadStateFromDisk();
  const existing = userSettingsStore.get(userId);
  if (existing) return existing;
  return {
    userId,
    engine: "omnivoice",
    voiceId: "eren-hindi-hi-default",
    language: "auto",
    speed: 1.0,
    style: "neutral",
    format: "wav",
    updatedAt: new Date().toISOString(),
  };
}

export function updateUserSpeechSettings(
  userId: string,
  patch: Partial<
    Pick<
      UserSpeechSettings,
      "engine" | "voiceId" | "language" | "speed" | "style" | "format"
    >
  >,
): UserSpeechSettings {
  loadStateFromDisk();
  const current = getUserSpeechSettings(userId);

  const engine = patch.engine ?? current.engine;
  if (!ALLOWED_ENGINES.includes(engine)) {
    throw new SpeechGatewayError(400, "INVALID_ENGINE", "Unsupported speech engine.");
  }

  const language = patch.language ?? current.language;
  if (!ALLOWED_LANGUAGES.includes(language)) {
    throw new SpeechGatewayError(400, "INVALID_LANGUAGE", "Unsupported speech language.");
  }

  const style = patch.style ?? current.style;
  if (!ALLOWED_STYLES.includes(style)) {
    throw new SpeechGatewayError(400, "INVALID_STYLE", "Unsupported speech style.");
  }

  const format = patch.format ?? current.format;
  if (!ALLOWED_FORMATS.includes(format)) {
    throw new SpeechGatewayError(400, "INVALID_FORMAT", "Unsupported audio format.");
  }

  const rawSpeed = patch.speed ?? current.speed;
  const speed = Number(rawSpeed);
  if (!Number.isFinite(speed) || speed < 0.75 || speed > 1.5) {
    throw new SpeechGatewayError(
      400,
      "INVALID_SPEED",
      "Speaking speed must be between 0.75 and 1.5.",
    );
  }

  const voiceId = (patch.voiceId ?? current.voiceId).trim();
  if (!voiceId || voiceId.length > 160) {
    throw new SpeechGatewayError(400, "INVALID_VOICE", "Invalid voice identifier.");
  }
  // Ensure user cannot bind their settings to another user's cloned profile
  assertVoiceOwnership(userId, voiceId);

  const next: UserSpeechSettings = {
    userId,
    engine,
    voiceId,
    language,
    speed: Number(speed.toFixed(2)),
    style,
    format,
    updatedAt: new Date().toISOString(),
  };
  userSettingsStore.set(userId, next);
  persistStateToDisk();

  recordSpeechAudit({
    userId,
    action: "speech.settings.update",
    status: "completed",
    metadata: {
      engine: next.engine,
      voiceId: next.voiceId,
      language: next.language,
      speed: next.speed,
      format: next.format,
    },
  });

  return next;
}

export function getSpeechCredentialMetadata(
  userId: string,
): SpeechCredentialMetadata {
  loadStateFromDisk();
  const stored = credentialStore.get(userId);
  if (stored) {
    const parsedHost = (() => {
      try {
        return new URL(stored.baseUrl).host;
      } catch {
        return null;
      }
    })();
    const graceActive = Boolean(
      stored.previous && Date.parse(stored.previous.expiresAt) > Date.now(),
    );
    return {
      configured: true,
      source: "user_vault",
      baseUrlHost: parsedHost,
      maskedKey: stored.current.maskedValue,
      keyVersion: stored.keyVersion,
      previousKeyGraceActive: graceActive,
      previousKeyExpiresAt: graceActive ? stored.previous!.expiresAt : null,
      rotatedAt: stored.rotatedAt,
      updatedAt: stored.updatedAt,
    };
  }

  const envUrl = process.env.VOICESTUDIO_BASE_URL?.trim();
  const envKey =
    process.env.VOICESTUDIO_API_KEY?.trim() ||
    process.env.VOICESTUDIO_ADMIN_KEY?.trim() ||
    "";
  if (envUrl) {
    const parsedHost = (() => {
      try {
        return new URL(envUrl).host;
      } catch {
        return null;
      }
    })();
    return {
      configured: Boolean(parsedHost),
      source: "server_env",
      baseUrlHost: parsedHost,
      maskedKey: envKey ? maskKey(envKey) : null,
      keyVersion: 1,
      previousKeyGraceActive: false,
      previousKeyExpiresAt: null,
      rotatedAt: null,
      updatedAt: null,
    };
  }

  return {
    configured: false,
    source: "unconfigured",
    baseUrlHost: null,
    maskedKey: null,
    keyVersion: 0,
    previousKeyGraceActive: false,
    previousKeyExpiresAt: null,
    rotatedAt: null,
    updatedAt: null,
  };
}

export function saveVoiceStudioCredentials(
  userId: string,
  input: { baseUrl: string; apiKey: string },
): SpeechCredentialMetadata {
  loadStateFromDisk();
  const validatedUrl = validateVoiceStudioBaseUrl(input.baseUrl);
  const apiKey = input.apiKey.trim();
  if (!apiKey || apiKey.length < 8 || apiKey.length > 512) {
    throw new SpeechGatewayError(
      400,
      "INVALID_CREDENTIAL",
      "VoiceStudio API key must be between 8 and 512 characters.",
    );
  }
  const existing = credentialStore.get(userId);
  const keyVersion = existing ? existing.keyVersion + 1 : 1;
  const envelope = encryptSpeechSecret(userId, apiKey, keyVersion);
  const nowIso = new Date().toISOString();

  credentialStore.set(userId, {
    userId,
    baseUrl: validatedUrl.origin + validatedUrl.pathname.replace(/\/$/, ""),
    current: envelope,
    previous: null,
    keyVersion,
    rotatedAt: null,
    updatedAt: nowIso,
  });
  persistStateToDisk();

  recordSpeechAudit({
    userId,
    action: "speech.credentials.save",
    status: "completed",
    metadata: {
      host: validatedUrl.host,
      keyVersion,
      maskedKey: envelope.maskedValue,
    },
  });

  return getSpeechCredentialMetadata(userId);
}

export function rotateVoiceStudioCredentials(
  userId: string,
  input: {
    newApiKey: string;
    gracePeriodMs?: number;
    revokePreviousImmediately?: boolean;
  },
): SpeechCredentialMetadata {
  loadStateFromDisk();
  const existing = credentialStore.get(userId);
  if (!existing) {
    throw new SpeechGatewayError(
      404,
      "CREDENTIALS_NOT_FOUND",
      "Save a VoiceStudio endpoint and API key before rotating.",
    );
  }
  const newKey = input.newApiKey.trim();
  if (!newKey || newKey.length < 8 || newKey.length > 512) {
    throw new SpeechGatewayError(
      400,
      "INVALID_CREDENTIAL",
      "Replacement VoiceStudio API key must be between 8 and 512 characters.",
    );
  }
  const nextVersion = existing.keyVersion + 1;
  const nextEnvelope = encryptSpeechSecret(userId, newKey, nextVersion);
  const nowMs = Date.now();
  const graceMs = input.revokePreviousImmediately
    ? 0
    : Math.min(Math.max(0, input.gracePeriodMs ?? PREVIOUS_KEY_GRACE_MS), 60 * 60 * 1000);

  credentialStore.set(userId, {
    ...existing,
    current: nextEnvelope,
    previous:
      graceMs > 0
        ? {
            envelope: existing.current,
            expiresAt: new Date(nowMs + graceMs).toISOString(),
          }
        : null,
    keyVersion: nextVersion,
    rotatedAt: new Date(nowMs).toISOString(),
    updatedAt: new Date(nowMs).toISOString(),
  });
  persistStateToDisk();

  recordSpeechAudit({
    userId,
    action: "speech.credentials.rotate",
    status: "completed",
    metadata: {
      keyVersion: nextVersion,
      maskedKey: nextEnvelope.maskedValue,
      gracePeriodSeconds: Math.round(graceMs / 1000),
      revokePreviousImmediately: Boolean(input.revokePreviousImmediately),
    },
  });

  return getSpeechCredentialMetadata(userId);
}

export function deleteVoiceStudioCredentials(userId: string): void {
  loadStateFromDisk();
  credentialStore.delete(userId);
  persistStateToDisk();
  recordSpeechAudit({
    userId,
    action: "speech.credentials.delete",
    status: "completed",
    metadata: {},
  });
}

export function resolveVoiceStudioConnection(
  userId: string,
): VoiceStudioConnectionConfig {
  loadStateFromDisk();
  const stored = credentialStore.get(userId);
  if (stored) {
    const primary = decryptSpeechSecret(userId, stored.current);
    if (!primary) {
      throw new SpeechGatewayError(
        500,
        "SPEECH_CREDENTIAL_DECRYPT_FAILED",
        "Stored VoiceStudio credential could not be decrypted; rotate or re-enter your gateway token.",
      );
    }
    let secondary: string | null = null;
    if (stored.previous && Date.parse(stored.previous.expiresAt) > Date.now()) {
      secondary = decryptSpeechSecret(userId, stored.previous.envelope);
    }
    return {
      baseUrl: stored.baseUrl,
      apiKey: primary,
      secondaryApiKey: secondary,
      source: "user_vault",
    };
  }

  const envUrl = process.env.VOICESTUDIO_BASE_URL?.trim();
  if (envUrl) {
    validateVoiceStudioBaseUrl(envUrl);
    const envKey =
      process.env.VOICESTUDIO_API_KEY?.trim() ||
      process.env.VOICESTUDIO_ADMIN_KEY?.trim() ||
      null;
    const secondaryEnvKey =
      process.env.VOICESTUDIO_PREVIOUS_API_KEY?.trim() || null;
    if (envKey) registerActiveSecret(envKey);
    if (secondaryEnvKey) registerActiveSecret(secondaryEnvKey);
    return {
      baseUrl: envUrl,
      apiKey: envKey,
      secondaryApiKey: secondaryEnvKey,
      source: "server_env",
    };
  }

  throw new SpeechGatewayError(
    503,
    "VOICESTUDIO_NOT_CONFIGURED",
    "VoiceStudio speech service is not connected. Configure VOICESTUDIO_BASE_URL or connect a private VoiceStudio gateway in Settings -> Voice & Speech.",
  );
}

function assertVoiceOwnership(userId: string, voiceId: string): void {
  // Check if voiceId references a user-cloned profile
  const matching = Array.from(clonedProfileStore.values()).find(
    (p) =>
      p.profileId === voiceId ||
      p.upstreamVoiceId === voiceId,
  );
  if (matching) {
    if (matching.deletedAt) {
      throw new SpeechGatewayError(
        410,
        "VOICE_REVOKED",
        "This cloned voice profile has been deleted or revoked.",
      );
    }
    if (matching.ownerId !== userId) {
      throw new SpeechGatewayError(
        403,
        "VOICE_FORBIDDEN",
        "You do not have permission to use another user's cloned voice profile.",
      );
    }
  }
}

function hasValidAudioHeader(buf: Buffer): boolean {
  if (buf.length < 16) return false;
  // WAV: RIFF....WAVE
  if (
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WAVE"
  ) {
    return true;
  }
  // MP3: ID3 or MPEG frame sync 0xFF 0xFB/F3/F2
  if (
    buf.subarray(0, 3).toString("ascii") === "ID3" ||
    (buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0)
  ) {
    return true;
  }
  // Ogg / Opus: OggS
  if (buf.subarray(0, 4).toString("ascii") === "OggS") return true;
  // WebM / Matroska: 0x1A 0x45 0xDF 0xA3
  if (
    buf[0] === 0x1a &&
    buf[1] === 0x45 &&
    buf[2] === 0xdf &&
    buf[3] === 0xa3
  ) {
    return true;
  }
  // FLAC: fLaC
  if (buf.subarray(0, 4).toString("ascii") === "fLaC") return true;
  return false;
}

export async function createClonedVoiceProfile(
  userId: string,
  input: {
    voiceName: string;
    language?: SpeechLanguageId;
    engine?: SpeechEngineId;
    audioBase64: string;
    mimeType?: string;
    referenceDurationSec?: number;
    referenceTranscript?: string;
    consentAccepted?: boolean;
    ownerAttestationName?: string;
    consentStatement?: string;
    confirmationPhrase?: string;
    consentTimestamp?: string;
  },
): Promise<UserClonedVoiceProfile> {
  loadStateFromDisk();

  const voiceName = (input.voiceName ?? "").trim();
  if (!voiceName || voiceName.length > 80) {
    throw new SpeechGatewayError(
      400,
      "INVALID_VOICE_NAME",
      "Provide a voice name between 1 and 80 characters.",
    );
  }

  // Strict explicit consent gate FIRST (upload alone is NEVER consent)
  const attestation = (input.ownerAttestationName ?? "").trim();
  const statement = (input.consentStatement ?? "").trim();
  const phrase = (input.confirmationPhrase ?? "").trim();
  const consentTs = input.consentTimestamp?.trim() || "";
  const parsedTs = consentTs ? Date.parse(consentTs) : NaN;

  if (
    input.consentAccepted !== true ||
    attestation.length < 2 ||
    statement.length < 12 ||
    phrase.toLowerCase() !== REQUIRED_CONSENT_PHRASE.toLowerCase() ||
    !Number.isFinite(parsedTs)
  ) {
    recordSpeechAudit({
      userId,
      action: "speech.clone.consent_denied",
      status: "denied",
      metadata: {
        consentAccepted: Boolean(input.consentAccepted),
        hasAttestation: attestation.length >= 2,
        phraseMatched:
          phrase.toLowerCase() === REQUIRED_CONSENT_PHRASE.toLowerCase(),
      },
    });
    throw new SpeechGatewayError(
      403,
      "CONSENT_REQUIRED",
      `Explicit speaker consent is required before voice cloning. Confirmation phrase required: "${REQUIRED_CONSENT_PHRASE}".`,
    );
  }

  // Anti-impersonation check on voice name & consent statement
  if (
    BLOCKED_IMPERSONATION_RE.test(voiceName) ||
    BLOCKED_IMPERSONATION_RE.test(statement)
  ) {
    recordSpeechAudit({
      userId,
      action: "speech.clone.consent_denied",
      status: "denied",
      metadata: { reason: "impersonation_guardrail" },
    });
    throw new SpeechGatewayError(
      403,
      "CONSENT_IMPERSONATION_BLOCKED",
      "Voice cloning is restricted to your own voice or explicitly authorized speakers; celebrity or unauthorized impersonation is blocked.",
    );
  }

  const rawB64 = (input.audioBase64 ?? "")
    .trim()
    .replace(/^data:audio\/[a-z0-9.+-]+;base64,/i, "");
  if (!rawB64) {
    throw new SpeechGatewayError(
      400,
      "MISSING_REFERENCE_AUDIO",
      "Reference audio sample is required for voice cloning.",
    );
  }
  const audioBuffer = Buffer.from(rawB64, "base64");
  if (audioBuffer.length === 0) {
    throw new SpeechGatewayError(
      400,
      "INVALID_REFERENCE_AUDIO",
      "Reference audio could not be decoded.",
    );
  }
  if (audioBuffer.length > MAX_CLONE_AUDIO_BYTES) {
    throw new SpeechGatewayError(
      413,
      "PAYLOAD_TOO_LARGE",
      `Reference audio exceeds maximum ${MAX_CLONE_AUDIO_BYTES / (1024 * 1024)} MB limit.`,
    );
  }
  if (!hasValidAudioHeader(audioBuffer)) {
    throw new SpeechGatewayError(
      400,
      "INVALID_AUDIO_FORMAT",
      "Reference audio must be a valid WAV, MP3, OGG/Opus, WebM, or FLAC recording.",
    );
  }

  const durationSec = Number(input.referenceDurationSec ?? 5);
  if (!Number.isFinite(durationSec) || durationSec < 3 || durationSec > 60) {
    throw new SpeechGatewayError(
      400,
      "INVALID_REFERENCE_DURATION",
      "Reference voice sample duration must be between 3 and 60 seconds.",
    );
  }

  const profileId = `clone-${userId.slice(0, 8)}-${crypto.randomUUID().slice(0, 12)}`;
  const language: SpeechLanguageId =
    input.language && ALLOWED_LANGUAGES.includes(input.language)
      ? input.language
      : "auto";
  const engine: SpeechEngineId =
    input.engine && ALLOWED_ENGINES.includes(input.engine)
      ? input.engine
      : "omnivoice";
  const mimeType = (input.mimeType ?? "audio/wav").slice(0, 64);

  let upstreamVoiceId: string | null = null;
  const conn = resolveVoiceStudioConnection(userId);
  const reg = await registerUpstreamClonedVoice(conn, {
    profileId,
    voiceName,
    audioBuffer,
    mimeType,
    language,
    referenceTranscript: input.referenceTranscript,
  });
  upstreamVoiceId = reg.upstreamVoiceId;

  const nowIso = new Date().toISOString();
  const profile: UserClonedVoiceProfile = {
    profileId,
    ownerId: userId,
    voiceName,
    upstreamVoiceId,
    engine,
    language,
    referenceDurationSec: durationSec,
    referenceByteLength: audioBuffer.length,
    referenceMimeType: mimeType,
    consent: {
      consentId: `consent-${crypto.randomUUID().slice(0, 12)}`,
      ownerId: userId,
      profileId,
      voiceName,
      ownerAttestationName: attestation.slice(0, 120),
      consentAccepted: true,
      consentStatement: statement.slice(0, 500),
      confirmationPhrase: REQUIRED_CONSENT_PHRASE,
      consentTimestamp: new Date(parsedTs).toISOString(),
      scope: "personal_eren_tts",
      revokedAt: null,
    },
    createdAt: nowIso,
    deletedAt: null,
  };

  clonedProfileStore.set(profileId, profile);
  persistStateToDisk();

  recordSpeechAudit({
    userId,
    action: "speech.clone.create",
    status: "completed",
    metadata: {
      profileId,
      consentId: profile.consent.consentId,
      language,
      durationSec,
      bytes: audioBuffer.length,
    },
  });

  return profile;
}

export function listUserClonedVoiceProfiles(
  userId: string,
): UserClonedVoiceProfile[] {
  loadStateFromDisk();
  return Array.from(clonedProfileStore.values()).filter(
    (p) => p.ownerId === userId && !p.deletedAt,
  );
}

export async function revokeAndDeleteClonedVoiceProfile(
  userId: string,
  profileId: string,
): Promise<void> {
  loadStateFromDisk();
  const profile = clonedProfileStore.get(profileId);
  if (!profile) {
    throw new SpeechGatewayError(404, "VOICE_NOT_FOUND", "Voice profile not found.");
  }
  if (profile.ownerId !== userId) {
    throw new SpeechGatewayError(
      403,
      "VOICE_FORBIDDEN",
      "You cannot revoke or delete another user's cloned voice.",
    );
  }

  const nowIso = new Date().toISOString();
  profile.consent.revokedAt = nowIso;
  profile.deletedAt = nowIso;

  // Purge any ephemeral TTS artifacts created with this profile
  for (const [artifactId, artifact] of artifactStore.entries()) {
    if (
      artifact.ownerId === userId &&
      (artifact.voiceId === profile.profileId ||
        artifact.voiceId === profile.upstreamVoiceId)
    ) {
      artifactStore.delete(artifactId);
    }
  }

  // Reset user default voice if pointing to deleted clone
  const settings = getUserSpeechSettings(userId);
  if (
    settings.voiceId === profile.profileId ||
    settings.voiceId === profile.upstreamVoiceId
  ) {
    userSettingsStore.set(userId, {
      ...settings,
      voiceId: "eren-hindi-hi-default",
      updatedAt: nowIso,
    });
  }

  if (profile.upstreamVoiceId) {
    try {
      const conn = resolveVoiceStudioConnection(userId);
      await deleteUpstreamClonedVoice(conn, profile.upstreamVoiceId);
    } catch {
      // Deletion locally still succeeds immediately even if upstream node is temporarily offline
    }
  }

  clonedProfileStore.delete(profileId);
  persistStateToDisk();

  recordSpeechAudit({
    userId,
    action: "speech.clone.revoke",
    status: "completed",
    metadata: { profileId, consentId: profile.consent.consentId },
  });
}

export async function listVoicesForUser(
  userId: string,
  signal?: AbortSignal,
): Promise<{
  voices: SpeechVoiceOption[];
  upstreamConnected: boolean;
  upstreamError: string | null;
}> {
  loadStateFromDisk();
  const userClones: SpeechVoiceOption[] = listUserClonedVoiceProfiles(userId).map(
    (p) => ({
      id: p.profileId,
      name: `${p.voiceName} (Your Verified Clone)`,
      engine: p.engine,
      languages: [p.language === "auto" ? "hi" : p.language, "en"],
      source: "user_clone",
      ownerId: userId,
      consentVerified: true,
      styleSupported: true,
    }),
  );

  let upstreamVoices: SpeechVoiceOption[] = [];
  let upstreamConnected = false;
  let upstreamError: string | null = null;

  try {
    const conn = resolveVoiceStudioConnection(userId);
    upstreamVoices = await listUpstreamVoiceStudioVoices(conn, signal);
    upstreamConnected = true;
  } catch (err) {
    upstreamError =
      err instanceof Error ? redactSecrets(err.message) : "VoiceStudio unavailable.";
  }

  const seen = new Set<string>();
  const merged: SpeechVoiceOption[] = [];
  for (const voice of [...userClones, ...upstreamVoices, ...SYSTEM_BASE_VOICES]) {
    if (!seen.has(voice.id)) {
      seen.add(voice.id);
      merged.push(voice);
    }
  }

  return {
    voices: merged,
    upstreamConnected,
    upstreamError,
  };
}

function storeEphemeralArtifact(input: {
  ownerId: string;
  voiceId: string;
  mimeType: string;
  format: SpeechAudioFormat;
  audio: Buffer;
}): { artifactId: string; expiresAt: string } {
  purgeExpiredArtifacts();

  // Evict oldest artifacts if cache budget exceeded
  let totalBytes = 0;
  for (const item of artifactStore.values()) {
    totalBytes += item.audio.length;
  }
  if (totalBytes + input.audio.length > MAX_ARTIFACT_CACHE_BYTES) {
    const sorted = Array.from(artifactStore.values()).sort(
      (a, b) => a.createdAtMs - b.createdAtMs,
    );
    for (const oldest of sorted) {
      artifactStore.delete(oldest.artifactId);
      totalBytes -= oldest.audio.length;
      if (totalBytes + input.audio.length <= MAX_ARTIFACT_CACHE_BYTES) break;
    }
  }

  const now = Date.now();
  const expiresAtMs = now + SPEECH_ARTIFACT_TTL_MS;
  const artifactId = `tts-${crypto.randomUUID().slice(0, 16)}`;
  artifactStore.set(artifactId, {
    artifactId,
    ownerId: input.ownerId,
    voiceId: input.voiceId,
    mimeType: input.mimeType,
    format: input.format,
    audio: input.audio,
    createdAtMs: now,
    expiresAtMs,
  });

  return {
    artifactId,
    expiresAt: new Date(expiresAtMs).toISOString(),
  };
}

export function getEphemeralArtifactForUser(
  userId: string,
  artifactId: string,
): StoredArtifact {
  purgeExpiredArtifacts();
  const item = artifactStore.get(artifactId);
  if (!item) {
    throw new SpeechGatewayError(
      404,
      "ARTIFACT_EXPIRED_OR_NOT_FOUND",
      "Speech audio artifact expired or was not found.",
    );
  }
  if (item.ownerId !== userId) {
    throw new SpeechGatewayError(
      403,
      "ARTIFACT_FORBIDDEN",
      "You do not have permission to access another user's audio artifact.",
    );
  }
  return item;
}

export function purgeExpiredArtifacts(nowMs = Date.now()): number {
  let removed = 0;
  for (const [id, item] of artifactStore.entries()) {
    if (item.expiresAtMs <= nowMs) {
      artifactStore.delete(id);
      removed += 1;
    }
  }
  return removed;
}

export async function streamSpeechForUser(input: {
  userId: string;
  text: string;
  requestId?: string;
  overrideVoiceId?: string;
  overrideEngine?: SpeechEngineId;
  overrideLanguage?: SpeechLanguageId;
  overrideSpeed?: number;
  overrideStyle?: SpeechStyleId;
  overrideFormat?: SpeechAudioFormat;
  signal: AbortSignal;
  onEvent: (event: SpeechStreamEvent) => void;
}): Promise<void> {
  const rawText = typeof input.text === "string" ? input.text.trim() : "";
  if (!rawText) {
    throw new SpeechGatewayError(400, "EMPTY_TEXT", "No speakable text provided.");
  }
  if (rawText.length > MAX_SPEECH_INPUT_CHARS) {
    throw new SpeechGatewayError(
      413,
      "PAYLOAD_TOO_LARGE",
      `Speech input exceeds max limit of ${MAX_SPEECH_INPUT_CHARS} characters.`,
    );
  }

  const settings = getUserSpeechSettings(input.userId);
  const voiceId = (input.overrideVoiceId ?? settings.voiceId).trim();
  const engine = input.overrideEngine ?? settings.engine;
  const language = input.overrideLanguage ?? settings.language;
  const speed = input.overrideSpeed ?? settings.speed;
  const style = input.overrideStyle ?? settings.style;
  const format = input.overrideFormat ?? settings.format;

  assertVoiceOwnership(input.userId, voiceId);
  // Resolve user cloned upstream ID if applicable
  const cloned = clonedProfileStore.get(voiceId);
  const upstreamVoiceId = cloned?.upstreamVoiceId ?? voiceId;

  const conn = resolveVoiceStudioConnection(input.userId);
  const chunks = splitSentenceAwareChunks(rawText, {
    preferredLanguage: language,
  });
  if (chunks.length === 0) {
    throw new SpeechGatewayError(
      400,
      "NO_SPEAKABLE_CONTENT",
      "Message contains no speakable text after formatting.",
    );
  }

  const requestId = input.requestId ?? `req-${crypto.randomUUID().slice(0, 12)}`;
  const overallLang = detectLanguageProfile(rawText).language;
  const startedAt = performance.now();
  let ttfaMs: number | null = null;
  let chunksDelivered = 0;

  recordSpeechAudit({
    userId: input.userId,
    action: "speech.stream.start",
    status: "allowed",
    metadata: {
      requestId,
      chars: rawText.length,
      totalChunks: chunks.length,
      engine,
      voiceId,
      language: language === "auto" ? overallLang : language,
      speed,
      format,
    },
  });

  input.onEvent({
    type: "meta",
    requestId,
    totalChunks: chunks.length,
    engine,
    voiceId,
    language,
    detectedLanguage: language === "auto" ? overallLang : language,
    speed,
    style,
    format,
    createdAt: new Date().toISOString(),
  });

  for (const chunk of chunks) {
    if (input.signal.aborted) {
      recordSpeechAudit({
        userId: input.userId,
        action: "speech.stream.aborted",
        status: "aborted",
        metadata: {
          requestId,
          chunksDelivered,
          totalChunks: chunks.length,
        },
      });
      input.onEvent({
        type: "done",
        requestId,
        chunksDelivered,
        totalChunks: chunks.length,
        ttfaMs,
        totalDurationMs: Math.round(performance.now() - startedAt),
        aborted: true,
      });
      return;
    }

    try {
      const synth = await synthesizeVoiceStudioChunk(conn, {
        text: chunk.normalizedText,
        engine,
        voiceId: upstreamVoiceId,
        language: language === "auto" ? chunk.detectedLanguage : language,
        speed,
        style,
        format,
        signal: input.signal,
      });

      if (input.signal.aborted) {
        recordSpeechAudit({
          userId: input.userId,
          action: "speech.stream.aborted",
          status: "aborted",
          metadata: {
            requestId,
            chunksDelivered,
            totalChunks: chunks.length,
          },
        });
        input.onEvent({
          type: "done",
          requestId,
          chunksDelivered,
          totalChunks: chunks.length,
          ttfaMs,
          totalDurationMs: Math.round(performance.now() - startedAt),
          aborted: true,
        });
        return;
      }

      if (ttfaMs === null) {
        ttfaMs = Math.round(performance.now() - startedAt);
      }

      const stored = storeEphemeralArtifact({
        ownerId: input.userId,
        voiceId,
        mimeType: synth.mimeType,
        format,
        audio: synth.audio,
      });

      chunksDelivered += 1;
      input.onEvent({
        type: "chunk",
        requestId,
        index: chunk.index,
        total: chunk.total,
        paragraphIndex: chunk.paragraphIndex,
        text: chunk.rawText,
        normalizedText: chunk.normalizedText,
        detectedLanguage: chunk.detectedLanguage,
        engine,
        voiceId,
        speed,
        style,
        format,
        mimeType: synth.mimeType,
        artifactId: stored.artifactId,
        artifactExpiresAt: stored.expiresAt,
        audioBase64: synth.audio.toString("base64"),
        generationMs: synth.generationMs,
        audioBytes: synth.audio.length,
      });
    } catch (err) {
      if (input.signal.aborted || (err instanceof SpeechGatewayError && err.code === "SPEECH_ABORTED")) {
        recordSpeechAudit({
          userId: input.userId,
          action: "speech.stream.aborted",
          status: "aborted",
          metadata: {
            requestId,
            chunksDelivered,
            totalChunks: chunks.length,
          },
        });
        input.onEvent({
          type: "done",
          requestId,
          chunksDelivered,
          totalChunks: chunks.length,
          ttfaMs,
          totalDurationMs: Math.round(performance.now() - startedAt),
          aborted: true,
        });
        return;
      }

      const code = err instanceof SpeechGatewayError ? err.code : "CHUNK_SYNTHESIS_FAILED";
      const message =
        err instanceof Error ? redactSecrets(err.message) : "Audio generation failed.";
      const fatal =
        code === "VOICESTUDIO_NOT_CONFIGURED" ||
        code === "VOICESTUDIO_UNREACHABLE" ||
        code === "VOICE_FORBIDDEN" ||
        code === "VOICE_REVOKED";

      input.onEvent({
        type: fatal ? "error" : "chunk_error",
        requestId,
        index: chunk.index,
        code,
        message,
        recoverable: !fatal,
      });

      if (fatal) {
        recordSpeechAudit({
          userId: input.userId,
          action: "speech.stream.error",
          status: "failed",
          metadata: { requestId, code, chunksDelivered },
        });
        input.onEvent({
          type: "done",
          requestId,
          chunksDelivered,
          totalChunks: chunks.length,
          ttfaMs,
          totalDurationMs: Math.round(performance.now() - startedAt),
          aborted: false,
        });
        return;
      }
    }
  }

  const totalDurationMs = Math.round(performance.now() - startedAt);
  recordSpeechAudit({
    userId: input.userId,
    action: "speech.stream.complete",
    status: "completed",
    metadata: {
      requestId,
      chunksDelivered,
      totalChunks: chunks.length,
      ttfaMs,
      totalDurationMs,
    },
  });

  input.onEvent({
    type: "done",
    requestId,
    chunksDelivered,
    totalChunks: chunks.length,
    ttfaMs,
    totalDurationMs,
    aborted: false,
  });
}

export function resetSpeechGatewayForTests(): void {
  userSettingsStore.clear();
  credentialStore.clear();
  clonedProfileStore.clear();
  artifactStore.clear();
  auditStore.clear();
  speechRateBuckets.clear();
  ephemeralFallbackKey = null;
}

export function getSpeechGatewayInternalSnapshotForTests() {
  return {
    artifactCount: artifactStore.size,
    profileCount: clonedProfileStore.size,
    credentialCount: credentialStore.size,
  };
}

export { REQUIRED_CONSENT_PHRASE };
