# Eren Autonomous Agent — End-to-End (E2E) Verification Report

**Tested Agent:** Eren (Cosmic Agent Autonomous Coding Engine)  
**Model Under Test:** `gemini-3.5-flash-lite` (via 8-key `round_robin` Key Vault rotation)  
**Test Environment:** Live Cosmic Agent Full-Stack App (`http://localhost:3000`, OS-jail runner + Live Sandboxed Preview Proxy + headless Chromium QA)  
**Verification Method:** Real end-to-end prompts executed through `/api/eren/sessions`, independent `node --test` execution, direct backend CRUD checks, and live headless Chromium DOM/console/interaction verification on every rendered preview.

> **Disclosure on Model & API Key Pool:** All 10 benchmark prompts were requested explicitly with **`gemini-3.5-flash-lite`**. When free-tier rate limits (`HTTP 429`) occurred across the **8-key Gemini `round_robin` pool** (all keys stored encrypted in Cosmic Key Vault; never exposed in logs or reports), Eren paused cleanly via `UserKeysExhaustedError` or rotated across healthy keys. One task (`P4`) triggered automatic fallback to `gemini-3.1-flash-lite` mid-run during sustained quota exhaustion.

---

## 1. Executive Summary & Overall Verdict

**Scorecard across 10 live tasks (3 Easy, 4 Medium, 3 Hard):**
- **Sessions Completed:** **10 / 10** (100% completion after platform bug fixes)
- **Full End-to-End Passes:** **4 / 10** (`P3`, `P5`, `P7`, `P10`)
- **Partial Passes (Core code works, but preview/sandbox/runtime edge-case failed):** **5 / 10** (`P1`, `P4`, `P6`, `P8`, `P9`)
- **Failed Live Preview:** **1 / 10** (`P2`)
- **Cumulative Benchmark Telemetry (10 final sessions):**
  - **Total Turns:** `154`
  - **Tool Calls:** `145` total (`129` succeeded, `16` failed — `89.0%` tool success rate)
  - **Total Tokens Consumed:** `4,924,406` (`4,851,793` input with `64.1%` prompt-cache hit rate; `72,613` output)

### Can Eren match Claude Code, OpenAI Codex, or Replit Agent?

**Honest Verdict:**
1. **Vs. OpenAI Codex (CLI/Cloud Coding Tasks):** **Already competitive for scoped engineering tasks** (`P3` bugfix, `P7` async scheduler + `node:test`, `P9` full-stack diagnosis). On focused algorithmic/backend code, `gemini-3.5-flash-lite` + Eren solved tasks in **21s–66s** with clean modular output and zero test regressions.
2. **Vs. Claude Code (Deep Multi-File Reasoning & Tool Discipline):** **Behind on turn efficiency and edge-case rigor.** Where Claude Code tends to batch edits and verify final state cleanly, `gemini-3.5-flash-lite` under Eren spent up to **39 turns / 1.49M tokens** on a single follow-up (`P6`), repeated failing `update_plan` / `run_functional_qa` calls, and missed explicit constraints like wrapping *every* `localStorage` call (`P8` line 521).
3. **Vs. Replit Agent (Integrated Hosting + Instant Working Preview):** **UI generation quality is strong, but Live Preview reliability has real platform/agent seams.** Eren consistently builds visually attractive interfaces (`P1`, `P5`, `P6`, `P8`, `P10`), yet **5 out of 8 UI/full-stack tasks** hit preview-specific failures:
   - Uncaught `SecurityError` inside Cosmic's `sandbox` (`allow-scripts` without `allow-same-origin`) preview iframe (`P1`, `P8`),
   - Root-relative `fetch('/api/...')` breaking inside subpath proxy `/api/eren/preview/:token/` (`P4`),
   - Hardcoded `npx serve -l 3000` / `-l 8080` mismatching Cosmic's assigned jail port (`P2`, `P6` -> `502 Dev server unreachable`),
   - Leaving the full-stack server stopped at completion so Cosmic Preview rendered `Index of /` (`P9`).

---

## 2. Live Workspace & Environment Evidence

![Cosmic Agent Workspace with Eren & Live Preview Dock](docs/screenshots/eren-e2e/00-workspace-eren-preview.png)
*Cosmic Agent running `e2e-05-expense-tracker` inside the split Workspace + Live Preview Dock.*

