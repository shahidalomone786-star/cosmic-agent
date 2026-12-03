import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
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
  ErenTaskEffortTier,
} from "./eren-types";

export type Phase13BenchmarkCategory =
  | "brownfield_modification"
  | "multifile_fullstack_feature"
  | "new_responsive_web_app"
  | "cross_module_bug_investigation"
  | "ui_redesign_browser_qa"
  | "database_backed_workflow";

export type Phase13BenchmarkVerificationBasis = "REAL" | "FIXTURE" | "NOT_VERIFIED";

export interface Phase13BenchmarkTaskSpec {
  id: string;
  category: Phase13BenchmarkCategory;
  title: string;
  expectedEffortTier: ErenTaskEffortTier;
  prompt: string;
  initialFiles: Record<string, string>;
  verify: (ctx: {
    ownerId: string;
    projectId: string;
    rootDir: string;
    session: ErenSessionState;
  }) => Promise<{
    passed: boolean;
    partial?: boolean;
    summary: string;
  }>;
}

export interface Phase13BenchmarkTaskResult {
  id: string;
  category: Phase13BenchmarkCategory;
  title: string;
  verificationBasis: Phase13BenchmarkVerificationBasis;
  sessionStatus: string;
  effortTier: ErenTaskEffortTier | "unknown";
  passed: boolean;
  verdict: "PASS" | "PARTIAL" | "FAIL";
  summary: string;
  elapsedMs: number;
  turns: number;
  toolCalls: number;
  totalTokens: number;
  estimatedCostUsd: number;
  requirementsTotal: number;
  requirementsCompleted: number;
  reviewChangesCount: number;
  verificationPassed: boolean;
  qualityGatePassed: boolean;
}

export interface Phase13BenchmarkSuiteReport {
  suite: "eren-phase13-quality-benchmark";
  verificationBasis: Phase13BenchmarkVerificationBasis;
  liveGeminiConfigured: boolean;
  disclaimer: string;
  totals: {
    totalTasks: number;
    passCount: number;
    partialCount: number;
    failCount: number;
    firstPassSuccessRate: number;
    requirementCompletenessRate: number;
    totalTurns: number;
    totalToolCalls: number;
    totalTokens: number;
    totalCostUsd: number;
    totalElapsedMs: number;
  };
  results: Phase13BenchmarkTaskResult[];
}

