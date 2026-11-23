import crypto from "node:crypto";
import {
  defaultCloudBrowserManager,
  extractStructuredResearchSnapshot,
  type CloudBrowserPolicyOptions,
  type CloudBrowserSessionManager,
} from "../browser";
import {
  getUserIntegrationForProvider,
  INTEGRATION_ADAPTERS,
} from "../../mobile-autonomy/official-integrations";
import { computeActionParamsHash } from "./action-safety";
import type {
  CommunicationTriageResult,
  ContentDraftArtifact,
  ResearchContradiction,
  ResearchSourceRecord,
  SourceComparisonResult,
} from "./types";

export async function researchSourceWithCloudBrowser(input: {
  userId: string;
  projectId: string;
  taskId: string;
  url: string;
  browserSessionId?: string | null;
  policyOptions?: CloudBrowserPolicyOptions;
  browserManager?: CloudBrowserSessionManager;
}): Promise<{
  ok: boolean;
  source?: ResearchSourceRecord;
  browserSessionId: string;
  screenshotId?: string | null;
  error?: string;
}> {
  const manager = input.browserManager ?? defaultCloudBrowserManager;
  const existingDetail = input.browserSessionId
    ? await manager.getSessionDetail(input.userId, input.browserSessionId)
    : null;
  const sessionId =
    existingDetail?.session.id ??
    (
      await manager.openSession({
        userId: input.userId,
        projectId: input.projectId,
        autonomyTaskId: input.taskId,
        policyOptions: input.policyOptions,
      })
    ).session.id;

  const navRes = await manager.executeAction(
    input.userId,
    sessionId,
    {
      action: "navigate",
      url: input.url,
      observationMode: "dom_only",
    },
    {
      policyOptions: input.policyOptions,
    },
  );

  if (!navRes.ok || !navRes.observation) {
    return {
      ok: false,
      browserSessionId: sessionId,
      error: navRes.error || `Failed to inspect source '${input.url}'.`,
    };
  }

  const structured = extractStructuredResearchSnapshot(navRes.observation);
  return {
    ok: true,
    browserSessionId: sessionId,
    screenshotId: navRes.observation.screenshotId,
    source: {
      url: structured.url,
      title: structured.title,
      capturedAt: structured.capturedAt,
      contentHash: structured.contentHash,
      headings: structured.headings,
      facts: structured.facts,
      datesDetected: structured.datesDetected,
      pricesOrMetrics: structured.pricesOrMetrics,
      excerpt: structured.excerpt,
      verificationStatus: navRes.verification.status,
    },
  };
}

export function compareResearchSources(
  sources: ResearchSourceRecord[],
  currentYear = new Date().getUTCFullYear(),
): SourceComparisonResult {
  const keyMap = new Map<
    string,
    Array<{ url: string; value: string; datesDetected: string[] }>
  >();

  for (const src of sources) {
    for (const fact of src.facts) {
      const normKey = fact.key.trim().toLowerCase();
      if (!normKey) continue;
      const arr = keyMap.get(normKey) ?? [];
      arr.push({
        url: src.url,
        value: fact.value.trim(),
        datesDetected: src.datesDetected,
      });
      keyMap.set(normKey, arr);
    }
    if (src.pricesOrMetrics.length > 0) {
      const arr = keyMap.get("metrics_or_prices") ?? [];
      arr.push({
        url: src.url,
        value: src.pricesOrMetrics.join(", "),
        datesDetected: src.datesDetected,
      });
      keyMap.set("metrics_or_prices", arr);
    }
  }

  const contradictions: ResearchContradiction[] = [];
  const consensusFacts: Array<{ key: string; value: string; sourceCount: number }> =
    [];

  for (const [topicKey, entries] of keyMap.entries()) {
    const uniqueValues = Array.from(
      new Set(entries.map((e) => e.value.toLowerCase())),
    );
    if (entries.length >= 2 && uniqueValues.length > 1) {
      contradictions.push({
        topicKey,
        severity: "conflict",
        values: entries,
        summary: `Sources disagree on '${topicKey}': ${entries
          .map((e) => `${e.url} -> ${e.value}`)
          .join(" vs ")}`,
      });
    } else if (entries.length > 0) {
      consensusFacts.push({
        key: topicKey,
        value: entries[0]!.value,
        sourceCount: entries.length,
      });
    }
  }

  const outdatedWarnings: Array<{ url: string; reason: string }> = [];
  for (const src of sources) {
    const years = src.datesDetected
      .map((d) => {
        const m = d.match(/20\d{2}/);
        return m ? Number.parseInt(m[0]!, 10) : null;
      })
      .filter((y): y is number => y !== null);
    if (years.length > 0) {
      const newestYear = Math.max(...years);
      if (newestYear <= currentYear - 2) {
        outdatedWarnings.push({
          url: src.url,
          reason: `Source references year ${newestYear}, which may be outdated relative to ${currentYear}.`,
        });
      }
    }
    if (/deprecated|outdated|archived|legacy notice/i.test(src.excerpt)) {
      outdatedWarnings.push({
        url: src.url,
        reason: "Source content contains deprecation/outdated notice markers.",
      });
    }
  }

  return {
    sourcesCount: sources.length,
    sources,
    contradictions,
    outdatedWarnings,
    consensusFacts,
    summary: `Analyzed ${sources.length} source(s): ${consensusFacts.length} aligned fact(s), ${contradictions.length} contradiction(s), ${outdatedWarnings.length} outdated warning(s).`,
  };
}

