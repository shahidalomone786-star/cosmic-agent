import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatedIcon, AppIcon } from '../icons';
import { withSessionInit } from '@/lib/session-token';
import { safeStorage } from '@/lib/safe-storage';
import FileCodeEditor from './file-code-editor';

export const EREN_DEV_SERVER_DISABLED_MESSAGE =
  'This project needs a dev server (enable shell mode, or ask Eren for a static version).';

export const EREN_PREVIEW_SANDBOX =
  'allow-scripts allow-forms allow-modals allow-popups';

export type ErenPreviewTab = 'preview' | 'console' | 'files' | 'diagnostics';
export type ErenPreviewDevice = '390' | '768' | '1440' | 'fit';
export type ErenPreviewStatus = 'live' | 'updating' | 'error';

export interface ErenPreviewConsoleEntry {
  id: string;
  level: 'log' | 'info' | 'warn' | 'error';
  kind:
    | 'console'
    | 'error'
    | 'resource_error'
    | 'network_error'
    | 'unhandledrejection'
    | 'dev_server';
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

export interface ErenPreviewRuntimeSummary {
  framework: string;
  frameworkLabel: string;
  appKind: string;
  packageManager: string;
  rootSubdir: string;
  backendSubdir?: string | null;
  isFullStack?: boolean;
  hmrSupported?: boolean;
  hasBuildOutput?: boolean;
  buildOutputDir?: string | null;
  missingDependencies?: boolean;
  missingDependencyReason?: string | null;
  installCommand?: string | null;
}

export interface ErenPreviewDiagnosticsSummary {
  framework?: string;
  frameworkLabel?: string;
  appKind?: string;
  packageManager?: string;
  rootSubdir?: string;
  backendSubdir?: string | null;
  isFullStack?: boolean;
  hmrSupported?: boolean;
  httpHealthStatus?: 'unknown' | 'healthy' | 'degraded' | 'unreachable';
  httpStatusCode?: number | null;
  latencyMs?: number | null;
  lastHealthyAt?: number | null;
  lastHttpCheckAt?: number | null;
  wsStatus?: 'none' | 'listening' | 'upgrading' | 'connected' | 'closed' | 'error';
  wsActiveConnections?: number;
  wsLastError?: string | null;
  stale?: boolean;
  staleReason?: string | null;
  missingDependencies?: boolean;
  missingDependencyReason?: string | null;
  installCommand?: string | null;
  actionableError?: string | null;
  recoveryHint?: string | null;
  backendProcess?: {
    name: string;
    port: number;
    running: boolean;
    state: string;
    healthStatus: string;
  } | null;
}

export interface ErenPreviewInfo {
  projectId: string;
  hasEntryFile: boolean;
  entryFiles: string[];
  defaultEntryPath: string | null;
  hasDevScript: boolean;
  hasStartScript: boolean;
  devScriptName: string | null;
  devScriptCommand?: string | null;
  terminalMode: 'shell' | 'checks';
  runtime?: ErenPreviewRuntimeSummary;
  diagnostics?: ErenPreviewDiagnosticsSummary;
  devServer: {
    running: boolean;
    name: string | null;
    port: number | null;
    startedAt: number | null;
    role?: 'frontend' | 'backend' | 'fullstack' | 'static' | 'other';
    framework?: string;
    state?:
      | 'starting'
      | 'running'
      | 'listening'
      | 'healthy'
      | 'stopped'
      | 'completed'
      | 'crashed'
      | 'failed';
    healthStatus?: 'unknown' | 'starting' | 'listening' | 'healthy' | 'unhealthy' | 'dead' | 'stopped';
    httpHealthStatus?: 'unknown' | 'healthy' | 'degraded' | 'unreachable';
    httpStatusCode?: number | null;
    lastHealthLatencyMs?: number | null;
    wsStatus?: 'none' | 'listening' | 'upgrading' | 'connected' | 'closed' | 'error';
    wsActiveConnections?: number;
    staleSince?: number;
    staleReason?: string;
    pid?: number | null;
    exitCode?: number | null;
    failureReason?: string | null;
    restartCount?: number;
    lastRestartAt?: number | null;
    logs?: string[];
  };
  processes?: Array<{
    name: string;
    port: number;
    running: boolean;
    role?: 'frontend' | 'backend' | 'fullstack' | 'static' | 'other';
    framework?: string;
    state: string;
    healthStatus: string;
    httpHealthStatus?: string;
    lastHealthLatencyMs?: number | null;
    restartCount: number;
  }>;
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
  isFullscreen?: boolean;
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
const NON_HMR_RELOAD_FILE_PATTERN =
  /(^|\/)(?:index\.html|package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|\.env.*|vite\.config\..*|next\.config\..*|nuxt\.config\..*|svelte\.config\..*|astro\.config\..*|tsconfig\.json|angular\.json|requirements\.txt|pyproject\.toml)$/i;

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

export function stripPreviewProxyPrefix(rawUrl: string): string {
  return rawUrl.replace(/^\/api\/eren\/preview\/[^/]+\/?/, '');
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
  try {
    const raw = safeStorage.get(previewStateStorageKey(userId, projectId));
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<ErenPreviewPersistedState>;
    return {
      ...(typeof parsed.open === 'boolean' ? { open: parsed.open } : {}),
      ...(typeof parsed.dismissed === 'boolean' ? { dismissed: parsed.dismissed } : {}),
      tab:
        parsed.tab === 'preview' ||
        parsed.tab === 'console' ||
        parsed.tab === 'files' ||
        parsed.tab === 'diagnostics'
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
  safeStorage.set(previewStateStorageKey(userId, projectId), JSON.stringify(next));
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
      entry.kind === 'network_error' ||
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
  const initialPagePath =
    testInitialState?.pagePath !== undefined ? testInitialState.pagePath : persisted.pagePath;

  const [tab, setTab] = useState<ErenPreviewTab>(testInitialState?.tab ?? persisted.tab);
  const [device, setDevice] = useState<ErenPreviewDevice>(testInitialState?.device ?? persisted.device);
  const [pagePath, setPagePath] = useState<string>(initialPagePath);
  const [iframePagePath, setIframePagePath] = useState<string>(initialPagePath);
  const [pathInput, setPathInput] = useState<string>(initialPagePath);
  const [navHistory, setNavHistory] = useState<string[]>([initialPagePath]);
  const [navIndex, setNavIndex] = useState<number>(0);
  const [isFullscreen, setIsFullscreen] = useState<boolean>(Boolean(testInitialState?.isFullscreen));
  const [hmrState, setHmrState] = useState<'idle' | 'connected' | 'disconnected' | 'error'>('idle');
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
  const [installingDeps, setInstallingDeps] = useState(false);
  const [diagnosticsLoading, setDiagnosticsLoading] = useState(false);
  const [devServerError, setDevServerError] = useState<string | null>(null);
  const [previewLoadError, setPreviewLoadError] = useState<string | null>(null);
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
  const infoRef = useRef<ErenPreviewInfo | null>(info);
  const hmrStateRef = useRef<'idle' | 'connected' | 'disconnected' | 'error'>(hmrState);
  const navIndexRef = useRef<number>(navIndex);
  const autoStartAttemptedRef = useRef<string | null>(null);
  const manualStopRef = useRef<boolean>(false);
  pagePathRef.current = pagePath;
  infoRef.current = info;
  hmrStateRef.current = hmrState;
  navIndexRef.current = navIndex;

  const pushNavHistory = useCallback((nextPath: string) => {
    setNavHistory((prev) => {
      const idx = Math.min(navIndexRef.current, Math.max(0, prev.length - 1));
      if (prev[idx] === nextPath) return prev;
      const sliced = [...prev.slice(0, idx + 1), nextPath].slice(-30);
      setNavIndex(sliced.length - 1);
      return sliced;
    });
  }, []);

  // Reset persisted view when project/user switches
  useEffect(() => {
    if (testInitialState) return;
    const next = loadPreviewPanelState(userId, projectId);
    setTab(next.tab);
    setDevice(next.device);
    setPagePath(next.pagePath);
    setIframePagePath(next.pagePath);
    setPathInput(next.pagePath);
    setNavHistory([next.pagePath]);
    setNavIndex(0);
    setHmrState('idle');
    setSelectedFile(null);
    setLiveChangedPaths({});
    setConsoleEntries([]);
    setDevServerError(null);
    autoStartAttemptedRef.current = null;
    manualStopRef.current = false;
  }, [projectId, userId, testInitialState]);

  // Persist tab / device / pagePath
  useEffect(() => {
    if (testInitialState) return;
    savePreviewPanelState(userId, projectId, { tab, device, pagePath });
  }, [userId, projectId, tab, device, pagePath, testInitialState]);

  // Exit fullscreen on Escape
  useEffect(() => {
    if (!open || !isFullscreen || typeof window === 'undefined') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsFullscreen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, isFullscreen]);

  // Handle explicit path navigation requested externally (e.g. clicking foo.html in Eren action rows)
  useEffect(() => {
    if (!requestedPath) return;
    const clean = sanitizePreviewPagePath(requestedPath);
    setPagePath(clean);
    setIframePagePath(clean);
    setPathInput(clean);
    pushNavHistory(clean);
    setTab('preview');
    hasLoadErrorRef.current = false;
    setStatus('updating');
    setReloadNonce((n) => n + 1);
    onConsumeRequestedPath?.();
  }, [requestedPath, onConsumeRequestedPath, pushNavHistory]);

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
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setPreviewLoadError(body.error || `Failed to create preview session (${res.status}).`);
        return null;
      }
      const data = (await res.json()) as { token?: string; expiresAt?: number };
      if (data.token) {
        setPreviewLoadError(null);
        setToken(data.token);
        tokenExpiryRef.current = data.expiresAt ?? Date.now() + 15 * 60_000;
        return data.token;
      }
    } catch (err) {
      setPreviewLoadError(err instanceof Error ? err.message : 'Unable to reach preview token endpoint.');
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
        setPreviewLoadError(null);
        const nextInfo = (await infoRes.json()) as ErenPreviewInfo;
        setInfo(nextInfo);
        const prefersRootRoute = Boolean(
          nextInfo.hasDevScript && nextInfo.runtime?.framework !== 'static-html',
        );
        if (!pagePathRef.current && nextInfo.defaultEntryPath && !prefersRootRoute) {
          setPagePath(nextInfo.defaultEntryPath);
          setIframePagePath(nextInfo.defaultEntryPath);
          setPathInput(nextInfo.defaultEntryPath);
        } else if (
          prefersRootRoute &&
          (pagePathRef.current === 'index.html' || pagePathRef.current === 'index.htm')
        ) {
          setPagePath('');
          setIframePagePath('');
          setPathInput('');
        }
      } else {
        const body = (await infoRes.json().catch(() => ({}))) as { error?: string };
        setPreviewLoadError(body.error || `Failed to load preview runtime info (${infoRes.status}).`);
      }
      if (filesRes.ok) {
        const data = (await filesRes.json()) as { files?: ErenPreviewFileEntry[] };
        if (Array.isArray(data.files)) {
          setFiles(data.files);
        }
      }
    } catch (err) {
      setPreviewLoadError(err instanceof Error ? err.message : 'Unable to reach preview runtime endpoint.');
    }
  }, [projectId]);

  const handleRefreshDiagnostics = useCallback(async () => {
    if (testInitialState || diagnosticsLoading) return;
    setDiagnosticsLoading(true);
    try {
      const res = await fetch(
        `/api/eren/preview/diagnostics?projectId=${encodeURIComponent(projectId)}`,
        withSessionInit(),
      );
      if (res.ok) {
        const payload = (await res.json()) as {
          runtime?: ErenPreviewRuntimeSummary;
          diagnostics?: ErenPreviewDiagnosticsSummary;
          devServer?: ErenPreviewInfo['devServer'];
          processes?: ErenPreviewInfo['processes'];
        };
        setInfo((prev) =>
          prev
            ? {
                ...prev,
                ...(payload.runtime ? { runtime: payload.runtime } : {}),
                ...(payload.diagnostics ? { diagnostics: payload.diagnostics } : {}),
                ...(payload.devServer ? { devServer: payload.devServer } : {}),
                ...(payload.processes ? { processes: payload.processes } : {}),
              }
            : prev,
        );
      } else {
        await fetchInfoAndFiles();
      }
    } catch {
      // ignore diagnostics network glitch
    } finally {
      setDiagnosticsLoading(false);
    }
  }, [diagnosticsLoading, fetchInfoAndFiles, projectId, testInitialState]);

  // Initial load + periodic token refresh when panel is open
  useEffect(() => {
    if (!open || testInitialState) return;
    let cancelled = false;
    let refreshTimer: number | null = null;
    autoStartAttemptedRef.current = null;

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

  // Refresh live HTTP+WS diagnostics when switching to Diagnostics tab
  useEffect(() => {
    if (!open || testInitialState || tab !== 'diagnostics') return;
    void handleRefreshDiagnostics();
  }, [open, tab, testInitialState, handleRefreshDiagnostics]);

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
                hasLoadErrorRef.current = false;
                const changed = Array.isArray(payload.paths) ? payload.paths : [];
                if (changed.length > 0) {
                  setLiveChangedPaths((prev) => {
                    const next = { ...prev };
                    for (const p of changed) {
                      next[p] = 'updated';
                    }
                    return next;
                  });
                }
                const currentInfo = infoRef.current;
                const canUseNativeHmr = Boolean(
                  currentInfo?.runtime?.hmrSupported &&
                    currentInfo?.devServer?.running &&
                    hmrStateRef.current !== 'error' &&
                    changed.length > 0 &&
                    !changed.some((p) => NON_HMR_RELOAD_FILE_PATTERN.test(p)),
                );
                if (!currentInfo?.devServer?.running && !manualStopRef.current) {
                  autoStartAttemptedRef.current = null;
                }
                void fetchInfoAndFiles();
                if (canUseNativeHmr) {
                  // Let Vite/Next/Webpack HMR apply DOM updates cleanly without losing scroll or state
                  setStatus('live');
                } else {
                  setStatus('updating');
                  setReloadNonce((n) => n + 1);
                }
              } else if (payload.type === 'process_status') {
                void fetchInfoAndFiles();
                if (payload.running === true || payload.event === 'started') {
                  hasLoadErrorRef.current = false;
                  manualStopRef.current = false;
                  setDevServerError(null);
                  setConsoleEntries((prev) => prev.filter((e) => e.kind === 'dev_server'));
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

  // Listen for console / runtime / network / HMR / navigation messages posted by injected bridge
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
            status?: string;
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

      if (msgType === 'hmr_status') {
        const nextHmr =
          data.status === 'connected' ||
          data.status === 'disconnected' ||
          data.status === 'error'
            ? data.status
            : 'connected';
        setHmrState(nextHmr);
        if (nextHmr === 'connected' && !testInitialState) {
          void fetchInfoAndFiles();
        }
        return;
      }

      if (msgType === 'navigation' && typeof data.url === 'string') {
        const stripped = stripPreviewProxyPrefix(data.url);
        const cleanNav = sanitizePreviewPagePath(stripped);
        setPagePath(cleanNav);
        setPathInput(cleanNav);
        pushNavHistory(cleanNav);
        return;
      }

      const kind: ErenPreviewConsoleEntry['kind'] =
        msgType === 'error' ||
        msgType === 'resource_error' ||
        msgType === 'network_error' ||
        msgType === 'unhandledrejection'
          ? msgType
          : 'console';
      const level: ErenPreviewConsoleEntry['level'] =
        data.level === 'error' ||
        kind === 'error' ||
        kind === 'resource_error' ||
        kind === 'network_error' ||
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
  }, [open, pushNavHistory, fetchInfoAndFiles, testInitialState]);

  const handleManualRefresh = async () => {
    hasLoadErrorRef.current = false;
    setConsoleEntries((prev) => prev.filter((e) => e.kind === 'dev_server'));
    setStatus('updating');
    setIframePagePath(pagePathRef.current);
    if (!token || Date.now() > tokenExpiryRef.current - 60_000) {
      await fetchToken();
    }
    await fetchInfoAndFiles();
    setReloadNonce((n) => n + 1);
  };

  const navigateToPath = (nextRawPath: string, recordHistory = true) => {
    const clean = sanitizePreviewPagePath(nextRawPath);
    setPagePath(clean);
    setIframePagePath(clean);
    setPathInput(clean);
    if (recordHistory) {
      pushNavHistory(clean);
    }
    setTab('preview');
    hasLoadErrorRef.current = false;
    setConsoleEntries((prev) => prev.filter((e) => e.kind === 'dev_server'));
    setStatus('updating');
    setReloadNonce((n) => n + 1);
  };

  const handleNavigateSubmit = (event: FormEvent) => {
    event.preventDefault();
    navigateToPath(pathInput, true);
  };

  const handleBackNavigation = () => {
    if (navIndex <= 0) return;
    const nextIdx = navIndex - 1;
    const target = navHistory[nextIdx] ?? '';
    setNavIndex(nextIdx);
    navigateToPath(target, false);
  };

  const handleForwardNavigation = () => {
    if (navIndex >= navHistory.length - 1) return;
    const nextIdx = navIndex + 1;
    const target = navHistory[nextIdx] ?? '';
    setNavIndex(nextIdx);
    navigateToPath(target, false);
  };

  const handleStartDevServer = useCallback(async () => {
    if (devServerBusy) return;
    manualStopRef.current = false;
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
        await fetchInfoAndFiles();
        return;
      }
      hasLoadErrorRef.current = false;
      setConsoleEntries((prev) => prev.filter((e) => e.kind === 'dev_server'));
      setStatus('updating');
      await fetchInfoAndFiles();
      setReloadNonce((n) => n + 1);
    } catch (err) {
      setDevServerError(err instanceof Error ? err.message : 'Failed to start dev server.');
    } finally {
      setDevServerBusy(false);
    }
  }, [devServerBusy, fetchInfoAndFiles, projectId]);

  const handleInstallDependencies = useCallback(async () => {
    if (installingDeps || devServerBusy) return;
    setInstallingDeps(true);
    setDevServerError(null);
    try {
      const res = await fetch(
        '/api/eren/preview/dev-server/install',
        withSessionInit({
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ projectId }),
        }),
      );
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        stderr?: string;
        info?: ErenPreviewInfo;
      };
      if (body.info) {
        setInfo(body.info);
      } else {
        await fetchInfoAndFiles();
      }
      if (!res.ok || body.ok === false) {
        setDevServerError(body.error || body.stderr || 'Dependency installation failed.');
        return;
      }
      if (body.info?.hasDevScript && !body.info.devServer?.running) {
        await handleStartDevServer();
      }
    } catch (err) {
      setDevServerError(err instanceof Error ? err.message : 'Dependency installation failed.');
    } finally {
      setInstallingDeps(false);
    }
  }, [devServerBusy, fetchInfoAndFiles, handleStartDevServer, installingDeps, projectId]);

  const handleRestartDevServer = useCallback(async () => {
    if (devServerBusy) return;
    manualStopRef.current = false;
    setDevServerBusy(true);
    setDevServerError(null);
    try {
      const res = await fetch(
        '/api/eren/preview/dev-server/restart',
        withSessionInit({
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ projectId }),
        }),
      );
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setDevServerError(body.error ?? 'Failed to restart dev server.');
        await fetchInfoAndFiles();
        return;
      }
      hasLoadErrorRef.current = false;
      setConsoleEntries((prev) => prev.filter((e) => e.kind === 'dev_server'));
      setHmrState('idle');
      setStatus('updating');
      await fetchInfoAndFiles();
      setReloadNonce((n) => n + 1);
    } catch (err) {
      setDevServerError(err instanceof Error ? err.message : 'Failed to restart dev server.');
    } finally {
      setDevServerBusy(false);
    }
  }, [devServerBusy, fetchInfoAndFiles, projectId]);

  useEffect(() => {
    if (!open || testInitialState || !info) return;
    if (!info.hasDevScript || info.terminalMode !== 'shell' || info.devServer.running) return;
    if (info.diagnostics?.missingDependencies || manualStopRef.current) return;
    if (autoStartAttemptedRef.current === projectId) return;
    autoStartAttemptedRef.current = projectId;
    void handleStartDevServer();
  }, [open, testInitialState, info, projectId, handleStartDevServer]);

  const handleStopDevServer = async () => {
    if (devServerBusy) return;
    manualStopRef.current = true;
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
      setHmrState('idle');
      await fetchInfoAndFiles();
      setReloadNonce((n) => n + 1);
    } finally {
      setDevServerBusy(false);
    }
  };

  const handleOpenFileInTree = async (file: ErenPreviewFileEntry) => {
    if (file.type === 'directory') return;
    if (isHtmlPreviewPath(file.path)) {
      navigateToPath(file.path, true);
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
    let networkErrors = 0;
    for (const entry of consoleEntries) {
      if (entry.kind === 'network_error' || entry.kind === 'resource_error') {
        networkErrors += 1;
      }
      if (entry.level === 'error') errors += 1;
      else if (entry.level === 'warn') warnings += 1;
      else logs += 1;
    }
    return { errors, warnings, logs, networkErrors, total: consoleEntries.length };
  }, [consoleEntries]);

  const diagnosticsIssueCount = useMemo(() => {
    let count = consoleCounts.networkErrors;
    if (info?.diagnostics?.missingDependencies) count += 1;
    if (info?.diagnostics?.stale) count += 1;
    if (info?.devServer?.state === 'crashed' || info?.devServer?.state === 'failed') count += 1;
    if (
      info?.diagnostics?.httpHealthStatus === 'unreachable' ||
      info?.diagnostics?.httpHealthStatus === 'degraded'
    ) {
      count += 1;
    }
    return count;
  }, [consoleCounts.networkErrors, info]);

  const iframeUrl = useMemo(
    () => (token ? buildPreviewIframeUrl(token, iframePagePath, reloadNonce) : ''),
    [token, iframePagePath, reloadNonce],
  );

  if (!open) return null;

  const missingDependencies = Boolean(
    info?.diagnostics?.missingDependencies ?? info?.runtime?.missingDependencies,
  );
  const missingDepReason =
    info?.diagnostics?.missingDependencyReason ?? info?.runtime?.missingDependencyReason;
  const installCmd = info?.diagnostics?.installCommand ?? info?.runtime?.installCommand;
  const isStale = Boolean(info?.diagnostics?.stale || info?.devServer?.staleSince);
  const staleReason = info?.diagnostics?.staleReason ?? info?.devServer?.staleReason;
  const runtimeLabel = info?.diagnostics?.frameworkLabel ?? info?.runtime?.frameworkLabel;
  const showDevServerGate = Boolean(info?.hasDevScript && !info.devServer.running);
  const networkErrorEntries = consoleEntries.filter(
    (entry) => entry.kind === 'network_error' || entry.kind === 'resource_error',
  );
  const recentServerLogs = info?.devServer?.logs ?? [];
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
      className={`eren-live-preview-panel ${isFullscreen ? 'is-fullscreen' : ''}`}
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
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'diagnostics'}
            className={`eren-live-tab ${tab === 'diagnostics' ? 'is-active' : ''}`}
            onClick={() => setTab('diagnostics')}
            data-testid="tab-eren-preview-diagnostics"
          >
            <span>Diagnostics</span>
            {diagnosticsIssueCount > 0 && (
              <span
                className="eren-live-tab-count is-error"
                data-testid="badge-eren-diagnostics-issues"
              >
                {diagnosticsIssueCount}
              </span>
            )}
          </button>
        </div>

        <div className="eren-live-preview-header-right">
          {runtimeLabel && (
            <span className="eren-live-runtime-badge" data-testid="eren-preview-runtime-badge">
              {runtimeLabel}
            </span>
          )}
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
        <div className="eren-live-tool-actions">
          <button
            type="button"
            className="eren-live-tool-btn"
            onClick={handleBackNavigation}
            disabled={navIndex <= 0}
            title="Navigate back"
            aria-label="Back"
            data-testid="button-eren-preview-back"
          >
            <AppIcon name="chrome.back" size={13} />
          </button>
          <button
            type="button"
            className="eren-live-tool-btn"
            onClick={handleForwardNavigation}
            disabled={navIndex >= navHistory.length - 1}
            title="Navigate forward"
            aria-label="Forward"
            data-testid="button-eren-preview-forward"
          >
            <AppIcon name="chrome.forward" size={13} />
          </button>
        </div>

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
            placeholder={info?.hasDevScript && info?.runtime?.framework !== 'static-html' ? '' : 'index.html'}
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
          <button
            type="button"
            className={`eren-live-tool-btn ${isFullscreen ? 'is-active' : ''}`}
            onClick={() => setIsFullscreen((prev) => !prev)}
            aria-pressed={isFullscreen}
            title={isFullscreen ? 'Exit fullscreen' : 'Fullscreen preview'}
            aria-label={isFullscreen ? 'Exit fullscreen' : 'Fullscreen preview'}
            data-testid="button-eren-preview-fullscreen"
          >
            <AppIcon name={isFullscreen ? 'chrome.columns' : 'chrome.zoomIn'} size={13} />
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

      {(info?.hasDevScript ||
        devServerError ||
        missingDependencies ||
        isStale ||
        info?.devServer?.state === 'crashed' ||
        info?.devServer?.state === 'failed') && (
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
                  {info.devServer.httpHealthStatus && (
                    <span>HTTP: {info.devServer.httpHealthStatus}</span>
                  )}
                  {(hmrState !== 'idle' || info.devServer.wsStatus) && (
                    <span>
                      HMR: {hmrState !== 'idle' ? hmrState : info.devServer.wsStatus}
                    </span>
                  )}
                  {typeof info.devServer.pid === 'number' && <span>PID: {info.devServer.pid}</span>}
                  {typeof info.devServer.restartCount === 'number' && info.devServer.restartCount > 0 && (
                    <span>
                      Restarts: {info.devServer.restartCount}
                      {info.devServer.lastRestartAt
                        ? ` (${new Date(info.devServer.lastRestartAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })})`
                        : ''}
                    </span>
                  )}
                  <span>
                    Path: /{pagePath || (info.hasDevScript && info.runtime?.framework !== 'static-html' ? '' : (info.defaultEntryPath || 'index.html'))}
                  </span>
                  {consoleCounts.errors > 0 && (
                    <span className="is-error">Console errors: {consoleCounts.errors}</span>
                  )}
                </span>
              </div>
              <div className="eren-live-devserver-actions">
                {info.terminalMode === 'shell' && (
                  <button
                    type="button"
                    className="eren-live-devserver-btn"
                    onClick={() => void handleRestartDevServer()}
                    disabled={devServerBusy}
                    data-testid="button-eren-devserver-restart"
                  >
                    <AppIcon name="chrome.rotateCw" size={12} />
                    <span>{isStale ? 'Restart (Stale)' : 'Restart'}</span>
                  </button>
                )}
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
              </div>
            </>
          ) : missingDependencies && info?.terminalMode === 'shell' ? (
            <>
              <div className="eren-live-devserver-info">
                <span className="eren-live-devserver-notice" data-testid="eren-preview-missing-deps">
                  <AppIcon name="states.warning" size={13} />
                  <span>{missingDepReason || 'Project dependencies are not installed yet.'}</span>
                </span>
                {installCmd && (
                  <span className="eren-live-devserver-meta">Install command: {installCmd}</span>
                )}
              </div>
              <div className="eren-live-devserver-actions">
                <button
                  type="button"
                  className="eren-live-devserver-btn is-start"
                  onClick={() => void handleInstallDependencies()}
                  disabled={installingDeps || devServerBusy}
                  data-testid="button-eren-devserver-install"
                >
                  {installingDeps
                    ? <AnimatedIcon name="tools.process" state="running" mode="loop" size={12} />
                    : <AppIcon name="chrome.package" size={12} />}
                  <span>{installingDeps ? 'Installing…' : 'Install dependencies'}</span>
                </button>
              </div>
            </>
          ) : info?.hasDevScript && info.terminalMode === 'shell' ? (
            <>
              <span className="eren-live-devserver-text">
                Project defines &quot;{info.devScriptName}&quot; script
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

          {isStale && (
            <div className="eren-live-devserver-stale" data-testid="eren-devserver-stale">
              <AppIcon name="states.warning" size={12} />
              <span>{staleReason || 'Config or dependencies changed; restart preview server.'}</span>
            </div>
          )}

          {(devServerError ||
            info?.devServer?.state === 'crashed' ||
            info?.devServer?.state === 'failed' ||
            info?.devServer?.failureReason) && (
            <div className="eren-live-devserver-error" data-testid="eren-devserver-crash">
              <span>
                State: {info?.devServer?.state ?? 'error'}
                {typeof info?.devServer?.exitCode === 'number'
                  ? ` · Exit code: ${info.devServer.exitCode}`
                  : ''}
                {typeof info?.devServer?.restartCount === 'number' &&
                info.devServer.restartCount > 0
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
            {previewLoadError && !info && !testInitialState ? (
              <div className="eren-live-empty" data-testid="eren-preview-load-error">
                <AppIcon name="states.warning" size={24} />
                <strong>Preview unavailable</strong>
                <p>{previewLoadError}</p>
                <div className="eren-live-empty-actions">
                  <button
                    type="button"
                    className="eren-live-devserver-btn is-start"
                    onClick={() => void handleManualRefresh()}
                    data-testid="button-eren-preview-retry"
                  >
                    <AppIcon name="chrome.refresh" size={12} />
                    <span>Retry preview</span>
                  </button>
                </div>
              </div>
            ) : !info && !testInitialState ? (
              <div className="eren-live-empty">
                <strong>Preparing live preview…</strong>
                <p>Inspecting project runtime and starting preview session.</p>
              </div>
            ) : showDevServerGate && (!info?.hasEntryFile || !info?.runtime?.hasBuildOutput) ? (
              <div className="eren-live-empty" data-testid="eren-preview-needs-devserver">
                <AppIcon name={devServerBusy ? 'chrome.refresh' : 'chrome.terminal'} size={24} />
                <strong>
                  {missingDependencies
                    ? 'Dependencies required'
                    : devServerBusy
                      ? 'Starting preview server…'
                      : 'Dev server required'}
                </strong>
                <p>
                  {missingDependencies
                    ? missingDepReason || 'Install dependencies before starting the preview server.'
                    : devServerBusy
                      ? 'Booting framework dev server and waiting for health check…'
                      : info?.terminalMode === 'shell'
                        ? 'Click "Start preview" above to run the project dev server.'
                        : EREN_DEV_SERVER_DISABLED_MESSAGE}
                </p>
                {info?.terminalMode === 'shell' && (
                  <div className="eren-live-empty-actions">
                    {missingDependencies ? (
                      <button
                        type="button"
                        className="eren-live-devserver-btn is-start"
                        onClick={() => void handleInstallDependencies()}
                        disabled={installingDeps}
                        data-testid="button-eren-empty-install"
                      >
                        <AppIcon name="chrome.package" size={12} />
                        <span>{installingDeps ? 'Installing…' : 'Install dependencies'}</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="eren-live-devserver-btn is-start"
                        onClick={() => void handleStartDevServer()}
                        disabled={devServerBusy}
                      >
                        <AppIcon name="chrome.play" size={12} />
                        <span>{devServerBusy ? 'Starting…' : 'Start preview'}</span>
                      </button>
                    )}
                  </div>
                )}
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
                {consoleCounts.networkErrors > 0 && (
                  <span>Network: {consoleCounts.networkErrors}</span>
                )}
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
                          : entry.kind === 'network_error'
                            ? 'network'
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

        {tab === 'diagnostics' && (
          <div className="eren-live-diagnostics" data-testid="panel-eren-preview-diagnostics">
            <div className="eren-live-diag-toolbar">
              <span className="eren-live-diag-heading">
                <AppIcon name="chrome.bug" size={13} />
                <span>Runtime &amp; Proxy Diagnostics</span>
              </span>
              <div className="eren-live-console-actions">
                <button
                  type="button"
                  className="eren-live-console-clear"
                  onClick={() => void handleRefreshDiagnostics()}
                  disabled={diagnosticsLoading}
                  data-testid="button-eren-diagnostics-refresh"
                >
                  <AppIcon name="chrome.refresh" size={12} />
                  <span>{diagnosticsLoading ? 'Checking…' : 'Recheck health'}</span>
                </button>
                {missingDependencies && info?.terminalMode === 'shell' && (
                  <button
                    type="button"
                    className="eren-live-devserver-btn is-start"
                    onClick={() => void handleInstallDependencies()}
                    disabled={installingDeps || devServerBusy}
                    data-testid="button-eren-diagnostics-install"
                  >
                    <AppIcon name="chrome.package" size={12} />
                    <span>{installingDeps ? 'Installing…' : 'Install deps'}</span>
                  </button>
                )}
                {info?.terminalMode === 'shell' && info?.hasDevScript && (
                  <button
                    type="button"
                    className="eren-live-devserver-btn"
                    onClick={() => void handleRestartDevServer()}
                    disabled={devServerBusy}
                    data-testid="button-eren-diagnostics-restart"
                  >
                    <AppIcon name="chrome.rotateCw" size={12} />
                    <span>{devServerBusy ? 'Restarting…' : 'Restart server'}</span>
                  </button>
                )}
                {onAskErenToFix && (
                  <button
                    type="button"
                    className="eren-live-ask-fix-btn"
                    onClick={() =>
                      onAskErenToFix(
                        info?.diagnostics?.actionableError
                          ? `${formatConsoleErrorsForEren(consoleEntries, pagePath)}\n\nServer diagnostic: ${info.diagnostics.actionableError}${recentServerLogs.length > 0 ? `\n\nRecent logs:\n${recentServerLogs.slice(-20).join('\n')}` : ''}`
                          : formatConsoleErrorsForEren(consoleEntries, pagePath),
                      )
                    }
                    data-testid="button-eren-diagnostics-ask-fix"
                  >
                    <AppIcon name="roles.fixer" size={12} />
                    <span>Ask Eren to fix</span>
                  </button>
                )}
              </div>
            </div>

            <div className="eren-live-diag-content">
              {(info?.diagnostics?.actionableError || info?.diagnostics?.recoveryHint) && (
                <div className="eren-live-diag-alert" data-testid="eren-diagnostics-alert">
                  {info.diagnostics.actionableError && (
                    <strong>{info.diagnostics.actionableError}</strong>
                  )}
                  {info.diagnostics.recoveryHint && <p>{info.diagnostics.recoveryHint}</p>}
                </div>
              )}

              <div className="eren-live-diag-grid">
                <div className="eren-live-diag-card">
                  <span className="eren-live-diag-label">Framework &amp; Runtime</span>
                  <strong className="eren-live-diag-value">
                    {runtimeLabel ?? (info?.hasEntryFile ? 'Static Web' : 'Unknown')}
                  </strong>
                  <small className="eren-live-diag-sub">
                    Package manager: {info?.diagnostics?.packageManager ?? info?.runtime?.packageManager ?? 'none'} · Root: {info?.diagnostics?.rootSubdir ?? info?.runtime?.rootSubdir ?? '.'}
                  </small>
                </div>

                <div className="eren-live-diag-card">
                  <span className="eren-live-diag-label">Process State</span>
                  <strong className="eren-live-diag-value">
                    {info?.devServer?.running
                      ? `Running (port ${info.devServer.port ?? '—'})`
                      : info?.devServer?.state ?? 'stopped'}
                  </strong>
                  <small className="eren-live-diag-sub">
                    PID: {info?.devServer?.pid ?? '—'} · Restarts: {info?.devServer?.restartCount ?? 0}
                  </small>
                </div>

                <div className="eren-live-diag-card">
                  <span className="eren-live-diag-label">HTTP Health Probe</span>
                  <strong className="eren-live-diag-value">
                    {info?.diagnostics?.httpHealthStatus ?? info?.devServer?.httpHealthStatus ?? 'unknown'}
                    {typeof info?.diagnostics?.httpStatusCode === 'number'
                      ? ` (${info.diagnostics.httpStatusCode})`
                      : ''}
                  </strong>
                  <small className="eren-live-diag-sub">
                    Latency:{' '}
                    {typeof (info?.diagnostics?.latencyMs ?? info?.devServer?.lastHealthLatencyMs) === 'number'
                      ? `${info?.diagnostics?.latencyMs ?? info?.devServer?.lastHealthLatencyMs} ms`
                      : '—'}
                  </small>
                </div>

                <div className="eren-live-diag-card">
                  <span className="eren-live-diag-label">WebSocket &amp; HMR</span>
                  <strong className="eren-live-diag-value">
                    Proxy: {info?.diagnostics?.wsStatus ?? info?.devServer?.wsStatus ?? 'none'} · Bridge: {hmrState}
                  </strong>
                  <small className="eren-live-diag-sub">
                    HMR supported: {info?.diagnostics?.hmrSupported ? 'Yes' : 'No'} · Active WS: {info?.diagnostics?.wsActiveConnections ?? info?.devServer?.wsActiveConnections ?? 0}
                  </small>
                </div>

                {info?.diagnostics?.backendProcess && (
                  <div className="eren-live-diag-card">
                    <span className="eren-live-diag-label">Full-Stack Backend (/api, /ws)</span>
                    <strong className="eren-live-diag-value">
                      {info.diagnostics.backendProcess.running
                        ? `Running (port ${info.diagnostics.backendProcess.port})`
                        : info.diagnostics.backendProcess.state}
                    </strong>
                    <small className="eren-live-diag-sub">
                      Dir: {info.diagnostics.backendSubdir ?? '.'} · Health: {info.diagnostics.backendProcess.healthStatus}
                    </small>
                  </div>
                )}
              </div>

              <div className="eren-live-diag-section">
                <span className="eren-live-diag-section-title">
                  Failed Network Requests ({networkErrorEntries.length})
                </span>
                {networkErrorEntries.length === 0 ? (
                  <div className="eren-live-diag-empty">No failed preview network requests captured.</div>
                ) : (
                  <div className="eren-live-diag-logs">
                    {networkErrorEntries.slice(-15).map((entry) => (
                      <div key={entry.id} className="eren-live-diag-log-line is-error">
                        {entry.message} {entry.url ? `(${entry.url})` : ''}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="eren-live-diag-section">
                <span className="eren-live-diag-section-title">
                  Server Logs ({recentServerLogs.length})
                </span>
                {recentServerLogs.length === 0 ? (
                  <div className="eren-live-diag-empty">No server process logs recorded yet.</div>
                ) : (
                  <pre className="eren-live-diag-logs" data-testid="eren-diagnostics-logs">
                    {recentServerLogs.slice(-60).join('\n')}
                  </pre>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

export default ErenLivePreviewPanel;