### Real Bugs Discovered & Fixed During Live E2E Setup
Testing Eren end-to-end with real user keys immediately exposed **two production bugs in Cosmic Agent** (fixed during verification before completing `P2–P10`):
1. **Modern `AQ.*` Gemini Keys Rejected by Key Vault (`artifacts/api-server/src/keys/key-vault-crypto.ts` & `redact-secrets.ts`):** Key Vault validation previously accepted only legacy `AIza...` prefixes, rejecting valid `AQ.Ab8RN6...` Gemini keys (`added: 0, invalid: 8`). Updated validation regex and secret-redaction patterns so all 8 keys validated `healthy` and remained masked in logs/traces.
2. **Retired Fallback Model Masked Rate Limits (`artifacts/api-server/src/eren/eren-gemini-client.ts`):** When `gemini-3.5-flash-lite` hit `429` across keys, fallback reached retired `gemini-2.5-flash-lite` (`HTTP 404`), throwing an unrecoverable model error instead of pausing cleanly for key cooldown (`UserKeysExhaustedError`). Fixed `generateTurn` and `groundedSearch` to preserve rate-limit/cooldown state across fallbacks.

---

## 3. Master Benchmark Table (`gemini-3.5-flash-lite`)

| ID | Difficulty | Task | Req / Effective Model | Time | Turns | Tools (Fail) | Total Tokens | Core Code Quality | Live Preview Verdict |
|---|---|---|---|---:|---:|---:|---:|---|---|
| **P1** | Easy | Single-file Pomodoro Timer | `3.5-flash-lite` / `3.5-flash-lite` | 91s | 9 | 8 (0) | 237,125 | Strong UI & timer | **Partial** (`localStorage` throws in sandbox) |
| **P2** | Easy | SaaS Landing Page (PulseMetric) | `3.5-flash-lite` / `3.5-flash-lite` | 55s* | 11 | 10 (1) | 348,848 | Tailwind `@import` CSS bug | **Fail** (`502 Dev server unreachable` on `:18852`) |
| **P3** | Easy | Bugfix `cart.mjs` + `node --test` | `3.5-flash-lite` / `3.5-flash-lite` | 45s | 7 | 7 (1) | 133,183 | Clean 3/3 tests pass | **Pass** (Verified CLI `3/3` in `178ms`) |
| **P4** | Medium | Full-Stack Notes & Bookmark API | `3.5-flash-lite` / **`3.1-flash-lite`** | 318s | 17 | 16 (4) | 351,158 | Clean CRUD + persistence | **Partial** (Direct `:34674` works; `/api/notes` fails in proxy) |
| **P5** | Medium | Expense Tracker + Live SVG Chart | `3.5-flash-lite` / `3.5-flash-lite` | 246s | 15 | 14 (1) | 536,015 | Safe `localStorage` + SVG | **Pass** (`0` console errors, interactive) |
| **P6** | Medium | Multi-Turn Follow-up on P2 (ROI + Theme) | `3.5-flash-lite` / `3.5-flash-lite` | 123s | 39 | 38 (3) | 1,495,704 | Fixed Tailwind + ROI works | **Partial** (Static render great; jail port mismatch `502`) |
| **P7** | Medium | Async Priority Scheduler + Unit Tests | `3.5-flash-lite` / `3.5-flash-lite` | 21s | 6 | 5 (0) | 114,888 | Concurrency/retry/abort | **Pass** (Verified CLI `5/5` in `355ms`) |
| **P8** | Hard | Kanban Board (DnD, Modal, Undo/Redo) | `3.5-flash-lite` / `3.5-flash-lite` | 497s | 15 | 14 (3) | 475,997 | Modal/Undo/Redo work | **Partial** (Uncaught `localStorage` on theme line 521) |
| **P9** | Hard | Diagnose & Fix Broken Full-Stack App | `3.5-flash-lite` / `3.5-flash-lite` | 66s | 16 | 15 (1) | 329,594 | Fixed all 4 bugs + `DELETE` | **Partial** (Direct works 100%; left server stopped -> `Index of /`) |
| **P10** | Hard | Pathfinding (A*/Dijkstra/BFS) & Sorting Viz | `3.5-flash-lite` / `3.5-flash-lite` | 224s | 19 | 18 (2) | 901,894 | Modular 4-file + 0 errors | **Pass** (Both tabs work; minor `$O(n\log n)$` raw text) |

