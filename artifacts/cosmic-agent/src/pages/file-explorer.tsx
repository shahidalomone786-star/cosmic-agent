import {
  type CSSProperties,
  type FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import type { RepositoryEntry, RepositoryFile, RepositoryRef } from '@workspace/api-client-react';
import { AnimatedIcon, AppIcon } from '../icons';
import FileCodeEditor from '../components/file-code-editor';
import {
  type ActivityView,
  type BottomDockTab,
  type DebugSessionOutput,
  type InteractiveDebugSessionState,
  type OpenVsxExtension,
  type PixStudioRuntimeInfo,
  type TerminalHistoryEntry,
  type WorkspaceDiagnostic,
  type WorkspaceGitStatusData,
  PixStudioBottomDock,
  PixStudioDiffView,
  PixStudioSidebarPanel,
} from '../components/pix-studio/pix-studio-panels';
import { captureSessionFromResponse, withSessionInit } from '@/lib/session-token';
import { safeStorage } from '@/lib/safe-storage';
import { Link } from 'wouter';

type Source = 'workspace' | 'github';
type WorkspaceEntry = {
  path: string;
  type: 'file' | 'directory';
  size?: number;
  modifiedAt?: string;
};
type ExplorerEntry = WorkspaceEntry & { name: string; language?: string };
type WorkspaceFile = { path: string; content: string; size: number };
type GitHubStatus = {
  connected: boolean;
  status: 'connected' | 'invalid' | 'rate_limited' | 'unavailable' | 'not_connected';
};
type DialogKind = 'new-file' | 'new-folder' | 'rename' | 'delete' | 'copy';

interface OpenEditorTab {
  path: string;
  source: Source;
  savedContent: string;
  draft: string;
  size: number;
  truncated?: boolean;
  hasConflict?: boolean;
  diskConflictContent?: string;
}

interface SnapshotResponse {
  projectId: string;
  workspacePath: string;
  generatedAt: string;
  flatFiles: Array<{
    path: string;
    name: string;
    size: number;
    updatedAt: string;
    sha256: string;
  }>;
  runtime: PixStudioRuntimeInfo;
}

function displayError(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? error.message : fallback;
}

async function explorerRequest<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(url, withSessionInit(options));
  const raw = await response.text();
  let body: unknown;
  try {
    body = raw ? JSON.parse(raw) : undefined;
  } catch {
    body = undefined;
  }
  captureSessionFromResponse(url, response, body);
  if (!response.ok) {
    const message =
      typeof body === 'object' && body !== null && 'error' in body && typeof body.error === 'string'
        ? body.error
        : 'The file explorer request could not be completed.';
    throw new Error(message);
  }
  return body as T;
}

function readRepository(userId: string): RepositoryRef | null {
  try {
    return JSON.parse(
      safeStorage.get(`cosmic:${userId}:repository`) ?? 'null',
    ) as RepositoryRef | null;
  } catch {
    return null;
  }
}

function joinPath(parent: string, child: string) {
  return parent ? `${parent}/${child}` : child;
}

function parentPath(path: string) {
  return path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
}

function fileName(path: string) {
  return path.split('/').pop() ?? path;
}

function toGitHubEntry(entry: RepositoryEntry): ExplorerEntry {
  return {
    path: entry.path,
    name: entry.name || fileName(entry.path),
    type: entry.type,
    size: entry.size,
    language: entry.language,
  };
}

function fileKind(path: string) {
  const extension = path.toLowerCase().split('.').pop() ?? '';
  if (extension === 'ts' || extension === 'tsx') return 'typescript';
  if (extension === 'js' || extension === 'jsx' || extension === 'mjs' || extension === 'cjs')
    return 'javascript';
  if (extension === 'json') return 'json';
  if (extension === 'md' || extension === 'markdown' || extension === 'mdx') return 'markdown';
  if (extension === 'yaml' || extension === 'yml') return 'yaml';
  if (extension === 'css' || extension === 'scss' || extension === 'less') return 'css';
  if (extension === 'html' || extension === 'htm' || extension === 'svg') return 'html';
  return 'generic';
}

function entryIcon(entry: ExplorerEntry, _open = false) {
  if (entry.type === 'directory') return <AppIcon name="chrome.folderOpen" size={15} />;
  const kind = fileKind(entry.path);
  return <FileIconForKind kind={kind} />;
}

function FileIconForKind({ kind }: { kind: string }) {
  if (kind === 'json') return <AppIcon name="chrome.fileJson" size={15} />;
  if (kind === 'typescript' || kind === 'javascript') return <AppIcon name="chrome.fileCode" size={15} />;
  if (kind === 'markdown' || kind === 'yaml') return <AppIcon name="chrome.fileType" size={15} />;
  if (kind === 'css' || kind === 'html') return <AppIcon name="chrome.braces" size={15} />;
  return <AppIcon name="chrome.file" size={15} />;
}

