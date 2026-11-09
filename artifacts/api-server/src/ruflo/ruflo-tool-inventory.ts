import { createDefaultRufloToolRegistry, type RufloUnifiedToolDefinition } from "./ruflo-tool-registry";
import { buildRufloCertificationReport, type RufloCertificationStatus } from "./ruflo-certification";
import type { RufloToolAuditRecord } from "./ruflo-audit";

export type RufloToolInventoryStatus = {
  registered: true;
  implemented: boolean;
  enabled: boolean;
  tested: boolean;
  integrationTested: boolean;
  liveExecuted: boolean;
  durablyAudited: boolean;
  certificationStatus: RufloCertificationStatus;
};

export type RufloToolInventoryRecord = {
  id: string;
  name: string;
  category: string;
  description: string;
  status: RufloToolInventoryStatus;
  inputSchema: RufloUnifiedToolDefinition["inputSchema"];
  outputSchema?: RufloUnifiedToolDefinition["outputSchema"];
  handler: string;
  adapter: string;
  dependencies: string[];
  capabilities: {
    read: boolean;
    write: boolean;
    execute: boolean;
    network: boolean;
    repositoryMutation: boolean;
    secretAccess: boolean;
    browserInteraction: boolean;
    processSpawn: boolean;
  };
  permissions: RufloUnifiedToolDefinition["permissions"];
  timeoutMs: number;
  cancellation: "request-signal-and-parent-deadline-context";
  retry: "session-bounded-retry-classification";
  errorHandling: "canonical-error-taxonomy";
  audit: "in-memory-and-durable-sink";
  disabledReason?: string;
};

export function buildRufloToolInventory(
  registry = createDefaultRufloToolRegistry(),
  evidence: {
    records?: readonly RufloToolAuditRecord[];
    durableRecordIds?: ReadonlySet<string>;
  } = {},
): RufloToolInventoryRecord[] {
  const certification = evidence.records
    ? new Map(
      buildRufloCertificationReport(
        registry,
        evidence.records,
        evidence.durableRecordIds ?? new Set<string>(),
      ).matrix.map((record) => [record.toolId, record]),
    )
    : undefined;
  return registry.list("ruflo").map((definition) => {
    const disabled = !definition.enabled || definition.executionAdapter === "disabled";
    const handler = handlerFor(definition);
    const certificationRecord = certification?.get(definition.id);
    const liveExecuted = Boolean(
      certificationRecord?.evidence.some((item) => item.status === "completed"),
    );
    const durablyAudited = Boolean(
      certificationRecord?.evidence.some((item) => item.durableAuditReference),
    );
    return {
      id: definition.id,
      name: definition.name,
      category: categoryFor(definition),
      description: definition.description,
      status: {
        registered: true,
        implemented: !disabled && definition.implementationKind !== "metadata-only",
        enabled: definition.enabled,
        tested: definition.testStatus === "verified",
        integrationTested: liveExecuted,
        liveExecuted,
        durablyAudited,
        certificationStatus: certificationRecord?.status
          ?? (disabled ? "INTENTIONALLY_DISABLED" : "IMPLEMENTED_UNVERIFIED"),
      },
      inputSchema: definition.inputSchema,
      outputSchema: definition.outputSchema,
      handler,
      adapter: definition.executionAdapter ?? "runtime-dispatch",
      dependencies: dependenciesFor(definition),
      capabilities: capabilitiesFor(definition),
      permissions: [...definition.permissions],
      timeoutMs: definition.timeoutMs,
      cancellation: "request-signal-and-parent-deadline-context",
      retry: "session-bounded-retry-classification",
      errorHandling: "canonical-error-taxonomy",
      audit: "in-memory-and-durable-sink",
      ...(disabled ? {
        disabledReason: definition.implementationKind === "metadata-only"
          ? "Metadata-only provenance; original authority surface is intentionally unavailable."
          : "Tool is intentionally disabled by the canonical registry policy.",
      } : {}),
    };
  });
}

function categoryFor(definition: RufloUnifiedToolDefinition): string {
  return definition.name.split(/[:/_-]/)[0] || "uncategorized";
}

function handlerFor(definition: RufloUnifiedToolDefinition): string {
  if (!definition.enabled || definition.executionAdapter === "disabled") return "none";
  if (definition.executionAdapter === "native") return "executePhase11NativeTool";
  if (definition.executionAdapter === "safe_plugin") return "executePhase11PluginAdapter";
  if (definition.executionAdapter === "sandboxed_terminal") return "executePhase10TerminalTool";
  if (definition.executionAdapter === "safe_browser") return "executePhase10BrowserTool";
  if (definition.executionAdapter === "bounded_evidence") return "executePhase10EvidenceTool";
  if (definition.id.startsWith("phase10_")) return "executePhase10ControlTool";
  if (["inspect_repository", "read_file", "memory_search", "memory_store", "memory_cleanup", "memory_stats", "agentdb_health", "guidance_capabilities", "system_info", "system_health"].includes(definition.id)) {
    return "executeNativeRufloTool";
  }
  return "executeNativeRufloTool/search-fallback";
}

function dependenciesFor(definition: RufloUnifiedToolDefinition): string[] {
  if (definition.executionAdapter === "safe_browser") return ["public HTTPS fetch policy"];
  if (definition.executionAdapter === "sandboxed_terminal") return ["workspace boundary", "fixed command policy"];
  if (definition.executionAdapter === "native") return ["server-owned native adapter"];
  if (definition.executionAdapter === "safe_plugin") return ["server-owned safe plugin adapter"];
  if (definition.executionAdapter === "bounded_evidence") return ["repository/workspace reader"];
  return ["canonical Ruflo runtime"];
}

function capabilitiesFor(definition: RufloUnifiedToolDefinition) {
  const permissions = new Set(definition.permissions);
  return {
    read: permissions.has("repository:read") || permissions.has("workspace:read") || permissions.has("memory:read") || permissions.has("mcp:read"),
    write: permissions.has("memory:write") || permissions.has("mcp:write"),
    execute: permissions.has("terminal:execute"),
    network: permissions.has("network:outbound"),
    repositoryMutation: false,
    secretAccess: false,
    browserInteraction: definition.executionAdapter === "safe_browser",
    processSpawn: definition.executionAdapter === "sandboxed_terminal",
  };
}
