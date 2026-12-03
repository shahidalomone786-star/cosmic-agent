# Eren Phase 13 — Root-Cause Quality & Deep Engineering Audit

**Project:** Cosmic Agent (`artifacts/api-server`, `artifacts/cosmic-agent`)  
**Primary Runtime:** Eren (`artifacts/api-server/src/eren/`)  
**Audit Scope:** `eren-service.ts`, `eren-types.ts`, `eren-tools.ts`, `eren-tools-7b.ts`, `model-router.ts`, system prompt assembly, `deepwork/*`, `eren-titans.ts`, `workflows/*`, `memory/*`, `visual-foundry/design-dna.ts`, `eren-visual-qa.ts`, `eren-functional-qa.ts`, `intent/*`, `routes/eren.ts`, and verification/budget/compaction gates.

---

## Executive Summary

Eren already possesses rich subsystem primitives—intent gating (`evaluateErenExecutionGate`), Titan sub-agents (`eren-titans.ts`), persistent background DeepWork (`deepwork/*`), Design DNA & Visual Foundry (`design-dna.ts`), headless browser Visual/Functional QA (`eren-visual-qa.ts`, `eren-functional-qa.ts`), AST/reference code intelligence (`eren-code-intel.ts`), anti-fake test validation (`test-quality-validator.ts`), and structured checkpointing (`eren-service.ts`).

However, across substantial multi-file and full-stack tasks, **Eren completes prematurely with shallow results** because the **core turn loop (`runErenLoop`) treats any non-tool model response as immediate task completion**, applies **flat one-size-fits-all budgets (`40` turns, `10` min, `8` consecutive reads)**, lacks **task-effort classification (`CONVERSATION` through `LONG-HORIZON ENGINEERING`)**, lacks **requirement traceability**, and **does not enforce quality/completeness gates** prior to finalization. Simply increasing timeouts or turn limits without fixing these structural defects would only let shallow loops spin longer rather than improving architectural understanding, design craftsmanship, or verified correctness.

---

## Root-Cause Analysis Across All 12 Investigation Areas

### 1. Premature Final-Response Generation
* **Code Paths:**
  * `artifacts/api-server/src/eren/eren-service.ts:4901–4975` (`runErenLoop` completion branch when `functionCalls.length === 0`)
  * `artifacts/api-server/src/eren/eren-service.ts:1836–2164` (`evaluateSessionVerificationEvidence`, `enforceVerificationAndSummaryHonesty`)
* **Root Cause:**
  * Whenever a turn emits `functionCalls.length === 0` (plain prose), `runErenLoop` unconditionally transitions `session.status = "completed"` and exits (`eren-service.ts:4932–4974`).
  * `enforceVerificationAndSummaryHonesty` (`eren-service.ts:2011–2164`) only strips false claims from prose and appends a verification disclaimer—it **never rejects premature finalization** when `session.plan.steps` still contain `pending`/`in_progress` items, edited UI files have zero post-edit Visual/Functional QA, edited code has stale or missing verification checks, or cumulative diffs were never reviewed.
* **Prioritized Repair:** **P0** — Introduce a bounded **Quality & Completeness Completion Gate** inside `runErenLoop` for `standard_engineering`, `deep_engineering`, and `long_horizon_engineering` sessions (when `executionAllowed` and workspace mutations occurred) that inspects plan completion, requirement traceability, post-edit verification freshness, UI QA coverage, and internal review before allowing `status = "completed"`.

### 2. Weak Task-Complexity Assessment
* **Code Paths:**
  * `artifacts/api-server/src/eren/intent/intent-types.ts:13–66`
  * `artifacts/api-server/src/eren/intent/intent-classifier.ts:125–386`
  * `artifacts/api-server/src/eren/eren-service.ts:3813–3839`
  * `artifacts/api-server/src/routes/eren.ts:346–364`
* **Root Cause:**
  * `classifyUserIntent` and `evaluateErenExecutionGate` classify prompts only along authorization/surface axes (`conversational | informational | exploratory | actionable` + `targetSurface`).
  * An actionable one-line CSS tweak and a multi-module full-stack SaaS application receive the exact same classification, prompt framing, and runtime policy.
* **Prioritized Repair:** **P0** — Add a multi-signal `ErenTaskEffortTier` classifier (`conversation`, `small_execution`, `standard_engineering`, `deep_engineering`, `long_horizon_engineering`) combining requirement count, architectural/full-stack/DB/UI scope, dependency/risk signals, ambiguity, and estimated execution effort—not a single fixed time threshold. Keep Rule 0 (`isSimpleConversationalPrompt` and `executionAllowed=false`) fast with zero unnecessary tools.

