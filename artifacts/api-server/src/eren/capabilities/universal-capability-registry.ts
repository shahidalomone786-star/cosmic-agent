import type { ActionRiskTier, ExecutionChannel } from "@workspace/db";
import {
  CAPABILITY_DEFINITIONS,
  getCapabilityRegistrySnapshot,
} from "../../mobile-autonomy/capability-registry";
import { listUserIntegrations } from "../../mobile-autonomy/official-integrations";
import { getErenFunctionDeclarations } from "../eren-tools";
import {
  listUserMcpServers,
  listUserMcpTools,
  type McpHealthStatus,
  type McpTrustTier,
} from "../mcp";

export type CapabilityAvailabilityState =
  | "available"
  | "requires_consent"
  | "requires_auth"
  | "requires_user_gesture"
  | "unavailable";

export interface CapabilityAuthRequirement {
  kind:
    | "none"
    | "session"
    | "oauth"
    | "mcp_credentials"
    | "explicit_approval"
    | "user_gesture";
  provider?: string;
  scopes?: string[];
  connected: boolean;
  details: string;
}

export interface UniversalCapability {
  id: string;
  name: string;
  provider: string;
  sourceKind:
    | "native_eren"
    | "cloud_browser"
    | "official_api"
    | "android_web_bridge"
    | "human_handoff"
    | "workflow"
    | "mcp";
  description: string;
  inputSchema: Record<string, unknown>;
  requiredPermissions: string[];
  riskTier: ActionRiskTier;
  executionChannel: ExecutionChannel;
  authRequirement: CapabilityAuthRequirement;
  availability: CapabilityAvailabilityState;
  availabilityReason?: string;
  approvalRequired: boolean;
  serverId?: string;
  serverSlug?: string;
  toolName?: string;
  trustTier?: McpTrustTier;
  healthStatus?: McpHealthStatus;
  schemaHash?: string;
  collisionResolvedFrom?: string;
}

export interface UniversalCapabilityDiscoveryResult {
  capabilities: UniversalCapability[];
  totalCount: number;
  availableCount: number;
  countsByChannel: Record<string, number>;
  degradedMcpServers: Array<{
    id: string;
    slug: string;
    name: string;
    status: string;
    healthStatus: string;
    lastError: string | null;
  }>;
}

const READ_ONLY_NATIVE_TOOLS = new Set([
  "read_file",
  "list_files",
  "search_files",
  "code_outline",
  "find_references",
  "get_diagnostics",
  "preview_check",
  "preview_screenshot",
  "get_design_dna",
  "search_visual_assets",
  "get_visual_asset",
  "list_attached_assets",
  "search_memory",
  "get_project_context",
  "get_memory_preferences",
  "web_search",
  "fetch_url",
  "read_process_logs",
  "discover_capabilities",
]);

const HIGH_RISK_NATIVE_TOOLS = new Set([
  "delete_file",
  "run_command",
  "set_env",
  "db_execute",
  "delete_memory",
  "execute_mcp_tool",
]);

function classifyNativeToolRisk(toolName: string): ActionRiskTier {
  if (HIGH_RISK_NATIVE_TOOLS.has(toolName)) return "high";
  if (READ_ONLY_NATIVE_TOOLS.has(toolName)) return "low";
  return "medium";
}

function normalizeJsonSchemaFromGemini(
  params: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!params || typeof params !== "object") {
    return { type: "object", properties: {} };
  }
  const convertNode = (node: unknown): Record<string, unknown> => {
    if (!node || typeof node !== "object") return { type: "string" };
    const rec = node as Record<string, unknown>;
    const rawType = typeof rec.type === "string" ? rec.type.toLowerCase() : "object";
    const mapped: Record<string, unknown> = { type: rawType };
    if (typeof rec.description === "string") {
      mapped.description = rec.description;
    }
    if (Array.isArray(rec.required)) {
      mapped.required = rec.required.filter((item): item is string => typeof item === "string");
    }
    if (rec.properties && typeof rec.properties === "object") {
      const props: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rec.properties as Record<string, unknown>)) {
        props[k] = convertNode(v);
      }
      mapped.properties = props;
    }
    if (rec.items && typeof rec.items === "object") {
      mapped.items = convertNode(rec.items);
    }
    if (Array.isArray(rec.enum)) {
      mapped.enum = rec.enum;
    }
    return mapped;
  };
  return convertNode(params);
}

