import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createLocalProposal } from "../test-dist/local-proposal.cjs";

function provider(content, onChat) {
  return {
    id: "gemini",
    chat: async (request) => {
      onChat?.(request);
      return { id: "proposal", model: "test", provider: "gemini", content };
    },
    stream: async () => ({ id: "proposal", model: "test", provider: "gemini", content: "" }),
    getModels: () => [],
    healthCheck: () => ({ available: true, configured: true, message: "test" }),
  };
}

test("Gemini local proposals request native JSON structured output", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ruflo-structured-proposal-"));
  const previousRoot = process.env.COSMIC_WORKSPACE_ROOT;
  process.env.COSMIC_WORKSPACE_ROOT = root;
  let request;
  try {
    await createLocalProposal(
      provider(JSON.stringify({
        summary: "Create a website",
        explanation: "Create the entry point.",
        risk: "LOW",
        plan: ["Create the entry point."],
        validationPlan: ["Load the entry point."],
        files: [{ path: "index.html", operation: "create", proposedCode: "<!doctype html><html></html>", explanation: "Entry point" }],
      }), (captured) => { request = captured; }),
      "test",
      "user",
      "project",
      "Create a website",
    );

    assert.equal(request.structuredOutput.mimeType, "application/json");
    assert.deepEqual(request.structuredOutput.schema.required, ["summary", "explanation", "risk", "plan", "validationPlan", "files"]);
    assert.deepEqual(request.structuredOutput.schema.properties.files.items.required, ["path", "operation", "proposedCode", "explanation"]);
    assert.match(request.messages[0].content, /exactly one compact JSON object/i);
    assert.match(request.messages[0].content, /No markdown\/code fences/i);
    assert.match(request.messages[0].content, /ellipses/);
  } finally {
    if (previousRoot === undefined) delete process.env.COSMIC_WORKSPACE_ROOT;
    else process.env.COSMIC_WORKSPACE_ROOT = previousRoot;
    await rm(root, { recursive: true, force: true });
  }
});

test("empty workspace proposals report only the operations returned by the model", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ruflo-empty-proposal-"));
  const previousRoot = process.env.COSMIC_WORKSPACE_ROOT;
  process.env.COSMIC_WORKSPACE_ROOT = root;
  try {
    const result = await createLocalProposal(
      provider(JSON.stringify({
        summary: "Create a website",
        files: [
          { path: "index.html", operation: "create", proposedCode: "<!doctype html><html><body><main>Hello</main></body></html>", explanation: "Entry point" },
          { path: "style.css", operation: "create", proposedCode: "body { color: black; }", explanation: "Styles" },
          { path: "app.js", operation: "create", proposedCode: "document.querySelector('main');", explanation: "Behavior" },
        ],
      })),
      "test",
      "user",
      "project",
      "Create a premium website",
    );

    assert.deepEqual(result.inspection.filesRead, []);
    assert.deepEqual(result.inspection.entryPoints, []);
    assert.deepEqual(result.proposal.affectedFiles, ["index.html", "style.css", "app.js"]);
    assert.ok(!result.proposal.affectedFiles.includes("index.htm"));
    assert.deepEqual(result.proposal.files.map((file) => file.path), result.proposal.affectedFiles);
  } finally {
    if (previousRoot === undefined) delete process.env.COSMIC_WORKSPACE_ROOT;
    else process.env.COSMIC_WORKSPACE_ROOT = previousRoot;
    await rm(root, { recursive: true, force: true });
  }
});

test("unsupported index.htm proposals fail instead of creating a conflicting entry point", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ruflo-index-proposal-"));
  const previousRoot = process.env.COSMIC_WORKSPACE_ROOT;
  process.env.COSMIC_WORKSPACE_ROOT = root;
  try {
    await assert.rejects(
      () => createLocalProposal(
        provider(JSON.stringify({
          summary: "Create a website",
          files: [{ path: "index.htm", operation: "create", proposedCode: "<!doctype html><html></html>" }],
        })),
        "test",
        "user",
        "project",
        "Create a premium website",
      ),
      /Use index\.html/,
    );
  } finally {
    if (previousRoot === undefined) delete process.env.COSMIC_WORKSPACE_ROOT;
    else process.env.COSMIC_WORKSPACE_ROOT = previousRoot;
    await rm(root, { recursive: true, force: true });
  }
});

