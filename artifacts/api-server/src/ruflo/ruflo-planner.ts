import type { AiProvider } from "../ai/ai-provider";
import { fitContext } from "../ai/context-budget";
import type { RepositoryRef } from "../repository/github-provider";
import { selectRufloSpecializedAgents, type RufloSpecializedAgentRole } from "./ruflo-specialized-agents";
import { isRufloPathInScope, normalizeRufloRelativePath } from "./ruflo-path";

export const MAX_RUFLO_PLAN_STEPS = 6;
export const MAX_RUFLO_OBSERVATIONS_IN_PROMPT = 8;
export const MAX_RUFLO_PROMPT_CHARS = 28_000;
export const MAX_RUFLO_ACCEPTANCE_CRITERIA = 32;
const MAX_RUFLO_PLANNED_FILES = 20;
const MAX_RUFLO_PLAN_CATEGORY_ITEMS = 32;
const MAX_RUFLO_PLAN_OUTPUT_TOKENS = 8_192;

export type RufloAction =
  | "inspect_repository"
  | "search_repository"
  | "read_file"
  | "prepare_proposal";

export type RufloPlanStepStatus = "pending" | "active" | "completed";

export type RufloPlanStep = {
  id: string;
  title: string;
  description: string;
  status: RufloPlanStepStatus;
};

export type RufloPlan = {
  goal: string;
  steps: RufloPlanStep[];
  narration?: string;
  specializedAgents?: RufloSpecializedAgentRole[];
  outcome?: string;
  acceptanceCriteria?: string[];
  affectedFiles?: RufloPlannedFile[];
  integrationPoints?: string[];
  edgeCases?: string[];
  compatibility?: string[];
  validationPlan?: string[];
};

export type RufloPlannedFile = {
  path: string;
  operation: "create" | "edit" | "delete" | "rename" | "directory_create";
  reason: string;
  fromPath?: string;
};

export type RufloPlannerObservation = {
  iteration: number;
  tool: string;
  status: "completed" | "failed";
  summary: string;
  result?: unknown;
  error?: string;
};

export type RufloPlannerInput = {
  provider: AiProvider;
  model: string;
  task: string;
  repository?: RepositoryRef;
  workspace?: { userId: string; projectId: string };
  selectedFiles: string[];
  context: string;
  memoryContext?: string;
  cancellation?: {
    signal?: AbortSignal;
  };
};

export type RufloDecisionInput = RufloPlannerInput & {
  plan: RufloPlan;
  observations: RufloPlannerObservation[];
  iteration: number;
};

export type RufloDecision = {
  action: RufloAction;
  reasoning: string;
  narration?: string;
  input?: {
    query?: string;
    path?: string;
  };
};

export type RufloPlanAndDecision = {
  plan: RufloPlan;
  decision: RufloDecision;
};

export interface RufloPlanner {
  createPlan(input: RufloPlannerInput): Promise<RufloPlan>;
  decide(input: RufloDecisionInput): Promise<RufloDecision>;
  createPlanAndDecide?(input: RufloDecisionInput): Promise<RufloPlanAndDecision>;
}

export class RufloPlannerError extends Error {
  constructor(
    readonly code: "invalid_response" | "empty_response" | "provider_failure",
    message: string,
  ) {
    super(message);
    this.name = "RufloPlannerError";
  }
}

const ACTIONS: readonly RufloAction[] = [
  "inspect_repository",
  "search_repository",
  "read_file",
  "prepare_proposal",
];

/**
 * The model is used for planning and choosing the next bounded action only.
 * It never receives a tool implementation and never executes a repository
 * operation itself.
 */
