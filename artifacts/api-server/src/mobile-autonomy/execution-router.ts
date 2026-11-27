import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import type { ExecutionChannel } from "@workspace/db";
import {
  EREN_CHROMIUM_LAUNCH_ARGS,
  resolveChromiumExecutable,
} from "../eren/eren-browser";
import {
  CloudBrowserSessionManager,
  defaultCloudBrowserManager,
  runVisualComputerUseLoop,
  type BrowserActionRequest,
  type BrowserActionResult,
  type BrowserFailureClassification,
  type BrowserObservationMode,
  type BrowserScreenshotArtifact,
  type CloudBrowserPolicyOptions,
  type ComputerUseCompactedState,
  type ComputerUsePlanner,
  type ComputerUseStepTelemetry,
  type ComputerUseTextReasoner,
  type VisionModelRunner,
} from "../eren/browser";
import {
  executeAndroidDeviceAction,
  observeAndroidDeviceForUser,
  resolveAndroidDeviceSelectionForUser,
  resolveAndroidPackageName,
  type AndroidActionRequest,
} from "../eren/android";
import { computeActionParamsHash } from "../eren/workflows/action-safety";
import {
  authorizeCapabilityExecution,
  findRegisteredCapability,
} from "./capability-registry";
import {
  getUserIntegrationForProvider,
  INTEGRATION_ADAPTERS,
  type OfficialIntegrationProvider,
} from "./official-integrations";
import {
  validateOutboundHttpsUrl,
  validateSafeAndroidHandoffUri,
} from "./ssrf-guard";
import type {
  CapabilityDefinition,
  HandoffRequestPayload,
  PendingApprovalPayload,
  VerificationStatus,
} from "./types";

const requireFromHere = createRequire(import.meta.url);

function findInstalledMsPlaywrightShell(): string | null {
  try {
    const base = "/ms-playwright";
    if (!fs.existsSync(base)) return null;
    for (const entry of fs.readdirSync(base)) {
      if (entry.startsWith("chromium_headless_shell-")) {
        const candidate = path.join(
          base,
          entry,
          "chrome-headless-shell-linux64",
          "chrome-headless-shell",
        );
        if (fs.existsSync(candidate)) return candidate;
      }
      if (entry.startsWith("chromium-")) {
        const candidate = path.join(base, entry, "chrome-linux", "chrome");
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  } catch {
    return null;
  }
  return null;
}

export interface CloudBrowserResearchOutput {
  ok: boolean;
  verificationStatus: VerificationStatus;
  url: string;
  httpStatus?: number;
  title?: string;
  textExcerpt?: string;
  linksCount?: number;
  error?: string;
}

export type CloudBrowserResearchRunner = (input: {
  url: string;
  timeoutMs?: number;
}) => Promise<CloudBrowserResearchOutput>;

export async function runRealCloudBrowserResearch(input: {
  url: string;
  timeoutMs?: number;
}): Promise<CloudBrowserResearchOutput> {
  const ssrf = await validateOutboundHttpsUrl(input.url);
  if (!ssrf.ok || !ssrf.normalizedUrl) {
    return {
      ok: false,
      verificationStatus: "REAL",
      url: input.url,
      error: ssrf.reason || "Blocked by SSRF policy.",
    };
  }

  const chromiumRes = resolveChromiumExecutable();
  const executablePath =
    chromiumRes.executablePath ?? findInstalledMsPlaywrightShell();
  if (!chromiumRes.playwrightAvailable || !executablePath || !chromiumRes.playwrightModulePath) {
    return {
      ok: false,
      verificationStatus: "NOT_VERIFIED",
      url: ssrf.normalizedUrl,
      error:
        chromiumRes.reason ||
        "Headless Chromium/Playwright is unavailable in this runtime.",
    };
  }

  const timeoutMs = Math.max(3000, Math.min(20_000, input.timeoutMs ?? 12_000));
  const pw = requireFromHere(chromiumRes.playwrightModulePath) as {
    chromium: {
      launch: (opts: Record<string, unknown>) => Promise<{
        newContext: (opts: Record<string, unknown>) => Promise<{
          newPage: () => Promise<{
            goto: (url: string, opts: Record<string, unknown>) => Promise<{ status: () => number } | null>;
            title: () => Promise<string>;
            evaluate: <T>(fn: () => T) => Promise<T>;
          }>;
          close: () => Promise<void>;
        }>;
        close: () => Promise<void>;
      }>;
    };
  };

  let browser: Awaited<ReturnType<typeof pw.chromium.launch>> | null = null;
  try {
    browser = await pw.chromium.launch({
      headless: true,
      executablePath,
      args: [...EREN_CHROMIUM_LAUNCH_ARGS],
    });
    const ctx = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      ignoreHTTPSErrors: false,
    });
    const page = await ctx.newPage();
    const response = await page.goto(ssrf.normalizedUrl, {
      waitUntil: "domcontentloaded",
      timeout: timeoutMs,
    });
    const title = await page.title().catch(() => "");
    const extracted = await page.evaluate(() => {
      const doc = (
        globalThis as {
          document?: {
            body?: { innerText?: string };
            querySelectorAll?: (selector: string) => { length: number };
          };
        }
      ).document;
      const text = (doc?.body?.innerText || "").replace(/\s+/g, " ").trim();
      const linksCount = doc?.querySelectorAll?.("a[href]")?.length ?? 0;
      return {
        textExcerpt: text.slice(0, 600),
        linksCount,
      };
    });
    const httpStatus = response?.status() ?? 0;
    await ctx.close();
    return {
      ok: httpStatus >= 200 && httpStatus < 400,
      verificationStatus: "REAL",
      url: ssrf.normalizedUrl,
      httpStatus,
      title,
      textExcerpt: extracted.textExcerpt,
      linksCount: extracted.linksCount,
    };
  } catch (err) {
    return {
      ok: false,
      verificationStatus: "NOT_VERIFIED",
      url: ssrf.normalizedUrl,
      error: err instanceof Error ? err.message : "Cloud browser execution failed.",
    };
  } finally {
    await browser?.close().catch(() => undefined);
  }
}

