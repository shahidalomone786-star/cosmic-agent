import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { normalizeProposal, normalizeValidation, ValidationSummary } from "../test-dist/change-proposal-review.mjs";

const partialProposal = {
  status: "proposal",
  summary: "Partial proposal",
  explanation: "A proposal with incomplete optional fields.",
  risk: undefined,
  files: [{
    path: "src/example.ts",
    operation: "edit",
    diff: undefined,
    language: undefined,
    explanation: undefined,
  }],
  proposalId: "proposal-partial",
  affectedFiles: undefined,
  plan: undefined,
  validationPlan: undefined,
};

test("normalizes partial proposal collections and file fields", () => {
  const normalized = normalizeProposal(partialProposal);
  assert.equal(normalized.risk, "MEDIUM");
  assert.deepEqual(normalized.affectedFiles, []);
  assert.deepEqual(normalized.plan, []);
  assert.deepEqual(normalized.validationPlan, []);
  assert.equal(normalized.files[0].diff, "No diff was returned for this file.");
  assert.equal(normalized.files[0].language, "text");
});

test("renders Ruflo's status-only validation payload without throwing", () => {
  const validation = { status: "pass", summary: "Validator checks passed." };
  assert.deepEqual(normalizeValidation(validation), {
    status: "pass",
    checks: [],
    summary: "Validator checks passed.",
    toolCallIds: [],
  });
  assert.doesNotThrow(() => {
    const markup = renderToStaticMarkup(React.createElement(ValidationSummary, { validation }));
    assert.match(markup, /Deterministic validation: pass/);
    assert.match(markup, /Validator checks passed/);
    assert.match(markup, /No individual validation checks were returned/);
  });
});

test("renders validation checks when a full execution result includes them", () => {
  const validation = {
    status: "fail",
    summary: "A validator check failed.",
    checks: [{ name: "typecheck", status: "fail", details: "Typecheck failed." }],
  };
  const markup = renderToStaticMarkup(React.createElement(ValidationSummary, { validation }));
  assert.match(markup, /typecheck: fail/);
});