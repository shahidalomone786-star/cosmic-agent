import type { AiChatMessage, AiToolCall } from "./ai-provider";
import { GroqProviderError } from "./groq-provider";

export interface ParsedToolArgumentsResult {
  ok: boolean;
  args: Record<string, unknown>;
  recovered: boolean;
  serialized: string;
  rawArguments?: string;
  parseError?: string;
}

export interface NormalizedToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  serializedArguments: string;
  parseError?: string;
  rawArguments?: string;
  recovered?: boolean;
}

export interface ToolCallBatchNormalizationResult {
  calls: NormalizedToolCall[];
  dedupedCount: number;
  parallelSerialized: boolean;
}

function stableSortJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => stableSortJson(item));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = stableSortJson((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

export function canonicalSerializeArgs(args: Record<string, unknown>): string {
  try {
    return JSON.stringify(stableSortJson(args));
  } catch {
    return JSON.stringify(args);
  }
}

/**
 * Strips Gemma-specific quote wrappers (<|"|>), markdown code fences,
 * trailing commas, and unclosed trailing braces/brackets before failing.
 * Never silently turns unrecoverable malformed JSON into `{}`.
 */
export function parseAndRecoverToolArguments(
  rawArgs: unknown,
  toolName?: string,
): ParsedToolArgumentsResult {
  if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
    const obj = rawArgs as Record<string, unknown>;
    if (typeof obj.__parseError === "string" && obj.__parseError.trim()) {
      const rawStr = typeof obj.__rawArguments === "string" ? obj.__rawArguments : JSON.stringify(obj);
      return {
        ok: false,
        args: { __parseError: obj.__parseError, __rawArguments: rawStr },
        recovered: false,
        serialized: rawStr,
        rawArguments: rawStr,
        parseError: obj.__parseError,
      };
    }
    const serialized = JSON.stringify(obj);
    return {
      ok: true,
      args: obj,
      recovered: false,
      serialized,
    };
  }

  if (rawArgs === undefined || rawArgs === null || rawArgs === "") {
    return {
      ok: true,
      args: {},
      recovered: false,
      serialized: "{}",
    };
  }

  if (typeof rawArgs !== "string") {
    return {
      ok: false,
      args: {
        __parseError: `Tool '${toolName ?? "unknown"}' arguments must be a JSON object, received ${typeof rawArgs}.`,
        __rawArguments: String(rawArgs),
      },
      recovered: false,
      serialized: String(rawArgs),
      rawArguments: String(rawArgs),
      parseError: `Arguments must be a JSON object`,
    };
  }

  const trimmed = rawArgs.trim();
  if (!trimmed) {
    return {
      ok: true,
      args: {},
      recovered: false,
      serialized: "{}",
    };
  }

  const tryParseObject = (candidate: string): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return null;
    } catch {
      return null;
    }
  };

  // 1. Direct valid JSON
  const direct = tryParseObject(trimmed);
  if (direct) {
    return {
      ok: true,
      args: direct,
      recovered: false,
      serialized: JSON.stringify(direct),
    };
  }

  // 2. Recovery candidates (Gemma <|"|> delimiters, fenced blocks, trailing commas, unclosed braces)
  const candidates: string[] = [];

  // Gemma <|"|> delimiter substitution
  const deGemma = trimmed.replace(/<\|\s*"\s*\|>/g, '"');
  if (deGemma !== trimmed) {
    candidates.push(deGemma);
  }

  // Markdown fence strip
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(deGemma);
  if (fenceMatch && fenceMatch[1]) {
    candidates.push(fenceMatch[1].trim());
  }

  // Extract outermost JSON object slice
  const firstBrace = deGemma.indexOf("{");
  const lastBrace = deGemma.lastIndexOf("}");
  if (firstBrace >= 0) {
    const sliced =
      lastBrace > firstBrace
        ? deGemma.slice(firstBrace, lastBrace + 1)
        : deGemma.slice(firstBrace);
    candidates.push(sliced);
    // Remove trailing commas before closing brace/bracket
    candidates.push(sliced.replace(/,\s*([}\]])/g, "$1"));
  }

  // Try closing up to 3 unbalanced braces/brackets after stripping trailing commas
  const baseForBalance = candidates[candidates.length - 1] ?? deGemma;
  const cleanedTrailing = baseForBalance.replace(/,\s*([}\]])/g, "$1").replace(/,\s*$/, "");
  let openCurly = 0;
  let openSquare = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < cleanedTrailing.length; i += 1) {
    const ch = cleanedTrailing[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && inString) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === "{") openCurly += 1;
    else if (ch === "}") openCurly = Math.max(0, openCurly - 1);
    else if (ch === "[") openSquare += 1;
    else if (ch === "]") openSquare = Math.max(0, openSquare - 1);
  }
  if (!inString && (openCurly > 0 || openSquare > 0) && openCurly + openSquare <= 4) {
    candidates.push(
      `${cleanedTrailing}${"]".repeat(openSquare)}${"}".repeat(openCurly)}`,
    );
  }

  for (const candidate of candidates) {
    const parsed = tryParseObject(candidate);
    if (parsed) {
      return {
        ok: true,
        args: parsed,
        recovered: true,
        serialized: JSON.stringify(parsed),
      };
    }
  }

  const errorMessage = `Malformed JSON tool arguments for '${toolName ?? "unknown"}'; automatic recovery failed.`;
  return {
    ok: false,
    args: {
      __parseError: errorMessage,
      __rawArguments: trimmed.slice(0, 1200),
    },
    recovered: false,
    serialized: trimmed,
    rawArguments: trimmed,
    parseError: errorMessage,
  };
}

