# PHASE 13 STATUS

Date: 2026-09-07

## Scope

Phase 13 hardens the existing Cosmic Agent runtime for independent users and
per-workspace roles without introducing federation, distributed execution,
cross-runtime memory, Kubernetes-style orchestration, or organization-level
multi-tenancy.

## Built

- Extended the existing PostgreSQL schema with registered workspace projects,
  `owner` / `collaborator` / `viewer` membership roles, durable Ruflo jobs, and
  durable governance audit records.
- Preserved the current in-memory execution queue while persisting job state,
  idempotency keys, retry metadata, duration, cost fields, and terminal
  `dead_letter` recovery state.
- Added bounded exponential retry backoff and duplicate-trigger reuse.
- Added restart recovery that dead-letters queued/running jobs instead of
  replaying potentially side-effecting work.
- Added server-enforced per-user sliding-window limits for general API calls,
  jobs, workspace reads/writes, and secret operations.
- Added owner-only membership management, collaborator shared-storage access,
  viewer read-only enforcement, and workspace-owner storage resolution for
  project-scoped Ruflo memory/session work.
- Added scoped encrypted secret metadata for workspace secrets, expiry and
  rotation reminders, while preserving global user-secret compatibility.
- Added durable governance attribution for workspace, membership, secret, and
  job-sensitive actions. Secret values remain redacted.
- Added a durable user-owned Ruflo job listing endpoint and governance view.
- Added focused Phase 13 job tests and retained the existing traversal,
  symlink, approval, validator, and server-grounded execution boundaries.

## Verification

Observed on 2026-09-07:

- Development schema synchronization: **PASS** — Drizzle applied the schema
  changes successfully.
- Workspace typecheck: **PASS** — previously verified in this phase.
- API build: **PASS** — previously verified in this phase.
- Full API regression suite: **PASS — 174/174 tests** on the final dependency
  state after the security upgrades.
- Phase 13 focused coverage: **PASS** — duplicate idempotency keys execute
  once, cross-user job reads are rejected, and transient jobs retry with
  bounded backoff.
- Managed API restart: **PASS** — server listened on port 8080 and completed
  the durable-job recovery initialization path.
- Authenticated cross-user isolation: **PASS for workspace/files/secrets/audit**
  — User B received 404 `workspace_not_found` for listing, opening, and
  modifying User A's project/file, and for listing, rotating, and deleting
  User A's scoped secret. User A's audit contained 3 records; User B's audit
  response contained 0 records.
- Normal Agent and Ruflo Agent live ownership checks: **NOT VERIFIED** — the
  live runtime reported 0 configured and 0 available AI provider keys. The
  Normal Agent attempt returned 400 `permission_denied` (`Invalid agent state
  transition: EXECUTING -> COMPLETED.`); Ruflo session creation returned 400
  `ruflo_start_failed` (`No available configured model...`), so no live agent
  session/job existed to test cross-user access.
- Secret rate-limit behavior: **PASS** — policy is 20 requests per user per
  60 seconds. The 21st request returned 429 `rate_limited` with
  `Retry-After: 60`; the same result held with a different UI user-agent
  header. Duplicate requests before the threshold returned 409 without
  creating additional secrets.
- Authenticated load: **PASS through concurrency 80** against
  `GET /api/settings/secrets` using two authenticated users. Results were:
  concurrency 1 p50/p95 8.42/8.42 ms; 5 29.11/30.81 ms; 10 24.32/35.27
  ms; 20 40.47/56.22 ms; 40 56.43/70.34 ms; 80 154.86/175.13 ms. All
  156 requests returned HTTP 200; no load-test error threshold was reached.
- Live secret idempotency guard: **PASS for duplicate secret action** —
  before list was empty, first create returned 201, immediate duplicate
  returned 409, and after-list contained exactly one generated secret name.
  Ruflo job idempotency was **NOT VERIFIED** because no live Ruflo job could
  be started.
