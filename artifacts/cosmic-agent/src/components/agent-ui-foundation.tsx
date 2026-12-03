import React, { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Activity,
  BookOpen,
  Brain,
  Camera,
  CircleAlert,
  CircleCheck,
  Eye,
  FilePen,
  FilePlus,
  FlaskConical,
  FolderOpen,
  History,
  ListChecks,
  PencilLine,
  Play,
  Search,
  Square,
  SquareTerminal,
  Timer,
  Trash2,
  Undo2,
} from 'lucide-react';
import { AnimatedIcon, AppIcon, resolveToolSemanticIcon, type SemanticIconName } from '../icons';
import {
  ErenActiveWaveAnimation,
  TitanThemeIcon,
  normalizeTitanName,
  type TitanIconName,
} from './eren-branding';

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

const ICON_KIND_TO_SEMANTIC: Record<IconKind, SemanticIconName> = {
  read: 'tools.read',
  list: 'tools.list',
  search: 'tools.search',
  edit: 'tools.edit',
  create: 'tools.create',
  delete: 'tools.delete',
  rename: 'tools.rename',
  command: 'tools.command',
  process: 'tools.process',
  plan: 'tools.plan',
  thinking: 'tools.thinking',
  preview: 'tools.preview',
  screenshot: 'tools.screenshot',
  test: 'tools.test',
  undo: 'tools.undo',
  checkpoint: 'tools.checkpoint',
  error: 'states.error',
  done: 'states.success',
  stop: 'chrome.stop',
  resume: 'chrome.play',
  time: 'chrome.clock',
};

export function semanticForToolAction(tool?: string, kind?: string): SemanticIconName | undefined {
  if (tool) {
    const normalized = tool.trim().toLowerCase();
    const resolved = resolveToolSemanticIcon(normalized);
    if (resolved !== 'tools.process' || normalized.includes('process') || normalized.includes('proc')) {
      return resolved;
    }
  }
  if (kind && kind in ICON_KIND_TO_SEMANTIC) {
    return ICON_KIND_TO_SEMANTIC[kind as IconKind];
  }
  return undefined;
}

export function extractTitanNameFromCall(
  call: Pick<ToolCall, 'tool' | 'args' | 'result'>,
): TitanIconName | undefined {
  if ((call.tool ?? '').toLowerCase() !== 'summon_titan') return undefined;
  const argsRec = asRecord(call.args);
  const fromArgs = normalizeTitanName(argsRec?.titan_name);
  if (fromArgs) return fromArgs;
  const resultRec = parseResultRecord(call.result);
  return normalizeTitanName(resultRec?.titan_name);
}

export function ToolIcon({
  kind,
  tool,
  titanName,
  status,
  size = 16,
  strokeWidth = 1.5,
  className,
  ...props
}: {
  kind: string;
  tool?: string;
  titanName?: string;
  status?: AgentUiStatus;
  size?: number;
  strokeWidth?: number;
  className?: string;
}): ReactNode {
  const resolvedTitan = normalizeTitanName(titanName);
  if (resolvedTitan) {
    if (status === 'running') {
      const waveSize = Math.max(24, Math.round(size * 1.75));
      return (
        <span
          className="tool-icon-wave-host"
          data-testid="tool-icon-active-wave"
          style={{ width: size, height: size }}
        >
          <span
            className="tool-icon-wave-overlay"
            data-testid="eren-tool-wave-animation"
            aria-hidden="true"
          >
            <ErenActiveWaveAnimation size={waveSize} />
          </span>
          <TitanThemeIcon
            titanName={resolvedTitan}
            size={size}
            className={className ? `tool-icon-active-glyph ${className}` : 'tool-icon-active-glyph'}
          />
        </span>
      );
    }
    return <TitanThemeIcon titanName={resolvedTitan} size={size} className={className} />;
  }

  const semantic = semanticForToolAction(tool, kind);
  if (!semantic) {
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
  if (status === 'running') {
    const waveSize = Math.max(24, Math.round(size * 1.75));
    return (
      <span
        className="tool-icon-wave-host"
        data-testid="tool-icon-active-wave"
        style={{ width: size, height: size }}
      >
        <span
          className="tool-icon-wave-overlay"
          data-testid="eren-tool-wave-animation"
          aria-hidden="true"
        >
          <ErenActiveWaveAnimation size={waveSize} />
        </span>
        <AppIcon
          name={semantic}
          size={size}
          strokeWidth={strokeWidth}
          className={className ? `tool-icon-active-glyph ${className}` : 'tool-icon-active-glyph'}
          {...props}
        />
      </span>
    );
  }
  return <AppIcon name={semantic} size={size} strokeWidth={strokeWidth} className={className} {...props} />;
}

export function iconKindForTool(tool: string): IconKind | undefined {
  const name = (tool ?? '').toLowerCase();
  if (name === 'summon_titan') return 'plan';
  if (name === 'multi_edit') return 'edit';
  if (name === 'code_outline') return 'read';
  if (name === 'find_references') return 'search';
  if (name === 'get_diagnostics') return 'test';
  if (name === 'review_changes') return 'checkpoint';
  if (name === 'git_inspect') return 'process';
  if (name === 'web_fetch') return 'read';
  if (name === 'web_search') return 'search';
  if (name === 'ask_user') return 'time';
  if (name === 'update_project_notes') return 'plan';
  if (name === 'preview_interact' || name === 'cloud_browser') return 'preview';
  if (name === 'mobile_autonomy_task') return 'plan';
  if (name === 'get_design_dna' || name === 'get_visual_asset' || name === 'list_attached_assets') return 'read';
  if (name === 'establish_design_dna' || name === 'plan_visual_install') return 'plan';
  if (name === 'run_visual_qa') return 'preview';
  if (name === 'run_functional_qa') return 'test';
  if (name === 'search_visual_assets') return 'search';
  if (name === 'apply_visual_install') return 'create';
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
  const ms = Number.isFinite(durationMs) ? (durationMs ?? 0) : 0;
  const totalSeconds = ms / 1000;
  if (totalSeconds < 60) {
    const seconds = Math.round(totalSeconds * 10) / 10;
    return `${seconds} s`;
  }
  const totalSecondsRounded = Math.round(totalSeconds);
  const minutes = Math.floor(totalSecondsRounded / 60);
  const seconds = totalSecondsRounded % 60;
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function parseResultRecord(result?: unknown): Record<string, unknown> | undefined {
  if (!result) return undefined;
  if (typeof result === 'object' && !Array.isArray(result)) {
    return result as Record<string, unknown>;
  }
  if (typeof result === 'string') {
    const trimmed = result.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        // ignore non-JSON string
      }
    }
  }
  return undefined;
}

export function inferToolCallKind(tool: string): NonNullable<ToolCall['kind']> | undefined {
  const iconKind = iconKindForTool(tool);
  if (iconKind === 'read' || iconKind === 'search' || iconKind === 'edit' || iconKind === 'create' || iconKind === 'rename' || iconKind === 'delete' || iconKind === 'command' || iconKind === 'preview' || iconKind === 'plan' || iconKind === 'error') {
    return iconKind;
  }
  if (iconKind === 'screenshot') return 'preview';
  if (iconKind === 'test' || iconKind === 'process') return 'command';
  return undefined;
}

function quoteSearchQuery(raw: string): string {
  const trimmed = raw.trim();
  if ((trimmed.startsWith("'") && trimmed.endsWith("'")) || (trimmed.startsWith('"') && trimmed.endsWith('"'))) {
    return trimmed;
  }
  return `'${trimmed}'`;
}

