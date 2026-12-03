import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { redactIndependentAgentText } from "../independent-agent/security";
import { redactSecrets, redactSecretsInObject } from "../lib/redact-secrets";
import {
  checkProcessHealth,
  classifyCommandSafety,
  commandMatchesDenyList,
  DEFAULT_COMMAND_TIMEOUT_MS,
  discoverAll107Commands,
  getRunningProcessForProject,
  isShellTerminalMode,
  MAX_PROCESSES_PER_PROJECT,
  planMissingDependencyInstall,
  readCommandOutput,
  readProcessLogs,
  runCommand,
  startProcessWithPort,
  stopProcess,
  verifyInstalledCommand,
} from "./eren-terminal";
import { getErenPreviewProjectInfo } from "./eren-preview";
import { executeDownloadFile } from "./eren-web";
import { defaultErenUniversalClient } from "./eren-universal-client";
import { validateWorkspaceTestSuite } from "./test-quality-validator";
import { discoverCapabilitiesForUser } from "./capabilities";
import { planIntentToWorkflow } from "./intent";
import { executeMcpToolForUser } from "./mcp";
import {
  executeSummonTitan,
  extractTargetPathsForLock,
  getTitanFileLockConflict,
  TITAN_EXECUTION_MODES,
  TITAN_MUTATING_FILE_TOOLS,
  TITAN_NAMES,
  TITAN_PRIORITIES,
} from "./eren-titans";
import {
  canReadWorkspace,
  canWriteWorkspace,
  recordGovernanceAudit,
  resolveWorkspaceAccess,
} from "../ruflo/phase13-governance";
import {
  assertWorkspacePath,
  ensureWorkspace,
  listWorkspace,
  readWorkspaceFile,
  removeWorkspacePath,
  renameWorkspacePath,
  safeWorkspaceRelative,
  searchWorkspace,
  workspacePath,
  writeWorkspaceFile,
} from "../workspace/local-workspace";
import {
  EREN_BROWSER_DEFAULT_TIMEOUT_MS,
  EREN_DEFAULT_JPEG_QUALITY,
  EREN_VIEWPORT_PRESETS,
  resolveViewportSpec,
  runErenBrowserWorker,
  startEphemeralErenPreviewServer,
  type ErenBrowserCheckWorkerResult,
  type ErenBrowserScreenshotWorkerResult,
  type ErenBrowserVisualQaWorkerResult,
  type ErenViewportSpec,
} from "./eren-browser";
import {
  EREN_MAX_FUNCTIONAL_QA_ITERATIONS,
  EREN_MAX_PREVIEW_SCREENSHOTS,
  EREN_MAX_VISUAL_QA_ITERATIONS,
  type ErenChangedFile,
  type ErenLoopConfig,
  type ErenModelClient,
  type ErenPlanStep,
  type ErenPopupField,
  type ErenPopupType,
  type ErenRequirementTraceItem,
  type ErenSessionState,
  type ErenToolMediaAttachment,
} from "./eren-types";
import {
  buildPopupRequest,
  getErenLiveStatusSnapshot,
  getPopupRequestRecord,
  popupDismissalKey,
} from "./popup-orchestrator";
import {
  PopupContractError,
  validateQuestionPopupInput,
  validateVisualDemoPopupInput,
} from "./popup-contracts";
import {
  buildUnavailableVisualQaReport,
  buildVisualQaReport,
  type VisualQaAiAssessment,
  type VisualQaFix,
  type VisualQaRunRecord,
  type VisualQaViewportWorkerCapture,
} from "./eren-visual-qa";
import { executeFunctionalQaSession } from "./eren-functional-qa";
import {
  recordUndoBaselineBeforeChange,
  recordUndoBaselineSnapshot,
  sha256Text,
} from "./eren-undo";
import {
  fastSearchWorkspace,
  invalidateWorkspaceLanguageServiceFile,
} from "./eren-code-intel";
import {
  deleteProjectEnvVar,
  getProjectEnvKeys,
  parseDotEnvContent,
  setProjectEnvVar,
  setProjectEnvVars,
} from "./eren-env";
import {
  executeProjectSql,
  inspectProjectDatabase,
  resetProjectDatabase,
} from "./eren-db";
import {
  buildToolIdempotencyKey,
  classifyToolError,
  classifyToolOutcomeContract,
  createExecutionId,
  recordToolExecutionTrace,
  type ErenToolErrorCategory,
  type ErenToolExecutionState,
} from "./tool-execution-contract";
import { validateErenToolArguments } from "./tool-schema-validator";
import {
  EREN_7B_FUNCTION_DECLARATIONS,
  EREN_MAX_ASK_USER_CALLS,
  executeCodeOutline,
  executeFindReferences,
  executeGetDiagnostics,
  executeGitInspect,
  executeMultiEdit,
  executePreviewInteract,
  executeReviewChanges,
  executeUpdateProjectNotes,
  executeWebFetch,
  executeWebSearch,
  isEren7bMutatingTool,
  type ErenSharedToolHelpers,
} from "./eren-tools-7b";
import {
  visualFoundryService,
  type VisualAssetType,
  type VisualCategoryId,
  type VisualLicensePolicy,
} from "../visual-foundry";
import {
  createMobileAutonomyTask,
  getCapabilityRegistrySnapshot,
  getMobileAutonomyTaskDetail,
  listTaskJournalSteps,
  listTaskModelDecisions,
  resumeHumanHandoffTask,
} from "../mobile-autonomy";
import {
  advanceWorkflowExecution,
  createAutonomousWorkflow,
  decideWorkflowApprovalAndAdvance,
  getWorkflowSnapshotForUser,
  type WorkflowDomain,
} from "./workflows";
import {
  detectAndroidLoginOrAuthWall,
  diagnoseAndroidDeviceForUser,
  executeAndroidDeviceAction,
  getUserAndroidDevice,
  observeAndroidDeviceForUser,
  resolveAndroidDeviceSelectionForUser,
  resolveAndroidPackageName,
  submitAndroidDeviceTask,
  summarizeAndroidObservationForTool,
  verifyAndroidScreenAction,
  waitForAndroidScreen,
  type AndroidActionName,
} from "./android";
import {
  defaultCloudBrowserManager,
  runVisualComputerUseLoop,
  type BrowserActionRequest,
  type BrowserObservationMode,
  type BrowserViewportPreset,
} from "./browser";
import {
  deleteMemoryForUser,
  extractAndConsolidateMemories,
  getLatestProjectSnapshot,
  getMemoryPreferences,
  listMemoriesForUser,
  searchMemoriesHybrid,
  updateMemoryItem,
  upsertProjectSnapshot,
} from "./memory";
import type {
  ErenMemoryCategory,
  ErenProjectMemoryKind,
  ExecutionChannel,
  ModelRoutingCategory,
} from "@workspace/db";

const MAX_READ_BYTES_DEFAULT = 32_000;
const MAX_READ_BYTES_HARD = 120_000;
const AUTO_FULL_READ_MAX_LINES = 800;
const DEDUP_READ_MIN_BYTES = 512;
const MAX_SEARCH_RESULTS_DEFAULT = 50;
const MAX_SEARCH_RESULTS_HARD = 100;
const MAX_CHECK_OUTPUT_CHARS = 16_000;
const DEFAULT_CHECK_TIMEOUT_MS = 30_000;
const MAX_CHECK_TIMEOUT_MS = 60_000;

export function invalidateReadFileCacheEntry(
  session: ErenSessionState,
  relPath: string,
): void {
  if (!session.readFileCache || !relPath) return;
  delete session.readFileCache[relPath];
}

function isRangeCoveredInReadCache(
  ranges: Array<{ start: number; end: number }>,
  start: number,
  end: number,
): boolean {
  if (ranges.length === 0) return false;
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  let coveredUntil = start - 1;
  for (const r of sorted) {
    if (r.start <= coveredUntil + 1 && r.end >= coveredUntil + 1) {
      coveredUntil = Math.max(coveredUntil, r.end);
      if (coveredUntil >= end) return true;
    }
  }
  return coveredUntil >= end;
}

function recordReadFileCacheEntry(
  session: ErenSessionState,
  relPath: string,
  entry: {
    sha256: string;
    totalLines: number;
    startLine: number;
    endLine: number;
    fullFileRead: boolean;
  },
): void {
  if (!session.readFileCache) {
    session.readFileCache = {};
  }
  const existing = session.readFileCache[relPath];
  const sameVersion = existing && existing.sha256 === entry.sha256 && !existing.compactedOut;
  const mergedRanges = sameVersion
    ? [...existing.ranges, { start: entry.startLine, end: entry.endLine }]
    : [{ start: entry.startLine, end: entry.endLine }];

  // Merge overlapping/adjacent ranges for compact representation
  mergedRanges.sort((a, b) => a.start - b.start);
  const normalized: Array<{ start: number; end: number }> = [];
  for (const r of mergedRanges) {
    const prev = normalized[normalized.length - 1];
    if (prev && r.start <= prev.end + 1) {
      prev.end = Math.max(prev.end, r.end);
    } else {
      normalized.push({ start: r.start, end: r.end });
    }
  }

  session.readFileCache[relPath] = {
    sha256: entry.sha256,
    totalLines: entry.totalLines,
    fullFileRead: Boolean((sameVersion && existing.fullFileRead) || entry.fullFileRead),
    ranges: normalized.slice(-24),
    lastReadTurn: session.turn,
    compactedOut: false,
  };
}

const PROTECTED_PATH_PATTERN =
  /(^|\/)(\.env(?:\..+)?|\.git|node_modules|\.npmrc|\.netrc|\.pypirc|\.aws|\.ssh|\.kube|id_rsa(?:\..+)?|id_ed25519(?:\..+)?|id_ecdsa(?:\..+)?|secrets?|credentials?|client[-_]?secret|service[-_]?account|auth[-_]?secret|private[-_]?key|keystore|(?:secrets?|credentials?|client[-_]?secret|service[-_]?account|auth[-_]?secret|private[-_]?key|keystore)(?:[._-][a-z0-9._-]+)?\.(?:json|ya?ml|toml|ini|txt|conf|cfg|xml|properties|env)|dotenv(?:\.[a-z]+)?\.local)(\/|$)|(^|\/).*?\.(pem|key|p12|pfx|crt|cer|der|p8|jks|keystore|env)$/i;

const BINARY_FILE_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".tiff", ".avif",
  ".pdf", ".zip", ".tar", ".gz", ".7z", ".rar", ".bz2", ".xz",
  ".exe", ".dll", ".so", ".dylib", ".bin", ".iso", ".dmg",
  ".mp3", ".wav", ".ogg", ".flac", ".aac", ".m4a",
  ".mp4", ".webm", ".mov", ".avi", ".mkv", ".wmv",
  ".woff", ".woff2", ".ttf", ".eot", ".otf",
  ".pyc", ".pyd", ".class", ".wasm",
]);

export function isBinaryPath(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return BINARY_FILE_EXTENSIONS.has(ext);
}

