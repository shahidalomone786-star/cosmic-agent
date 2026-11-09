import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

const build = (entry, output, extra = []) => execFileSync("pnpm", [
  "exec",
  "esbuild",
  entry,
  "--bundle",
  "--platform=node",
  "--format=cjs",
  "--external:pino",
  "--external:pino-pretty",
  ...extra,
  `--outfile=${output}`,
], { cwd: process.cwd(), stdio: "ignore" });

build("src/ai/provider-manager.ts", "test-dist/ruflo-live-provider.cjs");
build("src/ruflo/ruflo-runtime.ts", "test-dist/ruflo-live-runtime.cjs");
build("src/ruflo/ruflo-planner.ts", "test-dist/ruflo-live-planner.cjs");
build("src/ruflo/ruflo-workflow.ts", "test-dist/ruflo-live-workflow.cjs");
build("src/ruflo/ruflo-quality.ts", "test-dist/ruflo-live-quality.cjs");
build("test/ruflo-quality-live-apply-entry.mjs", "test-dist/ruflo-live-apply.cjs");

const providerModule = await import("../test-dist/ruflo-live-provider.cjs");
const runtimeModule = await import("../test-dist/ruflo-live-runtime.cjs");
const plannerModule = await import("../test-dist/ruflo-live-planner.cjs");
const workflowModule = await import("../test-dist/ruflo-live-workflow.cjs");
const qualityModule = await import("../test-dist/ruflo-live-quality.cjs");
const applyModule = await import("../test-dist/ruflo-live-apply.cjs");
const providerManager = providerModule.providerManager ?? providerModule.default?.providerManager;
const { DEFAULT_RUFLO_LIMITS, runRufloSession } = runtimeModule;
const { ModelRufloPlanner } = plannerModule;
const {
  MAX_RUFLO_DRAFT_REFINEMENTS,
  runRufloPreparationAgents,
  runRufloPreApproval,
} = workflowModule;
const { buildRufloImplementationInstructions, reviewRufloDraft } = qualityModule;
const { approveProposal, executeProposal, isProposalPreviewable, markProposalValidated, registerProposal, rejectAppliedProposal } = applyModule;

const provider = providerManager?.getProvider("gemini");
if (!provider?.healthCheck().available) {
  throw new Error("Live Ruflo quality smoke requires an available configured Gemini provider.");
}
const model = provider.getModels().find((item) => item.enabled && item.id === "gemini-3.8-flash")?.id
  ?? provider.getModels().find((item) => item.enabled && item.recommended)?.id
  ?? provider.getModels().find((item) => item.enabled)?.id;
if (!model) throw new Error("Live Ruflo quality smoke found no enabled Gemini model.");

const providerCalls = [];
const liveProvider = {
  id: provider.id,
  getModels: () => provider.getModels(),
  healthCheck: () => provider.healthCheck(),
  chat: async (request) => {
    const startedAt = Date.now();
    try {
      const response = await provider.chat({ ...request, providerAttemptLimit: 1 });
      providerCalls.push({
        role: request.role ?? "unspecified",
        durationMs: Date.now() - startedAt,
        status: "pass",
        outputTokens: response.usage?.outputTokens,
        termination: response.termination,
      });
      return response;
    } catch (error) {
      providerCalls.push({ role: request.role ?? "unspecified", durationMs: Date.now() - startedAt, status: "fail" });
      throw error;
    }
  },
  stream: (request, onToken) => provider.stream({ ...request, providerAttemptLimit: 1 }, onToken),
};

