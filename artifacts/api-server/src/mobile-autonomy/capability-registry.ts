import { resolveChromiumExecutable } from "../eren/eren-browser";
import type { ExecutionChannel } from "@workspace/db";
import type {
  CapabilityDefinition,
  UnsupportedAndroidCapability,
} from "./types";

export const CAPABILITY_DEFINITIONS: readonly CapabilityDefinition[] = [
  {
    id: "cloud_browser.research",
    version: "1.0.0",
    title: "Cloud Browser Research & Verification",
    description:
      "Opens a public HTTPS URL inside the server-side headless Chromium worker to inspect rendered content, links, and metadata.",
    executionChannel: "CLOUD_BROWSER",
    requiredPermissions: ["authenticated_user", "outbound_https_public"],
    preconditions: [
      "Target URL uses HTTPS and passes SSRF public IP/DNS validation.",
      "Headless Chromium + playwright-core is available on the server.",
    ],
    requiresApproval: false,
    riskLevel: "low",
    expectedPostconditions: [
      "HTTP status, page title, extracted text summary, and link metadata returned.",
    ],
    verificationStrategy: "Headless Chromium DOM evaluation and response status inspection.",
    availability: "conditional",
  },
  {
    id: "cloud_browser.form_submit",
    version: "1.0.0",
    title: "Cloud Browser Mutating Web Action",
    description:
      "Performs a state-changing web interaction (e.g., form submission) in an isolated server browser session.",
    executionChannel: "CLOUD_BROWSER",
    requiredPermissions: [
      "authenticated_user",
      "outbound_https_public",
      "explicit_user_approval",
    ],
    preconditions: [
      "Target URL passes SSRF validation.",
      "Explicit human approval token recorded before mutation.",
    ],
    requiresApproval: true,
    riskLevel: "high",
    expectedPostconditions: [
      "Post-submit URL/DOM state and server response captured for verification.",
    ],
    verificationStrategy: "Post-action DOM assertion and optional screenshot artifact.",
    availability: "conditional",
  },
  {
    id: "official_api.instagram_pro.publish",
    version: "1.0.0",
    title: "Instagram Graph API (Professional Accounts)",
    description:
      "Publishes media or manages content strictly for connected Instagram Professional (Business or Creator) accounts via official Meta Graph API.",
    executionChannel: "OFFICIAL_API",
    requiredPermissions: [
      "authenticated_user",
      "instagram_professional_oauth",
      "scope:instagram_content_publish",
      "explicit_user_approval",
    ],
    preconditions: [
      "Connected account type is professional_business or professional_creator (personal accounts are rejected).",
      "Encrypted OAuth token is present, unexpired, and verified.",
      "Explicit user approval granted before publishing.",
    ],
    requiresApproval: true,
    riskLevel: "high",
    expectedPostconditions: [
      "Official Graph API returns creation/publish media ID.",
    ],
    verificationStrategy: "Verify Graph API response ID via media status readback.",
    availability: "conditional",
  },
  {
    id: "official_api.instagram_pro.insights",
    version: "1.0.0",
    title: "Instagram Professional Insights Read",
    description:
      "Reads profile/media insights strictly for eligible Instagram Professional accounts using official Graph API scopes.",
    executionChannel: "OFFICIAL_API",
    requiredPermissions: [
      "authenticated_user",
      "instagram_professional_oauth",
      "scope:instagram_basic",
    ],
    preconditions: [
      "Connected account type is professional_business or professional_creator.",
      "Encrypted OAuth token is valid.",
    ],
    requiresApproval: false,
    riskLevel: "low",
    expectedPostconditions: [
      "Structured insights metrics returned from official API.",
    ],
    verificationStrategy: "HTTP 200 payload schema verification from graph.facebook.com.",
    availability: "conditional",
  },
  {
    id: "official_api.google_workspace.sync",
    version: "1.0.0",
    title: "Google Workspace Official OAuth API",
    description:
      "Interacts with authorized Google Workspace APIs (Drive, Docs, Calendar, Gmail) using explicit user-consented OAuth scopes.",
    executionChannel: "OFFICIAL_API",
    requiredPermissions: [
      "authenticated_user",
      "google_workspace_oauth",
    ],
    preconditions: [
      "Official Google Workspace integration connected with required scopes.",
    ],
    requiresApproval: true,
    riskLevel: "medium",
    expectedPostconditions: [
      "Google API resource ID and updated timestamp verified.",
    ],
    verificationStrategy: "Response ID & HTTP status inspection.",
    availability: "conditional",
  },
  {
    id: "official.webhook_dispatch",
    version: "1.0.0",
    title: "Signed HTTPS Webhook Dispatch",
    description:
      "Dispatches a signed HMAC-SHA256 HTTPS webhook payload via a verified Official Webhook integration after SSRF validation.",
    executionChannel: "OFFICIAL_API",
    requiredPermissions: [
      "authenticated_user",
      "webhook_official_integration",
      "scope:webhook:dispatch",
      "explicit_user_approval",
    ],
    preconditions: [
      "Target endpoint passes SSRF public HTTPS validation.",
      "Explicit user approval recorded prior to external dispatch.",
    ],
    requiresApproval: true,
    riskLevel: "high",
    expectedPostconditions: [
      "Target endpoint returns HTTP 2xx status.",
    ],
    verificationStrategy: "HTTP response status inspection with signed HMAC delivery.",
    availability: "conditional",
  },
  {
    id: "android_web_bridge.open_link",
    version: "1.0.0",
    title: "Android Web Bridge · User-Triggered App/URL Launch",
    description:
      "Prepares an allowlisted HTTPS App Link or Android intent:// URI so the user can open a supported Android app with a single tap.",
    executionChannel: "ANDROID_WEB_BRIDGE",
    requiredPermissions: ["authenticated_user", "user_tap_gesture"],
    preconditions: [
      "Target URI passes allowlisted https://, mailto:, or intent:// validation.",
      "Requires explicit user tap inside Cosmic Agent mobile web / PWA.",
    ],
    requiresApproval: false,
    riskLevel: "low",
    expectedPostconditions: [
      "Browser opens target link/app intent; user returns to Cosmic Agent to confirm or upload screenshot.",
    ],
    verificationStrategy: "User confirmation or visual screenshot ingestion upon return.",
    availability: "requires_user_gesture",
  },
  {
    id: "android_web_bridge.share_target_ingest",
    version: "1.0.0",
    title: "Android Web Bridge · Share Sheet / File Upload",
    description:
      "Accepts screenshots or images explicitly shared from Android via the PWA Web Share Target or browser file picker.",
    executionChannel: "ANDROID_WEB_BRIDGE",
    requiredPermissions: ["authenticated_user", "user_file_selection"],
    preconditions: [
      "User selects a PNG/JPEG/WEBP image or shares to the installed Cosmic Agent PWA.",
    ],
    requiresApproval: false,
    riskLevel: "low",
    expectedPostconditions: [
      "Image validated via magic bytes, redacted for secrets, and analyzed for screen context.",
    ],
    verificationStrategy: "Magic-byte validation, SHA-256 checksum, and OCR/multimodal confidence check.",
    availability: "available",
  },
  {
    id: "android_web_bridge.push_notify",
    version: "1.0.0",
    title: "Android Web Bridge · Web Push Notification",
    description:
      "Sends task status or human handoff alerts via standard Web Push when the user explicitly granted browser notification permission.",
    executionChannel: "ANDROID_WEB_BRIDGE",
    requiredPermissions: ["authenticated_user", "browser_notification_permission"],
    preconditions: [
      "Connected Android Chrome or desktop session granted Notification permission and stored a PushSubscription.",
    ],
    requiresApproval: false,
    riskLevel: "low",
    expectedPostconditions: [
      "Push subscription validated or notification queued.",
    ],
    verificationStrategy: "Subscription endpoint & permission check.",
    availability: "conditional",
  },
  {
    id: "human_handoff.request_action",
    version: "1.0.0",
    title: "First-Class Human Handoff",
    description:
      "Transitions task to WAITING_FOR_USER with clear step-by-step instructions and optional supported link when an action occurs inside a native app or requires human judgment.",
    executionChannel: "HUMAN_HANDOFF",
    requiredPermissions: ["authenticated_user"],
    preconditions: [
      "Clear instruction and expected postcondition defined for the human.",
    ],
    requiresApproval: false,
    riskLevel: "low",
    expectedPostconditions: [
      "Task remains durably persisted across reload/disconnect and resumes upon user confirmation or screenshot upload.",
    ],
    verificationStrategy: "User completion confirmation + optional visual context verification.",
    availability: "available",
  },
  {
    id: "workflow.research_compare",
    version: "1.0.0",
    title: "Multi-Source Research & Contradiction Analysis",
    description:
      "Opens and extracts structured facts across multiple public HTTPS sources, preserving source URLs and flagging contradictions or outdated facts.",
    executionChannel: "CLOUD_BROWSER",
    requiredPermissions: ["authenticated_user", "outbound_https_public"],
    preconditions: ["Source URLs pass SSRF validation."],
    requiresApproval: false,
    riskLevel: "low",
    expectedPostconditions: [
      "Structured evidence per source URL + comparison/contradiction report recorded.",
    ],
    verificationStrategy: "Source URL reachability, DOM capture, and evidence hash check.",
    availability: "available",
  },
  {
    id: "workflow.content_draft_preview",
    version: "1.0.0",
    title: "Content Draft, Caption & Calendar Preparation",
    description:
      "Prepares structured social/web content drafts, captions, hashtags, content calendars, and visual previews without publishing externally.",
    executionChannel: "CLOUD_BROWSER",
    requiredPermissions: ["authenticated_user"],
    preconditions: ["Target platform constraints and copy guidelines provided."],
    requiresApproval: false,
    riskLevel: "low",
    expectedPostconditions: ["Previewable draft artifact & schedule metadata stored."],
    verificationStrategy: "Draft schema validation and preview artifact persistence.",
    availability: "available",
  },
  {
    id: "workflow.content_publish",
    version: "1.0.0",
    title: "Parameter-Bound Content Publication",
    description:
      "Publishes prepared content only after explicit parameter-bound approval and independently verifies published state.",
    executionChannel: "CLOUD_BROWSER",
    requiredPermissions: ["authenticated_user", "explicit_user_approval"],
    preconditions: ["Valid matching parameter-bound approval record exists."],
    requiresApproval: true,
    riskLevel: "high",
    expectedPostconditions: ["Published post ID or live confirmation DOM/URL verified."],
    verificationStrategy: "Post-publish readback/DOM confirmation.",
    availability: "available",
  },
  {
    id: "workflow.comms_triage_draft",
    version: "1.0.0",
    title: "Message Categorization & Reply Drafting",
    description:
      "Organizes authorized inbox messages and prepares reply drafts for human review without silently sending.",
    executionChannel: "OFFICIAL_API",
    requiredPermissions: ["authenticated_user"],
    preconditions: ["Authorized message data or connected Gmail scope available."],
    requiresApproval: false,
    riskLevel: "low",
    expectedPostconditions: ["Categorized threads and reviewable reply drafts prepared."],
    verificationStrategy: "Draft artifact checksum and recipient/subject validation.",
    availability: "available",
  },
  {
    id: "workflow.comms_send",
    version: "1.0.0",
    title: "Parameter-Bound Message Send",
    description:
      "Sends an email or DM strictly with an exact-match parameter-bound approval and verifies delivery response.",
    executionChannel: "OFFICIAL_API",
    requiredPermissions: ["authenticated_user", "explicit_user_approval"],
    preconditions: ["Parameter-bound approval hash matches recipient, subject, and body."],
    requiresApproval: true,
    riskLevel: "high",
    expectedPostconditions: ["Sent message ID / confirmation verified."],
    verificationStrategy: "API sent-message ID or DOM delivery confirmation.",
    availability: "conditional",
  },
  {
    id: "official_api.google_workspace.edit",
    version: "1.0.0",
    title: "Google Workspace Docs, Sheets, Drive & Calendar Operations",
    description:
      "Creates/edits Google Docs, reads/appends Sheets, organizes Drive files, and prepares Calendar events using official Google OAuth APIs.",
    executionChannel: "OFFICIAL_API",
    requiredPermissions: ["authenticated_user", "google_workspace_oauth"],
    preconditions: ["Official Google Workspace integration connected with scoped token."],
    requiresApproval: true,
    riskLevel: "medium",
    expectedPostconditions: ["Official Google API resource ID & post-write status verified."],
    verificationStrategy: "HTTP response ID & status verification.",
    availability: "conditional",
  },
] as const;

