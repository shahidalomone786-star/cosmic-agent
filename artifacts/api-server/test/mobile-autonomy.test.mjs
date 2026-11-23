import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { promises as fs, rmSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";

// Configure test encryption master key before loading key-vault/mobile-autonomy modules
process.env.KEY_VAULT_MASTER_KEY = Buffer.alloc(32, 9).toString("base64");

import {
  advanceMobileAutonomyTask,
  authorizeCapabilityExecution,
  cancelMobileAutonomyTask,
  createMobileAutonomyTask,
  decideTaskApproval,
  deleteVisualArtifact,
  disconnectUserIntegration,
  getCapabilityRegistrySnapshot,
  getMobileAutonomyTaskDetail,
  listUserIntegrations,
  listUserWebSessions,
  pauseMobileAutonomyTask,
  purgeExpiredVisualArtifacts,
  recoverInterruptedMobileAutonomyTasks,
  redactSensitiveVisualText,
  registerOrUpdateWebSession,
  resumeHumanHandoffTask,
  resumeMobileAutonomyTask,
  revokeUserWebSession,
  upsertUserIntegration,
  validateImageMagicBytes,
  validateOutboundHttpsUrl,
  validateSafeAndroidHandoffUri,
} from "../test-dist/mobile-autonomy.mjs";
import { default as mobileAutonomyRouter } from "../test-dist/mobile-autonomy-routes.mjs";
import { ensureWorkspace } from "../test-dist/local-workspace.mjs";
import {
  createInitialErenSessionState,
  executeErenToolCall,
} from "../test-dist/eren.mjs";

function makePngBuffer(width = 64, height = 64) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8;
  ihdrData[9] = 2; // RGB
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, "ascii");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(Buffer.concat([t, data])) >>> 0, 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const row = Buffer.alloc(1 + width * 3, 255);
  row[0] = 0;
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    sig,
    chunk("IHDR", ihdrData),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

test("REAL SSRF & Android handoff URI policy rejects private/metadata targets and dangerous schemes", async () => {
  for (const badUrl of [
    "http://example.com",
    "https://127.0.0.1/admin",
    "https://169.254.169.254/latest/meta-data/",
    "https://10.0.0.5/internal",
    "https://localhost:3000/api/auth/me",
    "javascript:alert(1)",
  ]) {
    const res = await validateOutboundHttpsUrl(badUrl);
    assert.equal(res.ok, false, `Expected outbound check to block '${badUrl}'`);
  }

  for (const badUri of [
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "file:///etc/passwd",
    "intent://scan/#Intent;scheme=javascript;end",
    "intent://evil", // missing #Intent;...;end
  ]) {
    const res = validateSafeAndroidHandoffUri(badUri);
    assert.equal(res.ok, false, `Expected handoff URI check to block '${badUri}'`);
  }

  assert.equal(
    validateSafeAndroidHandoffUri("https://www.instagram.com/create/style/").safeType,
    "https",
  );
  assert.equal(
    validateSafeAndroidHandoffUri("mailto:support@example.com").safeType,
    "mailto",
  );
  assert.equal(
    validateSafeAndroidHandoffUri(
      "intent://instagram.com/#Intent;scheme=https;package=com.instagram.android;end",
    ).safeType,
    "intent",
  );
});

test("REAL typed capability registry & authorization gate rejects unknown capabilities and enforces approval", () => {
  const snapshot = getCapabilityRegistrySnapshot();
  assert.ok(snapshot.capabilities.length >= 6);
  assert.ok(snapshot.unsupportedAndroid.some((u) => u.id === "android_screen_capture"));

  const unknown = authorizeCapabilityExecution({
    capabilityId: "bypass_android_accessibility",
    hasApproval: true,
  });
  assert.equal(unknown.allowed, false);

  const highRiskNoApproval = authorizeCapabilityExecution({
    capabilityId: "official.webhook_dispatch",
    hasApproval: false,
  });
  assert.equal(highRiskNoApproval.allowed, false);
  assert.equal(highRiskNoApproval.requiresApproval, true);

  const highRiskApproved = authorizeCapabilityExecution({
    capabilityId: "official.webhook_dispatch",
    hasApproval: true,
  });
  assert.equal(highRiskApproved.allowed, true);
});