const task = [
  "Implement an accessible contact form in src/App.tsx.",
  "It must require a name, validate a real email address, and require a message of at least 10 characters.",
  "Show field-specific validation feedback, announce errors accessibly, and show a success state after valid submission.",
  "Keep it client-side; do not invent a network endpoint or add dependencies.",
].join(" ");
const originalCode = [
  "export default function App() {",
  "  return <main><h1>Contact us</h1><p>We’ll be in touch.</p></main>;",
  "}",
  "",
].join("\n");
const fixtureRepository = {
  id: "ruflo-live-fixture",
  owner: "local",
  name: "ruflo-quality-smoke",
  branch: "main",
  defaultBranch: "main",
  webUrl: "https://example.invalid/ruflo-quality-smoke",
};
const planningStartedAt = Date.now();
const session = await runRufloSession({
  sessionId: `live-quality-${randomUUID()}`,
  task,
  model,
  provider: liveProvider,
  repository: fixtureRepository,
  planner: new ModelRufloPlanner(),
  tools: {
    execute: async (request) => {
      if (request.name === "inspect_repository") {
        return {
          name: request.name,
          summary: "Inspected the isolated contact-form fixture.",
          data: { context: `PROJECT STRUCTURE\nFILE src/App.tsx\n${originalCode}` },
          files: ["src/App.tsx"],
        };
      }
      if (request.name === "read_file") {
        return {
          name: request.name,
          summary: "Read the planned existing source file.",
          data: { path: request.input.path, content: originalCode },
          files: [request.input.path],
        };
      }
      throw new Error(`Unexpected tool during the isolated smoke: ${request.name}`);
    },
  },
  limits: { maxRuntimeMs: 180_000 },
});
const planningMs = Date.now() - planningStartedAt;
assert.equal(session.status, "proposal_ready", `Planning ended as ${session.status}: ${session.error?.message ?? "no error detail"}`);
assert.ok(session.plan.acceptanceCriteria?.length, "Live plan must include acceptance criteria.");
assert.ok(session.plan.affectedFiles?.some((file) => file.path === "src/App.tsx" && file.operation === "edit"));
assert.ok(session.observations.some((observation) =>
  observation.tool === "read_file" &&
  observation.status === "completed" &&
  observation.result?.path === "src/App.tsx",
), "The existing planned source file must have a successful read observation.");

function parseJson(content) {
  const stripped = content.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const start = stripped.indexOf("{");
  const end = stripped.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("Live provider response did not contain JSON.");
  return JSON.parse(stripped.slice(start, end + 1));
}

function makeProposal(code, summary, validationPlan = ["Run a TypeScript/JSX syntax check and exercise invalid and valid submissions."]) {
  const originalLines = originalCode.trimEnd().split("\n");
  const proposedLines = code.trimEnd().split("\n");
  return {
    proposalId: randomUUID(),
    status: "proposal",
    summary,
    explanation: summary,
    risk: "LOW",
    affectedFiles: ["src/App.tsx"],
    addedLines: proposedLines.length,
    removedLines: originalLines.length,
    plan: session.plan.steps.map((step) => step.title),
    validationPlan,
    files: [{
      path: "src/App.tsx",
      operation: "edit",
      language: "tsx",
      originalCode,
      proposedCode: code,
      diff: `--- src/App.tsx\n+++ src/App.tsx\n${code}`,
      explanation: summary,
      addedLines: proposedLines.length,
      removedLines: originalLines.length,
    }],
  };
}

async function generateLiveProposal({ delegation, proposal: previous, review, attempt }) {
  const instructions = previous && review
    ? buildRufloImplementationInstructions(delegation.plan, { proposal: previous, review, attempt })
    : buildRufloImplementationInstructions(delegation.plan);
  const response = await liveProvider.chat({
    model,
    role: "frontend",
    temperature: 0.1,
    maxOutputTokens: 8_192,
    structuredOutput: {
      mimeType: "application/json",
      schema: {
        type: "OBJECT",
        properties: { proposedCode: { type: "STRING" } },
        required: ["proposedCode"],
      },
    },
    messages: [
      {
        role: "system",
        content: [
          "Return JSON matching the supplied schema. proposedCode must be a complete, concise App.tsx component.",
          "Implement every distinct user requirement and every plan acceptance criterion. Follow the listed integration, edge-case, compatibility, and validation requirements.",
          "Use the existing React environment. Do not add dependencies or invent a network endpoint.",
        ].join("\n"),
      },
      {
        role: "user",
        content: [
          `USER TASK\n${delegation.task}`,
          `IMPLEMENTATION INSTRUCTIONS\n${instructions}`,
          `EXISTING SOURCE\n${originalCode}`,
        ].join("\n\n"),
      },
    ],
  });
  if (response.termination?.classification === "max_tokens") {
    throw new Error(`Live Coder response reached the provider output limit (${response.termination.finishReason ?? "max_tokens"}).`);
  }
  const code = parseJson(response.content).proposedCode;
  if (typeof code !== "string" || !code.trim()) throw new Error("Live Coder omitted complete source code.");
  return makeProposal(
    code,
    previous ? `Complete contact form, refinement ${attempt}.` : "Implement the requested accessible contact form.",
    delegation.plan.validationPlan,
  );
}

