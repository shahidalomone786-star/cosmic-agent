import { Router, type IRouter, type Request, type Response } from "express";
import type { ErenMemoryCategory } from "@workspace/db";
import {
  assembleErenMemoryContext,
  clearAllPersonalMemoryForUser,
  clearProjectMemoryForUser,
  deleteMemoryForUser,
  extractAndConsolidateMemories,
  getAdaptiveLearningSignals,
  getMemoryById,
  getMemoryPreferences,
  getMemorySourcesForUser,
  getMemoryVersionsForUser,
  handleExplicitMemoryCommand,
  listMemoriesForUser,
  listProjectSnapshots,
  searchMemoriesHybrid,
  updateMemoryItem,
  updateMemoryPreferences,
  updateProjectSnapshotFromExecution,
  upsertProjectSnapshot,
} from "../eren/memory";
import {
  canReadWorkspace,
  canWriteWorkspace,
  enforceUserRateLimit,
  resolveWorkspaceAccess,
  UserRateLimitError,
} from "../ruflo/phase13-governance";

const router: IRouter = Router();

function requireUserId(req: Request, res: Response): string | undefined {
  const userId = req.authUser?.id;
  if (!userId) {
    res
      .status(401)
      .json({ error: "Authentication required.", code: "unauthorized" });
    return undefined;
  }
  return userId;
}

async function assertProjectScopeAccess(
  userId: string,
  projectId: string | undefined,
  write: boolean,
): Promise<boolean> {
  if (!projectId || projectId === "default") return true;
  const access = await resolveWorkspaceAccess(userId, projectId);
  if (!access) return true; // Non-workspace logical project IDs stay user-isolated via userId FK
  return write ? canWriteWorkspace(access.role) : canReadWorkspace(access.role);
}

router.use("/memory", (req, res, next) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  try {
    enforceUserRateLimit(userId, "api");
    next();
  } catch (err) {
    if (err instanceof UserRateLimitError) {
      res
        .status(429)
        .json({ error: err.message, retryAfterSeconds: err.retryAfterSeconds });
      return;
    }
    next(err);
  }
});

router.get("/memory/preferences", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  try {
    const preferences = await getMemoryPreferences(userId);
    res.json({ preferences });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : "Failed to load memory preferences.",
    });
  }
});

router.put("/memory/preferences", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const patch: Record<string, unknown> = {};
    for (const key of [
      "autoMemoryEnabled",
      "captureProfileMemory",
      "captureProjectMemory",
      "captureEpisodicMemory",
      "captureProceduralMemory",
      "captureProjectSnapshots",
      "allowEmbeddings",
    ] as const) {
      if (typeof body[key] === "boolean") {
        patch[key] = body[key];
      }
    }
    if (
      body.defaultRetentionDays === null ||
      (typeof body.defaultRetentionDays === "number" &&
        Number.isFinite(body.defaultRetentionDays) &&
        body.defaultRetentionDays >= 1 &&
        body.defaultRetentionDays <= 3650)
    ) {
      patch.defaultRetentionDays =
        body.defaultRetentionDays === null
          ? null
          : Math.round(body.defaultRetentionDays);
    }
    if (
      body.preferredResponseStyle &&
      typeof body.preferredResponseStyle === "object" &&
      !Array.isArray(body.preferredResponseStyle)
    ) {
      patch.preferredResponseStyle = body.preferredResponseStyle as Record<
        string,
        unknown
      >;
    }

    const preferences = await updateMemoryPreferences(userId, patch);
    res.json({ preferences });
  } catch (err) {
    res.status(400).json({
      error:
        err instanceof Error ? err.message : "Failed to update memory preferences.",
    });
  }
});

router.get("/memory/snapshots", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  try {
    const projectId =
      typeof req.query.projectId === "string" && req.query.projectId.trim()
        ? req.query.projectId.trim()
        : undefined;
    if (!(await assertProjectScopeAccess(userId, projectId, false))) {
      res.status(403).json({ error: "Access denied for this project." });
      return;
    }
    const snapshots = await listProjectSnapshots(userId, projectId, 20);
    res.json({ snapshots, latest: snapshots[0] ?? null });
  } catch (err) {
    res.status(500).json({
      error:
        err instanceof Error ? err.message : "Failed to load project snapshots.",
    });
  }
});

