import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { redactIndependentAgentText } from "../independent-agent/security";
import { redactSecrets, redactSecretsInObject } from "../lib/redact-secrets";
import {
  listWorkspace,
  readWorkspaceFile,
  workspacePath,
} from "../workspace/local-workspace";
import {
  EREN_BROWSER_DEFAULT_TIMEOUT_MS,
  EREN_DEFAULT_JPEG_QUALITY,
  EREN_VIEWPORT_PRESETS,
  runErenBrowserWorker,
  startEphemeralErenPreviewServer,
  type ErenBrowserFunctionalQaScenarioInput,
  type ErenBrowserFunctionalQaScenarioResult,
  type ErenBrowserFunctionalQaStepInput,
  type ErenBrowserFunctionalQaWorkerResult,
  type ErenBrowserNetworkEvent,
  type ErenViewportSpec,
} from "./eren-browser";
import {
  executeProjectSql,
  getProjectDatabaseFilePath,
  inspectProjectDatabase,
} from "./eren-db";
import { getProjectEnvRecord } from "./eren-env";
import {
  checkProcessHealth,
  getLastProcessHistoryForProject,
  getRunningProcessesForProject,
  getRunningProcessForProject,
} from "./eren-terminal";
import type { ErenLoopConfig, ErenSessionState } from "./eren-types";
import { getUndoManifest } from "./eren-undo";

export const EREN_MAX_FUNCTIONAL_QA_ITERATIONS = 3;

export const FUNCTIONAL_FAILURE_CATEGORIES = [
  "FRONTEND_ERROR",
  "UI_INTERACTION_FAILURE",
  "ROUTING_FAILURE",
  "API_FAILURE",
  "AUTHENTICATION_FAILURE",
  "DATABASE_FAILURE",
  "VALIDATION_FAILURE",
  "RESPONSIVE_FAILURE",
  "ENVIRONMENT_FAILURE",
  "TEST_INFRASTRUCTURE_FAILURE",
  "UNKNOWN_FAILURE",
] as const;

export type FunctionalFailureCategory = (typeof FUNCTIONAL_FAILURE_CATEGORIES)[number];

export const FUNCTIONAL_QA_MILESTONES = [
  "Preparing Functional Test Plan",
  "Starting Browser Test Session",
  "Testing Navigation",
  "Testing Registration",
  "Testing Authentication",
  "Verifying API Integration",
  "Checking Database Persistence",
  "Detecting Functional Failure",
  "Investigating Root Cause",
  "Applying Repair",
  "Running Regression Tests",
  "Functional QA Completed",
] as const;

export type FunctionalQaMilestone = (typeof FUNCTIONAL_QA_MILESTONES)[number];

export type FunctionalQaScope = "full_app" | "route" | "workflow" | "component";
export type FunctionalQaRepairMode = "diagnose_only" | "repair_enabled";
export type FunctionalQaVerificationStatus = "REAL" | "FIXTURE" | "NOT_VERIFIED";
export type FunctionalQaViewportKey = "desktop" | "tablet" | "mobile";
export type FunctionalQaReportStatus = "passed" | "failed" | "partial" | "blocked";
export type FunctionalQaVerdict = "PASS" | "FAIL" | "BLOCKED" | "NOT_VERIFIED";

export interface FunctionalQaTargetSpec {
  selector?: string;
  role?: string;
  name?: string;
  label?: string;
  testId?: string;
  placeholder?: string;
  text?: string;
  semantic?: string;
}

export interface FunctionalQaInteractionStep extends ErenBrowserFunctionalQaStepInput {
  description?: string;
}

export interface FunctionalQaApiCheckSpec {
  id?: string;
  name: string;
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path_or_url: string;
  headers?: Record<string, string>;
  body?: unknown;
  expected_status?: number | number[];
  expected_json_keys?: string[];
  expected_body_includes?: string;
  requirement_id?: string;
  cleanup_path_or_url?: string;
  cleanup_method?: "DELETE" | "POST";
}

export interface FunctionalQaDbCheckSpec {
  id?: string;
  name: string;
  sql: string;
  params?: unknown[];
  expected_min_rows?: number;
  expected_max_rows?: number;
  expected_column?: string;
  expected_value?: unknown;
  requirement_id?: string;
}

export interface FunctionalTestScenario {
  id: string;
  suite:
    | "navigation"
    | "interactive_components"
    | "authentication"
    | "backend_integration"
    | "responsive_interaction"
    | "workflows";
  title: string;
  requirement_id?: string;
  expected_outcome: string;
  route?: string;
  viewports?: FunctionalQaViewportKey[];
  allowHttpStatuses?: number[];
  requiredSelectors?: string[];
  minInteractiveCount?: number;
  steps?: FunctionalQaInteractionStep[];
  priority?: "critical" | "high" | "medium";
}

export interface FunctionalTestPlan {
  plan_id: string;
  scope: FunctionalQaScope;
  target?: string;
  summary: string;
  derived_from: string[];
  viewports: FunctionalQaViewportKey[];
  categories: {
    navigation: string[];
    interactive_components: string[];
    authentication: string[];
    backend_integration: string[];
    responsive_interaction: string[];
  };
  workflows: FunctionalTestScenario[];
  api_checks: FunctionalQaApiCheckSpec[];
  db_checks: FunctionalQaDbCheckSpec[];
  unmapped_requirements: string[];
  created_at: string;
}

export type FunctionalQaNetworkEvent = ErenBrowserNetworkEvent;

export interface FunctionalQaStepExecutionResult {
  step: number;
  action: string;
  target?: string;
  ok: boolean;
  durationMs: number;
  urlBefore?: string;
  urlAfter?: string;
  domChanged?: boolean;
  error?: string;
  detail?: string;
}

export interface FunctionalQaScenarioRunResult {
  id: string;
  suite: string;
  title: string;
  requirement_id?: string;
  status: "passed" | "failed" | "skipped" | "blocked";
  expected_outcome: string;
  actual_outcome: string;
  viewport?: FunctionalQaViewportKey | string;
  duration_ms: number;
  route_url?: string;
  final_url?: string;
  step_results: FunctionalQaStepExecutionResult[];
  console_errors: string[];
  page_errors: string[];
  failed_requests: string[];
  network_events: FunctionalQaNetworkEvent[];
  dom_summary?: {
    title?: string;
    bodyTextLength: number;
    interactiveCount: number;
    formCount: number;
    brokenImages?: number;
    missingControls?: string[];
    horizontalOverflow: boolean;
    scrollWidth: number;
    innerWidth: number;
  };
  screenshot_captured?: boolean;
  error?: string;
}

export interface FunctionalRequirementTrace {
  requirement_id: string;
  description: string;
  status: "verified" | "failed" | "unverified" | "partial";
  test_ids: string[];
  evidence: string[];
}

export interface FunctionalTestSuiteResult {
  name: string;
  status: "passed" | "failed" | "partial" | "blocked";
  passed_count: number;
  failed_count: number;
  skipped_count: number;
  tests: FunctionalQaScenarioRunResult[];
}

export interface FunctionalFailureRecord {
  id: string;
  test_id: string;
  suite: string;
  requirement_id?: string;
  category: FunctionalFailureCategory;
  severity: "critical" | "high" | "medium" | "low";
  title: string;
  expected: string;
  actual: string;
  root_cause: string;
  suspected_files: string[];
  suggested_fix: string;
  evidence: {
    console_errors: string[];
    page_errors: string[];
    failed_requests: string[];
    network_samples: string[];
    server_log_excerpt?: string;
    db_state_note?: string;
    viewport?: string;
    url?: string;
  };
}

export interface FunctionalRepairAttempt {
  iteration: number;
  issue_id?: string;
  failure_category?: FunctionalFailureCategory;
  title: string;
  description: string;
  files_modified: string[];
  checkpoint_ref?: string;
  status: "applied" | "verified" | "reverted" | "failed" | "blocked";
  regression_detected?: boolean;
}

export interface FunctionalRegressionRecord {
  test_id: string;
  requirement_id?: string;
  title: string;
  previous_status: string;
  current_status: string;
  reason: string;
  recommended_action: "rollback_checkpoint" | "fix_regression" | "stop_repair_loop";
}

export interface FunctionalCleanupStatus {
  status: "completed" | "partial" | "failed" | "not_needed";
  synthetic_records_created: number;
  cleaned_resources: string[];
  remaining_resources: string[];
  notes: string[];
}

export interface FunctionalQaRunRecord {
  id: string;
  iteration: number;
  max_iterations: number;
  scope: FunctionalQaScope;
  target?: string;
  target_url: string;
  target_source:
    | "active_dev_server"
    | "static_preview"
    | "explicit_local_url"
    | "fixture";
  repair_mode: FunctionalQaRepairMode;
  verification_status: FunctionalQaVerificationStatus;
  status: FunctionalQaReportStatus;
  verdict: FunctionalQaVerdict;
  overall_summary: string;
  requirements_tested: FunctionalRequirementTrace[];
  test_suites: FunctionalTestSuiteResult[];
  failures: FunctionalFailureRecord[];
  repairs: FunctionalRepairAttempt[];
  regressions: FunctionalRegressionRecord[];
  unverified_requirements: Array<{
    requirement_id: string;
    description: string;
    reason: string;
  }>;
  cleanup_status: FunctionalCleanupStatus;
  test_plan: FunctionalTestPlan;
  should_stop: boolean;
  stop_reason?:
    | "passed"
    | "max_iterations_reached"
    | "repeated_failure_limit_reached"
    | "regression_detected"
    | "environment_blocked"
    | "browser_unavailable"
    | "aborted"
    | "diagnose_only";
  viewports_checked: FunctionalQaViewportKey[];
  rollback_recommended?: boolean;
  warnings: string[];
  created_at: string;
  duration_ms: number;
}

export interface FunctionalQaRunnerInput {
  url: string;
  plan: FunctionalTestPlan;
  viewports: FunctionalQaViewportKey[];
  timeoutMs: number;
  syntheticData: {
    runTag: string;
    email: string;
    name: string;
  };
  signal?: AbortSignal;
}

export interface FunctionalQaRunnerOutput {
  ok: boolean;
  available: boolean;
  scenarioResults?: ErenBrowserFunctionalQaScenarioResult[];
  apiResults?: Array<{
    id: string;
    name: string;
    ok: boolean;
    status: number | null;
    method: string;
    url: string;
    error?: string;
    responseSnippet?: string;
    requirement_id?: string;
    durationMs: number;
  }>;
  dbResults?: Array<{
    id: string;
    name: string;
    ok: boolean;
    rowCount?: number;
    error?: string;
    requirement_id?: string;
    durationMs: number;
  }>;
  consoleErrors?: string[];
  pageErrors?: string[];
  failedRequests?: string[];
  networkEvents?: FunctionalQaNetworkEvent[];
  environmentIssue?: string;
  cleanupOverride?: Partial<FunctionalCleanupStatus>;
  reason?: string;
  error?: string;
}

export type FunctionalQaMilestoneEmitter = (
  milestone: FunctionalQaMilestone,
  detail?: string,
  extra?: Record<string, unknown>,
) => void;

const LOOPBACK_URL_RE = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/.*)?$/i;

export function isAllowedLocalTargetUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("/")) return true;
  if (!LOOPBACK_URL_RE.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")
    );
  } catch {
    return false;
  }
}

function sanitizeQaText(text: unknown, maxLen = 320): string {
  return redactSecrets(redactIndependentAgentText(String(text ?? "")))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function sanitizeUrlForReport(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    if (u.searchParams.has("token")) {
      u.searchParams.set("token", "[REDACTED]");
    }
    return u.toString().slice(0, 260);
  } catch {
    return sanitizeQaText(rawUrl, 260);
  }
}

export function normalizeViewportProfiles(
  raw?: unknown,
): FunctionalQaViewportKey[] {
  const valid: FunctionalQaViewportKey[] = ["desktop", "tablet", "mobile"];
  if (!Array.isArray(raw) || raw.length === 0) {
    return ["desktop", "tablet", "mobile"];
  }
  const out: FunctionalQaViewportKey[] = [];
  for (const item of raw) {
    const clean = String(item ?? "")
      .trim()
      .toLowerCase() as FunctionalQaViewportKey;
    if (valid.includes(clean) && !out.includes(clean)) {
      out.push(clean);
    }
  }
  return out.length > 0 ? out : ["desktop", "tablet", "mobile"];
}

