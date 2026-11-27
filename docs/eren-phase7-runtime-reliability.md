# Eren Phase 7 — Runtime Reliability, Preview Infrastructure & Execution Efficiency

**Scope:** Preview process lifecycle (`artifacts/api-server/src/eren/eren-terminal.ts`, `eren-preview.ts`), sandbox-safe storage (`eren-safe-storage.ts`, `cosmic-agent/src/lib/safe-storage.ts`), preview-aware API routing (`eren-preview-url.ts`, `cosmic-agent/src/lib/preview-api-url.ts`), loop/cost/model-routing guardrails (`eren-service.ts`, `eren-types.ts`), strict Functional QA gates (`eren-browser.ts`, `eren-functional-qa.ts`, `eren-tools.ts`), API trace observability (`routes/eren.ts`), and Workspace UI telemetry (`eren-panel.tsx`, `eren-live-preview-panel.tsx`).

---

## 1. Root-Cause Reproduction Matrix (Issues A–D)

| ID | Defect Class | Baseline Evidence (`EREN_E2E_VERIFICATION.md`) | Root Cause in Codebase | Phase 7 Fix |
|---|---|---|---|---|
| **A** | Port mismatch / HTTP 502 / silent `Index of /` | **P2** (`npx serve -l 3000` bound `59874` while proxy targeted `:18852` -> `502`), **P6** (`npx serve -l 8080` -> `502`), **P9** (stopped dev server rendered `Index of /`) | `startProcessWithPort` picked a free OS-jail `PORT` but did not rewrite hardcoded ports/hosts in commands or verify TCP listening before reporting readiness; `eren-preview.ts` fell back to a directory listing at `/` when no build existed. | `prepareDevServerProcessCommand` injects `--port $PORT --host 127.0.0.1` (`-p $PORT -H 127.0.0.1` for Next, `-l tcp://127.0.0.1:$PORT` for `serve`); TCP pre-flight & listening probes + `detectListeningPortMismatch`; bounded auto-restart; orphan cleanup; root `/` returns structured HTTP `503` diagnostic HTML/JSON when no verified build/entry exists. |
| **B** | Sandboxed iframe `SecurityError` | **P1** (unwrapped `localStorage.getItem` broke Short Break mode), **P8** (`line 521` threw `Uncaught SecurityError` on startup) | Preview iframe uses `sandbox="allow-scripts allow-forms allow-modals allow-popups"` (intentionally omitting `allow-same-origin` for isolation). Any unguarded `localStorage`/`sessionStorage` call throws `SecurityError`. | Added `createSafeStorage` / `safeStorage` / `SAFE_STORAGE_SNIPPET` with `SecurityError` + `QuotaExceededError` + unavailable handling, honest `memory_fallback` reporting (`isPersistent() === false`), `sync()` on recovery, and `SANDBOX STORAGE POLICY:` in `EREN_SYSTEM_PROMPT`. |
| **C** | Incorrect frontend API routing in preview subpaths | **P4** (`fetch('/api/notes')` escaped `/api/eren/preview/:token/` to root `:3000/api/notes` with `Origin: null` CORS failure) | Root-relative `/api/*` escaped the preview subpath proxy, while globally replacing URLs with `./api` would break nested SPA routes (`/projects/42/...`). | Added `resolvePreviewApiUrl` (`eren-preview-url.ts`), injected `window.__EREN_PREVIEW_CONTEXT__` + `window.__EREN_RESOLVE_API_URL__` + wrapped `window.fetch` inside `injectPreviewConsoleBridge`, rejected cross-token escapes (`PreviewUrlSecurityError`), scoped internal headers in `resolvePreviewFetchHeaders`, and added `PREVIEW-AWARE API ROUTING POLICY:`. |
| **D** | Excessive tool loops, token burn & over-optimistic QA | **P6** (`39` turns, `1.49M` tokens, repeated `update_plan`/searches, 2 QA failures), **P1/P2/P6/P8** verified despite `502`/`SecurityError`, **P10** raw `$O(n \log n)$` | No guard against consecutive passive read/search streaks, overlapping range reads on unchanged files, or unchanged `update_plan` calls; QA lacked HTTP status `>=400`, `SecurityError`, empty-DOM, and visible LaTeX gates, and could stop ambiguously instead of surfacing `FAIL`/`BLOCKED`/`NOT_VERIFIED`. | Loop & cost guardrails (`loop_detected`, `budget_exceeded`), model capability & cost tracking, strict `FunctionalQaVerdict` (`PASS \| FAIL \| BLOCKED \| NOT_VERIFIED`), pre-flight dead-server check, `mathCheck` + HTTP status/console/DOM fail gates, and 3-attempt identical failure cap (`repeated_failure_limit_reached`). |

---

## 2. Preview Port & Process Lifecycle Reliability (`eren-terminal.ts`, `eren-preview.ts`)

