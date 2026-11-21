import { useRef, useState, type ReactNode } from 'react';
import { AnimatedIcon, AppIcon, type SemanticIconName } from '../icons';
import {
  ApprovalCard,
  extractTitanNameFromCall,
  groupConsecutiveToolCalls,
  RunSummary,
  ToolCallView,
  ToolGlyph,
  ToolIcon,
  iconKindForTool,
  type ApprovalState,
  type DiffFile,
  type RunSummaryProps,
  type Stage,
  type ToolCall,
  type ToolCallGroup,
} from './agent-ui-foundation';
import FileCodeEditor from './file-code-editor';

export type NarrativeBeat = { kind: 'beat'; id: string; text: string; artifact?: string; code?: { label: string; language: string; value: string } };
export type NarrativeUserMessage = { kind: 'user'; id: string; text: string; timestamp?: string };
export type NarrativeReasoning = { kind: 'reasoning'; id: string; title: string; summary: string; content: string; steps?: number };
export type NarrativeActions = { kind: 'actions'; id: string; label: string; note: string; calls: ToolCall[] };
export type NarrativeEdit = { kind: 'edit'; id: string; file: DiffFile };
export type NarrativeSubagentActivity = { id: string; label: string; status: 'active' | 'complete' | 'failed' };
export type NarrativeSubagent = { id: string; role: string; status: 'active' | 'complete' | 'failed'; activities: NarrativeSubagentActivity[] };
export type NarrativeSubagents = { kind: 'subagents'; id: string; agents: NarrativeSubagent[] };
export type NarrativeCustom = { kind: 'custom'; id: string; content: ReactNode };
export type NarrativeItem = NarrativeBeat | NarrativeUserMessage | NarrativeReasoning | NarrativeActions | NarrativeEdit | NarrativeSubagents | NarrativeCustom;

export type NarrativeRunData = {
  id: string;
  project: string;
  mode: 'Chat' | 'Ruflo' | 'Normal Agent' | 'Antigravity' | 'Eren';
  title: string;
  status: RunSummaryProps['status'];
  started?: string;
  items: NarrativeItem[];
  stages: Stage[];
  summary?: string;
  summaryTitle?: string;
  approval?: { title: string; description: string; risk: 'LOW' | 'MEDIUM' | 'HIGH'; files: DiffFile[] };
};
type RunFixture = NarrativeRunData;

