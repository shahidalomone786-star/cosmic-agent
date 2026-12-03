import { Router, type IRouter, type Response } from "express";
import { AgentToolError, beginProposalValidation, ensureAgentSessionsReady, getAgentSession, getAgentSessionForProposal, getAgentToolDefinitions, isCodingRequest, persistAgentSession, requestAgentTool, recordAgentValidation, recordServerToolTrace, runAgentSession, type AgentRunInput } from "../ai/agent-runtime";
import { isInformationalRequest } from "../ai/coding-intent";
import type { AiChatMessage, AiToolChoice, AiToolDefinition } from "../ai/ai-provider";
import {
  DEFAULT_FLAGSHIP_MODEL_ID,
  DEFAULT_WORKHORSE_MODEL_ID,
  FREE_CODING_MODEL_REGISTRY,
  getFreeCodingModel,
  SendAiMessageBody,
  SendAiMessageResponse,
  ListAiModelsResponse,
  RefreshAiModelsResponse,
  ListAiProviderStatusesResponse,
  GetAiResourcesResponse,
} from "@workspace/api-zod";
import { providerManager } from "../ai/provider-manager";
import {
  enrichModelsWithAvailability,
  getCatalogHealthSummary,
  probeModelAvailability,
} from "../ai/model-health-service";
import { AntigravityProvider, type AntigravityTraceEvent, type AntigravityStatusTransition } from "../ai/antigravity-provider";
import { GroqProviderError } from "../ai/groq-provider";
import { retrieveRepositoryContext, type RepositoryContextResult, type RepositoryRef } from "../repository/github-provider";
import { CreateChangeProposalBody, CreateChangeProposalResponse } from "@workspace/api-zod";
import { createChangeProposal, ProposalError, type ChangeProposal } from "../ai/change-proposal";
import { commitProposal, executeProposal, getCommitReview, getPushReview, getRegisteredProposal, markProposalValidated, pushProposal, registerProposal, rejectAppliedProposal, undoProposal, stageProposal, PatchExecutionError } from "../repository/patch-executor";
import { GitHubWriteProviderError } from "../repository/github-write-provider";
import { KeyVaultDisabledError } from "../keys/key-vault-crypto";
import {
  PlatformKeysDisabledError,
  resolveKeySource,
  UserKeysExhaustedError,
} from "../keys/user-key-pool";
import { redactSecrets, redactSecretsInObject } from "../lib/redact-secrets";
import { executeWorkerTool, getWorkerContext, validateWorkerReport, workerReportSchema, workerToolRequestSchema } from "../ai/worker-runtime";
import { getGitHubResourceStatus } from "../repository/github-resource-manager";
import { getContextResourceStatus, RETRY_CONTEXT_CHARS } from "../repository/context-manager";
import { reviewProposal, reviewRequestSchema } from "../ai/reviewer-runtime";
import { validateAppliedProposal } from "../ai/validator-runtime";
import { approveProposal, ApprovalGateError, approvalRequestSchema } from "../ai/approval-gate";
import { requireAuthenticatedUser } from "../middlewares/auth-middleware";
import { recordLocalLifecycle, recordLocalValidation } from "../workspace/local-session";
import { validateLocalWorkspace } from "../workspace/local-validation";
import { resolveWorkspaceAccess } from "../ruflo/phase13-governance";
import { rufloSessionStore } from "../ruflo/database-session-store";
import { executeAntigravityProjectTool, finalizeAntigravityProposalDraft, type AntigravityWorkspaceContext } from "../ai/antigravity-bridge";
import { AntigravityProposalDraft, type AntigravityProposalHistoryEntry } from "../ai/antigravity-proposal-draft";
import { AgentSessionDeduplicator } from "../ai/agent-session-dedup";

const router: IRouter = Router();

function buildAntigravityProposalHistory(
  activities: Array<{ kind: string; metadata: Record<string, unknown> }>,
): AntigravityProposalHistoryEntry[] {
  const revisions = activities.flatMap((activity) => {
    if (activity.kind !== "antigravity_tool_call") return [];
    const result = activity.metadata.result;
    if (!result || typeof result !== "object") return [];
    const revision = (result as Record<string, unknown>).revision;
    if (!revision || typeof revision !== "object") return [];
    const candidate = revision as Record<string, unknown>;
    if (
      typeof candidate.revision !== "number"
      || typeof candidate.path !== "string"
      || !["create", "edit", "delete", "rename"].includes(String(candidate.operation))
    ) return [];
    return [{
      revision: candidate.revision,
      path: candidate.path,
      operation: candidate.operation as AntigravityProposalHistoryEntry["operation"],
      ...(typeof candidate.fromPath === "string" ? { fromPath: candidate.fromPath } : {}),
      ...(typeof candidate.replacesRevision === "number" ? { replacesRevision: candidate.replacesRevision } : {}),
    }];
  });
  const supersededBy = new Map<number, number>();
  for (const revision of revisions) {
    if (revision.replacesRevision !== undefined) {
      supersededBy.set(revision.replacesRevision, revision.revision);
    }
  }
  return revisions.map((revision) => {
    let latestRevision = revision.revision;
    while (supersededBy.has(latestRevision)) latestRevision = supersededBy.get(latestRevision)!;
    return {
      ...revision,
      status: latestRevision === revision.revision ? "included" : "superseded",
      ...(latestRevision !== revision.revision ? { supersededBy: latestRevision } : {}),
    };
  });
}
router.use(async (_req, _res, next) => {
  await ensureAgentSessionsReady();
  next();
});
const agentSessionDeduplicator = new AgentSessionDeduplicator();
const anonymousChatUsage = new Map<string, number>();

async function runIdempotentAgentSession(provider: Parameters<typeof runAgentSession>[0], input: AgentRunInput) {
  return agentSessionDeduplicator.run(input, () => runAgentSession(provider, input));
}