export class ModelRufloPlanner implements RufloPlanner {
  async createPlanAndDecide(input: RufloDecisionInput): Promise<RufloPlanAndDecision> {
    const response = await input.provider.chat({
      model: input.model,
      role: "manager",
      temperature: 0.1,
      maxOutputTokens: MAX_RUFLO_PLAN_OUTPUT_TOKENS,
      signal: input.cancellation?.signal,
      messages: [
        {
          role: "system",
          content: [
            "You are the Ruflo planner.",
            "Create a small ordered read-first plan and choose the next bounded action after the server has completed repository inspection.",
            `Return JSON only in this shape: {"plan":{"outcome":"string","narration":"short first-person user-facing planning update","steps":[{"id":"string","title":"string","description":"string"}],"acceptanceCriteria":["string"],"affectedFiles":[{"path":"string","operation":"create|edit|delete|rename|directory_create","fromPath":"optional rename source","reason":"string"}],"integrationPoints":["string"],"edgeCases":["string"],"compatibility":["string"],"validationPlan":["string"],"specializedAgents":["test_generator|documentation|git_intelligence|browser"]},"decision":{"action":"inspect_repository|search_repository|read_file|prepare_proposal","reasoning":"internal decision metadata","narration":"short first-person user-facing next-action update","input":{"query":"optional","path":"optional"}}}.`,
            `Use at most ${MAX_RUFLO_PLAN_STEPS} steps.`,
            "Keep each narration value to one or two short sentences grounded in observed files and results. Narration is user-facing progress, not private chain-of-thought. Do not claim an action completed before its server tool result exists.",
            "The plan must state the intended outcome, observable acceptance criteria, affected file operations, integration points/dependencies, edge cases, compatibility considerations, and validation steps. Use an explicit 'none identified' entry when a category has no additional concern.",
            "For edits, deletes, and rename sources, only name paths already present in the inspected selected-files list. Do not guess paths. New files may use a safe relative path.",
            "Acceptance criteria must be concrete enough for an independent reviewer to verify against the final proposal.",
            `Extract every distinct requested outcome or behavior from the user's task into its own criterion; do not omit or merge materially different requirements. Keep a simple task proportionate, with no speculative requirements. Do not use a placeholder such as "none identified" for acceptanceCriteria. Return no more than ${MAX_RUFLO_ACCEPTANCE_CRITERIA} criteria; if the task exceeds that bound, fail planning rather than silently dropping requirements.`,
            "Select only the minimum specialized agents required by the user's task. Use test_generator for coverage, documentation for docs, git_intelligence for read-only Git analysis, and browser only for bounded rendered-page checks.",
            "Do not propose writes, apply, commit, push, swarm, memory, or parallel work.",
            "Choose prepare_proposal only after useful repository evidence has been observed.",
            "If the observed workspace structure is explicitly empty and the user asked to create or build something, choose prepare_proposal so the Coder can generate new files.",
            "Do not invent file paths. Use selected files or paths present in observations.",
          ].join("\n"),
        },
        {
          role: "user",
          content: buildPlannerContext(input, "Create the bounded task plan and choose the next action."),
        },
      ],
    });

    const parsed = parseJson(response.content);
    if (!parsed || typeof parsed !== "object") {
      throw new RufloPlannerError("invalid_response", "The Ruflo planner returned an invalid plan and next-action response.");
    }
    const value = parsed as Record<string, unknown>;
    return {
      plan: parsePlanValue(value.plan, input),
      decision: parseDecisionValue(value.decision),
    };
  }

  async createPlan(input: RufloPlannerInput): Promise<RufloPlan> {
    const response = await input.provider.chat({
      model: input.model,
      role: "manager",
      temperature: 0.1,
      maxOutputTokens: MAX_RUFLO_PLAN_OUTPUT_TOKENS,
      signal: input.cancellation?.signal,
      messages: [
        {
          role: "system",
          content: [
            "You are the Ruflo planner.",
            "Decompose the user's repository task into a small, ordered, read-first plan.",
            `Return JSON only in this shape: {"outcome":"string","narration":"short first-person user-facing planning update","steps":[{"id":"string","title":"string","description":"string"}],"acceptanceCriteria":["string"],"affectedFiles":[{"path":"string","operation":"create|edit|delete|rename|directory_create","fromPath":"optional rename source","reason":"string"}],"integrationPoints":["string"],"edgeCases":["string"],"compatibility":["string"],"validationPlan":["string"],"specializedAgents":["test_generator|documentation|git_intelligence|browser"]}.`,
            `Use at most ${MAX_RUFLO_PLAN_STEPS} steps.`,
            "Narration must be one or two short first-person user-facing sentences grounded in observed files and results. It is not private chain-of-thought.",
            "The plan must state the intended outcome, observable acceptance criteria, affected file operations, integration points/dependencies, edge cases, compatibility considerations, and validation steps. Use an explicit 'none identified' entry when a category has no additional concern.",
            "For edits, deletes, and rename sources, only name paths already present in the inspected selected-files list. Do not guess paths. New files may use a safe relative path.",
            "Acceptance criteria must be concrete enough for an independent reviewer to verify against the final proposal.",
            `Extract every distinct requested outcome or behavior from the user's task into its own criterion; do not omit or merge materially different requirements. Keep a simple task proportionate, with no speculative requirements. Do not use a placeholder such as "none identified" for acceptanceCriteria. Return no more than ${MAX_RUFLO_ACCEPTANCE_CRITERIA} criteria; if the task exceeds that bound, fail planning rather than silently dropping requirements.`,
            "Select only the minimum specialized agents required by the user's task. Use test_generator for coverage, documentation for docs, git_intelligence for read-only Git analysis, and browser only for bounded rendered-page checks.",
            "Do not propose writes, apply, commit, push, swarm, memory, or parallel work.",
            "The runtime will execute only bounded read tools and will ask you for one next action at a time.",
            "For a creation task on an empty workspace, an inspection with zero files is expected evidence; do not treat it as a failure.",
          ].join("\n"),
        },
        {
          role: "user",
          content: buildPlannerContext(input, "Create the bounded task plan."),
        },
      ],
    });

    return parsePlan(response.content, input);
  }