export const UNSUPPORTED_ANDROID_CAPABILITIES: readonly UnsupportedAndroidCapability[] = [
  {
    id: "android_screen_capture",
    title: "Continuous Screen Capture / Live Screen Mirroring",
    label: "Continuous Screen Capture / Live Screen Mirroring",
    reason:
      "Standard Android Chrome does not grant persistent or background screen capture to websites or PWAs (getDisplayMedia is unsupported on mobile Chrome and never runs silently).",
    alternative:
      "Share individual screenshots via the Android Share Sheet (PWA Share Target) or tap Upload Screenshot during Human Handoff.",
  },
  {
    id: "android.background_app_control",
    title: "Background Control of Other Android Apps",
    reason:
      "Web browsers and PWAs are sandboxed and cannot read, navigate, or drive third-party native Android applications in the background.",
    alternative:
      "Use Official API integrations (e.g., Instagram Professional Graph API) or User-Triggered Human Handoff with deep links.",
  },
  {
    id: "android.arbitrary_input_injection",
    title: "Touch / Keystroke / Input Injection",
    reason:
      "A web application cannot simulate taps, swipes, or text entry inside other Android apps or OS screens.",
    alternative:
      "Eren generates exact instructions + deep links and waits durably in WAITING_FOR_USER until you perform the step.",
  },
  {
    id: "android.notification_sms_call_interception",
    title: "Notification, SMS, or Call Interception",
    reason:
      "Web apps have zero access to Android system notifications, SMS inbox, or phone call logs.",
    alternative:
      "Paste or share relevant information explicitly into Cosmic Agent.",
  },
  {
    id: "android.accessibility_or_root",
    title: "Android Accessibility Services or Root Hooks",
    reason:
      "Cosmic Agent is a web-native HTTPS + PWA application with no APK, native Android wrapper, AccessibilityService, or root access.",
    alternative:
      "Use Cloud Browser automation for public web workflows, Official APIs for supported accounts, and Human Handoff for native mobile steps.",
  },
];