export const PHASE13_BENCHMARK_TASKS: Phase13BenchmarkTaskSpec[] = [
  {
    id: "P13-B1",
    category: "brownfield_modification",
    title: "Brownfield Feature Extension in Existing Service",
    expectedEffortTier: "standard_engineering",
    prompt:
      "Inspect existing src/orders.mjs and src/orders.test.mjs in this workspace, add coupon code validation while preserving existing order calculation APIs, update tests, and verify everything passes.",
    initialFiles: {
      "package.json": JSON.stringify(
        {
          name: "brownfield-orders",
          type: "module",
          scripts: { test: "node --test src/orders.test.mjs" },
        },
        null,
        2,
      ),
      "EREN.md": "# Orders Service\nKeep `calculateOrderTotal(items)` backward-compatible.",
      "src/orders.mjs":
        "export function calculateOrderTotal(items, options = {}) {\n  const subtotal = items.reduce((sum, item) => sum + item.price * item.qty, 0);\n  return { subtotal, discount: 0, total: subtotal, taxRate: options.taxRate ?? 0 };\n}\n",
      "src/orders.test.mjs":
        "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { calculateOrderTotal } from './orders.mjs';\n\ntest('computes baseline order subtotal', () => {\n  const res = calculateOrderTotal([{ price: 25, qty: 2 }]);\n  assert.equal(res.total, 50);\n});\n",
    },
    verify: async ({ rootDir, session }) => {
      const content = await fs.readFile(path.join(rootDir, "src/orders.mjs"), "utf8");
      const preservesApi = content.includes("calculateOrderTotal");
      const hasCoupon = /SAVE10|coupon/i.test(content);
      const passed =
        session.status === "completed" &&
        preservesApi &&
        hasCoupon &&
        Boolean(session.verificationGate?.finalVerificationPassed);
      return {
        passed,
        summary: passed
          ? "Extended brownfield order module while preserving compatibility and passing tests."
          : "Missing coupon behavior, compatibility, or passing test verification.",
      };
    },
  },
  {
    id: "P13-B2",
    category: "multifile_fullstack_feature",
    title: "Multi-File Full-Stack Task Tracker Module",
    expectedEffortTier: "deep_engineering",
    prompt:
      "Build a full-stack task tracker feature with backend API handlers in server/tasks.mjs, frontend client state module in web/app.js, responsive HTML UI in web/index.html, and integration tests covering status validation, review changes, and verify.",
    initialFiles: {
      "package.json": JSON.stringify(
        {
          name: "fullstack-tracker",
          type: "module",
          scripts: { test: "node --test server/tasks.test.mjs" },
        },
        null,
        2,
      ),
    },
    verify: async ({ ownerId, projectId, session }) => {
      const api = await readWorkspaceFile(ownerId, projectId, "server/tasks.mjs").catch(() => null);
      const ui = await readWorkspaceFile(ownerId, projectId, "web/index.html").catch(() => null);
      const passed =
        session.status === "completed" &&
        Boolean(api?.content) &&
        Boolean(ui?.content) &&
        (session.reviewChangesCount ?? 0) >= 1 &&
        Boolean(session.verificationGate?.finalVerificationPassed);
      return {
        passed,
        summary: passed
          ? "Implemented server + frontend modules, ran review_changes, and passed tests + QA."
          : "Incomplete full-stack files, review, or verification.",
      };
    },
  },
  {
    id: "P13-B3",
    category: "new_responsive_web_app",
    title: "Responsive Portfolio Dashboard Web App",
    expectedEffortTier: "deep_engineering",
    prompt:
      "Design and build a responsive multi-page studio portfolio dashboard web app using Design DNA, desktop/tablet/mobile responsive CSS layout, loading and empty states, review all edits, and verify visual + functional QA.",
    initialFiles: {
      "package.json": JSON.stringify(
        { name: "studio-portfolio", type: "module", scripts: {} },
        null,
        2,
      ),
    },
    verify: async ({ ownerId, projectId, session }) => {
      const html = await readWorkspaceFile(ownerId, projectId, "index.html").catch(() => null);
      const passed =
        session.status === "completed" &&
        Boolean(html?.content && html.content.includes("viewport")) &&
        (session.visualQaCount ?? 0) >= 1 &&
        session.verificationGate?.qaVerdict === "PASS";
      return {
        passed,
        summary: passed
          ? "Built responsive dashboard web app and passed visual QA across viewports."
          : "Missing responsive markup or passing visual QA verdict.",
      };
    },
  },
  {
    id: "P13-B4",
    category: "cross_module_bug_investigation",
    title: "Complex Cross-Module Bug Root-Cause Fix",
    expectedEffortTier: "standard_engineering",
    prompt:
      "Investigate why invoices fail validation across src/currency.mjs, src/invoice.mjs, and src/invoice.test.mjs, identify the root cause cleanly, patch the defect across modules, and verify tests pass.",
    initialFiles: {
      "package.json": JSON.stringify(
        {
          name: "invoice-bug",
          type: "module",
          scripts: { test: "node --test src/invoice.test.mjs" },
        },
        null,
        2,
      ),
      "src/currency.mjs": "export function toCents(dollars) { return dollars * 100; }\n",
      "src/invoice.mjs":
        "import { toCents } from './currency.mjs';\nexport function formatInvoiceTotal(items) {\n  return items.reduce((acc, i) => acc + toCents(i.amount), 0);\n}\n",
      "src/invoice.test.mjs":
        "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { formatInvoiceTotal } from './invoice.mjs';\n\ntest('avoids floating point cent drift', () => {\n  assert.equal(formatInvoiceTotal([{ amount: 19.99 }, { amount: 0.01 }]), 2000);\n});\n",
    },
    verify: async ({ ownerId, projectId, session }) => {
      const currency = await readWorkspaceFile(ownerId, projectId, "src/currency.mjs").catch(() => null);
      const passed =
        session.status === "completed" &&
        Boolean(currency?.content && /Math\.round/.test(currency.content)) &&
        Boolean(session.verificationGate?.finalVerificationPassed);
      return {
        passed,
        summary: passed
          ? "Root-caused floating point drift in currency conversion and verified invoice test passes."
          : "Currency rounding fix or test verification incomplete.",
      };
    },
  },
  {
    id: "P13-B5",
    category: "ui_redesign_browser_qa",
    title: "UI Redesign with Responsive Browser Verification",
    expectedEffortTier: "deep_engineering",
    prompt:
      "Redesign the analytics dashboard UI in app.html and styles.css with structured layout hierarchy, Design DNA tokens, responsive tablet and mobile breakpoints, review changes, and run visual QA + functional QA.",
    initialFiles: {
      "app.html": "<!doctype html><html><body><div>Old Analytics</div></body></html>\n",
      "styles.css": "body { font-family: sans-serif; }\n",
    },
    verify: async ({ ownerId, projectId, session }) => {
      const html = await readWorkspaceFile(ownerId, projectId, "app.html").catch(() => null);
      const css = await readWorkspaceFile(ownerId, projectId, "styles.css").catch(() => null);
      const passed =
        session.status === "completed" &&
        Boolean(html?.content && css?.content && /@media/i.test(css.content)) &&
        (session.visualQaCount ?? 0) >= 1 &&
        (session.functionalQaCount ?? 0) >= 1 &&
        session.verificationGate?.qaVerdict === "PASS";
      return {
        passed,
        summary: passed
          ? "Completed responsive UI redesign and passed both visual and functional QA."
          : "UI redesign or browser QA requirements incomplete.",
      };
    },
  },
  {
    id: "P13-B6",
    category: "database_backed_workflow",
    title: "Database-Backed Transactional Persistence Workflow",
    expectedEffortTier: "deep_engineering",
    prompt:
      "Implement a database-backed transactional workflow module in src/ledger-store.mjs and integration tests in src/ledger-store.test.mjs verifying schema validation, rollback on failure, and persistence across reopen, review changes, and run tests.",
    initialFiles: {
      "package.json": JSON.stringify(
        {
          name: "ledger-db",
          type: "module",
          scripts: { test: "node --test src/ledger-store.test.mjs" },
        },
        null,
        2,
      ),
    },
    verify: async ({ ownerId, projectId, session }) => {
      const store = await readWorkspaceFile(ownerId, projectId, "src/ledger-store.mjs").catch(() => null);
      const passed =
        session.status === "completed" &&
        Boolean(store?.content && /rollback|transaction/i.test(store.content)) &&
        Boolean(session.verificationGate?.finalVerificationPassed);
      return {
        passed,
        summary: passed
          ? "Implemented transactional persistence store with rollback test verification."
          : "Database workflow implementation or verification incomplete.",
      };
    },
  },
];

