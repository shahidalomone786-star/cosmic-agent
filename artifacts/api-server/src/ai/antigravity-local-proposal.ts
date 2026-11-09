import type { AiChatResponse, AiProvider } from "./ai-provider";
import { createLocalProposal, reviewLocalProposal, validateLocalProposal } from "../workspace/local-proposal";

export type AntigravityLocalOperation = {
  path: string;
  fromPath?: string;
  operation: "create" | "edit" | "delete" | "rename";
  proposedCode: string;
  explanation: string;
};

const staticProposalProvider: AiProvider = {
  id: "gemini",
  chat: async (): Promise<AiChatResponse> => {
    throw new Error("The Antigravity proposal adapter must be replaced per call.");
  },
  stream: async () => {
    throw new Error("The Antigravity proposal adapter does not stream.");
  },
  getModels: () => [],
  healthCheck: () => ({ available: true, configured: true, message: "Approval-gated proposal adapter." }),
};

export async function createAntigravityLocalProposal(
  userId: string,
  projectId: string,
  request: string,
  files: AntigravityLocalOperation[],
) {
  const provider = proposalProvider(JSON.stringify({
    summary: request.slice(0, 500),
    explanation: "Antigravity prepared this change for explicit review. Nothing has been written.",
    risk: "LOW",
    plan: ["Review the complete proposed file operation.", "Apply only after explicit user approval."],
    validationPlan: ["Run the existing local validation after approval.", "Confirm the approved workspace contents."],
    files,
  }));
  const result = await createLocalProposal(
    provider,
    "antigravity-proposal",
    userId,
    projectId,
    request,
    files.flatMap((file) => file.fromPath ? [file.fromPath, file.path] : [file.path]),
  );
  if (!reviewLocalProposal(result.proposal, result.inspection).approved) throw new Error("The proposal failed the existing workspace review gate.");
  if (!validateLocalProposal(result.proposal).approved) throw new Error("The proposal failed the existing workspace safety gate.");
  return result;
}

function proposalProvider(content: string): AiProvider {
  return {
    ...staticProposalProvider,
    chat: async (): Promise<AiChatResponse> => ({
      id: "antigravity-proposal",
      model: "antigravity-proposal",
      provider: "gemini",
      content,
    }),
  };
}