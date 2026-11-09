import assert from "node:assert/strict";
import test from "node:test";
import { AntigravityProposalDraft } from "../test-dist/antigravity-proposal-draft.mjs";

const operation = (path, proposedCode, options = {}) => ({
  path,
  operation: options.operation ?? "create",
  proposedCode,
  explanation: `Update ${path}`,
  ...(options.fromPath ? { fromPath: options.fromPath } : {}),
});

test("the latest draft revision replaces an earlier operation for the same path", () => {
  const draft = new AntigravityProposalDraft();
  draft.add(operation("index.html", "<main>first</main>"));
  draft.add(operation("index.html", "<main>second</main>"));
  draft.add(operation("style.css", "body { color: white; }"));

  assert.deepEqual(draft.getOperations().map(({ path, proposedCode }) => ({ path, proposedCode })), [
    { path: "index.html", proposedCode: "<main>second</main>" },
    { path: "style.css", proposedCode: "body { color: white; }" },
  ]);
  assert.deepEqual(draft.getHistory().map(({ revision, path, status, supersededBy }) => ({
    revision,
    path,
    status,
    supersededBy,
  })), [
    { revision: 1, path: "index.html", status: "superseded", supersededBy: 2 },
    { revision: 2, path: "index.html", status: "included", supersededBy: undefined },
    { revision: 3, path: "style.css", status: "included", supersededBy: undefined },
  ]);
});

test("overlapping rename, edit, delete, and create operations fail closed", () => {
  const draft = new AntigravityProposalDraft();
  draft.add(operation("src/new.ts", "", { operation: "rename", fromPath: "src/old.ts" }));

  assert.throws(
    () => draft.add(operation("src/old.ts", "export {};", { operation: "edit" })),
    /conflicting operations/,
  );
  assert.equal(draft.getOperations().length, 1);
  assert.equal(draft.getHistory().length, 1);
});

test("proposal revisions contain no applyable proposal identity", () => {
  const draft = new AntigravityProposalDraft();
  const revision = draft.add(operation("script.js", "console.log('ready');"));

  assert.deepEqual(Object.keys(revision).sort(), ["operation", "path", "revision"]);
  assert.equal(draft.getOperations().length, 1);
});