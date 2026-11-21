import type {
  AiChatRequest,
  AiChatResponse,
  AiModel,
  AiProvider,
  AiUsage,
  ProviderHealth,
} from "./ai-provider";
import { GroqProviderError } from "./groq-provider";
import { geminiKeyManager } from "./gemini-key-manager";
import { ANTIGRAVITY_AGENT_ID } from "./model-registry";
import { logger } from "../lib/logger";
import { parseRetryDelayMs } from "../keys/key-validator";
import {
  acquireKeyLease,
  resolveKeySource,
  UserKeysExhaustedError,
  type KeyManagerLike,
} from "../keys/user-key-pool";
import {
  redactSecrets,
  redactSecretsInObject,
  runWithRedactedSecrets,
} from "../lib/redact-secrets";

const INTERACTIONS_URL = "https://generativelanguage.googleapis.com/v1beta/interactions";
const REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RUNTIME_MS = 300_000;
const MIN_MAX_RUNTIME_MS = 30_000;
const MAX_MAX_RUNTIME_MS = 600_000;
const DEFAULT_MAX_STEPS = 40;
const MIN_MAX_STEPS = 10;
const MAX_MAX_STEPS = 100;
const POLL_INTERVAL_MS = 2_000;

export const ANTIGRAVITY_TOOLS = [
  { type: "code_execution" },
  { type: "google_search" },
  { type: "url_context" },
] as const;

export const ANTIGRAVITY_PROJECT_TOOLS = [
  {
    type: "function",
    name: "read_project_file",
    description: "Read one text file from the currently selected project. This is read-only.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Project-relative file path." },
      },
      required: ["path"],
    },
  },
  {
    type: "function",
    name: "list_project_files",
    description: "List entries in the currently selected project directory. This is read-only.",
    parameters: {
      type: "object",
      properties: {
        directory: { type: "string", description: "Optional project-relative directory path." },
      },
    },
  },
  {
    type: "function",
    name: "propose_file_change",
    description: "Add or revise one project text file in this interaction's non-applyable draft. All file operations are combined into one proposal for explicit approval after the interaction completes; this never writes the file.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Project-relative file path." },
        new_content: { type: "string", description: "Complete replacement content for the file." },
        description: { type: "string", description: "Short explanation of the requested change." },
      },
      required: ["path", "new_content", "description"],
    },
  },
  {
    type: "function",
    name: "rename_project_file",
    description: "Add or revise a rename in this interaction's non-applyable draft. Operations are combined into one proposal for explicit approval after the interaction completes; this never writes the file.",
    parameters: {
      type: "object",
      properties: {
        from_path: { type: "string", description: "Existing project-relative source path." },
        to_path: { type: "string", description: "Project-relative destination path." },
        description: { type: "string", description: "Short explanation of the requested rename." },
      },
      required: ["from_path", "to_path", "description"],
    },
  },
  {
    type: "function",
    name: "delete_project_file",
    description: "Add or revise a deletion in this interaction's non-applyable draft. Operations are combined into one proposal for explicit approval after the interaction completes; this never writes the file.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Existing project-relative file path." },
        description: { type: "string", description: "Short explanation of the requested deletion." },
      },
      required: ["path", "description"],
    },
  },
] as const;

export const ANTIGRAVITY_PROJECT_INSTRUCTIONS = [
  "Project bridge rules:",
  "- The code_execution sandbox is isolated and has no access to the selected project filesystem.",
  "- Do not use ls, cat, or other sandbox code to inspect or change the selected project.",
  "- list_project_files is only for discovering project paths.",
  "- Treat the returned root listing as authoritative; do not probe '.', 'src', 'public', README.md, package.json, or other paths that were not listed.",
  "- After listing, use read_project_file to read the relevant project files before proposing changes.",
  "- Use propose_file_change, rename_project_file, or delete_project_file for project changes.",
  "- Change-tool calls update one server-side draft; no intermediate proposal ID is applyable or available for approval.",
  "- Revisions to the same path replace that path's previous draft; changes to distinct paths accumulate into one final proposal.",
  "- The combined proposal is prepared only after the interaction completes, and still requires explicit user approval before any file is written.",
  "- At meaningful milestones, send concise first-person progress updates as ordinary user-facing text between tool calls. Ground each update in observed files or tool results and say what happens next.",
  "- These updates are not private chain-of-thought. Do not reveal hidden reasoning, speculate, or claim an action succeeded before its tool result.",
  "- End with a numbered, specific summary of the proposed paths and behavior changes. Report validation only if it actually ran, and never claim proposal changes were applied.",
].join("\n");

