import type { CloudBrowserPolicyOptions, CloudBrowserSessionManager } from "../browser";
import type { McpTransportPolicyOptions } from "../mcp";
import {
  advanceWorkflowExecution,
  createAutonomousWorkflow,
  type CustomWorkflowStepInput,
  type WorkflowStateSnapshot,
} from "../workflows";
import { planIntentToWorkflow } from "./execution-planner";
import type { IntentPlanResult } from "./intent-types";

export async function dispatchIntentWorkflow(input: {
  userId: string;
  projectId?: string;
  prompt: string;
  urls?: string[];
  payload?: Record<string, unknown>;
  customSteps?: CustomWorkflowStepInput[];
  autoExecute?: boolean;
  browserPolicyOptions?: CloudBrowserPolicyOptions;
  browserManager?: CloudBrowserSessionManager;
  mcpPolicyOptions?: McpTransportPolicyOptions;
}): Promise<{
  planned: IntentPlanResult;
  workflowCreated: boolean;
  workflow: WorkflowStateSnapshot | null;
  taskId: string | null;
}> {
  const planned = await planIntentToWorkflow({
    userId: input.userId,
    prompt: input.prompt,
    urls: input.urls,
    payload: input.payload,
    customSteps: input.customSteps,
  });

  if (!planned.shouldCreateWorkflow || !planned.workflowPlan) {
    return {
      planned,
      workflowCreated: false,
      workflow: null,
      taskId: null,
    };
  }

  const created = await createAutonomousWorkflow({
    userId: input.userId,
    projectId: input.projectId,
    objective: input.prompt,
    domain: planned.workflowPlan.domain,
    urls: input.urls ?? planned.classification.urls,
    publishRequested:
      planned.classification.requiresPublishOrSend &&
      planned.classification.domain === "content_creation",
    sendRequested:
      planned.classification.requiresPublishOrSend &&
      planned.classification.domain === "communication",
    customSteps: planned.workflowPlan.steps.map((s) => ({
      stepKey: s.stepKey,
      title: s.title,
      stepKind: s.stepKind,
      dependsOn: s.dependsOn,
      channel: s.channel,
      capabilityId: s.capabilityId,
      actionName: s.actionName,
      actionParams: s.actionParams,
      successCriteria: s.successCriteria,
      maxRetries: s.maxRetries,
      isIdempotent: s.isIdempotent,
      riskTier: s.riskTier,
    })),
    payload: input.payload,
  });

  if (input.autoExecute) {
    const advanced = await advanceWorkflowExecution({
      userId: input.userId,
      workflowId: created.workflow.workflowId,
      browserPolicyOptions: input.browserPolicyOptions,
      browserManager: input.browserManager,
      mcpPolicyOptions: input.mcpPolicyOptions,
    });
    return {
      planned,
      workflowCreated: true,
      workflow: advanced,
      taskId: created.taskId,
    };
  }

  return {
    planned,
    workflowCreated: true,
    workflow: created.workflow,
    taskId: created.taskId,
  };
}
