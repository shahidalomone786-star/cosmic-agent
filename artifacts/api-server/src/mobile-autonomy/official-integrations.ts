import crypto from "node:crypto";
import { and, db, eq, mobileAutonomyIntegrationsTable } from "@workspace/db";
import {
  assertKeyVaultConfigured,
  deriveOwnerSubkey,
} from "../keys/key-vault-crypto";
import { recordGovernanceAudit } from "../ruflo/phase13-governance";
import { validateOutboundHttpsUrl } from "./ssrf-guard";
import type { PublicIntegrationRecord, VerificationStatus } from "./types";

export const OFFICIAL_PROVIDERS = [
  "instagram_professional",
  "google_workspace",
  "webhook_official",
] as const;

export type OfficialIntegrationProvider = (typeof OFFICIAL_PROVIDERS)[number];

export interface IntegrationEligibilityDecision {
  eligible: boolean;
  status: "connected" | "unsupported_account_type" | "disconnected" | "expired" | "error";
  reason: string;
}

export interface OfficialIntegrationActionResult {
  ok: boolean;
  provider: OfficialIntegrationProvider;
  verificationStatus: VerificationStatus;
  summary: string;
  externalResourceId?: string;
  data?: Record<string, unknown>;
  error?: string;
}

export interface OfficialIntegrationAdapter {
  provider: OfficialIntegrationProvider;
  displayName: string;
  allowedScopes: readonly string[];
  validateEligibility(input: {
    accountType: string;
    scopes: string[];
  }): IntegrationEligibilityDecision;
  verifyRemoteConnection?(input: {
    accessToken: string;
    metadata?: Record<string, unknown>;
  }): Promise<{
    ok: boolean;
    verificationStatus: VerificationStatus;
    accountType?: string;
    accountLabel?: string;
    reason: string;
  }>;
  executeAction(input: {
    userId: string;
    action: string;
    payload: Record<string, unknown>;
    decryptedSecret: string;
    accountType: string;
    scopes: string[];
    metadata: Record<string, unknown>;
  }): Promise<OfficialIntegrationActionResult>;
}

function buildIntegrationAad(userId: string, provider: string, version = 1): Buffer {
  return Buffer.from(`mobile-autonomy|${userId}|${provider}|v${version}`, "utf8");
}

export function encryptIntegrationSecret(input: {
  userId: string;
  provider: string;
  plaintext: string;
}): { encryptedSecret: string; nonce: string; authTag: string } {
  const trimmed = input.plaintext.trim();
  if (!trimmed) {
    throw new Error("OAuth secret or token cannot be empty.");
  }
  const active = assertKeyVaultConfigured();
  const subkey = deriveOwnerSubkey(
    `ma:${input.userId}`,
    active.keyVersion,
    active.masterKey,
  );
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", subkey, iv);
  cipher.setAAD(buildIntegrationAad(input.userId, input.provider, active.keyVersion));
  const encrypted = Buffer.concat([
    cipher.update(trimmed, "utf8"),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();
  return {
    encryptedSecret: `v${active.keyVersion}:${encrypted.toString("base64")}`,
    nonce: iv.toString("base64"),
    authTag: authTag.toString("base64"),
  };
}

export function decryptIntegrationSecret(input: {
  userId: string;
  provider: string;
  encryptedSecret: string;
  nonce: string;
  authTag: string;
}): string {
  const colonIdx = input.encryptedSecret.indexOf(":");
  const keyVersion =
    colonIdx > 1 && input.encryptedSecret.startsWith("v")
      ? Number.parseInt(input.encryptedSecret.slice(1, colonIdx), 10) || 1
      : 1;
  const ciphertextB64 =
    colonIdx > 0 ? input.encryptedSecret.slice(colonIdx + 1) : input.encryptedSecret;
  const active = assertKeyVaultConfigured();
  const subkey = deriveOwnerSubkey(
    `ma:${input.userId}`,
    keyVersion,
    active.masterKey,
  );
  const iv = Buffer.from(input.nonce, "base64");
  const authTag = Buffer.from(input.authTag, "base64");
  const decipher = crypto.createDecipheriv("aes-256-gcm", subkey, iv);
  decipher.setAAD(buildIntegrationAad(input.userId, input.provider, keyVersion));
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(ciphertextB64, "base64")),
    decipher.final(),
  ]);
  return decrypted.toString("utf8");
}

