import { lazy, Suspense, type FormEvent, type KeyboardEvent, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import {
  type AiModel,
  type AgentSession,
  type ChangeExecutionResult,
  type ChangeProposal,
  type CommitResult,
  type ProviderHealthSummaryItem,
  type PushResult,
  getApiKeyProviders,
  useListAiModels,
  useListAiProviderStatuses,
  useRefreshAiModels,
} from '@workspace/api-client-react';
import { ErrorBoundary } from '@/components/error-boundary';
import { reportBrowserError } from '@/components/browser-error-overlay';
import { captureSessionFromResponse, getStoredSessionToken, withSessionInit } from '@/lib/session-token';
import { safeStorage } from '@/lib/safe-storage';
import { useComposerAppearance } from '@/lib/composer-appearance';
import { ComposerGlassSurface, useComposerGlassPointer } from '@/components/composer-glass-surface';
import { useAndroidWebBridge } from '@/lib/android-web-bridge';
import { RepositoryPanel, type RepositoryRef } from '@/components/repository-panel';
import { ResourceStatusPanel } from '@/components/resource-status-panel';
import { Toaster } from '@/components/ui/toaster';
import { TooltipProvider } from '@/components/ui/tooltip';
import NotFound from '@/pages/not-found';
import { ChangeProposalReview } from '@/components/change-proposal-review';
import { ControlCenter } from '@/components/control-center';
import { CopyButton } from '@/components/motion-primitives';
import { SpeechMessageActions } from '@/components/speech-actions';
import { useErenSpeechState } from '@/lib/eren-speech-client';
import AntigravityPanel from '@/components/antigravity-panel';
import { ErenPanel, ErenMultiTurnThread, type ErenChangedFile } from '@/components/eren-panel';
import {
  ErenLivePreviewPanel,
  isHtmlPreviewPath,
  loadPreviewPanelState,
  savePreviewPanelState,
} from '@/components/eren-live-preview-panel';
import { ErenLiveCockpit } from '@/components/eren-live-cockpit';
import type { Stage, ToolCall } from '@/components/agent-ui-foundation';
import type { NarrativeItem, NarrativeRunData } from '@/components/narrative-run';
import { acceptRufloLiveEvent, parseRufloSseBlock } from './ruflo-live-client';
import { RufloActivityPanel } from './ruflo-activity-panel';
import { ProviderIcon, CosmicBrandMark } from '@/components/ai-brand-icons';
import { MarkdownRenderer } from '@/components/markdown-renderer';
import { AnimatedIcon, AppIcon } from './icons';
import { Link, Route, Switch, useLocation, useParams, Router as WouterRouter } from 'wouter';

import { PromptSkillsLibrary, type PromptItem, type SkillItem } from '@/components/prompt-skills-library';
import { AuthBackdrop, AuthScreen } from '@/components/auth-screen';

const PreviewPanel = lazy(() => import('@/components/preview-panel').then((module) => ({ default: module.PreviewPanel })));
const AgentUiFoundationPreview = lazy(() => import('@/components/agent-ui-foundation').then((module) => ({ default: module.AgentUiFoundationPreview })));
const FileExplorerPage = lazy(() => import('@/pages/file-explorer'));
const ApiKeysPage = lazy(() => import('@/pages/api-keys'));
const NarrativeRun = lazy(() => import('@/components/narrative-run').then((module) => ({ default: module.NarrativeRun })));
const DevIconsPage = lazy(() => import('@/pages/dev-icons'));
const VisualFoundryPage = lazy(() => import('@/pages/visual-foundry'));
const MobileAutonomyPage = lazy(() => import('@/pages/mobile-autonomy'));
const ErenLivePage = lazy(() => import('@/pages/eren-live'));
const MemoryPage = lazy(() => import('@/pages/memory'));
const McpStorePage = lazy(() => import('@/pages/mcp-store'));

const queryClient = new QueryClient();
type Role = 'user' | 'assistant';
type UsedSource = { path: string; startLine?: number; endLine?: number };
type ContextUsage = { paths: string[]; sources: UsedSource[]; warnings?: string[]; approximateChars?: number; chunked?: boolean };
type ChatMessage = { id: string; role: Role; content: string; createdAt: number; error?: boolean; streaming?: boolean; repositoryContext?: ContextUsage; attachedSkills?: string[]; attachedPromptTitle?: string };
type Conversation = { id: string; title: string; modelId: string; messages: ChatMessage[]; updatedAt: number; projectId?: string; mode?: string };
type WorkspaceProject = { projectId: string; name: string; role: 'owner' | 'collaborator' | 'viewer' };
type RuntimeRole = 'frontend' | 'backend' | 'reviewer' | 'validator' | 'manager';
type RuntimeSession = AgentSession & {
  proposalData?: ChangeProposal;
  informationalResult?: { summary: string; files: string[]; context: string };
  orchestration: {
    selectedWorkers: RuntimeRole[];
    completedSubtasks: string[];
    reviewStatus: 'pending' | 'completed' | 'blocked' | 'failed';
  };
  workerState: { completedToolIds: Record<string, string[]> };
};
type ComposerMode = 'chat' | 'agent' | 'ruflo' | 'antigravity' | 'eren' | 'independent-agent';
type SyncedAutonomyTaskSummary = {
  id: string;
  title: string;
  goal: string;
  status: string;
  channel: string;
  selectedEnvironment?: string | null;
  sourceSurface?: 'website' | 'pwa' | 'api';
  verificationStatus?: string;
  stepCount: number;
  maxSteps: number;
  errorCode?: string | null;
  lastError?: string | null;
  pendingApproval?: {
    summary: string;
    paramsHash?: string;
    riskTier?: string;
  } | null;
  handoffRequest?: {
    instruction: string;
    reason?: string;
    targetUrl?: string | null;
  } | null;
  updatedAt: string;
};
type RufloActivity = { label: string; status: 'active' | 'complete' | 'failed'; timestamp: string };
type RufloClientSession = {
  id: string;
  mode: 'ruflo';
  task: string;
  status: 'running' | 'waiting' | 'completed' | 'failed';
  phase: 'inspecting' | 'reviewing' | 'validating' | 'fixing' | 'waiting_approval' | 'completed' | 'failed';
  currentLabel: RufloActivity['label'];
  currentAgent: 'Ruflo Manager' | 'Planner' | 'Coder' | 'Reviewer' | 'Validator' | 'Fixer' | 'Human approval';
  activity: RufloActivity[];
  plan: string[];
  affectedFiles: string[];
  proposalStatus: 'not-created' | 'ready' | 'applied' | 'completed';
  validationStatus: 'not-run' | 'pass' | 'fail' | 'not-verified';
  git: { status: 'not-available' | 'not-requested' | 'ready' | 'committed' | 'pushed' | 'unavailable'; branch?: string };
  memoryFactCount: number;
  proposal?: ChangeProposal;
  error?: { code: string; message: string };
  recoveryAttempts: number;
  maxRecoveryAttempts: number;
  validation?: { status: 'pass' | 'fail' | 'not-verified'; summary: string };
  workflowMessage?: string;
  createdAt: string;
  updatedAt: string;
  capability: string;
  routing: {
    primary: { provider: string; model: string };
    fallbacks: { provider: string; model: string }[];
    reason: string;
  };
  usage: {
    requests: number;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    costStatus: string;
    estimatedCostUsd?: number;
    providerModels: { provider: string; model: string; requests: number; inputTokens: number; outputTokens: number; totalTokens: number; estimatedCostUsd?: number; costStatus: string }[];
  };
  tasks: {
    id: string;
    title: string;
    status: 'pending' | 'active' | 'complete' | 'failed' | 'blocked';
    dependencies: string[];
    wave: number;
    retryCount: number;
  }[];
  agents: {
    id: string;
    role: string;
    status: 'idle' | 'active' | 'complete' | 'failed';
    executionId?: string;
    attempts?: number;
  }[];
  executionWaves: {
    id: string;
    label: string;
    taskIds: string[];
    status: string;
  }[];
  memory: { factCount: number; bounded: boolean; status: string };
};
type RufloConnectionState = 'connecting' | 'live' | 'reconnecting' | 'closed' | 'unauthorized';
type SessionUser = { id: string; email: string };
type GitHubStatus = { connected: boolean; status: 'connected' | 'invalid' | 'rate_limited' | 'unavailable' | 'not_connected'; lastValidatedAt?: string | null };
type UserModelPreferenceResponse = {
  selectedModelId: string;
  allowModelFallback: boolean;
  preferredProviderFilter: string;
  preferredCapabilities: string[];
  updatedAt: string | null;
};
type CatalogProviderHealth = {
  provider: string;
  endpoint: string;
  configuredKeyCount: number;
  usableKeyCount: number;
  credentialSource: 'user_vault' | 'platform_env' | 'none';
  circuitState: 'closed' | 'open' | 'half_open';
  status: 'ready' | 'limited' | 'cooldown' | 'requires_key' | 'unavailable';
  lastCheckedAt: string | null;
  lastErrorMessage: string | null;
  verifiedModelCount: number;
};
type CatalogHealthResponse = {
  checkedAt: string;
  verificationTimestamp: string;
  catalogStats?: {
    totalSelectableProductionModels?: number;
  };
  providers: CatalogProviderHealth[];
};

const fallbackModels: AiModel[] = [
  { id: 'gemini-3.5-flash-lite', displayName: 'Gemini 3.5 Flash Lite', provider: 'gemini', releaseStage: 'stable', capabilities: ['coding', 'fast'], contextWindow: 1048576, enabled: true, recommended: true },
  { id: 'gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen', provider: 'gemini', releaseStage: 'stable', capabilities: ['coding', 'reasoning', 'fast'], contextWindow: 1048576, enabled: true, recommended: true },
  { id: 'gemini-3.8-flash', displayName: 'Gemini 3.8 Flash', provider: 'gemini', releaseStage: 'stable', capabilities: ['coding', 'reasoning', 'fast'], contextWindow: 1048576, enabled: true, recommended: false },
  { id: 'gemini-3.6-flash', displayName: 'Gemini 3.6 Flash', provider: 'gemini', releaseStage: 'stable', capabilities: ['coding', 'reasoning', 'fast'], contextWindow: 1048576, enabled: true, recommended: false },
  { id: 'gemini-3-flash', displayName: 'Gemini 3 Flash', provider: 'gemini', releaseStage: 'stable', capabilities: ['coding', 'reasoning', 'fast'], contextWindow: 1048576, enabled: true, recommended: false },
  { id: 'gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', provider: 'gemini', releaseStage: 'stable', capabilities: ['coding', 'reasoning', 'fast'], contextWindow: 1048576, enabled: true, recommended: false },
  { id: 'gemini-3.1-flash-lite', displayName: 'Gemini 3.1 Flash Lite', provider: 'gemini', releaseStage: 'stable', capabilities: ['coding', 'fast'], contextWindow: 1048576, enabled: true, recommended: false },
  { id: 'gemini-2.5-flash-lite', displayName: 'Gemini 2.5 Flash Lite', provider: 'gemini', releaseStage: 'stable', capabilities: ['coding', 'fast'], contextWindow: 1048576, enabled: true, recommended: false },
  { id: 'gemma-4-31b-it', displayName: 'Gemma 4 31B', provider: 'gemini', releaseStage: 'stable', capabilities: ['coding', 'fast', 'chat'], contextWindow: 131072, enabled: true, recommended: false },
  { id: 'gemma-4-26b-a4b-it', displayName: 'Gemma 4 26B', provider: 'gemini', releaseStage: 'stable', capabilities: ['coding', 'fast', 'chat'], contextWindow: 131072, enabled: true, recommended: false },
  { id: 'openai/gpt-oss-120b', displayName: 'GPT OSS 120B', provider: 'groq', releaseStage: 'stable', capabilities: ['coding', 'reasoning'], contextWindow: 131072, enabled: true, recommended: true },
  { id: 'openai/gpt-oss-20b', displayName: 'GPT OSS 20B', provider: 'groq', releaseStage: 'stable', capabilities: ['coding', 'reasoning', 'fast'], contextWindow: 131072, enabled: true, recommended: false },
  { id: 'nvidia/llama-3.1-nemotron-70b-instruct', displayName: 'Nemotron 70B Instruct', provider: 'nvidia', releaseStage: 'stable', capabilities: ['coding', 'reasoning'], contextWindow: 131072, enabled: true, recommended: true },
  { id: 'meta/llama-3.3-70b-instruct', displayName: 'Llama 3.3 70B Instruct (NIM)', provider: 'nvidia', releaseStage: 'stable', capabilities: ['coding', 'reasoning'], contextWindow: 131072, enabled: true, recommended: false },
  { id: 'qwen/qwen2.5-coder-32b-instruct', displayName: 'Qwen 2.5 Coder 32B (NIM)', provider: 'nvidia', releaseStage: 'stable', capabilities: ['coding', 'fast'], contextWindow: 32768, enabled: true, recommended: false },
  { id: 'gpt-4.1', displayName: 'GPT-4.1', provider: 'openai', releaseStage: 'stable', capabilities: ['coding', 'reasoning', 'vision'], contextWindow: 1047576, enabled: true, recommended: true },
  { id: 'gpt-4.1-mini', displayName: 'GPT-4.1 mini', provider: 'openai', releaseStage: 'stable', capabilities: ['coding', 'fast', 'vision'], contextWindow: 1047576, enabled: true, recommended: false },
  { id: 'gpt-4o', displayName: 'GPT-4o', provider: 'openai', releaseStage: 'stable', capabilities: ['coding', 'reasoning', 'vision'], contextWindow: 128000, enabled: true, recommended: false },
  { id: 'claude-sonnet-4-20250514', displayName: 'Claude Sonnet 4', provider: 'anthropic', releaseStage: 'stable', capabilities: ['coding', 'reasoning', 'vision'], contextWindow: 200000, enabled: true, recommended: true },
  { id: 'claude-3-7-sonnet-20250219', displayName: 'Claude 3.7 Sonnet', provider: 'anthropic', releaseStage: 'stable', capabilities: ['coding', 'reasoning', 'vision'], contextWindow: 200000, enabled: true, recommended: false },
  { id: 'claude-3-5-sonnet-20241022', displayName: 'Claude 3.5 Sonnet', provider: 'anthropic', releaseStage: 'stable', capabilities: ['coding', 'reasoning', 'vision'], contextWindow: 200000, enabled: true, recommended: false },
  { id: 'claude-3-5-haiku-20241022', displayName: 'Claude 3.5 Haiku', provider: 'anthropic', releaseStage: 'stable', capabilities: ['coding', 'fast', 'vision'], contextWindow: 200000, enabled: true, recommended: false },
];

const MODEL_PROVIDER_ORDER = ['gemini', 'groq', 'nvidia', 'openai', 'anthropic'] as const;
const MODEL_PROVIDER_LABELS: Record<string, string> = {
  gemini: 'Google Gemini',
  groq: 'Groq',
  nvidia: 'NVIDIA NIM',
  openai: 'OpenAI',
  anthropic: 'Anthropic Claude',
  freellmapi: 'FreeLLMAPI',
  omniroute: 'OmniRoute',
  antigravity: 'Antigravity',
};
const promptSuggestions = [
  ['Explain this code', 'Walk me through a piece of code and highlight the most important decisions.'],
  ['Help me build a React component', 'Help me build a polished, accessible React component from scratch.'],
  ['Debug this error', 'Help me understand this error and create a focused fix.'],
  ['Design an architecture', 'Help me compare architecture options for a new software project.'],
];
const starterConversation = (): Conversation => ({ id: `conversation-${Date.now()}`, title: 'New conversation', modelId: fallbackModels[0].id, messages: [], updatedAt: Date.now() });

function titleFromMessage(text: string) {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > 42 ? `${clean.slice(0, 42)}…` : clean || 'New conversation';
}
function userStorageKey(userId: string, key: string) {
  return `cosmic:${userId}:${key}`;
}
function readConversations(storageKey: string): Conversation[] {
  try { return JSON.parse(safeStorage.get(storageKey) ?? '[]') as Conversation[]; } catch { return []; }
}
type ThemeMode = 'dark' | 'light';
function ThemeToggle({ theme, onToggle }: { theme: ThemeMode; onToggle: () => void }) {
  const light = theme === 'light';
  return <button type="button" className="theme-toggle" onClick={onToggle} aria-label={light ? 'Switch to dark mode' : 'Switch to light mode'} aria-pressed={light} title={light ? 'Switch to dark mode' : 'Switch to light mode'}>
    <span className="theme-toggle-icon">{light ? <AppIcon name="chrome.theme.light" size={14} /> : <AppIcon name="chrome.theme.dark" size={14} />}</span>
    <span>{light ? 'Sky Glass' : 'Dark mode'}</span>
  </button>;
}

function ProductBrand({ expanded = false, iconSize = 16 }: { expanded?: boolean; iconSize?: number }) {
  return <span className="product-brand">
    <span className="brand-mark"><CosmicBrandMark size={iconSize} /></span>
    <span className="product-brand-copy"><strong>Pix</strong>{expanded && <small>Cosmic Agent</small>}</span>
  </span>;
}

function Markdown({ content }: { content: string }) {
  return <MarkdownRenderer content={content} />;
}


class ApiHttpError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'HttpError';
  }
}

async function apiJson<T>(url: string, options?: RequestInit): Promise<T> {
  const method = options?.method ?? 'GET';
  let response: Response;
  try {
    response = await fetch(url, withSessionInit(options));
  } catch (error) {
    reportBrowserError(error, { source: 'apiJson fetch', http: { method, url } });
    throw error;
  }
  const responseBody = await response.text();
  let body: { error?: string } | T | null = null;
  try {
    body = responseBody ? JSON.parse(responseBody) as { error?: string } | T : null;
  } catch {
    body = null;
  }
  captureSessionFromResponse(url, response, body);
  if (!response.ok) {
    const error = new ApiHttpError(body && typeof body === 'object' && 'error' in body && typeof body.error === 'string' ? body.error : responseBody || 'Request failed.', response.status);
    if (!(url === '/api/auth/me' && response.status === 401)) {
      reportBrowserError(error, {
        source: 'apiJson HTTP response',
        http: {
          method,
          url,
          status: response.status,
          statusText: response.statusText,
          responseHeaders: [...response.headers.entries()].map(([key, value]) => `${key}: ${value}`).join('\n'),
          responseBody,
        },
      });
    }
    throw error;
  }
  return body as T;
}

function ComposerModePicker({ mode, open, isRunning = false, onToggle, onChange }: { mode: ComposerMode; open: boolean; isRunning?: boolean; onToggle: () => void; onChange: (mode: ComposerMode) => void }) {
  const label = mode === 'ruflo' ? 'Ruflo Mode' : mode === 'agent' ? 'Normal Agent' : mode === 'antigravity' ? 'Antigravity' : mode === 'eren' ? 'Eren' : mode === 'independent-agent' ? 'Agent Mode' : 'Chat';
  const options: Array<{ value: ComposerMode; label: string; description: string; icon: ReactNode; disabled?: boolean; badge?: string }> = [
    { value: 'eren', label: 'Eren', description: 'Eren: fast single agent, edits files directly, undo available', icon: <AppIcon name="modes.eren" size={13} /> },
  ];
  const activeOption = options.find((opt) => opt.value === mode);
  const triggerIcon = isRunning
    ? <AnimatedIcon name={`modes.${mode}.running`} state="running" mode="loop" size={13} />
    : activeOption?.icon;
  return <div className="composer-mode-picker">
    <button type="button" className="composer-plus" onClick={onToggle} aria-label="Choose agent mode" aria-haspopup="listbox" aria-expanded={open}><AppIcon name="chrome.plus" size={15} /></button>
    <button type="button" className={`mode-trigger ${mode}`} onClick={onToggle} aria-haspopup="listbox" aria-expanded={open} data-testid="button-mode-switcher">
      <span className="mode-trigger-icon">{triggerIcon}</span>
      <span>{label}</span>
      <AppIcon name="chrome.expand" size={13} />
    </button>
    {open && <div className="composer-mode-menu" role="listbox" aria-label="Agent mode">{options.map((option) => (
      <button
        type="button"
        role="option"
        aria-selected={mode === option.value}
        aria-disabled={option.disabled ? 'true' : undefined}
        disabled={option.disabled}
        title={option.disabled ? 'Incomplete agent — maybe available in the future' : undefined}
        className={`composer-mode-option ${mode === option.value ? 'selected' : ''} ${option.disabled ? 'is-disabled' : ''}`}
        key={option.value}
        data-testid={`option-mode-${option.value}`}
        onClick={() => {
          if (option.disabled) return;
          onChange(option.value);
        }}
      >
        <span className="mode-option-icon">{option.icon}</span>
        <span className="mode-option-content">
          <span className="mode-option-title-row">
            <strong>{option.label}</strong>
            {option.badge && <span className="mode-option-badge">{option.badge}</span>}
          </span>
          <small>{option.description}</small>
        </span>
        {mode === option.value && !option.disabled && <AppIcon name="chrome.check" size={14} className="mode-option-check" />}
      </button>
    ))}</div>}
  </div>;
}

