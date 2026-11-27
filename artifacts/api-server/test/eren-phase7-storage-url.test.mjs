import assert from "node:assert/strict";
import test from "node:test";

import {
  PreviewUrlSecurityError,
  SAFE_STORAGE_SNIPPET,
  createSafeStorage,
  extractPreviewTokenPrefix,
  resolvePreviewApiUrl,
  resolvePreviewFetchHeaders,
} from "../test-dist/eren.mjs";

function makeMemoryStore(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    _data: data,
    getItem(k) {
      return data.has(k) ? data.get(k) : null;
    },
    setItem(k, v) {
      data.set(k, String(v));
    },
    removeItem(k) {
      data.delete(k);
    },
    clear() {
      data.clear();
    },
    get length() {
      return data.size;
    },
    key(idx) {
      return Array.from(data.keys())[idx] ?? null;
    },
  };
}

test("REAL: safeStorage operates persistently when browser storage is available", () => {
  const local = makeMemoryStore();
  const storage = createSafeStorage({
    keyPrefix: "app:",
    getStorage: (kind) => (kind === "localStorage" ? local : null),
  });

  assert.equal(storage.set("theme", "dark"), true);
  assert.equal(storage.get("theme"), "dark");
  assert.equal(local.getItem("app:theme"), "dark");
  assert.equal(storage.isPersistent(), true);
  assert.equal(storage.getStatus(), "persistent");
  assert.equal(storage.getActiveBackend(), "localStorage");
  assert.equal(storage.getLastError(), null);
  assert.deepEqual(storage.keys(), ["theme"]);

  storage.remove("theme");
  assert.equal(storage.get("theme"), null);
  assert.equal(local.getItem("app:theme"), null);

  storage.set("a", "1");
  storage.set("b", "2");
  storage.clear();
  assert.equal(storage.get("a"), null);
  assert.equal(storage.get("b"), null);
});

test("REAL: safeStorage handles SecurityError without crashing and reports honest memory_fallback", () => {
  const secErrStorage = {
    getItem() {
      const e = new Error("Failed to read the 'localStorage' property from 'Window': The document is sandboxed and lacks the 'allow-same-origin' flag.");
      e.name = "SecurityError";
      throw e;
    },
    setItem() {
      const e = new Error("The operation is insecure.");
      e.name = "SecurityError";
      throw e;
    },
    removeItem() {
      const e = new Error("SecurityError");
      e.name = "SecurityError";
      throw e;
    },
    clear() {
      const e = new Error("SecurityError");
      e.name = "SecurityError";
      throw e;
    },
  };

  const storage = createSafeStorage({
    getStorage: () => secErrStorage,
  });

  // Startup read + writes must never throw
  assert.equal(storage.get("session"), null);
  assert.equal(storage.set("draft", "hello"), false);
  assert.equal(storage.get("draft"), "hello");
  assert.equal(storage.isPersistent(), false);
  assert.equal(storage.getStatus(), "memory_fallback");
  assert.equal(storage.getActiveBackend(), "memory");
  assert.equal(storage.getLastError(), "SecurityError");

  storage.remove("draft");
  assert.equal(storage.get("draft"), null);
  assert.match(SAFE_STORAGE_SNIPPET, /createSafeStorage/);
});

test("REAL: safeStorage handles QuotaExceededError and falls back to sessionStorage or memory", () => {
  const quotaErrStorage = {
    getItem() {
      return null;
    },
    setItem() {
      const e = new Error("QuotaExceededError: DOM Exception 22");
      e.name = "QuotaExceededError";
      throw e;
    },
    removeItem() {},
    clear() {},
  };

  // Both backends quota-exhausted -> memory fallback
  const memFallback = createSafeStorage({
    getStorage: () => quotaErrStorage,
  });
  assert.equal(memFallback.set("big", "payload"), false);
  assert.equal(memFallback.get("big"), "payload");
  assert.equal(memFallback.isPersistent(), false);
  assert.equal(memFallback.getLastError(), "QuotaExceededError");

  // localStorage quota full, sessionStorage available -> falls over cleanly
  const session = makeMemoryStore();
  const sessionFallback = createSafeStorage({
    getStorage: (kind) => (kind === "localStorage" ? quotaErrStorage : session),
  });
  assert.equal(sessionFallback.set("draft", "ok"), true);
  assert.equal(sessionFallback.getActiveBackend(), "sessionStorage");
  assert.equal(sessionFallback.isPersistent(), true);
});

