import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatedIcon, AppIcon, resolveToolSemanticIcon } from '../icons';
import { getStoredSessionToken } from '@/lib/session-token';
import { DiffView, type DiffFile, type ToolCall } from './agent-ui-foundation';
import { MarkdownRenderer } from './markdown-renderer';
import {
  NarrativeRun,
  type NarrativeItem,
  type NarrativeRunData,
} from './narrative-run';
import { ErenLoadingAnimation, ErenThemeLogo } from './eren-branding';
import { SpeechMessageActions } from './speech-actions';
import {
  ErenContextualPopupModal,
  buildClientPopupRequest,
  type ErenPopupLifecycleStage,
  type ErenPopupRequest,
  type ErenPopupResolution,
  type ErenPopupType,
} from './eren-popup-manager';
import { DeepWorkExecutionCard } from './deepwork-execution-card';

export type { ErenPopupLifecycleStage, ErenPopupRequest, ErenPopupResolution, ErenPopupType };

export interface ErenUsageMetrics {
  inputTokens: number;
  cachedTokens?: number;
  outputTokens: number;
  totalTokens: number;
  durationMs: number;
  turnCount: number;
  toolCallCount: number;
  estimatedCostUsd?: number;
}

export interface ErenModelRoutingDecisionRecord {
  turn: number;
  selectedCategory?: string;
  selectedModelId?: string;
  selectedModel?: string;
  escalatedFromModel?: string | null;
  fallbackFromModel?: string | null;
  reason: string;
  inputTokens?: number;
  outputTokens?: number;
  estimatedCostMicroUsd?: number;
  timestamp: string;
}

export interface ErenRecoveryAttemptRecord {
  turn: number;
  signature: string;
  reason?: string;
  attempt: number;
  action?: 'warning' | 'terminated';
  tool?: string;
  kind?: 'loop_guardrail' | 'qa_repair' | 'process_restart' | 'provider_fallback';
  maxAttempts?: number;
  outcome?: 'recovered' | 'retrying' | 'stopped';
  detail?: string;
  timestamp: string;
}

export interface ErenPlanStep {
  description: string;
  status: 'pending' | 'in_progress' | 'completed';
}

export interface ErenPlan {
  steps: ErenPlanStep[];
  updatedAt: string;
}

export interface ErenChangedFile {
  path: string;
  operation: 'created' | 'updated' | 'deleted';
  diff?: string;
  addedLines?: number;
  removedLines?: number;
  timestamp: string;
}

export interface VisualQaViewportSummary {
  viewport: 'desktop' | 'tablet' | 'mobile';
  label: string;
  width: number;
  height: number;
  captured: boolean;
  horizontalOverflow: boolean;
  scrollWidth: number;
  innerWidth: number;
  consoleErrorCount: number;
  pageErrorCount: number;
  failedRequestCount: number;
  brokenImageCount: number;
  lowContrastCount: number;
  overlappingPairs: number;
  clippedElements: number;
  thumbnailBase64?: string;
  thumbnailMimeType?: 'image/jpeg' | 'image/png';
}

export interface VisualQaIssue {
  id: string;
  severity: 'critical' | 'high' | 'medium' | 'low';
  category: string;
  viewport: 'desktop' | 'tablet' | 'mobile' | 'all';
  title: string;
  description: string;
  selector?: string;
  suggested_fix: string;
  assessment_source: 'automated_browser' | 'ai_multimodal';
}

export interface VisualQaFix {
  title: string;
  description: string;
  status: 'applied' | 'suggested';
  file_paths?: string[];
}

export interface VisualQaScores {
  visual_hierarchy: number;
  typography: number;
  spacing: number;
  color_contrast: number;
  asset_consistency: number;
  responsiveness: number;
  interaction_quality: number;
  overall_score: number;
}

export interface VisualQaRunRecord {
  id: string;
  iteration: number;
  max_iterations: number;
  entry_path: string;
  target_url: string;
  target_source: 'active_dev_server' | 'static_preview' | 'fixture';
  verification_status: 'REAL' | 'FIXTURE' | 'NOT_VERIFIED';
  passed: boolean;
  should_stop: boolean;
  stop_reason?: string;
  assessment_boundary: string;
  automated_checks: {
    assessment_source: 'automated_browser';
    viewports_checked: Array<'desktop' | 'tablet' | 'mobile'>;
    console_error_count: number;
    page_error_count: number;
    failed_request_count: number;
    horizontal_overflow_viewports: Array<'desktop' | 'tablet' | 'mobile'>;
    broken_images: number;
    missing_alt_images: number;
    low_contrast_samples_count: number;
    overlapping_pairs: number;
    clipped_elements: number;
    small_mobile_tap_targets: number;
    unlabeled_controls: number;
    missing_landmarks: string[];
    heading_hierarchy_ok: boolean;
    reduced_motion_supported: boolean;
    loaded_fonts: string[];
    limitations: string[];
  };
  automated_scores: VisualQaScores;
  ai_visual_assessment?: {
    assessment_source: 'ai_multimodal';
    summary?: string;
    scores?: Partial<VisualQaScores>;
    observations?: string[];
    design_dna_alignment?: string;
  } | null;
  scores: VisualQaScores;
  critical_issues: VisualQaIssue[];
  issues: VisualQaIssue[];
  suggested_fixes: VisualQaFix[];
  fixes_applied: VisualQaFix[];
  viewports: VisualQaViewportSummary[];
  previous_overall_score?: number;
  score_delta?: number;
  warnings: string[];
  created_at: string;
  duration_ms: number;
}

export interface FunctionalQaScenarioRunRecord {
  id: string;
  suite: string;
  title: string;
  requirement_id?: string;
  status: 'passed' | 'failed' | 'skipped' | 'blocked';
  expected_outcome: string;
  actual_outcome: string;
  viewport?: string;
  duration_ms: number;
  route_url?: string;
  final_url?: string;
  console_errors: string[];
  page_errors: string[];
  failed_requests: string[];
  error?: string;
}

export interface FunctionalQaRequirementTraceRecord {
  requirement_id: string;
  description: string;
  status: 'verified' | 'failed' | 'unverified' | 'partial';
  test_ids: string[];
  evidence: string[];
}

export interface FunctionalQaSuiteRecord {
  name: string;
  status: 'passed' | 'failed' | 'partial' | 'blocked';
  passed_count: number;
  failed_count: number;
  skipped_count: number;
  tests: FunctionalQaScenarioRunRecord[];
}

export interface FunctionalQaFailureRecord {
  id: string;
  test_id: string;
  suite: string;
  requirement_id?: string;
  category: string;
  severity: 'critical' | 'high' | 'medium' | 'low';
  title: string;
  expected: string;
  actual: string;
  root_cause: string;
  suspected_files: string[];
  suggested_fix: string;
  evidence?: {
    console_errors?: string[];
    page_errors?: string[];
    failed_requests?: string[];
    network_samples?: string[];
    server_log_excerpt?: string;
    db_state_note?: string;
    viewport?: string;
    url?: string;
  };
}

export interface FunctionalQaRepairRecord {
  iteration: number;
  issue_id?: string;
  failure_category?: string;
  title: string;
  description: string;
  files_modified: string[];
  checkpoint_ref?: string;
  status: 'applied' | 'verified' | 'reverted' | 'failed' | 'blocked';
  regression_detected?: boolean;
}

export interface FunctionalQaRegressionRecord {
  test_id: string;
  requirement_id?: string;
  title: string;
  previous_status: string;
  current_status: string;
  reason: string;
  recommended_action: 'rollback_checkpoint' | 'fix_regression' | 'stop_repair_loop';
}

export interface FunctionalQaCleanupStatusRecord {
  status: 'completed' | 'partial' | 'failed' | 'not_needed';
  synthetic_records_created: number;
  cleaned_resources: string[];
  remaining_resources: string[];
  notes: string[];
}

export interface FunctionalQaRunRecord {
  id: string;
  iteration: number;
  max_iterations: number;
  scope: string;
  target?: string;
  target_url: string;
  target_source: string;
  repair_mode: string;
  verification_status: 'REAL' | 'FIXTURE' | 'NOT_VERIFIED';
  verdict?: 'PASS' | 'FAIL' | 'BLOCKED' | 'NOT_VERIFIED';
  status: 'passed' | 'failed' | 'partial' | 'blocked';
  overall_summary: string;
  requirements_tested: FunctionalQaRequirementTraceRecord[];
  test_suites: FunctionalQaSuiteRecord[];
  failures: FunctionalQaFailureRecord[];
  repairs: FunctionalQaRepairRecord[];
  regressions: FunctionalQaRegressionRecord[];
  unverified_requirements: Array<{
    requirement_id: string;
    description: string;
    reason: string;
  }>;
  cleanup_status: FunctionalQaCleanupStatusRecord;
  should_stop: boolean;
  stop_reason?: string;
  viewports_checked: string[];
  rollback_recommended?: boolean;
  warnings: string[];
  created_at: string;
  duration_ms: number;
}

export interface ErenEvent {
  id: number | string;
  seq?: number;
  sequence?: number;
  sessionId: string;
  type:
    | 'session_started'
    | 'narration'
    | 'narration_chunk'
    | 'thinking'
    | 'plan_updated'
    | 'tool_started'
    | 'tool_completed'
    | 'tool_failed'
    | 'loop_warning'
    | 'file_changed'
    | 'check_completed'
    | 'verification'
    | 'question_asked'
    | 'question_answered'
    | 'session_completed'
    | 'session_failed'
    | 'session_cancelled'
    | 'session_paused'
    | 'session_resumed'
    | 'undo_completed'
    | 'process_output'
    | 'terminal_output'
    | 'memory_retrieved'
    | 'usage_recorded'
    | 'intent_classified'
    | 'environment_selected'
    | 'UI_POPUP_REQUEST'
    | 'popup_requested'
    | 'popup_lifecycle'
    | 'popup_resolved';
  turn?: number;
  text?: string;
  message?: string;
  keyId?: string;
  keyLabel?: string;
  toolName?: string;
  tool?: string;
  toolCallId?: string;
  requestId?: string;
  lifecycleStage?: ErenPopupLifecycleStage;
  toolArgs?: Record<string, unknown>;
  input?: Record<string, unknown>;
  output?: unknown;
  summary?: string;
  error?: string;
  reason?: string;
  status?: string;
  durationMs?: number;
  filePath?: string;
  operation?: 'create' | 'created' | 'edit' | 'updated' | 'delete' | 'deleted' | 'rename';
  diff?: string;
  addedLines?: number;
  removedLines?: number;
  functionalQaMilestone?: string;
  detail?: string;
  stream?: 'stdout' | 'stderr';
  cwd?: string;
  command?: string;
  processStatus?: string;
  usage?: ErenUsageMetrics;
  timestamp: string;
}

export interface ErenPendingQuestion {
  toolCallId: string;
  question: string;
  options: string[];
  requestedAt: string;
}

export interface ErenMemoryAttributionSource {
  id: string;
  memoryTable: 'user' | 'project';
  category: 'user_profile' | 'project' | 'episodic' | 'procedural';
  memoryKind: string;
  title: string;
  projectId: string | null;
  sourcePrecedence: string;
  confidence: number;
  importance: number;
  relevanceScore: number;
  updatedAt: string;
  excerpt: string;
}

export interface ErenMemoryAttributionSummary {
  projectMemoriesCount: number;
  userPreferencesCount: number;
  episodicMemoriesCount: number;
  proceduralMemoriesCount: number;
  snapshotVersion: number | null;
  summaryLabel: string;
  sources: ErenMemoryAttributionSource[];
}

export interface ErenTraceData {
  sessionId: string;
  projectId: string;
  userId?: string;
  conversationId?: string;
  turnOrder?: number;
  task: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'paused' | 'waiting_for_user';
  createdAt: string;
  updatedAt?: string;
  completedAt?: string;
  pausedAt?: string;
  pauseReason?: string;
  errorCode?: string;
  pendingQuestion?: ErenPendingQuestion;
  pendingPopup?: ErenPopupRequest;
  popupQueueLength?: number;
  resolvedPopups?: ErenPopupResolution[];
  summary?: string;
  error?: string;
  plan?: ErenPlan;
  narration: string[];
  changedFiles: ErenChangedFile[];
  visualQaRuns?: VisualQaRunRecord[];
  functionalQaRuns?: FunctionalQaRunRecord[];
  memoryAttribution?: ErenMemoryAttributionSummary;
  executionState?: 'active' | 'completed' | 'failed' | 'blocked';
  qaVerdict?: 'PASS' | 'FAIL' | 'BLOCKED' | 'NOT_VERIFIED';
  executionGate?: {
    executionAllowed: boolean;
    requiresClarification?: boolean;
    category: string;
    toolScope: string;
    targetSurface?: string;
    isExplicitBrowserRequest?: boolean;
    isExplicitAndroidPwaRequest?: boolean;
    requiresApproval?: boolean;
    reason: string;
  };
  activeEnvironment?: string | null;
  unifiedEnvironment?: string | null;
  activeBrowserSessionId?: string | null;
  activeTabId?: string | null;
  latestBrowserUrl?: string | null;
  latestScreenshotId?: string | null;
  latestVerificationStatus?: 'REAL' | 'FIXTURE' | 'NOT_VERIFIED' | null;
  activeAutonomyTaskId?: string | null;
  modelRoutingDecisions?: ErenModelRoutingDecisionRecord[];
  recoveryAttempts?: ErenRecoveryAttemptRecord[];
  usage: ErenUsageMetrics;
  undoAvailable: boolean;
  events: ErenEvent[];
}

export function extractErenUsedKeyLabels(events: ErenEvent[]): string[] {
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const event of events) {
    if (event.type !== 'usage_recorded') continue;
    const label = typeof event.keyLabel === 'string' ? event.keyLabel.trim() : '';
    if (!label || seen.has(label)) continue;
    seen.add(label);
    labels.push(label);
  }
  return labels;
}

export function getErenEventSeq(event: Partial<ErenEvent>, fallback = 0): number {
  if (typeof event.seq === 'number' && Number.isFinite(event.seq)) return event.seq;
  if (typeof event.sequence === 'number' && Number.isFinite(event.sequence)) return event.sequence;
  if (typeof event.id === 'number' && Number.isFinite(event.id)) return event.id;
  if (typeof event.id === 'string' && /^\d+$/.test(event.id.trim())) {
    return Number.parseInt(event.id.trim(), 10);
  }
  return fallback;
}

export function erenEventDedupeKey(sessionId: string, event: Partial<ErenEvent>): string {
  const sid = event.sessionId || sessionId || 'unknown';
  const seq = getErenEventSeq(event, -1);
  if (seq > 0) return `${sid}:${seq}`;
  if (event.id !== undefined && event.id !== null) return `${sid}:id:${String(event.id)}`;
  return `${sid}:${event.type ?? 'event'}:${event.toolCallId ?? ''}:${event.timestamp ?? ''}`;
}

const TRUNCATED_PLACEHOLDER = '[truncated]';

function isTruncatedPlaceholder(value: unknown): boolean {
  return typeof value === 'string' && value.trim() === TRUNCATED_PLACEHOLDER;
}

function sanitizeEventRecord(
  rec: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!rec) return undefined;
  let hasUsableValue = false;
  const cleaned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (isTruncatedPlaceholder(v)) continue;
    cleaned[k] = v;
    hasUsableValue = true;
  }
  return hasUsableValue ? cleaned : undefined;
}

export function hasTruncatedErenEventFields(raw: Record<string, unknown>): boolean {
  const checkRec = (obj: unknown): boolean => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
    return Object.values(obj as Record<string, unknown>).some((v) => isTruncatedPlaceholder(v));
  };
  return (
    isTruncatedPlaceholder(raw.filePath) ||
    checkRec(raw.input) ||
    checkRec(raw.toolArgs) ||
    checkRec(raw.output)
  );
}

export interface ParsedErenSseResult {
  events: Record<string, unknown>[];
  remainder: string;
}

/**
 * Incrementally parses SSE text chunks into raw Eren event objects.
 * Handles both LF and CRLF line endings, multi-line `data:` blocks,
 * `event:` fallback types, `id:` sequence numbers, and wrapped `{ erenEvent }` payloads.
 */
export function parseErenSseFrames(
  chunk: string,
  prevBuffer = '',
  flush = false,
): ParsedErenSseResult {
  const normalized = (prevBuffer + chunk).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const rawFrames = normalized.split('\n\n');
  const remainder = flush ? '' : (rawFrames.pop() ?? '');
  const events: Record<string, unknown>[] = [];

  for (const frame of rawFrames) {
    if (!frame.trim()) continue;
    const lines = frame.split('\n');
    let frameId: number | undefined;
    let eventName: string | undefined;
    const dataLines: string[] = [];

    for (const line of lines) {
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('id:')) {
        const parsedId = Number.parseInt(line.slice(3).trim(), 10);
        if (Number.isFinite(parsedId)) {
          frameId = parsedId;
        }
      } else if (line.startsWith('event:')) {
        const ev = line.slice(6).trim();
        if (ev) eventName = ev;
      } else if (line.startsWith('data:')) {
        const value = line.slice(5);
        dataLines.push(value.startsWith(' ') ? value.slice(1) : value);
      }
    }

    if (dataLines.length === 0) continue;
    const payloadStr = dataLines.join('\n').trim();
    if (!payloadStr || payloadStr === '[DONE]') continue;

    try {
      const parsedRaw = JSON.parse(payloadStr) as Record<string, unknown>;
      if (!parsedRaw || typeof parsedRaw !== 'object' || Array.isArray(parsedRaw)) continue;
      const unwrapped =
        parsedRaw.erenEvent &&
        typeof parsedRaw.erenEvent === 'object' &&
        !Array.isArray(parsedRaw.erenEvent)
          ? (parsedRaw.erenEvent as Record<string, unknown>)
          : parsedRaw;
      const candidate: Record<string, unknown> = { ...unwrapped };
      if (typeof candidate.type !== 'string' && eventName) {
        candidate.type = eventName;
      }
      if (typeof candidate.type !== 'string') continue;
      if (
        frameId !== undefined &&
        candidate.seq === undefined &&
        candidate.sequence === undefined
      ) {
        candidate.seq = frameId;
      }
      events.push(candidate);
    } catch {
      // ignore non-JSON or heartbeat frames
    }
  }

  return { events, remainder };
}

