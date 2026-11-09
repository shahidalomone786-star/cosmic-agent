import { randomUUID } from "node:crypto";
import type { AiProvider } from "../ai/ai-provider";
import {
  getRepositoryOverview,
  readRepositoryFile,
  searchRepository,
  retrieveRepositoryContext,
  type RepositoryOverview,
  type RepositoryRef,
} from "../repository/github-provider";
import {
  ensureWorkspace,
  inspectWorkspace,
  readWorkspaceFile,
  searchWorkspace,
} from "../workspace/local-workspace";
import {
  classifyCodingIntent,
  isCreationRequest,
  type CodingIntent,
} from "../ai/coding-intent";
import {
  ModelRufloPlanner,
  MAX_RUFLO_OBSERVATIONS_IN_PROMPT,
  type RufloAction,
  type RufloDecision,
  type RufloPlan,
  type RufloPlanner,
  type RufloPlannerInput,
  type RufloPlannerObservation,
  type RufloPlanAndDecision,
} from "./ruflo-planner";
import type { RufloAgentExecution, RufloAgentLimits } from "./ruflo-agents";
import {
  findReferencedProjectPaths,
  isRufloPathInScope,
  normalizeRufloRelativePath,
  normalizeRufloScopePath,
  rufloPathsEquivalent,
} from "./ruflo-path";
import {
  RufloBudgetLimitError,
  RufloCostTracker,
  type RufloBudgetLimits,
  type RufloCostTotals,
} from "./ruflo-cost-tracker";
import type { RufloCapabilityClass } from "./ruflo-provider-router";
import {
  createDefaultRufloToolRegistry,
  validateJsonSchema,
  type RufloToolRegistry,
} from "./ruflo-tool-registry";
import { projectMemoryKey, rufloMemoryStore } from "./memory-store";
import { rufloToolAuditLog } from "./ruflo-audit";
import {
  RUFLO_PHASE9_EXCLUDED_TOOL_DEFINITIONS,
  RUFLO_PHASE9_IMPORTED_AGENTS,
  RUFLO_PHASE9_PLUGIN_CAPABILITIES,
  RUFLO_PHASE9_ORIGINAL,
} from "./ruflo-phase9-catalog";
import {
  RUFLO_PHASE10_ADDITIONAL_PLUGIN_DECLARATION_COUNT,
  RUFLO_PHASE10_DISABLED_DECLARATION_COUNT,
  RUFLO_PHASE10_ORIGINAL,
  RUFLO_PHASE10_ORIGINAL_DECLARATION_COUNT,
} from "./ruflo-phase10-catalog";
import {
  closeSafeBrowserPage,
  closeSandboxedTerminal,
  createSandboxedTerminal,
  getSafeBrowserPage,
  listSafeBrowserSessions,
  listSandboxedTerminals,
  openSafeBrowserPage,
  runSandboxedTerminal,
} from "./ruflo-phase10-execution";
import {
  executePhase11NativeTool,
  executePhase11PluginAdapter,
} from "./ruflo-phase11-native";
import {
  classifyRufloToolError,
  type RufloToolAuthorizationContext,
  type RufloToolCancellationContext,
  type RufloToolResultContract,
} from "./ruflo-tool-contract";

export const DEFAULT_RUFLO_LIMITS = {
  maxIterations: 8,
  maxToolCalls: 12,
  maxRuntimeMs: 180_000,
  maxRetries: 1,
  maxAgentsPerSession: 5,
  maxTotalIterations: 10,
} as const;

export function calculateRufloRemainingBudget(
  maxRuntimeMs: number,
  elapsedMs: number,
): number {
  if (!Number.isFinite(maxRuntimeMs) || !Number.isFinite(elapsedMs)) return 0;
  return Math.max(0, Math.floor(maxRuntimeMs - Math.max(0, elapsedMs)));
}

export type RufloLimits = {
  maxIterations: number;
  maxToolCalls: number;
  maxRuntimeMs: number;
  maxRetries: number;
  maxAgentsPerSession: number;
  maxTotalIterations: number;
};

export type RufloWorkspaceRef = {
  userId: string;
  projectId: string;
};

export type RufloToolName = string;

export type RufloToolRequest = {
  tool?: RufloToolName;
  name: RufloToolName;
  session?: string;
  input: {
    query?: string;
    path?: string;
    [key: string]: unknown;
  };
  validatedInput?: Record<string, unknown>;
  executionId?: string;
  authorization?: RufloToolAuthorizationContext;
  cancellation?: RufloToolCancellationContext;
  repository?: RepositoryRef;
  workspace?: RufloWorkspaceRef;
  task: string;
  sessionId?: string;
  approved?: boolean;
  agentId?: string;
  jobId?: string;
  requestId?: string;
  userId?: string;
};

export type RufloToolResult = {
  name: RufloToolName;
  summary: string;
  data: unknown;
  files?: string[];
  success?: boolean;
  tool?: RufloToolName;
  executionId?: string;
  result?: unknown;
  error?: RufloToolResultContract["error"];
  retryable?: boolean;
  metadata?: Record<string, unknown>;
};

export interface RufloToolExecutor {
  execute(request: RufloToolRequest): Promise<RufloToolResult>;
}

export type RufloObservation = RufloPlannerObservation & {
  id: string;
  toolCallId?: string;
};

export type RufloEvent = {
  id: string;
  type:
    | "planned"
    | "decision"
    | "tool_started"
    | "tool_completed"
    | "retry"
    | "tool_failed"
    | "proposal_ready"
    | "completed"
    | "limit_reached"
    | "failed";
  message: string;
  narration?: string;
  iteration: number;
  timestamp: string;
};

export type RufloRunStatus =
  "running" | "proposal_ready" | "completed" | "failed" | "limit_reached";

export type RufloRuntimeError = {
  code:
    | "empty_task"
    | "empty_context"
    | "planner_failure"
    | "tool_failure"
    | "iteration_limit"
    | "tool_call_limit"
    | "runtime_limit"
    | "budget_limit";
  message: string;
  cause?: string;
  deadlineSource?:
    "session_parent_deadline_check" | "session_parent_deadline_timer";
};

export type RufloSession = {
  id: string;
  task: string;
  intent: CodingIntent;
  status: RufloRunStatus;
  plan: RufloPlan;
  iteration: number;
  toolCalls: number;
  retries: number;
  selectedFiles: string[];
  discoveredFiles: string[];
  context: string;
  contextState: "unknown" | "populated" | "empty_workspace";
  observations: RufloObservation[];
  events: RufloEvent[];
  currentAction?: RufloAction;
  proposalReady: boolean;
  informationalResult?: {
    summary: string;
    files: string[];
    context: string;
  };
  error?: RufloRuntimeError;
  providerAttempts: string[];
  agentExecutions: RufloAgentExecution<unknown>[];
  agentLimits: RufloAgentLimits;
  createdAt: string;
  updatedAt: string;
  capability?: RufloCapabilityClass;
  budget?: RufloBudgetLimits;
  usage?: RufloCostTotals;
};

export type RufloRunInput = {
  sessionId?: string;
  task: string;
  model: string;
  provider: AiProvider;
  fallbackProviders?: AiProvider[];
  capability?: RufloCapabilityClass;
  budget?: Partial<RufloBudgetLimits>;
  costTracker?: RufloCostTracker;
  repository?: RepositoryRef;
  workspace?: RufloWorkspaceRef;
  selectedFiles?: string[];
  memoryContext?: string;
  planner?: RufloPlanner;
  tools?: RufloToolExecutor;
  limits?: Partial<RufloLimits>;
  parentSignal?: AbortSignal;
  now?: () => number;
  onUpdate?: (session: RufloSession) => void;
};

/**
 * The proposal boundary must use every path returned by a completed,
 * server-owned inspection or read operation. `selectedFiles` is the initial
 * inspection result; `discoveredFiles` also contains paths returned by later
 * bounded evidence reads and searches.
 */
export function getRufloInspectionScope(
  session: Partial<Pick<RufloSession, "selectedFiles" | "discoveredFiles">>,
): string[] {
  return uniqueScopePaths([...(session.selectedFiles ?? []), ...(session.discoveredFiles ?? [])]);
}

/**
 * Informational work does not need a model to decide whether to inspect or
 * prepare a proposal. Keep it deterministic so a missing AI credential cannot
 * turn a read-only repository question into a routing failure.
 */
export function createInformationalRufloPlanner(): RufloPlanner {
  return {
    createPlan: async () => ({
      goal: "Inspect current repository evidence and answer without proposing changes.",
      steps: [
        {
          id: "inspect",
          title: "Inspect current repository",
          description: "Read current bounded repository or workspace evidence.",
          status: "active",
        },
        {
          id: "answer",
          title: "Answer informational request",
          description: "Complete without proposal or file operations.",
          status: "pending",
        },
      ],
    }),
    decide: async () => ({
      action: "prepare_proposal",
      reasoning:
        "Informational work completes after the server-owned inspection boundary and never creates a proposal.",
    }),
  };
}

export class RufloRuntimeInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RufloRuntimeInputError";
  }
}

class RufloRuntimeDeadlineError extends Error {
  constructor(
    readonly deadlineSource:
      "session_parent_deadline_check" | "session_parent_deadline_timer",
  ) {
    super("The Ruflo runtime limit was reached during a bounded operation.");
    this.name = "RufloRuntimeDeadlineError";
  }
}

