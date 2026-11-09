import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { ChangeProposal } from '@workspace/api-client-react';
import {
  type Stage,
  type ToolCall,
} from './agent-ui-foundation';
import {
  NarrativeRun,
  type NarrativeItem,
  type NarrativeRunData,
} from './narrative-run';

type AntigravityPanelProps = {
  sessionId: string;
  task: string;
  projectName?: string;
  onDone?: () => void;
  onProposal?: (proposal: ChangeProposal) => void;
  children?: ReactNode;
};

type RunStatus = 'idle' | 'running' | 'completed' | 'failed' | 'cancelled' | 'unknown';
type TraceType = 'reasoning' | 'code_execution' | 'google_search' | 'url_context' | 'function_call' | 'function_result' | 'project_file_read' | 'project_file_list' | 'project_file_proposal' | 'narration' | 'final_output' | 'unknown';

type NormalizedStep = {
  id: string;
  sequence: number;
  type: TraceType;
  rawType: string;
  summary: string;
  content: unknown;
  rawStep: Record<string, unknown>;
};

type NormalizedError = {
  code: string;
  message: string;
};

type ProposalHistoryEntry = {
  revision: number;
  path: string;
  fromPath?: string;
  operation: string;
  status: 'included' | 'superseded';
  supersededBy?: number;
};

type NormalizedTrace = {
  status: RunStatus;
  steps: NormalizedStep[];
  output: string;
  interactionId: string;
  proposal?: ChangeProposal;
  proposalStatus?: string;
  proposalHistory?: ProposalHistoryEntry[];
  usage?: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    exact: boolean;
  };
  error?: NormalizedError;
};

type FetchFailure = {
  kind: 'timeout' | 'sandbox' | 'tool' | 'generic';
  message: string;
};

