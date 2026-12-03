import {
  DEFAULT_WORKHORSE_MODEL_ID,
  GEMMA_4_TPM_SAFE_THRESHOLD,
  estimateGeminiPayloadTokens,
  getFreeCodingModel,
  getSameTierFallbackModels,
  sanitizeGenerationConfigForModel,
  type GeminiThinkingOptions,
} from "@workspace/api-zod";
import { GroqProviderError } from "../ai/groq-provider";
import type { KeyAttemptMetadata } from "../ai/groq-key-manager";
import { recordProviderMetric } from "../ai/provider-metrics";
import { parseRetryDelayMs } from "../keys/key-validator";
import {
  acquireKeyLease,
  resolveKeySource,
  UserKeysExhaustedError,
  type KeyManagerLike,
} from "../keys/user-key-pool";
import { logger } from "../lib/logger";
import {
  redactSecrets,
  redactSecretsInObject,
  runWithRedactedSecrets,
} from "../lib/redact-secrets";
import type {
  ErenModelClient,
  ErenModelTransition,
  ErenModelTurnResponse,
  ErenWebSearchResult,
  GeminiContent,
  GeminiPart,
} from "./eren-types";

const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/models";
const REQUEST_TIMEOUT_MS = 45_000;
const MAX_ATTEMPTS = 12;
const DEFAULT_SINGLE_KEY_RETRY_LIMIT = 3;
const RETRY_BASE_DELAY_MS = 25;
const RETRY_MAX_DELAY_MS = 500;
const MAX_INLINE_RETRY_AFTER_MS = 2_000;

