import crypto from "node:crypto";
import {
  and,
  asc,
  db,
  eq,
  inArray,
  isNull,
  lt,
  mobileAutonomyTasksTable,
  or,
  type MobileAutonomyTaskStatus,
} from "@workspace/db";
import { logger } from "../lib/logger";
import type { MobileAutonomyTaskRecord } from "./types";
import {
  advanceMobileAutonomyTask,
  appendTaskEvent,
  getOwnedTaskRow,
  saveTaskCheckpoint,
  toTaskRecord,
} from "./task-engine";

export const DEFAULT_WORKER_LEASE_MS = 45_000;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 12_000;
export const DEFAULT_WORKER_POLL_MS = 2_000;
export const DEFAULT_MAX_RECOVERY_ATTEMPTS = 5;

const CLAIMABLE_STATUSES: MobileAutonomyTaskStatus[] = [
  "CREATED",
  "CHECKPOINTED",
  "RECOVERY_PENDING",
];

const LEASE_ACTIVE_STATUSES: MobileAutonomyTaskStatus[] = [
  "RUNNING",
  "PLANNING",
  "VERIFYING",
  "RECOVERY_PENDING",
];

export interface ClaimedTaskLease {
  task: MobileAutonomyTaskRecord;
  workerId: string;
  leaseToken: string;
  leaseExpiresAt: string;
}

export async function claimTaskById(
  taskId: string,
  workerId: string,
  leaseMs = DEFAULT_WORKER_LEASE_MS,
): Promise<ClaimedTaskLease | null> {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + Math.max(500, leaseMs));
  const leaseToken = `lease-${crypto.randomUUID()}`;

  const updated = await db
    .update(mobileAutonomyTasksTable)
    .set({
      workerId,
      leaseToken,
      leaseExpiresAt: expiresAt,
      lastHeartbeatAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(mobileAutonomyTasksTable.id, taskId),
        inArray(mobileAutonomyTasksTable.status, CLAIMABLE_STATUSES),
        or(
          isNull(mobileAutonomyTasksTable.leaseExpiresAt),
          lt(mobileAutonomyTasksTable.leaseExpiresAt, now),
        ),
      ),
    )
    .returning();

  const row = updated[0];
  if (!row) return null;

  return {
    task: toTaskRecord(row),
    workerId,
    leaseToken,
    leaseExpiresAt: expiresAt.toISOString(),
  };
}

export async function claimNextEligibleTask(
  workerId: string,
  leaseMs = DEFAULT_WORKER_LEASE_MS,
): Promise<ClaimedTaskLease | null> {
  const now = new Date();
  const candidates = await db
    .select()
    .from(mobileAutonomyTasksTable)
    .where(
      and(
        inArray(mobileAutonomyTasksTable.status, CLAIMABLE_STATUSES),
        or(
          isNull(mobileAutonomyTasksTable.leaseExpiresAt),
          lt(mobileAutonomyTasksTable.leaseExpiresAt, now),
        ),
      ),
    )
    .orderBy(asc(mobileAutonomyTasksTable.updatedAt))
    .limit(10);

  for (const candidate of candidates) {
    // Only auto-claim tasks queued for background or checkpointed/recovery execution
    const claimed = await claimTaskById(candidate.id, workerId, leaseMs);
    if (claimed) return claimed;
  }
  return null;
}

export async function renewTaskLease(
  taskId: string,
  leaseToken: string,
  workerId: string,
  leaseMs = DEFAULT_WORKER_LEASE_MS,
): Promise<boolean> {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + Math.max(500, leaseMs));
  const updated = await db
    .update(mobileAutonomyTasksTable)
    .set({
      leaseExpiresAt: expiresAt,
      lastHeartbeatAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(mobileAutonomyTasksTable.id, taskId),
        eq(mobileAutonomyTasksTable.leaseToken, leaseToken),
        eq(mobileAutonomyTasksTable.workerId, workerId),
      ),
    )
    .returning();
  return updated.length > 0;
}

export async function releaseTaskLease(
  taskId: string,
  leaseToken: string,
): Promise<boolean> {
  const updated = await db
    .update(mobileAutonomyTasksTable)
    .set({
      workerId: null,
      leaseToken: null,
      leaseExpiresAt: null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(mobileAutonomyTasksTable.id, taskId),
        eq(mobileAutonomyTasksTable.leaseToken, leaseToken),
      ),
    )
    .returning();
  return updated.length > 0;
}