- **Command & Port Normalization (`prepareDevServerProcessCommand`)**: Strips hardcoded `--port`/`-p`/`-l`/`--host` flags on Vite, Next, Astro, `serve`, `http-server`, `python -m http.server`, and package-manager dev scripts (`npm run dev`, `pnpm dev`, `yarn dev`), binding strictly to dynamic `$PORT` on `127.0.0.1`.
- **Duplicate Preview Guard & Port Probe**: `startProcessWithPort` prevents multiple `isPreviewServer` processes per `(ownerId, projectId)` and probes `127.0.0.1:$PORT` with `probeTcpPort` before spawning to catch stale port conflicts immediately.
- **Listening Verification & Mismatch Detection**: For server commands (`isLikelyServerCommand`), monitors readiness and checks process output with `detectListeningPortMismatch`; records `pid`, `state` (`starting | listening | restarting | stopped | crashed`), `healthStatus` (`starting | healthy | unhealthy | dead`), `exitCode`, `failureReason`, `restartCount`, and `lastRestartAt` into both active tracking and `ProcessLifecycleHistoryRecord` (`getLastProcessHistoryForProject`).
- **Bounded Auto-Restart & Orphan Cleanup**: `schedulePreviewAutoRestart` applies exponential backoff up to `maxRestarts` (skipped on explicit `stopRequested` or `PORT_MISMATCH`). `cleanupOrphanedPreviewProcesses` reaps orphaned preview servers when Eren sessions finish in `finally`.
- **Static Fallback Guardrails (`serveErenPreviewRequest`)**: Static fallback serves `index.html`, `dist/index.html`, `build/index.html`, `out/index.html`, or `public/index.html` only when a verified non-empty file exists. Root `/` never silently returns `200 Index of /`; instead it returns HTTP `503` with structured `PREVIEW_SERVER_CRASHED` / `PREVIEW_SERVER_STOPPED` / `PREVIEW_STATIC_FALLBACK_UNAVAILABLE` diagnostics and process log tails.

---

## 3. Sandbox-Safe Storage & Preview-Aware API URL Resolution

### `safeStorage` (`eren-safe-storage.ts`, `cosmic-agent/src/lib/safe-storage.ts`)
- Wraps `localStorage` and falls back cleanly to `sessionStorage` or an in-memory `Map` when storage throws `SecurityError` (e.g., sandboxed iframe without `allow-same-origin`), `QuotaExceededError`, or is unavailable.
- Exposes `get`, `set`, `remove`, `clear`, `keys`, `isPersistent`, `getStatus` (`"persistent" | "memory_fallback"`), `getLastError`, `getActiveBackend`, and `sync()` (which migrates dirty in-memory writes/deletions if persistent storage later becomes accessible).
- Never claims in-memory fallback is persistent (`set()` returns `false`, `isPersistent()` returns `false`).
- Sandbox CSP (`EREN_PREVIEW_SANDBOX = 'allow-scripts allow-forms allow-modals allow-popups'`) remains strictly hardened—`allow-same-origin` is never added.

### `resolvePreviewApiUrl` (`eren-preview-url.ts`, `cosmic-agent/src/lib/preview-api-url.ts`)
- Resolution priority: injected `window.__EREN_PREVIEW_CONTEXT__.previewBasePath` / `apiBase` -> active `/api/eren/preview/:token` extracted from `currentPathname` -> deployment `basePath` -> root `/`.
- Normalizes `./api/...` and `api/...` relative to app root (`/api/...` scoped under active preview/base prefix) so nested frontend routes like `/projects/42/settings` never request `/projects/42/api/...`.
- Preserves external URLs (`https://...`, `//`, `data:`, `blob:`) while blocking cross-token preview escapes with `PreviewUrlSecurityError` (`PREVIEW_URL_SCOPE_VIOLATION`).
- `resolvePreviewFetchHeaders` attaches `X-CSRF-Token` / `Authorization` only for internal relative requests, never leaking credentials to external origins.
- `injectPreviewConsoleBridge` injects `window.__EREN_PREVIEW_CONTEXT__`, `window.__EREN_RESOLVE_API_URL__`, and a scoped `window.fetch` wrapper for `/api/*` requests inside proxied/static preview HTML.

---

## 4. Loop Guardrails, Cost Tracking & Capability Compatibility (`eren-service.ts`, `eren-types.ts`)

- **System Prompt Policies (`EREN_SYSTEM_PROMPT`)**: Explicitly embeds `SANDBOX STORAGE POLICY:`, `PREVIEW-AWARE API ROUTING POLICY:`, and `EXECUTION EFFICIENCY POLICY:`.
- **Loop Detection (`session.errorCode = "loop_detected"`)**:
  - `identical_tool_call`: warns on repeated identical tool call + output, terminates if repeated again after warning.
  - `redundant_range_read`: detects overlapping/adjacent `read_file` line-range calls on an unchanged file.
  - `unchanged_plan_update`: detects consecutive `update_plan` calls with unchanged serialized steps.
  - `passive_read_search_streak`: warns and then terminates runs that execute consecutive read/search operations beyond `maxConsecutiveReadSearchOps` without editing, executing, or verifying.
