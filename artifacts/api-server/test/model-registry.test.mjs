import test from "node:test";
import assert from "node:assert/strict";
import { GEMINI_MODELS, getApprovedModel, listEnabledModels } from "../test-dist/model-registry.mjs";

const requestedGeminiModels = [
  "gemini-3.8-flash",
  "gemini-3.7-flash",
  "gemini-3.6-flash",
  "gemini-3.5-flash",
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-3.1-pro-preview",
  "gemini-3-flash-preview",
  "gemini-2.5-pro",
  "gemini-2.5-flash",
  "gemini-2.5-flash-lite",
];

test("the Gemini registry exposes the complete approved text model catalog", () => {
  assert.deepEqual(GEMINI_MODELS.map((model) => model.id), requestedGeminiModels);
  assert.deepEqual(
    GEMINI_MODELS.filter((model) => model.releaseStage === "preview").map((model) => model.id),
    ["gemini-3.1-pro-preview", "gemini-3-flash-preview"],
  );
  assert.ok(GEMINI_MODELS.every((model) => model.provider === "gemini" && model.enabled));
  assert.ok(GEMINI_MODELS.every((model) => getApprovedModel(model.id)?.id === model.id));
  assert.deepEqual(
    listEnabledModels().filter((model) => model.provider === "gemini").map((model) => model.id),
    requestedGeminiModels,
  );
  assert.equal(getApprovedModel("gemini-2.0-flash"), undefined);
  assert.equal(getApprovedModel("gemini-2.0-flash-lite"), undefined);
  assert.equal(getApprovedModel("gemini-3.1-flash-lite-preview"), undefined);
  assert.equal(getApprovedModel("gemini-3-pro-preview"), undefined);
});