export function normalizeToolCallsForTurn(
  rawCalls: Array<{
    id?: string;
    name: string;
    arguments?: unknown;
  }>,
  options?: {
    supportsTools?: boolean;
    supportsParallelTools?: boolean;
    modelId?: string;
    turnPrefix?: string;
    deduplicateExact?: boolean;
  },
): ToolCallBatchNormalizationResult {
  if (rawCalls.length > 0 && options?.supportsTools === false) {
    throw new GroqProviderError(
      "provider_error",
      `Model "${options.modelId ?? "unknown"}" does not support native tool/function calling; refusing to simulate tool execution.`,
      false,
      400,
    );
  }

  const prefix = options?.turnPrefix ?? "call";
  const seenIds = new Set<string>();
  const seenSignatures = new Set<string>();
  const calls: NormalizedToolCall[] = [];
  let dedupedCount = 0;

  for (let i = 0; i < rawCalls.length; i += 1) {
    const item = rawCalls[i];
    const name = typeof item.name === "string" ? item.name.trim() : "";
    if (!name) continue;

    let id = typeof item.id === "string" && item.id.trim() ? item.id.trim() : `${prefix}-${i + 1}`;
    if (seenIds.has(id)) {
      let suffix = 2;
      while (seenIds.has(`${id}_${suffix}`)) suffix += 1;
      id = `${id}_${suffix}`;
    }
    seenIds.add(id);

    const parsed = parseAndRecoverToolArguments(item.arguments, name);
    const sig = parsed.ok
      ? `${name}:${canonicalSerializeArgs(parsed.args)}`
      : `${name}:RAW:${parsed.rawArguments ?? ""}`;

    if (options?.deduplicateExact !== false && seenSignatures.has(sig)) {
      dedupedCount += 1;
      continue;
    }
    seenSignatures.add(sig);

    calls.push({
      id,
      name,
      args: parsed.args,
      serializedArguments: parsed.serialized,
      ...(parsed.recovered ? { recovered: true } : {}),
      ...(parsed.parseError ? { parseError: parsed.parseError, rawArguments: parsed.rawArguments } : {}),
    });
  }

  return {
    calls,
    dedupedCount,
    parallelSerialized: options?.supportsParallelTools === false && calls.length > 1,
  };
}

function coerceScalarToolArg(value: unknown, schemaNode: Record<string, unknown> | undefined): unknown {
  if (!schemaNode || value === undefined || value === null) return value;
  const expected = typeof schemaNode.type === "string" ? schemaNode.type.toUpperCase() : "";
  if (expected === "INTEGER" && typeof value === "string") {
    const t = value.trim();
    if (/^-?\d+$/.test(t)) {
      const n = Number.parseInt(t, 10);
      if (Number.isSafeInteger(n)) return n;
    }
  } else if (expected === "NUMBER" && typeof value === "string") {
    const t = value.trim();
    if (t.length > 0) {
      const n = Number(t);
      if (Number.isFinite(n)) return n;
    }
  } else if (expected === "BOOLEAN" && typeof value === "string") {
    const l = value.trim().toLowerCase();
    if (l === "true") return true;
    if (l === "false") return false;
  }
  return value;
}

