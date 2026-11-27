import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatedIcon, AppIcon } from '../icons';
import { withSessionInit } from '@/lib/session-token';
import FileCodeEditor from './file-code-editor';

export const EREN_DEV_SERVER_DISABLED_MESSAGE =
  'This project needs a dev server (enable shell mode, or ask Eren for a static version).';

export const EREN_PREVIEW_SANDBOX =
  'allow-scripts allow-forms allow-modals allow-popups';

export type ErenPreviewTab = 'preview' | 'console' | 'files';
export type ErenPreviewDevice = '390' | '768' | '1440' | 'fit';
export type ErenPreviewStatus = 'live' | 'updating' | 'error';

export interface ErenPreviewConsoleEntry {
  id: string;
  level: 'log' | 'info' | 'warn' | 'error';
  kind: 'console' | 'error' | 'resource_error' | 'unhandledrejection' | 'dev_server';
  message: string;
  url?: string;
  line?: number;
  column?: number;
  timestamp: number;
}

export interface ErenPreviewFileEntry {
  path: string;
  type: 'file' | 'directory';
  size?: number;
}

export interface ErenPreviewInfo {
  projectId: string;
  hasEntryFile: boolean;
  entryFiles: string[];
  defaultEntryPath: string | null;
  hasDevScript: boolean;
  hasStartScript: boolean;
  devScriptName: string | null;
  terminalMode: 'shell' | 'checks';
  devServer: {
    running: boolean;
    name: string | null;
    port: number | null;
    startedAt: number | null;
    state?: 'starting' | 'running' | 'healthy' | 'stopped' | 'completed' | 'crashed' | 'failed';
    healthStatus?: 'unknown' | 'starting' | 'listening' | 'unhealthy' | 'stopped';
    pid?: number | null;
    exitCode?: number | null;
    failureReason?: string | null;
    restartCount?: number;
    lastRestartAt?: number | null;
  };
}

export interface ErenPreviewPersistedState {
  open?: boolean;
  dismissed?: boolean;
  tab: ErenPreviewTab;
  device: ErenPreviewDevice;
  pagePath: string;
  splitWidthPct: number;
}

export interface ErenLivePreviewInitialTestState {
  info?: ErenPreviewInfo;
  files?: ErenPreviewFileEntry[];
  token?: string | null;
  tab?: ErenPreviewTab;
  device?: ErenPreviewDevice;
  pagePath?: string;
  status?: ErenPreviewStatus;
  consoleEntries?: ErenPreviewConsoleEntry[];
  selectedFile?: { path: string; content: string; binary?: boolean; error?: string } | null;
}

export interface ErenLivePreviewPanelProps {
  open: boolean;
  projectId: string;
  userId: string;
  changedFiles?: Array<{ path: string; operation?: string }>;
  requestedPath?: string | null;
  onConsumeRequestedPath?: () => void;
  onDismiss: () => void;
  onAskErenToFix?: (promptText: string) => void;
  testInitialState?: ErenLivePreviewInitialTestState;
}

const MAX_CONSOLE_ENTRIES = 250;

export function isHtmlPreviewPath(filePath: string): boolean {
  return /\.html?$/i.test(filePath.trim());
}

