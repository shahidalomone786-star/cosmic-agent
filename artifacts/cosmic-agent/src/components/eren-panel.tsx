import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, ChevronDown, ChevronRight, Circle, Clock, ExternalLink, FileCode, RotateCcw, Square } from 'lucide-react';
import { DiffView, type DiffFile, type ToolCall } from './agent-ui-foundation';
import {
  NarrativeRun,
  renderInlineProse,
  type NarrativeItem,
  type NarrativeRunData,
} from './narrative-run';

export interface ErenUsageMetrics {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  durationMs: number;
  turnCount: number;
  toolCallCount: number;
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

export interface ErenEvent {
  id: number;
  sessionId: string;
  type:
    | 'session_started'
    | 'narration'
    | 'narration_chunk'
    | 'plan_updated'
    | 'tool_started'
    | 'tool_completed'
    | 'file_changed'
    | 'verification'
    | 'session_completed'
    | 'session_failed'
    | 'session_cancelled'
    | 'session_paused'
    | 'session_resumed'
    | 'undo_completed';
  turn?: number;
  text?: string;
  toolName?: string;
  toolCallId?: string;
  toolArgs?: Record<string, unknown>;
  summary?: string;
  status?: string;
  filePath?: string;
  operation?: 'created' | 'updated' | 'deleted';
  diff?: string;
  addedLines?: number;
  removedLines?: number;
  usage?: ErenUsageMetrics;
  timestamp: string;
}

export interface ErenTraceData {
  sessionId: string;
  projectId: string;
  userId?: string;
  conversationId?: string;
  turnOrder?: number;
  task: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'paused';
  createdAt: string;
  updatedAt?: string;
  completedAt?: string;
  pausedAt?: string;
  pauseReason?: string;
  summary?: string;
  error?: string;
  plan?: ErenPlan;
  narration: string[];
  changedFiles: ErenChangedFile[];
  usage: ErenUsageMetrics;
  undoAvailable: boolean;
  events: ErenEvent[];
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
  const candidate = args.path ?? args.filePath ?? args.target;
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
    return targetPath ? `Write ${targetPath}` : 'Write file';
  }
  if (name === 'edit_file') {
    return targetPath ? `Edit ${targetPath}` : 'Edit file';
  }
  if (name === 'delete_file') {
    return targetPath ? `Delete ${targetPath}` : 'Delete file';
  }
  if (name === 'list_files') {
    return targetPath ? `List ${targetPath}` : 'List workspace files';
  }
  if (name === 'search_code') {
    const query = typeof toolArgs?.query === 'string' ? toolArgs.query : '';
    return query ? `Search "${query}"` : 'Search code';
  }
  if (name === 'run_command') {
    const command = typeof toolArgs?.command === 'string' ? toolArgs.command : '';
    return command ? `Run ${command}` : 'Run verification command';
  }
  return toolName ?? 'Tool call';
}

function toDiffFile(
  filePath: string,
  operation?: 'created' | 'updated' | 'deleted',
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
    operation: op === 'created' ? 'create' : op === 'deleted' ? 'delete' : 'edit',
    diff: resolvedDiff || `--- a/${filePath}\n+++ b/${filePath}\n@@ -1 +1 @@\n+${op} ${filePath}`,
    addedLines: resolvedAdded,
    removedLines: resolvedRemoved,
  };
}

