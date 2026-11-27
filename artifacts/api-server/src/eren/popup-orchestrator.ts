import { randomUUID } from "node:crypto";
import { and, desc, eq, db, erenActionApprovalsTable } from "@workspace/db";
import { getKeyVaultStatus, listOwnerKeys } from "../keys";
import { getGitHubCredentialStatus } from "../lib/github-credentials";
import {
  redactSecrets,
  redactSecretsInObject,
} from "../lib/redact-secrets";
import { listUserIntegrations } from "../mobile-autonomy/official-integrations";
import {
  listUserAndroidDevices,
  listUserAndroidHosts,
  resolveAndroidDeviceSelectionForUser,
} from "./android";
import { defaultCloudBrowserManager } from "./browser";
import { discoverCapabilitiesForUser } from "./capabilities";
import { resolveChromiumExecutable } from "./eren-browser";
import type {
  ErenLiveStatusSnapshot,
  ErenLiveSubsystemStatus,
  ErenPopupField,
  ErenPopupRequest,
  ErenPopupResolution,
  ErenPopupSecurityClassification,
  ErenPopupType,
  ErenSessionState,
} from "./eren-types";
import type { ErenExecutionGateResult } from "./intent";
import { listUserMcpServers, listUserMcpTools } from "./mcp";
import { checkModelRuntimeReadiness } from "./model-router";

const SECRET_RESOLUTION_KEY_RE =
  /^(?:api[_-]?key|keys?|token|access[_-]?token|refresh[_-]?token|bearer[_-]?token|secret|password|passwd|credential|credentials|headers|private[_-]?key|client[_-]?secret|master[_-]?key|x-goog-api-key|authorization)$/i;

