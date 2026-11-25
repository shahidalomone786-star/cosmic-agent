import crypto from "node:crypto";
import type { ActionRiskTier, ExecutionChannel } from "@workspace/db";
import { classifyActionRisk, computeActionParamsHash } from "./action-safety";
import type {
  StepSuccessCriterion,
  WorkflowDomain,
  WorkflowPlan,
  WorkflowStepKind,
  WorkflowStepSpec,
} from "./types";

export interface CustomWorkflowStepInput {
  stepKey?: string;
  title: string;
  stepKind: WorkflowStepKind;
  dependsOn?: string[];
  channel?: ExecutionChannel;
  capabilityId?: string;
  actionName: string;
  actionParams?: Record<string, unknown>;
  successCriteria?: StepSuccessCriterion[];
  maxRetries?: number;
  isIdempotent?: boolean;
  riskTier?: ActionRiskTier;
}

export function inferWorkflowDomain(objective: string): WorkflowDomain {
  const lower = objective.toLowerCase();
  if (
    /\b(post|caption|hashtag|instagram|content calendar|social|schedule content|publish)\b/.test(
      lower,
    )
  ) {
    return "content_creation";
  }
  if (/\b(email|gmail|dm|reply|inbox|categorize message|respond to)\b/.test(lower)) {
    return "communication";
  }
  if (
    /\b(google doc|google sheet|spreadsheet|calendar|drive|folder|organize files)\b/.test(
      lower,
    )
  ) {
    return "productivity";
  }
  if (
    /\b(research|compare|sources|pricing|benchmark|analyze|extract|contradict)\b/.test(
      lower,
    )
  ) {
    return "research";
  }
  return "general_web";
}

export function validateWorkflowDag(steps: WorkflowStepSpec[]): {
  valid: boolean;
  topologicalOrder: string[];
  error?: string;
} {
  const byKey = new Map<string, WorkflowStepSpec>();
  for (const s of steps) {
    if (!s.stepKey.trim()) {
      return { valid: false, topologicalOrder: [], error: "Empty stepKey in DAG." };
    }
    if (byKey.has(s.stepKey)) {
      return {
        valid: false,
        topologicalOrder: [],
        error: `Duplicate workflow stepKey '${s.stepKey}'.`,
      };
    }
    byKey.set(s.stepKey, s);
  }

  for (const s of steps) {
    for (const dep of s.dependsOn) {
      if (!byKey.has(dep)) {
        return {
          valid: false,
          topologicalOrder: [],
          error: `Step '${s.stepKey}' depends on unknown step '${dep}'.`,
        };
      }
      if (dep === s.stepKey) {
        return {
          valid: false,
          topologicalOrder: [],
          error: `Self-dependency cycle on step '${s.stepKey}'.`,
        };
      }
    }
  }

  const inDegree = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const s of steps) {
    inDegree.set(s.stepKey, s.dependsOn.length);
    for (const dep of s.dependsOn) {
      const list = adj.get(dep) ?? [];
      list.push(s.stepKey);
      adj.set(dep, list);
    }
  }

  const queue: string[] = [];
  for (const s of steps) {
    if ((inDegree.get(s.stepKey) ?? 0) === 0) {
      queue.push(s.stepKey);
    }
  }

  const topologicalOrder: string[] = [];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    topologicalOrder.push(cur);
    for (const nxt of adj.get(cur) ?? []) {
      const nextDeg = (inDegree.get(nxt) ?? 0) - 1;
      inDegree.set(nxt, nextDeg);
      if (nextDeg === 0) queue.push(nxt);
    }
  }

  if (topologicalOrder.length !== steps.length) {
    return {
      valid: false,
      topologicalOrder: [],
      error: "Workflow dependency graph contains a cycle.",
    };
  }

  return { valid: true, topologicalOrder };
}

function makeStep(input: {
  stepKey: string;
  title: string;
  stepKind: WorkflowStepKind;
  dependsOn?: string[];
  channel: ExecutionChannel;
  capabilityId: string;
  actionName: string;
  actionParams: Record<string, unknown>;
  successCriteria: StepSuccessCriterion[];
  maxRetries?: number;
  isIdempotent?: boolean;
  riskTier?: ActionRiskTier;
}): WorkflowStepSpec {
  const riskTier =
    input.riskTier ??
    classifyActionRisk({
      actionName: input.actionName,
      capabilityId: input.capabilityId,
      params: input.actionParams,
    });
  const { paramsHash } = computeActionParamsHash({
    actionName: input.actionName,
    capabilityId: input.capabilityId,
    params: input.actionParams,
  });
  return {
    stepKey: input.stepKey,
    title: input.title,
    stepKind: input.stepKind,
    dependsOn: input.dependsOn ?? [],
    riskTier,
    channel: input.channel,
    capabilityId: input.capabilityId,
    actionName: input.actionName,
    actionParams: input.actionParams,
    paramsHash,
    successCriteria: input.successCriteria,
    maxRetries: input.maxRetries ?? (input.isIdempotent === false ? 1 : 2),
    isIdempotent: input.isIdempotent ?? riskTier !== "high",
  };
}

