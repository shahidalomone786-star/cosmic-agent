export type SafeStorageBackendKind = "localStorage" | "sessionStorage" | "memory";

export type SafeStorageStatus = "persistent" | "memory_fallback";

export type SafeStorageErrorKind =
  | "SecurityError"
  | "QuotaExceededError"
  | "StorageUnavailable"
  | "UnknownError"
  | null;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  clear(): void;
  readonly length?: number;
  key?(index: number): string | null;
}

export interface SafeStorageOptions {
  preferredBackend?: "localStorage" | "sessionStorage";
  keyPrefix?: string;
  getStorage?: (kind: "localStorage" | "sessionStorage") => StorageLike | null | undefined;
}

export interface SafeStorageAdapter {
  get(key: string): string | null;
  set(key: string, value: string): boolean;
  remove(key: string): void;
  clear(): void;
  keys(): string[];
  isPersistent(): boolean;
  getStatus(): SafeStorageStatus;
  getLastError(): SafeStorageErrorKind;
  getActiveBackend(): SafeStorageBackendKind;
  sync(): {
    syncedCount: number;
    persistent: boolean;
    remainingFallbackKeys: number;
  };
}

function classifyStorageError(err: unknown): SafeStorageErrorKind {
  if (!err || typeof err !== "object") {
    const msg = String(err ?? "");
    if (/securityerror|sandbox|allow-same-origin|access is denied/i.test(msg)) {
      return "SecurityError";
    }
    if (/quota|exceeded|ns_error_dom_quota_reached/i.test(msg)) {
      return "QuotaExceededError";
    }
    return "StorageUnavailable";
  }
  const rec = err as { name?: unknown; code?: unknown; message?: unknown };
  const name = typeof rec.name === "string" ? rec.name : "";
  const msg = typeof rec.message === "string" ? rec.message : "";
  const code = typeof rec.code === "number" ? rec.code : undefined;

  if (
    name === "SecurityError" ||
    code === 18 ||
    /securityerror|sandboxed|allow-same-origin|access is denied/i.test(`${name} ${msg}`)
  ) {
    return "SecurityError";
  }
  if (
    name === "QuotaExceededError" ||
    name === "NS_ERROR_DOM_QUOTA_REACHED" ||
    code === 22 ||
    code === 1014 ||
    /quota|exceeded/i.test(`${name} ${msg}`)
  ) {
    return "QuotaExceededError";
  }
  return "UnknownError";
}

function defaultGetStorage(kind: "localStorage" | "sessionStorage"): StorageLike | null {
  try {
    const g = globalThis as {
      localStorage?: StorageLike;
      sessionStorage?: StorageLike;
      window?: {
        localStorage?: StorageLike;
        sessionStorage?: StorageLike;
      };
    };
    const host = g.window ?? g;
    const candidate = kind === "localStorage" ? host.localStorage : host.sessionStorage;
    if (!candidate || typeof candidate.getItem !== "function" || typeof candidate.setItem !== "function") {
      return null;
    }
    return candidate;
  } catch {
    return null;
  }
}

