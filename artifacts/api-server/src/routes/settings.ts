import { Router, type IRouter } from "express";
import { getGitHubCredential, getGitHubCredentialStatus, removeGitHubCredential, saveGitHubCredential, updateGitHubCredentialStatus } from "../lib/github-credentials";
import { requireAuthenticatedUser } from "../middlewares/auth-middleware";
import { validateGitHubToken } from "../repository/github-provider";
import { providerManager } from "../ai/provider-manager";
import { createDefaultRufloToolRegistry } from "../ruflo/ruflo-tool-registry";
import { listRufloAuditRecords } from "../ruflo/ruflo-runtime";
import { buildControlCenterSnapshot } from "../ruflo/ruflo-control-center";
import { createUserSecret, deleteUserSecret, listUserSecrets, rotateUserSecret, SecretNameConflictError } from "../lib/user-secrets";
import { rufloToolAuditLog } from "../ruflo/ruflo-audit";
import { canManageWorkspace, canWriteWorkspace, enforceUserRateLimit, getWorkspaceAccess, recordGovernanceAudit, UserRateLimitError } from "../ruflo/phase13-governance";

const router: IRouter = Router();
const safe = (status: "connected" | "invalid" | "rate_limited" | "unavailable") => ({ connected: status === "connected", status });
const secretValue = (body: unknown): string => typeof (body as { value?: unknown })?.value === "string" ? (body as { value: string }).value : "";
const secretName = (body: unknown): string => typeof (body as { name?: unknown })?.name === "string" ? (body as { name: string }).name.trim() : "";
const projectScope = (req: { query: unknown; body?: unknown }): string | undefined => {
  const query = req.query as Record<string, unknown>;
  const body = req.body as Record<string, unknown> | undefined;
  return typeof query?.projectId === "string" ? query.projectId : typeof body?.projectId === "string" ? body.projectId : undefined;
};
async function secretScope(req: { authUser?: { id: string }; query: unknown; body?: unknown }, res: any, write = false) {
  const projectId = projectScope(req);
  if (!projectId) return { workspaceId: undefined, role: "owner" as const };
  const access = await getWorkspaceAccess(req.authUser!.id, projectId);
  if (!access) { res.status(404).json({ error: "Workspace project not found.", code: "workspace_not_found" }); return undefined; }
  if (write && !canWriteWorkspace(access.role)) { res.status(403).json({ error: "Your workspace role is read-only.", code: "workspace_forbidden" }); return undefined; }
  return { workspaceId: access.workspaceId, role: access.role };
}
function parseSecretDate(value: unknown): Date | null | undefined {
  if (value === null || value === undefined || value === "") return value === null ? null : undefined;
  if (typeof value !== "string") return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function recordSecretAudit(userId: string, action: "create" | "rotate" | "delete", secretId: string, riskLevel: "LOW" | "DESTRUCTIVE" = "LOW"): void {
  rufloToolAuditLog.record({
    sessionId: `control-center:${secretId}`,
    userId,
    toolId: `control-center.secret.${action}`,
    source: "ruflo",
    riskLevel,
    approvalStatus: "not_required",
    executionStatus: "completed",
  });
}

router.get("/settings/github", async (req, res): Promise<void> => {
  const user = requireAuthenticatedUser(req, res);
  if (!user) return;
  res.json(await getGitHubCredentialStatus(user.id));
});

router.post("/settings/github", async (req, res): Promise<void> => {
  const user = requireAuthenticatedUser(req, res);
  if (!user) return;
  const token = typeof req.body?.token === "string" ? req.body.token.trim() : "";
  if (!token || token.length > 500) {
    res.status(400).json({ error: "Enter a valid GitHub token." });
    return;
  }
  const result = await validateGitHubToken(token);
  await saveGitHubCredential(user.id, token, result.status, result.status === "connected");
  res.json(safe(result.status));
});

router.post("/settings/github/validate", async (req, res): Promise<void> => {
  const user = requireAuthenticatedUser(req, res);
  if (!user) return;
  const current = await getGitHubCredentialStatus(user.id);
  if (current.status === "not_connected") {
    res.json(current);
    return;
  }
  const credential = await getGitHubCredential(user.id);
  if (!credential) {
    res.json({ connected: false, status: "not_connected" });
    return;
  }
  const result = await validateGitHubToken(credential.token);
  if (result.status === "connected") {
    await updateGitHubCredentialStatus(user.id, "connected", true);
  } else if (result.status === "invalid" || result.status === "rate_limited" || result.status === "unavailable") {
    await updateGitHubCredentialStatus(user.id, result.status, false);
  }
  res.status(result.status === "rate_limited" ? 429 : 200).json(safe(result.status));
});

router.delete("/settings/github", async (req, res): Promise<void> => {
  const user = requireAuthenticatedUser(req, res);
  if (!user) return;
  await removeGitHubCredential(user.id);
  res.json({ connected: false, status: "not_connected" });
});

router.get("/settings/secrets", async (req, res): Promise<void> => {
  const user = requireAuthenticatedUser(req, res);
  if (!user) return;
  const scope = await secretScope(req, res);
  if (!scope) return;
  res.json(await listUserSecrets(user.id, scope.workspaceId));
});

router.post("/settings/secrets", async (req, res): Promise<void> => {
  const user = requireAuthenticatedUser(req, res);
  if (!user) return;
  const name = secretName(req.body);
  const value = secretValue(req.body);
  if (!name || name.length > 120 || !value || value.length > 10_000) {
    res.status(400).json({ error: "Enter a secret name and value." });
    return;
  }
  try {
    enforceUserRateLimit(user.id, "secret");
    const scope = await secretScope(req, res, true);
    if (!scope) return;
    const secret = await createUserSecret(user.id, name, value, scope.workspaceId, parseSecretDate(req.body?.expiresAt), parseSecretDate(req.body?.rotationReminderAt));
    recordSecretAudit(user.id, "create", secret.id);
    await recordGovernanceAudit({ userId: user.id, workspaceId: scope.workspaceId, action: "secret.create", resourceType: "secret", resourceId: secret.id });
    res.status(201).json(secret);
  } catch (error) {
    if (error instanceof UserRateLimitError) { res.status(429).setHeader("Retry-After", error.retryAfterSeconds).json({ error: error.message, code: "rate_limited" }); return; }
    if (error instanceof SecretNameConflictError) {
      res.status(409).json({ error: "A secret with this name already exists." });
      return;
    }
    res.status(500).json({ error: "Secret could not be stored securely." });
  }
});

router.post("/settings/secrets/:secretId/rotate", async (req, res): Promise<void> => {
  const user = requireAuthenticatedUser(req, res);
  if (!user) return;
  const value = secretValue(req.body);
  if (!value || value.length > 10_000) {
    res.status(400).json({ error: "Enter a replacement value." });
    return;
  }
  try { enforceUserRateLimit(user.id, "secret"); } catch (error) { if (error instanceof UserRateLimitError) { res.status(429).setHeader("Retry-After", error.retryAfterSeconds).json({ error: error.message, code: "rate_limited" }); return; } throw error; }
  const scope = await secretScope(req, res, true);
  if (!scope) return;
  const secret = await rotateUserSecret(user.id, req.params.secretId, value, scope.workspaceId, parseSecretDate(req.body?.expiresAt), parseSecretDate(req.body?.rotationReminderAt));
  if (!secret) {
    res.status(404).json({ error: "Secret not found." });
    return;
  }
  recordSecretAudit(user.id, "rotate", secret.id);
  await recordGovernanceAudit({ userId: user.id, workspaceId: scope.workspaceId, action: "secret.rotate", resourceType: "secret", resourceId: secret.id });
  res.json(secret);
});

router.delete("/settings/secrets/:secretId", async (req, res): Promise<void> => {
  const user = requireAuthenticatedUser(req, res);
  if (!user) return;
  try { enforceUserRateLimit(user.id, "secret"); } catch (error) { if (error instanceof UserRateLimitError) { res.status(429).setHeader("Retry-After", error.retryAfterSeconds).json({ error: error.message, code: "rate_limited" }); return; } throw error; }
  const scope = await secretScope(req, res, true);
  if (!scope || !canManageWorkspace(scope.role)) { if (scope) res.status(403).json({ error: "Only the workspace owner can delete a scoped secret.", code: "workspace_forbidden" }); return; }
  const deleted = await deleteUserSecret(user.id, req.params.secretId, scope.workspaceId);
  if (!deleted) {
    res.status(404).json({ error: "Secret not found." });
    return;
  }
  recordSecretAudit(user.id, "delete", req.params.secretId, "DESTRUCTIVE");
  await recordGovernanceAudit({ userId: user.id, workspaceId: scope.workspaceId, action: "secret.delete", resourceType: "secret", resourceId: req.params.secretId });
  res.status(204).send();
});

router.get("/settings/control-center", async (req, res): Promise<void> => {
  const user = requireAuthenticatedUser(req, res);
  if (!user) return;

  const github = await getGitHubCredentialStatus(user.id);
  const scope = await secretScope(req, res);
  if (!scope) return;
  const secrets = await listUserSecrets(user.id, scope.workspaceId);
  const registry = createDefaultRufloToolRegistry();
  const tools = registry.list();
  const auditRecords = listRufloAuditRecords({ userId: user.id });
  res.json(buildControlCenterSnapshot({
    github,
    secretCount: secrets.length,
    tools,
    auditRecords,
    models: providerManager.getModels(),
  }));
});

router.get("/settings/model-preference", async (req, res): Promise<void> => {
  const user = requireAuthenticatedUser(req, res);
  if (!user) return;
  const { db, userModelPreferencesTable } = await import("@workspace/db");
  const { eq } = await import("drizzle-orm");
  const { DEFAULT_WORKHORSE_MODEL_ID } = await import("@workspace/api-zod");

  const rows = await db
    .select()
    .from(userModelPreferencesTable)
    .where(eq(userModelPreferencesTable.userId, user.id))
    .limit(1);
  const row = rows[0];
  res.json({
    selectedModelId: row?.selectedModelId ?? DEFAULT_WORKHORSE_MODEL_ID,
    allowModelFallback: row ? Boolean(row.allowModelFallback) : true,
    preferredProviderFilter: row?.preferredProviderFilter ?? "all",
    preferredCapabilities: Array.isArray(row?.preferredCapabilities) ? row.preferredCapabilities : [],
    updatedAt: row?.updatedAt ? new Date(row.updatedAt).toISOString() : null,
  });
});

router.put("/settings/model-preference", async (req, res): Promise<void> => {
  const user = requireAuthenticatedUser(req, res);
  if (!user) return;

  const body = (req.body ?? {}) as {
    selectedModelId?: unknown;
    allowModelFallback?: unknown;
    preferredProviderFilter?: unknown;
    preferredCapabilities?: unknown;
  };
  const selectedModelId =
    typeof body.selectedModelId === "string" ? body.selectedModelId.trim() : "";
  if (!selectedModelId || selectedModelId.length > 160) {
    res.status(400).json({ error: "A valid verified model ID is required.", code: "invalid_model" });
    return;
  }

  const { getApprovedModel } = await import("../ai/model-registry");
  const { parseProviderPrefixedModelId } = await import("../ai/provider-manager");
  const { listOwnerKeys } = await import("../keys/key-vault-service");

  const approved = getApprovedModel(selectedModelId);
  let valid = Boolean(approved);
  if (!valid) {
    const prefixed = parseProviderPrefixedModelId(selectedModelId);
    const ownerKeys = await listOwnerKeys(user.id).catch(() => []);
    for (const key of ownerKeys) {
      if (key.status === "disabled" || key.status === "revoked") continue;
      if (
        (prefixed &&
          key.provider === prefixed.provider &&
          key.availableModels?.some((m) => m.id === prefixed.rawModelId)) ||
        key.availableModels?.some((m) => m.id === selectedModelId)
      ) {
        valid = true;
        break;
      }
    }
  }

  if (!valid) {
    res.status(400).json({
      error: `Model '${selectedModelId}' is not a verified selectable production model or active discovered user model.`,
      code: "unverified_model",
    });
    return;
  }

  const allowModelFallback = body.allowModelFallback === false ? 0 : 1;
  const preferredProviderFilter =
    typeof body.preferredProviderFilter === "string" &&
    ["all", "gemini", "nvidia", "openai", "anthropic", "groq"].includes(
      body.preferredProviderFilter.trim(),
    )
      ? body.preferredProviderFilter.trim()
      : "all";
  const preferredCapabilities = Array.isArray(body.preferredCapabilities)
    ? body.preferredCapabilities
        .filter((c): c is string => typeof c === "string" && c.trim().length > 0)
        .map((c) => c.trim())
        .slice(0, 12)
    : [];

  const { db, userModelPreferencesTable } = await import("@workspace/db");
  const { eq } = await import("drizzle-orm");
  const now = new Date();
  const existing = await db
    .select({ userId: userModelPreferencesTable.userId })
    .from(userModelPreferencesTable)
    .where(eq(userModelPreferencesTable.userId, user.id))
    .limit(1);

  if (existing[0]) {
    await db
      .update(userModelPreferencesTable)
      .set({
        selectedModelId,
        allowModelFallback,
        preferredProviderFilter,
        preferredCapabilities,
        updatedAt: now,
      })
      .where(eq(userModelPreferencesTable.userId, user.id));
  } else {
    await db.insert(userModelPreferencesTable).values({
      userId: user.id,
      selectedModelId,
      allowModelFallback,
      preferredProviderFilter,
      preferredCapabilities,
      updatedAt: now,
    });
  }

  res.json({
    selectedModelId,
    allowModelFallback: Boolean(allowModelFallback),
    preferredProviderFilter,
    preferredCapabilities,
    updatedAt: now.toISOString(),
  });
});

export default router;