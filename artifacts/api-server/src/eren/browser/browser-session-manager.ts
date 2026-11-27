import crypto from "node:crypto";
import { and, eq } from "drizzle-orm";
import { db, mobileAutonomyTasksTable } from "@workspace/db";
import { executeBrowserAction } from "./browser-actions";
import {
  BrowserLifecycleManager,
  resolveViewport,
  type LiveSessionRuntime,
  type PlaywrightBrowserLike,
} from "./browser-lifecycle";
import {
  ANDROID_CAPABILITY_BOUNDARY_AUDIT,
  assessCanvasCompatibility,
  CloudBrowserLiveStreamHub,
  mapActionToTimelineEventType,
} from "./browser-live-stream";
import {
  BrowserObservationStore,
  captureThreeLayerObservation,
} from "./browser-observation";
import {
  DEFAULT_MAX_ACTIONS_PER_TASK,
  DEFAULT_MAX_SESSIONS_PER_USER,
  DEFAULT_SESSION_TTL_MS,
  redactUrlSecrets,
  scrubUntrustedBrowserText,
  validateBrowserNavigationUrl,
} from "./browser-policy";
import {
  deleteTimelineScreenshotsRefsForSession,
  getSessionRowOwned,
  insertSessionRow,
  listRecentObservationsForSession,
  listSessionRowsForUser,
  listSessionTabs,
  listTimelineEventsForSession,
  loadDecryptedStorageStateForSession,
  persistEncryptedStorageStateForSession,
  toPublicSessionRecord,
  updateSessionRow,
} from "./browser-session-storage";
import {
  createBrowserTab,
  getSessionTabsWithFallback,
  registerPopupPageAsTab,
  syncAllTabs,
} from "./browser-tab-manager";
import type {
  BrowserActionRequest,
  BrowserActionResult,
  BrowserObservationMode,
  BrowserObservationSnapshot,
  BrowserOverlayState,
  BrowserScreenshotArtifact,
  BrowserTimelineEvent,
  BrowserViewportPreset,
  CanvasCompatibilityReport,
  CloudBrowserPolicyOptions,
  CloudBrowserSessionRecord,
  CloudBrowserTabRecord,
  LiveStreamPerformanceMetrics,
} from "./browser-types";
import type { VisionModelRunner } from "./browser-visual-grounding";

export class CloudBrowserSessionExpiredError extends Error {
  readonly code = "SESSION_EXPIRED";
  readonly browserSessionId: string;

  constructor(browserSessionId: string, message?: string) {
    super(
      message ||
        `Cloud Browser session '${browserSessionId}' has expired. Re-authenticate or start a fresh session.`,
    );
    this.name = "CloudBrowserSessionExpiredError";
    this.browserSessionId = browserSessionId;
  }
}

export interface OpenBrowserSessionInput {
  userId: string;
  projectId?: string;
  autonomyTaskId?: string | null;
  erenSessionId?: string | null;
  url?: string;
  viewportPreset?: BrowserViewportPreset;
  viewportWidth?: number;
  viewportHeight?: number;
  observationMode?: BrowserObservationMode;
  liveObservationEnabled?: boolean;
  screenshotRetentionMs?: number;
  ttlMs?: number;
  idleTtlMs?: number;
  policyOptions?: CloudBrowserPolicyOptions;
}

export class CloudBrowserSessionManager {
  readonly lifecycle: BrowserLifecycleManager;
  readonly observations = new BrowserObservationStore();
  readonly liveStream: CloudBrowserLiveStreamHub;
  private readonly defaultPolicyOptions: CloudBrowserPolicyOptions;
  private readonly masterKeyOverride?: Buffer;
  private readonly chromiumLauncher?: () => Promise<PlaywrightBrowserLike>;
  private readonly visionRunner?: VisionModelRunner;

  constructor(options?: {
    policyOptions?: CloudBrowserPolicyOptions;
    masterKeyOverride?: Buffer;
    chromiumLauncher?: () => Promise<PlaywrightBrowserLike>;
    visionRunner?: VisionModelRunner;
    observations?: BrowserObservationStore;
  }) {
    this.defaultPolicyOptions = options?.policyOptions ?? {};
    this.masterKeyOverride = options?.masterKeyOverride;
    this.chromiumLauncher = options?.chromiumLauncher;
    this.visionRunner = options?.visionRunner;
    if (options?.observations) {
      (this as { observations: BrowserObservationStore }).observations =
        options.observations;
    }
    this.liveStream = new CloudBrowserLiveStreamHub(this);
    this.lifecycle = new BrowserLifecycleManager({
      onContextIdleReaped: async (userId, browserSessionId) => {
        const row = await getSessionRowOwned(userId, browserSessionId);
        if (row && row.status === "active") {
          const updated = await updateSessionRow(userId, browserSessionId, {
            status: "needs_reattach",
          });
          if (updated) {
            this.liveStream.broadcastSessionUpdate(userId, browserSessionId, {
              session: updated,
            });
          }
        }
      },
    });
  }

