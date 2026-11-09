import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { providerManager } from "../src/ai/provider-manager";
import { createIndependentAgentRuntime } from "../src/independent-agent/runtime-core";
import { createIndependentAgentTools, ensureAgentWorkspace } from "../src/independent-agent/tools";
import { redactIndependentAgentText } from "../src/independent-agent/security";
import { readWorkspaceFile, writeWorkspaceFile } from "../src/workspace/local-workspace";
import type { IndependentAgentSessionState } from "../src/independent-agent/types";

const task = "Inspect this temporary project, create agent-smoke-result.txt containing exactly LIVE_PROVIDER_SMOKE_OK, then read it back to verify it. Do not change any other file.";
const root = await mkdtemp(path.join(os.tmpdir(), "pix-independent-live-smoke-"));
process.env.COSMIC_WORKSPACE_ROOT = root;
const ownerId = "independent-agent-smoke";
const projectId = "temporary-project";

try {
  const modelCandidates = providerManager.getModels()
    .filter((model) => model.enabled && model.provider !== "antigravity")
    .map((model) => ({ model, provider: providerManager.getProviderForModel(model.id) }))
    .filter(({ provider }) => provider.healthCheck().available);
  if (!modelCandidates.length) {
    throw new Error("No enabled, healthy real AI provider is available in this API process.");
  }
  console.log(`Available live-smoke models: ${modelCandidates.map(({ model, provider }) => `${provider.id}/${model.id}`).join(", ")}`);
  const availableModel = modelCandidates.find(({ model }) => model.id === "gemini-2.5-flash")
    ?? modelCandidates.find(({ provider }) => provider.id !== "gemini")
    ?? modelCandidates[1]
    ?? modelCandidates[0]!;

  await ensureAgentWorkspace(ownerId, projectId);
  await writeWorkspaceFile(ownerId, projectId, "README.md", "# Temporary live smoke project\nCreate the requested result file and verify it.\n");

  const timestamp = new Date().toISOString();
  const session: IndependentAgentSessionState = {
    id: "independent-agent-live-smoke",
    ownerId,
    workspaceOwnerId: ownerId,
    projectId,
    task,
    status: "running",
    model: availableModel.model.id,
    provider: availableModel.provider.id,
    createdAt: timestamp,
    updatedAt: timestamp,
    iteration: 0,
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    changedFiles: [],
    events: [],
    eventSequence: 0,
    transcript: [],
    fileBaselines: {},
  };
  const runtimeEvents: string[] = [];
  const tools = createIndependentAgentTools({
    session,
    assertWorkspaceAccess: async () => undefined,
    emit: (type) => runtimeEvents.push(type),
  });
  const runtime = createIndependentAgentRuntime({
    sessionId: session.id,
    userId: ownerId,
    modelId: availableModel.model.id,
    provider: availableModel.provider,
    tools,
  });
  const deadline = setTimeout(() => runtime.abort("Live-provider smoke timed out."), 100_000);
  deadline.unref();
  try {
    const result = await runtime.run(task);
    if (result.status !== "completed") {
      const detail = result.error?.message ?? result.outputText;
      throw new Error(`The real-provider Cline run ended as ${result.status}${detail ? `: ${redactIndependentAgentText(detail).slice(0, 500)}` : ""}.`);
    }
  } finally {
    clearTimeout(deadline);
  }

  const actual = await readWorkspaceFile(ownerId, projectId, "agent-smoke-result.txt");
  if (actual.content !== "LIVE_PROVIDER_SMOKE_OK") {
    throw new Error("The real provider did not create the exact expected file contents.");
  }
  if (!runtimeEvents.includes("file_changed") || !session.changedFiles.some((file) => file.path === "agent-smoke-result.txt")) {
    throw new Error("The real-provider run did not produce an actual file-change record.");
  }
  console.log(`Live smoke passed with ${availableModel.provider.id}/${availableModel.model.id}; a real Cline run created and verified the file in a temporary workspace.`);
} catch (error) {
  console.error(redactIndependentAgentText(error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
} finally {
  await rm(root, { recursive: true, force: true });
}