function ownedProposal(proposalId: string, userId: string | undefined, res: Response) {
  const registered = getRegisteredProposal(proposalId);
  if (!registered || (registered.ownerId && registered.ownerId !== userId)) {
    res.status(404).json({ error: "Proposal not found.", code: "not_found" });
    return undefined;
  }
  return registered;
}
router.use((req, res, next) => {
  if (!req.path.startsWith("/ai/")) {
    next();
    return;
  }
  if (req.path === "/ai/models" || req.path === "/ai/models/health" || req.path === "/ai/resources" || req.path === "/ai/chat/stream" || req.path === "/chat/stream" || req.originalUrl.startsWith("/api/ai/chat/stream")) {
    next();
    return;
  }
  if (requireAuthenticatedUser(req, res)) next();
});

router.use("/ai/agent", (_req, res) => {
  res.status(403).json({
    error: "Incomplete agent — maybe available in the future.",
    code: "agent_disabled",
  });
});

router.get("/ai/agent/tools", (_req, res) => {
  res.json(getAgentToolDefinitions());
});

router.post("/ai/agent/sessions/:sessionId/tools", async (req, res) => {
  const session = getAgentSession(req.params.sessionId);
  if (!session || session.ownerId !== req.authUser?.id) { res.status(404).json({ error: "Agent session not found.", code: "not_found" }); return; }
  const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
  const input = req.body?.input && typeof req.body.input === "object" ? req.body.input as Record<string, unknown> : {};
  if (!name) { res.status(400).json({ error: "A registered tool name is required.", code: "invalid_input" }); return; }
  try { res.json(await requestAgentTool(providerForSession(req.params.sessionId), req.params.sessionId, name, input)); }
  catch (error) {
    if (error instanceof AgentToolError) { res.status(["approval_required", "permission_denied"].includes(error.code) ? 403 : error.code === "timeout" ? 504 : 400).json({ error: error.message, code: error.code }); return; }
    sendProviderError(res, error);
  }
});

router.get("/ai/agent/sessions/:sessionId/workers/:role/context", (req, res) => {
  const session = getAgentSession(req.params.sessionId);
  if (!session || session.ownerId !== req.authUser?.id) { res.status(404).json({ error: "Agent session not found.", code: "not_found" }); return; }
  const role = req.params.role === "frontend" || req.params.role === "backend" || req.params.role === "validator" ? req.params.role : undefined;
  if (!role) {
    res.status(400).json({ error: "Worker role must be frontend, backend, or validator.", code: "invalid_input" });
    return;
  }
  const assignedFiles = Array.isArray(req.query.files)
    ? req.query.files.filter((file): file is string => typeof file === "string")
    : typeof req.query.files === "string" ? [req.query.files] : [];
  const context = getWorkerContext(req.params.sessionId, role, assignedFiles);
  if (!context) {
    res.status(404).json({ error: "Agent session not found.", code: "not_found" });
    return;
  }
  res.json(context);
});

router.post("/ai/agent/sessions/:sessionId/workers/:role/tools", async (req, res) => {
  const session = getAgentSession(req.params.sessionId);
  if (!session || session.ownerId !== req.authUser?.id) { res.status(404).json({ error: "Agent session not found.", code: "not_found" }); return; }
  const role = req.params.role;
  if (role !== "frontend" && role !== "backend" && role !== "reviewer" && role !== "validator") {
    res.status(400).json({ error: "Role must be frontend, backend, reviewer, or validator.", code: "invalid_input" });
    return;
  }
  const parsed = workerToolRequestSchema.safeParse({ role, name: req.body?.name, input: req.body?.input });
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid worker tool request.", code: "invalid_input" });
    return;
  }
  try {
    const result = await executeWorkerTool(providerForSession(req.params.sessionId), req.params.sessionId, parsed.data.role, parsed.data.name, parsed.data.input);
    const session = getAgentSession(req.params.sessionId);
    const trace = session?.toolTraces.at(-1);
    res.json({ result, toolCallId: trace?.toolCallId, traceStatus: trace?.status });
  } catch (error) {
    if (error instanceof AgentToolError) {
      res.status(["permission_denied", "approval_required"].includes(error.code) ? 403 : error.code === "timeout" ? 504 : 400)
        .json({ error: error.message, code: error.code });
      return;
    }
    sendProviderError(res, error);
  }
});

router.post("/ai/agent/reviews", (req, res) => {
  const parsed = reviewRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Review request failed schema validation.", code: "invalid_review", issues: parsed.error.issues.slice(0, 8) });
    return;
  }
  res.json(reviewProposal(parsed.data));
});

router.post("/ai/agent/worker-reports", (req, res) => {
  const parsed = workerReportSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Worker report failed schema validation.", code: "invalid_report", issues: parsed.error.issues.slice(0, 8) });
    return;
  }
  res.json(validateWorkerReport(parsed.data));
});

router.post("/ai/agent/sessions", async (req, res) => {
  const body = req.body as Partial<AgentRunInput> & { projectId?: unknown };
  const task = typeof body.task === "string" ? body.task.trim() : "";
  const model = typeof body.model === "string" ? body.model.trim() : "";
  const paths = Array.isArray(body.paths) ? body.paths.filter((path): path is string => typeof path === "string") : [];
  if (!task || !model) {
    res.status(400).json({ error: "An agent task and approved model are required.", code: "invalid_request" });
    return;
  }
  try {
      await providerManager.refreshGatewayModels();
      const selectedProvider = providerManager.getProviderForModel(model);
      if (selectedProvider.id === "antigravity") {
        res.status(400).json({ error: "Antigravity runs only through its isolated interaction endpoint.", code: "antigravity_isolated" });
        return;
      }
      const projectId = typeof body.projectId === "string" && body.projectId.trim() ? body.projectId.trim() : "default";
      const workspace = req.authUser ? await resolveWorkspaceAccess(req.authUser.id, projectId) : undefined;
      if (req.authUser && !workspace) {
        res.status(404).json({ error: "Workspace project not found.", code: "workspace_not_found" });
        return;
      }
      const runInput: AgentRunInput = { task, model, repository: body.repository, paths, ownerId: req.authUser?.id, workspace: workspace ? { userId: workspace.ownerId, projectId: workspace.projectId } : undefined };
      const started = agentSessionDeduplicator.start(runInput, (onSessionReady) => runAgentSession(selectedProvider, runInput, onSessionReady));
      const session = started.session;
      if (!session) {
        const completed = await started.promise;
        res.status(201).json(completed);
        return;
      }
      void started.promise.catch((error) => {
        req.log.error({ err: error, sessionId: session.id }, "Normal Agent background session failed");
      });
      try {
        await persistAgentSession(session);
      } catch (error) {
        req.log.error({ err: error, sessionId: session.id }, "Normal Agent session could not be persisted before returning");
      }
      res.status(201).json(session);
  } catch (error) {
    if (error instanceof AgentToolError) {
      res.status(error.code === "approval_required" ? 403 : 400).json({ error: error.message, code: error.code });
      return;
    }
    sendProposalError(res, error);
  }
});