export type AntigravityStatus =
  | "in_progress"
  | "completed"
  | "failed"
  | "cancelled"
  | "unknown";

export type AntigravityTraceStepType =
  | "reasoning"
  | "code_execution"
  | "google_search"
  | "url_context"
  | "function_call"
  | "function_result"
  | "narration"
  | "final_output"
  | "unknown";

export type AntigravityTraceEvent = {
  id: string;
  interactionId: string;
  sequence: number;
  type: AntigravityTraceStepType;
  rawType: string;
  timestamp: string;
  summary: string;
  rawContent: unknown;
  rawStep: Record<string, unknown>;
};

export type AntigravityStatusTransition = {
  status: AntigravityStatus;
  timestamp: string;
};

export type AntigravityInteractionResult = {
  interactionId: string;
  agent: string;
  model?: string;
  status: AntigravityStatus;
  output: string;
  steps: AntigravityTraceEvent[];
  statusTransitions: AntigravityStatusTransition[];
  usage?: AiUsage;
  rawUsage?: Record<string, unknown>;
  error?: string;
};

export type AntigravityInteractionInput = {
  input: string;
  ownerId?: string;
  workspace?: {
    userId: string;
    projectId: string;
    workspaceId: string;
  };
  onFunctionCall?: (call: AntigravityFunctionCall) => Promise<Record<string, unknown>>;
  onStep?: (step: AntigravityTraceEvent) => void | Promise<void>;
  onStatus?: (transition: AntigravityStatusTransition) => void | Promise<void>;
};

export type AntigravityFunctionCall = {
  callId: string;
  name: string;
  arguments: Record<string, unknown>;
};

type InteractionResponse = {
  id?: string;
  object?: string;
  agent?: string;
  model?: string;
  status?: string;
  output?: unknown;
  output_text?: string;
  steps?: unknown[];
  outputs?: unknown[];
  usage?: Record<string, unknown>;
  error?: unknown;
};

export class AntigravityProvider implements AiProvider {
  readonly id = "antigravity" as const;

  constructor(
    private readonly models: AiModel[],
    private readonly keyManager: KeyManagerLike = geminiKeyManager,
  ) {}

  getModels(): AiModel[] {
    return this.models.map((model) => ({ ...model, capabilities: [...model.capabilities] }));
  }

  healthCheck(): ProviderHealth {
    const status = this.keyManager.getStatus();
    return {
      available: status.available > 0,
      configured: status.configured > 0,
      message: status.configured === 0
        ? "No Gemini keys are configured for Antigravity."
        : status.available > 0
          ? `Antigravity is configured server-side (${status.loadedKeyCount} loaded, ${status.usableKeyCount} usable).`
          : "All Gemini keys configured for Antigravity are temporarily unavailable.",
    };
  }

