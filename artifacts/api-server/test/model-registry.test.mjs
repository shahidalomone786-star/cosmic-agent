import test from "node:test";
import assert from "node:assert/strict";
import {
  ALL_MODELS,
  CANDIDATE_MODEL_AUDIT,
  GEMINI_MODELS,
  getApprovedModel,
  getModelCatalogStats,
  listEnabledModels,
} from "../test-dist/model-registry.mjs";

const expectedGeminiModels = [
  "gemini-4-hydrogen",
  "gemini-3.8-flash",
  "gemini-3.6-flash",
  "gemini-3-flash",
  "gemini-2.5-flash",
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-2.5-flash-lite",
  "gemma-4-31b-it",
  "gemma-4-26b-a4b-it",
  "gemini-4-neon",
  "gemini-4-carbon",
  "gemini-4-argon",
  "gemini-3.1-pro-preview",
  "gemini-3-flash-preview",
  "gemini-2.5-pro",
];

test("the Gemini and universal registries expose the complete verified model catalog", () => {
  assert.deepEqual(
    GEMINI_MODELS.map((model) => model.id),
    expectedGeminiModels,
  );
  assert.deepEqual(
    GEMINI_MODELS.filter((model) => model.releaseStage === "preview").map((model) => model.id),
    ["gemini-3.1-pro-preview", "gemini-3-flash-preview"],
  );
  assert.ok(GEMINI_MODELS.every((model) => model.provider === "gemini" && model.enabled));
  assert.ok(GEMINI_MODELS.every((model) => getApprovedModel(model.id)?.id === model.id));
  assert.deepEqual(
    listEnabledModels()
      .filter((model) => model.provider === "gemini")
      .map((model) => model.id),
    expectedGeminiModels,
  );

  // Deprecated / withdrawn models remain excluded
  assert.equal(getApprovedModel("gemini-2.0-flash"), undefined);
  assert.equal(getApprovedModel("gemini-2.0-flash-lite"), undefined);
  assert.equal(getApprovedModel("gemini-3.1-flash-lite-preview"), undefined);
  assert.equal(getApprovedModel("gemini-3-pro-preview"), undefined);
  assert.equal(getApprovedModel("z-ai/glm-5-3"), undefined);

  const stats = getModelCatalogStats();
  assert.ok(stats.totalSelectableModels >= 40, `Expected >=40 selectable models, got ${stats.totalSelectableModels}`);
  assert.equal(CANDIDATE_MODEL_AUDIT.length, 18);
  assert.ok(ALL_MODELS.filter((m) => m.capabilitiesVerified).length >= 40);
});