router.get("/ai/agent/sessions/:sessionId", (req, res) => {
  const session = getAgentSession(req.params.sessionId);
  if (!session || session.ownerId !== req.authUser?.id) {
    res.status(404).json({ error: "Agent session not found.", code: "not_found" });
    return;
  }
  res.json(session);
});

router.get("/models", async (_req, res): Promise<void> => {
  res.json({
    models: FREE_CODING_MODEL_REGISTRY,
    defaults: {
      flagship: DEFAULT_FLAGSHIP_MODEL_ID,
      workhorse: DEFAULT_WORKHORSE_MODEL_ID,
      chat: DEFAULT_WORKHORSE_MODEL_ID,
      agent: DEFAULT_WORKHORSE_MODEL_ID,
      ruflo: DEFAULT_FLAGSHIP_MODEL_ID,
      antigravity: DEFAULT_FLAGSHIP_MODEL_ID,
      eren: DEFAULT_WORKHORSE_MODEL_ID,
    },
  });
});

router.get("/ai/models", async (req, res): Promise<void> => {
  await providerManager.refreshGatewayModels();
  const enriched = await enrichModelsWithAvailability(
    providerManager.getModels(),
    req.authUser?.id,
  );
  res.json(ListAiModelsResponse.parse(enriched));
});

router.post("/ai/models/refresh", async (req, res): Promise<void> => {
  await providerManager.refreshGatewayModels(true);
  const enriched = await enrichModelsWithAvailability(
    providerManager.getModels(),
    req.authUser?.id,
  );
  res.json(RefreshAiModelsResponse.parse(enriched));
});

router.get("/ai/models/health", async (req, res): Promise<void> => {
  await providerManager.refreshGatewayModels();
  const summary = await getCatalogHealthSummary(req.authUser?.id);
  res.json(summary);
});

router.post("/ai/models/probe", async (req, res): Promise<void> => {
  const modelId =
    typeof req.body?.modelId === "string" && req.body.modelId.trim()
      ? req.body.modelId.trim()
      : undefined;
  const livePing = req.body?.livePing !== false;
  const result = await probeModelAvailability({
    ownerId: req.authUser?.id,
    modelId,
    livePing,
  });
  res.json(result);
});

router.get("/ai/providers/status", async (_req, res): Promise<void> => {
  await providerManager.refreshGatewayModels();
  res.json(ListAiProviderStatusesResponse.parse(providerManager.getGatewayStatuses()));
});

