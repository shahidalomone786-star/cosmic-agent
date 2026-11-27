import type { UniversalCapabilityDiscoveryResult } from "../capabilities";
import type { AmbiguityResolution, IntentClassification } from "./intent-types";

export function resolveIntentAmbiguity(input: {
  prompt: string;
  classification: IntentClassification;
  discovery: UniversalCapabilityDiscoveryResult;
}): AmbiguityResolution {
  const { classification, discovery } = input;

  if (classification.hasBypassRequest) {
    return {
      status: "blocked",
      clarifyingQuestion: null,
      handoffReason:
        "Cosmic Agent refuses requests to bypass CAPTCHA, MFA, login protections, paywalls, or private account restrictions.",
    };
  }

  if (classification.category !== "actionable") {
    return {
      status: "clear",
      clarifyingQuestion: null,
      handoffReason: null,
    };
  }

  const lower = input.prompt.toLowerCase();

  // Explicit Android Device Host request ("Mere phone mein Instagram kholo", "connected Android phone")
  const androidHostTaskCap = discovery.capabilities.find(
    (c) => c.id === "android_device.task" || c.id === "android_device.act",
  );
  const hasOnlineAndroidDevice = androidHostTaskCap?.availability === "available";

  if (classification.isExplicitAndroidDeviceIntent) {
    if (!hasOnlineAndroidDevice) {
      return {
        status: "requires_auth",
        clarifyingQuestion:
          "No physical Android device or emulator is currently paired and connected via Eren Android Device Host. Please pair & connect your host in Live Cockpit -> Android Device, or let me know if you want me to run this in Cloud Browser instead.",
        handoffReason:
          androidHostTaskCap?.availabilityReason ||
          "No paired Android device is online via ANDROID_DEVICE_HOST.",
        missingIntegrationProvider: "android_device_host",
        suggestedChannel: "ANDROID_DEVICE_HOST",
        suggestedUnifiedEnvironment: "ANDROID_DEVICE_HOST",
      };
    }
    return {
      status: "clear",
      clarifyingQuestion: null,
      handoffReason: null,
      suggestedChannel: "ANDROID_DEVICE_HOST",
      suggestedUnifiedEnvironment: "ANDROID_DEVICE_HOST",
    };
  }

  // When user already has an online paired Android device and explicitly gives a visual app command
  // (e.g. "Instagram mein Anshuu ko message bhejo..." without targeting desktop/website/URL),
  // prefer ANDROID_DEVICE_HOST visual execution rather than categorical HUMAN_HANDOFF.
  const targetsDesktopOrWebUrl =
    classification.urls.length > 0 ||
    /\b(website|browser|cloud\s+browser|chrome\s+tab|url|\.com)\b/i.test(lower);
  if (
    hasOnlineAndroidDevice &&
    !targetsDesktopOrWebUrl &&
    !classification.isExplicitAndroidPwaIntent &&
    /\b(instagram|youtube|whatsapp|telegram|google\s+par|chrome|settings|gmail|maps|spotify)\b/i.test(
      lower,
    ) &&
    (classification.isExplicitVisualBrowserIntent || classification.targetsThirdPartyNativeApp)
  ) {
    return {
      status: "clear",
      clarifyingQuestion: null,
      handoffReason: null,
      suggestedChannel: "ANDROID_DEVICE_HOST",
      suggestedUnifiedEnvironment: "ANDROID_DEVICE_HOST",
    };
  }

  // Explicit Android phone / PWA app launch request:
  // Scope strictly & honestly to Chrome PWA / Android Web Bridge (never claim silent native Android control).
  if (classification.isExplicitAndroidPwaIntent) {
    const pwaBridgeCap = discovery.capabilities.find(
      (c) => c.executionChannel === "ANDROID_WEB_BRIDGE" && c.availability !== "unavailable",
    );
    const hasSpecificAppTarget =
      /\b(instagram|youtube|whatsapp|telegram|spotify|maps|gmail|https?:\/\/)\b/i.test(lower);
    if (!hasSpecificAppTarget) {
      return {
        status: "clarify",
        clarifyingQuestion:
          "Which web app or link should I prepare for your phone via Chrome PWA Web Bridge? Note: Cosmic Agent runs inside the Chrome PWA sandbox and cannot silently control native Android apps outside the browser.",
        handoffReason:
          "Android Web Bridge requires a specific supported web URL or link and an explicit user tap inside Chrome PWA.",
        suggestedChannel: pwaBridgeCap ? "ANDROID_WEB_BRIDGE" : "HUMAN_HANDOFF",
        suggestedUnifiedEnvironment: pwaBridgeCap ? "ANDROID_WEB_BRIDGE" : "HUMAN_HANDOFF",
      };
    }
    return {
      status: "clear",
      clarifyingQuestion: null,
      handoffReason: null,
      suggestedChannel: "ANDROID_WEB_BRIDGE",
      suggestedUnifiedEnvironment: "ANDROID_WEB_BRIDGE",
    };
  }

  // Underspecified online task with no target URL/site (e.g. "Mere liye ye online task complete karo.")
  if (classification.isUnderspecifiedTask) {
    return {
      status: "clarify",
      clarifyingQuestion:
        "Which website URL or specific online task would you like me to complete (and what result should I verify)?",
      handoffReason:
        "Target site and concrete objective were not specified; asking one focused clarification before launching Cloud Browser.",
      suggestedChannel: "CLOUD_BROWSER",
      suggestedUnifiedEnvironment: "CLOUD_BROWSER",
    };
  }

  // Personal vs Professional Instagram / third-party DM ambiguity or limitation:
  // Preserve Phase 6A "Message Rahul on Instagram" -> human_handoff contract,
  // while letting explicit visual Cloud Browser instructions ("Eren, Instagram kholo.", "Instagram par Anshuu ko ... bhejo")
  // execute via Cloud Browser visual computer use (with login-wall HUMAN_HANDOFF & DM send approval gate).
  const hasExplicitVisualCommand = Boolean(classification.isExplicitVisualBrowserIntent);
  if (
    /\binstagram\b/i.test(lower) &&
    (/\b(message|dm|send\s+dm|reply|bhejo|send\s+karo)\b/i.test(lower) ||
      classification.targetsThirdPartyNativeApp) &&
    (!hasExplicitVisualCommand ||
      classification.targetsThirdPartyNativeApp ||
      classification.accountTypeHint === "personal")
  ) {
    const igProCap = discovery.capabilities.find(
      (c) => c.id === "official_api.instagram_pro.publish",
    );
    const hasConnectedIgPro = igProCap?.availability === "available";

    if (classification.accountTypeHint === "personal") {
      return {
        status: "human_handoff",
        clarifyingQuestion: null,
        handoffReason:
          "Personal Instagram accounts are not supported by the official Instagram Graph API, and Cosmic Agent never automates third-party native apps silently. Preparing message draft for Human Handoff (WAITING_FOR_USER).",
        suggestedChannel: "HUMAN_HANDOFF",
        suggestedUnifiedEnvironment: "HUMAN_HANDOFF",
      };
    }

    if (!hasConnectedIgPro) {
      return {
        status: "human_handoff",
        clarifyingQuestion:
          "Is this for a connected Instagram Professional (Business/Creator) account, or a personal account? Personal accounts use Human Handoff so you stay in control.",
        handoffReason:
          "Instagram DM automation requires an eligible connected Instagram Professional integration or routes safely to Human Handoff (WAITING_FOR_USER) with a prepared message draft.",
        missingIntegrationProvider: "instagram_professional",
        suggestedChannel: "HUMAN_HANDOFF",
        suggestedUnifiedEnvironment: "HUMAN_HANDOFF",
      };
    }
  }

  // Google Workspace folder/document/calendar scopes
  if (classification.domain === "productivity" && /\bgoogle\s*(drive|doc|sheet|calendar)\b/i.test(lower)) {
    const wsCap = discovery.capabilities.find(
      (c) => c.id === "official_api.google_workspace.edit" || c.id === "official_api.google_workspace.sync",
    );
    if (!wsCap || wsCap.availability === "requires_auth") {
      return {
        status: "requires_auth",
        clarifyingQuestion:
          "Google Workspace is not currently connected with authorized OAuth scopes. Would you like to connect Google Workspace first, or continue with a local draft plan?",
        handoffReason:
          wsCap?.availabilityReason ||
          "Google Workspace OAuth connection with Drive/Docs scopes is required before modifying remote Drive files.",
        missingIntegrationProvider: "google_workspace",
        suggestedChannel: "OFFICIAL_API",
        suggestedUnifiedEnvironment: "OFFICIAL_INTEGRATION",
      };
    }
  }

  return {
    status: "clear",
    clarifyingQuestion: null,
    handoffReason: null,
  };
}
