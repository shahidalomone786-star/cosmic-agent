import { redactSecrets, registerActiveSecret } from "../lib/redact-secrets";
import type {
  SpeechAudioFormat,
  SpeechEngineId,
  SpeechLanguageId,
  SpeechStyleId,
  SpeechVoiceOption,
} from "./speech-types";

export const MAX_VOICESTUDIO_RESPONSE_BYTES = 8 * 1024 * 1024; // 8 MiB per chunk safety cap
export const VOICESTUDIO_CHUNK_TIMEOUT_MS = 45_000;

export class SpeechGatewayError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(redactSecrets(message));
    this.name = "SpeechGatewayError";
  }
}

export interface VoiceStudioConnectionConfig {
  baseUrl: string;
  apiKey: string | null;
  secondaryApiKey?: string | null;
  source: "user_vault" | "server_env";
}

export function validateVoiceStudioBaseUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new SpeechGatewayError(
      400,
      "INVALID_VOICESTUDIO_URL",
      "VoiceStudio base URL must be a valid http or https URL.",
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new SpeechGatewayError(
      400,
      "INVALID_VOICESTUDIO_URL",
      "VoiceStudio base URL must use http or https.",
    );
  }
  if (parsed.username || parsed.password) {
    throw new SpeechGatewayError(
      400,
      "INVALID_VOICESTUDIO_URL",
      "Credentials must not be embedded in the VoiceStudio base URL.",
    );
  }
  const host = parsed.hostname.toLowerCase();
  // Always block cloud instance metadata endpoints (SSRF protection)
  if (
    host === "169.254.169.254" ||
    host === "metadata.google.internal" ||
    host === "100.100.100.200"
  ) {
    throw new SpeechGatewayError(
      403,
      "BLOCKED_VOICESTUDIO_HOST",
      "Metadata service hosts are blocked for VoiceStudio connections.",
    );
  }
  if (
    process.env.VOICESTUDIO_BLOCK_PRIVATE_HOSTS === "1" &&
    (host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host.startsWith("10.") ||
      host.startsWith("192.168."))
  ) {
    throw new SpeechGatewayError(
      403,
      "BLOCKED_VOICESTUDIO_HOST",
      "Private VoiceStudio hosts are disabled by server policy.",
    );
  }
  return parsed;
}

export function formatToMimeType(format: SpeechAudioFormat): string {
  if (format === "mp3") return "audio/mpeg";
  if (format === "opus") return "audio/opus";
  return "audio/wav";
}

function resolveUpstreamModel(engine: SpeechEngineId): string {
  switch (engine) {
    case "cosyvoice2":
      return "cosyvoice2";
    case "voxcpm2":
      return "voxcpm2";
    case "kokoro":
      return "kokoro";
    case "piper":
      return "piper";
    case "omnivoice":
    case "auto":
    default:
      return "omnivoice";
  }
}

function buildAuthHeaders(apiKey: string | null): Record<string, string> {
  if (!apiKey) return {};
  registerActiveSecret(apiKey);
  return {
    Authorization: `Bearer ${apiKey}`,
    "X-VoiceStudio-Gateway-Token": apiKey,
  };
}

async function fetchWithKeyFallback(
  url: string,
  init: Omit<RequestInit, "headers"> & { headers?: Record<string, string> },
  config: VoiceStudioConnectionConfig,
): Promise<Response> {
  const send = async (key: string | null) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), VOICESTUDIO_CHUNK_TIMEOUT_MS);
    const parentSignal = init.signal;
    const onParentAbort = () => controller.abort();
    if (parentSignal) {
      if (parentSignal.aborted) {
        clearTimeout(timer);
        controller.abort();
      } else {
        parentSignal.addEventListener("abort", onParentAbort, { once: true });
      }
    }
    try {
      return await fetch(url, {
        ...init,
        signal: controller.signal,
        headers: {
          ...buildAuthHeaders(key),
          ...(init.headers ?? {}),
        },
      });
    } finally {
      clearTimeout(timer);
      if (parentSignal) {
        parentSignal.removeEventListener("abort", onParentAbort);
      }
    }
  };

  let res = await send(config.apiKey);
  if (
    (res.status === 401 || res.status === 403) &&
    config.secondaryApiKey &&
    config.secondaryApiKey !== config.apiKey
  ) {
    res = await send(config.secondaryApiKey);
  }
  return res;
}

