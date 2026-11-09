import type { AiProvider } from "../ai/ai-provider";
import type { ChangeProposal } from "../ai/change-proposal";
import type { RufloPlan } from "./ruflo-planner";

export type RufloDraftReview = {
  status: "pass" | "fail";
  summary: string;
  gaps: string[];
};

type RufloReviewCriterion = {
  index: number;
  status: "met" | "missing" | "uncertain";
  evidence: string;
};

type RufloReviewResponse = {
  status: "pass" | "needs_refinement";
  summary: string;
  criteria: RufloReviewCriterion[];
  gaps: string[];
};

export async function reviewRufloDraft(input: {
  provider: AiProvider;
  model: string;
  task: string;
  plan: RufloPlan;
  proposal: ChangeProposal;
  signal?: AbortSignal;
}): Promise<RufloDraftReview> {
  const acceptanceCriteria = input.plan.acceptanceCriteria ?? [];
  if (!acceptanceCriteria.length) {
    throw new Error("Ruflo cannot self-review a draft without explicit plan acceptance criteria.");
  }
  const response = await input.provider.chat({
    model: input.model,
    role: "reviewer",
    temperature: 0.1,
    signal: input.signal,
    messages: [
      {
        role: "system",
        content: [
          "You are Ruflo's independent pre-proposal quality reviewer. Review the draft against the user's requested outcome and the complete implementation plan.",
          "This review is about semantic completeness and correctness, not diff size. A small change is acceptable when it satisfies every requirement.",
          "Check every acceptance criterion, integration point or dependency, edge case, compatibility requirement, and validation step. Inspect the full proposed code and compare it with the original code where available.",
          "Look for missing behavior, incomplete wiring, placeholders, regressions, unsupported assumptions, incorrect file scope, and validation plans that do not prove the requested outcome.",
          "Return JSON only: {\"status\":\"pass|needs_refinement\",\"summary\":\"string\",\"criteria\":[{\"index\":0,\"status\":\"met|missing|uncertain\",\"evidence\":\"string\"}],\"gaps\":[\"blocking, actionable gap\"]}.",
          "Return exactly one criteria entry for every acceptance criterion, using its zero-based index. Evidence must cite the proposal or explain what is missing.",
          "Use status pass only when every criterion is met and gaps is empty. If anything material is missing, request refinement with concrete gaps.",
        ].join("\n"),
      },
      {
        role: "user",
        content: [
          `USER TASK\n${input.task}`,
          `IMPLEMENTATION PLAN\n${JSON.stringify(input.plan)}`,
          `ACCEPTANCE CRITERIA\n${acceptanceCriteria.map((criterion, index) => `${index}. ${criterion}`).join("\n")}`,
          `PROPOSAL METADATA\n${JSON.stringify({
            summary: input.proposal.summary,
            explanation: input.proposal.explanation,
            plan: input.proposal.plan,
            validationPlan: input.proposal.validationPlan,
          })}`,
          `PROPOSED FILES\n${input.proposal.files.map((file) => JSON.stringify({
            path: file.path,
            fromPath: file.fromPath,
            operation: file.operation,
            explanation: file.explanation,
            originalCode: file.originalCode,
            proposedCode: file.proposedCode,
            diff: file.diff,
          })).join("\n\n")}`,
        ].join("\n\n"),
      },
    ],
  });
  if (input.signal?.aborted) throw new Error("The Ruflo parent runtime deadline was reached.");
  const review = parseReviewResponse(response.content, acceptanceCriteria.length);
  const unmet = review.criteria.filter((criterion) => criterion.status !== "met");
  const gaps = [...review.gaps];
  for (const criterion of unmet) {
    const label = acceptanceCriteria[criterion.index];
    const gap = `Acceptance criterion ${criterion.index + 1} is ${criterion.status}: ${label}. Evidence: ${criterion.evidence}`;
    if (!gaps.includes(gap)) gaps.push(gap);
  }
  const passed = review.status === "pass" && unmet.length === 0 && gaps.length === 0;
  if (!passed && gaps.length === 0) {
    throw new Error("Ruflo self-review did not pass but returned no actionable refinement findings.");
  }
  return {
    status: passed ? "pass" : "fail",
    summary: review.summary,
    gaps,
  };
}

