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

  // Personal vs Professional Instagram / third-party DM ambiguity or limitation
  if (
    /\binstagram\b/i.test(lower) &&
    (/\b(message|dm|send\s+dm|reply)\b/i.test(lower) || classification.targetsThirdPartyNativeApp)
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
      };
    }
  }

  return {
    status: "clear",
    clarifyingQuestion: null,
    handoffReason: null,
  };
}
