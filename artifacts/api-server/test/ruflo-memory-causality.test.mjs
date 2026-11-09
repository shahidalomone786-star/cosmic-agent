import test from "node:test";
import assert from "node:assert/strict";
import {
  memoryDecisionMetadata,
  memoryRetrievalMetadata,
  persistMemoryDecisionLinkActivity,
  persistMemoryRetrievalActivity,
  RUFLO_MEMORY_CAUSAL_SCHEMA,
} from "../test-dist/ruflo-memory-causality.mjs";

const matches = [
  { id: "fact-a" },
  { id: "fact-b" },
  { id: "fact-a" },
];

test("memory retrieval metadata preserves bounded fact IDs and stage", () => {
  assert.deepEqual(memoryRetrievalMetadata(matches), {
    schema: RUFLO_MEMORY_CAUSAL_SCHEMA,
    stage: "session_context",
    memoryFactIds: ["fact-a", "fact-b"],
  });
});

test("planner decision metadata links the same facts to the resulting decision event", () => {
  const metadata = memoryDecisionMetadata({
    matches,
    retrievalActivityId: "activity-retrieval",
    decisionEventId: "event-decision",
    decisionOutput: "read_file: inspect the bounded source evidence",
    iteration: 2,
  });

  assert.deepEqual(metadata, {
    schema: RUFLO_MEMORY_CAUSAL_SCHEMA,
    stage: "planner_decision",
    memoryFactIds: ["fact-a", "fact-b"],
    retrievalActivityId: "activity-retrieval",
    decisionEventId: "event-decision",
    decisionOutput: "read_file: inspect the bounded source evidence",
    iteration: 2,
  });
});

test("causal activities persist retrieval and decision linkage through the activity store", async () => {
  const writes = [];
  const store = {
    async createActivity(_userId, input) {
      const row = { id: `${input.kind}-activity`, ...input };
      writes.push(row);
      return row;
    },
  };

  const retrieval = await persistMemoryRetrievalActivity(store, "user-1", "session-1", matches);
  await persistMemoryDecisionLinkActivity(store, "user-1", "session-1", {
    matches,
    retrievalActivityId: retrieval.id,
    decisionEventId: "event-decision",
    decisionOutput: "prepare_proposal: evidence is sufficient",
    iteration: 3,
  });

  assert.equal(writes.length, 2);
  assert.deepEqual(writes[0].metadata.memoryFactIds, ["fact-a", "fact-b"]);
  assert.equal(writes[0].metadata.stage, "session_context");
  assert.equal(writes[1].metadata.retrievalActivityId, retrieval.id);
  assert.equal(writes[1].metadata.decisionEventId, "event-decision");
  assert.equal(writes[1].metadata.stage, "planner_decision");
});