- **Cost & Budget Guardrails (`session.errorCode = "budget_exceeded"`)**: Tracks per-turn `toolCallCount`, `estimatedCostUsd`, `modelRoutingDecisions`, and `recoveryAttempts`, halting cleanly when `maxTotalTokensBudget` or `maxEstimatedCostUsd` is reached.
- **Capability Validation**: Verifies vision, tool, and interactive browser compatibility against `model-router.ts` (`getCapabilitySpecForModelId`, `checkModelCapabilityRequirements`) before routing turns across Gemma, Flash-Lite, Vision, and Advanced models.

---

## 5. Strict Functional QA Gates & UI Observability (`eren-browser.ts`, `eren-functional-qa.ts`, `eren-panel.tsx`, `eren-live-preview-panel.tsx`)

- **Verdict Separation**: Every Functional QA report outputs an explicit `verdict`: `"PASS" | "FAIL" | "BLOCKED" | "NOT_VERIFIED"`. Missing Playwright/browser runners produce `"NOT_VERIFIED"` (never `"PASS"`).
- **Pre-Flight Server & Runtime Failure Gates**: Checks active preview dev server health before browser QA (failing with `ENVIRONMENT_FAILURE` if crashed/dead), fails any scenario on HTTP `>=400` (unless listed in `allowHttpStatuses`), `consoleErrors`/`pageErrors` (`SecurityError`, `Uncaught`), `failedRequests`, empty DOM, or unrendered LaTeX detected outside code/input elements (`domSummary.mathCheck.hasUnrenderedMath`).
- **Repeated Failure Cap**: Stops repair loops after 3 attempts on the same failure signature (`stop_reason = "repeated_failure_limit_reached"`).
- **API & UI Telemetry**:
  - `routes/eren.ts` computes `deriveSessionObservability` (`executionState`, `qaVerdict`, `toolCallCount`, `estimatedCostUsd`, `modelRoutingDecisions`, `recoveryAttempts`) across session/trace/conversation endpoints, and returns preview lifecycle fields on `/api/eren/preview/dev-server/start`.
  - `ErenLivePreviewPanel` displays live server state, health status, PID, exit code, restart count, last restart time, active route path, console error count, and crash diagnostic alerts (`data-testid="eren-devserver-lifecycle"`, `data-testid="eren-devserver-crash"`).
  - `ErenTranscriptView` and `FunctionalQaReportDisclosure` expose `State`, `QA` verdict (`data-testid="text-functional-qa-verdict"`), `Est. cost`, model routing decisions, and recovery attempts inside run details.

---

## 6. Verification Inventory & Known Boundaries

| Check / Suite | Classification | Verified Result | Notes |
|---|---|---|---|
| `npm run typecheck` | **REAL** | **PASS** (0 errors across all workspaces) | Includes `api-server`, `cosmic-agent`, `mockup-sandbox`, `scripts`, `lib/*`. |
| `npm run build` | **REAL** | **PASS** | Compiles Vite frontend bundle + `@workspace/api-server` bundle cleanly. |
| `eren-phase7-storage-url.test.mjs` | **REAL** | **5 / 5 PASS** | Exercises persistent storage, `SecurityError`, `QuotaExceededError`, startup recovery + `sync()`, root/nested/subpath/basePath URL resolution, and `PreviewUrlSecurityError`. |
| `eren-phase7-runtime.test.mjs` | **REAL (3) + FIXTURE (2)** | **5 / 5 PASS** | 3 REAL tests (`EREN_SYSTEM_PROMPT`, `prepareDevServerProcessCommand` + `detectListeningPortMismatch`, live HTTP preview server returning `503` vs `dist/index.html` + bridge injection) + 2 FIXTURE tests (mocked model loop/cost termination and mocked browser QA verdict/3-attempt cap). |
| `test:eren-panel` (`cosmic-agent`) | **REAL** (SSR React UI) | **24 / 24 PASS** | Covers Phase 7 `executionState`, `qaVerdict`, `estimatedCostUsd`, routing decisions, recovery attempts, plus existing trace/SSE/Titan/QA tests. |
| `test:eren-6b` (`cosmic-agent`) | **REAL** (SSR React UI) | **6 / 6 PASS** | Covers sandbox CSP (`no allow-same-origin`) plus Phase 7 dev-server lifecycle and crash diagnostics. |
| `test:eren-6a`, `test:memory-ui`, `test:narrative-run`, `test:agent-ui-foundation`, `test:cloud-browser-ui` | **REAL** (SSR/unit) | **18 / 18 PASS** (`6+3+4+2+3`) | Zero regressions across existing Eren/Cosmic UI suites. |
| Live P1–P10 Benchmark Re-run (Gemini + OS-Jail + Chromium) | **NOT VERIFIED** | Not executed in this container | Container lacks live user Gemini API keys / full P1–P10 live Chromium benchmark harness; see `/eren e2e varification1 fixed.md` for baseline vs verified coverage mapping. |