// ============================================================================
// Autonomous Test Data & Cleanup Manager
// ============================================================================

interface TrackedSyntheticResource {
  kind: "api_record" | "sqlite_row" | "note";
  label: string;
  cleanupFn?: () => Promise<boolean>;
}

export class FunctionalTestDataManager {
  readonly runTag: string;
  readonly email: string;
  readonly name: string;
  private readonly passwordValue: string;
  private readonly resources: TrackedSyntheticResource[] = [];
  private syntheticRecordsCreated = 0;
  private cachedCleanup: Promise<FunctionalCleanupStatus> | null = null;

  constructor(sessionId: string) {
    const suffix = randomUUID().replace(/-/g, "").slice(0, 8);
    const shortSess = sessionId.replace(/[^a-zA-Z0-9]/g, "").slice(-4) || "run";
    this.runTag = `fqa_${shortSess}_${suffix}`;
    this.email = `${this.runTag}@example.test`;
    this.name = `QA Tester ${suffix}`;
    // Non-secret synthetic test-only password generated per run; never emitted in logs/reports
    this.passwordValue = `Fqa!${suffix}9#Aa`;
  }

  getRedactedContext(): {
    runTag: string;
    email: string;
    name: string;
  } {
    return {
      runTag: this.runTag,
      email: this.email,
      name: this.name,
    };
  }

  /**
   * Resolves {{synthetic_*}} placeholders inside steps/API bodies right before execution.
   * Never expose returned strings into user-visible trace/logs if password placeholder was used.
   */
  interpolateValue<T>(val: T): T {
    if (typeof val === "string") {
      return val
        .replaceAll("{{synthetic_email}}", this.email)
        .replaceAll("{{synthetic_name}}", this.name)
        .replaceAll("{{synthetic_id}}", this.runTag)
        .replaceAll("{{synthetic_password}}", this.passwordValue) as T;
    }
    if (Array.isArray(val)) {
      return val.map((item) => this.interpolateValue(item)) as T;
    }
    if (val && typeof val === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        out[k] = this.interpolateValue(v);
      }
      return out as T;
    }
    return val;
  }

  /**
   * Redacts the synthetic password in addition to global secret redaction rules.
   */
  redactForReport(raw: string): string {
    const withoutSynthPw = raw.split(this.passwordValue).join("[REDACTED_TEST_CREDENTIAL]");
    return sanitizeQaText(withoutSynthPw, 400);
  }

  trackSyntheticMutation(resource: TrackedSyntheticResource): void {
    this.syntheticRecordsCreated += 1;
    this.resources.push(resource);
  }

  async cleanup(): Promise<FunctionalCleanupStatus> {
    if (this.cachedCleanup) {
      return this.cachedCleanup;
    }
    this.cachedCleanup = this.runCleanupOnce();
    return this.cachedCleanup;
  }

  private async runCleanupOnce(): Promise<FunctionalCleanupStatus> {
    if (this.resources.length === 0) {
      return {
        status: "not_needed",
        synthetic_records_created: 0,
        cleaned_resources: [],
        remaining_resources: [],
        notes: ["No tracked external/synthetic records required teardown."],
      };
    }

    const cleaned: string[] = [];
    const remaining: string[] = [];
    const notes: string[] = [];

    for (const res of [...this.resources].reverse()) {
      if (!res.cleanupFn) {
        remaining.push(res.label);
        notes.push(`Skipped automatic cleanup for '${res.label}' (no safe authorized teardown hook).`);
        continue;
      }
      try {
        const ok = await res.cleanupFn();
        if (ok) {
          cleaned.push(res.label);
        } else {
          remaining.push(res.label);
          notes.push(`Cleanup returned non-ok status for '${res.label}'.`);
        }
      } catch (err) {
        remaining.push(res.label);
        notes.push(
          `Cleanup error for '${res.label}': ${this.redactForReport(
            err instanceof Error ? err.message : String(err),
          )}`,
        );
      }
    }

    const status: FunctionalCleanupStatus["status"] =
      remaining.length === 0
        ? "completed"
        : cleaned.length > 0
          ? "partial"
          : "failed";

    return {
      status,
      synthetic_records_created: this.syntheticRecordsCreated,
      cleaned_resources: cleaned,
      remaining_resources: remaining,
      notes,
    };
  }
}

// ============================================================================
// Functional Test Intelligence & Plan Derivation
// ============================================================================

export async function resolveWorkspaceProjectRoot(
  workspaceOwnerId: string,
  projectId: string,
): Promise<string> {
  const std = workspacePath(workspaceOwnerId, projectId);
  if (existsSync(std)) return std;
  const tmpDir = path.join(tmpdir(), "eren-test-workspaces", workspaceOwnerId, projectId);
  if (existsSync(tmpDir)) return tmpDir;
  return std;
}