export async function sweepExpiredTaskLeases(options?: {
  maxRecoveryAttempts?: number;
  nowMs?: number;
}): Promise<{ recoveredTaskIds: string[]; failedTaskIds: string[] }> {
  const nowMs = options?.nowMs ?? Date.now();
  const nowDate = new Date(nowMs);
  const maxRecovery =
    options?.maxRecoveryAttempts ?? DEFAULT_MAX_RECOVERY_ATTEMPTS;

  const expiredRows = await db
    .select()
    .from(mobileAutonomyTasksTable)
    .where(
      and(
        inArray(mobileAutonomyTasksTable.status, LEASE_ACTIVE_STATUSES),
        lt(mobileAutonomyTasksTable.leaseExpiresAt, nowDate),
      ),
    )
    .limit(50);

  const recoveredTaskIds: string[] = [];
  const failedTaskIds: string[] = [];

  for (const row of expiredRows) {
    if (!row.leaseExpiresAt) continue;
    // Step 1: Atomically mark RECOVERY_PENDING so two sweepers do not double-recover
    const pendingRows = await db
      .update(mobileAutonomyTasksTable)
      .set({
        status: "RECOVERY_PENDING",
        updatedAt: nowDate,
      })
      .where(
        and(
          eq(mobileAutonomyTasksTable.id, row.id),
          inArray(mobileAutonomyTasksTable.status, LEASE_ACTIVE_STATUSES),
          lt(mobileAutonomyTasksTable.leaseExpiresAt, nowDate),
        ),
      )
      .returning();

    const claimed = pendingRows[0];
    if (!claimed) continue;

    const nextRecoveryCount = (claimed.recoveryCount ?? 0) + 1;
    const deadlineExceeded = nowMs > new Date(claimed.deadlineAt).getTime();
    const recoveryExhausted = nextRecoveryCount > maxRecovery;

    if (deadlineExceeded || recoveryExhausted) {
      const reason = deadlineExceeded
        ? "Task lease expired past execution deadline."
        : `Exceeded maximum crash recovery attempts (${maxRecovery}).`;
      await db
        .update(mobileAutonomyTasksTable)
        .set({
          status: "FAILED",
          recoveryCount: nextRecoveryCount,
          error: reason,
          workerId: null,
          leaseToken: null,
          leaseExpiresAt: null,
          completedAt: nowDate,
          updatedAt: nowDate,
        })
        .where(eq(mobileAutonomyTasksTable.id, claimed.id));

      await appendTaskEvent({
        taskId: claimed.id,
        userId: claimed.userId,
        type: "lease_recovery_failed",
        channel: claimed.executionChannel,
        status: "FAILED",
        message: reason,
      });
      const failedRow = await getOwnedTaskRow(claimed.userId, claimed.id);
      if (failedRow) {
        await saveTaskCheckpoint(toTaskRecord(failedRow), "RECOVERY_FAILED");
      }
      failedTaskIds.push(claimed.id);
      continue;
    }

    await db
      .update(mobileAutonomyTasksTable)
      .set({
        status: "CHECKPOINTED",
        recoveryCount: nextRecoveryCount,
        workerId: null,
        leaseToken: null,
        leaseExpiresAt: null,
        error: `Worker lease expired (crash/stall suspected); safely checkpointed for recovery #${nextRecoveryCount}.`,
        updatedAt: nowDate,
      })
      .where(eq(mobileAutonomyTasksTable.id, claimed.id));

    const recoveredRow = await getOwnedTaskRow(claimed.userId, claimed.id);
    if (recoveredRow) {
      const rec = toTaskRecord(recoveredRow);
      await appendTaskEvent({
        taskId: rec.id,
        userId: rec.userId,
        type: "lease_expired_recovered",
        channel: rec.executionChannel,
        status: "CHECKPOINTED",
        message: `Recovered expired worker lease (recovery #${nextRecoveryCount}) and checkpointed task.`,
        payload: { recoveryCount: nextRecoveryCount },
      });
      await saveTaskCheckpoint(rec, `LEASE_EXPIRY_RECOVERY_${nextRecoveryCount}`);
    }
    recoveredTaskIds.push(claimed.id);
  }

  return { recoveredTaskIds, failedTaskIds };
}

