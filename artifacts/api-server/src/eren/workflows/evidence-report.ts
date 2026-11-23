import type { MobileAutonomyTaskStatus, ModelRoutingCategory } from "@workspace/db";
import type { VerificationStatus } from "../../mobile-autonomy/types";
import type {
  ParameterBoundApprovalRecord,
  StepSuccessCriterion,
  WorkflowExecutionReport,
  WorkflowStepStatus,
  WorkflowStepVerificationResult,
} from "./types";

export function verifyWorkflowStepOutcome(input: {
  stepKey: string;
  title: string;
  successCriteria: StepSuccessCriterion[];
  executionOk: boolean;
  classification: VerificationStatus;
  evidenceUrls?: string[];
  screenshotIds?: string[];
  factsExtractedCount?: number;
  externalResourceId?: string;
  domChanged?: boolean;
  urlAfter?: string;
  visibleTextAfter?: string;
  approvalVerified?: boolean;
  modelUsed?: string;
  modelCategory?: ModelRoutingCategory;
  error?: string;
}): WorkflowStepVerificationResult {
  const checks: WorkflowStepVerificationResult["checks"] = [];

  if (!input.executionOk) {
    checks.push({
      criterionId: "execution_succeeded",
      description: "Underlying step execution completed without runtime error",
      passed: false,
      detail: input.error || "Execution reported failure.",
    });
  }

  for (const crit of input.successCriteria) {
    if (crit.checkType === "url_reachable") {
      const hasUrl = (input.evidenceUrls ?? []).length > 0;
      checks.push({
        criterionId: crit.id,
        description: crit.description,
        passed: hasUrl && input.executionOk,
        detail: hasUrl
          ? `Verified source URL(s): ${(input.evidenceUrls ?? []).join(", ")}`
          : "No verified URL evidence captured.",
      });
    } else if (crit.checkType === "min_sources") {
      const required =
        typeof crit.expectedValue === "number" ? crit.expectedValue : 1;
      const actual = (input.evidenceUrls ?? []).length;
      checks.push({
        criterionId: crit.id,
        description: crit.description,
        passed: actual >= required,
        detail: `Collected ${actual}/${required} verified sources.`,
      });
    } else if (crit.checkType === "dom_changed") {
      checks.push({
        criterionId: crit.id,
        description: crit.description,
        passed: Boolean(input.domChanged),
        detail: input.domChanged
          ? "Post-action DOM change verified."
          : "DOM did not change after action; independent confirmation missing.",
      });
    } else if (crit.checkType === "expected_url_includes") {
      const fragment =
        typeof crit.expectedValue === "string" ? crit.expectedValue : "";
      const matched = Boolean(
        fragment && input.urlAfter && input.urlAfter.includes(fragment),
      );
      checks.push({
        criterionId: crit.id,
        description: crit.description,
        passed: matched,
        detail: matched
          ? `URL '${input.urlAfter}' matches '${fragment}'.`
          : `Expected URL containing '${fragment}', got '${input.urlAfter ?? "none"}'.`,
      });
    } else if (crit.checkType === "expected_text") {
      const fragment =
        typeof crit.expectedValue === "string" ? crit.expectedValue : "";
      const matched = Boolean(
        fragment &&
          input.visibleTextAfter &&
          input.visibleTextAfter.toLowerCase().includes(fragment.toLowerCase()),
      );
      checks.push({
        criterionId: crit.id,
        description: crit.description,
        passed: matched,
        detail: matched
          ? `Post-action DOM contains expected text '${fragment}'.`
          : `Expected text '${fragment}' was NOT observed post-action.`,
      });
    } else if (crit.checkType === "api_resource_id") {
      checks.push({
        criterionId: crit.id,
        description: crit.description,
        passed: Boolean(input.externalResourceId),
        detail: input.externalResourceId
          ? `Verified external resource ID '${input.externalResourceId}'.`
          : "No external resource ID returned.",
      });
    } else if (crit.checkType === "approval_matched") {
      checks.push({
        criterionId: crit.id,
        description: crit.description,
        passed: Boolean(input.approvalVerified),
        detail: input.approvalVerified
          ? "Parameter-bound approval hash verified."
          : "Parameter-bound approval missing or invalid.",
      });
    } else {
      const hasIndependentProof =
        input.executionOk &&
        (Boolean(input.externalResourceId) ||
          Boolean(input.domChanged) ||
          (input.evidenceUrls ?? []).length > 0 ||
          (input.factsExtractedCount ?? 0) > 0 ||
          Boolean(input.visibleTextAfter && input.visibleTextAfter.trim().length > 0));
      checks.push({
        criterionId: crit.id,
        description: crit.description,
        passed: hasIndependentProof,
        detail: hasIndependentProof
          ? "Post-action evidence independently verified."
          : "Cannot claim completion from click/call alone without post-action evidence.",
      });
    }
  }

  const allPassed =
    input.executionOk && checks.length > 0 && checks.every((c) => c.passed);

  const status: WorkflowStepStatus = allPassed ? "completed" : "failed";
  return {
    stepKey: input.stepKey,
    title: input.title,
    status,
    verified: allPassed,
    classification: allPassed ? input.classification : "NOT_VERIFIED",
    checks,
    evidenceUrls: input.evidenceUrls ?? [],
    screenshotIds: input.screenshotIds ?? [],
    modelUsed: input.modelUsed,
    modelCategory: input.modelCategory,
    error: !allPassed
      ? input.error ||
        checks
          .filter((c) => !c.passed)
          .map((c) => c.detail)
          .join("; ")
      : undefined,
  };
}

