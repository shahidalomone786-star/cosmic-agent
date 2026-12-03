import { AsyncLocalStorage } from "node:async_hooks";

export const REDACTED_SECRET_REPLACEMENT = "[REDACTED_SECRET]";

const REDACT_STATE_SYMBOL = Symbol.for("cosmic.redactSecrets.state");
interface RedactSecretsState {
  requestSecretStorage: AsyncLocalStorage<Set<string>>;
  globalActiveSecrets: Set<string>;
}
const g = globalThis as unknown as Record<symbol, RedactSecretsState | undefined>;
const state: RedactSecretsState =
  g[REDACT_STATE_SYMBOL] ??
  (g[REDACT_STATE_SYMBOL] = {
    requestSecretStorage: new AsyncLocalStorage<Set<string>>(),
    globalActiveSecrets: new Set<string>(),
  });
const requestSecretStorage = state.requestSecretStorage;
const globalActiveSecrets = state.globalActiveSecrets;

function normalizeSecretVariants(raw: string): string[] {
  const variants: string[] = [];
  if (!raw || typeof raw !== "string") return variants;
  if (raw.length >= 6) {
    variants.push(raw);
  }
  const trimmed = raw.trim();
  if (trimmed.length >= 6 && trimmed !== raw) {
    variants.push(trimmed);
  }
  if (trimmed.length >= 8) {
    try {
      const encoded = encodeURIComponent(trimmed);
      if (encoded !== trimmed && encoded.length >= 8) {
        variants.push(encoded);
      }
    } catch {
      // ignore invalid encoding
    }
    const b64 = Buffer.from(trimmed, "utf8").toString("base64");
    if (b64.length >= 12) {
      variants.push(b64);
    }
  }
  return variants;
}

/**
 * Runs `fn` with an isolated per-request set of plaintext secrets that
 * `redactSecrets()` will always mask anywhere in the async call tree.
 */
export function runWithRedactedSecrets<T>(
  secrets: Iterable<string>,
  fn: () => T,
): T {
  const parent = requestSecretStorage.getStore();
  const merged = new Set<string>(parent ?? []);
  for (const s of secrets) {
    for (const variant of normalizeSecretVariants(s)) {
      merged.add(variant);
    }
  }
  return requestSecretStorage.run(merged, fn);
}

/**
 * Adds a secret to the current async request's redaction context (if active).
 */
export function registerRequestSecret(secret: string | undefined | null): void {
  if (!secret) return;
  const store = requestSecretStorage.getStore();
  if (!store) return;
  for (const variant of normalizeSecretVariants(secret)) {
    store.add(variant);
  }
}

/**
 * Registers a process-wide known secret (e.g. a leased platform key or decrypted
 * vault key currently in flight) so background SSE/loggers also scrub it.
 * Bounded so long-running processes do not leak memory.
 */
export function registerActiveSecret(secret: string | undefined | null): void {
  if (!secret) return;
  registerRequestSecret(secret);
  if (globalActiveSecrets.size > 2000) {
    globalActiveSecrets.clear();
  }
  for (const variant of normalizeSecretVariants(secret)) {
    globalActiveSecrets.add(variant);
  }
}

export function getActiveRedactionSecrets(extraSecrets?: Iterable<string>): string[] {
  const collected = new Set<string>(globalActiveSecrets);
  const requestStore = requestSecretStorage.getStore();
  if (requestStore) {
    for (const s of requestStore) collected.add(s);
  }
  if (extraSecrets) {
    for (const s of extraSecrets) {
      for (const variant of normalizeSecretVariants(s)) {
        collected.add(variant);
      }
    }
  }
  return Array.from(collected).sort((a, b) => b.length - a.length);
}