export function sanitizePreviewPagePath(rawInput: string): string {
  const withoutHash = rawInput.split('#')[0] ?? '';
  const [pathOnly, queryOnly] = withoutHash.split('?');
  const cleanedSegments = (pathOnly ?? '')
    .replace(/\\/g, '/')
    .split('/')
    .map((seg) => seg.trim())
    .filter((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
  const normalizedPath = cleanedSegments.join('/');
  if (!queryOnly) return normalizedPath;
  return `${normalizedPath}?${queryOnly}`;
}

export function buildPreviewIframeUrl(
  token: string,
  pagePath: string,
  reloadNonce: number,
): string {
  if (!token) return '';
  const clean = sanitizePreviewPagePath(pagePath);
  const [pathnamePart, queryPart] = clean.split('?');
  const base = `/api/eren/preview/${encodeURIComponent(token)}/${pathnamePart ?? ''}`;
  const params = new URLSearchParams(queryPart ?? '');
  params.set('_r', String(reloadNonce));
  return `${base}?${params.toString()}`;
}

function previewStateStorageKey(userId: string, projectId: string): string {
  return `eren-preview:v1:${userId || 'anon'}:${projectId || 'default'}`;
}

export function loadPreviewPanelState(
  userId: string,
  projectId: string,
): ErenPreviewPersistedState {
  const defaults: ErenPreviewPersistedState = {
    tab: 'preview',
    device: 'fit',
    pagePath: '',
    splitWidthPct: 46,
  };
  if (typeof window === 'undefined' || !window.localStorage) {
    return defaults;
  }
  try {
    const raw = window.localStorage.getItem(previewStateStorageKey(userId, projectId));
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<ErenPreviewPersistedState>;
    return {
      ...(typeof parsed.open === 'boolean' ? { open: parsed.open } : {}),
      ...(typeof parsed.dismissed === 'boolean' ? { dismissed: parsed.dismissed } : {}),
      tab:
        parsed.tab === 'preview' || parsed.tab === 'console' || parsed.tab === 'files'
          ? parsed.tab
          : 'preview',
      device:
        parsed.device === '390' ||
        parsed.device === '768' ||
        parsed.device === '1440' ||
        parsed.device === 'fit'
          ? parsed.device
          : 'fit',
      pagePath: typeof parsed.pagePath === 'string' ? sanitizePreviewPagePath(parsed.pagePath) : '',
      splitWidthPct:
        typeof parsed.splitWidthPct === 'number' &&
        parsed.splitWidthPct >= 25 &&
        parsed.splitWidthPct <= 72
          ? parsed.splitWidthPct
          : 46,
    };
  } catch {
    return defaults;
  }
}

export function savePreviewPanelState(
  userId: string,
  projectId: string,
  patch: Partial<ErenPreviewPersistedState>,
): ErenPreviewPersistedState {
  const current = loadPreviewPanelState(userId, projectId);
  const next: ErenPreviewPersistedState = {
    ...current,
    ...patch,
    ...(patch.pagePath !== undefined ? { pagePath: sanitizePreviewPagePath(patch.pagePath) } : {}),
  };
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      window.localStorage.setItem(previewStateStorageKey(userId, projectId), JSON.stringify(next));
    } catch {
      // ignore storage quota / privacy errors
    }
  }
  return next;
}

export function formatConsoleErrorsForEren(
  entries: ErenPreviewConsoleEntry[],
  pagePath: string,
): string {
  const problems = entries.filter(
    (entry) =>
      entry.level === 'error' ||
      entry.kind === 'error' ||
      entry.kind === 'resource_error' ||
      entry.kind === 'unhandledrejection' ||
      entry.level === 'warn',
  );
  const selected = problems.length > 0 ? problems.slice(-15) : entries.slice(-10);
  const headerPath = pagePath ? `/${pagePath}` : '/';
  if (selected.length === 0) {
    return `Please inspect the live preview at ${headerPath} and fix any rendering or console issues you find.`;
  }
  const lines = selected.map((entry) => {
    const loc =
      entry.url && entry.line
        ? ` (${entry.url}:${entry.line}${entry.column ? `:${entry.column}` : ''})`
        : entry.url
          ? ` (${entry.url})`
          : '';
    return `- [${entry.kind}/${entry.level}] ${entry.message}${loc}`;
  });
  return `Fix these live preview console errors from ${headerPath}:\n\n${lines.join('\n')}`;
}