export interface AutonomyWorkerOptions {
  workerId?: string;
  leaseMs?: number;
  heartbeatIntervalMs?: number;
  pollIntervalMs?: number;
  concurrency?: number;
  maxRecoveryAttempts?: number;
}

export class MobileAutonomyBackgroundWorker {
  private readonly workerId: string;
  private running = false;
  private pollTimer: NodeJS.Timeout | null = null;
  private tickInFlight = false;
  private activeControllers = new Map<string, AbortController>();
  private activePromises = new Set<Promise<void>>();
  private lastTickAt: string | null = null;
  private processedCount = 0;
  private recoveredCount = 0;
  private options: Required<AutonomyWorkerOptions>;

  constructor(options?: AutonomyWorkerOptions) {
    this.workerId =
      options?.workerId || `bg-worker-${crypto.randomUUID().slice(0, 8)}`;
    this.options = {
      workerId: this.workerId,
      leaseMs: options?.leaseMs ?? DEFAULT_WORKER_LEASE_MS,
      heartbeatIntervalMs:
        options?.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS,
      pollIntervalMs: options?.pollIntervalMs ?? DEFAULT_WORKER_POLL_MS,
      concurrency: Math.max(1, Math.min(8, options?.concurrency ?? 2)),
      maxRecoveryAttempts:
        options?.maxRecoveryAttempts ?? DEFAULT_MAX_RECOVERY_ATTEMPTS,
    };
  }

  getStatus() {
    return {
      running: this.running,
      workerId: this.workerId,
      activeTaskIds: Array.from(this.activeControllers.keys()),
      lastTickAt: this.lastTickAt,
      processedCount: this.processedCount,
      recoveredCount: this.recoveredCount,
    };
  }

  start(options?: AutonomyWorkerOptions): void {
    if (options) {
      this.options = {
        ...this.options,
        ...options,
      };
    }
    if (this.running) return;
    this.running = true;
    this.pollTimer = setInterval(() => {
      void this.tickOnce();
    }, this.options.pollIntervalMs);
    this.pollTimer.unref?.();
    logger.info(
      { workerId: this.workerId, pollMs: this.options.pollIntervalMs },
      "Started Mobile Autonomy durable background worker.",
    );
  }

  wake(): void {
    if (!this.running) return;
    void this.tickOnce();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    for (const ctrl of this.activeControllers.values()) {
      ctrl.abort();
    }
    if (this.activePromises.size > 0) {
      await Promise.allSettled(Array.from(this.activePromises));
    }
  }

  async tickOnce(overrideOptions?: Partial<AutonomyWorkerOptions>): Promise<{
    sweptRecovered: number;
    claimedTaskIds: string[];
  }> {
    if (this.tickInFlight) {
      return { sweptRecovered: 0, claimedTaskIds: [] };
    }
    this.tickInFlight = true;
    this.lastTickAt = new Date().toISOString();
    const claimedTaskIds: string[] = [];
    let sweptRecovered = 0;

    try {
      const leaseMs = overrideOptions?.leaseMs ?? this.options.leaseMs;
      const concurrency =
        overrideOptions?.concurrency ?? this.options.concurrency;
      const maxRecoveryAttempts =
        overrideOptions?.maxRecoveryAttempts ?? this.options.maxRecoveryAttempts;

      const swept = await sweepExpiredTaskLeases({ maxRecoveryAttempts });
      sweptRecovered = swept.recoveredTaskIds.length;
      this.recoveredCount += sweptRecovered;

      const availableSlots = Math.max(
        0,
        concurrency - this.activeControllers.size,
      );
      for (let i = 0; i < availableSlots; i += 1) {
        const claimed = await claimNextEligibleTask(this.workerId, leaseMs);
        if (!claimed) break;
        claimedTaskIds.push(claimed.task.id);

        const controller = new AbortController();
        this.activeControllers.set(claimed.task.id, controller);

        const execPromise = this.executeClaimedTask(
          claimed,
          controller,
          leaseMs,
        ).finally(() => {
          this.activeControllers.delete(claimed.task.id);
          this.activePromises.delete(execPromise);
        });
        this.activePromises.add(execPromise);
      }

      if (this.activePromises.size > 0 && !this.running) {
        await Promise.allSettled(Array.from(this.activePromises));
      }
    } finally {
      this.tickInFlight = false;
    }

    return { sweptRecovered, claimedTaskIds };
  }