test("REAL: safeStorage handles unavailable storage on startup and preserves writes via sync() when storage recovers", () => {
  let available = false;
  const recoveredStore = makeMemoryStore();

  const storage = createSafeStorage({
    keyPrefix: "notes:",
    getStorage: (kind) => (available && kind === "localStorage" ? recoveredStore : null),
  });

  // App startup without persistent storage
  assert.equal(storage.get("token"), null);
  assert.equal(storage.isPersistent(), false);
  assert.equal(storage.getLastError(), "StorageUnavailable");

  assert.equal(storage.set("note-1", "buy milk"), false);
  assert.equal(storage.set("note-2", "ship phase 7"), false);
  assert.equal(storage.get("note-1"), "buy milk");
  assert.equal(storage.getStatus(), "memory_fallback");

  // Persistent storage becomes available again -> sync() preserves fallback data
  available = true;
  const syncRes = storage.sync();
  assert.equal(syncRes.persistent, true);
  assert.equal(syncRes.syncedCount, 2);
  assert.equal(syncRes.remainingFallbackKeys, 0);
  assert.equal(recoveredStore.getItem("notes:note-1"), "buy milk");
  assert.equal(recoveredStore.getItem("notes:note-2"), "ship phase 7");
  assert.equal(storage.isPersistent(), true);
  assert.equal(storage.getStatus(), "persistent");
});

test("REAL: resolvePreviewApiUrl resolves root, nested routes, preview subpaths, basePath, and external URLs accurately", () => {
  // 1. Root application route
  assert.equal(
    resolvePreviewApiUrl("/api/tasks", { currentPathname: "/" }),
    "/api/tasks",
  );

  // 2. Nested frontend route (MUST NOT produce /projects/42/api/tasks when resolving ./api/tasks)
  assert.equal(
    resolvePreviewApiUrl("./api/tasks", { currentPathname: "/projects/42/settings" }),
    "/api/tasks",
  );
  assert.equal(
    resolvePreviewApiUrl("api/tasks?status=open#list", { currentPathname: "/projects/42/settings" }),
    "/api/tasks?status=open#list",
  );

  // 3. Preview token subpath from injected previewBasePath or currentPathname
  const tokCtx = {
    previewBasePath: "/api/eren/preview/tok123.sig456",
    currentPathname: "/api/eren/preview/tok123.sig456/projects/42",
  };
  assert.equal(
    resolvePreviewApiUrl("/api/tasks?limit=10", tokCtx),
    "/api/eren/preview/tok123.sig456/api/tasks?limit=10",
  );
  assert.equal(
    resolvePreviewApiUrl("./api/tasks", tokCtx),
    "/api/eren/preview/tok123.sig456/api/tasks",
  );
  // Idempotent when already scoped to active token
  assert.equal(
    resolvePreviewApiUrl("/api/eren/preview/tok123.sig456/api/tasks", tokCtx),
    "/api/eren/preview/tok123.sig456/api/tasks",
  );

  // 4. Production basePath deployment without double-prefixing
  assert.equal(
    resolvePreviewApiUrl("/api/health", { basePath: "/cosmic", currentPathname: "/cosmic/runs/1" }),
    "/cosmic/api/health",
  );
  assert.equal(
    resolvePreviewApiUrl("/cosmic/api/health", { basePath: "/cosmic" }),
    "/cosmic/api/health",
  );

  // 5. External & special URLs pass through untouched
  assert.equal(resolvePreviewApiUrl("https://api.example.com/v1/items", tokCtx), "https://api.example.com/v1/items");
  assert.equal(resolvePreviewApiUrl("data:text/plain;base64,SGk=", tokCtx), "data:text/plain;base64,SGk=");

  // 6. Reserved preview control routes are NOT misclassified as token prefixes
  assert.equal(extractPreviewTokenPrefix("/api/eren/preview/token"), null);
  assert.equal(extractPreviewTokenPrefix("/api/eren/preview/tok123.sig456/index.html")?.token, "tok123.sig456");

  // 7. Cross-token escape attempts are rejected with PreviewUrlSecurityError
  assert.throws(
    () => resolvePreviewApiUrl("/api/eren/preview/other999.sig/api/secrets", tokCtx),
    PreviewUrlSecurityError,
  );
  assert.throws(
    () => resolvePreviewApiUrl("https://app.local/api/eren/preview/other999.sig/api/secrets", tokCtx),
    PreviewUrlSecurityError,
  );

  // 8. Auth/CSRF headers attached for internal relative URLs only (never leaked to external origins)
  const internalHdrs = resolvePreviewFetchHeaders("/api/tasks", undefined, {
    csrfToken: "csrf-1",
    authToken: "jwt-2",
  });
  assert.equal(internalHdrs.get("X-CSRF-Token"), "csrf-1");
  assert.equal(internalHdrs.get("Authorization"), "Bearer jwt-2");

  const externalHdrs = resolvePreviewFetchHeaders("https://thirdparty.example/hook", undefined, {
    csrfToken: "csrf-1",
    authToken: "jwt-2",
  });
  assert.equal(externalHdrs.get("X-CSRF-Token"), null);
  assert.equal(externalHdrs.get("Authorization"), null);
});
