import test from "node:test";
import assert from "node:assert/strict";
import {
  EREN_SYSTEM_PROMPT,
  EREN_FUNCTION_DECLARATIONS,
  executeErenPreviewScreenshot,
  queueErenSteer,
  acquireProjectLock,
  releaseProjectLock,
} from "../test-dist/eren.mjs";

test("EREN_SYSTEM_PROMPT includes UI product design, responsive viewports, and EREN.md rules", () => {
  assert.match(EREN_SYSTEM_PROMPT, /Preserve semantic HTML/);
  assert.match(EREN_SYSTEM_PROMPT, /clear page landmarks/);
  assert.match(EREN_SYSTEM_PROMPT, /lorem ipsum/i);
  assert.match(EREN_SYSTEM_PROMPT, /glassmorphism/i);
  assert.match(EREN_SYSTEM_PROMPT, /Mobile: 390/);
  assert.match(EREN_SYSTEM_PROMPT, /prefers-reduced-motion/);
  assert.match(EREN_SYSTEM_PROMPT, /EREN\.md/);
});

test("preview_screenshot tool is declared in function declarations", () => {
  const tool = EREN_FUNCTION_DECLARATIONS.find((t) => t.name === "preview_screenshot");
  assert.ok(tool, "preview_screenshot must be declared in EREN_FUNCTION_DECLARATIONS");
});

test("Per-project run lock rejects second concurrent run on same project", () => {
  const projectId = "proj-lock-test";
  const ok1 = acquireProjectLock(projectId, "session-1");
  assert.equal(ok1, true);

  const ok2 = acquireProjectLock(projectId, "session-2");
  assert.equal(ok2, false, "Second concurrent session must be rejected");

  releaseProjectLock(projectId, "session-1");
  const ok3 = acquireProjectLock(projectId, "session-2");
  assert.equal(ok3, true, "Lock should be acquireable after release");
  releaseProjectLock(projectId, "session-2");
});

test("Mid-run steering queues instructions successfully", () => {
  const ok = queueErenSteer("sess-1", "Add theme toggle");
  assert.equal(ok, true);
});