const instagramProfessionalAdapter: OfficialIntegrationAdapter = {
  provider: "instagram_professional",
  displayName: "Instagram Graph API (Professional)",
  allowedScopes: [
    "instagram_basic",
    "instagram_content_publish",
    "instagram_manage_insights",
    "pages_show_list",
  ],
  validateEligibility({ accountType, scopes }) {
    if (
      accountType !== "professional_business" &&
      accountType !== "professional_creator"
    ) {
      return {
        eligible: false,
        status: "unsupported_account_type",
        reason:
          "Instagram Graph API automation is strictly limited to Instagram Professional (Business or Creator) accounts. Personal Instagram accounts are unsupported by official APIs and must use Human Handoff.",
      };
    }
    const invalidScopes = scopes.filter(
      (s) => !instagramProfessionalAdapter.allowedScopes.includes(s),
    );
    if (invalidScopes.length > 0) {
      return {
        eligible: false,
        status: "error",
        reason: `Unsupported Instagram Graph API scopes requested: ${invalidScopes.join(", ")}.`,
      };
    }
    return {
      eligible: true,
      status: "connected",
      reason: `Eligible ${accountType === "professional_business" ? "Business" : "Creator"} account verified for official Graph API.`,
    };
  },
  async verifyRemoteConnection({ accessToken }) {
    const ssrf = await validateOutboundHttpsUrl(
      "https://graph.facebook.com/v21.0/me",
    );
    if (!ssrf.ok) {
      return {
        ok: false,
        verificationStatus: "NOT_VERIFIED",
        reason: ssrf.reason || "Blocked Graph API URL.",
      };
    }
    try {
      const url = new URL("https://graph.facebook.com/v21.0/me");
      url.searchParams.set("fields", "id,name");
      const resp = await fetch(url.toString(), {
        method: "GET",
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
        signal: AbortSignal.timeout(8000),
      });
      if (!resp.ok) {
        return {
          ok: false,
          verificationStatus: "REAL",
          reason: `Instagram Graph API rejected token with HTTP ${resp.status}.`,
        };
      }
      const data = (await resp.json()) as { id?: string; name?: string };
      return {
        ok: Boolean(data.id),
        verificationStatus: "REAL",
        accountLabel: data.name || data.id,
        reason: data.id
          ? "Verified live against graph.facebook.com."
          : "Unexpected empty profile payload from Graph API.",
      };
    } catch (error) {
      return {
        ok: false,
        verificationStatus: "NOT_VERIFIED",
        reason:
          error instanceof Error
            ? `Graph API verification unreachable: ${error.message}`
            : "Graph API verification unreachable.",
      };
    }
  },
  async executeAction({ action, payload, decryptedSecret, accountType, scopes, metadata }) {
    const elig = instagramProfessionalAdapter.validateEligibility({
      accountType,
      scopes,
    });
    if (!elig.eligible) {
      return {
        ok: false,
        provider: "instagram_professional",
        verificationStatus: "REAL",
        summary: elig.reason,
        error: elig.reason,
      };
    }

    if (action === "insights" || action === "read_profile") {
      if (!scopes.includes("instagram_basic")) {
        return {
          ok: false,
          provider: "instagram_professional",
          verificationStatus: "REAL",
          summary: "Missing required 'instagram_basic' scope.",
          error: "Missing scope instagram_basic.",
        };
      }
      const igUserId =
        typeof metadata.igUserId === "string" && metadata.igUserId.trim()
          ? metadata.igUserId.trim()
          : "me";
      const targetUrl = `https://graph.facebook.com/v21.0/${encodeURIComponent(igUserId)}?fields=id,username,media_count`;
      const ssrf = await validateOutboundHttpsUrl(targetUrl);
      if (!ssrf.ok) {
        return {
          ok: false,
          provider: "instagram_professional",
          verificationStatus: "NOT_VERIFIED",
          summary: ssrf.reason || "SSRF guard blocked endpoint.",
          error: ssrf.reason,
        };
      }
      try {
        const resp = await fetch(targetUrl, {
          headers: { Authorization: `Bearer ${decryptedSecret}` },
          signal: AbortSignal.timeout(8000),
        });
        if (!resp.ok) {
          return {
            ok: false,
            provider: "instagram_professional",
            verificationStatus: "REAL",
            summary: `Graph API returned HTTP ${resp.status}.`,
            error: `HTTP ${resp.status}`,
          };
        }
        const json = (await resp.json()) as Record<string, unknown>;
        return {
          ok: true,
          provider: "instagram_professional",
          verificationStatus: "REAL",
          summary: "Retrieved Instagram Professional profile metrics via Graph API.",
          externalResourceId: typeof json.id === "string" ? json.id : undefined,
          data: json,
        };
      } catch (err) {
        return {
          ok: false,
          provider: "instagram_professional",
          verificationStatus: "NOT_VERIFIED",
          summary: "Instagram Graph API request could not complete.",
          error: err instanceof Error ? err.message : "Network error",
        };
      }
    }

    if (action === "publish") {
      if (!scopes.includes("instagram_content_publish")) {
        return {
          ok: false,
          provider: "instagram_professional",
          verificationStatus: "REAL",
          summary: "Missing required 'instagram_content_publish' OAuth scope.",
          error: "Missing scope instagram_content_publish.",
        };
      }
      const igUserId =
        typeof metadata.igUserId === "string" ? metadata.igUserId.trim() : "";
      const imageUrl =
        typeof payload.imageUrl === "string" ? payload.imageUrl.trim() : "";
      const caption =
        typeof payload.caption === "string" ? payload.caption.trim() : "";
      if (!igUserId || !imageUrl) {
        return {
          ok: false,
          provider: "instagram_professional",
          verificationStatus: "NOT_VERIFIED",
          summary:
            "Instagram Professional publish requires connected 'igUserId' and public HTTPS 'imageUrl'.",
          error: "Missing igUserId or imageUrl.",
        };
      }
      const imgCheck = await validateOutboundHttpsUrl(imageUrl);
      if (!imgCheck.ok) {
        return {
          ok: false,
          provider: "instagram_professional",
          verificationStatus: "NOT_VERIFIED",
          summary: imgCheck.reason || "Invalid media URL.",
          error: imgCheck.reason,
        };
      }
      const containerEndpoint = `https://graph.facebook.com/v21.0/${encodeURIComponent(igUserId)}/media`;
      try {
        const resp = await fetch(containerEndpoint, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${decryptedSecret}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ image_url: imageUrl, caption }),
          signal: AbortSignal.timeout(10_000),
        });
        if (!resp.ok) {
          return {
            ok: false,
            provider: "instagram_professional",
            verificationStatus: "REAL",
            summary: `Graph API media creation failed (HTTP ${resp.status}).`,
            error: `HTTP ${resp.status}`,
          };
        }
        const json = (await resp.json()) as { id?: string };
        return {
          ok: Boolean(json.id),
          provider: "instagram_professional",
          verificationStatus: "REAL",
          summary: json.id
            ? `Created Instagram Professional media container (${json.id}).`
            : "Graph API did not return a creation ID.",
          externalResourceId: json.id,
          data: json,
        };
      } catch (err) {
        return {
          ok: false,
          provider: "instagram_professional",
          verificationStatus: "NOT_VERIFIED",
          summary: "Graph API publish call failed.",
          error: err instanceof Error ? err.message : "Network error",
        };
      }
    }

    return {
      ok: false,
      provider: "instagram_professional",
      verificationStatus: "NOT_VERIFIED",
      summary: `Unsupported Instagram Professional action '${action}'.`,
      error: `Unsupported action '${action}'.`,
    };
  },
};