const liveReviews = [];
const liveCoderStartedAt = Date.now();
const preparationStartedAt = Date.now();
const prepared = await runRufloPreparationAgents({
  session,
  createProposal: (delegation) => generateLiveProposal({ delegation }),
  reviewProposal: async (proposal, _coderExecution, delegation) => {
    const review = await reviewRufloDraft({
      provider: liveProvider,
      model,
      task: delegation.task,
      plan: delegation.plan,
      proposal,
    });
    liveReviews.push(review);
    return review;
  },
  refineProposal: generateLiveProposal,
});
const preparationMs = Date.now() - preparationStartedAt;
const coderAndReviewMs = Date.now() - liveCoderStartedAt;
assert.ok(liveReviews.length >= 1, "The live Coder proposal must receive independent self-review.");
assert.equal(liveReviews.at(-1).status, "pass", "The final live Coder proposal must pass self-review.");
assert.ok(prepared.coder.output.proposal.files[0].proposedCode.length > 0);

const preApprovalStartedAt = Date.now();
const preApproval = await runRufloPreApproval({
  proposal: prepared.coder.output.proposal,
  boundedPaths: session.selectedFiles,
  proposalAgent: prepared.coder,
  agentExecutions: prepared.executions,
  validator: async (proposal) => proposal.files.length > 0 && proposal.files.every((file) =>
    typeof file.proposedCode === "string" && file.proposedCode.trim().length > 0,
  )
    ? { status: "pass", summary: "All proposed text operations contain complete replacement source." }
    : { status: "fail", summary: "A proposed text operation is missing complete replacement source." },
  createFixProposal: async () => {
    throw new Error("Pre-approval fixer should not run for a passing live proposal.");
  },
});
const preApprovalMs = Date.now() - preApprovalStartedAt;
assert.equal(preApproval.status, "waiting_approval", preApproval.message);
assert.equal(preApproval.phase, "waiting_approval");
assert.equal(preApproval.approvalRequired, true);
const acceptedProposal = preApproval.proposal;