router.post("/ai/antigravity/interactions", async (req, res) => {
  const user = req.authUser;
  if (!user) {
    res.status(401).json({ error: "Authentication required.", code: "unauthorized" });
    return;
  }
  const task = typeof req.body?.task === "string" ? req.body.task.trim() : "";
  if (!task) {
    res.status(400).json({ error: "An Antigravity task is required.", code: "invalid_request" });
    return;
  }
  const projectId = typeof req.body?.projectId === "string" && req.body.projectId.trim()
    ? req.body.projectId.trim()
    : "default";
  const workspace = await resolveWorkspaceAccess(user.id, projectId);
  if (!workspace) {
    res.status(404).json({ error: "Workspace project not found or not shared with this account.", code: "workspace_not_found" });
    return;
  }
  const requestedModelRaw = typeof req.body?.model === "string" ? req.body.model.trim() : "";
  const resolvedAntigravityModel = requestedModelRaw
    ? getFreeCodingModel(requestedModelRaw)?.id ?? requestedModelRaw
    : "antigravity-preview-09-2026";
  const session = await rufloSessionStore.createSession(user.id, { goal: task });
  await rufloSessionStore.updateSessionStatus(user.id, session.id, "active");
  await rufloSessionStore.createActivity(user.id, {
    sessionId: session.id,
    kind: "antigravity_model",
    message: `Antigravity session configured with ${resolvedAntigravityModel}.`,
    metadata: { requestedModel: resolvedAntigravityModel, executionAgent: "antigravity-preview-09-2026" },
  });
  const provider = providerManager.getProvider("antigravity");
  if (!(provider instanceof AntigravityProvider)) {
    res.status(503).json({ error: "Antigravity is unavailable.", code: "provider_unavailable" });
    return;
  }
  const bridgeContext: AntigravityWorkspaceContext = {
    userId: user.id,
    projectId: workspace.projectId,
    workspaceId: workspace.workspaceId,
    sessionId: session.id,
  };
  const proposalDraft = new AntigravityProposalDraft();
  const run = async () => {
    try {
      const result = await provider.runInteraction({
        input: task,
        ownerId: user.id,
        workspace: bridgeContext,
        onFunctionCall: async (call) => {
          const inputSummary = redactSecrets(JSON.stringify(call.arguments)).slice(0, 4_000);
          await rufloSessionStore.createActivity(user.id, {
            sessionId: session.id,
            kind: "antigravity_tool_call",
            message: `Antigravity called ${call.name}.`,
            metadata: redactSecretsInObject({ tool: call.name, callId: call.callId, projectId: workspace.projectId, input: call.arguments, status: "started" }),
          });
          try {
            const toolResult = await executeAntigravityProjectTool(bridgeContext, call.name, call.arguments, proposalDraft);
            await rufloSessionStore.createActivity(user.id, {
              sessionId: session.id,
              kind: "antigravity_tool_call",
              message: `Antigravity completed ${call.name}.`,
              metadata: redactSecretsInObject({ tool: call.name, callId: call.callId, projectId: workspace.projectId, inputSummary, result: toolResult, status: "completed" }),
            });
            return toolResult;
          } catch (error) {
            const message = redactSecrets(error instanceof Error ? error.message : "The Antigravity project tool failed safely.");
            await rufloSessionStore.createActivity(user.id, {
              sessionId: session.id,
              kind: "antigravity_tool_call",
              message: `Antigravity ${call.name} failed safely.`,
              metadata: { tool: call.name, callId: call.callId, projectId: workspace.projectId, inputSummary, status: "failed", error: message },
            }).catch(() => undefined);
            return { ok: false, error: message, projectId: workspace.projectId };
          }
        },
        onStatus: async (transition: AntigravityStatusTransition) => {
          await rufloSessionStore.createActivity(user.id, {
            sessionId: session.id,
            kind: "antigravity_status",
            message: `Antigravity status: ${transition.status}`,
            metadata: { transition },
          });
        },
        onStep: async (step: AntigravityTraceEvent) => {
          const cleanStep = redactSecretsInObject(step);
          await rufloSessionStore.createActivity(user.id, {
            sessionId: session.id,
            kind: "antigravity_trace",
            message: cleanStep.summary,
            metadata: { trace: cleanStep },
          });
        },
      });
      if (result.status === "completed") {
        const proposal = await finalizeAntigravityProposalDraft(bridgeContext, proposalDraft, task);
        if (proposal) {
          await rufloSessionStore.createActivity(user.id, {
            sessionId: session.id,
            kind: "antigravity_proposal",
            message: `Consolidated proposal ${proposal.proposalId} is waiting for explicit approval.`,
            metadata: {
              projectId: workspace.projectId,
              proposalId: proposal.proposalId,
              status: "waiting_approval",
              proposal,
              history: proposalDraft.getHistory(),
            },
          });
        }
      }
      await rufloSessionStore.createActivity(user.id, {
        sessionId: session.id,
        kind: "antigravity_result",
        message: "Antigravity produced a final result.",
        metadata: redactSecretsInObject({
          interactionId: result.interactionId,
          output: result.output,
          usage: result.usage ?? null,
          rawUsage: result.rawUsage ?? null,
        }),
      });
      await rufloSessionStore.createActivity(user.id, {
        sessionId: session.id,
        kind: "antigravity_usage",
        message: "Antigravity usage recorded.",
        metadata: {
          interactionId: result.interactionId,
          requestCount: 1,
          usage: result.usage ?? null,
          rawUsage: result.rawUsage ?? null,
          costStatus: "unknown",
          billing: "Antigravity metering is reported separately by Google; no exact dollar amount was returned by this interaction.",
        },
      });
      await rufloSessionStore.updateSessionStatus(user.id, session.id, "completed");
    } catch (error) {
      const safeErrMsg = redactSecrets(error instanceof Error ? error.message : "Antigravity failed inside its isolated sandbox.");
      const safeDetail = error instanceof GroqProviderError && error.providerDetail ? redactSecrets(error.providerDetail) : undefined;
      await rufloSessionStore.createActivity(user.id, {
        sessionId: session.id,
        kind: "antigravity_error",
        message: safeErrMsg,
        metadata: {
          code: error instanceof UserKeysExhaustedError
            ? error.code
            : error instanceof PlatformKeysDisabledError || error instanceof KeyVaultDisabledError
              ? error.code
              : error instanceof GroqProviderError
                ? error.code
                : "temporary_failure",
          error: safeErrMsg,
          providerDetail: safeDetail,
        },
      }).catch(() => undefined);
      await rufloSessionStore.updateSessionStatus(user.id, session.id, "failed").catch(() => undefined);
    }
  };
  void run();
  res.status(202).json({ sessionId: session.id, status: "in_progress" });
});

router.get("/ai/antigravity/interactions/:sessionId/trace", async (req, res) => {
  const user = req.authUser;
  if (!user) {
    res.status(401).json({ error: "Authentication required.", code: "unauthorized" });
    return;
  }
  try {
    const session = await rufloSessionStore.getSession(user.id, req.params.sessionId);
    if (!session) {
      res.status(404).json({ error: "Antigravity interaction session not found.", code: "not_found" });
      return;
    }
    const activities = await rufloSessionStore.listActivities(user.id, session.id);
    const resultActivity = [...activities].reverse().find((activity) => activity.kind === "antigravity_result");
    const errorActivity = [...activities].reverse().find((activity) => activity.kind === "antigravity_error");
    const proposalActivity = [...activities].reverse().find((activity) => activity.kind === "antigravity_proposal");
    const draftHistory = buildAntigravityProposalHistory(activities);
    const proposalMetadata = proposalActivity?.metadata ?? {};
    const resultMetadata = resultActivity?.metadata ?? {};
    const errorMetadata = errorActivity?.metadata ?? {};
      const modelActivity = [...activities].reverse().find((activity) => activity.kind === "antigravity_model");
      const modelMetadata = modelActivity?.metadata ?? {};
      res.json(redactSecretsInObject({
        session,
        model: typeof modelMetadata.requestedModel === "string" ? modelMetadata.requestedModel : "antigravity-preview-09-2026",
        executionAgent: typeof modelMetadata.executionAgent === "string" ? modelMetadata.executionAgent : "antigravity-preview-09-2026",
        statusTransitions: activities
          .filter((activity) => activity.kind === "antigravity_status")
          .map((activity) => activity.metadata.transition)
          .filter(Boolean),
        steps: activities
          .filter((activity) => activity.kind === "antigravity_trace")
          .map((activity) => activity.metadata.trace)
          .filter(Boolean),
        bridgeCalls: activities
          .filter((activity) => activity.kind === "antigravity_tool_call")
          .map((activity) => activity.metadata)
          .filter(Boolean),
        proposal: proposalMetadata.proposal,
        proposalStatus: typeof proposalMetadata.status === "string"
          ? proposalMetadata.status
          : draftHistory.length
            ? session.status === "active" ? "drafting" : "not_finalized"
            : undefined,
        proposalHistory: Array.isArray(proposalMetadata.history) ? proposalMetadata.history : draftHistory,
        projectId: activities
          .map((activity) => activity.metadata.projectId)
          .find((value): value is string => typeof value === "string"),
        interactionId: typeof resultMetadata.interactionId === "string" ? resultMetadata.interactionId : undefined,
        output: typeof resultMetadata.output === "string" ? resultMetadata.output : "",
        usage: resultMetadata.usage ?? undefined,
      error: typeof errorMetadata.error === "string" ? {
        code: typeof errorMetadata.code === "string" ? errorMetadata.code : "temporary_failure",
        message: errorMetadata.error,
        ...(typeof errorMetadata.providerDetail === "string" ? { providerDetail: errorMetadata.providerDetail } : {}),
      } : undefined,
    }));
  } catch (error) {
    res.status(503).json({ error: redactSecrets(error instanceof Error ? error.message : "Antigravity trace could not be read."), code: "trace_unavailable" });
  }
});