*\*P2 had an initial 10-turn failed run (`213,748` tokens, exposed the `gemini-2.5-flash-lite` fallback bug) before the 11-turn verification pass shown above.*

---

## 4. Detailed Task-by-Task Verification & Screenshots

### P1 — Single-File Pomodoro Focus Timer (Easy) -> **PARTIAL PASS**
- **Prompt:** Build a single-file Pomodoro timer (`index.html`) with Work / Short Break / Long Break modes, Start/Pause/Reset controls, circular progress ring, and session counter.
- **What Eren Did:** Generated a clean, dark-mode `index.html` (`22.9 KB`) in 9 turns (`90.7s`, `237K` tokens), verified it with `start_process` + `preview_screenshot`, and stopped its preview process afterward so Cosmic served static preview cleanly.
- **Independent Chromium Review:**
  - Visually crisp (`PomoFlow`, `25:00`, glowing ring, clean spacing).
  - Clicking **Start** decremented `25:00 -> 24:58` and updated `<title>` dynamically (`24:58 — PomoFlow`).
  - **Bug Caught:** Line 229 called `localStorage.getItem('pomoflow_sessions')` without `try/catch`, throwing `SecurityError` inside Cosmic's sandboxed iframe (`allow-scripts` without `allow-same-origin`) and breaking **Short Break** mode switching in preview.

![P1 Pomodoro Timer Live Preview](docs/screenshots/eren-e2e/01-pomodoro.png)

---

### P2 — Multi-File SaaS Landing Page (`PulseMetric`) (Easy) -> **FAIL (Live Preview)**
- **Prompt:** Create a multi-file SaaS landing page (`index.html`, `styles.css`, `app.js`) with hero, features, Monthly/Annual pricing toggle, and FAQ accordion.
- **What Happened:**
  1. Initial run generated `index.html`, `styles.css`, and `app.js`, but hit the pre-fix fallback error at turn 10. In `styles.css`, Eren wrote `@import url('https://cdn.tailwindcss.com');` (invalid CSS — that CDN URL serves JavaScript) without a `<script>` tag in `index.html`.
  2. Verification pass (`54.9s`, `11` turns, `348.8K` tokens) launched `npx serve -l 3000` inside the OS jail. Because port `3000` was unavailable/remapped inside the sandbox (`18852`), `serve` bound to port `59874` instead, while Cosmic Preview routed traffic to `127.0.0.1:18852`.
- **Independent Chromium Review:** Opening Cosmic's live preview returned **HTTP `502 Bad Gateway` ("Dev server unreachable — Waiting for local dev server on 127.0.0.1:18852")**.

![P2 SaaS Landing 502 Dev Server Unreachable](docs/screenshots/eren-e2e/02-saas-landing.png)

---

### P3 — JavaScript Bugfix + `node --test` Verification (Easy) -> **PASS**
- **Prompt:** Diagnose and fix floating-point rounding, discount clamping, and invalid item edge cases in pre-seeded `cart.mjs` without altering `cart.test.mjs`.
- **What Eren Did:** Read both files, ran `node --test`, edited `cart.mjs` (`Number(total.toFixed(2))`, clamped `discountPercent` to `[0, 100]`, skipped non-numeric/negative `qty` or `price`), re-ran tests, and ran `review_changes` in **7 turns / 45.4s / 133.2K tokens**.
- **Independent Verification:** Executed `node --test cart.test.mjs` directly against workspace files -> **3 / 3 subtests PASS in `177.9ms`**.

---

### P4 — Full-Stack Note & Bookmark Manager (`http` + JSON Persistence) (Medium) -> **PARTIAL PASS**
- **Prompt:** Build `package.json`, `server.mjs`, `public/index.html` using built-in `node:http`, `notes.json` persistence, REST `GET`/`POST`/`DELETE /api/notes`, tag filtering, and verify API + UI.
- **What Eren Did:** Built clean zero-dependency ESM Node server (`server.mjs`, `7.6 KB`) with search, tag/type filters, `PUT` pin toggle, and JSON persistence. Hit quota cooldowns (1 pause/resume + fallback to `gemini-3.1-flash-lite`) and 4 failed UI/preview tools (`update_plan`, `preview_interact` x2, `preview_check`).
- **Independent Verification:**
  - **API CRUD via Preview Proxy:** `GET /api/notes` -> `200`, `POST /api/notes` -> `201`, tag filter `?tag=e2e` -> `1`, `DELETE /api/notes/:id` -> `200`. **Backend 100% functional.**
  - **Browser Preview Defect:** `public/index.html` used root-relative `fetch('/api/notes')`. Inside Cosmic's subpath preview (`/api/eren/preview/:token/`), requests escaped to `http://localhost:3000/api/notes` with `Origin: null` and failed CORS — showing an empty list in Cosmic Preview (`04-notes-api.png`), whereas direct access on the server's port (`127.0.0.1:34674`) worked cleanly with 0 console errors (`04-notes-api-direct.png`).