export function stripLeakedReasoningPrefixes(
  text: string,
  options?: { hasFunctionCalls?: boolean },
): string {
  if (!text) return "";
  let cleaned = text
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/<thought\b[^>]*>[\s\S]*?<\/thought>/gi, "")
    .replace(/<thought\b[^>]*>[\s\S]*$/gi, "")
    .trim();

  if (!cleaned) return "";

  const reasoningHeaderRe =
    /^(?:thought|thinking\s+process|internal\s+reasoning)\s*(?::\s*|\r?\n)([\s\S]*)$/i;
  const scratchpadCueRe =
    /^(?:let\s+me|i\s+should|i\s+will|i['’]ll|first\b|checking\b|thinking\b|wait\b|okay\b|ok\b|we\s+need\s+to|the\s+user\b|step\s+\d+:)/i;

  for (let pass = 0; pass < 4; pass += 1) {
    const leakedHeaderMatch = cleaned.match(reasoningHeaderRe);
    if (!leakedHeaderMatch) break;
    const rest = (leakedHeaderMatch[1] ?? "").trim();
    if (!rest) return "";

    if (options?.hasFunctionCalls) {
      const paragraphBreak = rest.search(/\r?\n\s*\r?\n/);
      if (paragraphBreak === -1) return "";
      cleaned = rest.slice(paragraphBreak).trim();
      continue;
    }

    const paragraphBreak = rest.search(/\r?\n\s*\r?\n/);
    if (paragraphBreak !== -1) {
      const firstPara = rest.slice(0, paragraphBreak).trim();
      const afterPara = rest.slice(paragraphBreak).trim();
      if (afterPara && firstPara.length > 0) {
        cleaned = afterPara;
        continue;
      }
    }

    // Handle single-newline separated reasoning line followed by real user summary line(s)
    const lines = rest.split(/\r?\n/);
    if (lines.length > 1) {
      let dropIdx = 0;
      while (dropIdx < lines.length - 1 && scratchpadCueRe.test(lines[dropIdx]!.trim())) {
        dropIdx += 1;
      }
      if (dropIdx > 0) {
        const remaining = lines.slice(dropIdx);
        if (remaining.every((l) => !l.trim() || scratchpadCueRe.test(l.trim()))) {
          return "";
        }
        cleaned = remaining.join("\n").trim();
        continue;
      }
    }

    // Single unseparated line (or unseparated lines with no scratchpad->summary boundary) after a `thought` header is leaked internal reasoning
    return "";
  }

  // Also strip any trailing/embedded paragraph that begins with an explicit `thought\n` header
  const embeddedThoughtIdx = cleaned.search(
    /\r?\n\s*\r?\n\s*(?:thought|thinking\s+process|internal\s+reasoning)\s*(?::|\r?\n)/i,
  );
  if (embeddedThoughtIdx !== -1) {
    cleaned = cleaned.slice(0, embeddedThoughtIdx).trim();
  }

  if (/^(?:thought|thinking\s+process|internal\s+reasoning)\b\s*(?::|\r?\n|$)/i.test(cleaned)) {
    return "";
  }

  return cleaned;
}

export function sanitizeUserFacingModelText(
  parts: GeminiPart[],
  options?: { hasFunctionCalls?: boolean },
): string {
  const safeSegments: string[] = [];
  for (const part of parts) {
    if (!part || part.thought || typeof part.text !== "string") continue;
    const stripped = stripLeakedReasoningPrefixes(part.text, options);
    if (stripped) safeSegments.push(stripped);
  }
  return safeSegments.join("\n").trim();
}

export function computeJitteredBackoffDelayMs(input: {
  attempt: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  retryAfterMs?: number;
}): number {
  const base = Math.max(1, Math.floor(input.baseDelayMs ?? RETRY_BASE_DELAY_MS));
  const max = Math.max(base, Math.floor(input.maxDelayMs ?? RETRY_MAX_DELAY_MS));
  const exp = Math.min(max, base * 2 ** Math.max(0, input.attempt));
  const jitterFactor = 0.75 + Math.random() * 0.5;
  const jittered = Math.min(max, Math.max(1, Math.round(exp * jitterFactor)));
  if (
    typeof input.retryAfterMs === "number" &&
    Number.isFinite(input.retryAfterMs) &&
    input.retryAfterMs > 0
  ) {
    const retryCap = input.maxDelayMs !== undefined ? max : Math.max(max, MAX_INLINE_RETRY_AFTER_MS);
    return Math.min(retryCap, Math.max(jittered, Math.ceil(input.retryAfterMs)));
  }
  return jittered;
}

interface RawGeminiGenerateContentResponse {
  responseId?: string;
  modelVersion?: string;
  candidates?: Array<{
    content?: {
      role?: string;
      parts?: GeminiPart[];
    };
    groundingMetadata?: {
      groundingChunks?: Array<{
        web?: {
          uri?: string;
          title?: string;
        };
      }>;
    };
    finishReason?: string;
    finishMessage?: string;
  }>;
  promptFeedback?: {
    blockReason?: string;
  };
  usageMetadata?: {
    promptTokenCount?: number;
    cachedContentTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
  };
}

export interface PreparedErenModelRequest {
  requestedModel: string;
  effectiveModel: string;
  apiModelId: string;
  contents: GeminiContent[];
  generationConfig?: Record<string, unknown>;
  compacted: boolean;
  escalation?: ErenModelTransition;
}

export function isGemmaModel(modelId: string): boolean {
  const lower = modelId.trim().toLowerCase();
  if (!lower) return false;
  if (lower.includes("gemma")) return true;
  const spec = getFreeCodingModel(modelId);
  return spec?.family === "gemma-4";
}

function summarizeToolResponseForGemma(
  name: string,
  response: Record<string, unknown> | undefined,
  maxSnippetChars: number,
): Record<string, unknown> {
  if (!response || typeof response !== "object") {
    return { stub: true, summary: `[compacted ${name} output]` };
  }
  const compact: Record<string, unknown> = { compacted: true };
  for (const key of ["ok", "path", "from", "to", "exitCode", "status", "totalLines", "count", "error", "message"]) {
    if (response[key] !== undefined) {
      const val = response[key];
      compact[key] =
        typeof val === "string" && val.length > 220
          ? `${val.slice(0, 220)}…`
          : val;
    }
  }
  const bodyKey =
    typeof response.content === "string"
      ? "content"
      : typeof response.stdout === "string"
        ? "stdout"
        : typeof response.stderr === "string"
          ? "stderr"
          : typeof response.output === "string"
            ? "output"
            : typeof response.summary === "string"
              ? "summary"
              : undefined;
  if (bodyKey && typeof response[bodyKey] === "string") {
    const raw = response[bodyKey] as string;
    if (raw.length <= maxSnippetChars) {
      compact[bodyKey] = raw;
    } else {
      const head = Math.max(80, Math.floor(maxSnippetChars * 0.65));
      const tail = Math.max(40, maxSnippetChars - head);
      compact[bodyKey] = `${raw.slice(0, head)}\n... [${raw.length - head - tail} chars omitted for Gemma TPM budget] ...\n${raw.slice(-tail)}`;
    }
  } else if (Array.isArray(response.files)) {
    const files = response.files.slice(0, 20);
    compact.files = files;
    if (response.files.length > 20) {
      compact.truncatedFilesCount = response.files.length - 20;
    }
  } else if (Array.isArray(response.matches)) {
    compact.matches = response.matches.slice(0, 12);
    if (response.matches.length > 12) {
      compact.truncatedMatchesCount = response.matches.length - 12;
    }
  }
  if (Object.keys(compact).length <= 1) {
    compact.summary = `[compacted ${name} output for 16K TPM guard]`;
  }
  return compact;
}

function capLatestTurnForGemmaTpm(
  turn: GeminiContent,
  maxTextChars: number,
  maxToolSnippetChars: number,
): GeminiContent {
  return {
    ...turn,
    parts: turn.parts.map((part) => {
      if (part.inlineData) {
        return { text: "[omitted image attachment for 16K TPM guard]" };
      }
      if (part.functionResponse) {
        return {
          functionResponse: {
            ...(part.functionResponse.id ? { id: part.functionResponse.id } : {}),
            name: part.functionResponse.name,
            response: summarizeToolResponseForGemma(
              part.functionResponse.name,
              part.functionResponse.response as Record<string, unknown> | undefined,
              maxToolSnippetChars,
            ),
          },
        };
      }
      if (typeof part.text === "string" && part.text.length > maxTextChars) {
        const head = Math.floor(maxTextChars * 0.7);
        const tail = Math.max(80, maxTextChars - head);
        return {
          ...part,
          text: `${part.text.slice(0, head)}\n... [${part.text.length - head - tail} chars omitted for Gemma TPM guard] ...\n${part.text.slice(-tail)}`,
        };
      }
      return part;
    }),
  };
}

/**
 * Safely compacts multi-turn conversation history for Gemma's 16K TPM budget while
 * strictly preserving alternating user/model roles and keeping every functionResponse
 * paired with its preceding model functionCall (preventing HTTP 400 invalid turn errors).
 */
export function compactContentsForTpmLimit(
  contents: GeminiContent[],
  options?: {
    maxTailPairs?: number;
    olderSnippetChars?: number;
    latestTextChars?: number;
    latestToolSnippetChars?: number;
  },
): GeminiContent[] {
  const cloned = structuredClone(contents);
  if (cloned.length === 0) return cloned;

  const olderSnippetChars = options?.olderSnippetChars ?? 320;
  const preserveFromIdx = Math.max(0, cloned.length - 1);

  for (let i = 0; i < preserveFromIdx; i += 1) {
    const turn = cloned[i]!;
    turn.parts = turn.parts.map((part) => {
      if (part.inlineData) {
        return { text: "[omitted earlier image attachment for 16K TPM guard]" };
      }
      if (part.functionResponse) {
        return {
          functionResponse: {
            ...(part.functionResponse.id ? { id: part.functionResponse.id } : {}),
            name: part.functionResponse.name,
            response: summarizeToolResponseForGemma(
              part.functionResponse.name,
              part.functionResponse.response as Record<string, unknown> | undefined,
              olderSnippetChars,
            ),
          },
        };
      }
      if (typeof part.text === "string") {
        const limit = i === 0 ? 1_600 : 480;
        if (part.text.length > limit) {
          return {
            ...part,
            text: `${part.text.slice(0, limit)}... [compacted for 16K TPM guard]`,
          };
        }
      }
      return part;
    });
  }

  if (options?.latestTextChars || options?.latestToolSnippetChars) {
    cloned[cloned.length - 1] = capLatestTurnForGemmaTpm(
      cloned[cloned.length - 1]!,
      options.latestTextChars ?? 4_000,
      options.latestToolSnippetChars ?? 3_200,
    );
  }

  const maxTailPairs = Math.max(1, options?.maxTailPairs ?? 2);
  // Keep turn 0 (initial user prompt) + up to maxTailPairs complete (model, user) pairs.
  // Each pair is 2 turns: [model, user], so 1 + maxTailPairs * 2 turns total.
  const maxAllowedTurns = 1 + maxTailPairs * 2;
  if (cloned.length > maxAllowedTurns) {
    const firstTurn = cloned[0]!;
    // Find a valid tail start index that begins on a 'model' turn (preserving role alternation
    // with turn 0 'user' and keeping every subsequent user functionResponse paired with its model functionCall).
    let tailStart = Math.max(1, cloned.length - maxTailPairs * 2);
    while (tailStart < cloned.length && cloned[tailStart]?.role !== "model") {
      tailStart += 1;
    }
    if (tailStart < cloned.length) {
      const mergedFirst: GeminiContent = {
        role: firstTurn.role,
        parts: [
          ...firstTurn.parts,
          { text: `\n[Note: ${tailStart - 1} earlier intermediate turn(s) compacted to stay within Gemma 16K TPM budget.]` },
        ],
      };
      return [mergedFirst, ...cloned.slice(tailStart)];
    }
  }

  return cloned;
}

function getDeclaredToolNameSet(
  tools: Array<{ functionDeclarations: unknown[] }>,
): Set<string> {
  const names = new Set<string>();
  for (const group of tools ?? []) {
    for (const decl of group?.functionDeclarations ?? []) {
      const name = (decl as { name?: unknown } | null)?.name;
      if (typeof name === "string" && name.trim()) {
        names.add(name.trim());
      }
    }
  }
  return names;
}

function parseGemmaKeyValueArgs(rawArgs: string): Record<string, unknown> | null {
  const trimmed = rawArgs.trim();
  if (!trimmed) return {};
  // Replace Gemma 4's <|"|> string delimiters with standard JSON quotes before parsing
  const normalized = trimmed.replaceAll('<|"|>', '"');
  try {
    const parsed = JSON.parse(normalized);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Try quoting unquoted object keys (Gemma 4 native format: {path:"src/app.ts",limit:20})
    try {
      const jsonified = normalized.replace(
        /([{,]\s*)([a-zA-Z_][a-zA-Z0-9_]*)(\s*:)/g,
        '$1"$2"$3',
      );
      const parsed = JSON.parse(jsonified);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Fallback parser for Gemma models when a turn accidentally emits a raw tool-call token
 * (`<|tool_call>call:name{...}<tool_call|>`) or fenced JSON tool invocation in plain text
 * instead of a native `functionCall` part. Strictly validates tool names against the
 * declared tools for this turn.
 */
export function normalizeGemmaTextToolCalls(
  parts: GeminiPart[],
  tools: Array<{ functionDeclarations: unknown[] }>,
): GeminiPart[] {
  const hasNativeCall = parts.some(
    (p) => Boolean(p.functionCall && typeof p.functionCall.name === "string"),
  );
  if (hasNativeCall) return parts;

  const declaredNames = getDeclaredToolNameSet(tools);
  if (declaredNames.size === 0) return parts;

  const extractedCalls: GeminiPart[] = [];
  const nextParts: GeminiPart[] = [];

  for (const part of parts) {
    if (part.thought || typeof part.text !== "string" || !part.text.trim()) {
      nextParts.push(part);
      continue;
    }

    let text = part.text;

    // 1. Gemma 4 special-token tool call format: <|tool_call>call:tool_name{...}<tool_call|>
    const specialRegex = /<\|tool_call>\s*call:([a-zA-Z0-9_]+)\s*(\{[\s\S]*?\})\s*<tool_call\|>/g;
    text = text.replace(specialRegex, (full, rawName: string, rawArgs: string) => {
      const name = rawName.trim();
      if (!declaredNames.has(name)) return full;
      const args = parseGemmaKeyValueArgs(rawArgs);
      if (!args) return full;
      extractedCalls.push({ functionCall: { name, args } });
      return "";
    });

    // 2. Fenced tool_call / json block with {"name":"<declared>", "arguments"|"args":{...}}
    if (extractedCalls.length === 0) {
      const fencedRegex = /```(?:tool_call|json)\s*\n?([\s\S]*?)```/gi;
      text = text.replace(fencedRegex, (full, body: string) => {
        try {
          const parsed = JSON.parse(body.trim()) as unknown;
          const items = Array.isArray(parsed) ? parsed : [parsed];
          const matched: GeminiPart[] = [];
          for (const item of items) {
            if (!item || typeof item !== "object" || Array.isArray(item)) return full;
            const rec = item as Record<string, unknown>;
            const candidateName =
              typeof rec.name === "string"
                ? rec.name.trim()
                : typeof rec.tool === "string"
                  ? rec.tool.trim()
                  : "";
            if (!candidateName || !declaredNames.has(candidateName)) return full;
            const rawArgs = rec.arguments ?? rec.args ?? rec.parameters ?? {};
            if (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs)) {
              return full;
            }
            matched.push({
              functionCall: {
                name: candidateName,
                args: rawArgs as Record<string, unknown>,
              },
            });
          }
          if (matched.length > 0) {
            extractedCalls.push(...matched);
            return "";
          }
        } catch {
          // Leave untouched if not valid JSON tool invocation
        }
        return full;
      });
    }

    const cleaned = text.trim();
    if (cleaned) {
      nextParts.push({ ...part, text: cleaned });
    }
  }

  if (extractedCalls.length === 0) return parts;
  return [...nextParts, ...extractedCalls];
}

export function prepareErenModelRequest(input: {
  model: string;
  systemInstruction: string;
  tools: Array<{ functionDeclarations: unknown[] }>;
  contents: GeminiContent[];
  thinkingOptions?: GeminiThinkingOptions;
  responseMimeType?: string;
  temperature?: number;
  allowEscalation?: boolean;
}): PreparedErenModelRequest {
  const spec = getFreeCodingModel(input.model);
  const requestedModel = spec?.id ?? input.model;
  let effectiveModel = requestedModel;
  let contentsToSend = structuredClone(input.contents);
  let compacted = false;
  let escalation: ErenModelTransition | undefined;

  const isGemmaTpmLimited =
    (spec !== undefined && spec.tpm <= 16_000) ||
    requestedModel.toLowerCase().includes("gemma");

  if (isGemmaTpmLimited) {
    const initialEstimate = estimateGeminiPayloadTokens({
      systemInstruction: input.systemInstruction,
      tools: input.tools,
      contents: contentsToSend,
    });

    if (initialEstimate > GEMMA_4_TPM_SAFE_THRESHOLD) {
      // Progressive compaction passes keep Gemma on Gemma whenever feasible before escalating
      const passes: Array<Parameters<typeof compactContentsForTpmLimit>[1]> = [
        { maxTailPairs: 2, olderSnippetChars: 320 },
        { maxTailPairs: 1, olderSnippetChars: 180, latestTextChars: 5_000, latestToolSnippetChars: 4_000 },
        { maxTailPairs: 1, olderSnippetChars: 120, latestTextChars: 2_800, latestToolSnippetChars: 2_200 },
      ];

      let fitted = false;
      let lastEstimate = initialEstimate;
      for (const passOpts of passes) {
        const candidateContents = compactContentsForTpmLimit(contentsToSend, passOpts);
        const estimate = estimateGeminiPayloadTokens({
          systemInstruction: input.systemInstruction,
          tools: input.tools,
          contents: candidateContents,
        });
        lastEstimate = estimate;
        if (estimate <= GEMMA_4_TPM_SAFE_THRESHOLD) {
          contentsToSend = candidateContents;
          compacted = true;
          fitted = true;
          break;
        }
      }

      if (!fitted) {
        if (input.allowEscalation === false) {
          throw new GroqProviderError(
            "context_limit",
            `Payload (~${lastEstimate} tokens after compaction) exceeds ${spec?.displayName ?? requestedModel} 16K TPM safe threshold (${GEMMA_4_TPM_SAFE_THRESHOLD} tokens) and model escalation is disallowed by routing policy.`,
            false,
          );
        }
        effectiveModel = DEFAULT_WORKHORSE_MODEL_ID;
        contentsToSend = structuredClone(input.contents);
        escalation = {
          fromModel: requestedModel,
          toModel: DEFAULT_WORKHORSE_MODEL_ID,
          reason: `Payload (~${lastEstimate} tokens after compaction) exceeds ${spec?.displayName ?? requestedModel} 16K TPM safe threshold (${GEMMA_4_TPM_SAFE_THRESHOLD} tokens); escalated to ${DEFAULT_WORKHORSE_MODEL_ID}.`,
        };
      }
    }
  }

  const effectiveSpec = getFreeCodingModel(effectiveModel);
  const apiModelId = effectiveSpec?.apiModelId ?? effectiveModel;
  const hasTools =
    Array.isArray(input.tools) &&
    input.tools.some(
      (group) =>
        Array.isArray(group?.functionDeclarations) &&
        group.functionDeclarations.length > 0,
    );
  const effectiveTemperature =
    typeof input.temperature === "number"
      ? input.temperature
      : isGemmaModel(effectiveModel) && hasTools
        ? 0.2
        : undefined;
  const rawGenConfig: Record<string, unknown> | undefined =
    input.responseMimeType || typeof effectiveTemperature === "number"
      ? {
          ...(input.responseMimeType && !isGemmaModel(effectiveModel)
            ? { responseMimeType: input.responseMimeType }
            : {}),
          ...(typeof effectiveTemperature === "number"
            ? { temperature: effectiveTemperature }
            : {}),
        }
      : undefined;
  const generationConfig = sanitizeGenerationConfigForModel(
    effectiveModel,
    rawGenConfig,
    input.thinkingOptions,
  );

  return {
    requestedModel,
    effectiveModel,
    apiModelId,
    contents: contentsToSend,
    ...(generationConfig ? { generationConfig } : {}),
    compacted,
    ...(escalation ? { escalation } : {}),
  };
}

export function buildErenGeminiRequestBody(input: {
  systemInstruction: string;
  tools: Array<{ functionDeclarations: unknown[] }>;
  contents: GeminiContent[];
  generationConfig?: Record<string, unknown>;
  inlineSystemInstruction?: boolean;
}) {
  const hasTools =
    Array.isArray(input.tools) &&
    input.tools.some(
      (group) =>
        Array.isArray(group?.functionDeclarations) &&
        group.functionDeclarations.length > 0,
    );

  let contents = input.contents;
  let includeSystemField = Boolean(input.systemInstruction);
  if (input.inlineSystemInstruction && input.systemInstruction) {
    includeSystemField = false;
    const cloned = structuredClone(input.contents);
    const sysPrefix = `[SYSTEM INSTRUCTIONS]\n${input.systemInstruction}\n[/SYSTEM INSTRUCTIONS]\n\n`;
    if (cloned.length > 0 && cloned[0]!.role === "user") {
      cloned[0]!.parts = [{ text: sysPrefix }, ...cloned[0]!.parts];
    } else {
      cloned.unshift({ role: "user", parts: [{ text: sysPrefix }] });
    }
    contents = cloned;
  }

  return {
    ...(includeSystemField
      ? {
          systemInstruction: {
            parts: [{ text: input.systemInstruction }],
          },
        }
      : {}),
    ...(hasTools ? { tools: input.tools } : {}),
    contents,
    ...(input.generationConfig && Object.keys(input.generationConfig).length > 0
      ? { generationConfig: input.generationConfig }
      : {}),
  };
}

async function resolveActiveKeyManager(
  ownerId?: string,
  customManager?: KeyManagerLike,
): Promise<KeyManagerLike> {
  if (customManager) return customManager;
  return resolveKeySource(ownerId, "gemini");
}

export class ErenGeminiClient implements ErenModelClient {
  constructor(private readonly customKeyManager?: KeyManagerLike) {}

  async generateTurn(input: {
    model: string;
    systemInstruction: string;
    tools: Array<{ functionDeclarations: unknown[] }>;
    contents: GeminiContent[];
    deadlineAt: number;
    ownerId?: string;
    userId?: string;
    signal?: AbortSignal;
    thinkingOptions?: GeminiThinkingOptions;
    responseMimeType?: string;
    temperature?: number;
    allowModelFallback?: boolean;
    allowEscalation?: boolean;
    strictModelPolicy?: boolean;
    rateLimitBaseDelayMs?: number;
    rateLimitMaxDelayMs?: number;
    onNarrationChunk?: (chunk: string) => void;
  }): Promise<ErenModelTurnResponse> {
    const keyManager = await resolveActiveKeyManager(
      input.ownerId ?? input.userId,
      this.customKeyManager,
    );
    const configured = keyManager.getStatus().configured;
    if (configured === 0) {
      if (keyManager.isUserKeyPool) {
        throw new UserKeysExhaustedError();
      }
      throw new GroqProviderError(
        "not_configured",
        "Gemini is not configured yet (no API keys available).",
      );
    }

    const allowEscalation =
      input.allowEscalation !== false && input.strictModelPolicy !== true;
    const allowFallback =
      input.allowModelFallback !== false && input.strictModelPolicy !== true;

    const prepared = prepareErenModelRequest({
      model: input.model,
      systemInstruction: input.systemInstruction,
      tools: input.tools,
      contents: input.contents,
      thinkingOptions: input.thinkingOptions,
      responseMimeType: input.responseMimeType,
      temperature: input.temperature,
      allowEscalation,
    });

    const candidateModels = allowFallback
      ? [
          prepared.effectiveModel,
          ...getSameTierFallbackModels(prepared.effectiveModel).map((m) => m.id),
        ]
      : [prepared.effectiveModel];

    const attemptLimit =
      configured === 1 ? DEFAULT_SINGLE_KEY_RETRY_LIMIT : Math.min(configured, MAX_ATTEMPTS);
    let lastError: GroqProviderError | undefined;
    let lastRateLimitError: GroqProviderError | undefined;
    let sawRateLimitOrCooldown = false;
    let maxCooldownRetryAfterMs = 0;
    let totalAttemptsMade = 0;
    let failedAttempts = 0;
    const retryDelaysMs: number[] = [];

    for (let modelIdx = 0; modelIdx < candidateModels.length; modelIdx += 1) {
      const candidateModelId = candidateModels[modelIdx]!;
      const candidateSpec = getFreeCodingModel(candidateModelId);
      const apiModelId = candidateSpec?.apiModelId ?? candidateModelId;
      const hasTools =
        Array.isArray(input.tools) &&
        input.tools.some(
          (group) =>
            Array.isArray(group?.functionDeclarations) &&
            group.functionDeclarations.length > 0,
        );
      const effectiveTemp =
        typeof input.temperature === "number"
          ? input.temperature
          : isGemmaModel(candidateModelId) && hasTools
            ? 0.2
            : undefined;
      const rawGenConfig: Record<string, unknown> | undefined =
        input.responseMimeType || typeof effectiveTemp === "number"
          ? {
              ...(input.responseMimeType && !isGemmaModel(candidateModelId)
                ? { responseMimeType: input.responseMimeType }
                : {}),
              ...(typeof effectiveTemp === "number"
                ? { temperature: effectiveTemp }
                : {}),
            }
          : undefined;
      const generationConfig = sanitizeGenerationConfigForModel(
        candidateModelId,
        rawGenConfig,
        input.thinkingOptions,
      );

      let modelAttempted = false;
      let moveToNextModel = false;

      for (let attempt = 0; attempt < attemptLimit; attempt += 1) {
        if (input.signal?.aborted) {
          throw new DOMException("Eren session was cancelled.", "AbortError");
        }
        const remainingBeforeAttempt = input.deadlineAt - Date.now();
        if (remainingBeforeAttempt <= 0) {
          const timeoutErr = new GroqProviderError(
            "timeout",
            "Eren run exceeded its wall-clock deadline before calling the model.",
            false,
          ) as GroqProviderError & { failedAttempts?: number };
          timeoutErr.failedAttempts = failedAttempts;
          throw timeoutErr;
        }

        const lease = await acquireKeyLease(keyManager, candidateModelId);
        if (!lease) {
          sawRateLimitOrCooldown = true;
          const nextAvail = keyManager.getNextAvailableAt?.(candidateModelId);
          if (typeof nextAvail === "number" && nextAvail > Date.now()) {
            maxCooldownRetryAfterMs = Math.max(
              maxCooldownRetryAfterMs,
              nextAvail - Date.now(),
            );
          }
          moveToNextModel = true;
          break;
        }
        modelAttempted = true;
        totalAttemptsMade += 1;
        const attemptStartedAt = Date.now();
        const scrubbedOnChunk = input.onNarrationChunk
          ? (chunk: string) => input.onNarrationChunk?.(redactSecrets(chunk, [lease.secret]))
          : undefined;

        try {
          const raw = await runWithRedactedSecrets([lease.secret], () =>
            this.callStreamGenerateContent(lease.secret, {
              model: apiModelId,
              systemInstruction: input.systemInstruction,
              tools: input.tools,
              contents: prepared.contents,
              generationConfig,
              deadlineAt: input.deadlineAt,
              signal: input.signal,
              onNarrationChunk: scrubbedOnChunk,
            }),
          );
          const candidate = raw.candidates?.[0];
          const rawParts = candidate?.content?.parts;
          if (!Array.isArray(rawParts) || rawParts.length === 0) {
            throw new GroqProviderError(
              "incomplete_response",
              "Gemini returned an empty candidate parts array.",
              true,
            );
          }

          const promptTokens = Math.max(
            0,
            Math.floor(raw.usageMetadata?.promptTokenCount ?? 0),
          );
          const cachedTokens = Math.max(
            0,
            Math.floor(raw.usageMetadata?.cachedContentTokenCount ?? 0),
          );
          const outputTokens = Math.max(
            0,
            Math.floor(raw.usageMetadata?.candidatesTokenCount ?? 0),
          );
          const totalTokens = Math.max(
            0,
            Math.floor(
              raw.usageMetadata?.totalTokenCount ?? promptTokens + outputTokens,
            ),
          );

          const durationMs = Date.now() - attemptStartedAt;
          keyManager.markSuccess(
            lease.id,
            { category: "AVAILABLE", durationMs },
            candidateModelId,
            totalTokens,
          );
          recordProviderMetric({
            provider: "gemini",
            role: "manager",
            keySlot: lease.id,
            success: true,
            retryCount: attempt,
            rateLimited: false,
            approximateInputChars: JSON.stringify(prepared.contents).length,
            approximateOutputChars: JSON.stringify(rawParts).length,
            durationMs,
          });

          // Preserve the model's content parts structure while scrubbing leaked secrets
          // For Gemma models, also rescue any text-wrapped tool call into a native functionCall part.
          const normalizedRawParts = isGemmaModel(candidateModelId)
            ? normalizeGemmaTextToolCalls(rawParts, input.tools)
            : rawParts;
          const preservedParts: GeminiPart[] = redactSecretsInObject(
            structuredClone(normalizedRawParts),
            [lease.secret],
          );
          const fallback: ErenModelTransition | undefined =
            modelIdx > 0
              ? {
                  fromModel: prepared.effectiveModel,
                  toModel: candidateModelId,
                  reason:
                    lastError?.code === "model_unavailable"
                      ? `Model '${prepared.effectiveModel}' returned 404; switched to same-tier fallback '${candidateModelId}'.`
                      : `All available keys hit ${lastError?.code ?? "rate_limited"} on '${prepared.effectiveModel}'; switched to same-tier fallback '${candidateModelId}'.`,
                }
              : undefined;

          return {
            content: {
              role: "model",
              parts: preservedParts,
            },
            usage: {
              inputTokens: promptTokens,
              cachedTokens,
              outputTokens,
              totalTokens,
            },
            finishReason: candidate?.finishReason,
            modelVersion: raw.modelVersion ?? apiModelId,
            effectiveModel: candidateModelId,
            keyId: lease.id,
            keyLabel: lease.label,
            ...(failedAttempts > 0 ? { failedAttempts, recoveryCalls: failedAttempts } : {}),
            ...(retryDelaysMs.length > 0 ? { retryDelaysMs } : {}),
            ...(prepared.escalation ? { escalation: prepared.escalation } : {}),
            ...(fallback ? { fallback } : {}),
          };
        } catch (error) {
          if (error instanceof DOMException && error.name === "AbortError") {
            throw error;
          }
          failedAttempts += 1;
          const rawMsg =
            error instanceof Error ? error.message : "Gemini request failed.";
          lastError =
            error instanceof GroqProviderError
              ? new GroqProviderError(
                  error.code,
                  redactSecrets(error.message, [lease.secret]),
                  error.retryable,
                  error.httpStatus,
                  error.providerDetail
                    ? redactSecrets(error.providerDetail, [lease.secret])
                    : undefined,
                  error.retryAfterMs,
                )
              : new GroqProviderError(
                  "temporary_failure",
                  redactSecrets(rawMsg, [lease.secret]),
                  true,
                );
          const durationMs = Date.now() - attemptStartedAt;
          const metadata: KeyAttemptMetadata = {
            category: classifyFailure(lastError),
            httpStatus: lastError.httpStatus,
            durationMs,
          };
          logger.warn(
            {
              provider: "gemini",
              engine: "eren",
              keySlot: lease.id,
              model: candidateModelId,
              status: lastError.httpStatus,
              category: metadata.category,
              durationMs,
            },
            "Eren Gemini key attempt failed",
          );

          if (lastError.code === "invalid_configuration") {
            keyManager.markFailure(lease.id, true, metadata);
            if (configured <= 1 || attempt + 1 >= attemptLimit) {
              (lastError as GroqProviderError & { failedAttempts?: number }).failedAttempts = failedAttempts;
              throw lastError;
            }
            continue;
          }
          if (lastError.code === "model_unavailable") {
            keyManager.recordAttempt?.(lease.id, metadata);
            moveToNextModel = true;
            break;
          }

          const hasInlineRetry = attempt + 1 < attemptLimit;
          const canRetryInlineSingleKey =
            configured === 1 &&
            hasInlineRetry &&
            lastError.retryable &&
            (lastError.retryAfterMs == null || lastError.retryAfterMs <= MAX_INLINE_RETRY_AFTER_MS);

          if (canRetryInlineSingleKey) {
            if (lastError.code === "rate_limited") {
              sawRateLimitOrCooldown = true;
              lastRateLimitError = lastError;
              if (typeof lastError.retryAfterMs === "number" && lastError.retryAfterMs > 0) {
                maxCooldownRetryAfterMs = Math.max(maxCooldownRetryAfterMs, lastError.retryAfterMs);
              }
            }
            keyManager.recordAttempt?.(lease.id, metadata);
          } else if (lastError.code === "rate_limited") {
            sawRateLimitOrCooldown = true;
            lastRateLimitError = lastError;
            if (typeof lastError.retryAfterMs === "number" && lastError.retryAfterMs > 0) {
              maxCooldownRetryAfterMs = Math.max(maxCooldownRetryAfterMs, lastError.retryAfterMs);
            }
            keyManager.markRateLimited(
              lease.id,
              metadata,
              candidateModelId,
              lastError.retryAfterMs,
            );
          } else if (lastError.retryable) {
            keyManager.markFailure(lease.id, false, metadata);
          } else {
            keyManager.recordAttempt?.(lease.id, metadata);
          }

          if (lastError.code === "timeout" && Date.now() >= input.deadlineAt) {
            (lastError as GroqProviderError & { failedAttempts?: number }).failedAttempts = failedAttempts;
            throw lastError;
          }

          const keySpecificFailure =
            lastError.code === "rate_limited" ||
            lastError.retryable;
          if (!keySpecificFailure) {
            (lastError as GroqProviderError & { failedAttempts?: number }).failedAttempts = failedAttempts;
            throw lastError;
          }

          if (hasInlineRetry) {
            const delayMs = computeJitteredBackoffDelayMs({
              attempt,
              baseDelayMs: input.rateLimitBaseDelayMs ?? RETRY_BASE_DELAY_MS,
              ...(input.rateLimitMaxDelayMs !== undefined ? { maxDelayMs: input.rateLimitMaxDelayMs } : {}),
              retryAfterMs:
                lastError.retryAfterMs !== undefined
                  ? Math.min(lastError.retryAfterMs, MAX_INLINE_RETRY_AFTER_MS)
                  : undefined,
            });
            if (Date.now() + delayMs >= input.deadlineAt) {
              const timeoutErr = new GroqProviderError(
                "timeout",
                "Eren run exceeded its wall-clock deadline during provider retry.",
                false,
              ) as GroqProviderError & { failedAttempts?: number };
              timeoutErr.failedAttempts = failedAttempts;
              throw timeoutErr;
            }
            retryDelaysMs.push(delayMs);
            await sleepWithSignal(delayMs, input.signal);
          }
        }
      }

      const allowFallbackToNextModel =
        allowFallback &&
        (moveToNextModel ||
          lastError?.code === "rate_limited" ||
          lastError?.code === "model_unavailable" ||
          lastError?.code === "temporary_failure" ||
          !modelAttempted) &&
        modelIdx + 1 < candidateModels.length;

      if (!allowFallbackToNextModel) {
        break;
      }
    }

    const effectiveRetryAfterMs =
      maxCooldownRetryAfterMs > 0
        ? maxCooldownRetryAfterMs
        : lastRateLimitError?.retryAfterMs;

    if (
      keyManager.isUserKeyPool &&
      (!modelAttemptedAny(totalAttemptsMade, lastError) ||
        sawRateLimitOrCooldown ||
        lastError?.code === "rate_limited" ||
        lastError?.code === "invalid_configuration")
    ) {
      const exhaustedErr = new UserKeysExhaustedError(undefined, effectiveRetryAfterMs);
      exhaustedErr.failedAttempts = failedAttempts;
      throw exhaustedErr;
    }

    if (sawRateLimitOrCooldown) {
      const rateLimitErr =
        lastRateLimitError
          ? new GroqProviderError(
              "rate_limited",
              lastRateLimitError.message,
              true,
              lastRateLimitError.httpStatus,
              lastRateLimitError.providerDetail,
              effectiveRetryAfterMs ?? lastRateLimitError.retryAfterMs,
            )
          : new GroqProviderError(
              "rate_limited",
              `All configured Gemini keys are currently cooling down on '${prepared.effectiveModel}'.`,
              true,
              429,
              undefined,
              effectiveRetryAfterMs,
            );
      (rateLimitErr as GroqProviderError & { failedAttempts?: number }).failedAttempts = failedAttempts;
      throw rateLimitErr;
    }

    const finalErr =
      lastError ??
      new GroqProviderError(
        "temporary_failure",
        totalAttemptsMade > 0
          ? `All configured Gemini keys failed after ${totalAttemptsMade} attempt(s).`
          : "All configured Gemini keys are temporarily unavailable.",
        true,
      );
    (finalErr as GroqProviderError & { failedAttempts?: number }).failedAttempts = failedAttempts;
    throw finalErr;
  }

  async groundedSearch(input: {
    model: string;
    query: string;
    deadlineAt?: number;
    ownerId?: string;
    signal?: AbortSignal;
    allowModelFallback?: boolean;
  }): Promise<ErenWebSearchResult> {
    const keyManager = await resolveActiveKeyManager(
      input.ownerId,
      this.customKeyManager,
    );
    const configured = keyManager.getStatus().configured;
    if (configured === 0) {
      if (keyManager.isUserKeyPool) {
        throw new UserKeysExhaustedError();
      }
      throw new GroqProviderError(
        "not_configured",
        "Gemini is not configured yet (no API keys available).",
      );
    }

    const startSpec = getFreeCodingModel(input.model);
    const startModelId = startSpec?.id ?? input.model;
    const allowFallback = input.allowModelFallback !== false;
    const rawCandidates = allowFallback
      ? [
          startModelId,
          ...getSameTierFallbackModels(startModelId).map((m) => m.id),
          ...(startSpec?.tier === 3 || startModelId.toLowerCase().includes("gemma")
            ? [DEFAULT_WORKHORSE_MODEL_ID]
            : []),
        ]
      : [startModelId];
    const candidateModels = [...new Set(rawCandidates)];

    const startedAt = Date.now();
    const deadlineAt = input.deadlineAt ?? startedAt + 20_000;
    const attemptLimit =
      configured === 1 ? DEFAULT_SINGLE_KEY_RETRY_LIMIT : Math.min(configured, MAX_ATTEMPTS);
    let lastError: GroqProviderError | undefined;
    let lastRateLimitError: GroqProviderError | undefined;
    let sawRateLimitOrCooldown = false;
    let maxCooldownRetryAfterMs = 0;
    let totalAttemptsMade = 0;
    let failedAttempts = 0;

    for (let modelIdx = 0; modelIdx < candidateModels.length; modelIdx += 1) {
      const candidateModelId = candidateModels[modelIdx]!;
      const apiModelId = getFreeCodingModel(candidateModelId)?.apiModelId ?? candidateModelId;
      let moveToNextModel = false;
      let modelAttempted = false;

      for (let attempt = 0; attempt < attemptLimit; attempt += 1) {
        if (input.signal?.aborted) {
          throw new DOMException("Eren web_search was cancelled.", "AbortError");
        }
        const remainingMs = deadlineAt - Date.now();
        if (remainingMs <= 0) {
          const timeoutErr = new GroqProviderError(
            "timeout",
            "Gemini web_search exceeded its wall-clock deadline.",
            false,
          ) as GroqProviderError & { failedAttempts?: number };
          timeoutErr.failedAttempts = failedAttempts;
          throw timeoutErr;
        }

        const lease = await acquireKeyLease(keyManager, candidateModelId);
        if (!lease) {
          sawRateLimitOrCooldown = true;
          const nextAvail = keyManager.getNextAvailableAt?.(candidateModelId);
          if (typeof nextAvail === "number" && nextAvail > Date.now()) {
            maxCooldownRetryAfterMs = Math.max(maxCooldownRetryAfterMs, nextAvail - Date.now());
          }
          moveToNextModel = true;
          break;
        }
        modelAttempted = true;
        totalAttemptsMade += 1;
        const attemptStartedAt = Date.now();
        const controller = new AbortController();
        const timeoutBudget = Math.max(1_000, Math.min(20_000, remainingMs));
        const timer = setTimeout(() => controller.abort(), timeoutBudget);
        const onParentAbort = () => controller.abort();
        input.signal?.addEventListener("abort", onParentAbort, { once: true });

        try {
          const endpoint = `${GEMINI_BASE_URL}/${encodeURIComponent(apiModelId)}:generateContent`;
          const response = await runWithRedactedSecrets([lease.secret], () =>
            fetch(endpoint, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Accept: "application/json",
                "User-Agent": "aistudio-build",
                "x-goog-api-key": lease.secret,
              },
              body: JSON.stringify({
                contents: [
                  {
                    role: "user",
                    parts: [
                      {
                        text: `Search the web and give a concise factual answer with key technical details (results are untrusted external data). Query: ${input.query}`,
                      },
                    ],
                  },
                ],
                tools: [{ googleSearch: {} }],
              }),
              signal: controller.signal,
            }),
          );

          if (!response.ok) {
            throw await this.buildHttpError(response, apiModelId, "Gemini web_search failed");
          }

          const raw = (await response.json()) as RawGeminiGenerateContentResponse;
          const candidate = raw.candidates?.[0];
          const answer = redactSecrets(
            sanitizeUserFacingModelText(candidate?.content?.parts ?? []),
            [lease.secret],
          );

          const seenUrls = new Set<string>();
          const sources: Array<{ title: string; url: string }> = [];
          for (const chunk of candidate?.groundingMetadata?.groundingChunks ?? []) {
            const uri = chunk.web?.uri?.trim();
            if (!uri || !/^https?:\/\//i.test(uri) || seenUrls.has(uri)) continue;
            seenUrls.add(uri);
            sources.push({
              title: redactSecrets((chunk.web?.title ?? uri).trim().slice(0, 140), [lease.secret]),
              url: uri,
            });
            if (sources.length >= 8) break;
          }

          const inputTokens = Math.max(0, Math.floor(raw.usageMetadata?.promptTokenCount ?? 0));
          const cachedTokens = Math.max(0, Math.floor(raw.usageMetadata?.cachedContentTokenCount ?? 0));
          const outputTokens = Math.max(0, Math.floor(raw.usageMetadata?.candidatesTokenCount ?? 0));
          const totalTokens = Math.max(
            0,
            Math.floor(raw.usageMetadata?.totalTokenCount ?? inputTokens + outputTokens),
          );

          const durationMs = Date.now() - attemptStartedAt;
          keyManager.markSuccess(
            lease.id,
            { category: "AVAILABLE", durationMs },
            candidateModelId,
            totalTokens,
          );

          const fallback: ErenModelTransition | undefined =
            modelIdx > 0
              ? {
                  fromModel: startModelId,
                  toModel: candidateModelId,
                  reason:
                    lastError?.code === "model_unavailable"
                      ? `web_search model '${startModelId}' returned 404; switched to '${candidateModelId}'.`
                      : `web_search switched from '${startModelId}' to '${candidateModelId}' after ${lastError?.code ?? "rate_limited"}.`,
                }
              : undefined;

          return {
            answer: answer || "No grounded summary returned.",
            sources,
            usage: { inputTokens, cachedTokens, outputTokens, totalTokens },
            effectiveModel: candidateModelId,
            keyId: lease.id,
            keyLabel: lease.label,
            ...(failedAttempts > 0 ? { failedAttempts } : {}),
            ...(fallback ? { fallback } : {}),
          };
        } catch (err) {
          if (input.signal?.aborted) {
            throw new DOMException("Eren web_search was cancelled.", "AbortError");
          }
          failedAttempts += 1;
          if (err instanceof DOMException && err.name === "AbortError") {
            lastError = new GroqProviderError(
              "timeout",
              Date.now() >= deadlineAt
                ? "Gemini web_search reached its deadline."
                : "Gemini web_search timed out.",
              Date.now() < deadlineAt,
            );
          } else {
            lastError =
              err instanceof GroqProviderError
                ? new GroqProviderError(
                    err.code,
                    redactSecrets(err.message, [lease.secret]),
                    err.retryable,
                    err.httpStatus,
                    err.providerDetail
                      ? redactSecrets(err.providerDetail, [lease.secret])
                      : undefined,
                    err.retryAfterMs,
                  )
                : new GroqProviderError(
                    "temporary_failure",
                    redactSecrets(
                      err instanceof Error ? err.message : "Gemini web_search failed.",
                      [lease.secret],
                    ),
                    true,
                  );
          }

          const durationMs = Date.now() - attemptStartedAt;
          const metadata: KeyAttemptMetadata = {
            category: classifyFailure(lastError),
            httpStatus: lastError.httpStatus,
            durationMs,
          };

          logger.warn(
            {
              provider: "gemini",
              engine: "eren_web_search",
              keySlot: lease.id,
              model: candidateModelId,
              status: lastError.httpStatus,
              category: metadata.category,
              durationMs,
            },
            "Eren web_search key attempt failed",
          );

          if (lastError.code === "invalid_configuration") {
            keyManager.markFailure(lease.id, true, metadata);
            if (configured <= 1 || attempt + 1 >= attemptLimit) {
              (lastError as GroqProviderError & { failedAttempts?: number }).failedAttempts = failedAttempts;
              throw lastError;
            }
            continue;
          }
          if (lastError.code === "model_unavailable") {
            keyManager.recordAttempt?.(lease.id, metadata);
            moveToNextModel = true;
            break;
          }

          const hasInlineRetry = attempt + 1 < attemptLimit;
          const canRetryInlineSingleKey =
            configured === 1 &&
            hasInlineRetry &&
            lastError.retryable &&
            (lastError.retryAfterMs == null || lastError.retryAfterMs <= MAX_INLINE_RETRY_AFTER_MS);

          if (canRetryInlineSingleKey) {
            if (lastError.code === "rate_limited") {
              sawRateLimitOrCooldown = true;
              lastRateLimitError = lastError;
              if (typeof lastError.retryAfterMs === "number" && lastError.retryAfterMs > 0) {
                maxCooldownRetryAfterMs = Math.max(maxCooldownRetryAfterMs, lastError.retryAfterMs);
              }
            }
            keyManager.recordAttempt?.(lease.id, metadata);
          } else if (lastError.code === "rate_limited") {
            sawRateLimitOrCooldown = true;
            lastRateLimitError = lastError;
            if (typeof lastError.retryAfterMs === "number" && lastError.retryAfterMs > 0) {
              maxCooldownRetryAfterMs = Math.max(maxCooldownRetryAfterMs, lastError.retryAfterMs);
            }
            keyManager.markRateLimited(
              lease.id,
              metadata,
              candidateModelId,
              lastError.retryAfterMs,
            );
          } else if (lastError.retryable) {
            keyManager.markFailure(lease.id, false, metadata);
          } else {
            keyManager.recordAttempt?.(lease.id, metadata);
            // If Gemma or unsupported model rejects googleSearch tool (HTTP 400 provider_error), fall back across candidates
            if (allowFallback && modelIdx + 1 < candidateModels.length) {
              moveToNextModel = true;
              break;
            }
          }

          if (lastError.code === "timeout" && Date.now() >= deadlineAt) {
            (lastError as GroqProviderError & { failedAttempts?: number }).failedAttempts = failedAttempts;
            throw lastError;
          }

          const keySpecificFailure =
            lastError.code === "rate_limited" ||
            lastError.retryable;
          if (!keySpecificFailure) {
            (lastError as GroqProviderError & { failedAttempts?: number }).failedAttempts = failedAttempts;
            throw lastError;
          }

          if (hasInlineRetry) {
            const delayMs = computeJitteredBackoffDelayMs({
              attempt,
              retryAfterMs:
                lastError.retryAfterMs !== undefined
                  ? Math.min(lastError.retryAfterMs, MAX_INLINE_RETRY_AFTER_MS)
                  : undefined,
            });
            if (Date.now() + delayMs < deadlineAt) {
              await sleepWithSignal(delayMs, input.signal);
            }
          }
        } finally {
          clearTimeout(timer);
          input.signal?.removeEventListener("abort", onParentAbort);
        }
      }

      const allowFallbackStep =
        allowFallback &&
        (moveToNextModel ||
          lastError?.code === "rate_limited" ||
          lastError?.code === "model_unavailable" ||
          lastError?.code === "temporary_failure" ||
          !modelAttempted) &&
        modelIdx + 1 < candidateModels.length;

      if (!allowFallbackStep) {
        break;
      }
    }

    const effectiveRetryAfterMs =
      maxCooldownRetryAfterMs > 0
        ? maxCooldownRetryAfterMs
        : lastRateLimitError?.retryAfterMs;

    if (
      keyManager.isUserKeyPool &&
      (!modelAttemptedAny(totalAttemptsMade, lastError) ||
        sawRateLimitOrCooldown ||
        lastError?.code === "rate_limited" ||
        lastError?.code === "invalid_configuration")
    ) {
      const exhaustedErr = new UserKeysExhaustedError(undefined, effectiveRetryAfterMs);
      exhaustedErr.failedAttempts = failedAttempts;
      throw exhaustedErr;
    }

    if (sawRateLimitOrCooldown && lastRateLimitError) {
      (lastRateLimitError as GroqProviderError & { failedAttempts?: number }).failedAttempts = failedAttempts;
      throw lastRateLimitError;
    }

    const finalErr =
      lastError ??
      new GroqProviderError(
        "temporary_failure",
        totalAttemptsMade > 0
          ? `All configured Gemini keys failed web_search after ${totalAttemptsMade} attempt(s).`
          : "No Gemini API key currently available for grounded search.",
        true,
      );
    (finalErr as GroqProviderError & { failedAttempts?: number }).failedAttempts = failedAttempts;
    throw finalErr;
  }

  private async buildHttpError(
    response: Response,
    modelId: string,
    defaultPrefix: string,
  ): Promise<GroqProviderError> {
    const text = await response.text().catch(() => "");
    let detail = "";
    try {
      const parsed = JSON.parse(text) as { error?: { message?: string } };
      detail = parsed.error?.message ?? "";
    } catch {
      detail = text;
    }
    const safeDetail = redactSecrets(
      detail.replace(/(?:key|token|secret|password)\s*[=:]\s*\S+/gi, "[redacted]"),
    ).slice(0, 240);
    const retryAfterMs = parseRetryDelayMs(response.headers, text);
    const isApiKeyInvalid = /API_KEY_INVALID|API key not valid/i.test(text);

    if (
      response.status === 401 ||
      isApiKeyInvalid ||
      (response.status === 403 &&
        !/(quota|rate limit|resource exhausted|capacity)/i.test(detail))
    ) {
      return new GroqProviderError(
        "invalid_configuration",
        "Gemini provider configuration is invalid.",
        false,
        response.status,
        safeDetail,
      );
    }
    if (response.status === 404) {
      return new GroqProviderError(
        "model_unavailable",
        `Gemini model '${modelId}' is unavailable.`,
        false,
        response.status,
        safeDetail,
      );
    }
    if (
      response.status === 429 ||
      (response.status === 403 &&
        /(quota|rate limit|resource exhausted|capacity)/i.test(detail))
    ) {
      return new GroqProviderError(
        "rate_limited",
        `Gemini rate limit exceeded (HTTP ${response.status})${safeDetail ? `: ${safeDetail}` : "."}`,
        true,
        response.status,
        safeDetail,
        retryAfterMs,
      );
    }
    if (response.status === 408 || response.status >= 500) {
      return new GroqProviderError(
        "temporary_failure",
        `Gemini is temporarily unavailable (HTTP ${response.status})${safeDetail ? `: ${safeDetail}` : "."}`,
        true,
        response.status,
        safeDetail,
        retryAfterMs,
      );
    }
    return new GroqProviderError(
      "provider_error",
      `${defaultPrefix} (HTTP ${response.status}): ${safeDetail || response.status}`,
      false,
      response.status,
      safeDetail,
    );
  }

  private async callStreamGenerateContent(
    apiKey: string,
    input: {
      model: string;
      systemInstruction: string;
      tools: Array<{ functionDeclarations: unknown[] }>;
      contents: GeminiContent[];
      generationConfig?: Record<string, unknown>;
      deadlineAt: number;
      signal?: AbortSignal;
      onNarrationChunk?: (chunk: string) => void;
    },
  ): Promise<RawGeminiGenerateContentResponse> {
    const remainingMs = input.deadlineAt - Date.now();
    if (remainingMs <= 0) {
      throw new GroqProviderError(
        "timeout",
        "Eren run reached its wall-clock deadline.",
        false,
      );
    }

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const armIdleTimer = () => {
      if (timer) clearTimeout(timer);
      const left = input.deadlineAt - Date.now();
      if (left <= 0) {
        controller.abort();
        return;
      }
      const budget = Math.min(REQUEST_TIMEOUT_MS, Math.max(1, left));
      timer = setTimeout(() => controller.abort(), budget);
    };
    armIdleTimer();
    const onParentAbort = () => controller.abort();
    input.signal?.addEventListener("abort", onParentAbort, { once: true });

    try {
      const endpoint = `${GEMINI_BASE_URL}/${encodeURIComponent(input.model)}:streamGenerateContent?alt=sse`;
      const doStreamFetch = async (inlineSystemInstruction: boolean) => {
        // Keep systemInstruction and tools identical at the start of every request; no artificial maxOutputTokens
        const requestBody = buildErenGeminiRequestBody({
          systemInstruction: input.systemInstruction,
          tools: input.tools,
          contents: input.contents,
          generationConfig: input.generationConfig,
          inlineSystemInstruction,
        });
        return fetch(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "text/event-stream, application/json",
            "User-Agent": "aistudio-build",
            "x-goog-api-key": apiKey,
          },
          body: JSON.stringify(requestBody),
          signal: controller.signal,
        });
      };

      let response = await doStreamFetch(false);

      if (!response.ok) {
        const httpErr = await this.buildHttpError(response, input.model, "Gemini rejected the request");
        // Older Gemma 3 models reject developer/systemInstruction with HTTP 400; fold into user turn and retry once.
        if (
          isGemmaModel(input.model) &&
          httpErr.httpStatus === 400 &&
          /developer instruction|system.?instruction/i.test(httpErr.providerDetail ?? httpErr.message)
        ) {
          response = await doStreamFetch(true);
          if (!response.ok) {
            throw await this.buildHttpError(response, input.model, "Gemini rejected the request");
          }
        } else {
          throw httpErr;
        }
      }

      const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
      if (contentType.includes("text/event-stream") || (!contentType.includes("application/json") && response.body)) {
        return await parseGeminiSseStream(response, {
          onNarrationChunk: input.onNarrationChunk,
          onActivity: armIdleTimer,
          signal: controller.signal,
        });
      }

      // Backward-compatible JSON response fallback (e.g. non-SSE proxy or JSON test double)
      const parsed = (await response.json()) as
        | RawGeminiGenerateContentResponse
        | RawGeminiGenerateContentResponse[];
      const chunks = Array.isArray(parsed) ? parsed : [parsed];
      const accumulator = createGeminiStreamAccumulator(input.onNarrationChunk);
      for (const chunk of chunks) {
        accumulator.pushChunk(chunk);
      }
      return accumulator.finalize();
    } catch (error) {
      if (input.signal?.aborted) {
        throw new DOMException("Eren session was cancelled.", "AbortError");
      }
      if (error instanceof GroqProviderError) throw error;
      if (error instanceof DOMException && error.name === "AbortError") {
        throw new GroqProviderError(
          "timeout",
          Date.now() >= input.deadlineAt
            ? "Eren run reached its wall-clock deadline."
            : "Gemini request timed out.",
          Date.now() < input.deadlineAt,
        );
      }
      throw new GroqProviderError(
        "temporary_failure",
        "Gemini is temporarily unavailable.",
        true,
      );
    } finally {
      if (timer) clearTimeout(timer);
      input.signal?.removeEventListener("abort", onParentAbort);
    }
  }
}

interface GeminiStreamAccumulator {
  pushChunk(chunk: RawGeminiGenerateContentResponse): void;
  finalize(): RawGeminiGenerateContentResponse;
}

function createGeminiStreamAccumulator(
  onNarrationChunk?: (chunk: string) => void,
): GeminiStreamAccumulator {
  const aggregatedParts: GeminiPart[] = [];
  let responseId: string | undefined;
  let modelVersion: string | undefined;
  let finishReason: string | undefined;
  let finishMessage: string | undefined;
  let promptFeedback: RawGeminiGenerateContentResponse["promptFeedback"];
  let usageMetadata: RawGeminiGenerateContentResponse["usageMetadata"];

  // Stream-level leak shield: buffers only while leading text could still be a
  // `<thought>...` or `thought\n` prefix, emitting normal prose chunks immediately.
  let streamHeaderResolved = false;
  let insideXmlThought = false;
  let skippingThoughtLinePrefix = false;
  let leadBuffer = "";

  const emitCleanChunk = (rawChunk: string) => {
    if (!onNarrationChunk || !rawChunk) return;
    let toProcess = `${leadBuffer}${rawChunk}`;
    leadBuffer = "";

    if (!streamHeaderResolved) {
      const trimmedLead = toProcess.trimStart().toLowerCase();
      if (!trimmedLead) {
        leadBuffer = toProcess;
        return;
      }
      const candidates = ["<thought", "thought\n", "thought\r", "thought:", "thinking process", "internal reasoning"];
      const couldMatchPrefix = candidates.some(
        (c) => c.startsWith(trimmedLead) || trimmedLead.startsWith(c),
      );
      if (couldMatchPrefix && trimmedLead.length < 24 && !trimmedLead.includes("\n") && !trimmedLead.includes(":")) {
        leadBuffer = toProcess;
        return;
      }
      streamHeaderResolved = true;
      if (/^\s*<thought\b/i.test(toProcess)) {
        insideXmlThought = true;
        toProcess = toProcess.replace(/^\s*<thought\b[^>]*>/i, "");
      } else if (/^\s*(?:thought|thinking\s+process|internal\s+reasoning)\s*(?::|\r?\n)/i.test(toProcess)) {
        skippingThoughtLinePrefix = true;
        toProcess = toProcess.replace(
          /^\s*(?:thought|thinking\s+process|internal\s+reasoning)\s*(?::|\r?\n)/i,
          "",
        );
      }
    }

    if (insideXmlThought) {
      const closeMatch = /<\/thought>/i.exec(toProcess);
      if (!closeMatch) return;
      insideXmlThought = false;
      toProcess = toProcess.slice(closeMatch.index + closeMatch[0].length);
    }

    if (skippingThoughtLinePrefix) {
      const paraBreak = /\r?\n\s*\r?\n/.exec(toProcess);
      if (!paraBreak) {
        leadBuffer = toProcess.slice(-8);
        return;
      }
      skippingThoughtLinePrefix = false;
      toProcess = toProcess.slice(paraBreak.index + paraBreak[0].length).trimStart();
    }

    const sanitized = toProcess
      .replace(/<thought\b[^>]*>[\s\S]*?<\/thought>/gi, "")
      .replace(/<thought\b[^>]*>[\s\S]*$/gi, "");
    if (!sanitized) return;
    try {
      onNarrationChunk(sanitized);
    } catch {
      // Never break LLM stream parsing if UI callback throws
    }
  };

  return {
    pushChunk(chunk: RawGeminiGenerateContentResponse) {
      if (!chunk || typeof chunk !== "object") return;
      if (chunk.responseId) responseId = chunk.responseId;
      if (chunk.modelVersion) modelVersion = chunk.modelVersion;
      if (chunk.promptFeedback) promptFeedback = chunk.promptFeedback;
      if (chunk.usageMetadata) {
        usageMetadata = {
          promptTokenCount:
            chunk.usageMetadata.promptTokenCount ?? usageMetadata?.promptTokenCount,
          cachedContentTokenCount:
            chunk.usageMetadata.cachedContentTokenCount ??
            usageMetadata?.cachedContentTokenCount,
          candidatesTokenCount:
            chunk.usageMetadata.candidatesTokenCount ??
            usageMetadata?.candidatesTokenCount,
          totalTokenCount:
            chunk.usageMetadata.totalTokenCount ?? usageMetadata?.totalTokenCount,
        };
      }

      const candidate = chunk.candidates?.[0];
      if (!candidate) return;
      if (candidate.finishReason) finishReason = candidate.finishReason;
      if (candidate.finishMessage) finishMessage = candidate.finishMessage;

      const parts = candidate.content?.parts;
      if (!Array.isArray(parts)) return;

      for (const rawPart of parts) {
        if (!rawPart || typeof rawPart !== "object") continue;

        // Complete functionCall part: buffer intact, never emit raw JSON into narration chunks
        if (rawPart.functionCall && typeof rawPart.functionCall.name === "string") {
          const clonedCall: GeminiPart = structuredClone(rawPart);
          if (
            clonedCall.functionCall &&
            (clonedCall.functionCall.args === undefined ||
              clonedCall.functionCall.args === null ||
              typeof clonedCall.functionCall.args !== "object" ||
              Array.isArray(clonedCall.functionCall.args))
          ) {
            clonedCall.functionCall.args = {};
          }
          aggregatedParts.push(clonedCall);
          continue;
        }

        // Plain text or thought text part
        if (typeof rawPart.text === "string" && !rawPart.inlineData) {
          const isThought = Boolean(rawPart.thought);
          if (!isThought && rawPart.text.length > 0 && onNarrationChunk) {
            emitCleanChunk(rawPart.text);
          }

          const prev = aggregatedParts[aggregatedParts.length - 1];
          const canMergeIntoPrev =
            prev !== undefined &&
            typeof prev.text === "string" &&
            !prev.functionCall &&
            !prev.inlineData &&
            Boolean(prev.thought) === isThought &&
            !(prev.thoughtSignature && rawPart.thoughtSignature && prev.thoughtSignature !== rawPart.thoughtSignature);

          if (canMergeIntoPrev) {
            prev.text = `${prev.text}${rawPart.text}`;
            if (rawPart.thoughtSignature && !prev.thoughtSignature) {
              prev.thoughtSignature = rawPart.thoughtSignature;
            }
          } else {
            aggregatedParts.push(structuredClone(rawPart));
          }
          continue;
        }

        // Preserve any other part (inlineData, standalone thoughtSignature, etc.) unchanged
        aggregatedParts.push(structuredClone(rawPart));
      }
    },

    finalize(): RawGeminiGenerateContentResponse {
      if (onNarrationChunk && leadBuffer && !streamHeaderResolved && !insideXmlThought && !skippingThoughtLinePrefix) {
        const cleanedLead = stripLeakedReasoningPrefixes(leadBuffer);
        leadBuffer = "";
        if (cleanedLead) {
          try {
            onNarrationChunk(cleanedLead);
          } catch {
            // ignore
          }
        }
      }
      return {
        ...(responseId ? { responseId } : {}),
        ...(modelVersion ? { modelVersion } : {}),
        ...(promptFeedback ? { promptFeedback } : {}),
        ...(usageMetadata ? { usageMetadata } : {}),
        candidates: [
          {
            content: {
              role: "model",
              parts: aggregatedParts,
            },
            ...(finishReason ? { finishReason } : {}),
            ...(finishMessage ? { finishMessage } : {}),
          },
        ],
      };
    },
  };
}

export async function parseGeminiSseStream(
  response: Pick<Response, "body" | "text">,
  options?: {
    onNarrationChunk?: (chunk: string) => void;
    onActivity?: () => void;
    signal?: AbortSignal;
  },
): Promise<RawGeminiGenerateContentResponse> {
  const accumulator = createGeminiStreamAccumulator(options?.onNarrationChunk);

  const handleParsedItem = (item: unknown) => {
    if (!item || typeof item !== "object") return;
    const maybeErr = (item as { error?: { code?: number; message?: string; status?: string } }).error;
    if (maybeErr && typeof maybeErr === "object") {
      throw classifySseStreamError(maybeErr);
    }
    accumulator.pushChunk(item as RawGeminiGenerateContentResponse);
  };

  const processEventBlock = (rawBlock: string): void => {
    const dataLines: string[] = [];
    for (const rawLine of rawBlock.split("\n")) {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("data:")) {
        const value = line.slice(5);
        dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
      }
    }
    if (dataLines.length === 0) return;
    const payload = dataLines.join("\n").trim();
    if (!payload || payload === "[DONE]") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      throw new GroqProviderError(
        "incomplete_response",
        "Gemini SSE stream contained a malformed JSON frame.",
        true,
      );
    }
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        handleParsedItem(item);
      }
    } else {
      handleParsedItem(parsed);
    }
  };

  if (!response.body) {
    const fullText = await response.text();
    const normalized = fullText.replace(/\r\n/g, "\n");
    if (normalized.trimStart().startsWith("{") || normalized.trimStart().startsWith("[")) {
      const parsed = JSON.parse(normalized) as
        | RawGeminiGenerateContentResponse
        | RawGeminiGenerateContentResponse[];
      for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
        accumulator.pushChunk(item);
      }
      return accumulator.finalize();
    }
    for (const block of normalized.split("\n\n")) {
      processEventBlock(block);
    }
    return accumulator.finalize();
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      if (options?.signal?.aborted) {
        throw new DOMException("Gemini stream aborted.", "AbortError");
      }
      const { value, done } = await reader.read();
      if (done) break;
      options?.onActivity?.();
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");

      let delimiterIdx = buffer.indexOf("\n\n");
      while (delimiterIdx !== -1) {
        const eventBlock = buffer.slice(0, delimiterIdx);
        buffer = buffer.slice(delimiterIdx + 2);
        processEventBlock(eventBlock);
        delimiterIdx = buffer.indexOf("\n\n");
      }
    }

    buffer += decoder.decode().replace(/\r\n/g, "\n");
    const trailing = buffer.trim();
    if (trailing) {
      if (trailing.startsWith("data:")) {
        processEventBlock(trailing);
      } else if (trailing.startsWith("{") || trailing.startsWith("[")) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(trailing);
        } catch {
          throw new GroqProviderError(
            "incomplete_response",
            "Gemini SSE stream ended with an incomplete JSON payload.",
            true,
          );
        }
        for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
          handleParsedItem(item);
        }
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore release errors
    }
  }

  return accumulator.finalize();
}