export function buildWorkflowPlan(input: {
  workflowId?: string;
  objective: string;
  urls?: string[];
  targetUrl?: string;
  domain?: WorkflowDomain;
  publishRequested?: boolean;
  sendRequested?: boolean;
  customSteps?: CustomWorkflowStepInput[];
  payload?: Record<string, unknown>;
  adaptiveGuidance?: string[];
  memoryContextSummary?: string;
}): WorkflowPlan {
  const workflowId = input.workflowId ?? `wf-${crypto.randomUUID().slice(0, 12)}`;
  const domain = input.domain ?? inferWorkflowDomain(input.objective);
  const allUrls = Array.from(
    new Set(
      [
        ...(input.urls ?? []),
        ...(input.targetUrl ? [input.targetUrl] : []),
      ]
        .map((u) => u.trim())
        .filter(Boolean),
    ),
  );

  let steps: WorkflowStepSpec[] = [];

  if (input.customSteps && input.customSteps.length > 0) {
    steps = input.customSteps.map((s, idx) =>
      makeStep({
        stepKey: s.stepKey?.trim() || `step_${idx + 1}`,
        title: s.title,
        stepKind: s.stepKind,
        dependsOn: s.dependsOn ?? (idx > 0 ? [`step_${idx}`] : []),
        channel: s.channel ?? "CLOUD_BROWSER",
        capabilityId: s.capabilityId ?? "cloud_browser.research",
        actionName: s.actionName,
        actionParams: s.actionParams ?? {},
        successCriteria:
          s.successCriteria && s.successCriteria.length > 0
            ? s.successCriteria
            : [
                {
                  id: `crit_${idx + 1}`,
                  description: `Verify '${s.title}' outcome`,
                  checkType: "post_action_readback",
                },
              ],
        maxRetries: s.maxRetries,
        isIdempotent: s.isIdempotent,
        riskTier: s.riskTier,
      }),
    );
  } else if (domain === "research") {
    const sourceSteps = allUrls.map((url, idx) =>
      makeStep({
        stepKey: `research_source_${idx + 1}`,
        title: `Inspect & extract source ${idx + 1}`,
        stepKind: "extract_structured",
        dependsOn: [],
        channel: "CLOUD_BROWSER",
        capabilityId: "workflow.research_compare",
        actionName: "research_extract_source",
        actionParams: { url, objective: input.objective },
        successCriteria: [
          {
            id: `src_url_${idx + 1}`,
            description: `Capture structured evidence from ${url}`,
            checkType: "url_reachable",
            expectedValue: url,
          },
        ],
        isIdempotent: true,
      }),
    );
    steps.push(...sourceSteps);
    steps.push(
      makeStep({
        stepKey: "compare_sources",
        title: "Compare sources & detect contradictions",
        stepKind: "compare_sources",
        dependsOn: sourceSteps.map((s) => s.stepKey),
        channel: "CLOUD_BROWSER",
        capabilityId: "workflow.research_compare",
        actionName: "compare_research_sources",
        actionParams: { urls: allUrls, objective: input.objective },
        successCriteria: [
          {
            id: "min_sources",
            description: "Synthesize structured facts across collected sources",
            checkType: "min_sources",
            expectedValue: Math.max(1, allUrls.length),
          },
        ],
        isIdempotent: true,
      }),
    );
  } else if (domain === "content_creation") {
    const payload = input.payload ?? {};
    steps.push(
      makeStep({
        stepKey: "draft_content",
        title: "Prepare post draft, captions & hashtags",
        stepKind: "draft_content",
        dependsOn: [],
        channel: "CLOUD_BROWSER",
        capabilityId: "workflow.content_draft_preview",
        actionName: "prepare_content_draft",
        actionParams: {
          objective: input.objective,
          platform: payload.platform ?? "instagram_professional",
          topic: payload.topic ?? input.objective,
          mediaUrls: payload.mediaUrls ?? [],
          scheduledFor: payload.scheduledFor ?? null,
        },
        successCriteria: [
          {
            id: "draft_created",
            description: "Content draft & calendar metadata created",
            checkType: "artifact_created",
          },
        ],
        isIdempotent: true,
        riskTier: "low",
      }),
      makeStep({
        stepKey: "preview_content",
        title: "Preview content before publication",
        stepKind: "preview_content",
        dependsOn: ["draft_content"],
        channel: "CLOUD_BROWSER",
        capabilityId: "workflow.content_draft_preview",
        actionName: "preview_content_artifact",
        actionParams: { objective: input.objective },
        successCriteria: [
          {
            id: "preview_ready",
            description: "HTML & caption preview generated for user inspection",
            checkType: "artifact_created",
          },
        ],
        isIdempotent: true,
        riskTier: "low",
      }),
    );
    if (input.publishRequested) {
      steps.push(
        makeStep({
          stepKey: "publish_content",
          title: "Publish approved content externally",
          stepKind: "publish_content",
          dependsOn: ["preview_content"],
          channel: "OFFICIAL_API",
          capabilityId: "workflow.content_publish",
          actionName: "publish_post",
          actionParams: {
            objective: input.objective,
            platform: payload.platform ?? "instagram_professional",
            caption: payload.caption ?? input.objective,
            imageUrl: payload.imageUrl ?? "",
          },
          successCriteria: [
            {
              id: "publish_verified",
              description: "Published post ID & external confirmation verified",
              checkType: "post_action_readback",
            },
          ],
          isIdempotent: false,
          riskTier: "high",
        }),
      );
    }
  } else if (domain === "communication") {
    const payload = input.payload ?? {};
    steps.push(
      makeStep({
        stepKey: "categorize_messages",
        title: "Categorize authorized messages",
        stepKind: "categorize_messages",
        dependsOn: [],
        channel: "OFFICIAL_API",
        capabilityId: "workflow.comms_triage_draft",
        actionName: "categorize_messages",
        actionParams: {
          objective: input.objective,
          messages: payload.messages ?? [],
        },
        successCriteria: [
          {
            id: "triage_done",
            description: "Incoming messages categorized safely",
            checkType: "artifact_created",
          },
        ],
        isIdempotent: true,
        riskTier: "low",
      }),
      makeStep({
        stepKey: "draft_reply",
        title: "Prepare reply drafts for approval",
        stepKind: "draft_reply",
        dependsOn: ["categorize_messages"],
        channel: "OFFICIAL_API",
        capabilityId: "workflow.comms_triage_draft",
        actionName: "draft_reply",
        actionParams: {
          to: payload.to ?? "",
          subject: payload.subject ?? `Re: ${input.objective.slice(0, 80)}`,
          body: payload.body ?? "",
        },
        successCriteria: [
          {
            id: "reply_drafted",
            description: "Reply draft stored with exact parameter hash",
            checkType: "artifact_created",
          },
        ],
        isIdempotent: true,
        riskTier: "low",
      }),
    );
    if (input.sendRequested) {
      steps.push(
        makeStep({
          stepKey: "send_message",
          title: "Send parameter-approved reply & verify delivery",
          stepKind: "send_message",
          dependsOn: ["draft_reply"],
          channel: "OFFICIAL_API",
          capabilityId: "workflow.comms_send",
          actionName: "send_email",
          actionParams: {
            to: payload.to ?? "",
            subject: payload.subject ?? `Re: ${input.objective.slice(0, 80)}`,
            body: payload.body ?? "",
          },
          successCriteria: [
            {
              id: "sent_verified",
              description: "Sent message ID verified",
              checkType: "post_action_readback",
            },
          ],
          isIdempotent: false,
          riskTier: "high",
        }),
      );
    }
  } else {
    const url = allUrls[0] ?? "";
    steps.push(
      makeStep({
        stepKey: "navigate_primary",
        title: url ? `Navigate & inspect ${url}` : "Inspect target workflow state",
        stepKind: "navigate_research",
        dependsOn: [],
        channel: "CLOUD_BROWSER",
        capabilityId: "cloud_browser.research",
        actionName: "navigate_and_inspect",
        actionParams: { url, objective: input.objective },
        successCriteria: [
          {
            id: "nav_ok",
            description: "Initial state captured and verified",
            checkType: "post_action_readback",
          },
        ],
        isIdempotent: true,
      }),
      makeStep({
        stepKey: "verify_final",
        title: "Verify final workflow outcome",
        stepKind: "verify_outcome",
        dependsOn: ["navigate_primary"],
        channel: "CLOUD_BROWSER",
        capabilityId: "cloud_browser.research",
        actionName: "verify_workflow_outcome",
        actionParams: { url, objective: input.objective },
        successCriteria: [
          {
            id: "final_ok",
            description: "Post-action evidence independently verified",
            checkType: "post_action_readback",
          },
        ],
        isIdempotent: true,
      }),
    );
  }

  const dag = validateWorkflowDag(steps);
  if (!dag.valid) {
    throw new Error(`Invalid workflow DAG: ${dag.error}`);
  }

  return {
    workflowId,
    domain,
    objective: input.objective,
    steps,
    dagValid: dag.valid,
    topologicalOrder: dag.topologicalOrder,
    ...(input.adaptiveGuidance?.length
      ? { adaptiveGuidance: input.adaptiveGuidance }
      : {}),
    ...(input.memoryContextSummary
      ? { memoryContextSummary: input.memoryContextSummary }
      : {}),
    createdAt: new Date().toISOString(),
  };
}

export function getRunnableWorkflowSteps<
  T extends { stepKey: string; dependsOn: string[]; status: string },
>(steps: T[]): T[] {
  const statusByKey = new Map(steps.map((s) => [s.stepKey, s.status]));
  return steps.filter((step) => {
    if (step.status !== "pending") return false;
    return step.dependsOn.every((dep) => statusByKey.get(dep) === "completed");
  });
}