  async runInteraction(input: AntigravityInteractionInput): Promise<AntigravityInteractionResult> {
    const activeKeyManager =
      this.keyManager === geminiKeyManager
        ? await resolveKeySource(input.ownerId, "gemini")
        : this.keyManager;
    const configured = activeKeyManager.getStatus().configured;
    if (configured === 0) {
      if (activeKeyManager.isUserKeyPool) {
        throw new UserKeysExhaustedError();
      }
      throw new GroqProviderError("not_configured", "Antigravity is not configured yet.");
    }

    const deadline = Date.now() + maxRuntimeMs();
    let lastError: GroqProviderError | undefined;
    for (let attempt = 0; attempt < Math.min(configured, 12); attempt += 1) {
      if (Date.now() >= deadline) {
        throw new GroqProviderError("timeout", "Antigravity reached its maximum runtime across provider retries.", false);
      }
      const lease = await acquireKeyLease(activeKeyManager, ANTIGRAVITY_AGENT_ID);
      if (!lease) break;
      let activeInteractionId: string | undefined;
      try {
        const result = await runWithRedactedSecrets([lease.secret], () =>
          this.runWithKey(lease.secret, input, deadline, (interactionId) => {
            activeInteractionId = interactionId;
          }),
        );
        activeKeyManager.markSuccess(
          lease.id,
          { category: "AVAILABLE", durationMs: 0 },
          ANTIGRAVITY_AGENT_ID,
          result.usage?.totalTokens,
        );
        return result;
      } catch (error) {
        lastError = error instanceof GroqProviderError
          ? error
          : new GroqProviderError("temporary_failure", "Antigravity request failed.", true);
        if (activeInteractionId) {
          await this.cancelInteraction(lease.secret, activeInteractionId);
          lastError = new GroqProviderError(
            lastError.code,
            lastError.message,
            false,
            lastError.httpStatus,
            lastError.providerDetail,
            lastError.retryAfterMs,
          );
        }
        if (lastError.code === "rate_limited") {
          activeKeyManager.markRateLimited(
            lease.id,
            { category: "RATE_LIMITED_429", httpStatus: lastError.httpStatus },
            ANTIGRAVITY_AGENT_ID,
            lastError.retryAfterMs,
          );
        } else if (lastError.code === "invalid_configuration") {
          activeKeyManager.markFailure(lease.id, true, { category: "INVALID_CREDENTIAL", httpStatus: lastError.httpStatus });
        } else if (lastError.retryable) {
          activeKeyManager.markFailure(lease.id, false, { category: "OTHER", httpStatus: lastError.httpStatus });
        }
        const keySpecific =
          lastError.code === "invalid_configuration" ||
          lastError.code === "rate_limited" ||
          lastError.retryable;
        if (!keySpecific) throw lastError;
      }
    }
    if (Date.now() >= deadline) {
      throw new GroqProviderError("timeout", "Antigravity reached its maximum runtime across provider retries.", false);
    }
    if (
      activeKeyManager.isUserKeyPool &&
      (!lastError ||
        lastError.code === "rate_limited" ||
        lastError.code === "invalid_configuration" ||
        activeKeyManager.getStatus().available === 0)
    ) {
      throw new UserKeysExhaustedError();
    }
    throw lastError ?? new GroqProviderError("temporary_failure", "All configured Antigravity keys failed safely.", true);
  }

  async chat(request: AiChatRequest): Promise<AiChatResponse> {
    const result = await this.runInteraction({ input: toInput(request), ownerId: request.ownerId });
    return toChatResponse(result, request.model);
  }

  async stream(request: AiChatRequest, onToken: (token: string) => void): Promise<AiChatResponse> {
    const result = await this.runInteraction({ input: toInput(request), ownerId: request.ownerId });
    if (result.output) onToken(result.output);
    return toChatResponse(result, request.model);
  }

