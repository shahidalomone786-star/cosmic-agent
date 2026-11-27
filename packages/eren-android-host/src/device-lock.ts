/**
 * Copyright 2026 Google LLC
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 *
 * Adapted for Eren from google/artemis (commit 351ca8422f7b5b54e80a9c1ce03a222e02415b6b):
 * - artemis/runtime/device_lock.py
 */

export interface DeviceLockAcquisitionOptions {
  owner?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/**
 * Per-device FIFO execution queue and exclusive lock.
 * Guarantees two concurrent tasks never interleave observations or gestures on the same Android serial.
 */
export class DeviceLockQueue {
  private readonly queues = new Map<string, Promise<void>>();
  private readonly activeOwners = new Map<string, string>();
  private readonly pendingCounts = new Map<string, number>();

  isLocked(deviceKey: string): boolean {
    return this.activeOwners.has(deviceKey);
  }

  getActiveOwner(deviceKey: string): string | null {
    return this.activeOwners.get(deviceKey) ?? null;
  }

  getQueueDepth(deviceKey: string): number {
    return this.pendingCounts.get(deviceKey) ?? 0;
  }

  async runExclusive<T>(
    deviceKey: string,
    fn: () => Promise<T>,
    options?: DeviceLockAcquisitionOptions,
  ): Promise<T> {
    if (options?.signal?.aborted) {
      throw new Error(`Aborted before acquiring device lock for '${deviceKey}'.`);
    }

    const owner = options?.owner ?? "eren-task";
    this.pendingCounts.set(deviceKey, (this.pendingCounts.get(deviceKey) ?? 0) + 1);

    const prev = this.queues.get(deviceKey) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.catch(() => undefined).then(() => current);
    this.queues.set(deviceKey, chained);

    try {
      await waitWithTimeoutAndAbort(prev, deviceKey, options?.timeoutMs, options?.signal);
      if (options?.signal?.aborted) {
        throw new Error(`Aborted while waiting for device lock on '${deviceKey}'.`);
      }
      this.activeOwners.set(deviceKey, owner);
      return await fn();
    } finally {
      if (this.activeOwners.get(deviceKey) === owner) {
        this.activeOwners.delete(deviceKey);
      }
      const remaining = Math.max(0, (this.pendingCounts.get(deviceKey) ?? 1) - 1);
      if (remaining === 0) {
        this.pendingCounts.delete(deviceKey);
      } else {
        this.pendingCounts.set(deviceKey, remaining);
      }
      release();
      if (this.queues.get(deviceKey) === chained) {
        this.queues.delete(deviceKey);
      }
    }
  }
}

async function waitWithTimeoutAndAbort(
  prev: Promise<void>,
  deviceKey: string,
  timeoutMs?: number,
  signal?: AbortSignal,
): Promise<void> {
  const waiters: Array<Promise<void>> = [prev.catch(() => undefined)];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;

  if (typeof timeoutMs === "number" && timeoutMs > 0) {
    waiters.push(
      new Promise<void>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Timed out after ${timeoutMs}ms waiting for lock on '${deviceKey}'.`));
        }, timeoutMs);
      }),
    );
  }

  if (signal) {
    waiters.push(
      new Promise<void>((_resolve, reject) => {
        onAbort = () => {
          reject(new Error(`Aborted waiting for lock on '${deviceKey}'.`));
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    );
  }

  try {
    await Promise.race(waiters);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}