export default function FileExplorerPage({
  user,
  projectId = 'default',
}: {
  user: { id: string };
  projectId?: string;
}) {
  const workspaceBase = `/api/workspace/${encodeURIComponent(projectId)}`;
  const pixStudioBase = `/api/pix-studio/${encodeURIComponent(projectId)}`;

  const [source, setSource] = useState<Source>('workspace');
  const [activeView, setActiveView] = useState<ActivityView>('explorer');
  const [workspaceEntries, setWorkspaceEntries] = useState<Record<string, ExplorerEntry[]>>({});
  const [githubEntries, setGithubEntries] = useState<Record<string, ExplorerEntry[]>>({});
  const [expanded, setExpanded] = useState<string[]>([]);
  const [currentPath, setCurrentPath] = useState('');
  const [selectedPath, setSelectedPath] = useState('');
  const [selectedFile, setSelectedFile] = useState<WorkspaceFile | RepositoryFile | null>(null);
  const [draft, setDraft] = useState('');
  const [openTabs, setOpenTabs] = useState<OpenEditorTab[]>([]);
  const [loading, setLoading] = useState(true);
  const [fileLoading, setFileLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [githubStatus, setGithubStatus] = useState<GitHubStatus | null>(null);
  const [repository] = useState<RepositoryRef | null>(() => readRepository(user.id));
  const [dialog, setDialog] = useState<DialogKind | null>(null);
  const [dialogValue, setDialogValue] = useState('');
  const [dialogBusy, setDialogBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [filterQuery, setFilterQuery] = useState('');
  const [cursorPosition, setCursorPosition] = useState({ line: 1, column: 1 });

  // Pix Studio IDE state
  const [showDiffView, setShowDiffView] = useState(false);
  const [showFindReplace, setShowFindReplace] = useState(false);
  const [findText, setFindText] = useState('');
  const [replaceText, setReplaceText] = useState('');
  const [showBottomDock, setShowBottomDock] = useState(false);
  const [bottomDockTab, setBottomDockTab] = useState<BottomDockTab>('terminal');
  const [showCommandPalette, setShowCommandPalette] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState('');

  // Shared workspace sync & conflict state
  const [runtimeInfo, setRuntimeInfo] = useState<PixStudioRuntimeInfo | null>(null);
  const [flatWorkspaceFiles, setFlatWorkspaceFiles] = useState<
    Array<{ path: string; name: string; size: number; updatedAt: string; sha256: string }>
  >([]);
  const knownFileHashesRef = useRef<Record<string, string>>({});
  const [conflictBanner, setConflictBanner] = useState<{
    path: string;
    diskContent: string;
  } | null>(null);

  // IDE sidebar feature state
  const [workspaceSearchQuery, setWorkspaceSearchQuery] = useState('');
  const [workspaceSearchResults, setWorkspaceSearchResults] = useState<
    Array<{ path: string; line: number; preview: string }>
  >([]);
  const [workspaceSearchBusy, setWorkspaceSearchBusy] = useState(false);

  const [gitStatus, setGitStatus] = useState<WorkspaceGitStatusData | null>(null);
  const [gitBusy, setGitBusy] = useState(false);

  const [breakpoints, setBreakpoints] = useState<number[]>([]);
  const [debugBusy, setDebugBusy] = useState(false);
  const [debugResult, setDebugResult] = useState<DebugSessionOutput | null>(null);
  const [interactiveSession, setInteractiveSession] = useState<InteractiveDebugSessionState | null>(null);

  const [extensions, setExtensions] = useState<OpenVsxExtension[]>([]);
  const [extensionSearch, setExtensionSearch] = useState('');
  const [extensionsBusy, setExtensionsBusy] = useState(false);

  const [handoffToken, setHandoffToken] = useState<string | null>(null);
  const [codeServerState, setCodeServerState] = useState<{
    status: 'starting' | 'running' | 'stopped' | 'unavailable';
    pid: number | null;
    port: number | null;
    workspacePath: string;
    startedAt: string | null;
    restartCount: number;
    workbenchPath: string;
    healthzStatus: string;
  } | null>(null);
  const [codeServerBusy, setCodeServerBusy] = useState(false);
  const [embedCodeServer, setEmbedCodeServer] = useState(false);
  const [splitTabPath, setSplitTabPath] = useState<string | null>(null);

  // Terminal & diagnostics state
  const [terminalCommand, setTerminalCommand] = useState('');
  const [terminalBusy, setTerminalBusy] = useState(false);
  const [terminalHistory, setTerminalHistory] = useState<TerminalHistoryEntry[]>([]);
  const [terminalSessions, setTerminalSessions] = useState<Array<{ id: string; name: string }>>([
    { id: 'term-1', name: 'bash-1' },
  ]);
  const [activeTerminalSessionId, setActiveTerminalSessionId] = useState('term-1');
  const [diagnostics, setDiagnostics] = useState<WorkspaceDiagnostic[]>([]);
  const [outputLogs, setOutputLogs] = useState<string[]>([
    '[Pix Studio] Initialized canonical workspace bridge (artifacts/api-server/src/workspace/local-workspace.ts).',
    '[Pix Studio] Shared workspace synchronization with Ruflo, Antigravity, and Normal Agent active.',
  ]);

  const appendLog = useCallback((msg: string) => {
    const ts = new Date().toLocaleTimeString();
    setOutputLogs((prev) => [...prev.slice(-80), `[${ts}] ${msg}`]);
  }, []);

  const [initialUrlParams] = useState(() => {
    if (typeof window === 'undefined') return { path: '', readonly: false };
    const params = new URLSearchParams(window.location.search);
    const p = params.get('path')?.trim() ?? '';
    const ro = params.get('readonly') === '1' || params.get('readonly') === 'true';
    return { path: p, readonly: ro };
  });
  const initialPathOpenedRef = useRef(false);

  const entries = source === 'workspace' ? workspaceEntries : githubEntries;
  const githubAvailable = githubStatus?.connected === true;
  const isGithubReadOnly = source === 'github';
  const isReadOnly = isGithubReadOnly || initialUrlParams.readonly;
  const isDirty = Boolean(selectedFile && !isReadOnly && draft !== selectedFile.content);

  // Keep openTabs draft synchronized with current editor draft
  useEffect(() => {
    if (!selectedPath) return;
    setOpenTabs((prev) =>
      prev.map((tab) =>
        tab.path === selectedPath && tab.source === source ? { ...tab, draft } : tab,
      ),
    );
  }, [draft, selectedPath, source]);

  const loadDirectory = async (path: string, nextSource = source, force = false) => {
    if (nextSource === 'github' && !repository) {
      setLoading(false);
      return;
    }
    const cached = nextSource === 'workspace' ? workspaceEntries[path] : githubEntries[path];
    if (!force && cached) return;
    setLoading(true);
    setError('');
    try {
      if (nextSource === 'workspace') {
        const result = await explorerRequest<WorkspaceEntry[]>(
          `${workspaceBase}/files${path ? `?path=${encodeURIComponent(path)}` : ''}`,
        );
        const mapped = result.map((entry) => ({ ...entry, name: fileName(entry.path) }));
        setWorkspaceEntries((current) => ({ ...current, [path]: mapped }));
      } else {
        const result = await explorerRequest<RepositoryEntry[]>('/api/repository/tree', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ repository, path: path || undefined }),
        });
        setGithubEntries((current) => ({ ...current, [path]: result.map(toGitHubEntry) }));
      }
    } catch (cause) {
      setError(
        displayError(
          cause,
          `Could not load ${nextSource === 'workspace' ? 'workspace' : 'GitHub'} files.`,
        ),
      );
    } finally {
      setLoading(false);
    }
  };

  const syncWorkspaceSnapshot = useCallback(async () => {
    if (source !== 'workspace') return;
    try {
      const snap = await explorerRequest<SnapshotResponse>(`${pixStudioBase}/snapshot`);
      setRuntimeInfo(snap.runtime);
      setFlatWorkspaceFiles(snap.flatFiles);

      // Check if an open file was modified externally on disk (e.g. by Ruflo / Antigravity / Normal Agent)
      if (selectedPath && selectedFile) {
        const diskEntry = snap.flatFiles.find((f) => f.path === selectedPath);
        const previousHash = knownFileHashesRef.current[selectedPath];

        if (diskEntry && previousHash && diskEntry.sha256 !== previousHash) {
          knownFileHashesRef.current[selectedPath] = diskEntry.sha256;
          const freshDiskFile = await explorerRequest<WorkspaceFile>(
            `${workspaceBase}/file?path=${encodeURIComponent(selectedPath)}`,
          );

          const userHasUnsavedChanges = draft !== selectedFile.content;
          if (!userHasUnsavedChanges) {
            setSelectedFile(freshDiskFile);
            setDraft(freshDiskFile.content);
            appendLog(`Auto-reloaded external/agent update on ${selectedPath}`);
          } else if (freshDiskFile.content !== draft) {
            setConflictBanner({
              path: selectedPath,
              diskContent: freshDiskFile.content,
            });
            appendLog(
              `Conflict detected on ${selectedPath}: disk changed while editor has unsaved edits.`,
            );
          }
        } else if (diskEntry && !previousHash) {
          knownFileHashesRef.current[selectedPath] = diskEntry.sha256;
        }
      }
    } catch {
      // Snapshot endpoint optional during initial load
    }
  }, [appendLog, draft, pixStudioBase, selectedFile, selectedPath, source, workspaceBase]);

  useEffect(() => {
    void explorerRequest<GitHubStatus>('/api/settings/github')
      .then(setGithubStatus)
      .catch(() => setGithubStatus({ connected: false, status: 'not_connected' }));
  }, []);

  useEffect(() => {
    setCurrentPath('');
    setSelectedPath('');
    setSelectedFile(null);
    setDraft('');
    setExpanded([]);
    void loadDirectory('', source, true);
    if (source === 'workspace') {
      void syncWorkspaceSnapshot();
      if (!initialPathOpenedRef.current && initialUrlParams.path) {
        initialPathOpenedRef.current = true;
        const segments = initialUrlParams.path.split('/').filter(Boolean);
        const dirsToExpand: string[] = [];
        for (let i = 1; i < segments.length; i += 1) {
          dirsToExpand.push(segments.slice(0, i).join('/'));
        }
        if (dirsToExpand.length > 0) {
          setExpanded(dirsToExpand);
          for (const dir of dirsToExpand) {
            void loadDirectory(dir, 'workspace', false);
          }
        }
        void openFileByPath(initialUrlParams.path, 'workspace');
      }
    }
  }, [source]);

  // Background polling for shared agent/workspace synchronization
  useEffect(() => {
    if (source !== 'workspace') return;
    const timer = window.setInterval(() => {
      void syncWorkspaceSnapshot();
    }, 5000);
    return () => window.clearInterval(timer);
  }, [source, syncWorkspaceSnapshot]);

  // Keyboard shortcuts (Ctrl/Cmd+K Command Palette, Ctrl/Cmd+F Find)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setShowCommandPalette((prev) => !prev);
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f' && selectedFile) {
        setShowFindReplace(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedFile]);

  const switchSource = (next: Source) => {
    if (next === 'github' && !githubAvailable) return;
    setSource(next);
  };

  const openFileByPath = async (targetPath: string, nextSource = source) => {
    setError('');
    setConflictBanner(null);

    const existingTab = openTabs.find((t) => t.path === targetPath && t.source === nextSource);
    if (existingTab) {
      setSelectedPath(existingTab.path);
      setSelectedFile({
        path: existingTab.path,
        content: existingTab.savedContent,
        size: existingTab.size,
      });
      setDraft(existingTab.draft);
      setCurrentPath(parentPath(existingTab.path));
      return;
    }

    setFileLoading(true);
    try {
      const file =
        nextSource === 'workspace'
          ? await explorerRequest<WorkspaceFile>(
              `${workspaceBase}/file?path=${encodeURIComponent(targetPath)}`,
            )
          : await explorerRequest<RepositoryFile>('/api/repository/file', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ repository, path: targetPath }),
            });
      setSelectedPath(file.path);
      setSelectedFile(file);
      setDraft(file.content);
      setCurrentPath(parentPath(file.path));
      setOpenTabs((prev) => [
        ...prev.filter((t) => !(t.path === file.path && t.source === nextSource)),
        {
          path: file.path,
          source: nextSource,
          savedContent: file.content,
          draft: file.content,
          size: file.size,
          truncated: 'truncated' in file && typeof file.truncated === 'boolean' ? file.truncated : undefined,
        },
      ]);
      void syncWorkspaceSnapshot();
    } catch (cause) {
      setError(displayError(cause, 'The file could not be opened.'));
    } finally {
      setFileLoading(false);
    }
  };

  const openEntry = async (entry: ExplorerEntry) => {
    setError('');
    if (entry.type === 'directory') {
      const nextExpanded = expanded.includes(entry.path)
        ? expanded.filter((path) => path !== entry.path)
        : [...expanded, entry.path];
      setExpanded(nextExpanded);
      setCurrentPath(entry.path);
      setSelectedPath('');
      setSelectedFile(null);
      setDraft('');
      await loadDirectory(entry.path);
      return;
    }
    await openFileByPath(entry.path, source);
  };

  const closeTab = (tabPath: string, tabSource: Source) => {
    const remaining = openTabs.filter((t) => !(t.path === tabPath && t.source === tabSource));
    setOpenTabs(remaining);
    if (selectedPath === tabPath && source === tabSource) {
      const nextTab = remaining[remaining.length - 1];
      if (nextTab) {
        setSelectedPath(nextTab.path);
        setSelectedFile({
          path: nextTab.path,
          content: nextTab.savedContent,
          size: nextTab.size,
        });
        setDraft(nextTab.draft);
      } else {
        setSelectedPath('');
        setSelectedFile(null);
        setDraft('');
      }
    }
  };

  const refresh = () => {
    void loadDirectory(currentPath, source, true);
    if (source === 'workspace') {
      void syncWorkspaceSnapshot();
    }
  };

  const saveFile = async (event?: FormEvent) => {
    if (event) event.preventDefault();
    if (!selectedPath || !isDirty || isReadOnly) return;
    setSaving(true);
    setError('');
    try {
      const file = await explorerRequest<WorkspaceEntry>(`${workspaceBase}/file`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: selectedPath, content: draft }),
      });
      const byteLen = new TextEncoder().encode(draft).length;
      setSelectedFile({ path: file.path, content: draft, size: byteLen });
      setOpenTabs((prev) =>
        prev.map((t) =>
          t.path === file.path && t.source === 'workspace'
            ? { ...t, savedContent: draft, draft, size: byteLen }
            : t,
        ),
      );
      setConflictBanner(null);
      setNotice(`Saved ${file.path}`);
      appendLog(`Saved ${file.path} (${byteLen} bytes)`);
      delete knownFileHashesRef.current[file.path];
      await loadDirectory(currentPath, 'workspace', true);
      void syncWorkspaceSnapshot();
    } catch (cause) {
      setError(displayError(cause, 'The file could not be saved.'));
    } finally {
      setSaving(false);
    }
  };

  const submitDialog = async (event: FormEvent) => {
    event.preventDefault();
    if (!dialog || dialogBusy) return;
    setDialogBusy(true);
    setError('');
    try {
      if (dialog === 'delete') {
        if (!selectedPath) return;
        await explorerRequest(`${workspaceBase}/file?path=${encodeURIComponent(selectedPath)}`, {
          method: 'DELETE',
        });
        setNotice(`Deleted ${selectedPath}`);
        appendLog(`Deleted ${selectedPath}`);
        closeTab(selectedPath, 'workspace');
        setSelectedPath('');
        setSelectedFile(null);
        setDraft('');
        await loadDirectory(currentPath, 'workspace', true);
      } else {
        const value = dialogValue.trim();
        if (!value) return;
        if (dialog === 'new-file') {
          const path = joinPath(currentPath, value);
          await explorerRequest(`${workspaceBase}/file`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path, content: '' }),
          });
          setNotice(`Created ${path}`);
          appendLog(`Created file ${path}`);
        } else if (dialog === 'new-folder') {
          const path = joinPath(currentPath, value);
          await explorerRequest(`${workspaceBase}/directory`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path }),
          });
          setNotice(`Created ${path}`);
          appendLog(`Created folder ${path}`);
        } else if (dialog === 'rename' && selectedPath) {
          const path = joinPath(parentPath(selectedPath), value);
          await explorerRequest(`${workspaceBase}/rename`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ from: selectedPath, to: path }),
          });
          setNotice(`Renamed to ${path}`);
          appendLog(`Renamed ${selectedPath} -> ${path}`);
          setOpenTabs((prev) =>
            prev.map((t) => (t.path === selectedPath ? { ...t, path } : t)),
          );
          setSelectedPath(path);
          if (selectedFile) setSelectedFile({ ...selectedFile, path });
        } else if (dialog === 'copy' && selectedPath) {
          const toPath = joinPath(parentPath(selectedPath), value);
          await explorerRequest(`${pixStudioBase}/copy`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ fromPath: selectedPath, toPath }),
          });
          setNotice(`Duplicated to ${toPath}`);
          appendLog(`Duplicated ${selectedPath} -> ${toPath}`);
        }
        await loadDirectory(currentPath, 'workspace', true);
        void syncWorkspaceSnapshot();
      }
      setDialog(null);
      setDialogValue('');
    } catch (cause) {
      setError(displayError(cause, 'The workspace change could not be completed.'));
    } finally {
      setDialogBusy(false);
    }
  };

  const openDialog = (kind: DialogKind) => {
    setError('');
    if (kind === 'rename') {
      setDialogValue(fileName(selectedPath));
    } else if (kind === 'copy') {
      const base = fileName(selectedPath);
      const dotIdx = base.lastIndexOf('.');
      const suggested =
        dotIdx > 0 ? `${base.slice(0, dotIdx)}.copy${base.slice(dotIdx)}` : `${base}-copy`;
      setDialogValue(suggested);
    } else {
      setDialogValue('');
    }
    setDialog(kind);
  };

  // Format current buffer
  const formatActiveDocument = () => {
    if (!selectedFile || isReadOnly) return;
    const kind = fileKind(selectedFile.path);
    if (kind === 'json') {
      try {
        const formatted = `${JSON.stringify(JSON.parse(draft), null, 2)}\n`;
        setDraft(formatted);
        setNotice('Formatted JSON document');
      } catch (err) {
        setError(displayError(err, 'Invalid JSON syntax — cannot format.'));
      }
      return;
    }
    const normalized = draft
      .split('\n')
      .map((line) => line.replace(/\s+$/, ''))
      .join('\n');
    setDraft(normalized);
    setNotice('Trimmed trailing whitespace and normalized lines');
  };

  // Find & Replace in current buffer
  const handleReplaceAllInBuffer = () => {
    if (!findText || isReadOnly) return;
    const next = draft.split(findText).join(replaceText);
    setDraft(next);
    setNotice(`Replaced occurrences of "${findText}"`);
  };

  // Pix Studio Sidebar API handlers
  const handleWorkspaceSearch = async (e: FormEvent) => {
    e.preventDefault();
    if (!workspaceSearchQuery.trim()) return;
    setWorkspaceSearchBusy(true);
    try {
      const results = await explorerRequest<Array<{ path: string; line: number; preview: string }>>(
        `${workspaceBase}/search?q=${encodeURIComponent(workspaceSearchQuery.trim())}`,
      );
      setWorkspaceSearchResults(results);
    } catch (err) {
      setError(displayError(err, 'Workspace search failed.'));
    } finally {
      setWorkspaceSearchBusy(false);
    }
  };

  const handleWorkspaceReplace = async (replaceWith: string) => {
    if (!workspaceSearchQuery.trim()) return;
    setWorkspaceSearchBusy(true);
    try {
      const res = await explorerRequest<{ filesModified: number; occurrencesReplaced: number }>(
        `${pixStudioBase}/replace`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            query: workspaceSearchQuery,
            replaceWith,
          }),
        },
      );
      setNotice(
        `Replaced ${res.occurrencesReplaced} occurrences across ${res.filesModified} workspace files`,
      );
      appendLog(
        `Workspace Replace: "${workspaceSearchQuery}" -> "${replaceWith}" (${res.occurrencesReplaced} replacements in ${res.filesModified} files)`,
      );
      if (selectedPath) {
        const fresh = await explorerRequest<WorkspaceFile>(
          `${workspaceBase}/file?path=${encodeURIComponent(selectedPath)}`,
        );
        setSelectedFile(fresh);
        setDraft(fresh.content);
      }
      void syncWorkspaceSnapshot();
    } catch (err) {
      setError(displayError(err, 'Workspace replace failed.'));
    } finally {
      setWorkspaceSearchBusy(false);
    }
  };

  const loadGitStatus = useCallback(async () => {
    setGitBusy(true);
    try {
      const res = await explorerRequest<WorkspaceGitStatusData>(`${pixStudioBase}/git/status`);
      setGitStatus(res);
    } catch (err) {
      setError(displayError(err, 'Could not load workspace Git status.'));
    } finally {
      setGitBusy(false);
    }
  }, [pixStudioBase]);

  const handleInitGit = async () => {
    setGitBusy(true);
    try {
      const res = await explorerRequest<WorkspaceGitStatusData>(`${pixStudioBase}/git/init`, {
        method: 'POST',
      });
      setGitStatus(res);
      setNotice('Initialized workspace Git repository');
      appendLog('Initialized isolated workspace Git repository');
    } catch (err) {
      setError(displayError(err, 'Could not initialize Git repository.'));
    } finally {
      setGitBusy(false);
    }
  };

  const handleStageFile = async (path: string) => {
    setGitBusy(true);
    try {
      const res = await explorerRequest<WorkspaceGitStatusData>(`${pixStudioBase}/git/stage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path }),
      });
      setGitStatus(res);
    } catch (err) {
      setError(displayError(err, 'Could not stage file.'));
    } finally {
      setGitBusy(false);
    }
  };

  const handleUnstageFile = async (path: string) => {
    setGitBusy(true);
    try {
      const res = await explorerRequest<WorkspaceGitStatusData>(`${pixStudioBase}/git/unstage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path }),
      });
      setGitStatus(res);
    } catch (err) {
      setError(displayError(err, 'Could not unstage file.'));
    } finally {
      setGitBusy(false);
    }
  };

  const handleDiscardGitFile = async (path: string) => {
    setGitBusy(true);
    try {
      const res = await explorerRequest<WorkspaceGitStatusData>(`${pixStudioBase}/git/discard`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path }),
      });
      setGitStatus(res);
      setNotice(`Discarded working changes in ${path}`);
      if (selectedPath === path) {
        const fresh = await explorerRequest<WorkspaceFile>(
          `${workspaceBase}/file?path=${encodeURIComponent(path)}`,
        ).catch(() => null);
        if (fresh) {
          setSelectedFile(fresh);
          setDraft(fresh.content);
        }
      }
      await loadDirectory(currentPath, 'workspace', true);
    } catch (err) {
      setError(displayError(err, 'Could not discard changes.'));
    } finally {
      setGitBusy(false);
    }
  };

  const handleBranchGit = async (
    branchName: string,
    action: 'create' | 'checkout' | 'delete',
  ) => {
    setGitBusy(true);
    try {
      const res = await explorerRequest<WorkspaceGitStatusData>(`${pixStudioBase}/git/branch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ branchName, action }),
      });
      setGitStatus(res);
      setNotice(`Git branch ${action}: ${branchName}`);
      appendLog(`Git branch ${action}: ${branchName}`);
    } catch (err) {
      setError(displayError(err, 'Could not switch or create Git branch.'));
    } finally {
      setGitBusy(false);
    }
  };

  const handleStashGit = async (action: 'push' | 'pop', message?: string) => {
    setGitBusy(true);
    try {
      const res = await explorerRequest<WorkspaceGitStatusData>(`${pixStudioBase}/git/stash`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, message }),
      });
      setGitStatus(res);
      setNotice(`Git stash ${action} completed`);
      await loadDirectory(currentPath, 'workspace', true);
    } catch (err) {
      setError(displayError(err, 'Git stash operation failed.'));
    } finally {
      setGitBusy(false);
    }
  };

  const handleRemoteGit = async (name: string, url: string) => {
    setGitBusy(true);
    try {
      const res = await explorerRequest<WorkspaceGitStatusData>(`${pixStudioBase}/git/remote`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, url, action: 'set' }),
      });
      setGitStatus(res);
      setNotice(`Configured Git remote ${name}`);
    } catch (err) {
      setError(displayError(err, 'Could not configure Git remote.'));
    } finally {
      setGitBusy(false);
    }
  };

  const handleRecordGitSnapshot = async (message: string) => {
    setGitBusy(true);
    try {
      const res = await explorerRequest<WorkspaceGitStatusData>(`${pixStudioBase}/git/commit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message }),
      });
      setGitStatus(res);
      setNotice('Saved workspace Git revision');
      appendLog(`Saved Git revision: "${message}"`);
    } catch (err) {
      setError(displayError(err, 'Could not record Git revision.'));
    } finally {
      setGitBusy(false);
    }
  };

  const loadExtensions = useCallback(
    async (query = '') => {
      setExtensionsBusy(true);
      try {
        const res = await explorerRequest<{ extensions: OpenVsxExtension[] }>(
          `${pixStudioBase}/extensions${query ? `?q=${encodeURIComponent(query)}` : ''}`,
        );
        setExtensions(res.extensions);
      } catch (err) {
        setError(displayError(err, 'Could not load Open VSX extensions.'));
      } finally {
        setExtensionsBusy(false);
      }
    },
    [pixStudioBase],
  );

  const handleToggleExtension = async (
    extensionId: string,
    action: 'install' | 'uninstall' | 'enable' | 'disable',
  ) => {
    setExtensionsBusy(true);
    try {
      const res = await explorerRequest<{ extensions: OpenVsxExtension[] }>(
        `${pixStudioBase}/extensions`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ extensionId, action }),
        },
      );
      setExtensions(res.extensions);
      setNotice(`Extension ${extensionId} (${action})`);
      appendLog(`Open VSX extension ${extensionId}: ${action}`);
      await loadDirectory(currentPath, 'workspace', true);
    } catch (err) {
      setError(displayError(err, 'Could not update extension state.'));
    } finally {
      setExtensionsBusy(false);
    }
  };

  const handleRunDebug = async () => {
    if (!selectedPath) return;
    setDebugBusy(true);
    try {
      const res = await explorerRequest<DebugSessionOutput>(`${pixStudioBase}/debug/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          entryFile: selectedPath,
          breakpoints,
        }),
      });
      setDebugResult(res);
      if (res.interactiveSession) {
        setInteractiveSession(res.interactiveSession);
      }
      setShowBottomDock(true);
      setBottomDockTab('debug-console');
      appendLog(`Executed debug session on ${selectedPath}`);
    } catch (err) {
      setError(displayError(err, 'Debug session failed.'));
    } finally {
      setDebugBusy(false);
    }
  };

  const handleStartInteractiveDebug = async () => {
    if (!selectedPath) return;
    setDebugBusy(true);
    try {
      const sess = await explorerRequest<InteractiveDebugSessionState>(
        `${pixStudioBase}/debug/session/start`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            entryFile: selectedPath,
            breakpoints,
          }),
        },
      );
      setInteractiveSession(sess);
      setShowBottomDock(true);
      setBottomDockTab('debug-console');
      appendLog(`Started interactive CDP debugger on ${selectedPath} (${sess.status})`);
    } catch (err) {
      setError(displayError(err, 'Could not start interactive debug session.'));
    } finally {
      setDebugBusy(false);
    }
  };

  const handleStepInteractiveDebug = async (
    action: 'continue' | 'stepOver' | 'stepInto' | 'stepOut' | 'pause',
  ) => {
    if (!interactiveSession) return;
    setDebugBusy(true);
    try {
      const sess = await explorerRequest<InteractiveDebugSessionState>(
        `${pixStudioBase}/debug/session/${encodeURIComponent(interactiveSession.sessionId)}/command`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action }),
        },
      );
      setInteractiveSession(sess);
    } catch (err) {
      setError(displayError(err, 'Debugger command failed.'));
    } finally {
      setDebugBusy(false);
    }
  };

  const handleEvalInteractiveDebug = async (expression: string) => {
    if (!interactiveSession) return;
    setDebugBusy(true);
    try {
      const sess = await explorerRequest<InteractiveDebugSessionState>(
        `${pixStudioBase}/debug/session/${encodeURIComponent(interactiveSession.sessionId)}/evaluate`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ expression }),
        },
      );
      setInteractiveSession(sess);
    } catch (err) {
      setError(displayError(err, 'Expression evaluation failed.'));
    } finally {
      setDebugBusy(false);
    }
  };

  const handleStopInteractiveDebug = async () => {
    if (!interactiveSession) return;
    setDebugBusy(true);
    try {
      const sess = await explorerRequest<InteractiveDebugSessionState>(
        `${pixStudioBase}/debug/session/${encodeURIComponent(interactiveSession.sessionId)}/stop`,
        { method: 'POST' },
      );
      setInteractiveSession(sess);
      appendLog(`Stopped interactive debug session ${interactiveSession.sessionId}`);
    } catch (err) {
      setError(displayError(err, 'Could not stop debug session.'));
    } finally {
      setDebugBusy(false);
    }
  };

  const handleExecuteTerminal = async (overrideCmd?: string) => {
    const cmd = (overrideCmd ?? terminalCommand).trim();
    if (!cmd) return;
    setTerminalBusy(true);
    setError('');
    try {
      const res = await explorerRequest<{
        command: string;
        cwd: string;
        exitCode: number;
        stdout: string;
        stderr: string;
        durationMs: number;
      }>(`${pixStudioBase}/terminal/exec`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command: cmd }),
      });
      setTerminalHistory((prev) => [
        ...prev,
        {
          id: `${Date.now()}-${Math.random()}`,
          sessionId: activeTerminalSessionId,
          ...res,
          timestamp: new Date().toISOString(),
        },
      ]);
      if (!overrideCmd) setTerminalCommand('');
      appendLog(`Terminal [${activeTerminalSessionId}] "${cmd}" exited with code ${res.exitCode}`);
      void loadDirectory(currentPath, 'workspace', true);
      void syncWorkspaceSnapshot();
    } catch (err) {
      setError(displayError(err, 'Terminal command rejected by security policy.'));
    } finally {
      setTerminalBusy(false);
    }
  };

  const loadDiagnostics = useCallback(async () => {
    try {
      const res = await explorerRequest<{ diagnostics: WorkspaceDiagnostic[] }>(
        `${pixStudioBase}/diagnostics`,
      );
      setDiagnostics(res.diagnostics);
    } catch {
      // Ignore diagnostic error
    }
  }, [pixStudioBase]);

  const handleGenerateHandoffToken = async () => {
    try {
      const res = await explorerRequest<{ token: string }>(
        `${pixStudioBase}/session-handoff`,
        { method: 'POST' },
      );
      setHandoffToken(res.token);
      setNotice('Generated signed code-server session handoff token');
    } catch (err) {
      setError(displayError(err, 'Could not mint session handoff token.'));
    }
  };

  const loadCodeServerStatus = useCallback(async () => {
    try {
      const res = await explorerRequest<{
        status: 'starting' | 'running' | 'stopped' | 'unavailable';
        pid: number | null;
        port: number | null;
        workspacePath: string;
        startedAt: string | null;
        restartCount: number;
        workbenchPath: string;
        healthzStatus: string;
      }>(`${pixStudioBase}/runtime/status`);
      setCodeServerState(res);
    } catch {
      // ignore
    }
  }, [pixStudioBase]);

  const handleStartCodeServer = async () => {
    setCodeServerBusy(true);
    setError('');
    try {
      const res = await explorerRequest<{
        status: 'starting' | 'running' | 'stopped' | 'unavailable';
        pid: number | null;
        port: number | null;
        workspacePath: string;
        startedAt: string | null;
        restartCount: number;
        workbenchPath: string;
        healthzStatus: string;
        handoffToken?: string;
      }>(`${pixStudioBase}/runtime/start`, { method: 'POST' });
      setCodeServerState(res);
      if (res.handoffToken) setHandoffToken(res.handoffToken);
      setEmbedCodeServer(true);
      setNotice(`Started Pix Studio VS Code Workbench (PID ${res.pid})`);
      appendLog(`Started code-server v4.99.0 runtime on 127.0.0.1:${res.port} (PID ${res.pid})`);
    } catch (err) {
      setError(displayError(err, 'Could not start code-server runtime.'));
    } finally {
      setCodeServerBusy(false);
    }
  };

  const handleRestartCodeServer = async () => {
    setCodeServerBusy(true);
    setError('');
    try {
      const res = await explorerRequest<{
        status: 'starting' | 'running' | 'stopped' | 'unavailable';
        pid: number | null;
        port: number | null;
        workspacePath: string;
        startedAt: string | null;
        restartCount: number;
        workbenchPath: string;
        healthzStatus: string;
        handoffToken?: string;
      }>(`${pixStudioBase}/runtime/restart`, { method: 'POST' });
      setCodeServerState(res);
      if (res.handoffToken) setHandoffToken(res.handoffToken);
      setNotice(`Restarted Pix Studio VS Code Workbench (PID ${res.pid})`);
      appendLog(`Restarted code-server runtime (PID ${res.pid})`);
    } catch (err) {
      setError(displayError(err, 'Could not restart code-server runtime.'));
    } finally {
      setCodeServerBusy(false);
    }
  };

  const handleStopCodeServer = async () => {
    setCodeServerBusy(true);
    setError('');
    try {
      const res = await explorerRequest<{
        status: 'starting' | 'running' | 'stopped' | 'unavailable';
        pid: number | null;
        port: number | null;
        workspacePath: string;
        startedAt: string | null;
        restartCount: number;
        workbenchPath: string;
        healthzStatus: string;
      }>(`${pixStudioBase}/runtime/stop`, { method: 'POST' });
      setCodeServerState(res);
      setEmbedCodeServer(false);
      setNotice('Stopped Pix Studio VS Code Workbench runtime');
      appendLog('Stopped code-server runtime');
    } catch (err) {
      setError(displayError(err, 'Could not stop code-server runtime.'));
    } finally {
      setCodeServerBusy(false);
    }
  };

  useEffect(() => {
    if (activeView === 'git') void loadGitStatus();
    if (activeView === 'extensions') void loadExtensions(extensionSearch);
    if (activeView === 'runtime') {
      void syncWorkspaceSnapshot();
      void loadCodeServerStatus();
    }
  }, [activeView, extensionSearch, loadCodeServerStatus, loadExtensions, loadGitStatus, syncWorkspaceSnapshot]);

  useEffect(() => {
    if (showBottomDock && bottomDockTab === 'problems') {
      void loadDiagnostics();
    }
  }, [showBottomDock, bottomDockTab, loadDiagnostics]);

  const normalizedFilter = filterQuery.trim().toLowerCase();
  const hasTreeMatch = (entry: ExplorerEntry): boolean => {
    if (!normalizedFilter) return true;
    if (entry.name.toLowerCase().includes(normalizedFilter)) return true;
    return entry.type === 'directory' && (entries[entry.path] ?? []).some(hasTreeMatch);
  };

  const renderTree = (
    path: string,
    depth = 0,
    rootGroup?: ExplorerEntry['type'],
  ): ReactNode[] => {
    const branch = (entries[path] ?? []).filter(
      (entry) => (!rootGroup || path !== '' || entry.type === rootGroup) && hasTreeMatch(entry),
    );
    return branch.flatMap((entry) => {
      const open =
        expanded.includes(entry.path) ||
        Boolean(normalizedFilter && entry.type === 'directory' && hasTreeMatch(entry));
      const row = (
        <button
          type="button"
          className={`file-explorer-tree-row ${selectedPath === entry.path ? 'selected' : ''} ${
            entry.type === 'directory' ? 'directory' : 'file'
          }`}
          style={{ '--tree-depth': depth } as CSSProperties}
          key={entry.path}
          onClick={() => void openEntry(entry)}
          aria-current={selectedPath === entry.path ? 'true' : undefined}
          data-testid={`file-explorer-entry-${entry.path || 'root'}`}
        >
          {entry.type === 'directory' ? (
            open ? (
              <AppIcon name="chrome.expand" size={13} />
            ) : (
              <AppIcon name="chrome.chevronRight" size={13} />
            )
          ) : (
            <span className="file-tree-spacer" />
          )}
          <span className={`file-tree-icon ${entry.type} ${fileKind(entry.path)}`}>
            {entryIcon(entry, open)}
          </span>
          <span className="file-tree-name">{entry.name}</span>
          {entry.type === 'file' && entry.size !== undefined && (
            <small>{formatBytes(entry.size)}</small>
          )}
        </button>
      );
      return entry.type === 'directory' && open
        ? [row, ...renderTree(entry.path, depth + 1)]
        : [row];
    });
  };

  const breadcrumbs = currentPath ? currentPath.split('/') : [];
  const rootEntries = entries[''] ?? [];
  const folderCount = rootEntries.filter((entry) => entry.type === 'directory').length;
  const fileCount = rootEntries.filter((entry) => entry.type === 'file').length;
  const hasFilteredEntries = rootEntries.some(hasTreeMatch);
  const editorFileKind = selectedFile ? fileKind(selectedFile.path) : 'generic';

  return (
    <main className="file-explorer-page" data-testid="page-file-explorer">
      <header className="file-explorer-header">
        <div className="file-explorer-brand">
          <Link href="/" className="file-explorer-back" aria-label="Back to workspace">
            <AppIcon name="chrome.back" size={15} /> Workspace
          </Link>
          <span className="file-explorer-divider" />
          <div className="file-explorer-title">
            <div className="file-explorer-mark">
              <AppIcon name="chrome.aperture" size={17} />
            </div>
            <div>
              <span className="repo-kicker">
                <AppIcon name="chrome.code" size={11} /> PIX STUDIO IDE • FULL FILE CONTROL
              </span>
              <h1>File Explorer</h1>
            </div>
          </div>
        </div>
        <div className="file-explorer-header-meta">
          <div className="pix-header-workbench-controls" role="toolbar" aria-label="Pix Studio Workbench Tools">
            <button
              type="button"
              className={`pix-workbench-pill ${activeView === 'explorer' ? 'active' : ''}`}
              onClick={() => setActiveView('explorer')}
              data-testid="button-pix-view-explorer"
            >
              <AppIcon name="chrome.folderOpen" size={13} /> Explorer
            </button>
            <button
              type="button"
              className={`pix-workbench-pill ${activeView === 'search' ? 'active' : ''}`}
              onClick={() => setActiveView('search')}
              data-testid="button-pix-view-search"
            >
              <AppIcon name="chrome.search" size={13} /> Search
            </button>
            <button
              type="button"
              className={`pix-workbench-pill ${activeView === 'git' ? 'active' : ''}`}
              onClick={() => setActiveView('git')}
              data-testid="button-pix-view-git"
            >
              <AppIcon name="chrome.folderGit" size={13} /> Source Control
            </button>
            <button
              type="button"
              className={`pix-workbench-pill ${activeView === 'debug' ? 'active' : ''}`}
              onClick={() => setActiveView('debug')}
              data-testid="button-pix-view-debug"
            >
              <AppIcon name="chrome.bug" size={13} /> Run & Debug
            </button>
            <button
              type="button"
              className={`pix-workbench-pill ${activeView === 'extensions' ? 'active' : ''}`}
              onClick={() => setActiveView('extensions')}
              data-testid="button-pix-view-extensions"
            >
              <AppIcon name="chrome.package" size={13} /> Open VSX
            </button>
            <button
              type="button"
              className={`pix-workbench-pill ${activeView === 'runtime' ? 'active' : ''}`}
              onClick={() => setActiveView('runtime')}
              data-testid="button-pix-view-runtime"
            >
              <AppIcon name="chrome.cpu" size={13} /> Runtime
            </button>
            <button
              type="button"
              className={`pix-workbench-pill ${showBottomDock ? 'active' : ''}`}
              onClick={() => setShowBottomDock((prev) => !prev)}
              data-testid="button-pix-toggle-terminal"
            >
              <AppIcon name="chrome.terminal" size={13} /> Terminal
            </button>
            <button
              type="button"
              className="pix-workbench-pill"
              onClick={() => setShowCommandPalette(true)}
              data-testid="button-pix-command-palette"
              aria-label="Open Command Palette"
            >
              <AppIcon name="chrome.command" size={13} /> Palette
            </button>
            <button
              type="button"
              className={`pix-workbench-pill ${embedCodeServer ? 'active' : ''}`}
              onClick={() => {
                if (embedCodeServer) {
                  setEmbedCodeServer(false);
                } else {
                  void handleStartCodeServer();
                }
              }}
              disabled={codeServerBusy}
              data-testid="button-pix-launch-vscode"
            >
              {codeServerBusy ? <AnimatedIcon name="states.running" state="running" mode="loop" size={13} /> : <AppIcon name="chrome.sparkles" size={13} />}
              {embedCodeServer ? 'Classic Editor' : 'VS Code Workbench'}
            </button>
          </div>
          <span className="file-explorer-scope">
            <AppIcon name="chrome.shield" size={13} /> Server-authorized workspace access
          </span>
          <Link href="/" className="file-explorer-close" aria-label="Close file explorer">
            <AppIcon name="chrome.close" size={17} />
          </Link>
        </div>
      </header>

      <section className="file-explorer-layout">
        <aside className="file-explorer-sidebar" aria-label="File sources and tree">
          {activeView !== 'explorer' ? (
            <PixStudioSidebarPanel
              activeView={activeView}
              searchQuery={workspaceSearchQuery}
              onSearchQueryChange={setWorkspaceSearchQuery}
              onRunWorkspaceSearch={handleWorkspaceSearch}
              onRunWorkspaceReplace={(replaceWith) => void handleWorkspaceReplace(replaceWith)}
              searchResults={workspaceSearchResults}
              searchBusy={workspaceSearchBusy}
              onOpenSearchResult={(filePath) => {
                setActiveView('explorer');
                void openFileByPath(filePath, 'workspace');
              }}
              gitStatus={gitStatus}
              gitBusy={gitBusy}
              onInitGit={() => void handleInitGit()}
              onStageFile={(p) => void handleStageFile(p)}
              onUnstageFile={(p) => void handleUnstageFile(p)}
              onDiscardFile={(p) => void handleDiscardGitFile(p)}
              onRecordGitSnapshot={(msg) => void handleRecordGitSnapshot(msg)}
              onBranchGit={(branchName, act) => void handleBranchGit(branchName, act)}
              onStashGit={(act, msg) => void handleStashGit(act, msg)}
              onRemoteGit={(name, url) => void handleRemoteGit(name, url)}
              onRefreshGit={() => void loadGitStatus()}
              selectedFilePath={selectedPath}
              breakpoints={breakpoints}
              onToggleBreakpoint={(ln) =>
                setBreakpoints((prev) =>
                  prev.includes(ln) ? prev.filter((x) => x !== ln) : [...prev, ln].sort((a, b) => a - b),
                )
              }
              onRunDebug={() => void handleRunDebug()}
              debugBusy={debugBusy}
              debugResult={debugResult}
              interactiveSession={interactiveSession}
              onStartInteractiveDebug={() => void handleStartInteractiveDebug()}
              onStepInteractiveDebug={(act) => void handleStepInteractiveDebug(act)}
              onEvalInteractiveDebug={(expr) => void handleEvalInteractiveDebug(expr)}
              onStopInteractiveDebug={() => void handleStopInteractiveDebug()}
              extensions={extensions}
              extensionSearch={extensionSearch}
              onExtensionSearchChange={setExtensionSearch}
              onToggleExtension={(id, act) => void handleToggleExtension(id, act)}
              extensionsBusy={extensionsBusy}
              runtimeInfo={runtimeInfo}
              codeServerState={codeServerState}
              codeServerBusy={codeServerBusy}
              onStartCodeServer={() => void handleStartCodeServer()}
              onRestartCodeServer={() => void handleRestartCodeServer()}
              onStopCodeServer={() => void handleStopCodeServer()}
              onEmbedWorkbench={() => setEmbedCodeServer(true)}
              handoffToken={handoffToken}
              onGenerateHandoffToken={() => void handleGenerateHandoffToken()}
            />
          ) : (
            <>
              <div className="file-explorer-sidebar-head">
                <div>
                  <span className="file-explorer-eyebrow">SOURCES</span>
                  <strong>Choose a workspace</strong>
                </div>
                <button
                  type="button"
                  className="file-explorer-icon-button"
                  onClick={refresh}
                  disabled={loading}
                  aria-label="Refresh file tree"
                >
                  {loading ? <AnimatedIcon name="states.running" state="running" mode="loop" size={15} /> : <AppIcon name="chrome.refresh" size={15} />}
                </button>
              </div>
              <div className="file-source-tabs" role="tablist" aria-label="File source">
                <button
                  type="button"
                  role="tab"
                  aria-selected={source === 'workspace'}
                  className={source === 'workspace' ? 'active' : ''}
                  onClick={() => switchSource('workspace')}
                  data-testid="tab-file-source-workspace"
                >
                  <AppIcon name="chrome.storage" size={14} />
                  <span>Workspace</span>
                  <small>editable</small>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={source === 'github'}
                  className={source === 'github' ? 'active' : ''}
                  onClick={() => switchSource('github')}
                  disabled={!githubAvailable}
                  data-testid="tab-file-source-github"
                >
                  <AppIcon name="chrome.github" size={14} />
                  <span>GitHub</span>
                  <small>{githubAvailable ? 'read-only' : 'not connected'}</small>
                </button>
              </div>
              <label className="file-explorer-search">
                <AppIcon name="chrome.search" size={14} />
                <input
                  value={filterQuery}
                  onChange={(event) => setFilterQuery(event.target.value)}
                  placeholder="Search files and code"
                  aria-label="Search files and code"
                />
                {filterQuery && (
                  <button
                    type="button"
                    onClick={() => setFilterQuery('')}
                    aria-label="Clear file search"
                  >
                    <AppIcon name="chrome.close" size={13} />
                  </button>
                )}
              </label>
              <div className="file-tree-context">
                <div className="file-tree-context-head">
                  <span className={`source-dot ${source}`} />{' '}
                  <strong>
                    {source === 'workspace'
                      ? 'Local workspace'
                      : repository
                        ? `${repository.owner}/${repository.name}`
                        : 'GitHub repository'}
                  </strong>
                  {source === 'github' && <span className="read-only-badge">READ ONLY</span>}
                </div>
                {source === 'github' && !repository && (
                  <div className="file-explorer-callout">
                    <AppIcon name="states.cancelled" size={15} />
                    <span>
                      Connect a repository in the workspace Repository panel before browsing GitHub
                      files.
                    </span>
                  </div>
                )}
                {source === 'github' && repository && (
                  <div className="file-explorer-readonly-note">
                    <AppIcon name="chrome.shield" size={13} /> Read-only — GitHub write is not supported here.
                  </div>
                )}
              </div>
              <nav
                className="file-tree"
                aria-label={`${source === 'workspace' ? 'Workspace' : 'GitHub'} file tree`}
              >
                {loading && !entries[''] ? (
                  <div className="file-tree-loading">
                    <span />
                    <span />
                    <span />
                    <span />
                  </div>
                ) : entries['']?.length && hasFilteredEntries ? (
                  <>
                    {folderCount > 0 && (
                      <div className="file-tree-section-label">
                        <span>FOLDERS</span>
                        <small>{folderCount}</small>
                      </div>
                    )}
                    {folderCount > 0 && renderTree('', 0, 'directory')}
                    {fileCount > 0 && (
                      <div className="file-tree-section-label">
                        <span>FILES</span>
                        <small>{fileCount}</small>
                      </div>
                    )}
                    {fileCount > 0 && renderTree('', 0, 'file')}
                  </>
                ) : (
                  <div className="file-tree-empty">
                    <AppIcon name="chrome.fileText" size={20} />
                    {filterQuery ? (
                      <>
                        <strong>No matching files</strong>
                        <span>Try another name or clear the search filter.</span>
                      </>
                    ) : (
                      <>
                        <strong>
                          {source === 'workspace' ? 'Workspace is empty' : 'No readable files'}
                        </strong>
                        <span>
                          {source === 'workspace'
                            ? 'Create a file or folder to start shaping this workspace.'
                            : 'The connected repository returned no readable files.'}
                        </span>
                      </>
                    )}
                  </div>
                )}
              </nav>
              {source === 'workspace' && (
                <div className="file-tree-actions">
                  <button
                    type="button"
                    onClick={() => openDialog('new-file')}
                    data-testid="button-new-workspace-file"
                  >
                    <AppIcon name="chrome.filePlus" size={14} /> New file
                  </button>
                  <button
                    type="button"
                    onClick={() => openDialog('new-folder')}
                    data-testid="button-new-workspace-folder"
                  >
                    <AppIcon name="chrome.folderPlus" size={14} /> Folder
                  </button>
                </div>
              )}
            </>
          )}
        </aside>

        <section
          className={`file-explorer-editor ${selectedFile ? 'has-selection' : 'is-empty'}`}
          aria-label="File editor"
        >
          <div className="file-editor-toolbar">
            <div className="file-editor-breadcrumbs">
              <span className={`source-pill ${source}`}>
                <span className="source-dot" />
                {source === 'workspace' ? 'Workspace' : 'GitHub'}
              </span>
              <AppIcon name="chrome.chevronRight" size={13} />
              <button
                type="button"
                onClick={() => {
                  setCurrentPath('');
                  setSelectedPath('');
                  setSelectedFile(null);
                  setDraft('');
                }}
                className="breadcrumb-button"
              >
                root
              </button>
              {breadcrumbs.map((crumb, index) => (
                <span className="breadcrumb-segment" key={`${crumb}-${index}`}>
                  <AppIcon name="chrome.chevronRight" size={13} />
                  <button
                    type="button"
                    className="breadcrumb-button"
                    onClick={() => {
                      const path = breadcrumbs.slice(0, index + 1).join('/');
                      setCurrentPath(path);
                      setSelectedPath('');
                      setSelectedFile(null);
                      setDraft('');
                      void loadDirectory(path);
                    }}
                  >
                    {crumb}
                  </button>
                </span>
              ))}
            </div>
            <div className="file-editor-actions">
              {selectedFile && source === 'workspace' && !isReadOnly && (
                <>
                  <button
                    type="button"
                    className="file-action-button"
                    onClick={() => setShowFindReplace((prev) => !prev)}
                    aria-label="Find and replace in file"
                    data-testid="button-pix-find-replace"
                  >
                    <AppIcon name="chrome.replace" size={14} /> Find
                  </button>
                  <button
                    type="button"
                    className="file-action-button"
                    onClick={formatActiveDocument}
                    aria-label="Format document"
                    data-testid="button-pix-format"
                  >
                    <AppIcon name="chrome.wand" size={14} /> Format
                  </button>
                  <button
                    type="button"
                    className={`file-action-button ${showDiffView ? 'active' : ''}`}
                    onClick={() => setShowDiffView((prev) => !prev)}
                    aria-label="Compare changes with disk"
                    data-testid="button-pix-diff-toggle"
                  >
                    <AppIcon name="chrome.diff" size={14} /> Diff
                  </button>
                  <button
                    type="button"
                    className={`file-action-button ${splitTabPath ? 'active' : ''}`}
                    onClick={() => {
                      if (splitTabPath) {
                        setSplitTabPath(null);
                      } else {
                        const alternate =
                          openTabs.find((t) => t.path !== selectedFile.path)?.path ??
                          selectedFile.path;
                        setSplitTabPath(alternate);
                      }
                    }}
                    aria-label="Split editor right"
                    data-testid="button-pix-split-editor"
                  >
                    <AppIcon name="chrome.columns" size={14} /> Split
                  </button>
                  <button
                    type="button"
                    className="file-action-button"
                    onClick={() => openDialog('copy')}
                    aria-label="Duplicate selected file"
                    data-testid="button-pix-duplicate-file"
                  >
                    <AppIcon name="chrome.copy" size={14} /> Duplicate
                  </button>
                  <button
                    type="button"
                    className="file-action-button"
                    onClick={() => openDialog('rename')}
                    aria-label="Rename selected file"
                  >
                    <AppIcon name="chrome.edit" size={14} /> Rename
                  </button>
                  <button
                    type="button"
                    className="file-action-button danger"
                    onClick={() => openDialog('delete')}
                    aria-label="Delete selected file"
                  >
                    <AppIcon name="chrome.trash" size={14} /> Delete
                  </button>
                </>
              )}
              {selectedFile && isReadOnly && (
                <span className="editor-readonly-label" data-testid="badge-file-readonly">
                  <AppIcon name="chrome.shield" size={13} /> Read-only
                </span>
              )}
            </div>
          </div>

          {error && (
            <div className="file-explorer-error" role="alert">
              <AppIcon name="states.error" size={15} />
              <span>{error}</span>
              <button type="button" onClick={() => setError('')} aria-label="Dismiss error">
                <AppIcon name="chrome.close" size={14} />
              </button>
            </div>
          )}
          {notice && (
            <div className="file-explorer-notice" role="status">
              <AppIcon name="chrome.checkCircle" size={15} />
              <span>{notice}</span>
              <button
                type="button"
                onClick={() => setNotice('')}
                aria-label="Dismiss success message"
              >
                <AppIcon name="chrome.close" size={14} />
              </button>
            </div>
          )}

          {conflictBanner && conflictBanner.path === selectedPath && (
            <div
              className="pix-conflict-banner"
              role="alert"
              data-testid="pix-conflict-banner"
            >
              <AppIcon name="states.warning" size={15} />
              <span>
                External or agent update detected on <strong>{conflictBanner.path}</strong> while
                you have unsaved edits. Your buffer was not overwritten.
              </span>
              <div className="pix-conflict-actions">
                <button
                  type="button"
                  className="pix-mini-btn"
                  onClick={() => setShowDiffView(true)}
                  data-testid="button-conflict-compare"
                >
                  Compare Diff
                </button>
                <button
                  type="button"
                  className="pix-mini-btn"
                  onClick={() => {
                    setSelectedFile({
                      path: conflictBanner.path,
                      content: conflictBanner.diskContent,
                      size: conflictBanner.diskContent.length,
                    });
                    setDraft(conflictBanner.diskContent);
                    setConflictBanner(null);
                    setShowDiffView(false);
                  }}
                  data-testid="button-conflict-reload-disk"
                >
                  Reload Disk Version
                </button>
                <button
                  type="button"
                  className="pix-mini-btn"
                  onClick={() => setConflictBanner(null)}
                  data-testid="button-conflict-keep-mine"
                >
                  Keep My Edits
                </button>
              </div>
            </div>
          )}

          {showFindReplace && selectedFile && (
            <div className="pix-find-replace-bar" data-testid="pix-find-replace-bar">
              <AppIcon name="chrome.search" size={13} />
              <input
                value={findText}
                onChange={(e) => setFindText(e.target.value)}
                placeholder="Find in file…"
                aria-label="Find in file"
                data-testid="input-pix-find"
              />
              {!isReadOnly && (
                <>
                  <input
                    value={replaceText}
                    onChange={(e) => setReplaceText(e.target.value)}
                    placeholder="Replace with…"
                    aria-label="Replace in file"
                    data-testid="input-pix-replace"
                  />
                  <button
                    type="button"
                    className="pix-mini-btn primary"
                    onClick={handleReplaceAllInBuffer}
                    data-testid="button-pix-replace-all"
                  >
                    Replace All
                  </button>
                </>
              )}
              <button
                type="button"
                className="file-explorer-icon-button"
                onClick={() => setShowFindReplace(false)}
                aria-label="Close find bar"
              >
                <AppIcon name="chrome.close" size={13} />
              </button>
            </div>
          )}

          {embedCodeServer && codeServerState?.status === 'running' ? (
            <div className="pix-vscode-workbench-container" data-testid="pix-vscode-workbench-container">
              <div className="pix-vscode-workbench-bar">
                <span>
                  <strong>Pix Studio — Live VS Code Workbench (code-server {codeServerState.pid ? `PID ${codeServerState.pid}` : ''})</strong>
                  <small> • Shared Canonical Workspace: {codeServerState.workspacePath}</small>
                </span>
                <div className="pix-btn-row">
                  <button
                    type="button"
                    className="pix-mini-btn"
                    onClick={() => void handleRestartCodeServer()}
                    disabled={codeServerBusy}
                  >
                    <AppIcon name="chrome.refresh" size={12} /> Restart Runtime
                  </button>
                  <button
                    type="button"
                    className="pix-mini-btn"
                    onClick={() => setEmbedCodeServer(false)}
                    data-testid="button-pix-exit-vscode"
                  >
                    Switch to Classic Explorer
                  </button>
                </div>
              </div>
              <iframe
                src={codeServerState.workbenchPath}
                className="pix-vscode-iframe"
                title="Pix Studio VS Code Workbench"
                data-testid="iframe-pix-vscode-workbench"
                allow="clipboard-read; clipboard-write"
              />
            </div>
          ) : fileLoading ? (
            <div className="file-editor-loading">
              <AnimatedIcon name="states.running" state="running" mode="loop" size={20} />
              <strong>Opening file</strong>
              <span>Reading through the authorized file boundary…</span>
            </div>
          ) : selectedFile ? (
            <form className="file-editor-card" onSubmit={saveFile}>
              <div className="file-editor-tabbar">
                <div className="pix-tabs-scroll">
                  {(openTabs.length > 0
                    ? openTabs
                    : [
                        {
                          path: selectedFile.path,
                          source,
                          savedContent: selectedFile.content,
                          draft,
                          size: selectedFile.size,
                        },
                      ]
                  ).map((tab) => {
                    const isTabActive = tab.path === selectedFile.path && tab.source === source;
                    const isTabDirty =
                      tab.source === 'workspace' &&
                      (isTabActive ? isDirty : tab.draft !== tab.savedContent);
                    const tabKind = fileKind(tab.path);
                    return (
                      <div
                        key={`${tab.source}:${tab.path}`}
                        className={`file-editor-tab ${isTabActive ? 'active' : ''}`}
                      >
                        <button
                          type="button"
                          className="pix-tab-select-btn"
                          onClick={() => void openFileByPath(tab.path, tab.source)}
                        >
                          <span className={`file-editor-file-icon ${tabKind}`}>
                            <FileIconForKind kind={tabKind} />
                          </span>
                          <strong>{fileName(tab.path)}</strong>
                          <span className={isTabDirty ? 'editor-dirty-dot' : 'editor-clean-dot'} />
                        </button>
                        <button
                          type="button"
                          className="file-editor-tab-close"
                          onClick={() => closeTab(tab.path, tab.source)}
                          aria-label={isTabActive ? 'Close selected file' : `Close ${tab.path}`}
                        >
                          <AppIcon name="chrome.close" size={13} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>

              {'truncated' in selectedFile && selectedFile.truncated && (
                <div className="file-editor-warning">
                  <AppIcon name="states.error" size={14} /> This GitHub file is safely truncated for viewing.
                </div>
              )}

              {showDiffView && (
                <PixStudioDiffView
                  filePath={selectedFile.path}
                  diskContent={conflictBanner?.diskContent ?? selectedFile.content}
                  bufferContent={draft}
                  onClose={() => setShowDiffView(false)}
                  onAcceptDisk={() => {
                    const nextContent = conflictBanner?.diskContent ?? selectedFile.content;
                    setSelectedFile({
                      ...selectedFile,
                      content: nextContent,
                    });
                    setDraft(nextContent);
                    setConflictBanner(null);
                    setShowDiffView(false);
                  }}
                  onKeepBuffer={() => {
                    setConflictBanner(null);
                    setShowDiffView(false);
                  }}
                />
              )}

              <div
                className="file-editor-input-wrap"
                style={
                  splitTabPath
                    ? { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }
                    : undefined
                }
              >
                <FileCodeEditor
                  key={`${source}:${selectedFile.path}`}
                  filePath={selectedFile.path}
                  value={draft}
                  readOnly={isReadOnly}
                  onChange={setDraft}
                  onCursorChange={setCursorPosition}
                />
                {splitTabPath && (
                  <div className="pix-split-editor-pane" data-testid="pix-split-editor-pane">
                    <FileCodeEditor
                      key={`split:${source}:${splitTabPath}`}
                      filePath={splitTabPath}
                      value={
                        splitTabPath === selectedFile.path
                          ? draft
                          : (openTabs.find((t) => t.path === splitTabPath)?.draft ?? draft)
                      }
                      readOnly={isReadOnly}
                      onChange={(nextVal) => {
                        if (isReadOnly) return;
                        if (splitTabPath === selectedFile.path) {
                          setDraft(nextVal);
                        } else {
                          setOpenTabs((prev) =>
                            prev.map((t) =>
                              t.path === splitTabPath ? { ...t, draft: nextVal } : t,
                            ),
                          );
                        }
                      }}
                      onCursorChange={setCursorPosition}
                    />
                  </div>
                )}
              </div>

              <div className="file-editor-card-foot">
                <span>
                  <strong>
                    Ln {cursorPosition.line}, Col {cursorPosition.column}
                  </strong>
                  <span className="file-editor-status-separator" />
                  {draft.length.toLocaleString()} characters
                  <span className="file-editor-status-separator" />
                  {isReadOnly ? 'Read-only' : isDirty ? 'Unsaved' : 'Saved'}
                  <span className="file-editor-language">{editorFileKind}</span>
                </span>
                {!isReadOnly && (
                  <button
                    type="submit"
                    className="file-save-button"
                    disabled={saving || !isDirty}
                    data-testid="button-save-file-explorer"
                  >
                    {saving ? <AnimatedIcon name="states.running" state="running" mode="loop" size={14} /> : <AppIcon name="chrome.save" size={14} />}
                    {saving ? 'Saving' : 'Save changes'}
                  </button>
                )}
              </div>
            </form>
          ) : (
            <div className="file-editor-empty">
              <div className="file-editor-empty-orb">
                <AppIcon name="chrome.code" size={24} />
              </div>
              <span className="file-explorer-eyebrow">
                {source === 'workspace' ? 'WORKSPACE EDITOR' : 'GITHUB VIEWER'}
              </span>
              <h2>Select a file to begin</h2>
              <p>
                {source === 'workspace'
                  ? 'Open any text file from the tree to edit it safely. Every change passes through the existing authenticated workspace API.'
                  : 'Browse repository source without leaving the workspace. GitHub files are intentionally read-only on this surface.'}
              </p>
              <div className="file-editor-empty-hint">
                <span className="keyboard-hint">⌘</span>
                <span>Choose a file from the tree</span>
              </div>
            </div>
          )}

          {showBottomDock && (
            <PixStudioBottomDock
              activeTab={bottomDockTab}
              onSelectTab={setBottomDockTab}
              onClose={() => setShowBottomDock(false)}
              terminalCommand={terminalCommand}
              onTerminalCommandChange={setTerminalCommand}
              onExecuteTerminal={(cmd) => void handleExecuteTerminal(cmd)}
              terminalBusy={terminalBusy}
              terminalHistory={terminalHistory.filter(
                (item) => !item.sessionId || item.sessionId === activeTerminalSessionId,
              )}
              onClearTerminal={() =>
                setTerminalHistory((prev) =>
                  prev.filter(
                    (item) => item.sessionId && item.sessionId !== activeTerminalSessionId,
                  ),
                )
              }
              terminalSessions={terminalSessions}
              activeTerminalSessionId={activeTerminalSessionId}
              onSelectTerminalSession={setActiveTerminalSessionId}
              onCreateTerminalSession={() => {
                const nextNum = terminalSessions.length + 1;
                const nextId = `term-${nextNum}`;
                setTerminalSessions((prev) => [...prev, { id: nextId, name: `bash-${nextNum}` }]);
                setActiveTerminalSessionId(nextId);
              }}
              diagnostics={diagnostics}
              onOpenFileAtLine={(file) => void openFileByPath(file, 'workspace')}
              outputLogs={outputLogs}
              debugResult={debugResult}
            />
          )}
        </section>
      </section>

      <footer className="file-explorer-footer">
        <span><AppIcon name="chrome.shield" size={13} /> Normal Agent and Ruflo Agent use the same existing server authorization boundary.</span>
        <span>GitHub writes remain disabled by design.</span>
      </footer>

      {dialog && (
        <div className="file-explorer-dialog-backdrop" role="presentation">
          <form
            className="file-explorer-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="file-dialog-title"
            onSubmit={submitDialog}
          >
            <div className={`file-dialog-icon ${dialog === 'delete' ? 'danger' : ''}`}>
              {dialog === 'delete' ? (
                <AppIcon name="chrome.trash" size={18} />
              ) : dialog === 'rename' ? (
                <AppIcon name="chrome.edit" size={18} />
              ) : dialog === 'copy' ? (
                <AppIcon name="chrome.copy" size={18} />
              ) : dialog === 'new-folder' ? (
                <AppIcon name="chrome.folderPlus" size={18} />
              ) : (
                <AppIcon name="chrome.filePlus" size={18} />
              )}
            </div>
            <span className="file-explorer-eyebrow">
              {dialog === 'delete' ? 'CONFIRM DELETION' : 'WORKSPACE ACTION'}
            </span>
            <h2 id="file-dialog-title">
              {dialog === 'delete'
                ? `Delete ${fileName(selectedPath)}?`
                : dialog === 'rename'
                  ? 'Rename workspace path'
                  : dialog === 'copy'
                    ? 'Duplicate workspace file'
                    : dialog === 'new-folder'
                      ? 'Create a new folder'
                      : 'Create a new file'}
            </h2>
            <p>
              {dialog === 'delete'
                ? 'This removes the selected local workspace path permanently. GitHub files cannot be deleted from this page.'
                : 'This action is sent through the existing authenticated workspace file API and remains subject to its safety checks.'}
            </p>
            {dialog !== 'delete' && (
              <label className="file-dialog-field">
                <span>
                  {dialog === 'rename'
                    ? 'New name'
                    : dialog === 'copy'
                      ? 'Duplicate file name'
                      : 'Name or relative path'}
                </span>
                <input
                  autoFocus
                  value={dialogValue}
                  onChange={(event) => setDialogValue(event.target.value)}
                  placeholder={dialog === 'new-folder' ? 'src' : 'notes.md'}
                  disabled={dialogBusy}
                  data-testid="input-file-explorer-dialog"
                />
              </label>
            )}
            <div className="file-dialog-actions">
              <button
                type="button"
                className="file-dialog-cancel"
                onClick={() => setDialog(null)}
                disabled={dialogBusy}
              >
                Cancel
              </button>
              <button
                type="submit"
                className={`file-dialog-confirm ${dialog === 'delete' ? 'danger' : ''}`}
                disabled={dialogBusy || (dialog !== 'delete' && !dialogValue.trim())}
              >
                {dialogBusy ? (
                  <AnimatedIcon name="states.running" state="running" mode="loop" size={14} />
                ) : dialog === 'delete' ? (
                  <AppIcon name="chrome.trash" size={14} />
                ) : (
                  <AppIcon name="chrome.checkCircle" size={14} />
                )}
                {dialogBusy ? 'Working…' : dialog === 'delete' ? 'Delete permanently' : 'Continue'}
              </button>
            </div>
          </form>
        </div>
      )}

      {showCommandPalette && (
        <div
          className="file-explorer-dialog-backdrop"
          role="presentation"
          onClick={() => setShowCommandPalette(false)}
        >
          <div
            className="pix-command-palette"
            role="dialog"
            aria-modal="true"
            aria-label="Pix Studio Command Palette"
            data-testid="pix-command-palette"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="pix-palette-head">
              <AppIcon name="chrome.command" size={15} />
              <input
                autoFocus
                value={paletteQuery}
                onChange={(e) => setPaletteQuery(e.target.value)}
                placeholder="Type a command or workspace file name…"
                aria-label="Command palette search"
                data-testid="input-pix-palette"
              />
              <button
                type="button"
                className="file-explorer-icon-button"
                onClick={() => setShowCommandPalette(false)}
                aria-label="Close command palette"
              >
                <AppIcon name="chrome.close" size={14} />
              </button>
            </div>
            <div className="pix-palette-list">
              <button
                type="button"
                className="pix-palette-item"
                onClick={() => {
                  setShowCommandPalette(false);
                  openDialog('new-file');
                }}
              >
                <AppIcon name="chrome.filePlus" size={14} />
                <span>Workspace: Create New File</span>
                <kbd>File</kbd>
              </button>
              <button
                type="button"
                className="pix-palette-item"
                onClick={() => {
                  setShowCommandPalette(false);
                  setShowBottomDock(true);
                  setBottomDockTab('terminal');
                }}
              >
                <AppIcon name="chrome.terminal" size={14} />
                <span>View: Open Integrated Workspace Terminal</span>
                <kbd>Terminal</kbd>
              </button>
              <button
                type="button"
                className="pix-palette-item"
                onClick={() => {
                  setShowCommandPalette(false);
                  setShowBottomDock(true);
                  setBottomDockTab('problems');
                }}
              >
                <AppIcon name="states.warning" size={14} />
                <span>Diagnostics: Inspect Workspace Problems</span>
                <kbd>Problems</kbd>
              </button>
              <button
                type="button"
                className="pix-palette-item"
                onClick={() => {
                  setShowCommandPalette(false);
                  setActiveView('git');
                }}
              >
                <AppIcon name="chrome.folderGit" size={14} />
                <span>Source Control: Open Workspace Git Panel</span>
                <kbd>Git</kbd>
              </button>
              <button
                type="button"
                className="pix-palette-item"
                onClick={() => {
                  setShowCommandPalette(false);
                  setActiveView('extensions');
                }}
              >
                <AppIcon name="chrome.package" size={14} />
                <span>Extensions: Manage Open VSX Registry</span>
                <kbd>Open VSX</kbd>
              </button>
              <button
                type="button"
                className="pix-palette-item"
                onClick={() => {
                  setShowCommandPalette(false);
                  setActiveView('runtime');
                }}
              >
                <AppIcon name="chrome.cpu" size={14} />
                <span>Runtime: Inspect code-server Fork & Session Bridge</span>
                <kbd>pix-studio</kbd>
              </button>
              {flatWorkspaceFiles
                .filter(
                  (f) =>
                    !paletteQuery.trim() ||
                    f.path.toLowerCase().includes(paletteQuery.trim().toLowerCase()),
                )
                .slice(0, 8)
                .map((f) => (
                  <button
                    key={f.path}
                    type="button"
                    className="pix-palette-item"
                    onClick={() => {
                      setShowCommandPalette(false);
                      void openFileByPath(f.path, 'workspace');
                    }}
                  >
                    <AppIcon name="chrome.fileCode" size={14} />
                    <span>Open File: {f.path}</span>
                    <kbd>{formatBytes(f.size)}</kbd>
                  </button>
                ))}
            </div>
          </div>
        </div>
      )}
    </main>
  );
}

function formatBytes(size: number) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size > 10 * 1024 ? 0 : 1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}