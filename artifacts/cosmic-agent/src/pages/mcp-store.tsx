import { type FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'wouter';
import { AppIcon, AnimatedIcon } from '../icons';
import { captureSessionFromResponse, withSessionInit } from '@/lib/session-token';

export interface McpStoreUser {
  id: string;
  email: string;
}

type StoreTab = 'marketplace' | 'connected' | 'capabilities' | 'audit';

interface CatalogToolPreview {
  name: string;
  title: string;
  description: string;
  riskTier: 'low' | 'medium' | 'high';
  requiredPermissions: string[];
  inputSchema: Record<string, unknown>;
}

interface CatalogEntry {
  slug: string;
  name: string;
  publisher: string;
  description: string;
  category: string;
  trustTier: 'official' | 'verified' | 'community' | 'unverified';
  transport: 'streamable_http' | 'stdio';
  endpointUrl: string | null;
  authMode: 'none' | 'oauth' | 'bearer' | 'header';
  oauthProvider?: string;
  scopes: string[];
  requiredPermissions: string[];
  documentationUrl: string;
  installNotes: string;
  previewTools: CatalogToolPreview[];
}

interface McpServerRecord {
  id: string;
  userId: string;
  slug: string;
  name: string;
  publisher: string;
  description: string;
  category: string;
  trustTier: 'official' | 'verified' | 'community' | 'unverified';
  sourceKind: 'curated' | 'custom';
  transport: 'streamable_http' | 'stdio';
  endpointUrl: string | null;
  authMode: 'none' | 'oauth' | 'bearer' | 'header';
  oauthConnected: boolean;
  hasCredentials: boolean;
  scopes: string[];
  status: 'disconnected' | 'pending_auth' | 'connecting' | 'connected' | 'error' | 'revoked';
  healthStatus: 'unknown' | 'healthy' | 'degraded' | 'unhealthy';
  serverVersion: string | null;
  protocolVersion: string | null;
  schemaHash: string | null;
  lastHealthCheckAt: string | null;
  lastConnectedAt: string | null;
  lastError: string | null;
  latencyMs: number | null;
  isCustom: boolean;
  userConsented: boolean;
}

interface McpToolRecord {
  id: string;
  serverId: string;
  serverSlug?: string;
  serverName?: string;
  toolName: string;
  capabilityId: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  schemaHash: string;
  riskTier: 'low' | 'medium' | 'high';
  requiredPermissions: string[];
  requiresConsent: boolean;
  userApproved: boolean;
  approvedSchemaHash: string | null;
  approvedAt: string | null;
  enabled: boolean;
  lastCalledAt: string | null;
}

interface UnifiedCapability {
  id: string;
  name: string;
  provider: string;
  sourceKind: string;
  description: string;
  riskTier: 'low' | 'medium' | 'high';
  executionChannel: string;
  availability: string;
  availabilityReason?: string;
  approvalRequired: boolean;
}

interface McpAuditLog {
  id: string;
  serverId: string | null;
  serverSlug: string | null;
  action: string;
  toolName: string | null;
  capabilityId: string | null;
  riskTier: string | null;
  status: string;
  durationMs: number | null;
  error: string | null;
  createdAt: string;
}

const CATEGORIES = [
  'All',
  'Research',
  'Productivity',
  'Communication',
  'Development',
  'Files',
  'Databases',
] as const;

const TRUST_TIERS = ['all', 'official', 'verified', 'community', 'unverified'] as const;

async function mcpApi<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(
    path,
    withSessionInit({
      ...init,
      headers: {
        'Content-Type': 'application/json',
        ...(init?.headers ?? {}),
      },
    }),
  );
  const text = await res.text();
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = text ? (JSON.parse(text) as Record<string, unknown>) : null;
  } catch {
    parsed = null;
  }
  captureSessionFromResponse(path, res, parsed);
  if (!res.ok) {
    const errMsg =
      parsed && typeof parsed.error === 'string'
        ? parsed.error
        : text || `Request failed (${res.status})`;
    throw new Error(errMsg);
  }
  return (parsed ?? {}) as T;
}

function formatTrustLabel(tier: string): string {
  switch (tier) {
    case 'official':
      return 'Official';
    case 'verified':
      return 'Verified';
    case 'community':
      return 'Community';
    default:
      return 'Unverified Custom';
  }
}

function formatStatusLabel(status: string, health: string): {
  label: string;
  toneClass: string;
  icon: 'states.success' | 'states.warning' | 'states.error' | 'states.running' | 'chrome.info';
} {
  if (status === 'connected' && health === 'healthy') {
    return { label: 'Connected · Healthy', toneClass: 'text-[var(--green)]', icon: 'states.success' };
  }
  if (status === 'connected' && health === 'degraded') {
    return { label: 'Connected · Degraded', toneClass: 'text-[var(--warning)]', icon: 'states.warning' };
  }
  if (status === 'connected') {
    return { label: 'Connected', toneClass: 'text-[var(--green)]', icon: 'states.success' };
  }
  if (status === 'connecting') {
    return { label: 'Connecting', toneClass: 'text-[var(--text)]', icon: 'states.running' };
  }
  if (status === 'error' || status === 'revoked') {
    return {
      label: status === 'revoked' ? 'Access Revoked' : 'Connection Error',
      toneClass: 'text-[var(--danger)]',
      icon: 'states.error',
    };
  }
  return { label: 'Disconnected', toneClass: 'text-[var(--muted)]', icon: 'chrome.info' };
}

