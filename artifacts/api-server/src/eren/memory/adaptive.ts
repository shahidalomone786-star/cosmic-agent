import { detectPromptInjection, sanitizeRetrievedMemoryForPrompt } from "./security";
import { createMemoryItem, listMemoriesForUser, updateMemoryItem } from "./store";
import type { AdaptiveLearningSignal, ErenMemoryItem } from "./types";

function toSignalKind(
  item: ErenMemoryItem,
): AdaptiveLearningSignal["kind"] | null {
  if (item.memoryKind === "correction" || item.correctionCount > 0) {
    return "repeated_correction";
  }
  if (item.memoryKind === "convention") {
    return "project_convention";
  }
  if (item.memoryKind === "rejected_approach") {
    return "rejected_approach";
  }
  if (item.memoryKind === "successful_pattern") {
    return "successful_pattern";
  }
  if (item.category === "procedural") {
    return "recurring_workflow";
  }
  return null;
}

export async function getAdaptiveLearningSignals(input: {
  userId: string;
  projectId?: string;
  limit?: number;
}): Promise<AdaptiveLearningSignal[]> {
  const memories = await listMemoriesForUser({
    userId: input.userId,
    projectId: input.projectId,
    status: "active",
    limit: 120,
  });

  const signals: AdaptiveLearningSignal[] = [];
  for (const mem of memories) {
    // Only include user-scoped profile/procedural or current project memories (never another project)
    if (mem.memoryTable === "project" && input.projectId && mem.projectId !== input.projectId) {
      continue;
    }
    const kind = toSignalKind(mem);
    if (!kind) continue;

    // Never elevate injected directives into planning signals
    if (detectPromptInjection(`${mem.title}\n${mem.content}`).detected) {
      continue;
    }

    const cleanGuidance = sanitizeRetrievedMemoryForPrompt(mem.content).slice(0, 260);
    signals.push({
      id: `sig-${mem.id}`,
      kind,
      title: sanitizeRetrievedMemoryForPrompt(mem.title).slice(0, 140),
      guidance: cleanGuidance,
      confidence: mem.confidence,
      occurrences: Math.max(1, mem.correctionCount + Math.min(5, mem.usageCount) + 1),
      projectId: mem.projectId,
      sourceMemoryIds: [mem.id],
      updatedAt: mem.updatedAt,
    });
  }

  signals.sort((a, b) => {
    const scoreA = a.confidence * 100 + a.occurrences * 10;
    const scoreB = b.confidence * 100 + b.occurrences * 10;
    return scoreB - scoreA;
  });

  return signals.slice(0, input.limit ?? 16);
}

/**
 * Records a user correction, rejected approach, or verified successful workflow pattern.
 * Note: Untrusted web pages can never inject adaptive signals, and adaptive signals
 * strictly serve as advisory planning guidance (never altering permissions or approval gates).
 */
export async function recordCorrectionOrPatternSignal(input: {
  userId: string;
  projectId?: string;
  kind:
    | "correction"
    | "convention"
    | "rejected_approach"
    | "successful_pattern";
  title: string;
  content: string;
  replacesPatternQuery?: string;
  untrustedExternalSource?: boolean;
  sessionId?: string | null;
  workflowId?: string | null;
  allowEmbeddings?: boolean;
}): Promise<ErenMemoryItem> {
  if (input.untrustedExternalSource) {
    throw new Error(
      "Refused to record adaptive learning signal from an untrusted external source.",
    );
  }
  if (detectPromptInjection(`${input.title}\n${input.content}`).detected) {
    throw new Error(
      "Refused to record adaptive learning signal containing prompt-injection directives.",
    );
  }

  const projectId = input.projectId?.trim() || "default";
  if (input.kind === "correction" && input.replacesPatternQuery?.trim()) {
    const q = input.replacesPatternQuery.trim().toLowerCase();
    const existing = await listMemoriesForUser({
      userId: input.userId,
      projectId,
      status: "active",
      limit: 80,
    });
    for (const item of existing) {
      const text = `${item.title} ${item.content}`.toLowerCase();
      if (text.includes(q) && item.sourcePrecedence !== "explicit_user") {
        await updateMemoryItem({
          userId: input.userId,
          memoryId: item.id,
          status: "superseded",
          reason: `Overridden by explicit user correction: ${input.title}`,
        });
      }
    }
  }

  const created = await createMemoryItem({
    userId: input.userId,
    allowEmbeddings: input.allowEmbeddings,
    candidate: {
      scope: "project",
      projectId,
      category:
        input.kind === "successful_pattern" ? "procedural" : "project",
      memoryKind: input.kind,
      title: input.title,
      content: input.content,
      importance: input.kind === "correction" ? 90 : 75,
      confidence: input.kind === "correction" ? 0.96 : 0.85,
      sourcePrecedence:
        input.kind === "correction" ? "explicit_user" : "verified_workflow",
      sourceType: "adaptive_signal",
      sessionId: input.sessionId ?? null,
      workflowId: input.workflowId ?? null,
      excerpt: input.content.slice(0, 260),
      trustLevel:
        input.kind === "correction" ? "user" : "verified_system",
    },
  });

  if (input.kind === "correction") {
    return updateMemoryItem({
      userId: input.userId,
      memoryId: created.id,
      isUserEdit: true,
      reason: "User correction signal recorded with elevated priority",
    });
  }

  return created;
}

export async function buildAdaptivePlanningGuidance(input: {
  userId: string;
  projectId?: string;
  maxHints?: number;
}): Promise<string[]> {
  const signals = await getAdaptiveLearningSignals({
    userId: input.userId,
    projectId: input.projectId,
    limit: input.maxHints ?? 8,
  });

  return signals.map((sig) => {
    const tag =
      sig.kind === "repeated_correction"
        ? "User correction"
        : sig.kind === "rejected_approach"
          ? "Avoid rejected approach"
          : sig.kind === "project_convention"
            ? "Project convention"
            : sig.kind === "successful_pattern"
              ? "Successful pattern"
              : "Recurring workflow";
    return `[${tag}] ${sig.title}: ${sig.guidance}`;
  });
}