  private async runWithKey(
    key: string,
    input: AntigravityInteractionInput,
    deadline: number,
    onInteractionStarted: (interactionId: string) => void,
  ): Promise<AntigravityInteractionResult> {
    const projectTools = input.onFunctionCall ? [...ANTIGRAVITY_TOOLS, ...ANTIGRAVITY_PROJECT_TOOLS] : ANTIGRAVITY_TOOLS;
    const created = await this.fetchInteraction(key, "POST", {
      agent: ANTIGRAVITY_AGENT_ID,
      input: input.onFunctionCall
        ? `${ANTIGRAVITY_PROJECT_INSTRUCTIONS}\n\nUser task:\n${input.input}`
        : input.input,
      environment: "remote",
      tools: projectTools,
      background: true,
      store: true,
    }, undefined, undefined, deadline);
    const interactionId = requiredString(created.id, "Google did not return an Antigravity interaction ID.");
    onInteractionStarted(interactionId);
    const steps: AntigravityTraceEvent[] = [];
    const seenStepKeys = new Set<string>();
    const seenProviderStepKeys = new Set<string>();
    const handledFunctionCalls = new Set<string>();
    const statusTransitions: AntigravityStatusTransition[] = [];
    let lastStatus: AntigravityStatus | undefined;
    let current = created;
    const toolFingerprintCounts = new Map<string, number>();
    const correctiveFingerprints = new Set<string>();
    const listedProjectPaths = new Set<string>();
    const readProjectPaths = new Set<string>();
    let proposalPrepared = false;
    let workflowRecoveryCount = 0;
    const modificationTask = isModificationTask(input.input);

    const observe = async (response: InteractionResponse): Promise<void> => {
      const status = normalizeStatus(response.status);
      if (status !== "unknown" && status !== lastStatus) {
        const transition = { status, timestamp: new Date().toISOString() };
        statusTransitions.push(transition);
        lastStatus = status;
        await input.onStatus?.(transition);
      }
      const responseSteps = [...(Array.isArray(response.steps) ? response.steps : []), ...(Array.isArray(response.outputs) ? response.outputs : [])];
      for (const [responseIndex, rawStep] of responseSteps.entries()) {
        if (!rawStep || typeof rawStep !== "object") continue;
        const step = rawStep as Record<string, unknown>;
        const key = typeof step.id === "string" ? step.id : JSON.stringify(step);
        const providerStepKey = typeof step.id === "string"
          ? `id:${step.id}`
          : `${response.id ?? interactionId}:${responseIndex}:${JSON.stringify(step)}`;
        seenProviderStepKeys.add(providerStepKey);
        if (seenStepKeys.has(key)) continue;
        seenStepKeys.add(key);
        const event = normalizeTraceStep(interactionId, steps.length + 1, step);
        steps.push(event);
        await input.onStep?.(event);
      }
    };

    await observe(created);
    while (true) {
      if (seenProviderStepKeys.size > maxSteps()) {
        throw new GroqProviderError(
          "step_limit",
          `Antigravity stopped after reaching its hard limit of ${maxSteps()} provider steps before completing the requested task.`,
          false,
        );
      }
      if (Date.now() >= deadline) {
        throw new GroqProviderError("timeout", "Antigravity reached its maximum runtime and was cancelled.", false);
      }
      const functionCalls = extractFunctionCalls(current, handledFunctionCalls);
      if (functionCalls.length) {
        if (!input.onFunctionCall) {
          throw new GroqProviderError("provider_error", "Antigravity requested an unavailable project tool.", false);
        }
        const results: Array<{ call: AntigravityFunctionCall; result: Record<string, unknown> }> = [];
        for (const call of functionCalls) {
          handledFunctionCalls.add(call.callId);
          try {
            const result = await input.onFunctionCall!(call);
            results.push({ call, result });
          } catch (error) {
            results.push({
              call,
              result: {
                ok: false,
                error: error instanceof Error ? error.message : "The project tool failed safely.",
              },
            });
          }
        }
        let correctiveInstruction = "";
        for (const { call, result } of results) {
          const functionResult = normalizeTraceStep(current.id ?? interactionId, steps.length + 1, {
            id: `${call.callId}:result`,
            type: "function_result",
            name: call.name,
            call_id: call.callId,
            result,
            content: result,
          });
          steps.push(functionResult);
          await input.onStep?.(functionResult);

          const fingerprint = `${call.name}:${stableSerialize(normalizeToolArguments(call.name, call.arguments))}:${stableSerialize(result)}`;
          if (call.name === "list_project_files" && result.ok === true && Array.isArray(result.files)) {
            for (const file of result.files) {
              if (file && typeof file === "object" && typeof (file as Record<string, unknown>).path === "string") {
                listedProjectPaths.add((file as Record<string, unknown>).path as string);
              }
            }
          }
          if (call.name === "read_project_file" && result.ok === true && typeof result.path === "string") {
            readProjectPaths.add(result.path);
            for (const fingerprint of toolFingerprintCounts.keys()) {
              if (fingerprint.startsWith("list_project_files:")) {
                toolFingerprintCounts.delete(fingerprint);
                correctiveFingerprints.delete(fingerprint);
              }
            }
          }
          if (
            ["propose_file_change", "rename_project_file", "delete_project_file"].includes(call.name)
            && result.ok === true
            && result.status === "draft_updated"
          ) {
            proposalPrepared = true;
          }
          const repeatedToolCount = (toolFingerprintCounts.get(fingerprint) ?? 0) + 1;
          toolFingerprintCounts.set(fingerprint, repeatedToolCount);
          if (repeatedToolCount >= 3 && correctiveFingerprints.has(fingerprint)) {
            throw new GroqProviderError(
              "loop_detected",
              `Antigravity stopped after ${repeatedToolCount} identical ${call.name} result(s) without progressing.`,
              false,
            );
          }
          if (
            repeatedToolCount >= 2 &&
            !correctiveFingerprints.has(fingerprint)
          ) {
            correctiveFingerprints.add(fingerprint);
            correctiveInstruction = correctiveInstructionFor(call.name, result);
          }
        }
        const continuationInput = [
          {
            type: "text",
            text: correctiveInstruction
              ? `${ANTIGRAVITY_PROJECT_INSTRUCTIONS}\n${correctiveInstruction}`
              : ANTIGRAVITY_PROJECT_INSTRUCTIONS,
          },
          ...results.map(({ call, result }) => ({
            type: "function_result",
            name: call.name,
            call_id: call.callId,
            result: [{ type: "text", text: JSON.stringify(result) }],
          })),
        ];
        logger.info({
          provider: "antigravity",
          interactionId,
          previousInteractionId: current.id ?? interactionId,
          continuation: true,
          toolNames: projectTools.map((tool) => tool.type === "function" ? tool.name : tool.type),
          correctiveInstruction: Boolean(correctiveInstruction),
          repeatedToolCounts: [...toolFingerprintCounts.values()].filter((count) => count >= 2),
        }, "Antigravity continuation payload");
        current = await this.fetchInteraction(key, "POST", {
          agent: ANTIGRAVITY_AGENT_ID,
          environment: "remote",
          input: continuationInput,
          tools: projectTools,
          previous_interaction_id: current.id ?? interactionId,
          background: true,
          store: true,
        }, undefined, undefined, deadline);
        await observe(current);
        continue;
      }
      const workflowInstruction = modificationTask
        ? requiredWorkflowInstruction(listedProjectPaths, readProjectPaths, proposalPrepared)
        : undefined;
      if (isTerminal(current.status) && workflowInstruction && workflowRecoveryCount < 2) {
        workflowRecoveryCount += 1;
        logger.info({
          provider: "antigravity",
          interactionId,
          previousInteractionId: current.id ?? interactionId,
          workflowRecoveryCount,
          workflowInstruction,
        }, "Antigravity enforced project workflow continuation");
        current = await this.fetchInteraction(key, "POST", {
          agent: ANTIGRAVITY_AGENT_ID,
          environment: "remote",
          input: `${ANTIGRAVITY_PROJECT_INSTRUCTIONS}\n${workflowInstruction}`,
          tools: projectTools,
          previous_interaction_id: current.id ?? interactionId,
          background: true,
          store: true,
        }, undefined, undefined, deadline);
        await observe(current);
        continue;
      }
      if (isTerminal(current.status) && workflowInstruction) {
        throw new GroqProviderError(
          "loop_detected",
          "Antigravity stopped because the modification workflow did not reach the required project operation.",
          false,
        );
      }
      if (isTerminal(current.status)) break;
      await delay(POLL_INTERVAL_MS);
      current = await this.fetchInteraction(key, "GET", undefined, current.id ?? interactionId, undefined, deadline);
      await observe(current);
    }

    const status = normalizeStatus(current.status);
    if (status === "failed" || status === "cancelled") {
      throw new GroqProviderError(
        "temporary_failure",
        redactSecrets(`Antigravity interaction ${status}: ${extractError(current) ?? "Google did not provide an error detail."}`),
        false,
      );
    }
    return {
      interactionId,
      agent: current.agent ?? ANTIGRAVITY_AGENT_ID,
      model: current.model,
      status,
      output: redactSecrets(extractOutput(current)),
      steps,
      statusTransitions,
      ...(current.usage ? { usage: toUsage(current.usage), rawUsage: current.usage } : {}),
    };
  }