  async decide(input: RufloDecisionInput): Promise<RufloDecision> {
    const response = await input.provider.chat({
      model: input.model,
      role: "manager",
      temperature: 0.1,
      signal: input.cancellation?.signal,
      messages: [
        {
          role: "system",
          content: [
            "You are the Ruflo decision planner.",
            "Choose exactly one next action for the server-side continuation loop.",
            `Return JSON only in this shape: {"action":"inspect_repository|search_repository|read_file|prepare_proposal","reasoning":"internal decision metadata","narration":"short first-person user-facing next-action update","input":{"query":"optional","path":"optional"}}.`,
            "Narration must be one or two short sentences grounded in already observed files and results. It is not private chain-of-thought and must not claim the next tool has already completed.",
            "inspect_repository is the first action when repository context is not yet inspected.",
            "Use search_repository to locate symbols or files, and read_file to inspect a concrete relevant file.",
            "Choose prepare_proposal only after useful repository evidence has been observed.",
            "If the observed workspace structure is explicitly empty and the user asked to create or build something, choose prepare_proposal so the Coder can generate new files.",
            "Never request a write, apply, commit, push, parallel, swarm, or memory action.",
            "Do not invent file paths. Use selected files or paths present in observations.",
          ].join("\n"),
        },
        {
          role: "user",
          content: buildPlannerContext(input, `Choose the next action for iteration ${input.iteration}.`),
        },
      ],
    });

    return parseDecision(response.content);
  }
}

function buildPlannerContext(
  input: RufloPlannerInput | RufloDecisionInput,
  instruction: string,
): string {
  const taskSection = `USER TASK\n${input.task}`;
  const targetSection = `TARGET\n${targetLabel(input)}`;
  const selectedFilesSection = `SELECTED FILES\n${input.selectedFiles.join("\n") || "(none yet)"}`;
  const explicitContext = [taskSection, targetSection, selectedFilesSection].join("\n\n");
  const prefix = `${instruction}\n\n`;
  const remainingChars = MAX_RUFLO_PROMPT_CHARS - prefix.length - explicitContext.length;
  if (remainingChars < 0) {
    throw new RufloPlannerError(
      "invalid_response",
      `The user task and inspected target exceed the Ruflo planner's ${MAX_RUFLO_PROMPT_CHARS}-character bound. Planning stopped rather than omitting task requirements.`,
    );
  }

  const observations = "observations" in input
    ? input.observations.slice(-MAX_RUFLO_OBSERVATIONS_IN_PROMPT).map((observation) => ({
        iteration: observation.iteration,
        tool: observation.tool,
        status: observation.status,
        summary: observation.summary,
        result: observation.result,
        error: observation.error,
      }))
    : [];
  const optionalItems = [
    { key: "context", text: `OBSERVED CONTEXT\n${input.context || "(empty)"}`, relevance: 70 },
    {
      key: "memory",
      text: input.memoryContext
        ? input.memoryContext
        : "HISTORICAL RUFLO MEMORY\n(none available)",
      relevance: 35,
    },
    { key: "plan", text: "plan" in input ? `PLAN\n${JSON.stringify(input.plan)}` : "", relevance: 60 },
    { key: "observations", text: `TOOL OBSERVATIONS\n${JSON.stringify(observations)}`, relevance: 60 },
  ];
  const bounded = remainingChars >= 4_000
    ? fitContext(optionalItems, remainingChars)
    : { text: "" };

  return `${prefix}${explicitContext}${bounded.text ? `\n\n${bounded.text}` : ""}`;
}

function targetLabel(input: RufloPlannerInput): string {
  if (input.repository) return `${input.repository.owner}/${input.repository.name}#${input.repository.branch}`;
  if (input.workspace) return `workspace:${input.workspace.projectId}`;
  return "no connected repository or workspace";
}

function parsePlan(content: string, input: RufloPlannerInput): RufloPlan {
  return parsePlanValue(parseJson(content), input);
}

