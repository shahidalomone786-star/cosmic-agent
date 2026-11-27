import crypto from "node:crypto";
import type { IncomingMessage } from "node:http";
import type net from "node:net";
import type { Response as ExpressResponse } from "express";
import { WebSocketServer, WebSocket } from "ws";
import { getUserForSession, SESSION_COOKIE } from "../../lib/auth";
import { redactSecrets } from "../../lib/redact-secrets";
import { redactUrlSecrets, scrubUntrustedBrowserText } from "./browser-policy";
import {
  getSessionRowOwned,
  listTimelineEventsForSession,
  insertTimelineEventRow,
} from "./browser-session-storage";
import type {
  BrowserActionRequest,
  BrowserActionResult,
  BrowserActionType,
  BrowserObservationSnapshot,
  BrowserOverlayState,
  BrowserTimelineEvent,
  BrowserTimelineEventType,
  BrowserVerificationStatus,
  CanvasCompatibilityReport,
  CloudBrowserSessionRecord,
  CloudBrowserTabRecord,
  DomIntelligenceSnapshot,
  LiveStreamPerformanceMetrics,
} from "./browser-types";
import type { CloudBrowserSessionManager } from "./browser-session-manager";

const BURST_WINDOW_MS = 2_800;
const BURST_INTERVAL_MS = 180;
const IDLE_INTERVAL_MS = 1_100;
const MAX_WS_BACKPRESSURE_BYTES = 512 * 1024;
const INITIAL_JPEG_QUALITY = 74;
const MIN_JPEG_QUALITY = 42;
const MAX_JPEG_QUALITY = 78;

export const ANDROID_CAPABILITY_BOUNDARY_AUDIT = {
  phase: "6D",
  architecture: {
    executionEnvironment: "Playwright / Chromium Cloud Browser (server-side)",
    observationAndControlInterfaces: [
      "Cosmic Agent Website (/eren/live & workspace drawers)",
      "Installable Android Chrome PWA (/mobile-autonomy & /eren/live)",
    ],
    pwaCapabilityBoundary:
      "An ordinary website or installable Android Chrome PWA executes inside Chrome's web sandbox. It CANNOT capture screenshots of third-party installed native Android apps, inspect their view hierarchies, or inject synthetic taps/keystrokes into other apps.",
    pwaSuspensionRule:
      "When Android suspends the Chrome PWA tab/app, background JavaScript execution stops. Reconnection on visibilitychange/pageshow/online re-hydrates state cleanly from the server.",
  },
  futureNativeAndroidRequirements: {
    implementedInThisPhase: false,
    mediaProjection: {
      api: "android.media.projection.MediaProjection + VirtualDisplay + ImageReader",
      requirements: [
        "Explicit system media-projection consent prompt per session by the user",
        "Android Foreground Service with foregroundServiceType=\"mediaProjection\" and persistent notification",
        "Android 14+ single-app vs entire-screen consent re-prompt behavior",
      ],
    },
    accessibilityService: {
      api: "android.accessibilityservice.AccessibilityService",
      requirements: [
        "Explicit user enablement in Android Settings -> Accessibility",
        "canRetrieveWindowContent=true for UI node inspection; canPerformGestures=true for dispatchGesture()",
        "Strict Google Play AccessibilityService policy compliance declaration and justification",
      ],
    },
    inputInjectionAndAutomation: {
      api: "AccessibilityService.dispatchGesture / UiAutomation (shell/instrumentation only)",
      requirements: [
        "Standard third-party apps without root/ADB cannot use generic Instrumentation/injectInputEvent outside AccessibilityService",
        "Banking/DRM windows marked FLAG_SECURE cannot be captured via MediaProjection (black frames)",
      ],
    },
  },
} as const;

