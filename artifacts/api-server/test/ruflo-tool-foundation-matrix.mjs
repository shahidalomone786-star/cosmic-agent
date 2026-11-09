import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

const bundle = (source, output, format = "esm") => {
  execFileSync("pnpm", [
    "exec", "esbuild", source, "--bundle", "--platform=node", `--format=${format}`,
    "--external:pino", "--external:pino-pretty", `--outfile=${output}`,
  ], { cwd: process.cwd(), stdio: "ignore" });
};

bundle("src/ruflo/ruflo-tool-registry.ts", "test-dist/ruflo-tool-foundation-registry.mjs");
bundle("src/ruflo/ruflo-tool-inventory.ts", "test-dist/ruflo-tool-foundation-inventory.mjs");
bundle("src/ruflo/ruflo-runtime.ts", "test-dist/ruflo-tool-foundation-runtime.cjs", "cjs");

const { createDefaultRufloToolRegistry } = await import("../test-dist/ruflo-tool-foundation-registry.mjs");
const { buildRufloToolInventory } = await import("../test-dist/ruflo-tool-foundation-inventory.mjs");
const { createRufloToolExecutor, listRufloAuditRecords } = await import("../test-dist/ruflo-tool-foundation-runtime.cjs");

const permissions = [
  "repository:read", "workspace:read", "memory:read", "memory:write",
  "terminal:execute", "network:outbound",
];

test("inventory matrix covers every canonical registration and preserves the 378/300/78 baseline", () => {
  const registry = createDefaultRufloToolRegistry();
  const inventory = buildRufloToolInventory(registry);
  assert.equal(inventory.length, 378);
  assert.equal(inventory.filter((tool) => tool.status.enabled).length, 300);
  assert.equal(inventory.filter((tool) => !tool.status.enabled).length, 78);
  assert.equal(new Set(inventory.map((tool) => tool.id)).size, inventory.length);
  for (const tool of inventory) {
    assert.equal(tool.status.registered, true);
    assert.ok(tool.inputSchema);
    assert.ok(tool.handler);
    assert.ok(tool.adapter);
    assert.ok(tool.permissions.length > 0);
    assert.ok(tool.timeoutMs > 0);
    assert.equal(tool.status.durablyAudited, false);
  }
});

test("security matrix keeps disabled high-authority capabilities fail-closed", () => {
  const registry = createDefaultRufloToolRegistry();
  for (const id of ["browser_click", "browser_eval", "federation_bbs_publish", "wasm_agent_prompt", "transfer_plugin-search", "agent_spawn"]) {
    const tool = registry.get(id);
    assert.equal(tool.enabled, false, id);
    assert.throws(
      () => registry.authorize(id, {}, { permissions, allowLowRisk: true, approved: true }),
      (error) => error.code === "tool_disabled",
    );
  }
});

test("execution matrix covers happy path, normalization, and completion audit", async () => {
  const executor = createRufloToolExecutor();
  const result = await executor.execute({
    name: "system_info",
    input: {},
    task: "foundation matrix",
    sessionId: "foundation-happy",
    requestId: "foundation-request",
  });
  assert.equal(result.success, true);
  assert.equal(result.tool, "system_info");
  assert.equal(result.executionId, "foundation-request");
  assert.deepEqual(result.result, result.data);
  const record = listRufloAuditRecords({ sessionId: "foundation-happy" }).find((item) => item.executionStatus === "completed");
  assert.equal(record.executionId, "foundation-request");
  assert.equal(record.authorizationResult, "allowed");
});

test("execution matrix records invalid input and permission denial before handler execution", async () => {
  const executor = createRufloToolExecutor();
  await assert.rejects(
    executor.execute({ name: "system_metrics", input: { category: "invalid" }, task: "invalid input", sessionId: "foundation-invalid" }),
    /schema_invalid|invalid|allowed/i,
  );
  const invalid = listRufloAuditRecords({ sessionId: "foundation-invalid" }).at(-1);
  assert.equal(invalid.executionStatus, "rejected");
  assert.equal(invalid.errorCategory, "INVALID_INPUT");

  await assert.rejects(
    executor.execute({
      name: "system_info",
      input: {},
      task: "permission denial",
      sessionId: "foundation-denied",
      authorization: { permissions: [], approved: false, decision: "not_checked" },
    }),
    /permission denied/i,
  );
  const denied = listRufloAuditRecords({ sessionId: "foundation-denied" }).at(-1);
  assert.equal(denied.executionStatus, "rejected");
  assert.equal(denied.errorCategory, "PERMISSION_DENIED");
});

test("execution matrix classifies cancellation without silently approving or applying work", async () => {
  const controller = new AbortController();
  controller.abort();
  const executor = createRufloToolExecutor();
  await assert.rejects(
    executor.execute({
      name: "system_info",
      input: {},
      task: "cancelled execution",
      sessionId: "foundation-cancelled",
      cancellation: { signal: controller.signal },
    }),
    /cancelled/i,
  );
  const failed = listRufloAuditRecords({ sessionId: "foundation-cancelled" }).at(-1);
  assert.equal(failed.executionStatus, "cancelled");
  assert.equal(failed.errorCategory, "CANCELLED");
});