type TraceState = {
  trace: NormalizedTrace;
  loading: boolean;
  failure?: FetchFailure;
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function asString(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return undefined;
}

function firstString(values: unknown[]): string {
  for (const value of values) {
    const text = asString(value);
    if (text) return text;
  }
  return '';
}

function safeText(value: unknown, depth = 0): string {
  if (depth > 3) return '';
  const direct = asString(value);
  if (direct) return direct;
  if (Array.isArray(value)) return value.map((item) => safeText(item, depth + 1)).filter(Boolean).join('\n');
  const record = asRecord(value);
  if (!record) return '';
  const preferredKeys = ['text', 'message', 'summary', 'description', 'value', 'output', 'result', 'content'];
  for (const key of preferredKeys) {
    const text = safeText(record[key], depth + 1);
    if (text) return text;
  }
  return '';
}

function normalizeType(value: unknown): TraceType {
  const raw = typeof value === 'string' ? value.toLowerCase() : '';
  if (raw.includes('code_execution')) return 'code_execution';
  if (raw.includes('google_search')) return 'google_search';
  if (raw.includes('url_context')) return 'url_context';
  if (raw === 'function_call') return 'function_call';
  if (raw === 'function_result') return 'function_result';
  if (raw.includes('thought') || raw.includes('reason')) return 'reasoning';
  if (raw === 'narration' || raw === 'model_output' || raw === 'text' || raw === 'output_text' || raw === 'assistant_message') return 'narration';
  if (raw === 'final_output') return 'final_output';
  return 'unknown';
}

function projectTraceType(name: unknown): TraceType | undefined {
  if (name === 'read_project_file') return 'project_file_read';
  if (name === 'list_project_files') return 'project_file_list';
  if (name === 'propose_file_change') return 'project_file_proposal';
  return undefined;
}

function normalizeStatus(value: unknown): RunStatus {
  if (value === 'completed' || value === 'complete' || value === 'succeeded') return 'completed';
  if (value === 'failed' || value === 'error') return 'failed';
  if (value === 'cancelled' || value === 'canceled') return 'cancelled';
  if (value === 'running' || value === 'active' || value === 'pending' || value === 'queued' || value === 'in_progress') return 'running';
  return 'unknown';
}

function isTerminal(status: RunStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

function normalizeStep(value: unknown, index: number, interactionId: string): NormalizedStep {
  const raw = asRecord(value) ?? {};
  const rawStep = asRecord(raw.rawStep) ?? raw;
  const rawType = firstString([raw.type, rawTypeValue(rawStep)]) || 'unknown';
  const type = projectTraceType(firstString([raw.name, rawStep.name])) ?? normalizeType(rawType);
  const content = raw.content ?? raw.rawContent ?? rawStep.content ?? rawStep.text ?? rawStep.result ?? rawStep.output;
  const summary = firstString([raw.summary, rawStep.summary, safeText(content)]) || (
    type === 'project_file_read' ? 'Read a project file.'
      : type === 'project_file_list' ? 'Listed project files.'
        : type === 'project_file_proposal' ? 'Prepared a project file change for approval.'
    : type === 'code_execution' ? 'Executed code in the isolated sandbox.'
      : type === 'google_search' ? 'Searched the web from the sandbox.'
        : type === 'url_context' ? 'Read context from a URL.'
            : type === 'function_call' ? 'Called a project bridge tool.'
              : type === 'function_result' ? 'Received a project bridge result.'
          : type === 'narration' ? safeText(content)
            : type === 'final_output' ? 'Produced the final answer.'
            : type === 'reasoning' ? 'Reasoned about the task.'
              : 'Recorded an unclassified sandbox step.'
  );
  return {
    id: firstString([raw.id, rawStep.id]) || `${interactionId || 'antigravity'}-step-${index + 1}`,
    sequence: typeof raw.sequence === 'number' && Number.isFinite(raw.sequence) ? raw.sequence : index + 1,
    type,
    rawType,
    summary,
    content,
    rawStep,
  };
}

function toolStatusForStep(
  step: NormalizedStep,
  runStatus: RunStatus,
  resultStatuses: Map<string, ToolCall['status']>,
): ToolCall['status'] {
  if (step.type === 'function_result') {
    const result = asRecord(step.rawStep.result) ?? asRecord(step.content);
    const status = result?.ok === false ? 'failed' : result?.ok === true ? 'success' : undefined;
    const callId = firstString([step.rawStep.call_id, step.rawStep.callId, step.rawStep.id]);
    if (callId && status) resultStatuses.set(callId, status);
    if (status) return status;
  }
  if (step.type === 'function_call') {
    const callId = firstString([step.rawStep.call_id, step.rawStep.callId, step.rawStep.id]);
    const resultStatus = callId ? resultStatuses.get(callId) : undefined;
    if (resultStatus) return resultStatus;
    return runStatus === 'running' || runStatus === 'unknown' ? 'running' : 'failed';
  }
  return runStatus === 'running' || runStatus === 'unknown' ? 'running' : 'success';
}

function rawTypeValue(value: Record<string, unknown>): unknown {
  return value.type;
}

function normalizeError(value: unknown): NormalizedError | undefined {
  if (typeof value === 'string' && value.trim()) return { code: 'temporary_failure', message: value.trim() };
  const record = asRecord(value);
  if (!record) return undefined;
  const message = firstString([record.message, record.error, record.detail]);
  if (!message) return undefined;
  return { code: firstString([record.code, record.type]) || 'temporary_failure', message };
}

function conciseSummary(value: string, type: TraceType): string {
  const fallback = type === 'project_file_read' ? 'Read a project file.'
    : type === 'project_file_list' ? 'Listed project files.'
      : type === 'project_file_proposal' ? 'Prepared a project file change for approval.'
  : type === 'code_execution' ? 'Executed code in the isolated sandbox.'
    : type === 'google_search' ? 'Searched the web from the sandbox.'
      : type === 'url_context' ? 'Read context from a URL.'
        : type === 'narration' ? ''
          : type === 'final_output' ? 'Produced the final answer.'
          : type === 'reasoning' ? 'Reasoned about the task.'
            : 'Recorded an unclassified sandbox step.';
  if (!value || value.includes('<style>') || value.includes('<div')) return fallback;
  const colonIndex = value.indexOf(':');
  const detail = colonIndex >= 0 ? value.slice(colonIndex + 1).trim() : '';
  if (detail.startsWith('{') || detail.startsWith('[')) return fallback;
  return value.length > 220 ? `${value.slice(0, 217).trimEnd()}…` : value;
}

function normalizeTrace(value: unknown): NormalizedTrace {
  const root = asRecord(value) ?? {};
  const session = asRecord(root.session);
  const interactionId = firstString([root.interactionId, root.interaction_id]);
  const rawSteps = Array.isArray(root.steps) ? root.steps : Array.isArray(root.trace) ? root.trace : [];
  const steps = rawSteps.map((step, index) => normalizeStep(step, index, interactionId));
  const output = firstString([root.output, root.output_text, root.result]);
  const rawUsage = asRecord(root.usage);
  const usage = rawUsage
    && typeof rawUsage.inputTokens === 'number'
    && typeof rawUsage.outputTokens === 'number'
    && typeof rawUsage.totalTokens === 'number'
    ? {
      inputTokens: rawUsage.inputTokens,
      outputTokens: rawUsage.outputTokens,
      totalTokens: rawUsage.totalTokens,
      exact: rawUsage.exact !== false,
    }
    : undefined;
  const error = normalizeError(root.error);
  const proposal = asRecord(root.proposal) as ChangeProposal | undefined;
  const proposalHistory = Array.isArray(root.proposalHistory)
    ? root.proposalHistory.flatMap((item): ProposalHistoryEntry[] => {
      const entry = asRecord(item);
      if (
        !entry
        || typeof entry.revision !== 'number'
        || typeof entry.path !== 'string'
        || typeof entry.operation !== 'string'
        || (entry.status !== 'included' && entry.status !== 'superseded')
      ) return [];
      return [{
        revision: entry.revision,
        path: entry.path,
        ...(typeof entry.fromPath === 'string' ? { fromPath: entry.fromPath } : {}),
        operation: entry.operation,
        status: entry.status,
        ...(typeof entry.supersededBy === 'number' ? { supersededBy: entry.supersededBy } : {}),
      }];
    })
    : [];
  const normalizedStatus = normalizeStatus(root.status ?? session?.status);
  return {
    status: normalizedStatus === 'unknown' && error ? 'failed' : normalizedStatus,
    steps,
    output,
    interactionId,
    ...(proposal?.proposalId ? { proposal } : {}),
    ...(typeof root.proposalStatus === 'string' ? { proposalStatus: root.proposalStatus } : {}),
    ...(proposalHistory.length ? { proposalHistory } : {}),
    ...(usage ? { usage } : {}),
    ...(error ? { error } : {}),
  };
}

function failureForResponse(status: number, code?: string): FetchFailure {
  const normalized = `${code ?? ''}`.toLowerCase();
  if (status === 408 || status === 504 || normalized.includes('timeout')) {
    return { kind: 'timeout', message: 'The trace request timed out. Antigravity may still be finishing safely; try again in a moment.' };
  }
  if (status === 503 || normalized.includes('sandbox') || normalized.includes('provision')) {
    return { kind: 'sandbox', message: 'The isolated sandbox could not be provisioned. No files in your project were touched.' };
  }
  if (normalized.includes('tool') || normalized.includes('provider')) {
    return { kind: 'tool', message: 'An Antigravity tool failed before the trace could be read.' };
  }
  return { kind: 'generic', message: status === 404 ? 'This Antigravity session is no longer available.' : 'The Antigravity trace could not be loaded.' };
}

async function fetchTrace(sessionId: string, signal: AbortSignal): Promise<NormalizedTrace> {
  const response = await fetch(`/api/ai/antigravity/interactions/${encodeURIComponent(sessionId)}/trace`, {
    credentials: 'include',
    headers: { Accept: 'application/json' },
    signal,
  });
  if (!response.ok) {
    let code: string | undefined;
    try {
      const body = asRecord(await response.json());
      const error = asRecord(body?.error);
      code = firstString([body?.code, error?.code]);
    } catch {
      // An HTTP failure without a JSON body is still represented honestly below.
    }
    const failure = failureForResponse(response.status, code);
    throw Object.assign(new Error(failure.message), { failure });
  }
  return normalizeTrace(await response.json());
}

function failureForError(error: unknown): FetchFailure {
  const known = asRecord(error);
  const failure = asRecord(known?.failure);
  if (failure) {
    const kind = failure.kind;
    const message = failure.message;
    if ((kind === 'timeout' || kind === 'sandbox' || kind === 'tool' || kind === 'generic') && typeof message === 'string') {
      return { kind, message };
    }
  }
  return { kind: 'generic', message: 'The Antigravity trace could not be loaded. Check your connection and try again.' };
}

function typeLabel(type: TraceType): string {
  return type === 'project_file_read' ? 'Project file read'
    : type === 'project_file_list' ? 'Project file list'
      : type === 'project_file_proposal' ? 'Project change proposal'
  : type === 'code_execution' ? 'Code execution'
    : type === 'google_search' ? 'Google search'
      : type === 'url_context' ? 'URL context'
          : type === 'function_call' ? 'Project tool call'
            : type === 'function_result' ? 'Project tool result'
        : type === 'narration' ? 'Model progress update'
        : type === 'final_output' ? 'Final output'
          : type === 'reasoning' ? 'Internal reasoning'
            : 'Sandbox event';
}

function stepToolName(step: NormalizedStep): string {
  if (step.type === 'project_file_read') return 'read_project_file';
  if (step.type === 'project_file_list') return 'list_project_files';
  if (step.type === 'project_file_proposal') return 'propose_file_change';
  if (step.type === 'code_execution') return 'code_execution';
  if (step.type === 'google_search') return 'google_search';
  if (step.type === 'url_context') return 'url_context';
  const raw = sourceRecord(step);
  return firstString([raw.name, raw.tool, step.type]);
}

function stepToolArgs(step: NormalizedStep): unknown {
  const raw = sourceRecord(step);
  const content = contentRecord(step);
  return raw.arguments ?? raw.args ?? raw.input ?? content.arguments ?? content.args;
}

function stepToolResult(step: NormalizedStep): string {
  const raw = sourceRecord(step);
  const content = contentRecord(step);
  return firstString([raw.result, raw.output, content.result, content.output, safeText(step.content)]);
}

function sourceRecord(step: NormalizedStep): Record<string, unknown> {
  return step.rawStep;
}

function contentRecord(step: NormalizedStep): Record<string, unknown> {
  return asRecord(step.content) ?? {};
}

function narrativeItemsForTrace(
  trace: NormalizedTrace,
  status: RunStatus,
  failure: FetchFailure | undefined,
  onRetry: () => void,
  onDone?: () => void,
  task = 'Antigravity run',
): NarrativeItem[] {
  const statusSentence = failure
    ? 'The run stopped safely. No unapproved project changes were applied.'
    : status === 'cancelled'
      ? 'The run was cancelled. No unapproved project changes were applied.'
      : status === 'running' || status === 'unknown' || status === 'idle'
        ? 'Antigravity is working in the isolated sandbox. Project changes remain behind approval.'
        : trace.proposal
          ? 'The proposal is ready for review. Nothing has been applied.'
          : 'Antigravity finished without writing unapproved project changes.';
  const items: NarrativeItem[] = [{
    kind: 'user',
    id: `${trace.interactionId || 'antigravity'}-request`,
    text: task,
  }, {
    kind: 'custom',
    id: `${trace.interactionId || 'antigravity'}-status`,
    content: <p className="narrative-beat" data-testid="status-antigravity-approval">{statusSentence}</p>,
  }];
  const steps = [...trace.steps].sort((left, right) => left.sequence - right.sequence);
  const resultStatuses = new Map<string, ToolCall['status']>();
  steps
    .filter((step) => step.type === 'function_result')
    .forEach((step) => toolStatusForStep(step, status, resultStatuses));
  const finalStep = [...steps].reverse().find((step) => step.type === 'final_output');
  const finalOutput = trace.output.trim() || (finalStep ? safeText(finalStep.content) : '');
  let pendingToolSteps: NormalizedStep[] = [];
  const flushToolSteps = () => {
    if (!pendingToolSteps.length) return;
    const calls: ToolCall[] = pendingToolSteps.map((step) => ({
      id: step.id,
      tool: stepToolName(step),
      label: typeLabel(step.type),
      status: toolStatusForStep(step, status, resultStatuses),
      summary: conciseSummary(step.summary, step.type),
      args: stepToolArgs(step),
      result: stepToolResult(step),
    }));
    items.push({
      kind: 'actions',
      id: `${trace.interactionId || 'antigravity'}-actions-${pendingToolSteps[0]!.sequence}`,
      label: 'Sandbox and project actions',
      note: `${calls.length} trace event${calls.length === 1 ? '' : 's'} reported by the isolated run.`,
      calls,
    });
    pendingToolSteps = [];
  };
  for (const step of steps) {
    if (step.type === 'reasoning') continue;
    if (step.type === 'narration' || step.type === 'final_output') {
      flushToolSteps();
      const text = safeText(step.content) || (step.type === 'narration' ? step.summary : '');
      if (text && text.trim() !== finalOutput.trim()) {
        items.push({ kind: 'beat', id: step.id, text });
      }
      continue;
    }
    pendingToolSteps.push(step);
  }
  flushToolSteps();
  if (trace.proposalHistory?.length) {
    const paths = new Set(trace.proposalHistory.filter((entry) => entry.status === 'included').map((entry) => entry.path));
    items.push({
      kind: 'custom',
      id: `${trace.interactionId || 'antigravity'}-proposal-history`,
      content: <details className="narrative-inline-details" data-testid="list-antigravity-proposal-history">
        <summary>{trace.proposalHistory.length} draft revision{trace.proposalHistory.length === 1 ? '' : 's'} · {paths.size} included path{paths.size === 1 ? '' : 's'}</summary>
        <div>{trace.proposalHistory.map((entry) => <p key={entry.revision}>
          Revision {entry.revision}: <code>{entry.path}</code> · {entry.operation} · {entry.status === 'superseded' ? `Superseded${entry.supersededBy ? ` by revision ${entry.supersededBy}` : ''}` : trace.proposal ? 'Included in proposal' : 'Current draft'}
          {entry.fromPath && <span> · renamed from <code>{entry.fromPath}</code></span>}
        </p>)}</div>
      </details>,
    });
  }
  trace.proposal?.files.forEach((file, index) => items.push({
    kind: 'edit',
    id: `${trace.interactionId || 'antigravity'}-edit-${index}`,
    file,
  }));
  if (failure || trace.error) {
    const errorFailure = failure ?? {
      kind: 'generic' as const,
      message: trace.error?.message ?? 'The Antigravity run returned an error.',
    };
    items.push({
      kind: 'custom',
      id: `${trace.interactionId || 'antigravity'}-error`,
      content: <div className="narrative-inline-error" role="alert" data-testid="antigravity-error">
        <strong>{errorFailure.kind === 'timeout' ? 'Trace timed out' : errorFailure.kind === 'sandbox' ? 'Sandbox unavailable' : errorFailure.kind === 'tool' ? 'Tool failure' : 'Trace unavailable'}</strong>
        <p>{errorFailure.message}</p>
        <button type="button" className="narrative-inline-action" onClick={onRetry} data-testid="button-antigravity-retry">Retry trace</button>
      </div>,
    });
  }
  if (onDone && status === 'completed') {
    items.push({
      kind: 'custom',
      id: `${trace.interactionId || 'antigravity'}-done`,
      content: <button type="button" className="narrative-inline-action" onClick={onDone} data-testid="button-antigravity-done">Return to chat</button>,
    });
  }
  return items;
}

export default function AntigravityPanel({ sessionId, task, projectName = 'Current project', onDone, onProposal, children }: AntigravityPanelProps) {
  const [state, setState] = useState<TraceState>({ trace: { status: 'idle', steps: [], output: '', interactionId: '' }, loading: true });
  const [retryKey, setRetryKey] = useState(0);
  const inFlightRef = useRef(false);
  const reportedProposalRef = useRef('');

  useEffect(() => {
    const controller = new AbortController();
    let interval: number | undefined;
    let disposed = false;

    const poll = async () => {
      if (disposed || inFlightRef.current) return;
      inFlightRef.current = true;
      try {
        const trace = await fetchTrace(sessionId, controller.signal);
        if (disposed) return;
        setState({ trace, loading: false });
        if (trace.proposal?.proposalId && trace.proposal.proposalId !== reportedProposalRef.current) {
          reportedProposalRef.current = trace.proposal.proposalId;
          onProposal?.(trace.proposal);
        }
        if (isTerminal(trace.status) || trace.error) {
          if (interval !== undefined) window.clearInterval(interval);
        }
      } catch (error) {
        if (disposed || controller.signal.aborted) return;
        setState((current) => ({ ...current, loading: false, failure: failureForError(error) }));
        if (interval !== undefined) window.clearInterval(interval);
      } finally {
        inFlightRef.current = false;
      }
    };

    interval = window.setInterval(() => void poll(), 700);
    void poll();
    return () => {
      disposed = true;
      controller.abort();
      if (interval !== undefined) window.clearInterval(interval);
      inFlightRef.current = false;
    };
  }, [onProposal, sessionId, retryKey]);

  const retry = () => {
    setState((current) => ({ ...current, loading: true, failure: undefined }));
    setRetryKey((key) => key + 1);
  };
  const trace = state.trace;
  const error = trace.error;
  const failure = state.failure ?? (error ? {
    kind: error.code.toLowerCase().includes('timeout') ? 'timeout' as const
      : error.code.toLowerCase().includes('sandbox') || error.code.toLowerCase().includes('provision') ? 'sandbox' as const
        : error.code.toLowerCase().includes('tool') || error.code.toLowerCase().includes('provider') ? 'tool' as const
          : 'generic' as const,
    message: error.message,
  } : undefined);
  const status: RunStatus = failure ? 'failed' : state.loading && trace.status === 'idle' ? 'running' : trace.status;
  const summaryStatus: NarrativeRunData['status'] = status === 'completed'
    ? 'completed'
    : status === 'failed' ? 'failed'
      : status === 'cancelled' ? 'cancelled'
        : status === 'running' ? 'running' : 'waiting';
  const resultStatuses = new Map<string, ToolCall['status']>();
  trace.steps.filter((step) => step.type === 'function_result').forEach((step) => toolStatusForStep(step, status, resultStatuses));
  const stageSteps = [...trace.steps]
    .sort((left, right) => left.sequence - right.sequence)
    .filter((step) => step.type !== 'reasoning' && step.type !== 'narration' && step.type !== 'final_output');
  const stages: Stage[] = stageSteps.map((step, index, allSteps) => {
    const callStatus = toolStatusForStep(step, status, resultStatuses);
    const stageStatus: Stage['status'] = callStatus === 'success'
      ? 'complete'
      : callStatus === 'failed' ? 'failed'
        : callStatus === 'running' ? 'active' : index === allSteps.length - 1 && status === 'running' ? 'active' : 'pending';
    return {
      id: step.id,
      label: typeLabel(step.type),
      status: stageStatus,
      detail: conciseSummary(step.summary, step.type),
    };
  });
  const items = narrativeItemsForTrace(trace, status, failure, retry, onDone, task);
  const finalStep = [...trace.steps].reverse().find((step) => step.type === 'final_output');
  const finalOutput = trace.output.trim() || (finalStep ? safeText(finalStep.content) : '');
  return <div data-testid="panel-antigravity">
    <NarrativeRun
      run={{
        id: trace.interactionId || sessionId,
        project: projectName,
        mode: 'Antigravity',
        title: task,
        started: 'Isolated sandbox',
        status: summaryStatus,
        items,
        stages,
        summary: finalOutput || undefined,
        summaryTitle: 'Antigravity final response',
      }}
      handoff={children}
    />
  </div>;
}