export function assessCanvasCompatibility(
  dom?: DomIntelligenceSnapshot | null,
): CanvasCompatibilityReport {
  const canvases = dom?.canvases ?? [];
  const visibleCanvases = canvases.filter((c) => c.visible);
  const hasCanvas = visibleCanvases.length > 0;

  if (!hasCanvas) {
    return {
      hasCanvas: false,
      canvasCount: canvases.length,
      canvases,
      mode: "standard_dom_and_visual",
      supportedInteractions: [
        "DOM semantic locators + accessibility grounding",
        "Coordinate click / double-click / right-click / drag / scroll / keyboard",
        "Navigation (back/forward/refresh) & multi-tab management",
      ],
      limitations: [],
    };
  }

  return {
    hasCanvas: true,
    canvasCount: visibleCanvases.length,
    canvases: visibleCanvases,
    mode: "canvas_visual_grounding",
    supportedInteractions: [
      "Screenshot-based visual state inspection",
      "Coordinate-grounded click / double-click / right-click / mouse_move / mouse_drag inside canvas bounds",
      "Keyboard input (press / type / shortcuts)",
      "Visual buffer comparison to verify canvas frame transitions",
    ],
    limitations: [
      "High-frequency real-time arcade/action games (>10 Hz reaction loops) exceed screenshot round-trip latency.",
      "WebGL/Canvas internals have no DOM tree; targets depend on fresh screenshot coordinates and visual change verification.",
      "Anti-cheat, CAPTCHA, DRM, or protected login gates are never bypassed and require human handoff.",
    ],
  };
}

interface WsClientEntry {
  ws: WebSocket;
  userId: string;
  visible: boolean;
  connectedAtMs: number;
}

interface SseClientEntry {
  res: ExpressResponse;
  userId: string;
}

interface CachedFrame {
  frameSeq: number;
  mimeType: "image/jpeg";
  base64Data: string;
  byteLength: number;
  width: number;
  height: number;
  capturedAt: string;
  sha256: string;
  jpegQuality: number;
  captureLatencyMs: number;
}

interface SessionStreamState {
  sessionId: string;
  userId: string;
  wsClients: Set<WsClientEntry>;
  sseClients: Set<SseClientEntry>;
  frameSeq: number;
  droppedFrames: number;
  jpegQuality: number;
  lastFrame: CachedFrame | null;
  overlayState: BrowserOverlayState;
  timelineSeq: number;
  timelineSeqInitialized: boolean;
  lastActionCompletedAtMs: number;
  burstUntilMs: number;
  loopTimer: NodeJS.Timeout | null;
  captureInFlight: boolean;
  captureLatencySamplesMs: number[];
  bytesWindow: Array<{ ts: number; bytes: number }>;
  framesWindow: number[];
  totalBytesSent: number;
  lastActionToFrameLatencyMs: number | null;
  lastCpuUsage: NodeJS.CpuUsage;
  liveObservationEnabled: boolean;
  activeActions: number;
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  if (!cookieHeader) return {};
  const result: Record<string, string> = {};
  for (const pair of cookieHeader.split(";")) {
    const idx = pair.indexOf("=");
    if (idx > 0) {
      const k = pair.slice(0, idx).trim();
      const v = pair.slice(idx + 1).trim();
      try {
        result[k] = decodeURIComponent(v);
      } catch {
        result[k] = v;
      }
    }
  }
  return result;
}

export function mapActionToTimelineEventType(
  action: BrowserActionType,
): BrowserTimelineEventType {
  switch (action) {
    case "mouse_move":
    case "hover":
      return "mouse_moved";
    case "click":
      return "element_clicked";
    case "double_click":
      return "double_clicked";
    case "right_click":
      return "right_clicked";
    case "mouse_drag":
      return "drag_performed";
    case "type":
    case "fill":
    case "fill_form":
    case "select":
    case "press":
    case "keyboard_shortcut":
      return "text_typed";
    case "scroll":
      return "page_scrolled";
    case "go_back":
      return "back_navigation";
    case "go_forward":
      return "forward_navigation";
    case "refresh":
      return "refresh";
    case "tab_open":
      return "tab_opened";
    case "tab_switch":
      return "tab_switched";
    case "tab_close":
      return "tab_closed";
    case "navigate":
      return "page_loading";
    case "observe":
    case "screenshot":
      return "screenshot_captured";
    case "pause":
      return "task_paused";
    case "resume":
      return "task_resumed";
    case "close":
      return "task_stopped";
    default:
      return "action_verified";
  }
}

export class CloudBrowserLiveStreamHub {
  private readonly manager: CloudBrowserSessionManager;
  private readonly sessions = new Map<string, SessionStreamState>();

  constructor(manager: CloudBrowserSessionManager) {
    this.manager = manager;
  }