test("local proposals accept fenced JSON and preserve nested file content", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ruflo-fenced-proposal-"));
  const previousRoot = process.env.COSMIC_WORKSPACE_ROOT;
  process.env.COSMIC_WORKSPACE_ROOT = root;
  try {
    const result = await createLocalProposal(
      provider(`\`\`\`json
${JSON.stringify({
  summary: "Create a styled website",
  files: [{
    path: "style.css",
    operation: "create",
    proposedCode: "body { color: #111; }",
    explanation: "Add the visual foundation.",
  }],
})}
\`\`\``),
      "test",
      "user",
      "project",
      "Create a styled website",
    );

    assert.deepEqual(result.proposal.affectedFiles, ["style.css"]);
    assert.equal(result.proposal.files[0].proposedCode, "body { color: #111; }");
  } finally {
    if (previousRoot === undefined) delete process.env.COSMIC_WORKSPACE_ROOT;
    else process.env.COSMIC_WORKSPACE_ROOT = previousRoot;
    await rm(root, { recursive: true, force: true });
  }
});

test("local proposals extract JSON surrounded by model prose", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ruflo-wrapped-proposal-"));
  const previousRoot = process.env.COSMIC_WORKSPACE_ROOT;
  process.env.COSMIC_WORKSPACE_ROOT = root;
  try {
    const payload = JSON.stringify({
      summary: "Create the entry point",
      files: [{
        path: "index.html",
        operation: "create",
        proposedCode: "<!doctype html><html><body><main>Premium</main></body></html>",
      }],
    });
    const result = await createLocalProposal(
      provider(`Here is the approval-gated proposal:\n\n${payload}\n\nNothing has been applied yet.`),
      "test",
      "user",
      "project",
      "Create the entry point",
    );

    assert.deepEqual(result.proposal.affectedFiles, ["index.html"]);
  } finally {
    if (previousRoot === undefined) delete process.env.COSMIC_WORKSPACE_ROOT;
    else process.env.COSMIC_WORKSPACE_ROOT = previousRoot;
    await rm(root, { recursive: true, force: true });
  }
});

test("malformed local proposal responses include a bounded diagnostic snippet", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ruflo-malformed-proposal-"));
  const previousRoot = process.env.COSMIC_WORKSPACE_ROOT;
  process.env.COSMIC_WORKSPACE_ROOT = root;
  try {
    await assert.rejects(
      () => createLocalProposal(
        provider("I could not produce the requested proposal because the response was interrupted. api_key=super-secret-value"),
        "test",
        "user",
        "project",
        "Create an entry point",
      ),
      (error) => {
        assert.match(error.message, /did not contain valid JSON|Received:/);
        assert.doesNotMatch(error.message, /super-secret-value/);
        assert.match(error.message, /\[redacted\]/);
        return true;
      },
    );
  } finally {
    if (previousRoot === undefined) delete process.env.COSMIC_WORKSPACE_ROOT;
    else process.env.COSMIC_WORKSPACE_ROOT = previousRoot;
    await rm(root, { recursive: true, force: true });
  }
});

test("empty local proposal responses fail closed with a specific diagnostic", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ruflo-empty-response-"));
  const previousRoot = process.env.COSMIC_WORKSPACE_ROOT;
  process.env.COSMIC_WORKSPACE_ROOT = root;
  try {
    await assert.rejects(
      () => createLocalProposal(provider(""), "test", "user", "project", "Create an entry point"),
      /empty response/i,
    );
  } finally {
    if (previousRoot === undefined) delete process.env.COSMIC_WORKSPACE_ROOT;
    else process.env.COSMIC_WORKSPACE_ROOT = previousRoot;
    await rm(root, { recursive: true, force: true });
  }
});