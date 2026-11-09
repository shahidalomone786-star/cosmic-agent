import type { ReactNode } from 'react';
import { CircleAlert, ShieldCheck } from 'lucide-react';
import type { ChangeProposal } from '@workspace/api-client-react';
import { NarrativeRun, type NarrativeItem } from './components/narrative-run';
import type { Stage, ToolCall } from './components/agent-ui-foundation';

type RufloActivity = {
  id: string;
  label: string;
  status: 'active' | 'complete' | 'failed';
  timestamp: string;
  narration?: string;
};

type RufloAgent = {
  id: string;
  role: string;
  status: 'idle' | 'active' | 'complete' | 'failed';
};
type RufloWorkingAgent = RufloAgent & { status: Exclude<RufloAgent['status'], 'idle'> };

type SafeRufloSession = {
  id: string;
  task: string;
  intent: 'creation' | 'modification' | 'informational';
  status: 'running' | 'waiting' | 'completed' | 'failed';
  phase: string;
  currentLabel: string;
  currentAgent: string;
  activity: RufloActivity[];
  affectedFiles: string[];
  proposalStatus: 'not-created' | 'ready' | 'applied' | 'completed';
  validationStatus: 'not-run' | 'pass' | 'fail' | 'not-verified';
  error?: { code: string; message: string };
  recoveryAttempts: number;
  maxRecoveryAttempts: number;
  validation?: { status: 'pass' | 'fail' | 'not-verified'; summary: string };
  workflowMessage?: string;
  proposal?: ChangeProposal;
  informationalResult?: { summary: string; files: string[]; context: string };
  capability: string;
  routing: {
    primary: { provider: string; model: string };
    reason: string;
  };
  usage: { totalTokens: number };
  agents: RufloAgent[];
  createdAt: string;
  updatedAt: string;
};

export type RufloConnectionState = 'connecting' | 'live' | 'reconnecting' | 'closed' | 'unauthorized';
type RecordValue = Record<string, unknown>;

const isRecord = (value: unknown): value is RecordValue => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const asRecord = (value: unknown): RecordValue => isRecord(value) ? value : {};
const asString = (value: unknown, fallback = '') => typeof value === 'string' ? value : fallback;
const asNumber = (value: unknown, fallback = 0) => typeof value === 'number' && Number.isFinite(value) ? value : fallback;
const asRecords = (value: unknown) => Array.isArray(value) ? value.filter(isRecord) : [];
const asStrings = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
const oneOf = <T extends string>(value: unknown, values: readonly T[], fallback: T): T =>
  typeof value === 'string' && values.includes(value as T) ? value as T : fallback;

const activityStatuses = ['active', 'complete', 'failed'] as const;
const agentStatuses = ['idle', 'active', 'complete', 'failed'] as const;
const sessionStatuses = ['running', 'waiting', 'completed', 'failed'] as const;
const proposalStatuses = ['not-created', 'ready', 'applied', 'completed'] as const;
const validationStatuses = ['not-run', 'pass', 'fail', 'not-verified'] as const;
const validationDetailStatuses = ['pass', 'fail', 'not-verified'] as const;

export function normalizeRufloSession(input: unknown): SafeRufloSession {
  const source = asRecord(input);
  const activity = asRecords(source.activity).map((item, index) => ({
    id: asString(item.id, `activity-${index}`),
    label: asString(item.label, 'Ruflo update'),
    status: oneOf(item.status, activityStatuses, 'active'),
    timestamp: asString(item.timestamp, new Date(0).toISOString()),
    narration: typeof item.narration === 'string' ? item.narration : undefined,
  }));
  const agents = asRecords(source.agents).map((item, index) => ({
    id: asString(item.id, `agent-${index}`),
    role: asString(item.role, 'Ruflo agent'),
    status: oneOf(item.status, agentStatuses, 'idle'),
  }));
  const routing = asRecord(source.routing);
  const primary = asRecord(routing.primary);
  const usage = asRecord(source.usage);

  return {
    id: asString(source.id),
    task: asString(source.task, 'Ruflo task'),
    intent: oneOf(source.intent, ['creation', 'modification', 'informational'] as const, 'modification'),
    status: oneOf(source.status, sessionStatuses, 'running'),
    phase: asString(source.phase, 'inspecting'),
    currentLabel: asString(source.currentLabel, 'Planning'),
    currentAgent: asString(source.currentAgent, 'Ruflo Manager'),
    activity,
    affectedFiles: asStrings(source.affectedFiles),
    proposalStatus: oneOf(source.proposalStatus, proposalStatuses, 'not-created'),
    validationStatus: oneOf(source.validationStatus, validationStatuses, 'not-run'),
    error: isRecord(source.error)
      ? { code: asString(source.error.code, 'ruflo_error'), message: asString(source.error.message, 'The Ruflo session reported an error.') }
      : undefined,
    recoveryAttempts: asNumber(source.recoveryAttempts),
    maxRecoveryAttempts: asNumber(source.maxRecoveryAttempts),
    validation: isRecord(source.validation)
      ? { status: oneOf(source.validation.status, validationDetailStatuses, 'not-verified'), summary: asString(source.validation.summary, 'Validation details unavailable.') }
      : undefined,
    workflowMessage: typeof source.workflowMessage === 'string' ? source.workflowMessage : undefined,
    proposal: isRecord(source.proposal) ? source.proposal as unknown as ChangeProposal : undefined,
    informationalResult: isRecord(source.informationalResult)
      ? {
        summary: asString(source.informationalResult.summary),
        files: asStrings(source.informationalResult.files),
        context: asString(source.informationalResult.context),
      }
      : undefined,
    capability: asString(source.capability, 'bounded execution'),
    routing: {
      primary: { provider: asString(primary.provider, 'unknown'), model: asString(primary.model, 'unknown') },
      reason: asString(routing.reason, 'Provider route details unavailable.'),
    },
    usage: {
      totalTokens: asNumber(usage.totalTokens, asNumber(usage.inputTokens) + asNumber(usage.outputTokens)),
    },
    agents,
    createdAt: asString(source.createdAt, new Date(0).toISOString()),
    updatedAt: asString(source.updatedAt, new Date(0).toISOString()),
  };
}

