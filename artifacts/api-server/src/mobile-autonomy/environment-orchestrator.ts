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

import {
  listUserMcpServers,
  listUserMcpTools,
  type McpPublicServerRecord,
  type McpPublicToolRecord,
} from "../eren/mcp";
import {
  listUserAndroidDevices,
  listUserAndroidHosts,
} from "../eren/android/relay-hub";
import type {
  AndroidDeviceRecord,
  AndroidHostRecord,
} from "../eren/android/types";

type CloudBrowserSessionRecord = Awaited<
  ReturnType<typeof defaultCloudBrowserManager.listSessions>
>[number];

export type OrchestratedEnvironment =
  | "CLOUD_BROWSER"
  | "ANDROID_WEB_BRIDGE"
  | "OFFICIAL_API"
  | "HUMAN_HANDOFF";

export type UnifiedEnvironment =
  | "CLOUD_BROWSER"
  | "ANDROID_WEB_BRIDGE"
  | "ANDROID_DEVICE_HOST"
  | "MCP"
  | "OFFICIAL_INTEGRATION"
  | "HUMAN_HANDOFF";

export function normalizeUnifiedEnvironment(
  channel: ExecutionChannel | OrchestratedEnvironment | UnifiedEnvironment,
): UnifiedEnvironment {
  if (channel === "OFFICIAL_API" || channel === "OFFICIAL_INTEGRATION") {
    return "OFFICIAL_INTEGRATION";
  }
  return channel;
}

export function toExecutionChannel(env: UnifiedEnvironment): ExecutionChannel {
  if (env === "OFFICIAL_INTEGRATION") return "OFFICIAL_API";
  return env;
}

export type EnvironmentHealthStatus = "healthy" | "degraded" | "unavailable";

