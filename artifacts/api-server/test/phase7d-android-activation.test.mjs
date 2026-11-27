import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import cookieParser from "cookie-parser";
import express from "express";
import WebSocket from "ws";

const testWorkspaceRoot = await fs.mkdtemp(path.join(tmpdir(), "eren-p7d-android-"));
process.env.COSMIC_WORKSPACE_ROOT = testWorkspaceRoot;
process.env.KEY_VAULT_MASTER_KEY =
  process.env.KEY_VAULT_MASTER_KEY || Buffer.alloc(32, 23).toString("base64");

const {
  EREN_ANDROID_TOOL_NAMES,
  EREN_FUNCTION_DECLARATIONS,
  EREN_SYSTEM_PROMPT,
  androidDeviceRouter,
  clearMemoryErenSessionForTest,
  createInitialErenSessionState,
  createSyntheticPngBuffer,
  evaluateErenExecutionGate,
  executeErenToolCall,
  handleAndroidDeviceWebSocketUpgrade,
  planAndroidStepWithErenModelRouter,
  planIntentToWorkflow,
  resolveAndroidDeviceSelectionForUser,
  runErenLoop,
  startErenSession,
} = await import("../test-dist/eren.mjs");

const {
  selectUnifiedErenEnvironment,
} = await import("../test-dist/mobile-autonomy.mjs");

const {
  ErenAndroidDeviceHostClient,
} = await import("../test-dist/android-host-pkg.mjs");

const {
  SESSION_COOKIE,
  createSession,
  registerUser,
} = await import("../test-dist/auth-lib.mjs");
const { authMiddleware } = await import("../test-dist/auth-middleware.mjs");
const { ensureWorkspace } = await import("../test-dist/local-workspace.mjs");

after(async () => {
  await fs.rm(testWorkspaceRoot, { recursive: true, force: true });
});

function makeTestPng({ width = 100, height = 200, bgGray = 240, rect = null } = {}) {
  return createSyntheticPngBuffer(
    width,
    height,
    { r: bgGray, g: bgGray, b: bgGray },
    rect
      ? {
          x: rect.x1,
          y: rect.y1,
          w: Math.max(1, rect.x2 - rect.x1 + 1),
          h: Math.max(1, rect.y2 - rect.y1 + 1),
          r: rect.gray ?? 40,
          g: rect.gray ?? 40,
          b: rect.gray ?? 40,
        }
      : undefined,
  );
}

async function startAndroidTestServer() {
  const app = express();
  app.use(express.json({ limit: "8mb" }));
  app.use(cookieParser());
  app.use(authMiddleware);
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
    wsBaseUrl: `ws://127.0.0.1:${addr.port}`,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

async function pairAndStartHost({ baseUrl, userToken, hostName, driver }) {
  const pairRes = await fetch(`${baseUrl}/api/eren/android/hosts/pair`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: `${SESSION_COOKIE}=${userToken}`,
    },
    body: JSON.stringify({ hostNameHint: hostName }),
  });
  assert.equal(pairRes.status, 201);
  const { pairingCode } = await pairRes.json();

  const creds = await ErenAndroidDeviceHostClient.claimPairingCode({
    serverUrl: baseUrl,
    pairingCode,
    hostName,
  });

  const hostClient = new ErenAndroidDeviceHostClient(creds, { driver });
  await hostClient.start();
  await new Promise((r) => setTimeout(r, 90));
  return { creds, hostClient };
}