export interface RoutePlanDecision {
  executionChannel: ExecutionChannel;
  capabilityId: string;
  capability: CapabilityDefinition;
  rationale: string;
  requiresApproval: boolean;
  requiresUserGesture: boolean;
}

export function routeGoalToCapability(input: {
  goal: string;
  preferredChannel?: ExecutionChannel;
  capabilityId?: string;
  targetUrl?: string;
  provider?: OfficialIntegrationProvider;
}): RoutePlanDecision {
  if (input.capabilityId) {
    const explicit = findRegisteredCapability(input.capabilityId);
    if (!explicit) {
      throw new Error(
        `Requested capability '${input.capabilityId}' is not registered in the Capability Registry.`,
      );
    }
    return {
      executionChannel: explicit.executionChannel,
      capabilityId: explicit.id,
      capability: explicit,
      rationale: `Explicitly requested registered capability '${explicit.id}'.`,
      requiresApproval: explicit.requiresApproval,
      requiresUserGesture: explicit.availability === "requires_user_gesture",
    };
  }

  const lower = input.goal.toLowerCase();

  // Preferred channel hint
  if (input.preferredChannel === "CLOUD_BROWSER") {
    const useComputerUse =
      !input.targetUrl ||
      /\b(search|find|message|dm|send|click|fill|login|watch|comment|post|operate|navigate|scroll|instagram|youtube|facebook|linkedin|interactive|drag|type|hover|workflow)\b/i.test(
        lower,
      );
    const cap = findRegisteredCapability(
      useComputerUse ? "cloud_browser.computer_use" : "cloud_browser.research",
    )!;
    return {
      executionChannel: "CLOUD_BROWSER",
      capabilityId: cap.id,
      capability: cap,
      rationale: useComputerUse
        ? "Routed to Universal Visual Computer Use Engine on Cloud Browser."
        : "Routed to Cloud Browser for public web research and DOM verification.",
      requiresApproval: cap.requiresApproval,
      requiresUserGesture: false,
    };
  }

  if (input.preferredChannel === "ANDROID_DEVICE_HOST") {
    const cap = findRegisteredCapability("android_device.task")!;
    return {
      executionChannel: "ANDROID_DEVICE_HOST",
      capabilityId: cap.id,
      capability: cap,
      rationale:
        "Routed to paired Eren Android Device Host (Artemis Accessibility Helper / UIAutomator2 fallback).",
      requiresApproval: cap.requiresApproval,
      requiresUserGesture: false,
    };
  }

  if (input.preferredChannel === "ANDROID_WEB_BRIDGE") {
    const requestsUnsupportedNativeOs =
      /\b(silently\s+control|silent\s+(?:android|native|app|screen)|background\s+(?:control|app|screen)|control\s+native|native\s+(?:instagram|whatsapp|facebook|android)\s+app|accessibility\s*service|arbitrary\s+(?:touch|tap|input)\s+injection|intercept\s+(?:sms|notification|call)|continuous\s+screen\s+capture)\b/i.test(
        lower,
      );
    if (requestsUnsupportedNativeOs) {
      const cap = findRegisteredCapability("human_handoff.request_action")!;
      return {
        executionChannel: "HUMAN_HANDOFF",
        capabilityId: cap.id,
        capability: cap,
        rationale:
          "Requested native-app / background OS capability is unsupported inside Chrome PWA sandbox; falling back to Human Handoff.",
        requiresApproval: false,
        requiresUserGesture: true,
      };
    }
    const cap = findRegisteredCapability("android_web_bridge.open_link")!;
    return {
      executionChannel: "ANDROID_WEB_BRIDGE",
      capabilityId: cap.id,
      capability: cap,
      rationale: "Routed to Android Web Bridge for user-triggered mobile link/app handoff.",
      requiresApproval: false,
      requiresUserGesture: true,
    };
  }

  if (input.preferredChannel === "OFFICIAL_API") {
    const isInsights = /insight|analytics|metric|read|profile/i.test(lower);
    const isWebhook = input.provider === "webhook_official" || /\bwebhook\b/i.test(lower);
    const capId = isWebhook
      ? "official.webhook_dispatch"
      : input.provider === "google_workspace"
        ? "official_api.google_workspace.sync"
        : isInsights
          ? "official_api.instagram_pro.insights"
          : "official_api.instagram_pro.publish";
    const cap = findRegisteredCapability(capId)!;
    return {
      executionChannel: "OFFICIAL_API",
      capabilityId: cap.id,
      capability: cap,
      rationale: `Routed to Official API (${cap.title}) instead of unsupported UI automation.`,
      requiresApproval: cap.requiresApproval,
      requiresUserGesture: false,
    };
  }

  if (input.preferredChannel === "HUMAN_HANDOFF") {
    const cap = findRegisteredCapability("human_handoff.request_action")!;
    return {
      executionChannel: "HUMAN_HANDOFF",
      capabilityId: cap.id,
      capability: cap,
      rationale: "Routed to First-Class Human Handoff because operation occurs outside browser/API authority.",
      requiresApproval: false,
      requiresUserGesture: true,
    };
  }

  // Explicit Official API workflows (Professional Graph API / Workspace / Webhooks)
  if (
    /instagram/i.test(lower) &&
    /\b(professional|creator|business|insights|graph\s+api|publish\s+reel|publish\s+post)\b/i.test(
      lower,
    )
  ) {
    const isInsights = /insight|analytics|metric|profile/i.test(lower);
    const cap = findRegisteredCapability(
      isInsights
        ? "official_api.instagram_pro.insights"
        : "official_api.instagram_pro.publish",
    )!;
    return {
      executionChannel: "OFFICIAL_API",
      capabilityId: cap.id,
      capability: cap,
      rationale:
        "Instagram Professional Graph API workflow routed through Official Meta Graph API adapter.",
      requiresApproval: cap.requiresApproval,
      requiresUserGesture: false,
    };
  }

  if (/google\s+(drive|docs|calendar|gmail|workspace)/i.test(lower)) {
    const cap = findRegisteredCapability("official_api.google_workspace.sync")!;
    return {
      executionChannel: "OFFICIAL_API",
      capabilityId: cap.id,
      capability: cap,
      rationale: "Routed to Official Google Workspace API adapter.",
      requiresApproval: cap.requiresApproval,
      requiresUserGesture: false,
    };
  }

  if (/\bwebhook\b/i.test(lower)) {
    const cap = findRegisteredCapability("official.webhook_dispatch")!;
    return {
      executionChannel: "OFFICIAL_API",
      capabilityId: cap.id,
      capability: cap,
      rationale: "Routed to Official Outbound Webhook Dispatcher with mandatory approval gate.",
      requiresApproval: cap.requiresApproval,
      requiresUserGesture: false,
    };
  }

  // Explicit Android intent / deep link / phone app requests only (never hijack web workflows like Instagram Web)
  if (
    /\b(android\s+intent|deep\s+link|open\s+(?:the\s+)?(?:android\s+)?app|open\s+settings|mere\s+phone\s+par|phone\s+par\s+(?:ye\s+)?(?:app|application))\b/i.test(
      lower,
    )
  ) {
    const cap = findRegisteredCapability("android_web_bridge.open_link")!;
    return {
      executionChannel: "ANDROID_WEB_BRIDGE",
      capabilityId: cap.id,
      capability: cap,
      rationale:
        "Routed to Android Web Bridge to prepare a safe user-tap deep link / HTTPS launch inside Chrome PWA.",
      requiresApproval: false,
      requiresUserGesture: true,
    };
  }

  // Native-device-only actions that explicitly sit outside Cloud Browser
  if (
    /\b(in-app|native\s+(?:android\s+)?app|tap\s+inside|whatsapp\s+mobile\s+app)\b/i.test(
      lower,
    )
  ) {
    const cap = findRegisteredCapability("human_handoff.request_action")!;
    return {
      executionChannel: "HUMAN_HANDOFF",
      capabilityId: cap.id,
      capability: cap,
      rationale:
        "Operation occurs inside a native mobile app; routed to Human Handoff with optional screenshot verification.",
      requiresApproval: false,
      requiresUserGesture: true,
    };
  }

  // Accessible websites (Instagram Web, YouTube Web, Google, Facebook Web, LinkedIn Web, general sites)
  // route through the unified Universal Visual Computer Use Engine on Cloud Browser.
  if (
    /\b(instagram|youtube|google|facebook|linkedin|twitter|x\.com|reddit|search|find|message|dm|send|click|fill|login|watch|comment|scroll|hover|drag|submit|navigate|open\s+web|computer\s+use|kholo|khol\s+do|search\s+karo|bhejo|send\s+karo|fill\s+karo|bharo|complete\s+karo)\b/i.test(
      lower,
    )
  ) {
    const cap = findRegisteredCapability("cloud_browser.computer_use")!;
    return {
      executionChannel: "CLOUD_BROWSER",
      capabilityId: cap.id,
      capability: cap,
      rationale:
        "Website interaction routed to Universal Visual Computer Use Engine (Cloud Browser Screenshot -> Understand -> Act -> Verify).",
      requiresApproval: /\b(bhejo|send\s+karo|send\s+(?:message|dm|email)|submit|publish|form\s+fill\s+karo)\b/i.test(lower),
      requiresUserGesture: false,
    };
  }

  if (
    input.targetUrl ||
    /research|browse|check\s+website|website|docs|documentation|inspect\s+url|scrape|extract/i.test(
      lower,
    )
  ) {
    const cap = findRegisteredCapability("cloud_browser.research")!;
    return {
      executionChannel: "CLOUD_BROWSER",
      capabilityId: cap.id,
      capability: cap,
      rationale:
        "Public web research executes inside server-side Cloud Browser (Headless Chromium).",
      requiresApproval: false,
      requiresUserGesture: false,
    };
  }

  const fallbackCap = findRegisteredCapability("human_handoff.request_action")!;
  return {
    executionChannel: "HUMAN_HANDOFF",
    capabilityId: fallbackCap.id,
    capability: fallbackCap,
    rationale:
      "Routed to Human Handoff for transparent user confirmation and visual verification.",
    requiresApproval: false,
    requiresUserGesture: true,
  };
}

