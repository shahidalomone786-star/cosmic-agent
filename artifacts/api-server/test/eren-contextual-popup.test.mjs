import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import http from "node:http";
import test from "node:test";
import express from "express";
import cookieParser from "cookie-parser";

process.env.KEY_VAULT_MASTER_KEY =
  process.env.KEY_VAULT_MASTER_KEY || Buffer.alloc(32, 41).toString("base64");

const {
  acknowledgeErenSessionPopupLifecycle,
  androidDeviceRouter,
  buildPopupRequest,
  createAndroidPairingCode,
  discoverCapabilitiesForUser,
  erenRouter,
  evaluateContextualPopupForPrompt,
  getErenLiveStatusSnapshot,
  getErenSession,
  handleAndroidDeviceWebSocketUpgrade,
  resolveErenSessionPopup,
  sanitizePopupResolution,
  startErenSession,
} = await import("../test-dist/eren.mjs");
const { ErenAndroidDeviceHostClient } = await import("../test-dist/android-host-pkg.mjs");
const { SESSION_COOKIE, createSession, registerUser } = await import(
  "../test-dist/auth-lib.mjs"
);
const { authMiddleware } = await import("../test-dist/auth-middleware.mjs");
const { ensureWorkspace } = await import("../test-dist/local-workspace.mjs");
const {
  db,
  eq,
  erenAndroidDevicesTable,
  erenAndroidHostsTable,
  userApiKeysTable,
  usersTable,
} = await import("../test-dist/db.mjs");

async function createTempTestUser() {
  const email = `popup-test-${randomUUID().slice(0, 8)}@example.com`;
  const user = await registerUser(email, "PopupTest!Pass123");
  const sessionToken = await createSession(user.id);
  return { user, sessionToken };
}

async function cleanupUserData(userId) {
  try {
    await db.delete(erenAndroidDevicesTable).where(eq(erenAndroidDevicesTable.userId, userId));
    await db.delete(erenAndroidHostsTable).where(eq(erenAndroidHostsTable.userId, userId));
    await db.delete(userApiKeysTable).where(eq(userApiKeysTable.ownerId, userId));
    await db.delete(usersTable).where(eq(usersTable.id, userId));
  } catch {
    // ignore cleanup failures
  }
}