export interface BuildErenTranscriptOptions {
  revertedFileCount?: number | null;
  undoPending?: boolean;
  onUndo?: () => void;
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
            <ChevronDown size={13} className="eren-plan-chevron" aria-hidden="true" />
          </summary>
          <ul className="eren-plan-list" data-testid="list-eren-plan">
            {steps.map((step, sIdx) => {
              const isDone = step.status === 'completed';
              const inProgress = step.status === 'in_progress';
              return (
                <li key={sIdx} className={`eren-plan-item is-${step.status}`} data-testid={`plan-item-${sIdx}`}>
                  {isDone ? (
                    <CheckCircle2 size={13} className="eren-plan-icon is-completed" aria-hidden="true" />
                  ) : inProgress ? (
                    <Clock size={13} className="eren-plan-icon is-in-progress" aria-hidden="true" />
                  ) : (
                    <Circle size={13} className="eren-plan-icon is-pending" aria-hidden="true" />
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
                <RotateCcw size={12} aria-hidden="true" />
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

  for (const event of trace.events) {
    if (event.type === 'narration') {
      flushBatch();
      const text = (event.text ?? event.summary ?? '').trim();
      if (!text) continue;
      if (event.status === 'thinking') {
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

    if (event.type === 'tool_started') {
      const callId = event.toolCallId ?? `call-${event.id}`;
      const existing = pendingCalls.find((call) => call.id === callId);
      if (!existing) {
        pendingCalls.push({
          id: callId,
          tool: event.toolName ?? 'tool',
          label: formatErenToolLabel(event.toolName, event.toolArgs, event.filePath),
          status: 'running',
          args: event.toolArgs,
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
              call.tool === 'delete_file',
          );
      if (matchingCall) {
        matchingCall.diffFile = diffFile;
      } else {
        pendingCalls.push({
          id: event.toolCallId ?? `file-${event.id}`,
          tool: event.operation === 'deleted' ? 'delete_file' : 'edit_file',
          label: `${event.operation === 'created' ? 'Create' : event.operation === 'deleted' ? 'Delete' : 'Edit'} ${event.filePath}`,
          status: 'success',
          args: { path: event.filePath },
          diffFile,
          timestamp: event.timestamp,
        });
      }
      continue;
    }

    if (event.type === 'tool_completed') {
      const callId = event.toolCallId ?? `call-${event.id}`;
      const existing = pendingCalls.find((call) => call.id === callId);
      const nextStatus =
        event.status === 'failed' || event.status === 'error' ? 'failed' : 'success';
      const targetPath = getArgPath(event.toolArgs, event.filePath);
      const isWriteTool =
        event.toolName === 'write_file' ||
        event.toolName === 'edit_file' ||
        event.toolName === 'delete_file';
      const maybeChangedFile = targetPath ? changedFileByPath.get(targetPath) : undefined;

      if (existing) {
        existing.status = nextStatus;
        if (event.summary) {
          existing.summary = event.summary;
        }
        if (isWriteTool && targetPath && !existing.diffFile && nextStatus === 'success') {
          sawFileChangeInBatch = true;
          existing.diffFile = toDiffFile(
            targetPath,
            event.operation ?? maybeChangedFile?.operation,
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
                event.operation ?? maybeChangedFile?.operation,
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
          tool: event.toolName ?? 'tool',
          label: formatErenToolLabel(event.toolName, event.toolArgs, event.filePath),
          status: nextStatus,
          args: event.toolArgs,
          summary: event.summary,
          diffFile,
          timestamp: event.timestamp,
        });
      }
      continue;
    }
  }

  flushBatch();

  if (!checkpointInserted && (trace.changedFiles.length > 0 || effectiveRevertedCount !== null)) {
    checkpointInserted = true;
    items.push(renderCheckpointItem());
  }

  const finalSummary = (trace.summary ?? '').trim();
  if (finalSummary && !narrationTextsRendered.has(finalSummary)) {
    const paragraphs = finalSummary
      .split(/\n{2,}/)
      .map((block) => block.trim())
      .filter(Boolean);
    items.push({
      kind: 'custom',
      id: `eren-summary-prose-${trace.sessionId}`,
      content: (
        <div className="eren-final-prose" data-testid="prose-eren-final-summary">
          {paragraphs.map((paragraph, pIdx) => {
            const lines = paragraph.split('\n').map((l) => l.trim()).filter(Boolean);
            const isNumberedList = lines.length > 1 && lines.every((l) => /^\d+[.)]\s+/.test(l));
            if (isNumberedList) {
              return (
                <ol key={pIdx} className="eren-prose-list">
                  {lines.map((line, lIdx) => (
                    <li key={lIdx}>{renderInlineProse(line.replace(/^\d+[.)]\s+/, ''))}</li>
                  ))}
                </ol>
              );
            }
            return (
              <p key={pIdx} className="narrative-beat">
                {renderInlineProse(paragraph)}
              </p>
            );
          })}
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
    status: (trace.status === 'paused' ? 'waiting' : trace.status),
    items,
    stages: [],
    summary: undefined,
  };
}

export interface ErenTranscriptViewProps {
  trace: ErenTraceData;
  revertedFileCount?: number | null;
  undoPending?: boolean;
  stopPending?: boolean;
  resumePending?: boolean;
  onUndo?: () => void;
  onStop?: () => void;
  onResume?: () => void;
  onSteer?: (instruction: string) => void;
  onOpenPreview?: (files: ErenChangedFile[]) => void;
}

export function ErenTranscriptView({
  trace,
  revertedFileCount = null,
  undoPending = false,
  stopPending = false,
  resumePending = false,
  onUndo,
  onStop,
  onResume,
  onSteer,
  onOpenPreview,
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
  const rawToolLabel =
    latestEvent?.type === 'tool_started' && latestEvent.toolName
      ? formatErenToolLabel(latestEvent.toolName, latestEvent.toolArgs, latestEvent.filePath)
      : '';
  const runningLabel = rawToolLabel
    ? `${rawToolLabel
        .replace(/^Run\s+/i, 'Running ')
        .replace(/^Read\s+/i, 'Reading ')
        .replace(/^Edit\s+/i, 'Editing ')
        .replace(/^Write\s+/i, 'Writing ')
        .replace(/^Delete\s+/i, 'Deleting ')
        .replace(/^List\s+/i, 'Listing ')
        .replace(/^Search\s+/i, 'Searching ')}…`
    : latestEvent?.type === 'verification' && latestEvent.summary
      ? latestEvent.summary
      : 'Working on workspace files…';

  const durationMs =
    trace.usage.durationMs > 0
      ? trace.usage.durationMs
      : trace.completedAt && trace.createdAt
        ? Math.max(1000, Date.parse(trace.completedAt) - Date.parse(trace.createdAt))
        : 1000;

  const isPaused = trace.status === 'paused';
  const [showDiffs, setShowDiffs] = useState(false);

  const diffFiles: DiffFile[] = useMemo(() => {
    return trace.changedFiles.map((cf) => toDiffFile(cf.path, cf.operation, cf.diff, cf.addedLines, cf.removedLines, cf));
  }, [trace.changedFiles]);

  const totalAdded = diffFiles.reduce((sum, f) => sum + (f.addedLines ?? 0), 0);
  const totalRemoved = diffFiles.reduce((sum, f) => sum + (f.removedLines ?? 0), 0);

  const hasPreviewableChanges =
    trace.changedFiles.length > 0 && revertedFileCount === null;

  const footerNode = (
    <div className="eren-transcript-footer">
      terminalMode === "shell" && (
        <div className="eren-terminal-banner" data-testid="terminal-mode-banner" style={{display: "block", background: "var(--color-rose-500, #f43f5e)", color: "white", padding: "8px 12px", marginBottom: "12px", fontSize: "12px", fontWeight: "500", borderRadius: "4px"}}>
          <span>Terminal: shell (trusted instance)</span>
        </div>
      ) :
        <div className="eren-paused-banner" data-testid="status-eren-paused">
          <span className="eren-paused-label">
            <span>Paused: AI provider rate limit</span>
          </span>
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
            {onResume && (
              <button
                type="button"
                className="eren-resume-button"
                onClick={onResume}
                disabled={resumePending}
                data-testid="button-eren-resume"
              >
                <span>{resumePending ? 'Resuming…' : 'Resume'}</span>
              </button>
            )}
            {hasPreviewableChanges && onOpenPreview && (
              <button
                type="button"
                className="eren-open-preview-button"
                onClick={() => onOpenPreview(trace.changedFiles)}
                data-testid="button-eren-open-preview"
              >
                <ExternalLink size={12} aria-hidden="true" />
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
              <span className="eren-running-pulse" aria-hidden="true" />
              <span>{runningLabel}</span>
            </span>
            {onStop && (
              <button
                type="button"
                className="eren-stop-button"
                onClick={onStop}
                disabled={stopPending}
                data-testid="button-eren-stop"
              >
                <Square size={11} aria-hidden="true" />
                <span>{stopPending ? 'Stopping…' : 'Stop'}</span>
              </button>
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
                style={{ flex: 1, padding: '6px 12px', borderRadius: '6px', background: 'rgba(255,255,255,0.05)', border: '1px solid rgba(255,255,255,0.1)', color: '#fff' }}
                data-testid="input-eren-steer"
              />
              <button
                type="submit"
                className="eren-steer-submit"
                style={{ padding: '6px 12px', borderRadius: '6px', background: '#3b82f6', color: '#fff', border: 'none', cursor: 'pointer' }}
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
                <ChevronRight size={13} className="eren-worked-chevron" aria-hidden="true" />
              </summary>
              <div className="eren-worked-details" data-testid="panel-eren-worked-details">
                <span>Input: {trace.usage.inputTokens.toLocaleString()} tokens</span>
                <span>Output: {trace.usage.outputTokens.toLocaleString()} tokens</span>
                <span>Total: {trace.usage.totalTokens.toLocaleString()} tokens</span>
                <span>Turns: {trace.usage.turnCount}</span>
                <span>Tool calls: {trace.usage.toolCallCount}</span>
                <span>Files changed: {trace.changedFiles.length}</span>
              </div>
            </details>
            {hasPreviewableChanges && onOpenPreview && (
              <button
                type="button"
                className="eren-open-preview-button"
                onClick={() => onOpenPreview(trace.changedFiles)}
                data-testid="button-eren-open-preview"
              >
                <ExternalLink size={12} aria-hidden="true" />
                <span>Open preview</span>
              </button>
            )}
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
                <ChevronRight
                  size={12}
                  style={{
                    transform: showDiffs ? 'rotate(90deg)' : 'none',
                    transition: 'transform 0.15s ease',
                  }}
                  aria-hidden="true"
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
        </div>
      )}
    </div>
  );

  return <NarrativeRun run={runData} afterTranscript={footerNode} />;
}

export interface ErenPanelProps {
  sessionId: string | null;
  projectId?: string | null;
  activeTask?: string | null;
  authToken?: string | null;
  apiBase?: string;
  onStop?: () => void;
  onOpenPreview?: (files: ErenChangedFile[]) => void;
  onStatusChange?: (status: ErenTraceData['status']) => void;
}

export function ErenPanel({
  sessionId,
  projectId,
  activeTask,
  authToken,
  apiBase = '',
  onStop,
  onOpenPreview,
  onStatusChange,
}: ErenPanelProps) {
  const [trace, setTrace] = useState<ErenTraceData | null>(null);
  const [revertedFileCount, setRevertedFileCount] = useState<number | null>(null);
  const [undoPending, setUndoPending] = useState(false);
  const [stopPending, setStopPending] = useState(false);
  const [resumePending, setResumePending] = useState(false);
  const lastEventIdRef = useRef<number>(0);
  // Dedup keyed by (sessionId, seq) so an event is rendered exactly once even
  // when fetched via trace, streamed via SSE, or replayed after an SSE
  // reconnect (Last-Event-ID).
  const seenErenEventKeys = useRef<Set<string>>(new Set());
  // Whether the server is running EREN_TERMINAL_MODE=shell; shown as a banner.
  const [terminalMode, setTerminalMode] = useState<'shell' | 'checks' | null>(null);
  const onStatusChangeRef = useRef(onStatusChange);
  onStatusChangeRef.current = onStatusChange;

  const fetchTrace = useCallback(
    async (sid: string) => {
      const response = await fetch(`${apiBase}/api/eren/sessions/${encodeURIComponent(sid)}/trace`, {
        headers: authToken ? { Authorization: `Bearer ${authToken}` } : {},
        credentials: 'include',
      });
      if (!response.ok) return null;
      const data = (await response.json()) as ErenTraceData;
      if (Array.isArray(data.events) && data.events.length > 0) {
        lastEventIdRef.current = Math.max(
          lastEventIdRef.current,
          ...data.events.map((ev) => ev.id ?? 0),
        );
      }
      setTrace(data);
      onStatusChangeRef.current?.(data.status);
      return data;
    },
    [apiBase, authToken],
  );

  useEffect(() => {
    setRevertedFileCount(null);
    setUndoPending(false);
    setStopPending(false);
    lastEventIdRef.current = 0;
    seenErenEventKeys.current.clear();

    // Fetch terminal mode status from the server
    void (async () => {
      try {
        const response = await fetch(
          `${apiBase}/api/eren/terminal/mode`,
          {
            headers: authToken ? { Authorization: `Bearer ${authToken}` } : {},
            credentials: "include",
          },
        );
        if (response.ok) {
          const data = (await response.json()) as { mode?: string; shell?: boolean };
          setTerminalMode((data.shell === true || data.mode === "shell")
            ? "shell"
            : "checks");
        }
      } catch {
        // ignore: terminal endpoint may not exist
      }
    })();

    if (!sessionId) {
      setTrace(null);
      return;
    }

    let cancelled = false;
    let pollTimer: number | null = null;
    let sseAbort: AbortController | null = null;

    const mergeIncomingEvent = (incoming: ErenEvent) => {
      if (incoming.id > lastEventIdRef.current) {
        lastEventIdRef.current = incoming.id;
      }
      setTrace((prev) => {
        const base: ErenTraceData = prev ?? {
          sessionId,
          projectId: projectId ?? '',
          task: activeTask ?? 'Working on request…',
          status: 'running',
          createdAt: incoming.timestamp || new Date().toISOString(),
          narration: [],
          changedFiles: [],
          usage: {
            inputTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
            durationMs: 0,
            turnCount: 0,
            toolCallCount: 0,
          },
          undoAvailable: false,
          events: [],
        };

        const incomingDedupeKey = `${incoming.sessionId}:${incoming.sequence ?? incoming.id ?? 0}`;
        if (base.events.some((ev) => `${ev.sessionId}:${ev.sequence ?? ev.id ?? 0}` === incomingDedupeKey)) {
          return base;
        }

        const nextEvents = [...base.events, incoming].sort((a, b) => a.id - b.id);
        let nextStatus = base.status;
        let nextSummary = base.summary;
        let nextError = base.error;
        let nextUsage = incoming.usage ?? base.usage;
        let nextUndoAvailable = base.undoAvailable;
        const nextChangedFiles = [...base.changedFiles];

        if (incoming.type === 'file_changed' && incoming.filePath) {
          nextUndoAvailable = true;
          const existingIdx = nextChangedFiles.findIndex((f) => f.path === incoming.filePath);
          const entry: ErenChangedFile = {
            path: incoming.filePath,
            operation: incoming.operation ?? 'updated',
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
        } else if (incoming.type === 'session_completed') {
          nextStatus = 'completed';
          if (incoming.summary) nextSummary = incoming.summary;
          if (incoming.usage) nextUsage = incoming.usage;
        } else if (incoming.type === 'session_failed') {
          nextStatus = 'failed';
          if (incoming.summary) nextError = incoming.summary;
          if (incoming.usage) nextUsage = incoming.usage;
        } else if (incoming.type === 'session_cancelled') {
          nextStatus = 'cancelled';
          if (incoming.usage) nextUsage = incoming.usage;
        } else if (incoming.type === 'session_paused') {
          nextStatus = 'paused';
        } else if (incoming.type === 'session_resumed') {
          nextStatus = 'running';
        } else if (incoming.type === 'undo_completed') {
          nextUndoAvailable = false;
        }

        onStatusChangeRef.current?.(nextStatus);
        return {
          ...base,
          status: nextStatus,
          summary: nextSummary,
          error: nextError,
          usage: nextUsage,
          undoAvailable: nextUndoAvailable,
          changedFiles: nextChangedFiles,
          events: nextEvents,
        };
      });
    };

    const connectSse = async () => {
      try {
        sseAbort = new AbortController();
        const headers: Record<string, string> = {
          Accept: 'text/event-stream',
        };
        if (authToken) {
          headers.Authorization = `Bearer ${authToken}`;
        }
        if (lastEventIdRef.current > 0) {
          headers['Last-Event-ID'] = String(lastEventIdRef.current);
        }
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
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split('\n\n');
          buffer = frames.pop() ?? '';
          for (const frame of frames) {
            const dataLine = frame
              .split('\n')
              .find((line) => line.startsWith('data:'));
            if (!dataLine) continue;
            try {
              const parsed = JSON.parse(dataLine.slice(5).trim()) as ErenEvent;
              if (parsed && typeof parsed.id === 'number') {
                mergeIncomingEvent(parsed);
              }
            } catch {
              // ignore non-JSON frames
            }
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
      if (!initial || initial.status === 'running') {
        void connectSse();
        pollTimer = window.setInterval(async () => {
          const latest = await fetchTrace(sessionId);
          if (latest && latest.status !== 'running' && pollTimer !== null) {
            window.clearInterval(pollTimer);
            pollTimer = null;
          }
        }, 1200);
      }
    })();

    return () => {
      cancelled = true;
      if (pollTimer !== null) window.clearInterval(pollTimer);
      sseAbort?.abort();
    };
  }, [sessionId, projectId, activeTask, apiBase, authToken, fetchTrace]);

  const handleUndo = useCallback(async () => {
    if (!sessionId || undoPending) return;
    setUndoPending(true);
    try {
      const response = await fetch(
        `${apiBase}/api/eren/sessions/${encodeURIComponent(sessionId)}/undo`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
          },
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

  const handleStop = useCallback(async () => {
    if (!sessionId || stopPending) return;
    setStopPending(true);
    try {
      await fetch(`${apiBase}/api/eren/sessions/${encodeURIComponent(sessionId)}/cancel`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
        },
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
        headers: {
          'Content-Type': 'application/json',
          ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
        },
        credentials: 'include',
      });
      await fetchTrace(sessionId);
    } finally {
      setResumePending(false);
    }
  }, [sessionId, resumePending, apiBase, authToken, fetchTrace]);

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
    <ErenTranscriptView
      trace={effectiveTrace}
      revertedFileCount={revertedFileCount}
      undoPending={undoPending}
      stopPending={stopPending}
      resumePending={resumePending}
      onUndo={handleUndo}
      onStop={handleStop}
      onResume={handleResume}
      onOpenPreview={onOpenPreview}
    />
  );
}

export interface ErenMultiTurnThreadProps {
  conversationId: string;
  projectId?: string | null;
  authToken?: string | null;
  apiBase?: string;
  activeSessionId?: string | null;
  optimisticTurn?: { task: string; timestamp?: string } | null;
  onOpenPreview?: (files: ErenChangedFile[]) => void;
  onStatusChange?: (status: ErenTraceData['status']) => void;
}

export function ErenMultiTurnThread({
  conversationId,
  projectId,
  authToken,
  apiBase = '',
  activeSessionId,
  optimisticTurn,
  onOpenPreview,
  onStatusChange,
}: ErenMultiTurnThreadProps) {
  const [turns, setTurns] = useState<ErenTraceData[]>([]);
  const [revertedCounts, setRevertedCounts] = useState<Record<string, number>>({});
  const [undoingIds, setUndoingIds] = useState<Record<string, boolean>>({});
  const [resumingIds, setResumingIds] = useState<Record<string, boolean>>({});
  const [stoppingIds, setStoppingIds] = useState<Record<string, boolean>>({});
  const onStatusChangeRef = useRef(onStatusChange);
  onStatusChangeRef.current = onStatusChange;

  const loadConversation = useCallback(async () => {
    if (!conversationId) return;
    try {
      const response = await fetch(
        `${apiBase}/api/eren/conversations/${encodeURIComponent(conversationId)}${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`,
        {
          headers: authToken ? { Authorization: `Bearer ${authToken}` } : {},
          credentials: 'include',
        },
      );
      if (!response.ok) return;
      const data = (await response.json()) as { turns?: ErenTraceData[]; runs?: ErenTraceData[] };
      const rawTurns = data.turns || data.runs || [];
      const normalizedTurns = rawTurns.map((turn) => ({
        ...turn,
        narration: turn.narration || [],
        changedFiles: turn.changedFiles || [],
        events: turn.events || [],
        usage: turn.usage || {
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          durationMs: 0,
          turnCount: 0,
          toolCallCount: 0,
        },
        undoAvailable: typeof turn.undoAvailable === 'boolean' ? turn.undoAvailable : (turn.changedFiles?.length ?? 0) > 0,
      }));
      setTurns(normalizedTurns);
      if (normalizedTurns.length > 0) {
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
    setUndoingIds((prev) => ({ ...prev, [sid]: true }));
    try {
      const res = await fetch(`${apiBase}/api/eren/sessions/${encodeURIComponent(sid)}/undo`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
        },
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

  const handleStop = async (sid: string) => {
    setStoppingIds((prev) => ({ ...prev, [sid]: true }));
    try {
      await fetch(`${apiBase}/api/eren/sessions/${encodeURIComponent(sid)}/cancel`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
        },
        credentials: 'include',
      });
      await loadConversation();
    } finally {
      setStoppingIds((prev) => ({ ...prev, [sid]: false }));
    }
  };

  const handleResume = async (sid: string) => {
    setResumingIds((prev) => ({ ...prev, [sid]: true }));
    try {
      await fetch(`${apiBase}/api/eren/sessions/${encodeURIComponent(sid)}/resume`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
        },
        credentials: 'include',
      });
      await loadConversation();
    } finally {
      setResumingIds((prev) => ({ ...prev, [sid]: false }));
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

  const handleOpenPreviewAll = useCallback(() => {
    if (onOpenPreview) {
      onOpenPreview(allChangedFiles);
    }
  }, [allChangedFiles, onOpenPreview]);

  return (
    <div className="eren-thread-container" data-testid="container-eren-thread">
      {turns.map((turn, index) => {
        const isActive = turn.sessionId === activeSessionId;
        return (
          <div key={turn.sessionId || `turn-${index}`} className="eren-turn-section">
            {isActive ? (
              <ErenPanel
                sessionId={turn.sessionId}
                projectId={projectId}
                activeTask={turn.task}
                authToken={authToken}
                apiBase={apiBase}
                onOpenPreview={handleOpenPreviewAll}
                onStatusChange={onStatusChange}
              />
            ) : (
              <ErenTranscriptView
                trace={turn}
                revertedFileCount={revertedCounts[turn.sessionId] ?? null}
                undoPending={Boolean(undoingIds[turn.sessionId])}
                stopPending={Boolean(stoppingIds[turn.sessionId])}
                resumePending={Boolean(resumingIds[turn.sessionId])}
                onUndo={() => void handleUndo(turn.sessionId)}
                onStop={() => void handleStop(turn.sessionId)}
                onResume={() => void handleResume(turn.sessionId)}
                onOpenPreview={handleOpenPreviewAll}
              />
            )}
          </div>
        );
      })}

      {optimisticTurn && (!activeSessionId || !turns.some((t) => t.sessionId === activeSessionId)) && (
        <div className="eren-turn-section">
          <ErenPanel
            sessionId={activeSessionId || null}
            projectId={projectId}
            activeTask={optimisticTurn.task}
            authToken={authToken}
            apiBase={apiBase}
            onOpenPreview={handleOpenPreviewAll}
            onStatusChange={onStatusChange}
          />
        </div>
      )}
    </div>
  );
}