export interface ExecutionEnvironmentDeclaration {
  environment: OrchestratedEnvironment;
  unifiedEnvironment?: UnifiedEnvironment;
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

export interface UnifiedEnvironmentDeclaration
  extends Omit<ExecutionEnvironmentDeclaration, "environment"> {
  environment: UnifiedEnvironment;
  executionChannel: ExecutionChannel;
}

export interface DiscoveredEnvironmentSnapshot {
  discoveredAt: string;
  environments: Record<OrchestratedEnvironment, ExecutionEnvironmentDeclaration>;
  environmentList: ExecutionEnvironmentDeclaration[];
  unifiedEnvironments: Record<UnifiedEnvironment, UnifiedEnvironmentDeclaration>;
  unifiedEnvironmentList: UnifiedEnvironmentDeclaration[];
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
  selectedEnvironment: OrchestratedEnvironment | "ANDROID_DEVICE_HOST";
  selectedUnifiedEnvironment: UnifiedEnvironment;
  capabilityId: string;
  requiresApproval: boolean;
  requiresUserGesture: boolean;
  fallbackApplied: boolean;
  fallbackReason?: string;
  rationale: string;
  selectedDeclaration: ExecutionEnvironmentDeclaration | UnifiedEnvironmentDeclaration;
  discovered: DiscoveredEnvironmentSnapshot;
}

function inferTargetUrlForNlGoal(goal: string, explicitUrl?: string): string | undefined {
  if (explicitUrl?.trim()) return explicitUrl.trim();
  const lower = goal.toLowerCase();
  if (/\binstagram\b/i.test(lower)) return "https://www.instagram.com/";
  if (/\byoutube\b/i.test(lower)) return "https://www.youtube.com/";
  if (/\bgoogle\b/i.test(lower) && !/\bgoogle\s+(drive|docs|sheet|calendar|gmail|workspace)\b/i.test(lower)) {
    return "https://www.google.com/";
  }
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

  const [
    modelReadiness,
    browserSessions,
    webSessions,
    integrations,
    mcpServers,
    mcpTools,
    androidHosts,
    androidDevices,
  ] = await Promise.all([
    checkModelRuntimeReadiness(userId),
    defaultCloudBrowserManager
      .listSessions(userId)
      .catch((): CloudBrowserSessionRecord[] => []),
    listUserWebSessions(userId).catch((): PublicWebSessionRecord[] => []),
    listUserIntegrations(userId).catch((): PublicIntegrationRecord[] => []),
    listUserMcpServers(userId).catch((): McpPublicServerRecord[] => []),
    listUserMcpTools({ userId }).catch((): McpPublicToolRecord[] => []),
    listUserAndroidHosts(userId).catch((): AndroidHostRecord[] => []),
    listUserAndroidDevices(userId).catch((): AndroidDeviceRecord[] => []),
  ]);

  const registry = getCapabilityRegistrySnapshot();
  const activeBrowserSessions = browserSessions.filter(
    (s: CloudBrowserSessionRecord) =>
      s.status === "active" || s.status === "paused" || s.status === "needs_reattach",
  );
  const reattachOnlyCount = browserSessions.filter(
    (s: CloudBrowserSessionRecord) => s.status === "needs_reattach",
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
    webSessions.find(
      (s: PublicWebSessionRecord) =>
        s.platform === "pwa_standalone" || s.platform === "android_chrome",
    ) ??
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
    (i: PublicIntegrationRecord) =>
      i.eligible && i.status === "connected" && i.hasEncryptedSecret,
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
          ? `${eligibleIntegrations.length} eligible official integration(s): ${eligibleIntegrations.map((i: PublicIntegrationRecord) => i.provider).join(", ")}.`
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

  const connectedServerIds = new Set(
    mcpServers
      .filter((s: McpPublicServerRecord) => s.status === "connected" || s.status === "degraded")
      .map((s: McpPublicServerRecord) => s.id),
  );
  const activeMcpTools = mcpTools.filter(
    (t: McpPublicToolRecord) =>
      t.enabled && (connectedServerIds.size === 0 || connectedServerIds.has(t.serverId)),
  );
  const mcpToolIds = activeMcpTools.map(
    (t: McpPublicToolRecord) =>
      t.capabilityId || `mcp.${t.serverSlug || "gateway"}.${t.toolName}`,
  );
  const degradedMcpServers = mcpServers.filter(
    (s: McpPublicServerRecord) =>
      s.healthStatus === "degraded" ||
      s.healthStatus === "unreachable" ||
      s.status === "degraded",
  );
  const mcpConnectedCount = mcpToolIds.length;
  const mcpDecl: UnifiedEnvironmentDeclaration = {
    environment: "MCP",
    unifiedEnvironment: "MCP",
    executionChannel: "MCP",
    label: "MCP Gateway (External Tools)",
    supportedCapabilities: mcpToolIds,
    unsupportedCapabilities: [
      "direct_visual_browser_control",
      "silent_native_android_control",
    ],
    authRequirements: [
      "Connected MCP server with explicit per-user consent and encrypted credentials.",
    ],
    sessionAvailability: {
      available: mcpConnectedCount > 0,
      activeSessionCount: mcpConnectedCount,
      status: mcpConnectedCount > 0 ? "ready" : "none",
      detail:
        mcpConnectedCount > 0
          ? `${mcpConnectedCount} external MCP tool(s) available under Eren governance.`
          : "No external MCP servers connected; built-in browser/PWA capabilities do not require MCP.",
    },
    screenshotAvailability: false,
    inputActionSupport: ["mcp_tool_invoke"],
    executionLimitations: [
      "Not required for built-in Cloud Browser visual interaction.",
      "Mutations obey consent and parameter-bound approval policy.",
    ],
    permissionRequirements: ["Per-server user consent", "Encrypted per-user MCP tokens"],
    healthStatus:
      mcpConnectedCount > 0
        ? degradedMcpServers.length > 0
          ? "degraded"
          : "healthy"
        : "degraded",
  };

  const connectedAndroidHosts = androidHosts.filter((h) => h.status === "connected");
  const onlineAndroidDevices = androidDevices.filter(
    (d) =>
      d.connectionState === "online" ||
      d.connectionState === "busy",
  );
  const selectedAndroidDevice =
    onlineAndroidDevices.find((d) => d.selectedForUser) ?? onlineAndroidDevices[0] ?? null;
  const androidHostSupportedCaps =
    onlineAndroidDevices.length > 0
      ? registry.capabilities
          .filter((c) => c.executionChannel === "ANDROID_DEVICE_HOST")
          .map((c) => c.id)
      : [];
  const androidDeviceHostDecl: UnifiedEnvironmentDeclaration = {
    environment: "ANDROID_DEVICE_HOST",
    unifiedEnvironment: "ANDROID_DEVICE_HOST",
    executionChannel: "ANDROID_DEVICE_HOST",
    label: "Eren Android Device Host (Local ADB Relay)",
    supportedCapabilities: androidHostSupportedCaps,
    unsupportedCapabilities: ["unpaired_unauthenticated_adb", "background_silent_override"],
    authRequirements: [
      "Paired local Eren Android Device Host (`eren-android-host pair`) with bearer-authenticated outbound WebSocket relay.",
    ],
    sessionAvailability: {
      available: onlineAndroidDevices.length > 0,
      activeSessionCount: onlineAndroidDevices.length,
      status: onlineAndroidDevices.length > 0 ? "ready" : connectedAndroidHosts.length > 0 ? "none" : "unavailable",
      detail: selectedAndroidDevice
        ? `Connected Android device '${selectedAndroidDevice.model}' (${selectedAndroidDevice.serial}, backend=${selectedAndroidDevice.activeBackend}).`
        : connectedAndroidHosts.length > 0
          ? `${connectedAndroidHosts.length} host(s) connected; attach or start an Android device via USB/emulator.`
          : "No local Eren Android Device Host paired/connected.",
    },
    screenshotAvailability: onlineAndroidDevices.length > 0,
    inputActionSupport:
      onlineAndroidDevices.length > 0
        ? [
            "accessibility_hierarchy_observe",
            "uiautomator2_fallback_observe",
            "screenshot_diff_verify",
            "click",
            "long_press",
            "swipe",
            "scroll",
            "type_text",
            "keyboard_action",
            "app_launch",
          ]
        : [],
    executionLimitations: [
      "Requires explicit user request for Android device automation.",
      "High-risk messaging, payments, deletions, security edits, and installs pause for approval.",
    ],
    permissionRequirements: [
      "Paired Eren Android Device Host token",
      "Parameter-bound approval for sensitive device actions",
    ],
    healthStatus:
      onlineAndroidDevices.length > 0
        ? "healthy"
        : connectedAndroidHosts.length > 0
          ? "degraded"
          : "unavailable",
  };

  const environments: Record<OrchestratedEnvironment, ExecutionEnvironmentDeclaration> = {
    CLOUD_BROWSER: { ...cloudBrowserDecl, unifiedEnvironment: "CLOUD_BROWSER" },
    ANDROID_WEB_BRIDGE: { ...androidBridgeDecl, unifiedEnvironment: "ANDROID_WEB_BRIDGE" },
    OFFICIAL_API: { ...officialApiDecl, unifiedEnvironment: "OFFICIAL_INTEGRATION" },
    HUMAN_HANDOFF: { ...humanHandoffDecl, unifiedEnvironment: "HUMAN_HANDOFF" },
  };

  const unifiedEnvironments: Record<UnifiedEnvironment, UnifiedEnvironmentDeclaration> = {
    CLOUD_BROWSER: { ...cloudBrowserDecl, environment: "CLOUD_BROWSER", executionChannel: "CLOUD_BROWSER" },
    ANDROID_WEB_BRIDGE: { ...androidBridgeDecl, environment: "ANDROID_WEB_BRIDGE", executionChannel: "ANDROID_WEB_BRIDGE" },
    ANDROID_DEVICE_HOST: androidDeviceHostDecl,
    MCP: mcpDecl,
    OFFICIAL_INTEGRATION: { ...officialApiDecl, environment: "OFFICIAL_INTEGRATION", executionChannel: "OFFICIAL_API" },
    HUMAN_HANDOFF: { ...humanHandoffDecl, environment: "HUMAN_HANDOFF", executionChannel: "HUMAN_HANDOFF" },
  };

  return {
    discoveredAt: new Date().toISOString(),
    environments,
    environmentList: [
      environments.CLOUD_BROWSER,
      environments.ANDROID_WEB_BRIDGE,
      environments.OFFICIAL_API,
      environments.HUMAN_HANDOFF,
    ],
    unifiedEnvironments,
    unifiedEnvironmentList: [
      unifiedEnvironments.CLOUD_BROWSER,
      unifiedEnvironments.ANDROID_WEB_BRIDGE,
      unifiedEnvironments.ANDROID_DEVICE_HOST,
      unifiedEnvironments.MCP,
      unifiedEnvironments.OFFICIAL_INTEGRATION,
      unifiedEnvironments.HUMAN_HANDOFF,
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
  let candidateEnv: OrchestratedEnvironment | "ANDROID_DEVICE_HOST" =
    routeDecision.executionChannel === "MCP"
      ? "OFFICIAL_API"
      : (routeDecision.executionChannel as OrchestratedEnvironment | "ANDROID_DEVICE_HOST");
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
      : candidateEnv === "ANDROID_DEVICE_HOST"
        ? discovered.unifiedEnvironments.ANDROID_DEVICE_HOST
        : candidateEnv === "ANDROID_WEB_BRIDGE"
          ? androidDecl
          : candidateEnv === "OFFICIAL_API"
            ? officialDecl
            : handoffDecl;

  const selectedUnifiedEnvironment = normalizeUnifiedEnvironment(candidateEnv);

  return {
    selectedEnvironment: candidateEnv,
    selectedUnifiedEnvironment,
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

/**
 * Phase 7 Unified Environment Selector owned directly by Eren.
 * Evaluates all environments (CLOUD_BROWSER, ANDROID_DEVICE_HOST, ANDROID_WEB_BRIDGE, MCP,
 * OFFICIAL_INTEGRATION, HUMAN_HANDOFF) based on task, availability,
 * authorization, and capability requirements.
 */
export async function selectUnifiedErenEnvironment(
  input: EnvironmentOrchestrationInput,
): Promise<EnvironmentOrchestrationDecision & { unifiedEnvironment: UnifiedEnvironment }> {
  const decision = await orchestrateExecutionEnvironment(input);
  const lower = input.goal.toLowerCase();
  const mcpDecl = decision.discovered.unifiedEnvironments.MCP;
  const androidHostDecl = decision.discovered.unifiedEnvironments.ANDROID_DEVICE_HOST;

  const targetsPhysicalAndroidDevice =
    input.preferredChannel === "ANDROID_DEVICE_HOST" ||
    (androidHostDecl.sessionAvailability.available &&
      /\b(connected\s+android|android\s+device|android\s+emulator|mere\s+phone\s+mein|phone\s+mein|on\s+my\s+(?:android\s+)?phone)\b/i.test(
        lower,
      ));

  if (targetsPhysicalAndroidDevice) {
    return {
      ...decision,
      selectedEnvironment: "ANDROID_DEVICE_HOST",
      selectedUnifiedEnvironment: "ANDROID_DEVICE_HOST",
      unifiedEnvironment: "ANDROID_DEVICE_HOST",
      capabilityId: input.capabilityId || "android_device.task",
      selectedDeclaration: androidHostDecl,
      rationale: androidHostDecl.sessionAvailability.available
        ? `Selected Eren Android Device Host (${androidHostDecl.sessionAvailability.detail}).`
        : "ANDROID_DEVICE_HOST explicitly requested; host/device pairing status checked.",
    };
  }

  if (
    /\bmcp\b/i.test(lower) &&
    mcpDecl.supportedCapabilities.length > 0 &&
    input.preferredChannel !== "CLOUD_BROWSER"
  ) {
    return {
      ...decision,
      selectedUnifiedEnvironment: "MCP",
      unifiedEnvironment: "MCP",
      capabilityId: mcpDecl.supportedCapabilities[0] || "mcp.gateway.tool",
      rationale: `Selected MCP Gateway (${mcpDecl.supportedCapabilities.length} connected external tool(s)).`,
    };
  }

  return {
    ...decision,
    unifiedEnvironment: decision.selectedUnifiedEnvironment,
  };
}
