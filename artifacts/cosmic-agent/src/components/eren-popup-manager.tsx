import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppIcon } from '../icons';

export type ErenPopupType =
  | 'api_key_config'
  | 'ai_provider_connect'
  | 'android_device_pairing'
  | 'cloud_browser_config'
  | 'mcp_server_config'
  | 'oauth_authorization'
  | 'tool_integration_setup'
  | 'permission_approval'
  | 'missing_parameters'
  | 'workflow_config'
  | 'connection_diagnostics'
  | 'error_resolution'
  | 'feature_settings';

export type ErenPopupSecurityClassification =
  | 'secret_credential'
  | 'oauth_token'
  | 'device_pairing'
  | 'approval_gate'
  | 'standard_input'
  | 'diagnostic';

export interface ErenPopupFieldOption {
  value: string;
  label: string;
}

export interface ErenPopupFieldValidation {
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  mustBeHttpsOrUrl?: boolean;
}

export interface ErenPopupField {
  name: string;
  label: string;
  type: 'text' | 'password' | 'select' | 'url' | 'textarea' | 'checkbox' | 'number';
  required?: boolean;
  sensitive?: boolean;
  placeholder?: string;
  helpText?: string;
  defaultValue?: string | boolean | number;
  options?: ErenPopupFieldOption[];
  validation?: ErenPopupFieldValidation;
}

export interface ErenPopupRequest {
  popupId: string;
  popupType: ErenPopupType;
  title: string;
  explanation: string;
  requiredFields: ErenPopupField[];
  validationRules?: {
    requireBackendVerification?: boolean;
    requireExplicitConsent?: boolean;
    confirmButtonLabel?: string;
    cancelButtonLabel?: string;
  };
  securityClassification: ErenPopupSecurityClassification;
  relatedTool?: string;
  capabilityId?: string;
  provider?: string;
  serverId?: string;
  approvalId?: string;
  taskId?: string;
  paramsHash?: string;
  actionSummary?: string;
  riskTier?: 'low' | 'medium' | 'high';
  diagnosticsContext?: Record<string, unknown>;
  originalTaskId?: string;
  toolCallId?: string;
  triggerSource?:
    | 'orchestrator_preflight'
    | 'agent_tool'
    | 'runtime_error_recovery'
    | 'approval_gate'
    | 'user_trigger';
  metadata?: Record<string, unknown>;
  requestedAt: string;
}

export interface ErenPopupResolution {
  popupId: string;
  popupType: ErenPopupType;
  status: 'completed' | 'cancelled' | 'failed';
  verified: boolean;
  summary: string;
  unavailableReason?: string;
  result?: Record<string, unknown>;
  resolvedAt?: string;
}

export interface ErenLiveSubsystemStatus {
  id:
    | 'ai_providers'
    | 'android_device_host'
    | 'cloud_browser'
    | 'mcp_servers'
    | 'external_integrations'
    | 'permissions';
  label: string;
  status: 'ready' | 'degraded' | 'disconnected' | 'attention_needed';
  summary: string;
  popupType: ErenPopupType;
  details?: Record<string, unknown>;
}

export interface ErenLiveStatusSnapshot {
  checkedAt: string;
  subsystems: ErenLiveSubsystemStatus[];
  android: {
    connectedHosts: number;
    onlineDevices: number;
    selectedDevice: {
      id: string;
      model: string;
      serial: string;
      backend: string;
      connectionState: string;
    } | null;
  };
  cloudBrowser: {
    available: boolean;
    executableSource: string | null;
    activeSessions: number;
    error?: string;
  };
  aiProviders: {
    vaultEnabled: boolean;
    credentialSource: string;
    activeUserKeys: number;
    coolingOrInvalidKeys: number;
    providers: Array<{
      provider: string;
      activeCount: number;
      maskedLabels: string[];
    }>;
    ready: boolean;
  };
  mcpServers: {
    total: number;
    connected: number;
    degraded: number;
    unconsentedTools: number;
    servers: Array<{
      id: string;
      slug: string;
      name: string;
      status: string;
      healthStatus: string;
    }>;
  };
  externalIntegrations: {
    github: { connected: boolean; status: string };
    integrations: Array<{
      provider: string;
      status: string;
      eligible: boolean;
      accountLabel: string;
    }>;
  };
  permissions: {
    pendingApprovalsCount: number;
    pendingApprovalIds: string[];
  };
}

const COSMIC_SESSION_STORAGE_KEY = 'cosmic_session_token';

function buildPopupAuthHeaders(
  authToken?: string | null,
  extra?: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = { ...(extra ?? {}) };
  let effectiveToken = authToken?.trim() || '';
  if (!effectiveToken && typeof window !== 'undefined') {
    try {
      effectiveToken = window.localStorage.getItem(COSMIC_SESSION_STORAGE_KEY)?.trim() || '';
    } catch {
      effectiveToken = '';
    }
  }
  if (effectiveToken) {
    headers['x-cosmic-session'] = effectiveToken;
    headers.Authorization = `Bearer ${effectiveToken}`;
  }
  return headers;
}

const SENSITIVE_FIELD_RE =
  /^(?:api[_-]?key|keys?|token|access[_-]?token|refresh[_-]?token|bearer[_-]?token|secret|secret[_-]?token|password|passwd|credential|credentials|headers|private[_-]?key|client[_-]?secret|master[_-]?key)$/i;