function GitHubSettings({ onClose, onBack, notify, embedded = false }: { onClose: () => void; onBack?: () => void; notify: (message: string) => void; embedded?: boolean }) {
  const [status, setStatus] = useState<GitHubStatus | null>(null);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const refresh = async () => { try { setStatus(await apiJson<GitHubStatus>('/api/settings/github')); } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not load GitHub status.'); } };
  useEffect(() => { void refresh(); }, []);
  const save = async (event: FormEvent) => {
    event.preventDefault(); setBusy(true); setError('');
    try { const next = await apiJson<GitHubStatus>('/api/settings/github', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) }); setStatus(next); setToken(''); notify('GitHub connected securely.'); }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not save GitHub token.'); }
    finally { setBusy(false); }
  };
  const validate = async () => { setBusy(true); setError(''); try { const next = await apiJson<GitHubStatus>('/api/settings/github/validate', { method: 'POST' }); setStatus(next); notify(next.status === 'connected' ? 'GitHub token is valid.' : `GitHub status: ${next.status.replace('_', ' ')}`); } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not validate GitHub token.'); } finally { setBusy(false); } };
  const remove = async () => { setBusy(true); setError(''); try { setStatus(await apiJson<GitHubStatus>('/api/settings/github', { method: 'DELETE' })); notify('GitHub disconnected.'); } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not remove GitHub token.'); } finally { setBusy(false); } };
  const label = status?.status === 'not_connected' || !status ? 'Not Connected' : status.status === 'rate_limited' ? 'Rate Limited' : status.status === 'invalid' ? 'Invalid' : status.status === 'unavailable' ? 'Unavailable' : 'Connected';
  return <aside className={`settings-panel ${embedded ? 'control-center-embedded-settings' : ''}`}><div className="settings-head"><div><span className="repo-kicker"><AppIcon name="chrome.settings" size={12} /> {embedded ? 'Control Center / Integrations' : 'Settings'}</span><strong>Integrations</strong></div><div className="settings-head-actions">{onBack && <button className="icon-button" onClick={onBack} aria-label="Back to integrations overview"><AppIcon name="chrome.back" size={16} /></button>}<button className="icon-button" onClick={onClose} aria-label="Close settings"><AppIcon name="chrome.close" size={17} /></button></div></div><div className="settings-content"><div className="integration-title"><AppIcon name="chrome.github" size={22} /><div><strong>GitHub</strong><small>Repository access for private projects</small></div><span className={`integration-status ${status?.status ?? 'not_connected'}`}>{label}</span></div><form className="github-form" onSubmit={save}><label>GitHub Personal Access Token<input type="password" value={token} onChange={(event) => setToken(event.target.value)} placeholder="ghp_••••••••••••" autoComplete="off" required /></label><small className="settings-note"><AppIcon name="chrome.key" size={13} /> Encrypted on the server. It never appears in responses, logs, or agent context.</small><div className="settings-actions"><button className="settings-primary" disabled={busy || !token.trim()}>{busy ? <AnimatedIcon name="states.running" state="running" mode="loop" size={14} /> : null}Save</button>{status?.status !== 'not_connected' && <><button type="button" className="settings-button" onClick={() => void validate()} disabled={busy}>Validate</button><button type="button" className="settings-danger" onClick={() => void remove()} disabled={busy}>Remove</button></>}</div></form>{error && <div className="auth-error" role="alert">{error}</div>}</div></aside>;
}

function ExploreDialog({ open, repository, previewProposalId, onClose, onPreview, onBrowseFiles, onConnectRepository, onOpenLibrary, onOpenVisualFoundry, onOpenMobileAutonomy, onOpenLiveCockpit, onOpenMemory, onOpenMcpStore }: {
  open: boolean;
  repository: RepositoryRef | null;
  previewProposalId: string;
  onClose: () => void;
  onPreview: () => void;
  onBrowseFiles: () => void;
  onConnectRepository: () => void;
  onOpenLibrary: () => void;
  onOpenVisualFoundry: () => void;
  onOpenMobileAutonomy: () => void;
  onOpenLiveCockpit: () => void;
  onOpenMemory: () => void;
  onOpenMcpStore: () => void;
}) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;
  const localPreviewAvailable = Boolean(previewProposalId);
  return <div className="explore-dialog-backdrop" role="presentation" onMouseDown={(event) => { if (event.currentTarget === event.target) onClose(); }}>
    <section className="explore-dialog" role="dialog" aria-modal="true" aria-labelledby="explore-dialog-title">
      <div className="explore-dialog-head">
        <div className="explore-dialog-title"><div className="explore-dialog-icon"><AppIcon name="chrome.compass" size={17} /></div><div><span className="repo-kicker">Workspace explorer</span><h2 id="explore-dialog-title">Explore your project</h2></div></div>
        <button className="icon-button" type="button" onClick={onClose} aria-label="Close Explore"><AppIcon name="chrome.close" size={17} /></button>
      </div>
      <p className="explore-dialog-intro">Choose how you want to inspect the project. Live previews use the existing approved runtime; GitHub browsing stays read-only.</p>
      <div className="explore-source-grid">
        <article className="explore-source-card local">
          <div className="explore-source-heading"><div className="explore-source-mark"><AppIcon name="chrome.eye" size={15} /></div><div><strong>Local workspace</strong><span>{localPreviewAvailable ? 'Approved runtime available' : 'Approval required for live preview'}</span></div></div>
          <p>{localPreviewAvailable ? 'Open the current approved workspace build in the dedicated preview runtime.' : 'A live workspace preview becomes available after a change is approved and validated. No unapproved code is executed.'}</p>
          <div className="explore-source-actions">
            <button type="button" className="explore-primary" onClick={onPreview} disabled={!localPreviewAvailable}><AppIcon name="chrome.eye" size={14} /> {localPreviewAvailable ? 'Open live preview' : 'Preview not ready'}</button>
            <button type="button" className="explore-secondary" onClick={onBrowseFiles}><AppIcon name="chrome.fileCode" size={14} /> Browse workspace</button>
          </div>
        </article>
        <article className="explore-source-card github">
          <div className="explore-source-heading"><div className="explore-source-mark"><AppIcon name="chrome.github" size={15} /></div><div><strong>{repository ? `${repository.owner}/${repository.name}` : 'GitHub repository'}</strong><span>{repository ? 'Read-only source view' : 'Not connected'}</span></div></div>
          <p>{repository ? 'Arbitrary GitHub repositories are not executed here. Browse their tree and source safely in the read-only file explorer.' : 'Connect GitHub to browse a repository without granting this workspace permission to run arbitrary remote code.'}</p>
          <div className="explore-source-actions">
            {repository ? <button type="button" className="explore-secondary" onClick={onBrowseFiles}><AppIcon name="chrome.fileCode" size={14} /> Browse GitHub files</button> : <button type="button" className="explore-secondary" onClick={onConnectRepository}><AppIcon name="chrome.github" size={14} /> Connect GitHub</button>}
          </div>
        </article>
        <article className="explore-source-card library">
          <div className="explore-source-heading"><div className="explore-source-mark"><AppIcon name="chrome.sparkles" size={15} /></div><div><strong>Prompt &amp; Skills</strong><span>Curated AI library · 270+ Prompts · 450+ Skills</span></div></div>
          <p>Discover high-quality prompts and reusable Agent Skills. Attach them with one click to guide any AI agent mode in your workspace.</p>
          <div className="explore-source-actions">
            <button type="button" className="explore-primary" onClick={onOpenLibrary}><AppIcon name="chrome.sparkles" size={14} /> Open Prompt &amp; Skills</button>
          </div>
        </article>
        <article className="explore-source-card foundry">
          <div className="explore-source-heading"><div className="explore-source-mark"><AppIcon name="chrome.aperture" size={15} /></div><div><strong>Visual Foundry</strong><span>Icons · Components · Fonts · Lottie · Curated Packs</span></div></div>
          <p>Discover, preview, and attach license-verified visual assets and project Design DNA directly to Eren.</p>
          <div className="explore-source-actions">
            <button type="button" className="explore-primary" onClick={onOpenVisualFoundry} data-testid="button-explore-visual-foundry"><AppIcon name="chrome.aperture" size={14} /> Open Visual Foundry</button>
          </div>
        </article>
        <article className="explore-source-card autonomy">
          <div className="explore-source-heading"><div className="explore-source-mark"><AppIcon name="chrome.smartphone" size={15} /></div><div><strong>Mobile Autonomy</strong><span>HTTPS &amp; Android Chrome PWA · Handoffs · Action Trace</span></div></div>
          <p>Orchestrate durable multi-channel tasks across Cloud Browser, Official APIs, Android Web Bridge, and Human Handoff.</p>
          <div className="explore-source-actions">
            <button type="button" className="explore-primary" onClick={onOpenMobileAutonomy} data-testid="button-explore-mobile-autonomy"><AppIcon name="chrome.smartphone" size={14} /> Open Mobile Autonomy</button>
            <button type="button" className="explore-secondary" onClick={onOpenLiveCockpit} data-testid="button-explore-live-cockpit"><AppIcon name="chrome.eye" size={14} /> Live Cockpit</button>
          </div>
        </article>
        <article className="explore-source-card memory">
          <div className="explore-source-heading"><div className="explore-source-mark"><AppIcon name="tools.thinking" size={15} /></div><div><strong>Memory &amp; Intelligence</strong><span>Personal Memory · Project Snapshots · Adaptive Continuity</span></div></div>
          <p>Inspect, search, edit, or erase encrypted user preferences, project decisions, continuity snapshots, and learned workflows.</p>
          <div className="explore-source-actions">
            <button type="button" className="explore-primary" onClick={onOpenMemory} data-testid="button-explore-memory"><AppIcon name="tools.thinking" size={14} /> Open Memory &amp; Intelligence</button>
          </div>
        </article>
        <article className="explore-source-card mcp-store">
          <div className="explore-source-heading"><div className="explore-source-mark"><AppIcon name="chrome.plug" size={15} /></div><div><strong>MCP Marketplace</strong><span>Official &amp; Custom MCP · Per-Tool Consent · Audit Log</span></div></div>
          <p>Discover curated and custom HTTPS MCP servers, manage KeyVault credentials, approve tool schemas, and inspect unified capabilities.</p>
          <div className="explore-source-actions">
            <button type="button" className="explore-primary" onClick={onOpenMcpStore} data-testid="button-explore-mcp-store"><AppIcon name="chrome.plug" size={14} /> Open MCP Marketplace</button>
          </div>
        </article>
      </div>
      <div className="explore-dialog-note"><AppIcon name="chrome.shield" size={14} /><span>Preview access remains tied to the existing approval and validation checks.</span></div>
    </section>
  </div>;
}