  private async fetchInteraction(
    key: string,
    method: "GET" | "POST",
    body?: Record<string, unknown>,
    interactionId?: string,
    action?: string,
    deadlineAt?: number,
  ): Promise<InteractionResponse> {
    const controller = new AbortController();
    const remainingMs = deadlineAt == null ? REQUEST_TIMEOUT_MS : deadlineAt - Date.now();
    if (remainingMs <= 0) {
      throw new GroqProviderError("timeout", "The Antigravity session runtime limit was reached.", false);
    }
    const timeout = setTimeout(
      () => controller.abort(),
      Math.min(REQUEST_TIMEOUT_MS, Math.max(1, remainingMs)),
    );
    const endpoint = interactionId
      ? `${INTERACTIONS_URL}/${encodeURIComponent(interactionId)}${action ? `:${action}` : ""}`
      : INTERACTIONS_URL;
    try {
      const response = await fetch(endpoint, {
        method,
        headers: { "Content-Type": "application/json", Accept: "application/json", "x-goog-api-key": key },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });
      if (!response.ok) throw await toProviderError(response);
      return await response.json() as InteractionResponse;
    } catch (error) {
      if (error instanceof GroqProviderError) throw error;
      if (error instanceof DOMException && error.name === "AbortError") {
        throw new GroqProviderError("timeout", "The Antigravity request timed out.", true);
      }
      logger.warn({ provider: "antigravity", method, interactionId }, "Antigravity interaction request failed");
      throw new GroqProviderError("temporary_failure", "Antigravity is temporarily unavailable.", true);
    } finally {
      clearTimeout(timeout);
    }
  }

