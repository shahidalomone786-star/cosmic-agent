import { type FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'wouter';
import { AppIcon, AnimatedIcon } from '../icons';
import { captureSessionFromResponse, withSessionInit } from '@/lib/session-token';

export interface MemoryPageUser {
  id: string;
  email: string;
}

export type MemoryScopeFilter = 'all' | 'user' | 'project';
export type MemoryCategoryFilter = 'all' | 'user_profile' | 'project' | 'episodic' | 'procedural';

export interface PersonalMemorySource {
  id: string;
  sourceType: string;
  sessionId?: string | null;
  workflowId?: string | null;
  taskId?: string | null;
  excerpt: string;
  trustLevel: string;
  createdAt: string;
}

export interface PersonalMemoryVersion {
  id: string;
  versionNumber: number;
  changeType?: string;
  previousSummary?: string | null;
  newSummary?: string | null;
  reason?: string;
  actor?: string;
  title?: string;
  content?: string;
  changeReason?: string;
  changedBy?: string;
  createdAt: string;
}

export interface PersonalMemoryRecord {
  id: string;
  memoryTable: 'user' | 'project';
  userId: string;
  projectId: string | null;
  category: 'user_profile' | 'project' | 'episodic' | 'procedural';
  memoryKind: string;
  title: string;
  content: string;
  status: string;
  importance: number;
  confidence: number;
  sourcePrecedence: string;
  usageCount: number;
  lastUsedAt?: string | null;
  expiresAt?: string | null;
  updatedAt: string;
  createdAt: string;
  relevanceScore?: number;
  matchedTerms?: string[];
  sources?: PersonalMemorySource[];
}

export interface PersonalMemoryPreferences {
  userId: string;
  autoMemoryEnabled: boolean;
  captureProfileMemory: boolean;
  captureProjectMemory: boolean;
  captureEpisodicMemory: boolean;
  captureProceduralMemory: boolean;
  captureProjectSnapshots: boolean;
  allowEmbeddings: boolean;
  defaultRetentionDays: number | null;
  preferredResponseStyle: Record<string, unknown>;
  updatedAt: string;
}

export interface ProjectSnapshotRecord {
  id: string;
  userId: string;
  projectId: string;
  version: number;
  projectName: string;
  architectureSummary: string;
  techStack: string[];
  currentPhase: string;
  completedFeatures: string[];
  pendingFeatures: string[];
  importantFiles: string[];
  knownLimitations: string[];
  recentDecisions: string[];
  outstandingBugs: string[];
  lastVerification: {
    status: 'REAL' | 'FIXTURE' | 'NOT_VERIFIED';
    summary: string;
    verifiedAt: string;
  } | null;
  sourceTimestamp: string;
  createdAt: string;
  updatedAt: string;
}

export interface AdaptiveSignalRecord {
  id: string;
  kind?: string;
  signalType?: string;
  category?: string;
  title: string;
  guidance: string;
  confidence: number;
  occurrences?: number;
  projectId: string | null;
  updatedAt: string;
}

type ActiveTab = 'memories' | 'snapshots' | 'learnings' | 'settings';

async function memoryApi<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(
    path,
    withSessionInit({
      ...init,
      headers: {
        'Content-Type': 'application/json',
        ...(init?.headers ?? {}),
      },
    }),
  );
  const data = (await response.json().catch(() => ({}))) as T & { error?: string };
  captureSessionFromResponse(path, response, data);
  if (!response.ok) {
    throw new Error(data.error || `Request failed (${response.status})`);
  }
  return data;
}

export function formatCategoryLabel(category: string): string {
  switch (category) {
    case 'user_profile':
      return 'User Profile';
    case 'project':
      return 'Project';
    case 'episodic':
      return 'Episodic';
    case 'procedural':
      return 'Procedural';
    default:
      return category;
  }
}