| Cosmic Sandboxed Subpath Preview (`fetch('/api/notes')` blocked) | Direct Server Port (`127.0.0.1:34674` — full CRUD works) |
|---|---|
| ![P4 Subpath Preview Issue](docs/screenshots/eren-e2e/04-notes-api.png) | ![P4 Direct Server Working UI](docs/screenshots/eren-e2e/04-notes-api-direct.png) |

---

### P5 — Expense & Budget Tracker + Live SVG Chart (Medium) -> **PASS**
- **Prompt:** Build `index.html`, `app.js`, `style.css` with add/delete transactions, live SVG category breakdown chart, search/category filter, `localStorage` persistence, KPIs, and CSV export.
- **What Eren Did:** Completed in 15 turns (`246.3s` incl. cooldown wait, `536K` tokens), creating all 3 files cleanly and wrapping **every** `localStorage` read/write in `try { ... } catch (e) {}`.
- **Independent Chromium Review:**
  - Rendered cleanly in Cosmic Preview with **0 console errors** (`18` SVG elements, sleek dark cards, crisp typography).
  - Adding `"Cloud GPU Server"` for `100` updated KPI cards live (`$3193.30 -> $3293.30`, `6 transactions`).
  - **Minor UX Note:** An `input` listener auto-switched `Expense -> Income` whenever a positive number was typed, overriding manual `Expense` selection. Also, Cosmic persisted a stale `session.error` cooldown string on the completed session record after successful resume.

![P5 Expense & Budget Tracker Live Preview](docs/screenshots/eren-e2e/05-expense-tracker.png)

---

### P6 — Multi-Turn Follow-Up: Fix Tailwind + Theme Toggle + ROI Calculator (Medium) -> **PARTIAL PASS**
- **Prompt (same `conversationId` as P2):** Fix Tailwind loading (`<script src="https://cdn.tailwindcss.com"></script>`), add persisted Dark/Light toggle, and add an interactive ROI Calculator (1–100 engineers, 1–200 deploys/wk).
- **What Eren Did:** Preserved context from P2, replaced the broken CSS `@import` with the Tailwind CDN script, added a navbar Dark/Light toggle, and built the ROI Calculator section. **Efficiency warning:** burned **39 turns (`1,495,704` tokens!)** via excessive incremental `search_files`/`read_file` loops, created/deleted temporary `roi-snippet.html`, and failed `run_functional_qa` twice.
- **Independent Verification:**
  - **Cosmic Preview:** STILL returned **`Dev server unreachable` (`502`)** because Eren ran `npx serve -l 8080` while Cosmic expected OS-jail port `19189` (`serve` bound `42600`).
  - **Direct Static HTTP Check:** Rendering the exact generated files statically passed with **0 console errors**, working Tailwind styling, working theme toggle, and dynamic ROI Calculator (`12 engineers` / `24 deploys/wk` -> `52 hours/mo`, `$6,500` saved).

| Cosmic Preview (`npx serve -l 8080` vs Jail Port `19189`) | Direct Render of P6 Generated Output (Hero + ROI Calculator) |
|---|---|
| ![P6 Cosmic Preview Unreachable](docs/screenshots/eren-e2e/06-saas-landing-followup.png) | ![P6 Rendered PulseMetric Hero](docs/screenshots/eren-e2e/06-saas-static-rendered.png) |

![P6 Interactive ROI Calculator Section](docs/screenshots/eren-e2e/06-roi-calculator.png)

---