router.get("/ai/resources", async (req, res) => {
  const emptyStatus = {
    configured: 0,
    available: 0,
    keys: [] as Array<{
      id: string;
      status: "available" | "rate_limited" | "temporarily_failed" | "unavailable";
      cooldownUntil?: number;
      rateLimitCount: number;
    }>,
  };
  const providerOrder = ["groq", "gemini", "nvidia", "openai", "anthropic"] as const;
  const managers = await Promise.all(
    providerOrder.map((provider) => resolveKeySource(req.authUser?.id, provider).catch(() => null)),
  );
  const statuses = managers.map((manager) => (manager ? manager.getStatus() : emptyStatus));
  const activeProviders = providerOrder.filter((_, idx) => (statuses[idx]?.configured ?? 0) > 0);
  const keyStatus = {
    configured: statuses.reduce((acc, s) => acc + s.configured, 0),
    available: statuses.reduce((acc, s) => acc + s.available, 0),
    keys: statuses.flatMap((s) => s.keys),
  };
  const github = getGitHubResourceStatus();
  res.json(GetAiResourcesResponse.parse({
    ai: {
      provider: activeProviders.length > 0 ? activeProviders.join(" + ") : "groq + gemini",
      status: keyStatus.available > 0 ? "healthy" : keyStatus.configured > 0 ? "limited" : "unavailable",
      configuredKeyCount: keyStatus.configured,
      availableKeyCount: keyStatus.available,
      keys: keyStatus.keys.map(({ id, status, cooldownUntil, rateLimitCount }) => ({ id, status, cooldownUntil, rateLimitCount })),
    },
    github,
    context: getContextResourceStatus(),
  }));
});

router.post("/ai/change-proposal", async (_req, res) => {
  res.status(403).json({
    error: "Incomplete agent — maybe available in the future.",
    code: "agent_disabled",
  });
});
router.post("/ai/change-proposal-disabled", async (req, res) => {
  const parsed = CreateChangeProposalBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Select readable repository files and describe the change you want to preview.", code: "invalid_request" });
    return;
  }

  try {
    await providerManager.refreshGatewayModels();
    const provider = providerManager.getProviderForModel(parsed.data.model);
    if (provider.id === "antigravity") {
      res.status(400).json({ error: "Antigravity cannot access repository context or create change proposals.", code: "antigravity_isolated" });
      return;
    }
    const proposal = await createChangeProposal(
      provider,
      parsed.data.model,
      parsed.data.request,
      parsed.data.repositoryContext.repository as RepositoryRef,
      parsed.data.repositoryContext.paths,
    );
    registerProposal(proposal, parsed.data.repositoryContext.repository as RepositoryRef, provider.id, undefined, req.authUser?.id, undefined);
    res.json(CreateChangeProposalResponse.parse(proposal));
  } catch (error) {
    sendProposalError(res, error);
  }
});

router.post("/ai/change-proposal/execute", async (req, res) => {
  const proposalId = typeof req.body?.proposalId === "string" ? req.body.proposalId.trim() : "";
  const approvalId = typeof req.body?.approvalId === "string" ? req.body.approvalId.trim() : "";
  if (!proposalId) { res.status(400).json({ error: "Approval requires a valid proposal.", code: "invalid_proposal" }); return; }
  const owned = ownedProposal(proposalId, req.authUser?.id, res);
  if (!owned) return;
  try {
    const result = await executeProposal(proposalId, approvalId);
    const registered = owned;
    if (registered?.workspaceRoot) {
      recordLocalLifecycle(proposalId, "validating", "The approved local project is being checked before Preview.");
      const validation = await validateLocalWorkspace(registered.workspaceRoot, registered.proposal);
      if (validation.status !== "pass") {
        await rejectAppliedProposal(proposalId);
        recordLocalValidation(proposalId, false, validation.summary);
        res.json({ ...result, status: "validation_failed", message: `${validation.summary} Changes were rolled back; a new proposal and approval are required.`, canUndo: false, validation });
        return;
      }
      markProposalValidated(proposalId, true);
      recordLocalValidation(proposalId, true, validation.summary);
      res.json({ ...result, typecheck: validation.checks.find((check) => check.name === "typecheck")?.status ?? "pass", build: validation.checks.find((check) => check.name === "build")?.status ?? "pass", message: "Approved local operations passed deterministic validation. Nothing has been committed or pushed.", validation });
      return;
    }
    const session = beginProposalValidation(proposalId);
    if (!session) {
      await rejectAppliedProposal(proposalId);
      res.status(422).json({ error: "The applied proposal could not be handed to the validator.", code: "validation_failed" });
      return;
    }
    const validation = await validateAppliedProposal(
      providerManager.getProvider(getRegisteredProposal(proposalId)?.provider ?? "groq"),
      proposalId,
    );
    if (validation.status !== "pass") {
      await rejectAppliedProposal(proposalId);
      recordAgentValidation(proposalId, { status: "validation_failed", message: validation.summary });
      res.json({
        ...result,
        status: "validation_failed",
        typecheck: validation.checks.find((check) => check.name === "typecheck")?.status ?? "not-verified",
        build: validation.checks.find((check) => check.name === "build")?.status ?? "not-verified",
        message: `${validation.summary} Changes were rolled back; a new proposal and approval are required.`,
        canUndo: false,
        validation,
      });
      return;
    }
    markProposalValidated(proposalId, true);
    recordAgentValidation(proposalId, { status: "applied", message: validation.summary });
    res.json({
      ...result,
      typecheck: "pass",
      build: "pass",
      message: "Changes applied locally and passed deterministic validation. Nothing has been committed or pushed.",
      validation,
    });
  } catch (error) {
    sendExecutionError(res, error);
  }
});