  private async cancelInteraction(key: string, interactionId: string): Promise<void> {
    try {
      await this.fetchInteraction(key, "POST", undefined, interactionId, "cancel", Date.now() + 5_000);
    } catch {
      // The local timeout remains authoritative even if cancellation is rejected by a preview API.
    }
  }
}

function normalizeTraceStep(interactionId: string, sequence: number, step: Record<string, unknown>): AntigravityTraceEvent {
  const rawType = typeof step.type === "string" ? step.type : "unknown";
  const type = rawType.includes("code_execution") ? "code_execution"
    : rawType.includes("google_search") ? "google_search"
      : rawType.includes("url_context") ? "url_context"
        : rawType === "function_call" ? "function_call"
          : rawType === "function_result" ? "function_result"
        : rawType.includes("thought") || rawType.includes("reason") ? "reasoning"
        : rawType === "model_output" || rawType === "text" || rawType === "output_text" || rawType === "assistant_message" ? "narration"
          : rawType === "final_output" ? "final_output"
            : "unknown";
  return {
    id: typeof step.id === "string" ? step.id : `${interactionId}-step-${sequence}`,
    interactionId,
    sequence,
    type,
    rawType,
    timestamp: typeof step.timestamp === "string" ? step.timestamp : new Date().toISOString(),
    summary: redactSecrets(summarizeStep(type, step)),
    rawContent: redactSecretsInObject(step.content ?? step),
    rawStep: redactSecretsInObject(step),
  };
}

function summarizeStep(type: AntigravityTraceStepType, step: Record<string, unknown>): string {
  const content = step.content ?? step.summary ?? step.arguments ?? step.result;
  const text = extractUserFacingText(content);
  if (type === "code_execution") return `Executed code${text ? `: ${text.slice(0, 180)}` : ""}`;
  if (type === "google_search") return `Searched the web${text ? `: ${text.slice(0, 180)}` : ""}`;
  if (type === "url_context") return `Fetched URL context${text ? `: ${text.slice(0, 180)}` : ""}`;
  if (type === "function_call") return `Called project tool${typeof step.name === "string" ? `: ${step.name}` : ""}`;
  if (type === "function_result") return `Project tool returned${typeof step.name === "string" ? `: ${step.name}` : ""}`;
  if (type === "final_output") return "Produced the final answer.";
  if (type === "narration") return text.slice(0, 900);
  return text ? `Reasoning: ${text.slice(0, 180)}` : "Reasoned about the task.";
}