  async openSession(input: OpenBrowserSessionInput): Promise<{
    session: CloudBrowserSessionRecord;
    tabs: CloudBrowserTabRecord[];
    observation: BrowserObservationSnapshot;
  }> {
    const existing = await listSessionRowsForUser(input.userId, { limit: 50 });
    const liveCount = existing.filter(
      (s) => s.status !== "closed" && s.status !== "expired",
    ).length;
    const maxSessions =
      input.policyOptions?.maxSessionsPerUser ??
      this.defaultPolicyOptions.maxSessionsPerUser ??
      DEFAULT_MAX_SESSIONS_PER_USER;
    if (liveCount >= maxSessions) {
      throw new Error(
        `Maximum active Cloud Browser sessions (${maxSessions}) reached for this user. Close an older session first.`,
      );
    }

    const mergedPolicy: CloudBrowserPolicyOptions = {
      ...this.defaultPolicyOptions,
      ...input.policyOptions,
      allowedLocalOrigins:
        input.policyOptions?.allowedLocalOrigins ??
        this.defaultPolicyOptions.allowedLocalOrigins,
    };

    if (input.url && input.url.trim()) {
      const check = await validateBrowserNavigationUrl(input.url, mergedPolicy);
      if (!check.ok) {
        throw new Error(check.reason || "Target URL blocked by browser policy.");
      }
    }

    const viewport = resolveViewport({
      preset: input.viewportPreset,
      width: input.viewportWidth,
      height: input.viewportHeight,
    });
    const browserSessionId = `cbs-${crypto.randomUUID().slice(0, 12)}`;
    const liveObsEnabled = input.liveObservationEnabled !== false;
    const retentionMs = input.screenshotRetentionMs ?? 86_400_000;

    await insertSessionRow({
      id: browserSessionId,
      userId: input.userId,
      projectId: input.projectId || "default",
      autonomyTaskId: input.autonomyTaskId ?? null,
      erenSessionId: input.erenSessionId ?? null,
      viewportWidth: viewport.width,
      viewportHeight: viewport.height,
      liveObservationEnabled: liveObsEnabled,
      screenshotRetentionMs: retentionMs,
      ttlMs: input.ttlMs ?? DEFAULT_SESSION_TTL_MS,
      metadata: {
        viewportPreset: viewport.preset,
      },
    });

    if (input.autonomyTaskId?.trim()) {
      await db
        .update(mobileAutonomyTasksTable)
        .set({
          browserSessionId,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(mobileAutonomyTasksTable.id, input.autonomyTaskId),
            eq(mobileAutonomyTasksTable.userId, input.userId),
          ),
        )
        .catch(() => undefined);
    }

    const openStartedAt = Date.now();
    const runtime = await this.lifecycle.launchSessionRuntime({
      browserSessionId,
      userId: input.userId,
      viewport,
      policyOptions: mergedPolicy,
      idleTtlMs: input.idleTtlMs,
      chromiumLauncher: this.chromiumLauncher,
      onPopupPage: async (rt, popupPage) => {
        await registerPopupPageAsTab(rt, popupPage);
      },
    });

    const initialTarget = input.url?.trim() || "about:blank";
    const firstTab = await createBrowserTab({
      runtime,
      initialUrl: initialTarget,
      activate: true,
    });

    await this.liveStream
      .emitTimelineEvent({
        userId: input.userId,
        browserSessionId,
        taskId: input.autonomyTaskId ?? null,
        tabId: firstTab.tab.tabId,
        eventType: "browser_opened",
        target: `${viewport.width}x${viewport.height} (${viewport.preset})`,
        result: `Cloud Browser launched (${initialTarget === "about:blank" ? "blank tab" : redactUrlSecrets(initialTarget)})`,
        verificationStatus: "REAL",
        durationMs: Date.now() - openStartedAt,
        overlay: {
          viewport: { width: viewport.width, height: viewport.height },
          activeTabId: firstTab.tab.tabId,
        },
      })
      .catch(() => undefined);

    if (initialTarget !== "about:blank") {
      await this.liveStream
        .emitTimelineEvent({
          userId: input.userId,
          browserSessionId,
          taskId: input.autonomyTaskId ?? null,
          tabId: firstTab.tab.tabId,
          eventType: "page_loading",
          target: redactUrlSecrets(initialTarget),
          result: `Loaded ${redactUrlSecrets(firstTab.record.url || initialTarget)}`,
          verificationStatus: "REAL",
          overlay: {
            viewport: { width: viewport.width, height: viewport.height },
            activeTabId: firstTab.tab.tabId,
            navigation: {
              url: redactUrlSecrets(firstTab.record.url || initialTarget),
              title: firstTab.record.title || "",
              transitionType: "navigate",
              timestamp: new Date().toISOString(),
            },
          },
        })
        .catch(() => undefined);
    }

    const obsStartedAt = Date.now();
    const captured = await captureThreeLayerObservation({
      runtime,
      tab: firstTab.tab,
      store: this.observations,
      forceFresh: true,
      observationMode: input.observationMode,
      allowScreenshotCapture: liveObsEnabled,
      screenshotTtlMs: retentionMs,
      encryptEvidence: mergedPolicy.encryptEvidence,
      masterKeyOverride:
        mergedPolicy.evidenceMasterKeyOverride ?? this.masterKeyOverride,
      screenshotTrigger:
        input.observationMode === "full_visual" ? "explicit" : undefined,
    });

    if (captured.observation.screenshotId && liveObsEnabled) {
      await this.liveStream
        .emitTimelineEvent({
          userId: input.userId,
          browserSessionId,
          taskId: input.autonomyTaskId ?? null,
          tabId: firstTab.tab.tabId,
          eventType: "screenshot_captured",
          target: redactUrlSecrets(captured.observation.url),
          result: `Captured ${captured.observation.screenshotMimeType ?? "image/jpeg"} screenshot`,
          verificationStatus: "REAL",
          screenshotId: captured.observation.screenshotId,
          durationMs: Date.now() - obsStartedAt,
        })
        .catch(() => undefined);
    }

    await this.liveStream
      .emitTimelineEvent({
        userId: input.userId,
        browserSessionId,
        taskId: input.autonomyTaskId ?? null,
        tabId: firstTab.tab.tabId,
        eventType: "visual_observation_completed",
        target: redactUrlSecrets(captured.observation.url),
        result: `${captured.observation.dom.interactiveElements.length} interactive elements observed${
          captured.observation.dom.canvases?.length
            ? `, ${captured.observation.dom.canvases.length} canvas surface(s)`
            : ""
        }`,
        verificationStatus: "REAL",
        screenshotId: liveObsEnabled ? captured.observation.screenshotId : null,
        durationMs: Date.now() - obsStartedAt,
        overlay: {
          viewport: captured.observation.viewport,
          activeTabId: firstTab.tab.tabId,
          activeInputElement: captured.observation.dom.activeInputElement ?? null,
        },
      })
      .catch(() => undefined);

    if (
      captured.observation.screenshotId ||
      captured.observation.url !== "about:blank"
    ) {
      await updateSessionRow(input.userId, browserSessionId, {
        lastUrl: redactUrlSecrets(captured.observation.url),
        lastTitle: captured.observation.title,
        ...(captured.observation.screenshotId && liveObsEnabled
          ? { lastScreenshotId: captured.observation.screenshotId }
          : {}),
      }).catch(() => undefined);
    }

    const storageState = await runtime.context.storageState().catch(() => null);
    if (storageState) {
      await persistEncryptedStorageStateForSession({
        userId: input.userId,
        browserSessionId,
        storageState,
        masterKeyOverride: this.masterKeyOverride,
      }).catch(() => undefined);
    }

    const row = await getSessionRowOwned(input.userId, browserSessionId);
    const tabs = await getSessionTabsWithFallback(
      input.userId,
      browserSessionId,
      runtime,
    );
    const session = toPublicSessionRecord(row!);
    this.liveStream.broadcastSessionUpdate(input.userId, browserSessionId, {
      session,
      tabs,
      observation: captured.observation,
    });
    return {
      session,
      tabs,
      observation: captured.observation,
    };
  }

