import { execFileSync, execSync } from "node:child_process";
import { delimiter, resolve } from "node:path";
import { existsSync, rmSync } from "node:fs";

rmSync("test-dist", { recursive: true, force: true });

const esbuildCandidates = [
  resolve("node_modules/.bin/esbuild"),
  resolve("../../node_modules/.bin/esbuild"),
];
const localEsbuild = esbuildCandidates.find((candidate) => existsSync(candidate));

const builds = [
  ["src/independent-agent/tools.ts", "independent-agent-tools.mjs", "esm"],
  ["src/independent-agent/runtime-core.ts", "independent-agent-runtime-core.mjs", "esm"],
  ["src/ai/agent-continuation.ts", "agent-continuation.mjs", "esm"],
  ["src/ai/antigravity-provider.ts", "antigravity-provider.mjs", "esm"],
  ["src/ai/antigravity-proposal-draft.ts", "antigravity-proposal-draft.mjs", "esm"],
  ["src/ai/coding-intent.ts", "coding-intent.mjs", "esm"],
  ["src/workspace/local-workspace.ts", "local-workspace.mjs", "esm"],
  ["src/workspace/local-proposal.ts", "local-proposal.cjs", "cjs"],
  ["src/ruflo/ruflo-planner.ts", "ruflo-planner.mjs", "esm"],
  ["src/ruflo/ruflo-proposal.ts", "ruflo-proposal.cjs", "cjs"],
  ["src/ai/evidence-verifier.ts", "evidence-verifier.mjs", "esm"],
  ["src/ai/validation-runtime.ts", "validation-runtime.mjs", "esm"],
  ["src/ai/approval-gate.ts", "approval-gate.mjs", "esm"],
  ["src/repository/github-response.ts", "github-response.mjs", "esm"],
  ["src/repository/path-matching.ts", "path-matching.mjs", "esm"],
  ["src/lib/github-crypto.ts", "github-crypto.mjs", "esm"],
  ["src/repository/git-security.ts", "git-security.mjs", "esm"],
  ["src/repository/github-write-policy.ts", "github-write-policy.mjs", "esm"],
  ["src/ai/gemini-provider.ts", "gemini-provider.mjs", "esm"],
  ["src/ai/gemini-key-manager.ts", "gemini-key-manager.mjs", "esm"],
  ["src/ai/openai-compatible-gateway-provider.ts", "openai-compatible-gateway-provider.mjs", "esm"],
  ["src/ai/provider-manager.ts", "provider-manager.mjs", "esm"],
  ["src/ai/model-registry.ts", "model-registry.mjs", "esm"],
  ["src/repository/context-manager.ts", "context-manager.mjs", "esm"],
  ["src/ai/context-budget.ts", "context-budget.mjs", "esm"],
  ["src/ruflo/memory-policy.ts", "ruflo-memory-policy.mjs", "esm"],
  ["src/ruflo/memory-causality.ts", "ruflo-memory-causality.mjs", "esm"],
  ["src/ruflo/memory-retrieval.ts", "ruflo-memory-retrieval.mjs", "esm"],
  ["src/ruflo/memory-learning.ts", "ruflo-memory-learning.mjs", "esm"],
  ["src/ruflo/embedding-provider.ts", "ruflo-embedding-provider.mjs", "esm"],
  ["src/ruflo/ruflo-runtime.ts", "ruflo-runtime.cjs", "cjs"],
  ["src/ruflo/ruflo-workflow.ts", "ruflo-workflow.cjs", "cjs"],
  ["src/ruflo/ruflo-quality.ts", "ruflo-quality.cjs", "cjs"],
  ["src/ruflo/ruflo-jobs.ts", "ruflo-jobs.mjs", "esm"],
  ["src/ruflo/ruflo-dag.ts", "ruflo-dag.mjs", "esm"],
  ["src/ruflo/ruflo-cost-tracker.ts", "ruflo-cost-tracker.mjs", "esm"],
  ["src/ruflo/ruflo-provider-router.ts", "ruflo-provider-router.mjs", "esm"],
  ["src/ruflo/ruflo-control-center.ts", "ruflo-control-center.mjs", "esm"],
  ["src/ruflo/ruflo-live-events.ts", "ruflo-live-events.mjs", "esm"],
  ["src/ruflo/ruflo-specialized-agents.ts", "ruflo-specialized-agents.mjs", "esm"],
  ["test/ruflo-swarm-entry.mjs", "ruflo-swarm.mjs", "esm"],
  ["test/ruflo-proposal-apply-entry.mjs", "ruflo-proposal-apply.cjs", "cjs"],
  ["test/ruflo-memory.test.mjs", "ruflo-memory.cjs", "cjs"],
  ["src/library/library-service.ts", "library-service.mjs", "esm"],
  ["src/eren/index.ts", "eren.mjs", "esm"],
  ["src/routes/memory.ts", "memory-routes.mjs", "esm"],
  ["src/keys/index.ts", "key-vault.mjs", "esm"],
  ["src/ai/groq-provider.ts", "groq-provider.mjs", "esm"],
  ["src/ai/nvidia-provider.ts", "nvidia-provider.mjs", "esm"],
  ["src/ai/openai-provider.ts", "openai-provider.mjs", "esm"],
  ["src/ai/anthropic-provider.ts", "anthropic-provider.mjs", "esm"],
  ["src/ai/provider-resilience.ts", "provider-resilience.mjs", "esm"],
  ["src/ai/tool-calling-compatibility.ts", "tool-calling-compatibility.mjs", "esm"],
  ["src/ai/model-health-service.ts", "model-health-service.mjs", "esm"],
  ["src/lib/redact-secrets.ts", "redact-secrets.mjs", "esm"],
  ["src/lib/logger.ts", "logger.mjs", "esm"],
  ["src/ruflo/phase13-governance.ts", "phase13-governance.mjs", "esm"],
  ["src/mobile-autonomy/index.ts", "mobile-autonomy.mjs", "esm"],
  ["src/routes/mobile-autonomy.ts", "mobile-autonomy-routes.mjs", "esm"],
  ["src/eren/browser/index.ts", "cloud-browser.mjs", "esm"],
  ["src/routes/cloud-browser.ts", "cloud-browser-routes.mjs", "esm"],
  ["../../lib/db/src/index.ts", "db.mjs", "esm"],
  ["src/lib/auth.ts", "auth-lib.mjs", "esm"],
  ["src/eren/model-router.ts", "model-router.mjs", "esm"],
  ["../cosmic-agent/src/components/live-screen-overlay.tsx", "live-screen-overlay.mjs", "esm"],
  ["src/app.ts", "app.mjs", "esm"],
];

