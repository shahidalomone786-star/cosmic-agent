import React, { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Activity,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  Clock3,
  Code2,
  Copy,
  FileCode2,
  GitCompareArrows,
  LoaderCircle,
  LockKeyhole,
  OctagonAlert,
  ShieldCheck,
  Sparkles,
  Terminal,
  Wrench,
  X,
} from 'lucide-react';
import { EditorState } from '@codemirror/state';
import { defaultHighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { Decoration, EditorView, lineNumbers } from '@codemirror/view';
import { editorTheme, languageForPath } from './file-code-editor';

export type AgentUiStatus = 'pending' | 'running' | 'success' | 'failed' | 'cancelled';
export type ToolCall = {
  id: string;
  tool: string;
  label?: string;
  status: AgentUiStatus;
  summary?: string;
  args?: unknown;
  result?: string;
  error?: string;
  durationMs?: number;
  timestamp?: string;
  diffFile?: DiffFile;
};

export type ToolCallGroup = ToolCall & {
  count: number;
  callIds: string[];
  equivalentCalls: ToolCall[];
};

export type ReasoningBlockProps = {
  title?: string;
  summary: string;
  content: string;
  status?: 'working' | 'complete' | 'failed';
  defaultCollapsed?: boolean;
  stepCount?: number;
};

export type DiffFile = {
  path: string;
  language?: string;
  operation?: 'create' | 'edit' | 'delete' | 'rename' | 'directory_create';
  originalCode?: string;
  proposedCode?: string;
  diff: string;
  addedLines?: number;
  removedLines?: number;
  explanation?: string;
};

export type ApprovalState = 'pending' | 'approved' | 'rejected' | 'expired';

export type Stage = {
  id: string;
  label: string;
  status: 'pending' | 'active' | 'complete' | 'failed' | 'blocked';
  detail?: string;
  meta?: string;
};

export type RunSummaryMetric = {
  label: string;
  value: string | number;
  detail?: string;
};

export type RunSummaryProps = {
  title: string;
  summary: string;
  status: 'running' | 'completed' | 'failed' | 'waiting' | 'cancelled';
  metrics?: RunSummaryMetric[];
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    estimatedCostUsd?: number;
  };
  onRetry?: () => void;
};

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    return Object.keys(value as Record<string, unknown>)
      .sort()
      .reduce<Record<string, unknown>>((result, key) => {
        result[key] = stableValue((value as Record<string, unknown>)[key]);
        return result;
      }, {});
  }
  return value;
}

export function normalizeToolCallKey(tool: string, args?: unknown): string {
  return `${tool.trim().toLowerCase()}::${JSON.stringify(stableValue(args ?? null))}`;
}

export function groupEquivalentToolCalls(calls: ToolCall[]): ToolCallGroup[] {
  const groups = new Map<string, ToolCallGroup>();
  calls.forEach((call) => {
    const key = normalizeToolCallKey(call.tool, call.args);
    const existing = groups.get(key);
    if (existing) {
      existing.count += 1;
      existing.callIds.push(call.id);
      existing.equivalentCalls.push(call);
      if (call.status === 'failed' || (call.status === 'running' && existing.status === 'success')) existing.status = call.status;
      if (call.diffFile) existing.diffFile = call.diffFile;
      return;
    }
    groups.set(key, { ...call, count: 1, callIds: [call.id], equivalentCalls: [call] });
  });
  return [...groups.values()];
}

export function groupConsecutiveToolCalls(calls: ToolCall[]): ToolCallGroup[] {
  const groups: ToolCallGroup[] = [];
  for (const call of calls) {
    const key = call.args !== undefined
      ? normalizeToolCallKey(call.tool, call.args)
      : normalizeToolCallKey(call.tool, { label: call.label ?? '', summary: call.summary ?? '' });
    const prev = groups[groups.length - 1];
    const prevKey = prev
      ? (prev.args !== undefined
          ? normalizeToolCallKey(prev.tool, prev.args)
          : normalizeToolCallKey(prev.tool, { label: prev.label ?? '', summary: prev.summary ?? '' }))
      : null;
    if (prev && prevKey === key) {
      prev.count += 1;
      prev.callIds.push(call.id);
      prev.equivalentCalls.push(call);
      if (call.status === 'failed' || (call.status === 'running' && prev.status === 'success')) {
        prev.status = call.status;
      }
      if (call.diffFile) {
        prev.diffFile = call.diffFile;
      }
    } else {
      groups.push({
        ...call,
        count: 1,
        callIds: [call.id],
        equivalentCalls: [call],
      });
    }
  }
  return groups;
}