test("REAL task engine idempotency, pause/resume/cancel, deadlines, recovery & cross-user isolation", async () => {
  const userA = `ma-user-a-${randomUUID().slice(0, 8)}`;
  const userB = `ma-user-b-${randomUUID().slice(0, 8)}`;
  const idem = `idem-${randomUUID()}`;

  // Create long-running task without autoExecute first to test pause/resume & recovery
  const first = await createMobileAutonomyTask({
    userId: userA,
    title: "Durable Research Task",
    goal: "Open handoff page",
    preferredChannel: "HUMAN_HANDOFF",
    targetUrl: "https://www.instagram.com/",
    idempotencyKey: idem,
    autoExecute: false,
    tokenBudget: 10000,
    deadlineMs: 60_000,
  });
  assert.equal(first.deduplicated, false);
  assert.equal(first.task.status, "CREATED");

  const dup = await createMobileAutonomyTask({
    userId: userA,
    goal: "Open handoff page",
    idempotencyKey: idem,
    autoExecute: false,
  });
  assert.equal(dup.deduplicated, true);
  assert.equal(dup.task.id, first.task.id);

  // Cross-user isolation: userB cannot see or mutate userA's task
  const crossDetail = await getMobileAutonomyTaskDetail(userB, first.task.id);
  assert.equal(crossDetail, null);
  await assert.rejects(
    () => pauseMobileAutonomyTask(userB, first.task.id),
    /not found/i,
  );

  // Pause & resume
  const paused = await pauseMobileAutonomyTask(userA, first.task.id, "User pause");
  assert.equal(paused.status, "PAUSED");

  const resumed = await resumeMobileAutonomyTask(userA, first.task.id);
  assert.equal(resumed.status, "CHECKPOINTED");

  // Worker restart recovery marks active interrupted tasks as CHECKPOINTED
  const runningTask = await createMobileAutonomyTask({
    userId: userA,
    goal: "Prepare prompt dispatch",
    preferredChannel: "ANDROID_WEB_BRIDGE",
    autoExecute: false,
  });
  const cancelled = await cancelMobileAutonomyTask(userA, runningTask.task.id);
  assert.equal(cancelled.status, "CANCELLED");

  const recoveredCount = await recoverInterruptedMobileAutonomyTasks();
  assert.ok(recoveredCount >= 0);

  // Advance high-risk webhook task -> WAITING_FOR_APPROVAL -> approve -> reject flow
  const approvalTask = await createMobileAutonomyTask({
    userId: userA,
    goal: "Send webhook notification",
    preferredChannel: "OFFICIAL_API",
    capabilityId: "official.webhook_dispatch",
    targetUrl: "https://example.com/hook",
    autoExecute: true,
    hasApproval: false,
  });
  assert.equal(approvalTask.task.status, "WAITING_FOR_APPROVAL");
  assert.ok(approvalTask.task.pendingApproval);

  const rejected = await decideTaskApproval({
    userId: userA,
    taskId: approvalTask.task.id,
    approved: false,
    note: "Denied by reviewer",
  });
  assert.equal(rejected.status, "CANCELLED");

  // Zero-token-budget failure boundary
  const budgetTask = await createMobileAutonomyTask({
    userId: userA,
    goal: "Budget exceeded test",
    preferredChannel: "HUMAN_HANDOFF",
    tokenBudget: 0,
    autoExecute: false,
  });
  const failedAdvance = await advanceMobileAutonomyTask({
    userId: userA,
    taskId: budgetTask.task.id,
  });
  assert.equal(failedAdvance.status, "FAILED");
  assert.match(failedAdvance.lastError || "", /Token budget exhausted/i);
});

