import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppIcon } from '../icons';
import { getStoredSessionToken } from '@/lib/session-token';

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
  | 'feature_settings'
  | 'question_popup'
  | 'visual_demo_popup';

export interface ErenQuestionOption {
  id: string;
  label: string;
  value: string;
}

export interface ErenQuestionPopupPayload {
  request_id: string;
  question: string;
  explanation: string;
  options: ErenQuestionOption[];
  allow_other: boolean;
  allow_skip: boolean;
  selection_mode: 'single' | 'multiple';
  expires_in_ms?: number;
}

export interface ErenVisualDemoPreviewItem {
  id: string;
  title: string;
  description: string;
  image_url?: string;
  asset_ref?: string;
  asset_kind?:
    | 'screenshot'
    | 'html_preview'
    | 'project_asset'
    | 'verified_url'
    | 'generated_design';
  html_preview?: {
    html: string;
    css?: string;
  };
  resolved_src?: string;
  verified_hash?: string;
  width?: number;
  height?: number;
}

export interface ErenVisualDemoPopupPayload {
  request_id: string;
  title: string;
  description: string;
  previews: ErenVisualDemoPreviewItem[];
  expires_in_ms?: number;
}

export type ErenPopupSecurityClassification =
  | 'secret_credential'
  | 'oauth_token'
  | 'device_pairing'
  | 'approval_gate'
  | 'standard_input'
  | 'diagnostic';

export type ErenPopupLifecycleStage =
  | 'REQUESTED'
  | 'EMITTED'
  | 'RECEIVED'
  | 'RENDERED'
  | 'SUBMITTED'
  | 'COMPLETED'
  | 'CANCELLED'
  | 'FAILED'
  | 'EXPIRED';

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
  requestId?: string;
  popupId: string;
  popupType: ErenPopupType;
  title: string;
  description?: string;
  explanation: string;
  requiredFields: ErenPopupField[];
  questionPayload?: ErenQuestionPopupPayload;
  visualDemoPayload?: ErenVisualDemoPopupPayload;
  conversationId?: string;
  validationRules?: {
    requireBackendVerification?: boolean;
    requireExplicitConsent?: boolean;
    confirmButtonLabel?: string;
    cancelButtonLabel?: string;
  };
  securityClassification: ErenPopupSecurityClassification;
  relatedCapability?: string;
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
  expiresAt?: string;
  cancelledAt?: string;
  lifecycleState?: ErenPopupLifecycleStage;
  lifecycleTimestamps?: Partial<Record<ErenPopupLifecycleStage, string>>;
  renderError?: string;
}