router.post("/memory/snapshots/:projectId/refresh", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  try {
    const projectId = req.params.projectId.trim() || "default";
    if (!(await assertProjectScopeAccess(userId, projectId, true))) {
      res.status(403).json({ error: "Write access denied for this project." });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const snapshot =
      typeof body.architectureSummary === "string" ||
      Array.isArray(body.techStack) ||
      Array.isArray(body.completedFeatures) ||
      Array.isArray(body.pendingFeatures)
        ? (
            await upsertProjectSnapshot({
              userId,
              projectId,
              projectName:
                typeof body.projectName === "string"
                  ? body.projectName
                  : projectId,
              architectureSummary:
                typeof body.architectureSummary === "string"
                  ? body.architectureSummary
                  : undefined,
              techStack: Array.isArray(body.techStack)
                ? body.techStack.map(String)
                : undefined,
              currentPhase:
                typeof body.currentPhase === "string"
                  ? body.currentPhase
                  : undefined,
              completedFeatures: Array.isArray(body.completedFeatures)
                ? body.completedFeatures.map(String)
                : undefined,
              pendingFeatures: Array.isArray(body.pendingFeatures)
                ? body.pendingFeatures.map(String)
                : undefined,
              importantFiles: Array.isArray(body.importantFiles)
                ? body.importantFiles.map(String)
                : undefined,
              knownLimitations: Array.isArray(body.knownLimitations)
                ? body.knownLimitations.map(String)
                : undefined,
              recentDecisions: Array.isArray(body.recentDecisions)
                ? body.recentDecisions.map(String)
                : undefined,
              outstandingBugs: Array.isArray(body.outstandingBugs)
                ? body.outstandingBugs.map(String)
                : undefined,
            })
          ).snapshot
        : await updateProjectSnapshotFromExecution({
            userId,
            projectId,
            projectName:
              typeof body.projectName === "string"
                ? body.projectName
                : projectId,
            summary:
              typeof body.summary === "string" ? body.summary : undefined,
          });
    res.json({ snapshot });
  } catch (err) {
    res.status(400).json({
      error:
        err instanceof Error ? err.message : "Failed to refresh project snapshot.",
    });
  }
});

router.get("/memory/learnings", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  try {
    const projectId =
      typeof req.query.projectId === "string" && req.query.projectId.trim()
        ? req.query.projectId.trim()
        : undefined;
    if (!(await assertProjectScopeAccess(userId, projectId, false))) {
      res.status(403).json({ error: "Access denied for this project." });
      return;
    }
    const signals = await getAdaptiveLearningSignals({
      userId,
      projectId,
      limit: 24,
    });
    res.json({ signals });
  } catch (err) {
    res.status(500).json({
      error:
        err instanceof Error
          ? err.message
          : "Failed to load adaptive learnings.",
    });
  }
});

router.post("/memory/command", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
    const projectId =
      typeof body.projectId === "string" && body.projectId.trim()
        ? body.projectId.trim()
        : "default";
    if (!prompt) {
      res.status(400).json({ error: "Command prompt is required." });
      return;
    }
    if (!(await assertProjectScopeAccess(userId, projectId, true))) {
      res.status(403).json({ error: "Write access denied for this project." });
      return;
    }
    const result = await handleExplicitMemoryCommand({
      userId,
      projectId,
      prompt,
    });
    res.json(result);
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : "Memory command failed.",
    });
  }
});

router.delete("/memory/project/:projectId", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  try {
    const projectId = req.params.projectId.trim() || "default";
    if (!(await assertProjectScopeAccess(userId, projectId, true))) {
      res.status(403).json({ error: "Write access denied for this project." });
      return;
    }
    const result = await clearProjectMemoryForUser(userId, projectId);
    res.json({ ok: true, projectId, ...result });
  } catch (err) {
    res.status(500).json({
      error:
        err instanceof Error ? err.message : "Failed to clear project memory.",
    });
  }
});

router.delete("/memory/all", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  try {
    const result = await clearAllPersonalMemoryForUser(userId);
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({
      error:
        err instanceof Error
          ? err.message
          : "Failed to clear all personal memories.",
    });
  }
});

router.get("/memory", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  try {
    const projectId =
      typeof req.query.projectId === "string" && req.query.projectId.trim()
        ? req.query.projectId.trim()
        : undefined;
    if (!(await assertProjectScopeAccess(userId, projectId, false))) {
      res.status(403).json({ error: "Access denied for this project." });
      return;
    }
    const scope =
      req.query.scope === "user" || req.query.scope === "project"
        ? req.query.scope
        : "all";
    const category =
      typeof req.query.category === "string" &&
      ["user_profile", "project", "episodic", "procedural"].includes(
        req.query.category,
      )
        ? (req.query.category as ErenMemoryCategory)
        : undefined;
    const q =
      typeof req.query.q === "string"
        ? req.query.q.trim()
        : typeof req.query.query === "string"
          ? req.query.query.trim()
          : "";

    if (q) {
      const matches = await searchMemoriesHybrid({
        userId,
        projectId,
        query: q,
        scope,
        categories: category ? [category] : undefined,
        limit: 40,
      });
      const bundle = await assembleErenMemoryContext({
        userId,
        projectId: projectId ?? "default",
        query: q,
        forceIncludeWhenDisabled: true,
        recordUsage: false,
      });
      res.json({
        memories: matches.map((m) => ({
          ...m.memory,
          relevanceScore: m.relevanceScore,
          matchedTerms: m.matchedTerms,
        })),
        attribution: bundle.attribution,
      });
      return;
    }

    const memories = await listMemoriesForUser({
      userId,
      projectId,
      scope,
      category,
      status: req.query.status === "all" ? "all" : "active",
      includeSources: req.query.includeSources !== "false",
      limit: 120,
    });
    res.json({ memories });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : "Failed to list memories.",
    });
  }
});

