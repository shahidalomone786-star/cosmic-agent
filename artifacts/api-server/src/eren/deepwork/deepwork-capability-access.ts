import { randomUUID } from "node:crypto";
import { redactSecretsInObject } from "../../lib/redact-secrets";
import { discoverCapabilitiesForUser } from "../capabilities";
import { createInitialErenSessionState } from "../eren-service";
import {
  getTitanFileLockConflict,
  TITAN_MUTATING_FILE_TOOLS,
  extractTargetPathsForLock,
} from "../eren-titans";
import {
  executeErenToolCall,
  getErenFunctionDeclarationsForModel,
} from "../eren-tools";
import type { ErenLoopConfig, ErenModelClient } from "../eren-types";
import { wrapUntrustedExternalContent } from "./deepwork-context";
import {
  DEEPWORK_FORBIDDEN_TOOLS,
  DEEPWORK_HIGH_RISK_TOOLS,
} from "./deepwork-policy";
import type {
  DeepWorkApprovalState,
  DeepWorkRunRecord,
  DeepWorkWorkerDependencies,
} from "./deepwork-types";

const EXTERNAL_UNTRUSTED_TOOLS = new Set([
  "web_search",
  "web_fetch",
  "cloud_browser",
  "execute_mcp_tool",
]);

export function getAllowedDeepWorkDeclarations(run: DeepWorkRunRecord): unknown[] {
  const allowed = new Set(run.capabilityGrantJson.allowedToolNames);
  const decls = getErenFunctionDeclarationsForModel(
    run.modelSnapshotJson.modelId,
    `${run.objective} ${run.directive}`,
  );
  return decls.filter(
    (decl) =>
      allowed.has(decl.name) && !DEEPWORK_FORBIDDEN_TOOLS.has(decl.name),
  );
}

export async function listDeepWorkAvailableCapabilities(userId: string) {
  return discoverCapabilitiesForUser({ userId }).catch(() => null);
}

export type DeepWorkToolExecutionOutcome =
  | {
      kind: "executed";
      ok: boolean;
      result: Record<string, unknown>;
      changedFiles: string[];
      inspectedLocations: string[];
      sources: Array<{
        title: string;
        urlOrPath: string;
        verificationStatus: "REAL" | "FIXTURE" | "NOT_VERIFIED";
        excerpt?: string;
      }>;
    }
  | {
      kind: "blocked";
      reason: string;
    }
  | {
      kind: "approval_required";
      approval: DeepWorkApprovalState;
    };

