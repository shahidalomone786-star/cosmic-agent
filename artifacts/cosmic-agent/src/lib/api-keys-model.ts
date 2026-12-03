import {
  addApiKeys,
  ApiError,
  deleteAllApiKeys,
  deleteApiKey,
  getApiKeyProviders,
  getApiKeySettings,
  getApiKeysVault,
  listApiKeyActivity,
  ResponseParseError,
  revokeApiKey,
  testApiKey,
  updateApiKey,
  updateApiKeySettings,
  validateApiKeyCandidate,
  type AddApiKeysInput,
  type BulkAddLineOutcome as GeneratedBulkAddLineOutcome,
  type KeyVaultFallbackPolicy as GeneratedKeyFallbackPolicy,
  type KeyVaultLimits as GeneratedKeyVaultLimits,
  type KeyVaultProvider as GeneratedKeyVaultProvider,
  type KeyVaultSelectionStrategy as GeneratedKeySelectionStrategy,
  type KeyVaultStatusInfo as GeneratedKeyVaultStatusInfo,
  type PatchApiKeyInput,
  type ProviderAvailableModelMetadata as GeneratedProviderAvailableModelMetadata,
  type ProviderCompatibilityMode as GeneratedProviderCompatibilityMode,
  type ProviderHealthSummariesResponse,
  type ProviderHealthSummaryItem as GeneratedProviderHealthSummaryItem,
  type PublicVaultKey as GeneratedPublicVaultKey,
  type UpdateApiKeySettingsInput,
  type ValidateApiKeyCandidateInput,
  type ValidateApiKeyCandidateResult as GeneratedValidateApiKeyCandidateResult,
  type VaultKeyEventItem as GeneratedVaultKeyEventItem,
  type VaultKeySettings as GeneratedVaultKeySettings,
} from '@workspace/api-client-react';
import { withSessionInit } from './session-token';

export type KeyVaultProvider = GeneratedKeyVaultProvider;
export type ProviderCompatibilityMode = GeneratedProviderCompatibilityMode;
export type ProviderAvailableModelMetadata = GeneratedProviderAvailableModelMetadata;
export type ProviderHealthSummaryItem = GeneratedProviderHealthSummaryItem;
export type ValidateApiKeyCandidateResult = GeneratedValidateApiKeyCandidateResult;
export type StoredKeyStatus = GeneratedPublicVaultKey['status'];
export type KeySelectionStrategy = GeneratedKeySelectionStrategy;
export type KeyFallbackPolicy = GeneratedKeyFallbackPolicy;
export type KeyVaultStatusInfo = GeneratedKeyVaultStatusInfo;
export type KeyVaultLimits = GeneratedKeyVaultLimits;
export type PublicVaultKey = GeneratedPublicVaultKey;
export type VaultKeySettings = GeneratedVaultKeySettings;
export type VaultKeyEventItem = GeneratedVaultKeyEventItem;
export type BulkAddLineOutcome = GeneratedBulkAddLineOutcome;

export const KEY_VAULT_PROVIDERS: readonly KeyVaultProvider[] = [
  'gemini',
  'groq',
  'nvidia',
  'openai',
  'anthropic',
];

export const PROVIDER_META: Record<
  KeyVaultProvider,
  {
    id: KeyVaultProvider;
    displayName: string;
    shortName: string;
    placeholder: string;
    defaultBaseUrl: string;
    supportsCustomEndpoint: boolean;
    supportedModes: ProviderCompatibilityMode[];
    defaultMode: ProviderCompatibilityMode;
  }
> = {
  gemini: {
    id: 'gemini',
    displayName: 'Google Gemini',
    shortName: 'Gemini',
    placeholder: 'AIza...',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com',
    supportsCustomEndpoint: false,
    supportedModes: ['native'],
    defaultMode: 'native',
  },
  groq: {
    id: 'groq',
    displayName: 'Groq',
    shortName: 'Groq',
    placeholder: 'gsk_...',
    defaultBaseUrl: 'https://api.groq.com/openai/v1',
    supportsCustomEndpoint: true,
    supportedModes: ['native', 'openai_compatible'],
    defaultMode: 'native',
  },
  nvidia: {
    id: 'nvidia',
    displayName: 'NVIDIA NIM',
    shortName: 'NVIDIA',
    placeholder: 'nvapi-...',
    defaultBaseUrl: 'https://integrate.api.nvidia.com/v1',
    supportsCustomEndpoint: true,
    supportedModes: ['native', 'openai_compatible'],
    defaultMode: 'native',
  },
  openai: {
    id: 'openai',
    displayName: 'OpenAI',
    shortName: 'OpenAI',
    placeholder: 'sk-...',
    defaultBaseUrl: 'https://api.openai.com/v1',
    supportsCustomEndpoint: true,
    supportedModes: ['native', 'openai_compatible'],
    defaultMode: 'native',
  },
  anthropic: {
    id: 'anthropic',
    displayName: 'Anthropic Claude',
    shortName: 'Anthropic',
    placeholder: 'sk-ant-...',
    defaultBaseUrl: 'https://api.anthropic.com',
    supportsCustomEndpoint: true,
    supportedModes: ['native', 'anthropic_compatible'],
    defaultMode: 'native',
  },
};

export function normalizeProviderId(raw: unknown): KeyVaultProvider {
  switch (raw) {
    case 'gemini':
    case 'groq':
    case 'nvidia':
    case 'openai':
    case 'anthropic':
      return raw;
    default:
      return 'gemini';
  }
}

export function getProviderDisplayName(provider: unknown, short = false): string {
  const norm = normalizeProviderId(provider);
  return short ? PROVIDER_META[norm].shortName : PROVIDER_META[norm].displayName;
}

export type KeyDisplayStatus =
  | 'healthy'
  | 'cooling_down'
  | 'invalid'
  | 'disabled'
  | 'revoked'
  | 'unchecked';

export type KeyStatusFilter = 'all' | KeyDisplayStatus;
export type KeySortOption = 'position' | 'label' | 'status' | 'requests' | 'lastUsed';

export type BulkAddOutcomeStatus =
  | 'added'
  | 'invalid'
  | 'duplicate'
  | 'valid-but-rate-limited'
  | 'network-error';

export interface BulkAddResponse {
  vault: KeyVaultStatusInfo | null;
  results: BulkAddLineOutcome[];
  summary: {
    added: number;
    invalid: number;
    duplicate: number;
    validButRateLimited: number;
    networkError: number;
  };
}