export function buildWorkflowExecutionReport(input: {
  workflowId: string;
  taskId: string | null;
  objective: string;
  status: MobileAutonomyTaskStatus;
  stepVerifications: WorkflowStepVerificationResult[];
  approvals: ParameterBoundApprovalRecord[];
  artifacts: Array<{ kind: string; id: string; summary: string }>;
  contradictionsFound?: number;
  outdatedWarningsCount?: number;
  modelDecisions?: Array<{
    selectedModelId: string;
    selectedCategory: string;
    totalTokens: number;
    estimatedCostMicroUsd: number;
    status: string;
  }>;
}): WorkflowExecutionReport {
  const totalSteps = input.stepVerifications.length;
  const completedCount = input.stepVerifications.filter(
    (s) => s.status === "completed" && s.verified,
  ).length;
  const failedCount = input.stepVerifications.filter(
    (s) => s.status === "failed",
  ).length;
  const waitingApprovalCount = input.stepVerifications.filter(
    (s) => s.status === "waiting_approval",
  ).length;

  const sourceUrls = Array.from(
    new Set(input.stepVerifications.flatMap((s) => s.evidenceUrls)),
  );

  let verificationOutcome: VerificationStatus = "NOT_VERIFIED";
  if (
    totalSteps > 0 &&
    completedCount === totalSteps &&
    input.stepVerifications.every((s) => s.verified)
  ) {
    const hasFixture = input.stepVerifications.some(
      (s) => s.classification === "FIXTURE",
    );
    const allNotVerified = input.stepVerifications.every(
      (s) => s.classification === "NOT_VERIFIED",
    );
    verificationOutcome = allNotVerified
      ? "NOT_VERIFIED"
      : hasFixture
        ? "FIXTURE"
        : "REAL";
  }

  const verifiedCompleted =
    totalSteps > 0 &&
    completedCount === totalSteps &&
    failedCount === 0 &&
    waitingApprovalCount === 0 &&
    verificationOutcome !== "NOT_VERIFIED";

  const byModelMap = new Map<
    string,
    {
      modelId: string;
      category: string;
      calls: number;
      totalTokens: number;
      estimatedCostMicroUsd: number;
    }
  >();
  let totalTokens = 0;
  let totalCostMicroUsd = 0;
  for (const dec of input.modelDecisions ?? []) {
    if (dec.status === "blocked") continue;
    totalTokens += dec.totalTokens;
    totalCostMicroUsd += dec.estimatedCostMicroUsd;
    const key = `${dec.selectedCategory}:${dec.selectedModelId}`;
    const entry = byModelMap.get(key) ?? {
      modelId: dec.selectedModelId,
      category: dec.selectedCategory,
      calls: 0,
      totalTokens: 0,
      estimatedCostMicroUsd: 0,
    };
    entry.calls += 1;
    entry.totalTokens += dec.totalTokens;
    entry.estimatedCostMicroUsd += dec.estimatedCostMicroUsd;
    byModelMap.set(key, entry);
  }

  const effectiveStatus: MobileAutonomyTaskStatus =
    input.status === "COMPLETED" && !verifiedCompleted
      ? "FAILED"
      : input.status;

  return {
    workflowId: input.workflowId,
    taskId: input.taskId,
    objective: input.objective,
    status: effectiveStatus,
    verificationOutcome,
    verifiedCompleted,
    summary: verifiedCompleted
      ? `Workflow verified complete: ${completedCount}/${totalSteps} steps independently verified (${verificationOutcome}).`
      : `Workflow status ${effectiveStatus}: ${completedCount}/${totalSteps} verified, ${failedCount} failed, ${waitingApprovalCount} awaiting approval.`,
    totalSteps,
    completedCount,
    failedCount,
    waitingApprovalCount,
    sourceUrls,
    contradictionsFound: input.contradictionsFound ?? 0,
    outdatedWarningsCount: input.outdatedWarningsCount ?? 0,
    artifacts: input.artifacts,
    stepVerifications: input.stepVerifications,
    approvalAudit: input.approvals.map((a) => ({
      approvalId: a.id,
      actionName: a.actionName,
      status: a.status,
      paramsHash: a.paramsHash,
      decidedAt: a.decidedAt,
    })),
    modelTelemetry: {
      totalTokens,
      totalCostMicroUsd,
      byModel: Array.from(byModelMap.values()),
    },
    generatedAt: new Date().toISOString(),
  };
}
