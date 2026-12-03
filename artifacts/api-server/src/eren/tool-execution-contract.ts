import { createHash, randomUUID } from "node:crypto";
import { redactIndependentAgentText } from "../independent-agent/security";
import { redactSecrets, redactSecretsInObject } from "../lib/redact-secrets";

export type ErenToolExecutionState =
  | "SUCCESS"
  | "PARTIAL"
  | "FAILED"
  | "BLOCKED"
  | "TIMEOUT"
  | "CANCELLED"
  | "NOT_VERIFIED";

export type ErenToolErrorCategory =
  | "validation_failure"
  | "authentication_failure"
  | "permission_denied"
  | "not_configured"
  | "rate_limited"
  | "network_failure"
  | "provider_error"
  | "timeout"
  | "cancelled"
  | "lock_conflict"
  | "not_found"
  | "infrastructure_unavailable"
  | "quality_gate_failed"
  | "result_delivery_failure"
  | "execution_failure"
  | "internal_error";

export interface ErenToolExecutionTrace {
  executionId: string;
  toolCallId?: string;
  toolName: string;
  idempotencyKey: string;
  executionState: ErenToolExecutionState;
  ok: boolean;
  invoked: boolean;
  validated: boolean;
  authenticated: boolean;
  completed: boolean;
  resultValidated: boolean;
  deliveredToCaller: boolean;
  attemptCount: number;
  replayedFromCache?: boolean;
  errorCategory?: ErenToolErrorCategory;
  error?: string;
  durationMs: number;
  startedAt: string;
  completedAt: string;
}

export interface ErenRecordedToolOutcome {
  executionId: string;
  toolCallId: string;
  toolName: string;
  idempotencyKey: string;
  ok: boolean;
  executionState: ErenToolExecutionState;
  errorCategory?: ErenToolErrorCategory;
  result: Record<string, unknown>;
  completedAt: string;
}

export interface ToolContractClassification {
  ok: boolean;
  executionState: ErenToolExecutionState;
  errorCategory?: ErenToolErrorCategory;
  reason?: string;
}

export const IDEMPOTENT_READ_ONLY_EXTERNAL_TOOLS = new Set([
  "web_fetch",
  "web_search",
]);

export function createExecutionId(toolName: string): string {
  const cleanName = toolName.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32) || "tool";
  return `exec_${cleanName}_${randomUUID()}`;
}

export function isRetrySafeExternalReadTool(toolName: string): boolean {
  return IDEMPOTENT_READ_ONLY_EXTERNAL_TOOLS.has(toolName);
}

function stableSortValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => stableSortValue(item, seen));
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const entry = (value as Record<string, unknown>)[key];
    if (entry !== undefined) {
      out[key] = stableSortValue(entry, seen);
    }
  }
  return out;
}

export function buildToolIdempotencyKey(
  toolName: string,
  args: Record<string, unknown>,
): string {
  const canonical = JSON.stringify({
    toolName,
    args: stableSortValue(args),
  });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 24);
}

export function computeTransientRetryDelayMs(
  attempt: number,
  baseDelayMs = 40,
  maxDelayMs = 400,
  retryAfterMs?: number,
): number {
  const exp = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, attempt));
  const jitter = Math.floor(Math.random() * Math.max(10, Math.floor(exp * 0.25)));
  const computed = Math.min(maxDelayMs, exp + jitter);
  if (typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    const effectiveCap = Math.max(maxDelayMs, 2_000);
    return Math.min(effectiveCap, Math.max(computed, Math.floor(retryAfterMs)));
  }
  return computed;
}

export async function sleepWithAbort(
  delayMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    throw new DOMException("Tool retry sleep aborted.", "AbortError");
  }
  if (delayMs <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Tool retry sleep aborted.", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function isTransientRetryableExternalError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === "AbortError") {
    return false;
  }
  const msg = error instanceof Error ? error.message : String(error);
  const code =
    error && typeof error === "object" && typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : "";
  // Do NOT retry SSRF, validation, budget limit, or invalid URL blocks
  if (
    /SSRF|blocked private|non-public IP|non-https URL|Invalid URL|limit reached|requires a|embedded credentials/i.test(
      msg,
    )
  ) {
    return false;
  }
  if (
    code === "rate_limited" ||
    code === "temporary_failure" ||
    code === "incomplete_response" ||
    code === "timeout" ||
    code === "ECONNRESET" ||
    code === "ECONNREFUSED" ||
    code === "ETIMEDOUT" ||
    code === "EAI_AGAIN" ||
    code === "ENOTFOUND" ||
    code === "EPIPE" ||
    code === "UND_ERR_SOCKET"
  ) {
    return true;
  }
  return /\b(429|500|502|503|504)\b|timed out|timeout|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket hang up|fetch failed|temporarily unavailable/i.test(
    msg,
  );
}

