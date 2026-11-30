import express, { Router, type IRouter, type Request, type Response } from "express";
import { requireAuthenticatedUser } from "../middlewares/auth-middleware";
import { redactSecrets } from "../lib/redact-secrets";
import { inspectHostDeploymentReport } from "../speech/speech-deployment";
import {
  createClonedVoiceProfile,
  deleteVoiceStudioCredentials,
  enforceSpeechRateLimit,
  getEphemeralArtifactForUser,
  getSpeechCredentialMetadata,
  getUserSpeechSettings,
  listSpeechAuditForUser,
  listUserClonedVoiceProfiles,
  listVoicesForUser,
  REQUIRED_CONSENT_PHRASE,
  revokeAndDeleteClonedVoiceProfile,
  rotateVoiceStudioCredentials,
  saveVoiceStudioCredentials,
  SpeechRateLimitError,
  streamSpeechForUser,
  updateUserSpeechSettings,
} from "../speech/speech-gateway";
import { SpeechGatewayError } from "../speech/voicestudio-client";

const router: IRouter = Router();
const cloneLargeJsonParser = express.json({ limit: "15mb" });

function handleSpeechError(res: Response, err: unknown): void {
  if (err instanceof SpeechRateLimitError) {
    res
      .status(429)
      .setHeader("Retry-After", String(err.retryAfterSeconds))
      .json({
        error: err.message,
        code: err.code,
        retryAfterSeconds: err.retryAfterSeconds,
      });
    return;
  }
  if (err instanceof SpeechGatewayError) {
    res.status(err.statusCode).json({
      error: redactSecrets(err.message),
      code: err.code,
      ...(err.details ?? {}),
    });
    return;
  }
  const msg =
    err instanceof Error ? redactSecrets(err.message) : "Speech request failed.";
  res.status(500).json({ error: msg, code: "SPEECH_INTERNAL_ERROR" });
}

router.get("/settings/speech", (req: Request, res: Response): void => {
  const user = requireAuthenticatedUser(req, res);
  if (!user) return;
  try {
    res.json({
      settings: getUserSpeechSettings(user.id),
      credentials: getSpeechCredentialMetadata(user.id),
      requiredConsentPhrase: REQUIRED_CONSENT_PHRASE,
    });
  } catch (err) {
    handleSpeechError(res, err);
  }
});

router.put("/settings/speech", (req: Request, res: Response): void => {
  const user = requireAuthenticatedUser(req, res);
  if (!user) return;
  try {
    enforceSpeechRateLimit(user.id, "speech_settings");
    const updated = updateUserSpeechSettings(user.id, {
      engine: req.body?.engine,
      voiceId: req.body?.voiceId,
      language: req.body?.language,
      speed: req.body?.speed,
      style: req.body?.style,
      format: req.body?.format,
    });
    res.json({ settings: updated });
  } catch (err) {
    handleSpeechError(res, err);
  }
});

router.get("/settings/speech/credentials", (req: Request, res: Response): void => {
  const user = requireAuthenticatedUser(req, res);
  if (!user) return;
  try {
    res.json(getSpeechCredentialMetadata(user.id));
  } catch (err) {
    handleSpeechError(res, err);
  }
});

router.put("/settings/speech/credentials", (req: Request, res: Response): void => {
  const user = requireAuthenticatedUser(req, res);
  if (!user) return;
  try {
    enforceSpeechRateLimit(user.id, "speech_credentials");
    const baseUrl =
      typeof req.body?.baseUrl === "string" ? req.body.baseUrl : "";
    const apiKey =
      typeof req.body?.apiKey === "string" ? req.body.apiKey : "";
    const saved = saveVoiceStudioCredentials(user.id, { baseUrl, apiKey });
    res.json(saved);
  } catch (err) {
    handleSpeechError(res, err);
  }
});

