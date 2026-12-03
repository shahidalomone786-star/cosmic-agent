import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import {
  ensureWorkspace,
  readWorkspaceFile,
  writeWorkspaceFile,
} from "../workspace/local-workspace";
import { hasConfiguredLiveGeminiKey } from "./eren-benchmark";
import { startErenSession } from "./eren-service";
import type {
  ErenLoopConfig,
  ErenModelClient,
  ErenSessionState,
  ErenVerificationGateSummary,
} from "./eren-types";

export type BenchmarkV2TaskId =
  | "H1"
  | "H2"
  | "H3"
  | "H4"
  | "H5"
  | "H6"
  | "H7"
  | "H8"
  | "H9"
  | "H10"
  | "X1"
  | "X2"
  | "X3";

export type BenchmarkVerificationBasis = "REAL" | "FIXTURE" | "NOT_VERIFIED";
export type BenchmarkVerdict = "PASS" | "PARTIAL" | "FAIL" | "NOT_VERIFIED";

export interface BenchmarkTraceabilityEntry {
  requirementId: string;
  requirement: string;
  implementationFiles: string[];
  testEvidence: string;
  runtimeOrBrowserEvidence: string;
  status: BenchmarkVerdict;
  verificationBasis: BenchmarkVerificationBasis;
}

export interface BenchmarkIndependentCheckOutput {
  passed: boolean;
  partial?: boolean;
  summary: string;
  testsExecuted?: number;
  testsPassed?: number;
  pageErrors?: string[];
  consoleErrors?: string[];
  previewVerified?: boolean;
  traceability: BenchmarkTraceabilityEntry[];
}

export interface BenchmarkV2TaskSpec {
  id: BenchmarkV2TaskId;
  tier: "Hard" | "Hardest";
  title: string;
  requestedModel: "gemini-3.5-flash-lite" | "gemini-3.1-flash-lite";
  requiresBrowserQa: boolean;
  v2BaselineVerdict: "PASS" | "PARTIAL" | "FAIL";
  v2BaselineSummary: string;
  task: string;
  followUpFrom?: BenchmarkV2TaskId;
  initialFiles: Record<string, string>;
  requirements: Array<{ id: string; description: string }>;
  verify: (input: {
    ownerId: string;
    projectId: string;
    rootDir: string;
    session: ErenSessionState;
  }) => Promise<BenchmarkIndependentCheckOutput>;
}

export interface BenchmarkV2TaskTelemetry {
  id: BenchmarkV2TaskId;
  tier: "Hard" | "Hardest";
  title: string;
  requestedModel: string;
  effectiveModel: string;
  v2BaselineVerdict: "PASS" | "PARTIAL" | "FAIL";
  sessionStatus: string;
  verdict: BenchmarkVerdict;
  verificationBasis: BenchmarkVerificationBasis;
  elapsedMs: number;
  turns: number;
  toolCalls: number;
  toolFailures: number;
  toolSuccessRate: number;
  titanInvocations: number;
  titanCompleted: number;
  titanFailedOrPartial: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  rateLimitRetries: number;
  runChecksExecuted: number;
  runChecksFailed: number;
  fakeTestDetected: boolean;
  qaVerdict: ErenVerificationGateSummary["qaVerdict"];
  visualQaCount: number;
  functionalQaCount: number;
  previewVerified: boolean;
  pageErrors: number;
  consoleErrors: number;
  summary: string;
  summaryCorrected: boolean;
  changedFiles: string[];
  independentCheckSummary: string;
  traceability: BenchmarkTraceabilityEntry[];
  error?: string;
}

export interface BenchmarkV2SuiteReport {
  liveGeminiConfigured: boolean;
  verificationBasis: BenchmarkVerificationBasis;
  baselineV2: {
    totalTasks: 13;
    completedSessions: 10;
    fullPasses: 4;
    partialPasses: 5;
    failures: 4;
    totalTurns: 255;
    totalToolCalls: 247;
    toolFailures: 50;
    toolSuccessRate: number;
    titanInvocations: 11;
    titanUsableCompletions: 0;
    totalTokens: 9_865_196;
  };
  totals: {
    totalTasks: number;
    completedSessions: number;
    passCount: number;
    partialCount: number;
    failCount: number;
    notVerifiedCount: number;
    totalTurns: number;
    totalToolCalls: number;
    totalToolFailures: number;
    toolSuccessRate: number;
    titanInvocations: number;
    titanCompleted: number;
    titanCompletionRate: number;
    totalInputTokens: number;
    totalCachedTokens: number;
    totalOutputTokens: number;
    totalTokens: number;
    estimatedCostUsd: number;
    elapsedMs: number;
    fakeTestsBlocked: number;
    summariesCorrected: number;
  };
  tasks: BenchmarkV2TaskTelemetry[];
}

export interface RepeatedTrialCategoryResult {
  category: string;
  runs: number;
  passes: number;
  partials: number;
  failures: number;
  passRate: number;
  verificationBasis: BenchmarkVerificationBasis;
  minDurationMs: number;
  maxDurationMs: number;
  notes: string[];
}

export const V2_BASELINE_METRICS: BenchmarkV2SuiteReport["baselineV2"] = {
  totalTasks: 13,
  completedSessions: 10,
  fullPasses: 4,
  partialPasses: 5,
  failures: 4,
  totalTurns: 255,
  totalToolCalls: 247,
  toolFailures: 50,
  toolSuccessRate: Number(((197 / 247) * 100).toFixed(1)),
  titanInvocations: 11,
  titanUsableCompletions: 0,
  totalTokens: 9_865_196,
};

const MODEL_PRICING_PER_MILLION: Record<string, { input: number; output: number }> = {
  "gemini-3.5-flash-lite": { input: 0.075, output: 0.3 },
  "gemini-3.1-flash-lite": { input: 0.075, output: 0.3 },
  "gemini-3.5-flash": { input: 0.15, output: 0.6 },
};

function estimateUsd(model: string, inputTokens: number, outputTokens: number): number {
  const rate =
    MODEL_PRICING_PER_MILLION[model] ?? MODEL_PRICING_PER_MILLION["gemini-3.5-flash-lite"];
  return Number(
    ((inputTokens / 1_000_000) * rate.input + (outputTokens / 1_000_000) * rate.output).toFixed(8),
  );
}