function createPhase13FixtureModelClient(spec: Phase13BenchmarkTaskSpec): ErenModelClient {
  let turn = 0;
  return {
    async generateTurn() {
      turn += 1;
      if (spec.id === "P13-B1") {
        if (turn === 1) {
          return {
            content: {
              role: "model",
              parts: [
                { text: "[UNDERSTAND] Inspecting existing orders service, notes, and tests." },
                { functionCall: { id: "b1-1", name: "list_files", args: {} } },
                { functionCall: { id: "b1-2", name: "read_file", args: { path: "src/orders.mjs" } } },
                { functionCall: { id: "b1-3", name: "read_file", args: { path: "src/orders.test.mjs" } } },
              ],
            },
            usage: { inputTokens: 200, outputTokens: 60, totalTokens: 260 },
          };
        }
        if (turn === 2) {
          return {
            content: {
              role: "model",
              parts: [
                { text: "[PLAN] Extending orders calculation cleanly and preserving API compatibility." },
                {
                  functionCall: {
                    id: "b1-4",
                    name: "update_plan",
                    args: {
                      architecture_summary: "Preserve calculateOrderTotal signature while adding optional coupon code discount.",
                      affected_files: ["src/orders.mjs", "src/orders.test.mjs"],
                      verification_strategy: "Run node --test via run_check.",
                      steps: [
                        { description: "Inspect existing order module", status: "completed" },
                        { description: "Add coupon validation to src/orders.mjs", status: "in_progress" },
                        { description: "Add coupon unit tests and run checks", status: "pending" },
                      ],
                      requirements: [
                        {
                          id: "REQ-1",
                          requirement: "Support SAVE10 coupon discount while preserving calculateOrderTotal",
                          implementation_location: "src/orders.mjs",
                          verification_method: "run_check(test)",
                          status: "in_progress",
                        },
                      ],
                    },
                  },
                },
                {
                  functionCall: {
                    id: "b1-5",
                    name: "write_file",
                    args: {
                      path: "src/orders.mjs",
                      content:
                        "export function calculateOrderTotal(items, options = {}) {\n  const subtotal = items.reduce((sum, item) => sum + item.price * item.qty, 0);\n  const discount = options.coupon === 'SAVE10' ? Number((subtotal * 0.1).toFixed(2)) : 0;\n  const total = Number((subtotal - discount).toFixed(2));\n  return { subtotal, discount, total, taxRate: options.taxRate ?? 0 };\n}\n",
                    },
                  },
                },
                {
                  functionCall: {
                    id: "b1-6",
                    name: "write_file",
                    args: {
                      path: "src/orders.test.mjs",
                      content:
                        "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { calculateOrderTotal } from './orders.mjs';\n\ntest('computes baseline order subtotal', () => {\n  assert.equal(calculateOrderTotal([{ price: 25, qty: 2 }]).total, 50);\n});\ntest('applies SAVE10 coupon cleanly', () => {\n  const res = calculateOrderTotal([{ price: 50, qty: 2 }], { coupon: 'SAVE10' });\n  assert.equal(res.discount, 10);\n  assert.equal(res.total, 90);\n});\n",
                    },
                  },
                },
              ],
            },
            usage: { inputTokens: 280, outputTokens: 90, totalTokens: 370 },
          };
        }
        if (turn === 3) {
          return {
            content: {
              role: "model",
              parts: [
                { text: "[VERIFY] Running unit tests and marking plan/requirements verified." },
                { functionCall: { id: "b1-7", name: "run_check", args: { check: "test" } } },
                {
                  functionCall: {
                    id: "b1-8",
                    name: "update_plan",
                    args: {
                      steps: [
                        { description: "Inspect existing order module", status: "completed" },
                        { description: "Add coupon validation to src/orders.mjs", status: "completed" },
                        { description: "Add coupon unit tests and run checks", status: "completed" },
                      ],
                      requirements: [
                        {
                          id: "REQ-1",
                          requirement: "Support SAVE10 coupon discount while preserving calculateOrderTotal",
                          implementation_location: "src/orders.mjs",
                          verification_method: "run_check(test)",
                          actual_result: "2/2 tests passed",
                          status: "verified",
                        },
                      ],
                    },
                  },
                },
              ],
            },
            usage: { inputTokens: 240, outputTokens: 60, totalTokens: 300 },
          };
        }
        return {
          content: {
            role: "model",
            parts: [{ text: "Updated src/orders.mjs with SAVE10 coupon support preserving existing API; run_check(test) passed." }],
          },
          usage: { inputTokens: 160, outputTokens: 40, totalTokens: 200 },
        };
      }

      if (spec.id === "P13-B2") {
        if (turn === 1) {
          return {
            content: {
              role: "model",
              parts: [
                { text: "[PLAN] Designing server API, frontend state, UI, and integration test." },
                {
                  functionCall: {
                    id: "b2-1",
                    name: "update_plan",
                    args: {
                      architecture_summary: "Modular tasks store + REST validation handler + HTML client",
                      affected_files: ["server/tasks.mjs", "web/app.js", "web/index.html", "server/tasks.test.mjs"],
                      verification_strategy: "review_changes + run_check(test)",
                      steps: [
                        { description: "Create backend API & tests", status: "in_progress" },
                        { description: "Build frontend state & HTML view", status: "pending" },
                        { description: "Review changes and run tests", status: "pending" },
                      ],
                      requirements: [
                        { id: "REQ-1", requirement: "Server task validation handler", status: "in_progress" },
                        { id: "REQ-2", requirement: "Frontend view and state", status: "pending" },
                      ],
                    },
                  },
                },
                {
                  functionCall: {
                    id: "b2-2",
                    name: "write_file",
                    args: {
                      path: "server/tasks.mjs",
                      content: "export function createTask(title) {\n  if (!title || !title.trim()) throw new Error('Title required');\n  return { id: 't-1', title: title.trim(), status: 'open' };\n}\n",
                    },
                  },
                },
                {
                  functionCall: {
                    id: "b2-3",
                    name: "write_file",
                    args: {
                      path: "web/app.js",
                      content: "export const initialTasks = [];\n",
                    },
                  },
                },
                {
                  functionCall: {
                    id: "b2-4",
                    name: "write_file",
                    args: {
                      path: "web/index.html",
                      content: "<!doctype html><html><head><meta name='viewport' content='width=device-width,initial-scale=1'></head><body><main id='app'>Tasks</main></body></html>\n",
                    },
                  },
                },
                {
                  functionCall: {
                    id: "b2-5",
                    name: "write_file",
                    args: {
                      path: "server/tasks.test.mjs",
                      content: "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { createTask } from './tasks.mjs';\ntest('validates task title', () => {\n  assert.equal(createTask('Ship').title, 'Ship');\n  assert.throws(() => createTask(''), /Title required/);\n});\n",
                    },
                  },
                },
              ],
            },
            usage: { inputTokens: 320, outputTokens: 120, totalTokens: 440 },
          };
        }
        if (turn === 2) {
          return {
            content: {
              role: "model",
              parts: [
                { text: "[REVIEW & VERIFY] Reviewing cumulative diff, running visual QA, and running tests." },
                { functionCall: { id: "b2-6", name: "review_changes", args: {} } },
                { functionCall: { id: "b2-6b", name: "run_visual_qa", args: { path: "web/index.html" } } },
                { functionCall: { id: "b2-7", name: "run_check", args: { check: "test" } } },
                {
                  functionCall: {
                    id: "b2-8",
                    name: "update_plan",
                    args: {
                      steps: [
                        { description: "Create backend API & tests", status: "completed" },
                        { description: "Build frontend state & HTML view", status: "completed" },
                        { description: "Review changes and run tests", status: "completed" },
                      ],
                      requirements: [
                        { id: "REQ-1", requirement: "Server task validation handler", implementation_location: "server/tasks.mjs", verification_method: "run_check(test)", actual_result: "Passed", status: "verified" },
                        { id: "REQ-2", requirement: "Frontend view and state", implementation_location: "web/index.html", verification_method: "review_changes", actual_result: "Reviewed", status: "verified" },
                      ],
                    },
                  },
                },
              ],
            },
            usage: { inputTokens: 250, outputTokens: 70, totalTokens: 320 },
          };
        }
        return {
          content: { role: "model", parts: [{ text: "Built server/tasks.mjs, web/app.js, web/index.html, reviewed diffs, and verified tests passed." }] },
          usage: { inputTokens: 150, outputTokens: 40, totalTokens: 190 },
        };
      }

      if (spec.id === "P13-B3") {
        if (turn === 1) {
          return {
            content: {
              role: "model",
              parts: [
                {
                  functionCall: {
                    id: "b3-1",
                    name: "write_file",
                    args: {
                      path: "index.html",
                      content: "<!doctype html><html><head><meta name='viewport' content='width=device-width,initial-scale=1'><style>@media (max-width:768px){main{padding:12px}}</style></head><body><main><h1>Studio Portfolio</h1></main></body></html>\n",
                    },
                  },
                },
                {
                  functionCall: {
                    id: "b3-2",
                    name: "write_file",
                    args: {
                      path: "styles.css",
                      content: ":root{--bg:#0b0f17;}body{background:var(--bg);color:#f8fafc;}\n",
                    },
                  },
                },
              ],
            },
            usage: { inputTokens: 210, outputTokens: 80, totalTokens: 290 },
          };
        }
        if (turn === 2) {
          return {
            content: {
              role: "model",
              parts: [
                { functionCall: { id: "b3-3", name: "review_changes", args: {} } },
                { functionCall: { id: "b3-4", name: "run_visual_qa", args: { path: "index.html" } } },
              ],
            },
            usage: { inputTokens: 180, outputTokens: 50, totalTokens: 230 },
          };
        }
        return {
          content: { role: "model", parts: [{ text: "Built responsive studio portfolio in index.html & styles.css and verified visual QA across desktop, tablet, and mobile viewports." }] },
          usage: { inputTokens: 140, outputTokens: 40, totalTokens: 180 },
        };
      }

      if (spec.id === "P13-B4") {
        if (turn === 1) {
          return {
            content: {
              role: "model",
              parts: [
                { functionCall: { id: "b4-1", name: "read_file", args: { path: "src/currency.mjs" } } },
                { functionCall: { id: "b4-2", name: "read_file", args: { path: "src/invoice.mjs" } } },
                { functionCall: { id: "b4-3", name: "read_file", args: { path: "src/invoice.test.mjs" } } },
              ],
            },
            usage: { inputTokens: 180, outputTokens: 50, totalTokens: 230 },
          };
        }
        if (turn === 2) {
          return {
            content: {
              role: "model",
              parts: [
                {
                  functionCall: {
                    id: "b4-4",
                    name: "write_file",
                    args: {
                      path: "src/currency.mjs",
                      content: "export function toCents(dollars) { return Math.round(dollars * 100); }\n",
                    },
                  },
                },
                { functionCall: { id: "b4-5", name: "run_check", args: { check: "test" } } },
              ],
            },
            usage: { inputTokens: 180, outputTokens: 50, totalTokens: 230 },
          };
        }
        return {
          content: { role: "model", parts: [{ text: "Fixed floating-point drift in src/currency.mjs using Math.round and verified src/invoice.test.mjs passes." }] },
          usage: { inputTokens: 140, outputTokens: 35, totalTokens: 175 },
        };
      }

      if (spec.id === "P13-B5") {
        if (turn === 1) {
          return {
            content: {
              role: "model",
              parts: [
                { functionCall: { id: "b5-1a", name: "read_file", args: { path: "app.html" } } },
                { functionCall: { id: "b5-1b", name: "read_file", args: { path: "styles.css" } } },
              ],
            },
            usage: { inputTokens: 160, outputTokens: 40, totalTokens: 200 },
          };
        }
        if (turn === 2) {
          return {
            content: {
              role: "model",
              parts: [
                {
                  functionCall: {
                    id: "b5-2",
                    name: "write_file",
                    args: {
                      path: "app.html",
                      content: "<!doctype html><html><head><meta name='viewport' content='width=device-width,initial-scale=1'><link rel='stylesheet' href='./styles.css'></head><body><main class='grid'><h1>Analytics</h1></main></body></html>\n",
                    },
                  },
                },
                {
                  functionCall: {
                    id: "b5-3",
                    name: "write_file",
                    args: {
                      path: "styles.css",
                      content: ".grid{display:grid;grid-template-columns:repeat(3,1fr);}@media (max-width:768px){.grid{grid-template-columns:1fr;}}\n",
                    },
                  },
                },
              ],
            },
            usage: { inputTokens: 210, outputTokens: 70, totalTokens: 280 },
          };
        }
        if (turn === 3) {
          return {
            content: {
              role: "model",
              parts: [
                { functionCall: { id: "b5-4", name: "review_changes", args: {} } },
                { functionCall: { id: "b5-5", name: "run_visual_qa", args: { path: "app.html" } } },
                { functionCall: { id: "b5-6", name: "run_functional_qa", args: { scope: "full_app", repair_mode: "diagnose_only", target: "app.html" } } },
              ],
            },
            usage: { inputTokens: 220, outputTokens: 60, totalTokens: 280 },
          };
        }
        return {
          content: { role: "model", parts: [{ text: "Redesigned app.html and styles.css with responsive layout, reviewed diffs, and passed visual + functional QA." }] },
          usage: { inputTokens: 150, outputTokens: 40, totalTokens: 190 },
        };
      }

      // P13-B6
      if (turn === 1) {
        return {
          content: {
            role: "model",
            parts: [
              {
                functionCall: {
                  id: "b6-1",
                  name: "write_file",
                  args: {
                    path: "src/ledger-store.mjs",
                    content:
                      "export class LedgerStore {\n  constructor() { this.rows = []; }\n  transaction(fn) {\n    const snapshot = structuredClone(this.rows);\n    try { return fn(this.rows); } catch (err) { this.rows = snapshot; /* rollback */ throw err; }\n  }\n}\n",
                  },
                },
              },
              {
                functionCall: {
                  id: "b6-2",
                  name: "write_file",
                  args: {
                    path: "src/ledger-store.test.mjs",
                    content:
                      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { LedgerStore } from './ledger-store.mjs';\ntest('rolls back failed transaction atomically', () => {\n  const s = new LedgerStore();\n  s.transaction((r) => r.push({ id: 1 }));\n  assert.throws(() => s.transaction((r) => { r.push({ id: 2 }); throw new Error('abort'); }));\n  assert.equal(s.rows.length, 1);\n});\n",
                  },
                },
              },
            ],
          },
          usage: { inputTokens: 220, outputTokens: 80, totalTokens: 300 },
        };
      }
      if (turn === 2) {
        return {
          content: {
            role: "model",
            parts: [
              { functionCall: { id: "b6-3", name: "review_changes", args: {} } },
              { functionCall: { id: "b6-4", name: "run_check", args: { check: "test" } } },
            ],
          },
          usage: { inputTokens: 180, outputTokens: 50, totalTokens: 230 },
        };
      }
      return {
        content: { role: "model", parts: [{ text: "Implemented src/ledger-store.mjs with atomic rollback and verified tests passed." }] },
        usage: { inputTokens: 140, outputTokens: 35, totalTokens: 175 },
      };
    },
  };
}

