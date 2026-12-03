import { Router, type IRouter, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import {
  addOwnerKeysBulk,
  assertKeyVaultConfigured,
  deleteAllOwnerKeys,
  deleteOwnerKey,
  getDefaultKeySettings,
  getKeyVaultLimits,
  getKeyVaultStatus,
  getOwnerKeySettings,
  getOwnerProviderSummary,
  hasPlatformKeysForProvider,
  isDatabaseUnavailableError,
  KEY_VAULT_MAX_KEYS_PER_OWNER,
  KEY_VAULT_PROVIDERS,
  KEY_VAULT_STRATEGIES,
  KeyVaultDisabledError,
  listOwnerKeyActivity,
  listOwnerKeys,
  PROVIDER_COMPATIBILITY_MODES,
  revokeOwnerKey,
  testOwnerKey,
  updateOwnerKey,
  updateOwnerKeySettings,
  validateCandidateKey,
  type KeyVaultStatusInfo,
} from "../keys";
import { SESSION_COOKIE } from "../lib/auth";
import { redactSecrets } from "../lib/redact-secrets";
import { enforceUserRateLimit, UserRateLimitError } from "../ruflo/phase13-governance";

const router: IRouter = Router();

const KEY_ID_PARAM_RE = /^[A-Za-z0-9_-]{1,80}$/;

function allowedOriginsForRequest(req: Request): Set<string> {
  const allowed = new Set<string>();
  const host = req.get("host")?.trim();
  if (host) {
    allowed.add(`http://${host}`);
    allowed.add(`https://${host}`);
  }
  const appUrl = process.env.APP_URL?.trim();
  if (appUrl) {
    try {
      allowed.add(new URL(appUrl).origin);
    } catch {
      // ignore invalid APP_URL
    }
  }
  return allowed;
}

function checkMutationCsrf(req: Request): { ok: true } | { ok: false; status: 403; code: string; error: string } {
  const secFetchSite = String(req.headers["sec-fetch-site"] ?? "").toLowerCase();
  if (secFetchSite === "cross-site") {
    return {
      ok: false,
      status: 403,
      code: "csrf_cross_site",
      error: "Cross-site mutation rejected.",
    };
  }

  const allowed = allowedOriginsForRequest(req);
  const originHeader = req.get("origin");
  if (originHeader !== undefined) {
    try {
      const parsedOrigin = new URL(originHeader).origin;
      if (parsedOrigin === "null" || !allowed.has(parsedOrigin)) {
        return {
          ok: false,
          status: 403,
          code: "csrf_origin_mismatch",
          error: "Origin header does not match this server.",
        };
      }
      return { ok: true };
    } catch {
      return {
        ok: false,
        status: 403,
        code: "csrf_invalid_origin",
        error: "Invalid Origin header.",
      };
    }
  }

  const refererHeader = req.get("referer");
  if (refererHeader !== undefined) {
    try {
      const parsedReferer = new URL(refererHeader).origin;
      if (parsedReferer === "null" || !allowed.has(parsedReferer)) {
        return {
          ok: false,
          status: 403,
          code: "csrf_referer_mismatch",
          error: "Referer header does not match this server.",
        };
      }
      return { ok: true };
    } catch {
      return {
        ok: false,
        status: 403,
        code: "csrf_invalid_referer",
        error: "Invalid Referer header.",
      };
    }
  }

  // Cookie-authenticated mutations must carry a verifiable same-origin Origin or Referer
  if (req.cookies?.[SESSION_COOKIE]) {
    return {
      ok: false,
      status: 403,
      code: "csrf_missing_origin",
      error: "Origin header is required for cookie-authenticated mutations.",
    };
  }

  return { ok: true };
}

function isSimulatedDbUnavailable(): boolean {
  return process.env.KEY_VAULT_SIMULATE_DB_UNAVAILABLE === "1";
}

function buildDbUnavailableVaultStatus(reason: string): KeyVaultStatusInfo {
  const current = getKeyVaultStatus();
  return {
    enabled: false,
    reason,
    storage: current.storage,
    devKey: current.devKey,
  };
}

function sendVaultReadUnavailable(
  res: Response,
  kind: "vault" | "settings" | "activity",
  opts: {
    vault: KeyVaultStatusInfo;
    error: string;
    code: "key_vault_disabled" | "key_vault_db_unavailable";
  },
): void {
  const limits = getKeyVaultLimits();
  const settings = getDefaultKeySettings();
  if (kind === "vault") {
    res.status(503).json({
      vault: opts.vault,
      keys: [],
      settings,
      limits,
      error: opts.error,
      code: opts.code,
    });
    return;
  }
  if (kind === "settings") {
    res.status(503).json({
      vault: opts.vault,
      settings,
      limits,
      error: opts.error,
      code: opts.code,
    });
    return;
  }
  res.status(503).json({
    vault: opts.vault,
    events: [],
    limits,
    error: opts.error,
    code: opts.code,
  });
}

function keysGuard(req: Request, res: Response, next: NextFunction): void {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("X-Content-Type-Options", "nosniff");

  if (!req.authUser) {
    res.status(401).json({ error: "Authentication required.", code: "unauthorized" });
    return;
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    const csrf = checkMutationCsrf(req);
    if (!csrf.ok) {
      res.status(csrf.status).json({ error: csrf.error, code: csrf.code });
      return;
    }
    if (req.method === "POST" || req.method === "PUT" || req.method === "PATCH") {
      if (!req.is("application/json")) {
        res.status(415).json({
          error: "Content-Type must be application/json.",
          code: "unsupported_media_type",
        });
        return;
      }
    }

    // Mutations fail closed with 503 when vault is disabled or DB is unavailable
    const vault = getKeyVaultStatus();
    if (!vault.enabled) {
      res.status(503).json({
        vault,
        error:
          vault.reason ??
          "API Key Vault is disabled because KEY_VAULT_MASTER_KEY is not configured.",
        code: "key_vault_disabled",
      });
      return;
    }
    if (isSimulatedDbUnavailable()) {
      const reason =
        "Key vault database is unavailable. Verify DATABASE_URL and run `npm run db:migrate`.";
      res.status(503).json({
        vault: buildDbUnavailableVaultStatus(reason),
        error: reason,
        code: "key_vault_db_unavailable",
      });
      return;
    }
    assertKeyVaultConfigured();
  }

  next();
}

function handleRateLimit(
  req: Request,
  res: Response,
  action: "keys_read" | "keys_mutate" | "keys_test",
): boolean {
  try {
    enforceUserRateLimit(req.authUser!.id, action);
    return true;
  } catch (error) {
    if (error instanceof UserRateLimitError) {
      res
        .status(429)
        .setHeader("Retry-After", String(error.retryAfterSeconds))
        .json({ error: error.message, code: "rate_limited" });
      return false;
    }
    throw error;
  }
}

function handleVaultReadError(
  res: Response,
  kind: "vault" | "settings" | "activity",
  error: unknown,
): void {
  if (error instanceof KeyVaultDisabledError) {
    sendVaultReadUnavailable(res, kind, {
      vault: getKeyVaultStatus(),
      error: redactSecrets(error.message),
      code: "key_vault_disabled",
    });
    return;
  }
  if (isDatabaseUnavailableError(error)) {
    const reason = redactSecrets(
      error instanceof Error
        ? error.message
        : "Key vault database is unavailable. Run `npm run db:migrate`.",
    );
    sendVaultReadUnavailable(res, kind, {
      vault: buildDbUnavailableVaultStatus(reason),
      error: reason,
      code: "key_vault_db_unavailable",
    });
    return;
  }
  const msg =
    error instanceof Error
      ? redactSecrets(error.message)
      : "Key vault operation failed.";
  const vault = getKeyVaultStatus();
  const limits = getKeyVaultLimits();
  const settings = getDefaultKeySettings();
  if (kind === "vault") {
    res.status(500).json({ vault, keys: [], settings, limits, error: msg, code: "key_vault_error" });
  } else if (kind === "settings") {
    res.status(500).json({ vault, settings, limits, error: msg, code: "key_vault_error" });
  } else {
    res.status(500).json({ vault, events: [], limits, error: msg, code: "key_vault_error" });
  }
}

function handleVaultMutationError(res: Response, error: unknown): void {
  if (error instanceof KeyVaultDisabledError) {
    res.status(503).json({
      vault: getKeyVaultStatus(),
      error: redactSecrets(error.message),
      code: error.code,
    });
    return;
  }
  if (isDatabaseUnavailableError(error)) {
    const reason = redactSecrets(
      error instanceof Error
        ? error.message
        : "Key vault database is unavailable.",
    );
    res.status(503).json({
      vault: buildDbUnavailableVaultStatus(reason),
      error: reason,
      code: "key_vault_db_unavailable",
    });
    return;
  }
  const msg =
    error instanceof Error ? redactSecrets(error.message) : "Key vault operation failed.";
  res.status(400).json({ error: msg, code: "key_vault_error" });
}

const AddKeysBodySchema = z
  .object({
    provider: z.enum(KEY_VAULT_PROVIDERS),
    keys: z.union([
      z.string().min(1).max(50_000),
      z.array(z.string().max(500)).min(1).max(KEY_VAULT_MAX_KEYS_PER_OWNER),
    ]),
    label: z.string().trim().min(1).max(80).optional(),
    baseUrl: z.string().trim().max(500).nullable().optional(),
    compatibilityMode: z.enum(PROVIDER_COMPATIBILITY_MODES).optional(),
  })
  .strict();

const ValidateCandidateBodySchema = z
  .object({
    provider: z.enum(KEY_VAULT_PROVIDERS),
    apiKey: z.string().min(1).max(500),
    baseUrl: z.string().trim().max(500).nullable().optional(),
    compatibilityMode: z.enum(PROVIDER_COMPATIBILITY_MODES).optional(),
  })
  .strict();

const PatchKeyBodySchema = z
  .object({
    label: z.string().trim().min(1).max(80).optional(),
    enabled: z.boolean().optional(),
    apiKey: z.string().min(1).max(500).optional(),
    baseUrl: z.string().trim().max(500).nullable().optional(),
    compatibilityMode: z.enum(PROVIDER_COMPATIBILITY_MODES).optional(),
    validateAfterUpdate: z.boolean().optional(),
  })
  .strict()
  .refine(
    (v) =>
      v.label !== undefined ||
      v.enabled !== undefined ||
      v.apiKey !== undefined ||
      v.baseUrl !== undefined ||
      v.compatibilityMode !== undefined,
    { message: "Provide at least one field to update." },
  );

const UpdateSettingsBodySchema = z
  .object({
    strategy: z.enum(KEY_VAULT_STRATEGIES).optional(),
    fallbackPolicy: z.enum(["strict_user_only", "platform_when_empty"]).optional(),
  })
  .strict()
  .refine(
    (v) => v.strategy !== undefined || v.fallbackPolicy !== undefined,
    { message: "Provide strategy or fallbackPolicy." },
  );

router.use("/keys", keysGuard);

router.get("/keys", async (req, res) => {
  if (!handleRateLimit(req, res, "keys_read")) return;
  const vault = getKeyVaultStatus();
  if (!vault.enabled) {
    sendVaultReadUnavailable(res, "vault", {
      vault,
      error:
        vault.reason ??
        "KEY_VAULT_MASTER_KEY is not configured on this server.",
      code: "key_vault_disabled",
    });
    return;
  }
  if (isSimulatedDbUnavailable()) {
    const reason =
      "Key vault database is unavailable. Verify DATABASE_URL and run `npm run db:migrate`.";
    sendVaultReadUnavailable(res, "vault", {
      vault: buildDbUnavailableVaultStatus(reason),
      error: reason,
      code: "key_vault_db_unavailable",
    });
    return;
  }
  try {
    const [keys, settings] = await Promise.all([
      listOwnerKeys(req.authUser!.id),
      getOwnerKeySettings(req.authUser!.id),
    ]);
    res.json({
      vault,
      keys,
      settings,
      limits: getKeyVaultLimits(),
    });
  } catch (error) {
    handleVaultReadError(res, "vault", error);
  }
});

router.post("/keys", async (req, res) => {
  if (!handleRateLimit(req, res, "keys_mutate")) return;
  const parsed = AddKeysBodySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: redactSecrets(parsed.error.issues[0]?.message ?? "Invalid request payload."),
      code: "validation_error",
    });
    return;
  }

  const rawLines = Array.isArray(parsed.data.keys)
    ? parsed.data.keys
    : parsed.data.keys
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);

  if (rawLines.length === 0) {
    res.status(400).json({ error: "Provide at least one API key.", code: "validation_error" });
    return;
  }
  if (rawLines.length > KEY_VAULT_MAX_KEYS_PER_OWNER) {
    res.status(400).json({
      error: `At most ${KEY_VAULT_MAX_KEYS_PER_OWNER} keys may be added per request.`,
      code: "too_many_keys",
    });
    return;
  }

  try {
    const outcome = await addOwnerKeysBulk(req.authUser!.id, {
      provider: parsed.data.provider,
      lines: rawLines,
      label: parsed.data.label,
      baseUrl: parsed.data.baseUrl,
      compatibilityMode: parsed.data.compatibilityMode,
    });
    res
      .status(
        outcome.summary.added > 0 || outcome.summary.validButRateLimited > 0
          ? 201
          : 200,
      )
      .json({
        vault: getKeyVaultStatus(),
        ...outcome,
      });
  } catch (error) {
    handleVaultMutationError(res, error);
  }
});

