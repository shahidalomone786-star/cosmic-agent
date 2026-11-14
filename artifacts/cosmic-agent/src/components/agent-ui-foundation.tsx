import React, { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Activity,
  BookOpen,
  Brain,
  Camera,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  Clock3,
  Code2,
  Copy,
  Eye,
  FileCode2,
  FilePen,
  FilePlus,
  FlaskConical,
  FolderOpen,
  GitCompareArrows,
  History,
  ListChecks,
  LoaderCircle,
  LockKeyhole,
  OctagonAlert,
  PencilLine,
  Play,
  Search,
  ShieldCheck,
  Sparkles,
  Square,
  SquareTerminal,
  Terminal,
  Timer,
  Trash2,
  Undo2,
  Wrench,
  X,
} from 'lucide-react';

export type IconKind =
  | 'read'
  | 'list'
  | 'search'
  | 'edit'
  | 'create'
  | 'delete'
  | 'rename'
  | 'command'
  | 'process'
  | 'plan'
  | 'thinking'
  | 'preview'
  | 'screenshot'
  | 'test'
  | 'undo'
  | 'checkpoint'
  | 'error'
  | 'done'
  | 'stop'
  | 'resume'
  | 'time';

// One canonical icon map. Thin rounded line style: 16 px, strokeWidth 1.5, currentColor.
// All names verified against the installed lucide-react catalog. If SVGs with a
// confirmed license are added later, they can be layered in through `localIconOverrides`.
export const TOOL_ICONS: Record<IconKind, React.ElementType> = {
  read: BookOpen,
  list: FolderOpen,
  search: Search,
  edit: FilePen,
  create: FilePlus,
  delete: Trash2,
  rename: PencilLine,
  command: SquareTerminal,
  process: Activity,
  plan: ListChecks,
  thinking: Brain,
  preview: Eye,
  screenshot: Camera,
  test: FlaskConical,
  undo: Undo2,
  checkpoint: History,
  error: CircleAlert,
  done: CircleCheck,
  stop: Square,
  resume: Play,
  time: Timer,
};

export function ToolIcon({
  kind,
  size = 16,
  strokeWidth = 1.5,
  className,
  ...props
}: {
  kind: string;
  size?: number;
  strokeWidth?: number;
  className?: string;
}): JSX.Element {
  const Icon = TOOL_ICONS[kind as IconKind];
  if (!Icon) {
    return (
      <span
        className={className ?? ''}
        style={{ display: 'inline-block', width: size, height: size }}
        aria-hidden="true"
      >
        {String(kind ?? '?').slice(0, 1).toUpperCase()}
      </span>
    );
  }
  return <Icon size={size} strokeWidth={strokeWidth} aria-hidden="true" {...props} />;
}

export function iconKindForTool(tool: string): IconKind | undefined {
  const name = (tool ?? '').toLowerCase();
  if (name.includes('read') || name === 'read_file') return 'read';
  if (name.includes('list') || name.includes('ls')) return 'list';
  if (name.includes('search') || name.includes('grep')) return 'search';
  if (name.includes('edit') || name.includes('patch')) return 'edit';
  if (name.includes('write') || name.includes('create') || name === 'new_file') return 'create';
  if (name.includes('delete') || name.includes('remove') || name === 'rm') return 'delete';
  if (name.includes('rename') || name.includes('move')) return 'rename';
  if (name.includes('run') || name.includes('command') || name.includes('shell') || name.includes('terminal') || name === 'run_command') return 'command';
  if (name.includes('process') || name.includes('proc')) return 'process';
  if (name.includes('plan')) return 'plan';
  if (name.includes('think') || name === 'thinking') return 'thinking';
  if (name.includes('preview') || name === 'view') return 'preview';
  if (name.includes('screenshot') || name === 'screenshot') return 'screenshot';
  if (name.includes('test')) return 'test';
  if (name.includes('undo')) return 'undo';
  if (name.includes('checkpoint') || name === 'history') return 'checkpoint';
  if (name.includes('error') || name === 'failed') return 'error';
  if (name === 'done' || name === 'success') return 'done';
  if (name === 'stop' || name === 'kill') return 'stop';
  if (name === 'resume' || name === 'play') return 'resume';
  if (name.includes('time') || name === 'timer') return 'time';
  return undefined;
}