function createFixtureVisualQaRunner(): NonNullable<ErenLoopConfig["runVisualQaRunner"]> {
  return async ({ viewports }) => ({
    ok: true,
    available: true,
    captures: viewports.map((vp) => {
      const cssWidth = vp === "desktop" ? 1440 : vp === "tablet" ? 768 : 390;
      const cssHeight = vp === "desktop" ? 900 : vp === "tablet" ? 1024 : 844;
      const tinyPngBase64 =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=";
      return {
        viewport: vp,
        label: vp === "desktop" ? "Desktop" : vp === "tablet" ? "Tablet" : "Mobile",
        cssWidth,
        cssHeight,
        width: cssWidth,
        height: cssHeight,
        mimeType: "image/png" as const,
        byteLength: 68,
        dataBase64: tinyPngBase64,
        horizontalOverflow: false,
        scrollWidth: cssWidth,
        innerWidth: cssWidth,
        consoleErrors: [],
        pageErrors: [],
        failedRequests: [],
        metrics: {
          mainCount: 1,
          navCount: 1,
          headerCount: 1,
          footerCount: 1,
          h1Count: 1,
          headingOrderSkips: 0,
          unlabeledButtons: 0,
          unlabeledLinks: 0,
          unlabeledInputs: 0,
          missingFocusVisibleTargets: 0,
          smallMobileTapTargets: 0,
          totalImages: 0,
          brokenImages: 0,
          missingAltImages: 0,
          emptySections: 0,
          clippedElements: 0,
          overlappingPairs: 0,
          lowContrastCount: 0,
          lowContrastSamples: [],
          hasReducedMotionRule: true,
          hasAnimations: false,
          loadedFonts: ["Inter"],
          bodyFontSizePx: 16,
          h1FontSizePx: 36,
          interactiveControlsCount: 4,
        },
      };
    }),
  });
}

