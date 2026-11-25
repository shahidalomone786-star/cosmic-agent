import type { ErenMemorySourcePrecedence, ErenMemoryCategory } from "@workspace/db";
import type { ErenModelClient } from "../eren-types";
import {
  buildModelCapabilityRegistry,
  estimateUsageCostMicroUsd,
  selectModelForTask,
} from "../model-router";
import {
  computeNormalizedMemoryHash,
  detectPromptInjection,
  detectSensitiveSecret,
  normalizeMemoryTextForHash,
  sanitizeMemoryText,
  tokenizeForMemorySearch,
} from "./security";
import {
  addMemorySource,
  createMemoryItem,
  getMemoryPreferences,
  getSourcePrecedenceRank,
  listMemoriesForUser,
  updateMemoryItem,
} from "./store";
import type {
  ErenMemoryItem,
  MemoryCandidateInput,
  MemoryExtractionBatchResult,
  MemoryModelUsageCost,
} from "./types";

const NOISE_ONLY_PATTERNS: readonly RegExp[] = [
  /^(?:hi|hello|hey|yo|hiya|good\s+(?:morning|afternoon|evening)|thanks?|thank\s+you|thx|ty|ok|okay|cool|nice|great|awesome|got\s+it|sounds\s+good|sure|yes|no|yep|nope)[.!?\s]*$/i,
];

export function isTrivialConversationNoise(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 10) return true;
  return NOISE_ONLY_PATTERNS.some((rx) => rx.test(trimmed));
}

