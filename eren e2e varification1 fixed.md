# Eren Autonomous Agent — Phase 7 E2E Verification Fix Report

**Baseline Reference:** `/EREN_E2E_VERIFICATION.md` (10 baseline tasks `P1–P10`: `4` Pass, `5` Partial, `1` Fail; `154` turns, `145` tool calls, `4,924,406` tokens; `P6` single run consumed `39` turns / `1,495,704` tokens)  
**Target Architecture Doc:** `/docs/eren-phase7-runtime-reliability.md`

---

## 1. Root-Cause Remediation Summary (Baseline Issues A–D & P1–P10)

| Baseline Item | Baseline Symptom | Phase 7 Implementation | Verification Classification & Result |
|---|---|---|---|
| **P1** (Pomodoro) & **P8** (Kanban line 521) — **Issue B** | Unwrapped `localStorage` calls threw `SecurityError` inside `sandbox="allow-scripts allow-forms allow-modals allow-popups"` iframe (no `allow-same-origin`). | Added `createSafeStorage` / `safeStorage` / `SAFE_STORAGE_SNIPPET` (`eren-safe-storage.ts`, `cosmic-agent/src/lib/safe-storage.ts`) + `SANDBOX STORAGE POLICY:` in `EREN_SYSTEM_PROMPT`. Never loosens iframe sandbox. | **REAL (Unit)**: `4/4` storage tests pass in `eren-phase7-storage-url.test.mjs` (normal, `SecurityError`, `QuotaExceededError`, unavailable startup + `sync()`); prompt policy verified in `eren-phase7-runtime.test.mjs`. *Live Chromium LLM re-gen of P1/P8: NOT VERIFIED.* |
| **P2** (`PulseMetric` `-l 3000`) & **P6** (`-l 8080`) — **Issue A** | Hardcoded port flags caused `npx serve` to bind ephemeral/wrong ports (`59874`, `42600`) while preview proxy routed to OS-jail port (`18852`, `19189` -> `HTTP 502`). | `prepareDevServerProcessCommand` (`eren-terminal.ts`) strips hardcoded port/host flags and injects dynamic `$PORT` + `127.0.0.1`; `probeTcpPort` pre-flight check + listening verification + `detectListeningPortMismatch` + duplicate preview guard + bounded auto-restart + orphan cleanup. | **REAL (Unit + UI)**: `prepareDevServerProcessCommand` & mismatch detection pass in `eren-phase7-runtime.test.mjs`; lifecycle & crash telemetry pass in `test:eren-6b` (`6/6`). *Live OS-jail P2/P6 Chromium run: NOT VERIFIED.* |
| **P4** (Notes & Bookmark API) — **Issue C** | Root-relative `fetch('/api/notes')` escaped `/api/eren/preview/:token/` to `:3000/api/notes` with `Origin: null` CORS failure. | Added `resolvePreviewApiUrl` (`eren-preview-url.ts`, `cosmic-agent/src/lib/preview-api-url.ts`), injected `window.__EREN_PREVIEW_CONTEXT__` + `window.__EREN_RESOLVE_API_URL__` + `/api/` `fetch` wrapper in `injectPreviewConsoleBridge`, `PreviewUrlSecurityError` cross-token isolation, internal-only auth headers in `resolvePreviewFetchHeaders`, and `PREVIEW-AWARE API ROUTING POLICY:`. | **REAL (Unit + HTTP Bridge)**: `resolvePreviewApiUrl` passes across root, `/projects/42/settings` nested route, preview subpath, `basePath`, external URLs, cross-token blocks (`eren-phase7-storage-url.test.mjs`), and real HTTP preview HTML bridge test (`eren-phase7-runtime.test.mjs`). *Live P4 Chromium run: NOT VERIFIED.* |
| **P6** (39-turn / 1.49M token follow-up) — **Issue D** | Excessive `read_file`/`search_files` loops, repeated `update_plan`, and failed `run_functional_qa` retries burned `1,495,704` tokens. | Added `EXECUTION EFFICIENCY POLICY:`, loop guardrails (`identical_tool_call`, `redundant_range_read`, `unchanged_plan_update`, `passive_read_search_streak` -> `errorCode = "loop_detected"`), per-turn `toolCallCount` + `estimatedCostUsd` ceiling (`errorCode = "budget_exceeded"`), and 3-attempt QA signature cap (`repeated_failure_limit_reached`). | **FIXTURE (Loop/Cost/QA) + REAL (UI)**: Loop detection, cost ceiling, and 3-attempt QA cap pass in `eren-phase7-runtime.test.mjs`; `Execution state`, `Est. cost`, routing & recovery observability verified in `test:eren-panel` (`24/24`). *Live 39-turn Gemini benchmark replay: NOT VERIFIED.* |
| **P9** (Stopped full-stack server -> `Index of /`) — **Issue A** | Leaving `devServer` stopped with no root `index.html` silently rendered `200 Index of /`. | `serveErenPreviewRequest` (`eren-preview.ts`) serves static fallback only from verified non-empty entry/build files (`index.html`, `dist/index.html`, `build/index.html`, `out/index.html`, `public/index.html`) and returns explicit HTTP `503` diagnostic JSON/HTML (`PREVIEW_SERVER_CRASHED` / `PREVIEW_SERVER_STOPPED` / `PREVIEW_STATIC_FALLBACK_UNAVAILABLE`) on `/`. | **REAL (HTTP Server)**: Live `createErenPreviewHttpHandler` test verifies `503` + zero `Index of /` on empty workspace vs `200` + injected context on verified `dist/index.html` (`eren-phase7-runtime.test.mjs`). |
| **P10** & **QA Honesty (`P1, P2, P6, P8`)** — **Issue D** | `run_functional_qa` reported success despite HTTP `502`, `SecurityError`, or unrendered LaTeX (`$O(n \log n)$`). | Enforced explicit `FunctionalQaVerdict` (`PASS \| FAIL \| BLOCKED \| NOT_VERIFIED`), pre-flight dev-server crash/dead check (`ENVIRONMENT_FAILURE`), HTTP `>=400` fail gate, `consoleErrors`/`pageErrors`/empty-DOM fail gates, and `domSummary.mathCheck.hasUnrenderedMath` outside `<code>`/`<pre>`/`<textarea>`. | **FIXTURE (QA Engine) + REAL (UI)**: Strict verdict separation, HTTP `502`/`SecurityError`/unrendered LaTeX rejection, and `NOT_VERIFIED` enforcement pass in `eren-phase7-runtime.test.mjs`; verdict badge (`data-testid="text-functional-qa-verdict"`) passes in `test:eren-panel`. |
| **P3, P5, P7** (Baseline Passing Tasks) | Already passing in baseline. | Preserved existing terminal checks, static asset serving, and Model Router/Memory/MCP/Workflow subsystems untouched. | **REAL (Typecheck + Build + UI)**: Zero regressions across `npm run typecheck`, `npm run build`, and `48` cosmic-agent UI tests. |

