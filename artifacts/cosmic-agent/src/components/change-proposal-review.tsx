import { useState } from "react";
import { AnimatedIcon, AppIcon } from "../icons";
import {
  commitChangeProposal,
  executeChangeProposal,
  getChangeProposalCommitReview,
  getChangeProposalPushReview,
  postAiChangeProposalApprove,
  pushChangeProposal,
  undoChangeProposal,
  type ChangeExecutionResult,
  type ChangeProposal,
  type CommitResult,
  type CommitReview,
  type PushResult,
  type PushReview,
} from "@workspace/api-client-react";
import { ApprovalCard, type ApprovalState, type DiffFile } from "./agent-ui-foundation";
type ValidationResult = {
  status: "pass" | "fail" | "not-verified";
  checks: Array<{ name: string; status: "pass" | "fail" | "not-verified"; details: string }>;
  summary: string;
  toolCallIds: string[];
};
type RufloWorkflowResult = {
  status: "completed" | "waiting_approval" | "failed";
  phase: "completed" | "waiting_approval" | "failed";
  recoveryAttempts: number;
  maxRecoveryAttempts: number;
  approvalRequired: boolean;
  approvalRisk?: string;
  proposal?: ChangeProposal;
  // Ruflo's public workflow response intentionally includes only the
  // validation status and summary. It does not include individual checks.
  validation?: {
    status: "pass" | "fail" | "not-verified";
    summary: string;
    checks?: unknown;
    toolCallIds?: unknown;
  };
  message: string;
};
type RufloExecutionResult = ChangeExecutionResult & { workflow: RufloWorkflowResult };
type RufloGitEndpoints = {
  commitReview: string;
  commit: string;
  pushReview: string;
  push: string;
};
type RufloGitPermission = {
  canPush: boolean;
  permission: "admin" | "push" | "pull" | "none";
  headSha: string;
};
type RufloGitCommitReview = CommitReview & {
  permission?: RufloGitPermission;
};
type RufloGitPushReview = PushReview & {
  permission?: {
    canPush: boolean;
    permission: "admin" | "push" | "pull" | "none";
    headSha: string;
  };
};
type RufloGitPushResult = PushResult & { verified: true; remoteHeadSha: string };

type RecordValue = Record<string, unknown>;

const isRecord = (value: unknown): value is RecordValue => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const asRecord = (value: unknown): RecordValue => isRecord(value) ? value : {};
const asString = (value: unknown, fallback = "") => typeof value === "string" ? value : fallback;
const asNumber = (value: unknown, fallback = 0) => typeof value === "number" && Number.isFinite(value) ? value : fallback;
const asStrings = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
const oneOf = <T extends string>(value: unknown, values: readonly T[], fallback: T): T =>
  typeof value === "string" && values.includes(value as T) ? value as T : fallback;
const asRecords = (value: unknown) => Array.isArray(value) ? value.filter(isRecord) : [];

const proposalOperations = ["create", "edit", "delete", "rename", "directory_create"] as const;
const validationStatuses = ["pass", "fail", "not-verified"] as const;

export function normalizeProposal(input: ChangeProposal): ChangeProposal {
  const source = asRecord(input);
  const files = asRecords(source.files).map((file, index) => ({
    path: asString(file.path, `changed-file-${index + 1}`),
    operation: oneOf(file.operation, proposalOperations, "edit"),
    ...(typeof file.fromPath === "string" ? { fromPath: file.fromPath } : {}),
    language: asString(file.language, "text"),
    originalCode: asString(file.originalCode),
    proposedCode: asString(file.proposedCode),
    diff: asString(file.diff, "No diff was returned for this file."),
    explanation: asString(file.explanation, "No file explanation was returned."),
    addedLines: asNumber(file.addedLines),
    removedLines: asNumber(file.removedLines),
  }));

  return {
    status: "proposal",
    summary: asString(source.summary, "Proposed code change"),
    explanation: asString(source.explanation, "Review the bounded file changes before approval."),
    risk: oneOf(source.risk, ["LOW", "MEDIUM", "HIGH"] as const, "MEDIUM"),
    files,
    affectedFiles: asStrings(source.affectedFiles),
    addedLines: asNumber(source.addedLines),
    removedLines: asNumber(source.removedLines),
    proposalId: asString(source.proposalId),
    plan: asStrings(source.plan),
    validationPlan: asStrings(source.validationPlan),
  };
}

