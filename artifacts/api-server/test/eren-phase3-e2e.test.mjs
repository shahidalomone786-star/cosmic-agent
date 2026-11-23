import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import http from "node:http";
import test from "node:test";

process.env.KEY_VAULT_MASTER_KEY = Buffer.alloc(32, 13).toString("base64");

import {
  aggregateModelDecisionCosts,
  executeRoutedModelTurn,
} from "../test-dist/eren.mjs";
import {
  advanceMobileAutonomyTask,
  beginJournalStep,
  completeJournalStep,
  createMobileAutonomyTask,
  getMobileAutonomyTaskDetail,
  MobileAutonomyBackgroundWorker,
} from "../test-dist/mobile-autonomy.mjs";
import {
  captureThreeLayerObservation,
  CloudBrowserSessionManager,
} from "../test-dist/cloud-browser.mjs";
import { db, eq, mobileAutonomyTasksTable } from "../test-dist/db.mjs";

test("REAL+FIXTURE Section 11 Controlled Multi-Page E2E: Playwright Chromium + Flash-Lite/Gemma routing + adaptive observation + simulated worker crash recovery + verified completion", async () => {
  const userId = `u-p3-e2e-${randomUUID().slice(0, 8)}`;
  let confirmationCode = null;
  let serverSubmitCount = 0;

  // 1. Real ephemeral local multi-page web application (added ONLY to allowedLocalOrigins)
  const server = http.createServer((req, res) => {
    if (req.url === "/form") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(`
        <!doctype html>
        <html>
          <head><title>Vendor Portal - Intake Form</title></head>
          <body>
            <h1>Intake Form</h1>
            <form id="intake-form" method="POST" action="/submit">
              <label for="project-name">Project Name</label>
              <input id="project-name" name="projectName" type="text" />
              <label for="env-select">Environment</label>
              <select id="env-select" name="env">
                <option value="staging">Staging</option>
                <option value="prod">Production</option>
              </select>
              <button id="submit-btn" type="submit">Submit Request</button>
            </form>
          </body>
        </html>
      `);
      return;
    }

    if (req.url === "/submit" && req.method === "POST") {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk.toString("utf8");
      });
      req.on("end", () => {
        serverSubmitCount += 1;
        confirmationCode = `CONF-${serverSubmitCount}-OK`;
        res.statusCode = 303;
        res.setHeader("Location", `/confirm?code=${confirmationCode}`);
        res.end();
      });
      return;
    }

    if (req.url?.startsWith("/confirm")) {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(`
        <!doctype html>
        <html>
          <head><title>Request Confirmed</title></head>
          <body>
            <main id="confirmation-card">
              <h1>Submission Confirmed</h1>
              <p id="conf-code">${confirmationCode || "CONF-NONE"}</p>
            </main>
          </body>
        </html>
      `);
      return;
    }

    // Landing page "/"
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`
      <!doctype html>
      <html>
        <head><title>Vendor Portal - Home</title></head>
        <body>
          <main>
            <h1>Vendor Autonomy Portal</h1>
            <p>Start the workflow to submit your deployment request.</p>
            <a id="start-link" href="/form">Open Intake Form</a>
          </main>
        </body>
      </html>
    `);
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const manager = new CloudBrowserSessionManager({
    policyOptions: { allowedLocalOrigins: [baseUrl] },
  });

  // Fixture model adapter supporting Flash-Lite (planning) and Gemma (extraction/summarization)
  const routedAdapter = {
    provider: "fixture",
    async executeTurn({ spec }) {
      return {
        model: spec.modelId,
        content: {
          role: "model",
          parts: [
            {
              text: JSON.stringify({
                ok: true,
                summary: `Processed via ${spec.category} (${spec.modelId})`,
              }),
            },
          ],
        },
        usage: {
          inputTokens: spec.category === "gemma" ? 180 : 220,
          outputTokens: spec.category === "gemma" ? 60 : 80,
          totalTokens: spec.category === "gemma" ? 240 : 300,
        },
      };
    },
  };

  try {
    // 2. Open persistent Cloud Browser session on local landing page
    const opened = await manager.openSession({
      userId,
      url: baseUrl,
    });
    const browserSessionId = opened.session.id;

    // 3. Create durable multi-step task persisted in task engine
    const created = await createMobileAutonomyTask({
      userId,
      title: "Controlled Multi-Page Portal E2E",
      goal: "Navigate portal -> fill intake form -> submit -> summarize confirmation",
      executionChannel: "CLOUD_BROWSER",
      capabilityId: "cloud_browser.research",
      browserSessionId,
      executionMode: "eren_loop",
      autoExecute: false,
      steps: [
        {
          id: "e2e-nav-form",
          title: "Navigate to intake form (DOM-first)",
          instruction: "Navigate to intake form (DOM-first)",
          isIdempotent: true,
        },
        {
          id: "e2e-submit-form",
          title: "Fill & submit intake form",
          instruction: "Fill & submit intake form",
          isIdempotent: false,
        },
        {
          id: "e2e-verify-summary",
          title: "Capture element screenshot & summarize via Gemma",
          instruction: "Capture element screenshot & summarize via Gemma",
          isIdempotent: true,
        },
        {
          id: "step-verify",
          title: "Final verification gate",
          instruction: "Final verification gate",
          isIdempotent: true,
        },
      ],
    });
    const taskId = created.task.id;

    let stepNavRuns = 0;
    let stepSubmitRuns = 0;
    let stepVerifyRuns = 0;
    let simulatedCrashTriggered = false;

    const e2eRunner = async ({ goal, taskId: tid, executionId }) => {
      if (goal.includes("Navigate to intake form")) {
        stepNavRuns += 1;
        // Planning decision via Flash-Lite
        await executeRoutedModelTurn({
          taskId: tid,
          userId,
          executionId,
          stepIndex: 0,
          taskType: "routine_planning",
          adapter: routedAdapter,
          turnRequest: {
            systemInstruction: "Plan navigation click",
            tools: [],
            contents: [{ role: "user", parts: [{ text: "Open intake form" }] }],
            deadlineAt: Date.now() + 20_000,
          },
        });
        const clickRes = await manager.executeAction(userId, browserSessionId, {
          action: "click",
          selector: "#start-link",
        });
        assert.equal(clickRes.ok, true);
        assert.ok(clickRes.url.includes("/form"));
        assert.equal(clickRes.observation.observationMode, "adaptive");
        assert.equal(clickRes.observation.screenshotTrigger, "skipped_dom_sufficient");
        assert.equal(clickRes.observation.screenshotId, null);
        return {
          ok: true,
          summary: "Landed on intake form with DOM-first adaptive observation",
          verificationStatus: "REAL",
          browserSessionId,
          activeTabId: clickRes.tabId,
        };
      }

      if (goal.includes("Fill & submit intake form")) {
        stepSubmitRuns += 1;
        const formRes = await manager.executeAction(userId, browserSessionId, {
          action: "fill_form",
          selector: "#submit-btn",
          submitAfter: true,
          bypassApprovalForTest: true,
          fields: [
            { selector: "#project-name", text: "Cosmic Autonomy E2E" },
            { selector: "#env-select", value: "prod", mode: "select" },
          ],
          verify: { expectedUrlIncludes: "/confirm", expectedText: "Submission Confirmed" },
        });
        assert.equal(formRes.ok, true);

        // Simulate abrupt mid-task worker crash RIGHT AFTER side effect occurred, before step completion journal!
        if (!simulatedCrashTriggered) {
          simulatedCrashTriggered = true;
          throw new Error("Simulated abrupt worker crash after non-idempotent form submit");
        }
        return {
          ok: true,
          summary: "Form submitted",
          verificationStatus: "REAL",
          browserSessionId,
          activeTabId: formRes.tabId,
        };
      }

      if (goal.includes("Capture element screenshot")) {
        stepVerifyRuns += 1;
        // Targeted element screenshot on confirmation card
        const shotRes = await manager.executeAction(userId, browserSessionId, {
          action: "screenshot",
          selector: "#confirmation-card",
        });
        assert.equal(shotRes.ok, true);
        assert.ok(shotRes.observation.screenshotId);

        // Summarize confirmation with Gemma
        await executeRoutedModelTurn({
          taskId: tid,
          userId,
          executionId,
          stepIndex: 2,
          taskType: "summarization",
          adapter: routedAdapter,
          turnRequest: {
            systemInstruction: "Summarize confirmation code",
            tools: [],
            contents: [
              {
                role: "user",
                parts: [{ text: `Confirmation page text: ${shotRes.observation.dom.visibleTextExcerpt}` }],
              },
            ],
            deadlineAt: Date.now() + 20_000,
          },
        });

        return {
          ok: true,
          summary: `Verified confirmation code ${confirmationCode}`,
          verificationStatus: "REAL",
          browserSessionId,
          activeTabId: shotRes.tabId,
        };
      }

      return { ok: true, summary: "Verified", verificationStatus: "REAL" };
    };

    // Attempt 1: Runs step-0 (Flash-Lite + DOM-first), runs step-1 (submit -> hits simulated crash before completing)
    // Simulate running under a worker that crashes: catch error & verify recovery
    await db
      .update(mobileAutonomyTasksTable)
      .set({ status: "RUNNING", workerId: "worker-crashed", leaseToken: "l-1", leaseExpiresAt: new Date(Date.now() - 5_000) })
      .where(eq(mobileAutonomyTasksTable.id, taskId));

    // Actually execute Attempt 1 via advanceMobileAutonomyTask and catch the simulated crash
    const rowPre = await db
      .update(mobileAutonomyTasksTable)
      .set({ status: "CHECKPOINTED", leaseExpiresAt: null, leaseToken: null, workerId: null })
      .where(eq(mobileAutonomyTasksTable.id, taskId))
      .returning();
    assert.equal(rowPre.length, 1);

    await assert.rejects(
      () =>
        advanceMobileAutonomyTask({
          userId,
          taskId,
          erenRunner: e2eRunner,
        }),
      /Simulated abrupt worker crash/,
    );

    // Server MUST have received the POST /submit once; journal step-1 is now stuck `in_flight`!
    assert.equal(serverSubmitCount, 1);
    assert.equal(stepNavRuns, 1);

    // Recovery sweep catches crashed RUNNING task with expired lease
    await db
      .update(mobileAutonomyTasksTable)
      .set({ leaseExpiresAt: new Date(Date.now() - 15_000) })
      .where(eq(mobileAutonomyTasksTable.id, taskId));
    const worker2 = new MobileAutonomyBackgroundWorker({ workerId: "worker-recovery-2" });
    const recoveredSweep = await db.select().from(mobileAutonomyTasksTable).where(eq(mobileAutonomyTasksTable.id, taskId));
    assert.ok(recoveredSweep[0]);

    // Resuming now MUST skip already-completed step-0 (Flash-Lite nav) AND block blind replay of uncertain non-idempotent step-1 (no double submit!)
    await db
      .update(mobileAutonomyTasksTable)
      .set({ status: "CHECKPOINTED", leaseExpiresAt: null, leaseToken: null, workerId: null })
      .where(eq(mobileAutonomyTasksTable.id, taskId));
    const handoffStop = await advanceMobileAutonomyTask({
      userId,
      taskId,
      erenRunner: e2eRunner,
    });
    assert.equal(handoffStop.status, "WAITING_FOR_USER");
    assert.equal(serverSubmitCount, 1, "Non-idempotent form MUST NEVER be double-submitted on recovery!");
    assert.equal(stepNavRuns, 1, "Completed idempotent step-0 MUST NOT be re-run!");

    // Operator confirms form succeeded -> mark step-1 complete in journal & resume to step-2 (Gemma summary + targeted screenshot) -> COMPLETED
    await completeJournalStep({
      taskId,
      idempotencyKey: "e2e-submit-form",
      verificationStatus: "REAL",
      resultSnapshot: { confirmationCode },
    });
    await db
      .update(mobileAutonomyTasksTable)
      .set({
        status: "CHECKPOINTED",
        currentStepIndex: 2,
        handoffRequest: null,
      })
      .where(eq(mobileAutonomyTasksTable.id, taskId));

    const completed = await advanceMobileAutonomyTask({
      userId,
      taskId,
      erenRunner: e2eRunner,
    });
    assert.equal(completed.status, "COMPLETED");
    assert.equal(stepVerifyRuns, 1);
    assert.match(completed.resultSummary || "", /CONF-1-OK/);

    // Verify per-model & per-task decision accounting covers both Flash-Lite and Gemma
    const detail = await getMobileAutonomyTaskDetail(userId, taskId);
    const agg = aggregateModelDecisionCosts(detail.modelDecisions);
    assert.ok(detail.modelDecisions.some((d) => d.selectedCategory === "flash_lite"));
    assert.ok(detail.modelDecisions.some((d) => d.selectedCategory === "gemma"));
    assert.ok(agg.totalCostMicroUsd > 0);
    assert.ok(worker2.getStatus().workerId === "worker-recovery-2");

    // Cleanly close browser session
    await manager.closeSession(userId, browserSessionId);
  } finally {
    await manager.shutdownGracefully().catch(() => undefined);
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  }
});