export function redactTraceText(raw: string): string {
  return redactSecrets(redactIndependentAgentText(raw)).slice(0, 500);
}

export function classifyToolError(
  error: unknown,
  _toolName?: string,
): {
  executionState: ErenToolExecutionState;
  errorCategory: ErenToolErrorCategory;
  retryable: boolean;
  message: string;
} {
  if (error instanceof DOMException && error.name === "AbortError") {
    return {
      executionState: "CANCELLED",
      errorCategory: "cancelled",
      retryable: false,
      message: redactTraceText(error.message || "Tool execution cancelled."),
    };
  }

  const rawMessage = error instanceof Error ? error.message : String(error ?? "Unknown error");
  const safeMessage = redactTraceText(rawMessage);
  const code =
    error && typeof error === "object" && typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : "";
  const status =
    error && typeof error === "object" && typeof (error as { httpStatus?: unknown }).httpStatus === "number"
      ? (error as { httpStatus: number }).httpStatus
      : undefined;

  if (code === "unknown_tool" || /Unknown or disallowed tool/i.test(rawMessage)) {
    return {
      executionState: "BLOCKED",
      errorCategory: "validation_failure",
      retryable: false,
      message: safeMessage,
    };
  }

  if (code === "mcp_tool_consent_required") {
    return {
      executionState: "BLOCKED",
      errorCategory: "permission_denied",
      retryable: false,
      message: safeMessage,
    };
  }

  if (code === "mcp_server_unavailable") {
    return {
      executionState: "BLOCKED",
      errorCategory: "infrastructure_unavailable",
      retryable: false,
      message: safeMessage,
    };
  }

  if (code === "mcp_schema_validation_failed") {
    return {
      executionState: "FAILED",
      errorCategory: "validation_failure",
      retryable: false,
      message: safeMessage,
    };
  }

  if (code === "tool_not_found" || code === "server_not_found") {
    return {
      executionState: "FAILED",
      errorCategory: "not_found",
      retryable: false,
      message: safeMessage,
    };
  }

  if (code === "server_revoked" || code === "mcp_security_blocked") {
    return {
      executionState: "BLOCKED",
      errorCategory: "permission_denied",
      retryable: false,
      message: safeMessage,
    };
  }

  if (code === "not_configured" || /not configured/i.test(rawMessage)) {
    return {
      executionState: "BLOCKED",
      errorCategory: "not_configured",
      retryable: false,
      message: safeMessage,
    };
  }

  if (
    code === "rate_limited" ||
    code === "user_keys_exhausted" ||
    status === 429 ||
    /rate limit|quota exceeded|resource exhausted/i.test(rawMessage)
  ) {
    return {
      executionState: "BLOCKED",
      errorCategory: "rate_limited",
      retryable: true,
      message: safeMessage,
    };
  }

  if (
    code === "invalid_configuration" ||
    status === 401 ||
    /API_KEY_INVALID|INVALID_API_KEY|unauthorized|authentication failed|not connected|oauth/i.test(
      rawMessage,
    )
  ) {
    return {
      executionState: "BLOCKED",
      errorCategory: "authentication_failure",
      retryable: false,
      message: safeMessage,
    };
  }

  if (
    /Protected path|Unsafe workspace path|escaped its boundary|Path traversal|Workspace access denied|Workspace role|Wall 3|Disallowed check|SSRF protection|blocked private|non-public IP|non-https URL|deny list|executable extension|EXECUTION_MODE_FORBIDDEN|FILE_LOCK_CONFLICT|limit reached|capReached|concurrent_popup_not_allowed|popup_previously_dismissed/i.test(
      rawMessage,
    ) ||
    code === "FILE_LOCK_CONFLICT" ||
    code === "EXECUTION_MODE_FORBIDDEN"
  ) {
    return {
      executionState: "BLOCKED",
      errorCategory:
        code === "FILE_LOCK_CONFLICT" ? "lock_conflict" : "permission_denied",
      retryable: false,
      message: safeMessage,
    };
  }

  if (code === "timeout" || /timed out|timeout|deadline/i.test(rawMessage)) {
    return {
      executionState: "TIMEOUT",
      errorCategory: "timeout",
      retryable: true,
      message: safeMessage,
    };
  }

  if (code === "validation_failure" || /^Invalid |requires a|must be |cannot be empty/i.test(rawMessage)) {
    return {
      executionState: "FAILED",
      errorCategory: "validation_failure",
      retryable: false,
      message: safeMessage,
    };
  }

  if (code === "ENOENT" || /not found|does not exist/i.test(rawMessage)) {
    return {
      executionState: "FAILED",
      errorCategory: "not_found",
      retryable: false,
      message: safeMessage,
    };
  }

  if (
    isTransientRetryableExternalError(error) ||
    code === "provider_error" ||
    code === "temporary_failure" ||
    code === "incomplete_response"
  ) {
    return {
      executionState: "FAILED",
      errorCategory: code === "provider_error" ? "provider_error" : "network_failure",
      retryable: true,
      message: safeMessage,
    };
  }

  return {
    executionState: "FAILED",
    errorCategory: "execution_failure",
    retryable: false,
    message: safeMessage,
  };
}