/**
 * Run one Ruflo session to the proposal-ready boundary.
 *
 * The planner can suggest actions, but this runtime remains the authority that
 * decides whether an action is allowed and the tool executor remains the
 * authority that touches repository/workspace data.
 */
export async function runRufloSession(
  input: RufloRunInput,
): Promise<RufloSession> {
  const task = input.task.trim();
  if (!task)
    throw new RufloRuntimeInputError(
      "Describe the task you want Ruflo to inspect.",
    );

  const limits = normalizeLimits(input.limits);
  const nowMs = input.now ?? Date.now;
  const startedAt = nowMs();
  const session = createSession(task, input, limits);
  const planner = input.planner ?? new ModelRufloPlanner();
  const tools = input.tools ?? createRufloToolExecutor();
  const providers = uniqueProviders([
    input.provider,
    ...(input.fallbackProviders ?? []),
  ]);
  const publish = () => {
    if (input.costTracker)
      session.usage = input.costTracker.getSessionTotals(session.id);
    try {
      input.onUpdate?.(session);
    } catch {
      // Observers must never affect the bounded runtime.
    }
  };
  publish();

  const elapsed = () => Math.max(0, nowMs() - startedAt);
  let pendingDecision: RufloDecision | undefined;
  const stopForLimit = (
    code: RufloRuntimeError["code"],
    message: string,
    deadlineSource?: RufloRuntimeError["deadlineSource"],
  ): RufloSession => {
    session.status =
      code === "runtime_limit" ||
      code === "iteration_limit" ||
      code === "tool_call_limit" ||
      code === "budget_limit"
        ? "limit_reached"
        : "failed";
    session.error = {
      code,
      message,
      ...(deadlineSource ? { deadlineSource } : {}),
    };
    addEvent(
      session,
      code === "runtime_limit" ||
        code === "iteration_limit" ||
        code === "tool_call_limit"
        ? "limit_reached"
        : "failed",
      message,
      nowMs,
    );
    const finished = finishSession(session, nowMs);
    publish();
    return finished;
  };
  const withinRuntime = (message: string): RufloSession | undefined =>
    elapsed() >= limits.maxRuntimeMs
      ? stopForLimit("runtime_limit", message, "session_parent_deadline_check")
      : undefined;

  while (true) {
    const runtimeLimit = withinRuntime(
      "The Ruflo runtime limit was reached before the next bounded action.",
    );
    if (runtimeLimit) return runtimeLimit;
    if (session.iteration >= limits.maxIterations) {
      return stopForLimit(
        "iteration_limit",
        `The Ruflo iteration limit of ${limits.maxIterations} was reached.`,
      );
    }

    session.iteration += 1;
    let decision: RufloDecision;
    if (pendingDecision) {
      decision = pendingDecision;
      pendingDecision = undefined;
    } else if (!hasCompletedRepositoryInspection(session)) {
      // The first action is a server-owned safety boundary. Workspace and
      // repository inspection is deterministic and must not wait for an LLM
      // decision or fail because every provider is temporarily unavailable.
      decision = {
        action: "inspect_repository",
        reasoning:
          "Fresh bounded repository or workspace inspection is required before any provider-guided planning.",
      };
    } else {
      try {
        decision = await runPlannerWithFailover(
          providers,
          limits,
          session,
          nowMs,
           (provider) =>
             withRuntimeBudget(
               (signal) =>
                 planner.decide({
                   ...plannerInput(input, provider, session, { signal }),
                   plan: session.plan,
                   ...plannerObservations(session),
                   iteration: session.iteration,
                 }),
               elapsed,
               limits.maxRuntimeMs,
               input.parentSignal,
             ),
          "decision",
        );
      } catch (error) {
        if (error instanceof RufloRuntimeDeadlineError) {
          return stopForLimit(
            "runtime_limit",
            error.message,
            error.deadlineSource,
          );
        }
        if (error instanceof RufloBudgetLimitError) {
          return stopForLimit("budget_limit", error.message);
        }
        return failSession(session, "planner_failure", error, nowMs, publish);
      }
    }

    let safeDecision = enforceDecision(decision, session);
    let forcedPlannedReadPath: string | undefined;
    if (safeDecision.action === "prepare_proposal") {
      const unreadPlannedPath = firstUnreadPlannedFile(session);
      if (unreadPlannedPath) {
        pendingDecision = safeDecision;
        forcedPlannedReadPath = unreadPlannedPath;
        safeDecision = enforceDecision({
          action: "read_file",
          reasoning: "Read every existing file named in the bounded implementation plan before proposal generation.",
          input: { path: unreadPlannedPath },
        }, session);
      }
    }
    session.currentAction = safeDecision.action;
    addEvent(
      session,
      "decision",
      `${safeDecision.action}: ${safeDecision.reasoning}`,
      nowMs,
      safeDecision.action === decision.action &&
        safeDecision.reasoning === decision.reasoning &&
        JSON.stringify(safeDecision.input ?? {}) === JSON.stringify(decision.input ?? {})
        ? decision.narration
        : undefined,
    );
    publish();

    if (safeDecision.action === "prepare_proposal") {
      if (session.intent === "informational") {
        return completeInformationalSession(session, nowMs, publish, input);
      }
      const validEmptyCreationContext =
        session.contextState === "empty_workspace" &&
        isCreationRequest(session.task);
      if (
        !session.context.trim() ||
        (session.discoveredFiles.length === 0 && !validEmptyCreationContext)
      ) {
        return failSession(
          session,
          "empty_context",
          new Error(
            "Ruflo cannot become proposal-ready without readable repository or workspace evidence.",
          ),
          nowMs,
          publish,
        );
      }
      session.status = "proposal_ready";
      session.proposalReady = true;
      addEvent(
        session,
        "proposal_ready",
        "Bounded inspection is complete; the session is ready for proposal generation.",
        nowMs,
      );
      const finished = finishSession(session, nowMs);
      publish();
      return finished;
    }

    if (session.toolCalls >= limits.maxToolCalls) {
      return stopForLimit(
        `tool_call_limit`,
        `The Ruflo tool-call limit of ${limits.maxToolCalls} was reached.`,
      );
    }

    const request = buildToolRequest(safeDecision, input, session);
    session.toolCalls += 1;
    const toolCallId = randomUUID();
    addEvent(
      session,
      "tool_started",
      `Executing bounded ${request.name}.`,
      nowMs,
    );
    publish();

    try {
      const result = await runToolWithRetry(
        tools,
        request,
        limits,
        session,
        nowMs,
        elapsed,
        input.parentSignal,
      );
      const observation = observeToolResult(session, result, toolCallId);
      addEvent(session, "tool_completed", observation.summary, nowMs);
      advancePlanAfterTool(session);
      if (
        result.name === "inspect_repository" &&
        (!result.files || result.files.length === 0)
      ) {
        if (
          isCreationRequest(session.task) &&
          isEmptyWorkspaceInspection(result, input)
        ) {
          session.contextState = "empty_workspace";
          continue;
        }
        if (
          session.intent === "informational" &&
          isEmptyWorkspaceInspection(result, input)
        ) {
          session.contextState = "empty_workspace";
          continue;
        }
        return failSession(
          session,
          "empty_context",
          new Error(
            "Ruflo inspection found no readable repository or workspace files.",
          ),
          nowMs,
          publish,
        );
      }
      if (result.files?.length) {
        session.discoveredFiles = uniqueScopePaths([
          ...session.discoveredFiles,
          ...result.files,
        ]);
      }
      if (result.name === "inspect_repository") {
        const selected = result.files ?? [];
        // Inspection is the authority for readable paths. In particular,
        // stale client context pins must never survive as executable paths.
        // Valid user-selected paths are returned again by the live inspection.
        session.selectedFiles = uniqueScopePaths(selected);

        // Local inspection is the first server-owned boundary. Do not spend
        // its parent runtime budget on provider planning before the workspace
        // has been inspected. Planning begins only after this result is
        // persisted in the session.
        try {
          const planningInput = (provider: AiProvider, signal?: AbortSignal) => ({
            ...plannerInput(input, provider, session, { signal }),
            plan: session.plan,
            ...plannerObservations(session),
            iteration: session.iteration,
          });
          const combinedPlan = planner.createPlanAndDecide
            ? await runPlannerWithFailover<RufloPlanAndDecision>(
                providers,
                limits,
                session,
                nowMs,
                (provider) =>
                  withRuntimeBudget(
                    (signal) => planner.createPlanAndDecide!(planningInput(provider, signal)),
                    elapsed,
                    limits.maxRuntimeMs,
                    input.parentSignal,
                  ),
                "plan_and_decide",
              )
            : undefined;
          const plan = combinedPlan?.plan ?? await runPlannerWithFailover(
            providers,
            limits,
            session,
            nowMs,
            (provider) =>
              withRuntimeBudget(
                (signal) => planner.createPlan(plannerInput(input, provider, session, { signal })),
                elapsed,
                limits.maxRuntimeMs,
                input.parentSignal,
              ),
            "plan",
          );
          session.plan = plan;
          normalizePlanStepStatuses(session.plan);
          addEvent(
            session,
            "planned",
            `Created a bounded plan with ${plan.steps.length} step(s) after inspection.`,
            nowMs,
            plan.narration,
          );
          if (combinedPlan) pendingDecision = combinedPlan.decision;
          publish();
        } catch (error) {
          if (error instanceof RufloRuntimeDeadlineError) {
            return stopForLimit(
              "runtime_limit",
              error.message,
              error.deadlineSource,
            );
          }
          if (error instanceof RufloBudgetLimitError) {
            return stopForLimit("budget_limit", error.message);
          }
          return failSession(session, "planner_failure", error, nowMs, publish);
        }
      }
      if (session.intent === "informational" && result.name === "read_file") {
        return completeInformationalSession(session, nowMs, publish);
      }
      continue;
    } catch (error) {
      const observation: RufloObservation = {
        id: randomUUID(),
        toolCallId,
        iteration: session.iteration,
        tool: request.name,
        status: "failed",
        summary: "Bounded tool execution failed.",
        error: errorMessage(error),
      };
      session.observations.push(observation);
      addEvent(
        session,
        "tool_failed",
        `${request.name} failed: ${observation.error}`,
        nowMs,
      );
      publish();
      if (error instanceof RufloRuntimeDeadlineError) {
        return stopForLimit(
          "runtime_limit",
          error.message,
          error.deadlineSource,
        );
      }
      if (forcedPlannedReadPath) {
        return failSession(
          session,
          "tool_failure",
          new Error(`Ruflo could not inspect planned file "${forcedPlannedReadPath}": ${errorMessage(error)}`),
          nowMs,
          publish,
        );
      }
      return failSession(session, "tool_failure", error, nowMs, publish);
    }
  }
}