---

## 2. Executed Verification Commands & Honest Scope

### Passed Checks
1. **Workspace TypeScript Check (`REAL`)**: `npm run typecheck` -> **PASS** (`0` errors across `@workspace/api-server`, `@workspace/cosmic-agent`, `@workspace/mockup-sandbox`, `@workspace/scripts`, and `lib/*`).
2. **Production Build (`REAL`)**: `npm run build` -> **PASS** (full Vite client + `@workspace/api-server` bundle).
3. **Phase 7 Storage & URL Resolution Suite (`REAL`)**: `artifacts/api-server/test/eren-phase7-storage-url.test.mjs` -> **5 / 5 PASS**.
4. **Phase 7 Runtime, Preview, Loop, Cost & QA Suite (`REAL` 3 + `FIXTURE` 2)**: `artifacts/api-server/test/eren-phase7-runtime.test.mjs` -> **5 / 5 PASS**.
5. **Cosmic Agent UI Suites (`REAL` React SSR)**:
   - `npm --workspace=@workspace/cosmic-agent run test:eren-panel` -> **24 / 24 PASS**
   - `npm --workspace=@workspace/cosmic-agent run test:eren-6b` -> **6 / 6 PASS**
   - `npm --workspace=@workspace/cosmic-agent run test:eren-6a` -> **6 / 6 PASS**
   - `npm --workspace=@workspace/cosmic-agent run test:memory-ui` -> **3 / 3 PASS**
   - `npm --workspace=@workspace/cosmic-agent run test:narrative-run` -> **4 / 4 PASS**
   - `npm --workspace=@workspace/cosmic-agent run test:agent-ui-foundation` -> **2 / 2 PASS**
   - `npm --workspace=@workspace/cosmic-agent run test:cloud-browser-ui` -> **3 / 3 PASS**

### Explicit Limitations (`NOT VERIFIED` in Container)
- **Live End-to-End Gemini + OS-Jail + Chromium Re-run of P1–P10:** Live multi-turn LLM generation with user Vault Gemini keys and full headless Chromium interaction across rebuilt `P1–P10` workspaces was **not re-executed** in this container; runtime behavior is backed by the targeted unit, live local HTTP preview, and fixture loop/QA tests listed above.