  async listSessions(
    userId: string,
    filters?: { projectId?: string; autonomyTaskId?: string },
  ): Promise<CloudBrowserSessionRecord[]> {
    return listSessionRowsForUser(userId, filters);
  }

  async getSessionDetail(
    userId: string,
    browserSessionId: string,
  ): Promise<{
    session: CloudBrowserSessionRecord;
    tabs: CloudBrowserTabRecord[];
    observations: Awaited<ReturnType<typeof listRecentObservationsForSession>>;
    reattachRequired: boolean;
  } | null> {
    const row = await getSessionRowOwned(userId, browserSessionId);
    if (!row) return null;

    if (
      row.status !== "closed" &&
      row.status !== "expired" &&
      new Date(row.expiresAt).getTime() <= Date.now()
    ) {
      await this.lifecycle.closeRuntime(browserSessionId, "closed");
      const expired = await updateSessionRow(userId, browserSessionId, {
        status: "expired",
      });
      const tabs = await listSessionTabs(userId, browserSessionId);
      const observations = await listRecentObservationsForSession(
        userId,
        browserSessionId,
      );
      return {
        session: expired!,
        tabs,
        observations,
        reattachRequired: false,
      };
    }

    const runtime = this.lifecycle.getRuntime(userId, browserSessionId);
    const reattachRequired =
      !runtime && row.status !== "closed" && row.status !== "expired";

    let session = toPublicSessionRecord(row);
    if (reattachRequired && row.status === "active") {
      const updated = await updateSessionRow(userId, browserSessionId, {
        status: "needs_reattach",
      });
      if (updated) session = updated;
    }

    const tabs = await getSessionTabsWithFallback(
      userId,
      browserSessionId,
      runtime,
    );
    const observations = await listRecentObservationsForSession(
      userId,
      browserSessionId,
    );
    return {
      session,
      tabs,
      observations,
      reattachRequired,
    };
  }

  async getLiveState(
    userId: string,
    browserSessionId: string,
  ): Promise<{
    session: CloudBrowserSessionRecord;
    tabs: CloudBrowserTabRecord[];
    latestObservation: BrowserObservationSnapshot | null;
    timeline: BrowserTimelineEvent[];
    overlay: BrowserOverlayState | null;
    canvasCompatibility: CanvasCompatibilityReport;
    metrics: LiveStreamPerformanceMetrics;
    androidBoundary: typeof ANDROID_CAPABILITY_BOUNDARY_AUDIT;
  } | null> {
    const detail = await this.getSessionDetail(userId, browserSessionId);
    if (!detail) return null;
    const latestObservation = await this.getLatestObservation(
      userId,
      browserSessionId,
    );
    const timeline = await listTimelineEventsForSession(
      userId,
      browserSessionId,
      200,
    );
    const overlay =
      this.liveStream.getOverlayState(userId, browserSessionId) ??
      (latestObservation
        ? {
            viewport: latestObservation.viewport,
            activeTabId:
              detail.session.activeTabId ?? detail.tabs.find((t) => t.active)?.id ?? "",
            activeInputElement:
              latestObservation.dom.activeInputElement ?? null,
            updatedAt: latestObservation.capturedAt,
          }
        : {
            viewport: detail.session.viewport,
            activeTabId: detail.session.activeTabId ?? "",
            updatedAt: detail.session.updatedAt,
          });
    const canvasCompatibility = assessCanvasCompatibility(
      latestObservation?.dom ?? null,
    );
    const metrics = this.liveStream.getPerformanceMetrics(
      userId,
      browserSessionId,
      detail.session.liveObservationEnabled,
    );

    return {
      session: detail.session,
      tabs: detail.tabs,
      latestObservation: detail.session.liveObservationEnabled
        ? latestObservation
        : latestObservation
          ? { ...latestObservation, screenshotId: null }
          : null,
      timeline: detail.session.liveObservationEnabled
        ? timeline
        : timeline.map((ev) => ({ ...ev, screenshotId: null })),
      overlay,
      canvasCompatibility,
      metrics,
      androidBoundary: ANDROID_CAPABILITY_BOUNDARY_AUDIT,
    };
  }

  async setPrivacySettings(
    userId: string,
    browserSessionId: string,
    input: {
      liveObservationEnabled?: boolean;
      screenshotRetentionMs?: number;
    },
  ): Promise<CloudBrowserSessionRecord> {
    const row = await getSessionRowOwned(userId, browserSessionId);
    if (!row) {
      throw new Error(`Cloud Browser session '${browserSessionId}' not found.`);
    }
    const nextLive =
      typeof input.liveObservationEnabled === "boolean"
        ? input.liveObservationEnabled
        : row.liveObservationEnabled;
    const nextRetention =
      typeof input.screenshotRetentionMs === "number"
        ? Math.max(60_000, Math.min(30 * 86_400_000, Math.round(input.screenshotRetentionMs)))
        : row.screenshotRetentionMs;

    const updated = await updateSessionRow(userId, browserSessionId, {
      liveObservationEnabled: nextLive,
      screenshotRetentionMs: nextRetention,
      ...(nextLive ? {} : { lastScreenshotId: null }),
    });
    if (!updated) {
      throw new Error(`Cloud Browser session '${browserSessionId}' not found.`);
    }

    this.liveStream.onPrivacyUpdated(
      userId,
      browserSessionId,
      nextLive,
      nextRetention,
    );
    this.liveStream.broadcastSessionUpdate(userId, browserSessionId, {
      session: updated,
    });
    return updated;
  }