export function ErenLivePreviewPanel({
  open,
  projectId,
  userId,
  changedFiles = [],
  requestedPath,
  onConsumeRequestedPath,
  onDismiss,
  onAskErenToFix,
  testInitialState,
}: ErenLivePreviewPanelProps) {
  const persisted = useMemo(() => loadPreviewPanelState(userId, projectId), [userId, projectId]);
  const [tab, setTab] = useState<ErenPreviewTab>(testInitialState?.tab ?? persisted.tab);
  const [device, setDevice] = useState<ErenPreviewDevice>(testInitialState?.device ?? persisted.device);
  const [pagePath, setPagePath] = useState<string>(
    testInitialState?.pagePath !== undefined ? testInitialState.pagePath : persisted.pagePath,
  );
  const [pathInput, setPathInput] = useState<string>(
    testInitialState?.pagePath !== undefined ? testInitialState.pagePath : persisted.pagePath,
  );
  const [status, setStatus] = useState<ErenPreviewStatus>(testInitialState?.status ?? 'updating');
  const [token, setToken] = useState<string | null>(
    testInitialState?.token !== undefined ? testInitialState.token : null,
  );
  const [info, setInfo] = useState<ErenPreviewInfo | null>(testInitialState?.info ?? null);
  const [files, setFiles] = useState<ErenPreviewFileEntry[]>(testInitialState?.files ?? []);
  const [liveChangedPaths, setLiveChangedPaths] = useState<Record<string, string>>({});
  const [reloadNonce, setReloadNonce] = useState<number>(1);
  const [consoleEntries, setConsoleEntries] = useState<ErenPreviewConsoleEntry[]>(
    testInitialState?.consoleEntries ?? [],
  );
  const [devServerBusy, setDevServerBusy] = useState(false);
  const [devServerError, setDevServerError] = useState<string | null>(null);
  const [selectedFile, setSelectedFile] = useState<{
    path: string;
    content: string;
    binary?: boolean;
    loading?: boolean;
    error?: string;
  } | null>(testInitialState?.selectedFile ?? null);

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const hasLoadErrorRef = useRef<boolean>(false);
  const tokenExpiryRef = useRef<number>(0);
  const pagePathRef = useRef<string>(pagePath);
  const autoStartAttemptedRef = useRef<string | null>(null);
  pagePathRef.current = pagePath;

  // Reset persisted view when project/user switches
  useEffect(() => {
    if (testInitialState) return;
    const next = loadPreviewPanelState(userId, projectId);
    setTab(next.tab);
    setDevice(next.device);
    setPagePath(next.pagePath);
    setPathInput(next.pagePath);
    setSelectedFile(null);
    setLiveChangedPaths({});
    setConsoleEntries([]);
    autoStartAttemptedRef.current = null;
  }, [projectId, userId, testInitialState]);

  // Persist tab / device / pagePath
  useEffect(() => {
    if (testInitialState) return;
    savePreviewPanelState(userId, projectId, { tab, device, pagePath });
  }, [userId, projectId, tab, device, pagePath, testInitialState]);

  // Handle explicit path navigation requested externally (e.g. clicking foo.html in Eren action rows)
  useEffect(() => {
    if (!requestedPath) return;
    const clean = sanitizePreviewPagePath(requestedPath);
    setPagePath(clean);
    setPathInput(clean);
    setTab('preview');
    hasLoadErrorRef.current = false;
    setStatus('updating');
    setReloadNonce((n) => n + 1);
    onConsumeRequestedPath?.();
  }, [requestedPath, onConsumeRequestedPath]);

  const fetchToken = useCallback(async (): Promise<string | null> => {
    try {
      const res = await fetch(
        '/api/eren/preview/token',
        withSessionInit({
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ projectId }),
        }),
      );
      if (!res.ok) return null;
      const data = (await res.json()) as { token?: string; expiresAt?: number };
      if (data.token) {
        setToken(data.token);
        tokenExpiryRef.current = data.expiresAt ?? Date.now() + 15 * 60_000;
        return data.token;
      }
    } catch {
      // ignore transient network failure
    }
    return null;
  }, [projectId]);

  const fetchInfoAndFiles = useCallback(async () => {
    try {
      const [infoRes, filesRes] = await Promise.all([
        fetch(
          `/api/eren/preview/info?projectId=${encodeURIComponent(projectId)}`,
          withSessionInit(),
        ),
        fetch(
          `/api/eren/preview/files?projectId=${encodeURIComponent(projectId)}`,
          withSessionInit(),
        ),
      ]);
      if (infoRes.ok) {
        const nextInfo = (await infoRes.json()) as ErenPreviewInfo;
        setInfo(nextInfo);
        if (!pagePathRef.current && nextInfo.defaultEntryPath) {
          setPagePath(nextInfo.defaultEntryPath);
          setPathInput(nextInfo.defaultEntryPath);
        }
      }
      if (filesRes.ok) {
        const data = (await filesRes.json()) as { files?: ErenPreviewFileEntry[] };
        if (Array.isArray(data.files)) {
          setFiles(data.files);
        }
      }
    } catch {
      // ignore transient failure
    }
  }, [projectId]);

  // Initial load + periodic token refresh when panel is open
  useEffect(() => {
    if (!open || testInitialState) return;
    let cancelled = false;
    let refreshTimer: number | null = null;

    const init = async () => {
      await Promise.all([fetchToken(), fetchInfoAndFiles()]);
      if (cancelled) return;
      refreshTimer = window.setInterval(() => {
        if (Date.now() > tokenExpiryRef.current - 120_000) {
          void fetchToken();
        }
      }, 30_000);
    };
    void init();

    return () => {
      cancelled = true;
      if (refreshTimer !== null) window.clearInterval(refreshTimer);
    };
  }, [open, projectId, fetchToken, fetchInfoAndFiles, testInitialState]);

  // Subscribe to SSE live-reload & process events
  useEffect(() => {
    if (!open || testInitialState) return;
    let cancelled = false;
    const abort = new AbortController();

    const connect = async () => {
      try {
        const res = await fetch(
          `/api/eren/preview/events?projectId=${encodeURIComponent(projectId)}`,
          withSessionInit({
            headers: { Accept: 'text/event-stream' },
            signal: abort.signal,
          }),
        );
        if (!res.ok || !res.body) return;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (!cancelled) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split(/\r?\n\r?\n/);
          buffer = frames.pop() ?? '';
          for (const frame of frames) {
            const lines = frame.split(/\r?\n/);
            const dataLine = lines.find((line) => line.startsWith('data:'));
            if (!dataLine) continue;
            try {
              const payload = JSON.parse(dataLine.slice(5).trim()) as {
                type?: string;
                paths?: string[];
                event?: string;
                running?: boolean;
                name?: string;
                port?: number;
                state?: string;
                exitCode?: number | null;
                failureReason?: string | null;
                line?: string;
                chunk?: string;
              };
              if (payload.type === 'file_changed') {
                setStatus('updating');
                hasLoadErrorRef.current = false;
                if (Array.isArray(payload.paths)) {
                  setLiveChangedPaths((prev) => {
                    const next = { ...prev };
                    for (const p of payload.paths ?? []) {
                      next[p] = 'updated';
                    }
                    return next;
                  });
                }
                void fetchInfoAndFiles();
                setReloadNonce((n) => n + 1);
              } else if (payload.type === 'process_status') {
                void fetchInfoAndFiles();
                if (payload.running === true || payload.event === 'started') {
                  hasLoadErrorRef.current = false;
                  setDevServerError(null);
                  setStatus('updating');
                  setReloadNonce((n) => n + 1);
                } else if (
                  payload.state === 'crashed' ||
                  payload.state === 'failed' ||
                  payload.event === 'crashed' ||
                  payload.event === 'failed'
                ) {
                  setStatus('error');
                  setDevServerError(
                    payload.failureReason ??
                      (typeof payload.exitCode === 'number'
                        ? `Dev server exited unexpectedly (exit code ${payload.exitCode}).`
                        : 'Dev server stopped unexpectedly.'),
                  );
                }
              } else if (payload.type === 'process_log' && (payload.line ?? payload.chunk)) {
                const textPayload = payload.line ?? payload.chunk ?? '';
                const linesArr = textPayload
                  .split(/\r?\n/)
                  .map((l) => l.trimEnd())
                  .filter(Boolean);
                if (linesArr.length > 0) {
                  setConsoleEntries((prev) =>
                    [
                      ...prev,
                      ...linesArr.map((lineText, idx) => ({
                        id: `srv-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
                        level: /\b(error|err|exception|failed)\b/i.test(lineText)
                          ? ('error' as const)
                          : ('info' as const),
                        kind: 'dev_server' as const,
                        message: lineText,
                        timestamp: Date.now(),
                      })),
                    ].slice(-MAX_CONSOLE_ENTRIES),
                  );
                }
              }
            } catch {
              // ignore malformed SSE payloads
            }
          }
        }
      } catch {
        // ignore abort/network error while closed
      }
    };

    void connect();
    return () => {
      cancelled = true;
      abort.abort();
    };
  }, [open, projectId, fetchInfoAndFiles, testInitialState]);

  // Listen for console / runtime / resource errors posted by injected preview console bridge
  useEffect(() => {
    if (!open || typeof window === 'undefined') return;
    const onMessage = (event: MessageEvent) => {
      const iframeWindow = iframeRef.current?.contentWindow;
      if (iframeWindow && event.source && event.source !== iframeWindow) return;
      const data = event.data as
        | {
            source?: string;
            kind?: string;
            type?: string;
            level?: string;
            message?: string;
            url?: string;
            line?: number;
            column?: number;
            timestamp?: number;
          }
        | null
        | undefined;
      if (!data || data.source !== 'eren-preview-bridge') return;

      const msgType = data.kind ?? data.type;
      if (msgType === 'ready') {
        if (!hasLoadErrorRef.current) {
          setStatus('live');
        }
        return;
      }

      const kind: ErenPreviewConsoleEntry['kind'] =
        msgType === 'error' ||
        msgType === 'resource_error' ||
        msgType === 'unhandledrejection'
          ? msgType
          : 'console';
      const level: ErenPreviewConsoleEntry['level'] =
        data.level === 'error' ||
        kind === 'error' ||
        kind === 'resource_error' ||
        kind === 'unhandledrejection'
          ? 'error'
          : data.level === 'warn'
            ? 'warn'
            : data.level === 'info'
              ? 'info'
              : 'log';

      if (level === 'error') {
        hasLoadErrorRef.current = true;
        setStatus('error');
      }

      setConsoleEntries((prev) =>
        [
          ...prev,
          {
            id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            level,
            kind,
            message: String(data.message ?? ''),
            ...(data.url ? { url: String(data.url) } : {}),
            ...(typeof data.line === 'number' ? { line: data.line } : {}),
            ...(typeof data.column === 'number' ? { column: data.column } : {}),
            timestamp: typeof data.timestamp === 'number' ? data.timestamp : Date.now(),
          },
        ].slice(-MAX_CONSOLE_ENTRIES),
      );
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [open]);

  const handleManualRefresh = async () => {
    hasLoadErrorRef.current = false;
    setStatus('updating');
    if (!token || Date.now() > tokenExpiryRef.current - 60_000) {
      await fetchToken();
    }
    await fetchInfoAndFiles();
    setReloadNonce((n) => n + 1);
  };

  const handleNavigateSubmit = (event: FormEvent) => {
    event.preventDefault();
    const clean = sanitizePreviewPagePath(pathInput);
    setPagePath(clean);
    setPathInput(clean);
    setTab('preview');
    hasLoadErrorRef.current = false;
    setStatus('updating');
    setReloadNonce((n) => n + 1);
  };

  const handleStartDevServer = useCallback(async () => {
    if (devServerBusy) return;
    setDevServerBusy(true);
    setDevServerError(null);
    try {
      const res = await fetch(
        '/api/eren/preview/dev-server/start',
        withSessionInit({
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ projectId }),
        }),
      );
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setDevServerError(body.error ?? 'Failed to start dev server.');
        return;
      }
      hasLoadErrorRef.current = false;
      setStatus('updating');
      await fetchInfoAndFiles();
      setReloadNonce((n) => n + 1);
    } catch (err) {
      setDevServerError(err instanceof Error ? err.message : 'Failed to start dev server.');
    } finally {
      setDevServerBusy(false);
    }
  }, [devServerBusy, fetchInfoAndFiles, projectId]);

  useEffect(() => {
    if (!open || testInitialState || !info) return;
    if (!info.hasDevScript || info.terminalMode !== 'shell' || info.devServer.running) return;
    if (autoStartAttemptedRef.current === projectId) return;
    autoStartAttemptedRef.current = projectId;
    void handleStartDevServer();
  }, [open, testInitialState, info, projectId, handleStartDevServer]);

  const handleStopDevServer = async () => {
    if (devServerBusy) return;
    setDevServerBusy(true);
    setDevServerError(null);
    try {
      await fetch(
        '/api/eren/preview/dev-server/stop',
        withSessionInit({
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ projectId }),
        }),
      );
      await fetchInfoAndFiles();
      setReloadNonce((n) => n + 1);
    } finally {
      setDevServerBusy(false);
    }
  };

  const handleOpenFileInTree = async (file: ErenPreviewFileEntry) => {
    if (file.type === 'directory') return;
    if (isHtmlPreviewPath(file.path)) {
      const clean = sanitizePreviewPagePath(file.path);
      setPagePath(clean);
      setPathInput(clean);
      setTab('preview');
      hasLoadErrorRef.current = false;
      setStatus('updating');
      setReloadNonce((n) => n + 1);
      return;
    }

    setSelectedFile({ path: file.path, content: '', loading: true });
    try {
      const res = await fetch(
        `/api/eren/preview/file?projectId=${encodeURIComponent(projectId)}&path=${encodeURIComponent(file.path)}`,
        withSessionInit(),
      );
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        setSelectedFile({
          path: file.path,
          content: '',
          error: err.error ?? `Unable to read ${file.path}`,
        });
        return;
      }
      const data = (await res.json()) as {
        path: string;
        content: string | null;
        binary?: boolean;
      };
      setSelectedFile({
        path: data.path,
        content: data.content ?? '',
        binary: Boolean(data.binary),
      });
    } catch (err) {
      setSelectedFile({
        path: file.path,
        content: '',
        error: err instanceof Error ? err.message : 'Failed to read file.',
      });
    }
  };

  const changedMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of changedFiles) {
      if (item.path) map.set(item.path, item.operation ?? 'updated');
    }
    for (const [k, v] of Object.entries(liveChangedPaths)) {
      if (!map.has(k)) map.set(k, v);
    }
    return map;
  }, [changedFiles, liveChangedPaths]);

  const consoleCounts = useMemo(() => {
    let errors = 0;
    let warnings = 0;
    let logs = 0;
    for (const entry of consoleEntries) {
      if (entry.level === 'error') errors += 1;
      else if (entry.level === 'warn') warnings += 1;
      else logs += 1;
    }
    return { errors, warnings, logs, total: consoleEntries.length };
  }, [consoleEntries]);

  const iframeUrl = useMemo(
    () => (token ? buildPreviewIframeUrl(token, pagePath, reloadNonce) : ''),
    [token, pagePath, reloadNonce],
  );

  if (!open) return null;

  const showDevServerGate = Boolean(info?.hasDevScript && !info.devServer.running);
  const frameWidthStyle =
    device === '390'
      ? { width: '390px' }
      : device === '768'
        ? { width: '768px' }
        : device === '1440'
          ? { width: '1440px' }
          : { width: '100%' };

  return (
    <section
      className="eren-live-preview-panel"
      aria-label="Eren Live Preview"
      data-testid="panel-eren-live-preview"
    >
      <header className="eren-live-preview-header">
        <div className="eren-live-preview-tabs" role="tablist" aria-label="Preview sections">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'preview'}
            className={`eren-live-tab ${tab === 'preview' ? 'is-active' : ''}`}
            onClick={() => setTab('preview')}
            data-testid="tab-eren-preview-view"
          >
            <span>Preview</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'console'}
            className={`eren-live-tab ${tab === 'console' ? 'is-active' : ''}`}
            onClick={() => setTab('console')}
            data-testid="tab-eren-preview-console"
          >
            <span>Console</span>
            {consoleCounts.errors > 0 ? (
              <span className="eren-live-tab-count is-error" data-testid="badge-eren-console-errors">
                {consoleCounts.errors}
              </span>
            ) : consoleCounts.total > 0 ? (
              <span className="eren-live-tab-count">{consoleCounts.total}</span>
            ) : null}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'files'}
            className={`eren-live-tab ${tab === 'files' ? 'is-active' : ''}`}
            onClick={() => setTab('files')}
            data-testid="tab-eren-preview-files"
          >
            <span>Files</span>
          </button>
        </div>

        <div className="eren-live-preview-header-right">
          <span
            className={`eren-live-status status-${status}`}
            data-testid="eren-preview-status"
          >
            {status === 'updating'
              ? <AnimatedIcon name="chrome.refresh" state="running" mode="loop" size={12} />
              : <span className="eren-live-status-dot" aria-hidden="true" />}
            <span>{status === 'live' ? 'Live' : status === 'updating' ? 'Updating' : 'Error'}</span>
          </span>
          <button
            type="button"
            className="eren-live-close"
            onClick={onDismiss}
            aria-label="Close preview"
            data-testid="button-eren-preview-close"
          >
            <AppIcon name="chrome.close" size={16} />
          </button>
        </div>
      </header>

      <div className="eren-live-preview-toolbar">
        <div className="eren-live-device-group" role="group" aria-label="Device viewport width">
          <button
            type="button"
            className={`eren-live-tool-btn ${device === '390' ? 'is-active' : ''}`}
            onClick={() => setDevice('390')}
            aria-pressed={device === '390'}
            title="Mobile 390px"
            data-testid="button-eren-device-390"
          >
            <AppIcon name="chrome.smartphone" size={13} />
            <span>390</span>
          </button>
          <button
            type="button"
            className={`eren-live-tool-btn ${device === '768' ? 'is-active' : ''}`}
            onClick={() => setDevice('768')}
            aria-pressed={device === '768'}
            title="Tablet 768px"
            data-testid="button-eren-device-768"
          >
            <AppIcon name="chrome.tablet" size={13} />
            <span>768</span>
          </button>
          <button
            type="button"
            className={`eren-live-tool-btn ${device === '1440' ? 'is-active' : ''}`}
            onClick={() => setDevice('1440')}
            aria-pressed={device === '1440'}
            title="Desktop 1440px"
            data-testid="button-eren-device-1440"
          >
            <AppIcon name="chrome.monitor" size={13} />
            <span>1440</span>
          </button>
          <button
            type="button"
            className={`eren-live-tool-btn ${device === 'fit' ? 'is-active' : ''}`}
            onClick={() => setDevice('fit')}
            aria-pressed={device === 'fit'}
            title="Fit panel width"
            data-testid="button-eren-device-fit"
          >
            <span>Fit</span>
          </button>
        </div>

        <form className="eren-live-path-form" onSubmit={handleNavigateSubmit}>
          <span className="eren-live-path-prefix">/</span>
          <input
            type="text"
            value={pathInput}
            onChange={(event) => setPathInput(event.target.value)}
            placeholder="index.html"
            aria-label="Preview page path"
            className="eren-live-path-input"
            data-testid="input-eren-preview-path"
          />
        </form>

        <div className="eren-live-tool-actions">
          <button
            type="button"
            className="eren-live-tool-btn"
            onClick={() => void handleManualRefresh()}
            title="Refresh preview"
            aria-label="Refresh preview"
            data-testid="button-eren-preview-refresh"
          >
            <AppIcon name="chrome.refresh" size={13} />
          </button>
          {iframeUrl ? (
            <a
              href={iframeUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="eren-live-tool-btn"
              title="Open preview in new tab"
              aria-label="Open preview in new tab"
              data-testid="link-eren-preview-new-tab"
            >
              <AppIcon name="chrome.external" size={13} />
            </a>
          ) : null}
        </div>
      </div>

      {(info?.hasDevScript || devServerError || info?.devServer?.state === 'crashed' || info?.devServer?.state === 'failed') && (
        <div className="eren-live-devserver-bar" data-testid="bar-eren-devserver">
          {info?.devServer.running ? (
            <>
              <div className="eren-live-devserver-info">
                <span className="eren-live-devserver-text">
                  Dev server running on port {info.devServer.port ?? '—'}
                </span>
                <span className="eren-live-devserver-meta" data-testid="eren-devserver-lifecycle">
                  <span>State: {info.devServer.state ?? 'running'}</span>
                  <span>Health: {info.devServer.healthStatus ?? 'listening'}</span>
                  {typeof info.devServer.pid === 'number' && <span>PID: {info.devServer.pid}</span>}
                  {typeof info.devServer.restartCount === 'number' && info.devServer.restartCount > 0 && (
                    <span>
                      Restarts: {info.devServer.restartCount}
                      {info.devServer.lastRestartAt
                        ? ` (${new Date(info.devServer.lastRestartAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })})`
                        : ''}
                    </span>
                  )}
                  <span>Path: /{pagePath || info.defaultEntryPath || 'index.html'}</span>
                  {consoleCounts.errors > 0 && (
                    <span className="is-error">Console errors: {consoleCounts.errors}</span>
                  )}
                </span>
              </div>
              <button
                type="button"
                className="eren-live-devserver-btn is-stop"
                onClick={() => void handleStopDevServer()}
                disabled={devServerBusy}
                data-testid="button-eren-devserver-stop"
              >
                {devServerBusy
                  ? <AnimatedIcon name="tools.process" state="running" mode="loop" size={12} />
                  : <AppIcon name="chrome.stop" size={12} />}
                <span>{devServerBusy ? 'Stopping…' : 'Stop server'}</span>
              </button>
            </>
          ) : info?.hasDevScript && info.terminalMode === 'shell' ? (
            <>
              <span className="eren-live-devserver-text">
                Project defines "{info.devScriptName}" script
              </span>
              <button
                type="button"
                className="eren-live-devserver-btn is-start"
                onClick={() => void handleStartDevServer()}
                disabled={devServerBusy}
                data-testid="button-eren-devserver-start"
              >
                {devServerBusy
                  ? <AnimatedIcon name="tools.process" state="running" mode="loop" size={12} />
                  : <AppIcon name="chrome.play" size={12} />}
                <span>{devServerBusy ? 'Starting…' : 'Start preview'}</span>
              </button>
            </>
          ) : info?.hasDevScript ? (
            <span
              className="eren-live-devserver-notice"
              data-testid="eren-preview-devserver-notice"
            >
              <AppIcon name="states.warning" size={13} />
              <span>{EREN_DEV_SERVER_DISABLED_MESSAGE}</span>
            </span>
          ) : null}
          {(devServerError || info?.devServer?.state === 'crashed' || info?.devServer?.state === 'failed' || info?.devServer?.failureReason) && (
            <div className="eren-live-devserver-error" data-testid="eren-devserver-crash">
              <span>
                State: {info?.devServer?.state ?? 'error'}
                {typeof info?.devServer?.exitCode === 'number' ? ` · Exit code: ${info.devServer.exitCode}` : ''}
                {typeof info?.devServer?.restartCount === 'number' && info.devServer.restartCount > 0
                  ? ` · Restarts: ${info.devServer.restartCount}`
                  : ''}
              </span>
              {(devServerError || info?.devServer?.failureReason) && (
                <span> — {devServerError || info?.devServer?.failureReason}</span>
              )}
            </div>
          )}
        </div>
      )}

      <div className="eren-live-preview-body">
        {tab === 'preview' && (
          <div className="eren-live-viewport-stage">
            {showDevServerGate && !info?.hasEntryFile ? (
              <div className="eren-live-empty" data-testid="eren-preview-needs-devserver">
                <AppIcon name="chrome.terminal" size={24} />
                <strong>Dev server required</strong>
                <p>
                  {info?.terminalMode === 'shell'
                    ? 'Click "Start preview" above to run the project dev server.'
                    : EREN_DEV_SERVER_DISABLED_MESSAGE}
                </p>
              </div>
            ) : iframeUrl ? (
              <div
                className={`eren-live-frame-shell device-${device}`}
                style={frameWidthStyle}
              >
                <iframe
                  ref={iframeRef}
                  src={iframeUrl}
                  sandbox={EREN_PREVIEW_SANDBOX}
                  title="Eren Live Preview"
                  className="eren-live-iframe"
                  data-testid="iframe-eren-preview"
                  onLoad={() => {
                    if (!hasLoadErrorRef.current) {
                      setStatus((prev) => (prev === 'error' ? prev : 'live'));
                    }
                  }}
                />
              </div>
            ) : (
              <div className="eren-live-empty">
                <strong>Preparing live preview…</strong>
                <p>Generating scoped read-only preview session for this project.</p>
              </div>
            )}
          </div>
        )}

        {tab === 'console' && (
          <div className="eren-live-console" data-testid="panel-eren-preview-console">
            <div className="eren-live-console-bar">
              <div className="eren-live-console-counts">
                <span>Errors: {consoleCounts.errors}</span>
                <span>Warnings: {consoleCounts.warnings}</span>
                <span>Logs: {consoleCounts.logs}</span>
              </div>
              <div className="eren-live-console-actions">
                <button
                  type="button"
                  className="eren-live-console-clear"
                  onClick={() => setConsoleEntries([])}
                  disabled={consoleEntries.length === 0}
                >
                  <AppIcon name="chrome.trash" size={12} />
                  <span>Clear</span>
                </button>
                {onAskErenToFix && (
                  <button
                    type="button"
                    className="eren-live-ask-fix-btn"
                    onClick={() => onAskErenToFix(formatConsoleErrorsForEren(consoleEntries, pagePath))}
                    data-testid="button-eren-preview-ask-fix"
                  >
                    <AppIcon name="roles.fixer" size={12} />
                    <span>Ask Eren to fix</span>
                  </button>
                )}
              </div>
            </div>

            <div className="eren-live-console-list">
              {consoleEntries.length === 0 ? (
                <div className="eren-live-console-empty">
                  No console messages or runtime errors captured yet.
                </div>
              ) : (
                consoleEntries.map((entry) => (
                  <div
                    key={entry.id}
                    className={`eren-live-console-row level-${entry.level}`}
                    data-testid="row-eren-console-entry"
                  >
                    <span className="eren-live-console-kind">
                      {entry.kind === 'dev_server'
                        ? 'server'
                        : entry.kind === 'resource_error'
                          ? 'resource'
                          : entry.level}
                    </span>
                    <div className="eren-live-console-msg">
                      <code>{entry.message}</code>
                      {(entry.url || entry.line) && (
                        <small>
                          {entry.url ?? ''}
                          {entry.line ? `:${entry.line}${entry.column ? `:${entry.column}` : ''}` : ''}
                        </small>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        )}

        {tab === 'files' && (
          <div className="eren-live-files" data-testid="panel-eren-preview-files">
            <div className="eren-live-file-tree" role="list" aria-label="Project files">
              {files.length === 0 ? (
                <div className="eren-live-console-empty">No workspace files yet.</div>
              ) : (
                files.map((entry) => {
                  const changeOp = changedMap.get(entry.path);
                  const isActive = selectedFile?.path === entry.path;
                  const depth = Math.max(0, entry.path.split('/').length - 1);
                  const baseName = entry.path.split('/').pop() ?? entry.path;
                  return (
                    <button
                      key={entry.path}
                      type="button"
                      role="listitem"
                      className={`eren-live-file-row ${isActive ? 'is-active' : ''} ${entry.type === 'directory' ? 'is-dir' : ''}`}
                      style={{ paddingLeft: `${12 + depth * 12}px` }}
                      onClick={() => void handleOpenFileInTree(entry)}
                      disabled={entry.type === 'directory'}
                      data-testid={`eren-preview-file-${entry.path}`}
                    >
                      {entry.type === 'directory' ? (
                        <AppIcon name="chrome.folder" size={13} />
                      ) : (
                        <AppIcon name="chrome.fileCode" size={13} />
                      )}
                      <span className="eren-live-file-name">{baseName}</span>
                      {changeOp && (
                        <span className="eren-live-file-changed" title={`Changed (${changeOp})`}>
                          {changeOp === 'created' ? 'A' : 'M'}
                        </span>
                      )}
                    </button>
                  );
                })
              )}
            </div>

            {selectedFile && (
              <div className="eren-live-file-viewer" data-testid="viewer-eren-preview-file">
                <div className="eren-live-file-viewer-head">
                  <span>{selectedFile.path}</span>
                  <span className="eren-live-readonly-tag">Read-only</span>
                  <button
                    type="button"
                    className="eren-live-file-viewer-close"
                    onClick={() => setSelectedFile(null)}
                    aria-label="Close file viewer"
                  >
                    <AppIcon name="chrome.close" size={13} />
                  </button>
                </div>
                {selectedFile.loading ? (
                  <div className="eren-live-console-empty">Loading file…</div>
                ) : selectedFile.error ? (
                  <div className="eren-live-console-empty">{selectedFile.error}</div>
                ) : selectedFile.binary ? (
                  <div className="eren-live-console-empty">Binary file cannot be displayed as text.</div>
                ) : (
                  <div className="eren-live-editor-wrap">
                    <FileCodeEditor
                      filePath={selectedFile.path}
                      value={selectedFile.content}
                      readOnly={true}
                      onChange={() => {}}
                      onCursorChange={() => {}}
                    />
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

export default ErenLivePreviewPanel;