### 3. Incomplete Project Discovery
* **Code Paths:**
  * `artifacts/api-server/src/eren/eren-service.ts:4074–4109, 5323–5367` (`PASSIVE_READ_SEARCH_TOOLS`, `maxConsecutiveReadSearchOps = 8`)
  * `artifacts/api-server/src/eren/eren-service.ts:3789–3936` (initial `EREN.md`, Visual Foundry, and memory injection)
  * `artifacts/api-server/src/eren/memory/retrieval.ts`, `artifacts/api-server/src/eren/memory/snapshot.ts`
* **Root Cause:**
  * `maxConsecutiveReadSearchOps` defaults to a flat `8` (`eren-service.ts:4080`). Every inspection call (`list_files`, `read_file`, `search_files`, `code_outline`, `find_references`, `get_design_dna`, `db_inspect`, `preview_diagnostics`) increments `consecutiveReadSearchOps`, firing a `loop_warning` at 8 calls and hard-failing the session with `errorCode: "loop_detected"` if discovery continues before writing a file. On a real multi-module codebase, thorough architectural discovery routinely requires 12–20+ targeted read/search/outline calls.
  * Additionally, smart compaction (`EREN_FULL_TOOL_RESULTS_WINDOW = 6`, `computeDynamicPinnedWorkingSet` max 10 files at `eren-service.ts:2474–2482`) can prune early discovery reads before architectural decisions are recorded.
* **Prioritized Repair:** **P0** — Scale `maxConsecutiveReadSearchOps` by `ErenTaskEffortTier` (e.g., `10` for small, `16` for standard, `24` for deep, `28` for long-horizon) and record structured architectural discovery maps in working memory / plan metadata so early discoveries survive compaction.

### 4. Insufficient Implementation Planning
* **Code Paths:**
  * `artifacts/api-server/src/eren/eren-types.ts:411–419` (`ErenPlan`, `ErenPlanStep`)
  * `artifacts/api-server/src/eren/eren-tools.ts:658–686, 5117–5155` (`update_plan`)
  * `artifacts/api-server/src/eren/workflows/workflow-planner.ts`
* **Root Cause:**
  * `ErenPlan` is limited to `{ steps: Array<{ description, status }>, updatedAt }` with no representation for affected files, architectural decisions, dependencies, edge cases, verification strategy, or requirement ownership.
  * Complex tasks start editing after 1–2 partial reads rather than decomposing requirements and architecture first.
* **Prioritized Repair:** **P1** — Extend `ErenPlan` and `update_plan` (backward-compatibly with optional fields) to support `architectureSummary`, `affectedFiles`, `verificationStrategy`, `requirements` traceability entries, and `reviewChecklist`, and enforce engineering lifecycle discipline in system instructions and the completion gate.

### 5. Excessive Shortcut Selection
* **Code Paths:**
  * `artifacts/api-server/src/eren/eren-service.ts:205–1310, 1319–1458, 4437–4442`
  * `artifacts/api-server/src/eren/model-router.ts:455–773`
* **Root Cause:**
  * Every foreground Eren loop routes Turn 1 as `"routine_planning"` and subsequent turns as `"tool_orchestration"` (`eren-service.ts:4440–4442`) without factoring in task effort or reasoning depth.
  * System instructions (`EREN_SYSTEM_PROMPT` & `getGemmaErenSystemPrompt`) lack explicit effort-tier execution rules and explicit anti-shortcut rules against dropping hard requirements, substituting mocks for real integration, or rewriting working brownfield modules to avoid reading them.
* **Prioritized Repair:** **P1** — Upgrade system instructions and runtime guidance with explicit effort-scaled lifecycle stages (`UNDERSTAND -> INVESTIGATE -> ARCHITECT -> PLAN -> IMPLEMENT -> INTEGRATE -> TEST -> REVIEW -> POLISH -> VERIFY -> DELIVER`), brownfield preservation mandates, and model capability advisories when the active model is weak for deep engineering (while respecting `allowModelFallback`).

### 6. Missing Requirement Traceability
* **Code Paths:**
  * `artifacts/api-server/src/eren/eren-types.ts:411–419, 786–917`
  * `artifacts/api-server/src/eren/eren-tools.ts:5117–5155`
  * `artifacts/api-server/src/eren/eren-benchmark-v2.ts:35–43` (benchmark has traceability, runtime session does not)
* **Root Cause:**
  * Requirement traceability (`requirement -> implementationLocation -> verificationMethod -> actualResult`) only existed in offline benchmark evaluation (`eren-benchmark-v2.ts`), not as a live first-class artifact tracked in `ErenSessionState` during execution.
  * As sessions compact or span many turns, secondary requirements and edge cases get silently dropped.