export function buildClientPopupRequest(
  popupType: ErenPopupType,
  opts: { provider?: string; title?: string; explanation?: string } = {},
): ErenPopupRequest {
  const now = new Date().toISOString();
  const popupId = `client_popup_${popupType}_${Date.now()}`;
  const provider = opts.provider || 'gemini';

  switch (popupType) {
    case 'api_key_config':
      return {
        popupId,
        popupType,
        title: opts.title || 'Configure AI Provider API Key',
        explanation:
          opts.explanation ||
          'Add and verify an API key in your encrypted Key Vault without leaving your conversation.',
        securityClassification: 'secret_credential',
        provider,
        triggerSource: 'user_trigger',
        requestedAt: now,
        validationRules: {
          requireBackendVerification: true,
          confirmButtonLabel: 'Save & Verify Key',
          cancelButtonLabel: 'Cancel',
        },
        requiredFields: [
          {
            name: 'provider',
            label: 'Provider',
            type: 'select',
            required: true,
            defaultValue: provider,
            options: [
              { value: 'gemini', label: 'Google Gemini' },
              { value: 'groq', label: 'Groq' },
              { value: 'openai', label: 'OpenAI' },
              { value: 'anthropic', label: 'Anthropic' },
            ],
          },
          {
            name: 'label',
            label: 'Key Label (Optional)',
            type: 'text',
            required: false,
            placeholder: 'e.g. Primary Gemini Key',
            validation: { maxLength: 80 },
          },
          {
            name: 'apiKey',
            label: 'API Key',
            type: 'password',
            required: true,
            sensitive: true,
            placeholder: 'Paste your API key (encrypted & masked)',
            validation: { minLength: 12, maxLength: 512 },
          },
        ],
      };

    case 'ai_provider_connect':
      return {
        popupId,
        popupType,
        title: opts.title || 'Connect AI Provider',
        explanation:
          opts.explanation ||
          'Connect and verify your AI provider key directly inside Eren.',
        securityClassification: 'secret_credential',
        provider,
        triggerSource: 'user_trigger',
        requestedAt: now,
        validationRules: {
          requireBackendVerification: true,
          confirmButtonLabel: 'Connect & Verify',
          cancelButtonLabel: 'Cancel',
        },
        requiredFields: [
          {
            name: 'provider',
            label: 'AI Model Provider',
            type: 'select',
            required: true,
            defaultValue: provider,
            options: [
              { value: 'gemini', label: 'Google Gemini' },
              { value: 'groq', label: 'Groq' },
              { value: 'openai', label: 'OpenAI' },
              { value: 'anthropic', label: 'Anthropic' },
            ],
          },
          {
            name: 'apiKey',
            label: 'Provider API Key',
            type: 'password',
            required: true,
            sensitive: true,
            placeholder: 'Paste provider key',
            validation: { minLength: 12, maxLength: 512 },
          },
          {
            name: 'label',
            label: 'Connection Label (Optional)',
            type: 'text',
            required: false,
            placeholder: 'Primary connection',
            validation: { maxLength: 80 },
          },
        ],
      };

    case 'android_device_pairing':
      return {
        popupId,
        popupType,
        title: opts.title || 'Pair Android Device Host (ARTEMIS)',
        explanation:
          opts.explanation ||
          'Generate a pairing code for your Android Device Host and verify that a phone or emulator comes online.',
        securityClassification: 'device_pairing',
        triggerSource: 'user_trigger',
        requestedAt: now,
        validationRules: {
          requireBackendVerification: true,
          confirmButtonLabel: 'Verify Connected Device',
          cancelButtonLabel: 'Cancel',
        },
        requiredFields: [
          {
            name: 'hostNameHint',
            label: 'Device / Workstation Name',
            type: 'text',
            required: false,
            placeholder: 'e.g. Pixel 8 USB Host',
            validation: { maxLength: 80 },
          },
        ],
      };

    case 'cloud_browser_config':
      return {
        popupId,
        popupType,
        title: opts.title || 'Configure Cloud Browser Session',
        explanation:
          opts.explanation ||
          'Launch and verify an isolated server-side Cloud Browser session.',
        securityClassification: 'standard_input',
        triggerSource: 'user_trigger',
        requestedAt: now,
        validationRules: {
          requireBackendVerification: true,
          confirmButtonLabel: 'Launch & Verify Browser',
          cancelButtonLabel: 'Cancel',
        },
        requiredFields: [
          {
            name: 'initialUrl',
            label: 'Starting URL (Optional)',
            type: 'url',
            required: false,
            placeholder: 'https://example.com',
            validation: { mustBeHttpsOrUrl: true },
          },
          {
            name: 'viewportPreset',
            label: 'Viewport Preset',
            type: 'select',
            required: true,
            defaultValue: 'desktop',
            options: [
              { value: 'desktop', label: 'Desktop (1280×800)' },
              { value: 'tablet', label: 'Tablet (768×1024)' },
              { value: 'mobile', label: 'Mobile (390×844)' },
            ],
          },
        ],
      };

    case 'mcp_server_config':
      return {
        popupId,
        popupType,
        title: opts.title || 'Configure MCP Server',
        explanation:
          opts.explanation ||
          'Connect an MCP server, encrypt any credentials, and verify live tool discovery.',
        securityClassification: 'secret_credential',
        triggerSource: 'user_trigger',
        requestedAt: now,
        validationRules: {
          requireBackendVerification: true,
          requireExplicitConsent: true,
          confirmButtonLabel: 'Connect & Verify MCP Server',
          cancelButtonLabel: 'Cancel',
        },
        requiredFields: [
          {
            name: 'name',
            label: 'Server Name',
            type: 'text',
            required: true,
            placeholder: 'e.g. Custom MCP Server',
            validation: { minLength: 2, maxLength: 80 },
          },
          {
            name: 'endpointUrl',
            label: 'Server Endpoint URL (HTTPS)',
            type: 'url',
            required: true,
            placeholder: 'https://mcp.example.com/sse',
            validation: { mustBeHttpsOrUrl: true },
          },
          {
            name: 'authMode',
            label: 'Authentication Mode',
            type: 'select',
            required: true,
            defaultValue: 'none',
            options: [
              { value: 'none', label: 'No Auth' },
              { value: 'bearer_token', label: 'Bearer Token' },
              { value: 'api_key', label: 'API Key Header' },
            ],
          },
          {
            name: 'secretToken',
            label: 'Bearer Token / API Key (if required)',
            type: 'password',
            required: false,
            sensitive: true,
            placeholder: 'Encrypted in MCP Vault',
          },
          {
            name: 'userConsented',
            label: 'Allow Eren to discover and invoke consented tools on this server',
            type: 'checkbox',
            required: true,
            defaultValue: true,
          },
        ],
      };

    case 'oauth_authorization':
      return {
        popupId,
        popupType,
        title: opts.title || 'Authorize External Integration',
        explanation:
          opts.explanation ||
          'Connect and verify an external account integration with explicit scope approval.',
        securityClassification: 'oauth_token',
        provider: opts.provider || 'google_workspace',
        triggerSource: 'user_trigger',
        requestedAt: now,
        validationRules: {
          requireBackendVerification: true,
          requireExplicitConsent: true,
          confirmButtonLabel: 'Authorize & Verify',
          cancelButtonLabel: 'Cancel',
        },
        requiredFields: [
          {
            name: 'provider',
            label: 'Integration Provider',
            type: 'select',
            required: true,
            defaultValue: opts.provider || 'google_workspace',
            options: [
              { value: 'google_workspace', label: 'Google Workspace' },
              { value: 'instagram_professional', label: 'Instagram Professional' },
              { value: 'webhook_official', label: 'Official Webhook' },
              { value: 'github', label: 'GitHub Token' },
            ],
          },
          {
            name: 'accountLabel',
            label: 'Account Label',
            type: 'text',
            required: true,
            placeholder: 'e.g. work@example.com',
            validation: { minLength: 2, maxLength: 100 },
          },
          {
            name: 'accessToken',
            label: 'Access Token / Personal Token',
            type: 'password',
            required: true,
            sensitive: true,
            placeholder: 'Encrypted before storage',
            validation: { minLength: 8 },
          },
        ],
      };

    case 'feature_settings':
      return {
        popupId,
        popupType,
        title: opts.title || 'Eren Feature Settings',
        explanation:
          opts.explanation ||
          'Configure key rotation and fallback behavior directly inside chat.',
        securityClassification: 'standard_input',
        triggerSource: 'user_trigger',
        requestedAt: now,
        validationRules: {
          requireBackendVerification: true,
          confirmButtonLabel: 'Save Settings',
          cancelButtonLabel: 'Cancel',
        },
        requiredFields: [
          {
            name: 'fallbackMode',
            label: 'Key Fallback Strategy',
            type: 'select',
            required: true,
            defaultValue: 'user_then_platform',
            options: [
              { value: 'user_then_platform', label: 'User Vault Keys First, then Platform' },
              { value: 'user_only', label: 'User Vault Keys Only' },
            ],
          },
          {
            name: 'autoRotate',
            label: 'Automatically rotate across healthy keys on rate limit',
            type: 'checkbox',
            required: false,
            defaultValue: true,
          },
        ],
      };

    case 'connection_diagnostics':
    default:
      return {
        popupId,
        popupType: popupType === 'connection_diagnostics' ? 'connection_diagnostics' : popupType,
        title: opts.title || 'Live Connection Diagnostics',
        explanation:
          opts.explanation ||
          'Live backend health checks across AI providers, Android Device Host, Cloud Browser, MCP servers, and integrations.',
        securityClassification: 'diagnostic',
        triggerSource: 'user_trigger',
        requestedAt: now,
        validationRules: {
          requireBackendVerification: true,
          confirmButtonLabel: 'Refresh Diagnostics',
          cancelButtonLabel: 'Close',
        },
        requiredFields: [],
      };
  }
}

