export type SpeechEngineId =
  | "auto"
  | "omnivoice"
  | "cosyvoice2"
  | "voxcpm2"
  | "kokoro"
  | "piper";

export type SpeechLanguageId = "auto" | "hi" | "en" | "bn" | "as";

export type SpeechStyleId =
  | "neutral"
  | "conversational"
  | "clear"
  | "expressive";

export type SpeechAudioFormat = "wav" | "mp3" | "opus";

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

export interface SpeechVoiceOption {
  id: string;
  name: string;
  engine: SpeechEngineId;
  languages: string[];
  source: "system" | "voicestudio" | "user_clone";
  ownerId?: string;
  consentVerified?: boolean;
  styleSupported: boolean;
}

export interface VoiceCloningConsentRecord {
  consentId: string;
  ownerId: string;
  profileId: string;
  voiceName: string;
  ownerAttestationName: string;
  consentAccepted: boolean;
  consentStatement: string;
  confirmationPhrase: string;
  consentTimestamp: string;
  scope: "personal_eren_tts";
  revokedAt: string | null;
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
  consent: VoiceCloningConsentRecord;
  createdAt: string;
  deletedAt: string | null;
}

export interface SpeechCredentialMetadata {
  configured: boolean;
  source: "user_vault" | "server_env" | "unconfigured";
  baseUrlHost: string | null;
  maskedKey: string | null;
  keyVersion: number;
  previousKeyGraceActive: boolean;
  previousKeyExpiresAt: string | null;
  rotatedAt: string | null;
  updatedAt: string | null;
}

export interface SpeechAuditRecord {
  id: string;
  userId: string;
  action:
    | "speech.stream.start"
    | "speech.stream.complete"
    | "speech.stream.aborted"
    | "speech.stream.error"
    | "speech.settings.update"
    | "speech.credentials.save"
    | "speech.credentials.rotate"
    | "speech.credentials.delete"
    | "speech.clone.consent_denied"
    | "speech.clone.create"
    | "speech.clone.revoke";
  status: "allowed" | "denied" | "completed" | "aborted" | "failed";
  timestamp: string;
  metadata: Record<string, string | number | boolean | null>;
}

export interface SpeechChunkMeta {
  index: number;
  total: number;
  paragraphIndex: number;
  rawText: string;
  normalizedText: string;
  detectedLanguage: "hi" | "en" | "bn" | "as";
  isCodeSwitched: boolean;
}

export interface SpeechStreamMetaEvent {
  type: "meta";
  requestId: string;
  totalChunks: number;
  engine: SpeechEngineId;
  voiceId: string;
  language: SpeechLanguageId;
  detectedLanguage: "hi" | "en" | "bn" | "as";
  speed: number;
  style: SpeechStyleId;
  format: SpeechAudioFormat;
  createdAt: string;
}

export interface SpeechStreamChunkEvent {
  type: "chunk";
  requestId: string;
  index: number;
  total: number;
  paragraphIndex: number;
  text: string;
  normalizedText: string;
  detectedLanguage: "hi" | "en" | "bn" | "as";
  engine: SpeechEngineId;
  voiceId: string;
  speed: number;
  style: SpeechStyleId;
  format: SpeechAudioFormat;
  mimeType: string;
  artifactId: string;
  artifactExpiresAt: string;
  audioBase64: string;
  generationMs: number;
  audioBytes: number;
}

export interface SpeechStreamErrorEvent {
  type: "chunk_error" | "error";
  requestId: string;
  index?: number;
  code: string;
  message: string;
  recoverable: boolean;
}

export interface SpeechStreamDoneEvent {
  type: "done";
  requestId: string;
  chunksDelivered: number;
  totalChunks: number;
  ttfaMs: number | null;
  totalDurationMs: number;
  aborted: boolean;
}

export type SpeechStreamEvent =
  | SpeechStreamMetaEvent
  | SpeechStreamChunkEvent
  | SpeechStreamErrorEvent
  | SpeechStreamDoneEvent;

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
    outboundHttpsReachable: boolean | null;
    estimatedLocalVoiceStudioConcurrency: number;
    localNeuralHostingViable: boolean;
    blockers: string[];
  };
  deploymentPaths: Array<{
    id: "local_cpu" | "private_gpu";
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
    hindiQualityStatus: "REAL" | "FIXTURE" | "NOT_VERIFIED";
    englishQualityStatus: "REAL" | "FIXTURE" | "NOT_VERIFIED";
    bengaliStatus: "REAL" | "FIXTURE" | "NOT_VERIFIED";
    assameseStatus: "REAL" | "FIXTURE" | "NOT_VERIFIED";
    streamingStabilityStatus: "REAL" | "FIXTURE" | "NOT_VERIFIED";
    notes: string;
  }>;
}
