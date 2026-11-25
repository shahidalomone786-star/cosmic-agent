import { discoverCapabilitiesForUser } from "../capabilities";
import { buildWorkflowPlan, type CustomWorkflowStepInput } from "../workflows";
import { resolveIntentAmbiguity } from "./ambiguity-resolver";
import { matchCapabilitiesForIntent } from "./capability-matcher";
import { evaluateHybridExecutionPolicy } from "./execution-policy";
import { classifyUserIntent } from "./intent-classifier";
import type { IntentPlanResult } from "./intent-types";

export async function planIntentToWorkflow(input: {
  userId?: string;
  prompt: string;
  urls?: string[];
  payload?: Record<string, unknown>;
  customSteps?: CustomWorkflowStepInput[];
  domAmbiguous?: boolean;
  requiresVisualCheck?: boolean;
}): Promise<IntentPlanResult> {
  const classification = classifyUserIntent(input.prompt);
  const discovery = await discoverCapabilitiesForUser({
    userId: input.userId,
    includeUnavailable: true,
  });
  const ambiguity = resolveIntentAmbiguity({
    prompt: input.prompt,
    classification,
    discovery,
  });
  const matches = matchCapabilitiesForIntent({
    prompt: input.prompt,
    classification,
    discovery,
  });
  const policy = evaluateHybridExecutionPolicy({
    classification,
    ambiguity,
    matches,
    discovery,
    domAmbiguous: input.domAmbiguous,
    requiresVisualCheck: input.requiresVisualCheck,
  });

  const shouldCreateWorkflow =
    classification.shouldCreateWorkflow &&
    ambiguity.status === "clear" &&
    policy.preferredMethod !== "blocked";

  if (!shouldCreateWorkflow) {
    return {
      classification,
      ambiguity,
      matches,
      policy,
      shouldCreateWorkflow: false,
      workflowPlan: null,
    };
  }

  const allUrls = Array.from(
    new Set([...(input.urls ?? []), ...classification.urls]),
  );

  let effectiveCustomSteps = input.customSteps;
  if (
    (!effectiveCustomSteps || effectiveCustomSteps.length === 0) &&
    classification.domain === "productivity"
  ) {
    effectiveCustomSteps = [
      {
        stepKey: "workspace_create_folder",
        title: "Create authorized Google Drive folder",
        stepKind: "workspace_write",
        channel: "OFFICIAL_API",
        capabilityId: "official_api.google_workspace.edit",
        actionName: "drive_organize",
        actionParams: {
          ...(input.payload ?? {}),
          objective: input.prompt,
          folderName:
            typeof input.payload?.folderName === "string"
              ? input.payload.folderName
              : "Cosmic Agent Workspace",
        },
        isIdempotent: false,
        riskTier: "medium",
      },
      {
        stepKey: "workspace_create_doc",
        title: "Create authorized Google Doc summary",
        stepKind: "workspace_write",
        dependsOn: ["workspace_create_folder"],
        channel: "OFFICIAL_API",
        capabilityId: "official_api.google_workspace.edit",
        actionName: "docs_create",
        actionParams: {
          objective: input.prompt,
          title:
            typeof input.payload?.docTitle === "string"
              ? input.payload.docTitle
              : input.prompt.slice(0, 80),
          content:
            typeof input.payload?.content === "string"
              ? input.payload.content
              : input.prompt,
        },
        isIdempotent: false,
        riskTier: "medium",
      },
    ];
  } else if (
    (!effectiveCustomSteps || effectiveCustomSteps.length === 0) &&
    policy.preferredMethod === "mcp_tool" &&
    matches[0]?.capability
  ) {
    const cap = matches[0].capability;
    effectiveCustomSteps = [
      {
        stepKey: "mcp_step_1",
        title: `Execute MCP tool '${cap.name}'`,
        stepKind: "mcp_call",
        channel: "MCP",
        capabilityId: cap.id,
        actionName: cap.toolName || cap.name,
        actionParams: {
          serverId: cap.serverId,
          toolName: cap.toolName,
          arguments: input.payload ?? {},
        },
        isIdempotent: cap.riskTier === "low",
        riskTier: cap.riskTier,
      },
    ];
  }

  const workflowPlan = buildWorkflowPlan({
    objective: input.prompt,
    domain: classification.domain,
    urls: allUrls,
    publishRequested: classification.requiresPublishOrSend && classification.domain === "content_creation",
    sendRequested: classification.requiresPublishOrSend && classification.domain === "communication",
    customSteps: effectiveCustomSteps,
    payload: input.payload,
  });

  return {
    classification,
    ambiguity,
    matches,
    policy,
    shouldCreateWorkflow: true,
    workflowPlan,
  };
}