export interface NormalizedVaultSectionResult {
  ok: boolean;
  status: number;
  vaultDisabled: boolean;
  vault: KeyVaultStatusInfo | null;
  keys: PublicVaultKey[];
  settings: VaultKeySettings | null;
  limits: KeyVaultLimits;
  error: string | null;
  code?: string;
}

export interface NormalizedSettingsSectionResult {
  ok: boolean;
  status: number;
  vaultDisabled: boolean;
  vault: KeyVaultStatusInfo | null;
  settings: VaultKeySettings | null;
  limits: KeyVaultLimits;
  error: string | null;
  code?: string;
}

export interface NormalizedActivitySectionResult {
  ok: boolean;
  status: number;
  vaultDisabled: boolean;
  vault: KeyVaultStatusInfo | null;
  events: VaultKeyEventItem[];
  limits: KeyVaultLimits;
  error: string | null;
  code?: string;
}

export class ApiKeysHttpError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly retryAfterSeconds?: number;
  readonly vault?: KeyVaultStatusInfo | null;

  constructor(
    message: string,
    status: number,
    code?: string,
    retryAfterSeconds?: number,
    vault?: KeyVaultStatusInfo | null,
  ) {
    super(message);
    this.name = 'ApiKeysHttpError';
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
    this.vault = vault;
  }
}

export const KEY_VAULT_MAX_KEYS = 100;
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

export const DEFAULT_VAULT_LIMITS: KeyVaultLimits = {
  maxKeysPerOwner: KEY_VAULT_MAX_KEYS,
  maxBatchSize: KEY_VAULT_MAX_KEYS,
  activityRetention: 200,
};

export const DEFAULT_VAULT_SETTINGS: VaultKeySettings = {
  strategy: 'round_robin',
  fallbackPolicy: 'platform_when_empty',
  allowPlatformKeys: true,
};

export const TRUST_PANEL_ITEMS: ReadonlyArray<{
  id: string;
  title: string;
  detail: string;
}> = [
  {
    id: 'encrypted',
    title: 'Encrypted before saving',
    detail:
      'Keys are encrypted with AES-256-GCM using a fresh 96-bit random IV, per-user HKDF subkeys derived from KEY_VAULT_MASTER_KEY, and authenticated context (owner, key ID, provider, key version).',
  },
  {
    id: 'masked',
    title: 'Masked as …x7Qa with no reveal or export',
    detail:
      'Only the last 4 characters are stored cleanly for display. API responses never return plaintext or ciphertext, and there is no reveal or export endpoint.',
  },
  {
    id: 'direct-https',
    title: 'Sent only to official or validated HTTPS endpoints',
    detail:
      'Live checks and model requests go directly over HTTPS (redirects and private-network URLs rejected) to Gemini, Groq, NVIDIA NIM, OpenAI, Anthropic, or your configured compatible HTTPS endpoint.',
  },
  {
    id: 'isolated',
    title: 'Isolated from prompts, logs, and other users',
    detail:
      'Active keys are scrubbed from server error/log redaction contexts, never sent to AI models, and scoped strictly by owner ID (other users’ key IDs return 404).',
  },
  {
    id: 'permanent-delete',
    title: 'Permanent deletion and activity audit log',
    detail:
      'Deleting a key or running Delete all removes its encrypted record from the database immediately. The last 200 lifecycle events are kept server-side (50 shown below).',
  },
];

export const TRUST_HONEST_LIMIT =
  'The server decrypts a key in memory to make each request, so whoever runs this server and its master key could technically access it. Use keys with a spending cap and rotate them if you stop trusting the instance.';

