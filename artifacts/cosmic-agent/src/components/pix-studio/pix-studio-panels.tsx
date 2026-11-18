import { type FormEvent, useState } from 'react';
import { AnimatedIcon, AppIcon } from '../../icons';

export type ActivityView =
  | 'explorer'
  | 'search'
  | 'git'
  | 'debug'
  | 'extensions'
  | 'runtime';

export type BottomDockTab = 'terminal' | 'problems' | 'output' | 'debug-console';

export interface DiffLineItem {
  type: 'same' | 'add' | 'remove';
  lineNumberDisk?: number;
  lineNumberBuffer?: number;
  content: string;
}

export interface WorkspaceGitStatusData {
  initialized: boolean;
  branch: string | null;
  branches?: string[];
  files: Array<{
    path: string;
    indexStatus: string;
    workingTreeStatus: string;
    staged: boolean;
  }>;
  commits: Array<{
    hash: string;
    shortHash: string;
    author: string;
    date: string;
    message: string;
  }>;
  stashes?: Array<{
    index: string;
    message: string;
  }>;
  remotes?: Array<{
    name: string;
    url: string;
  }>;
  conflicts?: string[];
}

export interface WorkspaceDiagnostic {
  id: string;
  file: string;
  line: number;
  column: number;
  severity: 'error' | 'warning' | 'info';
  message: string;
  source: string;
}

export interface OpenVsxExtension {
  id: string;
  namespace: string;
  name: string;
  displayName: string;
  version: string;
  publisherVerified: boolean;
  trustLevel: 'verified' | 'community' | 'untrusted';
  category: string;
  description: string;
  openVsxUrl: string;
  downloadUrl?: string | null;
  installed: boolean;
  enabled: boolean;
  recommended?: boolean;
  installPath?: string | null;
}

export interface PixStudioRuntimeInfo {
  runtimeMode: 'hybrid-canonical-workbench' | 'code-server-sidecar';
  codeServerBinaryAvailable: boolean;
  codeServerBinaryPath: string | null;
  configuredSidecarUrl: string | null;
  canonicalWorkspaceRoot: string;
  workspacePathForProject: string;
  isPersistentDiskConfigured: boolean;
  forkManifest: {
    forkName: string;
    productName: string;
    upstreamProject: string;
    upstreamRepository: string;
    pinnedReleaseTag: string;
    pinnedReleaseCommit: string;
    upstreamMainHeadAtAudit: string;
    license: string;
    marketplace: {
      provider: string;
      serviceUrl: string;
      itemUrl: string;
      publisherTrustPolicy: string;
    };
  };
}

export interface TerminalHistoryEntry {
  id: string;
  sessionId?: string;
  command: string;
  cwd: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  timestamp: string;
}

export interface DebugSessionOutput {
  entryFile: string;
  breakpointsHit: Array<{
    line: number;
    code: string;
    localsPreview: Record<string, string>;
  }>;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  interactiveSession?: InteractiveDebugSessionState | null;
}

export interface InteractiveDebugSessionState {
  sessionId: string;
  userId: string;
  projectId: string;
  entryFile: string;
  status: 'starting' | 'paused' | 'running' | 'terminated' | 'error';
  pausedLine: number | null;
  pausedFile: string | null;
  breakpoints: number[];
  callStack: Array<{
    callFrameId: string;
    functionName: string;
    file: string;
    line: number;
    column: number;
  }>;
  locals: Record<string, string>;
  evaluations: Array<{
    expression: string;
    result: string;
    isError?: boolean;
  }>;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  errorMessage?: string;
  startedAt: string;
}

export function PixStudioDiffView({
  filePath,
  diskContent,
  bufferContent,
  onClose,
  onAcceptDisk,
  onKeepBuffer,
}: {
  filePath: string;
  diskContent: string;
  bufferContent: string;
  onClose: () => void;
  onAcceptDisk: () => void;
  onKeepBuffer: () => void;
}) {
  const diskLines = diskContent.split('\n');
  const bufferLines = bufferContent.split('\n');
  const maxLen = Math.max(diskLines.length, bufferLines.length);

  return (
    <div className="pix-diff-surface" data-testid="pix-studio-diff-view">
      <div className="pix-diff-header">
        <div className="pix-diff-title">
          <AppIcon name="chrome.diff" size={15} />
          <strong>Side-by-Side Comparison: {filePath}</strong>
          <span className="pix-badge">Disk / Agent vs Editor Buffer</span>
        </div>
        <div className="pix-diff-actions">
          <button
            type="button"
            className="file-action-button"
            onClick={onAcceptDisk}
            data-testid="button-diff-accept-disk"
          >
            Reload Disk Version
          </button>
          <button
            type="button"
            className="file-action-button"
            onClick={onKeepBuffer}
            data-testid="button-diff-keep-buffer"
          >
            Keep Editor Buffer
          </button>
          <button
            type="button"
            className="file-explorer-icon-button"
            onClick={onClose}
            aria-label="Close diff comparison"
          >
            <AppIcon name="chrome.close" size={14} />
          </button>
        </div>
      </div>
      <div className="pix-diff-grid">
        <div className="pix-diff-column">
          <div className="pix-diff-col-head">Canonical Workspace Disk (Agent / Server)</div>
          <pre className="pix-diff-code">
            {Array.from({ length: maxLen }).map((_, i) => {
              const dLine = diskLines[i];
              const bLine = bufferLines[i];
              const changed = dLine !== bLine;
              return (
                <div
                  key={`disk-${i}`}
                  className={`pix-diff-line ${changed ? 'diff-removed' : ''}`}
                >
                  <span className="pix-diff-ln">{i + 1}</span>
                  <span>{dLine ?? ''}</span>
                </div>
              );
            })}
          </pre>
        </div>
        <div className="pix-diff-column">
          <div className="pix-diff-col-head">Active Pix Studio Buffer (Working Copy)</div>
          <pre className="pix-diff-code">
            {Array.from({ length: maxLen }).map((_, i) => {
              const dLine = diskLines[i];
              const bLine = bufferLines[i];
              const changed = dLine !== bLine;
              return (
                <div
                  key={`buf-${i}`}
                  className={`pix-diff-line ${changed ? 'diff-added' : ''}`}
                >
                  <span className="pix-diff-ln">{i + 1}</span>
                  <span>{bLine ?? ''}</span>
                </div>
              );
            })}
          </pre>
        </div>
      </div>
    </div>
  );
}