router.post("/memory", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const title = typeof body.title === "string" ? body.title.trim() : "";
    const content = typeof body.content === "string" ? body.content.trim() : "";
    if (!title || !content) {
      res.status(400).json({ error: "Both title and content are required." });
      return;
    }
    const scope = body.scope === "user" ? "user" : "project";
    const projectId =
      scope === "project"
        ? typeof body.projectId === "string" && body.projectId.trim()
          ? body.projectId.trim()
          : "default"
        : undefined;
    if (!(await assertProjectScopeAccess(userId, projectId, true))) {
      res.status(403).json({ error: "Write access denied for this project." });
      return;
    }
    const category = (
      typeof body.category === "string" &&
      ["user_profile", "project", "episodic", "procedural"].includes(
        body.category,
      )
        ? body.category
        : scope === "user"
          ? "user_profile"
          : "project"
    ) as ErenMemoryCategory;
    const memoryKind =
      typeof body.memoryKind === "string" && body.memoryKind.trim()
        ? body.memoryKind.trim()
        : scope === "user"
          ? "preference"
          : "decision";
    const importance =
      typeof body.importance === "number"
        ? Math.max(1, Math.min(100, Math.round(body.importance)))
        : 80;

    const batch = await extractAndConsolidateMemories({
      userId,
      projectId,
      bypassAutoToggle: true,
      candidates: [
        {
          scope,
          projectId,
          category,
          memoryKind,
          title,
          content,
          importance,
          confidence: 0.96,
          sourcePrecedence: "explicit_user",
          sourceType: "ui_edit",
          excerpt: content.slice(0, 260),
          trustLevel: "user",
        },
      ],
    });

    if (
      batch.rejectedCount > 0 &&
      batch.savedIds.length === 0 &&
      batch.deduplicatedCount === 0
    ) {
      res.status(400).json({
        error:
          "Memory rejected: potential secret/credential/prompt-injection or conflict with higher-precedence rule.",
      });
      return;
    }

    const saved = batch.savedIds[0]
      ? await getMemoryById(userId, batch.savedIds[0])
      : null;

    res.status(201).json({
      memory: saved,
      batch,
    });
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : "Failed to create memory.",
    });
  }
});

router.get("/memory/:id/sources", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  try {
    const existing = await getMemoryById(userId, req.params.id);
    if (!existing) {
      res.status(404).json({ error: "Memory not found." });
      return;
    }
    const [sources, versions] = await Promise.all([
      getMemorySourcesForUser(userId, existing.memoryTable, existing.id),
      getMemoryVersionsForUser(userId, existing.memoryTable, existing.id),
    ]);
    res.json({ memory: existing, sources, versions });
  } catch (err) {
    res.status(500).json({
      error:
        err instanceof Error ? err.message : "Failed to load memory sources.",
    });
  }
});

router.patch("/memory/:id", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const memory = await updateMemoryItem({
      userId,
      memoryId: req.params.id,
      title: typeof body.title === "string" ? body.title : undefined,
      content: typeof body.content === "string" ? body.content : undefined,
      category:
        typeof body.category === "string" &&
        ["user_profile", "project", "episodic", "procedural"].includes(
          body.category,
        )
          ? (body.category as ErenMemoryCategory)
          : undefined,
      memoryKind:
        typeof body.memoryKind === "string" ? body.memoryKind : undefined,
      importance:
        typeof body.importance === "number" ? body.importance : undefined,
      isUserEdit: true,
      reason:
        typeof body.reason === "string" && body.reason.trim()
          ? body.reason.trim()
          : "Corrected by user",
    });
    res.json({ memory });
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : "Failed to update memory.",
    });
  }
});

router.delete("/memory/:id", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  try {
    const result = await deleteMemoryForUser(userId, req.params.id);
    if (!result.deleted) {
      res.status(404).json({ error: "Memory not found." });
      return;
    }
    res.json({ ok: true, id: req.params.id, ...result });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : "Failed to delete memory.",
    });
  }
});

export default router;