test("REAL Phase 7D Test A: All 16 native Android tools exposed, categorical denial removed, and 'Hi, kaise ho?' stays conversational (tools=[])", async () => {
  const expectedTools = [
    "get_connected_devices",
    "get_device_status",
    "get_device_screenshot",
    "open_app",
    "tap",
    "long_press",
    "swipe",
    "scroll",
    "type_text",
    "press_back",
    "press_home",
    "press_enter",
    "wait_for_screen",
    "inspect_screen",
    "execute_android_action",
    "verify_android_action",
  ];

  const declaredNames = new Set(EREN_FUNCTION_DECLARATIONS.map((d) => d.name));
  for (const name of expectedTools) {
    assert.ok(EREN_ANDROID_TOOL_NAMES.has(name), `Missing '${name}' in EREN_ANDROID_TOOL_NAMES`);
    assert.ok(declaredNames.has(name), `Missing '${name}' in EREN_FUNCTION_DECLARATIONS`);
  }

  // Root-cause check: categorical APK/physical phone denial removed, Phase 7 protections kept
  assert.doesNotMatch(EREN_SYSTEM_PROMPT, /no native Android APK/i);
  assert.match(EREN_SYSTEM_PROMPT, /16C\. ANDROID DEVICE HOST \(ARTEMIS\)/);
  assert.match(EREN_SYSTEM_PROMPT, /16F\. UNIFIED NATIVE VISUAL CONTROL/);
  assert.match(EREN_SYSTEM_PROMPT, /get_connected_devices/);

  const ownerId = `p7d-a-${randomUUID().slice(0, 6)}`;
  const projectId = `proj-a-${randomUUID().slice(0, 6)}`;
  await ensureWorkspace(ownerId, projectId);

  for (const prompt of ["Hi, kaise ho?", "Hello Eren", "Kaise ho bhai?"]) {
    const gate = evaluateErenExecutionGate(prompt);
    assert.equal(gate.executionAllowed, false, `Expected executionAllowed=false for "${prompt}"`);
    assert.equal(gate.toolScope, "none");
    assert.equal(gate.targetSurface, "none");

    let seenTools = null;
    const started = await startErenSession({
      ownerId,
      projectId,
      task: prompt,
      model: "gemini-3.5-flash-lite",
      skipRateLimit: true,
      config: { disableAutoMemory: true },
      modelClient: {
        async generateTurn({ tools }) {
          seenTools = tools;
          return {
            content: { role: "model", parts: [{ text: "Main theek hoon! Aap bataiye kya madad karoon?" }] },
            usage: { inputTokens: 50, outputTokens: 15, totalTokens: 65 },
          };
        },
      },
    });
    const finished = await started.completionPromise;
    assert.equal(finished.status, "completed");
    assert.deepEqual(seenTools, [], `Expected tools=[] for "${prompt}"`);
    clearMemoryErenSessionForTest(finished.id);
  }
});