router.post("/keys/validate", async (req, res) => {
  if (!handleRateLimit(req, res, "keys_test")) return;
  const parsed = ValidateCandidateBodySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: redactSecrets(parsed.error.issues[0]?.message ?? "Invalid validation payload."),
      code: "validation_error",
    });
    return;
  }
  try {
    const result = await validateCandidateKey(parsed.data);
    res.json({
      vault: getKeyVaultStatus(),
      ...result,
    });
  } catch (error) {
    handleVaultMutationError(res, error);
  }
});

router.get("/keys/settings", async (req, res) => {
  if (!handleRateLimit(req, res, "keys_read")) return;
  const vault = getKeyVaultStatus();
  if (!vault.enabled) {
    sendVaultReadUnavailable(res, "settings", {
      vault,
      error:
        vault.reason ??
        "KEY_VAULT_MASTER_KEY is not configured on this server.",
      code: "key_vault_disabled",
    });
    return;
  }
  if (isSimulatedDbUnavailable()) {
    const reason =
      "Key vault database is unavailable. Verify DATABASE_URL and run `npm run db:migrate`.";
    sendVaultReadUnavailable(res, "settings", {
      vault: buildDbUnavailableVaultStatus(reason),
      error: reason,
      code: "key_vault_db_unavailable",
    });
    return;
  }
  try {
    const settings = await getOwnerKeySettings(req.authUser!.id);
    res.json({
      vault,
      settings,
      limits: getKeyVaultLimits(),
    });
  } catch (error) {
    handleVaultReadError(res, "settings", error);
  }
});

