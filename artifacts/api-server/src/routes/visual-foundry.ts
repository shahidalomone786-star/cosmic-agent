import { Router, type IRouter, type Request, type Response } from "express";
import {
  visualFoundryService,
  type NormalizedVisualAsset,
  type VisualAssetType,
  type VisualCategoryId,
  type VisualLicensePolicy,
} from "../visual-foundry";

const router: IRouter = Router();

function paramStr(val: string | string[] | undefined): string {
  if (Array.isArray(val)) return val[0] ?? "";
  return typeof val === "string" ? val : "";
}

function requireAuthUser(req: Request, res: Response): string | null {
  const userId = req.authUser?.id;
  if (!userId) {
    res.status(401).json({ error: "Authenticated user required." });
    return null;
  }
  return userId;
}

function mapErrorStatus(err: unknown): number {
  const msg = err instanceof Error ? err.message : String(err);
  if (/access denied|permission is required|unauthorized/i.test(msg)) return 403;
  if (/not found/i.test(msg)) return 404;
  if (/conflict/i.test(msg)) return 409;
  if (/blocked|rejected|unsupported|unsafe|exceeds|required|invalid/i.test(msg)) return 422;
  return 500;
}

// GET /visual-foundry/providers
router.get("/visual-foundry/providers", async (req: Request, res: Response) => {
  const userId = requireAuthUser(req, res);
  if (!userId) return;
  try {
    const providers = await visualFoundryService.listProviders();
    res.json({ ok: true, providers });
  } catch (err) {
    res.status(mapErrorStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /visual-foundry/search
router.get("/visual-foundry/search", async (req: Request, res: Response) => {
  const userId = requireAuthUser(req, res);
  if (!userId) return;
  try {
    const query = typeof req.query.q === "string" ? req.query.q : "";
    const category = (typeof req.query.category === "string" ? req.query.category : "all") as VisualCategoryId;
    const framework = typeof req.query.framework === "string" ? req.query.framework : undefined;
    const licensePolicy = (typeof req.query.license === "string" ? req.query.license : "any") as VisualLicensePolicy;
    const sort = req.query.sort === "recent" ? "recent" : "relevance";
    const page = typeof req.query.page === "string" ? Math.max(1, parseInt(req.query.page, 10) || 1) : 1;
    const limit = typeof req.query.limit === "string" ? Math.max(1, Math.min(48, parseInt(req.query.limit, 10) || 20)) : 20;
    const projectId = typeof req.query.projectId === "string" ? req.query.projectId : undefined;
    const providerIds =
      typeof req.query.providers === "string" && req.query.providers.trim()
        ? req.query.providers.split(",").map((s) => s.trim()).filter(Boolean)
        : undefined;
    const assetTypes =
      typeof req.query.types === "string" && req.query.types.trim()
        ? (req.query.types.split(",").map((s) => s.trim()).filter(Boolean) as VisualAssetType[])
        : undefined;
    const styleTags =
      typeof req.query.style === "string" && req.query.style.trim()
        ? req.query.style.split(",").map((s) => s.trim()).filter(Boolean)
        : undefined;

    const result = await visualFoundryService.searchCatalog({
      query,
      category,
      framework,
      license_policy: licensePolicy,
      sort,
      page,
      limit,
      provider_ids: providerIds,
      asset_types: assetTypes,
      style_tags: styleTags,
      ownerId: userId,
      projectId,
    });

    res.json({ ok: true, ...result, provider_statuses: result.provider_results });
  } catch (err) {
    res.status(mapErrorStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /visual-foundry/assets/:assetId
router.get("/visual-foundry/assets/:assetId", async (req: Request, res: Response) => {
  const userId = requireAuthUser(req, res);
  if (!userId) return;
  try {
    const assetId = decodeURIComponent(paramStr(req.params.assetId));
    const projectId = typeof req.query.projectId === "string" ? req.query.projectId : undefined;
    const detail = await visualFoundryService.getAssetById(assetId, {
      ownerId: userId,
      projectId,
    });
    if (!detail) {
      res.status(404).json({ error: `Visual asset '${assetId}' not found.` });
      return;
    }
    res.json({ ok: true, ...detail });
  } catch (err) {
    res.status(mapErrorStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Favorites (Account-scoped)
router.get("/visual-foundry/favorites", async (req: Request, res: Response) => {
  const userId = requireAuthUser(req, res);
  if (!userId) return;
  try {
    const favorites = await visualFoundryService.listFavorites(userId);
    res.json({ ok: true, favorites });
  } catch (err) {
    res.status(mapErrorStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.post("/visual-foundry/favorites", async (req: Request, res: Response) => {
  const userId = requireAuthUser(req, res);
  if (!userId) return;
  try {
    const body = (req.body ?? {}) as { assetId?: string; assetSnapshot?: NormalizedVisualAsset };
    if (!body.assetId) {
      res.status(422).json({ error: "assetId is required." });
      return;
    }
    const result = await visualFoundryService.addFavorite(userId, body.assetId, body.assetSnapshot);
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(mapErrorStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.delete("/visual-foundry/favorites/:assetId", async (req: Request, res: Response) => {
  const userId = requireAuthUser(req, res);
  if (!userId) return;
  try {
    const assetId = decodeURIComponent(paramStr(req.params.assetId));
    const result = await visualFoundryService.removeFavorite(userId, assetId);
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(mapErrorStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Collections (Curated + User)
router.get("/visual-foundry/collections", async (req: Request, res: Response) => {
  const userId = requireAuthUser(req, res);
  if (!userId) return;
  try {
    const collections = await visualFoundryService.listCollections(userId);
    res.json({
      ok: true,
      collections,
      curated: collections.filter((c) => c.kind === "curated"),
      user: collections.filter((c) => c.kind === "user"),
    });
  } catch (err) {
    res.status(mapErrorStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.post("/visual-foundry/collections", async (req: Request, res: Response) => {
  const userId = requireAuthUser(req, res);
  if (!userId) return;
  try {
    const body = (req.body ?? {}) as { name?: string; description?: string; tags?: string[] };
    const created = await visualFoundryService.createCollection(userId, {
      name: String(body.name ?? ""),
      description: body.description,
      tags: body.tags,
    });
    res.status(201).json({ ok: true, collection: created });
  } catch (err) {
    res.status(mapErrorStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.delete("/visual-foundry/collections/:collectionId", async (req: Request, res: Response) => {
  const userId = requireAuthUser(req, res);
  if (!userId) return;
  try {
    const result = await visualFoundryService.deleteCollection(userId, paramStr(req.params.collectionId));
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(mapErrorStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.post("/visual-foundry/collections/:collectionId/items", async (req: Request, res: Response) => {
  const userId = requireAuthUser(req, res);
  if (!userId) return;
  try {
    const body = (req.body ?? {}) as { assetId?: string; assetSnapshot?: NormalizedVisualAsset };
    if (!body.assetId) {
      res.status(422).json({ error: "assetId is required." });
      return;
    }
    const result = await visualFoundryService.addItemToCollection(
      userId,
      paramStr(req.params.collectionId),
      body.assetId,
      body.assetSnapshot,
    );
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(mapErrorStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.delete(
  "/visual-foundry/collections/:collectionId/items/:assetId",
  async (req: Request, res: Response) => {
    const userId = requireAuthUser(req, res);
    if (!userId) return;
    try {
      const result = await visualFoundryService.removeItemFromCollection(
        userId,
        paramStr(req.params.collectionId),
        decodeURIComponent(paramStr(req.params.assetId)),
      );
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(mapErrorStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
    }
  },
);

// Project / Session Attachments
router.get("/visual-foundry/projects/:projectId/attachments", async (req: Request, res: Response) => {
  const userId = requireAuthUser(req, res);
  if (!userId) return;
  try {
    const sessionId = typeof req.query.sessionId === "string" ? req.query.sessionId : undefined;
    const attachments = await visualFoundryService.listProjectAttachments(
      userId,
      paramStr(req.params.projectId),
      sessionId,
    );
    res.json({ ok: true, attachments });
  } catch (err) {
    res.status(mapErrorStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.post("/visual-foundry/projects/:projectId/attachments", async (req: Request, res: Response) => {
  const userId = requireAuthUser(req, res);
  if (!userId) return;
  try {
    const body = (req.body ?? {}) as {
      assetId?: string;
      sessionId?: string | null;
      intendedRole?: string;
      intendedUsage?: string;
      assetSnapshot?: NormalizedVisualAsset;
    };
    if (!body.assetId) {
      res.status(422).json({ error: "assetId is required." });
      return;
    }
    const attachment = await visualFoundryService.attachAssetToProject({
      userId,
      projectId: paramStr(req.params.projectId),
      sessionId: body.sessionId ?? null,
      assetId: body.assetId,
      intendedRole: body.intendedRole,
      intendedUsage: body.intendedUsage,
      assetSnapshot: body.assetSnapshot,
    });
    res.status(201).json({ ok: true, attachment });
  } catch (err) {
    res.status(mapErrorStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.delete(
  "/visual-foundry/projects/:projectId/attachments/:attachmentId",
  async (req: Request, res: Response) => {
    const userId = requireAuthUser(req, res);
    if (!userId) return;
    try {
      const result = await visualFoundryService.removeProjectAttachment(
        userId,
        paramStr(req.params.projectId),
        paramStr(req.params.attachmentId),
      );
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(mapErrorStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
    }
  },
);

// Project Design Brief (Design DNA Foundation)
router.get("/visual-foundry/projects/:projectId/design-brief", async (req: Request, res: Response) => {
  const userId = requireAuthUser(req, res);
  if (!userId) return;
  try {
    const brief = await visualFoundryService.getDesignBrief(userId, paramStr(req.params.projectId));
    res.json({ ok: true, design_brief: brief });
  } catch (err) {
    res.status(mapErrorStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.put("/visual-foundry/projects/:projectId/design-brief", async (req: Request, res: Response) => {
  const userId = requireAuthUser(req, res);
  if (!userId) return;
  try {
    const brief = await visualFoundryService.upsertDesignBrief(
      userId,
      paramStr(req.params.projectId),
      (req.body ?? {}) as Record<string, unknown>,
    );
    res.json({ ok: true, design_brief: brief });
  } catch (err) {
    res.status(mapErrorStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Project Design DNA (Full Structured System + Workspace Inspection + Locks)
router.get("/visual-foundry/projects/:projectId/design-dna", async (req: Request, res: Response) => {
  const userId = requireAuthUser(req, res);
  if (!userId) return;
  try {
    const dna = await visualFoundryService.getDesignDna(
      userId,
      paramStr(req.params.projectId),
      { inspectWorkspace: req.query.inspect !== "false" },
    );
    res.json({ ok: true, design_dna: dna });
  } catch (err) {
    res.status(mapErrorStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.put("/visual-foundry/projects/:projectId/design-dna", async (req: Request, res: Response) => {
  const userId = requireAuthUser(req, res);
  if (!userId) return;
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const result = await visualFoundryService.upsertDesignDna({
      userId,
      projectId: paramStr(req.params.projectId),
      incoming: body,
      actor: "user",
      lockFields: Array.isArray(body.lock_fields)
        ? body.lock_fields.map((x) => String(x))
        : undefined,
      unlockFields: Array.isArray(body.unlock_fields)
        ? body.unlock_fields.map((x) => String(x))
        : undefined,
    });
    res.json({
      ok: true,
      design_dna: result.dna,
      applied_fields: result.applied_fields,
      preserved_locked_fields: result.preserved_locked_fields,
      warnings: result.warnings,
    });
  } catch (err) {
    res.status(mapErrorStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Project Provenance Records
router.get("/visual-foundry/projects/:projectId/provenance", async (req: Request, res: Response) => {
  const userId = requireAuthUser(req, res);
  if (!userId) return;
  try {
    const provenance = await visualFoundryService.listProjectProvenance(
      userId,
      paramStr(req.params.projectId),
    );
    res.json({ ok: true, provenance });
  } catch (err) {
    res.status(mapErrorStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Private User Asset Upload
router.post("/visual-foundry/projects/:projectId/uploads", async (req: Request, res: Response) => {
  const userId = requireAuthUser(req, res);
  if (!userId) return;
  try {
    const body = (req.body ?? {}) as {
      filename?: string;
      title?: string;
      description?: string;
      assetType?: VisualAssetType;
      contentBase64?: string;
      licenseId?: string;
      tags?: string[];
    };
    if (!body.filename || !body.contentBase64) {
      res.status(422).json({ error: "filename and contentBase64 are required." });
      return;
    }
    const asset = await visualFoundryService.uploadUserAsset({
      userId,
      projectId: paramStr(req.params.projectId),
      filename: body.filename,
      title: body.title,
      description: body.description,
      assetType: body.assetType,
      contentBase64: body.contentBase64,
      licenseId: body.licenseId,
      tags: body.tags,
    });
    res.status(201).json({ ok: true, asset });
  } catch (err) {
    res.status(mapErrorStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Dry-run Plan & Verified Apply Endpoints
router.post("/visual-foundry/projects/:projectId/plans", async (req: Request, res: Response) => {
  const userId = requireAuthUser(req, res);
  if (!userId) return;
  try {
    const body = (req.body ?? {}) as {
      assetIds?: string[];
      sessionId?: string | null;
      targetStack?: string;
      intendedUsage?: string;
      targetPathOverrides?: Record<string, string>;
    };
    const plan = await visualFoundryService.planVisualInstall({
      userId,
      projectId: paramStr(req.params.projectId),
      sessionId: body.sessionId ?? null,
      assetIds: Array.isArray(body.assetIds) ? body.assetIds : [],
      targetStack: body.targetStack,
      intendedUsage: body.intendedUsage,
      targetPathOverrides: body.targetPathOverrides,
    });
    res.status(201).json({ ok: true, plan });
  } catch (err) {
    res.status(mapErrorStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.post(
  "/visual-foundry/projects/:projectId/plans/:planId/apply",
  async (req: Request, res: Response) => {
    const userId = requireAuthUser(req, res);
    if (!userId) return;
    try {
      const body = (req.body ?? {}) as { overwriteConflicts?: boolean; sessionId?: string | null };
      const result = await visualFoundryService.applyVisualInstall({
        userId,
        projectId: paramStr(req.params.projectId),
        planId: paramStr(req.params.planId),
        overwriteConflicts: body.overwriteConflicts === true,
        sessionId: body.sessionId ?? null,
      });
      res.json(result);
    } catch (err) {
      res.status(mapErrorStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
    }
  },
);

export default router;