export const STRATEGY_OPTIONS: ReadonlyArray<{
  value: KeySelectionStrategy;
  label: string;
  description: string;
}> = [
  {
    value: 'round_robin',
    label: 'Round robin',
    description: 'Rotates evenly across your healthy, non-cooling-down keys on each request.',
  },
  {
    value: 'priority_failover',
    label: 'Priority failover',
    description: 'Uses your first available key in list order and fails over only on rate limit or failure.',
  },
  {
    value: 'least_used',
    label: 'Least used',
    description: 'Picks the eligible key with the fewest requests recorded today (oldest used on ties).',
  },
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asFiniteNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export function normalizeVaultStatus(
  raw: unknown,
  fallback?: Partial<KeyVaultStatusInfo>,
): KeyVaultStatusInfo | null {
  if (!isRecord(raw)) {
    if (fallback && typeof fallback.enabled === 'boolean') {
      return {
        enabled: fallback.enabled,
        reason: fallback.reason ?? null,
        storage: fallback.storage === 'temporary' ? 'temporary' : 'persistent',
        devKey: Boolean(fallback.devKey),
      };
    }
    return null;
  }
  const enabled =
    typeof raw.enabled === 'boolean'
      ? raw.enabled
      : typeof fallback?.enabled === 'boolean'
        ? fallback.enabled
        : true;
  const reason =
    typeof raw.reason === 'string'
      ? raw.reason
      : raw.reason === null
        ? null
        : fallback?.reason ?? null;
  const storage =
    raw.storage === 'temporary' || raw.storage === 'persistent'
      ? raw.storage
      : fallback?.storage === 'temporary'
        ? 'temporary'
        : 'persistent';
  const devKey =
    typeof raw.devKey === 'boolean' ? raw.devKey : Boolean(fallback?.devKey);
  return { enabled, reason, storage, devKey };
}

export function normalizeVaultLimits(raw: unknown): KeyVaultLimits {
  if (!isRecord(raw)) return { ...DEFAULT_VAULT_LIMITS };
  return {
    maxKeysPerOwner: Math.max(
      1,
      Math.floor(asFiniteNumber(raw.maxKeysPerOwner, KEY_VAULT_MAX_KEYS)),
    ),
    maxBatchSize: Math.max(
      1,
      Math.floor(asFiniteNumber(raw.maxBatchSize, KEY_VAULT_MAX_KEYS)),
    ),
    activityRetention: Math.max(
      1,
      Math.floor(asFiniteNumber(raw.activityRetention, 200)),
    ),
  };
}

export function normalizeVaultSettings(raw: unknown): VaultKeySettings | null {
  if (!isRecord(raw)) return null;
  const strategy: KeySelectionStrategy =
    raw.strategy === 'priority_failover' ||
    raw.strategy === 'least_used' ||
    raw.strategy === 'round_robin'
      ? raw.strategy
      : 'round_robin';
  const fallbackPolicy: KeyFallbackPolicy =
    raw.fallbackPolicy === 'strict_user_only'
      ? 'strict_user_only'
      : 'platform_when_empty';
  const allowPlatformKeys =
    typeof raw.allowPlatformKeys === 'boolean' ? raw.allowPlatformKeys : true;
  return { strategy, fallbackPolicy, allowPlatformKeys };
}

export function normalizePublicVaultKey(
  raw: unknown,
  index = 0,
): PublicVaultKey | null {
  if (!isRecord(raw)) return null;
  const id = asNonEmptyString(raw.id);
  if (!id) return null;
  const provider: KeyVaultProvider = normalizeProviderId(raw.provider);
  const last4Raw = typeof raw.last4 === 'string' ? raw.last4.trim() : '';
  const last4 = last4Raw.slice(-4) || '????';
  const label =
    asNonEmptyString(raw.label) ??
    `${getProviderDisplayName(provider, true)} ••••${last4}`;
  const status: StoredKeyStatus =
    raw.status === 'healthy' ||
    raw.status === 'invalid' ||
    raw.status === 'disabled' ||
    raw.status === 'revoked' ||
    raw.status === 'unchecked'
      ? raw.status
      : 'unchecked';
  const statusReason =
    typeof raw.statusReason === 'string' && raw.statusReason.trim()
      ? raw.statusReason
      : null;

  const baseUrl = asNonEmptyString(raw.baseUrl);
  const compatibilityMode: ProviderCompatibilityMode =
    raw.compatibilityMode === 'openai_compatible' ||
    raw.compatibilityMode === 'anthropic_compatible' ||
    raw.compatibilityMode === 'native'
      ? raw.compatibilityMode
      : 'native';

  const availableModels: ProviderAvailableModelMetadata[] = Array.isArray(raw.availableModels)
    ? raw.availableModels
        .filter((m): m is Record<string, unknown> => isRecord(m) && typeof m.id === 'string')
        .map((m) => ({
          id: String(m.id),
          label:
            typeof m.label === 'string' && m.label.trim()
              ? m.label
              : typeof m.displayName === 'string' && m.displayName.trim()
                ? m.displayName
                : String(m.id),
          supportsVision: Boolean(m.supportsVision),
          supportsTools: typeof m.supportsTools === 'boolean' ? m.supportsTools : true,
          supportsStreaming: typeof m.supportsStreaming === 'boolean' ? m.supportsStreaming : true,
          supportsStructuredOutput:
            typeof m.supportsStructuredOutput === 'boolean' ? m.supportsStructuredOutput : false,
          ...(typeof m.contextWindow === 'number' && Number.isFinite(m.contextWindow)
            ? { contextWindow: m.contextWindow }
            : {}),
        }))
    : [];

  const cooldowns: Record<string, { until: number; count: number }> = {};
  if (isRecord(raw.cooldowns)) {
    for (const [model, entry] of Object.entries(raw.cooldowns)) {
      if (isRecord(entry) && typeof entry.until === 'number' && Number.isFinite(entry.until)) {
        cooldowns[model] = {
          until: entry.until,
          count: Math.max(1, Math.floor(asFiniteNumber(entry.count, 1))),
        };
      }
    }
  }

  const usageRaw = isRecord(raw.dailyUsage) ? raw.dailyUsage : {};
  const todayFallback = new Date().toISOString().slice(0, 10);

  return {
    id,
    provider,
    label,
    last4,
    status,
    statusReason,
    ...(baseUrl !== null ? { baseUrl } : {}),
    compatibilityMode,
    availableModels,
    cooldowns,
    position: Math.max(0, Math.floor(asFiniteNumber(raw.position, index))),
    createdAt: asNonEmptyString(raw.createdAt) ?? new Date(0).toISOString(),
    lastValidatedAt: asNonEmptyString(raw.lastValidatedAt),
    lastUsedAt: asNonEmptyString(raw.lastUsedAt),
    revokedAt: asNonEmptyString(raw.revokedAt),
    dailyUsage: {
      date: asNonEmptyString(usageRaw.date) ?? todayFallback,
      requests: Math.max(0, Math.floor(asFiniteNumber(usageRaw.requests, 0))),
      tokens: Math.max(0, Math.floor(asFiniteNumber(usageRaw.tokens, 0))),
      errors: Math.max(0, Math.floor(asFiniteNumber(usageRaw.errors, 0))),
    },
  };
}

export function normalizeKeysList(raw: unknown): PublicVaultKey[] {
  if (!Array.isArray(raw)) return [];
  const list: PublicVaultKey[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const normalized = normalizePublicVaultKey(raw[i], i);
    if (normalized) list.push(normalized);
  }
  return list;
}

export function normalizeVaultKeyEvent(
  raw: unknown,
  index = 0,
): VaultKeyEventItem | null {
  if (!isRecord(raw)) return null;
  const id = asNonEmptyString(raw.id) ?? `event-${index}`;
  const provider: KeyVaultProvider = normalizeProviderId(raw.provider);
  const eventType = asNonEmptyString(raw.eventType) ?? 'key.event';
  const fingerprint = typeof raw.fingerprint === 'string' ? raw.fingerprint : '';
  const details =
    typeof raw.details === 'string' && raw.details.trim() ? raw.details : null;
  const createdAt = asNonEmptyString(raw.createdAt) ?? new Date(0).toISOString();
  return {
    id,
    keyId: asNonEmptyString(raw.keyId),
    provider,
    eventType,
    fingerprint,
    details,
    createdAt,
  };
}

export function normalizeEventsList(raw: unknown): VaultKeyEventItem[] {
  if (!Array.isArray(raw)) return [];
  const list: VaultKeyEventItem[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = normalizeVaultKeyEvent(raw[i], i);
    if (item) list.push(item);
  }
  return list;
}

export function normalizeBulkAddResponse(raw: unknown): BulkAddResponse {
  const emptySummary = {
    added: 0,
    invalid: 0,
    duplicate: 0,
    validButRateLimited: 0,
    networkError: 0,
  };
  if (!isRecord(raw)) {
    return { vault: null, results: [], summary: emptySummary };
  }
  const vault = normalizeVaultStatus(raw.vault);
  const rawResults = Array.isArray(raw.results) ? raw.results : [];
  const results: BulkAddLineOutcome[] = [];
  for (let i = 0; i < rawResults.length; i += 1) {
    const entry = rawResults[i];
    if (!isRecord(entry)) continue;
    const status: BulkAddOutcomeStatus =
      entry.status === 'added' ||
      entry.status === 'invalid' ||
      entry.status === 'duplicate' ||
      entry.status === 'valid-but-rate-limited' ||
      entry.status === 'network-error'
        ? entry.status
        : 'invalid';
    const provider: KeyVaultProvider = normalizeProviderId(entry.provider);
    const key = entry.key ? normalizePublicVaultKey(entry.key, i) ?? undefined : undefined;
    results.push({
      line: Math.max(1, Math.floor(asFiniteNumber(entry.line, i + 1))),
      provider,
      status,
      ...(typeof entry.last4 === 'string' ? { last4: entry.last4 } : {}),
      ...(typeof entry.reason === 'string' ? { reason: entry.reason } : {}),
      ...(key ? { key } : {}),
    });
  }
  const summary = { ...emptySummary };
  for (const r of results) {
    if (r.status === 'added') summary.added += 1;
    else if (r.status === 'invalid') summary.invalid += 1;
    else if (r.status === 'duplicate') summary.duplicate += 1;
    else if (r.status === 'valid-but-rate-limited') summary.validButRateLimited += 1;
    else if (r.status === 'network-error') summary.networkError += 1;
  }
  return { vault, results, summary };
}

function looksLikeHtml(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim().toLowerCase();
  return (
    trimmed.startsWith('<!doctype html') ||
    trimmed.startsWith('<html') ||
    trimmed.includes('<body') ||
    trimmed.includes('</html>')
  );
}

/**
 * Pure, throw-proof normalizer for GET /api/keys responses (including malformed
 * payloads like undefined, null, [], {}, { keys: null }, HTML strings, or 503 envelopes).
 */
export function normalizeVaultResponse(
  raw: unknown,
  httpStatus = 200,
): NormalizedVaultSectionResult {
  if (looksLikeHtml(raw)) {
    return {
      ok: false,
      status: httpStatus,
      vaultDisabled: false,
      vault: null,
      keys: [],
      settings: null,
      limits: { ...DEFAULT_VAULT_LIMITS },
      error:
        httpStatus >= 400
          ? `Key vault API returned HTTP ${httpStatus} (HTML error page instead of JSON).`
          : 'Key vault API returned an HTML page instead of JSON. Make sure the API server is up to date.',
      code: 'non_json_response',
    };
  }

  if (!isRecord(raw)) {
    return {
      ok: false,
      status: httpStatus,
      vaultDisabled: false,
      vault: null,
      keys: [],
      settings: null,
      limits: { ...DEFAULT_VAULT_LIMITS },
      error: 'Key vault API returned an empty or malformed response.',
      code: 'malformed_response',
    };
  }

  const hasValidKeysArray = Array.isArray(raw.keys);
  const vault = normalizeVaultStatus(raw.vault);
  const settings = normalizeVaultSettings(raw.settings);
  const limits = normalizeVaultLimits(raw.limits);
  const errorStr = asNonEmptyString(raw.error);
  const codeStr = asNonEmptyString(raw.code) ?? undefined;

  const isDisabledCode =
    codeStr === 'key_vault_disabled' || codeStr === 'key_vault_db_unavailable';
  const vaultDisabled =
    (vault !== null && vault.enabled === false) ||
    httpStatus === 503 ||
    isDisabledCode;

  if (vaultDisabled) {
    const resolvedVault: KeyVaultStatusInfo = vault ?? {
      enabled: false,
      reason:
        errorStr ??
        'KEY_VAULT_MASTER_KEY is not configured on this server.',
      storage: 'persistent',
      devKey: false,
    };
    return {
      ok: false,
      status: httpStatus,
      vaultDisabled: true,
      vault: resolvedVault,
      keys: [],
      settings: settings ?? { ...DEFAULT_VAULT_SETTINGS },
      limits,
      error: resolvedVault.reason ?? errorStr ?? 'API Key Vault is unavailable.',
      code: codeStr ?? 'key_vault_disabled',
    };
  }

  if (!hasValidKeysArray) {
    return {
      ok: false,
      status: httpStatus,
      vaultDisabled: false,
      vault,
      keys: [],
      settings,
      limits,
      error:
        errorStr ??
        'Key vault API response was missing the keys list.',
      code: codeStr ?? 'malformed_response',
    };
  }

  return {
    ok: httpStatus >= 200 && httpStatus < 300,
    status: httpStatus,
    vaultDisabled: false,
    vault: vault ?? {
      enabled: true,
      reason: null,
      storage: 'persistent',
      devKey: false,
    },
    keys: normalizeKeysList(raw.keys),
    settings,
    limits,
    error: httpStatus >= 400 ? errorStr ?? `Request failed (HTTP ${httpStatus}).` : null,
    code: codeStr,
  };
}

/**
 * Pure, throw-proof normalizer for GET /api/keys/settings responses.
 */
export function normalizeSettingsResponse(
  raw: unknown,
  httpStatus = 200,
): NormalizedSettingsSectionResult {
  if (looksLikeHtml(raw) || !isRecord(raw)) {
    return {
      ok: false,
      status: httpStatus,
      vaultDisabled: false,
      vault: null,
      settings: null,
      limits: { ...DEFAULT_VAULT_LIMITS },
      error: looksLikeHtml(raw)
        ? `Settings API returned HTTP ${httpStatus} (HTML instead of JSON).`
        : 'Key rotation settings response was empty or malformed.',
      code: 'malformed_response',
    };
  }
  const vault = normalizeVaultStatus(raw.vault);
  const settings = normalizeVaultSettings(raw.settings);
  const limits = normalizeVaultLimits(raw.limits);
  const errorStr = asNonEmptyString(raw.error);
  const codeStr = asNonEmptyString(raw.code) ?? undefined;
  const vaultDisabled =
    (vault !== null && vault.enabled === false) ||
    httpStatus === 503 ||
    codeStr === 'key_vault_disabled' ||
    codeStr === 'key_vault_db_unavailable';

  if (vaultDisabled) {
    return {
      ok: false,
      status: httpStatus,
      vaultDisabled: true,
      vault: vault ?? {
        enabled: false,
        reason: errorStr ?? 'API Key Vault is disabled.',
        storage: 'persistent',
        devKey: false,
      },
      settings: settings ?? { ...DEFAULT_VAULT_SETTINGS },
      limits,
      error: vault?.reason ?? errorStr ?? 'API Key Vault is disabled.',
      code: codeStr ?? 'key_vault_disabled',
    };
  }

  if (!settings) {
    return {
      ok: false,
      status: httpStatus,
      vaultDisabled: false,
      vault,
      settings: null,
      limits,
      error: errorStr ?? 'Rotation settings response was missing settings data.',
      code: codeStr ?? 'malformed_response',
    };
  }

  return {
    ok: httpStatus >= 200 && httpStatus < 300,
    status: httpStatus,
    vaultDisabled: false,
    vault,
    settings,
    limits,
    error: httpStatus >= 400 ? errorStr ?? `Request failed (HTTP ${httpStatus}).` : null,
    code: codeStr,
  };
}

/**
 * Pure, throw-proof normalizer for GET /api/keys/activity responses.
 */
export function normalizeActivityResponse(
  raw: unknown,
  httpStatus = 200,
): NormalizedActivitySectionResult {
  if (looksLikeHtml(raw) || !isRecord(raw)) {
    return {
      ok: false,
      status: httpStatus,
      vaultDisabled: false,
      vault: null,
      events: [],
      limits: { ...DEFAULT_VAULT_LIMITS },
      error: looksLikeHtml(raw)
        ? `Activity API returned HTTP ${httpStatus} (HTML instead of JSON).`
        : 'Key activity response was empty or malformed.',
      code: 'malformed_response',
    };
  }
  const vault = normalizeVaultStatus(raw.vault);
  const limits = normalizeVaultLimits(raw.limits);
  const errorStr = asNonEmptyString(raw.error);
  const codeStr = asNonEmptyString(raw.code) ?? undefined;
  const vaultDisabled =
    (vault !== null && vault.enabled === false) ||
    httpStatus === 503 ||
    codeStr === 'key_vault_disabled' ||
    codeStr === 'key_vault_db_unavailable';

  if (vaultDisabled) {
    return {
      ok: false,
      status: httpStatus,
      vaultDisabled: true,
      vault: vault ?? {
        enabled: false,
        reason: errorStr ?? 'API Key Vault is disabled.',
        storage: 'persistent',
        devKey: false,
      },
      events: [],
      limits,
      error: vault?.reason ?? errorStr ?? 'API Key Vault is disabled.',
      code: codeStr ?? 'key_vault_disabled',
    };
  }

  if (!Array.isArray(raw.events)) {
    return {
      ok: false,
      status: httpStatus,
      vaultDisabled: false,
      vault,
      events: [],
      limits,
      error: errorStr ?? 'Key activity response was missing the events list.',
      code: codeStr ?? 'malformed_response',
    };
  }

  return {
    ok: httpStatus >= 200 && httpStatus < 300,
    status: httpStatus,
    vaultDisabled: false,
    vault,
    events: normalizeEventsList(raw.events),
    limits,
    error: httpStatus >= 400 ? errorStr ?? `Request failed (HTTP ${httpStatus}).` : null,
    code: codeStr,
  };
}

function buildGeneratedClientOptions(
  init?: RequestInit,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
): {
  options: Parameters<typeof getApiKeysVault>[0];
  cleanup: () => void;
} {
  const controller = new AbortController();
  let timedOut = false;
  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs)
      : null;

  const sessionInit = withSessionInit({
    ...init,
    signal: init?.signal ?? controller.signal,
  });

  return {
    options: {
      ...sessionInit,
      responseType: 'json',
    },
    cleanup: () => {
      if (timer !== null) clearTimeout(timer);
      void timedOut;
    },
  };
}