  private getOrCreateState(userId: string, sessionId: string): SessionStreamState {
    const existing = this.sessions.get(sessionId);
    if (existing) {
      return existing;
    }
    const nowIso = new Date().toISOString();
    const state: SessionStreamState = {
      sessionId,
      userId,
      wsClients: new Set(),
      sseClients: new Set(),
      frameSeq: 0,
      droppedFrames: 0,
      jpegQuality: INITIAL_JPEG_QUALITY,
      lastFrame: null,
      overlayState: {
        viewport: { width: 1280, height: 800 },
        activeTabId: "",
        updatedAt: nowIso,
      },
      timelineSeq: 0,
      timelineSeqInitialized: false,
      lastActionCompletedAtMs: 0,
      burstUntilMs: 0,
      loopTimer: null,
      captureInFlight: false,
      captureLatencySamplesMs: [],
      bytesWindow: [],
      framesWindow: [],
      totalBytesSent: 0,
      lastActionToFrameLatencyMs: null,
      lastCpuUsage: process.cpuUsage(),
      liveObservationEnabled: true,
      activeActions: 0,
    };
    this.sessions.set(sessionId, state);
    return state;
  }

  private async ensureTimelineSequenceInitialized(
    state: SessionStreamState,
  ): Promise<void> {
    if (state.timelineSeqInitialized) return;
    const rows = await listTimelineEventsForSession(
      state.userId,
      state.sessionId,
      300,
    ).catch((): BrowserTimelineEvent[] => []);
    const maxSeq = rows.reduce((m, r) => Math.max(m, r.sequence), 0);
    state.timelineSeq = Math.max(state.timelineSeq, maxSeq);
    state.timelineSeqInitialized = true;
  }

  private mergeOverlayState(
    state: SessionStreamState,
    patch?: Partial<BrowserOverlayState>,
  ): BrowserOverlayState {
    const next: BrowserOverlayState = {
      ...state.overlayState,
      ...(patch ?? {}),
      viewport: patch?.viewport ?? state.overlayState.viewport,
      activeTabId: patch?.activeTabId ?? state.overlayState.activeTabId,
      updatedAt: new Date().toISOString(),
    };
    state.overlayState = next;
    return next;
  }

  getOverlayState(userId: string, sessionId: string): BrowserOverlayState | null {
    const st = this.sessions.get(sessionId);
    if (!st || st.userId !== userId) return null;
    return st.overlayState;
  }

  getPerformanceMetrics(
    userId: string,
    sessionId: string,
    liveObservationEnabled = true,
  ): LiveStreamPerformanceMetrics {
    const st = this.sessions.get(sessionId);
    const now = Date.now();
    const mem = process.memoryUsage();
    const cpu = process.cpuUsage();

    if (!st || st.userId !== userId) {
      return {
        transport: "disconnected",
        frameSeq: 0,
        droppedFrames: 0,
        fps: 0,
        jpegQuality: INITIAL_JPEG_QUALITY,
        captureLatencyMs: 0,
        avgCaptureLatencyMs: 0,
        actionToFrameLatencyMs: null,
        lastFrameBytes: 0,
        totalBytesSent: 0,
        bandwidthBps: 0,
        processRssBytes: mem.rss,
        cpuUserMs: Math.round(cpu.user / 1000),
        liveObservationEnabled,
        subscriberCount: 0,
        visibleSubscriberCount: 0,
        lastFrameAt: null,
      };
    }

    st.bytesWindow = st.bytesWindow.filter((b) => now - b.ts <= 5_000);
    st.framesWindow = st.framesWindow.filter((ts) => now - ts <= 5_000);
    const recentBytes = st.bytesWindow.reduce((sum, b) => sum + b.bytes, 0);
    const bandwidthBps = Math.round((recentBytes * 8) / 5);
    const fps = Number((st.framesWindow.length / 5).toFixed(2));
    const samples = st.captureLatencySamplesMs;
    const avgCaptureLatencyMs =
      samples.length > 0
        ? Math.round(samples.reduce((a, b) => a + b, 0) / samples.length)
        : 0;
    const visibleSubscriberCount = Array.from(st.wsClients).filter(
      (c) => c.visible,
    ).length;

    const transport =
      st.wsClients.size > 0
        ? "websocket_adaptive_jpeg"
        : st.sseClients.size > 0
          ? "sse_fallback"
          : "disconnected";

    return {
      transport,
      frameSeq: st.frameSeq,
      droppedFrames: st.droppedFrames,
      fps,
      jpegQuality: st.jpegQuality,
      captureLatencyMs: st.lastFrame?.captureLatencyMs ?? 0,
      avgCaptureLatencyMs,
      actionToFrameLatencyMs: st.lastActionToFrameLatencyMs,
      lastFrameBytes: st.lastFrame?.byteLength ?? 0,
      totalBytesSent: st.totalBytesSent,
      bandwidthBps,
      processRssBytes: mem.rss,
      cpuUserMs: Math.round(cpu.user / 1000),
      liveObservationEnabled,
      subscriberCount: st.wsClients.size + st.sseClients.size,
      visibleSubscriberCount,
      lastFrameAt: st.lastFrame?.capturedAt ?? null,
    };
  }