export default function MemoryPage({ user }: { user: MemoryPageUser }) {
  const initialProjectId =
    typeof window !== 'undefined'
      ? new URLSearchParams(window.location.search).get('projectId') || 'default'
      : 'default';

  const [activeTab, setActiveTab] = useState<ActiveTab>('memories');
  const [projectId, setProjectId] = useState(initialProjectId);
  const [scope, setScope] = useState<MemoryScopeFilter>('all');
  const [category, setCategory] = useState<MemoryCategoryFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');

  const [memories, setMemories] = useState<PersonalMemoryRecord[]>([]);
  const [preferences, setPreferences] = useState<PersonalMemoryPreferences | null>(null);
  const [snapshots, setSnapshots] = useState<ProjectSnapshotRecord[]>([]);
  const [learnings, setLearnings] = useState<AdaptiveSignalRecord[]>([]);

  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  // Create form state
  const [createOpen, setCreateOpen] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newContent, setNewContent] = useState('');
  const [newScope, setNewScope] = useState<'project' | 'user'>('project');
  const [newCategory, setNewCategory] =
    useState<'user_profile' | 'project' | 'episodic' | 'procedural'>('project');
  const [newKind, setNewKind] = useState('decision');
  const [newImportance, setNewImportance] = useState(80);

  // Edit / inspect state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editContent, setEditContent] = useState('');
  const [editImportance, setEditImportance] = useState(80);
  const [editReason, setEditReason] = useState('Corrected by user');

  const [inspectingId, setInspectingId] = useState<string | null>(null);
  const [inspectedSources, setInspectedSources] = useState<PersonalMemorySource[]>([]);
  const [inspectedVersions, setInspectedVersions] = useState<PersonalMemoryVersion[]>([]);

  // Inline confirm keys (no window.confirm)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [confirmClearProject, setConfirmClearProject] = useState(false);
  const [confirmClearAll, setConfirmClearAll] = useState(false);

  // Snapshot inline editor
  const [editingSnapshot, setEditingSnapshot] = useState(false);
  const [snapArchSummary, setSnapArchSummary] = useState('');
  const [snapPhase, setSnapPhase] = useState('');
  const [snapTechStack, setSnapTechStack] = useState('');
  const [snapCompleted, setSnapCompleted] = useState('');
  const [snapPending, setSnapPending] = useState('');

  // Retention input
  const [retentionInput, setRetentionInput] = useState<string>('');

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const params = new URLSearchParams();
      if (projectId.trim()) params.set('projectId', projectId.trim());
      if (scope !== 'all') params.set('scope', scope);
      if (category !== 'all') params.set('category', category);
      if (searchQuery.trim()) params.set('q', searchQuery.trim());

      const [memRes, prefRes, snapRes, learnRes] = await Promise.all([
        memoryApi<{ memories: PersonalMemoryRecord[] }>(`/api/memory?${params.toString()}`),
        memoryApi<{ preferences: PersonalMemoryPreferences }>('/api/memory/preferences'),
        memoryApi<{ snapshots: ProjectSnapshotRecord[] }>(
          `/api/memory/snapshots?projectId=${encodeURIComponent(projectId.trim() || 'default')}`,
        ),
        memoryApi<{ signals: AdaptiveSignalRecord[] }>(
          `/api/memory/learnings?projectId=${encodeURIComponent(projectId.trim() || 'default')}`,
        ),
      ]);

      setMemories(memRes.memories ?? []);
      setPreferences(prefRes.preferences);
      setRetentionInput(
        prefRes.preferences.defaultRetentionDays !== null
          ? String(prefRes.preferences.defaultRetentionDays)
          : '',
      );
      setSnapshots(snapRes.snapshots ?? []);
      setLearnings(learnRes.signals ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load personal memory.');
    } finally {
      setLoading(false);
    }
  }, [projectId, scope, category, searchQuery]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleSearchSubmit = (e: FormEvent) => {
    e.preventDefault();
    void loadAll();
  };

  const handleCreateMemory = async (e: FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim() || !newContent.trim()) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      await memoryApi('/api/memory', {
        method: 'POST',
        body: JSON.stringify({
          title: newTitle.trim(),
          content: newContent.trim(),
          scope: newScope,
          projectId: newScope === 'project' ? projectId.trim() || 'default' : undefined,
          category: newCategory,
          memoryKind: newKind.trim() || 'note',
          importance: newImportance,
        }),
      });
      setNewTitle('');
      setNewContent('');
      setCreateOpen(false);
      setNotice('Memory encrypted and saved.');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save memory.');
    } finally {
      setSaving(false);
    }
  };

  const startEditMemory = (item: PersonalMemoryRecord) => {
    setEditingId(item.id);
    setEditTitle(item.title);
    setEditContent(item.content);
    setEditImportance(item.importance);
    setEditReason('Corrected by user');
  };

  const handleSaveEdit = async (e: FormEvent) => {
    e.preventDefault();
    if (!editingId) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      await memoryApi(`/api/memory/${encodeURIComponent(editingId)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          title: editTitle.trim(),
          content: editContent.trim(),
          importance: editImportance,
          reason: editReason.trim() || 'Corrected by user',
        }),
      });
      setEditingId(null);
      setNotice('Memory updated and version recorded.');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update memory.');
    } finally {
      setSaving(false);
    }
  };

  const handleInspectSources = async (id: string) => {
    if (inspectingId === id) {
      setInspectingId(null);
      return;
    }
    setError('');
    try {
      const data = await memoryApi<{
        sources: PersonalMemorySource[];
        versions: PersonalMemoryVersion[];
      }>(`/api/memory/${encodeURIComponent(id)}/sources`);
      setInspectingId(id);
      setInspectedSources(data.sources ?? []);
      setInspectedVersions(data.versions ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load provenance.');
    }
  };

  const handleDeleteMemory = async (id: string) => {
    setSaving(true);
    setError('');
    setNotice('');
    try {
      await memoryApi(`/api/memory/${encodeURIComponent(id)}`, { method: 'DELETE' });
      setConfirmDeleteId(null);
      if (inspectingId === id) setInspectingId(null);
      setNotice('Memory permanently deleted across store, provenance, embeddings, and snapshots.');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete memory.');
    } finally {
      setSaving(false);
    }
  };

  const handleClearProject = async () => {
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const target = projectId.trim() || 'default';
      await memoryApi(`/api/memory/project/${encodeURIComponent(target)}`, { method: 'DELETE' });
      setConfirmClearProject(false);
      setNotice(`Cleared all project memories and snapshots for "${target}".`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to clear project memory.');
    } finally {
      setSaving(false);
    }
  };

  const handleClearAll = async () => {
    setSaving(true);
    setError('');
    setNotice('');
    try {
      await memoryApi('/api/memory/all', { method: 'DELETE' });
      setConfirmClearAll(false);
      setNotice('All personal memories, provenance logs, embeddings, and snapshots deleted.');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to clear all memories.');
    } finally {
      setSaving(false);
    }
  };

  const handleTogglePreference = async (
    key: keyof Omit<
      PersonalMemoryPreferences,
      'userId' | 'defaultRetentionDays' | 'preferredResponseStyle' | 'updatedAt'
    >,
  ) => {
    if (!preferences) return;
    const nextVal = !preferences[key];
    setSaving(true);
    setError('');
    try {
      const data = await memoryApi<{ preferences: PersonalMemoryPreferences }>(
        '/api/memory/preferences',
        {
          method: 'PUT',
          body: JSON.stringify({ [key]: nextVal }),
        },
      );
      setPreferences(data.preferences);
      setNotice('Memory preference updated.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update preference.');
    } finally {
      setSaving(false);
    }
  };

  const handleSaveRetention = async (e: FormEvent) => {
    e.preventDefault();
    const parsed = retentionInput.trim() === '' ? null : Number.parseInt(retentionInput.trim(), 10);
    if (parsed !== null && (!Number.isFinite(parsed) || parsed < 1 || parsed > 3650)) {
      setError('Retention days must be between 1 and 3650, or blank for unlimited.');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const data = await memoryApi<{ preferences: PersonalMemoryPreferences }>(
        '/api/memory/preferences',
        {
          method: 'PUT',
          body: JSON.stringify({ defaultRetentionDays: parsed }),
        },
      );
      setPreferences(data.preferences);
      setNotice(
        parsed === null
          ? 'Memory retention set to unlimited.'
          : `Default retention set to ${parsed} days.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save retention policy.');
    } finally {
      setSaving(false);
    }
  };

  const handleRefreshSnapshot = async () => {
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const target = projectId.trim() || 'default';
      await memoryApi(`/api/memory/snapshots/${encodeURIComponent(target)}/refresh`, {
        method: 'POST',
        body: JSON.stringify({ projectName: target }),
      });
      setNotice(`Generated refreshed project continuity snapshot for "${target}".`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to refresh project snapshot.');
    } finally {
      setSaving(false);
    }
  };

  const latestSnapshot = snapshots[0] ?? null;

  const openSnapshotEditor = () => {
    if (latestSnapshot) {
      setSnapArchSummary(latestSnapshot.architectureSummary);
      setSnapPhase(latestSnapshot.currentPhase);
      setSnapTechStack(latestSnapshot.techStack.join(', '));
      setSnapCompleted(latestSnapshot.completedFeatures.join('\n'));
      setSnapPending(latestSnapshot.pendingFeatures.join('\n'));
    } else {
      setSnapArchSummary('');
      setSnapPhase('Active Development');
      setSnapTechStack('');
      setSnapCompleted('');
      setSnapPending('');
    }
    setEditingSnapshot(true);
  };

  const handleSaveSnapshot = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const target = projectId.trim() || 'default';
      await memoryApi(`/api/memory/snapshots/${encodeURIComponent(target)}/refresh`, {
        method: 'POST',
        body: JSON.stringify({
          projectName: target,
          architectureSummary: snapArchSummary.trim(),
          currentPhase: snapPhase.trim(),
          techStack: snapTechStack
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
          completedFeatures: snapCompleted
            .split('\n')
            .map((s) => s.trim())
            .filter(Boolean),
          pendingFeatures: snapPending
            .split('\n')
            .map((s) => s.trim())
            .filter(Boolean),
        }),
      });
      setEditingSnapshot(false);
      setNotice('Updated project continuity snapshot.');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save snapshot.');
    } finally {
      setSaving(false);
    }
  };

  const categoryCounts = useMemo(() => {
    const counts = { all: memories.length, user_profile: 0, project: 0, episodic: 0, procedural: 0 };
    for (const m of memories) {
      if (m.category in counts) {
        counts[m.category as keyof typeof counts] += 1;
      }
    }
    return counts;
  }, [memories]);

  return (
    <main
      className="min-h-dvh w-full px-4 py-6 sm:px-6 lg:px-8"
      style={{ background: 'var(--bg)', color: 'var(--text)' }}
      data-testid="page-memory-intelligence"
    >
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-6">
        <header
          className="flex flex-wrap items-center justify-between gap-4 border-b pb-4"
          style={{ borderColor: 'var(--line)' }}
        >
          <div className="flex min-w-0 items-center gap-3">
            <Link
              href="/"
              className="inline-flex min-h-[44px] items-center gap-2 rounded-lg border px-3 text-sm transition-colors hover:opacity-90"
              style={{ borderColor: 'var(--line)', background: 'var(--surface-3)' }}
              data-testid="link-memory-back-workspace"
            >
              <AppIcon name="chrome.back" size={16} />
              <span>Workspace</span>
            </Link>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <AppIcon name="tools.thinking" size={18} />
                <h1 className="truncate text-lg font-bold tracking-tight sm:text-xl">
                  Memory &amp; Intelligence
                </h1>
              </div>
              <p className="truncate text-xs" style={{ color: 'var(--muted)' }}>
                Encrypted per-user recall · {user.email} · Project{' '}
                <span style={{ fontFamily: 'var(--font-code)' }}>{projectId}</span>
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-2 text-xs" style={{ color: 'var(--muted)' }}>
              <span>Project</span>
              <input
                type="text"
                value={projectId}
                onChange={(e) => setProjectId(e.target.value)}
                className="min-h-[44px] w-36 rounded-lg border px-3 text-sm"
                style={{
                  borderColor: 'var(--line)',
                  background: 'var(--surface-3)',
                  color: 'var(--text)',
                  fontFamily: 'var(--font-code)',
                }}
                aria-label="Project ID filter"
                data-testid="input-memory-project-id"
              />
            </label>
            <button
              type="button"
              onClick={() => setCreateOpen((prev) => !prev)}
              className="inline-flex min-h-[44px] items-center gap-2 rounded-lg border px-4 text-sm font-semibold"
              style={{
                borderColor: 'var(--material-control-edge)',
                background: 'var(--surface-3)',
              }}
              data-testid="button-memory-new"
            >
              <AppIcon name="chrome.plus" size={15} />
              <span>{createOpen ? 'Close form' : 'Add memory'}</span>
            </button>
          </div>
        </header>

        {(error || notice) && (
          <div
            role={error ? 'alert' : 'status'}
            className="flex items-center justify-between gap-3 rounded-lg border px-4 py-3 text-sm"
            style={{
              borderColor: error ? 'var(--danger)' : 'var(--line)',
              background: 'var(--surface-3)',
              color: error ? 'var(--danger)' : 'var(--green)',
            }}
            data-testid={error ? 'alert-memory-error' : 'status-memory-notice'}
          >
            <span>{error || notice}</span>
            <button
              type="button"
              onClick={() => {
                setError('');
                setNotice('');
              }}
              className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center"
              aria-label="Dismiss message"
            >
              <AppIcon name="chrome.close" size={14} />
            </button>
          </div>
        )}

        <nav
          aria-label="Memory sections"
          className="flex flex-wrap gap-2 border-b pb-3"
          style={{ borderColor: 'var(--line)' }}
        >
          {(
            [
              ['memories', `Memories (${memories.length})`, 'tools.thinking'],
              ['snapshots', `Snapshots (${snapshots.length})`, 'chrome.layers3'],
              ['learnings', `Adaptive Learnings (${learnings.length})`, 'chrome.sparkles'],
              ['settings', 'Preferences & Privacy', 'chrome.shield'],
            ] as const
          ).map(([tabKey, label, icon]) => {
            const active = activeTab === tabKey;
            return (
              <button
                key={tabKey}
                type="button"
                onClick={() => setActiveTab(tabKey)}
                className="inline-flex min-h-[44px] items-center gap-2 rounded-lg border px-4 text-sm font-medium transition-colors"
                style={{
                  borderColor: active ? 'var(--accent)' : 'var(--line)',
                  background: active ? 'var(--surface-3)' : 'transparent',
                  color: active ? 'var(--text)' : 'var(--muted)',
                }}
                data-testid={`tab-memory-${tabKey}`}
              >
                <AppIcon name={icon} size={15} />
                <span>{label}</span>
              </button>
            );
          })}
        </nav>

        {createOpen && (
          <form
            onSubmit={handleCreateMemory}
            className="flex flex-col gap-4 rounded-xl border p-4 sm:p-5"
            style={{ borderColor: 'var(--line)', background: 'var(--surface-3)' }}
            data-testid="form-memory-create"
          >
            <div className="flex items-center justify-between">
              <strong className="text-sm font-semibold">Add explicit personal or project memory</strong>
              <span className="text-xs" style={{ color: 'var(--muted)' }}>
                Encrypted with per-user AES-256-GCM key
              </span>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="flex flex-col gap-1 text-xs" style={{ color: 'var(--muted)' }}>
                <span>Title</span>
                <input
                  type="text"
                  required
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                  placeholder="e.g., Auth architecture preference"
                  className="min-h-[44px] rounded-lg border px-3 text-sm"
                  style={{ borderColor: 'var(--line)', background: 'var(--bg)', color: 'var(--text)' }}
                  data-testid="input-memory-create-title"
                />
              </label>
              <div className="grid grid-cols-2 gap-3">
                <label className="flex flex-col gap-1 text-xs" style={{ color: 'var(--muted)' }}>
                  <span>Scope</span>
                  <select
                    value={newScope}
                    onChange={(e) => {
                      const next = e.target.value === 'user' ? 'user' : 'project';
                      setNewScope(next);
                      setNewCategory(next === 'user' ? 'user_profile' : 'project');
                    }}
                    className="min-h-[44px] rounded-lg border px-3 text-sm"
                    style={{ borderColor: 'var(--line)', background: 'var(--bg)', color: 'var(--text)' }}
                    data-testid="select-memory-create-scope"
                  >
                    <option value="project">Project ({projectId})</option>
                    <option value="user">User Profile (Global)</option>
                  </select>
                </label>
                <label className="flex flex-col gap-1 text-xs" style={{ color: 'var(--muted)' }}>
                  <span>Category</span>
                  <select
                    value={newCategory}
                    onChange={(e) =>
                      setNewCategory(
                        e.target.value as 'user_profile' | 'project' | 'episodic' | 'procedural',
                      )
                    }
                    className="min-h-[44px] rounded-lg border px-3 text-sm"
                    style={{ borderColor: 'var(--line)', background: 'var(--bg)', color: 'var(--text)' }}
                    data-testid="select-memory-create-category"
                  >
                    <option value="project">Project</option>
                    <option value="user_profile">User Profile</option>
                    <option value="episodic">Episodic</option>
                    <option value="procedural">Procedural</option>
                  </select>
                </label>
              </div>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="flex flex-col gap-1 text-xs" style={{ color: 'var(--muted)' }}>
                <span>Kind</span>
                <input
                  type="text"
                  value={newKind}
                  onChange={(e) => setNewKind(e.target.value)}
                  placeholder="decision, preference, convention, bug..."
                  className="min-h-[44px] rounded-lg border px-3 text-sm"
                  style={{ borderColor: 'var(--line)', background: 'var(--bg)', color: 'var(--text)' }}
                />
              </label>
              <label className="flex flex-col gap-1 text-xs" style={{ color: 'var(--muted)' }}>
                <span>Importance (1–100)</span>
                <input
                  type="number"
                  min={1}
                  max={100}
                  value={newImportance}
                  onChange={(e) => setNewImportance(Number(e.target.value) || 70)}
                  className="min-h-[44px] rounded-lg border px-3 text-sm"
                  style={{ borderColor: 'var(--line)', background: 'var(--bg)', color: 'var(--text)' }}
                />
              </label>
            </div>
            <label className="flex flex-col gap-1 text-xs" style={{ color: 'var(--muted)' }}>
              <span>Content</span>
              <textarea
                required
                rows={3}
                value={newContent}
                onChange={(e) => setNewContent(e.target.value)}
                placeholder="State the preference, architectural decision, or rule clearly…"
                className="rounded-lg border p-3 text-sm"
                style={{ borderColor: 'var(--line)', background: 'var(--bg)', color: 'var(--text)' }}
                data-testid="textarea-memory-create-content"
              />
            </label>
            <div className="flex flex-wrap justify-end gap-2">
              <button
                type="button"
                onClick={() => setCreateOpen(false)}
                className="min-h-[44px] rounded-lg border px-4 text-sm"
                style={{ borderColor: 'var(--line)' }}
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving}
                className="min-h-[44px] rounded-lg border px-4 text-sm font-semibold"
                style={{ borderColor: 'var(--accent)', background: 'var(--bg)' }}
                data-testid="button-memory-create-submit"
              >
                {saving ? 'Saving…' : 'Save memory'}
              </button>
            </div>
          </form>
        )}

        {activeTab === 'memories' && (
          <section className="flex flex-col gap-4" data-testid="section-memory-list">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <form onSubmit={handleSearchSubmit} className="flex flex-1 gap-2">
                <input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Hybrid search memories (keywords or meaning)…"
                  className="min-h-[44px] flex-1 rounded-lg border px-3 text-sm"
                  style={{
                    borderColor: 'var(--line)',
                    background: 'var(--surface-3)',
                    color: 'var(--text)',
                  }}
                  data-testid="input-memory-search"
                />
                <button
                  type="submit"
                  className="inline-flex min-h-[44px] items-center gap-2 rounded-lg border px-4 text-sm"
                  style={{ borderColor: 'var(--line)', background: 'var(--surface-3)' }}
                  data-testid="button-memory-search"
                >
                  <AppIcon name="chrome.search" size={15} />
                  <span>Search</span>
                </button>
              </form>

              <div className="flex flex-wrap gap-2">
                <select
                  aria-label="Scope filter"
                  value={scope}
                  onChange={(e) => setScope(e.target.value as MemoryScopeFilter)}
                  className="min-h-[44px] rounded-lg border px-3 text-sm"
                  style={{
                    borderColor: 'var(--line)',
                    background: 'var(--surface-3)',
                    color: 'var(--text)',
                  }}
                  data-testid="select-memory-scope-filter"
                >
                  <option value="all">All scopes</option>
                  <option value="project">Project only</option>
                  <option value="user">User only</option>
                </select>
                <select
                  aria-label="Category filter"
                  value={category}
                  onChange={(e) => setCategory(e.target.value as MemoryCategoryFilter)}
                  className="min-h-[44px] rounded-lg border px-3 text-sm"
                  style={{
                    borderColor: 'var(--line)',
                    background: 'var(--surface-3)',
                    color: 'var(--text)',
                  }}
                  data-testid="select-memory-category-filter"
                >
                  <option value="all">All categories ({categoryCounts.all})</option>
                  <option value="user_profile">User Profile</option>
                  <option value="project">Project</option>
                  <option value="episodic">Episodic</option>
                  <option value="procedural">Procedural</option>
                </select>
              </div>
            </div>

            {loading ? (
              <div className="flex items-center gap-2 py-8 text-sm" style={{ color: 'var(--muted)' }}>
                <AnimatedIcon name="states.running" state="running" mode="loop" size={16} />
                <span>Loading encrypted memories…</span>
              </div>
            ) : memories.length === 0 ? (
              <div
                className="flex flex-col items-start gap-2 rounded-xl border p-6 text-sm"
                style={{ borderColor: 'var(--line)', background: 'var(--surface-3)' }}
                data-testid="empty-memory-state"
              >
                <strong>No active memories in this scope</strong>
                <p style={{ color: 'var(--muted)' }}>
                  Eren automatically extracts durable context after tasks complete when Auto-Memory is
                  enabled, or you can add explicit rules above.
                </p>
              </div>
            ) : (
              <ul className="flex flex-col gap-3" data-testid="list-memories">
                {memories.map((item) => {
                  const isEditing = editingId === item.id;
                  const isInspecting = inspectingId === item.id;
                  const isConfirmingDelete = confirmDeleteId === item.id;
                  return (
                    <li
                      key={item.id}
                      className="flex flex-col gap-3 rounded-xl border p-4"
                      style={{ borderColor: 'var(--line)', background: 'var(--surface-3)' }}
                      data-testid={`card-memory-${item.id}`}
                    >
                      {isEditing ? (
                        <form onSubmit={handleSaveEdit} className="flex flex-col gap-3">
                          <input
                            type="text"
                            value={editTitle}
                            onChange={(e) => setEditTitle(e.target.value)}
                            className="min-h-[44px] rounded-lg border px-3 text-sm font-semibold"
                            style={{ borderColor: 'var(--line)', background: 'var(--bg)', color: 'var(--text)' }}
                            data-testid="input-memory-edit-title"
                          />
                          <textarea
                            rows={3}
                            value={editContent}
                            onChange={(e) => setEditContent(e.target.value)}
                            className="rounded-lg border p-3 text-sm"
                            style={{ borderColor: 'var(--line)', background: 'var(--bg)', color: 'var(--text)' }}
                            data-testid="textarea-memory-edit-content"
                          />
                          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                            <input
                              type="text"
                              value={editReason}
                              onChange={(e) => setEditReason(e.target.value)}
                              placeholder="Reason for edit"
                              className="min-h-[44px] rounded-lg border px-3 text-xs"
                              style={{ borderColor: 'var(--line)', background: 'var(--bg)', color: 'var(--text)' }}
                            />
                            <input
                              type="number"
                              min={1}
                              max={100}
                              value={editImportance}
                              onChange={(e) => setEditImportance(Number(e.target.value) || 80)}
                              className="min-h-[44px] rounded-lg border px-3 text-xs"
                              style={{ borderColor: 'var(--line)', background: 'var(--bg)', color: 'var(--text)' }}
                            />
                          </div>
                          <div className="flex flex-wrap justify-end gap-2">
                            <button
                              type="button"
                              onClick={() => setEditingId(null)}
                              className="min-h-[44px] rounded-lg border px-4 text-xs"
                              style={{ borderColor: 'var(--line)' }}
                            >
                              Cancel
                            </button>
                            <button
                              type="submit"
                              disabled={saving}
                              className="min-h-[44px] rounded-lg border px-4 text-xs font-semibold"
                              style={{ borderColor: 'var(--accent)', background: 'var(--bg)' }}
                              data-testid="button-memory-edit-save"
                            >
                              Save changes
                            </button>
                          </div>
                        </form>
                      ) : (
                        <>
                          <div className="flex flex-wrap items-start justify-between gap-3">
                            <div className="min-w-0 flex-1">
                              <div className="text-sm font-semibold">{item.title}</div>
                              <div
                                className="mt-1 text-xs"
                                style={{ color: 'var(--muted)', fontFamily: 'var(--font-code)' }}
                              >
                                {formatCategoryLabel(item.category)} · {item.memoryKind} ·{' '}
                                {item.projectId ? `project:${item.projectId}` : 'global:user'} ·{' '}
                                {item.sourcePrecedence} · imp {item.importance} ·{' '}
                                {Math.round(item.confidence * 100)}% conf · used {item.usageCount}x
                              </div>
                            </div>
                            <div className="flex flex-wrap items-center gap-2">
                              <button
                                type="button"
                                onClick={() => void handleInspectSources(item.id)}
                                className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border px-3 text-xs"
                                style={{ borderColor: 'var(--line)' }}
                                data-testid={`button-memory-sources-${item.id}`}
                              >
                                <AppIcon name="chrome.audit" size={14} />
                                <span>{isInspecting ? 'Hide audit' : 'Sources'}</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => startEditMemory(item)}
                                className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border px-3 text-xs"
                                style={{ borderColor: 'var(--line)' }}
                                data-testid={`button-memory-edit-${item.id}`}
                              >
                                <AppIcon name="chrome.edit" size={14} />
                                <span>Edit</span>
                              </button>
                              {isConfirmingDelete ? (
                                <div className="flex items-center gap-1.5">
                                  <button
                                    type="button"
                                    disabled={saving}
                                    onClick={() => void handleDeleteMemory(item.id)}
                                    className="min-h-[44px] rounded-lg border px-3 text-xs font-semibold"
                                    style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}
                                    data-testid={`button-memory-confirm-delete-${item.id}`}
                                  >
                                    Confirm delete
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setConfirmDeleteId(null)}
                                    className="min-h-[44px] rounded-lg border px-3 text-xs"
                                    style={{ borderColor: 'var(--line)' }}
                                  >
                                    Cancel
                                  </button>
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => setConfirmDeleteId(item.id)}
                                  className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border px-3 text-xs"
                                  style={{ borderColor: 'var(--line)', color: 'var(--danger)' }}
                                  data-testid={`button-memory-delete-${item.id}`}
                                >
                                  <AppIcon name="chrome.trash" size={14} />
                                  <span>Delete</span>
                                </button>
                              )}
                            </div>
                          </div>

                          <p className="whitespace-pre-wrap text-sm leading-relaxed">{item.content}</p>

                          {isInspecting && (
                            <div
                              className="flex flex-col gap-3 border-t pt-3 text-xs"
                              style={{ borderColor: 'var(--line)', color: 'var(--muted)' }}
                              data-testid={`panel-memory-audit-${item.id}`}
                            >
                              <div>
                                <strong style={{ color: 'var(--text)' }}>Source provenance</strong>
                                {inspectedSources.length === 0 ? (
                                  <p className="mt-1">No provenance records attached.</p>
                                ) : (
                                  <ul className="mt-1 flex flex-col gap-1.5">
                                    {inspectedSources.map((src) => (
                                      <li key={src.id}>
                                        {src.sourceType} ({src.trustLevel}) · {src.createdAt}
                                        {src.excerpt ? ` — "${src.excerpt}"` : ''}
                                      </li>
                                    ))}
                                  </ul>
                                )}
                              </div>
                              <div>
                                <strong style={{ color: 'var(--text)' }}>Version history</strong>
                                {inspectedVersions.length === 0 ? (
                                  <p className="mt-1">Initial version only.</p>
                                ) : (
                                  <ul className="mt-1 flex flex-col gap-1.5">
                                    {inspectedVersions.map((ver) => (
                                      <li key={ver.id}>
                                        v{ver.versionNumber} · {ver.reason || ver.changeReason || ver.changeType || 'updated'} ({ver.actor || ver.changedBy || 'eren'}) —{' '}
                                        {ver.newSummary || ver.title || ver.previousSummary || 'Snapshot updated'}
                                      </li>
                                    ))}
                                  </ul>
                                )}
                              </div>
                            </div>
                          )}
                        </>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        )}

        {activeTab === 'snapshots' && (
          <section className="flex flex-col gap-4" data-testid="section-memory-snapshots">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold">Project Continuity Snapshots</h2>
                <p className="text-xs" style={{ color: 'var(--muted)' }}>
                  Versioned architectural state for fast cross-session handoff without re-scanning every
                  file.
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={openSnapshotEditor}
                  className="inline-flex min-h-[44px] items-center gap-2 rounded-lg border px-3 text-sm"
                  style={{ borderColor: 'var(--line)', background: 'var(--surface-3)' }}
                  data-testid="button-snapshot-edit"
                >
                  <AppIcon name="chrome.edit" size={14} />
                  <span>Edit snapshot</span>
                </button>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleRefreshSnapshot()}
                  className="inline-flex min-h-[44px] items-center gap-2 rounded-lg border px-4 text-sm font-semibold"
                  style={{ borderColor: 'var(--accent)', background: 'var(--surface-3)' }}
                  data-testid="button-snapshot-refresh"
                >
                  <AppIcon name="chrome.refresh" size={14} />
                  <span>Refresh from project memories</span>
                </button>
              </div>
            </div>

            {editingSnapshot && (
              <form
                onSubmit={handleSaveSnapshot}
                className="flex flex-col gap-3 rounded-xl border p-4"
                style={{ borderColor: 'var(--line)', background: 'var(--surface-3)' }}
                data-testid="form-snapshot-edit"
              >
                <strong className="text-sm">Update Project Snapshot ({projectId})</strong>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <label className="flex flex-col gap-1 text-xs" style={{ color: 'var(--muted)' }}>
                    <span>Current phase</span>
                    <input
                      type="text"
                      value={snapPhase}
                      onChange={(e) => setSnapPhase(e.target.value)}
                      className="min-h-[44px] rounded-lg border px-3 text-sm"
                      style={{ borderColor: 'var(--line)', background: 'var(--bg)', color: 'var(--text)' }}
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-xs" style={{ color: 'var(--muted)' }}>
                    <span>Tech stack (comma-separated)</span>
                    <input
                      type="text"
                      value={snapTechStack}
                      onChange={(e) => setSnapTechStack(e.target.value)}
                      placeholder="React, TypeScript, Express, Drizzle, PostgreSQL"
                      className="min-h-[44px] rounded-lg border px-3 text-sm"
                      style={{ borderColor: 'var(--line)', background: 'var(--bg)', color: 'var(--text)' }}
                    />
                  </label>
                </div>
                <label className="flex flex-col gap-1 text-xs" style={{ color: 'var(--muted)' }}>
                  <span>Architecture summary</span>
                  <textarea
                    rows={3}
                    value={snapArchSummary}
                    onChange={(e) => setSnapArchSummary(e.target.value)}
                    className="rounded-lg border p-3 text-sm"
                    style={{ borderColor: 'var(--line)', background: 'var(--bg)', color: 'var(--text)' }}
                  />
                </label>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <label className="flex flex-col gap-1 text-xs" style={{ color: 'var(--muted)' }}>
                    <span>Completed features (one per line)</span>
                    <textarea
                      rows={3}
                      value={snapCompleted}
                      onChange={(e) => setSnapCompleted(e.target.value)}
                      className="rounded-lg border p-3 text-xs"
                      style={{ borderColor: 'var(--line)', background: 'var(--bg)', color: 'var(--text)' }}
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-xs" style={{ color: 'var(--muted)' }}>
                    <span>Pending features (one per line)</span>
                    <textarea
                      rows={3}
                      value={snapPending}
                      onChange={(e) => setSnapPending(e.target.value)}
                      className="rounded-lg border p-3 text-xs"
                      style={{ borderColor: 'var(--line)', background: 'var(--bg)', color: 'var(--text)' }}
                    />
                  </label>
                </div>
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setEditingSnapshot(false)}
                    className="min-h-[44px] rounded-lg border px-4 text-xs"
                    style={{ borderColor: 'var(--line)' }}
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={saving}
                    className="min-h-[44px] rounded-lg border px-4 text-xs font-semibold"
                    style={{ borderColor: 'var(--accent)', background: 'var(--bg)' }}
                  >
                    Save snapshot version
                  </button>
                </div>
              </form>
            )}

            {snapshots.length === 0 ? (
              <div
                className="rounded-xl border p-6 text-sm"
                style={{ borderColor: 'var(--line)', background: 'var(--surface-3)' }}
              >
                No continuity snapshot stored yet for project <strong>{projectId}</strong>.
              </div>
            ) : (
              <div className="flex flex-col gap-3">
                {snapshots.map((snap) => (
                  <article
                    key={snap.id}
                    className="flex flex-col gap-3 rounded-xl border p-4"
                    style={{ borderColor: 'var(--line)', background: 'var(--surface-3)' }}
                    data-testid={`card-snapshot-v${snap.version}`}
                  >
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <div>
                        <strong className="text-sm font-semibold">
                          {snap.projectName} · v{snap.version}
                        </strong>
                        <span
                          className="ml-2 text-xs"
                          style={{ color: 'var(--muted)', fontFamily: 'var(--font-code)' }}
                        >
                          {snap.currentPhase || 'Unspecified phase'}
                        </span>
                      </div>
                      <span
                        className="text-xs"
                        style={{ color: 'var(--muted)', fontFamily: 'var(--font-code)' }}
                      >
                        Source: {snap.sourceTimestamp}
                      </span>
                    </div>
                    {snap.architectureSummary && (
                      <p className="text-sm leading-relaxed">{snap.architectureSummary}</p>
                    )}
                    {snap.techStack.length > 0 && (
                      <p className="text-xs" style={{ color: 'var(--muted)' }}>
                        <strong style={{ color: 'var(--text)' }}>Stack:</strong>{' '}
                        {snap.techStack.join(' · ')}
                      </p>
                    )}
                    <div className="grid grid-cols-1 gap-3 text-xs sm:grid-cols-2">
                      {snap.completedFeatures.length > 0 && (
                        <div>
                          <strong style={{ color: 'var(--green)' }}>Completed</strong>
                          <ul className="mt-1 list-disc pl-4" style={{ color: 'var(--muted)' }}>
                            {snap.completedFeatures.map((f, i) => (
                              <li key={i}>{f}</li>
                            ))}
                          </ul>
                        </div>
                      )}
                      {snap.pendingFeatures.length > 0 && (
                        <div>
                          <strong style={{ color: 'var(--warning)' }}>Pending</strong>
                          <ul className="mt-1 list-disc pl-4" style={{ color: 'var(--muted)' }}>
                            {snap.pendingFeatures.map((f, i) => (
                              <li key={i}>{f}</li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </div>
                    {snap.lastVerification && (
                      <div
                        className="border-t pt-2 text-xs"
                        style={{ borderColor: 'var(--line)', color: 'var(--muted)' }}
                      >
                        Last verification: {snap.lastVerification.status} — {snap.lastVerification.summary}
                      </div>
                    )}
                  </article>
                ))}
              </div>
            )}
          </section>
        )}

        {activeTab === 'learnings' && (
          <section className="flex flex-col gap-4" data-testid="section-memory-learnings">
            <div>
              <h2 className="text-base font-semibold">Adaptive Planning Learnings</h2>
              <p className="text-xs" style={{ color: 'var(--muted)' }}>
                Read-only signals derived from repeated corrections, successful workflows, and user
                conventions. These inform planning priority without bypassing security or approval
                gates.
              </p>
            </div>
            {learnings.length === 0 ? (
              <div
                className="rounded-xl border p-6 text-sm"
                style={{ borderColor: 'var(--line)', background: 'var(--surface-3)' }}
              >
                No adaptive learning signals recorded yet for project <strong>{projectId}</strong>.
              </div>
            ) : (
              <ul className="flex flex-col gap-3">
                {learnings.map((sig) => (
                  <li
                    key={sig.id}
                    className="flex flex-col gap-1.5 rounded-xl border p-4"
                    style={{ borderColor: 'var(--line)', background: 'var(--surface-3)' }}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <strong className="text-sm">{sig.title}</strong>
                      <span
                        className="text-xs"
                        style={{ color: 'var(--muted)', fontFamily: 'var(--font-code)' }}
                      >
                        {sig.kind || sig.signalType || 'signal'} · {Math.round(sig.confidence * 100)}% confidence
                        {typeof sig.occurrences === 'number' ? ` · ${sig.occurrences}x` : ''}
                      </span>
                    </div>
                    <p className="text-sm" style={{ color: 'var(--muted)' }}>
                      {sig.guidance}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}

        {activeTab === 'settings' && (
          <section className="flex flex-col gap-5" data-testid="section-memory-settings">
            <div
              className="flex flex-col gap-4 rounded-xl border p-5"
              style={{ borderColor: 'var(--line)', background: 'var(--surface-3)' }}
            >
              <div>
                <h2 className="text-base font-semibold">Personal Memory Capture Controls</h2>
                <p className="text-xs" style={{ color: 'var(--muted)' }}>
                  When Auto-Memory is off, Eren stops both passive extraction and passive prompt
                  injection while retaining your explicit edits until you delete them.
                </p>
              </div>
              {preferences && (
                <div className="flex flex-col gap-2">
                  {(
                    [
                      ['autoMemoryEnabled', 'Enable Auto-Memory & Passive Recall'],
                      ['captureProfileMemory', 'Capture User Profile preferences'],
                      ['captureProjectMemory', 'Capture Project decisions & architecture'],
                      ['captureEpisodicMemory', 'Capture Episodic task outcomes & fixes'],
                      ['captureProceduralMemory', 'Capture Procedural workflows & conventions'],
                      ['captureProjectSnapshots', 'Maintain versioned Project Snapshots'],
                      ['allowEmbeddings', 'Enable local hybrid vector scoring'],
                    ] as const
                  ).map(([key, label]) => (
                    <label
                      key={key}
                      className="flex min-h-[44px] cursor-pointer items-center justify-between gap-4 border-b py-2 text-sm last:border-b-0"
                      style={{ borderColor: 'var(--line)' }}
                    >
                      <span>{label}</span>
                      <input
                        type="checkbox"
                        checked={preferences[key]}
                        disabled={saving}
                        onChange={() => void handleTogglePreference(key)}
                        className="h-5 w-5 accent-zinc-400"
                        data-testid={`toggle-pref-${key}`}
                      />
                    </label>
                  ))}
                </div>
              )}

              <form onSubmit={handleSaveRetention} className="flex flex-wrap items-end gap-3 pt-2">
                <label className="flex flex-col gap-1 text-xs" style={{ color: 'var(--muted)' }}>
                  <span>Default retention (days, blank = keep until deleted)</span>
                  <input
                    type="number"
                    min={1}
                    max={3650}
                    value={retentionInput}
                    onChange={(e) => setRetentionInput(e.target.value)}
                    placeholder="Unlimited"
                    className="min-h-[44px] w-44 rounded-lg border px-3 text-sm"
                    style={{ borderColor: 'var(--line)', background: 'var(--bg)', color: 'var(--text)' }}
                    data-testid="input-memory-retention-days"
                  />
                </label>
                <button
                  type="submit"
                  disabled={saving}
                  className="min-h-[44px] rounded-lg border px-4 text-sm font-medium"
                  style={{ borderColor: 'var(--line)', background: 'var(--bg)' }}
                  data-testid="button-memory-retention-save"
                >
                  Save retention
                </button>
              </form>
            </div>

            <div
              className="flex flex-col gap-4 rounded-xl border p-5"
              style={{ borderColor: 'var(--danger)', background: 'var(--surface-3)' }}
            >
              <div>
                <h2 className="text-base font-semibold" style={{ color: 'var(--danger)' }}>
                  Data Erasure &amp; Propagation
                </h2>
                <p className="text-xs" style={{ color: 'var(--muted)' }}>
                  Deleting project or personal memories cascades cleanly through encrypted rows, source
                  provenance logs, version history, vector embeddings, and derived project snapshots.
                </p>
              </div>
              <div className="flex flex-wrap gap-3">
                {confirmClearProject ? (
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => void handleClearProject()}
                      className="min-h-[44px] rounded-lg border px-4 text-sm font-semibold"
                      style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}
                      data-testid="button-confirm-clear-project-memory"
                    >
                      Confirm clear project &quot;{projectId}&quot;
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmClearProject(false)}
                      className="min-h-[44px] rounded-lg border px-4 text-sm"
                      style={{ borderColor: 'var(--line)' }}
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmClearProject(true)}
                    className="min-h-[44px] rounded-lg border px-4 text-sm"
                    style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}
                    data-testid="button-clear-project-memory"
                  >
                    Clear project memory ({projectId})
                  </button>
                )}

                {confirmClearAll ? (
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => void handleClearAll()}
                      className="min-h-[44px] rounded-lg border px-4 text-sm font-semibold"
                      style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}
                      data-testid="button-confirm-clear-all-memory"
                    >
                      Confirm erase ALL personal memories
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmClearAll(false)}
                      className="min-h-[44px] rounded-lg border px-4 text-sm"
                      style={{ borderColor: 'var(--line)' }}
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmClearAll(true)}
                    className="min-h-[44px] rounded-lg border px-4 text-sm"
                    style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}
                    data-testid="button-clear-all-memory"
                  >
                    Clear all personal memory
                  </button>
                )}
              </div>
            </div>
          </section>
        )}
      </div>
    </main>
  );
}