for (const [entry, output, format] of builds) {
  const esbuildArgs = [entry, "--bundle", "--platform=node", `--format=${format}`, `--outfile=test-dist/${output}`];
  if (entry.includes("live-screen-overlay.tsx")) {
    esbuildArgs.push("--jsx=automatic", "--external:react", "--external:react-dom");
  }
  if (entry.includes("independent-agent/runtime-core")) esbuildArgs.push("--packages=external");
  if ((format === "cjs" && (entry.includes("ruflo-runtime") || entry.includes("ruflo-workflow") || entry.includes("ruflo-proposal") || entry.includes("proposal-apply") || entry.includes("local-proposal"))) || entry.includes("gemini-provider") || entry.includes("gemini-key-manager") || entry.includes("groq-provider") || entry.includes("nvidia-provider") || entry.includes("openai-provider") || entry.includes("anthropic-provider") || entry.includes("provider-resilience") || entry.includes("tool-calling-compatibility") || entry.includes("model-health-service") || entry.includes("antigravity-provider") || entry.includes("gateway-provider") || entry.includes("provider-manager") || entry.includes("ruflo-provider-router") || entry.includes("src/eren/") || entry.includes("src/routes/memory") || entry.includes("src/keys/") || entry.includes("src/lib/logger") || entry.includes("src/lib/auth") || entry.includes("phase13-governance") || entry.includes("mobile-autonomy") || entry.includes("cloud-browser") || entry.includes("src/app.ts") || entry.includes("lib/db/src/index.ts")) {
    esbuildArgs.push("--external:pino", "--external:pino-pretty");
    if (entry.includes("local-proposal") || entry.includes("ruflo-proposal") || entry.includes("src/eren/") || entry.includes("src/routes/memory") || entry.includes("src/keys/") || entry.includes("src/lib/auth") || entry.includes("gemini-provider") || entry.includes("groq-provider") || entry.includes("nvidia-provider") || entry.includes("openai-provider") || entry.includes("anthropic-provider") || entry.includes("provider-resilience") || entry.includes("tool-calling-compatibility") || entry.includes("model-health-service") || entry.includes("antigravity-provider") || entry.includes("provider-manager") || entry.includes("ruflo-provider-router") || entry.includes("phase13-governance") || entry.includes("mobile-autonomy") || entry.includes("cloud-browser") || entry.includes("src/app.ts") || entry.includes("lib/db/src/index.ts")) {
      esbuildArgs.push("--external:pg", "--external:pg-native", "--external:express", "--external:cookie-parser", "--external:bcryptjs");
    }
    if (entry.includes("src/eren/") || entry.includes("src/routes/memory") || entry.includes("mobile-autonomy") || entry.includes("cloud-browser") || entry.includes("src/app.ts")) esbuildArgs.push("--external:playwright-core", "--external:ws", "--external:typescript");
    if (entry.includes("src/app.ts")) {
      esbuildArgs.push(
        "--external:bcryptjs",
        "--external:pino-http",
        "--external:cors",
        "--external:cookie-parser",
        "--external:typescript",
        "--banner:js=import { createRequire as __bannerCrReq } from 'node:module'; import __bannerPath from 'node:path'; import __bannerUrl from 'node:url'; globalThis.require = __bannerCrReq(import.meta.url); globalThis.__filename = __bannerUrl.fileURLToPath(import.meta.url); globalThis.__dirname = __bannerPath.dirname(globalThis.__filename);",
      );
    }
  } else if (entry.includes("library-service")) {
    esbuildArgs.push("--external:pg", "--external:pg-native");
  }
  if (localEsbuild) {
    execFileSync(localEsbuild, esbuildArgs, { stdio: "inherit" });
  } else {
    execFileSync("npx", ["esbuild", ...esbuildArgs], { stdio: "inherit" });
  }
}

const nodePath = [process.env.NODE_PATH, resolve("../../lib/db/node_modules")].filter(Boolean).join(delimiter);
execSync("node --test test/*.test.mjs", {
  stdio: "inherit",
  shell: true,
  env: { ...process.env, NODE_PATH: nodePath },
});