  beginAction(userId: string, sessionId: string): void {
    const st = this.getOrCreateState(userId, sessionId);
    st.activeActions += 1;
    if (st.loopTimer) {
      clearTimeout(st.loopTimer);
      st.loopTimer = null;
    }
  }

  endAction(userId: string, sessionId: string): void {
    const st = this.getOrCreateState(userId, sessionId);
    st.activeActions = Math.max(0, st.activeActions - 1);
    if (
      st.activeActions === 0 &&
      st.liveObservationEnabled &&
      st.wsClients.size > 0
    ) {
      this.scheduleNextCapture(st, 60);
    }
  }

  noteActivity(userId: string, sessionId: string, actionCompleted = true): void {
    const st = this.getOrCreateState(userId, sessionId);
    const now = Date.now();
    st.burstUntilMs = now + BURST_WINDOW_MS;
    if (actionCompleted) {
      st.lastActionCompletedAtMs = now;
    }
    if (st.wsClients.size > 0 && st.activeActions === 0 && st.liveObservationEnabled) {
      this.scheduleNextCapture(st, 45);
    }
  }

  async emitTimelineEvent(input: {
    userId: string;
    browserSessionId: string;
    taskId?: string | null;
    tabId?: string | null;
    eventType: BrowserTimelineEventType;
    target: string;
    result: string;
    verificationStatus: BrowserVerificationStatus;
    screenshotId?: string | null;
    durationMs?: number | null;
    overlay?: Partial<BrowserOverlayState>;
    metadata?: Record<string, unknown>;
  }): Promise<BrowserTimelineEvent> {
    const st = this.getOrCreateState(input.userId, input.browserSessionId);
    await this.ensureTimelineSequenceInitialized(st);
    st.timelineSeq += 1;
    const sequence = st.timelineSeq;

    const row = await getSessionRowOwned(input.userId, input.browserSessionId).catch(
      () => null,
    );
    const effectiveScreenshotId =
      row && row.liveObservationEnabled === false
        ? null
        : (input.screenshotId ?? null);

    if (input.overlay) {
      this.mergeOverlayState(st, {
        ...input.overlay,
        ...(input.tabId ? { activeTabId: input.tabId } : {}),
      });
    } else if (input.tabId) {
      this.mergeOverlayState(st, { activeTabId: input.tabId });
    }

    const event = await insertTimelineEventRow({
      browserSessionId: input.browserSessionId,
      taskId: input.taskId ?? row?.autonomyTaskId ?? null,
      tabId: input.tabId ?? null,
      userId: input.userId,
      sequence,
      eventType: input.eventType,
      target: input.target,
      result: input.result,
      verificationStatus: input.verificationStatus,
      screenshotId: effectiveScreenshotId,
      durationMs: input.durationMs ?? null,
      overlay: input.overlay,
      metadata: input.metadata,
    });

    this.broadcastMessage(st, {
      type: "timeline_event",
      event,
      overlay: st.overlayState,
    });

    this.noteActivity(input.userId, input.browserSessionId, true);
    return event;
  }

  broadcastSessionUpdate(
    userId: string,
    sessionId: string,
    payload: {
      session: CloudBrowserSessionRecord;
      tabs?: CloudBrowserTabRecord[];
      observation?: BrowserObservationSnapshot | null;
    },
  ): void {
    const st = this.getOrCreateState(userId, sessionId);
    st.liveObservationEnabled = payload.session.liveObservationEnabled !== false;
    if (!payload.session.liveObservationEnabled) {
      if (st.loopTimer) {
        clearTimeout(st.loopTimer);
        st.loopTimer = null;
      }
      st.lastFrame = null;
    }
    this.mergeOverlayState(st, {
      viewport: payload.session.viewport,
      activeTabId: payload.session.activeTabId ?? st.overlayState.activeTabId,
      ...(payload.observation?.dom?.activeInputElement !== undefined
        ? { activeInputElement: payload.observation.dom.activeInputElement }
        : {}),
    });

    this.broadcastMessage(st, {
      type: "session_status",
      session: payload.session,
      ...(payload.tabs ? { tabs: payload.tabs } : {}),
      overlay: st.overlayState,
      ...(payload.observation
        ? {
            canvasCompatibility: assessCanvasCompatibility(
              payload.observation.dom,
            ),
            observationSummary: {
              observationId: payload.observation.observationId,
              url: redactUrlSecrets(payload.observation.url),
              title: scrubUntrustedBrowserText(payload.observation.title, 200),
              capturedAt: payload.observation.capturedAt,
              screenshotId: payload.session.liveObservationEnabled
                ? payload.observation.screenshotId
                : null,
              viewport: payload.observation.viewport,
              scroll: payload.observation.scroll,
              activeInputElement:
                payload.observation.dom.activeInputElement ?? null,
            },
          }
        : {}),
    });
  }