let testFetchImpl: typeof fetch | null = null;
export function setOfficialIntegrationFetchForTest(fn: typeof fetch | null): void {
  testFetchImpl = fn;
}
function getIntegrationFetch(): typeof fetch {
  return testFetchImpl ?? fetch;
}

const googleWorkspaceAdapter: OfficialIntegrationAdapter = {
  provider: "google_workspace",
  displayName: "Google Workspace OAuth API",
  allowedScopes: [
    "https://www.googleapis.com/auth/drive.readonly",
    "https://www.googleapis.com/auth/drive.file",
    "https://www.googleapis.com/auth/calendar.readonly",
    "https://www.googleapis.com/auth/calendar.events",
    "https://www.googleapis.com/auth/gmail.readonly",
    "https://www.googleapis.com/auth/gmail.compose",
    "https://www.googleapis.com/auth/gmail.send",
    "https://www.googleapis.com/auth/documents.readonly",
    "https://www.googleapis.com/auth/documents",
    "https://www.googleapis.com/auth/spreadsheets.readonly",
    "https://www.googleapis.com/auth/spreadsheets",
  ],
  validateEligibility({ scopes }) {
    const invalid = scopes.filter(
      (s) => !googleWorkspaceAdapter.allowedScopes.includes(s),
    );
    if (invalid.length > 0) {
      return {
        eligible: false,
        status: "error",
        reason: `Unapproved Google Workspace scopes: ${invalid.join(", ")}.`,
      };
    }
    return {
      eligible: true,
      status: "connected",
      reason: "Official Google Workspace OAuth scopes validated.",
    };
  },
  async executeAction({ action, payload, decryptedSecret, scopes }) {
    const doFetch = getIntegrationFetch();
    const callGoogleApi = async (opts: {
      url: string;
      method?: "GET" | "POST" | "PATCH";
      body?: Record<string, unknown>;
      requiredScopes: string[];
      okSummary: string;
    }): Promise<OfficialIntegrationActionResult> => {
      const hasScope = opts.requiredScopes.some((reqScope) =>
        scopes.includes(reqScope),
      );
      if (opts.requiredScopes.length > 0 && !hasScope) {
        return {
          ok: false,
          provider: "google_workspace",
          verificationStatus: "REAL",
          summary: `Missing required Google Workspace scope (${opts.requiredScopes.join(" or ")}).`,
          error: "Insufficient OAuth scope.",
        };
      }
      const ssrf = await validateOutboundHttpsUrl(opts.url);
      if (!ssrf.ok) {
        return {
          ok: false,
          provider: "google_workspace",
          verificationStatus: "NOT_VERIFIED",
          summary: ssrf.reason || "Blocked URL.",
          error: ssrf.reason,
        };
      }
      try {
        const resp = await doFetch(opts.url, {
          method: opts.method ?? "GET",
          headers: {
            Authorization: `Bearer ${decryptedSecret}`,
            ...(opts.body ? { "Content-Type": "application/json" } : {}),
          },
          ...(opts.body ? { body: JSON.stringify(opts.body) } : {}),
          signal: AbortSignal.timeout(10_000),
        });
        if (!resp.ok) {
          return {
            ok: false,
            provider: "google_workspace",
            verificationStatus: testFetchImpl ? "FIXTURE" : "REAL",
            summary: `Google API returned HTTP ${resp.status}.`,
            error: `HTTP ${resp.status}`,
          };
        }
        const data = (await resp.json()) as Record<string, unknown>;
        return {
          ok: true,
          provider: "google_workspace",
          verificationStatus: testFetchImpl ? "FIXTURE" : "REAL",
          summary: opts.okSummary,
          externalResourceId:
            typeof data.id === "string"
              ? data.id
              : typeof data.documentId === "string"
                ? data.documentId
                : typeof data.spreadsheetId === "string"
                  ? data.spreadsheetId
                  : undefined,
          data,
        };
      } catch (err) {
        return {
          ok: false,
          provider: "google_workspace",
          verificationStatus: "NOT_VERIFIED",
          summary: "Google Workspace API unreachable.",
          error: err instanceof Error ? err.message : "Network error",
        };
      }
    };

    if (action === "userinfo") {
      return callGoogleApi({
        url: "https://www.googleapis.com/oauth2/v2/userinfo",
        requiredScopes: [],
        okSummary: "Verified Google Workspace OAuth token via userinfo.",
      });
    }

    if (action === "drive_list") {
      const q = typeof payload.query === "string" ? payload.query.trim() : "";
      const url = new URL("https://www.googleapis.com/drive/v3/files");
      url.searchParams.set("pageSize", "20");
      url.searchParams.set("fields", "files(id,name,mimeType,modifiedTime,parents)");
      if (q) url.searchParams.set("q", q);
      return callGoogleApi({
        url: url.toString(),
        requiredScopes: [
          "https://www.googleapis.com/auth/drive.readonly",
          "https://www.googleapis.com/auth/drive.file",
        ],
        okSummary: "Listed authorized Google Drive files via official Drive API.",
      });
    }

    if (action === "drive_organize") {
      const fileId = typeof payload.fileId === "string" ? payload.fileId.trim() : "";
      const addParents = typeof payload.folderId === "string" ? payload.folderId.trim() : "";
      if (!fileId || !addParents) {
        return {
          ok: false,
          provider: "google_workspace",
          verificationStatus: "NOT_VERIFIED",
          summary: "Drive file organization requires fileId and folderId.",
          error: "Missing fileId or folderId.",
        };
      }
      const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?addParents=${encodeURIComponent(addParents)}`;
      return callGoogleApi({
        url,
        method: "PATCH",
        body: { name: typeof payload.newName === "string" ? payload.newName : undefined },
        requiredScopes: ["https://www.googleapis.com/auth/drive.file"],
        okSummary: `Organized Drive file '${fileId}' into folder '${addParents}'.`,
      });
    }

    if (action === "docs_create") {
      const title =
        typeof payload.title === "string" && payload.title.trim()
          ? payload.title.trim().slice(0, 180)
          : "Cosmic Agent Workflow Document";
      return callGoogleApi({
        url: "https://docs.googleapis.com/v1/documents",
        method: "POST",
        body: { title },
        requiredScopes: ["https://www.googleapis.com/auth/documents"],
        okSummary: `Created Google Doc '${title}'.`,
      });
    }

    if (action === "docs_edit") {
      const documentId =
        typeof payload.documentId === "string" ? payload.documentId.trim() : "";
      const text = typeof payload.text === "string" ? payload.text : "";
      if (!documentId || !text) {
        return {
          ok: false,
          provider: "google_workspace",
          verificationStatus: "NOT_VERIFIED",
          summary: "Google Docs edit requires documentId and text.",
          error: "Missing documentId or text.",
        };
      }
      return callGoogleApi({
        url: `https://docs.googleapis.com/v1/documents/${encodeURIComponent(documentId)}:batchUpdate`,
        method: "POST",
        body: {
          requests: [
            {
              insertText: {
                location: { index: 1 },
                text,
              },
            },
          ],
        },
        requiredScopes: ["https://www.googleapis.com/auth/documents"],
        okSummary: `Updated Google Doc '${documentId}'.`,
      });
    }

    if (action === "sheets_read") {
      const spreadsheetId =
        typeof payload.spreadsheetId === "string" ? payload.spreadsheetId.trim() : "";
      const range =
        typeof payload.range === "string" && payload.range.trim()
          ? payload.range.trim()
          : "Sheet1!A1:Z50";
      if (!spreadsheetId) {
        return {
          ok: false,
          provider: "google_workspace",
          verificationStatus: "NOT_VERIFIED",
          summary: "Sheets read requires spreadsheetId.",
          error: "Missing spreadsheetId.",
        };
      }
      return callGoogleApi({
        url: `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}`,
        requiredScopes: [
          "https://www.googleapis.com/auth/spreadsheets.readonly",
          "https://www.googleapis.com/auth/spreadsheets",
        ],
        okSummary: `Read range '${range}' from Google Sheet '${spreadsheetId}'.`,
      });
    }

    if (action === "sheets_append") {
      const spreadsheetId =
        typeof payload.spreadsheetId === "string" ? payload.spreadsheetId.trim() : "";
      const range =
        typeof payload.range === "string" && payload.range.trim()
          ? payload.range.trim()
          : "Sheet1!A1";
      const values = Array.isArray(payload.values) ? payload.values : [];
      if (!spreadsheetId || values.length === 0) {
        return {
          ok: false,
          provider: "google_workspace",
          verificationStatus: "NOT_VERIFIED",
          summary: "Sheets append requires spreadsheetId and non-empty values array.",
          error: "Missing spreadsheetId or values.",
        };
      }
      return callGoogleApi({
        url: `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}:append?valueInputOption=USER_ENTERED`,
        method: "POST",
        body: { values },
        requiredScopes: ["https://www.googleapis.com/auth/spreadsheets"],
        okSummary: `Appended ${values.length} row(s) to Google Sheet '${spreadsheetId}'.`,
      });
    }

    if (action === "calendar_prepare_event") {
      const summary =
        typeof payload.summary === "string" ? payload.summary.trim() : "";
      const startIso =
        typeof payload.startIso === "string" ? payload.startIso.trim() : "";
      const endIso =
        typeof payload.endIso === "string" ? payload.endIso.trim() : "";
      if (!summary || !startIso || !endIso) {
        return {
          ok: false,
          provider: "google_workspace",
          verificationStatus: "NOT_VERIFIED",
          summary: "Calendar event preparation requires summary, startIso, and endIso.",
          error: "Missing calendar fields.",
        };
      }
      return callGoogleApi({
        url: "https://www.googleapis.com/calendar/v3/calendars/primary/events",
        method: "POST",
        body: {
          summary,
          description: typeof payload.description === "string" ? payload.description : "",
          start: { dateTime: startIso },
          end: { dateTime: endIso },
        },
        requiredScopes: ["https://www.googleapis.com/auth/calendar.events"],
        okSummary: `Created Google Calendar event '${summary}'.`,
      });
    }

    if (action === "gmail_list") {
      const q = typeof payload.query === "string" ? payload.query.trim() : "";
      const url = new URL("https://gmail.googleapis.com/gmail/v1/users/me/messages");
      url.searchParams.set("maxResults", "15");
      if (q) url.searchParams.set("q", q);
      return callGoogleApi({
        url: url.toString(),
        requiredScopes: [
          "https://www.googleapis.com/auth/gmail.readonly",
          "https://www.googleapis.com/auth/gmail.compose",
        ],
        okSummary: "Listed authorized Gmail messages.",
      });
    }

    if (action === "gmail_draft" || action === "gmail_send") {
      const to = typeof payload.to === "string" ? payload.to.trim() : "";
      const subject = typeof payload.subject === "string" ? payload.subject.trim() : "";
      const body = typeof payload.body === "string" ? payload.body.trim() : "";
      if (!to || !subject || !body) {
        return {
          ok: false,
          provider: "google_workspace",
          verificationStatus: "NOT_VERIFIED",
          summary: "Email draft/send requires 'to', 'subject', and 'body'.",
          error: "Missing email fields.",
        };
      }
      const rawMime = Buffer.from(
        `To: ${to}\r\nSubject: ${subject}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${body}`,
        "utf8",
      ).toString("base64url");
      if (action === "gmail_draft") {
        return callGoogleApi({
          url: "https://gmail.googleapis.com/gmail/v1/users/me/drafts",
          method: "POST",
          body: { message: { raw: rawMime } },
          requiredScopes: ["https://www.googleapis.com/auth/gmail.compose"],
          okSummary: `Saved Gmail draft to '${to}' with subject '${subject}'.`,
        });
      }
      return callGoogleApi({
        url: "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
        method: "POST",
        body: { raw: rawMime },
        requiredScopes: ["https://www.googleapis.com/auth/gmail.send"],
        okSummary: `Sent Gmail message to '${to}' with subject '${subject}'.`,
      });
    }

    return {
      ok: false,
      provider: "google_workspace",
      verificationStatus: "NOT_VERIFIED",
      summary: `Unsupported Google Workspace action '${action}'.`,
    };
  },
};