const pipelineRoles = ['Planner', 'Coder', 'Reviewer', 'Validator', 'Fixer'];
const humanize = (value: string) => value.replaceAll('_', ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());

function stageForLabel(label: string, currentAgent: string): string {
  const normalized = label.toLowerCase();
  if (normalized.includes('plan') || normalized.includes('inspect')) return 'Planner';
  if (normalized.includes('code') || normalized.includes('proposal') || normalized.includes('read') || normalized.includes('search')) return 'Coder';
  if (normalized.includes('review')) return 'Reviewer';
  if (normalized.includes('validat') || normalized.includes('test')) return 'Validator';
  if (normalized.includes('fix') || normalized.includes('recover')) return 'Fixer';
  return currentAgent;
}

export function RufloActivityPanel({ session, connection, projectName = 'Current project', children }: {
  session: unknown;
  connection: RufloConnectionState;
  projectName?: string;
  children?: ReactNode;
}) {
  const rawSession = asRecord(session);
  if (!asString(rawSession.id)) {
    return <p className="narrative-beat" data-testid="panel-ruflo-activity">Waiting for Ruflo session data.</p>;
  }

  const current = normalizeRufloSession(session);
  const agents = current.agents.filter((agent) => pipelineRoles.includes(agent.role));
  const stages: Stage[] = pipelineRoles.map((role) => {
    const agent = agents.find((candidate) => candidate.role === role);
    const related = current.activity.filter((item) => stageForLabel(item.label, current.currentAgent) === role);
    const status: Stage['status'] = agent?.status === 'failed' || related.some((item) => item.status === 'failed')
      ? 'failed'
      : agent?.status === 'complete' || related.length > 0 && related.every((item) => item.status === 'complete')
        ? 'complete'
        : agent?.status === 'active' || current.currentAgent === role ? 'active' : 'pending';
    return {
      id: role.toLowerCase(),
      label: role,
      status,
      detail: current.currentAgent === role ? current.currentLabel : `${role} stage reported by the Ruflo runtime.`,
      meta: role === 'Fixer' ? `${current.recoveryAttempts}/${current.maxRecoveryAttempts} recovery attempts` : undefined,
    };
  });
  const calls: ToolCall[] = current.activity.map((item) => ({
    id: item.id,
    tool: item.label,
    label: item.label,
    status: item.status === 'complete' ? 'success' : item.status === 'failed' ? 'failed' : 'running',
    summary: item.status === 'complete' ? 'Completed according to the Ruflo runtime.' : item.status === 'failed' ? 'Stopped with a server-reported failure.' : 'In progress according to the Ruflo runtime.',
    args: { stage: stageForLabel(item.label, current.currentAgent) },
    timestamp: item.timestamp,
  }));
  const status: 'running' | 'waiting' | 'completed' | 'failed' = current.status;
  const approvalMessage = current.workflowMessage ?? (current.phase === 'waiting_approval'
    ? 'The proposal is held at the server approval boundary. Nothing has been applied.'
    : current.phase === 'completed'
      ? 'Reviewer and validator both passed. Ruflo completed safely.'
      : current.status === 'failed'
        ? 'The session stopped safely. No further changes will be attempted.'
        : 'Ruflo is gathering project evidence. Changes remain behind approval.');
  const items: NarrativeItem[] = [{
    kind: 'user',
    id: `${current.id}-start`,
    text: current.task,
    timestamp: current.createdAt,
  }];
  const proposalNarrative = current.proposal?.narrative ?? [];
  const pushProposalNarrative = (stage: 'context_inspection' | 'proposal_preparation') => {
    proposalNarrative.filter((beat) => beat.stage === stage).forEach((beat, index) => {
      items.push({
        kind: 'beat',
        id: `${current.id}-coder-${stage}-${index}`,
        text: beat.text,
      });
    });
  };
  let coderNarrativeShown = false;
  const addCoderNarrative = () => {
    if (coderNarrativeShown) return;
    pushProposalNarrative('context_inspection');
    pushProposalNarrative('proposal_preparation');
    coderNarrativeShown = true;
  };
  current.activity.forEach((activity) => {
    if (
      !coderNarrativeShown &&
      (stageForLabel(activity.label, current.currentAgent) === 'Reviewer' ||
        stageForLabel(activity.label, current.currentAgent) === 'Validator')
    ) addCoderNarrative();
    const call = calls.find((candidate) => candidate.id === activity.id);
    if (call) items.push({
      kind: 'actions',
      id: `${activity.id}-record`,
      label: activity.label,
      note: 'Server-recorded Ruflo stage.',
      calls: [call],
    });
    if (activity.narration) {
      items.push({ kind: 'beat', id: `${activity.id}-narration`, text: activity.narration });
    }
    if (!coderNarrativeShown && activity.label === 'Coding') addCoderNarrative();
  });
  if (!coderNarrativeShown) addCoderNarrative();
  const subagents = agents
    .filter((agent): agent is RufloWorkingAgent => agent.status !== 'idle')
    .map((agent) => ({
      id: agent.id,
      role: agent.role,
      status: agent.status,
      activities: current.activity
        .filter((activity) => stageForLabel(activity.label, current.currentAgent) === agent.role)
        .map((activity) => ({
          id: activity.id,
          label: activity.label,
          status: activity.status,
        })),
    }));
  if (subagents.length) items.push({
    kind: 'subagents',
    id: `${current.id}-subagents`,
    agents: subagents,
  });
  current.proposal?.files.forEach((file, index) => items.push({
    kind: 'edit',
    id: `${current.id}-edit-${index}`,
    file,
  }));
  if (current.validation) {
    items.push({
      kind: 'reasoning',
      id: `${current.id}-validation`,
      title: 'Validation result',
      summary: `${humanize(current.validation.status)} · ${current.validation.summary}`,
      content: current.validation.summary,
    });
  }
  if (current.informationalResult) {
    items.push({ kind: 'beat', id: `${current.id}-findings`, text: current.informationalResult.summary });
    if (current.informationalResult.files.length || current.informationalResult.context) {
      items.push({
        kind: 'custom',
        id: `${current.id}-evidence`,
        content: <div className="narrative-evidence" aria-label="Repository findings">
          {current.informationalResult.files.length > 0 && <p>{current.informationalResult.files.join(' · ')}</p>}
          {current.informationalResult.context && <details><summary>Read repository evidence</summary><pre>{current.informationalResult.context}</pre></details>}
        </div>,
      });
    }
  }
  items.push({
    kind: 'custom',
    id: `${current.id}-safety`,
    content: <p className="narrative-beat" data-testid="status-ruflo-approval"><ShieldCheck size={13} aria-hidden="true" /> {approvalMessage}</p>,
  });
  if (current.error) {
    items.push({
      kind: 'custom',
      id: `${current.id}-error`,
      content: <p className="narrative-beat" role="alert"><CircleAlert size={13} aria-hidden="true" /> {current.error.code}: {current.error.message}</p>,
    });
  }
  const proposalSummary = current.proposal?.finalSummary?.length
    ? current.proposal.finalSummary.map((point, index) => `${index + 1}. ${point}`).join('\n')
    : current.proposal?.explanation || current.proposal?.summary;
  const summary = proposalSummary
    ? proposalSummary
    : current.status === 'failed'
      ? current.error?.message ?? current.workflowMessage ?? 'The pipeline stopped safely and retained its reported evidence.'
      : current.status === 'completed' ? current.workflowMessage : undefined;

  return <div data-testid="panel-ruflo-activity">
    <NarrativeRun
      run={{
        id: current.id,
        project: projectName,
        mode: 'Ruflo',
        title: current.task,
         started: connection === 'live' ? 'Live updates connected' : connection === 'connecting' ? 'Connecting to live updates' : connection === 'reconnecting' ? 'Reconnecting to live updates' : connection === 'unauthorized' ? 'Live updates unavailable' : 'Live updates closed',
        status,
        items,
        stages,
        summary,
        summaryTitle: current.status === 'completed' ? 'Ruflo run completed' : 'Ruflo run stopped safely',
      }}
      handoff={children}
    />
  </div>;
}