function describeClientError(error: unknown, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): {
  message: string;
  status: number;
  code?: string;
  retryAfterSeconds?: number;
  data?: unknown;
} {
  if (error instanceof ApiError) {
    const retryHeader = error.headers?.get('Retry-After');
    const retryNum = retryHeader ? Number(retryHeader) : undefined;
    if (looksLikeHtml(error.data)) {
      return {
        message: `Server returned HTTP ${error.status} (HTML error page).`,
        status: error.status,
        code: 'html_error_response',
        retryAfterSeconds: Number.isFinite(retryNum) ? retryNum : undefined,
        data: error.data,
      };
    }
    const dataObj = isRecord(error.data) ? error.data : null;
    const message =
      asNonEmptyString(dataObj?.error) ??
      asNonEmptyString(dataObj?.message) ??
      `Request failed (HTTP ${error.status}).`;
    const code = asNonEmptyString(dataObj?.code) ?? undefined;
    return {
      message,
      status: error.status,
      code,
      retryAfterSeconds: Number.isFinite(retryNum) ? retryNum : undefined,
      data: error.data,
    };
  }

  if (error instanceof ResponseParseError) {
    return {
      message: looksLikeHtml(error.rawBody)
        ? `Key vault API returned an HTML page instead of JSON (HTTP ${error.status}).`
        : `Key vault API returned invalid JSON (HTTP ${error.status}).`,
      status: error.status,
      code: 'invalid_json',
      data: error.rawBody,
    };
  }

  if (error instanceof Error) {
    if (error.name === 'AbortError' || error.message.toLowerCase().includes('aborted')) {
      return {
        message: `Request timed out after ${Math.round(timeoutMs / 1000)}s. The API server may be unreachable.`,
        status: 0,
        code: 'timeout',
      };
    }
    return {
      message: error.message || 'Unable to reach the API server.',
      status: 0,
      code: 'network_error',
    };
  }

  return {
    message: 'Unable to reach the API server.',
    status: 0,
    code: 'network_error',
  };
}

