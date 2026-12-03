import {
  type FormEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Link } from 'wouter';
import { AnimatedIcon, AppIcon } from '../icons';
import { ProviderIcon } from '../components/ai-brand-icons';
import {
  ApiKeysHttpError,
  type BulkAddLineOutcome,
  type BulkAddOutcomeStatus,
  computeVaultStatusSummary,
  DEFAULT_VAULT_LIMITS,
  deriveKeyDisplayStatus,
  describeActivityEventType,
  fetchApiKeyActivitySection,
  fetchApiKeyProvidersSection,
  fetchApiKeySettingsSection,
  fetchApiKeysVaultSection,
  filterAndSortKeys,
  formatRelativeTimestamp,
  formatTokensCompact,
  getProviderDisplayName,
  KEY_VAULT_MAX_KEYS,
  KEY_VAULT_PROVIDERS,
  type KeyDisplayStatus,
  type KeyFallbackPolicy,
  type KeySelectionStrategy,
  type KeySortOption,
  type KeyStatusFilter,
  type KeyVaultLimits,
  type KeyVaultProvider,
  type KeyVaultStatusInfo,
  normalizeEventsList,
  normalizeKeysList,
  normalizeVaultLimits,
  normalizeVaultSettings,
  normalizeVaultStatus,
  parseKeyLines,
  patchApiKey,
  PROVIDER_META,
  type ProviderCompatibilityMode,
  type ProviderHealthSummaryItem,
  type PublicVaultKey,
  removeAllApiKeys,
  removeApiKey,
  runRevokeApiKey,
  runTestApiKey,
  runValidateCandidateKey,
  saveApiKeySettings,
  STRATEGY_OPTIONS,
  submitAddApiKeys,
  TRUST_HONEST_LIMIT,
  TRUST_PANEL_ITEMS,
  type ValidateApiKeyCandidateResult,
  type VaultKeyEventItem,
  type VaultKeySettings,
} from '../lib/api-keys-model';

export interface ApiKeysUser {
  id: string;
  email: string;
}

export interface ApiKeysViewInitialData {
  vault?: KeyVaultStatusInfo | null;
  limits?: KeyVaultLimits | null;
  keys?: PublicVaultKey[] | null;
  settings?: VaultKeySettings | null;
  events?: VaultKeyEventItem[] | null;
  loading?: boolean;
  keysLoading?: boolean;
  settingsLoading?: boolean;
  activityLoading?: boolean;
  vaultDisabled?: boolean;
  vaultDisabledMessage?: string | null;
  loadError?: string | null;
  settingsError?: string | null;
  activityError?: string | null;
  addResults?: BulkAddLineOutcome[];
  isMobile?: boolean;
  nowMs?: number;
}

function StatusChip({
  status,
}: {
  status: { kind: KeyDisplayStatus; label: string };
}) {
  const iconName =
    status.kind === 'healthy'
      ? 'chrome.checkCircle'
      : status.kind === 'cooling_down'
        ? 'tools.time'
        : status.kind === 'invalid'
          ? 'states.error'
          : status.kind === 'disabled' || status.kind === 'revoked'
            ? 'states.cancelled'
            : 'states.idle';

  return (
    <span
      className={`ak-status-chip is-${status.kind}`}
      data-testid={`chip-key-status-${status.kind}`}
    >
      <AppIcon name={iconName} size={13} />
      <span>{status.label}</span>
    </span>
  );
}

function AddOutcomeBadge({ status }: { status: BulkAddOutcomeStatus }) {
  switch (status) {
    case 'added':
      return (
        <span className="ak-outcome-badge is-added">
          <AppIcon name="chrome.checkCircle" size={12} />
          <span>Added</span>
        </span>
      );
    case 'valid-but-rate-limited':
      return (
        <span className="ak-outcome-badge is-rate-limited">
          <AppIcon name="tools.time" size={12} />
          <span>Rate-limited (added)</span>
        </span>
      );
    case 'duplicate':
      return (
        <span className="ak-outcome-badge is-duplicate">
          <AppIcon name="states.idle" size={12} />
          <span>Duplicate</span>
        </span>
      );
    case 'network-error':
      return (
        <span className="ak-outcome-badge is-network">
          <AppIcon name="states.warning" size={12} />
          <span>Network error</span>
        </span>
      );
    case 'invalid':
    default:
      return (
        <span className="ak-outcome-badge is-invalid">
          <AppIcon name="states.error" size={12} />
          <span>Invalid</span>
        </span>
      );
  }
}