  onPrivacyUpdated(
    userId: string,
    sessionId: string,
    liveObservationEnabled: boolean,
    screenshotRetentionMs: number,
  ): void {
    const st = this.getOrCreateState(userId, sessionId);
    st.liveObservationEnabled = liveObservationEnabled;
    if (!liveObservationEnabled) {
      if (st.loopTimer) {
        clearTimeout(st.loopTimer);
        st.loopTimer = null;
      }
      st.lastFrame = null;
    }
    this.broadcastMessage(st, {
      type: "privacy_state",
      liveObservationEnabled,
      screenshotRetentionMs,
    });
    if (liveObservationEnabled && st.wsClients.size > 0) {
      void this.captureAndBroadcastFrame(st, true);
    }
  }

  onEvidenceDeleted(userId: string, sessionId: string, deletedCount: number): void {
    const st = this.getOrCreateState(userId, sessionId);
    st.lastFrame = null;
    this.broadcastMessage(st, {
      type: "evidence_deleted",
      deletedCount,
      timestamp: new Date().toISOString(),
    });
  }

  onSessionClosed(userId: string, sessionId: string): void {
    const st = this.sessions.get(sessionId);
    if (!st || st.userId !== userId) return;
    if (st.loopTimer) {
      clearTimeout(st.loopTimer);
      st.loopTimer = null;
    }
    st.lastFrame = null;
    this.broadcastMessage(st, {
      type: "session_closed",
      browserSessionId: sessionId,
      timestamp: new Date().toISOString(),
    });
    for (const c of st.wsClients) {
      try {
        c.ws.close(1000, "Session closed");
      } catch {
        // ignore
      }
    }
    st.wsClients.clear();
  }

  private broadcastMessage(
    st: SessionStreamState,
    message: Record<string, unknown>,
  ): void {
    const serialized = JSON.stringify(message);
    for (const client of st.wsClients) {
      if (client.ws.readyState === WebSocket.OPEN) {
        try {
          client.ws.send(serialized);
        } catch {
          // ignore
        }
      }
    }
    // SSE fallback streams metadata & timeline events cleanly
    if (message.type !== "frame") {
      const ssePayload = `event: ${String(message.type ?? "update")}\ndata: ${serialized}\n\n`;
      for (const sse of st.sseClients) {
        try {
          sse.res.write(ssePayload);
        } catch {
          // ignore
        }
      }
    }
  }

  private scheduleNextCapture(st: SessionStreamState, overrideDelayMs?: number): void {
    if (st.loopTimer) {
      clearTimeout(st.loopTimer);
      st.loopTimer = null;
    }
    if (st.wsClients.size === 0) return;
    const anyVisible = Array.from(st.wsClients).some((c) => c.visible);
    if (!anyVisible) return;

    const now = Date.now();
    const inBurst = now < st.burstUntilMs || st.activeActions > 0;
    // Phase 7: Zero continuous screenshots when idle and initial/post-action frame was already captured.
    if (!inBurst && st.lastFrame !== null && typeof overrideDelayMs !== "number") {
      return;
    }

    const defaultDelay = inBurst ? BURST_INTERVAL_MS : IDLE_INTERVAL_MS;
    const delay =
      typeof overrideDelayMs === "number" ? Math.max(16, overrideDelayMs) : defaultDelay;

    st.loopTimer = setTimeout(() => {
      st.loopTimer = null;
      void this.captureAndBroadcastFrame(st, false);
    }, delay);
  }

