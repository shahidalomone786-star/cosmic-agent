import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

execFileSync("pnpm", [
  "exec", "esbuild", "test/ruflo-tool-reality-entry.mjs",
  "--bundle", "--platform=node", "--format=cjs",
  "--external:pino", "--external:pino-pretty", "--external:pg",
  "--outfile=test-dist/ruflo-tool-reality.cjs",
], { cwd: process.cwd(), stdio: "ignore" });

const { createRufloToolExecutor, listRufloAuditRecords } =
  await import("../test-dist/ruflo-tool-reality.cjs");

test("bounded Ruflo runtime sample executes and audits high-value tools", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ruflo-tool-reality-"));
  const previousRoot = process.env.COSMIC_WORKSPACE_ROOT;
  process.env.COSMIC_WORKSPACE_ROOT = root;
  const workspace = { userId: "reality-user", projectId: "reality-project" };
  const sessionId = `reality-${Date.now()}`;
  const permissions = [
    "repository:read",
    "workspace:read",
    "memory:read",
    "memory:write",
    "terminal:execute",
    "network:outbound",
  ];
  const request = (name, input) => ({
    name,
    tool: name,
    input,
    task: "Bounded Ruflo tool-registry reality check",
    workspace,
    sessionId,
    requestId: `${sessionId}-${name}`,
    authorization: { permissions, allowLowRisk: false, approved: false, decision: "allowed" },
  });
  try {
    await mkdir(path.join(root, workspace.userId, workspace.projectId, "src"), { recursive: true });
    await writeFile(
      path.join(root, workspace.userId, workspace.projectId, "src", "reality.ts"),
      "export const parityEvidence = true;\n",
      "utf8",
    );
    const executor = createRufloToolExecutor();
    const results = [];
    for (const [name, input] of [
      ["phase10_catalog", {}],
      ["inspect_repository", { path: "src" }],
      ["search_repository", { query: "parityEvidence" }],
      ["read_file", { path: "src/reality.ts" }],
    ]) {
      const result = await executor.execute(request(name, input));
      assert.equal(result.name, name);
      assert.notEqual(result.success, false);
      results.push(result);
    }
    assert.match(String(results[1].summary), /Inspected/);
    assert.match(String(results[2].summary), /Found|search/i);
    assert.match(String(results[3].data.content), /parityEvidence/);

    const completed = listRufloAuditRecords({ sessionId })
      .filter((record) => record.executionStatus === "completed");
    assert.deepEqual(
      completed.map((record) => record.toolId).sort(),
      ["inspect_repository", "phase10_catalog", "read_file", "search_repository"],
    );
  } finally {
    if (previousRoot === undefined) delete process.env.COSMIC_WORKSPACE_ROOT;
    else process.env.COSMIC_WORKSPACE_ROOT = previousRoot;
    await rm(root, { recursive: true, force: true });
  }
});