  async deleteEvidence(
    userId: string,
    browserSessionId: string,
  ): Promise<{ deletedCount: number; session: CloudBrowserSessionRecord }> {
    const row = await getSessionRowOwned(userId, browserSessionId);
    if (!row) {
      throw new Error(`Cloud Browser session '${browserSessionId}' not found.`);
    }
    const deletedCount = await this.observations.deleteDurableSessionArtifacts(
      userId,
      browserSessionId,
    );
    await deleteTimelineScreenshotsRefsForSession(userId, browserSessionId);
    const updated = await updateSessionRow(userId, browserSessionId, {
      lastScreenshotId: null,
    });
    this.liveStream.onEvidenceDeleted(userId, browserSessionId, deletedCount);
    this.liveStream.broadcastSessionUpdate(userId, browserSessionId, {
      session: updated ?? toPublicSessionRecord(row),
    });
    return {
      deletedCount,
      session: updated ?? toPublicSessionRecord(row),
    };
  }

  async requestHumanHandoff(
    userId: string,
    browserSessionId: string,
    message?: string,
  ): Promise<CloudBrowserSessionRecord> {
    const row = await getSessionRowOwned(userId, browserSessionId);
    if (!row) {
      throw new Error(`Cloud Browser session '${browserSessionId}' not found.`);
    }
    const rec = toPublicSessionRecord(row);
    const handoffPayload = {
      handoffId: `hnd-${crypto.randomUUID().slice(0, 10)}`,
      browserSessionId,
      tabId: rec.activeTabId ?? "",
      reason: "ambiguity" as const,
      message:
        message?.trim() ||
        "Human handoff requested by user. Control is handed over to inspect or resolve the current page.",
      url: rec.lastUrl || "about:blank",
      screenshotId: rec.liveObservationEnabled ? rec.lastScreenshotId : null,
      requestedAt: new Date().toISOString(),
    };
    const updated = await updateSessionRow(userId, browserSessionId, {
      status: "waiting_for_user",
      metadata: {
        ...rec.metadata,
        pendingHandoff: handoffPayload,
      },
    });
    await this.liveStream
      .emitTimelineEvent({
        userId,
        browserSessionId,
        taskId: rec.autonomyTaskId,
        tabId: rec.activeTabId,
        eventType: "human_handoff_requested",
        target: rec.lastUrl || "session",
        result: handoffPayload.message,
        verificationStatus: "REAL",
      })
      .catch(() => undefined);
    this.liveStream.broadcastSessionUpdate(userId, browserSessionId, {
      session: updated!,
    });
    return updated!;
  }

  async executeSharedControl(
    userId: string,
    browserSessionId: string,
    input: {
      command:
        | "pause"
        | "resume"
        | "stop"
        | "handoff"
        | "resume_handoff"
        | "approve"
        | "reject";
      note?: string;
      approvalId?: string;
      skipErenSync?: boolean;
    },
  ): Promise<{
    session: CloudBrowserSessionRecord;
    taskSynced: boolean;
    taskStatus?: string | null;
    erenSynced: boolean;
    erenStatus?: string | null;
  }> {
    const row = await getSessionRowOwned(userId, browserSessionId);
    if (!row) {
      throw new Error(`Cloud Browser session '${browserSessionId}' not found.`);
    }
    const current = toPublicSessionRecord(row);
    let updatedSession: CloudBrowserSessionRecord = current;

    if (input.command === "pause") {
      updatedSession = await this.pauseSession(userId, browserSessionId);
    } else if (input.command === "resume") {
      const resumed = await this.resumeSession(userId, browserSessionId);
      updatedSession = resumed.session;
    } else if (input.command === "stop") {
      const closed = await this.closeSession(userId, browserSessionId);
      if (closed) updatedSession = closed;
    } else if (input.command === "handoff") {
      updatedSession = await this.requestHumanHandoff(
        userId,
        browserSessionId,
        input.note,
      );
    } else if (input.command === "resume_handoff") {
      const resumed = await this.resumeFromHandoff(userId, browserSessionId, {
        note: input.note,
      });
      updatedSession = resumed.session;
    } else if (input.command === "approve" || input.command === "reject") {
      const approvalId =
        input.approvalId?.trim() || current.pendingApproval?.approvalId || "";
      if (!approvalId) {
        throw new Error("No pending approval on this Cloud Browser session.");
      }
      const decided = await this.decideApproval(userId, browserSessionId, {
        approvalId,
        approve: input.command === "approve",
        note: input.note,
      });
      updatedSession = decided.session;
    }

    let taskSynced = false;
    let taskStatus: string | null = null;
    if (current.autonomyTaskId) {
      try {
        const taskEngine = await import("../../mobile-autonomy/task-engine");
        if (input.command === "pause") {
          const t = await taskEngine.pauseMobileAutonomyTask(
            userId,
            current.autonomyTaskId,
            input.note || "Paused from Live Visual Cockpit.",
            { skipBrowserSync: true, skipErenSync: true },
          );
          taskSynced = true;
          taskStatus = t.status;
        } else if (input.command === "resume") {
          const t = await taskEngine.resumeMobileAutonomyTask(
            userId,
            current.autonomyTaskId,
            { skipBrowserSync: true, skipErenSync: true, browserManager: this },
          );
          taskSynced = true;
          taskStatus = t.status;
        } else if (input.command === "stop") {
          const t = await taskEngine.cancelMobileAutonomyTask(
            userId,
            current.autonomyTaskId,
            { skipBrowserSync: true, skipErenSync: true },
          );
          taskSynced = true;
          taskStatus = t.status;
        } else if (input.command === "approve" || input.command === "reject") {
          const t = await taskEngine.decideTaskApproval({
            userId,
            taskId: current.autonomyTaskId,
            approved: input.command === "approve",
            note: input.note,
            browserManager: this,
          });
          taskSynced = true;
          taskStatus = t.status;
        } else if (input.command === "resume_handoff") {
          const res = await taskEngine.resumeHumanHandoffTask({
            userId,
            taskId: current.autonomyTaskId,
            note: input.note || "Resumed from Live Visual Cockpit.",
            browserManager: this,
          });
          taskSynced = true;
          taskStatus = res.task.status;
        }
      } catch {
        // Task may already be terminal or in a different approval sub-state
      }
    }

    let erenSynced = false;
    let erenStatus: string | null = null;
    if (!input.skipErenSync && current.erenSessionId) {
      try {
        const erenService = await import("../eren-service");
        if (input.command === "pause") {
          const s = await erenService.pauseErenSession({
            ownerId: userId,
            sessionId: current.erenSessionId,
            reason: input.note || "Paused from Live Visual Cockpit.",
            skipBrowserSync: true,
            skipTaskSync: true,
          });
          if (s) {
            erenSynced = true;
            erenStatus = s.status;
          }
        } else if (input.command === "resume") {
          const res = await erenService.resumeErenSession({
            ownerId: userId,
            sessionId: current.erenSessionId,
            skipBrowserSync: true,
            skipTaskSync: true,
          });
          erenSynced = true;
          erenStatus = res.session.status;
        } else if (input.command === "stop") {
          const s = await erenService.cancelErenSession(
            userId,
            current.erenSessionId,
            { skipBrowserSync: true, skipTaskSync: true },
          );
          if (s) {
            erenSynced = true;
            erenStatus = s.status;
          }
        }
      } catch {
        // Linked Eren session may already be in terminal or incompatible state
      }
    }

    return {
      session: updatedSession,
      taskSynced,
      taskStatus,
      erenSynced,
      erenStatus,
    };
  }

