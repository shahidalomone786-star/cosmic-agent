import { useSyncExternalStore } from 'react';
import { withSessionInit } from './session-token';

export type SpeechEngineId =
  | 'auto'
  | 'omnivoice'
  | 'cosyvoice2'
  | 'voxcpm2'
  | 'kokoro'
  | 'piper';

export type SpeechLanguageId = 'auto' | 'hi' | 'en' | 'bn' | 'as';
export type SpeechStyleId = 'neutral' | 'conversational' | 'clear' | 'expressive';
export type SpeechAudioFormat = 'wav' | 'mp3' | 'opus';

export interface UserSpeechSettings {
  userId: string;
  engine: SpeechEngineId;
  voiceId: string;
  language: SpeechLanguageId;
  speed: number;
  style: SpeechStyleId;
  format: SpeechAudioFormat;
  updatedAt: string;
}

export interface SpeechCredentialMetadata {
  configured: boolean;
  source: 'user_vault' | 'server_env' | 'unconfigured';
  baseUrlHost: string | null;
  maskedKey: string | null;
  keyVersion: number;
  previousKeyGraceActive: boolean;
  previousKeyExpiresAt: string | null;
  rotatedAt: string | null;
  updatedAt: string | null;
}

export interface SpeechVoiceOption {
  id: string;
  name: string;
  engine: SpeechEngineId;
  languages: string[];
  source: 'system' | 'voicestudio' | 'user_clone';
  ownerId?: string;
  consentVerified?: boolean;
  styleSupported: boolean;
}

export interface UserClonedVoiceProfile {
  profileId: string;
  ownerId: string;
  voiceName: string;
  upstreamVoiceId: string | null;
  engine: SpeechEngineId;
  language: SpeechLanguageId;
  referenceDurationSec: number;
  referenceByteLength: number;
  referenceMimeType: string;
  consent: {
    consentId: string;
    ownerAttestationName: string;
    consentAccepted: boolean;
    consentStatement: string;
    confirmationPhrase: string;
    consentTimestamp: string;
    scope: string;
    revokedAt: string | null;
  };
  createdAt: string;
  deletedAt: string | null;
}

export interface HostDeploymentReport {
  inspectedAt: string;
  environment: {
    osKernel: string;
    cpuArch: string;
    cpuModel: string;
    cpuCount: number;
    totalRamGb: number;
    availableRamGb: number;
    swapGb: number;
    diskFreeGb: number;
    gpuAvailable: boolean;
    gpuSummary: string;
    containerSupport: boolean;
    pipInstalled: boolean;
    ffmpegAvailable: boolean;
    estimatedLocalVoiceStudioConcurrency: number;
    localNeuralHostingViable: boolean;
    blockers: string[];
  };
  deploymentPaths: Array<{
    id: 'local_cpu' | 'private_gpu';
    title: string;
    summary: string;
    recommendedHardware: string;
    expectedConcurrentCapacity: string;
    composeFile: string;
    reverseProxyConfig: string;
    notes: string[];
  }>;
  benchmarkMatrix: Array<{
    engine: string;
    modelRevision: string;
    license: string;
    targetLanguages: string[];
    hardwareProfile: string;
    modelLoadTime: string;
    timeToFirstAudio: string;
    rtfEstimate: string;
    peakMemory: string;
    hindiQualityStatus: 'REAL' | 'FIXTURE' | 'NOT_VERIFIED';
    englishQualityStatus: 'REAL' | 'FIXTURE' | 'NOT_VERIFIED';
    bengaliStatus: 'REAL' | 'FIXTURE' | 'NOT_VERIFIED';
    assameseStatus: 'REAL' | 'FIXTURE' | 'NOT_VERIFIED';
    streamingStabilityStatus: 'REAL' | 'FIXTURE' | 'NOT_VERIFIED';
    notes: string;
  }>;
}

export interface SpeechAuditRecord {
  id: string;
  userId: string;
  action: string;
  status: string;
  timestamp: string;
  metadata: Record<string, string | number | boolean | null>;
}

