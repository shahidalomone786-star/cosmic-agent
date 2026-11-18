import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  getGetIndependentAgentSessionQueryKey,
  getListIndependentAgentSessionsQueryKey,
  getStreamIndependentAgentEventsUrl,
  useCancelIndependentAgentSession,
  useContinueIndependentAgentSession,
  useCreateIndependentAgentSession,
  useGetIndependentAgentSession,
  useListAiModels,
  useListAiProviderStatuses,
  useListIndependentAgentSessions,
  type IndependentAgentEvent,
  type IndependentAgentSession,
} from '@workspace/api-client-react';
import { AnimatedIcon, AppIcon, resolveToolSemanticIcon, type SemanticIconName } from '../icons';
import './independent-agent-workspace.css';

type Props = { projectId?: string; projectName?: string; onExit: () => void };
type DisplayEvent = IndependentAgentEvent;

const isActive = (status?: string) => status === 'running' || status === 'queued';
const statusLabel = (status: string) => status.replaceAll('_', ' ');
const shortDate = (value: string) => {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Recently';
  return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(date);
};
const readableModel = (model: string) => model.split('/').at(-1)?.replaceAll('-', ' ') ?? model;
const eventKind = (event: DisplayEvent) => event.type.includes('tool') ? 'tool' : event.type.includes('terminal') ? 'terminal' : event.type.includes('file') ? 'file' : 'status';

