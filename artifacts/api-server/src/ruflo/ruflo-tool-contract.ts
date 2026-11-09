import type {
  RufloRiskLevel,
  RufloToolPermission,
  RufloToolSource,
} from "./ruflo-tool-registry";

export const RUFLO_TOOL_ERROR_CATEGORIES = [
  "INVALID_INPUT",
  "PERMISSION_DENIED",
  "POLICY_BLOCKED",
  "NOT_FOUND",
  "TOOL_UNAVAILABLE",
  "AUTH_FAILURE",
  "RATE_LIMITED",
  "TIMEOUT",
  "CANCELLED",
  "RESOURCE_LIMIT",
  "DEPENDENCY_FAILURE",
  "EXECUTION_FAILED",
] as const;

export type RufloToolErrorCategory =
  (typeof RUFLO_TOOL_ERROR_CATEGORIES)[number];

export type RufloToolAuthorizationContext = {
  permissions: RufloToolPermission[];
  approved: boolean;
  decision: "not_checked" | "allowed" | "denied" | "approval_required";
};

export type RufloToolCancellationContext = {
  signal?: AbortSignal;
  deadlineAt?: number;
  parentExecutionId?: string;
};

export type RufloToolRequestContract = {
  tool: string;
  session: string;
  agent?: string;
  executionId: string;
  validatedInput: unknown;
  authorization: RufloToolAuthorizationContext;
  cancellation: RufloToolCancellationContext;
};

export type RufloToolResultContract = {
  success: boolean;
  tool: string;
  executionId: string;
  result?: unknown;
  error?: {
    category: RufloToolErrorCategory;
    message: string;
  };
  retryable: boolean;
  metadata: Record<string, unknown>;
};

export type RufloToolAuditMetadata = {
  source: RufloToolSource;
  riskLevel: RufloRiskLevel;
  implementationKind?: string;
  sourceRevision?: string;
  authorizationResult: RufloToolAuthorizationContext["decision"];
  retryCount: number;
  metadata?: Record<string, unknown>;
};

export class RufloToolExecutionError extends Error {
  readonly retryable: boolean;

  constructor(
    readonly category: RufloToolErrorCategory,
    message: string,
    options: { cause?: unknown; retryable?: boolean } = {},
  ) {
    super(
      message,
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = "RufloToolExecutionError";
    this.retryable = options.retryable === true;
  }
}

export function classifyRufloToolError(error: unknown): RufloToolErrorCategory {
  if (error instanceof RufloToolExecutionError) return error.category;
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code)
      : "";
  const name = error instanceof Error ? error.name : "";
  const message = error instanceof Error ? error.message : String(error);
  if (
    code === "schema_invalid" ||
    code === "invalid_definition" ||
    code === "invalid_input"
  )
    return "INVALID_INPUT";
  if (code === "permission_denied") return "PERMISSION_DENIED";
  if (code === "approval_required" || code === "policy_blocked")
    return "POLICY_BLOCKED";
  if (code === "tool_not_found") return "NOT_FOUND";
  if (code === "tool_disabled" || code === "tool_unavailable")
    return "TOOL_UNAVAILABLE";
  if (code === "resource_limit") return "RESOURCE_LIMIT";
  if (
    code === "execution_timeout" ||
    name === "TimeoutError" ||
    /timed out|timeout|deadline/i.test(message)
  )
    return "TIMEOUT";
  if (name === "AbortError" || /cancelled|canceled|aborted/i.test(message))
    return "CANCELLED";
  if (code === "rate_limited" || /rate limit|quota/i.test(message))
    return "RATE_LIMITED";
  if (/auth|credential|unauthorized|forbidden/i.test(message))
    return "AUTH_FAILURE";
  if (/dependency|unavailable|connect|network|github/i.test(message))
    return "DEPENDENCY_FAILURE";
  return "EXECUTION_FAILED";
}

export function isRufloToolErrorRetryable(error: unknown): boolean {
  if (error instanceof RufloToolExecutionError) return error.retryable;
  return (
    typeof error === "object" &&
    error !== null &&
    "retryable" in error &&
    (error as { retryable?: unknown }).retryable === true
  );
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