export async function fetchApiKeysVaultSection(opts?: {
  timeoutMs?: number;
}): Promise<NormalizedVaultSectionResult> {
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const { options, cleanup } = buildGeneratedClientOptions(undefined, timeoutMs);
  try {
    const raw = await getApiKeysVault(options);
    return normalizeVaultResponse(raw, 200);
  } catch (error) {
    const info = describeClientError(error, timeoutMs);
    if (info.status === 503 || info.data !== undefined) {
      const normalized = normalizeVaultResponse(info.data, info.status);
      if (normalized.vaultDisabled || info.status === 503) {
        return {
          ...normalized,
          status: info.status || 503,
          error: normalized.error ?? info.message,
          code: normalized.code ?? info.code ?? 'key_vault_disabled',
        };
      }
    }
    return {
      ok: false,
      status: info.status,
      vaultDisabled: false,
      vault: null,
      keys: [],
      settings: null,
      limits: { ...DEFAULT_VAULT_LIMITS },
      error: info.message,
      code: info.code,
    };
  } finally {
    cleanup();
  }
}

export async function fetchApiKeySettingsSection(opts?: {
  timeoutMs?: number;
}): Promise<NormalizedSettingsSectionResult> {
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const { options, cleanup } = buildGeneratedClientOptions(undefined, timeoutMs);
  try {
    const raw = await getApiKeySettings(options);
    return normalizeSettingsResponse(raw, 200);
  } catch (error) {
    const info = describeClientError(error, timeoutMs);
    if (info.status === 503 || info.data !== undefined) {
      const normalized = normalizeSettingsResponse(info.data, info.status);
      if (normalized.vaultDisabled || info.status === 503) {
        return {
          ...normalized,
          status: info.status || 503,
          error: normalized.error ?? info.message,
          code: normalized.code ?? info.code ?? 'key_vault_disabled',
        };
      }
    }
    return {
      ok: false,
      status: info.status,
      vaultDisabled: false,
      vault: null,
      settings: null,
      limits: { ...DEFAULT_VAULT_LIMITS },
      error: info.message,
      code: info.code,
    };
  } finally {
    cleanup();
  }
}