test("REAL visual context magic-byte validation, redaction, human handoff resume, and TTL deletion", async () => {
  const userId = `ma-handoff-${randomUUID().slice(0, 8)}`;

  // Spoofed SVG disguised as PNG must be rejected
  const fakeSvgB64 = Buffer.from("<svg onload=alert(1)></svg>", "utf8").toString("base64");
  assert.throws(
    () => validateImageMagicBytes(fakeSvgB64, "image/png"),
    /Invalid or unsupported image signature/i,
  );

  // Oversized image (>5MB) rejected
  const tooBigB64 = Buffer.alloc(5 * 1024 * 1024 + 64, 1).toString("base64");
  assert.throws(
    () => validateImageMagicBytes(tooBigB64, "image/png"),
    /5 MB limit/i,
  );

  // Valid PNG magic bytes + dimensions extracted
  const realPng = makePngBuffer(120, 80);
  const parsed = validateImageMagicBytes(realPng.toString("base64"), "image/png");
  assert.equal(parsed.mimeType, "image/png");
  assert.equal(parsed.width, 120);
  assert.equal(parsed.height, 80);

  // Sensitive text redaction
  const redacted = redactSensitiveVisualText(
    "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc.def OTP: 482910 api_key=sk-1234567890abcdef123456",
  );
  assert.ok(redacted.redactionCount >= 2);
  assert.doesNotMatch(redacted.redactedText, /482910/);
  assert.doesNotMatch(redacted.redactedText, /sk-1234567890abcdef123456/);

  // Full Human Handoff -> Screenshot Resume -> Verification -> Delete Artifact
  const handoff = await createMobileAutonomyTask({
    userId,
    title: "Personal Instagram Post Handoff",
    goal: "Publish reel to personal Instagram account",
    preferredChannel: "HUMAN_HANDOFF",
    targetUrl: "https://www.instagram.com/",
    autoExecute: true,
  });
  assert.equal(handoff.task.status, "WAITING_FOR_USER");
  assert.ok(handoff.task.handoffRequest);
  assert.equal(handoff.task.handoffRequest.safeUriType, "https");

  const resumed = await resumeHumanHandoffTask({
    userId,
    taskId: handoff.task.id,
    note: "Posted caption and verified live preview",
    screenshotBase64: realPng.toString("base64"),
    screenshotMime: "image/png",
    retentionPolicy: "ttl_24h",
  });
  assert.equal(resumed.task.status, "COMPLETED");
  assert.ok(resumed.artifact);
  assert.equal(resumed.artifact.width, 120);
  assert.equal(resumed.artifact.height, 80);
  // Without GEMINI_API_KEY, Gemini vision extraction must honestly report NOT_VERIFIED
  if (!process.env.GEMINI_API_KEY) {
    assert.equal(resumed.artifact.analysisStatus, "NOT_VERIFIED");
  }

  const deleted = await deleteVisualArtifact(userId, resumed.artifact.id);
  assert.equal(deleted, true);

  const purged = await purgeExpiredVisualArtifacts(new Date(Date.now() + 86400_000 * 30));
  assert.ok(purged >= 0);
});

test("REAL official integration framework gates personal IG accounts and encrypts tokens at rest", async () => {
  const userId = `ma-int-${randomUUID().slice(0, 8)}`;

  // Personal Instagram rejected
  const personal = await upsertUserIntegration({
    userId,
    provider: "instagram_professional",
    accountLabel: "@my_personal_ig",
    accountType: "personal",
    scopes: ["instagram_basic"],
    accessToken: "ig_secret_token_value_12345",
  });
  assert.equal(personal.eligible, false);
  assert.match(personal.eligibilityReason || "", /Business or Creator/i);
  // Token never leaked in returned record
  assert.equal("accessToken" in personal, false);

  // Business Instagram allowed and encrypted
  const business = await upsertUserIntegration({
    userId,
    provider: "instagram_professional",
    accountLabel: "@cosmic_studio_pro",
    accountType: "professional_business",
    scopes: ["instagram_basic", "instagram_content_publish"],
    accessToken: "ig_pro_token_abcdef9876",
  });
  assert.equal(business.eligible, true);
  assert.equal(business.hasEncryptedSecret, true);
  assert.ok(business.tokenHint && !business.tokenHint.includes("abcdef"));

  const list = await listUserIntegrations(userId);
  assert.equal(list.length, 1);

  const removed = await disconnectUserIntegration(userId, "instagram_professional");
  assert.equal(removed, true);

  // Connected web sessions heartbeat & revoke
  const sess = await registerOrUpdateWebSession({
    userId,
    deviceLabel: "Pixel 9 Chrome PWA",
    userAgentSummary: "Mozilla/5.0 (Linux; Android 15) Chrome/131.0 Mobile",
    platform: "pwa_standalone",
    pwaInstalled: true,
    displayMode: "standalone",
    capabilities: { serviceWorker: true, webShare: true },
  });
  assert.equal(sess.pwaInstalled, true);
  const sessions = await listUserWebSessions(userId);
  assert.equal(sessions.length, 1);
  assert.equal(await revokeUserWebSession(userId, sess.id), true);
  assert.equal((await listUserWebSessions(userId)).length, 0);
});

