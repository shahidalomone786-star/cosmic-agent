import { ensureWorkspace, listWorkspace, readWorkspaceFile } from "../workspace/local-workspace";
import { registerProposal } from "../repository/patch-executor";
import { createAntigravityLocalProposal } from "./antigravity-local-proposal";
import { AntigravityProposalDraft, type AntigravityDraftOperation } from "./antigravity-proposal-draft";
import {
  canWriteWorkspace,
  enforceUserRateLimit,
  recordGovernanceAudit,
  resolveWorkspaceAccess,
  type WorkspaceAccess,
} from "../ruflo/phase13-governance";

export type AntigravityWorkspaceContext = {
  userId: string;
  projectId: string;
  workspaceId: string;
  sessionId: string;
};

type ProjectToolResult = Record<string, unknown>;

export async function finalizeAntigravityProposalDraft(
  context: AntigravityWorkspaceContext,
  draft: AntigravityProposalDraft,
  task: string,
): Promise<Awaited<ReturnType<typeof createAntigravityLocalProposal>>["proposal"] | undefined> {
  const operations = draft.getOperations();
  if (!operations.length) return undefined;

  const access = await resolveWorkspaceAccess(context.userId, context.projectId);
  if (!access || access.workspaceId !== context.workspaceId || !canWriteWorkspace(access.role)) {
    throw new Error("The selected workspace is no longer available for Antigravity proposal finalization.");
  }
  const result = await createAntigravityLocalProposal(
    context.userId,
    access.projectId,
    task,
    operations,
  );
  const root = await ensureWorkspace(access.ownerId, access.projectId);
  registerProposal(result.proposal, undefined, undefined, root, context.userId, access.projectId, context.sessionId);
  return result.proposal;
}

async function addValidatedDraftOperation(
  context: AntigravityWorkspaceContext,
  draft: AntigravityProposalDraft,
  description: string,
  operation: AntigravityDraftOperation,
): Promise<ProjectToolResult> {
  const candidate = await createAntigravityLocalProposal(
    context.userId,
    context.projectId,
    description,
    [operation],
  );
  const file = candidate.proposal.files[0];
  if (!file || file.operation === "directory_create") {
    throw new Error("The proposed file operation did not pass workspace validation.");
  }
  const revision = draft.add({
    path: file.path,
    ...(file.fromPath ? { fromPath: file.fromPath } : {}),
    operation: file.operation,
    proposedCode: file.proposedCode,
    explanation: operation.explanation,
  });
  return {
    ok: true,
    status: "draft_updated",
    projectId: context.projectId,
    path: file.path,
    revision,
    draftFileCount: draft.getOperations().length,
    message: `Draft revision ${revision.revision} is recorded for ${file.path}. It is not applyable; the interaction will produce one combined proposal for explicit approval when it completes.`,
  };
}

export async function executeAntigravityProjectTool(
  context: AntigravityWorkspaceContext,
  name: string,
  input: Record<string, unknown>,
  proposalDraft: AntigravityProposalDraft,
): Promise<ProjectToolResult> {
  const path = typeof input.path === "string" ? input.path : "";
  const resourceId = `${context.projectId}:${path || String(input.from_path ?? "")}`.slice(0, 160);
  let access: WorkspaceAccess | undefined;
  let status: "completed" | "denied" | "failed" = "failed";
  try {
    access = await resolveWorkspaceAccess(context.userId, context.projectId);
    if (!access || access.workspaceId !== context.workspaceId) {
      status = "denied";
      throw new Error("The selected workspace project is not available to this account.");
    }
    if (name === "read_project_file") {
      enforceUserRateLimit(context.userId, "file_read");
      const file = await readWorkspaceFile(access.ownerId, access.projectId, path);
      status = "completed";
      return { ok: true, projectId: access.projectId, path: file.path, content: file.content, size: file.size };
    }
    if (name === "list_project_files") {
      enforceUserRateLimit(context.userId, "file_read");
      const directory = typeof input.directory === "string" ? input.directory : "";
      const files = await listWorkspace(access.ownerId, access.projectId, directory);
      status = "completed";
      return { ok: true, projectId: access.projectId, directory, files };
    }
    if (name === "propose_file_change") {
      enforceUserRateLimit(context.userId, "file_write");
      if (!canWriteWorkspace(access.role)) {
        status = "denied";
        throw new Error("Your workspace role is read-only; Antigravity can inspect but cannot prepare changes.");
      }
      const newContent = typeof input.new_content === "string" ? input.new_content : "";
      const description = typeof input.description === "string" ? input.description.trim() : "";
      if (!path || !description || !newContent) throw new Error("A path, complete new_content value, and description are required.");
      let operation: "create" | "edit" = "edit";
      try {
        await readWorkspaceFile(access.ownerId, access.projectId, path);
      } catch {
        operation = "create";
      }
      const result = await addValidatedDraftOperation(context, proposalDraft, description, {
        path,
        operation,
        proposedCode: newContent,
        explanation: description.slice(0, 500),
      });
      status = "completed";
      return result;
    }
    if (name === "rename_project_file") {
      enforceUserRateLimit(context.userId, "file_write");
      if (!canWriteWorkspace(access.role)) {
        status = "denied";
        throw new Error("Your workspace role is read-only; Antigravity can inspect but cannot prepare changes.");
      }
      const fromPath = typeof input.from_path === "string" ? input.from_path.trim() : "";
      const toPath = typeof input.to_path === "string" ? input.to_path.trim() : "";
      const description = typeof input.description === "string" ? input.description.trim() : "";
      if (!fromPath || !toPath || !description) throw new Error("from_path, to_path, and description are required.");
      const result = await addValidatedDraftOperation(context, proposalDraft, description, {
        path: toPath,
        fromPath,
        operation: "rename",
        proposedCode: "",
        explanation: description.slice(0, 500),
      });
      status = "completed";
      return result;
    }
    if (name === "delete_project_file") {
      enforceUserRateLimit(context.userId, "file_write");
      if (!canWriteWorkspace(access.role)) {
        status = "denied";
        throw new Error("Your workspace role is read-only; Antigravity can inspect but cannot prepare changes.");
      }
      const description = typeof input.description === "string" ? input.description.trim() : "";
      if (!path || !description) throw new Error("path and description are required.");
      const result = await addValidatedDraftOperation(context, proposalDraft, description, {
        path,
        operation: "delete",
        proposedCode: "",
        explanation: description.slice(0, 500),
      });
      status = "completed";
      return result;
    }
    status = "denied";
    throw new Error(`Antigravity project tool "${name}" is not available.`);
  } finally {
    await recordGovernanceAudit({
      userId: context.userId,
      workspaceId: access?.workspaceId ?? context.workspaceId,
      action: `antigravity.tool.${name}`,
      resourceType: "antigravity_project_tool",
      resourceId,
      status,
      metadata: { projectId: context.projectId, sessionId: context.sessionId },
    });
  }
}