export function isBinaryBuffer(buf: Buffer): boolean {
  const len = Math.min(buf.length, 1024);
  for (let i = 0; i < len; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export function assertNotBinaryFile(filePath: string, buffer?: Buffer): void {
  if (isBinaryPath(filePath)) {
    throw new Error(
      `Binary file '${filePath}' cannot be processed by Eren. Only text files can be inspected or edited.`,
    );
  }
  if (buffer && isBinaryBuffer(buffer)) {
    throw new Error(
      `File '${filePath}' contains binary data and cannot be inspected or edited by Eren.`,
    );
  }
}

export function findNearestMatchingLines(
  fileContent: string,
  oldString: string,
  maxContextLines = 8,
): string {
  const lines = fileContent.split("\n");
  const oldLines = oldString
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return "(File is empty)";
  if (oldLines.length === 0) {
    return lines.slice(0, maxContextLines).map((l, i) => `  ${i + 1}: ${l}`).join("\n");
  }

  const targetLine = oldLines[0];
  let bestScore = -1;
  let bestIdx = 0;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const cur = lines[idx].trim();
    if (cur === targetLine) {
      bestScore = 1.0;
      bestIdx = idx;
      break;
    }
    let commonChars = 0;
    const minLen = Math.min(cur.length, targetLine.length);
    for (let c = 0; c < minLen; c += 1) {
      if (cur[c] === targetLine[c]) commonChars += 1;
    }
    const score = commonChars / Math.max(cur.length, targetLine.length, 1);
    if (score > bestScore) {
      bestScore = score;
      bestIdx = idx;
    }
  }

  const start = Math.max(0, bestIdx - 3);
  const end = Math.min(lines.length, start + maxContextLines);
  const out: string[] = [];
  for (let i = start; i < end; i += 1) {
    const marker = i === bestIdx ? ">>>" : "   ";
    out.push(`${marker} ${i + 1}: ${lines[i]}`);
  }
  return out.join("\n");
}

export const EREN_FUNCTION_DECLARATIONS = [
  {
    name: "list_files",
    description:
      "List files and directories inside the user's project workspace. Pass an optional relative directory path (omit or empty string for root).",
    parameters: {
      type: "OBJECT",
      properties: {
        path: {
          type: "STRING",
          description: "Optional project-relative directory path.",
        },
      },
    },
  },
  {
    name: "read_file",
    description:
      "Read a text file from the project workspace. Omit start_line/end_line to read a complete file up to 32KB (up to ~800 lines) in one call; only pass start_line/end_line when reading large files in non-overlapping continuation slices using next_start_line. Returns total_lines, content_hash, actual start_line/end_line, has_more, remaining_lines, and next_start_line. Must be called before editing or overwriting an existing file.",
    parameters: {
      type: "OBJECT",
      properties: {
        path: {
          type: "STRING",
          description: "Project-relative file path to read.",
        },
        start_line: {
          type: "INTEGER",
          description: "Optional 1-based starting line number (inclusive).",
        },
        end_line: {
          type: "INTEGER",
          description: "Optional 1-based ending line number (inclusive).",
        },
        max_bytes: {
          type: "INTEGER",
          description: "Optional maximum bytes to return (default 32000, max 120000).",
        },
        force_reread: {
          type: "BOOLEAN",
          description: "Optional: set true only if an unchanged file's text must be re-emitted.",
        },
      },
      required: ["path"],
    },
  },
  {
    name: "search_files",
    description:
      "Fast search across workspace files (respects .gitignore; supports glob and regex).",
    parameters: {
      type: "OBJECT",
      properties: {
        query: {
          type: "STRING",
          description: "Search string or regex pattern.",
        },
        path: {
          type: "STRING",
          description: "Optional relative directory or file filter.",
        },
        glob: {
          type: "STRING",
          description: "Optional file glob filter (e.g. '*.ts', 'src/**/*.tsx').",
        },
        is_regex: {
          type: "BOOLEAN",
          description: "Treat query as a regex pattern (default false).",
        },
        max_results: {
          type: "INTEGER",
          description: "Optional max matches (default 50, max 100).",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "edit_file",
    description:
      "Replace an exact snippet (old_string -> new_string) in an existing project file. The file MUST have been read via read_file earlier in this run, and old_string MUST match exactly once.",
    parameters: {
      type: "OBJECT",
      properties: {
        path: {
          type: "STRING",
          description: "Project-relative path of the existing file.",
        },
        old_string: {
          type: "STRING",
          description: "Exact existing text to replace (must occur exactly once in the file).",
        },
        new_string: {
          type: "STRING",
          description: "Replacement text.",
        },
      },
      required: ["path", "old_string", "new_string"],
    },
  },
  {
    name: "write_file",
    description:
      "Create a new text file or overwrite an existing text file. Overwriting an existing file is rejected unless that file was read earlier in the same run via read_file.",
    parameters: {
      type: "OBJECT",
      properties: {
        path: {
          type: "STRING",
          description: "Project-relative file path.",
        },
        content: {
          type: "STRING",
          description: "Full text content to write.",
        },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "delete_file",
    description: "Delete a file inside the project workspace.",
    parameters: {
      type: "OBJECT",
      properties: {
        path: {
          type: "STRING",
          description: "Project-relative file path to delete.",
        },
      },
      required: ["path"],
    },
  },
  {
    name: "rename_file",
    description:
      "Rename or move a file within the project workspace from from_path to to_path.",
    parameters: {
      type: "OBJECT",
      properties: {
        from_path: {
          type: "STRING",
          description: "Existing project-relative source path.",
        },
        to_path: {
          type: "STRING",
          description: "New project-relative destination path.",
        },
      },
      required: ["from_path", "to_path"],
    },
  },
  {
    name: "run_check",
    description:
      "Run an allowlisted project verification check ('typecheck', 'build', or 'test') with a timeout and a secret-free environment.",
    parameters: {
      type: "OBJECT",
      properties: {
        check: {
          type: "STRING",
          enum: ["typecheck", "build", "test"],
          description: "Allowlisted check to run: 'typecheck', 'build', or 'test'.",
        },
        timeout_ms: {
          type: "INTEGER",
          description: "Optional timeout in milliseconds (default 30000, max 60000).",
        },
      },
      required: ["check"],
    },
  },
  {
    name: "run_command",
    description:
      "Run a headless Bash shell command in the workspace (CI=true, auto non-interactive flags, 120s timeout, kill-protected). Working directory and exported environment variables persist across run_command calls in the same session. Returns stdout, stderr, exitCode, cwd, and structured recovery diagnostics on failure. If output is truncated, use read_command_output with outputId to inspect the full log.",
    parameters: {
      type: "OBJECT",
      properties: {
        command: {
          type: "STRING",
          description: "The bash shell command to execute.",
        },
        cwd: {
          type: "STRING",
          description: "Optional project-relative working directory (defaults to persisted session cwd, or pass '.' to reset to project root).",
        },
        timeout_ms: {
          type: "INTEGER",
          description: "Optional timeout in milliseconds (default 120000).",
        },
      },
      required: ["command"],
    },
  },
  {
    name: "start_process",
    description:
      `Start a long-lived shell process in the project workspace (terminal mode only). Up to ${MAX_PROCESSES_PER_PROJECT} concurrent processes per project (e.g., backend API + frontend Vite dev server + worker); the server picks a free port and passes it as PORT. Processes persist after the turn finishes so live preview stays active, and are stopped on stop_process or after 15 min of inactivity. Shell mode is not a sandbox; real multi-user hosting needs a per-run container.`,
    parameters: {
      type: "OBJECT",
      properties: {
        name: {
          type: "STRING",
          description: "A name for the process (display purpose).",
        },
        command: {
          type: "STRING",
          description: "The shell command to execute.",
        },
        cwd: {
          type: "STRING",
          description: "Optional project-relative working directory (default: project root).",
        },
        wait_for_listening: {
          type: "BOOLEAN",
          description: "Optional. Wait for the server to listen on PORT before returning (default: auto-detected for server commands).",
        },
        readiness_timeout_ms: {
          type: "INTEGER",
          description: "Optional startup readiness timeout in milliseconds (150 to 30000, default 8000 for servers).",
        },
      },
      required: ["name", "command"],
    },
  },
  {
    name: "read_process_logs",
    description:
      "Read logs from a long-lived process started via start_process. Provides a tail of the process output log (default 50 lines) and refreshes live port health status.",
    parameters: {
      type: "OBJECT",
      properties: {
        name: {
          type: "STRING",
          description: "The name of the process started via start_process.",
        },
        tail: {
          type: "INTEGER",
          description: "Number of last lines to return (default 50).",
        },
      },
      required: ["name"],
    },
  },
  {
    name: "stop_process",
    description:
      `Stop a long-lived process started via start_process (up to ${MAX_PROCESSES_PER_PROJECT} concurrent running processes per project).`,
    parameters: {
      type: "OBJECT",
      properties: {
        name: {
          type: "STRING",
          description: "The name of the process to stop.",
        },
      },
      required: ["name"],
    },
  },
  {
    name: "read_command_output",
    description:
      "Read paginated lines or search inside a truncated command's full log using the outputId returned by run_command.",
    parameters: {
      type: "OBJECT",
      properties: {
        output_id: {
          type: "STRING",
          description: "The outputId returned by a truncated run_command response.",
        },
        start_line: {
          type: "INTEGER",
          description: "1-based starting line number (default 1).",
        },
        end_line: {
          type: "INTEGER",
          description: "1-based ending line number (default start_line + 199).",
        },
        search: {
          type: "STRING",
          description: "Optional case-insensitive substring filter returning matching line numbers and lines.",
        },
      },
      required: ["output_id"],
    },
  },
  {
    name: "update_plan",
    description:
      "Update the live plan checklist, architecture summary, affected files, verification strategy, and requirement traceability matrix for this task. Call this tool for any task requiring 3 or more steps or multi-file engineering.",
    parameters: {
      type: "OBJECT",
      properties: {
        steps: {
          type: "ARRAY",
          description: "Ordered array of short plan steps.",
          items: {
            type: "OBJECT",
            properties: {
              description: {
                type: "STRING",
                description: "Concise description of the step.",
              },
              status: {
                type: "STRING",
                enum: ["pending", "in_progress", "completed"],
                description: "Status of this step.",
              },
            },
            required: ["description", "status"],
          },
        },
        architecture_summary: {
          type: "STRING",
          description: "Concise summary of architectural design, integration points, and constraints.",
        },
        affected_files: {
          type: "ARRAY",
          description: "List of workspace file paths expected to be inspected or modified.",
          items: { type: "STRING" },
        },
        verification_strategy: {
          type: "STRING",
          description: "Planned verification steps (tests, typecheck, build, visual/functional QA).",
        },
        requirements: {
          type: "ARRAY",
          description: "Requirement traceability items mapping user requirements to files and verification.",
          items: {
            type: "OBJECT",
            properties: {
              id: { type: "STRING" },
              requirement: { type: "STRING" },
              implementation_location: { type: "STRING" },
              verification_method: { type: "STRING" },
              actual_result: { type: "STRING" },
              status: {
                type: "STRING",
                enum: ["pending", "in_progress", "implemented", "verified", "failed", "not_verified"],
              },
            },
            required: ["requirement", "status"],
          },
        },
      },
      required: ["steps"],
    },
  },
  {
    name: "preview_screenshot",
    description:
      "Capture visual screenshots in headless Chromium via the local preview server (default: desktop 1440x900 + mobile 390x844, attached as multimodal images; max 2 calls/run).",
    parameters: {
      type: "OBJECT",
      properties: {
        path: {
          type: "STRING",
          description: "Entry HTML path (default: index.html).",
        },
        viewport: {
          type: "STRING",
          enum: ["both", "desktop", "mobile", "tablet", "all"],
          description: "Viewport preset(s) to capture (default: both).",
        },
        format: {
          type: "STRING",
          enum: ["jpeg", "png"],
          description: "Image format (default: jpeg quality 85).",
        },
        timeout_ms: {
          type: "INTEGER",
          description: "Timeout ms (default 25000, max 30000).",
        },
      },
    },
  },
  {
    name: "preview_check",
    description:
      "Load entry page in headless Chromium and return text audit: console/page errors, failed requests, title, heading outline, and overflow check. Inspects active running dev server automatically when started.",
    parameters: {
      type: "OBJECT",
      properties: {
        path: {
          type: "STRING",
          description: "Entry HTML path or dev-server route (default: '/' or index.html).",
        },
        viewport: {
          type: "STRING",
          enum: ["mobile", "tablet", "desktop"],
          description: "Viewport preset (default: mobile 390x844).",
        },
        timeout_ms: {
          type: "INTEGER",
          description: "Timeout ms (default 25000, max 30000).",
        },
      },
    },
  },
  {
    name: "preview_diagnostics",
    description:
      "Read-only preview runtime inspection: returns detected framework, package manager, active preview process PID/port/state, HTTP probe latency, WebSocket/HMR health, missing dependencies, and crash logs without modifying files or launching popups.",
    parameters: {
      type: "OBJECT",
      properties: {},
    },
  },
  ...EREN_7B_FUNCTION_DECLARATIONS,
  {
    name: "download_file",
    description:
      "Download a binary/asset file from a public https:// URL into the project workspace (10MB cap, SSRF & path guarded).",
    parameters: {
      type: "OBJECT",
      properties: {
        url: { type: "STRING", description: "Public https:// asset URL." },
        path: { type: "STRING", description: "Workspace-relative destination path (e.g. assets/car.jpg)." },
        overwrite: { type: "BOOLEAN", description: "Overwrite existing file (default true)." },
      },
      required: ["url", "path"],
    },
  },
  {
    name: "summon_titan",
    description:
      "Delegate a scoped sub-task to a Titan worker sub-agent ('Attack Titan', 'Colossal Titan', or 'Armored Titan'). Runs with strict token/time budgets and file-locking, returning a structured JSON report.",
    parameters: {
      type: "OBJECT",
      properties: {
        titan_name: {
          type: "STRING",
          enum: [...TITAN_NAMES],
          description: "Titan worker: 'Attack Titan', 'Colossal Titan', or 'Armored Titan'.",
        },
        directive: {
          type: "STRING",
          description: "Scoped task instructions for the Titan.",
        },
        context_files: {
          type: "ARRAY",
          items: { type: "STRING" },
          description: "Optional workspace-relative paths to prioritize.",
        },
        execution_mode: {
          type: "STRING",
          enum: [...TITAN_EXECUTION_MODES],
          description: "'read_only' (inspect/search only) or 'write_enabled' (can edit).",
        },
        priority: {
          type: "STRING",
          enum: [...TITAN_PRIORITIES],
          description: "Optional priority: 'low', 'normal', or 'high'.",
        },
        idempotency_key: {
          type: "STRING",
          description: "Optional idempotency key to prevent duplicate delegation across crash recovery.",
        },
      },
      required: ["titan_name", "directive", "execution_mode"],
    },
  },
  {
    name: "set_env",
    description:
      "Store, update, or delete project env vars injected into run_command/start_process (values are auto-redacted from logs).",
    parameters: {
      type: "OBJECT",
      properties: {
        key: { type: "STRING", description: "Env var name (e.g. API_SECRET)." },
        value: { type: "STRING", description: "Env var value." },
        dotenv: { type: "STRING", description: "Optional multi-line KEY=VALUE .env block." },
        delete: { type: "BOOLEAN", description: "Set true to delete key." },
      },
    },
  },
  {
    name: "db_execute",
    description:
      "Execute SQL (DDL/DML/SELECT) against the project's ephemeral SQLite DB (exposed as DATABASE_URL), or reset it.",
    parameters: {
      type: "OBJECT",
      properties: {
        query: { type: "STRING", description: "SQL query or migration statements." },
        reset: { type: "BOOLEAN", description: "Drop and recreate the project DB cleanly." },
      },
    },
  },
  {
    name: "db_inspect",
    description:
      "Inspect the project's ephemeral SQLite DB schema: tables, columns, types, PKs, FKs, indexes, and row counts.",
    parameters: {
      type: "OBJECT",
      properties: {},
    },
  },
  {
    name: "search_visual_assets",
    description:
      "Search Cosmic Visual Foundry catalog (Iconify, shadcn/ui registry, Openverse, Google Fonts, curated sections/Lotties, user uploads) with license and framework filters.",
    parameters: {
      type: "OBJECT",
      properties: {
        query: { type: "STRING", description: "Search keywords (e.g. 'rocket icon', 'Inter font', 'hero section')." },
        category: {
          type: "STRING",
          description: "Optional category: all, icons, illustrations, animations, components, sections, typography, backgrounds, uploads.",
        },
        asset_types: {
          type: "ARRAY",
          items: { type: "STRING" },
          description: "Optional asset type filter (icon, illustration, animation, ui_component, section, font, background, image).",
        },
        framework: { type: "STRING", description: "Optional target framework (react, nextjs, vite, html)." },
        license_policy: {
          type: "STRING",
          description: "Optional license policy: any, commercial_safe, no_attribution, modifiable.",
        },
        limit: { type: "INTEGER", description: "Max items to return (default 12, max 30)." },
      },
      required: ["query"],
    },
  },
  {
    name: "get_visual_asset",
    description:
      "Inspect normalized metadata, preview info, license verification status, attribution requirements, dependencies, and target paths for a Cosmic Visual Foundry asset.",
    parameters: {
      type: "OBJECT",
      properties: {
        asset_id: { type: "STRING", description: "Normalized asset_id (e.g. 'iconify:lucide:rocket')." },
      },
      required: ["asset_id"],
    },
  },
  {
    name: "list_attached_assets",
    description:
      "List visual assets and Project Design Brief attached to the current project/session by the user in Cosmic Visual Foundry.",
    parameters: {
      type: "OBJECT",
      properties: {},
    },
  },
  {
    name: "plan_visual_install",
    description:
      "Dry-run installation planner for one or more Visual Foundry assets. Checks license permission, target paths, existing file conflicts, and dependency mismatches with ZERO workspace writes.",
    parameters: {
      type: "OBJECT",
      properties: {
        asset_ids: {
          type: "ARRAY",
          items: { type: "STRING" },
          description: "List of normalized asset_id values to plan installation for.",
        },
        target_stack: { type: "STRING", description: "Optional target framework hint." },
        intended_usage: { type: "STRING", description: "Optional summary of where/how assets will be used." },
      },
      required: ["asset_ids"],
    },
  },
  {
    name: "apply_visual_install",
    description:
      "Apply a verified Visual Foundry install plan (created by plan_visual_install) into the workspace, updating THIRD_PARTY_NOTICES.md and recording provenance.",
    parameters: {
      type: "OBJECT",
      properties: {
        plan_id: { type: "STRING", description: "Plan ID returned by plan_visual_install (vfplan_...)." },
        overwrite_conflicts: {
          type: "BOOLEAN",
          description: "Set true only if intentionally overwriting existing workspace files flagged in the plan.",
        },
      },
      required: ["plan_id"],
    },
  },
  {
    name: "get_design_dna",
    description:
      "Inspect the project's persistent Design DNA (visual identity, color system, typography, geometry, visual assets, motion language, user-locked fields, and detected existing workspace tokens) plus attached Visual Foundry assets.",
    parameters: {
      type: "OBJECT",
      properties: {
        refresh_workspace_scan: {
          type: "BOOLEAN",
          description: "Rescan existing project files for CSS variables, fonts, Tailwind/shadcn setup (default true).",
        },
      },
    },
  },
  {
    name: "establish_design_dna",
    description:
      "Establish or update the project's persistent Design DNA before implementing UI changes. Respects user > existing_project > eren_generated precedence and never overwrites user-locked fields unless explicitly authorized.",
    parameters: {
      type: "OBJECT",
      properties: {
        visual_identity: {
          type: "OBJECT",
          description: "design_style, brand_personality, visual_mood, target_audience, reference_websites.",
        },
        color_system: {
          type: "OBJECT",
          description: "primary, secondary, accent, background, surface, text, muted_text, border, semantic, gradients.",
        },
        typography: {
          type: "OBJECT",
          description: "display_font, heading_font, body_font, mono_font, font_weights, type_scale, line_heights, letter_spacing.",
        },
        geometry: {
          type: "OBJECT",
          description: "spacing_scale, border_radius, container_width, grid_system, component_proportions, shadows.",
        },
        visual_assets: {
          type: "OBJECT",
          description: "icon_family, illustration_style, animation_style, attached_asset_ids, backgrounds_and_textures.",
        },
        motion_language: {
          type: "OBJECT",
          description: "duration_fast, duration_base, easing, hover_behavior, scroll_interactions, page_transitions, loading_states, reduced_motion_supported.",
        },
        notes: {
          type: "STRING",
          description: "Concise architecture & design notes.",
        },
        allow_user_overwrite: {
          type: "BOOLEAN",
          description: "Must only be true when the user explicitly authorized changing previously locked Design DNA choices.",
        },
      },
    },
  },
  {
    name: "run_visual_qa",
    description:
      `Capture real rendered viewports (Desktop 1440x900, Tablet 768x1024, Mobile 390x844), inspect DOM geometry/contrast/accessibility/assets, and generate a structured Visual QA score report (hard bounded to ${EREN_MAX_VISUAL_QA_ITERATIONS} iterations per run).`,
    parameters: {
      type: "OBJECT",
      properties: {
        path: {
          type: "STRING",
          description: "Entry HTML path or URL route path (default: 'index.html' or '/' for running dev server).",
        },
        fixes_applied: {
          type: "ARRAY",
          description: "Optional list of fixes applied since previous Visual QA iteration ({ title, description, file_paths }).",
          items: {
            type: "OBJECT",
            properties: {
              title: { type: "STRING" },
              description: { type: "STRING" },
              file_paths: { type: "ARRAY", items: { type: "STRING" } },
            },
          },
        },
        ai_assessment: {
          type: "OBJECT",
          description: "Optional multimodal aesthetic critique from reviewing previous screenshots ({ summary, scores, observations, design_dna_alignment }). Stored separately from automated browser checks.",
        },
        timeout_ms: {
          type: "INTEGER",
          description: "Optional timeout in milliseconds (default 25000, max 30000).",
        },
      },
    },
  },
  {
    name: "run_functional_qa",
    description:
      `Derive a Functional Test Plan and execute autonomous end-to-end functional QA (browser workflows, navigation, forms, auth, API HTTP checks, DB persistence checks, responsive checks) with root-cause failure classification, test data cleanup, and bounded repair/regression tracking (max ${EREN_MAX_FUNCTIONAL_QA_ITERATIONS} iterations per run).`,
    parameters: {
      type: "OBJECT",
      properties: {
        scope: {
          type: "STRING",
          enum: ["full_app", "route", "workflow", "component"],
          description: "Verification scope (default 'full_app').",
        },
        target: {
          type: "STRING",
          description: "Optional route path (e.g. '/dashboard'), entry HTML path, component/workflow name, or local loopback URL.",
        },
        requirements: {
          type: "ARRAY",
          description: "Explicit functional requirements to trace and verify (strings or { id, description }).",
          items: { type: "STRING" },
        },
        viewport_profiles: {
          type: "ARRAY",
          description: "Viewports to verify: desktop (1440x900), tablet (768x1024), mobile (390x844).",
          items: {
            type: "STRING",
            enum: ["desktop", "tablet", "mobile"],
          },
        },
        repair_mode: {
          type: "STRING",
          enum: ["diagnose_only", "repair_enabled"],
          description: "Use 'diagnose_only' to inspect without repair loop context, or 'repair_enabled' during autonomous build-test-repair verification.",
        },
        max_iterations: {
          type: "INTEGER",
          description: `Bounded Functional QA repair iteration budget (1-${EREN_MAX_FUNCTIONAL_QA_ITERATIONS}, default ${EREN_MAX_FUNCTIONAL_QA_ITERATIONS}).`,
        },
        steps: {
          type: "ARRAY",
          description: "Optional custom interactive steps when scope is workflow or component.",
          items: { type: "OBJECT" },
        },
        test_plan: {
          type: "OBJECT",
          description: "Optional explicit structured Functional Test Plan ({ workflows, api_checks, db_checks }).",
        },
        api_checks: {
          type: "ARRAY",
          description: "Optional local loopback HTTP endpoint checks ({ name, method, path_or_url, body, expected_status, expected_json_keys, requirement_id }).",
          items: { type: "OBJECT" },
        },
        db_checks: {
          type: "ARRAY",
          description: "Optional read-only project SQLite persistence checks ({ name, sql, expected_min_rows, expected_column, expected_value, requirement_id }).",
          items: { type: "OBJECT" },
        },
        fixes_applied: {
          type: "ARRAY",
          description: "Optional repairs applied since previous Functional QA iteration ({ issue_id, title, description, file_paths }).",
          items: { type: "OBJECT" },
        },
        timeout_ms: {
          type: "INTEGER",
          description: "Optional timeout in milliseconds (default 25000, max 30000).",
        },
      },
      required: ["scope", "repair_mode"],
    },
  },
  {
    name: "mobile_autonomy_task",
    description:
      "Orchestrate durable autonomy tasks inside Cosmic Agent across ANDROID_DEVICE_HOST (paired physical Android device/emulator via ARTEMIS), CLOUD_BROWSER, OFFICIAL_API, ANDROID_WEB_BRIDGE, and HUMAN_HANDOFF channels. Enforces pairing/auth checks, never bypasses OS/login security, and requires explicit approval for sensitive mutations.",
    parameters: {
      type: "OBJECT",
      properties: {
        action: {
          type: "STRING",
          enum: [
            "create_or_run",
            "status",
            "list_journal",
            "list_model_decisions",
            "request_handoff",
            "resume_handoff",
            "list_capabilities",
            "create_workflow",
            "workflow_status",
            "approve_workflow_action",
            "android_device_diagnose",
            "android_device_observe",
            "android_device_act",
          ],
          description: "Autonomy or workflow operation to execute.",
        },
        workflow_id: {
          type: "STRING",
          description: "Workflow ID for workflow_status.",
        },
        device_id: {
          type: "STRING",
          description: "Optional Android device ID for ANDROID_DEVICE_HOST operations.",
        },
        android_action: {
          type: "STRING",
          description: "Android UI action (click, long_press, swipe, scroll, type_text, keyboard_action, back, home, app_launch).",
        },
        observation_id: {
          type: "STRING",
          description: "Fresh Android observation ID for grounded android_device_act execution.",
        },
        element_index: {
          type: "INTEGER",
          description: "Indexed Android UI element target from latest observation.",
        },
        x: {
          type: "NUMBER",
          description: "Normalized [0..1000] X coordinate for Android action.",
        },
        y: {
          type: "NUMBER",
          description: "Normalized [0..1000] Y coordinate for Android action.",
        },
        text: {
          type: "STRING",
          description: "Text or package parameter for Android type_text/app_launch actions.",
        },
        direction: {
          type: "STRING",
          description: "Direction (up/down/left/right) for Android swipe/scroll actions.",
        },
        approval_id: {
          type: "STRING",
          description: "Approval ID for approve_workflow_action.",
        },
        expected_params_hash: {
          type: "STRING",
          description: "SHA-256 canonical parameter hash bound to approval.",
        },
        approved: {
          type: "BOOLEAN",
          description: "Boolean approval decision for approve_workflow_action.",
        },
        domain: {
          type: "STRING",
          enum: ["research", "content_creation", "communication", "productivity", "general_web"],
          description: "Optional workflow domain for create_workflow.",
        },
        urls: {
          type: "ARRAY",
          items: { type: "STRING" },
          description: "Optional list of target URLs for research/comparison workflows.",
        },
        task_id: {
          type: "STRING",
          description: "Existing task ID for status, list_journal, list_model_decisions, or resume_handoff.",
        },
        goal: {
          type: "STRING",
          description: "User goal for create_or_run or request_handoff.",
        },
        title: {
          type: "STRING",
          description: "Short display title for the autonomy task.",
        },
        preferred_channel: {
          type: "STRING",
          enum: [
            "CLOUD_BROWSER",
            "OFFICIAL_API",
            "ANDROID_WEB_BRIDGE",
            "ANDROID_DEVICE_HOST",
            "HUMAN_HANDOFF",
          ],
          description: "Optional explicit channel preference.",
        },
        capability_id: {
          type: "STRING",
          description: "Optional capability ID from the typed registry.",
        },
        target_url: {
          type: "STRING",
          description: "Optional HTTPS target URL or allowlisted handoff link.",
        },
        note: {
          type: "STRING",
          description: "Optional handoff instruction or resume note.",
        },
        idempotency_key: {
          type: "STRING",
          description: "Optional idempotency key to avoid duplicate creation.",
        },
        max_runtime_ms: {
          type: "INTEGER",
          description: "Optional max runtime in milliseconds.",
        },
        model_category: {
          type: "STRING",
          enum: ["flash_lite", "gemma", "vision", "advanced"],
          description: "Optional preferred model category.",
        },
        execution_mode: {
          type: "STRING",
          enum: ["capability", "eren_loop"],
          description: "Optional execution mode: capability (default) or eren_loop.",
        },
        observation_mode: {
          type: "STRING",
          enum: ["adaptive", "dom_only", "full_visual"],
          description: "Optional browser observation mode.",
        },
      },
      required: ["action"],
    },
  },
  {
    name: "cloud_browser",
    description:
      "Operate persistent isolated cloud Chromium sessions across tabs: open/resume, navigate (auto-opens session if browser_session_id is omitted), go_back/go_forward/refresh, DOM+visual observe, click/double_click/right_click/hover/mouse_move/mouse_drag/type/fill/fill_form/select/press/keyboard_shortcut/submit/scroll/wait, capture safe non-executable downloads into workspace downloads/, verify postconditions & visual state transitions, or run bounded visual computer_use loop.",
    parameters: {
      type: "OBJECT",
      properties: {
        action: {
          type: "STRING",
          enum: [
            "open_session",
            "list_sessions",
            "status",
            "navigate",
            "go_back",
            "go_forward",
            "refresh",
            "observe",
            "click",
            "double_click",
            "right_click",
            "hover",
            "mouse_move",
            "mouse_drag",
            "type",
            "fill",
            "fill_form",
            "select",
            "press",
            "keyboard_shortcut",
            "submit",
            "scroll",
            "wait",
            "tab_open",
            "tab_switch",
            "tab_close",
            "screenshot",
            "computer_use",
            "pause",
            "resume",
            "close",
          ],
        },
        browser_session_id: { type: "STRING" },
        url: { type: "STRING" },
        tab_id: { type: "STRING" },
        target: { type: "STRING" },
        selector: { type: "STRING" },
        text: { type: "STRING" },
        key: { type: "STRING" },
        modifiers: {
          type: "ARRAY",
          items: { type: "STRING" },
          description: "Optional modifier keys (Control, Shift, Alt, Meta) for keyboard_shortcut or press.",
        },
        value: { type: "STRING" },
        goal: {
          type: "STRING",
          description: "High-level natural language goal for action='computer_use'.",
        },
        coordinates: {
          type: "OBJECT",
          properties: {
            screenshotId: { type: "STRING" },
            x: { type: "NUMBER" },
            y: { type: "NUMBER" },
            viewportWidth: { type: "NUMBER" },
            viewportHeight: { type: "NUMBER" },
          },
          description: "Fresh screenshot-grounded viewport coordinates.",
        },
        drag_from: {
          type: "OBJECT",
          properties: {
            target: { type: "STRING" },
            selector: { type: "STRING" },
          },
        },
        drag_to: {
          type: "OBJECT",
          properties: {
            target: { type: "STRING" },
            selector: { type: "STRING" },
          },
        },
        fields: {
          type: "ARRAY",
          items: {
            type: "OBJECT",
            properties: {
              target: { type: "STRING" },
              selector: { type: "STRING" },
              text: { type: "STRING" },
              value: { type: "STRING" },
              mode: { type: "STRING", enum: ["fill", "type", "select"] },
            },
          },
        },
        submit_after: { type: "BOOLEAN" },
        scroll_direction: {
          type: "STRING",
          enum: ["down", "up", "left", "right", "top", "bottom"],
        },
        scroll_pixels: { type: "INTEGER" },
        wait_ms: { type: "INTEGER" },
        wait_for_text: { type: "STRING" },
        viewport_preset: { type: "STRING", enum: ["desktop", "mobile", "tablet"] },
        grounding_mode: { type: "STRING", enum: ["auto", "dom_only", "visual"] },
        observation_mode: { type: "STRING", enum: ["adaptive", "dom_only", "full_visual"] },
        expected_text: { type: "STRING" },
        expected_url_includes: { type: "STRING" },
        require_visual_change: { type: "BOOLEAN" },
        full_page: { type: "BOOLEAN" },
        autonomy_task_id: { type: "STRING" },
      },
      required: ["action"],
    },
  },
  {
    name: "search_memory",
    description:
      "Hybrid search across the current user's personal preferences and current project memories (architecture, decisions, episodic, procedural). Enforces user and project isolation.",
    parameters: {
      type: "OBJECT",
      properties: {
        query: { type: "STRING", description: "Search query text." },
        scope: {
          type: "STRING",
          enum: ["all", "user", "project"],
          description: "Memory scope filter (default all).",
        },
        category: {
          type: "STRING",
          enum: ["user_profile", "project", "episodic", "procedural"],
          description: "Optional category filter.",
        },
        limit: { type: "INTEGER", description: "Max results (default 10)." },
      },
      required: ["query"],
    },
  },
  {
    name: "save_memory",
    description:
      "Save an explicit durable user preference or project memory (architecture, decision, constraint, bug, workflow pattern). Automatically rejects secrets, OTPs, and prompt injections and resolves contradictions.",
    parameters: {
      type: "OBJECT",
      properties: {
        scope: {
          type: "STRING",
          enum: ["user", "project"],
          description: "Scope: 'user' for personal preference or 'project' for project knowledge.",
        },
        category: {
          type: "STRING",
          enum: ["user_profile", "project", "episodic", "procedural"],
        },
        memory_kind: {
          type: "STRING",
          description: "E.g. preference, architecture, decision, constraint, known_bug, convention, successful_pattern.",
        },
        title: { type: "STRING", description: "Short summary title." },
        content: { type: "STRING", description: "Detailed non-secret memory fact." },
        importance: { type: "INTEGER", description: "Importance score 1-100." },
      },
      required: ["title", "content"],
    },
  },
  {
    name: "update_memory",
    description:
      "Update or correct an existing personal or project memory owned by the current user, recording a version history entry.",
    parameters: {
      type: "OBJECT",
      properties: {
        memory_id: { type: "STRING", description: "ID of the memory to update." },
        title: { type: "STRING", description: "Updated title." },
        content: { type: "STRING", description: "Updated non-secret content." },
        importance: { type: "INTEGER", description: "Updated importance 1-100." },
        reason: { type: "STRING", description: "Reason for correction/update." },
      },
      required: ["memory_id"],
    },
  },
  {
    name: "delete_memory",
    description:
      "Permanently delete a memory owned by the current user and cascade removal from provenance sources, embeddings, and derived project snapshots.",
    parameters: {
      type: "OBJECT",
      properties: {
        memory_id: { type: "STRING", description: "ID of the memory to delete." },
      },
      required: ["memory_id"],
    },
  },
  {
    name: "get_project_context",
    description:
      "Retrieve the current project's continuity snapshot (architecture, tech stack, completed/pending features, decisions, bugs, verification) and top active project memories.",
    parameters: {
      type: "OBJECT",
      properties: {},
    },
  },
  {
    name: "update_project_context",
    description:
      "Create or advance the monotonic versioned project continuity snapshot (architecture summary, tech stack, completed/pending features, decisions, bugs). Rejects stale updates.",
    parameters: {
      type: "OBJECT",
      properties: {
        project_name: { type: "STRING" },
        architecture_summary: { type: "STRING" },
        current_phase: { type: "STRING" },
        tech_stack: { type: "ARRAY", items: { type: "STRING" } },
        completed_features: { type: "ARRAY", items: { type: "STRING" } },
        pending_features: { type: "ARRAY", items: { type: "STRING" } },
        important_files: { type: "ARRAY", items: { type: "STRING" } },
        known_limitations: { type: "ARRAY", items: { type: "STRING" } },
        recent_decisions: { type: "ARRAY", items: { type: "STRING" } },
        outstanding_bugs: { type: "ARRAY", items: { type: "STRING" } },
      },
    },
  },
  {
    name: "get_memory_preferences",
    description:
      "Read the current user's personal memory governance settings (autoMemoryEnabled, category toggles, allowEmbeddings, defaultRetentionDays).",
    parameters: {
      type: "OBJECT",
      properties: {},
    },
  },
  {
    name: "discover_capabilities",
    description:
      "Discover available execution capabilities across Official APIs, connected MCP servers, Cloud Browser, Mobile Autonomy, native Eren tools, and Human Handoff.",
    parameters: {
      type: "OBJECT",
      properties: {
        query: { type: "STRING", description: "Optional search keywords." },
        channel: {
          type: "STRING",
          enum: [
            "CLOUD_BROWSER",
            "ANDROID_DEVICE_HOST",
            "OFFICIAL_API",
            "ANDROID_WEB_BRIDGE",
            "HUMAN_HANDOFF",
            "MCP",
          ],
        },
      },
    },
  },
  {
    name: "discover_terminal_capabilities",
    description:
      "Inspect live availability, binary paths, OS constraints, sandbox notes, and fallback or install alternatives for all 107 terminal developer and system commands across Categories A-J.",
    parameters: {
      type: "OBJECT",
      properties: {
        category: {
          type: "STRING",
          enum: [
            "filesystem",
            "search_text",
            "git_github",
            "package_managers",
            "testing_lint_build",
            "processes_servers",
            "networking",
            "databases",
            "docker_cloud_devops",
            "system_utilities",
          ],
          description: "Optional category filter.",
        },
        only_available: {
          type: "BOOLEAN",
          description: "Optional. Return only commands currently available in this runtime.",
        },
        check_command: {
          type: "STRING",
          description: "Optional command or binary name to get missing-dependency install remediation or safe alternatives.",
        },
        verify: {
          type: "BOOLEAN",
          description: "Optional. When true with check_command, executes real binary --version verification.",
        },
      },
    },
  },
  {
    name: "execute_mcp_tool",
    description:
      "Invoke a discovered, user-consented MCP tool by capability_id or server_id + tool_name with schema-validated arguments. Fails closed if consent or connection is missing.",
    parameters: {
      type: "OBJECT",
      properties: {
        capability_id: { type: "STRING" },
        server_id: { type: "STRING" },
        tool_name: { type: "STRING" },
        arguments_json: { type: "STRING", description: "JSON object of tool arguments." },
      },
    },
  },
  {
    name: "plan_intent_workflow",
    description:
      "Classify user intent, resolve account/scope ambiguity, select optimal execution channel (Official API > MCP > DOM > Vision > Human Handoff), and return a DAG plan only for actionable intents.",
    parameters: {
      type: "OBJECT",
      properties: {
        prompt: { type: "STRING" },
        urls: { type: "ARRAY", items: { type: "STRING" } },
      },
      required: ["prompt"],
    },
  },
  {
    name: "get_connected_devices",
    description:
      "List paired Eren Android Device Hosts and attached physical Android phones or emulators, showing online state, selected device, and whether pairing or user disambiguation is needed.",
    parameters: {
      type: "OBJECT",
      properties: {},
    },
  },
  {
    name: "get_device_status",
    description:
      "Retrieve live connection diagnostics, active backend (Accessibility Helper / UIAutomator2 fallback), screen dimensions, and foreground app/activity for a paired Android device.",
    parameters: {
      type: "OBJECT",
      properties: {
        device_id: { type: "STRING", description: "Optional Android device ID (uses active device if only one is online)." },
        run_diagnostics: { type: "BOOLEAN", description: "When true, also executes live host/ADB/helper probe checks." },
      },
    },
  },
  {
    name: "get_device_screenshot",
    description:
      "Capture a real screenshot and structured Accessibility/UIAutomator hierarchy snapshot from the active paired Android device, attaching the screenshot for Vision observation.",
    parameters: {
      type: "OBJECT",
      properties: {
        device_id: { type: "STRING" },
        task_id: { type: "STRING" },
      },
    },
  },
  {
    name: "open_app",
    description:
      "Launch an Android application on the connected Android device by friendly name (e.g. 'Instagram', 'Chrome', 'Google', 'Settings', 'YouTube', 'WhatsApp') or reverse-DNS package name (e.g. 'com.instagram.android'), then observe the launched screen.",
    parameters: {
      type: "OBJECT",
      properties: {
        app: { type: "STRING", description: "App name or Android package identifier (e.g. 'Instagram' or 'com.instagram.android')." },
        activity_name: { type: "STRING", description: "Optional explicit Android Activity component." },
        device_id: { type: "STRING" },
        observation_id: { type: "STRING" },
        task_id: { type: "STRING" },
      },
      required: ["app"],
    },
  },
  {
    name: "tap",
    description:
      "Tap a UI element on the connected Android screen by indexed element_index or normalized [0..1000] coordinates (x, y) grounded in a fresh observation_id, and capture post-action screenshot verification.",
    parameters: {
      type: "OBJECT",
      properties: {
        element_index: { type: "INTEGER", description: "UI element index from latest inspect_screen / get_device_screenshot." },
        x: { type: "NUMBER", description: "Normalized X coordinate (0..1000)." },
        y: { type: "NUMBER", description: "Normalized Y coordinate (0..1000)." },
        observation_id: { type: "STRING", description: "Fresh observation ID for grounded coordinate/element validation." },
        device_id: { type: "STRING" },
        task_id: { type: "STRING" },
        sensitive_category: { type: "STRING", description: "Optional explicit sensitive risk tag (e.g. 'send_message', 'publish_content')." },
        approval_id: { type: "STRING", description: "Approved parameter-bound approval ID if action requires confirmation." },
      },
    },
  },
  {
    name: "long_press",
    description:
      "Long-press a UI element or normalized (x, y) coordinate on the connected Android device and verify the resulting UI state.",
    parameters: {
      type: "OBJECT",
      properties: {
        element_index: { type: "INTEGER" },
        x: { type: "NUMBER" },
        y: { type: "NUMBER" },
        duration_ms: { type: "INTEGER" },
        observation_id: { type: "STRING" },
        device_id: { type: "STRING" },
        task_id: { type: "STRING" },
      },
    },
  },
  {
    name: "swipe",
    description:
      "Swipe across the connected Android screen using direction ('up'|'down'|'left'|'right') or normalized start/end coordinates (0..1000).",
    parameters: {
      type: "OBJECT",
      properties: {
        direction: { type: "STRING", enum: ["up", "down", "left", "right"] },
        start_x: { type: "NUMBER" },
        start_y: { type: "NUMBER" },
        end_x: { type: "NUMBER" },
        end_y: { type: "NUMBER" },
        duration_ms: { type: "INTEGER" },
        observation_id: { type: "STRING" },
        device_id: { type: "STRING" },
        task_id: { type: "STRING" },
      },
    },
  },
  {
    name: "scroll",
    description:
      "Scroll the current Android view cleanly in a direction ('up'|'down'|'left'|'right') and observe updated elements/screenshot.",
    parameters: {
      type: "OBJECT",
      properties: {
        direction: { type: "STRING", enum: ["up", "down", "left", "right"] },
        duration_ms: { type: "INTEGER" },
        observation_id: { type: "STRING" },
        device_id: { type: "STRING" },
        task_id: { type: "STRING" },
      },
      required: ["direction"],
    },
  },
  {
    name: "type_text",
    description:
      "Type text into the focused field (or target element_index / normalized (x, y)) on the connected Android device. Automatically enforces approval gating on sensitive fields (passwords/OTP/message send).",
    parameters: {
      type: "OBJECT",
      properties: {
        text: { type: "STRING", description: "Text to type." },
        element_index: { type: "INTEGER" },
        x: { type: "NUMBER" },
        y: { type: "NUMBER" },
        append: { type: "BOOLEAN" },
        submit_enter: { type: "BOOLEAN", description: "When true, presses Enter after typing." },
        observation_id: { type: "STRING" },
        device_id: { type: "STRING" },
        task_id: { type: "STRING" },
        approval_id: { type: "STRING" },
      },
      required: ["text"],
    },
  },
  {
    name: "press_back",
    description: "Press the Android system Back navigation action and observe the updated screen.",
    parameters: {
      type: "OBJECT",
      properties: {
        device_id: { type: "STRING" },
        observation_id: { type: "STRING" },
        task_id: { type: "STRING" },
      },
    },
  },
  {
    name: "press_home",
    description: "Press the Android system Home button and observe the launcher/home screen.",
    parameters: {
      type: "OBJECT",
      properties: {
        device_id: { type: "STRING" },
        observation_id: { type: "STRING" },
        task_id: { type: "STRING" },
      },
    },
  },
  {
    name: "press_enter",
    description: "Send the Android Enter/IME Search key on the active input/screen and observe the updated screen.",
    parameters: {
      type: "OBJECT",
      properties: {
        device_id: { type: "STRING" },
        observation_id: { type: "STRING" },
        task_id: { type: "STRING" },
        approval_id: { type: "STRING" },
      },
    },
  },
  {
    name: "wait_for_screen",
    description:
      "Poll live Android screen observations up to timeout_ms until an expected app package, visible text, or visual screen transition appears.",
    parameters: {
      type: "OBJECT",
      properties: {
        device_id: { type: "STRING" },
        timeout_ms: { type: "INTEGER" },
        expected_package: { type: "STRING" },
        expected_text: { type: "STRING" },
        require_change: { type: "BOOLEAN" },
        after_observation_id: { type: "STRING" },
        task_id: { type: "STRING" },
      },
    },
  },
  {
    name: "inspect_screen",
    description:
      "Capture and analyze the current Android device screen, returning foreground app, detected UI elements (optionally filtered by text/desc/id), login/2FA/CAPTCHA detection, and the attached live screenshot for Vision grounding.",
    parameters: {
      type: "OBJECT",
      properties: {
        device_id: { type: "STRING" },
        filter_text: { type: "STRING", description: "Optional substring to filter matching UI elements." },
        task_id: { type: "STRING" },
      },
    },
  },
  {
    name: "execute_android_action",
    description:
      "Execute any grounded ARTEMIS Android UI action or bounded action_sequence (click, double_tap, long_press, swipe, scroll, type_text, clear_text, keyboard_action, back, home, recents, app_launch, app_switch, action_sequence) with safety/approval enforcement and PNG diff verification.",
    parameters: {
      type: "OBJECT",
      properties: {
        action: {
          type: "STRING",
          enum: [
            "click",
            "double_tap",
            "long_press",
            "swipe",
            "scroll",
            "type_text",
            "clear_text",
            "keyboard_action",
            "back",
            "home",
            "recents",
            "app_launch",
            "app_switch",
            "action_sequence",
          ],
        },
        device_id: { type: "STRING" },
        observation_id: { type: "STRING" },
        element_index: { type: "INTEGER" },
        x: { type: "NUMBER" },
        y: { type: "NUMBER" },
        end_x: { type: "NUMBER" },
        end_y: { type: "NUMBER" },
        direction: { type: "STRING", enum: ["up", "down", "left", "right"] },
        duration_ms: { type: "INTEGER" },
        text: { type: "STRING" },
        key: { type: "STRING" },
        package_name: { type: "STRING" },
        activity_name: { type: "STRING" },
        append: { type: "BOOLEAN" },
        sensitive_category: { type: "STRING" },
        approval_id: { type: "STRING" },
        task_id: { type: "STRING" },
      },
      required: ["action"],
    },
  },
  {
    name: "verify_android_action",
    description:
      "Independently verify a prior Android action using real PNG visual diff, foreground package check, visible UI text confirmation, and login-wall detection before reporting completion.",
    parameters: {
      type: "OBJECT",
      properties: {
        device_id: { type: "STRING" },
        before_observation_id: { type: "STRING" },
        expected_package: { type: "STRING" },
        expected_text: { type: "STRING" },
        expected_change: { type: "BOOLEAN" },
      },
    },
  },
  {
    name: "request_popup",
    description:
      "Open a contextual interactive popup inside Eren's chat UI when a task genuinely requires API key setup, AI provider connection, Android pairing, Cloud Browser config, MCP config, OAuth authorization, tool setup, sensitive action approval, missing structured parameters, workflow config, diagnostics, error resolution, or feature settings. Never use for ordinary chat, never ask for secrets in plain chat text, and never repeat an already completed or dismissed popup unless the user explicitly asks again.",
    parameters: {
      type: "OBJECT",
      properties: {
        popup_type: {
          type: "STRING",
          enum: [
            "api_key_config",
            "ai_provider_connect",
            "android_device_pairing",
            "cloud_browser_config",
            "mcp_server_config",
            "oauth_authorization",
            "tool_integration_setup",
            "permission_approval",
            "missing_parameters",
            "workflow_config",
            "connection_diagnostics",
            "error_resolution",
            "feature_settings",
          ],
          description: "The contextual popup category to display inside chat.",
        },
        title: { type: "STRING", description: "Clear, concise popup title." },
        explanation: {
          type: "STRING",
          description: "Why this configuration, connection, permission, or input is needed right now.",
        },
        provider: {
          type: "STRING",
          description: "Target provider/integration (e.g. gemini, groq, nvidia, openai, anthropic, android_device_host, google_workspace, instagram_professional, github, mcp).",
        },
        capability_id: { type: "STRING", description: "Related capability ID if applicable." },
        related_tool: { type: "STRING", description: "Tool requiring configuration or approval." },
        server_id: { type: "STRING", description: "Target MCP server ID if applicable." },
        approval_id: { type: "STRING", description: "Existing approval ID if gating a pending action." },
        task_id: { type: "STRING", description: "Associated autonomy task ID." },
        params_hash: { type: "STRING", description: "Canonical parameter hash for approval binding." },
        action_summary: {
          type: "STRING",
          description: "Human-readable summary of the exact sensitive action awaiting user approval.",
        },
        risk_tier: {
          type: "STRING",
          enum: ["low", "medium", "high"],
        },
        force_reopen: {
          type: "BOOLEAN",
          description: "Only set true when the user explicitly asks to configure/pair again after previously cancelling.",
        },
        fields: {
          type: "ARRAY",
          description: "Optional custom field definitions for missing_parameters, workflow_config, or feature_settings popups.",
          items: {
            type: "OBJECT",
            properties: {
              name: { type: "STRING" },
              label: { type: "STRING" },
              type: {
                type: "STRING",
                enum: ["text", "password", "select", "url", "textarea", "checkbox", "number"],
              },
              required: { type: "BOOLEAN" },
              sensitive: { type: "BOOLEAN" },
              placeholder: { type: "STRING" },
              helper_text: { type: "STRING" },
              default_value: { type: "STRING" },
            },
          },
        },
      },
      required: ["popup_type", "explanation"],
    },
  },
  {
    name: "question_popup",
    description:
      "Ask the user a structured decision question with 4-5 selectable options inside an interactive popup in Eren's chat UI and wait for their validated selection. Invoke ONLY when genuinely necessary (important preference decision, multiple meaningful directions, or avoiding a wrong assumption). Never invoke for greetings, casual chat, simple Q&A, clear intent, or safe defaults. Supports single selection by default ('single') or 'multiple', optional short explanation, optional 'Other' free-text entry, and optional Skip.",
    parameters: {
      type: "OBJECT",
      properties: {
        request_id: {
          type: "STRING",
          description: "Unique correlation ID for this question popup request.",
        },
        question: {
          type: "STRING",
          description: "The concise, clear question presented to the user.",
        },
        explanation: {
          type: "STRING",
          description: "Optional short context explaining why this choice matters and how it affects the task.",
        },
        options: {
          type: "ARRAY",
          description: "List of selectable options (4-5 options recommended). Each option must include unique id, label, and value.",
          items: {
            type: "OBJECT",
            properties: {
              id: { type: "STRING" },
              label: { type: "STRING" },
              value: { type: "STRING" },
            },
            required: ["id", "label", "value"],
          },
        },
        allow_other: {
          type: "BOOLEAN",
          description: "Whether the user may submit custom free-text via an Other option.",
        },
        allow_skip: {
          type: "BOOLEAN",
          description: "Whether the user is allowed to skip answering this question.",
        },
        selection_mode: {
          type: "STRING",
          enum: ["single", "multiple"],
          description: "Whether the user picks one option ('single', default) or multiple options ('multiple').",
        },
      },
      required: ["question", "options"],
    },
  },
  {
    name: "visual_demo_popup",
    description:
      "Show 4-5 verified visual design previews (real application screenshots, rendered HTML/CSS previews, project design assets, or verified design images) in an interactive selection popup so the user can compare and choose their preferred direction. Invoke ONLY when visual comparison before proceeding genuinely matters. Never supply placeholder, stock, broken, or unrelated images.",
    parameters: {
      type: "OBJECT",
      properties: {
        request_id: {
          type: "STRING",
          description: "Unique correlation ID for this visual demo popup request.",
        },
        title: {
          type: "STRING",
          description: "Clear popup title.",
        },
        description: {
          type: "STRING",
          description: "Short summary of what the user is comparing and selecting.",
        },
        previews: {
          type: "ARRAY",
          description: "Array of genuine visual preview options (4-5 previews recommended; 1..8 supported).",
          items: {
            type: "OBJECT",
            properties: {
              id: { type: "STRING" },
              title: { type: "STRING" },
              description: { type: "STRING" },
              image_url: { type: "STRING" },
              asset_ref: { type: "STRING" },
              screenshot_base64: { type: "STRING" },
              html_preview: {
                type: "OBJECT",
                properties: {
                  html: { type: "STRING" },
                  css: { type: "STRING" },
                },
                required: ["html"],
              },
            },
            required: ["id", "title", "description"],
          },
        },
      },
      required: ["title", "description", "previews"],
    },
  },
  {
    name: "delegate_background_task",
    description:
      "Delegate a genuinely long-running, multi-source, codebase-wide, or independent background task to Eren DeepWork (persistent worker runtime with checkpoints and automatic completion wake-up). Commit immediately and return background_task_id so foreground work can continue. NEVER invoke for greetings, simple questions, small searches (e.g. 3 websites), or simple builds.",
    parameters: {
      type: "OBJECT",
      properties: {
        objective: {
          type: "STRING",
          description: "Concise statement of the background task objective.",
        },
        detailed_directive: {
          type: "STRING",
          description: "Detailed instructions, scope, and expected report deliverables.",
        },
        execution_type: {
          type: "STRING",
          enum: [
            "research",
            "analysis",
            "codebase_audit",
            "implementation",
            "verification",
            "monitoring",
            "general",
          ],
          description: "Classification of the delegated background work.",
        },
        execution_mode: {
          type: "STRING",
          enum: ["read_only", "write_enabled"],
          description: "Permission scope. Default 'read_only'; use 'write_enabled' only when background workspace edits are explicitly required.",
        },
        context_files: {
          type: "ARRAY",
          items: { type: "STRING" },
          description: "Optional workspace file paths to seed DeepWork context.",
        },
        research_scope: {
          type: "STRING",
          description: "Optional scope constraints, source targets, or depth criteria.",
        },
        selected_model: {
          type: "STRING",
          description: "Optional explicit model ID override; defaults to current active session model.",
        },
        priority: {
          type: "STRING",
          enum: ["low", "normal", "high"],
          description: "Scheduling priority.",
        },
        requires_vision: {
          type: "BOOLEAN",
          description: "Set true only if visual/image inspection is mandatory.",
        },
        allow_browser: {
          type: "BOOLEAN",
          description: "Allow Cloud Browser usage inside DeepWork (default true).",
        },
        allow_mcp: {
          type: "BOOLEAN",
          description: "Allow configured MCP tools inside DeepWork (default false).",
        },
        allow_titans: {
          type: "BOOLEAN",
          description: "Allow bounded Titan subagent delegation inside DeepWork (default true).",
        },
        max_duration_ms: {
          type: "INTEGER",
          description: "Optional max runtime wall-clock budget in milliseconds.",
        },
        max_tokens: {
          type: "INTEGER",
          description: "Optional token budget cap.",
        },
        max_steps: {
          type: "INTEGER",
          description: "Optional tool/execution step budget cap.",
        },
        max_cost_usd: {
          type: "NUMBER",
          description: "Optional estimated cost ceiling in USD.",
        },
      },
      required: ["objective", "detailed_directive"],
    },
  },
] as const;

export const EREN_ANDROID_TOOL_NAMES = new Set([
  "get_connected_devices",
  "get_device_status",
  "get_device_screenshot",
  "open_app",
  "tap",
  "long_press",
  "swipe",
  "scroll",
  "type_text",
  "press_back",
  "press_home",
  "press_enter",
  "wait_for_screen",
  "inspect_screen",
  "execute_android_action",
  "verify_android_action",
]);

const SHELL_ONLY_TOOL_NAMES = new Set([
  "run_command",
  "start_process",
  "read_process_logs",
  "stop_process",
  "read_command_output",
]);

const GEMMA_CORE_TOOL_NAMES = new Set([
  "list_files",
  "read_file",
  "search_files",
  "edit_file",
  "write_file",
  "delete_file",
  "rename_file",
  "run_check",
  "run_command",
  "start_process",
  "read_process_logs",
  "stop_process",
  "read_command_output",
  "update_plan",
  "preview_check",
  "preview_diagnostics",
  "download_file",
  "set_env",
  "db_execute",
  "db_inspect",
  "search_memory",
  "save_memory",
  "get_project_context",
  "discover_capabilities",
  "discover_terminal_capabilities",
  "request_popup",
  "question_popup",
  "visual_demo_popup",
]);

function trimGemmaDescription(raw: unknown, maxChars: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  const normalized = raw.replace(/\s+/g, " ").trim();
  if (!normalized) return undefined;
  if (normalized.length <= maxChars) return normalized;
  const firstSentenceEnd = normalized.search(/\.\s/);
  if (firstSentenceEnd > 18 && firstSentenceEnd + 1 <= maxChars) {
    return normalized.slice(0, firstSentenceEnd + 1);
  }
  return `${normalized.slice(0, Math.max(16, maxChars - 1)).trimEnd()}…`;
}

function compactSchemaNodeForGemma(node: unknown, depth = 0): unknown {
  if (!node || typeof node !== "object") return node;
  if (Array.isArray(node)) {
    return node.map((item) => compactSchemaNodeForGemma(item, depth + 1));
  }
  const record = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key === "description") {
      const shortened = trimGemmaDescription(value, depth === 0 ? 105 : 64);
      if (shortened) out.description = shortened;
      continue;
    }
    if (key === "properties" && value && typeof value === "object" && !Array.isArray(value)) {
      const compactProps: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(value as Record<string, unknown>)) {
        compactProps[propName] = compactSchemaNodeForGemma(propSchema, depth + 1);
      }
      out.properties = compactProps;
      continue;
    }
    if (key === "items") {
      out.items = compactSchemaNodeForGemma(value, depth + 1);
      continue;
    }
    out[key] = value;
  }
  return out;
}

export function compactToolDeclarationForGemma<T extends { name: string; description?: string; parameters?: unknown }>(
  decl: T,
): T {
  return {
    ...decl,
    ...(typeof decl.description === "string"
      ? { description: trimGemmaDescription(decl.description, 110) ?? decl.description }
      : {}),
    ...(decl.parameters
      ? { parameters: compactSchemaNodeForGemma(decl.parameters, 0) }
      : {}),
  };
}

export function getErenFunctionDeclarations() {
  if (isShellTerminalMode()) {
    return [...EREN_FUNCTION_DECLARATIONS];
  }
  return EREN_FUNCTION_DECLARATIONS.filter((decl) => !SHELL_ONLY_TOOL_NAMES.has(decl.name));
}

export function getErenFunctionDeclarationsForModel(
  modelId?: string,
  taskText?: string,
  config?: ErenLoopConfig,
) {
  const isNestedWorker =
    Boolean(config?.deepworkRunId) || (config?.titanDepth ?? 0) > 0;
  const baseDeclarations = isNestedWorker
    ? getErenFunctionDeclarations().filter(
        (decl) => decl.name !== "delegate_background_task",
      )
    : getErenFunctionDeclarations();
  const isGemma = typeof modelId === "string" && modelId.trim().toLowerCase().includes("gemma");
  if (!isGemma) {
    return baseDeclarations;
  }

  const allowedNames = new Set(GEMMA_CORE_TOOL_NAMES);
  const taskLower = (taskText ?? "").toLowerCase();
  if (/\b(mcp|connector|server tool|external tool|integration|github|slack|linear|notion|supabase)\b/.test(taskLower)) {
    allowedNames.add("execute_mcp_tool");
  }
  if (/\b(titan|sub-?agent|parallel agent|swarm|delegate)\b/.test(taskLower)) {
    allowedNames.add("summon_titan");
  }
  if (
    !isNestedWorker &&
    /\b(background|deep\s*(?:research|work|analysis|audit)|hours|in\s+depth|while\s+building|inform\s+me\s+when)\b/.test(
      taskLower,
    )
  ) {
    allowedNames.add("delegate_background_task");
  }
  if (/\b(workflow|pipeline|automate|schedule|cron)\b/.test(taskLower)) {
    allowedNames.add("plan_intent_workflow");
  }
  if (/\b(memory|memories|preference|preferences|forget|remember|project context)\b/.test(taskLower)) {
    allowedNames.add("update_memory");
    allowedNames.add("delete_memory");
    allowedNames.add("update_project_context");
    allowedNames.add("get_memory_preferences");
  }
  if (/\b(design\s*dna|visual\s*asset|stock\s*photo|unsplash|pexels|iconify|palette|font\s*system)\b/.test(taskLower)) {
    allowedNames.add("search_visual_assets");
    allowedNames.add("get_design_dna");
    allowedNames.add("establish_design_dna");
  }

  return baseDeclarations
    .filter((decl) => allowedNames.has(decl.name))
    .map((decl) => compactToolDeclarationForGemma(decl));
}

export function assertErenSafePath(input: unknown): string {
  if (typeof input !== "string" || !input.trim()) {
    throw new Error("A non-empty project-relative path is required.");
  }
  const rawNormalized = input.trim().replaceAll("\\", "/");
  if (PROTECTED_PATH_PATTERN.test(rawNormalized)) {
    throw new Error(
      `Protected path '${input}' cannot be accessed or modified by Eren.`,
    );
  }
  const safe = safeWorkspaceRelative(input.trim());
  if (PROTECTED_PATH_PATTERN.test(safe)) {
    throw new Error(
      `Protected path '${safe}' cannot be accessed or modified by Eren.`,
    );
  }
  return safe;
}

async function fileExistsOnDisk(
  workspaceOwnerId: string,
  projectId: string,
  safePath: string,
): Promise<boolean> {
  const base = await ensureWorkspace(workspaceOwnerId, projectId);
  const abs = path.join(base, safePath);
  try {
    const stat = await fs.lstat(abs);
    if (stat.isSymbolicLink()) {
      await assertWorkspacePath(base, safePath, true);
    }
    return stat.isFile();
  } catch (err) {
    if (
      err instanceof Error &&
      /escaped its boundary/i.test(err.message)
    ) {
      throw err;
    }
    return false;
  }
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    count += 1;
    pos = idx + needle.length;
  }
  return count;
}

function buildUnifiedDiff(
  filePath: string,
  beforeText: string | null,
  afterText: string | null,
): { diff: string; addedLines: number; removedLines: number } {
  const beforeLines = beforeText === null ? [] : beforeText.split("\n");
  const afterLines = afterText === null ? [] : afterText.split("\n");

  if (beforeText === null) {
    const body = afterLines.slice(0, 120).map((l) => `+${l}`).join("\n");
    return {
      diff: `--- /dev/null\n+++ b/${filePath}\n@@ -0,0 +1,${afterLines.length} @@\n${body}`,
      addedLines: afterLines.length,
      removedLines: 0,
    };
  }
  if (afterText === null) {
    const body = beforeLines.slice(0, 120).map((l) => `-${l}`).join("\n");
    return {
      diff: `--- a/${filePath}\n+++ /dev/null\n@@ -1,${beforeLines.length} +0,0 @@\n${body}`,
      addedLines: 0,
      removedLines: beforeLines.length,
    };
  }

  let prefix = 0;
  while (
    prefix < beforeLines.length &&
    prefix < afterLines.length &&
    beforeLines[prefix] === afterLines[prefix]
  ) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < beforeLines.length - prefix &&
    suffix < afterLines.length - prefix &&
    beforeLines[beforeLines.length - 1 - suffix] ===
      afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const removedSlice = beforeLines.slice(prefix, beforeLines.length - suffix);
  const addedSlice = afterLines.slice(prefix, afterLines.length - suffix);
  const contextStart = Math.max(0, prefix - 2);
  const contextBefore = beforeLines.slice(contextStart, prefix);
  const contextAfter = beforeLines.slice(
    beforeLines.length - suffix,
    Math.min(beforeLines.length, beforeLines.length - suffix + 2),
  );

  const hunkLines = [
    `--- a/${filePath}`,
    `+++ b/${filePath}`,
    `@@ -${contextStart + 1},${removedSlice.length + contextBefore.length + contextAfter.length} +${contextStart + 1},${addedSlice.length + contextBefore.length + contextAfter.length} @@`,
    ...contextBefore.map((l) => ` ${l}`),
    ...removedSlice.slice(0, 80).map((l) => `-${l}`),
    ...addedSlice.slice(0, 80).map((l) => `+${l}`),
    ...contextAfter.map((l) => ` ${l}`),
  ];

  return {
    diff: hunkLines.join("\n"),
    addedLines: addedSlice.length,
    removedLines: removedSlice.length,
  };
}

function recordChangedFileOnSession(
  session: ErenSessionState,
  entry: ErenChangedFile,
): void {
  session.changedFiles = [
    ...session.changedFiles.filter((item) => item.path !== entry.path),
    entry,
  ];
  session.canUndo = true;
  session.lastMutationTurn = Math.max(session.lastMutationTurn ?? 0, session.turn);
}

interface ShellUndoFileEntry {
  content: string | null;
  sha256: string | null;
  oversized: boolean;
  isBinary?: boolean;
  byteLength?: number;
}

const SHELL_UNDO_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".npm-cache",
  ".cosmic-db",
]);
const SHELL_UNDO_MAX_FILES = 600;
const SHELL_UNDO_MAX_FILE_BYTES = 512 * 1024;
const SHELL_UNDO_MAX_BINARY_BYTES = 50 * 1024 * 1024;
const SHELL_UNDO_MAX_TOTAL_BYTES = 6 * 1024 * 1024;

