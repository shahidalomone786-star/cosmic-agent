import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getStoredSessionToken } from '@/lib/session-token';
import { AppIcon } from '../icons';

export interface DeepWorkRunUiRecord {
  id: string;
  userId: string;
  workspaceId: string;
  conversationId: string;
  parentTaskId: string;
  objective: string;
  directive: string;
  executionType: string;
  executionMode: 'read_only' | 'write_enabled';
  status:
    | 'queued'
    | 'running'
    | 'waiting_for_approval'
    | 'paused'
    | 'completing'
    | 'completed'
    | 'partial'
    | 'failed'
    | 'cancelled';
  currentStage: string;
  modelSnapshotJson: {
    providerId: string;
    modelId: string;
    modelDisplayName: string;
  };
  budgetJson: {
    maxDurationMs: number;
    maxTokens: number;
    maxSteps: number;
    maxCostUsd: number;
  };
  usageJson: {
    stepsExecuted: number;
    turnsExecuted: number;
    toolCallsExecuted: number;
    totalTokens: number;
    estimatedCostMicroUsd: number;
    elapsedMs: number;
  };
  approvalStateJson?: {
    approvalId: string;
    actionName: string;
    riskTier: string;
    reason: string;
    status: string;
  } | null;
  reportVersion: number;
  reportJson?: {
    summary: string;
    findings: Array<{
      title: string;
      detail: string;
      confidence?: string;
    }>;
    sources: Array<{
      title: string;
      urlOrPath: string;
      verificationStatus: string;
    }>;
    workspaceLocations: string[];
    changedFiles: string[];
    confidenceAssessment: {
      level: string;
      notes: string;
      knowledgeGaps: string[];
    };
    unresolvedErrors: string[];
    recommendedNextSteps: string[];
  } | null;
  errorSummary?: string | null;
  lastCheckpointSeq: number;
  startedAt?: string | null;
  completedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

interface DeepWorkExecutionCardProps {
  conversationId: string;
  projectId: string;
  authToken?: string | null;
  apiBase?: string;
  activeSessionId?: string | null;
  onDeepWorkSettled?: () => void;
  onOpenFile?: (path: string) => void;
}

function buildAuthHeaders(
  authToken?: string | null,
  extra?: Record<string, string>,
): Record<string, string> {
  const token = authToken ?? getStoredSessionToken();
  return {
    ...(extra ?? {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

function formatDurationMs(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hrs > 0) return `${hrs}h ${mins}m ${secs}s`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}

function formatStatusLabel(status: DeepWorkRunUiRecord['status']): string {
  switch (status) {
    case 'queued':
      return 'Queued';
    case 'running':
      return 'Running';
    case 'waiting_for_approval':
      return 'Waiting Approval';
    case 'paused':
      return 'Paused';
    case 'completing':
      return 'Completing';
    case 'completed':
      return 'Completed';
    case 'partial':
      return 'Partial Report';
    case 'failed':
      return 'Failed';
    case 'cancelled':
      return 'Cancelled';
  }
}

function statusToneClass(status: DeepWorkRunUiRecord['status']): string {
  if (status === 'completed') return 'text-emerald-600 dark:text-emerald-400';
  if (status === 'failed' || status === 'cancelled') return 'text-rose-600 dark:text-rose-400';
  if (status === 'waiting_for_approval' || status === 'partial' || status === 'paused') {
    return 'text-amber-600 dark:text-amber-400';
  }
  return 'text-sky-600 dark:text-sky-400';
}

function isActiveDeepWorkStatus(status: DeepWorkRunUiRecord['status']): boolean {
  return (
    status === 'queued' ||
    status === 'running' ||
    status === 'waiting_for_approval' ||
    status === 'paused' ||
    status === 'completing'
  );
}

export function DeepWorkExecutionCard({
  conversationId,
  projectId,
  authToken,
  apiBase = '',
  activeSessionId,
  onDeepWorkSettled,
  onOpenFile,
}: DeepWorkExecutionCardProps) {
  const [runs, setRuns] = useState<DeepWorkRunUiRecord[]>([]);
  const [pendingActionId, setPendingActionId] = useState<string | null>(null);
  const [reportModalRun, setReportModalRun] = useState<DeepWorkRunUiRecord | null>(null);
  const [budgetEditRunId, setBudgetEditRunId] = useState<string | null>(null);
  const [budgetStepsInput, setBudgetStepsInput] = useState<string>('40');
  const [budgetCostInput, setBudgetCostInput] = useState<string>('5');
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const prevStatusesRef = useRef<Map<string, string>>(new Map());
  const onSettledRef = useRef(onDeepWorkSettled);
  onSettledRef.current = onDeepWorkSettled;

  const fetchRuns = useCallback(async () => {
    if (!conversationId) return;
    try {
      const qs = new URLSearchParams({
        conversationId,
        workspaceId: projectId || 'default',
        limit: '10',
      });
      const res = await fetch(`${apiBase}/api/eren/deepwork?${qs.toString()}`, {
        headers: buildAuthHeaders(authToken),
        credentials: 'include',
      });
      if (!res.ok) return;
      const data = (await res.json()) as { runs?: DeepWorkRunUiRecord[] };
      const nextRuns = Array.isArray(data.runs) ? data.runs : [];
      let newlySettled = false;
      for (const r of nextRuns) {
        const prev = prevStatusesRef.current.get(r.id);
        if (
          prev &&
          isActiveDeepWorkStatus(prev as DeepWorkRunUiRecord['status']) &&
          !isActiveDeepWorkStatus(r.status)
        ) {
          newlySettled = true;
        }
        prevStatusesRef.current.set(r.id, r.status);
      }
      setRuns(nextRuns);
      if (newlySettled) {
        onSettledRef.current?.();
      }
    } catch {
      // Non-fatal polling error
    }
  }, [apiBase, authToken, conversationId, projectId]);

  useEffect(() => {
    void fetchRuns();
  }, [fetchRuns]);

  const hasActiveRun = useMemo(
    () => runs.some((r) => isActiveDeepWorkStatus(r.status)),
    [runs],
  );

  useEffect(() => {
    if (!hasActiveRun && !activeSessionId) return;
    const pollMs = hasActiveRun ? 2000 : 3500;
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
      void fetchRuns();
    }, pollMs);
    return () => window.clearInterval(timer);
  }, [hasActiveRun, activeSessionId, fetchRuns]);

  const runAction = async (
    runId: string,
    endpoint: string,
    method: 'POST' | 'PATCH' = 'POST',
    body?: Record<string, unknown>,
  ) => {
    setPendingActionId(runId);
    try {
      await fetch(`${apiBase}/api/eren/deepwork/${encodeURIComponent(runId)}/${endpoint}`, {
        method,
        headers: buildAuthHeaders(authToken, { 'Content-Type': 'application/json' }),
        credentials: 'include',
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      await fetchRuns();
    } finally {
      setPendingActionId(null);
    }
  };

  if (runs.length === 0) return null;

  return (
    <div
      className="mt-3 space-y-2"
      data-testid="container-eren-deepwork-cards"
    >
      {runs.map((run) => {
        const active = isActiveDeepWorkStatus(run.status);
        const startAnchor = run.startedAt
          ? Date.parse(run.startedAt)
          : Date.parse(run.createdAt);
        const elapsedMs =
          run.completedAt
            ? Math.max(0, Date.parse(run.completedAt) - startAnchor)
            : active && Number.isFinite(startAnchor)
              ? Math.max(run.usageJson.elapsedMs || 0, nowMs - startAnchor)
              : run.usageJson.elapsedMs || 0;
        const costUsd = (run.usageJson.estimatedCostMicroUsd ?? 0) / 1_000_000;
        const isBusy = pendingActionId === run.id;

        return (
          <div
            key={run.id}
            data-testid={`card-deepwork-${run.id}`}
            className="rounded-xl border border-[var(--line)] bg-[var(--surface-1)] px-3.5 py-3 text-xs"
          >
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-medium">
                  <span className="text-[var(--ink-2)]">DeepWork</span>
                  <span className="text-[var(--ink-3)]">·</span>
                  <span className={statusToneClass(run.status)}>
                    {formatStatusLabel(run.status)}
                  </span>
                  <span className="text-[var(--ink-3)]">·</span>
                  <span className="text-[var(--ink-3)]">{run.currentStage}</span>
                  <span className="text-[var(--ink-3)]">·</span>
                  <span className="text-[var(--ink-2)]">
                    {run.executionMode === 'write_enabled' ? 'Write-enabled' : 'Read-only'}
                  </span>
                </div>
                <div className="truncate text-[13px] font-medium text-[var(--ink-1)]">
                  {run.objective}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {run.reportJson && (
                  <button
                    type="button"
                    onClick={() => setReportModalRun(run)}
                    className="rounded-md border border-[var(--line)] px-2 py-1 text-[11px] font-medium text-[var(--ink-1)] hover:bg-[var(--surface-2)]"
                    data-testid={`button-deepwork-report-${run.id}`}
                  >
                    View Report
                  </button>
                )}
                {(run.status === 'running' || run.status === 'queued') && (
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => void runAction(run.id, 'pause', 'POST', { reason: 'Paused from thread card' })}
                    className="rounded-md border border-[var(--line)] px-2 py-1 text-[11px] text-[var(--ink-2)] hover:bg-[var(--surface-2)] disabled:opacity-50"
                  >
                    Pause
                  </button>
                )}
                {run.status === 'paused' && (
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => void runAction(run.id, 'resume', 'POST')}
                    className="rounded-md border border-[var(--line)] px-2 py-1 text-[11px] text-[var(--ink-1)] hover:bg-[var(--surface-2)] disabled:opacity-50"
                  >
                    Resume
                  </button>
                )}
                {active && (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        setBudgetEditRunId((prev) => (prev === run.id ? null : run.id));
                        setBudgetStepsInput(String(run.budgetJson.maxSteps));
                        setBudgetCostInput(String(run.budgetJson.maxCostUsd));
                      }}
                      className="rounded-md border border-[var(--line)] px-2 py-1 text-[11px] text-[var(--ink-2)] hover:bg-[var(--surface-2)]"
                    >
                      Budget
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void runAction(run.id, 'cancel', 'POST', { reason: 'Cancelled by user' })}
                      className="rounded-md border border-[var(--line)] px-2 py-1 text-[11px] text-rose-600 hover:bg-[var(--surface-2)] disabled:opacity-50 dark:text-rose-400"
                    >
                      Cancel
                    </button>
                  </>
                )}
              </div>
            </div>

            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] tabular-nums text-[var(--ink-3)]">
              <span>{run.modelSnapshotJson.modelDisplayName}</span>
              <span>·</span>
              <span>{formatDurationMs(elapsedMs)}</span>
              <span>·</span>
              <span>
                Steps {run.usageJson.stepsExecuted}/{run.budgetJson.maxSteps}
              </span>
              <span>·</span>
              <span>Checkpoint #{run.lastCheckpointSeq}</span>
              <span>·</span>
              <span>{run.usageJson.totalTokens.toLocaleString()} tok</span>
              <span>·</span>
              <span>${costUsd.toFixed(4)}</span>
            </div>

            {run.status === 'waiting_for_approval' && run.approvalStateJson && (
              <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--line)] bg-[var(--surface-2)] px-2.5 py-2">
                <div className="text-[11px] text-[var(--ink-1)]">
                  Approval needed for <span className="font-mono font-medium">{run.approvalStateJson.actionName}</span>: {run.approvalStateJson.reason}
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => void runAction(run.id, 'approve', 'POST', { decision: 'approved' })}
                    className="rounded-md border border-[var(--line)] bg-[var(--surface-1)] px-2.5 py-1 text-[11px] font-medium text-emerald-600 hover:bg-[var(--surface-2)] dark:text-emerald-400"
                  >
                    Approve
                  </button>
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => void runAction(run.id, 'approve', 'POST', { decision: 'rejected' })}
                    className="rounded-md border border-[var(--line)] bg-[var(--surface-1)] px-2.5 py-1 text-[11px] font-medium text-rose-600 hover:bg-[var(--surface-2)] dark:text-rose-400"
                  >
                    Reject
                  </button>
                </div>
              </div>
            )}

            {budgetEditRunId === run.id && (
              <div className="mt-2.5 flex flex-wrap items-center gap-2 rounded-lg border border-[var(--line)] bg-[var(--surface-2)] px-2.5 py-2">
                <label className="flex items-center gap-1 text-[11px] text-[var(--ink-2)]">
                  Max Steps
                  <input
                    type="number"
                    min={1}
                    max={250}
                    value={budgetStepsInput}
                    onChange={(e) => setBudgetStepsInput(e.target.value)}
                    className="w-16 rounded border border-[var(--line)] bg-[var(--surface-1)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--ink-1)]"
                  />
                </label>
                <label className="flex items-center gap-1 text-[11px] text-[var(--ink-2)]">
                  Max Cost ($)
                  <input
                    type="number"
                    step="0.5"
                    min={0.1}
                    max={50}
                    value={budgetCostInput}
                    onChange={(e) => setBudgetCostInput(e.target.value)}
                    className="w-16 rounded border border-[var(--line)] bg-[var(--surface-1)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--ink-1)]"
                  />
                </label>
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => {
                    const maxSteps = Number(budgetStepsInput);
                    const maxCostUsd = Number(budgetCostInput);
                    setBudgetEditRunId(null);
                    void runAction(run.id, 'budget', 'PATCH', {
                      ...(Number.isFinite(maxSteps) ? { maxSteps } : {}),
                      ...(Number.isFinite(maxCostUsd) ? { maxCostUsd } : {}),
                    });
                  }}
                  className="rounded-md border border-[var(--line)] bg-[var(--surface-1)] px-2 py-0.5 text-[11px] font-medium text-[var(--ink-1)]"
                >
                  Save Budget
                </button>
              </div>
            )}

            {run.errorSummary && (
              <div className="mt-2 text-[11px] text-rose-600 dark:text-rose-400">
                {run.errorSummary}
              </div>
            )}

            {run.reportJson && run.reportJson.changedFiles.length > 0 && (
              <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-[var(--ink-2)]">
                <span>Deliverables:</span>
                {run.reportJson.changedFiles.slice(0, 6).map((filePath) => (
                  <button
                    key={filePath}
                    type="button"
                    onClick={() => onOpenFile?.(filePath)}
                    className="font-mono underline decoration-[var(--line)] underline-offset-2 hover:text-[var(--ink-1)]"
                  >
                    {filePath}
                  </button>
                ))}
              </div>
            )}
          </div>
        );
      })}

      {reportModalRun && reportModalRun.reportJson && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          role="dialog"
          aria-modal="true"
          aria-label="DeepWork Structured Report"
        >
          <div className="max-h-[85vh] w-full max-w-2xl overflow-y-auto rounded-xl border border-[var(--line)] bg-[var(--surface-1)] p-5 text-sm shadow-xl">
            <div className="flex items-start justify-between gap-3 border-b border-[var(--line)] pb-3">
              <div>
                <div className="text-[11px] font-medium text-[var(--ink-3)]">
                  DeepWork Report v{reportModalRun.reportVersion} · {reportModalRun.modelSnapshotJson.modelDisplayName}
                </div>
                <h3 className="mt-0.5 text-base font-semibold text-[var(--ink-1)]">
                  {reportModalRun.objective}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setReportModalRun(null)}
                className="rounded-md border border-[var(--line)] p-1 text-[var(--ink-2)] hover:bg-[var(--surface-2)]"
                aria-label="Close report"
              >
                <AppIcon name="chrome.close" size={14} />
              </button>
            </div>

            <div className="mt-4 space-y-4 text-xs text-[var(--ink-1)]">
              <div>
                <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-[var(--ink-3)]">
                  Executive Summary
                </div>
                <p className="whitespace-pre-wrap leading-relaxed">
                  {reportModalRun.reportJson.summary}
                </p>
              </div>

              {reportModalRun.reportJson.findings.length > 0 && (
                <div>
                  <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-[var(--ink-3)]">
                    Findings ({reportModalRun.reportJson.findings.length})
                  </div>
                  <div className="space-y-2">
                    {reportModalRun.reportJson.findings.map((f, idx) => (
                      <div
                        key={idx}
                        className="rounded-lg border border-[var(--line)] bg-[var(--surface-2)] p-2.5"
                      >
                        <div className="font-medium text-[var(--ink-1)]">
                          {idx + 1}. {f.title}
                        </div>
                        <div className="mt-1 whitespace-pre-wrap text-[var(--ink-2)]">
                          {f.detail}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {reportModalRun.reportJson.sources.length > 0 && (
                <div>
                  <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-[var(--ink-3)]">
                    Verified Sources ({reportModalRun.reportJson.sources.length})
                  </div>
                  <ul className="space-y-1 font-mono text-[11px]">
                    {reportModalRun.reportJson.sources.map((s, idx) => (
                      <li key={idx} className="truncate text-[var(--ink-2)]">
                        [{s.verificationStatus}] {s.title} — {s.urlOrPath}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {reportModalRun.reportJson.confidenceAssessment.knowledgeGaps.length > 0 && (
                <div>
                  <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-[var(--ink-3)]">
                    Knowledge Gaps & Confidence ({reportModalRun.reportJson.confidenceAssessment.level})
                  </div>
                  <ul className="list-disc space-y-0.5 pl-4 text-[var(--ink-2)]">
                    {reportModalRun.reportJson.confidenceAssessment.knowledgeGaps.map((g, idx) => (
                      <li key={idx}>{g}</li>
                    ))}
                  </ul>
                </div>
              )}

              {reportModalRun.reportJson.unresolvedErrors.length > 0 && (
                <div>
                  <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-rose-500">
                    Unresolved Errors
                  </div>
                  <ul className="list-disc space-y-0.5 pl-4 text-rose-600 dark:text-rose-400">
                    {reportModalRun.reportJson.unresolvedErrors.map((e, idx) => (
                      <li key={idx}>{e}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
