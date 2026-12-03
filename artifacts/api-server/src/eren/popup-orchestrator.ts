import { randomUUID } from "node:crypto";
import { and, desc, eq, db, erenActionApprovalsTable, erenPopupRequestsTable } from "@workspace/db";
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
  ErenQuestionPopupInput,
  ErenSessionState,
  ErenVisualDemoPopupInput,
} from "./eren-types";
import type { ErenExecutionGateResult } from "./intent";
import { listUserMcpServers, listUserMcpTools } from "./mcp";
import { checkModelRuntimeReadiness } from "./model-router";
import { computePopupSemanticSignature, PopupContractError } from "./popup-contracts";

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
  popup: Pick<
    ErenPopupRequest,
    | "popupType"
    | "title"
    | "questionPayload"
    | "visualDemoPayload"
    | "provider"
    | "serverId"
    | "capabilityId"
    | "relatedTool"
    | "paramsHash"
  >,
): string {
  if (popup.popupType === "question_popup" || popup.popupType === "visual_demo_popup") {
    return computePopupSemanticSignature({
      popupType: popup.popupType,
      title: popup.title,
      questionPayload: popup.questionPayload,
      visualDemoPayload: popup.visualDemoPayload,
    });
  }
  const scope =
    popup.provider ||
    popup.serverId ||
    popup.capabilityId ||
    popup.relatedTool ||
    "default";
  if (popup.popupType === "permission_approval" && popup.paramsHash) {
    return `${popup.popupType}:${scope.toLowerCase()}:${popup.paramsHash}`;
  }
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
  requestId?: string;
  popupId?: string;
  popupType: ErenPopupType;
  title?: string;
  explanation?: string;
  description?: string;
  requiredFields?: ErenPopupField[];
  questionPayload?: ErenQuestionPopupInput;
  visualDemoPayload?: ErenVisualDemoPopupInput;
  conversationId?: string;
  validationRules?: ErenPopupRequest["validationRules"];
  securityClassification?: ErenPopupSecurityClassification;
  relatedCapability?: string;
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
  expiresAt?: string;
  expiresInMs?: number;
}): ErenPopupRequest {
  const requestId = input.requestId?.trim() || input.popupId?.trim() || `popup_${randomUUID()}`;
  const popupId = input.popupId?.trim() || requestId;
  const requestedAt = new Date().toISOString();
  const expiresInMs =
    typeof input.expiresInMs === "number" && Number.isFinite(input.expiresInMs) && input.expiresInMs > 0
      ? input.expiresInMs
      : 10 * 60 * 1000;
  const expiresAt = input.expiresAt?.trim() || new Date(Date.now() + expiresInMs).toISOString();
  const provider = input.provider?.trim();

  const defaults = getPopupTemplateDefaults(input.popupType, {
    provider,
    title: input.title,
    explanation: input.explanation ?? input.description,
    actionSummary: input.actionSummary,
    riskTier: input.riskTier,
  });

  const hasExplicitExplanation = input.explanation !== undefined || input.description !== undefined;
  const resolvedExplanation =
    input.popupType === "question_popup" && hasExplicitExplanation
      ? (input.explanation?.trim() || input.description?.trim() || "")
      : (input.explanation?.trim() || input.description?.trim() || defaults.explanation);
  const resolvedCapability = input.relatedCapability?.trim() || input.capabilityId?.trim() || input.relatedTool?.trim();

  return {
    requestId,
    popupId,
    popupType: input.popupType,
    title: input.title?.trim() || defaults.title,
    description:
      input.popupType === "question_popup" && hasExplicitExplanation
        ? (input.description?.trim() ?? resolvedExplanation)
        : (input.description?.trim() || resolvedExplanation),
    explanation: resolvedExplanation,
    requiredFields:
      input.popupType === "question_popup" || input.popupType === "visual_demo_popup"
        ? input.requiredFields ?? []
        : input.requiredFields && input.requiredFields.length > 0
          ? input.requiredFields
          : defaults.requiredFields,
    ...(input.questionPayload ? { questionPayload: input.questionPayload } : {}),
    ...(input.visualDemoPayload ? { visualDemoPayload: input.visualDemoPayload } : {}),
    ...(input.conversationId ? { conversationId: input.conversationId } : {}),
    validationRules: input.validationRules ?? defaults.validationRules,
    securityClassification:
      input.securityClassification ?? defaults.securityClassification,
    ...(resolvedCapability ? { relatedCapability: resolvedCapability } : {}),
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
    expiresAt,
    lifecycleState: "REQUESTED",
    lifecycleTimestamps: {
      REQUESTED: requestedAt,
    },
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
      : opts.provider === "nvidia"
        ? "NVIDIA NIM"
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
              { value: "nvidia", label: "NVIDIA NIM" },
              { value: "openai", label: "OpenAI" },
              { value: "anthropic", label: "Anthropic Claude" },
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
              { value: "nvidia", label: "NVIDIA NIM" },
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

    case "question_popup":
      return {
        title: opts.title || "Select an Option",
        explanation: opts.explanation?.trim() ?? "",
        securityClassification: "standard_input",
        validationRules: {
          requireBackendVerification: true,
          confirmButtonLabel: "Submit Selection",
          cancelButtonLabel: "Cancel",
        },
        requiredFields: [],
      };

    case "visual_demo_popup":
      return {
        title: opts.title || "Choose Visual Preview",
        explanation:
          opts.explanation || "Inspect the verified visual previews below and select your preferred design.",
        securityClassification: "standard_input",
        validationRules: {
          requireBackendVerification: true,
          confirmButtonLabel: "Use Selected Design",
          cancelButtonLabel: "Cancel",
        },
        requiredFields: [],
      };
  }
}

