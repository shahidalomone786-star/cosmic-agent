import type { ExecutionChannel } from "@workspace/db";
import type {
  UniversalCapability,
  UniversalCapabilityDiscoveryResult,
} from "../capabilities";
import type { CapabilityMatch, IntentClassification } from "./intent-types";

function channelPreferenceScore(channel: ExecutionChannel): number {
  switch (channel) {
    case "OFFICIAL_API":
      return 40;
    case "MCP":
      return 32;
    case "CLOUD_BROWSER":
      return 24;
    case "ANDROID_WEB_BRIDGE":
      return 16;
    case "HUMAN_HANDOFF":
      return 10;
  }
}

export function matchCapabilitiesForIntent(input: {
  prompt: string;
  classification: IntentClassification;
  discovery: UniversalCapabilityDiscoveryResult;
  maxResults?: number;
}): CapabilityMatch[] {
  const { classification, discovery } = input;
  if (classification.category !== "actionable" || classification.hasBypassRequest) {
    return [];
  }

  const lower = input.prompt.toLowerCase();
  const scored: CapabilityMatch[] = [];

  for (const cap of discovery.capabilities) {
    if (cap.availability === "unavailable") continue;

    let score = channelPreferenceScore(cap.executionChannel);
    const reasons: string[] = [];

    if (cap.availability === "available") {
      score += 20;
      reasons.push("immediately available");
    } else if (cap.availability === "requires_consent") {
      score += 8;
      reasons.push("requires user consent");
    } else if (cap.availability === "requires_auth") {
      score += 4;
      reasons.push("requires OAuth/credentials");
    }

    // Domain alignment
    if (classification.domain === "research" && cap.id.includes("research")) {
      score += 45;
      reasons.push("research/comparison fit");
    }
    if (
      classification.domain === "content_creation" &&
      (cap.id.includes("content_draft") || cap.id.includes("instagram_pro"))
    ) {
      score += 45;
      reasons.push("content drafting/publishing fit");
    }
    if (
      classification.domain === "communication" &&
      (cap.id.includes("comms") || cap.id === "human_handoff.request_action")
    ) {
      score += 40;
      reasons.push("communication workflow fit");
    }
    if (
      classification.domain === "productivity" &&
      cap.id.includes("google_workspace")
    ) {
      score += 50;
      reasons.push("Google Workspace official API fit");
    }

    // Keyword overlap
    const hay = `${cap.id} ${cap.name} ${cap.provider} ${cap.description}`.toLowerCase();
    let keywordHits = 0;
    for (const kw of classification.keywords) {
      if (hay.includes(kw)) keywordHits += 1;
    }
    if (keywordHits > 0) {
      score += Math.min(35, keywordHits * 7);
      reasons.push(`${keywordHits} keyword match(es)`);
    }

    if (/\bmcp\b/i.test(lower) && cap.executionChannel === "MCP") {
      score += 35;
      reasons.push("explicit MCP preference");
    }

    if (reasons.length > 0 || cap.executionChannel === classification.channelHint) {
      scored.push({
        capability: cap,
        score,
        rationale: reasons.join(", ") || "channel match",
      });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, Math.max(1, input.maxResults ?? 6));
}