function stripSecretKeysDeep(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactSecrets(value);
  if (typeof value !== "object") return value;
  if (depth > 8) return "[TRUNCATED]";
  if (Array.isArray(value)) {
    return value.map((item) => stripSecretKeysDeep(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_RESOLUTION_KEY_RE.test(key)) {
      continue;
    }
    out[key] = stripSecretKeysDeep(entry, depth + 1);
  }
  return out;
}

export function popupDismissalKey(
  popup: Pick<ErenPopupRequest, "popupType" | "provider" | "serverId" | "capabilityId" | "relatedTool">,
): string {
  const scope =
    popup.provider ||
    popup.serverId ||
    popup.capabilityId ||
    popup.relatedTool ||
    "default";
  return `${popup.popupType}:${scope.toLowerCase()}`;
}

export function sanitizePopupResolution(
  raw: Partial<ErenPopupResolution> & { popupId: string; popupType: ErenPopupType },
  originalPopup?: ErenPopupRequest,
): ErenPopupResolution {
  const status: ErenPopupResolution["status"] =
    raw.status === "completed" || raw.status === "failed"
      ? raw.status
      : "cancelled";

  const cleanSummary = redactSecrets(
    typeof raw.summary === "string" && raw.summary.trim()
      ? raw.summary.trim()
      : status === "completed"
        ? `Verified and completed ${originalPopup?.title ?? raw.popupType}.`
        : status === "failed"
          ? `Verification failed for ${originalPopup?.title ?? raw.popupType}.`
          : `User cancelled ${originalPopup?.title ?? raw.popupType}.`,
  ).slice(0, 1000);

  const cleanUnavailableReason =
    typeof raw.unavailableReason === "string" && raw.unavailableReason.trim()
      ? redactSecrets(raw.unavailableReason.trim()).slice(0, 500)
      : status === "cancelled"
        ? `${originalPopup?.title ?? raw.popupType} was not completed, so the dependent capability remains unavailable.`
        : undefined;

  const cleanedResult =
    raw.result && typeof raw.result === "object" && !Array.isArray(raw.result)
      ? (redactSecretsInObject(stripSecretKeysDeep(raw.result)) as Record<string, unknown>)
      : undefined;

  return {
    popupId: raw.popupId,
    popupType: raw.popupType,
    status,
    verified: status === "completed" && raw.verified === true,
    summary: cleanSummary,
    ...(cleanUnavailableReason ? { unavailableReason: cleanUnavailableReason } : {}),
    ...(cleanedResult ? { result: cleanedResult } : {}),
    resolvedAt: new Date().toISOString(),
  };
}

export function buildPopupRequest(input: {
  popupId?: string;
  popupType: ErenPopupType;
  title?: string;
  explanation?: string;
  requiredFields?: ErenPopupField[];
  validationRules?: ErenPopupRequest["validationRules"];
  securityClassification?: ErenPopupSecurityClassification;
  relatedTool?: string;
  capabilityId?: string;
  provider?: string;
  serverId?: string;
  approvalId?: string;
  taskId?: string;
  paramsHash?: string;
  actionSummary?: string;
  riskTier?: "low" | "medium" | "high";
  diagnosticsContext?: Record<string, unknown>;
  originalTaskId?: string;
  toolCallId?: string;
  triggerSource?: ErenPopupRequest["triggerSource"];
  metadata?: Record<string, unknown>;
}): ErenPopupRequest {
  const popupId = input.popupId?.trim() || `popup_${randomUUID()}`;
  const requestedAt = new Date().toISOString();
  const provider = input.provider?.trim();

  const defaults = getPopupTemplateDefaults(input.popupType, {
    provider,
    title: input.title,
    explanation: input.explanation,
    actionSummary: input.actionSummary,
    riskTier: input.riskTier,
  });

  return {
    popupId,
    popupType: input.popupType,
    title: input.title?.trim() || defaults.title,
    explanation: input.explanation?.trim() || defaults.explanation,
    requiredFields:
      input.requiredFields && input.requiredFields.length > 0
        ? input.requiredFields
        : defaults.requiredFields,
    validationRules: input.validationRules ?? defaults.validationRules,
    securityClassification:
      input.securityClassification ?? defaults.securityClassification,
    ...(input.relatedTool ? { relatedTool: input.relatedTool } : {}),
    ...(input.capabilityId ? { capabilityId: input.capabilityId } : {}),
    ...(provider ? { provider } : {}),
    ...(input.serverId ? { serverId: input.serverId } : {}),
    ...(input.approvalId ? { approvalId: input.approvalId } : {}),
    ...(input.taskId ? { taskId: input.taskId } : {}),
    ...(input.paramsHash ? { paramsHash: input.paramsHash } : {}),
    ...(input.actionSummary ? { actionSummary: input.actionSummary } : {}),
    ...(input.riskTier ? { riskTier: input.riskTier } : {}),
    ...(input.diagnosticsContext ? { diagnosticsContext: redactSecretsInObject(input.diagnosticsContext) } : {}),
    ...(input.originalTaskId ? { originalTaskId: input.originalTaskId } : {}),
    ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
    ...(input.triggerSource ? { triggerSource: input.triggerSource } : {}),
    ...(input.metadata ? { metadata: redactSecretsInObject(input.metadata) } : {}),
    requestedAt,
  };
}

function getPopupTemplateDefaults(
  popupType: ErenPopupType,
  opts: {
    provider?: string;
    title?: string;
    explanation?: string;
    actionSummary?: string;
    riskTier?: "low" | "medium" | "high";
  },
): {
  title: string;
  explanation: string;
  requiredFields: ErenPopupField[];
  validationRules: ErenPopupRequest["validationRules"];
  securityClassification: ErenPopupSecurityClassification;
} {
  const providerLabel =
    opts.provider === "groq"
      ? "Groq"
      : opts.provider === "openai"
        ? "OpenAI"
        : opts.provider === "anthropic"
          ? "Anthropic"
          : opts.provider === "google_workspace"
            ? "Google Workspace"
            : opts.provider === "instagram_professional"
              ? "Instagram Professional"
              : opts.provider === "github"
                ? "GitHub"
                : "Gemini";

  switch (popupType) {
    case "api_key_config":
      return {
        title: `Configure ${providerLabel} API Key`,
        explanation:
          "Add and verify an API key in your encrypted Key Vault. Secrets are encrypted at rest and never written into chat history or logs.",
        securityClassification: "secret_credential",
        validationRules: {
          requireBackendVerification: true,
          confirmButtonLabel: "Save & Verify Key",
          cancelButtonLabel: "Cancel",
        },
        requiredFields: [
          {
            name: "provider",
            label: "Provider",
            type: "select",
            required: true,
            defaultValue: opts.provider || "gemini",
            options: [
              { value: "gemini", label: "Google Gemini" },
              { value: "groq", label: "Groq" },
              { value: "openai", label: "OpenAI" },
              { value: "anthropic", label: "Anthropic" },
            ],
          },
          {
            name: "label",
            label: "Key Label (Optional)",
            type: "text",
            required: false,
            placeholder: "e.g. Primary Gemini Key",
            validation: { maxLength: 80 },
          },
          {
            name: "apiKey",
            label: "API Key",
            type: "password",
            required: true,
            sensitive: true,
            placeholder: "Paste your API key (stored encrypted & masked)",
            validation: { minLength: 12, maxLength: 512 },
          },
        ],
      };

    case "ai_provider_connect":
      return {
        title: `Connect ${providerLabel} Provider`,
        explanation:
          "Connect your AI model provider credentials directly to Cosmic Agent's encrypted vault and verify live model access before continuing.",
        securityClassification: "secret_credential",
        validationRules: {
          requireBackendVerification: true,
          confirmButtonLabel: "Connect & Verify Provider",
          cancelButtonLabel: "Cancel",
        },
        requiredFields: [
          {
            name: "provider",
            label: "AI Model Provider",
            type: "select",
            required: true,
            defaultValue: opts.provider || "gemini",
            options: [
              { value: "gemini", label: "Google Gemini (Flash / Pro / Vision)" },
              { value: "groq", label: "Groq Inference" },
              { value: "openai", label: "OpenAI" },
              { value: "anthropic", label: "Anthropic Claude" },
            ],
          },
          {
            name: "apiKey",
            label: "Provider API Key",
            type: "password",
            required: true,
            sensitive: true,
            placeholder: "Enter provider API key",
            validation: { minLength: 12, maxLength: 512 },
          },
          {
            name: "label",
            label: "Connection Label",
            type: "text",
            required: false,
            placeholder: "Primary provider connection",
            validation: { maxLength: 80 },
          },
        ],
      };

    case "android_device_pairing":
      return {
        title: "Pair Android Device Host (ARTEMIS)",
        explanation:
          "Generate a pairing code for your local Eren Android Device Host and verify that your Android phone or emulator comes online.",
        securityClassification: "device_pairing",
        validationRules: {
          requireBackendVerification: true,
          confirmButtonLabel: "Verify Connected Device",
          cancelButtonLabel: "Cancel",
        },
        requiredFields: [
          {
            name: "hostNameHint",
            label: "Device / Workstation Name",
            type: "text",
            required: false,
            placeholder: "e.g. Pixel 8 USB Workstation",
            validation: { maxLength: 80 },
          },
        ],
      };

    case "cloud_browser_config":
      return {
        title: "Configure Cloud Browser Session",
        explanation:
          "Launch or configure an isolated server-side Cloud Browser session with your preferred viewport and starting URL.",
        securityClassification: "standard_input",
        validationRules: {
          requireBackendVerification: true,
          confirmButtonLabel: "Launch & Verify Browser",
          cancelButtonLabel: "Cancel",
        },
        requiredFields: [
          {
            name: "initialUrl",
            label: "Starting URL (Optional)",
            type: "url",
            required: false,
            placeholder: "https://example.com",
            validation: { mustBeHttpsOrUrl: true },
          },
          {
            name: "viewportPreset",
            label: "Viewport Preset",
            type: "select",
            required: true,
            defaultValue: "desktop",
            options: [
              { value: "desktop", label: "Desktop (1280×800)" },
              { value: "tablet", label: "Tablet (768×1024)" },
              { value: "mobile", label: "Mobile (390×844)" },
            ],
          },
        ],
      };

    case "mcp_server_config":
      return {
        title: "Configure MCP Server",
        explanation:
          "Connect a trusted Model Context Protocol server, store any required credentials securely, and run a live capability discovery check.",
        securityClassification: "secret_credential",
        validationRules: {
          requireBackendVerification: true,
          requireExplicitConsent: true,
          confirmButtonLabel: "Connect & Verify MCP Server",
          cancelButtonLabel: "Cancel",
        },
        requiredFields: [
          {
            name: "name",
            label: "Server Name",
            type: "text",
            required: true,
            placeholder: "e.g. GitHub MCP or Custom Server",
            validation: { minLength: 2, maxLength: 80 },
          },
          {
            name: "endpointUrl",
            label: "Server Endpoint URL (HTTPS)",
            type: "url",
            required: true,
            placeholder: "https://mcp.example.com/sse",
            validation: { mustBeHttpsOrUrl: true },
          },
          {
            name: "authMode",
            label: "Authentication Mode",
            type: "select",
            required: true,
            defaultValue: "none",
            options: [
              { value: "none", label: "No Auth" },
              { value: "bearer_token", label: "Bearer Token" },
              { value: "api_key", label: "API Key Header" },
            ],
          },
          {
            name: "secretToken",
            label: "Bearer Token / API Key (if required)",
            type: "password",
            required: false,
            sensitive: true,
            placeholder: "Stored encrypted in MCP Vault",
          },
          {
            name: "userConsented",
            label: "Allow Eren to discover and invoke consented tools on this server",
            type: "checkbox",
            required: true,
            defaultValue: true,
          },
        ],
      };

    case "oauth_authorization":
      return {
        title: `Authorize ${providerLabel} Integration`,
        explanation:
          "Connect and verify an external account integration with explicit scope approval before Eren executes actions on your behalf.",
        securityClassification: "oauth_token",
        validationRules: {
          requireBackendVerification: true,
          requireExplicitConsent: true,
          confirmButtonLabel: "Authorize & Verify",
          cancelButtonLabel: "Cancel",
        },
        requiredFields: [
          {
            name: "provider",
            label: "Integration Provider",
            type: "select",
            required: true,
            defaultValue: opts.provider || "google_workspace",
            options: [
              { value: "google_workspace", label: "Google Workspace (Gmail / Drive / Calendar)" },
              { value: "instagram_professional", label: "Instagram Professional" },
              { value: "webhook_official", label: "Official Webhook Integration" },
              { value: "github", label: "GitHub Personal Token" },
            ],
          },
          {
            name: "accountLabel",
            label: "Account Label",
            type: "text",
            required: true,
            placeholder: "e.g. work@example.com or @brand",
            validation: { minLength: 2, maxLength: 100 },
          },
          {
            name: "accessToken",
            label: "OAuth Access Token / Personal Token",
            type: "password",
            required: true,
            sensitive: true,
            placeholder: "Encrypted before storage; never saved to chat logs",
            validation: { minLength: 8 },
          },
        ],
      };

    case "tool_integration_setup":
      return {
        title: `Setup ${opts.provider ? `${opts.provider} ` : ""}Tool Integration`,
        explanation:
          "Provide the required endpoint or credential configuration so Eren can activate and verify this tool integration.",
        securityClassification: "secret_credential",
        validationRules: {
          requireBackendVerification: true,
          confirmButtonLabel: "Save & Verify Setup",
          cancelButtonLabel: "Cancel",
        },
        requiredFields: [
          {
            name: "integrationName",
            label: "Integration Name",
            type: "text",
            required: true,
            defaultValue: opts.provider || "",
            placeholder: "e.g. webhook_official",
            validation: { minLength: 2, maxLength: 80 },
          },
          {
            name: "endpointUrl",
            label: "Endpoint URL (Optional)",
            type: "url",
            required: false,
            placeholder: "https://api.example.com/webhook",
            validation: { mustBeHttpsOrUrl: true },
          },
          {
            name: "secret",
            label: "Integration Token / Secret",
            type: "password",
            required: false,
            sensitive: true,
            placeholder: "Encrypted integration secret",
          },
        ],
      };

    case "permission_approval":
      return {
        title: "Action Approval Required",
        explanation:
          opts.actionSummary ||
          "This action is sensitive or modifies external/protected state and requires your explicit approval before execution.",
        securityClassification: "approval_gate",
        validationRules: {
          requireBackendVerification: false,
          requireExplicitConsent: true,
          confirmButtonLabel: "Approve Action",
          cancelButtonLabel: "Deny Action",
        },
        requiredFields: [
          {
            name: "decisionNote",
            label: "Optional Note or Condition",
            type: "text",
            required: false,
            placeholder: "Optional approval note",
            validation: { maxLength: 240 },
          },
        ],
      };

    case "missing_parameters":
      return {
        title: "Provide Missing Task Details",
        explanation:
          "Eren needs one or more missing parameters to continue your request safely and accurately.",
        securityClassification: "standard_input",
        validationRules: {
          requireBackendVerification: false,
          confirmButtonLabel: "Continue Task",
          cancelButtonLabel: "Cancel",
        },
        requiredFields: [
          {
            name: "targetInput",
            label: "Required Parameter",
            type: "text",
            required: true,
            placeholder: "Enter the required detail",
            validation: { minLength: 1, maxLength: 500 },
          },
        ],
      };

    case "workflow_config":
      return {
        title: "Configure Autonomous Workflow",
        explanation:
          "Review and confirm workflow domain, safety gates, and execution preferences before Eren starts.",
        securityClassification: "standard_input",
        validationRules: {
          requireBackendVerification: false,
          confirmButtonLabel: "Apply Workflow Config",
          cancelButtonLabel: "Cancel",
        },
        requiredFields: [
          {
            name: "domain",
            label: "Workflow Domain",
            type: "select",
            required: true,
            defaultValue: "browser_automation",
            options: [
              { value: "research", label: "Research & Comparison" },
              { value: "browser_automation", label: "Browser Automation" },
              { value: "communications", label: "Communications & Triage" },
              { value: "content_publishing", label: "Content Preparation & Publishing" },
            ],
          },
          {
            name: "targetUrl",
            label: "Primary Target URL (Optional)",
            type: "url",
            required: false,
            placeholder: "https://...",
            validation: { mustBeHttpsOrUrl: true },
          },
          {
            name: "requireApprovalForExternalWrites",
            label: "Require explicit approval before external sends/publishes",
            type: "checkbox",
            required: false,
            defaultValue: true,
          },
        ],
      };

    case "connection_diagnostics":
      return {
        title: "Live Connection Diagnostics",
        explanation:
          "Inspect live backend health checks across AI providers, Android Device Host, Cloud Browser, MCP servers, and integrations.",
        securityClassification: "diagnostic",
        validationRules: {
          requireBackendVerification: true,
          confirmButtonLabel: "Run Health Diagnostics",
          cancelButtonLabel: "Close",
        },
        requiredFields: [
          {
            name: "subsystem",
            label: "Diagnostic Scope",
            type: "select",
            required: true,
            defaultValue: "all",
            options: [
              { value: "all", label: "All Subsystems" },
              { value: "ai_providers", label: "AI Providers & Key Vault" },
              { value: "android_device_host", label: "Android Device Host" },
              { value: "cloud_browser", label: "Cloud Browser" },
              { value: "mcp_servers", label: "MCP Servers" },
              { value: "external_integrations", label: "External Integrations" },
            ],
          },
        ],
      };

    case "error_resolution":
      return {
        title: "Resolve Execution Blocker",
        explanation:
          "An active credential, rate-limit, or subsystem error interrupted execution. Resolve or verify the recovery action to resume cleanly.",
        securityClassification: "diagnostic",
        validationRules: {
          requireBackendVerification: true,
          confirmButtonLabel: "Verify & Resume Task",
          cancelButtonLabel: "Cancel",
        },
        requiredFields: [
          {
            name: "recoveryAction",
            label: "Recovery Action",
            type: "select",
            required: true,
            defaultValue: "reverify",
            options: [
              { value: "reverify", label: "Re-run Live Health Check & Retry" },
              { value: "add_key", label: "Configure Backup AI Key" },
              { value: "diagnostics", label: "Inspect Full Connection Diagnostics" },
            ],
          },
        ],
      };

    case "feature_settings":
      return {
        title: "Eren Feature Settings",
        explanation:
          "Adjust active key rotation, routing, or runtime feature settings directly inside Eren.",
        securityClassification: "standard_input",
        validationRules: {
          requireBackendVerification: true,
          confirmButtonLabel: "Save Settings",
          cancelButtonLabel: "Cancel",
        },
        requiredFields: [
          {
            name: "fallbackMode",
            label: "Key Fallback Strategy",
            type: "select",
            required: true,
            defaultValue: "user_then_platform",
            options: [
              { value: "user_then_platform", label: "User Vault Keys First, then Platform Fallback" },
              { value: "user_only", label: "User Vault Keys Only" },
              { value: "platform_only", label: "Platform Default Keys" },
            ],
          },
          {
            name: "autoRotate",
            label: "Automatically rotate across healthy keys on rate limit",
            type: "checkbox",
            required: false,
            defaultValue: true,
          },
        ],
      };
  }
}

async function safeQuery<T>(promise: Promise<T>, fallback: T): Promise<T> {
  return promise.catch(() => fallback);
}

export async function getErenLiveStatusSnapshot(
  userId: string,
): Promise<ErenLiveStatusSnapshot> {
  const checkedAt = new Date().toISOString();

  const [
    vaultStatus,
    ownerKeys,
    modelReadiness,
    androidSelection,
    androidHosts,
    androidDevices,
  ] = await Promise.all([
    safeQuery(Promise.resolve().then(() => getKeyVaultStatus()), {
      enabled: false,
      reason: "Key vault status unavailable.",
      storage: "temporary" as const,
      devKey: false,
    }),
    safeQuery(listOwnerKeys(userId), []),
    safeQuery(checkModelRuntimeReadiness(userId), {
      available: false,
      hasCredentials: false,
      credentialSource: "none" as const,
      errorCode: "MISSING_MODEL_CREDENTIALS" as const,
      message: "Unable to verify model credentials.",
      tiers: {} as never,
    }),
    safeQuery(resolveAndroidDeviceSelectionForUser(userId), null),
    safeQuery(listUserAndroidHosts(userId), []),
    safeQuery(listUserAndroidDevices(userId), []),
  ]);

  const [
    browserSessions,
    mcpServers,
    mcpTools,
    integrations,
    githubStatus,
    pendingApprovals,
  ] = await Promise.all([
    safeQuery(defaultCloudBrowserManager.listSessions(userId), []),
    safeQuery(listUserMcpServers(userId), []),
    safeQuery(listUserMcpTools({ userId }), []),
    safeQuery(listUserIntegrations(userId), []),
    safeQuery(getGitHubCredentialStatus(userId), {
      connected: false,
      status: "unavailable" as const,
      lastValidatedAt: null,
    }),
    safeQuery(
      db
        .select({
          id: erenActionApprovalsTable.id,
          expiresAt: erenActionApprovalsTable.expiresAt,
        })
        .from(erenActionApprovalsTable)
        .where(
          and(
            eq(erenActionApprovalsTable.userId, userId),
            eq(erenActionApprovalsTable.status, "pending"),
          ),
        )
        .orderBy(desc(erenActionApprovalsTable.createdAt))
        .limit(25),
      [] as Array<{ id: string; expiresAt: Date | string | null }>,
    ),
  ]);

  // 1. AI Providers
  const byProvider = new Map<string, { activeCount: number; maskedLabels: string[] }>();
  let activeUserKeys = 0;
  let coolingOrInvalidKeys = 0;
  for (const k of ownerKeys) {
    const prov = k.provider || "gemini";
    const entry = byProvider.get(prov) ?? { activeCount: 0, maskedLabels: [] };
    if (k.status === "healthy" || k.status === "unchecked") {
      activeUserKeys += 1;
      entry.activeCount += 1;
      entry.maskedLabels.push(`${k.label || prov} (••••${k.last4 || "****"})`);
    } else {
      coolingOrInvalidKeys += 1;
    }
    byProvider.set(prov, entry);
  }
  const providersList = Array.from(byProvider.entries()).map(([provider, info]) => ({
    provider,
    activeCount: info.activeCount,
    maskedLabels: info.maskedLabels.slice(0, 5),
  }));

  // 2. Android Device Host
  const connectedHosts = androidHosts.filter(
    (h) => h.status === "connected" && !h.revokedAt,
  );
  const connectedHostIds = new Set(connectedHosts.map((h) => h.id));
  const onlineDevices = androidDevices.filter(
    (d) =>
      connectedHostIds.has(d.hostId) &&
      (d.connectionState === "online" || d.connectionState === "busy"),
  );
  const rawSelectedSerial = androidSelection?.selectedDevice?.serial ?? "";
  const maskedSelectedSerial =
    rawSelectedSerial.length > 4
      ? `••••${rawSelectedSerial.slice(-4)}`
      : rawSelectedSerial;
  const selectedDevice = androidSelection?.selectedDevice
    ? {
        id: androidSelection.selectedDevice.id,
        model: androidSelection.selectedDevice.model,
        serial: maskedSelectedSerial,
        backend: androidSelection.selectedDevice.activeBackend,
        connectionState: androidSelection.selectedDevice.connectionState,
      }
    : null;

  // 3. Cloud Browser
  let executableSource: string | null = null;
  let browserAvailable = false;
  let browserError: string | undefined;
  try {
    const resolved = resolveChromiumExecutable();
    executableSource = resolved?.source ?? null;
    browserAvailable = Boolean(resolved?.executablePath);
    if (!browserAvailable) {
      browserError = "Chromium binary not found on server.";
    }
  } catch (err) {
    browserAvailable = false;
    browserError = err instanceof Error ? err.message : "Cloud Browser probe failed.";
  }
  const activeBrowserSessions = browserSessions.filter(
    (s) => s.status !== "closed" && s.status !== "expired",
  ).length;

  // 4. MCP Servers
  const connectedMcp = mcpServers.filter(
    (s) => s.status === "connected" && s.healthStatus !== "unreachable" && !s.revokedAt,
  );
  const degradedMcp = mcpServers.filter(
    (s) => s.status === "error" || s.status === "degraded" || s.healthStatus === "unreachable" || s.healthStatus === "degraded",
  );
  const unconsentedTools = mcpTools.filter(
    (t) => t.enabled && t.requiresConsent && (!t.userApproved || t.approvedSchemaHash !== t.schemaHash),
  ).length;

  // 5. External Integrations
  const eligibleIntegrations = integrations.filter(
    (i) => i.status === "connected" && i.eligible,
  );

  // 6. Permissions & Approvals
  const nowMs = Date.now();
  const activePendingApprovals = (
    pendingApprovals as Array<{ id: string; expiresAt: Date | string | null }>
  ).filter((a) => !a.expiresAt || new Date(a.expiresAt).getTime() > nowMs);

  const subsystems: ErenLiveSubsystemStatus[] = [
    {
      id: "ai_providers",
      label: "AI Model Providers",
      status: modelReadiness.available
        ? "ready"
        : ownerKeys.length > 0
          ? "degraded"
          : "disconnected",
      summary: modelReadiness.available
        ? activeUserKeys > 0
          ? `${activeUserKeys} verified user key(s) active`
          : "Platform runtime active"
        : "No usable AI key configured",
      popupType: "api_key_config",
      details: {
        vaultEnabled: vaultStatus.enabled,
        credentialSource: modelReadiness.credentialSource,
        activeUserKeys,
        coolingOrInvalidKeys,
      },
    },
    {
      id: "android_device_host",
      label: "Android Device Host",
      status:
        onlineDevices.length > 0
          ? "ready"
          : connectedHosts.length > 0
            ? "degraded"
            : "disconnected",
      summary:
        onlineDevices.length > 0
          ? `${onlineDevices.length} online (${selectedDevice?.model || onlineDevices[0].model})`
          : connectedHosts.length > 0
            ? "Host connected; no online phone/emulator"
            : "No Android host paired",
      popupType: "android_device_pairing",
      details: {
        connectedHosts: connectedHosts.length,
        onlineDevices: onlineDevices.length,
      },
    },
    {
      id: "cloud_browser",
      label: "Cloud Browser",
      status: browserAvailable ? "ready" : "degraded",
      summary: browserAvailable
        ? `${activeBrowserSessions} active session(s)`
        : browserError || "Chromium unavailable",
      popupType: "cloud_browser_config",
      details: {
        available: browserAvailable,
        executableSource,
        activeSessions: activeBrowserSessions,
      },
    },
    {
      id: "mcp_servers",
      label: "MCP Servers",
      status:
        degradedMcp.length > 0
          ? "degraded"
          : connectedMcp.length > 0
            ? unconsentedTools > 0
              ? "attention_needed"
              : "ready"
            : "disconnected",
      summary:
        mcpServers.length === 0
          ? "No MCP servers configured"
          : `${connectedMcp.length}/${mcpServers.length} connected`,
      popupType: "mcp_server_config",
      details: {
        total: mcpServers.length,
        connected: connectedMcp.length,
        degraded: degradedMcp.length,
        unconsentedTools,
      },
    },
    {
      id: "external_integrations",
      label: "External Integrations",
      status:
        eligibleIntegrations.length > 0 || githubStatus.connected
          ? "ready"
          : "disconnected",
      summary:
        eligibleIntegrations.length > 0 || githubStatus.connected
          ? `${eligibleIntegrations.length + (githubStatus.connected ? 1 : 0)} connected`
          : "No external OAuth connected",
      popupType: "oauth_authorization",
      details: {
        githubConnected: githubStatus.connected,
        connectedIntegrations: eligibleIntegrations.map((i) => i.provider),
      },
    },
    {
      id: "permissions",
      label: "Permissions & Approvals",
      status: activePendingApprovals.length > 0 ? "attention_needed" : "ready",
      summary:
        activePendingApprovals.length > 0
          ? `${activePendingApprovals.length} pending approval(s)`
          : "No pending approvals",
      popupType: "permission_approval",
      details: {
        pendingApprovalsCount: activePendingApprovals.length,
      },
    },
  ];

  return redactSecretsInObject({
    checkedAt,
    subsystems,
    android: {
      connectedHosts: connectedHosts.length,
      onlineDevices: onlineDevices.length,
      selectedDevice,
    },
    cloudBrowser: {
      available: browserAvailable,
      executableSource,
      activeSessions: activeBrowserSessions,
      ...(browserError ? { error: browserError } : {}),
    },
    aiProviders: {
      vaultEnabled: vaultStatus.enabled,
      credentialSource: modelReadiness.credentialSource,
      activeUserKeys,
      coolingOrInvalidKeys,
      providers: providersList,
      ready: modelReadiness.available,
    },
    mcpServers: {
      total: mcpServers.length,
      connected: connectedMcp.length,
      degraded: degradedMcp.length,
      unconsentedTools,
      servers: mcpServers.map((s) => ({
        id: s.id,
        slug: s.slug,
        name: s.name,
        status: s.status,
        healthStatus: s.healthStatus,
      })),
    },
    externalIntegrations: {
      github: {
        connected: githubStatus.connected,
        status: githubStatus.status,
      },
      integrations: integrations.map((i) => ({
        provider: i.provider,
        status: i.status,
        eligible: i.eligible,
        accountLabel: i.accountLabel,
      })),
    },
    permissions: {
      pendingApprovalsCount: activePendingApprovals.length,
      pendingApprovalIds: activePendingApprovals.map((a) => a.id),
    },
  });
}

// Intent matchers strictly distinguish explicit configuration/execution requests from ordinary conversation or conceptual questions
const INFORMATIONAL_OR_QUESTION_RE =
  /^\s*(?:what\s+is|what\s+are|how\s+does|how\s+do|why\s+does|why\s+do|explain|tell\s+me\s+about|describe|define|can\s+you\s+explain)\b/i;

const EXPLICIT_API_KEY_REQUEST_RE =
  /\b(?:add|connect|configure|set\s*up|setup|update|save|enter|rotate|use|paste)\s+(?:my\s+|an?\s+|new\s+)?(?:gemini\s+|groq\s+|openai\s+|anthropic\s+)?api[\s_-]?keys?\b|\bapi[\s_-]?key\s+(?:popup|modal|settings|config)\b/i;

const EXPLICIT_GEMINI_OR_PROVIDER_REQUEST_RE =
  /\b(?:connect|configure|set\s*up|setup|link|enable|add)\s+(?:my\s+|to\s+)?(?:gemini|groq|openai|anthropic|ai\s+(?:model|provider))\b/i;

const EXPLICIT_ANDROID_PAIR_REQUEST_RE =
  /\b(?:pair|connect|link|set\s*up|setup|attach)\s+(?:my\s+|an?\s+)?(?:android\s+(?:phone|device|emulator|host)|phone|mobile\s+device)\b/i;

const EXPLICIT_MCP_CONNECT_REQUEST_RE =
  /\b(?:connect|add|configure|set\s*up|setup|register)\s+(?:an?\s+|my\s+)?mcp(?:\s+server)?\b/i;

const EXPLICIT_OAUTH_REQUEST_RE =
  /\b(?:connect|authorize|link|sign\s+in|authenticate|set\s*up|setup)\s+(?:my\s+|with\s+)?(?:oauth|google\s+workspace|gmail|google\s+drive|google\s+calendar|instagram\s+professional|github)\b/i;

const EXPLICIT_CLOUD_BROWSER_CONFIG_RE =
  /\b(?:configure|set\s*up|setup|launch|open)\s+(?:the\s+)?cloud\s+browser\b/i;

const EXPLICIT_DIAGNOSTICS_REQUEST_RE =
  /\b(?:run|check|open|show)\s+(?:connection\s+)?diagnostics\b|\bdiagnose\s+(?:connections?|android|mcp|browser|providers?|eren)\b/i;

const EXPLICIT_FEATURE_SETTINGS_RE =
  /\b(?:open|change|update|configure)\s+(?:eren\s+)?(?:feature\s+settings|key\s+rotation\s+settings|fallback\s+settings)\b/i;

const EXPLICIT_WORKFLOW_CONFIG_RE =
  /\b(?:configure|set\s*up|setup)\s+(?:an?\s+)?(?:autonomous\s+)?workflow\b/i;

const EXPLICIT_MCP_TASK_RE =
  /\bmcp\s+(?:server|tool|integration)\b|\busing\s+mcp\b|\bvia\s+mcp\b/i;

const EXPLICIT_OAUTH_TASK_RE =
  /\b(?:google\s+workspace|gmail|google\s+drive|google\s+calendar|instagram\s+professional|webhook)\b/i;

export async function evaluateContextualPopupForPrompt(input: {
  session: ErenSessionState;
  userId: string;
  executionGate: ErenExecutionGateResult;
  hasCustomModelClient?: boolean;
  enforceAiCredentialPreflight?: boolean;
}): Promise<{
  queue: ErenPopupRequest[];
  reasonNarrative?: string;
}> {
  const { session, userId, executionGate, hasCustomModelClient, enforceAiCredentialPreflight } = input;
  const prompt = session.task.trim();

  // Never open popups on greetings, ordinary chat, or conceptual questions
  if (!executionGate.executionAllowed || executionGate.category === "conversational" || executionGate.category === "informational") {
    return { queue: [] };
  }
  if (INFORMATIONAL_OR_QUESTION_RE.test(prompt) && !/\b(?:connect|pair|configure|add|save|authorize)\b/i.test(prompt)) {
    return { queue: [] };
  }

  const dismissed = new Set(session.dismissedPopupKeys ?? []);
  const liveStatus = await getErenLiveStatusSnapshot(userId);
  const queue: ErenPopupRequest[] = [];
  const reasons: string[] = [];
  const seenKeys = new Set<string>();

  const pushUnique = (req: ErenPopupRequest, isExplicitUserRequest: boolean) => {
    const key = popupDismissalKey(req);
    if (seenKeys.has(key)) return;
    // Never re-open a dismissed popup automatically unless user explicitly asked again
    if (!isExplicitUserRequest && dismissed.has(key)) {
      return;
    }
    seenKeys.add(key);
    queue.push(req);
  };

  // 1. Explicit configuration/setup requests from user
  if (EXPLICIT_API_KEY_REQUEST_RE.test(prompt)) {
    const prov = /\bgroq\b/i.test(prompt)
      ? "groq"
      : /\bopenai\b/i.test(prompt)
        ? "openai"
        : /\banthropic|claude\b/i.test(prompt)
          ? "anthropic"
          : "gemini";
    pushUnique(
      buildPopupRequest({
        popupType: "api_key_config",
        provider: prov,
        originalTaskId: session.id,
        triggerSource: "user_request",
      }),
      true,
    );
    reasons.push(`Opening secure ${prov.toUpperCase()} API key configuration.`);
  } else if (EXPLICIT_GEMINI_OR_PROVIDER_REQUEST_RE.test(prompt)) {
    const prov = /\bgroq\b/i.test(prompt)
      ? "groq"
      : /\bopenai\b/i.test(prompt)
        ? "openai"
        : /\banthropic|claude\b/i.test(prompt)
          ? "anthropic"
          : "gemini";
    pushUnique(
      buildPopupRequest({
        popupType: "ai_provider_connect",
        provider: prov,
        originalTaskId: session.id,
        triggerSource: "user_request",
      }),
      true,
    );
    reasons.push(`Opening ${prov} provider connection setup.`);
  }

  if (EXPLICIT_ANDROID_PAIR_REQUEST_RE.test(prompt)) {
    pushUnique(
      buildPopupRequest({
        popupType: "android_device_pairing",
        provider: "android_device_host",
        originalTaskId: session.id,
        triggerSource: "user_request",
      }),
      true,
    );
    reasons.push("Opening Android Device Host pairing.");
  }

  if (EXPLICIT_MCP_CONNECT_REQUEST_RE.test(prompt)) {
    pushUnique(
      buildPopupRequest({
        popupType: "mcp_server_config",
        provider: "mcp",
        originalTaskId: session.id,
        triggerSource: "user_request",
      }),
      true,
    );
    reasons.push("Opening MCP server configuration.");
  }

  if (EXPLICIT_OAUTH_REQUEST_RE.test(prompt)) {
    const prov = /\binstagram/i.test(prompt)
      ? "instagram_professional"
      : /\bgithub\b/i.test(prompt)
        ? "github"
        : /\bwebhook\b/i.test(prompt)
          ? "webhook_official"
          : "google_workspace";
    const alreadyConnected =
      prov === "github"
        ? liveStatus.externalIntegrations.github.connected
        : liveStatus.externalIntegrations.integrations.some(
            (i) => i.provider === prov && i.status === "connected" && i.eligible,
          );
    if (!alreadyConnected) {
      pushUnique(
        buildPopupRequest({
          popupType: "oauth_authorization",
          provider: prov,
          originalTaskId: session.id,
          triggerSource: "user_request",
        }),
        true,
      );
      reasons.push(`Opening authorization for ${prov}.`);
    }
  }

  if (EXPLICIT_CLOUD_BROWSER_CONFIG_RE.test(prompt)) {
    pushUnique(
      buildPopupRequest({
        popupType: "cloud_browser_config",
        provider: "cloud_browser",
        originalTaskId: session.id,
        triggerSource: "user_request",
      }),
      true,
    );
    reasons.push("Opening Cloud Browser configuration.");
  }

  if (EXPLICIT_DIAGNOSTICS_REQUEST_RE.test(prompt)) {
    pushUnique(
      buildPopupRequest({
        popupType: "connection_diagnostics",
        provider: "diagnostics",
        diagnosticsContext: {
          checkedAt: liveStatus.checkedAt,
          subsystems: liveStatus.subsystems,
        },
        originalTaskId: session.id,
        triggerSource: "user_request",
      }),
      true,
    );
    reasons.push("Opening live connection diagnostics.");
  }

  if (EXPLICIT_FEATURE_SETTINGS_RE.test(prompt)) {
    pushUnique(
      buildPopupRequest({
        popupType: "feature_settings",
        provider: "key_vault",
        originalTaskId: session.id,
        triggerSource: "user_request",
      }),
      true,
    );
    reasons.push("Opening Eren feature settings.");
  }

  if (EXPLICIT_WORKFLOW_CONFIG_RE.test(prompt)) {
    pushUnique(
      buildPopupRequest({
        popupType: "workflow_config",
        provider: "workflow",
        originalTaskId: session.id,
        triggerSource: "user_request",
      }),
      true,
    );
    reasons.push("Opening autonomous workflow configuration.");
  }

  // 2. Capability preflight checks for actionable execution requests
  // Skip automatic AI key popup when an explicit test/custom modelClient is injected unless enforceAiCredentialPreflight=true.
  const shouldCheckAiCredentials = !hasCustomModelClient || enforceAiCredentialPreflight === true;
  if (
    shouldCheckAiCredentials &&
    !liveStatus.aiProviders.ready &&
    !seenKeys.has("api_key_config:gemini") &&
    !seenKeys.has("ai_provider_connect:gemini")
  ) {
    pushUnique(
      buildPopupRequest({
        popupType: "api_key_config",
        provider: "gemini",
        title: "AI Model Key Required to Continue",
        explanation:
          "No active Gemini API key is configured for Eren yet. Add and verify your Gemini API key securely to continue your task automatically.",
        originalTaskId: session.id,
        triggerSource: "preflight",
      }),
      false,
    );
    reasons.push("AI model credentials are missing.");
  }

  // Android control task without an online paired device -> queue android_device_pairing
  if (
    executionGate.isExplicitAndroidDeviceRequest &&
    liveStatus.android.onlineDevices === 0
  ) {
    pushUnique(
      buildPopupRequest({
        popupType: "android_device_pairing",
        provider: "android_device_host",
        relatedTool: "get_connected_devices",
        capabilityId: "eren.get_connected_devices",
        explanation:
          "Your request targets an Android device, but no paired Android Device Host is currently online. Pair your device host to continue automatically.",
        originalTaskId: session.id,
        triggerSource: "preflight",
      }),
      false,
    );
    reasons.push("No paired Android device is currently online.");
  }

  // Explicit MCP task when 0 connected MCP servers exist
  if (EXPLICIT_MCP_TASK_RE.test(prompt) && liveStatus.mcpServers.connected === 0) {
    pushUnique(
      buildPopupRequest({
        popupType: "mcp_server_config",
        provider: "mcp",
        relatedTool: "execute_mcp_tool",
        explanation:
          "This task requires an active MCP server connection, and no healthy MCP server is currently connected.",
        originalTaskId: session.id,
        triggerSource: "preflight",
      }),
      false,
    );
    reasons.push("No connected MCP server is available.");
  }

  // Explicit official OAuth integration task when required integration isn't connected
  if (EXPLICIT_OAUTH_TASK_RE.test(prompt) && !executionGate.isExplicitAndroidDeviceRequest) {
    const oauthProvider = /\binstagram/i.test(prompt)
      ? "instagram_professional"
      : /\bwebhook\b/i.test(prompt)
        ? "webhook_official"
        : "google_workspace";
    const connected = liveStatus.externalIntegrations.integrations.some(
      (i) => i.provider === oauthProvider && i.status === "connected" && i.eligible,
    );
    if (!connected) {
      // Confirm against capability registry too
      const caps = await discoverCapabilitiesForUser({
        userId,
        query: oauthProvider,
        includeUnavailable: true,
      }).catch(() => null);
      const matchingCap = caps?.capabilities.find(
        (c) => c.executionChannel === "OFFICIAL_API" && c.authRequirement.provider === oauthProvider,
      );
      if (!matchingCap || matchingCap.availability === "requires_auth") {
        pushUnique(
          buildPopupRequest({
            popupType: "oauth_authorization",
            provider: oauthProvider,
            capabilityId: matchingCap?.id,
            explanation:
              matchingCap?.availabilityReason ||
              `Connect and verify '${oauthProvider}' authorization before Eren proceeds.`,
            originalTaskId: session.id,
            triggerSource: "preflight",
          }),
          false,
        );
        reasons.push(`Integration '${oauthProvider}' requires authorization.`);
      }
    }
  }

  return {
    queue,
    ...(reasons.length > 0 ? { reasonNarrative: reasons.join(" ") } : {}),
  };
}