export async function inspectWorkspaceCapabilitiesForQa(input: {
  workspaceOwnerId: string;
  projectId: string;
}): Promise<{
  files: string[];
  hasAuthSignals: boolean;
  hasApiSignals: boolean;
  hasDbSignals: boolean;
  suspectedFrontendFiles: string[];
  suspectedServerFiles: string[];
  suspectedAuthFiles: string[];
}> {
  let entries: Array<{ path: string; type: string }> = [];
  try {
    entries = await listWorkspace(input.workspaceOwnerId, input.projectId, "");
  } catch {
    return {
      files: [],
      hasAuthSignals: false,
      hasApiSignals: false,
      hasDbSignals: false,
      suspectedFrontendFiles: [],
      suspectedServerFiles: [],
      suspectedAuthFiles: [],
    };
  }

  const filePaths = entries
    .filter((e) => e.type === "file" && !/node_modules|^\.git\//i.test(e.path))
    .map((e) => e.path)
    .slice(0, 120);

  const frontendFiles = filePaths.filter((p) =>
    /\.(html|tsx|jsx|css|mjs|js)$/i.test(p) && !/server|api|db|backend/i.test(p),
  );
  const serverFiles = filePaths.filter((p) =>
    /(server|api|route|backend|app)\.(ts|js|mjs|cjs)$/i.test(p),
  );
  const authFiles = filePaths.filter((p) =>
    /(auth|login|register|session)/i.test(p),
  );

  let hasAuthSignals = authFiles.length > 0;
  let hasApiSignals = serverFiles.length > 0;
  let hasDbSignals = filePaths.some((p) => /(schema|db|sqlite|drizzle|prisma|migration)/i.test(p));

  const inspectSample = [...serverFiles.slice(0, 3), ...frontendFiles.slice(0, 3)];
  for (const rel of inspectSample) {
    try {
      const f = await readWorkspaceFile(input.workspaceOwnerId, input.projectId, rel);
      const txt = f.content.slice(0, 12_000);
      if (/\b(login|register|signup|logout|session|password|unauthorized|401|403)\b/i.test(txt)) {
        hasAuthSignals = true;
      }
      if (/\/api\/|fetch\(|express\(|createServer\(|app\.(get|post|put|delete|patch)\(/i.test(txt)) {
        hasApiSignals = true;
      }
      if (/sqlite|DATABASE_URL|CREATE TABLE|INSERT INTO|drizzle|prisma/i.test(txt)) {
        hasDbSignals = true;
      }
    } catch {
      // ignore unreadable sample file
    }
  }

  if (existsSync(getProjectDatabaseFilePath(input.workspaceOwnerId, input.projectId))) {
    hasDbSignals = true;
  }

  return {
    files: filePaths,
    hasAuthSignals,
    hasApiSignals,
    hasDbSignals,
    suspectedFrontendFiles: frontendFiles.slice(0, 8),
    suspectedServerFiles: serverFiles.slice(0, 8),
    suspectedAuthFiles: authFiles.slice(0, 8),
  };
}

export async function deriveFunctionalTestPlan(input: {
  session: Pick<ErenSessionState, "workspaceOwnerId" | "projectId" | "task">;
  scope: FunctionalQaScope;
  target?: string;
  requirements?: unknown;
  viewportProfiles?: FunctionalQaViewportKey[];
  explicitPlan?: Record<string, unknown> | null;
  steps?: unknown;
  apiChecks?: unknown;
  dbChecks?: unknown;
  defaultRoute?: string;
}): Promise<FunctionalTestPlan> {
  const viewports = normalizeViewportProfiles(input.viewportProfiles);
  const wsMeta = await inspectWorkspaceCapabilitiesForQa({
    workspaceOwnerId: input.session.workspaceOwnerId,
    projectId: input.session.projectId,
  });

  const requirementList: Array<{ id: string; text: string }> = [];
  if (Array.isArray(input.requirements)) {
    input.requirements.forEach((r, idx) => {
      if (typeof r === "string" && r.trim()) {
        requirementList.push({ id: `REQ-${idx + 1}`, text: sanitizeQaText(r, 240) });
      } else if (r && typeof r === "object") {
        const rec = r as Record<string, unknown>;
        const text = sanitizeQaText(rec.description ?? rec.text ?? rec.title ?? "", 240);
        if (text) {
          requirementList.push({
            id: sanitizeQaText(rec.id ?? rec.requirement_id ?? `REQ-${idx + 1}`, 40),
            text,
          });
        }
      }
    });
  } else if (typeof input.requirements === "string" && input.requirements.trim()) {
    requirementList.push({ id: "REQ-1", text: sanitizeQaText(input.requirements, 240) });
  }

  const workflows: FunctionalTestScenario[] = [];
  const apiChecks: FunctionalQaApiCheckSpec[] = [];
  const dbChecks: FunctionalQaDbCheckSpec[] = [];

  const explicit = input.explicitPlan && typeof input.explicitPlan === "object" ? input.explicitPlan : null;
  if (explicit && Array.isArray(explicit.workflows)) {
    explicit.workflows.forEach((rawSc, idx) => {
      if (!rawSc || typeof rawSc !== "object") return;
      const sc = rawSc as Record<string, unknown>;
      const suiteRaw = String(sc.suite ?? "workflows").trim();
      const suite = (
        [
          "navigation",
          "interactive_components",
          "authentication",
          "backend_integration",
          "responsive_interaction",
          "workflows",
        ].includes(suiteRaw)
          ? suiteRaw
          : "workflows"
      ) as FunctionalTestScenario["suite"];
      workflows.push({
        id: sanitizeQaText(sc.id ?? `wf-${idx + 1}`, 60),
        suite,
        title: sanitizeQaText(sc.title ?? `Workflow ${idx + 1}`, 140),
        ...(typeof sc.requirement_id === "string" && sc.requirement_id.trim()
          ? { requirement_id: sc.requirement_id.trim() }
          : {}),
        expected_outcome: sanitizeQaText(
          sc.expected_outcome ?? "Scenario completes without runtime/network errors and satisfies expected DOM state.",
          260,
        ),
        ...(typeof sc.route === "string" && sc.route.trim() ? { route: sc.route.trim() } : {}),
        ...(Array.isArray(sc.viewports)
          ? { viewports: normalizeViewportProfiles(sc.viewports) }
          : {}),
        ...(Array.isArray(sc.allowHttpStatuses ?? sc.allow_http_statuses)
          ? {
              allowHttpStatuses: ((sc.allowHttpStatuses ?? sc.allow_http_statuses) as unknown[])
                .map((n) => Number(n))
                .filter((n) => Number.isInteger(n) && n >= 100 && n < 600),
            }
          : {}),
        ...(Array.isArray(sc.requiredSelectors ?? sc.required_selectors)
          ? {
              requiredSelectors: ((sc.requiredSelectors ?? sc.required_selectors) as unknown[])
                .map((s) => String(s).trim())
                .filter(Boolean)
                .slice(0, 20),
            }
          : {}),
        ...(typeof (sc.minInteractiveCount ?? sc.min_interactive_count) === "number" &&
        Number.isFinite(Number(sc.minInteractiveCount ?? sc.min_interactive_count))
          ? { minInteractiveCount: Math.max(0, Math.floor(Number(sc.minInteractiveCount ?? sc.min_interactive_count))) }
          : {}),
        ...(Array.isArray(sc.steps)
          ? { steps: sc.steps.filter((x): x is FunctionalQaInteractionStep => Boolean(x && typeof x === "object")) }
          : { steps: [] }),
        priority: sc.priority === "critical" || sc.priority === "high" ? sc.priority : "medium",
      });
    });
  }

  // Allow direct custom steps array passed on run_functional_qa
  if (Array.isArray(input.steps) && input.steps.length > 0) {
    workflows.push({
      id: "wf-custom-interaction",
      suite: input.scope === "component" ? "interactive_components" : "workflows",
      title: input.target
        ? `Interactive workflow verification (${sanitizeQaText(input.target, 80)})`
        : "Primary interactive workflow verification",
      ...(requirementList[0] ? { requirement_id: requirementList[0].id } : {}),
      expected_outcome:
        "All interactive steps complete cleanly, DOM/state updates as expected, and zero uncaught console/page/HTTP errors occur.",
      route: input.defaultRoute,
      viewports: [viewports[0] ?? "desktop"],
      steps: input.steps.filter(
        (x): x is FunctionalQaInteractionStep => Boolean(x && typeof x === "object"),
      ),
      priority: "critical",
    });
  }

  // Merge API checks
  const rawApiList = [
    ...(explicit && Array.isArray(explicit.api_checks) ? explicit.api_checks : []),
    ...(Array.isArray(input.apiChecks) ? input.apiChecks : []),
  ];
  rawApiList.forEach((rawApi, idx) => {
    if (!rawApi || typeof rawApi !== "object") return;
    const rec = rawApi as Record<string, unknown>;
    const urlPath = typeof rec.path_or_url === "string"
      ? rec.path_or_url.trim()
      : typeof rec.url === "string"
        ? rec.url.trim()
        : "";
    if (!urlPath) return;
    apiChecks.push({
      id: sanitizeQaText(rec.id ?? `api-${idx + 1}`, 60),
      name: sanitizeQaText(rec.name ?? `API check ${idx + 1}`, 120),
      method: (
        ["GET", "POST", "PUT", "PATCH", "DELETE"].includes(String(rec.method ?? "GET").toUpperCase())
          ? String(rec.method ?? "GET").toUpperCase()
          : "GET"
      ) as FunctionalQaApiCheckSpec["method"],
      path_or_url: urlPath,
      ...(rec.headers && typeof rec.headers === "object"
        ? { headers: rec.headers as Record<string, string> }
        : {}),
      ...(rec.body !== undefined ? { body: rec.body } : {}),
      ...(rec.expected_status !== undefined
        ? { expected_status: rec.expected_status as number | number[] }
        : {}),
      ...(Array.isArray(rec.expected_json_keys)
        ? { expected_json_keys: rec.expected_json_keys.map(String) }
        : {}),
      ...(typeof rec.expected_body_includes === "string"
        ? { expected_body_includes: rec.expected_body_includes }
        : {}),
      ...(typeof rec.requirement_id === "string" ? { requirement_id: rec.requirement_id } : {}),
      ...(typeof rec.cleanup_path_or_url === "string"
        ? { cleanup_path_or_url: rec.cleanup_path_or_url }
        : {}),
      ...(rec.cleanup_method === "DELETE" || rec.cleanup_method === "POST"
        ? { cleanup_method: rec.cleanup_method }
        : {}),
    });
  });

  // Merge DB checks
  const rawDbList = [
    ...(explicit && Array.isArray(explicit.db_checks) ? explicit.db_checks : []),
    ...(Array.isArray(input.dbChecks) ? input.dbChecks : []),
  ];
  rawDbList.forEach((rawDb, idx) => {
    if (!rawDb || typeof rawDb !== "object") return;
    const rec = rawDb as Record<string, unknown>;
    const sql = typeof rec.sql === "string" ? rec.sql.trim() : "";
    if (!sql) return;
    dbChecks.push({
      id: sanitizeQaText(rec.id ?? `db-${idx + 1}`, 60),
      name: sanitizeQaText(rec.name ?? `DB persistence check ${idx + 1}`, 120),
      sql,
      ...(Array.isArray(rec.params) ? { params: rec.params } : {}),
      ...(typeof rec.expected_min_rows === "number"
        ? { expected_min_rows: rec.expected_min_rows }
        : {}),
      ...(typeof rec.expected_max_rows === "number"
        ? { expected_max_rows: rec.expected_max_rows }
        : {}),
      ...(typeof rec.expected_column === "string"
        ? { expected_column: rec.expected_column }
        : {}),
      ...(rec.expected_value !== undefined ? { expected_value: rec.expected_value } : {}),
      ...(typeof rec.requirement_id === "string" ? { requirement_id: rec.requirement_id } : {}),
    });
  });

  // If no explicit workflows were passed, synthesize realistic baseline scenarios
  // anchored strictly in observable page & viewport behavior (without inventing features).
  if (workflows.length === 0) {
    workflows.push({
      id: "nav-initial-render",
      suite: "navigation",
      title: input.target
        ? `Route load and initial render (${sanitizeQaText(input.target, 60)})`
        : "Primary route load, interactive surface & zero runtime errors",
      ...(requirementList[0] ? { requirement_id: requirementList[0].id } : {}),
      expected_outcome:
        "Target page renders non-empty visible content, exposes interactive controls, completes asset requests cleanly, and emits zero uncaught runtime errors.",
      route: input.defaultRoute,
      viewports: [viewports[0] ?? "desktop"],
      steps: [{ action: "wait_for", wait_state: "networkidle", ms: 2000 }],
      priority: "critical",
    });

    for (const vp of viewports) {
      if (vp === "mobile" || vp === "tablet" || input.scope === "full_app") {
        workflows.push({
          id: `responsive-${vp}`,
          suite: "responsive_interaction",
          title: `Responsive viewport stability & zero horizontal overflow (${vp})`,
          expected_outcome: `Layout fits cleanly within ${vp} viewport bounds with no horizontal overflow or page errors.`,
          route: input.defaultRoute,
          viewports: [vp],
          steps: [
            { action: "set_viewport", preset: vp },
            { action: "wait_for", wait_state: "networkidle", ms: 1500 },
          ],
          priority: vp === "mobile" ? "high" : "medium",
        });
      }
    }
  }

  // Requirement traceability check
  const coveredReqIds = new Set<string>();
  for (const wf of workflows) {
    if (wf.requirement_id) coveredReqIds.add(wf.requirement_id);
  }
  for (const api of apiChecks) {
    if (api.requirement_id) coveredReqIds.add(api.requirement_id);
  }
  for (const db of dbChecks) {
    if (db.requirement_id) coveredReqIds.add(db.requirement_id);
  }

  const unmappedRequirements: string[] = [];
  for (const req of requirementList) {
    if (!coveredReqIds.has(req.id)) {
      // Attach any unmapped requirement note so the report surfaces whether it was verified
      unmappedRequirements.push(`${req.id}: ${req.text}`);
    }
  }

  const categories = {
    navigation: workflows
      .filter((w) => w.suite === "navigation")
      .map((w) => w.title),
    interactive_components: workflows
      .filter((w) => w.suite === "interactive_components")
      .map((w) => w.title),
    authentication: workflows
      .filter((w) => w.suite === "authentication")
      .map((w) => w.title),
    backend_integration: [
      ...workflows.filter((w) => w.suite === "backend_integration").map((w) => w.title),
      ...apiChecks.map((a) => `API: ${a.name}`),
      ...dbChecks.map((d) => `DB: ${d.name}`),
    ],
    responsive_interaction: workflows
      .filter((w) => w.suite === "responsive_interaction")
      .map((w) => w.title),
  };

  const derivedFrom: string[] = [`scope:${input.scope}`];
  if (requirementList.length > 0) derivedFrom.push(`requirements(${requirementList.length})`);
  if (wsMeta.hasAuthSignals) derivedFrom.push("workspace:auth");
  if (wsMeta.hasApiSignals) derivedFrom.push("workspace:api");
  if (wsMeta.hasDbSignals) derivedFrom.push("workspace:database");
  if (explicit) derivedFrom.push("explicit_test_plan");

  return {
    plan_id: `fqap_${randomUUID().slice(0, 10)}`,
    scope: input.scope,
    ...(input.target ? { target: sanitizeQaText(input.target, 160) } : {}),
    summary: `Functional QA plan (${input.scope}) covering ${workflows.length} browser scenario(s), ${apiChecks.length} API check(s), and ${dbChecks.length} DB persistence check(s) across ${viewports.join(", ")}.`,
    derived_from: derivedFrom,
    viewports,
    categories,
    workflows,
    api_checks: apiChecks,
    db_checks: dbChecks,
    unmapped_requirements: unmappedRequirements,
    created_at: new Date().toISOString(),
  };
}

// ============================================================================
// Root-Cause Diagnosis & 11-Category Failure Classification
// ============================================================================

export function diagnoseFunctionalFailure(input: {
  testId: string;
  suite: string;
  title: string;
  requirementId?: string;
  expected: string;
  actual: string;
  errorText?: string;
  consoleErrors?: string[];
  pageErrors?: string[];
  failedRequests?: string[];
  networkEvents?: FunctionalQaNetworkEvent[];
  httpStatus?: number | null;
  horizontalOverflow?: boolean;
  viewport?: string;
  url?: string;
  serverLogExcerpt?: string;
  dbErrorText?: string;
  missingEnvKeys?: string[];
  wsMeta?: Awaited<ReturnType<typeof inspectWorkspaceCapabilitiesForQa>>;
}): FunctionalFailureRecord {
  const errLower = (input.errorText || input.actual || "").toLowerCase();
  const consoleJoined = (input.consoleErrors ?? []).join(" | ").toLowerCase();
  const pageErrJoined = (input.pageErrors ?? []).join(" | ").toLowerCase();
  const netFailed = (input.networkEvents ?? []).filter((n) => !n.ok || (n.status !== null && n.status >= 400));
  const netJoined = [
    ...(input.failedRequests ?? []),
    ...netFailed.map((n) => `${n.method} ${n.url} -> ${n.status ?? n.failureText ?? "failed"} ${n.responseSnippet ?? ""}`),
  ]
    .join(" | ")
    .toLowerCase();
  const dbJoined = (input.dbErrorText || "").toLowerCase();
  const serverJoined = (input.serverLogExcerpt || "").toLowerCase();

  let category: FunctionalFailureCategory = "UNKNOWN_FAILURE";
  let severity: FunctionalFailureRecord["severity"] = "high";
  let rootCause = input.actual;
  let suggestedFix = "Inspect the failing interaction, network response, and component/handler implementation before retesting.";
  let suspectedFiles: string[] = [];

  const allNet = input.networkEvents ?? [];
  let lastAuthRecoveryIdx = -1;
  let hasUnresolvedAuthError = false;
  for (let idx = 0; idx < allNet.length; idx += 1) {
    const ev = allNet[idx]!;
    if (ev.status === 401 || ev.status === 403) {
      hasUnresolvedAuthError = true;
    } else if (
      ev.ok &&
      ev.status !== null &&
      ev.status >= 200 &&
      ev.status < 300 &&
      /\/(login|register|signup|signin|session|me|auth|token)\b/i.test(ev.url)
    ) {
      lastAuthRecoveryIdx = idx;
      hasUnresolvedAuthError = false;
    }
  }
  const effectiveNetFailed = allNet.filter((ev, idx) => {
    if (ev.ok && (ev.status === null || ev.status < 400)) return false;
    if ((ev.status === 401 || ev.status === 403) && idx < lastAuthRecoveryIdx) {
      return false;
    }
    return true;
  });
  const effectiveFailedRequests = hasUnresolvedAuthError
    ? (input.failedRequests ?? [])
    : (input.failedRequests ?? []).filter((r) => !/\(HTTP (401|403)\)/i.test(r));
  const effectiveNetJoined = [
    ...effectiveFailedRequests,
    ...effectiveNetFailed.map((n) => `${n.method} ${n.url} -> ${n.status ?? n.failureText ?? "failed"} ${n.responseSnippet ?? ""}`),
  ]
    .join(" | ")
    .toLowerCase();
  const jsConsoleErrors = hasUnresolvedAuthError
    ? (input.consoleErrors ?? [])
    : (input.consoleErrors ?? []).filter(
        (c) => !/failed to load resource: the server responded with a status of (401|403)/i.test(c),
      );
  const effectiveConsoleJoined = jsConsoleErrors.join(" | ").toLowerCase();

  if (
    /chromium.*unavailable|playwright.*not installed|executable.*not found|browser.*unavailable|worker exited without/i.test(
      errLower,
    )
  ) {
    category = "TEST_INFRASTRUCTURE_FAILURE";
    severity = "critical";
    rootCause = "Headless Chromium or Playwright worker infrastructure failed or is unavailable in this environment.";
    suggestedFix = "Verify Playwright/Chromium runtime availability and retry Functional QA.";
  } else if (
    (input.missingEnvKeys && input.missingEnvKeys.length > 0) ||
    /missing.*env|environment variable|not configured.*secret|econnrefused|server unavailable|not running/i.test(
      `${errLower} ${serverJoined}`,
    )
  ) {
    category = "ENVIRONMENT_FAILURE";
    severity = "critical";
    rootCause =
      input.missingEnvKeys && input.missingEnvKeys.length > 0
        ? `Required environment variable(s) appear unset: ${input.missingEnvKeys.join(", ")}.`
        : "Application server or runtime dependency refused connection or failed environment initialization.";
    suggestedFix = "Ensure required env variables are configured via set_env and the application server is running cleanly.";
  } else if (
    dbJoined.length > 0 ||
    input.suite === "backend_integration" && /sqlite|sql|database|constraint|no such table|column|foreign key|persistence/i.test(`${errLower} ${serverJoined} ${effectiveNetJoined}`) ||
    /sqlite|sql error|no such table|unique constraint|database_url/i.test(`${errLower} ${serverJoined} ${effectiveNetJoined}`)
  ) {
    category = "DATABASE_FAILURE";
    severity = "critical";
    rootCause = input.dbErrorText
      ? `Database verification failed: ${sanitizeQaText(input.dbErrorText, 240)}`
      : "Database query, schema, constraint, or persistence check failed during backend execution.";
    suggestedFix = "Inspect SQL queries, schema/migrations in db, and backend persistence writes.";
    suspectedFiles = input.wsMeta?.suspectedServerFiles ?? [];
  } else if (
    (input.horizontalOverflow && input.suite !== "authentication") ||
    input.suite === "responsive_interaction"
  ) {
    category = "RESPONSIVE_FAILURE";
    severity = "high";
    rootCause = input.horizontalOverflow
      ? `Horizontal overflow detected at viewport ${input.viewport ?? "unknown"} breaking responsive layout or interactive reachability.`
      : "Responsive layout or mobile navigation interaction failed at target viewport dimensions.";
    suggestedFix = "Fix responsive CSS grid/flex rules, mobile menu toggle wiring, and max-width constraints.";
    suspectedFiles = input.wsMeta?.suspectedFrontendFiles.slice(0, 5) ?? [];
  } else if (
    input.suite === "authentication" ||
    input.httpStatus === 401 ||
    input.httpStatus === 403 ||
    hasUnresolvedAuthError ||
    /unauthorized|forbidden|authentication|session.*expired|invalid credentials|login.*fail|token.*invalid/i.test(
      errLower,
    )
  ) {
    category = "AUTHENTICATION_FAILURE";
    severity = "critical";
    rootCause =
      "Authentication, session cookie/token persistence, or protected-route authorization check failed.";
    suggestedFix = "Verify auth credentials validation, session cookie/header issuance, and protected route middleware.";
    suspectedFiles =
      input.wsMeta?.suspectedAuthFiles.length
        ? input.wsMeta.suspectedAuthFiles
        : input.wsMeta?.suspectedServerFiles ?? [];
  } else if (
    input.httpStatus === 400 ||
    input.httpStatus === 422 ||
    effectiveNetFailed.some((n) => n.status === 400 || n.status === 422) ||
    /validation|required field|invalid email|invalid input|schema.*error|form.*validation/i.test(
      `${errLower} ${effectiveNetJoined}`,
    )
  ) {
    category = "VALIDATION_FAILURE";
    severity = "high";
    rootCause =
      "Input validation rejected submitted data or failed to enforce expected client/server validation constraints.";
    suggestedFix = "Align client-side form constraints and server-side request schema validation with clear error feedback.";
    suspectedFiles = [
      ...(input.wsMeta?.suspectedFrontendFiles.slice(0, 3) ?? []),
      ...(input.wsMeta?.suspectedServerFiles.slice(0, 3) ?? []),
    ];
  } else if (
    /overflow|viewport|mobile|tablet|clipped|offscreen|tap target/i.test(errLower)
  ) {
    category = "RESPONSIVE_FAILURE";
    severity = "high";
    rootCause = "Responsive layout or mobile navigation interaction failed at target viewport dimensions.";
    suggestedFix = "Fix responsive CSS grid/flex rules, mobile menu toggle wiring, and max-width constraints.";
    suspectedFiles = input.wsMeta?.suspectedFrontendFiles.slice(0, 5) ?? [];
  } else if (
    /expected url|navigation|http 404|\b404\b|page not found|route not found|redirect|history|back/i.test(errLower) ||
    effectiveNetFailed.some((n) => n.status === 404 && n.resourceType === "document")
  ) {
    category = "ROUTING_FAILURE";
    severity = "high";
    rootCause = "Route navigation, redirect destination, or page endpoint resolution failed (404 or wrong URL).";
    suggestedFix = "Verify client router paths, link href targets, and server SPA/route fallback handlers.";
    suspectedFiles = input.wsMeta?.suspectedFrontendFiles.slice(0, 4) ?? [];
  } else if (
    (typeof input.httpStatus === "number" && input.httpStatus >= 400) ||
    effectiveNetFailed.length > 0 ||
    input.suite === "backend_integration" ||
    /fetch|http\s+\d{3}|endpoint|status\s+\d{3}|timeout.*api|api.*error/i.test(`${errLower} ${serverJoined}`)
  ) {
    category = "API_FAILURE";
    severity = "critical";
    const sample = effectiveNetFailed[0];
    rootCause = sample
      ? `Backend HTTP request ${sample.method} ${sample.url} failed (${sample.status ?? sample.failureText ?? "error"}).`
      : "API request failed, timed out, or returned an unexpected HTTP response.";
    suggestedFix = "Check frontend request path/payload matching and backend route handler error paths.";
    suspectedFiles = [
      ...(input.wsMeta?.suspectedServerFiles.slice(0, 4) ?? []),
      ...(input.wsMeta?.suspectedFrontendFiles.slice(0, 2) ?? []),
    ];
  } else if (
    (input.pageErrors && input.pageErrors.length > 0) ||
    jsConsoleErrors.length > 0 ||
    /referenceerror|typeerror|syntaxerror|uncaught|cannot read|is not a function/i.test(
      `${errLower} ${pageErrJoined} ${effectiveConsoleJoined}`,
    )
  ) {
    category = "FRONTEND_ERROR";
    severity = "critical";
    const firstErr = input.pageErrors?.[0] || jsConsoleErrors[0] || input.actual;
    rootCause = `Frontend runtime JavaScript error: ${sanitizeQaText(firstErr, 220)}`;
    suggestedFix = "Fix the uncaught client-side exception or broken module import.";
    suspectedFiles = input.wsMeta?.suspectedFrontendFiles.slice(0, 5) ?? [];
  } else if (
    /timeout|waiting for locator|not visible|dom or route change|expected text|not found|button|modal|click|fill|select/i.test(
      errLower,
    )
  ) {
    category = "UI_INTERACTION_FAILURE";
    severity = "high";
    rootCause = `UI element or interaction did not produce the expected state change: ${sanitizeQaText(input.actual, 220)}`;
    suggestedFix = "Verify element selectors/ARIA labels, event handler bindings, state updates, and async loading feedback.";
    suspectedFiles = input.wsMeta?.suspectedFrontendFiles.slice(0, 5) ?? [];
  }

  return {
    id: `fqa_fail_${randomUUID().slice(0, 8)}`,
    test_id: input.testId,
    suite: input.suite,
    ...(input.requirementId ? { requirement_id: input.requirementId } : {}),
    category,
    severity,
    title: sanitizeQaText(input.title, 140),
    expected: sanitizeQaText(input.expected, 240),
    actual: sanitizeQaText(input.actual, 260),
    root_cause: sanitizeQaText(rootCause, 300),
    suspected_files: Array.from(new Set(suspectedFiles)).slice(0, 6),
    suggested_fix: sanitizeQaText(suggestedFix, 260),
    evidence: {
      console_errors: (input.consoleErrors ?? []).slice(0, 5).map((e) => sanitizeQaText(e, 220)),
      page_errors: (input.pageErrors ?? []).slice(0, 5).map((e) => sanitizeQaText(e, 220)),
      failed_requests: (input.failedRequests ?? []).slice(0, 6).map((e) => sanitizeQaText(e, 220)),
      network_samples: netFailed
        .slice(0, 5)
        .map((n) => sanitizeQaText(`${n.method} ${n.url} -> ${n.status ?? n.failureText ?? "ERR"} ${n.responseSnippet ?? ""}`, 220)),
      ...(input.serverLogExcerpt
        ? { server_log_excerpt: sanitizeQaText(input.serverLogExcerpt, 280) }
        : {}),
      ...(input.dbErrorText
        ? { db_state_note: sanitizeQaText(input.dbErrorText, 240) }
        : {}),
      ...(input.viewport ? { viewport: input.viewport } : {}),
      ...(input.url ? { url: sanitizeUrlForReport(input.url) } : {}),
    },
  };
}

// ============================================================================
// Authorized Loopback HTTP API & Ephemeral SQLite Persistence Checks
// ============================================================================

function getJsonPathValue(obj: unknown, keyPath: string): boolean {
  if (!obj || typeof obj !== "object") return false;
  const parts = keyPath.split(".").filter(Boolean);
  let cur: unknown = obj;
  for (const part of parts) {
    if (!cur || typeof cur !== "object" || !(part in (cur as Record<string, unknown>))) {
      return false;
    }
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur !== undefined;
}

export async function runFunctionalApiChecks(input: {
  baseUrl: string;
  checks: FunctionalQaApiCheckSpec[];
  dataManager: FunctionalTestDataManager;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<NonNullable<FunctionalQaRunnerOutput["apiResults"]>> {
  const results: NonNullable<FunctionalQaRunnerOutput["apiResults"]> = [];
  // Simple per-run cookie jar so login -> protected endpoint -> logout works naturally
  const cookieJar = new Map<string, string>();

  const buildCookieHeader = () =>
    Array.from(cookieJar.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");

  const captureSetCookies = (headers: Headers) => {
    const anyHeaders = headers as Headers & { getSetCookie?: () => string[] };
    const setCookies =
      typeof anyHeaders.getSetCookie === "function"
        ? anyHeaders.getSetCookie()
        : headers.get("set-cookie")
          ? [headers.get("set-cookie")!]
          : [];
    for (const raw of setCookies) {
      const pair = raw.split(";")[0]?.trim();
      if (!pair) continue;
      const eq = pair.indexOf("=");
      if (eq > 0) {
        cookieJar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
      }
    }
  };

  for (let i = 0; i < input.checks.length; i += 1) {
    const chk = input.checks[i]!;
    const startedAt = Date.now();
    const id = chk.id || `api-${i + 1}`;
    const method = (chk.method || "GET").toUpperCase();
    let targetUrl = "";
    try {
      const interpolatedPath = input.dataManager.interpolateValue(chk.path_or_url);
      targetUrl = interpolatedPath.startsWith("http")
        ? interpolatedPath
        : new URL(interpolatedPath, input.baseUrl).toString();
      if (!isAllowedLocalTargetUrl(targetUrl)) {
        throw new Error(`SSRF blocked: API check URL '${targetUrl}' is not a loopback address.`);
      }
    } catch (err) {
      results.push({
        id,
        name: chk.name,
        ok: false,
        status: null,
        method,
        url: sanitizeUrlForReport(chk.path_or_url),
        error: input.dataManager.redactForReport(err instanceof Error ? err.message : String(err)),
        ...(chk.requirement_id ? { requirement_id: chk.requirement_id } : {}),
        durationMs: Date.now() - startedAt,
      });
      continue;
    }

    const reqHeaders = new Headers();
    if (chk.headers) {
      for (const [hk, hv] of Object.entries(chk.headers)) {
        reqHeaders.set(hk, input.dataManager.interpolateValue(String(hv)));
      }
    }
    const cookieStr = buildCookieHeader();
    if (cookieStr && !reqHeaders.has("cookie")) {
      reqHeaders.set("cookie", cookieStr);
    }

    let bodyStr: string | undefined;
    if (chk.body !== undefined && method !== "GET" && method !== "HEAD") {
      const interpolatedBody = input.dataManager.interpolateValue(chk.body);
      if (typeof interpolatedBody === "string") {
        bodyStr = interpolatedBody;
      } else {
        bodyStr = JSON.stringify(interpolatedBody);
        if (!reqHeaders.has("content-type")) {
          reqHeaders.set("content-type", "application/json");
        }
      }
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(10_000, input.timeoutMs));
    const onParentAbort = () => controller.abort();
    input.signal?.addEventListener("abort", onParentAbort, { once: true });

    try {
      const resp = await fetch(targetUrl, {
        method,
        headers: reqHeaders,
        body: bodyStr,
        signal: controller.signal,
        redirect: "manual",
      });
      captureSetCookies(resp.headers);
      const rawText = await resp.text().catch(() => "");
      const safeSnippet = input.dataManager.redactForReport(rawText.slice(0, 260));
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawText);
      } catch {
        parsedJson = undefined;
      }

      const expectedStatuses = Array.isArray(chk.expected_status)
        ? chk.expected_status
        : typeof chk.expected_status === "number"
          ? [chk.expected_status]
          : null;

      let ok = expectedStatuses
        ? expectedStatuses.includes(resp.status)
        : resp.status >= 200 && resp.status < 300;
      let errMsg: string | undefined;

      if (!ok) {
        errMsg = `HTTP ${resp.status}${safeSnippet ? `: ${safeSnippet}` : ""}`;
      } else if (chk.expected_body_includes && !rawText.includes(input.dataManager.interpolateValue(chk.expected_body_includes))) {
        ok = false;
        errMsg = `Response body did not include '${sanitizeQaText(chk.expected_body_includes, 80)}'.`;
      } else if (chk.expected_json_keys && chk.expected_json_keys.length > 0) {
        const missing = chk.expected_json_keys.filter((k) => !getJsonPathValue(parsedJson, k));
        if (missing.length > 0) {
          ok = false;
          errMsg = `Missing expected JSON keys: ${missing.join(", ")}`;
        }
      }

      // Track synthetic cleanup if an explicit cleanup URL was provided and creation succeeded
      if (ok && method === "POST" && chk.cleanup_path_or_url) {
        const cleanTemplate = chk.cleanup_path_or_url;
        const createdId =
          parsedJson && typeof parsedJson === "object" && "id" in (parsedJson as Record<string, unknown>)
            ? String((parsedJson as Record<string, unknown>).id)
            : "";
        const cleanUrl = cleanTemplate.includes("{{id}}") && createdId
          ? cleanTemplate.replaceAll("{{id}}", encodeURIComponent(createdId))
          : cleanTemplate;
        const resolvedCleanUrl = cleanUrl.startsWith("http")
          ? cleanUrl
          : new URL(cleanUrl, input.baseUrl).toString();
        if (isAllowedLocalTargetUrl(resolvedCleanUrl)) {
          input.dataManager.trackSyntheticMutation({
            kind: "api_record",
            label: `${chk.cleanup_method || "DELETE"} ${sanitizeUrlForReport(resolvedCleanUrl)}`,
            cleanupFn: async () => {
              const r = await fetch(resolvedCleanUrl, {
                method: chk.cleanup_method || "DELETE",
                headers: buildCookieHeader() ? { cookie: buildCookieHeader() } : undefined,
              });
              return r.ok || r.status === 404;
            },
          });
        }
      }

      results.push({
        id,
        name: chk.name,
        ok,
        status: resp.status,
        method,
        url: sanitizeUrlForReport(targetUrl),
        ...(errMsg ? { error: errMsg } : {}),
        ...(safeSnippet ? { responseSnippet: safeSnippet } : {}),
        ...(chk.requirement_id ? { requirement_id: chk.requirement_id } : {}),
        durationMs: Date.now() - startedAt,
      });
    } catch (err) {
      if (input.signal?.aborted) {
        throw new DOMException("Functional QA API check aborted.", "AbortError");
      }
      results.push({
        id,
        name: chk.name,
        ok: false,
        status: null,
        method,
        url: sanitizeUrlForReport(targetUrl),
        error: input.dataManager.redactForReport(err instanceof Error ? err.message : String(err)),
        ...(chk.requirement_id ? { requirement_id: chk.requirement_id } : {}),
        durationMs: Date.now() - startedAt,
      });
    } finally {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onParentAbort);
    }
  }

  return results;
}

export async function runFunctionalDbChecks(input: {
  workspaceOwnerId: string;
  projectId: string;
  checks: FunctionalQaDbCheckSpec[];
  dataManager: FunctionalTestDataManager;
}): Promise<NonNullable<FunctionalQaRunnerOutput["dbResults"]>> {
  const results: NonNullable<FunctionalQaRunnerOutput["dbResults"]> = [];
  if (input.checks.length === 0) return results;

  const dbPath = getProjectDatabaseFilePath(input.workspaceOwnerId, input.projectId);
  if (!existsSync(dbPath)) {
    for (let i = 0; i < input.checks.length; i += 1) {
      const chk = input.checks[i]!;
      results.push({
        id: chk.id || `db-${i + 1}`,
        name: chk.name,
        ok: false,
        error: "Ephemeral project SQLite database does not exist yet on disk.",
        ...(chk.requirement_id ? { requirement_id: chk.requirement_id } : {}),
        durationMs: 0,
      });
    }
    return results;
  }

  for (let i = 0; i < input.checks.length; i += 1) {
    const chk = input.checks[i]!;
    const id = chk.id || `db-${i + 1}`;
    const startedAt = Date.now();
    const rawSql = chk.sql.trim();
    // Strict read-only guard on DB checks so QA verification inspects state safely
    if (!/^(SELECT|WITH|PRAGMA)\b/i.test(rawSql) || /;/.test(rawSql.replace(/;+$/, ""))) {
      results.push({
        id,
        name: chk.name,
        ok: false,
        error: "DB verification check rejected: only single read-only SELECT/WITH/PRAGMA statements are permitted.",
        ...(chk.requirement_id ? { requirement_id: chk.requirement_id } : {}),
        durationMs: Date.now() - startedAt,
      });
      continue;
    }

    try {
      const interpolatedSql = input.dataManager.interpolateValue(rawSql);
      const execOut = await executeProjectSql(
        input.workspaceOwnerId,
        input.projectId,
        interpolatedSql,
      );
      const rows = execOut.rows ?? [];
      const rowCount = rows.length;
      let ok = true;
      let errMsg: string | undefined;

      if (typeof chk.expected_min_rows === "number" && rowCount < chk.expected_min_rows) {
        ok = false;
        errMsg = `Expected at least ${chk.expected_min_rows} row(s), got ${rowCount}.`;
      } else if (typeof chk.expected_max_rows === "number" && rowCount > chk.expected_max_rows) {
        ok = false;
        errMsg = `Expected at most ${chk.expected_max_rows} row(s), got ${rowCount}.`;
      } else if (chk.expected_column) {
        const firstRow = rows[0];
        if (!firstRow || !(chk.expected_column in firstRow)) {
          ok = false;
          errMsg = `Expected column '${chk.expected_column}' missing in result row.`;
        } else if (
          chk.expected_value !== undefined &&
          firstRow[chk.expected_column] !== input.dataManager.interpolateValue(chk.expected_value)
        ) {
          ok = false;
          errMsg = `Column '${chk.expected_column}' value '${String(firstRow[chk.expected_column])}' did not match expected '${String(chk.expected_value)}'.`;
        }
      }

      results.push({
        id,
        name: chk.name,
        ok,
        rowCount,
        ...(errMsg ? { error: errMsg } : {}),
        ...(chk.requirement_id ? { requirement_id: chk.requirement_id } : {}),
        durationMs: Date.now() - startedAt,
      });
    } catch (err) {
      results.push({
        id,
        name: chk.name,
        ok: false,
        error: input.dataManager.redactForReport(err instanceof Error ? err.message : String(err)),
        ...(chk.requirement_id ? { requirement_id: chk.requirement_id } : {}),
        durationMs: Date.now() - startedAt,
      });
    }
  }

  return results;
}

// ============================================================================
// Structured Test Report & Bounded Regression / Iteration Evaluator
// ============================================================================

export function buildFunctionalQaReport(input: {
  iteration: number;
  maxIterations: number;
  scope: FunctionalQaScope;
  target?: string;
  targetUrl: string;
  targetSource: FunctionalQaRunRecord["target_source"];
  repairMode: FunctionalQaRepairMode;
  verificationStatus: FunctionalQaVerificationStatus;
  plan: FunctionalTestPlan;
  requirements?: unknown;
  scenarioResults: ErenBrowserFunctionalQaScenarioResult[];
  apiResults?: NonNullable<FunctionalQaRunnerOutput["apiResults"]>;
  dbResults?: NonNullable<FunctionalQaRunnerOutput["dbResults"]>;
  fixesApplied?: FunctionalRepairAttempt[];
  previousRuns?: FunctionalQaRunRecord[];
  cleanupStatus: FunctionalCleanupStatus;
  environmentIssue?: string;
  browserUnavailableReason?: string;
  aborted?: boolean;
  serverLogExcerpt?: string;
  missingEnvKeys?: string[];
  wsMeta?: Awaited<ReturnType<typeof inspectWorkspaceCapabilitiesForQa>>;
  durationMs: number;
}): FunctionalQaRunRecord {
  const suitesMap = new Map<string, FunctionalQaScenarioRunResult[]>();
  const pushToSuite = (suiteName: string, item: FunctionalQaScenarioRunResult) => {
    const arr = suitesMap.get(suiteName) ?? [];
    arr.push(item);
    suitesMap.set(suiteName, arr);
  };

  const failures: FunctionalFailureRecord[] = [];
  const wfById = new Map(input.plan.workflows.map((w) => [w.id, w]));

  // 1. Browser scenario results
  for (const sr of input.scenarioResults) {
    const wf = wfById.get(sr.id);
    const allowSet = new Set(wf?.allowHttpStatuses ?? []);
    const netEvents = sr.networkEvents ?? [];
    let lastAuthRecoveryIdx = -1;
    for (let i = 0; i < netEvents.length; i += 1) {
      const ev = netEvents[i];
      if (
        ev &&
        ev.ok &&
        ev.status !== null &&
        ev.status >= 200 &&
        ev.status < 300 &&
        /\/(login|register|signup|signin|session|me|auth|token)\b/i.test(ev.url)
      ) {
        lastAuthRecoveryIdx = i;
      }
    }
    const disallowedNetEvent = netEvents.find((ev, i) => {
      if (!ev || ev.ok || ev.status === null || ev.status < 400) return false;
      if (allowSet.has(ev.status)) return false;
      if (ev.status === 404 && /\/favicon\.ico(?:$|\?)/i.test(ev.url)) return false;
      if ((ev.status === 401 || ev.status === 403) && i < lastAuthRecoveryIdx) return false;
      if (
        lastAuthRecoveryIdx === -1 &&
        ev.method === "GET" &&
        (ev.status === 401 || ev.status === 403) &&
        /\/(?:me|session|whoami|current-user|auth\/(?:me|session|status))(?:\?|$)/i.test(ev.url)
      ) {
        return false;
      }
      const isRequiredAsset =
        ev.resourceType === "script" ||
        ev.resourceType === "stylesheet" ||
        ev.resourceType === "font" ||
        ev.resourceType === "media" ||
        ev.resourceType === "manifest" ||
        (ev.resourceType === "image" && !/\/favicon\.ico(?:$|\?)/i.test(ev.url));
      return (
        ev.resourceType === "xhr" ||
        ev.resourceType === "fetch" ||
        ev.resourceType === "document" ||
        isRequiredAsset ||
        /\/api\//i.test(ev.url)
      );
    });
    const hasOverflow =
      sr.domSummary?.horizontalOverflow &&
      (sr.suite === "responsive_interaction" || sr.viewport.includes("390") || sr.viewport.includes("768"));
    const hasUnrenderedMath = Boolean(sr.domSummary?.mathCheck?.hasUnrenderedMath);
    const hasSecurityErrorConsole = (sr.consoleErrors ?? []).some((c) => /SecurityError/i.test(c));
    const hasUncaughtPageError = (sr.pageErrors ?? []).length > 0;
    const hasEmptyDom = Boolean(sr.domSummary && sr.domSummary.bodyTextLength === 0);
    const hasBrokenImages = Boolean(sr.domSummary && (sr.domSummary.brokenImages ?? 0) > 0);
    const missingControls = sr.domSummary?.missingControls ?? [];
    const hasMissingInteractiveControls =
      missingControls.length > 0 ||
      Boolean(
        sr.domSummary &&
          typeof wf?.minInteractiveCount === "number" &&
          sr.domSummary.interactiveCount < wf.minInteractiveCount,
      ) ||
      Boolean(
        sr.domSummary &&
          (sr.suite === "interactive_components" || sr.suite === "authentication") &&
          sr.domSummary.interactiveCount === 0,
      );
    const hasDisallowedHttpError =
      (typeof sr.httpStatus === "number" && sr.httpStatus >= 400 && !allowSet.has(sr.httpStatus)) ||
      Boolean(disallowedNetEvent);
    const scenarioPassed =
      sr.ok &&
      !hasOverflow &&
      !hasUnrenderedMath &&
      !hasSecurityErrorConsole &&
      !hasUncaughtPageError &&
      !hasEmptyDom &&
      !hasBrokenImages &&
      !hasMissingInteractiveControls &&
      !hasDisallowedHttpError;
    const errText =
      sr.error ||
      (typeof sr.httpStatus === "number" && sr.httpStatus >= 400 && !allowSet.has(sr.httpStatus)
        ? `Page load returned HTTP ${sr.httpStatus}.`
        : disallowedNetEvent
          ? `Disallowed HTTP ${disallowedNetEvent.status} on ${disallowedNetEvent.method} ${disallowedNetEvent.url}.`
          : hasUncaughtPageError
            ? `Uncaught page error: ${sr.pageErrors[0]}`
            : hasSecurityErrorConsole
              ? `Console SecurityError detected: ${sr.consoleErrors.find((c) => /SecurityError/i.test(c))}`
              : hasEmptyDom
                ? "Rendered page body was empty (0 visible characters)."
                : hasBrokenImages
                  ? `${sr.domSummary?.brokenImages} broken image(s) detected on rendered page.`
                  : hasMissingInteractiveControls
                    ? missingControls.length > 0
                      ? `Missing required interactive control(s): ${missingControls.join(", ")}.`
                      : `Missing required interactive controls (interactiveCount=${sr.domSummary?.interactiveCount ?? 0}).`
                    : hasUnrenderedMath
                      ? `Unrendered LaTeX delimiters detected: ${(sr.domSummary?.mathCheck?.unrenderedTokens ?? []).join(", ")}`
                      : hasOverflow
                        ? `Horizontal overflow detected (${sr.domSummary?.scrollWidth}px > ${sr.domSummary?.innerWidth}px) at ${sr.viewport}.`
                        : undefined);

    const expected =
      wf?.expected_outcome || "Scenario completes cleanly without errors.";
    const actual = scenarioPassed
      ? `Completed ${sr.stepResults.length} step(s) at ${sr.finalUrl || sr.routeUrl} with zero page errors${sr.domSummary ? ` (${sr.domSummary.interactiveCount} interactive control(s))` : ""}.`
      : errText || "Scenario failed during execution.";

    pushToSuite(sr.suite || "workflows", {
      id: sr.id,
      suite: sr.suite || "workflows",
      title: sr.title,
      ...(wf?.requirement_id ? { requirement_id: wf.requirement_id } : {}),
      status: scenarioPassed ? "passed" : "failed",
      expected_outcome: expected,
      actual_outcome: actual,
      viewport: sr.viewport,
      duration_ms: sr.durationMs,
      route_url: sr.routeUrl,
      final_url: sr.finalUrl,
      step_results: sr.stepResults,
      console_errors: sr.consoleErrors,
      page_errors: sr.pageErrors,
      failed_requests: sr.failedRequests,
      network_events: sr.networkEvents,
      ...(sr.domSummary
        ? {
            dom_summary: {
              title: sr.domSummary.title,
              bodyTextLength: sr.domSummary.bodyTextLength,
              interactiveCount: sr.domSummary.interactiveCount,
              formCount: sr.domSummary.formCount,
              ...(typeof sr.domSummary.brokenImages === "number"
                ? { brokenImages: sr.domSummary.brokenImages }
                : {}),
              ...(sr.domSummary.missingControls && sr.domSummary.missingControls.length > 0
                ? { missingControls: sr.domSummary.missingControls }
                : {}),
              horizontalOverflow: sr.domSummary.horizontalOverflow,
              scrollWidth: sr.domSummary.scrollWidth,
              innerWidth: sr.domSummary.innerWidth,
            },
          }
        : {}),
      screenshot_captured: Boolean(sr.screenshot?.dataBase64),
      ...(errText ? { error: errText } : {}),
    });

    if (!scenarioPassed) {
      failures.push(
        diagnoseFunctionalFailure({
          testId: sr.id,
          suite: sr.suite || "workflows",
          title: sr.title,
          requirementId: wf?.requirement_id,
          expected,
          actual,
          errorText: errText,
          consoleErrors: sr.consoleErrors,
          pageErrors: sr.pageErrors,
          failedRequests: sr.failedRequests,
          networkEvents: sr.networkEvents,
          horizontalOverflow: hasOverflow,
          viewport: sr.viewport,
          url: sr.finalUrl || sr.routeUrl,
          serverLogExcerpt: input.serverLogExcerpt,
          missingEnvKeys: input.missingEnvKeys,
          wsMeta: input.wsMeta,
        }),
      );
    }
  }

  // 2. API check results
  for (const api of input.apiResults ?? []) {
    const expected = "API endpoint responds with expected HTTP status and contract.";
    const actual = api.ok
      ? `${api.method} ${api.url} -> HTTP ${api.status ?? 200}`
      : `${api.method} ${api.url} -> ${api.error || `HTTP ${api.status ?? "error"}`}`;
    pushToSuite("backend_integration", {
      id: api.id,
      suite: "backend_integration",
      title: `API: ${api.name}`,
      ...(api.requirement_id ? { requirement_id: api.requirement_id } : {}),
      status: api.ok ? "passed" : "failed",
      expected_outcome: expected,
      actual_outcome: actual,
      duration_ms: api.durationMs,
      route_url: api.url,
      step_results: [],
      console_errors: [],
      page_errors: [],
      failed_requests: api.ok ? [] : [actual],
      network_events: [
        {
          method: api.method,
          url: api.url,
          status: api.status,
          ok: api.ok,
          resourceType: "fetch",
          ...(api.error ? { failureText: api.error } : {}),
          ...(api.responseSnippet ? { responseSnippet: api.responseSnippet } : {}),
        },
      ],
      ...(api.error ? { error: api.error } : {}),
    });

    if (!api.ok) {
      failures.push(
        diagnoseFunctionalFailure({
          testId: api.id,
          suite: "backend_integration",
          title: `API: ${api.name}`,
          requirementId: api.requirement_id,
          expected,
          actual,
          errorText: api.error,
          httpStatus: api.status,
          url: api.url,
          serverLogExcerpt: input.serverLogExcerpt,
          missingEnvKeys: input.missingEnvKeys,
          wsMeta: input.wsMeta,
        }),
      );
    }
  }

  // 3. DB persistence check results
  for (const db of input.dbResults ?? []) {
    const expected = "Database state satisfies persistence query and expected row/column assertions.";
    const actual = db.ok
      ? `Query verified (${db.rowCount ?? 0} row(s) returned).`
      : db.error || "Database persistence check failed.";
    pushToSuite("backend_integration", {
      id: db.id,
      suite: "backend_integration",
      title: `DB: ${db.name}`,
      ...(db.requirement_id ? { requirement_id: db.requirement_id } : {}),
      status: db.ok ? "passed" : "failed",
      expected_outcome: expected,
      actual_outcome: actual,
      duration_ms: db.durationMs,
      step_results: [],
      console_errors: [],
      page_errors: [],
      failed_requests: [],
      network_events: [],
      ...(db.error ? { error: db.error } : {}),
    });

    if (!db.ok) {
      failures.push(
        diagnoseFunctionalFailure({
          testId: db.id,
          suite: "backend_integration",
          title: `DB: ${db.name}`,
          requirementId: db.requirement_id,
          expected,
          actual,
          errorText: db.error,
          dbErrorText: db.error,
          serverLogExcerpt: input.serverLogExcerpt,
          wsMeta: input.wsMeta,
        }),
      );
    }
  }

  // Handle environment / browser unavailable blocks cleanly
  if (input.browserUnavailableReason && input.scenarioResults.length === 0) {
    failures.push(
      diagnoseFunctionalFailure({
        testId: "infra-browser-session",
        suite: "test_infrastructure",
        title: "Browser test session initialization",
        expected: "Headless Chromium session launches cleanly to run browser verification.",
        actual: input.browserUnavailableReason,
        errorText: input.browserUnavailableReason,
        missingEnvKeys: input.missingEnvKeys,
        wsMeta: input.wsMeta,
      }),
    );
  } else if (input.environmentIssue && failures.length === 0) {
    failures.push(
      diagnoseFunctionalFailure({
        testId: "env-runtime-check",
        suite: "environment",
        title: "Runtime environment & server readiness",
        expected: "Application server and required environment dependencies are operational.",
        actual: input.environmentIssue,
        errorText: input.environmentIssue,
        missingEnvKeys: input.missingEnvKeys,
        serverLogExcerpt: input.serverLogExcerpt,
        wsMeta: input.wsMeta,
      }),
    );
  }

  const testSuites: FunctionalTestSuiteResult[] = Array.from(suitesMap.entries()).map(
    ([name, tests]) => {
      const passedCount = tests.filter((t) => t.status === "passed").length;
      const failedCount = tests.filter((t) => t.status === "failed").length;
      const skippedCount = tests.filter(
        (t) => t.status === "skipped" || t.status === "blocked",
      ).length;
      const suiteStatus: FunctionalTestSuiteResult["status"] =
        failedCount === 0 && passedCount > 0
          ? "passed"
          : failedCount > 0 && passedCount === 0
            ? "failed"
            : failedCount > 0
              ? "partial"
              : "blocked";
      return {
        name,
        status: suiteStatus,
        passed_count: passedCount,
        failed_count: failedCount,
        skipped_count: skippedCount,
        tests,
      };
    },
  );

  // Build Requirements Traceability Matrix & Unverified Requirements list
  const allTests = testSuites.flatMap((s) => s.tests);
  const reqInputList: Array<{ id: string; desc: string }> = [];
  if (Array.isArray(input.requirements)) {
    input.requirements.forEach((r, idx) => {
      if (typeof r === "string" && r.trim()) {
        reqInputList.push({ id: `REQ-${idx + 1}`, desc: sanitizeQaText(r, 240) });
      } else if (r && typeof r === "object") {
        const rec = r as Record<string, unknown>;
        const desc = sanitizeQaText(rec.description ?? rec.text ?? rec.title ?? "", 240);
        if (desc) {
          reqInputList.push({
            id: sanitizeQaText(rec.id ?? rec.requirement_id ?? `REQ-${idx + 1}`, 40),
            desc,
          });
        }
      }
    });
  } else if (typeof input.requirements === "string" && input.requirements.trim()) {
    reqInputList.push({ id: "REQ-1", desc: sanitizeQaText(input.requirements, 240) });
  }

  const requirementsTested: FunctionalRequirementTrace[] = [];
  const unverifiedRequirements: FunctionalQaRunRecord["unverified_requirements"] = [];

  for (const req of reqInputList) {
    const linked = allTests.filter((t) => t.requirement_id === req.id);
    if (linked.length === 0) {
      requirementsTested.push({
        requirement_id: req.id,
        description: req.desc,
        status: "unverified",
        test_ids: [],
        evidence: [],
      });
      unverifiedRequirements.push({
        requirement_id: req.id,
        description: req.desc,
        reason: input.browserUnavailableReason
          ? "Browser automation unavailable in this environment."
          : "No executable test scenario or check was mapped to this requirement.",
      });
    } else {
      const anyFailed = linked.some((t) => t.status === "failed");
      const anyPassed = linked.some((t) => t.status === "passed");
      const reqStatus: FunctionalRequirementTrace["status"] =
        !anyFailed && anyPassed
          ? "verified"
          : anyFailed && anyPassed
            ? "partial"
            : anyFailed
              ? "failed"
              : "unverified";
      requirementsTested.push({
        requirement_id: req.id,
        description: req.desc,
        status: reqStatus,
        test_ids: linked.map((t) => t.id),
        evidence: linked.map((t) => `${t.id}: ${t.status} (${t.actual_outcome})`).slice(0, 4),
      });
      if (reqStatus === "unverified") {
        unverifiedRequirements.push({
          requirement_id: req.id,
          description: req.desc,
          reason: "Mapped test scenarios were skipped or blocked.",
        });
      }
    }
  }

  // Regression detection across iterations
  const regressions: FunctionalRegressionRecord[] = [];
  const prevRun =
    input.previousRuns && input.previousRuns.length > 0
      ? input.previousRuns[input.previousRuns.length - 1]
      : undefined;

  if (prevRun) {
    const currentById = new Map(allTests.map((t) => [t.id, t]));
    for (const prevSuite of prevRun.test_suites) {
      for (const prevTest of prevSuite.tests) {
        if (prevTest.status === "passed") {
          const cur = currentById.get(prevTest.id);
          if (cur && cur.status === "failed") {
            regressions.push({
              test_id: cur.id,
              ...(cur.requirement_id ? { requirement_id: cur.requirement_id } : {}),
              title: cur.title,
              previous_status: "passed",
              current_status: cur.status,
              reason: cur.error || cur.actual_outcome,
              recommended_action: "rollback_checkpoint",
            });
          }
        }
      }
    }
  }

  const totalTests = allTests.length;
  const passedTests = allTests.filter((t) => t.status === "passed").length;
  const failedTests = allTests.filter((t) => t.status === "failed").length;

  let status: FunctionalQaReportStatus = "passed";
  if (input.verificationStatus === "NOT_VERIFIED" || totalTests === 0) {
    status = "blocked";
  } else if (failedTests > 0 && passedTests === 0) {
    status = "failed";
  } else if (failedTests > 0 || unverifiedRequirements.length > 0) {
    status = "partial";
  }

  const repairs: FunctionalRepairAttempt[] = (input.fixesApplied ?? []).map((fix) => ({
    ...fix,
    regression_detected: regressions.length > 0,
    status:
      regressions.length > 0
        ? "reverted"
        : status === "passed"
          ? "verified"
          : fix.status,
  }));

  const warnings: string[] = [];
  let shouldStop = false;
  let stopReason: FunctionalQaRunRecord["stop_reason"];
  let rollbackRecommended = false;

  const priorFailureSigCounts = new Map<string, number>();
  for (const run of input.previousRuns ?? []) {
    for (const prevFailure of run.failures ?? []) {
      const sig = `${prevFailure.category}:${prevFailure.test_id}`;
      priorFailureSigCounts.set(sig, (priorFailureSigCounts.get(sig) ?? 0) + 1);
    }
  }
  const repeatedFailureSig = failures.find((f) => {
    const sig = `${f.category}:${f.test_id}`;
    return (priorFailureSigCounts.get(sig) ?? 0) + 1 >= 3;
  });

  if (input.aborted) {
    shouldStop = true;
    stopReason = "aborted";
    warnings.push("Functional QA run was cancelled before full completion.");
  } else if (input.browserUnavailableReason && input.scenarioResults.length === 0 && (input.apiResults?.length ?? 0) === 0) {
    shouldStop = true;
    stopReason = "browser_unavailable";
    warnings.push(input.browserUnavailableReason);
  } else if (input.environmentIssue && totalTests === 0) {
    shouldStop = true;
    stopReason = "environment_blocked";
    warnings.push(input.environmentIssue);
  } else if (status === "passed" && failures.length === 0) {
    shouldStop = true;
    stopReason = "passed";
  } else if (regressions.length > 0) {
    shouldStop = true;
    stopReason = "regression_detected";
    rollbackRecommended = true;
    warnings.push(
      `Regression detected in ${regressions.length} previously passing test(s) (${regressions.map((r) => r.test_id).join(", ")}). Stop autonomous edits and roll back or fix regression first.`,
    );
  } else if (input.repairMode === "diagnose_only" && failures.length > 0) {
    shouldStop = true;
    stopReason = "diagnose_only";
  } else if (repeatedFailureSig) {
    shouldStop = true;
    stopReason = "repeated_failure_limit_reached";
    warnings.push(
      `Bounded repair cap reached for failure signature '${repeatedFailureSig.category}:${repeatedFailureSig.test_id}' after 3 attempts.`,
    );
  } else if (input.iteration >= input.maxIterations) {
    shouldStop = true;
    stopReason = "max_iterations_reached";
    warnings.push(
      `Reached maximum Functional QA repair budget (${input.iteration}/${input.maxIterations}).`,
    );
  }

  const verdict: FunctionalQaVerdict =
    input.verificationStatus === "NOT_VERIFIED"
      ? "NOT_VERIFIED"
      : failures.length > 0 && totalTests === 0 && input.environmentIssue
        ? "FAIL"
        : status === "blocked"
          ? "BLOCKED"
          : status === "passed" && failures.length === 0 && totalTests > 0
            ? "PASS"
            : "FAIL";

  const viewportsChecked = Array.from(
    new Set(
      input.scenarioResults
        .map((s) => {
          const v = s.viewport.toLowerCase();
          if (v.includes("mobile")) return "mobile";
          if (v.includes("tablet")) return "tablet";
          return "desktop";
        }),
    ),
  ) as FunctionalQaViewportKey[];

  const overallSummary =
    verdict === "BLOCKED" || verdict === "NOT_VERIFIED"
      ? `Functional QA ${verdict} (${input.verificationStatus}): ${input.browserUnavailableReason || input.environmentIssue || "No executable browser/API verification checks ran."}`
      : verdict === "PASS"
        ? `Functional QA PASS (${passedTests}/${totalTests} checks passed across ${viewportsChecked.join(", ") || "api/db"}, 0 regressions).`
        : `Functional QA ${verdict} (${status}): ${passedTests}/${totalTests} passed, ${failedTests} failed, ${failures.length} failure(s) diagnosed${regressions.length > 0 ? `, ${regressions.length} regression(s) detected` : ""}.`;

  return {
    id: `fqa_${randomUUID().slice(0, 12)}`,
    iteration: input.iteration,
    max_iterations: input.maxIterations,
    scope: input.scope,
    ...(input.target ? { target: input.target } : {}),
    target_url: sanitizeUrlForReport(input.targetUrl),
    target_source: input.targetSource,
    repair_mode: input.repairMode,
    verification_status: input.verificationStatus,
    status,
    verdict,
    overall_summary: overallSummary,
    requirements_tested: requirementsTested,
    test_suites: testSuites,
    failures,
    repairs,
    regressions,
    unverified_requirements: unverifiedRequirements,
    cleanup_status: input.cleanupStatus,
    test_plan: input.plan,
    should_stop: shouldStop,
    ...(stopReason ? { stop_reason: stopReason } : {}),
    viewports_checked: viewportsChecked.length > 0 ? viewportsChecked : input.plan.viewports,
    ...(rollbackRecommended ? { rollback_recommended: true } : {}),
    warnings,
    created_at: new Date().toISOString(),
    duration_ms: input.durationMs,
  };
}

// ============================================================================
// Autonomous Functional QA Execution Coordinator
// ============================================================================

export async function executeFunctionalQaSession(input: {
  session: ErenSessionState;
  args: Record<string, unknown>;
  config?: ErenLoopConfig;
  signal?: AbortSignal;
  onMilestone?: FunctionalQaMilestoneEmitter;
}): Promise<{
  report: FunctionalQaRunRecord;
  artifactsSaved: string[];
}> {
  const startedAt = Date.now();
  const iteration = (input.session.functionalQaCount ?? 0) + 1;
  input.session.functionalQaCount = iteration;

  const rawScope = typeof input.args.scope === "string" ? input.args.scope.trim() : "full_app";
  const scope: FunctionalQaScope = (
    ["full_app", "route", "workflow", "component"].includes(rawScope)
      ? rawScope
      : "full_app"
  ) as FunctionalQaScope;

  const rawTarget = typeof input.args.target === "string" ? input.args.target.trim() : "";
  const repairMode: FunctionalQaRepairMode =
    input.args.repair_mode === "repair_enabled" ? "repair_enabled" : "diagnose_only";
  const maxIterations = Math.max(
    1,
    Math.min(
      EREN_MAX_FUNCTIONAL_QA_ITERATIONS,
      typeof input.args.max_iterations === "number" && Number.isFinite(input.args.max_iterations)
        ? Math.floor(input.args.max_iterations)
        : EREN_MAX_FUNCTIONAL_QA_ITERATIONS,
    ),
  );
  const timeoutMs = Math.max(
    1_000,
    Math.min(
      30_000,
      typeof input.args.timeout_ms === "number" && Number.isFinite(input.args.timeout_ms)
        ? Math.floor(input.args.timeout_ms)
        : EREN_BROWSER_DEFAULT_TIMEOUT_MS,
    ),
  );
  const viewportProfiles = normalizeViewportProfiles(input.args.viewport_profiles);

  input.onMilestone?.("Preparing Functional Test Plan", `Scope: ${scope}${rawTarget ? ` (${rawTarget})` : ""}`);

  const wsMeta = await inspectWorkspaceCapabilitiesForQa({
    workspaceOwnerId: input.session.workspaceOwnerId,
    projectId: input.session.projectId,
  });
  const runningProcs = getRunningProcessesForProject(
    input.session.projectId,
    input.session.workspaceOwnerId,
  );
  const runningProc = getRunningProcessForProject(
    input.session.projectId,
    input.session.workspaceOwnerId,
  );
  const serverLogExcerpt = runningProcs
    .filter((p) => p.logs && p.logs.length > 0)
    .map((p) => `[${p.name}] ${p.logs.slice(-5).join(" | ")}`)
    .join(" || ")
    .slice(0, 320);

  // Target URL resolution & server health pre-flight check
  let targetUrl = "";
  let targetSource: FunctionalQaRunRecord["target_source"] = "static_preview";
  let closePreviewServer: (() => Promise<void>) | undefined;
  let defaultRoute: string | undefined;
  let preflightEnvIssue: string | undefined;

  if (runningProc && runningProc.running && runningProc.port > 0 && !input.config?.runFunctionalQaRunner) {
    const checkedHealth = await checkProcessHealth(
      input.session.projectId,
      input.session.workspaceOwnerId,
      runningProc.name,
    );
    if (!checkedHealth || checkedHealth.healthStatus === "dead" || checkedHealth.healthStatus === "unhealthy") {
      preflightEnvIssue = `Dev server '${runningProc.name}' on port ${runningProc.port} is ${checkedHealth?.healthStatus ?? "dead"}${checkedHealth?.failureReason ? ` (${checkedHealth.failureReason})` : ""}.`;
    }
  } else if (!runningProc && !rawTarget && !input.config?.runFunctionalQaRunner) {
    const lastHist = getLastProcessHistoryForProject(
      input.session.projectId,
      input.session.workspaceOwnerId,
    );
    if (lastHist && (lastHist.state === "crashed" || lastHist.state === "failed")) {
      preflightEnvIssue = `Server '${lastHist.name}' exited unexpectedly before Functional QA (exit code ${lastHist.exitCode ?? "unknown"}${lastHist.failureReason ? `: ${lastHist.failureReason}` : ""}).`;
    }
  }

  if (rawTarget && /^https?:\/\//i.test(rawTarget)) {
    if (!isAllowedLocalTargetUrl(rawTarget)) {
      throw new Error(`SSRF guard rejected target URL '${rawTarget}'. Only local loopback HTTP targets (127.0.0.1 / localhost) are permitted.`);
    }
    targetUrl = rawTarget;
    targetSource = "explicit_local_url";
  } else if (runningProc && runningProc.running && runningProc.port > 0 && !preflightEnvIssue) {
    const suffix = rawTarget
      ? rawTarget.startsWith("/")
        ? rawTarget
        : `/${rawTarget.replace(/^index\.html?$/i, "")}`
      : "/";
    targetUrl = `http://127.0.0.1:${runningProc.port}${suffix}`;
    targetSource = "active_dev_server";
    defaultRoute = suffix;
  } else if (!preflightEnvIssue) {
    const rootDir = await resolveWorkspaceProjectRoot(
      input.session.workspaceOwnerId,
      input.session.projectId,
    );
    const candidateRel =
      rawTarget && !rawTarget.startsWith("/") && existsSync(path.join(rootDir, rawTarget))
        ? rawTarget
        : ["index.html", "dist/index.html", "public/index.html", "index.htm"].find((c) =>
            existsSync(path.join(rootDir, c)),
          ) || "index.html";
    if (existsSync(rootDir) && existsSync(path.join(rootDir, candidateRel))) {
      const previewSrv = await startEphemeralErenPreviewServer({
        ownerId: input.session.workspaceOwnerId,
        projectId: input.session.projectId,
        rootDir,
        entryRelPath: candidateRel,
      });
      targetUrl = previewSrv.url;
      targetSource = input.config?.runFunctionalQaRunner ? "fixture" : "static_preview";
      closePreviewServer = previewSrv.close;
    } else if (input.config?.runFunctionalQaRunner) {
      targetUrl = `http://127.0.0.1:0/${candidateRel}`;
      targetSource = "fixture";
    }
  }

  const plan = await deriveFunctionalTestPlan({
    session: input.session,
    scope,
    target: rawTarget || undefined,
    requirements: input.args.requirements,
    viewportProfiles,
    explicitPlan:
      input.args.test_plan && typeof input.args.test_plan === "object"
        ? (input.args.test_plan as Record<string, unknown>)
        : null,
    steps: input.args.steps,
    apiChecks: input.args.api_checks,
    dbChecks: input.args.db_checks,
    defaultRoute,
  });
  input.session.functionalTestPlan = plan;

  // Check checkpoint undo manifest reference for repairs
  const undoManifest = await getUndoManifest(input.session.ownerId, input.session.id).catch(() => null);
  const checkpointRef = undoManifest ? `undo:${input.session.id}` : undefined;
  const fixesApplied: FunctionalRepairAttempt[] = Array.isArray(input.args.fixes_applied)
    ? input.args.fixes_applied
        .filter((f): f is Record<string, unknown> => Boolean(f && typeof f === "object"))
        .map((f) => ({
          iteration,
          ...(typeof f.issue_id === "string" ? { issue_id: f.issue_id } : {}),
          title: sanitizeQaText(f.title ?? "Applied code repair", 140),
          description: sanitizeQaText(f.description ?? "", 260),
          files_modified: Array.isArray(f.file_paths)
            ? f.file_paths.map(String).slice(0, 8)
            : Array.isArray(f.files_modified)
              ? f.files_modified.map(String).slice(0, 8)
              : [],
          ...(checkpointRef ? { checkpoint_ref: checkpointRef } : {}),
          status: "applied" as const,
        }))
    : [];

  if (fixesApplied.length > 0) {
    input.onMilestone?.("Applying Repair", `${fixesApplied.length} repair(s) recorded`);
  }

  const dataManager = new FunctionalTestDataManager(input.session.id);

  // Check project env readiness (inspect keys only — never read raw values into logs)
  const envKeys = Object.keys(
    getProjectEnvRecord(input.session.workspaceOwnerId, input.session.projectId),
  );
  const missingEnvKeys: string[] = [];
  if (
    wsMeta.hasDbSignals &&
    !existsSync(getProjectDatabaseFilePath(input.session.workspaceOwnerId, input.session.projectId)) &&
    !envKeys.includes("DATABASE_URL")
  ) {
    missingEnvKeys.push("DATABASE_URL");
  }

  let scenarioResults: ErenBrowserFunctionalQaScenarioResult[] = [];
  let apiResults: NonNullable<FunctionalQaRunnerOutput["apiResults"]> = [];
  let dbResults: NonNullable<FunctionalQaRunnerOutput["dbResults"]> = [];
  let browserUnavailableReason: string | undefined;
  let environmentIssue: string | undefined = preflightEnvIssue;
  let verificationStatus: FunctionalQaVerificationStatus = "REAL";
  let aborted = false;
  let cleanupOverride: Partial<FunctionalCleanupStatus> | undefined;

  try {
    if (preflightEnvIssue && !input.config?.runFunctionalQaRunner) {
      verificationStatus = "REAL";
      environmentIssue = preflightEnvIssue;
    } else if (!targetUrl && !input.config?.runFunctionalQaRunner) {
      verificationStatus = "NOT_VERIFIED";
      environmentIssue =
        "No running application dev server and no HTML entry point found in the workspace. Start the app server or build entry files before Functional QA.";
    } else if (input.config?.runFunctionalQaRunner) {
      verificationStatus = "FIXTURE";
      input.onMilestone?.("Starting Browser Test Session", "Fixture Functional QA runner");
      const custom = await input.config.runFunctionalQaRunner({
        url: targetUrl,
        plan,
        viewports: viewportProfiles,
        timeoutMs,
        syntheticData: dataManager.getRedactedContext(),
        signal: input.signal,
      });
      if (!custom.available) {
        verificationStatus = "NOT_VERIFIED";
        browserUnavailableReason =
          custom.reason || custom.error || "NOT VERIFIED: Functional QA browser unavailable.";
      } else {
        scenarioResults = custom.scenarioResults ?? [];
        apiResults = custom.apiResults ?? [];
        dbResults = custom.dbResults ?? [];
        environmentIssue = custom.environmentIssue;
        cleanupOverride = custom.cleanupOverride;
      }
    } else {
      input.onMilestone?.("Starting Browser Test Session", sanitizeUrlForReport(targetUrl));

      // Prepare Playwright worker scenarios (interpolating synthetic credentials safely right before execution)
      const workerScenarios: ErenBrowserFunctionalQaScenarioInput[] = [];
      for (const wf of plan.workflows) {
        const wfViewports = wf.viewports && wf.viewports.length > 0 ? wf.viewports : [viewportProfiles[0] ?? "desktop"];
        for (const vpKey of wfViewports) {
          const vpSpec: ErenViewportSpec = { ...EREN_VIEWPORT_PRESETS[vpKey] };
          workerScenarios.push({
            id: wfViewports.length > 1 ? `${wf.id}--${vpKey}` : wf.id,
            suite: wf.suite,
            title: wfViewports.length > 1 ? `${wf.title} (${vpKey})` : wf.title,
            route: wf.route || targetUrl,
            viewport: vpSpec,
            ...(wf.allowHttpStatuses ? { allowHttpStatuses: wf.allowHttpStatuses } : {}),
            ...(wf.requiredSelectors ? { requiredSelectors: wf.requiredSelectors } : {}),
            ...(typeof wf.minInteractiveCount === "number" ? { minInteractiveCount: wf.minInteractiveCount } : {}),
            steps: (wf.steps ?? []).map((st) => dataManager.interpolateValue(st)),
            captureScreenshotOnFailure: true,
          });
        }
      }

      if (workerScenarios.some((s) => s.suite === "navigation")) {
        input.onMilestone?.("Testing Navigation");
      }
      if (workerScenarios.some((s) => s.suite === "authentication")) {
        if (workerScenarios.some((s) => /register|signup/i.test(s.title))) {
          input.onMilestone?.("Testing Registration");
        }
        input.onMilestone?.("Testing Authentication");
      }

      const workerOut = await runErenBrowserWorker<ErenBrowserFunctionalQaWorkerResult>(
        {
          mode: "functional_qa",
          baseUrl: targetUrl,
          timeoutMs,
          scenarios: workerScenarios,
          format: "jpeg",
          quality: EREN_DEFAULT_JPEG_QUALITY,
        },
        {
          signal: input.signal,
          timeoutMs,
        },
      );

      if (workerOut.aborted) {
        aborted = true;
      } else if (
        !workerOut.resolution.executablePath ||
        !workerOut.resolution.playwrightAvailable
      ) {
        verificationStatus = "NOT_VERIFIED";
        browserUnavailableReason =
          workerOut.resolution.reason ||
          "NOT VERIFIED: Headless Chromium / Playwright is unavailable in this environment.";
      } else if (workerOut.timedOut || !workerOut.result || !workerOut.result.available) {
        verificationStatus = workerOut.timedOut ? "NOT_VERIFIED" : "REAL";
        browserUnavailableReason =
          workerOut.result?.error ||
          workerOut.stderr ||
          `Browser test worker failed or timed out after ${timeoutMs}ms.`;
      } else {
        scenarioResults = workerOut.result.scenarioResults ?? [];
      }

      // Run Backend API HTTP checks (strictly against local loopback URL)
      if (!aborted && plan.api_checks.length > 0 && targetUrl) {
        input.onMilestone?.("Verifying API Integration", `${plan.api_checks.length} endpoint check(s)`);
        const baseOrigin = new URL(targetUrl).origin;
        apiResults = await runFunctionalApiChecks({
          baseUrl: baseOrigin,
          checks: plan.api_checks,
          dataManager,
          timeoutMs,
          signal: input.signal,
        });
      }

      // Run Ephemeral SQLite DB persistence checks (strictly authorized project DB)
      if (!aborted && plan.db_checks.length > 0) {
        input.onMilestone?.("Checking Database Persistence", `${plan.db_checks.length} query check(s)`);
        dbResults = await runFunctionalDbChecks({
          workspaceOwnerId: input.session.workspaceOwnerId,
          projectId: input.session.projectId,
          checks: plan.db_checks,
          dataManager,
        });
      }
    }
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      aborted = true;
    } else {
      environmentIssue = dataManager.redactForReport(
        err instanceof Error ? err.message : String(err),
      );
    }
  } finally {
    // Guaranteed cleanup even if aborted, timed out, or failed
    const computedCleanup = await dataManager.cleanup();
    const cleanupStatus: FunctionalCleanupStatus = {
      ...computedCleanup,
      ...(cleanupOverride ?? {}),
    };

    if (closePreviewServer) {
      await closePreviewServer().catch(() => undefined);
    }

    if (aborted) {
      // Build partial report on session before propagating AbortError
      const abortedReport = buildFunctionalQaReport({
        iteration,
        maxIterations,
        scope,
        target: rawTarget || undefined,
        targetUrl: targetUrl || "(none)",
        targetSource,
        repairMode,
        verificationStatus: "NOT_VERIFIED",
        plan,
        requirements: input.args.requirements,
        scenarioResults,
        apiResults,
        dbResults,
        fixesApplied,
        previousRuns: input.session.functionalQaRuns ?? [],
        cleanupStatus,
        aborted: true,
        serverLogExcerpt,
        missingEnvKeys,
        wsMeta,
        durationMs: Date.now() - startedAt,
      });
      input.session.functionalQaRuns = [
        ...(input.session.functionalQaRuns ?? []),
        redactSecretsInObject(abortedReport),
      ];
    } else {
      // Normal path builds report below outside finally
      void cleanupStatus;
    }
  }

  if (aborted) {
    throw new DOMException("run_functional_qa was cancelled.", "AbortError");
  }

  // Recompute final cleanup (no-op if already cleaned in finally; capture cleanup result)
  // Actually let's store cleanup status once so we don't clean twice!
  return finalizeFunctionalQaResult();

  async function finalizeFunctionalQaResult(): Promise<{
    report: FunctionalQaRunRecord;
    artifactsSaved: string[];
  }> {
    const cleanupStatus: FunctionalCleanupStatus = {
      ...(await dataManager.cleanup()),
      ...(cleanupOverride ?? {}),
    };

    if ((input.session.functionalQaRuns?.length ?? 0) > 0 || fixesApplied.length > 0) {
      input.onMilestone?.("Running Regression Tests");
    }

    const report = buildFunctionalQaReport({
      iteration,
      maxIterations,
      scope,
      target: rawTarget || undefined,
      targetUrl: targetUrl || "(none)",
      targetSource,
      repairMode,
      verificationStatus,
      plan,
      requirements: input.args.requirements,
      scenarioResults,
      apiResults,
      dbResults,
      fixesApplied,
      previousRuns: input.session.functionalQaRuns ?? [],
      cleanupStatus,
      environmentIssue,
      browserUnavailableReason,
      aborted: false,
      serverLogExcerpt,
      missingEnvKeys,
      wsMeta,
      durationMs: Date.now() - startedAt,
    });

    if (report.failures.length > 0) {
      input.onMilestone?.("Detecting Functional Failure", `${report.failures.length} failure(s)`);
      input.onMilestone?.(
        "Investigating Root Cause",
        report.failures.map((f) => f.category).slice(0, 3).join(", "),
      );
    }

    const safeReport = redactSecretsInObject(report);
    input.session.functionalQaRuns = [
      ...(input.session.functionalQaRuns ?? []),
      safeReport,
    ];

    input.onMilestone?.("Functional QA Completed", safeReport.overall_summary, {
      functionalQaReport: safeReport,
    });

    return {
      report: safeReport,
      artifactsSaved: [],
    };
  }
}
