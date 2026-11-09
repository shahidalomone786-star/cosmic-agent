import test from "node:test";
import assert from "node:assert/strict";

// Bundled library-service
import { libraryStore } from "../test-dist/library-service.mjs";

test("LIBRARY: Catalog verification & statistics", async () => {
  const index = libraryStore.getIndex();
  assert.ok(index, "Index should be loaded");

  assert.ok(index.promptCount >= 200, `Expected at least 200 prompts, got ${index.promptCount}`);
  assert.ok(index.skillCount >= 150, `Expected at least 150 skills, got ${index.skillCount}`);
  assert.ok(Object.keys(index.promptCategories).length >= 20, `Expected >= 20 prompt categories, got ${Object.keys(index.promptCategories).length}`);
  assert.ok(Object.keys(index.skillCategories).length >= 15, `Expected >= 15 skill categories, got ${Object.keys(index.skillCategories).length}`);

  // Upstream source attribution check
  assert.equal(index.sources.promptsChat.repo, "https://github.com/f/prompts.chat");
  assert.equal(index.sources.awesomeCopilot.repo, "https://github.com/github/awesome-copilot");
});

test("LIBRARY: Prompt pagination, search, and category filter", async () => {
  // Page 1
  const page1 = libraryStore.searchPrompts({ page: 1, limit: 10 });
  assert.equal(page1.items.length, 10);
  assert.equal(page1.page, 1);
  assert.ok(page1.totalPages > 20);

  // Search by keyword
  const searchResult = libraryStore.searchPrompts({ query: "developer", limit: 5 });
  assert.ok(searchResult.items.length > 0);
  for (const item of searchResult.items) {
    const match = item.title.toLowerCase().includes("developer") ||
      item.description.toLowerCase().includes("developer") ||
      item.content.toLowerCase().includes("developer") ||
      item.tags.some((t) => t.toLowerCase().includes("developer"));
    assert.ok(match, `Item ${item.title} should match "developer"`);
  }

  // Filter by category
  const frontendPrompts = libraryStore.searchPrompts({ category: "Frontend Development", limit: 20 });
  assert.ok(frontendPrompts.items.length > 0);
  for (const item of frontendPrompts.items) {
    assert.equal(item.category, "Frontend Development");
  }
});

test("LIBRARY: Skill pagination, category, search, and tool requirements", async () => {
  // Skills listing
  const skillsList = libraryStore.searchSkills({ page: 1, limit: 15 });
  assert.equal(skillsList.items.length, 15);
  assert.ok(skillsList.total >= 400);

  // Search for popular skills
  const testSkills = libraryStore.searchSkills({ query: "test", limit: 10 });
  assert.ok(testSkills.items.length > 0);

  // Compatibility filter
  const requiresDeps = libraryStore.searchSkills({ compatibility: "requires-dependencies", limit: 10 });
  for (const item of requiresDeps.items) {
    assert.equal(item.compatibilityStatus, "requires-dependencies");
  }
});

test("LIBRARY: Strict path traversal prevention for skill content", async () => {
  // Valid skill
  const antiUiSlop = libraryStore.getSkillContent("anti-ui-slop");
  assert.ok(antiUiSlop, "anti-ui-slop should exist");
  assert.ok(antiUiSlop.content.length > 0, "anti-ui-slop content should be non-empty");

  // Path traversal attacks must fail safely and throw or be rejected
  assert.throws(() => {
    libraryStore.getSkillContent("../../../package.json");
  }, /was not found|Path traversal|does not exist/);

  assert.throws(() => {
    libraryStore.getSkillContent("..\\..\\package.json");
  }, /was not found|Path traversal|does not exist/);

  assert.throws(() => {
    libraryStore.getSkillContent("/etc/passwd");
  }, /was not found|Path traversal|does not exist/);

  assert.throws(() => {
    libraryStore.getSkillContent("non-existent-skill-xyz-12345");
  }, /was not found|does not exist/);
});

test("LIBRARY: Safe context block assembly with safety guardrails", async () => {
  const resolution = libraryStore.resolveSkillContext([
    "anti-ui-slop",
    "web-design-reviewer"
  ]);

  assert.ok(resolution.contextBlock.includes("[ATTACHED_AI_AGENT_SKILLS]"), "Header must be present");
  assert.ok(resolution.contextBlock.includes("MANDATORY SAFETY & POLICY DIRECTIVES"), "Safety guardrails must be present");
  assert.ok(resolution.contextBlock.includes("No Script Execution"), "Script execution ban must be present");
  assert.ok(resolution.contextBlock.includes("anti-ui-slop"), "anti-ui-slop skill must be injected");
  assert.equal(resolution.skills.length, 2);
});