### P7 — Priority-Queue & Rate-Limited Async Task Scheduler + Unit Tests (Medium) -> **PASS**
- **Prompt:** Implement `TaskScheduler` in `scheduler.mjs` (`maxConcurrency`, priority ordering, exponential backoff retries, `AbortSignal` cancellation) plus comprehensive `node:test` suite in `scheduler.test.mjs`.
- **What Eren Did:** **Fastest and cleanest run of the suite** — **20.5 seconds, 6 turns, 5 tool calls (0 failures), `114,888` tokens**.
- **Independent Verification:** Executed `node --test scheduler.test.mjs` -> **5 / 5 unit tests PASS in `355.3ms`** (concurrency limit, priority order, retry exhaustion, retry recovery, and abort cancellation).

---

### P8 — Kanban Task Board (`TaskFlow Pro`) (Hard) -> **PARTIAL PASS**
- **Prompt:** Build `index.html`, `styles.css`, `app.js` with 3 columns, HTML5 drag-and-drop + move controls, Create modal, live search, Undo/Redo history, and **`localStorage` wrapped in `try/catch` for sandboxed iframes**.
- **What Eren Did:** Built a polished Tailwind-styled Kanban UI (`15` turns, `476K` tokens, `497s` wall-clock including 2 rate-limit cooldown pauses).
- **Independent Chromium Review:**
  - Create modal (`#open-task-modal-btn`), task creation (`Deploy Eren E2E`), Undo (`#undo-btn`), Redo (`#redo-btn`), move arrows, and search filtering **all worked** (`created: true, undone: true, redone: true`).
  - **Explicit Constraint Miss:** Although `taskflow_tasks` calls were wrapped in `try/catch`, **line 521** (`const isDark = localStorage.getItem('taskflow_theme') === 'dark';`) was NOT wrapped -> throwing an **`Uncaught SecurityError`** on page load inside Cosmic's sandboxed preview.

| Initial Board (`08-kanban.png`) | After Create Task Modal + Undo/Redo Test |
|---|---|
| ![P8 Kanban Initial](docs/screenshots/eren-e2e/08-kanban.png) | ![P8 Kanban After Create](docs/screenshots/eren-e2e/08-kanban-after-create.png) |

---

### P9 — Diagnose & Fix Broken Full-Stack Task App (Hard) -> **PARTIAL PASS**
- **Prompt:** Fix pre-seeded broken `server.mjs` + `public/app.js` (`/tasks` vs `/api/tasks`, unparsed `body.title`, unimplemented `PATCH`, missing disk persistence, subpath relative `./api/tasks`), start server, and verify CRUD.
- **What Eren Did:** In **16 turns / 66s / 329.6K tokens**, diagnosed and fixed **every** seeded bug (`GET`/`POST` `/api/tasks`, `JSON.parse` + validation, `PATCH` toggle, `tasks.json` persistence, path-traversal guard, bonus `DELETE` endpoint + UI button, and preserved `./api/tasks` relative fetch URLs).
- **Independent Verification:**
  - **Cosmic Preview After Completion:** Because Eren stopped its `dev-server` process (`devServer.running = false`) and root has no `index.html`, opening Cosmic Preview showed **`Index of /`** (`09-broken-fullstack-fixed.png`) instead of the app!
  - **Running `node server.mjs` Directly:** Full end-to-end UI + REST CRUD (initial list -> create `"Verified E2E Fullstack Task"` -> toggle Done/Undo -> page reload persistence) **passed 100% with 0 console errors** (`09-broken-fullstack-direct.png`).

| Cosmic Preview (`devServer` Stopped -> `Index of /`) | Direct `node server.mjs` (Full CRUD + Persistence Works) |
|---|---|
| ![P9 Stopped DevServer Index](docs/screenshots/eren-e2e/09-broken-fullstack-fixed.png) | ![P9 Fixed Fullstack App](docs/screenshots/eren-e2e/09-broken-fullstack-direct.png) |

---

### P10 — Pathfinding & Sorting Algorithm Visualizer (`AlgoVerse`) (Hard) -> **PASS**
- **Prompt:** Build modular 4-file app (`index.html`, `styles.css`, `algorithms.js`, `main.js`) with Tab 1 (A*, Dijkstra, BFS, walls, Start/End, maze, speed, metrics) and Tab 2 (QuickSort, MergeSort, BubbleSort, size/speed controls).
- **What Eren Did:** Built clean, modular ES code (`55 KB` across 4 files) in **19 turns / 224s / 901.9K tokens** (`2` `run_functional_qa` retries resolved cleanly).
- **Independent Chromium Review:**
  - **0 console/page errors** directly inside Cosmic's sandboxed preview!
  - **Tab 1 (Pathfinding Grid):** Random maze + A* Search animated `208` visited nodes in `2.8 ms` with crisp Start/End/Wall/Visited/Path visualization.
  - **Tab 2 (Sorting Visualizer):** QuickSort animated live comparisons (`235`) and swaps (`125`) smoothly.
  - **Minor Polish Defect:** Dropdown labels rendered literal LaTeX strings (`Quick Sort ($O(n \log n)$)`).

