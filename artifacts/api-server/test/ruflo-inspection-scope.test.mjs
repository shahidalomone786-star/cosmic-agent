import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { runRufloSession, getRufloInspectionScope } = require("../test-dist/ruflo-runtime.cjs");
const { buildRufloProposal } = require("../test-dist/ruflo-proposal.cjs");
const { ModelRufloPlanner } = await import("../test-dist/ruflo-planner.mjs");
const { ensureWorkspace, inspectWorkspace, readWorkspaceFile } = await import("../test-dist/local-workspace.mjs");

function plannerResponse(targetPath) {
  return JSON.stringify({
    plan: {
      outcome: "Update the requested website behavior.",
      steps: [{ id: "update-script", title: "Update the browser behavior", description: "Edit the inspected script." }],
      acceptanceCriteria: ["The requested browser behavior is present."],
      affectedFiles: [{ path: targetPath, operation: "edit", reason: "This file implements the behavior linked by the page." }],
      integrationPoints: ["The page loads its browser script."],
      edgeCases: ["Preserve existing page initialization."],
      compatibility: ["Keep the existing browser APIs."],
      validationPlan: ["Review the final script contents."],
      specializedAgents: [],
    },
    decision: { action: "prepare_proposal", reasoning: "The implementation target has been inspected." },
  });
}

function planOnlyResponse(targetPath) {
  return JSON.stringify({
    outcome: "Update the requested website behavior.",
    steps: [{ id: "update-script", title: "Update the browser behavior", description: "Edit the inspected script." }],
    acceptanceCriteria: ["The requested browser behavior is present."],
    affectedFiles: [{ path: targetPath, operation: "edit", reason: "This file implements the requested behavior." }],
    integrationPoints: ["The page loads its browser script."],
    edgeCases: ["Preserve existing page initialization."],
    compatibility: ["Keep the existing browser APIs."],
    validationPlan: ["Review the final script contents."],
    specializedAgents: [],
  });
}

function proposalResponse() {
  return JSON.stringify({
    summary: "Update the website script",
    explanation: "Make the requested behavior change in the inspected script.",
    risk: "LOW",
    plan: ["Update the linked browser script."],
    validationPlan: ["Review the script change."],
    files: [{
      path: "script.js",
      operation: "edit",
      proposedCode: 'document.body.dataset.ready = "updated";\n',
      explanation: "Update the requested browser behavior.",
    }],
  });
}

function fakeProvider(targetPath, traces) {
  return {
    id: "test",
    chat: async (request) => {
      const system = request.messages.find((message) => message.role === "system")?.content ?? "";
      const user = request.messages.at(-1)?.content ?? "";
      if (system.includes('"plan":{"outcome"')) {
        if (!traces.plannerInput) traces.plannerInput = user;
        traces.plannerCalls += 1;
        return { id: "plan", model: "test", provider: "test", content: plannerResponse(targetPath) };
      }
      if (system.includes('"outcome":"string"')) {
        if (!traces.plannerInput) traces.plannerInput = user;
        traces.plannerCalls += 1;
        return { id: "plan", model: "test", provider: "test", content: planOnlyResponse(targetPath) };
      }
      if (system.includes("You are the Ruflo decision planner.")) {
        return {
          id: "decision",
          model: "test",
          provider: "test",
          content: JSON.stringify({ action: "prepare_proposal", reasoning: "The inspected implementation is ready." }),
        };
      }
      traces.proposalCalls += 1;
      return { id: "proposal", model: "test", provider: "test", content: proposalResponse() };
    },
    stream: async () => ({ id: "test", model: "test", provider: "test", content: "" }),
    getModels: () => [],
    healthCheck: () => ({ available: true, configured: true, message: "test" }),
  };
}

async function makeWebsiteWorkspace(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "ruflo-inspection-scope-"));
  const previousRoot = process.env.COSMIC_WORKSPACE_ROOT;
  process.env.COSMIC_WORKSPACE_ROOT = root;
  const workspace = { userId: "scope-user", projectId: `project-${Date.now()}-${Math.random()}` };
  const directory = await ensureWorkspace(workspace.userId, workspace.projectId);
  await writeFile(
    path.join(directory, "index.html"),
    '<!doctype html><html><head><link rel="stylesheet" href="./style.css"></head><body><script src="./script.js"></script></body></html>\n',
  );
  await writeFile(path.join(directory, "style.css"), "body { color: black; }\n");
  await writeFile(path.join(directory, "script.js"), 'document.body.dataset.ready = "true";\n');
  await writeFile(path.join(directory, "unread.js"), "window.mustStayOutOfScope = true;\n");

  t.after(async () => {
    if (previousRoot === undefined) delete process.env.COSMIC_WORKSPACE_ROOT;
    else process.env.COSMIC_WORKSPACE_ROOT = previousRoot;
    await rm(root, { recursive: true, force: true });
  });
  return { workspace, directory };
}