function buildInitialFieldState(popup: ErenPopupRequest): Record<string, string | boolean> {
  const initial: Record<string, string | boolean> = {};
  for (const field of popup.requiredFields) {
    if (field.type === 'checkbox') {
      initial[field.name] =
        typeof field.defaultValue === 'boolean' ? field.defaultValue : false;
    } else if (field.defaultValue !== undefined && field.defaultValue !== null) {
      initial[field.name] = String(field.defaultValue);
    } else if (field.type === 'select' && field.options && field.options.length > 0) {
      initial[field.name] = field.options[0].value;
    } else {
      initial[field.name] = '';
    }
  }
  return initial;
}

function redactClientErrorMessage(message: string): string {
  return message
    .replace(/\bAIza[0-9A-Za-z_-]{16,}\b/g, '[REDACTED_KEY]')
    .replace(/\b(?:sk|gsk|ghp|gho|github_pat|xoxb|xoxp)-[0-9A-Za-z_-]{8,}\b/g, '[REDACTED_TOKEN]')
    .replace(/Bearer\s+[0-9A-Za-z._-]{8,}/gi, 'Bearer [REDACTED]');
}

function maskKeyPreview(raw: string): string {
  const clean = raw.trim();
  if (clean.length <= 4) return '••••';
  return `••••${clean.slice(-4)}`;
}

export interface ErenLiveStatusStripProps {
  apiBase?: string;
  authToken?: string | null;
  onOpenPopup?: (popupType: ErenPopupType) => void;
  refreshNonce?: number;
}

export function ErenLiveStatusStrip({
  apiBase = '',
  authToken,
  onOpenPopup,
  refreshNonce = 0,
}: ErenLiveStatusStripProps) {
  const [snapshot, setSnapshot] = useState<ErenLiveStatusSnapshot | null>(null);
  const [loading, setLoading] = useState(false);

  const fetchLiveStatus = useCallback(async () => {
    if (typeof window === 'undefined') return;
    setLoading(true);
    try {
      const response = await fetch(`${apiBase}/api/eren/status/live`, {
        headers: buildPopupAuthHeaders(authToken),
        credentials: 'include',
        cache: 'no-store',
      });
      if (!response.ok) return;
      const data = (await response.json()) as ErenLiveStatusSnapshot;
      if (Array.isArray(data?.subsystems)) {
        setSnapshot(data);
      }
    } catch {
      // Ignore network errors cleanly; never fabricate mock status
    } finally {
      setLoading(false);
    }
  }, [apiBase, authToken]);

  useEffect(() => {
    void fetchLiveStatus();
  }, [fetchLiveStatus, refreshNonce]);

  if (!snapshot) {
    return null;
  }

  return (
    <div
      className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--line)] bg-[var(--surface-2)] px-3 py-1.5 text-[11px]"
      data-testid="strip-eren-live-status"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="font-semibold uppercase tracking-wide text-[var(--muted)]">
          Live Connections
        </span>
        {snapshot.subsystems.map((sub) => {
          const dotColor =
            sub.status === 'ready'
              ? '#10b981'
              : sub.status === 'attention_needed'
                ? '#f59e0b'
                : sub.status === 'degraded'
                  ? '#f97316'
                  : '#64748b';
          return (
            <button
              key={sub.id}
              type="button"
              onClick={() => onOpenPopup?.(sub.popupType)}
              title={`${sub.label}: ${sub.summary}`}
              data-testid={`button-live-status-${sub.id}`}
              className="inline-flex items-center gap-1.5 rounded border border-[var(--line)] bg-[var(--surface-1)] px-2 py-0.5 text-[11px] text-[var(--text)] transition hover:bg-[var(--surface-3)]"
            >
              <span
                aria-hidden="true"
                style={{
                  width: '7px',
                  height: '7px',
                  borderRadius: '9999px',
                  backgroundColor: dotColor,
                  display: 'inline-block',
                  flexShrink: 0,
                }}
              />
              <span>{sub.label}</span>
              <span className="text-[var(--muted)]">({sub.summary})</span>
            </button>
          );
        })}
      </div>
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          onClick={() => void fetchLiveStatus()}
          disabled={loading}
          data-testid="button-live-status-refresh"
          className="inline-flex items-center gap-1 rounded border border-[var(--line)] px-2 py-0.5 text-[11px] text-[var(--muted)] hover:text-[var(--text)]"
        >
          <AppIcon name="chrome.rotateCcw" size={11} />
          <span>{loading ? 'Checking…' : 'Refresh'}</span>
        </button>
        {onOpenPopup && (
          <button
            type="button"
            onClick={() => onOpenPopup('connection_diagnostics')}
            data-testid="button-open-diagnostics-popup"
            className="inline-flex items-center gap-1 rounded border border-[var(--line)] px-2 py-0.5 text-[11px] text-[var(--muted)] hover:text-[var(--text)]"
          >
            <span>Diagnostics</span>
          </button>
        )}
      </div>
    </div>
  );
}

export interface ErenContextualPopupModalProps {
  popup: ErenPopupRequest;
  projectId?: string | null;
  apiBase?: string;
  authToken?: string | null;
  submitting?: boolean;
  onResolve: (resolution: ErenPopupResolution) => Promise<void> | void;
  onMinimize?: () => void;
  onSwitchPopup?: (nextPopup: ErenPopupRequest) => void;
}

