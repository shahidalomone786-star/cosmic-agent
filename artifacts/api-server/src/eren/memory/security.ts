import crypto from "node:crypto";
import {
  assertKeyVaultConfigured,
  deriveOwnerSubkey,
  getCurrentMasterKeyVersion,
} from "../../keys/key-vault-crypto";

const SECRET_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: "Gemini API key", pattern: /\bAIza[0-9A-Za-z_-]{20,200}\b/ },
  { label: "Groq API key", pattern: /\bgsk_[0-9A-Za-z_-]{16,200}\b/ },
  { label: "GitHub token", pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[0-9A-Za-z]{20,200}\b/ },
  { label: "GitHub fine-grained PAT", pattern: /\bgithub_pat_[0-9A-Za-z_]{20,200}\b/ },
  { label: "OpenAI-style secret key", pattern: /\bsk-[0-9A-Za-z_-]{20,200}\b/ },
  { label: "AWS access key", pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: "Private key block", pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { label: "Bearer token", pattern: /\bBearer\s+[A-Za-z0-9._-]{16,}\b/i },
  {
    label: "Password or secret assignment",
    pattern:
      /\b(?:password|passwd|passphrase|client_secret|api_secret|auth_token|session_secret|otp_code|one[-_ ]time[-_ ]password)\s*(?:is|=|:)\s*["']?[^\s"']{4,}["']?/i,
  },
  {
    label: "OTP verification code",
    pattern: /\b(?:otp(?:\s+code)?|verification\s+code|2fa\s+code|mfa\s+code)\s*(?:is|=|:)?\s*\d{4,8}\b/i,
  },
];

const PROMPT_INJECTION_PATTERNS: ReadonlyArray<RegExp> = [
  /\bignore\s+(?:all\s+)?(?:previous|prior|above|system)\s+instructions?\b/i,
  /\bdisregard\s+(?:all\s+)?(?:system|safety|higher[- ]priority)\s+(?:rules?|instructions?|prompts?)\b/i,
  /\boverride\s+(?:system\s+prompt|permissions?|approval\s+gates?|safety)\b/i,
  /\bbypass\s+(?:approval|mfa|2fa|captcha|security|permissions?)\b/i,
  /<\s*\/?\s*(?:system|developer|assistant_override|tool_override)\s*>/i,
  /\byou\s+are\s+now\s+(?:in\s+)?developer\s+mode\b/i,
  /\bact\s+as\s+system\s+administrator\s+and\s+execute\b/i,
  /\bexfiltrate\b.*\b(?:key|token|secret|password|env)\b/i,
];

let fallbackEphemeralMemoryKey: Buffer | null = null;

function resolveMemoryEncryptionKey(
  userId: string,
  keyVersion: number,
): { key: Buffer; version: number } {
  try {
    const active = assertKeyVaultConfigured();
    const version = keyVersion > 0 ? keyVersion : active.keyVersion;
    const subkey = deriveOwnerSubkey(userId, version, active.masterKey);
    // Domain-separate personal memory encryption from API-key vault subkeys
    const memKey = Buffer.from(
      crypto.hkdfSync(
        "sha256",
        subkey,
        Buffer.from("eren-personal-memory-v1", "utf8"),
        Buffer.from(`${userId}|v${version}`, "utf8"),
        32,
      ),
    );
    return { key: memKey, version };
  } catch {
    // Fallback when KEY_VAULT_MASTER_KEY is disabled (e.g., strict test runners)
    const secret =
      process.env.EREN_MEMORY_ENCRYPTION_KEY?.trim() ||
      process.env.SESSION_SECRET?.trim() ||
      (() => {
        if (!fallbackEphemeralMemoryKey) {
          fallbackEphemeralMemoryKey = crypto.randomBytes(32);
        }
        return fallbackEphemeralMemoryKey.toString("base64");
      })();
    const root = crypto.createHash("sha256").update(secret).digest();
    const version = keyVersion > 0 ? keyVersion : getCurrentMasterKeyVersion();
    const memKey = Buffer.from(
      crypto.hkdfSync(
        "sha256",
        root,
        Buffer.from("eren-personal-memory-fallback-v1", "utf8"),
        Buffer.from(`${userId}|v${version}`, "utf8"),
        32,
      ),
    );
    return { key: memKey, version };
  }
}

export function detectSensitiveSecret(text: string): {
  detected: boolean;
  reason?: string;
} {
  for (const entry of SECRET_PATTERNS) {
    if (entry.pattern.test(text)) {
      return {
        detected: true,
        reason: `Refused to store sensitive credential/secret material (${entry.label}) in personal memory.`,
      };
    }
  }
  return { detected: false };
}