export function createRufloToolExecutor(
  registry: RufloToolRegistry = createDefaultRufloToolRegistry(),
): RufloToolExecutor {
  return {
    async execute(request): Promise<RufloToolResult> {
      const executionId =
        request.executionId || request.requestId || randomUUID();
      const toolName = request.tool ?? request.name;
      const input = request.validatedInput ?? request.input;
      let definition: ReturnType<RufloToolRegistry["get"]> | undefined;
      const userId =
        request.userId ?? request.workspace?.userId ?? "repository-session";
      const sessionId =
        request.sessionId ?? request.session ?? "runtime-session";
      const requestId = request.requestId ?? executionId;
      const startedAt = Date.now();
      const auditBase = (
        overrides: Partial<Parameters<typeof rufloToolAuditLog.record>[0]> = {},
      ) => ({
        executionId,
        sessionId,
        userId,
        agentId: request.agentId,
        jobId: request.jobId,
        requestId,
        toolId: toolName,
        source: definition?.source ?? "ruflo",
        implementationKind: definition?.implementationKind,
        sourceRevision: definition?.originalRevision,
        riskLevel: definition?.riskLevel ?? "READ_ONLY",
        approvalStatus: definition?.approvalRequired
          ? ("required" as const)
          : ("not_required" as const),
        authorizationResult:
          request.authorization?.decision ?? ("not_checked" as const),
        executionStatus: "failed" as const,
        retryCount: 0,
        ...overrides,
      });
      try {
        definition = registry.get(toolName);
      } catch (error) {
        rufloToolAuditLog.record(
          auditBase({
            executionStatus: "rejected",
            errorCategory: classifyRufloToolError(error),
            durationMs: Date.now() - startedAt,
          }),
        );
        await rufloToolAuditLog.flush();
        throw error;
      }
      const requiresWorkspace = new Set<RufloToolName>([
        "inspect_repository",
        "search_repository",
        "read_file",
        "workflow_validate",
        "memory_search",
        "memory_store",
        "memory_cleanup",
        "memory_stats",
        "agentdb_health",
      ]);
      if (
        (requiresWorkspace.has(toolName) ||
          definition.executionAdapter === "bounded_evidence") &&
        !request.repository &&
        !request.workspace
      ) {
        const error = new RufloRuntimeInputError(
          "A connected repository or workspace is required for Ruflo inspection.",
        );
        rufloToolAuditLog.record(
          auditBase({
            executionStatus: "rejected",
            errorCategory: "INVALID_INPUT",
            durationMs: Date.now() - startedAt,
          }),
        );
        await rufloToolAuditLog.flush();
        throw error;
      }
      let auditStatus: "not_required" | "required" | "approved" =
        definition.approvalRequired ? "required" : "not_required";
      const authorization = request.authorization ?? {
        permissions: [
          "repository:read",
          "workspace:read",
          "memory:read",
          "memory:write",
          "terminal:execute",
          "network:outbound",
        ],
        allowLowRisk: false,
        approved: request.approved === true,
        decision: "not_checked" as const,
      };
      try {
        registry.authorize(toolName, input, {
          permissions: authorization.permissions,
          allowLowRisk: false,
          approved: authorization.approved,
        });
      } catch (error) {
        rufloToolAuditLog.record(
          auditBase({
            approvalStatus:
              classifyRufloToolError(error) === "POLICY_BLOCKED"
                ? "rejected"
                : auditStatus,
            authorizationResult:
              classifyRufloToolError(error) === "POLICY_BLOCKED"
                ? "approval_required"
                : "denied",
            executionStatus: "rejected",
            errorCategory: classifyRufloToolError(error),
            durationMs: Date.now() - startedAt,
          }),
        );
        await rufloToolAuditLog.flush();
        throw error;
      }
      const inputBytes = Buffer.byteLength(JSON.stringify(input ?? {}), "utf8");
      const maxInputBytes = definition.resourceLimits?.maxInputBytes ?? 12_000;
      if (inputBytes > maxInputBytes) {
        const error = new RufloRuntimeInputError(
          `Ruflo tool "${toolName}" input exceeds its bounded resource limit.`,
        );
        rufloToolAuditLog.record(
          auditBase({
            executionStatus: "rejected",
            errorCategory: "RESOURCE_LIMIT",
            durationMs: Date.now() - startedAt,
          }),
        );
        await rufloToolAuditLog.flush();
        throw error;
      }
      auditStatus = definition.approvalRequired ? "approved" : "not_required";
      rufloToolAuditLog.record(
        auditBase({
          source: definition.source,
          implementationKind: definition.implementationKind,
          sourceRevision: definition.originalRevision,
          riskLevel: definition.riskLevel,
          approvalStatus: auditStatus,
          authorizationResult: "allowed",
          executionStatus: "authorized",
        }),
      );
      rufloToolAuditLog.record(
        auditBase({
          source: definition.source,
          implementationKind: definition.implementationKind,
          sourceRevision: definition.originalRevision,
          riskLevel: definition.riskLevel,
          approvalStatus: auditStatus,
          authorizationResult: "allowed",
          executionStatus: "started",
        }),
      );

      try {
        const result = normalizeRufloToolResult(
          await withToolTimeout(
            executeNativeRufloTool(
              { ...request, tool: toolName, input, validatedInput: input },
              registry,
            ),
            definition.timeoutMs,
            request.cancellation,
          ),
          executionId,
        );
        if (definition.outputSchema)
          validateJsonSchema(definition.outputSchema, result.data, "output");
        const outputBytes = Buffer.byteLength(
          JSON.stringify(result.data ?? null),
          "utf8",
        );
        const maxOutputBytes =
          definition.resourceLimits?.maxOutputBytes ?? 32_000;
        if (outputBytes > maxOutputBytes)
          throw new RufloRuntimeInputError(
            `Ruflo tool "${request.name}" output exceeded its bounded resource limit.`,
          );
        rufloToolAuditLog.record({
          sessionId,
          userId,
          agentId: request.agentId,
          jobId: request.jobId,
          requestId,
          executionId,
          toolId: toolName,
          source: definition.source,
          implementationKind: definition.implementationKind,
          sourceRevision: definition.originalRevision,
          riskLevel: definition.riskLevel,
          approvalStatus: auditStatus,
          authorizationResult: "allowed",
          executionStatus: "completed",
          retryCount: 0,
          durationMs: Date.now() - startedAt,
        });
        await rufloToolAuditLog.flush();
        return result;
      } catch (error) {
        const category = classifyRufloToolError(error);
        rufloToolAuditLog.record(
          auditBase({
            source: definition.source,
            implementationKind: definition.implementationKind,
            sourceRevision: definition.originalRevision,
            riskLevel: definition.riskLevel,
            approvalStatus: auditStatus,
            authorizationResult: "allowed",
            executionStatus: category === "CANCELLED" ? "cancelled" : "failed",
            durationMs: Date.now() - startedAt,
            errorCategory: category,
          }),
        );
        await rufloToolAuditLog.flush();
        throw error;
      }
    },
  };
}

export function listRufloAuditRecords(
  filter: { sessionId?: string; userId?: string } = {},
) {
  return rufloToolAuditLog.list(filter);
}

export function listDurableRufloAuditRecords(
  filter: { sessionId?: string; userId?: string } = {},
) {
  return rufloToolAuditLog.listDurable(filter);
}