export function buildRufloImplementationInstructions(
  plan: RufloPlan,
  refinement?: { proposal: ChangeProposal; review: RufloDraftReview; attempt: number },
): string {
  if (refinement) {
    return [
      "Make a targeted correction to the existing complete proposal. Fix every listed blocker without regenerating unrelated parts or changing behavior that already meets the request.",
      `Requested outcome:\n${plan.outcome ?? plan.goal}`,
      `Files in the current draft:\n${refinement.proposal.files.map((file) => file.path).join("\n") || "(none)"}`,
      `Independent-review findings:\n${refinement.review.gaps.map((gap, index) => `${index + 1}. ${gap}`).join("\n") || refinement.review.summary}`,
      `Previous complete draft:\n${refinement.proposal.files.map((file) => JSON.stringify({
        path: file.path,
        fromPath: file.fromPath,
        operation: file.operation,
        explanation: file.explanation,
        proposedCode: file.proposedCode,
      })).join("\n\n")}`,
      "Return complete applicable file operations for the targeted correction. Preserve the user's requested outcome and all already-correct behavior.",
    ].join("\n\n");
  }

  const instructions = [
    "Follow the user's request as the source of truth. Implement the complete requested outcome, not just the easiest visible part.",
    `Planned outcome:\n${plan.outcome ?? plan.goal}`,
    `Implementation steps:\n${JSON.stringify(plan.steps)}`,
    `Acceptance criteria:\n${formatList(plan.acceptanceCriteria)}`,
    `Affected files and reasons:\n${JSON.stringify(plan.affectedFiles ?? [])}`,
    `Integration points and dependencies:\n${formatList(plan.integrationPoints)}`,
    `Edge cases:\n${formatList(plan.edgeCases)}`,
    `Compatibility:\n${formatList(plan.compatibility)}`,
    `Validation plan:\n${formatList(plan.validationPlan)}`,
    "Preserve unrelated behavior and return complete, applicable file operations. Include the validation needed to establish the requested outcome.",
  ];
  return instructions.join("\n\n");
}

function parseReviewResponse(content: string, expectedCriteria: number): RufloReviewResponse {
  const trimmed = content.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error("Ruflo self-review returned malformed JSON; the draft was not approved.");
  }
  if (!parsed || typeof parsed !== "object") {
    throw new Error("Ruflo self-review returned no structured result; the draft was not approved.");
  }
  const candidate = parsed as Record<string, unknown>;
  if (candidate.status !== "pass" && candidate.status !== "needs_refinement") {
    throw new Error("Ruflo self-review returned an unsupported status; the draft was not approved.");
  }
  if (typeof candidate.summary !== "string" || !candidate.summary.trim()) {
    throw new Error("Ruflo self-review omitted its summary; the draft was not approved.");
  }
  if (!Array.isArray(candidate.criteria) || candidate.criteria.length !== expectedCriteria) {
    throw new Error("Ruflo self-review did not assess every acceptance criterion; the draft was not approved.");
  }
  const criteria: RufloReviewCriterion[] = [];
  const seen = new Set<number>();
  for (const item of candidate.criteria) {
    if (!item || typeof item !== "object") {
      throw new Error("Ruflo self-review returned a malformed criterion result; the draft was not approved.");
    }
    const criterion = item as Record<string, unknown>;
    const index = criterion.index;
    if (
      typeof index !== "number" ||
      !Number.isInteger(index) ||
      index < 0 ||
      index >= expectedCriteria ||
      seen.has(index) ||
      (criterion.status !== "met" && criterion.status !== "missing" && criterion.status !== "uncertain") ||
      typeof criterion.evidence !== "string" ||
      !criterion.evidence.trim()
    ) {
      throw new Error("Ruflo self-review returned an invalid criterion result; the draft was not approved.");
    }
    seen.add(index);
    criteria.push({
      index,
      status: criterion.status,
      evidence: criterion.evidence.trim(),
    });
  }
  if (seen.size !== expectedCriteria) {
    throw new Error("Ruflo self-review omitted an acceptance criterion; the draft was not approved.");
  }
  if (!Array.isArray(candidate.gaps) || candidate.gaps.some((gap) => typeof gap !== "string")) {
    throw new Error("Ruflo self-review returned invalid refinement findings; the draft was not approved.");
  }
  return {
    status: candidate.status,
    summary: candidate.summary.trim(),
    criteria,
    gaps: candidate.gaps.map((gap) => gap.trim()).filter(Boolean),
  };
}

function formatList(values: string[] | undefined): string {
  return values?.length ? values.map((value, index) => `${index + 1}. ${value}`).join("\n") : "None supplied.";
}