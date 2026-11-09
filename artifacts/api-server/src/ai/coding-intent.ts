export type CodingIntent = "creation" | "modification" | "informational";

const MODIFICATION_VERBS = /\b(add|edit|fix|change|update|remove|delete|rename|refactor|implement|modify|replace|improve|debug|configure|set\s+up|setup)\b/i;

export function isCodingRequest(task: string): boolean {
  const normalized = task.trim();
  if (!normalized) return false;
  if (isInformationalRequest(normalized)) return false;
  return isCreationRequest(normalized) || MODIFICATION_VERBS.test(normalized);
}

/**
 * Creation work is valid without existing source evidence. Keep this narrower
 * than isCodingRequest so "fix the payment module" does not become a
 * generation task merely because it mentions a module or file.
 */
export function isCreationRequest(task: string): boolean {
  const normalized = task.trim();
  if (!normalized) return false;
  if (/\b(fix|debug|repair|edit|update|change|modify|refactor|remove|delete|rename|replace|improve)\b/i.test(normalized)) return false;
  return /\b(create|build|make|generate|scaffold|bootstrap|start|set\s+up|setup)\b/i.test(normalized);
}

/**
 * Informational requests inspect evidence but must never enter proposal
 * preparation. Keep modification verbs authoritative so "explain and fix"
 * remains a modification task.
 */
export function isInformationalRequest(task: string): boolean {
  const normalized = task.trim();
  if (!normalized || isCreationRequest(normalized)) return false;
  if (MODIFICATION_VERBS.test(normalized) || /\b(repair|patch)\b/i.test(normalized)) return false;
  return /^(can|could|would|will|do|does|is|are|what|which|where|how|why|show|tell|explain|describe|inspect|understand|analy[sz]e|review|audit|read|see|list|find|locate)\b/i.test(normalized)
    || /\b(read[- ]only|repository|repo|source code|file(?:s|'s)? code|contents?|architecture|structure)\b/i.test(normalized);
}

export function classifyCodingIntent(task: string): CodingIntent {
  if (isCreationRequest(task)) return "creation";
  if (isInformationalRequest(task)) return "informational";
  return "modification";
}