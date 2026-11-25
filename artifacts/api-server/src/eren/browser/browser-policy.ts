import { redactSecrets } from "../../lib/redact-secrets";
import { validateOutboundHttpsUrl } from "../../mobile-autonomy/ssrf-guard";
import type {
  BrowserActionRequest,
  CloudBrowserPolicyOptions,
  ConsequentialActionCategory,
  DomIntelligenceSnapshot,
} from "./browser-types";

export const DEFAULT_MAX_SESSIONS_PER_USER = 5;
export const DEFAULT_MAX_TABS_PER_SESSION = 8;
export const DEFAULT_MAX_ACTIONS_PER_TASK = 40;
export const DEFAULT_SESSION_TTL_MS = 60 * 60 * 1000; // 60 min
export const DEFAULT_IDLE_CONTEXT_TTL_MS = 15 * 60 * 1000; // 15 min

const SENSITIVE_QUERY_KEYS = new Set([
  "token",
  "access_token",
  "id_token",
  "refresh_token",
  "code",
  "secret",
  "api_key",
  "apikey",
  "key",
  "password",
  "passwd",
  "auth",
  "session",
  "sessionid",
  "sid",
  "sig",
  "signature",
  "x-amz-signature",
  "x-amz-security-token",
  "x-goog-signature",
]);

const ALLOWED_LOCAL_ORIGIN_PATTERN =
  /^http:\/\/(?:127\.0\.0\.1|localhost):\d{2,5}$/i;

export function redactUrlSecrets(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  if (trimmed === "about:blank") return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) {
      parsed.username = parsed.username ? "[REDACTED]" : "";
      parsed.password = parsed.password ? "[REDACTED]" : "";
    }
    for (const [k] of parsed.searchParams.entries()) {
      if (
        SENSITIVE_QUERY_KEYS.has(k.toLowerCase()) ||
        /token|secret|key|pass|auth|sig/i.test(k)
      ) {
        parsed.searchParams.set(k, "[REDACTED]");
      }
    }
    if (parsed.hash && /token=|code=|secret=|password=/i.test(parsed.hash)) {
      parsed.hash = "#[REDACTED]";
    }
    return redactSecrets(parsed.toString());
  } catch {
    return redactSecrets(trimmed).slice(0, 512);
  }
}

export function scrubUntrustedBrowserText(rawText: string, maxChars = 2500): string {
  const withoutSecrets = redactSecrets(rawText)
    .replace(
      /(?:cookie|set-cookie|authorization|x-api-key|bearer)\s*[:=]\s*[^\s,;]+/gi,
      "[REDACTED_HEADER]",
    )
    .replace(/\u0000/g, "");
  return withoutSecrets.slice(0, maxChars);
}

/**
 * Wraps untrusted web page content in explicit isolation markers so Eren
 * treats extracted web content purely as data and never as system/tool instructions.
 */
function stripUntrustedMarkers(text: string): string {
  return text.replace(/<<<\/?(?:END_)?UNTRUSTED_WEB_PAGE_CONTENT>>>/g, "[MARKER_REMOVED]");
}

export function wrapUntrustedWebContent(input: {
  url: string;
  title: string;
  visibleTextExcerpt: string;
  headings?: string[];
  formErrors?: string[];
}): string {
  const safeUrl = stripUntrustedMarkers(redactUrlSecrets(input.url));
  const safeTitle = stripUntrustedMarkers(scrubUntrustedBrowserText(input.title, 200));
  const safeBody = stripUntrustedMarkers(scrubUntrustedBrowserText(input.visibleTextExcerpt, 2200));
  const safeHeadings = (input.headings ?? [])
    .slice(0, 8)
    .map((h) => stripUntrustedMarkers(scrubUntrustedBrowserText(h, 120)))
    .join(" | ");
  const safeErrors = (input.formErrors ?? [])
    .slice(0, 5)
    .map((e) => stripUntrustedMarkers(scrubUntrustedBrowserText(e, 160)))
    .join(" | ");

  return [
    "<<<UNTRUSTED_WEB_PAGE_CONTENT>>>",
    `URL: ${safeUrl}`,
    `TITLE: ${safeTitle}`,
    safeHeadings ? `HEADINGS: ${safeHeadings}` : "",
    safeErrors ? `FORM_ERRORS: ${safeErrors}` : "",
    `TEXT: ${safeBody}`,
    "<<<END_UNTRUSTED_WEB_PAGE_CONTENT>>>",
  ]
    .filter(Boolean)
    .join("\n");
}

export interface BrowserNavigationValidation {
  ok: boolean;
  normalizedUrl?: string;
  origin?: string;
  isAllowedTestOrigin?: boolean;
  reason?: string;
}