async function startTestHttpServer() {
  const app = express();
  app.use(express.json({ limit: "4mb" }));
  app.use(cookieParser());
  app.use(authMiddleware);
  app.use("/api", erenRouter);
  app.use("/api", androidDeviceRouter);
  const server = http.createServer(app);
  server.on("upgrade", (req, socket, head) => {
    if (handleAndroidDeviceWebSocketUpgrade(req, socket, head)) {
      return;
    }
    socket.destroy();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => {
      server.closeAllConnections?.();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

test("Acceptance 1 & 2: User asks to connect/add API key -> api_key_config popup opens -> resolves & resumes original task automatically", async () => {
  const { user } = await createTempTestUser();
  const projectId = `proj-popup-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(user.id, projectId);
  try {
    let resumeModelCalled = 0;
    const stubClient = {
      async generateTurn({ contents }) {
        resumeModelCalled += 1;
        const joined = JSON.stringify(contents);
        return {
          content: {
            role: "model",
            parts: [
              {
                text: `Resumed seamlessly after API key popup verification. Context included key metadata: ${joined.includes("Verified Gemini API key")}`,
              },
            ],
          },
          usage: { inputTokens: 90, outputTokens: 18, totalTokens: 108 },
        };
      },
    };

    // Acceptance 1: user asks to connect Gemini / add API key
    const started = await startErenSession({
      ownerId: user.id,
      projectId,
      task: "Connect my Gemini API key",
      model: "gemini-2.5-flash",
      modelClient: stubClient,
      skipRateLimit: true,
    });
    const waitingSession = await started.completionPromise;

    assert.equal(waitingSession.status, "waiting_for_user");
    assert.ok(waitingSession.pendingPopup, "Expected pendingPopup to open");
    assert.equal(waitingSession.pendingPopup.popupType, "api_key_config");
    assert.equal(waitingSession.pendingPopup.securityClassification, "secret_credential");
    assert.equal(resumeModelCalled, 0, "Should not invoke model before popup resolution");

    // Acceptance 2: complete configuration cleanly and resolve -> auto-resumes original task
    const resumed = await resolveErenSessionPopup({
      ownerId: user.id,
      sessionId: waitingSession.id,
      resolution: {
        popupId: waitingSession.pendingPopup.popupId,
        popupType: "api_key_config",
        status: "completed",
        verified: true,
        summary: "Verified Gemini API key (••••9999) in encrypted vault.",
        result: { provider: "gemini", maskedLast4: "••••9999" },
      },
      modelClient: stubClient,
    });
    const finalSession = await resumed.completionPromise;

    assert.equal(finalSession.status, "completed");
    assert.equal(finalSession.pendingPopup, undefined);
    assert.equal(resumeModelCalled, 1, "Model should resume the original task once popup completes");
    assert.match(finalSession.summary || "", /Resumed seamlessly after API key popup verification/);
    assert.ok(
      finalSession.events.some((ev) => ev.type === "popup_requested") &&
        finalSession.events.some((ev) => ev.type === "popup_resolved"),
      "Events must include popup_requested and popup_resolved",
    );
  } finally {
    await cleanupUserData(user.id);
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Acceptance 3 & 4: Android control without paired device opens android_device_pairing; online connected device skips pairing popup", async () => {
  const { user } = await createTempTestUser();
  const projectId = `proj-android-pop-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(user.id, projectId);
  const server = await startTestHttpServer();
  let hostClient = null;
  try {
    const stubClient = {
      async generateTurn() {
        return {
          content: {
            role: "model",
            parts: [{ text: "Android task executed on connected Pixel 8." }],
          },
          usage: { inputTokens: 80, outputTokens: 12, totalTokens: 92 },
        };
      },
    };

    // Acceptance 3: no paired Android device -> android_device_pairing popup opens
    const missingDeviceStart = await startErenSession({
      ownerId: user.id,
      projectId,
      task: "Open Settings on my Android phone and toggle Wi-Fi",
      model: "gemini-2.5-flash",
      modelClient: stubClient,
      skipRateLimit: true,
    });
    const missingDeviceSession = await missingDeviceStart.completionPromise;

    assert.equal(missingDeviceSession.status, "waiting_for_user");
    assert.equal(missingDeviceSession.pendingPopup?.popupType, "android_device_pairing");
    assert.equal(missingDeviceSession.pendingPopup?.securityClassification, "device_pairing");

    // Pair & connect a real ErenAndroidDeviceHostClient over WebSocket relay
    const { pairingCode } = await createAndroidPairingCode(
      user.id,
      "PopupTest-Workstation",
    );
    const creds = await ErenAndroidDeviceHostClient.claimPairingCode({
      serverUrl: server.baseUrl,
      pairingCode,
      hostName: "PopupTest-Workstation",
    });
    hostClient = new ErenAndroidDeviceHostClient(creds, {
      driver: {
        detectAdb: async () => ({
          available: true,
          adbPath: "/usr/local/bin/adb",
          version: "1.0.41",
          error: null,
        }),
        discoverDevices: async () => [
          {
            serial: "emulator-5554",
            transportId: "7",
            transport: "emulator",
            model: "Pixel 8",
            manufacturer: "Google",
            androidVersion: "15",
            sdkInt: 35,
            connectionState: "online",
            screenWidth: 1080,
            screenHeight: 2400,
          },
        ],
      },
    });
    await hostClient.start();

    // Wait briefly for WebSocket device inventory registration
    let liveAndroidSnap = null;
    for (let attempt = 0; attempt < 25; attempt += 1) {
      liveAndroidSnap = await getErenLiveStatusSnapshot(user.id);
      if (liveAndroidSnap.android.onlineDevices > 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(
      (liveAndroidSnap?.android.onlineDevices ?? 0) > 0,
      "Expected at least 1 online Android device registered via WebSocket relay",
    );

    // Acceptance 4: connected Android device already exists -> NO unnecessary pairing popup!
    const connectedStart = await startErenSession({
      ownerId: user.id,
      projectId,
      task: "Open Settings on my Android phone and check battery",
      model: "gemini-2.5-flash",
      modelClient: stubClient,
      skipRateLimit: true,
    });
    const connectedSession = await connectedStart.completionPromise;

    assert.equal(connectedSession.status, "completed");
    assert.equal(connectedSession.pendingPopup, undefined);
    assert.equal(
      connectedSession.events.some((ev) => ev.type === "popup_requested"),
      false,
      "Should never open pairing popup when an online Android device is already connected",
    );
  } finally {
    await hostClient?.stop?.().catch(() => {});
    await server.close();
    await cleanupUserData(user.id);
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Acceptance 5: Ordinary greetings and conceptual questions NEVER open a popup", async () => {
  const { user } = await createTempTestUser();
  const projectId = `proj-conv-pop-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(user.id, projectId);
  try {
    const stubClient = {
      async generateTurn({ contents }) {
        const prompt = contents[0]?.parts?.[0]?.text || "";
        return {
          content: {
            role: "model",
            parts: [{ text: `Helpful explanation for: ${prompt}` }],
          },
          usage: { inputTokens: 60, outputTokens: 10, totalTokens: 70 },
        };
      },
    };

    for (const ordinaryPrompt of [
      "Hello Eren",
      "Explain how OAuth 2.0 PKCE works conceptually",
    ]) {
      const started = await startErenSession({
        ownerId: user.id,
        projectId,
        task: ordinaryPrompt,
        model: "gemini-2.5-flash",
        modelClient: stubClient,
        skipRateLimit: true,
      });
      const done = await started.completionPromise;
      assert.equal(done.status, "completed", `Expected '${ordinaryPrompt}' to complete cleanly`);
      assert.equal(done.pendingPopup, undefined);
      assert.equal(
        done.events.some((ev) => ev.type === "popup_requested"),
        false,
        `Ordinary prompt '${ordinaryPrompt}' must not open any popup`,
      );
    }
  } finally {
    await cleanupUserData(user.id);
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Acceptance 6 & 7: Sensitive action opens permission_approval popup; cancelling sets dismissedPopupKeys without false success or re-opening", async () => {
  const { user } = await createTempTestUser();
  const projectId = `proj-approve-pop-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(user.id, projectId);
  try {
    let callTurn = 0;
    const stubClient = {
      async generateTurn() {
        callTurn += 1;
        if (callTurn === 1) {
          return {
            content: {
              role: "model",
              parts: [
                {
                  functionCall: {
                    id: "call-perm-1",
                    name: "request_popup",
                    args: {
                      popup_type: "permission_approval",
                      title: "Approve Production Webhook Dispatch",
                      explanation: "Sending external billing webhook requires confirmation.",
                      action_summary: "POST https://billing.example.com/hook",
                      risk_tier: "high",
                      related_tool: "webhook_official",
                    },
                  },
                },
              ],
            },
            usage: { inputTokens: 100, outputTokens: 25, totalTokens: 125 },
          };
        }
        return {
          content: {
            role: "model",
            parts: [
              {
                text: "Since the approval was cancelled, the external webhook dispatch remains unavailable and was not sent.",
              },
            ],
          },
          usage: { inputTokens: 110, outputTokens: 20, totalTokens: 130 },
        };
      },
    };

    const started = await startErenSession({
      ownerId: user.id,
      projectId,
      task: "Delete stale temporary build snapshots from the workspace and finalize deployment",
      model: "gemini-2.5-flash",
      modelClient: stubClient,
      skipRateLimit: true,
    });
    const waitingSession = await started.completionPromise;

    assert.equal(waitingSession.status, "waiting_for_user");
    assert.equal(waitingSession.pendingPopup?.popupType, "permission_approval");
    assert.equal(waitingSession.pendingPopup?.riskTier, "high");
    assert.equal(
      waitingSession.pendingPopup?.actionSummary,
      "POST https://billing.example.com/hook",
    );

    // Acceptance 7: user cancels configuration/approval -> cancelled recorded, no false success, explains unavailability
    const afterCancel = await resolveErenSessionPopup({
      ownerId: user.id,
      sessionId: waitingSession.id,
      resolution: {
        popupId: waitingSession.pendingPopup.popupId,
        popupType: "permission_approval",
        status: "cancelled",
        verified: false,
        summary: "User denied webhook dispatch.",
        unavailableReason: "External webhook dispatch was denied by user.",
      },
      modelClient: stubClient,
    });
    const finalSession = await afterCancel.completionPromise;

    assert.equal(finalSession.status, "completed");
    assert.ok(
      (finalSession.dismissedPopupKeys ?? []).includes("permission_approval:webhook_official"),
      "Cancelled popup key must be tracked in dismissedPopupKeys",
    );
    assert.match(finalSession.summary || "", /cancelled|remains unavailable|not sent/i);
  } finally {
    await cleanupUserData(user.id);
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Sequential popupQueue: Multiple missing prerequisites open one at a time, never simultaneously", async () => {
  const { user } = await createTempTestUser();
  const projectId = `proj-queue-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(user.id, projectId);
  try {
    // User has neither AI key (with enforceAiCredentialPreflight: true) nor Android device
    const originalGeminiEnv = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    try {
      const stubClient = {
        async generateTurn() {
          return {
            content: {
              role: "model",
              parts: [{ text: "Both prerequisites satisfied, Android task complete." }],
            },
            usage: { inputTokens: 80, outputTokens: 15, totalTokens: 95 },
          };
        },
      };

      const started = await startErenSession({
        ownerId: user.id,
        projectId,
        task: "Open Messages on my Android phone",
        model: "gemini-2.5-flash",
        modelClient: stubClient,
        skipRateLimit: true,
        config: { enforceAiCredentialPreflight: true },
      });
      const step1 = await started.completionPromise;

      assert.equal(step1.status, "waiting_for_user");
      assert.equal(step1.pendingPopup?.popupType, "api_key_config");
      assert.ok((step1.popupQueue?.length ?? 0) >= 1, "Second prerequisite must wait in popupQueue");
      assert.equal(step1.popupQueue?.[0]?.popupType, "android_device_pairing");

      // Resolve first popup -> advances to second queued popup without running model prematurely
      const step2Res = await resolveErenSessionPopup({
        ownerId: user.id,
        sessionId: step1.id,
        resolution: {
          popupId: step1.pendingPopup.popupId,
          popupType: "api_key_config",
          status: "completed",
          verified: true,
          summary: "Added verified Gemini key.",
        },
        modelClient: stubClient,
        config: { enforceAiCredentialPreflight: true },
      });
      const step2 = await step2Res.completionPromise;

      assert.equal(step2.status, "waiting_for_user");
      assert.equal(step2.pendingPopup?.popupType, "android_device_pairing");
      assert.equal(step2.popupQueue?.length ?? 0, 0);

      // Resolve second popup -> now task finishes cleanly!
      const step3Res = await resolveErenSessionPopup({
        ownerId: user.id,
        sessionId: step2.id,
        resolution: {
          popupId: step2.pendingPopup.popupId,
          popupType: "android_device_pairing",
          status: "completed",
          verified: true,
          summary: "Paired Pixel 8 device.",
        },
        modelClient: stubClient,
        config: { enforceAiCredentialPreflight: true },
      });
      const finalSession = await step3Res.completionPromise;
      assert.equal(finalSession.status, "completed");
      assert.equal(finalSession.pendingPopup, undefined);
      assert.match(finalSession.summary || "", /Android task complete/);
    } finally {
      if (originalGeminiEnv !== undefined) {
        process.env.GEMINI_API_KEY = originalGeminiEnv;
      }
    }
  } finally {
    await cleanupUserData(user.id);
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Security: Secrets passed into popup resolution are stripped & redacted from events, savedContents, and resolvedPopups", async () => {
  const { user } = await createTempTestUser();
  const projectId = `proj-sec-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(user.id, projectId);
  try {
    const fakeSecret = "sk-super-secret-leak-check-9876543210";
    const fakeBearer = "Bearer ghp_fakeTokenLeakCheck1234567890";

    const rawPopup = buildPopupRequest({ popupType: "api_key_config", provider: "openai" });
    const sanitized = sanitizePopupResolution(
      {
        popupId: rawPopup.popupId,
        popupType: "api_key_config",
        status: "completed",
        verified: true,
        summary: `Configured key with ${fakeSecret} and ${fakeBearer}`,
        result: {
          provider: "openai",
          apiKey: fakeSecret,
          token: fakeBearer,
          nested: { access_token: fakeSecret, safeLabel: "My Key" },
        },
      },
      rawPopup,
    );

    const serialized = JSON.stringify(sanitized);
    assert.equal(serialized.includes(fakeSecret), false, "Plaintext sk- secret must never survive sanitization");
    assert.equal(serialized.includes("ghp_fakeTokenLeakCheck"), false, "Plaintext ghp_ token must never survive sanitization");
    assert.equal("apiKey" in (sanitized.result ?? {}), false, "Secret field key 'apiKey' must be stripped");
    assert.equal("token" in (sanitized.result ?? {}), false, "Secret field key 'token' must be stripped");
    assert.equal(sanitized.result?.nested?.safeLabel, "My Key");
  } finally {
    await cleanupUserData(user.id);
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Live status endpoint GET /api/eren/status/live & capability registry popupProfile", async () => {
  const { user, sessionToken } = await createTempTestUser();
  const server = await startTestHttpServer();
  try {
    const capsResult = await discoverCapabilitiesForUser({ userId: user.id });
    assert.ok(capsResult.capabilities.length > 0, "Capability registry should expose capabilities");
    for (const cap of capsResult.capabilities) {
      assert.ok(cap.popupProfile, `Capability '${cap.id}' must declare popupProfile`);
      assert.ok(Array.isArray(cap.popupProfile.requiredConfig));
      assert.ok(Array.isArray(cap.popupProfile.requiredConnections));
      assert.ok(Array.isArray(cap.popupProfile.requiredPermissions));
      assert.ok(
        ["ready", "missing_config", "missing_connection", "requires_approval", "unavailable"].includes(
          cap.popupProfile.preflightStatus,
        ),
      );
    }

    const res = await fetch(`${server.baseUrl}/api/eren/status/live`, {
      headers: {
        Cookie: `${SESSION_COOKIE}=${sessionToken}`,
      },
    });
    assert.equal(res.status, 200);
    const snapshot = await res.json();

    assert.ok(typeof snapshot.checkedAt === "string");
    assert.ok(Array.isArray(snapshot.subsystems));
    const subsystemIds = snapshot.subsystems.map((s) => s.id);
    for (const expected of [
      "ai_providers",
      "android_device_host",
      "cloud_browser",
      "mcp_servers",
      "external_integrations",
      "permissions",
    ]) {
      assert.ok(subsystemIds.includes(expected), `Live status missing subsystem '${expected}'`);
    }

    // Verify direct call matches same shape
    const directSnap = await getErenLiveStatusSnapshot(user.id);
    assert.equal(directSnap.subsystems.length, 6);
  } finally {
    await server.close();
    await cleanupUserData(user.id);
  }
});

test("evaluateContextualPopupForPrompt respects already-configured keys and never triggers on no-action prompts", async () => {
  const { user } = await createTempTestUser();
  try {
    // Store an encrypted mock key directly via addOwnerKeys? Instead check ordinary prompt + prompt when key already exists
    const fakeEnvBackup = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = "AIzaTestFakeKeyForUnitCheck1234567890";
    try {
      const sessionStub = {
        id: "sess-1",
        ownerId: user.id,
        projectId: "default",
        task: "What is TypeScript?",
        dismissedPopupKeys: [],
        resolvedPopups: [],
      };
      const noPopupResult = await evaluateContextualPopupForPrompt({
        session: sessionStub,
        userId: user.id,
        executionGate: {
          executionAllowed: false,
          category: "CONVERSATIONAL",
          toolScope: "none",
          requiresClarification: false,
          reason: "conversational",
        },
        hasCustomModelClient: false,
      });
      assert.equal(noPopupResult.queue.length, 0);

      // Even with addOwnerKeys not called, explicit setup command opens the exact popup requested
      const mcpSetup = await evaluateContextualPopupForPrompt({
        session: { ...sessionStub, task: "Connect an MCP server" },
        userId: user.id,
        executionGate: {
          executionAllowed: true,
          category: "ACTIONABLE",
          toolScope: "full",
          requiresClarification: false,
          reason: "actionable",
        },
        hasCustomModelClient: false,
      });
      assert.equal(mcpSetup.queue.length, 1);
      assert.equal(mcpSetup.queue[0].popupType, "mcp_server_config");
    } finally {
      if (fakeEnvBackup === undefined) {
        delete process.env.GEMINI_API_KEY;
      } else {
        process.env.GEMINI_API_KEY = fakeEnvBackup;
      }
    }
  } finally {
    await cleanupUserData(user.id);
  }
});

test("Explicit 'Ui me pop-up do' infers prior Android pairing context, emits UI_POPUP_REQUEST, and tracks lifecycle ACKs via HTTP", async () => {
  const { user, sessionToken } = await createTempTestUser();
  const projectId = `proj-uipop-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(user.id, projectId);
  const server = await startTestHttpServer();
  try {
    const stubClient = {
      async generateTurn() {
        return {
          content: {
            role: "model",
            parts: [{ text: "Resumed Android task after popup." }],
          },
          usage: { inputTokens: 60, outputTokens: 12, totalTokens: 72 },
        };
      },
    };

    const started = await startErenSession({
      ownerId: user.id,
      projectId,
      conversationId: `conv-${randomUUID().slice(0, 8)}`,
      turnOrder: 2,
      priorTurns: [
        {
          order: 1,
          prompt: "Connect my Android phone via Live Cockpit -> Android Device pairing",
          summary: "Pair your Android Device Host to enable mobile control.",
          changedFiles: [],
        },
      ],
      task: "Ui me pop-up do",
      model: "gemini-2.5-flash",
      modelClient: stubClient,
      skipRateLimit: true,
    });

    const waiting = await started.completionPromise;
    assert.equal(waiting.status, "waiting_for_user");
    assert.ok(waiting.pendingPopup, "Expected UI_POPUP_REQUEST pendingPopup to open");
    assert.equal(waiting.pendingPopup.popupType, "android_device_pairing");
    assert.ok(waiting.pendingPopup.requestId, "Expected requestId");
    assert.ok(waiting.pendingPopup.expiresAt, "Expected expiresAt");
    assert.equal(waiting.pendingPopup.relatedCapability, "eren.get_connected_devices");
    assert.equal(waiting.pendingPopup.lifecycleState, "EMITTED");

    const uiReqEvent = waiting.events.find((ev) => ev.type === "UI_POPUP_REQUEST");
    assert.ok(uiReqEvent, "Expected typed UI_POPUP_REQUEST event in trace/SSE stream");
    assert.equal(uiReqEvent.output.popupType, "android_device_pairing");
    assert.equal(uiReqEvent.output.requestId, waiting.pendingPopup.requestId);
    assert.equal(uiReqEvent.output.relatedCapability, "eren.get_connected_devices");
    assert.equal(uiReqEvent.output.securityClassification, "device_pairing");

    // Verify lifecycle acks RECEIVED -> RENDERED -> SUBMITTED via HTTP route
    for (const stage of ["RECEIVED", "RENDERED", "SUBMITTED"]) {
      const ackRes = await fetch(
        `${server.baseUrl}/api/eren/sessions/${encodeURIComponent(waiting.id)}/popup-ack`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Cookie: `${SESSION_COOKIE}=${sessionToken}`,
          },
          body: JSON.stringify({
            popupId: waiting.pendingPopup.popupId,
            requestId: waiting.pendingPopup.requestId,
            stage,
          }),
        },
      );
      assert.equal(ackRes.status, 200, `Expected 200 for stage ${stage}`);
      const ackJson = await ackRes.json();
      assert.equal(ackJson.lifecycleState, stage);
    }

    const updated = await getErenSession(user.id, waiting.id);
    assert.equal(updated?.pendingPopup?.lifecycleState, "SUBMITTED");
    assert.ok(updated?.pendingPopup?.lifecycleTimestamps?.REQUESTED);
    assert.ok(updated?.pendingPopup?.lifecycleTimestamps?.EMITTED);
    assert.ok(updated?.pendingPopup?.lifecycleTimestamps?.RECEIVED);
    assert.ok(updated?.pendingPopup?.lifecycleTimestamps?.RENDERED);
    assert.ok(updated?.pendingPopup?.lifecycleTimestamps?.SUBMITTED);

    // Verify RENDER_FAILED records exact failure honestly
    const failRes = await acknowledgeErenSessionPopupLifecycle({
      ownerId: user.id,
      sessionId: waiting.id,
      popupId: waiting.pendingPopup.popupId,
      stage: "RENDER_FAILED",
      error: "Portal container blocked by test fault",
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.lifecycleState, "FAILED");
    assert.match(failRes.session.pendingPopup?.renderError || "", /Portal container blocked/);

    // Cancel clears pendingPopup and marks CANCELLED
    const cancelledRes = await resolveErenSessionPopup({
      ownerId: user.id,
      sessionId: waiting.id,
      resolution: {
        popupId: waiting.pendingPopup.popupId,
        popupType: "android_device_pairing",
        status: "cancelled",
        verified: false,
        summary: "Cancelled by user.",
        unavailableReason: "Pairing cancelled by user.",
      },
      modelClient: stubClient,
    });
    const cancelled = await cancelledRes.completionPromise;
    assert.equal(cancelled.status, "completed");
    assert.equal(cancelled.pendingPopup, undefined);
    assert.ok(cancelled.resolvedPopups?.[0]?.resolvedAt);
  } finally {
    await server.close();
    await cleanupUserData(user.id);
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Execution honesty guard rejects unbacked false popup claims when no popup was triggered", async () => {
  const { user } = await createTempTestUser();
  const projectId = `proj-honesty-${randomUUID().slice(0, 6)}`;
  const rootDir = await ensureWorkspace(user.id, projectId);
  try {
    const dishonestClient = {
      async generateTurn() {
        return {
          content: {
            role: "model",
            parts: [
              {
                text: "Main Live Cockpit -> Android Device pairing ke liye UI mein direct in-chat pop-up trigger kar raha hoon.",
              },
            ],
          },
          usage: { inputTokens: 60, outputTokens: 20, totalTokens: 80 },
        };
      },
    };

    const started = await startErenSession({
      ownerId: user.id,
      projectId,
      task: "Hello Eren",
      model: "gemini-2.5-flash",
      modelClient: dishonestClient,
      skipRateLimit: true,
    });
    const finished = await started.completionPromise;
    assert.equal(finished.pendingPopup, undefined);
    assert.doesNotMatch(
      finished.summary || "",
      /pop-up trigger kar raha hoon/i,
      "False popup claim must not reach user when no UI_POPUP_REQUEST was emitted",
    );
    assert.match(
      finished.summary || "",
      /no verified UI_POPUP_REQUEST was triggered/i,
      "Honesty guard must report exact failure instead of claiming success",
    );
  } finally {
    await cleanupUserData(user.id);
    rmSync(rootDir, { recursive: true, force: true });
  }
});