* **Prioritized Repair:** **P1** — Add `ErenRequirementTraceItem` to `ErenPlan` and `ErenSessionState.requirementTraceability`, update via `update_plan` (and auto-synthesize/validate against session evidence), and block premature completion if explicit tracked requirements remain `pending` or `failed`.

### 7. Insufficient Source Inspection
* **Code Paths:**
  * `artifacts/api-server/src/eren/eren-service.ts:4870–4975, 5067–5110`
  * `artifacts/api-server/src/eren/eren-tools.ts:4829–4910` (`run_check`)
* **Root Cause:**
  * `runCheckResults`, `visualQaRuns`, and `functionalQaRuns` are appended without recording whether subsequent file mutations invalidated prior passes.
  * An agent can read one slice of a file, run a build early, make later edits, and return without re-inspecting callers, dependents, diagnostics, or re-verifying mutated files.
* **Prioritized Repair:** **P1** — Track mutation turn/timestamp watermarks (`lastMutationTurn`, `lastMutationAt`, `touchedUiFilesAfterLastQa`) against `lastVerificationAt` / `lastReviewTurn` so stale checks/QA after subsequent edits are detected and flagged by the completion gate and verification ledger.

### 8. Incomplete Frontend/Backend Integration
* **Code Paths:**
  * `artifacts/api-server/src/eren/eren-service.ts:1139–1147, 1912–1961`
  * `artifacts/api-server/src/eren/eren-functional-qa.ts`
* **Root Cause:**
  * Even though `EREN_SYSTEM_PROMPT` warns about route nesting, MIME headers, storage clobbering, and meaningful tests, `runErenLoop` does not gate completion on exercising full-stack integration (`run_functional_qa`, API/DB tests) after editing frontend + backend/DB files.
  * In `evaluateSessionVerificationEvidence` (`eren-service.ts:1939–1951`), passing CLI `run_check(test)` without browser QA yields `PARTIAL`, yet `runErenLoop` still exits as `completed`.
* **Prioritized Repair:** **P1** — Require post-edit test/check verification and (when UI/full-stack files were edited and browser QA is enabled/available) Functional/Visual QA verification before passing the completion gate on `standard_engineering`+ tiers.

### 9. Weak Design Quality
* **Code Paths:**
  * `artifacts/api-server/src/visual-foundry/design-dna.ts`
  * `artifacts/api-server/src/eren/eren-tools.ts:5157–5199, 6092–6248`
  * `artifacts/api-server/src/eren/eren-visual-qa.ts`
* **Root Cause:**
  * `get_design_dna`, `establish_design_dna`, `search_visual_assets`, and `run_visual_qa` exist, and Visual Foundry context is injected on turn 1 (`eren-service.ts:3888`), but nothing checks whether UI builds established/respected Design DNA or ran multi-viewport `run_visual_qa` (`1440x900`, `768x1024`, `390x844`) after UI edits. Meanwhile, `preview_screenshot` is capped at `EREN_MAX_PREVIEW_SCREENSHOTS = 2` (`eren-tools.ts:5159`), so relying only on `preview_screenshot` misses responsive polish loops unless `run_visual_qa` is utilized.
* **Prioritized Repair:** **P1** — Make Design DNA + visual asset reuse + bounded `run_visual_qa` (`<= 3` iterations) part of the standard/deep UI craftsmanship workflow and completion gate (honestly degrading to `NOT_VERIFIED` if browser infrastructure is unavailable rather than blocking forever).

### 10. Premature Stopping After a Successful Build
* **Code Paths:**
  * `artifacts/api-server/src/eren/eren-service.ts:4902–4975`
* **Root Cause:**
  * Passing `run_check("build")` commonly satisfies the model's internal stopping heuristic, causing it to stop emitting tool calls on the very next turn and exit via `functionCalls.length === 0`—skipping `test`, `review_changes`, `run_functional_qa`, `run_visual_qa`, and requirement verification.
* **Prioritized Repair:** **P0** — Explicitly distinguish compilation (`build` / `typecheck`) from behavioral/visual verification in both the system prompt and the runtime Completion Gate so `build` alone cannot satisfy `standard_engineering` / `deep_engineering` / `long_horizon_engineering` completion.

### 11. Inadequate Verification & Missing Internal Review
* **Code Paths:**
  * `artifacts/api-server/src/eren/eren-service.ts:1150–1169, 4902–4975`
  * `artifacts/api-server/src/eren/eren-tools-7b.ts:917–995` (`executeReviewChanges`)