export type SpeechPlaybackStatus =
  | 'idle'
  | 'loading'
  | 'playing'
  | 'paused'
  | 'error';

export interface SpeechPlaybackSnapshot {
  activeMessageId: string | null;
  status: SpeechPlaybackStatus;
  currentChunkIndex: number;
  totalChunks: number;
  elapsedSeconds: number;
  voiceId: string | null;
  engine: SpeechEngineId | null;
  detectedLanguage: string | null;
  error: string | null;
  errorCode: string | null;
}

interface ScheduledSegment {
  index: number;
  startSec: number;
  endSec: number;
  node: AudioBufferSourceNode;
}

const DEFAULT_SETTINGS: UserSpeechSettings = {
  userId: '',
  engine: 'omnivoice',
  voiceId: 'eren-hindi-hi-default',
  language: 'auto',
  speed: 1.0,
  style: 'neutral',
  format: 'wav',
  updatedAt: '',
};

let cachedSettings: UserSpeechSettings | null = null;
const settingsListeners = new Set<() => void>();

export function subscribeSpeechSettings(listener: () => void): () => void {
  settingsListeners.add(listener);
  return () => settingsListeners.delete(listener);
}

function notifySettingsChanged() {
  for (const listener of settingsListeners) listener();
}

export function getCachedSpeechSettings(): UserSpeechSettings {
  return cachedSettings ?? DEFAULT_SETTINGS;
}

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, withSessionInit(init));
  const raw = await res.text();
  let parsed: unknown;
  try {
    parsed = raw ? JSON.parse(raw) : undefined;
  } catch {
    parsed = undefined;
  }
  if (!res.ok) {
    const errObj =
      parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    const msg =
      typeof errObj.error === 'string'
        ? errObj.error
        : `Speech API request failed (HTTP ${res.status}).`;
    const err = new Error(msg) as Error & { code?: string; status?: number };
    err.code = typeof errObj.code === 'string' ? errObj.code : undefined;
    err.status = res.status;
    throw err;
  }
  return parsed as T;
}

export async function fetchSpeechSettingsSnapshot(): Promise<{
  settings: UserSpeechSettings;
  credentials: SpeechCredentialMetadata;
  requiredConsentPhrase: string;
}> {
  const data = await apiJson<{
    settings: UserSpeechSettings;
    credentials: SpeechCredentialMetadata;
    requiredConsentPhrase: string;
  }>('/api/settings/speech');
  cachedSettings = data.settings;
  notifySettingsChanged();
  return data;
}

export async function updateSpeechSettings(
  patch: Partial<
    Pick<
      UserSpeechSettings,
      'engine' | 'voiceId' | 'language' | 'speed' | 'style' | 'format'
    >
  >,
): Promise<UserSpeechSettings> {
  const data = await apiJson<{ settings: UserSpeechSettings }>(
    '/api/settings/speech',
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    },
  );
  cachedSettings = data.settings;
  notifySettingsChanged();
  return data.settings;
}

export async function saveSpeechCredentials(input: {
  baseUrl: string;
  apiKey: string;
}): Promise<SpeechCredentialMetadata> {
  return apiJson<SpeechCredentialMetadata>('/api/settings/speech/credentials', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
}

export async function rotateSpeechCredentials(input: {
  newApiKey: string;
  revokePreviousImmediately?: boolean;
}): Promise<SpeechCredentialMetadata> {
  return apiJson<SpeechCredentialMetadata>(
    '/api/settings/speech/credentials/rotate',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    },
  );
}

export async function deleteSpeechCredentials(): Promise<SpeechCredentialMetadata> {
  return apiJson<SpeechCredentialMetadata>('/api/settings/speech/credentials', {
    method: 'DELETE',
  });
}

export async function fetchSpeechVoicesCatalog(): Promise<{
  voices: SpeechVoiceOption[];
  upstreamConnected: boolean;
  upstreamError: string | null;
}> {
  return apiJson('/api/eren/speech/voices');
}

