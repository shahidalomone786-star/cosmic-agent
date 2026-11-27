import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  CheckCircle2,
  ClipboardCopy,
  CornerDownLeft,
  Download,
  Home,
  Layers,
  MousePointerClick,
  Pause,
  Play,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Square,
  Terminal,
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

export interface AndroidHostSummary {
  id: string;
  userId: string;
  hostName: string;
  platform: string;
  hostVersion: string;
  adbVersion?: string | null;
  adbPath?: string | null;
  status: 'connected' | 'disconnected' | 'degraded';
  lastHeartbeatAt: string | null;
  pairedAt: string;
  revokedAt?: string | null;
}

export interface AndroidDeviceSummary {
  id: string;
  hostId: string;
  serial: string;
  transport: 'usb' | 'tcp' | 'emulator' | 'unknown';
  model: string;
  manufacturer?: string | null;
  androidVersion?: string | null;
  sdkInt?: number | null;
  connectionState: 'online' | 'offline' | 'unauthorized' | 'disconnected' | 'busy';
  helperInstalled: boolean;
  helperEnabled: boolean;
  activeBackend: 'accessibility_helper' | 'uiautomator2_fallback' | 'adb_screencap_only' | 'unavailable';
  screenWidth: number;
  screenHeight: number;
  foregroundPackage?: string | null;
  foregroundActivity?: string | null;
  selectedForUser: boolean;
  lastObservationAt?: string | null;
}

export interface AndroidUiElementDto {
  index: number;
  text: string;
  contentDesc: string;
  resourceId: string;
  className: string;
  clickable: boolean;
  editable: boolean;
  scrollable: boolean;
  enabled: boolean;
  visible: boolean;
  normalizedBounds: [number, number, number, number];
  normalizedCenter: [number, number];
}

export interface AndroidObservationDto {
  observationId: string;
  deviceId: string;
  hostId: string;
  capturedAt: string;
  expiresAt: string;
  backend: string;
  screen: { width: number; height: number };
  foregroundPackage: string | null;
  foregroundActivity: string | null;
  elements: AndroidUiElementDto[];
  screenshotBase64: string;
  screenshotMimeType: string;
  verificationStatus: 'REAL' | 'FIXTURE' | 'NOT_VERIFIED';
}

export interface AndroidDiagnosticsReportDto {
  verdict: 'ready' | 'degraded' | 'blocked';
  hostId: string | null;
  deviceId: string | null;
  checkedAt: string;
  probes: Array<{
    id: string;
    label: string;
    status: 'pass' | 'warn' | 'fail';
    isBlocker: boolean;
    detail: string;
    remediation?: string;
  }>;
}

