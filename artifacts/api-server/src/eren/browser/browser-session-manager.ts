import crypto from "node:crypto";
import { executeBrowserAction } from "./browser-actions";
import {
  BrowserLifecycleManager,
  resolveViewport,
  type LiveSessionRuntime,
  type PlaywrightBrowserLike,
} from "./browser-lifecycle";
import {
  BrowserObservationStore,
  captureThreeLayerObservation,
} from "./browser-observation";
import {
  DEFAULT_MAX_ACTIONS_PER_TASK,
  DEFAULT_MAX_SESSIONS_PER_USER,
  DEFAULT_SESSION_TTL_MS,
  redactUrlSecrets,
  validateBrowserNavigationUrl,
} from "./browser-policy";
import {
  getSessionRowOwned,
  insertSessionRow,
  listRecentObservationsForSession,
  listSessionRowsForUser,
  listSessionTabs,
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
  BrowserObservationSnapshot,
  BrowserScreenshotArtifact,
  BrowserViewportPreset,
  CloudBrowserPolicyOptions,
  CloudBrowserSessionRecord,
  CloudBrowserTabRecord,
} from "./browser-types";
import type { VisionModelRunner } from "./browser-visual-grounding";

export interface OpenBrowserSessionInput {
  userId: string;
  projectId?: string;
  autonomyTaskId?: string | null;
  erenSessionId?: string | null;
  url?: string;
  viewportPreset?: BrowserViewportPreset;
  viewportWidth?: number;
  viewportHeight?: number;
  ttlMs?: number;
  idleTtlMs?: number;
  policyOptions?: CloudBrowserPolicyOptions;
}

export class CloudBrowserSessionManager {
  readonly lifecycle: BrowserLifecycleManager;
  readonly observations = new BrowserObservationStore();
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
    this.lifecycle = new BrowserLifecycleManager({
      onContextIdleReaped: async (userId, browserSessionId) => {
        const row = await getSessionRowOwned(userId, browserSessionId);
        if (row && row.status === "active") {
          await updateSessionRow(userId, browserSessionId, {
            status: "needs_reattach",
          });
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

    await insertSessionRow({
      id: browserSessionId,
      userId: input.userId,
      projectId: input.projectId || "default",
      autonomyTaskId: input.autonomyTaskId ?? null,
      erenSessionId: input.erenSessionId ?? null,
      viewportWidth: viewport.width,
      viewportHeight: viewport.height,
      ttlMs: input.ttlMs ?? DEFAULT_SESSION_TTL_MS,
      metadata: {
        viewportPreset: viewport.preset,
      },
    });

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

    const firstTab = await createBrowserTab({
      runtime,
      initialUrl: input.url?.trim() || "about:blank",
      activate: true,
    });

    const captured = await captureThreeLayerObservation({
      runtime,
      tab: firstTab.tab,
      store: this.observations,
      forceFresh: true,
    });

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
    return {
      session: toPublicSessionRecord(row!),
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
    if (row.status === "closed" || row.status === "expired") {
      throw new Error(
        `Cloud Browser session '${browserSessionId}' is ${row.status} and cannot be reattached.`,
      );
    }
    if (new Date(row.expiresAt).getTime() <= Date.now()) {
      await updateSessionRow(userId, browserSessionId, { status: "expired" });
      throw new Error(
        `Cloud Browser session '${browserSessionId}' has expired.`,
      );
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
    if (row.status === "closed" || row.status === "expired") {
      throw new Error(
        `Cloud Browser session '${browserSessionId}' is ${row.status}.`,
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

    const result = await executeBrowserAction({
      runtime,
      request,
      store: this.observations,
      sessionMetadata: updatedMetaWithCount,
      pendingApproval: sessionRecord.pendingApproval,
      masterKeyOverride: this.masterKeyOverride,
      visionRunner: this.visionRunner,
      isFixture: options?.isFixture ?? Boolean(this.chromiumLauncher),
      onScreenshotBudgetCheck: options?.onScreenshotBudgetCheck,
      onScreenshotCaptured: options?.onScreenshotCaptured,
    });

    const latestRow = await getSessionRowOwned(userId, browserSessionId);
    const latestMeta =
      latestRow && latestRow.metadata && typeof latestRow.metadata === "object"
        ? { ...latestRow.metadata }
        : updatedMetaWithCount;
    latestMeta.actionCount = currentActionCount + 1;

    await updateSessionRow(userId, browserSessionId, {
      lastActivityAt: new Date(),
      lastUrl: redactUrlSecrets(result.url),
      lastTitle: result.tabTitle,
      metadata: latestMeta,
      ...(result.observation?.screenshotId
        ? { lastScreenshotId: result.observation.screenshotId }
        : {}),
    });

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
    if (row.status === "closed" || row.status === "expired") {
      throw new Error(
        `Cloud Browser session '${browserSessionId}' is ${row.status}.`,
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
    });
    const detail = await this.getSessionDetail(userId, browserSessionId);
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
      return { session: toPublicSessionRecord(updated!) };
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
    return { session: toPublicSessionRecord(updated!), actionResult };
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
    return {
      session: toPublicSessionRecord(updated!),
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
    return updateSessionRow(userId, browserSessionId, {
      status: "closed",
      closedAt: new Date(),
    });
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