export interface CapabilityAuthorizationInput {
  capabilityId: string;
  userId?: string;
  hasApproval: boolean;
  integrationEligible?: boolean;
  integrationConnected?: boolean;
  integrationReason?: string;
}

export interface CapabilityAuthorizationDecision {
  authorized: boolean;
  allowed: boolean;
  requiresApproval: boolean;
  capability?: CapabilityDefinition;
  code:
    | "authorized"
    | "capability_not_registered"
    | "approval_required"
    | "integration_not_connected"
    | "unsupported_account_type"
    | "runtime_unavailable";
  reason: string;
}

export function getCapabilityRegistrySnapshot(): {
  capabilities: CapabilityDefinition[];
  unsupportedAndroidCapabilities: UnsupportedAndroidCapability[];
  unsupportedAndroid: UnsupportedAndroidCapability[];
  runtimeStatus: {
    cloudBrowserAvailable: boolean;
    cloudBrowserReason?: string;
  };
} {
  const chromium = resolveChromiumExecutable();
  const cloudBrowserAvailable = Boolean(
    chromium.playwrightAvailable && chromium.executablePath,
  );
  const cloudBrowserReason = cloudBrowserAvailable
    ? `Headless Chromium ready (${chromium.source})`
    : chromium.reason || "Playwright/Chromium binary unavailable in this environment.";

  const capabilities = CAPABILITY_DEFINITIONS.map((cap) => {
    const base = {
      ...cap,
      name: cap.title,
      channel: cap.executionChannel,
      riskTier: cap.riskLevel,
      supportsOffline: false,
    };
    if (cap.id === "cloud_browser.research" || cap.id === "cloud_browser.form_submit") {
      return {
        ...base,
        availability: cloudBrowserAvailable ? ("available" as const) : ("unavailable" as const),
        availabilityReason: cloudBrowserReason,
      };
    }
    return base;
  });

  const unsupportedList = UNSUPPORTED_ANDROID_CAPABILITIES.map((item) => ({
    ...item,
    label: item.label ?? item.title,
  }));

  return {
    capabilities,
    unsupportedAndroidCapabilities: unsupportedList,
    unsupportedAndroid: unsupportedList,
    runtimeStatus: {
      cloudBrowserAvailable,
      cloudBrowserReason,
    },
  };
}

