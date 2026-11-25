import type { ExecutionChannel } from "@workspace/db";
import {
  defaultCloudBrowserManager,
  resolveCloudBrowserChromium,
} from "../eren/browser";
import {
  checkModelRuntimeReadiness,
  type ModelRuntimeReadinessReport,
} from "../eren/model-router";
import {
  findRegisteredCapability,
  getCapabilityRegistrySnapshot,
  UNSUPPORTED_ANDROID_CAPABILITIES,
} from "./capability-registry";
import { routeGoalToCapability } from "./execution-router";
import { listUserIntegrations } from "./official-integrations";
import type { PublicIntegrationRecord, PublicWebSessionRecord } from "./types";
import { listUserWebSessions } from "./task-engine";

export type OrchestratedEnvironment =
  | "CLOUD_BROWSER"
  | "ANDROID_WEB_BRIDGE"
  | "OFFICIAL_API"
  | "HUMAN_HANDOFF";

export type EnvironmentHealthStatus = "healthy" | "degraded" | "unavailable";

export interface ExecutionEnvironmentDeclaration {
  environment: OrchestratedEnvironment;
  label: string;
  supportedCapabilities: string[];
  unsupportedCapabilities: string[];
  authRequirements: string[];
  sessionAvailability: {
    available: boolean;
    activeSessionCount: number;
    status: "ready" | "needs_reattach" | "none" | "unavailable";
    detail: string;
  };
  screenshotAvailability: boolean;
  inputActionSupport: string[];
  executionLimitations: string[];
  permissionRequirements: string[];
  healthStatus: EnvironmentHealthStatus;
}

export interface DiscoveredEnvironmentSnapshot {
  discoveredAt: string;
  environments: Record<OrchestratedEnvironment, ExecutionEnvironmentDeclaration>;
  environmentList: ExecutionEnvironmentDeclaration[];
  modelReadiness: ModelRuntimeReadinessReport;
  connectedIntegrations: PublicIntegrationRecord[];
  activeWebSessions: PublicWebSessionRecord[];
  cloudBrowserActiveCount: number;
}

export interface EnvironmentOrchestrationInput {
  userId: string;
  goal: string;
  preferredChannel?: ExecutionChannel;
  capabilityId?: string;
  targetUrl?: string;
  provider?: "instagram_professional" | "google_workspace" | "webhook_official";
  sourceSurface?: "website" | "pwa" | "api";
  androidAuthorizationConfirmed?: boolean;
  /** Optional test injection override for Chromium availability */
  overrideCloudBrowserAvailable?: boolean;
}

export interface EnvironmentOrchestrationDecision {
  selectedEnvironment: OrchestratedEnvironment;
  capabilityId: string;
  requiresApproval: boolean;
  requiresUserGesture: boolean;
  fallbackApplied: boolean;
  fallbackReason?: string;
  rationale: string;
  selectedDeclaration: ExecutionEnvironmentDeclaration;
  discovered: DiscoveredEnvironmentSnapshot;
}