function extractFunctionCalls(response: InteractionResponse, handled: Set<string>): AntigravityFunctionCall[] {
  const steps = [...(Array.isArray(response.steps) ? response.steps : []), ...(Array.isArray(response.outputs) ? response.outputs : [])];
  return steps.flatMap((rawStep) => {
    if (!rawStep || typeof rawStep !== "object") return [];
    const step = rawStep as Record<string, unknown>;
    if (step.type !== "function_call" || typeof step.name !== "string") return [];
    const callId = typeof step.id === "string" ? step.id : `${step.name}:${JSON.stringify(step.arguments ?? {})}`;
    if (handled.has(callId)) return [];
    const argumentsValue = step.arguments;
    const argumentsObject = argumentsValue && typeof argumentsValue === "object" && !Array.isArray(argumentsValue)
      ? argumentsValue as Record<string, unknown>
      : {};
    return [{ callId, name: step.name, arguments: argumentsObject }];
  });
}

function extractOutput(response: InteractionResponse): string {
  if (typeof response.output_text === "string") return response.output_text;
  if (typeof response.output === "string") return response.output;
  const candidates = [response.output, ...(Array.isArray(response.outputs) ? response.outputs : []), ...(Array.isArray(response.steps) ? response.steps : [])];
  return candidates
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    .map(extractUserFacingText)
    .filter(Boolean)
    .at(-1) ?? "";
}

function extractUserFacingText(value: unknown, depth = 0): string {
  if (depth > 4) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map((item) => extractUserFacingText(item, depth + 1)).filter(Boolean).join("\n");
  if (!value || typeof value !== "object") return "";
  const record = value as Record<string, unknown>;
  for (const key of ["text", "output_text", "content", "output"]) {
    const text = extractUserFacingText(record[key], depth + 1);
    if (text) return text;
  }
  return "";
}

function extractError(response: InteractionResponse): string | undefined {
  if (typeof response.error === "string") return response.error;
  if (response.error && typeof response.error === "object") {
    const message = (response.error as Record<string, unknown>).message;
    return typeof message === "string" ? message : JSON.stringify(response.error);
  }
  return undefined;
}

function normalizeStatus(value: string | undefined): AntigravityStatus {
  if (value === "completed" || value === "failed" || value === "cancelled" || value === "in_progress") return value;
  if (value === "running" || value === "pending" || value === "queued") return "in_progress";
  return "unknown";
}

function isTerminal(value: string | undefined): boolean {
  return ["completed", "failed", "cancelled"].includes(value ?? "");
}

function toUsage(usage: Record<string, unknown>): AiUsage | undefined {
  const inputTokens = numberFrom(usage, ["total_input_tokens", "input_tokens", "prompt_tokens", "inputTokenCount"]);
  const outputTokens = numberFrom(usage, ["total_output_tokens", "output_tokens", "completion_tokens", "outputTokenCount"]);
  const totalTokens = numberFrom(usage, ["total_tokens", "totalTokenCount"]);
  if (inputTokens == null && outputTokens == null && totalTokens == null) return undefined;
  const input = Math.max(0, Math.floor(inputTokens ?? 0));
  const output = Math.max(0, Math.floor(outputTokens ?? 0));
  return {
    inputTokens: input,
    outputTokens: output,
    totalTokens: Math.max(0, Math.floor(totalTokens ?? input + output)),
    exact: true,
  };
}

function numberFrom(value: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const candidate = value[key];
    if (typeof candidate === "number" && Number.isFinite(candidate)) return candidate;
  }
  return undefined;
}

function stableSerialize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableSerialize).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableSerialize(record[key])}`).join(",")}}`;
}

function normalizeToolArguments(name: string, argumentsValue: Record<string, unknown>): Record<string, unknown> {
  if (name === "list_project_files") {
    const directory = typeof argumentsValue.directory === "string"
      ? argumentsValue.directory.trim()
      : "";
    return { directory };
  }
  return argumentsValue;
}

function correctiveInstructionFor(name: string, result: Record<string, unknown>): string {
  if (name === "list_project_files" && result.ok === true && Array.isArray(result.files)) {
    const paths = result.files
      .filter((file): file is Record<string, unknown> => Boolean(file && typeof file === "object"))
      .map((file) => typeof file.path === "string" ? file.path : "")
      .filter(Boolean);
    return [
      "Correction: you repeated the same root listing.",
      `The listing is not empty; it returned these existing project files: ${paths.join(", ") || "(none)"}.`,
      "Do not call list_project_files again.",
      "Call read_project_file now for the relevant listed file(s), then reason about the requested modification.",
      "The isolated code_execution sandbox cannot see the selected project.",
    ].join(" ");
  }
  return [
    "Correction: you have repeated the same project tool call with the same result.",
    "Do not call that tool again.",
    "Use read_project_file now for the relevant project file(s), then reason about the requested modification.",
  ].join(" ");
}

