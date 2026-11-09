import type { RufloMemoryMatch } from "./memory-retrieval";
import type { RufloSessionStore } from "./session-store";
import type { RufloActivity } from "./types";

export const RUFLO_MEMORY_CAUSAL_SCHEMA = "ruflo.memory-causal-link.v1";

export type RufloMemoryCausalLink = {
  schema: typeof RUFLO_MEMORY_CAUSAL_SCHEMA;
  stage: "session_context" | "planner_decision";
  memoryFactIds: string[];
  retrievalActivityId?: string;
  decisionEventId?: string;
  decisionOutput?: string;
  iteration?: number;
};

export function memoryRetrievalMetadata(
  matches: readonly Pick<RufloMemoryMatch, "id">[],
): RufloMemoryCausalLink {
  return {
    schema: RUFLO_MEMORY_CAUSAL_SCHEMA,
    stage: "session_context",
    memoryFactIds: boundedFactIds(matches),
  };
}

export function memoryDecisionMetadata(input: {
  matches: readonly Pick<RufloMemoryMatch, "id">[];
  retrievalActivityId: string;
  decisionEventId: string;
  decisionOutput: string;
  iteration: number;
}): RufloMemoryCausalLink {
  return {
    schema: RUFLO_MEMORY_CAUSAL_SCHEMA,
    stage: "planner_decision",
    memoryFactIds: boundedFactIds(input.matches),
    retrievalActivityId: input.retrievalActivityId,
    decisionEventId: input.decisionEventId,
    decisionOutput: input.decisionOutput.slice(0, 2_000),
    iteration: input.iteration,
  };
}

export async function persistMemoryRetrievalActivity(
  store: Pick<RufloSessionStore, "createActivity">,
  userId: string,
  sessionId: string,
  matches: readonly Pick<RufloMemoryMatch, "id">[],
): Promise<RufloActivity> {
  return store.createActivity(userId, {
    sessionId,
    kind: "memory_retrieval",
    message: `Retrieved ${matches.length} bounded memory fact${matches.length === 1 ? "" : "s"} for planner context.`,
    metadata: memoryRetrievalMetadata(matches),
  });
}

export async function persistMemoryDecisionLinkActivity(
  store: Pick<RufloSessionStore, "createActivity">,
  userId: string,
  sessionId: string,
  input: {
    matches: readonly Pick<RufloMemoryMatch, "id">[];
    retrievalActivityId: string;
    decisionEventId: string;
    decisionOutput: string;
    iteration: number;
  },
): Promise<RufloActivity> {
  return store.createActivity(userId, {
    sessionId,
    kind: "memory_causal_link",
    message: "Planner decision linked to retrieved memory context.",
    metadata: memoryDecisionMetadata(input),
  });
}

function boundedFactIds(matches: readonly Pick<RufloMemoryMatch, "id">[]): string[] {
  return [...new Set(matches.map((match) => match.id).filter(Boolean))].slice(0, 12);
}