| Tab 1 — A* Pathfinding Grid (`208` nodes, `2.8 ms`) | Tab 2 — QuickSort Bar Animation (`235` comps, `125` swaps) |
|---|---|
| ![P10 A* Pathfinding](docs/screenshots/eren-e2e/10-algo-pathfinding.png) | ![P10 QuickSort Animation](docs/screenshots/eren-e2e/10-algo-sorting.png) |

---

## 5. Architecture & Capability Comparison: Eren vs. Claude Code, Codex & Replit Agent

| Dimension | Eren (`gemini-3.5-flash-lite`) | Claude Code | OpenAI Codex | Replit Agent |
|---|---|---|---|---|
| **Scoped Code & Bugfixes (`P3, P7, P9`)** | **Strong** (21s–66s; 100% test/CRUD logic accuracy) | Best-in-class reasoning & minimal diffs | Very strong (fast test-driven loops) | Good |
| **UI Craft & Visual Polish (`P1, P5, P6, P8, P10`)** | **Strong** (modern dark/light systems, SVG charts, clean layout) | Good when guided | Minimalist unless prompted | **Very strong** (opinionated templates) |
| **Token & Turn Efficiency** | **Noisy** (`4.92M` tokens / `154` turns; `P6` took `39` turns; repeated `update_plan`) | **High** (disciplined tool batching) | **High** (concise tool calls) | Moderate |
| **Runtime / Preview Integration** | **Rough Seams** (static `npx serve -l <wrongPort>` causes `502`; stopped full-stack servers show `Index of /`; sandboxed `localStorage` leaks) | N/A (local terminal/editor) | N/A (sandboxed CLI/PR runner) | **Tight** (managed `.replit` port + persistent run button) |
| **Rate-Limit Resilience** | **Good (after fix)** — 8-key round-robin + cooldown pause/resume works reliably; free-tier bursts still stall multi-turn runs | Managed enterprise quota | Managed enterprise quota | Managed quota |
| **Self-QA Honesty (`run_functional_qa`)** | **Over-optimistic** — marked `P1, P2, P6, P8` "verified" despite `502` preview, raw LaTeX text, or uncaught `localStorage` `SecurityError` | Verified via user's real shell tests | Verified via real test suite exit codes | Verified in managed container |

---

## 6. High-Leverage Recommendations to Bring Eren to Top-Tier Parity

1. **Enforce Port Binding & Preview Lifecycle in `start_process` / Preview Proxy:** Never let agents run `npx serve -l 3000` or `-l 8080` on static projects, and auto-fall back to static serving when a `preview-server` child does not bind the allocated `PORT` (fixing `P2` and `P6`). For full-stack projects (`P9`), expose a one-click **"Start App"** or keep the validated dev server alive after completion instead of showing `Index of /`.
2. **Add Real Console/Network Failure Gates to `run_functional_qa`:** Automatically fail QA if Chromium logs any `Uncaught SecurityError`, HTTP `4xx/5xx` (like `502` or CORS errors on root-relative `/api/*` inside subpath proxies), or unrendered `$...$` syntax.
3. **Trim System/Tool Schema Bloat & Loop Guardrails (`P6` 39-turn fix):** High cache hit rate (`64.1%`) helped cost, but `16K–35K` input tokens per turn triggered simultaneous `429` bursts across all keys. Adding a max consecutive read/search budget and disabling redundant `update_plan` retries will cut latency and token burn by **40–60%**.
4. **System Prompt Sandboxed-Preview Rule:** Explicitly instruct Eren during code generation to:
   - Always wrap **all** `localStorage`/`sessionStorage` access in a shared `safeStorage` helper (`P1`, `P8`), and
   - Always use `./api/...` relative fetch paths in frontend apps served behind Cosmic's preview proxy (`P4`).