function formatDurationMs(durationMs?: number): string {
  const ms = Number.isFinite(durationMs) ? durationMs : 0;
  const totalSeconds = ms / 1000;
  if (totalSeconds < 60) {
    const seconds = Math.round(totalSeconds * 10) / 10;
    return `${seconds}s`;
  }
  const totalSecondsRounded = Math.round(totalSeconds);
  const minutes = Math.floor(totalSecondsRounded / 60);
  const seconds = totalSecondsRounded % 60;
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

export function toolCallHumanLine(call: ToolCall): string {
  const { kind, target, summary, durationMs, args, result, error, diffFile } = call;
  const dur = durationMs != null ? ` ${formatDurationMs(durationMs)}` : '';
  const withDur = (text: string) => text + dur;
  const exitCode =
    args != null && typeof args === 'object' && 'exitCode' in args
      ? (args as { exitCode?: number }).exitCode
      : result != null && typeof result === 'object' && 'exitCode' in result
        ? (result as { exitCode?: number }).exitCode
        : undefined;
  const passed =
    args != null && typeof args === 'object' && 'passed' in args
      ? (args as { passed?: number }).passed
      : result != null && typeof result === 'object' && 'passed' in result
        ? (result as { passed?: number }).passed
        : undefined;
  switch (kind) {
    case 'read': {
      const lines = summary ?? (diffFile ? `${diffFile.addedLines ?? 0} lines` : '');
      return withDur(target ? `Read ${target}` : 'Read file') + (lines ? ` (${lines})` : '');
    }
    case 'edit':
      return withDur(
        target ? `Edited ${target}` : 'Edited file',
      ) + (diffFile ? ` +${diffFile.addedLines ?? 0} -${diffFile.removedLines ?? 0}` : '');
    case 'create':
      return withDur(target ? `Created ${target}` : 'Created file') + (summary ? ` (${summary})` : '');
    case 'search':
      return withDur(summary ? `Searched '${summary}'` : 'Search');
    case 'command': {
      const cmd = summary ?? (args != null && typeof args === 'object' && 'command' in args ? (args as { command?: string }).command : undefined) ?? verbOf(call) ?? 'command';
      return withDur(`Ran \`${cmd}\``) + (exitCode != null ? ` exit ${exitCode}` : '') + (passed != null ? ` (${passed} passed)` : '');
    }
    case 'preview':
      return withDur(summary ? `Viewed preview (${summary})` : 'Viewed preview');
    case 'rename':
      return withDur(target ? `Renamed ${target}` : 'Renamed') + (summary ? ` → ${summary}` : '');
    case 'delete':
      return withDur(target ? `Deleted ${target}` : 'Deleted');
    case 'error':
      return withDur(`Error: ${error ?? summary ?? 'Failed'}`);
    default:
      return withDur(summary ?? call.tool);
  }
}

function verbOf(call: ToolCall): string {
  return call.verb || call.tool;
}

export interface ToolCallViewProps {
  call: ToolCall | ToolCallGroup;
  open?: boolean;
  onOpenFile?: (path: string) => void;
  onCopy?: (text: string) => void;
}

// One ToolCallView per call. Collapsed shows the one-line human summary; expanded
// shows the per-kind detail. A small "Raw" toggle renders the raw args/result for debugging.
export function ToolCallView({
  call,
  open = false,
  onOpenFile,
  onCopy,
}: ToolCallViewProps) {
  const grouped = 'count' in call ? call : { ...call, count: 1, callIds: [call.id], equivalentCalls: [call] };
  const human = toolCallHumanLine(grouped);
  const [expanded, setExpanded] = useState(open);
  const [raw, setRaw] = useState(false);
  const iconKind = iconKindForTool(grouped.tool);
  const isRunning = grouped.status === 'running';

  return (
    <details
      className="agent-tool-call-view"
      open={expanded}
      onToggle={() => setExpanded((prev) => !prev)}
      data-testid="agent-tool-call-view"
    >
      <summary className="agent-tool-call-summary" data-testid="agent-tool-call-summary">
        <ToolIcon kind={iconKind ?? 'done'} size={13} strokeWidth={1.5} aria-hidden="true" />
        <span className="agent-tool-call-line"><strong>{human}</strong></span>
        {grouped.count > 1 && <span className="agent-tool-call-repeat" data-testid="agent-tool-call-repeat"> x {grouped.count}</span>}
        {isRunning && <span className="agent-tool-call-status" data-testid="agent-tool-call-running"> · Running</span>}
        {grouped.status === 'failed' && <span className="agent-tool-call-status" data-testid="agent-tool-call-failed"> · Failed</span>}
      </summary>
      <div className="agent-tool-call-body">
        {raw ? (
          <>
            <pre className="agent-tool-call-raw" data-testid="agent-tool-call-raw">{formatJson(grouped.args ?? grouped.result ?? {})}</pre>
            <button type="button" className="agent-tool-call-raw-toggle" onClick={() => setRaw(false)}>Hide raw</button>
          </>
        ) : (
          <>
            <ToolCallDetailPanel call={grouped} onOpenFile={onOpenFile} onCopy={onCopy} />
            <button type="button" className="agent-tool-call-raw-toggle" onClick={() => setRaw(true)}>Show raw</button>
          </>
        )}
      </div>
    </details>
  );
}

export interface ToolCallDetailPanelProps {
  call: ToolCallGroup;
  onOpenFile?: (path: string) => void;
  onCopy?: (text: string) => void;
}

export function ToolCallDetailPanel({ call, onOpenFile, onCopy }: ToolCallDetailPanelProps) {
  const { kind, target, diffFile, args, result, error, summary, timestamp } = call;
  const command =
    args != null && typeof args === 'object' && 'command' in args ? (args as { command?: string }).command : undefined;
  return (
    <div className="agent-tool-call-detail">
      {target && (
        <div className="agent-tool-call-field"><span className="agent-tool-call-label">Target</span><FileLink path={target} onOpenFile={onOpenFile} /></div>
      )}
      {summary && <div className="agent-tool-call-field"><span className="agent-tool-call-label">Summary</span><span>{summary}</span></div>}
      {timestamp && <div className="agent-tool-call-field"><span className="agent-tool-call-label">Time</span><time>{timestamp}</time></div>}
      {kind === 'read' && diffFile && (
        <div className="agent-tool-call-field"><span className="agent-tool-call-label">Range</span><span>{`${diffFile.addedLines ?? 0} lines`}</span></div>
      )}
      {kind === 'search' && (
        <div className="agent-tool-call-field"><span className="agent-tool-call-label">Query</span><span>{summary ?? ''}</span></div>
      )}
      {kind === 'edit' && diffFile && (
        <>
          <div className="agent-tool-call-field"><span className="agent-tool-call-label">Change</span><span>{`+${diffFile.addedLines ?? 0} -${diffFile.removedLines ?? 0}`}</span></div>
          <DiffView files={[diffFile]} scope="File edit" />
        </>
      )}
      {(kind === 'read' || kind === 'create') && diffFile && (
        <div className="agent-tool-call-field"><span className="agent-tool-call-label">Preview</span><pre className="agent-tool-call-preview">{diffFile.diff ?? ''}</pre></div>
      )}
      {kind === 'command' && (
        <div className="agent-tool-call-field"><span className="agent-tool-call-label">Command</span><CommandRow command={command ?? ''} onCopy={onCopy} /></div>
      )}
      {error && <div className="agent-tool-call-field"><span className="agent-tool-call-label">Error</span><span className="agent-tool-call-error">{error}</span></div>}
    </div>
  );
}

function FileLink({ path, onOpenFile }: { path: string; onOpenFile?: (path: string) => void }) {
  return (
    <button
      type="button"
      className="agent-tool-call-file-link"
      onClick={() => onOpenFile?.(path)}
      disabled={!onOpenFile}
      aria-label={path}
      title={onOpenFile ? `Open ${path}` : undefined}
    >
      {path}
    </button>
  );
}

function CommandRow({ command, onCopy }: { command: string; onCopy?: (text: string) => void }) {
  return (
    <div className="agent-tool-call-command" data-testid="agent-tool-call-command">
      <code>{command}</code>
      {onCopy && <button type="button" className="agent-tool-call-copy" onClick={() => onCopy(command)} data-testid="agent-tool-call-copy">Copy</button>}
    </div>
  );
}

import { EditorState } from '@codemirror/state';
import { defaultHighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { Decoration, EditorView, lineNumbers } from '@codemirror/view';
import { editorTheme, languageForPath } from './file-code-editor';

export type AgentUiStatus = 'pending' | 'running' | 'success' | 'failed' | 'cancelled';
export type ToolCall = {
  id: string;
  tool: string;
  label?: string;
  kind: 'read' | 'search' | 'edit' | 'create' | 'rename' | 'delete' | 'command' | 'preview' | 'error';
  verb: string;
  target?: string;
  status: AgentUiStatus;
  summary?: string;
  args?: unknown;
  result?: string;
  error?: string;
  durationMs?: number;
  timestamp?: string;
  detail?: string;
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

function toolIconFor(tool: string, size = 16): ReactNode {
  const kind = iconKindForTool(tool);
  if (kind) return <ToolIcon kind={kind} size={size} strokeWidth={1.5} aria-hidden="true" />;
  const normalized = tool.toLowerCase();
  if (normalized.includes('diff') || normalized.includes('change') || normalized.includes('patch')) return <GitCompareArrows size={size} aria-hidden="true" />;
  if (normalized.includes('approve') || normalized.includes('permission') || normalized.includes('write')) return <ShieldCheck size={size} aria-hidden="true" />;
  return <Wrench size={size} aria-hidden="true" />;
}

export function ToolGlyph({ tool, size = 17 }: { tool: string; size?: number }) {
  return toolIconFor(tool, size);
}

export function ToolCallCard({ call, defaultExpanded = false, icon }: { call: ToolCall | ToolCallGroup; defaultExpanded?: boolean; icon?: ReactNode }) {
  const [open, setOpen] = useState(defaultExpanded);
  const grouped = 'count' in call ? call : { ...call, count: 1, callIds: [call.id], equivalentCalls: [call] };
  const detail = grouped.error ?? grouped.result ?? grouped.detail ?? formatJson(grouped.args);
  // Format the human-readable detail line based on kind
  let detailLine = "";
  const kind = grouped.kind;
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