const webhookOfficialAdapter: OfficialIntegrationAdapter = {
  provider: "webhook_official",
  displayName: "Signed HTTPS Webhook Adapter",
  allowedScopes: ["webhook:dispatch"],
  validateEligibility({ scopes }) {
    const invalid = scopes.filter(
      (s) => !webhookOfficialAdapter.allowedScopes.includes(s),
    );
    if (invalid.length > 0) {
      return {
        eligible: false,
        status: "error",
        reason: `Unsupported scopes: ${invalid.join(", ")}`,
      };
    }
    return {
      eligible: true,
      status: "connected",
      reason: "HTTPS Webhook adapter ready (SSRF-guarded).",
    };
  },
  async executeAction({ payload, decryptedSecret, metadata }) {
    const endpoint =
      typeof metadata.endpointUrl === "string"
        ? metadata.endpointUrl.trim()
        : typeof payload.endpointUrl === "string"
          ? payload.endpointUrl.trim()
          : typeof payload.targetUrl === "string"
            ? payload.targetUrl.trim()
            : "";
    if (!endpoint) {
      return {
        ok: false,
        provider: "webhook_official",
        verificationStatus: "NOT_VERIFIED",
        summary: "Missing HTTPS webhook endpoint URL.",
      };
    }
    const ssrf = await validateOutboundHttpsUrl(endpoint);
    if (!ssrf.ok) {
      return {
        ok: false,
        provider: "webhook_official",
        verificationStatus: "REAL",
        summary: ssrf.reason || "SSRF blocked webhook URL.",
        error: ssrf.reason,
      };
    }
    try {
      const bodyStr = JSON.stringify(payload.body ?? {});
      const sig = crypto
        .createHmac("sha256", decryptedSecret)
        .update(bodyStr)
        .digest("hex");
      const resp = await fetch(ssrf.normalizedUrl!, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Cosmic-Signature": `sha256=${sig}`,
        },
        body: bodyStr,
        signal: AbortSignal.timeout(8000),
      });
      return {
        ok: resp.ok,
        provider: "webhook_official",
        verificationStatus: "REAL",
        summary: `Webhook returned HTTP ${resp.status}.`,
        data: { status: resp.status },
      };
    } catch (err) {
      return {
        ok: false,
        provider: "webhook_official",
        verificationStatus: "NOT_VERIFIED",
        summary: "Webhook request failed.",
        error: err instanceof Error ? err.message : "Network error",
      };
    }
  },
};