router.post("/settings/speech/credentials/rotate", (req: Request, res: Response): void => {
  const user = requireAuthenticatedUser(req, res);
  if (!user) return;
  try {
    enforceSpeechRateLimit(user.id, "speech_credentials");
    const newApiKey =
      typeof req.body?.newApiKey === "string"
        ? req.body.newApiKey
        : typeof req.body?.apiKey === "string"
          ? req.body.apiKey
          : "";
    const rotated = rotateVoiceStudioCredentials(user.id, {
      newApiKey,
      gracePeriodMs:
        typeof req.body?.gracePeriodMs === "number"
          ? req.body.gracePeriodMs
          : undefined,
      revokePreviousImmediately: Boolean(req.body?.revokePreviousImmediately),
    });
    res.json(rotated);
  } catch (err) {
    handleSpeechError(res, err);
  }
});

router.delete("/settings/speech/credentials", (req: Request, res: Response): void => {
  const user = requireAuthenticatedUser(req, res);
  if (!user) return;
  try {
    enforceSpeechRateLimit(user.id, "speech_credentials");
    deleteVoiceStudioCredentials(user.id);
    res.json(getSpeechCredentialMetadata(user.id));
  } catch (err) {
    handleSpeechError(res, err);
  }
});

router.get("/eren/speech/voices", async (req: Request, res: Response): Promise<void> => {
  const user = requireAuthenticatedUser(req, res);
  if (!user) return;
  try {
    const controller = new AbortController();
    req.on("close", () => controller.abort());
    const catalog = await listVoicesForUser(user.id, controller.signal);
    res.json(catalog);
  } catch (err) {
    handleSpeechError(res, err);
  }
});

router.get("/eren/speech/profiles", (req: Request, res: Response): void => {
  const user = requireAuthenticatedUser(req, res);
  if (!user) return;
  try {
    res.json({
      profiles: listUserClonedVoiceProfiles(user.id),
      requiredConsentPhrase: REQUIRED_CONSENT_PHRASE,
    });
  } catch (err) {
    handleSpeechError(res, err);
  }
});

router.post(
  "/eren/speech/profiles/clone",
  cloneLargeJsonParser,
  async (req: Request, res: Response): Promise<void> => {
    const user = requireAuthenticatedUser(req, res);
    if (!user) return;
    try {
      enforceSpeechRateLimit(user.id, "speech_clone");
      const profile = await createClonedVoiceProfile(user.id, {
        voiceName: req.body?.voiceName,
        language: req.body?.language,
        engine: req.body?.engine,
        audioBase64: req.body?.audioBase64,
        mimeType: req.body?.mimeType,
        referenceDurationSec: req.body?.referenceDurationSec,
        referenceTranscript: req.body?.referenceTranscript,
        consentAccepted: req.body?.consentAccepted,
        ownerAttestationName: req.body?.ownerAttestationName,
        consentStatement: req.body?.consentStatement,
        confirmationPhrase: req.body?.confirmationPhrase,
        consentTimestamp: req.body?.consentTimestamp,
      });
      res.status(201).json({ profile });
    } catch (err) {
      handleSpeechError(res, err);
    }
  },
);

router.post(
  "/eren/speech/profiles/:profileId/revoke",
  async (req: Request, res: Response): Promise<void> => {
    const user = requireAuthenticatedUser(req, res);
    if (!user) return;
    try {
      const profileId = Array.isArray(req.params.profileId)
        ? req.params.profileId[0] ?? ""
        : req.params.profileId ?? "";
      await revokeAndDeleteClonedVoiceProfile(user.id, profileId);
      res.json({ ok: true, revoked: true });
    } catch (err) {
      handleSpeechError(res, err);
    }
  },
);

router.delete(
  "/eren/speech/profiles/:profileId",
  async (req: Request, res: Response): Promise<void> => {
    const user = requireAuthenticatedUser(req, res);
    if (!user) return;
    try {
      const profileId = Array.isArray(req.params.profileId)
        ? req.params.profileId[0] ?? ""
        : req.params.profileId ?? "";
      await revokeAndDeleteClonedVoiceProfile(user.id, profileId);
      res.status(204).send();
    } catch (err) {
      handleSpeechError(res, err);
    }
  },
);