function isModificationTask(input: string): boolean {
  return /\b(update|modify|change|improve|upgrade|refactor|fix|edit|enhance)\b/i.test(input);
}

function requiredWorkflowInstruction(
  listedProjectPaths: Set<string>,
  readProjectPaths: Set<string>,
  proposalPrepared: boolean,
): string | undefined {
  if (listedProjectPaths.size > 0 && readProjectPaths.size === 0) {
    return [
      "The modification task cannot finish yet.",
      `The authoritative listing contains: ${[...listedProjectPaths].join(", ")}.`,
      "Call read_project_file now for the relevant listed file(s).",
      "Do not call list_project_files again and do not provide a final answer yet.",
    ].join(" ");
  }
  if (readProjectPaths.size > 0 && !proposalPrepared) {
    return [
      "The modification task cannot finish yet.",
      `You read: ${[...readProjectPaths].join(", ")}.`,
      "Reason about the requested change, then call propose_file_change with complete new_content and a description.",
      "The proposal tool is approval-gated and does not write the file; do not provide a final answer before preparing the proposal.",
    ].join(" ");
  }
  return undefined;
}

function toInput(request: AiChatRequest): string {
  return request.messages.map((message) => `${message.role.toUpperCase()}: ${message.content}`).join("\n\n");
}

function toChatResponse(result: AntigravityInteractionResult, requestedModel: string): AiChatResponse {
  return {
    id: result.interactionId,
    model: result.model ?? requestedModel,
    content: result.output,
    provider: "antigravity",
    usage: result.usage,
    termination: { classification: result.status === "completed" ? "normal_completion" : "other" },
  };
}

async function toProviderError(response: Response): Promise<GroqProviderError> {
  const body = await response.text().catch(() => "");
  let detail = "";
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string } };
    detail = parsed.error?.message ?? "";
  } catch {
    detail = body;
  }
  const safeDetail = redactSecrets(detail).slice(0, 240);
  const retryAfterMs = parseRetryDelayMs(response.headers, body);
  if (
    response.status === 401 ||
    (response.status === 403 && !/(quota|rate limit|resource exhausted|capacity)/i.test(detail)) ||
    /API_KEY_INVALID|INVALID_API_KEY/i.test(body)
  ) {
    return new GroqProviderError("invalid_configuration", "Antigravity provider configuration is invalid.", false, response.status, safeDetail);
  }
  if (response.status === 429 || (response.status === 403 && /(quota|rate limit|resource exhausted|capacity)/i.test(detail))) {
    return new GroqProviderError("rate_limited", "Antigravity is rate limited.", true, response.status, safeDetail, retryAfterMs);
  }
  if (response.status === 408 || response.status >= 500) return new GroqProviderError("temporary_failure", "Antigravity is temporarily unavailable.", true, response.status, safeDetail);
  return new GroqProviderError("provider_error", "Antigravity rejected the request.", false, response.status, safeDetail);
}

function requiredString(value: string | undefined, message: string): string {
  if (!value?.trim()) throw new GroqProviderError("provider_error", message, false);
  return value;
}

function maxRuntimeMs(): number {
  const configured = Number(process.env.ANTIGRAVITY_MAX_RUNTIME_MS);
  return Number.isFinite(configured)
    ? Math.max(MIN_MAX_RUNTIME_MS, Math.min(MAX_MAX_RUNTIME_MS, Math.floor(configured)))
    : DEFAULT_MAX_RUNTIME_MS;
}

function maxSteps(): number {
  const configured = Number(process.env.ANTIGRAVITY_MAX_STEPS);
  return Number.isFinite(configured)
    ? Math.max(MIN_MAX_STEPS, Math.min(MAX_MAX_STEPS, Math.floor(configured)))
    : DEFAULT_MAX_STEPS;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}