export const INTEGRATION_ADAPTERS: Record<
  OfficialIntegrationProvider,
  OfficialIntegrationAdapter
> = {
  instagram_professional: instagramProfessionalAdapter,
  google_workspace: googleWorkspaceAdapter,
  webhook_official: webhookOfficialAdapter,
};

function toPublicIntegration(
  row: typeof mobileAutonomyIntegrationsTable.$inferSelect,
): PublicIntegrationRecord {
  const hasSecret = Boolean(row.encryptedSecret && row.nonce && row.authTag);
  const metadata =
    row.metadata && typeof row.metadata === "object" ? row.metadata : {};
  const rawHint =
    typeof metadata.tokenHint === "string" ? metadata.tokenHint : null;
  return {
    id: row.id,
    provider: row.provider,
    accountLabel: row.accountLabel,
    accountType: row.accountType,
    eligible: row.eligible,
    eligibilityReason: row.eligibilityReason ?? null,
    scopes: Array.isArray(row.scopes) ? row.scopes : [],
    hasSecret,
    hasEncryptedSecret: hasSecret,
    tokenHint: hasSecret ? rawHint ?? "****" : null,
    status: row.status,
    expiresAt: row.expiresAt ? new Date(row.expiresAt).toISOString() : null,
    lastVerifiedAt: row.lastVerifiedAt
      ? new Date(row.lastVerifiedAt).toISOString()
      : null,
    metadata,
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
}

export async function listUserIntegrations(
  userId: string,
): Promise<PublicIntegrationRecord[]> {
  const rows = await db
    .select()
    .from(mobileAutonomyIntegrationsTable)
    .where(eq(mobileAutonomyIntegrationsTable.userId, userId));
  return rows.map(toPublicIntegration);
}

export async function getUserIntegrationForProvider(
  userId: string,
  provider: OfficialIntegrationProvider,
): Promise<{
  record: PublicIntegrationRecord;
  decryptToken: () => string | null;
} | null> {
  const [row] = await db
    .select()
    .from(mobileAutonomyIntegrationsTable)
    .where(
      and(
        eq(mobileAutonomyIntegrationsTable.userId, userId),
        eq(mobileAutonomyIntegrationsTable.provider, provider),
      ),
    )
    .limit(1);
  if (!row) return null;
  return {
    record: toPublicIntegration(row),
    decryptToken: () => {
      if (!row.encryptedSecret || !row.nonce || !row.authTag) return null;
      return decryptIntegrationSecret({
        userId,
        provider,
        encryptedSecret: row.encryptedSecret,
        nonce: row.nonce,
        authTag: row.authTag,
      });
    },
  };
}

export async function upsertUserIntegration(input: {
  userId: string;
  provider: OfficialIntegrationProvider;
  accountLabel: string;
  accountType: string;
  scopes: string[];
  accessToken?: string;
  expiresAt?: string | null;
  metadata?: Record<string, unknown>;
  verifyRemote?: boolean;
}): Promise<PublicIntegrationRecord> {
  const adapter = INTEGRATION_ADAPTERS[input.provider];
  if (!adapter) {
    throw new Error(`Unsupported integration provider '${input.provider}'.`);
  }

  const eligibility = adapter.validateEligibility({
    accountType: input.accountType,
    scopes: input.scopes,
  });

  let encryptedSecret: string | null = null;
  let nonce: string | null = null;
  let authTag: string | null = null;

  if (input.accessToken && input.accessToken.trim()) {
    const enc = encryptIntegrationSecret({
      userId: input.userId,
      provider: input.provider,
      plaintext: input.accessToken,
    });
    encryptedSecret = enc.encryptedSecret;
    nonce = enc.nonce;
    authTag = enc.authTag;
  }

  let status: string = eligibility.status;
  let eligibilityReason = eligibility.reason;
  let lastVerifiedAt: Date | null = null;

  if (
    eligibility.eligible &&
    input.verifyRemote &&
    input.accessToken &&
    adapter.verifyRemoteConnection
  ) {
    const check = await adapter.verifyRemoteConnection({
      accessToken: input.accessToken,
      metadata: input.metadata,
    });
    if (!check.ok && check.verificationStatus === "REAL") {
      status = "error";
      eligibilityReason = check.reason;
    } else if (check.ok) {
      lastVerifiedAt = new Date();
      eligibilityReason = `${eligibility.reason} ${check.reason}`;
    }
  }

  const [existing] = await db
    .select()
    .from(mobileAutonomyIntegrationsTable)
    .where(
      and(
        eq(mobileAutonomyIntegrationsTable.userId, input.userId),
        eq(mobileAutonomyIntegrationsTable.provider, input.provider),
      ),
    )
    .limit(1);

  const now = new Date();
  const id = existing?.id ?? crypto.randomUUID();
  const parsedExpiresAt = input.expiresAt ? new Date(input.expiresAt) : null;
  const safeExpiresAt =
    parsedExpiresAt && !Number.isNaN(parsedExpiresAt.getTime())
      ? parsedExpiresAt
      : null;

  const tokenHint =
    input.accessToken && input.accessToken.trim()
      ? input.accessToken.trim().length >= 8
        ? `****${input.accessToken.trim().slice(-4)}`
        : "****"
      : typeof existing?.metadata?.tokenHint === "string"
        ? existing.metadata.tokenHint
        : null;

  const mergedMetadata: Record<string, unknown> = {
    ...(existing?.metadata && typeof existing.metadata === "object" ? existing.metadata : {}),
    ...(input.metadata ?? {}),
    ...(tokenHint ? { tokenHint } : {}),
  };

  const rowValues = {
    id,
    userId: input.userId,
    provider: input.provider,
    accountLabel: input.accountLabel.trim().slice(0, 120) || input.provider,
    accountType: input.accountType,
    eligible: eligibility.eligible,
    eligibilityReason,
    scopes: input.scopes,
    encryptedSecret: encryptedSecret ?? existing?.encryptedSecret ?? null,
    nonce: nonce ?? existing?.nonce ?? null,
    authTag: authTag ?? existing?.authTag ?? null,
    status:
      encryptedSecret || existing?.encryptedSecret
        ? status
        : eligibility.eligible
          ? "disconnected"
          : status,
    expiresAt: safeExpiresAt,
    lastVerifiedAt,
    metadata: mergedMetadata,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };

  if (existing) {
    await db
      .update(mobileAutonomyIntegrationsTable)
      .set(rowValues)
      .where(eq(mobileAutonomyIntegrationsTable.id, existing.id));
  } else {
    await db.insert(mobileAutonomyIntegrationsTable).values(rowValues);
  }

  await recordGovernanceAudit({
    userId: input.userId,
    action: "mobile_autonomy:integration_upsert",
    resourceType: "mobile_autonomy_integration",
    resourceId: id,
    status: eligibility.eligible ? "completed" : "denied",
    metadata: {
      provider: input.provider,
      accountType: input.accountType,
      eligible: eligibility.eligible,
      scopes: input.scopes,
    },
  });

  const [saved] = await db
    .select()
    .from(mobileAutonomyIntegrationsTable)
    .where(eq(mobileAutonomyIntegrationsTable.id, id))
    .limit(1);

  return toPublicIntegration(saved ?? (rowValues as typeof mobileAutonomyIntegrationsTable.$inferSelect));
}

export async function disconnectUserIntegration(
  userId: string,
  provider: OfficialIntegrationProvider,
): Promise<boolean> {
  const [existing] = await db
    .select()
    .from(mobileAutonomyIntegrationsTable)
    .where(
      and(
        eq(mobileAutonomyIntegrationsTable.userId, userId),
        eq(mobileAutonomyIntegrationsTable.provider, provider),
      ),
    )
    .limit(1);
  if (!existing) return false;

  await db
    .delete(mobileAutonomyIntegrationsTable)
    .where(
      and(
        eq(mobileAutonomyIntegrationsTable.id, existing.id),
        eq(mobileAutonomyIntegrationsTable.userId, userId),
      ),
    );

  await recordGovernanceAudit({
    userId,
    action: "mobile_autonomy:integration_disconnect",
    resourceType: "mobile_autonomy_integration",
    resourceId: existing.id,
    status: "completed",
    metadata: { provider },
  });

  return true;
}
