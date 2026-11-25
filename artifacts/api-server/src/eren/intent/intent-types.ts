import type { ActionRiskTier, ExecutionChannel, ModelRoutingCategory } from "@workspace/db";
import type { UniversalCapability } from "../capabilities";
import type { WorkflowDomain, WorkflowPlan } from "../workflows/types";

export type IntentCategory =
  | "conversational"
  | "informational"
  | "exploratory"
  | "actionable";

export interface IntentClassification {
  category: IntentCategory;
  shouldExecuteTool: boolean;
  shouldCreateWorkflow: boolean;
  confidence: number;
  domain: WorkflowDomain;
  urls: string[];
  channelHint: ExecutionChannel | null;
  accountTypeHint: "personal" | "professional" | "unknown";
  requiresPublishOrSend: boolean;
  requiresDeleteOrPurchase: boolean;
  hasBypassRequest: boolean;
  targetsThirdPartyNativeApp: boolean;
  keywords: string[];
  modelCategoryUsed: ModelRoutingCategory;
  reason: string;
}

export interface AmbiguityResolution {
  status: "clear" | "clarify" | "human_handoff" | "requires_auth" | "blocked";
  clarifyingQuestion: string | null;
  handoffReason: string | null;
  missingIntegrationProvider?: string;
  suggestedChannel?: ExecutionChannel;
}

export interface CapabilityMatch {
  capability: UniversalCapability;
  score: number;
  rationale: string;
}

export interface HybridExecutionPolicyDecision {
  preferredMethod:
    | "official_api"
    | "mcp_tool"
    | "cloud_browser_dom"
    | "cloud_browser_vision"
    | "android_web_bridge"
    | "human_handoff"
    | "blocked";
  preferredChannel: ExecutionChannel;
  observationMode: "dom_only" | "screenshot_and_vision" | "none";
  requiresApproval: boolean;
  riskTier: ActionRiskTier;
  fallbackApplied: boolean;
  fallbackReason?: string;
  selectedModelCategory: ModelRoutingCategory;
  rationale: string;
}

export interface IntentPlanResult {
  classification: IntentClassification;
  ambiguity: AmbiguityResolution;
  matches: CapabilityMatch[];
  policy: HybridExecutionPolicyDecision;
  shouldCreateWorkflow: boolean;
  workflowPlan: WorkflowPlan | null;
}
