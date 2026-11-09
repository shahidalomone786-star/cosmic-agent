import {
  AgentRuntime,
  type AgentModel,
  type AgentTool,
} from "@cline/agents";
import type { AgentMessage, AgentModelEvent } from "@cline/shared";
import type {
  AiChatMessage,
  AiChatRequest,
  AiProvider,
  AiToolDefinition,
} from "../ai/ai-provider";
import { redactIndependentAgentText } from "./security";
import { MAX_INDEPENDENT_AGENT_ITERATIONS } from "./types";

const SYSTEM_PROMPT = `You are Pix Agent, an autonomous coding agent working only inside the user's selected project workspace.
Inspect the project before changing it. Use the real workspace tools to list files, read relevant files, search source, make focused edits, re-read changed files, and run appropriate validation before reporting completion.
You may edit project files directly; this mode is independent of proposal, review, and approval flows. Use the terminal only through the provided bounded command tool. Never attempt to access paths outside the selected project or hidden credentials.
Use tool errors as observations: explain the failure to yourself internally, choose a reasonable correction or alternative, and retry only when useful. Stop after a bounded number of steps.
When finished, give a concise, accurate user-facing summary of completed changes and validation. Do not claim a tool, file change, or validation that did not actually happen. Do not reveal hidden chain-of-thought; concise action summaries are sufficient.`;

type Queue<T> = {
  push(value: T): void;
  close(): void;
  [Symbol.asyncIterator](): AsyncIterator<T>;
};

function createQueue<T>(): Queue<T> {
  const values: T[] = [];
  let closed = false;
  let resolveNext: (() => void) | undefined;
  return {
    push(value) {
      if (closed) return;
      values.push(value);
      resolveNext?.();
      resolveNext = undefined;
    },
    close() {
      closed = true;
      resolveNext?.();
      resolveNext = undefined;
    },
    async *[Symbol.asyncIterator]() {
      while (values.length || !closed) {
        if (values.length) {
          yield values.shift()!;
          continue;
        }
        await new Promise<void>((resolve) => {
          resolveNext = resolve;
        });
      }
    },
  };
}

function serializeToolOutput(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function toAiMessages(messages: readonly AgentMessage[]): AiChatMessage[] {
  const result: AiChatMessage[] = [];
  for (const message of messages) {
    const text = message.content
      .filter((part) => part.type === "text" || part.type === "file")
      .map((part) => part.type === "text" ? part.text : `${part.path}\n${part.content}`)
      .join("\n");
    if (message.role === "tool") {
      const results = message.content.filter((part) => part.type === "tool-result");
      if (results.length) {
        for (const part of results) {
          if (part.type === "tool-result") {
            result.push({
              role: "tool",
              name: part.toolName,
              toolCallId: part.toolCallId,
              content: redactIndependentAgentText(serializeToolOutput(part.output)),
            });
          }
        }
      } else {
        result.push({ role: "tool", content: redactIndependentAgentText(text) });
      }
      continue;
    }
    const toolCalls = message.content
      .filter((part) => part.type === "tool-call")
      .map((part) => part.type === "tool-call"
        ? {
            id: part.toolCallId,
            type: "function" as const,
            function: {
              name: part.toolName,
              arguments: JSON.stringify(part.input ?? {}),
            },
          }
        : undefined)
      .filter((part): part is NonNullable<typeof part> => Boolean(part));
    result.push({
      role: message.role,
      content: redactIndependentAgentText(text),
      ...(toolCalls.length ? { toolCalls } : {}),
    });
  }
  return result;
}

export function createProviderAgentModel(provider: AiProvider, modelId: string): AgentModel {
  return {
    stream(request) {
      const queue = createQueue<AgentModelEvent>();
      const chatRequest: AiChatRequest = {
        model: modelId,
        messages: [
          ...(request.systemPrompt
            ? [{ role: "system" as const, content: redactIndependentAgentText(request.systemPrompt) }]
            : []),
          ...toAiMessages(request.messages),
        ],
        temperature: 0.2,
        tools: request.tools.map((tool): AiToolDefinition => ({
          type: "function",
          function: {
            name: tool.name,
            description: tool.description,
            parameters: tool.inputSchema,
          },
        })),
        toolChoice: request.tools.length ? "auto" : "none",
        role: "manager",
        signal: request.signal,
      };
      let streamedText = "";
      let sawStream = false;
      const tailLength = 512;
      const run = provider.stream(chatRequest, (token) => {
        sawStream = true;
        streamedText += token;
        if (streamedText.length <= tailLength) return;
        const safeLength = streamedText.length - tailLength;
        const prefix = redactIndependentAgentText(streamedText.slice(0, safeLength));
        streamedText = streamedText.slice(safeLength);
        if (prefix) queue.push({ type: "text-delta", text: prefix });
      }).then((response) => {
        const finalText = response.content ?? "";
        if (!sawStream && finalText) {
          queue.push({ type: "text-delta", text: redactIndependentAgentText(finalText) });
        } else {
          const finalTail = redactIndependentAgentText(streamedText);
          if (finalTail) queue.push({ type: "text-delta", text: finalTail });
        }
        for (const [index, toolCall] of (response.toolCalls ?? []).entries()) {
          let input: unknown = {};
          try {
            input = JSON.parse(toolCall.function.arguments);
          } catch {
            input = undefined;
          }
          queue.push({
            type: "tool-call-delta",
            index,
            toolCallId: toolCall.id,
            toolName: toolCall.function.name,
            input,
            inputText: toolCall.function.arguments,
          });
        }
        if (response.usage) {
          queue.push({
            type: "usage",
            usage: {
              inputTokens: response.usage.inputTokens,
              outputTokens: response.usage.outputTokens,
            },
          });
        }
        queue.push({
          type: "finish",
          reason: response.toolCalls?.length
            ? "tool-calls"
            : response.termination?.classification === "max_tokens"
              ? "max-tokens"
              : response.termination?.classification === "safety_block"
                ? "content-filter"
                : "stop",
        });
      }).catch((error: unknown) => {
        const message = redactIndependentAgentText(error instanceof Error ? error.message : String(error));
        queue.push({
          type: "finish",
          reason: request.signal?.aborted ? "aborted" : "error",
          error: message.slice(0, 1200) || "The model request failed.",
          errorRetryable: /rate.?limit|temporar|timeout|network|unavailable|5\d\d/i.test(message),
        });
      }).finally(() => queue.close());

      void run;
      return queue;
    },
  };
}

export function createIndependentAgentRuntime(input: {
  sessionId: string;
  userId: string;
  modelId: string;
  provider: AiProvider;
  tools: AgentTool[];
  initialMessages?: readonly AgentMessage[];
}): AgentRuntime {
  const runtime = new AgentRuntime({
    sessionId: input.sessionId,
    conversationId: input.sessionId,
    agentId: `pix-agent-${input.sessionId}`,
    distinctId: input.userId,
    clientName: "pix-cosmic-agent",
    systemPrompt: SYSTEM_PROMPT,
    model: createProviderAgentModel(input.provider, input.modelId),
    messageModelInfo: { id: input.modelId, provider: input.provider.id },
    tools: input.tools,
    initialMessages: input.initialMessages,
    maxIterations: MAX_INDEPENDENT_AGENT_ITERATIONS,
    toolExecution: "sequential",
    toolPolicies: Object.fromEntries(input.tools.map((tool) => [
      tool.name,
      { enabled: true, autoApprove: true },
    ])),
    toolContextMetadata: {
      workspaceUserId: input.userId,
      executionBoundary: "selected-workspace",
    },
  });
  return runtime;
}