  async captureAndBroadcastFrame(
    st: SessionStreamState,
    forceFrame: boolean,
  ): Promise<void> {
    if (st.wsClients.size === 0) return;
    const anyVisible = Array.from(st.wsClients).some((c) => c.visible);
    if (!anyVisible && !forceFrame) return;

    if (st.activeActions > 0) {
      return;
    }

    if (st.captureInFlight) {
      st.droppedFrames += 1;
      return;
    }

    const row = await getSessionRowOwned(st.userId, st.sessionId).catch(
      () => null,
    );
    if (!row || row.status === "closed" || row.status === "expired") {
      return;
    }
    st.liveObservationEnabled = row.liveObservationEnabled !== false;
    if (!st.liveObservationEnabled) {
      st.lastFrame = null;
      return;
    }
    if (row.status === "paused") {
      return;
    }

    // Check WebSocket backpressure before encoding a fresh frame
    const congested = Array.from(st.wsClients).some(
      (c) =>
        c.ws.readyState === WebSocket.OPEN &&
        c.ws.bufferedAmount > MAX_WS_BACKPRESSURE_BYTES,
    );
    if (congested) {
      st.droppedFrames += 1;
      st.jpegQuality = Math.max(MIN_JPEG_QUALITY, st.jpegQuality - 12);
      if (Date.now() < st.burstUntilMs) {
        this.scheduleNextCapture(st, 600);
      }
      return;
    }

    const runtime = this.manager.lifecycle.getRuntime(st.userId, st.sessionId);
    if (!runtime || runtime.disconnected) {
      return;
    }
    const tab =
      runtime.tabs.get(runtime.activeTabId) ?? runtime.tabs.values().next().value;
    if (!tab || tab.page.isClosed?.()) {
      return;
    }

    st.captureInFlight = true;
    const captureStart = Date.now();
    try {
      const buf = await tab.page.screenshot({
        type: "jpeg",
        quality: st.jpegQuality,
        fullPage: false,
        timeout: 8_000,
      });
      if (!st.liveObservationEnabled) {
        st.lastFrame = null;
        return;
      }
      const captureLatencyMs = Math.max(1, Date.now() - captureStart);
      st.captureLatencySamplesMs.push(captureLatencyMs);
      if (st.captureLatencySamplesMs.length > 20) {
        st.captureLatencySamplesMs.shift();
      }

      // Adapt JPEG quality dynamically based on capture/encode speed
      if (captureLatencyMs > 260) {
        st.jpegQuality = Math.max(MIN_JPEG_QUALITY, st.jpegQuality - 8);
      } else if (captureLatencyMs < 95 && st.jpegQuality < MAX_JPEG_QUALITY) {
        st.jpegQuality = Math.min(MAX_JPEG_QUALITY, st.jpegQuality + 2);
      }

      const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
      const sameAsLast = st.lastFrame?.sha256 === sha256;
      if (sameAsLast && !forceFrame) {
        if (Date.now() < st.burstUntilMs) {
          this.scheduleNextCapture(st);
        }
        return;
      }

      st.frameSeq += 1;
      const capturedAt = new Date().toISOString();
      const base64Data = buf.toString("base64");
      const frame: CachedFrame = {
        frameSeq: st.frameSeq,
        mimeType: "image/jpeg",
        base64Data,
        byteLength: buf.byteLength,
        width: runtime.viewport.width,
        height: runtime.viewport.height,
        capturedAt,
        sha256,
        jpegQuality: st.jpegQuality,
        captureLatencyMs,
      };
      st.lastFrame = frame;

      const nowMs = Date.now();
      if (
        st.lastActionCompletedAtMs > 0 &&
        nowMs - st.lastActionCompletedAtMs <= 5_000
      ) {
        st.lastActionToFrameLatencyMs = nowMs - st.lastActionCompletedAtMs;
        st.lastActionCompletedAtMs = 0;
      }

      st.framesWindow.push(nowMs);
      const sentAt = new Date().toISOString();
      const payload = JSON.stringify({
        type: "frame",
        transport: "websocket_adaptive_jpeg",
        frameSeq: frame.frameSeq,
        droppedFrames: st.droppedFrames,
        mimeType: frame.mimeType,
        base64Data: frame.base64Data,
        byteLength: frame.byteLength,
        width: frame.width,
        height: frame.height,
        jpegQuality: frame.jpegQuality,
        captureLatencyMs: frame.captureLatencyMs,
        capturedAt: frame.capturedAt,
        sentAt,
        url: redactUrlSecrets(tab.page.url() || tab.url),
        tabId: tab.tabId,
        overlay: st.overlayState,
        metrics: this.getPerformanceMetrics(st.userId, st.sessionId, true),
      });

      const payloadBytes = Buffer.byteLength(payload, "utf8");
      for (const client of st.wsClients) {
        if (client.ws.readyState === WebSocket.OPEN && client.visible) {
          client.ws.send(payload);
          st.totalBytesSent += payloadBytes;
          st.bytesWindow.push({ ts: nowMs, bytes: payloadBytes });
        }
      }
    } catch {
      // Transient screenshot failure during navigation; schedule backoff retry
      this.scheduleNextCapture(st, 550);
      return;
    } finally {
      st.captureInFlight = false;
    }

    this.scheduleNextCapture(st);
  }