export default function McpStorePage({ user }: { user: McpStoreUser }) {
  const [activeTab, setActiveTab] = useState<StoreTab>('marketplace');
  const [searchQuery, setSearchQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<string>('All');
  const [trustFilter, setTrustFilter] = useState<string>('all');

  const [catalog, setCatalog] = useState<CatalogEntry[]>([]);
  const [servers, setServers] = useState<McpServerRecord[]>([]);
  const [tools, setTools] = useState<McpToolRecord[]>([]);
  const [capabilities, setCapabilities] = useState<UnifiedCapability[]>([]);
  const [countsByChannel, setCountsByChannel] = useState<Record<string, number>>({});
  const [auditLogs, setAuditLogs] = useState<McpAuditLog[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [selectedServerId, setSelectedServerId] = useState<string | null>(null);

  // Connect Curated Modal State
  const [connectCatalogTarget, setConnectCatalogTarget] = useState<CatalogEntry | null>(null);
  const [catalogToken, setCatalogToken] = useState('');
  const [catalogConnectNow, setCatalogConnectNow] = useState(false);

  // Connect Custom Modal State
  const [customModalOpen, setCustomModalOpen] = useState(false);
  const [customSlug, setCustomSlug] = useState('');
  const [customName, setCustomName] = useState('');
  const [customPublisher, setCustomPublisher] = useState('');
  const [customCategory, setCustomCategory] = useState('Development');
  const [customEndpointUrl, setCustomEndpointUrl] = useState('');
  const [customAuthMode, setCustomAuthMode] = useState<'none' | 'bearer'>('none');
  const [customToken, setCustomToken] = useState('');
  const [customDescription, setCustomDescription] = useState('');
  const [customConsented, setCustomConsented] = useState(false);

  // Tool Invocation Runner
  const [runnerTool, setRunnerTool] = useState<McpToolRecord | null>(null);
  const [runnerArgsJson, setRunnerArgsJson] = useState('{}');
  const [runnerResult, setRunnerResult] = useState<string | null>(null);

  const loadAllData = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const [catRes, srvRes, toolsRes, capRes, auditRes] = await Promise.all([
        mcpApi<{ entries: CatalogEntry[] }>('/api/mcp-store/catalog'),
        mcpApi<{ servers: McpServerRecord[] }>('/api/mcp-store/servers'),
        mcpApi<{ tools: McpToolRecord[] }>('/api/mcp-store/tools'),
        mcpApi<{
          capabilities: UnifiedCapability[];
          countsByChannel: Record<string, number>;
        }>('/api/mcp-store/capabilities'),
        mcpApi<{ logs: McpAuditLog[] }>('/api/mcp-store/audit?limit=50'),
      ]);
      setCatalog(catRes.entries ?? []);
      setServers(srvRes.servers ?? []);
      setTools(toolsRes.tools ?? []);
      setCapabilities(capRes.capabilities ?? []);
      setCountsByChannel(capRes.countsByChannel ?? {});
      setAuditLogs(auditRes.logs ?? []);
      setSelectedServerId((prev) =>
        prev && (srvRes.servers ?? []).some((s) => s.id === prev)
          ? prev
          : srvRes.servers?.[0]?.id ?? null,
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load MCP Marketplace.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAllData();
  }, [loadAllData]);

  const filteredCatalog = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return catalog.filter((entry) => {
      if (categoryFilter !== 'All' && entry.category !== categoryFilter) return false;
      if (trustFilter !== 'all' && entry.trustTier !== trustFilter) return false;
      if (!q) return true;
      return (
        entry.name.toLowerCase().includes(q) ||
        entry.publisher.toLowerCase().includes(q) ||
        entry.description.toLowerCase().includes(q) ||
        entry.slug.toLowerCase().includes(q) ||
        entry.previewTools.some((t) => t.name.toLowerCase().includes(q))
      );
    });
  }, [catalog, categoryFilter, trustFilter, searchQuery]);

  const filteredCapabilities = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return capabilities.filter((cap) => {
      if (!q) return true;
      return (
        cap.id.toLowerCase().includes(q) ||
        cap.name.toLowerCase().includes(q) ||
        cap.provider.toLowerCase().includes(q) ||
        cap.description.toLowerCase().includes(q)
      );
    });
  }, [capabilities, searchQuery]);

  const connectedBySlug = useMemo(() => {
    const map = new Map<string, McpServerRecord>();
    for (const s of servers) map.set(s.slug, s);
    return map;
  }, [servers]);

  const selectedServer = useMemo(
    () => servers.find((s) => s.id === selectedServerId) ?? null,
    [servers, selectedServerId],
  );

  const selectedServerTools = useMemo(
    () => tools.filter((t) => t.serverId === selectedServer?.id),
    [tools, selectedServer],
  );

  const handleInstallCatalog = async (e: FormEvent) => {
    e.preventDefault();
    if (!connectCatalogTarget) return;
    setBusyAction(`install:${connectCatalogTarget.slug}`);
    setErrorMsg(null);
    setNotice(null);
    try {
      const creds =
        catalogToken.trim().length > 0
          ? connectCatalogTarget.authMode === 'oauth'
            ? { oauthAccessToken: catalogToken.trim() }
            : { bearerToken: catalogToken.trim() }
          : undefined;
      const res = await mcpApi<{
        server: McpServerRecord;
        connected: boolean;
        connectionError?: string;
      }>('/api/mcp-store/servers', {
        method: 'POST',
        body: JSON.stringify({
          catalogSlug: connectCatalogTarget.slug,
          credentials: creds,
          userConsented: true,
          connectNow: catalogConnectNow,
        }),
      });
      setConnectCatalogTarget(null);
      setCatalogToken('');
      await loadAllData();
      setSelectedServerId(res.server.id);
      setActiveTab('connected');
      if (res.connectionError) {
        setNotice(`Registered ${res.server.name}. Remote handshake note: ${res.connectionError}`);
      } else {
        setNotice(`Registered ${res.server.name} securely.`);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to register MCP server.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleInstallCustom = async (e: FormEvent) => {
    e.preventDefault();
    setBusyAction('install:custom');
    setErrorMsg(null);
    setNotice(null);
    try {
      const normalizedSlug = customSlug
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9-_]+/g, '-');
      const res = await mcpApi<{
        server: McpServerRecord;
        connected: boolean;
        connectionError?: string;
      }>('/api/mcp-store/servers', {
        method: 'POST',
        body: JSON.stringify({
          slug: normalizedSlug,
          name: customName.trim(),
          publisher: customPublisher.trim() || 'Custom Publisher',
          description: customDescription.trim() || 'Custom HTTPS MCP connector',
          category: customCategory,
          transport: 'streamable_http',
          endpointUrl: customEndpointUrl.trim(),
          authMode: customAuthMode,
          credentials:
            customAuthMode === 'bearer' && customToken.trim()
              ? { bearerToken: customToken.trim() }
              : undefined,
          userConsented: customConsented,
          connectNow: true,
        }),
      });
      setCustomModalOpen(false);
      setCustomSlug('');
      setCustomName('');
      setCustomPublisher('');
      setCustomEndpointUrl('');
      setCustomToken('');
      setCustomDescription('');
      setCustomConsented(false);
      await loadAllData();
      setSelectedServerId(res.server.id);
      setActiveTab('connected');
      setNotice(
        res.connectionError
          ? `Registered ${res.server.name}; connect probe returned: ${res.connectionError}`
          : `Connected custom MCP server ${res.server.name}.`,
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Custom MCP server rejected.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleDiscoverServer = async (serverId: string) => {
    setBusyAction(`discover:${serverId}`);
    setErrorMsg(null);
    try {
      const res = await mcpApi<{
        discovery: {
          tools: McpToolRecord[];
          revokedApprovalToolNames: string[];
        };
      }>(`/api/mcp-store/servers/${encodeURIComponent(serverId)}/discover`, {
        method: 'POST',
      });
      await loadAllData();
      const revokedCount = res.discovery.revokedApprovalToolNames.length;
      setNotice(
        `Discovered ${res.discovery.tools.length} tool(s).${
          revokedCount > 0 ? ` Auto-revoked ${revokedCount} tool approval(s) due to schema change.` : ''
        }`,
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Discovery failed.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleHealthProbe = async (serverId: string) => {
    setBusyAction(`health:${serverId}`);
    setErrorMsg(null);
    try {
      const res = await mcpApi<{
        healthStatus: string;
        latencyMs: number;
        error?: string;
      }>(`/api/mcp-store/servers/${encodeURIComponent(serverId)}/health`, {
        method: 'POST',
      });
      await loadAllData();
      setNotice(
        res.error
          ? `Health check: ${res.healthStatus} (${res.error})`
          : `Health check passed: ${res.healthStatus} (${res.latencyMs}ms)`,
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Health check failed.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleDisconnectServer = async (serverId: string, revokeCredentials: boolean) => {
    setBusyAction(`disconnect:${serverId}`);
    setErrorMsg(null);
    try {
      await mcpApi(`/api/mcp-store/servers/${encodeURIComponent(serverId)}/disconnect`, {
        method: 'POST',
        body: JSON.stringify({ revokeCredentials }),
      });
      await loadAllData();
      setNotice(
        revokeCredentials
          ? 'Server disconnected and stored credentials & tool approvals revoked.'
          : 'Server disconnected.',
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Disconnect failed.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleToolConsent = async (
    serverId: string,
    toolName: string,
    approved: boolean,
  ) => {
    setBusyAction(`consent:${serverId}:${toolName}`);
    setErrorMsg(null);
    try {
      await mcpApi(
        `/api/mcp-store/servers/${encodeURIComponent(serverId)}/tools/${encodeURIComponent(toolName)}/consent`,
        {
          method: 'POST',
          body: JSON.stringify({ approved, enabled: approved }),
        },
      );
      await loadAllData();
      setNotice(
        approved
          ? `Approved '${toolName}' bound to current tool schema hash.`
          : `Revoked execution consent for '${toolName}'.`,
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to update tool consent.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleExecuteTool = async (e: FormEvent) => {
    e.preventDefault();
    if (!runnerTool) return;
    setBusyAction(`run:${runnerTool.toolName}`);
    setErrorMsg(null);
    setRunnerResult(null);
    try {
      const parsedArgs = JSON.parse(runnerArgsJson || '{}') as Record<string, unknown>;
      const res = await mcpApi<{
        result: {
          framedOutput: string;
          durationMs: number;
          auditId: string;
        };
      }>('/api/mcp-store/tools/execute', {
        method: 'POST',
        body: JSON.stringify({
          serverId: runnerTool.serverId,
          toolName: runnerTool.toolName,
          arguments: parsedArgs,
        }),
      });
      setRunnerResult(res.result.framedOutput);
      await loadAllData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Tool execution blocked or failed.');
    } finally {
      setBusyAction(null);
    }
  };

  const activeConnectedCount = servers.filter((s) => s.status === 'connected').length;

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)] flex flex-col">
      {/* Top Bar Contract: Single row, 3 clean zones */}
      <header className="border-b border-[var(--line)] bg-[var(--bg)] px-4 sm:px-8 h-16 flex items-center justify-between gap-4">
        <div className="flex items-center gap-4 min-w-0">
          <Link
            href="/"
            className="inline-flex items-center gap-2 text-sm text-[var(--muted)] hover:text-[var(--text)] transition-colors whitespace-nowrap shrink-0"
            data-testid="link-back-home"
          >
            <AppIcon name="chrome.back" size={16} />
            <span>Workspace</span>
          </Link>
          <span className="text-[var(--faint)] select-none" aria-hidden="true">/</span>
          <h1 className="text-base sm:text-lg font-semibold tracking-tight truncate whitespace-nowrap">
            MCP Marketplace
          </h1>
        </div>

        <nav className="hidden md:flex items-center gap-6 text-sm" aria-label="Marketplace sections">
          {(
            [
              ['marketplace', 'Catalog'],
              ['connected', 'Connected'],
              ['capabilities', 'Capabilities'],
              ['audit', 'Audit Log'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setActiveTab(id)}
              data-testid={`tab-mcp-${id}`}
              className={`py-1 border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                activeTab === id
                  ? 'border-[var(--text)] text-[var(--text)] font-medium'
                  : 'border-transparent text-[var(--muted)] hover:text-[var(--text)]'
              }`}
            >
              {label}
            </button>
          ))}
        </nav>

        <div className="flex items-center gap-3 shrink-0">
          <button
            type="button"
            onClick={() => setCustomModalOpen(true)}
            data-testid="button-connect-custom-mcp"
            className="inline-flex items-center gap-2 px-4 py-2 text-xs sm:text-sm font-medium rounded-lg border border-[var(--line)] bg-[var(--surface-3)] hover:bg-[var(--accent-soft)] text-[var(--text)] transition-colors whitespace-nowrap shrink-0 min-h-[40px]"
          >
            <AppIcon name="chrome.plus" size={15} />
            <span>Connect Server</span>
          </button>
        </div>
      </header>

      {/* Mobile Tab Strip */}
      <div className="md:hidden border-b border-[var(--line)] px-4 py-2 flex items-center gap-2 overflow-x-auto">
        {(
          [
            ['marketplace', 'Catalog'],
            ['connected', 'Connected'],
            ['capabilities', 'Capabilities'],
            ['audit', 'Audit Log'],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => setActiveTab(id)}
            className={`px-3 py-2 text-xs font-medium rounded-md whitespace-nowrap shrink-0 min-h-[40px] ${
              activeTab === id
                ? 'bg-[var(--surface-3)] text-[var(--text)] border border-[var(--line)]'
                : 'text-[var(--muted)]'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {/* Main Content Container */}
      <main className="flex-1 w-full max-w-[1280px] mx-auto px-4 sm:px-8 py-6 space-y-6">
        {/* Clean Summary Metrics Strip (tabular-nums, no decorative dots, zero pills) */}
        <section
          aria-label="Workspace MCP Overview"
          className="grid grid-cols-2 lg:grid-cols-4 border border-[var(--line)] rounded-xl divide-y lg:divide-y-0 lg:divide-x divide-[var(--line)]"
        >
          <div className="p-4 flex flex-col gap-1">
            <span className="text-xs text-[var(--muted)]">Curated Connectors</span>
            <span className="text-xl font-semibold tabular-nums font-mono">{catalog.length}</span>
          </div>
          <div className="p-4 flex flex-col gap-1">
            <span className="text-xs text-[var(--muted)]">Registered Servers</span>
            <span className="text-xl font-semibold tabular-nums font-mono">
              {servers.length}
              <span className="text-xs font-normal text-[var(--muted)] ml-2">
                {activeConnectedCount} connected
              </span>
            </span>
          </div>
          <div className="p-4 flex flex-col gap-1">
            <span className="text-xs text-[var(--muted)]">Unified Capabilities</span>
            <span className="text-xl font-semibold tabular-nums font-mono">{capabilities.length}</span>
          </div>
          <div className="p-4 flex flex-col gap-1">
            <span className="text-xs text-[var(--muted)]">Account Scope</span>
            <span className="text-sm font-medium truncate">{user.email}</span>
          </div>
        </section>

        {/* Feedback Banners */}
        {errorMsg && (
          <div
            role="alert"
            className="border border-[var(--line)] rounded-xl px-4 py-3 flex items-center justify-between gap-4 text-sm text-[var(--danger)] bg-[var(--surface-3)]"
          >
            <div className="flex items-center gap-2 min-w-0">
              <AppIcon name="chrome.alertCircle" size={16} />
              <span className="truncate">{errorMsg}</span>
            </div>
            <button
              type="button"
              onClick={() => setErrorMsg(null)}
              aria-label="Dismiss error"
              className="p-1 text-[var(--muted)] hover:text-[var(--text)]"
            >
              <AppIcon name="chrome.close" size={14} />
            </button>
          </div>
        )}
        {notice && (
          <div
            role="status"
            className="border border-[var(--line)] rounded-xl px-4 py-3 flex items-center justify-between gap-4 text-sm text-[var(--green)] bg-[var(--surface-3)]"
          >
            <div className="flex items-center gap-2 min-w-0">
              <AppIcon name="chrome.checkCircle" size={16} />
              <span>{notice}</span>
            </div>
            <button
              type="button"
              onClick={() => setNotice(null)}
              aria-label="Dismiss notice"
              className="p-1 text-[var(--muted)] hover:text-[var(--text)]"
            >
              <AppIcon name="chrome.close" size={14} />
            </button>
          </div>
        )}

        {/* Toolbar: Search + Category + Trust Filters */}
        {(activeTab === 'marketplace' || activeTab === 'capabilities') && (
          <section className="flex flex-col gap-4" aria-label="Search and filters">
            <div className="flex flex-col sm:flex-row gap-3 items-stretch sm:items-center justify-between">
              <label className="relative flex-1 max-w-md flex items-center border border-[var(--line)] rounded-lg bg-[var(--bg)] px-3 min-h-[42px]">
                <AppIcon name="chrome.search" size={15} className="text-[var(--muted)] shrink-0 mr-2" />
                <input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder={
                    activeTab === 'marketplace'
                      ? 'Search MCP servers, publishers, or tools…'
                      : 'Search across Official APIs, MCP, Cloud Browser…'
                  }
                  aria-label="Search marketplace"
                  data-testid="input-mcp-search"
                  className="w-full bg-transparent text-sm text-[var(--text)] placeholder:text-[var(--muted)] outline-none"
                />
              </label>

              {activeTab === 'marketplace' && (
                <div className="flex items-center gap-2 overflow-x-auto">
                  <span className="text-xs text-[var(--muted)] whitespace-nowrap">Trust tier</span>
                  <div className="flex items-center gap-1 p-1 border border-[var(--line)] rounded-lg">
                    {TRUST_TIERS.map((tier) => (
                      <button
                        key={tier}
                        type="button"
                        onClick={() => setTrustFilter(tier)}
                        data-testid={`filter-trust-${tier}`}
                        className={`px-2.5 py-1 text-xs rounded-md transition-colors whitespace-nowrap shrink-0 ${
                          trustFilter === tier
                            ? 'bg-[var(--surface-3)] text-[var(--text)] font-medium'
                            : 'text-[var(--muted)] hover:text-[var(--text)]'
                        }`}
                      >
                        {tier === 'all' ? 'All' : formatTrustLabel(tier)}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {activeTab === 'marketplace' && (
              <div className="flex items-center gap-1.5 overflow-x-auto pb-1" role="tablist" aria-label="Categories">
                {CATEGORIES.map((cat) => (
                  <button
                    key={cat}
                    type="button"
                    role="tab"
                    aria-selected={categoryFilter === cat}
                    onClick={() => setCategoryFilter(cat)}
                    data-testid={`filter-category-${cat}`}
                    className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap shrink-0 min-h-[36px] ${
                      categoryFilter === cat
                        ? 'border-[var(--text)] bg-[var(--surface-3)] text-[var(--text)]'
                        : 'border-[var(--line)] text-[var(--muted)] hover:text-[var(--text)]'
                    }`}
                  >
                    {cat}
                  </button>
                ))}
              </div>
            )}
          </section>
        )}

        {/* TAB 1: MARKETPLACE CATALOG */}
        {activeTab === 'marketplace' && (
          <section aria-label="MCP Catalog">
            {loading ? (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                {[1, 2, 3].map((n) => (
                  <div
                    key={n}
                    className="border border-[var(--line)] rounded-xl p-5 h-48 animate-pulse bg-[var(--surface-3)]"
                  />
                ))}
              </div>
            ) : filteredCatalog.length === 0 ? (
              <div className="border border-[var(--line)] rounded-xl p-10 text-center space-y-3">
                <p className="text-sm text-[var(--muted)]">
                  No catalog connectors match the current filter.
                </p>
                <button
                  type="button"
                  onClick={() => {
                    setSearchQuery('');
                    setCategoryFilter('All');
                    setTrustFilter('all');
                  }}
                  className="px-4 py-2 text-xs font-medium rounded-lg border border-[var(--line)] hover:bg-[var(--surface-3)]"
                >
                  Reset Filters
                </button>
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                {filteredCatalog.map((entry) => {
                  const existing = connectedBySlug.get(entry.slug);
                  return (
                    <article
                      key={entry.slug}
                      data-testid={`card-catalog-${entry.slug}`}
                      className="border border-[var(--line)] rounded-xl p-5 flex flex-col justify-between gap-4 bg-[var(--bg)]"
                    >
                      <div className="space-y-2.5">
                        <div className="text-xs text-[var(--muted)] flex flex-wrap items-center gap-1.5">
                          <span>{entry.category}</span>
                          <span aria-hidden="true">·</span>
                          <span>{formatTrustLabel(entry.trustTier)}</span>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono">{entry.authMode.toUpperCase()}</span>
                        </div>
                        <h2 className="text-base font-semibold tracking-tight text-[var(--text)]">
                          {entry.name}
                        </h2>
                        <p className="text-xs text-[var(--muted)]">{entry.publisher}</p>
                        <p className="text-sm text-[var(--muted)] leading-relaxed">
                          {entry.description}
                        </p>
                        <div className="pt-2 border-t border-[var(--line)] text-xs text-[var(--muted)] space-y-1">
                          <div>
                            Tools:{' '}
                            <span className="text-[var(--text)] font-mono">
                              {entry.previewTools.map((t) => t.name).join(', ')}
                            </span>
                          </div>
                          <div>{entry.installNotes}</div>
                        </div>
                      </div>

                      <div className="flex items-center justify-between gap-3 pt-2">
                        {existing ? (
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedServerId(existing.id);
                              setActiveTab('connected');
                            }}
                            className="w-full px-4 py-2 text-xs font-medium rounded-lg border border-[var(--line)] bg-[var(--surface-3)] hover:bg-[var(--accent-soft)] text-[var(--text)] whitespace-nowrap min-h-[40px]"
                          >
                            Manage Connection
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => {
                              setConnectCatalogTarget(entry);
                              setCatalogToken('');
                              setCatalogConnectNow(false);
                            }}
                            data-testid={`button-configure-${entry.slug}`}
                            className="w-full px-4 py-2 text-xs font-medium rounded-lg border border-[var(--line)] bg-[var(--surface-3)] hover:bg-[var(--accent-soft)] text-[var(--text)] whitespace-nowrap min-h-[40px]"
                          >
                            Configure Connector
                          </button>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {/* TAB 2: CONNECTED SERVERS & TOOL CONSENT */}
        {activeTab === 'connected' && (
          <section aria-label="Connected MCP Servers" className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
            <div className="lg:col-span-5 space-y-3">
              {servers.length === 0 ? (
                <div className="border border-[var(--line)] rounded-xl p-8 text-center space-y-3">
                  <p className="text-sm text-[var(--muted)]">
                    No MCP servers registered for this account yet.
                  </p>
                  <button
                    type="button"
                    onClick={() => setActiveTab('marketplace')}
                    className="px-4 py-2 text-xs font-medium rounded-lg border border-[var(--line)] bg-[var(--surface-3)]"
                  >
                    Browse Catalog
                  </button>
                </div>
              ) : (
                servers.map((srv) => {
                  const st = formatStatusLabel(srv.status, srv.healthStatus);
                  const isSelected = srv.id === selectedServer?.id;
                  return (
                    <button
                      key={srv.id}
                      type="button"
                      onClick={() => setSelectedServerId(srv.id)}
                      data-testid={`server-row-${srv.slug}`}
                      className={`w-full text-left border rounded-xl p-4 transition-colors space-y-1.5 ${
                        isSelected
                          ? 'border-[var(--text)] bg-[var(--surface-3)]'
                          : 'border-[var(--line)] bg-[var(--bg)] hover:bg-[var(--surface-3)]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-sm truncate">{srv.name}</span>
                        <span className={`text-xs inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 ${st.toneClass}`}>
                          <AppIcon name={st.icon} size={13} />
                          <span>{st.label}</span>
                        </span>
                      </div>
                      <div className="text-xs text-[var(--muted)] flex flex-wrap items-center gap-1.5">
                        <span>{formatTrustLabel(srv.trustTier)}</span>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono">{srv.transport}</span>
                        {srv.latencyMs !== null && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="font-mono tabular-nums">{srv.latencyMs}ms</span>
                          </>
                        )}
                      </div>
                    </button>
                  );
                })
              )}
            </div>

            <div className="lg:col-span-7">
              {selectedServer ? (
                <div
                  className="border border-[var(--line)] rounded-xl p-6 space-y-6 bg-[var(--bg)]"
                  data-testid="panel-server-detail"
                >
                  <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4 border-b border-[var(--line)] pb-4">
                    <div className="space-y-1 min-w-0">
                      <div className="text-xs text-[var(--muted)] flex flex-wrap items-center gap-1.5">
                        <span>{selectedServer.publisher}</span>
                        <span aria-hidden="true">·</span>
                        <span>{formatTrustLabel(selectedServer.trustTier)}</span>
                        <span aria-hidden="true">·</span>
                        <span>{selectedServer.hasCredentials ? 'Credentials stored in KeyVault' : 'No credentials stored'}</span>
                      </div>
                      <h2 className="text-lg font-semibold">{selectedServer.name}</h2>
                      {selectedServer.endpointUrl && (
                        <p className="text-xs font-mono text-[var(--muted)] break-all">
                          {selectedServer.endpointUrl}
                        </p>
                      )}
                      {selectedServer.lastError && (
                        <p className="text-xs text-[var(--danger)]">{selectedServer.lastError}</p>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      <button
                        type="button"
                        disabled={busyAction !== null}
                        onClick={() => void handleDiscoverServer(selectedServer.id)}
                        data-testid="button-discover-server"
                        className="px-3 py-2 text-xs font-medium rounded-lg border border-[var(--line)] bg-[var(--surface-3)] hover:bg-[var(--accent-soft)] whitespace-nowrap min-h-[38px]"
                      >
                        {busyAction === `discover:${selectedServer.id}` ? 'Connecting…' : 'Connect & Discover'}
                      </button>
                      <button
                        type="button"
                        disabled={busyAction !== null}
                        onClick={() => void handleHealthProbe(selectedServer.id)}
                        data-testid="button-health-server"
                        className="px-3 py-2 text-xs font-medium rounded-lg border border-[var(--line)] hover:bg-[var(--surface-3)] whitespace-nowrap min-h-[38px]"
                      >
                        Health Check
                      </button>
                      <button
                        type="button"
                        disabled={busyAction !== null}
                        onClick={() => void handleDisconnectServer(selectedServer.id, true)}
                        data-testid="button-revoke-server"
                        className="px-3 py-2 text-xs font-medium rounded-lg border border-[var(--line)] text-[var(--danger)] hover:bg-[var(--surface-3)] whitespace-nowrap min-h-[38px]"
                      >
                        Disconnect & Revoke
                      </button>
                    </div>
                  </div>

                  {/* Discovered Tools & Per-Tool Consent Matrix */}
                  <div className="space-y-3">
                    <div className="flex items-center justify-between">
                      <h3 className="text-sm font-semibold">
                        Discovered Tools ({selectedServerTools.length})
                      </h3>
                      <span className="text-xs text-[var(--muted)]">
                        Mutating tools require explicit schema-bound consent
                      </span>
                    </div>

                    {selectedServerTools.length === 0 ? (
                      <p className="text-xs text-[var(--muted)] py-4">
                        No tools discovered yet. Run Connect &amp; Discover to fetch live tool schemas from the server.
                      </p>
                    ) : (
                      <div className="divide-y divide-[var(--line)] border border-[var(--line)] rounded-lg">
                        {selectedServerTools.map((tool) => {
                          const needsReconsent =
                            tool.requiresConsent &&
                            (!tool.userApproved || tool.approvedSchemaHash !== tool.schemaHash);
                          return (
                            <div
                              key={tool.id}
                              data-testid={`tool-row-${tool.toolName}`}
                              className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                            >
                              <div className="space-y-1 min-w-0">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="font-mono text-sm font-medium">{tool.toolName}</span>
                                  <span className="text-xs text-[var(--muted)]">
                                    {tool.riskTier} risk · hash {tool.schemaHash.slice(0, 10)}
                                  </span>
                                </div>
                                <p className="text-xs text-[var(--muted)]">{tool.description}</p>
                                <div className="text-xs">
                                  {tool.userApproved && tool.approvedSchemaHash === tool.schemaHash ? (
                                    <span className="text-[var(--green)]">Approved for execution</span>
                                  ) : needsReconsent ? (
                                    <span className="text-[var(--warning)]">
                                      Consent required before execution
                                    </span>
                                  ) : (
                                    <span className="text-[var(--muted)]">Read-only permitted</span>
                                  )}
                                </div>
                              </div>

                              <div className="flex items-center gap-2 shrink-0">
                                {(!tool.userApproved || tool.approvedSchemaHash !== tool.schemaHash) ? (
                                  <button
                                    type="button"
                                    disabled={busyAction !== null}
                                    onClick={() =>
                                      void handleToolConsent(selectedServer.id, tool.toolName, true)
                                    }
                                    data-testid={`button-approve-tool-${tool.toolName}`}
                                    className="px-3 py-1.5 text-xs font-medium rounded-lg border border-[var(--line)] bg-[var(--surface-3)] hover:bg-[var(--accent-soft)] whitespace-nowrap min-h-[36px]"
                                  >
                                    Approve
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    disabled={busyAction !== null}
                                    onClick={() =>
                                      void handleToolConsent(selectedServer.id, tool.toolName, false)
                                    }
                                    data-testid={`button-revoke-tool-${tool.toolName}`}
                                    className="px-3 py-1.5 text-xs font-medium rounded-lg border border-[var(--line)] text-[var(--danger)] hover:bg-[var(--surface-3)] whitespace-nowrap min-h-[36px]"
                                  >
                                    Revoke
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => {
                                    setRunnerTool(tool);
                                    setRunnerArgsJson('{}');
                                    setRunnerResult(null);
                                  }}
                                  className="px-3 py-1.5 text-xs font-medium rounded-lg border border-[var(--line)] hover:bg-[var(--surface-3)] whitespace-nowrap min-h-[36px]"
                                >
                                  Test Run
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {/* Interactive Tool Runner */}
                  {runnerTool && (
                    <form
                      onSubmit={(e) => void handleExecuteTool(e)}
                      className="border-t border-[var(--line)] pt-4 space-y-3"
                    >
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-medium font-mono">
                          Invoke {runnerTool.toolName}
                        </span>
                        <button
                          type="button"
                          onClick={() => setRunnerTool(null)}
                          className="text-xs text-[var(--muted)] hover:text-[var(--text)]"
                        >
                          Close
                        </button>
                      </div>
                      <textarea
                        value={runnerArgsJson}
                        onChange={(e) => setRunnerArgsJson(e.target.value)}
                        rows={3}
                        aria-label="Tool JSON arguments"
                        className="w-full rounded-lg border border-[var(--line)] bg-[var(--bg)] p-2.5 text-xs font-mono outline-none"
                      />
                      <button
                        type="submit"
                        disabled={busyAction !== null}
                        className="px-4 py-2 text-xs font-medium rounded-lg border border-[var(--line)] bg-[var(--surface-3)] hover:bg-[var(--accent-soft)]"
                      >
                        Run Tool
                      </button>
                      {runnerResult && (
                        <pre className="p-3 rounded-lg border border-[var(--line)] bg-[var(--surface-3)] text-xs font-mono overflow-x-auto whitespace-pre-wrap">
                          {runnerResult}
                        </pre>
                      )}
                    </form>
                  )}
                </div>
              ) : (
                <div className="border border-[var(--line)] rounded-xl p-8 text-center text-sm text-[var(--muted)]">
                  Select a connected MCP server to inspect tools, permissions, and health.
                </div>
              )}
            </div>
          </section>
        )}

        {/* TAB 3: UNIFIED CAPABILITIES */}
        {activeTab === 'capabilities' && (
          <section aria-label="Unified Capabilities" className="space-y-4">
            <div className="text-xs text-[var(--muted)] flex flex-wrap items-center gap-3">
              {Object.entries(countsByChannel).map(([ch, cnt]) => (
                <span key={ch} className="font-mono tabular-nums">
                  {ch}: {cnt}
                </span>
              ))}
            </div>
            <div className="border border-[var(--line)] rounded-xl overflow-x-auto">
              <table className="w-full text-left border-collapse text-sm">
                <thead>
                  <tr className="border-b border-[var(--line)] text-xs text-[var(--muted)]">
                    <th className="py-3 px-4 font-medium">Capability ID</th>
                    <th className="py-3 px-4 font-medium">Channel</th>
                    <th className="py-3 px-4 font-medium">Provider</th>
                    <th className="py-3 px-4 font-medium">Risk</th>
                    <th className="py-3 px-4 font-medium">Availability</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--line)]">
                  {filteredCapabilities.map((cap) => (
                    <tr key={cap.id} className="hover:bg-[var(--surface-3)]">
                      <td className="py-3 px-4 font-mono text-xs">{cap.id}</td>
                      <td className="py-3 px-4 text-xs text-[var(--muted)] whitespace-nowrap">
                        {cap.executionChannel}
                      </td>
                      <td className="py-3 px-4 text-xs">{cap.provider}</td>
                      <td className="py-3 px-4 text-xs font-mono">{cap.riskTier}</td>
                      <td className="py-3 px-4 text-xs">
                        <span
                          className={
                            cap.availability === 'available'
                              ? 'text-[var(--green)]'
                              : cap.availability === 'requires_consent' ||
                                  cap.availability === 'requires_auth'
                                ? 'text-[var(--warning)]'
                                : 'text-[var(--muted)]'
                          }
                        >
                          {cap.availability}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}

        {/* TAB 4: AUDIT LOG */}
        {activeTab === 'audit' && (
          <section aria-label="MCP Audit Log" className="border border-[var(--line)] rounded-xl overflow-x-auto">
            {auditLogs.length === 0 ? (
              <div className="p-8 text-center text-sm text-[var(--muted)]">
                No MCP audit events recorded yet.
              </div>
            ) : (
              <table className="w-full text-left border-collapse text-sm">
                <thead>
                  <tr className="border-b border-[var(--line)] text-xs text-[var(--muted)]">
                    <th className="py-3 px-4 font-medium">Timestamp</th>
                    <th className="py-3 px-4 font-medium">Server</th>
                    <th className="py-3 px-4 font-medium">Action</th>
                    <th className="py-3 px-4 font-medium">Tool</th>
                    <th className="py-3 px-4 font-medium">Status</th>
                    <th className="py-3 px-4 font-medium text-right">Duration</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--line)]">
                  {auditLogs.map((log) => (
                    <tr key={log.id} className="hover:bg-[var(--surface-3)]">
                      <td className="py-2.5 px-4 text-xs font-mono tabular-nums text-[var(--muted)] whitespace-nowrap">
                        {new Date(log.createdAt).toLocaleString()}
                      </td>
                      <td className="py-2.5 px-4 text-xs font-mono">{log.serverSlug ?? '—'}</td>
                      <td className="py-2.5 px-4 text-xs font-mono">{log.action}</td>
                      <td className="py-2.5 px-4 text-xs font-mono">{log.toolName ?? '—'}</td>
                      <td className="py-2.5 px-4 text-xs">{log.status}</td>
                      <td className="py-2.5 px-4 text-xs font-mono tabular-nums text-right">
                        {log.durationMs !== null ? `${log.durationMs}ms` : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>
        )}
      </main>

      {/* Catalog Connector Modal */}
      {connectCatalogTarget && (
        <div
          className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="modal-catalog-title"
        >
          <form
            onSubmit={(e) => void handleInstallCatalog(e)}
            className="w-full max-w-md border border-[var(--line)] rounded-xl bg-[var(--bg)] p-6 space-y-4"
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 id="modal-catalog-title" className="text-base font-semibold">
                  {connectCatalogTarget.name}
                </h2>
                <p className="text-xs text-[var(--muted)] mt-1">
                  {connectCatalogTarget.publisher} · {formatTrustLabel(connectCatalogTarget.trustTier)}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setConnectCatalogTarget(null)}
                aria-label="Close modal"
                className="p-1 text-[var(--muted)] hover:text-[var(--text)]"
              >
                <AppIcon name="chrome.close" size={16} />
              </button>
            </div>

            <p className="text-xs text-[var(--muted)]">{connectCatalogTarget.installNotes}</p>

            {connectCatalogTarget.authMode !== 'none' && (
              <label className="block space-y-1.5 text-xs">
                <span>
                  {connectCatalogTarget.authMode === 'oauth'
                    ? 'OAuth Access Token (encrypted in KeyVault)'
                    : 'Bearer Token (encrypted in KeyVault)'}
                </span>
                <input
                  type="password"
                  value={catalogToken}
                  onChange={(e) => setCatalogToken(e.target.value)}
                  placeholder="Optional until live handshake"
                  className="w-full rounded-lg border border-[var(--line)] bg-[var(--bg)] px-3 py-2 text-sm outline-none"
                />
              </label>
            )}

            <label className="flex items-center gap-2 text-xs text-[var(--muted)]">
              <input
                type="checkbox"
                checked={catalogConnectNow}
                onChange={(e) => setCatalogConnectNow(e.target.checked)}
              />
              <span>Run live MCP handshake &amp; tool discovery immediately</span>
            </label>

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setConnectCatalogTarget(null)}
                className="px-4 py-2 text-xs rounded-lg border border-[var(--line)]"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={busyAction !== null}
                data-testid="button-confirm-catalog-install"
                className="px-4 py-2 text-xs font-medium rounded-lg border border-[var(--line)] bg-[var(--surface-3)] hover:bg-[var(--accent-soft)]"
              >
                {busyAction ? 'Saving…' : 'Register Connector'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Connect Custom MCP Server Modal */}
      {customModalOpen && (
        <div
          className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="modal-custom-title"
        >
          <form
            onSubmit={(e) => void handleInstallCustom(e)}
            className="w-full max-w-lg border border-[var(--line)] rounded-xl bg-[var(--bg)] p-6 space-y-4 max-h-[90vh] overflow-y-auto"
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 id="modal-custom-title" className="text-base font-semibold">
                  Connect Custom MCP Server
                </h2>
                <p className="text-xs text-[var(--muted)] mt-1">
                  Streamable HTTP over public HTTPS only. Mutating tools always require separate explicit approval.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setCustomModalOpen(false)}
                aria-label="Close modal"
                className="p-1 text-[var(--muted)] hover:text-[var(--text)]"
              >
                <AppIcon name="chrome.close" size={16} />
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="block space-y-1 text-xs">
                <span>Slug</span>
                <input
                  required
                  value={customSlug}
                  onChange={(e) => setCustomSlug(e.target.value)}
                  placeholder="my-team-mcp"
                  className="w-full rounded-lg border border-[var(--line)] bg-[var(--bg)] px-3 py-2 text-sm outline-none"
                />
              </label>
              <label className="block space-y-1 text-xs">
                <span>Display Name</span>
                <input
                  required
                  value={customName}
                  onChange={(e) => setCustomName(e.target.value)}
                  placeholder="My Team MCP"
                  className="w-full rounded-lg border border-[var(--line)] bg-[var(--bg)] px-3 py-2 text-sm outline-none"
                />
              </label>
            </div>

            <label className="block space-y-1 text-xs">
              <span>HTTPS Streamable Endpoint URL</span>
              <input
                required
                type="url"
                value={customEndpointUrl}
                onChange={(e) => setCustomEndpointUrl(e.target.value)}
                placeholder="https://mcp.example.com/mcp"
                className="w-full rounded-lg border border-[var(--line)] bg-[var(--bg)] px-3 py-2 text-sm font-mono outline-none"
              />
            </label>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="block space-y-1 text-xs">
                <span>Category</span>
                <select
                  value={customCategory}
                  onChange={(e) => setCustomCategory(e.target.value)}
                  className="w-full rounded-lg border border-[var(--line)] bg-[var(--bg)] px-3 py-2 text-sm outline-none"
                >
                  {CATEGORIES.filter((c) => c !== 'All').map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block space-y-1 text-xs">
                <span>Authentication</span>
                <select
                  value={customAuthMode}
                  onChange={(e) => setCustomAuthMode(e.target.value as 'none' | 'bearer')}
                  className="w-full rounded-lg border border-[var(--line)] bg-[var(--bg)] px-3 py-2 text-sm outline-none"
                >
                  <option value="none">None</option>
                  <option value="bearer">Bearer Token (KeyVault)</option>
                </select>
              </label>
            </div>

            {customAuthMode === 'bearer' && (
              <label className="block space-y-1 text-xs">
                <span>Bearer Token</span>
                <input
                  type="password"
                  value={customToken}
                  onChange={(e) => setCustomToken(e.target.value)}
                  className="w-full rounded-lg border border-[var(--line)] bg-[var(--bg)] px-3 py-2 text-sm outline-none"
                />
              </label>
            )}

            <label className="block space-y-1 text-xs">
              <span>Description</span>
              <input
                value={customDescription}
                onChange={(e) => setCustomDescription(e.target.value)}
                placeholder="Short summary of server capabilities"
                className="w-full rounded-lg border border-[var(--line)] bg-[var(--bg)] px-3 py-2 text-sm outline-none"
              />
            </label>

            <label className="flex items-start gap-2.5 text-xs text-[var(--muted)] pt-1">
              <input
                required
                type="checkbox"
                checked={customConsented}
                onChange={(e) => setCustomConsented(e.target.checked)}
                data-testid="checkbox-custom-consent"
                className="mt-0.5"
              />
              <span>
                I explicitly trust this third-party endpoint and understand credentials are isolated per user and never exposed to AI models.
              </span>
            </label>

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setCustomModalOpen(false)}
                className="px-4 py-2 text-xs rounded-lg border border-[var(--line)]"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={busyAction !== null || !customConsented}
                data-testid="button-submit-custom-mcp"
                className="px-4 py-2 text-xs font-medium rounded-lg border border-[var(--line)] bg-[var(--surface-3)] hover:bg-[var(--accent-soft)]"
              >
                {busyAction === 'install:custom' ? 'Connecting…' : 'Connect Custom Server'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