const KNOWN_KEY_PATTERNS: Array<[RegExp, string]> = [
  // Google / Gemini API keys
  [/\bAIza[0-9A-Za-z_-]{16,200}\b/g, REDACTED_SECRET_REPLACEMENT],
  [/\bAQ\.[0-9A-Za-z_-]{16,200}\b/g, REDACTED_SECRET_REPLACEMENT],
  // Groq API keys
  [/\bgsk_[0-9A-Za-z_-]{16,200}\b/g, REDACTED_SECRET_REPLACEMENT],
  // NVIDIA NIM API keys
  [/\bnvapi-[0-9A-Za-z_-]{16,250}\b/g, REDACTED_SECRET_REPLACEMENT],
  // OpenAI / Anthropic / generic sk- keys
  [/\bsk-(?:proj-|svcacct-|admin-|ant-api\d+-|ant-admin\d+-|ant-|live-|test-)?[0-9A-Za-z_.-]{16,300}\b/g, REDACTED_SECRET_REPLACEMENT],
  // GitHub tokens
  [/\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[0-9A-Za-z_]{16,200}\b/g, REDACTED_SECRET_REPLACEMENT],
  // URL query parameter keys (?key=... or &key=...)
  [/([?&](?:api_?key|key|access_token|token)=)[^&\s"'<>]+/gi, `$1${REDACTED_SECRET_REPLACEMENT}`],
  // Header-style x-goog-api-key and x-api-key assignments
  [/((?:x-goog-api-key|x-api-key)["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, `$1${REDACTED_SECRET_REPLACEMENT}`],
  // Authorization Bearer tokens
  [/(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, `$1${REDACTED_SECRET_REPLACEMENT}`],
  // PEM private key blocks
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, REDACTED_SECRET_REPLACEMENT],
  // Key/value text assignments like apiKey=... / GEMINI_API_KEY=...
  [/(\b(?:GEMINI_API_KEY(?:_\d+)?|GROQ_API_KEY(?:_\d+)?|GROQ_API_KEYS|NVIDIA_API_KEY(?:_\d+)?|NVIDIA_NIM_API_KEY|OPENAI_API_KEY(?:_\d+)?|OPENAI_API_KEYS|ANTHROPIC_API_KEY(?:_\d+)?|ANTHROPIC_API_KEYS|KEY_VAULT_MASTER_KEY|SESSION_SECRET|api_?key|ciphertext|master_?key)["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, `$1${REDACTED_SECRET_REPLACEMENT}`],
];

/**
 * Redacts known API key/token patterns as well as exact matches of any
 * registered owner keys / runtime secrets.
 */
export function redactSecrets(
  input: string,
  extraSecrets?: Iterable<string>,
): string {
  if (!input || typeof input !== "string") return input;
  let out = input;

  const exactSecrets = getActiveRedactionSecrets(extraSecrets);
  for (const secret of exactSecrets) {
    if (!secret || secret.length < 6) continue;
    if (out.includes(secret)) {
      out = out.split(secret).join(REDACTED_SECRET_REPLACEMENT);
    }
  }

  for (const [pattern, replacement] of KNOWN_KEY_PATTERNS) {
    pattern.lastIndex = 0;
    out = out.replace(pattern, replacement);
  }

  return out;
}

const SENSITIVE_FIELD_NAME_RE =
  /^(?:api[_-]?key|secret|password|passwd|credential|authorization|cookie|set-cookie|x-goog-api-key|x-api-key|ciphertext|raw[_-]?key|plaintext|master[_-]?key|session[_-]?cookie)$/i;

/**
 * Recursively clones and redacts strings and sensitive fields in structured
 * payloads (logs, SSE events, error JSON, audit metadata, tool outputs, traces).
 */
export function redactSecretsInObject<T>(
  value: T,
  extraSecrets?: Iterable<string>,
  depth = 0,
  seen?: WeakSet<object>,
): T {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    return redactSecrets(value, extraSecrets) as unknown as T;
  }
  if (typeof value !== "object") {
    return value;
  }
  if (depth > 10) {
    return "[TRUNCATED]" as unknown as T;
  }

  const visited = seen ?? new WeakSet<object>();
  if (visited.has(value as object)) {
    return "[CIRCULAR]" as unknown as T;
  }
  visited.add(value as object);

  try {
    if (value instanceof Error) {
      return {
        name: value.name,
        message: redactSecrets(value.message, extraSecrets),
        stack: value.stack ? redactSecrets(value.stack, extraSecrets) : undefined,
      } as unknown as T;
    }
    if (value instanceof Date) {
      return value;
    }
    if (Array.isArray(value)) {
      return value.map((item) =>
        redactSecretsInObject(item, extraSecrets, depth + 1, visited),
      ) as unknown as T;
    }

    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_FIELD_NAME_RE.test(key)) {
        out[key] = REDACTED_SECRET_REPLACEMENT;
      } else {
        out[key] = redactSecretsInObject(entry, extraSecrets, depth + 1, visited);
      }
    }
    return out as T;
  } finally {
    visited.delete(value as object);
  }
}
