import crypto from "node:crypto";
import {
  acquireTitanFileLocks,
  EREN_MAX_TITAN_CALLS,
  releaseTitanFileLocks,
  TITAN_NAMES,
  type TitanExecutionMode,
  type TitanName,
} from "../eren-titans";
import type { CloudBrowserPolicyOptions, CloudBrowserSessionManager } from "../browser";
import { enforceWorkflowActionSafety } from "./action-safety";
import { compareResearchSources, researchSourceWithCloudBrowser } from "./web-capabilities";
import type { ResearchSourceRecord, SourceComparisonResult } from "./types";

export interface TitanWorkflowAssignment {
  assignmentId: string;
  titanName: TitanName;
  mode: TitanExecutionMode;
  actionName: string;
  capabilityId?: string;
  actionParams: Record<string, unknown>;
  lockPaths?: string[];
  idempotencyKey?: string;
}

export interface TitanWorkflowWorkerOutcome {
  assignmentId: string;
  titanName: TitanName;
  ok: boolean;
  deduplicated?: boolean;
  blockedBySafetyPolicy?: boolean;
  blockedByFileLock?: boolean;
  conflictHolderTitan?: TitanName;
  source?: ResearchSourceRecord;
  findings: string[];
  error?: string;
}

export interface TitanParallelWorkflowResult {
  workflowId: string;
  outcomes: TitanWorkflowWorkerOutcome[];
  comparison?: SourceComparisonResult;
  titanConflicts: Array<{
    type: "file_lock_conflict" | "source_data_contradiction" | "safety_policy_blocked";
    detail: string;
    resolvedBy: string;
  }>;
  mergedFindings: string[];
  titansUsed: number;
}

const completedTitanWorkflowIdempotency = new Map<
  string,
  TitanWorkflowWorkerOutcome
>();