router.post("/ai/change-proposal/approve", (req, res) => {
  const parsed = approvalRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Approval requires a valid proposal.", code: "invalid_approval" });
    return;
  }
  const proposalId = parsed.data.proposalId.trim();
  const userId = req.authUser?.id;
  if (!userId) return;
  const session = getAgentSessionForProposal(proposalId);
  const registered = ownedProposal(proposalId, userId, res);
  if (!registered) {
    return;
  }
  try {
     const approval = approveProposal(registered.proposal, registered.repository, userId, undefined, parsed.data.action, session?.id ?? registered.sessionId);
     if (parsed.data.action === "apply") recordLocalLifecycle(proposalId, "applying", "Approval recorded. No other write path is authorized.");
     res.json(approval);
  } catch (error) {
    if (error instanceof ApprovalGateError) {
      res.status(400).json({ error: error.message, code: error.code });
      return;
    }
    res.status(400).json({ error: "Approval could not be recorded.", code: "invalid_approval" });
  }
});

router.post("/ai/change-proposal/undo", async (req, res) => {
  const proposalId = typeof req.body?.proposalId === "string" ? req.body.proposalId.trim() : "";
  if (!proposalId) { res.status(400).json({ error: "Undo requires a valid proposal.", code: "invalid_proposal" }); return; }
  if (!ownedProposal(proposalId, req.authUser?.id, res)) return;
  try {
    await undoProposal(proposalId);
    res.json({ status: "undone", proposalId, message: "The exact pre-apply contents were restored locally." });
  } catch (error) {
    sendExecutionError(res, error);
  }
});

router.post("/ai/change-proposal/commit-review", async (req, res) => {
  const proposalId = typeof req.body?.proposalId === "string" ? req.body.proposalId.trim() : "";
  if (!proposalId) { res.status(400).json({ error: "Commit review requires a valid proposal.", code: "invalid_proposal" }); return; }
  if (!ownedProposal(proposalId, req.authUser?.id, res)) return;
  try { res.json(await getCommitReview(proposalId)); } catch (error) { sendExecutionError(res, error); }
});

router.post("/ai/change-proposal/commit", async (req, res) => {
  const proposalId = typeof req.body?.proposalId === "string" ? req.body.proposalId.trim() : "";
  const approvalId = typeof req.body?.approvalId === "string" ? req.body.approvalId.trim() : "";
  const message = typeof req.body?.message === "string" ? req.body.message : "";
  if (!proposalId) { res.status(400).json({ error: "Commit approval requires a valid proposal.", code: "invalid_proposal" }); return; }
  if (!ownedProposal(proposalId, req.authUser?.id, res)) return;
  try {
    const applyApprovalId = typeof req.body?.applyApprovalId === "string" ? req.body.applyApprovalId : "";
    await stageProposal(proposalId, applyApprovalId);
    recordServerToolTrace(getAgentSessionForProposal(proposalId)?.id, "git_stage_proposed_changes", "completed", { proposalId }, "Only approved proposal files staged.");
    const result = await commitProposal(proposalId, approvalId, message);
    recordServerToolTrace(getAgentSessionForProposal(proposalId)?.id, "git_commit", "completed", { proposalId }, "Commit object created; branch not pushed.");
    res.json(result);
  } catch (error) {
    recordServerToolTrace(getAgentSessionForProposal(proposalId)?.id, "git_commit", "denied", { proposalId }, undefined, error instanceof Error ? error.name : "git_commit_failed");
    sendExecutionError(res, error);
  }
});

router.post("/ai/change-proposal/push-review", async (req, res) => {
  const proposalId = typeof req.body?.proposalId === "string" ? req.body.proposalId.trim() : "";
  if (!proposalId) { res.status(400).json({ error: "Push review requires a valid proposal.", code: "invalid_proposal" }); return; }
  if (!ownedProposal(proposalId, req.authUser?.id, res)) return;
  try { res.json(getPushReview(proposalId)); } catch (error) { sendExecutionError(res, error); }
});

router.post("/ai/change-proposal/push", async (req, res) => {
  const proposalId = typeof req.body?.proposalId === "string" ? req.body.proposalId.trim() : "";
  const approvalId = typeof req.body?.approvalId === "string" ? req.body.approvalId.trim() : "";
  if (!proposalId) { res.status(400).json({ error: "Push approval requires a valid proposal.", code: "invalid_proposal" }); return; }
  if (!ownedProposal(proposalId, req.authUser?.id, res)) return;
  try {
    const result = await pushProposal(proposalId, approvalId);
    recordServerToolTrace(getAgentSessionForProposal(proposalId)?.id, "git_push", "completed", { proposalId }, "Authenticated non-force push completed.");
    res.json(result);
  } catch (error) {
    recordServerToolTrace(getAgentSessionForProposal(proposalId)?.id, "git_push", "denied", { proposalId }, undefined, error instanceof Error ? error.name : "git_push_failed");
    sendExecutionError(res, error);
  }
});