export function findRegisteredCapability(
  capabilityId: string,
): CapabilityDefinition | undefined {
  return CAPABILITY_DEFINITIONS.find((c) => c.id === capabilityId);
}

/**
 * Backend authorization check: models may propose capabilities,
 * but the backend independently verifies registration, permissions,
 * account eligibility, and approval requirements.
 */
export function authorizeCapabilityExecution(
  input: CapabilityAuthorizationInput,
): CapabilityAuthorizationDecision {
  const capability = findRegisteredCapability(input.capabilityId);
  if (!capability) {
    return {
      authorized: false,
      allowed: false,
      requiresApproval: false,
      code: "capability_not_registered",
      reason: `Capability '${input.capabilityId}' is not registered in the Mobile Autonomy Capability Registry.`,
    };
  }

  if (capability.requiresApproval && !input.hasApproval) {
    return {
      authorized: false,
      allowed: false,
      requiresApproval: true,
      capability,
      code: "approval_required",
      reason: `Capability '${capability.id}' (${capability.riskLevel} risk) requires explicit user approval before execution.`,
    };
  }

  if (
    capability.executionChannel === "OFFICIAL_API" &&
    (input.integrationConnected === false ||
      (input.userId !== undefined && !input.integrationConnected))
  ) {
    return {
      authorized: false,
      allowed: false,
      requiresApproval: capability.requiresApproval,
      capability,
      code: "integration_not_connected",
      reason:
        input.integrationReason ||
        `Official API capability '${capability.id}' requires an active connected integration.`,
    };
  }

  if (capability.executionChannel === "OFFICIAL_API" && input.integrationEligible === false) {
    return {
      authorized: false,
      allowed: false,
      requiresApproval: capability.requiresApproval,
      capability,
      code: "unsupported_account_type",
      reason:
        input.integrationReason ||
        `Connected account is ineligible for '${capability.id}'.`,
    };
  }

  return {
    authorized: true,
    allowed: true,
    requiresApproval: capability.requiresApproval,
    capability,
    code: "authorized",
    reason: `Authorized capability '${capability.id}' on channel ${capability.executionChannel}.`,
  };
}

export function listCapabilitiesByChannel(
  channel: ExecutionChannel,
): CapabilityDefinition[] {
  return CAPABILITY_DEFINITIONS.filter((c) => c.executionChannel === channel);
}
