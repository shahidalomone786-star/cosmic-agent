import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

execFileSync("pnpm", [
  "exec", "esbuild", "test/file-operation-parity-entry.mjs",
  "--bundle", "--platform=node", "--format=cjs",
  "--external:pino", "--external:pino-pretty", "--external:pg", "--outfile=test-dist/file-operation-parity.cjs",
], { cwd: process.cwd(), stdio: "ignore" });

const {
  approveProposal,
  createAntigravityLocalProposal,
  createLocalProposal,
  createRufloProposal,
  executeProposal,
  registerProposal,
} = await import("../test-dist/file-operation-parity.cjs");

const providerFor = (files) => ({
  id: "gemini",
  chat: async () => ({ id: "parity", model: "test", provider: "gemini", content: JSON.stringify({
    summary: "File operation",
    explanation: "Bounded parity verification.",
    risk: "LOW",
    plan: ["Review the operation.", "Apply the approved operation."],
    validationPlan: ["Read the resulting workspace state."],
    files,
  }) }),
  stream: async () => ({ id: "parity", model: "test", provider: "gemini", content: "" }),
  getModels: () => [],
  healthCheck: () => ({ available: true, configured: true, message: "test" }),
});

const repository = undefined;
const baseSession = (task, selectedFiles) => ({
  id: `ruflo-${task}`,
  task,
  selectedFiles,
});

async function runOperation(mode, operation) {
  const root = await mkdtemp(path.join(os.tmpdir(), `file-parity-${mode}-`));
  const previousRoot = process.env.COSMIC_WORKSPACE_ROOT;
  process.env.COSMIC_WORKSPACE_ROOT = root;
  const userId = "parity-user";
  const projectId = `${mode}-project`;
  const workspaceDir = path.join(root, userId, projectId);
  const sourcePath = "src/source.ts";
  const destinationPath = "src/destination.ts";
  const newPath = "src/new-file.ts";
  try {
    await mkdir(path.join(workspaceDir, "src"), { recursive: true });
    await writeFile(path.join(workspaceDir, sourcePath), "export const source = true;\n", "utf8");
    const files = operation === "create"
      ? [{ path: newPath, operation, proposedCode: "export const created = true;\n", explanation: "Create a new file." }]
      : operation === "edit"
        ? [{ path: sourcePath, operation, proposedCode: "export const source = false;\n", explanation: "Edit the existing file." }]
        : operation === "rename"
          ? [{ path: destinationPath, fromPath: sourcePath, operation, proposedCode: "", explanation: "Rename the source file." }]
          : [{ path: sourcePath, operation, proposedCode: "", explanation: "Delete the source file." }];
    const provider = providerFor(files);
    const task = `Verify ${operation}`;
    let proposal;
    if (mode === "normal") {
      proposal = (await createLocalProposal(
        provider, "test", userId, projectId, task,
        files.flatMap((file) => file.fromPath ? [file.fromPath, file.path] : [file.path]),
      )).proposal;
    } else if (mode === "ruflo") {
      proposal = await createRufloProposal({
        provider,
        model: "test",
        session: baseSession(task, files.flatMap((file) => file.fromPath ? [file.fromPath, file.path] : [file.path])),
        ownerId: userId,
        repository,
        workspace: { userId, projectId },
      });
    } else {
      proposal = (await createAntigravityLocalProposal(userId, projectId, task, files)).proposal;
    }

    assert.equal(proposal.files[0].operation, operation);
    const sessionId = mode === "ruflo" ? `ruflo-${task}` : proposal.proposalId;
    if (mode !== "ruflo") registerProposal(proposal, repository, undefined, workspaceDir, userId, projectId, sessionId);
    const approval = approveProposal(proposal, repository, userId, undefined, "apply", sessionId);
    const result = await executeProposal(proposal.proposalId, approval.approvalId);
    assert.equal(result.status, "applied");

    if (operation === "create") {
      assert.equal(await readFile(path.join(workspaceDir, newPath), "utf8"), "export const created = true;\n");
    } else if (operation === "edit") {
      assert.equal(await readFile(path.join(workspaceDir, sourcePath), "utf8"), "export const source = false;\n");
    } else if (operation === "rename") {
      assert.equal(await readFile(path.join(workspaceDir, destinationPath), "utf8"), "export const source = true;\n");
      await assert.rejects(() => stat(path.join(workspaceDir, sourcePath)));
    } else {
      await assert.rejects(() => stat(path.join(workspaceDir, sourcePath)));
    }
    return { proposalId: proposal.proposalId, path: operation === "rename" ? destinationPath : operation === "create" ? newPath : sourcePath };
  } finally {
    if (previousRoot === undefined) delete process.env.COSMIC_WORKSPACE_ROOT;
    else process.env.COSMIC_WORKSPACE_ROOT = previousRoot;
    await rm(root, { recursive: true, force: true });
  }
}

for (const mode of ["normal", "ruflo", "antigravity"]) {
  for (const operation of ["create", "rename", "edit", "delete"]) {
    test(`${mode} ${operation} creates, approves, applies, and reads back`, async () => {
      const evidence = await runOperation(mode, operation);
      assert.match(evidence.proposalId, /^[a-f0-9]{16}$/);
      assert.ok(evidence.path);
    });
  }
}