export function normalizeErenEvent(raw: Record<string, unknown>, fallbackSessionId = ''): ErenEvent {
  const seqCandidate =
    typeof raw.seq === 'number' && Number.isFinite(raw.seq)
      ? raw.seq
      : typeof raw.sequence === 'number' && Number.isFinite(raw.sequence)
        ? raw.sequence
        : typeof raw.id === 'number' && Number.isFinite(raw.id)
          ? raw.id
          : typeof raw.id === 'string' && /^\d+$/.test(raw.id.trim())
            ? Number.parseInt(raw.id.trim(), 10)
            : undefined;
  const toolName =
    typeof raw.toolName === 'string'
      ? raw.toolName
      : typeof raw.tool === 'string'
        ? raw.tool
        : undefined;
  const rawToolArgs =
    raw.toolArgs && typeof raw.toolArgs === 'object' && !Array.isArray(raw.toolArgs)
      ? (raw.toolArgs as Record<string, unknown>)
      : raw.input && typeof raw.input === 'object' && !Array.isArray(raw.input)
        ? (raw.input as Record<string, unknown>)
        : undefined;
  const toolArgs = sanitizeEventRecord(rawToolArgs);
  const text =
    typeof raw.text === 'string' && !isTruncatedPlaceholder(raw.text)
      ? raw.text
      : typeof raw.message === 'string' && !isTruncatedPlaceholder(raw.message)
        ? raw.message
        : undefined;
  const rawOutputObj =
    raw.output && typeof raw.output === 'object' && !Array.isArray(raw.output)
      ? (raw.output as Record<string, unknown>)
      : undefined;
  const outputObj = sanitizeEventRecord(rawOutputObj);
  const filePathCandidate =
    typeof raw.filePath === 'string' && !isTruncatedPlaceholder(raw.filePath)
      ? raw.filePath
      : typeof toolArgs?.path === 'string' && !isTruncatedPlaceholder(toolArgs.path)
        ? toolArgs.path
        : typeof toolArgs?.filePath === 'string' && !isTruncatedPlaceholder(toolArgs.filePath)
          ? toolArgs.filePath
          : typeof outputObj?.filePath === 'string' && !isTruncatedPlaceholder(outputObj.filePath)
            ? outputObj.filePath
            : undefined;
  const operationCandidate =
    typeof raw.operation === 'string'
      ? (raw.operation as ErenEvent['operation'])
      : typeof outputObj?.operation === 'string'
        ? (outputObj.operation as ErenEvent['operation'])
        : undefined;
  const durationMs =
    typeof raw.durationMs === 'number'
      ? raw.durationMs
      : typeof outputObj?.durationMs === 'number'
        ? outputObj.durationMs
        : undefined;
  const error =
    typeof raw.error === 'string' && !isTruncatedPlaceholder(raw.error)
      ? raw.error
      : typeof outputObj?.error === 'string' && !isTruncatedPlaceholder(outputObj.error)
        ? outputObj.error
        : undefined;

  const streamCandidate =
    raw.stream === 'stdout' || raw.stream === 'stderr'
      ? raw.stream
      : outputObj?.stream === 'stdout' || outputObj?.stream === 'stderr'
        ? (outputObj.stream as 'stdout' | 'stderr')
        : undefined;
  const cwdCandidate =
    typeof raw.cwd === 'string' && !isTruncatedPlaceholder(raw.cwd)
      ? raw.cwd
      : typeof outputObj?.cwd === 'string' && !isTruncatedPlaceholder(outputObj.cwd)
        ? outputObj.cwd
        : undefined;
  const commandCandidate =
    typeof raw.command === 'string' && !isTruncatedPlaceholder(raw.command)
      ? raw.command
      : typeof outputObj?.command === 'string' && !isTruncatedPlaceholder(outputObj.command)
        ? outputObj.command
        : undefined;
  const processStatusCandidate =
    typeof raw.processStatus === 'string'
      ? raw.processStatus
      : typeof outputObj?.processStatus === 'string'
        ? outputObj.processStatus
        : undefined;

  return {
    ...(raw as unknown as ErenEvent),
    id: (raw.id as number | string | undefined) ?? seqCandidate ?? 0,
    ...(seqCandidate !== undefined ? { seq: seqCandidate, sequence: seqCandidate } : {}),
    sessionId: typeof raw.sessionId === 'string' && raw.sessionId ? raw.sessionId : fallbackSessionId,
    ...(toolName !== undefined ? { toolName } : {}),
    ...(toolArgs !== undefined ? { toolArgs, input: toolArgs } : { toolArgs: undefined, input: undefined }),
    ...(outputObj !== undefined ? { output: outputObj } : rawOutputObj ? { output: undefined } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(filePathCandidate !== undefined ? { filePath: filePathCandidate } : { filePath: undefined }),
    ...(operationCandidate !== undefined ? { operation: operationCandidate } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(error !== undefined ? { error } : {}),
    ...(streamCandidate !== undefined ? { stream: streamCandidate } : {}),
    ...(cwdCandidate !== undefined ? { cwd: cwdCandidate } : {}),
    ...(commandCandidate !== undefined ? { command: commandCandidate } : {}),
    ...(processStatusCandidate !== undefined ? { processStatus: processStatusCandidate } : {}),
  };
}

export function dedupeErenEvents(
  sessionId: string,
  events: ErenEvent[],
  seenKeys?: Set<string>,
): ErenEvent[] {
  const localSeen = seenKeys ?? new Set<string>();
  const deduped: ErenEvent[] = [];
  for (const raw of events) {
    const normalized = normalizeErenEvent(raw as unknown as Record<string, unknown>, sessionId);
    const key = erenEventDedupeKey(sessionId, normalized);
    if (localSeen.has(key)) continue;
    localSeen.add(key);
    deduped.push(normalized);
  }
  return deduped.sort((a, b) => getErenEventSeq(a, 0) - getErenEventSeq(b, 0));
}

export function formatErenDuration(durationMs: number): string {
  const safeMs = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 1000;
  const totalSeconds = Math.max(1, Math.round(safeMs / 1000));
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

export function formatErenTokens(totalTokens: number): string {
  const safeTokens = Number.isFinite(totalTokens) && totalTokens >= 0 ? totalTokens : 0;
  if (safeTokens >= 1_000_000) {
    return `${(safeTokens / 1_000_000).toFixed(1).replace(/\.0$/, '')}M tokens`;
  }
  if (safeTokens >= 1_000) {
    return `${Math.round(safeTokens / 1_000)}K tokens`;
  }
  return `${safeTokens} tokens`;
}

function getArgPath(args?: Record<string, unknown>, fallback?: string): string {
  if (fallback) return fallback;
  if (!args) return '';
  const candidate = args.path ?? args.filePath ?? args.target ?? args.from_path;
  return typeof candidate === 'string' ? candidate : '';
}

export function formatErenToolLabel(
  toolName?: string,
  toolArgs?: Record<string, unknown>,
  filePath?: string,
): string {
  const name = (toolName ?? 'tool').toLowerCase();
  const targetPath = getArgPath(toolArgs, filePath);
  if (name === 'read_file') {
    return targetPath ? `Read ${targetPath}` : 'Read file';
  }
  if (name === 'write_file') {
    return targetPath ? `Create ${targetPath}` : 'Write file';
  }
  if (name === 'edit_file') {
    return targetPath ? `Edit ${targetPath}` : 'Edit file';
  }
  if (name === 'delete_file') {
    return targetPath ? `Delete ${targetPath}` : 'Delete file';
  }
  if (name === 'rename_file') {
    const toPath = typeof toolArgs?.to_path === 'string' ? toolArgs.to_path : '';
    return targetPath && toPath ? `Rename ${targetPath} → ${toPath}` : targetPath ? `Rename ${targetPath}` : 'Rename file';
  }
  if (name === 'list_files') {
    return targetPath ? `List ${targetPath}` : 'List workspace files';
  }
  if (name === 'search_code' || name === 'search_files') {
    const query = typeof toolArgs?.query === 'string' ? toolArgs.query : '';
    return query ? `Search "${query}"` : 'Search code';
  }
  if (name === 'run_command' || name === 'run_check') {
    const command =
      typeof toolArgs?.command === 'string'
        ? toolArgs.command
        : typeof toolArgs?.check === 'string'
          ? `run_check(${toolArgs.check})`
          : '';
    return command ? `Run ${command}` : 'Run command';
  }
  if (name === 'start_process' || name === 'read_process_logs' || name === 'stop_process') {
    const procName = typeof toolArgs?.name === 'string' ? toolArgs.name : '';
    return procName ? `${name} ${procName}` : name;
  }
  if (name === 'preview_check' || name === 'preview_screenshot') {
    return 'Check preview';
  }
  if (name === 'update_plan') {
    return 'Update plan';
  }
  if (name === 'multi_edit') {
    const editsArr = Array.isArray(toolArgs?.edits) ? toolArgs.edits : [];
    return editsArr.length > 0
      ? `Multi-edit (${editsArr.length} ${editsArr.length === 1 ? 'change' : 'changes'})`
      : 'Multi-edit';
  }
  if (name === 'code_outline') {
    return targetPath ? `Outline ${targetPath}` : 'Code outline';
  }
  if (name === 'find_references') {
    const sym = typeof toolArgs?.symbol === 'string' ? toolArgs.symbol.trim() : '';
    return sym ? `Find references "${sym}"` : 'Find references';
  }
  if (name === 'get_diagnostics') {
    const script = typeof toolArgs?.script === 'string' ? toolArgs.script.trim() : '';
    return script ? `Diagnostics (${script})` : 'Run diagnostics';
  }
  if (name === 'review_changes') {
    return 'Review changes';
  }
  if (name === 'git_inspect') {
    const action = typeof toolArgs?.action === 'string' ? toolArgs.action.trim() : '';
    return action ? `Git inspect (${action})` : 'Git inspect';
  }
  if (name === 'web_fetch') {
    const url = typeof toolArgs?.url === 'string' ? toolArgs.url.trim() : '';
    return url ? `Fetch ${url}` : 'Web fetch';
  }
  if (name === 'web_search') {
    const q = typeof toolArgs?.query === 'string' ? toolArgs.query.trim() : '';
    return q ? `Search web "${q}"` : 'Web search';
  }
  if (name === 'download_file') {
    return targetPath ? `Download ${targetPath}` : 'Download file';
  }
  if (name === 'summon_titan') {
    const titan = typeof toolArgs?.titan_name === 'string' ? toolArgs.titan_name.trim() : '';
    return titan ? `Deploying ${titan}` : 'Deploying Titan';
  }
  if (name === 'ask_user') {
    const q = typeof toolArgs?.question === 'string' ? toolArgs.question.trim() : '';
    return q ? `Ask user: ${q}` : 'Ask user';
  }
  if (name === 'update_project_notes') {
    const sec = typeof toolArgs?.section === 'string' ? toolArgs.section.trim() : '';
    return sec ? `Update notes (${sec})` : 'Update project notes';
  }
  if (name === 'preview_interact') {
    const steps = Array.isArray(toolArgs?.steps) ? toolArgs.steps.length : 0;
    return steps > 0 ? `Preview interact (${steps} steps)` : 'Preview interact';
  }
  if (name === 'get_design_dna') {
    return 'Inspect Design DNA';
  }
  if (name === 'establish_design_dna') {
    return 'Establish Design DNA';
  }
  if (name === 'run_visual_qa') {
    const entry = typeof toolArgs?.path === 'string' && toolArgs.path.trim() ? ` (${toolArgs.path.trim()})` : '';
    return `Run Visual QA${entry}`;
  }
  if (name === 'run_functional_qa') {
    const targetLabel =
      typeof toolArgs?.target === 'string' && toolArgs.target.trim()
        ? ` (${toolArgs.target.trim()})`
        : typeof toolArgs?.scope === 'string' && toolArgs.scope.trim() && toolArgs.scope.trim() !== 'full_app'
          ? ` (${toolArgs.scope.trim()})`
          : '';
    return `Run Functional QA${targetLabel}`;
  }
  if (name === 'search_visual_assets') {
    const q = typeof toolArgs?.query === 'string' ? toolArgs.query.trim() : '';
    return q ? `Search Visual Foundry "${q}"` : 'Search Visual Foundry';
  }
  if (name === 'get_visual_asset') {
    return 'Inspect visual asset';
  }
  if (name === 'list_attached_assets') {
    return 'List attached visual assets';
  }
  if (name === 'plan_visual_install') {
    return 'Plan visual install';
  }
  if (name === 'apply_visual_install') {
    return 'Install visual assets';
  }
  if (name === 'cloud_browser') {
    const action = typeof toolArgs?.action === 'string' ? toolArgs.action.trim() : '';
    const url = typeof toolArgs?.url === 'string' ? toolArgs.url.trim() : '';
    if (action && url) return `Cloud Browser ${action} → ${url}`;
    if (action) return `Cloud Browser (${action})`;
    return url ? `Cloud Browser → ${url}` : 'Cloud Browser';
  }
  if (name === 'search_memory') {
    const q = typeof toolArgs?.query === 'string' ? toolArgs.query.trim() : '';
    return q ? `Search memory "${q}"` : 'Search personal memory';
  }
  if (name === 'save_memory') {
    const title = typeof toolArgs?.title === 'string' ? toolArgs.title.trim() : '';
    return title ? `Save memory "${title}"` : 'Save memory';
  }
  if (name === 'update_memory') {
    const rawId = toolArgs?.memory_id ?? toolArgs?.memoryId ?? toolArgs?.id;
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    return id ? `Update memory (${id.slice(0, 8)})` : 'Update memory';
  }
  if (name === 'delete_memory') {
    const rawId = toolArgs?.memory_id ?? toolArgs?.memoryId ?? toolArgs?.id;
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    return id ? `Delete memory (${id.slice(0, 8)})` : 'Delete memory';
  }
  if (name === 'get_project_context') {
    return 'Read project continuity snapshot';
  }
  if (name === 'update_project_context') {
    return 'Update project continuity snapshot';
  }
  if (name === 'get_memory_preferences') {
    return 'Check memory preferences';
  }
  if (name === 'request_popup') {
    const popupType = typeof toolArgs?.popupType === 'string' ? toolArgs.popupType.trim() : '';
    return popupType ? `Open ${popupType.replace(/_/g, ' ')} popup` : 'Open contextual popup';
  }
  return toolName ?? 'Tool call';
}

function toDiffFile(
  filePath: string,
  operation?: ErenEvent['operation'],
  diff?: string,
  addedLines?: number,
  removedLines?: number,
  fallbackChangedFile?: ErenChangedFile,
): DiffFile {
  const resolvedDiff = diff ?? fallbackChangedFile?.diff ?? '';
  const resolvedAdded = addedLines ?? fallbackChangedFile?.addedLines ?? 0;
  const resolvedRemoved = removedLines ?? fallbackChangedFile?.removedLines ?? 0;
  const op = operation ?? fallbackChangedFile?.operation ?? 'updated';
  return {
    path: filePath,
    operation:
      op === 'created' || op === 'create'
        ? 'create'
        : op === 'deleted' || op === 'delete'
          ? 'delete'
          : op === 'rename'
            ? 'rename'
            : 'edit',
    diff: resolvedDiff || `--- a/${filePath}\n+++ b/${filePath}\n@@ -1 +1 @@\n+${op} ${filePath}`,
    addedLines: resolvedAdded,
    removedLines: resolvedRemoved,
  };
}

function resolveToolKindAndVerb(
  toolName: string,
  event: ErenEvent,
  nextStatus: 'running' | 'success' | 'failed' | 'cancelled',
): { kind: ToolCall['kind']; verb: string } {
  const name = toolName.toLowerCase();
  const outputRec =
    event.output && typeof event.output === 'object' && !Array.isArray(event.output)
      ? (event.output as Record<string, unknown>)
      : undefined;
  const explicitOp = event.operation ?? (typeof outputRec?.operation === 'string' ? outputRec.operation : undefined);

  if (
    (nextStatus === 'failed' || nextStatus === 'cancelled') &&
    !['run_command', 'run_check', 'run_functional_qa', 'start_process', 'discover_terminal_capabilities'].includes(name)
  ) {
    return { kind: 'error', verb: nextStatus === 'cancelled' ? 'Cancelled' : 'Error' };
  }
  if (name === 'read_file') return { kind: 'read', verb: 'Read' };
  if (name === 'list_files') return { kind: 'read', verb: 'List' };
  if (name === 'search_files' || name === 'search_code') return { kind: 'search', verb: 'Search' };
  if (name === 'edit_file') return { kind: 'edit', verb: 'Edit' };
  if (name === 'write_file') {
    if (explicitOp === 'updated' || explicitOp === 'edit') {
      return { kind: 'edit', verb: 'Edit' };
    }
    return { kind: 'create', verb: 'Create' };
  }
  if (name === 'delete_file') return { kind: 'delete', verb: 'Delete' };
  if (name === 'rename_file') return { kind: 'rename', verb: 'Rename' };
  if (name === 'run_command' || name === 'run_check' || name === 'start_process' || name === 'read_process_logs' || name === 'stop_process' || name === 'discover_terminal_capabilities') {
    return { kind: 'command', verb: name === 'discover_terminal_capabilities' ? 'Discover' : 'Run' };
  }
  if (name === 'preview_check' || name === 'preview_screenshot' || name === 'preview_interact') return { kind: 'preview', verb: 'View' };
  if (name === 'summon_titan') return { kind: 'plan', verb: 'Deploy' };
  if (name === 'update_plan' || name === 'ask_user' || name === 'update_project_notes') return { kind: 'plan', verb: 'Update' };
  if (name === 'multi_edit') return { kind: 'edit', verb: 'Edit' };
  if (name === 'code_outline' || name === 'git_inspect' || name === 'web_fetch') return { kind: 'read', verb: 'Read' };
  if (name === 'find_references' || name === 'web_search') return { kind: 'search', verb: 'Search' };
  if (name === 'download_file') return { kind: 'create', verb: 'Download' };
  if (name === 'get_diagnostics') return { kind: 'command', verb: 'Run' };
  if (name === 'review_changes') return { kind: 'edit', verb: 'Review' };
  if (name === 'get_design_dna' || name === 'get_visual_asset' || name === 'list_attached_assets') return { kind: 'read', verb: 'Read' };
  if (name === 'establish_design_dna' || name === 'plan_visual_install') return { kind: 'plan', verb: 'Plan' };
  if (name === 'run_visual_qa') return { kind: 'preview', verb: 'Inspect' };
  if (name === 'run_functional_qa') return { kind: 'command', verb: 'Verify' };
  if (name === 'search_visual_assets') return { kind: 'search', verb: 'Search' };
  if (name === 'apply_visual_install') return { kind: 'create', verb: 'Install' };
  if (name === 'cloud_browser') return { kind: 'preview', verb: 'Browse' };
  if (name === 'search_memory') return { kind: 'search', verb: 'Recall' };
  if (name === 'save_memory') return { kind: 'create', verb: 'Remember' };
  if (name === 'update_memory' || name === 'update_project_context') return { kind: 'plan', verb: 'Update' };
  if (name === 'delete_memory') return { kind: 'delete', verb: 'Forget' };
  if (name === 'get_project_context' || name === 'get_memory_preferences') return { kind: 'read', verb: 'Recall' };
  if (name === 'request_popup') return { kind: 'plan', verb: 'Configure' };
  return { kind: nextStatus === 'failed' ? 'error' : undefined, verb: toolName || 'Run' };
}

export interface BuildErenTranscriptOptions {
  revertedFileCount?: number | null;
  undoPending?: boolean;
  onUndo?: () => void;
}

export function extractErenSpeakableText(trace: ErenTraceData): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  for (const rawEvent of trace.events ?? []) {
    const event = rawEvent as unknown as { type?: string; status?: string; text?: string; message?: string; summary?: string };
    if (event.type === 'narration' && event.status !== 'thinking') {
      const text = (event.text ?? event.message ?? event.summary ?? '').trim();
      if (text && !seen.has(text)) {
        seen.add(text);
        parts.push(text);
      }
    }
  }
  const finalSummary = (trace.summary ?? '').trim();
  if (finalSummary && !seen.has(finalSummary)) {
    parts.push(finalSummary);
  }
  return parts.join('\n\n');
}

export function buildErenNarrativeRun(
  trace: ErenTraceData,
  options: BuildErenTranscriptOptions = {},
): NarrativeRunData {
  const items: NarrativeItem[] = [
    {
      kind: 'user',
      id: `eren-user-${trace.sessionId}`,
      text: trace.task,
      timestamp: trace.createdAt,
    },
  ];

  const eventMemoryAttribution = [...trace.events]
    .reverse()
    .find((ev) => ev.type === 'memory_retrieved' && ev.output && typeof ev.output === 'object')
    ?.output as ErenMemoryAttributionSummary | undefined;
  const effectiveMemoryAttribution = trace.memoryAttribution ?? eventMemoryAttribution;
  const hasVisibleMemoryAttribution = Boolean(
    effectiveMemoryAttribution &&
      (effectiveMemoryAttribution.projectMemoriesCount > 0 ||
        effectiveMemoryAttribution.userPreferencesCount > 0 ||
        effectiveMemoryAttribution.episodicMemoriesCount > 0 ||
        effectiveMemoryAttribution.proceduralMemoriesCount > 0 ||
        effectiveMemoryAttribution.snapshotVersion !== null ||
        effectiveMemoryAttribution.sources.length > 0),
  );

  if (hasVisibleMemoryAttribution && effectiveMemoryAttribution) {
    items.push({
      kind: 'custom',
      id: `eren-memory-${trace.sessionId}`,
      content: (
        <details className="eren-plan-disclosure" data-testid="details-eren-memory">
          <summary className="eren-plan-summary" data-testid="summary-eren-memory">
            <span className="eren-plan-summary-label" style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
              <AppIcon name="tools.thinking" size={13} />
              <span>{effectiveMemoryAttribution.summaryLabel}</span>
            </span>
            <AppIcon name="chrome.expand" size={13} className="eren-plan-chevron" />
          </summary>
          <div className="eren-qa-body" data-testid="panel-eren-memory-sources" style={{ paddingTop: '8px' }}>
            {effectiveMemoryAttribution.snapshotVersion !== null && (
              <div style={{ fontSize: '12px', color: 'var(--muted)', marginBottom: '6px' }}>
                Project continuity snapshot v{effectiveMemoryAttribution.snapshotVersion} attached
              </div>
            )}
            {effectiveMemoryAttribution.sources.length > 0 ? (
              <ul className="eren-plan-list" data-testid="list-eren-memory-sources">
                {effectiveMemoryAttribution.sources.map((src) => (
                  <li key={src.id} className="eren-plan-item" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: '2px' }}>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center', fontSize: '12px' }}>
                      <strong>{src.title}</strong>
                      <span style={{ color: 'var(--muted)', fontFamily: 'var(--font-code)', fontSize: '11px' }}>
                        {src.category} · {src.sourcePrecedence} · {Math.round(src.confidence * 100)}% conf
                      </span>
                    </div>
                    {src.excerpt ? (
                      <small style={{ color: 'var(--muted)', fontSize: '11px', lineHeight: 1.45 }}>
                        {src.excerpt}
                      </small>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : (
              <div style={{ fontSize: '12px', color: 'var(--muted)' }}>
                Context synthesized from project snapshot state.
              </div>
            )}
          </div>
        </details>
      ),
    });
  }

  // If plan exists on trace, insert Claude Code-style collapsible plan checklist
  if (trace.plan && trace.plan.steps && trace.plan.steps.length > 0) {
    const steps = trace.plan.steps;
    const completedCount = steps.filter((s) => s.status === 'completed').length;
    const totalCount = steps.length;
    items.push({
      kind: 'custom',
      id: `eren-plan-${trace.sessionId}`,
      content: (
        <details className="eren-plan-disclosure" data-testid="details-eren-plan">
          <summary className="eren-plan-summary" data-testid="summary-eren-plan">
            <span className="eren-plan-summary-label">
              Plan {completedCount}/{totalCount}
            </span>
            <AppIcon name="chrome.expand" size={13} className="eren-plan-chevron" />
          </summary>
          <ul className="eren-plan-list" data-testid="list-eren-plan">
            {steps.map((step, sIdx) => {
              const isDone = step.status === 'completed';
              const inProgress = step.status === 'in_progress';
              return (
                <li key={sIdx} className={`eren-plan-item is-${step.status}`} data-testid={`plan-item-${sIdx}`}>
                  {isDone ? (
                    <AppIcon name="chrome.checkCircle" size={13} className="eren-plan-icon is-completed" />
                  ) : inProgress ? (
                    <AnimatedIcon
                      name="tools.plan"
                      state={trace.status === 'running' ? 'running' : 'idle'}
                      mode="loop"
                      size={13}
                      className="eren-plan-icon is-in-progress"
                    />
                  ) : (
                    <AppIcon name="states.idle" size={13} className="eren-plan-icon is-pending" />
                  )}
                  <span className={`eren-plan-text ${isDone ? 'is-completed' : ''}`}>{step.description}</span>
                </li>
              );
            })}
          </ul>
        </details>
      ),
    });
  }

  const changedFileByPath = new Map<string, ErenChangedFile>();
  for (const changed of trace.changedFiles) {
    changedFileByPath.set(changed.path, changed);
  }

  const undoEvent = [...trace.events].reverse().find((ev) => ev.type === 'undo_completed');
  const parsedUndoCount = undoEvent?.summary?.match(/(\d+)/)?.[1];
  const effectiveRevertedCount =
    options.revertedFileCount !== undefined && options.revertedFileCount !== null
      ? options.revertedFileCount
      : parsedUndoCount
        ? Number.parseInt(parsedUndoCount, 10)
        : undoEvent
          ? Math.max(1, trace.changedFiles.length)
          : null;

  let pendingCalls: ToolCall[] = [];
  let batchCounter = 0;
  let checkpointInserted = false;
  let sawFileChangeInBatch = false;
  const narrationTextsRendered = new Set<string>();
  const toolStartedTs = new Map<string, number>();

  const renderCheckpointItem = (): NarrativeItem => ({
    kind: 'custom',
    id: `eren-checkpoint-${trace.sessionId}`,
    content: (
      <div
        className={`eren-checkpoint-row${effectiveRevertedCount !== null ? ' is-reverted' : ''}`}
        data-testid="row-eren-checkpoint"
      >
        <span className="eren-checkpoint-dot" aria-hidden="true" />
        {effectiveRevertedCount !== null ? (
          <span className="eren-checkpoint-label" data-testid="text-eren-reverted">
            Reverted {effectiveRevertedCount} {effectiveRevertedCount === 1 ? 'file' : 'files'}
          </span>
        ) : (
          <>
            <span className="eren-checkpoint-label">Checkpoint made</span>
            {(trace.undoAvailable || options.onUndo) && (
              <button
                type="button"
                className="eren-undo-button"
                onClick={options.onUndo}
                disabled={Boolean(options.undoPending) || !trace.undoAvailable}
                data-testid="button-eren-undo"
              >
                {options.undoPending
                  ? <AnimatedIcon name="tools.undo" state="running" mode="loop" size={12} />
                  : <AppIcon name="chrome.rotateCcw" size={12} />}
                <span>{options.undoPending ? 'Undoing…' : 'Undo'}</span>
              </button>
            )}
          </>
        )}
      </div>
    ),
  });

  const flushBatch = () => {
    if (pendingCalls.length === 0) return;
    batchCounter += 1;
    const callsToFlush = pendingCalls;
    pendingCalls = [];
    items.push({
      kind: 'actions',
      id: `eren-actions-${batchCounter}`,
      label: 'Actions',
      note: '',
      calls: callsToFlush,
    });
    if (!checkpointInserted && (sawFileChangeInBatch || callsToFlush.some((call) => Boolean(call.diffFile)))) {
      checkpointInserted = true;
      sawFileChangeInBatch = false;
      items.push(renderCheckpointItem());
    }
  };

  let streamingNarrationBuffer = '';
  let streamingNarrationFirstId: string | number | null = null;
  const liveTerminalBuffers = new Map<string, string>();
  const liveStdoutBuffers = new Map<string, string>();
  const liveStderrBuffers = new Map<string, string>();

  const flushStreamingNarration = () => {
    const trimmed = streamingNarrationBuffer.trim();
    if (!trimmed) {
      streamingNarrationBuffer = '';
      streamingNarrationFirstId = null;
      return;
    }
    items.push({
      kind: 'beat',
      id: `eren-stream-${streamingNarrationFirstId ?? items.length}`,
      text: trimmed,
    });
    streamingNarrationBuffer = '';
    streamingNarrationFirstId = null;
  };

  for (const rawEvent of trace.events) {
    const event = normalizeErenEvent(rawEvent as unknown as Record<string, unknown>, trace.sessionId);

    if (event.type === 'narration_chunk') {
      const chunkText = event.text ?? event.message ?? '';
      if (chunkText) {
        if (streamingNarrationFirstId === null) {
          streamingNarrationFirstId = event.id;
        }
        streamingNarrationBuffer += chunkText;
      }
      continue;
    }

    if (event.type === 'narration' || event.type === 'thinking') {
      // Final turn narration supersedes the in-flight streaming chunk buffer for that turn
      if (event.status !== 'thinking' && event.type !== 'thinking') {
        streamingNarrationBuffer = '';
        streamingNarrationFirstId = null;
      }
      flushBatch();
      const text = (event.text ?? event.message ?? event.summary ?? '').trim();
      if (!text) continue;
      if (event.status === 'thinking' || event.type === 'thinking') {
        items.push({
          kind: 'reasoning',
          id: `eren-thinking-${event.id}`,
          title: 'Thinking',
          summary: '',
          content: text,
        });
      } else {
        narrationTextsRendered.add(text);
        items.push({
          kind: 'beat',
          id: `eren-beat-${event.id}`,
          text,
        });
      }
      continue;
    }

    if (event.type === 'terminal_output') {
      const chunkText = event.text ?? event.message ?? '';
      const outputRec =
        event.output && typeof event.output === 'object' && !Array.isArray(event.output)
          ? (event.output as Record<string, unknown>)
          : undefined;
      if (chunkText) {
        const targetCall =
          (event.toolCallId ? pendingCalls.find((call) => call.id === event.toolCallId) : undefined) ??
          [...pendingCalls]
            .reverse()
            .find(
              (call) =>
                call.tool === 'run_command' ||
                call.tool === 'run_check' ||
                call.tool === 'start_process' ||
                call.tool === 'get_diagnostics',
            );
        if (targetCall) {
          const streamKind =
            event.stream ?? (outputRec?.stream === 'stderr' || outputRec?.stream === 'stdout' ? outputRec.stream : 'stdout');
          const prev = liveTerminalBuffers.get(targetCall.id) ?? '';
          const combined = (prev + chunkText).slice(-8_000);
          liveTerminalBuffers.set(targetCall.id, combined);

          if (streamKind === 'stderr') {
            const prevErr = liveStderrBuffers.get(targetCall.id) ?? '';
            liveStderrBuffers.set(targetCall.id, (prevErr + chunkText).slice(-8_000));
          } else {
            const prevOut = liveStdoutBuffers.get(targetCall.id) ?? '';
            liveStdoutBuffers.set(targetCall.id, (prevOut + chunkText).slice(-8_000));
          }

          const existingCwd =
            event.cwd ??
            (typeof outputRec?.cwd === 'string' ? outputRec.cwd : undefined);
          const existingCommand =
            event.command ??
            (typeof outputRec?.command === 'string' ? outputRec.command : undefined);
          const existingProcStatus =
            event.processStatus ??
            (typeof outputRec?.processStatus === 'string' ? outputRec.processStatus : 'running');

          targetCall.result = {
            ...(targetCall.result && typeof targetCall.result === 'object' && !Array.isArray(targetCall.result)
              ? (targetCall.result as Record<string, unknown>)
              : {}),
            stdout: liveStdoutBuffers.get(targetCall.id) ?? '',
            stderr: liveStderrBuffers.get(targetCall.id) ?? '',
            output: combined,
            ...(existingCwd ? { cwd: existingCwd } : {}),
            ...(existingCommand ? { command: existingCommand } : {}),
            processStatus: existingProcStatus,
            streaming: true,
          };
          const lastNonEmptyLine = combined
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean)
            .pop();
          if (lastNonEmptyLine) {
            targetCall.summary = lastNonEmptyLine.slice(0, 140);
          }
        }
      }
      continue;
    }

    if (event.type === 'check_completed') {
      const milestone =
        typeof event.functionalQaMilestone === 'string' && event.functionalQaMilestone.trim()
          ? event.functionalQaMilestone.trim()
          : '';
      if (milestone) {
        const runningFqaCall = [...pendingCalls]
          .reverse()
          .find((call) => call.tool === 'run_functional_qa' && call.status === 'running');
        if (runningFqaCall) {
          const detailText = typeof event.detail === 'string' && event.detail.trim() ? event.detail.trim() : '';
          runningFqaCall.summary = detailText ? `${milestone}: ${detailText}` : milestone;
        }
      }
      continue;
    }

    if (event.type === 'tool_started') {
      flushStreamingNarration();
      const toolName = event.toolName ?? event.tool ?? 'tool';
      const args = event.toolArgs ?? event.input;
      const callId = event.toolCallId ?? `call-${event.id}`;
      const ts = event.timestamp ? Date.parse(event.timestamp) : NaN;
      if (Number.isFinite(ts)) {
        toolStartedTs.set(callId, ts);
      }
      const existing = pendingCalls.find((call) => call.id === callId);
      if (!existing) {
        const targetPath = getArgPath(args, event.filePath);
        const meta = resolveToolKindAndVerb(toolName, event, 'running');
        pendingCalls.push({
          id: callId,
          tool: toolName,
          kind: meta.kind,
          verb: meta.verb,
          ...(targetPath ? { target: targetPath } : {}),
          label: formatErenToolLabel(toolName, args, event.filePath),
          status: 'running',
          args,
          summary: event.summary,
          timestamp: event.timestamp,
        });
      }
      continue;
    }

    if (event.type === 'file_changed' && event.filePath) {
      sawFileChangeInBatch = true;
      const diffFile = toDiffFile(
        event.filePath,
        event.operation,
        event.diff,
        event.addedLines,
        event.removedLines,
        changedFileByPath.get(event.filePath),
      );
      const matchingCall =
        (event.toolCallId ? pendingCalls.find((call) => call.id === event.toolCallId) : undefined) ??
        [...pendingCalls]
          .reverse()
          .find(
            (call) =>
              getArgPath(call.args as Record<string, unknown> | undefined) === event.filePath ||
              call.tool === 'write_file' ||
              call.tool === 'edit_file' ||
              call.tool === 'multi_edit' ||
              call.tool === 'update_project_notes' ||
              call.tool === 'delete_file' ||
              call.tool === 'rename_file',
          );
      if (matchingCall) {
        matchingCall.diffFile = diffFile;
        if (!matchingCall.target) matchingCall.target = event.filePath;
        if (diffFile.operation === 'create') {
          matchingCall.kind = 'create';
          matchingCall.verb = 'Create';
        } else if (diffFile.operation === 'delete') {
          matchingCall.kind = 'delete';
          matchingCall.verb = 'Delete';
        } else if (diffFile.operation === 'edit') {
          matchingCall.kind = 'edit';
          matchingCall.verb = 'Edit';
        }
      } else {
        const inferredOp = event.operation === 'deleted' || event.operation === 'delete'
          ? 'delete'
          : event.operation === 'created' || event.operation === 'create'
            ? 'create'
            : 'edit';
        pendingCalls.push({
          id: event.toolCallId ?? `file-${event.id}`,
          tool: inferredOp === 'delete' ? 'delete_file' : inferredOp === 'create' ? 'write_file' : 'edit_file',
          kind: inferredOp,
          verb: inferredOp === 'delete' ? 'Delete' : inferredOp === 'create' ? 'Create' : 'Edit',
          target: event.filePath,
          label: `${inferredOp === 'create' ? 'Create' : inferredOp === 'delete' ? 'Delete' : 'Edit'} ${event.filePath}`,
          status: 'success',
          args: { path: event.filePath },
          diffFile,
          timestamp: event.timestamp,
        });
      }
      continue;
    }

    if (event.type === 'tool_completed' || event.type === 'tool_failed') {
      const toolName = event.toolName ?? event.tool ?? 'tool';
      const args = event.toolArgs ?? event.input;
      const outputRec =
        event.output && typeof event.output === 'object' && !Array.isArray(event.output)
          ? (event.output as Record<string, unknown>)
          : undefined;
      const callId = event.toolCallId ?? `call-${event.id}`;
      const existing = pendingCalls.find((call) => call.id === callId);
      const isCancelledEvent =
        event.status === 'cancelled' ||
        outputRec?.aborted === true ||
        outputRec?.interrupted === true ||
        outputRec?.cancellationStatus === 'cancelled' ||
        outputRec?.processStatus === 'cancelled';
      const nextStatus: 'success' | 'failed' | 'cancelled' = isCancelledEvent
        ? 'cancelled'
        : event.type === 'tool_failed' ||
            event.status === 'failed' ||
            event.status === 'error' ||
            outputRec?.ok === false
          ? 'failed'
          : 'success';
      const resolvedArgs = (existing?.args as Record<string, unknown> | undefined) ?? args;
      const targetPath = getArgPath(resolvedArgs, event.filePath);
      const isWriteTool =
        toolName === 'write_file' ||
        toolName === 'edit_file' ||
        toolName === 'multi_edit' ||
        toolName === 'update_project_notes' ||
        toolName === 'delete_file' ||
        toolName === 'rename_file';
      const maybeChangedFile = targetPath ? changedFileByPath.get(targetPath) : undefined;
      const meta = resolveToolKindAndVerb(toolName, event, nextStatus);
      const errorText =
        event.error ??
        (typeof outputRec?.error === 'string' ? outputRec.error : undefined) ??
        (nextStatus === 'failed' || nextStatus === 'cancelled' ? event.message ?? event.summary : undefined);
      const completedTs = event.timestamp ? Date.parse(event.timestamp) : NaN;
      const startedTs = toolStartedTs.get(callId);
      const computedDurationMs =
        typeof event.durationMs === 'number'
          ? event.durationMs
          : typeof outputRec?.durationMs === 'number'
            ? outputRec.durationMs
            : Number.isFinite(completedTs) && startedTs !== undefined
              ? Math.max(0, completedTs - startedTs)
              : undefined;

      const rawMsg = typeof event.message === 'string' ? event.message.trim() : '';
      const isBoilerplateMsg =
        !rawMsg ||
        /^[a-z0-9_]+\s+completed\.?$/i.test(rawMsg) ||
        /^Running\s+[a-z0-9_]+$/i.test(rawMsg);
      const resolvedSummary =
        event.summary ??
        (!isBoilerplateMsg ? rawMsg : undefined);

      const streamedStdout = liveStdoutBuffers.get(callId);
      const streamedStderr = liveStderrBuffers.get(callId);
      const streamedCombined = liveTerminalBuffers.get(callId);
      const mergedFinalResult =
        outputRec
          ? {
              ...outputRec,
              ...(typeof outputRec.stdout !== 'string' && streamedStdout ? { stdout: streamedStdout } : {}),
              ...(typeof outputRec.stderr !== 'string' && streamedStderr ? { stderr: streamedStderr } : {}),
              ...(typeof outputRec.output !== 'string' && streamedCombined ? { output: streamedCombined } : {}),
              streaming: false,
            }
          : event.output;

      if (existing) {
        existing.status = nextStatus;
        existing.kind = existing.diffFile && nextStatus === 'success' ? existing.kind ?? meta.kind : meta.kind;
        existing.verb = meta.verb;
        if (!existing.target && targetPath) existing.target = targetPath;
        if (resolvedArgs && !existing.args) existing.args = resolvedArgs;
        if (resolvedSummary) existing.summary = resolvedSummary;
        if (mergedFinalResult !== undefined) existing.result = mergedFinalResult;
        if (errorText) existing.error = errorText;
        if (computedDurationMs !== undefined) existing.durationMs = computedDurationMs;
        if (isWriteTool && targetPath && !existing.diffFile && nextStatus === 'success') {
          sawFileChangeInBatch = true;
          existing.diffFile = toDiffFile(
            targetPath,
            event.operation ?? (typeof outputRec?.operation === 'string' ? (outputRec.operation as ErenEvent['operation']) : undefined) ?? maybeChangedFile?.operation,
            event.diff,
            event.addedLines,
            event.removedLines,
            maybeChangedFile,
          );
        }
      } else {
        const diffFile =
          isWriteTool && targetPath && nextStatus === 'success'
            ? toDiffFile(
                targetPath,
                event.operation ?? (typeof outputRec?.operation === 'string' ? (outputRec.operation as ErenEvent['operation']) : undefined) ?? maybeChangedFile?.operation,
                event.diff,
                event.addedLines,
                event.removedLines,
                maybeChangedFile,
              )
            : undefined;
        if (diffFile) {
          sawFileChangeInBatch = true;
        }
        pendingCalls.push({
          id: callId,
          tool: toolName,
          kind: meta.kind,
          verb: meta.verb,
          ...(targetPath ? { target: targetPath } : {}),
          label: formatErenToolLabel(toolName, resolvedArgs, event.filePath),
          status: nextStatus,
          args: resolvedArgs,
          ...(event.output !== undefined ? { result: event.output } : {}),
          ...(errorText ? { error: errorText } : {}),
          ...(computedDurationMs !== undefined ? { durationMs: computedDurationMs } : {}),
          summary: resolvedSummary,
          diffFile,
          timestamp: event.timestamp,
        });
      }
      continue;
    }
  }

  flushBatch();

  const finalSummary = (trace.summary ?? '').trim();
  // Only render in-flight streaming narration when finalSummary has not yet superseded it
  if (streamingNarrationBuffer.trim() && !finalSummary) {
    flushStreamingNarration();
  }

  if (!checkpointInserted && (trace.changedFiles.length > 0 || effectiveRevertedCount !== null)) {
    checkpointInserted = true;
    items.push(renderCheckpointItem());
  }

  if (finalSummary && !narrationTextsRendered.has(finalSummary)) {
    items.push({
      kind: 'custom',
      id: `eren-summary-prose-${trace.sessionId}`,
      content: (
        <div className="eren-final-prose" data-testid="prose-eren-final-summary">
          <MarkdownRenderer content={finalSummary} />
        </div>
      ),
    });
  }

  if (trace.status === 'failed' && trace.error) {
    items.push({
      kind: 'beat',
      id: `eren-error-${trace.sessionId}`,
      text: trace.error,
    });
  }

  return {
    id: trace.sessionId,
    project: trace.projectId,
    mode: 'Eren',
    title: trace.task,
    status: (trace.status === 'paused' || trace.status === 'waiting_for_user' ? 'waiting' : trace.status),
    items,
    stages: [],
    summary: undefined,
  };
}

function mergeVisualQaRuns(
  existing: VisualQaRunRecord[] | undefined,
  incoming: VisualQaRunRecord[],
): VisualQaRunRecord[] {
  const map = new Map<string, VisualQaRunRecord>();
  for (const run of existing ?? []) {
    if (run && run.id) map.set(run.id, run);
  }
  for (const run of incoming) {
    if (run && run.id) {
      const prev = map.get(run.id);
      if (!prev || (run.viewports?.some((v) => v.thumbnailBase64) && !prev.viewports?.some((v) => v.thumbnailBase64))) {
        map.set(run.id, run);
      }
    }
  }
  return Array.from(map.values()).sort((a, b) => a.iteration - b.iteration);
}

function extractVisualQaRunsFromEvents(events: ErenEvent[]): VisualQaRunRecord[] {
  const runs: VisualQaRunRecord[] = [];
  for (const ev of events) {
    const out = ev.output && typeof ev.output === 'object' && !Array.isArray(ev.output)
      ? (ev.output as Record<string, unknown>)
      : undefined;
    const candidate = out?.visualQaReport as VisualQaRunRecord | undefined;
    if (candidate && typeof candidate === 'object' && typeof candidate.id === 'string') {
      runs.push(candidate);
    }
  }
  return runs;
}

const STOP_REASON_LABELS: Record<string, string> = {
  passed: 'Quality threshold met',
  max_iterations_reached: 'Stopped at 3-iteration safety limit',
  regression_detected: 'Stopped early due to score or issue regression',
  no_meaningful_delta: 'Stopped early (no meaningful delta between iterations)',
  browser_unavailable: 'Headless Chromium unavailable in runtime',
  missing_screenshots: 'Viewport screenshots unavailable',
  aborted: 'Visual QA cancelled',
};

function VisualQaReportDisclosure({ runs }: { runs: VisualQaRunRecord[] }) {
  const ordered = useMemo(
    () => [...runs].sort((a, b) => a.iteration - b.iteration),
    [runs],
  );
  const latest = ordered[ordered.length - 1];
  const [selectedIdx, setSelectedIdx] = useState<number>(() => Math.max(0, ordered.length - 1));

  useEffect(() => {
    setSelectedIdx(Math.max(0, ordered.length - 1));
  }, [ordered.length]);

  const active = ordered[selectedIdx] ?? latest;
  if (!active) return null;

  const scoreDeltaLabel =
    typeof active.score_delta === 'number'
      ? `${active.score_delta >= 0 ? '+' : ''}${active.score_delta} vs prev`
      : null;
  const criticalCount = active.critical_issues.length;
  const highCount = active.issues.filter((i) => i.severity === 'high').length;
  const mediumLowCount = active.issues.filter((i) => i.severity === 'medium' || i.severity === 'low').length;

  return (
    <details className="eren-qa-disclosure" data-testid="details-eren-visual-qa">
      <summary className="eren-qa-summary" data-testid="summary-eren-visual-qa">
        <span className="eren-qa-summary-main">
          <span className={`eren-qa-status-dot ${active.verification_status === 'NOT_VERIFIED' ? 'is-muted' : active.passed ? 'is-pass' : 'is-warn'}`} aria-hidden="true" />
          <span className="eren-qa-title">Visual QA</span>
          <span className="eren-qa-meta">
            Iter {active.iteration}/{active.max_iterations}
            {' · '}
            {active.verification_status === 'NOT_VERIFIED'
              ? 'Not verified'
              : `${active.scores.overall_score}/100 (${active.passed ? 'Passed' : 'Needs attention'})`}
            {scoreDeltaLabel ? ` · ${scoreDeltaLabel}` : ''}
            {' · '}
            {active.verification_status}
          </span>
        </span>
        <AppIcon name="chrome.chevronRight" size={13} className="eren-qa-chevron" />
      </summary>

      <div className="eren-qa-body" data-testid="panel-eren-visual-qa-body">
        {ordered.length > 1 && (
          <div className="eren-qa-iter-tabs" role="tablist" aria-label="Visual QA iterations">
            {ordered.map((r, idx) => (
              <button
                key={r.id}
                type="button"
                role="tab"
                aria-selected={idx === selectedIdx}
                className={`eren-qa-iter-tab ${idx === selectedIdx ? 'is-active' : ''}`}
                onClick={() => setSelectedIdx(idx)}
                data-testid={`button-visual-qa-iter-${r.iteration}`}
              >
                Iter {r.iteration} · {r.verification_status === 'NOT_VERIFIED' ? 'N/A' : `${r.scores.overall_score}`}
              </button>
            ))}
          </div>
        )}

        <div className="eren-qa-boundary-bar">
          <strong>Automated vs AI Assessment</strong>
          <p>{active.assessment_boundary}</p>
          {active.ai_visual_assessment?.summary ? (
            <p className="eren-qa-ai-note">
              <span>AI Multimodal Critique:</span> {active.ai_visual_assessment.summary}
            </p>
          ) : (
            <p className="eren-qa-ai-note is-none">
              AI Multimodal Critique: not attached for this pass (scores below reflect Automated Browser Checks only).
            </p>
          )}
        </div>

        {active.viewports.length > 0 && (
          <div className="eren-qa-viewports" data-testid="grid-visual-qa-viewports">
            {active.viewports.map((vp) => (
              <div key={vp.viewport} className="eren-qa-viewport-card" data-testid={`card-visual-qa-${vp.viewport}`}>
                {vp.thumbnailBase64 ? (
                  <img
                    src={`data:${vp.thumbnailMimeType || 'image/jpeg'};base64,${vp.thumbnailBase64}`}
                    alt={`${vp.label} rendered capture`}
                    className="eren-qa-viewport-thumb"
                  />
                ) : (
                  <div className="eren-qa-viewport-placeholder">No thumbnail captured</div>
                )}
                <div className="eren-qa-viewport-meta">
                  <strong>{vp.label}</strong>
                  <span>
                    {vp.horizontalOverflow ? 'Overflow detected' : 'Fits width'}
                    {' · '}
                    {vp.brokenImageCount} broken img
                    {' · '}
                    {vp.lowContrastCount} contrast warn
                  </span>
                </div>
              </div>
            ))}
          </div>
        )}

        {active.verification_status !== 'NOT_VERIFIED' && (
          <div className="eren-qa-scores-grid" data-testid="grid-visual-qa-scores">
            <div><span>Hierarchy</span><strong>{active.scores.visual_hierarchy}</strong></div>
            <div><span>Typography</span><strong>{active.scores.typography}</strong></div>
            <div><span>Spacing</span><strong>{active.scores.spacing}</strong></div>
            <div><span>Contrast</span><strong>{active.scores.color_contrast}</strong></div>
            <div><span>Assets</span><strong>{active.scores.asset_consistency}</strong></div>
            <div><span>Responsive</span><strong>{active.scores.responsiveness}</strong></div>
            <div><span>Interaction</span><strong>{active.scores.interaction_quality}</strong></div>
          </div>
        )}

        <div className="eren-qa-issue-summary">
          <span>{criticalCount} critical</span>
          <span>·</span>
          <span>{highCount} high</span>
          <span>·</span>
          <span>{mediumLowCount} medium/low</span>
          {active.stop_reason && (
            <>
              <span>·</span>
              <span>{STOP_REASON_LABELS[active.stop_reason] || active.stop_reason}</span>
            </>
          )}
        </div>

        {active.issues.length > 0 && (
          <ul className="eren-qa-issues-list" data-testid="list-visual-qa-issues">
            {active.issues.map((issue) => (
              <li key={issue.id} className={`eren-qa-issue is-${issue.severity}`}>
                <div className="eren-qa-issue-head">
                  <strong>{issue.title}</strong>
                  <span>{issue.severity.toUpperCase()} · {issue.viewport} · {issue.assessment_source === 'automated_browser' ? 'Automated' : 'AI'}</span>
                </div>
                <p>{issue.description}</p>
                <small>Suggested fix: {issue.suggested_fix}</small>
              </li>
            ))}
          </ul>
        )}

        {active.fixes_applied.length > 0 && (
          <div className="eren-qa-fixes-block">
            <strong>Fixes applied before this check</strong>
            <ul>
              {active.fixes_applied.map((fix, idx) => (
                <li key={`${fix.title}-${idx}`}>
                  <span>{fix.title}</span>
                  {fix.description ? ` — ${fix.description}` : ''}
                </li>
              ))}
            </ul>
          </div>
        )}

        {active.warnings.length > 0 && (
          <div className="eren-qa-warnings-block">
            {active.warnings.map((w, idx) => (
              <p key={idx}>{w}</p>
            ))}
          </div>
        )}
      </div>
    </details>
  );
}

function mergeFunctionalQaRuns(
  existing: FunctionalQaRunRecord[] | undefined,
  incoming: FunctionalQaRunRecord[],
): FunctionalQaRunRecord[] {
  const map = new Map<string, FunctionalQaRunRecord>();
  for (const run of existing ?? []) {
    if (run && run.id) map.set(run.id, run);
  }
  for (const run of incoming) {
    if (run && run.id) {
      map.set(run.id, run);
    }
  }
  return Array.from(map.values()).sort((a, b) => a.iteration - b.iteration);
}

function extractFunctionalQaRunsFromEvents(events: ErenEvent[]): FunctionalQaRunRecord[] {
  const runs: FunctionalQaRunRecord[] = [];
  for (const ev of events) {
    const out =
      ev.output && typeof ev.output === 'object' && !Array.isArray(ev.output)
        ? (ev.output as Record<string, unknown>)
        : undefined;
    const candidate = out?.functionalQaReport as FunctionalQaRunRecord | undefined;
    if (candidate && typeof candidate === 'object' && typeof candidate.id === 'string') {
      runs.push(candidate);
    }
  }
  return runs;
}

interface FunctionalQaMilestoneItem {
  milestone: string;
  detail?: string;
  timestamp?: string;
}

function extractFunctionalQaMilestonesFromEvents(events: ErenEvent[]): FunctionalQaMilestoneItem[] {
  const milestones: FunctionalQaMilestoneItem[] = [];
  for (const ev of events) {
    if (ev.type !== 'check_completed') continue;
    const raw = ev as unknown as Record<string, unknown>;
    const milestone =
      typeof raw.functionalQaMilestone === 'string' && raw.functionalQaMilestone.trim()
        ? raw.functionalQaMilestone.trim()
        : '';
    if (!milestone) continue;
    const detail = typeof raw.detail === 'string' && raw.detail.trim() ? raw.detail.trim() : undefined;
    milestones.push({
      milestone,
      detail,
      timestamp: ev.timestamp,
    });
  }
  return milestones;
}

const FUNCTIONAL_QA_STOP_REASON_LABELS: Record<string, string> = {
  passed: 'All planned functional checks verified',
  max_iterations_reached: 'Stopped at 3-iteration repair cap',
  repeated_failure_limit_reached: 'Stopped at 3-attempt failure signature cap',
  regression_detected: 'Stopped due to post-repair regression',
  environment_blocked: 'Blocked by missing environment or database setup',
  browser_unavailable: 'Headless Chromium unavailable in runtime',
  aborted: 'Functional QA cancelled',
  diagnose_only: 'Diagnostic pass completed',
};

function FunctionalQaReportDisclosure({
  runs,
  milestones,
  onOpenFile,
}: {
  runs: FunctionalQaRunRecord[];
  milestones: FunctionalQaMilestoneItem[];
  onOpenFile?: (path: string) => void;
}) {
  const ordered = useMemo(
    () => [...runs].sort((a, b) => a.iteration - b.iteration),
    [runs],
  );
  const latest = ordered[ordered.length - 1];
  const [selectedIdx, setSelectedIdx] = useState<number>(() => Math.max(0, ordered.length - 1));

  useEffect(() => {
    setSelectedIdx(Math.max(0, ordered.length - 1));
  }, [ordered.length]);

  const active = ordered[selectedIdx] ?? latest;
  if (!active) return null;

  let passedTests = 0;
  let totalTests = 0;
  for (const suite of active.test_suites ?? []) {
    passedTests += suite.passed_count ?? 0;
    totalTests += (suite.passed_count ?? 0) + (suite.failed_count ?? 0) + (suite.skipped_count ?? 0);
  }
  const failureCount = (active.failures ?? []).length;
  const verdictLabel =
    active.verdict ??
    (active.verification_status === 'NOT_VERIFIED'
      ? 'NOT_VERIFIED'
      : active.status === 'blocked'
        ? 'BLOCKED'
        : active.status === 'passed'
          ? 'PASS'
          : 'FAIL');
  const dotClass =
    verdictLabel === 'NOT_VERIFIED'
      ? 'is-muted'
      : verdictLabel === 'PASS'
        ? 'is-pass'
        : 'is-warn';
  const statusLabel = active.status.toUpperCase();

  return (
    <details className="eren-qa-disclosure eren-fqa-disclosure" data-testid="details-eren-functional-qa">
      <summary className="eren-qa-summary" data-testid="summary-eren-functional-qa">
        <span className="eren-qa-summary-main">
          <span className={`eren-qa-status-dot ${dotClass}`} aria-hidden="true" />
          <span className="eren-qa-title">Functional QA</span>
          <span className="eren-qa-meta eren-fqa-meta">
            Iter {active.iteration}/{active.max_iterations}
            {' · '}
            {statusLabel}
            {totalTests > 0 ? ` · ${passedTests}/${totalTests} passed` : ''}
            {failureCount > 0 ? ` · ${failureCount} ${failureCount === 1 ? 'failure' : 'failures'}` : ''}
            {' · '}
            {active.verification_status}
          </span>
          <span className="eren-qa-meta eren-fqa-verdict" data-testid="text-functional-qa-verdict">
            Verdict {verdictLabel}
          </span>
        </span>
        <AppIcon name="chrome.chevronRight" size={13} className="eren-qa-chevron eren-fqa-chevron" />
      </summary>

      <div className="eren-qa-body eren-fqa-body" data-testid="panel-eren-functional-qa-body">
        {ordered.length > 1 && (
          <div className="eren-qa-iter-tabs" role="tablist" aria-label="Functional QA iterations">
            {ordered.map((r, idx) => (
              <button
                key={r.id}
                type="button"
                role="tab"
                aria-selected={idx === selectedIdx}
                className={`eren-qa-iter-tab ${idx === selectedIdx ? 'is-active' : ''}`}
                onClick={() => setSelectedIdx(idx)}
                data-testid={`button-functional-qa-iter-${r.iteration}`}
              >
                Iter {r.iteration} · {r.status.toUpperCase()}
              </button>
            ))}
          </div>
        )}

        <div className="eren-qa-boundary-bar">
          <strong>Functional Verification Summary</strong>
          <p>{active.overall_summary}</p>
          <p className="eren-fqa-submeta">
            <span>Target: {active.target_url || 'Not started'}</span>
            <span> · </span>
            <span>Mode: {active.repair_mode}</span>
            {active.viewports_checked?.length > 0 && (
              <>
                <span> · </span>
                <span>Viewports: {active.viewports_checked.join(', ')}</span>
              </>
            )}
            {active.stop_reason && (
              <>
                <span> · </span>
                <span>{FUNCTIONAL_QA_STOP_REASON_LABELS[active.stop_reason] || active.stop_reason}</span>
              </>
            )}
          </p>
        </div>

        {milestones.length > 0 && (
          <div className="eren-fqa-section" data-testid="list-functional-qa-milestones">
            <strong className="eren-fqa-section-title">Execution Milestones</strong>
            <ol className="eren-fqa-milestones">
              {milestones.map((m, idx) => (
                <li key={`${m.milestone}-${idx}`} className="eren-fqa-milestone-item">
                  <span>{m.milestone}</span>
                  {m.detail && <small>{m.detail}</small>}
                </li>
              ))}
            </ol>
          </div>
        )}

        {(active.requirements_tested ?? []).length > 0 && (
          <div className="eren-fqa-section" data-testid="list-functional-qa-requirements">
            <strong className="eren-fqa-section-title">Requirements Traceability</strong>
            <ul className="eren-fqa-req-list">
              {active.requirements_tested.map((req) => (
                <li key={req.requirement_id} className={`eren-fqa-req-item is-${req.status}`}>
                  <div className="eren-fqa-req-head">
                    <span>{req.requirement_id}: {req.description}</span>
                    <span className="eren-fqa-state-text">{req.status.toUpperCase()}</span>
                  </div>
                  {req.evidence?.length > 0 && (
                    <small>{req.evidence.join(' · ')}</small>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}

        {(active.test_suites ?? []).length > 0 && (
          <div className="eren-fqa-section" data-testid="list-functional-qa-suites">
            <strong className="eren-fqa-section-title">Test Suites</strong>
            <div className="eren-fqa-suites-grid">
              {active.test_suites.map((suite) => (
                <div key={suite.name} className="eren-fqa-suite-card" data-testid={`card-functional-qa-suite-${suite.name}`}>
                  <div className="eren-fqa-suite-head">
                    <strong>{suite.name}</strong>
                    <span className="eren-fqa-state-text">
                      {suite.status.toUpperCase()} · {suite.passed_count} passed / {suite.failed_count} failed / {suite.skipped_count} skipped
                    </span>
                  </div>
                  {(suite.tests ?? []).length > 0 && (
                    <ul className="eren-fqa-test-list">
                      {suite.tests.map((t) => (
                        <li key={t.id} className={`eren-fqa-test-row is-${t.status}`}>
                          <div className="eren-fqa-test-title">
                            <span>{t.title}</span>
                            <span className="eren-fqa-state-text">
                              {t.status.toUpperCase()}
                              {t.viewport ? ` · ${t.viewport}` : ''}
                              {' · '}
                              {t.duration_ms}ms
                            </span>
                          </div>
                          <small>Expected: {t.expected_outcome}</small>
                          <small>Actual: {t.actual_outcome}</small>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {(active.failures ?? []).length > 0 && (
          <div className="eren-fqa-section" data-testid="list-functional-qa-failures">
            <strong className="eren-fqa-section-title">Detected Failures & Root Causes</strong>
            <ul className="eren-qa-issues-list">
              {active.failures.map((failure) => (
                <li
                  key={failure.id}
                  className={`eren-qa-issue is-${failure.severity}`}
                  data-testid={`card-functional-qa-failure-${failure.id}`}
                >
                  <div className="eren-qa-issue-head">
                    <strong>{failure.title}</strong>
                    <span>{failure.category} · {failure.severity.toUpperCase()}</span>
                  </div>
                  <p>Expected: {failure.expected}</p>
                  <p>Actual: {failure.actual}</p>
                  <p>Root cause: {failure.root_cause}</p>
                  {failure.suspected_files?.length > 0 && (
                    <div className="eren-fqa-files-row">
                      <span>Suspected files: </span>
                      {failure.suspected_files.map((filePath, fIdx) => (
                        <Fragment key={filePath}>
                          {fIdx > 0 && <span>, </span>}
                          {onOpenFile ? (
                            <button
                              type="button"
                              className="eren-fqa-file-link"
                              onClick={() => onOpenFile(filePath)}
                            >
                              {filePath}
                            </button>
                          ) : (
                            <code>{filePath}</code>
                          )}
                        </Fragment>
                      ))}
                    </div>
                  )}
                  <small>Suggested fix: {failure.suggested_fix}</small>
                </li>
              ))}
            </ul>
          </div>
        )}

        {(active.repairs ?? []).length > 0 && (
          <div className="eren-qa-fixes-block" data-testid="list-functional-qa-repairs">
            <strong>Repairs & Regression Verification</strong>
            <ul>
              {active.repairs.map((repair, idx) => (
                <li key={`${repair.title}-${idx}`}>
                  <span>{repair.title}</span>
                  <span> · {repair.status.toUpperCase()}</span>
                  {repair.checkpoint_ref ? <span> · Checkpoint {repair.checkpoint_ref}</span> : null}
                  {repair.files_modified?.length ? <span> · {repair.files_modified.join(', ')}</span> : null}
                  {repair.regression_detected ? <span> · REGRESSION DETECTED</span> : null}
                </li>
              ))}
            </ul>
          </div>
        )}

        {(active.regressions ?? []).length > 0 && (
          <div className="eren-fqa-section" data-testid="list-functional-qa-regressions">
            <strong className="eren-fqa-section-title">
              Regressions Detected{active.rollback_recommended ? ' · Checkpoint Rollback Recommended' : ''}
            </strong>
            <ul className="eren-qa-issues-list">
              {active.regressions.map((reg) => (
                <li key={reg.test_id} className="eren-qa-issue is-critical">
                  <div className="eren-qa-issue-head">
                    <strong>{reg.title}</strong>
                    <span>{reg.previous_status} → {reg.current_status} · {reg.recommended_action}</span>
                  </div>
                  <p>{reg.reason}</p>
                </li>
              ))}
            </ul>
          </div>
        )}

        {(active.unverified_requirements ?? []).length > 0 && (
          <div className="eren-fqa-section" data-testid="list-functional-qa-unverified">
            <strong className="eren-fqa-section-title">Unverified Requirements</strong>
            <ul className="eren-fqa-unverified-list">
              {active.unverified_requirements.map((item) => (
                <li key={item.requirement_id}>
                  <span>{item.requirement_id}: {item.description}</span>
                  <small> — {item.reason}</small>
                </li>
              ))}
            </ul>
          </div>
        )}

        {active.cleanup_status && (
          <div className="eren-fqa-cleanup" data-testid="text-functional-qa-cleanup">
            <span>
              Test data cleanup: {active.cleanup_status.status.toUpperCase()} · {active.cleanup_status.synthetic_records_created} synthetic record(s)
              {active.cleanup_status.remaining_resources?.length > 0
                ? ` · Remaining: ${active.cleanup_status.remaining_resources.join(', ')}`
                : ''}
            </span>
          </div>
        )}

        {(active.warnings ?? []).length > 0 && (
          <div className="eren-qa-warnings-block">
            {active.warnings.map((w, idx) => (
              <p key={idx}>{w}</p>
            ))}
          </div>
        )}
      </div>
    </details>
  );
}

const DELIVERABLE_ARTIFACT_RE =
  /\.(mp4|webm|mov|png|jpe?g|webp|gif|avif|bmp|mp3|wav|ogg|pdf|zip)$/i;
const DELIVERABLE_IMAGE_RE = /\.(png|jpe?g|webp|gif|avif|bmp)$/i;
const DELIVERABLE_VIDEO_RE = /\.(mp4|webm|mov)$/i;

function isDeliverableArtifactPath(filePath: string): boolean {
  return DELIVERABLE_ARTIFACT_RE.test(filePath);
}

function DeliverableArtifactCard({
  file,
  projectId,
  authToken,
  apiBase = '',
}: {
  file: ErenChangedFile;
  projectId: string;
  authToken?: string | null;
  apiBase?: string;
}) {
  const [downloading, setDownloading] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const isImage = DELIVERABLE_IMAGE_RE.test(file.path);
  const isVideo = DELIVERABLE_VIDEO_RE.test(file.path);
  const fileName = file.path.split('/').pop() || file.path;

  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  const rawUrl = `${apiBase}/api/workspace/${encodeURIComponent(projectId)}/file/raw?path=${encodeURIComponent(file.path)}`;

  const handleDownload = async () => {
    setDownloading(true);
    setErrorMsg(null);
    try {
      const res = await fetch(rawUrl, {
        headers: buildErenAuthHeaders(authToken),
        credentials: 'include',
      });
      if (!res.ok) {
        throw new Error(`Download failed (${res.status})`);
      }
      const blob = await res.blob();
      const objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = objectUrl;
      anchor.download = fileName;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1500);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Download failed');
    } finally {
      setDownloading(false);
    }
  };

  const handleTogglePreview = async () => {
    if (previewOpen) {
      setPreviewOpen(false);
      return;
    }
    setErrorMsg(null);
    if (!previewUrl) {
      try {
        const res = await fetch(`${rawUrl}&inline=1`, {
          headers: buildErenAuthHeaders(authToken),
          credentials: 'include',
        });
        if (!res.ok) {
          throw new Error(`Preview failed (${res.status})`);
        }
        const blob = await res.blob();
        setPreviewUrl(URL.createObjectURL(blob));
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : 'Preview unavailable');
        return;
      }
    }
    setPreviewOpen(true);
  };

  return (
    <div
      className="flex flex-col gap-2 rounded-md border border-[var(--line)] bg-[var(--surface-2)] px-3 py-2 text-xs"
      data-testid={`card-eren-deliverable-${fileName}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="truncate font-medium text-[var(--text)]">{fileName}</div>
          <div className="truncate font-mono text-[11px] text-[var(--muted)]">{file.path}</div>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {(isImage || isVideo) && (
            <button
              type="button"
              onClick={() => void handleTogglePreview()}
              className="rounded border border-[var(--line)] bg-[var(--surface-1)] px-2.5 py-1 text-[11px] font-medium text-[var(--text)] hover:bg-[var(--surface-3)]"
              data-testid={`button-eren-preview-artifact-${fileName}`}
            >
              {previewOpen ? 'Hide' : 'Preview'}
            </button>
          )}
          <button
            type="button"
            onClick={() => void handleDownload()}
            disabled={downloading}
            className="rounded border border-[var(--line)] bg-[var(--accent)] px-2.5 py-1 text-[11px] font-medium text-white hover:opacity-90 disabled:opacity-60"
            data-testid={`button-eren-download-artifact-${fileName}`}
          >
            {downloading ? 'Saving…' : 'Download'}
          </button>
        </div>
      </div>
      {errorMsg && (
        <div className="text-[11px] text-rose-400">{errorMsg}</div>
      )}
      {previewOpen && previewUrl && isImage && (
        <img
          src={previewUrl}
          alt={fileName}
          className="max-h-64 w-auto rounded border border-[var(--line)] object-contain"
        />
      )}
      {previewOpen && previewUrl && isVideo && (
        <video
          src={previewUrl}
          controls
          className="max-h-72 w-full rounded border border-[var(--line)] bg-black"
        />
      )}
    </div>
  );
}

export interface ErenTranscriptViewProps {
  trace: ErenTraceData;
  projectId?: string | null;
  authToken?: string | null;
  apiBase?: string;
  revertedFileCount?: number | null;
  undoPending?: boolean;
  pausePending?: boolean;
  stopPending?: boolean;
  resumePending?: boolean;
  answerPending?: boolean;
  popupPending?: boolean;
  suppressPopupModal?: boolean;
  onUndo?: () => void;
  onPause?: () => void;
  onStop?: () => void;
  onResume?: () => void;
  onAnswerQuestion?: (answer: string) => Promise<void> | void;
  onResolvePopup?: (resolution: ErenPopupResolution) => Promise<void> | void;
  onLifecycleAck?: (
    popup: ErenPopupRequest,
    stage: 'RECEIVED' | 'RENDERED' | 'RENDER_FAILED' | 'SUBMITTED',
    error?: string,
  ) => Promise<void> | void;
  onOpenPopup?: (popupType: ErenPopupType) => void;
  onSteer?: (instruction: string) => void;
  onOpenPreview?: (files: ErenChangedFile[]) => void;
  onOpenFile?: (path: string) => void;
  onOpenApiKeys?: () => void;
  onOpenBrowserControl?: (browserSessionId: string) => void;
}

export function ErenTranscriptView({
  trace,
  projectId,
  authToken,
  apiBase = '',
  revertedFileCount = null,
  undoPending = false,
  pausePending = false,
  stopPending = false,
  resumePending = false,
  answerPending = false,
  popupPending = false,
  suppressPopupModal = false,
  onUndo,
  onPause,
  onStop,
  onResume,
  onAnswerQuestion,
  onResolvePopup,
  onLifecycleAck,
  onOpenPopup,
  onSteer,
  onOpenPreview,
  onOpenFile,
  onOpenApiKeys,
  onOpenBrowserControl,
}: ErenTranscriptViewProps) {
  const runData = useMemo(
    () =>
      buildErenNarrativeRun(trace, {
        revertedFileCount,
        undoPending,
        onUndo,
      }),
    [trace, revertedFileCount, undoPending, onUndo],
  );

  const isRunning = trace.status === 'running';
  const latestEvent = trace.events[trace.events.length - 1];
  const activeRunningCall = useMemo(() => {
    for (let i = runData.items.length - 1; i >= 0; i -= 1) {
      const item = runData.items[i];
      if (item.kind !== 'actions') continue;
      for (let j = item.calls.length - 1; j >= 0; j -= 1) {
        if (item.calls[j].status === 'running') {
          return item.calls[j];
        }
      }
    }
    return undefined;
  }, [runData.items]);

  const rawToolLabel = activeRunningCall
    ? formatErenToolLabel(
        activeRunningCall.tool,
        activeRunningCall.args && typeof activeRunningCall.args === 'object' && !Array.isArray(activeRunningCall.args)
          ? (activeRunningCall.args as Record<string, unknown>)
          : undefined,
        activeRunningCall.target,
      )
    : latestEvent?.type === 'tool_started' && (latestEvent.toolName ?? latestEvent.tool)
      ? formatErenToolLabel(
          latestEvent.toolName ?? latestEvent.tool,
          latestEvent.toolArgs ?? latestEvent.input,
          latestEvent.filePath,
        )
      : '';
  const latestFqaMilestone =
    latestEvent?.type === 'check_completed' && typeof latestEvent.functionalQaMilestone === 'string'
      ? latestEvent.functionalQaMilestone.trim()
      : '';
  const runningLabel = rawToolLabel
    ? `${rawToolLabel
        .replace(/^Run\s+/i, 'Running ')
        .replace(/^Read\s+/i, 'Reading ')
        .replace(/^Edit\s+/i, 'Editing ')
        .replace(/^Write\s+/i, 'Writing ')
        .replace(/^Create\s+/i, 'Creating ')
        .replace(/^Delete\s+/i, 'Deleting ')
        .replace(/^Rename\s+/i, 'Renaming ')
        .replace(/^List\s+/i, 'Listing ')
        .replace(/^Search\s+/i, 'Searching ')}…`
    : latestFqaMilestone
      ? `${latestFqaMilestone}…`
      : latestEvent?.type === 'verification' && latestEvent.summary
        ? latestEvent.summary
        : latestEvent?.type === 'narration_chunk'
          ? 'Writing response…'
          : 'Working on workspace files…';

  const durationMs =
    trace.usage.durationMs > 0
      ? trace.usage.durationMs
      : trace.completedAt && trace.createdAt
        ? Math.max(1000, Date.parse(trace.completedAt) - Date.parse(trace.createdAt))
        : 1000;

  const isPaused = trace.status === 'paused';
  const isWaitingForPopup = Boolean(trace.pendingPopup);
  const isWaitingForUser = trace.status === 'waiting_for_user' && Boolean(trace.pendingQuestion);
  const [showDiffs, setShowDiffs] = useState(false);
  const [minimizedPopupId, setMinimizedPopupId] = useState<string | null>(null);
  const lastPopupIdRef = useRef<string | null>(null);
  const receivedPopupAckRef = useRef<string | null>(null);

  useEffect(() => {
    const pid = trace.pendingPopup?.requestId || trace.pendingPopup?.popupId || null;
    if (pid !== lastPopupIdRef.current) {
      lastPopupIdRef.current = pid;
      setMinimizedPopupId(null);
    }
    if (trace.pendingPopup && pid && receivedPopupAckRef.current !== pid) {
      receivedPopupAckRef.current = pid;
      void onLifecycleAck?.(trace.pendingPopup, 'RECEIVED');
    }
  }, [onLifecycleAck, trace.pendingPopup]);

  const isPopupModalVisible = Boolean(
    trace.pendingPopup &&
      !suppressPopupModal &&
      minimizedPopupId !== (trace.pendingPopup.requestId || trace.pendingPopup.popupId),
  );

  const diffFiles: DiffFile[] = useMemo(() => {
    return trace.changedFiles.map((cf) => toDiffFile(cf.path, cf.operation, cf.diff, cf.addedLines, cf.removedLines, cf));
  }, [trace.changedFiles]);

  const totalAdded = diffFiles.reduce((sum, f) => sum + (f.addedLines ?? 0), 0);
  const totalRemoved = diffFiles.reduce((sum, f) => sum + (f.removedLines ?? 0), 0);

  const usedKeyLabels = useMemo(
    () => extractErenUsedKeyLabels(trace.events),
    [trace.events],
  );

  const effectiveVisualQaRuns = useMemo(() => {
    const fromEvents = extractVisualQaRunsFromEvents(trace.events);
    return mergeVisualQaRuns(trace.visualQaRuns, fromEvents);
  }, [trace.visualQaRuns, trace.events]);

  const effectiveFunctionalQaRuns = useMemo(() => {
    const fromEvents = extractFunctionalQaRunsFromEvents(trace.events);
    return mergeFunctionalQaRuns(trace.functionalQaRuns, fromEvents);
  }, [trace.functionalQaRuns, trace.events]);

  const functionalQaMilestones = useMemo(
    () => extractFunctionalQaMilestonesFromEvents(trace.events),
    [trace.events],
  );

  const resolvedExecutionState =
    trace.executionState ??
    (trace.status === 'running'
      ? 'active'
      : trace.status === 'completed'
        ? 'completed'
        : trace.status === 'paused' || trace.status === 'waiting_for_user'
          ? 'blocked'
          : 'failed');
  const latestFunctionalRun = effectiveFunctionalQaRuns[effectiveFunctionalQaRuns.length - 1];
  const resolvedQaVerdict =
    trace.qaVerdict ??
    latestFunctionalRun?.verdict ??
    (latestFunctionalRun
      ? latestFunctionalRun.verification_status === 'NOT_VERIFIED'
        ? 'NOT_VERIFIED'
        : latestFunctionalRun.status === 'blocked'
          ? 'BLOCKED'
          : latestFunctionalRun.status === 'passed'
            ? 'PASS'
            : 'FAIL'
      : undefined);
  const routingDecisions = trace.modelRoutingDecisions ?? [];
  const recoveryAttempts = trace.recoveryAttempts ?? [];

  const resolvedProjectId = (projectId || trace.projectId || 'default').trim() || 'default';
  const deliverableArtifacts = useMemo(() => {
    if (revertedFileCount !== null) return [];
    return trace.changedFiles.filter(
      (cf) => cf.operation !== 'deleted' && isDeliverableArtifactPath(cf.path),
    );
  }, [trace.changedFiles, revertedFileCount]);

  const hasPreviewableChanges =
    trace.changedFiles.length > 0 && revertedFileCount === null;
  const resolvedUnifiedEnv =
    trace.unifiedEnvironment ??
    trace.activeEnvironment ??
    null;
  const showUnifiedStatusStrip = Boolean(
    trace.activeBrowserSessionId ||
      (resolvedUnifiedEnv &&
        ['CLOUD_BROWSER', 'ANDROID_WEB_BRIDGE', 'MCP', 'OFFICIAL_INTEGRATION', 'HUMAN_HANDOFF'].includes(
          resolvedUnifiedEnv,
        ) &&
        trace.executionGate?.executionAllowed),
  );

  const footerNode = (
    <div className="eren-transcript-footer">
      {isWaitingForPopup && trace.pendingPopup ? (
        <div
          className="eren-ask-user-card"
          data-testid="card-eren-popup-pending"
          role="region"
          aria-label={
            trace.pendingPopup.popupType === 'question_popup'
              ? 'Question popup waiting for answer'
              : trace.pendingPopup.popupType === 'visual_demo_popup'
                ? 'Visual preview selection waiting for choice'
                : 'Configuration popup required'
          }
        >
          <div className="eren-ask-user-header">
            <span className="eren-ask-user-title">
              <AppIcon
                name={trace.pendingPopup.popupType === 'question_popup' ? 'tools.ask' : 'chrome.key'}
                size={14}
              />
              <span>{trace.pendingPopup.title}</span>
            </span>
            <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
              <button
                type="button"
                className="eren-ask-user-submit"
                onClick={() => setMinimizedPopupId(null)}
                disabled={popupPending}
                data-testid="button-eren-open-pending-popup"
              >
                {popupPending
                  ? 'Resuming…'
                  : trace.pendingPopup.popupType === 'question_popup'
                    ? 'Open Question'
                    : trace.pendingPopup.popupType === 'visual_demo_popup'
                      ? 'Open Previews'
                      : 'Open Popup'}
              </button>
              {onStop && (
                <button
                  type="button"
                  className="eren-stop-button"
                  onClick={onStop}
                  disabled={stopPending}
                  data-testid="button-eren-stop"
                >
                  <AppIcon name="chrome.stop" size={11} />
                  <span>{stopPending ? 'Stopping…' : 'Stop'}</span>
                </button>
              )}
            </div>
          </div>
          {(() => {
            const pendingDesc = (
              trace.pendingPopup.description ||
              trace.pendingPopup.explanation ||
              ''
            ).trim();
            if (!pendingDesc || pendingDesc === trace.pendingPopup.title.trim()) return null;
            return (
              <p className="eren-ask-user-question" data-testid="text-eren-popup-pending-explanation">
                {pendingDesc}
              </p>
            );
          })()}
          {trace.pendingPopup.renderError && (
            <p className="mt-1.5 text-xs text-rose-400" data-testid="text-eren-popup-render-error">
              Popup render failed: {trace.pendingPopup.renderError}
            </p>
          )}
        </div>
      ) : isWaitingForUser && trace.pendingQuestion ? (
        <div className="eren-ask-user-card" data-testid="card-eren-ask-user" role="region" aria-label="Question from Eren">
          <div className="eren-ask-user-header">
            <span className="eren-ask-user-title">
              <AppIcon name="tools.ask" size={14} />
              <span>Eren needs your input</span>
            </span>
            {onStop && (
              <button
                type="button"
                className="eren-stop-button"
                onClick={onStop}
                disabled={stopPending}
                data-testid="button-eren-stop"
              >
                <AppIcon name="chrome.stop" size={11} />
                <span>{stopPending ? 'Stopping…' : 'Stop'}</span>
              </button>
            )}
          </div>
          <p className="eren-ask-user-question" data-testid="text-eren-question">
            {trace.pendingQuestion.question}
          </p>
          {trace.pendingQuestion.options.length > 0 && (
            <div className="eren-ask-user-options" data-testid="list-eren-question-options">
              {trace.pendingQuestion.options.map((option, idx) => (
                <button
                  key={`${option}-${idx}`}
                  type="button"
                  className="eren-ask-user-option"
                  disabled={answerPending}
                  onClick={() => void onAnswerQuestion?.(option)}
                  data-testid={`button-eren-question-option-${idx}`}
                >
                  {option}
                </button>
              ))}
            </div>
          )}
          {onAnswerQuestion && (
            <form
              className="eren-ask-user-form"
              data-testid="form-eren-question"
              onSubmit={(e) => {
                e.preventDefault();
                const form = e.currentTarget;
                const input = form.elements.namedItem('answerInput') as HTMLInputElement | null;
                const val = input?.value.trim() ?? '';
                if (val && !answerPending) {
                  void onAnswerQuestion(val);
                  if (input) input.value = '';
                }
              }}
            >
              <input
                name="answerInput"
                type="text"
                className="eren-ask-user-input"
                placeholder="Type an answer…"
                disabled={answerPending}
                data-testid="input-eren-question-answer"
              />
              <button
                type="submit"
                className="eren-ask-user-submit"
                disabled={answerPending}
                data-testid="button-eren-question-submit"
              >
                {answerPending ? 'Sending…' : 'Reply'}
              </button>
            </form>
          )}
        </div>
      ) : isPaused ? (
        <div className="eren-paused-banner" data-testid="status-eren-paused">
          <span className="eren-paused-label">
            <span>
              {!trace.pauseReason || trace.pauseReason === 'AI provider rate limit'
                ? 'Paused: AI provider rate limit'
                : `Paused: ${trace.pauseReason}`}
            </span>
          </span>
          <div className="eren-paused-actions" style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
            {onResume && (
              <button
                type="button"
                className="eren-resume-button"
                onClick={onResume}
                disabled={resumePending}
                data-testid="button-eren-resume"
              >
                {resumePending
                  ? <AnimatedIcon name="chrome.play" state="continuing" mode="loop" size={12} />
                  : <AppIcon name="chrome.play" size={12} />}
                <span>{resumePending ? 'Resuming…' : 'Resume'}</span>
              </button>
            )}
            {onStop && (
              <button
                type="button"
                className="eren-stop-button"
                onClick={onStop}
                disabled={stopPending}
                data-testid="button-eren-stop"
              >
                {stopPending
                  ? <AnimatedIcon name="chrome.stop" state="running" mode="loop" size={11} />
                  : <AppIcon name="chrome.stop" size={11} />}
                <span>{stopPending ? 'Stopping…' : 'Stop'}</span>
              </button>
            )}
            {(!trace.pauseReason ||
              /rate limit|key|quota|credential/i.test(trace.pauseReason) ||
              trace.errorCode === 'user_keys_exhausted') && (
              <a
                href="/settings/api-keys"
                className="eren-add-keys-link"
                data-testid="link-eren-add-keys"
                onClick={(e) => {
                  if (onOpenPopup) {
                    e.preventDefault();
                    onOpenPopup('api_key_config');
                    return;
                  }
                  if (onOpenApiKeys) {
                    e.preventDefault();
                    onOpenApiKeys();
                  }
                }}
              >
                <AppIcon name="chrome.key" size={12} />
                <span>Add your own keys</span>
              </a>
            )}
            {hasPreviewableChanges && onOpenPreview && (
              <button
                type="button"
                className="eren-open-preview-button"
                onClick={() => onOpenPreview(trace.changedFiles)}
                data-testid="button-eren-open-preview"
              >
                <AppIcon name="chrome.external" size={12} />
                <span>Open preview</span>
              </button>
            )}
          </div>
        </div>
      ) : isRunning ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', width: '100%' }}>
          <div
            className="eren-running-row"
            role="status"
            aria-live="polite"
            data-testid="status-eren-running"
          >
            <span className="eren-running-line">
              <ErenThemeLogo size={18} />
              <span
                className="eren-running-pulse"
                data-loader="lottie"
                data-testid="eren-loading-animation"
                aria-hidden="true"
              >
                <ErenLoadingAnimation size={18} />
              </span>
              <span>{runningLabel}</span>
            </span>
            {(onPause || onStop) && (
              <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                {onPause && (
                  <button
                    type="button"
                    className="eren-resume-button"
                    onClick={onPause}
                    disabled={pausePending}
                    data-testid="button-eren-pause"
                  >
                    <AppIcon name="chrome.pause" size={11} />
                    <span>{pausePending ? 'Pausing…' : 'Pause'}</span>
                  </button>
                )}
                {onStop && (
                  <button
                    type="button"
                    className="eren-stop-button"
                    onClick={onStop}
                    disabled={stopPending}
                    data-testid="button-eren-stop"
                  >
                    {stopPending
                      ? <AnimatedIcon name="chrome.stop" state="running" mode="loop" size={11} />
                      : <AppIcon name="chrome.stop" size={11} />}
                    <span>{stopPending ? 'Stopping…' : 'Stop'}</span>
                  </button>
                )}
              </div>
            )}
          </div>
          {onSteer && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const form = e.currentTarget;
                const input = form.elements.namedItem('steerInput') as HTMLInputElement;
                if (input && input.value.trim()) {
                  onSteer(input.value.trim());
                  input.value = '';
                }
              }}
              style={{ display: 'flex', gap: '8px', width: '100%' }}
              data-testid="form-eren-steer"
            >
              <input
                name="steerInput"
                type="text"
                placeholder="Steer agent mid-run…"
                className="eren-steer-input"
                style={{ flex: 1, padding: '6px 12px', borderRadius: '6px', background: 'var(--surface-2)', border: '1px solid var(--line)', color: 'var(--text)' }}
                data-testid="input-eren-steer"
              />
              <button
                type="submit"
                className="eren-steer-submit"
                style={{ padding: '6px 12px', borderRadius: '6px', background: '#2563eb', color: '#fff', border: 'none', cursor: 'pointer' }}
                data-testid="button-eren-steer"
              >
                Steer
              </button>
            </form>
          )}
        </div>
      ) : (
        <div className="eren-completed-bar">
          <div className="eren-completed-top-row" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%', flexWrap: 'wrap', gap: '8px' }}>
            <details className="eren-worked-row" data-testid="details-eren-worked">
              <summary data-testid="summary-eren-worked">
                <span className="eren-worked-label">
                  Worked for {formatErenDuration(durationMs)} - {formatErenTokens(trace.usage.totalTokens)}
                </span>
                <AppIcon name="chrome.chevronRight" size={13} className="eren-worked-chevron" />
              </summary>
              <div className="eren-worked-details" data-testid="panel-eren-worked-details">
                <span>Input: {trace.usage.inputTokens.toLocaleString()} tokens</span>
                <span>
                  Cached: {(trace.usage.cachedTokens ?? 0).toLocaleString()} tokens (
                  {trace.usage.inputTokens > 0
                    ? Math.min(
                        100,
                        Math.round(((trace.usage.cachedTokens ?? 0) / trace.usage.inputTokens) * 100),
                      )
                    : 0}
                  %)
                </span>
                <span>Output: {trace.usage.outputTokens.toLocaleString()} tokens</span>
                <span>Total: {trace.usage.totalTokens.toLocaleString()} tokens</span>
                <span>Turns: {trace.usage.turnCount}</span>
                <span>Tool calls: {trace.usage.toolCallCount}</span>
                <span>Files changed: {trace.changedFiles.length}</span>
                <span data-testid="text-eren-execution-state">State: {resolvedExecutionState}</span>
                {resolvedQaVerdict && (
                  <span data-testid="text-eren-qa-verdict">QA: {resolvedQaVerdict}</span>
                )}
                {typeof trace.usage.estimatedCostUsd === 'number' && (
                  <span data-testid="text-eren-estimated-cost">
                    Est. cost: ${trace.usage.estimatedCostUsd.toFixed(4)}
                  </span>
                )}
                {routingDecisions.length > 0 && (
                  <span data-testid="text-eren-model-routes">
                    Model routes: {routingDecisions.length} (
                    {routingDecisions[routingDecisions.length - 1]?.selectedModelId ??
                      routingDecisions[routingDecisions.length - 1]?.selectedModel ??
                      'auto'}
                    )
                  </span>
                )}
                {recoveryAttempts.length > 0 && (
                  <span data-testid="text-eren-recovery-attempts">
                    Recovery attempts: {recoveryAttempts.length}
                  </span>
                )}
                {usedKeyLabels.length > 0 && (
                  <span data-testid="text-eren-used-keys">
                    Used {usedKeyLabels.length} of your{' '}
                    {usedKeyLabels.length === 1 ? 'key' : 'keys'} (
                    {usedKeyLabels.join(', ')})
                  </span>
                )}
              </div>
            </details>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <SpeechMessageActions
                messageId={`eren-${trace.sessionId}`}
                text={extractErenSpeakableText(trace)}
                showCopy
              />
              {hasPreviewableChanges && onOpenPreview && (
                <button
                  type="button"
                  className="eren-open-preview-button"
                  onClick={() => onOpenPreview(trace.changedFiles)}
                  data-testid="button-eren-open-preview"
                >
                  <AppIcon name="chrome.external" size={12} />
                  <span>Open preview</span>
                </button>
              )}
            </div>
          </div>
          {diffFiles.length > 0 && revertedFileCount === null && (
            <div className="eren-diff-summary-row" data-testid="row-eren-diff-summary" style={{ marginTop: '6px', width: '100%' }}>
              <button
                type="button"
                className="eren-diff-summary-toggle"
                onClick={() => setShowDiffs((prev) => !prev)}
                data-testid="button-eren-diff-toggle"
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  background: 'none',
                  border: 'none',
                  cursor: 'pointer',
                  padding: '4px 0',
                  color: 'inherit',
                  font: 'inherit',
                  fontSize: '12px',
                }}
              >
                <AppIcon
                  name="chrome.chevronRight"
                  size={12}
                  style={{
                    transform: showDiffs ? 'rotate(90deg)' : 'none',
                    transition: 'transform 0.15s ease',
                  }}
                />
                <span className="eren-diff-stats" style={{ display: 'inline-flex', gap: '6px', alignItems: 'center' }}>
                  <span>{diffFiles.length} {diffFiles.length === 1 ? 'file' : 'files'} changed</span>
                  <span style={{ color: 'var(--color-emerald-500, #10b981)' }}>+{totalAdded}</span>
                  <span style={{ color: 'var(--color-rose-500, #f43f5e)' }}>-{totalRemoved}</span>
                </span>
              </button>
              {showDiffs && (
                <div className="eren-diff-expanded-view" style={{ marginTop: '8px' }}>
                  <DiffView files={diffFiles} scope="Run changes" />
                </div>
              )}
            </div>
          )}
          {deliverableArtifacts.length > 0 && (
            <div
              className="mt-2 flex flex-col gap-2"
              data-testid="list-eren-deliverables"
            >
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[var(--muted)]">
                Delivered Artifacts ({deliverableArtifacts.length})
              </div>
              <div className="flex flex-col gap-1.5">
                {deliverableArtifacts.map((artifact) => (
                  <DeliverableArtifactCard
                    key={artifact.path}
                    file={artifact}
                    projectId={resolvedProjectId}
                    authToken={authToken}
                    apiBase={apiBase}
                  />
                ))}
              </div>
            </div>
          )}
        </div>
      )}
      {effectiveVisualQaRuns.length > 0 && (
        <VisualQaReportDisclosure runs={effectiveVisualQaRuns} />
      )}
      {isRunning && effectiveFunctionalQaRuns.length === 0 && functionalQaMilestones.length > 0 && (
        <div className="eren-fqa-live-milestones" data-testid="status-eren-functional-qa-milestones">
          <span className="eren-qa-title">Functional QA Progress</span>
          <span className="eren-qa-meta">
            {functionalQaMilestones.map((m) => m.milestone).join(' → ')}
          </span>
        </div>
      )}
      {effectiveFunctionalQaRuns.length > 0 && (
        <FunctionalQaReportDisclosure
          runs={effectiveFunctionalQaRuns}
          milestones={functionalQaMilestones}
          onOpenFile={onOpenFile}
        />
      )}
      {showUnifiedStatusStrip && (
        <div
          data-testid="eren-unified-status-strip"
          className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--line)] pt-2 text-[11px] font-mono text-[var(--muted)]"
        >
          <div className="flex min-w-0 flex-wrap items-center gap-1.5 tabular-nums">
            <span>{resolvedUnifiedEnv || 'CLOUD_BROWSER'}</span>
            {trace.latestVerificationStatus && (
              <>
                <span aria-hidden="true">·</span>
                <span className="font-semibold text-[var(--text)]">
                  {trace.latestVerificationStatus}
                </span>
              </>
            )}
            {trace.activeTabId && (
              <>
                <span aria-hidden="true">·</span>
                <span>tab:{trace.activeTabId}</span>
              </>
            )}
            {trace.latestScreenshotId && (
              <>
                <span aria-hidden="true">·</span>
                <span>shot:{trace.latestScreenshotId.slice(0, 12)}</span>
              </>
            )}
            {trace.latestBrowserUrl && (
              <>
                <span aria-hidden="true">·</span>
                <span className="max-w-[260px] truncate">{trace.latestBrowserUrl}</span>
              </>
            )}
          </div>
          {trace.activeBrowserSessionId && onOpenBrowserControl && (
            <button
              type="button"
              data-testid="button-eren-open-live-control"
              onClick={() => onOpenBrowserControl(trace.activeBrowserSessionId!)}
              className="rounded border border-[var(--line)] bg-[var(--surface-2)] px-2.5 py-1 text-[11px] font-sans font-medium text-[var(--text)] hover:bg-[var(--surface-3)] whitespace-nowrap shrink-0"
            >
              Open Live Control
            </button>
          )}
        </div>
      )}
    </div>
  );

  return (
    <>
      <NarrativeRun run={runData} afterTranscript={footerNode} onOpenFile={onOpenFile} />
      {isPopupModalVisible && trace.pendingPopup && onResolvePopup && (
        <ErenContextualPopupModal
          popup={trace.pendingPopup}
          projectId={resolvedProjectId}
          apiBase={apiBase}
          authToken={authToken}
          submitting={popupPending}
          onResolve={onResolvePopup}
          onLifecycleAck={(stage, error) =>
            onLifecycleAck?.(trace.pendingPopup!, stage, error)
          }
          onMinimize={() =>
            setMinimizedPopupId(
              trace.pendingPopup?.requestId || trace.pendingPopup?.popupId || null,
            )
          }
        />
      )}
    </>
  );
}

function readStoredCosmicSessionToken(): string | null {
  const token = getStoredSessionToken();
  return token && token.trim() ? token.trim() : null;
}

export function buildErenAuthHeaders(
  authToken?: string | null,
  extra?: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = { ...(extra ?? {}) };
  const effectiveToken = authToken?.trim() || readStoredCosmicSessionToken() || '';
  if (effectiveToken) {
    headers['x-cosmic-session'] = effectiveToken;
    headers.Authorization = `Bearer ${effectiveToken}`;
  }
  return headers;
}

export interface ErenPanelProps {
  sessionId: string | null;
  projectId?: string | null;
  activeTask?: string | null;
  authToken?: string | null;
  apiBase?: string;
  onStop?: () => void;
  onOpenPreview?: (files: ErenChangedFile[]) => void;
  onOpenFile?: (path: string) => void;
  onStatusChange?: (status: ErenTraceData['status']) => void;
  onChangedFiles?: (files: ErenChangedFile[]) => void;
  onBrowserSessionDetected?: (browserSessionId: string) => void;
  onOpenBrowserControl?: (browserSessionId: string) => void;
  onExecutionMetadata?: (meta: {
    unifiedEnvironment?: string | null;
    verificationStatus?: 'REAL' | 'FIXTURE' | 'NOT_VERIFIED' | null;
    activeBrowserSessionId?: string | null;
  }) => void;
  onOpenApiKeys?: () => void;
}

export function ErenPanel({
  sessionId,
  projectId,
  activeTask,
  authToken,
  apiBase = '',
  onStop,
  onOpenPreview,
  onOpenFile,
  onStatusChange,
  onChangedFiles,
  onBrowserSessionDetected,
  onOpenBrowserControl,
  onExecutionMetadata,
  onOpenApiKeys,
}: ErenPanelProps) {
  const [trace, setTrace] = useState<ErenTraceData | null>(null);
  const [revertedFileCount, setRevertedFileCount] = useState<number | null>(null);
  const [undoPending, setUndoPending] = useState(false);
  const [pausePending, setPausePending] = useState(false);
  const [stopPending, setStopPending] = useState(false);
  const [resumePending, setResumePending] = useState(false);
  const [answerPending, setAnswerPending] = useState(false);
  const [popupPending, setPopupPending] = useState(false);
  const [manualPopup, setManualPopup] = useState<ErenPopupRequest | null>(null);
  const [streamNonce, setStreamNonce] = useState(0);
  const lastEventIdRef = useRef<number>(0);
  // Dedup keyed by (sessionId, seq) so an event is rendered exactly once even
  // when fetched via trace, streamed via SSE, or replayed after an SSE
  // reconnect (Last-Event-ID) or React StrictMode double mount.
  const seenErenEventKeys = useRef<Set<string>>(new Set());
  const sentPopupAcksRef = useRef<Set<string>>(new Set());
  const onStatusChangeRef = useRef(onStatusChange);
  onStatusChangeRef.current = onStatusChange;
  const onChangedFilesRef = useRef(onChangedFiles);
  onChangedFilesRef.current = onChangedFiles;
  const onBrowserSessionDetectedRef = useRef(onBrowserSessionDetected);
  onBrowserSessionDetectedRef.current = onBrowserSessionDetected;
  const onExecutionMetadataRef = useRef(onExecutionMetadata);
  onExecutionMetadataRef.current = onExecutionMetadata;
  const activeTaskRef = useRef(activeTask);
  activeTaskRef.current = activeTask;
  const projectIdRef = useRef(projectId);
  projectIdRef.current = projectId;

  useEffect(() => {
    if (trace?.changedFiles) {
      onChangedFilesRef.current?.(trace.changedFiles);
    }
  }, [trace?.changedFiles]);

  useEffect(() => {
    if (trace?.status) {
      onStatusChangeRef.current?.(trace.status);
    }
  }, [trace?.status]);

  useEffect(() => {
    if (!trace) return;
    onExecutionMetadataRef.current?.({
      unifiedEnvironment: trace.unifiedEnvironment ?? trace.activeEnvironment ?? null,
      verificationStatus: trace.latestVerificationStatus ?? null,
      activeBrowserSessionId: trace.activeBrowserSessionId ?? null,
    });
    if (typeof trace.activeBrowserSessionId === 'string' && trace.activeBrowserSessionId.trim()) {
      onBrowserSessionDetectedRef.current?.(trace.activeBrowserSessionId.trim());
      return;
    }
    if (!trace.events?.length) return;
    for (let i = trace.events.length - 1; i >= 0; i -= 1) {
      const ev = trace.events[i];
      const tName = (ev.toolName ?? ev.tool ?? '').toLowerCase();
      if (tName === 'cloud_browser' && ev.output && typeof ev.output === 'object' && !Array.isArray(ev.output)) {
        const sid = (ev.output as Record<string, unknown>).browserSessionId;
        if (typeof sid === 'string' && sid.trim()) {
          onBrowserSessionDetectedRef.current?.(sid.trim());
          break;
        }
      }
    }
  }, [
    trace,
    trace?.unifiedEnvironment,
    trace?.activeEnvironment,
    trace?.latestVerificationStatus,
    trace?.activeBrowserSessionId,
    trace?.events,
  ]);

  const fetchTrace = useCallback(
    async (sid: string) => {
      const response = await fetch(`${apiBase}/api/eren/sessions/${encodeURIComponent(sid)}/trace`, {
        headers: buildErenAuthHeaders(authToken),
        credentials: 'include',
      });
      if (!response.ok) return null;
      const data = (await response.json()) as ErenTraceData & { trace?: ErenEvent[] };
      const rawEvents = Array.isArray(data.events)
        ? data.events
        : Array.isArray(data.trace)
          ? data.trace
          : [];
      const fetchedDeduped = dedupeErenEvents(sid, rawEvents);
      if (fetchedDeduped.length > 0) {
        lastEventIdRef.current = Math.max(
          lastEventIdRef.current,
          ...fetchedDeduped.map((ev) => getErenEventSeq(ev, 0)),
        );
      }
      for (const ev of fetchedDeduped) {
        seenErenEventKeys.current.add(erenEventDedupeKey(sid, ev));
      }
      setTrace((prev) => {
        const mergedEvents =
          prev && prev.sessionId === sid && prev.events.length > 0
            ? dedupeErenEvents(sid, [...fetchedDeduped, ...prev.events])
            : fetchedDeduped;
        const rawUsage = data.usage as Partial<ErenUsageMetrics> & { turns?: number };
        const normalizedUsage: ErenUsageMetrics = {
          inputTokens: rawUsage?.inputTokens ?? prev?.usage.inputTokens ?? 0,
          cachedTokens: rawUsage?.cachedTokens ?? prev?.usage.cachedTokens ?? 0,
          outputTokens: rawUsage?.outputTokens ?? prev?.usage.outputTokens ?? 0,
          totalTokens: rawUsage?.totalTokens ?? prev?.usage.totalTokens ?? 0,
          durationMs: rawUsage?.durationMs ?? prev?.usage.durationMs ?? 0,
          turnCount:
            rawUsage?.turnCount ??
            rawUsage?.turns ??
            prev?.usage.turnCount ??
            0,
          toolCallCount:
            rawUsage?.toolCallCount ??
            mergedEvents.filter((ev) => ev.type === 'tool_started').length,
          ...(typeof rawUsage?.estimatedCostUsd === 'number'
            ? { estimatedCostUsd: rawUsage.estimatedCostUsd }
            : typeof prev?.usage.estimatedCostUsd === 'number'
              ? { estimatedCostUsd: prev.usage.estimatedCostUsd }
              : {}),
        };
        return {
          ...data,
          narration: Array.isArray(data.narration) ? data.narration : (prev?.narration ?? []),
          changedFiles: Array.isArray(data.changedFiles) ? data.changedFiles : (prev?.changedFiles ?? []),
          memoryAttribution: data.memoryAttribution ?? prev?.memoryAttribution,
          executionState: data.executionState ?? prev?.executionState,
          qaVerdict: data.qaVerdict ?? prev?.qaVerdict,
          executionGate: data.executionGate ?? prev?.executionGate,
          activeEnvironment: data.activeEnvironment ?? prev?.activeEnvironment,
          unifiedEnvironment: data.unifiedEnvironment ?? prev?.unifiedEnvironment,
          activeBrowserSessionId: data.activeBrowserSessionId ?? prev?.activeBrowserSessionId,
          activeTabId: data.activeTabId ?? prev?.activeTabId,
          latestBrowserUrl: data.latestBrowserUrl ?? prev?.latestBrowserUrl,
          latestScreenshotId: data.latestScreenshotId ?? prev?.latestScreenshotId,
          latestVerificationStatus: data.latestVerificationStatus ?? prev?.latestVerificationStatus,
          activeAutonomyTaskId: data.activeAutonomyTaskId ?? prev?.activeAutonomyTaskId,
          modelRoutingDecisions: Array.isArray(data.modelRoutingDecisions)
            ? data.modelRoutingDecisions
            : prev?.modelRoutingDecisions,
          recoveryAttempts: Array.isArray(data.recoveryAttempts)
            ? data.recoveryAttempts
            : prev?.recoveryAttempts,
          visualQaRuns: mergeVisualQaRuns(
            prev?.visualQaRuns,
            Array.isArray(data.visualQaRuns) ? data.visualQaRuns : [],
          ),
          functionalQaRuns: mergeFunctionalQaRuns(
            prev?.functionalQaRuns,
            Array.isArray(data.functionalQaRuns) ? data.functionalQaRuns : [],
          ),
          pendingPopup: data.pendingPopup,
          popupQueueLength: data.popupQueueLength,
          resolvedPopups: Array.isArray(data.resolvedPopups)
            ? data.resolvedPopups
            : prev?.resolvedPopups,
          usage: normalizedUsage,
          events: mergedEvents,
        };
      });
      return {
        ...data,
        events: fetchedDeduped,
      };
    },
    [apiBase, authToken],
  );

  useEffect(() => {
    setTrace((prev) => (prev && prev.sessionId === sessionId ? prev : null));
    setRevertedFileCount(null);
    setUndoPending(false);
    setPausePending(false);
    setStopPending(false);
    setAnswerPending(false);
    lastEventIdRef.current = 0;
    seenErenEventKeys.current.clear();
    sentPopupAcksRef.current.clear();
  }, [sessionId]);

  useEffect(() => {
    if (!sessionId) {
      setTrace(null);
      return;
    }

    let cancelled = false;
    let pollTimer: number | null = null;
    let hydrateTimer: number | null = null;
    let sseAbort: AbortController | null = null;

    const scheduleTraceHydrate = () => {
      if (cancelled || hydrateTimer !== null) return;
      hydrateTimer = window.setTimeout(() => {
        hydrateTimer = null;
        if (!cancelled) {
          void fetchTrace(sessionId);
        }
      }, 120);
    };

    const mergeIncomingEvent = (rawIncoming: Record<string, unknown>) => {
      const hadTruncatedFields = hasTruncatedErenEventFields(rawIncoming);
      const incoming = normalizeErenEvent(rawIncoming, sessionId);
      const seq = getErenEventSeq(incoming, 0);
      if (seq > lastEventIdRef.current) {
        lastEventIdRef.current = seq;
      }
      const dedupeKey = erenEventDedupeKey(sessionId, incoming);
      if (seenErenEventKeys.current.has(dedupeKey)) {
        return;
      }
      seenErenEventKeys.current.add(dedupeKey);

      setTrace((prev) => {
        const base: ErenTraceData = prev ?? {
          sessionId,
          projectId: projectIdRef.current ?? '',
          task: activeTaskRef.current ?? 'Working on request…',
          status: 'running',
          createdAt: incoming.timestamp || new Date().toISOString(),
          narration: [],
          changedFiles: [],
          usage: {
            inputTokens: 0,
            cachedTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
            durationMs: 0,
            turnCount: 0,
            toolCallCount: 0,
          },
          undoAvailable: false,
          events: [],
        };

        if (base.events.some((ev) => erenEventDedupeKey(sessionId, ev) === dedupeKey)) {
          return base;
        }

        const nextEvents = dedupeErenEvents(sessionId, [...base.events, incoming]);
        let nextStatus = base.status;
        let nextSummary = base.summary;
        let nextError = base.error;
        let nextUsage = incoming.usage
          ? {
              ...base.usage,
              ...incoming.usage,
              turnCount:
                incoming.usage.turnCount ??
                (incoming.usage as Partial<ErenUsageMetrics> & { turns?: number }).turns ??
                base.usage.turnCount ??
                0,
              toolCallCount:
                incoming.usage.toolCallCount ??
                nextEvents.filter((ev) => ev.type === 'tool_started').length,
            }
          : base.usage;
        let nextUndoAvailable = base.undoAvailable;
        let nextPendingQuestion = base.pendingQuestion;
        let nextPendingPopup = base.pendingPopup;
        let nextPauseReason = base.pauseReason;
        const nextChangedFiles = [...base.changedFiles];

        if (incoming.type === 'file_changed' && incoming.filePath) {
          nextUndoAvailable = true;
          const existingIdx = nextChangedFiles.findIndex((f) => f.path === incoming.filePath);
          const opRaw = incoming.operation;
          const normalizedOp: ErenChangedFile['operation'] =
            opRaw === 'create' || opRaw === 'created'
              ? 'created'
              : opRaw === 'delete' || opRaw === 'deleted'
                ? 'deleted'
                : 'updated';
          const entry: ErenChangedFile = {
            path: incoming.filePath,
            operation: normalizedOp,
            diff: incoming.diff,
            addedLines: incoming.addedLines,
            removedLines: incoming.removedLines,
            timestamp: incoming.timestamp,
          };
          if (existingIdx >= 0) {
            nextChangedFiles[existingIdx] = entry;
          } else {
            nextChangedFiles.push(entry);
          }
        } else if (incoming.type === 'UI_POPUP_REQUEST' || incoming.type === 'popup_requested') {
          const outObj =
            incoming.output && typeof incoming.output === 'object' && !Array.isArray(incoming.output)
              ? (incoming.output as Record<string, unknown>)
              : undefined;
          const nestedPopup =
            outObj?.popupRequest &&
            typeof outObj.popupRequest === 'object' &&
            !Array.isArray(outObj.popupRequest)
              ? (outObj.popupRequest as ErenPopupRequest)
              : undefined;
          const flatPopup: ErenPopupRequest | undefined =
            !nestedPopup && outObj && typeof outObj.popupType === 'string' && typeof outObj.popupId === 'string'
              ? {
                  requestId:
                    typeof outObj.requestId === 'string'
                      ? outObj.requestId
                      : typeof incoming.requestId === 'string'
                        ? incoming.requestId
                        : String(outObj.popupId),
                  popupId: String(outObj.popupId),
                  popupType: outObj.popupType as ErenPopupType,
                  title: String(outObj.title ?? 'Action Required'),
                  description:
                    typeof outObj.description === 'string'
                      ? outObj.description
                      : String(incoming.text ?? incoming.message ?? ''),
                  explanation:
                    typeof outObj.description === 'string'
                      ? outObj.description
                      : String(incoming.text ?? incoming.message ?? ''),
                  requiredFields: Array.isArray(outObj.requiredFields)
                    ? (outObj.requiredFields as ErenPopupRequest['requiredFields'])
                    : [],
                  securityClassification:
                    (outObj.securityClassification as ErenPopupRequest['securityClassification']) ??
                    'standard_input',
                  relatedCapability:
                    typeof outObj.relatedCapability === 'string' ? outObj.relatedCapability : undefined,
                  originalTaskId:
                    typeof outObj.originalTaskId === 'string' ? outObj.originalTaskId : sessionId,
                  expiresAt: typeof outObj.expiresAt === 'string' ? outObj.expiresAt : undefined,
                  cancelledAt: typeof outObj.cancelledAt === 'string' ? outObj.cancelledAt : undefined,
                  lifecycleState:
                    (outObj.lifecycleState as ErenPopupLifecycleStage) ?? 'EMITTED',
                  requestedAt: incoming.timestamp || new Date().toISOString(),
                  ...(outObj.questionPayload &&
                  typeof outObj.questionPayload === 'object' &&
                  !Array.isArray(outObj.questionPayload)
                    ? { questionPayload: outObj.questionPayload as ErenPopupRequest['questionPayload'] }
                    : {}),
                  ...(outObj.visualDemoPayload &&
                  typeof outObj.visualDemoPayload === 'object' &&
                  !Array.isArray(outObj.visualDemoPayload)
                    ? {
                        visualDemoPayload:
                          outObj.visualDemoPayload as ErenPopupRequest['visualDemoPayload'],
                      }
                    : {}),
                }
              : undefined;
          const popupCandidate = nestedPopup ?? flatPopup;
          if (popupCandidate) {
            nextPendingPopup = {
              ...popupCandidate,
              requestId: popupCandidate.requestId ?? popupCandidate.popupId,
              lifecycleState: popupCandidate.lifecycleState ?? 'EMITTED',
            };
          }
          if (nextStatus !== 'paused') {
            nextStatus = 'waiting_for_user';
          }
        } else if (incoming.type === 'popup_lifecycle') {
          const outObj =
            incoming.output && typeof incoming.output === 'object' && !Array.isArray(incoming.output)
              ? (incoming.output as Record<string, unknown>)
              : undefined;
          const stage =
            (outObj?.lifecycleState as ErenPopupLifecycleStage | undefined) ??
            incoming.lifecycleStage;
          const targetId =
            (typeof outObj?.popupId === 'string' ? outObj.popupId : undefined) ??
            (typeof outObj?.requestId === 'string' ? outObj.requestId : undefined) ??
            incoming.requestId;
          if (
            nextPendingPopup &&
            stage &&
            (!targetId ||
              nextPendingPopup.popupId === targetId ||
              nextPendingPopup.requestId === targetId)
          ) {
            nextPendingPopup = {
              ...nextPendingPopup,
              lifecycleState: stage,
              ...(outObj?.lifecycleTimestamps &&
              typeof outObj.lifecycleTimestamps === 'object' &&
              !Array.isArray(outObj.lifecycleTimestamps)
                ? {
                    lifecycleTimestamps:
                      outObj.lifecycleTimestamps as ErenPopupRequest['lifecycleTimestamps'],
                  }
                : {}),
              ...(typeof outObj?.error === 'string' ? { renderError: outObj.error } : {}),
            };
          }
        } else if (incoming.type === 'popup_resolved') {
          nextPendingPopup = undefined;
          nextPauseReason = undefined;
          nextStatus = 'running';
        } else if (incoming.type === 'question_asked') {
          nextStatus = 'waiting_for_user';
          const outObj =
            incoming.output && typeof incoming.output === 'object' && !Array.isArray(incoming.output)
              ? (incoming.output as Record<string, unknown>)
              : undefined;
          nextPendingQuestion = {
            toolCallId: incoming.toolCallId || `ask-${seq || Date.now()}`,
            question: String(outObj?.question ?? incoming.text ?? incoming.message ?? ''),
            options: Array.isArray(outObj?.options) ? outObj.options.map((o) => String(o)) : [],
            requestedAt: incoming.timestamp || new Date().toISOString(),
          };
        } else if (incoming.type === 'question_answered') {
          nextStatus = 'running';
          nextPendingQuestion = undefined;
        } else if (incoming.type === 'session_completed') {
          nextStatus = 'completed';
          nextPendingQuestion = undefined;
          nextPendingPopup = undefined;
          if (incoming.summary || incoming.text) nextSummary = incoming.summary ?? incoming.text;
          if (incoming.usage) nextUsage = incoming.usage;
        } else if (incoming.type === 'session_failed') {
          nextStatus = 'failed';
          nextPendingQuestion = undefined;
          nextPendingPopup = undefined;
          if (incoming.summary || incoming.error || incoming.text) {
            nextError = incoming.error ?? incoming.summary ?? incoming.text;
          }
          if (incoming.usage) nextUsage = incoming.usage;
        } else if (incoming.type === 'session_cancelled') {
          nextStatus = 'cancelled';
          nextPendingQuestion = undefined;
          nextPendingPopup = undefined;
          if (incoming.usage) nextUsage = incoming.usage;
        } else if (incoming.type === 'session_paused') {
          nextStatus = 'paused';
          if (typeof incoming.reason === 'string' && incoming.reason.trim()) {
            nextPauseReason = incoming.reason.trim();
          }
        } else if (incoming.type === 'session_resumed') {
          nextStatus = 'running';
          nextPendingQuestion = undefined;
          nextPendingPopup = undefined;
          nextPauseReason = undefined;
        } else if (incoming.type === 'undo_completed') {
          nextUndoAvailable = false;
        }

        const outObj =
          incoming.output && typeof incoming.output === 'object' && !Array.isArray(incoming.output)
            ? (incoming.output as Record<string, unknown>)
            : undefined;
        const incomingQa =
          outObj?.visualQaReport && typeof outObj.visualQaReport === 'object'
            ? (outObj.visualQaReport as VisualQaRunRecord)
            : undefined;
        const nextVisualQaRuns = incomingQa
          ? mergeVisualQaRuns(base.visualQaRuns, [incomingQa])
          : base.visualQaRuns;
        const incomingFunctionalQa =
          outObj?.functionalQaReport && typeof outObj.functionalQaReport === 'object'
            ? (outObj.functionalQaReport as FunctionalQaRunRecord)
            : undefined;
        const nextFunctionalQaRuns = incomingFunctionalQa
          ? mergeFunctionalQaRuns(base.functionalQaRuns, [incomingFunctionalQa])
          : base.functionalQaRuns;
        const nextMemoryAttribution =
          incoming.type === 'memory_retrieved' && outObj && typeof outObj.summaryLabel === 'string'
            ? (outObj as unknown as ErenMemoryAttributionSummary)
            : base.memoryAttribution;

        return {
          ...base,
          status: nextStatus,
          pauseReason: nextPauseReason,
          pendingQuestion: nextPendingQuestion,
          pendingPopup: nextPendingPopup,
          summary: nextSummary,
          error: nextError,
          usage: nextUsage,
          undoAvailable: nextUndoAvailable,
          changedFiles: nextChangedFiles,
          ...(nextMemoryAttribution ? { memoryAttribution: nextMemoryAttribution } : {}),
          ...(nextVisualQaRuns ? { visualQaRuns: nextVisualQaRuns } : {}),
          ...(nextFunctionalQaRuns ? { functionalQaRuns: nextFunctionalQaRuns } : {}),
          events: nextEvents,
        };
      });

      if (
        hadTruncatedFields &&
        (incoming.type === 'tool_started' ||
          incoming.type === 'tool_completed' ||
          incoming.type === 'tool_failed' ||
          incoming.type === 'file_changed')
      ) {
        scheduleTraceHydrate();
      }
    };

    const connectSse = async () => {
      try {
        sseAbort = new AbortController();
        const headers = buildErenAuthHeaders(authToken, {
          Accept: 'text/event-stream',
          ...(lastEventIdRef.current > 0 ? { 'Last-Event-ID': String(lastEventIdRef.current) } : {}),
        });
        const response = await fetch(
          `${apiBase}/api/eren/sessions/${encodeURIComponent(sessionId)}/events`,
          {
            headers,
            credentials: 'include',
            signal: sseAbort.signal,
          },
        );
        if (!response.ok || !response.body) return;
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (!cancelled) {
          const { value, done } = await reader.read();
          if (done) {
            const tail = decoder.decode();
            const flushed = parseErenSseFrames(tail, buffer, true);
            for (const ev of flushed.events) {
              mergeIncomingEvent(ev);
            }
            break;
          }
          const decoded = decoder.decode(value, { stream: true });
          const parsedBatch = parseErenSseFrames(decoded, buffer, false);
          buffer = parsedBatch.remainder;
          for (const ev of parsedBatch.events) {
            mergeIncomingEvent(ev);
          }
        }
      } catch {
        // fallback polling handles reconnection
      } finally {
        if (!cancelled) {
          void fetchTrace(sessionId);
        }
      }
    };

    void (async () => {
      const initial = await fetchTrace(sessionId);
      if (cancelled) return;
      const isStreamableStatus = (st?: ErenTraceData['status'] | string) =>
        !st || st === 'running' || st === 'waiting_for_user' || st === 'queued';
      if (!initial || isStreamableStatus(initial.status)) {
        void connectSse();
        pollTimer = window.setInterval(async () => {
          const latest = await fetchTrace(sessionId);
          if (latest && !isStreamableStatus(latest.status) && pollTimer !== null) {
            window.clearInterval(pollTimer);
            pollTimer = null;
          }
        }, 1200);
      }
    })();

    return () => {
      cancelled = true;
      if (pollTimer !== null) window.clearInterval(pollTimer);
      if (hydrateTimer !== null) window.clearTimeout(hydrateTimer);
      sseAbort?.abort();
    };
  }, [sessionId, streamNonce, apiBase, authToken, fetchTrace]);

  const handleUndo = useCallback(async () => {
    if (!sessionId || undoPending) return;
    setUndoPending(true);
    try {
      const response = await fetch(
        `${apiBase}/api/eren/sessions/${encodeURIComponent(sessionId)}/undo`,
        {
          method: 'POST',
          headers: buildErenAuthHeaders(authToken, { 'Content-Type': 'application/json' }),
          credentials: 'include',
        },
      );
      if (response.ok) {
        const result = (await response.json()) as {
          revertedFiles?: string[];
          revertedCount?: number;
        };
        const count =
          typeof result.revertedCount === 'number'
            ? result.revertedCount
            : Array.isArray(result.revertedFiles)
              ? result.revertedFiles.length
              : Math.max(1, trace?.changedFiles.length ?? 1);
        setRevertedFileCount(count);
        await fetchTrace(sessionId);
      }
    } finally {
      setUndoPending(false);
    }
  }, [sessionId, undoPending, apiBase, authToken, trace?.changedFiles.length, fetchTrace]);

  const handlePause = useCallback(async () => {
    if (!sessionId || pausePending) return;
    setPausePending(true);
    try {
      await fetch(`${apiBase}/api/eren/sessions/${encodeURIComponent(sessionId)}/pause`, {
        method: 'POST',
        headers: buildErenAuthHeaders(authToken, { 'Content-Type': 'application/json' }),
        credentials: 'include',
        body: JSON.stringify({ reason: 'Paused by user' }),
      });
      await fetchTrace(sessionId);
    } finally {
      setPausePending(false);
    }
  }, [sessionId, pausePending, apiBase, authToken, fetchTrace]);

  const handleStop = useCallback(async () => {
    if (!sessionId || stopPending) return;
    setStopPending(true);
    try {
      await fetch(`${apiBase}/api/eren/sessions/${encodeURIComponent(sessionId)}/cancel`, {
        method: 'POST',
        headers: buildErenAuthHeaders(authToken, { 'Content-Type': 'application/json' }),
        credentials: 'include',
      });
      onStop?.();
      await fetchTrace(sessionId);
    } finally {
      setStopPending(false);
    }
  }, [sessionId, stopPending, apiBase, authToken, onStop, fetchTrace]);

  const handleResume = useCallback(async () => {
    if (!sessionId || resumePending) return;
    setResumePending(true);
    try {
      await fetch(`${apiBase}/api/eren/sessions/${encodeURIComponent(sessionId)}/resume`, {
        method: 'POST',
        headers: buildErenAuthHeaders(authToken, { 'Content-Type': 'application/json' }),
        credentials: 'include',
      });
      await fetchTrace(sessionId);
      setStreamNonce((n) => n + 1);
    } finally {
      setResumePending(false);
    }
  }, [sessionId, resumePending, apiBase, authToken, fetchTrace]);

  const handleAnswerQuestion = useCallback(async (answer: string) => {
    const clean = answer.trim();
    if (!sessionId || !clean || answerPending) return;
    setAnswerPending(true);
    try {
      const response = await fetch(
        `${apiBase}/api/eren/sessions/${encodeURIComponent(sessionId)}/answer`,
        {
          method: 'POST',
          headers: buildErenAuthHeaders(authToken, { 'Content-Type': 'application/json' }),
          credentials: 'include',
          body: JSON.stringify({ answer: clean }),
        },
      );
      if (response.ok) {
        await fetchTrace(sessionId);
        setStreamNonce((n) => n + 1);
      }
    } finally {
      setAnswerPending(false);
    }
  }, [sessionId, answerPending, apiBase, authToken, fetchTrace]);

  const handlePopupLifecycleAck = useCallback(
    async (
      popup: ErenPopupRequest,
      stage: 'RECEIVED' | 'RENDERED' | 'RENDER_FAILED' | 'SUBMITTED',
      error?: string,
    ) => {
      if (!sessionId) return;
      const pid = popup.popupId;
      const reqId = popup.requestId || popup.popupId;
      if (!pid && !reqId) return;
      const dedupeKey = `${sessionId}:${reqId}:${stage}`;
      if (stage !== 'RENDER_FAILED' && sentPopupAcksRef.current.has(dedupeKey)) return;
      sentPopupAcksRef.current.add(dedupeKey);
      try {
        const res = await fetch(
          `${apiBase}/api/eren/sessions/${encodeURIComponent(sessionId)}/popup-ack`,
          {
            method: 'POST',
            headers: buildErenAuthHeaders(authToken, { 'Content-Type': 'application/json' }),
            credentials: 'include',
            body: JSON.stringify({
              popupId: pid,
              requestId: reqId,
              stage,
              ...(error ? { error } : {}),
            }),
          },
        );
        if (res.ok) {
          const ackData = (await res.json().catch(() => ({}))) as {
            pendingPopup?: ErenPopupRequest | null;
          };
          if (ackData.pendingPopup) {
            setTrace((prev) =>
              prev && prev.sessionId === sessionId
                ? { ...prev, pendingPopup: ackData.pendingPopup ?? undefined }
                : prev,
            );
          }
        }
      } catch {
        sentPopupAcksRef.current.delete(dedupeKey);
      }
    },
    [apiBase, authToken, sessionId],
  );

  const handleResolveSessionPopup = useCallback(
    async (resolution: ErenPopupResolution) => {
      if (!sessionId || popupPending) return;
      setPopupPending(true);
      try {
        const response = await fetch(
          `${apiBase}/api/eren/sessions/${encodeURIComponent(sessionId)}/popup-resolve`,
          {
            method: 'POST',
            headers: buildErenAuthHeaders(authToken, { 'Content-Type': 'application/json' }),
            credentials: 'include',
            body: JSON.stringify(resolution),
          },
        );
        const payload = (await response.json().catch(() => ({}))) as {
          error?: string;
          code?: string;
          pendingPopup?: ErenPopupRequest | null;
          status?: ErenTraceData['status'];
        };
        if (!response.ok) {
          if (response.status === 409) {
            await fetchTrace(sessionId);
          }
          throw new Error(
            payload.error || `Popup submission failed (HTTP ${response.status}).`,
          );
        }
        setTrace((prev) =>
          prev && prev.sessionId === sessionId
            ? {
                ...prev,
                status: payload.status ?? prev.status,
                pendingPopup: payload.pendingPopup ?? undefined,
              }
            : prev,
        );
        await fetchTrace(sessionId);
        setStreamNonce((n) => n + 1);
      } finally {
        setPopupPending(false);
      }
    },
    [sessionId, popupPending, apiBase, authToken, fetchTrace],
  );

  const handleOpenManualPopup = useCallback((popupType: ErenPopupType) => {
    setManualPopup(buildClientPopupRequest(popupType));
  }, []);

  const handleResolveManualPopup = useCallback(
    async (resolution: ErenPopupResolution) => {
      setManualPopup(null);
      if (
        sessionId &&
        resolution.status === 'completed' &&
        resolution.verified &&
        trace?.status === 'paused' &&
        (resolution.popupType === 'api_key_config' ||
          resolution.popupType === 'ai_provider_connect' ||
          resolution.popupType === 'error_resolution')
      ) {
        await handleResume();
      }
    },
    [handleResume, sessionId, trace?.status],
  );

  const effectiveTrace: ErenTraceData | null = useMemo(() => {
    if (trace) return trace;
    if (!sessionId && !activeTask) return null;
    return {
      sessionId: sessionId ?? 'eren-pending',
      projectId: projectId ?? '',
      task: activeTask ?? 'Starting Eren run…',
      status: 'running',
      createdAt: new Date().toISOString(),
      narration: [],
      changedFiles: [],
      usage: {
        inputTokens: 0,
        cachedTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        durationMs: 0,
        turnCount: 0,
        toolCallCount: 0,
      },
      undoAvailable: false,
      events: [],
    };
  }, [trace, sessionId, projectId, activeTask]);

  if (!effectiveTrace) {
    return null;
  }

  return (
    <>
      <ErenTranscriptView
        trace={effectiveTrace}
        projectId={projectId}
        authToken={authToken}
        apiBase={apiBase}
        revertedFileCount={revertedFileCount}
        undoPending={undoPending}
        pausePending={pausePending}
        stopPending={stopPending}
        resumePending={resumePending}
        answerPending={answerPending}
        popupPending={popupPending}
        onUndo={handleUndo}
        onPause={sessionId ? handlePause : undefined}
        onStop={handleStop}
        onResume={handleResume}
        onAnswerQuestion={handleAnswerQuestion}
        onResolvePopup={handleResolveSessionPopup}
        onLifecycleAck={handlePopupLifecycleAck}
        onOpenPopup={handleOpenManualPopup}
        onOpenPreview={onOpenPreview}
        onOpenFile={onOpenFile}
        onOpenApiKeys={onOpenApiKeys}
        onOpenBrowserControl={onOpenBrowserControl}
      />
      {manualPopup && !effectiveTrace.pendingPopup && (
        <ErenContextualPopupModal
          popup={manualPopup}
          projectId={projectId}
          apiBase={apiBase}
          authToken={authToken}
          onResolve={handleResolveManualPopup}
        />
      )}
    </>
  );
}

export type RawErenTurnRecord = Partial<ErenTraceData> & {
  id?: string;
  canUndo?: boolean;
};

export function resolveErenTurnSessionId(turn: RawErenTurnRecord): string {
  if (typeof turn.sessionId === 'string' && turn.sessionId.trim()) return turn.sessionId.trim();
  if (typeof turn.id === 'string' && turn.id.trim()) return turn.id.trim();
  return '';
}

function normalizeErenTurnRecord(turn: RawErenTurnRecord): ErenTraceData {
  const sid = resolveErenTurnSessionId(turn);
  const events = Array.isArray(turn.events)
    ? dedupeErenEvents(sid || 'unknown', turn.events)
    : [];
  const changedFiles = Array.isArray(turn.changedFiles) ? turn.changedFiles : [];
  const rawUsage = turn.usage as Partial<ErenUsageMetrics> & { turns?: number };
  return {
    ...(turn as ErenTraceData),
    sessionId: sid,
    projectId: turn.projectId ?? '',
    task: turn.task ?? '',
    status: turn.status ?? 'completed',
    createdAt: turn.createdAt ?? new Date().toISOString(),
    narration: turn.narration || [],
    changedFiles,
    events,
    usage: {
      inputTokens: rawUsage?.inputTokens ?? 0,
      cachedTokens: rawUsage?.cachedTokens ?? 0,
      outputTokens: rawUsage?.outputTokens ?? 0,
      totalTokens: rawUsage?.totalTokens ?? 0,
      durationMs: rawUsage?.durationMs ?? 0,
      turnCount: rawUsage?.turnCount ?? rawUsage?.turns ?? 0,
      toolCallCount:
        rawUsage?.toolCallCount ??
        events.filter((ev) => ev.type === 'tool_started').length,
      ...(typeof rawUsage?.estimatedCostUsd === 'number'
        ? { estimatedCostUsd: rawUsage.estimatedCostUsd }
        : {}),
    },
    undoAvailable:
      typeof turn.undoAvailable === 'boolean'
        ? turn.undoAvailable
        : typeof turn.canUndo === 'boolean'
          ? turn.canUndo
          : changedFiles.length > 0,
  };
}

/**
 * Deduplicate stored turns inside a conversation by sessionId first,
 * and also collapse legacy double-submitted sessions with identical task text
 * created within 5 seconds of each other.
 */
export function dedupeErenStoredTurns(rawTurns: RawErenTurnRecord[]): ErenTraceData[] {
  const bySessionId = new Map<string, ErenTraceData>();
  for (const raw of rawTurns) {
    const normalized = normalizeErenTurnRecord(raw);
    if (!normalized.sessionId) continue;
    const prev = bySessionId.get(normalized.sessionId);
    if (!prev || normalized.events.length >= prev.events.length) {
      bySessionId.set(normalized.sessionId, normalized);
    }
  }

  const dedupedByWindow: ErenTraceData[] = [];
  for (const turn of bySessionId.values()) {
    const taskNorm = turn.task.trim();
    const turnTs = Date.parse(turn.createdAt || '');
    const dupIdx = dedupedByWindow.findIndex((existing) => {
      if (existing.task.trim() !== taskNorm) return false;
      const existingTs = Date.parse(existing.createdAt || '');
      if (Number.isFinite(turnTs) && Number.isFinite(existingTs)) {
        return Math.abs(turnTs - existingTs) <= 5_000;
      }
      return false;
    });
    if (dupIdx === -1) {
      dedupedByWindow.push(turn);
    } else {
      const prev = dedupedByWindow[dupIdx];
      const prevScore =
        (prev.status === 'completed' ? 1000 : prev.status === 'running' ? 500 : 0) +
        prev.events.length;
      const nextScore =
        (turn.status === 'completed' ? 1000 : turn.status === 'running' ? 500 : 0) +
        turn.events.length;
      if (nextScore > prevScore) {
        dedupedByWindow[dupIdx] = turn;
      }
    }
  }
  return dedupedByWindow;
}

export interface ErenMultiTurnThreadProps {
  conversationId: string;
  projectId?: string | null;
  authToken?: string | null;
  apiBase?: string;
  activeSessionId?: string | null;
  optimisticTurn?: { task: string; timestamp?: string } | null;
  onOpenPreview?: (files: ErenChangedFile[]) => void;
  onOpenFile?: (path: string) => void;
  onStatusChange?: (status: ErenTraceData['status']) => void;
  onChangedFiles?: (files: ErenChangedFile[]) => void;
  onBrowserSessionDetected?: (browserSessionId: string) => void;
  onOpenBrowserControl?: (browserSessionId: string) => void;
  onExecutionMetadata?: (meta: {
    unifiedEnvironment?: string | null;
    verificationStatus?: 'REAL' | 'FIXTURE' | 'NOT_VERIFIED' | null;
    activeBrowserSessionId?: string | null;
  }) => void;
  onOpenApiKeys?: () => void;
}

export function ErenMultiTurnThread({
  conversationId,
  projectId,
  authToken,
  apiBase = '',
  activeSessionId,
  optimisticTurn,
  onOpenPreview,
  onOpenFile,
  onStatusChange,
  onChangedFiles,
  onBrowserSessionDetected,
  onOpenBrowserControl,
  onExecutionMetadata,
  onOpenApiKeys,
}: ErenMultiTurnThreadProps) {
  const [turns, setTurns] = useState<ErenTraceData[]>([]);
  const [revertedCounts, setRevertedCounts] = useState<Record<string, number>>({});
  const [undoingIds, setUndoingIds] = useState<Record<string, boolean>>({});
  const [pausingIds, setPausingIds] = useState<Record<string, boolean>>({});
  const [resumingIds, setResumingIds] = useState<Record<string, boolean>>({});
  const [answeringIds, setAnsweringIds] = useState<Record<string, boolean>>({});
  const [stoppingIds, setStoppingIds] = useState<Record<string, boolean>>({});
  const [popupResolvingIds, setPopupResolvingIds] = useState<Record<string, boolean>>({});
  const [manualPopup, setManualPopup] = useState<ErenPopupRequest | null>(null);
  const onStatusChangeRef = useRef(onStatusChange);
  onStatusChangeRef.current = onStatusChange;
  const onChangedFilesRef = useRef(onChangedFiles);
  onChangedFilesRef.current = onChangedFiles;
  const onBrowserSessionDetectedRef = useRef(onBrowserSessionDetected);
  onBrowserSessionDetectedRef.current = onBrowserSessionDetected;
  const onExecutionMetadataRef = useRef(onExecutionMetadata);
  onExecutionMetadataRef.current = onExecutionMetadata;
  const activeSessionIdRef = useRef(activeSessionId);
  activeSessionIdRef.current = activeSessionId;

  const loadConversation = useCallback(async () => {
    if (!conversationId) return;
    try {
      const response = await fetch(
        `${apiBase}/api/eren/conversations/${encodeURIComponent(conversationId)}${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`,
        {
          headers: buildErenAuthHeaders(authToken),
          credentials: 'include',
        },
      );
      if (!response.ok) return;
      const data = (await response.json()) as {
        turns?: RawErenTurnRecord[];
        runs?: RawErenTurnRecord[];
      };
      const rawTurns = data.turns || data.runs || [];
      const normalizedTurns = dedupeErenStoredTurns(rawTurns);
      setTurns(normalizedTurns);
      const latestTurn = normalizedTurns[normalizedTurns.length - 1];
      if (latestTurn) {
        onExecutionMetadataRef.current?.({
          unifiedEnvironment: latestTurn.unifiedEnvironment ?? latestTurn.activeEnvironment ?? null,
          verificationStatus: latestTurn.latestVerificationStatus ?? null,
          activeBrowserSessionId: latestTurn.activeBrowserSessionId ?? null,
        });
      }
      for (let tIdx = normalizedTurns.length - 1; tIdx >= 0; tIdx -= 1) {
        const turnActiveBsid = normalizedTurns[tIdx]?.activeBrowserSessionId;
        if (typeof turnActiveBsid === 'string' && turnActiveBsid.trim()) {
          onBrowserSessionDetectedRef.current?.(turnActiveBsid.trim());
          break;
        }
        const turnEvents = normalizedTurns[tIdx]?.events ?? [];
        for (let eIdx = turnEvents.length - 1; eIdx >= 0; eIdx -= 1) {
          const ev = turnEvents[eIdx];
          const tName = (ev.toolName ?? ev.tool ?? '').toLowerCase();
          if (tName === 'cloud_browser' && ev.output && typeof ev.output === 'object' && !Array.isArray(ev.output)) {
            const bsid = (ev.output as Record<string, unknown>).browserSessionId;
            if (typeof bsid === 'string' && bsid.trim()) {
              onBrowserSessionDetectedRef.current?.(bsid.trim());
              tIdx = -1;
              break;
            }
          }
        }
      }
      const currentActiveSid = activeSessionIdRef.current?.trim() || '';
      if (!currentActiveSid && normalizedTurns.length > 0) {
        const latest = normalizedTurns[normalizedTurns.length - 1];
        onStatusChangeRef.current?.(latest.status);
      }
    } catch {
      // ignore
    }
  }, [conversationId, projectId, apiBase, authToken]);

  useEffect(() => {
    void loadConversation();
  }, [loadConversation]);

  useEffect(() => {
    if (!activeSessionId) return;
    const interval = window.setInterval(() => {
      void loadConversation();
    }, 1500);
    return () => window.clearInterval(interval);
  }, [activeSessionId, loadConversation]);

  const handleUndo = async (sid: string) => {
    if (!sid) return;
    setUndoingIds((prev) => ({ ...prev, [sid]: true }));
    try {
      const res = await fetch(`${apiBase}/api/eren/sessions/${encodeURIComponent(sid)}/undo`, {
        method: 'POST',
        headers: buildErenAuthHeaders(authToken, { 'Content-Type': 'application/json' }),
        credentials: 'include',
      });
      if (res.ok) {
        const data = (await res.json()) as { revertedCount?: number; restoredFiles?: string[] };
        const count = data.revertedCount ?? data.restoredFiles?.length ?? 1;
        setRevertedCounts((prev) => ({ ...prev, [sid]: count }));
        await loadConversation();
      }
    } finally {
      setUndoingIds((prev) => ({ ...prev, [sid]: false }));
    }
  };

  const handlePause = async (sid: string) => {
    if (!sid) return;
    setPausingIds((prev) => ({ ...prev, [sid]: true }));
    try {
      await fetch(`${apiBase}/api/eren/sessions/${encodeURIComponent(sid)}/pause`, {
        method: 'POST',
        headers: buildErenAuthHeaders(authToken, { 'Content-Type': 'application/json' }),
        credentials: 'include',
        body: JSON.stringify({ reason: 'Paused by user' }),
      });
      await loadConversation();
    } finally {
      setPausingIds((prev) => ({ ...prev, [sid]: false }));
    }
  };

  const handleStop = async (sid: string) => {
    if (!sid) return;
    setStoppingIds((prev) => ({ ...prev, [sid]: true }));
    try {
      await fetch(`${apiBase}/api/eren/sessions/${encodeURIComponent(sid)}/cancel`, {
        method: 'POST',
        headers: buildErenAuthHeaders(authToken, { 'Content-Type': 'application/json' }),
        credentials: 'include',
      });
      await loadConversation();
    } finally {
      setStoppingIds((prev) => ({ ...prev, [sid]: false }));
    }
  };

  const handleResume = async (sid: string) => {
    if (!sid) return;
    setResumingIds((prev) => ({ ...prev, [sid]: true }));
    try {
      await fetch(`${apiBase}/api/eren/sessions/${encodeURIComponent(sid)}/resume`, {
        method: 'POST',
        headers: buildErenAuthHeaders(authToken, { 'Content-Type': 'application/json' }),
        credentials: 'include',
      });
      await loadConversation();
    } finally {
      setResumingIds((prev) => ({ ...prev, [sid]: false }));
    }
  };

  const handleAnswerQuestion = async (sid: string, answer: string) => {
    const clean = answer.trim();
    if (!sid || !clean) return;
    setAnsweringIds((prev) => ({ ...prev, [sid]: true }));
    try {
      const res = await fetch(`${apiBase}/api/eren/sessions/${encodeURIComponent(sid)}/answer`, {
        method: 'POST',
        headers: buildErenAuthHeaders(authToken, { 'Content-Type': 'application/json' }),
        credentials: 'include',
        body: JSON.stringify({ answer: clean }),
      });
      if (res.ok) {
        await loadConversation();
      }
    } finally {
      setAnsweringIds((prev) => ({ ...prev, [sid]: false }));
    }
  };

  const allChangedFiles = useMemo(() => {
    const map = new Map<string, ErenChangedFile>();
    for (const turn of turns) {
      for (const cf of turn.changedFiles || []) {
        map.set(cf.path, cf);
      }
    }
    return Array.from(map.values());
  }, [turns]);

  useEffect(() => {
    onChangedFilesRef.current?.(allChangedFiles);
  }, [allChangedFiles]);

  const handleOpenPreviewAll = useCallback(() => {
    if (onOpenPreview) {
      onOpenPreview(allChangedFiles);
    }
  }, [allChangedFiles, onOpenPreview]);

  const sentThreadPopupAcksRef = useRef<Set<string>>(new Set());

  const handleThreadPopupLifecycleAck = useCallback(
    async (
      sid: string,
      popup: ErenPopupRequest,
      stage: 'RECEIVED' | 'RENDERED' | 'RENDER_FAILED' | 'SUBMITTED',
      error?: string,
    ) => {
      if (!sid) return;
      const reqId = popup.requestId || popup.popupId;
      const dedupeKey = `${sid}:${reqId}:${stage}`;
      if (stage !== 'RENDER_FAILED' && sentThreadPopupAcksRef.current.has(dedupeKey)) return;
      sentThreadPopupAcksRef.current.add(dedupeKey);
      try {
        await fetch(
          `${apiBase}/api/eren/sessions/${encodeURIComponent(sid)}/popup-ack`,
          {
            method: 'POST',
            headers: buildErenAuthHeaders(authToken, { 'Content-Type': 'application/json' }),
            credentials: 'include',
            body: JSON.stringify({
              popupId: popup.popupId,
              requestId: reqId,
              stage,
              ...(error ? { error } : {}),
            }),
          },
        );
      } catch {
        sentThreadPopupAcksRef.current.delete(dedupeKey);
      }
    },
    [apiBase, authToken],
  );

  const handleResolvePopup = async (sid: string, resolution: ErenPopupResolution) => {
    if (!sid || popupResolvingIds[sid]) return;
    setPopupResolvingIds((prev) => ({ ...prev, [sid]: true }));
    try {
      const res = await fetch(
        `${apiBase}/api/eren/sessions/${encodeURIComponent(sid)}/popup-resolve`,
        {
          method: 'POST',
          headers: buildErenAuthHeaders(authToken, { 'Content-Type': 'application/json' }),
          credentials: 'include',
          body: JSON.stringify(resolution),
        },
      );
      const payload = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        if (res.status === 409) {
          await loadConversation();
        }
        throw new Error(payload.error || `Popup submission failed (HTTP ${res.status}).`);
      }
      await loadConversation();
    } finally {
      setPopupResolvingIds((prev) => ({ ...prev, [sid]: false }));
    }
  };

  const handleOpenManualPopup = useCallback((popupType: ErenPopupType) => {
    setManualPopup(buildClientPopupRequest(popupType));
  }, []);

  const handleResolveManualPopup = useCallback(
    async (resolution: ErenPopupResolution) => {
      setManualPopup(null);
      if (resolution.status === 'completed' && resolution.verified) {
        await loadConversation();
      }
    },
    [loadConversation],
  );

  const resolvedActiveSessionId = activeSessionId?.trim() || '';
  const activeTurnInList = resolvedActiveSessionId
    ? turns.find((t) => resolveErenTurnSessionId(t) === resolvedActiveSessionId)
    : undefined;
  const completedOrInactiveTurns = resolvedActiveSessionId
    ? turns.filter((t) => resolveErenTurnSessionId(t) !== resolvedActiveSessionId)
    : turns;
  const fallbackModalTurnSid = useMemo(() => {
    if (resolvedActiveSessionId) return '';
    for (let i = completedOrInactiveTurns.length - 1; i >= 0; i -= 1) {
      if (completedOrInactiveTurns[i]?.pendingPopup) {
        return resolveErenTurnSessionId(completedOrInactiveTurns[i]);
      }
    }
    return '';
  }, [completedOrInactiveTurns, resolvedActiveSessionId]);

  // Render the optimistic placeholder ONLY while waiting for POST /api/eren/sessions
  // to return a sessionId and ONLY if no stored turn already replaced it.
  const optimisticReplacedByStoredTurn = Boolean(
    optimisticTurn &&
      turns.some((t) => {
        if (t.task.trim() !== optimisticTurn.task.trim()) return false;
        if (t.status === 'running') return true;
        if (optimisticTurn.timestamp && t.createdAt) {
          return Math.abs(Date.parse(t.createdAt) - Date.parse(optimisticTurn.timestamp)) <= 10_000;
        }
        return false;
      }),
  );

  const shouldRenderActiveOrOptimistic =
    Boolean(resolvedActiveSessionId) ||
    Boolean(optimisticTurn && !optimisticReplacedByStoredTurn);

  return (
    <div className="eren-thread-container" data-testid="container-eren-thread">
      {completedOrInactiveTurns.map((turn, index) => {
        const sid = resolveErenTurnSessionId(turn);
        return (
          <div key={sid || `turn-${index}`} className="eren-turn-section">
            <ErenTranscriptView
              trace={turn}
              projectId={projectId}
              authToken={authToken}
              apiBase={apiBase}
              revertedFileCount={revertedCounts[sid] ?? null}
              undoPending={Boolean(undoingIds[sid])}
              pausePending={Boolean(pausingIds[sid])}
              stopPending={Boolean(stoppingIds[sid])}
              resumePending={Boolean(resumingIds[sid])}
              answerPending={Boolean(answeringIds[sid])}
              popupPending={Boolean(popupResolvingIds[sid])}
              suppressPopupModal={Boolean(resolvedActiveSessionId) || sid !== fallbackModalTurnSid}
              onUndo={() => void handleUndo(sid)}
              onPause={() => void handlePause(sid)}
              onStop={() => void handleStop(sid)}
              onResume={() => void handleResume(sid)}
              onAnswerQuestion={(ans) => handleAnswerQuestion(sid, ans)}
              onResolvePopup={(res) => handleResolvePopup(sid, res)}
              onLifecycleAck={(popup, stage, err) =>
                handleThreadPopupLifecycleAck(sid, popup, stage, err)
              }
              onOpenPopup={handleOpenManualPopup}
              onOpenPreview={handleOpenPreviewAll}
              onOpenFile={onOpenFile}
              onOpenApiKeys={onOpenApiKeys}
              onOpenBrowserControl={onOpenBrowserControl}
            />
          </div>
        );
      })}

      {shouldRenderActiveOrOptimistic && (
        <div className="eren-turn-section">
          <ErenPanel
            key={resolvedActiveSessionId ? `eren-active-${resolvedActiveSessionId}` : 'eren-optimistic'}
            sessionId={resolvedActiveSessionId || null}
            projectId={projectId}
            activeTask={activeTurnInList?.task ?? optimisticTurn?.task}
            authToken={authToken}
            apiBase={apiBase}
            onStop={() => void loadConversation()}
            onOpenPreview={handleOpenPreviewAll}
            onOpenFile={onOpenFile}
            onStatusChange={onStatusChange}
            onChangedFiles={onChangedFiles}
            onBrowserSessionDetected={onBrowserSessionDetected}
            onOpenBrowserControl={onOpenBrowserControl}
            onExecutionMetadata={onExecutionMetadata}
            onOpenApiKeys={onOpenApiKeys}
          />
        </div>
      )}
      {conversationId && (
        <DeepWorkExecutionCard
          conversationId={conversationId}
          projectId={projectId ?? "default"}
          authToken={authToken}
          apiBase={apiBase}
          activeSessionId={resolvedActiveSessionId}
          onDeepWorkSettled={() => void loadConversation()}
          onOpenFile={onOpenFile}
        />
      )}
      {manualPopup && (
        <ErenContextualPopupModal
          popup={manualPopup}
          projectId={projectId}
          apiBase={apiBase}
          authToken={authToken}
          onResolve={handleResolveManualPopup}
        />
      )}
    </div>
  );
}
