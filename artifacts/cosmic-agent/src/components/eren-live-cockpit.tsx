import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'wouter';
import {
  Activity,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  ExternalLink,
  Eye,
  EyeOff,
  Gamepad2,
  Hand,
  Monitor,
  MousePointerClick,
  Pause,
  Play,
  Plug,
  Plus,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Square,
  Tablet,
  Trash2,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import {
  captureSessionFromResponse,
  getStoredSessionToken,
  withSessionInit,
} from '@/lib/session-token';
import {
  LiveScreenOverlay,
  type LiveOverlayState,
} from '@/components/live-screen-overlay';
import {
  AndroidBoundaryAudit,
  type AndroidCapabilityBoundaryAudit,
} from '@/components/android-boundary-audit';
import type {
  CloudBrowserPublicSession,
  CloudBrowserPublicTab,
} from '@/components/cloud-browser-preview-panel';
import { AndroidDeviceCockpit } from '@/components/android-device-cockpit';

export interface LiveTimelineEvent {
  id: string;
  browserSessionId: string;
  taskId?: string | null;
  tabId?: string | null;
  sequence: number;
  eventType: string;
  target: string;
  result: string;
  verificationStatus: 'REAL' | 'FIXTURE' | 'NOT_VERIFIED';
  screenshotId?: string | null;
  durationMs?: number | null;
  overlay?: Partial<LiveOverlayState>;
  createdAt: string;
}

export interface CanvasCompatibilityInfo {
  hasCanvas: boolean;
  canvasCount: number;
  mode: 'canvas_visual_grounding' | 'standard_dom_and_visual';
  supportedInteractions: string[];
  limitations: string[];
}

export interface LiveStreamMetrics {
  transport: 'websocket_adaptive_jpeg' | 'sse_fallback' | 'disconnected';
  frameSeq: number;
  droppedFrames: number;
  fps: number;
  jpegQuality: number;
  captureLatencyMs: number;
  avgCaptureLatencyMs: number;
  actionToFrameLatencyMs: number | null;
  lastFrameBytes: number;
  totalBytesSent: number;
  bandwidthBps: number;
  processRssBytes: number;
  cpuUserMs: number;
  liveObservationEnabled: boolean;
  subscriberCount: number;
  visibleSubscriberCount: number;
  lastFrameAt: string | null;
}

export interface LiveFrameData {
  frameSeq: number;
  mimeType: 'image/jpeg' | 'image/png';
  base64Data: string;
  byteLength: number;
  width: number;
  height: number;
  capturedAt: string;
  sentAt?: string;
  jpegQuality?: number;
  captureLatencyMs?: number;
  recoveredFromCache?: boolean;
}

interface ExtendedSessionRecord extends CloudBrowserPublicSession {
  liveObservationEnabled?: boolean;
  screenshotRetentionMs?: number;
  lastActivityAt?: string;
}

interface LinkedAutonomyTask {
  id: string;
  title: string;
  goal: string;
  status: string;
  currentStep: string | null;
  executionChannel?: string;
  stepCount?: number;
  maxSteps?: number;
}

interface LiveStateResponse {
  session: ExtendedSessionRecord;
  tabs: CloudBrowserPublicTab[];
  latestObservation: {
    observationId?: string;
    url: string;
    title: string;
    capturedAt: string;
    screenshotId?: string | null;
    viewport?: { width: number; height: number };
  } | null;
  timeline: LiveTimelineEvent[];
  overlay: LiveOverlayState | null;
  canvasCompatibility: CanvasCompatibilityInfo;
  metrics: LiveStreamMetrics;
  androidBoundary: AndroidCapabilityBoundaryAudit;
}

type ConnectionState =
  | 'connecting'
  | 'connected_ws'
  | 'connected_sse'
  | 'reconnecting'
  | 'paused_hidden'
  | 'disconnected';

const VIEWPORT_PRESETS = [
  { id: 'desktop', label: 'Desktop 1440x900', width: 1440, height: 900, preset: 'custom' as const },
  { id: 'tablet', label: 'Tablet 768x1024', width: 768, height: 1024, preset: 'custom' as const },
  { id: 'mobile', label: 'Android 390x844', width: 390, height: 844, preset: 'mobile' as const },
];

function formatTimeShort(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function buildWebSocketUrl(sessionId: string): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const host = window.location.host;
  const token = getStoredSessionToken();
  const base = `${proto}//${host}/api/eren/browser/sessions/${encodeURIComponent(sessionId)}/live-stream`;
  return token ? `${base}?sessionToken=${encodeURIComponent(token)}` : base;
}

interface UnifiedEnvironmentRecord {
  id: string;
  label: string;
  available: boolean;
  status: string;
  reason?: string;
  supportsVisualInteraction?: boolean;
  requiresUserGesture?: boolean;
}

interface McpServerSummary {
  id: string;
  name: string;
  status?: string;
  enabled?: boolean;
  toolsCount?: number;
}

export interface ErenLiveCockpitProps {
  initialSessionId?: string;
  initialTaskId?: string;
  embedded?: boolean;
  erenSessionId?: string;
  activeEnvironment?: string;
  verificationStatus?: 'REAL' | 'FIXTURE' | 'NOT_VERIFIED';
  initialPanel?: 'timeline' | 'controls' | 'metrics' | 'audit' | 'bridge';
  onSelectSessionId?: (sessionId: string) => void;
  onDismiss?: () => void;
}

export function ErenLiveCockpit({
  initialSessionId = '',
  initialTaskId = '',
  embedded = false,
  erenSessionId = '',
  activeEnvironment = '',
  verificationStatus,
  initialPanel = 'timeline',
  onSelectSessionId,
  onDismiss,
}: ErenLiveCockpitProps) {
  const [sessions, setSessions] = useState<ExtendedSessionRecord[]>([]);
  const [selectedSessionId, setSelectedSessionId] = useState(initialSessionId);
  const [activeSession, setActiveSession] = useState<ExtendedSessionRecord | null>(null);
  const [tabs, setTabs] = useState<CloudBrowserPublicTab[]>([]);
  const [linkedTask, setLinkedTask] = useState<LinkedAutonomyTask | null>(null);
  const [overlay, setOverlay] = useState<LiveOverlayState | null>(null);
  const [timeline, setTimeline] = useState<LiveTimelineEvent[]>([]);
  const [frame, setFrame] = useState<LiveFrameData | null>(null);
  const [metrics, setMetrics] = useState<LiveStreamMetrics | null>(null);
  const [canvasInfo, setCanvasInfo] = useState<CanvasCompatibilityInfo | null>(null);
  const [androidBoundary, setAndroidBoundary] = useState<AndroidCapabilityBoundaryAudit | null>(null);
  const [unifiedEnvironments, setUnifiedEnvironments] = useState<UnifiedEnvironmentRecord[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServerSummary[]>([]);

  const [connState, setConnState] = useState<ConnectionState>('disconnected');
  const [overlayVisible, setOverlayVisible] = useState(true);
  const [interactiveMode, setInteractiveMode] = useState(true);
  const [deliveryLatencyMs, setDeliveryLatencyMs] = useState<number | null>(null);
  const [renderLatencyMs, setRenderLatencyMs] = useState<number | null>(null);
  const [reconnectTimeMs, setReconnectTimeMs] = useState<number | null>(null);
  const [nowTickMs, setNowTickMs] = useState(() => Date.now());

  const [launchUrl, setLaunchUrl] = useState('https://example.com');
  const [launchViewportId, setLaunchViewportId] = useState('desktop');
  const [addressBarUrl, setAddressBarUrl] = useState('');
  const [typeInputText, setTypeInputText] = useState('');
  const [handoffNote, setHandoffNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [statusNotice, setStatusNotice] = useState('');
  const [mobilePanel, setMobilePanel] = useState<'timeline' | 'controls' | 'metrics' | 'audit' | 'bridge'>(initialPanel);
  const [surfaceMode, setSurfaceMode] = useState<'cloud_browser' | 'android_device'>(
    activeEnvironment === 'ANDROID_DEVICE_HOST' ? 'android_device' : 'cloud_browser',
  );
  const [evidenceLightbox, setEvidenceLightbox] = useState<{
    screenshotId: string;
    src: string;
    capturedAt: string;
  } | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const sseRef = useRef<EventSource | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const reconnectStartedAtRef = useRef<number | null>(null);
  const reconnectAttemptsRef = useRef(0);
  const frameDrawStartRef = useRef<number>(0);
  const activeSessionStatusRef = useRef<string | undefined>(undefined);
  activeSessionStatusRef.current = activeSession?.status;

  // Heartbeat tick for stale-frame age calculation (disabled when idle with no live frame)
  useEffect(() => {
    if (!frame?.capturedAt) return;
    const timer = window.setInterval(() => setNowTickMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [frame?.capturedAt]);

  const apiFetchJson = useCallback(async <T,>(url: string, init?: RequestInit): Promise<T> => {
    const res = await fetch(url, withSessionInit(init));
    const body = (await res.json().catch(() => ({}))) as T & { error?: string };
    captureSessionFromResponse(url, res, body);
    if (!res.ok) {
      throw new Error(body?.error || `Request failed (${res.status})`);
    }
    return body;
  }, []);

  const loadSessionsList = useCallback(async () => {
    try {
      const data = await apiFetchJson<{ sessions: ExtendedSessionRecord[] }>(
        '/api/eren/browser/sessions',
      );
      setSessions(data.sessions ?? []);
      if (!selectedSessionId && data.sessions?.length) {
        const matchByTask = initialTaskId
          ? data.sessions.find((s) => s.autonomyTaskId === initialTaskId)
          : null;
        const preferred =
          matchByTask ??
          data.sessions.find((s) => s.status !== 'closed' && s.status !== 'expired') ??
          data.sessions[0];
        if (preferred) {
          setSelectedSessionId(preferred.id);
        }
      }
    } catch {
      // Ignore transient errors on initial poll
    }
  }, [apiFetchJson, initialTaskId, selectedSessionId]);

  const loadLiveState = useCallback(
    async (sessionId: string) => {
      if (!sessionId) return;
      try {
        const data = await apiFetchJson<LiveStateResponse>(
          `/api/eren/browser/sessions/${encodeURIComponent(sessionId)}/live-state`,
        );
        setActiveSession(data.session);
        setTabs(data.tabs ?? []);
        setTimeline(data.timeline ?? []);
        setOverlay(data.overlay ?? null);
        setCanvasInfo(data.canvasCompatibility ?? null);
        setMetrics(data.metrics ?? null);
        setAndroidBoundary(data.androidBoundary ?? null);
        if (data.session?.lastUrl) {
          setAddressBarUrl(data.session.lastUrl);
        }
        if (data.session?.autonomyTaskId) {
          apiFetchJson<{ task: LinkedAutonomyTask }>(
            `/api/mobile-autonomy/tasks/${encodeURIComponent(data.session.autonomyTaskId)}`,
          )
            .then((res) => setLinkedTask(res.task))
            .catch(() => setLinkedTask(null));
        } else {
          setLinkedTask(null);
        }
        if (data.session.liveObservationEnabled === false) {
          setFrame(null);
        } else if (data.session.lastScreenshotId) {
          apiFetchJson<{
            screenshotId: string;
            mimeType: 'image/jpeg' | 'image/png';
            base64Data: string;
            width: number;
            height: number;
            capturedAt: string;
          }>(
            `/api/eren/browser/sessions/${encodeURIComponent(sessionId)}/screenshot?screenshotId=${encodeURIComponent(data.session.lastScreenshotId)}`,
          )
            .then((shot) => {
              setFrame((prev) =>
                prev && prev.frameSeq > 0
                  ? prev
                  : {
                      frameSeq: 0,
                      mimeType: shot.mimeType,
                      base64Data: shot.base64Data,
                      byteLength: Math.round((shot.base64Data.length * 3) / 4),
                      width: shot.width,
                      height: shot.height,
                      capturedAt: shot.capturedAt,
                      recoveredFromCache: true,
                    },
              );
            })
            .catch(() => undefined);
        }
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : 'Failed to load live cockpit state.');
      }
    },
    [apiFetchJson],
  );

  useEffect(() => {
    if (initialSessionId && initialSessionId !== selectedSessionId) {
      setSelectedSessionId(initialSessionId);
    }
  }, [initialSessionId, selectedSessionId]);

  useEffect(() => {
    if (
      activeEnvironment === 'ANDROID_DEVICE_HOST' ||
      linkedTask?.executionChannel === 'ANDROID_DEVICE_HOST'
    ) {
      setSurfaceMode('android_device');
    }
  }, [activeEnvironment, linkedTask?.executionChannel]);

  const handleSelectSession = useCallback(
    (nextId: string) => {
      setSelectedSessionId(nextId);
      onSelectSessionId?.(nextId);
    },
    [onSelectSessionId],
  );

  const loadUnifiedEnvironmentSummary = useCallback(async () => {
    try {
      const envRes = await apiFetchJson<{
        unifiedEnvironmentList?: UnifiedEnvironmentRecord[];
        environmentList?: UnifiedEnvironmentRecord[];
      }>('/api/mobile-autonomy/environments');
      setUnifiedEnvironments(envRes.unifiedEnvironmentList ?? envRes.environmentList ?? []);
    } catch {
      // ignore optional summary errors
    }
    try {
      const mcpRes = await apiFetchJson<{ servers?: McpServerSummary[] }>('/api/mcp-store/servers');
      setMcpServers(Array.isArray(mcpRes.servers) ? mcpRes.servers : []);
    } catch {
      // ignore optional summary errors
    }
  }, [apiFetchJson]);

  useEffect(() => {
    void loadSessionsList();
    void loadUnifiedEnvironmentSummary();
    apiFetchJson<AndroidCapabilityBoundaryAudit>('/api/eren/browser/capabilities/android-boundary')
      .then(setAndroidBoundary)
      .catch(() => undefined);
  }, [apiFetchJson, loadSessionsList, loadUnifiedEnvironmentSummary]);

  const cleanupTransport = useCallback(() => {
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    if (wsRef.current) {
      try {
        wsRef.current.close();
      } catch {
        // ignore
      }
      wsRef.current = null;
    }
    if (sseRef.current) {
      try {
        sseRef.current.close();
      } catch {
        // ignore
      }
      sseRef.current = null;
    }
  }, []);

  const connectSseFallback = useCallback(
    (sessionId: string) => {
      cleanupTransport();
      const url = `/api/eren/browser/sessions/${encodeURIComponent(sessionId)}/events`;
      try {
        const es = new EventSource(url, { withCredentials: true });
        sseRef.current = es;
        setConnState('connected_sse');

        es.addEventListener('hydrate', (ev) => {
          try {
            const data = JSON.parse((ev as MessageEvent).data) as LiveStateResponse;
            if (data.session) setActiveSession(data.session);
            if (data.tabs) setTabs(data.tabs);
            if (data.timeline) setTimeline(data.timeline);
            if (data.overlay) setOverlay(data.overlay);
          } catch {
            // ignore
          }
        });

        es.addEventListener('timeline_event', (ev) => {
          try {
            const msg = JSON.parse((ev as MessageEvent).data) as {
              event?: LiveTimelineEvent;
              overlay?: LiveOverlayState;
            };
            if (msg.event) {
              setTimeline((prev) =>
                prev.some((x) => x.id === msg.event!.id)
                  ? prev
                  : [...prev, msg.event!],
              );
            }
            if (msg.overlay) setOverlay(msg.overlay);
          } catch {
            // ignore
          }
        });

        es.addEventListener('session_status', (ev) => {
          try {
            const msg = JSON.parse((ev as MessageEvent).data) as {
              session?: ExtendedSessionRecord;
              tabs?: CloudBrowserPublicTab[];
              overlay?: LiveOverlayState;
            };
            if (msg.session) setActiveSession(msg.session);
            if (msg.tabs) setTabs(msg.tabs);
            if (msg.overlay) setOverlay(msg.overlay);
          } catch {
            // ignore
          }
        });

        es.onerror = () => {
          setConnState('reconnecting');
        };
      } catch {
        setConnState('disconnected');
      }
    },
    [cleanupTransport],
  );

  const connectWebSocket = useCallback(
    (sessionId: string) => {
      if (!sessionId) return;
      cleanupTransport();
      setConnState('connecting');

      const wsUrl = buildWebSocketUrl(sessionId);
      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      ws.onopen = () => {
        reconnectAttemptsRef.current = 0;
        if (reconnectStartedAtRef.current !== null) {
          setReconnectTimeMs(Math.max(1, Date.now() - reconnectStartedAtRef.current));
          reconnectStartedAtRef.current = null;
        }
        setConnState(document.visibilityState === 'hidden' ? 'paused_hidden' : 'connected_ws');
        ws.send(
          JSON.stringify({
            type: 'client_visibility',
            visible: document.visibilityState !== 'hidden',
          }),
        );
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(String(event.data)) as {
            type?: string;
            session?: ExtendedSessionRecord;
            tabs?: CloudBrowserPublicTab[];
            timeline?: LiveTimelineEvent[];
            event?: LiveTimelineEvent;
            overlay?: LiveOverlayState;
            metrics?: LiveStreamMetrics;
            canvasCompatibility?: CanvasCompatibilityInfo;
            androidBoundary?: AndroidCapabilityBoundaryAudit;
            lastFrame?: LiveFrameData | null;
            frameSeq?: number;
            mimeType?: 'image/jpeg' | 'image/png';
            base64Data?: string;
            byteLength?: number;
            width?: number;
            height?: number;
            capturedAt?: string;
            sentAt?: string;
            jpegQuality?: number;
            captureLatencyMs?: number;
            liveObservationEnabled?: boolean;
            screenshotRetentionMs?: number;
            error?: string;
          };

          if (msg.type === 'hydrate') {
            if (msg.session) {
              setActiveSession(msg.session);
              if (msg.session.lastUrl) setAddressBarUrl(msg.session.lastUrl);
            }
            if (msg.tabs) setTabs(msg.tabs);
            if (msg.timeline) setTimeline(msg.timeline);
            if (msg.overlay) setOverlay(msg.overlay);
            if (msg.metrics) setMetrics(msg.metrics);
            if (msg.canvasCompatibility) setCanvasInfo(msg.canvasCompatibility);
            if (msg.androidBoundary) setAndroidBoundary(msg.androidBoundary);
            if (msg.session?.liveObservationEnabled === false) {
              setFrame(null);
            } else if (msg.lastFrame) {
              setFrame(msg.lastFrame);
            }
          } else if (msg.type === 'frame' && msg.base64Data) {
            frameDrawStartRef.current = performance.now();
            const nowMs = Date.now();
            if (msg.sentAt) {
              const sentMs = new Date(msg.sentAt).getTime();
              if (Number.isFinite(sentMs)) {
                setDeliveryLatencyMs(Math.max(0, nowMs - sentMs));
              }
            }
            setFrame((prev) => {
              // Latest-frame ordering guard: ignore stale out-of-order frames
              if (
                prev &&
                typeof msg.frameSeq === 'number' &&
                msg.frameSeq < prev.frameSeq
              ) {
                return prev;
              }
              return {
                frameSeq: msg.frameSeq ?? 1,
                mimeType: msg.mimeType ?? 'image/jpeg',
                base64Data: msg.base64Data!,
                byteLength: msg.byteLength ?? msg.base64Data!.length,
                width: msg.width ?? 1280,
                height: msg.height ?? 800,
                capturedAt: msg.capturedAt ?? new Date().toISOString(),
                sentAt: msg.sentAt,
                jpegQuality: msg.jpegQuality,
                captureLatencyMs: msg.captureLatencyMs,
              };
            });
            if (msg.overlay) setOverlay(msg.overlay);
            if (msg.metrics) setMetrics(msg.metrics);
          } else if (msg.type === 'timeline_event' && msg.event) {
            setTimeline((prev) =>
              prev.some((x) => x.id === msg.event!.id)
                ? prev
                : [...prev, msg.event!],
            );
            if (msg.overlay) setOverlay(msg.overlay);
          } else if (msg.type === 'session_status') {
            if (msg.session) {
              setActiveSession(msg.session);
              if (msg.session.lastUrl) setAddressBarUrl(msg.session.lastUrl);
            }
            if (msg.tabs) setTabs(msg.tabs);
            if (msg.overlay) setOverlay(msg.overlay);
            if (msg.canvasCompatibility) setCanvasInfo(msg.canvasCompatibility);
          } else if (msg.type === 'privacy_state') {
            if (msg.liveObservationEnabled === false) {
              setFrame(null);
            }
            setActiveSession((prev) =>
              prev
                ? {
                    ...prev,
                    liveObservationEnabled: msg.liveObservationEnabled,
                    screenshotRetentionMs:
                      msg.screenshotRetentionMs ?? prev.screenshotRetentionMs,
                  }
                : prev,
            );
          } else if (msg.type === 'evidence_deleted') {
            setFrame(null);
            setTimeline((prev) => prev.map((e) => ({ ...e, screenshotId: null })));
            setStatusNotice('Retained session screenshots and evidence cleared.');
          } else if (msg.type === 'session_closed') {
            setConnState('disconnected');
            void loadLiveState(sessionId);
          } else if (msg.type === 'error' && msg.error) {
            setErrorMsg(msg.error);
          }
        } catch {
          // ignore malformed messages
        }
      };

      ws.onclose = (ev) => {
        if (wsRef.current !== ws) return;
        wsRef.current = null;
        if (ev.code === 1000 && activeSessionStatusRef.current === 'closed') {
          setConnState('disconnected');
          return;
        }
        if (reconnectAttemptsRef.current === 0) {
          reconnectStartedAtRef.current = Date.now();
        }
        reconnectAttemptsRef.current += 1;

        if (reconnectAttemptsRef.current >= 4) {
          // Switch cleanly to SSE fallback if WebSocket repeatedly fails
          connectSseFallback(sessionId);
          return;
        }
        setConnState('reconnecting');
        const delayMs = Math.min(8_000, 450 * Math.pow(2, reconnectAttemptsRef.current - 1));
        reconnectTimerRef.current = window.setTimeout(() => {
          connectWebSocket(sessionId);
        }, delayMs);
      };

      ws.onerror = () => {
        // Handled cleanly by onclose retry / SSE fallback
      };
    },
    [cleanupTransport, connectSseFallback, loadLiveState],
  );

  // Connect & hydrate when selectedSessionId changes
  useEffect(() => {
    if (!selectedSessionId) {
      cleanupTransport();
      setConnState('disconnected');
      return;
    }
    setErrorMsg('');
    setFrame(null);
    void loadLiveState(selectedSessionId);
    connectWebSocket(selectedSessionId);
    return () => {
      cleanupTransport();
    };
  }, [cleanupTransport, connectWebSocket, loadLiveState, selectedSessionId]);

  // PWA suspension, visibility-aware streaming, & online restore hooks
  useEffect(() => {
    if (!selectedSessionId) return;

    const handleVisibilityChange = () => {
      const isVisible = document.visibilityState !== 'hidden';
      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        wsRef.current.send(
          JSON.stringify({ type: 'client_visibility', visible: isVisible }),
        );
        setConnState(isVisible ? 'connected_ws' : 'paused_hidden');
        if (isVisible) {
          wsRef.current.send(JSON.stringify({ type: 'request_frame' }));
        }
      } else if (isVisible) {
        void loadLiveState(selectedSessionId);
        connectWebSocket(selectedSessionId);
      }
    };

    const handleWakeReconnect = () => {
      void loadLiveState(selectedSessionId);
      if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
        connectWebSocket(selectedSessionId);
      } else {
        wsRef.current.send(JSON.stringify({ type: 'request_frame' }));
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pageshow', handleWakeReconnect);
    window.addEventListener('online', handleWakeReconnect);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pageshow', handleWakeReconnect);
      window.removeEventListener('online', handleWakeReconnect);
    };
  }, [connectWebSocket, loadLiveState, selectedSessionId]);

  const handleOpenNewSession = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setErrorMsg('');
    try {
      const preset =
        VIEWPORT_PRESETS.find((p) => p.id === launchViewportId) ?? VIEWPORT_PRESETS[0]!;
      const created = await apiFetchJson<{ session: ExtendedSessionRecord }>(
        '/api/eren/browser/sessions',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            url: launchUrl.trim() || 'https://example.com',
            viewportPreset: preset.preset,
            viewportWidth: preset.width,
            viewportHeight: preset.height,
          }),
        },
      );
      await loadSessionsList();
      handleSelectSession(created.session.id);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to launch Cloud Browser session.');
    } finally {
      setBusy(false);
    }
  };

  const runBrowserAction = async (payload: Record<string, unknown>) => {
    if (!selectedSessionId) return;
    setBusy(true);
    setErrorMsg('');
    try {
      const res = await apiFetchJson<{
        result: { ok: boolean; error?: string };
        session: ExtendedSessionRecord | null;
        tabs: CloudBrowserPublicTab[];
      }>(`/api/eren/browser/sessions/${encodeURIComponent(selectedSessionId)}/actions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (res.session) setActiveSession(res.session);
      if (res.tabs) setTabs(res.tabs);
      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify({ type: 'request_frame' }));
      }
      if (!res.result.ok && res.result.error) {
        setErrorMsg(res.result.error);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Action failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleSharedControl = async (
    command:
      | 'pause'
      | 'resume'
      | 'stop'
      | 'handoff'
      | 'resume_handoff'
      | 'approve'
      | 'reject',
    note?: string,
  ) => {
    if (!selectedSessionId) {
      if (
        erenSessionId &&
        (command === 'pause' || command === 'resume' || command === 'stop')
      ) {
        setBusy(true);
        setErrorMsg('');
        setStatusNotice('');
        try {
          const endpoint =
            command === 'stop'
              ? `/api/eren/sessions/${encodeURIComponent(erenSessionId)}/cancel`
              : `/api/eren/sessions/${encodeURIComponent(erenSessionId)}/${command}`;
          const res = await apiFetchJson<{ status: string }>(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(
              command === 'pause' ? { reason: note || 'Paused from Live Control.' } : {},
            ),
          });
          setStatusNotice(`Applied "${command}" to Eren run (${res.status}).`);
        } catch (err) {
          setErrorMsg(err instanceof Error ? err.message : 'Eren control command failed.');
        } finally {
          setBusy(false);
        }
      }
      return;
    }
    setBusy(true);
    setErrorMsg('');
    setStatusNotice('');
    try {
      const res = await apiFetchJson<{
        session: ExtendedSessionRecord;
        taskSynced: boolean;
        taskStatus?: string | null;
        erenSynced?: boolean;
        erenStatus?: string | null;
      }>(
        `/api/eren/browser/sessions/${encodeURIComponent(selectedSessionId)}/task-control`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            command,
            ...(note ? { note } : {}),
            ...(activeSession?.pendingApproval?.approvalId
              ? { approvalId: activeSession.pendingApproval.approvalId }
              : {}),
          }),
        },
      );
      setActiveSession(res.session);
      const syncParts: string[] = [];
      if (res.taskSynced && res.taskStatus) {
        syncParts.push(`task -> ${res.taskStatus}`);
      }
      if (res.erenSynced && res.erenStatus) {
        syncParts.push(`Eren -> ${res.erenStatus}`);
      }
      setStatusNotice(
        `Applied "${command}"${syncParts.length ? ` (synced ${syncParts.join(', ')})` : ''}.`,
      );
      void loadLiveState(selectedSessionId);
      void loadSessionsList();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Control command failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleTogglePrivacy = async (enable: boolean) => {
    if (!selectedSessionId) return;
    setBusy(true);
    setErrorMsg('');
    try {
      const res = await apiFetchJson<{ session: ExtendedSessionRecord }>(
        `/api/eren/browser/sessions/${encodeURIComponent(selectedSessionId)}/privacy`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ liveObservationEnabled: enable }),
        },
      );
      setActiveSession(res.session);
      if (!enable) setFrame(null);
      setStatusNotice(
        enable
          ? 'Live observation resumed.'
          : 'Live observation disabled. Screenshot capture and live frame transmission stopped.',
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Privacy update failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleRetentionChange = async (retentionMs: number) => {
    if (!selectedSessionId) return;
    try {
      const res = await apiFetchJson<{ session: ExtendedSessionRecord }>(
        `/api/eren/browser/sessions/${encodeURIComponent(selectedSessionId)}/privacy`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ screenshotRetentionMs: retentionMs }),
        },
      );
      setActiveSession(res.session);
      setStatusNotice('Screenshot retention policy updated.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to update retention.');
    }
  };

  const handleDeleteEvidence = async () => {
    if (!selectedSessionId) return;
    setBusy(true);
    setErrorMsg('');
    try {
      const res = await apiFetchJson<{
        deletedCount: number;
        session: ExtendedSessionRecord;
      }>(`/api/eren/browser/sessions/${encodeURIComponent(selectedSessionId)}/evidence`, {
        method: 'DELETE',
      });
      setActiveSession(res.session);
      setFrame(null);
      setTimeline((prev) => prev.map((ev) => ({ ...ev, screenshotId: null })));
      setStatusNotice(`Deleted ${res.deletedCount} retained screenshot artifact(s).`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to delete evidence.');
    } finally {
      setBusy(false);
    }
  };

  const openEvidenceLightbox = async (screenshotId: string) => {
    if (!selectedSessionId) return;
    try {
      const art = await apiFetchJson<{
        screenshotId: string;
        mimeType: string;
        base64Data: string;
        capturedAt: string;
      }>(
        `/api/eren/browser/sessions/${encodeURIComponent(selectedSessionId)}/screenshot?screenshotId=${encodeURIComponent(screenshotId)}`,
      );
      setEvidenceLightbox({
        screenshotId: art.screenshotId,
        src: `data:${art.mimeType};base64,${art.base64Data}`,
        capturedAt: art.capturedAt,
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Screenshot artifact unavailable.');
    }
  };

  const viewport = activeSession?.viewport ?? { width: 1280, height: 800 };
  const activeTab = useMemo(
    () => tabs.find((t) => t.active) ?? tabs[0] ?? null,
    [tabs],
  );
  const liveObservationEnabled = activeSession?.liveObservationEnabled !== false;
  const frameAgeMs = useMemo(() => {
    if (!frame?.capturedAt) return null;
    const ms = new Date(frame.capturedAt).getTime();
    return Number.isFinite(ms) ? Math.max(0, nowTickMs - ms) : null;
  }, [frame?.capturedAt, nowTickMs]);

  const isFrameStale = Boolean(
    liveObservationEnabled &&
      activeSession?.status === 'active' &&
      connState !== 'connected_ws' &&
      frameAgeMs !== null &&
      frameAgeMs > 5_000,
  );

  const latestVerifiedStatus =
    verificationStatus ??
    (timeline.length > 0 ? timeline[timeline.length - 1]?.verificationStatus : undefined) ??
    'NOT_VERIFIED';
  const resolvedEnvironmentName =
    activeEnvironment ||
    linkedTask?.executionChannel ||
    (selectedSessionId ? 'CLOUD_BROWSER' : 'UNIFIED');

  return (
    <div
      data-testid="eren-live-cockpit"
      className={
        embedded
          ? 'flex min-h-0 w-full flex-1 flex-col overflow-y-auto overflow-x-hidden bg-[var(--bg)] text-[var(--text)]'
          : 'min-h-dvh w-full overflow-x-hidden bg-[var(--bg)] text-[var(--text)]'
      }
    >
      {/* Top Bar: Embedded Dock Strip or Standalone Page Header */}
      {embedded ? (
        <div
          data-testid="embedded-live-cockpit-bar"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--line)] bg-[var(--surface)] px-3 py-2"
        >
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="font-semibold text-[var(--text)] whitespace-nowrap">
                Eren Live Control
              </span>
              <span aria-hidden="true" className="text-[var(--faint)]">·</span>
              <span
                data-testid="cockpit-active-environment"
                className="font-mono text-[11px] text-[var(--muted)] whitespace-nowrap"
              >
                {resolvedEnvironmentName}
              </span>
              <span aria-hidden="true" className="text-[var(--faint)]">·</span>
              <span
                data-testid="cockpit-verification-status"
                className="font-mono text-[11px] font-medium text-[var(--text)] whitespace-nowrap"
              >
                {latestVerifiedStatus}
              </span>
              <span aria-hidden="true" className="text-[var(--faint)]">·</span>
              <span
                data-testid="connection-status-badge"
                className={`inline-flex items-center gap-1 font-mono text-[11px] whitespace-nowrap ${
                  connState === 'connected_ws'
                    ? 'text-[var(--green)]'
                    : connState === 'connected_sse'
                      ? 'text-[var(--warning)]'
                      : connState === 'paused_hidden'
                        ? 'text-[var(--muted)]'
                        : 'text-[var(--danger)]'
                }`}
              >
                {connState === 'connected_ws' ? (
                  <>
                    <Wifi className="h-3 w-3" /> Live WS
                  </>
                ) : connState === 'connected_sse' ? (
                  <>
                    <Activity className="h-3 w-3" /> SSE Fallback
                  </>
                ) : connState === 'reconnecting' ? (
                  <>
                    <RefreshCw className="h-3 w-3 animate-spin" /> Reconnecting
                  </>
                ) : connState === 'paused_hidden' ? (
                  <>
                    <EyeOff className="h-3 w-3" /> Hidden Paused
                  </>
                ) : (
                  <>
                    <WifiOff className="h-3 w-3" /> Offline
                  </>
                )}
              </span>
            </div>
            {erenSessionId && (
              <div className="mt-0.5 truncate font-mono text-[10px] text-[var(--muted)]">
                Eren Run: {erenSessionId}
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <select
              aria-label="Select Cloud Browser session"
              data-testid="select-live-session"
              value={selectedSessionId}
              onChange={(e) => handleSelectSession(e.target.value)}
              className="min-h-[34px] max-w-[180px] rounded-md border border-[var(--line)] bg-[var(--surface-2)] px-2 font-mono text-[11px] text-[var(--text)]"
            >
              <option value="">Select session…</option>
              {sessions.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.id} ({s.status})
                </option>
              ))}
            </select>
            <Link
              href={selectedSessionId ? `/eren/live?sessionId=${encodeURIComponent(selectedSessionId)}` : '/eren/live'}
              className="inline-flex min-h-[34px] items-center gap-1 rounded-md border border-[var(--line)] bg-[var(--surface-2)] px-2.5 text-[11px] font-medium text-[var(--text)] hover:bg-[var(--surface-3)] whitespace-nowrap shrink-0"
              title="Open full-screen Live Control"
            >
              <ExternalLink className="h-3 w-3" />
              <span>Expand</span>
            </Link>
            {onDismiss && (
              <button
                type="button"
                onClick={onDismiss}
                aria-label="Close live control panel"
                className="inline-flex min-h-[34px] min-w-[34px] items-center justify-center rounded-md border border-[var(--line)] bg-[var(--surface-2)] text-[var(--muted)] hover:bg-[var(--surface-3)] hover:text-[var(--text)]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>
      ) : (
        <header className="sticky top-0 z-30 border-b border-[var(--line)] bg-[var(--surface)]/95 px-3 py-2 backdrop-blur md:px-5">
          <div className="mx-auto flex max-w-[1600px] flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2.5">
              <Link
                href="/"
                className="inline-flex min-h-[44px] items-center gap-1.5 rounded-md border border-[var(--line)] bg-[var(--surface-2)] px-3 text-xs font-medium text-[var(--text)] hover:bg-[var(--surface-3)] whitespace-nowrap shrink-0 md:min-h-[34px]"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">Workspace</span>
              </Link>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="truncate text-sm font-semibold tracking-tight text-[var(--text)]">
                    Eren Live Visual Control
                  </span>
                  <span aria-hidden="true" className="text-[var(--faint)]">·</span>
                  <span
                    data-testid="cockpit-active-environment"
                    className="font-mono text-[11px] text-[var(--muted)] whitespace-nowrap"
                  >
                    {resolvedEnvironmentName}
                  </span>
                  <span aria-hidden="true" className="text-[var(--faint)]">·</span>
                  <span
                    data-testid="connection-status-badge"
                    className={`inline-flex items-center gap-1 font-mono text-[11px] whitespace-nowrap ${
                      connState === 'connected_ws'
                        ? 'text-[var(--green)]'
                        : connState === 'connected_sse'
                          ? 'text-[var(--warning)]'
                          : connState === 'paused_hidden'
                            ? 'text-[var(--muted)]'
                            : 'text-[var(--danger)]'
                    }`}
                  >
                    {connState === 'connected_ws' ? (
                      <>
                        <Wifi className="h-3 w-3" /> WS Adaptive JPEG
                      </>
                    ) : connState === 'connected_sse' ? (
                      <>
                        <Activity className="h-3 w-3" /> SSE Fallback
                      </>
                    ) : connState === 'reconnecting' ? (
                      <>
                        <RefreshCw className="h-3 w-3 animate-spin" /> Reconnecting
                      </>
                    ) : connState === 'paused_hidden' ? (
                      <>
                        <EyeOff className="h-3 w-3" /> Hidden Paused
                      </>
                    ) : (
                      <>
                        <WifiOff className="h-3 w-3" /> Offline
                      </>
                    )}
                  </span>
                </div>
                <p className="hidden truncate font-mono text-[10px] text-[var(--muted)] sm:block">
                  Unified Eren Execution · Visual Browser, Android Device Host (ARTEMIS), Android PWA Bridge, MCP &amp; Human Handoff
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label="Select Cloud Browser session"
                data-testid="select-live-session"
                value={selectedSessionId}
                onChange={(e) => handleSelectSession(e.target.value)}
                className="min-h-[44px] max-w-[230px] rounded-md border border-[var(--line)] bg-[var(--surface-2)] px-2.5 font-mono text-xs text-[var(--text)] md:min-h-[34px]"
              >
                <option value="">Select session…</option>
                {sessions.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.id} ({s.status}) · {s.viewport.width}x{s.viewport.height}
                  </option>
                ))}
              </select>

              <Link
                href="/mobile-autonomy"
                className="inline-flex min-h-[44px] items-center gap-1.5 rounded-md border border-[var(--line)] bg-[var(--surface-2)] px-3 text-xs text-[var(--text)] hover:bg-[var(--surface-3)] whitespace-nowrap shrink-0 md:min-h-[34px]"
              >
                <Smartphone className="h-3.5 w-3.5" />
                <span>PWA Hub</span>
              </Link>
            </div>
          </div>
        </header>
      )}

      <main className={embedded ? 'w-full space-y-2.5 p-2.5' : 'mx-auto max-w-[1600px] space-y-3 p-3 md:p-4'}>
        {/* Execution Surface Switcher (Unified Cockpit: Cloud Browser + Android Device Host) */}
        <div
          role="tablist"
          aria-label="Execution surface"
          className="inline-flex rounded-lg border border-[var(--line)] bg-[var(--surface)] p-1 text-xs"
        >
          <button
            type="button"
            role="tab"
            aria-selected={surfaceMode === 'cloud_browser'}
            data-testid="cockpit-surface-cloud-browser"
            onClick={() => setSurfaceMode('cloud_browser')}
            className={`inline-flex min-h-[34px] items-center gap-1.5 rounded px-3 font-medium whitespace-nowrap ${
              surfaceMode === 'cloud_browser'
                ? 'bg-[var(--surface-3)] text-[var(--text)]'
                : 'text-[var(--muted)] hover:text-[var(--text)]'
            }`}
          >
            <Monitor className="h-3.5 w-3.5" />
            Cloud Browser
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={surfaceMode === 'android_device'}
            data-testid="cockpit-surface-android-device"
            onClick={() => setSurfaceMode('android_device')}
            className={`inline-flex min-h-[34px] items-center gap-1.5 rounded px-3 font-medium whitespace-nowrap ${
              surfaceMode === 'android_device'
                ? 'bg-[var(--surface-3)] text-[var(--text)]'
                : 'text-[var(--muted)] hover:text-[var(--text)]'
            }`}
          >
            <Smartphone className="h-3.5 w-3.5" />
            Android Device Host
          </button>
        </div>

        {surfaceMode === 'android_device' ? (
          <AndroidDeviceCockpit
            erenSessionId={erenSessionId}
            activeEnvironment={activeEnvironment || linkedTask?.executionChannel || 'ANDROID_DEVICE_HOST'}
            verificationStatus={verificationStatus}
            embedded={embedded}
          />
        ) : (
          <>
            {/* Quick Session Launcher */}
            <form
              onSubmit={handleOpenNewSession}
              className="flex flex-wrap items-center gap-2 rounded-lg border border-[var(--line)] bg-[var(--surface)] p-2.5"
            >
          <input
            type="url"
            value={launchUrl}
            onChange={(e) => setLaunchUrl(e.target.value)}
            placeholder="https://example.com"
            aria-label="Launch URL"
            className="min-h-[44px] min-w-0 w-full flex-1 rounded-md border border-[var(--line)] bg-[var(--surface-2)] px-3 font-mono text-xs text-[var(--text)] placeholder:text-[var(--muted)] sm:w-auto sm:min-w-[180px] md:min-h-[36px]"
          />
          <select
            aria-label="Viewport preset"
            value={launchViewportId}
            onChange={(e) => setLaunchViewportId(e.target.value)}
            className="min-h-[44px] rounded-md border border-[var(--line)] bg-[var(--surface-2)] px-2.5 font-mono text-xs text-[var(--text)] md:min-h-[36px]"
          >
            {VIEWPORT_PRESETS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>
          <button
            type="submit"
            disabled={busy}
            data-testid="launch-live-session-btn"
            className="inline-flex min-h-[44px] items-center gap-1.5 rounded-md border border-[var(--line)] bg-[var(--text)] px-3.5 text-xs font-semibold text-[var(--bg)] hover:opacity-90 disabled:opacity-50 whitespace-nowrap shrink-0 md:min-h-[36px]"
          >
            <Plus className="h-3.5 w-3.5" />
            Launch Session
          </button>
        </form>

        {errorMsg && (
          <div
            role="alert"
            className="flex items-center justify-between gap-2 rounded-lg border border-[var(--danger)] bg-[var(--surface)] px-3 py-2 text-xs text-[var(--danger)]"
          >
            <span>{errorMsg}</span>
            <button
              type="button"
              onClick={() => setErrorMsg('')}
              className="rounded p-1 hover:bg-[var(--surface-3)]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {statusNotice && (
          <div className="flex items-center justify-between gap-2 rounded-lg border border-[var(--green)] bg-[var(--surface)] px-3 py-2 text-xs text-[var(--green)]">
            <span>{statusNotice}</span>
            <button
              type="button"
              onClick={() => setStatusNotice('')}
              className="rounded p-1 hover:bg-[var(--surface-3)]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* Approval Gate & Handoff Banners */}
        {activeSession?.pendingApproval && (
          <section
            data-testid="live-approval-banner"
            className="rounded-lg border border-[var(--warning)] bg-[var(--surface)] p-3 text-xs"
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <div className="font-semibold text-[var(--warning)]">
                  Approval Required: {activeSession.pendingApproval.category}
                </div>
                <p className="mt-1 text-[var(--text)]">
                  {activeSession.pendingApproval.reason ||
                    activeSession.pendingApproval.summary}
                </p>
                <p className="mt-1 font-mono text-[11px] text-[var(--muted)]">
                  Target: {activeSession.pendingApproval.targetDescription} · URL:{' '}
                  {activeSession.pendingApproval.url}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={busy}
                  data-testid="approve-action-btn"
                  onClick={() => void handleSharedControl('approve')}
                  className="min-h-[44px] rounded-md bg-emerald-600 px-3.5 font-semibold text-white hover:bg-emerald-500 whitespace-nowrap shrink-0 md:min-h-[34px]"
                >
                  Approve
                </button>
                <button
                  type="button"
                  disabled={busy}
                  data-testid="reject-action-btn"
                  onClick={() => void handleSharedControl('reject', 'Rejected from Live Cockpit')}
                  className="min-h-[44px] rounded-md border border-[var(--danger)] bg-[var(--surface-2)] px-3.5 font-semibold text-[var(--danger)] hover:bg-[var(--surface-3)] whitespace-nowrap shrink-0 md:min-h-[34px]"
                >
                  Reject
                </button>
              </div>
            </div>
          </section>
        )}

        {activeSession?.pendingHandoff && (
          <section
            data-testid="live-handoff-banner"
            className="rounded-lg border border-sky-500/45 bg-[var(--surface)] p-3 text-xs"
          >
            <div className="font-semibold text-[var(--text)]">
              Human Handoff Requested ({activeSession.pendingHandoff.reason})
            </div>
            <p className="mt-1 text-[var(--muted)]">
              {activeSession.pendingHandoff.message ||
                activeSession.pendingHandoff.instruction}
            </p>
            <div className="mt-2 flex flex-wrap gap-2">
              <input
                type="text"
                value={handoffNote}
                onChange={(e) => setHandoffNote(e.target.value)}
                placeholder="Note or selected candidate…"
                className="min-h-[44px] min-w-0 flex-1 rounded-md border border-[var(--line)] bg-[var(--surface-2)] px-3 text-xs text-[var(--text)] sm:min-w-[200px] md:min-h-[34px]"
              />
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  void handleSharedControl(
                    'resume_handoff',
                    handoffNote || 'Resolved manually in Live Cockpit.',
                  )
                }
                className="min-h-[44px] rounded-md bg-sky-600 px-3.5 font-semibold text-white hover:bg-sky-500 whitespace-nowrap shrink-0 md:min-h-[34px]"
              >
                Resume From Handoff
              </button>
            </div>
          </section>
        )}

        {/* Main Split Cockpit Layout */}
        <div
          className={
            embedded
              ? 'grid grid-cols-1 gap-3'
              : 'grid grid-cols-1 gap-3 lg:grid-cols-[minmax(0,1.65fr)_minmax(340px,1fr)]'
          }
        >
          {/* LEFT COLUMN: Browser Chrome + Live Screen Viewer + Direct Input */}
          <div className="min-w-0 space-y-2.5">
            {/* Multi-Tab Bar + Address Controls */}
            <div className="min-w-0 rounded-lg border border-[var(--line)] bg-[var(--surface)] p-2">
              <div className="mb-2 flex items-center gap-1 overflow-x-auto pb-1">
                {tabs.map((tab) => (
                  <div
                    key={tab.id}
                    data-testid={`browser-tab-${tab.id}`}
                    className={`flex min-h-[36px] shrink-0 items-center gap-1.5 rounded border px-2.5 text-xs ${
                      tab.active
                        ? 'border-[var(--accent)] bg-[var(--surface-3)] text-[var(--text)] font-medium'
                        : 'border-[var(--line)] bg-[var(--surface-2)] text-[var(--muted)] hover:text-[var(--text)]'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() =>
                        void runBrowserAction({ action: 'tab_switch', tabId: tab.id })
                      }
                      className="max-w-[160px] truncate text-left"
                      title={tab.url}
                    >
                      {tab.title || tab.url || `Tab ${tab.tabIndex + 1}`}
                    </button>
                    {tabs.length > 1 && (
                      <button
                        type="button"
                        aria-label={`Close tab ${tab.title}`}
                        onClick={() =>
                          void runBrowserAction({ action: 'tab_close', tabId: tab.id })
                        }
                        className="rounded p-0.5 text-[var(--muted)] hover:bg-[var(--surface-3)] hover:text-[var(--text)]"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                ))}
                <button
                  type="button"
                  disabled={!selectedSessionId || busy}
                  data-testid="open-tab-btn"
                  onClick={() => void runBrowserAction({ action: 'tab_open', url: 'about:blank' })}
                  className="inline-flex min-h-[36px] items-center gap-1 rounded border border-dashed border-[var(--line)] px-2.5 text-xs text-[var(--muted)] hover:text-[var(--text)] whitespace-nowrap shrink-0"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Tab
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  disabled={!selectedSessionId || busy}
                  aria-label="Back"
                  data-testid="nav-back-btn"
                  onClick={() => void runBrowserAction({ action: 'go_back' })}
                  className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded border border-[var(--line)] bg-[var(--surface-2)] text-[var(--text)] hover:bg-[var(--surface-3)] disabled:opacity-40 md:min-h-[34px] md:min-w-[34px]"
                >
                  <ArrowLeft className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  disabled={!selectedSessionId || busy}
                  aria-label="Forward"
                  data-testid="nav-forward-btn"
                  onClick={() => void runBrowserAction({ action: 'go_forward' })}
                  className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded border border-[var(--line)] bg-[var(--surface-2)] text-[var(--text)] hover:bg-[var(--surface-3)] disabled:opacity-40 md:min-h-[34px] md:min-w-[34px]"
                >
                  <ArrowRight className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  disabled={!selectedSessionId || busy}
                  aria-label="Refresh"
                  data-testid="nav-refresh-btn"
                  onClick={() => void runBrowserAction({ action: 'refresh' })}
                  className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded border border-[var(--line)] bg-[var(--surface-2)] text-[var(--text)] hover:bg-[var(--surface-3)] disabled:opacity-40 md:min-h-[34px] md:min-w-[34px]"
                >
                  <RefreshCw className="h-4 w-4" />
                </button>
                <form
                  className="flex min-w-[140px] flex-1 gap-1.5"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (addressBarUrl.trim()) {
                      void runBrowserAction({
                        action: 'navigate',
                        url: addressBarUrl.trim(),
                      });
                    }
                  }}
                >
                  <input
                    type="text"
                    value={addressBarUrl}
                    onChange={(e) => setAddressBarUrl(e.target.value)}
                    placeholder="Current URL…"
                    aria-label="Browser URL"
                    data-testid="cockpit-url-input"
                    className="min-h-[44px] w-full rounded border border-[var(--line)] bg-[var(--surface-2)] px-2.5 font-mono text-xs text-[var(--text)] md:min-h-[34px]"
                  />
                  <button
                    type="submit"
                    disabled={!selectedSessionId || busy}
                    className="min-h-[44px] rounded border border-[var(--line)] bg-[var(--surface-3)] px-3 text-xs font-medium text-[var(--text)] hover:opacity-90 whitespace-nowrap shrink-0 md:min-h-[34px]"
                  >
                    Go
                  </button>
                </form>
              </div>
            </div>

            {/* Live Viewport Container */}
            <div className="min-w-0 rounded-lg border border-[var(--line)] bg-[var(--surface)] p-2">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] text-[var(--muted)]">
                <div className="flex flex-wrap items-center gap-2">
                  {viewport.width >= 1000 ? (
                    <Monitor className="h-3.5 w-3.5 text-[var(--muted)]" />
                  ) : viewport.width >= 600 ? (
                    <Tablet className="h-3.5 w-3.5 text-[var(--muted)]" />
                  ) : (
                    <Smartphone className="h-3.5 w-3.5 text-[var(--muted)]" />
                  )}
                  <span className="tabular-nums">
                    {viewport.width}x{viewport.height}
                  </span>
                  <span>·</span>
                  <span data-testid="latest-observation-ts" className="tabular-nums">
                    Obs: {formatTimeShort(frame?.capturedAt || activeSession?.lastActivityAt)}
                    {frameAgeMs !== null ? ` (${Math.round(frameAgeMs / 1000)}s ago)` : ''}
                  </span>
                  {frame && (
                    <span className="hidden tabular-nums sm:inline">
                      · Seq #{frame.frameSeq} · Q{frame.jpegQuality ?? metrics?.jpegQuality ?? '—'}
                    </span>
                  )}
                  {overlay && (overlay.lastClick || overlay.drag || overlay.keyboard || overlay.scroll || overlay.navigation || overlay.activeInputElement || overlay.cursor) && (
                    <span
                      data-testid="cockpit-active-action"
                      className="max-w-[260px] truncate text-[var(--text)]"
                    >
                      ·{' '}
                      {overlay.lastClick
                        ? `${overlay.lastClick.clickCount > 1 ? 'double_click' : overlay.lastClick.button === 'right' ? 'right_click' : 'click'}: ${overlay.lastClick.label || 'viewport'} (${Math.round(overlay.lastClick.x)},${Math.round(overlay.lastClick.y)})`
                        : overlay.drag
                          ? `drag: ${overlay.drag.label || 'viewport'} (${Math.round(overlay.drag.fromX)},${Math.round(overlay.drag.fromY)}->${Math.round(overlay.drag.toX)},${Math.round(overlay.drag.toY)})`
                          : overlay.keyboard
                            ? `${overlay.keyboard.kind}: ${overlay.keyboard.isSensitive ? '[masked]' : overlay.keyboard.label}`
                            : overlay.scroll
                              ? `scroll: ${overlay.scroll.direction} (${Math.round(overlay.scroll.scrollX)},${Math.round(overlay.scroll.scrollY)})`
                              : overlay.navigation
                                ? `${overlay.navigation.transitionType}: ${overlay.navigation.title || overlay.navigation.url}`
                                : overlay.activeInputElement
                                  ? `focus: ${overlay.activeInputElement.accessibleName || overlay.activeInputElement.tag}`
                                  : `cursor (${Math.round(overlay.cursor!.x)},${Math.round(overlay.cursor!.y)})`}
                    </span>
                  )}
                  {linkedTask && (typeof linkedTask.stepCount === 'number' || linkedTask.currentStep) && (
                    <span data-testid="cockpit-task-progress" className="tabular-nums text-[var(--text)]">
                      ·{' '}
                      {typeof linkedTask.stepCount === 'number'
                        ? `Step ${linkedTask.stepCount}${typeof linkedTask.maxSteps === 'number' ? `/${linkedTask.maxSteps}` : ''}`
                        : linkedTask.currentStep}
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setOverlayVisible((v) => !v)}
                    className={`rounded border px-2 py-1 text-[10px] whitespace-nowrap shrink-0 ${
                      overlayVisible
                        ? 'border-[var(--green)] bg-[var(--surface-2)] text-[var(--green)] font-medium'
                        : 'border-[var(--line)] text-[var(--muted)]'
                    }`}
                  >
                    {overlayVisible ? 'Overlay ON' : 'Overlay OFF'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setInteractiveMode((v) => !v)}
                    className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-[10px] whitespace-nowrap shrink-0 ${
                      interactiveMode
                        ? 'border-[var(--accent)] bg-[var(--surface-3)] text-[var(--text)] font-medium'
                        : 'border-[var(--line)] text-[var(--muted)]'
                    }`}
                  >
                    <MousePointerClick className="h-3 w-3" />
                    {interactiveMode ? 'Click-to-Act ON' : 'Inspect Only'}
                  </button>
                </div>
              </div>

              {/* Stale Frame / Privacy Warning */}
              {!liveObservationEnabled && (
                <div
                  data-testid="live-observation-disabled-banner"
                  className="mb-2 rounded border border-[var(--warning)] bg-[var(--surface-2)] px-3 py-2 text-xs text-[var(--warning)]"
                >
                  Live observation is disabled by user privacy setting. No live screenshots are being captured or transmitted.
                </div>
              )}

              {isFrameStale && (
                <div
                  data-testid="stale-frame-warning"
                  className="mb-2 rounded border border-[var(--danger)] bg-[var(--surface-2)] px-3 py-2 text-xs text-[var(--danger)]"
                >
                  Frame is stale ({Math.round((frameAgeMs ?? 0) / 1000)}s old) while reconnecting. Do not treat cached frames as live state.
                </div>
              )}

              {/* Aspect-ratio-preserving Screen Frame + Visual Overlay */}
              <div className="relative mx-auto flex max-h-[68vh] w-full items-center justify-center overflow-hidden rounded border border-[var(--line)] bg-zinc-950">
                <div
                  data-testid="live-viewport-stage"
                  className="relative w-full overflow-hidden"
                  style={{
                    aspectRatio: `${viewport.width} / ${viewport.height}`,
                    maxWidth: `min(100%, calc(66vh * ${viewport.width} / ${viewport.height}))`,
                  }}
                >
                  {liveObservationEnabled && frame ? (
                    <img
                      data-testid="live-screen-image"
                      src={`data:${frame.mimeType};base64,${frame.base64Data}`}
                      alt={`Cloud Browser live screen ${activeTab?.title ?? ''}`}
                      className="block h-full w-full object-contain"
                      onLoad={() => {
                        if (frameDrawStartRef.current > 0) {
                          const elapsed = Math.round(
                            performance.now() - frameDrawStartRef.current,
                          );
                          setRenderLatencyMs(elapsed);
                          frameDrawStartRef.current = 0;
                          if (wsRef.current?.readyState === WebSocket.OPEN) {
                            wsRef.current.send(
                              JSON.stringify({
                                type: 'render_telemetry',
                                renderLatencyMs: elapsed,
                                frameSeq: frame.frameSeq,
                              }),
                            );
                          }
                        }
                      }}
                    />
                  ) : (
                    <div className="flex h-full min-h-[240px] w-full flex-col items-center justify-center gap-2 p-6 text-center text-xs text-zinc-500">
                      <Monitor className="h-8 w-8 text-zinc-700" />
                      <span>
                        {!selectedSessionId
                          ? 'Launch or select a Cloud Browser session above to watch Eren execute live.'
                          : !liveObservationEnabled
                            ? 'Live screen streaming is hidden (Privacy Opt-Out enabled).'
                            : activeSession?.status === 'closed'
                              ? 'This Cloud Browser session has terminated.'
                              : 'Waiting for first live frame from Cloud Browser…'}
                      </span>
                    </div>
                  )}

                  {activeSession && (
                    <LiveScreenOverlay
                      overlay={overlay}
                      viewport={viewport}
                      visible={overlayVisible}
                      interactive={
                        interactiveMode &&
                        liveObservationEnabled &&
                        activeSession.status === 'active'
                      }
                      activeTabTitle={activeTab?.title}
                      onViewportClick={(x, y, button, dbl) => {
                        if (dbl) {
                          void runBrowserAction({
                            action: 'double_click',
                            coordinates: {
                              screenshotId:
                                activeSession.lastScreenshotId ||
                                `live-${frame?.frameSeq ?? 0}`,
                              x,
                              y,
                              viewportWidth: viewport.width,
                              viewportHeight: viewport.height,
                            },
                          });
                        } else if (button === 'right') {
                          void runBrowserAction({
                            action: 'right_click',
                            coordinates: {
                              screenshotId:
                                activeSession.lastScreenshotId ||
                                `live-${frame?.frameSeq ?? 0}`,
                              x,
                              y,
                              viewportWidth: viewport.width,
                              viewportHeight: viewport.height,
                            },
                          });
                        } else {
                          void runBrowserAction({
                            action: 'click',
                            coordinates: {
                              screenshotId:
                                activeSession.lastScreenshotId ||
                                `live-${frame?.frameSeq ?? 0}`,
                              x,
                              y,
                              viewportWidth: viewport.width,
                              viewportHeight: viewport.height,
                            },
                          });
                        }
                      }}
                      onViewportWheel={(deltaY) => {
                        void runBrowserAction({
                          action: 'scroll',
                          scrollDirection: deltaY >= 0 ? 'down' : 'up',
                          scrollPixels: Math.max(120, Math.min(700, Math.abs(Math.round(deltaY)))),
                        });
                      }}
                    />
                  )}
                </div>
              </div>

              {/* Direct Keyboard & Scroll Quick Bar */}
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                <form
                  className="flex min-w-[160px] flex-1 gap-1.5"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!typeInputText) return;
                    void runBrowserAction({ action: 'type', text: typeInputText });
                    setTypeInputText('');
                  }}
                >
                  <input
                    type="text"
                    value={typeInputText}
                    onChange={(e) => setTypeInputText(e.target.value)}
                    placeholder="Type text into active Cloud Browser focus…"
                    className="min-h-[44px] w-full rounded border border-[var(--line)] bg-[var(--surface-2)] px-2.5 text-xs text-[var(--text)] md:min-h-[34px]"
                  />
                  <button
                    type="submit"
                    disabled={!selectedSessionId || busy}
                    className="min-h-[44px] rounded border border-[var(--line)] bg-[var(--surface-3)] px-3 text-xs text-[var(--text)] hover:opacity-90 whitespace-nowrap shrink-0 md:min-h-[34px]"
                  >
                    Type
                  </button>
                </form>
                <button
                  type="button"
                  disabled={!selectedSessionId || busy}
                  onClick={() => void runBrowserAction({ action: 'press', key: 'Enter' })}
                  className="min-h-[44px] rounded border border-[var(--line)] bg-[var(--surface-2)] px-2.5 font-mono text-xs text-[var(--text)] hover:bg-[var(--surface-3)] whitespace-nowrap shrink-0 md:min-h-[34px]"
                >
                  Enter
                </button>
                <button
                  type="button"
                  disabled={!selectedSessionId || busy}
                  onClick={() =>
                    void runBrowserAction({
                      action: 'scroll',
                      scrollDirection: 'down',
                      scrollPixels: 420,
                    })
                  }
                  className="min-h-[44px] rounded border border-[var(--line)] bg-[var(--surface-2)] px-2.5 font-mono text-xs text-[var(--text)] hover:bg-[var(--surface-3)] whitespace-nowrap shrink-0 md:min-h-[34px]"
                >
                  Scroll ↓
                </button>
                <button
                  type="button"
                  disabled={!selectedSessionId || busy}
                  onClick={() =>
                    void runBrowserAction({
                      action: 'scroll',
                      scrollDirection: 'up',
                      scrollPixels: 420,
                    })
                  }
                  className="min-h-[44px] rounded border border-[var(--line)] bg-[var(--surface-2)] px-2.5 font-mono text-xs text-[var(--text)] hover:bg-[var(--surface-3)] whitespace-nowrap shrink-0 md:min-h-[34px]"
                >
                  Scroll ↑
                </button>
              </div>
            </div>

            {/* Canvas & Game Compatibility Banner */}
            {canvasInfo?.hasCanvas && (
              <section
                data-testid="canvas-compatibility-banner"
                className="rounded-lg border border-[var(--line)] bg-[var(--surface)] p-3 text-xs"
              >
                <div className="flex items-center gap-2 font-semibold text-[var(--text)]">
                  <Gamepad2 className="h-4 w-4 text-[var(--muted)]" />
                  Canvas / Interactive Surface Detected ({canvasInfo.canvasCount}) · Visual Coordinate Grounding
                </div>
                <p className="mt-1 text-[var(--muted)]">
                  Supported: {canvasInfo.supportedInteractions.join(' · ')}
                </p>
                {canvasInfo.limitations.length > 0 && (
                  <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[11px] text-[var(--muted)]">
                    {canvasInfo.limitations.map((lim) => (
                      <li key={lim}>{lim}</li>
                    ))}
                  </ul>
                )}
              </section>
            )}
          </div>

          {/* RIGHT COLUMN: Shared Controls + Timeline + Privacy + Telemetry + Audit + Bridge/MCP */}
          <div className="min-w-0 space-y-3">
            {/* Shared Controls Card */}
            <section className="min-w-0 rounded-lg border border-[var(--line)] bg-[var(--surface)] p-3">
              <div className="mb-2 flex items-center justify-between gap-2">
                <div>
                  <span className="font-mono text-[10px] tracking-wider text-[var(--muted)]">
                    Execution &amp; Task Controls
                  </span>
                  <div className="text-xs font-semibold text-[var(--text)]">
                    Session: {activeSession?.status ?? 'none'}
                    {linkedTask ? ` · Task: ${linkedTask.status}` : ''}
                  </div>
                </div>
                {linkedTask && (
                  <span className="font-mono text-[11px] text-[var(--muted)] whitespace-nowrap">
                    {linkedTask.executionChannel || 'CLOUD_BROWSER'}
                  </span>
                )}
              </div>

              {linkedTask && (
                <div className="mb-2.5 rounded border border-[var(--line)] bg-[var(--surface-2)] p-2 text-xs">
                  <div className="font-medium text-[var(--text)]">{linkedTask.title}</div>
                  {linkedTask.currentStep && (
                    <div className="mt-0.5 text-[11px] text-[var(--muted)]">
                      Current step: {linkedTask.currentStep}
                    </div>
                  )}
                </div>
              )}

              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-2">
                <button
                  type="button"
                  disabled={(!selectedSessionId && !erenSessionId) || busy || activeSession?.status === 'paused' || activeSession?.status === 'closed'}
                  data-testid="control-pause-btn"
                  onClick={() => void handleSharedControl('pause')}
                  className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded border border-[var(--line)] bg-[var(--surface-2)] px-3 text-xs font-medium text-[var(--text)] hover:bg-[var(--surface-3)] disabled:opacity-40 whitespace-nowrap md:min-h-[36px]"
                >
                  <Pause className="h-3.5 w-3.5" /> Pause
                </button>
                <button
                  type="button"
                  disabled={(!selectedSessionId && !erenSessionId) || busy || activeSession?.status === 'closed'}
                  data-testid="control-resume-btn"
                  onClick={() => void handleSharedControl('resume')}
                  className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded border border-[var(--line)] bg-[var(--surface-2)] px-3 text-xs font-medium text-[var(--text)] hover:bg-[var(--surface-3)] disabled:opacity-40 whitespace-nowrap md:min-h-[36px]"
                >
                  <Play className="h-3.5 w-3.5" /> Resume
                </button>
                <button
                  type="button"
                  disabled={!selectedSessionId || busy || activeSession?.status === 'closed'}
                  data-testid="control-handoff-btn"
                  onClick={() =>
                    void handleSharedControl(
                      'handoff',
                      'User requested manual inspection/handoff from Live Cockpit.',
                    )
                  }
                  className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded border border-[var(--line)] bg-[var(--surface-2)] px-3 text-xs font-medium text-[var(--text)] hover:bg-[var(--surface-3)] disabled:opacity-40 whitespace-nowrap md:min-h-[36px]"
                >
                  <Hand className="h-3.5 w-3.5" /> Handoff
                </button>
                <button
                  type="button"
                  disabled={(!selectedSessionId && !erenSessionId) || busy || activeSession?.status === 'closed'}
                  data-testid="control-stop-btn"
                  onClick={() => void handleSharedControl('stop')}
                  className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded border border-[var(--danger)] bg-[var(--surface-2)] px-3 text-xs font-medium text-[var(--danger)] hover:bg-[var(--surface-3)] disabled:opacity-40 whitespace-nowrap md:min-h-[36px]"
                >
                  <Square className="h-3.5 w-3.5" /> Stop
                </button>
              </div>
            </section>

            {/* Mobile/Desktop Panel Switcher */}
            <div className="grid grid-cols-5 gap-1 rounded-lg border border-[var(--line)] bg-[var(--surface)] p-1 text-xs">
              {(
                [
                  { id: 'timeline', label: `Timeline (${timeline.length})` },
                  { id: 'controls', label: 'Privacy' },
                  { id: 'metrics', label: 'Metrics' },
                  { id: 'audit', label: 'Android' },
                  { id: 'bridge', label: 'Bridge/MCP' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  data-testid={`cockpit-tab-${tab.id}`}
                  onClick={() => setMobilePanel(tab.id)}
                  className={`min-h-[40px] truncate rounded px-1.5 font-medium md:min-h-[32px] ${
                    mobilePanel === tab.id
                      ? 'bg-[var(--surface-3)] text-[var(--text)]'
                      : 'text-[var(--muted)] hover:text-[var(--text)]'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            {/* Action Timeline Panel */}
            {mobilePanel === 'timeline' && (
              <section
                data-testid="action-timeline-panel"
                className="max-h-[460px] overflow-y-auto rounded-lg border border-[var(--line)] bg-[var(--surface)] p-2.5"
              >
                {timeline.length === 0 ? (
                  <p className="py-6 text-center text-xs text-[var(--muted)]">
                    No recorded Cloud Browser actions yet. Every observed step appears here chronologically.
                  </p>
                ) : (
                  <ol className="space-y-2">
                    {[...timeline].reverse().map((ev) => (
                      <li
                        key={ev.id}
                        data-testid={`timeline-event-${ev.eventType}`}
                        className="rounded border border-[var(--line)] bg-[var(--surface-2)] p-2 text-xs"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono text-[11px] font-semibold text-[var(--text)] tabular-nums">
                            #{ev.sequence} {ev.eventType}
                          </span>
                          <div className="flex items-center gap-1.5 font-mono text-[10px] tabular-nums">
                            {typeof ev.durationMs === 'number' && (
                              <span className="text-[var(--muted)]">{ev.durationMs}ms</span>
                            )}
                            {typeof ev.durationMs === 'number' && (
                              <span aria-hidden="true" className="text-[var(--faint)]">·</span>
                            )}
                            <span
                              className={`font-semibold ${
                                ev.verificationStatus === 'REAL'
                                  ? 'text-[var(--green)]'
                                  : ev.verificationStatus === 'FIXTURE'
                                    ? 'text-[var(--warning)]'
                                    : 'text-[var(--muted)]'
                              }`}
                            >
                              {ev.verificationStatus}
                            </span>
                          </div>
                        </div>
                        <div className="mt-1 truncate font-mono text-[11px] text-[var(--text)]">
                          {ev.target}
                        </div>
                        <div className="mt-0.5 text-[11px] text-[var(--muted)]">{ev.result}</div>
                        <div className="mt-1 flex items-center justify-between text-[10px] font-mono text-[var(--muted)] tabular-nums">
                          <span>{formatTimeShort(ev.createdAt)}</span>
                          {ev.screenshotId && (
                            <button
                              type="button"
                              onClick={() => void openEvidenceLightbox(ev.screenshotId!)}
                              className="inline-flex items-center gap-1 text-[var(--text)] underline-offset-2 hover:underline"
                            >
                              <Eye className="h-3 w-3" /> Evidence {ev.screenshotId.slice(0, 10)}
                            </button>
                          )}
                        </div>
                      </li>
                    ))}
                  </ol>
                )}
              </section>
            )}

            {/* Privacy & Evidence Control Panel */}
            {mobilePanel === 'controls' && (
              <section
                data-testid="privacy-controls-panel"
                className="space-y-3 rounded-lg border border-[var(--line)] bg-[var(--surface)] p-3 text-xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <ShieldCheck className="h-4 w-4 shrink-0 text-[var(--green)]" />
                    <div>
                      <div className="font-semibold text-[var(--text)]">
                        Live Observation &amp; Frame Streaming
                      </div>
                      <div className="text-[11px] text-[var(--muted)]">
                        Disabling immediately halts live frame capture and clears viewer.
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={!selectedSessionId || busy}
                    data-testid="toggle-live-observation-btn"
                    onClick={() => void handleTogglePrivacy(!liveObservationEnabled)}
                    className={`min-h-[40px] rounded border px-3 font-semibold whitespace-nowrap shrink-0 ${
                      liveObservationEnabled
                        ? 'border-[var(--green)] bg-[var(--surface-2)] text-[var(--green)]'
                        : 'border-[var(--line)] bg-[var(--surface-3)] text-[var(--muted)]'
                    }`}
                  >
                    {liveObservationEnabled ? 'Enabled' : 'Disabled'}
                  </button>
                </div>

                <div className="border-t border-[var(--line)] pt-2.5">
                  <label className="mb-1 block font-medium text-[var(--text)]">
                    Encrypted Evidence Retention Window
                  </label>
                  <select
                    disabled={!selectedSessionId}
                    value={activeSession?.screenshotRetentionMs ?? 86_400_000}
                    onChange={(e) => void handleRetentionChange(Number(e.target.value))}
                    className="min-h-[40px] w-full rounded border border-[var(--line)] bg-[var(--surface-2)] px-2.5 font-mono text-xs text-[var(--text)]"
                  >
                    <option value={3_600_000}>1 hour</option>
                    <option value={86_400_000}>24 hours (default)</option>
                    <option value={604_800_000}>7 days</option>
                  </select>
                </div>

                <div className="border-t border-[var(--line)] pt-2.5">
                  <button
                    type="button"
                    disabled={!selectedSessionId || busy}
                    data-testid="delete-evidence-btn"
                    onClick={() => void handleDeleteEvidence()}
                    className="inline-flex min-h-[44px] w-full items-center justify-center gap-1.5 rounded border border-[var(--danger)] bg-[var(--surface-2)] px-3 font-medium text-[var(--danger)] hover:bg-[var(--surface-3)] disabled:opacity-40"
                  >
                    <Trash2 className="h-3.5 w-3.5" /> Delete All Retained Evidence Now
                  </button>
                </div>
              </section>
            )}

            {/* Performance Telemetry Panel */}
            {mobilePanel === 'metrics' && (
              <section
                data-testid="performance-metrics-panel"
                className="rounded-lg border border-[var(--line)] bg-[var(--surface)] p-3 text-xs"
              >
                <div className="mb-2 flex items-center justify-between">
                  <span className="font-semibold text-[var(--text)]">
                    Measured Streaming Performance
                  </span>
                  <span className="font-mono text-[10px] text-[var(--muted)]">
                    {metrics?.transport ?? connState}
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-2 font-mono text-[11px] tabular-nums">
                  <div className="rounded border border-[var(--line)] bg-[var(--surface-2)] p-2">
                    <div className="text-[10px] text-[var(--muted)]">Capture Latency</div>
                    <div className="text-[var(--text)]">
                      {metrics?.captureLatencyMs ?? frame?.captureLatencyMs ?? 0} ms (avg{' '}
                      {metrics?.avgCaptureLatencyMs ?? 0} ms)
                    </div>
                  </div>
                  <div className="rounded border border-[var(--line)] bg-[var(--surface-2)] p-2">
                    <div className="text-[10px] text-[var(--muted)]">Delivery / Render</div>
                    <div className="text-[var(--text)]">
                      {deliveryLatencyMs ?? '—'} ms / {renderLatencyMs ?? '—'} ms
                    </div>
                  </div>
                  <div className="rounded border border-[var(--line)] bg-[var(--surface-2)] p-2">
                    <div className="text-[10px] text-[var(--muted)]">Action-to-Screen</div>
                    <div className="text-[var(--text)]">
                      {metrics?.actionToFrameLatencyMs !== null &&
                      metrics?.actionToFrameLatencyMs !== undefined
                        ? `${metrics.actionToFrameLatencyMs} ms`
                        : '—'}
                    </div>
                  </div>
                  <div className="rounded border border-[var(--line)] bg-[var(--surface-2)] p-2">
                    <div className="text-[10px] text-[var(--muted)]">FPS / JPEG Quality</div>
                    <div className="text-[var(--text)]">
                      {metrics?.fps ?? 0} fps · Q{metrics?.jpegQuality ?? '—'}
                    </div>
                  </div>
                  <div className="rounded border border-[var(--line)] bg-[var(--surface-2)] p-2">
                    <div className="text-[10px] text-[var(--muted)]">Dropped / Reconnect</div>
                    <div className="text-[var(--text)]">
                      {metrics?.droppedFrames ?? 0} /{' '}
                      {reconnectTimeMs !== null ? `${reconnectTimeMs} ms` : '0 ms'}
                    </div>
                  </div>
                  <div className="rounded border border-[var(--line)] bg-[var(--surface-2)] p-2">
                    <div className="text-[10px] text-[var(--muted)]">Bandwidth / RSS</div>
                    <div className="text-[var(--text)]">
                      {Math.round((metrics?.bandwidthBps ?? 0) / 1000)} kbps ·{' '}
                      {Math.round((metrics?.processRssBytes ?? 0) / (1024 * 1024))} MB
                    </div>
                  </div>
                </div>
              </section>
            )}

            {/* Android PWA Native Capability Boundary Audit */}
            {mobilePanel === 'audit' && <AndroidBoundaryAudit audit={androidBoundary} />}

            {/* Unified Environments, Android Bridge & MCP Summary */}
            {mobilePanel === 'bridge' && (
              <section
                data-testid="bridge-mcp-panel"
                className="space-y-3 rounded-lg border border-[var(--line)] bg-[var(--surface)] p-3 text-xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Plug className="h-4 w-4 text-[var(--muted)]" />
                    <span className="font-semibold text-[var(--text)]">
                      Unified Execution Environments
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => void loadUnifiedEnvironmentSummary()}
                    className="rounded border border-[var(--line)] bg-[var(--surface-2)] px-2 py-1 text-[11px] text-[var(--text)] hover:bg-[var(--surface-3)]"
                  >
                    Refresh
                  </button>
                </div>

                {unifiedEnvironments.length === 0 ? (
                  <p className="text-[11px] text-[var(--muted)]">
                    Environment registry loading…
                  </p>
                ) : (
                  <div className="space-y-1.5">
                    {unifiedEnvironments.map((env) => (
                      <div
                        key={env.id}
                        className="rounded border border-[var(--line)] bg-[var(--surface-2)] p-2"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium text-[var(--text)]">
                            {env.label}
                          </span>
                          <span
                            className={`font-mono text-[10px] font-semibold ${
                              env.available ? 'text-[var(--green)]' : 'text-[var(--muted)]'
                            }`}
                          >
                            {env.status}
                          </span>
                        </div>
                        {env.reason && (
                          <div className="mt-0.5 text-[11px] text-[var(--muted)]">
                            {env.reason}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}

                <div className="border-t border-[var(--line)] pt-2.5">
                  <div className="mb-1.5 flex items-center justify-between">
                    <span className="font-semibold text-[var(--text)]">
                      Connected MCP Servers ({mcpServers.length})
                    </span>
                    <Link
                      href="/mcp-store"
                      className="text-[11px] text-[var(--text)] underline-offset-2 hover:underline"
                    >
                      Manage MCP
                    </Link>
                  </div>
                  {mcpServers.length === 0 ? (
                    <p className="text-[11px] text-[var(--muted)]">
                      No custom MCP servers connected yet.
                    </p>
                  ) : (
                    <ul className="space-y-1 text-[11px] text-[var(--muted)]">
                      {mcpServers.slice(0, 6).map((srv) => (
                        <li key={srv.id} className="flex items-center justify-between gap-2">
                          <span className="truncate font-medium text-[var(--text)]">
                            {srv.name}
                          </span>
                          <span className="font-mono text-[10px] shrink-0">
                            {srv.status ?? (srv.enabled ? 'enabled' : 'disabled')}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </section>
            )}
          </div>
        </div>
          </>
        )}
      </main>

      {/* Evidence Screenshot Lightbox */}
      {evidenceLightbox && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4"
          onClick={() => setEvidenceLightbox(null)}
        >
          <div
            className="max-h-[90vh] max-w-4xl overflow-auto rounded-lg border border-[var(--line)] bg-[var(--surface)] p-3 text-[var(--text)]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-2 flex items-center justify-between gap-4 font-mono text-xs text-[var(--muted)]">
              <span className="flex items-center gap-1.5">
                <CheckCircle2 className="h-3.5 w-3.5 text-[var(--green)]" />
                Evidence {evidenceLightbox.screenshotId} ·{' '}
                {formatTimeShort(evidenceLightbox.capturedAt)}
              </span>
              <button
                type="button"
                onClick={() => setEvidenceLightbox(null)}
                className="rounded border border-[var(--line)] px-2 py-1 text-[var(--text)] hover:bg-[var(--surface-3)]"
              >
                Close
              </button>
            </div>
            <img
              src={evidenceLightbox.src}
              alt={`Evidence ${evidenceLightbox.screenshotId}`}
              className="max-h-[75vh] w-auto rounded border border-[var(--line)]"
            />
          </div>
        </div>
      )}
    </div>
  );
}