function createFixtureFunctionalQaRunner(): NonNullable<ErenLoopConfig["runFunctionalQaRunner"]> {
  return async ({ url }) => ({
    ok: true,
    available: true,
    scenarioResults: (["desktop", "tablet", "mobile"] as const).map((vp) => ({
      id: `wf-1--${vp}`,
      suite: "workflows",
      title: `Primary render & layout (${vp})`,
      viewport: vp,
      ok: true,
      durationMs: 25,
      routeUrl: url,
      finalUrl: url,
      httpStatus: 200,
      stepResults: [],
      consoleErrors: [],
      pageErrors: [],
      failedRequests: [],
      networkEvents: [],
      domSummary: {
        title: "Analytics",
        bodyTextLength: 120,
        bodyTextSnapshot: "Analytics",
        interactiveCount: 4,
        formCount: 0,
        brokenImages: 0,
        horizontalOverflow: false,
        scrollWidth: vp === "desktop" ? 1440 : vp === "tablet" ? 768 : 390,
        innerWidth: vp === "desktop" ? 1440 : vp === "tablet" ? 768 : 390,
      },
    })),
    apiResults: [],
    dbResults: [],
  });
}

export async function runPhase13QualityBenchmarkSuite(options?: {
  mode?: "fixture" | "live";
  model?: string;
  taskIds?: string[];
}): Promise<Phase13BenchmarkSuiteReport> {
  const liveGeminiConfigured = hasConfiguredLiveGeminiKey();
  const useLive = options?.mode === "live" && liveGeminiConfigured;
  const verificationBasis: Phase13BenchmarkVerificationBasis = useLive ? "REAL" : "FIXTURE";

  const selectedSpecs = options?.taskIds?.length
    ? PHASE13_BENCHMARK_TASKS.filter((t) => options.taskIds!.includes(t.id))
    : PHASE13_BENCHMARK_TASKS;

  const ownerId = `p13-bench-${randomUUID().slice(0, 8)}`;
  const results: Phase13BenchmarkTaskResult[] = [];
  const createdRoots: string[] = [];

  try {
    for (const spec of selectedSpecs) {
      const projectId = `p13-${spec.id.toLowerCase()}-${randomUUID().slice(0, 6)}`;
      const rootDir = await ensureWorkspace(ownerId, projectId);
      createdRoots.push(rootDir);

      for (const [relPath, fileContent] of Object.entries(spec.initialFiles)) {
        await writeWorkspaceFile(ownerId, projectId, relPath, fileContent);
      }

      const startedAt = Date.now();
      const { completionPromise } = await startErenSession({
        ownerId,
        projectId,
        task: spec.prompt,
        model: options?.model ?? "gemini-3.5-flash-lite",
        skipRateLimit: true,
        modelClient: useLive ? undefined : createPhase13FixtureModelClient(spec),
        config: {
          disableAutoMemory: true,
          ...(useLive
            ? {}
            : {
                runVisualQaRunner: createFixtureVisualQaRunner(),
                runFunctionalQaRunner: createFixtureFunctionalQaRunner(),
              }),
        },
      });
      const session = await completionPromise;
      const elapsedMs = Date.now() - startedAt;

      const check = await spec.verify({ ownerId, projectId, rootDir, session });
      const verdict: "PASS" | "PARTIAL" | "FAIL" = check.passed
        ? "PASS"
        : check.partial
          ? "PARTIAL"
          : "FAIL";
      const reqs = session.requirementTraceability ?? session.plan?.requirements ?? [];
      const reqDone = reqs.filter((r) => r.status === "verified" || r.status === "implemented").length;

      results.push({
        id: spec.id,
        category: spec.category,
        title: spec.title,
        verificationBasis,
        sessionStatus: session.status,
        effortTier: session.taskEffort?.tier ?? "unknown",
        passed: check.passed,
        verdict,
        summary: check.summary,
        elapsedMs,
        turns: session.usage.turns,
        toolCalls: session.usage.toolCallCount ?? session.toolCallCount ?? 0,
        totalTokens: session.usage.totalTokens,
        estimatedCostUsd: Number((session.usage.estimatedCostUsd ?? session.estimatedCostUsd ?? 0).toFixed(6)),
        requirementsTotal: reqs.length,
        requirementsCompleted: reqDone,
        reviewChangesCount: session.reviewChangesCount ?? 0,
        verificationPassed: Boolean(session.verificationGate?.finalVerificationPassed),
        qualityGatePassed: Boolean(session.qualityGateState?.passed),
      });
    }
  } finally {
    await Promise.all(
      createdRoots.map((dir) => fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)),
    );
  }

  const totalTasks = results.length;
  const passCount = results.filter((r) => r.verdict === "PASS").length;
  const partialCount = results.filter((r) => r.verdict === "PARTIAL").length;
  const failCount = results.filter((r) => r.verdict === "FAIL").length;
  const reqTotal = results.reduce((s, r) => s + r.requirementsTotal, 0);
  const reqDone = results.reduce((s, r) => s + r.requirementsCompleted, 0);

  return {
    suite: "eren-phase13-quality-benchmark",
    verificationBasis,
    liveGeminiConfigured,
    disclaimer:
      verificationBasis === "FIXTURE"
        ? "FIXTURE run using controlled deterministic model/QA doubles; validates harness, lifecycle gates, and metrics only (never upgraded to REAL or claimed as parity)."
        : "REAL live model run executed against configured workspace.",
    totals: {
      totalTasks,
      passCount,
      partialCount,
      failCount,
      firstPassSuccessRate: totalTasks > 0 ? Number(((passCount / totalTasks) * 100).toFixed(1)) : 0,
      requirementCompletenessRate: reqTotal > 0 ? Number(((reqDone / reqTotal) * 100).toFixed(1)) : 100,
      totalTurns: results.reduce((s, r) => s + r.turns, 0),
      totalToolCalls: results.reduce((s, r) => s + r.toolCalls, 0),
      totalTokens: results.reduce((s, r) => s + r.totalTokens, 0),
      totalCostUsd: Number(results.reduce((s, r) => s + r.estimatedCostUsd, 0).toFixed(6)),
      totalElapsedMs: results.reduce((s, r) => s + r.elapsedMs, 0),
    },
    results,
  };
}