function sha256Buffer(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

async function snapshotWorkspaceForShellUndo(
  workspaceOwnerId: string,
  projectId: string,
): Promise<Map<string, ShellUndoFileEntry>> {
  const root = await ensureWorkspace(workspaceOwnerId, projectId);
  const files = new Map<string, ShellUndoFileEntry>();
  let totalBytes = 0;

  const walk = async (dir: string): Promise<void> => {
    if (files.size >= SHELL_UNDO_MAX_FILES) return;
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (files.size >= SHELL_UNDO_MAX_FILES) return;
      if (SHELL_UNDO_SKIP_DIRS.has(entry.name)) continue;
      if (entry.isSymbolicLink()) continue;
      const abs = path.join(dir, entry.name);
      const rel = path.relative(root, abs).replaceAll("\\", "/");
      if (!rel || PROTECTED_PATH_PATTERN.test(rel)) continue;
      if (entry.isDirectory()) {
        await walk(abs);
      } else if (entry.isFile()) {
        try {
          const stat = await fs.lstat(abs);
          if (isBinaryPath(rel)) {
            if (stat.size <= SHELL_UNDO_MAX_BINARY_BYTES) {
              const buf = await fs.readFile(abs);
              files.set(rel, {
                content: null,
                sha256: sha256Buffer(buf),
                oversized: true,
                isBinary: true,
                byteLength: buf.byteLength,
              });
            } else {
              files.set(rel, { content: null, sha256: null, oversized: true, isBinary: true, byteLength: stat.size });
            }
            continue;
          }
          if (stat.size > SHELL_UNDO_MAX_FILE_BYTES || totalBytes + stat.size > SHELL_UNDO_MAX_TOTAL_BYTES) {
            files.set(rel, { content: null, sha256: null, oversized: true, byteLength: stat.size });
            continue;
          }
          const buf = await fs.readFile(abs);
          if (isBinaryBuffer(buf)) {
            files.set(rel, {
              content: null,
              sha256: sha256Buffer(buf),
              oversized: true,
              isBinary: true,
              byteLength: buf.byteLength,
            });
            continue;
          }
          const text = buf.toString("utf8");
          totalBytes += buf.byteLength;
          files.set(rel, {
            content: text,
            sha256: sha256Text(text),
            oversized: false,
            isBinary: false,
            byteLength: buf.byteLength,
          });
        } catch {
          // ignore unreadable entry
        }
      }
    }
  };

  await walk(root);
  return files;
}

async function reconcileShellUndoChanges(input: {
  session: ErenSessionState;
  preSnapshot: Map<string, ShellUndoFileEntry>;
  readSet: Set<string>;
  config?: ErenLoopConfig;
  onEvent?: (type: "file_changed", message: string, data?: Record<string, unknown>) => void;
}): Promise<string[]> {
  const { session, preSnapshot, readSet, config, onEvent } = input;
  const postSnapshot = await snapshotWorkspaceForShellUndo(
    session.workspaceOwnerId,
    session.projectId,
  );
  const changedPaths: string[] = [];
  const allPaths = new Set<string>([...preSnapshot.keys(), ...postSnapshot.keys()]);

  for (const relPath of allPaths) {
    const before = preSnapshot.get(relPath);
    const after = postSnapshot.get(relPath);

    if (!before && after) {
      // File created by shell command (text or binary artifact)
      if (!after.isBinary) {
        await recordUndoBaselineSnapshot({
          sessionId: session.id,
          ownerId: session.ownerId,
          workspaceOwnerId: session.workspaceOwnerId,
          projectId: session.projectId,
          relativePath: relPath,
          existed: false,
          content: null,
          sha256: null,
          maxUndoFiles: config?.maxUndoFiles,
          maxUndoBytes: config?.maxUndoBytes,
        });
        invalidateWorkspaceLanguageServiceFile(
          session.workspaceOwnerId,
          session.projectId,
          relPath,
        );
      }
      const diffMeta = after.content !== null
        ? buildUnifiedDiff(relPath, null, after.content)
        : { diff: "", addedLines: 0, removedLines: 0 };
      recordChangedFileOnSession(session, {
        path: relPath,
        operation: "create",
        beforeSha256: null,
        afterSha256: after.sha256,
        diff: diffMeta.diff,
        addedLines: diffMeta.addedLines,
        removedLines: diffMeta.removedLines,
        updatedAt: new Date().toISOString(),
      });
      onEvent?.("file_changed", `Created ${relPath}`, {
        filePath: relPath,
        operation: "create",
        diff: diffMeta.diff,
        addedLines: diffMeta.addedLines,
        removedLines: diffMeta.removedLines,
      });
      changedPaths.push(relPath);
      continue;
    }

    if (before && !after) {
      // File deleted by shell command
      if (!before.oversized) {
        await recordUndoBaselineSnapshot({
          sessionId: session.id,
          ownerId: session.ownerId,
          workspaceOwnerId: session.workspaceOwnerId,
          projectId: session.projectId,
          relativePath: relPath,
          existed: true,
          content: before.content,
          sha256: before.sha256,
          maxUndoFiles: config?.maxUndoFiles,
          maxUndoBytes: config?.maxUndoBytes,
        });
      }
      invalidateWorkspaceLanguageServiceFile(
        session.workspaceOwnerId,
        session.projectId,
        relPath,
      );
      invalidateReadFileCacheEntry(session, relPath);
      readSet.delete(relPath);
      const diffMeta = before.content !== null
        ? buildUnifiedDiff(relPath, before.content, null)
        : { diff: "", addedLines: 0, removedLines: 0 };
      recordChangedFileOnSession(session, {
        path: relPath,
        operation: "delete",
        beforeSha256: before.sha256,
        afterSha256: null,
        diff: diffMeta.diff,
        addedLines: diffMeta.addedLines,
        removedLines: diffMeta.removedLines,
        updatedAt: new Date().toISOString(),
      });
      onEvent?.("file_changed", `Deleted ${relPath}`, {
        filePath: relPath,
        operation: "delete",
        diff: diffMeta.diff,
        addedLines: diffMeta.addedLines,
        removedLines: diffMeta.removedLines,
      });
      changedPaths.push(relPath);
      continue;
    }

    const textChanged =
      before &&
      after &&
      !before.oversized &&
      !after.oversized &&
      before.sha256 !== after.sha256;
    const binaryChanged =
      before &&
      after &&
      before.isBinary &&
      after.isBinary &&
      before.sha256 &&
      after.sha256 &&
      before.sha256 !== after.sha256;

    if (before && after && (textChanged || binaryChanged)) {
      if (!before.oversized) {
        await recordUndoBaselineSnapshot({
          sessionId: session.id,
          ownerId: session.ownerId,
          workspaceOwnerId: session.workspaceOwnerId,
          projectId: session.projectId,
          relativePath: relPath,
          existed: true,
          content: before.content,
          sha256: before.sha256,
          maxUndoFiles: config?.maxUndoFiles,
          maxUndoBytes: config?.maxUndoBytes,
        });
      }
      invalidateReadFileCacheEntry(session, relPath);
      invalidateWorkspaceLanguageServiceFile(
        session.workspaceOwnerId,
        session.projectId,
        relPath,
      );
      const diffMeta =
        before.content !== null && after.content !== null
          ? buildUnifiedDiff(relPath, before.content, after.content)
          : { diff: "", addedLines: 0, removedLines: 0 };
      recordChangedFileOnSession(session, {
        path: relPath,
        operation: "edit",
        beforeSha256: before.sha256,
        afterSha256: after.sha256,
        diff: diffMeta.diff,
        addedLines: diffMeta.addedLines,
        removedLines: diffMeta.removedLines,
        updatedAt: new Date().toISOString(),
      });
      onEvent?.("file_changed", `Edited ${relPath}`, {
        filePath: relPath,
        operation: "edit",
        diff: diffMeta.diff,
        addedLines: diffMeta.addedLines,
        removedLines: diffMeta.removedLines,
      });
      changedPaths.push(relPath);
    }
  }

  return changedPaths;
}

export function buildSecretFreeCheckEnv(): NodeJS.ProcessEnv {
  const cleanEnv: NodeJS.ProcessEnv = {
    CI: "true",
    NODE_ENV: "development",
    DEBIAN_FRONTEND: "noninteractive",
    NPM_CONFIG_YES: "true",
    PIP_NO_INPUT: "1",
    GIT_TERMINAL_PROMPT: "0",
    PAGER: "cat",
  };
  for (const allowedKey of [
    "PATH",
    "HOME",
    "TMPDIR",
    "TEMP",
    "TMP",
    "LANG",
    "LC_ALL",
    "TERM",
    "PNPM_HOME",
  ]) {
    const val = process.env[allowedKey];
    if (val) cleanEnv[allowedKey] = val;
  }
  return cleanEnv;
}

async function collectWorkspaceJsFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    if (out.length >= 200) return;
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const rel = path.relative(root, path.join(dir, entry.name)).replaceAll("\\", "/");
      if (PROTECTED_PATH_PATTERN.test(rel)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile() && /\.(?:mjs|cjs|js)$/i.test(entry.name)) {
        out.push(full);
      }
    }
  };
  await walk(root);
  return out;
}

async function runFixedProcess(
  executable: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{
  ok: boolean;
  exitCode: number;
  durationMs: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
}> {
  const startedAt = Date.now();
  const env = buildSecretFreeCheckEnv();
  return new Promise((resolve) => {
    const child = spawn(executable, args, {
      cwd,
      env,
      shell: false,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let aborted = Boolean(signal?.aborted);

    const killChild = () => {
      try {
        if (child.pid && process.platform !== "win32") {
          process.kill(-child.pid, "SIGTERM");
        } else {
          child.kill("SIGTERM");
        }
      } catch {
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
      }
      const forceTimer = setTimeout(() => {
        try {
          if (child.pid && process.platform !== "win32") {
            process.kill(-child.pid, "SIGKILL");
          } else {
            child.kill("SIGKILL");
          }
        } catch {
          // ignore
        }
      }, 400);
      forceTimer.unref();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);
    timer.unref();

    const onAbort = () => {
      aborted = true;
      killChild();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_CHECK_OUTPUT_CHARS) {
        stdout += redactSecrets(
          redactIndependentAgentText(chunk.toString("utf8")),
        ).slice(0, MAX_CHECK_OUTPUT_CHARS - stdout.length);
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_CHECK_OUTPUT_CHARS) {
        stderr += redactSecrets(
          redactIndependentAgentText(chunk.toString("utf8")),
        ).slice(0, MAX_CHECK_OUTPUT_CHARS - stderr.length);
      }
    });

    child.once("error", (err) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({
        ok: false,
        exitCode: 1,
        durationMs: Date.now() - startedAt,
        stdout: stdout.trim(),
        stderr: redactSecrets(redactIndependentAgentText(err.message)),
        timedOut,
        aborted: aborted || Boolean(signal?.aborted),
      });
    });

    child.once("close", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      const wasAborted = aborted || Boolean(signal?.aborted);
      const exitCode = timedOut ? 124 : (code ?? 1);
      resolve({
        ok: !timedOut && !wasAborted && exitCode === 0,
        exitCode,
        durationMs: Date.now() - startedAt,
        stdout: stdout.trim(),
        stderr: timedOut
          ? `${stderr.trim()}\nCheck timed out after ${timeoutMs}ms.`.trim()
          : wasAborted
            ? `${stderr.trim()}\nCheck cancelled/aborted by caller.`.trim()
            : stderr.trim(),
        timedOut,
        aborted: wasAborted,
      });
    });
  });
}