export function PixStudioSidebarPanel({
  activeView,
  searchQuery,
  onSearchQueryChange,
  onRunWorkspaceSearch,
  onRunWorkspaceReplace,
  searchResults,
  searchBusy,
  onOpenSearchResult,
  gitStatus,
  gitBusy,
  onInitGit,
  onStageFile,
  onUnstageFile,
  onDiscardFile,
  onRecordGitSnapshot,
  onBranchGit,
  onStashGit,
  onRemoteGit,
  onRefreshGit,
  selectedFilePath,
  breakpoints,
  onToggleBreakpoint,
  onRunDebug,
  debugBusy,
  debugResult,
  interactiveSession,
  onStartInteractiveDebug,
  onStepInteractiveDebug,
  onEvalInteractiveDebug,
  onStopInteractiveDebug,
  extensions,
  extensionSearch,
  onExtensionSearchChange,
  onToggleExtension,
  extensionsBusy,
  runtimeInfo,
  codeServerState,
  codeServerBusy,
  onStartCodeServer,
  onRestartCodeServer,
  onStopCodeServer,
  onEmbedWorkbench,
  handoffToken,
  onGenerateHandoffToken,
}: {
  activeView: Exclude<ActivityView, 'explorer'>;
  searchQuery: string;
  onSearchQueryChange: (val: string) => void;
  onRunWorkspaceSearch: (e: FormEvent) => void;
  onRunWorkspaceReplace?: (replaceWith: string) => void;
  searchResults: Array<{ path: string; line: number; preview: string }>;
  searchBusy: boolean;
  onOpenSearchResult: (filePath: string, line?: number) => void;
  gitStatus: WorkspaceGitStatusData | null;
  gitBusy: boolean;
  onInitGit: () => void;
  onStageFile: (path: string) => void;
  onUnstageFile: (path: string) => void;
  onDiscardFile?: (path: string) => void;
  onRecordGitSnapshot: (message: string) => void;
  onBranchGit?: (branchName: string, action: 'create' | 'checkout' | 'delete') => void;
  onStashGit?: (action: 'push' | 'pop', message?: string) => void;
  onRemoteGit?: (name: string, url: string) => void;
  onRefreshGit: () => void;
  selectedFilePath: string;
  breakpoints: number[];
  onToggleBreakpoint: (line: number) => void;
  onRunDebug: () => void;
  debugBusy: boolean;
  debugResult: DebugSessionOutput | null;
  interactiveSession?: InteractiveDebugSessionState | null;
  onStartInteractiveDebug?: () => void;
  onStepInteractiveDebug?: (action: 'continue' | 'stepOver' | 'stepInto' | 'stepOut' | 'pause') => void;
  onEvalInteractiveDebug?: (expression: string) => void;
  onStopInteractiveDebug?: () => void;
  extensions: OpenVsxExtension[];
  extensionSearch: string;
  onExtensionSearchChange: (val: string) => void;
  onToggleExtension: (id: string, action: 'install' | 'uninstall' | 'enable' | 'disable') => void;
  extensionsBusy: boolean;
  runtimeInfo: PixStudioRuntimeInfo | null;
  codeServerState?: {
    status: 'starting' | 'running' | 'stopped' | 'unavailable';
    pid: number | null;
    port: number | null;
    workspacePath: string;
    startedAt: string | null;
    restartCount: number;
    workbenchPath: string;
    healthzStatus: string;
  } | null;
  codeServerBusy?: boolean;
  onStartCodeServer?: () => void;
  onRestartCodeServer?: () => void;
  onStopCodeServer?: () => void;
  onEmbedWorkbench?: () => void;
  handoffToken: string | null;
  onGenerateHandoffToken: () => void;
}) {
  const [snapshotMessage, setSnapshotMessage] = useState('');
  const [newBranchName, setNewBranchName] = useState('');
  const [remoteUrlInput, setRemoteUrlInput] = useState('');
  const [workspaceReplaceValue, setWorkspaceReplaceValue] = useState('');
  const [bpInput, setBpInput] = useState('1');
  const [evalInput, setEvalInput] = useState('');

  if (activeView === 'search') {
    return (
      <div className="pix-side-panel" data-testid="pix-panel-search">
        <div className="pix-side-panel-head">
          <span className="file-explorer-eyebrow">WORKSPACE SEARCH & REPLACE</span>
          <strong>Search across files</strong>
        </div>
        <form onSubmit={onRunWorkspaceSearch} className="pix-side-form">
          <label className="file-explorer-search">
            <AppIcon name="chrome.search" size={14} />
            <input
              value={searchQuery}
              onChange={(e) => onSearchQueryChange(e.target.value)}
              placeholder="Search text in workspace…"
              aria-label="Workspace full text search"
              data-testid="input-pix-workspace-search"
            />
          </label>
          <button
            type="submit"
            className="pix-primary-btn"
            disabled={searchBusy || !searchQuery.trim()}
            data-testid="button-pix-workspace-search"
          >
            {searchBusy ? <AnimatedIcon name="states.running" state="running" mode="loop" size={14} /> : <AppIcon name="chrome.search" size={14} />}
            Search Workspace
          </button>
          {onRunWorkspaceReplace && (
            <div className="pix-btn-row">
              <input
                className="pix-text-input"
                value={workspaceReplaceValue}
                onChange={(e) => setWorkspaceReplaceValue(e.target.value)}
                placeholder="Replace across workspace with…"
                aria-label="Workspace replace text"
                data-testid="input-pix-workspace-replace"
              />
              <button
                type="button"
                className="file-action-button"
                disabled={searchBusy || !searchQuery.trim()}
                onClick={() => onRunWorkspaceReplace(workspaceReplaceValue)}
                data-testid="button-pix-workspace-replace"
              >
                Replace All
              </button>
            </div>
          )}
        </form>
        <div className="pix-side-list">
          {searchResults.length === 0 ? (
            <div className="pix-side-empty">
              Enter a query to search all files in the canonical project workspace.
            </div>
          ) : (
            searchResults.map((hit, idx) => (
              <button
                key={`${hit.path}:${hit.line}:${idx}`}
                type="button"
                className="pix-search-hit"
                onClick={() => onOpenSearchResult(hit.path, hit.line)}
              >
                <div className="pix-search-hit-head">
                  <AppIcon name="chrome.fileCode" size={13} />
                  <strong>{hit.path}</strong>
                  <small>:{hit.line}</small>
                </div>
                <code>{hit.preview}</code>
              </button>
            ))
          )}
        </div>
      </div>
    );
  }

  if (activeView === 'git') {
    const branches = gitStatus?.branches && gitStatus.branches.length > 0
      ? gitStatus.branches
      : [gitStatus?.branch || 'main'];
    return (
      <div className="pix-side-panel" data-testid="pix-panel-git">
        <div className="pix-side-panel-head">
          <div>
            <span className="file-explorer-eyebrow">SOURCE CONTROL</span>
            <strong>Workspace Git</strong>
          </div>
          <button
            type="button"
            className="file-explorer-icon-button"
            onClick={onRefreshGit}
            disabled={gitBusy}
            aria-label="Refresh source control"
          >
            {gitBusy ? <AnimatedIcon name="states.running" state="running" mode="loop" size={14} /> : <AppIcon name="chrome.refresh" size={14} />}
          </button>
        </div>

        {!gitStatus?.initialized ? (
          <div className="pix-side-card">
            <AppIcon name="chrome.folderGit" size={20} />
            <strong>Git not initialized</strong>
            <p>Initialize an isolated Git repository inside this project workspace.</p>
            <button
              type="button"
              className="pix-primary-btn"
              onClick={onInitGit}
              disabled={gitBusy}
              data-testid="button-pix-git-init"
            >
              Initialize Workspace Git
            </button>
          </div>
        ) : (
          <>
            <div className="pix-git-branch-bar">
              <AppIcon name="chrome.branch" size={14} />
              <span>Branch:</span>
              {onBranchGit ? (
                <select
                  className="pix-text-input"
                  value={gitStatus.branch || 'main'}
                  onChange={(e) => onBranchGit(e.target.value, 'checkout')}
                  disabled={gitBusy}
                  aria-label="Active Git branch"
                  data-testid="select-pix-git-branch"
                >
                  {branches.map((b) => (
                    <option key={b} value={b}>
                      {b}
                    </option>
                  ))}
                </select>
              ) : (
                <strong>{gitStatus.branch || 'main'}</strong>
              )}
              <small>{gitStatus.files.length} changed</small>
            </div>

            {onBranchGit && (
              <div className="pix-btn-row">
                <input
                  className="pix-text-input"
                  value={newBranchName}
                  onChange={(e) => setNewBranchName(e.target.value)}
                  placeholder="New branch name…"
                  aria-label="New Git branch name"
                  data-testid="input-pix-git-new-branch"
                />
                <button
                  type="button"
                  className="pix-mini-btn"
                  disabled={gitBusy || !newBranchName.trim()}
                  onClick={() => {
                    onBranchGit(newBranchName.trim(), 'create');
                    setNewBranchName('');
                  }}
                  data-testid="button-pix-git-create-branch"
                >
                  <AppIcon name="chrome.plus" size={12} /> Branch
                </button>
              </div>
            )}

            <div className="pix-side-form">
              <input
                className="pix-text-input"
                value={snapshotMessage}
                onChange={(e) => setSnapshotMessage(e.target.value)}
                placeholder="Snapshot summary message…"
                aria-label="Git snapshot message"
                data-testid="input-pix-git-message"
              />
              <div className="pix-btn-row">
                <button
                  type="button"
                  className="file-action-button"
                  onClick={() => onStageFile('*')}
                  disabled={gitBusy || gitStatus.files.length === 0}
                  data-testid="button-pix-git-stage-all"
                >
                  <AppIcon name="chrome.plus" size={13} /> Stage All
                </button>
                <button
                  type="button"
                  className="pix-primary-btn"
                  disabled={gitBusy || !snapshotMessage.trim()}
                  onClick={() => {
                    onRecordGitSnapshot(snapshotMessage);
                    setSnapshotMessage('');
                  }}
                  data-testid="button-pix-git-record"
                >
                  <AppIcon name="chrome.checkCircle" size={13} /> Save Revision
                </button>
              </div>
              {onStashGit && (
                <div className="pix-btn-row">
                  <button
                    type="button"
                    className="pix-mini-btn"
                    disabled={gitBusy || gitStatus.files.length === 0}
                    onClick={() => onStashGit('push', snapshotMessage || undefined)}
                    data-testid="button-pix-git-stash-push"
                  >
                    <AppIcon name="tools.checkpoint" size={12} /> Stash Changes
                  </button>
                  <button
                    type="button"
                    className="pix-mini-btn"
                    disabled={gitBusy || !gitStatus.stashes?.length}
                    onClick={() => onStashGit('pop')}
                    data-testid="button-pix-git-stash-pop"
                  >
                    <AppIcon name="chrome.rotateCcw" size={12} /> Pop Stash ({gitStatus.stashes?.length ?? 0})
                  </button>
                </div>
              )}
            </div>

            <div className="pix-side-list">
              {gitStatus.conflicts && gitStatus.conflicts.length > 0 && (
                <>
                  <div className="file-tree-section-label">
                    <span>MERGE CONFLICTS</span>
                    <small>{gitStatus.conflicts.length}</small>
                  </div>
                  {gitStatus.conflicts.map((cPath) => (
                    <div key={cPath} className="pix-git-file-row" data-testid={`pix-git-conflict-${cPath}`}>
                      <button
                        type="button"
                        className="pix-git-file-name"
                        onClick={() => onOpenSearchResult(cPath)}
                      >
                        <span className="pix-git-badge modified">CONFLICT</span>
                        <span>{cPath}</span>
                      </button>
                    </div>
                  ))}
                </>
              )}

              <div className="file-tree-section-label">
                <span>WORKING CHANGES</span>
                <small>{gitStatus.files.length}</small>
              </div>
              {gitStatus.files.length === 0 ? (
                <div className="pix-side-empty">Working tree is clean.</div>
              ) : (
                gitStatus.files.map((f) => (
                  <div key={f.path} className="pix-git-file-row">
                    <button
                      type="button"
                      className="pix-git-file-name"
                      onClick={() => onOpenSearchResult(f.path)}
                    >
                      <span className={`pix-git-badge ${f.staged ? 'staged' : 'modified'}`}>
                        {f.staged ? f.indexStatus : f.workingTreeStatus}
                      </span>
                      <span>{f.path}</span>
                    </button>
                    <div className="pix-btn-row">
                      {f.staged ? (
                        <button
                          type="button"
                          className="pix-mini-btn"
                          onClick={() => onUnstageFile(f.path)}
                        >
                          Unstage
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="pix-mini-btn"
                          onClick={() => onStageFile(f.path)}
                        >
                          Stage
                        </button>
                      )}
                      {onDiscardFile && !f.staged && (
                        <button
                          type="button"
                          className="pix-mini-btn danger"
                          onClick={() => onDiscardFile(f.path)}
                          data-testid={`button-pix-git-discard-${f.path}`}
                          title="Discard changes"
                        >
                          Discard
                        </button>
                      )}
                    </div>
                  </div>
                ))
              )}

              {onRemoteGit && (
                <div className="pix-side-card">
                  <div className="file-tree-section-label">
                    <span>REMOTES</span>
                    <small>{gitStatus.remotes?.length ?? 0}</small>
                  </div>
                  {gitStatus.remotes?.map((r) => (
                    <div key={r.name} className="pix-runtime-row">
                      <strong>{r.name}</strong>
                      <code className="pix-path-code">{r.url}</code>
                    </div>
                  ))}
                  <div className="pix-btn-row">
                    <input
                      className="pix-text-input"
                      value={remoteUrlInput}
                      onChange={(e) => setRemoteUrlInput(e.target.value)}
                      placeholder="https://github.com/org/repo.git"
                      aria-label="Git remote origin URL"
                      data-testid="input-pix-git-remote-url"
                    />
                    <button
                      type="button"
                      className="pix-mini-btn"
                      disabled={gitBusy || !remoteUrlInput.trim()}
                      onClick={() => {
                        onRemoteGit('origin', remoteUrlInput.trim());
                        setRemoteUrlInput('');
                      }}
                      data-testid="button-pix-git-remote-save"
                    >
                      <AppIcon name="chrome.globe" size={11} /> Set Origin
                    </button>
                  </div>
                </div>
              )}

              {gitStatus.commits.length > 0 && (
                <>
                  <div className="file-tree-section-label">
                    <span>RECENT REVISIONS</span>
                    <small>{gitStatus.commits.length}</small>
                  </div>
                  {gitStatus.commits.slice(0, 6).map((c) => (
                    <div key={c.hash} className="pix-git-commit-row">
                      <div className="pix-git-commit-top">
                        <code>{c.shortHash}</code>
                        <small>{c.author}</small>
                      </div>
                      <span>{c.message}</span>
                    </div>
                  ))}
                </>
              )}
            </div>
          </>
        )}
      </div>
    );
  }

  if (activeView === 'debug') {
    const activeInteractive = interactiveSession ?? debugResult?.interactiveSession ?? null;
    return (
      <div className="pix-side-panel" data-testid="pix-panel-debug">
        <div className="pix-side-panel-head">
          <span className="file-explorer-eyebrow">RUN AND DEBUG</span>
          <strong>Inspector & Runner</strong>
        </div>
        <div className="pix-side-card">
          <div className="pix-debug-target">
            <span>Target File:</span>
            <strong>{selectedFilePath || 'Select a file in Explorer'}</strong>
          </div>
          <div className="pix-btn-row">
            <input
              type="number"
              min={1}
              value={bpInput}
              onChange={(e) => setBpInput(e.target.value)}
              className="pix-text-input"
              aria-label="Breakpoint line number"
            />
            <button
              type="button"
              className="file-action-button"
              onClick={() => {
                const ln = Number(bpInput);
                if (ln >= 1) onToggleBreakpoint(ln);
              }}
            >
              Toggle Line BP
            </button>
          </div>
          {breakpoints.length > 0 && (
            <div className="pix-bp-chips">
              {breakpoints.map((ln) => (
                <button
                  key={ln}
                  type="button"
                  className="pix-bp-chip"
                  onClick={() => onToggleBreakpoint(ln)}
                >
                  Line {ln} <AppIcon name="chrome.close" size={11} />
                </button>
              ))}
            </div>
          )}
          <div className="pix-btn-row">
            <button
              type="button"
              className="pix-primary-btn"
              disabled={debugBusy || !selectedFilePath}
              onClick={onRunDebug}
              data-testid="button-pix-run-debug"
            >
              {debugBusy ? <AnimatedIcon name="states.running" state="running" mode="loop" size={14} /> : <AppIcon name="chrome.play" size={14} />}
              Run & Inspect File
            </button>
            {onStartInteractiveDebug && (
              <button
                type="button"
                className="file-action-button"
                disabled={debugBusy || !selectedFilePath}
                onClick={onStartInteractiveDebug}
                data-testid="button-pix-debug-interactive-start"
              >
                <AppIcon name="chrome.bug" size={13} /> Interactive Debug
              </button>
            )}
          </div>
        </div>

        {activeInteractive && (
          <div className="pix-side-card" data-testid="pix-interactive-debug-card">
            <div className="pix-runtime-row">
              <span>Debugger Status:</span>
              <strong data-testid="pix-debug-session-status">
                {activeInteractive.status}
                {activeInteractive.pausedLine ? ` (Line ${activeInteractive.pausedLine})` : ''}
              </strong>
            </div>
            {onStepInteractiveDebug && activeInteractive.status === 'paused' && (
              <div className="pix-btn-row">
                <button
                  type="button"
                  className="pix-mini-btn primary"
                  disabled={debugBusy}
                  onClick={() => onStepInteractiveDebug('continue')}
                  data-testid="button-pix-debug-continue"
                  title="Continue (F5)"
                >
                  <AppIcon name="chrome.play" size={12} /> Continue
                </button>
                <button
                  type="button"
                  className="pix-mini-btn"
                  disabled={debugBusy}
                  onClick={() => onStepInteractiveDebug('stepOver')}
                  data-testid="button-pix-debug-step-over"
                  title="Step Over (F10)"
                >
                  <AppIcon name="chrome.skipForward" size={12} /> Step Over
                </button>
                <button
                  type="button"
                  className="pix-mini-btn"
                  disabled={debugBusy}
                  onClick={() => onStepInteractiveDebug('stepInto')}
                  data-testid="button-pix-debug-step-into"
                  title="Step Into (F11)"
                >
                  <AppIcon name="chrome.stepForward" size={12} /> Step In
                </button>
                <button
                  type="button"
                  className="pix-mini-btn"
                  disabled={debugBusy}
                  onClick={() => onStepInteractiveDebug('stepOut')}
                  data-testid="button-pix-debug-step-out"
                  title="Step Out (Shift+F11)"
                >
                  <AppIcon name="chrome.stepBack" size={12} /> Step Out
                </button>
              </div>
            )}
            {onStopInteractiveDebug && activeInteractive.status !== 'terminated' && (
              <button
                type="button"
                className="pix-mini-btn danger"
                disabled={debugBusy}
                onClick={onStopInteractiveDebug}
                data-testid="button-pix-debug-stop"
              >
                <AppIcon name="chrome.stop" size={11} /> Stop Session
              </button>
            )}

            {activeInteractive.callStack.length > 0 && (
              <div data-testid="pix-debug-callstack">
                <div className="file-tree-section-label">
                  <span>CALL STACK</span>
                  <small>{activeInteractive.callStack.length}</small>
                </div>
                {activeInteractive.callStack.map((frame) => (
                  <div key={frame.callFrameId} className="pix-debug-hit">
                    <strong>{frame.functionName}</strong>
                    <code>
                      {frame.file}:{frame.line}:{frame.column}
                    </code>
                  </div>
                ))}
              </div>
            )}

            {Object.keys(activeInteractive.locals).length > 0 && (
              <div data-testid="pix-debug-locals">
                <div className="file-tree-section-label">
                  <span>SCOPE LOCALS</span>
                  <small>{Object.keys(activeInteractive.locals).length}</small>
                </div>
                {Object.entries(activeInteractive.locals).map(([k, v]) => (
                  <div key={k} className="pix-runtime-row">
                    <code>{k}</code>
                    <strong>{v}</strong>
                  </div>
                ))}
              </div>
            )}

            {onEvalInteractiveDebug && activeInteractive.status === 'paused' && (
              <div className="pix-btn-row">
                <input
                  className="pix-text-input"
                  value={evalInput}
                  onChange={(e) => setEvalInput(e.target.value)}
                  placeholder="Evaluate expression on frame…"
                  aria-label="Debug watch expression"
                  data-testid="input-pix-debug-eval"
                />
                <button
                  type="button"
                  className="pix-mini-btn primary"
                  disabled={debugBusy || !evalInput.trim()}
                  onClick={() => {
                    onEvalInteractiveDebug(evalInput.trim());
                    setEvalInput('');
                  }}
                  data-testid="button-pix-debug-eval"
                >
                  Eval
                </button>
              </div>
            )}

            {activeInteractive.evaluations.length > 0 && (
              <div data-testid="pix-debug-evaluations">
                {activeInteractive.evaluations.map((ev, i) => (
                  <div key={`${ev.expression}-${i}`} className="pix-debug-hit">
                    <strong>{ev.expression}</strong>
                    <code>{ev.result}</code>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {debugResult && (
          <div className="pix-side-list">
            <div className="file-tree-section-label">
              <span>BREAKPOINT LOCALS</span>
              <small>{debugResult.breakpointsHit.length}</small>
            </div>
            {debugResult.breakpointsHit.map((bp) => (
              <div key={bp.line} className="pix-debug-hit">
                <strong>Line {bp.line}</strong>
                <code>{bp.code}</code>
                {bp.localsPreview && Object.keys(bp.localsPreview).length > 0 && (
                  <div className="pix-debug-locals-preview">
                    {Object.entries(bp.localsPreview).map(([k, v]) => (
                      <small key={k}>
                        {k}: {v}{' '}
                      </small>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }

  if (activeView === 'extensions') {
    return (
      <div className="pix-side-panel" data-testid="pix-panel-extensions">
        <div className="pix-side-panel-head">
          <div>
            <span className="file-explorer-eyebrow">OPEN VSX REGISTRY</span>
            <strong>Extensions</strong>
          </div>
          <span className="pix-badge">Open VSX</span>
        </div>
        <label className="file-explorer-search">
          <AppIcon name="chrome.search" size={14} />
          <input
            value={extensionSearch}
            onChange={(e) => onExtensionSearchChange(e.target.value)}
            placeholder="Search live Open VSX registry…"
            aria-label="Filter Open VSX extensions"
          />
        </label>
        <div className="pix-side-callout">
          <AppIcon name="chrome.shield" size={13} />
          <span>
            Live Open VSX Registry (open-vsx.org). VSIX packages install directly into workspace
            extensionsDir.
          </span>
        </div>
        <div className="pix-side-list">
          {extensions.map((ext) => (
            <div key={ext.id} className="pix-ext-card" data-testid={`pix-extension-${ext.id}`}>
              <div className="pix-ext-head">
                <div>
                  <strong>{ext.displayName}</strong>
                  <small>
                    {ext.id} • v{ext.version}
                  </small>
                </div>
                <span className={`pix-trust-badge ${ext.trustLevel}`}>
                  {ext.publisherVerified ? 'Verified' : 'Community'}
                </span>
              </div>
              <p>{ext.description}</p>
              <div className="pix-ext-foot">
                <a
                  href={ext.openVsxUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="pix-ext-link"
                >
                  Open VSX <AppIcon name="chrome.external" size={11} />
                </a>
                <div className="pix-btn-row">
                  {ext.installed ? (
                    <>
                      <button
                        type="button"
                        className="pix-mini-btn"
                        disabled={extensionsBusy}
                        onClick={() =>
                          onToggleExtension(ext.id, ext.enabled ? 'disable' : 'enable')
                        }
                        data-testid={`button-toggle-enable-${ext.id}`}
                      >
                        {ext.enabled ? 'Disable' : 'Enable'}
                      </button>
                      <button
                        type="button"
                        className="pix-mini-btn danger"
                        disabled={extensionsBusy}
                        onClick={() => onToggleExtension(ext.id, 'uninstall')}
                        data-testid={`button-uninstall-${ext.id}`}
                      >
                        Remove
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="pix-mini-btn primary"
                      disabled={extensionsBusy}
                      onClick={() => onToggleExtension(ext.id, 'install')}
                      data-testid={`button-install-${ext.id}`}
                    >
                      Install VSIX
                    </button>
                  )}
                </div>
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="pix-side-panel" data-testid="pix-panel-runtime">
      <div className="pix-side-panel-head">
        <span className="file-explorer-eyebrow">CODE-SERVER FORK BRIDGE</span>
        <strong>Pix Studio Runtime</strong>
      </div>
      {runtimeInfo ? (
        <div className="pix-side-list">
          <div className="pix-runtime-card">
            <div className="pix-runtime-row">
              <span>Fork Base:</span>
              <strong>{runtimeInfo.forkManifest.upstreamProject}</strong>
            </div>
            <div className="pix-runtime-row">
              <span>Pinned Release:</span>
              <code>{runtimeInfo.forkManifest.pinnedReleaseTag}</code>
            </div>
            <div className="pix-runtime-row">
              <span>Pinned Revision:</span>
              <code>{runtimeInfo.forkManifest.pinnedReleaseCommit.slice(0, 12)}</code>
            </div>
            <div className="pix-runtime-row">
              <span>License:</span>
              <strong>{runtimeInfo.forkManifest.license}</strong>
            </div>
            <div className="pix-runtime-row">
              <span>Runtime Mode:</span>
              <strong>{runtimeInfo.runtimeMode}</strong>
            </div>
            <div className="pix-runtime-row">
              <span>code-server Binary:</span>
              <strong>
                {runtimeInfo.codeServerBinaryAvailable
                  ? runtimeInfo.codeServerBinaryPath
                  : 'Hybrid Embedded Workbench (Single-Container)'}
              </strong>
            </div>
            <div className="pix-runtime-row">
              <span>Shared Agent Path:</span>
              <code className="pix-path-code">{runtimeInfo.workspacePathForProject}</code>
            </div>
            {codeServerState && (
              <>
                <div className="pix-runtime-row">
                  <span>Process Status:</span>
                  <strong data-testid="pix-codeserver-status">{codeServerState.status}</strong>
                </div>
                {codeServerState.pid && (
                  <div className="pix-runtime-row">
                    <span>PID / Port:</span>
                    <code>
                      {codeServerState.pid} / 127.0.0.1:{codeServerState.port}
                    </code>
                  </div>
                )}
              </>
            )}
          </div>

          <div className="pix-side-card">
            <strong>Dedicated VS Code Workbench (code-server v4.99.0)</strong>
            <p>
              Launch or manage the isolated per-user, per-project code-server process bound to this
              canonical workspace.
            </p>
            <div className="pix-btn-row">
              <button
                type="button"
                className="pix-primary-btn"
                disabled={codeServerBusy}
                onClick={onStartCodeServer}
                data-testid="button-pix-start-codeserver"
              >
                {codeServerBusy ? <AnimatedIcon name="states.running" state="running" mode="loop" size={13} /> : <AppIcon name="chrome.play" size={13} />}
                {codeServerState?.status === 'running'
                  ? 'Open VS Code Workbench'
                  : 'Start VS Code Workbench'}
              </button>
              {codeServerState?.status === 'running' && (
                <>
                  <button
                    type="button"
                    className="pix-mini-btn"
                    disabled={codeServerBusy}
                    onClick={onRestartCodeServer}
                    data-testid="button-pix-restart-codeserver"
                  >
                    <AppIcon name="chrome.refresh" size={12} /> Restart
                  </button>
                  <button
                    type="button"
                    className="pix-mini-btn danger"
                    disabled={codeServerBusy}
                    onClick={onStopCodeServer}
                    data-testid="button-pix-stop-codeserver"
                  >
                    <AppIcon name="chrome.close" size={12} /> Stop
                  </button>
                  {onEmbedWorkbench && (
                    <button
                      type="button"
                      className="pix-mini-btn primary"
                      onClick={onEmbedWorkbench}
                      data-testid="button-pix-embed-workbench"
                    >
                      Embed Workbench
                    </button>
                  )}
                </>
              )}
            </div>
          </div>

          <div className="pix-side-card">
            <strong>Authenticated Session Handoff</strong>
            <p>
              Mint a short-lived HMAC-SHA256 token scoped strictly to this user and project
              workspace for code-server proxy authentication.
            </p>
            <button
              type="button"
              className="pix-primary-btn"
              onClick={onGenerateHandoffToken}
              data-testid="button-pix-mint-handoff"
            >
              <AppIcon name="chrome.shield" size={14} /> Mint Session Handoff Token
            </button>
            {handoffToken && (
              <code className="pix-token-preview" data-testid="pix-handoff-token">
                {handoffToken}
              </code>
            )}
          </div>
        </div>
      ) : (
        <div className="pix-side-empty">Loading runtime topology…</div>
      )}
    </div>
  );
}

export function PixStudioBottomDock({
  activeTab,
  onSelectTab,
  onClose,
  terminalCommand,
  onTerminalCommandChange,
  onExecuteTerminal,
  terminalBusy,
  terminalHistory,
  onClearTerminal,
  terminalSessions,
  activeTerminalSessionId,
  onSelectTerminalSession,
  onCreateTerminalSession,
  diagnostics,
  onOpenFileAtLine,
  outputLogs,
  debugResult,
}: {
  activeTab: BottomDockTab;
  onSelectTab: (tab: BottomDockTab) => void;
  onClose: () => void;
  terminalCommand: string;
  onTerminalCommandChange: (val: string) => void;
  onExecuteTerminal: (cmd?: string) => void;
  terminalBusy: boolean;
  terminalHistory: TerminalHistoryEntry[];
  onClearTerminal: () => void;
  terminalSessions?: Array<{ id: string; name: string }>;
  activeTerminalSessionId?: string;
  onSelectTerminalSession?: (id: string) => void;
  onCreateTerminalSession?: () => void;
  diagnostics: WorkspaceDiagnostic[];
  onOpenFileAtLine: (file: string, line: number) => void;
  outputLogs: string[];
  debugResult: DebugSessionOutput | null;
}) {
  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    onExecuteTerminal();
  };

  return (
    <section
      className="pix-bottom-dock"
      aria-label="Pix Studio Integrated Panel"
      data-testid="pix-bottom-dock"
    >
      <div className="pix-bottom-dock-bar">
        <div className="pix-bottom-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'terminal'}
            className={`pix-bottom-tab ${activeTab === 'terminal' ? 'active' : ''}`}
            onClick={() => onSelectTab('terminal')}
            data-testid="tab-pix-terminal"
          >
            <AppIcon name="chrome.terminal" size={13} /> Terminal
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'problems'}
            className={`pix-bottom-tab ${activeTab === 'problems' ? 'active' : ''}`}
            onClick={() => onSelectTab('problems')}
            data-testid="tab-pix-problems"
          >
            <AppIcon name="states.warning" size={13} /> Problems
            <span className="pix-count-chip">{diagnostics.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'output'}
            className={`pix-bottom-tab ${activeTab === 'output' ? 'active' : ''}`}
            onClick={() => onSelectTab('output')}
            data-testid="tab-pix-output"
          >
            <AppIcon name="chrome.layers" size={13} /> Output
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'debug-console'}
            className={`pix-bottom-tab ${activeTab === 'debug-console' ? 'active' : ''}`}
            onClick={() => onSelectTab('debug-console')}
            data-testid="tab-pix-debug-console"
          >
            <AppIcon name="chrome.bug" size={13} /> Debug Console
          </button>
        </div>

        <div className="pix-bottom-actions">
          {activeTab === 'terminal' && (
            <>
              {terminalSessions && terminalSessions.length > 0 && onSelectTerminalSession && (
                <div className="pix-btn-row" data-testid="pix-terminal-sessions">
                  {terminalSessions.map((sess) => (
                    <button
                      key={sess.id}
                      type="button"
                      className={`pix-mini-btn ${
                        activeTerminalSessionId === sess.id ? 'primary' : ''
                      }`}
                      onClick={() => onSelectTerminalSession(sess.id)}
                      data-testid={`button-pix-term-session-${sess.id}`}
                    >
                      {sess.name}
                    </button>
                  ))}
                  {onCreateTerminalSession && (
                    <button
                      type="button"
                      className="pix-mini-btn"
                      onClick={onCreateTerminalSession}
                      data-testid="button-pix-term-new-session"
                      aria-label="New terminal session"
                    >
                      <AppIcon name="chrome.plus" size={12} />
                    </button>
                  )}
                </div>
              )}
              <button
                type="button"
                className="pix-mini-btn"
                onClick={() => onExecuteTerminal('pwd')}
                disabled={terminalBusy}
              >
                pwd
              </button>
              <button
                type="button"
                className="pix-mini-btn"
                onClick={() => onExecuteTerminal('ls -la')}
                disabled={terminalBusy}
              >
                ls -la
              </button>
              <button
                type="button"
                className="pix-mini-btn"
                onClick={() => onExecuteTerminal('node --version')}
                disabled={terminalBusy}
              >
                node -v
              </button>
              <button
                type="button"
                className="pix-mini-btn"
                onClick={onClearTerminal}
                aria-label="Clear terminal output"
              >
                <AppIcon name="chrome.trash" size={12} /> Clear
              </button>
            </>
          )}
          <button
            type="button"
            className="file-explorer-icon-button"
            onClick={onClose}
            aria-label="Hide integrated panel"
          >
            <AppIcon name="chrome.close" size={14} />
          </button>
        </div>
      </div>

      <div className="pix-bottom-body">
        {activeTab === 'terminal' && (
          <div className="pix-terminal-surface">
            <div className="pix-terminal-log" data-testid="pix-terminal-output">
              {terminalHistory.length === 0 ? (
                <div className="pix-terminal-welcome">
                  Pix Studio OS-Sandboxed Workspace Terminal — confined to canonical project
                  directory.
                </div>
              ) : (
                terminalHistory.map((item) => (
                  <div key={item.id} className="pix-terminal-entry">
                    <div className="pix-terminal-cmd-line">
                      <span className="pix-prompt">$</span>
                      <strong>{item.command}</strong>
                      <span className={`pix-exit-badge ${item.exitCode === 0 ? 'ok' : 'err'}`}>
                        exit {item.exitCode} ({item.durationMs}ms)
                      </span>
                    </div>
                    {item.stdout && <pre className="pix-stdout">{item.stdout}</pre>}
                    {item.stderr && <pre className="pix-stderr">{item.stderr}</pre>}
                  </div>
                ))
              )}
            </div>
            <form onSubmit={handleSubmit} className="pix-terminal-input-bar">
              <span className="pix-prompt">$</span>
              <input
                value={terminalCommand}
                onChange={(e) => onTerminalCommandChange(e.target.value)}
                placeholder="Run workspace command (e.g. ls -la, pwd, node script.js, git status)…"
                disabled={terminalBusy}
                aria-label="Workspace terminal command input"
                data-testid="input-pix-terminal-command"
              />
              <button
                type="submit"
                className="pix-primary-btn"
                disabled={terminalBusy || !terminalCommand.trim()}
                data-testid="button-pix-terminal-run"
              >
                {terminalBusy ? <AnimatedIcon name="states.running" state="running" mode="loop" size={13} /> : 'Run'}
              </button>
            </form>
          </div>
        )}

        {activeTab === 'problems' && (
          <div className="pix-problems-list" data-testid="pix-problems-list">
            {diagnostics.length === 0 ? (
              <div className="pix-side-empty">No syntax or workspace diagnostics detected.</div>
            ) : (
              diagnostics.map((d) => (
                <button
                  key={d.id}
                  type="button"
                  className="pix-problem-row"
                  onClick={() => onOpenFileAtLine(d.file, d.line)}
                >
                  <span className={`pix-sev-badge ${d.severity}`}>{d.severity}</span>
                  <strong>
                    {d.file}:{d.line}:{d.column}
                  </strong>
                  <span>{d.message}</span>
                  <small>[{d.source}]</small>
                </button>
              ))
            )}
          </div>
        )}

        {activeTab === 'output' && (
          <div className="pix-output-list" data-testid="pix-output-log">
            {outputLogs.map((line, i) => (
              <div key={i} className="pix-output-line">
                {line}
              </div>
            ))}
          </div>
        )}

        {activeTab === 'debug-console' && (
          <div className="pix-output-list" data-testid="pix-debug-console">
            {!debugResult ? (
              <div className="pix-side-empty">
                Start a session from Run & Debug to inspect stdout, stderr, and line breakpoints.
              </div>
            ) : (
              <>
                <div className="pix-output-line">
                  <strong>Target:</strong> {debugResult.entryFile} (exit {debugResult.exitCode},{' '}
                  {debugResult.durationMs}ms)
                </div>
                {debugResult.stdout && <pre className="pix-stdout">{debugResult.stdout}</pre>}
                {debugResult.stderr && <pre className="pix-stderr">{debugResult.stderr}</pre>}
              </>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
