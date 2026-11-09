export class ProposalError extends Error {
  constructor(
    readonly code:
      | "service_unavailable"
      | "malformed_model_response"
      | "insufficient_context"
      | "invalid_patch"
      | "file_not_found"
      | "protected_file"
      | "binary_file"
      | "too_large"
      | "rate_limited"
      | "permission_denied"
      | "service_unavailable",
    message: string,
  ) {
    super(message);
    this.name = "ProposalError";
  }
}