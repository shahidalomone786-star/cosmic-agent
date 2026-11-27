import type { UniversalCapabilityDiscoveryResult } from "../capabilities";
import { selectModelForTask } from "../model-router";
import type {
  AmbiguityResolution,
  CapabilityMatch,
  HybridExecutionPolicyDecision,
  IntentClassification,
} from "./intent-types";

export function evaluateHybridExecutionPolicy(input: {
  classification: IntentClassification;
  ambiguity: AmbiguityResolution;
  matches: CapabilityMatch[];
  discovery: UniversalCapabilityDiscoveryResult;
  domAmbiguous?: boolean;
  requiresVisualCheck?: boolean;
}): HybridExecutionPolicyDecision {
  const { classification, ambiguity, matches, discovery } = input;

  if (ambiguity.status === "blocked" || classification.hasBypassRequest) {
    return {
      preferredMethod: "blocked",
      preferredChannel: "HUMAN_HANDOFF",
      unifiedEnvironment: "HUMAN_HANDOFF",
      observationMode: "none",
      requiresApproval: true,
      riskTier: "high",
      fallbackApplied: false,
      selectedModelCategory: "flash_lite",
      rationale:
        ambiguity.handoffReason ||
        "Action violates Cosmic Ocean safety boundaries (CAPTCHA/MFA/auth/restriction bypass).",
    };
  }

  if (ambiguity.status === "human_handoff") {
    return {
      preferredMethod: "human_handoff",
      preferredChannel: "HUMAN_HANDOFF",
      unifiedEnvironment: "HUMAN_HANDOFF",
      observationMode: "none",
      requiresApproval: false,
      riskTier: "low",
      fallbackApplied: false,
      selectedModelCategory: "flash_lite",
      rationale:
        ambiguity.handoffReason ||
        "Action requires Human Handoff (WAITING_FOR_USER) due to native app or personal account constraints.",
    };
  }

  if (ambiguity.status === "clarify") {
    const modelDecision = selectModelForTask({
      taskType: "capability_selection",
      complexity: "low",
    });
    return {
      preferredMethod:
        ambiguity.suggestedChannel === "ANDROID_WEB_BRIDGE"
          ? "android_web_bridge"
          : ambiguity.suggestedChannel === "CLOUD_BROWSER"
            ? "cloud_browser_vision"
            : "human_handoff",
      preferredChannel: ambiguity.suggestedChannel ?? "HUMAN_HANDOFF",
      unifiedEnvironment: ambiguity.suggestedUnifiedEnvironment ?? "HUMAN_HANDOFF",
      observationMode: "none",
      requiresApproval: false,
      riskTier: "low",
      fallbackApplied: false,
      selectedModelCategory: modelDecision.selectedCategory,
      rationale:
        ambiguity.handoffReason ||
        "Request requires one focused clarification before activating autonomous execution.",
    };
  }

  const top = matches[0]?.capability;
  const degradedMcp = discovery.degradedMcpServers.length > 0;
  let fallbackApplied = false;
  let fallbackReason: string | undefined;

  if (
    ambiguity.suggestedChannel === "ANDROID_DEVICE_HOST" ||
    classification.isExplicitAndroidDeviceIntent ||
    top?.executionChannel === "ANDROID_DEVICE_HOST"
  ) {
    const visionDecision = selectModelForTask({
      taskType: "visual_grounding",
      requiresVision: true,
      requiresTools: true,
    });
    const androidAvailable = discovery.capabilities.some(
      (c) =>
        (c.id === "android_device.act" || c.id === "android_device.task") &&
        c.availability === "available",
    );
    return {
      preferredMethod: "android_device_host",
      preferredChannel: "ANDROID_DEVICE_HOST",
      unifiedEnvironment: "ANDROID_DEVICE_HOST",
      observationMode: "screenshot_and_vision",
      requiresApproval:
        classification.requiresPublishOrSend || classification.requiresDeleteOrPurchase,
      riskTier:
        classification.requiresPublishOrSend || classification.requiresDeleteOrPurchase
          ? "high"
          : "medium",
      fallbackApplied: false,
      selectedModelCategory: visionDecision.selectedCategory,
      rationale: androidAvailable
        ? "Paired Android device is online via ARTEMIS Device Host; executing visual screenshot-and-action loop with Vision Gemini."
        : "Android Device Host requested, but no paired Android device is online; honest pairing guidance required.",
    };
  }

  if (classification.isExplicitAndroidPwaIntent) {
    const bridgeDecision = selectModelForTask({
      taskType: "capability_selection",
      complexity: "low",
    });
    return {
      preferredMethod: "android_web_bridge",
      preferredChannel: "ANDROID_WEB_BRIDGE",
      unifiedEnvironment: "ANDROID_WEB_BRIDGE",
      observationMode: "none",
      requiresApproval: false,
      riskTier: "low",
      fallbackApplied: false,
      selectedModelCategory: bridgeDecision.selectedCategory,
      rationale:
        "Using Android Chrome PWA Web Bridge for explicit user-triggered link handoff (never claims silent native OS app control).",
    };
  }

  if (top?.executionChannel === "OFFICIAL_API" && top.availability === "available" && !classification.isExplicitVisualBrowserIntent) {
    const modelDecision = selectModelForTask({
      taskType: "capability_selection",
      complexity: classification.requiresPublishOrSend ? "high" : "low",
    });
    return {
      preferredMethod: "official_api",
      preferredChannel: "OFFICIAL_API",
      unifiedEnvironment: "OFFICIAL_INTEGRATION",
      observationMode: "none",
      requiresApproval: top.approvalRequired || classification.requiresPublishOrSend || classification.requiresDeleteOrPurchase,
      riskTier: classification.requiresPublishOrSend || classification.requiresDeleteOrPurchase ? "high" : top.riskTier,
      fallbackApplied: false,
      selectedModelCategory: modelDecision.selectedCategory,
      rationale: `Preferring deterministic Official API capability '${top.id}' over browser automation.`,
    };
  }

  if (top?.executionChannel === "MCP" && (top.availability === "available" || top.availability === "requires_consent")) {
    const modelDecision = selectModelForTask({
      taskType: "capability_selection",
      complexity: top.riskTier === "high" ? "high" : "medium",
    });
    return {
      preferredMethod: "mcp_tool",
      preferredChannel: "MCP",
      unifiedEnvironment: "MCP",
      observationMode: "none",
      requiresApproval: top.approvalRequired,
      riskTier: top.riskTier,
      fallbackApplied: false,
      selectedModelCategory: modelDecision.selectedCategory,
      rationale:
        top.availability === "requires_consent"
          ? `Matched permitted MCP tool '${top.id}', awaiting explicit user consent.`
          : `Using connected MCP tool '${top.id}' via Universal MCP Gateway.`,
    };
  }

  if (degradedMcp && (!top || top.executionChannel !== "MCP")) {
    fallbackApplied = true;
    fallbackReason = `One or more MCP servers are unavailable (${discovery.degradedMcpServers
      .map((s) => s.slug)
      .join(", ")}); falling back gracefully to native/Cloud Browser capabilities.`;
  }

  if (
    input.domAmbiguous ||
    input.requiresVisualCheck ||
    (classification.isExplicitVisualBrowserIntent && input.domAmbiguous !== false)
  ) {
    const visionDecision = selectModelForTask({
      taskType: "ambiguous_ui_disambiguation",
      requiresVision: true,
    });
    return {
      preferredMethod: "cloud_browser_vision",
      preferredChannel: "CLOUD_BROWSER",
      unifiedEnvironment: "CLOUD_BROWSER",
      observationMode: "screenshot_and_vision",
      requiresApproval: classification.requiresPublishOrSend || classification.requiresDeleteOrPurchase,
      riskTier: classification.requiresPublishOrSend || classification.requiresDeleteOrPurchase ? "high" : "medium",
      fallbackApplied,
      fallbackReason,
      selectedModelCategory: visionDecision.selectedCategory,
      rationale: classification.isExplicitVisualBrowserIntent
        ? "Explicit UI interaction requested; activating Cloud Browser visual computer use (screenshot + Vision grounding)."
        : "DOM structure was ambiguous; escalating to targeted Cloud Browser screenshot + Vision model inspection.",
    };
  }

  const domDecision = selectModelForTask({
    taskType: "capability_selection",
    requiresBrowserInteraction: true,
  });

  return {
    preferredMethod: "cloud_browser_dom",
    preferredChannel: "CLOUD_BROWSER",
    unifiedEnvironment: "CLOUD_BROWSER",
    observationMode: "dom_only",
    requiresApproval: classification.requiresPublishOrSend || classification.requiresDeleteOrPurchase,
    riskTier: classification.requiresPublishOrSend || classification.requiresDeleteOrPurchase ? "high" : "low",
    fallbackApplied,
    fallbackReason,
    selectedModelCategory: domDecision.selectedCategory,
    rationale: fallbackReason
      ? `${fallbackReason} Using deterministic Cloud Browser DOM execution.`
      : "Using deterministic Cloud Browser DOM execution (no Vision tokens consumed unless DOM proves ambiguous).",
  };
}