router.put("/keys/settings", async (req, res) => {
  if (!handleRateLimit(req, res, "keys_mutate")) return;
  const parsed = UpdateSettingsBodySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: parsed.error.issues[0]?.message ?? "Invalid settings payload.",
      code: "validation_error",
    });
    return;
  }
  try {
    const settings = await updateOwnerKeySettings(req.authUser!.id, parsed.data);
    res.json({
      vault: getKeyVaultStatus(),
      settings,
      limits: getKeyVaultLimits(),
    });
  } catch (error) {
    handleVaultMutationError(res, error);
  }
});

router.get("/keys/activity", async (req, res) => {
  if (!handleRateLimit(req, res, "keys_read")) return;
  const vault = getKeyVaultStatus();
  if (!vault.enabled) {
    sendVaultReadUnavailable(res, "activity", {
      vault,
      error:
        vault.reason ??
        "KEY_VAULT_MASTER_KEY is not configured on this server.",
      code: "key_vault_disabled",
    });
    return;
  }
  if (isSimulatedDbUnavailable()) {
    const reason =
      "Key vault database is unavailable. Verify DATABASE_URL and run `npm run db:migrate`.";
    sendVaultReadUnavailable(res, "activity", {
      vault: buildDbUnavailableVaultStatus(reason),
      error: reason,
      code: "key_vault_db_unavailable",
    });
    return;
  }
  const rawLimit = typeof req.query.limit === "string" ? Number(req.query.limit) : 100;
  const limit = Number.isFinite(rawLimit) ? rawLimit : 100;
  try {
    const events = await listOwnerKeyActivity(req.authUser!.id, limit);
    res.json({
      vault,
      events,
      limits: getKeyVaultLimits(),
    });
  } catch (error) {
    handleVaultReadError(res, "activity", error);
  }
});