export interface ExecutionStepOutcome {
  invoked: boolean;
  executed: boolean;
  channel: ExecutionChannel;
  capabilityId: string;
  verifiedOutcome: VerificationStatus;
  verificationNotes: string;
  requiresApproval?: boolean;
  requiresUserAction?: boolean;
  approvalPayload?: PendingApprovalPayload;
  handoffPayload?: HandoffRequestPayload;
  failureClassification?: BrowserFailureClassification;
  data?: Record<string, unknown>;
  error?: string;
}

export async function executeRoutedCapability(input: {
  userId: string;
  capabilityId: string;
  goal: string;
  targetUrl?: string;
  actionPayload?: Record<string, unknown>;
  taskId?: string;
  hasApproval: boolean;
  approvedActionId?: string;
  approvedParamsHash?: string;
  userHandoffNote?: string;
  pendingUserSelection?: string;
  cloudBrowserRunner?: CloudBrowserResearchRunner;
  browserManager?: CloudBrowserSessionManager;
  observationMode?: BrowserObservationMode;
  planner?: ComputerUsePlanner;
  visionRunner?: VisionModelRunner;
  textReasoner?: ComputerUseTextReasoner;
  onScreenshotBudgetCheck?: (estimatedBytes: number) => Promise<boolean> | boolean;
  onScreenshotCaptured?: (artifact: BrowserScreenshotArtifact) => Promise<void> | void;
  onBrowserActionExecuted?: (result: BrowserActionResult) => Promise<void> | void;
  onComputerUseStep?: (telemetry: ComputerUseStepTelemetry) => Promise<void> | void;
  onComputerUseCheckpoint?: (state: {
    stepIndex: number;
    browserSessionId: string;
    compactedState: ComputerUseCompactedState;
  }) => Promise<void> | void;
}): Promise<ExecutionStepOutcome> {
  const cap = findRegisteredCapability(input.capabilityId);
  if (!cap) {
    return {
      invoked: false,
      executed: false,
      channel: "HUMAN_HANDOFF",
      capabilityId: input.capabilityId,
      verifiedOutcome: "NOT_VERIFIED",
      verificationNotes: `Rejected unregistered capability '${input.capabilityId}'.`,
      error: `Capability '${input.capabilityId}' is not registered.`,
    };
  }

  let integrationConnected = false;
  let integrationEligible = false;
  let integrationReason: string | undefined;
  let integrationHandle: Awaited<ReturnType<typeof getUserIntegrationForProvider>> =
    null;

  if (cap.executionChannel === "OFFICIAL_API") {
    const provider: OfficialIntegrationProvider = cap.id.includes("instagram")
      ? "instagram_professional"
      : cap.id.includes("google_workspace")
        ? "google_workspace"
        : "webhook_official";
    integrationHandle = await getUserIntegrationForProvider(
      input.userId,
      provider,
    );
    if (integrationHandle) {
      integrationConnected = integrationHandle.record.hasSecret;
      integrationEligible = integrationHandle.record.eligible;
      integrationReason = integrationHandle.record.eligibilityReason ?? undefined;
    } else {
      integrationReason = `No connected '${provider}' integration found for your account.`;
    }
  }

  const authDecision = authorizeCapabilityExecution({
    capabilityId: cap.id,
    userId: input.userId,
    hasApproval: input.hasApproval,
    integrationConnected,
    integrationEligible,
    integrationReason,
  });

  if (!authDecision.authorized) {
    if (authDecision.code === "approval_required") {
      const { paramsHash } = computeActionParamsHash({
        actionName: cap.id,
        capabilityId: cap.id,
        params: {
          targetUrl: input.targetUrl ?? null,
          payload: input.actionPayload ?? {},
        },
      });
      return {
        invoked: false,
        executed: false,
        channel: cap.executionChannel,
        capabilityId: cap.id,
        verifiedOutcome: "NOT_VERIFIED",
        verificationNotes: authDecision.reason,
        requiresApproval: true,
        approvalPayload: {
          id: `apr-${Date.now()}`,
          capabilityId: cap.id,
          action: cap.title,
          executionChannel: cap.executionChannel,
          riskLevel: cap.riskLevel,
          riskTier: cap.riskLevel,
          paramsHash,
          summary: `Approve '${cap.title}' before execution: ${input.goal.slice(0, 180)}`,
          actionDetails: {
            targetUrl: input.targetUrl ?? null,
            payload: input.actionPayload ?? {},
            preconditions: cap.preconditions,
            paramsHash,
          },
          requestedAt: new Date().toISOString(),
        },
      };
    }

    return {
      invoked: false,
      executed: false,
      channel: cap.executionChannel,
      capabilityId: cap.id,
      verifiedOutcome: "NOT_VERIFIED",
      verificationNotes: authDecision.reason,
      error: authDecision.reason,
    };
  }

  if (cap.executionChannel === "CLOUD_BROWSER") {
    const payload = input.actionPayload ?? {};
    const existingBrowserSessionId =
      typeof payload.browserSessionId === "string" &&
      payload.browserSessionId.trim()
        ? payload.browserSessionId.trim()
        : undefined;

    if (
      cap.id === "cloud_browser.computer_use" ||
      payload.computerUse === true ||
      Boolean(input.planner)
    ) {
      const browserManager = input.browserManager ?? defaultCloudBrowserManager;
      const targetUrl = input.targetUrl?.trim();
      const loopRes = await runVisualComputerUseLoop({
        userId: input.userId,
        projectId:
          typeof payload.projectId === "string" ? payload.projectId : "default",
        autonomyTaskId:
          typeof payload.autonomyTaskId === "string"
            ? payload.autonomyTaskId
            : undefined,
        executionId:
          typeof payload.executionId === "string"
            ? payload.executionId
            : undefined,
        goal: input.goal,
        url: targetUrl,
        browserManager,
        browserSessionId: existingBrowserSessionId,
        viewportPreset:
          payload.viewportPreset === "mobile" || payload.viewportPreset === "tablet"
            ? payload.viewportPreset
            : "desktop",
        observationMode: input.observationMode ?? "full_visual",
        maxSteps:
          typeof payload.maxSteps === "number" ? payload.maxSteps : undefined,
        maxRecoveries:
          typeof payload.maxRecoveries === "number"
            ? payload.maxRecoveries
            : undefined,
        keepLatestScreenshots:
          typeof payload.keepLatestScreenshots === "number"
            ? payload.keepLatestScreenshots
            : undefined,
        useGemmaDomCompression: payload.useGemmaDomCompression === true,
        policyOptions:
          payload.policyOptions && typeof payload.policyOptions === "object"
            ? (payload.policyOptions as CloudBrowserPolicyOptions)
            : undefined,
        hasApproval: input.hasApproval,
        approvedActionId: input.approvedActionId,
        approvedParamsHash: input.approvedParamsHash,
        userHandoffNote:
          input.userHandoffNote ??
          (typeof payload.userHandoffNote === "string"
            ? payload.userHandoffNote
            : undefined),
        pendingUserSelection:
          input.pendingUserSelection ??
          (typeof payload.pendingUserSelection === "string"
            ? payload.pendingUserSelection
            : undefined),
        planner: input.planner,
        visionRunner: input.visionRunner,
        textReasoner: input.textReasoner,
        onStep: input.onComputerUseStep,
        onCheckpoint: input.onComputerUseCheckpoint,
        onScreenshotBudgetCheck: input.onScreenshotBudgetCheck,
        onScreenshotCaptured: input.onScreenshotCaptured,
        onBrowserActionExecuted: input.onBrowserActionExecuted,
      });

      if (loopRes.status === "waiting_for_approval" && loopRes.approvalRequired) {
        return {
          invoked: true,
          executed: false,
          channel: "CLOUD_BROWSER",
          capabilityId: cap.id,
          verifiedOutcome: "NOT_VERIFIED",
          verificationNotes: loopRes.approvalRequired.reason,
          requiresApproval: true,
          failureClassification: loopRes.failureClassification,
          approvalPayload: {
            id: loopRes.approvalRequired.approvalId,
            approvalId: loopRes.approvalRequired.approvalId,
            capabilityId: cap.id,
            action: `${loopRes.approvalRequired.actionType}:${loopRes.approvalRequired.targetDescription}`,
            executionChannel: "CLOUD_BROWSER",
            riskLevel: "high",
            riskTier: "high",
            summary:
              loopRes.approvalRequired.actionDetails?.summary ||
              loopRes.approvalRequired.reason,
            paramsHash: loopRes.approvalRequired.paramsHash,
            actionDetails: {
              browserSessionId: loopRes.browserSessionId,
              activeTabId: loopRes.activeTabId,
              url: loopRes.url,
              approvalId: loopRes.approvalRequired.approvalId,
              paramsHash: loopRes.approvalRequired.paramsHash,
              ...(loopRes.approvalRequired.actionDetails ?? {}),
            },
            requestedAt: loopRes.approvalRequired.requestedAt,
          },
          data: {
            browserSessionId: loopRes.browserSessionId,
            activeTabId: loopRes.activeTabId,
            url: loopRes.url,
            title: loopRes.title,
            screenshotId: loopRes.latestScreenshotId,
            stepsExecuted: loopRes.stepsExecuted,
            compactedState: loopRes.compactedState,
            modelUsage: loopRes.modelUsage,
          },
        };
      }

      if (loopRes.status === "waiting_for_user" && loopRes.handoffRequired) {
        return {
          invoked: true,
          executed: false,
          channel: "CLOUD_BROWSER",
          capabilityId: cap.id,
          verifiedOutcome: "NOT_VERIFIED",
          verificationNotes: loopRes.handoffRequired.message,
          requiresUserAction: true,
          failureClassification: "human_handoff",
          handoffPayload: {
            id: loopRes.handoffRequired.handoffId,
            instruction: loopRes.handoffRequired.message,
            actionLabel:
              loopRes.handoffRequired.reason === "ambiguity"
                ? "Select option & continue"
                : "Complete & resume",
            targetUrl: loopRes.url,
            safeUriType: "https",
            expectedPostcondition:
              loopRes.handoffRequired.reason === "ambiguity"
                ? "User chooses candidate match so Cloud Browser continues."
                : "User completes verification in Cloud Browser and resumes.",
            requiresScreenshotEvidence: false,
            requiresScreenshot: false,
            reason: loopRes.handoffRequired.reason,
            ...(loopRes.handoffRequired.candidates
              ? { candidates: loopRes.handoffRequired.candidates }
              : {}),
            requestedAt: loopRes.handoffRequired.requestedAt,
          },
          data: {
            browserSessionId: loopRes.browserSessionId,
            activeTabId: loopRes.activeTabId,
            url: loopRes.url,
            title: loopRes.title,
            screenshotId: loopRes.latestScreenshotId,
            stepsExecuted: loopRes.stepsExecuted,
            compactedState: loopRes.compactedState,
            modelUsage: loopRes.modelUsage,
          },
        };
      }

      return {
        invoked: true,
        executed: loopRes.ok,
        channel: "CLOUD_BROWSER",
        capabilityId: cap.id,
        verifiedOutcome: loopRes.verificationStatus,
        verificationNotes: loopRes.verifiedEvidence
          ? `${loopRes.summary} (${loopRes.verifiedEvidence})`
          : loopRes.summary,
        ...(loopRes.error ? { error: loopRes.error } : {}),
        ...(loopRes.failureClassification
          ? { failureClassification: loopRes.failureClassification }
          : {}),
        data: {
          browserSessionId: loopRes.browserSessionId,
          activeTabId: loopRes.activeTabId,
          url: loopRes.url,
          title: loopRes.title,
          screenshotId: loopRes.latestScreenshotId,
          stepsExecuted: loopRes.stepsExecuted,
          recoveriesAttempted: loopRes.recoveriesAttempted,
          compactedState: loopRes.compactedState,
          modelUsage: loopRes.modelUsage,
          steps: loopRes.steps,
          usedFixturePlanner: loopRes.usedFixturePlanner,
          usedFixtureVision: loopRes.usedFixtureVision,
        },
      };
    }

    const rawActions = Array.isArray(payload.actions)
      ? (payload.actions as BrowserActionRequest[])
      : null;
    const usePersistentCloudBrowser =
      !input.cloudBrowserRunner &&
      (Boolean(rawActions && rawActions.length > 0) ||
        Boolean(existingBrowserSessionId) ||
        payload.persistent === true ||
        cap.id === "cloud_browser.form_submit");

    const targetUrl = input.targetUrl?.trim();
    if (!usePersistentCloudBrowser) {
      if (!targetUrl) {
        return {
          invoked: false,
          executed: false,
          channel: "CLOUD_BROWSER",
          capabilityId: cap.id,
          verifiedOutcome: "NOT_VERIFIED",
          verificationNotes:
            "Cloud Browser requires an explicit public HTTPS target URL.",
          error: "Missing targetUrl for CLOUD_BROWSER capability.",
        };
      }
      const runner = input.cloudBrowserRunner ?? runRealCloudBrowserResearch;
      const browserRes = await runner({ url: targetUrl });
      const isFixture = Boolean(input.cloudBrowserRunner);
      return {
        invoked: true,
        executed: browserRes.ok,
        channel: "CLOUD_BROWSER",
        capabilityId: cap.id,
        verifiedOutcome: isFixture
          ? browserRes.ok
            ? "FIXTURE"
            : "NOT_VERIFIED"
          : browserRes.verificationStatus,
        verificationNotes: browserRes.ok
          ? `Cloud Browser inspected '${browserRes.url}' (HTTP ${browserRes.httpStatus ?? 200}, title: '${browserRes.title ?? ""}').`
          : browserRes.error || "Cloud Browser could not verify target page.",
        data: {
          url: browserRes.url,
          httpStatus: browserRes.httpStatus,
          title: browserRes.title,
          textExcerpt: browserRes.textExcerpt,
          linksCount: browserRes.linksCount,
        },
        ...(browserRes.ok ? {} : { error: browserRes.error }),
      };
    }

    // Persistent multi-step Cloud Browser workflow
    const browserManager = input.browserManager ?? defaultCloudBrowserManager;
    let browserSessionId = existingBrowserSessionId;
    let activeTabId: string | null = null;
    let lastUrl = targetUrl || "";
    let lastTitle = "";
    let lastScreenshotId: string | null = null;
    let browserActionCount = 0;
    const executedTraces: unknown[] = [];

    if (!browserSessionId) {
      const opened = await browserManager.openSession({
        userId: input.userId,
        projectId:
          typeof payload.projectId === "string" ? payload.projectId : "default",
        autonomyTaskId:
          typeof payload.autonomyTaskId === "string"
            ? payload.autonomyTaskId
            : undefined,
        url: targetUrl,
        viewportPreset:
          payload.viewportPreset === "mobile" ? "mobile" : "desktop",
      });
      browserSessionId = opened.session.id;
      activeTabId =
        opened.session.activeTabId ??
        opened.tabs.find((t) => t.active)?.id ??
        opened.tabs[0]?.id ??
        null;
      lastUrl = opened.observation.url;
      lastTitle = opened.observation.title;
      lastScreenshotId = opened.observation.screenshotId;
    }

    const actionsList: BrowserActionRequest[] =
      rawActions && rawActions.length > 0
        ? rawActions
        : targetUrl
          ? [{ action: "navigate", url: targetUrl }]
          : [{ action: "observe" }];

    for (const rawStepAction of actionsList) {
      const stepAction: BrowserActionRequest = {
        ...rawStepAction,
        ...(input.observationMode && !rawStepAction.observationMode
          ? { observationMode: input.observationMode }
          : {}),
        ...(input.hasApproval ? { bypassApprovalForTest: true } : {}),
      };
      const stepRes = await browserManager.executeAction(
        input.userId,
        browserSessionId,
        stepAction,
        {
          onScreenshotBudgetCheck: input.onScreenshotBudgetCheck,
          onScreenshotCaptured: input.onScreenshotCaptured,
        },
      );
      browserActionCount += 1;
      await input.onBrowserActionExecuted?.(stepRes);
      executedTraces.push(stepRes.trace);
      activeTabId = stepRes.tabId || activeTabId;
      lastUrl = stepRes.url;
      lastTitle = stepRes.tabTitle;
      lastScreenshotId =
        stepRes.observation?.screenshotId ?? lastScreenshotId;

      if (stepRes.status === "waiting_for_approval" && stepRes.approvalRequired) {
        return {
          invoked: true,
          executed: false,
          channel: "CLOUD_BROWSER",
          capabilityId: cap.id,
          verifiedOutcome: "NOT_VERIFIED",
          verificationNotes: stepRes.approvalRequired.reason,
          requiresApproval: true,
          failureClassification: stepRes.failureClassification,
          approvalPayload: {
            id: stepRes.approvalRequired.approvalId,
            approvalId: stepRes.approvalRequired.approvalId,
            capabilityId: cap.id,
            action: `${stepRes.actionType}:${stepRes.targetDescription}`,
            executionChannel: "CLOUD_BROWSER",
            riskLevel: "high",
            riskTier: "high",
            summary: stepRes.approvalRequired.reason,
            paramsHash: stepRes.approvalRequired.paramsHash,
            actionDetails: {
              browserSessionId,
              activeTabId,
              url: stepRes.url,
              approvalId: stepRes.approvalRequired.approvalId,
              paramsHash: stepRes.approvalRequired.paramsHash,
            },
            requestedAt: stepRes.approvalRequired.requestedAt,
          },
          data: {
            browserSessionId,
            activeTabId,
            browserActionCount,
            url: lastUrl,
            title: lastTitle,
            screenshotId: lastScreenshotId,
            traces: executedTraces,
          },
        };
      }

      if (stepRes.status === "waiting_for_user" && stepRes.handoffRequired) {
        return {
          invoked: true,
          executed: false,
          channel: "CLOUD_BROWSER",
          capabilityId: cap.id,
          verifiedOutcome: "NOT_VERIFIED",
          verificationNotes: stepRes.handoffRequired.message,
          requiresUserAction: true,
          failureClassification: stepRes.failureClassification,
          handoffPayload: {
            id: stepRes.handoffRequired.handoffId,
            instruction: stepRes.handoffRequired.message,
            actionLabel: "Open Cloud Browser & resolve",
            targetUrl: stepRes.url,
            safeUriType: "https",
            expectedPostcondition:
              "User completes authentication/CAPTCHA in Cloud Browser session and resumes.",
            requiresScreenshotEvidence: false,
            requiresScreenshot: false,
            reason: stepRes.handoffRequired.reason,
            requestedAt: stepRes.handoffRequired.requestedAt,
          },
          data: {
            browserSessionId,
            activeTabId,
            browserActionCount,
            url: lastUrl,
            title: lastTitle,
            screenshotId: lastScreenshotId,
            traces: executedTraces,
          },
        };
      }

      if (!stepRes.ok) {
        return {
          invoked: true,
          executed: false,
          channel: "CLOUD_BROWSER",
          capabilityId: cap.id,
          verifiedOutcome: stepRes.verification.status,
          verificationNotes: stepRes.error || stepRes.verification.reason,
          error: stepRes.error || stepRes.verification.reason,
          failureClassification: stepRes.failureClassification,
          data: {
            browserSessionId,
            activeTabId,
            browserActionCount,
            failureClassification: stepRes.failureClassification,
            url: lastUrl,
            title: lastTitle,
            screenshotId: lastScreenshotId,
            traces: executedTraces,
          },
        };
      }
    }

    return {
      invoked: true,
      executed: true,
      channel: "CLOUD_BROWSER",
      capabilityId: cap.id,
      verifiedOutcome: "REAL",
      verificationNotes: `Cloud Browser completed ${executedTraces.length} step(s) on '${lastUrl}' (title: '${lastTitle}').`,
      data: {
        browserSessionId,
        activeTabId,
        browserActionCount,
        url: lastUrl,
        title: lastTitle,
        screenshotId: lastScreenshotId,
        stepsExecuted: executedTraces.length,
        traces: executedTraces,
      },
    };
  }

  if (cap.executionChannel === "OFFICIAL_API" && integrationHandle) {
    const provider = integrationHandle.record.provider as OfficialIntegrationProvider;
    const token = integrationHandle.decryptToken();
    if (!token) {
      return {
        invoked: false,
        executed: false,
        channel: "OFFICIAL_API",
        capabilityId: cap.id,
        verifiedOutcome: "NOT_VERIFIED",
        verificationNotes: "Encrypted OAuth token is missing or unreadable.",
        error: "Missing OAuth secret.",
      };
    }
    const adapter = INTEGRATION_ADAPTERS[provider];
    const requestedPayloadAction =
      typeof input.actionPayload?.action === "string"
        ? input.actionPayload.action.trim()
        : undefined;
    const actionName =
      provider === "webhook_official"
        ? "dispatch"
        : cap.id.endsWith(".insights")
          ? "insights"
          : cap.id.endsWith(".publish")
            ? "publish"
            : provider === "google_workspace" && requestedPayloadAction
              ? requestedPayloadAction
              : "userinfo";
    const mergedPayload: Record<string, unknown> = {
      ...(input.actionPayload ?? {}),
      ...(input.targetUrl && !input.actionPayload?.targetUrl
        ? { targetUrl: input.targetUrl }
        : {}),
    };
    const apiResult = await adapter.executeAction({
      userId: input.userId,
      action: actionName,
      payload: mergedPayload,
      decryptedSecret: token,
      accountType: integrationHandle.record.accountType,
      scopes: integrationHandle.record.scopes,
      metadata: integrationHandle.record.metadata,
    });
    return {
      invoked: true,
      executed: apiResult.ok,
      channel: "OFFICIAL_API",
      capabilityId: cap.id,
      verifiedOutcome: apiResult.verificationStatus,
      verificationNotes: apiResult.summary,
      data: apiResult.data,
      ...(apiResult.error ? { error: apiResult.error } : {}),
    };
  }

  if (cap.executionChannel === "ANDROID_DEVICE_HOST") {
    const preferredDeviceId =
      typeof input.actionPayload?.deviceId === "string"
        ? input.actionPayload.deviceId.trim()
        : undefined;
    const selection = await resolveAndroidDeviceSelectionForUser(
      input.userId,
      preferredDeviceId,
    );
    if (!selection.hasOnlineDevice || !selection.selectedDevice) {
      if (selection.requiresSelection) {
        return {
          invoked: false,
          executed: false,
          channel: "ANDROID_DEVICE_HOST",
          capabilityId: cap.id,
          verifiedOutcome: "NOT_VERIFIED",
          verificationNotes: `Multiple Android devices (${selection.onlineDevices.length}) are online; user must select one.`,
          requiresUserAction: true,
          error: "Multiple Android devices connected. Select a target device first.",
          data: {
            devices: selection.onlineDevices.map((d) => ({
              id: d.id,
              model: d.model,
              serial: d.serial,
              transport: d.transport,
            })),
          },
        };
      }
      return {
        invoked: false,
        executed: false,
        channel: "ANDROID_DEVICE_HOST",
        capabilityId: cap.id,
        verifiedOutcome: "NOT_VERIFIED",
        verificationNotes:
          "No physical Android device or emulator is paired and online via Eren Android Device Host.",
        error: "No Android device connected via ANDROID_DEVICE_HOST.",
      };
    }

    const targetDevice = selection.selectedDevice;
    const obs = await observeAndroidDeviceForUser({
      userId: input.userId,
      deviceId: targetDevice.id,
      taskId: input.taskId,
    });

    const requestedAction =
      (input.actionPayload?.androidAction as AndroidActionRequest | undefined) ??
      (typeof input.actionPayload?.packageName === "string"
        ? {
            action: "app_launch" as const,
            packageName:
              resolveAndroidPackageName(input.actionPayload.packageName).packageName ??
              input.actionPayload.packageName,
          }
        : undefined);

    if (!requestedAction) {
      return {
        invoked: true,
        executed: true,
        channel: "ANDROID_DEVICE_HOST",
        capabilityId: cap.id,
        verifiedOutcome: obs.verificationStatus,
        verificationNotes: `Observed live Android screen on ${targetDevice.model} (${obs.foregroundPackage ?? "unknown"}, ${obs.elements.length} nodes).`,
        data: {
          deviceId: targetDevice.id,
          model: targetDevice.model,
          observationId: obs.observationId,
          foregroundPackage: obs.foregroundPackage,
          foregroundActivity: obs.foregroundActivity,
          elementCount: obs.elements.length,
        },
      };
    }

    const actRes = await executeAndroidDeviceAction({
      userId: input.userId,
      deviceId: targetDevice.id,
      request: {
        ...requestedAction,
        observationId: obs.observationId,
        taskId: input.taskId,
        ...(input.hasApproval && requestedAction.approvalId
          ? { approvalId: requestedAction.approvalId }
          : {}),
      },
    });

    if (actRes.requiresApproval) {
      return {
        invoked: true,
        executed: false,
        channel: "ANDROID_DEVICE_HOST",
        capabilityId: cap.id,
        verifiedOutcome: "NOT_VERIFIED",
        verificationNotes: actRes.error || "Android sensitive action awaits user approval.",
        requiresApproval: true,
        approvalPayload: {
          id: actRes.approvalId || `appr-${Date.now()}`,
          approvalId: actRes.approvalId,
          capabilityId: cap.id,
          action: actRes.action,
          executionChannel: "ANDROID_DEVICE_HOST",
          riskLevel: "high",
          riskTier: "high",
          summary: actRes.error || `Approve Android ${actRes.action}`,
          paramsHash: actRes.paramsHash,
          actionDetails: {
            deviceId: targetDevice.id,
            action: actRes.action,
            matchedElement: actRes.matchedElement,
          },
          requestedAt: new Date().toISOString(),
        },
      };
    }

    return {
      invoked: true,
      executed: actRes.ok,
      channel: "ANDROID_DEVICE_HOST",
      capabilityId: cap.id,
      verifiedOutcome: actRes.verificationStatus,
      verificationNotes: actRes.ok
        ? `Executed '${actRes.action}' on ${targetDevice.model}; verification=${actRes.verificationStatus}.`
        : actRes.error || `Android action '${actRes.action}' failed.`,
      ...(actRes.error ? { error: actRes.error } : {}),
      data: {
        deviceId: targetDevice.id,
        model: targetDevice.model,
        observationId: actRes.afterObservation?.observationId ?? obs.observationId,
        foregroundPackage: actRes.afterObservation?.foregroundPackage ?? obs.foregroundPackage,
        uiDiff: actRes.uiDiff,
      },
    };
  }

  if (cap.executionChannel === "ANDROID_WEB_BRIDGE") {
    const rawUri = input.targetUrl?.trim() || "https://www.instagram.com/";
    const validated = validateSafeAndroidHandoffUri(rawUri);
    if (!validated.ok || !validated.uri) {
      return {
        invoked: false,
        executed: false,
        channel: "ANDROID_WEB_BRIDGE",
        capabilityId: cap.id,
        verifiedOutcome: "REAL",
        verificationNotes: validated.reason || "Invalid handoff URI.",
        error: validated.reason,
      };
    }

    return {
      invoked: true,
      executed: false,
      channel: "ANDROID_WEB_BRIDGE",
      capabilityId: cap.id,
      verifiedOutcome: "NOT_VERIFIED",
      verificationNotes:
        "Prepared user-triggered Android Web Bridge link. Waiting for user to tap and report back.",
      requiresUserAction: true,
      handoffPayload: {
        id: `hnd-${Date.now()}`,
        instruction: `Tap to open '${validated.uri}', complete the step for "${input.goal.slice(0, 140)}", then return here to confirm or attach a screenshot.`,
        actionLabel:
          validated.kind === "android_intent"
            ? "Open supported Android app"
            : "Open target link",
        ...(validated.kind === "android_intent"
          ? { intentUri: validated.uri }
          : { targetUrl: validated.uri }),
        safeUriType:
          validated.safeType ??
          (validated.kind === "android_intent"
            ? "intent"
            : validated.kind === "mailto"
              ? "mailto"
              : "https"),
        expectedPostcondition:
          cap.expectedPostconditions[0] ||
          "User confirms completion or uploads verification screenshot.",
        requiresScreenshotEvidence: false,
        requiresScreenshot: false,
        reason:
          "Explicit user tap is required by Android Web Bridge browser sandbox.",
        requestedAt: new Date().toISOString(),
      },
    };
  }

  // HUMAN_HANDOFF
  let safeTargetUrl: string | undefined;
  let safeIntentUri: string | undefined;
  let safeUriType: "https" | "mailto" | "intent" | "none" = "none";
  if (input.targetUrl?.trim()) {
    const uriCheck = validateSafeAndroidHandoffUri(input.targetUrl.trim());
    if (uriCheck.ok && uriCheck.uri) {
      if (uriCheck.kind === "android_intent") {
        safeIntentUri = uriCheck.uri;
        safeUriType = "intent";
      } else {
        safeTargetUrl = uriCheck.uri;
        safeUriType = uriCheck.safeType ?? (uriCheck.kind === "mailto" ? "mailto" : "https");
      }
    }
  }

  return {
    invoked: true,
    executed: false,
    channel: "HUMAN_HANDOFF",
    capabilityId: cap.id,
    verifiedOutcome: "NOT_VERIFIED",
    verificationNotes:
      "Task transitioned to WAITING_FOR_USER for first-class Human Handoff.",
    requiresUserAction: true,
    handoffPayload: {
      id: `hnd-${Date.now()}`,
      instruction: `Perform this step on your device: ${input.goal.slice(0, 280)}. When done, share a screenshot or submit confirmation below.`,
      actionLabel: safeTargetUrl || safeIntentUri ? "Open link & continue" : "Confirm completed step",
      ...(safeTargetUrl ? { targetUrl: safeTargetUrl } : {}),
      ...(safeIntentUri ? { intentUri: safeIntentUri } : {}),
      safeUriType,
      expectedPostcondition:
        "User confirms outcome and/or provides a screenshot verified by visual context analysis.",
      requiresScreenshotEvidence: true,
      requiresScreenshot: true,
      reason:
        "Operation occurs inside a mobile app or protected workflow outside Cloud Browser / Official API authority.",
      requestedAt: new Date().toISOString(),
    },
  };
}