function priorityScoreForSource(cap: UniversalCapability): number {
  switch (cap.sourceKind) {
    case "official_api":
      return 100;
    case "native_eren":
      return 90;
    case "cloud_browser":
    case "workflow":
      return 80;
    case "android_web_bridge":
    case "human_handoff":
      return 70;
    case "mcp": {
      if (cap.trustTier === "official") return 65;
      if (cap.trustTier === "verified") return 60;
      if (cap.trustTier === "community") return 50;
      return 40;
    }
  }
}

export async function discoverCapabilitiesForUser(input: {
  userId?: string;
  query?: string;
  channel?: ExecutionChannel;
  includeUnavailable?: boolean;
}): Promise<UniversalCapabilityDiscoveryResult> {
  const byId = new Map<string, UniversalCapability>();
  const degradedMcpServers: UniversalCapabilityDiscoveryResult["degradedMcpServers"] = [];

  const registerCap = (candidate: UniversalCapability) => {
    const existing = byId.get(candidate.id);
    if (!existing) {
      byId.set(candidate.id, candidate);
      return;
    }
    // Deterministic canonical preference without silently clobbering secondary tools
    const existingScore = priorityScoreForSource(existing);
    const candidateScore = priorityScoreForSource(candidate);
    if (candidateScore > existingScore) {
      const namespacedExistingId = `${existing.id}::${existing.provider}`;
      byId.set(namespacedExistingId, {
        ...existing,
        id: namespacedExistingId,
        collisionResolvedFrom: existing.id,
      });
      byId.set(candidate.id, candidate);
    } else {
      const namespacedCandidateId = `${candidate.id}::${candidate.provider}`;
      byId.set(namespacedCandidateId, {
        ...candidate,
        id: namespacedCandidateId,
        collisionResolvedFrom: candidate.id,
      });
    }
  };

  // 1. Mobile Autonomy, Cloud Browser, Official API, Workflow & Human Handoff Capabilities
  const snapshot = getCapabilityRegistrySnapshot();
  const userIntegrations = input.userId
    ? await listUserIntegrations(input.userId).catch(() => [])
    : [];
  const integrationByProvider = new Map(
    userIntegrations.map((item) => [item.provider, item]),
  );

  for (const def of CAPABILITY_DEFINITIONS) {
    const snapEntry = snapshot.capabilities.find((c) => c.id === def.id);
    let availability: CapabilityAvailabilityState =
      snapEntry?.availability === "unavailable"
        ? "unavailable"
        : snapEntry?.availability === "requires_user_gesture"
          ? "requires_user_gesture"
          : "available";
    let availabilityReason = snapEntry?.availabilityReason;
    let authRequirement: CapabilityAuthRequirement = {
      kind: def.requiresApproval ? "explicit_approval" : "session",
      connected: true,
      details: def.requiresApproval
        ? "Requires explicit parameter-bound user approval."
        : "Available for authenticated workspace sessions.",
    };

    if (def.executionChannel === "OFFICIAL_API") {
      const providerKey = def.id.includes("instagram_pro")
        ? "instagram_professional"
        : def.id.includes("google_workspace") || def.id.includes("comms")
          ? "google_workspace"
          : def.id.includes("webhook")
            ? "webhook_official"
            : null;
      if (providerKey) {
        const connected = integrationByProvider.get(providerKey);
        const isEligibleConnected = Boolean(
          connected && connected.status === "connected" && connected.eligible,
        );
        authRequirement = {
          kind: "oauth",
          provider: providerKey,
          scopes: connected?.scopes ?? [],
          connected: isEligibleConnected,
          details: isEligibleConnected
            ? `Connected ${connected!.accountLabel} (${connected!.accountType}).`
            : connected
              ? connected.eligibilityReason || `Integration '${providerKey}' is ${connected.status}.`
              : `Connect '${providerKey}' in Integrations before invoking.`,
        };
        if (!isEligibleConnected) {
          availability = "requires_auth";
          availabilityReason = authRequirement.details;
        }
      }
    } else if (def.executionChannel === "ANDROID_WEB_BRIDGE") {
      authRequirement = {
        kind: "user_gesture",
        connected: true,
        details: "Requires user tap or PWA file/share selection in mobile browser.",
      };
    }

    const sourceKind: UniversalCapability["sourceKind"] =
      def.id.startsWith("workflow.")
        ? "workflow"
        : def.executionChannel === "CLOUD_BROWSER"
          ? "cloud_browser"
          : def.executionChannel === "OFFICIAL_API"
            ? "official_api"
            : def.executionChannel === "ANDROID_WEB_BRIDGE"
              ? "android_web_bridge"
              : "human_handoff";

    registerCap({
      id: def.id,
      name: def.title,
      provider: sourceKind,
      sourceKind,
      description: def.description,
      inputSchema: { type: "object", properties: {} },
      requiredPermissions: [...def.requiredPermissions],
      riskTier: def.riskLevel,
      executionChannel: def.executionChannel,
      authRequirement,
      availability,
      availabilityReason,
      approvalRequired: def.requiresApproval,
    });
  }

  // 2. Native Eren Workspace & Runtime Tools
  for (const decl of getErenFunctionDeclarations()) {
    const riskTier = classifyNativeToolRisk(decl.name);
    const isBrowserTool = decl.name === "cloud_browser" || decl.name === "preview_screenshot";
    registerCap({
      id: `eren.${decl.name}`,
      name: decl.name,
      provider: "eren_native",
      sourceKind: "native_eren",
      description: decl.description,
      inputSchema: normalizeJsonSchemaFromGemini(
        decl.parameters as unknown as Record<string, unknown>,
      ),
      requiredPermissions:
        riskTier === "high"
          ? ["authenticated_user", "explicit_user_approval"]
          : ["authenticated_user"],
      riskTier,
      executionChannel: isBrowserTool ? "CLOUD_BROWSER" : "OFFICIAL_API",
      authRequirement: {
        kind: riskTier === "high" ? "explicit_approval" : "session",
        connected: true,
        details:
          riskTier === "high"
            ? "Native Eren tool gated by session auth + parameter approval."
            : "Native Eren workspace tool available in active session.",
      },
      availability: "available",
      approvalRequired: riskTier === "high",
      toolName: decl.name,
    });
  }

  // 3. Connected Per-User MCP Servers & Discovered Tools (resilient if MCP DB/server degraded)
  if (input.userId) {
    try {
      const [servers, tools] = await Promise.all([
        listUserMcpServers(input.userId),
        listUserMcpTools({ userId: input.userId }),
      ]);
      const serverById = new Map(servers.map((s) => [s.id, s]));

      for (const server of servers) {
        if (
          server.status === "error" ||
          server.status === "degraded" ||
          server.status === "disconnected" ||
          server.status === "revoked" ||
          server.healthStatus === "unreachable" ||
          server.healthStatus === "degraded"
        ) {
          degradedMcpServers.push({
            id: server.id,
            slug: server.slug,
            name: server.name,
            status: server.status,
            healthStatus: server.healthStatus,
            lastError: server.lastError,
          });
        }
      }

      for (const tool of tools) {
        const srv = serverById.get(tool.serverId);
        if (!srv) continue;
        const serverActive =
          srv.status === "connected" &&
          srv.userConsented &&
          !srv.revokedAt &&
          srv.healthStatus !== "unreachable";
        const schemaMatches =
          !tool.requiresConsent ||
          (tool.userApproved && tool.approvedSchemaHash === tool.schemaHash);

        let availability: CapabilityAvailabilityState = "available";
        let availabilityReason: string | undefined;

        if (!tool.enabled) {
          availability = "unavailable";
          availabilityReason = `Tool '${tool.toolName}' is disabled by user.`;
        } else if (!serverActive) {
          const needsCredentials =
            srv.authMode !== "none" && !srv.hasCredentials && !srv.oauthConnected;
          availability = needsCredentials ? "requires_auth" : "unavailable";
          availabilityReason =
            srv.lastError ||
            `MCP server '${srv.name}' is ${srv.status} (health=${srv.healthStatus}).`;
        } else if (!schemaMatches) {
          availability = "requires_consent";
          availabilityReason = tool.userApproved
            ? "Tool schema changed since last approval; re-consent required."
            : "Mutating/high-risk MCP tool requires explicit user consent.";
        }

        registerCap({
          id: tool.capabilityId,
          name: tool.title || tool.toolName,
          provider: `mcp:${srv.slug}`,
          sourceKind: "mcp",
          description: tool.description,
          inputSchema: tool.inputSchema,
          requiredPermissions: tool.requiredPermissions,
          riskTier: tool.riskTier,
          executionChannel: "MCP",
          authRequirement: {
            kind:
              srv.authMode !== "none" && !srv.hasCredentials && !srv.oauthConnected
                ? "mcp_credentials"
                : tool.requiresConsent
                  ? "explicit_approval"
                  : "session",
            provider: `mcp:${srv.slug}`,
            scopes: srv.scopes,
            connected: serverActive,
            details: serverActive
              ? `Connected via ${srv.transport} (${srv.trustTier}).`
              : availabilityReason || `Server '${srv.name}' is ${srv.status}.`,
          },
          availability,
          availabilityReason,
          approvalRequired: tool.requiresConsent || tool.riskTier !== "low",
          serverId: srv.id,
          serverSlug: srv.slug,
          toolName: tool.toolName,
          trustTier: srv.trustTier,
          healthStatus: srv.healthStatus,
          schemaHash: tool.schemaHash,
        });
      }
    } catch {
      // Degraded MCP state must never prevent native capabilities from loading
    }
  }

  let list = Array.from(byId.values());

  if (input.channel) {
    list = list.filter((c) => c.executionChannel === input.channel);
  }
  if (input.includeUnavailable === false) {
    list = list.filter((c) => c.availability !== "unavailable");
  }
  if (input.query?.trim()) {
    const terms = input.query
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length >= 2);
    if (terms.length > 0) {
      const scored = list
        .map((cap) => {
          const hay = `${cap.id} ${cap.name} ${cap.provider} ${cap.description}`.toLowerCase();
          let hits = 0;
          for (const term of terms) {
            if (hay.includes(term)) hits += 1;
          }
          return { cap, score: hits * 10 + priorityScoreForSource(cap) / 100 };
        })
        .filter((item) => item.score >= 10)
        .sort((a, b) => b.score - a.score);
      list = scored.map((item) => item.cap);
    }
  } else {
    list.sort(
      (a, b) => priorityScoreForSource(b) - priorityScoreForSource(a) || a.id.localeCompare(b.id),
    );
  }

  const countsByChannel: Record<string, number> = {};
  let availableCount = 0;
  for (const cap of list) {
    countsByChannel[cap.executionChannel] =
      (countsByChannel[cap.executionChannel] ?? 0) + 1;
    if (cap.availability === "available") availableCount += 1;
  }

  return {
    capabilities: list,
    totalCount: list.length,
    availableCount,
    countsByChannel,
    degradedMcpServers,
  };
}

export async function resolveCapabilityById(
  userId: string | undefined,
  capabilityId: string,
): Promise<UniversalCapability | null> {
  const res = await discoverCapabilitiesForUser({
    userId,
    includeUnavailable: true,
  });
  return res.capabilities.find((c) => c.id === capabilityId) ?? null;
}