export function classifyToolOutcomeContract(
  toolName: string,
  rawOutput: unknown,
): ToolContractClassification {
  if (!rawOutput || typeof rawOutput !== "object" || Array.isArray(rawOutput)) {
    return {
      ok: false,
      executionState: "FAILED",
      errorCategory: "execution_failure",
      reason: `Tool '${toolName}' returned a non-object result payload.`,
    };
  }

  const out = rawOutput as Record<string, unknown>;

  if (out.interrupted === true || out.aborted === true) {
    return {
      ok: false,
      executionState: "CANCELLED",
      errorCategory: "cancelled",
      reason: typeof out.error === "string" ? out.error : "Tool execution interrupted or cancelled.",
    };
  }

  if (out.timedOut === true || out.timed_out === true) {
    return {
      ok: false,
      executionState: "TIMEOUT",
      errorCategory: "timeout",
      reason: typeof out.error === "string" ? out.error : `Tool '${toolName}' timed out.`,
    };
  }

  // Browser preview verification tools must NEVER mark unavailable/skipped browser checks as SUCCESS
  if (
    toolName === "preview_check" ||
    toolName === "preview_screenshot" ||
    toolName === "preview_interact"
  ) {
    if (out.available === false || out.skipped === true) {
      return {
        ok: false,
        executionState: "NOT_VERIFIED",
        errorCategory: "infrastructure_unavailable",
        reason:
          typeof out.reason === "string"
            ? out.reason
            : typeof out.error === "string"
              ? out.error
              : `Tool '${toolName}' could not verify preview because browser infrastructure is unavailable.`,
      };
    }
    if (out.capReached === true) {
      return {
        ok: false,
        executionState: "BLOCKED",
        errorCategory: "permission_denied",
        reason: typeof out.error === "string" ? out.error : "Preview screenshot cap reached.",
      };
    }
  }

  if (toolName === "run_visual_qa") {
    if (out.capReached === true) {
      return {
        ok: false,
        executionState: "BLOCKED",
        errorCategory: "permission_denied",
        reason: typeof out.error === "string" ? out.error : "Visual QA iteration cap reached.",
      };
    }
    if (out.verification_status === "NOT_VERIFIED") {
      return {
        ok: false,
        executionState: "NOT_VERIFIED",
        errorCategory: "infrastructure_unavailable",
        reason: "Visual QA is NOT_VERIFIED.",
      };
    }
    if (out.ok === true) {
      return { ok: true, executionState: "SUCCESS" };
    }
    return {
      ok: false,
      executionState: "FAILED",
      errorCategory: "execution_failure",
      reason: typeof out.error === "string" ? out.error : "Visual QA failed.",
    };
  }

  if (toolName === "run_functional_qa") {
    if (out.capReached === true || out.verdict === "BLOCKED") {
      return {
        ok: false,
        executionState: "BLOCKED",
        errorCategory: "permission_denied",
        reason: typeof out.error === "string" ? out.error : "Functional QA is BLOCKED.",
      };
    }
    if (out.verdict === "NOT_VERIFIED" || out.verification_status === "NOT_VERIFIED") {
      return {
        ok: false,
        executionState: "NOT_VERIFIED",
        errorCategory: "infrastructure_unavailable",
        reason: "Functional QA is NOT_VERIFIED.",
      };
    }
    if (out.verdict === "FAIL" || out.status === "failed") {
      return {
        ok: false,
        executionState: "FAILED",
        errorCategory: "execution_failure",
        reason: typeof out.overall_summary === "string" ? out.overall_summary : "Functional QA failed.",
      };
    }
    if (out.ok === true && (out.status === "passed" || out.verdict === "PASS")) {
      return { ok: true, executionState: "SUCCESS" };
    }
  }

  if (toolName === "summon_titan") {
    const report =
      out.report && typeof out.report === "object"
        ? (out.report as { status?: unknown; summary?: unknown })
        : null;
    const status = typeof report?.status === "string" ? report.status : out.status;
    if (status === "completed" && out.ok === true) {
      return { ok: true, executionState: "SUCCESS" };
    }
    if (status === "partial") {
      return {
        ok: false,
        executionState: "PARTIAL",
        errorCategory: "execution_failure",
        reason: typeof report?.summary === "string" ? report.summary : "Titan delegation completed partially.",
      };
    }
    if (status === "blocked") {
      return {
        ok: false,
        executionState: "BLOCKED",
        errorCategory: "permission_denied",
        reason: typeof report?.summary === "string" ? report.summary : "Titan delegation was blocked.",
      };
    }
    if (status === "timed_out") {
      return {
        ok: false,
        executionState: "TIMEOUT",
        errorCategory: "timeout",
        reason: typeof out.error === "string" ? out.error : "Titan delegation timed out.",
      };
    }
    if (status === "cancelled") {
      return {
        ok: false,
        executionState: "CANCELLED",
        errorCategory: "cancelled",
        reason: typeof out.error === "string" ? out.error : "Titan delegation was cancelled.",
      };
    }
    return {
      ok: false,
      executionState: "FAILED",
      errorCategory: "execution_failure",
      reason: typeof out.error === "string" ? out.error : "Titan delegation failed.",
    };
  }

  if (toolName === "run_check") {
    if (out.qualityGateFailed === true) {
      return {
        ok: false,
        executionState: "FAILED",
        errorCategory: "quality_gate_failed",
        reason: typeof out.stderr === "string" && out.stderr ? out.stderr : "Test quality gate failed.",
      };
    }
    if (out.ok === true && (typeof out.exitCode !== "number" || out.exitCode === 0)) {
      return { ok: true, executionState: "SUCCESS" };
    }
    return {
      ok: false,
      executionState: "FAILED",
      errorCategory: "execution_failure",
      reason: typeof out.stderr === "string" && out.stderr ? out.stderr : "Project check failed.",
    };
  }

  if (toolName === "read_process_logs" && out.found === false) {
    return {
      ok: false,
      executionState: "FAILED",
      errorCategory: "not_found",
      reason: typeof out.error === "string" ? out.error : "Process not found.",
    };
  }

  if (toolName === "stop_process" && out.stopped === false) {
    return {
      ok: false,
      executionState: "FAILED",
      errorCategory: "not_found",
      reason: typeof out.error === "string" ? out.error : "Process is not running.",
    };
  }

  if (
    out.requiresApproval === true ||
    out.code === "FILE_LOCK_CONFLICT" ||
    out.code === "EXECUTION_MODE_FORBIDDEN" ||
    out.code === "concurrent_popup_not_allowed" ||
    out.code === "popup_previously_dismissed" ||
    out.capReached === true
  ) {
    return {
      ok: false,
      executionState: "BLOCKED",
      errorCategory:
        out.code === "FILE_LOCK_CONFLICT" ? "lock_conflict" : "permission_denied",
      reason: typeof out.error === "string" ? out.error : "Tool execution blocked by runtime guard.",
    };
  }

  if (out.partial === true) {
    return {
      ok: false,
      executionState: "PARTIAL",
      errorCategory: "execution_failure",
      reason: typeof out.error === "string" ? out.error : "Tool completed partially.",
    };
  }

  // Require explicit ok === true (never coerce missing `ok` to true)
  if (out.ok === true) {
    return { ok: true, executionState: "SUCCESS" };
  }

  const rawErr =
    typeof out.error === "string" && out.error.trim()
      ? out.error
      : typeof out.reason === "string" && out.reason.trim()
        ? out.reason
        : typeof out.message === "string" && out.message.trim()
          ? out.message
          : out.ok === false
            ? `Tool '${toolName}' returned ok=false.`
            : `Tool '${toolName}' omitted required ok=true contract flag.`;

  const errInfo = classifyToolError(
    Object.assign(new Error(rawErr), typeof out.code === "string" ? { code: out.code } : {}),
    toolName,
  );
  return {
    ok: false,
    executionState: errInfo.executionState,
    errorCategory: errInfo.errorCategory,
    reason: errInfo.message,
  };
}

export function recordToolExecutionTrace(
  session: { toolExecutionTraces?: ErenToolExecutionTrace[] },
  trace: ErenToolExecutionTrace,
): void {
  const safeTrace = redactSecretsInObject({
    ...trace,
    ...(trace.error ? { error: redactTraceText(trace.error) } : {}),
  });
  session.toolExecutionTraces = [
    ...(session.toolExecutionTraces ?? []),
    safeTrace,
  ].slice(-250);
}

export function markToolTracesDelivered(
  session: { toolExecutionTraces?: ErenToolExecutionTrace[] },
  executionIds: ReadonlyArray<string>,
): void {
  if (!session.toolExecutionTraces || executionIds.length === 0) return;
  const targetIds = new Set(executionIds);
  for (const trace of session.toolExecutionTraces) {
    if (targetIds.has(trace.executionId)) {
      trace.deliveredToCaller = true;
    }
  }
}
