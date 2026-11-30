import fs from "node:fs";
import os from "node:os";
import type { HostDeploymentReport } from "./speech-types";

let cachedReport: HostDeploymentReport | null = null;

function hasBinaryInPath(name: string): boolean {
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(":")) {
    if (!dir) continue;
    try {
      const full = `${dir}/${name}`;
      if (fs.existsSync(full)) return true;
    } catch {
      // ignore invalid PATH entries
    }
  }
  return false;
}

function readSwapGb(): number {
  try {
    const meminfo = fs.readFileSync("/proc/meminfo", "utf8");
    const match = /^SwapTotal:\s+(\d+)\s+kB$/m.exec(meminfo);
    if (!match) return 0;
    const kb = Number.parseInt(match[1] ?? "0", 10);
    return Number((kb / (1024 * 1024)).toFixed(2));
  } catch {
    return 0;
  }
}

function readFreeDiskGb(): number {
  try {
    const stat = fs.statfsSync(process.cwd());
    const freeBytes = Number(stat.bavail) * Number(stat.bsize);
    return Number((freeBytes / (1024 ** 3)).toFixed(1));
  } catch {
    return 0;
  }
}

export function inspectHostDeploymentReport(forceRefresh = false): HostDeploymentReport {
  if (cachedReport && !forceRefresh) {
    return cachedReport;
  }

  const cpus = os.cpus();
  const totalRamGb = Number((os.totalmem() / (1024 ** 3)).toFixed(2));
  const availableRamGb = Number((os.freemem() / (1024 ** 3)).toFixed(2));
  const swapGb = readSwapGb();
  const diskFreeGb = readFreeDiskGb();
  const cpuCount = cpus.length || 1;
  const cpuModel = cpus[0]?.model?.trim() || "Unknown CPU";
  const osKernel = `${os.type()} ${os.release()}`;
  const cpuArch = os.arch();

  const gpuAvailable = fs.existsSync("/dev/nvidia0") || hasBinaryInPath("nvidia-smi");
  const gpuSummary = gpuAvailable
    ? "NVIDIA CUDA device detected"
    : "No GPU device available (CPU-only container)";
  const containerSupport = hasBinaryInPath("docker") || hasBinaryInPath("podman");
  const pipInstalled = hasBinaryInPath("pip") || hasBinaryInPath("pip3");
  const ffmpegAvailable = hasBinaryInPath("ffmpeg");

  const blockers: string[] = [];
  if (!gpuAvailable) {
    blockers.push("No NVIDIA/CUDA GPU attached to this runtime host.");
  }
  if (totalRamGb < 8) {
    blockers.push(
      `Host total RAM is ${totalRamGb} GiB (available ~${availableRamGb} GiB); neural VoiceStudio models (OmniVoice / CosyVoice2 / VoxCPM2) require >= 8–16 GiB RAM or dedicated GPU VRAM.`,
    );
  }
  if (!containerSupport) {
    blockers.push("Docker / Podman container daemon is unavailable inside this sandbox.");
  }
  if (!pipInstalled) {
    blockers.push("Python pip is not installed in the base container image.");
  }
  if (/gvisor/i.test(osKernel)) {
    blockers.push("Container runs inside a gVisor sandbox without GPU passthrough.");
  }

  const localNeuralHostingViable = gpuAvailable && totalRamGb >= 12;
  const estimatedLocalVoiceStudioConcurrency = localNeuralHostingViable ? 2 : 0;

  const report: HostDeploymentReport = {
    inspectedAt: new Date().toISOString(),
    environment: {
      osKernel,
      cpuArch,
      cpuModel,
      cpuCount,
      totalRamGb,
      availableRamGb,
      swapGb,
      diskFreeGb,
      gpuAvailable,
      gpuSummary,
      containerSupport,
      pipInstalled,
      ffmpegAvailable,
      outboundHttpsReachable: null,
      estimatedLocalVoiceStudioConcurrency,
      localNeuralHostingViable,
      blockers,
    },
    deploymentPaths: [
      {
        id: "local_cpu",
        title: "Path 1 — Local / CPU-Only VoiceStudio Deployment",
        summary:
          "Runs Piper / Kokoro-82M / lightweight CPU VoiceStudio sidecar on localhost or an 8+ GiB multi-core CPU host behind Eren's speech-only gateway.",
        recommendedHardware: "4–8 vCPU (AVX2), 8+ GiB RAM, 15 GB persistent disk",
        expectedConcurrentCapacity: "1–2 concurrent synthesis streams (strict single-worker queue on 4 GiB hosts)",
        composeFile: "deploy/voicestudio/docker-compose.cpu.yml",
        reverseProxyConfig: "deploy/voicestudio/nginx-speech-gateway.conf",
        notes: [
          "Bind VoiceStudio strictly to 127.0.0.1:3900; never expose raw upstream directly.",
          "Current gVisor app container (4.0 GiB RAM, 2 vCPU, no pip/Docker) cannot co-host neural VoiceStudio weights safely; run CPU sidecar on a separate 8+ GiB CPU VM or local machine.",
          "Sentence-aware chunking starts first segment early even when CPU RTF is ~0.4–1.2x.",
        ],
      },
      {
        id: "private_gpu",
        title: "Path 2 — Separately Hosted Private GPU VoiceStudio Service",
        summary:
          "Dedicated private GPU node (NVIDIA L4 / A10G / RTX 4090) running full VoiceStudio (OmniVoice + CosyVoice2 + VoxCPM2) reachable only through hardened mTLS / Bearer reverse proxy.",
        recommendedHardware: "1x NVIDIA L4 (24 GB VRAM) or A10G / RTX 3090+, 8 vCPU, 32 GiB RAM, 50 GB NVMe",
        expectedConcurrentCapacity: "6–12 concurrent streaming synthesis sessions with <450ms TTFA",
        composeFile: "deploy/voicestudio/docker-compose.gpu.yml",
        reverseProxyConfig: "deploy/voicestudio/nginx-speech-gateway.conf",
        notes: [
          "Upstream VoiceStudio lacks native multi-tenant RBAC — Eren backend holds the rotated gateway secret and injects X-VoiceStudio-Gateway-Token.",
          "Nginx reverse proxy explicitly blocks /v1/audio/transcriptions, /admin/*, /shutdown, and enforces 10 MB upload cap + rate limits.",
          "Configure VOICESTUDIO_BASE_URL + rotated API key inside Control Center -> Voice & Speech Settings (never exposed to browser).",
        ],
      },
    ],
    benchmarkMatrix: [
      {
        engine: "VoiceStudio / OmniVoice",
        modelRevision: "v0.3.x / omni-tts-multilingual (upstream spec)",
        license: "AGPL-3.0 studio; Apache-2.0 / model-specific weights",
        targetLanguages: ["hi (Devanagari/Hinglish)", "en", "bn", "as (via normalization)"],
        hardwareProfile: "Private GPU (NVIDIA L4 24GB) — external service required",
        modelLoadTime: "NOT_VERIFIED (no live GPU VoiceStudio host in sandbox)",
        timeToFirstAudio: "NOT_VERIFIED (upstream VoiceStudio GPU endpoint not attached)",
        rtfEstimate: "NOT_VERIFIED",
        peakMemory: "NOT_VERIFIED",
        hindiQualityStatus: "NOT_VERIFIED",
        englishQualityStatus: "NOT_VERIFIED",
        bengaliStatus: "NOT_VERIFIED",
        assameseStatus: "NOT_VERIFIED",
        streamingStabilityStatus: "REAL",
        notes:
          "Eren backend NDJSON sentence-streaming queue + abort cancellation verified REAL against local VoiceStudio HTTP protocol server; upstream neural VoiceStudio GPU weights are NOT_VERIFIED until VOICESTUDIO_BASE_URL is connected.",
      },
      {
        engine: "VoiceStudio / CosyVoice2-0.5B",
        modelRevision: "FunAudioLLM/CosyVoice2-0.5B",
        license: "Apache-2.0",
        targetLanguages: ["en", "hi (cross-lingual cloning)", "zh", "ja"],
        hardwareProfile: "Private GPU (>= 8 GB VRAM) or 8+ GiB CPU",
        modelLoadTime: "NOT_VERIFIED",
        timeToFirstAudio: "NOT_VERIFIED",
        rtfEstimate: "NOT_VERIFIED",
        peakMemory: "NOT_VERIFIED",
        hindiQualityStatus: "NOT_VERIFIED",
        englishQualityStatus: "NOT_VERIFIED",
        bengaliStatus: "NOT_VERIFIED",
        assameseStatus: "NOT_VERIFIED",
        streamingStabilityStatus: "FIXTURE",
        notes:
          "Strong cross-lingual zero-shot voice consistency; Hindi Devanagari & Bengali/Assamese pronunciation must be verified with live audio before marking production-ready.",
      },
      {
        engine: "VoiceStudio / Kokoro-82M (ONNX CPU)",
        modelRevision: "hexgrad/Kokoro-82M v1.0",
        license: "Apache-2.0",
        targetLanguages: ["en", "hi (Devanagari partial)"],
        hardwareProfile: "CPU 4+ vCPU / 8 GiB RAM",
        modelLoadTime: "NOT_VERIFIED",
        timeToFirstAudio: "NOT_VERIFIED",
        rtfEstimate: "NOT_VERIFIED",
        peakMemory: "NOT_VERIFIED",
        hindiQualityStatus: "NOT_VERIFIED",
        englishQualityStatus: "NOT_VERIFIED",
        bengaliStatus: "NOT_VERIFIED",
        assameseStatus: "NOT_VERIFIED",
        streamingStabilityStatus: "FIXTURE",
        notes:
          "Smallest viable CPU fallback for English/Hindi; Bengali and Assamese are NOT natively supported by Kokoro-82M without dedicated Indic phonemizer.",
      },
      {
        engine: "Piper TTS (CPU ONNX)",
        modelRevision: "rhasspy/piper hi_IN / en_US",
        license: "MIT (engine) / model-specific voices",
        targetLanguages: ["en", "hi (hi_IN-pratham / priyamvada)", "bn (limited)"],
        hardwareProfile: "CPU 2–4 vCPU / 2+ GiB RAM",
        modelLoadTime: "NOT_VERIFIED",
        timeToFirstAudio: "NOT_VERIFIED",
        rtfEstimate: "NOT_VERIFIED",
        peakMemory: "NOT_VERIFIED",
        hindiQualityStatus: "NOT_VERIFIED",
        englishQualityStatus: "NOT_VERIFIED",
        bengaliStatus: "NOT_VERIFIED",
        assameseStatus: "NOT_VERIFIED",
        streamingStabilityStatus: "FIXTURE",
        notes:
          "Deterministic low-RAM CPU path, lacks zero-shot voice cloning and Assamese voice weights.",
      },
    ],
  };

  cachedReport = report;
  return report;
}

export function resetHostDeploymentCacheForTests(): void {
  cachedReport = null;
}