function parsePlanValue(parsed: unknown, input: RufloPlannerInput): RufloPlan {
  const candidate = parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : undefined;
  const rawSteps = Array.isArray(candidate?.steps) ? candidate.steps : [];
  if (!rawSteps.length) {
    throw new RufloPlannerError("invalid_response", "The Ruflo planner returned no bounded task steps.");
  }
  if (rawSteps.length > MAX_RUFLO_PLAN_STEPS) {
    throw new RufloPlannerError("invalid_response", `The Ruflo planner returned more than ${MAX_RUFLO_PLAN_STEPS} plan steps; planning stopped rather than truncating the plan.`);
  }

  const steps = rawSteps.slice(0, MAX_RUFLO_PLAN_STEPS).map((raw, index): RufloPlanStep => {
    const value = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
    return {
      id: stringValue(value.id, `ruflo-step-${index + 1}`).slice(0, 80),
      title: stringValue(value.title, `Bounded task step ${index + 1}`).slice(0, 160),
      description: stringValue(value.description, "Inspect only the evidence needed for the requested task.").slice(0, 500),
      status: index === 0 ? "active" : "pending",
    };
  });

  const outcome = requiredString(candidate?.outcome, "outcome", 1_000);
  const acceptanceCriteria = parseAcceptanceCriteria(candidate?.acceptanceCriteria);
  const integrationPoints = requiredStringArray(candidate?.integrationPoints, "integrationPoints", MAX_RUFLO_PLAN_CATEGORY_ITEMS);
  const edgeCases = requiredStringArray(candidate?.edgeCases, "edgeCases", MAX_RUFLO_PLAN_CATEGORY_ITEMS);
  const compatibility = requiredStringArray(candidate?.compatibility, "compatibility", MAX_RUFLO_PLAN_CATEGORY_ITEMS);
  const validationPlan = requiredStringArray(candidate?.validationPlan, "validationPlan", MAX_RUFLO_PLAN_CATEGORY_ITEMS);
  const affectedFiles = parseAffectedFiles(candidate?.affectedFiles, input.selectedFiles);
  const requestedAgents = Array.isArray(candidate?.specializedAgents)
    ? candidate.specializedAgents.filter((value): value is RufloSpecializedAgentRole =>
      value === "test_generator" || value === "documentation" || value === "git_intelligence" || value === "browser",
    )
    : [];
  const selectedAgents = [...new Set([...selectRufloSpecializedAgents(input.task), ...requestedAgents])].slice(0, 4);
  return {
    goal: input.task.slice(0, 2_000),
    steps,
    narration: optionalNarration(candidate?.narration),
    specializedAgents: selectedAgents,
    outcome,
    acceptanceCriteria,
    affectedFiles,
    integrationPoints,
    edgeCases,
    compatibility,
    validationPlan,
  };
}

function requiredString(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new RufloPlannerError("invalid_response", `The Ruflo planner omitted the required ${field} in its implementation plan.`);
  }
  const text = value.trim();
  if (text.length > maxLength) {
    throw new RufloPlannerError("invalid_response", `The Ruflo planner returned an overlong ${field}; planning stopped rather than truncating it.`);
  }
  return text;
}

function requiredStringArray(value: unknown, field: string, maxItems: number): string[] {
  if (!Array.isArray(value)) {
    throw new RufloPlannerError("invalid_response", `The Ruflo planner omitted the required ${field} in its implementation plan.`);
  }
  if (value.length > maxItems) {
    throw new RufloPlannerError("invalid_response", `The Ruflo planner returned more than ${maxItems} ${field} entries; planning stopped rather than truncating the plan.`);
  }
  const items = value.map((item) => {
    if (typeof item !== "string" || !item.trim()) {
      throw new RufloPlannerError("invalid_response", `The Ruflo planner returned an invalid ${field} entry.`);
    }
    const text = item.trim();
    if (text.length > 500) {
      throw new RufloPlannerError("invalid_response", `The Ruflo planner returned an overlong ${field} entry; planning stopped rather than truncating it.`);
    }
    return text;
  });
  if (!items.length) {
    throw new RufloPlannerError("invalid_response", `The Ruflo planner returned no usable ${field} for its implementation plan.`);
  }
  return items;
}

function parseAcceptanceCriteria(value: unknown): string[] {
  const criteria = requiredStringArray(value, "acceptanceCriteria", MAX_RUFLO_ACCEPTANCE_CRITERIA);
  if (criteria.some((criterion) => /^(?:none(?: identified)?|n\/?a|not applicable|as requested|all requirements are met|complete the task)[.! ]*$/i.test(criterion))) {
    throw new RufloPlannerError("invalid_response", "The Ruflo planner returned a placeholder acceptance criterion instead of a verifiable task outcome.");
  }
  return criteria;
}