export interface ErenPopupResolution {
  requestId?: string;
  popupId: string;
  popupType: ErenPopupType;
  status: 'completed' | 'submitted' | 'skipped' | 'cancelled' | 'failed';
  verified: boolean;
  summary: string;
  unavailableReason?: string;
  selected_option_id?: string | null;
  selected_option_ids?: string[];
  selected_value?: string | string[] | null;
  other_text?: string;
  selected_preview_id?: string | null;
  duplicate?: boolean;
  alreadyResolved?: boolean;
  executionCount?: number;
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

function buildPopupAuthHeaders(
  authToken?: string | null,
  extra?: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = { ...(extra ?? {}) };
  const effectiveToken = authToken?.trim() || getStoredSessionToken()?.trim() || '';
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
  onLifecycleAck?: (
    stage: 'RENDERED' | 'RENDER_FAILED' | 'SUBMITTED',
    error?: string,
  ) => void | Promise<void>;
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
  onLifecycleAck,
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
  const [pairingPhase, setPairingPhase] = useState<'loading' | 'ready' | 'error' | 'expired'>('loading');
  const [pairingError, setPairingError] = useState<string | null>(null);
  const [pairingInfo, setPairingInfo] = useState<{
    pairingCode: string;
    hostName?: string;
    commandHint?: string;
    expiresAt?: string;
  } | null>(null);
  const [hostStatus, setHostStatus] = useState<{
    connectedHosts: number;
    hosts: Array<{ id: string; hostName?: string; name?: string; status: string }>;
    onlineDevicesCount: number;
    totalDevicesCount: number;
    reconnecting: boolean;
    everConnected: boolean;
    lastCheckedAt?: string;
  }>({
    connectedHosts: 0,
    hosts: [],
    onlineDevicesCount: 0,
    totalDevicesCount: 0,
    reconnecting: false,
    everConnected: false,
  });
  const [detectedOnlineDevice, setDetectedOnlineDevice] = useState<{
    id: string;
    model: string;
    serialMasked?: string;
  } | null>(null);
  const [selectedOptionIds, setSelectedOptionIds] = useState<string[]>([]);
  const [otherSelected, setOtherSelected] = useState(false);
  const [otherText, setOtherText] = useState('');
  const [selectedPreviewId, setSelectedPreviewId] = useState<string | null>(null);
  const [brokenPreviewIds, setBrokenPreviewIds] = useState<Record<string, boolean>>({});
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [showEndpointAdvanced, setShowEndpointAdvanced] = useState(false);
  const [popupCompatibilityMode, setPopupCompatibilityMode] = useState<
    'native' | 'openai_compatible' | 'anthropic_compatible'
  >('native');
  const [popupBaseUrl, setPopupBaseUrl] = useState('');
  const [candidateTest, setCandidateTest] = useState<{
    testing: boolean;
    valid?: boolean;
    status?: string;
    reason?: string;
    latencyMs?: number;
    availableModels?: Array<{ id: string; label?: string }>;
    error?: string;
  }>({ testing: false });
  const optionButtonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const previewCardRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const otherInputRef = useRef<HTMLInputElement | null>(null);
  const resolvedOnceRef = useRef(false);
  const renderedAckIdRef = useRef<string | null>(null);
  const prevPopupKeyRef = useRef<string>(popup.requestId || popup.popupId);

  useEffect(() => {
    setActivePopup(popup);
    const nextKey = popup.requestId || popup.popupId;
    if (prevPopupKeyRef.current === nextKey) {
      return;
    }
    prevPopupKeyRef.current = nextKey;
    setValues(buildInitialFieldState(popup));
    setVisibleSecrets({});
    setSelectedOptionIds([]);
    setOtherSelected(false);
    setOtherText('');
    setSelectedPreviewId(null);
    setBrokenPreviewIds({});
    setShowEndpointAdvanced(false);
    setPopupCompatibilityMode('native');
    setPopupBaseUrl('');
    setCandidateTest({ testing: false });
    optionButtonRefs.current = [];
    previewCardRefs.current = [];
    setPhase('idle');
    setErrorMessage(null);
    setStatusMessage(null);
    setPairingPhase('loading');
    setPairingError(null);
    setPairingInfo(null);
    setHostStatus({
      connectedHosts: 0,
      hosts: [],
      onlineDevicesCount: 0,
      totalDevicesCount: 0,
      reconnecting: false,
      everConnected: false,
    });
    setDetectedOnlineDevice(null);
    resolvedOnceRef.current = false;
  }, [popup]);

  // Confirm modal actually rendered in the DOM for execution-honesty lifecycle tracking
  useEffect(() => {
    const ackKey = popup.requestId || popup.popupId;
    if (!ackKey || renderedAckIdRef.current === ackKey) return;
    renderedAckIdRef.current = ackKey;
    try {
      void onLifecycleAck?.('RENDERED');
    } catch (err) {
      void onLifecycleAck?.(
        'RENDER_FAILED',
        err instanceof Error ? err.message : 'Popup render acknowledgement failed.',
      );
    }
  }, [onLifecycleAck, popup.popupId, popup.requestId]);

  useEffect(() => {
    if (!activePopup.expiresAt) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [activePopup.expiresAt, activePopup.requestId, activePopup.popupId]);

  const isPopupExpired = useMemo(() => {
    if (activePopup.lifecycleState === 'EXPIRED') return true;
    if (activePopup.expiresAt && Number.isFinite(Date.parse(activePopup.expiresAt))) {
      return nowMs > Date.parse(activePopup.expiresAt);
    }
    return false;
  }, [activePopup.expiresAt, activePopup.lifecycleState, nowMs]);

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

  const pollAndroidHostsOnce = useCallback(async () => {
    if (typeof window === 'undefined') return null;
    try {
      const res = await fetch(`${apiBase}/api/eren/android/hosts`, {
        headers: buildPopupAuthHeaders(authToken),
        credentials: 'include',
        cache: 'no-store',
      });
      if (!res.ok) return null;
      const data = (await res.json()) as {
        hosts?: Array<{ id: string; hostName?: string; name?: string; status: string }>;
        devices?: Array<{
          id: string;
          model: string;
          serialMasked?: string;
          connectionState?: string;
        }>;
      };
      const hosts = data.hosts ?? [];
      const devices = data.devices ?? [];
      const connectedHosts = hosts.filter(
        (h) => h.status === 'online' || h.status === 'connected',
      );
      const onlineDevices = devices.filter(
        (d) => d.connectionState === 'online' || d.connectionState === 'busy',
      );
      const online = onlineDevices[0] ?? null;
      setDetectedOnlineDevice(
        online
          ? {
              id: online.id,
              model: online.model,
              serialMasked: online.serialMasked,
            }
          : null,
      );
      setHostStatus((prev) => {
        const hasConnectionNow = connectedHosts.length > 0 || onlineDevices.length > 0;
        const everConnected = prev.everConnected || hasConnectionNow;
        const reconnecting = prev.everConnected && !hasConnectionNow;
        return {
          connectedHosts: connectedHosts.length,
          hosts,
          onlineDevicesCount: onlineDevices.length,
          totalDevicesCount: devices.length,
          reconnecting,
          everConnected,
          lastCheckedAt: new Date().toISOString(),
        };
      });
      return { hosts, devices, online };
    } catch {
      return null;
    }
  }, [apiBase, authToken]);

  const startAndroidPairingCode = useCallback(
    async (hostNameHint?: string) => {
      if (typeof window === 'undefined') return;
      setPairingPhase('loading');
      setPairingError(null);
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
          const msg = errJson.error || 'Could not generate Android pairing code.';
          setPairingPhase('error');
          setPairingError(msg);
          setErrorMessage(msg);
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
        if (!code) {
          const msg = 'Backend did not return a pairing code.';
          setPairingPhase('error');
          setPairingError(msg);
          setErrorMessage(msg);
          return;
        }
        setPairingInfo({
          pairingCode: code,
          hostName: data.host?.name,
          commandHint:
            data.command ||
            data.commandHint ||
            `npx @cosmic-agent/android-host pair --code ${code}`,
          expiresAt: data.expiresAt,
        });
        setPairingPhase('ready');
        setErrorMessage(null);
      } catch {
        const msg = 'Failed to contact Android Device Host pairing endpoint.';
        setPairingPhase('error');
        setPairingError(msg);
        setErrorMessage(msg);
      }
    },
    [apiBase, authToken],
  );

  const handleAndroidRetry = useCallback(async () => {
    setPhase('idle');
    setErrorMessage(null);
    setStatusMessage('Retrying pairing code & checking device host connection…');
    await Promise.all([
      startAndroidPairingCode(
        typeof values.hostNameHint === 'string' ? values.hostNameHint : undefined,
      ),
      pollAndroidHostsOnce(),
    ]);
    setStatusMessage(null);
  }, [pollAndroidHostsOnce, startAndroidPairingCode, values.hostNameHint]);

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
    const tick = async () => {
      if (stopped) return;
      await pollAndroidHostsOnce();
    };
    void tick();
    const timer = window.setInterval(() => void tick(), 1500);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [activePopup.popupType, pollAndroidHostsOnce]);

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
      try {
        await onResolve({
          ...resolution,
          requestId: resolution.requestId ?? activePopup.requestId ?? activePopup.popupId,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to submit popup response.';
        if (!/already been resolved/i.test(msg)) {
          resolvedOnceRef.current = false;
        }
        throw err;
      }
    },
    [activePopup.popupId, activePopup.requestId, clearSensitiveFields, onResolve],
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

    setPhase('verifying');
    setErrorMessage(null);
    setStatusMessage('Cancelled. Updating Eren task…');

    try {
      await emitResolution({
        requestId: activePopup.requestId ?? activePopup.popupId,
        popupId: activePopup.popupId,
        popupType: activePopup.popupType,
        status: 'cancelled',
        verified: false,
        summary: `User cancelled ${activePopup.title}.`,
        unavailableReason: `${activePopup.title} was cancelled by user before completion.`,
        ...(activePopup.popupType === 'permission_approval'
          ? { result: { approved: false, approvalId: activePopup.approvalId } }
          : {}),
      });
      setPhase('success');
      setStatusMessage('Cancelled.');
    } catch (err) {
      setPhase('error');
      setStatusMessage(null);
      setErrorMessage(
        redactClientErrorMessage(
          err instanceof Error ? err.message : 'Could not cancel popup.',
        ),
      );
    }
  }, [activePopup, apiBase, authToken, emitResolution, phase, submitting, values.decisionNote]);

  const handleSkipQuestion = useCallback(async () => {
    if (phase === 'verifying' || submitting) return;
    if (isPopupExpired) {
      setPhase('error');
      setErrorMessage('This popup request has expired and cannot submit an answer.');
      return;
    }
    if (activePopup.popupType !== 'question_popup' || !activePopup.questionPayload?.allow_skip) {
      return;
    }
    setPhase('verifying');
    setErrorMessage(null);
    setStatusMessage('Skipping question…');
    try {
      await emitResolution({
        requestId: activePopup.requestId ?? activePopup.popupId,
        popupId: activePopup.popupId,
        popupType: 'question_popup',
        status: 'skipped',
        verified: false,
        summary: `User skipped ${activePopup.title}.`,
        selected_option_id: null,
        selected_value: null,
      });
    } catch (err) {
      setPhase('error');
      setStatusMessage(null);
      setErrorMessage(
        redactClientErrorMessage(err instanceof Error ? err.message : 'Failed to skip question.'),
      );
    }
  }, [activePopup, emitResolution, isPopupExpired, phase, submitting]);

  // Escape key closes/cancels modal cleanly when not processing
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' && phase !== 'verifying' && !submitting) {
        ev.preventDefault();
        void handleCancel();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleCancel, phase, submitting]);

  const selectedKeyProvider =
    (typeof values.provider === 'string' && values.provider.trim()) ||
    activePopup.provider ||
    'gemini';

  const handleTestPopupConnection = useCallback(async () => {
    if (
      activePopup.popupType !== 'api_key_config' &&
      activePopup.popupType !== 'ai_provider_connect'
    ) {
      return;
    }
    const apiKey = typeof values.apiKey === 'string' ? values.apiKey.trim() : '';
    if (!apiKey) {
      setCandidateTest({
        testing: false,
        valid: false,
        error: 'Enter an API key first to test the connection.',
      });
      return;
    }
    const trimmedBaseUrl = popupBaseUrl.trim();
    setCandidateTest({ testing: true });
    try {
      const res = await fetch(`${apiBase}/api/keys/validate`, {
        method: 'POST',
        headers: buildPopupAuthHeaders(authToken, { 'Content-Type': 'application/json' }),
        credentials: 'include',
        body: JSON.stringify({
          provider: selectedKeyProvider,
          apiKey,
          ...(selectedKeyProvider !== 'gemini' && trimmedBaseUrl
            ? { baseUrl: trimmedBaseUrl }
            : {}),
          ...(selectedKeyProvider !== 'gemini' && popupCompatibilityMode !== 'native'
            ? { compatibilityMode: popupCompatibilityMode }
            : {}),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        valid?: boolean;
        status?: string;
        reason?: string;
        error?: string;
        latencyMs?: number;
        availableModels?: Array<{ id: string; label?: string }>;
      };
      if (!res.ok) {
        setCandidateTest({
          testing: false,
          valid: false,
          error: redactClientErrorMessage(
            data.error || data.reason || 'Connection validation failed.',
          ),
        });
        return;
      }
      setCandidateTest({
        testing: false,
        valid: Boolean(data.valid),
        status: data.status,
        reason: data.reason ? redactClientErrorMessage(data.reason) : undefined,
        latencyMs: data.latencyMs,
        availableModels: Array.isArray(data.availableModels) ? data.availableModels : undefined,
      });
    } catch (err) {
      setCandidateTest({
        testing: false,
        valid: false,
        error: redactClientErrorMessage(
          err instanceof Error ? err.message : 'Network error testing API key.',
        ),
      });
    }
  }, [
    activePopup.popupType,
    apiBase,
    authToken,
    popupBaseUrl,
    popupCompatibilityMode,
    selectedKeyProvider,
    values.apiKey,
  ]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (phase === 'verifying' || submitting) return;
    if (isPopupExpired) {
      setPhase('error');
      setErrorMessage('This popup request has expired and cannot submit an answer.');
      return;
    }

    const validationError = validateFields();
    if (validationError) {
      setPhase('error');
      setErrorMessage(validationError);
      return;
    }

    setPhase('verifying');
    setErrorMessage(null);
    setStatusMessage('Verifying with backend…');
    void onLifecycleAck?.('SUBMITTED');

    try {
      const str = (key: string) =>
        typeof values[key] === 'string' ? String(values[key]).trim() : '';

      switch (activePopup.popupType) {
        case 'api_key_config':
        case 'ai_provider_connect': {
          const provider = str('provider') || activePopup.provider || 'gemini';
          const apiKey = str('apiKey');
          const label = str('label');
          const trimmedBaseUrl = popupBaseUrl.trim();

          const res = await fetch(`${apiBase}/api/keys`, {
            method: 'POST',
            headers: buildPopupAuthHeaders(authToken, { 'Content-Type': 'application/json' }),
            credentials: 'include',
            body: JSON.stringify({
              provider,
              keys: apiKey,
              ...(label ? { label } : {}),
              ...(provider !== 'gemini' && trimmedBaseUrl ? { baseUrl: trimmedBaseUrl } : {}),
              ...(provider !== 'gemini' && popupCompatibilityMode !== 'native'
                ? { compatibilityMode: popupCompatibilityMode }
                : {}),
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

        case 'question_popup': {
          const qPayload = activePopup.questionPayload;
          if (!qPayload) {
            setPhase('error');
            setErrorMessage('Question payload is missing from popup request.');
            setStatusMessage(null);
            return;
          }
          const cleanOther = otherText.trim();
          if (qPayload.selection_mode === 'single') {
            if (otherSelected) {
              if (!cleanOther) {
                setPhase('error');
                setErrorMessage('Please enter your custom answer or pick an option.');
                setStatusMessage(null);
                return;
              }
              await emitResolution({
                requestId: activePopup.requestId ?? qPayload.request_id,
                popupId: activePopup.popupId,
                popupType: 'question_popup',
                status: 'submitted',
                verified: true,
                selected_option_id: '__other__',
                other_text: cleanOther,
                summary: `Selected custom response: ${cleanOther}`,
              });
              setPhase('success');
              setStatusMessage('Response submitted.');
              return;
            }
            const pickedId = selectedOptionIds[0];
            if (!pickedId) {
              setPhase('error');
              setErrorMessage('Please choose one option to continue.');
              setStatusMessage(null);
              return;
            }
            const pickedOpt = qPayload.options.find((o) => o.id === pickedId);
            await emitResolution({
              requestId: activePopup.requestId ?? qPayload.request_id,
              popupId: activePopup.popupId,
              popupType: 'question_popup',
              status: 'submitted',
              verified: true,
              selected_option_id: pickedId,
              selected_value: pickedOpt?.value ?? pickedId,
              summary: `Selected ${pickedOpt?.label ?? pickedId}`,
            });
            setPhase('success');
            setStatusMessage('Selection submitted.');
            return;
          }

          // multiple mode
          if (otherSelected && !cleanOther) {
            setPhase('error');
            setErrorMessage('Please fill in the "Other" response or uncheck Other.');
            setStatusMessage(null);
            return;
          }
          if (selectedOptionIds.length === 0 && !(otherSelected && cleanOther)) {
            setPhase('error');
            setErrorMessage('Please select at least one option to continue.');
            setStatusMessage(null);
            return;
          }
          await emitResolution({
            requestId: activePopup.requestId ?? qPayload.request_id,
            popupId: activePopup.popupId,
            popupType: 'question_popup',
            status: 'submitted',
            verified: true,
            selected_option_id: selectedOptionIds[0] ?? '__other__',
            selected_option_ids: selectedOptionIds,
            ...(otherSelected && cleanOther ? { other_text: cleanOther } : {}),
            summary: `Selected ${selectedOptionIds.length} option(s).`,
          });
          setPhase('success');
          setStatusMessage('Selections submitted.');
          return;
        }

        case 'visual_demo_popup': {
          const vPayload = activePopup.visualDemoPayload;
          if (!vPayload) {
            setPhase('error');
            setErrorMessage('Visual preview payload is missing from popup request.');
            setStatusMessage(null);
            return;
          }
          if (!selectedPreviewId) {
            setPhase('error');
            setErrorMessage('Please select one of the visual preview cards to continue.');
            setStatusMessage(null);
            return;
          }
          if (brokenPreviewIds[selectedPreviewId]) {
            setPhase('error');
            setErrorMessage(
              'The selected preview asset failed to load and cannot be submitted. Choose a verified preview or cancel.',
            );
            setStatusMessage(null);
            return;
          }
          const picked = vPayload.previews.find((p) => p.id === selectedPreviewId);
          await emitResolution({
            requestId: activePopup.requestId ?? vPayload.request_id,
            popupId: activePopup.popupId,
            popupType: 'visual_demo_popup',
            status: 'submitted',
            verified: true,
            selected_preview_id: selectedPreviewId,
            summary: `Selected preview: ${picked?.title ?? selectedPreviewId}`,
          });
          setPhase('success');
          setStatusMessage('Visual selection submitted.');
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

  const qPayload = activePopup.popupType === 'question_popup' ? activePopup.questionPayload : undefined;
  const vPayload = activePopup.popupType === 'visual_demo_popup' ? activePopup.visualDemoPayload : undefined;

  const toggleQuestionOption = (optId: string) => {
    if (isBusy || isPopupExpired || !qPayload) return;
    setErrorMessage(null);
    if (qPayload.selection_mode === 'single') {
      setOtherSelected(false);
      setSelectedOptionIds([optId]);
    } else {
      setSelectedOptionIds((prev) =>
        prev.includes(optId) ? prev.filter((id) => id !== optId) : [...prev, optId],
      );
    }
  };

  const toggleOtherOption = () => {
    if (isBusy || isPopupExpired || !qPayload || !qPayload.allow_other) return;
    setErrorMessage(null);
    if (qPayload.selection_mode === 'single') {
      setSelectedOptionIds([]);
      setOtherSelected(true);
    } else {
      setOtherSelected((prev) => !prev);
    }
    window.setTimeout(() => otherInputRef.current?.focus(), 0);
  };

  const canSubmitQuestion = useMemo(() => {
    if (!qPayload) return true;
    const cleanOther = otherText.trim().length > 0;
    if (qPayload.selection_mode === 'single') {
      return otherSelected ? cleanOther : selectedOptionIds.length === 1;
    }
    return selectedOptionIds.length > 0 || (otherSelected && cleanOther);
  }, [otherSelected, otherText, qPayload, selectedOptionIds]);

  const canSubmitVisualDemo = useMemo(() => {
    if (!vPayload) return true;
    if (!selectedPreviewId) return false;
    return !brokenPreviewIds[selectedPreviewId];
  }, [brokenPreviewIds, selectedPreviewId, vPayload]);

  const isSubmitDisabled =
    isBusy ||
    isPopupExpired ||
    (activePopup.popupType === 'question_popup' && !canSubmitQuestion) ||
    (activePopup.popupType === 'visual_demo_popup' && !canSubmitVisualDemo);

  const modalWidthClass =
    activePopup.popupType === 'visual_demo_popup' ? 'max-w-2xl' : 'max-w-lg';
  const rawDescription = (activePopup.description || activePopup.explanation || '').trim();
  const hasDistinctDescription = Boolean(
    rawDescription && rawDescription !== activePopup.title.trim(),
  );

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto bg-black/55 p-3 sm:p-4 backdrop-blur-[2px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="eren-popup-title"
      aria-describedby={hasDistinctDescription ? 'eren-popup-description' : undefined}
      data-testid={`modal-eren-popup-${activePopup.popupType}`}
    >
      <div
        className={`my-auto flex max-h-[90dvh] w-full ${modalWidthClass} flex-col overflow-hidden rounded-xl border border-[var(--line)] bg-[var(--surface-1)] text-[var(--text)] shadow-2xl`}
      >
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-[var(--line)] px-4 py-3.5 sm:px-5 sm:py-4">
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
              {isPopupExpired && (
                <span
                  data-testid="badge-eren-popup-expired"
                  className="rounded border border-rose-500/40 bg-rose-500/15 px-2 py-0.5 text-[10px] font-semibold text-rose-400"
                >
                  Expired
                </span>
              )}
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
                aria-label="Minimize popup"
                data-testid="button-eren-popup-minimize"
                className="min-h-[36px] min-w-[36px] flex items-center justify-center rounded p-1.5 text-[var(--muted)] hover:bg-[var(--surface-2)] hover:text-[var(--text)]"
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
              className="min-h-[36px] min-w-[36px] flex items-center justify-center rounded p-1.5 text-[var(--muted)] hover:bg-[var(--surface-2)] hover:text-[var(--text)]"
            >
              <AppIcon name="chrome.close" size={14} />
            </button>
          </div>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="flex min-h-0 flex-1 flex-col">
          <div className="flex flex-1 flex-col gap-4 overflow-y-auto px-4 py-3.5 sm:px-5 sm:py-4">
          {hasDistinctDescription && (
            <p id="eren-popup-description" className="text-xs leading-relaxed text-[var(--muted)]">
              {rawDescription}
            </p>
          )}

          {qPayload && (
            <div className="flex flex-col gap-2.5">
              <div
                role={qPayload.selection_mode === 'single' ? 'radiogroup' : 'group'}
                aria-label={qPayload.question}
                data-testid="list-eren-question-options"
                className="flex flex-col gap-2"
              >
                {qPayload.options.map((opt, idx) => {
                  const isSelected = selectedOptionIds.includes(opt.id);
                  return (
                    <button
                      key={opt.id}
                      ref={(el) => {
                        optionButtonRefs.current[idx] = el;
                      }}
                      type="button"
                      role={qPayload.selection_mode === 'single' ? 'radio' : 'checkbox'}
                      aria-checked={isSelected}
                      aria-label={opt.label}
                      disabled={isBusy || isPopupExpired}
                      data-testid={`option-question-${opt.id}`}
                      onClick={() => toggleQuestionOption(opt.id)}
                      onKeyDown={(ev) => {
                        const total = qPayload.options.length + (qPayload.allow_other ? 1 : 0);
                        if (ev.key === 'ArrowDown' || ev.key === 'ArrowRight') {
                          ev.preventDefault();
                          const nextIdx = (idx + 1) % total;
                          optionButtonRefs.current[nextIdx]?.focus();
                          if (qPayload.selection_mode === 'single' && nextIdx < qPayload.options.length) {
                            toggleQuestionOption(qPayload.options[nextIdx].id);
                          }
                        } else if (ev.key === 'ArrowUp' || ev.key === 'ArrowLeft') {
                          ev.preventDefault();
                          const prevIdx = (idx - 1 + total) % total;
                          optionButtonRefs.current[prevIdx]?.focus();
                          if (qPayload.selection_mode === 'single' && prevIdx < qPayload.options.length) {
                            toggleQuestionOption(qPayload.options[prevIdx].id);
                          }
                        }
                      }}
                      className={`flex min-h-[44px] w-full items-center justify-between gap-3 rounded-lg border px-3.5 py-2.5 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:opacity-50 ${
                        isSelected
                          ? 'border-blue-500 bg-blue-500/15 text-[var(--text)] shadow-sm'
                          : 'border-[var(--line)] bg-[var(--surface-2)] text-[var(--text)] hover:border-blue-500/50 hover:bg-[var(--surface-3)]'
                      }`}
                    >
                      <span className="flex items-center gap-2.5 min-w-0">
                        <span
                          aria-hidden="true"
                          className={`flex h-4 w-4 shrink-0 items-center justify-center border ${
                            qPayload.selection_mode === 'single' ? 'rounded-full' : 'rounded'
                          } ${
                            isSelected
                              ? 'border-blue-500 bg-blue-500 text-white'
                              : 'border-[var(--muted)] bg-transparent'
                          }`}
                        >
                          {isSelected && <span className="h-1.5 w-1.5 rounded-full bg-white" />}
                        </span>
                        <span className="font-medium leading-snug">{opt.label}</span>
                      </span>
                      {isSelected && (
                        <span className="shrink-0 text-[10px] font-semibold uppercase tracking-wide text-blue-400">
                          Selected
                        </span>
                      )}
                    </button>
                  );
                })}

                {qPayload.allow_other && (
                  <div className="flex flex-col gap-2">
                    <button
                      ref={(el) => {
                        optionButtonRefs.current[qPayload.options.length] = el;
                      }}
                      type="button"
                      role={qPayload.selection_mode === 'single' ? 'radio' : 'checkbox'}
                      aria-checked={otherSelected}
                      aria-label="Other custom answer"
                      disabled={isBusy || isPopupExpired}
                      data-testid="option-question-other"
                      onClick={toggleOtherOption}
                      onKeyDown={(ev) => {
                        const total = qPayload.options.length + 1;
                        if (ev.key === 'ArrowDown' || ev.key === 'ArrowRight') {
                          ev.preventDefault();
                          optionButtonRefs.current[0]?.focus();
                          if (qPayload.selection_mode === 'single' && qPayload.options[0]) {
                            toggleQuestionOption(qPayload.options[0].id);
                          }
                        } else if (ev.key === 'ArrowUp' || ev.key === 'ArrowLeft') {
                          ev.preventDefault();
                          const prevIdx = (total - 2 + total) % total;
                          optionButtonRefs.current[prevIdx]?.focus();
                          if (qPayload.selection_mode === 'single' && qPayload.options[prevIdx]) {
                            toggleQuestionOption(qPayload.options[prevIdx].id);
                          }
                        }
                      }}
                      className={`flex min-h-[44px] w-full items-center justify-between gap-3 rounded-lg border px-3.5 py-2.5 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:opacity-50 ${
                        otherSelected
                          ? 'border-blue-500 bg-blue-500/15 text-[var(--text)]'
                          : 'border-[var(--line)] bg-[var(--surface-2)] text-[var(--text)] hover:border-blue-500/50'
                      }`}
                    >
                      <span className="flex items-center gap-2.5">
                        <span
                          aria-hidden="true"
                          className={`flex h-4 w-4 shrink-0 items-center justify-center border ${
                            qPayload.selection_mode === 'single' ? 'rounded-full' : 'rounded'
                          } ${
                            otherSelected
                              ? 'border-blue-500 bg-blue-500 text-white'
                              : 'border-[var(--muted)] bg-transparent'
                          }`}
                        >
                          {otherSelected && <span className="h-1.5 w-1.5 rounded-full bg-white" />}
                        </span>
                        <span className="font-medium">Other (custom response)</span>
                      </span>
                      {otherSelected && (
                        <span className="text-[10px] font-semibold uppercase tracking-wide text-blue-400">
                          Selected
                        </span>
                      )}
                    </button>

                    {otherSelected && (
                      <input
                        ref={otherInputRef}
                        type="text"
                        value={otherText}
                        disabled={isBusy || isPopupExpired}
                        onChange={(ev) => setOtherText(ev.target.value)}
                        aria-label="Custom answer text"
                        placeholder="Type your custom preference or instructions…"
                        data-testid="input-question-other-text"
                        className="min-h-[40px] w-full rounded-lg border border-[var(--line)] bg-[var(--surface-2)] px-3 py-2 text-xs text-[var(--text)] outline-none focus:border-blue-500"
                      />
                    )}
                  </div>
                )}
              </div>
            </div>
          )}

          {vPayload && (
            <div
              role="radiogroup"
              aria-label={vPayload.title}
              data-testid="grid-eren-visual-previews"
              className="grid grid-cols-1 gap-3 sm:grid-cols-2"
            >
              {vPayload.previews.map((item, idx) => {
                const isSelected = selectedPreviewId === item.id;
                const isBroken = Boolean(brokenPreviewIds[item.id]);
                const imgSrc = item.resolved_src || item.image_url || '';

                return (
                  <button
                    key={item.id}
                    ref={(el) => {
                      previewCardRefs.current[idx] = el;
                    }}
                    type="button"
                    role="radio"
                    aria-checked={isSelected}
                    aria-label={`${item.title}: ${item.description}`}
                    disabled={isBusy || isPopupExpired}
                    data-testid={`card-visual-preview-${item.id}`}
                    onClick={() => {
                      if (isBusy || isPopupExpired) return;
                      setSelectedPreviewId(item.id);
                      if (brokenPreviewIds[item.id]) {
                        setErrorMessage(
                          'The selected preview asset failed to load and cannot be submitted. Choose another verified preview or cancel.',
                        );
                      } else {
                        setErrorMessage(null);
                      }
                    }}
                    onKeyDown={(ev) => {
                      const total = vPayload.previews.length;
                      if (ev.key === 'ArrowRight' || ev.key === 'ArrowDown') {
                        ev.preventDefault();
                        const nextIdx = (idx + 1) % total;
                        previewCardRefs.current[nextIdx]?.focus();
                        setSelectedPreviewId(vPayload.previews[nextIdx].id);
                      } else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowUp') {
                        ev.preventDefault();
                        const prevIdx = (idx - 1 + total) % total;
                        previewCardRefs.current[prevIdx]?.focus();
                        setSelectedPreviewId(vPayload.previews[prevIdx].id);
                      }
                    }}
                    className={`group flex min-h-[160px] flex-col overflow-hidden rounded-xl border text-left transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:opacity-50 ${
                      isSelected
                        ? 'border-blue-500 bg-blue-500/10 ring-1 ring-blue-500'
                        : 'border-[var(--line)] bg-[var(--surface-2)] hover:border-blue-500/50'
                    }`}
                  >
                    <div className="relative h-36 w-full overflow-hidden border-b border-[var(--line)] bg-[var(--surface-1)]">
                      {item.html_preview ? (
                        <iframe
                          title={`Preview: ${item.title}`}
                          sandbox=""
                          className="pointer-events-none h-full w-full border-0 bg-white"
                          srcDoc={`<!doctype html><html><head><meta charset="utf-8" /><style>html,body{margin:0;padding:8px;font-family:system-ui,-apple-system,sans-serif;overflow:hidden;}${item.html_preview.css ?? ''}</style></head><body>${item.html_preview.html}</body></html>`}
                        />
                      ) : isBroken || !imgSrc ? (
                        <div
                          data-testid={`error-visual-preview-${item.id}`}
                          className="flex h-full w-full flex-col items-center justify-center gap-1 bg-rose-500/10 px-3 text-center text-[11px] text-rose-400"
                        >
                          <span className="font-semibold">Preview asset failed to load</span>
                          <span>Missing or invalid asset reference.</span>
                        </div>
                      ) : (
                        <img
                          src={imgSrc}
                          alt={item.title}
                          loading="eager"
                          data-testid={`img-visual-preview-${item.id}`}
                          onError={() =>
                            setBrokenPreviewIds((prev) => ({ ...prev, [item.id]: true }))
                          }
                          className="h-full w-full object-cover"
                        />
                      )}
                      {isSelected && (
                        <span
                          data-testid={`badge-visual-preview-selected-${item.id}`}
                          className="absolute right-2 top-2 rounded bg-blue-600 px-2 py-0.5 text-[10px] font-semibold text-white shadow"
                        >
                          Selected
                        </span>
                      )}
                    </div>
                    <div className="flex flex-1 flex-col gap-1 p-3">
                      <div className="text-xs font-semibold text-[var(--text)]">{item.title}</div>
                      <div className="line-clamp-2 text-[11px] leading-relaxed text-[var(--muted)]">
                        {item.description}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          )}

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
            <div className="flex flex-col gap-2.5 rounded-lg border border-[var(--line)] bg-[var(--surface-2)] p-3 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-[var(--text)]">Pairing Session</span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void handleAndroidRetry()}
                    disabled={isBusy || pairingPhase === 'loading'}
                    data-testid="button-android-pairing-retry"
                    className="rounded border border-[var(--line)] bg-[var(--surface-1)] px-2.5 py-1 text-[11px] font-medium text-[var(--text)] hover:bg-[var(--surface-3)] disabled:opacity-50"
                  >
                    {pairingPhase === 'loading' ? 'Retrying…' : 'Retry'}
                  </button>
                </div>
              </div>

              {pairingPhase === 'loading' ? (
                <span className="text-[var(--muted)]" data-testid="text-android-pairing-loading">
                  Generating pairing code…
                </span>
              ) : pairingPhase === 'error' ? (
                <div
                  className="rounded border border-rose-500/40 bg-rose-500/10 px-2.5 py-2 text-[11px] text-rose-400"
                  data-testid="text-android-pairing-error"
                >
                  {pairingError || 'Could not generate pairing code. Click Retry to try again.'}
                </div>
              ) : pairingInfo ? (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 font-mono text-sm font-bold tracking-widest text-[var(--text)]">
                      <span data-testid="text-android-pairing-code">{pairingInfo.pairingCode}</span>
                    </div>
                    {pairingInfo.expiresAt && (
                      <span className="text-[10px] text-[var(--muted)]">
                        Expires {new Date(pairingInfo.expiresAt).toLocaleTimeString()}
                      </span>
                    )}
                  </div>
                  {pairingInfo.commandHint && (
                    <code
                      data-testid="text-android-pairing-command"
                      className="block overflow-x-auto rounded bg-[var(--surface-1)] p-2 font-mono text-[11px] text-[var(--muted)]"
                    >
                      {pairingInfo.commandHint}
                    </code>
                  )}
                </>
              ) : null}

              <ol
                data-testid="list-android-pairing-instructions"
                className="list-inside list-decimal space-y-1 rounded bg-[var(--surface-1)] px-2.5 py-2 text-[11px] text-[var(--muted)]"
              >
                <li>Run the pairing command above on the computer attached to your Android phone.</li>
                <li>Connect your phone via USB (USB Debugging enabled) or wireless ADB.</li>
                <li>Wait for Host &amp; Device status below to turn green, then click Verify &amp; Complete Pairing.</li>
              </ol>

              <div className="flex flex-col gap-1 rounded border border-[var(--line)] bg-[var(--surface-1)] px-2.5 py-2 text-[11px]">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--muted)]">Host Connection</span>
                  <span
                    data-testid="text-android-host-status"
                    className={
                      hostStatus.connectedHosts > 0
                        ? 'font-medium text-emerald-500'
                        : hostStatus.reconnecting
                          ? 'font-medium text-amber-400'
                          : 'text-[var(--muted)]'
                    }
                  >
                    {hostStatus.connectedHosts > 0
                      ? `Connected (${hostStatus.connectedHosts} host${hostStatus.connectedHosts === 1 ? '' : 's'} online)`
                      : hostStatus.reconnecting
                        ? 'Reconnecting to Android Device Host…'
                        : 'Disconnected (0 hosts online)'}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--muted)]">Device Presence</span>
                  {detectedOnlineDevice ? (
                    <span className="font-medium text-emerald-500" data-testid="text-android-device-online">
                      Online: {detectedOnlineDevice.model}
                      {detectedOnlineDevice.serialMasked ? ` (${detectedOnlineDevice.serialMasked})` : ''}
                    </span>
                  ) : (
                    <span className="text-[var(--muted)]" data-testid="text-android-device-offline">
                      {hostStatus.reconnecting
                        ? 'Waiting for device reconnection…'
                        : 'Waiting for ADB device…'}
                    </span>
                  )}
                </div>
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
                        data-testid={`button-eren-popup-toggle-secret-${field.name}`}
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

          {(activePopup.popupType === 'api_key_config' ||
            activePopup.popupType === 'ai_provider_connect') && (
            <div className="flex flex-col gap-2 rounded-lg border border-[var(--line)] bg-[var(--surface-2)] p-3 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => void handleTestPopupConnection()}
                  disabled={isBusy || candidateTest.testing}
                  data-testid="button-eren-popup-test-connection"
                  className="inline-flex items-center gap-1.5 rounded-md border border-[var(--line)] bg-[var(--surface-1)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text)] hover:bg-[var(--surface-3)] disabled:opacity-50"
                >
                  {candidateTest.testing ? 'Testing connection…' : 'Test Connection'}
                </button>
                {selectedKeyProvider !== 'gemini' && (
                  <button
                    type="button"
                    onClick={() => setShowEndpointAdvanced((prev) => !prev)}
                    data-testid="button-eren-popup-toggle-endpoint"
                    className="text-[11px] text-[var(--muted)] underline-offset-2 hover:text-[var(--text)] hover:underline"
                  >
                    {showEndpointAdvanced ? 'Hide custom endpoint' : 'Custom endpoint (optional)'}
                  </button>
                )}
              </div>

              {selectedKeyProvider !== 'gemini' && showEndpointAdvanced && (
                <div className="grid gap-2 border-t border-[var(--line)] pt-2">
                  <label className="flex flex-col gap-1 text-[11px] text-[var(--muted)]">
                    <span>Protocol Compatibility</span>
                    <select
                      value={popupCompatibilityMode}
                      disabled={isBusy}
                      data-testid="select-eren-popup-compatibilityMode"
                      onChange={(ev) =>
                        setPopupCompatibilityMode(
                          ev.target.value as 'native' | 'openai_compatible' | 'anthropic_compatible',
                        )
                      }
                      className="rounded-md border border-[var(--line)] bg-[var(--surface-1)] px-2.5 py-1.5 text-xs text-[var(--text)] outline-none focus:border-blue-500"
                    >
                      <option value="native">Native Provider Endpoint</option>
                      {selectedKeyProvider === 'anthropic' ? (
                        <option value="anthropic_compatible">Anthropic-Compatible Custom Base URL</option>
                      ) : (
                        <option value="openai_compatible">OpenAI-Compatible Custom Base URL</option>
                      )}
                    </select>
                  </label>
                  <label className="flex flex-col gap-1 text-[11px] text-[var(--muted)]">
                    <span>Custom HTTPS Base URL</span>
                    <input
                      type="url"
                      value={popupBaseUrl}
                      disabled={isBusy}
                      data-testid="input-eren-popup-baseUrl"
                      placeholder={
                        selectedKeyProvider === 'anthropic'
                          ? 'https://your-anthropic-endpoint.example.com'
                          : 'https://your-openai-endpoint.example.com/v1'
                      }
                      onChange={(ev) => setPopupBaseUrl(ev.target.value)}
                      className="rounded-md border border-[var(--line)] bg-[var(--surface-1)] px-2.5 py-1.5 text-xs text-[var(--text)] outline-none focus:border-blue-500"
                    />
                  </label>
                </div>
              )}

              {!candidateTest.testing &&
                (candidateTest.error || candidateTest.status !== undefined) && (
                  <div
                    data-testid="text-eren-popup-test-result"
                    className={`rounded-md border px-2.5 py-1.5 text-[11px] ${
                      candidateTest.valid
                        ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                        : 'border-rose-500/40 bg-rose-500/10 text-rose-300'
                    }`}
                  >
                    {candidateTest.error ? (
                      <span>{candidateTest.error}</span>
                    ) : (
                      <div className="flex flex-col gap-0.5">
                        <span>
                          {candidateTest.valid ? 'Connection valid' : 'Connection failed'}
                          {candidateTest.status ? ` (${candidateTest.status})` : ''}
                          {typeof candidateTest.latencyMs === 'number'
                            ? ` · ${candidateTest.latencyMs}ms`
                            : ''}
                          {candidateTest.reason ? ` — ${candidateTest.reason}` : ''}
                        </span>
                        {candidateTest.availableModels &&
                          candidateTest.availableModels.length > 0 && (
                            <span className="text-[10px] opacity-85">
                              Discovered {candidateTest.availableModels.length} model(s):{' '}
                              {candidateTest.availableModels
                                .slice(0, 4)
                                .map((m) => m.id)
                                .join(', ')}
                              {candidateTest.availableModels.length > 4 ? '…' : ''}
                            </span>
                          )}
                      </div>
                    )}
                  </div>
                )}
            </div>
          )}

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

          </div>
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-[var(--line)] bg-[var(--surface-1)] px-4 py-3 sm:px-5">
            {qPayload?.allow_skip && (
              <button
                type="button"
                onClick={() => void handleSkipQuestion()}
                disabled={isBusy || isPopupExpired}
                data-testid="button-eren-popup-skip"
                className="mr-auto min-h-[40px] rounded-lg border border-[var(--line)] bg-[var(--surface-2)] px-3.5 py-2 text-xs font-medium text-[var(--muted)] hover:bg-[var(--surface-3)] hover:text-[var(--text)] disabled:opacity-50"
              >
                Skip
              </button>
            )}
            <button
              type="button"
              onClick={() => void handleCancel()}
              disabled={isBusy}
              data-testid="button-eren-popup-cancel"
              className="min-h-[40px] rounded-lg border border-[var(--line)] bg-[var(--surface-2)] px-3.5 py-2 text-xs font-medium text-[var(--text)] hover:bg-[var(--surface-3)] disabled:opacity-50"
            >
              {cancelLabel}
            </button>
            <button
              type="submit"
              disabled={isSubmitDisabled}
              data-testid="button-eren-popup-submit"
              className="min-h-[40px] rounded-lg bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-500 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isBusy ? 'Submitting…' : isPopupExpired ? 'Expired' : confirmLabel}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