export interface AndroidTaskDto {
  id: string;
  title: string;
  goal: string;
  status: string;
  currentSubtask?: string | null;
  approvalState?: string | null;
  resultSummary?: string | null;
  error?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AndroidTaskEventDto {
  id: string;
  sequence: number;
  type: string;
  message: string;
  createdAt: string;
}

export interface AndroidApprovalDto {
  id: string;
  taskId?: string | null;
  actionName: string;
  riskTier: string;
  decision: 'pending' | 'approved' | 'rejected' | 'invalidated';
  paramsHash: string;
  paramsPreview?: Record<string, unknown>;
  createdAt: string;
}

function formatTimeShort(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function buildAndroidLiveWsUrl(deviceId: string): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const host = window.location.host;
  const token = getStoredSessionToken();
  const base = `${proto}//${host}/api/eren/android/devices/${encodeURIComponent(deviceId)}/live-stream`;
  return token ? `${base}?sessionToken=${encodeURIComponent(token)}` : base;
}

export interface AndroidLiveActionOverlay {
  action: string;
  ok?: boolean;
  verificationStatus?: 'REAL' | 'FIXTURE' | 'NOT_VERIFIED';
  resolvedNormalizedPoint?: [number, number];
  endNormalizedPoint?: [number, number];
  matchedElement?: {
    index: number;
    text?: string;
    resourceId?: string;
    normalizedBounds?: [number, number, number, number];
  };
  foregroundPackage?: string | null;
  foregroundActivity?: string | null;
  packageName?: string;
  key?: string;
  uiDiff?: {
    verifiedChanged: boolean;
    globalChangeRatio: number;
    roiChangeRatio?: number | null;
    reason: string;
  };
  createdAt: string;
}

export function AndroidDeviceCockpit({
  erenSessionId = '',
  activeEnvironment = '',
  verificationStatus,
  embedded = false,
}: {
  erenSessionId?: string;
  activeEnvironment?: string;
  verificationStatus?: 'REAL' | 'FIXTURE' | 'NOT_VERIFIED';
  embedded?: boolean;
}) {
  const [hosts, setHosts] = useState<AndroidHostSummary[]>([]);
  const [devices, setDevices] = useState<AndroidDeviceSummary[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState('');
  const [pairingInfo, setPairingInfo] = useState<{
    pairingCode: string;
    expiresAt: string;
  } | null>(null);

  const [observation, setObservation] = useState<AndroidObservationDto | null>(null);
  const [diagnostics, setDiagnostics] = useState<AndroidDiagnosticsReportDto | null>(null);
  const [tasks, setTasks] = useState<AndroidTaskDto[]>([]);
  const [selectedTaskId, setSelectedTaskId] = useState('');
  const [taskEvents, setTaskEvents] = useState<AndroidTaskEventDto[]>([]);
  const [liveActions, setLiveActions] = useState<AndroidLiveActionOverlay[]>([]);
  const [activeAction, setActiveAction] = useState<AndroidLiveActionOverlay | null>(null);
  const [approvals, setApprovals] = useState<AndroidApprovalDto[]>([]);

  const [wsConnected, setWsConnected] = useState(false);
  const [overlayVisible, setOverlayVisible] = useState(true);
  const [interactiveMode, setInteractiveMode] = useState(true);
  const [rightTab, setRightTab] = useState<'timeline' | 'diagnostics' | 'elements'>('timeline');

  const [goalInput, setGoalInput] = useState('');
  const [typeTextInput, setTypeTextInput] = useState('');
  const [launchPkgInput, setLaunchPkgInput] = useState('');
  const [injectInput, setInjectInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [noticeMsg, setNoticeMsg] = useState('');

  const wsRef = useRef<WebSocket | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);

  const apiFetchJson = useCallback(async <T,>(url: string, init?: RequestInit): Promise<T> => {
    const res = await fetch(url, withSessionInit(init));
    const body = (await res.json().catch(() => ({}))) as T & { error?: string };
    captureSessionFromResponse(url, res, body);
    if (!res.ok) {
      throw new Error(body?.error || `Request failed (${res.status})`);
    }
    return body;
  }, []);

  const selectedDevice = useMemo(
    () => devices.find((d) => d.id === selectedDeviceId) ?? null,
    [devices, selectedDeviceId],
  );

  const pendingApprovals = useMemo(
    () => approvals.filter((a) => a.decision === 'pending'),
    [approvals],
  );

  const selectedTask = useMemo(
    () => tasks.find((t) => t.id === selectedTaskId) ?? null,
    [tasks, selectedTaskId],
  );

  const loadInventoryAndTasks = useCallback(async () => {
    try {
      const [hostsRes, tasksRes, approvalsRes] = await Promise.all([
        apiFetchJson<{ hosts: AndroidHostSummary[]; devices: AndroidDeviceSummary[] }>(
          '/api/eren/android/hosts',
        ),
        apiFetchJson<{ tasks: AndroidTaskDto[] }>('/api/eren/android/tasks'),
        apiFetchJson<{ approvals: AndroidApprovalDto[] }>('/api/eren/android/approvals'),
      ]);
      const nextDevices = hostsRes.devices ?? [];
      setHosts(hostsRes.hosts ?? []);
      setDevices(nextDevices);
      setTasks(tasksRes.tasks ?? []);
      setApprovals(approvalsRes.approvals ?? []);

      if (!selectedDeviceId && nextDevices.length > 0) {
        const preferred =
          nextDevices.find((d) => d.selectedForUser) ??
          nextDevices.find((d) => d.connectionState === 'online') ??
          nextDevices[0];
        if (preferred) setSelectedDeviceId(preferred.id);
      }
      if (!selectedTaskId && tasksRes.tasks?.length) {
        setSelectedTaskId(tasksRes.tasks[0]!.id);
      }
    } catch {
      // ignore passive refresh failures when unauthenticated or loading
    }
  }, [apiFetchJson, selectedDeviceId, selectedTaskId]);

  const loadTaskEvidence = useCallback(
    async (taskId: string) => {
      if (!taskId) {
        setTaskEvents([]);
        return;
      }
      try {
        const res = await apiFetchJson<{
          task: AndroidTaskDto;
          events: AndroidTaskEventDto[];
          approvals: AndroidApprovalDto[];
        }>(`/api/eren/android/tasks/${encodeURIComponent(taskId)}`);
        setTaskEvents(res.events ?? []);
      } catch {
        // ignore missing task
      }
    },
    [apiFetchJson],
  );

  useEffect(() => {
    void loadInventoryAndTasks();
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void loadInventoryAndTasks();
      }
    }, 2500);
    return () => window.clearInterval(interval);
  }, [loadInventoryAndTasks]);

  useEffect(() => {
    if (!selectedTaskId) return;
    void loadTaskEvidence(selectedTaskId);
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void loadTaskEvidence(selectedTaskId);
      }
    }, 2500);
    return () => window.clearInterval(interval);
  }, [loadTaskEvidence, selectedTaskId]);

  // Connect WebSocket live stream + fetch latest cached observation when selectedDeviceId changes
  useEffect(() => {
    if (wsRef.current) {
      try {
        wsRef.current.close();
      } catch {
        // ignore
      }
      wsRef.current = null;
    }
    setWsConnected(false);

    if (!selectedDeviceId) {
      setObservation(null);
      return;
    }

    apiFetchJson<{ observation: AndroidObservationDto | null }>(
      `/api/eren/android/devices/${encodeURIComponent(selectedDeviceId)}/observation/latest`,
    )
      .then((res) => setObservation(res.observation ?? null))
      .catch(() => undefined);

    const ws = new WebSocket(buildAndroidLiveWsUrl(selectedDeviceId));
    wsRef.current = ws;

    ws.onopen = () => setWsConnected(true);
    ws.onclose = () => {
      if (wsRef.current === ws) setWsConnected(false);
    };
    ws.onerror = () => {
      if (wsRef.current === ws) setWsConnected(false);
    };
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as {
          type?: string;
          observationId?: string;
          deviceId?: string;
          capturedAt?: string;
          backend?: string;
          screen?: { width: number; height: number };
          foregroundPackage?: string | null;
          foregroundActivity?: string | null;
          elements?: AndroidUiElementDto[];
          screenshotBase64?: string;
          screenshotMimeType?: string;
          action?: string;
          ok?: boolean;
          verificationStatus?: 'REAL' | 'FIXTURE' | 'NOT_VERIFIED';
          resolvedNormalizedPoint?: [number, number];
          endNormalizedPoint?: [number, number];
          matchedElement?: AndroidLiveActionOverlay['matchedElement'];
          packageName?: string;
          key?: string;
          uiDiff?: AndroidLiveActionOverlay['uiDiff'];
          approvalId?: string;
          summary?: string;
          createdAt?: string;
        };
        if (msg.type === 'observation' && msg.screenshotBase64 && msg.observationId) {
          setObservation({
            observationId: msg.observationId,
            deviceId: msg.deviceId || selectedDeviceId,
            hostId: selectedDevice?.hostId || '',
            capturedAt: msg.capturedAt || new Date().toISOString(),
            expiresAt: new Date(Date.now() + 20_000).toISOString(),
            backend: msg.backend || 'accessibility_helper',
            screen: msg.screen || { width: 1080, height: 2400 },
            foregroundPackage: msg.foregroundPackage ?? null,
            foregroundActivity: msg.foregroundActivity ?? null,
            elements: Array.isArray(msg.elements) ? msg.elements : [],
            screenshotBase64: msg.screenshotBase64,
            screenshotMimeType: msg.screenshotMimeType || 'image/png',
            verificationStatus: 'REAL',
          });
        } else if (msg.type === 'action_result' && msg.action) {
          const entry: AndroidLiveActionOverlay = {
            action: msg.action,
            ok: msg.ok,
            verificationStatus: msg.verificationStatus ?? 'NOT_VERIFIED',
            resolvedNormalizedPoint: msg.resolvedNormalizedPoint,
            endNormalizedPoint: msg.endNormalizedPoint,
            matchedElement: msg.matchedElement,
            foregroundPackage: msg.foregroundPackage,
            foregroundActivity: msg.foregroundActivity,
            packageName: msg.packageName,
            key: msg.key,
            uiDiff: msg.uiDiff,
            createdAt: msg.createdAt || new Date().toISOString(),
          };
          setActiveAction(entry);
          setLiveActions((prev) => [entry, ...prev].slice(0, 30));
        } else if (msg.type === 'approval_required') {
          setNoticeMsg(
            msg.summary || `Approval required before Android action '${msg.action ?? ''}' (${msg.approvalId ?? ''}).`,
          );
          if (msg.action) {
            setActiveAction({
              action: `${msg.action} (approval pending)`,
              ok: false,
              verificationStatus: 'NOT_VERIFIED',
              resolvedNormalizedPoint: msg.resolvedNormalizedPoint,
              matchedElement: msg.matchedElement,
              createdAt: msg.createdAt || new Date().toISOString(),
            });
          }
          void loadInventoryAndTasks();
        }
      } catch {
        // ignore malformed frame
      }
    };

    return () => {
      try {
        ws.close();
      } catch {
        // ignore
      }
    };
  }, [apiFetchJson, loadInventoryAndTasks, selectedDevice?.hostId, selectedDeviceId]);

  const handleGeneratePairingCode = async () => {
    setBusy(true);
    setErrorMsg('');
    try {
      const code = await apiFetchJson<{ pairingCode: string; expiresAt: string }>(
        '/api/eren/android/hosts/pair',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ hostNameHint: 'Workstation ADB Host' }),
        },
      );
      setPairingInfo(code);
      setNoticeMsg('Generated short-lived Android Host pairing code (expires in 10 minutes).');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to create pairing code.');
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeHost = async (hostId: string) => {
    setBusy(true);
    setErrorMsg('');
    try {
      await apiFetchJson(`/api/eren/android/hosts/${encodeURIComponent(hostId)}`, {
        method: 'DELETE',
      });
      setNoticeMsg(`Revoked Android Host '${hostId}'.`);
      await loadInventoryAndTasks();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to revoke host.');
    } finally {
      setBusy(false);
    }
  };

  const handleSelectDevice = async (deviceId: string) => {
    setSelectedDeviceId(deviceId);
    if (!deviceId) return;
    try {
      await apiFetchJson(`/api/eren/android/devices/${encodeURIComponent(deviceId)}/select`, {
        method: 'POST',
      });
      await loadInventoryAndTasks();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to select device.');
    }
  };

  const handleDiagnose = async () => {
    if (!selectedDeviceId) return;
    setBusy(true);
    setErrorMsg('');
    try {
      const report = await apiFetchJson<AndroidDiagnosticsReportDto>(
        `/api/eren/android/devices/${encodeURIComponent(selectedDeviceId)}/diagnostics`,
      );
      setDiagnostics(report);
      setRightTab('diagnostics');
      setNoticeMsg(`Android diagnostics completed: verdict=${report.verdict}.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Diagnostics failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleInstallHelper = async () => {
    if (!selectedDeviceId) return;
    setBusy(true);
    setErrorMsg('');
    try {
      await apiFetchJson(
        `/api/eren/android/devices/${encodeURIComponent(selectedDeviceId)}/install-helper`,
        { method: 'POST' },
      );
      setNoticeMsg('Accessibility Helper APK installed/verified on Android device.');
      await loadInventoryAndTasks();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Helper installation failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleObserveNow = async () => {
    if (!selectedDeviceId) return;
    setBusy(true);
    setErrorMsg('');
    try {
      const res = await apiFetchJson<{ observation: AndroidObservationDto }>(
        `/api/eren/android/devices/${encodeURIComponent(selectedDeviceId)}/observe`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ taskId: selectedTaskId || null }),
        },
      );
      setObservation(res.observation);
      await loadInventoryAndTasks();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Observe failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleDeviceAction = async (payload: Record<string, unknown>) => {
    if (!selectedDeviceId) return;
    setBusy(true);
    setErrorMsg('');
    try {
      const res = await apiFetchJson<{
        ok: boolean;
        action: string;
        verificationStatus: 'REAL' | 'FIXTURE' | 'NOT_VERIFIED';
        resolvedNormalizedPoint?: [number, number];
        endNormalizedPoint?: [number, number];
        matchedElement?: AndroidLiveActionOverlay['matchedElement'];
        uiDiff?: AndroidLiveActionOverlay['uiDiff'];
        requiresApproval?: boolean;
        approvalId?: string;
        afterObservation?: AndroidObservationDto;
        error?: string;
      }>(`/api/eren/android/devices/${encodeURIComponent(selectedDeviceId)}/act`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          observationId: observation?.observationId,
          taskId: selectedTaskId || undefined,
          ...payload,
        }),
      });
      if (res.afterObservation) {
        setObservation(res.afterObservation);
      }
      const actionOverlay: AndroidLiveActionOverlay = {
        action: res.action,
        ok: res.ok,
        verificationStatus: res.verificationStatus,
        resolvedNormalizedPoint: res.resolvedNormalizedPoint,
        endNormalizedPoint: res.endNormalizedPoint,
        matchedElement: res.matchedElement,
        foregroundPackage: res.afterObservation?.foregroundPackage,
        foregroundActivity: res.afterObservation?.foregroundActivity,
        uiDiff: res.uiDiff,
        createdAt: new Date().toISOString(),
      };
      setActiveAction(actionOverlay);
      setLiveActions((prev) => [actionOverlay, ...prev].slice(0, 30));

      if (res.requiresApproval) {
        setNoticeMsg(
          `Sensitive Android action '${res.action}' paused for user approval (${res.approvalId}).`,
        );
      } else if (res.ok) {
        setNoticeMsg(`Executed '${res.action}' (${res.verificationStatus}).`);
      } else if (res.error) {
        setErrorMsg(res.error);
      }
      await loadInventoryAndTasks();
      if (selectedTaskId) await loadTaskEvidence(selectedTaskId);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Android action failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleSubmitTask = async (e: FormEvent) => {
    e.preventDefault();
    if (!goalInput.trim()) return;
    setBusy(true);
    setErrorMsg('');
    try {
      const created = await apiFetchJson<{
        task: AndroidTaskDto;
        observation?: AndroidObservationDto;
      }>('/api/eren/android/tasks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          goal: goalInput.trim(),
          deviceId: selectedDeviceId || undefined,
          erenSessionId: erenSessionId || undefined,
        }),
      });
      setGoalInput('');
      setSelectedTaskId(created.task.id);
      if (created.observation) setObservation(created.observation);
      setNoticeMsg(`Android task '${created.task.id}' started via Eren orchestration.`);
      await loadInventoryAndTasks();
      await loadTaskEvidence(created.task.id);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to start Android task.');
    } finally {
      setBusy(false);
    }
  };

  const handleControlTask = async (
    action: 'pause' | 'resume' | 'cancel' | 'inject_instruction',
    instruction?: string,
  ) => {
    if (!selectedTaskId) return;
    setBusy(true);
    setErrorMsg('');
    try {
      await apiFetchJson(
        `/api/eren/android/tasks/${encodeURIComponent(selectedTaskId)}/control`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action, instruction }),
        },
      );
      if (action === 'inject_instruction') setInjectInput('');
      setNoticeMsg(`Applied '${action}' to task ${selectedTaskId}.`);
      await loadInventoryAndTasks();
      await loadTaskEvidence(selectedTaskId);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Task control failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleDecideApproval = async (
    approval: AndroidApprovalDto,
    decision: 'approved' | 'rejected',
  ) => {
    setBusy(true);
    setErrorMsg('');
    try {
      await apiFetchJson(
        `/api/eren/android/approvals/${encodeURIComponent(approval.id)}/decide`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            decision,
            expectedParamsHash: approval.paramsHash,
            note: `Decided in Eren Live Cockpit (${decision})`,
          }),
        },
      );
      setNoticeMsg(`Approval ${approval.id} ${decision}.`);
      await loadInventoryAndTasks();
      if (selectedTaskId) await loadTaskEvidence(selectedTaskId);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to decide approval.');
    } finally {
      setBusy(false);
    }
  };

  const serverOrigin =
    typeof window !== 'undefined' ? window.location.origin : 'https://your-eren-server';

  return (
    <div data-testid="android-device-cockpit" className="space-y-3">
      {/* Host Pairing & Explicit Device Selector Strip */}
      <section className="rounded-lg border border-[var(--line)] bg-[var(--surface)] p-3 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Smartphone className="h-4 w-4 text-[var(--muted)]" />
            <span className="font-semibold text-[var(--text)]">
              Local Eren Android Device Host
            </span>
            <span aria-hidden="true" className="text-[var(--faint)]">·</span>
            <span className="font-mono text-[11px] text-[var(--muted)] tabular-nums">
              {hosts.filter((h) => h.status === 'connected').length} host(s) online ·{' '}
              {devices.filter((d) => d.connectionState === 'online' || d.connectionState === 'busy').length} device(s) ready
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <select
              aria-label="Select Android device"
              data-testid="select-android-device"
              value={selectedDeviceId}
              onChange={(e) => void handleSelectDevice(e.target.value)}
              className="min-h-[36px] max-w-[240px] rounded border border-[var(--line)] bg-[var(--surface-2)] px-2 font-mono text-[11px] text-[var(--text)]"
            >
              <option value="">Select Android device…</option>
              {devices.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.model} ({d.serial} · {d.transport} · {d.connectionState})
                </option>
              ))}
            </select>

            <button
              type="button"
              disabled={busy}
              data-testid="generate-android-pairing-btn"
              onClick={() => void handleGeneratePairingCode()}
              className="inline-flex min-h-[36px] items-center gap-1.5 rounded border border-[var(--line)] bg-[var(--text)] px-3 text-[11px] font-semibold text-[var(--bg)] hover:opacity-90 disabled:opacity-50 whitespace-nowrap"
            >
              <Plus className="h-3.5 w-3.5" /> Pair Local Host
            </button>

            <button
              type="button"
              disabled={!selectedDeviceId || busy}
              data-testid="diagnose-android-btn"
              onClick={() => void handleDiagnose()}
              className="inline-flex min-h-[36px] items-center gap-1 rounded border border-[var(--line)] bg-[var(--surface-2)] px-2.5 text-[11px] text-[var(--text)] hover:bg-[var(--surface-3)] disabled:opacity-40 whitespace-nowrap"
            >
              <Activity className="h-3.5 w-3.5" /> Diagnose
            </button>

            <button
              type="button"
              disabled={!selectedDeviceId || busy}
              data-testid="install-helper-btn"
              onClick={() => void handleInstallHelper()}
              className="inline-flex min-h-[36px] items-center gap-1 rounded border border-[var(--line)] bg-[var(--surface-2)] px-2.5 text-[11px] text-[var(--text)] hover:bg-[var(--surface-3)] disabled:opacity-40 whitespace-nowrap"
            >
              <Download className="h-3.5 w-3.5" /> Helper APK
            </button>
          </div>
        </div>

        {pairingInfo && (
          <div
            data-testid="android-pairing-instructions"
            className="mt-2.5 rounded border border-[var(--line)] bg-[var(--surface-2)] p-2.5 font-mono text-[11px]"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-[var(--text)]">
                <Terminal className="h-3.5 w-3.5 text-[var(--green)]" />
                <span>
                  Pairing Code: <strong className="select-all">{pairingInfo.pairingCode}</strong>
                </span>
                <span className="text-[var(--muted)]">
                  (expires {formatTimeShort(pairingInfo.expiresAt)})
                </span>
              </div>
              <button
                type="button"
                onClick={() => {
                  const cmd = `npx tsx packages/eren-android-host/src/cli.ts pair --server ${serverOrigin} --code ${pairingInfo.pairingCode}`;
                  void navigator.clipboard?.writeText(cmd);
                  setNoticeMsg('Copied pairing CLI command to clipboard.');
                }}
                className="inline-flex items-center gap-1 rounded border border-[var(--line)] bg-[var(--surface)] px-2 py-1 text-[10px] text-[var(--text)] hover:bg-[var(--surface-3)]"
              >
                <ClipboardCopy className="h-3 w-3" /> Copy Pair Command
              </button>
            </div>
            <pre className="mt-1.5 overflow-x-auto text-[10px] text-[var(--muted)]">
{`npx tsx packages/eren-android-host/src/cli.ts pair --server ${serverOrigin} --code ${pairingInfo.pairingCode}
npx tsx packages/eren-android-host/src/cli.ts connect --server ${serverOrigin}`}
            </pre>
          </div>
        )}

        {hosts.length > 0 && (
          <div className="mt-2 flex flex-wrap items-center gap-3 border-t border-[var(--line)] pt-2 font-mono text-[11px] text-[var(--muted)]">
            {hosts.map((h) => (
              <div key={h.id} className="flex items-center gap-1.5">
                {h.status === 'connected' ? (
                  <Wifi className="h-3 w-3 text-[var(--green)]" />
                ) : (
                  <WifiOff className="h-3 w-3 text-[var(--danger)]" />
                )}
                <span className="text-[var(--text)]">{h.hostName}</span>
                <span>({h.status} · {h.platform})</span>
                {!h.revokedAt && (
                  <button
                    type="button"
                    onClick={() => void handleRevokeHost(h.id)}
                    className="ml-1 inline-flex items-center gap-0.5 text-[10px] text-[var(--danger)] hover:underline"
                    title="Revoke paired host token"
                  >
                    <Trash2 className="h-2.5 w-2.5" /> Revoke
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      {errorMsg && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 rounded-lg border border-[var(--danger)] bg-[var(--surface)] px-3 py-2 text-xs text-[var(--danger)]"
        >
          <span>{errorMsg}</span>
          <button type="button" onClick={() => setErrorMsg('')} className="p-1">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {noticeMsg && (
        <div className="flex items-center justify-between gap-2 rounded-lg border border-[var(--green)] bg-[var(--surface)] px-3 py-2 text-xs text-[var(--green)]">
          <span>{noticeMsg}</span>
          <button type="button" onClick={() => setNoticeMsg('')} className="p-1">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Pending Parameter-Bound Sensitive Approvals */}
      {pendingApprovals.length > 0 && (
        <section
          data-testid="android-pending-approvals"
          className="space-y-2 rounded-lg border border-[var(--warning)] bg-[var(--surface)] p-3 text-xs"
        >
          <div className="flex items-center gap-2 font-semibold text-[var(--warning)]">
            <ShieldAlert className="h-4 w-4" />
            Parameter-Bound Android Action Approval Required
          </div>
          {pendingApprovals.map((appr) => (
            <div
              key={appr.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded border border-[var(--line)] bg-[var(--surface-2)] p-2"
            >
              <div className="min-w-0 flex-1">
                <div className="font-mono text-[11px] font-semibold text-[var(--text)]">
                  {appr.actionName} · {appr.riskTier}
                </div>
                <div className="truncate font-mono text-[10px] text-[var(--muted)]">
                  Hash: {appr.paramsHash.slice(0, 16)}…
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={busy}
                  data-testid={`approve-android-${appr.id}`}
                  onClick={() => void handleDecideApproval(appr, 'approved')}
                  className="min-h-[34px] rounded bg-emerald-600 px-3 font-semibold text-white hover:bg-emerald-500"
                >
                  Approve
                </button>
                <button
                  type="button"
                  disabled={busy}
                  data-testid={`reject-android-${appr.id}`}
                  onClick={() => void handleDecideApproval(appr, 'rejected')}
                  className="min-h-[34px] rounded border border-[var(--danger)] bg-[var(--surface)] px-3 font-semibold text-[var(--danger)] hover:bg-[var(--surface-3)]"
                >
                  Reject
                </button>
              </div>
            </div>
          ))}
        </section>
      )}

      {/* Split Live Screen + Controls/Timeline */}
      <div
        className={
          embedded
            ? 'grid grid-cols-1 gap-3'
            : 'grid grid-cols-1 gap-3 lg:grid-cols-[minmax(0,1.45fr)_minmax(340px,1fr)]'
        }
      >
        {/* LEFT: Live Android Viewport + Grounded Overlay */}
        <div className="min-w-0 space-y-2.5">
          <div className="rounded-lg border border-[var(--line)] bg-[var(--surface)] p-2.5">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] text-[var(--muted)]">
              <div className="flex flex-wrap items-center gap-2">
                <span className={wsConnected ? 'text-[var(--green)]' : 'text-[var(--muted)]'}>
                  {wsConnected ? 'WS Connected' : 'Snapshot Mode'}
                </span>
                <span aria-hidden="true" className="text-[var(--faint)]">·</span>
                <span className="tabular-nums">
                  {observation
                    ? `${observation.screen.width}x${observation.screen.height}`
                    : selectedDevice
                      ? `${selectedDevice.screenWidth}x${selectedDevice.screenHeight}`
                      : 'No device'}
                </span>
                {observation && (
                  <>
                    <span aria-hidden="true" className="text-[var(--faint)]">·</span>
                    <span>{observation.backend}</span>
                    {observation.foregroundPackage && (
                      <>
                        <span aria-hidden="true" className="text-[var(--faint)]">·</span>
                        <span className="max-w-[180px] truncate text-[var(--text)]">
                          {observation.foregroundPackage}
                        </span>
                      </>
                    )}
                    <span aria-hidden="true" className="text-[var(--faint)]">·</span>
                    <span className="tabular-nums">{observation.elements.length} nodes</span>
                    <span aria-hidden="true" className="text-[var(--faint)]">·</span>
                    <span className="text-[var(--green)]">{observation.verificationStatus}</span>
                  </>
                )}
              </div>

              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={!selectedDeviceId || busy}
                  data-testid="observe-android-btn"
                  onClick={() => void handleObserveNow()}
                  className="inline-flex items-center gap-1 rounded border border-[var(--line)] bg-[var(--surface-2)] px-2 py-1 text-[10px] text-[var(--text)] hover:bg-[var(--surface-3)]"
                >
                  <RefreshCw className="h-3 w-3" /> Observe
                </button>
                <button
                  type="button"
                  onClick={() => setOverlayVisible((v) => !v)}
                  className={`rounded border px-2 py-1 text-[10px] ${
                    overlayVisible
                      ? 'border-[var(--green)] bg-[var(--surface-2)] text-[var(--green)]'
                      : 'border-[var(--line)] text-[var(--muted)]'
                  }`}
                >
                  {overlayVisible ? 'Boxes ON' : 'Boxes OFF'}
                </button>
                <button
                  type="button"
                  onClick={() => setInteractiveMode((v) => !v)}
                  className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-[10px] ${
                    interactiveMode
                      ? 'border-[var(--accent)] bg-[var(--surface-3)] text-[var(--text)]'
                      : 'border-[var(--line)] text-[var(--muted)]'
                  }`}
                >
                  <MousePointerClick className="h-3 w-3" />
                  {interactiveMode ? 'Tap-to-Act' : 'Inspect'}
                </button>
              </div>
            </div>

            {/* Live Environment, Step & Action Verification Telemetry */}
            <div
              data-testid="android-live-execution-bar"
              className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded border border-[var(--line)] bg-[var(--surface-2)] px-2.5 py-1.5 font-mono text-[10px] text-[var(--muted)]"
            >
              <div className="flex flex-wrap items-center gap-2 min-w-0">
                <span className="font-semibold text-[var(--text)]">
                  {activeEnvironment || 'ANDROID_DEVICE_HOST'}
                </span>
                {selectedDevice && (
                  <>
                    <span aria-hidden="true" className="text-[var(--faint)]">·</span>
                    <span className="truncate">
                      {selectedDevice.model} ({selectedDevice.connectionState})
                    </span>
                  </>
                )}
                {(observation?.foregroundActivity || activeAction?.foregroundActivity) && (
                  <>
                    <span aria-hidden="true" className="text-[var(--faint)]">·</span>
                    <span className="max-w-[200px] truncate text-[var(--text)]">
                      {observation?.foregroundActivity || activeAction?.foregroundActivity}
                    </span>
                  </>
                )}
                {activeAction && (
                  <>
                    <span aria-hidden="true" className="text-[var(--faint)]">·</span>
                    <span data-testid="android-active-action-label" className="truncate text-amber-300">
                      {activeAction.action}
                      {activeAction.resolvedNormalizedPoint
                        ? ` (${activeAction.resolvedNormalizedPoint[0]},${activeAction.resolvedNormalizedPoint[1]})`
                        : ''}
                    </span>
                  </>
                )}
              </div>
              <span
                data-testid="android-verification-status"
                className={`font-semibold ${
                  (activeAction?.verificationStatus ?? verificationStatus ?? observation?.verificationStatus) === 'REAL'
                    ? 'text-[var(--green)]'
                    : 'text-[var(--warning)]'
                }`}
              >
                {activeAction?.verificationStatus ??
                  verificationStatus ??
                  observation?.verificationStatus ??
                  'NOT_VERIFIED'}
              </span>
            </div>

            <div className="relative mx-auto flex max-h-[64vh] w-full items-center justify-center overflow-hidden rounded border border-[var(--line)] bg-zinc-950">
              {observation?.screenshotBase64 ? (
                <div
                  ref={stageRef}
                  className="relative overflow-hidden"
                  style={{
                    aspectRatio: `${observation.screen.width} / ${observation.screen.height}`,
                    maxHeight: '62vh',
                    maxWidth: '100%',
                  }}
                >
                  <img
                    data-testid="android-screen-image"
                    src={`data:${observation.screenshotMimeType};base64,${observation.screenshotBase64}`}
                    alt={`Android screen ${selectedDevice?.model ?? ''}`}
                    className="block h-full w-full select-none object-contain"
                  />

                  <div
                    className={`absolute inset-0 ${interactiveMode ? 'cursor-crosshair' : 'pointer-events-none'}`}
                    onClick={(e) => {
                      if (!interactiveMode || !stageRef.current) return;
                      const rect = stageRef.current.getBoundingClientRect();
                      const nx = Math.round(((e.clientX - rect.left) / Math.max(1, rect.width)) * 1000);
                      const ny = Math.round(((e.clientY - rect.top) / Math.max(1, rect.height)) * 1000);
                      void handleDeviceAction({
                        action: 'click',
                        normalizedCoordinates: [nx, ny],
                      });
                    }}
                  >
                    {overlayVisible &&
                      observation.elements.slice(0, 60).map((el) => {
                        const [l, t, r, b] = el.normalizedBounds;
                        const w = Math.max(0.5, (r - l) / 10);
                        const h = Math.max(0.5, (b - t) / 10);
                        return (
                          <div
                            key={el.index}
                            title={`#${el.index} ${el.text || el.contentDesc || el.resourceId || el.className}`}
                            style={{
                              left: `${l / 10}%`,
                              top: `${t / 10}%`,
                              width: `${w}%`,
                              height: `${h}%`,
                            }}
                            className={`absolute border ${
                              el.clickable
                                ? 'border-emerald-400/75 bg-emerald-400/10'
                                : 'border-sky-400/40'
                            }`}
                          >
                            <span className="inline-block bg-zinc-950/85 px-1 font-mono text-[9px] leading-tight text-emerald-300 tabular-nums">
                              {el.index}
                            </span>
                          </div>
                        );
                      })}

                    {/* Matched target bounding box highlight for last Android action */}
                    {overlayVisible && activeAction?.matchedElement?.normalizedBounds && (() => {
                      const [l, t, r, b] = activeAction.matchedElement!.normalizedBounds!;
                      return (
                        <div
                          data-testid="android-target-bounding-box"
                          style={{
                            left: `${l / 10}%`,
                            top: `${t / 10}%`,
                            width: `${Math.max(1, (r - l) / 10)}%`,
                            height: `${Math.max(1, (b - t) / 10)}%`,
                          }}
                          className="pointer-events-none absolute border-2 border-amber-400 bg-amber-400/15"
                        >
                          <span className="inline-block bg-amber-500 px-1 font-mono text-[9px] font-bold text-zinc-950">
                            Target #{activeAction.matchedElement!.index}
                          </span>
                        </div>
                      );
                    })()}

                    {/* Swipe / scroll vector indicator */}
                    {overlayVisible &&
                      activeAction?.resolvedNormalizedPoint &&
                      activeAction?.endNormalizedPoint && (
                        <svg
                          data-testid="android-swipe-vector"
                          viewBox="0 0 1000 1000"
                          preserveAspectRatio="none"
                          className="pointer-events-none absolute inset-0 h-full w-full"
                        >
                          <defs>
                            <marker
                              id="android-swipe-arrowhead"
                              markerWidth="8"
                              markerHeight="8"
                              refX="5"
                              refY="4"
                              orient="auto"
                            >
                              <path d="M0,0 L8,4 L0,8 Z" fill="#f59e0b" />
                            </marker>
                          </defs>
                          <line
                            x1={activeAction.resolvedNormalizedPoint[0]}
                            y1={activeAction.resolvedNormalizedPoint[1]}
                            x2={activeAction.endNormalizedPoint[0]}
                            y2={activeAction.endNormalizedPoint[1]}
                            stroke="#f59e0b"
                            strokeWidth="8"
                            strokeDasharray="14 10"
                            markerEnd="url(#android-swipe-arrowhead)"
                          />
                        </svg>
                      )}

                    {/* Tap / long-press coordinate reticle */}
                    {overlayVisible &&
                      activeAction?.resolvedNormalizedPoint &&
                      !activeAction?.endNormalizedPoint && (
                        <div
                          data-testid="android-tap-reticle"
                          style={{
                            left: `${activeAction.resolvedNormalizedPoint[0] / 10}%`,
                            top: `${activeAction.resolvedNormalizedPoint[1] / 10}%`,
                          }}
                          className="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2"
                        >
                          <div className="h-6 w-6 rounded-full border-2 border-amber-400 bg-amber-400/20 shadow-[0_0_0_2px_rgba(0,0,0,0.65)]" />
                          <div className="mt-0.5 whitespace-nowrap rounded bg-zinc-950/90 px-1 font-mono text-[9px] text-amber-300 tabular-nums">
                            {activeAction.action} ({activeAction.resolvedNormalizedPoint[0]},
                            {activeAction.resolvedNormalizedPoint[1]})
                          </div>
                        </div>
                      )}
                  </div>
                </div>
              ) : (
                <div className="flex min-h-[280px] flex-col items-center justify-center gap-2 p-6 text-center text-xs text-zinc-500">
                  <Smartphone className="h-8 w-8 text-zinc-700" />
                  <span>
                    {!selectedDeviceId
                      ? 'Pair your workstation Eren Android Host above and attach an Android phone or emulator.'
                      : 'Click "Observe" to capture a live accessibility hierarchy and screen frame.'}
                  </span>
                </div>
              )}
            </div>

            {/* Hardware Nav + Text + Scroll Controls */}
            <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                disabled={!selectedDeviceId || busy}
                onClick={() => void handleDeviceAction({ action: 'back' })}
                className="inline-flex min-h-[34px] items-center gap-1 rounded border border-[var(--line)] bg-[var(--surface-2)] px-2.5 text-xs text-[var(--text)] hover:bg-[var(--surface-3)] disabled:opacity-40"
              >
                <ArrowLeft className="h-3.5 w-3.5" /> Back
              </button>
              <button
                type="button"
                disabled={!selectedDeviceId || busy}
                onClick={() => void handleDeviceAction({ action: 'home' })}
                className="inline-flex min-h-[34px] items-center gap-1 rounded border border-[var(--line)] bg-[var(--surface-2)] px-2.5 text-xs text-[var(--text)] hover:bg-[var(--surface-3)] disabled:opacity-40"
              >
                <Home className="h-3.5 w-3.5" /> Home
              </button>
              <button
                type="button"
                disabled={!selectedDeviceId || busy}
                onClick={() => void handleDeviceAction({ action: 'recents' })}
                className="inline-flex min-h-[34px] items-center gap-1 rounded border border-[var(--line)] bg-[var(--surface-2)] px-2.5 text-xs text-[var(--text)] hover:bg-[var(--surface-3)] disabled:opacity-40"
              >
                <Layers className="h-3.5 w-3.5" /> Recents
              </button>
              <button
                type="button"
                disabled={!selectedDeviceId || busy}
                data-testid="android-enter-btn"
                onClick={() => void handleDeviceAction({ action: 'keyboard_action', key: 'ENTER' })}
                className="inline-flex min-h-[34px] items-center gap-1 rounded border border-[var(--line)] bg-[var(--surface-2)] px-2.5 text-xs text-[var(--text)] hover:bg-[var(--surface-3)] disabled:opacity-40"
              >
                <CornerDownLeft className="h-3.5 w-3.5" /> Enter
              </button>
              <button
                type="button"
                disabled={!selectedDeviceId || busy}
                onClick={() => void handleDeviceAction({ action: 'scroll', direction: 'down' })}
                className="inline-flex min-h-[34px] items-center gap-1 rounded border border-[var(--line)] bg-[var(--surface-2)] px-2.5 text-xs text-[var(--text)] hover:bg-[var(--surface-3)] disabled:opacity-40"
              >
                <ArrowDown className="h-3.5 w-3.5" /> Scroll
              </button>
              <button
                type="button"
                disabled={!selectedDeviceId || busy}
                onClick={() => void handleDeviceAction({ action: 'scroll', direction: 'up' })}
                className="inline-flex min-h-[34px] items-center gap-1 rounded border border-[var(--line)] bg-[var(--surface-2)] px-2.5 text-xs text-[var(--text)] hover:bg-[var(--surface-3)] disabled:opacity-40"
              >
                <ArrowUp className="h-3.5 w-3.5" /> Scroll Up
              </button>
            </div>

            <div className="mt-2 grid grid-cols-1 gap-1.5 sm:grid-cols-2">
              <form
                className="flex gap-1.5"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!typeTextInput) return;
                  void handleDeviceAction({ action: 'type_text', text: typeTextInput });
                  setTypeTextInput('');
                }}
              >
                <input
                  type="text"
                  value={typeTextInput}
                  onChange={(e) => setTypeTextInput(e.target.value)}
                  placeholder="Type text into focused field…"
                  className="min-h-[34px] min-w-0 flex-1 rounded border border-[var(--line)] bg-[var(--surface-2)] px-2.5 text-xs text-[var(--text)]"
                />
                <button
                  type="submit"
                  disabled={!selectedDeviceId || busy}
                  className="min-h-[34px] rounded border border-[var(--line)] bg-[var(--surface-3)] px-2.5 text-xs text-[var(--text)] disabled:opacity-40"
                >
                  Type
                </button>
              </form>

              <form
                className="flex gap-1.5"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!launchPkgInput.trim()) return;
                  void handleDeviceAction({
                    action: 'app_launch',
                    packageName: launchPkgInput.trim(),
                  });
                  setLaunchPkgInput('');
                }}
              >
                <input
                  type="text"
                  value={launchPkgInput}
                  onChange={(e) => setLaunchPkgInput(e.target.value)}
                  placeholder="Launch app or package (e.g. Instagram or com.android.settings)"
                  className="min-h-[34px] min-w-0 flex-1 rounded border border-[var(--line)] bg-[var(--surface-2)] px-2.5 font-mono text-[11px] text-[var(--text)]"
                />
                <button
                  type="submit"
                  disabled={!selectedDeviceId || busy}
                  className="min-h-[34px] rounded border border-[var(--line)] bg-[var(--surface-3)] px-2.5 text-xs text-[var(--text)] disabled:opacity-40"
                >
                  Launch
                </button>
              </form>
            </div>
          </div>
        </div>

        {/* RIGHT: Task Orchestration + Controls + Diagnostics + Hierarchy */}
        <div className="min-w-0 space-y-3">
          <section className="rounded-lg border border-[var(--line)] bg-[var(--surface)] p-3 text-xs">
            <div className="mb-2 flex items-center justify-between gap-2">
              <span className="font-semibold text-[var(--text)]">
                Eren Android Task Execution
              </span>
              {selectedTask && (
                <span className="font-mono text-[11px] text-[var(--muted)]">
                  {selectedTask.status}
                </span>
              )}
            </div>

            <form onSubmit={handleSubmitTask} className="flex gap-1.5">
              <input
                type="text"
                value={goalInput}
                onChange={(e) => setGoalInput(e.target.value)}
                placeholder="Explicit Android device task (e.g. Open Settings Wi-Fi)…"
                data-testid="android-task-goal-input"
                className="min-h-[36px] min-w-0 flex-1 rounded border border-[var(--line)] bg-[var(--surface-2)] px-2.5 text-xs text-[var(--text)]"
              />
              <button
                type="submit"
                disabled={!selectedDeviceId || !goalInput.trim() || busy}
                data-testid="submit-android-task-btn"
                className="min-h-[36px] rounded border border-[var(--line)] bg-[var(--text)] px-3 text-xs font-semibold text-[var(--bg)] disabled:opacity-40 whitespace-nowrap"
              >
                Run
              </button>
            </form>

            {tasks.length > 0 && (
              <div className="mt-2.5 space-y-2">
                <select
                  aria-label="Select Android task"
                  value={selectedTaskId}
                  onChange={(e) => setSelectedTaskId(e.target.value)}
                  className="min-h-[34px] w-full rounded border border-[var(--line)] bg-[var(--surface-2)] px-2 font-mono text-[11px] text-[var(--text)]"
                >
                  {tasks.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.id} ({t.status}) · {t.title}
                    </option>
                  ))}
                </select>

                <div className="grid grid-cols-3 gap-1.5">
                  <button
                    type="button"
                    disabled={!selectedTaskId || busy}
                    onClick={() => void handleControlTask('pause')}
                    className="inline-flex min-h-[34px] items-center justify-center gap-1 rounded border border-[var(--line)] bg-[var(--surface-2)] text-xs text-[var(--text)] hover:bg-[var(--surface-3)]"
                  >
                    <Pause className="h-3 w-3" /> Pause
                  </button>
                  <button
                    type="button"
                    disabled={!selectedTaskId || busy}
                    onClick={() => void handleControlTask('resume')}
                    className="inline-flex min-h-[34px] items-center justify-center gap-1 rounded border border-[var(--line)] bg-[var(--surface-2)] text-xs text-[var(--text)] hover:bg-[var(--surface-3)]"
                  >
                    <Play className="h-3 w-3" /> Resume
                  </button>
                  <button
                    type="button"
                    disabled={!selectedTaskId || busy}
                    onClick={() => void handleControlTask('cancel')}
                    className="inline-flex min-h-[34px] items-center justify-center gap-1 rounded border border-[var(--danger)] bg-[var(--surface-2)] text-xs text-[var(--danger)] hover:bg-[var(--surface-3)]"
                  >
                    <Square className="h-3 w-3" /> Stop
                  </button>
                </div>

                <form
                  className="flex gap-1.5"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!injectInput.trim()) return;
                    void handleControlTask('inject_instruction', injectInput.trim());
                  }}
                >
                  <input
                    type="text"
                    value={injectInput}
                    onChange={(e) => setInjectInput(e.target.value)}
                    placeholder="Inject guidance into active task…"
                    className="min-h-[34px] min-w-0 flex-1 rounded border border-[var(--line)] bg-[var(--surface-2)] px-2.5 text-xs text-[var(--text)]"
                  />
                  <button
                    type="submit"
                    disabled={!selectedTaskId || !injectInput.trim() || busy}
                    className="min-h-[34px] rounded border border-[var(--line)] bg-[var(--surface-3)] px-2.5 text-xs text-[var(--text)] disabled:opacity-40"
                  >
                    Inject
                  </button>
                </form>
              </div>
            )}
          </section>

          <div className="grid grid-cols-3 gap-1 rounded-lg border border-[var(--line)] bg-[var(--surface)] p-1 text-xs">
            {(
              [
                { id: 'timeline', label: `Evidence (${taskEvents.length + liveActions.length})` },
                { id: 'diagnostics', label: 'Diagnostics' },
                { id: 'elements', label: `Nodes (${observation?.elements.length ?? 0})` },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setRightTab(tab.id)}
                className={`min-h-[34px] truncate rounded px-2 font-medium ${
                  rightTab === tab.id
                    ? 'bg-[var(--surface-3)] text-[var(--text)]'
                    : 'text-[var(--muted)] hover:text-[var(--text)]'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {rightTab === 'timeline' && (
            <section className="max-h-[360px] space-y-2 overflow-y-auto rounded-lg border border-[var(--line)] bg-[var(--surface)] p-2.5 text-xs">
              {liveActions.length > 0 && (
                <ol data-testid="android-live-action-feed" className="space-y-1.5">
                  {liveActions.map((act, idx) => (
                    <li
                      key={`${act.createdAt}-${idx}`}
                      className="rounded border border-[var(--line)] bg-[var(--surface-2)] p-2"
                    >
                      <div className="flex items-center justify-between font-mono text-[10px] text-[var(--muted)] tabular-nums">
                        <span className="font-semibold text-[var(--text)]">
                          {act.action}
                          {act.packageName ? ` (${act.packageName})` : act.key ? ` (${act.key})` : ''}
                        </span>
                        <span
                          className={
                            act.verificationStatus === 'REAL'
                              ? 'font-semibold text-[var(--green)]'
                              : 'font-semibold text-[var(--warning)]'
                          }
                        >
                          {act.verificationStatus ?? 'NOT_VERIFIED'}
                        </span>
                      </div>
                      <div className="mt-0.5 text-[11px] text-[var(--muted)]">
                        {act.resolvedNormalizedPoint
                          ? `Point (${act.resolvedNormalizedPoint[0]},${act.resolvedNormalizedPoint[1]})${
                              act.endNormalizedPoint
                                ? ` -> (${act.endNormalizedPoint[0]},${act.endNormalizedPoint[1]})`
                                : ''
                            }`
                          : act.foregroundPackage || 'Screen observed'}
                        {act.uiDiff ? ` · ${act.uiDiff.reason}` : ''}
                      </div>
                    </li>
                  ))}
                </ol>
              )}
              {taskEvents.length === 0 && liveActions.length === 0 ? (
                <p className="py-6 text-center text-[var(--muted)]">
                  No Android execution events recorded yet. Every Eren phone action and verification appears here live.
                </p>
              ) : (
                <ol className="space-y-1.5">
                  {[...taskEvents].reverse().map((ev) => (
                    <li
                      key={ev.id}
                      className="rounded border border-[var(--line)] bg-[var(--surface-2)] p-2"
                    >
                      <div className="flex items-center justify-between font-mono text-[10px] text-[var(--muted)] tabular-nums">
                        <span className="font-semibold text-[var(--text)]">
                          #{ev.sequence} {ev.type}
                        </span>
                        <span>{formatTimeShort(ev.createdAt)}</span>
                      </div>
                      <p className="mt-0.5 text-[11px] text-[var(--text)]">{ev.message}</p>
                    </li>
                  ))}
                </ol>
              )}
            </section>
          )}

          {rightTab === 'diagnostics' && (
            <section
              data-testid="android-diagnostics-panel"
              className="max-h-[360px] space-y-2 overflow-y-auto rounded-lg border border-[var(--line)] bg-[var(--surface)] p-2.5 text-xs"
            >
              {!diagnostics ? (
                <p className="py-6 text-center text-[var(--muted)]">
                  Click "Diagnose" above to inspect ADB, transport, RSA keys, and Helper status.
                </p>
              ) : (
                <>
                  <div className="flex items-center justify-between font-mono text-[11px]">
                    <span className="font-semibold text-[var(--text)]">
                      Verdict: {diagnostics.verdict.toUpperCase()}
                    </span>
                    <span className="text-[var(--muted)]">
                      {formatTimeShort(diagnostics.checkedAt)}
                    </span>
                  </div>
                  {diagnostics.probes.map((p) => (
                    <div
                      key={p.id}
                      className="rounded border border-[var(--line)] bg-[var(--surface-2)] p-2"
                    >
                      <div className="flex items-center justify-between">
                        <span className="font-medium text-[var(--text)]">{p.label}</span>
                        <span
                          className={`inline-flex items-center gap-1 font-mono text-[10px] font-semibold ${
                            p.status === 'pass'
                              ? 'text-[var(--green)]'
                              : p.status === 'warn'
                                ? 'text-[var(--warning)]'
                                : 'text-[var(--danger)]'
                          }`}
                        >
                          {p.status === 'pass' ? (
                            <ShieldCheck className="h-3 w-3" />
                          ) : p.status === 'warn' ? (
                            <AlertTriangle className="h-3 w-3" />
                          ) : (
                            <ShieldAlert className="h-3 w-3" />
                          )}
                          {p.status}
                        </span>
                      </div>
                      <p className="mt-0.5 text-[11px] text-[var(--muted)]">{p.detail}</p>
                      {p.remediation && (
                        <p className="mt-1 font-mono text-[10px] text-[var(--text)]">
                          Fix: {p.remediation}
                        </p>
                      )}
                    </div>
                  ))}
                </>
              )}
            </section>
          )}

          {rightTab === 'elements' && (
            <section className="max-h-[360px] overflow-y-auto rounded-lg border border-[var(--line)] bg-[var(--surface)] p-2.5 text-xs">
              {!observation || observation.elements.length === 0 ? (
                <p className="py-6 text-center text-[var(--muted)]">
                  No indexed UI nodes captured yet.
                </p>
              ) : (
                <ul className="space-y-1">
                  {observation.elements.slice(0, 60).map((el) => (
                    <li
                      key={el.index}
                      className="flex items-center justify-between gap-2 rounded border border-[var(--line)] bg-[var(--surface-2)] px-2 py-1.5"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-mono text-[11px] text-[var(--text)]">
                          [{el.index}] {el.text || el.contentDesc || el.resourceId || el.className}
                        </div>
                        <div className="truncate font-mono text-[10px] text-[var(--muted)]">
                          {el.className} · ({el.normalizedCenter[0]},{el.normalizedCenter[1]})
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={!selectedDeviceId || busy}
                        onClick={() =>
                          void handleDeviceAction({
                            action: 'click',
                            elementIndex: el.index,
                          })
                        }
                        className="shrink-0 rounded border border-[var(--line)] bg-[var(--surface)] px-2 py-1 text-[10px] text-[var(--text)] hover:bg-[var(--surface-3)]"
                      >
                        Tap
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