function parseAffectedFiles(value: unknown, selectedFiles: readonly string[]): RufloPlannedFile[] {
  if (!Array.isArray(value) || !value.length) {
    throw new RufloPlannerError("invalid_response", "The Ruflo planner returned no affected files for its implementation plan.");
  }
  if (value.length > MAX_RUFLO_PLANNED_FILES) {
    throw new RufloPlannerError("invalid_response", `The Ruflo planner returned more than ${MAX_RUFLO_PLANNED_FILES} affected files; planning stopped rather than truncating the file scope.`);
  }
  const result: RufloPlannedFile[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") {
      throw new RufloPlannerError("invalid_response", "The Ruflo planner returned a malformed affected-file entry.");
    }
    const candidate = item as Record<string, unknown>;
    const path = normalizeRufloRelativePath(candidate.path) ?? "";
    const operation = candidate.operation;
    const rawFromPath = typeof candidate.fromPath === "string" ? candidate.fromPath : undefined;
    const fromPath = rawFromPath ? normalizeRufloRelativePath(rawFromPath) : undefined;
    const reason = typeof candidate.reason === "string" ? candidate.reason.trim() : "";
    if (
      !path ||
      !reason ||
      !["create", "edit", "delete", "rename", "directory_create"].includes(String(operation)) ||
      !isSafeRelativePath(path)
    ) {
      throw new RufloPlannerError("invalid_response", "The Ruflo planner returned an invalid affected-file path or operation.");
    }
    const typedOperation = operation as RufloPlannedFile["operation"];
    const sourcePath = typedOperation === "rename" ? fromPath : path;
    if (
      typedOperation !== "create" &&
      typedOperation !== "directory_create" &&
      (!sourcePath || !isRufloPathInScope(sourcePath, selectedFiles))
    ) {
      throw new RufloPlannerError("invalid_response", `The Ruflo planner named an existing file outside the inspected scope: ${sourcePath ?? path}`);
    }
    if (typedOperation === "rename" && (!fromPath || !isSafeRelativePath(fromPath))) {
      throw new RufloPlannerError("invalid_response", `The Ruflo planner returned an invalid rename source for ${path}.`);
    }
    result.push({
      path,
      operation: typedOperation,
      reason: reason.slice(0, 500),
      ...(fromPath ? { fromPath } : {}),
    });
  }
  if (!result.length) {
    throw new RufloPlannerError("invalid_response", "The Ruflo planner returned no usable affected files for its implementation plan.");
  }
  return result;
}

function isSafeRelativePath(value: string): boolean {
  return !value.startsWith("/") &&
    !value.includes("\\") &&
    value.split("/").every((segment) => segment && segment !== "." && segment !== "..");
}

function parseDecision(content: string): RufloDecision {
  return parseDecisionValue(parseJson(content));
}

function parseDecisionValue(parsed: unknown): RufloDecision {
  if (!parsed || typeof parsed !== "object") {
    throw new RufloPlannerError("invalid_response", "The Ruflo planner returned an invalid next-action response.");
  }
  const value = parsed as Record<string, unknown>;
  if (!ACTIONS.includes(value.action as RufloAction)) {
    throw new RufloPlannerError("invalid_response", "The Ruflo planner requested an unsupported action.");
  }
  const rawInput = value.input && typeof value.input === "object" ? value.input as Record<string, unknown> : {};
  return {
    action: value.action as RufloAction,
    reasoning: stringValue(value.reasoning, "The bounded planner selected the next safe inspection action.").slice(0, 500),
    narration: optionalNarration(value.narration),
    input: {
      ...(typeof rawInput.query === "string" ? { query: rawInput.query.slice(0, 240) } : {}),
      ...(typeof rawInput.path === "string" ? { path: rawInput.path.slice(0, 500) } : {}),
    },
  };
}

function parseJson(content: string): unknown {
  const trimmed = content.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  if (!trimmed) throw new RufloPlannerError("empty_response", "The Ruflo planner returned an empty response.");
  try {
    return JSON.parse(trimmed);
  } catch {
    throw new RufloPlannerError("invalid_response", "The Ruflo planner returned malformed JSON.");
  }
}

function stringValue(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function optionalNarration(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  return value.trim().slice(0, 900).replace(
    /(gh[pousr]_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{12,}|-----BEGIN (?:RSA |EC )?PRIVATE KEY-----|(?:api[_-]?key|access[_-]?token|client[_-]?secret|password)\s*[:=]\s*["'][^"']{8,})/gi,
    "[redacted]",
  );
}