* **Root Cause:**
  * `review_changes` is advisory in the prompt (`Section 19`) and never tracked as executed on `ErenSessionState` after the final edit. Neither architectural correctness, requirement coverage, security hygiene, error paths, nor stale-test checks are systematically audited before completion.
* **Prioritized Repair:** **P1** — Record `reviewChangesTurn` / `reviewChangesCount` when `review_changes` executes, and require a post-mutation `review_changes` + verification check on substantial multi-file engineering sessions before final delivery.

### 12. Insufficient Use of DeepWork & Flat Execution Budgets
* **Code Paths:**
  * `artifacts/api-server/src/eren/deepwork/deepwork-policy.ts:76–211`
  * `artifacts/api-server/src/eren/deepwork/deepwork-continuation.ts:36–95`
  * `artifacts/api-server/src/eren/eren-types.ts:9–10` (`EREN_MAX_TURNS = 40`, `EREN_MAX_RUNTIME_MS = 600_000`)
  * `artifacts/api-server/src/eren/eren-service.ts:3766–3768, 4289–4401, 4978–4987`
  * `artifacts/api-server/src/routes/eren.ts:346–364`
* **Root Cause:**
  * Foreground budgets (`maxTurns`, `maxRuntimeMs`, `maxToolCalls`, `maxTotalTokensBudget`, `maxConsecutiveReadSearchOps`) are static defaults regardless of whether a task is a 1-file fix or a 20-file full-stack system.
  * When budgets or limits expire (`max_turns_exceeded`, `deadline_exceeded`, `budget_exceeded`), `finalizeBudgetOrLimitFailure` (`eren-service.ts:4230–4259`) saves a checkpoint cleanly, **but** HTTP/route callers (`routes/eren.ts:359–363`) never apply task-scoped budgets or surface `taskEffort` / `budget` / `deepwork` guidance cleanly, and `buildAutonomousErenContinuationPrompt` (`deepwork-continuation.ts:71–95`) should explicitly mandate independent evidence verification and integration testing upon DeepWork wake-up.
* **Prioritized Repair:** **P0** — Implement task-scoped dynamic budgets per `ErenTaskEffortTier` (respecting explicit caller overrides), connect `classifyErenTaskEffort` into `deepwork-policy.ts` and `eren-service.ts`, strengthen DeepWork wake-up verification instructions, and guarantee budget-exhausted / incomplete tasks strictly resolve to `failed` or `paused` (never `completed`).

---

## Prioritized Implementation Roadmap (Reusing Existing Runtimes)

| Priority | Repair Area | Target Modules | Expected Quality Impact |
| :--- | :--- | :--- | :--- |
| **P0** | Quality-Aware Task Effort Classifier (`CONVERSATION` -> `LONG-HORIZON`) | `intent/intent-types.ts`, `intent/intent-classifier.ts`, `eren-types.ts` | Eliminates flat policy; scales rigor & budgets accurately while keeping simple chats fast. |
| **P0** | Task-Scoped Dynamic Budgets & Scaled Read-Discovery Caps | `eren-types.ts`, `eren-service.ts`, `routes/eren.ts` | Prevents false `loop_detected` kills during repo discovery and budget starvation on deep builds. |
| **P0** | Bounded Quality & Completeness Completion Gate in `runErenLoop` | `eren-service.ts`, `eren-tools.ts`, `eren-tools-7b.ts` | Stops premature exit after initial edits or `build` alone; enforces verification, review & QA. |
| **P1** | Structured Plan, Requirement Traceability & Mutation Watermarks | `eren-types.ts`, `eren-tools.ts`, `eren-service.ts` | Prevents dropped requirements and stale pre-edit test/QA false confidence. |
| **P1** | Model Capability Suitability Advisory (Respecting Selection) | `model-router.ts`, `eren-service.ts` | Warns users & logs notices when selected model lacks depth/context, with zero silent policy violations. |
| **P1** | System Prompt Engineering Lifecycle, Visual Craftsmanship & Milestones | `eren-service.ts` | Aligns model behavior across `UNDERSTAND -> DELIVER` with Design DNA & Visual/Functional QA. |
| **P1** | Selective DeepWork Integration & Wake-Up Verification | `deepwork/deepwork-policy.ts`, `deepwork/deepwork-continuation.ts` | Keeps foreground non-blocking while ensuring background research/audits are verified on wake-up. |
| **P2** | Phase 13 Controlled Quality Benchmarks & 14 Regression Scenarios | `eren-benchmark-p13.ts` (or v3), `test/eren-phase13-deep-engineering.test.mjs`, `package.json` | Separates `FIXTURE` vs `REAL` scoring across 6 engineering categories and locks in all 14 invariants. |
