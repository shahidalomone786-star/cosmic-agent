import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";

const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "pix-independent-tools-"));
process.env.COSMIC_WORKSPACE_ROOT = workspaceRoot;
const { createIndependentAgentTools } = await import("../test-dist/independent-agent-tools.mjs");
const session = {
  id: "independent-tools-test",
  ownerId: "test-user",
  workspaceOwnerId: "test-user",
  projectId: "test-project",
  task: "Exercise real project tools.",
  status: "running",
  model: "test-model",
  provider: "test-provider",
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  iteration: 0,
  usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  changedFiles: [],
  events: [],
  eventSequence: 0,
  transcript: [],
  fileBaselines: {},
};
const accessChecks = [];
const emitted = [];
const tools = createIndependentAgentTools({
  session,
  assertWorkspaceAccess: async (write) => { accessChecks.push(write); },
  emit: (type, message, data = {}) => emitted.push({ type, message, ...data }),
});
const findTool = (name) => {
  const found = tools.find((item) => item.name === name);
  assert.ok(found, `missing tool ${name}`);
  return found;
};
const execute = (name, input, context = {}) => findTool(name).execute(input, context);

after(async () => {
  await rm(workspaceRoot, { recursive: true, force: true });
});

test("file tools create, edit, move, delete and report actual workspace diffs", async () => {
  const created = await execute("create_file", { path: "notes/agent.txt", content: "" });
  assert.equal(created.operation, "created");
  assert.equal(await readFile(path.join(workspaceRoot, "test-user", "test-project", "notes/agent.txt"), "utf8"), "");

  await execute("edit_file", { path: "notes/agent.txt", content: "real workspace edit\n" });
  assert.match(session.changedFiles.find((file) => file.path === "notes/agent.txt")?.diff ?? "", /\+real workspace edit/);

  await execute("move_file", { from: "notes/agent.txt", to: "notes/renamed.txt" });
  assert.equal(await readFile(path.join(workspaceRoot, "test-user", "test-project", "notes/renamed.txt"), "utf8"), "real workspace edit\n");
  assert.equal(session.changedFiles.some((file) => file.path === "notes/agent.txt"), false);
  assert.ok(session.changedFiles.some((file) => file.path === "notes/renamed.txt"));

  await execute("delete_file", { path: "notes/renamed.txt" });
  assert.equal(session.changedFiles.some((file) => file.path === "notes/renamed.txt"), false);
  assert.ok(emitted.some((event) => event.type === "file_changed"));
  assert.ok(accessChecks.every((write) => write === true));
});

test("workspace paths block traversal and credential files", async () => {
  await assert.rejects(execute("read_file", { path: "../outside.txt" }), /Unsafe workspace path/);
  await assert.rejects(execute("read_file", { path: ".env" }), /Unsafe workspace path/);
});

test("terminal runs a real bounded command and rejects shell execution", async () => {
  const result = await execute("run_terminal", { executable: "pwd", args: [] }, { signal: new AbortController().signal });
  assert.equal(result.exitCode, 0);
  assert.equal(result.status, "completed");
  assert.match(result.stdout, /test-user\/test-project/);
  await assert.rejects(execute("run_terminal", { executable: "bash", args: ["-c", "touch unsafe"] }, { signal: new AbortController().signal }), /not available/);
  assert.ok(emitted.some((event) => event.type === "terminal_output"));
});
