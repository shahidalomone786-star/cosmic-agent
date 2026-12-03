import type { ActionRiskTier, ExecutionChannel, ModelRoutingCategory } from "@workspace/db";
import type { UniversalCapability } from "../capabilities";
import type { WorkflowDomain, WorkflowPlan } from "../workflows/types";

export type UnifiedEnvironment =
  | "CLOUD_BROWSER"
  | "ANDROID_WEB_BRIDGE"
  | "ANDROID_DEVICE_HOST"
  | "MCP"
  | "OFFICIAL_INTEGRATION"
  | "HUMAN_HANDOFF";

export type IntentCategory =
  | "conversational"
  | "informational"
  | "exploratory"
  | "actionable";

export type ErenExecutionGateToolScope =
  | "none"
  | "workspace_and_browser"
  | "clarify_only";

export interface ErenExecutionGateResult {
  executionAllowed: boolean;
  requiresClarification: boolean;
  clarifyingQuestion: string | null;
  category: IntentCategory;
  toolScope: ErenExecutionGateToolScope;
  targetSurface:
    | "none"
    | "workspace"
    | "browser"
    | "android_pwa"
    | "android_device"
    | "mcp"
    | "official_integration";
  isExplicitBrowserRequest: boolean;
  isExplicitAndroidPwaRequest: boolean;
  isExplicitAndroidDeviceRequest?: boolean;
  requiresApproval: boolean;
  reason: string;
  modelCategoryUsed: ModelRoutingCategory;
}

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
  isExplicitVisualBrowserIntent?: boolean;
  isExplicitAndroidPwaIntent?: boolean;
  isExplicitAndroidDeviceIntent?: boolean;
  isUnderspecifiedTask?: boolean;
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
  suggestedUnifiedEnvironment?: UnifiedEnvironment;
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
    | "android_device_host"
    | "human_handoff"
    | "blocked";
  preferredChannel: ExecutionChannel;
  unifiedEnvironment?: UnifiedEnvironment;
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

export type ErenTaskEffortTier =
  | "conversation"
  | "small_execution"
  | "standard_engineering"
  | "deep_engineering"
  | "long_horizon_engineering";

export type ErenLifecyclePhase =
  | "UNDERSTAND"
  | "INVESTIGATE"
  | "ARCHITECT"
  | "PLAN"
  | "IMPLEMENT"
  | "INTEGRATE"
  | "TEST"
  | "REVIEW"
  | "POLISH"
  | "VERIFY"
  | "DELIVER";

export interface ErenTaskEffortSignals {
  requirementCount: number;
  multiFileScope: boolean;
  fullStackScope: boolean;
  databaseOrMigration: boolean;
  architectureOrRefactor: boolean;
  uiOrDesignScope: boolean;
  debuggingScope: boolean;
  deepResearchOrAudit: boolean;
  independentParallelWorkstreams: boolean;
  highRisk: boolean;
}

export interface ErenTaskEffortBudgets {
  maxTurns: number;
  maxRuntimeMs: number;
  maxToolCalls: number;
  maxTotalTokensBudget: number;
  maxConsecutiveReadSearchOps: number;
  checkpointIntervalTurns: number;
}

export interface ErenTaskEffortAssessment {
  tier: ErenTaskEffortTier;
  score: number;
  reasons: string[];
  signals: ErenTaskEffortSignals;
  recommendedLifecycle: ErenLifecyclePhase[];
  shouldPlan: boolean;
  shouldInspectProjectFirst: boolean;
  shouldRunVisualQa: boolean;
  shouldRunFunctionalQa: boolean;
  shouldReviewChanges: boolean;
  shouldConsiderDeepWork: boolean;
  recommendedBudgets: ErenTaskEffortBudgets;
}

