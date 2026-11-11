import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, unlinkSync } from "node:fs";

test("scripts/eren-eval/run.mjs runs cleanly with --mock and produces report", () => {
  const stdout = execFileSync("node", ["scripts/eren-eval/run.mjs", "--mock", "--quick"], {
    encoding: "utf-8",
  });

  assert.match(stdout, /Mode: FIXTURE \(Mock Mode for CI\)/);
  assert.match(stdout, /Quick: Yes \(Tasks A & D\)/);
  assert.match(stdout, /Evaluation complete!/);

  // Check that report file was created in reports/
  assert.equal(existsSync("reports"), true);
  const reports = readdirSync("reports").filter((f) => f.startsWith("EREN_EVAL_"));
  assert.ok(reports.length > 0, "Expected at least one EREN_EVAL report");

  // Clean up test report
  for (const r of reports) {
    try {
      unlinkSync(`reports/${r}`);
    } catch {}
  }
});