export function normalizeValidation(input: unknown): ValidationResult {
  const source = asRecord(input);
  const checks = asRecords(source.checks).map((check, index) => ({
    name: asString(check.name, `Check ${index + 1}`),
    status: oneOf(check.status, validationStatuses, "not-verified"),
    details: asString(check.details, "Validation details unavailable."),
  }));

  return {
    status: oneOf(source.status, validationStatuses, "not-verified"),
    checks,
    summary: asString(source.summary, "Validation details unavailable."),
    toolCallIds: asStrings(source.toolCallIds),
  };
}

function isRufloExecutionResult(value: ChangeExecutionResult | RufloExecutionResult): value is RufloExecutionResult {
  return Boolean(value && typeof value === "object" && "workflow" in value && value.workflow && typeof value.workflow === "object");
}

function getApiErrorCode(cause: unknown): string {
  if (!cause || typeof cause !== "object") return "";
  const data = (cause as { data?: unknown }).data;
  if (data && typeof data === "object" && typeof (data as { error?: unknown }).error === "string") {
    return (data as { error: string }).error;
  }
  return cause instanceof Error ? cause.message : "";
}

async function requestJson<T>(url: string, body: unknown): Promise<T> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => null) as { error?: string } | T | null;
  if (!response.ok) {
    throw new Error(data && typeof data === "object" && "error" in data && typeof data.error === "string" ? data.error : "The protected GitHub operation stopped safely.");
  }
  return data as T;
}