export function ApiKeysView({
  user,
  initialData,
  skipInitialFetch = false,
}: {
  user?: ApiKeysUser;
  initialData?: ApiKeysViewInitialData;
  skipInitialFetch?: boolean;
}) {
  const safeInitialVault = useMemo(() => {
    const explicit = normalizeVaultStatus(initialData?.vault);
    if (explicit) return explicit;
    if (initialData?.vaultDisabled) {
      return {
        enabled: false,
        reason:
          initialData.vaultDisabledMessage ??
          'KEY_VAULT_MASTER_KEY is not configured on this server.',
        storage: 'persistent' as const,
        devKey: false,
      };
    }
    return null;
  }, [initialData?.vault, initialData?.vaultDisabled, initialData?.vaultDisabledMessage]);

  // Independent section state: vault + keys list
  const [vaultInfo, setVaultInfo] = useState<KeyVaultStatusInfo | null>(safeInitialVault);
  const [limits, setLimits] = useState<KeyVaultLimits>(() =>
    normalizeVaultLimits(initialData?.limits ?? DEFAULT_VAULT_LIMITS),
  );
  const [keys, setKeys] = useState<PublicVaultKey[]>(() =>
    normalizeKeysList(initialData?.keys),
  );
  const [keysLoading, setKeysLoading] = useState<boolean>(
    initialData?.keysLoading ?? initialData?.loading ?? !skipInitialFetch,
  );
  const [keysError, setKeysError] = useState<string | null>(
    initialData?.loadError ?? null,
  );

  // Independent section state: rotation settings
  const [settings, setSettings] = useState<VaultKeySettings | null>(() =>
    normalizeVaultSettings(initialData?.settings),
  );
  const [settingsLoading, setSettingsLoading] = useState<boolean>(
    initialData?.settingsLoading ?? initialData?.loading ?? !skipInitialFetch,
  );
  const [settingsError, setSettingsError] = useState<string | null>(
    initialData?.settingsError ?? null,
  );

  // Independent section state: activity log
  const [events, setEvents] = useState<VaultKeyEventItem[]>(() =>
    normalizeEventsList(initialData?.events),
  );
  const [activityLoading, setActivityLoading] = useState<boolean>(
    initialData?.activityLoading ?? initialData?.loading ?? !skipInitialFetch,
  );
  const [activityError, setActivityError] = useState<string | null>(
    initialData?.activityError ?? null,
  );

  const [refreshing, setRefreshing] = useState(false);

  // Add keys form state (draft stays strictly in React memory, never storage or URL)
  const [providerTab, setProviderTab] = useState<KeyVaultProvider>('gemini');
  const [labelPrefix, setLabelPrefix] = useState('');
  const [draftKeysText, setDraftKeysText] = useState('');
  const [showDraftKeys, setShowDraftKeys] = useState(false);
  const [showEndpointOptions, setShowEndpointOptions] = useState(false);
  const [compatibilityMode, setCompatibilityMode] = useState<ProviderCompatibilityMode>('native');
  const [customBaseUrl, setCustomBaseUrl] = useState('');
  const [testingCandidate, setTestingCandidate] = useState(false);
  const [validatePreview, setValidatePreview] = useState<ValidateApiKeyCandidateResult | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [adding, setAdding] = useState(false);
  const [addProgress, setAddProgress] = useState<{
    completed: number;
    total: number;
    message: string;
  } | null>(null);
  const [addError, setAddError] = useState<string | null>(null);
  const [addResults, setAddResults] = useState<BulkAddLineOutcome[]>(
    Array.isArray(initialData?.addResults) ? initialData.addResults : [],
  );

  // Provider health & available models summary state
  const [providersSummary, setProvidersSummary] = useState<ProviderHealthSummaryItem[]>([]);
  const [providersLoading, setProvidersLoading] = useState<boolean>(!skipInitialFetch);

  // Settings saving state
  const [savingSettings, setSavingSettings] = useState(false);
  const [settingsFeedback, setSettingsFeedback] = useState<string | null>(null);

  // Key list filtering, sorting, selection & row actions
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<KeyStatusFilter>('all');
  const [sortBy, setSortBy] = useState<KeySortOption>('position');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [editingKeyId, setEditingKeyId] = useState<string | null>(null);
  const [editingLabel, setEditingLabel] = useState('');
  const [editingModalKey, setEditingModalKey] = useState<PublicVaultKey | null>(null);
  const [editModalLabel, setEditModalLabel] = useState('');
  const [editModalApiKey, setEditModalApiKey] = useState('');
  const [editModalShowSecret, setEditModalShowSecret] = useState(false);
  const [editModalCompatibilityMode, setEditModalCompatibilityMode] =
    useState<ProviderCompatibilityMode>('native');
  const [editModalBaseUrl, setEditModalBaseUrl] = useState('');
  const [editModalSaving, setEditModalSaving] = useState(false);
  const [busyKeyIds, setBusyKeyIds] = useState<Set<string>>(new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [actionBanner, setActionBanner] = useState<{
    tone: 'success' | 'error';
    text: string;
  } | null>(null);

  // Confirmation dialogs
  const [pendingDeleteKey, setPendingDeleteKey] = useState<PublicVaultKey | null>(
    null,
  );
  const [pendingRevokeKey, setPendingRevokeKey] = useState<PublicVaultKey | null>(
    null,
  );
  const [pendingBulkDeleteOpen, setPendingBulkDeleteOpen] = useState(false);
  const singleDeleteCancelRef = useRef<HTMLButtonElement | null>(null);
  const bulkDeleteCancelRef = useRef<HTMLButtonElement | null>(null);

  // Danger zone
  const [deleteAllConfirmText, setDeleteAllConfirmText] = useState('');
  const [deletingAll, setDeletingAll] = useState(false);

  // Responsive check (matchMedia avoids duplicate DOM controls across desktop/mobile)
  const [isMobileView, setIsMobileView] = useState<boolean>(() => {
    if (typeof initialData?.isMobile === 'boolean') return initialData.isMobile;
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      return window.matchMedia('(max-width: 768px)').matches;
    }
    return false;
  });

  // Periodic tick to keep cooldown countdown labels accurate
  const [nowMs, setNowMs] = useState<number>(() => initialData?.nowMs ?? Date.now());

  useEffect(() => {
    if (typeof initialData?.isMobile === 'boolean') {
      setIsMobileView(initialData.isMobile);
      return;
    }
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const mq = window.matchMedia('(max-width: 768px)');
    setIsMobileView(mq.matches);
    const onChange = (event: MediaQueryListEvent) => setIsMobileView(event.matches);
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', onChange);
      return () => mq.removeEventListener('change', onChange);
    }
    return undefined;
  }, [initialData?.isMobile]);

  useEffect(() => {
    if (typeof initialData?.nowMs === 'number') return;
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [initialData?.nowMs]);

  useEffect(() => {
    if (pendingDeleteKey) {
      singleDeleteCancelRef.current?.focus();
    } else if (pendingBulkDeleteOpen) {
      bulkDeleteCancelRef.current?.focus();
    }
  }, [pendingDeleteKey, pendingBulkDeleteOpen]);

  useEffect(() => {
    if (!pendingDeleteKey && !pendingBulkDeleteOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (pendingDeleteKey && !busyKeyIds.has(pendingDeleteKey.id)) {
        setPendingDeleteKey(null);
      } else if (pendingBulkDeleteOpen && !bulkBusy) {
        setPendingBulkDeleteOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pendingDeleteKey, pendingBulkDeleteOpen, busyKeyIds, bulkBusy]);

  const loadVaultAndKeys = useCallback(async (opts?: { background?: boolean }) => {
    if (!opts?.background) {
      setKeysLoading(true);
    }
    setKeysError(null);
    const res = await fetchApiKeysVaultSection();
    if (res.vault) {
      setVaultInfo(res.vault);
    }
    setLimits(res.limits);
    if (res.ok) {
      setKeys(res.keys);
      if (res.settings) {
        setSettings((prev) => prev ?? res.settings);
      }
      setNowMs(Date.now());
    } else if (res.vaultDisabled) {
      setKeys([]);
      if (res.settings) {
        setSettings((prev) => prev ?? res.settings);
      }
      setKeysError(null);
    } else {
      setKeysError(res.error ?? 'Unable to load API keys right now.');
    }
    setKeysLoading(false);
    return res;
  }, []);

  const loadSettingsSection = useCallback(async (opts?: { background?: boolean }) => {
    if (!opts?.background) {
      setSettingsLoading(true);
    }
    setSettingsError(null);
    const res = await fetchApiKeySettingsSection();
    if (res.vault) {
      setVaultInfo((prev) => prev ?? res.vault);
    }
    if (res.ok && res.settings) {
      setSettings(res.settings);
    } else if (res.vaultDisabled) {
      if (res.settings) setSettings(res.settings);
      setSettingsError(null);
    } else {
      setSettingsError(res.error ?? 'Unable to load rotation settings.');
    }
    setSettingsLoading(false);
    return res;
  }, []);

  const loadActivitySection = useCallback(async (opts?: { background?: boolean }) => {
    if (!opts?.background) {
      setActivityLoading(true);
    }
    setActivityError(null);
    const res = await fetchApiKeyActivitySection(50);
    if (res.vault) {
      setVaultInfo((prev) => prev ?? res.vault);
    }
    if (res.ok) {
      setEvents(res.events);
    } else if (res.vaultDisabled) {
      setEvents([]);
      setActivityError(null);
    } else {
      setActivityError(res.error ?? 'Unable to load recent key activity.');
    }
    setActivityLoading(false);
    return res;
  }, []);

  const loadProvidersSection = useCallback(async (opts?: { background?: boolean }) => {
    if (!opts?.background) {
      setProvidersLoading(true);
    }
    const res = await fetchApiKeyProvidersSection();
    if (res.vault) {
      setVaultInfo((prev) => prev ?? res.vault);
    }
    if (res.ok) {
      setProvidersSummary(res.providers);
    }
    setProvidersLoading(false);
    return res;
  }, []);

  const loadAll = useCallback(
    async (opts?: { background?: boolean }) => {
      if (opts?.background) {
        setRefreshing(true);
      }
      await Promise.allSettled([
        loadVaultAndKeys(opts),
        loadSettingsSection(opts),
        loadActivitySection(opts),
        loadProvidersSection(opts),
      ]);
      setRefreshing(false);
    },
    [loadVaultAndKeys, loadSettingsSection, loadActivitySection, loadProvidersSection],
  );

  useEffect(() => {
    if (skipInitialFetch) return;
    void loadAll();
  }, [loadAll, skipInitialFetch]);

  const vaultDisabled = vaultInfo?.enabled === false;
  const vaultDisabledMessage =
    vaultInfo?.reason ??
    'KEY_VAULT_MASTER_KEY is not configured on this server.';
  const maxKeysLimit = limits.maxKeysPerOwner || KEY_VAULT_MAX_KEYS;

  const parsedDraft = useMemo(
    () => parseKeyLines(draftKeysText, maxKeysLimit),
    [draftKeysText, maxKeysLimit],
  );

  const statusSummary = useMemo(
    () =>
      computeVaultStatusSummary(keys, settings, {
        loading: keysLoading && !vaultDisabled && !keysError,
        vaultDisabled,
        vaultReason: vaultInfo?.reason ?? null,
        error: !vaultDisabled ? keysError : null,
        nowMs,
      }),
    [keys, settings, keysLoading, vaultDisabled, vaultInfo?.reason, keysError, nowMs],
  );

  const visibleKeys = useMemo(
    () =>
      filterAndSortKeys(keys, {
        search: searchQuery,
        statusFilter,
        sortBy,
        nowMs,
      }),
    [keys, searchQuery, statusFilter, sortBy, nowMs],
  );

  const setKeyBusy = (keyId: string, busy: boolean) => {
    setBusyKeyIds((prev) => {
      const next = new Set(prev);
      if (busy) next.add(keyId);
      else next.delete(keyId);
      return next;
    });
  };

  const handleSelectProviderTab = (provider: KeyVaultProvider) => {
    setProviderTab(provider);
    setCompatibilityMode(PROVIDER_META[provider].defaultMode);
    setCustomBaseUrl('');
    setValidatePreview(null);
    setAddError(null);
  };

  const handleValidateCandidate = async () => {
    if (testingCandidate || adding || vaultDisabled) return;
    const { lines } = parseKeyLines(draftKeysText, maxKeysLimit);
    if (lines.length === 0) {
      setAddError('Enter an API key above before testing the connection.');
      return;
    }
    setTestingCandidate(true);
    setAddError(null);
    setValidatePreview(null);
    try {
      const cleanBaseUrl = customBaseUrl.trim();
      const result = await runValidateCandidateKey({
        provider: providerTab,
        apiKey: lines[0]!,
        ...(PROVIDER_META[providerTab].supportsCustomEndpoint
          ? {
              compatibilityMode,
              ...(cleanBaseUrl ? { baseUrl: cleanBaseUrl } : {}),
            }
          : {}),
      });
      setValidatePreview(result);
    } catch (error) {
      setAddError(
        error instanceof Error ? error.message : 'Connection validation failed.',
      );
    } finally {
      setTestingCandidate(false);
    }
  };

  const handleAddSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (adding || vaultDisabled) return;

    const { lines } = parseKeyLines(draftKeysText, maxKeysLimit);
    const trimmedLabelPrefix = labelPrefix.trim();
    const cleanBaseUrl = customBaseUrl.trim();
    const activeProviderName = getProviderDisplayName(providerTab, true);

    // Security requirement: ALWAYS clear the key field immediately on submit,
    // even if validation or network request fails.
    setDraftKeysText('');
    setValidatePreview(null);
    if (textareaRef.current) {
      textareaRef.current.value = '';
    }

    if (lines.length === 0) {
      setAddError('Paste at least one API key (one per line) before submitting.');
      return;
    }

    setAdding(true);
    setAddError(null);
    setAddResults([]);

    try {
      const endpointOpts = PROVIDER_META[providerTab].supportsCustomEndpoint
        ? {
            compatibilityMode,
            ...(cleanBaseUrl ? { baseUrl: cleanBaseUrl } : {}),
          }
        : {};

      if (lines.length <= 15) {
        // Line-by-line validation provides real per-line progress without exceeding rate limits (30/min).
        const collected: BulkAddLineOutcome[] = [];
        for (let idx = 0; idx < lines.length; idx += 1) {
          const singleKey = lines[idx]!;
          const lineNumber = idx + 1;
          setAddProgress({
            completed: idx,
            total: lines.length,
            message: `Validating key ${lineNumber} of ${lines.length} with ${activeProviderName}…`,
          });

          const computedLabel = trimmedLabelPrefix
            ? lines.length > 1
              ? `${trimmedLabelPrefix} #${lineNumber}`.slice(0, 80)
              : trimmedLabelPrefix.slice(0, 80)
            : undefined;

          const res = await submitAddApiKeys({
            provider: providerTab,
            keys: [singleKey],
            ...(computedLabel ? { label: computedLabel } : {}),
            ...endpointOpts,
          });
          if (res.vault) setVaultInfo(res.vault);
          const item = res.results?.[0];
          if (item) {
            collected.push({ ...item, line: lineNumber });
            setAddResults([...collected]);
          }
        }
        setAddProgress({
          completed: lines.length,
          total: lines.length,
          message: `Completed validation for ${lines.length} ${lines.length === 1 ? 'key' : 'keys'}.`,
        });
      } else {
        setAddProgress({
          completed: 0,
          total: lines.length,
          message: `Validating ${lines.length} keys on the server (4 concurrent checks, up to 8s timeout each)…`,
        });
        const res = await submitAddApiKeys({
          provider: providerTab,
          keys: lines,
          ...(trimmedLabelPrefix ? { label: trimmedLabelPrefix.slice(0, 80) } : {}),
          ...endpointOpts,
        });
        if (res.vault) setVaultInfo(res.vault);
        setAddResults(Array.isArray(res.results) ? res.results : []);
        setAddProgress({
          completed: lines.length,
          total: lines.length,
          message: `Completed validation for ${lines.length} keys.`,
        });
      }

      setLabelPrefix('');
      setCustomBaseUrl('');
      await loadAll({ background: true });
    } catch (error) {
      if (
        error instanceof ApiKeysHttpError &&
        (error.status === 503 ||
          error.code === 'key_vault_disabled' ||
          error.code === 'key_vault_db_unavailable')
      ) {
        setVaultInfo(
          error.vault ?? {
            enabled: false,
            reason: error.message,
            storage: vaultInfo?.storage ?? 'persistent',
            devKey: vaultInfo?.devKey ?? false,
          },
        );
      } else {
        setAddError(
          error instanceof Error ? error.message : 'Failed to validate keys.',
        );
      }
    } finally {
      setAdding(false);
    }
  };

  const handleUpdateSettings = async (patch: {
    strategy?: KeySelectionStrategy;
    fallbackPolicy?: KeyFallbackPolicy;
  }) => {
    if (savingSettings || vaultDisabled) return;
    setSavingSettings(true);
    setSettingsFeedback(null);
    try {
      const res = await saveApiKeySettings(patch);
      if (res.vault) setVaultInfo(res.vault);
      setSettings(res.settings);
      setSettingsError(null);
      setSettingsFeedback('Rotation settings saved.');
    } catch (error) {
      setActionBanner({
        tone: 'error',
        text:
          error instanceof Error
            ? error.message
            : 'Could not save rotation settings.',
      });
    } finally {
      setSavingSettings(false);
    }
  };

  const handleToggleEnabled = async (key: PublicVaultKey) => {
    const currentlyDisabled = key.status === 'disabled';
    setKeyBusy(key.id, true);
    setActionBanner(null);
    try {
      await patchApiKey(key.id, { enabled: currentlyDisabled });
      setActionBanner({
        tone: 'success',
        text: currentlyDisabled
          ? `Enabled "${key.label}".`
          : `Disabled "${key.label}".`,
      });
      await loadAll({ background: true });
    } catch (error) {
      setActionBanner({
        tone: 'error',
        text:
          error instanceof Error
            ? error.message
            : 'Could not update key state.',
      });
    } finally {
      setKeyBusy(key.id, false);
    }
  };

  const handleTestKey = async (key: PublicVaultKey) => {
    setKeyBusy(key.id, true);
    setActionBanner(null);
    try {
      const result = await runTestApiKey(key.id);
      const outcomeStatus = result?.status ?? 'network-error';
      setActionBanner({
        tone: outcomeStatus === 'healthy' ? 'success' : 'error',
        text:
          outcomeStatus === 'healthy'
            ? `"${key.label}" (...${key.last4}) is healthy.`
            : `"${key.label}" check returned ${outcomeStatus}${result?.reason ? `: ${result.reason}` : ''}`,
      });
      await loadAll({ background: true });
    } catch (error) {
      setActionBanner({
        tone: 'error',
        text:
          error instanceof Error ? error.message : 'Failed to test API key.',
      });
    } finally {
      setKeyBusy(key.id, false);
    }
  };

  const handleSaveRename = async (keyId: string) => {
    const clean = editingLabel.trim();
    if (!clean) {
      setActionBanner({ tone: 'error', text: 'Key label cannot be empty.' });
      return;
    }
    setKeyBusy(keyId, true);
    setActionBanner(null);
    try {
      await patchApiKey(keyId, { label: clean });
      setEditingKeyId(null);
      setEditingLabel('');
      setActionBanner({ tone: 'success', text: `Renamed key to "${clean}".` });
      await loadAll({ background: true });
    } catch (error) {
      setActionBanner({
        tone: 'error',
        text: error instanceof Error ? error.message : 'Failed to rename key.',
      });
    } finally {
      setKeyBusy(keyId, false);
    }
  };

  const openEditModal = (key: PublicVaultKey) => {
    setEditingModalKey(key);
    setEditModalLabel(key.label);
    setEditModalApiKey('');
    setEditModalShowSecret(false);
    setEditModalCompatibilityMode(
      key.compatibilityMode ?? PROVIDER_META[key.provider]?.defaultMode ?? 'native',
    );
    setEditModalBaseUrl(key.baseUrl ?? '');
  };

  const handleSaveEditModal = async (event: FormEvent) => {
    event.preventDefault();
    if (!editingModalKey || editModalSaving) return;
    const cleanLabel = editModalLabel.trim();
    if (!cleanLabel) {
      setActionBanner({ tone: 'error', text: 'Key label cannot be empty.' });
      return;
    }
    const target = editingModalKey;
    const cleanSecret = editModalApiKey.trim();
    const cleanBaseUrl = editModalBaseUrl.trim();
    setEditModalApiKey('');
    setEditModalSaving(true);
    setKeyBusy(target.id, true);
    setActionBanner(null);
    try {
      await patchApiKey(target.id, {
        label: cleanLabel,
        ...(cleanSecret ? { apiKey: cleanSecret, validateAfterUpdate: true } : {}),
        ...(PROVIDER_META[target.provider]?.supportsCustomEndpoint
          ? {
              compatibilityMode: editModalCompatibilityMode,
              baseUrl: cleanBaseUrl || null,
            }
          : {}),
      });
      setEditingModalKey(null);
      setActionBanner({
        tone: 'success',
        text: cleanSecret
          ? `Rotated and validated API key for "${cleanLabel}".`
          : `Updated settings for "${cleanLabel}".`,
      });
      await loadAll({ background: true });
    } catch (error) {
      setActionBanner({
        tone: 'error',
        text: error instanceof Error ? error.message : 'Failed to update API key.',
      });
    } finally {
      setEditModalSaving(false);
      setKeyBusy(target.id, false);
    }
  };

  const handleConfirmRevokeKey = async () => {
    if (!pendingRevokeKey) return;
    const target = pendingRevokeKey;
    setKeyBusy(target.id, true);
    setActionBanner(null);
    try {
      await runRevokeApiKey(target.id);
      setPendingRevokeKey(null);
      setActionBanner({
        tone: 'success',
        text: `Revoked "${target.label}" (...${target.last4}). It can no longer be leased by any model request.`,
      });
      await loadAll({ background: true });
    } catch (error) {
      setActionBanner({
        tone: 'error',
        text: error instanceof Error ? error.message : 'Failed to revoke key.',
      });
    } finally {
      setKeyBusy(target.id, false);
    }
  };

  const handleConfirmDeleteSingle = async () => {
    if (!pendingDeleteKey) return;
    const target = pendingDeleteKey;
    setKeyBusy(target.id, true);
    setActionBanner(null);
    try {
      await removeApiKey(target.id);
      setPendingDeleteKey(null);
      setSelectedIds((prev) => {
        const next = new Set(prev);
        next.delete(target.id);
        return next;
      });
      setActionBanner({
        tone: 'success',
        text: `Permanently deleted "${target.label}" (...${target.last4}).`,
      });
      await loadAll({ background: true });
    } catch (error) {
      setActionBanner({
        tone: 'error',
        text: error instanceof Error ? error.message : 'Failed to delete key.',
      });
    } finally {
      setKeyBusy(target.id, false);
    }
  };

  const handleBulkToggle = async (enabled: boolean) => {
    const ids = Array.from(selectedIds);
    if (ids.length === 0 || bulkBusy) return;
    setBulkBusy(true);
    setActionBanner(null);
    try {
      for (const id of ids) {
        await patchApiKey(id, { enabled });
      }
      setActionBanner({
        tone: 'success',
        text: `${enabled ? 'Enabled' : 'Disabled'} ${ids.length} selected ${ids.length === 1 ? 'key' : 'keys'}.`,
      });
      setSelectedIds(new Set());
      await loadAll({ background: true });
    } catch (error) {
      setActionBanner({
        tone: 'error',
        text:
          error instanceof Error ? error.message : 'Bulk update failed.',
      });
    } finally {
      setBulkBusy(false);
    }
  };

  const handleBulkDeleteConfirmed = async () => {
    const ids = Array.from(selectedIds);
    if (ids.length === 0 || bulkBusy) return;
    setBulkBusy(true);
    setActionBanner(null);
    try {
      for (const id of ids) {
        await removeApiKey(id);
      }
      setPendingBulkDeleteOpen(false);
      setSelectedIds(new Set());
      setActionBanner({
        tone: 'success',
        text: `Permanently deleted ${ids.length} selected ${ids.length === 1 ? 'key' : 'keys'}.`,
      });
      await loadAll({ background: true });
    } catch (error) {
      setActionBanner({
        tone: 'error',
        text: error instanceof Error ? error.message : 'Bulk deletion failed.',
      });
    } finally {
      setBulkBusy(false);
    }
  };

  const handleDeleteAllKeys = async (event: FormEvent) => {
    event.preventDefault();
    if (deleteAllConfirmText !== 'DELETE' || deletingAll || vaultDisabled) return;
    setDeletingAll(true);
    setActionBanner(null);
    try {
      const res = await removeAllApiKeys();
      const deletedCount = res?.deletedCount ?? 0;
      setDeleteAllConfirmText('');
      setSelectedIds(new Set());
      setActionBanner({
        tone: 'success',
        text: `Deleted ${deletedCount} ${deletedCount === 1 ? 'key' : 'keys'} permanently.`,
      });
      await loadAll({ background: true });
    } catch (error) {
      setActionBanner({
        tone: 'error',
        text:
          error instanceof Error
            ? error.message
            : 'Could not delete all keys.',
      });
    } finally {
      setDeletingAll(false);
    }
  };

  const toggleSelectAllVisible = () => {
    const visibleIds = visibleKeys.map((k) => k.id);
    const allSelected =
      visibleIds.length > 0 && visibleIds.every((id) => selectedIds.has(id));
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allSelected) {
        for (const id of visibleIds) next.delete(id);
      } else {
        for (const id of visibleIds) next.add(id);
      }
      return next;
    });
  };

  const toggleSelectOne = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const allVisibleSelected =
    visibleKeys.length > 0 && visibleKeys.every((k) => selectedIds.has(k.id));

  const addSummary = useMemo(() => {
    const summary = {
      added: 0,
      invalid: 0,
      duplicate: 0,
      validButRateLimited: 0,
      networkError: 0,
    };
    for (const r of addResults) {
      if (!r) continue;
      if (r.status === 'added') summary.added += 1;
      else if (r.status === 'invalid') summary.invalid += 1;
      else if (r.status === 'duplicate') summary.duplicate += 1;
      else if (r.status === 'valid-but-rate-limited')
        summary.validButRateLimited += 1;
      else if (r.status === 'network-error') summary.networkError += 1;
    }
    return summary;
  }, [addResults]);

  const anySectionLoading = keysLoading || settingsLoading || activityLoading;

  return (
    <main className="ak-page" data-testid="page-api-keys">
      <header className="ak-header">
        <div className="ak-header-left">
          <Link
            href="/"
            className="file-explorer-back"
            aria-label="Back to workspace"
            data-testid="link-api-keys-back-workspace"
          >
            <AppIcon name="chrome.back" size={15} />
            <span>Workspace</span>
          </Link>
          <span className="file-explorer-divider" aria-hidden="true" />
          <div className="ak-title-group">
            <div className="ak-header-mark" aria-hidden="true">
              <AppIcon name="chrome.key" size={17} />
            </div>
            <div className="ak-title-copy">
              <span
                className="repo-kicker"
                title={user?.email ? `API KEY VAULT · ${user.email}` : 'API KEY VAULT'}
              >
                <AppIcon name="chrome.lock" size={11} />
                <span className="ak-kicker-text">
                  API KEY VAULT{user?.email ? ` · ${user.email}` : ''}
                </span>
              </span>
              <h1>AI keys</h1>
            </div>
          </div>
        </div>

        <div className="ak-header-right">
          <p
            className={`ak-status-line is-${statusSummary.mode}`}
            role="status"
            aria-live="polite"
            data-testid="text-api-keys-status-line"
          >
            <span className="ak-status-dot" aria-hidden="true" />
            <span>{statusSummary.headline}</span>
          </p>
          <button
            type="button"
            className="ak-secondary-btn"
            onClick={() => void loadAll({ background: true })}
            disabled={anySectionLoading || refreshing}
            aria-label="Refresh API keys"
            data-testid="button-refresh-api-keys"
          >
            {refreshing ? (
              <AnimatedIcon
                name="chrome.refresh"
                state="running"
                mode="loop"
                size={14}
              />
            ) : (
              <AppIcon name="chrome.refresh" size={14} />
            )}
            <span>Refresh</span>
          </button>
        </div>
      </header>

      <div className="ak-container">
        {/* Persistent environment banners (DEV vault key / temporary storage) */}
        {vaultInfo?.devKey && (
          <div
            className="ak-env-banner is-dev"
            role="status"
            data-testid="banner-dev-vault-key"
          >
            <AppIcon name="chrome.shield" size={16} />
            <div className="ak-env-banner-copy">
              <strong>DEV vault key (not for production)</strong>
              <span>
                Using an auto-generated local 32-byte key stored in{' '}
                <code>.cosmic-data/.dev-key-vault-master.key</code> (0600). Set{' '}
                <code>KEY_VAULT_MASTER_KEY</code> in your environment before
                deploying to production.
              </span>
            </div>
          </div>
        )}

        {vaultInfo?.storage === 'temporary' && (
          <div
            className="ak-env-banner is-warning"
            role="status"
            data-testid="banner-temporary-storage"
          >
            <AppIcon name="states.warning" size={16} />
            <div className="ak-env-banner-copy">
              <strong>
                Temporary storage: keys will be lost when the server restarts
              </strong>
              <span>
                <code>DATABASE_URL</code> is not configured, so the vault is using
                the temporary local fallback. Configure PostgreSQL and run{' '}
                <code>npm run db:migrate</code> for durable storage.
              </span>
            </div>
          </div>
        )}

        {/* Top-level API error banner when vault endpoint is unreachable (never hides the page layout or Add panel) */}
        {!keysLoading && !vaultDisabled && keysError && (
          <section
            className="ak-card ak-error-state"
            role="alert"
            data-testid="error-api-keys"
          >
            <div className="ak-state-icon is-danger" aria-hidden="true">
              <AppIcon name="states.warning" size={20} />
            </div>
            <div className="ak-state-copy">
              <h2>Could not load API keys</h2>
              <p>{keysError}</p>
              <div className="ak-state-actions">
                <button
                  type="button"
                  className="ak-primary-btn"
                  onClick={() => void loadAll()}
                  data-testid="button-retry-api-keys"
                >
                  <AppIcon name="chrome.refresh" size={14} />
                  <span>Retry</span>
                </button>
              </div>
            </div>
          </section>
        )}

        {actionBanner && (
          <div
            className={`ak-banner is-${actionBanner.tone}`}
            role="status"
            aria-live="polite"
            data-testid="banner-api-keys-action"
          >
            <AppIcon
              name={
                actionBanner.tone === 'success'
                  ? 'chrome.checkCircle'
                  : 'states.warning'
              }
              size={15}
            />
            <span>{actionBanner.text}</span>
            <button
              type="button"
              className="ak-banner-close"
              onClick={() => setActionBanner(null)}
              aria-label="Dismiss notification"
            >
              <AppIcon name="chrome.close" size={13} />
            </button>
          </div>
        )}

        {/* 2. Trust panel (always renders) */}
        <section
          className="ak-card ak-trust-panel"
          aria-labelledby="ak-trust-heading"
          data-testid="panel-trust"
        >
          <div className="ak-section-head">
            <div>
              <span className="ak-kicker">
                <AppIcon name="chrome.shield" size={12} /> HOW YOUR KEYS ARE HANDLED
              </span>
              <h2 id="ak-trust-heading">Security and trust guarantees</h2>
            </div>
          </div>

          <ul className="ak-trust-grid">
            {TRUST_PANEL_ITEMS.map((item) => (
              <li key={item.id} className="ak-trust-item">
                <AppIcon name="chrome.lock" size={14} className="ak-trust-icon" />
                <div>
                  <strong>{item.title}</strong>
                  <p>{item.detail}</p>
                </div>
              </li>
            ))}
          </ul>

          <div className="ak-honest-limit" data-testid="text-trust-honest-limit">
            <AppIcon name="states.warning" size={15} />
            <p>
              <strong>Honest trust limit:</strong> {TRUST_HONEST_LIMIT}
            </p>
          </div>
        </section>

        {/* 3. Add keys + 4. Rotation settings grid (ALWAYS renders) */}
        <div className="ak-top-grid">
          <section
            className={`ak-card ${vaultDisabled ? 'is-panel-disabled' : ''}`}
            aria-labelledby="ak-add-heading"
            data-testid="panel-add-keys"
          >
            <div className="ak-section-head">
              <div>
                <span className="ak-kicker">
                  <AppIcon name="chrome.plus" size={12} /> ADD KEYS
                </span>
                <h2 id="ak-add-heading">Add and validate API keys</h2>
              </div>
              <span className="ak-counter-tag">
                {keys.length} / {maxKeysLimit} stored
              </span>
            </div>

            {vaultDisabled && (
              <div
                className="ak-vault-disabled-inline"
                role="region"
                aria-labelledby="vault-not-configured-title"
                data-testid="panel-vault-not-configured"
              >
                <div className="ak-vault-disabled-head">
                  <AppIcon name="chrome.shield" size={16} />
                  <div>
                    <h3 id="vault-not-configured-title">
                      API Key Vault is disabled
                    </h3>
                    <p>{vaultDisabledMessage}</p>
                  </div>
                </div>
                <ol className="ak-setup-steps">
                  <li>
                    Generate a 32-byte base64 master key:{' '}
                    <code>openssl rand -base64 32</code>
                  </li>
                  <li>
                    Set <code>KEY_VAULT_MASTER_KEY</code> in your server
                    environment (never commit it to git).
                  </li>
                  <li>
                    If using PostgreSQL, run <code>npm run db:migrate</code> and
                    restart the server.
                  </li>
                </ol>
                <div className="ak-state-actions">
                  <button
                    type="button"
                    className="ak-secondary-btn"
                    onClick={() => void loadAll()}
                    data-testid="button-retry-vault-config"
                  >
                    <AppIcon name="chrome.refresh" size={14} />
                    <span>Check again</span>
                  </button>
                </div>
              </div>
            )}

            <fieldset
              className="ak-add-fieldset"
              disabled={adding || vaultDisabled}
            >
              <div
                className="ak-provider-tabs"
                role="tablist"
                aria-label="Provider"
              >
                {KEY_VAULT_PROVIDERS.map((provider) => (
                  <button
                    key={provider}
                    type="button"
                    role="tab"
                    aria-selected={providerTab === provider}
                    className={`ak-provider-tab ${providerTab === provider ? 'is-active' : ''}`}
                    onClick={() => handleSelectProviderTab(provider)}
                    disabled={adding || vaultDisabled}
                    data-testid={`tab-provider-${provider}`}
                  >
                    <ProviderIcon provider={provider} colored size={15} />
                    <span>{PROVIDER_META[provider].shortName}</span>
                  </button>
                ))}
              </div>

              <form
                className="ak-add-form"
                autoComplete="off"
                onSubmit={(e) => void handleAddSubmit(e)}
              >
                <div className="ak-field">
                  <label htmlFor="ak-label-prefix">
                    Optional label prefix
                  </label>
                  <input
                    id="ak-label-prefix"
                    name="api-key-label-prefix"
                    type="text"
                    value={labelPrefix}
                    onChange={(e) => setLabelPrefix(e.target.value)}
                    placeholder="e.g. Production Key (multiple keys become #1, #2…)"
                    maxLength={64}
                    autoComplete="off"
                    spellCheck={false}
                    autoCorrect="off"
                    autoCapitalize="off"
                    data-1p-ignore="true"
                    data-lpignore="true"
                    data-form-type="other"
                    disabled={adding || vaultDisabled}
                    data-testid="input-label-prefix"
                  />
                </div>

                <div className="ak-field">
                  <div className="ak-field-label-row">
                    <label htmlFor="ak-keys-textarea">
                      {PROVIDER_META[providerTab].displayName} API keys (one per line, up to {maxKeysLimit})
                    </label>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        className="ak-ghost-btn text-xs"
                        onClick={() => setShowDraftKeys((v) => !v)}
                        data-testid="button-toggle-show-draft-keys"
                      >
                        {showDraftKeys ? 'Hide' : 'Show'}
                      </button>
                      <span className="ak-line-count">
                        {parsedDraft.lines.length} / {maxKeysLimit} lines
                      </span>
                    </div>
                  </div>
                  <textarea
                    ref={textareaRef}
                    id="ak-keys-textarea"
                    name="vault-key-lines"
                    rows={4}
                    value={draftKeysText}
                    onChange={(e) => {
                      setDraftKeysText(e.target.value);
                      setValidatePreview(null);
                    }}
                    placeholder={`${PROVIDER_META[providerTab].placeholder}\n${PROVIDER_META[providerTab].placeholder}`}
                    className={!showDraftKeys ? 'ak-textarea-masked' : undefined}
                    autoComplete="off"
                    spellCheck={false}
                    autoCorrect="off"
                    autoCapitalize="off"
                    data-1p-ignore="true"
                    data-lpignore="true"
                    data-form-type="other"
                    disabled={adding || vaultDisabled}
                    data-testid="textarea-add-keys"
                  />
                  {parsedDraft.truncatedCount > 0 && (
                    <p className="ak-field-hint is-warning">
                      Only the first {maxKeysLimit} non-empty lines will
                      be submitted ({parsedDraft.truncatedCount} extra lines
                      ignored).
                    </p>
                  )}
                  <p className="ak-field-hint">
                    Keys are encrypted server-side and cleared from input immediately on submit.
                  </p>
                </div>

                {PROVIDER_META[providerTab].supportsCustomEndpoint && (
                  <div className="rounded-lg border border-[var(--line)] bg-[var(--surface-1)] p-3 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-[var(--text)]">
                        Compatibility &amp; custom endpoint (optional)
                      </span>
                      <button
                        type="button"
                        className="ak-ghost-btn text-xs"
                        onClick={() => setShowEndpointOptions((v) => !v)}
                        data-testid="button-toggle-endpoint-options"
                      >
                        {showEndpointOptions ? 'Hide' : 'Configure'}
                      </button>
                    </div>
                    {showEndpointOptions && (
                      <div className="mt-3 flex flex-col gap-2.5">
                        <div className="ak-field">
                          <label htmlFor="ak-compatibility-mode">API Protocol Mode</label>
                          <select
                            id="ak-compatibility-mode"
                            value={compatibilityMode}
                            onChange={(e) =>
                              setCompatibilityMode(e.target.value as ProviderCompatibilityMode)
                            }
                            data-testid="select-compatibility-mode"
                          >
                            {PROVIDER_META[providerTab].supportedModes.map((mode) => (
                              <option key={mode} value={mode}>
                                {mode === 'native'
                                  ? `Native (${PROVIDER_META[providerTab].shortName})`
                                  : mode === 'openai_compatible'
                                    ? 'OpenAI-Compatible (/v1)'
                                    : 'Anthropic-Compatible (/v1/messages)'}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div className="ak-field">
                          <label htmlFor="ak-custom-base-url">Custom HTTPS Base URL (optional)</label>
                          <input
                            id="ak-custom-base-url"
                            type="url"
                            value={customBaseUrl}
                            onChange={(e) => setCustomBaseUrl(e.target.value)}
                            placeholder={PROVIDER_META[providerTab].defaultBaseUrl}
                            data-testid="input-custom-base-url"
                          />
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {addError && (
                  <div
                    className="ak-inline-alert is-error"
                    role="alert"
                    data-testid="alert-add-keys-error"
                  >
                    <AppIcon name="states.warning" size={14} />
                    <span>{addError}</span>
                  </div>
                )}

                {validatePreview && (
                  <div
                    className={`ak-inline-alert ${validatePreview.status === 'healthy' ? 'is-success' : 'is-error'}`}
                    role="status"
                    data-testid="panel-validate-candidate-result"
                  >
                    <AppIcon
                      name={
                        validatePreview.status === 'healthy'
                          ? 'chrome.checkCircle'
                          : 'states.warning'
                      }
                      size={14}
                    />
                    <div className="flex flex-col gap-1">
                      <span>
                        <strong>
                          {getProviderDisplayName(validatePreview.provider, true)} (…
                          {validatePreview.last4})
                        </strong>
                        : {validatePreview.status}
                        {validatePreview.reason ? ` — ${validatePreview.reason}` : ''}
                      </span>
                      {validatePreview.availableModels.length > 0 && (
                        <span className="text-[11px] opacity-85">
                          Discovered {validatePreview.availableModels.length} model(s):{' '}
                          {validatePreview.availableModels
                            .slice(0, 5)
                            .map((m) => m.id)
                            .join(', ')}
                          {validatePreview.availableModels.length > 5 ? '…' : ''}
                        </span>
                      )}
                    </div>
                  </div>
                )}

                <div className="ak-add-actions flex flex-wrap gap-2">
                  <button
                    type="button"
                    className="ak-secondary-btn"
                    disabled={
                      testingCandidate ||
                      adding ||
                      vaultDisabled ||
                      parsedDraft.lines.length === 0
                    }
                    onClick={() => void handleValidateCandidate()}
                    data-testid="button-test-connection"
                  >
                    <AppIcon name="chrome.refresh" size={14} />
                    <span>{testingCandidate ? 'Testing…' : 'Test connection'}</span>
                  </button>
                  <button
                    type="submit"
                    className="ak-primary-btn"
                    disabled={adding || vaultDisabled || parsedDraft.lines.length === 0}
                    data-testid="button-add-and-validate"
                  >
                    {adding ? (
                      <AnimatedIcon
                        name="states.running"
                        state="running"
                        mode="loop"
                        size={14}
                      />
                    ) : (
                      <AppIcon name="chrome.check" size={14} />
                    )}
                    <span>{adding ? 'Validating…' : 'Add and validate'}</span>
                  </button>
                </div>
              </form>
            </fieldset>

            {addProgress && (
              <div
                className="ak-progress-box"
                role="status"
                aria-live="polite"
                data-testid="progress-add-keys"
              >
                <div className="ak-progress-meta">
                  <span>{addProgress.message}</span>
                  <span>
                    {addProgress.completed}/{addProgress.total}
                  </span>
                </div>
                <div className="ak-progress-track">
                  <div
                    className="ak-progress-fill"
                    style={{
                      width: `${addProgress.total > 0 ? Math.round((addProgress.completed / addProgress.total) * 100) : 0}%`,
                    }}
                  />
                </div>
              </div>
            )}

            {addResults.length > 0 && (
              <div
                className="ak-results-wrap"
                data-testid="table-add-results"
              >
                <div className="ak-results-summary">
                  <span>Added: {addSummary.added}</span>
                  <span>Invalid: {addSummary.invalid}</span>
                  <span>Duplicate: {addSummary.duplicate}</span>
                  {addSummary.validButRateLimited > 0 && (
                    <span>
                      Rate-limited: {addSummary.validButRateLimited}
                    </span>
                  )}
                  {addSummary.networkError > 0 && (
                    <span>Network error: {addSummary.networkError}</span>
                  )}
                </div>
                <div className="ak-results-table-scroll">
                  <table className="ak-results-table">
                    <thead>
                      <tr>
                        <th>Line</th>
                        <th>Hint</th>
                        <th>Result</th>
                        <th>Detail</th>
                      </tr>
                    </thead>
                    <tbody>
                      {addResults.map((outcome) => (
                        <tr
                          key={`add-res-${outcome.line}-${outcome.status}`}
                          data-testid={`row-add-result-${outcome.line}`}
                        >
                          <td className="ak-mono">#{outcome.line}</td>
                          <td className="ak-mono">
                            {outcome.last4 ? `...${outcome.last4}` : '—'}
                          </td>
                          <td>
                            <AddOutcomeBadge status={outcome.status} />
                          </td>
                          <td className="ak-results-detail-cell">
                            {outcome.reason ??
                              (outcome.status === 'added'
                                ? 'Verified and saved'
                                : '—')}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </section>

          {/* 4. Rotation settings (independent loading & error + Retry) */}
          <section
            className="ak-card"
            aria-labelledby="ak-rotation-heading"
            data-testid="panel-rotation-settings"
          >
            <div className="ak-section-head">
              <div>
                <span className="ak-kicker">
                  <AppIcon name="chrome.sliders" size={12} /> POOL &amp; ROTATION
                </span>
                <h2 id="ak-rotation-heading">Rotation strategy</h2>
              </div>
              {settingsFeedback && (
                <span className="ak-saved-pill" role="status">
                  <AppIcon name="chrome.check" size={12} />
                  <span>{settingsFeedback}</span>
                </span>
              )}
            </div>

            {settingsLoading && !settings ? (
              <div
                className="ak-section-skeleton"
                aria-label="Loading rotation settings"
                data-testid="skeleton-settings"
              >
                <div className="ak-skeleton-block" />
              </div>
            ) : settingsError && !vaultDisabled ? (
              <div
                className="ak-section-error"
                role="alert"
                data-testid="error-settings-section"
              >
                <AppIcon name="states.warning" size={16} />
                <div className="ak-section-error-copy">
                  <strong>Could not load rotation settings</strong>
                  <span>{settingsError}</span>
                </div>
                <button
                  type="button"
                  className="ak-secondary-btn"
                  onClick={() => void loadSettingsSection()}
                  data-testid="button-retry-settings"
                >
                  <AppIcon name="chrome.refresh" size={13} />
                  <span>Retry</span>
                </button>
              </div>
            ) : (
              <>
                <fieldset
                  className="ak-radio-group"
                  disabled={savingSettings || !settings || vaultDisabled}
                >
                  <legend className="ak-fieldset-legend">Selection strategy</legend>
                  {STRATEGY_OPTIONS.map((option) => (
                    <label
                      key={option.value}
                      className={`ak-radio-option ${settings?.strategy === option.value ? 'is-selected' : ''}`}
                    >
                      <input
                        type="radio"
                        name="key-selection-strategy"
                        value={option.value}
                        checked={settings?.strategy === option.value}
                        onChange={() =>
                          void handleUpdateSettings({ strategy: option.value })
                        }
                        data-testid={`radio-strategy-${option.value}`}
                      />
                      <div>
                        <strong>{option.label}</strong>
                        <span>{option.description}</span>
                      </div>
                    </label>
                  ))}
                </fieldset>

                <fieldset
                  className="ak-radio-group"
                  disabled={savingSettings || !settings || vaultDisabled}
                >
                  <legend className="ak-fieldset-legend">
                    If all my keys fail (or none are enabled)
                  </legend>
                  <label
                    className={`ak-radio-option ${settings?.fallbackPolicy === 'strict_user_only' ? 'is-selected' : ''}`}
                  >
                    <input
                      type="radio"
                      name="key-fallback-policy"
                      value="strict_user_only"
                      checked={settings?.fallbackPolicy === 'strict_user_only'}
                      onChange={() =>
                        void handleUpdateSettings({
                          fallbackPolicy: 'strict_user_only',
                        })
                      }
                      data-testid="radio-fallback-strict"
                    />
                    <div>
                      <strong>Stop and tell me</strong>
                      <span>
                        Never fall back to shared platform keys, even when you
                        have no enabled personal keys.
                      </span>
                    </div>
                  </label>

                  <label
                    className={`ak-radio-option ${settings?.fallbackPolicy === 'platform_when_empty' ? 'is-selected' : ''} ${settings && !settings.allowPlatformKeys ? 'is-disabled' : ''}`}
                  >
                    <input
                      type="radio"
                      name="key-fallback-policy"
                      value="platform_when_empty"
                      checked={settings?.fallbackPolicy === 'platform_when_empty'}
                      disabled={
                        savingSettings ||
                        !settings ||
                        !settings.allowPlatformKeys ||
                        vaultDisabled
                      }
                      onChange={() =>
                        void handleUpdateSettings({
                          fallbackPolicy: 'platform_when_empty',
                        })
                      }
                      data-testid="radio-fallback-platform"
                    />
                    <div>
                      <strong>
                        Use shared keys when none of yours are enabled
                      </strong>
                      <span>
                        {settings && !settings.allowPlatformKeys
                          ? 'Disabled by server administrator (ALLOW_PLATFORM_KEYS=false).'
                          : 'While you have at least one enabled key, failures or rate limits pause and report honestly rather than silently using shared keys.'}
                      </span>
                    </div>
                  </label>
                </fieldset>
              </>
            )}

            <div className="ak-quota-tip" data-testid="text-quota-tip">
              <AppIcon name="chrome.sparkles" size={14} />
              <p>
                Tip: Gemini keys created inside the same Google Cloud
                project share a single quota. Spread keys across separate
                projects to avoid simultaneous rate limits.
              </p>
            </div>
          </section>
        </div>

        {/* 4b. Provider health & discovered models overview */}
        <section
          className="ak-card"
          aria-labelledby="ak-provider-health-heading"
          data-testid="panel-provider-health"
        >
          <div className="ak-section-head">
            <div>
              <span className="ak-kicker">
                <AppIcon name="chrome.activity" size={12} /> UNIVERSAL AI PROVIDERS
              </span>
              <h2 id="ak-provider-health-heading">Provider health &amp; available models</h2>
            </div>
            {providersLoading && <span className="ak-muted text-xs">Checking…</span>}
          </div>
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3">
            {(providersSummary.length > 0
              ? providersSummary
              : KEY_VAULT_PROVIDERS.map((p) => ({
                  provider: p,
                  displayName: PROVIDER_META[p].displayName,
                  defaultBaseUrl: PROVIDER_META[p].defaultBaseUrl,
                  supportedCompatibilityModes: PROVIDER_META[p].supportedModes,
                  activeKeyCount: keys.filter(
                    (k) => k.provider === p && k.status !== 'disabled' && k.status !== 'revoked',
                  ).length,
                  healthyKeyCount: keys.filter((k) => k.provider === p && k.status === 'healthy').length,
                  revokedKeyCount: keys.filter((k) => k.provider === p && k.status === 'revoked').length,
                  hasPlatformKey: false,
                  circuitState: 'closed' as const,
                  failureCount: 0,
                  consecutiveRateLimits: 0,
                  lastErrorCode: null,
                  lastErrorMessage: null,
                  lastCheckedAt: null,
                  lastSuccessAt: null,
                  openUntil: null,
                  availableModels: [],
                }))
            ).map((item) => {
              const ready = item.healthyKeyCount > 0 || item.activeKeyCount > 0 || item.hasPlatformKey;
              return (
                <article
                  key={item.provider}
                  className="flex flex-col gap-2 rounded-lg border border-[var(--line)] bg-[var(--surface-1)] p-3 text-xs"
                  data-testid={`card-provider-health-${item.provider}`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-2 font-semibold text-[var(--text)]">
                      <ProviderIcon provider={item.provider} colored size={15} />
                      <span>{item.displayName}</span>
                    </span>
                    <span
                      className={`rounded px-2 py-0.5 text-[10px] font-semibold uppercase ${
                        item.circuitState === 'open'
                          ? 'bg-rose-500/15 text-rose-400'
                          : ready
                            ? 'bg-emerald-500/15 text-emerald-400'
                            : 'bg-[var(--surface-3)] text-[var(--muted)]'
                      }`}
                    >
                      {item.circuitState === 'open'
                        ? 'Circuit Open'
                        : item.circuitState === 'half_open'
                          ? 'Recovering'
                          : ready
                            ? 'Ready'
                            : 'Unconfigured'}
                    </span>
                  </div>
                  <div className="text-[11px] text-[var(--muted)]">
                    {item.activeKeyCount} active ({item.healthyKeyCount} healthy)
                    {item.revokedKeyCount > 0 ? ` · ${item.revokedKeyCount} revoked` : ''}
                    {item.hasPlatformKey ? ' · Platform fallback enabled' : ''}
                  </div>
                  {item.lastErrorMessage && (
                    <div className="truncate text-[11px] text-rose-400" title={item.lastErrorMessage}>
                      {item.lastErrorMessage}
                    </div>
                  )}
                  {item.availableModels.length > 0 && (
                    <div className="flex flex-wrap gap-1 pt-1">
                      {item.availableModels.slice(0, 4).map((m) => (
                        <span
                          key={m.id}
                          className="rounded border border-[var(--line)] bg-[var(--surface-2)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--muted)]"
                          title={`${m.label || m.id}${m.supportsVision ? ' · Vision' : ''}${m.supportsTools ? ' · Tools' : ''}`}
                        >
                          {m.id}
                        </span>
                      ))}
                      {item.availableModels.length > 4 && (
                        <span className="text-[10px] text-[var(--muted)]">
                          +{item.availableModels.length - 4} more
                        </span>
                      )}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        </section>

        {/* 5. Keys list (independent loading & error + Retry) */}
        <section
          className="ak-card"
          aria-labelledby="ak-keys-list-heading"
          data-testid="panel-keys-list"
        >
          <div className="ak-list-header">
            <div>
              <span className="ak-kicker">
                <AppIcon name="chrome.key" size={12} /> STORED KEYS
              </span>
              <h2 id="ak-keys-list-heading">Your API keys ({keys.length})</h2>
            </div>

            <div className="ak-list-controls">
              <div className="ak-search-wrap">
                <AppIcon name="chrome.search" size={14} />
                <input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search by label…"
                  aria-label="Search keys by label"
                  data-testid="input-search-keys"
                />
              </div>
              <select
                value={statusFilter}
                onChange={(e) =>
                  setStatusFilter(e.target.value as KeyStatusFilter)
                }
                aria-label="Filter by status"
                data-testid="select-filter-status"
              >
                <option value="all">All statuses</option>
                <option value="healthy">Healthy</option>
                <option value="cooling_down">Cooling down</option>
                <option value="invalid">Invalid</option>
                <option value="disabled">Disabled</option>
                <option value="revoked">Revoked</option>
                <option value="unchecked">Unchecked</option>
              </select>
              <select
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value as KeySortOption)}
                aria-label="Sort keys"
                data-testid="select-sort-keys"
              >
                <option value="position">Order added</option>
                <option value="label">Label (A–Z)</option>
                <option value="status">Status</option>
                <option value="requests">Requests today</option>
                <option value="lastUsed">Last used</option>
              </select>
            </div>
          </div>

          {selectedIds.size > 0 && (
            <div
              className="ak-bulk-bar"
              role="region"
              aria-label="Bulk actions"
              data-testid="bar-bulk-actions"
            >
              <span>
                <strong>{selectedIds.size}</strong> selected
              </span>
              <div className="ak-bulk-actions">
                <button
                  type="button"
                  className="ak-secondary-btn"
                  disabled={bulkBusy || vaultDisabled}
                  onClick={() => void handleBulkToggle(false)}
                  data-testid="button-bulk-disable"
                >
                  Disable selected
                </button>
                <button
                  type="button"
                  className="ak-secondary-btn"
                  disabled={bulkBusy || vaultDisabled}
                  onClick={() => void handleBulkToggle(true)}
                  data-testid="button-bulk-enable"
                >
                  Enable selected
                </button>
                <button
                  type="button"
                  className="ak-danger-btn"
                  disabled={bulkBusy || vaultDisabled}
                  onClick={() => setPendingBulkDeleteOpen(true)}
                  data-testid="button-bulk-delete"
                >
                  Delete selected
                </button>
                <button
                  type="button"
                  className="ak-ghost-btn"
                  onClick={() => setSelectedIds(new Set())}
                >
                  Clear
                </button>
              </div>
            </div>
          )}

          {keysLoading ? (
            <div
              className="ak-skeleton-stack"
              aria-label="Loading API keys"
              data-testid="skeleton-api-keys"
            >
              <div className="ak-skeleton-block is-list" />
            </div>
          ) : keysError && !vaultDisabled ? (
            <div
              className="ak-section-error"
              role="alert"
              data-testid="error-keys-list-section"
            >
              <AppIcon name="states.warning" size={16} />
              <div className="ak-section-error-copy">
                <strong>Could not load stored API keys</strong>
                <span>{keysError}</span>
              </div>
              <button
                type="button"
                className="ak-secondary-btn"
                onClick={() => void loadVaultAndKeys()}
                data-testid="button-retry-keys-list"
              >
                <AppIcon name="chrome.refresh" size={13} />
                <span>Retry</span>
              </button>
            </div>
          ) : visibleKeys.length === 0 ? (
            <div className="ak-empty-list" data-testid="empty-keys-list">
              <AppIcon name="chrome.key" size={20} />
              {vaultDisabled ? (
                <>
                  <strong>API Key Vault is currently disabled</strong>
                  <p>
                    Configure <code>KEY_VAULT_MASTER_KEY</code> using the setup
                    steps above to store and manage personal API keys.
                  </p>
                </>
              ) : keys.length === 0 ? (
                <>
                  <strong>No personal API keys stored yet</strong>
                  <p>
                    Paste one or more Gemini, Groq, NVIDIA NIM, OpenAI, or
                    Anthropic Claude keys above to store them encrypted and
                    enable automatic rotation.
                  </p>
                </>
              ) : (
                <>
                  <strong>No keys match your search or status filter</strong>
                  <button
                    type="button"
                    className="ak-secondary-btn"
                    onClick={() => {
                      setSearchQuery('');
                      setStatusFilter('all');
                    }}
                  >
                    Clear filters
                  </button>
                </>
              )}
            </div>
          ) : !isMobileView ? (
            <div className="ak-table-scroll">
              <table className="ak-table" data-testid="table-keys-desktop">
                <thead>
                  <tr>
                    <th className="ak-col-check">
                      <input
                        type="checkbox"
                        checked={allVisibleSelected}
                        onChange={toggleSelectAllVisible}
                        aria-label="Select all visible keys"
                      />
                    </th>
                    <th>Label</th>
                    <th>Hint</th>
                    <th>Provider</th>
                    <th>Status</th>
                    <th>Today</th>
                    <th>Last used</th>
                    <th>Last error</th>
                    <th className="ak-col-actions">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleKeys.map((key) => {
                    const displayStatus = deriveKeyDisplayStatus(key, nowMs);
                    const isDisabled = key.status === 'disabled';
                    const isRevoked = key.status === 'revoked';
                    const isBusy = busyKeyIds.has(key.id) || bulkBusy || vaultDisabled;
                    const isEditing = editingKeyId === key.id;
                    const reqCount = key.dailyUsage?.requests ?? 0;
                    const tokCount = key.dailyUsage?.tokens ?? 0;
                    return (
                      <tr
                        key={key.id}
                        className={isDisabled || isRevoked ? 'is-row-disabled' : ''}
                        data-testid={`row-key-${key.id}`}
                      >
                        <td className="ak-col-check">
                          <input
                            type="checkbox"
                            checked={selectedIds.has(key.id)}
                            onChange={() => toggleSelectOne(key.id)}
                            aria-label={`Select ${key.label}`}
                          />
                        </td>
                        <td className="ak-cell-label">
                          {isEditing ? (
                            <form
                              className="ak-inline-rename"
                              onSubmit={(e) => {
                                e.preventDefault();
                                void handleSaveRename(key.id);
                              }}
                            >
                              <input
                                type="text"
                                value={editingLabel}
                                onChange={(e) => setEditingLabel(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Escape') {
                                    setEditingKeyId(null);
                                    setEditingLabel('');
                                  }
                                }}
                                maxLength={80}
                                aria-label={`New label for ${key.label}`}
                                autoFocus
                                data-testid={`input-rename-${key.id}`}
                              />
                              <button
                                type="submit"
                                className="ak-icon-btn"
                                disabled={isBusy}
                                aria-label={`Save label for ${key.label}`}
                                data-testid={`button-save-rename-${key.id}`}
                              >
                                <AppIcon name="chrome.check" size={13} />
                              </button>
                              <button
                                type="button"
                                className="ak-icon-btn"
                                onClick={() => {
                                  setEditingKeyId(null);
                                  setEditingLabel('');
                                }}
                                aria-label={`Cancel rename for ${key.label}`}
                              >
                                <AppIcon name="chrome.close" size={13} />
                              </button>
                            </form>
                          ) : (
                            <button
                              type="button"
                              className="ak-label-trigger"
                              onClick={() => {
                                setEditingKeyId(key.id);
                                setEditingLabel(key.label);
                              }}
                              title="Click to rename"
                            >
                              <span>{key.label}</span>
                              <AppIcon
                                name="chrome.edit"
                                size={12}
                                className="ak-label-edit-hint"
                              />
                            </button>
                          )}
                        </td>
                        <td className="ak-mono ak-num">...{key.last4}</td>
                        <td>
                          <span className="ak-provider-cell">
                            <ProviderIcon
                              provider={key.provider}
                              colored
                              size={14}
                            />
                            <span>
                              {getProviderDisplayName(key.provider, true)}
                            </span>
                          </span>
                        </td>
                        <td>
                          <StatusChip status={displayStatus} />
                        </td>
                        <td className="ak-mono ak-num">
                          {reqCount.toLocaleString()} req ·{' '}
                          {formatTokensCompact(tokCount)} tok
                        </td>
                        <td className="ak-muted">
                          {formatRelativeTimestamp(key.lastUsedAt, nowMs)}
                        </td>
                        <td
                          className="ak-error-cell"
                          title={key.statusReason ?? undefined}
                        >
                          {key.statusReason ?? '—'}
                        </td>
                        <td className="ak-col-actions">
                          <div className="ak-row-actions">
                            {!isRevoked && (
                              <button
                                type="button"
                                className="ak-icon-btn"
                                disabled={isBusy}
                                onClick={() => void handleToggleEnabled(key)}
                                aria-label={
                                  isDisabled
                                    ? `Enable ${key.label}`
                                    : `Disable ${key.label}`
                                }
                                title={isDisabled ? 'Enable key' : 'Disable key'}
                                data-testid={`button-toggle-key-${key.id}`}
                              >
                                <AppIcon
                                  name={
                                    isDisabled
                                      ? 'chrome.play'
                                      : 'chrome.pause'
                                  }
                                  size={13}
                                />
                              </button>
                            )}
                            {!isRevoked && (
                              <button
                                type="button"
                                className="ak-icon-btn"
                                disabled={isBusy}
                                onClick={() => void handleTestKey(key)}
                                aria-label={`Test ${key.label}`}
                                title="Test key live"
                                data-testid={`button-test-key-${key.id}`}
                              >
                                <AppIcon name="chrome.refresh" size={13} />
                              </button>
                            )}
                            <button
                              type="button"
                              className="ak-icon-btn"
                              disabled={isBusy}
                              onClick={() => {
                                setEditingKeyId(key.id);
                                setEditingLabel(key.label);
                              }}
                              aria-label={`Rename ${key.label}`}
                              title="Rename key"
                              data-testid={`button-rename-key-${key.id}`}
                            >
                              <AppIcon name="chrome.edit" size={13} />
                            </button>
                            {!isRevoked && (
                              <button
                                type="button"
                                className="ak-icon-btn"
                                disabled={isBusy}
                                onClick={() => openEditModal(key)}
                                aria-label={`Edit & rotate ${key.label}`}
                                title="Edit label, endpoint, or rotate key"
                                data-testid={`button-edit-key-${key.id}`}
                              >
                                <AppIcon name="chrome.sliders" size={13} />
                              </button>
                            )}
                            {!isRevoked && (
                              <button
                                type="button"
                                className="ak-icon-btn"
                                disabled={isBusy}
                                onClick={() => setPendingRevokeKey(key)}
                                aria-label={`Revoke ${key.label}`}
                                title="Revoke key"
                                data-testid={`button-revoke-key-${key.id}`}
                              >
                                <AppIcon name="chrome.shield" size={13} />
                              </button>
                            )}
                            <button
                              type="button"
                              className="ak-icon-btn is-danger"
                              disabled={isBusy}
                              onClick={() => setPendingDeleteKey(key)}
                              aria-label={`Delete ${key.label}`}
                              title="Delete key permanently"
                              data-testid={`button-delete-key-${key.id}`}
                            >
                              <AppIcon name="chrome.trash" size={13} />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="ak-mobile-cards" data-testid="list-keys-mobile">
              <div className="ak-mobile-select-all">
                <label>
                  <input
                    type="checkbox"
                    checked={allVisibleSelected}
                    onChange={toggleSelectAllVisible}
                  />
                  <span>Select all ({visibleKeys.length})</span>
                </label>
              </div>
              {visibleKeys.map((key) => {
                const displayStatus = deriveKeyDisplayStatus(key, nowMs);
                const isDisabled = key.status === 'disabled';
                const isRevoked = key.status === 'revoked';
                const isBusy = busyKeyIds.has(key.id) || bulkBusy || vaultDisabled;
                const isEditing = editingKeyId === key.id;
                const reqCount = key.dailyUsage?.requests ?? 0;
                const tokCount = key.dailyUsage?.tokens ?? 0;
                return (
                  <article
                    key={key.id}
                    className={`ak-mobile-card ${isDisabled || isRevoked ? 'is-row-disabled' : ''}`}
                    data-testid={`card-key-${key.id}`}
                  >
                    <div className="ak-mobile-card-head">
                      <input
                        type="checkbox"
                        checked={selectedIds.has(key.id)}
                        onChange={() => toggleSelectOne(key.id)}
                        aria-label={`Select ${key.label}`}
                      />
                      <div className="ak-mobile-card-title">
                        {isEditing ? (
                          <form
                            className="ak-inline-rename"
                            onSubmit={(e) => {
                              e.preventDefault();
                              void handleSaveRename(key.id);
                            }}
                          >
                            <input
                              type="text"
                              value={editingLabel}
                              onChange={(e) => setEditingLabel(e.target.value)}
                              maxLength={80}
                              aria-label={`New label for ${key.label}`}
                              autoFocus
                              data-testid={`input-rename-${key.id}`}
                            />
                            <button
                              type="submit"
                              className="ak-icon-btn"
                              disabled={isBusy}
                              aria-label={`Save label for ${key.label}`}
                              data-testid={`button-save-rename-${key.id}`}
                            >
                              <AppIcon name="chrome.check" size={13} />
                            </button>
                            <button
                              type="button"
                              className="ak-icon-btn"
                              onClick={() => {
                                setEditingKeyId(null);
                                setEditingLabel('');
                              }}
                              aria-label={`Cancel rename for ${key.label}`}
                            >
                              <AppIcon name="chrome.close" size={13} />
                            </button>
                          </form>
                        ) : (
                          <>
                            <strong>{key.label}</strong>
                            <span className="ak-mono ak-muted">
                              ...{key.last4} ·{' '}
                              {getProviderDisplayName(key.provider, true)}
                            </span>
                          </>
                        )}
                      </div>
                      <StatusChip status={displayStatus} />
                    </div>

                    <dl className="ak-mobile-metrics">
                      <div>
                        <dt>Today</dt>
                        <dd className="ak-mono ak-num">
                          {reqCount.toLocaleString()} req ·{' '}
                          {formatTokensCompact(tokCount)} tok
                        </dd>
                      </div>
                      <div>
                        <dt>Last used</dt>
                        <dd>
                          {formatRelativeTimestamp(key.lastUsedAt, nowMs)}
                        </dd>
                      </div>
                    </dl>

                    {key.statusReason && (
                      <p className="ak-mobile-error">{key.statusReason}</p>
                    )}

                    <div className="ak-mobile-card-actions">
                      {!isRevoked && (
                        <button
                          type="button"
                          className="ak-secondary-btn"
                          disabled={isBusy}
                          onClick={() => void handleToggleEnabled(key)}
                          aria-label={
                            isDisabled
                              ? `Enable ${key.label}`
                              : `Disable ${key.label}`
                          }
                          data-testid={`button-toggle-key-${key.id}`}
                        >
                          <AppIcon
                            name={
                              isDisabled ? 'chrome.play' : 'chrome.pause'
                            }
                            size={13}
                          />
                          <span>{isDisabled ? 'Enable' : 'Disable'}</span>
                        </button>
                      )}
                      {!isRevoked && (
                        <button
                          type="button"
                          className="ak-secondary-btn"
                          disabled={isBusy}
                          onClick={() => void handleTestKey(key)}
                          aria-label={`Test ${key.label}`}
                          data-testid={`button-test-key-${key.id}`}
                        >
                          <AppIcon name="chrome.refresh" size={13} />
                          <span>Test</span>
                        </button>
                      )}
                      {!isRevoked && (
                        <button
                          type="button"
                          className="ak-icon-btn"
                          disabled={isBusy}
                          onClick={() => openEditModal(key)}
                          aria-label={`Edit ${key.label}`}
                          data-testid={`button-edit-key-${key.id}`}
                        >
                          <AppIcon name="chrome.sliders" size={14} />
                        </button>
                      )}
                      <button
                        type="button"
                        className="ak-icon-btn"
                        disabled={isBusy}
                        onClick={() => {
                          setEditingKeyId(key.id);
                          setEditingLabel(key.label);
                        }}
                        aria-label={`Rename ${key.label}`}
                        data-testid={`button-rename-key-${key.id}`}
                      >
                        <AppIcon name="chrome.edit" size={14} />
                      </button>
                      {!isRevoked && (
                        <button
                          type="button"
                          className="ak-icon-btn"
                          disabled={isBusy}
                          onClick={() => setPendingRevokeKey(key)}
                          aria-label={`Revoke ${key.label}`}
                          data-testid={`button-revoke-key-${key.id}`}
                        >
                          <AppIcon name="chrome.shield" size={14} />
                        </button>
                      )}
                      <button
                        type="button"
                        className="ak-icon-btn is-danger"
                        disabled={isBusy}
                        onClick={() => setPendingDeleteKey(key)}
                        aria-label={`Delete ${key.label}`}
                        data-testid={`button-delete-key-${key.id}`}
                      >
                        <AppIcon name="chrome.trash" size={14} />
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>

        {/* 6. Activity + 7. Danger zone (independent loading & error + Retry) */}
        <div className="ak-bottom-grid">
          <section
            className="ak-card"
            aria-labelledby="ak-activity-heading"
            data-testid="panel-key-activity"
          >
            <div className="ak-section-head">
              <div>
                <span className="ak-kicker">
                  <AppIcon name="chrome.activity" size={12} /> ACTIVITY LOG
                </span>
                <h2 id="ak-activity-heading">Recent key events (last 50)</h2>
              </div>
            </div>

            {activityLoading && events.length === 0 ? (
              <div
                className="ak-section-skeleton"
                aria-label="Loading key activity"
                data-testid="skeleton-activity"
              >
                <div className="ak-skeleton-block" />
              </div>
            ) : activityError && !vaultDisabled ? (
              <div
                className="ak-section-error"
                role="alert"
                data-testid="error-activity-section"
              >
                <AppIcon name="states.warning" size={16} />
                <div className="ak-section-error-copy">
                  <strong>Could not load recent activity</strong>
                  <span>{activityError}</span>
                </div>
                <button
                  type="button"
                  className="ak-secondary-btn"
                  onClick={() => void loadActivitySection()}
                  data-testid="button-retry-activity"
                >
                  <AppIcon name="chrome.refresh" size={13} />
                  <span>Retry</span>
                </button>
              </div>
            ) : events.length === 0 ? (
              <p className="ak-empty-note">
                No key events recorded yet. Adding, validating, disabling,
                or deleting a key appears here.
              </p>
            ) : (
              <ul className="ak-activity-list">
                {events.slice(0, 50).map((ev) => {
                  const safeType =
                    typeof ev.eventType === 'string' ? ev.eventType : 'key.event';
                  const safeFp =
                    typeof ev.fingerprint === 'string' && ev.fingerprint
                      ? ev.fingerprint.slice(0, 8)
                      : 'unknown';
                  return (
                    <li key={ev.id} className="ak-activity-row">
                      <span
                        className={`ak-activity-badge is-${safeType.replace('.', '-')}`}
                      >
                        {describeActivityEventType(safeType)}
                      </span>
                      <div className="ak-activity-copy">
                        <strong>
                          {getProviderDisplayName(ev.provider, true)} ·{' '}
                          <span className="ak-mono">fp:{safeFp}</span>
                        </strong>
                        <span>{ev.details ?? safeType}</span>
                      </div>
                      <time className="ak-muted" dateTime={ev.createdAt}>
                        {formatRelativeTimestamp(ev.createdAt, nowMs)}
                      </time>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <section
            className="ak-card ak-danger-zone"
            aria-labelledby="ak-danger-heading"
            data-testid="panel-danger-zone"
          >
            <div className="ak-section-head">
              <div>
                <span className="ak-kicker is-danger">
                  <AppIcon name="states.warning" size={12} /> DANGER ZONE
                </span>
                <h2 id="ak-danger-heading">Delete all keys</h2>
              </div>
            </div>
            <p className="ak-danger-copy">
              Permanently removes every stored API key from your account
              vault. Active and paused runs using your keys will stop being
              able to access them immediately.
            </p>
            <form
              className="ak-danger-form"
              autoComplete="off"
              onSubmit={(e) => void handleDeleteAllKeys(e)}
            >
              <label htmlFor="ak-delete-all-input">
                Type <code>DELETE</code> to confirm
              </label>
              <div className="ak-danger-row">
                <input
                  id="ak-delete-all-input"
                  type="text"
                  value={deleteAllConfirmText}
                  onChange={(e) => setDeleteAllConfirmText(e.target.value)}
                  placeholder="DELETE"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={deletingAll || vaultDisabled || keys.length === 0}
                  aria-label="Type DELETE to confirm deleting all keys"
                  data-testid="input-delete-all-confirm"
                />
                <button
                  type="submit"
                  className="ak-danger-btn"
                  disabled={
                    deletingAll ||
                    vaultDisabled ||
                    keys.length === 0 ||
                    deleteAllConfirmText !== 'DELETE'
                  }
                  data-testid="button-delete-all-keys"
                >
                  <AppIcon name="chrome.trash" size={14} />
                  <span>
                    {deletingAll ? 'Deleting…' : 'Delete all keys'}
                  </span>
                </button>
              </div>
            </form>
          </section>
        </div>
      </div>

      {/* Single key delete confirmation dialog */}
      {pendingDeleteKey && (
        <div
          className="ak-modal-backdrop"
          role="presentation"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setPendingDeleteKey(null);
          }}
        >
          <div
            className="ak-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="ak-delete-single-title"
            data-testid="dialog-delete-single-key"
          >
            <span className="ak-kicker is-danger">PERMANENT DELETION</span>
            <h3 id="ak-delete-single-title">
              Delete "{pendingDeleteKey.label}" (...{pendingDeleteKey.last4})?
            </h3>
            <p>
              This permanently removes the encrypted key from the database. It
              cannot be recovered or revealed later.
            </p>
            <div className="ak-modal-actions">
              <button
                ref={singleDeleteCancelRef}
                type="button"
                className="ak-secondary-btn"
                onClick={() => setPendingDeleteKey(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="ak-danger-btn"
                onClick={() => void handleConfirmDeleteSingle()}
                disabled={busyKeyIds.has(pendingDeleteKey.id)}
                data-testid="button-confirm-delete-single"
              >
                <AppIcon name="chrome.trash" size={14} />
                <span>Delete key permanently</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Edit / Rotate Key Modal */}
      {editingModalKey && (
        <div
          className="ak-modal-backdrop"
          role="presentation"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !editModalSaving) {
              setEditingModalKey(null);
              setEditModalApiKey('');
            }
          }}
        >
          <div
            className="ak-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="ak-edit-key-title"
            data-testid="dialog-edit-key"
          >
            <span className="ak-kicker">
              EDIT {getProviderDisplayName(editingModalKey.provider, true).toUpperCase()} KEY
            </span>
            <h3 id="ak-edit-key-title">
              Update "{editingModalKey.label}" (...{editingModalKey.last4})
            </h3>
            <form
              className="ak-add-form mt-3"
              autoComplete="off"
              onSubmit={(e) => void handleSaveEditModal(e)}
            >
              <div className="ak-field">
                <label htmlFor="ak-edit-label">Label</label>
                <input
                  id="ak-edit-label"
                  type="text"
                  value={editModalLabel}
                  onChange={(e) => setEditModalLabel(e.target.value)}
                  maxLength={80}
                  disabled={editModalSaving}
                  data-testid="input-edit-key-label"
                />
              </div>

              <div className="ak-field">
                <div className="ak-field-label-row">
                  <label htmlFor="ak-edit-secret">Rotate API key (optional)</label>
                  <button
                    type="button"
                    className="ak-ghost-btn text-xs"
                    onClick={() => setEditModalShowSecret((v) => !v)}
                    data-testid="button-toggle-edit-key-secret"
                  >
                    {editModalShowSecret ? 'Hide' : 'Show'}
                  </button>
                </div>
                <input
                  id="ak-edit-secret"
                  type={editModalShowSecret ? 'text' : 'password'}
                  value={editModalApiKey}
                  onChange={(e) => setEditModalApiKey(e.target.value)}
                  placeholder="Leave blank to keep existing encrypted key"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={editModalSaving}
                  data-testid="input-edit-key-secret"
                />
              </div>

              {PROVIDER_META[editingModalKey.provider]?.supportsCustomEndpoint && (
                <>
                  <div className="ak-field">
                    <label htmlFor="ak-edit-mode">API Protocol Mode</label>
                    <select
                      id="ak-edit-mode"
                      value={editModalCompatibilityMode}
                      onChange={(e) =>
                        setEditModalCompatibilityMode(
                          e.target.value as ProviderCompatibilityMode,
                        )
                      }
                      disabled={editModalSaving}
                      data-testid="select-edit-key-mode"
                    >
                      {PROVIDER_META[editingModalKey.provider].supportedModes.map((mode) => (
                        <option key={mode} value={mode}>
                          {mode}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="ak-field">
                    <label htmlFor="ak-edit-base-url">Custom HTTPS Base URL</label>
                    <input
                      id="ak-edit-base-url"
                      type="url"
                      value={editModalBaseUrl}
                      onChange={(e) => setEditModalBaseUrl(e.target.value)}
                      placeholder={PROVIDER_META[editingModalKey.provider].defaultBaseUrl}
                      disabled={editModalSaving}
                      data-testid="input-edit-key-base-url"
                    />
                  </div>
                </>
              )}

              <div className="ak-modal-actions">
                <button
                  type="button"
                  className="ak-secondary-btn"
                  disabled={editModalSaving}
                  onClick={() => {
                    setEditingModalKey(null);
                    setEditModalApiKey('');
                  }}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="ak-primary-btn"
                  disabled={editModalSaving}
                  data-testid="button-save-edit-key"
                >
                  {editModalSaving ? 'Saving…' : 'Save changes'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Revoke key confirmation dialog */}
      {pendingRevokeKey && (
        <div
          className="ak-modal-backdrop"
          role="presentation"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !busyKeyIds.has(pendingRevokeKey.id)) {
              setPendingRevokeKey(null);
            }
          }}
        >
          <div
            className="ak-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="ak-revoke-single-title"
            data-testid="dialog-revoke-single-key"
          >
            <span className="ak-kicker is-danger">REVOKE CREDENTIAL</span>
            <h3 id="ak-revoke-single-title">
              Revoke "{pendingRevokeKey.label}" (...{pendingRevokeKey.last4})?
            </h3>
            <p>
              Revoking immediately blocks this credential from being leased by
              any Eren or background worker request while preserving its audit
              history.
            </p>
            <div className="ak-modal-actions">
              <button
                type="button"
                className="ak-secondary-btn"
                onClick={() => setPendingRevokeKey(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="ak-danger-btn"
                onClick={() => void handleConfirmRevokeKey()}
                disabled={busyKeyIds.has(pendingRevokeKey.id)}
                data-testid="button-confirm-revoke-single"
              >
                <AppIcon name="chrome.shield" size={14} />
                <span>Revoke key</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Bulk delete confirmation dialog */}
      {pendingBulkDeleteOpen && (
        <div
          className="ak-modal-backdrop"
          role="presentation"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !bulkBusy) {
              setPendingBulkDeleteOpen(false);
            }
          }}
        >
          <div
            className="ak-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="ak-delete-bulk-title"
            data-testid="dialog-delete-bulk-keys"
          >
            <span className="ak-kicker is-danger">PERMANENT DELETION</span>
            <h3 id="ak-delete-bulk-title">
              Delete {selectedIds.size} selected{' '}
              {selectedIds.size === 1 ? 'key' : 'keys'}?
            </h3>
            <p>
              All selected encrypted keys will be removed permanently from your
              vault.
            </p>
            <div className="ak-modal-actions">
              <button
                ref={bulkDeleteCancelRef}
                type="button"
                className="ak-secondary-btn"
                disabled={bulkBusy}
                onClick={() => setPendingBulkDeleteOpen(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="ak-danger-btn"
                disabled={bulkBusy}
                onClick={() => void handleBulkDeleteConfirmed()}
                data-testid="button-confirm-bulk-delete"
              >
                <AppIcon name="chrome.trash" size={14} />
                <span>
                  {bulkBusy ? 'Deleting…' : `Delete ${selectedIds.size} keys`}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}

export default function ApiKeysPage({ user }: { user: ApiKeysUser }) {
  return <ApiKeysView user={user} />;
}