async function readBoundedBuffer(res: Response, maxBytes: number): Promise<Buffer> {
  const declaredLen = Number.parseInt(res.headers.get("content-length") ?? "", 10);
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    throw new SpeechGatewayError(
      502,
      "VOICESTUDIO_RESPONSE_TOO_LARGE",
      `Upstream speech chunk exceeded max allowed size (${maxBytes} bytes).`,
    );
  }
  const reader = res.body?.getReader();
  if (!reader) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) {
      throw new SpeechGatewayError(
        502,
        "VOICESTUDIO_RESPONSE_TOO_LARGE",
        `Upstream speech chunk exceeded max allowed size (${maxBytes} bytes).`,
      );
    }
    return buf;
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new SpeechGatewayError(
          502,
          "VOICESTUDIO_RESPONSE_TOO_LARGE",
          `Upstream speech chunk exceeded max allowed size (${maxBytes} bytes).`,
        );
      }
      chunks.push(value);
    }
  }
  return Buffer.concat(chunks);
}

export async function listUpstreamVoiceStudioVoices(
  config: VoiceStudioConnectionConfig,
  signal?: AbortSignal,
): Promise<SpeechVoiceOption[]> {
  const base = validateVoiceStudioBaseUrl(config.baseUrl);
  // Restricted speech-only surface: ONLY GET /v1/audio/voices
  const target = new URL("/v1/audio/voices", base).toString();
  const res = await fetchWithKeyFallback(target, { method: "GET", signal }, config);
  if (!res.ok) {
    throw new SpeechGatewayError(
      res.status >= 500 ? 502 : res.status,
      "VOICESTUDIO_VOICES_FAILED",
      `VoiceStudio voices endpoint returned HTTP ${res.status}.`,
    );
  }
  const payload = (await res.json()) as {
    voices?: Array<{
      id?: string;
      voice_id?: string;
      name?: string;
      engine?: string;
      languages?: string[];
      styleSupported?: boolean;
    }>;
  };
  const items = Array.isArray(payload?.voices) ? payload.voices : [];
  return items
    .map((v): SpeechVoiceOption | null => {
      const id = String(v.id ?? v.voice_id ?? "").trim();
      if (!id) return null;
      const engineRaw = String(v.engine ?? "omnivoice").toLowerCase();
      const engine: SpeechEngineId =
        engineRaw === "cosyvoice2" ||
        engineRaw === "voxcpm2" ||
        engineRaw === "kokoro" ||
        engineRaw === "piper"
          ? engineRaw
          : "omnivoice";
      return {
        id,
        name: String(v.name ?? id),
        engine,
        languages: Array.isArray(v.languages) && v.languages.length > 0 ? v.languages : ["en", "hi"],
        source: "voicestudio",
        styleSupported: Boolean(v.styleSupported ?? true),
      };
    })
    .filter((v): v is SpeechVoiceOption => v !== null);
}