  private async executeClaimedTask(
    claimed: ClaimedTaskLease,
    controller: AbortController,
    leaseMs: number,
  ): Promise<void> {
    const heartbeatMs = Math.max(
      200,
      Math.min(this.options.heartbeatIntervalMs, Math.floor(leaseMs / 3)),
    );
    const heartbeatTimer = setInterval(() => {
      void renewTaskLease(
        claimed.task.id,
        claimed.leaseToken,
        this.workerId,
        leaseMs,
      ).catch(() => undefined);
    }, heartbeatMs);
    heartbeatTimer.unref?.();

    try {
      await advanceMobileAutonomyTask({
        userId: claimed.task.userId,
        taskId: claimed.task.id,
        workerId: this.workerId,
        leaseToken: claimed.leaseToken,
        abortSignal: controller.signal,
        enableRetryBackoff: true,
      });
      this.processedCount += 1;
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      logger.warn(
        { err, taskId: claimed.task.id, workerId: this.workerId },
        "Background worker task execution threw unexpected error",
      );
      try {
        const currentRow = await getOwnedTaskRow(
          claimed.task.userId,
          claimed.task.id,
        );
        if (currentRow && LEASE_ACTIVE_STATUSES.includes(currentRow.status)) {
          const nextRecovery = (currentRow.recoveryCount ?? 0) + 1;
          const exhausted = nextRecovery > this.options.maxRecoveryAttempts;
          const now = new Date();
          const prevHistory = Array.isArray(currentRow.metadata?.recoveryHistory)
            ? (currentRow.metadata?.recoveryHistory as string[])
            : [];
          const nextStatus: MobileAutonomyTaskStatus = exhausted
            ? "FAILED"
            : "CHECKPOINTED";
          await db
            .update(mobileAutonomyTasksTable)
            .set({
              status: nextStatus,
              recoveryCount: nextRecovery,
              error: errorMessage,
              workerId: null,
              leaseToken: null,
              leaseExpiresAt: null,
              metadata: {
                ...(currentRow.metadata ?? {}),
                escalateNextAttempt: true,
                recoveryHistory: [
                  ...prevHistory,
                  `Worker crash #${nextRecovery}: ${errorMessage}`,
                ].slice(-12),
              },
              ...(exhausted ? { completedAt: now } : {}),
              updatedAt: now,
            })
            .where(eq(mobileAutonomyTasksTable.id, currentRow.id));

          await appendTaskEvent({
            taskId: currentRow.id,
            userId: currentRow.userId,
            type: "worker_execution_crashed",
            channel: currentRow.executionChannel,
            status: nextStatus,
            message: exhausted
              ? `Task failed after exceeding max worker recovery attempts (${this.options.maxRecoveryAttempts}): ${errorMessage}`
              : `Worker execution crashed (${errorMessage}); checkpointed for recovery attempt ${nextRecovery}.`,
            payload: {
              workerId: this.workerId,
              recoveryCount: nextRecovery,
            },
          });

          const updatedRow = await getOwnedTaskRow(
            claimed.task.userId,
            claimed.task.id,
          );
          if (updatedRow) {
            await saveTaskCheckpoint(
              toTaskRecord(updatedRow),
              exhausted ? "CRASH_RECOVERY_EXHAUSTED" : "CRASH_CHECKPOINTED",
            );
          }
        }
      } catch (recoveryErr) {
        logger.warn(
          { err: recoveryErr, taskId: claimed.task.id },
          "Failed to checkpoint crashed worker task",
        );
      }
    } finally {
      clearInterval(heartbeatTimer);
      await releaseTaskLease(claimed.task.id, claimed.leaseToken).catch(
        () => undefined,
      );
    }
  }
}

export const defaultMobileAutonomyWorker = new MobileAutonomyBackgroundWorker();

export function startMobileAutonomyWorker(
  options?: AutonomyWorkerOptions,
): void {
  defaultMobileAutonomyWorker.start(options);
}

export async function stopMobileAutonomyWorker(): Promise<void> {
  await defaultMobileAutonomyWorker.stop();
}

export function wakeMobileAutonomyWorker(): void {
  defaultMobileAutonomyWorker.wake();
}

export async function runWorkerTickOnce(
  options?: Partial<AutonomyWorkerOptions>,
): Promise<{ sweptRecovered: number; claimedTaskIds: string[] }> {
  return defaultMobileAutonomyWorker.tickOnce(options);
}

export function getWorkerStatus() {
  return defaultMobileAutonomyWorker.getStatus();
}