function classifySseStreamError(errorPayload: {
  code?: number;
  message?: string;
  status?: string;
}): GroqProviderError {
  const status = typeof errorPayload.code === "number" ? errorPayload.code : 500;
  const rawMessage =
    typeof errorPayload.message === "string"
      ? errorPayload.message
      : "Gemini stream returned an error payload.";
  const safeDetail = redactSecrets(
    rawMessage.replace(/(?:key|token|secret|password)\s*[=:]\s*\S+/gi, "[redacted]"),
  ).slice(0, 240);
  const isApiKeyInvalid = /API_KEY_INVALID|INVALID_API_KEY|API key not valid/i.test(rawMessage);
  if (
    status === 401 ||
    isApiKeyInvalid ||
    (status === 403 && !/(quota|rate limit|resource exhausted|capacity)/i.test(rawMessage))
  ) {
    return new GroqProviderError(
      "invalid_configuration",
      "Gemini provider configuration is invalid.",
      false,
      status,
      safeDetail,
    );
  }
  if (status === 404) {
    return new GroqProviderError(
      "model_unavailable",
      "The requested Gemini model is unavailable.",
      false,
      status,
      safeDetail,
    );
  }
  if (status === 429 || (status === 403 && /(quota|rate limit|resource exhausted|capacity)/i.test(rawMessage))) {
    return new GroqProviderError(
      "rate_limited",
      `Gemini rate limit exceeded (HTTP ${status})${safeDetail ? `: ${safeDetail}` : "."}`,
      true,
      status,
      safeDetail,
    );
  }
  if (status === 408 || status >= 500) {
    return new GroqProviderError(
      "temporary_failure",
      `Gemini is temporarily unavailable (HTTP ${status})${safeDetail ? `: ${safeDetail}` : "."}`,
      true,
      status,
      safeDetail,
    );
  }
  return new GroqProviderError(
    "provider_error",
    `Gemini stream failed (HTTP ${status}): ${safeDetail || status}`,
    false,
    status,
    safeDetail,
  );
}

async function sleepWithSignal(
  delayMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    throw new DOMException("Eren request was cancelled.", "AbortError");
  }
  if (delayMs <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Eren request was cancelled.", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function modelAttemptedAny(
  totalAttemptsMade: number,
  lastError?: GroqProviderError,
): boolean {
  return totalAttemptsMade > 0 || lastError !== undefined;
}

function classifyFailure(error: GroqProviderError): string {
  if (error.code === "rate_limited") {
    return error.httpStatus === 429 ? "RATE_LIMITED_429" : "QUOTA_EXHAUSTED";
  }
  if (error.code === "invalid_configuration") {
    return error.httpStatus === 401 ? "UNAUTHORIZED" : "INVALID_CREDENTIAL";
  }
  if (error.code === "model_unavailable") return "MODEL_UNAVAILABLE";
  if (error.code === "timeout") return "TIMEOUT";
  return "OTHER";
}

export const defaultErenGeminiClient = new ErenGeminiClient();