export async function fetchApiKeyActivitySection(
  limit = 50,
  opts?: { timeoutMs?: number },
): Promise<NormalizedActivitySectionResult> {
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const { options, cleanup } = buildGeneratedClientOptions(undefined, timeoutMs);
  try {
    const raw = await listApiKeyActivity({ limit }, options);
    return normalizeActivityResponse(raw, 200);
  } catch (error) {
    const info = describeClientError(error, timeoutMs);
    if (info.status === 503 || info.data !== undefined) {
      const normalized = normalizeActivityResponse(info.data, info.status);
      if (normalized.vaultDisabled || info.status === 503) {
        return {
          ...normalized,
          status: info.status || 503,
          error: normalized.error ?? info.message,
          code: normalized.code ?? info.code ?? 'key_vault_disabled',
        };
      }
    }
    return {
      ok: false,
      status: info.status,
      vaultDisabled: false,
      vault: null,
      events: [],
      limits: { ...DEFAULT_VAULT_LIMITS },
      error: info.message,
      code: info.code,
    };
  } finally {
    cleanup();
  }
}

function throwMutationHttpError(error: unknown, timeoutMs: number): never {
  const info = describeClientError(error, timeoutMs);
  const vault = isRecord(info.data) ? normalizeVaultStatus(info.data.vault) : null;
  throw new ApiKeysHttpError(
    info.message,
    info.status,
    info.code,
    info.retryAfterSeconds,
    vault,
  );
}

export async function submitAddApiKeys(
  input: AddApiKeysInput,
  opts?: { timeoutMs?: number },
): Promise<BulkAddResponse> {
  const timeoutMs = opts?.timeoutMs ?? 60_000;
  const { options, cleanup } = buildGeneratedClientOptions(undefined, timeoutMs);
  try {
    const raw = await addApiKeys(input, options);
    return normalizeBulkAddResponse(raw);
  } catch (error) {
    throwMutationHttpError(error, timeoutMs);
  } finally {
    cleanup();
  }
}

export async function saveApiKeySettings(
  input: UpdateApiKeySettingsInput,
  opts?: { timeoutMs?: number },
): Promise<{ vault: KeyVaultStatusInfo | null; settings: VaultKeySettings }> {
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const { options, cleanup } = buildGeneratedClientOptions(undefined, timeoutMs);
  try {
    const raw = await updateApiKeySettings(input, options);
    const normalized = normalizeSettingsResponse(raw, 200);
    if (!normalized.settings) {
      throw new ApiKeysHttpError(
        normalized.error ?? 'Unexpected settings response from server.',
        200,
        'malformed_response',
      );
    }
    return { vault: normalized.vault, settings: normalized.settings };
  } catch (error) {
    if (error instanceof ApiKeysHttpError) throw error;
    throwMutationHttpError(error, timeoutMs);
  } finally {
    cleanup();
  }
}

export async function patchApiKey(
  id: string,
  input: PatchApiKeyInput,
  opts?: { timeoutMs?: number },
): Promise<{ vault: KeyVaultStatusInfo | null; key: PublicVaultKey | null }> {
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const { options, cleanup } = buildGeneratedClientOptions(undefined, timeoutMs);
  try {
    const raw = await updateApiKey(id, input, options);
    const obj: Record<string, unknown> = isRecord(raw) ? raw : {};
    return {
      vault: normalizeVaultStatus(obj.vault),
      key: normalizePublicVaultKey(obj.key),
    };
  } catch (error) {
    throwMutationHttpError(error, timeoutMs);
  } finally {
    cleanup();
  }
}

export async function runTestApiKey(
  id: string,
  opts?: { timeoutMs?: number },
): Promise<{
  vault: KeyVaultStatusInfo | null;
  status: 'healthy' | 'invalid' | 'valid-but-rate-limited' | 'network-error';
  reason?: string;
  availableModels?: ProviderAvailableModelMetadata[];
  key: PublicVaultKey | null;
}> {
  const timeoutMs = opts?.timeoutMs ?? 20_000;
  const { options, cleanup } = buildGeneratedClientOptions(
    {
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    },
    timeoutMs,
  );
  try {
    const raw = await testApiKey(id, options);
    const obj: Record<string, unknown> = isRecord(raw) ? raw : {};
    const status =
      obj.status === 'healthy' ||
      obj.status === 'invalid' ||
      obj.status === 'valid-but-rate-limited' ||
      obj.status === 'network-error'
        ? obj.status
        : 'network-error';
    const availableModels = Array.isArray(obj.availableModels)
      ? (obj.availableModels as ProviderAvailableModelMetadata[])
      : undefined;
    return {
      vault: normalizeVaultStatus(obj.vault),
      status,
      reason: asNonEmptyString(obj.reason) ?? undefined,
      availableModels,
      key: normalizePublicVaultKey(obj.key),
    };
  } catch (error) {
    throwMutationHttpError(error, timeoutMs);
  } finally {
    cleanup();
  }
}

export async function runValidateCandidateKey(
  input: ValidateApiKeyCandidateInput,
  opts?: { timeoutMs?: number },
): Promise<ValidateApiKeyCandidateResult> {
  const timeoutMs = opts?.timeoutMs ?? 20_000;
  const { options, cleanup } = buildGeneratedClientOptions(undefined, timeoutMs);
  try {
    return await validateApiKeyCandidate(input, options);
  } catch (error) {
    throwMutationHttpError(error, timeoutMs);
  } finally {
    cleanup();
  }
}

export async function runRevokeApiKey(
  id: string,
  opts?: { timeoutMs?: number },
): Promise<{ vault: KeyVaultStatusInfo | null; revoked: boolean; key: PublicVaultKey | null }> {
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const { options, cleanup } = buildGeneratedClientOptions(undefined, timeoutMs);
  try {
    const raw = await revokeApiKey(id, options);
    const obj: Record<string, unknown> = isRecord(raw) ? raw : {};
    return {
      vault: normalizeVaultStatus(obj.vault),
      revoked: obj.revoked !== false,
      key: normalizePublicVaultKey(obj.key),
    };
  } catch (error) {
    throwMutationHttpError(error, timeoutMs);
  } finally {
    cleanup();
  }
}