export function renderInlineProse(text: string): ReactNode {
  if (!text.includes('`')) return text;
  const segments = text.split(/(`[^`]+`)/g);
  return segments.map((segment, index) => {
    if (segment.startsWith('`') && segment.endsWith('`') && segment.length >= 2) {
      return <code key={index} className="narrative-inline-code">{segment.slice(1, -1)}</code>;
    }
    return segment;
  });
}

const proposalFiles: DiffFile[] = [{
  path: 'src/runtime/agent-trace.ts',
  language: 'typescript',
  operation: 'edit',
  addedLines: 8,
  removedLines: 2,
  explanation: 'Keep the runtime boundary explicit while preserving the event metadata used by the transcript.',
  diff: `@@ -18,7 +18,13 @@ export function recordToolResult
export function recordToolResult(event: ToolResultEvent) {
  const trace = normalizeTraceEvent(event);
  if (!trace.callId || !trace.tool) {
    throw new Error('Tool results require a call ID and tool name');
  }
  return appendTraceEvent(trace);
}`,
}];

const rufloRun: RunFixture = {
  id: 'ruflo-review',
  project: 'orbit-console',
  mode: 'Ruflo',
  title: 'Make tool results traceable',
  status: 'waiting',
  started: 'Started 2:14 PM',
  summary: 'The trace boundary is ready for review. No repository files have been written yet.',
  approval: {
    title: 'Update runtime trace recording',
    description: 'This proposal adds a required identity check before a tool result is appended. Review the exact patch before it is applied.',
    risk: 'LOW',
    files: proposalFiles,
  },
  stages: [
    { id: 'scope', label: 'Understand request', status: 'complete', detail: 'Mapped trace records to the runtime boundary.' },
    { id: 'inspect', label: 'Inspect repository', status: 'complete', detail: 'Read the event type and current recorder.' },
    { id: 'propose', label: 'Prepare patch', status: 'complete', detail: 'One focused file change is ready for approval.' },
    { id: 'write', label: 'Apply changes', status: 'blocked', detail: 'Waiting for your approval.' },
  ],
  items: [
    { kind: 'user', id: 'ruflo-request', text: 'Add a missing call-identity check before tool results are appended. Keep the change local and wait for my approval before applying it.' },
    { kind: 'beat', id: 'ruflo-start', text: 'I traced how tool results move from the executor into the run transcript. The write boundary is narrow: one recorder owns the append.' },
    { kind: 'reasoning', id: 'ruflo-plan', title: 'Why this is the smallest safe change', summary: 'Keep validation at the append boundary; avoid changing callers.', steps: 3, content: 'The executor already has the call identity, so callers do not need a new contract. The recorder is the last shared point before a result becomes part of the run transcript. I will validate identity there and leave event ordering, retries, and storage behavior unchanged. I also checked that the test fixture shape stays compatible with existing events.' },
    { kind: 'actions', id: 'ruflo-inspect', label: 'Repository inspection', note: 'Read the trace types and recorder before proposing a change.', calls: [
      { id: 'rf1', tool: 'read_file', label: 'Read trace event types', status: 'success', summary: 'Found the shared ToolResultEvent contract.', args: { path: 'src/runtime/trace-types.ts' }, result: 'ToolResultEvent includes callId, tool, result, and optional durationMs.', durationMs: 34 },
      { id: 'rf2', tool: 'read_file', label: 'Read trace recorder', status: 'success', summary: 'Located the single append boundary.', args: { path: 'src/runtime/agent-trace.ts' }, result: 'recordToolResult currently appends event values without identity validation.', durationMs: 29 },
      { id: 'rf3', tool: 'search_code', label: 'Find recorder callers', status: 'success', summary: 'Confirmed the validation can stay local.', args: { query: 'recordToolResult(' }, result: '2 call sites; both pass normalized executor events.', durationMs: 72 },
    ] },
    { kind: 'beat', id: 'ruflo-find', text: 'The callers already pass normalized events, so this can remain a local guard rather than a wider API change.', artifact: 'src/runtime/agent-trace.ts' },
    { kind: 'actions', id: 'ruflo-verify', label: 'Independent checks', note: 'Separate checks confirm usage, types, and existing test coverage.', calls: [
      { id: 'rf4', tool: 'search_code', label: 'Check trace consumers', status: 'success', summary: 'No consumers depend on missing identities.', args: { query: 'ToolResultEvent' }, result: '4 references across recorder, executor, and tests.', durationMs: 46 },
      { id: 'rf5', tool: 'run_command', label: 'Inspect focused tests', status: 'success', summary: 'Found recorder coverage to extend.', args: { command: 'pnpm test -- trace-recorder' }, result: 'Existing tests cover append order and result serialization.', durationMs: 684 },
      { id: 'rf6', tool: 'read_file', label: 'Read test setup', status: 'success', summary: 'Fixture helpers can represent the invalid boundary case.', args: { path: 'test/runtime/agent-trace.test.ts' }, result: 'Tests use the recorder directly with a typed event fixture.', durationMs: 31 },
    ] },
    { kind: 'reasoning', id: 'ruflo-check', title: 'Validation before handoff', summary: 'The proposal rejects malformed results without changing valid ones.', steps: 2, content: 'A missing call ID or tool name makes the transcript misleading, so those are the only two fields guarded here. Existing result payloads and duration metadata are passed through untouched. The focused test command is recorded as prior repository evidence; this preview does not execute it against a live workspace.' },
    { kind: 'beat', id: 'ruflo-proposed', text: 'A focused patch is ready. I have not applied it; the next step is yours.' },
  ],
};

const normalRun: RunFixture = {
  id: 'normal-read',
  project: 'orbit-console',
  mode: 'Normal Agent',
  title: 'Locate the retry policy',
  status: 'completed',
  started: 'Started 2:31 PM',
  summary: 'Found the retry policy definition and its default value. No files were changed.',
  stages: [{ id: 'find', label: 'Locate retry policy', status: 'complete', detail: 'Definition found in the worker configuration.' }],
  items: [
    { kind: 'user', id: 'normal-request', text: 'Find the retry policy default in the worker configuration. Do not change any files.' },
    { kind: 'beat', id: 'normal-intro', text: 'I followed the worker configuration to the single retry policy definition.' },
    { kind: 'actions', id: 'normal-search', label: 'Locate policy', note: 'One repository search; no files were modified.', calls: [
      { id: 'na1', tool: 'search_code', label: 'Search retry policy', status: 'success', summary: 'Found the worker default and its test reference.', args: { query: 'retryPolicy' }, result: 'src/worker/config.ts:42 — retryPolicy: { attempts: 4, backoffMs: 250 }', durationMs: 48 },
    ] },
    { kind: 'reasoning', id: 'normal-explain', title: 'How I confirmed it', summary: 'The worker config owns the default.', content: 'The definition lives in the worker configuration, not the queue adapter. The test reference confirms this value is the configured default rather than a per-job override.' },
    { kind: 'beat', id: 'normal-finish', text: 'The default is four attempts with a 250 ms backoff.', artifact: 'src/worker/config.ts' },
  ],
};

const antigravityRun: RunFixture = {
  id: 'antigravity-trace',
  project: 'orbit-console',
  mode: 'Antigravity',
  title: 'Trace a stale cache response',
  status: 'completed',
  started: 'Started 2:46 PM',
  summary: 'The stale response comes from a cache key that omits the workspace revision.',
  stages: [
    { id: 'search', label: 'Search cache reads', status: 'complete' },
    { id: 'execute', label: 'Reproduce key lookup', status: 'complete' },
    { id: 'explain', label: 'Trace result', status: 'complete' },
  ],
  items: [
    { kind: 'user', id: 'ag-request', text: 'Trace why the workspace selector can return stale data after a revision changes.' },
    { kind: 'beat', id: 'ag-open', text: 'I followed the response path from the workspace panel into its cached selector.' },
    { kind: 'actions', id: 'ag-investigate', label: 'Trace the cache path', note: 'Search, inspect, then run the focused key reproduction.', calls: [
      { id: 'ag1', tool: 'search_code', label: 'Find workspace cache key', status: 'success', summary: 'Located the selector key builder.', args: { query: 'workspace cache key selector' }, result: 'src/state/workspace-selector.ts:18', durationMs: 112 },
      { id: 'ag2', tool: 'read_file', label: 'Inspect key builder', status: 'success', summary: 'The key includes workspace ID but not revision.', args: { path: 'src/state/workspace-selector.ts' }, result: 'makeKey(workspaceId) → workspace:${workspaceId}', durationMs: 42 },
      { id: 'ag3', tool: 'execute_code', label: 'Reproduce cache collision', status: 'success', summary: 'Same workspace ID resolves to the prior revision.', args: { language: 'javascript', code: "const makeKey = (workspaceId, revision) => 'workspace:' + workspaceId;\nconsole.log(makeKey('orb-7', 'r18'));\nconsole.log(makeKey('orb-7', 'r19'));" }, result: 'revision r18 → key workspace:orb-7\nrevision r19 → key workspace:orb-7\ncollision: true', durationMs: 391 },
    ] },
    { kind: 'reasoning', id: 'ag-why', title: 'Why the response goes stale', summary: 'The cache identity is narrower than the data it represents.', steps: 3, content: 'The selector uses the workspace ID as its complete cache identity. When a new revision arrives for that same workspace, the lookup still addresses the previous entry. Search showed the key is only built in this selector, and the local reproduction confirmed two revisions collide. The source evidence supports the cause; this run did not change the key or invalidate data.' },
    { kind: 'beat', id: 'ag-result', text: 'The cache key needs to account for workspace revision if each revision should resolve to distinct data.', artifact: 'src/state/workspace-selector.ts', code: { label: 'Observed cache key', language: 'typescript', value: "function makeKey(workspaceId: string) {\n  return 'workspace:' + workspaceId;\n}" } },
  ],
};

export const narrativeRunFixtures: NarrativeRunData[] = [rufloRun, normalRun, antigravityRun];

function CopyControl({ value, label }: { value: string; label: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setState('copied');
      window.setTimeout(() => setState('idle'), 1600);
    } catch {
      setState('failed');
    }
  };
  return <button className="narrative-copy-control" type="button" onClick={copy} aria-label={`Copy ${label}`} title={state === 'failed' ? 'Clipboard unavailable' : state === 'copied' ? 'Copied' : `Copy ${label}`}>
    {state === 'copied' ? <AppIcon name="chrome.clipboardCheck" size={13} /> : <AppIcon name="chrome.clipboard" size={13} />}
    <span aria-live="polite">{state === 'copied' ? 'Copied' : state === 'failed' ? 'Copy failed' : 'Copy'}</span>
  </button>;
}

function CopyArtifact({ value }: { value: string }) {
  return <div className="narrative-artifact"><code>{value}</code><CopyControl value={value} label="path" /></div>;
}

function CodeArtifact({ artifact }: { artifact: NonNullable<NarrativeBeat['code']> }) {
  const extensionByLanguage: Record<string, string> = {
    typescript: 'tsx',
    javascript: 'jsx',
    json: 'json',
    css: 'css',
    html: 'html',
    markdown: 'md',
    yaml: 'yaml',
  };
  const filePath = artifact.label.includes('.') ? artifact.label : `artifact.${extensionByLanguage[artifact.language.toLowerCase()] ?? 'txt'}`;
  return <section className="narrative-code-artifact" aria-label={artifact.label}>
    <header><span><strong>{artifact.label}</strong><small>{artifact.language}</small></span><CopyControl value={artifact.value} label={artifact.label} /></header>
    <FileCodeEditor filePath={filePath} value={artifact.value} readOnly onChange={() => undefined} onCursorChange={() => undefined} />
  </section>;
}

function NarrativeReasoningView({ item }: { item: NarrativeReasoning }) {
  return <details className="narrative-thinking-tool" data-testid={`details-narrative-thinking-${item.id}`}>
    <summary>
      <AppIcon name="tools.thinking" className="narrative-thinking-icon" size={13} />
      <span className="narrative-thinking-label">{item.title || 'Thinking'}</span>
      <AppIcon name="chrome.chevronRight" className="narrative-thinking-chevron" size={12} />
    </summary>
    <div className="narrative-thinking-content">
      {item.summary && <p className="narrative-thinking-detail">{item.summary}</p>}
      <p>{item.content}</p>
    </div>
  </details>;
}

function latestRunningCall(groupedCalls: ToolCallGroup[]): ToolCallGroup | undefined {
  return [...groupedCalls].reverse().find((call) => call.status === 'running');
}

function formatRunningPeek(call: ToolCallGroup): string {
  const raw = (call.label ?? call.tool ?? '').trim();
  if (!raw) return 'Running…';
  if (/^(Reading|Editing|Writing|Creating|Deleting|Renaming|Listing|Searching|Running|Viewing|Checking|Updating)\b/i.test(raw)) {
    return raw;
  }
  const converted = raw
    .replace(/^Edit\s+/i, 'Editing ')
    .replace(/^Read\s+/i, 'Reading ')
    .replace(/^Write\s+/i, 'Writing ')
    .replace(/^Create\s+/i, 'Creating ')
    .replace(/^Delete\s+/i, 'Deleting ')
    .replace(/^Rename\s+/i, 'Renaming ')
    .replace(/^List\s+/i, 'Listing ')
    .replace(/^Search\s+/i, 'Searching ')
    .replace(/^Run\s+/i, 'Running ')
    .replace(/^View\s+/i, 'Viewing ')
    .replace(/^Update\s+/i, 'Updating ');
  if (converted !== raw) return converted;
  if (call.target) {
    const kind = call.kind ?? iconKindForTool(call.tool);
    if (kind === 'edit') return `Editing ${call.target}`;
    if (kind === 'read') return `Reading ${call.target}`;
    if (kind === 'create') return `Creating ${call.target}`;
    if (kind === 'delete') return `Deleting ${call.target}`;
    if (kind === 'rename') return `Renaming ${call.target}`;
  }
  const titan = extractTitanNameFromCall(call);
  if (titan) return `Deploying ${titan}`;
  return raw;
}

function ActionGroup({
  item,
  onOpenFile,
  isLiveRun,
  isLatestActions,
}: {
  item: NarrativeActions;
  onOpenFile?: (path: string) => void;
  isLiveRun?: boolean;
  isLatestActions?: boolean;
}) {
  const count = item.calls.length;
  const groupedCalls = groupConsecutiveToolCalls(item.calls);
  const running = latestRunningCall(groupedCalls);
  const peek = running ? formatRunningPeek(running) : null;
  const defaultOpen = Boolean(running) || Boolean(isLiveRun && isLatestActions);
  const [userOverride, setUserOverride] = useState<boolean | null>(null);
  const effectiveOpen = userOverride !== null ? userOverride : defaultOpen;
  const expectedOpenRef = useRef(effectiveOpen);
  expectedOpenRef.current = effectiveOpen;

  return (
    <details
      className="narrative-actions"
      data-testid={`details-narrative-actions-${item.id}`}
      open={effectiveOpen}
      onToggle={(event) => {
        const nextOpen = (event.currentTarget as HTMLDetailsElement).open;
        if (nextOpen === expectedOpenRef.current) return;
        setUserOverride(nextOpen);
      }}
    >
      <summary aria-label={`Show ${count} ${count === 1 ? 'action' : 'actions'}`} className="narrative-action-summary">
        <span className="narrative-action-icons" aria-hidden="true">{groupedCalls.slice(0, 6).map((call) => (
          <ToolIcon key={call.id} kind={iconKindForTool(call.tool) ?? 'time'} tool={call.tool} titanName={extractTitanNameFromCall(call)} status={call.status} size={13} strokeWidth={1.5} aria-hidden="true" />
        ))}</span>
        <span className="narrative-action-count">{count} {count === 1 ? 'action' : 'actions'}</span>
        {running && peek && (
          <>
            <span className="narrative-action-sep" aria-hidden="true">·</span>
            <span className="narrative-action-peek" data-testid="narrative-action-peek">{peek}</span>
          </>
        )}
        <AppIcon name="chrome.chevronRight" size={12} className="narrative-action-chevron" aria-hidden="true" />
      </summary>
      <div className="narrative-action-list">
        {groupedCalls.map((call) => <ToolCallView key={call.id} call={call} onOpenFile={onOpenFile} />)}
      </div>
    </details>
  );
}

function NarrativeEditTool({ item }: { item: NarrativeEdit }) {
  const { file } = item;
  const fileName = file.path.split('/').pop() || file.path;
  const operationLabel = file.operation === 'create' ? 'Created'
    : file.operation === 'delete' ? 'Deleted'
      : file.operation === 'rename' ? 'Renamed'
        : file.operation === 'directory_create' ? 'Created directory'
          : 'Edited';
  const lines = file.diff.split('\n');
  return <section className="an-edit-tool-card narrative-edit-tool" aria-label={`${operationLabel} ${file.path}`} data-testid={`edit-narrative-file-${item.id}`}>
    <header className="an-edit-tool-header">
      <span className="an-edit-tool-title">
        <AppIcon name="chrome.fileCode" size={12} />
        <span>{operationLabel} {fileName}</span>
      </span>
      <span className="an-edit-tool-stats" aria-label={`${file.addedLines ?? 0} lines added, ${file.removedLines ?? 0} lines removed`}>
        <span className="added">+{file.addedLines ?? 0}</span>
        <span className="removed">-{file.removedLines ?? 0}</span>
      </span>
    </header>
    {file.diff && <div className="an-edit-tool-diff" role="region" aria-label={`Diff for ${file.path}`}>
      <pre>{lines.map((line, index) => {
        const kind = line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')
          ? 'meta'
          : line.startsWith('+') ? 'added'
            : line.startsWith('-') ? 'removed' : 'context';
        return <span className={`an-edit-tool-line ${kind}`} key={`${index}-${line}`}>{line || ' '}</span>;
      })}</pre>
    </div>}
  </section>;
}

function roleSemanticIcon(role: string): SemanticIconName {
  const r = role.trim().toLowerCase();
  if (r.includes('plan')) return 'roles.planner';
  if (r.includes('code')) return 'roles.coder';
  if (r.includes('review')) return 'roles.reviewer';
  if (r.includes('validat') || r.includes('test')) return 'roles.validator';
  return 'roles.fixer';
}

function NarrativeSubagentsView({ item }: { item: NarrativeSubagents }) {
  return <div className="narrative-subagents" data-testid={`subagents-${item.id}`}>
    {item.agents.map((agent) => {
      const statusLabel = agent.status === 'active' ? 'Running Subagent'
        : agent.status === 'failed' ? 'Failed Subagent' : 'Completed Subagent';
      const roleIcon = roleSemanticIcon(agent.role);
      const row = <div className="narrative-tool-row">
        {agent.status === 'active'
          ? <AnimatedIcon name={roleIcon} state="running" mode="loop" size={12} />
          : <AppIcon name={roleIcon} size={12} />}
        <span className="narrative-tool-label">{statusLabel}</span>
        <span className="narrative-tool-detail">{agent.role}</span>
        {agent.activities.length > 0 && <AppIcon name="chrome.chevronRight" className="narrative-tool-chevron" size={12} />}
      </div>;
      return agent.activities.length > 0
        ? <details className="narrative-subagent" key={agent.id} data-status={agent.status}>
          <summary>{row}</summary>
          <div className="narrative-subagent-activities">
            {agent.activities.map((activity) => <div className="narrative-subagent-activity" key={activity.id} data-status={activity.status}>
              <ToolGlyph
                tool={activity.label}
                size={12}
                status={activity.status === 'active' ? 'running' : activity.status === 'failed' ? 'failed' : 'success'}
              />
              <span>{activity.label}</span>
            </div>)}
          </div>
        </details>
        : <div className="narrative-subagent" key={agent.id} data-status={agent.status}>{row}</div>;
    })}
  </div>;
}

export function NarrativeRun({ run, handoff, afterTranscript, onOpenFile }: {
  run?: NarrativeRunData;
  handoff?: ReactNode;
  afterTranscript?: ReactNode;
  onOpenFile?: (path: string) => void;
} = {}) {
  const [selectedId, setSelectedId] = useState(rufloRun.id);
  const fixture = run ?? narrativeRunFixtures.find((scenario) => scenario.id === selectedId) ?? rufloRun;
  const [approvalState, setApprovalState] = useState<ApprovalState>('pending');
  const isPreview = !run;
  const isErenLive = !isPreview && fixture.mode === 'Eren';
  const approvalIsCurrent = isPreview && Boolean(fixture.approval);
  const state = approvalIsCurrent ? (approvalState === 'pending' ? 'waiting' : approvalState === 'approved' ? 'completed' : 'cancelled') : fixture.status;
  const latestNarrativeId = [...fixture.items].reverse().find((item) => item.kind === 'beat' || item.kind === 'custom')?.id;
  const latestActionsId = [...fixture.items].reverse().find((item) => item.kind === 'actions')?.id;
  const changeScenario = (id: string) => {
    setSelectedId(id);
    setApprovalState('pending');
  };
   return <main className={`narrative-run-page ${isPreview ? 'is-preview' : 'is-live'}${isErenLive ? ' is-eren' : ''}`}>
      {isPreview && <header className="narrative-context">
        <a className="narrative-back" href="/" aria-label={`Back from ${fixture.mode} transcript`}><AppIcon name="chrome.chevronLeft" size={17} /><span>Back</span></a>
        <strong className="narrative-mode-title">{fixture.mode}</strong>
      </header>}
    <div className="narrative-run-shell">
      {!isErenLive && <section className="narrative-intro" aria-labelledby={isPreview ? 'narrative-title' : undefined} aria-label={!isPreview ? `${fixture.mode} conversation` : undefined}>
        <div className="narrative-intro-copy">
           <span className="narrative-overline"><span className="narrative-live-dot" /> RUN TRANSCRIPT <span className="narrative-separator">/</span> {isPreview ? 'LOCAL PREVIEW' : 'LIVE RUN'}</span>
          {isPreview && <h1 id="narrative-title">{fixture.title}</h1>}
           <p className="narrative-subline">{fixture.started && <>{fixture.started}<span aria-hidden="true">·</span> </>}{state === 'waiting' ? 'Waiting for your review' : state === 'running' ? 'In progress' : state === 'completed' ? 'Finished' : state === 'cancelled' ? 'Proposal rejected' : 'Run stopped safely'}</p>
        </div>
         {isPreview && <label className="narrative-scenario-picker"><span>PREVIEW SCENARIO</span><select aria-label="Select local preview scenario" value={selectedId} onChange={(event) => changeScenario(event.target.value)}>{narrativeRunFixtures.map((scenario) => <option key={scenario.id} value={scenario.id}>{scenario.mode} · {scenario.title}</option>)}</select></label>}
      </section>}

       {isPreview && <aside className="narrative-preview-note" role="note"><span>LOCAL FIXTURE</span><p>This transcript is illustrative preview data. It is not connected to a live agent run.</p></aside>}

        <div className="narrative-transcript" aria-label="Run transcript">
           {fixture.items.map((item) => <section key={item.id} className={`narrative-entry narrative-entry-${item.kind}${(item.kind === 'beat' || item.kind === 'custom') && item.id === latestNarrativeId ? ' is-latest' : ''}`}>
          <div className="narrative-entry-content">
            {item.kind === 'user' ? <div className="narrative-user-bubble"><p>{item.text}</p>{item.timestamp && <time>{new Date(item.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>}</div>
               : item.kind === 'beat' ? <><p className="narrative-beat">{renderInlineProse(item.text)}</p>{item.artifact && <CopyArtifact value={item.artifact} />}{item.code && <CodeArtifact artifact={item.code} />}</>
              : item.kind === 'reasoning' ? <NarrativeReasoningView item={item} />
                  : item.kind === 'actions' ? <ActionGroup item={item} onOpenFile={onOpenFile} isLiveRun={state === 'running'} isLatestActions={item.id === latestActionsId} />
                    : item.kind === 'edit' ? <NarrativeEditTool item={item} />
                      : item.kind === 'subagents' ? <NarrativeSubagentsView item={item} /> : item.content}
          </div>
          </section>)}
      </div>

       {afterTranscript}

        {handoff && <div className="narrative-approval-content">{handoff}</div>}

        {isPreview && fixture.approval && <div className="narrative-approval-content">
          <p className="narrative-handoff"><AppIcon name="chrome.check" size={14} /> Proposal prepared <span>·</span> no files written</p>
          <ApprovalCard
            title={fixture.approval.title}
            description={fixture.approval.description}
            state={approvalState}
            risk={fixture.approval.risk}
            files={fixture.approval.files}
            onApprove={() => setApprovalState('approved')}
            onReject={() => setApprovalState('rejected')}
          />
        </div>}

       {fixture.summary && (state === 'waiting' || state === 'completed' || state === 'cancelled' || state === 'failed') && <RunSummary
         title={state === 'cancelled' ? 'Proposal rejected' : fixture.summaryTitle ?? fixture.title}
         summary={state === 'cancelled' ? 'The proposed change was not applied. Your repository remains unchanged.' : state === 'completed' && isPreview && fixture.approval ? 'The local preview recorded approval only; no repository files were written.' : fixture.summary}
         status={state}
      />}

       {isPreview && <footer className="narrative-footer"><span>Transcript order follows the work.</span><button type="button" onClick={() => changeScenario(fixture.id)} aria-label="Reset current preview scenario"><AppIcon name="chrome.rotateCcw" size={13} /> Reset preview</button></footer>}
    </div>
  </main>;
}