function jaccardTokenSimilarity(a: string, b: string): number {
  const tokensA = new Set(tokenizeForMemorySearch(a));
  const tokensB = new Set(tokenizeForMemorySearch(b));
  if (tokensA.size === 0 || tokensB.size === 0) return 0;
  let intersection = 0;
  for (const tok of tokensA) {
    if (tokensB.has(tok)) intersection += 1;
  }
  const union = tokensA.size + tokensB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

const CONTRADICTION_TOPIC_GROUPS: ReadonlyArray<{
  group: string;
  terms: RegExp;
}> = [
  {
    group: "response_length",
    terms: /\b(?:concise|short|brief|terse|detailed|verbose|thorough|long[- ]form)\b/i,
  },
  {
    group: "package_manager",
    terms: /\b(?:use\s+pnpm|prefer\s+pnpm|use\s+npm|prefer\s+npm|use\s+yarn|use\s+bun)\b/i,
  },
  {
    group: "database_engine",
    terms: /\b(?:postgresql|postgres|mysql|sqlite|mongodb|drizzle|prisma)\b/i,
  },
  {
    group: "styling_framework",
    terms: /\b(?:tailwind(?:\s+css)?|css\s+modules|styled[- ]components|vanilla\s+css|scss|sass)\b/i,
  },
  {
    group: "frontend_framework",
    terms: /\b(?:react|vue|svelte|angular|next\.?js|solidjs)\b/i,
  },
  {
    group: "test_runner",
    terms: /\b(?:node\s+--test|vitest|jest|playwright|cypress)\b/i,
  },
  {
    group: "language_preference",
    terms: /\b(?:typescript|javascript|strict\s+types|python)\b/i,
  },
];

function inferContradictionGroup(
  candidate: MemoryCandidateInput,
): string | null {
  if (candidate.contradictionGroup) return candidate.contradictionGroup;
  const text = `${candidate.title} ${candidate.content}`;
  for (const entry of CONTRADICTION_TOPIC_GROUPS) {
    if (entry.terms.test(text)) {
      return `${candidate.scope}:${candidate.projectId ?? "user"}:${entry.group}`;
    }
  }
  return null;
}

function areCandidatesContradictory(
  existing: ErenMemoryItem,
  incoming: MemoryCandidateInput,
  resolvedGroup: string | null,
): boolean {
  if (
    resolvedGroup &&
    existing.contradictionGroup &&
    existing.contradictionGroup === resolvedGroup
  ) {
    const existingNorm = normalizeMemoryTextForHash(existing.content);
    const incomingNorm = normalizeMemoryTextForHash(incoming.content);
    return existingNorm !== incomingNorm;
  }

  const combinedExisting = `${existing.title} ${existing.content}`.toLowerCase();
  const combinedIncoming = `${incoming.title} ${incoming.content}`.toLowerCase();

  // Explicit polarity opposition inside same category
  if (
    (combinedExisting.includes("concise") && combinedIncoming.includes("detailed")) ||
    (combinedExisting.includes("detailed") && combinedIncoming.includes("concise")) ||
    (combinedExisting.includes("use pnpm") && combinedIncoming.includes("use npm")) ||
    (combinedExisting.includes("use npm") && combinedIncoming.includes("use pnpm")) ||
    (combinedExisting.includes("dark mode") && combinedIncoming.includes("light mode")) ||
    (combinedExisting.includes("light mode") && combinedIncoming.includes("dark mode"))
  ) {
    return true;
  }

  // "do not use X" vs "use X"
  const avoidMatchIncoming = combinedIncoming.match(/\b(?:never|do not|don't|avoid)\s+use\s+([a-z0-9._-]{2,24})/);
  const preferMatchExisting = combinedExisting.match(/\b(?:use|prefer|always\s+use)\s+([a-z0-9._-]{2,24})/);
  if (
    avoidMatchIncoming &&
    preferMatchExisting &&
    avoidMatchIncoming[1] === preferMatchExisting[1]
  ) {
    return true;
  }
  const avoidMatchExisting = combinedExisting.match(/\b(?:never|do not|don't|avoid)\s+use\s+([a-z0-9._-]{2,24})/);
  const preferMatchIncoming = combinedIncoming.match(/\b(?:use|prefer|always\s+use)\s+([a-z0-9._-]{2,24})/);
  if (
    avoidMatchExisting &&
    preferMatchIncoming &&
    avoidMatchExisting[1] === preferMatchIncoming[1]
  ) {
    return true;
  }

  return false;
}

function canCategoryBeCaptured(
  category: ErenMemoryCategory,
  prefs: Awaited<ReturnType<typeof getMemoryPreferences>>,
): boolean {
  if (!prefs.autoMemoryEnabled) return false;
  switch (category) {
    case "user_profile":
      return prefs.captureProfileMemory;
    case "project":
      return prefs.captureProjectMemory;
    case "episodic":
      return prefs.captureEpisodicMemory;
    case "procedural":
      return prefs.captureProceduralMemory;
  }
}

export function extractCandidateMemoriesHeuristically(input: {
  prompt: string;
  summary?: string;
  projectId: string;
  sessionId?: string;
  workflowId?: string;
  changedFiles?: string[];
  hadErrors?: boolean;
  resolvedErrors?: boolean;
  explicitOverridePrecedence?: ErenMemorySourcePrecedence;
}): MemoryCandidateInput[] {
  const prompt = sanitizeMemoryText(input.prompt);
  const summary = sanitizeMemoryText(input.summary ?? "");
  const combined = `${prompt}\n${summary}`.trim();
  if (!prompt || isTrivialConversationNoise(prompt)) {
    return [];
  }

  const candidates: MemoryCandidateInput[] = [];
  const sentences = prompt
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 12);

  for (const sentence of sentences) {
    if (detectSensitiveSecret(sentence).detected) continue;
    if (detectPromptInjection(sentence).detected) continue;

    // User profile preferences
    if (
      /\b(?:i\s+prefer|my\s+preference|always\s+respond|keep\s+responses?|communication\s+style|working\s+preference|prefer\s+concise|prefer\s+detailed)\b/i.test(
        sentence,
      )
    ) {
      candidates.push({
        scope: "user",
        category: "user_profile",
        memoryKind: "communication_style",
        title: "Communication & working preference",
        content: sentence.slice(0, 400),
        importance: 82,
        confidence: 0.88,
        sourcePrecedence:
          input.explicitOverridePrecedence ?? "inferred_conversation",
        sourceType: input.sessionId ? "conversation" : "workflow",
        sessionId: input.sessionId ?? null,
        workflowId: input.workflowId ?? null,
        excerpt: sentence.slice(0, 260),
      });
      continue;
    }

    // Project constraints / architecture / stack / rejected approaches
    if (
      /\b(?:never\s+commit|do\s+not\s+use|don't\s+use|avoid\s+using|must\s+use|we\s+use|tech\s+stack|architecture|database|drizzle|postgresql|tailwind|typescript|pnpm)\b/i.test(
        sentence,
      )
    ) {
      const isRejected = /\b(?:never|do\s+not|don't|avoid)\b/i.test(sentence);
      const isStack = /\b(?:postgresql|postgres|drizzle|tailwind|react|vite|pnpm|typescript)\b/i.test(
        sentence,
      );
      candidates.push({
        scope: "project",
        projectId: input.projectId,
        category: "project",
        memoryKind: isRejected
          ? "rejected_approach"
          : isStack
            ? "tech_stack"
            : "constraint",
        title: isRejected
          ? "Project constraint / rejected approach"
          : isStack
            ? "Project technology choice"
            : "Project rule & decision",
        content: sentence.slice(0, 400),
        importance: isRejected ? 86 : 74,
        confidence: 0.84,
        sourcePrecedence:
          input.explicitOverridePrecedence ?? "inferred_conversation",
        sourceType: input.sessionId ? "conversation" : "workflow",
        sessionId: input.sessionId ?? null,
        workflowId: input.workflowId ?? null,
        excerpt: sentence.slice(0, 260),
      });
    }
  }

  // Episodic & procedural memory from substantive completed execution
  if (
    summary &&
    summary.length >= 24 &&
    !detectSensitiveSecret(summary).detected &&
    !detectPromptInjection(summary).detected &&
    ((input.changedFiles && input.changedFiles.length > 0) ||
      Boolean(input.workflowId) ||
      prompt.length >= 36)
  ) {
    const changedLabel =
      input.changedFiles && input.changedFiles.length > 0
        ? ` (touched: ${input.changedFiles.slice(0, 5).join(", ")})`
        : "";
    candidates.push({
      scope: "project",
      projectId: input.projectId,
      category: "episodic",
      memoryKind: input.resolvedErrors ? "failure_resolution" : "completed_feature",
      title: prompt.slice(0, 80),
      content: `Task: ${prompt.slice(0, 200)} -> Outcome: ${summary.slice(0, 320)}${changedLabel}`,
      importance: input.resolvedErrors ? 80 : 64,
      confidence: input.workflowId ? 0.9 : 0.78,
      sourcePrecedence: input.workflowId
        ? "verified_workflow"
        : input.explicitOverridePrecedence ?? "inferred_conversation",
      sourceType: input.workflowId ? "workflow" : "conversation",
      sessionId: input.sessionId ?? null,
      workflowId: input.workflowId ?? null,
      excerpt: summary.slice(0, 260),
    });
  }

  // Deduplicate within candidate array itself
  const unique: MemoryCandidateInput[] = [];
  const seen = new Set<string>();
  for (const c of candidates) {
    const h = computeNormalizedMemoryHash(c.category, c.content);
    if (seen.has(h)) continue;
    seen.add(h);
    unique.push(c);
  }
  return unique.slice(0, 8);
}

async function maybeRefineExtractionWithModel(input: {
  prompt: string;
  summary?: string;
  projectId: string;
  modelClient?: ErenModelClient;
}): Promise<{
  extraCandidates: MemoryCandidateInput[];
  costEntry?: MemoryModelUsageCost;
}> {
  // Routed model selection via existing Eren Model Router (uses flash_lite / gemma tier)
  const decision = selectModelForTask({
    taskType: "extraction",
    requiresStructuredOutput: true,
    complexity: "low",
    preferredCategory: "flash_lite",
  });

  if (!input.modelClient) {
    // Graceful zero-cost deterministic fallback when no live model client is supplied
    return {
      extraCandidates: [],
      costEntry: {
        operation: "extraction",
        modelCategory: decision.selectedCategory,
        modelId: decision.selectedSpec.modelId,
        inputTokens: 0,
        outputTokens: 0,
        estimatedCostMicroUsd: 0,
        cacheHit: false,
        fallbackUsed: true,
      },
    };
  }

  try {
    const resp = await input.modelClient.generateTurn({
      model: decision.selectedSpec.apiModelId,
      systemInstruction:
        "Extract durable non-secret user preferences, project decisions, and workflow patterns as JSON array [{scope:'user'|'project', category:'user_profile'|'project'|'episodic'|'procedural', memoryKind, title, content, importance}]. Return [] if trivial.",
      tools: [],
      contents: [
        {
          role: "user",
          parts: [
            {
              text: `Prompt: ${input.prompt.slice(0, 1200)}\nOutcome: ${(input.summary ?? "").slice(0, 1200)}`,
            },
          ],
        },
      ],
      deadlineAt: Date.now() + 10_000,
      temperature: 0.1,
    });
    const text = (resp.content.parts ?? [])
      .map((p) => p.text ?? "")
      .join("")
      .trim();
    const match = text.match(/\[[\s\S]*\]/);
    const inTok = resp.usage?.inputTokens ?? 0;
    const outTok = resp.usage?.outputTokens ?? 0;
    const spec =
      buildModelCapabilityRegistry()[decision.selectedCategory];
    const costMicroUsd = estimateUsageCostMicroUsd({
      spec,
      inputTokens: inTok,
      outputTokens: outTok,
    });

    const parsed: MemoryCandidateInput[] = [];
    if (match) {
      try {
        const arr = JSON.parse(match[0]);
        if (Array.isArray(arr)) {
          for (const item of arr.slice(0, 5)) {
            if (!item || typeof item !== "object") continue;
            const title = String(item.title ?? "").trim();
            const content = String(item.content ?? "").trim();
            if (!title || !content) continue;
            parsed.push({
              scope: item.scope === "user" ? "user" : "project",
              projectId: input.projectId,
              category: ["user_profile", "project", "episodic", "procedural"].includes(
                item.category,
              )
                ? item.category
                : "project",
              memoryKind: String(item.memoryKind ?? "decision"),
              title,
              content,
              importance:
                typeof item.importance === "number" ? item.importance : 68,
              confidence: 0.82,
              sourcePrecedence: "inferred_conversation",
              sourceType: "conversation",
              excerpt: content.slice(0, 240),
            });
          }
        }
      } catch {
        // Ignore unparseable JSON from LLM
      }
    }

    return {
      extraCandidates: parsed,
      costEntry: {
        operation: "extraction",
        modelCategory: decision.selectedCategory,
        modelId: resp.effectiveModel ?? decision.selectedSpec.modelId,
        inputTokens: inTok,
        outputTokens: outTok,
        estimatedCostMicroUsd: costMicroUsd,
        cacheHit: false,
        fallbackUsed: false,
      },
    };
  } catch {
    return {
      extraCandidates: [],
      costEntry: {
        operation: "extraction",
        modelCategory: decision.selectedCategory,
        modelId: decision.selectedSpec.modelId,
        inputTokens: 0,
        outputTokens: 0,
        estimatedCostMicroUsd: 0,
        cacheHit: false,
        fallbackUsed: true,
      },
    };
  }
}

export async function extractAndConsolidateMemories(input: {
  userId: string;
  projectId?: string;
  candidates: MemoryCandidateInput[];
  bypassAutoToggle?: boolean;
  modelClient?: ErenModelClient;
}): Promise<MemoryExtractionBatchResult> {
  const prefs = await getMemoryPreferences(input.userId);
  const projectId = input.projectId?.trim() || "default";
  const result: MemoryExtractionBatchResult = {
    extractedCount: 0,
    deduplicatedCount: 0,
    contradictionsResolvedCount: 0,
    rejectedCount: 0,
    savedIds: [],
    supersededIds: [],
    costLedger: [],
  };

  if (!prefs.autoMemoryEnabled && !input.bypassAutoToggle) {
    return result;
  }

  const activeExisting = await listMemoriesForUser({
    userId: input.userId,
    projectId,
    status: "active",
    limit: 200,
  });

  for (const rawCandidate of input.candidates) {
    const candidate: MemoryCandidateInput = {
      ...rawCandidate,
      projectId:
        rawCandidate.scope === "project"
          ? rawCandidate.projectId?.trim() || projectId
          : undefined,
    };

    if (
      !input.bypassAutoToggle &&
      !canCategoryBeCaptured(candidate.category, prefs)
    ) {
      result.rejectedCount += 1;
      continue;
    }

    const combinedText = `${candidate.title}\n${candidate.content}`;
    if (detectSensitiveSecret(combinedText).detected) {
      result.rejectedCount += 1;
      continue;
    }

    if (
      candidate.untrustedExternalSource ||
      detectPromptInjection(combinedText).detected
    ) {
      if (candidate.untrustedExternalSource) {
        result.rejectedCount += 1;
        continue;
      }
      if (detectPromptInjection(combinedText).detected) {
        result.rejectedCount += 1;
        continue;
      }
    }

    if (
      candidate.sourcePrecedence !== "explicit_user" &&
      isTrivialConversationNoise(candidate.content)
    ) {
      result.rejectedCount += 1;
      continue;
    }

    // 1. Semantic / normalized deduplication BEFORE optional embeddings
    const candidateHash = computeNormalizedMemoryHash(
      candidate.category,
      candidate.content,
    );
    const matchingExisting = activeExisting.filter(
      (m) =>
        m.memoryTable === candidate.scope &&
        (candidate.scope === "user" || m.projectId === candidate.projectId),
    );

    const exactOrSimilar = matchingExisting.find((m) => {
      const mHash = computeNormalizedMemoryHash(m.category, m.content);
      if (mHash === candidateHash) return true;
      return jaccardTokenSimilarity(m.content, candidate.content) >= 0.8;
    });

    if (exactOrSimilar) {
      result.deduplicatedCount += 1;
      const incomingRank = getSourcePrecedenceRank(candidate.sourcePrecedence);
      const existingRank = getSourcePrecedenceRank(exactOrSimilar.sourcePrecedence);
      const nextConfidence = Math.min(
        1,
        Math.max(exactOrSimilar.confidence, candidate.confidence ?? 0.8) + 0.05,
      );
      await addMemorySource({
        userId: input.userId,
        memoryTable: exactOrSimilar.memoryTable,
        memoryId: exactOrSimilar.id,
        projectId: exactOrSimilar.projectId,
        sourceType: candidate.sourceType,
        sessionId: candidate.sessionId,
        workflowId: candidate.workflowId,
        taskId: candidate.taskId,
        excerpt: candidate.excerpt ?? candidate.content.slice(0, 240),
        trustLevel: candidate.trustLevel ?? "inferred",
      });
      await updateMemoryItem({
        userId: input.userId,
        memoryId: exactOrSimilar.id,
        confidence: nextConfidence,
        importance: Math.max(
          exactOrSimilar.importance,
          candidate.importance ?? 65,
        ),
        isUserEdit: incomingRank > existingRank && candidate.sourcePrecedence === "explicit_user",
        reason: "Deduplicated & strengthened from corroborating source",
        allowEmbeddings: prefs.allowEmbeddings,
      });
      continue;
    }

    // 2. Contradiction detection & precedence enforcement
    const contradictionGroup = inferContradictionGroup(candidate);
    const conflicting = matchingExisting.filter((m) =>
      areCandidatesContradictory(m, candidate, contradictionGroup),
    );

    const incomingRank = getSourcePrecedenceRank(candidate.sourcePrecedence);
    let blockedByHigherPrecedence = false;
    for (const conflict of conflicting) {
      const existingRank = getSourcePrecedenceRank(conflict.sourcePrecedence);
      if (existingRank > incomingRank) {
        blockedByHigherPrecedence = true;
        break;
      }
    }

    if (blockedByHigherPrecedence) {
      result.rejectedCount += 1;
      continue;
    }

    // Route complex contradiction resolution decision through model-router telemetry
    if (conflicting.length > 0) {
      const resDecision = selectModelForTask({
        taskType: conflicting.length > 1 ? "high_stakes_planning" : "extraction",
        complexity: conflicting.length > 1 ? "high" : "low",
      });
      result.costLedger.push({
        operation: "contradiction_resolution",
        modelCategory: resDecision.selectedCategory,
        modelId: resDecision.selectedSpec.modelId,
        inputTokens: 0,
        outputTokens: 0,
        estimatedCostMicroUsd: 0,
        cacheHit: false,
        fallbackUsed: true,
      });
    }

    const defaultExpiresAt =
      !candidate.expiresAt &&
      typeof prefs.defaultRetentionDays === "number" &&
      prefs.defaultRetentionDays > 0
        ? new Date(
            Date.now() + prefs.defaultRetentionDays * 24 * 60 * 60 * 1000,
          ).toISOString()
        : candidate.expiresAt ?? null;

    const created = await createMemoryItem({
      userId: input.userId,
      allowEmbeddings: prefs.allowEmbeddings,
      candidate: {
        ...candidate,
        contradictionGroup,
        expiresAt: defaultExpiresAt,
      },
    });
    activeExisting.unshift(created);
    result.extractedCount += 1;
    result.savedIds.push(created.id);

    for (const conflict of conflicting) {
      await updateMemoryItem({
        userId: input.userId,
        memoryId: conflict.id,
        status: "superseded",
        supersededById: created.id,
        reason: `Superseded by newer ${candidate.sourcePrecedence} memory (${created.id})`,
      });
      result.contradictionsResolvedCount += 1;
      result.supersededIds.push(conflict.id);
    }
  }

  return result;
}

export async function extractMemoriesAfterErenSession(input: {
  userId: string;
  projectId: string;
  sessionId: string;
  prompt: string;
  summary?: string;
  changedFiles?: string[];
  modelClient?: ErenModelClient;
}): Promise<MemoryExtractionBatchResult> {
  const prefs = await getMemoryPreferences(input.userId);
  if (!prefs.autoMemoryEnabled) {
    return {
      extractedCount: 0,
      deduplicatedCount: 0,
      contradictionsResolvedCount: 0,
      rejectedCount: 0,
      savedIds: [],
      supersededIds: [],
      costLedger: [],
    };
  }

  const heuristic = extractCandidateMemoriesHeuristically({
    prompt: input.prompt,
    summary: input.summary,
    projectId: input.projectId,
    sessionId: input.sessionId,
    changedFiles: input.changedFiles,
  });

  const modelAssisted = await maybeRefineExtractionWithModel({
    prompt: input.prompt,
    summary: input.summary,
    projectId: input.projectId,
    modelClient: input.modelClient,
  });

  const batch = await extractAndConsolidateMemories({
    userId: input.userId,
    projectId: input.projectId,
    candidates: [...heuristic, ...modelAssisted.extraCandidates],
    modelClient: input.modelClient,
  });

  if (modelAssisted.costEntry) {
    batch.costLedger.unshift(modelAssisted.costEntry);
  }
  return batch;
}

export async function extractMemoriesAfterWorkflow(input: {
  userId: string;
  projectId: string;
  workflowId: string;
  objective: string;
  summary?: string;
  verificationSummary?: string;
  domain?: string;
  completedSteps: string[];
}): Promise<MemoryExtractionBatchResult> {
  const prefs = await getMemoryPreferences(input.userId);
  if (!prefs.autoMemoryEnabled) {
    return {
      extractedCount: 0,
      deduplicatedCount: 0,
      contradictionsResolvedCount: 0,
      rejectedCount: 0,
      savedIds: [],
      supersededIds: [],
      costLedger: [],
    };
  }

  const summaryText = sanitizeMemoryText(
    input.summary ?? input.verificationSummary ?? input.objective ?? "",
  );

  const candidates = extractCandidateMemoriesHeuristically({
    prompt: input.objective,
    summary: summaryText,
    projectId: input.projectId,
    workflowId: input.workflowId,
    changedFiles: [],
    explicitOverridePrecedence: "verified_workflow",
  });

  if (input.completedSteps.length >= 2) {
    const excerptSource = summaryText || input.completedSteps.join(" -> ");
    candidates.push({
      scope: "project",
      projectId: input.projectId,
      category: "procedural",
      memoryKind: "successful_pattern",
      title: `Verified workflow pattern: ${input.objective.slice(0, 64)}`,
      content: `Completed workflow sequence: ${input.completedSteps.slice(0, 8).join(" -> ")}`,
      importance: 74,
      confidence: 0.9,
      sourcePrecedence: "verified_workflow",
      sourceType: "workflow",
      workflowId: input.workflowId,
      excerpt: excerptSource.slice(0, 240),
      trustLevel: "verified_system",
    });
  }

  return extractAndConsolidateMemories({
    userId: input.userId,
    projectId: input.projectId,
    candidates,
  });
}