function statusLabel(status: AgentUiStatus | Stage['status'] | RunSummaryProps['status']): string {
  return status === 'success' || status === 'complete' || status === 'completed' ? 'Complete'
    : status === 'failed' ? 'Failed'
      : status === 'cancelled' ? 'Cancelled'
        : status === 'running' || status === 'active' ? 'In progress'
          : status === 'waiting' ? 'Waiting' : status === 'blocked' ? 'Blocked' : 'Pending';
}

function StatusIcon({ status }: { status: AgentUiStatus | Stage['status'] | RunSummaryProps['status'] }) {
  if (status === 'success' || status === 'complete' || status === 'completed') return <CircleCheck size={14} aria-hidden="true" />;
  if (status === 'failed' || status === 'cancelled' || status === 'blocked') return <CircleAlert size={14} aria-hidden="true" />;
  if (status === 'running' || status === 'active') return <LoaderCircle size={14} className="agent-ui-spin" aria-hidden="true" />;
  return <Clock3 size={14} aria-hidden="true" />;
}

function formatJson(value: unknown): string {
  if (value === undefined) return '';
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

function toolIconFor(tool: string, size = 14): ReactNode {
  const normalized = tool.toLowerCase();
  if (normalized.includes('read') || normalized.includes('file') || normalized.includes('search')) return <FileCode2 size={size} aria-hidden="true" />;
  if (normalized.includes('diff') || normalized.includes('change') || normalized.includes('patch')) return <GitCompareArrows size={size} aria-hidden="true" />;
  if (normalized.includes('run') || normalized.includes('command') || normalized.includes('shell') || normalized.includes('terminal')) return <Terminal size={size} aria-hidden="true" />;
  if (normalized.includes('approve') || normalized.includes('permission') || normalized.includes('write')) return <ShieldCheck size={size} aria-hidden="true" />;
  if (normalized.includes('plan') || normalized.includes('stage') || normalized.includes('task')) return <Activity size={size} aria-hidden="true" />;
  return <Wrench size={size} aria-hidden="true" />;
}

export function ToolGlyph({ tool, size = 17 }: { tool: string; size?: number }) {
  return toolIconFor(tool, size);
}

export function ToolCallCard({ call, defaultExpanded = false, icon }: { call: ToolCall | ToolCallGroup; defaultExpanded?: boolean; icon?: ReactNode }) {
  const [open, setOpen] = useState(defaultExpanded);
  const grouped = 'count' in call ? call : { ...call, count: 1, callIds: [call.id], equivalentCalls: [call] };
  const detail = grouped.error ?? grouped.result ?? formatJson(grouped.args);
  return <article className={`agent-ui-tool-card ${grouped.status}`} data-testid={`card-tool-call-${grouped.id}`}>
    <button
      type="button"
      className="agent-ui-card-trigger"
      aria-expanded={open}
      aria-controls={`tool-call-details-${grouped.id}`}
      data-testid={`button-tool-call-${grouped.id}`}
      onClick={() => setOpen((value) => !value)}
    >
       <span className="agent-ui-tool-icon-stack" aria-hidden="true">
         {grouped.equivalentCalls.slice(0, 3).map((equivalent, index) => <span key={`${equivalent.id}-${index}`} className="agent-ui-tool-icon">{icon ?? toolIconFor(equivalent.tool)}</span>)}
       </span>
        <span className="agent-ui-tool-line"><strong>{grouped.label ?? grouped.tool}</strong>{grouped.summary && <span>{grouped.summary}</span>}</span>
       <span className="agent-ui-card-meta">{grouped.count > 1 && <span className="agent-ui-muted">{grouped.count} calls</span>}<span className="agent-ui-tool-status">{statusLabel(grouped.status)}</span><ChevronDown size={15} className={open ? 'agent-ui-chevron open' : 'agent-ui-chevron'} aria-hidden="true" /></span>
    </button>
    {open && <div className="agent-ui-card-details" id={`tool-call-details-${grouped.id}`} data-testid={`details-tool-call-${grouped.id}`}>
        <p className="agent-ui-detail-meta">Tool <code>{grouped.tool}</code> · Call <code>{grouped.callIds.join(', ')}</code>{grouped.durationMs !== undefined && <> · {grouped.durationMs} ms</>}</p>
      {detail && <pre className={grouped.error ? 'agent-ui-output error' : 'agent-ui-output'}>{detail}</pre>}
    </div>}
  </article>;
}

export function ReasoningBlock({ title = 'Thinking', summary, content, status = 'complete', defaultCollapsed = true }: ReasoningBlockProps) {
  return <details className={`agent-ui-reasoning-block ${status}`} open={!defaultCollapsed} data-testid="block-reasoning">
    <summary className="agent-ui-reasoning-summary" data-testid="button-reasoning-toggle">
      <span className="agent-ui-card-icon"><Brain size={15} aria-hidden="true" /></span>
      <strong>{title}</strong>
      <ChevronRight size={15} className="agent-ui-chevron" aria-hidden="true" />
    </summary>
    <div className="agent-ui-reasoning-body">
      {summary && <p>{summary}</p>}
      {content && <p>{content}</p>}
    </div>
  </details>;
}

function diffLineKind(line: string): 'added' | 'removed' | 'hunk' | 'context' {
  if (line.startsWith('+') && !line.startsWith('+++')) return 'added';
  if (line.startsWith('-') && !line.startsWith('---')) return 'removed';
  if (line.startsWith('@@')) return 'hunk';
  return 'context';
}

function DiffCodeMirror({ file }: { file: DiffFile }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const diffText = file.diff || file.proposedCode || file.originalCode || 'No diff returned.';
  useEffect(() => {
    if (!containerRef.current) return;
    const diffLines = diffText.split('\n');
    const lineDecorations = Decoration.set(diffLines.map((line, index) => Decoration.line({ attributes: { class: `agent-ui-diff-code-line ${diffLineKind(line)}` } }).range(index === 0 ? 0 : diffLines.slice(0, index).join('\n').length + index)));
    const view = new EditorView({
      state: EditorState.create({
        doc: diffText,
        extensions: [
          lineNumbers(),
          EditorState.readOnly.of(true),
          EditorView.editable.of(false),
          EditorView.lineWrapping,
          syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
          languageForPath(file.path) ?? [],
          EditorView.decorations.of(lineDecorations),
          editorTheme,
          EditorView.theme({
            '&': { minHeight: '270px', maxHeight: '520px' },
            '.cm-scroller': { minHeight: '270px', maxHeight: '520px' },
            '.cm-content': { minHeight: '270px' },
            '.cm-line': { paddingLeft: '8px', paddingRight: '12px' },
          }),
        ],
      }),
      parent: containerRef.current,
    });
    return () => view.destroy();
  }, [diffText, file.path]);
  return <div ref={containerRef} className="agent-ui-diff-code" data-testid={`code-diff-${file.path}`} aria-label={`Line-level diff for ${file.path}`} />;
}

export function DiffView({ files, selectedPath, onSelect, scope = 'Current run' }: { files: DiffFile[]; selectedPath?: string; onSelect?: (path: string) => void; scope?: string }) {
  const [internalPath, setInternalPath] = useState(selectedPath ?? files[0]?.path ?? '');
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const activePath = selectedPath ?? internalPath;
  const activeFile = files.find((file) => file.path === activePath) ?? files[0];
  if (!activeFile) return <div className="agent-ui-empty" data-testid="empty-diff-view">No file changes to review.</div>;
  const chooseFile = (path: string) => { setInternalPath(path); onSelect?.(path); };
  const copyDiff = async () => {
    try {
      await navigator.clipboard.writeText(activeFile.diff || activeFile.proposedCode || activeFile.originalCode || 'No diff returned.');
      setCopyState('copied');
      window.setTimeout(() => setCopyState('idle'), 1600);
    } catch {
      setCopyState('failed');
    }
  };
  return <section className="agent-ui-card agent-ui-diff-view" aria-label="File diff review" data-testid="view-diff">
     <div className="agent-ui-section-heading"><div><span className="agent-ui-eyebrow"><GitCompareArrows size={12} /> File changes</span><strong>Line-level diff</strong></div><span className="agent-ui-diff-scope"><span>{scope}</span><strong>{files.length} {files.length === 1 ? 'file' : 'files'}</strong></span></div>
    <div className="agent-ui-diff-layout">
       <nav className="agent-ui-file-list" aria-label="Changed files">{files.map((file) => <button type="button" key={file.path} className={file.path === activeFile.path ? 'selected' : ''} onClick={() => chooseFile(file.path)} data-testid={`button-diff-file-${file.path}`}><FileCode2 size={14} aria-hidden="true" /><span><strong>{file.path}</strong><small><em className={`agent-ui-operation ${file.operation ?? 'edit'}`}>{file.operation ?? 'edit'}</em><b>+{file.addedLines ?? 0}</b><i>−{file.removedLines ?? 0}</i></small></span>{file.path === activeFile.path && <ChevronRight size={14} aria-hidden="true" />}</button>)}</nav>
      <div className="agent-ui-diff-main">
        <div className="agent-ui-diff-toolbar">
          <span><Code2 size={13} /> {activeFile.language ?? activeFile.path.split('.').pop() ?? 'text'}</span>
          <span className="agent-ui-diff-stats"><b>+{activeFile.addedLines ?? 0}</b><i>−{activeFile.removedLines ?? 0}</i></span>
          <button type="button" className="agent-ui-copy-button" onClick={() => void copyDiff()} aria-label={copyState === 'failed' ? 'Copy diff failed' : copyState === 'copied' ? 'Diff copied' : 'Copy diff'} title={copyState === 'failed' ? 'Clipboard unavailable' : copyState === 'copied' ? 'Copied' : 'Copy diff'}>
            {copyState === 'copied' ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
            <span>{copyState === 'copied' ? 'Copied' : copyState === 'failed' ? 'Copy failed' : 'Copy'}</span>
          </button>
        </div>
        {activeFile.explanation && <p className="agent-ui-diff-explanation">{activeFile.explanation}</p>}
        <DiffCodeMirror file={activeFile} />
      </div>
    </div>
  </section>;
}

export function ApprovalCard({
  title,
  description,
  state = 'pending',
  risk = 'MEDIUM',
  files = [],
  onApprove,
  onReject,
  approveLabel = 'Approve changes',
  rejectLabel = 'Reject',
}: {
  title: string;
  description: string;
  state?: ApprovalState;
  risk?: 'LOW' | 'MEDIUM' | 'HIGH';
  files?: DiffFile[];
  onApprove?: () => void;
  onReject?: () => void;
  approveLabel?: string;
  rejectLabel?: string;
}) {
  const [showDiff, setShowDiff] = useState(false);
  const actionable = state === 'pending';
  return <section className={`agent-ui-card agent-ui-approval-card ${state}`} aria-label="Approval request" data-testid="card-approval">
    <div className="agent-ui-approval-heading"><span className="agent-ui-card-icon"><LockKeyhole size={14} aria-hidden="true" /></span><div><span className="agent-ui-eyebrow"><ShieldCheck size={12} /> Approval boundary</span><h3>{title}</h3><p>{description}</p></div><span className="agent-ui-risk-label">{risk.toLowerCase()} risk</span></div>
     {files.length > 0 && <div className="agent-ui-approval-files"><button type="button" className="agent-ui-disclosure-button" onClick={() => setShowDiff((value) => !value)} aria-expanded={showDiff} data-testid="button-approval-diff"><ChevronDown size={14} className={showDiff ? 'agent-ui-chevron open' : 'agent-ui-chevron'} />{showDiff ? 'Hide diff' : 'Review'} {files.length} changed {files.length === 1 ? 'file' : 'files'}</button>{showDiff && <DiffView files={files} scope="Approval request" />}</div>}
    <div className="agent-ui-approval-footer"><span className="agent-ui-muted">{state === 'pending' ? 'Nothing is written until you approve.' : `Request ${state === 'approved' ? 'Complete' : state === 'rejected' ? 'Rejected' : 'Expired'}`}</span>{actionable && <div className="agent-ui-action-row"><button type="button" className="agent-ui-secondary-button" onClick={onReject} data-testid="button-approval-reject"><X size={14} />{rejectLabel}</button><button type="button" className="agent-ui-primary-button" onClick={onApprove} data-testid="button-approval-approve"><Check size={14} />{approveLabel}</button></div>}</div>
  </section>;
}

export function StageLedger({ stages, title = 'Execution stages' }: { stages: Stage[]; title?: string }) {
  const sentenceForStage = (stage: Stage) => {
    const action = stage.status === 'complete' ? 'finished'
      : stage.status === 'active' ? 'is in progress'
        : stage.status === 'failed' ? 'stopped'
          : stage.status === 'blocked' ? 'is waiting'
            : 'has not started';
    return `${stage.label} ${action}${stage.detail ? ` — ${stage.detail}` : ''}.`;
  };
  return <section className="agent-ui-stage-ledger" aria-label={title} data-testid="ledger-stages">
    <ol className="agent-ui-stage-list">{stages.map((stage) => <li key={stage.id} className={`agent-ui-stage-row ${stage.status}`} data-testid={`row-stage-${stage.id}`}>{sentenceForStage(stage)}</li>)}</ol>
  </section>;
}

export function RunSummary({ title, summary, status, onRetry }: RunSummaryProps) {
  return <section className={`agent-ui-run-summary ${status}`} aria-label={title} data-testid="summary-run">
    <p>{summary}{status === 'failed' && onRetry && <> <button type="button" className="agent-ui-retry-button" onClick={onRetry} data-testid="button-run-retry">Retry run</button></>}</p>
  </section>;
}

export const agentUiFoundationMockData = {
  toolCalls: [
    { id: 'tool-1', tool: 'read_file', label: 'Read source file', status: 'success' as const, summary: 'Loaded the selected file into bounded context.', args: { path: 'src/App.tsx', startLine: 1, endLine: 80 }, durationMs: 122 },
    { id: 'tool-2', tool: 'read_file', label: 'Read source file', status: 'success' as const, summary: 'Loaded the selected file into bounded context.', args: { endLine: 80, startLine: 1, path: 'src/App.tsx' }, durationMs: 118 },
    { id: 'tool-3', tool: 'run_typecheck', label: 'Run typecheck', status: 'failed' as const, summary: 'Validation stopped with a compiler error.', args: { project: 'cosmic-agent' }, error: 'TS2322: Type string is not assignable to type number.' },
  ] satisfies ToolCall[],
  reasoning: {
    title: 'Planning the smallest safe change',
    summary: 'Compared the existing trace renderers and approval boundary.',
    content: 'The shared surface should preserve the existing server-owned status, approval, usage, and file evidence instead of inventing a second runtime model. The diff viewer delegates language selection to the File Explorer CodeMirror mapping and only owns the line-level change decoration.',
  },
  files: [
    {
      path: 'src/components/agent-ui-foundation.tsx',
      language: 'typescript',
      operation: 'edit' as const,
      addedLines: 18,
      removedLines: 7,
      explanation: 'Add a reusable presentation layer without changing mode routing.',
      diff: [
        '--- a/src/components/agent-ui-foundation.tsx',
        '+++ b/src/components/agent-ui-foundation.tsx',
        '@@ -18,7 +18,18 @@',
        ' export type AgentUiStatus =',
        '-export type ToolCall = { id: string; tool: string; status: AgentUiStatus };',
        '+export type ToolCall = {',
        '+  id: string;',
        '+  tool: string;',
        '+  label?: string;',
        '+  args?: unknown;',
        '+  status: AgentUiStatus;',
        '+};',
        ' ',
        '+export function groupEquivalentToolCalls(calls: ToolCall[]) {',
        '+  const groups = new Map<string, ToolCallGroup>();',
        '+  // Equivalent arguments are normalized before grouping.',
        '+  return [...groups.values()];',
        '+}',
        ' ',
        ' export function ToolCallCard() {',
      ].join('\n'),
    },
    {
      path: 'src/ruflo-activity-panel.tsx',
      language: 'typescript',
      operation: 'edit' as const,
      addedLines: 5,
      removedLines: 2,
      explanation: 'Example second file keeps the file selector responsive.',
      diff: [
        '--- a/src/ruflo-activity-panel.tsx',
        '+++ b/src/ruflo-activity-panel.tsx',
        '@@ -196,7 +196,10 @@',
        ' export function RufloActivityPanel() {',
        '-  return <section className="ruflo-panel">',
        '+  return <section className="ruflo-panel" aria-label="Ruflo pipeline">',
        '+    <StageLedger stages={stages} />',
        '   </section>;',
      ].join('\n'),
    },
  ] satisfies DiffFile[],
  stages: [
    { id: 'inspect', label: 'Inspect repository', status: 'complete' as const, detail: 'Server-owned file and context evidence recorded.', meta: '2 files · 1.2s' },
    { id: 'plan', label: 'Prepare bounded plan', status: 'complete' as const, detail: 'A reviewable plan is ready for the next stage.', meta: 'Planner · complete' },
    { id: 'review', label: 'Review proposal', status: 'failed' as const, detail: 'The reviewer found a type mismatch before approval.', meta: 'Stopped safely · no write performed' },
    { id: 'validate', label: 'Validate approved change', status: 'blocked' as const, detail: 'Waiting for a corrected proposal.', meta: 'Blocked by review' },
  ] satisfies Stage[],
};

export function AgentUiFoundationPreview() {
  const groupedCalls = useMemo(() => groupEquivalentToolCalls(agentUiFoundationMockData.toolCalls), []);
  const [approvalState, setApprovalState] = useState<ApprovalState>('pending');
  return <main className="agent-ui-preview" data-testid="agent-ui-foundation-preview">
    <header className="agent-ui-preview-header"><div><span className="agent-ui-eyebrow"><Sparkles size={13} /> Standalone foundation preview</span><h1>Agent UI components</h1><p>Mock states only. These components are not connected to Chat, Normal Agent, Ruflo, or Antigravity yet.</p></div><span className="agent-ui-preview-note"><ShieldCheck size={14} /> Approval behavior stays callback-driven</span></header>
    <div className="agent-ui-preview-grid">
      <div className="agent-ui-preview-column"><h2>Tool and reasoning states</h2>{groupedCalls.map((call) => <ToolCallCard key={call.id} call={call} />)}<ReasoningBlock {...agentUiFoundationMockData.reasoning} stepCount={12} /><RunSummary title="Validation stopped safely" summary="The run is reviewable, but the failed stage needs a corrected proposal." status="failed" metrics={[{ label: 'Stages', value: '2/4', detail: 'complete' }, { label: 'Files', value: 2, detail: 'in scope' }, { label: 'Recovery', value: '0/2', detail: 'attempts used' }]} usage={{ inputTokens: 18420, outputTokens: 2690, totalTokens: 21110, estimatedCostUsd: 0.0142 }} onRetry={() => undefined} /></div>
      <div className="agent-ui-preview-column"><h2>Stages and approval</h2><StageLedger stages={agentUiFoundationMockData.stages} /><ApprovalCard title="Apply the reviewed foundation changes?" description="Review both files and approve only when the line-level diff matches the requested scope." files={agentUiFoundationMockData.files} state={approvalState} onApprove={() => setApprovalState('approved')} onReject={() => setApprovalState('rejected')} /></div>
    </div>
  </main>;
}