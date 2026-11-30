# Phase 9 — VoiceStudio Speech Gateway Deployment Feasibility & Architecture

## 1. Inspected Hosting Environment (REAL Measurements)

Direct inspection of the active application container runtime (`/app/applet`):

| Resource | Inspected Value | Impact on VoiceStudio Hosting |
| --- | --- | --- |
| Kernel / OS | `Linux 4.19.0-gvisor x86_64` (gVisor sandbox) | No CUDA driver / GPU passthrough |
| CPU | `2 vCPU` AMD (`avx`, `avx2`; no `avx512`) | Insufficient for concurrent neural TTS |
| RAM | `4.0 GiB` total / `~2.5 GiB` available / `0 B` Swap | OOM risk for OmniVoice / CosyVoice2 / VoxCPM2 weights |
| Persistent Disk | `504 GB` (`/`, `870 MB` used) | Ample disk, but memory-bound |
| GPU | None (`nvidia-smi` absent, `/dev/nvidia0` absent) | No hardware acceleration |
| Containers | None (`docker` and `podman` unavailable) | Sidecar containers cannot run inside this sandbox |
| Python Tooling | `python3` 3.11.2, **`pip` not installed**, TTS libs absent | Cannot build/install Python TTS wheels in-place |
| Media Tooling | `node` v22.23.5, `bun`, `/usr/bin/ffmpeg`, Chromium headless | Available for speech gateway & audio verification |

**Feasibility Verdict**:
1. This sandbox **cleanly runs Eren's Backend Speech Gateway** (`artifacts/api-server/src/speech/*`): sentence chunking, Devanagari/Hinglish/Bengali/Assamese normalization, credential encryption/rotation, multi-tenant voice ownership, cloning consent gates, rate limits, TTL artifact storage, audit logging, and incremental NDJSON streaming.
2. This sandbox **cannot host GPU/neural VoiceStudio model weights locally** due to `4.0 GiB` total RAM, `0 GPU`, and missing `docker`/`pip`.

---

## 2. Two Supported Deployment Paths

### Path 1 — Local / CPU-Only Deployment (`deploy/voicestudio/docker-compose.cpu.yml`)
- **Target Hardware**: 4–8 vCPU (AVX2), 8+ GiB RAM, 15 GB disk (VPS or local workstation).
- **Recommended Engines**: `Kokoro-82M` (ONNX CPU) or `Piper` (`hi_IN`, `en_US`), capped at `VOICESTUDIO_MAX_WORKERS=1`.
- **Expected Concurrency**: 1–2 concurrent synthesis streams; sentence-aware chunking begins playback on sentence 1 before remaining sentences finish.
- **Limitation**: Limited/absent zero-shot cloning and missing native Assamese weights.

### Path 2 — Separately Hosted Private GPU VoiceStudio Service (`deploy/voicestudio/docker-compose.gpu.yml`)
- **Target Hardware**: 1× NVIDIA L4 (24 GB VRAM) / A10G / RTX 3090+, 8 vCPU, 32 GiB RAM, 50 GB NVMe.
- **Recommended Engines**: `VoiceStudio / OmniVoice` + `CosyVoice2-0.5B` / `VoxCPM2`.
- **Expected Concurrency**: 6–12 concurrent streaming synthesis sessions with <450 ms target TTFA.
- **Network Isolation**: VoiceStudio binds exclusively to `127.0.0.1:3900` on the GPU node, fronted by `deploy/voicestudio/nginx-speech-gateway.conf` on private Tailscale / VPC TLS.

---

## 3. Security & Multi-Tenancy Boundary

Upstream VoiceStudio does not implement native multi-tenant RBAC, per-user profile ownership, or consent verification. Eren enforces those at the backend gateway:

1. **Zero Frontend Secrets**: `VOICESTUDIO_API_KEY` / user gateway tokens are encrypted at rest (AES-256-GCM via `KEY_VAULT_MASTER_KEY` or `SESSION_SECRET` HKDF subkey) and never returned in API responses or logs (`redactSecrets()`).
2. **Credential Rotation**: `POST /api/settings/speech/credentials/rotate` rotates keys with an optional 15-minute grace period or immediate previous-key revocation.
3. **Speech-Only Proxy Enforcement**: Both `voicestudio-client.ts` and `nginx-speech-gateway.conf` explicitly allow only `GET /v1/audio/voices`, `POST /v1/audio/speech`, `POST /v1/audio/voices/clone`, and `DELETE /v1/audio/voices/:id`, blocking `/v1/audio/transcriptions`, `/admin`, `/system`, `/shutdown`, and `/metrics`.
4. **Voice Cloning Consent**: `POST /api/eren/speech/profiles/clone` rejects uploads lacking `consentAccepted: true`, speaker identity attestation, consent statement, timestamp, and exact confirmation phrase with `403 CONSENT_REQUIRED`, enforces anti-impersonation guardrails, and binds the resulting profile strictly to `ownerId`.
5. **Ephemeral Artifacts & Limits**: Audio chunks expire automatically after `10 minutes` (50 MiB total cache cap), inputs cap at `12,000` characters, reference uploads cap at `10 MiB`, and per-user rate limits enforce `429 Retry-After`.

---

## 4. Benchmark & Phase 9 Release Gate Status

| Capability / Metric | Status | Measured / Inspected Evidence |
| --- | --- | --- |
| Sentence-aware NDJSON streaming & Stop abort | **REAL** | `102 ms` TTFA on chunk 0 vs `364 ms` total across 4 chunks (`157.1 MiB` gateway RSS) against local HTTP VoiceStudio WAV protocol server; Stop aborts remaining upstream chunks (`<= 2` calls). |
| Desktop (`1440px`) & Mobile (`390px`) WebAudio Listen/Pause/Resume/Stop | **REAL** | Verified in headless Chromium (`test/phase9-speech-gateway.test.mjs`) with live language change and single-stream overlap cancellation. |
| Security, encrypted credential rotation, voice ownership, TTL expiry, 429 limits, consent gate | **REAL** | Verified across multi-tenant HTTP integration tests (`401`, `403 CONSENT_REQUIRED`, `403 CONSENT_IMPERSONATION_BLOCKED`, `403` cross-user isolation, `404` post-TTL expiry, `413` size cap, `429 Retry-After`, redacted audit log). |
| Hindi Devanagari, Roman Hinglish, English, Bengali & Assamese (`ৰ`/`ৱ`) normalization | **FIXTURE** | Unit-verified markdown stripping, unit/acronym/date expansion, script & lexical classification (`hi`, `en`, `bn`, `as`). |
| Live neural VoiceStudio GPU pronunciation quality (Hindi/Hinglish/English/Bengali/Assamese) & VRAM load telemetry | **NOT_VERIFIED** | Sandbox has `0 GPU`, `4.0 GiB` RAM, no Docker/pip, and no live external `VOICESTUDIO_BASE_URL`. Per the **Phase 9 Release Gate**, **do not mark Phase 9 neural voice quality production-ready** until live VoiceStudio neural Hindi and English audio is played and human-verified on desktop and mobile against Path 1 (CPU sidecar) or Path 2 (private GPU). |