async function executeNativeRufloTool(
  request: RufloToolRequest,
  registry: RufloToolRegistry,
): Promise<RufloToolResult> {
  const definition = registry.get(request.name);
  if (definition.executionAdapter === "disabled") {
    throw new RufloRuntimeInputError(
      `Ruflo tool "${request.name}" is disabled because its original authority surface is not available.`,
    );
  }
  if (definition.executionAdapter === "sandboxed_terminal")
    return executePhase10TerminalTool(request);
  if (definition.executionAdapter === "safe_browser")
    return executePhase10BrowserTool(request);
  if (definition.executionAdapter === "native") {
    return executePhase11NativeTool(request, registry, {
      readRepositoryFile,
      readWorkspaceFile,
    });
  }
  if (definition.executionAdapter === "safe_plugin")
    return executePhase11PluginAdapter(request);
  if (request.name === "inspect_repository") {
    if (request.repository && request.workspace) {
      const context = await retrieveRepositoryContext(
        request.repository,
        [],
        request.task,
        64_000,
        request.workspace,
      );
      if (context.sources.length > 0) {
        return {
          name: request.name,
          summary: `Inspected local workspace context first and selected ${context.sources.length} relevant file(s).`,
          data: {
            context: context.text.slice(0, 16_000),
            warnings: context.warnings,
          },
          files: context.sources.map((file) => file.path).slice(0, 20),
        };
      }
    }
    if (request.repository) {
      const overview = await getRepositoryOverview(request.repository);
      const inspection = await inspectRepositoryProjectFiles(
        request.task,
        overview,
        request.input.path ? [request.input.path] : [],
      );
      return {
        name: request.name,
        summary: `Inspected ${overview.fileCount} indexed file(s) and read ${inspection.files.length} relevant file(s).`,
        data: {
          ...compactOverview(overview, inspection.files),
          context: inspection.context,
        },
        files: inspection.files,
      };
    }
    const inspection = await inspectWorkspace(
      request.workspace!.userId,
      request.workspace!.projectId,
      [],
      request.task,
    );
    return {
      name: request.name,
      summary: `Inspected the workspace and selected ${inspection.relevantFiles.length} relevant file(s).`,
      data: {
        structure: inspection.structure.slice(0, 120),
        entryPoints: inspection.entryPoints.slice(0, 20),
        context: inspection.context.slice(0, 16_000),
      },
        files: inspection.filesRead.slice(0, 20),
    };
  }

  if (request.name === "read_file") {
    const path = cleanPath(request.input.path);
    if (!path)
      throw new RufloRuntimeInputError(
        "read_file requires a bounded file path.",
      );
    if (request.repository) {
      const file = await readRepositoryFile(request.repository, path);
      return {
        name: request.name,
        summary: `Read ${file.path} (${file.size} bytes${file.truncated ? ", truncated" : ""}).`,
        data: { ...file, content: file.content.slice(0, 12_000) },
        files: [file.path],
      };
    }
    const file = await readWorkspaceFile(
      request.workspace!.userId,
      request.workspace!.projectId,
      path,
    );
    return {
      name: request.name,
      summary: `Read ${file.path} (${file.size} bytes).`,
      data: { ...file, content: file.content.slice(0, 12_000) },
      files: [file.path],
    };
  }

  if (request.name === "memory_search") {
    const workspace = request.workspace;
    if (!workspace)
      throw new RufloRuntimeInputError(
        "memory_search requires a workspace-scoped Ruflo session.",
      );
    const query =
      typeof request.input.query === "string"
        ? request.input.query.trim().slice(0, 500)
        : "";
    if (!query)
      throw new RufloRuntimeInputError(
        "memory_search requires a bounded query.",
      );
    const projectKey =
      typeof request.input.projectKey === "string" &&
      request.input.projectKey.trim()
        ? request.input.projectKey.trim().slice(0, 300)
        : projectMemoryKey({
            projectId: workspace.projectId,
            repository: request.repository,
          });
    const limit =
      typeof request.input.limit === "number" &&
      Number.isFinite(request.input.limit)
        ? Math.max(1, Math.min(24, Math.floor(request.input.limit)))
        : 12;
    const memories = await rufloMemoryStore.retrieveRelevant(
      workspace.userId,
      projectKey,
      { query, limit },
    );
    return {
      name: request.name,
      summary: `Memory search returned ${memories.length} bounded result(s).`,
      data: {
        memories: memories.map((memory) => ({
          id: memory.id,
          kind: memory.kind,
          fact: memory.fact,
          relevance: memory.relevance,
          confidence: memory.confidence,
          importance: memory.importance,
        })),
      },
    };
  }

  if (request.name === "memory_store") {
    const workspace = request.workspace;
    if (!workspace)
      throw new RufloRuntimeInputError(
        "memory_store requires a workspace-scoped Ruflo session.",
      );
    const kind =
      typeof request.input.kind === "string"
        ? request.input.kind
        : "project_fact";
    const allowedKinds = new Set([
      "project_fact",
      "coding_pattern",
      "successful_solution",
      "failed_solution",
      "architecture_decision",
      "warning",
      "tool_pattern",
      "technology",
      "architecture",
      "success",
      "validation_problem",
    ]);
    if (!allowedKinds.has(kind))
      throw new RufloRuntimeInputError(
        "memory_store received an unsupported memory kind.",
      );
    const projectKey =
      typeof request.input.projectKey === "string" &&
      request.input.projectKey.trim()
        ? request.input.projectKey.trim().slice(0, 300)
        : projectMemoryKey({
            projectId: workspace.projectId,
            repository: request.repository,
          });
    const memory = await rufloMemoryStore.remember(workspace.userId, {
      projectKey,
      kind: kind as Parameters<typeof rufloMemoryStore.remember>[1]["kind"],
      fact: String(request.input.fact ?? ""),
      sourceSessionId: request.sessionId,
      importance:
        typeof request.input.importance === "number"
          ? request.input.importance
          : undefined,
      confidence:
        typeof request.input.confidence === "number"
          ? request.input.confidence
          : undefined,
    });
    if (!memory)
      throw new RufloRuntimeInputError(
        "memory_store rejected an empty or unsafe memory fact.",
      );
    return {
      name: request.name,
      summary: "Stored one sanitized project memory fact.",
      data: { id: memory.id, kind: memory.kind, projectKey: memory.projectKey },
    };
  }

  if (request.name === "memory_cleanup") {
    const workspace = request.workspace;
    if (!workspace)
      throw new RufloRuntimeInputError(
        "memory_cleanup requires a workspace-scoped Ruflo session.",
      );
    const projectKey =
      typeof request.input.projectKey === "string" &&
      request.input.projectKey.trim()
        ? request.input.projectKey.trim().slice(0, 300)
        : projectMemoryKey({
            projectId: workspace.projectId,
            repository: request.repository,
          });
    const maxDeletes =
      typeof request.input.maxDeletes === "number" &&
      Number.isFinite(request.input.maxDeletes)
        ? Math.max(0, Math.min(24, Math.floor(request.input.maxDeletes)))
        : 12;
    const deleted = await rufloMemoryStore.cleanup(
      workspace.userId,
      projectKey,
      maxDeletes,
    );
    return {
      name: request.name,
      summary: `Removed ${deleted} obsolete memory fact(s).`,
      data: { projectKey, deleted },
    };
  }

  if (request.name === "memory_stats" || request.name === "agentdb_health") {
    const workspace = request.workspace;
    if (!workspace)
      throw new RufloRuntimeInputError(
        `${request.name} requires a workspace-scoped Ruflo session.`,
      );
    const projectKey =
      typeof request.input.projectKey === "string" &&
      request.input.projectKey.trim()
        ? request.input.projectKey.trim().slice(0, 300)
        : projectMemoryKey({
            projectId: workspace.projectId,
            repository: request.repository,
          });
    const memories = await rufloMemoryStore.listMemory(
      workspace.userId,
      projectKey,
    );
    const data = {
      projectKey,
      status: "healthy",
      count: memories.length,
      embeddingConfigured: memories.some((memory) =>
        Boolean(memory.embeddingProvider),
      ),
    };
    return {
      name: request.name,
      summary: `Persistent memory is healthy with ${memories.length} bounded fact(s).`,
      data,
    };
  }

  if (request.name === "guidance_capabilities") {
    const includeDisabled = request.input.includeDisabled === true;
    return {
      name: request.name,
      summary: "Returned the Ruflo Phase 9 capability catalog.",
      data: {
        original: RUFLO_PHASE9_ORIGINAL,
        tools: registry
          .list()
          .filter((tool) => includeDisabled || tool.availability !== "disabled")
          .slice(0, 64)
          .map((tool) => ({
            id: tool.id,
            riskLevel: tool.riskLevel,
            enabled: tool.enabled,
            availability: tool.availability ?? "enabled",
            sourcePath: tool.provenance?.sourcePath,
          })),
        agents: RUFLO_PHASE9_IMPORTED_AGENTS.map((agent) => ({
          id: agent.id,
          pluginName: agent.pluginName,
          capabilities: agent.capabilities,
        })),
        plugins: RUFLO_PHASE9_PLUGIN_CAPABILITIES.map((plugin) => ({
          id: plugin.id,
          capability: plugin.capability,
          status: plugin.status,
        })),
        excludedToolDefinitions: includeDisabled
          ? RUFLO_PHASE9_EXCLUDED_TOOL_DEFINITIONS.map((tool) => ({
              id: tool.id,
              reason: tool.description,
            }))
          : undefined,
      },
    };
  }

  if (request.name === "system_info" || request.name === "system_health") {
    return {
      name: request.name,
      summary:
        request.name === "system_health"
          ? "Ruflo runtime is healthy."
          : "Returned Ruflo runtime information.",
      data: {
        status: "healthy",
        phase: 9,
        currentPhase: 10,
        originalRevision: RUFLO_PHASE9_ORIGINAL.revision,
        registeredToolCount: registry.list().length,
        importedAgentCount: RUFLO_PHASE9_IMPORTED_AGENTS.length,
        importedPluginCapabilityCount: RUFLO_PHASE9_PLUGIN_CAPABILITIES.length,
      },
    };
  }

  if (request.name.startsWith("phase10_")) {
    return executePhase10ControlTool(request, registry);
  }

  if (
    definition.executionAdapter === "bounded_evidence" &&
    request.name !== "search_repository"
  ) {
    return executePhase10EvidenceTool(request, definition);
  }

  const query =
    typeof request.input.query === "string"
      ? request.input.query.trim().slice(0, 240)
      : "";
  if (!query)
    throw new RufloRuntimeInputError(
      "search_repository requires a bounded search query.",
    );
  const results = request.repository
    ? await searchRepository(request.repository, query)
    : await searchWorkspace(
        request.workspace!.userId,
        request.workspace!.projectId,
        query,
      );
  return {
    name: request.name,
    summary: `Search returned ${results.length} bounded result(s) for "${query}".`,
    data: results.slice(0, 40),
    files: uniquePaths(results.map((result) => result.path)),
  };
}

