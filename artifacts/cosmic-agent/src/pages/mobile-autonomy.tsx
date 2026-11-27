import {
  type ChangeEvent,
  type FormEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Link } from 'wouter';
import { AnimatedIcon, AppIcon } from '../icons';
import {
  captureSessionFromResponse,
  withSessionInit,
} from '@/lib/session-token';
import {
  buildWebSessionCapabilitiesPayload,
  consumePendingShareTarget,
  copyToClipboard,
  readImageFileAsBase64,
  UNSUPPORTED_BROWSER_ANDROID_CAPABILITIES,
  useAndroidWebBridge,
} from '@/lib/android-web-bridge';
import {
  CloudBrowserPreviewPanel,
  type CloudBrowserPublicSession,
  type CloudBrowserPublicTab,
} from '@/components/cloud-browser-preview-panel';

export interface MobileAutonomyUser {
  id: string;
  email: string;
}

export type ExecutionChannel =
  | 'CLOUD_BROWSER'
  | 'OFFICIAL_API'
  | 'ANDROID_WEB_BRIDGE'
  | 'HUMAN_HANDOFF';

export type ModelRoutingCategory =
  | 'flash_lite'
  | 'gemma'
  | 'vision'
  | 'advanced';

export type BrowserObservationMode = 'adaptive' | 'dom_only' | 'full_visual';

export type MobileAutonomyTaskStatus =
  | 'CREATED'
  | 'PLANNING'
  | 'RUNNING'
  | 'RECOVERY_PENDING'
  | 'WAITING_FOR_USER'
  | 'WAITING_FOR_APPROVAL'
  | 'CHECKPOINTED'
  | 'PAUSED'
  | 'VERIFYING'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED';

export type VerificationStatus = 'REAL' | 'FIXTURE' | 'NOT_VERIFIED';

export interface MobileAutonomyResourceUsage {
  tokensUsed: number;
  inputTokensUsed: number;
  outputTokensUsed: number;
  modelCalls: number;
  visionRequests: number;
  screenshotCount: number;
  screenshotBytes: number;
  browserActions: number;
  toolDurationMs: number;
  estimatedCostMicroUsd: number;
}

export interface MobileAutonomyResourceBudgets {
  maxTokens: number;
  maxModelCalls: number;
  maxVisionRequests: number;
  maxScreenshots: number;
  maxScreenshotBytes: number;
  maxBrowserActions: number;
  maxToolDurationMs: number;
}

export interface MobileAutonomyTaskRecord {
  id: string;
  userId: string;
  projectId: string;
  title: string;
  goal: string;
  status: MobileAutonomyTaskStatus;
  channel: ExecutionChannel;
  capabilityId: string;
  executionId?: string | null;
  currentObjective?: string | null;
  currentSubtask?: string | null;
  modelCategory?: ModelRoutingCategory | null;
  activeModelId?: string | null;
  verificationStatus: VerificationStatus;
  currentStep: string | null;
  stepCount: number;
  maxSteps: number;
  retryCount: number;
  recoveryCount?: number;
  maxRetries: number;
  maxRuntimeMs?: number;
  tokensUsed: number;
  inputTokensUsed: number;
  outputTokensUsed: number;
  tokenBudget: number;
  estimatedCostMicroUsd?: number;
  resourceUsage?: MobileAutonomyResourceUsage;
  resourceBudgets?: MobileAutonomyResourceBudgets;
  browserSessionId?: string | null;
  erenSessionId?: string | null;
  activeTabId?: string | null;
  deadlineAt: string | null;
  workerId?: string | null;
  leaseExpiresAt?: string | null;
  lastHeartbeatAt?: string | null;
  pendingApproval: {
    id?: string;
    approvalId?: string;
    action?: string;
    capabilityId: string;
    executionChannel?: ExecutionChannel;
    riskTier?: string;
    riskLevel?: string;
    summary: string;
    targetUrl?: string | null;
    actionDetails?: Record<string, unknown>;
    paramsHash?: string;
    decision?: 'approved' | 'rejected' | 'invalidated';
    requestedAt: string;
  } | null;
  handoffRequest: {
    instruction: string;
    targetUrl?: string | null;
    intentUri?: string | null;
    safeUriType?: 'https' | 'mailto' | 'intent' | 'none';
    requiresScreenshot?: boolean;
    requiresScreenshotEvidence?: boolean;
    reason?: string;
    candidates?: Array<{ label: string; detail?: string; target?: string }>;
    requestedAt: string;
    suggestedPrompt?: string;
  } | null;
  outcomeSummary: Record<string, unknown> | null;
  verificationReport?: Record<string, unknown> | null;
  lastError: string | null;
  sourceSurface?: 'website' | 'pwa' | 'api';
  selectedEnvironment?: ExecutionChannel | null;
  environmentCapabilities?: Record<string, unknown> | null;
  checkpointId?: string | null;
  approvalState?: string | null;
  approvalParameterHash?: string | null;
  evidenceReferences?: Array<Record<string, unknown> | string>;
  errorCode?: string | null;
  recoveryState?: Record<string, unknown> | null;
  task_id?: string;
  user_id?: string;
  intent?: string;
  selected_environment?: ExecutionChannel;
  source_surface?: 'website' | 'pwa' | 'api';
  error_code?: string | null;
  metadata?: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
}

export interface ExecutionEnvironmentDeclaration {
  environment: ExecutionChannel;
  label: string;
  supportedCapabilities: string[];
  unsupportedCapabilities: string[];
  authRequirements: string[];
  sessionAvailability: {
    available: boolean;
    activeSessionCount: number;
    status: 'ready' | 'needs_reattach' | 'none' | 'unavailable';
    detail: string;
  };
  screenshotAvailability: boolean;
  inputActionSupport: string[];
  executionLimitations: string[];
  permissionRequirements: string[];
  healthStatus: 'healthy' | 'degraded' | 'unavailable';
}

export interface ModelRuntimeReadinessReport {
  available: boolean;
  hasCredentials?: boolean;
  credentialSource?: 'user_vault' | 'platform_env' | 'none' | string;
  errorCode: string | null;
  message?: string;
  tiers?: Record<
    ModelRoutingCategory,
    {
      modelId: string;
      apiModelId: string;
      supportsVision: boolean;
      ready: boolean;
    }
  >;
  // Legacy optional aliases for backwards compatibility
  providerConfigured?: boolean;
  keySource?: string;
  geminiReady?: boolean;
  gemmaReady?: boolean;
  reason?: string;
}

export interface DiscoveredEnvironmentSnapshot {
  discoveredAt: string;
  environments: Record<ExecutionChannel, ExecutionEnvironmentDeclaration>;
  environmentList: ExecutionEnvironmentDeclaration[];
  modelReadiness: ModelRuntimeReadinessReport;
  cloudBrowserActiveCount: number;
}

export interface MobileAutonomyCheckpoint {
  id: string;
  taskId: string;
  sequence: number;
  phase: string;
  status: string;
  stateSnapshot: Record<string, unknown>;
  createdAt: string;
}

export interface MobileAutonomyEvent {
  id: string;
  taskId: string;
  sequence: number;
  type: string;
  channel: ExecutionChannel | null;
  status: string | null;
  message: string;
  metadata: Record<string, unknown> | null;
  createdAt: string;
}

export interface MobileAutonomyJournalStepRecord {
  id: string;
  taskId: string;
  executionId: string;
  stepIndex: number;
  idempotencyKey: string;
  stepKind: string;
  actionName: string;
  intentSummary: string;
  isIdempotent: boolean;
  status: string;
  attemptCount: number;
  modelCategory: string | null;
  modelUsed: string | null;
  verificationStatus: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MobileAutonomyModelDecisionRecord {
  id: string;
  taskId: string;
  executionId: string | null;
  stepIndex: number | null;
  taskType: string;
  requestedCategory: string;
  selectedCategory: string;
  selectedModelId: string;
  provider: string;
  capabilityCheckPassed: boolean;
  capabilityCheckReason: string | null;
  escalatedFromModel: string | null;
  fallbackFromModel: string | null;
  reason: string;
  totalTokens: number;
  estimatedCostMicroUsd: number;
  latencyMs: number;
  status: string;
  createdAt: string;
}

export interface SupportedModelCapability {
  modelId: string;
  displayName: string;
  category: ModelRoutingCategory;
  provider: 'gemini' | 'gemma' | 'fixture';
  supportsVision: boolean;
  supportsTools: boolean;
  supportsStructuredOutput: boolean;
  maxInputTokens: number;
}

export interface WorkerStatusSnapshot {
  running: boolean;
  workerId: string;
  activeTaskIds: string[];
  lastTickAt: string | null;
  processedCount: number;
  recoveredCount: number;
}

export interface MobileAutonomyArtifact {
  id: string;
  taskId: string;
  kind: string;
  mimeType: string;
  width: number | null;
  height: number | null;
  sizeBytes: number;
  sha256: string;
  retentionPolicy: 'ephemeral_context_only' | 'ttl_24h' | 'ttl_7d';
  expiresAt: string | null;
  extractedText: string | null;
  redactedText: string | null;
  redactionCount: number;
  extractedSummary: Record<string, unknown> | null;
  confidence: number | null;
  uncertaintyNotes: string | null;
  analysisStatus: VerificationStatus;
  createdAt: string;
}

export interface OfficialIntegrationRecord {
  id: string;
  provider: 'instagram_professional' | 'google_workspace' | 'webhook_official';
  accountLabel: string;
  accountType: string;
  eligible: boolean;
  eligibilityReason: string | null;
  status: string;
  scopes: string[];
  hasEncryptedSecret: boolean;
  tokenHint: string | null;
  expiresAt: string | null;
  updatedAt: string;
}

export interface ConnectedWebSessionRecord {
  id: string;
  deviceLabel: string;
  userAgentSummary: string;
  platform: 'android_chrome' | 'desktop_browser' | 'pwa_standalone' | 'other';
  pwaInstalled: boolean;
  displayMode: string;
  capabilities: Record<string, unknown>;
  revoked: boolean;
  lastSeenAt: string;
}

export interface CapabilityDescriptor {
  id: string;
  channel: ExecutionChannel;
  name: string;
  description: string;
  riskTier: 'low' | 'medium' | 'high';
  requiresApproval: boolean;
  supportsOffline: boolean;
}

export interface CapabilityRegistryResponse {
  capabilities: CapabilityDescriptor[];
  unsupportedAndroid: Array<{ id: string; label: string; reason: string }>;
}

export type WorkflowDomain =
  | 'research'
  | 'content_creation'
  | 'communication'
  | 'productivity'
  | 'general_web';

export type ActionRiskTier = 'low' | 'medium' | 'high';
export type ActionApprovalStatus =
  | 'pending'
  | 'approved'
  | 'rejected'
  | 'invalidated'
  | 'expired';

export interface ParameterBoundApprovalRecord {
  id: string;
  actionName: string;
  capabilityId: string | null;
  riskTier: ActionRiskTier;
  canonicalParams: Record<string, unknown>;
  paramsHash: string;
  status: ActionApprovalStatus;
  summary: string;
  decisionNote: string | null;
  decidedAt: string | null;
  createdAt: string;
}

export interface WorkflowStepVerificationResult {
  stepKey: string;
  title: string;
  status: string;
  verified: boolean;
  classification: VerificationStatus;
  evidenceUrls: string[];
  modelUsed?: string;
  modelCategory?: ModelRoutingCategory;
  error?: string;
}

export interface WorkflowExecutionReport {
  workflowId: string;
  taskId: string | null;
  objective: string;
  status: MobileAutonomyTaskStatus;
  verificationOutcome: VerificationStatus;
  verifiedCompleted: boolean;
  summary: string;
  totalSteps: number;
  completedCount: number;
  failedCount: number;
  waitingApprovalCount: number;
  sourceUrls: string[];
  contradictionsFound: number;
  outdatedWarningsCount: number;
  artifacts: Array<{ kind: string; id: string; summary: string }>;
  stepVerifications: WorkflowStepVerificationResult[];
  approvalAudit: Array<{
    approvalId: string;
    actionName: string;
    status: ActionApprovalStatus;
    paramsHash: string;
    decidedAt: string | null;
  }>;
  modelTelemetry: {
    totalTokens: number;
    totalCostMicroUsd: number;
    byModel: Array<{
      modelId: string;
      category: string;
      calls: number;
      totalTokens: number;
      estimatedCostMicroUsd: number;
    }>;
  };
  generatedAt: string;
}

export interface WorkflowStateSnapshot {
  workflowId: string;
  userId: string;
  projectId: string;
  taskId: string | null;
  objective: string;
  status: MobileAutonomyTaskStatus;
  executionPlan: {
    workflowId: string;
    domain: WorkflowDomain;
    objective: string;
    dagValid: boolean;
    topologicalOrder: string[];
  };
  currentStep: string | null;
  completedSteps: string[];
  pendingSteps: string[];
  failedSteps: string[];
  verificationResults: WorkflowStepVerificationResult[];
  approvalRequirements: Array<{
    approvalId: string;
    stepKey: string;
    actionName: string;
    riskTier: ActionRiskTier;
    paramsHash: string;
    status: ActionApprovalStatus;
    summary: string;
  }>;
  deadline: string;
  recoveryState: {
    recoveryCount: number;
    lastCheckpointSequence: number;
    lastRecoveredAt?: string;
    lastError?: string;
  };
  steps: Array<{
    id: string;
    stepKey: string;
    title: string;
    stepKind: string;
    dependsOn: string[];
    status: string;
    riskTier: ActionRiskTier;
    channel: ExecutionChannel;
    capabilityId: string | null;
    actionName: string;
    actionParams: Record<string, unknown>;
    paramsHash: string;
    retryCount: number;
    maxRetries: number;
    modelCategory: ModelRoutingCategory | null;
    modelUsed: string | null;
    verificationStatus: string | null;
    error: string | null;
  }>;
  actionApprovals: ParameterBoundApprovalRecord[];
  evidenceReport: WorkflowExecutionReport | null;
  createdAt: string;
  updatedAt: string;
}

export interface TaskDetailResponse {
  task: MobileAutonomyTaskRecord;
  checkpoints: MobileAutonomyCheckpoint[];
  events: MobileAutonomyEvent[];
  artifacts: MobileAutonomyArtifact[];
  journalSteps?: MobileAutonomyJournalStepRecord[];
  modelDecisions?: MobileAutonomyModelDecisionRecord[];
  workflow?: WorkflowStateSnapshot | null;
  browserSession?: CloudBrowserPublicSession | null;
  browserTabs?: CloudBrowserPublicTab[];
}

export class MobileAutonomyHttpError extends Error {
  status: number;
  code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function maFetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers ?? {});
  if (!headers.has('X-Requested-With')) {
    headers.set('X-Requested-With', 'cosmic-agent');
  }
  const response = await fetch(url, withSessionInit({ ...init, headers }));
  const text = await response.text();
  let parsed: Record<string, unknown> = {};
  if (text) {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = {};
    }
  }
  captureSessionFromResponse(url, response, parsed);
  if (!response.ok) {
    throw new MobileAutonomyHttpError(
      response.status,
      typeof parsed.error === 'string'
        ? parsed.error
        : `Request failed with status ${response.status}.`,
      typeof parsed.code === 'string' ? parsed.code : undefined,
    );
  }
  return parsed as T;
}