export async function fetchApiKeyProvidersSection(opts?: {
  timeoutMs?: number;
}): Promise<{
  ok: boolean;
  providers: ProviderHealthSummaryItem[];
  vault: KeyVaultStatusInfo | null;
  error: string | null;
}> {
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const { options, cleanup } = buildGeneratedClientOptions(undefined, timeoutMs);
  try {
    const raw = (await getApiKeyProviders(options)) as ProviderHealthSummariesResponse;
    return {
      ok: true,
      providers: Array.isArray(raw?.providers) ? raw.providers : [],
      vault: normalizeVaultStatus(raw?.vault),
      error: null,
    };
  } catch (error) {
    const info = describeClientError(error, timeoutMs);
    return {
      ok: false,
      providers: [],
      vault: null,
      error: info.message,
    };
  } finally {
    cleanup();
  }
}

export async function removeApiKey(
  id: string,
  opts?: { timeoutMs?: number },
): Promise<{ deleted: boolean; id: string }> {
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const { options, cleanup } = buildGeneratedClientOptions(undefined, timeoutMs);
  try {
    const raw = await deleteApiKey(id, options);
    const obj: Record<string, unknown> = isRecord(raw) ? raw : {};
    return {
      deleted: obj.deleted !== false,
      id: asNonEmptyString(obj.id) ?? id,
    };
  } catch (error) {
    throwMutationHttpError(error, timeoutMs);
  } finally {
    cleanup();
  }
}

export async function removeAllApiKeys(opts?: {
  timeoutMs?: number;
}): Promise<{ deleted: boolean; deletedCount: number }> {
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const { options, cleanup } = buildGeneratedClientOptions(undefined, timeoutMs);
  try {
    const raw = await deleteAllApiKeys(options);
    const obj: Record<string, unknown> = isRecord(raw) ? raw : {};
    return {
      deleted: obj.deleted !== false,
      deletedCount: Math.max(0, Math.floor(asFiniteNumber(obj.deletedCount, 0))),
    };
  } catch (error) {
    throwMutationHttpError(error, timeoutMs);
  } finally {
    cleanup();
  }
}

export function getActiveCooldownUntil(
  cooldowns: Record<string, { until: number; count: number }> | undefined | null,
  nowMs = Date.now(),
): number | null {
  if (!isRecord(cooldowns)) return null;
  let maxUntil: number | null = null;
  for (const entry of Object.values(cooldowns)) {
    if (
      isRecord(entry) &&
      typeof entry.until === 'number' &&
      Number.isFinite(entry.until) &&
      entry.until > nowMs
    ) {
      if (maxUntil === null || entry.until > maxUntil) {
        maxUntil = entry.until;
      }
    }
  }
  return maxUntil;
}

export function formatRemainingCooldown(remainingMs: number): string {
  const safeMs = Math.max(1000, Number.isFinite(remainingMs) ? remainingMs : 1000);
  const totalSeconds = Math.ceil(safeMs / 1000);
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const minutes = Math.ceil(totalSeconds / 60);
  return `${minutes}m`;
}

export function deriveKeyDisplayStatus(
  key: Partial<PublicVaultKey> | null | undefined,
  nowMs = Date.now(),
): {
  kind: KeyDisplayStatus;
  label: string;
  cooldownUntil: number | null;
} {
  if (!key || typeof key !== 'object') {
    return { kind: 'unchecked', label: 'Unchecked', cooldownUntil: null };
  }
  if (key.status === 'revoked') {
    return { kind: 'revoked', label: 'Revoked', cooldownUntil: null };
  }
  if (key.status === 'disabled') {
    return { kind: 'disabled', label: 'Disabled', cooldownUntil: null };
  }
  if (key.status === 'invalid') {
    return { kind: 'invalid', label: 'Invalid', cooldownUntil: null };
  }
  const cooldownUntil = getActiveCooldownUntil(key.cooldowns, nowMs);
  if (cooldownUntil !== null) {
    return {
      kind: 'cooling_down',
      label: `Cooling down ${formatRemainingCooldown(cooldownUntil - nowMs)}`,
      cooldownUntil,
    };
  }
  if (key.status === 'unchecked') {
    return { kind: 'unchecked', label: 'Unchecked', cooldownUntil: null };
  }
  return { kind: 'healthy', label: 'Healthy', cooldownUntil: null };
}

export function computeVaultStatusSummary(
  keysInput: PublicVaultKey[] | null | undefined,
  settings: VaultKeySettings | null | undefined,
  options?: {
    loading?: boolean;
    vaultDisabled?: boolean;
    vaultReason?: string | null;
    error?: string | null;
    nowMs?: number;
  },
): {
  headline: string;
  mode: 'user' | 'platform' | 'blocked' | 'disabled' | 'loading' | 'error';
  enabledCount: number;
  healthyCount: number;
  usableCount: number;
  coolingDownCount: number;
} {
  if (options?.vaultDisabled) {
    return {
      headline:
        options.vaultReason && options.vaultReason.toLowerCase().includes('database')
          ? 'Vault unavailable: key vault database is unreachable'
          : 'Vault disabled: KEY_VAULT_MASTER_KEY is not configured',
      mode: 'disabled',
      enabledCount: 0,
      healthyCount: 0,
      usableCount: 0,
      coolingDownCount: 0,
    };
  }
  if (options?.loading) {
    return {
      headline: 'Checking key vault status…',
      mode: 'loading',
      enabledCount: 0,
      healthyCount: 0,
      usableCount: 0,
      coolingDownCount: 0,
    };
  }
  if (options?.error) {
    return {
      headline: 'Unable to load key vault status',
      mode: 'error',
      enabledCount: 0,
      healthyCount: 0,
      usableCount: 0,
      coolingDownCount: 0,
    };
  }

  const keys = Array.isArray(keysInput) ? keysInput : [];
  const nowMs = options?.nowMs ?? Date.now();
  const enabledKeys = keys.filter((k) => k && k.status !== 'disabled' && k.status !== 'revoked');
  let healthyCount = 0;
  let usableCount = 0;
  let coolingDownCount = 0;

  for (const key of enabledKeys) {
    const derived = deriveKeyDisplayStatus(key, nowMs);
    if (derived.kind === 'healthy') {
      healthyCount += 1;
      usableCount += 1;
    } else if (derived.kind === 'unchecked') {
      usableCount += 1;
    } else if (derived.kind === 'cooling_down') {
      coolingDownCount += 1;
    }
  }

  if (enabledKeys.length > 0) {
    if (usableCount === 0) {
      return {
        headline: `Using: your keys (0 of ${keys.length} available — all cooling down or invalid)`,
        mode: 'user',
        enabledCount: enabledKeys.length,
        healthyCount,
        usableCount,
        coolingDownCount,
      };
    }
    return {
      headline: `Using: your keys (${healthyCount} of ${keys.length} healthy)`,
      mode: 'user',
      enabledCount: enabledKeys.length,
      healthyCount,
      usableCount,
      coolingDownCount,
    };
  }

  if (settings?.fallbackPolicy === 'strict_user_only') {
    return {
      headline: 'No enabled keys — requests blocked (strict mode)',
      mode: 'blocked',
      enabledCount: 0,
      healthyCount: 0,
      usableCount: 0,
      coolingDownCount: 0,
    };
  }
  if (settings && !settings.allowPlatformKeys) {
    return {
      headline: 'No enabled keys — shared platform keys disabled on this server',
      mode: 'blocked',
      enabledCount: 0,
      healthyCount: 0,
      usableCount: 0,
      coolingDownCount: 0,
    };
  }
  return {
    headline: 'Using: shared platform keys',
    mode: 'platform',
    enabledCount: 0,
    healthyCount: 0,
    usableCount: 0,
    coolingDownCount: 0,
  };
}