function Home({ user, onLogout, theme, onToggleTheme }: { user: SessionUser; onLogout: () => void; theme: ThemeMode; onToggleTheme: () => void }) {
  const [, setLocation] = useLocation();
  const { data: providerModels, refetch: refetchModels } = useListAiModels();
  const {
    data: gatewayStatuses,
    refetch: refetchGatewayStatuses,
    isLoading: gatewayStatusesLoading,
    isError: gatewayStatusesError,
  } = useListAiProviderStatuses();
  const { data: vaultProvidersData, refetch: refetchVaultProviders } = useQuery({
    queryKey: ['api-key-providers', user.id],
    queryFn: () => getApiKeyProviders(),
    staleTime: 30_000,
    retry: false,
  });
  const { data: catalogHealthData, refetch: refetchCatalogHealth } = useQuery({
    queryKey: ['ai-models-health', user.id],
    queryFn: () => apiJson<CatalogHealthResponse>('/api/ai/models/health'),
    staleTime: 30_000,
    retry: false,
  });
  const { data: savedModelPref } = useQuery({
    queryKey: ['user-model-preference', user.id],
    queryFn: () => apiJson<UserModelPreferenceResponse>('/api/settings/model-preference'),
    staleTime: 60_000,
    retry: false,
  });
  const refreshGatewayModelsMutation = useRefreshAiModels();
  const vaultProviderMap = useMemo(() => {
    const map = new Map<string, ProviderHealthSummaryItem>();
    for (const item of vaultProvidersData?.providers ?? []) {
      map.set(item.provider, item);
    }
    return map;
  }, [vaultProvidersData]);
  const catalogProviderHealthMap = useMemo(() => {
    const map = new Map<string, CatalogProviderHealth>();
    for (const item of catalogHealthData?.providers ?? []) {
      map.set(item.provider, item);
    }
    return map;
  }, [catalogHealthData]);
  const models = useMemo(() => {
    const baseModels =
      providerModels?.filter(
        (model) => model.enabled && model.capabilitiesVerified !== false,
      ) ?? fallbackModels;
    const byId = new Set(baseModels.map((model) => model.id));
    const merged: AiModel[] = [...baseModels];
    for (const providerSummary of vaultProvidersData?.providers ?? []) {
      for (const discovered of providerSummary.availableModels ?? []) {
        const rawId = discovered.id?.trim();
        if (!rawId) continue;
        const prefixedId = `${providerSummary.provider}::${rawId}`;
        if (byId.has(rawId) || byId.has(prefixedId)) continue;
        byId.add(prefixedId);
        const caps: string[] = [];
        if (discovered.supportsTools) caps.push('tools');
        if (discovered.supportsVision) caps.push('vision');
        if (discovered.supportsStructuredOutput) caps.push('json');
        if (caps.length === 0) caps.push('text');
        merged.push({
          id: prefixedId,
          displayName: discovered.label?.trim() || rawId,
          provider: providerSummary.provider,
          releaseStage: 'stable',
          capabilities: caps,
          contextWindow: typeof discovered.contextWindow === 'number' ? discovered.contextWindow : null,
          supportsTools: Boolean(discovered.supportsTools),
          supportsVision: Boolean(discovered.supportsVision),
          supportsStructuredOutput: Boolean(discovered.supportsStructuredOutput),
          availability: providerSummary.healthyKeyCount > 0 ? 'configured' : 'requires_key',
          capabilitiesVerified: true,
          enabled: true,
          recommended: false,
        });
      }
    }
    return merged;
  }, [providerModels, vaultProvidersData]);
  const conversationsKey = userStorageKey(user.id, 'conversations');
  const repositoryKey = userStorageKey(user.id, 'repository');
  const previewProposalKey = userStorageKey(user.id, 'preview-proposal-id');
  const composerModeKey = userStorageKey(user.id, 'composer-mode');
  const [conversations, setConversations] = useState<Conversation[]>(() => readConversations(conversationsKey));
  const [activeId, setActiveId] = useState('');
  const [projects, setProjects] = useState<WorkspaceProject[]>([]);
  const [projectId, setProjectId] = useState(() => safeStorage.get(userStorageKey(user.id, 'project')) ?? 'default');
  const erenStorageKey = userStorageKey(user.id, `eren-session:${projectId}`);
  const [historyReady, setHistoryReady] = useState(false);
  const [selectedModelId, setSelectedModelId] = useState(fallbackModels[0].id);
  const [allowModelFallback, setAllowModelFallback] = useState(true);
  const [modelSearch, setModelSearch] = useState('');
  const [modelProviderFilter, setModelProviderFilter] = useState<string>('all');
  const [modelCapabilityFilters, setModelCapabilityFilters] = useState<string[]>([]);
  const [expandedModelDetailId, setExpandedModelDetailId] = useState<string | null>(null);
  const [probingModelId, setProbingModelId] = useState<string | null>(null);
  const [preferenceHydrated, setPreferenceHydrated] = useState(false);
  const [draft, setDraft] = useState('');
  const [isStreaming, setIsStreaming] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [toast, setToast] = useState('');
  const [modelOpen, setModelOpen] = useState(false);

  const modelMatchesCapabilityFilter = (model: AiModel, cap: string): boolean => {
    const caps = new Set(model.capabilities.map((c) => c.toLowerCase()));
    const tags = new Set((model.workloadTags ?? []).map((t) => t.toLowerCase()));
    const inputMods = new Set((model.inputModalities ?? []).map((m) => m.toLowerCase()));
    switch (cap) {
      case 'fast':
        return caps.has('fast') || tags.has('fast_chat');
      case 'reasoning':
        return Boolean(model.supportsReasoning) || caps.has('reasoning') || tags.has('reasoning');
      case 'coding':
        return caps.has('coding') || tags.has('coding');
      case 'vision':
        return Boolean(model.supportsVision) || caps.has('vision') || inputMods.has('image');
      case 'multimodal':
        return (
          Boolean(model.supportsVision) ||
          inputMods.has('image') ||
          inputMods.has('audio') ||
          inputMods.has('video') ||
          tags.has('multimodal')
        );
      default:
        return caps.has(cap);
    }
  };

  const filteredModels = useMemo(() => {
    const q = modelSearch.trim().toLowerCase();
    return models.filter((model) => {
      if (modelProviderFilter !== 'all' && model.provider !== modelProviderFilter) {
        return false;
      }
      if (modelCapabilityFilters.length > 0) {
        for (const cap of modelCapabilityFilters) {
          if (!modelMatchesCapabilityFilter(model, cap)) return false;
        }
      }
      if (!q) return true;
      const haystack = [
        model.displayName,
        model.id,
        model.apiModelId ?? '',
        model.provider,
        MODEL_PROVIDER_LABELS[model.provider] ?? '',
        model.family ?? '',
        ...model.capabilities,
        ...(model.workloadTags ?? []),
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [models, modelProviderFilter, modelCapabilityFilters, modelSearch]);

  const groupedModels = useMemo(() => {
    const groups = new Map<string, AiModel[]>();
    for (const model of filteredModels) {
      const list = groups.get(model.provider) ?? [];
      list.push(model);
      groups.set(model.provider, list);
    }
    const orderedKeys = [
      ...MODEL_PROVIDER_ORDER.filter((provider) => groups.has(provider)),
      ...[...groups.keys()].filter(
        (provider) => !(MODEL_PROVIDER_ORDER as readonly string[]).includes(provider),
      ),
    ];
    return orderedKeys.map((provider) => ({
      provider,
      label: MODEL_PROVIDER_LABELS[provider] ?? provider,
      health: vaultProviderMap.get(provider),
      catalogHealth: catalogProviderHealthMap.get(provider),
      models: groups.get(provider) ?? [],
    }));
  }, [filteredModels, vaultProviderMap, catalogProviderHealthMap]);

  useEffect(() => {
    setPreferenceHydrated(false);
  }, [user.id]);

  useEffect(() => {
    if (!savedModelPref || preferenceHydrated) return;
    if (savedModelPref.selectedModelId) {
      setSelectedModelId(savedModelPref.selectedModelId);
    }
    setAllowModelFallback(savedModelPref.allowModelFallback);
    if (savedModelPref.preferredProviderFilter) {
      setModelProviderFilter(savedModelPref.preferredProviderFilter);
    }
    if (Array.isArray(savedModelPref.preferredCapabilities)) {
      setModelCapabilityFilters(savedModelPref.preferredCapabilities);
    }
    setPreferenceHydrated(true);
  }, [savedModelPref, preferenceHydrated]);
  const [composerMode, setComposerMode] = useState<ComposerMode>(() => {
    const saved = safeStorage.get(composerModeKey);
    if (saved === 'eren') {
      return saved;
    }
    return 'eren';
  });
  const [composerMenuOpen, setComposerMenuOpen] = useState(false);
  const { appearance: composerAppearance, glassStyle: composerGlassStyle } = useComposerAppearance();
  const composerGlassPointer = useComposerGlassPointer();
  const [isComposerExpanded, setIsComposerExpanded] = useState(false);
  const [composerMenuOverflowReady, setComposerMenuOverflowReady] = useState(false);
  const composerFormRef = useRef<HTMLFormElement>(null);
  const composerTextareaRef = useRef<HTMLTextAreaElement>(null);
  const expandComposer = (focusInput = true) => {
    setIsComposerExpanded(true);
    if (focusInput) {
      window.requestAnimationFrame(() => {
        composerTextareaRef.current?.focus({ preventScroll: true });
      });
    }
  };
  const collapseComposer = () => {
    setComposerMenuOpen(false);
    setModelOpen(false);
    setComposerMenuOverflowReady(false);
    setIsComposerExpanded(false);
    composerTextareaRef.current?.blur();
  };
  const [proposal, setProposal] = useState<ChangeProposal | null>(null);
  const [proposalRequest, setProposalRequest] = useState('');
  const [isProposing, setIsProposing] = useState(false);
  const [agentSession, setAgentSession] = useState<RuntimeSession | null>(null);
  const [rufloSession, setRufloSession] = useState<RufloClientSession | null>(null);
  const [rufloProposal, setRufloProposal] = useState<ChangeProposal | null>(null);
  const [isStartingRuflo, setIsStartingRuflo] = useState(false);
  const [antigravitySessionId, setAntigravitySessionId] = useState('');
  const [antigravityTask, setAntigravityTask] = useState('');
  const [antigravityProposal, setAntigravityProposal] = useState<ChangeProposal | null>(null);
  const [isStartingAntigravity, setIsStartingAntigravity] = useState(false);
  const [erenSessionId, setErenSessionId] = useState<string>(() => {
    try {
      const saved = JSON.parse(safeStorage.get(userStorageKey(user.id, `eren-session:${safeStorage.get(userStorageKey(user.id, 'project')) ?? 'default'}`)) ?? 'null') as { sessionId?: string } | null;
      return saved?.sessionId ?? '';
    } catch { return ''; }
  });
  const [erenTask, setErenTask] = useState<string>(() => {
    try {
      const saved = JSON.parse(safeStorage.get(userStorageKey(user.id, `eren-session:${safeStorage.get(userStorageKey(user.id, 'project')) ?? 'default'}`)) ?? 'null') as { task?: string } | null;
      return saved?.task ?? '';
    } catch { return ''; }
  });
  const [erenConversationId, setErenConversationId] = useState<string>(() => {
    try {
      const saved = JSON.parse(safeStorage.get(userStorageKey(user.id, `eren-session:${safeStorage.get(userStorageKey(user.id, 'project')) ?? 'default'}`)) ?? 'null') as { conversationId?: string } | null;
      return saved?.conversationId ?? '';
    } catch { return ''; }
  });
  const [erenOptimisticPrompt, setErenOptimisticPrompt] = useState<{ task: string; timestamp?: string } | null>(null);
  const [erenStatus, setErenStatus] = useState<'running' | 'completed' | 'failed' | 'cancelled' | 'paused' | 'waiting_for_user' | null>(null);
  const [isStartingEren, setIsStartingEren] = useState(false);
  const [erenChangedFiles, setErenChangedFiles] = useState<ErenChangedFile[]>([]);
  const [erenPreviewOpen, setErenPreviewOpen] = useState<boolean>(() =>
    Boolean(loadPreviewPanelState(user.id, safeStorage.get(userStorageKey(user.id, 'project')) ?? 'default').open),
  );
  const [erenPreviewDismissed, setErenPreviewDismissed] = useState<boolean>(() =>
    Boolean(loadPreviewPanelState(user.id, safeStorage.get(userStorageKey(user.id, 'project')) ?? 'default').dismissed),
  );
  const [erenPreviewSplitPct, setErenPreviewSplitPct] = useState<number>(() =>
    loadPreviewPanelState(user.id, safeStorage.get(userStorageKey(user.id, 'project')) ?? 'default').splitWidthPct,
  );
  const [erenPreviewTargetPath, setErenPreviewTargetPath] = useState<string | null>(null);
  const [erenPreviewDockTab, setErenPreviewDockTab] = useState<'app' | 'browser'>('app');
  const [erenBrowserSessionId, setErenBrowserSessionId] = useState<string>('');
  const [erenUnifiedEnv, setErenUnifiedEnv] = useState<string>('');
  const [erenVerificationStatus, setErenVerificationStatus] = useState<'REAL' | 'FIXTURE' | 'NOT_VERIFIED' | undefined>(undefined);
  const chatAppRef = useRef<HTMLDivElement>(null);
  const [editingId, setEditingId] = useState('');
  const [repository, setRepository] = useState<RepositoryRef | null>(() => {
    try { return JSON.parse(safeStorage.get(repositoryKey) ?? 'null') as RepositoryRef | null; } catch { return null; }
  });
  const [contextPaths, setContextPaths] = useState<string[]>([]);
  const [repositoryOpen, setRepositoryOpen] = useState(false);
  const [resourceOpen, setResourceOpen] = useState(false);
  const [syncedTasksOpen, setSyncedTasksOpen] = useState(false);
  const [syncedTasks, setSyncedTasks] = useState<SyncedAutonomyTaskSummary[]>([]);
  const [syncedTaskGoal, setSyncedTaskGoal] = useState('');
  const [syncedTaskLaunching, setSyncedTaskLaunching] = useState(false);
  const {
    capabilities: pwaBridge,
    canPromptInstall: canInstallApp,
    installing: installingApp,
    promptInstall: triggerPwaInstall,
  } = useAndroidWebBridge();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const accountMenuRef = useRef<HTMLDivElement>(null);
  const [exploreOpen, setExploreOpen] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [attachedPrompt, setAttachedPrompt] = useState<PromptItem | null>(null);
  const [selectedSkills, setSelectedSkills] = useState<SkillItem[]>([]);
  const [editingPrompt, setEditingPrompt] = useState<PromptItem | null>(null);
  const [visualAttachments, setVisualAttachments] = useState<Array<{
    id: string;
    asset_id: string;
    intended_role: string;
    asset: { title: string; asset_type: string; license_id: string };
  }>>([]);
  const [workspaceDialog, setWorkspaceDialog] = useState<
    | null
    | { kind: 'create-project' }
    | { kind: 'rename-project'; projectId: string; currentName: string }
    | { kind: 'clear-history' }
  >(null);
  const [workspaceDialogInput, setWorkspaceDialogInput] = useState('');
  const [workspaceDialogBusy, setWorkspaceDialogBusy] = useState(false);
  const [previewProposalId, setPreviewProposalId] = useState(() => safeStorage.get(previewProposalKey) ?? '');

  useEffect(() => {
    const handleGlobalKbd = (e: globalThis.KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        const activeTag = document.activeElement?.tagName?.toLowerCase();
        if (activeTag !== 'input' && activeTag !== 'textarea') {
          e.preventDefault();
          setLibraryOpen((prev) => !prev);
        }
      }
    };
    window.addEventListener('keydown', handleGlobalKbd);
    return () => window.removeEventListener('keydown', handleGlobalKbd);
  }, []);
  useEffect(() => {
    if (!accountMenuOpen) return;
    const handlePointer = (event: MouseEvent) => {
      if (accountMenuRef.current && !accountMenuRef.current.contains(event.target as Node)) {
        setAccountMenuOpen(false);
      }
    };
    const handleKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') setAccountMenuOpen(false);
    };
    window.addEventListener('mousedown', handlePointer);
    window.addEventListener('keydown', handleKey);
    return () => {
      window.removeEventListener('mousedown', handlePointer);
      window.removeEventListener('keydown', handleKey);
    };
  }, [accountMenuOpen]);
  const abortRef = useRef<AbortController | null>(null);
  const serverConversationIdsRef = useRef<Set<string>>(new Set());
  const pendingConversationWritesRef = useRef<Map<string, Promise<void>>>(new Map());
  const executionEpochRef = useRef(0);
  // clientRequestId kept stable for the lifetime of one Eren send attempt so a
  // retry / double-fire of the same intent hits the server-side idempotency
  // registry and returns the existing session instead of starting a duplicate.
  const erenClientRequestIdRef = useRef<string | null>(null);
  const erenSendInFlightRef = useRef(false);
  const isComposingRef = useRef(false);
  const createClientRequestId = () =>
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const active = conversations.find((conversation) => conversation.id === activeId) ?? null;
  const selectedModel = models.find((model) => model.id === selectedModelId) ?? models[0] ?? fallbackModels[0];
  const projectQuery = `?projectId=${encodeURIComponent(projectId)}`;
  const activeProject = projects.find((item) => item.projectId === projectId);

  useEffect(() => {
    safeStorage.set(composerModeKey, composerMode);
  }, [composerMode, composerModeKey]);
  useEffect(() => {
    if (erenConversationId || erenSessionId) {
      safeStorage.set(
        erenStorageKey,
        JSON.stringify({
          conversationId: erenConversationId,
          sessionId: erenSessionId,
          task: erenTask,
        }),
      );
    } else {
      safeStorage.remove(erenStorageKey);
    }
  }, [erenConversationId, erenSessionId, erenTask, erenStorageKey]);

  useEffect(() => {
    const saved = loadPreviewPanelState(user.id, projectId);
    setErenPreviewOpen(Boolean(saved.open));
    setErenPreviewDismissed(Boolean(saved.dismissed));
    setErenPreviewSplitPct(saved.splitWidthPct);
    setErenChangedFiles([]);
  }, [user.id, projectId]);

  useEffect(() => {
    savePreviewPanelState(user.id, projectId, {
      open: erenPreviewOpen,
      dismissed: erenPreviewDismissed,
      splitWidthPct: erenPreviewSplitPct,
    });
  }, [user.id, projectId, erenPreviewOpen, erenPreviewDismissed, erenPreviewSplitPct]);

  useEffect(() => {
    if (composerMode !== 'eren' || erenPreviewDismissed || erenPreviewOpen) return;
    if (erenChangedFiles.some((cf) => isHtmlPreviewPath(cf.path))) {
      setErenPreviewOpen(true);
      return;
    }
    let cancelled = false;
    void fetch(`/api/eren/preview/info?projectId=${encodeURIComponent(projectId)}`, withSessionInit())
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { hasEntryFile?: boolean } | null) => {
        if (!cancelled && data?.hasEntryFile && !erenPreviewDismissed) {
          setErenPreviewOpen(true);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [composerMode, projectId, erenChangedFiles, erenPreviewDismissed, erenPreviewOpen]);

  const startErenPreviewResize = (event: React.MouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    const container = chatAppRef.current;
    if (!container) return;
    const onMove = (moveEvent: MouseEvent) => {
      const rect = container.getBoundingClientRect();
      const rawPct = ((rect.right - moveEvent.clientX) / Math.max(1, rect.width)) * 100;
      const clamped = Math.min(68, Math.max(26, Math.round(rawPct)));
      setErenPreviewSplitPct(clamped);
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  useEffect(() => {
    if (!isComposerExpanded) {
      setComposerMenuOverflowReady(false);
      return;
    }
    const timer = window.setTimeout(() => setComposerMenuOverflowReady(true), 240);
    return () => window.clearTimeout(timer);
  }, [isComposerExpanded]);

  useEffect(() => {
    const el = composerTextareaRef.current;
    if (!el) return;
    if (!isComposerExpanded) {
      el.style.height = '';
      return;
    }
    el.style.height = 'auto';
    el.style.height = `${Math.min(180, Math.max(52, el.scrollHeight))}px`;
  }, [draft, isComposerExpanded]);

  useEffect(() => {
    if (!isComposerExpanded) return;
    const onPointerDownOutside = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target) return;
      if (composerFormRef.current?.contains(target)) return;
      if (target.closest('.composer-mode-menu, .model-menu')) return;
      if (draft.trim() || composerMenuOpen || modelOpen || exploreOpen || libraryOpen || settingsOpen) return;
      setComposerMenuOverflowReady(false);
      setIsComposerExpanded(false);
    };
    window.addEventListener('mousedown', onPointerDownOutside);
    return () => window.removeEventListener('mousedown', onPointerDownOutside);
  }, [isComposerExpanded, draft, composerMenuOpen, modelOpen, exploreOpen, libraryOpen, settingsOpen]);

  useEffect(() => {
    if (!modelOpen && !composerMenuOpen) return;
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        setModelOpen(false);
        setComposerMenuOpen(false);
      }
    };
    const onClickOutside = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (modelOpen && !target.closest('.model-picker')) {
        setModelOpen(false);
      }
      if (composerMenuOpen && !target.closest('.composer-mode-picker')) {
        setComposerMenuOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('mousedown', onClickOutside);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('mousedown', onClickOutside);
    };
  }, [modelOpen, composerMenuOpen]);

  useEffect(() => {
    void apiJson<{ projects: WorkspaceProject[] }>('/api/workspace-projects')
      .then((result) => {
        setProjects(result.projects);
        if (!result.projects.some((item) => item.projectId === projectId)) setProjectId(result.projects[0]?.projectId ?? 'default');
      })
      .catch((error) => notify(error instanceof Error ? error.message : 'Projects could not be loaded.'));
  }, [user.id]);
  useEffect(() => { safeStorage.set(userStorageKey(user.id, 'project'), projectId); }, [projectId, user.id]);

  const loadVisualAttachments = async (targetProjectId: string) => {
    try {
      const res = await apiJson<{
        attachments: Array<{
          id: string;
          asset_id: string;
          intended_role: string;
          asset: { title: string; asset_type: string; license_id: string };
        }>;
      }>(`/api/visual-foundry/projects/${encodeURIComponent(targetProjectId)}/attachments`);
      setVisualAttachments(res.attachments ?? []);
    } catch {
      setVisualAttachments([]);
    }
  };

  useEffect(() => {
    void loadVisualAttachments(projectId);
  }, [projectId, user.id]);

  const loadSyncedTasks = async () => {
    try {
      const res = await apiJson<{ tasks: SyncedAutonomyTaskSummary[] }>('/api/mobile-autonomy/tasks');
      setSyncedTasks(res.tasks ?? []);
    } catch {
      // Quiet background sync; Mobile Autonomy stays authoritative
    }
  };

  const syncedNeedsActionCount = useMemo(
    () =>
      syncedTasks.filter(
        (t) =>
          t.status === 'WAITING_FOR_USER' ||
          t.status === 'WAITING_FOR_APPROVAL' ||
          t.status === 'RECOVERY_PENDING',
      ).length,
    [syncedTasks],
  );
  const syncedActiveCount = useMemo(
    () =>
      syncedTasks.filter(
        (t) => t.status !== 'COMPLETED' && t.status !== 'FAILED' && t.status !== 'CANCELLED',
      ).length,
    [syncedTasks],
  );

  useEffect(() => {
    void loadSyncedTasks();
    const onFocusOrOnline = () => {
      void loadSyncedTasks();
    };
    window.addEventListener('focus', onFocusOrOnline);
    window.addEventListener('online', onFocusOrOnline);
    return () => {
      window.removeEventListener('focus', onFocusOrOnline);
      window.removeEventListener('online', onFocusOrOnline);
    };
  }, [user.id, projectId]);

  useEffect(() => {
    if (!syncedTasksOpen && syncedActiveCount === 0 && erenStatus !== 'running') {
      return;
    }
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void loadSyncedTasks();
      }
    }, 15_000);
    return () => window.clearInterval(interval);
  }, [syncedTasksOpen, syncedActiveCount, erenStatus]);

  useEffect(() => {
    if (syncedTasksOpen) {
      void loadSyncedTasks();
    }
  }, [syncedTasksOpen]);

  const launchSyncedWebsiteTask = async (event: FormEvent) => {
    event.preventDefault();
    const goal = syncedTaskGoal.trim();
    if (!goal || syncedTaskLaunching) return;
    setSyncedTaskLaunching(true);
    try {
      setComposerMode('eren');
      setSyncedTaskGoal('');
      setSyncedTasksOpen(false);
      await startErenTurn(goal);
      notify('Task routed through Eren.');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Failed to launch task with Eren.');
    } finally {
      setSyncedTaskLaunching(false);
    }
  };

  const actOnSyncedTask = async (taskId: string, action: 'pause' | 'resume' | 'cancel' | 'advance') => {
    try {
      await apiJson(`/api/mobile-autonomy/tasks/${encodeURIComponent(taskId)}/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      await loadSyncedTasks();
    } catch (err) {
      notify(err instanceof Error ? err.message : `Could not ${action} task.`);
    }
  };

  const decideSyncedApproval = async (
    task: SyncedAutonomyTaskSummary,
    approved: boolean,
  ) => {
    try {
      await apiJson(`/api/mobile-autonomy/tasks/${encodeURIComponent(task.id)}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          approved,
          expectedParamsHash: task.pendingApproval?.paramsHash,
        }),
      });
      await loadSyncedTasks();
      notify(approved ? 'Task approved across Website & PWA.' : 'Task approval rejected.');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Approval decision failed.');
    }
  };

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const paramProject = params.get('projectId');
    const paramMode = params.get('mode');
    const useAsset = params.get('useVisualAsset');
    if (paramProject && paramProject !== projectId) {
      setProjectId(paramProject);
    }
    if (paramMode === 'eren' || useAsset) {
      setComposerMode('eren');
    }
    if (useAsset) {
      const targetProj = paramProject || projectId;
      void loadVisualAttachments(targetProj).then(() => {
        setDraft((cur) =>
          cur.trim()
            ? cur
            : `Integrate attached Visual Foundry asset (${useAsset}) cleanly into the project.`,
        );
        notify(`Prepared Eren with attached asset '${useAsset}'.`);
      });
      params.delete('mode');
      params.delete('useVisualAsset');
      const nextSearch = params.toString();
      window.history.replaceState(
        null,
        '',
        nextSearch ? `${window.location.pathname}?${nextSearch}` : window.location.pathname,
      );
    }
  }, []);

  const detachVisualAttachment = async (attachmentId: string) => {
    try {
      await apiJson(
        `/api/visual-foundry/projects/${encodeURIComponent(projectId)}/attachments/${encodeURIComponent(attachmentId)}`,
        { method: 'DELETE' },
      );
      setVisualAttachments((cur) => cur.filter((a) => a.id !== attachmentId));
      notify('Detached visual asset from Eren context.');
    } catch (error) {
      notify(error instanceof Error ? error.message : 'Could not detach visual asset.');
    }
  };
  const createProject = () => {
    setWorkspaceDialogInput('');
    setWorkspaceDialog({ kind: 'create-project' });
  };
  const renameProject = () => {
    if (!activeProject || activeProject.projectId === 'default' || activeProject.role !== 'owner') return;
    setWorkspaceDialogInput(activeProject.name);
    setWorkspaceDialog({ kind: 'rename-project', projectId, currentName: activeProject.name });
  };
  const submitWorkspaceDialog = async (event: FormEvent) => {
    event.preventDefault();
    if (!workspaceDialog || workspaceDialogBusy) return;
    if (workspaceDialog.kind === 'clear-history') {
      setConversations([]);
      setActiveId('');
      setWorkspaceDialog(null);
      notify('Conversation history cleared');
      return;
    }
    const name = workspaceDialogInput.trim();
    if (!name) return;
    setWorkspaceDialogBusy(true);
    try {
      if (workspaceDialog.kind === 'create-project') {
        const result = await apiJson<{ project: WorkspaceProject }>('/api/workspace-projects', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name }),
        });
        clearTransientExecutionState();
        setActiveId('');
        setProjects((current) => [result.project, ...current]);
        setProjectId(result.project.projectId);
        setWorkspaceDialog(null);
      } else {
        const targetId = workspaceDialog.projectId;
        const result = await apiJson<{ project: WorkspaceProject }>(`/api/workspace-projects/${encodeURIComponent(targetId)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name }),
        });
        if (result.project) setProjects((current) => current.map((item) => item.projectId === targetId ? result.project : item));
        setWorkspaceDialog(null);
      }
    } catch (error) {
      notify(error instanceof Error ? error.message : workspaceDialog.kind === 'create-project' ? 'Project could not be created.' : 'Project could not be renamed.');
    } finally {
      setWorkspaceDialogBusy(false);
    }
  };

  const startNormalAgent = async (_request: string) => {
    throw new Error('Incomplete agent — maybe available in the future.');
  };

   useEffect(() => {
     if (!agentSession?.id) return;
     let activePoll = true;
     const poll = async () => {
       try {
          if (agentSession.status === 'completed' || agentSession.status === 'failed') return;
          const local = agentSession.id.startsWith('local-');
          const proposalId = local ? agentSession.id.slice('local-'.length) : '';
          const endpoint = local
             ? `/api/workspace/${encodeURIComponent(projectId)}/activity/${encodeURIComponent(proposalId)}`
            : `/api/ai/agent/sessions/${encodeURIComponent(agentSession.id)}`;
          const latest = await apiJson<RuntimeSession>(endpoint);
         if (activePoll) setAgentSession(latest);
       } catch {
         // The existing session remains visible if a transient poll fails.
       }
     };
     const timer = window.setInterval(() => void poll(), 700);
     return () => { activePoll = false; window.clearInterval(timer); };
   }, [agentSession?.id]);

   const [rufloConnection, setRufloConnection] = useState<RufloConnectionState>('closed');
   useEffect(() => {
     const sessionId = rufloSession?.id;
     if (!sessionId) {
       setRufloConnection('closed');
       return;
     }
     let cancelled = false;
     let attempt = 0;
     let lastEventId = '';
     let reconnectTimer: number | undefined;
     let controller: AbortController | undefined;
     let terminal = false;
     const refreshSession = async () => {
       try {
         const latest = await apiJson<RufloClientSession>(`/api/ruflo/sessions/${encodeURIComponent(sessionId)}`);
         if (!cancelled) {
           setRufloSession((current) => current?.id === sessionId ? { ...current, ...latest } : latest);
           if (latest.proposal) setRufloProposal(latest.proposal);
         }
       } catch {
         // The last server snapshot remains visible until the stream recovers.
       }
     };
     const applyEvent = (event: { id?: string; type?: string; payload?: { session?: Partial<RufloClientSession> } }) => {
       const snapshot = event.payload?.session;
       if (snapshot && !cancelled) {
         setRufloSession((current) => current?.id === sessionId ? { ...current, ...snapshot, proposal: snapshot.proposal ?? current.proposal } as RufloClientSession : current);
       }
       if (event.type === 'proposal_created' || event.type === 'approval_requested') void refreshSession();
       if (event.type === 'session_completed' || event.type === 'session_failed') {
         terminal = true;
         controller?.abort();
         setRufloConnection('closed');
       }
     };
     const parseBlock = (block: string) => {
       const event = parseRufloSseBlock(block);
       if (!event || !acceptRufloLiveEvent(lastEventId, event.id)) return;
       if (event.id) lastEventId = event.id;
       applyEvent(event);
     };
     const connect = async () => {
       if (cancelled) return;
       setRufloConnection(attempt ? 'reconnecting' : 'connecting');
       controller = new AbortController();
       try {
         const response = await fetch(`/api/ruflo/sessions/${encodeURIComponent(sessionId)}/events`, {
           credentials: 'include',
           headers: lastEventId ? { 'Last-Event-ID': lastEventId } : undefined,
           signal: controller.signal,
         });
         if (response.status === 401 || response.status === 403 || response.status === 404) {
           setRufloConnection('unauthorized');
           return;
         }
         if (!response.ok || !response.body) throw new Error('The Ruflo live stream is unavailable.');
         attempt = 0;
         setRufloConnection('live');
         const reader = response.body.getReader();
         const decoder = new TextDecoder();
         let buffer = '';
         while (!cancelled) {
           const chunk = await reader.read();
           if (chunk.done) break;
           buffer += decoder.decode(chunk.value, { stream: true });
           const blocks = buffer.split(/\r?\n\r?\n/);
           buffer = blocks.pop() ?? '';
           blocks.forEach(parseBlock);
         }
         if (buffer.trim()) parseBlock(buffer);
       } catch (error) {
         if (cancelled || (error instanceof DOMException && error.name === 'AbortError')) return;
          reportBrowserError(error, {
            source: 'Ruflo SSE connection',
            http: {
              method: 'GET',
              url: `/api/ruflo/sessions/${encodeURIComponent(sessionId)}/events`,
            },
          });
       }
       if (!cancelled && !terminal) {
         const delay = Math.min(10_000, 1_000 * (2 ** Math.min(attempt, 3)));
         attempt += 1;
         reconnectTimer = window.setTimeout(() => void connect(), delay);
       }
     };
     void connect();
     return () => {
       cancelled = true;
       controller?.abort();
       if (reconnectTimer) window.clearTimeout(reconnectTimer);
     };
   }, [rufloSession?.id]);

  useEffect(() => { if (repository) safeStorage.set(repositoryKey, JSON.stringify(repository)); else safeStorage.remove(repositoryKey); }, [repository, repositoryKey]);
  useEffect(() => { if (previewProposalId) safeStorage.set(previewProposalKey, previewProposalId); else safeStorage.remove(previewProposalKey); }, [previewProposalId, previewProposalKey]);
   useEffect(() => {
     let cancelled = false;
     const loadHistory = async () => {
       try {
         let loaded = (await apiJson<{ conversations: Conversation[] }>(`/api/chat/conversations${projectQuery}`)).conversations;
         const local = readConversations(conversationsKey);
         const known = new Set(loaded.map((conversation) => conversation.id));
         const localOnly = local.filter((conversation) => !known.has(conversation.id));
         for (const conversation of localOnly) {
           await apiJson('/api/chat/conversations', {
             method: 'POST',
             headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ id: conversation.id, title: conversation.title, modelId: conversation.modelId, projectId }),
           });
           for (const message of conversation.messages) {
              await apiJson(`/api/chat/conversations/${encodeURIComponent(conversation.id)}/messages${projectQuery}`, {
               method: 'POST',
               headers: { 'Content-Type': 'application/json' },
               body: JSON.stringify({
                 id: message.id,
                 role: message.role,
                 content: message.content,
                 error: message.error,
                  repositoryContext: message.repositoryContext,
                  projectId,
               }),
             });
           }
         }
         if (localOnly.length) {
            loaded = (await apiJson<{ conversations: Conversation[] }>(`/api/chat/conversations${projectQuery}`)).conversations;
         }
         if (cancelled) return;
         serverConversationIdsRef.current = new Set(loaded.map((conversation) => conversation.id));
         setConversations(loaded);
         setActiveId(loaded[0]?.id ?? '');
         safeStorage.set(conversationsKey, JSON.stringify(loaded));
       } catch (error) {
         if (!cancelled) {
           setToast(error instanceof Error ? `Conversation history could not be loaded: ${error.message}` : 'Conversation history could not be loaded.');
           const local = readConversations(conversationsKey);
           setConversations(local);
           setActiveId(local[0]?.id ?? '');
         }
       } finally {
         if (!cancelled) setHistoryReady(true);
       }
     };
     void loadHistory();
     return () => { cancelled = true; };
    }, [conversationsKey, projectId]);
   useEffect(() => {
     if (!historyReady) return;
     safeStorage.set(conversationsKey, JSON.stringify(conversations));
   }, [conversations, conversationsKey, historyReady]);
  useEffect(() => {
    if (!active) return;
    setSelectedModelId(active.modelId);
    requestAnimationFrame(() => { if (stickToBottom.current && scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight; });
  }, [activeId]);
  const filteredConversations = useMemo(() => conversations.filter((item) => item.title.toLowerCase().includes(search.toLowerCase())), [conversations, search]);
  const notify = (message: string) => { setToast(message); window.setTimeout(() => setToast(''), 2600); };
   const ensureConversationPersisted = (conversation: Conversation): Promise<void> => {
     if (serverConversationIdsRef.current.has(conversation.id)) return Promise.resolve();
     const existing = pendingConversationWritesRef.current.get(conversation.id);
     if (existing) return existing;
     const pending = apiJson('/api/chat/conversations', {
       method: 'POST',
       headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: conversation.id, title: conversation.title, modelId: conversation.modelId, projectId }),
     }).then(() => {
       serverConversationIdsRef.current.add(conversation.id);
     }).finally(() => {
       pendingConversationWritesRef.current.delete(conversation.id);
     });
     pendingConversationWritesRef.current.set(conversation.id, pending);
     return pending;
   };
   const persistMessage = async (conversationId: string, message: ChatMessage) => {
      await apiJson(`/api/chat/conversations/${encodeURIComponent(conversationId)}/messages${projectQuery}`, {
       method: 'POST',
       headers: { 'Content-Type': 'application/json' },
       body: JSON.stringify({
         id: message.id,
         role: message.role,
         content: message.content,
         error: message.error,
          repositoryContext: message.repositoryContext,
          projectId,
       }),
     });
   };
  const updateActive = (fn: (conversation: Conversation) => Conversation) => setConversations((current) => current.map((item) => item.id === activeId ? fn(item) : item));
  const recordAppliedEvent = (result: ChangeExecutionResult) => {
    updateActive((item) => ({
      ...item,
      updatedAt: Date.now(),
      messages: [...item.messages, {
        id: `execution-${Date.now()}`,
        role: 'assistant',
        content: `Applied approved changes to ${result.files.length} ${result.files.length === 1 ? 'file' : 'files'}.\n\nChanges applied locally. Nothing has been committed or pushed.`,
        createdAt: Date.now(),
      }],
    }));
  };
  const recordCommittedEvent = (result: CommitResult) => {
    updateActive((item) => ({
      ...item,
      updatedAt: Date.now(),
      messages: [...item.messages, { id: `commit-${Date.now()}`, role: 'assistant', content: `Committed approved changes to ${result.repository.owner}/${result.repository.name}.`, createdAt: Date.now() }],
    }));
  };
  const recordPushedEvent = (result: PushResult) => {
    updateActive((item) => ({
      ...item,
      updatedAt: Date.now(),
      messages: [...item.messages, { id: `push-${Date.now()}`, role: 'assistant', content: `Pushed commit "${result.shortSha}" to "${result.branch}".`, createdAt: Date.now() }],
    }));
  };
   const newChat = () => {
    if (composerMode === 'eren') {
      const convId = `eren-conv-${Date.now()}`;
      setErenConversationId(convId);
      setErenSessionId('');
      setErenTask('');
      setErenOptimisticPrompt(null);
      setErenStatus(null);
      setActiveId(convId);
      setDraft('');
      setSidebarOpen(false);
      return;
    }
    const next = starterConversation();
    setConversations((current) => [next, ...current]); setActiveId(next.id); setSelectedModelId(next.modelId); setDraft(''); setSidebarOpen(false);
     void ensureConversationPersisted(next).catch((error) => notify(error instanceof Error ? error.message : 'Could not save the new conversation.'));
  };
  const selectConversation = (id: string) => {
    setActiveId(id);
    setSidebarOpen(false);
    const conv = conversations.find((c) => c.id === id);
    if (conv?.mode === 'eren') {
      setComposerMode('eren');
      setErenConversationId(conv.id);
      setErenSessionId('');
      setErenTask('');
      setErenOptimisticPrompt(null);
    }
  };
   const deleteConversation = (id: string) => {
     setConversations((current) => { const next = current.filter((item) => item.id !== id); if (id === activeId) { setActiveId(next[0]?.id ?? ''); if (!next.length) setSelectedModelId(fallbackModels[0].id); } return next; });
      void apiJson(`/api/chat/conversations/${encodeURIComponent(id)}${projectQuery}`, { method: 'DELETE' }).catch((error) => notify(error instanceof Error ? error.message : 'Conversation could not be deleted.'));
  };
  const persistModelPreference = async (next: {
    selectedModelId: string;
    allowModelFallback: boolean;
    preferredProviderFilter: string;
    preferredCapabilities: string[];
  }) => {
    try {
      await apiJson<UserModelPreferenceResponse>('/api/settings/model-preference', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(next),
      });
    } catch {
      // Keep local UI responsive even if preference write fails transiently
    }
  };
  const changeModel = (modelId: string) => {
    setSelectedModelId(modelId);
    if (active) updateActive((item) => ({ ...item, modelId }));
    setModelOpen(false);
    void persistModelPreference({
      selectedModelId: modelId,
      allowModelFallback,
      preferredProviderFilter: modelProviderFilter,
      preferredCapabilities: modelCapabilityFilters,
    });
  };
  const toggleAllowModelFallback = () => {
    const nextFallback = !allowModelFallback;
    setAllowModelFallback(nextFallback);
    void persistModelPreference({
      selectedModelId: selectedModel.id,
      allowModelFallback: nextFallback,
      preferredProviderFilter: modelProviderFilter,
      preferredCapabilities: modelCapabilityFilters,
    });
  };
  const selectProviderFilter = (provider: string) => {
    setModelProviderFilter(provider);
    void persistModelPreference({
      selectedModelId: selectedModel.id,
      allowModelFallback,
      preferredProviderFilter: provider,
      preferredCapabilities: modelCapabilityFilters,
    });
  };
  const toggleCapabilityFilter = (cap: string) => {
    const next = modelCapabilityFilters.includes(cap)
      ? modelCapabilityFilters.filter((c) => c !== cap)
      : [...modelCapabilityFilters, cap];
    setModelCapabilityFilters(next);
    void persistModelPreference({
      selectedModelId: selectedModel.id,
      allowModelFallback,
      preferredProviderFilter: modelProviderFilter,
      preferredCapabilities: next,
    });
  };
  const probeCatalogOrModel = async (targetModelId?: string) => {
    const probeKey = targetModelId ?? '__all__';
    setProbingModelId(probeKey);
    try {
      const res = await apiJson<{ ok: boolean; detail: string; availability: string }>(
        '/api/ai/models/probe',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...(targetModelId ? { modelId: targetModelId } : {}),
            livePing: true,
          }),
        },
      );
      await Promise.all([refetchModels(), refetchCatalogHealth(), refetchVaultProviders()]);
      notify(res.detail);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Model availability probe failed.');
    } finally {
      setProbingModelId(null);
    }
  };
  const refreshGatewayCatalogs = async () => {
    try {
      await refreshGatewayModelsMutation.mutateAsync();
      await Promise.all([refetchModels(), refetchGatewayStatuses(), refetchVaultProviders(), refetchCatalogHealth()]);
      notify('Provider and gateway model catalogs refreshed.');
    } catch {
      notify('Could not refresh the model catalogs. Check the server-side configuration and gateway status.');
    }
  };
  const clearTransientExecutionState = () => {
    executionEpochRef.current += 1;
    setProposal(null);
    setAgentSession(null);
    setRufloSession(null);
    setRufloProposal(null);
    setAntigravitySessionId('');
    setAntigravityTask('');
    setAntigravityProposal(null);
    setErenSessionId('');
    setErenTask('');
    setErenStatus(null);
    setIsProposing(false);
    setIsStartingRuflo(false);
    setIsStartingAntigravity(false);
    setIsStartingEren(false);
  };
  const selectProject = (nextProjectId: string) => {
    setProjectId(nextProjectId);
    setActiveId('');
    clearTransientExecutionState();
  };
  const selectComposerMode = (nextMode: ComposerMode) => {
    if (nextMode === 'agent' || nextMode === 'independent-agent') {
      notify('Incomplete agent — maybe available in the future.');
      setComposerMenuOpen(false);
      return;
    }
    setComposerMode(nextMode);
    setComposerMenuOpen(false);
    if (nextMode !== composerMode) clearTransientExecutionState();
  };
  const modeDescription = composerMode === 'ruflo'
    ? 'Bounded inspection · proposal boundary only'
    : composerMode === 'agent'
      ? 'Incomplete agent — maybe available in the future'
      : composerMode === 'antigravity'
        ? 'Project-aware read and proposal mode'
        : composerMode === 'eren'
          ? 'Eren: unified AI agent for coding, visual browser, PWA & workflows'
        : composerMode === 'independent-agent'
          ? 'Incomplete agent — maybe available in the future'
      : 'Conversation and technical reasoning';

  const startErenTurn = async (text: string, options?: { alreadyLocked?: boolean }) => {
    if (!selectedModel || !text.trim()) {
      if (options?.alreadyLocked) {
        erenSendInFlightRef.current = false;
        erenClientRequestIdRef.current = null;
      }
      return;
    }
    if (!options?.alreadyLocked && (erenSendInFlightRef.current || isStartingEren)) return;
    erenSendInFlightRef.current = true;
    const executionEpoch = executionEpochRef.current;
    setProposalRequest(text);
    setErenTask(text);
    setErenOptimisticPrompt({ task: text, timestamp: new Date().toISOString() });
    setErenSessionId('');
    setErenStatus('running');
    setIsStartingEren(true);
    const targetConvId = erenConversationId || (active?.mode === 'eren' ? active.id : undefined);
    const clientRequestId =
      erenClientRequestIdRef.current ?? createClientRequestId();
    erenClientRequestIdRef.current = clientRequestId;

    const erenModelId =
      selectedModel.id.trim() ||
      models.find((model) => model.id === 'gemini-3.5-flash-lite')?.id ||
      'gemini-3.5-flash-lite';

    try {
      const next = await apiJson<{
        sessionId: string;
        conversationId: string;
        status: string;
        deduplicated?: boolean;
        replayed?: boolean;
        clientRequestId?: string;
      }>('/api/eren/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          task: text,
          projectId,
          model: erenModelId,
          selectedModelId: selectedModel.id,
          allowModelFallback,
          clientRequestId,
          sourceSurface: 'website',
          ...(targetConvId ? { conversationId: targetConvId } : {}),
        }),
      });
      void loadSyncedTasks();
      if (!next.sessionId) throw new Error('Eren did not return a session.');
      if (executionEpoch !== executionEpochRef.current) return;
      setErenSessionId(next.sessionId);
      if (next.conversationId) {
        setErenConversationId(next.conversationId);
        setActiveId(next.conversationId);
        setConversations((current) => {
          const exists = current.some((c) => c.id === next.conversationId);
          if (exists) {
            return current.map((c) =>
              c.id === next.conversationId
                ? { ...c, updatedAt: Date.now() }
                : c,
            );
          }
          return [
            {
              id: next.conversationId,
              title: text.slice(0, 100),
              modelId: erenModelId,
              mode: 'eren',
              messages: [],
              updatedAt: Date.now(),
              projectId,
            },
            ...current,
          ];
        });
      }
    } catch (error) {
      if (executionEpoch === executionEpochRef.current) {
        notify(error instanceof Error ? error.message : 'Could not start Eren.');
        setErenTask('');
        setErenStatus(null);
        setErenOptimisticPrompt(null);
      }
    } finally {
      erenSendInFlightRef.current = false;
      erenClientRequestIdRef.current = null;
      if (executionEpoch === executionEpochRef.current) setIsStartingEren(false);
    }
  };

   const handleSend = async (event?: FormEvent) => {
    event?.preventDefault();
    if (composerMode === 'agent' || composerMode === 'independent-agent') {
      notify('Incomplete agent — maybe available in the future.');
      return;
    }
    const rawDraft = draft.trim();
    if ((!rawDraft && !attachedPrompt) || !historyReady || isStreaming || isProposing || isStartingRuflo || isStartingAntigravity || isStartingEren || !selectedModel) return;
    if (composerMode === 'eren' && erenSendInFlightRef.current) return;

    const lockedErenSend = composerMode === 'eren';
    let handedOffToErenTurn = false;
    if (lockedErenSend) {
      erenSendInFlightRef.current = true;
      erenClientRequestIdRef.current = erenClientRequestIdRef.current ?? createClientRequestId();
    }

    try {
      const promptItem = attachedPrompt;
      const skillsToInject = [...selectedSkills];

      let baseTask = rawDraft;
      if (promptItem) {
        baseTask = rawDraft ? `${promptItem.content}\n\n[User Additional Instructions]:\n${rawDraft}` : promptItem.content;
      }

      let effectiveTask = baseTask;
      let injectedSkillNames: string[] = [];

      if (skillsToInject.length > 0) {
        try {
          const resolution = await apiJson<{ contextBlock: string; injectedSkills: string[]; missingDependencies: string[] }>(
            '/api/library/skills/resolve-context',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                skillIds: skillsToInject.map((s) => s.id),
                task: baseTask,
              }),
            }
          );
          if (resolution.contextBlock) {
            effectiveTask = `${resolution.contextBlock}\n\n${baseTask}`;
            injectedSkillNames = resolution.injectedSkills;
          }
        } catch (err) {
          console.warn('Could not resolve skills context:', err);
        }
      }

      if (promptItem) {
        void apiJson('/api/library/saved/recent', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ itemType: 'prompt', itemId: promptItem.id }),
        }).catch(() => {});
      }
      for (const skill of skillsToInject) {
        void apiJson('/api/library/saved/recent', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ itemType: 'skill', itemId: skill.id }),
        }).catch(() => {});
      }

      setAttachedPrompt(null);
      const text = effectiveTask;
      if (composerMode === 'eren') {
        setDraft('');
        collapseComposer();
        handedOffToErenTurn = true;
        await startErenTurn(text, { alreadyLocked: true });
        return;
      }
    if (composerMode === 'antigravity') {
      const executionEpoch = executionEpochRef.current;
      setProposalRequest(text);
      setDraft('');
      collapseComposer();
      setAntigravityTask(text);
      setAntigravitySessionId('');
      setAntigravityProposal(null);
      setIsStartingAntigravity(true);
      try {
        const next = await apiJson<{ sessionId: string; status: string }>('/api/ai/antigravity/interactions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ task: text, projectId }),
        });
        if (!next.sessionId) throw new Error('Antigravity did not return a session.');
        if (executionEpoch !== executionEpochRef.current) return;
        setAntigravitySessionId(next.sessionId);
      } catch (error) {
        if (executionEpoch === executionEpochRef.current) {
          notify(error instanceof Error ? error.message : 'Could not start Antigravity.');
          setAntigravityTask('');
        }
      } finally {
        if (executionEpoch === executionEpochRef.current) setIsStartingAntigravity(false);
      }
      return;
    }
    if (composerMode === 'ruflo') {
      const executionEpoch = executionEpochRef.current;
      setProposalRequest(text);
      setDraft('');
      collapseComposer();
      setRufloProposal(null);
      setIsStartingRuflo(true);
      try {
        const next = await apiJson<RufloClientSession>('/api/ruflo/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            task: text,
            model: selectedModel.id,
            repository: repository ?? undefined,
            projectId,
            selectedFiles: contextPaths,
          }),
        });
        if (executionEpoch !== executionEpochRef.current) return;
         setRufloSession(next);
      } catch (error) {
        if (executionEpoch === executionEpochRef.current) notify(error instanceof Error ? error.message : 'Could not start Ruflo Mode.');
      } finally {
        if (executionEpoch === executionEpochRef.current) setIsStartingRuflo(false);
      }
      return;
    }
    let conversation = active;
    if (!conversation) { conversation = starterConversation(); conversation.modelId = selectedModel.id; setConversations((current) => [conversation!, ...current]); setActiveId(conversation.id); }
    const displayContent = rawDraft ? (promptItem ? `[Prompt: ${promptItem.title}]\n\n${rawDraft}` : rawDraft) : (promptItem ? `[Prompt: ${promptItem.title}]\n\n${promptItem.content}` : text);
    const userMessage: ChatMessage = {
      id: `user-${Date.now()}`,
      role: 'user',
      content: displayContent,
      createdAt: Date.now(),
      attachedSkills: injectedSkillNames.length > 0 ? injectedSkillNames : undefined,
      attachedPromptTitle: promptItem?.title,
    };
    const assistantId = `assistant-${Date.now()}`;
    const assistantMessage: ChatMessage = { id: assistantId, role: 'assistant', content: '', createdAt: Date.now(), streaming: true };
    const conversationId = conversation.id;
     try {
       await ensureConversationPersisted(conversation);
       await persistMessage(conversationId, userMessage);
     } catch (error) {
       notify(error instanceof Error ? `Message could not be saved: ${error.message}` : 'Message could not be saved.');
       return;
     }
    setConversations((current) => current.map((item) => item.id === conversationId ? { ...item, title: item.title === 'New conversation' ? titleFromMessage(displayContent) : item.title, modelId: selectedModel.id, messages: [...item.messages, userMessage, assistantMessage], updatedAt: Date.now() } : item));
     if (conversation.title === 'New conversation') {
       void apiJson(`/api/chat/conversations/${encodeURIComponent(conversationId)}`, {
         method: 'PATCH',
         headers: { 'Content-Type': 'application/json' },
         body: JSON.stringify({ title: titleFromMessage(displayContent), modelId: selectedModel.id }),
       }).catch((error) => notify(error instanceof Error ? error.message : 'Conversation title could not be saved.'));
     }
    setDraft(''); collapseComposer(); setIsStreaming(true); stickToBottom.current = true;
    const controller = new AbortController(); abortRef.current = controller;
     let assistantContent = '';
     let assistantUsage: ContextUsage | undefined;
     let assistantPersisted = false;
    try {
       const response = await fetch('/api/ai/chat/stream', withSessionInit({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: selectedModel.id, projectId, messages: [...conversation.messages, userMessage].map((message) => ({ role: message.role, content: message.id === userMessage.id ? effectiveTask : message.content })), repositoryContext: repository ? { repository, paths: contextPaths } : undefined }), signal: controller.signal }));
      if (!response.ok || !response.body) { const body = await response.json().catch(() => null) as { error?: string } | null; throw new Error(body?.error ?? 'The provider is unavailable right now.'); }
      const reader = response.body.getReader(); const decoder = new TextDecoder(); let buffer = '';
      while (true) {
        const chunk = await reader.read(); if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        const events = buffer.split('\n\n'); buffer = events.pop() ?? '';
        for (const event of events) {
          const line = event.split('\n').find((entry) => entry.startsWith('data: ')); if (!line) continue;
          const data = line.slice(6); if (data === '[DONE]') continue;
           const parsed = JSON.parse(data) as { token?: string; error?: string; repositoryContext?: ContextUsage; repositoryContextUsed?: ContextUsage }; if (parsed.error) throw new Error(parsed.error);
            const usage = parsed.repositoryContext ?? parsed.repositoryContextUsed;
            if (usage) {
              assistantUsage = usage;
              setConversations((current) => current.map((item) => item.id === conversationId ? { ...item, messages: item.messages.map((message) => message.id === assistantId ? { ...message, repositoryContext: usage } : message) } : item));
            }
           if (parsed.token) {
             assistantContent += parsed.token;
             setConversations((current) => current.map((item) => item.id === conversationId ? { ...item, messages: item.messages.map((message) => message.id === assistantId ? { ...message, content: message.content + parsed.token } : message) } : item));
           }
          if (stickToBottom.current && scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
        }
      }
       const completedContent = assistantContent || 'The provider returned an empty response.';
       const completedAssistant: ChatMessage = { ...assistantMessage, content: completedContent, streaming: false, repositoryContext: assistantUsage };
       setConversations((current) => current.map((item) => item.id === conversationId ? { ...item, messages: item.messages.map((message) => message.id === assistantId ? completedAssistant : message) } : item));
       await persistMessage(conversationId, completedAssistant);
       assistantPersisted = true;
    } catch (error) {
       const message = error instanceof DOMException && error.name === 'AbortError' ? 'Generation stopped.' : friendlyError(error instanceof Error ? error.message : 'The network connection failed.');
       const failedAssistant: ChatMessage = { ...assistantMessage, content: message, error: true, streaming: false, repositoryContext: assistantUsage };
       setConversations((current) => current.map((item) => item.id === conversationId ? { ...item, messages: item.messages.map((entry) => entry.id === assistantId ? failedAssistant : entry) } : item));
       if (!assistantPersisted) {
         try { await persistMessage(conversationId, failedAssistant); }
         catch (persistError) { notify(persistError instanceof Error ? `Response could not be saved: ${persistError.message}` : 'Response could not be saved.'); }
       }
    } finally { setIsStreaming(false); abortRef.current = null; }
    } finally {
      if (lockedErenSend && !handedOffToErenTurn) {
        erenSendInFlightRef.current = false;
        erenClientRequestIdRef.current = null;
      }
    }
  };
  const retry = (message: ChatMessage) => {
    const previous = active?.messages[active.messages.findIndex((item) => item.id === message.id) - 1];
    if (previous?.role === 'user') { setDraft(previous.content); window.setTimeout(() => void handleSend(), 0); }
  };
  const onComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const native = event.nativeEvent as globalThis.KeyboardEvent;
    if (
      native.isComposing ||
      isComposingRef.current ||
      event.keyCode === 229 ||
      native.keyCode === 229
    ) {
      return;
    }
    if (event.key === 'Escape' && !composerMenuOpen && !modelOpen) {
      event.preventDefault();
      collapseComposer();
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void handleSend();
    }
  };
  const onScroll = () => { if (!scrollRef.current) return; const distance = scrollRef.current.scrollHeight - scrollRef.current.scrollTop - scrollRef.current.clientHeight; stickToBottom.current = distance < 120; };
  const chatNarrative: NarrativeRunData | undefined = active?.messages.length ? {
    id: active.id,
    project: activeProject?.name ?? 'Default project',
    mode: 'Chat',
    title: active.title,
    status: active.messages.some((message) => message.streaming) ? 'running' : active.messages.at(-1)?.error ? 'failed' : 'completed',
    started: selectedModel.displayName,
    items: active.messages.flatMap((message): NarrativeItem[] => {
      const bubble: NarrativeItem = {
        kind: 'custom',
        id: message.id,
        content: <MessageBubble key={message.id} message={message} onRetry={() => retry(message)} onEdit={(text) => { setDraft(text); expandComposer(true); }} userEmail={user.email} />,
      };
      const usage = message.role === 'assistant' ? message.repositoryContext : undefined;
      if (!usage) return [bubble];
      const sourcePaths = usage.sources.length ? usage.sources.map((source) => source.path) : usage.paths;
      if (!sourcePaths.length) return [bubble];
      const sourceSummary = `${sourcePaths.length} bounded source${sourcePaths.length === 1 ? '' : 's'} attached to this answer.`;
      return [bubble, {
        kind: 'actions',
        id: `${message.id}-repository-evidence`,
        label: 'Read-only repository evidence',
        note: sourceSummary,
        calls: [{
          id: `${message.id}-repository-context`,
          tool: 'repository_context',
          label: 'Repository context lookup',
          status: 'success',
          summary: sourceSummary,
          args: { paths: sourcePaths },
          result: sourcePaths.join('\n'),
        }],
      }];
    }),
    stages: [],
  } : undefined;
  const agentProposalReview = proposal && <ChangeProposalReview
    proposal={proposal}
    onCancel={() => { setProposal(null); setAgentSession(null); }}
    onRegenerate={() => { setProposal(null); setAgentSession(null); setDraft(proposalRequest); }}
    onApplied={(result) => { recordAppliedEvent(result); setPreviewProposalId(result.proposalId); }}
    onValidationFailed={(result) => {
      const validation = (result as ChangeExecutionResult & { validation?: { checks?: Array<{ details: string }>; summary?: string } }).validation;
      const details = validation?.checks?.map((check) => check.details).join(' ') || validation?.summary || result.message;
      setProposal(null);
      setAgentSession(null);
      setIsProposing(true);
      void apiJson<{ proposal: ChangeProposal; session: RuntimeSession }>(
        `/api/workspace/${encodeURIComponent(projectId)}/proposal`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ request: proposalRequest, model: selectedModel.id, paths: contextPaths, previousErrors: [details], projectId }) },
      ).then((next) => { setProposal(next.proposal); setAgentSession(next.session); notify('Validation failed. A new fix proposal is ready for approval.'); }).catch((error) => notify(error instanceof Error ? error.message : 'The fix proposal could not be generated.')).finally(() => setIsProposing(false));
    }}
    onCommitted={(result) => recordCommittedEvent(result)}
    onPushed={(result) => recordPushedEvent(result)}
  />;
  const rufloProposalReview = rufloProposal && <ChangeProposalReview
    key={rufloProposal.proposalId}
    proposal={rufloProposal}
    executeEndpoint={rufloSession ? `/api/ruflo/sessions/${encodeURIComponent(rufloSession.id)}/execute` : undefined}
    gitEndpoints={rufloSession ? {
      commitReview: `/api/ruflo/sessions/${encodeURIComponent(rufloSession.id)}/git/commit-review`,
      commit: `/api/ruflo/sessions/${encodeURIComponent(rufloSession.id)}/git/commit`,
      pushReview: `/api/ruflo/sessions/${encodeURIComponent(rufloSession.id)}/git/push-review`,
      push: `/api/ruflo/sessions/${encodeURIComponent(rufloSession.id)}/git/push`,
    } : undefined}
    codeApprovalLabel="Approve code changes"
    onCancel={() => { setRufloProposal(null); setRufloSession(null); }}
    onRegenerate={() => { const task = rufloSession?.task ?? ''; setRufloProposal(null); setRufloSession(null); if (task) setDraft(task); }}
    onWorkflowStart={() => setRufloSession((current) => current ? { ...current, status: 'running', phase: 'reviewing', workflowMessage: 'Reviewer is checking the approved change.' } : current)}
    onWorkflowResult={(result) => {
      const workflow = result.workflow;
      setRufloSession((current) => current ? {
        ...current,
        status: workflow.phase === 'completed' ? 'completed' : workflow.phase === 'failed' ? 'failed' : 'waiting',
        phase: workflow.phase,
        recoveryAttempts: workflow.recoveryAttempts,
        maxRecoveryAttempts: workflow.maxRecoveryAttempts,
        validation: workflow.validation,
        workflowMessage: workflow.message,
        proposal: workflow.proposal ?? current.proposal,
        error: workflow.phase === 'failed' ? { code: 'workflow_failed', message: workflow.message } : undefined,
      } : current);
      if (workflow.proposal) setRufloProposal(workflow.proposal);
      if (workflow.phase === 'completed') {
        setPreviewProposalId(result.proposalId);
        notify('Ruflo completed after reviewer and validator approval.');
      } else if (workflow.phase === 'waiting_approval') notify('Validation failed safely. A bounded fix proposal is waiting for approval.');
      else notify(workflow.message);
    }}
  />;
  const antigravityProposalReview = antigravityProposal && <ChangeProposalReview
    key={antigravityProposal.proposalId}
    proposal={antigravityProposal}
    codeApprovalLabel="Approve & Apply"
    onCancel={() => setAntigravityProposal(null)}
    onRegenerate={() => { setAntigravityProposal(null); setDraft(antigravityTask); }}
    onApplied={(result) => { recordAppliedEvent(result); notify(`Antigravity applied ${result.files.length} approved ${result.files.length === 1 ? 'file' : 'files'}.`); }}
  />;

  if (composerMode === 'independent-agent') {
    return <main className="auth-shell">
      <section className="auth-card">
        <div className="auth-brand"><ProductBrand expanded iconSize={17} /></div>
        <div className="auth-heading">
          <span className="repo-kicker"><AppIcon name="states.warning" size={12} /> Agent Mode Unavailable</span>
          <h1>Incomplete agent</h1>
          <p>Incomplete agent — maybe available in the future.</p>
        </div>
        <button type="button" className="auth-submit" onClick={() => selectComposerMode('eren')}>
          <AppIcon name="chrome.back" size={15} /> Return to Eren
        </button>
      </section>
    </main>;
  }

  return <div
    ref={chatAppRef}
    className={`chat-app ${composerMode === 'eren' && erenPreviewOpen ? 'has-eren-preview' : ''}`}
    style={composerMode === 'eren' && erenPreviewOpen ? ({ '--eren-preview-width': `${erenPreviewSplitPct}%` } as React.CSSProperties) : undefined}
  >
    <aside className={`conversation-sidebar ${sidebarOpen ? 'is-open' : ''}`}>
       <div className="sidebar-brand"><ProductBrand expanded /><button className="icon-button mobile-close" onClick={() => setSidebarOpen(false)} aria-label="Close conversation history"><AppIcon name="chrome.close" size={17} /></button></div>
       <div className="project-switcher"><select aria-label="Switch project" value={projectId} onChange={(event) => selectProject(event.target.value)}><option value="default">Default project</option>{projects.filter((item) => item.projectId !== 'default').map((item) => <option value={item.projectId} key={item.projectId}>{item.name}</option>)}</select><button type="button" onClick={() => void createProject()} aria-label="Create project"><AppIcon name="chrome.plus" size={14} /></button>{activeProject?.role === 'owner' && activeProject.projectId !== 'default' && <button type="button" onClick={() => void renameProject()} aria-label="Rename project"><AppIcon name="chrome.edit" size={14} /></button>}</div>
      <button className="new-chat-button" onClick={newChat}><AppIcon name="chrome.plus" size={17} /> New chat <span>⌘ K</span></button>
      <label className="conversation-search"><AppIcon name="chrome.search" size={15} /><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search conversations" aria-label="Search conversations" /></label>
      <div className="history-label">Recent conversations</div>
      <div className="history-list">{filteredConversations.length ? filteredConversations.map((conversation) => <div className={`history-item ${conversation.id === activeId ? 'active' : ''}`} key={conversation.id}>
        {editingId === conversation.id ? <input autoFocus defaultValue={conversation.title} onBlur={(event) => { const value = event.target.value.trim(); if (value) setConversations((current) => current.map((item) => item.id === conversation.id ? { ...item, title: value } : item)); setEditingId(''); }} onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur(); }} /> : <button className="history-main" onClick={() => selectConversation(conversation.id)}><span>{conversation.title}</span><small>{conversation.messages.length ? `${conversation.messages.length} messages` : 'Empty chat'}</small></button>}
        <div className="history-actions"><button onClick={() => { setEditingId(conversation.id); }} aria-label={`Rename ${conversation.title}`}><AppIcon name="chrome.edit" size={13} /></button><button onClick={() => deleteConversation(conversation.id)} aria-label={`Delete ${conversation.title}`}><AppIcon name="chrome.trash" size={13} /></button></div>
      </div>) : <div className="history-empty">{search ? 'No matching chats' : 'Your conversations will appear here.'}</div>}</div>
       <div className="sidebar-bottom">
        <div className="sidebar-workspace-tools">
          {repository && <button className="context-indicator" onClick={() => setRepositoryOpen(true)}><span className="status-dot" /> {repository.owner}/{repository.name}{contextPaths.length ? ` · ${contextPaths.length} files` : ''}</button>}
          {previewProposalId && <Link className="preview-toggle" href={`/preview/${encodeURIComponent(previewProposalId)}`}><AppIcon name="chrome.eye" size={14} /> Preview</Link>}
          <Link className="repo-toggle" href={`/visual-foundry?projectId=${encodeURIComponent(projectId)}`} data-testid="link-sidebar-visual-foundry"><AppIcon name="chrome.aperture" size={15} /> Visual Foundry{visualAttachments.length ? ` · ${visualAttachments.length}` : ''}</Link>
          <Link className="repo-toggle" href="/mobile-autonomy" data-testid="link-sidebar-mobile-autonomy"><AppIcon name="chrome.smartphone" size={15} /> Mobile Autonomy{syncedNeedsActionCount > 0 ? ` · ${syncedNeedsActionCount} action` : syncedActiveCount > 0 ? ` · ${syncedActiveCount}` : ''}</Link>
          <Link className="repo-toggle" href={`/memory?projectId=${encodeURIComponent(projectId)}`} data-testid="link-sidebar-memory"><AppIcon name="tools.thinking" size={15} /> Memory &amp; Intelligence</Link>
          <Link className="repo-toggle" href="/mcp-store" data-testid="link-sidebar-mcp-store"><AppIcon name="chrome.plug" size={15} /> MCP Marketplace</Link>
          <button className="resource-toggle" onClick={() => setResourceOpen((open) => !open)} aria-label="Toggle resource status"><AppIcon name="chrome.activity" size={15} /> Resources</button>
          <button className="repo-toggle" onClick={() => setRepositoryOpen((open) => !open)} aria-label="Toggle repository explorer"><AppIcon name="chrome.branch" size={15} /> Repository</button>
        </div>
        <button type="button" className="clear-history" onClick={() => setWorkspaceDialog({ kind: 'clear-history' })}><AppIcon name="chrome.trash" size={15} /> Clear history</button>
        <div className="sidebar-account" ref={accountMenuRef}>
          <button
            type="button"
            className="sidebar-account-trigger"
            onClick={() => setAccountMenuOpen((open) => !open)}
            aria-haspopup="menu"
            aria-expanded={accountMenuOpen}
            aria-label="User menu"
            data-testid="button-user-menu"
          >
            <div className="account-avatar">{user.email.slice(0, 2).toUpperCase()}</div>
            <div className="sidebar-account-meta">
              <strong>{user.email}</strong>
              <small>Private workspace</small>
            </div>
          </button>
          <button className="account-menu-button" onClick={() => setSettingsOpen(true)} aria-label="Open settings"><AppIcon name="chrome.settings" size={15} /></button>
          <button className="account-menu-button" onClick={() => void apiJson('/api/auth/logout', { method: 'POST' }).then(onLogout)} aria-label="Sign out"><AppIcon name="chrome.logout" size={15} /></button>
          {accountMenuOpen && (
            <div className="sidebar-account-menu" role="menu" aria-label="Account menu" data-testid="menu-user-account">
              <Link
                href="/settings/api-keys"
                className="sidebar-account-menu-item"
                role="menuitem"
                data-testid="menuitem-user-api-keys"
                onClick={() => {
                  setAccountMenuOpen(false);
                  setSidebarOpen(false);
                }}
              >
                <AppIcon name="chrome.key" size={14} />
                <span>AI keys</span>
              </Link>
              <button
                type="button"
                className="sidebar-account-menu-item"
                role="menuitem"
                onClick={() => {
                  setAccountMenuOpen(false);
                  setSettingsOpen(true);
                }}
              >
                <AppIcon name="chrome.settings" size={14} />
                <span>Control Center</span>
              </button>
              <button
                type="button"
                className="sidebar-account-menu-item is-danger"
                role="menuitem"
                onClick={() => {
                  setAccountMenuOpen(false);
                  void apiJson('/api/auth/logout', { method: 'POST' }).then(onLogout);
                }}
              >
                <AppIcon name="chrome.logout" size={14} />
                <span>Sign out</span>
              </button>
            </div>
          )}
        </div>
       </div>
    </aside>
    {sidebarOpen && <button className="drawer-overlay" onClick={() => setSidebarOpen(false)} aria-label="Close sidebar" />}
     <main className="chat-main">
          <header className="chat-header">
            <div className="header-title">
              <button className="icon-button menu-button" onClick={() => setSidebarOpen(true)} aria-label="Back to conversations"><AppIcon name="chrome.back" size={18} /></button>
              <strong className="header-mode-name">{composerMode === 'ruflo' ? 'Ruflo Mode' : composerMode === 'agent' ? 'Normal Agent' : composerMode === 'antigravity' ? 'Antigravity' : composerMode === 'eren' ? 'Eren' : 'Chat'}</strong>
              {composerMode === 'eren' && erenStatus && (
                <span className={`eren-header-status status-${erenStatus}`} data-testid="status-eren-header">
                  {erenStatus === 'running'
                    ? 'Running'
                    : erenStatus === 'waiting_for_user'
                      ? 'Waiting'
                      : erenStatus === 'paused'
                        ? 'Paused'
                        : erenStatus === 'completed'
                          ? 'Ready'
                          : erenStatus === 'failed'
                            ? 'Stopped'
                            : 'Cancelled'}
                </span>
              )}
            </div>
            <div className="header-actions">
              {composerMode === 'eren' && (
                <button
                  type="button"
                  className={`preview-toggle ${erenPreviewOpen ? 'active' : ''}`}
                  onClick={() => {
                    if (erenPreviewOpen) {
                      setErenPreviewOpen(false);
                      setErenPreviewDismissed(true);
                    } else {
                      setErenPreviewDismissed(false);
                      setErenPreviewOpen(true);
                    }
                  }}
                  aria-pressed={erenPreviewOpen}
                  data-testid="button-toggle-eren-preview"
                >
                  <AppIcon name="chrome.eye" size={14} />
                  <span>{erenPreviewOpen ? 'Hide preview' : 'Live preview'}</span>
                </button>
              )}
              <button
                type="button"
                className={`preview-toggle ${syncedTasksOpen ? 'active' : ''}`}
                onClick={() => setSyncedTasksOpen((open) => !open)}
                aria-pressed={syncedTasksOpen}
                data-testid="button-toggle-synced-tasks"
              >
                <AppIcon name="chrome.smartphone" size={14} />
                <span>
                  Synced Tasks
                  {syncedNeedsActionCount > 0
                    ? ` (${syncedNeedsActionCount} action)`
                    : syncedActiveCount > 0
                      ? ` (${syncedActiveCount})`
                      : ''}
                </span>
              </button>
              <ThemeToggle theme={theme} onToggle={onToggleTheme} />
            </div>
          </header>
        <div className="message-scroll" ref={scrollRef} onScroll={onScroll}>
       <div className="message-column">
         {!chatNarrative && !proposal && !rufloProposal && !antigravityProposal && !isProposing && !isStartingRuflo && !agentSession && !rufloSession && !antigravitySessionId && !isStartingAntigravity && !erenConversationId && !erenSessionId && !isStartingEren
           ? <EmptyState onPrompt={(prompt) => setDraft(prompt)} />
           : <>
             {composerMode === 'chat' && !isProposing && chatNarrative && <NarrativeRun run={chatNarrative} />}
             {(isProposing || isStartingRuflo || isStartingAntigravity) && <NarrativeRun run={{
               id: `pending-${composerMode}`,
               project: activeProject?.name ?? 'Default project',
               mode: composerMode === 'ruflo' ? 'Ruflo' : composerMode === 'antigravity' ? 'Antigravity' : 'Normal Agent',
               title: proposalRequest || antigravityTask,
               started: selectedModel.displayName,
               status: 'running',
               items: [{ kind: 'user', id: `pending-${composerMode}-request`, text: proposalRequest || antigravityTask }],
               stages: [],
             }} />}
             {(erenConversationId || erenSessionId || isStartingEren) && (
               erenConversationId ? (
                 <ErenMultiTurnThread
                   conversationId={erenConversationId}
                   projectId={projectId}
                   authToken={getStoredSessionToken()}
                   activeSessionId={erenSessionId || null}
                   optimisticTurn={erenOptimisticPrompt}
                   onStatusChange={(nextStatus: any) => {
                     setErenStatus(nextStatus);
                     if (nextStatus !== 'running') {
                       setErenOptimisticPrompt(null);
                     }
                   }}
                   onChangedFiles={(files: ErenChangedFile[]) => setErenChangedFiles(files)}
                   onBrowserSessionDetected={(bsid: string) => {
                     setErenBrowserSessionId(bsid);
                     if (!erenPreviewDismissed) {
                       setErenPreviewDockTab('browser');
                       setErenPreviewOpen(true);
                     }
                   }}
                   onOpenBrowserControl={(bsid: string) => {
                     setErenBrowserSessionId(bsid);
                     setErenPreviewDismissed(false);
                     setErenPreviewDockTab('browser');
                     setErenPreviewOpen(true);
                   }}
                   onExecutionMetadata={(meta) => {
                     if (meta.unifiedEnvironment) setErenUnifiedEnv(meta.unifiedEnvironment);
                     if (meta.verificationStatus) setErenVerificationStatus(meta.verificationStatus);
                   }}
                   onOpenFile={(filePath: string) => {
                     if (isHtmlPreviewPath(filePath)) {
                       setErenPreviewDismissed(false);
                       setErenPreviewDockTab('app');
                       setErenPreviewTargetPath(filePath);
                       setErenPreviewOpen(true);
                       return;
                     }
                     setLocation(`/files?projectId=${encodeURIComponent(projectId)}&path=${encodeURIComponent(filePath)}&readonly=1`);
                   }}
                   onOpenPreview={(files: ErenChangedFile[]) => {
                     setErenChangedFiles(files);
                     setErenPreviewDismissed(false);
                     setErenPreviewDockTab('app');
                     const firstHtml = files.find((f) => isHtmlPreviewPath(f.path));
                     if (firstHtml) setErenPreviewTargetPath(firstHtml.path);
                     setErenPreviewOpen(true);
                   }}

                 />
               ) : (
                 <ErenPanel
                   sessionId={erenSessionId || null}
                   projectId={projectId}
                   authToken={getStoredSessionToken()}
                   activeTask={erenTask || proposalRequest}
                   onStatusChange={(nextStatus) => setErenStatus(nextStatus)}
                   onChangedFiles={(files) => setErenChangedFiles(files)}
                   onBrowserSessionDetected={(bsid) => {
                     setErenBrowserSessionId(bsid);
                     if (!erenPreviewDismissed) {
                       setErenPreviewDockTab('browser');
                       setErenPreviewOpen(true);
                     }
                   }}
                   onOpenBrowserControl={(bsid) => {
                     setErenBrowserSessionId(bsid);
                     setErenPreviewDismissed(false);
                     setErenPreviewDockTab('browser');
                     setErenPreviewOpen(true);
                   }}
                   onExecutionMetadata={(meta) => {
                     if (meta.unifiedEnvironment) setErenUnifiedEnv(meta.unifiedEnvironment);
                     if (meta.verificationStatus) setErenVerificationStatus(meta.verificationStatus);
                   }}
                   onOpenFile={(filePath: string) => {
                     if (isHtmlPreviewPath(filePath)) {
                       setErenPreviewDismissed(false);
                       setErenPreviewDockTab('app');
                       setErenPreviewTargetPath(filePath);
                       setErenPreviewOpen(true);
                       return;
                     }
                     setLocation(`/files?projectId=${encodeURIComponent(projectId)}&path=${encodeURIComponent(filePath)}&readonly=1`);
                   }}
                   onOpenPreview={(files: ErenChangedFile[]) => {
                     setErenChangedFiles(files);
                     setErenPreviewDismissed(false);
                     setErenPreviewDockTab('app');
                     const firstHtml = files.find((f) => isHtmlPreviewPath(f.path));
                     if (firstHtml) setErenPreviewTargetPath(firstHtml.path);
                     setErenPreviewOpen(true);
                   }}

                 />
               )
             )}
              {agentSession && <NormalAgentNarrative session={agentSession} model={selectedModel} onRetry={() => { void startNormalAgent(agentSession.task).catch((error) => notify(error instanceof Error ? error.message : 'Could not retry the Agent session.')); }}>{agentProposalReview}</NormalAgentNarrative>}
             {rufloSession && <RufloActivityPanel session={rufloSession} connection={rufloConnection} projectName={activeProject?.name ?? 'Default project'}>{rufloProposalReview}</RufloActivityPanel>}
             {antigravitySessionId && <AntigravityPanel sessionId={antigravitySessionId} task={antigravityTask} projectName={activeProject?.name ?? 'Default project'} onProposal={(next) => { setAntigravityProposal(next); notify(`Antigravity prepared proposal ${next.proposalId} for approval.`); }}>{antigravityProposalReview}</AntigravityPanel>}
             {proposal && !agentSession && agentProposalReview}
             {rufloProposal && !rufloSession && rufloProposalReview}
             {antigravityProposal && !antigravitySessionId && antigravityProposalReview}
           </>}
       </div>
       </div>
       <div className="composer-wrap">
         {contextPaths.length > 0 && <div className="context-chips" aria-label="Selected repository context">{contextPaths.map((path) => <button key={path} onClick={() => setContextPaths((current) => current.filter((item) => item !== path))}>@{path} <AppIcon name="chrome.close" size={11} /></button>)}</div>}
          {(attachedPrompt || selectedSkills.length > 0 || visualAttachments.length > 0) && (
            <div className="composer-attachments-row" aria-label="Active prompt, skills, and visual assets">
              {attachedPrompt && (
                <div className="composer-attachment-pill prompt-pill">
                  <AppIcon name="chrome.sparkles" size={12} />
                  <span className="attachment-title">Prompt: <strong>{attachedPrompt.title}</strong></span>
                  <button
                    type="button"
                    className="attachment-action-btn"
                    onClick={() => setEditingPrompt(attachedPrompt)}
                    title="Preview or edit prompt"
                  >
                    Preview / Edit
                  </button>
                  <button
                    type="button"
                    className="attachment-remove-btn"
                    onClick={() => setAttachedPrompt(null)}
                    aria-label="Remove prompt"
                  >
                    <AppIcon name="chrome.close" size={12} />
                  </button>
                </div>
              )}
              {selectedSkills.map((skill) => (
                <div key={skill.id} className="composer-attachment-pill skill-pill">
                  <AppIcon name="chrome.layers" size={12} />
                  <span className="attachment-title">Skill: <strong>{skill.name}</strong></span>
                  <button
                    type="button"
                    className="attachment-remove-btn"
                    onClick={() => setSelectedSkills((current) => current.filter((s) => s.id !== skill.id))}
                    aria-label={`Remove ${skill.name}`}
                  >
                    <AppIcon name="chrome.close" size={12} />
                  </button>
                </div>
              ))}
              {visualAttachments.map((att) => (
                <div key={att.id} className="composer-attachment-pill skill-pill" data-testid={`composer-visual-${att.asset_id}`}>
                  <AppIcon name="chrome.aperture" size={12} />
                  <span className="attachment-title">
                    Asset: <strong>{att.asset.title}</strong> · {att.asset.license_id}
                  </span>
                  <button
                    type="button"
                    className="attachment-remove-btn"
                    onClick={() => void detachVisualAttachment(att.id)}
                    aria-label={`Detach ${att.asset.title}`}
                  >
                    <AppIcon name="chrome.close" size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}
         <form
           ref={composerFormRef}
           className={`composer composer-glass-shell ${isComposerExpanded ? 'is-expanded' : 'is-collapsed'} ${(composerMenuOpen || modelOpen) ? 'has-open-menu' : ''}`}
           data-expanded={isComposerExpanded ? 'true' : 'false'}
           data-composer-appearance={composerAppearance}
           data-composer-glass-style={composerGlassStyle}
           onPointerMove={composerGlassPointer.onPointerMove}
           onPointerLeave={composerGlassPointer.onPointerLeave}
           onSubmit={handleSend}
           onClick={(event) => {
             if (isComposerExpanded) return;
             const target = event.target as HTMLElement | null;
             if (target?.closest('button')) return;
             expandComposer(true);
           }}
         >
           <ComposerGlassSurface
             ref={composerGlassPointer.hostRef}
             appearance={composerAppearance}
             glassStyle={composerGlassStyle}
           />
           <div className="composer-input-row">
             <button type="button" className="explore-trigger" onClick={() => setExploreOpen(true)} aria-haspopup="dialog" aria-expanded={exploreOpen} title="Explore workspace"><AppIcon name="chrome.compass" size={15} /><span>Explore</span></button>
             <textarea
               ref={composerTextareaRef}
               value={draft}
               onChange={(event) => setDraft(event.target.value)}
               onFocus={() => {
                 if (!isComposerExpanded) {
                   setIsComposerExpanded(true);
                 }
               }}
               onKeyDown={onComposerKeyDown}
               onCompositionStart={() => { isComposingRef.current = true; }}
               onCompositionEnd={() => { isComposingRef.current = false; }}
               placeholder={composerMode === 'ruflo' ? 'Describe what Ruflo should inspect…' : composerMode === 'antigravity' ? 'Give Antigravity a research or sandbox task…' : composerMode === 'eren' ? 'Tell Eren what to edit or build…' : repository ? 'Ask about this repository…' : 'Ask Cosmic Agent anything…'}
               rows={1}
               aria-label="Message Cosmic Agent"
             />
           </div>
           <div
             className={`composer-bottom-collapsible ${(composerMenuOverflowReady || composerMenuOpen || modelOpen) && isComposerExpanded ? 'allow-overflow' : ''}`}
             aria-hidden={!isComposerExpanded}
           >
             <div className="composer-bottom-inner">
               <div className="composer-bottom">
                 <div className="composer-meta">
                   <ComposerModePicker
                     mode={composerMode}
                     open={composerMenuOpen}
                     isRunning={
                       isStreaming ||
                       isProposing ||
                       isStartingRuflo ||
                       isStartingAntigravity ||
                       isStartingEren ||
                       (composerMode === 'agent' && agentSession?.status === 'running') ||
                       (composerMode === 'ruflo' && rufloSession?.status === 'running') ||
                       (composerMode === 'eren' && erenStatus === 'running')
                     }
                     onToggle={() => setComposerMenuOpen((open) => !open)}
                     onChange={selectComposerMode}
                   />
                   <div className="model-picker">
                     <button type="button" className="model-trigger" onClick={() => setModelOpen((open) => !open)} aria-haspopup="listbox" aria-expanded={modelOpen}><ProviderIcon provider={selectedModel.provider} modelId={selectedModel.id} size={14} colored /><span>{selectedModel.displayName}</span><AppIcon name="chrome.expand" size={14} /></button>
                     {modelOpen && <div className="model-menu" data-testid="eren-model-selector-menu">
                       <div className="model-menu-header">
                         <div className="model-menu-title-row">
                           <strong>Model Catalog ({filteredModels.length}/{models.length})</strong>
                           <div className="model-menu-actions">
                             <button
                               type="button"
                               role="switch"
                               aria-checked={allowModelFallback}
                               className={`model-fallback-toggle ${allowModelFallback ? 'active' : 'strict'}`}
                               onClick={toggleAllowModelFallback}
                               title={
                                 allowModelFallback
                                   ? 'Fallback routing allowed when model lacks required capability or hits quota'
                                   : 'Strict mode: never silently switch away from selected model'
                               }
                             >
                               {allowModelFallback ? 'Fallback: On' : 'Strict Model'}
                             </button>
                             <button
                               type="button"
                               className="model-probe-btn"
                               disabled={probingModelId === '__all__'}
                               onClick={() => void probeCatalogOrModel()}
                               title="Run live availability probe on configured providers"
                             >
                               {probingModelId === '__all__' ? 'Probing…' : 'Probe'}
                             </button>
                             <button
                               type="button"
                               className="model-probe-btn"
                               aria-label="Refresh model catalogs"
                               title="Refresh model catalogs"
                               disabled={refreshGatewayModelsMutation.isPending}
                               onClick={() => void refreshGatewayCatalogs()}
                             >
                               {refreshGatewayModelsMutation.isPending
                                 ? <AnimatedIcon name="chrome.refresh" state="running" mode="loop" size={12} />
                                 : <AppIcon name="chrome.refresh" size={12} />}
                             </button>
                           </div>
                         </div>
                         <input
                           type="search"
                           className="model-search-input"
                           value={modelSearch}
                           onChange={(e) => setModelSearch(e.target.value)}
                           placeholder={`Search ${models.length} verified models…`}
                           aria-label="Search verified models"
                         />
                         <div className="model-filter-row" role="group" aria-label="Filter by provider">
                           <button
                             type="button"
                             className={`model-filter-chip ${modelProviderFilter === 'all' ? 'active' : ''}`}
                             onClick={() => selectProviderFilter('all')}
                           >
                             All
                           </button>
                           {MODEL_PROVIDER_ORDER.map((providerKey) => {
                             const pHealth = catalogProviderHealthMap.get(providerKey);
                             const dotClass =
                               pHealth?.status === 'ready'
                                 ? 'ready'
                                 : pHealth?.status === 'cooldown' || pHealth?.status === 'unavailable'
                                   ? 'cooldown'
                                   : 'requires-key';
                             return (
                               <button
                                 type="button"
                                 key={providerKey}
                                 className={`model-filter-chip ${modelProviderFilter === providerKey ? 'active' : ''}`}
                                 onClick={() => selectProviderFilter(providerKey)}
                               >
                                 <span className={`model-health-dot ${dotClass}`} aria-hidden="true" />
                                 <span>{providerKey === 'nvidia' ? 'NIM' : providerKey === 'anthropic' ? 'Claude' : providerKey === 'openai' ? 'OpenAI' : providerKey === 'gemini' ? 'Gemini' : 'Groq'}</span>
                               </button>
                             );
                           })}
                         </div>
                         <div className="model-filter-row" role="group" aria-label="Filter by capability">
                           {([
                             ['fast', 'Fast'],
                             ['reasoning', 'Reasoning'],
                             ['coding', 'Coding'],
                             ['vision', 'Vision'],
                             ['multimodal', 'Multimodal'],
                           ] as const).map(([capKey, capLabel]) => (
                             <button
                               type="button"
                               key={capKey}
                               className={`model-filter-chip ${modelCapabilityFilters.includes(capKey) ? 'active' : ''}`}
                               onClick={() => toggleCapabilityFilter(capKey)}
                             >
                               {capLabel}
                             </button>
                           ))}
                         </div>
                       </div>

                       <div className="model-choice-list" role="listbox" aria-label="AI models">
                         {groupedModels.length === 0 && (
                           <div className="model-empty-filter">
                             No verified models match your current search or capability filters.
                           </div>
                         )}
                         {groupedModels.map((group) => {
                           const pSummary = group.catalogHealth;
                           const statusBadge = pSummary
                             ? pSummary.status === 'ready'
                               ? 'Ready'
                               : pSummary.status === 'cooldown'
                                 ? 'Cooldown'
                                 : pSummary.status === 'limited'
                                   ? 'Limited'
                                   : pSummary.status === 'requires_key'
                                     ? 'No key'
                                     : 'Unavailable'
                             : group.health
                               ? group.health.circuitState === 'open'
                                 ? 'Cooldown'
                                 : group.health.healthyKeyCount > 0 || group.health.hasPlatformKey
                                   ? 'Ready'
                                   : 'No key'
                               : null;
                           return (
                             <div key={group.provider} className="mb-1.5 last:mb-0">
                               <div className="flex items-center justify-between px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--muted)]">
                                 <span>{group.label} ({group.models.length})</span>
                                 {statusBadge && (
                                   <span
                                     className={`rounded px-1.5 py-0.5 text-[9px] font-medium normal-case ${
                                       statusBadge === 'Ready'
                                         ? 'bg-emerald-500/15 text-emerald-400'
                                         : statusBadge === 'Cooldown' || statusBadge === 'Unavailable'
                                           ? 'bg-rose-500/15 text-rose-400'
                                           : 'bg-zinc-500/15 text-[var(--muted)]'
                                     }`}
                                   >
                                     {statusBadge}
                                   </span>
                                 )}
                               </div>
                               {group.models.map((model) => {
                                 const isSelected = model.id === selectedModel.id;
                                 const detailsOpen = expandedModelDetailId === model.id;
                                 const ctx = model.contextWindow ?? 0;
                                 const contextStr = ctx >= 1_000_000
                                   ? `${Math.round(ctx / 1000) / 1000}M ctx`
                                   : ctx > 0
                                   ? `${Math.round(ctx / 1024)}k ctx`
                                   : '';
                                 const avail = model.availability ?? 'configured';
                                 const availLabel =
                                   avail === 'verified_available'
                                     ? 'Live OK'
                                     : avail === 'configured'
                                       ? 'Configured'
                                       : avail === 'requires_key'
                                         ? 'Key needed'
                                         : avail === 'rate_limited'
                                           ? 'Cooldown'
                                           : avail === 'degraded'
                                             ? 'Degraded'
                                             : 'Unavailable';
                                 const availClass =
                                   avail === 'verified_available' || avail === 'configured'
                                     ? 'ready'
                                     : avail === 'rate_limited' || avail === 'degraded' || avail === 'unavailable'
                                       ? 'unavailable'
                                       : 'neutral';
                                 return (
                                   <div key={model.id} className="model-option-card">
                                     <div className="model-option-row">
                                       <button
                                         type="button"
                                         role="option"
                                         aria-selected={isSelected}
                                         className={`model-option-btn ${isSelected ? 'selected' : ''}`}
                                         data-testid={`option-model-${model.id}`}
                                         onClick={() => changeModel(model.id)}
                                       >
                                         <span className="model-option-icon">
                                           <ProviderIcon provider={model.provider} modelId={model.id} size={15} colored />
                                         </span>
                                         <span className="model-option-info">
                                           <strong>{model.displayName}</strong>
                                           <small>
                                             {contextStr ? `${contextStr}` : group.label}
                                             {model.supportsVision ? ' · Vision' : ''}
                                             {model.supportsTools ? ' · Tools' : ' · Text-only'}
                                             {model.supportsReasoning ? ' · Reasoning' : ''}
                                           </small>
                                         </span>
                                         <span className="model-option-meta">
                                           <span className={`model-avail-badge ${availClass}`}>{availLabel}</span>
                                           {model.releaseStage === 'preview' && <em>Preview</em>}
                                           {isSelected && <AppIcon name="chrome.check" size={14} />}
                                         </span>
                                       </button>
                                       <button
                                         type="button"
                                         className="model-detail-toggle"
                                         aria-expanded={detailsOpen}
                                         aria-label={`Inspect ${model.displayName} details`}
                                         title="Model details"
                                         onClick={(e) => {
                                           e.stopPropagation();
                                           setExpandedModelDetailId((cur) => (cur === model.id ? null : model.id));
                                         }}
                                       >
                                         {detailsOpen ? '−' : '+'}
                                       </button>
                                     </div>
                                     {detailsOpen && (
                                       <div className="model-detail-panel">
                                         <div><span>ID:</span> <code>{model.apiModelId ?? model.id}</code></div>
                                         {model.endpoint && <div><span>Endpoint:</span> <code>{model.endpoint}</code></div>}
                                         <div>
                                           <span>Modalities:</span>{' '}
                                           {(model.inputModalities ?? ['text']).join(', ')} → {(model.outputModalities ?? ['text']).join(', ')}
                                         </div>
                                         <div>
                                           <span>Limits:</span>{' '}
                                           {model.contextWindow ? `${model.contextWindow.toLocaleString()} ctx` : 'n/a'}
                                           {model.maxOutputTokens ? ` · ${model.maxOutputTokens.toLocaleString()} max out` : ''}
                                           {model.supportsParallelTools === false ? ' · sequential tools' : model.supportsTools ? ' · parallel tools' : ''}
                                         </div>
                                         {model.pricing && (model.pricing.inputPerMillionUsd !== null || model.pricing.outputPerMillionUsd !== null) && (
                                           <div>
                                             <span>Pricing ($/1M):</span>{' '}
                                             in ${model.pricing.inputPerMillionUsd ?? '?'} / out ${model.pricing.outputPerMillionUsd ?? '?'}
                                           </div>
                                         )}
                                         <div className="model-detail-footer">
                                           <span>{model.verifiedAt ? `Verified ${model.verifiedAt.slice(0, 10)}` : 'Catalog verified'}</span>
                                           <button
                                             type="button"
                                             className="model-probe-btn"
                                             disabled={probingModelId === model.id}
                                             onClick={() => void probeCatalogOrModel(model.id)}
                                           >
                                             {probingModelId === model.id ? 'Probing…' : 'Test live'}
                                           </button>
                                         </div>
                                       </div>
                                     )}
                                   </div>
                                 );
                               })}
                             </div>
                           );
                         })}
                       </div>
                       {gatewayStatuses && gatewayStatuses.length > 0 && (
                         <section className="model-gateway-status" aria-label="Gateway status">
                           <div className="model-gateway-status-heading">
                             <strong>Gateways</strong>
                           </div>
                           {gatewayStatuses.map((status) => (
                             <div className="model-gateway-row" key={status.provider}>
                               <span className="model-gateway-row-title">
                                 <strong>{status.displayName}</strong>
                                 <em className={status.available ? 'ready' : 'unavailable'}>
                                   {status.available ? 'Ready' : status.configured ? 'Limited' : 'Not configured'}
                                 </em>
                               </span>
                               <small>{status.message} · {status.modelCount} models</small>
                             </div>
                           ))}
                         </section>
                       )}
                     </div>}
                   </div>
                 </div>
               </div>
             </div>
           </div>
           <div className="composer-actions-slot">
             {isComposerExpanded && (
               <button
                 type="button"
                 className="composer-collapse-btn"
                 onClick={collapseComposer}
                 aria-label="Collapse text box"
                 title="Collapse text box"
                 data-testid="button-collapse-composer"
               >
                 <AppIcon name="chrome.expand" size={14} />
               </button>
             )}
             {isStreaming || isProposing
               ? <button type="button" className="stop-button" onClick={() => { abortRef.current?.abort(); setIsProposing(false); }}><AppIcon name="chrome.stop" size={13} fill="currentColor" /> Stop</button>
                : isStartingRuflo || isStartingAntigravity || isStartingEren
                  ? <button type="button" className={`send-button ${composerMode === 'antigravity' ? 'antigravity-send-button' : ''}`} disabled aria-label={composerMode === 'antigravity' ? 'Starting Antigravity' : composerMode === 'eren' ? 'Starting Eren' : 'Starting Ruflo'}><AnimatedIcon name="states.running" state="running" mode="loop" size={16} /></button>
                 : <button type="submit" className="send-button" disabled={!draft.trim() && !attachedPrompt} aria-label="Send message"><AppIcon name="chrome.send" size={16} /></button>}
           </div>
         </form>
        </div>
    </main>
    {composerMode === 'eren' && erenPreviewOpen && (
      <>
        <div
          className="eren-preview-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize live preview panel"
          onMouseDown={startErenPreviewResize}
        />
        <div className="eren-live-preview-dock">
          <div className="eren-dock-switcher" role="tablist" aria-label="Preview mode">
            <button
              type="button"
              role="tab"
              aria-selected={erenPreviewDockTab === 'app'}
              className={`eren-dock-tab ${erenPreviewDockTab === 'app' ? 'is-active' : ''}`}
              onClick={() => setErenPreviewDockTab('app')}
              data-testid="button-dock-app-preview"
            >
              <AppIcon name="chrome.eye" size={13} />
              <span>App Preview</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={erenPreviewDockTab === 'browser'}
              className={`eren-dock-tab ${erenPreviewDockTab === 'browser' ? 'is-active' : ''}`}
              onClick={() => setErenPreviewDockTab('browser')}
              data-testid="button-dock-cloud-browser"
            >
              <AppIcon name="chrome.globe" size={13} />
              <span>Live Control</span>
            </button>
          </div>
          {erenPreviewDockTab === 'browser' ? (
            <ErenLiveCockpit
              embedded
              initialSessionId={erenBrowserSessionId}
              erenSessionId={erenSessionId}
              activeEnvironment={erenUnifiedEnv}
              verificationStatus={erenVerificationStatus}
              onSelectSessionId={(sid) => setErenBrowserSessionId(sid)}
              onDismiss={() => {
                setErenPreviewOpen(false);
                setErenPreviewDismissed(true);
              }}
            />
          ) : (
            <ErenLivePreviewPanel
              open={erenPreviewOpen}
              projectId={projectId}
              userId={user.id}
              changedFiles={erenChangedFiles}
              requestedPath={erenPreviewTargetPath}
              onConsumeRequestedPath={() => setErenPreviewTargetPath(null)}
              onDismiss={() => {
                setErenPreviewOpen(false);
                setErenPreviewDismissed(true);
              }}
              onAskErenToFix={(fixPrompt) => {
                void startErenTurn(fixPrompt);
              }}
            />
          )}
        </div>
      </>
    )}
    <RepositoryPanel open={repositoryOpen} repository={repository} onRepositoryChange={(next) => { setRepository(next); if (!next) setContextPaths([]); }} contextPaths={contextPaths} onAddContext={(path) => setContextPaths((current) => current.includes(path) ? current : [...current, path])} onRemoveContext={(path) => setContextPaths((current) => current.filter((item) => item !== path))} onClose={() => setRepositoryOpen(false)} />
     {resourceOpen && <button className="drawer-overlay resource-overlay" onClick={() => setResourceOpen(false)} aria-label="Close resource status" />}
     <ResourceStatusPanel open={resourceOpen} onClose={() => setResourceOpen(false)} />
     {syncedTasksOpen && (
       <>
         <button
           className="drawer-overlay"
           onClick={() => setSyncedTasksOpen(false)}
           aria-label="Close synced tasks drawer"
         />
         <aside className="synced-tasks-drawer" data-testid="synced-tasks-drawer" aria-label="Synced Dual-Environment Tasks">
           <div className="synced-tasks-drawer-head">
             <div>
               <span className="repo-kicker">
                 Website + Android PWA Sync{!pwaBridge.online ? ' · Offline' : ''}
               </span>
               <h3>Dual-Environment Tasks</h3>
             </div>
             <div className="synced-tasks-head-actions">
               {!pwaBridge.isStandalonePwa && canInstallApp && (
                 <button
                   type="button"
                   className="prompt-edit-save"
                   disabled={installingApp}
                   onClick={() => void triggerPwaInstall()}
                   data-testid="button-website-install-pwa"
                 >
                   {installingApp ? 'Installing…' : 'Install App'}
                 </button>
               )}
               <Link href="/mobile-autonomy" className="prompt-edit-cancel" data-testid="link-open-mobile-console">
                 Open Console
               </Link>
               <button type="button" className="icon-button" onClick={() => setSyncedTasksOpen(false)} aria-label="Close drawer">
                 <AppIcon name="chrome.close" size={16} />
               </button>
             </div>
           </div>
           <form className="synced-tasks-launch" onSubmit={(e) => void launchSyncedWebsiteTask(e)} data-testid="form-website-synced-task">
             <input
               type="text"
               value={syncedTaskGoal}
               onChange={(e) => setSyncedTaskGoal(e.target.value)}
               placeholder="Ask Eren to execute a web or dual-env task (e.g. Open Instagram...)"
               data-testid="input-website-synced-goal"
             />
             <button type="submit" className="prompt-edit-save" disabled={syncedTaskLaunching || !syncedTaskGoal.trim()} data-testid="button-launch-website-task">
               {syncedTaskLaunching ? 'Routing to Eren…' : 'Run in Eren'}
             </button>
           </form>
           <div className="synced-tasks-list" data-testid="synced-tasks-list">
             {syncedTasks.length === 0 ? (
               <p className="ma-muted">No synced Eren execution tasks yet. Tasks started via Eren here or in Android PWA stay synchronized.</p>
             ) : (
               syncedTasks.slice(0, 20).map((t) => (
                 <article key={t.id} className="synced-task-card" data-testid={`synced-task-${t.id}`}>
                   <div className="synced-task-top">
                     <strong>{t.title}</strong>
                     <span className="ma-surface-tag">{t.sourceSurface || 'website'}</span>
                   </div>
                   <div className="synced-task-meta">
                     <span>{t.status.replaceAll('_', ' ')}</span>
                     <span>·</span>
                     <span>{t.selectedEnvironment || t.channel}</span>
                     <span>·</span>
                     <span>step {t.stepCount}/{t.maxSteps}</span>
                     {t.errorCode && (
                       <>
                         <span>·</span>
                         <span>{t.errorCode}</span>
                       </>
                     )}
                   </div>
                   {t.status === 'WAITING_FOR_APPROVAL' && t.pendingApproval && (
                     <div className="synced-task-callout">
                       <small>{t.pendingApproval.summary}</small>
                       <div className="synced-task-actions">
                         <button type="button" className="prompt-edit-save" onClick={() => void decideSyncedApproval(t, true)} data-testid={`button-synced-approve-${t.id}`}>
                           Approve
                         </button>
                         <button type="button" className="prompt-edit-cancel" onClick={() => void decideSyncedApproval(t, false)} data-testid={`button-synced-reject-${t.id}`}>
                           Reject
                         </button>
                       </div>
                     </div>
                   )}
                   {t.status === 'WAITING_FOR_USER' && t.handoffRequest && (
                     <div className="synced-task-callout">
                       <small>{t.handoffRequest.instruction}</small>
                       <div className="synced-task-actions">
                         <Link href="/mobile-autonomy" className="prompt-edit-save">
                           Complete in Console
                         </Link>
                       </div>
                     </div>
                   )}
                   {t.status !== 'COMPLETED' && t.status !== 'FAILED' && t.status !== 'CANCELLED' && (
                     <div className="synced-task-actions">
                       {t.status === 'PAUSED' ? (
                         <button type="button" className="prompt-edit-cancel" onClick={() => void actOnSyncedTask(t.id, 'resume')}>Resume</button>
                       ) : (
                         <button type="button" className="prompt-edit-cancel" onClick={() => void actOnSyncedTask(t.id, 'pause')}>Pause</button>
                       )}
                       <button type="button" className="prompt-edit-cancel" onClick={() => void actOnSyncedTask(t.id, 'cancel')}>Cancel</button>
                     </div>
                   )}
                 </article>
               ))
             )}
           </div>
         </aside>
       </>
     )}
       {settingsOpen && <><button className="drawer-overlay settings-overlay" onClick={() => setSettingsOpen(false)} aria-label="Close settings" /><ControlCenter projectId={projectId} onClose={() => setSettingsOpen(false)} onOpenFiles={() => { setSettingsOpen(false); setLocation(`/files?projectId=${encodeURIComponent(projectId)}`); }} onOpenApiKeys={() => { setSettingsOpen(false); setLocation('/settings/api-keys'); }} notify={notify} integrationDetail={(onBack) => <GitHubSettings embedded onBack={onBack} onClose={() => setSettingsOpen(false)} notify={notify} />} /></>}
      <ExploreDialog open={exploreOpen} repository={repository} previewProposalId={previewProposalId} onClose={() => setExploreOpen(false)} onPreview={() => { setExploreOpen(false); setLocation(`/preview/${encodeURIComponent(previewProposalId)}`); }} onBrowseFiles={() => { setExploreOpen(false); setLocation(`/files?projectId=${encodeURIComponent(projectId)}`); }} onConnectRepository={() => { setExploreOpen(false); setRepositoryOpen(true); }} onOpenLibrary={() => { setExploreOpen(false); setLibraryOpen(true); }} onOpenVisualFoundry={() => { setExploreOpen(false); setLocation(`/visual-foundry?projectId=${encodeURIComponent(projectId)}`); }} onOpenMobileAutonomy={() => { setExploreOpen(false); setLocation('/mobile-autonomy'); }} onOpenLiveCockpit={() => { setExploreOpen(false); setLocation('/eren/live'); }} onOpenMemory={() => { setExploreOpen(false); setLocation(`/memory?projectId=${encodeURIComponent(projectId)}`); }} onOpenMcpStore={() => { setExploreOpen(false); setLocation('/mcp-store'); }} />
      <PromptSkillsLibrary
        open={libraryOpen}
        onClose={() => setLibraryOpen(false)}
        onAttachPrompt={(prompt) => {
          setAttachedPrompt(prompt);
          setLibraryOpen(false);
          notify(`Attached prompt: ${prompt.title}`);
        }}
        onToggleSkill={(skill) => {
          setSelectedSkills((current) => {
            const exists = current.some((item) => item.id === skill.id);
            if (exists) {
              notify(`Detached skill: ${skill.name}`);
              return current.filter((item) => item.id !== skill.id);
            } else {
              notify(`Attached skill: ${skill.name}`);
              return [...current, skill];
            }
          });
        }}
        attachedPromptId={attachedPrompt?.id}
        selectedSkillIds={selectedSkills.map((s) => s.id)}
      />
      {editingPrompt && (
        <div className="prompt-edit-modal-backdrop" role="presentation" onMouseDown={(e) => { if (e.currentTarget === e.target) setEditingPrompt(null); }}>
          <div className="prompt-edit-modal" role="dialog" aria-modal="true" aria-labelledby="edit-prompt-title">
            <div className="prompt-edit-header">
              <div>
                <span className="repo-kicker">Prompt Attachment</span>
                <h3 id="edit-prompt-title">{editingPrompt.title}</h3>
              </div>
              <button type="button" className="icon-button" onClick={() => setEditingPrompt(null)} aria-label="Close edit"><AppIcon name="chrome.close" size={16} /></button>
            </div>
            <div className="prompt-edit-body">
              <textarea
                className="prompt-edit-textarea"
                value={editingPrompt.content}
                onChange={(e) => setEditingPrompt({ ...editingPrompt, content: e.target.value })}
                rows={12}
              />
            </div>
            <div className="prompt-edit-footer">
              <button type="button" className="prompt-edit-cancel" onClick={() => setEditingPrompt(null)}>Cancel</button>
              <button type="button" className="prompt-edit-save" onClick={() => {
                setAttachedPrompt(editingPrompt);
                setEditingPrompt(null);
                notify('Updated attached prompt content.');
              }}>Save &amp; Attach</button>
            </div>
          </div>
        </div>
      )}
      {workspaceDialog && (
        <div
          className="prompt-edit-modal-backdrop"
          role="presentation"
          onMouseDown={(e) => { if (e.currentTarget === e.target && !workspaceDialogBusy) setWorkspaceDialog(null); }}
          onKeyDown={(e) => { if (e.key === 'Escape' && !workspaceDialogBusy) setWorkspaceDialog(null); }}
        >
          <form className="prompt-edit-modal workspace-dialog" role="dialog" aria-modal="true" aria-labelledby="workspace-dialog-title" onSubmit={(e) => void submitWorkspaceDialog(e)}>
            <div className="prompt-edit-header">
              <div>
                <span className="repo-kicker">Workspace</span>
                <h3 id="workspace-dialog-title">
                  {workspaceDialog.kind === 'create-project'
                    ? 'Create project'
                    : workspaceDialog.kind === 'rename-project'
                      ? 'Rename project'
                      : 'Clear conversation history'}
                </h3>
              </div>
              <button type="button" className="icon-button" disabled={workspaceDialogBusy} onClick={() => setWorkspaceDialog(null)} aria-label="Close dialog"><AppIcon name="chrome.close" size={16} /></button>
            </div>
            <div className="prompt-edit-body">
              {workspaceDialog.kind === 'clear-history' ? (
                <p className="workspace-dialog-copy">Remove all saved conversations from this workspace view? This action cannot be undone.</p>
              ) : (
                <label className="workspace-dialog-label">
                  <span>Project name</span>
                  <input
                    autoFocus
                    className="workspace-dialog-input"
                    value={workspaceDialogInput}
                    onChange={(e) => setWorkspaceDialogInput(e.target.value)}
                    placeholder={workspaceDialog.kind === 'create-project' ? 'e.g. Payments service' : workspaceDialog.currentName}
                    maxLength={80}
                    required
                  />
                </label>
              )}
            </div>
            <div className="prompt-edit-footer">
              <button type="button" className="prompt-edit-cancel" disabled={workspaceDialogBusy} onClick={() => setWorkspaceDialog(null)}>Cancel</button>
              <button
                type="submit"
                className={workspaceDialog.kind === 'clear-history' ? 'workspace-dialog-danger' : 'prompt-edit-save'}
                disabled={workspaceDialogBusy || (workspaceDialog.kind !== 'clear-history' && !workspaceDialogInput.trim())}
              >
                {workspaceDialog.kind === 'clear-history'
                  ? 'Clear history'
                  : workspaceDialog.kind === 'create-project'
                    ? workspaceDialogBusy ? 'Creating…' : 'Create project'
                    : workspaceDialogBusy ? 'Saving…' : 'Save name'}
              </button>
            </div>
          </form>
        </div>
      )}
    {toast && <div className="toast-note" role="status">{toast}</div>}
  </div>;
}

function EmptyState({ onPrompt }: { onPrompt: (prompt: string) => void }) {
  const suggestions: Array<{ label: string; prompt: string; icon: ReactNode }> = [
    { label: 'Explain this code', prompt: 'Walk me through a piece of code and highlight the most important decisions.', icon: <AppIcon name="chrome.code" size={15} /> },
    { label: 'Help me build a React component', prompt: 'Help me build a polished, accessible React component from scratch.', icon: <AppIcon name="chrome.sparkles" size={15} /> },
    { label: 'Debug this error', prompt: 'Help me understand this error and create a focused fix.', icon: <AppIcon name="roles.fixer" size={15} /> },
    { label: 'Design an architecture', prompt: 'Help me compare architecture options for a new software project.', icon: <AppIcon name="chrome.compass" size={15} /> },
  ];
  return <div className="empty-state">
    <div className="empty-orb"><CosmicBrandMark size={38} /></div>
    <h1>How can I help you today?</h1>
    <p>Reason through software changes, understand code, and shape better technical decisions with a clear, reviewable conversation.</p>
    <div className="prompt-grid">
      {suggestions.map(({ label, prompt, icon }) => (
        <button key={label} onClick={() => onPrompt(prompt)} className="prompt-card">
          <span className="prompt-card-icon">{icon}</span>
          <span className="prompt-card-body">
            <strong>{label}</strong>
            <small>{prompt}</small>
          </span>
          <AppIcon name="chrome.send" size={13} className="prompt-card-arrow" />
        </button>
      ))}
    </div>
  </div>;
}
const activityLabelForTool = (tool: string) => ({
  repository_search: 'Searching files',
  read_file: 'Reading file',
  file_context: 'Reading file context',
  analyze_repository: 'Reviewing repository',
  repository_status: 'Reviewing repository status',
  create_proposal: 'Creating proposal',
  run_typecheck: 'Validating',
  run_build: 'Building',
  inspect_validation_result: 'Reviewing validation',
  git_status: 'Reviewing Git status',
  git_diff: 'Reviewing changes',
  git_stage_proposed_changes: 'Staging approved files',
  git_commit: 'Creating approved commit',
  git_push: 'Pushing approved commit',
} as Record<string, string>)[tool] ?? tool.replaceAll('_', ' ');

function NormalAgentNarrative({ session, model, onRetry, children }: {
  session: RuntimeSession;
  model: AiModel;
  onRetry: () => void;
  children?: ReactNode;
}) {
  const stages: Stage[] = session.plan.map((step) => ({ id: step.id, label: step.title, status: step.status }));
  const toolCalls: ToolCall[] = (session.toolTraces ?? []).map((trace) => ({
    id: trace.toolCallId,
    tool: trace.tool,
    label: activityLabelForTool(trace.tool),
    status: trace.status === 'completed' ? 'success' : trace.status === 'requested' || trace.status === 'running' ? 'running' : 'failed',
    summary: trace.outputSummary ?? trace.inputSummary ?? (trace.status === 'completed' ? 'Completed successfully.' : 'In progress.'),
    args: trace.inputSummary,
    result: trace.outputSummary,
    error: trace.errorCode,
    durationMs: trace.completedAt ? Math.max(0, Date.parse(trace.completedAt) - Date.parse(trace.startedAt)) : undefined,
    timestamp: trace.startedAt,
  }));
  const modelNarrative = session.proposalData?.narrative ?? [];
  const status = session.status === 'waiting_approval' ? 'waiting' : session.status;
  const items: NarrativeItem[] = [{ kind: 'user', id: `${session.id}-request`, text: session.task, timestamp: session.createdAt }];
  let contextNarrationShown = false;
  let proposalNarrationShown = false;
  const pushNarration = (stage: 'context_inspection' | 'proposal_preparation') => {
    const beats = modelNarrative.filter((beat) => beat.stage === stage);
    beats.forEach((beat, index) => items.push({
      kind: 'beat',
      id: `${session.id}-${stage}-${index}`,
      text: beat.text,
    }));
  };
  for (const call of toolCalls) {
    items.push({
      kind: 'actions',
      id: `${session.id}-tool-${call.id}`,
      label: call.label ?? call.tool,
      note: 'Server-recorded agent action.',
      calls: [call],
    });
    if (!contextNarrationShown && call.tool === 'file_context') {
      pushNarration('context_inspection');
      contextNarrationShown = true;
    }
    if (!proposalNarrationShown && call.tool === 'create_proposal') {
      if (!contextNarrationShown) pushNarration('context_inspection');
      pushNarration('proposal_preparation');
      contextNarrationShown = true;
      proposalNarrationShown = true;
    }
  }
  if (!contextNarrationShown) pushNarration('context_inspection');
  if (!proposalNarrationShown) pushNarration('proposal_preparation');
  session.proposalData?.files.forEach((file, index) => items.push({
    kind: 'edit',
    id: `${session.id}-edit-${index}`,
    file,
  }));
  items.push({
    kind: 'custom',
    id: `${session.id}-run-notes`,
    content: <details className="narrative-inline-details" data-testid="details-agent-events">
      <summary>Run notes and updates <span>{session.events.length} updates · {session.context.warnings.length} context notes</span></summary>
      <div>
        {session.events.slice(-8).map((event) => <p key={event.id}><strong>{event.label}</strong>{event.detail ? ` — ${event.detail}` : ''}</p>)}
        {session.context.warnings.map((warning, index) => <p key={`${warning}-${index}`}>{warning}</p>)}
        {!session.events.length && !session.context.warnings.length && <p>No additional run notes were returned.</p>}
      </div>
    </details>,
  });
  if (session.status === 'failed') {
    items.push({
      kind: 'custom',
      id: `${session.id}-retry`,
      content: <p className="narrative-beat">The server stopped this run safely. No unapproved repository changes were made. <button type="button" className="narrative-inline-action" onClick={onRetry}>Retry request</button></p>,
    });
  }
  return <div data-testid="panel-agent-execution">
    <NarrativeRun
      run={{
        id: session.id,
        project: session.repository ? `${session.repository.owner}/${session.repository.name}` : 'Current project',
        mode: 'Normal Agent',
        title: session.task,
        started: model.displayName,
        status,
        items,
        stages,
        summary: session.proposalData
          ? (session.proposalData.finalSummary?.length
            ? session.proposalData.finalSummary.map((point, index) => `${index + 1}. ${point}`).join('\n')
            : session.proposalData.explanation || session.proposalData.summary)
          : session.status === 'failed' ? 'The request stopped safely; no unapproved changes were made.' : undefined,
        summaryTitle: session.status === 'failed' ? 'Agent run stopped safely' : 'Agent proposal summary',
      }}
      handoff={children}
    />
  </div>;
}
function MessageBubble({ message, onRetry, onEdit, userEmail }: { message: ChatMessage; onRetry: () => void; onEdit: (text: string) => void; userEmail?: string }) {
  const userInitials = (userEmail?.slice(0, 2) || 'AR').toUpperCase();
  const speechState = useErenSpeechState();
  const isListening = message.role === 'assistant' && speechState.activeMessageId === message.id && speechState.status !== 'idle';
  return <article className={`message ${message.role} ${message.error ? 'error' : ''} ${isListening ? 'is-listening' : ''}`}>
    <div className="message-avatar">
      {message.role === 'assistant' ? <span className="brand-mark brand-mark-sm"><CosmicBrandMark size={18} /></span> : userInitials}
    </div>
    <div className="message-content">
      <div className="message-label">
        <strong>{message.role === 'assistant' ? 'Cosmic Agent' : 'You'}</strong>
        <span className="message-timestamp">{new Date(message.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
      </div>
      {message.error ? (
        <div className="error-panel">
          <p>{message.content}</p>
          <button onClick={onRetry}><AppIcon name="chrome.refresh" size={14} /> Retry</button>
        </div>
      ) : message.role === 'assistant' ? (
        <MarkdownRenderer content={message.content} />
      ) : (
        <div className="user-message-card">
          {(message.attachedPromptTitle || (message.attachedSkills && message.attachedSkills.length > 0)) && (
            <div className="message-applied-meta" aria-label="Attached prompt and skills">
              {message.attachedPromptTitle && (
                <span className="message-applied-pill prompt">
                  <AppIcon name="chrome.sparkles" size={11} /> {message.attachedPromptTitle}
                </span>
              )}
              {message.attachedSkills?.map((skillName) => (
                <span key={skillName} className="message-applied-pill skill">
                  <AppIcon name="chrome.layers" size={11} /> {skillName}
                </span>
              ))}
            </div>
          )}
          <p className="user-text">{message.content}</p>
        </div>
      )}
      {message.streaming && <span className="generation-cursor" aria-label="Generating response" />}
      {!message.streaming && (
        <div className="message-actions">
          <CopyButton text={message.content} />
          {message.role === 'assistant' && !message.error && (
            <SpeechMessageActions messageId={message.id} text={message.content} />
          )}
          {message.role === 'assistant' ? (
            <button onClick={onRetry} title="Regenerate response"><AppIcon name="chrome.refresh" size={13} /> Regenerate</button>
          ) : (
            <button onClick={() => onEdit(message.content)} title="Edit prompt"><AppIcon name="chrome.edit" size={13} /> Edit</button>
          )}
        </div>
      )}
    </div>
  </article>;
}
function friendlyAuthError(cause: unknown) {
  const message = cause instanceof Error ? cause.message.toLowerCase() : '';
  if (message.includes('already') || message.includes('exists')) return 'An account with that email already exists. Try signing in instead.';
  if (message.includes('invalid') || message.includes('credential') || message.includes('password') || message.includes('401')) return 'Those sign-in details were not accepted. Check your email and password and try again.';
  if (message.includes('network') || message.includes('fetch') || message.includes('connect')) return 'We could not connect to the workspace. Check your connection and try again.';
  return 'We could not complete that sign-in. Please try again.';
}
function friendlyError(message: string) { const lower = message.toLowerCase(); if (lower.includes('rate') || lower.includes('limit')) return 'The provider is temporarily busy. Please wait a moment and try again.'; if (lower.includes('unavailable') || lower.includes('configured')) return 'This model is unavailable right now. Try another model from the selector.'; return 'We could not reach the provider. Check your connection and try again.'; }
function PreviewPage() {
  const { proposalId = '' } = useParams<{ proposalId: string }>();
  const [, setLocation] = useLocation();
  return <main className="preview-page"><header className="preview-page-header"><Link className="preview-back" href="/"><CosmicBrandMark size={16} /> Cosmic Agent</Link><div><span className="repo-kicker"><AppIcon name="chrome.eye" size={12} /> Dedicated application preview</span><strong>Approved project runtime</strong></div><span className="preview-page-id">{proposalId}</span></header><div className="preview-page-content"><PreviewPanel proposalId={proposalId} onClose={() => setLocation('/')} /></div></main>;
}
function RouteLoading() {
  return <main className="route-loading" role="status" aria-live="polite"><AnimatedIcon name="states.running" state="running" mode="loop" size={18} /><span>Opening workspace…</span></main>;
}
function Router({ user, onLogout, theme, onToggleTheme }: { user: SessionUser; onLogout: () => void; theme: ThemeMode; onToggleTheme: () => void }) {
  const projectId = new URLSearchParams(window.location.search).get('projectId') ?? 'default';
  const [location] = useLocation();
  return <ErrorBoundary resetKey={location}><Suspense fallback={<RouteLoading />}><Switch><Route path="/">{() => <Home user={user} onLogout={onLogout} theme={theme} onToggleTheme={onToggleTheme} />}</Route><Route path="/eren/live">{() => <ErenLivePage user={user} />}</Route><Route path="/eren/live/:sessionId">{() => <ErenLivePage user={user} />}</Route><Route path="/memory">{() => <MemoryPage user={user} />}</Route><Route path="/mcp-store">{() => <McpStorePage user={user} />}</Route><Route path="/mobile-autonomy">{() => <MobileAutonomyPage user={user} />}</Route><Route path="/visual-foundry">{() => <VisualFoundryPage user={user} />}</Route><Route path="/files">{() => <FileExplorerPage user={user} projectId={projectId} />}</Route><Route path="/settings/api-keys">{() => <ApiKeysPage user={user} />}</Route><Route path="/preview/:proposalId" component={PreviewPage} /><Route path="/agent-ui-foundation" component={AgentUiFoundationPreview} /><Route path="/narrative-run">{() => <NarrativeRun />}</Route>{import.meta.env.DEV && <Route path="/dev/icons" component={DevIconsPage} />}<Route component={NotFound} /></Switch></Suspense>{location !== '/' && <div className="route-theme-toggle"><ThemeToggle theme={theme} onToggle={onToggleTheme} /></div>}</ErrorBoundary>;
}
function App() {
  const [user, setUser] = useState<SessionUser | null>(null);
  const [theme, setTheme] = useState<ThemeMode>(() =>
    safeStorage.get('cosmic:theme') === 'light' ? 'light' : 'dark',
  );
  const [checking, setChecking] = useState(true);
  const [authCheckError, setAuthCheckError] = useState('');
  const authAbortRef = useRef<AbortController | null>(null);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'light' ? '#ffffff' : '#09090b');
    safeStorage.set('cosmic:theme', theme);
  }, [theme]);
  const checkAuthentication = () => {
    authAbortRef.current?.abort();
    const controller = new AbortController();
    authAbortRef.current = controller;
    setChecking(true);
    setAuthCheckError('');
    const timeoutId = window.setTimeout(() => controller.abort(), 15_000);
    void apiJson<{ user: SessionUser }>('/api/auth/me', { signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted) {
          setUser(result.user);
        }
      })
      .catch((cause) => {
        if (cause instanceof ApiHttpError && cause.status === 401) {
          setUser(null);
          return;
        }
        if (controller !== authAbortRef.current) return;
        setUser(null);
        setAuthCheckError('We could not verify your session. Check your connection and try again.');
      })
      .finally(() => {
        window.clearTimeout(timeoutId);
        if (controller === authAbortRef.current) {
          setChecking(false);
        }
      });
  };
  useEffect(() => {
    checkAuthentication();
    return () => {
      authAbortRef.current?.abort();
    };
  }, []);
  const logout = () => { setUser(null); queryClient.clear(); };
  const toggleTheme = () => {
    document.documentElement.classList.add('theme-switching');
    window.setTimeout(() => document.documentElement.classList.remove('theme-switching'), 360);
    setTheme((current) => current === 'dark' ? 'light' : 'dark');
  };
  const submitAuth = async (authMode: 'login' | 'register', email: string, password: string) => {
    const result = await apiJson<{ user: SessionUser }>(`/api/auth/${authMode}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    return result.user;
  };
  if (checking) {
    return (
      <main className="auth-shell">
        <AuthBackdrop />
        <header className="auth-topbar">
          <div className="auth-topbar-actions">
            <ThemeToggle theme={theme} onToggle={toggleTheme} />
          </div>
        </header>
        <div className="auth-checking-loader" role="status" aria-live="polite">
          <AnimatedIcon name="states.running" state="running" mode="loop" size={22} />
          <span>Restoring workspace session…</span>
        </div>
      </main>
    );
  }
  if (authCheckError) {
    return (
      <main className="auth-shell">
        <AuthBackdrop />
        <header className="auth-topbar">
          <div className="auth-topbar-actions">
            <ThemeToggle theme={theme} onToggle={toggleTheme} />
          </div>
        </header>
        <div className="auth-stage">
          <section className="auth-card auth-liquid-glass">
            <div className="auth-glass-surface" aria-hidden="true">
              <div className="auth-glass-bevel" />
              <div className="auth-glass-meniscus" />
              <div className="auth-glass-specular" />
            </div>
            <div className="auth-card-inner">
              <div className="auth-brand"><ProductBrand expanded iconSize={18} /></div>
              <div className="auth-heading">
                <p className="auth-kicker">Session check</p>
                <h1>We hit a connection problem</h1>
                <p className="auth-subtitle">{authCheckError}</p>
              </div>
              <div className="auth-form">
                <button className="auth-submit" onClick={checkAuthentication}>
                  <AppIcon name="chrome.refresh" size={15} />
                  <span>Try again</span>
                </button>
              </div>
            </div>
          </section>
        </div>
      </main>
    );
  }
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        {user ? (
          <WouterRouter base={import.meta.env.BASE_URL.replace(/\/$/, '')}>
            <Router key={user.id} user={user} onLogout={logout} theme={theme} onToggleTheme={toggleTheme} />
          </WouterRouter>
        ) : (
          <AuthScreen
            onAuthenticated={setUser}
            theme={theme}
            onToggleTheme={toggleTheme}
            onSubmitAuth={submitAuth}
            formatError={friendlyAuthError}
            brand={<ProductBrand expanded iconSize={18} />}
            themeToggle={<ThemeToggle theme={theme} onToggle={toggleTheme} />}
          />
        )}
        <Toaster />
      </TooltipProvider>
    </QueryClientProvider>
  );
}
export default App;