  async reattachSession(
    userId: string,
    browserSessionId: string,
    policyOverride?: CloudBrowserPolicyOptions,
  ): Promise<{
    runtime: LiveSessionRuntime;
    rehydratedFromStorageState: boolean;
  }> {
    const existingRuntime = this.lifecycle.getRuntime(userId, browserSessionId);
    if (existingRuntime) {
      return { runtime: existingRuntime, rehydratedFromStorageState: false };
    }

    const row = await getSessionRowOwned(userId, browserSessionId);
    if (!row) {
      throw new Error(`Cloud Browser session '${browserSessionId}' not found.`);
    }
    if (row.status === "expired") {
      throw new CloudBrowserSessionExpiredError(browserSessionId);
    }
    if (row.status === "closed") {
      throw new Error(
        `Cloud Browser session '${browserSessionId}' is closed and cannot be reattached.`,
      );
    }
    if (new Date(row.expiresAt).getTime() <= Date.now()) {
      await updateSessionRow(userId, browserSessionId, { status: "expired" });
      throw new CloudBrowserSessionExpiredError(browserSessionId);
    }

    const storageState = await loadDecryptedStorageStateForSession({
      userId,
      browserSessionId,
      masterKeyOverride: this.masterKeyOverride,
    }).catch(() => null);

    const mergedPolicy: CloudBrowserPolicyOptions = {
      ...this.defaultPolicyOptions,
      ...policyOverride,
      allowedLocalOrigins:
        policyOverride?.allowedLocalOrigins ??
        this.defaultPolicyOptions.allowedLocalOrigins,
    };

    const viewport = resolveViewport({
      preset: "custom",
      width: row.viewportWidth,
      height: row.viewportHeight,
    });

    const runtime = await this.lifecycle.launchSessionRuntime({
      browserSessionId,
      userId,
      viewport,
      storageState,
      policyOptions: mergedPolicy,
      chromiumLauncher: this.chromiumLauncher,
      onPopupPage: async (rt, popupPage) => {
        await registerPopupPageAsTab(rt, popupPage);
      },
    });

    const persistedTabs = await listSessionTabs(userId, browserSessionId);
    const hasPersistedTabs = persistedTabs.length > 0;
    const tabsToRestore = hasPersistedTabs
      ? persistedTabs
      : [
          {
            id: `tab-restored`,
            browserSessionId,
            userId,
            tabIndex: 0,
            title: row.lastTitle || "Restored Tab",
            url: row.lastUrl || "about:blank",
            active: true,
            history: [],
            lastVisitedAt: new Date().toISOString(),
            closedAt: null,
            createdAt: new Date().toISOString(),
          },
        ];

    for (const tabSpec of tabsToRestore) {
      let safeUrl = "about:blank";
      if (tabSpec.url && tabSpec.url !== "about:blank") {
        const check = await validateBrowserNavigationUrl(
          tabSpec.url,
          mergedPolicy,
        );
        if (check.ok && check.normalizedUrl) {
          safeUrl = check.normalizedUrl;
        }
      }
      await createBrowserTab({
        runtime,
        initialUrl: safeUrl,
        activate: tabSpec.active || tabSpec.id === row.activeTabId,
        ...(hasPersistedTabs ? { tabIdOverride: tabSpec.id } : {}),
      });
    }

    await syncAllTabs(runtime);
    await captureThreeLayerObservation({
      runtime,
      store: this.observations,
      forceFresh: true,
      allowScreenshotCapture: row.liveObservationEnabled !== false,
      screenshotTtlMs: row.screenshotRetentionMs,
    });
    await updateSessionRow(userId, browserSessionId, {
      status: "active",
      recoveryCount: row.recoveryCount + 1,
      lastActivityAt: new Date(),
    });

    return {
      runtime,
      rehydratedFromStorageState: Boolean(storageState),
    };
  }