export async function executeDeepWorkTool(input: {
  run: DeepWorkRunRecord;
  workspaceOwnerId: string;
  toolName: string;
  args: Record<string, unknown>;
  toolCallId?: string;
  readSet: Set<string>;
  signal?: AbortSignal;
  modelClient?: ErenModelClient;
  deps?: DeepWorkWorkerDependencies;
}): Promise<DeepWorkToolExecutionOutcome> {
  const { run, toolName, args } = input;

  if (DEEPWORK_FORBIDDEN_TOOLS.has(toolName)) {
    return {
      kind: "blocked",
      reason: `Tool '${toolName}' is forbidden inside DeepWork to prevent recursive background delegation or foreground UI hijacking.`,
    };
  }

  if (!run.capabilityGrantJson.allowedToolNames.includes(toolName)) {
    return {
      kind: "blocked",
      reason: `Tool '${toolName}' is not permitted under DeepWork executionMode='${run.executionMode}'.`,
    };
  }

  if (
    run.executionMode === "read_only" &&
    (TITAN_MUTATING_FILE_TOOLS.has(toolName) ||
      toolName === "run_command" ||
      toolName === "db_execute" ||
      toolName === "set_env")
  ) {
    return {
      kind: "blocked",
      reason: `Mutation tool '${toolName}' blocked: DeepWork run is scoped to read_only mode.`,
    };
  }

  if (
    toolName === "summon_titan" &&
    run.usageJson.titanCalls >= (run.capabilityGrantJson.maxTitanCalls ?? 4)
  ) {
    return {
      kind: "blocked",
      reason: `DeepWork Titan call budget reached (${run.usageJson.titanCalls}/${run.capabilityGrantJson.maxTitanCalls}).`,
    };
  }

  // Coordinate file locks with foreground Titans
  if (TITAN_MUTATING_FILE_TOOLS.has(toolName)) {
    const targetPaths = extractTargetPathsForLock(toolName, args);
    if (targetPaths.length > 0) {
      const conflict = getTitanFileLockConflict({
        workspaceOwnerId: input.workspaceOwnerId,
        projectId: run.workspaceId,
        paths: targetPaths,
        holderId: `deepwork:${run.id}`,
      });
      if (conflict) {
        return {
          kind: "blocked",
          reason: `File lock conflict on '${conflict.path}' held by active worker/Titan (${conflict.holderId}). Defer write and report instead.`,
        };
      }
    }
  }

  // High-risk approval gate unless explicitly approved for this action
  const alreadyApproved =
    run.approvalStateJson &&
    run.approvalStateJson.status === "approved" &&
    run.approvalStateJson.actionName === toolName;

  if (
    DEEPWORK_HIGH_RISK_TOOLS.has(toolName) &&
    run.capabilityGrantJson.requireApprovalForHighRisk &&
    !alreadyApproved
  ) {
    return {
      kind: "approval_required",
      approval: {
        approvalId: randomUUID(),
        actionName: toolName,
        riskTier: "high",
        paramsSummary: redactSecretsInObject(args) as Record<string, unknown>,
        reason: `DeepWork requested high-risk tool '${toolName}', which requires explicit user approval before execution.`,
        status: "pending",
        requestedAt: new Date().toISOString(),
      },
    };
  }

  if (input.deps?.toolExecutorOverride) {
    const overrideResult = await input.deps.toolExecutorOverride({
      run,
      toolName,
      args,
      signal: input.signal,
    });
    const normalized = redactSecretsInObject(overrideResult) as Record<
      string,
      unknown
    >;
    const sources: Array<{
      title: string;
      urlOrPath: string;
      verificationStatus: "REAL" | "FIXTURE" | "NOT_VERIFIED";
      excerpt?: string;
    }> = [];
    if (Array.isArray(normalized.sources)) {
      for (const s of normalized.sources) {
        if (s && typeof s === "object") {
          const rec = s as Record<string, unknown>;
          sources.push({
            title: String(rec.title ?? rec.url ?? "Source"),
            urlOrPath: String(rec.url ?? rec.urlOrPath ?? ""),
            verificationStatus:
              rec.verificationStatus === "REAL" ||
              rec.verificationStatus === "FIXTURE"
                ? rec.verificationStatus
                : "NOT_VERIFIED",
          });
        }
      }
    }
    const wrapped = EXTERNAL_UNTRUSTED_TOOLS.has(toolName)
      ? {
          ...normalized,
          untrustedExternalData: wrapUntrustedExternalContent(
            toolName,
            JSON.stringify(normalized),
          ),
        }
      : normalized;
    return {
      kind: "executed",
      ok: normalized.ok !== false,
      result: wrapped,
      changedFiles: Array.isArray(normalized.changedFiles)
        ? normalized.changedFiles.map(String)
        : [],
      inspectedLocations:
        typeof args.path === "string" && args.path.trim()
          ? [args.path.trim()]
          : [],
      sources,
    };
  }

  const ephemeralSession = createInitialErenSessionState({
    id: run.parentTaskId,
    conversationId: run.conversationId,
    ownerId: run.userId,
    workspaceOwnerId: input.workspaceOwnerId,
    workspaceId: run.workspaceId,
    projectId: run.workspaceId,
    task: run.objective,
    model: run.modelSnapshotJson.modelId,
  });

  const loopConfig: ErenLoopConfig = {
    enableModelRouting: false,
    allowModelFallback: run.modelSnapshotJson.routingPreferences.allowModelFallback,
    allowModelEscalation: run.modelSnapshotJson.routingPreferences.allowModelEscalation,
    disableAutoMemory: true,
    deepworkRunId: run.id,
    titanDepth: 1,
    ...(input.deps?.executeWebSearch
      ? {
          executeWebSearch: async (searchInput) => {
            const res = await input.deps!.executeWebSearch!(searchInput);
            return {
              answer: res.answer,
              sources: res.sources,
            };
          },
        }
      : {}),
  };

  const execution = await executeErenToolCall({
    session: ephemeralSession,
    readSet: input.readSet,
    toolName,
    args,
    toolCallId: input.toolCallId,
    modelClient: input.modelClient,
    config: loopConfig,
    signal: input.signal,
  });

  const sanitizedResult = redactSecretsInObject(execution.result) as Record<
    string,
    unknown
  >;
  const finalResult = EXTERNAL_UNTRUSTED_TOOLS.has(toolName)
    ? {
        ...sanitizedResult,
        untrustedExternalData: wrapUntrustedExternalContent(
          toolName,
          JSON.stringify(sanitizedResult),
        ),
      }
    : sanitizedResult;

  const sources: Array<{
    title: string;
    urlOrPath: string;
    verificationStatus: "REAL" | "FIXTURE" | "NOT_VERIFIED";
    excerpt?: string;
  }> = [];

  if (Array.isArray(sanitizedResult.sources)) {
    for (const s of sanitizedResult.sources) {
      if (s && typeof s === "object") {
        const rec = s as Record<string, unknown>;
        if (typeof rec.url === "string" && rec.url) {
          sources.push({
            title: String(rec.title ?? rec.url),
            urlOrPath: rec.url,
            verificationStatus: input.deps?.executeWebSearch ? "FIXTURE" : "REAL",
          });
        }
      }
    }
  }
  if (toolName === "web_fetch" && typeof args.url === "string" && execution.ok) {
    sources.push({
      title: String(sanitizedResult.title ?? args.url),
      urlOrPath: args.url,
      verificationStatus: "REAL",
    });
  }

  const inspectedLocations: string[] = [];
  if (typeof args.path === "string" && args.path.trim()) {
    inspectedLocations.push(args.path.trim());
  }

  return {
    kind: "executed",
    ok: execution.ok,
    result: finalResult,
    changedFiles: ephemeralSession.changedFiles.map((f) => f.path),
    inspectedLocations,
    sources,
  };
}
