import { Router, type IRouter, type Request, type Response } from "express";
import {
  libraryStore,
  getUserSavedLibrary,
  toggleFavoriteLibraryItem,
  recordRecentLibraryItem,
} from "../library/library-service";

const router: IRouter = Router();

// GET /library/index - Overview statistics and sources
router.get("/library/index", (_req: Request, res: Response) => {
  const index = libraryStore.getIndex();
  res.json({
    ok: true,
    index,
  });
});

// GET /library/prompts - Paginated search and filtering
router.get("/library/prompts", (req: Request, res: Response) => {
  try {
    const q = typeof req.query.q === "string" ? req.query.q : undefined;
    const category = typeof req.query.category === "string" ? req.query.category : undefined;
    const tag = typeof req.query.tag === "string" ? req.query.tag : undefined;
    const featured = req.query.featured === "true" ? true : undefined;
    const page = typeof req.query.page === "string" ? parseInt(req.query.page, 10) : 1;
    const limit = typeof req.query.limit === "string" ? parseInt(req.query.limit, 10) : 24;

    const result = libraryStore.searchPrompts({ query: q, category, tag, featured, page, limit });
    const catalogIndex = libraryStore.getIndex();

    res.json({
      prompts: result.items,
      total: result.total,
      page: result.page,
      limit: result.limit,
      totalPages: result.totalPages,
      categories: catalogIndex?.promptCategories || {},
    });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : "Failed to query prompts." });
  }
});

// GET /library/skills - Paginated search and filtering
router.get("/library/skills", (req: Request, res: Response) => {
  try {
    const q = typeof req.query.q === "string" ? req.query.q : undefined;
    const category = typeof req.query.category === "string" ? req.query.category : undefined;
    const compatibility = (typeof req.query.compatibility === "string" ? req.query.compatibility : undefined) as
      | "compatible"
      | "requires-dependencies"
      | "all"
      | undefined;
    const tag = typeof req.query.tag === "string" ? req.query.tag : undefined;
    const featured = req.query.featured === "true" ? true : undefined;
    const page = typeof req.query.page === "string" ? parseInt(req.query.page, 10) : 1;
    const limit = typeof req.query.limit === "string" ? parseInt(req.query.limit, 10) : 24;

    const result = libraryStore.searchSkills({ query: q, category, compatibility, tag, featured, page, limit });
    const catalogIndex = libraryStore.getIndex();

    res.json({
      skills: result.items,
      total: result.total,
      page: result.page,
      limit: result.limit,
      totalPages: result.totalPages,
      categories: catalogIndex?.skillCategories || {},
    });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : "Failed to query skills." });
  }
});

// GET /library/skills/:id/content - Retrieve full SKILL.md and references
router.get("/library/skills/:id/content", (req: Request, res: Response) => {
  try {
    const rawId = req.params.id;
    const skillId = Array.isArray(rawId) ? rawId[0] : rawId;
    if (!skillId) {
      res.status(400).json({ error: "Skill ID is required." });
      return;
    }
    const data = libraryStore.getSkillContent(skillId);
    res.json({
      skill: data.skill,
      content: data.content,
      references: data.references,
    });
  } catch (error) {
    res.status(404).json({ error: error instanceof Error ? error.message : "Skill not found." });
  }
});

// POST /library/skills/resolve-context - Server-side resolution of multiple attached skills
router.post("/library/skills/resolve-context", (req: Request, res: Response) => {
  try {
    const skillIds = Array.isArray(req.body.skillIds)
      ? req.body.skillIds.filter((id: unknown): id is string => typeof id === "string")
      : [];

    const result = libraryStore.resolveSkillContext(skillIds);
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : "Could not resolve skill context." });
  }
});

// GET /library/saved - User-scoped favorites and recents
router.get("/library/saved", async (req: Request, res: Response) => {
  if (!req.authUser) {
    res.json({
      favoritePromptIds: [],
      favoriteSkillIds: [],
      recentPromptIds: [],
      recentSkillIds: [],
      preferences: {},
    });
    return;
  }
  const saved = await getUserSavedLibrary(req.authUser.id);
  res.json(saved);
});

// POST /library/saved/favorite - Toggle favorite
router.post("/library/saved/favorite", async (req: Request, res: Response) => {
  if (!req.authUser) {
    res.status(401).json({ error: "Sign in required to save favorites." });
    return;
  }
  const { itemType, itemId, isFavorite } = req.body as {
    itemType?: string;
    itemId?: string;
    isFavorite?: boolean;
  };
  if ((itemType !== "prompt" && itemType !== "skill") || !itemId || typeof isFavorite !== "boolean") {
    res.status(400).json({ error: "Invalid favorite parameters." });
    return;
  }
  await toggleFavoriteLibraryItem(req.authUser.id, itemType, itemId, isFavorite);
  res.json({ ok: true, isFavorite });
});

// POST /library/saved/recent - Record usage
router.post("/library/saved/recent", async (req: Request, res: Response) => {
  if (!req.authUser) {
    res.json({ ok: true, guest: true });
    return;
  }
  const { itemType, itemId } = req.body as { itemType?: string; itemId?: string };
  if ((itemType !== "prompt" && itemType !== "skill") || !itemId) {
    res.status(400).json({ error: "Invalid recent parameters." });
    return;
  }
  await recordRecentLibraryItem(req.authUser.id, itemType, itemId);
  res.json({ ok: true });
});

export default router;