test("inspects linked website files before planning and generates a proposal for script.js", async (t) => {
  const { workspace } = await makeWebsiteWorkspace(t);
  const traces = {
    discovery: [],
    initialReads: [],
    boundedReads: [],
    plannerInput: "",
    plannerCalls: 0,
    proposalCalls: 0,
  };
  const provider = fakeProvider("script.js", traces);
  const session = await runRufloSession({
    task: "Make the linked website premium",
    model: "test",
    provider,
    workspace,
    tools: {
      execute: async (request) => {
        if (request.name === "inspect_repository") {
          const inspection = await inspectWorkspace(workspace.userId, workspace.projectId, [], request.task);
          traces.discovery = inspection.structure.filter((entry) => entry.type === "file").map((entry) => entry.path);
          traces.initialReads = [...inspection.filesRead];
          return {
            name: request.name,
            summary: "Inspected the current workspace.",
            data: {
              structure: inspection.structure,
              entryPoints: inspection.entryPoints,
              context: inspection.context,
            },
            files: inspection.filesRead,
          };
        }
        if (request.name === "read_file") {
          const file = await readWorkspaceFile(workspace.userId, workspace.projectId, request.input.path);
          traces.boundedReads.push(file.path);
          return {
            name: request.name,
            summary: `Read ${file.path}.`,
            data: { path: file.path, content: file.content },
            files: [file.path],
          };
        }
        throw new Error(`Unexpected tool: ${request.name}`);
      },
    },
  });

  assert.deepEqual(traces.discovery, ["index.html", "script.js", "style.css", "unread.js"]);
  assert.deepEqual(traces.initialReads, ["index.html", "script.js", "style.css"]);
  assert.ok(traces.plannerInput.includes("SELECTED FILES\nindex.html\nscript.js\nstyle.css"));
  assert.ok(
    traces.plannerInput.includes("document.body.dataset.ready ="),
    `Planner context did not include the read script content:\n${traces.plannerInput}`,
  );
  assert.deepEqual(session.plan.affectedFiles.map((file) => file.path), ["script.js"]);
  assert.deepEqual(getRufloInspectionScope(session), ["index.html", "script.js", "style.css"]);
  assert.equal(session.status, "proposal_ready");

  const proposal = await buildRufloProposal({
    provider,
    model: "test",
    session,
    workspace,
  });
  assert.deepEqual(proposal.affectedFiles, ["script.js"]);
  assert.equal(traces.proposalCalls, 1);
  assert.ok(traces.boundedReads.includes("script.js"));
  assert.ok(!getRufloInspectionScope(session).includes("unread.js"));
});

test("rejects an existing but unread planner target without reading or proposing it", async (t) => {
  const { workspace } = await makeWebsiteWorkspace(t);
  const traces = { discovery: [], initialReads: [], plannerInput: "", plannerCalls: 0, proposalCalls: 0 };
  const provider = fakeProvider("unread.js", traces);
  const calls = [];
  const session = await runRufloSession({
    task: "Make the linked website premium",
    model: "test",
    provider,
    workspace,
    tools: {
      execute: async (request) => {
        calls.push(request.name);
        const inspection = await inspectWorkspace(workspace.userId, workspace.projectId, [], request.task);
        traces.discovery = inspection.structure.filter((entry) => entry.type === "file").map((entry) => entry.path);
        traces.initialReads = [...inspection.filesRead];
        return {
          name: request.name,
          summary: "Inspected the current workspace.",
          data: { structure: inspection.structure, entryPoints: inspection.entryPoints, context: inspection.context },
          files: inspection.filesRead,
        };
      },
    },
  });

  assert.ok(traces.discovery.includes("unread.js"));
  assert.ok(!traces.initialReads.includes("unread.js"));
  assert.ok(!traces.plannerInput.includes("FILE: unread.js"));
  assert.equal(session.status, "failed");
  assert.equal(session.proposalReady, false);
  assert.match(session.error.message, /existing file outside the inspected scope: unread\.js/);
  assert.deepEqual(calls, ["inspect_repository"]);
  assert.equal(traces.proposalCalls, 0);
});

test("planner scope comparison normalizes equivalent relative, encoded, absolute, and separator paths", async () => {
  const variants = [
    { selectedFiles: ["./script.js", "script.js"], target: "./script.js", expected: "script.js" },
    { selectedFiles: ["script.js"], target: "script%2Ejs", expected: "script.js" },
    { selectedFiles: ["src\\script.js"], target: "src/script.js", expected: "src/script.js" },
    { selectedFiles: ["/workspace/project/script.js"], target: "script.js", expected: "script.js" },
  ];

  for (const variant of variants) {
    const planner = new ModelRufloPlanner();
    const result = await planner.createPlan({
      provider: fakeProvider(variant.target, { plannerInput: "", plannerCalls: 0, proposalCalls: 0 }),
      model: "test",
      task: "Update the script",
      selectedFiles: variant.selectedFiles,
      context: "The script was read.",
    });
    assert.equal(result.affectedFiles[0].path, variant.expected);
  }
});

test("normalization does not let encoded traversal enter the inspected scope", async () => {
  const planner = new ModelRufloPlanner();
  await assert.rejects(
    () => planner.createPlan({
      provider: fakeProvider("%2e%2e/unread.js", { plannerInput: "", plannerCalls: 0, proposalCalls: 0 }),
      model: "test",
      task: "Update the script",
      selectedFiles: ["unread.js"],
      context: "The script was read.",
    }),
    /invalid affected-file path or operation/,
  );
});