export function createSafeStorage(options: SafeStorageOptions = {}): SafeStorageAdapter {
  const preferred = options.preferredBackend ?? "localStorage";
  const prefix = options.keyPrefix ?? "";
  const resolver = options.getStorage ?? defaultGetStorage;

  const memoryMap = new Map<string, string>();
  const dirtyMemoryKeys = new Set<string>();
  const deletedPendingKeys = new Set<string>();
  let clearedPending = false;
  let lastError: SafeStorageErrorKind = null;
  let lastBackend: SafeStorageBackendKind = "memory";
  let lastWritePersistent = false;

  const fullKey = (key: string) => `${prefix}${key}`;

  const resolveWorkingStorage = (): { storage: StorageLike; kind: "localStorage" | "sessionStorage" } | null => {
    const order: Array<"localStorage" | "sessionStorage"> =
      preferred === "localStorage"
        ? ["localStorage", "sessionStorage"]
        : ["sessionStorage", "localStorage"];

    for (const kind of order) {
      try {
        const candidate = resolver(kind);
        if (!candidate) {
          lastError = lastError ?? "StorageUnavailable";
          continue;
        }
        const probeKey = `__eren_safe_probe__${prefix}`;
        candidate.setItem(probeKey, "1");
        candidate.removeItem(probeKey);
        return { storage: candidate, kind };
      } catch (err) {
        lastError = classifyStorageError(err);
      }
    }
    return null;
  };

  const syncIntoPersistent = (): {
    syncedCount: number;
    persistent: boolean;
    remainingFallbackKeys: number;
  } => {
    const resolved = resolveWorkingStorage();
    if (!resolved) {
      lastBackend = "memory";
      lastWritePersistent = false;
      return {
        syncedCount: 0,
        persistent: false,
        remainingFallbackKeys: dirtyMemoryKeys.size,
      };
    }

    let syncedCount = 0;
    try {
      if (clearedPending) {
        if (!prefix) {
          resolved.storage.clear();
        } else if (typeof resolved.storage.length === "number" && typeof resolved.storage.key === "function") {
          const toDelete: string[] = [];
          for (let i = 0; i < resolved.storage.length; i += 1) {
            const k = resolved.storage.key(i);
            if (k && k.startsWith(prefix)) toDelete.push(k);
          }
          for (const k of toDelete) {
            resolved.storage.removeItem(k);
          }
        }
        clearedPending = false;
      }

      for (const delKey of Array.from(deletedPendingKeys)) {
        resolved.storage.removeItem(fullKey(delKey));
        deletedPendingKeys.delete(delKey);
      }

      for (const dirtyKey of Array.from(dirtyMemoryKeys)) {
        const val = memoryMap.get(dirtyKey);
        if (val === undefined) {
          dirtyMemoryKeys.delete(dirtyKey);
          continue;
        }
        resolved.storage.setItem(fullKey(dirtyKey), val);
        dirtyMemoryKeys.delete(dirtyKey);
        syncedCount += 1;
      }

      lastBackend = resolved.kind;
      lastWritePersistent = true;
      lastError = null;
      return {
        syncedCount,
        persistent: true,
        remainingFallbackKeys: 0,
      };
    } catch (err) {
      lastError = classifyStorageError(err);
      lastBackend = "memory";
      lastWritePersistent = false;
      return {
        syncedCount,
        persistent: false,
        remainingFallbackKeys: dirtyMemoryKeys.size,
      };
    }
  };

  return {
    get(key: string): string | null {
      if (deletedPendingKeys.has(key)) {
        return null;
      }
      if (dirtyMemoryKeys.has(key) && memoryMap.has(key)) {
        // Attempt opportunistic migration if persistent storage is back
        syncIntoPersistent();
        return memoryMap.get(key) ?? null;
      }
      const resolved = resolveWorkingStorage();
      if (resolved) {
        if (clearedPending || dirtyMemoryKeys.size > 0 || deletedPendingKeys.size > 0) {
          syncIntoPersistent();
        }
        try {
          const val = resolved.storage.getItem(fullKey(key));
          lastBackend = resolved.kind;
          lastWritePersistent = true;
          lastError = null;
          if (val !== null) {
            memoryMap.set(key, val);
            return val;
          }
        } catch (err) {
          lastError = classifyStorageError(err);
        }
      }
      lastBackend = "memory";
      lastWritePersistent = false;
      return memoryMap.get(key) ?? null;
    },

    set(key: string, value: string): boolean {
      const normalized = String(value);
      memoryMap.set(key, normalized);
      deletedPendingKeys.delete(key);

      const resolved = resolveWorkingStorage();
      if (resolved) {
        try {
          if (clearedPending || dirtyMemoryKeys.size > 0 || deletedPendingKeys.size > 0) {
            syncIntoPersistent();
          }
          resolved.storage.setItem(fullKey(key), normalized);
          dirtyMemoryKeys.delete(key);
          lastBackend = resolved.kind;
          lastWritePersistent = dirtyMemoryKeys.size === 0;
          lastError = null;
          return true;
        } catch (err) {
          lastError = classifyStorageError(err);
        }
      }

      dirtyMemoryKeys.add(key);
      lastBackend = "memory";
      lastWritePersistent = false;
      return false;
    },

    remove(key: string): void {
      memoryMap.delete(key);
      dirtyMemoryKeys.delete(key);
      const resolved = resolveWorkingStorage();
      if (resolved) {
        try {
          resolved.storage.removeItem(fullKey(key));
          deletedPendingKeys.delete(key);
          lastBackend = resolved.kind;
          lastWritePersistent = true;
          lastError = null;
          return;
        } catch (err) {
          lastError = classifyStorageError(err);
        }
      }
      deletedPendingKeys.add(key);
      lastBackend = "memory";
      lastWritePersistent = false;
    },

    clear(): void {
      memoryMap.clear();
      dirtyMemoryKeys.clear();
      deletedPendingKeys.clear();
      const resolved = resolveWorkingStorage();
      if (resolved) {
        try {
          if (!prefix) {
            resolved.storage.clear();
          } else if (typeof resolved.storage.length === "number" && typeof resolved.storage.key === "function") {
            const toDelete: string[] = [];
            for (let i = 0; i < resolved.storage.length; i += 1) {
              const k = resolved.storage.key(i);
              if (k && k.startsWith(prefix)) toDelete.push(k);
            }
            for (const k of toDelete) {
              resolved.storage.removeItem(k);
            }
          }
          clearedPending = false;
          lastBackend = resolved.kind;
          lastWritePersistent = true;
          lastError = null;
          return;
        } catch (err) {
          lastError = classifyStorageError(err);
        }
      }
      clearedPending = true;
      lastBackend = "memory";
      lastWritePersistent = false;
    },

    keys(): string[] {
      const result = new Set<string>(memoryMap.keys());
      const resolved = resolveWorkingStorage();
      if (resolved && typeof resolved.storage.length === "number" && typeof resolved.storage.key === "function") {
        try {
          for (let i = 0; i < resolved.storage.length; i += 1) {
            const raw = resolved.storage.key(i);
            if (!raw || raw.startsWith("__eren_safe_probe__")) continue;
            if (!prefix || raw.startsWith(prefix)) {
              const stripped = prefix ? raw.slice(prefix.length) : raw;
              if (!deletedPendingKeys.has(stripped)) {
                result.add(stripped);
              }
            }
          }
        } catch (err) {
          lastError = classifyStorageError(err);
        }
      }
      return Array.from(result);
    },

    isPersistent(): boolean {
      if (dirtyMemoryKeys.size > 0 || clearedPending || deletedPendingKeys.size > 0) {
        return false;
      }
      const resolved = resolveWorkingStorage();
      return Boolean(resolved) && (lastWritePersistent || lastError === null);
    },

    getStatus(): SafeStorageStatus {
      return this.isPersistent() ? "persistent" : "memory_fallback";
    },

    getLastError(): SafeStorageErrorKind {
      return lastError;
    },

    getActiveBackend(): SafeStorageBackendKind {
      return this.isPersistent() ? lastBackend : "memory";
    },

    sync() {
      return syncIntoPersistent();
    },
  };
}