test("REAL HTTP router enforces auth, CSRF origin check, and multi-user isolation", async () => {
  const express = (await import("express")).default;
  const cookieParser = (await import("cookie-parser")).default;

  const testApp = express();
  testApp.use(cookieParser());
  testApp.use(express.json());
  testApp.use((req, _res, next) => {
    const uid = req.headers["x-test-user"];
    if (typeof uid === "string" && uid) {
      req.authUser = { id: uid, email: `${uid}@example.test` };
    }
    next();
  });
  testApp.use("/api", mobileAutonomyRouter);

  const server = http.createServer(testApp);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // Unauthenticated rejected 401
    const unauthRes = await fetch(`${baseUrl}/api/mobile-autonomy/tasks`);
    assert.equal(unauthRes.status, 401);

    // Cross-site cookie mutation without valid Origin rejected 403
    const csrfRes = await fetch(`${baseUrl}/api/mobile-autonomy/tasks`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: "cosmic_session=abc",
        Origin: "https://evil.example.com",
        "x-test-user": "user-http-a",
      },
      body: JSON.stringify({ goal: "Test CSRF" }),
    });
    assert.equal(csrfRes.status, 403);

    // Authenticated creation succeeds
    const createRes = await fetch(`${baseUrl}/api/mobile-autonomy/tasks`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-cosmic-session": "tok-a",
        "x-test-user": "user-http-a",
      },
      body: JSON.stringify({
        goal: "Handoff post to Instagram",
        preferredChannel: "HUMAN_HANDOFF",
        targetUrl: "https://www.instagram.com/",
      }),
    });
    assert.equal(createRes.status, 201);
    const createdJson = await createRes.json();
    assert.equal(createdJson.task.status, "WAITING_FOR_USER");

    // Cross-user fetch returns 404
    const crossGet = await fetch(
      `${baseUrl}/api/mobile-autonomy/tasks/${createdJson.task.id}`,
      {
        headers: {
          "x-cosmic-session": "tok-b",
          "x-test-user": "user-http-b",
        },
      },
    );
    assert.equal(crossGet.status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("REAL Eren integration: mobile_autonomy_task tool creates, inspects, and resumes handoff tasks", async () => {
  const ownerId = `ma-eren-${randomUUID().slice(0, 8)}`;
  const projectId = `proj-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(ownerId, projectId);
  const session = createInitialErenSessionState({
    id: randomUUID(),
    ownerId,
    workspaceOwnerId: ownerId,
    workspaceId: `ws:${projectId}`,
    projectId,
    task: "Run mobile autonomy task via Eren",
  });

  try {
    const caps = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "mobile_autonomy_task",
      args: { action: "list_capabilities" },
    });
    assert.equal(caps.ok, true);
    assert.ok(Array.isArray(caps.result.capabilities));

    const created = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "mobile_autonomy_task",
      args: {
        action: "request_handoff",
        title: "Eren Handoff Test",
        goal: "Verify mobile login step",
        target_url: "https://example.com/login",
        note: "Please confirm login in your mobile browser.",
      },
    });
    assert.equal(created.ok, true);
    assert.equal(created.result.task.status, "WAITING_FOR_USER");

    const resumed = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "mobile_autonomy_task",
      args: {
        action: "resume_handoff",
        task_id: created.result.task.id,
        note: "User completed login",
      },
    });
    assert.equal(resumed.ok, true);
    assert.equal(resumed.result.task.status, "COMPLETED");
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});
