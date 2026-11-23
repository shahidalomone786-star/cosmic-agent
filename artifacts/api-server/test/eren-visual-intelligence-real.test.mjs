import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { promises as fs, rmSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { ensureWorkspace } from "../test-dist/local-workspace.mjs";
import {
  createInitialErenSessionState,
  executeErenToolCall,
  resolveChromiumExecutable,
  visualFoundryService,
} from "../test-dist/eren.mjs";

const chromiumResolution = resolveChromiumExecutable();
const HAS_REAL_CHROMIUM = Boolean(
  chromiumResolution.executablePath && chromiumResolution.playwrightAvailable,
);

function makeSession(ownerId, projectId, task = "Build and verify landing page") {
  return createInitialErenSessionState({
    id: randomUUID(),
    ownerId,
    workspaceOwnerId: ownerId,
    workspaceId: `ws:${projectId}`,
    projectId,
    task,
  });
}

test(
  "REAL: Visual QA captures real Desktop/Tablet/Mobile viewports, detects intentional flaws, then verifies fixed UI",
  { skip: HAS_REAL_CHROMIUM ? false : "NOT VERIFIED: Chromium not installed in runtime" },
  async () => {
    const ownerId = `vqa-real-user-${randomUUID().slice(0, 8)}`;
    const projectId = `vqa-real-proj-${randomUUID().slice(0, 6)}`;
    const rootDir = await ensureWorkspace(ownerId, projectId);
    const session = makeSession(ownerId, projectId);

    try {
      // 1. Deliberately flawed HTML page (overflow at 390px, low contrast, missing <main>/<h1>, broken image, unlabeled button, animation without reduced-motion)
      const flawedHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Flawed Visual QA Target</title>
  <style>
    body { margin: 0; background: #141418; color: #f4f4f5; font-family: system-ui, sans-serif; }
    .wide-banner { width: 680px; padding: 20px; background: #27272a; }
    .low-contrast { background: #2d2d34; color: #474752; padding: 12px; font-size: 14px; }
    .pulse { animation: pulseFade 1.5s infinite; }
    @keyframes pulseFade { 0%, 100% { opacity: 0.7; } 50% { opacity: 1; } }
    button:focus { outline: none; }
  </style>
</head>
<body>
  <div class="wide-banner">
    <p class="low-contrast">Hard to read subcaption with poor contrast</p>
    <button id="icon-only" class="pulse"></button>
    <img src="/assets/does-not-exist.png" width="120" height="80" />
  </div>
</body>
</html>`;
      await fs.writeFile(path.join(rootDir, "index.html"), flawedHtml, "utf8");

      const pass1 = await executeErenToolCall({
        session,
        readSet: new Set(),
        toolName: "run_visual_qa",
        args: { path: "index.html" },
      });

      assert.equal(pass1.ok, true);
      assert.equal(pass1.result.verification_status, "REAL");
      assert.equal(pass1.result.iteration, 1);
      assert.equal(pass1.result.passed, false);
      assert.ok(Number(pass1.result.issues_count) >= 4, `Expected multiple detected issues, got ${pass1.result.issues_count}`);

      const issueIds = new Set(pass1.result.issues.map((i) => i.id));
      assert.ok(issueIds.has("overflow-mobile"), `Expected overflow-mobile issue in ${[...issueIds]}`);
      assert.ok(issueIds.has("broken-img-desktop") || issueIds.has("broken-img-mobile"), "Expected broken image detection");
      assert.ok(issueIds.has("semantic-landmarks"), "Expected missing <main>/<h1> landmark detection");
      assert.ok(issueIds.has("unlabeled-desktop") || issueIds.has("unlabeled-mobile"), "Expected unlabeled button detection");
      assert.ok(issueIds.has("contrast-desktop") || issueIds.has("contrast-mobile"), "Expected low contrast detection");

      // Media attachments attached cleanly (max 2: Desktop + Mobile) and NOT leaked as base64 in JSON result
      assert.ok(Array.isArray(pass1.media) && pass1.media.length === 2, "Expected 2 model screenshot attachments (Desktop + Mobile)");
      assert.ok(!JSON.stringify(pass1.result.visualQaReport).includes("thumbnailBase64"), "Gemini functionResponse must not include base64 thumbnails");
      assert.equal(session.visualQaRuns?.length, 1);
      assert.equal(session.visualQaRuns[0].viewports.length, 3, "Expected Desktop, Tablet, and Mobile captures on session");
      assert.ok(session.visualQaRuns[0].viewports.every((v) => Boolean(v.thumbnailBase64)), "Session trace viewports should retain UI thumbnails");

      // 2. Write cohesive, accessible, responsive fix
      const validSvgUri = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80" viewBox="0 0 120 80"><rect width="120" height="80" rx="8" fill="#1f2937"/><circle cx="60" cy="40" r="18" fill="#7fc193"/></svg>',
      )}`;
      const fixedHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Polished Visual QA Target</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; }
    body { margin: 0; background: #09090b; color: #fafafa; font-family: system-ui, -apple-system, sans-serif; font-size: 16px; line-height: 1.6; }
    header, main { max-width: 1120px; margin: 0 auto; padding: 20px; width: 100%; }
    nav { display: flex; flex-wrap: wrap; gap: 16px; }
    nav a { color: #e4e4e7; min-height: 44px; min-width: 44px; display: inline-flex; align-items: center; padding: 0 12px; text-decoration: none; }
    h1 { font-size: clamp(28px, 4vw, 48px); line-height: 1.15; margin: 0 0 12px; color: #fafafa; }
    .lead { color: #d4d4d8; margin: 0 0 20px; max-width: 62ch; }
    .primary-btn { min-height: 44px; min-width: 44px; padding: 10px 18px; border-radius: 8px; border: 1px solid #7fc193; background: #14532d; color: #fafafa; font-size: 15px; cursor: pointer; }
    .primary-btn:focus-visible, nav a:focus-visible { outline: 2px solid #93c5fd; outline-offset: 2px; }
    @media (prefers-reduced-motion: reduce) { *, *::before, *::after { transition: none !important; animation: none !important; } }
  </style>
</head>
<body>
  <header>
    <nav aria-label="Primary navigation">
      <a href="#overview">Overview</a>
      <a href="#architecture">Architecture</a>
    </nav>
  </header>
  <main id="overview">
    <h1>Cosmic Architecture Workbench</h1>
    <p class="lead">High-contrast, responsive interface verified across desktop, tablet, and mobile viewports.</p>
    <button type="button" class="primary-btn">Launch Project</button>
    <div style="margin-top: 20px;">
      <img src="${validSvgUri}" alt="Cosmic module preview diagram" width="120" height="80" />
    </div>
  </main>
</body>
</html>`;
      await fs.writeFile(path.join(rootDir, "index.html"), fixedHtml, "utf8");

      const pass2 = await executeErenToolCall({
        session,
        readSet: new Set(),
        toolName: "run_visual_qa",
        args: {
          path: "index.html",
          fixes_applied: [
            {
              title: "Fixed mobile overflow, contrast, landmarks, and image source",
              description: "Added <header>/<nav>/<main>/<h1>, high contrast palette, labeled 44px controls, prefers-reduced-motion, and valid image.",
              file_paths: ["index.html"],
            },
          ],
          ai_assessment: {
            summary: "Layout spacing, display typography scale, and contrast hierarchy now align with Obsidian Glass DNA.",
            scores: { visual_hierarchy: 92, typography: 90, spacing: 92, interaction_quality: 90 },
          },
        },
      });

      assert.equal(pass2.ok, true);
      assert.equal(pass2.result.verification_status, "REAL");
      assert.equal(pass2.result.iteration, 2);
      assert.equal(pass2.result.passed, true, `Expected pass2 to pass, remaining issues: ${JSON.stringify(pass2.result.issues)}`);
      assert.equal(pass2.result.critical_issues_count, 0);
      assert.equal(pass2.result.stop_reason, "passed");
      assert.equal(pass2.result.should_stop, true);
      assert.ok(pass2.result.scores.overall_score >= 82);
      assert.ok(
        pass2.result.scores.overall_score > pass1.result.scores.overall_score,
        `Expected score improvement (${pass1.result.scores.overall_score} -> ${pass2.result.scores.overall_score})`,
      );
      assert.equal(
        session.visualQaRuns[1].ai_visual_assessment?.assessment_source,
        "ai_multimodal",
      );
      assert.equal(
        session.visualQaRuns[1].automated_checks.assessment_source,
        "automated_browser",
      );
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  },
);

test("REAL: Design DNA persists across workspace + DB/memory and establishes brownfield project identity cleanly", async () => {
  const ownerId = `dna-real-user-${randomUUID().slice(0, 8)}`;
  const projectId = `dna-real-proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(ownerId, projectId);
  const session = makeSession(ownerId, projectId);

  try {
    await fs.writeFile(
      path.join(rootDir, "package.json"),
      JSON.stringify({ name: "existing-app", dependencies: { react: "^19.0.0", tailwindcss: "^4.0.0" } }),
      "utf8",
    );
    await fs.mkdir(path.join(rootDir, "src"), { recursive: true });
    await fs.writeFile(
      path.join(rootDir, "src", "index.css"),
      `:root { --brand-ink: #111827; --brand-accent: #0ea5e9; }
       body { font-family: 'Plus Jakarta Sans', sans-serif; color: #111827; background: #f8fafc; }`,
      "utf8",
    );

    const inspectRes = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "get_design_dna",
      args: { refresh_workspace_scan: true },
    });

    assert.equal(inspectRes.ok, true);
    assert.equal(inspectRes.result.design_dna.source_precedence, "existing_project");
    assert.equal(inspectRes.result.design_dna.existing_design_system.framework, "react");
    assert.equal(inspectRes.result.design_dna.existing_design_system.has_tailwind, true);
    assert.ok(inspectRes.result.design_dna.existing_design_system.detected_fonts.includes("Plus Jakarta Sans"));
    assert.equal(inspectRes.result.design_dna.existing_design_system.css_variables["--brand-accent"], "#0ea5e9");

    // Persist via establish_design_dna and verify brownfield font + precedence remain intact
    const establishedRes = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "establish_design_dna",
      args: {
        notes: "Extend existing Plus Jakarta Sans and sky accent cleanly",
      },
    });
    assert.equal(establishedRes.ok, true);
    assert.equal(establishedRes.result.design_dna.typography.heading_font, "Plus Jakarta Sans");

    // Verify Design DNA persists in service retrieval even without re-scanning workspace
    const persisted = await visualFoundryService.getDesignDna(ownerId, projectId, {
      inspectWorkspace: false,
    });
    assert.equal(persisted.typography.heading_font, "Plus Jakarta Sans");
    assert.equal(persisted.source_precedence, "existing_project");
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});