export function filterAndSortKeys(
  keysInput: PublicVaultKey[] | null | undefined,
  options: {
    search?: string;
    statusFilter?: KeyStatusFilter;
    sortBy?: KeySortOption;
    nowMs?: number;
  },
): PublicVaultKey[] {
  const keys = Array.isArray(keysInput) ? keysInput.filter(Boolean) : [];
  const nowMs = options?.nowMs ?? Date.now();
  const q = (options?.search ?? '').trim().toLowerCase();
  const statusFilter = options?.statusFilter ?? 'all';
  const sortBy = options?.sortBy ?? 'position';

  const statusOrder: Record<KeyDisplayStatus, number> = {
    healthy: 0,
    unchecked: 1,
    cooling_down: 2,
    disabled: 3,
    invalid: 4,
    revoked: 5,
  };

  const filtered = keys.filter((key) => {
    const label = typeof key.label === 'string' ? key.label : '';
    const last4 = typeof key.last4 === 'string' ? key.last4 : '';
    const provider = typeof key.provider === 'string' ? key.provider : '';
    if (q) {
      const labelMatch = label.toLowerCase().includes(q);
      const hintMatch = last4.toLowerCase().includes(q);
      const providerMatch = provider.toLowerCase().includes(q);
      if (!labelMatch && !hintMatch && !providerMatch) return false;
    }
    if (statusFilter !== 'all') {
      const display = deriveKeyDisplayStatus(key, nowMs);
      if (display.kind !== statusFilter) return false;
    }
    return true;
  });

  return [...filtered].sort((a, b) => {
    const labelA = typeof a.label === 'string' ? a.label : '';
    const labelB = typeof b.label === 'string' ? b.label : '';
    const posA = typeof a.position === 'number' ? a.position : 0;
    const posB = typeof b.position === 'number' ? b.position : 0;
    if (sortBy === 'label') {
      return labelA.localeCompare(labelB, undefined, { sensitivity: 'base' });
    }
    if (sortBy === 'status') {
      const sa = statusOrder[deriveKeyDisplayStatus(a, nowMs).kind];
      const sb = statusOrder[deriveKeyDisplayStatus(b, nowMs).kind];
      if (sa !== sb) return sa - sb;
      return posA - posB;
    }
    if (sortBy === 'requests') {
      const reqA = a.dailyUsage?.requests ?? 0;
      const reqB = b.dailyUsage?.requests ?? 0;
      if (reqB !== reqA) {
        return reqB - reqA;
      }
      const tokA = a.dailyUsage?.tokens ?? 0;
      const tokB = b.dailyUsage?.tokens ?? 0;
      return tokB - tokA;
    }
    if (sortBy === 'lastUsed') {
      const ta = a.lastUsedAt ? Date.parse(a.lastUsedAt) || 0 : 0;
      const tb = b.lastUsedAt ? Date.parse(b.lastUsedAt) || 0 : 0;
      if (tb !== ta) return tb - ta;
      return posA - posB;
    }
    return posA - posB;
  });
}

export function parseKeyLines(rawText: string | null | undefined, maxKeys = KEY_VAULT_MAX_KEYS): {
  lines: string[];
  totalNonEmpty: number;
  truncatedCount: number;
} {
  if (typeof rawText !== 'string') {
    return { lines: [], totalNonEmpty: 0, truncatedCount: 0 };
  }
  const safeMax = Math.max(1, Math.floor(maxKeys));
  const all = rawText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const lines = all.slice(0, safeMax);
  return {
    lines,
    totalNonEmpty: all.length,
    truncatedCount: Math.max(0, all.length - safeMax),
  };
}

export function formatTokensCompact(tokens: number | null | undefined): string {
  const safe = typeof tokens === 'number' && Number.isFinite(tokens) && tokens >= 0 ? tokens : 0;
  if (safe >= 1_000_000) {
    return `${(safe / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (safe >= 1_000) {
    return `${(safe / 1_000).toFixed(safe >= 10_000 ? 0 : 1).replace(/\.0$/, '')}K`;
  }
  return safe.toLocaleString();
}

export function formatRelativeTimestamp(iso: string | null | undefined, nowMs = Date.now()): string {
  if (!iso || typeof iso !== 'string') return 'Never';
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  const diffSec = Math.round((nowMs - parsed) / 1000);
  if (diffSec < 60 && diffSec >= -5) return 'Just now';
  if (diffSec >= 60 && diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec >= 3600 && diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return new Date(parsed).toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function describeActivityEventType(eventType: string | null | undefined): string {
  switch (eventType) {
    case 'key.added':
      return 'Added';
    case 'key.validated':
      return 'Validated';
    case 'key.failed':
      return 'Failed';
    case 'key.disabled':
      return 'Disabled';
    case 'key.revoked':
      return 'Revoked';
    case 'key.updated':
      return 'Updated';
    case 'key.removed':
      return 'Deleted';
    default:
      return typeof eventType === 'string' && eventType.trim() ? eventType : 'Event';
  }
}