router.get("/eren/speech/artifacts/:artifactId", (req: Request, res: Response): void => {
  const user = requireAuthenticatedUser(req, res);
  if (!user) return;
  try {
    const artifactId = Array.isArray(req.params.artifactId)
      ? req.params.artifactId[0] ?? ""
      : req.params.artifactId ?? "";
    const artifact = getEphemeralArtifactForUser(user.id, artifactId);
    res.setHeader("Content-Type", artifact.mimeType);
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    res.setHeader(
      "X-Artifact-Expires-At",
      new Date(artifact.expiresAtMs).toISOString(),
    );
    res.send(artifact.audio);
  } catch (err) {
    handleSpeechError(res, err);
  }
});

router.get("/eren/speech/audit", (req: Request, res: Response): void => {
  const user = requireAuthenticatedUser(req, res);
  if (!user) return;
  try {
    const rawLimit = Number.parseInt(String(req.query?.limit ?? "50"), 10);
    const records = listSpeechAuditForUser(
      user.id,
      Number.isFinite(rawLimit) ? rawLimit : 50,
    );
    res.json({ records });
  } catch (err) {
    handleSpeechError(res, err);
  }
});

router.get("/eren/speech/deployment-matrix", (req: Request, res: Response): void => {
  const user = requireAuthenticatedUser(req, res);
  if (!user) return;
  try {
    const refresh = req.query?.refresh === "1";
    res.json(inspectHostDeploymentReport(refresh));
  } catch (err) {
    handleSpeechError(res, err);
  }
});

router.post("/eren/speech/stream", async (req: Request, res: Response): Promise<void> => {
  const user = requireAuthenticatedUser(req, res);
  if (!user) return;

  try {
    enforceSpeechRateLimit(user.id, "speech_stream");
  } catch (err) {
    handleSpeechError(res, err);
    return;
  }

  const controller = new AbortController();
  const abortStream = () => {
    if (!controller.signal.aborted) {
      controller.abort();
    }
  };
  const onResClose = () => {
    if (!res.writableFinished && !res.writableEnded) {
      abortStream();
    }
  };
  req.on("aborted", abortStream);
  res.on("close", onResClose);

  let streamOpened = false;
  const openNdjsonStream = () => {
    if (streamOpened) return;
    streamOpened = true;
    res.status(200);
    res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.flushHeaders?.();
  };

  try {
    await streamSpeechForUser({
      userId: user.id,
      text: req.body?.text,
      requestId: typeof req.body?.requestId === "string" ? req.body.requestId : undefined,
      overrideVoiceId:
        typeof req.body?.voiceId === "string" ? req.body.voiceId : undefined,
      overrideEngine: req.body?.engine,
      overrideLanguage: req.body?.language,
      overrideSpeed:
        typeof req.body?.speed === "number" ? req.body.speed : undefined,
      overrideStyle: req.body?.style,
      overrideFormat: req.body?.format,
      signal: controller.signal,
      onEvent: (event) => {
        if (res.writableEnded || res.destroyed) return;
        openNdjsonStream();
        res.write(`${JSON.stringify(event)}\n`);
      },
    });
    if (streamOpened && !res.writableEnded && !res.destroyed) {
      res.end();
    }
  } catch (err) {
    if (!streamOpened) {
      handleSpeechError(res, err);
      return;
    }
    if (!res.writableEnded && !res.destroyed) {
      const code =
        err instanceof SpeechGatewayError ? err.code : "SPEECH_STREAM_ERROR";
      const message =
        err instanceof Error
          ? redactSecrets(err.message)
          : "Speech streaming error.";
      res.write(
        `${JSON.stringify({
          type: "error",
          requestId: "stream",
          code,
          message,
          recoverable: false,
        })}\n`,
      );
      res.end();
    }
  } finally {
    req.off("aborted", abortStream);
    res.off("close", onResClose);
  }
});

export default router;