export async function fetchUserClonedProfiles(): Promise<{
  profiles: UserClonedVoiceProfile[];
  requiredConsentPhrase: string;
}> {
  return apiJson('/api/eren/speech/profiles');
}

export async function cloneUserVoiceProfile(input: {
  voiceName: string;
  language: SpeechLanguageId;
  engine: SpeechEngineId;
  audioBase64: string;
  mimeType: string;
  referenceDurationSec: number;
  referenceTranscript?: string;
  consentAccepted: boolean;
  ownerAttestationName: string;
  consentStatement: string;
  confirmationPhrase: string;
  consentTimestamp: string;
}): Promise<{ profile: UserClonedVoiceProfile }> {
  return apiJson('/api/eren/speech/profiles/clone', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
}

export async function revokeAndDeleteVoiceProfile(
  profileId: string,
): Promise<void> {
  await apiJson(`/api/eren/speech/profiles/${encodeURIComponent(profileId)}/revoke`, {
    method: 'POST',
  });
}

export async function fetchSpeechDeploymentMatrix(
  refresh = false,
): Promise<HostDeploymentReport> {
  return apiJson(
    `/api/eren/speech/deployment-matrix${refresh ? '?refresh=1' : ''}`,
  );
}

export async function fetchSpeechAuditRecords(
  limit = 25,
): Promise<{ records: SpeechAuditRecord[] }> {
  return apiJson(`/api/eren/speech/audit?limit=${limit}`);
}

function decodeBase64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

class ErenSpeechCoordinator {
  private snapshot: SpeechPlaybackSnapshot = {
    activeMessageId: null,
    status: 'idle',
    currentChunkIndex: 0,
    totalChunks: 0,
    elapsedSeconds: 0,
    voiceId: null,
    engine: null,
    detectedLanguage: null,
    error: null,
    errorCode: null,
  };

  private listeners = new Set<() => void>();
  private abortController: AbortController | null = null;
  private audioContext: AudioContext | null = null;
  private scheduledSegments: ScheduledSegment[] = [];
  private nextScheduleTime = 0;
  private streamStartCtxTime = 0;
  private streamFinishedReceiving = false;
  private progressTimer: number | null = null;
  private activeRunToken = 0;

  // Fallback HTMLAudioElement queue when AudioContext.decodeAudioData cannot decode a format
  private fallbackQueue: Array<{
    index: number;
    blobUrl: string;
  }> = [];
  private fallbackAudio: HTMLAudioElement | null = null;
  private fallbackMode = false;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): SpeechPlaybackSnapshot => this.snapshot;

  private emit(partial: Partial<SpeechPlaybackSnapshot>) {
    this.snapshot = { ...this.snapshot, ...partial };
    for (const listener of this.listeners) {
      listener();
    }
  }

  private clearProgressTimer() {
    if (this.progressTimer !== null) {
      window.clearInterval(this.progressTimer);
      this.progressTimer = null;
    }
  }

  private startProgressTimer() {
    this.clearProgressTimer();
    this.progressTimer = window.setInterval(() => {
      if (this.snapshot.status !== 'playing') return;
      if (this.fallbackMode && this.fallbackAudio) {
        this.emit({
          elapsedSeconds: Math.max(0, Math.floor(this.fallbackAudio.currentTime)),
        });
        return;
      }
      if (this.audioContext) {
        const nowCtx = this.audioContext.currentTime;
        const elapsed = Math.max(0, nowCtx - this.streamStartCtxTime);
        const currentSeg = this.scheduledSegments.find(
          (s) => nowCtx >= s.startSec - 0.02 && nowCtx < s.endSec + 0.02,
        );
        this.emit({
          elapsedSeconds: Math.floor(elapsed),
          currentChunkIndex: currentSeg
            ? currentSeg.index + 1
            : this.snapshot.currentChunkIndex,
        });
        if (
          this.streamFinishedReceiving &&
          this.scheduledSegments.length > 0 &&
          nowCtx >= this.nextScheduleTime + 0.05
        ) {
          this.teardownAudioOnly();
          this.emit({
            activeMessageId: null,
            status: 'idle',
            currentChunkIndex: 0,
            totalChunks: 0,
            elapsedSeconds: 0,
            error: null,
            errorCode: null,
          });
        }
      }
    }, 150);
  }

  private teardownAudioOnly() {
    this.clearProgressTimer();
    for (const seg of this.scheduledSegments) {
      try {
        seg.node.onended = null;
        seg.node.stop();
        seg.node.disconnect();
      } catch {
        // ignore stopped source
      }
    }
    this.scheduledSegments = [];
    this.nextScheduleTime = 0;
    this.streamStartCtxTime = 0;

    if (this.fallbackAudio) {
      try {
        this.fallbackAudio.pause();
        this.fallbackAudio.src = '';
      } catch {
        // ignore
      }
      this.fallbackAudio = null;
    }
    for (const item of this.fallbackQueue) {
      URL.revokeObjectURL(item.blobUrl);
    }
    this.fallbackQueue = [];
    this.fallbackMode = false;

    if (this.audioContext && this.audioContext.state !== 'closed') {
      void this.audioContext.close().catch(() => undefined);
    }
    this.audioContext = null;
  }

  stop() {
    this.activeRunToken += 1;
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.teardownAudioOnly();
    this.emit({
      activeMessageId: null,
      status: 'idle',
      currentChunkIndex: 0,
      totalChunks: 0,
      elapsedSeconds: 0,
      voiceId: null,
      engine: null,
      detectedLanguage: null,
      error: null,
      errorCode: null,
    });
  }

  async pause() {
    if (this.snapshot.status !== 'playing') return;
    if (this.fallbackMode && this.fallbackAudio) {
      this.fallbackAudio.pause();
      this.emit({ status: 'paused' });
      return;
    }
    if (this.audioContext && this.audioContext.state === 'running') {
      await this.audioContext.suspend();
      this.emit({ status: 'paused' });
    }
  }

  async resume() {
    if (this.snapshot.status !== 'paused') return;
    if (this.fallbackMode && this.fallbackAudio) {
      await this.fallbackAudio.play();
      this.emit({ status: 'playing' });
      return;
    }
    if (this.audioContext && this.audioContext.state === 'suspended') {
      await this.audioContext.resume();
      this.emit({ status: 'playing' });
    }
  }

  private playNextFallback(runToken: number) {
    if (this.activeRunToken !== runToken) return;
    if (this.fallbackQueue.length === 0) {
      if (this.streamFinishedReceiving) {
        this.teardownAudioOnly();
        this.emit({
          activeMessageId: null,
          status: 'idle',
          currentChunkIndex: 0,
          totalChunks: 0,
          elapsedSeconds: 0,
          error: null,
          errorCode: null,
        });
      }
      return;
    }
    const next = this.fallbackQueue.shift()!;
    const audio = new Audio(next.blobUrl);
    this.fallbackAudio = audio;
    this.emit({
      status: this.snapshot.status === 'paused' ? 'paused' : 'playing',
      currentChunkIndex: next.index + 1,
    });
    audio.onended = () => {
      URL.revokeObjectURL(next.blobUrl);
      if (this.activeRunToken !== runToken) return;
      this.playNextFallback(runToken);
    };
    audio.onerror = () => {
      URL.revokeObjectURL(next.blobUrl);
      if (this.activeRunToken !== runToken) return;
      this.playNextFallback(runToken);
    };
    if (this.snapshot.status !== 'paused') {
      void audio.play().catch(() => undefined);
    }
  }

  async listen(messageId: string, text: string) {
    const cleanText = text.trim();
    if (!cleanText) return;

    // Prevent any overlapping playback across messages
    this.stop();

    const runToken = ++this.activeRunToken;
    const controller = new AbortController();
    this.abortController = controller;
    this.streamFinishedReceiving = false;

    this.emit({
      activeMessageId: messageId,
      status: 'loading',
      currentChunkIndex: 0,
      totalChunks: 0,
      elapsedSeconds: 0,
      error: null,
      errorCode: null,
    });

    // Always read freshest user settings so Settings edits apply immediately without restart
    let activeSettings = getCachedSpeechSettings();
    try {
      const snap = await fetchSpeechSettingsSnapshot();
      if (this.activeRunToken !== runToken) return;
      activeSettings = snap.settings;
    } catch {
      // Keep cached or default settings if settings fetch hiccups
    }

    const AudioCtx =
      typeof window !== 'undefined'
        ? window.AudioContext ||
          (window as unknown as { webkitAudioContext?: typeof AudioContext })
            .webkitAudioContext
        : undefined;
    if (AudioCtx) {
      try {
        this.audioContext = new AudioCtx();
        if (this.audioContext.state === 'suspended') {
          await this.audioContext.resume();
        }
      } catch {
        this.audioContext = null;
      }
    }

    let response: Response;
    try {
      response = await fetch(
        '/api/eren/speech/stream',
        withSessionInit({
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text: cleanText,
            engine: activeSettings.engine,
            voiceId: activeSettings.voiceId,
            language: activeSettings.language,
            speed: activeSettings.speed,
            style: activeSettings.style,
            format: activeSettings.format,
          }),
          signal: controller.signal,
        }),
      );
    } catch (err) {
      if (controller.signal.aborted || this.activeRunToken !== runToken) return;
      this.teardownAudioOnly();
      this.emit({
        activeMessageId: messageId,
        status: 'error',
        errorCode: 'SPEECH_NETWORK_ERROR',
        error:
          err instanceof Error ? err.message : 'Unable to reach speech gateway.',
      });
      return;
    }

    if (!response.ok || !response.body) {
      let errMsg = `Speech request failed (HTTP ${response.status}).`;
      let errCode = 'SPEECH_REQUEST_FAILED';
      try {
        const body = (await response.json()) as {
          error?: string;
          code?: string;
        };
        if (body.error) errMsg = body.error;
        if (body.code) errCode = body.code;
      } catch {
        // ignore JSON parse failure
      }
      if (this.activeRunToken !== runToken) return;
      this.teardownAudioOnly();
      this.emit({
        activeMessageId: messageId,
        status: 'error',
        errorCode: errCode,
        error: errMsg,
      });
      return;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let lineBuffer = '';

    const processEvent = async (line: string) => {
      if (!line.trim() || this.activeRunToken !== runToken) return;
      const ev = JSON.parse(line) as {
        type: string;
        totalChunks?: number;
        voiceId?: string;
        engine?: SpeechEngineId;
        detectedLanguage?: string;
        index?: number;
        total?: number;
        mimeType?: string;
        audioBase64?: string;
        code?: string;
        message?: string;
        aborted?: boolean;
      };

      if (ev.type === 'meta') {
        this.emit({
          totalChunks: ev.totalChunks ?? 0,
          voiceId: ev.voiceId ?? activeSettings.voiceId,
          engine: ev.engine ?? activeSettings.engine,
          detectedLanguage: ev.detectedLanguage ?? null,
        });
        return;
      }

      if (ev.type === 'error') {
        this.teardownAudioOnly();
        this.emit({
          activeMessageId: messageId,
          status: 'error',
          errorCode: ev.code ?? 'SPEECH_STREAM_ERROR',
          error: ev.message ?? 'VoiceStudio failed to synthesize audio.',
        });
        return;
      }

      if (ev.type === 'chunk' && ev.audioBase64) {
        const idx = ev.index ?? 0;
        const total = ev.total ?? this.snapshot.totalChunks;
        const bytes = decodeBase64ToBytes(ev.audioBase64);

        if (this.audioContext && !this.fallbackMode) {
          try {
            const copy = bytes.slice().buffer;
            const decoded = await this.audioContext.decodeAudioData(copy);
            if (this.activeRunToken !== runToken || !this.audioContext) return;

            const ctx = this.audioContext;
            if (this.scheduledSegments.length === 0) {
              this.streamStartCtxTime = ctx.currentTime + 0.02;
              this.nextScheduleTime = this.streamStartCtxTime;
            }
            const startAt = Math.max(ctx.currentTime + 0.015, this.nextScheduleTime);
            const endAt = startAt + decoded.duration;
            this.nextScheduleTime = endAt;

            const src = ctx.createBufferSource();
            src.buffer = decoded;
            src.connect(ctx.destination);
            src.start(startAt);

            const seg: ScheduledSegment = {
              index: idx,
              startSec: startAt,
              endSec: endAt,
              node: src,
            };
            this.scheduledSegments.push(seg);

            src.onended = () => {
              if (this.activeRunToken !== runToken) return;
              const isLast =
                this.streamFinishedReceiving &&
                this.scheduledSegments.every((s) => s.index <= idx);
              if (isLast) {
                this.teardownAudioOnly();
                this.emit({
                  activeMessageId: null,
                  status: 'idle',
                  currentChunkIndex: 0,
                  totalChunks: 0,
                  elapsedSeconds: 0,
                  error: null,
                  errorCode: null,
                });
              }
            };

            if (this.snapshot.status === 'loading') {
              this.emit({
                status: 'playing',
                currentChunkIndex: idx + 1,
                totalChunks: total,
              });
              this.startProgressTimer();
            } else {
              this.emit({ totalChunks: total });
            }
            return;
          } catch {
            // Fall back cleanly to Blob URL HTMLAudio sequential queue
            this.fallbackMode = true;
          }
        }

        const blob = new Blob([bytes.slice().buffer], {
          type: ev.mimeType ?? 'audio/wav',
        });
        const blobUrl = URL.createObjectURL(blob);
        this.fallbackQueue.push({ index: idx, blobUrl });
        if (this.snapshot.status === 'loading') {
          this.emit({ totalChunks: total });
          this.startProgressTimer();
          this.playNextFallback(runToken);
        } else if (!this.fallbackAudio) {
          this.playNextFallback(runToken);
        }
        return;
      }

      if (ev.type === 'done') {
        this.streamFinishedReceiving = true;
        if (
          this.snapshot.status === 'loading' &&
          this.scheduledSegments.length === 0 &&
          this.fallbackQueue.length === 0 &&
          !this.fallbackAudio
        ) {
          if (!ev.aborted) {
            this.teardownAudioOnly();
            this.emit({
              activeMessageId: null,
              status: 'idle',
            });
          }
        }
      }
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (this.activeRunToken !== runToken) {
          await reader.cancel().catch(() => undefined);
          return;
        }
        if (done) break;
        if (value) {
          lineBuffer += decoder.decode(value, { stream: true });
          const lines = lineBuffer.split('\n');
          lineBuffer = lines.pop() ?? '';
          for (const line of lines) {
            await processEvent(line);
          }
        }
      }
      if (lineBuffer.trim()) {
        await processEvent(lineBuffer);
      }
      this.streamFinishedReceiving = true;
    } catch (err) {
      if (controller.signal.aborted || this.activeRunToken !== runToken) return;
      this.teardownAudioOnly();
      this.emit({
        activeMessageId: messageId,
        status: 'error',
        errorCode: 'SPEECH_STREAM_INTERRUPTED',
        error:
          err instanceof Error ? err.message : 'Speech stream interrupted.',
      });
    }
  }
}

export const erenSpeechCoordinator = new ErenSpeechCoordinator();

export function useErenSpeechState(): SpeechPlaybackSnapshot {
  return useSyncExternalStore(
    erenSpeechCoordinator.subscribe,
    erenSpeechCoordinator.getSnapshot,
    erenSpeechCoordinator.getSnapshot,
  );
}