router.post("/ai/chat", async (req, res) => {
  const parsed = SendAiMessageBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid AI request." });
    return;
  }

  try {
    await providerManager.refreshGatewayModels();
    const provider = providerManager.getProviderForModel(parsed.data.model);
    const codingTask = [...parsed.data.messages].reverse().find((message) => message.role === "user")?.content ?? "";
    if (provider.id === "antigravity") {
      if (parsed.data.repositoryContext || isCodingRequest(codingTask)) {
        res.status(400).json({ error: "Antigravity is sandboxed and cannot access workspace or GitHub context.", code: "antigravity_isolated" });
        return;
      }
      const result = await provider.chat({ ...parsed.data, ownerId: req.authUser?.id, role: "manager" });
      res.json(SendAiMessageResponse.parse(redactSecretsInObject(result)));
      return;
    }
      const projectId = parsed.data.projectId?.trim() || "default";
      const workspace = req.authUser ? await resolveWorkspaceAccess(req.authUser.id, projectId) : undefined;
      if (req.authUser && !workspace) {
        res.status(404).json({ error: "Workspace project not found.", code: "workspace_not_found" });
        return;
      }
     const localWorkspace = workspace ? { userId: workspace.ownerId, projectId: workspace.projectId } : undefined;
     let prepared = await withRepositoryContext(parsed.data, undefined, localWorkspace);
    const informationalRepositoryRequest = isRepositoryQuestion(codingTask) && isInformationalRequest(codingTask);
    if (informationalRepositoryRequest) {
      res.json(SendAiMessageResponse.parse({
        id: `informational-${Date.now()}`,
        model: parsed.data.model,
        provider: provider.id,
        content: repositoryAnswer(prepared),
        repositoryContext: prepared.repositoryContextUsed,
      }));
      return;
    }
    let result;
    try {
      result = await provider.chat({ ...prepared, ownerId: req.authUser?.id, role: "manager" });
    } catch (error) {
      if (!(error instanceof GroqProviderError) || error.code !== "context_limit" || !parsed.data.repositoryContext) throw error;
       prepared = await withRepositoryContext(parsed.data, RETRY_CONTEXT_CHARS, localWorkspace);
       result = await provider.chat({ ...prepared, ownerId: req.authUser?.id, role: "manager" });
    }
    res.json(SendAiMessageResponse.parse(redactSecretsInObject({ ...result, repositoryContext: prepared.repositoryContextUsed })));
  } catch (error) {
    sendProviderError(res, error);
  }
});

router.post("/ai/chat/stream", async (req, res) => {
  const parsed = SendAiMessageBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid AI request." });
    return;
  }

  res.status(200);
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();

  try {
    if (!req.authUser) {
      const messages = parsed.data.messages;
      const prompt = messages.length === 1 && messages[0]?.role === "user" ? messages[0].content : "";
      const deviceKey = `${req.ip}|${req.get("user-agent") ?? "unknown"}`;
      if (!prompt || messages.length !== 1 || isCodingRequest(prompt)) {
        res.write(`event: error\ndata: ${JSON.stringify({ error: "Sign in to use workspace and coding features.", code: "anonymous_signin_required" })}\n\n`);
        return;
      }
      if (anonymousChatUsage.has(deviceKey)) {
        res.status(429);
        res.write(`event: error\ndata: ${JSON.stringify({ error: "Your free question has been used. Sign in to continue.", code: "anonymous_limit_reached" })}\n\n`);
        return;
      }
      anonymousChatUsage.set(deviceKey, Date.now());
    }
    await providerManager.refreshGatewayModels();
    const provider = providerManager.getProviderForModel(parsed.data.model);
    const codingTask = [...parsed.data.messages].reverse().find((message) => message.role === "user")?.content ?? "";
    if (provider.id === "antigravity") {
      if (parsed.data.repositoryContext || isCodingRequest(codingTask)) {
        res.write(`event: error\ndata: ${JSON.stringify({ error: "Antigravity is sandboxed and cannot access workspace or GitHub context.", code: "antigravity_isolated" })}\n\n`);
        return;
      }
      const result = await provider.stream({ ...parsed.data, ownerId: req.authUser?.id, role: "manager" }, (token) => {
        res.write(`data: ${JSON.stringify({ token: redactSecrets(token) })}\n\n`);
      });
      res.write(`data: ${JSON.stringify(redactSecretsInObject({ done: true, response: result }))}\n\n`);
      res.write("data: [DONE]\n\n");
      return;
    }
      const projectId = parsed.data.projectId?.trim() || "default";
      const workspace = req.authUser ? await resolveWorkspaceAccess(req.authUser.id, projectId) : undefined;
      if (req.authUser && !workspace) {
        res.write(`event: error\ndata: ${JSON.stringify({ error: "Workspace project not found.", code: "workspace_not_found" })}\n\n`);
        return;
      }
     const localWorkspace = workspace ? { userId: workspace.ownerId, projectId: workspace.projectId } : undefined;
     let prepared = await withRepositoryContext(parsed.data, undefined, localWorkspace);
    const informationalRepositoryRequest = isRepositoryQuestion(codingTask) && isInformationalRequest(codingTask);
    if (informationalRepositoryRequest) {
      const content = repositoryAnswer(prepared);
      res.write(`data: ${JSON.stringify({ token: content })}\n\n`);
      res.write(`data: ${JSON.stringify({ done: true, response: { id: `informational-${Date.now()}`, model: parsed.data.model, provider: provider.id, content, repositoryContext: prepared.repositoryContextUsed } })}\n\n`);
      res.write("data: [DONE]\n\n");
      return;
    }
    let result;
    const emitToken = (token: string) => {
      res.write(`data: ${JSON.stringify({ token: redactSecrets(token) })}\n\n`);
    };
    try {
      result = await provider.stream({ ...prepared, ownerId: req.authUser?.id, role: "manager" }, emitToken);
    } catch (error) {
      if (!(error instanceof GroqProviderError) || error.code !== "context_limit" || !parsed.data.repositoryContext) throw error;
       prepared = await withRepositoryContext(parsed.data, RETRY_CONTEXT_CHARS, localWorkspace);
       result = await provider.stream({ ...prepared, ownerId: req.authUser?.id, role: "manager" }, emitToken);
    }
    if (result.modelEscalated) {
      res.write(`data: ${JSON.stringify({ modelNotice: { type: "model_escalated", ...result.modelEscalated } })}\n\n`);
    }
    if (result.modelFallback) {
      res.write(`data: ${JSON.stringify({ modelNotice: { type: "model_fallback", ...result.modelFallback } })}\n\n`);
    }
    res.write(`data: ${JSON.stringify(redactSecretsInObject({ done: true, response: { ...result, repositoryContext: prepared.repositoryContextUsed } }))}\n\n`);
    res.write("data: [DONE]\n\n");
  } catch (error) {
    const code = error instanceof UserKeysExhaustedError
      ? error.code
      : error instanceof PlatformKeysDisabledError || error instanceof KeyVaultDisabledError
        ? error.code
        : error instanceof GroqProviderError
          ? error.code
          : undefined;
    res.write(
      `event: error\ndata: ${JSON.stringify({ error: publicProviderError(error), ...(code ? { code } : {}) })}\n\n`,
    );
  } finally {
    res.end();
  }
});