export interface PersistedPopupRequestRecord {
  id: string;
  requestId: string;
  ownerId: string;
  sessionId: string;
  conversationId: string | null;
  toolCallId: string | null;
  toolName: string;
  popupType: ErenPopupType;
  status: "pending" | "submitted" | "skipped" | "cancelled" | "expired" | "failed";
  requestPayload: Record<string, unknown>;
  responsePayload: Record<string, unknown> | null;
  responseFingerprint: string | null;
  executionCount: number;
  expiresAt: string | null;
  resolvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

const popupLockQueues = new Map<string, Promise<void>>();

export async function runWithPopupRequestLock<T>(
  requestId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = popupLockQueues.get(requestId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  popupLockQueues.set(requestId, current);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (popupLockQueues.get(requestId) === current) {
      popupLockQueues.delete(requestId);
    }
  }
}

function mapDbPopupRow(row: typeof erenPopupRequestsTable.$inferSelect): PersistedPopupRequestRecord {
  return {
    id: row.id,
    requestId: row.requestId,
    ownerId: row.ownerId,
    sessionId: row.sessionId,
    conversationId: row.conversationId ?? null,
    toolCallId: row.toolCallId ?? null,
    toolName: row.toolName,
    popupType: row.popupType as ErenPopupType,
    status: row.status as PersistedPopupRequestRecord["status"],
    requestPayload:
      row.requestPayload && typeof row.requestPayload === "object"
        ? (row.requestPayload as Record<string, unknown>)
        : {},
    responsePayload:
      row.responsePayload && typeof row.responsePayload === "object"
        ? (row.responsePayload as Record<string, unknown>)
        : null,
    responseFingerprint: row.responseFingerprint ?? null,
    executionCount: typeof row.executionCount === "number" ? row.executionCount : 0,
    expiresAt: row.expiresAt ? new Date(row.expiresAt).toISOString() : null,
    resolvedAt: row.resolvedAt ? new Date(row.resolvedAt).toISOString() : null,
    createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : new Date().toISOString(),
    updatedAt: row.updatedAt ? new Date(row.updatedAt).toISOString() : new Date().toISOString(),
  };
}

export async function registerPopupRequestRecord(input: {
  requestId: string;
  ownerId: string;
  sessionId: string;
  conversationId?: string;
  toolCallId?: string;
  toolName: string;
  popupType: ErenPopupType;
  requestPayload: Record<string, unknown>;
  expiresAt?: string;
}): Promise<PersistedPopupRequestRecord> {
  const now = new Date();
  const expiresAtDate =
    input.expiresAt && Number.isFinite(Date.parse(input.expiresAt))
      ? new Date(input.expiresAt)
      : new Date(Date.now() + 10 * 60 * 1000);

  const [existing] = await db
    .select()
    .from(erenPopupRequestsTable)
    .where(eq(erenPopupRequestsTable.requestId, input.requestId))
    .limit(1);

  if (existing) {
    throw new PopupContractError(
      `Duplicate popup request_id '${input.requestId}' rejected. Each popup invocation requires a unique request_id.`,
      409,
      "duplicate_request_id",
    );
  }

  try {
    const [inserted] = await db
      .insert(erenPopupRequestsTable)
      .values({
        id: input.requestId,
        requestId: input.requestId,
        ownerId: input.ownerId,
        sessionId: input.sessionId,
        conversationId: input.conversationId ?? null,
        toolCallId: input.toolCallId ?? null,
        toolName: input.toolName,
        popupType: input.popupType,
        status: "pending",
        requestPayload: input.requestPayload,
        responsePayload: null,
        responseFingerprint: null,
        executionCount: 0,
        expiresAt: expiresAtDate,
        resolvedAt: null,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    return mapDbPopupRow(inserted);
  } catch (err: any) {
    if (err?.code === "23505") {
      throw new PopupContractError(
        `Duplicate popup request_id '${input.requestId}' rejected.`,
        409,
        "duplicate_request_id",
      );
    }
    throw err;
  }
}

export async function getPopupRequestRecord(
  requestId: string,
): Promise<PersistedPopupRequestRecord | null> {
  if (!requestId.trim()) return null;
  const [row] = await db
    .select()
    .from(erenPopupRequestsTable)
    .where(eq(erenPopupRequestsTable.requestId, requestId.trim()))
    .limit(1);
  return row ? mapDbPopupRow(row) : null;
}

export async function updatePopupRequestRecord(input: {
  requestId: string;
  status: PersistedPopupRequestRecord["status"];
  responsePayload?: Record<string, unknown> | null;
  responseFingerprint?: string | null;
  executionCount?: number;
  resolvedAt?: string | null;
}): Promise<PersistedPopupRequestRecord | null> {
  const now = new Date();
  const [updated] = await db
    .update(erenPopupRequestsTable)
    .set({
      status: input.status,
      ...(input.responsePayload !== undefined ? { responsePayload: input.responsePayload } : {}),
      ...(input.responseFingerprint !== undefined
        ? { responseFingerprint: input.responseFingerprint }
        : {}),
      ...(typeof input.executionCount === "number"
        ? { executionCount: input.executionCount }
        : {}),
      ...(input.resolvedAt !== undefined
        ? { resolvedAt: input.resolvedAt ? new Date(input.resolvedAt) : null }
        : {}),
      updatedAt: now,
    })
    .where(eq(erenPopupRequestsTable.requestId, input.requestId))
    .returning();
  return updated ? mapDbPopupRow(updated) : null;
}

export async function listSessionPopupRequests(
  ownerId: string,
  sessionId: string,
): Promise<PersistedPopupRequestRecord[]> {
  const rows = await db
    .select()
    .from(erenPopupRequestsTable)
    .where(
      and(
        eq(erenPopupRequestsTable.ownerId, ownerId),
        eq(erenPopupRequestsTable.sessionId, sessionId),
      ),
    )
    .orderBy(desc(erenPopupRequestsTable.createdAt))
    .limit(50);
  return rows.map(mapDbPopupRow);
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

// Software-building / engineering task detector: mentioning OAuth, Webhook, MCP, Gmail, API keys, etc.
// inside an application-building prompt must NOT open Cosmic configuration popups unless user explicitly commands it.
const SOFTWARE_ENGINEERING_BUILD_RE =
  /\b(?:build|create|implement|develop|design|scaffold|code|write|generate|make|refactor|fix|debug|test|simulate|inspect|audit|build\s+out)\b[^\n.!?]{0,160}\b(?:app|application|website|web\s*app|site|page|dashboard|portal|tool|service|server|backend|frontend|api|endpoint|route|webhook(?:\s+(?:receiver|endpoint|inspector|server|handler|simulator|app|application))?|oauth(?:\s+(?:flow|server|client|app|application|handler|endpoint|provider|system|login))?|mcp(?:\s+(?:server|client|inspector|app|application|library|sdk))?|sse|inspector|handler|client|component|widget|module|library|sdk|script|project|flow|system|database|auth(?:entication)?|shortener)\b/i;

const EXPLICIT_POPUP_OR_ACCOUNT_CONNECT_COMMAND_RE =
  /(?:\b(?:open|show|trigger|launch|display)\b[^\n.!?]{0,60}\b(?:pop[\s_-]?up|popup|modal|settings\s+(?:pop[\s_-]?up|popup)|pairing\s+(?:pop[\s_-]?up|popup)|config(?:uration)?\s+(?:pop[\s_-]?up|popup))\b|\b(?:connect|link|authorize|sign\s+in\s+to|authenticate|pair|rotate)\s+(?:my|our)\b|\b(?:add|paste|save|enter|update|configure|set\s*up|setup)\s+my\s+(?:(?:(?:google\s+)?gemini|groq|nvidia(?:\s+nim)?|openai|anthropic(?:\s+claude)?|claude)\s+(?:api[\s_-]?)?key|api[\s_-]?key|google\s+workspace|gmail|google\s+drive|google\s+calendar|instagram(?:\s+professional)?|github|android(?:\s+(?:phone|device|emulator|host))?|mcp(?:\s+server)?)\b|\bui\s+me(?:in)?\b.*\bpop[\s_-]?up\b)/i;

const EXPLICIT_API_KEY_REQUEST_RE =
  /\b(?:add|connect|configure|set\s*up|setup|update|save|enter|rotate|use|paste)\s+(?:my\s+|an?\s+|new\s+)?(?:(?:(?:google\s+)?gemini|groq|nvidia(?:\s+nim)?|openai|anthropic(?:\s+claude)?|claude)\s+(?:api[\s_-]?)?key|api[\s_-]?keys?)\b|\bapi[\s_-]?key\s+(?:config(?:uration)?\s*)?(?:pop[\s_-]?up|popup|modal|settings|config(?:uration)?)\b|\b(?:open|show|launch|display)\b[^\n.!?]{0,50}\b(?:api[\s_-]?key|gemini\s+key|groq\s+key|nvidia\s+key|openai\s+key|anthropic\s+(?:claude\s+)?key|claude\s+key)\b[^\n.!?]{0,40}\b(?:pop[\s_-]?up|popup|modal|settings|config)\b/i;

const EXPLICIT_GEMINI_OR_PROVIDER_REQUEST_RE =
  /\b(?:connect|configure|set\s*up|setup|link|enable|add)\s+(?:my\s+)(?:(?:google\s+)?gemini|groq|nvidia(?:\s+nim)?|openai|anthropic(?:\s+claude)?|claude|ai\s+(?:model|provider))\b|\b(?:connect|link)\s+(?:to\s+)?(?:(?:google\s+)?gemini|groq|nvidia(?:\s+nim)?|openai|anthropic(?:\s+claude)?|claude|ai\s+(?:model|provider))\b/i;

const EXPLICIT_ANDROID_PAIR_REQUEST_RE =
  /\b(?:pair|pairing|link|attach)\b.*\b(?:android(?:\s+(?:phone|device|emulator|host))?|phone|mobile\s+device)\b|\b(?:connect|set\s*up|setup)\s+(?:my\s+|an?\s+)?(?:android\s+(?:phone|device|emulator|host)|android\s+device\s+host)\b|\b(?:android(?:\s+device)?\s+pairing|live\s+cockpit\s*(?:->|to)?\s*android)\b.*\b(?:pop[\s_-]?up|popup|modal|open|show|kholo|dikhao|do)?\b|\b(?:open|show|trigger|kholo|dikhao)\b.*\b(?:android(?:\s+device)?\s+pairing|pairing\s+(?:pop[\s_-]?up|popup|modal))\b/i;

const EXPLICIT_GENERIC_UI_POPUP_RE =
  /(?:\b(?:pop[\s_-]?up|modal)\b.*\b(?:do|de|dedo|de\s+do|dijiye|chahiye|kholo|khol\s+do|dikhao|open|show|trigger|launch|display|send|give|bhejo|ui\s+me(?:in)?)\b|\b(?:open|show|trigger|launch|display|kholo|dikhao|give|send|ui\s+me(?:in)?)\b.*\b(?:pop[\s_-]?up|modal)\b|^\s*(?:ui\s+me(?:in)?\s+)?(?:[\w\s]{0,30}\s+)?(?:pop[\s_-]?up|modal)\s*(?:do|de\s+do|de|dedo|kholo|dikhao|bhejo|please)?[!.?\s]*$)/i;

export interface InferredPopupHint {
  popupType: ErenPopupType;
  provider?: string;
  capabilityId?: string;
  relatedTool?: string;
  reason: string;
}

function inferPopupHintFromText(text: string): InferredPopupHint | null {
  const clean = text.trim();
  if (!clean) return null;

  if (
    /\b(?:android\s+(?:device|phone|host|pairing|emulator)|device\s+pairing|live\s+cockpit|artemis|adb\s+(?:device|pairing|host)|pair\s+(?:my\s+)?(?:android|phone))\b/i.test(
      clean,
    )
  ) {
    return {
      popupType: "android_device_pairing",
      provider: "android_device_host",
      capabilityId: "eren.get_connected_devices",
      relatedTool: "get_connected_devices",
      reason: "Requesting Android Device Host pairing popup in the UI.",
    };
  }
  if (
    /\b(?:api[\s_-]?key|gemini\s+key|groq\s+key|nvidia\s+key|openai\s+key|anthropic\s+key|claude\s+key|key\s+vault)\b/i.test(
      clean,
    )
  ) {
    const provider = /\bgroq\b/i.test(clean)
      ? "groq"
      : /\bnvidia|\bnim\b/i.test(clean)
        ? "nvidia"
        : /\bopenai\b/i.test(clean)
          ? "openai"
          : /\banthropic|claude\b/i.test(clean)
            ? "anthropic"
            : "gemini";
    return {
      popupType: "api_key_config",
      provider,
      reason: `Requesting secure ${provider.toUpperCase()} API key configuration popup in the UI.`,
    };
  }
  if (/\bmcp(?:\s+server|\s+config|\s+tool)?\b/i.test(clean)) {
    return {
      popupType: "mcp_server_config",
      provider: "mcp",
      relatedTool: "execute_mcp_tool",
      reason: "Requesting MCP server configuration popup in the UI.",
    };
  }
  if (
    /\b(?:oauth|google\s+workspace|gmail|google\s+drive|google\s+calendar|instagram\s+professional)\b/i.test(
      clean,
    )
  ) {
    const provider = /\binstagram/i.test(clean)
      ? "instagram_professional"
      : "google_workspace";
    return {
      popupType: "oauth_authorization",
      provider,
      reason: `Requesting ${provider} authorization popup in the UI.`,
    };
  }
  if (/\bcloud\s+browser\b/i.test(clean)) {
    return {
      popupType: "cloud_browser_config",
      provider: "cloud_browser",
      relatedTool: "cloud_browser",
      reason: "Requesting Cloud Browser configuration popup in the UI.",
    };
  }
  if (/\b(?:diagnostics?|health\s+check)\b/i.test(clean)) {
    return {
      popupType: "connection_diagnostics",
      provider: "diagnostics",
      reason: "Requesting live connection diagnostics popup in the UI.",
    };
  }
  if (/\b(?:feature\s+settings|key\s+rotation|fallback\s+settings)\b/i.test(clean)) {
    return {
      popupType: "feature_settings",
      provider: "key_vault",
      reason: "Requesting Eren feature settings popup in the UI.",
    };
  }
  return null;
}

export function inferPopupTypeFromContext(input: {
  prompt: string;
  priorTurnsSummary?: string;
  resolvedPopups?: ErenPopupResolution[];
}): InferredPopupHint | null {
  const fromPrompt = inferPopupHintFromText(input.prompt);
  if (fromPrompt) return fromPrompt;

  if (input.priorTurnsSummary && input.priorTurnsSummary.trim()) {
    const turnSegments = input.priorTurnsSummary
      .split(/---\s*Turn\s+\d+\s*---/i)
      .map((seg) => seg.trim())
      .filter(Boolean);
    for (let i = turnSegments.length - 1; i >= 0; i -= 1) {
      const match = inferPopupHintFromText(turnSegments[i]);
      if (match) return match;
    }
    const wholePrior = inferPopupHintFromText(input.priorTurnsSummary);
    if (wholePrior) return wholePrior;
  }

  if (Array.isArray(input.resolvedPopups) && input.resolvedPopups.length > 0) {
    const latest = input.resolvedPopups[input.resolvedPopups.length - 1];
    if (latest?.popupType) {
      return {
        popupType: latest.popupType,
        reason: `Requesting ${latest.popupType} popup in the UI.`,
      };
    }
  }

  return null;
}

const EXPLICIT_MCP_CONNECT_REQUEST_RE =
  /\b(?:connect|add|configure|set\s*up|setup|register|open)\s+(?:an?\s+|my\s+)?mcp(?:\s+server)?\b/i;

const EXPLICIT_OAUTH_REQUEST_RE =
  /\b(?:connect|authorize|link|sign\s+in\s+to|authenticate)\s+(?:my\s+|with\s+)?(?:oauth|google\s+workspace|gmail|google\s+drive|google\s+calendar|instagram\s+professional|github)\b|\b(?:set\s*up|setup|configure|open)\s+(?:my\s+)?(?:google\s+workspace|gmail|google\s+drive|google\s+calendar|instagram\s+professional)\b(?:\s+(?:account|oauth|connection|integration|pop[\s_-]?up|popup))?|\b(?:open|show)\b[^\n.!?]{0,40}\boauth\b[^\n.!?]{0,30}\b(?:pop[\s_-]?up|popup)\b/i;

const EXPLICIT_CLOUD_BROWSER_CONFIG_RE =
  /\b(?:configure|set\s*up|setup|launch|open)\s+(?:the\s+)?cloud\s+browser\b/i;

const EXPLICIT_DIAGNOSTICS_REQUEST_RE =
  /\b(?:run|check|open|show)\s+(?:connection\s+)?diagnostics\b|\bdiagnose\s+(?:connections?|android|mcp|browser|providers?|eren)\b/i;

const EXPLICIT_FEATURE_SETTINGS_RE =
  /\b(?:open|change|update|configure)\s+(?:eren\s+)?(?:feature\s+settings|key\s+rotation\s+settings|fallback\s+settings)\b/i;

const EXPLICIT_WORKFLOW_CONFIG_RE =
  /\b(?:configure|set\s*up|setup)\s+(?:my\s+|the\s+)?(?:autonomous\s+)?workflow\s+(?:settings|config(?:uration)?|pop[\s_-]?up|popup)\b/i;

const EXPLICIT_MCP_TASK_RE =
  /\b(?:using|via|from|on|with)\s+(?:my\s+)?mcp(?:\s+(?:server|tool|integration))?\b|\b(?:call|run|execute|invoke|use)\s+(?:an?\s+|my\s+)?mcp\s+tool\b/i;

const EXPLICIT_OAUTH_TASK_RE =
  /\b(?:read|send|list|check|fetch|search|post|publish|reply|schedule|sync|access|check\s+my|open\s+my)\b[^\n.!?]{0,80}\b(?:my\s+)?(?:google\s+workspace|gmail|google\s+drive|google\s+calendar|instagram\s+professional)\b|\b(?:on|in|from|to)\s+my\s+(?:google\s+workspace|gmail|google\s+drive|google\s+calendar|instagram\s+professional)\b/i;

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

  const isPureEngineeringTask =
    SOFTWARE_ENGINEERING_BUILD_RE.test(prompt) &&
    !EXPLICIT_POPUP_OR_ACCOUNT_CONNECT_COMMAND_RE.test(prompt);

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

  // 1. Explicit configuration/setup requests from user (suppressed when prompt is purely describing software to build)
  if (!isPureEngineeringTask && EXPLICIT_API_KEY_REQUEST_RE.test(prompt)) {
    const prov = /\bgroq\b/i.test(prompt)
      ? "groq"
      : /\bnvidia|\bnim\b/i.test(prompt)
        ? "nvidia"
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
    reasons.push(`Requesting secure ${prov.toUpperCase()} API key configuration popup in the UI.`);
  } else if (!isPureEngineeringTask && EXPLICIT_GEMINI_OR_PROVIDER_REQUEST_RE.test(prompt)) {
    const prov = /\bgroq\b/i.test(prompt)
      ? "groq"
      : /\bnvidia|\bnim\b/i.test(prompt)
        ? "nvidia"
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
    reasons.push(`Requesting ${prov} provider connection popup in the UI.`);
  }

  if (!isPureEngineeringTask && EXPLICIT_ANDROID_PAIR_REQUEST_RE.test(prompt)) {
    pushUnique(
      buildPopupRequest({
        popupType: "android_device_pairing",
        provider: "android_device_host",
        capabilityId: "eren.get_connected_devices",
        relatedTool: "get_connected_devices",
        originalTaskId: session.id,
        triggerSource: "user_request",
      }),
      true,
    );
    reasons.push("Requesting Android Device Host pairing popup in the UI.");
  }

  if (!isPureEngineeringTask && EXPLICIT_MCP_CONNECT_REQUEST_RE.test(prompt)) {
    pushUnique(
      buildPopupRequest({
        popupType: "mcp_server_config",
        provider: "mcp",
        originalTaskId: session.id,
        triggerSource: "user_request",
      }),
      true,
    );
    reasons.push("Requesting MCP server configuration popup in the UI.");
  }

  if (!isPureEngineeringTask && EXPLICIT_OAUTH_REQUEST_RE.test(prompt)) {
    const prov = /\binstagram/i.test(prompt)
      ? "instagram_professional"
      : /\bgithub\b/i.test(prompt)
        ? "github"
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
      reasons.push(`Requesting authorization popup for ${prov} in the UI.`);
    }
  }

  if (!isPureEngineeringTask && EXPLICIT_CLOUD_BROWSER_CONFIG_RE.test(prompt)) {
    pushUnique(
      buildPopupRequest({
        popupType: "cloud_browser_config",
        provider: "cloud_browser",
        originalTaskId: session.id,
        triggerSource: "user_request",
      }),
      true,
    );
    reasons.push("Requesting Cloud Browser configuration popup in the UI.");
  }

  if (!isPureEngineeringTask && EXPLICIT_DIAGNOSTICS_REQUEST_RE.test(prompt)) {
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
    reasons.push("Requesting live connection diagnostics popup in the UI.");
  }

  if (!isPureEngineeringTask && EXPLICIT_FEATURE_SETTINGS_RE.test(prompt)) {
    pushUnique(
      buildPopupRequest({
        popupType: "feature_settings",
        provider: "key_vault",
        originalTaskId: session.id,
        triggerSource: "user_request",
      }),
      true,
    );
    reasons.push("Requesting Eren feature settings popup in the UI.");
  }

  if (!isPureEngineeringTask && EXPLICIT_WORKFLOW_CONFIG_RE.test(prompt)) {
    pushUnique(
      buildPopupRequest({
        popupType: "workflow_config",
        provider: "workflow",
        originalTaskId: session.id,
        triggerSource: "user_request",
      }),
      true,
    );
    reasons.push("Requesting autonomous workflow configuration popup in the UI.");
  }

  // 1b. Explicit generic UI popup request (e.g. "Ui me pop-up do", "open popup") inferred from prompt or prior conversation turns
  if (!isPureEngineeringTask && queue.length === 0 && EXPLICIT_GENERIC_UI_POPUP_RE.test(prompt)) {
    const inferred = inferPopupTypeFromContext({
      prompt,
      priorTurnsSummary: session.priorTurnsSummary,
      resolvedPopups: session.resolvedPopups,
    });
    if (inferred) {
      pushUnique(
        buildPopupRequest({
          popupType: inferred.popupType,
          ...(inferred.provider ? { provider: inferred.provider } : {}),
          ...(inferred.capabilityId ? { capabilityId: inferred.capabilityId } : {}),
          ...(inferred.relatedTool ? { relatedTool: inferred.relatedTool } : {}),
          ...(inferred.popupType === "connection_diagnostics"
            ? {
                diagnosticsContext: {
                  checkedAt: liveStatus.checkedAt,
                  subsystems: liveStatus.subsystems,
                },
              }
            : {}),
          originalTaskId: session.id,
          triggerSource: "user_request",
        }),
        true,
      );
      reasons.push(inferred.reason);
    }
  }

  // 2. Capability preflight checks for actionable execution requests
  // Skip automatic AI key popup when an explicit test/custom modelClient is injected unless enforceAiCredentialPreflight=true.
  const shouldCheckAiCredentials = !hasCustomModelClient || enforceAiCredentialPreflight === true;
  if (
    shouldCheckAiCredentials &&
    !liveStatus.aiProviders.ready &&
    !queue.some((p) => p.popupType === "api_key_config" || p.popupType === "ai_provider_connect")
  ) {
    pushUnique(
      buildPopupRequest({
        popupType: "api_key_config",
        provider: "gemini",
        title: "AI Model Key Required to Continue",
        explanation:
          "No active AI provider API key (Gemini, Groq, NVIDIA NIM, OpenAI, or Anthropic Claude) is configured for Eren yet. Add and verify a provider API key securely to continue your task automatically.",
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

  // Explicit MCP task when 0 connected MCP servers exist (only when actually using MCP, not building code)
  if (!isPureEngineeringTask && EXPLICIT_MCP_TASK_RE.test(prompt) && liveStatus.mcpServers.connected === 0) {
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

  // Explicit official OAuth integration task when operating on user's real external account (not building code)
  if (
    !isPureEngineeringTask &&
    EXPLICIT_OAUTH_TASK_RE.test(prompt) &&
    !executionGate.isExplicitAndroidDeviceRequest
  ) {
    const oauthProvider = /\binstagram/i.test(prompt)
      ? "instagram_professional"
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