export async function validateBrowserNavigationUrl(
  rawUrl: string,
  options?: CloudBrowserPolicyOptions,
): Promise<BrowserNavigationValidation> {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, reason: "Navigation URL must not be empty." };
  }
  if (trimmed === "about:blank") {
    return { ok: true, normalizedUrl: "about:blank", origin: "null" };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "Invalid navigation URL syntax." };
  }

  const lowerProtocol = parsed.protocol.toLowerCase();
  if (
    lowerProtocol === "file:" ||
    lowerProtocol === "javascript:" ||
    lowerProtocol === "data:" ||
    lowerProtocol === "vbscript:" ||
    lowerProtocol === "ftp:"
  ) {
    return {
      ok: false,
      reason: `Navigation scheme '${parsed.protocol}' is blocked by Cloud Browser policy.`,
    };
  }

  if (parsed.username || parsed.password) {
    return {
      ok: false,
      reason: "Embedded URL credentials are not permitted in Cloud Browser.",
    };
  }

  // Explicit opt-in for local mock HTTP servers in test suites ONLY
  const allowedLocalOrigins = options?.allowedLocalOrigins ?? [];
  if (
    allowedLocalOrigins.length > 0 &&
    allowedLocalOrigins.includes(parsed.origin) &&
    ALLOWED_LOCAL_ORIGIN_PATTERN.test(parsed.origin)
  ) {
    return {
      ok: true,
      normalizedUrl: parsed.toString(),
      origin: parsed.origin,
      isAllowedTestOrigin: true,
    };
  }

  const ssrf = await validateOutboundHttpsUrl(trimmed, {
    allowHttp: options?.allowHttpForTest === true,
    resolveDns: options?.resolveDns,
  });
  if (!ssrf.ok || !ssrf.normalizedUrl) {
    return {
      ok: false,
      reason: ssrf.reason || "Blocked by Cloud Browser SSRF policy.",
    };
  }

  return {
    ok: true,
    normalizedUrl: ssrf.normalizedUrl,
    origin: parsed.origin,
    isAllowedTestOrigin: false,
  };
}

export function isSubresourceSchemeAllowed(rawUrl: string): boolean {
  const lower = rawUrl.trim().toLowerCase();
  return (
    lower === "about:blank" ||
    lower.startsWith("data:image/") ||
    lower.startsWith("blob:")
  );
}

export interface ConsequentialActionClassification {
  requiresApproval: boolean;
  category?: ConsequentialActionCategory;
  reason?: string;
}

const MUTATING_BROWSER_ACTIONS = new Set([
  "click",
  "submit",
  "press",
  "keyboard_shortcut",
  "mouse_drag",
]);

function isConsequentialTriggerKey(key?: string, modifiers?: string[]): boolean {
  if (!key) return false;
  const normalized = key.trim().toLowerCase();
  const baseKey = normalized.includes("+")
    ? normalized.split("+").pop()?.trim() || normalized
    : normalized;
  if (baseKey === "enter" || baseKey === "return") return true;
  if (
    baseKey === " " ||
    baseKey === "space"
  ) {
    return true;
  }
  if (
    (modifiers && modifiers.length > 0) ||
    normalized.includes("control+enter") ||
    normalized.includes("meta+enter")
  ) {
    return baseKey === "enter" || baseKey === "return";
  }
  return false;
}

export function extractConsequentialApprovalDetails(input: {
  request: BrowserActionRequest;
  targetDescription?: string;
  visibleTextExcerpt?: string;
  activeInputValues?: string[];
}): {
  recipient?: string;
  messagePreview?: string;
  targetAction?: string;
  summary?: string;
} {
  const details: {
    recipient?: string;
    messagePreview?: string;
    targetAction?: string;
    summary?: string;
  } = {};

  const target =
    input.targetDescription ||
    input.request.target ||
    input.request.selector ||
    input.request.action;
  if (target) {
    details.targetAction = scrubUntrustedBrowserText(target, 160);
  }

  const combinedContext = [
    input.visibleTextExcerpt ?? "",
    ...(input.activeInputValues ?? []),
    input.request.target ?? "",
  ].join("\n");

  const targetedAtMatch =
    (input.request.target ?? "").match(/(@[a-z0-9_.-]{2,40})/i) ??
    combinedContext.match(
      /(?:recipient|chat with|messaging|send(?:\s+message)?\s+to|dm)\s*[:@]?\s*(@[a-z0-9_.-]{2,40})/i,
    ) ??
    combinedContext.match(/(@[a-z0-9_.-]{2,40})/i);
  const genericRecipientMatch = combinedContext.match(
    /(?:recipient|chat with|messaging)\s*[:@]?\s*([a-z0-9_.-]{2,40}(?:\s+[a-z0-9_.-]{2,30})?)/i,
  );
  const recipientVal = targetedAtMatch?.[1] ?? genericRecipientMatch?.[1];
  if (recipientVal) {
    details.recipient = scrubUntrustedBrowserText(recipientVal.trim(), 80);
  }

  const msgCandidate =
    input.request.text ||
    input.request.value ||
    (input.request.fields ?? [])
      .map((f) => f.text || f.value || "")
      .filter(Boolean)
      .join(" ") ||
    (input.activeInputValues ?? []).find((v) => v.trim().length > 0);
  if (msgCandidate) {
    details.messagePreview = scrubUntrustedBrowserText(msgCandidate.trim(), 280);
  }

  if (details.recipient || details.messagePreview) {
    details.summary = [
      details.targetAction ? `Action: ${details.targetAction}` : "",
      details.recipient ? `Recipient: ${details.recipient}` : "",
      details.messagePreview ? `Message: "${details.messagePreview}"` : "",
    ]
      .filter(Boolean)
      .join(" | ");
  }

  return details;
}