export function toolCallHumanLine(call: ToolCall): string {
  const { target, summary, durationMs, args, result, error, diffFile } = call;
  const kind = call.kind ?? (error || call.status === 'failed' ? 'error' : inferToolCallKind(call.tool));
  const argsRec = asRecord(args);
  const resultRec = parseResultRecord(result);
  const dur = durationMs != null ? ` ${formatDurationMs(durationMs)}` : '';
  const withDur = (text: string) => text + dur;

  const exitCode =
    typeof argsRec?.exitCode === 'number'
      ? argsRec.exitCode
      : typeof resultRec?.exitCode === 'number'
        ? resultRec.exitCode
        : undefined;
  const passed =
    typeof argsRec?.passed === 'number'
      ? argsRec.passed
      : typeof resultRec?.passed === 'number'
        ? resultRec.passed
        : undefined;

  const toolNameLower = (call.tool ?? '').toLowerCase();
  const isErrored = Boolean(error || call.status === 'failed' || call.kind === 'error');
  if (toolNameLower === 'run_functional_qa' && (!isErrored || Boolean(resultRec?.functionalQaReport) || typeof resultRec?.status === 'string')) {
    const scopeTarget =
      (typeof argsRec?.target === 'string' && argsRec.target.trim()) ||
      (typeof argsRec?.scope === 'string' && argsRec.scope.trim() !== 'full_app' ? argsRec.scope.trim() : '') ||
      target ||
      '';
    const head = scopeTarget ? `Functional QA ${scopeTarget}` : 'Functional QA';
    if (call.status === 'running' && !isErrored) {
      return withDur(summary ? `Running ${head} · ${summary}` : `Running ${head}`);
    }
    const reportRec = asRecord(resultRec?.functionalQaReport) ?? resultRec;
    const verStatus =
      typeof reportRec?.verification_status === 'string' ? reportRec.verification_status : undefined;
    const reportStatus = typeof reportRec?.status === 'string' ? reportRec.status : undefined;
    if (verStatus === 'NOT_VERIFIED') {
      return withDur(`${head} (not verified)`);
    }
    const suites = Array.isArray(reportRec?.test_suites) ? reportRec.test_suites : [];
    let totalPassed = 0;
    let totalFailed = 0;
    for (const s of suites) {
      const sRec = asRecord(s);
      if (typeof sRec?.passed_count === 'number') totalPassed += sRec.passed_count;
      if (typeof sRec?.failed_count === 'number') totalFailed += sRec.failed_count;
    }
    const failureCount = Array.isArray(reportRec?.failures) ? reportRec.failures.length : totalFailed;
    if (reportStatus === 'passed') {
      const total = totalPassed + totalFailed;
      return withDur(
        total > 0
          ? `${head} (passed · ${total} ${total === 1 ? 'test' : 'tests'} · ${verStatus ?? 'REAL'})`
          : `${head} (passed · ${verStatus ?? 'REAL'})`,
      );
    }
    if (reportStatus === 'failed' || reportStatus === 'partial' || reportStatus === 'blocked') {
      const parts: string[] = [reportStatus];
      if (failureCount > 0) parts.push(`${failureCount} ${failureCount === 1 ? 'failure' : 'failures'}`);
      if (verStatus) parts.push(verStatus);
      return withDur(`${head} (${parts.join(' · ')})`);
    }
    if (!isErrored) {
      return withDur(head);
    }
  }
  if (!isErrored) {
    if (toolNameLower === 'multi_edit') {
      const filesArr = Array.isArray(resultRec?.editedFiles)
        ? resultRec.editedFiles
        : Array.isArray(resultRec?.files)
          ? resultRec.files
          : undefined;
      const editCount = Array.isArray(argsRec?.edits) ? argsRec.edits.length : undefined;
      if (filesArr && filesArr.length > 0) {
        return withDur(`Multi-edited ${filesArr.length} ${filesArr.length === 1 ? 'file' : 'files'}`);
      }
      if (editCount != null) {
        return withDur(`Multi-edit (${editCount} edits)`);
      }
      return withDur(target ? `Multi-edited ${target}` : 'Multi-edit');
    }
    if (toolNameLower === 'code_outline') {
      const symbolCount = Array.isArray(resultRec?.symbols) ? resultRec.symbols.length : undefined;
      const base = target ? `Outlined ${target}` : 'Code outline';
      return withDur(symbolCount != null ? `${base} (${symbolCount} symbols)` : base);
    }
    if (toolNameLower === 'find_references') {
      const sym = typeof argsRec?.symbol === 'string' ? argsRec.symbol.trim() : '';
      const total =
        typeof resultRec?.total_matches === 'number'
          ? resultRec.total_matches
          : typeof resultRec?.total === 'number'
            ? resultRec.total
            : Array.isArray(resultRec?.matches)
              ? resultRec.matches.length
              : Array.isArray(resultRec?.references)
                ? resultRec.references.length
                : undefined;
      const head = sym ? `Found references for ${quoteSearchQuery(sym)}` : 'Find references';
      return withDur(total != null ? `${head} (${total} ${total === 1 ? 'match' : 'matches'})` : head);
    }
    if (toolNameLower === 'get_diagnostics') {
      const total =
        typeof resultRec?.errorCount === 'number'
          ? resultRec.errorCount
          : typeof resultRec?.total === 'number'
            ? resultRec.total
            : Array.isArray(resultRec?.diagnostics)
              ? resultRec.diagnostics.length
              : undefined;
      if (total != null) {
        return withDur(total === 0 ? 'Diagnostics: clean (0 issues)' : `Diagnostics: ${total} ${total === 1 ? 'issue' : 'issues'}`);
      }
      return withDur(summary ? `Diagnostics (${summary})` : 'Running diagnostics');
    }
    if (toolNameLower === 'review_changes') {
      const filesArr = Array.isArray(resultRec?.files) ? resultRec.files : undefined;
      const totalAdded = typeof resultRec?.totalAdded === 'number' ? resultRec.totalAdded : undefined;
      const totalRemoved = typeof resultRec?.totalRemoved === 'number' ? resultRec.totalRemoved : undefined;
      if (filesArr) {
        const stats = totalAdded != null && totalRemoved != null ? ` +${totalAdded} -${totalRemoved}` : '';
        return withDur(`Reviewed changes (${filesArr.length} ${filesArr.length === 1 ? 'file' : 'files'}${stats})`);
      }
      return withDur('Review changes');
    }
    if (toolNameLower === 'git_inspect') {
      const action = typeof argsRec?.action === 'string' ? argsRec.action : typeof resultRec?.action === 'string' ? resultRec.action : 'status';
      if (resultRec?.isGitRepo === false) {
        return withDur(`Git inspect (${action}: not a git repo)`);
      }
      return withDur(`Git inspect (${action})`);
    }
    if (toolNameLower === 'web_fetch') {
      const urlStr =
        typeof argsRec?.url === 'string'
          ? argsRec.url
          : typeof resultRec?.url === 'string'
            ? resultRec.url
            : typeof resultRec?.finalUrl === 'string'
              ? resultRec.finalUrl
              : '';
      return withDur(urlStr ? `Fetched ${urlStr}` : 'Web fetch');
    }
    if (toolNameLower === 'web_search') {
      const q = typeof argsRec?.query === 'string' ? argsRec.query : typeof resultRec?.query === 'string' ? resultRec.query : '';
      const srcCount = Array.isArray(resultRec?.sources) ? resultRec.sources.length : undefined;
      const head = q ? `Searched web ${quoteSearchQuery(q)}` : 'Web search';
      return withDur(srcCount != null ? `${head} (${srcCount} sources)` : head);
    }
    if (toolNameLower === 'ask_user') {
      const q = typeof argsRec?.question === 'string' ? argsRec.question : typeof resultRec?.question === 'string' ? resultRec.question : '';
      return withDur(q ? `Asked user: ${q}` : 'Ask user');
    }
    if (toolNameLower === 'update_project_notes') {
      const sec = typeof argsRec?.section === 'string' ? argsRec.section : typeof resultRec?.section === 'string' ? resultRec.section : '';
      return withDur(sec ? `Updated EREN.md (${sec})` : 'Updated EREN.md');
    }
    if (toolNameLower === 'preview_interact') {
      if (resultRec?.skipped === true || resultRec?.available === false) {
        return withDur('Preview interact (browser unavailable)');
      }
      const stepCount = Array.isArray(resultRec?.stepResults)
        ? resultRec.stepResults.length
        : Array.isArray(argsRec?.steps)
          ? argsRec.steps.length
          : undefined;
      const netCount = Array.isArray(resultRec?.networkEvents) ? resultRec.networkEvents.length : 0;
      const suffixParts: string[] = [];
      if (stepCount != null) suffixParts.push(`${stepCount} ${stepCount === 1 ? 'step' : 'steps'}`);
      if (netCount > 0) suffixParts.push(`${netCount} network`);
      return withDur(suffixParts.length > 0 ? `Preview interact (${suffixParts.join(' · ')})` : 'Preview interact');
    }
    if (toolNameLower === 'summon_titan') {
      const titanName =
        extractTitanNameFromCall(call) ??
        (typeof argsRec?.titan_name === 'string' && argsRec.titan_name.trim()
          ? argsRec.titan_name.trim()
          : 'Titan');
      if (call.status === 'running') {
        return withDur(`Deploying ${titanName}`);
      }
      const reportRec = asRecord(resultRec?.report);
      const reportStatus = typeof reportRec?.status === 'string' ? reportRec.status : undefined;
      return withDur(
        reportStatus
          ? `${titanName} reported (${reportStatus})`
          : `${titanName} reported back`,
      );
    }
    if (toolNameLower === 'get_design_dna') {
      return withDur(call.status === 'running' ? 'Inspecting Project Design DNA' : 'Inspected Project Design DNA');
    }
    if (toolNameLower === 'establish_design_dna') {
      return withDur(call.status === 'running' ? 'Establishing Project Design DNA' : 'Established Project Design DNA');
    }
    if (toolNameLower === 'run_visual_qa') {
      const entry = target || (typeof argsRec?.path === 'string' ? argsRec.path.trim() : '');
      const head = entry ? `Visual QA ${entry}` : 'Visual QA';
      if (call.status === 'running') return withDur(`Running ${head}`);
      const scoresRec = asRecord(resultRec?.scores);
      const score = typeof scoresRec?.overall_score === 'number' ? scoresRec.overall_score : undefined;
      const verStatus = typeof resultRec?.verification_status === 'string' ? resultRec.verification_status : undefined;
      if (verStatus === 'NOT_VERIFIED') return withDur(`${head} (not verified)`);
      if (score != null) {
        const passedFlag = resultRec?.passed === true ? 'Passed' : 'Needs attention';
        return withDur(`${head} (${score}/100 · ${passedFlag})`);
      }
      return withDur(head);
    }
    if (toolNameLower === 'search_visual_assets') {
      const q = typeof argsRec?.query === 'string' ? argsRec.query.trim() : '';
      return withDur(q ? `Searched Visual Foundry ${quoteSearchQuery(q)}` : 'Searched Visual Foundry');
    }
    if (toolNameLower === 'get_visual_asset') {
      return withDur('Inspected visual asset');
    }
    if (toolNameLower === 'list_attached_assets') {
      const count = Array.isArray(resultRec?.attachments) ? resultRec.attachments.length : undefined;
      return withDur(count != null ? `Listed attached assets (${count})` : 'Listed attached assets');
    }
    if (toolNameLower === 'plan_visual_install') {
      return withDur('Planned visual asset install');
    }
    if (toolNameLower === 'apply_visual_install') {
      return withDur('Installed visual assets');
    }
    if (toolNameLower === 'cloud_browser') {
      const cbAction =
        (typeof argsRec?.action === 'string' && argsRec.action.trim()) ||
        (typeof resultRec?.actionType === 'string' && resultRec.actionType.trim()) ||
        (typeof resultRec?.action === 'string' && resultRec.action.trim()) ||
        'observe';
      const cbUrl =
        (typeof resultRec?.url === 'string' && resultRec.url.trim()) ||
        (typeof argsRec?.url === 'string' && argsRec.url.trim()) ||
        '';
      const cbStatus = typeof resultRec?.status === 'string' ? resultRec.status : '';
      const head = cbUrl ? `Cloud Browser (${cbAction}) → ${cbUrl}` : `Cloud Browser (${cbAction})`;
      if (call.status === 'running') {
        return withDur(`Running ${head}`);
      }
      if (cbStatus === 'waiting_for_approval') {
        return withDur(`${head} · Approval required`);
      }
      if (cbStatus === 'waiting_for_user') {
        return withDur(`${head} · Human handoff`);
      }
      return withDur(head);
    }
    if (toolNameLower === 'mobile_autonomy_task') {
      const maAction =
        (typeof argsRec?.action === 'string' && argsRec.action.trim()) ||
        (typeof resultRec?.action === 'string' && resultRec.action.trim()) ||
        'status';
      const objective =
        (typeof argsRec?.objective === 'string' && argsRec.objective.trim()) ||
        (typeof argsRec?.goal === 'string' && argsRec.goal.trim()) ||
        (typeof resultRec?.workflowId === 'string' && resultRec.workflowId) ||
        (typeof resultRec?.taskId === 'string' && resultRec.taskId) ||
        '';
      const prefix =
        maAction === 'create_workflow'
          ? 'Autonomous workflow'
          : maAction === 'approve_workflow_action'
            ? 'Workflow approval'
            : `Autonomy (${maAction})`;
      return withDur(objective ? `${prefix} · ${objective.slice(0, 72)}` : prefix);
    }
  }

  const isRunning = call.status === 'running' && !isErrored;

  switch (kind) {
    case 'read': {
      const startLine = typeof argsRec?.start_line === 'number' ? argsRec.start_line : typeof resultRec?.start_line === 'number' ? resultRec.start_line : undefined;
      const endLine = typeof argsRec?.end_line === 'number' ? argsRec.end_line : typeof resultRec?.end_line === 'number' ? resultRec.end_line : undefined;
      const rangeText = startLine != null && endLine != null ? `lines ${startLine}-${endLine}` : undefined;
      const lines = summary ?? rangeText ?? (diffFile ? `${diffFile.addedLines ?? 0} lines` : '');
      const base = isRunning
        ? (target ? `Reading ${target}` : 'Reading file')
        : (target ? `Read ${target}` : 'Read file');
      return withDur(lines ? `${base} (${lines})` : base);
    }
    case 'edit': {
      const base = isRunning
        ? (target ? `Editing ${target}` : 'Editing file')
        : (target ? `Edited ${target}` : 'Edited file');
      const stats = diffFile ? ` +${diffFile.addedLines ?? 0} -${diffFile.removedLines ?? 0}` : '';
      return withDur(`${base}${stats}`);
    }
    case 'create': {
      const linesCount =
        typeof resultRec?.linesCount === 'number'
          ? `${resultRec.linesCount} lines`
          : typeof argsRec?.content === 'string'
            ? `${argsRec.content.split('\n').length} lines`
            : undefined;
      const info = summary ?? linesCount ?? (diffFile?.addedLines ? `${diffFile.addedLines} lines` : '');
      const base = isRunning
        ? (target ? `Creating ${target}` : 'Creating file')
        : (target ? `Created ${target}` : 'Created file');
      return withDur(info ? `${base} (${info})` : base);
    }
    case 'search': {
      const queryRaw =
        typeof argsRec?.query === 'string' && argsRec.query.trim()
          ? argsRec.query
          : typeof resultRec?.query === 'string' && resultRec.query.trim()
            ? resultRec.query
            : summary;
      const matchesArr = Array.isArray(resultRec?.matches) ? resultRec.matches : undefined;
      const filesCount =
        typeof resultRec?.filesCount === 'number'
          ? resultRec.filesCount
          : matchesArr
            ? new Set(matchesArr.map((m) => (m && typeof m === 'object' ? (m as { path?: string }).path : '')).filter(Boolean)).size
            : undefined;
      const matchesCount =
        typeof resultRec?.total_matches === 'number'
          ? resultRec.total_matches
          : matchesArr?.length;
      if (isRunning) {
        return withDur(queryRaw ? `Searching ${quoteSearchQuery(queryRaw)}` : 'Searching');
      }
      if (queryRaw && filesCount != null && matchesCount != null) {
        return withDur(`Searched ${quoteSearchQuery(queryRaw)} in ${filesCount} ${filesCount === 1 ? 'file' : 'files'}, ${matchesCount} ${matchesCount === 1 ? 'match' : 'matches'}`);
      }
      return withDur(queryRaw ? `Searched ${quoteSearchQuery(queryRaw)}` : 'Search');
    }
    case 'command': {
      const cmd =
        (typeof argsRec?.command === 'string' && argsRec.command.trim() ? argsRec.command : undefined) ??
        (typeof resultRec?.command === 'string' && resultRec.command.trim() ? resultRec.command : undefined) ??
        summary ??
        verbOf(call) ??
        'command';
      if (isRunning) {
        return withDur(`Running \`${cmd}\``);
      }
      const exitPart = exitCode != null ? ` exit ${exitCode}` : '';
      const passedPart = passed != null ? ` (${passed} passed)` : '';
      return withDur(`Ran \`${cmd}\`${exitPart}${passedPart}`);
    }
    case 'preview': {
      const device =
        summary ??
        (typeof argsRec?.device === 'string' ? argsRec.device : undefined) ??
        (resultRec?.overflow390px !== undefined || resultRec?.horizontal_overflow_at_390px !== undefined ? '390px' : undefined);
      const verb = isRunning ? 'Viewing preview' : 'Viewed preview';
      return withDur(device ? `${verb} (${device})` : verb);
    }
    case 'plan': {
      const completed =
        typeof resultRec?.completedCount === 'number'
          ? resultRec.completedCount
          : Array.isArray(argsRec?.steps)
            ? argsRec.steps.filter((s) => s && typeof s === 'object' && (s as { status?: string }).status === 'completed').length
            : undefined;
      const total =
        typeof resultRec?.stepsCount === 'number'
          ? resultRec.stepsCount
          : Array.isArray(argsRec?.steps)
            ? argsRec.steps.length
            : undefined;
      const ratio = completed != null && total != null ? ` ${completed}/${total}` : summary ? ` ${summary}` : '';
      return withDur(`${isRunning ? 'Updating' : 'Updated'} plan${ratio}`);
    }
    case 'rename': {
      const fromPath = typeof argsRec?.from_path === 'string' ? argsRec.from_path : target;
      const toPath = typeof argsRec?.to_path === 'string' ? argsRec.to_path : summary;
      const verb = isRunning ? 'Renaming' : 'Renamed';
      if (fromPath && toPath) {
        return withDur(`${verb} ${fromPath} → ${toPath}`);
      }
      return withDur(target ? `${verb} ${target}` : verb);
    }
    case 'delete':
      return withDur(isRunning ? (target ? `Deleting ${target}` : 'Deleting') : (target ? `Deleted ${target}` : 'Deleted'));
    case 'error':
      return withDur(`Error: ${error ?? summary ?? 'Failed'}`);
    default:
      return withDur(summary ?? call.label ?? call.tool);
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
  const iconKind = iconKindForTool(grouped.tool) ?? grouped.kind;
  const titanName = extractTitanNameFromCall(grouped);
  const isRunning = grouped.status === 'running';

  return (
    <details
      className="agent-tool-call-view"
      open={expanded}
      onToggle={(e) => setExpanded((e.currentTarget as HTMLDetailsElement).open)}
      data-testid="agent-tool-call-view"
    >
      <summary className="agent-tool-call-summary" data-testid="agent-tool-call-summary">
        <ToolIcon kind={iconKind ?? 'done'} tool={grouped.tool} titanName={titanName} status={grouped.status} size={16} strokeWidth={1.5} aria-hidden="true" />
        <span className="agent-tool-call-line"><strong>{human}</strong></span>
        {grouped.count > 1 && <span className="agent-tool-call-repeat" data-testid="agent-tool-call-repeat"> x {grouped.count}</span>}
        {isRunning && <span className="agent-tool-call-status" data-testid="agent-tool-call-running"> · Running</span>}
        {grouped.status === 'failed' && <span className="agent-tool-call-status" data-testid="agent-tool-call-failed"> · Failed</span>}
        {grouped.status === 'cancelled' && <span className="agent-tool-call-status" data-testid="agent-tool-call-cancelled"> · Cancelled</span>}
      </summary>
      <div className="agent-tool-call-body">
        {raw ? (
          <>
            <pre className="agent-tool-call-raw" data-testid="agent-tool-call-raw">
              {formatJson({
                tool: grouped.tool,
                ...(grouped.args !== undefined ? { args: grouped.args } : {}),
                ...(grouped.result !== undefined ? { result: parseResultRecord(grouped.result) ?? grouped.result } : {}),
                ...(grouped.error ? { error: grouped.error } : {}),
              })}
            </pre>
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
  const { target, diffFile, args, result, error, summary, timestamp, detail, durationMs } = call;
  const kind = call.kind ?? inferToolCallKind(call.tool);
  const argsRec = asRecord(args);
  const resultRec = parseResultRecord(result);

  const command =
    (typeof argsRec?.command === 'string' ? argsRec.command : undefined) ??
    (typeof resultRec?.command === 'string' ? resultRec.command : undefined);
  const cmdCwd =
    (typeof resultRec?.cwd === 'string' ? resultRec.cwd : undefined) ??
    (typeof argsRec?.cwd === 'string' ? argsRec.cwd : undefined);
  const cmdProcessStatus =
    (typeof resultRec?.processStatus === 'string' ? resultRec.processStatus : undefined) ??
    (typeof resultRec?.state === 'string' ? resultRec.state : undefined) ??
    call.status;
  const cmdCancellationStatus =
    resultRec?.aborted === true || resultRec?.interrupted === true || resultRec?.cancellationStatus === 'cancelled' || call.status === 'cancelled'
      ? 'cancelled'
      : resultRec?.timedOut === true || resultRec?.cancellationStatus === 'timed_out'
        ? 'timed_out'
        : undefined;
  const cmdRetryCount = typeof resultRec?.retryCount === 'number' ? resultRec.retryCount : undefined;
  const cmdVerificationStatus =
    typeof resultRec?.verificationStatus === 'string' ? resultRec.verificationStatus : undefined;
  const exitCode =
    typeof resultRec?.exitCode === 'number'
      ? resultRec.exitCode
      : typeof argsRec?.exitCode === 'number'
        ? argsRec.exitCode
        : undefined;
  const cmdDurationMs =
    typeof resultRec?.durationMs === 'number' ? resultRec.durationMs : durationMs;
  const cmdStdout = typeof resultRec?.stdout === 'string' ? resultRec.stdout : '';
  const cmdStderr = typeof resultRec?.stderr === 'string' ? resultRec.stderr : '';
  const cmdOutput = typeof resultRec?.output === 'string' ? resultRec.output : (!cmdStdout && !cmdStderr && typeof result === 'string' && !resultRec ? result : '');
  const cmdTruncated = Boolean(resultRec?.truncated);
  const cmdStreaming = Boolean(resultRec?.streaming);

  const readFirstLines =
    typeof resultRec?.content === 'string'
      ? resultRec.content.split('\n').slice(0, 12).join('\n')
      : detail ?? diffFile?.diff;
  const readStart = typeof resultRec?.start_line === 'number' ? resultRec.start_line : typeof argsRec?.start_line === 'number' ? argsRec.start_line : undefined;
  const readEnd = typeof resultRec?.end_line === 'number' ? resultRec.end_line : typeof argsRec?.end_line === 'number' ? argsRec.end_line : undefined;
  const readTotal = typeof resultRec?.total_lines === 'number' ? resultRec.total_lines : undefined;
  const readRangeLabel =
    readStart != null && readEnd != null
      ? `lines ${readStart}-${readEnd}${readTotal != null ? ` of ${readTotal}` : ''}`
      : diffFile?.addedLines != null
        ? `${diffFile.addedLines} lines`
        : undefined;

  const createFirstLines =
    typeof resultRec?.firstLines === 'string'
      ? resultRec.firstLines
      : typeof argsRec?.content === 'string'
        ? argsRec.content.split('\n').slice(0, 12).join('\n')
        : detail ?? diffFile?.diff;

  const searchMatches = Array.isArray(resultRec?.matches)
    ? (resultRec.matches as Array<{ path?: string; line?: number; context?: string }>)
    : [];

  const fromPath = typeof argsRec?.from_path === 'string' ? argsRec.from_path : typeof resultRec?.from_path === 'string' ? resultRec.from_path : target;
  const toPath = typeof argsRec?.to_path === 'string' ? argsRec.to_path : typeof resultRec?.to_path === 'string' ? resultRec.to_path : undefined;

  const previewConsoleErrors = Array.isArray(resultRec?.consoleErrors)
    ? resultRec.consoleErrors.length
    : Array.isArray(resultRec?.console_errors)
      ? resultRec.console_errors.length
      : undefined;
  const previewThumb =
    typeof resultRec?.previewThumbnailBase64 === 'string'
      ? resultRec.previewThumbnailBase64
      : typeof resultRec?.mobileScreenshotBase64 === 'string'
        ? resultRec.mobileScreenshotBase64
        : typeof resultRec?.desktopScreenshotBase64 === 'string'
          ? resultRec.desktopScreenshotBase64
          : undefined;
  const previewThumbMime =
    typeof resultRec?.previewThumbnailMimeType === 'string'
      ? resultRec.previewThumbnailMimeType
      : 'image/jpeg';
  const previewDevice =
    typeof argsRec?.device === 'string'
      ? argsRec.device
      : typeof resultRec?.device === 'string'
        ? resultRec.device
        : typeof resultRec?.mobileScreenshotBase64 === 'string' || resultRec?.horizontal_overflow_at_390px !== undefined || resultRec?.overflow390px !== undefined
          ? '390px'
          : summary ?? 'desktop';

  const planSteps = Array.isArray(resultRec?.steps)
    ? (resultRec.steps as Array<{ description?: string; status?: string }>)
    : Array.isArray(argsRec?.steps)
      ? (argsRec.steps as Array<{ description?: string; status?: string }>)
      : [];

  const [diffOpen, setDiffOpen] = useState(true);

  return (
    <div className="agent-tool-call-detail">
      {target && kind !== 'rename' && (
        <div className="agent-tool-call-field"><span className="agent-tool-call-label">Target</span><FileLink path={target} onOpenFile={onOpenFile} /></div>
      )}
      {kind === 'rename' && (
        <>
          {fromPath && <div className="agent-tool-call-field"><span className="agent-tool-call-label">From</span><FileLink path={fromPath} onOpenFile={onOpenFile} /></div>}
          {toPath && <div className="agent-tool-call-field"><span className="agent-tool-call-label">To</span><FileLink path={toPath} onOpenFile={onOpenFile} /></div>}
        </>
      )}
      {summary && <div className="agent-tool-call-field"><span className="agent-tool-call-label">Summary</span><span>{summary}</span></div>}
      {timestamp && <div className="agent-tool-call-field"><span className="agent-tool-call-label">Time</span><time>{timestamp}</time></div>}
      {kind === 'read' && readRangeLabel && (
        <div className="agent-tool-call-field"><span className="agent-tool-call-label">Range</span><span>{readRangeLabel}</span></div>
      )}
      {kind === 'read' && readFirstLines && (
        <div className="agent-tool-call-field"><span className="agent-tool-call-label">Lines</span><pre className="agent-tool-call-preview">{readFirstLines}</pre></div>
      )}
      {kind === 'search' && (
        <>
          <div className="agent-tool-call-field"><span className="agent-tool-call-label">Query</span><span>{typeof argsRec?.query === 'string' ? argsRec.query : summary ?? ''}</span></div>
          {searchMatches.length > 0 && (
            <div className="agent-tool-call-field">
              <span className="agent-tool-call-label">Matches</span>
              <ul className="agent-tool-call-matches" style={{ margin: 0, paddingLeft: 16, display: 'grid', gap: 4 }}>
                {searchMatches.slice(0, 20).map((m, idx) => (
                  <li key={idx} style={{ fontSize: 11 }}>
                    {m.path ? <FileLink path={m.path} onOpenFile={onOpenFile} /> : null}
                    {m.line != null ? `:${m.line}` : ''}
                    {m.context ? ` — ${m.context}` : ''}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
      {kind === 'edit' && diffFile && (
        <>
          <div className="agent-tool-call-field">
            <span className="agent-tool-call-label">Change</span>
            <button
              type="button"
              className="agent-tool-call-diff-toggle"
              data-testid={`button-action-diff-${call.id}`}
              onClick={() => setDiffOpen((prev) => !prev)}
            >
              {`+${diffFile.addedLines ?? 0} -${diffFile.removedLines ?? 0}`}
            </button>
          </div>
          {diffOpen && <DiffView files={[diffFile]} scope="File edit" />}
        </>
      )}
      {kind === 'create' && createFirstLines && (
        <div className="agent-tool-call-field"><span className="agent-tool-call-label">Preview</span><pre className="agent-tool-call-preview">{createFirstLines}</pre></div>
      )}
      {kind === 'command' && (
        <>
          <div className="agent-tool-call-field"><span className="agent-tool-call-label">Command</span><CommandRow command={command ?? ''} onCopy={onCopy} /></div>
          {cmdCwd && (
            <div className="agent-tool-call-field"><span className="agent-tool-call-label">Working dir</span><span data-testid="agent-tool-call-cwd">{cmdCwd}</span></div>
          )}
          {cmdProcessStatus && (
            <div className="agent-tool-call-field"><span className="agent-tool-call-label">Status</span><span data-testid="agent-tool-call-process-status">{cmdProcessStatus}</span></div>
          )}
          {exitCode != null && (
            <div className="agent-tool-call-field"><span className="agent-tool-call-label">Exit code</span><span data-testid="agent-tool-call-exit-code">{exitCode}</span></div>
          )}
          {cmdDurationMs != null && (
            <div className="agent-tool-call-field"><span className="agent-tool-call-label">Duration</span><span data-testid="agent-tool-call-duration">{formatDurationMs(cmdDurationMs)}</span></div>
          )}
          {cmdCancellationStatus && (
            <div className="agent-tool-call-field"><span className="agent-tool-call-label">Cancellation</span><span data-testid="agent-tool-call-cancellation">{cmdCancellationStatus}</span></div>
          )}
          {cmdRetryCount != null && (
            <div className="agent-tool-call-field"><span className="agent-tool-call-label">Retries</span><span data-testid="agent-tool-call-retries">{cmdRetryCount}</span></div>
          )}
          {cmdVerificationStatus && (
            <div className="agent-tool-call-field"><span className="agent-tool-call-label">Verification</span><span data-testid="agent-tool-call-verification">{cmdVerificationStatus}</span></div>
          )}
          {cmdTruncated && (
            <div className="agent-tool-call-field"><span className="agent-tool-call-label">Truncated</span><span data-testid="agent-tool-call-truncated">Output truncated (~20 KB cap)</span></div>
          )}
          {(cmdStdout || cmdStderr || cmdOutput) && (
            <details className="agent-tool-call-output-details" open={cmdStreaming} data-testid="agent-tool-call-command-output">
              <summary>Output (stdout / stderr)</summary>
              {cmdStdout && <pre className="agent-tool-call-preview" data-testid="agent-tool-call-stdout">{cmdStdout}</pre>}
              {cmdStderr && <pre className="agent-tool-call-preview agent-ui-output error" data-testid="agent-tool-call-stderr">{cmdStderr}</pre>}
              {!cmdStdout && !cmdStderr && cmdOutput && <pre className="agent-tool-call-preview">{cmdOutput}</pre>}
            </details>
          )}
        </>
      )}
      {kind === 'preview' && (
        <>
          <div className="agent-tool-call-field"><span className="agent-tool-call-label">Device</span><span>{previewDevice}</span></div>
          {previewConsoleErrors != null && (
            <div className="agent-tool-call-field"><span className="agent-tool-call-label">Console errors</span><span>{previewConsoleErrors}</span></div>
          )}
          {previewThumb && (
            <div className="agent-tool-call-field">
              <span className="agent-tool-call-label">Thumbnail</span>
              <img src={`data:${previewThumbMime};base64,${previewThumb}`} alt={`Preview ${previewDevice}`} style={{ maxWidth: 220, borderRadius: 6 }} />
            </div>
          )}
        </>
      )}
      {kind === 'plan' && planSteps.length > 0 && (
        <div className="agent-tool-call-field">
          <span className="agent-tool-call-label">Steps</span>
          <ul style={{ margin: 0, paddingLeft: 16 }}>
            {planSteps.map((s, idx) => (
              <li key={idx}>{`[${s.status ?? 'pending'}] ${s.description ?? ''}`}</li>
            ))}
          </ul>
        </div>
      )}
      {call.tool === 'multi_edit' && (Array.isArray(resultRec?.editedFiles) || Array.isArray(resultRec?.files)) && (
        <div className="agent-tool-call-field">
          <span className="agent-tool-call-label">Files</span>
          <ul style={{ margin: 0, paddingLeft: 16, fontSize: 11 }}>
            {((Array.isArray(resultRec.editedFiles) ? resultRec.editedFiles : resultRec.files) as Array<{ path?: string; addedLines?: number; removedLines?: number }>).map((f, idx) => (
              <li key={idx}>
                {f.path ? <FileLink path={f.path} onOpenFile={onOpenFile} /> : 'file'}
                {` +${f.addedLines ?? 0} -${f.removedLines ?? 0}`}
              </li>
            ))}
          </ul>
        </div>
      )}
      {call.tool === 'code_outline' && Array.isArray(resultRec?.symbols) && (
        <div className="agent-tool-call-field">
          <span className="agent-tool-call-label">Symbols</span>
          <ul style={{ margin: 0, paddingLeft: 16, fontSize: 11 }}>
            {(resultRec.symbols as Array<{ name?: string; kind?: string; startLine?: number; endLine?: number }>).slice(0, 25).map((s, idx) => (
              <li key={idx}>{`${s.kind ?? 'symbol'} ${s.name ?? ''} (L${s.startLine ?? '?'}-L${s.endLine ?? '?'})`}</li>
            ))}
          </ul>
        </div>
      )}
      {call.tool === 'find_references' && (Array.isArray(resultRec?.matches) || Array.isArray(resultRec?.references)) && (
        <div className="agent-tool-call-field">
          <span className="agent-tool-call-label">References</span>
          <ul style={{ margin: 0, paddingLeft: 16, fontSize: 11 }}>
            {((Array.isArray(resultRec.matches) ? resultRec.matches : resultRec.references) as Array<{ path?: string; line?: number; col?: number; snippet?: string }>).slice(0, 20).map((r, idx) => (
              <li key={idx}>
                {r.path ? <FileLink path={r.path} onOpenFile={onOpenFile} /> : null}
                {`:${r.line ?? '?'}:${r.col ?? '?'} ${r.snippet ?? ''}`}
              </li>
            ))}
          </ul>
        </div>
      )}
      {call.tool === 'get_diagnostics' && Array.isArray(resultRec?.diagnostics) && (
        <div className="agent-tool-call-field">
          <span className="agent-tool-call-label">Diagnostics</span>
          {resultRec.diagnostics.length === 0 ? (
            <span>No errors reported.</span>
          ) : (
            <ul style={{ margin: 0, paddingLeft: 16, fontSize: 11 }}>
              {(resultRec.diagnostics as Array<{ file?: string; line?: number; col?: number; message?: string }>).slice(0, 20).map((d, idx) => (
                <li key={idx}>{`${d.file ?? '?'}:${d.line ?? 0}:${d.col ?? 0}: ${d.message ?? ''}`}</li>
              ))}
            </ul>
          )}
        </div>
      )}
      {call.tool === 'review_changes' && typeof resultRec?.patch === 'string' && resultRec.patch && (
        <div className="agent-tool-call-field">
          <span className="agent-tool-call-label">Patch</span>
          <pre className="agent-tool-call-preview">{resultRec.patch}</pre>
        </div>
      )}
      {call.tool === 'git_inspect' && (typeof resultRec?.output === 'string' || typeof resultRec?.message === 'string') && (
        <div className="agent-tool-call-field">
          <span className="agent-tool-call-label">Git</span>
          <pre className="agent-tool-call-preview">{String(resultRec.output ?? resultRec.message ?? '')}</pre>
        </div>
      )}
      {(typeof resultRec?.url === 'string' || typeof resultRec?.finalUrl === 'string') && call.tool === 'web_fetch' && (
        <>
          <div className="agent-tool-call-field"><span className="agent-tool-call-label">URL</span><span>{String(resultRec.url ?? resultRec.finalUrl)}</span></div>
          {(typeof resultRec.statusCode === 'number' || typeof resultRec.status === 'number') && (
            <div className="agent-tool-call-field"><span className="agent-tool-call-label">HTTP</span><span>{`${resultRec.statusCode ?? resultRec.status} (${resultRec.bytesFetched ?? resultRec.bytes ?? 0} bytes)`}</span></div>
          )}
        </>
      )}
      {call.tool === 'web_search' && Array.isArray(resultRec?.sources) && (
        <div className="agent-tool-call-field">
          <span className="agent-tool-call-label">Sources</span>
          <ul style={{ margin: 0, paddingLeft: 16, fontSize: 11 }}>
            {(resultRec.sources as Array<{ title?: string; url?: string }>).map((src, idx) => (
              <li key={idx}>{src.title ? `${src.title} — ${src.url ?? ''}` : src.url ?? ''}</li>
            ))}
          </ul>
        </div>
      )}
      {call.tool === 'ask_user' && typeof resultRec?.question === 'string' && (
        <>
          <div className="agent-tool-call-field"><span className="agent-tool-call-label">Question</span><span>{resultRec.question}</span></div>
          {typeof resultRec.answer === 'string' && (
            <div className="agent-tool-call-field"><span className="agent-tool-call-label">Answer</span><span>{resultRec.answer}</span></div>
          )}
        </>
      )}
      {call.tool === 'update_project_notes' && typeof resultRec?.bytes === 'number' && (
        <div className="agent-tool-call-field"><span className="agent-tool-call-label">Notes</span><span>{`EREN.md (${resultRec.bytes} / 8192 bytes)`}</span></div>
      )}
      {call.tool === 'preview_interact' && (Array.isArray(resultRec?.stepResults) || typeof resultRec?.reason === 'string') && (
        <>
          {typeof resultRec?.reason === 'string' && (
            <div className="agent-tool-call-field"><span className="agent-tool-call-label">Note</span><span>{resultRec.reason}</span></div>
          )}
          {Array.isArray(resultRec?.stepResults) && (
            <div className="agent-tool-call-field">
              <span className="agent-tool-call-label">Steps</span>
              <ul style={{ margin: 0, paddingLeft: 16, fontSize: 11 }}>
                {(resultRec.stepResults as Array<{ action?: string; type?: string; ok?: boolean; detail?: string }>).map((sr, idx) => (
                  <li key={idx}>{`${sr.ok ? '✓' : '✗'} ${sr.action ?? sr.type ?? 'step'}${sr.detail ? `: ${sr.detail}` : ''}`}</li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
      {call.tool === 'cloud_browser' && (
        <>
          {typeof resultRec?.browserSessionId === 'string' && (
            <div className="agent-tool-call-field">
              <span className="agent-tool-call-label">Session</span>
              <code>{resultRec.browserSessionId}</code>
            </div>
          )}
          {(typeof resultRec?.actionType === 'string' || typeof resultRec?.action === 'string' || typeof argsRec?.action === 'string') && (
            <div className="agent-tool-call-field">
              <span className="agent-tool-call-label">Action</span>
              <span>{String(resultRec?.actionType ?? resultRec?.action ?? argsRec?.action)}</span>
            </div>
          )}
          {(typeof resultRec?.targetDescription === 'string' || typeof argsRec?.target === 'string') && (
            <div className="agent-tool-call-field">
              <span className="agent-tool-call-label">Target</span>
              <span>{String(resultRec?.targetDescription ?? argsRec?.target)}</span>
            </div>
          )}
          {(typeof resultRec?.url === 'string' || typeof argsRec?.url === 'string') && (
            <div className="agent-tool-call-field">
              <span className="agent-tool-call-label">URL</span>
              <span>{String(resultRec?.url ?? argsRec?.url)}</span>
            </div>
          )}
          {(typeof resultRec?.activeTabId === 'string' || typeof resultRec?.tabId === 'string' || typeof resultRec?.tabTitle === 'string') && (
            <div className="agent-tool-call-field">
              <span className="agent-tool-call-label">Active tab</span>
              <span>
                {typeof resultRec?.tabTitle === 'string' && resultRec.tabTitle
                  ? `${resultRec.tabTitle} (${String(resultRec?.activeTabId ?? resultRec?.tabId ?? '')})`
                  : String(resultRec?.activeTabId ?? resultRec?.tabId ?? '')}
                {typeof resultRec?.tabCount === 'number' ? ` · ${resultRec.tabCount} open` : ''}
              </span>
            </div>
          )}
          {typeof resultRec?.status === 'string' && (
            <div className="agent-tool-call-field">
              <span className="agent-tool-call-label">State</span>
              <span>{resultRec.status}</span>
            </div>
          )}
          {(typeof durationMs === 'number' || typeof resultRec?.durationMs === 'number') && (
            <div className="agent-tool-call-field">
              <span className="agent-tool-call-label">Duration</span>
              <span className="tabular-nums">
                {formatDurationMs(typeof durationMs === 'number' ? durationMs : (resultRec?.durationMs as number))}
              </span>
            </div>
          )}
          {(() => {
            const verRec = asRecord(resultRec?.verification);
            const verStatus =
              typeof verRec?.status === 'string'
                ? verRec.status
                : typeof resultRec?.verificationStatus === 'string'
                  ? resultRec.verificationStatus
                  : undefined;
            const verNote =
              typeof verRec?.reason === 'string'
                ? verRec.reason
                : typeof verRec?.summary === 'string'
                  ? verRec.summary
                  : undefined;
            if (!verStatus) return null;
            return (
              <div className="agent-tool-call-field">
                <span className="agent-tool-call-label">Verification</span>
                <span>
                  {verStatus}
                  {verNote ? ` · ${verNote}` : ''}
                </span>
              </div>
            );
          })()}
          {(() => {
            const gRec = asRecord(resultRec?.grounding);
            if (!gRec) return null;
            const parts: string[] = [];
            if (typeof gRec.method === 'string') parts.push(gRec.method);
            if (typeof gRec.modelUsed === 'string') parts.push(gRec.modelUsed);
            if (typeof gRec.confidence === 'number') parts.push(`${Math.round(gRec.confidence * 100)}%`);
            if (parts.length === 0) return null;
            return (
              <div className="agent-tool-call-field">
                <span className="agent-tool-call-label">Grounding</span>
                <span className="tabular-nums">{parts.join(' · ')}</span>
              </div>
            );
          })()}
          {previewThumb && (
            <div className="agent-tool-call-field">
              <span className="agent-tool-call-label">Screenshot</span>
              <img
                src={`data:${previewThumbMime};base64,${previewThumb}`}
                alt={`Cloud Browser ${String(resultRec?.actionType ?? 'view')}`}
                style={{ maxWidth: 240, borderRadius: 6, border: '1px solid var(--line)' }}
              />
            </div>
          )}
        </>
      )}
      {call.tool === 'summon_titan' && (() => {
        const titanName =
          extractTitanNameFromCall(call) ??
          (typeof argsRec?.titan_name === 'string' ? argsRec.titan_name : 'Titan');
        const mode =
          typeof argsRec?.execution_mode === 'string'
            ? argsRec.execution_mode
            : typeof resultRec?.execution_mode === 'string'
              ? resultRec.execution_mode
              : undefined;
        const priority =
          typeof argsRec?.priority === 'string'
            ? argsRec.priority
            : typeof resultRec?.priority === 'string'
              ? resultRec.priority
              : undefined;
        const directive =
          typeof argsRec?.directive === 'string'
            ? argsRec.directive
            : typeof resultRec?.directive === 'string'
              ? resultRec.directive
              : undefined;
        const reportRec = asRecord(resultRec?.report);
        const reportStatus = typeof reportRec?.status === 'string' ? reportRec.status : undefined;
        const reportSummary = typeof reportRec?.summary === 'string' ? reportRec.summary : undefined;
        const findings = Array.isArray(reportRec?.findings)
          ? reportRec.findings.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
          : [];
        const inspected = Array.isArray(reportRec?.files_inspected)
          ? reportRec.files_inspected.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
          : [];
        const modified = Array.isArray(reportRec?.files_modified)
          ? reportRec.files_modified.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
          : [];
        const risks = Array.isArray(reportRec?.risks)
          ? reportRec.risks.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
          : [];
        const usageRec = asRecord(resultRec?.usage);
        const totalTokens = typeof usageRec?.totalTokens === 'number' ? usageRec.totalTokens : undefined;
        const turns = typeof resultRec?.turns === 'number' ? resultRec.turns : undefined;

        return (
          <div data-testid="agent-tool-call-titan-report" style={{ display: 'contents' }}>
            <div className="agent-tool-call-field">
              <span className="agent-tool-call-label">Titan</span>
              <span>
                {titanName}
                {mode ? ` · ${mode}` : ''}
                {priority ? ` · ${priority}` : ''}
              </span>
            </div>
            {directive && (
              <div className="agent-tool-call-field">
                <span className="agent-tool-call-label">Directive</span>
                <span>{directive}</span>
              </div>
            )}
            {reportStatus && (
              <div className="agent-tool-call-field">
                <span className="agent-tool-call-label">Status</span>
                <span>
                  {reportStatus}
                  {turns != null ? ` · ${turns} ${turns === 1 ? 'turn' : 'turns'}` : ''}
                  {totalTokens != null ? ` · ${totalTokens.toLocaleString()} tokens` : ''}
                </span>
              </div>
            )}
            {reportSummary && (
              <div className="agent-tool-call-field">
                <span className="agent-tool-call-label">Summary</span>
                <span>{reportSummary}</span>
              </div>
            )}
            {findings.length > 0 && (
              <div className="agent-tool-call-field">
                <span className="agent-tool-call-label">Findings</span>
                <ul style={{ margin: 0, paddingLeft: 16, fontSize: 11 }}>
                  {findings.map((f, idx) => (
                    <li key={idx}>{f}</li>
                  ))}
                </ul>
              </div>
            )}
            {inspected.length > 0 && (
              <div className="agent-tool-call-field">
                <span className="agent-tool-call-label">Inspected</span>
                <span style={{ display: 'inline-flex', flexWrap: 'wrap', gap: 6 }}>
                  {inspected.map((p, idx) => (
                    <FileLink key={idx} path={p} onOpenFile={onOpenFile} />
                  ))}
                </span>
              </div>
            )}
            {modified.length > 0 && (
              <div className="agent-tool-call-field">
                <span className="agent-tool-call-label">Modified</span>
                <span style={{ display: 'inline-flex', flexWrap: 'wrap', gap: 6 }}>
                  {modified.map((p, idx) => (
                    <FileLink key={idx} path={p} onOpenFile={onOpenFile} />
                  ))}
                </span>
              </div>
            )}
            {risks.length > 0 && (
              <div className="agent-tool-call-field">
                <span className="agent-tool-call-label">Risks</span>
                <ul style={{ margin: 0, paddingLeft: 16, fontSize: 11 }}>
                  {risks.map((r, idx) => (
                    <li key={idx}>{r}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        );
      })()}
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
  const [copied, setCopied] = useState(false);
  const handleCopy = () => {
    if (onCopy) {
      onCopy(command);
    } else if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(command).catch(() => undefined);
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };
  return (
    <div className="agent-tool-call-command" data-testid="agent-tool-call-command">
      <code>{command}</code>
      <button type="button" className="agent-tool-call-copy" onClick={handleCopy} data-testid="agent-tool-call-copy">
        {copied ? 'Copied' : 'Copy'}
      </button>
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
  kind?: 'read' | 'search' | 'edit' | 'create' | 'rename' | 'delete' | 'command' | 'preview' | 'plan' | 'error';
  verb?: string;
  target?: string;
  status: AgentUiStatus;
  summary?: string;
  args?: unknown;
  result?: unknown;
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

function statusLabel(status: AgentUiStatus | Stage['status'] | RunSummaryProps['status'] | 'working'): string {
  return status === 'success' || status === 'complete' || status === 'completed' ? 'Complete'
    : status === 'failed' ? 'Failed'
      : status === 'cancelled' ? 'Cancelled'
        : status === 'running' || status === 'active' || status === 'working' ? 'In progress'
          : status === 'waiting' ? 'Waiting' : status === 'blocked' ? 'Blocked' : 'Pending';
}

function StatusIcon({ status }: { status: AgentUiStatus | Stage['status'] | RunSummaryProps['status'] | 'working' }) {
  if (status === 'success' || status === 'complete' || status === 'completed') return <AppIcon name="states.success" size={14} />;
  if (status === 'failed' || status === 'cancelled' || status === 'blocked') return <AppIcon name="states.error" size={14} />;
  if (status === 'running' || status === 'active' || status === 'working') {
    return <AnimatedIcon name="states.running" state="running" mode="loop" size={14} />;
  }
  return <AppIcon name="states.waiting" size={14} />;
}

function formatJson(value: unknown): string {
  if (value === undefined) return '';
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

function toolIconFor(tool: string, size = 16, status?: AgentUiStatus): ReactNode {
  const kind = iconKindForTool(tool);
  const semantic = semanticForToolAction(tool, kind ?? undefined);
  if (semantic) {
    return status === 'running'
      ? <AnimatedIcon name={semantic} state="running" mode="loop" size={size} />
      : <AppIcon name={semantic} size={size} />;
  }
  const normalized = tool.toLowerCase();
  if (normalized.includes('diff') || normalized.includes('change') || normalized.includes('patch')) {
    return status === 'running'
      ? <AnimatedIcon name="tools.diff" state="running" mode="loop" size={size} />
      : <AppIcon name="tools.diff" size={size} />;
  }
  if (normalized.includes('approve') || normalized.includes('permission') || normalized.includes('write')) {
    return status === 'running'
      ? <AnimatedIcon name="tools.approve" state="running" mode="loop" size={size} />
      : <AppIcon name="tools.approve" size={size} />;
  }
  return status === 'running'
    ? <AnimatedIcon name="roles.fixer" state="running" mode="loop" size={size} />
    : <AppIcon name="roles.fixer" size={size} />;
}

export function ToolGlyph({ tool, size = 17, status }: { tool: string; size?: number; status?: AgentUiStatus }) {
  return toolIconFor(tool, size, status);
}

export function ToolCallCard({ call, defaultExpanded = false, icon }: { call: ToolCall | ToolCallGroup; defaultExpanded?: boolean; icon?: ReactNode }) {
  const [open, setOpen] = useState(defaultExpanded);
  const grouped = 'count' in call ? call : { ...call, count: 1, callIds: [call.id], equivalentCalls: [call] };
  const detail =
    grouped.error ??
    (grouped.result !== undefined
      ? typeof grouped.result === 'string'
        ? grouped.result
        : formatJson(grouped.result)
      : undefined) ??
    grouped.detail ??
    formatJson(grouped.args);
  const humanLine = grouped.label ?? toolCallHumanLine(grouped);
  return (
    <section className={`agent-ui-card agent-ui-tool-card ${grouped.status}`} data-testid={`card-tool-${grouped.id}`}>
      <button
        type="button"
        className="agent-ui-tool-header"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
      >
        <span className="agent-ui-tool-icon">{icon ?? toolIconFor(grouped.tool, 15, grouped.status)}</span>
        <span className="agent-ui-tool-title">
          <strong>{humanLine}</strong>
          {grouped.summary && <small>{grouped.summary}</small>}
        </span>
        {grouped.count > 1 && (
          <span className="agent-ui-tool-repeat">{grouped.count} calls</span>
        )}
        <span className="agent-ui-tool-status">
          <StatusIcon status={grouped.status} />
          <span>{statusLabel(grouped.status)}</span>
        </span>
        {detail && <AppIcon name="chrome.expand" size={14} className={open ? 'agent-ui-chevron open' : 'agent-ui-chevron'} />}
      </button>
      {open && detail && (
        <pre className="agent-ui-tool-detail">{detail}</pre>
      )}
    </section>
  );
}

export function ReasoningBlock({
  title = 'Reasoning',
  summary,
  content,
  status = 'complete',
  defaultCollapsed = true,
  stepCount,
}: ReasoningBlockProps) {
  const [open, setOpen] = useState(!defaultCollapsed);
  return (
    <details
      className={`agent-ui-card agent-ui-reasoning ${status}`}
      open={open}
      onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}
      data-testid="card-reasoning"
    >
      <summary className="agent-ui-reasoning-summary">
        {status === 'working'
          ? <AnimatedIcon name="tools.thinking" state="running" mode="loop" size={14} />
          : <AppIcon name="tools.thinking" size={14} />}
        <strong>{title}</strong>
        {stepCount != null && <span className="agent-ui-reasoning-steps">{stepCount} steps</span>}
        <span className="agent-ui-reasoning-status">
          <StatusIcon status={status} />
          <span>{statusLabel(status)}</span>
        </span>
      </summary>
      <div className="agent-ui-reasoning-body">
        {summary && <p>{summary}</p>}
        {content && <p>{content}</p>}
      </div>
    </details>
  );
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
     <div className="agent-ui-section-heading"><div><span className="agent-ui-eyebrow"><AppIcon name="tools.diff" size={12} /> File changes</span><strong>Line-level diff</strong></div><span className="agent-ui-diff-scope"><span>{scope}</span><strong>{files.length} {files.length === 1 ? 'file' : 'files'}</strong></span></div>
    <div className="agent-ui-diff-layout">
       <nav className="agent-ui-file-list" aria-label="Changed files">{files.map((file) => <button type="button" key={file.path} className={file.path === activeFile.path ? 'selected' : ''} onClick={() => chooseFile(file.path)} data-testid={`button-diff-file-${file.path}`}><AppIcon name="chrome.fileCode" size={14} /><span><strong>{file.path}</strong><small><em className={`agent-ui-operation ${file.operation ?? 'edit'}`}>{file.operation ?? 'edit'}</em><b>+{file.addedLines ?? 0}</b><i>−{file.removedLines ?? 0}</i></small></span>{file.path === activeFile.path && <AppIcon name="chrome.chevronRight" size={14} />}</button>)}</nav>
      <div className="agent-ui-diff-main">
        <div className="agent-ui-diff-toolbar">
          <span><AppIcon name="chrome.code" size={13} /> {activeFile.language ?? activeFile.path.split('.').pop() ?? 'text'}</span>
          <span className="agent-ui-diff-stats"><b>+{activeFile.addedLines ?? 0}</b><i>−{activeFile.removedLines ?? 0}</i></span>
          <button type="button" className="agent-ui-copy-button" onClick={() => void copyDiff()} aria-label={copyState === 'failed' ? 'Copy diff failed' : copyState === 'copied' ? 'Diff copied' : 'Copy diff'} title={copyState === 'failed' ? 'Clipboard unavailable' : copyState === 'copied' ? 'Copied' : 'Copy diff'}>
            {copyState === 'copied' ? <AppIcon name="chrome.copied" size={13} /> : <AppIcon name="chrome.copy" size={13} />}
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
  approveBusy = false,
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
  approveBusy?: boolean;
}) {
  const [showDiff, setShowDiff] = useState(false);
  const actionable = state === 'pending';
  return <section className={`agent-ui-card agent-ui-approval-card ${state}`} aria-label="Approval request" data-testid="card-approval">
    <div className="agent-ui-approval-heading"><span className="agent-ui-card-icon"><AppIcon name="chrome.lock" size={14} /></span><div><span className="agent-ui-eyebrow"><AppIcon name="tools.approve" size={12} /> Approval boundary</span><h3>{title}</h3><p>{description}</p></div><span className="agent-ui-risk-label">{risk.toLowerCase()} risk</span></div>
     {files.length > 0 && <div className="agent-ui-approval-files"><button type="button" className="agent-ui-disclosure-button" onClick={() => setShowDiff((value) => !value)} aria-expanded={showDiff} data-testid="button-approval-diff"><AppIcon name="chrome.expand" size={14} className={showDiff ? 'agent-ui-chevron open' : 'agent-ui-chevron'} />{showDiff ? 'Hide diff' : 'Review'} {files.length} changed {files.length === 1 ? 'file' : 'files'}</button>{showDiff && <DiffView files={files} scope="Approval request" />}</div>}
    <div className="agent-ui-approval-footer"><span className="agent-ui-muted">{state === 'pending' ? 'Nothing is written until you approve.' : `Request ${state === 'approved' ? 'Complete' : state === 'rejected' ? 'Rejected' : 'Expired'}`}</span>{actionable && <div className="agent-ui-action-row"><button type="button" className="agent-ui-secondary-button" onClick={onReject} disabled={approveBusy} data-testid="button-approval-reject"><AppIcon name="chrome.close" size={14} />{rejectLabel}</button><button type="button" className="agent-ui-primary-button" onClick={onApprove} disabled={approveBusy} data-testid="button-approval-approve">{approveBusy ? <AnimatedIcon name="tools.approve" state="running" mode="loop" size={14} /> : <AppIcon name="chrome.check" size={14} />}{approveLabel}</button></div>}</div>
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
    <header className="agent-ui-preview-header"><div><span className="agent-ui-eyebrow"><AppIcon name="chrome.sparkles" size={13} /> Standalone foundation preview</span><h1>Agent UI components</h1><p>Mock states only. These components are not connected to Chat, Normal Agent, Ruflo, or Antigravity yet.</p></div><span className="agent-ui-preview-note"><AppIcon name="tools.approve" size={14} /> Approval behavior stays callback-driven</span></header>
    <div className="agent-ui-preview-grid">
      <div className="agent-ui-preview-column"><h2>Tool and reasoning states</h2>{groupedCalls.map((call) => <ToolCallCard key={call.id} call={call} />)}<ReasoningBlock {...agentUiFoundationMockData.reasoning} stepCount={12} /><RunSummary title="Validation stopped safely" summary="The run is reviewable, but the failed stage needs a corrected proposal." status="failed" metrics={[{ label: 'Stages', value: '2/4', detail: 'complete' }, { label: 'Files', value: 2, detail: 'in scope' }, { label: 'Recovery', value: '0/2', detail: 'attempts used' }]} usage={{ inputTokens: 18420, outputTokens: 2690, totalTokens: 21110, estimatedCostUsd: 0.0142 }} onRetry={() => undefined} /></div>
      <div className="agent-ui-preview-column"><h2>Stages and approval</h2><StageLedger stages={agentUiFoundationMockData.stages} /><ApprovalCard title="Apply the reviewed foundation changes?" description="Review both files and approve only when the line-level diff matches the requested scope." files={agentUiFoundationMockData.files} state={approvalState} onApprove={() => setApprovalState('approved')} onReject={() => setApprovalState('rejected')} /></div>
    </div>
  </main>;
}