function safeJson(value: unknown) {
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

function parseEventPayload(raw: string): DisplayEvent | null {
  try {
    const parsed = JSON.parse(raw) as { event?: DisplayEvent; data?: DisplayEvent } & Partial<DisplayEvent>;
    const candidate = parsed.event ?? parsed.data ?? parsed;
    if (!candidate || typeof candidate !== 'object' || typeof candidate.type !== 'string') return null;
    return candidate as DisplayEvent;
  } catch { return null; }
}

function IndependentEventRow({ event }: { event: DisplayEvent }) {
  const kind = eventKind(event);
  const iconName: SemanticIconName =
    event.tool
      ? resolveToolSemanticIcon(event.tool)
      : kind === 'tool'
        ? 'roles.fixer'
        : kind === 'terminal'
          ? 'chrome.terminal'
          : kind === 'file'
            ? 'chrome.fileCode'
            : 'chrome.circleDot';
  const isEventRunning = event.status === 'running' || event.status === 'in_progress' || event.status === 'queued';
  const hasToolDetails = Boolean(event.tool || event.input || event.output || event.exitCode !== undefined || event.durationMs !== undefined);
  return <article className={`ia-event ${kind}`} data-testid={`event-row-${event.id}`}>
    <span className="ia-event-icon">
      {isEventRunning
        ? <AnimatedIcon name={iconName} state="running" mode="loop" size={11} />
        : <AppIcon name={iconName} size={10} />}
    </span>
    <div className="ia-event-copy">
      <div className="ia-event-top">
        <div className="ia-event-message" data-testid={`text-event-message-${event.id}`}>{event.message}</div>
        <time className="ia-event-time" dateTime={event.timestamp}>{shortDate(event.timestamp)}</time>
      </div>
      {event.filePath && <div className="ia-event-detail"><span className="ia-panel-caption">{event.filePath}</span></div>}
      {hasToolDetails && <details className="ia-event-detail">
        <summary data-testid={`button-expand-event-${event.id}`}>{event.tool ?? 'Inspect activity'}{event.status ? ` · ${event.status}` : ''}</summary>
        {event.input && <div className="ia-tool-input"><label>Actual tool input</label><pre className="ia-code-output">{safeJson(event.input)}</pre></div>}
        {event.output && <div className="ia-tool-input"><label>{kind === 'terminal' ? 'Terminal output' : 'Tool result'}</label><pre className="ia-code-output">{event.output}</pre></div>}
        {(event.exitCode !== undefined || event.durationMs !== undefined) && <div className="ia-event-detail"><span className="ia-panel-caption">{event.exitCode !== undefined ? `Exit ${event.exitCode}` : ''}{event.exitCode !== undefined && event.durationMs !== undefined ? ' · ' : ''}{event.durationMs !== undefined ? `${event.durationMs} ms` : ''}</span></div>}
      </details>}
    </div>
  </article>;
}

function DiffView({ path, diff }: { path: string; diff: string }) {
  return <div className="ia-diff-view">
    <div className="ia-diff-title" title={path}>{path}</div>
    <pre className="ia-diff" data-testid={`diff-content-${path.replace(/[^a-zA-Z0-9]+/g, '-')}`}>{diff.split('\n').map((line, index) => <span className={`ia-diff-line ${line.startsWith('+') && !line.startsWith('+++') ? 'added' : line.startsWith('-') && !line.startsWith('---') ? 'removed' : ''}`} key={`${index}-${line}`}>{line || ' '}</span>)}</pre>
  </div>;
}

export function IndependentAgentWorkspace({ projectId = 'default', projectName = 'Current project', onExit }: Props) {
  const queryClient = useQueryClient();
  const { data: listPayload, isLoading: listLoading, isError: listError, error: listErrorValue, refetch: retryList } = useListIndependentAgentSessions({ projectId });
  const { data: models } = useListAiModels();
  const { data: providers } = useListAiProviderStatuses();
  const createSession = useCreateIndependentAgentSession();
  const cancelSession = useCancelIndependentAgentSession();
  const continueSession = useContinueIndependentAgentSession();
  const [activeId, setActiveId] = useState('');
  const [task, setTask] = useState('');
  const [search, setSearch] = useState('');
  const [selectedProvider, setSelectedProvider] = useState('');
  const [selectedModel, setSelectedModel] = useState('');
  const [selectedFile, setSelectedFile] = useState('');
  const [continueMessage, setContinueMessage] = useState('');
  const [errorMessage, setErrorMessage] = useState('');
  const [streamIssue, setStreamIssue] = useState('');
  const [mobileOpen, setMobileOpen] = useState(false);
  const [working, setWorking] = useState(false);
  const sessionQueryKey = useMemo(() => getGetIndependentAgentSessionQueryKey(activeId), [activeId]);
  const { data: session, isLoading: sessionLoading, isError: sessionError, refetch: retrySession } = useGetIndependentAgentSession(activeId, {
    query: { enabled: Boolean(activeId), queryKey: sessionQueryKey, refetchInterval: (query) => isActive(query.state.data?.status) ? 2500 : false },
  });
  const streamAbort = useRef<AbortController | null>(null);
  const sessions = listPayload?.sessions ?? [];
  const availableModels = useMemo(() => (models ?? []).filter((model) => model.enabled), [models]);
  const defaultModel = availableModels.find((model) => model.recommended)?.id ?? availableModels[0]?.id ?? '';
  const providerOptions = useMemo(() => [...new Set(availableModels.map((model) => model.provider))], [availableModels]);
  const defaultProvider = availableModels.find((model) => model.id === defaultModel)?.provider ?? providerOptions[0] ?? '';
  const effectiveProvider = selectedProvider || defaultProvider;
  const providerModels = useMemo(
    () => availableModels.filter((model) => model.provider === effectiveProvider),
    [availableModels, effectiveProvider],
  );
  const providerDefaultModel = providerModels.find((model) => model.recommended)?.id ?? providerModels[0]?.id ?? '';
  const effectiveModel = providerModels.some((model) => model.id === selectedModel) ? selectedModel : providerDefaultModel;
  const visibleSessions = useMemo(() => sessions.filter((item) => item.task.toLowerCase().includes(search.trim().toLowerCase())), [sessions, search]);
  const activeSession = session ?? sessions.find((item) => item.id === activeId);
  const events = useMemo(() => (activeSession?.events ?? []).filter((event) => event.type !== 'model_stream'), [activeSession?.events]);
  const changedFiles = activeSession?.changedFiles ?? [];
  const streamedResponse = (activeSession?.events ?? [])
    .filter((event) => event.type === 'model_stream')
    .map((event) => event.output ?? '')
    .join('');
  const currentFile = changedFiles.find((file) => file.path === selectedFile) ?? changedFiles[0];
  const providerStatus = providers?.find((provider) => provider.provider === activeSession?.provider);

  useEffect(() => {
    if (!selectedModel && defaultModel) setSelectedModel(defaultModel);
  }, [defaultModel, selectedModel]);
  useEffect(() => {
    if (!selectedProvider && defaultProvider) setSelectedProvider(defaultProvider);
  }, [defaultProvider, selectedProvider]);
  useEffect(() => {
    if (selectedModel && !providerModels.some((model) => model.id === selectedModel)) {
      setSelectedModel(providerDefaultModel);
    }
  }, [providerDefaultModel, providerModels, selectedModel]);
  useEffect(() => {
    if (activeSession && !changedFiles.some((file) => file.path === selectedFile)) setSelectedFile(changedFiles[0]?.path ?? '');
  }, [activeSession?.id, changedFiles, selectedFile]);

  const applyStreamEvent = useCallback((event: DisplayEvent, id: string) => {
    queryClient.setQueryData<IndependentAgentSession>(getGetIndependentAgentSessionQueryKey(id), (previous) => {
      if (!previous) return previous;
      const existingIndex = previous.events.findIndex((item) => item.id === event.id);
      const nextEvents = existingIndex >= 0
        ? previous.events.map((item) => item.id === event.id ? event : item)
        : [...previous.events, event];
      return { ...previous, events: nextEvents, updatedAt: event.timestamp };
    });
    if (event.type === 'file_changed' || ['agent_completed', 'agent_failed', 'agent_cancelled'].includes(event.type)) {
      void queryClient.invalidateQueries({ queryKey: getGetIndependentAgentSessionQueryKey(id) });
      void queryClient.invalidateQueries({ queryKey: getListIndependentAgentSessionsQueryKey({ projectId }) });
    }
  }, [projectId, queryClient]);

  useEffect(() => {
    streamAbort.current?.abort();
    setStreamIssue('');
    if (!activeId || !isActive(activeSession?.status)) return;
    const controller = new AbortController();
    streamAbort.current = controller;
    const connect = async () => {
      try {
        const response = await fetch(getStreamIndependentAgentEventsUrl(activeId), { credentials: 'include', headers: { Accept: 'text/event-stream' }, signal: controller.signal });
        if (!response.ok || !response.body) throw new Error(response.status === 401 ? 'Sign in again to reconnect to this session.' : `Activity stream unavailable (${response.status}).`);
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (!controller.signal.aborted) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true });
          const blocks = buffer.split(/\r?\n\r?\n/);
          buffer = blocks.pop() ?? '';
          for (const block of blocks) {
            const data = block.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('\n');
            if (!data || data === '[DONE]') continue;
            const event = parseEventPayload(data);
            if (event) applyStreamEvent(event, activeId);
          }
        }
      } catch (cause) {
        if (!controller.signal.aborted) setStreamIssue(cause instanceof Error ? cause.message : 'Could not connect to live activity.');
      }
    };
    void connect();
    return () => controller.abort();
  }, [activeId, activeSession?.status, applyStreamEvent]);

  useEffect(() => () => streamAbort.current?.abort(), []);

  const submitTask = async (event: FormEvent) => {
    event.preventDefault();
    const cleanTask = task.trim();
    if (!cleanTask || !effectiveModel || working) return;
    setWorking(true); setErrorMessage('');
    try {
      const created = await createSession.mutateAsync({ data: { task: cleanTask, model: effectiveModel, projectId } });
      setActiveId(created.id); setTask(''); setContinueMessage(''); setSelectedFile('');
      queryClient.setQueryData(getGetIndependentAgentSessionQueryKey(created.id), created);
      await queryClient.invalidateQueries({ queryKey: getListIndependentAgentSessionsQueryKey({ projectId }) });
    } catch (cause) {
      setErrorMessage(cause instanceof Error ? cause.message : 'The task could not be started. Try again.');
    } finally { setWorking(false); }
  };

  const cancel = async () => {
    if (!activeId || working) return;
    setWorking(true); setErrorMessage('');
    try {
      const updated = await cancelSession.mutateAsync({ sessionId: activeId });
      queryClient.setQueryData(getGetIndependentAgentSessionQueryKey(activeId), updated);
      await queryClient.invalidateQueries({ queryKey: getListIndependentAgentSessionsQueryKey({ projectId }) });
    } catch (cause) { setErrorMessage(cause instanceof Error ? cause.message : 'Could not cancel this session.'); }
    finally { setWorking(false); }
  };

  const resume = async () => {
    if (!activeId || working) return;
    setWorking(true); setErrorMessage('');
    try {
      const updated = await continueSession.mutateAsync({ sessionId: activeId, data: continueMessage.trim() ? { message: continueMessage.trim() } : undefined });
      queryClient.setQueryData(getGetIndependentAgentSessionQueryKey(activeId), updated);
      setContinueMessage('');
      await queryClient.invalidateQueries({ queryKey: getListIndependentAgentSessionsQueryKey({ projectId }) });
    } catch (cause) { setErrorMessage(cause instanceof Error ? cause.message : 'Could not continue this session.'); }
    finally { setWorking(false); }
  };

  const resetWorkspace = () => { setActiveId('');setErrorMessage('');setStreamIssue('');setSelectedFile('');setMobileOpen(false); };
  const hasProvider = providerStatus ? providerStatus.available : Boolean(activeSession?.provider);

  return <div className="pix-independent" data-testid="independent-agent-workspace">
    <aside className={`ia-sidebar ${mobileOpen ? 'mobile-open' : ''}`} aria-label="Independent agent session history">
      <div className="ia-brand-row">
        <span className="ia-brand-mark"><AppIcon name="chrome.aperture" size={16} /></span>
        <span className="ia-brand-copy"><strong>Pix</strong><small>Independent agent</small></span>
        {mobileOpen && <button type="button" className="ia-control" onClick={() => setMobileOpen(false)} aria-label="Close session history" data-testid="button-close-history"><AppIcon name="chrome.close" size={14} /></button>}
      </div>
      <div className="ia-project-pill" data-testid="text-project-name"><span className="ia-project-dot" /><AppIcon name="chrome.folderGit" size={13} /><span>{projectName}</span><AppIcon name="chrome.expand" size={12} /></div>
      <button type="button" className="ia-new-task" onClick={resetWorkspace} data-testid="button-new-task"><AppIcon name="chrome.plus" size={14} /> New independent task</button>
      <label className="ia-search"><AppIcon name="chrome.search" size={13} /><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search sessions" aria-label="Search sessions" data-testid="input-session-search" /></label>
      <div className="ia-history-label"><span>Recent sessions</span><span>{sessions.length}</span></div>
      <div className="ia-session-list" data-testid="list-agent-sessions">
        {listLoading && <div className="ia-loading" aria-label="Loading sessions">{[0, 1, 2].map((item) => <div className="ia-skeleton" key={item} />)}</div>}
        {listError && <div className="ia-empty-history" role="alert">Session history could not load. <button type="button" className="ia-control" onClick={() => void retryList()} data-testid="button-retry-sessions">Retry</button></div>}
        {!listLoading && !listError && visibleSessions.length === 0 && <div className="ia-empty-history" data-testid="empty-session-history">{sessions.length ? 'No sessions match this search.' : 'Your independent sessions will be saved here when you start a task.'}</div>}
        {visibleSessions.map((item) => <div className={`ia-session ${activeId === item.id ? 'active' : ''}`} key={item.id}>
          <button type="button" className="ia-session-select" onClick={() => { setActiveId(item.id);setMobileOpen(false);setErrorMessage(''); }} data-testid={`button-open-session-${item.id}`}>
            <strong>{item.task}</strong>
            <span className="ia-session-meta"><i className={`ia-session-state ${item.status}`} /><span>{statusLabel(item.status)}</span><span>·</span><span>{shortDate(item.updatedAt)}</span></span>
          </button>
        </div>)}
      </div>
      <div className="ia-sidebar-foot"><AppIcon name="chrome.shield" size={13} /><span>Private · persisted · resumable</span></div>
    </aside>

    <main className="ia-main">
      <header className="ia-topbar">
        <div className="ia-mobile-head">
          <button type="button" className="ia-menu-button" onClick={() => setMobileOpen(true)} aria-label="Open session history" data-testid="button-open-history"><AppIcon name="chrome.menu" size={15} /></button>
          <span className="ia-mobile-brand">Pix / Agent Mode</span>
        </div>
        <div className="ia-breadcrumb">
          <button type="button" className="ia-exit" onClick={onExit} aria-label="Return to chat" data-testid="button-exit-independent-agent"><AppIcon name="chrome.back" size={13} /><span>Chat</span></button>
          <AppIcon name="chrome.aperture" size={14} /><span>Workspace</span><span>/</span><strong>Agent Mode</strong>
        </div>
        <div className="ia-top-actions">
          <span className="ia-mode-label"><AppIcon name="chrome.activity" size={12} /> Autonomous session</span>
          {activeSession?.provider && <span className="ia-provider-chip" data-testid="text-session-provider">{activeSession.provider}</span>}
        </div>
      </header>

      <div className="ia-workspace">
        {listError && <div className="ia-error-banner ia-global-error" role="alert" data-testid="status-session-list-error"><AppIcon name="chrome.alertCircle" size={14} />{listErrorValue instanceof Error ? listErrorValue.message : 'Could not load saved sessions.'}<button type="button" className="ia-control" onClick={() => void retryList()} data-testid="button-retry-list">Retry</button></div>}
        {!activeId && <>
          <section className="ia-intro">
            <span className="ia-eyebrow">Agent mode · real tools · real results</span>
            <h1>Give Pix the whole task.</h1>
            <p>Describe an outcome. Pix works directly in your project, with live tool activity, terminal results, and every changed file ready to inspect.</p>
          </section>
          <form className="ia-compose" onSubmit={submitTask}>
            <textarea value={task} onChange={(event) => setTask(event.target.value)} maxLength={8000} placeholder="What should Pix build, change, or investigate?" aria-label="Describe an independent agent task" data-testid="input-independent-agent-task" />
            <div className="ia-compose-bottom">
              <div className="ia-compose-meta">
                <select className="ia-model-select" aria-label="Choose provider" value={effectiveProvider} onChange={(event) => {
                  const provider = event.target.value;
                  const nextModels = availableModels.filter((model) => model.provider === provider);
                  setSelectedProvider(provider);
                  setSelectedModel(nextModels.find((model) => model.recommended)?.id ?? nextModels[0]?.id ?? '');
                }} disabled={!providerOptions.length} data-testid="select-independent-agent-provider">
                  {providerOptions.length ? providerOptions.map((provider) => <option key={provider} value={provider}>{provider}</option>) : <option value="">Providers unavailable</option>}
                </select>
                <select className="ia-model-select" aria-label="Choose model" value={effectiveModel} onChange={(event) => setSelectedModel(event.target.value)} disabled={!providerModels.length} data-testid="select-independent-agent-model">
                  {providerModels.length ? providerModels.map((model) => <option key={model.id} value={model.id}>{model.displayName}</option>) : <option value="">Models unavailable</option>}
                </select>
                <span className="ia-secure-note"><AppIcon name="chrome.shield" size={11} /> Activity and results are persisted</span>
              </div>
              <button className="ia-start-button" type="submit" disabled={!task.trim() || !effectiveModel || working} data-testid="button-start-independent-agent">
                {working ? <AnimatedIcon name="states.running" state="running" mode="loop" size={13} /> : <AppIcon name="chrome.send" size={13} />} Run task
              </button>
            </div>
          </form>
        </>}

        {errorMessage && <div className="ia-error-banner" role="alert" data-testid="status-agent-error"><AppIcon name="chrome.alertCircle" size={14} />{errorMessage}</div>}

        {activeId && sessionLoading && <div className="ia-session-view" data-testid="loading-agent-session"><div className="ia-skeleton" /><div className="ia-skeleton" /><div className="ia-skeleton" /></div>}
        {activeId && sessionError && <div className="ia-error-banner ia-session-view" role="alert" data-testid="status-agent-session-error"><AppIcon name="chrome.alertCircle" size={14} />Could not load this session. <button type="button" className="ia-control" onClick={() => void retrySession()} data-testid="button-retry-session">Retry</button></div>}
        {activeId && !sessionLoading && activeSession && <section className="ia-session-view" aria-label="Independent agent session details">
          <div className="ia-session-heading">
            <div className="ia-session-heading-main">
              <div className="ia-session-kicker"><span>Task</span><span>·</span><span>{activeSession.iteration} {activeSession.iteration === 1 ? 'iteration' : 'iterations'}</span></div>
              <h2 data-testid="text-active-agent-task">{activeSession.task}</h2>
            </div>
            <div className="ia-session-controls">
              {isActive(activeSession.status)
                ? <button type="button" className="ia-control danger" onClick={() => void cancel()} disabled={working} data-testid="button-cancel-independent-agent">{working ? <AnimatedIcon name="chrome.stop" state="running" mode="loop" size={12} /> : <AppIcon name="chrome.stop" size={11} />} Cancel</button>
                : <button type="button" className="ia-control" onClick={() => void resume()} disabled={working || (activeSession.status === 'completed' && !continueMessage.trim())} data-testid="button-continue-independent-agent">{working ? <AnimatedIcon name="chrome.play" state="continuing" mode="loop" size={12} /> : <AppIcon name="chrome.plus" size={12} />} Continue</button>}
              <button type="button" className="ia-control" onClick={resetWorkspace} data-testid="button-return-to-task-entry">New task</button>
            </div>
          </div>
          <div className="ia-session-stats">
            <span className={`ia-status-badge ${activeSession.status}`} data-testid="status-independent-agent"><i className="ia-status-pulse" />{statusLabel(activeSession.status)}</span>
            <span className="ia-stat" data-testid="text-session-model"><AppIcon name="chrome.code" size={11} />{readableModel(activeSession.model)}</span>
            <span className="ia-stat" data-testid="text-session-provider-detail"><AppIcon name="chrome.circleDot" size={10} />{activeSession.provider || 'Provider unavailable'}{providerStatus ? hasProvider ? ' · ready' : ' · unavailable' : ''}</span>
            <span className="ia-stat" data-testid="text-session-usage"><AppIcon name="chrome.activity" size={11} />{activeSession.usage.totalTokens.toLocaleString()} tokens</span>
            <span className="ia-stat" data-testid="text-session-updated"><AppIcon name="states.waiting" size={11} />Updated {shortDate(activeSession.updatedAt)}</span>
          </div>
          {streamIssue && isActive(activeSession.status) && <div className="ia-error-banner" role="status" data-testid="status-event-stream-error"><AppIcon name="chrome.alertCircle" size={13} />{streamIssue} Session state will continue to refresh from saved activity.</div>}
          <div className="ia-session-grid">
            <section className="ia-activity-panel" aria-label="Live agent activity">
              <div className="ia-panel-heading">
                <div className="ia-panel-title"><AppIcon name="chrome.activity" size={13} /> Activity</div>
                <span className="ia-panel-caption" data-testid="text-event-count">{events.length} events</span>
              </div>
              {events.length ? <div className="ia-event-list">{events.map((event) => <IndependentEventRow key={event.id} event={event} />)}</div>
                : <div className="ia-empty-activity" data-testid="empty-agent-activity"><AnimatedIcon name="chrome.activity" state={isActive(activeSession.status) ? 'running' : 'idle'} mode="loop" size={19} /><div><strong>{isActive(activeSession.status) ? 'Waiting for the first tool result' : 'No activity recorded'}</strong><p>{isActive(activeSession.status) ? 'Live status and completed tool results appear here as the session progresses.' : 'This saved session has no user-facing activity events.'}</p></div></div>}
              {isActive(activeSession.status) && <div className="ia-live-response" data-testid="text-live-agent-response"><span>Live response</span><p>{streamedResponse || 'Pix is working through the task…'}</p></div>}
              {activeSession.response && <div className="ia-event-list"><article className="ia-event"><span className="ia-event-icon"><AppIcon name="chrome.check" size={10} /></span><div className="ia-event-copy"><div className="ia-event-message" data-testid="text-agent-final-response">{activeSession.response}</div></div></article></div>}
              {activeSession.error && <div className="ia-error-banner" data-testid="text-agent-session-error"><AppIcon name="chrome.alertCircle" size={13} />{activeSession.error}</div>}
              {!isActive(activeSession.status) && <div className="ia-compose" style={{ margin: '0 12px 12px', width: 'auto', padding: 10 }}>
                 <input value={continueMessage} onChange={(event) => setContinueMessage(event.target.value)} placeholder={activeSession.status === 'completed' ? 'Describe the follow-up task to continue' : 'Add context before continuing (optional)'} aria-label={activeSession.status === 'completed' ? 'Required follow-up task' : 'Optional continuation message'} data-testid="input-continue-message" style={{ width: '100%', border: 0, outline: 0, background: 'transparent', color: 'var(--ia-text)', fontSize: 10, padding: '3px 2px 9px' }} />
                <div style={{ display: 'flex', justifyContent: 'flex-end' }}><button type="button" className="ia-control" onClick={() => void resume()} disabled={working || (activeSession.status === 'completed' && !continueMessage.trim())} data-testid="button-resume-with-message"><AppIcon name="chrome.send" size={11} /> Continue session</button></div>
              </div>}
            </section>
            <aside className="ia-files-panel" aria-label="Changed files">
              <div className="ia-panel-heading"><div className="ia-panel-title"><AppIcon name="chrome.fileCode" size={13} /> Changed files</div><span className="ia-panel-caption" data-testid="text-changed-file-count">{changedFiles.length}</span></div>
              {changedFiles.length ? <>
                <div className="ia-file-list">{changedFiles.map((file) => <button type="button" className={`ia-file-item ${currentFile?.path === file.path ? 'selected' : ''}`} key={file.path} onClick={() => setSelectedFile(file.path)} title={file.path} data-testid={`button-inspect-file-${file.path.replace(/[^a-zA-Z0-9]+/g, '-')}`}><AppIcon name="chrome.fileCode" size={12} /><span className="ia-file-path">{file.path}</span><span className="ia-file-op">{file.operation}</span></button>)}</div>
                {currentFile && <DiffView path={currentFile.path} diff={currentFile.diff} />}
              </> : <div className="ia-empty-history" data-testid="empty-changed-files">Changed files and their actual diffs will appear here as Pix updates the workspace.</div>}
            </aside>
          </div>
        </section>}
      </div>
    </main>
    {mobileOpen && <button type="button" aria-label="Close session history overlay" className="ia-drawer-overlay" onClick={() => setMobileOpen(false)} data-testid="button-dismiss-history-overlay" />}
  </div>;
}

export default IndependentAgentWorkspace;