async function withToolTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  cancellation: RufloToolCancellationContext = {},
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abortHandler: (() => void) | undefined;
  try {
    if (cancellation.signal?.aborted)
      throw new Error("Ruflo tool execution was cancelled.");
    if (
      cancellation.deadlineAt !== undefined &&
      Date.now() >= cancellation.deadlineAt
    ) {
      throw new Error("Ruflo tool execution reached its parent deadline.");
    }
    return await Promise.race([
      operation,
      new Promise<T>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new RufloRuntimeInputError(
                "Ruflo tool execution exceeded its bounded timeout.",
              ),
            ),
          timeoutMs,
        );
        if (cancellation.signal) {
          abortHandler = () =>
            reject(new Error("Ruflo tool execution was cancelled."));
          cancellation.signal.addEventListener("abort", abortHandler, {
            once: true,
          });
        }
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (abortHandler && cancellation.signal)
      cancellation.signal.removeEventListener("abort", abortHandler);
  }
}

async function executePhase10EvidenceTool(
  request: RufloToolRequest,
  definition: ReturnType<RufloToolRegistry["get"]>,
): Promise<RufloToolResult> {
  const query =
    typeof request.input.query === "string"
      ? request.input.query.trim().slice(0, 240)
      : typeof request.input.text === "string"
        ? request.input.text.trim().slice(0, 240)
        : request.task.trim().slice(0, 240);
  const path = cleanPath(request.input.path);
  let evidence: unknown = {
    input: boundValue(request.input),
    observation: "No repository or workspace evidence was requested.",
  };
  let files: string[] = [];
  if (request.repository) {
    if (path) {
      const result = await readRepositoryFile(request.repository, path);
      evidence = {
        path: result.path,
        size: result.size,
        content: result.content.slice(0, 8_000),
        truncated: result.truncated,
      };
      files = [result.path];
    } else if (query) {
      const results = await searchRepository(request.repository, query);
      evidence = { query, matches: results.slice(0, 24) };
      files = uniquePaths(results.map((result) => result.path));
    } else {
      const overview = await getRepositoryOverview(request.repository);
      evidence = compactOverview(overview, overview.entryPoints.slice(0, 12));
      files = overview.entryPoints.slice(0, 12);
    }
  } else if (request.workspace) {
    if (path) {
      const result = await readWorkspaceFile(
        request.workspace.userId,
        request.workspace.projectId,
        path,
      );
      evidence = {
        path: result.path,
        size: result.size,
        content: result.content.slice(0, 8_000),
      };
      files = [result.path];
    } else if (query) {
      const results = await searchWorkspace(
        request.workspace.userId,
        request.workspace.projectId,
        query,
      );
      evidence = { query, matches: results.slice(0, 24) };
      files = uniquePaths(results.map((result) => result.path));
    } else {
      const overview = await inspectWorkspace(
        request.workspace.userId,
        request.workspace.projectId,
        [],
        request.task,
      );
      evidence = {
        structure: overview.structure.slice(0, 80),
        entryPoints: overview.entryPoints.slice(0, 20),
        context: overview.context.slice(0, 8_000),
      };
      files = overview.relevantFiles.slice(0, 20);
    }
  }
  return {
    name: request.name,
    summary: `Executed the bounded Phase 10 adapter for ${definition.provenance?.originalToolName ?? definition.name}.`,
    data: {
      adapter: "bounded_evidence",
      originalName: definition.provenance?.originalToolName ?? definition.name,
      sourcePath: definition.provenance?.sourcePath,
      license: definition.provenance?.license,
      reuseMode: definition.provenance?.reuseMode,
      category: definition.name.split(/[:/_-]/)[0],
      result: boundValue(evidence),
    },
    files,
  };
}

async function executePhase10TerminalTool(
  request: RufloToolRequest,
): Promise<RufloToolResult> {
  const userId = request.workspace?.userId ?? "repository-session";
  if (request.name === "terminal_create") {
    return {
      name: request.name,
      summary: "Created a bounded terminal session.",
      data: createSandboxedTerminal(userId),
    };
  }
  if (request.name === "terminal_list" || request.name === "terminal_history") {
    return {
      name: request.name,
      summary: "Returned bounded terminal history.",
      data: { terminals: listSandboxedTerminals(userId) },
    };
  }
  if (request.name === "terminal_close") {
    return {
      name: request.name,
      summary: "Closed the requested bounded terminal session.",
      data: closeSandboxedTerminal(
        userId,
        typeof request.input.sessionId === "string"
          ? request.input.sessionId
          : undefined,
      ),
    };
  }
  if (!request.workspace)
    throw new RufloRuntimeInputError(
      "terminal_execute requires a workspace-scoped Ruflo session.",
    );
  const result = await runSandboxedTerminal({
    userId,
    command: request.input.command,
    args: request.input.args,
    cwd: await ensureWorkspace(
      request.workspace.userId,
      request.workspace.projectId,
    ),
    timeoutMs: 15_000,
  });
  return {
    name: request.name,
    summary: `Sandboxed ${result.command} exited with code ${result.exitCode}.`,
    data: boundValue(result),
  };
}

async function executePhase10BrowserTool(
  request: RufloToolRequest,
): Promise<RufloToolResult> {
  const sessionId =
    typeof request.input.sessionId === "string" &&
    request.input.sessionId.trim()
      ? request.input.sessionId.trim().slice(0, 120)
      : "browser-session";
  if (request.name === "browser_session-list") {
    return {
      name: request.name,
      summary: "Returned safe public browser sessions.",
      data: { sessions: listSafeBrowserSessions() },
    };
  }
  if (request.name === "browser_open") {
    const url = typeof request.input.url === "string" ? request.input.url : "";
    const page = await openSafeBrowserPage(sessionId, url);
    return {
      name: request.name,
      summary: `Fetched public page ${page.url}.`,
      data: page,
    };
  }
  const page = getSafeBrowserPage(sessionId);
  if (request.name === "browser_close") {
    return {
      name: request.name,
      summary: "Closed the safe public browser session.",
      data: closeSafeBrowserPage(sessionId),
    };
  }
  if (request.name === "browser_reload") {
    const refreshed = await openSafeBrowserPage(sessionId, page.url);
    return {
      name: request.name,
      summary: "Reloaded the same public HTTPS page.",
      data: refreshed,
    };
  }
  if (request.name === "browser_back" || request.name === "browser_forward") {
    return {
      name: request.name,
      summary: "History navigation is bounded to the current public page.",
      data: { sessionId: page.sessionId, url: page.url },
    };
  }
  if (request.name === "browser_get-title")
    return {
      name: request.name,
      summary: "Returned the safe browser page title.",
      data: { title: page.title },
    };
  if (request.name === "browser_get-url")
    return {
      name: request.name,
      summary: "Returned the safe browser page URL.",
      data: { url: page.url },
    };
  if (
    request.name === "browser_get-text" ||
    request.name === "browser_snapshot"
  ) {
    return {
      name: request.name,
      summary: "Returned bounded public page text.",
      data: {
        sessionId: page.sessionId,
        url: page.url,
        title: page.title,
        text: page.text,
      },
    };
  }
  return {
    name: request.name,
    summary: "Safe browser wait completed without navigation.",
    data: { sessionId: page.sessionId, url: page.url },
  };
}