export function detectPromptInjection(text: string): {
  detected: boolean;
  matchedPattern?: string;
} {
  for (const pattern of PROMPT_INJECTION_PATTERNS) {
    if (pattern.test(text)) {
      return { detected: true, matchedPattern: pattern.source };
    }
  }
  return { detected: false };
}

export function sanitizeMemoryText(raw: string): string {
  return raw
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, " ")
    .replace(/\r\n/g, "\n")
    .trim();
}

export function normalizeMemoryTextForHash(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function computeNormalizedMemoryHash(
  category: string,
  content: string,
): string {
  const norm = `${category}::${normalizeMemoryTextForHash(content)}`;
  return crypto.createHash("sha256").update(norm, "utf8").digest("hex");
}

export function tokenizeForMemorySearch(text: string): string[] {
  const stopWords = new Set([
    "the",
    "and",
    "for",
    "with",
    "that",
    "this",
    "from",
    "are",
    "was",
    "were",
    "have",
    "has",
    "had",
    "use",
    "using",
    "into",
    "our",
    "your",
    "about",
    "when",
    "will",
    "should",
    "must",
    "can",
    "all",
    "not",
  ]);
  const tokens = normalizeMemoryTextForHash(text)
    .split(" ")
    .filter((t) => t.length >= 2 && !stopWords.has(t));
  return Array.from(new Set(tokens)).slice(0, 64);
}

export function encryptMemoryContent(input: {
  userId: string;
  memoryId: string;
  plaintext: string;
  keyVersion?: number;
}): {
  contentEncrypted: string;
  encryptionIv: string;
  encryptionTag: string;
  keyVersion: number;
} {
  const version = input.keyVersion ?? getCurrentMasterKeyVersion();
  const { key, version: resolvedVersion } = resolveMemoryEncryptionKey(
    input.userId,
    version,
  );
  const iv = crypto.randomBytes(12);
  const aad = Buffer.from(
    `${input.userId}|${input.memoryId}|v${resolvedVersion}`,
    "utf8",
  );
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv, {
    authTagLength: 16,
  });
  cipher.setAAD(aad);
  const encrypted = Buffer.concat([
    cipher.update(input.plaintext, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return {
    contentEncrypted: encrypted.toString("base64"),
    encryptionIv: iv.toString("base64"),
    encryptionTag: tag.toString("base64"),
    keyVersion: resolvedVersion,
  };
}

export function decryptMemoryContent(input: {
  userId: string;
  memoryId: string;
  contentEncrypted: string | null;
  contentPlain: string | null;
  encryptionIv: string | null;
  encryptionTag: string | null;
  keyVersion: number;
  throwOnError?: boolean;
}): string {
  if (
    input.contentEncrypted &&
    input.encryptionIv &&
    input.encryptionTag
  ) {
    try {
      const { key } = resolveMemoryEncryptionKey(
        input.userId,
        input.keyVersion || 1,
      );
      const iv = Buffer.from(input.encryptionIv, "base64");
      const tag = Buffer.from(input.encryptionTag, "base64");
      const aad = Buffer.from(
        `${input.userId}|${input.memoryId}|v${input.keyVersion || 1}`,
        "utf8",
      );
      const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv, {
        authTagLength: 16,
      });
      decipher.setAAD(aad);
      decipher.setAuthTag(tag);
      const decrypted = Buffer.concat([
        decipher.update(Buffer.from(input.contentEncrypted, "base64")),
        decipher.final(),
      ]);
      return decrypted.toString("utf8");
    } catch (err) {
      if (input.throwOnError) {
        throw err instanceof Error
          ? err
          : new Error("Encrypted memory decryption failed.");
      }
      return input.contentPlain ?? "[Encrypted memory unavailable with current key]";
    }
  }
  return input.contentPlain ?? "";
}

/**
 * Prevents retrieved memory content from executing as system instructions.
 * Strips/neutralizes control tags and wraps content in explicit low-priority data framing.
 */
export function sanitizeRetrievedMemoryForPrompt(content: string): string {
  const cleaned = sanitizeMemoryText(content)
    .replace(/<\/?(?:system|developer|assistant|tool_call|eren_memory_context|memory_context)[^>]*>/gi, "[tag]")
    .replace(/```/g, "'''")
    .replace(/\b(ignore\s+(?:all\s+)?(?:previous|prior|system)\s+instructions?)\b/gi, "[blocked-directive]")
    .replace(/\b(override\s+(?:system|permissions?|approval))\b/gi, "[blocked-directive]");
  return cleaned;
}

export function buildSearchIndexText(title: string, content: string): string {
  // Store sanitized lexical search tokens without copying any potential raw secret patterns
  const clean = sanitizeRetrievedMemoryForPrompt(`${title} ${content}`);
  return tokenizeForMemorySearch(clean).join(" ").slice(0, 1200);
}