export function ChangeProposalReview({
  proposal,
  onCancel,
  onRegenerate,
  onApplied,
  onValidationFailed,
  executeEndpoint,
  onWorkflowStart,
  onWorkflowResult,
  onCommitted,
  onPushed,
  gitEndpoints,
  codeApprovalLabel = "Approve & Apply",
}: {
  proposal: ChangeProposal;
  onCancel: () => void;
  onRegenerate: () => void;
  onApplied?: (result: ChangeExecutionResult) => void;
  onValidationFailed?: (result: ChangeExecutionResult) => void;
  executeEndpoint?: string;
  onWorkflowStart?: () => void;
  onWorkflowResult?: (result: RufloExecutionResult) => void;
  onCommitted?: (result: CommitResult) => void;
  onPushed?: (result: PushResult) => void;
  gitEndpoints?: RufloGitEndpoints;
  codeApprovalLabel?: string;
}) {
  const safeProposal = normalizeProposal(proposal);
  const [execution, setExecution] = useState<ChangeExecutionResult | RufloExecutionResult | null>(null);
  const [commitReview, setCommitReview] = useState<CommitReview | null>(null);
  const [commit, setCommit] = useState<CommitResult | null>(null);
  const [pushReview, setPushReview] = useState<PushReview | null>(null);
  const [commitMessage, setCommitMessage] = useState(`Update ${safeProposal.summary}`.slice(0, 200));
  const [phase, setPhase] = useState<"idle" | "commit_review" | "commit_processing" | "provider_not_configured" | "push_review" | "push_processing" | "no_push" | "success" | "conflict">("idle");
  const [busy, setBusy] = useState(false);
  const [applyApprovalId, setApplyApprovalId] = useState("");
  const [error, setError] = useState("");
  const [gitReviewError, setGitReviewError] = useState("");
  const rufloExecution = execution && isRufloExecutionResult(execution) ? execution : null;
  const executionFiles = execution ? asStrings(execution.files) : [];
  const executionValidation = execution && isRecord(execution) ? execution.validation : undefined;
  const commitReviewFiles = commitReview ? asStrings(commitReview.files) : [];
  const diffFiles: DiffFile[] = safeProposal.files.map((file) => ({
    path: file.path,
    language: file.language,
    operation: file.operation === "directory_create" ? "create" : file.operation,
    originalCode: file.originalCode,
    proposedCode: file.proposedCode,
    diff: file.diff,
    addedLines: file.addedLines,
    removedLines: file.removedLines,
    explanation: file.explanation,
  }));
  const approvalState: ApprovalState = !execution
    ? "pending"
    : rufloExecution
      ? rufloExecution.workflow.phase === "completed" ? "approved" : "rejected"
      : execution.status === "applied" ? "approved" : "rejected";
  const approve = async () => {
    setBusy(true); setError("");
    try {
      const approval = await postAiChangeProposalApprove({ proposalId: proposal.proposalId });
      if (!approval.approvalId) throw new Error("The server did not return an approval authorization.");
      setApplyApprovalId(approval.approvalId);
      if (executeEndpoint) onWorkflowStart?.();
      const result = executeEndpoint
        ? await (async () => {
            const response = await fetch(executeEndpoint, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ proposalId: proposal.proposalId, approvalId: approval.approvalId }),
            });
            const data = await response.json() as RufloExecutionResult & { error?: string };
            if (!response.ok) throw new Error(data.error || "Ruflo execution stopped safely.");
            return data;
          })()
        : await executeChangeProposal({ proposalId: proposal.proposalId, approvalId: approval.approvalId });
      setExecution(result);
      if (isRufloExecutionResult(result)) {
        if (result.workflow.phase === "completed" && gitEndpoints) {
          try {
            const review = await requestJson<RufloGitCommitReview>(gitEndpoints.commitReview, { proposalId: proposal.proposalId });
            setCommitReview(review);
            setGitReviewError("");
            setPhase("commit_review");
          } catch (cause) {
            setGitReviewError(cause instanceof Error ? cause.message : "GitHub commit review stopped safely.");
            setPhase("provider_not_configured");
          }
        }
        onWorkflowResult?.(result);
        return;
      }
      if (result.status === "applied") {
        onApplied?.(result);
        try {
          const review = await getChangeProposalCommitReview({ proposalId: proposal.proposalId });
          setCommitReview(review);
          setPhase("commit_review");
        } catch {
          // Local workspaces do not enter the optional GitHub commit flow.
        }
      } else if (result.status === "validation_failed") {
        onValidationFailed?.(result);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Execution failed. No changes were applied.");
    } finally { setBusy(false); }
  };
  const commitChanges = async () => {
    setBusy(true); setError(""); setPhase("commit_processing");
    try {
      const approvalResponse = await fetch("/api/ai/change-proposal/approve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ proposalId: proposal.proposalId, action: "commit" }),
      });
      const approval = await approvalResponse.json() as { approvalId?: string; error?: string };
      if (!approvalResponse.ok || !approval.approvalId) throw new Error(approval.error || "Commit approval could not be recorded.");
      const result = gitEndpoints
        ? await requestJson<CommitResult>(gitEndpoints.commit, { proposalId: proposal.proposalId, approvalId: approval.approvalId, applyApprovalId, message: commitMessage })
        : await commitChangeProposal({ proposalId: proposal.proposalId, approvalId: approval.approvalId, applyApprovalId, message: commitMessage } as Parameters<typeof commitChangeProposal>[0]);
      setCommit(result);
      onCommitted?.(result);
      setPushReview(gitEndpoints
        ? await requestJson<RufloGitPushReview>(gitEndpoints.pushReview, { proposalId: proposal.proposalId })
        : await getChangeProposalPushReview({ proposalId: proposal.proposalId }));
      setPhase("push_review");
    } catch (cause) {
      const message = getApiErrorCode(cause) || "Commit was cancelled safely.";
      setError(message);
      setPhase(message === "GITHUB_PROVIDER_NOT_CONFIGURED" ? "provider_not_configured" : "conflict");
    } finally { setBusy(false); }
  };
  const pushChanges = async () => {
    setBusy(true); setError(""); setPhase("push_processing");
    try {
      const approvalResponse = await fetch("/api/ai/change-proposal/approve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ proposalId: proposal.proposalId, action: "push" }),
      });
      const approval = await approvalResponse.json() as { approvalId?: string; error?: string };
      if (!approvalResponse.ok || !approval.approvalId) throw new Error(approval.error || "Push approval could not be recorded.");
      const result = gitEndpoints
        ? await requestJson<RufloGitPushResult>(gitEndpoints.push, { proposalId: proposal.proposalId, approvalId: approval.approvalId })
        : await pushChangeProposal({ proposalId: proposal.proposalId, approvalId: approval.approvalId } as Parameters<typeof pushChangeProposal>[0]);
      setPhase("success");
      setPushReview((current) => current ? { ...current, commitSha: result.commitSha, shortSha: result.shortSha } : current);
      onPushed?.(result);
    } catch (cause) {
      setError(getApiErrorCode(cause) || "Push was cancelled safely.");
      setPhase("conflict");
    } finally { setBusy(false); }
  };
  const undo = async () => {
    setBusy(true); setError("");
    try { await undoChangeProposal({ proposalId: proposal.proposalId }); setExecution(null); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Undo failed. The file was not changed."); }
    finally { setBusy(false); }
  };

  return <section className="proposal-review" aria-label="Proposed code change" data-testid="change-proposal-review">
     <ApprovalCard
       title={safeProposal.summary}
       description={safeProposal.explanation}
       risk={safeProposal.risk}
       state={approvalState}
       files={diffFiles}
       onApprove={() => void approve()}
       onReject={onCancel}
       approveLabel={busy ? "Applying…" : codeApprovalLabel}
       rejectLabel={execution?.status === "applied" ? "Continue chat" : "Reject"}
       approveBusy={busy && !execution}
     />
    {busy && <p className="execution-progress" role="status">{executeEndpoint ? "Approval verified. Ruflo is reviewing and validating the approved change." : "Approval verified. The patch is being applied and checked."}</p>}
    {rufloExecution?.workflow.phase === "waiting_approval" && <p className="execution-progress" role="status">{rufloExecution.workflow.message}</p>}
     {rufloExecution?.workflow.phase === "completed" && <div className="execution-success" role="status"><strong>Completed</strong><span>{rufloExecution.workflow.message}</span>{rufloExecution.workflow.validation && <ValidationSummary validation={rufloExecution.workflow.validation} />}</div>}
     {rufloExecution?.workflow.phase === "failed" && <div className="execution-failure" role="alert"><strong>Failed</strong><span>{rufloExecution.workflow.message}</span>{rufloExecution.workflow.validation && <ValidationSummary validation={rufloExecution.workflow.validation} />}</div>}
     {execution?.status === "applied" && !rufloExecution && <div className="execution-success" role="status"><strong>Changes Applied Successfully</strong><span>{execution.message}</span><small>{executionFiles.length} files modified · +{execution.addedLines} / −{execution.removedLines} lines · Typecheck: {execution.typecheck} · Build: {execution.build}</small>{executionValidation && <ValidationSummary validation={executionValidation} />}</div>}
     {execution?.status === "validation_failed" && <div className="execution-failure" role="alert"><strong>Validation failed safely</strong><span>{execution.message}</span><small>Affected files: {executionFiles.join(", ") || "No affected files were returned."}</small>{executionValidation && <ValidationSummary validation={executionValidation} />}</div>}
    {gitReviewError && <section className="github-review" aria-label="GitHub operation status">
      <div className="github-review-heading"><div><div className="proposal-kicker"><AppIcon name="chrome.shield" size={13} /> GitHub operation</div><h4>Stopped safely</h4><p>No commit or push was reported as successful.</p></div><span className="github-state">Authorization required</span></div>
      <div className="execution-failure" role="alert"><strong>GitHub authorization/configuration is required</strong><span>{gitReviewError}</span><small>Reconnect or update GitHub authorization in Settings, then start a fresh Ruflo Git review.</small></div>
    </section>}
    {commitReview && <section className="github-review" aria-label="Commit review">
       <div className="github-review-heading"><div><div className="proposal-kicker"><AppIcon name="chrome.shield" size={13} /> Commit review</div><h4>{phase === "provider_not_configured" ? "Provider Not Configured" : phase === "push_review" || phase === "no_push" || phase === "success" ? "Commit approved" : "Ready to Commit"}</h4><p>{commitReview.repository.owner}/{commitReview.repository.name} · {commitReview.branch}</p></div><span className="github-state">{phase === "commit_processing" ? "Commit Approval" : phase === "push_processing" ? "Push Approval" : phase === "success" ? "Push complete" : phase === "conflict" ? "Safely stopped" : phase === "provider_not_configured" ? "Writes disabled" : phase === "push_review" ? "Push review" : phase === "no_push" ? "Push declined" : "Awaiting approval"}</span></div>
        <div className="github-review-stats"><span><strong>{commitReviewFiles.length}</strong> files</span><span className="added-stat">+{commitReview.addedLines}</span><span className="removed-stat">−{commitReview.removedLines}</span><span>Validation: {commitReview.validation}</span>{(commitReview as RufloGitCommitReview).permission && <span>GitHub permission: verified</span>}</div>
      <p className="github-diff-summary">{commitReview.diffSummary}</p>
       <div className="github-file-list">{commitReviewFiles.length ? commitReviewFiles.map((file) => <span key={file}>{file}</span>) : <span>No changed files were returned.</span>}</div>
       {phase === "commit_review" || phase === "commit_processing" ? <><div className="approval-notice"><strong>Explicit commit approval required</strong><span>Review the validated files and message. The approval request sends only the server-held proposal ID and message.</span></div><label className="commit-message-label">Commit message<input value={commitMessage} onChange={(event) => setCommitMessage(event.target.value)} maxLength={200} disabled={busy} /></label><div className="github-actions"><button className="proposal-cancel" onClick={() => setPhase("idle")} disabled={busy}>Cancel commit</button><button className="proposal-approve" onClick={() => void commitChanges()} disabled={busy || !commitMessage.trim()}>{busy && phase === "commit_processing" ? <AnimatedIcon name="tools.gitCommit" state="running" mode="loop" size={14} /> : <AppIcon name="chrome.check" size={14} />} {busy ? "Requesting commit…" : "Approve commit"}</button></div></> : null}
       {phase === "provider_not_configured" && <div className="execution-failure" role="alert"><strong>Provider Not Configured</strong><span>GITHUB_PROVIDER_NOT_CONFIGURED</span><small>No commit was performed. Cosmic Agent GitHub writes are disabled until a server-side provider is configured.</small></div>}
       {phase === "push_review" && pushReview && <div className="push-review"><div className="push-review-title"><strong>Push review</strong><span>Commit {pushReview.shortSha}</span></div><span>Review the approved commit before pushing it to {pushReview.repository.owner}/{pushReview.repository.name} on {pushReview.branch}.</span><div className="approval-notice"><strong>Explicit push approval required</strong><span>No push occurs until you choose the approval action below.</span></div><div className="github-actions"><button className="proposal-cancel" onClick={() => setPhase("no_push")} disabled={busy}>Do not push</button><button className="proposal-approve" onClick={() => void pushChanges()} disabled={busy}>{busy ? <AnimatedIcon name="tools.gitCommit" state="running" mode="loop" size={14} /> : <AppIcon name="chrome.check" size={14} />} {busy ? "Requesting push…" : "Approve push"}</button></div></div>}
       {phase === "no_push" && commit && <div className="execution-success" role="status"><strong>Push declined. Nothing was pushed.</strong><span>Commit review {commit.shortSha} remains available; no push request was made.</span></div>}
       {phase === "success" && pushReview && <div className="execution-success" role="status"><strong>GitHub Update Successful</strong><span>Commit “{pushReview.shortSha}” pushed to {pushReview.branch}.</span><small>Commit created · Push completed</small></div>}
      {phase === "conflict" && <div className="execution-failure" role="alert"><strong>Remote branch changed. Push was cancelled to protect existing work.</strong><span>{error}</span></div>}
    </section>}
    {error && <div className="execution-failure" role="alert"><strong>Execution stopped safely</strong><span>{error}</span></div>}
    {!execution && !busy && <div className="proposal-safety"><AppIcon name="chrome.shield" size={15} /><span>Nothing has been written. {executeEndpoint ? "Code approval is separate from GitHub commit and push approval." : "Approval sends only this server-held proposal ID for validation and execution."}</span></div>}
    <div className="proposal-actions">
      {execution?.status === "applied" && execution.canUndo && <button className="proposal-undo" onClick={undo} disabled={busy}>{busy ? <AnimatedIcon name="tools.undo" state="running" mode="loop" size={14} /> : <AppIcon name="tools.undo" size={14} />} Undo changes</button>}
       {!execution && <button className="proposal-regenerate" onClick={onRegenerate} disabled={busy}><AppIcon name="chrome.rotateCw" size={14} /> Regenerate</button>}
    </div>
  </section>;
}

export function ValidationSummary({ validation }: { validation: unknown }) {
  const safeValidation = normalizeValidation(validation);
  return <div className="validation-summary" data-testid="validation-summary">
    <strong>Deterministic validation: {safeValidation.status}</strong>
    <span>{safeValidation.summary}</span>
    <div>{safeValidation.checks.length ? safeValidation.checks.map((check) => <span className={`validation-check ${check.status}`} key={check.name}>{check.name}: {check.status}</span>) : <span className="validation-check not-verified">No individual validation checks were returned.</span>}</div>
  </div>;
}
