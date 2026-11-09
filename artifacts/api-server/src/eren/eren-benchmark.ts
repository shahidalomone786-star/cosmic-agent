import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import {
  ensureWorkspace,
  readWorkspaceFile,
  writeWorkspaceFile,
} from "../workspace/local-workspace";
import { geminiKeyManager, GeminiKeyManager } from "../ai/gemini-key-manager";
import { startErenSession } from "./eren-service";
import {
  EREN_BENCHMARK_MODELS,
  type ErenModelClient,
} from "./eren-types";

export type ErenBenchmarkModelId = (typeof EREN_BENCHMARK_MODELS)[number];

export interface ErenBenchmarkTaskResult {
  taskId: string;
  taskTitle: string;
  model: ErenBenchmarkModelId;
  passed: boolean;
  status: string;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  narrationLog: string[];
  changedFiles: string[];
  error?: string;
}

export interface ErenModelSummary {
  model: ErenBenchmarkModelId;
  tasksPassed: number;
  totalTasks: number;
  allPassed: boolean;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  results: ErenBenchmarkTaskResult[];
}

export interface ErenMiniBenchmarkReport {
  liveGeminiConfigured: boolean;
  liveVerified: boolean;
  selectedModel: ErenBenchmarkModelId;
  selectionReason: string;
  models: Record<ErenBenchmarkModelId, ErenModelSummary>;
}

const MODEL_PRICING_PER_MILLION_USD: Record<
  ErenBenchmarkModelId,
  { input: number; output: number }
> = {
  "gemini-3.5-flash-lite": { input: 0.075, output: 0.30 },
  "gemini-3.5-flash": { input: 0.15, output: 0.60 },
};

function estimateCostUsd(
  model: ErenBenchmarkModelId,
  inputTokens: number,
  outputTokens: number,
): number {
  const pricing =
    MODEL_PRICING_PER_MILLION_USD[model] ||
    MODEL_PRICING_PER_MILLION_USD["gemini-3.5-flash-lite"];
  const cost =
    (inputTokens / 1_000_000) * pricing.input +
    (outputTokens / 1_000_000) * pricing.output;
  return Number(cost.toFixed(8));
}

export interface MiniBenchmarkTaskSpec {
  id: string;
  title: string;
  task: string;
  initialFiles: Record<string, string>;
  verify: (ownerId: string, projectId: string) => Promise<boolean>;
}

export const EREN_MINI_BENCHMARK_TASKS: MiniBenchmarkTaskSpec[] = [
  {
    id: "task-1-fix-math-bug",
    title: "Fix off-by-one bug in sumRange and verify via test",
    task: "Fix the bug in src/math.js where sumRange(1, 3) returns 3 instead of 6 (it stops before end instead of including end), then run_check with check='test' to verify.",
    initialFiles: {
      "package.json": JSON.stringify(
        {
          name: "eren-bench-task-1",
          version: "1.0.0",
          type: "module",
          scripts: {
            test: "node --test test/math.test.js",
          },
        },
        null,
        2,
      ),
      "src/math.js": [
        "export function sumRange(start, end) {",
        "  let total = 0;",
        "  for (let i = start; i < end; i += 1) {",
        "    total += i;",
        "  }",
        "  return total;",
        "}",
        "",
      ].join("\n"),
      "test/math.test.js": [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { sumRange } from '../src/math.js';",
        "test('sumRange includes both bounds', () => {",
        "  assert.equal(sumRange(1, 3), 6);",
        "  assert.equal(sumRange(4, 4), 4);",
        "});",
        "",
      ].join("\n"),
    },
    verify: async (ownerId, projectId) => {
      const file = await readWorkspaceFile(ownerId, projectId, "src/math.js");
      return Boolean(file.content && file.content.includes("i <= end"));
    },
  },
  {
    id: "task-2-create-slugify-helper",
    title: "Create slugify utility and pass unit test",
    task: "Create src/slugify.js exporting slugify(input) that lowercases, trims, and replaces non-alphanumeric runs with single hyphens (stripping leading/trailing hyphens), then run_check with check='test'.",
    initialFiles: {
      "package.json": JSON.stringify(
        {
          name: "eren-bench-task-2",
          version: "1.0.0",
          type: "module",
          scripts: {
            test: "node --test test/slugify.test.js",
          },
        },
        null,
        2,
      ),
      "test/slugify.test.js": [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { slugify } from '../src/slugify.js';",
        "test('slugify formats strings cleanly', () => {",
        "  assert.equal(slugify('  Hello, Cosmic World! '), 'hello-cosmic-world');",
        "});",
        "",
      ].join("\n"),
    },
    verify: async (ownerId, projectId) => {
      try {
        const file = await readWorkspaceFile(ownerId, projectId, "src/slugify.js");
        return Boolean(file.content && file.content.includes("export function slugify"));
      } catch {
        return false;
      }
    },
  },
  {
    id: "task-3-search-and-rename-constant",
    title: "Search for legacy timeout constant, update value, and run test",
    task: "Use search_files to find DEFAULT_RETRY_MS, update it from 100 to 250 in src/config.js, and verify with run_check check='test'.",
    initialFiles: {
      "package.json": JSON.stringify(
        {
          name: "eren-bench-task-3",
          version: "1.0.0",
          type: "module",
          scripts: {
            test: "node --test test/config.test.js",
          },
        },
        null,
        2,
      ),
      "src/config.js": [
        "export const DEFAULT_RETRY_MS = 100;",
        "export const MAX_RETRIES = 3;",
        "",
      ].join("\n"),
      "test/config.test.js": [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { DEFAULT_RETRY_MS } from '../src/config.js';",
        "test('DEFAULT_RETRY_MS is 250', () => {",
        "  assert.equal(DEFAULT_RETRY_MS, 250);",
        "});",
        "",
      ].join("\n"),
    },
    verify: async (ownerId, projectId) => {
      const file = await readWorkspaceFile(ownerId, projectId, "src/config.js");
      return Boolean(file.content && file.content.includes("DEFAULT_RETRY_MS = 250"));
    },
  },
];