export async function runParallelTitanWorkflowResearch(input: {
  workflowId: string;
  userId: string;
  projectId: string;
  taskId: string;
  assignments: TitanWorkflowAssignment[];
  browserPolicyOptions?: CloudBrowserPolicyOptions;
  browserManager?: CloudBrowserSessionManager;
}): Promise<TitanParallelWorkflowResult> {
  const maxTitans = Math.min(EREN_MAX_TITAN_CALLS, TITAN_NAMES.length);
  const boundedAssignments = input.assignments.slice(0, maxTitans);
  const titanConflicts: TitanParallelWorkflowResult["titanConflicts"] = [];

  const outcomes = await Promise.all(
    boundedAssignments.map(async (assignment, idx): Promise<TitanWorkflowWorkerOutcome> => {
      const titanName = assignment.titanName || TITAN_NAMES[idx % TITAN_NAMES.length]!;
      const idemKey = assignment.idempotencyKey
        ? `${input.userId}:${input.workflowId}:${assignment.idempotencyKey}`
        : null;
      if (idemKey && completedTitanWorkflowIdempotency.has(idemKey)) {
        const prior = completedTitanWorkflowIdempotency.get(idemKey)!;
        return {
          ...prior,
          deduplicated: true,
        };
      }

      // Mandatory safety policy gate: Titans CANNOT perform high-risk or unsafe actions without Eren approval
      const safety = await enforceWorkflowActionSafety({
        userId: input.userId,
        workflowId: input.workflowId,
        actionName: assignment.actionName,
        capabilityId: assignment.capabilityId,
        params: assignment.actionParams,
        isTitanWorker: true,
      });
      if (!safety.allowed) {
        titanConflicts.push({
          type: "safety_policy_blocked",
          detail: `${titanName} blocked from '${assignment.actionName}': ${safety.blockedReason}`,
          resolvedBy: "Eren ActionSafetyPolicy refused unapproved high-risk Titan action.",
        });
        return {
          assignmentId: assignment.assignmentId,
          titanName,
          ok: false,
          blockedBySafetyPolicy: true,
          findings: [],
          error: safety.blockedReason || "Blocked by Action Safety Policy.",
        };
      }

      if (assignment.mode === "read_only" && safety.riskTier !== "low") {
        titanConflicts.push({
          type: "safety_policy_blocked",
          detail: `${titanName} is in read_only mode and cannot execute '${assignment.actionName}' (${safety.riskTier} risk).`,
          resolvedBy: "Eren Titan Coordinator enforced read_only isolation.",
        });
        return {
          assignmentId: assignment.assignmentId,
          titanName,
          ok: false,
          blockedBySafetyPolicy: true,
          findings: [],
          error: `Read-only Titan '${titanName}' cannot run non-low-risk action '${assignment.actionName}'.`,
        };
      }

      const holderId = `titan-${assignment.assignmentId}-${crypto.randomUUID().slice(0, 6)}`;
      if (assignment.lockPaths && assignment.lockPaths.length > 0) {
        const lockRes = acquireTitanFileLocks({
          workspaceOwnerId: input.userId,
          projectId: input.projectId,
          holderId,
          titanName,
          paths: assignment.lockPaths,
        });
        if (!lockRes.ok) {
          titanConflicts.push({
            type: "file_lock_conflict",
            detail: `${titanName} contended with ${lockRes.conflict.titanName} for '${lockRes.conflict.path}'.`,
            resolvedBy: "Serialized lock ownership under Eren coordinator.",
          });
          return {
            assignmentId: assignment.assignmentId,
            titanName,
            ok: false,
            blockedByFileLock: true,
            conflictHolderTitan: lockRes.conflict.titanName,
            findings: [],
            error: `File lock held by ${lockRes.conflict.titanName} on '${lockRes.conflict.path}'.`,
          };
        }
      }

      try {
        const url =
          typeof assignment.actionParams.url === "string"
            ? assignment.actionParams.url
            : "";
        if (!url) {
          const outcome: TitanWorkflowWorkerOutcome = {
            assignmentId: assignment.assignmentId,
            titanName,
            ok: true,
            findings: [
              `${titanName} inspected workflow payload (${assignment.actionName}).`,
            ],
          };
          if (idemKey) completedTitanWorkflowIdempotency.set(idemKey, outcome);
          return outcome;
        }

        const research = await researchSourceWithCloudBrowser({
          userId: input.userId,
          projectId: input.projectId,
          taskId: input.taskId,
          url,
          policyOptions: input.browserPolicyOptions,
          browserManager: input.browserManager,
        });

        const outcome: TitanWorkflowWorkerOutcome = research.ok && research.source
          ? {
              assignmentId: assignment.assignmentId,
              titanName,
              ok: true,
              source: research.source,
              findings: [
                `${titanName} verified ${research.source.url} (${research.source.facts.length} facts, title='${research.source.title}').`,
              ],
            }
          : {
              assignmentId: assignment.assignmentId,
              titanName,
              ok: false,
              findings: [],
              error: research.error || "Research step failed.",
            };

        if (idemKey && outcome.ok) {
          completedTitanWorkflowIdempotency.set(idemKey, outcome);
        }
        return outcome;
      } finally {
        if (assignment.lockPaths && assignment.lockPaths.length > 0) {
          releaseTitanFileLocks({
            workspaceOwnerId: input.userId,
            projectId: input.projectId,
            holderId,
          });
        }
      }
    }),
  );

  const collectedSources = outcomes
    .map((o) => o.source)
    .filter((s): s is ResearchSourceRecord => Boolean(s));

  const comparison =
    collectedSources.length > 0
      ? compareResearchSources(collectedSources)
      : undefined;

  if (comparison) {
    for (const conflict of comparison.contradictions) {
      titanConflicts.push({
        type: "source_data_contradiction",
        detail: conflict.summary,
        resolvedBy:
          "Preserved all competing source URLs and flagged conflict in comparison evidence for Eren verification.",
      });
    }
  }

  return {
    workflowId: input.workflowId,
    outcomes,
    comparison,
    titanConflicts,
    mergedFindings: outcomes.flatMap((o) => o.findings),
    titansUsed: boundedAssignments.length,
  };
}