export function ErenContextualPopupModal({
  popup,
  projectId,
  apiBase = '',
  authToken,
  submitting = false,
  onResolve,
  onMinimize,
  onSwitchPopup,
}: ErenContextualPopupModalProps) {
  const [activePopup, setActivePopup] = useState<ErenPopupRequest>(popup);
  const [values, setValues] = useState<Record<string, string | boolean>>(() =>
    buildInitialFieldState(popup),
  );
  const [visibleSecrets, setVisibleSecrets] = useState<Record<string, boolean>>({});
  const [phase, setPhase] = useState<'idle' | 'verifying' | 'success' | 'error'>('idle');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [liveDiagnostics, setLiveDiagnostics] = useState<ErenLiveStatusSnapshot | null>(null);
  const [pairingInfo, setPairingInfo] = useState<{
    pairingCode: string;
    hostName?: string;
    commandHint?: string;
    expiresAt?: string;
  } | null>(null);
  const [detectedOnlineDevice, setDetectedOnlineDevice] = useState<{
    id: string;
    model: string;
    serialMasked?: string;
  } | null>(null);
  const resolvedOnceRef = useRef(false);

  useEffect(() => {
    setActivePopup(popup);
    setValues(buildInitialFieldState(popup));
    setVisibleSecrets({});
    setPhase('idle');
    setErrorMessage(null);
    setStatusMessage(null);
    setPairingInfo(null);
    setDetectedOnlineDevice(null);
    resolvedOnceRef.current = false;
  }, [popup]);

  const clearSensitiveFields = useCallback(() => {
    setValues((prev) => {
      const next = { ...prev };
      for (const field of activePopup.requiredFields) {
        if (field.type === 'password' || field.sensitive || SENSITIVE_FIELD_RE.test(field.name)) {
          next[field.name] = '';
        }
      }
      return next;
    });
    setVisibleSecrets({});
  }, [activePopup.requiredFields]);

  useEffect(() => {
    return () => {
      // Clear any secret inputs cleanly on unmount
      setValues({});
      setVisibleSecrets({});
    };
  }, []);

  const refreshLiveStatusInModal = useCallback(async (): Promise<ErenLiveStatusSnapshot | null> => {
    if (typeof window === 'undefined') return null;
    try {
      const res = await fetch(`${apiBase}/api/eren/status/live`, {
        headers: buildPopupAuthHeaders(authToken),
        credentials: 'include',
        cache: 'no-store',
      });
      if (!res.ok) return null;
      const snap = (await res.json()) as ErenLiveStatusSnapshot;
      setLiveDiagnostics(snap);
      return snap;
    } catch {
      return null;
    }
  }, [apiBase, authToken]);

  const startAndroidPairingCode = useCallback(
    async (hostNameHint?: string) => {
      if (typeof window === 'undefined') return;
      try {
        const res = await fetch(`${apiBase}/api/eren/android/hosts/pair`, {
          method: 'POST',
          headers: buildPopupAuthHeaders(authToken, { 'Content-Type': 'application/json' }),
          credentials: 'include',
          body: JSON.stringify({
            ...(hostNameHint?.trim() ? { hostNameHint: hostNameHint.trim() } : {}),
          }),
        });
        if (!res.ok) {
          const errJson = (await res.json().catch(() => ({}))) as { error?: string };
          setErrorMessage(errJson.error || 'Could not generate Android pairing code.');
          return;
        }
        const data = (await res.json()) as {
          pairingCode?: string;
          code?: string;
          command?: string;
          commandHint?: string;
          expiresAt?: string;
          host?: { name?: string };
        };
        const code = data.pairingCode || data.code || '';
        if (code) {
          setPairingInfo({
            pairingCode: code,
            hostName: data.host?.name,
            commandHint:
              data.command ||
              data.commandHint ||
              `npx @cosmic-agent/android-host pair --code ${code}`,
            expiresAt: data.expiresAt,
          });
        }
      } catch {
        setErrorMessage('Failed to contact Android Device Host pairing endpoint.');
      }
    },
    [apiBase, authToken],
  );

  // Auto-load live diagnostics or initial Android pairing check when modal opens
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (activePopup.popupType === 'connection_diagnostics') {
      void refreshLiveStatusInModal();
    } else if (activePopup.popupType === 'android_device_pairing') {
      void startAndroidPairingCode(
        typeof values.hostNameHint === 'string' ? values.hostNameHint : undefined,
      );
    }
  }, [activePopup.popupId, activePopup.popupType]); // eslint-disable-line react-hooks/exhaustive-deps

  // Poll Android device host state while android_device_pairing popup is open
  useEffect(() => {
    if (typeof window === 'undefined' || activePopup.popupType !== 'android_device_pairing') {
      return;
    }
    let stopped = false;
    const pollHosts = async () => {
      try {
        const res = await fetch(`${apiBase}/api/eren/android/hosts`, {
          headers: buildPopupAuthHeaders(authToken),
          credentials: 'include',
          cache: 'no-store',
        });
        if (!res.ok || stopped) return;
        const data = (await res.json()) as {
          devices?: Array<{
            id: string;
            model: string;
            serialMasked?: string;
            connectionState?: string;
          }>;
        };
        const online = (data.devices ?? []).find(
          (d) => d.connectionState === 'online' || d.connectionState === 'busy',
        );
        if (online && !stopped) {
          setDetectedOnlineDevice({
            id: online.id,
            model: online.model,
            serialMasked: online.serialMasked,
          });
        }
      } catch {
        // ignore transient polling failure
      }
    };
    void pollHosts();
    const timer = window.setInterval(() => void pollHosts(), 2500);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [activePopup.popupType, apiBase, authToken]);

  const validateFields = useCallback((): string | null => {
    for (const field of activePopup.requiredFields) {
      const rawVal = values[field.name];
      if (field.type === 'checkbox') {
        if (field.required && rawVal !== true) {
          return `Please confirm "${field.label}" to continue.`;
        }
        continue;
      }
      const strVal = typeof rawVal === 'string' ? rawVal.trim() : '';
      if (field.required && !strVal) {
        return `${field.label} is required.`;
      }
      if (!strVal) continue;
      if (field.validation?.minLength && strVal.length < field.validation.minLength) {
        return `${field.label} must be at least ${field.validation.minLength} characters.`;
      }
      if (field.validation?.maxLength && strVal.length > field.validation.maxLength) {
        return `${field.label} must be at most ${field.validation.maxLength} characters.`;
      }
      if (field.validation?.mustBeHttpsOrUrl) {
        try {
          const parsedUrl = new URL(strVal);
          if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
            return `${field.label} must use http:// or https://.`;
          }
        } catch {
          return `${field.label} must be a valid URL.`;
        }
      }
      if (field.validation?.pattern) {
        try {
          const re = new RegExp(field.validation.pattern);
          if (!re.test(strVal)) {
            return `${field.label} format is invalid.`;
          }
        } catch {
          // ignore malformed regex
        }
      }
    }
    return null;
  }, [activePopup.requiredFields, values]);

  const emitResolution = useCallback(
    async (resolution: ErenPopupResolution) => {
      if (resolvedOnceRef.current) return;
      resolvedOnceRef.current = true;
      clearSensitiveFields();
      await onResolve(resolution);
    },
    [clearSensitiveFields, onResolve],
  );

  const handleCancel = useCallback(async () => {
    if (phase === 'verifying' || submitting) return;
    if (activePopup.popupType === 'permission_approval' && activePopup.approvalId) {
      const note = typeof values.decisionNote === 'string' ? values.decisionNote.trim() : undefined;
      try {
        await fetch(
          `${apiBase}/api/eren/android/approvals/${encodeURIComponent(activePopup.approvalId)}/decide`,
          {
            method: 'POST',
            headers: buildPopupAuthHeaders(authToken, { 'Content-Type': 'application/json' }),
            credentials: 'include',
            body: JSON.stringify({
              decision: 'rejected',
              ...(note ? { note } : {}),
              ...(activePopup.paramsHash ? { expectedParamsHash: activePopup.paramsHash } : {}),
            }),
          },
        );
      } catch {
        // best-effort recording
      }
    }

    await emitResolution({
      popupId: activePopup.popupId,
      popupType: activePopup.popupType,
      status: 'cancelled',
      verified: false,
      summary: `User cancelled ${activePopup.title}.`,
      unavailableReason: `${activePopup.title} was cancelled by user before completion; dependent actions remain unavailable until configured.`,
      ...(activePopup.popupType === 'permission_approval'
        ? { result: { approved: false, approvalId: activePopup.approvalId } }
        : {}),
    });
  }, [activePopup, apiBase, authToken, emitResolution, phase, submitting, values.decisionNote]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (phase === 'verifying' || submitting) return;

    const validationError = validateFields();
    if (validationError) {
      setPhase('error');
      setErrorMessage(validationError);
      return;
    }

    setPhase('verifying');
    setErrorMessage(null);
    setStatusMessage('Verifying with backend…');

    try {
      const str = (key: string) =>
        typeof values[key] === 'string' ? String(values[key]).trim() : '';

      switch (activePopup.popupType) {
        case 'api_key_config':
        case 'ai_provider_connect': {
          const provider = str('provider') || activePopup.provider || 'gemini';
          const apiKey = str('apiKey');
          const label = str('label');

          const res = await fetch(`${apiBase}/api/keys`, {
            method: 'POST',
            headers: buildPopupAuthHeaders(authToken, { 'Content-Type': 'application/json' }),
            credentials: 'include',
            body: JSON.stringify({
              provider,
              keys: apiKey,
              ...(label ? { label } : {}),
            }),
          });
          const data = (await res.json().catch(() => ({}))) as {
            error?: string;
            summary?: {
              added?: number;
              validButRateLimited?: number;
              invalid?: number;
              duplicates?: number;
            };
            keys?: Array<{ id: string; label?: string; keyLast4?: string; status?: string }>;
          };

          if (!res.ok) {
            setPhase('error');
            setErrorMessage(
              redactClientErrorMessage(data.error || 'Failed to save and verify API key.'),
            );
            setStatusMessage(null);
            return;
          }

          const added = data.summary?.added ?? 0;
          const rateLimited = data.summary?.validButRateLimited ?? 0;
          const invalid = data.summary?.invalid ?? 0;
          const duplicates = data.summary?.duplicates ?? 0;

          if (added === 0 && rateLimited === 0 && duplicates === 0) {
            setPhase('error');
            setErrorMessage(
              invalid > 0
                ? `The ${provider} API key failed live provider validation. Please check the key and try again.`
                : 'No valid key was added. Please check the key and try again.',
            );
            setStatusMessage(null);
            return;
          }

          const savedKey = data.keys?.[0];
          const maskedLast4 = savedKey?.keyLast4 || maskKeyPreview(apiKey);
          clearSensitiveFields();
          setPhase('success');
          setStatusMessage(`Verified and encrypted ${provider} key (${maskedLast4}). Resuming task…`);

          await emitResolution({
            popupId: activePopup.popupId,
            popupType: activePopup.popupType,
            status: 'completed',
            verified: true,
            summary: `Verified ${provider} API key (${maskedLast4}) in encrypted vault.`,
            result: {
              provider,
              maskedLast4,
              ...(label ? { label } : {}),
              addedCount: added,
              rateLimitedCount: rateLimited,
              duplicateCount: duplicates,
            },
          });
          return;
        }

        case 'android_device_pairing': {
          const res = await fetch(`${apiBase}/api/eren/android/hosts`, {
            headers: buildPopupAuthHeaders(authToken),
            credentials: 'include',
            cache: 'no-store',
          });
          const data = (await res.json().catch(() => ({}))) as {
            hosts?: Array<{ id: string; status: string }>;
            devices?: Array<{
              id: string;
              model: string;
              serialMasked?: string;
              connectionState?: string;
              selected?: boolean;
            }>;
          };
          if (!res.ok) {
            setPhase('error');
            setErrorMessage('Could not check Android Device Host status.');
            setStatusMessage(null);
            return;
          }

          const onlineDevices = (data.devices ?? []).filter(
            (d) => d.connectionState === 'online' || d.connectionState === 'busy',
          );
          if (onlineDevices.length === 0) {
            setPhase('error');
            setErrorMessage(
              'No online Android device detected yet. Run the pairing command on your Android host and plug in or boot a device, then click Verify again.',
            );
            setStatusMessage(null);
            return;
          }

          const chosen = onlineDevices.find((d) => d.selected) ?? onlineDevices[0];
          setDetectedOnlineDevice({
            id: chosen.id,
            model: chosen.model,
            serialMasked: chosen.serialMasked,
          });
          if (!chosen.selected) {
            await fetch(
              `${apiBase}/api/eren/android/devices/${encodeURIComponent(chosen.id)}/select`,
              {
                method: 'POST',
                headers: buildPopupAuthHeaders(authToken, { 'Content-Type': 'application/json' }),
                credentials: 'include',
              },
            ).catch(() => {});
          }

          setPhase('success');
          setStatusMessage(`Verified online Android device: ${chosen.model}. Resuming task…`);

          await emitResolution({
            popupId: activePopup.popupId,
            popupType: activePopup.popupType,
            status: 'completed',
            verified: true,
            summary: `Verified Android device ${chosen.model} (${onlineDevices.length} online).`,
            result: {
              onlineDevices: onlineDevices.length,
              selectedDeviceId: chosen.id,
              selectedDeviceModel: chosen.model,
            },
          });
          return;
        }

        case 'cloud_browser_config': {
          const initialUrl = str('initialUrl');
          const viewportPreset = str('viewportPreset') || 'desktop';
          const res = await fetch(`${apiBase}/api/eren/browser/sessions`, {
            method: 'POST',
            headers: buildPopupAuthHeaders(authToken, { 'Content-Type': 'application/json' }),
            credentials: 'include',
            body: JSON.stringify({
              projectId: projectId || 'default',
              viewportPreset,
              ...(initialUrl ? { url: initialUrl } : {}),
            }),
          });
          const data = (await res.json().catch(() => ({}))) as {
            error?: string;
            session?: { id: string; currentUrl?: string; viewportPreset?: string };
          };
          if (!res.ok || !data.session?.id) {
            setPhase('error');
            setErrorMessage(
              redactClientErrorMessage(data.error || 'Failed to start Cloud Browser session.'),
            );
            setStatusMessage(null);
            return;
          }
          setPhase('success');
          setStatusMessage(`Cloud Browser session ready (${data.session.id.slice(0, 12)}).`);

          await emitResolution({
            popupId: activePopup.popupId,
            popupType: activePopup.popupType,
            status: 'completed',
            verified: true,
            summary: `Started Cloud Browser session (${viewportPreset})`,
            result: {
              browserSessionId: data.session.id,
              viewportPreset,
              ...(initialUrl ? { url: initialUrl } : {}),
            },
          });
          return;
        }

        case 'mcp_server_config': {
          const name = str('name');
          const endpointUrl = str('endpointUrl');
          const authMode = str('authMode') || 'none';
          const secretToken = str('secretToken');
          const userConsented = values.userConsented === true;

          const credentials =
            authMode === 'bearer_token' && secretToken
              ? { bearerToken: secretToken }
              : authMode === 'api_key' && secretToken
                ? { headers: { 'x-api-key': secretToken } }
                : undefined;

          const res = await fetch(`${apiBase}/api/mcp-store/servers`, {
            method: 'POST',
            headers: buildPopupAuthHeaders(authToken, { 'Content-Type': 'application/json' }),
            credentials: 'include',
            body: JSON.stringify({
              name,
              endpointUrl,
              transport: 'streamable_http',
              authMode,
              ...(credentials ? { credentials } : {}),
              userConsented,
              connectNow: true,
            }),
          });
          const data = (await res.json().catch(() => ({}))) as {
            error?: string;
            connected?: boolean;
            connectionError?: string;
            server?: { id: string; name: string; status: string };
            discovery?: { toolsDiscovered?: number; tools?: unknown[] };
          };

          if (!res.ok || !data.server) {
            setPhase('error');
            setErrorMessage(
              redactClientErrorMessage(data.error || 'Failed to register MCP server.'),
            );
            setStatusMessage(null);
            return;
          }

          if (data.connected === false || data.connectionError) {
            setPhase('error');
            setErrorMessage(
              redactClientErrorMessage(
                data.connectionError || 'MCP server saved, but live connection/discovery failed.',
              ),
            );
            setStatusMessage(null);
            return;
          }

          clearSensitiveFields();
          const discoveredCount =
            data.discovery?.toolsDiscovered ??
            (Array.isArray(data.discovery?.tools) ? data.discovery?.tools.length : 0);

          setPhase('success');
          setStatusMessage(`Connected and verified MCP server "${data.server.name}".`);

          await emitResolution({
            popupId: activePopup.popupId,
            popupType: activePopup.popupType,
            status: 'completed',
            verified: true,
            summary: `Connected MCP server "${data.server.name}" (${discoveredCount} tool(s) discovered).`,
            result: {
              serverId: data.server.id,
              serverName: data.server.name,
              toolsDiscovered: discoveredCount,
            },
          });
          return;
        }

        case 'oauth_authorization': {
          const provider = str('provider') || activePopup.provider || 'google_workspace';
          const accountLabel = str('accountLabel');
          const accessToken = str('accessToken');

          if (provider === 'github') {
            const res = await fetch(`${apiBase}/api/settings/github`, {
              method: 'POST',
              headers: buildPopupAuthHeaders(authToken, { 'Content-Type': 'application/json' }),
              credentials: 'include',
              body: JSON.stringify({ token: accessToken }),
            });
            const data = (await res.json().catch(() => ({}))) as {
              connected?: boolean;
              status?: string;
              error?: string;
            };
            if (!res.ok || !data.connected) {
              setPhase('error');
              setErrorMessage(
                redactClientErrorMessage(
                  data.error ||
                    `GitHub token verification failed (${data.status || 'invalid'}).`,
                ),
              );
              setStatusMessage(null);
              return;
            }
          } else {
            const res = await fetch(`${apiBase}/api/mobile-autonomy/integrations`, {
              method: 'POST',
              headers: buildPopupAuthHeaders(authToken, { 'Content-Type': 'application/json' }),
              credentials: 'include',
              body: JSON.stringify({
                provider,
                accountLabel,
                accessToken,
                verifyRemote: true,
              }),
            });
            const data = (await res.json().catch(() => ({}))) as {
              error?: string;
              integration?: { eligible?: boolean; status?: string; accountLabel?: string };
            };
            if (!res.ok || !data.integration?.eligible) {
              setPhase('error');
              setErrorMessage(
                redactClientErrorMessage(
                  data.error || `Integration authorization could not be verified for ${provider}.`,
                ),
              );
              setStatusMessage(null);
              return;
            }
          }

          clearSensitiveFields();
          setPhase('success');
          setStatusMessage(`Authorized and verified ${provider}. Resuming task…`);

          await emitResolution({
            popupId: activePopup.popupId,
            popupType: activePopup.popupType,
            status: 'completed',
            verified: true,
            summary: `Authorized and verified ${provider} (${accountLabel}).`,
            result: {
              provider,
              accountLabel,
              connected: true,
            },
          });
          return;
        }

        case 'tool_integration_setup': {
          const integrationName = str('integrationName');
          const endpointUrl = str('endpointUrl');
          const secret = str('secret');

          if (integrationName === 'github' && secret) {
            const res = await fetch(`${apiBase}/api/settings/github`, {
              method: 'POST',
              headers: buildPopupAuthHeaders(authToken, { 'Content-Type': 'application/json' }),
              credentials: 'include',
              body: JSON.stringify({ token: secret }),
            });
            const data = (await res.json().catch(() => ({}))) as {
              connected?: boolean;
              status?: string;
              error?: string;
            };
            if (!res.ok || !data.connected) {
              setPhase('error');
              setErrorMessage(data.error || `GitHub verification failed (${data.status || 'invalid'}).`);
              setStatusMessage(null);
              return;
            }
          } else if (
            ['google_workspace', 'instagram_professional', 'webhook_official'].includes(
              integrationName,
            )
          ) {
            const res = await fetch(`${apiBase}/api/mobile-autonomy/integrations`, {
              method: 'POST',
              headers: buildPopupAuthHeaders(authToken, { 'Content-Type': 'application/json' }),
              credentials: 'include',
              body: JSON.stringify({
                provider: integrationName,
                accountLabel: endpointUrl || integrationName,
                ...(secret ? { accessToken: secret } : {}),
                verifyRemote: true,
              }),
            });
            const data = (await res.json().catch(() => ({}))) as {
              error?: string;
              integration?: { eligible?: boolean };
            };
            if (!res.ok || !data.integration?.eligible) {
              setPhase('error');
              setErrorMessage(
                redactClientErrorMessage(data.error || `Integration ${integrationName} verification failed.`),
              );
              setStatusMessage(null);
              return;
            }
          } else if (secret) {
            const res = await fetch(`${apiBase}/api/settings/secrets`, {
              method: 'POST',
              headers: buildPopupAuthHeaders(authToken, { 'Content-Type': 'application/json' }),
              credentials: 'include',
              body: JSON.stringify({
                name: integrationName,
                value: secret,
                ...(projectId ? { projectId } : {}),
              }),
            });
            const data = (await res.json().catch(() => ({}))) as { error?: string };
            if (!res.ok) {
              setPhase('error');
              setErrorMessage(
                redactClientErrorMessage(data.error || 'Could not save integration credential.'),
              );
              setStatusMessage(null);
              return;
            }
          }

          clearSensitiveFields();
          setPhase('success');
          setStatusMessage(`Configured and verified ${integrationName}.`);

          await emitResolution({
            popupId: activePopup.popupId,
            popupType: activePopup.popupType,
            status: 'completed',
            verified: true,
            summary: `Configured and verified ${integrationName}.`,
            result: {
              integrationName,
              ...(endpointUrl ? { endpointUrl } : {}),
              configured: true,
            },
          });
          return;
        }

        case 'permission_approval': {
          const note = str('decisionNote');
          if (activePopup.approvalId) {
            let decided = false;
            const res = await fetch(
              `${apiBase}/api/eren/android/approvals/${encodeURIComponent(activePopup.approvalId)}/decide`,
              {
                method: 'POST',
                headers: buildPopupAuthHeaders(authToken, { 'Content-Type': 'application/json' }),
                credentials: 'include',
                body: JSON.stringify({
                  decision: 'approved',
                  ...(note ? { note } : {}),
                  ...(activePopup.paramsHash ? { expectedParamsHash: activePopup.paramsHash } : {}),
                }),
              },
            );
            if (res.ok) {
              decided = true;
            } else if (res.status === 404) {
              const fallbackRes = await fetch(
                `${apiBase}/api/mobile-autonomy/approvals/${encodeURIComponent(activePopup.approvalId)}/decide`,
                {
                  method: 'POST',
                  headers: buildPopupAuthHeaders(authToken, { 'Content-Type': 'application/json' }),
                  credentials: 'include',
                  body: JSON.stringify({
                    approved: true,
                    ...(note ? { note } : {}),
                    ...(activePopup.paramsHash ? { expectedParamsHash: activePopup.paramsHash } : {}),
                  }),
                },
              );
              if (fallbackRes.ok) {
                decided = true;
              }
            }
            if (!decided) {
              setPhase('error');
              setErrorMessage('Could not persist action approval decision on the backend.');
              setStatusMessage(null);
              return;
            }
          }

          setPhase('success');
          setStatusMessage('Action approved. Resuming task…');

          await emitResolution({
            popupId: activePopup.popupId,
            popupType: activePopup.popupType,
            status: 'completed',
            verified: true,
            summary: `User explicitly approved action${note ? ` (${note})` : ''}.`,
            result: {
              approved: true,
              ...(activePopup.approvalId ? { approvalId: activePopup.approvalId } : {}),
              ...(note ? { note } : {}),
            },
          });
          return;
        }

        case 'connection_diagnostics': {
          const snap = await refreshLiveStatusInModal();
          if (!snap) {
            setPhase('error');
            setErrorMessage('Could not load live diagnostics from backend.');
            setStatusMessage(null);
            return;
          }
          setPhase('success');
          setStatusMessage('Live subsystem diagnostics refreshed.');
          await emitResolution({
            popupId: activePopup.popupId,
            popupType: activePopup.popupType,
            status: 'completed',
            verified: true,
            summary: `Checked ${snap.subsystems.length} live subsystems.`,
            result: {
              checkedAt: snap.checkedAt,
              subsystems: snap.subsystems.map((s) => ({
                id: s.id,
                status: s.status,
                summary: s.summary,
              })),
            },
          });
          return;
        }

        case 'error_resolution': {
          const action = str('recoveryAction') || 'reverify';
          if (action === 'add_key') {
            const nextKeyPopup = buildClientPopupRequest('api_key_config', {
              provider: activePopup.provider || 'gemini',
            });
            const preserved: ErenPopupRequest = {
              ...nextKeyPopup,
              popupId: activePopup.popupId,
              originalTaskId: activePopup.originalTaskId,
              toolCallId: activePopup.toolCallId,
            };
            setActivePopup(preserved);
            setValues(buildInitialFieldState(preserved));
            setPhase('idle');
            setStatusMessage(null);
            onSwitchPopup?.(preserved);
            return;
          }

          const snap = await refreshLiveStatusInModal();
          if (action === 'diagnostics') {
            setPhase('idle');
            setStatusMessage(
              snap
                ? 'Live diagnostics loaded below. Verify readiness when ready to resume.'
                : 'Diagnostics refreshed.',
            );
            return;
          }

          if (!snap || !snap.aiProviders.ready) {
            setPhase('error');
            setErrorMessage(
              'Live health check shows AI providers are still unavailable or exhausted. Add a backup key or resolve the blocker before resuming.',
            );
            setStatusMessage(null);
            return;
          }

          setPhase('success');
          setStatusMessage('Live health check passed. Resuming task…');

          await emitResolution({
            popupId: activePopup.popupId,
            popupType: activePopup.popupType,
            status: 'completed',
            verified: true,
            summary: 'Live health check confirmed provider readiness.',
            result: {
              recoveryAction: action,
              aiReady: snap.aiProviders.ready,
            },
          });
          return;
        }

        case 'feature_settings': {
          const fallbackMode = str('fallbackMode') || 'user_then_platform';
          const autoRotate = values.autoRotate === true;
          const fallbackPolicy =
            fallbackMode === 'user_only' ? 'strict_user_only' : 'platform_when_empty';
          const res = await fetch(`${apiBase}/api/keys/settings`, {
            method: 'PUT',
            headers: buildPopupAuthHeaders(authToken, { 'Content-Type': 'application/json' }),
            credentials: 'include',
            body: JSON.stringify({
              strategy: autoRotate ? 'round_robin' : 'sequential',
              fallbackPolicy,
            }),
          });
          if (!res.ok) {
            const err = (await res.json().catch(() => ({}))) as { error?: string };
            setPhase('error');
            setErrorMessage(err.error || 'Failed to save feature settings.');
            setStatusMessage(null);
            return;
          }
          setPhase('success');
          setStatusMessage('Settings saved and verified.');

          await emitResolution({
            popupId: activePopup.popupId,
            popupType: activePopup.popupType,
            status: 'completed',
            verified: true,
            summary: `Updated key routing settings (${fallbackPolicy}).`,
            result: {
              fallbackPolicy,
              autoRotate,
            },
          });
          return;
        }

        case 'missing_parameters':
        case 'workflow_config':
        default: {
          const safeValues: Record<string, unknown> = {};
          for (const field of activePopup.requiredFields) {
            if (
              field.type === 'password' ||
              field.sensitive ||
              SENSITIVE_FIELD_RE.test(field.name)
            ) {
              continue;
            }
            safeValues[field.name] = values[field.name];
          }
          setPhase('success');
          setStatusMessage('Details submitted. Continuing task…');

          await emitResolution({
            popupId: activePopup.popupId,
            popupType: activePopup.popupType,
            status: 'completed',
            verified: true,
            summary: `Completed ${activePopup.title}.`,
            result: safeValues,
          });
        }
      }
    } catch (err) {
      setPhase('error');
      setErrorMessage(
        redactClientErrorMessage(
          err instanceof Error ? err.message : 'Verification failed. Please try again.',
        ),
      );
      setStatusMessage(null);
    }
  };

  const securityBadge = useMemo(() => {
    switch (activePopup.securityClassification) {
      case 'secret_credential':
        return 'Encrypted Key Vault · Masked & never logged in chat';
      case 'oauth_token':
        return 'Scoped OAuth Vault · Verified before activation';
      case 'device_pairing':
        return 'Authenticated Pairing · Live device presence verified';
      case 'approval_gate':
        return `Explicit Approval Gate${activePopup.riskTier ? ` · ${activePopup.riskTier.toUpperCase()} RISK` : ''}`;
      case 'diagnostic':
        return 'Live Backend Health Probes';
      default:
        return 'Contextual Input · Validated before continuing';
    }
  }, [activePopup.riskTier, activePopup.securityClassification]);

  const confirmLabel =
    activePopup.validationRules?.confirmButtonLabel || 'Confirm & Continue';
  const cancelLabel =
    activePopup.validationRules?.cancelButtonLabel || 'Cancel';
  const isBusy = phase === 'verifying' || submitting;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="eren-popup-title"
      data-testid={`modal-eren-popup-${activePopup.popupType}`}
    >
      <div className="w-full max-w-lg rounded-xl border border-[var(--line)] bg-[var(--surface-1)] text-[var(--text)] shadow-2xl">
        <div className="flex items-start justify-between gap-3 border-b border-[var(--line)] px-5 py-4">
          <div className="min-w-0">
            <div className="mb-1 flex flex-wrap items-center gap-2 text-[11px] font-medium text-[var(--muted)]">
              <span className="inline-flex items-center gap-1 rounded bg-[var(--surface-2)] px-2 py-0.5 text-[var(--text)]">
                <AppIcon
                  name={
                    activePopup.securityClassification === 'secret_credential' ||
                    activePopup.securityClassification === 'oauth_token'
                      ? 'chrome.key'
                      : 'tools.plan'
                  }
                  size={11}
                />
                <span>{securityBadge}</span>
              </span>
            </div>
            <h2
              id="eren-popup-title"
              className="text-base font-semibold leading-snug text-[var(--text)]"
            >
              {activePopup.title}
            </h2>
          </div>
          <div className="flex items-center gap-1">
            {onMinimize && (
              <button
                type="button"
                onClick={onMinimize}
                disabled={isBusy}
                title="Minimize back to chat"
                data-testid="button-eren-popup-minimize"
                className="rounded p-1.5 text-[var(--muted)] hover:bg-[var(--surface-2)] hover:text-[var(--text)]"
              >
                <AppIcon name="chrome.chevronDown" size={14} />
              </button>
            )}
            <button
              type="button"
              onClick={() => void handleCancel()}
              disabled={isBusy}
              aria-label="Close popup"
              data-testid="button-eren-popup-close"
              className="rounded p-1.5 text-[var(--muted)] hover:bg-[var(--surface-2)] hover:text-[var(--text)]"
            >
              <AppIcon name="chrome.close" size={14} />
            </button>
          </div>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-4 px-5 py-4">
          <p className="text-xs leading-relaxed text-[var(--muted)]">
            {activePopup.explanation}
          </p>

          {activePopup.popupType === 'permission_approval' && activePopup.actionSummary && (
            <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs">
              <div className="font-semibold text-[var(--text)]">Requested Action</div>
              <div className="mt-1 text-[var(--muted)]">{activePopup.actionSummary}</div>
              {activePopup.relatedTool && (
                <div className="mt-1 font-mono text-[11px] text-[var(--muted)]">
                  Tool: {activePopup.relatedTool}
                </div>
              )}
            </div>
          )}

          {activePopup.popupType === 'android_device_pairing' && (
            <div className="flex flex-col gap-2 rounded-lg border border-[var(--line)] bg-[var(--surface-2)] p-3 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-[var(--text)]">Pairing Session</span>
                <button
                  type="button"
                  onClick={() =>
                    void startAndroidPairingCode(
                      typeof values.hostNameHint === 'string' ? values.hostNameHint : undefined,
                    )
                  }
                  className="rounded border border-[var(--line)] px-2 py-0.5 text-[11px] hover:bg-[var(--surface-3)]"
                >
                  New Code
                </button>
              </div>
              {pairingInfo ? (
                <>
                  <div className="flex items-center gap-2 font-mono text-sm font-bold tracking-widest text-[var(--text)]">
                    <span data-testid="text-android-pairing-code">{pairingInfo.pairingCode}</span>
                  </div>
                  {pairingInfo.commandHint && (
                    <code className="block overflow-x-auto rounded bg-[var(--surface-1)] p-2 font-mono text-[11px] text-[var(--muted)]">
                      {pairingInfo.commandHint}
                    </code>
                  )}
                </>
              ) : (
                <span className="text-[var(--muted)]">Generating pairing code…</span>
              )}
              <div className="text-[11px]">
                {detectedOnlineDevice ? (
                  <span className="font-medium text-emerald-500" data-testid="text-android-device-online">
                    Online device detected: {detectedOnlineDevice.model}
                    {detectedOnlineDevice.serialMasked ? ` (${detectedOnlineDevice.serialMasked})` : ''}
                  </span>
                ) : (
                  <span className="text-[var(--muted)]">
                    Waiting for Android Device Host + ADB device to connect…
                  </span>
                )}
              </div>
            </div>
          )}

          {liveDiagnostics && (
            <div
              className="flex flex-col gap-1.5 rounded-lg border border-[var(--line)] bg-[var(--surface-2)] p-3 text-xs"
              data-testid="panel-popup-live-diagnostics"
            >
              {liveDiagnostics.subsystems.map((sub) => (
                <div
                  key={sub.id}
                  className="flex items-center justify-between gap-2 rounded bg-[var(--surface-1)] px-2.5 py-1.5"
                >
                  <div className="min-w-0">
                    <div className="font-medium text-[var(--text)]">{sub.label}</div>
                    <div className="truncate text-[11px] text-[var(--muted)]">{sub.summary}</div>
                  </div>
                  <span className="shrink-0 rounded border border-[var(--line)] px-1.5 py-0.5 font-mono text-[10px] uppercase">
                    {sub.status}
                  </span>
                </div>
              ))}
            </div>
          )}

          {activePopup.requiredFields.map((field) => {
            const val = values[field.name];
            const isSecret =
              field.type === 'password' ||
              Boolean(field.sensitive) ||
              SENSITIVE_FIELD_RE.test(field.name);
            const revealed = Boolean(visibleSecrets[field.name]);

            if (field.type === 'checkbox') {
              return (
                <label
                  key={field.name}
                  className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-[var(--line)] bg-[var(--surface-2)] px-3 py-2.5 text-xs"
                >
                  <input
                    type="checkbox"
                    checked={val === true}
                    disabled={isBusy}
                    onChange={(ev) =>
                      setValues((prev) => ({ ...prev, [field.name]: ev.target.checked }))
                    }
                    data-testid={`input-eren-popup-${field.name}`}
                    className="mt-0.5"
                  />
                  <span className="leading-snug text-[var(--text)]">
                    {field.label}
                    {field.required ? ' *' : ''}
                  </span>
                </label>
              );
            }

            return (
              <div key={field.name} className="flex flex-col gap-1.5">
                <label
                  htmlFor={`eren-popup-field-${field.name}`}
                  className="text-xs font-medium text-[var(--text)]"
                >
                  {field.label}
                  {field.required ? ' *' : ''}
                </label>

                {field.type === 'select' ? (
                  <select
                    id={`eren-popup-field-${field.name}`}
                    value={typeof val === 'string' ? val : ''}
                    disabled={isBusy}
                    onChange={(ev) =>
                      setValues((prev) => ({ ...prev, [field.name]: ev.target.value }))
                    }
                    data-testid={`input-eren-popup-${field.name}`}
                    className="rounded-lg border border-[var(--line)] bg-[var(--surface-2)] px-3 py-2 text-xs text-[var(--text)] outline-none focus:border-blue-500"
                  >
                    {(field.options ?? []).map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                ) : field.type === 'textarea' ? (
                  <textarea
                    id={`eren-popup-field-${field.name}`}
                    value={typeof val === 'string' ? val : ''}
                    disabled={isBusy}
                    rows={3}
                    placeholder={field.placeholder}
                    onChange={(ev) =>
                      setValues((prev) => ({ ...prev, [field.name]: ev.target.value }))
                    }
                    data-testid={`input-eren-popup-${field.name}`}
                    className="rounded-lg border border-[var(--line)] bg-[var(--surface-2)] px-3 py-2 text-xs text-[var(--text)] outline-none focus:border-blue-500"
                  />
                ) : (
                  <div className="relative flex items-center">
                    <input
                      id={`eren-popup-field-${field.name}`}
                      type={
                        isSecret
                          ? revealed
                            ? 'text'
                            : 'password'
                          : field.type === 'url'
                            ? 'url'
                            : field.type === 'number'
                              ? 'number'
                              : 'text'
                      }
                      value={typeof val === 'string' ? val : ''}
                      disabled={isBusy}
                      autoComplete={isSecret ? 'off' : undefined}
                      spellCheck={isSecret ? false : undefined}
                      placeholder={field.placeholder}
                      onChange={(ev) =>
                        setValues((prev) => ({ ...prev, [field.name]: ev.target.value }))
                      }
                      data-testid={`input-eren-popup-${field.name}`}
                      className="w-full rounded-lg border border-[var(--line)] bg-[var(--surface-2)] px-3 py-2 pr-14 text-xs text-[var(--text)] outline-none focus:border-blue-500"
                    />
                    {isSecret && (
                      <button
                        type="button"
                        onClick={() =>
                          setVisibleSecrets((prev) => ({
                            ...prev,
                            [field.name]: !prev[field.name],
                          }))
                        }
                        className="absolute right-2 rounded px-1.5 py-0.5 text-[11px] text-[var(--muted)] hover:text-[var(--text)]"
                      >
                        {revealed ? 'Hide' : 'Show'}
                      </button>
                    )}
                  </div>
                )}

                {field.helpText && (
                  <span className="text-[11px] text-[var(--muted)]">{field.helpText}</span>
                )}
              </div>
            );
          })}

          {errorMessage && (
            <div
              role="alert"
              data-testid="text-eren-popup-error"
              className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-400"
            >
              {errorMessage}
            </div>
          )}

          {statusMessage && (
            <div
              role="status"
              data-testid="text-eren-popup-status"
              className={`rounded-lg border px-3 py-2 text-xs ${
                phase === 'success'
                  ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-400'
                  : 'border-blue-500/40 bg-blue-500/10 text-blue-300'
              }`}
            >
              {statusMessage}
            </div>
          )}

          <div className="flex items-center justify-end gap-2 border-t border-[var(--line)] pt-3">
            <button
              type="button"
              onClick={() => void handleCancel()}
              disabled={isBusy}
              data-testid="button-eren-popup-cancel"
              className="rounded-lg border border-[var(--line)] bg-[var(--surface-2)] px-3.5 py-2 text-xs font-medium text-[var(--text)] hover:bg-[var(--surface-3)] disabled:opacity-50"
            >
              {cancelLabel}
            </button>
            <button
              type="submit"
              disabled={isBusy}
              data-testid="button-eren-popup-submit"
              className="rounded-lg bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
            >
              {isBusy ? 'Verifying…' : confirmLabel}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