- Crash/restart recovery: **NOT VERIFIED** — a job could not be started in
  the live runtime because no AI provider key was configured. A controlled
  API restart with no queued/running job was verified separately; it cannot
  establish mid-execution recovery behavior.
- Browser smoke: **NOT APPLICABLE** — no frontend changes were made in Phase
  13.
- Production deployment/load verification: **NOT VERIFIED** — this work did
  not publish or exercise a production deployment.

## Security scans

- Dependency audit: **PASS** — 0 critical, 0 high, 0 moderate, 0 low, and
  0 info after resolving `qs` to 6.16.0 and `esbuild` to 0.28.2. The
  workspace registry exposed both patched versions.
- SAST: **FINDINGS — 12 high path-construction reports** in the existing
  `preview-runtime.ts` and `workspace/local-workspace.ts` boundaries. The
  affected code retains lexical, canonical, symlink, and operation-specific
  containment checks, and the existing traversal regression suite passed.
- HoundDog: **PASS — 0 findings**.

## Deliberate boundaries

No distributed workers, federation, cross-runtime communication, unrestricted
execution, automatic replay after restart, organization-level tenant model, or
autonomous approval path was added. Git commit and push approvals remain
separate server-bound operations.

## Remaining gaps

The SAST reports remain separately tracked findings for already-protected path
construction code; they are not silently counted as resolved. Live Normal Agent
and Ruflo job/idempotency/restart checks remain blocked until an AI provider is
configured. Production deployment and production load behavior remain
unverified. The generated live test accounts/workspace fixtures were retained
for evidence and are not production data.

## Follow-up live verification

Observed on 2026-09-13 after restarting the API with the current secrets:

- AI resource discovery: **PASS for Gemini** — the live resource endpoint
  reported `groq + gemini`, overall `healthy`, 11 configured and 11 available
  keys, all reported as Gemini keys. No Groq key appeared in the live resource
  payload.
- Normal Agent with GitHub context: **PASS through proposal generation** — a
  real Gemini request returned HTTP 201, selected `gemini-3.5-flash`, gathered
  one GitHub README file with `contextOrigin: github`, and produced a concrete
  low-risk proposal in `waiting_approval`.
- Normal Agent with local context: **PASS through proposal generation** — a
  real Gemini request gathered a disposable workspace file with
  `contextOrigin: local` and produced a concrete proposal. **Apply/validation
  failed** with HTTP 400 `not_found` because the approved file was not found by
  the local execution path; the disposable file remained unchanged.
- GitHub fallback: **PASS** — the GitHub repository context path returned the
  README when local context was unavailable.
- Cross-user ownership: **PASS for observed Normal Agent resources** — a
  second authenticated user received 404 `not_found` when reading the first
  user's live session and when approving its proposal.
- Duplicate live requests: **FAIL** — two identical concurrent Normal Agent
  requests both returned HTTP 201 and produced different session and proposal
  IDs. No idempotent reuse was observed.
- Restart recovery: **FAIL / NOT RECOVERABLE** — a session accepted before an
  API restart returned 404 `agent session not found` after the restart.
  In-memory Normal Agent sessions are not restored.
- Ruflo live start: **BLOCKED** — session creation returned HTTP 400
  `Maximum call stack size exceeded`; no Ruflo session was created.
- Groq model selection: **FAIL AS UNAVAILABLE, ERROR HANDLING PASS** — selecting
  a listed Groq model returned HTTP 503 `The AI provider is not configured
  yet.` through both JSON and streaming chat endpoints. The frontend maps this
  to its generic unavailable-model message.
- Recovery Checkpoint retry to successful completion: **NOT VERIFIED** —
  Ruflo could not start, and the Normal Agent local apply path failed before
  validation. No successful retry completion was observed.
- Production deployment and production load behavior: **NOT VERIFIED** — this
  verification used the development workflows only.