export function hasConfiguredLiveGeminiKey(): boolean {
  if (geminiKeyManager.getStatus().configured > 0) return true;
  if (GeminiKeyManager.readConfiguredSecrets().length > 0) return true;
  const single = process.env.GEMINI_API_KEY?.trim();
  return Boolean(single && single !== "MY_GEMINI_API_KEY");
}

export async function runErenMiniBenchmark(options?: {
  clientFactory?: (
    model: ErenBenchmarkModelId,
    task: MiniBenchmarkTaskSpec,
  ) => ErenModelClient;
  models?: readonly ErenBenchmarkModelId[];
}): Promise<ErenMiniBenchmarkReport> {
  const models = options?.models ?? EREN_BENCHMARK_MODELS;
  const liveGeminiConfigured = hasConfiguredLiveGeminiKey();
  const liveVerified = liveGeminiConfigured && !options?.clientFactory;

  const modelSummaries = {} as Record<ErenBenchmarkModelId, ErenModelSummary>;

  for (const model of models) {
    const results: ErenBenchmarkTaskResult[] = [];
    for (const task of EREN_MINI_BENCHMARK_TASKS) {
      const ownerId = `eren-bench-${randomUUID().slice(0, 8)}`;
      const projectId = `bench-${task.id}-${randomUUID().slice(0, 6)}`;
      const rootDir = await ensureWorkspace(ownerId, projectId);
      for (const [relPath, content] of Object.entries(task.initialFiles)) {
        await writeWorkspaceFile(ownerId, projectId, relPath, content);
      }

      try {
        const modelClient = options?.clientFactory
          ? options.clientFactory(model, task)
          : undefined;
        const { completionPromise } = await startErenSession({
          ownerId,
          projectId,
          task: task.task,
          model,
          modelClient,
          skipRateLimit: true,
        });
        const finished = await completionPromise;
        const fileVerified = await task.verify(ownerId, projectId);
        const passed = finished.status === "completed" && fileVerified;
        results.push({
          taskId: task.id,
          taskTitle: task.title,
          model,
          passed,
          status: finished.status,
          turns: finished.turn,
          inputTokens: finished.usage.inputTokens,
          outputTokens: finished.usage.outputTokens,
          totalTokens: finished.usage.totalTokens,
          estimatedCostUsd: estimateCostUsd(
            model,
            finished.usage.inputTokens,
            finished.usage.outputTokens,
          ),
          narrationLog: finished.narrationLog.map((n) => n.text),
          changedFiles: finished.changedFiles.map((c) => c.path),
          ...(finished.error ? { error: finished.error } : {}),
        });
      } finally {
        await fs.rm(rootDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }

    const tasksPassed = results.filter((r) => r.passed).length;
    const totalInputTokens = results.reduce((acc, r) => acc + r.inputTokens, 0);
    const totalOutputTokens = results.reduce((acc, r) => acc + r.outputTokens, 0);
    const totalTokens = results.reduce((acc, r) => acc + r.totalTokens, 0);
    const estimatedCostUsd = Number(
      results.reduce((acc, r) => acc + r.estimatedCostUsd, 0).toFixed(8),
    );

    modelSummaries[model] = {
      model,
      tasksPassed,
      totalTasks: results.length,
      allPassed: tasksPassed === results.length,
      totalInputTokens,
      totalOutputTokens,
      totalTokens,
      estimatedCostUsd,
      results,
    };
  }

  // Pick the cheapest model that passes all 3 tasks
  const passingModels = models
    .map((m) => modelSummaries[m])
    .filter((s) => s && s.allPassed)
    .sort((a, b) => a.estimatedCostUsd - b.estimatedCostUsd);

  const selectedModel: ErenBenchmarkModelId =
    passingModels[0]?.model ?? "gemini-3.5-flash-lite";
  const selectionReason = passingModels[0]
    ? `Selected ${selectedModel} as the cheapest model passing all ${passingModels[0].totalTasks}/${passingModels[0].totalTasks} tasks (est. $${passingModels[0].estimatedCostUsd}).`
    : `Defaulted to ${selectedModel} (live Gemini configured: ${liveGeminiConfigured}).`;

  return {
    liveGeminiConfigured,
    liveVerified,
    selectedModel,
    selectionReason,
    models: modelSummaries,
  };
}