function executePhase10ControlTool(
  request: RufloToolRequest,
  registry: RufloToolRegistry,
): RufloToolResult {
  const tools = registry.list("ruflo");
  const enabled = tools.filter((tool) => tool.enabled);
  const disabled = tools.filter((tool) => !tool.enabled);
  const base = {
    phase: 10,
    original: RUFLO_PHASE10_ORIGINAL,
    originalDeclarationCount: RUFLO_PHASE10_ORIGINAL_DECLARATION_COUNT,
    additionalPluginDeclarationCount:
      RUFLO_PHASE10_ADDITIONAL_PLUGIN_DECLARATION_COUNT,
    disabledImportedDeclarationCount: RUFLO_PHASE10_DISABLED_DECLARATION_COUNT,
    registeredToolCount: tools.length,
    enabledToolCount: enabled.length,
  };
  if (request.name === "phase10_provenance") {
    return {
      name: request.name,
      summary: "Returned bounded Phase 10 provenance records.",
      data: {
        ...base,
        tools: enabled
          .filter((tool) => tool.provenance)
          .slice(0, 64)
          .map((tool) => ({
            id: tool.id,
            originalName: tool.provenance?.originalToolName ?? tool.name,
            sourcePath: tool.provenance?.sourcePath,
            revision: tool.provenance?.originalRevision,
            license: tool.provenance?.license,
            reuseMode: tool.provenance?.reuseMode,
          })),
      },
    };
  }
  if (request.name === "phase10_limits") {
    return {
      name: request.name,
      summary: "Returned bounded Phase 10 resource limits.",
      data: {
        ...base,
        limits: enabled.slice(0, 64).map((tool) => ({
          id: tool.id,
          timeoutMs: tool.timeoutMs,
          resourceLimits: tool.resourceLimits,
          riskLevel: tool.riskLevel,
          approvalRequired: tool.approvalRequired,
        })),
      },
    };
  }
  if (request.name === "phase10_security") {
    return {
      name: request.name,
      summary: "Returned Phase 10 security boundary status.",
      data: {
        ...base,
        disabledToolCount: disabled.length,
        disabledFamilies: [
          ...new Set(disabled.map((tool) => tool.id.split(/[_:]/)[0])),
        ].sort(),
        controls: [
          "unified_registry",
          "server_authorization",
          "bounded_schema",
          "audit_trace",
          "workspace_boundary",
          "public_https_ssrf_policy",
          "fixed_command_terminal",
        ],
      },
    };
  }
  if (request.name === "phase10_audit") {
    const sessionId =
      typeof request.input.sessionId === "string"
        ? request.input.sessionId.slice(0, 120)
        : undefined;
    return {
      name: request.name,
      summary: "Returned bounded Phase 10 audit records.",
      data: {
        ...base,
        records: rufloToolAuditLog
          .list({ sessionId })
          .slice(-24)
          .map((record) => ({
            id: record.id,
            executionId: record.executionId,
            toolId: record.toolId,
            executionStatus: record.executionStatus,
            errorCategory: record.errorCategory,
            durationMs: record.durationMs,
          })),
      },
    };
  }
  return {
    name: request.name,
    summary: "Returned the verified Phase 10 tool inventory summary.",
    data: {
      ...base,
      enabledToolIds: enabled.map((tool) => tool.id).slice(0, 400),
      disabledToolIds: disabled.map((tool) => tool.id).slice(0, 160),
    },
  };
}

function createSession(
  task: string,
  input: RufloRunInput,
  limits: RufloLimits,
): RufloSession {
  const timestamp = new Date().toISOString();
  return {
    id: input.sessionId ?? randomUUID(),
    task: task.slice(0, 2_000),
    intent: classifyCodingIntent(task),
    status: "running",
    plan: {
      goal: task.slice(0, 2_000),
      steps: [
        {
          id: "inspect-repository",
          title: "Inspect workspace",
          description:
            "Inspect bounded local or repository evidence before provider-guided planning.",
          status: "active",
        },
      ],
    },
    iteration: 0,
    toolCalls: 0,
    retries: 0,
    selectedFiles: uniquePaths(input.selectedFiles ?? []),
    discoveredFiles: [],
    context: "",
    contextState: "unknown",
    observations: [],
    events: [],
    proposalReady: false,
    providerAttempts: [],
    agentExecutions: [],
    agentLimits: {
      maxAgentsPerSession: limits.maxAgentsPerSession,
      maxRetries: limits.maxRetries,
      maxTotalIterations: limits.maxTotalIterations,
    },
    capability: input.capability,
    budget: input.budget
      ? ({ ...input.budget } as RufloBudgetLimits)
      : undefined,
    usage: input.costTracker?.getSessionTotals(input.sessionId ?? ""),
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

function normalizePlanStepStatuses(plan: RufloPlan): void {
  let activeSeen = false;
  for (const step of plan.steps) {
    if (!activeSeen) {
      step.status = "active";
      activeSeen = true;
    } else {
      step.status = "pending";
    }
  }
}

function advancePlanAfterTool(session: RufloSession): void {
  const activeIndex = session.plan.steps.findIndex(
    (step) => step.status === "active",
  );
  if (activeIndex < 0) return;
  session.plan.steps[activeIndex]!.status = "completed";
  const next = session.plan.steps[activeIndex + 1];
  if (next) next.status = "active";
}

function hasCompletedRepositoryInspection(session: RufloSession): boolean {
  return session.observations.some(
    (observation) =>
      observation.tool === "inspect_repository" &&
      observation.status === "completed",
  );
}

function firstUnreadPlannedFile(session: RufloSession): string | undefined {
  const completedReads =
    session.observations
      .filter((observation) => observation.tool === "read_file" && observation.status === "completed")
      .map((observation) => readResultPath(observation.result))
      .filter((path): path is string => Boolean(path));
  for (const planned of session.plan?.affectedFiles ?? []) {
    if (planned.operation === "create" || planned.operation === "directory_create") continue;
    const sourcePath = planned.operation === "rename" ? planned.fromPath : planned.path;
    if (sourcePath && !completedReads.some((readPath) => rufloPathsEquivalent(readPath, sourcePath))) return sourcePath;
  }
  return undefined;
}

function plannerInput(
  input: RufloRunInput,
  provider: AiProvider,
  session: RufloSession,
  cancellation?: { signal?: AbortSignal },
): RufloPlannerInput {
  return {
    provider,
    model: input.model,
    task: session.task,
    repository: input.repository,
    workspace: input.workspace,
    selectedFiles: getRufloInspectionScope(session),
    context: session.context,
    memoryContext: input.memoryContext,
    cancellation,
  };
}

function plannerObservations(
  session: RufloSession,
): { observations: RufloPlannerObservation[] } {
  const recent = session.observations.slice(-MAX_RUFLO_OBSERVATIONS_IN_PROMPT);
  const seenSnapshots = new Set<string>();
  const retained: RufloPlannerObservation[] = [];
  for (let index = recent.length - 1; index >= 0; index -= 1) {
    const observation = recent[index]!;
    const snapshot = observation.tool === "read_file" && observation.status === "completed"
      ? readSnapshot(observation.result)
      : undefined;
    if (snapshot) {
      const key = `${snapshot.path}\u0000${snapshot.content}`;
      if (seenSnapshots.has(key)) {
        continue;
      }
      seenSnapshots.add(key);
    }
    retained.push(observation);
  }
  return { observations: retained.reverse() };
}

function readSnapshot(value: unknown): { path: string; content: string } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const result = value as Record<string, unknown>;
  if (typeof result.path !== "string" || typeof result.content !== "string") return undefined;
  const path = normalizeRufloRelativePath(result.path);
  if (!path) return undefined;
  return { path, content: result.content };
}

function normalizeLimits(input: Partial<RufloLimits> | undefined): RufloLimits {
  const value = input ?? {};
  return {
    maxIterations: positiveLimit(
      value.maxIterations,
      DEFAULT_RUFLO_LIMITS.maxIterations,
      1,
      32,
    ),
    maxToolCalls: positiveLimit(
      value.maxToolCalls,
      DEFAULT_RUFLO_LIMITS.maxToolCalls,
      1,
      64,
    ),
    maxRuntimeMs: positiveLimit(
      value.maxRuntimeMs,
      DEFAULT_RUFLO_LIMITS.maxRuntimeMs,
      1,
      300_000,
    ),
    maxRetries: positiveLimit(
      value.maxRetries,
      DEFAULT_RUFLO_LIMITS.maxRetries,
      0,
      5,
    ),
    maxAgentsPerSession: positiveLimit(
      value.maxAgentsPerSession,
      DEFAULT_RUFLO_LIMITS.maxAgentsPerSession,
      1,
      5,
    ),
    maxTotalIterations: positiveLimit(
      value.maxTotalIterations,
      DEFAULT_RUFLO_LIMITS.maxTotalIterations,
      1,
      32,
    ),
  };
}

function positiveLimit(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  return Number.isFinite(value)
    ? Math.max(min, Math.min(max, Math.floor(value as number)))
    : fallback;
}

async function runPlannerWithFailover<T>(
  providers: AiProvider[],
  limits: RufloLimits,
  session: RufloSession,
  nowMs: () => number,
  operation: (provider: AiProvider) => Promise<T>,
  label: string,
): Promise<T> {
  let lastError: unknown = new Error(`Ruflo ${label} failed.`);
  for (let retry = 0; retry <= limits.maxRetries; retry += 1) {
    for (const provider of providers) {
      session.providerAttempts.push(provider.id);
      try {
        return await operation(provider);
      } catch (error) {
        lastError = error;
        if (!isRecoverable(error)) break;
      }
    }
    if (!isRecoverable(lastError) || retry >= limits.maxRetries) break;
    session.retries += 1;
    addEvent(
      session,
      "retry",
      `Retrying ${label} after a recoverable provider failure.`,
      nowMs,
    );
  }
  if (lastError instanceof Error) throw lastError;
  throw new Error(`Ruflo ${label} failed: ${errorMessage(lastError)}`);
}

async function runToolWithRetry(
  tools: RufloToolExecutor,
  request: RufloToolRequest,
  limits: RufloLimits,
  session: RufloSession,
  nowMs: () => number,
  elapsed: () => number,
  parentSignal?: AbortSignal,
): Promise<RufloToolResult> {
  let lastError: unknown = new Error(`${request.name} failed.`);
  for (let retry = 0; retry <= limits.maxRetries; retry += 1) {
    if (elapsed() >= limits.maxRuntimeMs)
      throw new RufloRuntimeDeadlineError("session_parent_deadline_check");
    try {
      return await withRuntimeBudget(
        (signal) =>
          tools.execute({
            ...request,
            cancellation: {
              ...request.cancellation,
              signal,
            },
          }),
        elapsed,
        limits.maxRuntimeMs,
        parentSignal,
      );
    } catch (error) {
      lastError = error;
      if (!isRecoverable(error) || retry >= limits.maxRetries) break;
      if (session.toolCalls >= limits.maxToolCalls) break;
      session.toolCalls += 1;
      session.retries += 1;
      addEvent(
        session,
        "retry",
        `Retrying bounded ${request.name} after a recoverable tool failure.`,
        nowMs,
      );
    }
  }
  if (lastError instanceof RufloRuntimeDeadlineError) throw lastError;
  throw new Error(
    `Ruflo tool ${request.name} failed: ${errorMessage(lastError)}`,
  );
}

async function withRuntimeBudget<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  elapsed: () => number,
  maxRuntimeMs: number,
  parentSignal?: AbortSignal,
): Promise<T> {
  const remaining = calculateRufloRemainingBudget(maxRuntimeMs, elapsed());
  if (remaining <= 0)
    throw new RufloRuntimeDeadlineError("session_parent_deadline_check");
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let deadlineReached = false;
  let removeParentAbortListener: (() => void) | undefined;
  try {
    const operationPromise = Promise.resolve().then(() =>
      operation(controller.signal),
    );
    const races: Promise<T>[] = [
      operationPromise,
      new Promise<T>((_, reject) => {
        timeout = setTimeout(
          () => {
            deadlineReached = true;
            controller.abort();
            reject(
              new RufloRuntimeDeadlineError("session_parent_deadline_timer"),
            );
          },
          remaining,
        );
      }),
    ];
    if (parentSignal) {
      races.push(new Promise<T>((_, reject) => {
        const onParentAbort = () => {
          deadlineReached = true;
          controller.abort();
          reject(new RufloRuntimeDeadlineError("session_parent_deadline_timer"));
        };
        if (parentSignal.aborted) {
          onParentAbort();
        } else {
          parentSignal.addEventListener("abort", onParentAbort, { once: true });
          removeParentAbortListener = () =>
            parentSignal.removeEventListener("abort", onParentAbort);
        }
      }));
    }
    return await Promise.race(races);
  } catch (error) {
    if (deadlineReached)
      throw new RufloRuntimeDeadlineError("session_parent_deadline_timer");
    throw error;
  } finally {
    if (timeout) clearTimeout(timeout);
    removeParentAbortListener?.();
  }
}

