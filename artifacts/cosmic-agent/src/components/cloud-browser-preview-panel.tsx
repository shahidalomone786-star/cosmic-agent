import { type FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { AppIcon } from '../icons';
import { captureSessionFromResponse, withSessionInit } from '@/lib/session-token';

export interface CloudBrowserPendingApproval {
  approvalId: string;
  action?: string;
  actionType?: string;
  category: string;
  summary?: string;
  reason?: string;
  riskTier: string;
  targetDescription?: string;
  url?: string;
  actionDetails?: {
    recipient?: string;
    messagePreview?: string;
    targetAction?: string;
    summary?: string;
  };
}

export interface CloudBrowserHandoffCandidate {
  id?: string;
  label: string;
  detail?: string;
  url?: string;
}

export interface CloudBrowserPendingHandoff {
  handoffId?: string;
  reason: string;
  instruction?: string;
  message?: string;
  url: string;
  candidates?: CloudBrowserHandoffCandidate[];
}

export interface CloudBrowserPublicSession {
  id: string;
  projectId: string;
  autonomyTaskId?: string | null;
  erenSessionId?: string | null;
  status:
    | 'active'
    | 'paused'
    | 'waiting_for_user'
    | 'waiting_for_approval'
    | 'needs_reattach'
    | 'expired'
    | 'closed';
  viewport: { width: number; height: number };
  activeTabId?: string | null;
  lastUrl?: string | null;
  lastTitle?: string | null;
  lastScreenshotId?: string | null;
  recoveryCount?: number;
  hasEncryptedStorageState?: boolean;
  pendingApproval?: CloudBrowserPendingApproval | null;
  pendingHandoff?: CloudBrowserPendingHandoff | null;
  metadata?: Record<string, unknown> | null;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface CloudBrowserPublicTab {
  id: string;
  browserSessionId: string;
  tabIndex: number;
  title: string;
  url: string;
  active: boolean;
  createdAt: string;
}

export interface CloudBrowserPublicObservation {
  id?: string;
  observationId?: string;
  browserSessionId: string;
  tabId?: string | null;
  screenshotId?: string | null;
  url: string;
  title: string;
  viewportWidth?: number;
  viewportHeight?: number;
  network?: {
    consoleErrors?: string[];
    failedRequestCount?: number;
    httpErrorCount?: number;
  };
  networkSummary?: {
    failedRequestCount?: number;
    httpErrorCount?: number;
  };
  consoleErrors?: string[];
  createdAt?: string;
}

export interface CloudBrowserScreenshotPayload {
  screenshotId: string;
  browserSessionId: string;
  tabId: string;
  mimeType: string;
  base64Data: string;
  width: number;
  height: number;
  capturedAt: string;
}

export interface CloudBrowserTestInitialState {
  sessions?: CloudBrowserPublicSession[];
  activeSession?: CloudBrowserPublicSession | null;
  tabs?: CloudBrowserPublicTab[];
  observation?: CloudBrowserPublicObservation | null;
  screenshot?: CloudBrowserScreenshotPayload | null;
}

export interface CloudBrowserPreviewPanelProps {
  projectId?: string;
  autonomyTaskId?: string | null;
  browserSessionId?: string | null;
  onSelectSessionId?: (sessionId: string) => void;
  onDismiss?: () => void;
  compact?: boolean;
  testInitialState?: CloudBrowserTestInitialState;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export function formatBrowserSessionStatus(status: string): string {
  switch (status) {
    case 'active':
      return 'Active';
    case 'paused':
      return 'Paused';
    case 'waiting_for_user':
      return 'Human handoff';
    case 'waiting_for_approval':
      return 'Approval required';
    case 'needs_reattach':
      return 'Needs reattach';
    case 'expired':
      return 'Expired';
    case 'closed':
      return 'Closed';
    default:
      return status || 'Unknown';
  }
}

export function getBrowserSessionTone(status: string): 'live' | 'updating' | 'error' {
  if (status === 'active') return 'live';
  if (
    status === 'paused' ||
    status === 'waiting_for_user' ||
    status === 'waiting_for_approval' ||
    status === 'needs_reattach'
  ) {
    return 'updating';
  }
  return 'error';
}

export function CloudBrowserPreviewPanel({
  projectId = 'default',
  autonomyTaskId,
  browserSessionId,
  onSelectSessionId,
  onDismiss,
  compact = false,
  testInitialState,
}: CloudBrowserPreviewPanelProps) {
  const [sessions, setSessions] = useState<CloudBrowserPublicSession[]>(
    testInitialState?.sessions ?? [],
  );
  const [selectedId, setSelectedId] = useState<string>(
    browserSessionId ?? testInitialState?.activeSession?.id ?? testInitialState?.sessions?.[0]?.id ?? '',
  );
  const [activeSession, setActiveSession] = useState<CloudBrowserPublicSession | null>(
    testInitialState?.activeSession ?? null,
  );
  const [tabs, setTabs] = useState<CloudBrowserPublicTab[]>(testInitialState?.tabs ?? []);
  const [observation, setObservation] = useState<CloudBrowserPublicObservation | null>(
    testInitialState?.observation ?? null,
  );
  const [screenshot, setScreenshot] = useState<CloudBrowserScreenshotPayload | null>(
    testInitialState?.screenshot ?? null,
  );
  const [urlInput, setUrlInput] = useState<string>(
    testInitialState?.activeSession?.lastUrl ?? '',
  );
  const [handoffNote, setHandoffNote] = useState('');
  const [loading, setLoading] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [errorText, setErrorText] = useState('');

  useEffect(() => {
    if (browserSessionId && browserSessionId !== selectedId) {
      setSelectedId(browserSessionId);
    }
  }, [browserSessionId, selectedId]);

  const loadScreenshot = useCallback(
    async (sessionId: string, screenshotId?: string | null) => {
      if (!sessionId || testInitialState) return;
      try {
        const qs = screenshotId
          ? `?screenshotId=${encodeURIComponent(screenshotId)}`
          : '';
        const url = `/api/eren/browser/sessions/${encodeURIComponent(sessionId)}/screenshot${qs}`;
        const res = await fetch(url, withSessionInit());
        if (res.ok) {
          const payload = (await res.json()) as CloudBrowserScreenshotPayload;
          captureSessionFromResponse(url, res, payload);
          if (payload?.base64Data) {
            setScreenshot(payload);
          }
        } else {
          captureSessionFromResponse(url, res);
        }
      } catch {
        // non-fatal when observation hasn't captured a screenshot yet
      }
    },
    [testInitialState],
  );

  const loadSessionDetail = useCallback(
    async (sessionId: string) => {
      if (!sessionId || testInitialState) return;
      try {
        const url = `/api/eren/browser/sessions/${encodeURIComponent(sessionId)}`;
        const res = await fetch(url, withSessionInit());
        if (!res.ok) {
          captureSessionFromResponse(url, res);
          return;
        }
        const data = (await res.json()) as {
          session?: CloudBrowserPublicSession;
          tabs?: CloudBrowserPublicTab[];
          latestObservation?: CloudBrowserPublicObservation | null;
          observations?: CloudBrowserPublicObservation[];
        };
        captureSessionFromResponse(url, res, data);
        if (data.session) {
          setActiveSession(data.session);
          if (data.session.lastUrl) {
            setUrlInput(data.session.lastUrl);
          }
        }
        if (Array.isArray(data.tabs)) {
          setTabs(data.tabs);
        }
        const resolvedObs =
          data.latestObservation ??
          (Array.isArray(data.observations) ? data.observations[0] ?? null : null);
        if (resolvedObs !== undefined) {
          setObservation(resolvedObs);
        }
        void loadScreenshot(
          sessionId,
          resolvedObs?.screenshotId ?? data.session?.lastScreenshotId,
        );
      } catch (err) {
        setErrorText(err instanceof Error ? err.message : 'Failed to inspect Cloud Browser session.');
      }
    },
    [loadScreenshot, testInitialState],
  );

  const loadSessions = useCallback(async () => {
    if (testInitialState) return;
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (autonomyTaskId) {
        params.set('autonomyTaskId', autonomyTaskId);
      } else if (projectId) {
        params.set('projectId', projectId);
      }
      const query = params.toString() ? `?${params.toString()}` : '';
      const url = `/api/eren/browser/sessions${query}`;
      const res = await fetch(url, withSessionInit());
      if (!res.ok) {
        captureSessionFromResponse(url, res);
        return;
      }
      const data = (await res.json()) as { sessions?: CloudBrowserPublicSession[] };
      captureSessionFromResponse(url, res, data);
      const list = Array.isArray(data.sessions) ? data.sessions : [];
      setSessions(list);
      const preferred =
        (browserSessionId && list.find((s) => s.id === browserSessionId)?.id) ||
        (selectedId && list.find((s) => s.id === selectedId)?.id) ||
        list.find((s) => s.status !== 'closed' && s.status !== 'expired')?.id ||
        list[0]?.id ||
        '';
      if (preferred && preferred !== selectedId) {
        setSelectedId(preferred);
        onSelectSessionId?.(preferred);
      }
      if (preferred) {
        await loadSessionDetail(preferred);
      } else {
        setActiveSession(null);
        setTabs([]);
        setObservation(null);
        setScreenshot(null);
      }
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : 'Unable to load Cloud Browser sessions.');
    } finally {
      setLoading(false);
    }
  }, [autonomyTaskId, browserSessionId, loadSessionDetail, onSelectSessionId, projectId, selectedId, testInitialState]);

  useEffect(() => {
    void loadSessions();
  }, [projectId, autonomyTaskId, browserSessionId]);

  useEffect(() => {
    if (!selectedId || testInitialState) return undefined;
    void loadSessionDetail(selectedId);
    if (
      activeSession &&
      (activeSession.status === 'active' ||
        activeSession.status === 'waiting_for_approval' ||
        activeSession.status === 'waiting_for_user')
    ) {
      const timer = window.setInterval(() => {
        void loadSessionDetail(selectedId);
      }, 4000);
      return () => window.clearInterval(timer);
    }
    return undefined;
  }, [selectedId, activeSession?.status, loadSessionDetail, testInitialState]);

  const pendingApproval = useMemo<CloudBrowserPendingApproval | null>(() => {
    const direct = activeSession?.pendingApproval;
    if (direct?.approvalId) {
      return {
        ...direct,
        action: direct.action || direct.actionType || 'action',
        summary:
          direct.summary ||
          direct.reason ||
          (direct.targetDescription
            ? `Approval required for "${direct.targetDescription}"`
            : 'Explicit user approval required.'),
      };
    }
    const meta = asRecord(activeSession?.metadata);
    const raw = asRecord(meta?.pendingApproval);
    if (!raw || typeof raw.approvalId !== 'string') return null;
    const rawDetails = asRecord(raw.actionDetails);
    return {
      approvalId: raw.approvalId,
      action:
        typeof raw.action === 'string'
          ? raw.action
          : typeof raw.actionType === 'string'
            ? raw.actionType
            : 'action',
      category: typeof raw.category === 'string' ? raw.category : 'consequential',
      summary:
        typeof raw.summary === 'string'
          ? raw.summary
          : typeof raw.reason === 'string'
            ? raw.reason
            : 'Explicit user approval required.',
      riskTier: typeof raw.riskTier === 'string' ? raw.riskTier : 'high',
      targetDescription:
        typeof raw.targetDescription === 'string' ? raw.targetDescription : undefined,
      url: typeof raw.url === 'string' ? raw.url : undefined,
      ...(rawDetails
        ? {
            actionDetails: {
              recipient:
                typeof rawDetails.recipient === 'string' ? rawDetails.recipient : undefined,
              messagePreview:
                typeof rawDetails.messagePreview === 'string'
                  ? rawDetails.messagePreview
                  : undefined,
              targetAction:
                typeof rawDetails.targetAction === 'string'
                  ? rawDetails.targetAction
                  : undefined,
              summary:
                typeof rawDetails.summary === 'string' ? rawDetails.summary : undefined,
            },
          }
        : {}),
    };
  }, [activeSession?.pendingApproval, activeSession?.metadata]);

  const pendingHandoff = useMemo<CloudBrowserPendingHandoff | null>(() => {
    const normalizeCandidates = (rawCandidates: unknown): CloudBrowserHandoffCandidate[] | undefined => {
      if (!Array.isArray(rawCandidates)) return undefined;
      const items: CloudBrowserHandoffCandidate[] = [];
      for (const item of rawCandidates) {
        if (typeof item === 'string' && item.trim()) {
          items.push({ label: item.trim() });
        } else {
          const rec = asRecord(item);
          if (rec && typeof rec.label === 'string' && rec.label.trim()) {
            items.push({
              id: typeof rec.id === 'string' ? rec.id : undefined,
              label: rec.label.trim(),
              detail: typeof rec.detail === 'string' ? rec.detail : undefined,
              url: typeof rec.url === 'string' ? rec.url : undefined,
            });
          }
        }
      }
      return items.length > 0 ? items : undefined;
    };

    const direct = activeSession?.pendingHandoff;
    if (direct) {
      return {
        ...direct,
        instruction:
          direct.instruction ||
          direct.message ||
          'Complete the login, MFA, or CAPTCHA challenge, then resume Cloud Browser.',
        candidates: normalizeCandidates(direct.candidates),
      };
    }
    const meta = asRecord(activeSession?.metadata);
    const raw = asRecord(meta?.pendingHandoff);
    if (!raw) return null;
    return {
      reason: typeof raw.reason === 'string' ? raw.reason : 'manual_verification',
      instruction:
        typeof raw.instruction === 'string'
          ? raw.instruction
          : typeof raw.message === 'string'
            ? raw.message
            : 'Complete the login, MFA, or CAPTCHA challenge, then resume Cloud Browser.',
      url: typeof raw.url === 'string' ? raw.url : activeSession?.lastUrl || '',
      candidates: normalizeCandidates(raw.candidates),
    };
  }, [activeSession?.pendingHandoff, activeSession?.metadata, activeSession?.lastUrl]);

  const runAction = async (body: Record<string, unknown>) => {
    if (!selectedId || actionBusy) return;
    setActionBusy(true);
    setErrorText('');
    try {
      const url = `/api/eren/browser/sessions/${encodeURIComponent(selectedId)}/actions`;
      const res = await fetch(
        url,
        withSessionInit({
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
      );
      const data = (await res.json()) as {
        error?: string;
        session?: CloudBrowserPublicSession;
        tabs?: CloudBrowserPublicTab[];
        result?: { error?: string };
      };
      captureSessionFromResponse(url, res, data);
      if (!res.ok) {
        setErrorText(data.error || 'Cloud Browser action failed.');
        return;
      }
      if (data.result?.error) {
        setErrorText(data.result.error);
      }
      if (data.session) setActiveSession(data.session);
      if (Array.isArray(data.tabs)) setTabs(data.tabs);
      await loadSessionDetail(selectedId);
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : 'Cloud Browser action failed.');
    } finally {
      setActionBusy(false);
    }
  };

  const handleOpenNewSession = async (preset: 'desktop' | 'mobile' = 'desktop') => {
    if (actionBusy) return;
    setActionBusy(true);
    setErrorText('');
    try {
      const trimmedUrl = urlInput.trim();
      const url = '/api/eren/browser/sessions';
      const res = await fetch(
        url,
        withSessionInit({
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            projectId,
            ...(autonomyTaskId ? { autonomyTaskId } : {}),
            ...(trimmedUrl ? { url: trimmedUrl } : {}),
            viewportPreset: preset,
          }),
        }),
      );
      const data = (await res.json()) as {
        error?: string;
        session?: CloudBrowserPublicSession;
        tabs?: CloudBrowserPublicTab[];
        observation?: CloudBrowserPublicObservation;
      };
      captureSessionFromResponse(url, res, data);
      if (!res.ok || !data.session) {
        setErrorText(data.error || 'Could not start Cloud Browser session.');
        return;
      }
      setSelectedId(data.session.id);
      setActiveSession(data.session);
      if (Array.isArray(data.tabs)) setTabs(data.tabs);
      if (data.observation) setObservation(data.observation);
      onSelectSessionId?.(data.session.id);
      await loadSessions();
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : 'Could not start Cloud Browser session.');
    } finally {
      setActionBusy(false);
    }
  };

  const handleNavigate = (e: FormEvent) => {
    e.preventDefault();
    const clean = urlInput.trim();
    if (!clean) return;
    if (!selectedId) {
      void handleOpenNewSession('desktop');
      return;
    }
    void runAction({ action: 'navigate', url: clean });
  };

  const handleLifecycleControl = async (op: 'pause' | 'resume' | 'close') => {
    if (!selectedId || actionBusy) return;
    setActionBusy(true);
    setErrorText('');
    try {
      const endpoint =
        op === 'close'
          ? `/api/eren/browser/sessions/${encodeURIComponent(selectedId)}`
          : `/api/eren/browser/sessions/${encodeURIComponent(selectedId)}/${op}`;
      const res = await fetch(
        endpoint,
        withSessionInit({
          method: op === 'close' ? 'DELETE' : 'POST',
          headers: { 'Content-Type': 'application/json' },
        }),
      );
      const data = (await res.json()) as { error?: string; session?: CloudBrowserPublicSession };
      captureSessionFromResponse(endpoint, res, data);
      if (!res.ok) {
        setErrorText(data.error || `Failed to ${op} Cloud Browser session.`);
        return;
      }
      if (data.session) setActiveSession(data.session);
      await loadSessions();
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : `Failed to ${op} Cloud Browser session.`);
    } finally {
      setActionBusy(false);
    }
  };

  const handleApprovalDecision = async (approve: boolean) => {
    if (!selectedId || !pendingApproval || actionBusy) return;
    setActionBusy(true);
    setErrorText('');
    try {
      const url = `/api/eren/browser/sessions/${encodeURIComponent(selectedId)}/approve`;
      const res = await fetch(
        url,
        withSessionInit({
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ approvalId: pendingApproval.approvalId, approve }),
        }),
      );
      const data = (await res.json()) as { error?: string; session?: CloudBrowserPublicSession };
      captureSessionFromResponse(url, res, data);
      if (!res.ok) {
        setErrorText(data.error || 'Failed to record browser approval decision.');
        return;
      }
      if (data.session) setActiveSession(data.session);
      await loadSessionDetail(selectedId);
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : 'Approval request failed.');
    } finally {
      setActionBusy(false);
    }
  };

  const handleHandoffResume = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedId || actionBusy) return;
    setActionBusy(true);
    setErrorText('');
    try {
      const url = `/api/eren/browser/sessions/${encodeURIComponent(selectedId)}/handoff/resume`;
      const res = await fetch(
        url,
        withSessionInit({
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ note: handoffNote.trim() || undefined }),
        }),
      );
      const data = (await res.json()) as { error?: string; session?: CloudBrowserPublicSession };
      captureSessionFromResponse(url, res, data);
      if (!res.ok) {
        setErrorText(data.error || 'Failed to resume from human handoff.');
        return;
      }
      setHandoffNote('');
      if (data.session) setActiveSession(data.session);
      await loadSessionDetail(selectedId);
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : 'Handoff resume failed.');
    } finally {
      setActionBusy(false);
    }
  };

  const tone = activeSession ? getBrowserSessionTone(activeSession.status) : 'updating';
  const consoleErrCount =
    observation?.network?.consoleErrors?.length ??
    observation?.consoleErrors?.length ??
    0;
  const httpErrCount =
    observation?.network?.httpErrorCount ??
    observation?.networkSummary?.httpErrorCount ??
    0;

  return (
    <section
      className={`cloud-browser-panel ${compact ? 'is-compact' : ''}`}
      data-testid="cloud-browser-preview-panel"
    >
      <header className="cloud-browser-header">
        <div className="cloud-browser-heading">
          <AppIcon name="chrome.globe" size={14} />
          <strong>Cloud Browser</strong>
          {activeSession && (
            <span className={`cloud-browser-status is-${tone}`} data-testid="cb-session-status">
              {formatBrowserSessionStatus(activeSession.status)}
            </span>
          )}
        </div>
        <div className="cloud-browser-actions">
          {sessions.length > 0 && (
            <select
              className="cloud-browser-session-select"
              aria-label="Cloud Browser session"
              value={selectedId}
              onChange={(e) => {
                const next = e.target.value;
                setSelectedId(next);
                onSelectSessionId?.(next);
              }}
              data-testid="select-cb-session"
            >
              {sessions.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.lastTitle ? s.lastTitle.slice(0, 28) : s.lastUrl || s.id.slice(0, 12)} ({formatBrowserSessionStatus(s.status)})
                </option>
              ))}
            </select>
          )}
          <a
            href={selectedId ? `/eren/live/${encodeURIComponent(selectedId)}` : '/eren/live'}
            className="eren-live-tool-btn"
            title="Open Full Live Visual Cockpit"
            aria-label="Open Live Visual Cockpit"
            data-testid="link-cb-live-cockpit"
          >
            <AppIcon name="chrome.eye" size={13} />
          </a>
          <button
            type="button"
            className="eren-live-tool-btn"
            onClick={() => void (selectedId ? runAction({ action: 'observe' }) : loadSessions())}
            disabled={loading || actionBusy}
            title="Refresh observation & screenshot"
            aria-label="Refresh Cloud Browser"
            data-testid="button-cb-refresh"
          >
            <AppIcon name="chrome.refresh" size={13} />
          </button>
          {onDismiss && (
            <button
              type="button"
              className="eren-live-tool-btn"
              onClick={onDismiss}
              title="Close Cloud Browser preview"
              aria-label="Close Cloud Browser preview"
            >
              <AppIcon name="chrome.close" size={13} />
            </button>
          )}
        </div>
      </header>

      <form className="cloud-browser-url-bar" onSubmit={handleNavigate}>
        <input
          type="url"
          value={urlInput}
          onChange={(e) => setUrlInput(e.target.value)}
          placeholder="https://example.com"
          aria-label="Cloud Browser URL"
          data-testid="input-cb-url"
        />
        <button
          type="submit"
          className="cloud-browser-go-btn"
          disabled={actionBusy || !urlInput.trim()}
          data-testid="button-cb-go"
        >
          {selectedId ? 'Navigate' : 'Launch'}
        </button>
      </form>

      {tabs.length > 0 && (
        <div className="cloud-browser-tabs" role="tablist" aria-label="Browser tabs" data-testid="cb-tab-strip">
          {tabs.map((tab) => (
            <div
              key={tab.id}
              className={`cloud-browser-tab ${tab.active ? 'is-active' : ''}`}
            >
              <button
                type="button"
                role="tab"
                aria-selected={tab.active}
                className="cloud-browser-tab-btn"
                onClick={() => void runAction({ action: 'tab_switch', tabId: tab.id })}
                disabled={actionBusy}
                title={tab.url}
                data-testid={`button-cb-tab-${tab.tabIndex}`}
              >
                <span>{tab.title || tab.url || `Tab ${tab.tabIndex + 1}`}</span>
              </button>
              {tabs.length > 1 && (
                <button
                  type="button"
                  className="cloud-browser-tab-close"
                  aria-label={`Close tab ${tab.title || tab.tabIndex + 1}`}
                  onClick={() => void runAction({ action: 'tab_close', tabId: tab.id })}
                  disabled={actionBusy}
                >
                  <AppIcon name="chrome.close" size={11} />
                </button>
              )}
            </div>
          ))}
          <button
            type="button"
            className="cloud-browser-tab-add"
            onClick={() => void runAction({ action: 'tab_open' })}
            disabled={actionBusy || !selectedId}
            aria-label="Open new browser tab"
            data-testid="button-cb-new-tab"
          >
            +
          </button>
        </div>
      )}

      {errorText && (
        <div className="cloud-browser-error" role="alert" data-testid="cb-error-banner">
          {errorText}
        </div>
      )}

      {activeSession?.status === 'waiting_for_approval' && pendingApproval && (
        <div className="cloud-browser-gate is-approval" data-testid="cb-approval-gate">
          <strong>Consequential Action Approval ({pendingApproval.riskTier})</strong>
          <p>{pendingApproval.summary}</p>
          {pendingApproval.actionDetails?.recipient && (
            <p data-testid="cb-approval-recipient">
              Recipient: <strong>{pendingApproval.actionDetails.recipient}</strong>
            </p>
          )}
          {pendingApproval.actionDetails?.messagePreview && (
            <p data-testid="cb-approval-message-preview">
              Message: &ldquo;{pendingApproval.actionDetails.messagePreview}&rdquo;
            </p>
          )}
          <div className="cloud-browser-gate-actions">
            <button
              type="button"
              className="cloud-browser-btn-primary"
              disabled={actionBusy}
              onClick={() => void handleApprovalDecision(true)}
              data-testid="button-cb-approve"
            >
              Approve &amp; Execute
            </button>
            <button
              type="button"
              className="cloud-browser-btn-secondary"
              disabled={actionBusy}
              onClick={() => void handleApprovalDecision(false)}
              data-testid="button-cb-reject"
            >
              Reject
            </button>
          </div>
        </div>
      )}

      {activeSession?.status === 'waiting_for_user' && pendingHandoff && (
        <form className="cloud-browser-gate is-handoff" onSubmit={handleHandoffResume} data-testid="cb-handoff-gate">
          <strong>Human Handoff Required ({pendingHandoff.reason})</strong>
          <p>{pendingHandoff.instruction}</p>
          {pendingHandoff.candidates && pendingHandoff.candidates.length > 0 && (
            <div className="cloud-browser-gate-actions" data-testid="cb-handoff-candidates">
              {pendingHandoff.candidates.map((cand, idx) => (
                <button
                  key={`${cand.id || cand.label}-${idx}`}
                  type="button"
                  className="cloud-browser-btn-secondary"
                  disabled={actionBusy}
                  onClick={() => setHandoffNote(cand.label)}
                  data-testid={`button-cb-candidate-${idx}`}
                >
                  {cand.label}{cand.detail ? ` — ${cand.detail}` : ''}
                </button>
              ))}
            </div>
          )}
          <div className="cloud-browser-handoff-row">
            <input
              type="text"
              value={handoffNote}
              onChange={(e) => setHandoffNote(e.target.value)}
              placeholder={
                pendingHandoff.candidates?.length
                  ? 'Select a candidate or clarify which one…'
                  : 'Optional note once step is finished…'
              }
              data-testid="input-cb-handoff-note"
            />
            <button
              type="submit"
              className="cloud-browser-btn-primary"
              disabled={actionBusy}
              data-testid="button-cb-resume-handoff"
            >
              Complete &amp; Resume
            </button>
          </div>
        </form>
      )}

      {!activeSession ? (
        <div className="cloud-browser-empty" data-testid="cb-empty-state">
          <AppIcon name="chrome.globe" size={20} />
          <p>
            No persistent Cloud Browser session selected. Enter an HTTPS URL above or ask Eren to inspect a website.
          </p>
          <div className="cloud-browser-empty-actions">
            <button
              type="button"
              className="cloud-browser-btn-secondary"
              disabled={actionBusy}
              onClick={() => void handleOpenNewSession('desktop')}
              data-testid="button-cb-open-desktop"
            >
              Start Desktop Session
            </button>
            <button
              type="button"
              className="cloud-browser-btn-secondary"
              disabled={actionBusy}
              onClick={() => void handleOpenNewSession('mobile')}
              data-testid="button-cb-open-mobile"
            >
              Start Mobile (390px) Session
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className="cloud-browser-stage" data-testid="cb-screenshot-stage">
            {screenshot?.base64Data ? (
              <img
                src={`data:${screenshot.mimeType};base64,${screenshot.base64Data}`}
                alt={`Cloud Browser view of ${activeSession.lastTitle || activeSession.lastUrl || 'page'}`}
                className="cloud-browser-screenshot"
                data-testid="img-cb-screenshot"
              />
            ) : (
              <div className="cloud-browser-no-shot">
                <span>
                  {activeSession.status === 'needs_reattach'
                    ? 'Browser worker was suspended; click Resume / Reattach to restore encrypted session state.'
                    : 'No screenshot captured yet for this session.'}
                </span>
              </div>
            )}
          </div>

          <footer className="cloud-browser-footer">
            <div className="cloud-browser-telemetry">
              <span>{activeSession.viewport.width}×{activeSession.viewport.height}</span>
              {activeSession.hasEncryptedStorageState && <span>Encrypted state</span>}
              {observation && (
                <span>
                  Console err: {consoleErrCount} · HTTP err: {httpErrCount}
                </span>
              )}
            </div>
            <div className="cloud-browser-controls">
              {activeSession.status === 'active' && (
                <button
                  type="button"
                  className="cloud-browser-btn-secondary"
                  disabled={actionBusy}
                  onClick={() => void handleLifecycleControl('pause')}
                  data-testid="button-cb-pause"
                >
                  Pause
                </button>
              )}
              {(activeSession.status === 'paused' || activeSession.status === 'needs_reattach') && (
                <button
                  type="button"
                  className="cloud-browser-btn-primary"
                  disabled={actionBusy}
                  onClick={() => void handleLifecycleControl('resume')}
                  data-testid="button-cb-resume"
                >
                  {activeSession.status === 'needs_reattach' ? 'Reattach' : 'Resume'}
                </button>
              )}
              {activeSession.status !== 'closed' && activeSession.status !== 'expired' && (
                <button
                  type="button"
                  className="cloud-browser-btn-secondary"
                  disabled={actionBusy}
                  onClick={() => void handleLifecycleControl('close')}
                  data-testid="button-cb-close"
                >
                  Close
                </button>
              )}
            </div>
          </footer>
        </>
      )}
    </section>
  );
}
