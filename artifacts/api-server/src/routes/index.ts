import { Router, type IRouter } from "express";
import healthRouter from "./health";
import aiRouter from "./ai";
import repositoryRouter from "./repository";
import authRouter from "./auth";
import settingsRouter from "./settings";
import { getPreview, proxyPreview, startPreview, stopPreview } from "../preview-runtime";
import { findWorkspaceProposal, getRegisteredProposal } from "../repository/patch-executor";
import workspaceRouter from "./workspace";
import pixStudioRouter from "./pix-studio";
import rufloRouter from "./ruflo";
import chatRouter from "./chat";
import independentAgentRouter from "./independent-agent";
import erenRouter, { erenPreviewPublicRouter } from "./eren";
import libraryRouter from "./library";
import keysRouter from "./keys";
import visualFoundryRouter from "./visual-foundry";
import mobileAutonomyRouter from "./mobile-autonomy";
import cloudBrowserRouter from "./cloud-browser";
import memoryRouter from "./memory";
import mcpStoreRouter from "./mcp-store";
import androidDeviceRouter from "./android-device";
import speechRouter from "./speech";

const router: IRouter = Router();

router.use(healthRouter);
router.use(erenPreviewPublicRouter);
router.use(androidDeviceRouter);
router.use(authRouter);
router.use(keysRouter);
router.use(aiRouter);
router.use(repositoryRouter);
router.use(settingsRouter);
router.use(workspaceRouter);
router.use(pixStudioRouter);
router.use(rufloRouter);
router.use(independentAgentRouter);
router.use(erenRouter);
router.use(speechRouter);
router.use(chatRouter);
router.use(libraryRouter);
router.use(visualFoundryRouter);
router.use(mobileAutonomyRouter);
router.use(cloudBrowserRouter);
router.use(memoryRouter);
router.use(mcpStoreRouter);

router.use((req, res, next) => {
  if (!req.path.startsWith("/preview")) { next(); return; }
  if (!req.authUser) { res.status(401).json({ error: "Authenticated user required." }); return; }
  next();
});
router.get("/preview/:proposalId/status", (req, res) => {
  try { res.json(getPreview(req.params.proposalId, req.authUser?.id)); }
  catch (error) { res.status(404).json({ error: error instanceof Error ? error.message : "Preview not found." }); }
});
router.post("/preview/:proposalId/start", async (req, res) => {
  try { res.json(await startPreview(req.params.proposalId, req.authUser?.id)); }
  catch (error) { res.status(422).json({ error: error instanceof Error ? error.message : "Preview could not start." }); }
});
router.post("/preview/:proposalId/restart", async (req, res) => {
  try { res.json(await startPreview(req.params.proposalId, req.authUser?.id)); }
  catch (error) { res.status(422).json({ error: error instanceof Error ? error.message : "Preview could not restart." }); }
});
router.post("/preview/:proposalId/stop", async (req, res) => {
  try { res.json(await stopPreview(req.params.proposalId, req.authUser?.id)); }
  catch (error) { res.status(404).json({ error: error instanceof Error ? error.message : "Preview could not stop." }); }
});
router.use("/preview/:proposalId", (req, res) => { void proxyPreview(req, res, req.params.proposalId, req.authUser?.id); });

router.get("/workspace/:projectId/preview/status", (req, res) => {
  try {
    const proposalId = findWorkspaceProposal(req.authUser!.id, req.params.projectId);
    if (!proposalId) { res.status(404).json({ error: "No approved preview exists for this project." }); return; }
    res.json(getPreview(proposalId, req.authUser!.id));
  } catch (error) { res.status(404).json({ error: error instanceof Error ? error.message : "Preview not found." }); }
});

export default router;