  async executeAction(
    userId: string,
    browserSessionId: string,
    request: BrowserActionRequest,
    options?: {
      policyOptions?: CloudBrowserPolicyOptions;
      isFixture?: boolean;
      onScreenshotBudgetCheck?: (estimatedBytes: number) => Promise<boolean> | boolean;
      onScreenshotCaptured?: (artifact: BrowserScreenshotArtifact) => Promise<void> | void;
    },
  ): Promise<BrowserActionResult> {
    const row = await getSessionRowOwned(userId, browserSessionId);
    if (!row) {
      throw new Error(`Cloud Browser session '${browserSessionId}' not found.`);
    }
    if (row.status === "expired") {
      throw new CloudBrowserSessionExpiredError(browserSessionId);
    }
    if (new Date(row.expiresAt).getTime() <= Date.now()) {
      await this.lifecycle.closeRuntime(browserSessionId, "closed").catch(() => undefined);
      await updateSessionRow(userId, browserSessionId, { status: "expired" });
      throw new CloudBrowserSessionExpiredError(browserSessionId);
    }
    if (row.status === "closed") {
      throw new Error(
        `Cloud Browser session '${browserSessionId}' is closed.`,
      );
    }
    if (row.status === "paused" && request.action !== "resume") {
      throw new Error(
        `Cloud Browser session '${browserSessionId}' is paused. Resume it before sending actions.`,
      );
    }

    const sessionRecord = toPublicSessionRecord(row);
    const currentActionCount =
      typeof sessionRecord.metadata.actionCount === "number"
        ? sessionRecord.metadata.actionCount
        : 0;
    const maxActions =
      options?.policyOptions?.maxActionsPerTask ??
      this.defaultPolicyOptions.maxActionsPerTask ??
      DEFAULT_MAX_ACTIONS_PER_TASK;
    if (currentActionCount >= maxActions) {
      throw new Error(
        `Cloud Browser action limit (${maxActions}) reached for session '${browserSessionId}'.`,
      );
    }

    const updatedMetaWithCount = {
      ...sessionRecord.metadata,
      actionCount: currentActionCount + 1,
    };

    const { runtime } = await this.reattachSession(
      userId,
      browserSessionId,
      options?.policyOptions,
    );

    const effectiveRequest: BrowserActionRequest =
      sessionRecord.liveObservationEnabled
        ? request
        : {
            ...request,
            allowScreenshotCapture: false,
          };

    this.liveStream.beginAction(userId, browserSessionId);
    let result: BrowserActionResult;
    try {
      result = await executeBrowserAction({
        runtime,
        request: effectiveRequest,
        store: this.observations,
        sessionMetadata: updatedMetaWithCount,
        pendingApproval: sessionRecord.pendingApproval,
        masterKeyOverride: this.masterKeyOverride,
        visionRunner: this.visionRunner,
        isFixture: options?.isFixture ?? Boolean(this.chromiumLauncher),
        onScreenshotBudgetCheck: options?.onScreenshotBudgetCheck,
        onScreenshotCaptured: options?.onScreenshotCaptured,
      });
    } finally {
      this.liveStream.endAction(userId, browserSessionId);
    }

    const latestRow = await getSessionRowOwned(userId, browserSessionId);
    const latestMeta =
      latestRow && latestRow.metadata && typeof latestRow.metadata === "object"
        ? { ...latestRow.metadata }
        : updatedMetaWithCount;
    latestMeta.actionCount = currentActionCount + 1;

    const updatedSession = await updateSessionRow(userId, browserSessionId, {
      lastActivityAt: new Date(),
      lastUrl: redactUrlSecrets(result.url),
      lastTitle: result.tabTitle,
      metadata: latestMeta,
      ...(result.observation?.screenshotId && sessionRecord.liveObservationEnabled
        ? { lastScreenshotId: result.observation.screenshotId }
        : {}),
    });

    // Emit authentic timeline events matching what actually occurred
    const primaryEventType = mapActionToTimelineEventType(request.action);
    await this.liveStream
      .emitTimelineEvent({
        userId,
        browserSessionId,
        taskId: sessionRecord.autonomyTaskId,
        tabId: result.tabId,
        eventType:
          result.status === "waiting_for_approval"
            ? "human_approval_requested"
            : result.status === "waiting_for_user"
              ? "human_handoff_requested"
              : !result.ok && result.status === "failed"
                ? "error"
                : primaryEventType,
        target: scrubUntrustedBrowserText(result.targetDescription || result.url, 240),
        result:
          result.approvalRequired?.reason ??
          result.handoffRequired?.message ??
          result.error ??
          result.verification.reason,
        verificationStatus: result.verification.status,
        screenshotId:
          sessionRecord.liveObservationEnabled
            ? (result.observation?.screenshotId ?? null)
            : null,
        durationMs: result.durationMs,
        overlay: result.overlay,
        metadata: {
          action: result.actionType,
          url: redactUrlSecrets(result.url),
          verified: result.verification.verified,
        },
      })
      .catch(() => undefined);

    if (
      result.ok &&
      result.verification.verified &&
      primaryEventType !== "action_verified" &&
      primaryEventType !== "screenshot_captured"
    ) {
      await this.liveStream
        .emitTimelineEvent({
          userId,
          browserSessionId,
          taskId: sessionRecord.autonomyTaskId,
          tabId: result.tabId,
          eventType: "action_verified",
          target: scrubUntrustedBrowserText(result.targetDescription || result.url, 240),
          result: result.verification.reason,
          verificationStatus: result.verification.status,
          screenshotId:
            sessionRecord.liveObservationEnabled
              ? (result.observation?.screenshotId ?? null)
              : null,
          durationMs: result.durationMs,
        })
        .catch(() => undefined);
    }

    const tabs = await getSessionTabsWithFallback(
      userId,
      browserSessionId,
      runtime,
    );
    if (updatedSession) {
      this.liveStream.broadcastSessionUpdate(userId, browserSessionId, {
        session: updatedSession,
        tabs,
        observation: result.observation ?? null,
      });
    }

    return result;
  }