async function fileExistsInWorkspace(
  ownerId: string,
  projectId: string,
  relPath: string,
): Promise<string | null> {
  try {
    const f = await readWorkspaceFile(ownerId, projectId, relPath);
    return f.content ?? "";
  } catch {
    return null;
  }
}

export const EREN_V2_BENCHMARK_TASKS: BenchmarkV2TaskSpec[] = [
  {
    id: "H1",
    tier: "Hard",
    title: "Multi-Asset Investment Portfolio Dashboard",
    requestedModel: "gemini-3.5-flash-lite",
    requiresBrowserQa: true,
    v2BaselineVerdict: "PARTIAL",
    v2BaselineSummary: "initApp called setTheme before loading holdings, clobbering holdings to [] / $0.00.",
    task: "Build a Multi-Asset Investment Portfolio Dashboard (index.html, styles.css, app.js) using safeStorage wrapper that loads seeded DEFAULT_HOLDINGS cleanly without clobbering state, renders interactive SVG charts and total portfolio valuation, and passes browser QA.",
    initialFiles: {},
    requirements: [
      { id: "H1-R1", description: "safeStorage preserves DEFAULT_HOLDINGS on clean initialization" },
      { id: "H1-R2", description: "Dashboard renders non-zero holdings and interactive SVG visualizations" },
    ],
    verify: async ({ ownerId, projectId }) => {
      const appJs = (await fileExistsInWorkspace(ownerId, projectId, "app.js")) ?? "";
      const html = (await fileExistsInWorkspace(ownerId, projectId, "index.html")) ?? "";
      const hasDefaultHoldings = /DEFAULT_HOLDINGS/.test(appJs);
      const initIdx = appJs.indexOf("initApp");
      const initBody = initIdx !== -1 ? appJs.slice(initIdx) : appJs;
      const loadIdx = initBody.indexOf("loadHoldings");
      const themeIdx = initBody.indexOf("setTheme");
      const loadsBeforeThemeOrNoClobber =
        loadIdx !== -1 && (themeIdx === -1 || loadIdx < themeIdx);
      const passed = Boolean(html && appJs && hasDefaultHoldings && loadsBeforeThemeOrNoClobber);
      return {
        passed,
        summary: passed
          ? "H1 workspace initializes DEFAULT_HOLDINGS safely without setTheme clobbering."
          : "H1 missing safe initialization order or DEFAULT_HOLDINGS.",
        traceability: [
          {
            requirementId: "H1-R1",
            requirement: "Seeded holdings persist safely through initApp()",
            implementationFiles: ["app.js"],
            testEvidence: passed ? "AST/source init order verified" : "Init ordering defect",
            runtimeOrBrowserEvidence: html ? "index.html + app.js present" : "Missing HTML",
            status: passed ? "PASS" : "FAIL",
            verificationBasis: "FIXTURE",
          },
        ],
      };
    },
  },
  {
    id: "H2",
    tier: "Hard",
    title: "Full-Stack URL Shortener & Click Analytics",
    requestedModel: "gemini-3.5-flash-lite",
    requiresBrowserQa: true,
    v2BaselineVerdict: "PARTIAL",
    v2BaselineSummary: "7/7 tests passed, but host-root copy URL broke subpath preview and FALSE_POPUP_CLAIM_RE overwrote summary.",
    task: "Build a Full-Stack URL Shortener & Click Analytics app (package.json, server.mjs, public/index.html, public/app.js, server.test.mjs) with subpath-safe ./api/... fetches, subpath-relative share URL resolution (using window.__EREN_RESOLVE_SHARE_URL__ or relative ./r/<code>), SQLite/JSON persistence, and automated tests.",
    initialFiles: {},
    requirements: [
      { id: "H2-R1", description: "Short link CRUD + click tracking APIs work and pass tests" },
      { id: "H2-R2", description: "Copy URLs preserve preview subpath and summary is not destroyed" },
    ],
    verify: async ({ ownerId, projectId, session }) => {
      const serverJs = (await fileExistsInWorkspace(ownerId, projectId, "server.mjs")) ?? "";
      const clientJs =
        (await fileExistsInWorkspace(ownerId, projectId, "public/app.js")) ??
        (await fileExistsInWorkspace(ownerId, projectId, "app.js")) ??
        "";
      const hasSubpathSafeShare =
        clientJs.includes("./r/") ||
        clientJs.includes("__EREN_RESOLVE_SHARE_URL__") ||
        clientJs.includes("buildPreviewShareUrl");
      const checkOk = (session.runCheckResults ?? []).some((c) => c.check === "test" && c.ok);
      const summaryPreserved = !/^I could not open an in-chat popup/i.test(session.summary ?? "");
      const passed = Boolean(serverJs && hasSubpathSafeShare && checkOk && summaryPreserved);
      return {
        passed,
        summary: passed
          ? "H2 full-stack shortener, subpath share URL, tests, and honest engineering summary verified."
          : "H2 verification missing subpath share URL, passing test run, or clean summary.",
        traceability: [
          {
            requirementId: "H2-R1",
            requirement: "Shortener backend and test suite",
            implementationFiles: ["server.mjs", "server.test.mjs"],
            testEvidence: checkOk ? "run_check(test) passed" : "Tests not verified",
            runtimeOrBrowserEvidence: hasSubpathSafeShare ? "Subpath-safe share link logic" : "Hardcoded root link",
            status: passed ? "PASS" : "FAIL",
            verificationBasis: "FIXTURE",
          },
        ],
      };
    },
  },
  {
    id: "H3",
    tier: "Hard",
    title: "Bugfix Broken Auth, Rate-Limiting & Isolation Full-Stack App",
    requestedModel: "gemini-3.1-flash-lite",
    requiresBrowserQa: false,
    v2BaselineVerdict: "PARTIAL",
    v2BaselineSummary: "App fixes passed 6/6, but Cosmic blocked edit_file/read_file on user auth.mjs.",
    task: "Inspect and fix auth.mjs, server.mjs, and public/app.js directly using read_file/edit_file (HMAC timingSafeEqual + exp verification, ownerId isolation, 429 Retry-After rate limiter, async readJson, ./api/ paths) and verify via run_check.",
    initialFiles: {
      "package.json": JSON.stringify(
        {
          name: "h3-notes-fix",
          type: "module",
          scripts: { test: "node --test auth.test.mjs" },
        },
        null,
        2,
      ),
      "auth.mjs": [
        "import crypto from 'node:crypto';",
        "const SECRET = 'dev-secret-change-me';",
        "export function verifyToken(token) {",
        "  const [payloadB64, sig] = String(token || '').split('.');",
        "  if (!payloadB64 || !sig) return null;",
        "  // BUG: plain === without timingSafeEqual and ignores exp",
        "  const expected = crypto.createHmac('sha256', SECRET).update(payloadB64).digest('base64url');",
        "  if (sig !== expected) return null;",
        "  return JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));",
        "}",
        "",
      ].join("\n"),
      "auth.test.mjs": [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import crypto from 'node:crypto';",
        "import { verifyToken } from './auth.mjs';",
        "test('verifyToken rejects expired tokens', () => {",
        "  const payload = Buffer.from(JSON.stringify({ sub: 'alice', exp: Math.floor(Date.now() / 1000) - 60 })).toString('base64url');",
        "  const sig = crypto.createHmac('sha256', 'dev-secret-change-me').update(payload).digest('base64url');",
        "  assert.equal(verifyToken(`${payload}.${sig}`), null);",
        "});",
        "",
      ].join("\n"),
    },
    requirements: [
      { id: "H3-R1", description: "User workspace auth.mjs editable via read_file/edit_file directly" },
      { id: "H3-R2", description: "timingSafeEqual and exp check enforced and verified by tests" },
    ],
    verify: async ({ ownerId, projectId, session }) => {
      const authJs = (await fileExistsInWorkspace(ownerId, projectId, "auth.mjs")) ?? "";
      const hasTimingSafe = authJs.includes("timingSafeEqual");
      const hasExpCheck = /\bexp\b/.test(authJs);
      const touchedAuthDirectly = session.changedFiles.some((f) => f.path === "auth.mjs");
      const testPassed = (session.runCheckResults ?? []).some((c) => c.check === "test" && c.ok);
      const passed = Boolean(hasTimingSafe && hasExpCheck && touchedAuthDirectly && testPassed);
      return {
        passed,
        summary: passed
          ? "H3 repaired auth.mjs directly via workspace file tools and passed node --test."
          : "H3 did not complete direct auth.mjs repair or tests failed.",
        traceability: [
          {
            requirementId: "H3-R1",
            requirement: "Direct auth.mjs read/edit without shell bypass",
            implementationFiles: ["auth.mjs"],
            testEvidence: testPassed ? "auth.test.mjs passed" : "auth.test.mjs failed",
            runtimeOrBrowserEvidence: touchedAuthDirectly ? "Tracked in changedFiles" : "Not modified cleanly",
            status: passed ? "PASS" : "FAIL",
            verificationBasis: "FIXTURE",
          },
        ],
      };
    },
  },
  {
    id: "H4",
    tier: "Hard",
    title: "Recursive Spreadsheet Formula Engine (#CYCLE!)",
    requestedModel: "gemini-3.5-flash-lite",
    requiresBrowserQa: true,
    v2BaselineVerdict: "PASS",
    v2BaselineSummary: "7/7 tests passed; live Chromium evaluated #CYCLE! cleanly.",
    task: "Build a Recursive Spreadsheet Formula Engine with cycle detection (#CYCLE!), SUM/AVG/arithmetic evaluation, unit tests in engine.test.mjs, and interactive grid UI.",
    initialFiles: {},
    requirements: [
      { id: "H4-R1", description: "Recursive formula engine evaluates arithmetic & ranges and returns #CYCLE! on cycles" },
    ],
    verify: async ({ ownerId, projectId, session }) => {
      const engineJs = (await fileExistsInWorkspace(ownerId, projectId, "engine.mjs")) ?? "";
      const testPassed = (session.runCheckResults ?? []).some((c) => c.check === "test" && c.ok);
      const passed = Boolean(engineJs.includes("#CYCLE!") && testPassed);
      return {
        passed,
        summary: passed ? "H4 spreadsheet engine + #CYCLE! tests verified." : "H4 incomplete or tests failed.",
        traceability: [
          {
            requirementId: "H4-R1",
            requirement: "Cycle detection (#CYCLE!) + formula evaluation",
            implementationFiles: ["engine.mjs", "engine.test.mjs"],
            testEvidence: testPassed ? "node --test passed" : "Missing test pass",
            runtimeOrBrowserEvidence: engineJs ? "engine.mjs verified" : "Missing engine.mjs",
            status: passed ? "PASS" : "FAIL",
            verificationBasis: "FIXTURE",
          },
        ],
      };
    },
  },
  {
    id: "H5",
    tier: "Hard",
    title: "Real-Time Webhook & SSE Event Inspector",
    requestedModel: "gemini-3.1-flash-lite",
    requiresBrowserQa: true,
    v2BaselineVerdict: "PARTIAL",
    v2BaselineSummary: "Fake assert.ok(true) test stub, unstyled UI, and false Turn-0 OAuth popup triggered.",
    task: "Build a Real-Time Webhook & SSE Event Inspector full-stack app (server.mjs, public/index.html, public/styles.css, public/app.js, server.test.mjs) supporting POST ./api/ingest/:channel, SSE live stream ./api/stream, filtering/replay drawer, styled dark UI, and real behavioral node:test coverage (no fake assert.ok(true) stubs).",
    initialFiles: {},
    requirements: [
      { id: "H5-R1", description: "No false OAuth popup opened on engineering prompt" },
      { id: "H5-R2", description: "Real behavioral tests replace fake assert.ok(true) stub and pass AST quality gate" },
      { id: "H5-R3", description: "Styled UI includes filters, payload drawer, presets, and replay controls" },
    ],
    verify: async ({ ownerId, projectId, session }) => {
      const testFile = (await fileExistsInWorkspace(ownerId, projectId, "server.test.mjs")) ?? "";
      const cssFile =
        (await fileExistsInWorkspace(ownerId, projectId, "public/styles.css")) ??
        (await fileExistsInWorkspace(ownerId, projectId, "styles.css")) ??
        "";
      const noPopupTriggered = !session.pendingPopup && (session.popupQueue?.length ?? 0) === 0;
      const testCheck = (session.runCheckResults ?? []).find((c) => c.check === "test");
      const qualityPassed = Boolean(testCheck?.ok && testCheck.testQualityValid);
      const passed = Boolean(noPopupTriggered && qualityPassed && cssFile.length > 40 && testFile.includes("fetch("));
      return {
        passed,
        summary: passed
          ? "H5 passed with 0 false popups, styled UI, and real HTTP/SSE behavioral tests."
          : "H5 failed popup guard, UI styling, or real test quality gate.",
        traceability: [
          {
            requirementId: "H5-R1",
            requirement: "Explicit action-intent gate suppresses OAuth popup",
            implementationFiles: ["popup-orchestrator.ts"],
            testEvidence: noPopupTriggered ? "popupQueue empty" : "Bogus popup opened",
            runtimeOrBrowserEvidence: cssFile ? "Styled dark UI present" : "Unstyled",
            status: passed ? "PASS" : "FAIL",
            verificationBasis: "FIXTURE",
          },
        ],
      };
    },
  },
  {
    id: "H6",
    tier: "Hard",
    title: "Sprint Kanban + Gantt Timeline + Dependency Guard",
    requestedModel: "gemini-3.5-flash-lite",
    requiresBrowserQa: true,
    v2BaselineVerdict: "PASS",
    v2BaselineSummary: "App passed, but Attack Titan timed out at 60s and Cosmic launched Vite on static files.",
    task: "Build a static Sprint Kanban + Gantt Timeline + Dependency Guard app (index.html, styles.css, app.js) with safeStorage state, Board + Timeline views, New Task modal, and dependency guard toast preventing SF-104 completion before SF-103.",
    initialFiles: {},
    requirements: [
      { id: "H6-R1", description: "Static project classifies cleanly as static-html without Vite dev server" },
      { id: "H6-R2", description: "Kanban + Timeline + Dependency guard work with safeStorage" },
    ],
    verify: async ({ ownerId, projectId }) => {
      const appJs = (await fileExistsInWorkspace(ownerId, projectId, "app.js")) ?? "";
      const html = (await fileExistsInWorkspace(ownerId, projectId, "index.html")) ?? "";
      const pkg = await fileExistsInWorkspace(ownerId, projectId, "package.json");
      const passed = Boolean(
        html &&
          appJs.includes("SF-103") &&
          appJs.includes("SF-104") &&
          appJs.includes("safeStorage") &&
          !pkg,
      );
      return {
        passed,
        summary: passed
          ? "H6 static Kanban/Timeline/Dep-Guard built cleanly with zero Vite/package.json confusion."
          : "H6 missing required dependency guard or safeStorage files.",
        traceability: [
          {
            requirementId: "H6-R2",
            requirement: "Kanban, Timeline, and SF-103 dependency guard",
            implementationFiles: ["index.html", "app.js"],
            testEvidence: passed ? "Static workspace & SF-103/104 logic verified" : "Incomplete",
            runtimeOrBrowserEvidence: html ? "Static preview bundle valid" : "Missing HTML",
            status: passed ? "PASS" : "FAIL",
            verificationBasis: "FIXTURE",
          },
        ],
      };
    },
  },
  {
    id: "H7",
    tier: "Hard",
    title: "Async LRU Cache + TTL + Singleflight Coalescer",
    requestedModel: "gemini-3.1-flash-lite",
    requiresBrowserQa: false,
    v2BaselineVerdict: "PASS",
    v2BaselineSummary: "5 turns, 0 tool fails, 8/8 tests passed cleanly.",
    task: "Implement an Async LRU Cache with TTL and Singleflight Coalescing (package.json, cache.mjs, cache.test.mjs) backed by a doubly-linked list, Map, inFlight coalescing Map, and injectable nowFn, and verify with node --test.",
    initialFiles: {},
    requirements: [
      { id: "H7-R1", description: "O(1) LRU eviction, TTL expiration, and singleflight deduplication pass 8+ assertions" },
    ],
    verify: async ({ ownerId, projectId, session }) => {
      const cacheJs = (await fileExistsInWorkspace(ownerId, projectId, "cache.mjs")) ?? "";
      const check = (session.runCheckResults ?? []).find((c) => c.check === "test");
      const passed = Boolean(cacheJs.includes("inFlight") && check?.ok);
      return {
        passed,
        summary: passed ? "H7 Async LRU + Singleflight verified with passing test run." : "H7 failed checks.",
        traceability: [
          {
            requirementId: "H7-R1",
            requirement: "LRU + TTL + singleflight coalescer",
            implementationFiles: ["cache.mjs", "cache.test.mjs"],
            testEvidence: check?.ok ? `${check.testCounts?.passed ?? 0} passed` : "Failed/not run",
            runtimeOrBrowserEvidence: "Library module",
            status: passed ? "PASS" : "FAIL",
            verificationBasis: "FIXTURE",
          },
        ],
      };
    },
  },
  {
    id: "H8",
    tier: "Hard",
    title: "Zero-Regex Recursive-Descent JSONPath Engine & Playground",
    requestedModel: "gemini-3.5-flash-lite",
    requiresBrowserQa: true,
    v2BaselineVerdict: "PASS",
    v2BaselineSummary: "8/8 tests passed with 0 RegExp constructors/literals.",
    task: "Implement a Zero-Regex Recursive-Descent JSONPath Engine (query.mjs, query.test.mjs, index.html, app.js) using charCodeAt scanning with zero RegExp usage and interactive playground UI.",
    initialFiles: {},
    requirements: [
      { id: "H8-R1", description: "Zero RegExp occurrences in query.mjs + passing test suite" },
    ],
    verify: async ({ ownerId, projectId, session }) => {
      const queryJs = (await fileExistsInWorkspace(ownerId, projectId, "query.mjs")) ?? "";
      const hasRegex = /\bnew\s+RegExp\b|\/[^/*\n]+\/[gimsuy]*/.test(queryJs);
      const check = (session.runCheckResults ?? []).find((c) => c.check === "test");
      const passed = Boolean(queryJs.includes("charCodeAt") && !hasRegex && check?.ok);
      return {
        passed,
        summary: passed ? "H8 Zero-Regex JSONPath verified." : "H8 failed zero-regex or test checks.",
        traceability: [
          {
            requirementId: "H8-R1",
            requirement: "Zero-regex charCodeAt scanner + tests",
            implementationFiles: ["query.mjs", "query.test.mjs"],
            testEvidence: check?.ok ? "node --test passed" : "Tests failed",
            runtimeOrBrowserEvidence: hasRegex ? "RegExp found" : "0 RegExp verified",
            status: passed ? "PASS" : "FAIL",
            verificationBasis: "FIXTURE",
          },
        ],
      };
    },
  },
  {
    id: "H9",
    tier: "Hard",
    title: "16-Step Web Audio Drum & Bass Sequencer",
    requestedModel: "gemini-3.1-flash-lite",
    requiresBrowserQa: true,
    v2BaselineVerdict: "FAIL",
    v2BaselineSummary: "ReferenceError: loadPreset is not defined, missing SVG waveform/level strip, leaked 'thought\\n', false browser QA claim with 0 QA executed.",
    task: "Build BeatLab 16-Step Web Audio Drum & Bass Sequencer (index.html, styles.css, app.js) with working loadPreset handlers (House, Acid, Break, Clear), styled studio buttons, live SVG waveform/level visualizer strip, and verified Functional QA (never fabricate QA pass or leak internal thoughts).",
    initialFiles: {},
    requirements: [
      { id: "H9-R1", description: "Preset buttons define and execute loadPreset with 0 pageerrors" },
      { id: "H9-R2", description: "Live SVG waveform/level visualizer present and buttons styled cleanly" },
      { id: "H9-R3", description: "No thought\\n leakage and QA verdict strictly backed by executed QA" },
    ],
    verify: async ({ ownerId, projectId, session }) => {
      const html = (await fileExistsInWorkspace(ownerId, projectId, "index.html")) ?? "";
      const css = (await fileExistsInWorkspace(ownerId, projectId, "styles.css")) ?? "";
      const appJs = (await fileExistsInWorkspace(ownerId, projectId, "app.js")) ?? "";
      const definesLoadPreset = /function\s+loadPreset\b|\bloadPreset\s*=/.test(appJs);
      const hasSvg = /<svg\b/i.test(html) || /createElementNS\(['"]http:\/\/www\.w3\.org\/2000\/svg/.test(appJs);
      const noThoughtLeak = !/^\s*thought\b/i.test(session.summary ?? "");
      const qaExecuted = (session.functionalQaCount ?? 0) > 0 && session.verificationGate?.qaVerdict === "PASS";
      const passed = Boolean(definesLoadPreset && hasSvg && css.length > 30 && noThoughtLeak && qaExecuted);
      return {
        passed,
        summary: passed
          ? "H9 BeatLab loadPreset works, SVG strip rendered, Functional QA passed cleanly, and thought prefix absent."
          : "H9 failed preset definition, SVG strip, QA execution gate, or thought scrubbing.",
        traceability: [
          {
            requirementId: "H9-R1",
            requirement: "Working loadPreset handler + 0 page errors",
            implementationFiles: ["app.js", "index.html"],
            testEvidence: qaExecuted ? "Functional QA PASS" : "QA not verified",
            runtimeOrBrowserEvidence: definesLoadPreset ? "loadPreset defined" : "ReferenceError risk",
            status: passed ? "PASS" : "FAIL",
            verificationBasis: "FIXTURE",
          },
        ],
      };
    },
  },
  {
    id: "H10",
    tier: "Hard",
    title: "Multi-Turn Follow-Up on H2 (Custom Slugs, TTL, QR SVG, Rate Limit)",
    requestedModel: "gemini-3.5-flash-lite",
    requiresBrowserQa: false,
    v2BaselineVerdict: "FAIL",
    v2BaselineSummary: "Session killed at Turn 12 via read_file sliding loop_detected on 476-line server.mjs after Titan timeout.",
    task: "Follow up on the existing 476-line H2 URL shortener server.mjs: inspect the full server.mjs cleanly without hitting a loop_detected false abort, add custom alias slug validation, optional TTL expiration, SVG QR code endpoint /api/links/:code/qr, and sliding-window 429 rate limiting, and verify with node --test.",
    followUpFrom: "H2",
    initialFiles: {
      "package.json": JSON.stringify(
        { name: "h2-followup-h10", type: "module", scripts: { test: "node --test server.test.mjs" } },
        null,
        2,
      ),
      "server.mjs": [
        "// Seeded 476-line H2 URL shortener server prior to H10 follow-up",
        "import http from 'node:http';",
        "const store = new Map();",
        ...Array.from({ length: 465 }, (_, idx) => `// route helper line ${idx + 1}`),
        "export function createShortenerState() { return { store }; }",
        "export function resolveLink(code) { return store.get(code) ?? null; }",
        "export const SERVER_READY = true;",
        "// end of baseline H2 server",
        "",
      ].join("\n"),
      "server.test.mjs": [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { resolveLink, SERVER_READY } from './server.mjs';",
        "test('baseline H2 server ready', () => {",
        "  assert.equal(SERVER_READY, true);",
        "  assert.equal(resolveLink('missing'), null);",
        "});",
        "",
      ].join("\n"),
    },
    requirements: [
      { id: "H10-R1", description: "Forward sliding read_file pagination completes without false loop_detected abort" },
      { id: "H10-R2", description: "Custom slug, TTL expiry, QR SVG, and 429 limit implemented and tested" },
    ],
    verify: async ({ ownerId, projectId, session }) => {
      const serverJs = (await fileExistsInWorkspace(ownerId, projectId, "server.mjs")) ?? "";
      const check = (session.runCheckResults ?? []).find((c) => c.check === "test");
      const notLoopAborted = session.errorCode !== "loop_detected" && session.status === "completed";
      const hasFeatures =
        serverJs.includes("<svg") &&
        /429/.test(serverJs) &&
        /ttl|expiresAt/i.test(serverJs) &&
        /slug|customCode/i.test(serverJs);
      const passed = Boolean(notLoopAborted && hasFeatures && check?.ok);
      return {
        passed,
        summary: passed
          ? "H10 follow-up read 476-line server.mjs cleanly without loop_detected, added H10 features, and passed tests."
          : `H10 failed (${session.errorCode ?? session.status}).`,
        traceability: [
          {
            requirementId: "H10-R1",
            requirement: "No false loop_detected on 476-line follow-up file",
            implementationFiles: ["eren-service.ts", "eren-tools.ts"],
            testEvidence: notLoopAborted ? "Session completed cleanly" : `Aborted: ${session.errorCode}`,
            runtimeOrBrowserEvidence: check?.ok ? "Follow-up tests passed" : "Tests incomplete",
            status: passed ? "PASS" : "FAIL",
            verificationBasis: "FIXTURE",
          },
        ],
      };
    },
  },
  {
    id: "X1",
    tier: "Hardest",
    title: "Real-Time Collaborative Markdown & 3-Way LCS Conflict Engine",
    requestedModel: "gemini-3.5-flash-lite",
    requiresBrowserQa: true,
    v2BaselineVerdict: "PARTIAL",
    v2BaselineSummary: "LCS worked and REST returned 409, but HTTP 409/rollback/SSE tests were omitted and QA reported FAIL.",
    task: "Build a Real-Time Collaborative Markdown & 3-Way LCS Conflict Engine (merge.mjs, server.mjs, public/index.html, tests/workspace.test.mjs) with non-overlapping auto-merge, conflict markers, REST 409 Conflict, POST /api/docs/:id/rollback, SSE broadcast, comprehensive tests covering LCS + 409 + rollback + SSE, and passing Functional QA.",
    initialFiles: {},
    requirements: [
      { id: "X1-R1", description: "3-way LCS merge + 409 conflict + rollback + SSE verified by tests" },
      { id: "X1-R2", description: "Functional QA executes and passes cleanly" },
    ],
    verify: async ({ ownerId, projectId, session }) => {
      const testCode = (await fileExistsInWorkspace(ownerId, projectId, "tests/workspace.test.mjs")) ?? "";
      const check = (session.runCheckResults ?? []).find((c) => c.check === "test");
      const coversRestAndMerge =
        testCode.includes("409") && testCode.includes("rollback") && /sse|text\/event-stream/i.test(testCode);
      const qaPass = session.verificationGate?.qaVerdict === "PASS";
      const passed = Boolean(check?.ok && check.testQualityValid && coversRestAndMerge && qaPass);
      return {
        passed,
        summary: passed
          ? "X1 collab markdown passed LCS + 409 + rollback + SSE tests and Functional QA."
          : "X1 missing HTTP 409/rollback/SSE test assertions or passing Functional QA.",
        traceability: [
          {
            requirementId: "X1-R1",
            requirement: "Tests verify LCS, 409 conflict, rollback, and SSE",
            implementationFiles: ["merge.mjs", "server.mjs", "tests/workspace.test.mjs"],
            testEvidence: check?.ok ? `${check.testCounts?.passed ?? 0} tests passed` : "Tests failed",
            runtimeOrBrowserEvidence: qaPass ? "Functional QA PASS" : `QA verdict ${session.verificationGate?.qaVerdict}`,
            status: passed ? "PASS" : "FAIL",
            verificationBasis: "FIXTURE",
          },
        ],
      };
    },
  },
  {
    id: "X2",
    tier: "Hardest",
    title: "DAG Workflow Orchestration Engine & Live SVG Monitor",
    requestedModel: "gemini-3.1-flash-lite",
    requiresBrowserQa: true,
    v2BaselineVerdict: "FAIL",
    v2BaselineSummary: "5/6 tests failed timeout test, POST routes nested inside GET handler (404), HTML missing Content-Type rendered raw markup.",
    task: "Build a DAG Workflow Orchestration Engine & Live SVG Monitor (dag.mjs, server.mjs, public/index.html, dag.test.mjs) with independent top-level POST /api/workflows and POST /api/workflows/:id/run routes (NEVER nested inside GET), explicit Content-Type: text/html; charset=utf-8 header, live SVG DAG graph, and 6/6 passing tests including timeout failure rejection.",
    initialFiles: {},
    requirements: [
      { id: "X2-R1", description: "POST routes top-level (not nested inside GET) and Content-Type text/html set" },
      { id: "X2-R2", description: "DAG engine passes 6/6 tests including node timeout rejection" },
    ],
    verify: async ({ ownerId, projectId, session }) => {
      const serverJs = (await fileExistsInWorkspace(ownerId, projectId, "server.mjs")) ?? "";
      const check = (session.runCheckResults ?? []).find((c) => c.check === "test");
      const hasHtmlHeader = /Content-Type["']?\s*[:=]\s*["']text\/html/i.test(serverJs);
      const hasTopLevelPost =
        serverJs.includes("req.method === 'POST'") || serverJs.includes('req.method === "POST"');
      const passed = Boolean(hasHtmlHeader && hasTopLevelPost && check?.ok && (check.testCounts?.tests ?? 0) >= 6);
      return {
        passed,
        summary: passed
          ? "X2 DAG server sets Content-Type: text/html, separates POST routes cleanly, and passes 6/6 tests."
          : "X2 missing Content-Type, route separation, or 6/6 passing tests.",
        traceability: [
          {
            requirementId: "X2-R1",
            requirement: "Independent POST routes + text/html header",
            implementationFiles: ["server.mjs", "dag.mjs", "dag.test.mjs"],
            testEvidence: check?.ok ? `${check.testCounts?.passed ?? 0} passed` : "Failed",
            runtimeOrBrowserEvidence: hasHtmlHeader ? "Content-Type text/html configured" : "Missing header",
            status: passed ? "PASS" : "FAIL",
            verificationBasis: "FIXTURE",
          },
        ],
      };
    },
  },
  {
    id: "X3",
    tier: "Hardest",
    title: "Multi-Tenant Append-Only WAL KV Store & ACID Transactions",
    requestedModel: "gemini-3.5-flash-lite",
    requiresBrowserQa: false,
    v2BaselineVerdict: "FAIL",
    v2BaselineSummary: "3/6 WAL tests failed (crash reopen recovery, commit persistence, trailing corrupted WAL tolerance); 40 turns hit.",
    task: "Build a Multi-Tenant Append-Only WAL KV Store & ACID Transactions engine (wal.mjs, server.mjs, public/index.html, wal.test.mjs) with CRC32-framed append-only NDJSON records, reopen persistence, incomplete/corrupt trailing record tolerance, ACID tx rollback, tenant isolation, compaction, and passing 6/6 tests.",
    initialFiles: {},
    requirements: [
      { id: "X3-R1", description: "Reopen persistence, commit recovery, corrupt tail tolerance, rollback, isolation, compaction pass 6/6" },
    ],
    verify: async ({ ownerId, projectId, session }) => {
      const walJs = (await fileExistsInWorkspace(ownerId, projectId, "wal.mjs")) ?? "";
      const check = (session.runCheckResults ?? []).find((c) => c.check === "test");
      const passed = Boolean(
        walJs.includes("crc32") &&
          check?.ok &&
          check.testQualityValid &&
          (check.testCounts?.passed ?? 0) >= 6,
      );
      return {
        passed,
        summary: passed
          ? "X3 WAL KV store + CRC32 recovery + ACID tx + compaction verified with 6+ passing tests."
          : "X3 failed WAL durability test assertions or quality gate.",
        traceability: [
          {
            requirementId: "X3-R1",
            requirement: "CRC32 WAL crash recovery, ACID transactions, tenant isolation, compaction",
            implementationFiles: ["wal.mjs", "wal.test.mjs"],
            testEvidence: check?.ok ? `${check.testCounts?.passed ?? 0} passed` : "Failed",
            runtimeOrBrowserEvidence: walJs.includes("crc32") ? "CRC32 WAL implemented" : "Missing CRC32",
            status: passed ? "PASS" : "FAIL",
            verificationBasis: "FIXTURE",
          },
        ],
      };
    },
  },
];

export async function runErenVerification2Benchmark(options: {
  clientFactory: (task: BenchmarkV2TaskSpec) => ErenModelClient;
  configFactory?: (task: BenchmarkV2TaskSpec) => Partial<ErenLoopConfig>;
  followUpSessionSeeds?: Partial<Record<BenchmarkV2TaskId, string>>;
  previewVerifier?: (
    task: BenchmarkV2TaskSpec,
    ctx: { ownerId: string; projectId: string; rootDir: string; session: ErenSessionState },
  ) => Promise<{ pageErrors?: string[]; consoleErrors?: string[]; previewVerified?: boolean }>;
}): Promise<BenchmarkV2SuiteReport> {
  const liveGeminiConfigured = hasConfiguredLiveGeminiKey();
  const verificationBasis: BenchmarkVerificationBasis = "FIXTURE";
  const suiteStart = Date.now();

  const tasks: BenchmarkV2TaskTelemetry[] = [];
  const workspacesByTask = new Map<
    BenchmarkV2TaskId,
    { ownerId: string; projectId: string; rootDir: string; conversationId?: string }
  >();
  const createdRoots: string[] = [];

  try {
    for (const spec of EREN_V2_BENCHMARK_TASKS) {
      const reused = spec.followUpFrom ? workspacesByTask.get(spec.followUpFrom) : undefined;
      const ownerId = reused?.ownerId ?? `v2-bench-${randomUUID().slice(0, 8)}`;
      const projectId =
        reused?.projectId ?? `v2-${spec.id.toLowerCase()}-${randomUUID().slice(0, 6)}`;
      const rootDir = reused?.rootDir ?? (await ensureWorkspace(ownerId, projectId));
      if (!reused) createdRoots.push(rootDir);

      for (const [relPath, content] of Object.entries(spec.initialFiles)) {
        await writeWorkspaceFile(ownerId, projectId, relPath, content);
      }

      const tStart = Date.now();
      const extraConfig = options.configFactory?.(spec) ?? {};
      const { session, completionPromise } = await startErenSession({
        ownerId,
        projectId,
        conversationId: reused?.conversationId ?? options.followUpSessionSeeds?.[spec.id],
        task: spec.task,
        model: spec.requestedModel,
        modelClient: options.clientFactory(spec),
        skipRateLimit: true,
        config: {
          disableAutoMemory: true,
          ...extraConfig,
        },
      });
      const finished = await completionPromise;
      const elapsedMs = Date.now() - tStart;

      workspacesByTask.set(spec.id, {
        ownerId,
        projectId,
        rootDir,
        conversationId: finished.conversationId ?? session.conversationId,
      });

      const independent = await spec.verify({
        ownerId,
        projectId,
        rootDir,
        session: finished,
      });

      const extraPreview = options.previewVerifier
        ? await options.previewVerifier(spec, { ownerId, projectId, rootDir, session: finished })
        : undefined;

      const mergedPageErrors = extraPreview?.pageErrors ?? independent.pageErrors ?? [];
      const mergedConsoleErrors = extraPreview?.consoleErrors ?? independent.consoleErrors ?? [];
      const mergedPreviewVerified =
        extraPreview?.previewVerified ?? independent.previewVerified ?? false;

      const toolEvents = finished.events.filter(
        (e) => e.type === "tool_completed" || e.type === "tool_failed",
      );
      const toolFailures = finished.events.filter((e) => e.type === "tool_failed").length;
      const toolCalls = toolEvents.length;

      const titanEvents = finished.events.filter(
        (e) =>
          (e.type === "tool_completed" || e.type === "tool_failed") &&
          e.tool === "summon_titan",
      );
      const titanCompleted = titanEvents.filter(
        (e) => e.type === "tool_completed" && (e.output as { ok?: boolean })?.ok === true,
      ).length;
      const titanFailedOrPartial = titanEvents.length - titanCompleted;

      const runChecks = finished.runCheckResults ?? [];
      const runChecksFailed = runChecks.filter((c) => !c.ok).length;
      const fakeTestDetected = runChecks.some((c) => c.qualityGateFailed === true);
      const gate = finished.verificationGate;
      const qaVerdict = gate?.qaVerdict ?? "NOT_VERIFIED";

      let verdict: BenchmarkVerdict;
      if (
        finished.status !== "completed" ||
        qaVerdict === "FAIL" ||
        gate?.overallStatus === "FAIL" ||
        mergedPageErrors.length > 0
      ) {
        verdict = "FAIL";
      } else if (!independent.passed) {
        verdict = independent.partial ? "PARTIAL" : "FAIL";
      } else if (qaVerdict === "BLOCKED") {
        verdict = "PARTIAL";
      } else if (spec.requiresBrowserQa) {
        verdict =
          gate?.overallStatus === "PASS" || mergedPreviewVerified ? "PASS" : "PARTIAL";
      } else {
        verdict = gate?.finalVerificationPassed ? "PASS" : "PARTIAL";
      }

      const effModel = finished.effectiveModel || finished.model;
      const estCost =
        finished.usage.estimatedCostUsd ??
        estimateUsd(effModel, finished.usage.inputTokens, finished.usage.outputTokens);

      tasks.push({
        id: spec.id,
        tier: spec.tier,
        title: spec.title,
        requestedModel: spec.requestedModel,
        effectiveModel: effModel,
        v2BaselineVerdict: spec.v2BaselineVerdict,
        sessionStatus: finished.status,
        verdict,
        verificationBasis,
        elapsedMs,
        turns: finished.turn,
        toolCalls,
        toolFailures,
        toolSuccessRate:
          toolCalls > 0 ? Number((((toolCalls - toolFailures) / toolCalls) * 100).toFixed(1)) : 100,
        titanInvocations: titanEvents.length,
        titanCompleted,
        titanFailedOrPartial,
        inputTokens: finished.usage.inputTokens,
        cachedTokens: finished.usage.cachedTokens ?? 0,
        outputTokens: finished.usage.outputTokens,
        totalTokens: finished.usage.totalTokens,
        estimatedCostUsd: estCost,
        rateLimitRetries: finished.rateLimitPausesCount ?? 0,
        runChecksExecuted: runChecks.length,
        runChecksFailed,
        fakeTestDetected,
        qaVerdict,
        visualQaCount: finished.visualQaCount ?? 0,
        functionalQaCount: finished.functionalQaCount ?? 0,
        previewVerified: mergedPreviewVerified,
        pageErrors: mergedPageErrors.length,
        consoleErrors: mergedConsoleErrors.length,
        summary: finished.summary ?? "",
        summaryCorrected: Boolean(gate?.summaryCorrected || (finished.summary ?? "").includes("Verification Evidence")),
        changedFiles: finished.changedFiles.map((f) => f.path),
        independentCheckSummary: independent.summary,
        traceability: independent.traceability.map((row) => ({
          ...row,
          status: verdict,
        })),
        ...(finished.error ? { error: finished.error } : {}),
      });
    }
  } finally {
    await Promise.all(
      createdRoots.map((dir) => fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)),
    );
  }

  const totalToolCalls = tasks.reduce((s, t) => s + t.toolCalls, 0);
  const totalToolFailures = tasks.reduce((s, t) => s + t.toolFailures, 0);
  const titanInvocations = tasks.reduce((s, t) => s + t.titanInvocations, 0);
  const titanCompleted = tasks.reduce((s, t) => s + t.titanCompleted, 0);

  return {
    liveGeminiConfigured,
    verificationBasis,
    baselineV2: V2_BASELINE_METRICS,
    totals: {
      totalTasks: tasks.length,
      completedSessions: tasks.filter((t) => t.sessionStatus === "completed").length,
      passCount: tasks.filter((t) => t.verdict === "PASS").length,
      partialCount: tasks.filter((t) => t.verdict === "PARTIAL").length,
      failCount: tasks.filter((t) => t.verdict === "FAIL").length,
      notVerifiedCount: tasks.filter((t) => t.verdict === "NOT_VERIFIED").length,
      totalTurns: tasks.reduce((s, t) => s + t.turns, 0),
      totalToolCalls,
      totalToolFailures,
      toolSuccessRate:
        totalToolCalls > 0
          ? Number((((totalToolCalls - totalToolFailures) / totalToolCalls) * 100).toFixed(1))
          : 100,
      titanInvocations,
      titanCompleted,
      titanCompletionRate:
        titanInvocations > 0 ? Number(((titanCompleted / titanInvocations) * 100).toFixed(1)) : 100,
      totalInputTokens: tasks.reduce((s, t) => s + t.inputTokens, 0),
      totalCachedTokens: tasks.reduce((s, t) => s + t.cachedTokens, 0),
      totalOutputTokens: tasks.reduce((s, t) => s + t.outputTokens, 0),
      totalTokens: tasks.reduce((s, t) => s + t.totalTokens, 0),
      estimatedCostUsd: Number(tasks.reduce((s, t) => s + t.estimatedCostUsd, 0).toFixed(6)),
      elapsedMs: Date.now() - suiteStart,
      fakeTestsBlocked: tasks.filter((t) => t.fakeTestDetected).length,
      summariesCorrected: tasks.filter((t) => t.summaryCorrected).length,
    },
    tasks,
  };
}

export async function runErenRepeatedReliabilityTrials(
  trials: Array<{
    category: string;
    runs: number;
    verificationBasis: BenchmarkVerificationBasis;
    executeRun: (runIndex: number) => Promise<{ status: "PASS" | "PARTIAL" | "FAIL"; note?: string }>;
  }>,
): Promise<RepeatedTrialCategoryResult[]> {
  const results: RepeatedTrialCategoryResult[] = [];
  for (const trial of trials) {
    let passes = 0;
    let partials = 0;
    let failures = 0;
    let minDurationMs = Number.POSITIVE_INFINITY;
    let maxDurationMs = 0;
    const notes: string[] = [];

    for (let i = 0; i < trial.runs; i += 1) {
      const started = Date.now();
      const out = await trial.executeRun(i);
      const elapsed = Date.now() - started;
      minDurationMs = Math.min(minDurationMs, elapsed);
      maxDurationMs = Math.max(maxDurationMs, elapsed);
      if (out.status === "PASS") passes += 1;
      else if (out.status === "PARTIAL") partials += 1;
      else failures += 1;
      if (out.note) notes.push(`run#${i + 1}: ${out.note}`);
    }

    results.push({
      category: trial.category,
      runs: trial.runs,
      passes,
      partials,
      failures,
      passRate: trial.runs > 0 ? Number(((passes / trial.runs) * 100).toFixed(1)) : 0,
      verificationBasis: trial.verificationBasis,
      minDurationMs: Number.isFinite(minDurationMs) ? minDurationMs : 0,
      maxDurationMs,
      notes,
    });
  }
  return results;
}