export const safeStorage: SafeStorageAdapter = createSafeStorage({ preferredBackend: "localStorage" });

export const SAFE_STORAGE_SNIPPET = `
export function createSafeStorage(preferredBackend = "localStorage") {
  const memory = new Map();
  let persistent = false;
  function tryBackend(kind) {
    try {
      const store = window[kind];
      if (!store) return null;
      const probe = "__safe_storage_probe__";
      store.setItem(probe, "1");
      store.removeItem(probe);
      return store;
    } catch {
      return null;
    }
  }
  function getStore() {
    return tryBackend(preferredBackend) || tryBackend(preferredBackend === "localStorage" ? "sessionStorage" : "localStorage");
  }
  return {
    get(key) {
      const store = getStore();
      if (store) {
        try {
          const val = store.getItem(key);
          persistent = true;
          if (val !== null) return val;
        } catch {}
      }
      persistent = false;
      return memory.get(key) ?? null;
    },
    set(key, value) {
      const v = String(value);
      memory.set(key, v);
      const store = getStore();
      if (store) {
        try {
          store.setItem(key, v);
          persistent = true;
          return true;
        } catch {}
      }
      persistent = false;
      return false;
    },
    remove(key) {
      memory.delete(key);
      const store = getStore();
      if (store) {
        try { store.removeItem(key); } catch {}
      }
    },
    clear() {
      memory.clear();
      const store = getStore();
      if (store) {
        try { store.clear(); } catch {}
      }
    },
    isPersistent() {
      return persistent && Boolean(getStore());
    },
  };
}
`.trim();