export function prepareContentWorkflowArtifact(input: {
  objective: string;
  platform?: string;
  title?: string;
  caption?: string;
  hashtags?: string[];
  mediaUrls?: string[];
  scheduledFor?: string | null;
}): ContentDraftArtifact {
  const platform = input.platform?.trim() || "instagram_professional";
  const title =
    input.title?.trim() || input.objective.trim().slice(0, 96) || "Campaign Draft";
  const rawHashtags =
    input.hashtags && input.hashtags.length > 0
      ? input.hashtags
      : ["#CosmicAgent", "#WorkflowReady", "#Automation"];
  const hashtags = rawHashtags.map((h) => (h.startsWith("#") ? h : `#${h}`));
  const caption =
    input.caption?.trim() ||
    `${title}\n\nPrepared cleanly by Eren Workflow Engine for preview and explicit parameter-bound approval.\n\n${hashtags.join(" ")}`;
  const slot =
    input.scheduledFor?.trim() ||
    new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 16);

  const escapeHtml = (str: string) =>
    str
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;");

  const previewHtml = `<article class="content-preview" data-platform="${escapeHtml(platform)}"><h3>${escapeHtml(title)}</h3><p>${escapeHtml(caption)}</p><p class="tags">${escapeHtml(hashtags.join(" "))}</p><small>Scheduled slot: ${escapeHtml(slot)} (Approval Required Before Publish)</small></article>`;

  return {
    draftId: `dft-${crypto.randomUUID().slice(0, 10)}`,
    platform,
    title,
    caption,
    hashtags,
    mediaUrls: input.mediaUrls ?? [],
    scheduledFor: slot,
    calendarEntries: [
      {
        slot,
        title,
        platform,
        status: "scheduled_pending_approval",
      },
    ],
    previewHtml,
    createdAt: new Date().toISOString(),
  };
}

export function categorizeAndDraftMessages(input: {
  messages: Array<{
    id?: string;
    from: string;
    subject: string;
    snippet: string;
  }>;
  replyInstructions?: string;
}): CommunicationTriageResult {
  const buckets = new Map<
    "urgent" | "action_required" | "fyi" | "newsletter_or_low",
    string[]
  >([
    ["urgent", []],
    ["action_required", []],
    ["fyi", []],
    ["newsletter_or_low", []],
  ]);

  const draftReplies: CommunicationTriageResult["draftReplies"] = [];

  for (let idx = 0; idx < input.messages.length; idx += 1) {
    const msg = input.messages[idx]!;
    const msgId = msg.id?.trim() || `msg-${idx + 1}`;
    const combined = `${msg.subject} ${msg.snippet}`.toLowerCase();
    let category: "urgent" | "action_required" | "fyi" | "newsletter_or_low" = "fyi";
    if (/\b(urgent|asap|outage|security|deadline today|blocked)\b/.test(combined)) {
      category = "urgent";
    } else if (/\b(please|review|confirm|question|schedule|reply)\b/.test(combined)) {
      category = "action_required";
    } else if (/\b(unsubscribe|newsletter|digest|promo)\b/.test(combined)) {
      category = "newsletter_or_low";
    }
    buckets.get(category)!.push(msgId);

    if (category === "urgent" || category === "action_required") {
      const subject = msg.subject.startsWith("Re:")
        ? msg.subject
        : `Re: ${msg.subject}`;
      const body = input.replyInstructions
        ? `${input.replyInstructions}\n\n(Reference: "${msg.subject}")`
        : `Thanks for reaching out regarding "${msg.subject}". We have logged your request and will confirm the next update shortly.`;
      const { paramsHash } = computeActionParamsHash({
        actionName: "send_email",
        capabilityId: "workflow.comms_send",
        params: { to: msg.from, subject, body },
      });
      draftReplies.push({
        messageId: msgId,
        to: msg.from,
        subject,
        body,
        paramsHash,
        status: "prepared_for_approval",
      });
    }
  }

  return {
    totalMessages: input.messages.length,
    categories: Array.from(buckets.entries()).map(([category, messageIds]) => ({
      category,
      count: messageIds.length,
      messageIds,
    })),
    draftReplies,
    summary: `Categorized ${input.messages.length} message(s) and prepared ${draftReplies.length} approval-gated reply draft(s).`,
  };
}

export async function executeGoogleWorkspaceWorkflowAction(input: {
  userId: string;
  action: string;
  payload: Record<string, unknown>;
}) {
  const integration = await getUserIntegrationForProvider(
    input.userId,
    "google_workspace",
  );
  if (!integration || !integration.record.eligible) {
    return {
      ok: false,
      verificationStatus: "NOT_VERIFIED" as const,
      summary:
        "Google Workspace integration is not connected or lacks authorized scopes.",
      error: "google_workspace_not_connected",
      externalResourceId: undefined as string | undefined,
      data: {} as Record<string, unknown>,
    };
  }
  const secret = integration.decryptToken();
  if (!secret) {
    return {
      ok: false,
      verificationStatus: "NOT_VERIFIED" as const,
      summary: "Encrypted Google Workspace OAuth token unavailable.",
      error: "missing_oauth_token",
      externalResourceId: undefined as string | undefined,
      data: {} as Record<string, unknown>,
    };
  }

  return INTEGRATION_ADAPTERS.google_workspace.executeAction({
    userId: input.userId,
    action: input.action,
    payload: input.payload,
    decryptedSecret: secret,
    accountType: integration.record.accountType,
    scopes: integration.record.scopes,
    metadata: integration.record.metadata,
  });
}