  async registerSseClient(
    userId: string,
    sessionId: string,
    res: ExpressResponse,
  ): Promise<() => void> {
    const st = this.getOrCreateState(userId, sessionId);
    const entry: SseClientEntry = { res, userId };
    st.sseClients.add(entry);

    const liveState = await this.manager.getLiveState(userId, sessionId);
    res.write(
      `event: hydrate\ndata: ${JSON.stringify({
        type: "hydrate",
        transport: "sse_fallback",
        ...liveState,
      })}\n\n`,
    );

    const keepAlive = setInterval(() => {
      try {
        res.write(`event: ping\ndata: ${JSON.stringify({ ts: new Date().toISOString() })}\n\n`);
      } catch {
        // ignore
      }
    }, 15_000);

    return () => {
      clearInterval(keepAlive);
      st.sseClients.delete(entry);
    };
  }

  async attachWebSocketClient(
    userId: string,
    sessionId: string,
    ws: WebSocket,
  ): Promise<void> {
    const st = this.getOrCreateState(userId, sessionId);
    const client: WsClientEntry = {
      ws,
      userId,
      visible: true,
      connectedAtMs: Date.now(),
    };
    st.wsClients.add(client);

    const liveState = await this.manager.getLiveState(userId, sessionId);
    st.liveObservationEnabled =
      liveState?.session?.liveObservationEnabled !== false;
    const latestFrame = st.liveObservationEnabled ? st.lastFrame : null;

    if (ws.readyState === WebSocket.OPEN) {
      ws.send(
        JSON.stringify({
          type: "hydrate",
          transport: "websocket_adaptive_jpeg",
          transportNote:
            "Adaptive Playwright JPEG frames over authenticated WebSocket (not WebRTC video).",
          ...liveState,
          overlay: st.overlayState,
          lastFrame: latestFrame
            ? {
                frameSeq: latestFrame.frameSeq,
                mimeType: latestFrame.mimeType,
                base64Data: latestFrame.base64Data,
                byteLength: latestFrame.byteLength,
                width: latestFrame.width,
                height: latestFrame.height,
                capturedAt: latestFrame.capturedAt,
                jpegQuality: latestFrame.jpegQuality,
                captureLatencyMs: latestFrame.captureLatencyMs,
                recoveredFromCache: true,
              }
            : null,
        }),
      );
    }

    if (liveState?.session?.liveObservationEnabled !== false) {
      void this.captureAndBroadcastFrame(st, true);
    }

    ws.on("message", (raw) => {
      void (async () => {
        try {
          const parsed = JSON.parse(raw.toString()) as {
            type?: string;
            visible?: boolean;
            request?: BrowserActionRequest;
            command?: string;
            note?: string;
            approvalId?: string;
            renderLatencyMs?: number;
          };

          if (parsed.type === "ping") {
            ws.send(
              JSON.stringify({
                type: "pong",
                ts: new Date().toISOString(),
                metrics: this.getPerformanceMetrics(
                  userId,
                  sessionId,
                  liveState?.session?.liveObservationEnabled ?? true,
                ),
              }),
            );
            return;
          }

          if (parsed.type === "client_visibility") {
            client.visible = parsed.visible !== false;
            if (client.visible) {
              void this.captureAndBroadcastFrame(st, true);
            } else {
              const anyStillVisible = Array.from(st.wsClients).some(
                (c) => c.visible,
              );
              if (!anyStillVisible && st.loopTimer) {
                clearTimeout(st.loopTimer);
                st.loopTimer = null;
              }
            }
            return;
          }

          if (parsed.type === "request_frame") {
            await this.captureAndBroadcastFrame(st, true);
            return;
          }

          if (parsed.type === "render_telemetry") {
            if (typeof parsed.renderLatencyMs === "number") {
              ws.send(
                JSON.stringify({
                  type: "metrics",
                  viewerRenderLatencyMs: Math.max(
                    0,
                    Math.round(parsed.renderLatencyMs),
                  ),
                  metrics: this.getPerformanceMetrics(userId, sessionId, true),
                }),
              );
            }
            return;
          }

          if (parsed.type === "action" && parsed.request) {
            const actionRes = await this.manager.executeAction(
              userId,
              sessionId,
              parsed.request,
            );
            ws.send(
              JSON.stringify({
                type: "action_ack",
                result: actionRes,
              }),
            );
            return;
          }

          if (parsed.type === "task_control" && typeof parsed.command === "string") {
            const out = await this.manager.executeSharedControl(
              userId,
              sessionId,
              {
                command: parsed.command as
                  | "pause"
                  | "resume"
                  | "stop"
                  | "handoff"
                  | "resume_handoff"
                  | "approve"
                  | "reject",
                note: parsed.note,
                approvalId: parsed.approvalId,
              },
            );
            ws.send(
              JSON.stringify({
                type: "control_ack",
                command: parsed.command,
                ...out,
              }),
            );
          }
        } catch (err) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(
              JSON.stringify({
                type: "error",
                error: redactSecrets(
                  err instanceof Error ? err.message : "Live stream request error.",
                ),
              }),
            );
          }
        }
      })();
    });

    ws.on("close", () => {
      st.wsClients.delete(client);
      if (st.wsClients.size === 0 && st.loopTimer) {
        clearTimeout(st.loopTimer);
        st.loopTimer = null;
      }
    });
  }
}