  async pauseSession(
    userId: string,
    browserSessionId: string,
  ): Promise<CloudBrowserSessionRecord> {
    const row = await getSessionRowOwned(userId, browserSessionId);
    if (!row) {
      throw new Error(`Cloud Browser session '${browserSessionId}' not found.`);
    }
    const runtime = this.lifecycle.getRuntime(userId, browserSessionId);
    if (runtime) {
      const storageState = await runtime.context.storageState().catch(() => null);
      if (storageState) {
        await persistEncryptedStorageStateForSession({
          userId,
          browserSessionId,
          storageState,
          masterKeyOverride: this.masterKeyOverride,
        }).catch(() => undefined);
      }
      await this.lifecycle.closeRuntime(browserSessionId, "closed");
    }
    const updated = await updateSessionRow(userId, browserSessionId, {
      status: "paused",
      lastActivityAt: new Date(),
    });

    await this.liveStream
      .emitTimelineEvent({
        userId,
        browserSessionId,
        taskId: row.autonomyTaskId,
        tabId: row.activeTabId,
        eventType: "task_paused",
        target: redactUrlSecrets(row.lastUrl || "session"),
        result: "Session paused and encrypted browser state checkpointed.",
        verificationStatus: "REAL",
      })
      .catch(() => undefined);
    if (updated) {
      this.liveStream.broadcastSessionUpdate(userId, browserSessionId, {
        session: updated,
      });
    }
    return updated!;
  }

  async resumeSession(
    userId: string,
    browserSessionId: string,
    policyOptions?: CloudBrowserPolicyOptions,
  ): Promise<{
    session: CloudBrowserSessionRecord;
    tabs: CloudBrowserTabRecord[];
    observation: BrowserObservationSnapshot;
    rehydratedFromStorageState: boolean;
  }> {
    const row = await getSessionRowOwned(userId, browserSessionId);
    if (!row) {
      throw new Error(`Cloud Browser session '${browserSessionId}' not found.`);
    }
    if (row.status === "expired") {
      throw new CloudBrowserSessionExpiredError(browserSessionId);
    }
    if (new Date(row.expiresAt).getTime() <= Date.now()) {
      await updateSessionRow(userId, browserSessionId, { status: "expired" });
      throw new CloudBrowserSessionExpiredError(browserSessionId);
    }
    if (row.status === "closed") {
      throw new Error(
        `Cloud Browser session '${browserSessionId}' is closed.`,
      );
    }
    await updateSessionRow(userId, browserSessionId, { status: "active" });
    const { runtime, rehydratedFromStorageState } = await this.reattachSession(
      userId,
      browserSessionId,
      policyOptions,
    );
    const captured = await captureThreeLayerObservation({
      runtime,
      store: this.observations,
      forceFresh: true,
      allowScreenshotCapture: row.liveObservationEnabled !== false,
      screenshotTtlMs: row.screenshotRetentionMs,
    });
    const detail = await this.getSessionDetail(userId, browserSessionId);

    await this.liveStream
      .emitTimelineEvent({
        userId,
        browserSessionId,
        taskId: row.autonomyTaskId,
        tabId: detail!.session.activeTabId,
        eventType: "task_resumed",
        target: redactUrlSecrets(captured.observation.url),
        result: rehydratedFromStorageState
          ? "Session resumed with encrypted storage state restored."
          : "Session resumed cleanly.",
        verificationStatus: "REAL",
        screenshotId:
          detail!.session.liveObservationEnabled
            ? captured.observation.screenshotId
            : null,
      })
      .catch(() => undefined);

    this.liveStream.broadcastSessionUpdate(userId, browserSessionId, {
      session: detail!.session,
      tabs: detail!.tabs,
      observation: captured.observation,
    });

    return {
      session: detail!.session,
      tabs: detail!.tabs,
      observation: captured.observation,
      rehydratedFromStorageState,
    };
  }

  async decideApproval(
    userId: string,
    browserSessionId: string,
    decision: { approvalId: string; approve: boolean; note?: string },
  ): Promise<{
    session: CloudBrowserSessionRecord;
    actionResult?: BrowserActionResult;
  }> {
    const row = await getSessionRowOwned(userId, browserSessionId);
    if (!row) {
      throw new Error(`Cloud Browser session '${browserSessionId}' not found.`);
    }
    const record = toPublicSessionRecord(row);
    const pending = record.pendingApproval;
    if (!pending || pending.approvalId !== decision.approvalId) {
      throw new Error(
        `Pending approval '${decision.approvalId}' was not found on this session.`,
      );
    }

    if (!decision.approve) {
      const nextMeta = { ...record.metadata };
      delete nextMeta.pendingApproval;
      await updateSessionRow(userId, browserSessionId, {
        status: "active",
        metadata: {
          ...nextMeta,
          lastApprovalDecision: {
            approvalId: decision.approvalId,
            approved: false,
            note: decision.note ?? null,
            decidedAt: new Date().toISOString(),
          },
        },
      });
      const updated = await getSessionRowOwned(userId, browserSessionId);
      const updatedRecord = toPublicSessionRecord(updated!);
      await this.liveStream
        .emitTimelineEvent({
          userId,
          browserSessionId,
          taskId: updatedRecord.autonomyTaskId,
          tabId: updatedRecord.activeTabId,
          eventType: "action_verified",
          target: pending.targetDescription,
          result: `Consequential action rejected by user${decision.note ? `: ${decision.note}` : "."}`,
          verificationStatus: "REAL",
        })
        .catch(() => undefined);
      this.liveStream.broadcastSessionUpdate(userId, browserSessionId, {
        session: updatedRecord,
      });
      return { session: updatedRecord };
    }

    await updateSessionRow(userId, browserSessionId, {
      status: "active",
    });

    let actionResult: BrowserActionResult;
    try {
      actionResult = await this.executeAction(userId, browserSessionId, {
        ...pending.pendingRequest,
        approvedActionId: decision.approvalId,
      });
    } finally {
      const latestRow = await getSessionRowOwned(userId, browserSessionId);
      if (latestRow) {
        const latestMeta =
          latestRow.metadata && typeof latestRow.metadata === "object"
            ? { ...latestRow.metadata }
            : {};
        const curPending = latestMeta.pendingApproval as
          | { approvalId?: string }
          | undefined;
        if (!curPending || curPending.approvalId === decision.approvalId) {
          delete latestMeta.pendingApproval;
        }
        latestMeta.lastApprovalDecision = {
          approvalId: decision.approvalId,
          approved: true,
          note: decision.note ?? null,
          decidedAt: new Date().toISOString(),
        };
        await updateSessionRow(userId, browserSessionId, {
          metadata: latestMeta,
        });
      }
    }
    const updated = await getSessionRowOwned(userId, browserSessionId);
    const updatedRecord = toPublicSessionRecord(updated!);
    this.liveStream.broadcastSessionUpdate(userId, browserSessionId, {
      session: updatedRecord,
    });
    return { session: updatedRecord, actionResult };
  }