router.get("/keys/providers", async (req, res) => {
  if (!handleRateLimit(req, res, "keys_read")) return;
  const vault = getKeyVaultStatus();
  if (!vault.enabled) {
    res.status(503).json({
      vault,
      providers: [],
      error:
        vault.reason ??
        "KEY_VAULT_MASTER_KEY is not configured on this server.",
      code: "key_vault_disabled",
    });
    return;
  }
  try {
    const providers = await getOwnerProviderSummary(
      req.authUser!.id,
      hasPlatformKeysForProvider,
    );
    res.json({ vault, providers });
  } catch (error) {
    handleVaultReadError(res, "vault", error);
  }
});

router.patch("/keys/:id", async (req, res) => {
  if (!handleRateLimit(req, res, "keys_mutate")) return;
  if (!KEY_ID_PARAM_RE.test(req.params.id)) {
    res.status(404).json({ error: "Key not found.", code: "not_found" });
    return;
  }
  const parsed = PatchKeyBodySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: redactSecrets(parsed.error.issues[0]?.message ?? "Invalid update payload."),
      code: "validation_error",
    });
    return;
  }
  try {
    const updated = await updateOwnerKey(req.authUser!.id, req.params.id, parsed.data);
    if (!updated) {
      res.status(404).json({ error: "Key not found.", code: "not_found" });
      return;
    }
    res.json({ vault: getKeyVaultStatus(), key: updated });
  } catch (error) {
    handleVaultMutationError(res, error);
  }
});