function getOrCreateDeviceSessionId(): string {
  const key = 'cosmic:ma-web-session-id';
  try {
    const existing = localStorage.getItem(key);
    if (existing) return existing;
    const next =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? `ws_${crypto.randomUUID().slice(0, 12)}`
        : `ws_${Date.now().toString(36)}`;
    localStorage.setItem(key, next);
    return next;
  } catch {
    return `ws_${Date.now().toString(36)}`;
  }
}

function formatStatusLabel(status: MobileAutonomyTaskStatus): string {
  return status.replaceAll('_', ' ');
}

function getStatusTone(
  status: MobileAutonomyTaskStatus,
): 'running' | 'waiting' | 'paused' | 'success' | 'error' | 'cancelled' {
  switch (status) {
    case 'COMPLETED':
      return 'success';
    case 'FAILED':
      return 'error';
    case 'CANCELLED':
      return 'cancelled';
    case 'PAUSED':
      return 'paused';
    case 'RECOVERY_PENDING':
    case 'WAITING_FOR_USER':
    case 'WAITING_FOR_APPROVAL':
      return 'waiting';
    default:
      return 'running';
  }
}

function getChannelLabel(channel: ExecutionChannel): string {
  switch (channel) {
    case 'CLOUD_BROWSER':
      return 'Cloud Browser';
    case 'OFFICIAL_API':
      return 'Official API';
    case 'ANDROID_WEB_BRIDGE':
      return 'Android Web Bridge';
    case 'HUMAN_HANDOFF':
      return 'Human Handoff';
  }
}

function getModelCategoryLabel(cat: ModelRoutingCategory | string | null | undefined): string {
  switch (cat) {
    case 'flash_lite':
      return 'Flash-Lite';
    case 'gemma':
      return 'Gemma';
    case 'vision':
      return 'Gemini Vision';
    case 'advanced':
      return 'Gemini Advanced';
    default:
      return 'Auto';
  }
}

function formatMicroUsd(microUsd: number | undefined | null): string {
  const value = typeof microUsd === 'number' && Number.isFinite(microUsd) ? microUsd : 0;
  return `$${(value / 1_000_000).toFixed(4)}`;
}

function isTerminalStatus(status: MobileAutonomyTaskStatus): boolean {
  return status === 'COMPLETED' || status === 'FAILED' || status === 'CANCELLED';
}

function formatCompactTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return '—';
  return dt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function MobileAutonomyView({
  user,
  skipInitialFetch = false,
  initialTasks,
  initialDetail,
  initialCapabilities,
  initialIntegrations,
  initialSessions,
  initialEnvironments,
}: {
  user: MobileAutonomyUser;
  skipInitialFetch?: boolean;
  initialTasks?: MobileAutonomyTaskRecord[];
  initialDetail?: TaskDetailResponse | null;
  initialCapabilities?: CapabilityRegistryResponse | null;
  initialIntegrations?: OfficialIntegrationRecord[];
  initialSessions?: ConnectedWebSessionRecord[];
  initialEnvironments?: DiscoveredEnvironmentSnapshot | null;
}) {
  const {
    capabilities: bridge,
    canPromptInstall,
    installing,
    promptInstall,
    requestNotificationPermission,
  } = useAndroidWebBridge();

  const [tasks, setTasks] = useState<MobileAutonomyTaskRecord[]>(initialTasks ?? []);
  const [usageSummary, setUsageSummary] = useState({
    totalTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    estimatedCostMicroUsd: 0,
    modelCalls: 0,
    browserActions: 0,
    activeCount: 0,
  });
  const [workerStatus, setWorkerStatus] = useState<WorkerStatusSnapshot | null>(null);
  const [supportedModels, setSupportedModels] = useState<SupportedModelCapability[]>([]);
  const [modelReadiness, setModelReadiness] = useState<ModelRuntimeReadinessReport | null>(
    initialEnvironments?.modelReadiness ?? null,
  );
  const [environments, setEnvironments] = useState<DiscoveredEnvironmentSnapshot | null>(
    initialEnvironments ?? null,
  );
  const [selectedTaskId, setSelectedTaskId] = useState<string>(
    initialDetail?.task.id ?? initialTasks?.[0]?.id ?? '',
  );
  const [taskDetail, setTaskDetail] = useState<TaskDetailResponse | null>(
    initialDetail ?? null,
  );
  const [registry, setRegistry] = useState<CapabilityRegistryResponse | null>(
    initialCapabilities ?? null,
  );
  const [integrations, setIntegrations] = useState<OfficialIntegrationRecord[]>(
    initialIntegrations ?? [],
  );
  const [webSessions, setWebSessions] = useState<ConnectedWebSessionRecord[]>(
    initialSessions ?? [],
  );

  const [loading, setLoading] = useState(!skipInitialFetch);
  const [detailLoading, setDetailLoading] = useState(false);
  const [sseState, setSseState] = useState<'idle' | 'connecting' | 'connected' | 'reconnecting'>('idle');
  const [banner, setBanner] = useState<{ kind: 'ok' | 'err' | 'warn'; text: string } | null>(null);
  const [taskFilter, setTaskFilter] = useState<'all' | 'active' | 'needs_action' | 'done'>('all');
  const [workspaceTab, setWorkspaceTab] = useState<'bridge' | 'integrations' | 'capabilities'>('bridge');

  // Task creation & autonomous workflow form state
  const [composerMode, setComposerMode] = useState<'task' | 'workflow'>('task');
  const [workflowDomainInput, setWorkflowDomainInput] = useState<'AUTO' | WorkflowDomain>('AUTO');
  const [workflowUrlsInput, setWorkflowUrlsInput] = useState('');
  const [workflowGatedAction, setWorkflowGatedAction] = useState(false);
  const [goalInput, setGoalInput] = useState('');
  const [titleInput, setTitleInput] = useState('');
  const [targetUrlInput, setTargetUrlInput] = useState('');
  const [channelInput, setChannelInput] = useState<'AUTO' | ExecutionChannel>('AUTO');
  const [executionModeInput, setExecutionModeInput] = useState<'capability' | 'eren_loop'>('capability');
  const [modelCategoryInput, setModelCategoryInput] = useState<'AUTO' | ModelRoutingCategory>('AUTO');
  const [observationModeInput, setObservationModeInput] = useState<BrowserObservationMode>('adaptive');
  const [maxRuntimeMsInput, setMaxRuntimeMsInput] = useState<number>(3_600_000);
  const [creatingTask, setCreatingTask] = useState(false);
  const [reattachingBrowser, setReattachingBrowser] = useState(false);
  const [recoveringWorkflow, setRecoveringWorkflow] = useState(false);

  // Handoff & Screenshot upload state
  const [handoffNote, setHandoffNote] = useState('');
  const [handoffFile, setHandoffFile] = useState<{
    base64Data: string;
    mimeType: string;
    fileName: string;
    sizeBytes: number;
  } | null>(null);
  const [retentionPolicy, setRetentionPolicy] = useState<
    'ttl_24h' | 'ephemeral_context_only' | 'ttl_7d'
  >('ttl_24h');
  const [submittingHandoff, setSubmittingHandoff] = useState(false);
  const [approvalNote, setApprovalNote] = useState('');
  const [decidingApproval, setDecidingApproval] = useState(false);
  const [uploadingStandaloneArtifact, setUploadingStandaloneArtifact] = useState(false);

  // Integration form state
  const [intProvider, setIntProvider] = useState<
    'instagram_professional' | 'google_workspace' | 'webhook_official'
  >('instagram_professional');
  const [intAccountLabel, setIntAccountLabel] = useState('');
  const [intAccountType, setIntAccountType] = useState('professional_business');
  const [intScopes, setIntScopes] = useState('instagram_basic, instagram_content_publish');
  const [intToken, setIntToken] = useState('');
  const [savingIntegration, setSavingIntegration] = useState(false);

  const [showInstallHelp, setShowInstallHelp] = useState(false);
  const sessionIdRef = useRef<string>(getOrCreateDeviceSessionId());
  const lastSequenceRef = useRef<number>(0);

  const showToast = useCallback((kind: 'ok' | 'err' | 'warn', text: string) => {
    setBanner({ kind, text });
  }, []);

  const refreshAll = useCallback(async () => {
    try {
      const [tasksRes, capRes, modelsRes, envRes, intRes, sessRes] = await Promise.all([
        maFetchJson<{
          tasks: MobileAutonomyTaskRecord[];
          usageSummary: {
            totalTokens: number;
            inputTokens: number;
            outputTokens: number;
            estimatedCostMicroUsd?: number;
            modelCalls?: number;
            browserActions?: number;
            activeCount: number;
          };
          worker?: WorkerStatusSnapshot;
        }>('/api/mobile-autonomy/tasks'),
        maFetchJson<CapabilityRegistryResponse>('/api/mobile-autonomy/capabilities'),
        maFetchJson<{
          models: SupportedModelCapability[];
          readiness?: ModelRuntimeReadinessReport;
          worker?: WorkerStatusSnapshot;
        }>('/api/mobile-autonomy/models').catch(() => ({
          models: [],
          readiness: undefined,
          worker: undefined,
        })),
        maFetchJson<DiscoveredEnvironmentSnapshot>('/api/mobile-autonomy/environments').catch(
          () => null,
        ),
        maFetchJson<{ integrations: OfficialIntegrationRecord[] }>(
          '/api/mobile-autonomy/integrations',
        ),
        maFetchJson<{ sessions: ConnectedWebSessionRecord[] }>(
          '/api/mobile-autonomy/web-sessions',
        ),
      ]);
      setTasks(tasksRes.tasks);
      setUsageSummary({
        totalTokens: tasksRes.usageSummary.totalTokens ?? 0,
        inputTokens: tasksRes.usageSummary.inputTokens ?? 0,
        outputTokens: tasksRes.usageSummary.outputTokens ?? 0,
        estimatedCostMicroUsd: tasksRes.usageSummary.estimatedCostMicroUsd ?? 0,
        modelCalls: tasksRes.usageSummary.modelCalls ?? 0,
        browserActions: tasksRes.usageSummary.browserActions ?? 0,
        activeCount: tasksRes.usageSummary.activeCount ?? 0,
      });
      if (tasksRes.worker ?? modelsRes.worker) {
        setWorkerStatus(tasksRes.worker ?? modelsRes.worker ?? null);
      }
      if (modelsRes.models.length > 0) {
        setSupportedModels(modelsRes.models);
      }
      if (envRes) {
        setEnvironments(envRes);
        setModelReadiness(envRes.modelReadiness);
      } else if (modelsRes.readiness) {
        setModelReadiness(modelsRes.readiness);
      }
      setRegistry(capRes);
      setIntegrations(intRes.integrations);
      setWebSessions(sessRes.sessions);
      setSelectedTaskId((current) => {
        if (current && tasksRes.tasks.some((t) => t.id === current)) return current;
        return tasksRes.tasks[0]?.id ?? '';
      });
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : 'Failed to load Mobile Autonomy state.');
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  const loadTaskDetail = useCallback(async (taskId: string) => {
    if (!taskId) {
      setTaskDetail(null);
      return;
    }
    setDetailLoading(true);
    try {
      const detail = await maFetchJson<TaskDetailResponse>(
        `/api/mobile-autonomy/tasks/${encodeURIComponent(taskId)}`,
      );
      const maxSeq = detail.events.reduce((m, ev) => Math.max(m, ev.sequence), 0);
      lastSequenceRef.current = Math.max(lastSequenceRef.current, maxSeq);
      setTaskDetail(detail);
      setTasks((prev) =>
        prev.map((t) => (t.id === detail.task.id ? detail.task : t)),
      );
    } catch (err) {
      if (err instanceof MobileAutonomyHttpError && err.status === 404) {
        setTaskDetail(null);
      }
    } finally {
      setDetailLoading(false);
    }
  }, []);

  const syncWebSessionHeartbeat = useCallback(async () => {
    if (skipInitialFetch) return;
    try {
      const res = await maFetchJson<{ session: ConnectedWebSessionRecord }>(
        '/api/mobile-autonomy/web-sessions/heartbeat',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sessionId: sessionIdRef.current,
            deviceLabel: bridge.isStandalonePwa
              ? 'Cosmic Agent PWA'
              : bridge.isAndroidChrome
                ? 'Android Chrome'
                : 'Desktop Browser',
            platform: bridge.platform,
            pwaInstalled: bridge.isStandalonePwa,
            displayMode: bridge.displayMode,
            capabilities: buildWebSessionCapabilitiesPayload(bridge),
          }),
        },
      );
      setWebSessions((prev) => {
        const others = prev.filter((s) => s.id !== res.session.id);
        return [res.session, ...others];
      });
    } catch {
      // Non-fatal background session sync
    }
  }, [bridge, skipInitialFetch]);

  useEffect(() => {
    if (skipInitialFetch) return;
    void refreshAll();
    void syncWebSessionHeartbeat();
  }, [refreshAll, skipInitialFetch, syncWebSessionHeartbeat]);

  // Automatic background/offline reconnection resync for Android Chrome & PWA standalone tabs
  useEffect(() => {
    if (skipInitialFetch || typeof window === 'undefined' || typeof document === 'undefined') {
      return;
    }
    const handleResync = () => {
      if (document.visibilityState === 'hidden') return;
      void refreshAll();
      void syncWebSessionHeartbeat();
      if (selectedTaskId) {
        void loadTaskDetail(selectedTaskId);
      }
    };
    window.addEventListener('online', handleResync);
    document.addEventListener('visibilitychange', handleResync);
    return () => {
      window.removeEventListener('online', handleResync);
      document.removeEventListener('visibilitychange', handleResync);
    };
  }, [loadTaskDetail, refreshAll, selectedTaskId, skipInitialFetch, syncWebSessionHeartbeat]);

  // Check if Cosmic Agent received a shared screenshot or link via Android Web Share Target
  useEffect(() => {
    if (skipInitialFetch || typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    if (params.get('shared') !== '1' && params.get('shareTarget') !== '1') return;

    void consumePendingShareTarget().then((shared) => {
      if (!shared) return;
      if (shared.url) {
        setTargetUrlInput((cur) => cur || shared.url);
      }
      if (shared.title || shared.text) {
        setGoalInput((cur) =>
          cur || [shared.title, shared.text].filter(Boolean).join(' — '),
        );
      }
      if (shared.base64Data && shared.mimeType) {
        setHandoffFile({
          base64Data: shared.base64Data,
          mimeType: shared.mimeType,
          fileName: shared.fileName || 'shared-screenshot.png',
          sizeBytes: Math.round((shared.base64Data.length * 3) / 4),
        });
        showToast(
          'ok',
          `Loaded shared ${shared.fileName || 'context'} from Android Share Sheet.`,
        );
      }
    });
  }, [showToast, skipInitialFetch]);

  useEffect(() => {
    if (skipInitialFetch) return;
    if (!selectedTaskId) {
      setTaskDetail(null);
      return;
    }
    void loadTaskDetail(selectedTaskId);
  }, [loadTaskDetail, selectedTaskId, skipInitialFetch]);

  // Live authenticated fetch-based SSE updates with Last-Event-ID auto-reconnect
  useEffect(() => {
    if (skipInitialFetch || !selectedTaskId) {
      setSseState('idle');
      return;
    }
    lastSequenceRef.current = 0;
    const controller = new AbortController();
    let refreshTimer: number | null = null;
    let reconnectTimer: number | null = null;
    let reconnectAttempt = 0;

    const scheduleRefresh = () => {
      if (controller.signal.aborted) return;
      if (refreshTimer !== null) window.clearTimeout(refreshTimer);
      refreshTimer = window.setTimeout(() => {
        if (!controller.signal.aborted) {
          void loadTaskDetail(selectedTaskId);
        }
      }, 150);
    };

    const connectSse = async () => {
      if (controller.signal.aborted) return;
      setSseState(reconnectAttempt > 0 ? 'reconnecting' : 'connecting');
      try {
        const afterSeq = lastSequenceRef.current;
        const headers: Record<string, string> = { Accept: 'text/event-stream' };
        if (afterSeq > 0) {
          headers['Last-Event-ID'] = String(afterSeq);
        }
        const query = afterSeq > 0 ? `?afterSequence=${afterSeq}` : '';
        const res = await fetch(
          `/api/mobile-autonomy/tasks/${encodeURIComponent(selectedTaskId)}/events${query}`,
          withSessionInit({
            headers,
            signal: controller.signal,
          }),
        );
        if (!res.ok || !res.body) {
          throw new Error(`SSE HTTP ${res.status}`);
        }
        setSseState('connected');
        reconnectAttempt = 0;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (!controller.signal.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split('\n\n');
          buffer = frames.pop() ?? '';
          for (const frame of frames) {
            const lines = frame.split('\n');
            const idLine = lines.find((line) => line.startsWith('id:'));
            const eventLine = lines.find((line) => line.startsWith('event:'));
            const seq = idLine ? Number.parseInt(idLine.slice(3).trim(), 10) : NaN;
            if (Number.isFinite(seq) && seq > lastSequenceRef.current) {
              lastSequenceRef.current = seq;
            }
            const eventName = eventLine ? eventLine.slice(6).trim() : '';
            if (eventName && eventName !== 'snapshot_event') {
              scheduleRefresh();
            }
          }
        }
      } catch {
        // Expected on abort/unmount or transient disconnect
      }

      if (!controller.signal.aborted && reconnectAttempt < 5) {
        reconnectAttempt += 1;
        setSseState('reconnecting');
        const delayMs = Math.min(8000, 1000 * 2 ** (reconnectAttempt - 1));
        reconnectTimer = window.setTimeout(() => {
          void connectSse();
        }, delayMs);
      } else if (!controller.signal.aborted) {
        setSseState('idle');
      }
    };

    void connectSse();
    return () => {
      controller.abort();
      if (refreshTimer !== null) window.clearTimeout(refreshTimer);
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
    };
  }, [loadTaskDetail, selectedTaskId, skipInitialFetch]);

  const filteredTasks = useMemo(() => {
    return tasks.filter((t) => {
      if (taskFilter === 'active') return !isTerminalStatus(t.status);
      if (taskFilter === 'needs_action') {
        return (
          t.status === 'WAITING_FOR_USER' ||
          t.status === 'WAITING_FOR_APPROVAL' ||
          t.status === 'RECOVERY_PENDING'
        );
      }
      if (taskFilter === 'done') return isTerminalStatus(t.status);
      return true;
    });
  }, [taskFilter, tasks]);

  const needsActionCount = useMemo(
    () =>
      tasks.filter(
        (t) =>
          t.status === 'WAITING_FOR_USER' ||
          t.status === 'WAITING_FOR_APPROVAL' ||
          t.status === 'RECOVERY_PENDING',
      ).length,
    [tasks],
  );

  const handleCreateTask = async (event: FormEvent) => {
    event.preventDefault();
    const goal = goalInput.trim();
    if (!goal) {
      showToast('err', 'Enter a task goal to launch an Eren run.');
      return;
    }
    setCreatingTask(true);
    try {
      const surface: 'pwa' | 'website' =
        bridge.isStandalonePwa || bridge.isAndroidChrome ? 'pwa' : 'website';
      const primaryUrl = targetUrlInput.trim();
      const parsedUrls = workflowUrlsInput
        .split(/[\s,\n]+/)
        .map((u) => u.trim())
        .filter(Boolean);
      if (primaryUrl && !parsedUrls.includes(primaryUrl)) {
        parsedUrls.unshift(primaryUrl);
      }

      const routingHints: string[] = [];
      if (titleInput.trim()) routingHints.push(`Title: ${titleInput.trim()}`);
      if (composerMode === 'workflow') {
        routingHints.push('Use multi-step autonomous workflow orchestration if needed.');
        if (workflowDomainInput !== 'AUTO') {
          routingHints.push(`Domain hint: ${workflowDomainInput}.`);
        }
        if (parsedUrls.length > 0) {
          routingHints.push(`Target URLs: ${parsedUrls.join(', ')}`);
        }
        if (workflowGatedAction) {
          routingHints.push('Require explicit approval before publishing or sending.');
        }
      } else {
        if (channelInput !== 'AUTO') {
          routingHints.push(`Preferred environment hint: ${channelInput}.`);
        }
        if (primaryUrl) {
          routingHints.push(`Target URL: ${primaryUrl}`);
        }
      }

      const unifiedPrompt =
        routingHints.length > 0 ? `${goal}\n\n[${routingHints.join(' ')}]` : goal;

      const erenRes = await maFetchJson<{
        sessionId: string;
        status: string;
        session?: {
          id?: string;
          summary?: string;
          executionGate?: {
            executionAllowed?: boolean;
            requiresClarification?: boolean;
            clarifyingQuestion?: string | null;
          };
        };
        syncedAutonomyTask?: { task: MobileAutonomyTaskRecord };
      }>('/api/eren/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          task: unifiedPrompt,
          syncAutonomyTask: true,
          sourceSurface: surface,
          ...(composerMode === 'workflow'
            ? {
                workflowSpec: {
                  title: titleInput.trim() || undefined,
                  objective: goal,
                  domain: workflowDomainInput === 'AUTO' ? undefined : workflowDomainInput,
                  urls: parsedUrls.length > 0 ? parsedUrls : undefined,
                  targetUrl: primaryUrl || parsedUrls[0] || undefined,
                  publishRequested: workflowGatedAction,
                  sendRequested: workflowGatedAction,
                  maxRuntimeMs: maxRuntimeMsInput,
                  autoExecute: true,
                },
              }
            : {}),
        }),
      });

      const syncedTask = erenRes.syncedAutonomyTask?.task;
      setGoalInput('');
      setTitleInput('');
      setTargetUrlInput('');
      setWorkflowUrlsInput('');

      if (syncedTask?.id) {
        setSelectedTaskId(syncedTask.id);
        await refreshAll();
        await loadTaskDetail(syncedTask.id);
        showToast(
          'ok',
          `Routed via Eren (${erenRes.sessionId}) -> Task ${syncedTask.id} (${formatStatusLabel(syncedTask.status)}).`,
        );
      } else {
        await refreshAll();
        const gate = erenRes.session?.executionGate;
        if (gate?.requiresClarification) {
          showToast(
            'ok',
            gate.clarifyingQuestion ||
              `Eren session ${erenRes.sessionId} asked for clarification before starting execution.`,
          );
        } else {
          showToast(
            'ok',
            `Handled conversationally by Eren session ${erenRes.sessionId} (no unnecessary autonomy task created).`,
          );
        }
      }
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : 'Failed to route request to Eren.');
    } finally {
      setCreatingTask(false);
    }
  };

  const handleRecoverWorkflow = async (workflowId: string, taskId: string) => {
    setRecoveringWorkflow(true);
    try {
      await maFetchJson(`/api/mobile-autonomy/workflows/${encodeURIComponent(workflowId)}/recover`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      await refreshAll();
      await loadTaskDetail(taskId);
      showToast('ok', 'Workflow recovered from durable checkpoint.');
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : 'Workflow recovery failed.');
    } finally {
      setRecoveringWorkflow(false);
    }
  };

  const handleReattachBrowser = async (taskId: string) => {
    setReattachingBrowser(true);
    try {
      await maFetchJson(`/api/mobile-autonomy/tasks/${encodeURIComponent(taskId)}/browser/reattach`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      await loadTaskDetail(taskId);
      showToast('ok', 'Cloud Browser session reattached with encrypted storage state.');
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : 'Failed to reattach Cloud Browser session.');
    } finally {
      setReattachingBrowser(false);
    }
  };

  const handleTaskAction = async (
    taskId: string,
    action: 'pause' | 'resume' | 'cancel' | 'advance',
  ) => {
    try {
      await maFetchJson(`/api/mobile-autonomy/tasks/${encodeURIComponent(taskId)}/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      await refreshAll();
      await loadTaskDetail(taskId);
      showToast('ok', `Task action '${action}' applied.`);
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : `Failed to ${action} task.`);
    }
  };

  const handleApprovalDecision = async (approved: boolean) => {
    if (!taskDetail) return;
    setDecidingApproval(true);
    try {
      await maFetchJson(
        `/api/mobile-autonomy/tasks/${encodeURIComponent(taskDetail.task.id)}/approve`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            approved,
            note: approvalNote.trim() || undefined,
            expectedParamsHash: taskDetail.task.pendingApproval?.paramsHash,
          }),
        },
      );
      setApprovalNote('');
      await refreshAll();
      await loadTaskDetail(taskDetail.task.id);
      showToast('ok', approved ? 'Approval granted; task resumed.' : 'Approval rejected; task cancelled.');
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : 'Approval action failed.');
    } finally {
      setDecidingApproval(false);
    }
  };

  const handleSelectScreenshot = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    try {
      const encoded = await readImageFileAsBase64(file);
      setHandoffFile(encoded);
      showToast('ok', `Attached ${encoded.fileName} (${Math.round(encoded.sizeBytes / 1024)} KB).`);
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : 'Invalid screenshot file.');
    }
  };

  const handleResumeHandoff = async (event: FormEvent, explicitSelection?: string) => {
    event.preventDefault();
    if (!taskDetail) return;
    const chosen = explicitSelection?.trim();
    if (!chosen && !handoffNote.trim() && !handoffFile) {
      showToast('err', 'Provide a confirmation note, pick a candidate, or attach a screenshot to resume the handoff.');
      return;
    }
    setSubmittingHandoff(true);
    try {
      await maFetchJson(
        `/api/mobile-autonomy/tasks/${encodeURIComponent(taskDetail.task.id)}/handoff/resume`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            note: chosen || handoffNote.trim() || undefined,
            selectedOption: chosen || undefined,
            screenshotBase64: handoffFile?.base64Data,
            screenshotMime: handoffFile?.mimeType,
            retentionPolicy,
          }),
        },
      );
      setHandoffNote('');
      setHandoffFile(null);
      await refreshAll();
      await loadTaskDetail(taskDetail.task.id);
      showToast('ok', 'Human handoff verified and task resumed.');
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : 'Failed to resume handoff.');
    } finally {
      setSubmittingHandoff(false);
    }
  };

  const handleStandaloneArtifactUpload = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || !taskDetail) return;
    setUploadingStandaloneArtifact(true);
    try {
      const encoded = await readImageFileAsBase64(file);
      await maFetchJson(
        `/api/mobile-autonomy/tasks/${encodeURIComponent(taskDetail.task.id)}/artifacts`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            base64Data: encoded.base64Data,
            mimeType: encoded.mimeType,
            retentionPolicy,
            kind: 'screenshot',
          }),
        },
      );
      await loadTaskDetail(taskDetail.task.id);
      showToast('ok', 'Screenshot analyzed, sensitive text redacted, and attached.');
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : 'Screenshot upload failed.');
    } finally {
      setUploadingStandaloneArtifact(false);
    }
  };

  const handleDeleteArtifact = async (artifactId: string) => {
    if (!taskDetail) return;
    try {
      await maFetchJson(`/api/mobile-autonomy/artifacts/${encodeURIComponent(artifactId)}`, {
        method: 'DELETE',
      });
      await loadTaskDetail(taskDetail.task.id);
      showToast('ok', 'Visual context artifact deleted.');
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : 'Failed to delete artifact.');
    }
  };

  const handleSaveIntegration = async (event: FormEvent) => {
    event.preventDefault();
    setSavingIntegration(true);
    try {
      await maFetchJson<{ integration: OfficialIntegrationRecord }>(
        '/api/mobile-autonomy/integrations',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            provider: intProvider,
            accountLabel: intAccountLabel.trim() || intProvider,
            accountType: intProvider === 'instagram_professional' ? intAccountType : 'standard',
            scopes: intScopes
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean),
            accessToken: intToken.trim() || undefined,
          }),
        },
      );
      setIntToken('');
      await refreshAll();
      showToast('ok', `Saved ${intProvider} official integration (secret encrypted at rest).`);
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : 'Failed to configure integration.');
    } finally {
      setSavingIntegration(false);
    }
  };

  const handleDisconnectIntegration = async (provider: string) => {
    try {
      await maFetchJson(`/api/mobile-autonomy/integrations/${encodeURIComponent(provider)}`, {
        method: 'DELETE',
      });
      await refreshAll();
      showToast('ok', `Disconnected ${provider}.`);
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : 'Disconnect failed.');
    }
  };

  const handleRevokeSession = async (sessionId: string) => {
    try {
      await maFetchJson(`/api/mobile-autonomy/web-sessions/${encodeURIComponent(sessionId)}`, {
        method: 'DELETE',
      });
      await refreshAll();
      showToast('ok', 'Revoked connected web session.');
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : 'Failed to revoke session.');
    }
  };

  const activeTask = taskDetail?.task ?? null;

  return (
    <div className="ma-page" data-testid="page-mobile-autonomy">
      <header className="ak-header ma-header">
        <div className="ak-header-left">
          <Link href="/" className="ak-secondary-btn ma-back-link" data-testid="link-back-cosmic">
            <AppIcon name="chrome.back" size={15} />
            <span>Cosmic Agent</span>
          </Link>
          <div className="ak-title-group">
            <div className="ak-header-mark">
              <AppIcon name="chrome.smartphone" size={18} />
            </div>
            <div className="ak-title-copy">
              <span className="repo-kicker">
                <AppIcon name="chrome.globe" size={12} />
                <span className="ak-kicker-text">
                  Eren Unified Runtime · HTTPS &amp; Android Chrome PWA · {user.email}
                </span>
              </span>
              <h1>Mobile Autonomy Console</h1>
            </div>
          </div>
        </div>

        <div className="ak-header-right">
          <Link
            href="/?mode=eren"
            className="ak-secondary-btn"
            data-testid="link-ma-eren-workspace"
          >
            <AppIcon name="chrome.arrowLeft" size={14} />
            <span>Eren Workspace</span>
          </Link>
          <Link
            href="/eren/live"
            className="ak-secondary-btn"
            data-testid="link-ma-live-cockpit"
          >
            <AppIcon name="chrome.eye" size={14} />
            <span>Live Cockpit</span>
          </Link>
          {!bridge.online && (
            <span className="ma-offline-indicator" data-testid="status-offline">
              <AppIcon name="states.offline" size={14} />
              <span>Offline</span>
            </span>
          )}
          {bridge.isStandalonePwa ? (
            <span className="ma-pwa-badge is-installed" data-testid="status-pwa-installed">
              <AppIcon name="chrome.checkCircle" size={14} />
              <span>PWA Standalone</span>
            </span>
          ) : canPromptInstall ? (
            <button
              type="button"
              className="ak-primary-btn"
              disabled={installing}
              onClick={() => void promptInstall()}
              data-testid="button-install-pwa"
            >
              <AppIcon name="chrome.download" size={14} />
              <span>{installing ? 'Installing…' : 'Install PWA'}</span>
            </button>
          ) : (
            <button
              type="button"
              className="ak-secondary-btn"
              onClick={() => setShowInstallHelp((v) => !v)}
              data-testid="button-pwa-install-guide"
            >
              <AppIcon name="chrome.smartphone" size={14} />
              <span>Android Install</span>
            </button>
          )}
        </div>
      </header>

      <main className="ma-container">
        {banner && (
          <div
            className={`ma-banner is-${banner.kind}`}
            role="status"
            data-testid="ma-banner"
          >
            <span>{banner.text}</span>
            <button
              type="button"
              className="ma-banner-close"
              onClick={() => setBanner(null)}
              aria-label="Dismiss notification"
            >
              <AppIcon name="chrome.close" size={14} />
            </button>
          </div>
        )}

        {showInstallHelp && (
          <section className="ma-card ma-install-guide" data-testid="section-pwa-install-guide">
            <div className="ma-card-head">
              <strong>Install Cosmic Agent on Android Chrome</strong>
              <button
                type="button"
                className="ma-ghost-btn"
                onClick={() => setShowInstallHelp(false)}
              >
                Close
              </button>
            </div>
            <p className="ma-muted">
              Open Cosmic Agent over HTTPS in Android Chrome, tap the browser menu (⋮) and choose{' '}
              <strong>Install app</strong> or <strong>Add to Home screen</strong>. Installing the PWA
              enables standalone home-screen launch and Android Share Target screenshot handoffs; it
              does <strong>not</strong> grant background native-app control or unrestricted device permissions.
            </p>
          </section>
        )}

        {/* KPI Overview Strip */}
        <section className="ma-kpi-grid" aria-label="Autonomy telemetry">
          <article className="ma-kpi-card">
            <span className="ma-kpi-label">Active Tasks</span>
            <strong className="ma-kpi-value" data-testid="kpi-active-tasks">
              {usageSummary.activeCount}
            </strong>
            <small className="ma-kpi-sub">{tasks.length} total durable runs</small>
          </article>
          <article className="ma-kpi-card">
            <span className="ma-kpi-label">Needs Action</span>
            <strong className="ma-kpi-value" data-testid="kpi-needs-action">
              {needsActionCount}
            </strong>
            <small className="ma-kpi-sub">Handoffs &amp; approvals waiting</small>
          </article>
          <article className="ma-kpi-card">
            <span className="ma-kpi-label">Tokens &amp; Est. Cost</span>
            <strong className="ma-kpi-value ma-tabular" data-testid="kpi-tokens-used">
              {usageSummary.totalTokens.toLocaleString()}
            </strong>
            <small className="ma-kpi-sub ma-tabular">
              {usageSummary.inputTokens} in · {usageSummary.outputTokens} out ·{' '}
              {formatMicroUsd(usageSummary.estimatedCostMicroUsd)}
            </small>
          </article>
          <article className="ma-kpi-card">
            <span className="ma-kpi-label">Worker &amp; Sessions</span>
            <strong className="ma-kpi-value ma-tabular" data-testid="kpi-connected-sessions">
              {webSessions.length}
            </strong>
            <small className="ma-kpi-sub" data-testid="kpi-worker-status">
              {workerStatus
                ? workerStatus.running
                  ? `Worker active (${workerStatus.activeTaskIds.length} running)`
                  : 'Worker idle'
                : bridge.isStandalonePwa
                  ? 'PWA standalone active'
                  : bridge.isAndroidChrome
                    ? 'Android Chrome active'
                    : 'Web session active'}
            </small>
          </article>
        </section>

        {/* Unified Execution Environments & Model Readiness */}
        {(environments || modelReadiness) && (
          <section
            className="ma-card"
            data-testid="execution-environments-panel"
            aria-label="Execution environments"
          >
            <div className="ma-card-head">
              <div>
                <h2>Unified Execution Environments</h2>
                <p className="ma-muted">
                  Capability discovery selects Cloud Browser for public web automation, Android Web Bridge only for supported PWA APIs, Official APIs when eligible, and Human Handoff for authentication or ambiguous candidates.
                </p>
              </div>
              {modelReadiness && (
                <span
                  className={`ma-verification-tag ${modelReadiness.available ? '' : 'is-warn'}`}
                  data-testid="model-readiness-badge"
                >
                  {modelReadiness.available
                    ? `Gemini/Gemma Ready (${modelReadiness.credentialSource || modelReadiness.keySource || 'configured'})`
                    : `${modelReadiness.errorCode || 'MISSING_MODEL_CREDENTIALS'}`}
                </span>
              )}
            </div>
            {modelReadiness && !modelReadiness.available && (
              <p className="ma-muted" data-testid="model-readiness-notice">
                {modelReadiness.message ||
                  modelReadiness.reason ||
                  'Gemini / Gemma API credentials are not configured in user vault or server environment.'}
              </p>
            )}
            {modelReadiness?.tiers && (
              <div className="ma-artifact-meta ma-tabular" data-testid="model-readiness-tiers">
                {(['gemma', 'flash_lite', 'vision', 'advanced'] as const).map((tierKey) => {
                  const tier = modelReadiness.tiers?.[tierKey];
                  if (!tier) return null;
                  return (
                    <span key={tierKey}>
                      {getModelCategoryLabel(tierKey)}: <strong>{tier.modelId}</strong> ({tier.ready ? 'ready' : 'credentials needed'})
                    </span>
                  );
                })}
              </div>
            )}
            {environments && (
              <div className="ma-env-grid">
                {environments.environmentList.map((env) => (
                  <article
                    key={env.environment}
                    className="ma-subpanel"
                    data-testid={`env-card-${env.environment}`}
                  >
                    <div className="ma-artifact-top">
                      <strong>{env.label}</strong>
                      <span className="ma-verification-tag">{env.healthStatus}</span>
                    </div>
                    <small className="ma-muted">{env.sessionAvailability.detail}</small>
                    <div className="ma-artifact-meta ma-tabular">
                      <span>Supported: {env.supportedCapabilities.length}</span>
                      <span>·</span>
                      <span>Blocked: {env.unsupportedCapabilities.length}</span>
                      <span>·</span>
                      <span>Screenshots: {env.screenshotAvailability ? 'Yes' : 'No'}</span>
                    </div>
                  </article>
                ))}
              </div>
            )}
          </section>
        )}

        {/* New Autonomy Task / Workflow Composer */}
        <section className="ma-card ma-composer-card">
          <div className="ma-card-head">
            <div>
              <h2>Eren Task &amp; Workflow Bridge</h2>
              <p className="ma-muted">
                Eren owns all planning, routing, and execution across Cloud Browser, Official Integrations, MCP, Android Web Bridge, and Human Handoff.
              </p>
            </div>
          </div>
          <form className="ma-composer-form" onSubmit={handleCreateTask} data-testid="form-create-task">
            <div className="ma-form-row">
              <label className="ma-field">
                <span>Run Mode</span>
                <select
                  value={composerMode}
                  onChange={(e) =>
                    setComposerMode(e.target.value === 'workflow' ? 'workflow' : 'task')
                  }
                  data-testid="select-run-mode"
                >
                  <option value="task">Single Autonomy Task</option>
                  <option value="workflow">Autonomous Workflow (DAG)</option>
                </select>
              </label>
              <label className="ma-field ma-field-grow">
                <span>{composerMode === 'workflow' ? 'Workflow Objective' : 'Goal'}</span>
                <input
                  type="text"
                  value={goalInput}
                  onChange={(e) => setGoalInput(e.target.value)}
                  placeholder={
                    composerMode === 'workflow'
                      ? 'e.g. Compare vendor docs and flag contradictions, or prepare gated content calendar'
                      : 'e.g. Inspect https://example.com or publish Instagram post via handoff'
                  }
                  data-testid="input-task-goal"
                />
              </label>
              {composerMode === 'task' ? (
                <label className="ma-field">
                  <span>Channel</span>
                  <select
                    value={channelInput}
                    onChange={(e) => setChannelInput(e.target.value as 'AUTO' | ExecutionChannel)}
                    data-testid="select-task-channel"
                  >
                    <option value="AUTO">Auto-Route</option>
                    <option value="CLOUD_BROWSER">Cloud Browser</option>
                    <option value="OFFICIAL_API">Official API</option>
                    <option value="ANDROID_WEB_BRIDGE">Android Web Bridge</option>
                    <option value="HUMAN_HANDOFF">Human Handoff</option>
                  </select>
                </label>
              ) : (
                <label className="ma-field">
                  <span>Workflow Domain</span>
                  <select
                    value={workflowDomainInput}
                    onChange={(e) =>
                      setWorkflowDomainInput(e.target.value as 'AUTO' | WorkflowDomain)
                    }
                    data-testid="select-workflow-domain"
                  >
                    <option value="AUTO">Auto-Detect</option>
                    <option value="research">Research &amp; Compare</option>
                    <option value="content_creation">Content Prep &amp; Publish</option>
                    <option value="communication">Comms Triage &amp; Reply</option>
                    <option value="productivity">Productivity (Workspace)</option>
                    <option value="general_web">General Web</option>
                  </select>
                </label>
              )}
            </div>

            {composerMode === 'workflow' ? (
              <div className="ma-form-row">
                <label className="ma-field ma-field-grow">
                  <span>Source / Target URLs (comma or newline separated)</span>
                  <input
                    type="text"
                    value={workflowUrlsInput}
                    onChange={(e) => setWorkflowUrlsInput(e.target.value)}
                    placeholder="https://source-a.example, https://source-b.example"
                    data-testid="input-workflow-urls"
                  />
                </label>
                <label className="ma-field ma-checkbox-field">
                  <span>High-Risk Gate</span>
                  <span className="ma-checkbox-label">
                    <input
                      type="checkbox"
                      checked={workflowGatedAction}
                      onChange={(e) => setWorkflowGatedAction(e.target.checked)}
                      data-testid="checkbox-workflow-gated-action"
                    />
                    <span>Gate publish / send for approval</span>
                  </span>
                </label>
              </div>
            ) : (
              <div className="ma-form-row">
                <label className="ma-field">
                  <span>Execution Mode</span>
                  <select
                    value={executionModeInput}
                    onChange={(e) =>
                      setExecutionModeInput(
                        e.target.value === 'eren_loop' ? 'eren_loop' : 'capability',
                      )
                    }
                    data-testid="select-execution-mode"
                  >
                    <option value="capability">Capability Runner</option>
                    <option value="eren_loop">Autonomous Eren Loop</option>
                  </select>
                </label>
                <label className="ma-field">
                  <span>Model Routing</span>
                  <select
                    value={modelCategoryInput}
                    onChange={(e) =>
                      setModelCategoryInput(e.target.value as 'AUTO' | ModelRoutingCategory)
                    }
                    data-testid="select-model-category"
                  >
                    <option value="AUTO">Auto-Select (Router)</option>
                    <option value="flash_lite">Gemini Flash-Lite</option>
                    <option value="gemma">Gemma</option>
                    <option value="vision">Gemini Vision</option>
                    <option value="advanced">Gemini Advanced</option>
                  </select>
                </label>
                <label className="ma-field">
                  <span>Observation Mode</span>
                  <select
                    value={observationModeInput}
                    onChange={(e) =>
                      setObservationModeInput(e.target.value as BrowserObservationMode)
                    }
                    data-testid="select-observation-mode"
                  >
                    <option value="adaptive">Adaptive DOM-First</option>
                    <option value="full_visual">Full Visual</option>
                    <option value="dom_only">DOM Only</option>
                  </select>
                </label>
                <label className="ma-field">
                  <span>Max Runtime</span>
                  <select
                    value={String(maxRuntimeMsInput)}
                    onChange={(e) => setMaxRuntimeMsInput(Number(e.target.value) || 3_600_000)}
                    data-testid="select-max-runtime"
                  >
                    <option value="900000">15 minutes</option>
                    <option value="3600000">1 hour</option>
                    <option value="14400000">4 hours</option>
                  </select>
                </label>
              </div>
            )}

            <div className="ma-form-row">
              <label className="ma-field">
                <span>Title (optional)</span>
                <input
                  type="text"
                  value={titleInput}
                  onChange={(e) => setTitleInput(e.target.value)}
                  placeholder="Short label"
                  data-testid="input-task-title"
                />
              </label>
              <label className="ma-field ma-field-grow">
                <span>Primary URL / Safe Handoff URI (optional)</span>
                <input
                  type="text"
                  value={targetUrlInput}
                  onChange={(e) => setTargetUrlInput(e.target.value)}
                  placeholder="https://... or mailto:..."
                  data-testid="input-task-url"
                />
              </label>
              <div className="ma-form-submit">
                <button
                  type="submit"
                  className="ak-primary-btn"
                  disabled={creatingTask}
                  data-testid="button-launch-task"
                >
                  <AppIcon name="chrome.play" size={14} />
                  <span>
                    {creatingTask
                      ? 'Planning…'
                      : composerMode === 'workflow'
                        ? 'Launch Workflow'
                        : 'Launch Task'}
                  </span>
                </button>
              </div>
            </div>
          </form>
        </section>

        {/* Primary Split Workspace: Tasks + Detail Trace */}
        <section className="ma-workspace-grid">
          <div className="ma-card ma-task-list-card">
            <div className="ma-card-head">
              <h2>Autonomy Tasks</h2>
              <div className="ma-filter-tabs" role="tablist" aria-label="Filter tasks">
                {(
                  [
                    ['all', 'All'],
                    ['active', 'Active'],
                    ['needs_action', 'Action'],
                    ['done', 'Finished'],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    role="tab"
                    aria-selected={taskFilter === key}
                    className={`ma-tab-btn ${taskFilter === key ? 'is-active' : ''}`}
                    onClick={() => setTaskFilter(key)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            {loading ? (
              <div className="ma-empty-state">
                <AnimatedIcon name="states.running" state="running" mode="loop" size={18} />
                <span>Loading durable task store…</span>
              </div>
            ) : filteredTasks.length === 0 ? (
              <div className="ma-empty-state" data-testid="empty-tasks">
                <AppIcon name="empty" size={20} />
                <span>No tasks match this filter yet. Launch an autonomy task above.</span>
              </div>
            ) : (
              <ul className="ma-task-list" data-testid="task-list">
                {filteredTasks.map((task) => {
                  const tone = getStatusTone(task.status);
                  const selected = task.id === selectedTaskId;
                  return (
                    <li
                      key={task.id}
                      className={`ma-task-item ${selected ? 'is-selected' : ''}`}
                      data-testid={`task-card-${task.id}`}
                    >
                      <button
                        type="button"
                        className="ma-task-select"
                        onClick={() => setSelectedTaskId(task.id)}
                      >
                        <div className="ma-task-top">
                          <span className={`ma-status-dot is-${tone}`} />
                          <strong className="ma-task-title">{task.title}</strong>
                          {(task.sourceSurface || task.source_surface) && (
                            <span
                              className="ma-surface-tag"
                              data-testid={`task-surface-${task.id}`}
                            >
                              {task.sourceSurface || task.source_surface}
                            </span>
                          )}
                          <span className="ma-verification-tag">
                            {task.verificationStatus}
                          </span>
                        </div>
                        <div className="ma-task-meta">
                          <span>{formatStatusLabel(task.status)}</span>
                          <span>·</span>
                          <span>{getChannelLabel(task.channel)}</span>
                          <span>·</span>
                          <span className="ma-tabular">
                            step {task.stepCount}/{task.maxSteps}
                          </span>
                          <span>·</span>
                          <span className="ma-tabular">
                            {task.tokensUsed}/{task.tokenBudget} tok
                          </span>
                        </div>
                      </button>

                      {!isTerminalStatus(task.status) && (
                        <div className="ma-task-quick-actions">
                          {task.status === 'PAUSED' ? (
                            <button
                              type="button"
                              className="ma-icon-action"
                              title="Resume task"
                              onClick={() => void handleTaskAction(task.id, 'resume')}
                              data-testid={`button-resume-${task.id}`}
                            >
                              <AppIcon name="chrome.play" size={14} />
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="ma-icon-action"
                              title="Pause task"
                              onClick={() => void handleTaskAction(task.id, 'pause')}
                              data-testid={`button-pause-${task.id}`}
                            >
                              <AppIcon name="chrome.pause" size={14} />
                            </button>
                          )}
                          <button
                            type="button"
                            className="ma-icon-action is-danger"
                            title="Cancel task"
                            onClick={() => void handleTaskAction(task.id, 'cancel')}
                            data-testid={`button-cancel-${task.id}`}
                          >
                            <AppIcon name="chrome.stop" size={14} />
                          </button>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          <div className="ma-card ma-detail-card" data-testid="task-detail-panel">
            {!activeTask ? (
              <div className="ma-empty-state">
                <AppIcon name="chrome.dashboard" size={20} />
                <span>Select a task to inspect its Action Trace, Checkpoints, Handoffs, and Visual Context.</span>
              </div>
            ) : (
              <div className="ma-detail-body">
                <div className="ma-detail-header">
                  <div>
                    <div className="ma-detail-kicker">
                      <span>{getChannelLabel(activeTask.selectedEnvironment || activeTask.channel)}</span>
                      {(activeTask.sourceSurface || activeTask.source_surface) && (
                        <>
                          <span>·</span>
                          <span className="ma-surface-tag" data-testid="detail-source-surface">
                            from {activeTask.sourceSurface || activeTask.source_surface}
                          </span>
                        </>
                      )}
                      <span>·</span>
                      <span>{activeTask.capabilityId}</span>
                      {activeTask.executionId && (
                        <>
                          <span>·</span>
                          <span className="ma-tabular">{activeTask.executionId}</span>
                        </>
                      )}
                      <span>·</span>
                      <span>
                        {getModelCategoryLabel(activeTask.modelCategory)}
                        {activeTask.activeModelId ? ` (${activeTask.activeModelId})` : ''}
                      </span>
                      <span>·</span>
                      <span className="ma-verification-tag">{activeTask.verificationStatus}</span>
                      {activeTask.erenSessionId && (
                        <>
                          <span>·</span>
                          <Link
                            href="/?mode=eren"
                            className="ma-surface-tag"
                            data-testid="detail-eren-session-link"
                          >
                            Eren {activeTask.erenSessionId.slice(0, 10)}
                          </Link>
                        </>
                      )}
                      <span>·</span>
                      <span className="ma-sse-state" data-testid="sse-connection-state">
                        <span
                          className={`ma-status-dot ${
                            sseState === 'connected'
                              ? 'is-success'
                              : sseState === 'reconnecting'
                                ? 'is-waiting'
                                : 'is-paused'
                          }`}
                        />
                        {sseState === 'connected'
                          ? 'Live stream'
                          : sseState === 'reconnecting'
                            ? 'Reconnecting stream'
                            : sseState === 'connecting'
                              ? 'Connecting stream'
                              : 'Stream standby'}
                      </span>
                    </div>
                    <h3>{activeTask.title}</h3>
                    <p className="ma-muted">{activeTask.currentObjective || activeTask.goal}</p>
                    {activeTask.currentSubtask && (
                      <small className="ma-muted">Subtask: {activeTask.currentSubtask}</small>
                    )}
                  </div>
                  <div className="ma-detail-controls">
                    {detailLoading && (
                      <AnimatedIcon name="states.running" state="running" mode="loop" size={15} />
                    )}
                    {!isTerminalStatus(activeTask.status) && (
                      <>
                        {(activeTask.status === 'CREATED' ||
                          activeTask.status === 'CHECKPOINTED' ||
                          activeTask.status === 'RECOVERY_PENDING') && (
                          <button
                            type="button"
                            className="ak-primary-btn"
                            onClick={() => void handleTaskAction(activeTask.id, 'advance')}
                            data-testid="button-advance-task"
                          >
                            <AppIcon name="chrome.play" size={14} /> Run Next Step
                          </button>
                        )}
                        {activeTask.status === 'PAUSED' ? (
                          <button
                            type="button"
                            className="ak-secondary-btn"
                            onClick={() => void handleTaskAction(activeTask.id, 'resume')}
                          >
                            <AppIcon name="chrome.play" size={14} /> Resume
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="ak-secondary-btn"
                            onClick={() => void handleTaskAction(activeTask.id, 'pause')}
                          >
                            <AppIcon name="chrome.pause" size={14} /> Pause
                          </button>
                        )}
                        <button
                          type="button"
                          className="ak-secondary-btn"
                          onClick={() => void handleTaskAction(activeTask.id, 'cancel')}
                        >
                          <AppIcon name="chrome.stop" size={14} /> Cancel
                        </button>
                      </>
                    )}
                  </div>
                </div>

                <div className="ma-detail-metrics">
                  <span>
                    Status: <strong>{formatStatusLabel(activeTask.status)}</strong>
                  </span>
                  <span className="ma-tabular">
                    Steps: <strong>{activeTask.stepCount}/{activeTask.maxSteps}</strong>
                  </span>
                  <span className="ma-tabular">
                    Retries: <strong>{activeTask.retryCount}/{activeTask.maxRetries}</strong>
                  </span>
                  <span className="ma-tabular">
                    Recoveries: <strong>{activeTask.recoveryCount ?? 0}</strong>
                  </span>
                  <span className="ma-tabular">
                    Tokens: <strong>{activeTask.tokensUsed}/{activeTask.tokenBudget}</strong>
                  </span>
                  <span className="ma-tabular">
                    Est. Cost: <strong>{formatMicroUsd(activeTask.estimatedCostMicroUsd)}</strong>
                  </span>
                  <span className="ma-tabular">
                    Deadline: <strong>{formatCompactTime(activeTask.deadlineAt)}</strong>
                  </span>
                  {activeTask.checkpointId && (
                    <span className="ma-tabular">
                      Checkpoint: <strong>{activeTask.checkpointId}</strong>
                    </span>
                  )}
                  {(activeTask.errorCode || activeTask.error_code) && (
                    <span className="ma-tabular">
                      Error Code: <strong>{activeTask.errorCode || activeTask.error_code}</strong>
                    </span>
                  )}
                </div>

                {activeTask.resourceUsage && activeTask.resourceBudgets && (
                  <section className="ma-subpanel" data-testid="resource-budget-panel">
                    <div className="ma-subpanel-head">
                      <h4>Execution Budgets &amp; Resource Metering</h4>
                      {activeTask.workerId && (
                        <small className="ma-muted ma-tabular">
                          Lease: {activeTask.workerId} · Heartbeat {formatCompactTime(activeTask.lastHeartbeatAt)}
                        </small>
                      )}
                    </div>
                    <div className="ma-budget-grid">
                      {(
                        [
                          [
                            'Tokens',
                            activeTask.resourceUsage.tokensUsed,
                            activeTask.resourceBudgets.maxTokens,
                          ],
                          [
                            'Model Calls',
                            activeTask.resourceUsage.modelCalls,
                            activeTask.resourceBudgets.maxModelCalls,
                          ],
                          [
                            'Vision Calls',
                            activeTask.resourceUsage.visionRequests,
                            activeTask.resourceBudgets.maxVisionRequests,
                          ],
                          [
                            'Screenshots',
                            activeTask.resourceUsage.screenshotCount,
                            activeTask.resourceBudgets.maxScreenshots,
                          ],
                          [
                            'Browser Actions',
                            activeTask.resourceUsage.browserActions,
                            activeTask.resourceBudgets.maxBrowserActions,
                          ],
                        ] as const
                      ).map(([label, used, limit]) => {
                        const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;
                        return (
                          <div key={label} className="ma-budget-cell">
                            <div className="ma-budget-row">
                              <span>{label}</span>
                              <strong className="ma-tabular">
                                {used}/{limit}
                              </strong>
                            </div>
                            <div className="ma-budget-track">
                              <div
                                className={`ma-budget-fill ${pct >= 85 ? 'is-high' : ''}`}
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                    {typeof activeTask.metadata?.compactedWorkingContext === 'string' &&
                      activeTask.metadata.compactedWorkingContext && (
                        <small className="ma-muted" data-testid="compacted-context-preview">
                          Compacted context active ({activeTask.metadata.compactedWorkingContext.slice(0, 160)}…)
                        </small>
                      )}
                  </section>
                )}

                {/* Autonomous Workflow DAG Timeline */}
                {taskDetail?.workflow && (() => {
                  const wf = taskDetail.workflow;
                  const totalSteps = wf.steps.length;
                  const doneCount = wf.completedSteps.length;
                  const pct = totalSteps > 0 ? Math.round((doneCount / totalSteps) * 100) : 0;
                  const canRecover =
                    wf.status === 'CHECKPOINTED' ||
                    wf.status === 'RECOVERY_PENDING' ||
                    wf.status === 'FAILED';
                  return (
                    <section className="ma-subpanel" data-testid="workflow-dag-panel">
                      <div className="ma-subpanel-head">
                        <div>
                          <h4>
                            Autonomous Workflow DAG · {wf.executionPlan.domain} ({doneCount}/{totalSteps}{' '}
                            steps · {pct}%)
                          </h4>
                          <small className="ma-muted ma-tabular">
                            {wf.workflowId} · DAG {wf.executionPlan.dagValid ? 'verified' : 'invalid'} ·
                            Recoveries: {wf.recoveryState.recoveryCount}
                          </small>
                        </div>
                        {canRecover && (
                          <button
                            type="button"
                            className="ak-secondary-btn"
                            disabled={recoveringWorkflow}
                            onClick={() => void handleRecoverWorkflow(wf.workflowId, activeTask.id)}
                            data-testid="button-recover-workflow"
                          >
                            <AppIcon name="chrome.refresh" size={14} />
                            <span>{recoveringWorkflow ? 'Recovering…' : 'Recover Checkpoint'}</span>
                          </button>
                        )}
                      </div>
                      <div className="ma-budget-track">
                        <div className="ma-budget-fill" style={{ width: `${pct}%` }} />
                      </div>
                      <ol className="ma-workflow-dag-list" data-testid="workflow-dag-steps">
                        {wf.steps.map((step, index) => (
                          <li
                            key={step.id}
                            className={`ma-workflow-step is-${step.status}`}
                            data-testid={`workflow-step-${step.stepKey}`}
                          >
                            <div className="ma-workflow-step-top">
                              <span className="ma-seq ma-tabular">
                                {index + 1}. {step.stepKey}
                              </span>
                              <strong className="ma-workflow-step-title">{step.title}</strong>
                              <span className="ma-verification-tag">{step.status}</span>
                              <span className={`ma-risk-tag is-${step.riskTier}`}>
                                {step.riskTier} risk
                              </span>
                            </div>
                            <div className="ma-workflow-step-meta ma-tabular">
                              <span>{getChannelLabel(step.channel)}</span>
                              <span>·</span>
                              <span>{step.actionName}</span>
                              {step.modelUsed && (
                                <>
                                  <span>·</span>
                                  <span>
                                    {getModelCategoryLabel(step.modelCategory)} ({step.modelUsed})
                                  </span>
                                </>
                              )}
                              {step.verificationStatus && (
                                <>
                                  <span>·</span>
                                  <span>Verified: {step.verificationStatus}</span>
                                </>
                              )}
                              {step.retryCount > 0 && (
                                <>
                                  <span>·</span>
                                  <span>
                                    Retries: {step.retryCount}/{step.maxRetries}
                                  </span>
                                </>
                              )}
                            </div>
                            {step.dependsOn.length > 0 && (
                              <div className="ma-workflow-deps">
                                <small className="ma-muted">Depends on:</small>
                                {step.dependsOn.map((dep) => (
                                  <code key={dep} className="ma-dep-chip">
                                    {dep}
                                  </code>
                                ))}
                              </div>
                            )}
                            {step.error && <p className="ma-error-text">{step.error}</p>}
                          </li>
                        ))}
                      </ol>
                    </section>
                  );
                })()}

                {/* Pending High-Risk Approval Gate (Parameter-Bound) */}
                {activeTask.status === 'WAITING_FOR_APPROVAL' && activeTask.pendingApproval && (
                  <section
                    className="ma-callout is-approval"
                    data-testid="card-pending-approval"
                  >
                    <div className="ma-callout-title">
                      <AppIcon name="tools.approve" size={16} />
                      <strong>
                        Explicit Approval Required ({activeTask.pendingApproval.riskTier || activeTask.pendingApproval.riskLevel || 'high'} risk)
                      </strong>
                    </div>
                    <p>{activeTask.pendingApproval.summary}</p>
                    <div className="ma-approval-binding">
                      <div className="ma-artifact-meta ma-tabular">
                        {activeTask.pendingApproval.action && (
                          <span>Action: {activeTask.pendingApproval.action}</span>
                        )}
                        {activeTask.pendingApproval.approvalId && (
                          <span>· ID: {activeTask.pendingApproval.approvalId}</span>
                        )}
                        {activeTask.pendingApproval.paramsHash && (
                          <span data-testid="approval-params-hash">
                            · Bound Hash: <code>{activeTask.pendingApproval.paramsHash.slice(0, 16)}…</code>
                          </span>
                        )}
                      </div>
                      {activeTask.pendingApproval.actionDetails &&
                        Object.keys(activeTask.pendingApproval.actionDetails).length > 0 && (
                          <pre className="ma-json-pre" data-testid="approval-bound-params">
                            {JSON.stringify(activeTask.pendingApproval.actionDetails, null, 2)}
                          </pre>
                        )}
                      <small className="ma-muted">
                        Approval is cryptographically bound to these exact parameters; any parameter drift invalidates approval.
                      </small>
                    </div>
                    <input
                      type="text"
                      value={approvalNote}
                      onChange={(e) => setApprovalNote(e.target.value)}
                      placeholder="Optional approval note or reason"
                      className="ma-input-inline"
                    />
                    <div className="ma-callout-actions">
                      <button
                        type="button"
                        className="ak-primary-btn"
                        disabled={decidingApproval}
                        onClick={() => void handleApprovalDecision(true)}
                        data-testid="button-approve-task"
                      >
                        <AppIcon name="chrome.check" size={14} /> Approve &amp; Execute
                      </button>
                      <button
                        type="button"
                        className="ak-secondary-btn"
                        disabled={decidingApproval}
                        onClick={() => void handleApprovalDecision(false)}
                        data-testid="button-reject-task"
                      >
                        <AppIcon name="chrome.close" size={14} /> Reject
                      </button>
                    </div>
                  </section>
                )}

                {taskDetail?.workflow && taskDetail.workflow.actionApprovals.length > 0 && (
                  <section className="ma-subpanel" data-testid="approval-audit-panel">
                    <h4>
                      Parameter-Bound Approval Audit ({taskDetail.workflow.actionApprovals.length})
                    </h4>
                    <ul className="ma-timeline-list">
                      {taskDetail.workflow.actionApprovals.map((app) => (
                        <li key={app.id} className="ma-timeline-row">
                          <span className="ma-verification-tag">{app.status}</span>
                          <div className="ma-event-copy">
                            <strong>
                              {app.actionName} · {app.riskTier} risk
                            </strong>
                            <span className="ma-tabular">
                              {app.summary} · hash {app.paramsHash.slice(0, 12)}
                            </span>
                            {app.decisionNote && <small className="ma-muted">{app.decisionNote}</small>}
                          </div>
                          <small className="ma-tabular">
                            {formatCompactTime(app.decidedAt ?? app.createdAt)}
                          </small>
                        </li>
                      ))}
                    </ul>
                  </section>
                )}

                {/* First-Class Human Handoff Card */}
                {activeTask.status === 'WAITING_FOR_USER' && activeTask.handoffRequest && (
                  <section
                    className="ma-callout is-handoff"
                    data-testid="card-human-handoff"
                  >
                    <div className="ma-callout-title">
                      <AppIcon name="chrome.userCheck" size={16} />
                      <strong>Human Handoff Step Required</strong>
                    </div>
                    <p>{activeTask.handoffRequest.instruction}</p>
                    <small className="ma-muted">{activeTask.handoffRequest.reason}</small>
                    {(activeTask.handoffRequest.intentUri || activeTask.handoffRequest.targetUrl) && (
                      <div className="ma-handoff-link-row">
                        <a
                          href={
                            activeTask.handoffRequest.intentUri ||
                            activeTask.handoffRequest.targetUrl ||
                            '#'
                          }
                          target="_blank"
                          rel="noopener noreferrer"
                          className="ak-secondary-btn"
                          data-testid="link-handoff-target"
                        >
                          <AppIcon name="chrome.external" size={14} />
                          <span>Open safe target ({activeTask.handoffRequest.safeUriType || 'link'})</span>
                        </a>
                        <button
                          type="button"
                          className="ma-ghost-btn"
                          onClick={() => {
                            const href =
                              activeTask.handoffRequest?.intentUri ||
                              activeTask.handoffRequest?.targetUrl ||
                              '';
                            if (!href) return;
                            void copyToClipboard(href).then((ok) => {
                              showToast(
                                ok ? 'ok' : 'warn',
                                ok ? 'Handoff link copied to clipboard.' : 'Clipboard access unavailable in this browser.',
                              );
                            });
                          }}
                          data-testid="button-copy-handoff-link"
                        >
                          <AppIcon name="chrome.copy" size={13} />
                          <span>Copy Link</span>
                        </button>
                      </div>
                    )}

                    {activeTask.handoffRequest.candidates &&
                      activeTask.handoffRequest.candidates.length > 0 && (
                        <div className="ma-handoff-candidates" data-testid="handoff-candidates">
                          <small className="ma-muted">
                            Multiple candidates matched — choose the exact target to continue:
                          </small>
                          <div className="ma-callout-actions">
                            {activeTask.handoffRequest.candidates.map((cand) => (
                              <button
                                key={`${cand.label}-${cand.target ?? ''}`}
                                type="button"
                                className="ak-secondary-btn"
                                disabled={submittingHandoff}
                                onClick={(e) =>
                                  void handleResumeHandoff(
                                    e as unknown as FormEvent,
                                    cand.target || cand.label,
                                  )
                                }
                                data-testid={`button-handoff-candidate-${cand.label}`}
                              >
                                <span>{cand.label}</span>
                                {cand.detail && <small className="ma-muted"> ({cand.detail})</small>}
                              </button>
                            ))}
                          </div>
                        </div>
                      )}

                    <form className="ma-handoff-form" onSubmit={handleResumeHandoff}>
                      <textarea
                        rows={2}
                        value={handoffNote}
                        onChange={(e) => setHandoffNote(e.target.value)}
                        placeholder="Confirm what you completed or paste relevant text from the step…"
                        data-testid="input-handoff-note"
                      />
                      <div className="ma-handoff-upload-row">
                        <label className="ak-secondary-btn ma-file-btn">
                          <AppIcon name="chrome.upload" size={14} />
                          <span>{handoffFile ? handoffFile.fileName : 'Attach screenshot (PNG/JPEG/WEBP)'}</span>
                          <input
                            type="file"
                            accept="image/png,image/jpeg,image/webp"
                            onChange={handleSelectScreenshot}
                            className="ma-sr-file"
                            data-testid="input-handoff-screenshot"
                          />
                        </label>
                        <select
                          value={retentionPolicy}
                          onChange={(e) =>
                            setRetentionPolicy(
                              e.target.value as 'ttl_24h' | 'ephemeral_context_only' | 'ttl_7d',
                            )
                          }
                          aria-label="Screenshot retention policy"
                          data-testid="select-artifact-retention"
                        >
                          <option value="ttl_24h">Retain 24 hours</option>
                          <option value="ephemeral_context_only">Ephemeral context (1h)</option>
                          <option value="ttl_7d">Retain 7 days</option>
                        </select>
                        <button
                          type="submit"
                          className="ak-primary-btn"
                          disabled={submittingHandoff}
                          data-testid="button-resume-handoff"
                        >
                          <AppIcon name="chrome.checkCircle" size={14} />
                          <span>{submittingHandoff ? 'Verifying…' : 'Confirm & Resume'}</span>
                        </button>
                      </div>
                    </form>
                  </section>
                )}

                {/* Cloud Browser Persistent Session View */}
                {(activeTask.channel === 'CLOUD_BROWSER' ||
                  Boolean(activeTask.browserSessionId) ||
                  typeof (activeTask.metadata as Record<string, unknown> | null)?.browserSessionId ===
                    'string') && (
                  <section className="ma-subpanel" data-testid="ma-cloud-browser-section">
                    <div className="ma-subpanel-head">
                      <div>
                        <h4>Cloud Browser Session</h4>
                        <small className="ma-muted ma-tabular">
                          {activeTask.browserSessionId ||
                            (activeTask.metadata?.browserSessionId as string) ||
                            'pending'}
                          {' · '}
                          {(taskDetail?.browserTabs?.length ?? 0)} tabs
                          {activeTask.activeTabId ? ` · active ${activeTask.activeTabId}` : ''}
                          {taskDetail?.browserSession?.hasEncryptedStorageState
                            ? ' · encrypted storage state'
                            : ''}
                        </small>
                      </div>
                      {(activeTask.browserSessionId ||
                        typeof activeTask.metadata?.browserSessionId === 'string') && (
                        <div className="flex items-center gap-2">
                          <Link
                            href={`/eren/live/${encodeURIComponent(
                              activeTask.browserSessionId ||
                                (activeTask.metadata?.browserSessionId as string),
                            )}`}
                            className="ma-ghost-btn"
                            data-testid="link-task-live-screen"
                          >
                            <AppIcon name="chrome.eye" size={13} />
                            <span>Live Screen</span>
                          </Link>
                          <button
                            type="button"
                            className="ma-ghost-btn"
                            disabled={reattachingBrowser}
                            onClick={() => void handleReattachBrowser(activeTask.id)}
                            data-testid="button-reattach-browser"
                          >
                            <AppIcon name="chrome.refresh" size={13} />
                            <span>{reattachingBrowser ? 'Reattaching…' : 'Reattach Session'}</span>
                          </button>
                        </div>
                      )}
                    </div>
                    <CloudBrowserPreviewPanel
                      projectId={activeTask.projectId || 'default'}
                      autonomyTaskId={activeTask.id}
                      browserSessionId={
                        activeTask.browserSessionId ||
                        (typeof (activeTask.metadata as Record<string, unknown> | null)
                          ?.browserSessionId === 'string'
                          ? ((activeTask.metadata as Record<string, unknown>)
                              .browserSessionId as string)
                          : undefined)
                      }
                      compact
                    />
                  </section>
                )}

                {/* Visual Context & Evidence Artifacts */}
                <section className="ma-subpanel">
                  <div className="ma-subpanel-head">
                    <h4>Visual Context &amp; Evidence ({taskDetail?.artifacts.length ?? 0})</h4>
                    <label className="ma-ghost-btn ma-file-btn">
                      <AppIcon name="tools.screenshot" size={14} />
                      <span>{uploadingStandaloneArtifact ? 'Uploading…' : 'Upload screenshot'}</span>
                      <input
                        type="file"
                        accept="image/png,image/jpeg,image/webp"
                        onChange={handleStandaloneArtifactUpload}
                        className="ma-sr-file"
                        data-testid="input-standalone-screenshot"
                      />
                    </label>
                  </div>
                  {taskDetail?.artifacts.length ? (
                    <ul className="ma-artifact-list" data-testid="artifact-list">
                      {taskDetail.artifacts.map((art) => (
                        <li key={art.id} className="ma-artifact-item" data-testid={`artifact-${art.id}`}>
                          <div className="ma-artifact-top">
                            <strong>
                              {art.kind} · {art.mimeType} ·{' '}
                              {art.width && art.height ? `${art.width}×${art.height}px` : 'dims unknown'} ·{' '}
                              {Math.max(1, Math.round(art.sizeBytes / 1024))} KB
                            </strong>
                            <div className="ma-artifact-right">
                              <span className="ma-verification-tag">{art.analysisStatus}</span>
                              <button
                                type="button"
                                className="ma-icon-action is-danger"
                                onClick={() => void handleDeleteArtifact(art.id)}
                                title="Delete artifact"
                                data-testid={`button-delete-artifact-${art.id}`}
                              >
                                <AppIcon name="chrome.trash" size={13} />
                              </button>
                            </div>
                          </div>
                          <div className="ma-artifact-meta">
                            <span>Retention: {art.retentionPolicy}</span>
                            <span>·</span>
                            <span>Redactions: {art.redactionCount}</span>
                            {art.confidence !== null && (
                              <>
                                <span>·</span>
                                <span>
                                  Confidence:{' '}
                                  {Math.round(
                                    art.confidence <= 1 ? art.confidence * 100 : art.confidence,
                                  )}
                                  %
                                </span>
                              </>
                            )}
                          </div>
                          {art.mimeType.startsWith('image/') &&
                            art.retentionPolicy !== 'ephemeral_context_only' && (
                              <img
                                className="ma-artifact-preview"
                                src={`/api/mobile-autonomy/artifacts/${encodeURIComponent(art.id)}?raw=1`}
                                alt={`${art.kind} evidence ${art.id}`}
                                loading="lazy"
                                data-testid={`artifact-preview-${art.id}`}
                                onError={(e) => {
                                  (e.currentTarget as HTMLImageElement).style.display = 'none';
                                }}
                              />
                            )}
                          {art.redactedText && (
                            <pre className="ma-artifact-text">{art.redactedText}</pre>
                          )}
                          {art.uncertaintyNotes && (
                            <small className="ma-muted">{art.uncertaintyNotes}</small>
                          )}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="ma-muted">No visual artifacts attached yet.</p>
                  )}
                </section>

                {/* Evidence & Verification Report */}
                {(taskDetail?.workflow?.evidenceReport ||
                  activeTask.verificationReport ||
                  activeTask.outcomeSummary ||
                  activeTask.lastError ||
                  (activeTask.evidenceReferences && activeTask.evidenceReferences.length > 0) ||
                  activeTask.recoveryState) && (
                  <section className="ma-subpanel" data-testid="verification-report">
                    <div className="ma-subpanel-head">
                      <h4>Evidence &amp; Verification Report</h4>
                      {taskDetail?.workflow?.evidenceReport && (
                        <span className="ma-verification-tag">
                          {taskDetail.workflow.evidenceReport.verificationOutcome}
                        </span>
                      )}
                    </div>
                    {activeTask.lastError && (
                      <p className="ma-error-text">{activeTask.lastError}</p>
                    )}
                    {activeTask.recoveryState && Object.keys(activeTask.recoveryState).length > 0 && (
                      <div className="ma-artifact-meta ma-tabular" data-testid="task-recovery-state">
                        <span>
                          Recovery:{' '}
                          <strong>
                            {activeTask.recoveryState.recoverable ? 'Recoverable' : 'Halted'}
                          </strong>
                        </span>
                        {typeof activeTask.recoveryState.errorCode === 'string' && (
                          <span>· Code: {activeTask.recoveryState.errorCode}</span>
                        )}
                        {typeof activeTask.recoveryState.recoveryAction === 'string' && (
                          <span>· Next: {activeTask.recoveryState.recoveryAction}</span>
                        )}
                      </div>
                    )}
                    {activeTask.evidenceReferences && activeTask.evidenceReferences.length > 0 && (
                      <div className="ma-evidence-group" data-testid="task-evidence-references">
                        <strong>Execution Evidence References ({activeTask.evidenceReferences.length})</strong>
                        <ul className="ma-timeline-list">
                          {activeTask.evidenceReferences.map((ref, idx) => {
                            const obj = typeof ref === 'string' ? { label: ref } : ref;
                            const label =
                              (typeof obj.type === 'string' ? obj.type : 'evidence') +
                              (typeof obj.url === 'string' ? ` · ${obj.url}` : '') +
                              (typeof obj.screenshotId === 'string' ? ` · ${obj.screenshotId}` : '') +
                              (typeof obj.artifactId === 'string' ? ` · ${obj.artifactId}` : '') +
                              (typeof obj.label === 'string' ? ` · ${obj.label}` : '');
                            return (
                              <li key={`${idx}-${label}`} className="ma-timeline-row">
                                <span className="ma-event-copy ma-tabular">{label}</span>
                              </li>
                            );
                          })}
                        </ul>
                      </div>
                    )}
                    {taskDetail?.workflow?.evidenceReport ? (() => {
                      const rep = taskDetail.workflow.evidenceReport;
                      return (
                        <div className="ma-evidence-body" data-testid="structured-evidence-report">
                          <p>{rep.summary}</p>
                          <div className="ma-detail-metrics ma-tabular">
                            <span>
                              Verified Steps: <strong>{rep.completedCount}/{rep.totalSteps}</strong>
                            </span>
                            <span>
                              Contradictions: <strong>{rep.contradictionsFound}</strong>
                            </span>
                            <span>
                              Outdated Warnings: <strong>{rep.outdatedWarningsCount}</strong>
                            </span>
                            <span>
                              Sources: <strong>{rep.sourceUrls.length}</strong>
                            </span>
                            <span>
                              Report Tokens: <strong>{rep.modelTelemetry.totalTokens}</strong> ({formatMicroUsd(rep.modelTelemetry.totalCostMicroUsd)})
                            </span>
                          </div>
                          {rep.sourceUrls.length > 0 && (
                            <div className="ma-evidence-group">
                              <strong>Preserved Source URLs</strong>
                              <ul className="ma-timeline-list">
                                {rep.sourceUrls.map((srcUrl) => (
                                  <li key={srcUrl} className="ma-timeline-row">
                                    <span className="ma-event-copy">{srcUrl}</span>
                                  </li>
                                ))}
                              </ul>
                            </div>
                          )}
                          {rep.artifacts.length > 0 && (
                            <div className="ma-evidence-group">
                              <strong>Prepared Workflow Artifacts ({rep.artifacts.length})</strong>
                              <ul className="ma-timeline-list">
                                {rep.artifacts.map((art) => (
                                  <li key={art.id} className="ma-timeline-row">
                                    <span className="ma-verification-tag">{art.kind}</span>
                                    <span className="ma-event-copy">{art.summary}</span>
                                  </li>
                                ))}
                              </ul>
                            </div>
                          )}
                          <details className="ma-raw-toggle">
                            <summary>Raw verification JSON</summary>
                            <pre className="ma-json-pre">{JSON.stringify(rep, null, 2)}</pre>
                          </details>
                        </div>
                      );
                    })() : (
                      activeTask.outcomeSummary && (
                        <pre className="ma-json-pre">
                          {JSON.stringify(activeTask.outcomeSummary, null, 2)}
                        </pre>
                      )
                    )}
                  </section>
                )}

                {/* Checkpoints & Action Trace */}
                <div className="ma-trace-split">
                  <section className="ma-subpanel">
                    <h4>Checkpoints ({taskDetail?.checkpoints.length ?? 0})</h4>
                    {taskDetail?.checkpoints.length ? (
                      <ul className="ma-timeline-list">
                        {taskDetail.checkpoints.map((cp) => (
                          <li key={cp.id} className="ma-timeline-row">
                            <span className="ma-seq">#{cp.sequence}</span>
                            <strong>{cp.phase}</strong>
                            <span className="ma-muted">{cp.status}</span>
                            <small>{formatCompactTime(cp.createdAt)}</small>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="ma-muted">No checkpoints recorded.</p>
                    )}
                  </section>

                  <section className="ma-subpanel">
                    <h4>Action Trace ({taskDetail?.events.length ?? 0})</h4>
                    {taskDetail?.events.length ? (
                      <ul className="ma-timeline-list" data-testid="action-trace-list">
                        {taskDetail.events.map((ev) => (
                          <li key={ev.id} className="ma-timeline-row">
                            <span className="ma-seq">#{ev.sequence}</span>
                            <div className="ma-event-copy">
                              <strong>{ev.type}</strong>
                              <span>{ev.message}</span>
                            </div>
                            <small className="ma-tabular">{formatCompactTime(ev.createdAt)}</small>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="ma-muted">No trace events yet.</p>
                    )}
                  </section>
                </div>

                {/* Durable Execution Journal & Model Routing Decisions */}
                <div className="ma-trace-split">
                  <section className="ma-subpanel">
                    <h4>Execution Journal ({taskDetail?.journalSteps?.length ?? 0})</h4>
                    {taskDetail?.journalSteps?.length ? (
                      <ul className="ma-timeline-list" data-testid="execution-journal-list">
                        {taskDetail.journalSteps.map((step) => (
                          <li key={step.id} className="ma-timeline-row">
                            <span className="ma-seq ma-tabular">#{step.stepIndex}</span>
                            <div className="ma-event-copy">
                              <strong>
                                {step.actionName} · {step.status} · attempt {step.attemptCount}
                              </strong>
                              <span>
                                {step.intentSummary} · {step.isIdempotent ? 'idempotent' : 'mutating'}
                                {step.modelUsed ? ` · ${step.modelUsed}` : ''}
                                {step.verificationStatus ? ` · ${step.verificationStatus}` : ''}
                              </span>
                            </div>
                            <small className="ma-tabular">{formatCompactTime(step.updatedAt)}</small>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="ma-muted">No durable journal steps recorded yet.</p>
                    )}
                  </section>

                  <section className="ma-subpanel">
                    <h4>Model Routing Decisions ({taskDetail?.modelDecisions?.length ?? 0})</h4>
                    {taskDetail?.modelDecisions?.length ? (
                      <>
                        <div className="ma-artifact-meta" data-testid="per-model-cost-summary">
                          {Object.values(
                            taskDetail.modelDecisions.reduce<
                              Record<
                                string,
                                {
                                  key: string;
                                  modelId: string;
                                  category: string;
                                  calls: number;
                                  totalTokens: number;
                                  estimatedCostMicroUsd: number;
                                }
                              >
                            >((acc, dec) => {
                              const key = `${dec.selectedCategory}:${dec.selectedModelId}`;
                              const existing = acc[key] ?? {
                                key,
                                modelId: dec.selectedModelId,
                                category: dec.selectedCategory,
                                calls: 0,
                                totalTokens: 0,
                                estimatedCostMicroUsd: 0,
                              };
                              existing.calls += 1;
                              existing.totalTokens += dec.totalTokens ?? 0;
                              existing.estimatedCostMicroUsd += dec.estimatedCostMicroUsd ?? 0;
                              acc[key] = existing;
                              return acc;
                            }, {}),
                          ).map((row) => (
                            <span key={row.key} className="ma-tabular">
                              <strong>{row.modelId}</strong> ({row.category}): {row.calls}× ·{' '}
                              {row.totalTokens} tok · {formatMicroUsd(row.estimatedCostMicroUsd)}
                            </span>
                          ))}
                        </div>
                        <ul className="ma-timeline-list" data-testid="model-decisions-list">
                          {taskDetail.modelDecisions.map((dec) => (
                            <li key={dec.id} className="ma-timeline-row">
                              <span className="ma-seq">{dec.selectedCategory}</span>
                              <div className="ma-event-copy">
                                <strong>
                                  {dec.taskType} · {dec.selectedModelId}
                                  {dec.escalatedFromModel ? ` (from ${dec.escalatedFromModel})` : ''}
                                  {dec.fallbackFromModel ? ` (fallback from ${dec.fallbackFromModel})` : ''}
                                </strong>
                                <span>
                                  {dec.reason} · {dec.totalTokens} tok · {formatMicroUsd(dec.estimatedCostMicroUsd)}
                                </span>
                              </div>
                              <small className="ma-tabular">{dec.latencyMs}ms</small>
                            </li>
                          ))}
                        </ul>
                      </>
                    ) : (
                      <p className="ma-muted">No model routing decisions logged yet.</p>
                    )}
                  </section>
                </div>
              </div>
            )}
          </div>
        </section>

        {/* Bottom Workspace: Bridge & Sessions / Official APIs / Capability Registry */}
        <section className="ma-card ma-bottom-panel">
          <div className="ma-card-head">
            <div className="ma-filter-tabs" role="tablist" aria-label="Autonomy configuration sections">
              <button
                type="button"
                role="tab"
                aria-selected={workspaceTab === 'bridge'}
                className={`ma-tab-btn ${workspaceTab === 'bridge' ? 'is-active' : ''}`}
                onClick={() => setWorkspaceTab('bridge')}
                data-testid="tab-bridge"
              >
                Android Web Bridge &amp; Sessions
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={workspaceTab === 'integrations'}
                className={`ma-tab-btn ${workspaceTab === 'integrations' ? 'is-active' : ''}`}
                onClick={() => setWorkspaceTab('integrations')}
                data-testid="tab-integrations"
              >
                Official Integrations ({integrations.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={workspaceTab === 'capabilities'}
                className={`ma-tab-btn ${workspaceTab === 'capabilities' ? 'is-active' : ''}`}
                onClick={() => setWorkspaceTab('capabilities')}
                data-testid="tab-capabilities"
              >
                Capability Registry ({registry?.capabilities.length ?? 0})
              </button>
            </div>
          </div>

          {workspaceTab === 'bridge' && (
            <div className="ma-bridge-grid" data-testid="panel-bridge">
              <div className="ma-subpanel">
                <div className="ma-subpanel-head">
                  <h4>Runtime Browser Capabilities</h4>
                  {bridge.supportsNotificationApi && bridge.notificationPermission !== 'granted' && (
                    <button
                      type="button"
                      className="ma-ghost-btn"
                      onClick={() =>
                        void requestNotificationPermission().then(() => syncWebSessionHeartbeat())
                      }
                    >
                      Enable Notifications
                    </button>
                  )}
                </div>
                <dl className="ma-kv-grid">
                  <div>
                    <dt>Platform</dt>
                    <dd>{bridge.platform}</dd>
                  </div>
                  <div>
                    <dt>PWA Mode</dt>
                    <dd>{bridge.isStandalonePwa ? 'Standalone Installed' : 'Browser Tab'}</dd>
                  </div>
                  <div>
                    <dt>Service Worker</dt>
                    <dd>{bridge.supportsServiceWorker ? 'Supported' : 'Unavailable'}</dd>
                  </div>
                  <div>
                    <dt>Web Share</dt>
                    <dd>{bridge.supportsWebShare ? 'Supported' : 'Unavailable'}</dd>
                  </div>
                  <div>
                    <dt>Notifications</dt>
                    <dd>{bridge.notificationPermission}</dd>
                  </div>
                  <div>
                    <dt>PushManager</dt>
                    <dd>{bridge.supportsPushManager ? 'Supported' : 'Unavailable'}</dd>
                  </div>
                  <div>
                    <dt>File Picker</dt>
                    <dd>{bridge.supportsFileSelection ? 'Supported' : 'Unavailable'}</dd>
                  </div>
                  <div>
                    <dt>External Handoff</dt>
                    <dd>{bridge.supportsAuthorizedExternalLink ? 'User-Gesture Only' : 'Unavailable'}</dd>
                  </div>
                </dl>

                <h4 className="ma-mt">Unavailable on Android Chrome / PWA</h4>
                <ul className="ma-unsupported-list" data-testid="unsupported-android-list">
                  {UNSUPPORTED_BROWSER_ANDROID_CAPABILITIES.map((item) => (
                    <li key={item.id}>
                      <strong>{item.label}</strong>
                      <span>{item.reason}</span>
                    </li>
                  ))}
                </ul>
              </div>

              <div className="ma-subpanel">
                <div className="ma-subpanel-head">
                  <h4>Connected Web Sessions ({webSessions.length})</h4>
                  <button
                    type="button"
                    className="ma-ghost-btn"
                    onClick={() => void syncWebSessionHeartbeat()}
                  >
                    Sync current browser
                  </button>
                </div>
                {webSessions.length === 0 ? (
                  <p className="ma-muted">No active web sessions registered.</p>
                ) : (
                  <ul className="ma-session-list" data-testid="web-sessions-list">
                    {webSessions.map((sess) => (
                      <li key={sess.id} className="ma-session-row">
                        <div>
                          <strong>
                            {sess.deviceLabel} · {sess.platform}
                          </strong>
                          <small className="ma-muted">
                            {sess.pwaInstalled ? 'PWA installed' : 'Browser tab'} · Last seen{' '}
                            {formatCompactTime(sess.lastSeenAt)}
                          </small>
                        </div>
                        <button
                          type="button"
                          className="ma-icon-action is-danger"
                          onClick={() => void handleRevokeSession(sess.id)}
                          title="Revoke session"
                        >
                          <AppIcon name="chrome.trash" size={14} />
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          )}

          {workspaceTab === 'integrations' && (
            <div className="ma-bridge-grid" data-testid="panel-integrations">
              <form className="ma-subpanel ma-integration-form" onSubmit={handleSaveIntegration}>
                <h4>Connect Official Integration</h4>
                <p className="ma-muted">
                  Tokens are encrypted at rest with AES-256-GCM. Personal Instagram accounts are rejected
                  (use Human Handoff instead).
                </p>
                <label className="ma-field">
                  <span>Provider</span>
                  <select
                    value={intProvider}
                    onChange={(e) =>
                      setIntProvider(
                        e.target.value as
                          | 'instagram_professional'
                          | 'google_workspace'
                          | 'webhook_official',
                      )
                    }
                    data-testid="select-integration-provider"
                  >
                    <option value="instagram_professional">Instagram Professional (Meta Graph API)</option>
                    <option value="google_workspace">Google Workspace (Calendar / Drive / Gmail)</option>
                    <option value="webhook_official">Official Webhook Endpoint</option>
                  </select>
                </label>
                {intProvider === 'instagram_professional' && (
                  <label className="ma-field">
                    <span>Account Type</span>
                    <select
                      value={intAccountType}
                      onChange={(e) => setIntAccountType(e.target.value)}
                      data-testid="select-instagram-account-type"
                    >
                      <option value="professional_business">Professional Business (Supported)</option>
                      <option value="professional_creator">Professional Creator (Supported)</option>
                      <option value="personal">Personal Account (Blocked — uses Human Handoff)</option>
                    </select>
                  </label>
                )}
                <label className="ma-field">
                  <span>Account Label</span>
                  <input
                    type="text"
                    value={intAccountLabel}
                    onChange={(e) => setIntAccountLabel(e.target.value)}
                    placeholder="@brand_account or workspace name"
                    data-testid="input-integration-label"
                  />
                </label>
                <label className="ma-field">
                  <span>Scopes (comma-separated)</span>
                  <input
                    type="text"
                    value={intScopes}
                    onChange={(e) => setIntScopes(e.target.value)}
                  />
                </label>
                <label className="ma-field">
                  <span>Access Token (encrypted server-side; never echoed)</span>
                  <input
                    type="password"
                    value={intToken}
                    onChange={(e) => setIntToken(e.target.value)}
                    placeholder="Optional bearer / OAuth token"
                    autoComplete="off"
                    data-testid="input-integration-token"
                  />
                </label>
                <button
                  type="submit"
                  className="ak-primary-btn"
                  disabled={savingIntegration}
                  data-testid="button-save-integration"
                >
                  <AppIcon name="chrome.plug" size={14} />
                  <span>{savingIntegration ? 'Saving…' : 'Save Integration'}</span>
                </button>
              </form>

              <div className="ma-subpanel">
                <h4>Configured Integrations</h4>
                {integrations.length === 0 ? (
                  <p className="ma-muted">No official integrations configured yet.</p>
                ) : (
                  <ul className="ma-session-list" data-testid="integrations-list">
                    {integrations.map((item) => (
                      <li key={item.id} className="ma-session-row">
                        <div>
                          <strong>
                            {item.provider} · {item.accountLabel}
                          </strong>
                          <small className="ma-muted">
                            {item.accountType} · {item.eligible ? 'Eligible' : 'Blocked'} ·{' '}
                            {item.hasEncryptedSecret ? `Encrypted (${item.tokenHint ?? '***'})` : 'No token'}
                          </small>
                        </div>
                        <button
                          type="button"
                          className="ma-icon-action is-danger"
                          onClick={() => void handleDisconnectIntegration(item.provider)}
                          title="Disconnect"
                        >
                          <AppIcon name="chrome.trash" size={14} />
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          )}

          {workspaceTab === 'capabilities' && (
            <div className="ma-cap-workspace" data-testid="panel-capabilities">
              {supportedModels.length > 0 && (
                <section className="ma-subpanel" data-testid="supported-models-panel">
                  <h4>Supported Gemini &amp; Gemma Models ({supportedModels.length})</h4>
                  <ul className="ma-session-list">
                    {supportedModels.map((model) => (
                      <li key={model.modelId} className="ma-session-row">
                        <div className="ma-event-copy">
                          <strong>
                            {model.displayName} · {model.modelId}
                          </strong>
                          <small className="ma-muted ma-tabular">
                            Category: {getModelCategoryLabel(model.category)} · Provider: {model.provider} ·
                            Vision: {model.supportsVision ? 'Yes' : 'No'} · Tools:{' '}
                            {model.supportsTools ? 'Yes' : 'No'} · Max input:{' '}
                            {model.maxInputTokens.toLocaleString()} tok
                          </small>
                        </div>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              <div className="ma-cap-grid">
                {(registry?.capabilities ?? []).map((cap) => (
                  <article key={cap.id} className="ma-subpanel">
                    <div className="ma-artifact-top">
                      <strong>{cap.name}</strong>
                      <span className="ma-verification-tag">{cap.riskTier}</span>
                    </div>
                    <p className="ma-muted">{cap.description}</p>
                    <small className="ma-muted">
                      Channel: {getChannelLabel(cap.channel)} · Approval:{' '}
                      {cap.requiresApproval ? 'Required' : 'Auto'}
                    </small>
                  </article>
                ))}
              </div>
            </div>
          )}
        </section>
      </main>
    </div>
  );
}

export default function MobileAutonomyPage({ user }: { user: MobileAutonomyUser }) {
  return <MobileAutonomyView user={user} />;
}
