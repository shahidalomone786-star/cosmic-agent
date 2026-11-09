const sensitiveAssignment =
  /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|credential|private[_-]?key)\b(\s*[:=]\s*["']?)([^\s"'`,;]{6,})/gi;
const recognizableTokens =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|gsk_[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{25,}|gh[pousr]_[A-Za-z0-9_]{20,})\b/g;
const privateKeyBlock =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;

export function redactIndependentAgentText(value: string): string {
  return value
    .replace(privateKeyBlock, "[REDACTED PRIVATE KEY]")
    .replace(recognizableTokens, "[REDACTED TOKEN]")
    .replace(sensitiveAssignment, "$1$2[REDACTED]");
}

export function redactIndependentAgentValue(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[TRUNCATED]";
  if (typeof value === "string") return redactIndependentAgentText(value).slice(0, 24_000);
  if (Array.isArray(value)) {
    return value.slice(0, 100).map((item) => redactIndependentAgentValue(item, depth + 1));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .slice(0, 100)
        .map(([key, item]) => [
          redactIndependentAgentText(key).slice(0, 128),
          redactIndependentAgentValue(item, depth + 1),
        ]),
    );
  }
  return value;
}