export function validateToolCallExecutionArgs(
  toolName: string,
  args: Record<string, unknown>,
  declarationParameters?: Record<string, unknown>,
): { valid: true; normalizedArgs: Record<string, unknown> } | { valid: false; code: string; error: string; rawArguments?: string } {
  if (typeof args.__parseError === "string" && args.__parseError.trim()) {
    return {
      valid: false,
      code: "INVALID_TOOL_ARGUMENTS",
      error: args.__parseError,
      ...(typeof args.__rawArguments === "string" ? { rawArguments: args.__rawArguments } : {}),
    };
  }

  const props =
    declarationParameters?.properties && typeof declarationParameters.properties === "object"
      ? (declarationParameters.properties as Record<string, Record<string, unknown>>)
      : undefined;
  const normalizedArgs: Record<string, unknown> = { ...args };
  if (props) {
    for (const [key, propSchema] of Object.entries(props)) {
      if (normalizedArgs[key] !== undefined) {
        normalizedArgs[key] = coerceScalarToolArg(normalizedArgs[key], propSchema);
      }
    }
  }

  const required = Array.isArray(declarationParameters?.required)
    ? declarationParameters.required.filter((r): r is string => typeof r === "string")
    : [];

  if (required.length > 0) {
    const missing = required.filter(
      (field) => normalizedArgs[field] === undefined || normalizedArgs[field] === null,
    );
    if (missing.length > 0) {
      return {
        valid: false,
        code: "MISSING_REQUIRED_ARGUMENT",
        error: `Tool '${toolName}' is missing required argument(s): ${missing.join(", ")}. Retry with valid JSON matching the tool parameter schema.`,
      };
    }
  }

  return { valid: true, normalizedArgs };
}

export function assertVisionCapabilityForMessages(input: {
  modelId: string;
  providerLabel: string;
  supportsVision?: boolean;
  messages: AiChatMessage[];
}): void {
  const hasImages = input.messages.some(
    (m) =>
      Array.isArray(m.parts) &&
      m.parts.some((part) => part.type === "image_base64" || part.type === "image_url"),
  );
  if (hasImages && input.supportsVision !== true) {
    throw new GroqProviderError(
      "provider_error",
      `Model "${input.modelId}" on ${input.providerLabel} does not support image or vision inputs (not verified for vision/image inputs).`,
      false,
      400,
    );
  }
}

export class StreamingToolCallAssembler {
  private readonly entries = new Map<number, { id: string; name: string; arguments: string }>();

  pushDelta(delta: {
    index?: number;
    id?: string;
    nameChunk?: string;
    argumentsChunk?: string;
  }): void {
    const index =
      typeof delta.index === "number" && Number.isInteger(delta.index) && delta.index >= 0
        ? delta.index
        : 0;
    const current = this.entries.get(index) ?? {
      id: `call-${index + 1}`,
      name: "",
      arguments: "",
    };
    if (typeof delta.id === "string" && delta.id.trim()) {
      current.id = delta.id.trim();
    }
    if (typeof delta.nameChunk === "string" && delta.nameChunk) {
      current.name += delta.nameChunk;
    }
    if (typeof delta.argumentsChunk === "string" && delta.argumentsChunk) {
      current.arguments += delta.argumentsChunk;
    }
    this.entries.set(index, current);
  }

  finalize(options?: {
    supportsTools?: boolean;
    supportsParallelTools?: boolean;
    modelId?: string;
  }): AiToolCall[] {
    const raw = [...this.entries.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, item]) => ({
        id: item.id,
        name: item.name,
        arguments: item.arguments,
      }));
    const normalized = normalizeToolCallsForTurn(raw, {
      supportsTools: options?.supportsTools,
      supportsParallelTools: options?.supportsParallelTools,
      modelId: options?.modelId,
      deduplicateExact: true,
    });
    return normalized.calls.map((c) => ({
      id: c.id,
      type: "function",
      function: {
        name: c.name,
        arguments: c.parseError ? JSON.stringify({ __parseError: c.parseError, __rawArguments: c.rawArguments }) : c.serializedArguments,
      },
    }));
  }
}