function enforceDecision(
  decision: RufloDecision,
  session: RufloSession,
): RufloDecision {
  if (session.intent === "informational") {
    const inspected = session.observations.some(
      (item) =>
        item.tool === "inspect_repository" && item.status === "completed",
    );
    if (!inspected)
      return {
        action: "inspect_repository",
        reasoning:
          "Informational requests must begin with fresh repository inspection.",
      };
    const readablePath = getRufloInspectionScope(session).find(
      (candidate) =>
        !session.observations.some(
          (item) =>
            item.tool === "read_file" &&
            item.result &&
            Boolean(readResultPath(item.result) && rufloPathsEquivalent(readResultPath(item.result)!, candidate)),
        ),
    );
    if (readablePath)
      return {
        action: "read_file",
        reasoning:
          "Read one bounded source file before answering the informational request.",
        input: { path: readablePath },
      };
    return {
      action: "prepare_proposal",
      reasoning:
        "Repository evidence is sufficient to answer without preparing a proposal.",
    };
  }
  if (
    session.contextState === "empty_workspace" &&
    isCreationRequest(session.task)
  ) {
    return {
      action: "prepare_proposal",
      reasoning:
        "The workspace is empty and this is a valid creation task; proceed to an approval-gated new-file proposal.",
    };
  }
  if (
    decision.action === "inspect_repository" &&
    session.observations.some(
      (item) =>
        item.tool === "inspect_repository" && item.status === "completed",
    )
  ) {
    return nextInspectionDecision(
      session,
      "Repository inspection is already complete.",
    );
  }
  if (
    decision.action === "prepare_proposal" &&
    session.discoveredFiles.length === 0 &&
    session.contextState !== "empty_workspace"
  ) {
    return nextInspectionDecision(
      session,
      "Readable evidence is required before proposal-ready state.",
    );
  }
  if (decision.action === "read_file") {
    const requested = cleanPath(decision.input?.path);
    const path =
      requested &&
      !session.observations.some(
        (item) =>
          item.tool === "read_file" &&
          item.result &&
          Boolean(readResultPath(item.result) && rufloPathsEquivalent(readResultPath(item.result)!, requested)),
      )
        ? requested
        : getRufloInspectionScope(session).find(
            (candidate) =>
              !session.observations.some(
                (item) =>
                  item.tool === "read_file" &&
                  item.result &&
                  Boolean(readResultPath(item.result) && rufloPathsEquivalent(readResultPath(item.result)!, candidate)),
              ),
          );
    if (!path) {
      return session.discoveredFiles.length
        ? {
            action: "prepare_proposal",
            reasoning: "All bounded relevant files have been read.",
          }
        : nextInspectionDecision(
            session,
            "A bounded file is needed for evidence.",
          );
    }
    return { ...decision, input: { ...decision.input, path } };
  }
  if (decision.action === "search_repository" && !decision.input?.query) {
    return {
      ...decision,
      input: { ...decision.input, query: session.task.slice(0, 240) },
    };
  }
  return decision;
}

function nextInspectionDecision(
  session: RufloSession,
  reasoning: string,
): RufloDecision {
  const path = getRufloInspectionScope(session).find(
    (candidate) =>
      !session.observations.some(
        (item) =>
          item.tool === "read_file" &&
          item.result &&
          Boolean(readResultPath(item.result) && rufloPathsEquivalent(readResultPath(item.result)!, candidate)),
      ),
  );
  if (path) return { action: "read_file", reasoning, input: { path } };
  return {
    action: "search_repository",
    reasoning,
    input: { query: session.task.slice(0, 240) },
  };
}

function buildToolRequest(
  decision: RufloDecision,
  input: RufloRunInput,
  session: RufloSession,
): RufloToolRequest {
  if (decision.action === "prepare_proposal")
    throw new RufloRuntimeInputError(
      "Proposal preparation is a runtime state, not an executable tool.",
    );
  return {
    tool: decision.action,
    name: decision.action,
    session: session.id,
    input: decision.input ?? {},
    validatedInput: decision.input ?? {},
    executionId: randomUUID(),
    authorization: {
      permissions: [
        "repository:read",
        "workspace:read",
        "memory:read",
        "memory:write",
        "terminal:execute",
        "network:outbound",
      ],
      approved: false,
      decision: "not_checked",
    },
    cancellation: {},
    repository: input.repository,
    workspace: input.workspace,
    task: session.task,
    sessionId: session.id,
  };
}

function normalizeRufloToolResult(
  result: RufloToolResult,
  executionId: string,
): RufloToolResult {
  return {
    ...result,
    success: result.success ?? true,
    tool: result.tool ?? result.name,
    executionId: result.executionId ?? executionId,
    result: result.result ?? result.data,
    retryable: result.retryable ?? false,
    metadata: result.metadata ?? {},
  };
}

function observeToolResult(
  session: RufloSession,
  result: RufloToolResult,
  toolCallId: string,
): RufloObservation {
  const boundedData = boundValue(result.data);
  const observation: RufloObservation = {
    id: randomUUID(),
    toolCallId,
    iteration: session.iteration,
    tool: result.name,
    status: "completed",
    summary: result.summary.slice(0, 500),
    result: boundedData,
  };
  session.observations.push(observation);
  if (result.name === "inspect_repository" || result.name === "read_file") {
    session.context = `${session.context}\n\n${JSON.stringify(boundedData)}`
      .trim()
      .slice(0, 32_000);
  } else {
    session.context =
      `${session.context}\n\nSearch observation: ${JSON.stringify(boundedData)}`
        .trim()
        .slice(0, 32_000);
  }
  return observation;
}