export async function synthesizeVoiceStudioChunk(
  config: VoiceStudioConnectionConfig,
  input: {
    text: string;
    engine: SpeechEngineId;
    voiceId: string;
    language: SpeechLanguageId | "hi" | "en" | "bn" | "as";
    speed: number;
    style: SpeechStyleId;
    format: SpeechAudioFormat;
    signal?: AbortSignal;
  },
): Promise<{
  audio: Buffer;
  mimeType: string;
  generationMs: number;
}> {
  const base = validateVoiceStudioBaseUrl(config.baseUrl);
  // Restricted speech-only surface: ONLY POST /v1/audio/speech (ASR / admin routes are strictly never called)
  const target = new URL("/v1/audio/speech", base).toString();
  const started = performance.now();

  const body = {
    model: resolveUpstreamModel(input.engine),
    voice: input.voiceId,
    input: input.text,
    speed: input.speed,
    response_format: input.format,
    language: input.language === "auto" ? undefined : input.language,
    style: input.style === "neutral" ? undefined : input.style,
  };

  let res: Response;
  try {
    res = await fetchWithKeyFallback(
      target,
      {
        method: "POST",
        signal: input.signal,
        headers: {
          "Content-Type": "application/json",
          Accept: `${formatToMimeType(input.format)}, audio/*`,
        },
        body: JSON.stringify(body),
      },
      config,
    );
  } catch (err) {
    if (input.signal?.aborted) {
      throw new SpeechGatewayError(499, "SPEECH_ABORTED", "Speech generation cancelled.");
    }
    const detail = err instanceof Error ? redactSecrets(err.message) : "Upstream connection error";
    throw new SpeechGatewayError(
      502,
      "VOICESTUDIO_UNREACHABLE",
      `Could not reach VoiceStudio service: ${detail}`,
    );
  }

  if (!res.ok) {
    const rawErr = redactSecrets(await res.text().catch(() => "")).slice(0, 300);
    throw new SpeechGatewayError(
      res.status >= 500 ? 502 : res.status,
      "VOICESTUDIO_SYNTHESIS_ERROR",
      rawErr || `VoiceStudio synthesis failed with HTTP ${res.status}.`,
    );
  }

  const audio = await readBoundedBuffer(res, MAX_VOICESTUDIO_RESPONSE_BYTES);
  if (audio.length === 0) {
    throw new SpeechGatewayError(
      502,
      "VOICESTUDIO_EMPTY_AUDIO",
      "VoiceStudio returned an empty audio buffer.",
    );
  }

  const contentType = res.headers.get("content-type")?.split(";")[0]?.trim();
  const mimeType =
    contentType && contentType.startsWith("audio/")
      ? contentType
      : formatToMimeType(input.format);

  return {
    audio,
    mimeType,
    generationMs: Math.round(performance.now() - started),
  };
}

export async function registerUpstreamClonedVoice(
  config: VoiceStudioConnectionConfig,
  input: {
    profileId: string;
    voiceName: string;
    audioBuffer: Buffer;
    mimeType: string;
    language: SpeechLanguageId;
    referenceTranscript?: string;
    signal?: AbortSignal;
  },
): Promise<{ upstreamVoiceId: string }> {
  const base = validateVoiceStudioBaseUrl(config.baseUrl);
  const target = new URL("/v1/audio/voices/clone", base).toString();
  const res = await fetchWithKeyFallback(
    target,
    {
      method: "POST",
      signal: input.signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        profile_id: input.profileId,
        name: input.voiceName,
        language: input.language,
        mime_type: input.mimeType,
        audio_base64: input.audioBuffer.toString("base64"),
        reference_transcript: input.referenceTranscript ?? "",
      }),
    },
    config,
  );
  if (!res.ok) {
    const rawErr = redactSecrets(await res.text().catch(() => "")).slice(0, 240);
    throw new SpeechGatewayError(
      res.status >= 500 ? 502 : res.status,
      "VOICESTUDIO_CLONE_FAILED",
      rawErr || `VoiceStudio clone request failed with HTTP ${res.status}.`,
    );
  }
  const data = (await res.json()) as { voice_id?: string; id?: string };
  const upstreamVoiceId = String(data.voice_id ?? data.id ?? input.profileId).trim();
  return { upstreamVoiceId };
}

export async function deleteUpstreamClonedVoice(
  config: VoiceStudioConnectionConfig,
  upstreamVoiceId: string,
): Promise<void> {
  const base = validateVoiceStudioBaseUrl(config.baseUrl);
  const target = new URL(
    `/v1/audio/voices/${encodeURIComponent(upstreamVoiceId)}`,
    base,
  ).toString();
  await fetchWithKeyFallback(target, { method: "DELETE" }, config).catch(() => undefined);
}