const tempRoot = await mkdtemp(path.join(os.tmpdir(), "ruflo-quality-live-"));
const ownerId = "ruflo-live-smoke-user";
let applied = false;
let verified = false;
try {
  await mkdir(path.join(tempRoot, "src"), { recursive: true });
  await writeFile(path.join(tempRoot, "src/App.tsx"), originalCode, "utf8");
  registerProposal(acceptedProposal, undefined, "gemini", tempRoot, ownerId, "ruflo-quality-smoke", session.id);
  await assert.rejects(
    () => executeProposal(acceptedProposal.proposalId),
    /Explicit user approval is required/,
  );
  const approval = approveProposal(acceptedProposal, undefined, ownerId, undefined, "apply", session.id);
  const applyResult = await executeProposal(acceptedProposal.proposalId, approval.approvalId);
  applied = applyResult.status === "applied";
  assert.equal(applied, true);

  const appliedCode = await readFile(path.join(tempRoot, "src/App.tsx"), "utf8");
  assert.equal(appliedCode, acceptedProposal.files[0].proposedCode);
  for (const [label, pattern] of [
    ["form", /<form\b/i],
    ["email field", /type=["']email["']/i],
    ["message field", /<textarea\b/i],
    ["submit handler", /onSubmit/i],
    ["accessible feedback", /aria-live|role=["']alert["']/i],
    ["success feedback", /success|thank you|message sent/i],
  ]) {
    assert.match(appliedCode, pattern, `Applied contact form is missing ${label}.`);
  }
  const compiledFile = path.join(tempRoot, "compiled-app.js");
  execFileSync("pnpm", [
    "exec",
    "esbuild",
    path.join(tempRoot, "src/App.tsx"),
    "--bundle",
    "--platform=browser",
    "--format=esm",
    "--jsx=automatic",
    "--external:react",
    "--external:react/*",
    `--outfile=${compiledFile}`,
  ], { cwd: process.cwd(), stdio: "ignore" });
  assert.ok((await readFile(compiledFile, "utf8")).length > 0);
  markProposalValidated(acceptedProposal.proposalId, true);
  assert.equal(isProposalPreviewable(acceptedProposal.proposalId), true);
  verified = true;
  await rejectAppliedProposal(acceptedProposal.proposalId);
} finally {
  if (applied && !verified) await rejectAppliedProposal(acceptedProposal.proposalId).catch(() => undefined);
  await rm(tempRoot, { recursive: true, force: true });
}

const finalCode = acceptedProposal.files[0].proposedCode;
const agentTimings = prepared.executions.map((execution) => ({
  role: execution.role,
  attempts: execution.attempts,
  durationMs: Date.parse(execution.completedAt) - Date.parse(execution.startedAt),
}));
const maxProviderCallMs = (role) => Math.max(
  0,
  ...providerCalls.filter((call) => call.role === role && call.status === "pass").map((call) => call.durationMs),
);
const worstCaseMeasuredProviderMs = planningMs
  + (MAX_RUFLO_DRAFT_REFINEMENTS + 1) * (maxProviderCallMs("frontend") + maxProviderCallMs("reviewer"))
  + 15_000;
const recommendedDeadlineMs = Math.ceil(worstCaseMeasuredProviderMs * 1.25);
assert.ok(
  DEFAULT_RUFLO_LIMITS.maxRuntimeMs >= recommendedDeadlineMs,
  `Configured Ruflo deadline ${DEFAULT_RUFLO_LIMITS.maxRuntimeMs}ms is below the measured two-refinement estimate with headroom (${recommendedDeadlineMs}ms; measured provider calls frontend=${maxProviderCallMs("frontend")}ms, reviewer=${maxProviderCallMs("reviewer")}ms).`,
);
console.log(JSON.stringify({
  provider: { id: provider.id, model, configured: provider.healthCheck().configured, available: provider.healthCheck().available },
  livePlanning: {
    status: session.status,
    elapsedMs: planningMs,
    toolCalls: session.observations.map((observation) => observation.tool),
    plan: {
      outcome: session.plan.outcome,
      acceptanceCriteria: session.plan.acceptanceCriteria,
      affectedFiles: session.plan.affectedFiles,
    },
  },
  qualityLoop: {
    elapsedMs: coderAndReviewMs,
    preparationTotalMs: preparationMs,
    reviews: liveReviews,
    finalReviewStatus: liveReviews.at(-1).status,
    boundedRefinements: MAX_RUFLO_DRAFT_REFINEMENTS,
    agents: agentTimings,
  },
  preApproval: {
    status: preApproval.status,
    phase: preApproval.phase,
    approvalRequired: preApproval.approvalRequired,
    elapsedMs: preApprovalMs,
  },
  deadlineSizing: {
    configuredMs: DEFAULT_RUFLO_LIMITS.maxRuntimeMs,
    actualTaskElapsedMs: planningMs + preparationMs + preApprovalMs,
    measuredPlannerMs: planningMs,
    measuredCoderAndReviewMs: coderAndReviewMs,
    measuredPreApprovalMs: preApprovalMs,
    worstCaseProviderEstimateMs: worstCaseMeasuredProviderMs,
    recommendedWith25PercentHeadroomMs: recommendedDeadlineMs,
  },
  providerCalls,
  acceptedAfter: { lines: finalCode.trimEnd().split("\n").length, snippet: finalCode.split("\n").slice(0, 24).join("\n") },
  approvalApplyVerify: {
    applyWithoutApprovalRejected: true,
    approvedApplyStatus: "applied",
    syntaxCheck: "passed",
    semanticAssertions: "passed",
    previewableAfterValidation: true,
    fixtureRestored: true,
  },
}, null, 2));