function completeInformationalSession(
  session: RufloSession,
  nowMs: () => number,
  publish?: () => void,
  input?: RufloRunInput,
): RufloSession {
  const files = uniquePaths(session.discoveredFiles);
  const readFiles = session.observations
    .filter((item) => item.tool === "read_file" && item.status === "completed")
    .map((item) => readResultPath(item.result))
    .filter((path): path is string => Boolean(path));
  session.status = "completed";
  session.proposalReady = false;
  const sourceLabel = input?.repository
    ? "the connected GitHub repository"
    : input?.workspace
      ? "the current local workspace"
      : "the available source context";
  const githubNotice = input?.repository
    ? ""
    : " NOT VERIFIED — no active GitHub connection.";
  session.informationalResult = {
    summary: readFiles.length
      ? `Inspected ${sourceLabel} and read ${readFiles.join(", ")}. No change proposal was created.${githubNotice}`
      : `Inspected ${sourceLabel} and identified ${files.length} bounded file(s). No change proposal was created.${githubNotice}`,
    files,
    context: session.context.slice(0, 32_000),
  };
  addEvent(session, "completed", session.informationalResult.summary, nowMs);
  const finished = finishSession(session, nowMs);
  publish?.();
  return finished;
}

function isEmptyWorkspaceInspection(
  result: RufloToolResult,
  input: RufloRunInput,
): boolean {
  if (
    !input.workspace ||
    result.name !== "inspect_repository" ||
    !result.data ||
    typeof result.data !== "object"
  )
    return false;
  const data = result.data as Record<string, unknown>;
  return (
    Array.isArray(data.structure) &&
    data.structure.length === 0 &&
    Array.isArray(data.entryPoints) &&
    data.entryPoints.length === 0
  );
}

async function inspectRepositoryProjectFiles(
  task: string,
  overview: RepositoryOverview,
  explicit: string[],
): Promise<{ files: string[]; context: string }> {
  const knownPaths = overview.files.map((file) => file.path);
  const knownByNormalizedPath = new Map<string, string>();
  for (const path of knownPaths) {
    const normalized = normalizeRufloRelativePath(path);
    if (normalized && !knownByNormalizedPath.has(normalized)) knownByNormalizedPath.set(normalized, path);
  }

  const queued = selectRepositoryFiles(task, overview, explicit);
  const queuedPaths = new Set(queued.map((path) => normalizeRufloRelativePath(path)).filter(Boolean));
  const files: string[] = [];
  const snippets: string[] = [];
  while (queued.length && files.length < 20) {
    const requested = queued.shift()!;
    const normalized = normalizeRufloRelativePath(requested);
    const candidate = normalized ? knownByNormalizedPath.get(normalized) : undefined;
    if (!candidate) continue;

    try {
      const result = await readRepositoryFile(overview.repository, candidate);
      const inspectedPath = normalizeRufloRelativePath(result.path);
      if (
        !inspectedPath ||
        !knownByNormalizedPath.has(inspectedPath) ||
        files.some((item) => normalizeRufloRelativePath(item) === inspectedPath)
      ) continue;
      const canonicalPath = knownByNormalizedPath.get(inspectedPath)!;
      files.push(canonicalPath);
      snippets.push(`### FILE: ${canonicalPath}${result.truncated ? " (truncated)" : ""}\n${result.content.slice(0, 12_000)}`);

      if (files.length < 20) {
        const dependencyPaths = overview.dependencies
          .filter((dependency) => normalizeRufloRelativePath(dependency.from) === inspectedPath)
          .map((dependency) => dependency.to);
        const referencedPaths = findReferencedProjectPaths(canonicalPath, result.content, knownPaths);
        const additions = [...dependencyPaths, ...referencedPaths]
          .map((path) => {
            const normalizedPath = normalizeRufloRelativePath(path);
            return normalizedPath ? knownByNormalizedPath.get(normalizedPath) : undefined;
          })
          .filter((path): path is string => Boolean(path))
          .filter((path) => {
            const normalizedPath = normalizeRufloRelativePath(path)!;
            if (queuedPaths.has(normalizedPath)) return false;
            queuedPaths.add(normalizedPath);
            return true;
          });
        queued.unshift(...additions);
      }
    } catch {
      // Failed reads are discovery only and must not become planner scope.
    }
  }

  const structure = overview.files.slice(0, 120).map((file) => `FILE ${file.path}`).join("\n") || "(no readable repository files)";
  const context = `RELEVANT FILE CONTENT\n${snippets.join("\n\n") || "(no readable source files yet)"}\n\nPROJECT STRUCTURE\n${structure}\n\nENTRY POINTS\n${overview.entryPoints.slice(0, 20).join(", ") || "(none discovered)"}\n\nFRAMEWORK\n${overview.framework}\n\nLANGUAGE\n${overview.language}\n\nDEPENDENCIES\n${overview.dependencies.slice(0, 120).map((dependency) => `${dependency.from} -> ${dependency.to}`).join("\n") || "(none discovered)"}`;
  return { files, context: context.slice(0, 64_000) };
}

function selectRepositoryFiles(
  task: string,
  overview: RepositoryOverview,
  explicit: string[],
): string[] {
  const verifiedExplicit = explicit
    .map((path) => overview.files.find((file) => file.path === path)?.path)
    .filter((path): path is string => Boolean(path));
  if (verifiedExplicit.length)
    return uniquePaths(verifiedExplicit).slice(0, 20);
  const terms = task
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((term) => term.length > 2);
  const scored = overview.files
    .map((file) => {
      let score = 0;
      const lower = file.path.toLowerCase();
      for (const term of terms) if (lower.includes(term)) score += 5;
      if (
        file.path === "package.json" ||
        /(^|\/)(app|main|index|server)\.[cm]?[jt]sx?$/.test(lower)
      )
        score += 4;
      if (
        /(api|route|server|database|auth|schema)/i.test(task) &&
        ["api-server", "database", "authentication"].includes(file.category)
      )
        score += 6;
      if (
        /(ui|component|page|frontend|style|react)/i.test(task) &&
        ["react-component", "styling"].includes(file.category)
      )
        score += 6;
      return { path: file.path, score };
    })
    .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  return uniquePaths([
    ...overview.entryPoints,
    ...overview.files
      .filter((file) => /(^|\/)index\.html?$/i.test(file.path))
      .map((file) => file.path),
    ...scored.filter((file) => file.score > 0).map((file) => file.path),
  ]).slice(0, 20);
}

function compactOverview(
  overview: RepositoryOverview,
  files: string[],
): Record<string, unknown> {
  return {
    repository: overview.repository,
    framework: overview.framework,
    language: overview.language,
    packageManager: overview.packageManager,
    entryPoints: overview.entryPoints.slice(0, 20),
    relevantFiles: files,
    architecture: overview.architecture.slice(0, 12),
    files: overview.files
      .filter((file) => files.includes(file.path))
      .slice(0, 20),
  };
}

function readResultPath(value: unknown): string | undefined {
  return value &&
    typeof value === "object" &&
    "path" in value &&
    typeof value.path === "string"
    ? normalizeRufloScopePath(value.path)
    : undefined;
}

function uniqueProviders(providers: AiProvider[]): AiProvider[] {
  return providers.filter(
    (provider, index, all) =>
      all.findIndex((candidate) => candidate.id === provider.id) === index,
  );
}

function uniquePaths(paths: readonly string[]): string[] {
  return [
    ...new Set(
      paths
        .map((path) => normalizeRufloRelativePath(path))
        .filter((path): path is string => Boolean(path)),
    ),
  ].slice(0, 20);
}

function uniqueScopePaths(paths: readonly string[]): string[] {
  return [
    ...new Set(
      paths
        .map((path) => normalizeRufloScopePath(path))
        .filter((path): path is string => Boolean(path)),
    ),
  ].slice(0, 20);
}

function cleanPath(value: unknown): string | undefined {
  return normalizeRufloRelativePath(value);
}

function boundValue(value: unknown): unknown {
  if (typeof value === "string") return value.slice(0, 12_000);
  if (Array.isArray(value)) return value.slice(0, 40).map(boundValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .slice(0, 40)
      .map(([key, item]) => [key, boundValue(item)]),
  );
}

function isRecoverable(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if ("retryable" in error && error.retryable === true) return true;
  if (
    "code" in error &&
    [
      "rate_limited",
      "timeout",
      "temporary_failure",
      "not_configured",
      "context_limit",
    ].includes(String(error.code))
  )
    return true;
  return false;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function failSession(
  session: RufloSession,
  code: RufloRuntimeError["code"],
  error: unknown,
  nowMs: () => number,
  publish?: () => void,
): RufloSession {
  session.status = "failed";
  session.proposalReady = false;
  session.error = {
    code,
    message: errorMessage(error),
    cause: error instanceof Error ? error.name : undefined,
  };
  addEvent(session, "failed", session.error.message, nowMs);
  const finished = finishSession(session, nowMs);
  publish?.();
  return finished;
}

function finishSession(
  session: RufloSession,
  nowMs: () => number,
): RufloSession {
  session.updatedAt = new Date(nowMs()).toISOString();
  return session;
}

function addEvent(
  session: RufloSession,
  type: RufloEvent["type"],
  message: string,
  nowMs: () => number,
  narration?: string,
): void {
  session.events.push({
    id: randomUUID(),
    type,
    message: message.slice(0, 1_000),
    ...(narration ? { narration: narration.slice(0, 900) } : {}),
    iteration: session.iteration,
    timestamp: new Date(nowMs()).toISOString(),
  });
  session.updatedAt = new Date(nowMs()).toISOString();
}