router.post("/keys/:id/revoke", async (req, res) => {
  if (!handleRateLimit(req, res, "keys_mutate")) return;
  if (!KEY_ID_PARAM_RE.test(req.params.id)) {
    res.status(404).json({ error: "Key not found.", code: "not_found" });
    return;
  }
  try {
    const revoked = await revokeOwnerKey(req.authUser!.id, req.params.id);
    if (!revoked) {
      res.status(404).json({ error: "Key not found.", code: "not_found" });
      return;
    }
    res.json({ vault: getKeyVaultStatus(), revoked: true, key: revoked });
  } catch (error) {
    handleVaultMutationError(res, error);
  }
});

router.post("/keys/:id/test", async (req, res) => {
  if (!handleRateLimit(req, res, "keys_test")) return;
  if (!KEY_ID_PARAM_RE.test(req.params.id)) {
    res.status(404).json({ error: "Key not found.", code: "not_found" });
    return;
  }
  try {
    const result = await testOwnerKey(req.authUser!.id, req.params.id);
    if (!result) {
      res.status(404).json({ error: "Key not found.", code: "not_found" });
      return;
    }
    res.json({ vault: getKeyVaultStatus(), ...result });
  } catch (error) {
    handleVaultMutationError(res, error);
  }
});

router.delete("/keys/:id", async (req, res) => {
  if (!handleRateLimit(req, res, "keys_mutate")) return;
  if (!KEY_ID_PARAM_RE.test(req.params.id)) {
    res.status(404).json({ error: "Key not found.", code: "not_found" });
    return;
  }
  try {
    const deleted = await deleteOwnerKey(req.authUser!.id, req.params.id);
    if (!deleted) {
      res.status(404).json({ error: "Key not found.", code: "not_found" });
      return;
    }
    res.json({ vault: getKeyVaultStatus(), deleted: true, id: req.params.id });
  } catch (error) {
    handleVaultMutationError(res, error);
  }
});

router.delete("/keys", async (req, res) => {
  if (!handleRateLimit(req, res, "keys_mutate")) return;
  try {
    const deletedCount = await deleteAllOwnerKeys(req.authUser!.id);
    res.json({ vault: getKeyVaultStatus(), deleted: true, deletedCount });
  } catch (error) {
    handleVaultMutationError(res, error);
  }
});

router.use("/keys", (_req, res) => {
  res.status(404).json({ error: "Key vault endpoint not found.", code: "not_found" });
});

export default router;