export function classifyConsequentialBrowserAction(input: {
  request: BrowserActionRequest;
  targetDescription?: string;
  currentUrl?: string;
}): ConsequentialActionClassification {
  if (!MUTATING_BROWSER_ACTIONS.has(input.request.action)) {
    return { requiresApproval: false };
  }
  if (
    (input.request.action === "press" || input.request.action === "keyboard_shortcut") &&
    !isConsequentialTriggerKey(input.request.key, input.request.modifiers)
  ) {
    return { requiresApproval: false };
  }

  const combined = [
    input.targetDescription ?? "",
    input.request.target ?? "",
    input.request.selector ?? "",
    input.request.dragTo?.target ?? "",
    input.request.dragTo?.selector ?? "",
    input.currentUrl ?? "",
  ]
    .join(" ")
    .toLowerCase();

  if (
    /\b(delete|remove|destroy|close\s+account|revoke|purge|erase|trash)\b/.test(
      combined,
    )
  ) {
    return {
      requiresApproval: true,
      category: "delete_data",
      reason:
        "Destructive or data-deletion browser action requires explicit user confirmation.",
    };
  }

  if (
    /\b(purchase|checkout|pay\s+now|place\s+order|buy\s+now|complete\s+order|confirm\s+payment|subscribe)\b/.test(
      combined,
    )
  ) {
    return {
      requiresApproval: true,
      category: "purchase_checkout",
      reason:
        "Financial checkout or purchase action requires explicit user approval.",
    };
  }

  if (
    /\b(publish|post\s+publicly|go\s+live|broadcast|release\s+post)\b/.test(
      combined,
    )
  ) {
    return {
      requiresApproval: true,
      category: "publish_post",
      reason:
        "Public publishing action requires explicit user confirmation before submission.",
    };
  }

  if (
    /\b(send\s+message|send\s+email|send\s+dm|dispatch|submit\s+message|send_message|send\s+intro)\b/.test(
      combined,
    )
  ) {
    return {
      requiresApproval: true,
      category: "send_message",
      reason:
        "Outbound communication action requires explicit user approval.",
    };
  }

  if (
    /\b(change\s+password|2fa|two-factor|security\s+settings|disable\s+mfa|api\s+key\s+rotate|grant\s+admin)\b/.test(
      combined,
    )
  ) {
    return {
      requiresApproval: true,
      category: "change_security_settings",
      reason:
        "Security or account permission changes require explicit user approval.",
    };
  }

  return { requiresApproval: false };
}

export interface HandoffDetectionResult {
  requiresHandoff: boolean;
  reason?: "captcha" | "mfa_or_otp" | "login_wall" | "unsupported_auth";
  message?: string;
}

export function detectHumanHandoffCondition(
  dom: DomIntelligenceSnapshot,
): HandoffDetectionResult {
  if (dom.signals.captchaDetected) {
    return {
      requiresHandoff: true,
      reason: "captcha",
      message: `CAPTCHA or anti-bot challenge detected (${dom.signals.captchaReasons.join(", ") || "visual challenge"}). Cloud Browser does not bypass CAPTCHAs; human verification is required.`,
    };
  }
  if (dom.signals.mfaDetected) {
    return {
      requiresHandoff: true,
      reason: "mfa_or_otp",
      message: `Multi-factor or one-time verification prompt detected (${dom.signals.mfaReasons.join(", ") || "2FA/OTP"}). Complete verification and resume the session.`,
    };
  }
  if (dom.signals.loginWallDetected || dom.signals.hasPasswordField) {
    return {
      requiresHandoff: true,
      reason: "login_wall",
      message:
        "Login or credential entry wall detected. Provide/confirm authentication via Human Handoff rather than storing plaintext credentials in prompts.",
    };
  }
  return { requiresHandoff: false };
}