function inferTargetUrlForNlGoal(goal: string, explicitUrl?: string): string | undefined {
  if (explicitUrl?.trim()) return explicitUrl.trim();
  const lower = goal.toLowerCase();
  if (/\binstagram\b/i.test(lower)) return "https://www.instagram.com/";
  if (/\byoutube\b/i.test(lower)) return "https://www.youtube.com/";
  if (/\bfacebook\b/i.test(lower)) return "https://www.facebook.com/";
  if (/\blinkedin\b/i.test(lower)) return "https://www.linkedin.com/";
  const urlMatch = goal.match(/https:\/\/[^\s"'<>]+/i);
  return urlMatch ? urlMatch[0] : undefined;
}

/**
 * Runtime Capability Discovery across all 4 typed execution environments.
 * Checks actual Chromium/Playwright readiness, active browser sessions,
 * authorized Android Chrome PWA sessions, connected official API integrations,
 * and Gemini/Gemma credential readiness (never exposes raw secrets).
 */
export async function discoverExecutionEnvironments(
  userId: string,
  options?: {
    overrideCloudBrowserAvailable?: boolean;
  },
): Promise<DiscoveredEnvironmentSnapshot> {
  const chromium = resolveCloudBrowserChromium();
  const cloudBrowserRuntimeOk =
    typeof options?.overrideCloudBrowserAvailable === "boolean"
      ? options.overrideCloudBrowserAvailable
      : Boolean(chromium.available && chromium.executablePath);

  const [modelReadiness, browserSessions, webSessions, integrations] =
    await Promise.all([
      checkModelRuntimeReadiness(userId),
      defaultCloudBrowserManager
        .listSessions(userId)
        .catch(
          (): Awaited<
            ReturnType<typeof defaultCloudBrowserManager.listSessions>
          > => [],
        ),
      listUserWebSessions(userId).catch((): PublicWebSessionRecord[] => []),
      listUserIntegrations(userId).catch((): PublicIntegrationRecord[] => []),
    ]);

  const registry = getCapabilityRegistrySnapshot();
  const activeBrowserSessions = browserSessions.filter(
    (s) => s.status === "active" || s.status === "paused" || s.status === "needs_reattach",
  );
  const reattachOnlyCount = browserSessions.filter(
    (s) => s.status === "needs_reattach",
  ).length;

  const cloudSupported = cloudBrowserRuntimeOk
    ? registry.capabilities
        .filter((c) => c.executionChannel === "CLOUD_BROWSER")
        .map((c) => c.id)
    : [];
  const cloudHealth: EnvironmentHealthStatus = !cloudBrowserRuntimeOk
    ? "unavailable"
    : modelReadiness.available
      ? "healthy"
      : "degraded";

  const cloudBrowserDecl: ExecutionEnvironmentDeclaration = {
    environment: "CLOUD_BROWSER",
    label: "Cloud Browser (Visual Computer Use)",
    supportedCapabilities: cloudSupported,
    unsupportedCapabilities: [
      "native_android_app_control",
      "silent_captcha_mfa_bypass",
      "private_lan_ssrf_targets",
      ...(cloudBrowserRuntimeOk ? [] : ["cloud_browser.computer_use", "cloud_browser.research", "cloud_browser.form_submit"]),
    ],
    authRequirements: [
      "Target site web authentication is preserved inside encrypted per-user browser storageState when logged in; unauthenticated sites trigger HUMAN_HANDOFF.",
    ],
    sessionAvailability: {
      available: cloudBrowserRuntimeOk,
      activeSessionCount: activeBrowserSessions.length,
      status: !cloudBrowserRuntimeOk
        ? "unavailable"
        : activeBrowserSessions.length > 0 && reattachOnlyCount === activeBrowserSessions.length
          ? "needs_reattach"
          : activeBrowserSessions.length > 0
            ? "ready"
            : "none",
      detail: cloudBrowserRuntimeOk
        ? `Headless Chromium ready (${chromium.executablePath ?? "override"}); ${activeBrowserSessions.length} active/persisted session(s).`
        : chromium.reason || "Playwright or Chromium executable unavailable.",
    },
    screenshotAvailability: cloudBrowserRuntimeOk,
    inputActionSupport: cloudBrowserRuntimeOk
      ? [
          "full_viewport_screenshot",
          "element_screenshot",
          "coordinate_mouse_click",
          "mouse_move_drag",
          "keyboard_type",
          "keyboard_shortcut",
          "scroll",
          "tab_management",
          "dom_accessibility_inspect",
        ]
      : [],
    executionLimitations: [
      "HTTPS public internet targets only (SSRF private/loopback IP blocks enforced).",
      "Login walls, MFA, CAPTCHA, and recipient ambiguity pause for HUMAN_HANDOFF.",
      "High-risk sends/submits require parameter-bound user approval.",
      ...(modelReadiness.available
        ? []
        : [`Model runtime notice: ${modelReadiness.errorCode ?? "MISSING_MODEL_CREDENTIALS"} (deterministic/DOM observation works; live Gemini vision inference requires key).`]),
    ],
    permissionRequirements: ["Per-user task ownership", "Parameter-bound approval for high-risk mutations"],
    healthStatus: cloudHealth,
  };

  // ANDROID_WEB_BRIDGE: inspects genuine browser-reported capabilities from live PWA heartbeats
  const latestAndroidOrPwaSession =
    webSessions.find((s) => s.platform === "pwa_standalone" || s.platform === "android_chrome") ??
    webSessions[0] ??
    null;
  const reportedCaps = latestAndroidOrPwaSession?.capabilities ?? {};
  const androidSupportedCaps: string[] = [
    "android_web_bridge.open_link",
    "android_web_bridge.share_target_ingest",
  ];
  if (reportedCaps.webShare === true || reportedCaps.supportsWebShare === true) {
    androidSupportedCaps.push("web_share_sheet");
  }
  if (
    reportedCaps.fileSelection === true ||
    reportedCaps.supportsFileSelection === true
  ) {
    androidSupportedCaps.push("user_file_selection");
  }
  if (
    reportedCaps.clipboardWrite === true ||
    reportedCaps.supportsClipboardWrite === true
  ) {
    androidSupportedCaps.push("clipboard_write_gesture");
  }
  if (
    reportedCaps.serviceWorker === true ||
    reportedCaps.supportsServiceWorker === true
  ) {
    androidSupportedCaps.push("offline_queue_service_worker");
  }
  if (
    reportedCaps.notifications === "granted" ||
    reportedCaps.notifications === true ||
    reportedCaps.supportsNotificationApi === true ||
    Boolean(latestAndroidOrPwaSession?.hasPushSubscription)
  ) {
    androidSupportedCaps.push("browser_notifications");
    if (
      reportedCaps.notifications === "granted" ||
      reportedCaps.notifications === true ||
      Boolean(latestAndroidOrPwaSession?.hasPushSubscription)
    ) {
      androidSupportedCaps.push("android_web_bridge.push_notify");
    }
  }

  const androidBridgeDecl: ExecutionEnvironmentDeclaration = {
    environment: "ANDROID_WEB_BRIDGE",
    label: "Android Chrome PWA Bridge",
    supportedCapabilities: Array.from(new Set(androidSupportedCaps)),
    unsupportedCapabilities: UNSUPPORTED_ANDROID_CAPABILITIES.map((u) => u.id),
    authRequirements: [
      "Explicit user tap/gesture required in Chrome/PWA for external link launches, Web Share, file selection, and clipboard writes.",
    ],
    sessionAvailability: {
      available: Boolean(latestAndroidOrPwaSession),
      activeSessionCount: webSessions.length,
      status: latestAndroidOrPwaSession ? "ready" : "none",
      detail: latestAndroidOrPwaSession
        ? `Connected PWA/browser session '${latestAndroidOrPwaSession.deviceLabel}' (${latestAndroidOrPwaSession.platform}).`
        : "No active Android Chrome PWA heartbeat registered yet (user-triggered web bridge actions remain available inside an open browser tab).",
    },
    screenshotAvailability: false, // PWA cannot capture OS/other-app screens silently; user may upload screenshot manually
    inputActionSupport: [
      "authorized_external_link_handoff",
      "user_gesture_file_selection",
      "web_share_user_gesture",
      "clipboard_write_user_gesture",
      "install_prompt_if_available",
    ],
    executionLimitations: [
      "Standard Chrome Web/PWA sandbox ONLY — no AccessibilityService, no silent taps, no background OS screen capture, no silent native Instagram app control.",
    ],
    permissionRequirements: [
      "Explicit user click/tap gesture for external links/share/clipboard.",
      "Optional browser Notification permission if user opts in.",
    ],
    healthStatus: latestAndroidOrPwaSession ? "healthy" : "degraded",
  };

  // OFFICIAL_API: inspect connected & eligible integrations
  const eligibleIntegrations = integrations.filter(
    (i) => i.eligible && i.status === "connected" && i.hasEncryptedSecret,
  );
  const officialSupported: string[] = ["official.webhook_dispatch"];
  for (const integ of eligibleIntegrations) {
    if (integ.provider === "instagram_professional") {
      officialSupported.push(
        "official_api.instagram_pro.insights",
        "official_api.instagram_pro.publish",
      );
    } else if (integ.provider === "google_workspace") {
      officialSupported.push("official_api.google_workspace.sync");
    }
  }
  const officialUnsupported = registry.capabilities
    .filter(
      (c) =>
        c.executionChannel === "OFFICIAL_API" &&
        !officialSupported.includes(c.id),
    )
    .map((c) => c.id);

  const officialApiDecl: ExecutionEnvironmentDeclaration = {
    environment: "OFFICIAL_API",
    label: "Official OAuth / Graph API Connectors",
    supportedCapabilities: Array.from(new Set(officialSupported)),
    unsupportedCapabilities: [
      "instagram_personal_account_api",
      "instagram_consumer_dm_without_pro_meta_permissions",
      ...officialUnsupported,
    ],
    authRequirements: [
      "Encrypted per-user OAuth token or webhook secret in mobile_autonomy_integrations.",
      "Instagram Professional API strictly requires Business or Creator account (personal accounts rejected).",
    ],
    sessionAvailability: {
      available: eligibleIntegrations.length > 0,
      activeSessionCount: eligibleIntegrations.length,
      status: eligibleIntegrations.length > 0 ? "ready" : "none",
      detail:
        eligibleIntegrations.length > 0
          ? `${eligibleIntegrations.length} eligible official integration(s): ${eligibleIntegrations.map((i) => i.provider).join(", ")}.`
          : "No eligible OAuth integrations connected; outbound webhooks remain available with user approval.",
    },
    screenshotAvailability: false,
    inputActionSupport: [],
    executionLimitations: [
      "Optional connector only — never mandatory for ordinary website automation.",
      "Only executes registered API actions backed by active encrypted user credentials.",
    ],
    permissionRequirements: ["Per-provider OAuth scopes", "Approval for publish/webhook mutations"],
    healthStatus: eligibleIntegrations.length > 0 ? "healthy" : "degraded",
  };

  const humanHandoffDecl: ExecutionEnvironmentDeclaration = {
    environment: "HUMAN_HANDOFF",
    label: "Human Handoff & Evidence Collaboration",
    supportedCapabilities: ["human_handoff.request_action"],
    unsupportedCapabilities: ["unverified_completion_without_user_action"],
    authRequirements: [
      "User signs in manually, completes MFA/CAPTCHA, resolves ambiguous candidates, or confirms native-app steps with optional screenshot evidence.",
    ],
    sessionAvailability: {
      available: true,
      activeSessionCount: webSessions.length + activeBrowserSessions.length,
      status: "ready",
      detail: "Always available across both Website and Android Chrome PWA surfaces.",
    },
    screenshotAvailability: false, // User uploads screenshot voluntarily
    inputActionSupport: [
      "user_confirmation",
      "candidate_selection",
      "user_screenshot_evidence_upload",
    ],
    executionLimitations: [
      "Waits in WAITING_FOR_USER state until user responds via Website or Android PWA.",
      "If resumed without screenshot evidence for visual handoffs, marks verification as NOT_VERIFIED.",
    ],
    permissionRequirements: ["Authenticated task owner"],
    healthStatus: "healthy",
  };

  const environments: Record<OrchestratedEnvironment, ExecutionEnvironmentDeclaration> = {
    CLOUD_BROWSER: cloudBrowserDecl,
    ANDROID_WEB_BRIDGE: androidBridgeDecl,
    OFFICIAL_API: officialApiDecl,
    HUMAN_HANDOFF: humanHandoffDecl,
  };

  return {
    discoveredAt: new Date().toISOString(),
    environments,
    environmentList: [
      cloudBrowserDecl,
      androidBridgeDecl,
      officialApiDecl,
      humanHandoffDecl,
    ],
    modelReadiness,
    connectedIntegrations: integrations,
    activeWebSessions: webSessions,
    cloudBrowserActiveCount: activeBrowserSessions.length,
  };
}

/**
 * Selects the best execution environment using runtime capability declarations
 * (never solely by environment name):
 *   1. CLOUD_BROWSER for general website interaction & visual computer use
 *   2. ANDROID_WEB_BRIDGE only for capabilities genuinely supported & authorized
 *   3. OFFICIAL_API only when task + configured eligible connector justify it
 *   4. HUMAN_HANDOFF for login/CAPTCHA/MFA/permissions/native app/fallback
 */
export async function orchestrateExecutionEnvironment(
  input: EnvironmentOrchestrationInput,
): Promise<EnvironmentOrchestrationDecision> {
  const discovered = await discoverExecutionEnvironments(input.userId, {
    overrideCloudBrowserAvailable: input.overrideCloudBrowserAvailable,
  });

  const resolvedUrl = inferTargetUrlForNlGoal(input.goal, input.targetUrl);
  const routeDecision = routeGoalToCapability({
    goal: input.goal,
    preferredChannel: input.preferredChannel,
    capabilityId: input.capabilityId,
    targetUrl: resolvedUrl,
    provider: input.provider,
  });

  const cloudDecl = discovered.environments.CLOUD_BROWSER;
  const androidDecl = discovered.environments.ANDROID_WEB_BRIDGE;
  const officialDecl = discovered.environments.OFFICIAL_API;
  const handoffDecl = discovered.environments.HUMAN_HANDOFF;

  const explicitChannel = input.preferredChannel;
  const explicitCap = input.capabilityId
    ? findRegisteredCapability(input.capabilityId)
    : undefined;

  // Map MCP cleanly onto OFFICIAL_API / fallback if ever proposed
  let candidateEnv: OrchestratedEnvironment =
    routeDecision.executionChannel === "MCP"
      ? "OFFICIAL_API"
      : (routeDecision.executionChannel as OrchestratedEnvironment);
  let capabilityId = routeDecision.capabilityId;
  let requiresApproval = routeDecision.requiresApproval;
  let requiresUserGesture = routeDecision.requiresUserGesture;
  let fallbackApplied = false;
  let fallbackReason: string | undefined;
  let rationale = routeDecision.rationale;

  // Check if chosen environment actually declares support for capabilityId
  if (candidateEnv === "CLOUD_BROWSER") {
    const canCloud =
      cloudDecl.healthStatus !== "unavailable" &&
      cloudDecl.supportedCapabilities.includes(capabilityId);
    if (!canCloud) {
      fallbackApplied = true;
      fallbackReason = `CLOUD_BROWSER unavailable (${cloudDecl.sessionAvailability.detail}); falling back to HUMAN_HANDOFF.`;
      candidateEnv = "HUMAN_HANDOFF";
      capabilityId = "human_handoff.request_action";
      requiresApproval = false;
      requiresUserGesture = true;
      rationale = fallbackReason;
    }
  } else if (candidateEnv === "OFFICIAL_API") {
    const isExplicitWebhook =
      capabilityId === "official.webhook_dispatch" ||
      (explicitCap?.id === "official.webhook_dispatch" &&
        explicitChannel === "OFFICIAL_API");
    const hasConfiguredSupport =
      officialDecl.supportedCapabilities.includes(capabilityId);

    // If caller did NOT explicitly force an integration-backed API capability,
    // verify the official connector actually exists; otherwise route website actions to CLOUD_BROWSER or HUMAN_HANDOFF.
    if (!isExplicitWebhook && !hasConfiguredSupport && !explicitChannel) {
      const lower = input.goal.toLowerCase();
      if (
        (/\binstagram\b/i.test(lower) || Boolean(resolvedUrl)) &&
        cloudDecl.healthStatus !== "unavailable"
      ) {
        fallbackApplied = true;
        fallbackReason =
          "Official API connector not connected/eligible; using Cloud Browser visual computer use (no official API required).";
        candidateEnv = "CLOUD_BROWSER";
        capabilityId = "cloud_browser.computer_use";
        const cuCap = findRegisteredCapability(capabilityId)!;
        requiresApproval = cuCap.requiresApproval;
        requiresUserGesture = false;
        rationale = fallbackReason;
      } else {
        fallbackApplied = true;
        fallbackReason =
          "Requested official API capability has no connected eligible OAuth integration; falling back to HUMAN_HANDOFF.";
        candidateEnv = "HUMAN_HANDOFF";
        capabilityId = "human_handoff.request_action";
        requiresApproval = false;
        requiresUserGesture = true;
        rationale = fallbackReason;
      }
    }
  } else if (candidateEnv === "ANDROID_WEB_BRIDGE") {
    const bridgeSupported =
      androidDecl.supportedCapabilities.includes(capabilityId);
    if (!bridgeSupported) {
      fallbackApplied = true;
      fallbackReason =
        "Requested Android capability is unsupported in browser sandbox; falling back to HUMAN_HANDOFF.";
      candidateEnv = "HUMAN_HANDOFF";
      capabilityId = "human_handoff.request_action";
      requiresApproval = false;
      requiresUserGesture = true;
      rationale = fallbackReason;
    } else if (
      input.androidAuthorizationConfirmed === false &&
      cloudDecl.healthStatus !== "unavailable" &&
      Boolean(resolvedUrl)
    ) {
      fallbackApplied = true;
      fallbackReason =
        "Android Web Bridge authorization not granted; preferring CLOUD_BROWSER priority.";
      candidateEnv = "CLOUD_BROWSER";
      capabilityId = "cloud_browser.computer_use";
      requiresApproval = false;
      requiresUserGesture = false;
      rationale = fallbackReason;
    }
  }

  const selectedDeclaration =
    candidateEnv === "CLOUD_BROWSER"
      ? cloudDecl
      : candidateEnv === "ANDROID_WEB_BRIDGE"
        ? androidDecl
        : candidateEnv === "OFFICIAL_API"
          ? officialDecl
          : handoffDecl;

  return {
    selectedEnvironment: candidateEnv,
    capabilityId,
    requiresApproval,
    requiresUserGesture,
    fallbackApplied,
    ...(fallbackReason ? { fallbackReason } : {}),
    rationale,
    selectedDeclaration,
    discovered,
  };
}