export function createLiveStreamWebSocketUpgradeHandler(
  hub: CloudBrowserLiveStreamHub,
): (req: IncomingMessage, socket: net.Socket, head: Buffer) => boolean {
  const wss = new WebSocketServer({ noServer: true });

  return (req, socket, head) => {
    const rawUrl = req.url ?? "";
    const match = /^\/api\/eren\/browser\/sessions\/([^/?]+)\/live-stream(\?.*)?$/.exec(
      rawUrl,
    );
    if (!match) {
      return false;
    }

    let sessionId: string;
    try {
      sessionId = decodeURIComponent(match[1] ?? "").trim();
    } catch {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return true;
    }
    if (!sessionId) {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return true;
    }

    const origin = req.headers.origin;
    const host = req.headers.host;
    const isBrowserOrCookieUpgrade =
      Boolean(req.headers.cookie) ||
      Boolean(req.headers["sec-fetch-mode"]) ||
      String(req.headers["user-agent"] ?? "").includes("Mozilla/");

    if (!origin && isBrowserOrCookieUpgrade) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return true;
    }

    if (origin && host) {
      try {
        const originUrl = new URL(origin);
        const originHost = originUrl.host.toLowerCase();
        const appUrlOrigin = process.env.APP_URL
          ? new URL(process.env.APP_URL).origin.toLowerCase()
          : null;
        const isLocalPair =
          (originUrl.hostname === "localhost" ||
            originUrl.hostname === "127.0.0.1") &&
          (host.toLowerCase().startsWith("localhost:") ||
            host.toLowerCase().startsWith("127.0.0.1:") ||
            host.toLowerCase() === "localhost" ||
            host.toLowerCase() === "127.0.0.1");

        if (
          originHost !== host.toLowerCase() &&
          (!appUrlOrigin || originUrl.origin.toLowerCase() !== appUrlOrigin) &&
          !isLocalPair
        ) {
          socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
          socket.destroy();
          return true;
        }
      } catch {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return true;
      }
    }

    const cookies = parseCookies(req.headers.cookie);
    let queryToken = "";
    try {
      queryToken =
        new URL(rawUrl, "http://127.0.0.1").searchParams.get("sessionToken") || "";
    } catch {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return true;
    }

    const authHeader =
      typeof req.headers.authorization === "string"
        ? req.headers.authorization
        : "";
    const headerToken = authHeader.toLowerCase().startsWith("bearer ")
      ? authHeader.slice(7).trim()
      : typeof req.headers["x-cosmic-session"] === "string"
        ? req.headers["x-cosmic-session"].trim()
        : "";

    const token = cookies[SESSION_COOKIE] || headerToken || queryToken;
    if (!token) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return true;
    }

    void (async () => {
      try {
        const user = await getUserForSession(token);
        if (!user) {
          socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
          socket.destroy();
          return;
        }

        const owned = await getSessionRowOwned(user.id, sessionId);
        if (!owned) {
          socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
          socket.destroy();
          return;
        }

        wss.handleUpgrade(req, socket, head, (ws) => {
          void hub.attachWebSocketClient(user.id, sessionId, ws);
        });
      } catch {
        try {
          socket.write("HTTP/1.1 500 Internal Server Error\r\n\r\n");
          socket.destroy();
        } catch {
          // ignore
        }
      }
    })();

    return true;
  };
}