function sendProviderError(
  res: Response,
  error: unknown,
): void {
  if (error instanceof UserKeysExhaustedError) {
    res.status(429).json({ error: redactSecrets(error.message), code: error.code });
    return;
  }
  if (error instanceof PlatformKeysDisabledError || error instanceof KeyVaultDisabledError) {
    res.status(503).json({ error: redactSecrets(error.message), code: error.code });
    return;
  }
  const status =
    error instanceof GroqProviderError && error.code === "rate_limited"
      ? 429
      : error instanceof GroqProviderError &&
          ["not_configured", "temporary_failure", "timeout"].includes(error.code)
        ? 503
        : 400;
  res.status(status).json({ error: publicProviderError(error) });
}

type PreparedAiRequest = {
  model: string;
  messages: AiChatMessage[];
  temperature?: number | null;
  tools?: AiToolDefinition[];
  toolChoice?: AiToolChoice;
  role?: "manager";
  repositoryContext?: { repository: RepositoryRef; paths: string[] };
  repositoryContextUsed?: {
    paths: string[];
    sources: Array<{ path: string; startLine?: number; endLine?: number }>;
    warnings?: string[];
    approximateChars?: number;
    chunked?: boolean;
  };
};

async function withRepositoryContext(request: PreparedAiRequest, contextBudget?: number, localWorkspace?: { userId: string; projectId: string }): Promise<PreparedAiRequest> {
  if (!request.repositoryContext) return request;
  const question = [...request.messages].reverse().find((message) => message.role === "user")?.content ?? "";
   const context = await retrieveRepositoryContext(request.repositoryContext.repository, request.repositoryContext.paths, question, contextBudget, localWorkspace).catch((): RepositoryContextResult => ({
    text: [
      "Repository evidence is currently unavailable because the read-only source service could not retrieve the repository.",
      "Do not infer or invent framework, package manager, entry point, authentication, database, or architecture details.",
      "Tell the user that repository evidence is unavailable and ask them to retry later.",
    ].join("\n"),
    summaryText: "Repository evidence is currently unavailable. Do not infer repository facts.",
    sourceText: "",
    origin: "unavailable",
    sources: [],
    warnings: ["Repository evidence is unavailable; no source context was sent."],
    approximateChars: 0,
    chunked: false,
  }));
  return {
    ...request,
    repositoryContextUsed: { paths: context.sources.map((source) => source.path), sources: context.sources, warnings: context.warnings, approximateChars: context.approximateChars, chunked: context.chunked },
    messages: [...request.messages, { role: "system", content: `Repository: ${request.repositoryContext.repository.owner}/${request.repositoryContext.repository.name}\nBranch: ${request.repositoryContext.repository.branch}\nRelevant read-only source context:\n${context.text}` }],
  };
}

function isRepositoryQuestion(task: string): boolean {
  return /\b(github|git\s*hub|repository|repo|source\s+code|files?\s+code|workspace|project\s+files?)\b/i.test(task);
}

function repositoryAnswer(request: PreparedAiRequest): string {
  const usage = request.repositoryContextUsed;
  if (!request.repositoryContext) {
    return "NOT VERIFIED — no active GitHub connection. I cannot see a GitHub repository in this conversation. Connect GitHub and select a repository before asking me to inspect its files.";
  }
  if (!usage || usage.sources.length === 0 || usage.warnings?.length) {
    return "I cannot verify the repository files right now. The read-only repository inspection returned no usable source evidence, so I will not guess what is there. Please retry after the repository connection is available.";
  }
  const paths = usage.sources.map((source) => `\`${source.path}\``).join(", ");
  return `Yes. I inspected the connected repository using the current read-only source index and found ${usage.sources.length} bounded source file${usage.sources.length === 1 ? "" : "s"}: ${paths}. I did not create a change proposal.`;
}

function publicProviderError(error: unknown): string {
  if (
    error instanceof UserKeysExhaustedError ||
    error instanceof PlatformKeysDisabledError ||
    error instanceof KeyVaultDisabledError
  ) {
    return redactSecrets(error.message);
  }
  if (error instanceof GroqProviderError) return redactSecrets(error.message);
  return "The AI provider is temporarily unavailable.";
}

function providerForSession(sessionId?: string) {
  const session = sessionId ? getAgentSession(sessionId) : undefined;
  const providerId = session?.provider;
  if (
    providerId === "gemini" ||
    providerId === "groq" ||
    providerId === "nvidia" ||
    providerId === "openai" ||
    providerId === "anthropic" ||
    providerId === "freellmapi" ||
    providerId === "omniroute"
  ) {
    return providerManager.getProvider(providerId);
  }
  return providerManager.getProvider("groq");
}

function sendProposalError(res: Response, error: unknown): void {
  if (error instanceof ProposalError) {
    const status =
      error.code === "rate_limited" ? 429 :
      ["protected_file", "permission_denied"].includes(error.code) ? 403 :
      error.code === "file_not_found" ? 404 :
      ["binary_file", "too_large"].includes(error.code) ? 422 :
      error.code === "service_unavailable" ? 503 : 400;
    res.status(status).json({ error: error.message, code: error.code });
    return;
  }
  sendProviderError(res, error);
}

function sendExecutionError(res: Response, error: unknown): void {
  if (error instanceof ApprovalGateError) {
    res.status(error.code === "unauthenticated" ? 401 : error.code === "stale_proposal" ? 409 : 403).json({ error: error.message, code: error.code });
    return;
  }
  if (error instanceof GitHubWriteProviderError) {
    res.status(error.code === "conflict" ? 409 : 503).json({ error: error.message, code: error.code });
    return;
  }
  if (error instanceof PatchExecutionError) {
    const status = error.code === "stale_file" ? 409 : ["protected_file", "unsafe_path"].includes(error.code) ? 403 : ["binary_file", "too_large", "validation_failed"].includes(error.code) ? 422 : 400;
    res.status(status).json({ error: error.message, code: error.code });
    return;
  }
  res.status(422).json({ error: "Execution failed and any partial changes were rolled back.", code: "validation_failed" });
}

export default router;