  async resumeFromHandoff(
    userId: string,
    browserSessionId: string,
    input?: { note?: string },
  ): Promise<{
    session: CloudBrowserSessionRecord;
    observation: BrowserObservationSnapshot;
  }> {
    const row = await getSessionRowOwned(userId, browserSessionId);
    if (!row) {
      throw new Error(`Cloud Browser session '${browserSessionId}' not found.`);
    }
    const record = toPublicSessionRecord(row);
    const nextMeta = { ...record.metadata };
    delete nextMeta.pendingHandoff;
    await updateSessionRow(userId, browserSessionId, {
      status: "active",
      metadata: {
        ...nextMeta,
        lastHandoffResolution: {
          note: input?.note ?? "User completed requested action.",
          resumedAt: new Date().toISOString(),
        },
      },
    });

    const { runtime } = await this.reattachSession(userId, browserSessionId);
    const captured = await captureThreeLayerObservation({
      runtime,
      store: this.observations,
      forceFresh: true,
      allowScreenshotCapture: record.liveObservationEnabled,
      screenshotTtlMs: record.screenshotRetentionMs,
    });
    const storageState = await runtime.context.storageState().catch(() => null);
    if (storageState) {
      await persistEncryptedStorageStateForSession({
        userId,
        browserSessionId,
        storageState,
        masterKeyOverride: this.masterKeyOverride,
      }).catch(() => undefined);
    }
    const updated = await getSessionRowOwned(userId, browserSessionId);
    const updatedRecord = toPublicSessionRecord(updated!);

    await this.liveStream
      .emitTimelineEvent({
        userId,
        browserSessionId,
        taskId: updatedRecord.autonomyTaskId,
        tabId: updatedRecord.activeTabId,
        eventType: "task_resumed",
        target: redactUrlSecrets(captured.observation.url),
        result: `Human handoff resolved: ${input?.note ?? "User completed requested action."}`,
        verificationStatus: "REAL",
        screenshotId: updatedRecord.liveObservationEnabled
          ? captured.observation.screenshotId
          : null,
      })
      .catch(() => undefined);

    this.liveStream.broadcastSessionUpdate(userId, browserSessionId, {
      session: updatedRecord,
      observation: captured.observation,
    });
    return {
      session: updatedRecord,
      observation: captured.observation,
    };
  }

  async closeSession(
    userId: string,
    browserSessionId: string,
  ): Promise<CloudBrowserSessionRecord | null> {
    const row = await getSessionRowOwned(userId, browserSessionId);
    if (!row) return null;
    const runtime = this.lifecycle.getRuntime(userId, browserSessionId);
    if (runtime) {
      const storageState = await runtime.context.storageState().catch(() => null);
      if (storageState) {
        await persistEncryptedStorageStateForSession({
          userId,
          browserSessionId,
          storageState,
          masterKeyOverride: this.masterKeyOverride,
        }).catch(() => undefined);
      }
      await this.lifecycle.closeRuntime(browserSessionId, "closed");
    }
    await this.observations.deleteDurableSessionArtifacts(userId, browserSessionId);
    await deleteTimelineScreenshotsRefsForSession(userId, browserSessionId);
    const closed = await updateSessionRow(userId, browserSessionId, {
      status: "closed",
      lastScreenshotId: null,
      closedAt: new Date(),
    });

    await this.liveStream
      .emitTimelineEvent({
        userId,
        browserSessionId,
        taskId: row.autonomyTaskId,
        tabId: row.activeTabId,
        eventType: "task_stopped",
        target: redactUrlSecrets(row.lastUrl || "session"),
        result: "Cloud Browser session terminated cleanly and runtime resources released.",
        verificationStatus: "REAL",
      })
      .catch(() => undefined);
    this.liveStream.onSessionClosed(userId, browserSessionId);
    return closed;
  }

  async getScreenshot(
    userId: string,
    browserSessionId: string,
    screenshotId?: string,
  ): Promise<BrowserScreenshotArtifact | null> {
    const row = await getSessionRowOwned(userId, browserSessionId);
    if (!row) return null;
    const targetId = screenshotId?.trim() || row.lastScreenshotId;
    if (!targetId) return null;
    const art = await this.observations.loadScreenshotAsync(
      userId,
      targetId,
      browserSessionId,
    );
    if (!art || (art.browserSessionId && art.browserSessionId !== browserSessionId)) {
      return null;
    }
    return art;
  }

  async purgeExpiredArtifacts(nowMs = Date.now()): Promise<number> {
    return this.observations.artifactStore.purgeExpired(nowMs);
  }

  async shutdownGracefully(): Promise<void> {
    await this.lifecycle.shutdownAll();
  }

  async getLatestObservation(
    userId: string,
    browserSessionId: string,
  ): Promise<BrowserObservationSnapshot | null> {
    const row = await getSessionRowOwned(userId, browserSessionId);
    if (!row) return null;
    const runtime = this.lifecycle.getRuntime(userId, browserSessionId);
    if (!runtime) return null;
    return this.observations.getLatestObservationForTab(
      browserSessionId,
      runtime.activeTabId,
    );
  }
}

export const defaultCloudBrowserManager = new CloudBrowserSessionManager();