export async function executeErenRunCheck(input: {
  workspaceOwnerId: string;
  projectId: string;
  check: "typecheck" | "build" | "test";
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<Record<string, unknown>> {
  const check = input.check;
  if (check !== "typecheck" && check !== "build" && check !== "test") {
    throw new Error(
      `Disallowed check '${String(check)}'. Only 'typecheck', 'build', and 'test' are permitted.`,
    );
  }
  const timeoutMs = Math.max(
    500,
    Math.min(
      MAX_CHECK_TIMEOUT_MS,
      Math.floor(input.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS),
    ),
  );
  const root = await ensureWorkspace(input.workspaceOwnerId, input.projectId);
  const pkgPath = path.join(root, "package.json");
  let scripts: Record<string, string> = {};
  try {
    const rawPkg = await fs.readFile(pkgPath, "utf8");
    const parsedPkg = JSON.parse(rawPkg) as { scripts?: Record<string, string> };
    if (parsedPkg.scripts && typeof parsedPkg.scripts === "object") {
      scripts = parsedPkg.scripts;
    }
  } catch {
    // No package.json or invalid JSON
  }

  const definedScript = scripts[check];
  if (typeof definedScript === "string" && definedScript.trim()) {
    if (/\bgit\s+(commit|push)\b/i.test(definedScript)) {
      throw new Error(
        `Wall 3 violation: package.json script '${check}' attempts git commit or push, which Eren forbids.`,
      );
    }
    const res = await runFixedProcess(
      "npm",
      ["run", "--silent", check],
      root,
      timeoutMs,
      input.signal,
    );
    if (check === "test") {
      const testQuality = await validateWorkspaceTestSuite({
        rootDir: root,
        scriptCommand: definedScript,
        exitCode: res.exitCode,
        timedOut: res.timedOut,
        stdout: res.stdout,
        stderr: res.stderr,
      });
      const qualityFailed = res.ok && !testQuality.valid;
      return {
        ok: res.ok && testQuality.valid,
        check,
        runner: `npm run ${check}`,
        exitCode: qualityFailed ? 1 : res.exitCode,
        durationMs: res.durationMs,
        timedOut: res.timedOut,
        ...(res.aborted ? { aborted: true, interrupted: true } : {}),
        qualityGateFailed: qualityFailed,
        parsedCounts: testQuality.parsedCounts,
        testFilesChecked: testQuality.filesAnalyzed,
        testQuality: {
          valid: testQuality.valid,
          totalTestCases: testQuality.totalTestCases,
          validTestCases: testQuality.validTestCases,
          placeholderTestCases: testQuality.placeholderTestCases,
          totalAssertions: testQuality.totalAssertions,
          behavioralAssertions: testQuality.behavioralAssertions,
          trivialAssertions: testQuality.trivialAssertions,
          issues: testQuality.issues.slice(0, 12),
          placeholderTests: testQuality.placeholderTests.slice(0, 12),
          summary: testQuality.summary,
        },
        stdout: res.stdout,
        stderr: qualityFailed
          ? `${res.stderr ? `${res.stderr}\n` : ""}${testQuality.summary}`
          : res.stderr,
      };
    }
    return {
      ok: res.ok,
      check,
      runner: `npm run ${check}`,
      exitCode: res.exitCode,
      durationMs: res.durationMs,
      timedOut: res.timedOut,
      ...(res.aborted ? { aborted: true, interrupted: true } : {}),
      stdout: res.stdout,
      stderr: res.stderr,
    };
  }

  // Fallback deterministic check when package.json does not define scripts[check]
  if (check === "typecheck") {
    const hasTsConfig = await fs
      .lstat(path.join(root, "tsconfig.json"))
      .then(() => true)
      .catch(() => false);
    if (hasTsConfig) {
      const { resolvePnpmOrFallback } = await import("../workspace/runtime-bin");
      const resolved = resolvePnpmOrFallback("pnpm", ["exec", "tsc", "--noEmit"], root);
      const res = await runFixedProcess(
        resolved.command,
        resolved.args,
        root,
        timeoutMs,
        input.signal,
      );
      return {
        ok: res.ok,
        check,
        runner: "tsc --noEmit",
        exitCode: res.exitCode,
        durationMs: res.durationMs,
        timedOut: res.timedOut,
        ...(res.aborted ? { aborted: true, interrupted: true } : {}),
        stdout: res.stdout,
        stderr: res.stderr,
      };
    }
    const jsFiles = await collectWorkspaceJsFiles(root);
    const errors: string[] = [];
    const startedAt = Date.now();
    for (const jsFile of jsFiles) {
      const res = await runFixedProcess(
        process.execPath,
        ["--check", jsFile],
        root,
        Math.min(8_000, timeoutMs),
        input.signal,
      );
      if (!res.ok) {
        errors.push(`${path.relative(root, jsFile)}: ${res.stderr || res.stdout}`);
      }
    }
    return {
      ok: errors.length === 0,
      check,
      runner: "node --check",
      exitCode: errors.length === 0 ? 0 : 1,
      durationMs: Date.now() - startedAt,
      timedOut: false,
      stdout:
        errors.length === 0
          ? `Checked ${jsFiles.length} JS file(s): syntax OK.`
          : "",
      stderr: errors.join("\n"),
    };
  }

  if (check === "build") {
    const jsFiles = await collectWorkspaceJsFiles(root);
    const errors: string[] = [];
    const startedAt = Date.now();
    for (const jsFile of jsFiles) {
      const res = await runFixedProcess(
        process.execPath,
        ["--check", jsFile],
        root,
        Math.min(8_000, timeoutMs),
        input.signal,
      );
      if (!res.ok) {
        errors.push(`${path.relative(root, jsFile)}: ${res.stderr || res.stdout}`);
      }
    }
    return {
      ok: errors.length === 0,
      check,
      runner: "workspace-syntax-build-check",
      exitCode: errors.length === 0 ? 0 : 1,
      durationMs: Date.now() - startedAt,
      timedOut: false,
      stdout:
        errors.length === 0
          ? `Build check passed across ${jsFiles.length} file(s).`
          : "",
      stderr: errors.join("\n"),
    };
  }

  // check === "test"
  const jsFiles = await collectWorkspaceJsFiles(root);
  const testFiles = jsFiles.filter((f) => /\.(?:test|spec)\.(?:mjs|cjs|js)$/i.test(f));
  if (testFiles.length === 0) {
    return {
      ok: true,
      check: "test",
      runner: "node --test",
      exitCode: 0,
      durationMs: 0,
      timedOut: false,
      noTestFilesFound: true,
      stdout: "No test script or *.test.js files found in workspace.",
      stderr: "",
    };
  }
  const relTestFiles = testFiles.map((f) => path.relative(root, f).replace(/\\/g, "/"));
  const res = await runFixedProcess(
    process.execPath,
    ["--test", ...relTestFiles],
    root,
    timeoutMs,
    input.signal,
  );
  const testQuality = await validateWorkspaceTestSuite({
    rootDir: root,
    executedTestFiles: relTestFiles,
    exitCode: res.exitCode,
    timedOut: res.timedOut,
    stdout: res.stdout,
    stderr: res.stderr,
  });
  const qualityFailed = res.ok && !testQuality.valid;
  return {
    ok: res.ok && testQuality.valid,
    check: "test",
    runner: "node --test",
    exitCode: qualityFailed ? 1 : res.exitCode,
    durationMs: res.durationMs,
    timedOut: res.timedOut,
    qualityGateFailed: qualityFailed,
    parsedCounts: testQuality.parsedCounts,
    testFilesChecked: testQuality.filesAnalyzed,
    testQuality: {
      valid: testQuality.valid,
      totalTestCases: testQuality.totalTestCases,
      validTestCases: testQuality.validTestCases,
      placeholderTestCases: testQuality.placeholderTestCases,
      totalAssertions: testQuality.totalAssertions,
      behavioralAssertions: testQuality.behavioralAssertions,
      trivialAssertions: testQuality.trivialAssertions,
      issues: testQuality.issues.slice(0, 12),
      placeholderTests: testQuality.placeholderTests.slice(0, 12),
      summary: testQuality.summary,
    },
    stdout: res.stdout,
    stderr: qualityFailed
      ? `${res.stderr ? `${res.stderr}\n` : ""}${testQuality.summary}`
      : res.stderr,
  };
}

export function isMutatingTool(toolName: string): boolean {
  return (
    toolName === "edit_file" ||
    toolName === "write_file" ||
    toolName === "delete_file" ||
    toolName === "rename_file" ||
    toolName === "download_file" ||
    toolName === "set_env" ||
    toolName === "db_execute" ||
    toolName === "apply_visual_install" ||
    toolName === "establish_design_dna" ||
    toolName === "save_memory" ||
    toolName === "update_memory" ||
    toolName === "delete_memory" ||
    toolName === "update_project_context" ||
    toolName === "open_app" ||
    toolName === "tap" ||
    toolName === "long_press" ||
    toolName === "swipe" ||
    toolName === "scroll" ||
    toolName === "type_text" ||
    toolName === "press_back" ||
    toolName === "press_home" ||
    toolName === "press_enter" ||
    toolName === "execute_android_action" ||
    isEren7bMutatingTool(toolName)
  );
}

const shared7bHelpers: ErenSharedToolHelpers = {
  protectedPathPattern: PROTECTED_PATH_PATTERN,
  assertErenSafePath,
  assertNotBinaryFile,
  fileExistsOnDisk,
  countOccurrences,
  findNearestMatchingLines,
  buildUnifiedDiff,
  recordChangedFileOnSession,
  buildSecretFreeCheckEnv,
  runFixedProcess,
};

function resolvePreviewProjectDir(
  workspaceOwnerId: string,
  projectId: string,
): Promise<string> {
  const standardDir = workspacePath(workspaceOwnerId, projectId);
  if (existsSync(standardDir)) {
    return Promise.resolve(standardDir);
  }
  const testDir = join(tmpdir(), "eren-test-workspaces", workspaceOwnerId, projectId);
  if (existsSync(testDir)) {
    return Promise.resolve(testDir);
  }
  return ensureWorkspace(workspaceOwnerId, projectId);
}

function resolveScreenshotViewportList(rawViewport: unknown): {
  viewports: ErenViewportSpec[];
  deviceLabel: string;
} {
  const normalized =
    typeof rawViewport === "string" ? rawViewport.trim().toLowerCase() : "both";
  if (normalized === "mobile") {
    return { viewports: [{ ...EREN_VIEWPORT_PRESETS.mobile }], deviceLabel: "390px" };
  }
  if (normalized === "tablet") {
    return { viewports: [{ ...EREN_VIEWPORT_PRESETS.tablet }], deviceLabel: "768px" };
  }
  if (normalized === "desktop") {
    return { viewports: [{ ...EREN_VIEWPORT_PRESETS.desktop }], deviceLabel: "1440px" };
  }
  if (normalized === "all") {
    return {
      viewports: [
        { ...EREN_VIEWPORT_PRESETS.desktop },
        { ...EREN_VIEWPORT_PRESETS.tablet },
        { ...EREN_VIEWPORT_PRESETS.mobile },
      ],
      deviceLabel: "390px",
    };
  }
  // Default "both": desktop 1440x900 (scaled to max-width 1280px) + mobile 390x844
  return {
    viewports: [
      { ...EREN_VIEWPORT_PRESETS.desktop },
      { ...EREN_VIEWPORT_PRESETS.mobile },
    ],
    deviceLabel: "390px",
  };
}

async function resolvePreviewTargetUrl(input: {
  workspaceOwnerId: string;
  projectId: string;
  rawPath?: string;
  rootDir: string;
}): Promise<{
  ok: true;
  url: string;
  entryPath: string;
  targetSource: "active_dev_server" | "static_preview";
  previewServerUsed: boolean;
  activeDevServerPort?: number;
  close: () => Promise<void>;
} | {
  ok: false;
  entryPath: string;
  error: string;
}> {
  const { workspaceOwnerId, projectId, rawPath, rootDir } = input;
  const trimmedPath = typeof rawPath === "string" ? rawPath.trim() : "";

  let runningProc = getRunningProcessForProject(projectId, workspaceOwnerId);
  if (runningProc && runningProc.running && runningProc.state === "starting") {
    for (let i = 0; i < 15; i += 1) {
      const checked = await checkProcessHealth(projectId, workspaceOwnerId, runningProc.name);
      if (checked && checked.state === "listening") {
        runningProc = checked;
        break;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  if (runningProc && runningProc.running && runningProc.port > 0) {
    const routeSuffix = trimmedPath
      ? trimmedPath.startsWith("/")
        ? trimmedPath
        : `/${trimmedPath.replace(/^index\.html?$/i, "")}`
      : "/";
    return {
      ok: true,
      url: `http://127.0.0.1:${runningProc.port}${routeSuffix}`,
      entryPath: routeSuffix,
      targetSource: "active_dev_server",
      previewServerUsed: true,
      activeDevServerPort: runningProc.port,
      close: async () => {},
    };
  }

  let safePath = assertErenSafePath(trimmedPath || "index.html");
  let absPath = path.join(rootDir, safePath);
  const existsAsFile = async (p: string): Promise<boolean> => {
    try {
      const st = await fs.stat(p);
      return st.isFile();
    } catch {
      return false;
    }
  };

  if (!(await existsAsFile(absPath))) {
    if (!trimmedPath) {
      const fallbackCandidates = [
        "index.html",
        "index.htm",
        "dist/index.html",
        "build/index.html",
        "out/index.html",
        "public/index.html",
      ];
      const found = [];
      for (const c of fallbackCandidates) {
        if (await existsAsFile(path.join(rootDir, c))) {
          found.push(c);
          break;
        }
      }
      if (found.length > 0) {
        safePath = found[0]!;
        absPath = path.join(rootDir, safePath);
      } else {
        return {
          ok: false,
          entryPath: safePath,
          error: `Entry file '${safePath}' does not exist in workspace.`,
        };
      }
    } else {
      try {
        const stat = await fs.stat(absPath);
        if (!stat.isFile()) {
          return {
            ok: false,
            entryPath: safePath,
            error: `Entry file '${safePath}' is not a regular file.`,
          };
        }
      } catch {
        return {
          ok: false,
          entryPath: safePath,
          error: `Entry file '${safePath}' does not exist in workspace.`,
        };
      }
    }
  }

  const previewSrv = await startEphemeralErenPreviewServer({
    ownerId: workspaceOwnerId,
    projectId,
    rootDir,
    entryRelPath: safePath,
  });

  return {
    ok: true,
    url: previewSrv.url,
    entryPath: safePath,
    targetSource: "static_preview",
    previewServerUsed: true,
    close: () => previewSrv.close(),
  };
}

export async function executeErenPreviewCheck(input: {
  workspaceOwnerId: string;
  projectId: string;
  path?: string;
  viewport?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  runner?: ErenLoopConfig["previewCheckRunner"];
}): Promise<Record<string, unknown>> {
  const timeoutMs = Math.max(
    1_000,
    Math.min(30_000, Math.floor(input.timeoutMs ?? EREN_BROWSER_DEFAULT_TIMEOUT_MS)),
  );
  const viewportSpec = resolveViewportSpec({
    preset: input.viewport,
    fallback: "mobile",
  });
  const deviceLabel = `${viewportSpec.width}px`;
  const root = await resolvePreviewProjectDir(input.workspaceOwnerId, input.projectId);
  const resolvedTarget = await resolvePreviewTargetUrl({
    workspaceOwnerId: input.workspaceOwnerId,
    projectId: input.projectId,
    rawPath: input.path,
    rootDir: root,
  });

  if (!resolvedTarget.ok) {
    return {
      ok: false,
      available: true,
      device: deviceLabel,
      viewport: viewportSpec.label,
      entryPath: resolvedTarget.entryPath,
      previewServerUsed: true,
      error: resolvedTarget.error,
    };
  }

  try {
    if (input.runner) {
      const custom = await input.runner({
        url: resolvedTarget.url,
        viewport: viewportSpec.preset,
        timeoutMs,
        signal: input.signal,
      });
      return {
        device: deviceLabel,
        viewport: viewportSpec.label,
        entryPath: resolvedTarget.entryPath,
        previewServerUsed: resolvedTarget.previewServerUsed,
        targetSource: resolvedTarget.targetSource,
        ...(resolvedTarget.activeDevServerPort ? { activeDevServerPort: resolvedTarget.activeDevServerPort } : {}),
        ...custom,
      };
    }

    const workerOut = await runErenBrowserWorker<ErenBrowserCheckWorkerResult>(
      {
        mode: "check",
        url: resolvedTarget.url,
        timeoutMs,
        viewport: viewportSpec,
      },
      {
        signal: input.signal,
        timeoutMs,
      },
    );

    if (workerOut.aborted) {
      throw new DOMException("preview_check was cancelled.", "AbortError");
    }

    if (
      !workerOut.resolution.executablePath ||
      !workerOut.resolution.playwrightAvailable
    ) {
      return {
        ok: false,
        available: false,
        skipped: true,
        device: deviceLabel,
        viewport: viewportSpec.label,
        entryPath: resolvedTarget.entryPath,
        previewServerUsed: resolvedTarget.previewServerUsed,
        targetSource: resolvedTarget.targetSource,
        consoleErrors: [],
        console_errors: [],
        consoleErrorCount: 0,
        pageErrors: [],
        pageErrorCount: 0,
        failedRequests: [],
        failed_requests: [],
        failedRequestCount: 0,
        horizontalOverflow: false,
        horizontal_overflow_at_390px: false,
        reason:
          workerOut.resolution.reason ||
          "NOT VERIFIED: Headless browser not available in container environment.",
      };
    }

    if (workerOut.timedOut || !workerOut.result) {
      return {
        ok: false,
        available: true,
        timedOut: workerOut.timedOut,
        device: deviceLabel,
        viewport: viewportSpec.label,
        entryPath: resolvedTarget.entryPath,
        previewServerUsed: resolvedTarget.previewServerUsed,
        targetSource: resolvedTarget.targetSource,
        consoleErrors: [],
        consoleErrorCount: 0,
        pageErrors: [],
        pageErrorCount: 0,
        failedRequests: [],
        failedRequestCount: 0,
        executablePath: workerOut.resolution.executablePath,
        durationMs: workerOut.durationMs,
        error:
          workerOut.stderr ||
          `preview_check timed out after ${timeoutMs}ms.`,
      };
    }

    const parsed = workerOut.result;
    const consoleErrors = Array.isArray(parsed.consoleErrors) ? parsed.consoleErrors : [];
    const pageErrors = Array.isArray(parsed.pageErrors) ? parsed.pageErrors : [];
    const failedRequests = Array.isArray(parsed.failedRequests) ? parsed.failedRequests : [];
    const horizontalOverflow = Boolean(parsed.horizontalOverflow);

    return {
      ok: Boolean(parsed.ok),
      available: true,
      device: deviceLabel,
      viewport: viewportSpec.label,
      entryPath: resolvedTarget.entryPath,
      previewServerUsed: resolvedTarget.previewServerUsed,
      targetSource: resolvedTarget.targetSource,
      ...(resolvedTarget.activeDevServerPort ? { activeDevServerPort: resolvedTarget.activeDevServerPort } : {}),
      pageTitle: parsed.pageTitle ?? "",
      page_title: parsed.pageTitle ?? "",
      consoleErrors,
      console_errors: consoleErrors,
      consoleErrorCount: consoleErrors.length,
      pageErrors,
      pageErrorCount: pageErrors.length,
      failedRequests,
      failed_requests: failedRequests,
      failedRequestCount: failedRequests.length,
      outline: Array.isArray(parsed.outline) ? parsed.outline : [],
      horizontalOverflow,
      horizontal_overflow_at_390px: horizontalOverflow,
      scrollWidth: parsed.scrollWidth,
      innerWidth: parsed.innerWidth,
      domSummary: parsed.domSummary,
      executablePath: workerOut.resolution.executablePath,
      durationMs: workerOut.durationMs,
      ...(parsed.error ? { error: parsed.error } : {}),
    };
  } finally {
    await resolvedTarget.close();
  }
}

export interface ErenPreviewScreenshotMetadata {
  label: string;
  viewport: string;
  cssWidth: number;
  cssHeight: number;
  width: number;
  height: number;
  mimeType: "image/jpeg" | "image/png";
  byteLength: number;
  horizontalOverflow: boolean;
}

export interface ErenPreviewScreenshotResult {
  ok: boolean;
  available: boolean;
  skipped?: boolean;
  timedOut?: boolean;
  device: string;
  entryPath: string;
  previewServerUsed: boolean;
  targetSource?: "active_dev_server" | "static_preview";
  activeDevServerPort?: number;
  pageTitle?: string;
  consoleErrors: string[];
  consoleErrorCount: number;
  pageErrors: string[];
  pageErrorCount: number;
  failedRequests: string[];
  failedRequestCount: number;
  overflow390px: boolean;
  horizontalOverflow: boolean;
  screenshots: ErenPreviewScreenshotMetadata[];
  media: ErenToolMediaAttachment[];
  executablePath?: string | null;
  durationMs?: number;
  reason?: string;
  notes?: string;
  error?: string;
}

export async function executeErenPreviewScreenshot(input: {
  workspaceOwnerId: string;
  projectId: string;
  path?: string;
  viewport?: string;
  format?: "jpeg" | "png";
  timeoutMs?: number;
  signal?: AbortSignal;
  runner?: ErenLoopConfig["previewScreenshotRunner"];
}): Promise<ErenPreviewScreenshotResult> {
  let safeRel = input.path ? assertErenSafePath(input.path) : "index.html";
  const { viewports, deviceLabel } = resolveScreenshotViewportList(input.viewport);
  const format: "jpeg" | "png" = input.format === "png" ? "png" : "jpeg";
  const timeoutMs = Math.max(
    1_000,
    Math.min(30_000, Math.floor(input.timeoutMs ?? EREN_BROWSER_DEFAULT_TIMEOUT_MS)),
  );

  let projectDir = "";
  try {
    projectDir = await resolvePreviewProjectDir(input.workspaceOwnerId, input.projectId);
  } catch {
    projectDir = join(tmpdir(), "eren-test-workspaces", input.workspaceOwnerId, input.projectId);
  }

  if (!existsSync(projectDir)) {
    return {
      ok: false,
      available: false,
      device: deviceLabel,
      entryPath: safeRel,
      previewServerUsed: false,
      consoleErrors: [],
      consoleErrorCount: 0,
      pageErrors: [],
      pageErrorCount: 0,
      failedRequests: [],
      failedRequestCount: 0,
      overflow390px: false,
      horizontalOverflow: false,
      screenshots: [],
      media: [],
      error: `Project workspace directory does not exist at '${projectDir}'.`,
    };
  }

  const resolvedTarget = await resolvePreviewTargetUrl({
    workspaceOwnerId: input.workspaceOwnerId,
    projectId: input.projectId,
    rawPath: input.path,
    rootDir: projectDir,
  });

  if (!resolvedTarget.ok) {
    return {
      ok: false,
      available: true,
      device: deviceLabel,
      entryPath: resolvedTarget.entryPath,
      previewServerUsed: false,
      consoleErrors: [],
      consoleErrorCount: 0,
      pageErrors: [],
      pageErrorCount: 0,
      failedRequests: [],
      failedRequestCount: 0,
      overflow390px: false,
      horizontalOverflow: false,
      screenshots: [],
      media: [],
      error: resolvedTarget.error,
    };
  }
  safeRel = resolvedTarget.entryPath;

  try {
    if (input.runner) {
      const startedAt = Date.now();
      const custom = await input.runner({
        url: resolvedTarget.url,
        entryPath: safeRel,
        viewports: viewports.map((v) => v.preset),
        format,
        timeoutMs,
        signal: input.signal,
      });
      const rawShots = Array.isArray(custom.screenshots) ? custom.screenshots : [];
      const media: ErenToolMediaAttachment[] = rawShots.map((shot) => ({
        mimeType: shot.mimeType,
        data: shot.dataBase64,
        label: shot.label,
        viewport: shot.viewport,
        cssWidth: shot.cssWidth,
        cssHeight: shot.cssHeight,
        width: shot.width,
        height: shot.height,
        byteLength: shot.byteLength,
        entryPath: safeRel,
      }));
      const screenshots: ErenPreviewScreenshotMetadata[] = rawShots.map((shot) => ({
        label: shot.label,
        viewport: shot.viewport,
        cssWidth: shot.cssWidth,
        cssHeight: shot.cssHeight,
        width: shot.width,
        height: shot.height,
        mimeType: shot.mimeType,
        byteLength: shot.byteLength,
        horizontalOverflow: Boolean(shot.horizontalOverflow),
      }));
      const consoleErrors = Array.isArray(custom.consoleErrors) ? custom.consoleErrors : [];
      const pageErrors = Array.isArray(custom.pageErrors) ? custom.pageErrors : [];
      const failedRequests = Array.isArray(custom.failedRequests) ? custom.failedRequests : [];
      return {
        ok: Boolean(custom.ok),
        available: Boolean(custom.available),
        device: deviceLabel,
        entryPath: safeRel,
        previewServerUsed: true,
        targetSource: resolvedTarget.targetSource,
        ...(resolvedTarget.activeDevServerPort ? { activeDevServerPort: resolvedTarget.activeDevServerPort } : {}),
        pageTitle: custom.pageTitle ?? "",
        consoleErrors,
        consoleErrorCount: consoleErrors.length,
        pageErrors,
        pageErrorCount: pageErrors.length,
        failedRequests,
        failedRequestCount: failedRequests.length,
        overflow390px: Boolean(custom.overflow390px),
        horizontalOverflow: Boolean(custom.horizontalOverflow ?? custom.overflow390px),
        screenshots,
        media,
        durationMs: Date.now() - startedAt,
        ...(custom.error ? { error: custom.error } : {}),
      };
    }

    const workerOut = await runErenBrowserWorker<ErenBrowserScreenshotWorkerResult>(
      {
        mode: "screenshot",
        url: resolvedTarget.url,
        timeoutMs,
        viewports,
        format,
        quality: EREN_DEFAULT_JPEG_QUALITY,
      },
      {
        signal: input.signal,
        timeoutMs,
      },
    );

    if (workerOut.aborted) {
      throw new DOMException("preview_screenshot was cancelled.", "AbortError");
    }

    if (
      !workerOut.resolution.executablePath ||
      !workerOut.resolution.playwrightAvailable
    ) {
      return {
        ok: false,
        available: false,
        skipped: true,
        device: deviceLabel,
        entryPath: safeRel,
        previewServerUsed: true,
        targetSource: resolvedTarget.targetSource,
        ...(resolvedTarget.activeDevServerPort ? { activeDevServerPort: resolvedTarget.activeDevServerPort } : {}),
        consoleErrors: [],
        consoleErrorCount: 0,
        pageErrors: [],
        pageErrorCount: 0,
        failedRequests: [],
        failedRequestCount: 0,
        overflow390px: false,
        horizontalOverflow: false,
        screenshots: [],
        media: [],
        executablePath: null,
        durationMs: workerOut.durationMs,
        reason:
          workerOut.resolution.reason ||
          "NOT VERIFIED: Headless Chromium screenshot unavailable in container environment.",
        notes: "Headless Chromium screenshot unavailable in container environment.",
      };
    }

    if (workerOut.timedOut || !workerOut.result) {
      return {
        ok: false,
        available: true,
        timedOut: workerOut.timedOut,
        device: deviceLabel,
        entryPath: safeRel,
        previewServerUsed: true,
        targetSource: resolvedTarget.targetSource,
        ...(resolvedTarget.activeDevServerPort ? { activeDevServerPort: resolvedTarget.activeDevServerPort } : {}),
        consoleErrors: [],
        consoleErrorCount: 0,
        pageErrors: [],
        pageErrorCount: 0,
        failedRequests: [],
        failedRequestCount: 0,
        overflow390px: false,
        horizontalOverflow: false,
        screenshots: [],
        media: [],
        executablePath: workerOut.resolution.executablePath,
        durationMs: workerOut.durationMs,
        error:
          workerOut.stderr ||
          `preview_screenshot timed out after ${timeoutMs}ms.`,
      };
    }

    const parsed = workerOut.result;
    const rawShots = Array.isArray(parsed.screenshots) ? parsed.screenshots : [];
    const media: ErenToolMediaAttachment[] = rawShots.map((shot) => ({
      mimeType: shot.mimeType,
      data: shot.dataBase64,
      label: shot.label,
      viewport: shot.viewport,
      cssWidth: shot.cssWidth,
      cssHeight: shot.cssHeight,
      width: shot.width,
      height: shot.height,
      byteLength: shot.byteLength,
      entryPath: safeRel,
    }));
    const screenshots: ErenPreviewScreenshotMetadata[] = rawShots.map((shot) => ({
      label: shot.label,
      viewport: shot.viewport,
      cssWidth: shot.cssWidth,
      cssHeight: shot.cssHeight,
      width: shot.width,
      height: shot.height,
      mimeType: shot.mimeType,
      byteLength: shot.byteLength,
      horizontalOverflow: Boolean(shot.horizontalOverflow),
    }));
    const consoleErrors = Array.isArray(parsed.consoleErrors) ? parsed.consoleErrors : [];
    const pageErrors = Array.isArray(parsed.pageErrors) ? parsed.pageErrors : [];
    const failedRequests = Array.isArray(parsed.failedRequests) ? parsed.failedRequests : [];

    return {
      ok: Boolean(parsed.ok),
      available: Boolean(parsed.available),
      device: deviceLabel,
      entryPath: safeRel,
      previewServerUsed: true,
      targetSource: resolvedTarget.targetSource,
      ...(resolvedTarget.activeDevServerPort ? { activeDevServerPort: resolvedTarget.activeDevServerPort } : {}),
      pageTitle: parsed.pageTitle ?? "",
      consoleErrors,
      consoleErrorCount: consoleErrors.length,
      pageErrors,
      pageErrorCount: pageErrors.length,
      failedRequests,
      failedRequestCount: failedRequests.length,
      overflow390px: Boolean(parsed.overflow390px),
      horizontalOverflow: Boolean(parsed.horizontalOverflow),
      screenshots,
      media,
      executablePath: workerOut.resolution.executablePath,
      durationMs: workerOut.durationMs,
      ...(parsed.error ? { error: parsed.error } : {}),
    };
  } finally {
    await resolvedTarget.close();
  }
}

export async function executeErenRunVisualQa(input: {
  session: ErenSessionState;
  path?: string;
  timeoutMs?: number;
  aiAssessment?: VisualQaAiAssessment | null;
  fixesApplied?: VisualQaFix[];
  signal?: AbortSignal;
  runner?: ErenLoopConfig["runVisualQaRunner"];
}): Promise<{
  report: VisualQaRunRecord;
  media: ErenToolMediaAttachment[];
}> {
  const startedAt = Date.now();
  const iteration = (input.session.visualQaCount ?? 0) + 1;
  input.session.visualQaCount = iteration;

  const timeoutMs = Math.max(
    1_000,
    Math.min(30_000, Math.floor(input.timeoutMs ?? EREN_BROWSER_DEFAULT_TIMEOUT_MS)),
  );
  const viewports: ErenViewportSpec[] = [
    { ...EREN_VIEWPORT_PRESETS.desktop },
    { ...EREN_VIEWPORT_PRESETS.tablet },
    { ...EREN_VIEWPORT_PRESETS.mobile },
  ];

  const rawPath = typeof input.path === "string" ? input.path.trim() : "";
  const runningProc = getRunningProcessForProject(
    input.session.projectId,
    input.session.workspaceOwnerId,
  );

  let targetUrl = "";
  let targetSource: "active_dev_server" | "static_preview" | "fixture" = "static_preview";
  let resolvedEntryPath = rawPath || "index.html";
  let closePreviewServer: (() => Promise<void>) | undefined;

  if (runningProc && runningProc.running && runningProc.port > 0) {
    const routeSuffix = rawPath
      ? rawPath.startsWith("/")
        ? rawPath
        : `/${rawPath.replace(/^index\.html?$/i, "")}`
      : "/";
    targetUrl = `http://127.0.0.1:${runningProc.port}${routeSuffix}`;
    targetSource = "active_dev_server";
    resolvedEntryPath = routeSuffix;
  } else {
    let projectDir = "";
    try {
      projectDir = await resolvePreviewProjectDir(
        input.session.workspaceOwnerId,
        input.session.projectId,
      );
    } catch {
      projectDir = join(
        tmpdir(),
        "eren-test-workspaces",
        input.session.workspaceOwnerId,
        input.session.projectId,
      );
    }

    let candidateRel = rawPath ? assertErenSafePath(rawPath) : "index.html";
    if (!existsSync(join(projectDir, candidateRel))) {
      const candidates = ["index.html", "dist/index.html", "public/index.html", "index.htm"];
      const found = candidates.find((c) => existsSync(join(projectDir, c)));
      if (found) {
        candidateRel = found;
      }
    }
    resolvedEntryPath = candidateRel;

    if (!existsSync(projectDir) || !existsSync(join(projectDir, candidateRel))) {
      if (!input.runner) {
        const unavailableReport = buildUnavailableVisualQaReport({
          iteration,
          entryPath: resolvedEntryPath,
          targetUrl: "(none)",
          targetSource: "static_preview",
          reason: `No running dev server and no entry HTML file ('${resolvedEntryPath}') found in workspace.`,
          stopReason: "missing_screenshots",
          durationMs: Date.now() - startedAt,
        });
        input.session.visualQaRuns = [...(input.session.visualQaRuns ?? []), unavailableReport];
        return { report: unavailableReport, media: [] };
      }
      targetUrl = `http://127.0.0.1:0/${candidateRel}`;
      targetSource = "fixture";
    } else {
      const previewSrv = await startEphemeralErenPreviewServer({
        ownerId: input.session.workspaceOwnerId,
        projectId: input.session.projectId,
        rootDir: projectDir,
        entryRelPath: candidateRel,
      });
      targetUrl = previewSrv.url;
      targetSource = input.runner ? "fixture" : "static_preview";
      closePreviewServer = previewSrv.close;
    }
  }

  try {
    const designDna = await visualFoundryService
      .getDesignDna(input.session.workspaceOwnerId, input.session.projectId, {
        inspectWorkspace: false,
      })
      .catch(() => null);

    let captures: VisualQaViewportWorkerCapture[] = [];
    let verificationStatus: "REAL" | "FIXTURE" = input.runner ? "FIXTURE" : "REAL";
    let workerErrorReason = "";

    if (input.runner) {
      const custom = await input.runner({
        url: targetUrl,
        entryPath: resolvedEntryPath,
        viewports: viewports.map((v) => v.preset as "desktop" | "tablet" | "mobile"),
        timeoutMs,
        signal: input.signal,
      });
      if (!custom.available) {
        const report = buildUnavailableVisualQaReport({
          iteration,
          entryPath: resolvedEntryPath,
          targetUrl,
          targetSource,
          reason: custom.reason || custom.error || "NOT VERIFIED: Visual QA browser unavailable.",
          stopReason: "browser_unavailable",
          durationMs: Date.now() - startedAt,
        });
        input.session.visualQaRuns = [...(input.session.visualQaRuns ?? []), report];
        return { report, media: [] };
      }
      captures = Array.isArray(custom.captures) ? custom.captures : [];
      verificationStatus = "FIXTURE";
    } else {
      const workerOut = await runErenBrowserWorker<ErenBrowserVisualQaWorkerResult>(
        {
          mode: "visual_qa",
          url: targetUrl,
          timeoutMs,
          viewports,
          format: "jpeg",
          quality: EREN_DEFAULT_JPEG_QUALITY,
        },
        {
          signal: input.signal,
          timeoutMs,
        },
      );

      if (workerOut.aborted) {
        throw new DOMException("run_visual_qa was cancelled.", "AbortError");
      }

      if (
        !workerOut.resolution.executablePath ||
        !workerOut.resolution.playwrightAvailable
      ) {
        const report = buildUnavailableVisualQaReport({
          iteration,
          entryPath: resolvedEntryPath,
          targetUrl,
          targetSource,
          reason:
            workerOut.resolution.reason ||
            "NOT VERIFIED: Headless Chromium is unavailable in this environment.",
          stopReason: "browser_unavailable",
          durationMs: Date.now() - startedAt,
        });
        input.session.visualQaRuns = [...(input.session.visualQaRuns ?? []), report];
        return { report, media: [] };
      }

      if (workerOut.timedOut || !workerOut.result) {
        workerErrorReason =
          workerOut.stderr || `run_visual_qa timed out after ${timeoutMs}ms.`;
      } else if (!workerOut.result.available) {
        workerErrorReason =
          workerOut.result.error || "Headless Chromium did not return an available session.";
      } else {
        captures = Array.isArray(workerOut.result.captures)
          ? workerOut.result.captures
          : [];
        if (workerOut.result.error && captures.length === 0) {
          workerErrorReason = workerOut.result.error;
        }
      }
    }

    const validScreenshots = captures.filter(
      (c) => typeof c.dataBase64 === "string" && c.dataBase64.length > 0,
    );
    if (validScreenshots.length === 0) {
      const report = buildUnavailableVisualQaReport({
        iteration,
        entryPath: resolvedEntryPath,
        targetUrl,
        targetSource,
        reason:
          workerErrorReason ||
          "NOT VERIFIED: Visual QA could not obtain rendered viewport screenshots.",
        stopReason: workerErrorReason && /unavailable/i.test(workerErrorReason)
          ? "browser_unavailable"
          : "missing_screenshots",
        durationMs: Date.now() - startedAt,
      });
      input.session.visualQaRuns = [...(input.session.visualQaRuns ?? []), report];
      return { report, media: [] };
    }

    const report = buildVisualQaReport({
      iteration,
      entryPath: resolvedEntryPath,
      targetUrl,
      targetSource,
      verificationStatus,
      captures,
      designDna,
      aiAssessment: input.aiAssessment ?? null,
      fixesApplied: input.fixesApplied ?? [],
      previousRuns: input.session.visualQaRuns ?? [],
      durationMs: Date.now() - startedAt,
    });

    // Attach at most 2 screenshots (Desktop + Mobile) for multimodal Gemini inspection
    const desktopCap = captures.find((c) => c.viewport === "desktop") ?? validScreenshots[0];
    const mobileCap = captures.find((c) => c.viewport === "mobile");
    const chosenForModel = [desktopCap, ...(mobileCap && mobileCap !== desktopCap ? [mobileCap] : [])]
      .filter((c): c is VisualQaViewportWorkerCapture => Boolean(c && c.dataBase64))
      .slice(0, 2);

    const media: ErenToolMediaAttachment[] = chosenForModel.map((cap) => ({
      mimeType: cap.mimeType,
      data: cap.dataBase64,
      label: cap.label,
      viewport: cap.viewport,
      cssWidth: cap.cssWidth,
      cssHeight: cap.cssHeight,
      width: cap.width,
      height: cap.height,
      byteLength: cap.byteLength,
      entryPath: resolvedEntryPath,
    }));

    input.session.visualQaRuns = [...(input.session.visualQaRuns ?? []), report];
    return { report, media };
  } finally {
    if (closePreviewServer) {
      await closePreviewServer().catch(() => undefined);
    }
  }
}

export async function executeErenToolCall(input: {
  session: ErenSessionState;
  readSet: Set<string>;
  toolName: string;
  args: Record<string, unknown>;
  toolCallId?: string;
  retryCount?: number;
  modelClient?: ErenModelClient;
  config?: ErenLoopConfig;
  signal?: AbortSignal;
  onEvent?: (
    type:
      | "file_changed"
      | "check_completed"
      | "plan_updated"
      | "terminal_output"
      | "android_action"
      | "android_approval_required",
    message: string,
    extra?: Record<string, unknown>,
  ) => void;
}): Promise<{
  ok: boolean;
  executionId: string;
  executionState: ErenToolExecutionState;
  errorCategory?: ErenToolErrorCategory;
  result: Record<string, unknown>;
  media?: ErenToolMediaAttachment[];
}> {
  const { session, readSet, toolName, args: rawInputArgs, modelClient, config, signal, onEvent } = input;
  const executionId = createExecutionId(toolName);
  const startedAtMs = Date.now();
  const startedAtIso = new Date(startedAtMs).toISOString();
  const safeArgsObject: Record<string, unknown> =
    rawInputArgs && typeof rawInputArgs === "object" && !Array.isArray(rawInputArgs) ? rawInputArgs : {};
  const idempotencyKey = buildToolIdempotencyKey(toolName, safeArgsObject);

  if (signal?.aborted) {
    recordToolExecutionTrace(session, {
      executionId,
      toolCallId: input.toolCallId,
      toolName,
      idempotencyKey,
      executionState: "CANCELLED",
      ok: false,
      invoked: false,
      validated: false,
      authenticated: false,
      completed: false,
      resultValidated: false,
      deliveredToCaller: false,
      attemptCount: 0,
      errorCategory: "cancelled",
      error: `Tool '${toolName}' aborted before execution.`,
      durationMs: Date.now() - startedAtMs,
      startedAt: startedAtIso,
      completedAt: new Date().toISOString(),
    });
    throw new DOMException(`Tool '${toolName}' cancelled before execution.`, "AbortError");
  }

  const isWrite =
    isMutatingTool(toolName) ||
    (toolName === "summon_titan" && safeArgsObject.execution_mode === "write_enabled") ||
    (toolName === "mobile_autonomy_task" &&
      safeArgsObject.action !== "status" &&
      safeArgsObject.action !== "list_capabilities");

  // Verify multi-user workspace ownership & role on every tool invocation (Wall 1)
  const access = await resolveWorkspaceAccess(session.ownerId, session.projectId);
  if (!access || access.ownerId !== session.workspaceOwnerId) {
    const deniedMsg = "Workspace access denied: you do not have permission for this project.";
    await recordGovernanceAudit({
      userId: session.ownerId,
      workspaceId: session.workspaceId,
      action: `eren_tool:${toolName}`,
      resourceType: "eren_session",
      resourceId: session.id,
      status: "denied",
      metadata: { reason: "workspace_access_denied", projectId: session.projectId, executionId },
    });
    recordToolExecutionTrace(session, {
      executionId,
      toolCallId: input.toolCallId,
      toolName,
      idempotencyKey,
      executionState: "BLOCKED",
      ok: false,
      invoked: false,
      validated: false,
      authenticated: false,
      completed: false,
      resultValidated: false,
      deliveredToCaller: false,
      attemptCount: 0,
      errorCategory: "permission_denied",
      error: deniedMsg,
      durationMs: Date.now() - startedAtMs,
      startedAt: startedAtIso,
      completedAt: new Date().toISOString(),
    });
    return {
      ok: false,
      executionId,
      executionState: "BLOCKED",
      errorCategory: "permission_denied",
      result: {
        ok: false,
        executionId,
        executionState: "BLOCKED",
        errorCategory: "permission_denied",
        error: deniedMsg,
      },
    };
  }
  if (isWrite ? !canWriteWorkspace(access.role) : !canReadWorkspace(access.role)) {
    const roleMsg = `Workspace role '${access.role}' cannot execute '${toolName}'.`;
    await recordGovernanceAudit({
      userId: session.ownerId,
      workspaceId: session.workspaceId,
      action: `eren_tool:${toolName}`,
      resourceType: "eren_session",
      resourceId: session.id,
      status: "denied",
      metadata: { reason: "insufficient_role", role: access.role, executionId },
    });
    recordToolExecutionTrace(session, {
      executionId,
      toolCallId: input.toolCallId,
      toolName,
      idempotencyKey,
      executionState: "BLOCKED",
      ok: false,
      invoked: false,
      validated: false,
      authenticated: false,
      completed: false,
      resultValidated: false,
      deliveredToCaller: false,
      attemptCount: 0,
      errorCategory: "permission_denied",
      error: roleMsg,
      durationMs: Date.now() - startedAtMs,
      startedAt: startedAtIso,
      completedAt: new Date().toISOString(),
    });
    return {
      ok: false,
      executionId,
      executionState: "BLOCKED",
      errorCategory: "permission_denied",
      result: {
        ok: false,
        executionId,
        executionState: "BLOCKED",
        errorCategory: "permission_denied",
        error: roleMsg,
      },
    };
  }

  // Centralized schema & semantic contract validation before executing any handler
  const schemaCheck = validateErenToolArguments(toolName, rawInputArgs, getErenFunctionDeclarations());
  if (!schemaCheck.ok) {
    const validationState: ErenToolExecutionState =
      schemaCheck.code === "unknown_tool" ? "BLOCKED" : "FAILED";
    await recordGovernanceAudit({
      userId: session.ownerId,
      workspaceId: session.workspaceId,
      action: `eren_tool:${toolName}`,
      resourceType: "eren_session",
      resourceId: session.id,
      status: schemaCheck.code === "unknown_tool" ? "denied" : "failed",
      metadata: {
        tool: toolName,
        executionId,
        code: schemaCheck.code,
        error: schemaCheck.error.slice(0, 300),
      },
    });
    recordToolExecutionTrace(session, {
      executionId,
      toolCallId: input.toolCallId,
      toolName,
      idempotencyKey,
      executionState: validationState,
      ok: false,
      invoked: false,
      validated: false,
      authenticated: true,
      completed: false,
      resultValidated: false,
      deliveredToCaller: false,
      attemptCount: 0,
      errorCategory: "validation_failure",
      error: schemaCheck.error,
      durationMs: Date.now() - startedAtMs,
      startedAt: startedAtIso,
      completedAt: new Date().toISOString(),
    });
    return {
      ok: false,
      executionId,
      executionState: validationState,
      errorCategory: "validation_failure",
      result: {
        ok: false,
        executionId,
        executionState: validationState,
        errorCategory: "validation_failure",
        code: schemaCheck.code,
        error: schemaCheck.error,
      },
    };
  }
  const args = schemaCheck.normalizedArgs;

  try {
    if (TITAN_MUTATING_FILE_TOOLS.has(toolName)) {
      const lockTargetPaths = extractTargetPathsForLock(toolName, safeArgsObject);
      if (lockTargetPaths.length > 0) {
        const lockConflict = getTitanFileLockConflict({
          workspaceOwnerId: session.workspaceOwnerId,
          projectId: session.projectId,
          paths: lockTargetPaths,
          holderId: config?.titanWorkerId,
        });
        if (lockConflict) {
          const lockErr = `Workspace file lock conflict: '${lockConflict.path}' is currently locked by ${lockConflict.titanName} (${lockConflict.holderId}).`;
          recordToolExecutionTrace(session, {
            executionId,
            toolCallId: input.toolCallId,
            toolName,
            idempotencyKey,
            executionState: "BLOCKED",
            ok: false,
            invoked: false,
            validated: true,
            authenticated: true,
            completed: false,
            resultValidated: false,
            deliveredToCaller: false,
            attemptCount: 0,
            errorCategory: "lock_conflict",
            error: lockErr,
            durationMs: Date.now() - startedAtMs,
            startedAt: startedAtIso,
            completedAt: new Date().toISOString(),
          });
          return {
            ok: false,
            executionId,
            executionState: "BLOCKED",
            errorCategory: "lock_conflict",
            result: {
              ok: false,
              executionId,
              executionState: "BLOCKED",
              errorCategory: "lock_conflict",
              code: "FILE_LOCK_CONFLICT",
              lockedPath: lockConflict.path,
              lockedByTitan: lockConflict.titanName,
              lockedByWorkerId: lockConflict.holderId,
              error: lockErr,
            },
          };
        }
      }
    }

    let output: Record<string, unknown>;
    let mediaAttachments: ErenToolMediaAttachment[] = [];

    switch (toolName) {
      case "list_files": {
        const rawDir = typeof args.path === "string" ? args.path.trim() : "";
        const safeDir = rawDir && rawDir !== "." ? assertErenSafePath(rawDir) : "";
        const entries = await listWorkspace(
          session.workspaceOwnerId,
          session.projectId,
          safeDir,
        );
        const files = entries
          .filter((entry) => !PROTECTED_PATH_PATTERN.test(entry.path))
          .slice(0, 500);
        output = {
          ok: true,
          path: safeDir || ".",
          files,
          truncated: entries.length > files.length,
        };
        break;
      }

      case "read_file": {
        const safePath = assertErenSafePath(args.path);
        assertNotBinaryFile(safePath);
        const file = await readWorkspaceFile(
          session.workspaceOwnerId,
          session.projectId,
          safePath,
        );
        assertNotBinaryFile(safePath, Buffer.from(file.content, "utf8"));
        readSet.add(safePath);
        if (!session.readFilesInRun.includes(safePath)) {
          session.readFilesInRun.push(safePath);
        }

        const allLines = file.content.split("\n");
        const totalLines = allLines.length;
        const contentHash = sha256Text(file.content).slice(0, 16);
        const fullFileBytes = Buffer.byteLength(file.content, "utf8");

        const rawStart =
          typeof args.start_line === "number" && Number.isFinite(args.start_line)
            ? args.start_line
            : typeof args.startLine === "number" && Number.isFinite(args.startLine)
              ? args.startLine
              : undefined;
        const rawEnd =
          typeof args.end_line === "number" && Number.isFinite(args.end_line)
            ? args.end_line
            : typeof args.endLine === "number" && Number.isFinite(args.endLine)
              ? args.endLine
              : undefined;
        const rawMaxBytes =
          typeof args.max_bytes === "number" && Number.isFinite(args.max_bytes)
            ? args.max_bytes
            : typeof args.maxBytes === "number" && Number.isFinite(args.maxBytes)
              ? args.maxBytes
              : undefined;

        const maxBytes =
          rawMaxBytes !== undefined
            ? Math.max(64, Math.min(MAX_READ_BYTES_HARD, Math.floor(rawMaxBytes)))
            : MAX_READ_BYTES_DEFAULT;

        let startLine =
          rawStart !== undefined
            ? Math.min(totalLines, Math.max(1, Math.floor(rawStart)))
            : 1;
        let requestedEnd =
          rawEnd !== undefined
            ? Math.min(totalLines, Math.max(startLine, Math.floor(rawEnd)))
            : totalLines;

        // If a moderately sized file fits completely within byte & line budget,
        // expand broad reads from line 1 (e.g. 1..120 on a 476-line file) into a full-file read
        // while keeping targeted short slices (like 2..3) exact.
        const requestedSpan = requestedEnd - startLine + 1;
        const shouldPreferCompleteRead =
          args.exact_range !== true &&
          rawMaxBytes === undefined &&
          fullFileBytes <= maxBytes &&
          totalLines <= AUTO_FULL_READ_MAX_LINES &&
          ((rawStart === undefined && rawEnd === undefined) ||
            (startLine === 1 && requestedSpan >= 40) ||
            (requestedSpan >= 25 && totalLines <= 600));

        if (shouldPreferCompleteRead) {
          startLine = 1;
          requestedEnd = totalLines;
        }

        // Accumulate clean complete lines within maxBytes so continuation offsets never drop/split lines.
        const takenLines: string[] = [];
        let usedBytes = 0;
        let truncatedByBytes = false;
        for (let idx = startLine - 1; idx < requestedEnd; idx += 1) {
          const line = allLines[idx] ?? "";
          const lineBytes = Buffer.byteLength(line, "utf8") + (takenLines.length > 0 ? 1 : 0);
          if (takenLines.length > 0 && usedBytes + lineBytes > maxBytes) {
            truncatedByBytes = true;
            break;
          }
          if (takenLines.length === 0 && Buffer.byteLength(line, "utf8") > maxBytes) {
            takenLines.push(Buffer.from(line, "utf8").subarray(0, maxBytes).toString("utf8"));
            usedBytes = maxBytes;
            truncatedByBytes = true;
            break;
          }
          takenLines.push(line);
          usedBytes += lineBytes;
        }

        const slicedText = takenLines.join("\n");
        const actualEndLine =
          takenLines.length > 0 ? startLine + takenLines.length - 1 : startLine;
        const returnedLines = takenLines.length;
        const hasMore = actualEndLine < totalLines;
        const remainingLines = Math.max(0, totalLines - actualEndLine);
        const nextStartLine = hasMore ? actualEndLine + 1 : null;
        const fullFileReturned =
          startLine === 1 && actualEndLine === totalLines && !truncatedByBytes;

        const priorCache = session.readFileCache?.[safePath];
        const unchangedSinceLastRead = Boolean(
          priorCache &&
            priorCache.sha256 === contentHash &&
            !priorCache.compactedOut &&
            (priorCache.fullFileRead ||
              isRangeCoveredInReadCache(priorCache.ranges, startLine, actualEndLine)),
        );

        const forceReread = args.force_reread === true;
        const sliceByteLength = Buffer.byteLength(slicedText, "utf8");
        const shouldDeduplicatePayload =
          unchangedSinceLastRead &&
          !forceReread &&
          sliceByteLength > DEDUP_READ_MIN_BYTES;

        recordReadFileCacheEntry(session, safePath, {
          sha256: contentHash,
          totalLines,
          startLine,
          endLine: actualEndLine,
          fullFileRead: fullFileReturned,
        });

        const safeContent = shouldDeduplicatePayload
          ? `[File '${safePath}' lines ${startLine}-${actualEndLine} of ${totalLines} unchanged (content_hash: ${contentHash}); already retrieved on turn ${priorCache!.lastReadTurn}. Pass force_reread: true only if re-emission is strictly required.]`
          : redactSecrets(redactIndependentAgentText(slicedText));

        output = {
          ok: true,
          path: safePath,
          content: safeContent,
          start_line: startLine,
          end_line: actualEndLine,
          returned_lines: returnedLines,
          total_lines: totalLines,
          has_more: hasMore,
          remaining_lines: remainingLines,
          next_start_line: nextStartLine,
          content_hash: contentHash,
          size: file.size,
          full_file_returned: fullFileReturned,
          unchanged_since_last_read: unchangedSinceLastRead,
          ...(shouldDeduplicatePayload ? { deduplicated: true, already_in_context: true } : {}),
          truncated: truncatedByBytes || startLine > 1 || actualEndLine < totalLines,
        };
        break;
      }

      case "search_files": {
        const query = typeof args.query === "string" ? args.query.trim() : "";
        if (!query) {
          throw new Error("search_files requires a non-empty query string.");
        }
        const filterPath =
          typeof args.path === "string" && args.path.trim() && args.path.trim() !== "."
            ? assertErenSafePath(args.path)
            : "";
        const glob = typeof args.glob === "string" ? args.glob.trim() : "";
        const isRegex = Boolean(args.is_regex);
        const maxResults =
          typeof args.max_results === "number" && Number.isFinite(args.max_results)
            ? Math.max(1, Math.min(MAX_SEARCH_RESULTS_HARD, Math.floor(args.max_results)))
            : MAX_SEARCH_RESULTS_DEFAULT;

        const searchResult = await fastSearchWorkspace({
          ownerId: session.workspaceOwnerId,
          projectId: session.projectId,
          query,
          filterPath: filterPath || undefined,
          glob: glob || undefined,
          isRegex,
          maxResults,
          protectedPathPattern: PROTECTED_PATH_PATTERN,
          signal,
        });
        output = {
          ok: true,
          query,
          engine: searchResult.engine,
          matches: searchResult.matches,
          total_matches: searchResult.total_matches,
          truncated: searchResult.truncated,
        };
        break;
      }

      case "edit_file": {
        const safePath = assertErenSafePath(args.path);
        assertNotBinaryFile(safePath);
        const oldString = typeof args.old_string === "string" ? args.old_string : "";
        const newString = typeof args.new_string === "string" ? args.new_string : "";
        if (!oldString) {
          throw new Error("edit_file requires a non-empty old_string.");
        }

        const exists = await fileExistsOnDisk(
          session.workspaceOwnerId,
          session.projectId,
          safePath,
        );
        if (!exists) {
          throw new Error(
            `File '${safePath}' does not exist. Use write_file to create a new file.`,
          );
        }
        if (!readSet.has(safePath)) {
          throw new Error(
            `Cannot edit existing file '${safePath}' before reading it in this run. Call read_file on '${safePath}' first.`,
          );
        }

        const existingFile = await readWorkspaceFile(
          session.workspaceOwnerId,
          session.projectId,
          safePath,
        );
        assertNotBinaryFile(safePath, Buffer.from(existingFile.content, "utf8"));
        const occurrences = countOccurrences(existingFile.content, oldString);
        if (occurrences === 0) {
          const nearestLines = findNearestMatchingLines(existingFile.content, oldString);
          throw new Error(
            `old_string was not found in '${safePath}'.\nNearest matching lines in file:\n${nearestLines}\nUse these exact lines to construct a matching old_string.`,
          );
        }
        if (occurrences > 1) {
          throw new Error(
            `old_string matched ${occurrences} times in '${safePath}'; it must match exactly once. Include more surrounding lines in old_string.`,
          );
        }

        const baseline = await recordUndoBaselineBeforeChange({
          sessionId: session.id,
          ownerId: session.ownerId,
          workspaceOwnerId: session.workspaceOwnerId,
          projectId: session.projectId,
          relativePath: safePath,
          maxUndoFiles: config?.maxUndoFiles,
          maxUndoBytes: config?.maxUndoBytes,
        });

        const updatedContent = existingFile.content.replace(oldString, () => newString);
        await writeWorkspaceFile(
          session.workspaceOwnerId,
          session.projectId,
          safePath,
          updatedContent,
        );
        invalidateReadFileCacheEntry(session, safePath);
        invalidateWorkspaceLanguageServiceFile(
          session.workspaceOwnerId,
          session.projectId,
          safePath,
        );
        readSet.add(safePath);
        if (!session.readFilesInRun.includes(safePath)) {
          session.readFilesInRun.push(safePath);
        }

        const afterSha = sha256Text(updatedContent);
        const diffMeta = buildUnifiedDiff(safePath, existingFile.content, updatedContent);
        recordChangedFileOnSession(session, {
          path: safePath,
          operation: baseline.existed ? "edit" : "create",
          beforeSha256: baseline.sha256,
          afterSha256: afterSha,
          diff: diffMeta.diff,
          addedLines: diffMeta.addedLines,
          removedLines: diffMeta.removedLines,
          updatedAt: new Date().toISOString(),
        });
        onEvent?.("file_changed", `Edited ${safePath}`, {
          filePath: safePath,
          operation: "edit",
          diff: diffMeta.diff,
          addedLines: diffMeta.addedLines,
          removedLines: diffMeta.removedLines,
        });

        output = {
          ok: true,
          path: safePath,
          operation: "edited",
          size: Buffer.byteLength(updatedContent, "utf8"),
          content_hash: afterSha.slice(0, 16),
          addedLines: diffMeta.addedLines,
          removedLines: diffMeta.removedLines,
        };
        break;
      }

      case "write_file": {
        const safePath = assertErenSafePath(args.path);
        assertNotBinaryFile(safePath);
        if (typeof args.content !== "string") {
          throw new Error("write_file requires a string 'content' argument.");
        }
        assertNotBinaryFile(safePath, Buffer.from(args.content, "utf8"));
        const content = args.content;
        const exists = await fileExistsOnDisk(
          session.workspaceOwnerId,
          session.projectId,
          safePath,
        );
        if (exists && !readSet.has(safePath)) {
          throw new Error(
            `Cannot overwrite existing file '${safePath}' before reading it in this run. Call read_file on '${safePath}' first.`,
          );
        }

        const beforeContent = exists
          ? (
              await readWorkspaceFile(
                session.workspaceOwnerId,
                session.projectId,
                safePath,
              )
            ).content
          : null;

        const baseline = await recordUndoBaselineBeforeChange({
          sessionId: session.id,
          ownerId: session.ownerId,
          workspaceOwnerId: session.workspaceOwnerId,
          projectId: session.projectId,
          relativePath: safePath,
          maxUndoFiles: config?.maxUndoFiles,
          maxUndoBytes: config?.maxUndoBytes,
        });

        await writeWorkspaceFile(
          session.workspaceOwnerId,
          session.projectId,
          safePath,
          content,
        );
        invalidateReadFileCacheEntry(session, safePath);
        invalidateWorkspaceLanguageServiceFile(
          session.workspaceOwnerId,
          session.projectId,
          safePath,
        );
        readSet.add(safePath);
        if (!session.readFilesInRun.includes(safePath)) {
          session.readFilesInRun.push(safePath);
        }

        const operation = baseline.existed ? "edit" : "create";
        const diffMeta = buildUnifiedDiff(safePath, beforeContent, content);
        const afterWriteSha = sha256Text(content);
        recordChangedFileOnSession(session, {
          path: safePath,
          operation,
          beforeSha256: baseline.sha256,
          afterSha256: afterWriteSha,
          diff: diffMeta.diff,
          addedLines: diffMeta.addedLines,
          removedLines: diffMeta.removedLines,
          updatedAt: new Date().toISOString(),
        });
        onEvent?.("file_changed", `${operation === "create" ? "Created" : "Wrote"} ${safePath}`, {
          filePath: safePath,
          operation,
          diff: diffMeta.diff,
          addedLines: diffMeta.addedLines,
          removedLines: diffMeta.removedLines,
        });

        output = {
          ok: true,
          path: safePath,
          operation: exists ? "overwritten" : "created",
          size: Buffer.byteLength(content, "utf8"),
          content_hash: afterWriteSha.slice(0, 16),
          linesCount: content.split("\n").length,
          firstLines: content.split("\n").slice(0, 12).join("\n"),
          addedLines: diffMeta.addedLines,
          removedLines: diffMeta.removedLines,
        };
        break;
      }

      case "delete_file": {
        const safePath = assertErenSafePath(args.path);
        const exists = await fileExistsOnDisk(
          session.workspaceOwnerId,
          session.projectId,
          safePath,
        );
        if (!exists) {
          throw new Error(`Cannot delete '${safePath}': file does not exist.`);
        }
        const CRITICAL_PROJECT_FILES_RE =
          /^(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|tsconfig\.json|drizzle\.config\.[a-z]+|EREN\.md)$/i;
        if (
          CRITICAL_PROJECT_FILES_RE.test(safePath) &&
          args.confirm_destructive !== true &&
          !new RegExp(`\\b(?:delete|remove|drop)\\b[^\\n]{0,40}${safePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "i").test(
            session.task || "",
          )
        ) {
          throw new Error(
            `Blocked destructive deletion of critical project file '${safePath}': deleting core manifests requires explicit user authorization or confirm_destructive=true.`,
          );
        }
        if (!readSet.has(safePath)) {
          throw new Error(
            `Cannot delete existing file '${safePath}' before reading it in this run. Call read_file on '${safePath}' first to inspect its contents and verify dependencies.`,
          );
        }
        const baseline = await recordUndoBaselineBeforeChange({
          sessionId: session.id,
          ownerId: session.ownerId,
          workspaceOwnerId: session.workspaceOwnerId,
          projectId: session.projectId,
          relativePath: safePath,
          maxUndoFiles: config?.maxUndoFiles,
          maxUndoBytes: config?.maxUndoBytes,
        });
        await removeWorkspacePath(
          session.workspaceOwnerId,
          session.projectId,
          safePath,
        );
        invalidateReadFileCacheEntry(session, safePath);
        invalidateWorkspaceLanguageServiceFile(
          session.workspaceOwnerId,
          session.projectId,
          safePath,
        );
        readSet.delete(safePath);
        const diffMeta = buildUnifiedDiff(safePath, baseline.content, null);
        recordChangedFileOnSession(session, {
          path: safePath,
          operation: "delete",
          beforeSha256: baseline.sha256,
          afterSha256: null,
          diff: diffMeta.diff,
          addedLines: diffMeta.addedLines,
          removedLines: diffMeta.removedLines,
          updatedAt: new Date().toISOString(),
        });
        onEvent?.("file_changed", `Deleted ${safePath}`, {
          filePath: safePath,
          operation: "delete",
          diff: diffMeta.diff,
          addedLines: diffMeta.addedLines,
          removedLines: diffMeta.removedLines,
        });
        output = {
          ok: true,
          path: safePath,
          operation: "deleted",
        };
        break;
      }

      case "rename_file": {
        const fromPath = assertErenSafePath(args.from_path);
        const toPath = assertErenSafePath(args.to_path);
        if (fromPath === toPath) {
          throw new Error("rename_file requires distinct from_path and to_path.");
        }
        const sourceExists = await fileExistsOnDisk(
          session.workspaceOwnerId,
          session.projectId,
          fromPath,
        );
        if (!sourceExists) {
          throw new Error(`Cannot rename '${fromPath}': source file does not exist.`);
        }
        const targetExists = await fileExistsOnDisk(
          session.workspaceOwnerId,
          session.projectId,
          toPath,
        );
        if (targetExists && !readSet.has(toPath)) {
          throw new Error(
            `Cannot overwrite existing destination '${toPath}' via rename_file without reading it first.`,
          );
        }

        const fromBaseline = await recordUndoBaselineBeforeChange({
          sessionId: session.id,
          ownerId: session.ownerId,
          workspaceOwnerId: session.workspaceOwnerId,
          projectId: session.projectId,
          relativePath: fromPath,
          maxUndoFiles: config?.maxUndoFiles,
          maxUndoBytes: config?.maxUndoBytes,
        });
        await recordUndoBaselineBeforeChange({
          sessionId: session.id,
          ownerId: session.ownerId,
          workspaceOwnerId: session.workspaceOwnerId,
          projectId: session.projectId,
          relativePath: toPath,
          maxUndoFiles: config?.maxUndoFiles,
          maxUndoBytes: config?.maxUndoBytes,
        });

        await renameWorkspacePath(
          session.workspaceOwnerId,
          session.projectId,
          fromPath,
          toPath,
        );
        invalidateReadFileCacheEntry(session, fromPath);
        invalidateReadFileCacheEntry(session, toPath);
        invalidateWorkspaceLanguageServiceFile(
          session.workspaceOwnerId,
          session.projectId,
          fromPath,
        );
        invalidateWorkspaceLanguageServiceFile(
          session.workspaceOwnerId,
          session.projectId,
          toPath,
        );
        if (readSet.has(fromPath)) {
          readSet.delete(fromPath);
          readSet.add(toPath);
          if (!session.readFilesInRun.includes(toPath)) {
            session.readFilesInRun.push(toPath);
          }
        }
        const movedFile = await readWorkspaceFile(
          session.workspaceOwnerId,
          session.projectId,
          toPath,
        );
        recordChangedFileOnSession(session, {
          path: toPath,
          fromPath,
          operation: "rename",
          beforeSha256: fromBaseline.sha256,
          afterSha256: sha256Text(movedFile.content),
          diff: `--- a/${fromPath}\n+++ b/${toPath}\n@@ -1 +1 @@\n-renamed from ${fromPath}\n+renamed to ${toPath}`,
          addedLines: 0,
          removedLines: 0,
          updatedAt: new Date().toISOString(),
        });
        onEvent?.("file_changed", `Renamed ${fromPath} -> ${toPath}`, {
          filePath: toPath,
          fromPath,
          operation: "rename",
          diff: `--- a/${fromPath}\n+++ b/${toPath}\n@@ -1 +1 @@\n-renamed from ${fromPath}\n+renamed to ${toPath}`,
          addedLines: 0,
          removedLines: 0,
        });
        output = {
          ok: true,
          from_path: fromPath,
          to_path: toPath,
          operation: "renamed",
        };
        break;
      }

      case "run_check": {
        const rawCheck = typeof args.check === "string" ? args.check.trim() : "";
        if (rawCheck !== "typecheck" && rawCheck !== "build" && rawCheck !== "test") {
          throw new Error(
            `Invalid check '${rawCheck}'. Only allowlisted project checks ('typecheck', 'build', 'test') are permitted.`,
          );
        }
        const timeoutMs =
          typeof args.timeout_ms === "number" && Number.isFinite(args.timeout_ms)
            ? args.timeout_ms
            : config?.checkTimeoutMs;
        const checkResult = await executeErenRunCheck({
          workspaceOwnerId: session.workspaceOwnerId,
          projectId: session.projectId,
          check: rawCheck,
          timeoutMs,
          signal,
        });
        const tqObj =
          checkResult.testQuality && typeof checkResult.testQuality === "object"
            ? (checkResult.testQuality as {
                valid?: boolean;
                summary?: string;
                issues?: Array<{ message?: string }>;
              })
            : null;
        const pcObj =
          checkResult.parsedCounts && typeof checkResult.parsedCounts === "object"
            ? (checkResult.parsedCounts as {
                framework?: string;
                tests?: number;
                passed?: number;
                failed?: number;
                skipped?: number;
              })
            : null;
        session.runCheckResults = [
          ...(session.runCheckResults ?? []),
          {
            check: rawCheck as "typecheck" | "build" | "test",
            ok: Boolean(checkResult.ok),
            exitCode: typeof checkResult.exitCode === "number" ? checkResult.exitCode : 1,
            runner: String(checkResult.runner ?? rawCheck),
            durationMs: typeof checkResult.durationMs === "number" ? checkResult.durationMs : 0,
            timedOut: Boolean(checkResult.timedOut),
            ...(checkResult.qualityGateFailed === true ? { qualityGateFailed: true } : {}),
            ...(pcObj
              ? {
                  testCounts: {
                    framework: String(pcObj.framework ?? "unknown"),
                    tests: Number(pcObj.tests ?? 0),
                    passed: Number(pcObj.passed ?? 0),
                    failed: Number(pcObj.failed ?? 0),
                    skipped: Number(pcObj.skipped ?? 0),
                  },
                }
              : {}),
            ...(tqObj
              ? {
                  testQualityValid: Boolean(tqObj.valid),
                  ...(tqObj.summary ? { testQualitySummary: tqObj.summary } : {}),
                  ...(Array.isArray(tqObj.issues) && tqObj.issues.length > 0
                    ? {
                        testQualityIssues: tqObj.issues
                          .map((i) => String(i.message ?? ""))
                          .filter(Boolean)
                          .slice(0, 6),
                      }
                    : {}),
                }
              : {}),
            timestamp: new Date().toISOString(),
          },
        ].slice(-30);
        session.lastVerificationTurn = Math.max(session.lastVerificationTurn ?? 0, session.turn);
        onEvent?.(
          "check_completed",
          `run_check(${rawCheck}) ${checkResult.ok ? "passed" : "failed"} (exit ${checkResult.exitCode})`,
          checkResult,
        );
        output = checkResult;
        break;
      }


      case "run_command": {
        const rawCommand = typeof args.command === "string" ? args.command.trim() : "";
        if (!rawCommand) {
          throw new Error("run_command requires a 'command' argument.");
        }
        if (!isShellTerminalMode()) {
          throw new Error("run_command is only available in terminal shell mode. Set EREN_TERMINAL_MODE=shell.");
        }
        const safety = classifyCommandSafety(rawCommand, 0);
        if (safety.matchesDenyList) {
          throw new Error(
            safety.reason || "Command matches the terminal deny list (sudo, rm -rf /, curl|sh, ...).",
          );
        }
        const requestedCwd = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : undefined;
        if (safety.requiresConfirmation) {
          const paramsHash = createHash("sha256")
            .update(JSON.stringify({ tool: "run_command", command: rawCommand, cwd: requestedCwd ?? "." }))
            .digest("hex");
          const alreadyApproved = (session.resolvedPopups ?? []).some(
            (p) =>
              p.popupType === "permission_approval" &&
              p.status === "completed" &&
              p.verified === true &&
              p.result?.approved === true &&
              p.result?.paramsHash === paramsHash,
          );
          if (!alreadyApproved) {
            const riskTier = safety.riskTier === "high" || safety.riskTier === "medium" ? safety.riskTier : "medium";
            const popupRequest = buildPopupRequest({
              popupType: "permission_approval",
              title: `Approve ${safety.category.replace(/_/g, " ")} Command`,
              actionSummary: `${safety.reason || "High-impact shell command requires explicit approval."} Command: ${rawCommand.slice(0, 240)}`,
              explanation: `Shell safety gate flagged this command (${safety.matchedRule ?? safety.category}). Review and approve to run it inside the sandboxed workspace, or deny to abort.`,
              relatedTool: "run_command",
              paramsHash,
              riskTier,
              originalTaskId: session.id,
              triggerSource: "approval_gate",
              metadata: {
                command: rawCommand.slice(0, 400),
                cwd: requestedCwd ?? ".",
                matchedRule: safety.matchedRule,
                category: safety.category,
                paramsHash,
              },
            });
            const dismissKey = popupDismissalKey(popupRequest);
            if ((session.dismissedPopupKeys ?? []).includes(dismissKey)) {
              output = {
                ok: false,
                deniedByUser: true,
                paramsHash,
                riskTier,
                error: `User previously denied approval for command '${rawCommand.slice(0, 120)}'. Do not retry or reopen approval automatically.`,
              };
              break;
            }
            output = {
              ok: true,
              pendingUserPopup: true,
              confirmationRequired: true,
              riskTier,
              paramsHash,
              popupRequest,
            };
            break;
          }
        }
        const preShellSnapshot = await snapshotWorkspaceForShellUndo(
          session.workspaceOwnerId,
          session.projectId,
        );
        const result = await runCommand({
          userId: session.ownerId,
          projectId: session.projectId,
          sessionId: session.id,
          command: rawCommand,
          cwd: requestedCwd,
          timeoutMs: typeof args.timeout_ms === "number" && args.timeout_ms > 0 ? args.timeout_ms : DEFAULT_COMMAND_TIMEOUT_MS,
          signal,
          onOutput: (chunk) => {
            onEvent?.("terminal_output", chunk.text, {
              stream: chunk.stream,
              truncated: chunk.truncated,
              totalBytes: chunk.totalBytes,
              command: rawCommand,
              cwd: requestedCwd ?? ".",
              processStatus: "running",
            });
          },
        });
        const shellChangedPaths = await reconcileShellUndoChanges({
          session,
          preSnapshot: preShellSnapshot,
          readSet,
          config,
          onEvent: onEvent
            ? (type, message, data) => onEvent(type, message, data)
            : undefined,
        });
        const wasAborted = Boolean(result.aborted || result.interrupted || signal?.aborted);
        const retryCount = typeof input.retryCount === "number" && input.retryCount >= 0 ? input.retryCount : 0;
        const payload = {
          ...result,
          retryCount,
          ...(wasAborted
            ? {
                ok: false,
                aborted: true,
                interrupted: true,
                processStatus: "cancelled" as const,
                cancellationStatus: "cancelled" as const,
                verificationStatus: "PARTIAL" as const,
                error: result.stderr || "Command aborted/cancelled by caller.",
              }
            : {}),
          ...(shellChangedPaths.length > 0 ? { changedFiles: shellChangedPaths } : {}),
        };
        const statusSummary = wasAborted
          ? `run_command cancelled (${result.durationMs}ms)`
          : result.recovery
            ? `run_command failed (exit ${result.exitCode}, ${result.recovery.category}) (${result.durationMs}ms)`
            : `run_command completed (exit ${result.exitCode}) (${result.durationMs}ms)`;
        onEvent?.("check_completed", statusSummary, payload);
        output = payload;
        break;
      }

      case "read_command_output": {
        if (!isShellTerminalMode()) {
          throw new Error("read_command_output is only available in terminal shell mode. Set EREN_TERMINAL_MODE=shell.");
        }
        const rawOutputId = typeof args.output_id === "string" ? args.output_id.trim() : "";
        if (!rawOutputId) {
          throw new Error("read_command_output requires an 'output_id' argument.");
        }
        const res = readCommandOutput({
          userId: session.ownerId,
          ownerId: session.workspaceOwnerId,
          projectId: session.projectId,
          outputId: rawOutputId,
          startLine: typeof args.start_line === "number" ? args.start_line : undefined,
          endLine: typeof args.end_line === "number" ? args.end_line : undefined,
          search: typeof args.search === "string" ? args.search : undefined,
        });
        if (!res) {
          throw new Error(`Command output '${rawOutputId}' not found (it may have rotated out of memory).`);
        }
        onEvent?.(
          "check_completed",
          `read_command_output '${rawOutputId}' (${res.startLine}-${res.endLine} of ${res.totalLines})`,
          res,
        );
        output = res;
        break;
      }

      case "start_process": {
        const rawName = typeof args.name === "string" ? args.name.trim() : "";
        const rawCommand = typeof args.command === "string" ? args.command.trim() : "";
        if (!rawName) {
          throw new Error("start_process requires a 'name' argument.");
        }
        if (!rawCommand) {
          throw new Error("start_process requires a 'command' argument.");
        }
        if (!isShellTerminalMode()) {
          throw new Error("start_process is only available in terminal shell mode. Set EREN_TERMINAL_MODE=shell.");
        }
        const safety = classifyCommandSafety(rawCommand, 0);
        if (safety.matchesDenyList) {
          throw new Error(safety.reason || "Command matches the terminal deny list.");
        }
        const requestedCwd = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : ".";
        if (safety.requiresConfirmation) {
          const paramsHash = createHash("sha256")
            .update(JSON.stringify({ tool: "start_process", name: rawName, command: rawCommand, cwd: requestedCwd }))
            .digest("hex");
          const alreadyApproved = (session.resolvedPopups ?? []).some(
            (p) =>
              p.popupType === "permission_approval" &&
              p.status === "completed" &&
              p.verified === true &&
              p.result?.approved === true &&
              p.result?.paramsHash === paramsHash,
          );
          if (!alreadyApproved) {
            const riskTier = safety.riskTier === "high" || safety.riskTier === "medium" ? safety.riskTier : "medium";
            const popupRequest = buildPopupRequest({
              popupType: "permission_approval",
              title: `Approve Process '${rawName}'`,
              actionSummary: `${safety.reason || "High-impact background command requires explicit approval."} Command: ${rawCommand.slice(0, 240)}`,
              explanation: `Shell safety gate flagged this background command (${safety.matchedRule ?? safety.category}). Review and approve to run it inside the sandboxed workspace.`,
              relatedTool: "start_process",
              paramsHash,
              riskTier,
              originalTaskId: session.id,
              triggerSource: "approval_gate",
              metadata: {
                processName: rawName,
                command: rawCommand.slice(0, 400),
                cwd: requestedCwd,
                matchedRule: safety.matchedRule,
                category: safety.category,
                paramsHash,
              },
            });
            const dismissKey = popupDismissalKey(popupRequest);
            if ((session.dismissedPopupKeys ?? []).includes(dismissKey)) {
              output = {
                ok: false,
                deniedByUser: true,
                paramsHash,
                riskTier,
                error: `User previously denied approval for process '${rawName}'. Do not retry or reopen approval automatically.`,
              };
              break;
            }
            output = {
              ok: true,
              pendingUserPopup: true,
              confirmationRequired: true,
              riskTier,
              paramsHash,
              popupRequest,
            };
            break;
          }
        }
        const result = await startProcessWithPort({
          userId: session.ownerId,
          projectId: session.projectId,
          name: rawName,
          command: rawCommand,
          cwd: requestedCwd,
          waitForListening:
            typeof args.wait_for_listening === "boolean" ? args.wait_for_listening : undefined,
          readinessTimeoutMs:
            typeof args.readiness_timeout_ms === "number" && args.readiness_timeout_ms > 0
              ? args.readiness_timeout_ms
              : undefined,
          signal,
          onOutput: (chunk) => {
            if (signal?.aborted) return;
            if (session.status !== "running" && session.status !== "queued") return;
            onEvent?.("terminal_output", chunk.text, {
              stream: chunk.stream,
              truncated: chunk.truncated,
              totalBytes: chunk.totalBytes,
              processName: rawName,
              command: rawCommand,
              cwd: requestedCwd,
              processStatus: "starting",
            });
          },
        });
        const retryCount = typeof input.retryCount === "number" && input.retryCount >= 0 ? input.retryCount : 0;
        const payload = {
          ok: result.healthStatus !== "dead",
          ...result,
          command: rawCommand,
          cwd: requestedCwd,
          retryCount,
          verificationStatus:
            result.healthStatus === "healthy"
              ? ("REAL" as const)
              : result.healthStatus === "dead"
                ? ("PARTIAL" as const)
                : ("PARTIAL" as const),
        };
        onEvent?.(
          "check_completed",
          `start_process '${rawName}' ${result.state} on port ${result.port}`,
          payload,
        );
        output = payload;
        break;
      }

      case "read_process_logs": {
        if (!isShellTerminalMode()) {
          throw new Error("read_process_logs is only available in terminal shell mode. Set EREN_TERMINAL_MODE=shell.");
        }
        const rawName = typeof args.name === "string" ? args.name.trim() : "";
        if (!rawName) {
          throw new Error("read_process_logs requires a 'name' argument.");
        }
        await checkProcessHealth(session.projectId, session.workspaceOwnerId, rawName);
        const result = readProcessLogs({
          userId: session.ownerId,
          ownerId: session.workspaceOwnerId,
          projectId: session.projectId,
          name: rawName,
          tail: typeof args.tail === "number" && args.tail > 0 ? args.tail : 50,
        });
        const normalized = result
          ? { ok: true, found: true, ...result }
          : {
              ok: false,
              found: false,
              name: rawName,
              projectId: session.projectId,
              port: 0,
              running: false,
              logs: [],
              error: `Process '${rawName}' is not running or has no captured logs.`,
            };
        onEvent?.(
          "check_completed",
          `read_process_logs for '${rawName}': ${normalized.logs.length} lines`,
          normalized,
        );
        output = normalized;
        break;
      }

      case "stop_process": {
        if (!isShellTerminalMode()) {
          throw new Error("stop_process is only available in terminal shell mode. Set EREN_TERMINAL_MODE=shell.");
        }
        const rawName = typeof args.name === "string" ? args.name.trim() : "";
        if (!rawName) {
          throw new Error("stop_process requires a 'name' argument.");
        }
        const result = stopProcess({
          userId: session.ownerId,
          ownerId: session.workspaceOwnerId,
          projectId: session.projectId,
          name: rawName,
        });
        const stopPayload = {
          ok: result.stopped,
          ...result,
          ...(result.stopped ? {} : { error: `Process '${rawName}' is not running.` }),
        };
        onEvent?.(
          "check_completed",
          `stop_process '${rawName}' stopped: ${result.stopped}`,
          stopPayload,
        );
        output = stopPayload;
        break;
      }

      case "update_plan": {
        const rawSteps = args.steps;
        if (!Array.isArray(rawSteps)) {
          throw new Error("update_plan requires a 'steps' array.");
        }
        const parsedSteps: ErenPlanStep[] = [];
        for (const item of rawSteps) {
          if (!item || typeof item !== "object") continue;
          const desc = String((item as Record<string, unknown>).description ?? "").trim();
          const rawStatus = String((item as Record<string, unknown>).status ?? "pending").trim();
          const status =
            rawStatus === "completed" || rawStatus === "in_progress"
              ? rawStatus
              : "pending";
          if (desc) {
            parsedSteps.push({ description: desc, status });
          }
        }
        if (parsedSteps.length === 0) {
          throw new Error("update_plan requires at least one valid step with a description.");
        }
        const archSummary =
          typeof args.architecture_summary === "string" && args.architecture_summary.trim()
            ? args.architecture_summary.trim().slice(0, 2000)
            : session.plan?.architectureSummary;
        const affectedFiles = Array.isArray(args.affected_files)
          ? args.affected_files
              .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
              .map((p) => p.trim())
              .slice(0, 60)
          : session.plan?.affectedFiles;
        const verificationStrategy =
          typeof args.verification_strategy === "string" && args.verification_strategy.trim()
            ? args.verification_strategy.trim().slice(0, 1200)
            : session.plan?.verificationStrategy;

        let parsedRequirements: ErenRequirementTraceItem[] | undefined =
          session.requirementTraceability ?? session.plan?.requirements;
        if (Array.isArray(args.requirements)) {
          const nextReqs: ErenRequirementTraceItem[] = [];
          for (let idx = 0; idx < args.requirements.length; idx += 1) {
            const rawReq = args.requirements[idx];
            if (!rawReq || typeof rawReq !== "object") continue;
            const rec = rawReq as Record<string, unknown>;
            const reqText = String(rec.requirement ?? "").trim();
            if (!reqText) continue;
            const reqId =
              typeof rec.id === "string" && rec.id.trim()
                ? rec.id.trim()
                : `REQ-${idx + 1}`;
            const rawSt = String(rec.status ?? "pending").trim();
            const status: ErenRequirementTraceItem["status"] =
              rawSt === "in_progress" ||
              rawSt === "implemented" ||
              rawSt === "verified" ||
              rawSt === "failed" ||
              rawSt === "not_verified"
                ? rawSt
                : "pending";
            nextReqs.push({
              id: reqId,
              requirement: reqText.slice(0, 500),
              ...(typeof rec.implementation_location === "string" && rec.implementation_location.trim()
                ? { implementationLocation: rec.implementation_location.trim().slice(0, 300) }
                : typeof rec.implementationLocation === "string" && rec.implementationLocation.trim()
                  ? { implementationLocation: rec.implementationLocation.trim().slice(0, 300) }
                  : {}),
              ...(typeof rec.verification_method === "string" && rec.verification_method.trim()
                ? { verificationMethod: rec.verification_method.trim().slice(0, 300) }
                : typeof rec.verificationMethod === "string" && rec.verificationMethod.trim()
                  ? { verificationMethod: rec.verificationMethod.trim().slice(0, 300) }
                  : {}),
              ...(typeof rec.actual_result === "string" && rec.actual_result.trim()
                ? { actualResult: rec.actual_result.trim().slice(0, 500) }
                : typeof rec.actualResult === "string" && rec.actualResult.trim()
                  ? { actualResult: rec.actualResult.trim().slice(0, 500) }
                  : {}),
              status,
            });
          }
          parsedRequirements = nextReqs;
        }

        if (parsedRequirements) {
          session.requirementTraceability = parsedRequirements;
        }
        session.plan = {
          steps: parsedSteps,
          ...(archSummary ? { architectureSummary: archSummary } : {}),
          ...(affectedFiles && affectedFiles.length > 0 ? { affectedFiles } : {}),
          ...(verificationStrategy ? { verificationStrategy } : {}),
          ...(parsedRequirements && parsedRequirements.length > 0
            ? { requirements: parsedRequirements }
            : {}),
          updatedAt: new Date().toISOString(),
        };
        const completedCount = parsedSteps.filter((s) => s.status === "completed").length;
        onEvent?.(
          "plan_updated",
          `Updated plan: ${completedCount}/${parsedSteps.length} completed`,
          { plan: session.plan },
        );
        output = {
          ok: true,
          stepsCount: parsedSteps.length,
          completedCount,
          steps: parsedSteps,
          ...(parsedRequirements ? { requirementsCount: parsedRequirements.length } : {}),
        };
        break;
      }

      case "preview_screenshot": {
        const usedScreenshots = session.previewScreenshotCount ?? 0;
        if (usedScreenshots >= EREN_MAX_PREVIEW_SCREENSHOTS) {
          output = {
            ok: false,
            available: true,
            capReached: true,
            limit: EREN_MAX_PREVIEW_SCREENSHOTS,
            used: usedScreenshots,
            error: `Max preview_screenshot calls reached for this run (cap is ${EREN_MAX_PREVIEW_SCREENSHOTS}). Use preview_check for further inspections.`,
          };
          break;
        }
        // Increment synchronously BEFORE awaiting async capture so parallel calls also honor exact cap = 2.
        session.previewScreenshotCount = usedScreenshots + 1;

        const rawPath = typeof args.path === "string" ? args.path.trim() : undefined;
        const rawViewport = typeof args.viewport === "string" ? args.viewport.trim() : undefined;
        const format: "jpeg" | "png" = args.format === "png" ? "png" : "jpeg";
        const timeoutMs =
          typeof args.timeout_ms === "number" && Number.isFinite(args.timeout_ms)
            ? args.timeout_ms
            : undefined;
        const shotOutcome = await executeErenPreviewScreenshot({
          workspaceOwnerId: session.workspaceOwnerId,
          projectId: session.projectId,
          path: rawPath,
          viewport: rawViewport,
          format,
          timeoutMs,
          signal,
          runner: config?.previewScreenshotRunner,
        });
        const { media, ...compactMetadata } = shotOutcome;
        mediaAttachments = media;
        output = {
          ...compactMetadata,
          used: session.previewScreenshotCount,
          limit: EREN_MAX_PREVIEW_SCREENSHOTS,
          attachedImageCount: media.length,
        };
        break;
      }

      case "preview_check": {
        const rawPath = typeof args.path === "string" ? args.path.trim() : undefined;
        const rawViewport = typeof args.viewport === "string" ? args.viewport.trim() : undefined;
        const timeoutMs =
          typeof args.timeout_ms === "number" && Number.isFinite(args.timeout_ms)
            ? args.timeout_ms
            : undefined;
        const result = await executeErenPreviewCheck({
          workspaceOwnerId: session.workspaceOwnerId,
          projectId: session.projectId,
          path: rawPath,
          viewport: rawViewport,
          timeoutMs,
          signal,
          runner: config?.previewCheckRunner,
        });
        output = result;
        break;
      }

      case "preview_diagnostics": {
        const info = await getErenPreviewProjectInfo(
          session.workspaceOwnerId,
          session.projectId,
          { probeHttp: true },
        );
        output = {
          ok: true,
          projectId: info.projectId,
          terminalMode: info.terminalMode,
          defaultEntryPath: info.defaultEntryPath,
          runtime: info.runtime,
          diagnostics: info.diagnostics,
          devServer: {
            running: info.devServer.running,
            name: info.devServer.name ?? null,
            port: info.devServer.port ?? null,
            pid: info.devServer.pid ?? null,
            role: info.devServer.role ?? null,
            framework: info.devServer.framework ?? null,
            state: info.devServer.state ?? null,
            healthStatus: info.devServer.healthStatus ?? null,
            httpHealthStatus: info.devServer.httpHealthStatus ?? null,
            httpStatusCode: info.devServer.httpStatusCode ?? null,
            lastHealthLatencyMs: info.devServer.lastHealthLatencyMs ?? null,
            wsStatus: info.devServer.wsStatus ?? null,
            restartCount: info.devServer.restartCount ?? 0,
            failureReason: info.devServer.failureReason ?? null,
            logsTail: info.devServer.logs.slice(-25),
          },
          processes: info.processes ?? [],
        };
        break;
      }

      case "multi_edit": {
        output = await executeMultiEdit({
          session,
          readSet,
          args,
          config,
          helpers: shared7bHelpers,
          onEvent,
        });
        break;
      }

      case "code_outline": {
        output = await executeCodeOutline({
          session,
          args,
          helpers: shared7bHelpers,
        });
        break;
      }

      case "find_references": {
        output = await executeFindReferences({
          session,
          args,
          helpers: shared7bHelpers,
        });
        break;
      }

      case "get_diagnostics": {
        const diagResult = await executeGetDiagnostics({
          session,
          args,
          config,
          signal,
          helpers: shared7bHelpers,
        });
        onEvent?.(
          "check_completed",
          `get_diagnostics found ${Number(diagResult.errorCount ?? 0)} error(s)`,
          diagResult,
        );
        output = diagResult;
        break;
      }

      case "review_changes": {
        output = await executeReviewChanges({
          session,
          helpers: shared7bHelpers,
        });
        session.reviewChangesCount = (session.reviewChangesCount ?? 0) + 1;
        session.lastReviewTurn = Math.max(session.lastReviewTurn ?? 0, session.turn);
        break;
      }

      case "git_inspect": {
        output = await executeGitInspect({
          session,
          args,
          signal,
          helpers: shared7bHelpers,
        });
        break;
      }

      case "web_fetch": {
        output = await executeWebFetch({
          session,
          args,
          signal,
        });
        break;
      }

      case "web_search": {
        output = await executeWebSearch({
          session,
          args,
          config,
          signal,
        });
        break;
      }

      case "download_file": {
        output = await executeDownloadFile({
          session,
          args,
          signal,
          recordChangedFileOnSession,
          onEvent,
        });
        break;
      }

      case "ask_user": {
        const used = session.askedUserCount ?? 0;
        if (used >= EREN_MAX_ASK_USER_CALLS) {
          throw new Error(
            `ask_user limit reached (max ${EREN_MAX_ASK_USER_CALLS} per run). Choose a sensible default and continue.`,
          );
        }
        const question = typeof args.question === "string" ? args.question.trim() : "";
        if (!question) {
          throw new Error("ask_user requires a non-empty 'question'.");
        }
        const options = Array.isArray(args.options)
          ? args.options
              .map((o) => String(o ?? "").trim())
              .filter(Boolean)
              .slice(0, 6)
          : [];
        session.askedUserCount = used + 1;
        output = {
          ok: true,
          pendingUserAnswer: true,
          question,
          options,
        };
        break;
      }

      case "request_popup": {
        const validTypes = new Set<ErenPopupType>([
          "api_key_config",
          "ai_provider_connect",
          "android_device_pairing",
          "cloud_browser_config",
          "mcp_server_config",
          "oauth_authorization",
          "tool_integration_setup",
          "permission_approval",
          "missing_parameters",
          "workflow_config",
          "connection_diagnostics",
          "error_resolution",
          "feature_settings",
        ]);
        const rawType = typeof args.popup_type === "string" ? args.popup_type.trim() : "";
        if (!validTypes.has(rawType as ErenPopupType)) {
          throw new Error(`Invalid popup_type '${rawType}'.`);
        }
        const popupType = rawType as ErenPopupType;
        const provider = typeof args.provider === "string" ? args.provider.trim() : undefined;
        const capabilityId = typeof args.capability_id === "string" ? args.capability_id.trim() : undefined;
        const relatedTool = typeof args.related_tool === "string" ? args.related_tool.trim() : undefined;
        const serverId = typeof args.server_id === "string" ? args.server_id.trim() : undefined;
        const forceReopen = args.force_reopen === true;

        const customFields: ErenPopupField[] | undefined = Array.isArray(args.fields)
          ? args.fields
              .filter((f): f is Record<string, unknown> => Boolean(f && typeof f === "object"))
              .slice(0, 12)
              .map((f) => {
                const rawFieldType = typeof f.type === "string" ? f.type : "text";
                const fieldType: ErenPopupField["type"] =
                  rawFieldType === "password" ||
                  rawFieldType === "select" ||
                  rawFieldType === "url" ||
                  rawFieldType === "textarea" ||
                  rawFieldType === "checkbox" ||
                  rawFieldType === "number"
                    ? rawFieldType
                    : "text";
                return {
                  name: typeof f.name === "string" && f.name.trim() ? f.name.trim() : `field_${Math.random().toString(36).slice(2, 7)}`,
                  label: typeof f.label === "string" && f.label.trim() ? f.label.trim() : "Value",
                  type: fieldType,
                  required: f.required !== false,
                  sensitive: f.sensitive === true || fieldType === "password",
                  ...(typeof f.placeholder === "string" ? { placeholder: f.placeholder } : {}),
                  ...(typeof f.helper_text === "string" ? { helperText: f.helper_text } : {}),
                  ...(f.default_value !== undefined ? { defaultValue: String(f.default_value) } : {}),
                };
              })
          : undefined;

        const popupRequest = buildPopupRequest({
          popupType,
          title: typeof args.title === "string" ? args.title : undefined,
          explanation: typeof args.explanation === "string" ? args.explanation : undefined,
          requiredFields: customFields,
          provider,
          capabilityId,
          relatedTool,
          serverId,
          approvalId: typeof args.approval_id === "string" ? args.approval_id.trim() : undefined,
          taskId: typeof args.task_id === "string" ? args.task_id.trim() : undefined,
          paramsHash: typeof args.params_hash === "string" ? args.params_hash.trim() : undefined,
          actionSummary: typeof args.action_summary === "string" ? args.action_summary.trim() : undefined,
          riskTier:
            args.risk_tier === "low" || args.risk_tier === "medium" || args.risk_tier === "high"
              ? args.risk_tier
              : undefined,
          originalTaskId: session.id,
          triggerSource:
            popupType === "permission_approval" ? "approval_gate" : "tool_call",
        });

        const dismissKey = popupDismissalKey(popupRequest);
        if (!forceReopen && (session.dismissedPopupKeys ?? []).includes(dismissKey)) {
          output = {
            ok: false,
            dismissedPreviously: true,
            popupType,
            message:
              `The user previously cancelled/dismissed '${popupRequest.title}'. Do not reopen this popup automatically; explain honestly what remains unavailable unless the user requests it again.`,
          };
          break;
        }

        if (!forceReopen) {
          const liveStatus = await getErenLiveStatusSnapshot(session.ownerId);
          if (popupType === "android_device_pairing" && liveStatus.android.onlineDevices > 0) {
            output = {
              ok: true,
              alreadyConnected: true,
              onlineDevices: liveStatus.android.onlineDevices,
              selectedDevice: liveStatus.android.selectedDevice,
              message:
                "An Android Device Host is already paired and online. Proceed directly with ARTEMIS Android tools without opening a pairing popup.",
            };
            break;
          }
          if (popupType === "oauth_authorization" && provider) {
            const alreadyOauth =
              provider === "github"
                ? liveStatus.externalIntegrations.github.connected
                : liveStatus.externalIntegrations.integrations.some(
                    (i) => i.provider === provider && i.status === "connected" && i.eligible,
                  );
            if (alreadyOauth) {
              output = {
                ok: true,
                alreadyConnected: true,
                provider,
                message: `Integration '${provider}' is already connected and verified. Proceed without opening an OAuth popup.`,
              };
              break;
            }
          }
        }

        output = {
          ok: true,
          pendingUserPopup: true,
          popupRequest,
        };
        break;
      }

      case "question_popup": {
        try {
          const validated = validateQuestionPopupInput(args);
          const existingRecord = await getPopupRequestRecord(validated.request_id);
          if (existingRecord) {
            output = {
              ok: false,
              code: "duplicate_request_id",
              error: `Popup request_id '${validated.request_id}' already exists. Generate a new unique request_id.`,
            };
            break;
          }
          if (session.pendingPopup) {
            output = {
              ok: false,
              code: "concurrent_popup_not_allowed",
              error: `Popup '${session.pendingPopup.title}' is already active for this session. Only one popup may be open at a time.`,
            };
            break;
          }

          const popupRequest = buildPopupRequest({
            requestId: validated.request_id,
            popupId: validated.request_id,
            popupType: "question_popup",
            title: validated.question,
            description: validated.explanation,
            explanation: validated.explanation,
            requiredFields: [],
            questionPayload: validated,
            conversationId: session.conversationId,
            relatedTool: "question_popup",
            relatedCapability: "eren.question_popup",
            capabilityId: "eren.question_popup",
            originalTaskId: session.id,
            triggerSource: "tool_call",
            expiresInMs: validated.expires_in_ms,
            validationRules: {
              requireBackendVerification: true,
              confirmButtonLabel: "Submit Selection",
              cancelButtonLabel: "Cancel",
            },
          });

          const dismissKey = popupDismissalKey(popupRequest);
          if ((session.dismissedPopupKeys ?? []).includes(dismissKey)) {
            output = {
              ok: false,
              dismissedPreviously: true,
              code: "popup_previously_dismissed",
              error:
                `The user already skipped or cancelled '${popupRequest.title}'. Respect their decision and do not reopen the same popup; proceed with a safe default or ask only if a genuinely new decision arises.`,
            };
            break;
          }

          output = {
            ok: true,
            pendingUserPopup: true,
            popupRequest,
          };
        } catch (err) {
          if (err instanceof PopupContractError) {
            output = { ok: false, code: err.code, error: err.message };
          } else {
            throw err;
          }
        }
        break;
      }

      case "visual_demo_popup": {
        try {
          const validated = await validateVisualDemoPopupInput(args, {
            userId: session.workspaceOwnerId || session.ownerId,
            projectId: session.projectId,
          });
          const existingRecord = await getPopupRequestRecord(validated.request_id);
          if (existingRecord) {
            output = {
              ok: false,
              code: "duplicate_request_id",
              error: `Popup request_id '${validated.request_id}' already exists. Generate a new unique request_id.`,
            };
            break;
          }
          if (session.pendingPopup) {
            output = {
              ok: false,
              code: "concurrent_popup_not_allowed",
              error: `Popup '${session.pendingPopup.title}' is already active for this session. Only one popup may be open at a time.`,
            };
            break;
          }

          const popupRequest = buildPopupRequest({
            requestId: validated.request_id,
            popupId: validated.request_id,
            popupType: "visual_demo_popup",
            title: validated.title,
            description: validated.description,
            explanation: validated.description,
            requiredFields: [],
            visualDemoPayload: validated,
            conversationId: session.conversationId,
            relatedTool: "visual_demo_popup",
            relatedCapability: "eren.visual_demo_popup",
            capabilityId: "eren.visual_demo_popup",
            originalTaskId: session.id,
            triggerSource: "tool_call",
            expiresInMs: validated.expires_in_ms,
            validationRules: {
              requireBackendVerification: true,
              confirmButtonLabel: "Use Selected Preview",
              cancelButtonLabel: "Cancel",
            },
          });

          const dismissKey = popupDismissalKey(popupRequest);
          if ((session.dismissedPopupKeys ?? []).includes(dismissKey)) {
            output = {
              ok: false,
              dismissedPreviously: true,
              code: "popup_previously_dismissed",
              error:
                `The user already cancelled '${popupRequest.title}'. Respect their decision and do not reopen the same visual preview popup.`,
            };
            break;
          }

          output = {
            ok: true,
            pendingUserPopup: true,
            popupRequest,
          };
        } catch (err) {
          if (err instanceof PopupContractError) {
            output = { ok: false, code: err.code, error: err.message };
          } else {
            throw err;
          }
        }
        break;
      }

      case "update_project_notes": {
        output = await executeUpdateProjectNotes({
          session,
          readSet,
          args,
          config,
          helpers: shared7bHelpers,
          onEvent,
        });
        break;
      }

      case "preview_interact": {
        const interactRes = await executePreviewInteract({
          session,
          args,
          config,
          signal,
          helpers: shared7bHelpers,
        });
        const lifted = interactRes._mediaAttachments;
        if (Array.isArray(lifted) && lifted.length > 0) {
          mediaAttachments = lifted as ErenToolMediaAttachment[];
          const rest = { ...interactRes };
          delete rest._mediaAttachments;
          output = {
            ...rest,
            attachedImageCount: mediaAttachments.length,
          };
        } else {
          output = interactRes;
        }
        break;
      }

      case "set_env": {
        const shouldDelete = args.delete === true;
        const rawKey = typeof args.key === "string" ? args.key.trim() : "";
        const rawDotenv = typeof args.dotenv === "string" ? args.dotenv : "";

        if (shouldDelete) {
          if (!rawKey) {
            throw new Error("set_env with delete=true requires a 'key'.");
          }
          const delRes = await deleteProjectEnvVar(
            session.workspaceOwnerId,
            session.projectId,
            rawKey,
          );
          output = {
            ok: true,
            operation: "delete",
            deleted: delRes.deleted,
            key: delRes.key,
            activeKeys: delRes.activeKeys,
            redacted: true,
          };
          break;
        }

        if (rawDotenv.trim()) {
          const parsed = parseDotEnvContent(rawDotenv);
          if (Object.keys(parsed).length === 0) {
            throw new Error("set_env dotenv payload contained no valid KEY=VALUE entries.");
          }
          const batchRes = await setProjectEnvVars(
            session.workspaceOwnerId,
            session.projectId,
            parsed,
            { source: "dotenv" },
          );
          output = {
            ok: true,
            operation: "dotenv",
            updatedKeys: batchRes.updatedKeys,
            activeKeys: batchRes.activeKeys,
            redacted: true,
          };
          break;
        }

        if (rawKey) {
          if (typeof args.value !== "string") {
            throw new Error("set_env requires a string 'value' when setting 'key'.");
          }
          const setRes = await setProjectEnvVar(
            session.workspaceOwnerId,
            session.projectId,
            rawKey,
            args.value,
            { source: "set_env" },
          );
          output = {
            ok: true,
            operation: "set",
            updatedKeys: [setRes.key],
            activeKeys: setRes.activeKeys,
            redacted: true,
          };
          break;
        }

        output = {
          ok: true,
          operation: "list",
          activeKeys: getProjectEnvKeys(session.workspaceOwnerId, session.projectId),
          redacted: true,
        };
        break;
      }

      case "db_execute": {
        const shouldReset = args.reset === true;
        const rawQuery = typeof args.query === "string" ? args.query.trim() : "";
        if (!shouldReset && !rawQuery) {
          throw new Error("db_execute requires a non-empty SQL 'query' or reset=true.");
        }
        const hasExplicitDestructiveDbAuth =
          args.confirm_destructive === true ||
          /\b(?:reset|drop|truncate|wipe|recreate|rebuild|clean\s+(?:the\s+)?(?:db|database)|fresh\s+(?:db|database)|clear\s+(?:the\s+)?(?:db|database|tables?))\b/i.test(
            session.task || "",
          );
        const isDestructiveSql =
          /\b(?:drop\s+(?:table|database|schema|index|view)|truncate\s+table)\b/i.test(
            rawQuery,
          );
        if ((shouldReset || isDestructiveSql) && !hasExplicitDestructiveDbAuth) {
          throw new Error(
            `Blocked unrequested destructive database operation (${shouldReset ? "reset=true" : "DROP/TRUNCATE SQL"}): inspect schema with db_inspect first and obtain explicit user authorization before wiping or dropping tables.`,
          );
        }
        let resetInfo: Awaited<ReturnType<typeof resetProjectDatabase>> | undefined;
        if (shouldReset) {
          resetInfo = await resetProjectDatabase(
            session.workspaceOwnerId,
            session.projectId,
          );
        }
        if (rawQuery) {
          const sqlRes = await executeProjectSql(
            session.workspaceOwnerId,
            session.projectId,
            rawQuery,
          );
          output = {
            ...sqlRes,
            ...(resetInfo ? { reset: true } : {}),
          };
        } else {
          output = {
            ok: true,
            engine: "sqlite",
            reset: true,
            databaseUrl: resetInfo!.databaseUrl,
          };
        }
        break;
      }

      case "db_inspect": {
        output = (await inspectProjectDatabase(
          session.workspaceOwnerId,
          session.projectId,
        )) as unknown as Record<string, unknown>;
        break;
      }

      case "summon_titan": {
        output = await executeSummonTitan({
          session,
          args,
          modelClient: modelClient ?? defaultErenUniversalClient,
          allDeclarations: getErenFunctionDeclarations(),
          executeTool: (toolInput) =>
            executeErenToolCall({
              ...toolInput,
              modelClient: modelClient ?? defaultErenUniversalClient,
            }),
          config,
          signal,
          onEvent,
        });
        break;
      }

      case "delegate_background_task": {
        if (config?.deepworkRunId || (config?.titanDepth ?? 0) > 0) {
          throw new Error(
            "Recursive delegate_background_task calls inside DeepWork or Titan subagents are forbidden.",
          );
        }
        const objective =
          typeof args.objective === "string" ? args.objective.trim() : "";
        const detailedDirective =
          typeof args.detailed_directive === "string"
            ? args.detailed_directive.trim()
            : "";
        if (!objective || !detailedDirective) {
          throw new Error(
            "delegate_background_task requires non-empty 'objective' and 'detailed_directive'.",
          );
        }

        const { createHash } = await import("node:crypto");
        const explicitIdemKey =
          typeof args.idempotency_key === "string" && args.idempotency_key.trim()
            ? args.idempotency_key.trim()
            : `${session.id}:${createHash("sha256").update(`${objective}\n${detailedDirective}`).digest("hex").slice(0, 16)}`;

        const { delegateBackgroundTask } = await import("./deepwork");
        const delegated = await delegateBackgroundTask({
          userId: session.ownerId,
          workspaceId: session.projectId,
          conversationId: session.conversationId ?? session.id,
          parentTaskId: session.id,
          objective,
          detailedDirective,
          idempotencyKey: explicitIdemKey,
          executionType:
            typeof args.execution_type === "string"
              ? (args.execution_type as any)
              : undefined,
          executionMode:
            args.execution_mode === "write_enabled" ? "write_enabled" : "read_only",
          contextFiles: Array.isArray(args.context_files)
            ? args.context_files.filter((x): x is string => typeof x === "string")
            : undefined,
          researchScope:
            typeof args.research_scope === "string" ? args.research_scope : undefined,
          selectedModel:
            typeof args.selected_model === "string" && args.selected_model.trim()
              ? args.selected_model.trim()
              : session.selectedDeepWorkModelId ?? session.requestedModel ?? session.model,
          allowModelFallback: config?.allowModelFallback,
          priority:
            args.priority === "low" || args.priority === "high"
              ? args.priority
              : "normal",
          requiresVision: args.requires_vision === true,
          allowBrowser: args.allow_browser !== false,
          allowMcp: args.allow_mcp === true,
          allowTitans: args.allow_titans !== false,
          budgets: {
            ...(typeof args.max_duration_ms === "number"
              ? { maxDurationMs: args.max_duration_ms }
              : {}),
            ...(typeof args.max_tokens === "number"
              ? { maxTokens: args.max_tokens }
              : {}),
            ...(typeof args.max_steps === "number"
              ? { maxSteps: args.max_steps }
              : {}),
            ...(typeof args.max_cost_usd === "number"
              ? { maxCostUsd: args.max_cost_usd }
              : {}),
          },
          ...(session.taskEffort?.tier ? { effortTier: session.taskEffort.tier } : {}),
        });

        if (!delegated.delegated || !delegated.backgroundTaskId || !delegated.run) {
          output = {
            ok: false,
            delegated: false,
            rejected_by_policy: true,
            reason: delegated.error ?? delegated.policyEvaluation.reason,
            policy: delegated.policyEvaluation,
            message:
              "DeepWork delegation skipped by selective policy; handle this request directly in foreground.",
          };
          break;
        }

        if (!session.backgroundTaskIds) {
          session.backgroundTaskIds = [];
        }
        if (!session.backgroundTaskIds.includes(delegated.backgroundTaskId)) {
          session.backgroundTaskIds.push(delegated.backgroundTaskId);
        }

        output = {
          ok: true,
          delegated: true,
          deduplicated: Boolean(delegated.deduplicated),
          background_task_id: delegated.backgroundTaskId,
          status: delegated.run.status,
          execution_type: delegated.run.executionType,
          execution_mode: delegated.run.executionMode,
          inherited_model: {
            providerId: delegated.run.modelSnapshotJson.providerId,
            modelId: delegated.run.modelSnapshotJson.modelId,
            modelDisplayName: delegated.run.modelSnapshotJson.modelDisplayName,
          },
          message: delegated.deduplicated
            ? `Background run '${delegated.backgroundTaskId}' was already queued (idempotent replay); continuing foreground work.`
            : `Delegated background run '${delegated.backgroundTaskId}' queued immediately on ${delegated.run.modelSnapshotJson.modelDisplayName}. Continue productive foreground work without waiting.`,
        };
        break;
      }

      case "search_visual_assets": {
        const query = typeof args.query === "string" ? args.query : "";
        const category = (typeof args.category === "string" ? args.category : "all") as VisualCategoryId;
        const assetTypes = Array.isArray(args.asset_types)
          ? (args.asset_types.map((x) => String(x)) as VisualAssetType[])
          : undefined;
        const framework = typeof args.framework === "string" ? args.framework : undefined;
        const licensePolicy = (typeof args.license_policy === "string"
          ? args.license_policy
          : "commercial_safe") as VisualLicensePolicy;
        const limit = typeof args.limit === "number" ? Math.max(1, Math.min(30, args.limit)) : 12;

        const res = await visualFoundryService.searchCatalog({
          query,
          category,
          asset_types: assetTypes,
          framework,
          license_policy: licensePolicy,
          limit,
          ownerId: session.workspaceOwnerId,
          projectId: session.projectId,
        });
        output = {
          ok: true,
          count: res.items.length,
          total_hint: res.total_hint,
          items: res.items.map((item) => ({
            asset_id: item.asset_id,
            provider_id: item.provider_id,
            title: item.title,
            asset_type: item.asset_type,
            format: item.format,
            creator: item.creator,
            license_id: item.license_id,
            commercial_use: item.commercial_use,
            attribution_required: item.attribution_required,
            framework_compatibility: item.framework_compatibility,
            dependencies: item.dependencies,
            source_url: item.source_url,
          })),
          provider_status: res.provider_results.map((p) => ({
            provider_id: p.provider_id,
            status: p.status,
            ...(p.error ? { error: p.error } : {}),
          })),
        };
        break;
      }

      case "discover_terminal_capabilities": {
        const root = await ensureWorkspace(session.workspaceOwnerId, session.projectId);
        const category =
          typeof args.category === "string" && args.category.trim() ? args.category.trim() : undefined;
        const onlyAvailable = args.only_available === true;
        const checkCommand =
          typeof args.check_command === "string" && args.check_command.trim()
            ? args.check_command.trim()
            : undefined;
        const report = discoverAll107Commands({
          workspacePath: root,
          ...(category
            ? { category: category as NonNullable<Parameters<typeof discoverAll107Commands>[0]>["category"] }
            : {}),
          onlyAvailable,
        });
        const installPlan = checkCommand
          ? planMissingDependencyInstall({ commandOrBinary: checkCommand, workspacePath: root })
          : undefined;
        const verification =
          args.verify === true && checkCommand
            ? await verifyInstalledCommand({ commandOrBinary: checkCommand, workspacePath: root })
            : undefined;
        output = {
          ok: true,
          totalCatalogCount: report.totalCatalogCount,
          availableCount: report.availableCount,
          unavailableCount: report.unavailableCount,
          categorySummary: report.categorySummary,
          runtime: report.runtime,
          commands: report.commands,
          ...(installPlan ? { installPlan } : {}),
          ...(verification ? { verification } : {}),
        };
        onEvent?.(
          "check_completed",
          `discover_terminal_capabilities: ${report.availableCount}/${report.totalCatalogCount} commands available`,
          output,
        );
        break;
      }

      case "get_visual_asset": {
        const assetId = typeof args.asset_id === "string" ? args.asset_id.trim() : "";
        if (!assetId) throw new Error("get_visual_asset requires 'asset_id'.");
        const detail = await visualFoundryService.getAssetById(assetId, {
          ownerId: session.workspaceOwnerId,
          projectId: session.projectId,
        });
        if (!detail) {
          throw new Error(`Visual asset '${assetId}' not found or inaccessible.`);
        }
        output = {
          ok: true,
          asset: {
            ...detail.asset,
            preview_svg: detail.asset.preview_svg ? `${detail.asset.preview_svg.slice(0, 600)}` : null,
          },
          license: detail.license,
          license_evaluation: detail.license_evaluation,
          download_preview: detail.download_preview ?? null,
        };
        break;
      }

      case "list_attached_assets": {
        const [attachments, designBrief] = await Promise.all([
          visualFoundryService.listProjectAttachments(
            session.workspaceOwnerId,
            session.projectId,
            session.id,
          ),
          visualFoundryService.getDesignBrief(session.workspaceOwnerId, session.projectId),
        ]);
        output = {
          ok: true,
          count: attachments.length,
          attachments: attachments.map((a) => ({
            attachment_id: a.id,
            asset_id: a.asset_id,
            scope: a.scope,
            intended_role: a.intended_role,
            intended_usage: a.intended_usage,
            title: a.asset.title,
            asset_type: a.asset.asset_type,
            license_id: a.asset.license_id,
            commercial_use: a.asset.commercial_use,
            attribution_required: a.asset.attribution_required,
          })),
          design_brief: designBrief,
        };
        break;
      }

      case "plan_visual_install": {
        const assetIds = Array.isArray(args.asset_ids)
          ? args.asset_ids.map((x) => String(x).trim()).filter(Boolean)
          : [];
        if (assetIds.length === 0) {
          throw new Error("plan_visual_install requires non-empty 'asset_ids'.");
        }
        const plan = await visualFoundryService.planVisualInstall({
          userId: session.workspaceOwnerId,
          projectId: session.projectId,
          sessionId: session.id,
          assetIds,
          targetStack: typeof args.target_stack === "string" ? args.target_stack : undefined,
          intendedUsage: typeof args.intended_usage === "string" ? args.intended_usage : undefined,
        });
        output = {
          ok: true,
          dry_run: true,
          plan,
        };
        break;
      }

      case "apply_visual_install": {
        const planId = typeof args.plan_id === "string" ? args.plan_id.trim() : "";
        if (!planId) throw new Error("apply_visual_install requires 'plan_id'.");
        const applied = await visualFoundryService.applyVisualInstall({
          userId: session.workspaceOwnerId,
          projectId: session.projectId,
          planId,
          overwriteConflicts: args.overwrite_conflicts === true,
          sessionId: session.id,
        });

        const appliedAt = new Date().toISOString();
        for (const writtenPath of applied.written_files) {
          recordChangedFileOnSession(session, {
            path: writtenPath,
            operation: "create",
            beforeSha256: null,
            afterSha256: null,
            updatedAt: appliedAt,
          });
          onEvent?.("file_changed", `Installed visual asset file: ${writtenPath}`, {
            filePath: writtenPath,
            operation: "create",
          });
        }

        output = {
          ...applied,
        };
        break;
      }

      case "get_design_dna": {
        const refreshScan = args.refresh_workspace_scan !== false;
        const [dna, attachments] = await Promise.all([
          visualFoundryService.getDesignDna(session.workspaceOwnerId, session.projectId, {
            inspectWorkspace: refreshScan,
          }),
          visualFoundryService.listProjectAttachments(
            session.workspaceOwnerId,
            session.projectId,
            session.id,
          ),
        ]);
        output = {
          ok: true,
          design_dna: dna,
          attached_assets_count: attachments.length,
          attached_assets: attachments.map((a) => ({
            asset_id: a.asset_id,
            title: a.asset.title,
            asset_type: a.asset.asset_type,
            intended_role: a.intended_role,
          })),
        };
        break;
      }

      case "establish_design_dna": {
        const allowOverwrite = args.allow_user_overwrite === true;
        const incoming: Record<string, unknown> = {};
        for (const section of [
          "visual_identity",
          "color_system",
          "typography",
          "geometry",
          "visual_assets",
          "motion_language",
          "notes",
        ]) {
          if (args[section] !== undefined) {
            incoming[section] = args[section];
          }
        }
        const merged = await visualFoundryService.upsertDesignDna({
          userId: session.workspaceOwnerId,
          projectId: session.projectId,
          incoming,
          actor: "eren",
          allowUserOverwrite: allowOverwrite,
        });
        output = {
          ok: true,
          design_dna: merged.dna,
          applied_fields: merged.applied_fields,
          preserved_locked_fields: merged.preserved_locked_fields,
          warnings: merged.warnings,
        };
        break;
      }

      case "run_visual_qa": {
        const usedIterations = session.visualQaCount ?? 0;
        if (usedIterations >= EREN_MAX_VISUAL_QA_ITERATIONS) {
          output = {
            ok: false,
            capReached: true,
            should_stop: true,
            stop_reason: "max_iterations_reached",
            iteration: usedIterations,
            max_iterations: EREN_MAX_VISUAL_QA_ITERATIONS,
            error: `Visual QA iteration cap reached (${usedIterations}/${EREN_MAX_VISUAL_QA_ITERATIONS}). Summarize remaining findings cleanly without running another QA loop.`,
          };
          break;
        }

        const rawPath = typeof args.path === "string" ? args.path.trim() : undefined;
        const timeoutMs =
          typeof args.timeout_ms === "number" && Number.isFinite(args.timeout_ms)
            ? args.timeout_ms
            : undefined;
        const fixesApplied: VisualQaFix[] = Array.isArray(args.fixes_applied)
          ? args.fixes_applied
              .filter((f): f is Record<string, unknown> => Boolean(f && typeof f === "object"))
              .map((f) => ({
                title: String(f.title ?? "Applied refinement").trim().slice(0, 140),
                description: String(f.description ?? "").trim().slice(0, 260),
                status: "applied" as const,
                ...(Array.isArray(f.file_paths)
                  ? { file_paths: f.file_paths.map((p) => String(p)).slice(0, 8) }
                  : {}),
              }))
          : [];

        let aiAssessment: VisualQaAiAssessment | null = null;
        if (args.ai_assessment && typeof args.ai_assessment === "object" && !Array.isArray(args.ai_assessment)) {
          const rawAi = args.ai_assessment as Record<string, unknown>;
          aiAssessment = {
            assessment_source: "ai_multimodal",
            ...(typeof rawAi.summary === "string" ? { summary: rawAi.summary.trim().slice(0, 500) } : {}),
            ...(rawAi.scores && typeof rawAi.scores === "object"
              ? { scores: rawAi.scores as Partial<VisualQaRunRecord["scores"]> }
              : {}),
            ...(Array.isArray(rawAi.observations)
              ? { observations: rawAi.observations.map((x) => String(x)).slice(0, 10) }
              : {}),
            ...(typeof rawAi.design_dna_alignment === "string"
              ? { design_dna_alignment: rawAi.design_dna_alignment.trim().slice(0, 240) }
              : {}),
          };
        }

        const { report, media } = await executeErenRunVisualQa({
          session,
          path: rawPath,
          timeoutMs,
          aiAssessment,
          fixesApplied,
          signal,
          runner: config?.runVisualQaRunner,
        });

        mediaAttachments = media;
        session.lastVerificationTurn = Math.max(session.lastVerificationTurn ?? 0, session.turn);

        onEvent?.(
          "check_completed",
          `Visual QA Iter ${report.iteration}/${report.max_iterations}: ${report.scores.overall_score}/100 (${report.passed ? "passed" : `${report.issues.length} issue(s)`})`,
          {
            visualQaReport: report,
          },
        );

        // Return structured report with compact viewport metrics (strip base64 from Gemini functionResponse)
        const compactReport: VisualQaRunRecord = {
          ...report,
          viewports: report.viewports.map(({ thumbnailBase64: _b, thumbnailMimeType: _m, ...rest }) => rest),
        };

        output = {
          ok: report.verification_status !== "NOT_VERIFIED",
          passed: report.passed,
          should_stop: report.should_stop,
          stop_reason: report.stop_reason,
          iteration: report.iteration,
          max_iterations: report.max_iterations,
          verification_status: report.verification_status,
          scores: report.scores,
          automated_scores: report.automated_scores,
          assessment_boundary: report.assessment_boundary,
          critical_issues_count: report.critical_issues.length,
          issues_count: report.issues.length,
          issues: report.issues,
          suggested_fixes: report.suggested_fixes,
          warnings: report.warnings,
          visualQaReport: compactReport,
          attachedImageCount: media.length,
        };
        break;
      }

      case "run_functional_qa": {
        const usedIterations = session.functionalQaCount ?? 0;
        const requestedMax =
          typeof args.max_iterations === "number" && Number.isFinite(args.max_iterations)
            ? Math.max(1, Math.min(EREN_MAX_FUNCTIONAL_QA_ITERATIONS, Math.floor(args.max_iterations)))
            : EREN_MAX_FUNCTIONAL_QA_ITERATIONS;
        if (usedIterations >= requestedMax) {
          output = {
            ok: false,
            verdict: "BLOCKED",
            capReached: true,
            should_stop: true,
            stop_reason: "max_iterations_reached",
            iteration: usedIterations,
            max_iterations: requestedMax,
            error: `Functional QA iteration budget reached (${usedIterations}/${requestedMax}). Report remaining verified and unverified findings honestly without another loop.`,
          };
          break;
        }

        const { report } = await executeFunctionalQaSession({
          session,
          args,
          config,
          signal,
          onMilestone: (milestone, detail, extra) => {
            onEvent?.(
              "check_completed",
              detail ? `${milestone}: ${detail}` : milestone,
              {
                functionalQaMilestone: milestone,
                ...(detail ? { detail } : {}),
                ...(extra ?? {}),
              },
            );
          },
        });

        session.lastVerificationTurn = Math.max(session.lastVerificationTurn ?? 0, session.turn);

        output = {
          ok: report.status === "passed",
          status: report.status,
          verdict: report.verdict,
          verification_status: report.verification_status,
          overall_summary: report.overall_summary,
          iteration: report.iteration,
          max_iterations: report.max_iterations,
          should_stop: report.should_stop,
          stop_reason: report.stop_reason,
          rollback_recommended: Boolean(report.rollback_recommended),
          requirements_tested: report.requirements_tested,
          test_suites: report.test_suites,
          failures: report.failures,
          repairs: report.repairs,
          regressions: report.regressions,
          unverified_requirements: report.unverified_requirements,
          cleanup_status: report.cleanup_status,
          warnings: report.warnings,
          functionalQaReport: report,
        };
        break;
      }

      case "mobile_autonomy_task": {
        const action =
          typeof args.action === "string" ? args.action.trim() : "";
        if (action === "list_capabilities") {
          const snapshot = getCapabilityRegistrySnapshot();
          output = {
            ok: true,
            action,
            capabilities: snapshot.capabilities,
            unsupportedAndroidCapabilities: snapshot.unsupportedAndroid,
          };
          break;
        }
        if (action === "status") {
          const taskId =
            typeof args.task_id === "string" ? args.task_id.trim() : "";
          if (!taskId) {
            throw new Error("task_id is required when action is 'status'.");
          }
          const detail = await getMobileAutonomyTaskDetail(
            session.ownerId,
            taskId,
          );
          if (!detail) {
            throw new Error(`Mobile autonomy task '${taskId}' not found.`);
          }
          output = {
            ok: true,
            action,
            task: detail.task,
            checkpointCount: detail.checkpoints.length,
            artifactCount: detail.artifacts.length,
            journalStepCount: detail.journalSteps.length,
            modelDecisionCount: detail.modelDecisions.length,
          };
          break;
        }
        if (action === "list_journal") {
          const taskId =
            typeof args.task_id === "string" ? args.task_id.trim() : "";
          if (!taskId) {
            throw new Error("task_id is required when action is 'list_journal'.");
          }
          const journalSteps = await listTaskJournalSteps(session.ownerId, taskId);
          output = {
            ok: true,
            action,
            taskId,
            journalSteps,
          };
          break;
        }
        if (action === "list_model_decisions") {
          const taskId =
            typeof args.task_id === "string" ? args.task_id.trim() : "";
          if (!taskId) {
            throw new Error(
              "task_id is required when action is 'list_model_decisions'.",
            );
          }
          const modelDecisions = await listTaskModelDecisions(
            session.ownerId,
            taskId,
          );
          output = {
            ok: true,
            action,
            taskId,
            modelDecisions,
          };
          break;
        }
        if (action === "resume_handoff") {
          const taskId =
            typeof args.task_id === "string" ? args.task_id.trim() : "";
          if (!taskId) {
            throw new Error(
              "task_id is required when action is 'resume_handoff'.",
            );
          }
          const resumed = await resumeHumanHandoffTask({
            userId: session.ownerId,
            taskId,
            note: typeof args.note === "string" ? args.note.trim() : undefined,
          });
          output = {
            ok: true,
            action,
            task: resumed.task,
            artifact: resumed.artifact ?? null,
          };
          break;
        }
        if (action === "android_device_diagnose") {
          const diagnostics = await diagnoseAndroidDeviceForUser({
            userId: session.ownerId,
            deviceId:
              typeof args.device_id === "string" ? args.device_id.trim() : null,
          });
          output = { ok: true, action, diagnostics };
          break;
        }
        if (action === "android_device_observe") {
          const observation = await observeAndroidDeviceForUser({
            userId: session.ownerId,
            deviceId:
              typeof args.device_id === "string" ? args.device_id.trim() : null,
            taskId:
              typeof args.task_id === "string" ? args.task_id.trim() : null,
          });
          session.activeEnvironment = "ANDROID_DEVICE_HOST";
          session.unifiedEnvironment = "ANDROID_DEVICE_HOST";
          if (observation.screenshotBase64) {
            mediaAttachments.push({
              mimeType: observation.screenshotMimeType || "image/png",
              data: observation.screenshotBase64,
              label: `android-device-${observation.deviceId}`,
            });
          }
          output = {
            ok: true,
            action,
            observation: summarizeAndroidObservationForTool(observation),
          };
          break;
        }
        if (action === "android_device_act") {
          const androidAction =
            typeof args.android_action === "string"
              ? (args.android_action.trim() as AndroidActionName)
              : null;
          if (!androidAction) {
            throw new Error("android_action is required for android_device_act.");
          }
          const targetAndroidDevice = await getUserAndroidDevice(
            session.ownerId,
            typeof args.device_id === "string" && args.device_id.trim()
              ? args.device_id.trim()
              : null,
          );
          if (!targetAndroidDevice) {
            throw new Error("No Android device selected or connected for this user.");
          }
          const result = await executeAndroidDeviceAction({
            userId: session.ownerId,
            deviceId: targetAndroidDevice.id,
            request: {
              action: androidAction,
              observationId:
                typeof args.observation_id === "string"
                  ? args.observation_id.trim()
                  : undefined,
              taskId:
                typeof args.task_id === "string"
                  ? args.task_id.trim()
                  : undefined,
              elementIndex:
                typeof args.element_index === "number"
                  ? args.element_index
                  : undefined,
              normalizedCoordinates:
                typeof args.x === "number" && typeof args.y === "number"
                  ? [args.x, args.y]
                  : undefined,
              text: typeof args.text === "string" ? args.text : undefined,
              packageName:
                typeof args.text === "string" && androidAction === "app_launch"
                  ? args.text.trim()
                  : undefined,
              direction:
                args.direction === "up" ||
                args.direction === "down" ||
                args.direction === "left" ||
                args.direction === "right"
                  ? args.direction
                  : undefined,
            },
          });
          session.activeEnvironment = "ANDROID_DEVICE_HOST";
          session.unifiedEnvironment = "ANDROID_DEVICE_HOST";
          if (result.afterObservation?.screenshotBase64) {
            mediaAttachments.push({
              mimeType: result.afterObservation.screenshotMimeType || "image/png",
              data: result.afterObservation.screenshotBase64,
              label: `android-after-${androidAction}`,
            });
          }
          output = { ok: result.ok, action, result };
          break;
        }
        if (action === "create_or_run" || action === "request_handoff") {
          const goal = typeof args.goal === "string" ? args.goal.trim() : "";
          if (!goal) {
            throw new Error(
              `goal is required when action is '${action}'.`,
            );
          }
          const preferredChannel =
            action === "request_handoff"
              ? ("HUMAN_HANDOFF" as ExecutionChannel)
              : typeof args.preferred_channel === "string"
                ? (args.preferred_channel as ExecutionChannel)
                : undefined;
          if (preferredChannel === "ANDROID_DEVICE_HOST") {
            const androidTask = await submitAndroidDeviceTask({
              userId: session.ownerId,
              projectId: session.projectId,
              erenSessionId: session.id,
              goal,
              deviceId:
                typeof args.device_id === "string" ? args.device_id.trim() : null,
            });
            session.activeAutonomyTaskId = androidTask.task.id;
            session.activeEnvironment = androidTask.task.executionChannel || "ANDROID_DEVICE_HOST";
            session.unifiedEnvironment = "ANDROID_DEVICE_HOST";
            output = {
              ok: true,
              action,
              task: androidTask.task,
              observationId: androidTask.observation?.observationId ?? null,
            };
            break;
          }
          const created = await createMobileAutonomyTask({
            userId: session.ownerId,
            projectId: session.projectId,
            erenSessionId: session.id,
            sourceSurface: "website",
            title: typeof args.title === "string" ? args.title.trim() : undefined,
            goal,
            preferredChannel,
            capabilityId:
              typeof args.capability_id === "string"
                ? args.capability_id.trim()
                : undefined,
            targetUrl:
              typeof args.target_url === "string"
                ? args.target_url.trim()
                : undefined,
            actionPayload:
              typeof args.note === "string" && args.note.trim()
                ? { handoffInstruction: args.note.trim() }
                : undefined,
            idempotencyKey:
              typeof args.idempotency_key === "string"
                ? args.idempotency_key.trim()
                : undefined,
            maxRuntimeMs:
              typeof args.max_runtime_ms === "number"
                ? args.max_runtime_ms
                : undefined,
            modelCategory:
              args.model_category === "flash_lite" ||
              args.model_category === "gemma" ||
              args.model_category === "vision" ||
              args.model_category === "advanced"
                ? (args.model_category as ModelRoutingCategory)
                : undefined,
            executionMode:
              args.execution_mode === "eren_loop" ? "eren_loop" : "capability",
            observationMode:
              args.observation_mode === "adaptive" ||
              args.observation_mode === "dom_only" ||
              args.observation_mode === "full_visual"
                ? (args.observation_mode as BrowserObservationMode)
                : undefined,
            autoExecute: true,
          });
          session.activeAutonomyTaskId = created.task.id;
          session.activeEnvironment = created.task.channel;
          session.unifiedEnvironment =
            created.task.channel === "OFFICIAL_API"
              ? "OFFICIAL_INTEGRATION"
              : (created.task.channel as ErenSessionState["unifiedEnvironment"]);
          if (created.task.verificationStatus) {
            session.latestVerificationStatus = created.task.verificationStatus;
          }
          const metaTargetUrl =
            typeof created.task.metadata?.targetUrl === "string"
              ? created.task.metadata.targetUrl
              : typeof created.task.handoffRequest?.targetUrl === "string"
                ? created.task.handoffRequest.targetUrl
                : undefined;
          const taskBrowserSessionId =
            typeof created.task.browserSessionId === "string"
              ? created.task.browserSessionId
              : typeof created.task.metadata?.browserSessionId === "string"
                ? created.task.metadata.browserSessionId
                : undefined;
          if (taskBrowserSessionId) {
            session.activeBrowserSessionId = taskBrowserSessionId;
          }
          if (metaTargetUrl) {
            session.latestBrowserUrl = metaTargetUrl;
          }
          onEvent?.(
            "plan_updated",
            `Eren routed task ${created.task.id} via ${session.unifiedEnvironment} -> ${created.task.status}`,
            {
              mobileAutonomyTaskId: created.task.id,
              unifiedEnvironment: session.unifiedEnvironment,
              status: created.task.status,
              channel: created.task.channel,
              verificationStatus: created.task.verificationStatus,
              ...(taskBrowserSessionId ? { browserSessionId: taskBrowserSessionId } : {}),
            },
          );
          output = {
            ok: true,
            action,
            deduplicated: created.deduplicated,
            task: created.task,
          };
          break;
        }
        if (action === "create_workflow") {
          const objective =
            typeof args.goal === "string" ? args.goal.trim() : "";
          if (!objective) {
            throw new Error("goal is required when action is 'create_workflow'.");
          }
          const created = await createAutonomousWorkflow({
            userId: session.ownerId,
            projectId: session.projectId,
            erenSessionId: session.id,
            title: typeof args.title === "string" ? args.title.trim() : undefined,
            objective,
            domain:
              typeof args.domain === "string"
                ? (args.domain as WorkflowDomain)
                : undefined,
            urls: Array.isArray(args.urls)
              ? args.urls.filter((u: unknown): u is string => typeof u === "string")
              : undefined,
            targetUrl:
              typeof args.target_url === "string"
                ? args.target_url.trim()
                : undefined,
            maxRuntimeMs:
              typeof args.max_runtime_ms === "number"
                ? args.max_runtime_ms
                : undefined,
          });
          session.activeAutonomyTaskId = created.taskId;
          const workflow = await advanceWorkflowExecution({
            userId: session.ownerId,
            workflowId: created.workflow.workflowId,
          });
          onEvent?.(
            "plan_updated",
            `Workflow ${workflow.workflowId} -> ${workflow.status} (${workflow.completedSteps.length}/${workflow.executionPlan.steps.length} steps)`,
            {
              workflowId: workflow.workflowId,
              mobileAutonomyTaskId: created.taskId,
              status: workflow.status,
            },
          );
          output = {
            ok: true,
            action,
            taskId: created.taskId,
            workflow,
          };
          break;
        }
        if (action === "workflow_status") {
          const workflowId =
            typeof args.workflow_id === "string" ? args.workflow_id.trim() : "";
          if (!workflowId) {
            throw new Error("workflow_id is required for 'workflow_status'.");
          }
          const workflow = await getWorkflowSnapshotForUser(
            session.ownerId,
            workflowId,
          );
          if (!workflow) {
            throw new Error(`Workflow '${workflowId}' not found.`);
          }
          output = { ok: true, action, workflow };
          break;
        }
        if (action === "approve_workflow_action") {
          const approvalId =
            typeof args.approval_id === "string" ? args.approval_id.trim() : "";
          if (!approvalId) {
            throw new Error(
              "approval_id is required for 'approve_workflow_action'.",
            );
          }
          const res = await decideWorkflowApprovalAndAdvance({
            userId: session.ownerId,
            approvalId,
            decision: args.approved === true ? "approved" : "rejected",
            note: typeof args.note === "string" ? args.note.trim() : undefined,
            expectedParamsHash:
              typeof args.expected_params_hash === "string"
                ? args.expected_params_hash.trim()
                : undefined,
          });
          output = { ok: true, action, ...res };
          break;
        }
        throw new Error(`Unsupported mobile_autonomy_task action '${action}'.`);
      }

      case "cloud_browser": {
        if (signal?.aborted) {
          throw new DOMException("cloud_browser tool call aborted.", "AbortError");
        }
        const action =
          typeof args.action === "string" ? args.action.trim() : "";
        let browserSessionId =
          (typeof args.browser_session_id === "string"
            ? args.browser_session_id.trim()
            : "") ||
          session.activeBrowserSessionId ||
          "";

        const workspaceBaseDir = await ensureWorkspace(
          session.workspaceOwnerId,
          session.projectId,
        );
        const workspaceBrowserPolicy = {
          allowWorkspaceDownloads: true,
          downloadRootDir: path.join(workspaceBaseDir, "downloads"),
          downloadRelativeBase: "downloads",
          maxDownloadBytes: 10 * 1024 * 1024,
        };

        const recordBrowserDownloads = (
          downloads?: Array<{
            relativePath: string;
            filename: string;
            byteLength: number;
            sha256: string;
            sourceUrl: string;
            savedAt: string;
          }>,
        ) => {
          if (!downloads || downloads.length === 0) return;
          for (const dl of downloads) {
            recordChangedFileOnSession(session, {
              path: dl.relativePath,
              operation: "create",
              beforeSha256: null,
              afterSha256: dl.sha256,
              diff: "",
              addedLines: 0,
              removedLines: 0,
              updatedAt: dl.savedAt,
            });
            onEvent?.("file_changed", `Downloaded ${dl.relativePath} (${dl.byteLength} bytes)`, {
              filePath: dl.relativePath,
              operation: "create",
              diff: "",
              addedLines: 0,
              removedLines: 0,
            });
          }
        };

        if (action === "list_sessions") {
          const sessions = await defaultCloudBrowserManager.listSessions(
            session.ownerId,
            { projectId: session.projectId },
          );
          output = { ok: true, action, actionType: action, sessions };
          break;
        }

        if (
          action === "open_session" ||
          (action === "navigate" && !browserSessionId)
        ) {
          const opened = await defaultCloudBrowserManager.openSession({
            userId: session.ownerId,
            projectId: session.projectId,
            erenSessionId: session.id,
            autonomyTaskId:
              typeof args.autonomy_task_id === "string" && args.autonomy_task_id.trim()
                ? args.autonomy_task_id.trim()
                : session.activeAutonomyTaskId,
            url: typeof args.url === "string" ? args.url.trim() : undefined,
            viewportPreset:
              args.viewport_preset === "mobile" ||
              args.viewport_preset === "tablet" ||
              args.viewport_preset === "desktop"
                ? (args.viewport_preset as BrowserViewportPreset)
                : "desktop",
            policyOptions: workspaceBrowserPolicy,
          });
          const shot = opened.observation.screenshotId
            ? await defaultCloudBrowserManager.getScreenshot(
                session.ownerId,
                opened.session.id,
                opened.observation.screenshotId,
              )
            : null;
          if (shot) {
            mediaAttachments.push({
              mimeType: shot.mimeType,
              data: shot.base64Data,
              label: `cloud-browser:${opened.session.id}`,
              width: shot.width,
              height: shot.height,
              byteLength: shot.byteLength,
            });
          }
          const activeTab = opened.tabs.find((t) => t.active) ?? opened.tabs[0];
          session.activeEnvironment = "CLOUD_BROWSER";
          session.unifiedEnvironment = "CLOUD_BROWSER";
          session.activeBrowserSessionId = opened.session.id;
          session.activeTabId = activeTab?.id ?? undefined;
          session.latestBrowserUrl = opened.observation.url;
          session.latestScreenshotId = opened.observation.screenshotId ?? null;
          session.latestVerificationStatus = "REAL";
          onEvent?.("plan_updated", `Opened Cloud Browser session ${opened.session.id}`, {
            browserSessionId: opened.session.id,
            url: opened.observation.url,
            tabId: activeTab?.id ?? "",
            tabTitle: opened.observation.title,
            actionType: action === "navigate" ? "navigate" : "open_session",
            status: opened.session.status,
            screenshotId: opened.observation.screenshotId,
          });
          output = {
            ok: true,
            browserSessionId: opened.session.id,
            url: opened.observation.url,
            tabId: activeTab?.id ?? "",
            activeTabId: activeTab?.id ?? "",
            tabCount: opened.tabs.length,
            tabTitle: opened.observation.title,
            action: action === "navigate" ? "navigate" : "open_session",
            actionType: action === "navigate" ? "navigate" : "open_session",
            targetDescription: opened.observation.url,
            status: opened.session.status,
            verificationStatus: "REAL",
            screenshotId: opened.observation.screenshotId,
            tabs: opened.tabs.map((t) => ({
              id: t.id,
              title: t.title,
              url: t.url,
              active: t.active,
            })),
            interactiveElements: opened.observation.dom.interactiveElements
              .slice(0, 30)
              .map((el) => ({
                elementId: el.elementId,
                role: el.role,
                accessibleName: el.accessibleName,
                disabled: el.disabled,
                visible: el.visible,
              })),
            untrustedPageContext: opened.observation.untrustedPageContext,
          };
          break;
        }

        if (!browserSessionId && action !== "computer_use") {
          throw new Error(
            `browser_session_id is required for cloud_browser action '${action}'.`,
          );
        }

        if (action === "status") {
          const detail = await defaultCloudBrowserManager.getSessionDetail(
            session.ownerId,
            browserSessionId,
          );
          if (!detail) {
            throw new Error(
              `Cloud Browser session '${browserSessionId}' not found.`,
            );
          }
          output = {
            ok: true,
            browserSessionId,
            action,
            actionType: action,
            activeTabId: detail.session.activeTabId ?? undefined,
            tabCount: detail.tabs.length,
            status: detail.session.status,
            url: detail.session.lastUrl ?? undefined,
            ...detail,
          };
          break;
        }

        if (action === "pause") {
          const paused = await defaultCloudBrowserManager.pauseSession(
            session.ownerId,
            browserSessionId,
          );
          if (session.activeAutonomyTaskId) {
            try {
              const taskEngine = await import("../mobile-autonomy/task-engine");
              await taskEngine
                .pauseMobileAutonomyTask(
                  session.ownerId,
                  session.activeAutonomyTaskId,
                  "Paused via Eren cloud_browser tool.",
                  { skipBrowserSync: true, skipErenSync: true },
                )
                .catch(() => undefined);
            } catch {
              // Non-fatal
            }
          }
          output = {
            ok: true,
            browserSessionId,
            action: "pause",
            actionType: "pause",
            status: paused.status,
            session: paused,
          };
          break;
        }

        if (action === "resume") {
          const resumed = await defaultCloudBrowserManager.resumeSession(
            session.ownerId,
            browserSessionId,
          );
          if (session.activeAutonomyTaskId) {
            try {
              const taskEngine = await import("../mobile-autonomy/task-engine");
              await taskEngine
                .resumeMobileAutonomyTask(session.ownerId, session.activeAutonomyTaskId, {
                  skipBrowserSync: true,
                  skipErenSync: true,
                })
                .catch(() => undefined);
            } catch {
              // Non-fatal
            }
          }
          output = {
            ok: true,
            browserSessionId,
            action: "resume",
            actionType: "resume",
            status: resumed.session.status,
            activeTabId: resumed.session.activeTabId ?? undefined,
            tabCount: resumed.tabs.length,
            url: resumed.observation.url,
            tabTitle: resumed.observation.title,
            screenshotId: resumed.observation.screenshotId,
            rehydratedFromStorageState: resumed.rehydratedFromStorageState,
            untrustedPageContext: resumed.observation.untrustedPageContext,
          };
          break;
        }

        if (action === "close") {
          const closed = await defaultCloudBrowserManager.closeSession(
            session.ownerId,
            browserSessionId,
          );
          if (session.activeBrowserSessionId === browserSessionId) {
            session.activeBrowserSessionId = undefined;
            session.activeTabId = undefined;
          }
          output = {
            ok: Boolean(closed),
            browserSessionId,
            action: "close",
            actionType: "close",
            status: closed?.status ?? "closed",
          };
          break;
        }

        if (action === "computer_use") {
          const goalText =
            (typeof args.goal === "string" && args.goal.trim()) ||
            (typeof args.target === "string" && args.target.trim()) ||
            session.task;
          const cuRes = await runVisualComputerUseLoop({
            userId: session.ownerId,
            projectId: session.projectId,
            autonomyTaskId:
              typeof args.autonomy_task_id === "string" && args.autonomy_task_id.trim()
                ? args.autonomy_task_id.trim()
                : session.activeAutonomyTaskId,
            erenSessionId: session.id,
            goal: goalText,
            url: typeof args.url === "string" ? args.url.trim() : undefined,
            browserManager: defaultCloudBrowserManager,
            browserSessionId: browserSessionId || undefined,
            policyOptions: workspaceBrowserPolicy,
            viewportPreset:
              args.viewport_preset === "mobile" ||
              args.viewport_preset === "tablet" ||
              args.viewport_preset === "desktop"
                ? (args.viewport_preset as BrowserViewportPreset)
                : "desktop",
            observationMode:
              args.observation_mode === "adaptive" ||
              args.observation_mode === "dom_only" ||
              args.observation_mode === "full_visual"
                ? (args.observation_mode as BrowserObservationMode)
                : "full_visual",
            signal,
          });
          if (cuRes.latestScreenshotId) {
            const shot = await defaultCloudBrowserManager.getScreenshot(
              session.ownerId,
              cuRes.browserSessionId,
              cuRes.latestScreenshotId,
            );
            if (shot) {
              mediaAttachments.push({
                mimeType: shot.mimeType,
                data: shot.base64Data,
                label: `cloud-browser:${cuRes.browserSessionId}:computer_use`,
                width: shot.width,
                height: shot.height,
                byteLength: shot.byteLength,
              });
            }
          }
          recordBrowserDownloads(cuRes.capturedDownloads);
          session.activeEnvironment = cuRes.handoffRequired ? "HUMAN_HANDOFF" : "CLOUD_BROWSER";
          session.unifiedEnvironment = cuRes.handoffRequired ? "HUMAN_HANDOFF" : "CLOUD_BROWSER";
          session.activeBrowserSessionId = cuRes.browserSessionId;
          if (cuRes.activeTabId) session.activeTabId = cuRes.activeTabId;
          if (cuRes.url) session.latestBrowserUrl = cuRes.url;
          if (cuRes.latestScreenshotId) session.latestScreenshotId = cuRes.latestScreenshotId;
          if (cuRes.verificationStatus) session.latestVerificationStatus = cuRes.verificationStatus;
          output = {
            ...cuRes,
            action: "computer_use",
            actionType: "computer_use",
          };
          break;
        }

        const parsedFields = Array.isArray(args.fields)
          ? (args.fields as Array<Record<string, unknown>>).map((f) => ({
              ...(typeof f.target === "string" ? { target: f.target.trim() } : {}),
              ...(typeof f.selector === "string" ? { selector: f.selector.trim() } : {}),
              ...(typeof f.text === "string" ? { text: f.text } : {}),
              ...(typeof f.value === "string" ? { value: f.value } : {}),
              ...(f.mode === "fill" || f.mode === "type" || f.mode === "select"
                ? { mode: f.mode as "fill" | "type" | "select" }
                : {}),
            }))
          : undefined;

        const parsedCoords =
          args.coordinates &&
          typeof args.coordinates === "object" &&
          typeof (args.coordinates as { x?: unknown }).x === "number" &&
          typeof (args.coordinates as { y?: unknown }).y === "number"
            ? {
                screenshotId: String(
                  (args.coordinates as { screenshotId?: unknown }).screenshotId ?? "",
                ),
                x: Number((args.coordinates as { x: number }).x),
                y: Number((args.coordinates as { y: number }).y),
                ...(typeof (args.coordinates as { viewportWidth?: unknown }).viewportWidth === "number"
                  ? { viewportWidth: (args.coordinates as { viewportWidth: number }).viewportWidth }
                  : {}),
                ...(typeof (args.coordinates as { viewportHeight?: unknown }).viewportHeight === "number"
                  ? { viewportHeight: (args.coordinates as { viewportHeight: number }).viewportHeight }
                  : {}),
              }
            : undefined;

        const parseEndpoint = (raw: unknown) =>
          raw && typeof raw === "object"
            ? {
                ...(typeof (raw as { target?: unknown }).target === "string"
                  ? { target: (raw as { target: string }).target.trim() }
                  : {}),
                ...(typeof (raw as { selector?: unknown }).selector === "string"
                  ? { selector: (raw as { selector: string }).selector.trim() }
                  : {}),
              }
            : undefined;

        const actionReq: BrowserActionRequest = {
          action: action as BrowserActionRequest["action"],
          url: typeof args.url === "string" ? args.url.trim() : undefined,
          tabId: typeof args.tab_id === "string" ? args.tab_id.trim() : undefined,
          target:
            typeof args.target === "string" ? args.target.trim() : undefined,
          selector:
            typeof args.selector === "string"
              ? args.selector.trim()
              : undefined,
          text: typeof args.text === "string" ? args.text : undefined,
          key: typeof args.key === "string" ? args.key.trim() : undefined,
          ...(Array.isArray(args.modifiers)
            ? {
                modifiers: args.modifiers.filter(
                  (m): m is string => typeof m === "string" && m.trim().length > 0,
                ),
              }
            : {}),
          value: typeof args.value === "string" ? args.value : undefined,
          ...(typeof args.goal === "string" ? { goal: args.goal.trim() } : {}),
          ...(parsedFields ? { fields: parsedFields } : {}),
          ...(parsedCoords ? { coordinates: parsedCoords } : {}),
          ...(args.drag_from ? { dragFrom: parseEndpoint(args.drag_from) } : {}),
          ...(args.drag_to ? { dragTo: parseEndpoint(args.drag_to) } : {}),
          ...(args.submit_after === true ? { submitAfter: true } : {}),
          scrollDirection:
            args.scroll_direction === "up" ||
            args.scroll_direction === "down" ||
            args.scroll_direction === "left" ||
            args.scroll_direction === "right" ||
            args.scroll_direction === "top" ||
            args.scroll_direction === "bottom"
              ? args.scroll_direction
              : undefined,
          ...(typeof args.scroll_pixels === "number"
            ? { scrollPixels: args.scroll_pixels }
            : {}),
          waitMs:
            typeof args.wait_ms === "number" ? args.wait_ms : undefined,
          waitForText:
            typeof args.wait_for_text === "string"
              ? args.wait_for_text
              : undefined,
          fullPage: args.full_page === true,
          groundingMode:
            args.grounding_mode === "dom_only" ||
            args.grounding_mode === "visual"
              ? args.grounding_mode
              : "auto",
          ...(args.observation_mode === "adaptive" ||
          args.observation_mode === "dom_only" ||
          args.observation_mode === "full_visual"
            ? { observationMode: args.observation_mode as BrowserObservationMode }
            : {}),
          signal,
          ...(typeof args.expected_text === "string" ||
          typeof args.expected_url_includes === "string" ||
          args.require_visual_change === true
            ? {
                verify: {
                  ...(typeof args.expected_text === "string"
                    ? { expectedText: args.expected_text }
                    : {}),
                  ...(typeof args.expected_url_includes === "string"
                    ? { expectedUrlIncludes: args.expected_url_includes }
                    : {}),
                  ...(args.require_visual_change === true
                    ? { requireVisualChange: true }
                    : {}),
                },
              }
            : {}),
        };

        const res = await defaultCloudBrowserManager.executeAction(
          session.ownerId,
          browserSessionId,
          actionReq,
          { policyOptions: workspaceBrowserPolicy },
        );
        recordBrowserDownloads(res.capturedDownloads);
        if (res.observation?.screenshotId) {
          const shot = await defaultCloudBrowserManager.getScreenshot(
            session.ownerId,
            browserSessionId,
            res.observation.screenshotId,
          );
          if (shot) {
            mediaAttachments.push({
              mimeType: shot.mimeType,
              data: shot.base64Data,
              label: `cloud-browser:${browserSessionId}:${res.actionType}`,
              width: shot.width,
              height: shot.height,
              byteLength: shot.byteLength,
            });
          }
        }
        const detailAfter = await defaultCloudBrowserManager
          .getSessionDetail(session.ownerId, browserSessionId)
          .catch(() => null);
        session.activeEnvironment = res.handoffRequired ? "HUMAN_HANDOFF" : "CLOUD_BROWSER";
        session.unifiedEnvironment = res.handoffRequired ? "HUMAN_HANDOFF" : "CLOUD_BROWSER";
        session.activeBrowserSessionId = res.browserSessionId;
        session.activeTabId = res.tabId;
        session.latestBrowserUrl = res.url;
        session.latestScreenshotId = res.observation?.screenshotId ?? session.latestScreenshotId ?? null;
        session.latestVerificationStatus = res.verification.status;
        output = {
          ok: res.ok,
          browserSessionId: res.browserSessionId,
          url: res.url,
          tabId: res.tabId,
          activeTabId: res.tabId,
          tabCount: detailAfter?.tabs.length,
          tabTitle: res.tabTitle,
          action: res.actionType,
          actionType: res.actionType,
          targetDescription: res.targetDescription,
          status: res.status,
          durationMs: res.durationMs,
          verificationStatus: res.verification.status,
          verification: res.verification,
          ...(res.capturedDownloads ? { capturedDownloads: res.capturedDownloads } : {}),
          ...(res.grounding
            ? {
                grounding: {
                  method: res.grounding.method,
                  confidence: res.grounding.confidence,
                  ...(res.grounding.modelUsed
                    ? { modelUsed: res.grounding.modelUsed }
                    : {}),
                },
              }
            : {}),
          screenshotId: res.observation?.screenshotId ?? null,
          ...(res.approvalRequired ? { approvalRequired: res.approvalRequired } : {}),
          ...(res.handoffRequired ? { handoffRequired: res.handoffRequired } : {}),
          ...(res.error ? { error: res.error } : {}),
          interactiveElements:
            res.observation?.dom.interactiveElements.slice(0, 30).map((el) => ({
              elementId: el.elementId,
              role: el.role,
              accessibleName: el.accessibleName,
              disabled: el.disabled,
              visible: el.visible,
            })) ?? [],
          ...(res.observation
            ? { untrustedPageContext: res.observation.untrustedPageContext }
            : {}),
        };
        break;
      }

      case "search_memory": {
        const query = typeof args.query === "string" ? args.query.trim() : "";
        if (!query) {
          throw new Error("search_memory requires a non-empty query.");
        }
        const scope =
          args.scope === "user" || args.scope === "project" ? args.scope : "all";
        const categories =
          typeof args.category === "string" &&
          ["user_profile", "project", "episodic", "procedural"].includes(
            args.category,
          )
            ? [args.category as ErenMemoryCategory]
            : undefined;
        const limit =
          typeof args.limit === "number"
            ? Math.max(1, Math.min(25, Math.floor(args.limit)))
            : 10;
        const matches = await searchMemoriesHybrid({
          userId: session.ownerId,
          projectId: session.projectId,
          query,
          scope,
          categories,
          limit,
        });
        output = {
          ok: true,
          count: matches.length,
          matches: matches.map((m) => ({
            id: m.memory.id,
            scope: m.memory.memoryTable,
            category: m.memory.category,
            memoryKind: m.memory.memoryKind,
            title: m.memory.title,
            content: m.memory.content,
            projectId: m.memory.projectId,
            sourcePrecedence: m.memory.sourcePrecedence,
            confidence: m.memory.confidence,
            importance: m.memory.importance,
            relevanceScore: m.relevanceScore,
            updatedAt: m.memory.updatedAt,
          })),
        };
        break;
      }

      case "save_memory": {
        const title = typeof args.title === "string" ? args.title.trim() : "";
        const content = typeof args.content === "string" ? args.content.trim() : "";
        if (!title || !content) {
          throw new Error("save_memory requires non-empty title and content.");
        }
        const scope = args.scope === "user" ? "user" : "project";
        const category = (
          typeof args.category === "string" &&
          ["user_profile", "project", "episodic", "procedural"].includes(
            args.category,
          )
            ? args.category
            : scope === "user"
              ? "user_profile"
              : "project"
        ) as ErenMemoryCategory;
        const rawKind = args.memory_kind ?? args.memoryKind;
        const memoryKind =
          typeof rawKind === "string" && rawKind.trim()
            ? rawKind.trim()
            : scope === "user"
              ? "preference"
              : "decision";
        const importance =
          typeof args.importance === "number"
            ? Math.max(1, Math.min(100, Math.round(args.importance)))
            : 82;

        const batch = await extractAndConsolidateMemories({
          userId: session.ownerId,
          projectId: session.projectId,
          bypassAutoToggle: true,
          candidates: [
            {
              scope,
              projectId: scope === "project" ? session.projectId : undefined,
              category,
              memoryKind,
              title,
              content,
              importance,
              confidence: 0.95,
              sourcePrecedence: "explicit_user",
              sourceType: "tool_call",
              sessionId: session.id,
              excerpt: content.slice(0, 260),
              trustLevel: "user",
            },
          ],
        });
        if (batch.rejectedCount > 0 && batch.savedIds.length === 0 && batch.deduplicatedCount === 0) {
          throw new Error(
            "Memory save rejected: content violated secret/safety policy or conflicted with a higher-precedence explicit rule.",
          );
        }
        output = {
          ok: true,
          savedIds: batch.savedIds,
          deduplicatedCount: batch.deduplicatedCount,
          contradictionsResolvedCount: batch.contradictionsResolvedCount,
          supersededIds: batch.supersededIds,
        };
        break;
      }

      case "update_memory": {
        const rawMemoryId = args.memory_id ?? args.memoryId ?? args.id;
        const memoryId =
          typeof rawMemoryId === "string" ? rawMemoryId.trim() : "";
        if (!memoryId) {
          throw new Error("update_memory requires memory_id.");
        }
        const updated = await updateMemoryItem({
          userId: session.ownerId,
          memoryId,
          title: typeof args.title === "string" ? args.title : undefined,
          content: typeof args.content === "string" ? args.content : undefined,
          importance:
            typeof args.importance === "number" ? args.importance : undefined,
          isUserEdit: true,
          reason:
            typeof args.reason === "string" && args.reason.trim()
              ? args.reason.trim()
              : "Updated by Eren tool call",
        });
        output = {
          ok: true,
          memory: {
            id: updated.id,
            title: updated.title,
            content: updated.content,
            category: updated.category,
            memoryKind: updated.memoryKind,
            correctionCount: updated.correctionCount,
            updatedAt: updated.updatedAt,
          },
        };
        break;
      }

      case "delete_memory": {
        const rawMemoryId = args.memory_id ?? args.memoryId ?? args.id;
        const memoryId =
          typeof rawMemoryId === "string" ? rawMemoryId.trim() : "";
        if (!memoryId) {
          throw new Error("delete_memory requires memory_id.");
        }
        const res = await deleteMemoryForUser(session.ownerId, memoryId);
        if (!res.deleted) {
          throw new Error(`Memory '${memoryId}' not found for user.`);
        }
        output = {
          ok: true,
          deleted: true,
          memoryId,
          snapshotsUpdated: res.snapshotsUpdated,
        };
        break;
      }

      case "get_project_context": {
        const [snapshot, memories] = await Promise.all([
          getLatestProjectSnapshot(session.ownerId, session.projectId),
          listMemoriesForUser({
            userId: session.ownerId,
            projectId: session.projectId,
            scope: "project",
            status: "active",
            limit: 15,
          }),
        ]);
        output = {
          ok: true,
          projectId: session.projectId,
          snapshot,
          activeProjectMemories: memories.map((m) => ({
            id: m.id,
            category: m.category,
            memoryKind: m.memoryKind,
            title: m.title,
            content: m.content,
            importance: m.importance,
            confidence: m.confidence,
            updatedAt: m.updatedAt,
          })),
        };
        break;
      }

      case "update_project_context": {
        const asStringArray = (v: unknown): string[] | undefined =>
          Array.isArray(v)
            ? v.map((x) => String(x)).filter((s) => s.trim().length > 0)
            : undefined;
        const projectNameArg = args.project_name ?? args.projectName;
        const archArg = args.architecture_summary ?? args.architectureSummary;
        const phaseArg = args.current_phase ?? args.currentPhase;
        const result = await upsertProjectSnapshot({
          userId: session.ownerId,
          projectId: session.projectId,
          projectName:
            typeof projectNameArg === "string" ? projectNameArg : undefined,
          architectureSummary:
            typeof archArg === "string" ? archArg : undefined,
          currentPhase: typeof phaseArg === "string" ? phaseArg : undefined,
          techStack: asStringArray(args.tech_stack ?? args.techStack),
          completedFeatures: asStringArray(
            args.completed_features ?? args.completedFeatures,
          ),
          pendingFeatures: asStringArray(
            args.pending_features ?? args.pendingFeatures,
          ),
          importantFiles: asStringArray(
            args.important_files ?? args.importantFiles,
          ),
          knownLimitations: asStringArray(
            args.known_limitations ?? args.knownLimitations,
          ),
          recentDecisions: asStringArray(
            args.recent_decisions ?? args.recentDecisions,
          ),
          outstandingBugs: asStringArray(
            args.outstanding_bugs ?? args.outstandingBugs,
          ),
          sourceSessionId: session.id,
          sourceTimestamp: new Date(),
          mergeWithExisting: true,
        });
        output = {
          ok: !result.staleRejected,
          staleRejected: result.staleRejected,
          snapshot: result.snapshot,
        };
        break;
      }

      case "get_memory_preferences": {
        const preferences = await getMemoryPreferences(session.ownerId);
        output = {
          ok: true,
          preferences,
        };
        break;
      }

      case "discover_capabilities": {
        const query = typeof args.query === "string" ? args.query : undefined;
        const channel =
          typeof args.channel === "string" && args.channel.trim()
            ? (args.channel.trim() as
                | "CLOUD_BROWSER"
                | "OFFICIAL_API"
                | "ANDROID_WEB_BRIDGE"
                | "HUMAN_HANDOFF"
                | "MCP")
            : undefined;
        const res = await discoverCapabilitiesForUser({
          userId: session.ownerId,
          query,
          channel,
          includeUnavailable: true,
        });
        output = {
          ok: true,
          totalCount: res.totalCount,
          availableCount: res.availableCount,
          countsByChannel: res.countsByChannel,
          degradedMcpServers: res.degradedMcpServers,
          capabilities: res.capabilities.slice(0, 30).map((c) => ({
            id: c.id,
            name: c.name,
            provider: c.provider,
            channel: c.executionChannel,
            riskTier: c.riskTier,
            availability: c.availability,
            availabilityReason: c.availabilityReason ?? null,
            approvalRequired: c.approvalRequired,
            popupType: c.popupProfile.popupType,
            preflightStatus: c.popupProfile.preflightStatus,
            requiredConfig: c.popupProfile.requiredConfig,
            requiredConnections: c.popupProfile.requiredConnections,
          })),
        };
        break;
      }

      case "execute_mcp_tool": {
        let parsedArgs: Record<string, unknown> = {};
        if (typeof args.arguments_json === "string" && args.arguments_json.trim()) {
          const parsed = JSON.parse(args.arguments_json);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error("execute_mcp_tool arguments_json must decode to a JSON object.");
          }
          parsedArgs = parsed as Record<string, unknown>;
        } else if (
          args.arguments &&
          typeof args.arguments === "object" &&
          !Array.isArray(args.arguments)
        ) {
          parsedArgs = args.arguments as Record<string, unknown>;
        }
        const mcpRes = await executeMcpToolForUser({
          userId: session.ownerId,
          capabilityId:
            typeof args.capability_id === "string" ? args.capability_id : undefined,
          serverId: typeof args.server_id === "string" ? args.server_id : undefined,
          toolName: typeof args.tool_name === "string" ? args.tool_name : undefined,
          arguments: parsedArgs,
          signal,
        });
        output = {
          ok: mcpRes.ok && !mcpRes.isError,
          serverId: mcpRes.serverId,
          serverSlug: mcpRes.serverSlug,
          toolName: mcpRes.toolName,
          capabilityId: mcpRes.capabilityId,
          riskTier: mcpRes.riskTier,
          durationMs: mcpRes.durationMs,
          framedOutput: mcpRes.framedOutput,
          structuredContent: mcpRes.structuredContent,
          auditId: mcpRes.auditId,
          error: mcpRes.error,
        };
        break;
      }

      case "plan_intent_workflow": {
        const prompt = typeof args.prompt === "string" ? args.prompt : "";
        if (!prompt.trim()) {
          throw new Error("plan_intent_workflow requires a non-empty prompt.");
        }
        const urls = Array.isArray(args.urls)
          ? args.urls.map((u) => String(u)).filter(Boolean)
          : undefined;
        const planned = await planIntentToWorkflow({
          userId: session.ownerId,
          prompt,
          urls,
        });
        output = {
          ok: true,
          classification: planned.classification,
          ambiguity: planned.ambiguity,
          policy: planned.policy,
          shouldCreateWorkflow: planned.shouldCreateWorkflow,
          topMatches: planned.matches.map((m) => ({
            id: m.capability.id,
            channel: m.capability.executionChannel,
            availability: m.capability.availability,
            score: m.score,
            rationale: m.rationale,
          })),
          workflowPlan: planned.workflowPlan,
        };
        break;
      }

      case "get_connected_devices": {
        const selection = await resolveAndroidDeviceSelectionForUser(session.ownerId);
        if (selection.hasOnlineDevice) {
          session.activeEnvironment = "ANDROID_DEVICE_HOST";
          session.unifiedEnvironment = "ANDROID_DEVICE_HOST";
        }
        output = {
          ok: true,
          environment: "ANDROID_DEVICE_HOST",
          hasAnyHost: selection.hasAnyHost,
          hasConnectedHost: selection.hasConnectedHost,
          hasOnlineDevice: selection.hasOnlineDevice,
          requiresSelection: selection.requiresSelection,
          selectedDeviceId: selection.selectedDevice?.id ?? null,
          hosts: selection.hosts.map((h) => ({
            id: h.id,
            hostName: h.hostName,
            platform: h.platform,
            status: h.status,
            adbVersion: h.adbVersion ?? null,
            lastHeartbeatAt: h.lastHeartbeatAt,
          })),
          devices: selection.devices.map((d) => ({
            id: d.id,
            hostId: d.hostId,
            serial: d.serial,
            transport: d.transport,
            model: d.model,
            manufacturer: d.manufacturer ?? null,
            androidVersion: d.androidVersion ?? null,
            connectionState: d.connectionState,
            activeBackend: d.activeBackend,
            screenWidth: d.screenWidth,
            screenHeight: d.screenHeight,
            foregroundPackage: d.foregroundPackage ?? null,
            foregroundActivity: d.foregroundActivity ?? null,
            selectedForUser: d.selectedForUser,
          })),
          guidance: !selection.hasAnyHost
            ? "No Android Device Host is paired. Ask the user to pair one in Live Cockpit -> Android Device."
            : !selection.hasConnectedHost
              ? "Paired Android host is disconnected. Ask the user to run `eren-android-host connect`."
              : !selection.hasOnlineDevice
                ? selection.requiresSelection
                  ? "Multiple online Android devices detected. Ask the user which device to operate."
                  : "Connected host reports no online Android devices. Check USB debugging or start an emulator."
                : `Ready on ${selection.selectedDevice!.model} (${selection.selectedDevice!.serial}).`,
        };
        break;
      }

      case "get_device_status": {
        const preferredId =
          typeof args.device_id === "string" && args.device_id.trim()
            ? args.device_id.trim()
            : undefined;
        const selection = await resolveAndroidDeviceSelectionForUser(
          session.ownerId,
          preferredId,
        );
        if (!selection.hasOnlineDevice || !selection.selectedDevice) {
          output = {
            ok: false,
            errorCode: selection.requiresSelection
              ? "MULTIPLE_ANDROID_DEVICES"
              : "NO_ANDROID_DEVICE_CONNECTED",
            requiresSelection: selection.requiresSelection,
            devices: selection.onlineDevices.map((d) => ({
              id: d.id,
              model: d.model,
              serial: d.serial,
              transport: d.transport,
            })),
            error: selection.requiresSelection
              ? "Multiple Android devices are connected; ask the user to select a device_id."
              : "No paired Android device is currently online via ANDROID_DEVICE_HOST.",
          };
          break;
        }
        const diagnostics =
          args.run_diagnostics === true
            ? await diagnoseAndroidDeviceForUser({
                userId: session.ownerId,
                deviceId: selection.selectedDevice.id,
              }).catch(() => null)
            : null;
        session.activeEnvironment = "ANDROID_DEVICE_HOST";
        session.unifiedEnvironment = "ANDROID_DEVICE_HOST";
        output = {
          ok: true,
          device: selection.selectedDevice,
          diagnostics,
        };
        break;
      }

      case "get_device_screenshot":
      case "inspect_screen": {
        const preferredId =
          typeof args.device_id === "string" && args.device_id.trim()
            ? args.device_id.trim()
            : undefined;
        const selection = await resolveAndroidDeviceSelectionForUser(
          session.ownerId,
          preferredId,
        );
        if (!selection.hasOnlineDevice || !selection.selectedDevice) {
          output = {
            ok: false,
            errorCode: selection.requiresSelection
              ? "MULTIPLE_ANDROID_DEVICES"
              : "NO_ANDROID_DEVICE_CONNECTED",
            requiresSelection: selection.requiresSelection,
            devices: selection.onlineDevices.map((d) => ({
              id: d.id,
              model: d.model,
              serial: d.serial,
            })),
            error: selection.requiresSelection
              ? "Multiple Android devices are connected; ask the user which device to inspect."
              : "No paired Android device is currently online via ANDROID_DEVICE_HOST.",
          };
          break;
        }
        const obs = await observeAndroidDeviceForUser({
          userId: session.ownerId,
          deviceId: selection.selectedDevice.id,
          taskId:
            typeof args.task_id === "string" && args.task_id.trim()
              ? args.task_id.trim()
              : null,
        });
        session.activeEnvironment = "ANDROID_DEVICE_HOST";
        session.unifiedEnvironment = "ANDROID_DEVICE_HOST";
        if (obs.screenshotBase64) {
          mediaAttachments.push({
            mimeType: obs.screenshotMimeType || "image/png",
            data: obs.screenshotBase64,
            label: `android-screen-${obs.deviceId}`,
          });
        }
        const summary = summarizeAndroidObservationForTool(obs);
        const filterText =
          typeof args.filter_text === "string" ? args.filter_text.trim().toLowerCase() : "";
        const filteredElements = filterText
          ? summary.elements.filter(
              (el) =>
                el.text.toLowerCase().includes(filterText) ||
                el.contentDesc.toLowerCase().includes(filterText) ||
                el.resourceId.toLowerCase().includes(filterText),
            )
          : summary.elements;
        output = {
          ok: true,
          device: {
            id: selection.selectedDevice.id,
            model: selection.selectedDevice.model,
            serial: selection.selectedDevice.serial,
          },
          observation: {
            ...summary,
            elements: filteredElements,
          },
        };
        break;
      }

      case "wait_for_screen": {
        const preferredId =
          typeof args.device_id === "string" && args.device_id.trim()
            ? args.device_id.trim()
            : undefined;
        const selection = await resolveAndroidDeviceSelectionForUser(
          session.ownerId,
          preferredId,
        );
        if (!selection.hasOnlineDevice || !selection.selectedDevice) {
          output = {
            ok: false,
            errorCode: selection.requiresSelection
              ? "MULTIPLE_ANDROID_DEVICES"
              : "NO_ANDROID_DEVICE_CONNECTED",
            error: selection.requiresSelection
              ? "Multiple Android devices are connected; specify device_id."
              : "No paired Android device is currently online via ANDROID_DEVICE_HOST.",
          };
          break;
        }
        const waited = await waitForAndroidScreen({
          userId: session.ownerId,
          deviceId: selection.selectedDevice.id,
          taskId:
            typeof args.task_id === "string" && args.task_id.trim()
              ? args.task_id.trim()
              : null,
          timeoutMs: typeof args.timeout_ms === "number" ? args.timeout_ms : undefined,
          expectedPackage:
            typeof args.expected_package === "string"
              ? args.expected_package.trim()
              : undefined,
          expectedText:
            typeof args.expected_text === "string" ? args.expected_text.trim() : undefined,
          requireChangeFromObservationId:
            args.require_change === true && typeof args.after_observation_id === "string"
              ? args.after_observation_id.trim()
              : undefined,
        });
        session.activeEnvironment = "ANDROID_DEVICE_HOST";
        session.unifiedEnvironment = "ANDROID_DEVICE_HOST";
        if (waited.observation.screenshotBase64) {
          mediaAttachments.push({
            mimeType: waited.observation.screenshotMimeType || "image/png",
            data: waited.observation.screenshotBase64,
            label: `android-wait-${waited.observation.deviceId}`,
          });
        }
        output = {
          ok: waited.matched,
          matched: waited.matched,
          reason: waited.reason,
          attempts: waited.attempts,
          loginWall: waited.loginWall,
          observation: summarizeAndroidObservationForTool(waited.observation),
        };
        break;
      }

      case "verify_android_action": {
        const preferredId =
          typeof args.device_id === "string" && args.device_id.trim()
            ? args.device_id.trim()
            : undefined;
        const selection = await resolveAndroidDeviceSelectionForUser(
          session.ownerId,
          preferredId,
        );
        if (!selection.hasOnlineDevice || !selection.selectedDevice) {
          output = {
            ok: false,
            verificationStatus: "NOT_VERIFIED",
            errorCode: selection.requiresSelection
              ? "MULTIPLE_ANDROID_DEVICES"
              : "NO_ANDROID_DEVICE_CONNECTED",
            error: selection.requiresSelection
              ? "Multiple Android devices are connected; specify device_id."
              : "No paired Android device is currently online via ANDROID_DEVICE_HOST.",
          };
          break;
        }
        const verified = await verifyAndroidScreenAction({
          userId: session.ownerId,
          deviceId: selection.selectedDevice.id,
          beforeObservationId:
            typeof args.before_observation_id === "string"
              ? args.before_observation_id.trim()
              : undefined,
          expectedPackage:
            typeof args.expected_package === "string"
              ? args.expected_package.trim()
              : undefined,
          expectedText:
            typeof args.expected_text === "string" ? args.expected_text.trim() : undefined,
          expectedChange:
            typeof args.expected_change === "boolean" ? args.expected_change : undefined,
        });
        session.activeEnvironment = "ANDROID_DEVICE_HOST";
        session.unifiedEnvironment = "ANDROID_DEVICE_HOST";
        if (verified.afterObservation.screenshotBase64) {
          mediaAttachments.push({
            mimeType: verified.afterObservation.screenshotMimeType || "image/png",
            data: verified.afterObservation.screenshotBase64,
            label: `android-verify-${selection.selectedDevice.id}`,
          });
        }
        output = {
          ok: verified.verified,
          verified: verified.verified,
          verificationStatus: verified.verificationStatus,
          summary: verified.summary,
          uiDiff: verified.uiDiff,
          loginWall: verified.loginWall,
          observation: summarizeAndroidObservationForTool(verified.afterObservation),
        };
        break;
      }

      case "open_app":
      case "tap":
      case "long_press":
      case "swipe":
      case "scroll":
      case "type_text":
      case "press_back":
      case "press_home":
      case "press_enter":
      case "execute_android_action": {
        const preferredId =
          typeof args.device_id === "string" && args.device_id.trim()
            ? args.device_id.trim()
            : undefined;
        const selection = await resolveAndroidDeviceSelectionForUser(
          session.ownerId,
          preferredId,
        );
        if (!selection.hasOnlineDevice || !selection.selectedDevice) {
          output = {
            ok: false,
            verificationStatus: "NOT_VERIFIED",
            errorCode: selection.requiresSelection
              ? "MULTIPLE_ANDROID_DEVICES"
              : "NO_ANDROID_DEVICE_CONNECTED",
            requiresSelection: selection.requiresSelection,
            devices: selection.onlineDevices.map((d) => ({
              id: d.id,
              model: d.model,
              serial: d.serial,
              transport: d.transport,
            })),
            error: selection.requiresSelection
              ? "Multiple Android devices are connected; ask the user to choose one before executing Android actions."
              : "No paired Android device is currently online via ANDROID_DEVICE_HOST. Ask the user to pair and connect one in Live Cockpit -> Android Device.",
          };
          break;
        }

        const device = selection.selectedDevice;
        let mappedAction: AndroidActionName;
        let resolvedPackageName: string | undefined;
        if (toolName === "open_app") {
          mappedAction = "app_launch";
          const rawApp = typeof args.app === "string" ? args.app : "";
          const pkgRes = resolveAndroidPackageName(rawApp);
          resolvedPackageName = pkgRes.packageName ?? rawApp.trim();
        } else if (toolName === "tap") {
          mappedAction = "click";
        } else if (toolName === "long_press") {
          mappedAction = "long_press";
        } else if (toolName === "swipe") {
          mappedAction = "swipe";
        } else if (toolName === "scroll") {
          mappedAction = "scroll";
        } else if (toolName === "type_text") {
          mappedAction = "type_text";
        } else if (toolName === "press_back") {
          mappedAction = "back";
        } else if (toolName === "press_home") {
          mappedAction = "home";
        } else if (toolName === "press_enter") {
          mappedAction = "keyboard_action";
        } else {
          mappedAction = (
            typeof args.action === "string" ? args.action.trim() : ""
          ) as AndroidActionName;
        }

        if (!mappedAction) {
          throw new Error("execute_android_action requires a valid action.");
        }

        const startX =
          typeof args.start_x === "number"
            ? args.start_x
            : typeof args.x === "number"
              ? args.x
              : undefined;
        const startY =
          typeof args.start_y === "number"
            ? args.start_y
            : typeof args.y === "number"
              ? args.y
              : undefined;
        const endX = typeof args.end_x === "number" ? args.end_x : undefined;
        const endY = typeof args.end_y === "number" ? args.end_y : undefined;

        const rawPkg =
          resolvedPackageName ??
          (typeof args.package_name === "string" && args.package_name.trim()
            ? resolveAndroidPackageName(args.package_name).packageName ??
              args.package_name.trim()
            : undefined);

        const result = await executeAndroidDeviceAction({
          userId: session.ownerId,
          deviceId: device.id,
          request: {
            action: mappedAction,
            observationId:
              typeof args.observation_id === "string" && args.observation_id.trim()
                ? args.observation_id.trim()
                : undefined,
            taskId:
              typeof args.task_id === "string" && args.task_id.trim()
                ? args.task_id.trim()
                : undefined,
            elementIndex:
              typeof args.element_index === "number" ? args.element_index : undefined,
            normalizedCoordinates:
              startX !== undefined && startY !== undefined ? [startX, startY] : undefined,
            normalizedEndCoordinates:
              endX !== undefined && endY !== undefined ? [endX, endY] : undefined,
            direction:
              args.direction === "up" ||
              args.direction === "down" ||
              args.direction === "left" ||
              args.direction === "right"
                ? args.direction
                : undefined,
            durationMs:
              typeof args.duration_ms === "number" ? args.duration_ms : undefined,
            text: typeof args.text === "string" ? args.text : undefined,
            append: typeof args.append === "boolean" ? args.append : undefined,
            key:
              toolName === "press_enter"
                ? "ENTER"
                : typeof args.key === "string" && args.key.trim()
                  ? args.key.trim()
                  : undefined,
            packageName: rawPkg,
            activityName:
              typeof args.activity_name === "string" && args.activity_name.trim()
                ? args.activity_name.trim()
                : undefined,
            sensitiveCategory:
              typeof args.sensitive_category === "string" && args.sensitive_category.trim()
                ? (args.sensitive_category.trim() as never)
                : undefined,
            approvalId:
              typeof args.approval_id === "string" && args.approval_id.trim()
                ? args.approval_id.trim()
                : undefined,
          },
        });

        let finalResult = result;
        if (
          toolName === "type_text" &&
          args.submit_enter === true &&
          result.ok &&
          result.afterObservation
        ) {
          finalResult = await executeAndroidDeviceAction({
            userId: session.ownerId,
            deviceId: device.id,
            request: {
              action: "keyboard_action",
              key: "ENTER",
              observationId: result.afterObservation.observationId,
              taskId:
                typeof args.task_id === "string" && args.task_id.trim()
                  ? args.task_id.trim()
                  : undefined,
              approvalId:
                typeof args.approval_id === "string" && args.approval_id.trim()
                  ? args.approval_id.trim()
                  : undefined,
            },
          });
        }

        session.activeEnvironment = "ANDROID_DEVICE_HOST";
        session.unifiedEnvironment = "ANDROID_DEVICE_HOST";

        if (finalResult.afterObservation?.screenshotBase64) {
          mediaAttachments.push({
            mimeType: finalResult.afterObservation.screenshotMimeType || "image/png",
            data: finalResult.afterObservation.screenshotBase64,
            label: `android-after-${toolName}`,
          });
        }

        if (finalResult.requiresApproval) {
          onEvent?.(
            "android_approval_required",
            finalResult.error || `Approval required before Android action '${finalResult.action}'`,
            {
              deviceId: device.id,
              approvalId: finalResult.approvalId,
              paramsHash: finalResult.paramsHash,
              action: finalResult.action,
              matchedElement: finalResult.matchedElement,
            },
          );
        } else {
          onEvent?.(
            "android_action",
            `Android ${toolName} (${finalResult.action}) -> ${finalResult.ok ? finalResult.verificationStatus : finalResult.errorCode || "FAILED"}`,
            {
              deviceId: device.id,
              action: finalResult.action,
              ok: finalResult.ok,
              verificationStatus: finalResult.verificationStatus,
              resolvedNormalizedPoint: finalResult.resolvedNormalizedPoint,
              endNormalizedPoint: finalResult.endNormalizedPoint,
              matchedElement: finalResult.matchedElement,
              foregroundPackage:
                finalResult.afterObservation?.foregroundPackage ?? device.foregroundPackage,
            },
          );
        }

        const afterObsSummary = finalResult.afterObservation
          ? summarizeAndroidObservationForTool(finalResult.afterObservation)
          : null;

        output = {
          ok: finalResult.ok,
          device: {
            id: device.id,
            model: device.model,
            serial: device.serial,
          },
          action: finalResult.action,
          verificationStatus: finalResult.verificationStatus,
          resolvedPixelPoint: finalResult.resolvedPixelPoint,
          resolvedNormalizedPoint: finalResult.resolvedNormalizedPoint,
          endNormalizedPoint: finalResult.endNormalizedPoint,
          matchedElement: finalResult.matchedElement,
          uiDiff: finalResult.uiDiff,
          beforeObservationId: finalResult.beforeObservationId,
          afterObservation: afterObsSummary,
          loginWall: afterObsSummary
            ? {
                requiresLoginOrAuth: afterObsSummary.requiresLoginOrAuth,
                signals: afterObsSummary.loginSignals,
              }
            : undefined,
          requiresApproval: finalResult.requiresApproval,
          approvalId: finalResult.approvalId,
          paramsHash: finalResult.paramsHash,
          policyCode: finalResult.policyCode,
          errorCode: finalResult.errorCode,
          error: finalResult.error,
          durationMs: finalResult.durationMs,
        };
        break;
      }

      default:
        throw new Error(
          `Unknown or disallowed tool '${toolName}'.`,
        );
    }

    const auditTarget =
      toolName === "set_env"
        ? String(args.key ?? (args.dotenv ? "dotenv" : "list"))
        : toolName === "db_execute"
          ? args.reset === true
            ? "reset"
            : "sql"
          : toolName === "summon_titan"
            ? `${String(args.titan_name ?? "titan")}:${String(args.execution_mode ?? "")}`
            : String(
                args.path ??
                  args.from_path ??
                  args.check ??
                  args.action ??
                  args.url ??
                  args.query ??
                  args.section ??
                  "",
              );

    const contract = classifyToolOutcomeContract(toolName, output);
    const enrichedOutput: Record<string, unknown> = {
      ...output,
      ok: contract.ok,
      executionId,
      executionState: contract.executionState,
      ...(contract.errorCategory ? { errorCategory: contract.errorCategory } : {}),
    };
    if (
      !contract.ok &&
      typeof enrichedOutput.error !== "string" &&
      typeof contract.reason === "string" &&
      contract.reason.trim()
    ) {
      enrichedOutput.error = contract.reason;
    }

    await recordGovernanceAudit({
      userId: session.ownerId,
      workspaceId: session.workspaceId,
      action: `eren_tool:${toolName}`,
      resourceType: "eren_session",
      resourceId: session.id,
      status: contract.ok ? "completed" : contract.executionState === "BLOCKED" ? "denied" : "failed",
      metadata: {
        tool: toolName,
        executionId,
        executionState: contract.executionState,
        path: auditTarget.slice(0, 200),
        ok: contract.ok,
      },
    });

    const safeOutput = redactSecretsInObject(enrichedOutput);
    recordToolExecutionTrace(session, {
      executionId,
      toolCallId: input.toolCallId,
      toolName,
      idempotencyKey,
      executionState: contract.executionState,
      ok: contract.ok,
      invoked: true,
      validated: contract.errorCategory !== "validation_failure",
      authenticated:
        contract.errorCategory !== "authentication_failure" &&
        contract.errorCategory !== "not_configured",
      completed:
        contract.executionState === "SUCCESS" || contract.executionState === "FAILED",
      resultValidated: contract.ok === true,
      deliveredToCaller: false,
      attemptCount:
        typeof safeOutput.attemptCount === "number" && Number.isFinite(safeOutput.attemptCount)
          ? safeOutput.attemptCount
          : 1,
      ...(contract.errorCategory ? { errorCategory: contract.errorCategory } : {}),
      ...(contract.reason ? { error: contract.reason } : {}),
      durationMs: Date.now() - startedAtMs,
      startedAt: startedAtIso,
      completedAt: new Date().toISOString(),
    });

    return {
      ok: contract.ok,
      executionId,
      executionState: contract.executionState,
      ...(contract.errorCategory ? { errorCategory: contract.errorCategory } : {}),
      result: safeOutput,
      ...(mediaAttachments.length > 0 ? { media: mediaAttachments } : {}),
    };
  } catch (error) {
    const errClass = classifyToolError(error, toolName);
    if (error instanceof DOMException && error.name === "AbortError") {
      recordToolExecutionTrace(session, {
        executionId,
        toolCallId: input.toolCallId,
        toolName,
        idempotencyKey,
        executionState: "CANCELLED",
        ok: false,
        invoked: true,
        validated: true,
        authenticated: true,
        completed: false,
        resultValidated: false,
        deliveredToCaller: false,
        attemptCount: 1,
        errorCategory: "cancelled",
        error: errClass.message,
        durationMs: Date.now() - startedAtMs,
        startedAt: startedAtIso,
        completedAt: new Date().toISOString(),
      });
      throw error;
    }
    const message = redactSecrets(
      redactIndependentAgentText(
        error instanceof Error ? error.message : String(error),
      ),
    );
    const isDenied =
      errClass.executionState === "BLOCKED" ||
      /Protected path|Unsafe workspace path|escaped its boundary|Wall 3|Disallowed check|Invalid check|Unknown or disallowed tool/i.test(
        message,
      );
    await recordGovernanceAudit({
      userId: session.ownerId,
      workspaceId: session.workspaceId,
      action: `eren_tool:${toolName}`,
      resourceType: "eren_session",
      resourceId: session.id,
      status: isDenied ? "denied" : "failed",
      metadata: {
        tool: toolName,
        executionId,
        executionState: errClass.executionState,
        errorCategory: errClass.errorCategory,
        path: String(safeArgsObject.path ?? safeArgsObject.from_path ?? safeArgsObject.check ?? ""),
        error: message.slice(0, 300),
      },
    });
    recordToolExecutionTrace(session, {
      executionId,
      toolCallId: input.toolCallId,
      toolName,
      idempotencyKey,
      executionState: errClass.executionState,
      ok: false,
      invoked: true,
      validated: true,
      authenticated: errClass.errorCategory !== "authentication_failure",
      completed: false,
      resultValidated: false,
      deliveredToCaller: false,
      attemptCount: 1,
      errorCategory: errClass.errorCategory,
      error: message,
      durationMs: Date.now() - startedAtMs,
      startedAt: startedAtIso,
      completedAt: new Date().toISOString(),
    });
    return {
      ok: false,
      executionId,
      executionState: errClass.executionState,
      errorCategory: errClass.errorCategory,
      result: {
        ok: false,
        executionId,
        executionState: errClass.executionState,
        errorCategory: errClass.errorCategory,
        error: message,
      },
    };
  }
}