test("REAL+FIXTURE Phase 7D Test B, C, D, E, F, G, H, I: Complete E2E Android execution under Eren (paired open_app, visual search, Instagram Anshuu login->disambiguate->approval->send->verify, multi-device, unpaired honesty, WS live cockpit, vision escalation, user isolation)", async () => {
  const srv = await startAndroidTestServer();
  let hostClient = null;
  let liveWs = null;
  try {

  const alice = await registerUser(`p7d-alice-${randomUUID().slice(0, 6)}@example.com`, "StrongTestPass123!");
  const bob = await registerUser(`p7d-bob-${randomUUID().slice(0, 6)}@example.com`, "StrongTestPass123!");
  const aliceToken = await createSession(alice.id);
  const projectId = `proj-p7d-${randomUUID().slice(0, 6)}`;
  const bobProjectId = `proj-p7d-bob-${randomUUID().slice(0, 6)}`;
  await ensureWorkspace(alice.id, projectId);
  await ensureWorkspace(bob.id, bobProjectId);

  // --- TEST F: UNPAIRED / OFFLINE HONESTY ---
  {
    const unpairedPlan = await planIntentToWorkflow({
      userId: alice.id,
      prompt: "Mere phone mein Instagram kholo.",
    });
    assert.equal(unpairedPlan.ambiguity.suggestedUnifiedEnvironment, "ANDROID_DEVICE_HOST");
    assert.equal(unpairedPlan.ambiguity.status, "requires_auth");
    assert.match(unpairedPlan.ambiguity.clarifyingQuestion ?? "", /Android Device Host|pair/i);

    const session = createInitialErenSessionState({
      id: `sess-unpaired-${randomUUID().slice(0, 6)}`,
      ownerId: alice.id,
      workspaceOwnerId: alice.id,
      projectId,
      task: "Mere phone mein Instagram kholo.",
    });
    const devsRes = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "get_connected_devices",
      args: {},
    });
    assert.equal(devsRes.ok, true);
    assert.equal(devsRes.result.devices.length, 0);
    assert.equal(devsRes.result.hasOnlineDevice, false);

    const openUnpaired = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName: "open_app",
      args: { package_name: "Instagram" },
    });
    assert.equal(openUnpaired.ok, false);
    assert.equal(openUnpaired.result.errorCode, "NO_ANDROID_DEVICE_CONNECTED");
  }

  // Stateful mock driver simulating real phone screens across Launcher -> Chrome Search -> Instagram (Login -> Search -> Multi-Match -> DM Chat -> Sent)
  let screenState = "launcher";
  let foregroundPackage = "com.google.android.apps.nexuslauncher";
  let typedQuery = "";
  let sentDmText = "";
  let twoDevices = true;

  const screenPngs = {
    launcher: makeTestPng({ bgGray: 245, rect: { x1: 10, y1: 40, x2: 45, y2: 75, gray: 20 } }),
    ig_login: makeTestPng({ bgGray: 245, rect: { x1: 15, y1: 50, x2: 85, y2: 140, gray: 60 } }),
    ig_home: makeTestPng({ bgGray: 245, rect: { x1: 10, y1: 30, x2: 90, y2: 165, gray: 95 } }),
    ig_search_results: makeTestPng({ bgGray: 245, rect: { x1: 12, y1: 60, x2: 88, y2: 145, gray: 130 } }),
    ig_chat_draft: makeTestPng({ bgGray: 245, rect: { x1: 10, y1: 110, x2: 90, y2: 175, gray: 155 } }),
    ig_chat_sent: makeTestPng({ bgGray: 245, rect: { x1: 12, y1: 85, x2: 88, y2: 175, gray: 25 } }),
    chrome_home: makeTestPng({ bgGray: 245, rect: { x1: 10, y1: 45, x2: 90, y2: 90, gray: 175 } }),
    chrome_results: makeTestPng({ bgGray: 245, rect: { x1: 10, y1: 35, x2: 90, y2: 175, gray: 45 } }),
  };

  function getScreenSnapshot(serial) {
    const base = {
      backend: "accessibility_helper",
      serial,
      screen: { width: 100, height: 200 },
      foregroundPackage,
      foregroundActivity: `${foregroundPackage}/.MainActivity`,
      screenshotMimeType: "image/png",
    };

    if (screenState === "ig_login") {
      return {
        ...base,
        screenshotBase64: screenPngs.ig_login.toString("base64"),
        elements: [
          { index: 0, text: "Log in to Instagram", contentDesc: "Log in", resourceId: "com.instagram.android:id/login_btn", className: "android.widget.Button", clickable: true, enabled: true, visible: true, bounds: { left: 15, top: 70, right: 85, bottom: 105 } },
          { index: 1, text: "Username, email or mobile number", contentDesc: "Username", resourceId: "com.instagram.android:id/login_username", className: "android.widget.EditText", clickable: true, editable: true, enabled: true, visible: true, bounds: { left: 15, top: 45, right: 85, bottom: 65 } },
        ],
      };
    }

    if (screenState === "ig_home") {
      return {
        ...base,
        screenshotBase64: screenPngs.ig_home.toString("base64"),
        elements: [
          { index: 0, text: "Search and explore", contentDesc: "Search", resourceId: "com.instagram.android:id/search_tab", className: "android.widget.Button", clickable: true, enabled: true, visible: true, bounds: { left: 20, top: 150, right: 45, bottom: 175 } },
          { index: 1, text: "Direct messages", contentDesc: "Messages", resourceId: "com.instagram.android:id/dm_inbox", className: "android.widget.Button", clickable: true, enabled: true, visible: true, bounds: { left: 70, top: 25, right: 95, bottom: 45 } },
        ],
      };
    }

    if (screenState === "ig_search_results") {
      return {
        ...base,
        screenshotBase64: screenPngs.ig_search_results.toString("base64"),
        elements: [
          { index: 0, text: "@anshuu.dev — Anshuu Sharma", contentDesc: "Profile @anshuu.dev", resourceId: "com.instagram.android:id/row_0", className: "android.widget.LinearLayout", clickable: true, enabled: true, visible: true, bounds: { left: 10, top: 55, right: 90, bottom: 90 } },
          { index: 1, text: "@anshuu_photography — Anshuu Verma", contentDesc: "Profile @anshuu_photography", resourceId: "com.instagram.android:id/row_1", className: "android.widget.LinearLayout", clickable: true, enabled: true, visible: true, bounds: { left: 10, top: 95, right: 90, bottom: 130 } },
        ],
      };
    }

    if (screenState === "ig_chat_draft") {
      return {
        ...base,
        screenshotBase64: screenPngs.ig_chat_draft.toString("base64"),
        elements: [
          { index: 0, text: "@anshuu.dev", contentDesc: "Conversation header", resourceId: "com.instagram.android:id/thread_title", className: "android.widget.TextView", clickable: false, enabled: true, visible: true, bounds: { left: 10, top: 25, right: 80, bottom: 45 } },
          { index: 1, text: typedQuery || "Message...", contentDesc: "Message input", resourceId: "com.instagram.android:id/row_thread_composer_edittext", className: "android.widget.EditText", clickable: true, editable: true, enabled: true, visible: true, bounds: { left: 10, top: 145, right: 70, bottom: 175 } },
          { index: 2, text: "Send", contentDesc: "Send message button", resourceId: "com.instagram.android:id/row_thread_composer_button_send", className: "android.widget.Button", clickable: true, enabled: true, visible: true, bounds: { left: 72, top: 145, right: 95, bottom: 175 } },
        ],
      };
    }

    if (screenState === "ig_chat_sent") {
      return {
        ...base,
        screenshotBase64: screenPngs.ig_chat_sent.toString("base64"),
        elements: [
          { index: 0, text: "@anshuu.dev", contentDesc: "Conversation header", resourceId: "com.instagram.android:id/thread_title", className: "android.widget.TextView", clickable: false, enabled: true, visible: true, bounds: { left: 10, top: 25, right: 80, bottom: 45 } },
          { index: 1, text: sentDmText || "Hi Anshuu", contentDesc: "Sent DM bubble", resourceId: "com.instagram.android:id/message_text", className: "android.widget.TextView", clickable: false, enabled: true, visible: true, bounds: { left: 20, top: 90, right: 90, bottom: 120 } },
        ],
      };
    }

    if (screenState === "chrome_home") {
      return {
        ...base,
        screenshotBase64: screenPngs.chrome_home.toString("base64"),
        elements: [
          { index: 0, text: "Search or type web address", contentDesc: "Search box", resourceId: "com.android.chrome:id/search_box_text", className: "android.widget.EditText", clickable: true, editable: true, enabled: true, visible: true, bounds: { left: 10, top: 45, right: 90, bottom: 75 } },
        ],
      };
    }

    if (screenState === "chrome_results") {
      return {
        ...base,
        screenshotBase64: screenPngs.chrome_results.toString("base64"),
        elements: [
          { index: 0, text: "Black Hole Images — Google Search", contentDesc: "Black Hole Images header", resourceId: "com.android.chrome:id/results_header", className: "android.widget.TextView", clickable: false, enabled: true, visible: true, bounds: { left: 10, top: 40, right: 90, bottom: 70 } },
          { index: 1, text: "M87 Black Hole NASA Image", contentDesc: "Image card 1", resourceId: "com.android.chrome:id/img_card_1", className: "android.widget.ImageView", clickable: true, enabled: true, visible: true, bounds: { left: 10, top: 80, right: 48, bottom: 145 } },
        ],
      };
    }

    return {
      ...base,
      screenshotBase64: screenPngs.launcher.toString("base64"),
      elements: [
        { index: 0, text: "Instagram", contentDesc: "Instagram app icon", resourceId: "com.launcher:id/ig", className: "android.widget.TextView", clickable: true, enabled: true, visible: true, bounds: { left: 10, top: 40, right: 40, bottom: 70 } },
        { index: 1, text: "Chrome", contentDesc: "Chrome app icon", resourceId: "com.launcher:id/chrome", className: "android.widget.TextView", clickable: true, enabled: true, visible: true, bounds: { left: 50, top: 40, right: 80, bottom: 70 } },
      ],
    };
  }

  const pairedHost = await pairAndStartHost({
    baseUrl: srv.baseUrl,
    userToken: aliceToken,
    hostName: "Alice-Workstation",
    driver: {
      detectAdb: async () => ({ available: true, adbPath: "/usr/bin/adb", version: "1.0.41", error: null }),
      discoverDevices: async () =>
        twoDevices
          ? [
              { serial: "PIXEL8-01", transportId: "1", transport: "usb", model: "Pixel 8 Pro", manufacturer: "Google", androidVersion: "14", sdkInt: 34, connectionState: "online", screenWidth: 100, screenHeight: 200 },
              { serial: "GALAXY24-02", transportId: "2", transport: "usb", model: "Galaxy S24", manufacturer: "Samsung", androidVersion: "14", sdkInt: 34, connectionState: "online", screenWidth: 100, screenHeight: 200 },
            ]
          : [
              { serial: "PIXEL8-01", transportId: "1", transport: "usb", model: "Pixel 8 Pro", manufacturer: "Google", androidVersion: "14", sdkInt: 34, connectionState: "online", screenWidth: 100, screenHeight: 200 },
            ],
      diagnose: async () => ({ verdict: "ready", checkedAt: new Date().toISOString(), probes: [] }),
      installHelper: async () => ({ installed: true, enabled: true, protocolVersion: 2 }),
      observe: async (serial) => getScreenSnapshot(serial),
      act: async (_serial, payload) => {
        if (payload.action === "app_launch") {
          foregroundPackage = String(payload.packageName || "com.instagram.android");
          if (foregroundPackage === "com.instagram.android") {
            screenState = screenState === "ig_home" ? "ig_home" : "ig_login";
          } else if (foregroundPackage === "com.android.chrome") {
            screenState = "chrome_home";
          }
        } else if (payload.action === "type_text") {
          typedQuery = String(payload.text || "");
          if (screenState === "ig_home" && typedQuery.toLowerCase().includes("anshuu")) {
            screenState = "ig_search_results";
          } else if (foregroundPackage === "com.android.chrome" && typedQuery.toLowerCase().includes("black hole")) {
            screenState = "chrome_results";
          }
        } else if (payload.action === "click") {
          if (screenState === "ig_search_results") {
            screenState = "ig_chat_draft";
          } else if (screenState === "ig_chat_draft") {
            sentDmText = typedQuery || "Hi Anshuu, nice to meet you!";
            screenState = "ig_chat_sent";
          }
        } else if (payload.action === "keyboard_action" && payload.key === "ENTER") {
          if (foregroundPackage === "com.android.chrome") {
            screenState = "chrome_results";
          }
        } else if (payload.action === "home") {
          foregroundPackage = "com.google.android.apps.nexuslauncher";
          screenState = "launcher";
        }
        return { ok: true, backend: "accessibility_helper" };
      },
    },
  });
  hostClient = pairedHost.hostClient;

  // --- TEST E: MULTIPLE DEVICES REQUIRE USER SELECTION ---
  const session = createInitialErenSessionState({
    id: `sess-p7d-${randomUUID().slice(0, 6)}`,
    ownerId: alice.id,
    workspaceOwnerId: alice.id,
    projectId,
    task: "Mere phone mein Instagram kholo.",
  });

  const multiSelection = await resolveAndroidDeviceSelectionForUser(alice.id);
  assert.equal(multiSelection.requiresSelection, true);
  assert.equal(multiSelection.onlineDevices.length, 2);

  const openMulti = await executeErenToolCall({
    session,
    readSet: new Set(),
    toolName: "open_app",
    args: { package_name: "Instagram" },
  });
  assert.equal(openMulti.ok, false);
  assert.equal(openMulti.result.errorCode, "MULTIPLE_ANDROID_DEVICES");
  assert.equal(openMulti.result.requiresSelection, true);

  // Select Pixel 8 Pro explicitly
  const pixelDev = multiSelection.onlineDevices.find((d) => d.serial === "PIXEL8-01");
  assert.ok(pixelDev);
  const selRes = await fetch(`${srv.baseUrl}/api/eren/android/devices/${pixelDev.id}/select`, {
    method: "POST",
    headers: { Cookie: `${SESSION_COOKIE}=${aliceToken}` },
  });
  assert.equal(selRes.status, 200);

  // Subscribe Live Cockpit WebSocket (Test I)
  const liveMessages = [];
  liveWs = new WebSocket(
    `${srv.wsBaseUrl}/api/eren/android/devices/${pixelDev.id}/live-stream?sessionToken=${encodeURIComponent(aliceToken)}`,
  );
  await new Promise((resolve, reject) => {
    liveWs.once("open", resolve);
    liveWs.once("error", reject);
  });
  liveWs.on("message", (buf) => liveMessages.push(JSON.parse(buf.toString("utf8"))));

  // --- TEST H: SECURITY ISOLATION (User B cannot access Alice's device) ---
  const bobSession = createInitialErenSessionState({
    id: `sess-bob-${randomUUID().slice(0, 6)}`,
    ownerId: bob.id,
    workspaceOwnerId: bob.id,
    projectId: bobProjectId,
    task: "Mere phone mein Instagram kholo.",
  });
  const bobAttempt = await executeErenToolCall({
    session: bobSession,
    readSet: new Set(),
    toolName: "open_app",
    args: { device_id: pixelDev.id, app: "Instagram" },
  });
  assert.equal(bobAttempt.ok, false);
  assert.equal(bobAttempt.result.errorCode, "NO_ANDROID_DEVICE_CONNECTED");

  // --- TEST B: "Mere phone mein Instagram kholo." -> ANDROID_DEVICE_HOST + open_app + PNG + verify ---
  const igGate = evaluateErenExecutionGate("Mere phone mein Instagram kholo.");
  assert.equal(igGate.executionAllowed, true);
  assert.equal(igGate.targetSurface, "android_device");
  assert.equal(igGate.isExplicitAndroidDeviceRequest, true);

  const igPlan = await planIntentToWorkflow({
    userId: alice.id,
    prompt: "Mere phone mein Instagram kholo.",
  });
  assert.equal(igPlan.policy.preferredChannel, "ANDROID_DEVICE_HOST");
  assert.equal(igPlan.ambiguity.status, "clear");
  assert.equal(igPlan.policy.selectedModelCategory, "vision");

  const unifiedSelection = await selectUnifiedErenEnvironment({
    userId: alice.id,
    goal: "Mere phone mein Instagram kholo.",
  });
  assert.equal(unifiedSelection.selectedUnifiedEnvironment, "ANDROID_DEVICE_HOST");

  const openIgRes = await executeErenToolCall({
    session,
    readSet: new Set(),
    toolName: "open_app",
    args: { app: "Instagram" },
  });
  assert.equal(openIgRes.ok, true);
  assert.equal(openIgRes.result.afterObservation.foregroundPackage, "com.instagram.android");
  assert.equal(openIgRes.result.verificationStatus, "REAL");
  assert.ok((openIgRes.media?.length ?? 0) >= 1, "open_app must attach PNG screenshot for Vision Gemini");

  const verifyIg = await executeErenToolCall({
    session,
    readSet: new Set(),
    toolName: "verify_android_action",
    args: { expected_package: "Instagram", expected_change: false },
  });
  assert.equal(verifyIg.ok, true);
  assert.equal(verifyIg.result.verified, true);

  // --- TEST D STEP 1: Login Wall Detection -> Human Handoff ---
  const inspectLogin = await executeErenToolCall({
    session,
    readSet: new Set(),
    toolName: "inspect_screen",
    args: {},
  });
  assert.equal(inspectLogin.ok, true);
  assert.equal(inspectLogin.result.observation.requiresLoginOrAuth, true);
  assert.ok(inspectLogin.result.observation.loginSignals.length >= 1);

  // Simulate human completing login on device, then Eren observes authenticated Instagram home screen
  screenState = "ig_home";
  const inspectHome = await executeErenToolCall({
    session,
    readSet: new Set(),
    toolName: "inspect_screen",
    args: {},
  });
  assert.equal(inspectHome.ok, true);
  assert.equal(inspectHome.result.observation.requiresLoginOrAuth, false);

  // --- TEST D STEP 2: Search "Anshuu" -> Multiple Matching Accounts -> Clarify ---
  const searchType = await executeErenToolCall({
    session,
    readSet: new Set(),
    toolName: "type_text",
    args: {
      observation_id: inspectHome.result.observation.observationId,
      element_index: 0,
      text: "Anshuu",
      submit_enter: false,
    },
  });
  assert.equal(searchType.ok, true);
  const candidates = searchType.result.afterObservation?.elements ?? [];
  assert.ok(candidates.some((c) => c.text.includes("@anshuu.dev")));
  assert.ok(candidates.some((c) => c.text.includes("@anshuu_photography")));

  // --- TEST D STEP 3: Intent Routing for "Instagram mein Anshuu ko message bhejo aur apna introduction do." ---
  const dmPlan = await planIntentToWorkflow({
    userId: alice.id,
    prompt: "Instagram mein Anshuu ko message bhejo aur apna introduction do.",
  });
  assert.equal(dmPlan.policy.preferredChannel, "ANDROID_DEVICE_HOST");
  assert.equal(dmPlan.policy.requiresApproval, true);
  assert.equal(dmPlan.ambiguity.status, "clear");

  // User picks @anshuu.dev -> tap candidate 0
  const openThread = await executeErenToolCall({
    session,
    readSet: new Set(),
    toolName: "tap",
    args: {
      observation_id: searchType.result.afterObservation.observationId,
      element_index: 0,
    },
  });
  assert.equal(openThread.ok, true);
  assert.equal(openThread.result.afterObservation.foregroundPackage, "com.instagram.android");

  // Draft intro text in message input
  const draftIntro = await executeErenToolCall({
    session,
    readSet: new Set(),
    toolName: "type_text",
    args: {
      observation_id: openThread.result.afterObservation.observationId,
      element_index: 1,
      text: "Hi Anshuu, main Shahid ka AI assistant Eren hoon.",
    },
  });
  assert.equal(draftIntro.ok, true);

  // Attempt to tap Send (element 2) -> MUST pause with parameter-bound approval!
  const sendBlocked = await executeErenToolCall({
    session,
    readSet: new Set(),
    toolName: "tap",
    args: {
      observation_id: draftIntro.result.afterObservation.observationId,
      element_index: 2,
      sensitive_category: "send_message",
    },
  });
  assert.equal(sendBlocked.ok, false);
  assert.equal(sendBlocked.result.requiresApproval, true);
  assert.ok(sendBlocked.result.approvalId);
  assert.ok(sendBlocked.result.paramsHash);

  // Security guard check: approving wrong/mutated hash MUST fail
  const tamperedApprove = await fetch(
    `${srv.baseUrl}/api/eren/android/approvals/${sendBlocked.result.approvalId}/decide`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: `${SESSION_COOKIE}=${aliceToken}`,
      },
      body: JSON.stringify({
        decision: "approved",
        expectedParamsHash: "0000000000000000000000000000000000000000000000000000000000000000",
      }),
    },
  );
  assert.equal(tamperedApprove.status, 400);

  // Approve exact paramsHash
  const approveRes = await fetch(
    `${srv.baseUrl}/api/eren/android/approvals/${sendBlocked.result.approvalId}/decide`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: `${SESSION_COOKIE}=${aliceToken}`,
      },
      body: JSON.stringify({
        decision: "approved",
        expectedParamsHash: sendBlocked.result.paramsHash,
      }),
    },
  );
  assert.equal(approveRes.status, 200);

  // Re-execute Send tap with approval_id -> succeeds & verifies DM sent on screen!
  const sendOk = await executeErenToolCall({
    session,
    readSet: new Set(),
    toolName: "tap",
    args: {
      observation_id: draftIntro.result.afterObservation.observationId,
      element_index: 2,
      sensitive_category: "send_message",
      approval_id: sendBlocked.result.approvalId,
    },
  });
  assert.equal(sendOk.ok, true);
  assert.equal(sendOk.result.verificationStatus, "REAL");

  const verifySent = await executeErenToolCall({
    session,
    readSet: new Set(),
    toolName: "verify_android_action",
    args: {
      expected_package: "Instagram",
      expected_text: "Shahid ka AI assistant",
      expected_change: false,
    },
  });
  assert.equal(verifySent.ok, true);
  assert.equal(verifySent.result.verified, true);

  // --- TEST C: VISUAL SEARCH ("Google par black hole images search karo.") & EXTRA NATIVE TOOLS ---
  const goHome = await executeErenToolCall({
    session,
    readSet: new Set(),
    toolName: "press_home",
    args: {},
  });
  assert.equal(goHome.ok, true);

  const openChrome = await executeErenToolCall({
    session,
    readSet: new Set(),
    toolName: "open_app",
    args: { app: "Chrome" },
  });
  assert.equal(openChrome.ok, true);

  const searchBlackHole = await executeErenToolCall({
    session,
    readSet: new Set(),
    toolName: "type_text",
    args: {
      observation_id: openChrome.result.afterObservation.observationId,
      element_index: 0,
      text: "black hole images",
      submit_enter: true,
    },
  });
  assert.equal(searchBlackHole.ok, true);

  const waitResults = await executeErenToolCall({
    session,
    readSet: new Set(),
    toolName: "wait_for_screen",
    args: { expected_text: "Black Hole Images", timeout_ms: 1500 },
  });
  assert.equal(waitResults.ok, true);
  assert.equal(waitResults.result.matched, true);

  // Exercise remaining native Android tools: swipe, scroll, long_press, press_back, press_enter, get_device_status, get_device_screenshot, execute_android_action
  for (const [toolName, args] of [
    ["get_device_status", {}],
    ["get_device_screenshot", {}],
    ["scroll", { direction: "down" }],
    ["swipe", { start_x: 500, start_y: 750, end_x: 500, end_y: 250, duration_ms: 280 }],
    ["long_press", { x: 280, y: 560 }],
    ["press_enter", {}],
    ["press_back", {}],
    ["execute_android_action", { action: "keyboard_action", key: "ENTER" }],
  ]) {
    const r = await executeErenToolCall({
      session,
      readSet: new Set(),
      toolName,
      args,
    });
    assert.equal(r.ok, true, `Tool ${toolName} failed: ${JSON.stringify(r.result)}`);
  }

  // --- TEST G: GEMMA -> VISION GEMINI AUTOMATIC ESCALATION ON ANDROID_DEVICE_HOST ---
  const androidLoopSession = createInitialErenSessionState({
    id: `sess-vis-${randomUUID().slice(0, 6)}`,
    ownerId: alice.id,
    workspaceOwnerId: alice.id,
    projectId,
    task: "Mere phone mein Instagram kholo.",
    model: "gemma-4-31b-it",
  });
  let modelUsedForAndroid = "";
  try {
    const finished = await runErenLoop({
      session: androidLoopSession,
      config: { disableAutoMemory: true, enableModelRouting: true },
      modelClient: {
        async generateTurn({ model, tools }) {
          modelUsedForAndroid = model;
          const toolNames = (tools ?? []).flatMap((group) =>
            (group.functionDeclarations ?? []).map((d) => d.name),
          );
          assert.ok(toolNames.includes("open_app"), "Eren Android session must expose open_app");
          assert.ok(toolNames.includes("tap"), "Eren Android session must expose tap");
          return {
            content: { role: "model", parts: [{ text: "Instagram phone par khol diya hai." }] },
            usage: { inputTokens: 60, outputTokens: 20, totalTokens: 80 },
          };
        },
      },
    });
    assert.equal(finished.status, "completed");
    assert.doesNotMatch(modelUsedForAndroid, /gemma/i, "Android visual automation must never route to Gemma");
  } finally {
    clearMemoryErenSessionForTest(androidLoopSession.id);
  }

  const adapterRoute = await planAndroidStepWithErenModelRouter({
    userId: alice.id,
    taskId: "task-p7d-check",
    goal: "Check visual grounding routing",
    observation: {
      observationId: "aobs-check",
      deviceId: pixelDev.id,
      userId: alice.id,
      backend: "accessibility_helper",
      screen: { width: 100, height: 200 },
      foregroundPackage: "com.instagram.android",
      foregroundActivity: "com.instagram.android/.MainActivity",
      elements: [],
      indexedHierarchyText: "",
      screenshotBase64: screenPngs.ig_home.toString("base64"),
      screenshotMimeType: "image/png",
      screenshotSha256: "abc",
      capturedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 15_000).toISOString(),
      verificationStatus: "REAL",
    },
  });
  assert.equal(adapterRoute.modelCategory, "vision");
  assert.equal(adapterRoute.visionVerified, true);

  // --- TEST I: LIVE COCKPIT WEBSOCKET STREAM RECEIVED OBSERVATION, APPROVAL_REQUIRED & ACTION_RESULT ---
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(liveMessages.some((m) => m.type === "observation"), "WS stream must receive observation");
  assert.ok(liveMessages.some((m) => m.type === "approval_required"), "WS stream must receive approval_required");
  const swipeLive = liveMessages.find(
    (m) => m.type === "action_result" && m.action === "swipe",
  );
  assert.ok(swipeLive, "WS stream must receive swipe action_result");
  assert.ok(Array.isArray(swipeLive.resolvedNormalizedPoint));
  assert.ok(Array.isArray(swipeLive.endNormalizedPoint));
  assert.ok(
    liveMessages.some(
      (m) => m.type === "action_result" && m.matchedElement?.normalizedBounds?.length === 4,
    ),
    "WS stream must include target bounding box normalizedBounds",
  );
  } finally {
    liveWs?.terminate();
    if (hostClient) {
      await hostClient.stop().catch(() => undefined);
    }
    await srv.close();
  }
});
