import express, { Router, type Request, type Response } from "express";
import { requireAuthenticatedUser } from "../middlewares/auth-middleware";
import {
  canWriteWorkspace,
  enforceUserRateLimit,
  resolveWorkspaceAccess,
  UserRateLimitError,
} from "../ruflo/phase13-governance";
import { PIX_STUDIO_FORK_MANIFEST } from "../pix-studio/code-server-fork-manifest";
import {
  getCodeServerInstancePublicState,
  proxyHttpToCodeServer,
  restartCodeServerInstance,
  startCodeServerInstance,
  stopCodeServerInstance,
} from "../pix-studio/code-server-runtime-manager";
import {
  commitWorkspaceStaged,
  compareBufferWithDisk,
  controlInteractiveDebugSession,
  copyWorkspacePath,
  createIdeSessionHandoff,
  discardWorkspaceGitChanges,
  evaluateInInteractiveDebugSession,
  executeWorkspaceTerminalCommand,
  getInteractiveDebugSessionState,
  getWorkspaceDiagnostics,
  getWorkspaceGitDiff,
  getWorkspaceGitStatus,
  getWorkspaceTreeSnapshot,
  initWorkspaceGitRepo,
  listWorkspaceOpenVsxExtensions,
  manageWorkspaceGitBranch,
  manageWorkspaceGitRemote,
  manageWorkspaceGitStash,
  PixStudioError,
  replaceAcrossWorkspaceFiles,
  resolveWorkspaceGitConflict,
  revokeIdeSessionHandoff,
  runWorkspaceDebugSession,
  setWorkspaceExtensionState,
  stageWorkspaceFile,
  startInteractiveDebugSession,
  unstageWorkspaceFile,
  verifyIdeSessionHandoffAsync,
} from "../pix-studio/pix-studio-service";

const router: Router = Router();
const bodyLimit = express.json({ limit: "2mb" });

function paramValue(value: string | string[] | undefined, fallback = "default"): string {
  return Array.isArray(value) ? value[0] ?? fallback : value ?? fallback;
}

function queryValue(value: unknown, fallback = ""): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return fallback;
}

function isHttpsRequest(req: Request): boolean {
  if (req.secure || process.env.NODE_ENV === "production") return true;
  const proto = String(req.headers["x-forwarded-proto"] ?? "").toLowerCase();
  if (proto.includes("https")) return true;
  const origin = String(req.headers.origin ?? "").toLowerCase();
  if (origin.startsWith("https://")) return true;
  const referer = String(req.headers.referer ?? "").toLowerCase();
  if (referer.startsWith("https://")) return true;
  return false;
}

function handoffCookieOptions(req: Request, projectId: string) {
  const https = isHttpsRequest(req);
  return {
    httpOnly: true,
    secure: https,
    sameSite: (https ? "none" : "lax") as "none" | "lax",
    partitioned: https,
    path: `/api/pix-studio/${encodeURIComponent(projectId)}/workbench`,
    maxAge: 15 * 60 * 1000,
  };
}

async function resolvePixStudioAccess(
  userId: string,
  projectId: string,
  write = false,
): Promise<{
  allowed: boolean;
  canWrite: boolean;
  ownerUserId: string;
  role: "owner" | "admin" | "collaborator" | "editor" | "viewer" | null;
}> {
  const result = await resolveWorkspaceAccess(userId, projectId);
  if (!result) {
    return { allowed: false, canWrite: false, ownerUserId: userId, role: null };
  }
  const writable = canWriteWorkspace(result.role);
  enforceUserRateLimit(userId, write ? "file_write" : "file_read");
  return {
    allowed: true,
    canWrite: writable,
    ownerUserId: result.ownerId,
    role: result.role,
  };
}

function sendError(res: Response, error: unknown): void {
  if (error instanceof UserRateLimitError) {
    res
      .status(429)
      .setHeader("Retry-After", error.retryAfterSeconds)
      .json({ error: error.message, code: "rate_limited" });
    return;
  }
  if (error instanceof PixStudioError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  const message = error instanceof Error ? error.message : "Pix Studio operation failed.";
  res.status(500).json({ error: message, code: "pix_studio_error" });
}

router.use((req, res, next) => {
  if (!requireAuthenticatedUser(req, res)) return;
  next();
});

router.get("/pix-studio/fork-manifest", (_req: Request, res: Response) => {
  res.json(PIX_STUDIO_FORK_MANIFEST);
});

router.get("/pix-studio/:projectId/snapshot", async (req: Request, res: Response) => {
  try {
    const projectId = paramValue(req.params.projectId);
    const access = await resolvePixStudioAccess(req.authUser!.id, projectId);
    if (!access.allowed) {
      res.status(403).json({ error: "Project workspace access denied.", code: "forbidden" });
      return;
    }
    const snapshot = await getWorkspaceTreeSnapshot(access.ownerUserId, projectId);
    res.json(snapshot);
  } catch (error) {
    sendError(res, error);
  }
});

router.get("/pix-studio/:projectId/runtime/status", async (req: Request, res: Response) => {
  try {
    const projectId = paramValue(req.params.projectId);
    const access = await resolvePixStudioAccess(req.authUser!.id, projectId);
    if (!access.allowed) {
      res.status(403).json({ error: "Project workspace access denied.", code: "forbidden" });
      return;
    }
    const state = await getCodeServerInstancePublicState(access.ownerUserId, projectId);
    res.json(state);
  } catch (error) {
    sendError(res, error);
  }
});

router.post(
  "/pix-studio/:projectId/runtime/start",
  bodyLimit,
  async (req: Request, res: Response) => {
    try {
      const projectId = paramValue(req.params.projectId);
      const access = await resolvePixStudioAccess(req.authUser!.id, projectId, true);
      if (!access.allowed || !access.canWrite || !access.role) {
        res.status(403).json({ error: "Project write access denied.", code: "forbidden" });
        return;
      }
      await startCodeServerInstance(access.ownerUserId, projectId);
      const handoff = await createIdeSessionHandoff(
        access.ownerUserId,
        projectId,
        access.role,
        req.authSessionId,
      );
      res.cookie("pix_studio_handoff", handoff.token, handoffCookieOptions(req, projectId));
      const state = await getCodeServerInstancePublicState(access.ownerUserId, projectId);
      res.json({ ...state, handoffToken: handoff.token });
    } catch (error) {
      sendError(res, error);
    }
  },
);

router.post(
  "/pix-studio/:projectId/runtime/stop",
  bodyLimit,
  async (req: Request, res: Response) => {
    try {
      const projectId = paramValue(req.params.projectId);
      const access = await resolvePixStudioAccess(req.authUser!.id, projectId, true);
      if (!access.canWrite) {
        res.status(403).json({ error: "Project write access denied.", code: "forbidden" });
        return;
      }
      const stopRes = await stopCodeServerInstance(access.ownerUserId, projectId);
      const state = await getCodeServerInstancePublicState(access.ownerUserId, projectId);
      res.json({ ...state, stopped: stopRes.stopped, previousPid: stopRes.pid });
    } catch (error) {
      sendError(res, error);
    }
  },
);

router.post(
  "/pix-studio/:projectId/runtime/restart",
  bodyLimit,
  async (req: Request, res: Response) => {
    try {
      const projectId = paramValue(req.params.projectId);
      const access = await resolvePixStudioAccess(req.authUser!.id, projectId, true);
      if (!access.canWrite || !access.role) {
        res.status(403).json({ error: "Project write access denied.", code: "forbidden" });
        return;
      }
      await restartCodeServerInstance(access.ownerUserId, projectId);
      const handoff = await createIdeSessionHandoff(
        access.ownerUserId,
        projectId,
        access.role,
        req.authSessionId,
      );
      res.cookie("pix_studio_handoff", handoff.token, handoffCookieOptions(req, projectId));
      const state = await getCodeServerInstancePublicState(access.ownerUserId, projectId);
      res.json({ ...state, handoffToken: handoff.token });
    } catch (error) {
      sendError(res, error);
    }
  },
);

router.use("/pix-studio/:projectId/workbench", async (req: Request, res: Response) => {
  try {
    const projectId = paramValue(req.params.projectId);
    const access = await resolvePixStudioAccess(req.authUser!.id, projectId);
    if (!access.allowed) {
      res.status(403).json({ error: "Project workspace access denied.", code: "forbidden" });
      return;
    }

    const handoffToken =
      req.cookies?.["pix_studio_handoff"] || queryValue(req.query.handoff) || "";
    if (handoffToken) {
      const check = await verifyIdeSessionHandoffAsync(
        handoffToken,
        access.ownerUserId,
        projectId,
      );
      if (!check.valid) {
        res.status(403).json({
          error: `Handoff token rejected (${check.reason ?? "invalid"}).`,
          code: check.reason ?? "invalid_handoff",
        });
        return;
      }
    }

    const subpathWithQuery = req.url || "/";
    await proxyHttpToCodeServer(req, res, access.ownerUserId, projectId, subpathWithQuery);
  } catch (error) {
    sendError(res, error);
  }
});

router.post(
  "/pix-studio/:projectId/session-handoff",
  bodyLimit,
  async (req: Request, res: Response) => {
    try {
      const projectId = paramValue(req.params.projectId);
      const access = await resolvePixStudioAccess(req.authUser!.id, projectId);
      if (!access.allowed || !access.role) {
        res.status(403).json({ error: "Project workspace access denied.", code: "forbidden" });
        return;
      }
      const handoff = await createIdeSessionHandoff(
        access.ownerUserId,
        projectId,
        access.role,
        req.authSessionId,
      );
      res.cookie("pix_studio_handoff", handoff.token, handoffCookieOptions(req, projectId));
      res.json(handoff);
    } catch (error) {
      sendError(res, error);
    }
  },
);

router.post(
  "/pix-studio/:projectId/verify-handoff",
  bodyLimit,
  async (req: Request, res: Response) => {
    try {
      const projectId = paramValue(req.params.projectId);
      const access = await resolvePixStudioAccess(req.authUser!.id, projectId);
      if (!access.allowed) {
        res.status(403).json({ error: "Project workspace access denied.", code: "forbidden" });
        return;
      }
      const token = typeof req.body?.token === "string" ? req.body.token : "";
      const result = await verifyIdeSessionHandoffAsync(token, access.ownerUserId, projectId);
      if (!result.valid) {
        res.status(403).json({ valid: false, reason: result.reason ?? "invalid_token" });
        return;
      }
      res.json(result);
    } catch (error) {
      sendError(res, error);
    }
  },
);

router.post(
  "/pix-studio/:projectId/revoke-handoff",
  bodyLimit,
  async (req: Request, res: Response) => {
    try {
      const projectId = paramValue(req.params.projectId);
      const access = await resolvePixStudioAccess(req.authUser!.id, projectId);
      if (!access.allowed) {
        res.status(403).json({ error: "Project workspace access denied.", code: "forbidden" });
        return;
      }
      const token = typeof req.body?.token === "string" ? req.body.token : "";
      if (token) {
        await revokeIdeSessionHandoff(token);
      }
      res.clearCookie("pix_studio_handoff", handoffCookieOptions(req, projectId));
      res.json({ revoked: true });
    } catch (error) {
      sendError(res, error);
    }
  },
);

router.post("/pix-studio/:projectId/copy", bodyLimit, async (req: Request, res: Response) => {
  try {
    const projectId = paramValue(req.params.projectId);
    const access = await resolvePixStudioAccess(req.authUser!.id, projectId, true);
    if (!access.canWrite) {
      res.status(403).json({ error: "Project write access denied.", code: "forbidden" });
      return;
    }
    const fromPath = typeof req.body?.fromPath === "string" ? req.body.fromPath : "";
    const toPath = typeof req.body?.toPath === "string" ? req.body.toPath : "";
    const copied = await copyWorkspacePath(access.ownerUserId, projectId, fromPath, toPath);
    res.status(201).json(copied);
  } catch (error) {
    sendError(res, error);
  }
});

router.post("/pix-studio/:projectId/replace", bodyLimit, async (req: Request, res: Response) => {
  try {
    const projectId = paramValue(req.params.projectId);
    const access = await resolvePixStudioAccess(req.authUser!.id, projectId, true);
    if (!access.canWrite) {
      res.status(403).json({ error: "Project write access denied.", code: "forbidden" });
      return;
    }
    const searchQuery = typeof req.body?.searchQuery === "string" ? req.body.searchQuery : "";
    const replaceWith = typeof req.body?.replaceWith === "string" ? req.body.replaceWith : "";
    const includeGlob = typeof req.body?.includeGlob === "string" ? req.body.includeGlob : undefined;
    const result = await replaceAcrossWorkspaceFiles(
      access.ownerUserId,
      projectId,
      searchQuery,
      replaceWith,
      includeGlob,
    );
    res.json(result);
  } catch (error) {
    sendError(res, error);
  }
});

router.post(
  "/pix-studio/:projectId/conflict-check",
  bodyLimit,
  async (req: Request, res: Response) => {
    try {
      const projectId = paramValue(req.params.projectId);
      const access = await resolvePixStudioAccess(req.authUser!.id, projectId);
      if (!access.allowed) {
        res.status(403).json({ error: "Project workspace access denied.", code: "forbidden" });
        return;
      }
      const filePath = typeof req.body?.path === "string" ? req.body.path : "";
      const bufferContent =
        typeof req.body?.bufferContent === "string" ? req.body.bufferContent : "";
      const baseSha256 = typeof req.body?.baseSha256 === "string" ? req.body.baseSha256 : null;
      const comparison = await compareBufferWithDisk(
        access.ownerUserId,
        projectId,
        filePath,
        bufferContent,
        baseSha256,
      );
      res.json(comparison);
    } catch (error) {
      sendError(res, error);
    }
  },
);

router.post(
  "/pix-studio/:projectId/terminal/exec",
  bodyLimit,
  async (req: Request, res: Response) => {
    try {
      const projectId = paramValue(req.params.projectId);
      const access = await resolvePixStudioAccess(req.authUser!.id, projectId, true);
      if (!access.canWrite) {
        res
          .status(403)
          .json({ error: "Project terminal execution requires write access.", code: "forbidden" });
        return;
      }
      const command = typeof req.body?.command === "string" ? req.body.command : "";
      const sessionId = typeof req.body?.sessionId === "string" ? req.body.sessionId : "term-1";
      const result = await executeWorkspaceTerminalCommand(
        access.ownerUserId,
        projectId,
        command,
        sessionId,
      );
      res.json(result);
    } catch (error) {
      sendError(res, error);
    }
  },
);

router.get("/pix-studio/:projectId/git/status", async (req: Request, res: Response) => {
  try {
    const projectId = paramValue(req.params.projectId);
    const access = await resolvePixStudioAccess(req.authUser!.id, projectId);
    if (!access.allowed) {
      res.status(403).json({ error: "Project workspace access denied.", code: "forbidden" });
      return;
    }
    const status = await getWorkspaceGitStatus(access.ownerUserId, projectId);
    res.json(status);
  } catch (error) {
    sendError(res, error);
  }
});

router.post("/pix-studio/:projectId/git/init", bodyLimit, async (req: Request, res: Response) => {
  try {
    const projectId = paramValue(req.params.projectId);
    const access = await resolvePixStudioAccess(req.authUser!.id, projectId, true);
    if (!access.canWrite) {
      res.status(403).json({ error: "Project write access denied.", code: "forbidden" });
      return;
    }
    const status = await initWorkspaceGitRepo(access.ownerUserId, projectId);
    res.json(status);
  } catch (error) {
    sendError(res, error);
  }
});

router.post("/pix-studio/:projectId/git/stage", bodyLimit, async (req: Request, res: Response) => {
  try {
    const projectId = paramValue(req.params.projectId);
    const access = await resolvePixStudioAccess(req.authUser!.id, projectId, true);
    if (!access.canWrite) {
      res.status(403).json({ error: "Project write access denied.", code: "forbidden" });
      return;
    }
    const filePath = typeof req.body?.path === "string" ? req.body.path : "";
    const status = await stageWorkspaceFile(access.ownerUserId, projectId, filePath);
    res.json(status);
  } catch (error) {
    sendError(res, error);
  }
});

router.post(
  "/pix-studio/:projectId/git/unstage",
  bodyLimit,
  async (req: Request, res: Response) => {
    try {
      const projectId = paramValue(req.params.projectId);
      const access = await resolvePixStudioAccess(req.authUser!.id, projectId, true);
      if (!access.canWrite) {
        res.status(403).json({ error: "Project write access denied.", code: "forbidden" });
        return;
      }
      const filePath = typeof req.body?.path === "string" ? req.body.path : "";
      const status = await unstageWorkspaceFile(access.ownerUserId, projectId, filePath);
      res.json(status);
    } catch (error) {
      sendError(res, error);
    }
  },
);

router.post(
  "/pix-studio/:projectId/git/commit",
  bodyLimit,
  async (req: Request, res: Response) => {
    try {
      const projectId = paramValue(req.params.projectId);
      const access = await resolvePixStudioAccess(req.authUser!.id, projectId, true);
      if (!access.canWrite) {
        res.status(403).json({ error: "Project write access denied.", code: "forbidden" });
        return;
      }
      const message = typeof req.body?.message === "string" ? req.body.message : "";
      const status = await commitWorkspaceStaged(access.ownerUserId, projectId, message);
      res.json(status);
    } catch (error) {
      sendError(res, error);
    }
  },
);

router.post(
  "/pix-studio/:projectId/git/branch",
  bodyLimit,
  async (req: Request, res: Response) => {
    try {
      const projectId = paramValue(req.params.projectId);
      const access = await resolvePixStudioAccess(req.authUser!.id, projectId, true);
      if (!access.canWrite) {
        res.status(403).json({ error: "Project write access denied.", code: "forbidden" });
        return;
      }
      const actionRaw = typeof req.body?.action === "string" ? req.body.action : "checkout";
      const action = (
        ["create", "checkout", "delete"].includes(actionRaw) ? actionRaw : "checkout"
      ) as "create" | "checkout" | "delete";
      const branch = typeof req.body?.branch === "string" ? req.body.branch : "";
      const status = await manageWorkspaceGitBranch(access.ownerUserId, projectId, action, branch);
      res.json(status);
    } catch (error) {
      sendError(res, error);
    }
  },
);

router.post(
  "/pix-studio/:projectId/git/discard",
  bodyLimit,
  async (req: Request, res: Response) => {
    try {
      const projectId = paramValue(req.params.projectId);
      const access = await resolvePixStudioAccess(req.authUser!.id, projectId, true);
      if (!access.canWrite) {
        res.status(403).json({ error: "Project write access denied.", code: "forbidden" });
        return;
      }
      const filePath = typeof req.body?.path === "string" ? req.body.path : "";
      const status = await discardWorkspaceGitChanges(access.ownerUserId, projectId, filePath);
      res.json(status);
    } catch (error) {
      sendError(res, error);
    }
  },
);

router.post(
  "/pix-studio/:projectId/git/stash",
  bodyLimit,
  async (req: Request, res: Response) => {
    try {
      const projectId = paramValue(req.params.projectId);
      const access = await resolvePixStudioAccess(req.authUser!.id, projectId, true);
      if (!access.canWrite) {
        res.status(403).json({ error: "Project write access denied.", code: "forbidden" });
        return;
      }
      const action = req.body?.action === "pop" ? "pop" : "push";
      const message = typeof req.body?.message === "string" ? req.body.message : undefined;
      const status = await manageWorkspaceGitStash(access.ownerUserId, projectId, action, message);
      res.json(status);
    } catch (error) {
      sendError(res, error);
    }
  },
);

router.post(
  "/pix-studio/:projectId/git/remote",
  bodyLimit,
  async (req: Request, res: Response) => {
    try {
      const projectId = paramValue(req.params.projectId);
      const access = await resolvePixStudioAccess(req.authUser!.id, projectId, true);
      if (!access.canWrite) {
        res.status(403).json({ error: "Project write access denied.", code: "forbidden" });
        return;
      }
      const name = typeof req.body?.name === "string" ? req.body.name : "origin";
      const url = typeof req.body?.url === "string" ? req.body.url : "";
      const status = await manageWorkspaceGitRemote(access.ownerUserId, projectId, name, url);
      res.json(status);
    } catch (error) {
      sendError(res, error);
    }
  },
);

router.post(
  "/pix-studio/:projectId/git/conflict-resolve",
  bodyLimit,
  async (req: Request, res: Response) => {
    try {
      const projectId = paramValue(req.params.projectId);
      const access = await resolvePixStudioAccess(req.authUser!.id, projectId, true);
      if (!access.canWrite) {
        res.status(403).json({ error: "Project write access denied.", code: "forbidden" });
        return;
      }
      const filePath = typeof req.body?.path === "string" ? req.body.path : "";
      const strategy = req.body?.strategy === "theirs" ? "theirs" : "ours";
      const status = await resolveWorkspaceGitConflict(
        access.ownerUserId,
        projectId,
        filePath,
        strategy,
      );
      res.json(status);
    } catch (error) {
      sendError(res, error);
    }
  },
);

router.get("/pix-studio/:projectId/git/diff", async (req: Request, res: Response) => {
  try {
    const projectId = paramValue(req.params.projectId);
    const access = await resolvePixStudioAccess(req.authUser!.id, projectId);
    if (!access.allowed) {
      res.status(403).json({ error: "Project workspace access denied.", code: "forbidden" });
      return;
    }
    const filePath = queryValue(req.query.path);
    const diff = await getWorkspaceGitDiff(access.ownerUserId, projectId, filePath || undefined);
    res.json(diff);
  } catch (error) {
    sendError(res, error);
  }
});

router.get("/pix-studio/:projectId/diagnostics", async (req: Request, res: Response) => {
  try {
    const projectId = paramValue(req.params.projectId);
    const access = await resolvePixStudioAccess(req.authUser!.id, projectId);
    if (!access.allowed) {
      res.status(403).json({ error: "Project workspace access denied.", code: "forbidden" });
      return;
    }
    const diagnostics = await getWorkspaceDiagnostics(access.ownerUserId, projectId);
    res.json({ diagnostics });
  } catch (error) {
    sendError(res, error);
  }
});

router.post("/pix-studio/:projectId/debug/run", bodyLimit, async (req: Request, res: Response) => {
  try {
    const projectId = paramValue(req.params.projectId);
    const access = await resolvePixStudioAccess(req.authUser!.id, projectId, true);
    if (!access.canWrite) {
      res
        .status(403)
        .json({ error: "Project debug execution requires write access.", code: "forbidden" });
      return;
    }
    const entryFile = typeof req.body?.entryFile === "string" ? req.body.entryFile : "";
    const breakpoints = Array.isArray(req.body?.breakpoints) ? req.body.breakpoints : [];
    const watchExpressions = Array.isArray(req.body?.watchExpressions)
      ? req.body.watchExpressions.filter((w: unknown): w is string => typeof w === "string")
      : [];
    const result = await runWorkspaceDebugSession(
      access.ownerUserId,
      projectId,
      entryFile,
      breakpoints,
      watchExpressions,
    );
    res.json(result);
  } catch (error) {
    sendError(res, error);
  }
});

router.post(
  "/pix-studio/:projectId/debug/session/start",
  bodyLimit,
  async (req: Request, res: Response) => {
    try {
      const projectId = paramValue(req.params.projectId);
      const access = await resolvePixStudioAccess(req.authUser!.id, projectId, true);
      if (!access.canWrite) {
        res
          .status(403)
          .json({ error: "Project debug execution requires write access.", code: "forbidden" });
        return;
      }
      const entryFile = typeof req.body?.entryFile === "string" ? req.body.entryFile : "";
      const breakpoints = Array.isArray(req.body?.breakpoints) ? req.body.breakpoints : [];
      const watchExpressions = Array.isArray(req.body?.watchExpressions)
        ? req.body.watchExpressions.filter((w: unknown): w is string => typeof w === "string")
        : [];
      const state = await startInteractiveDebugSession({
        userId: access.ownerUserId,
        projectId,
        entryFile,
        breakpoints,
        watchExpressions,
      });
      res.status(201).json(state);
    } catch (error) {
      sendError(res, error);
    }
  },
);

router.get(
  "/pix-studio/:projectId/debug/session/:sessionId",
  async (req: Request, res: Response) => {
    try {
      const projectId = paramValue(req.params.projectId);
      const sessionId = paramValue(req.params.sessionId);
      const access = await resolvePixStudioAccess(req.authUser!.id, projectId);
      if (!access.allowed) {
        res.status(403).json({ error: "Project workspace access denied.", code: "forbidden" });
        return;
      }
      const state = getInteractiveDebugSessionState(access.ownerUserId, projectId, sessionId);
      res.json(state);
    } catch (error) {
      sendError(res, error);
    }
  },
);

router.post(
  "/pix-studio/:projectId/debug/session/:sessionId/control",
  bodyLimit,
  async (req: Request, res: Response) => {
    try {
      const projectId = paramValue(req.params.projectId);
      const sessionId = paramValue(req.params.sessionId);
      const access = await resolvePixStudioAccess(req.authUser!.id, projectId, true);
      if (!access.canWrite) {
        res.status(403).json({ error: "Project write access denied.", code: "forbidden" });
        return;
      }
      const actionRaw = typeof req.body?.action === "string" ? req.body.action : "continue";
      const action = (
        ["continue", "stepOver", "stepInto", "stepOut", "pause", "stop"].includes(actionRaw)
          ? actionRaw
          : "continue"
      ) as "continue" | "stepOver" | "stepInto" | "stepOut" | "pause" | "stop";
      const state = await controlInteractiveDebugSession(
        access.ownerUserId,
        projectId,
        sessionId,
        action,
      );
      res.json(state);
    } catch (error) {
      sendError(res, error);
    }
  },
);

router.post(
  "/pix-studio/:projectId/debug/session/:sessionId/evaluate",
  bodyLimit,
  async (req: Request, res: Response) => {
    try {
      const projectId = paramValue(req.params.projectId);
      const sessionId = paramValue(req.params.sessionId);
      const access = await resolvePixStudioAccess(req.authUser!.id, projectId, true);
      if (!access.canWrite) {
        res.status(403).json({ error: "Project write access denied.", code: "forbidden" });
        return;
      }
      const expression = typeof req.body?.expression === "string" ? req.body.expression : "";
      const evalRes = await evaluateInInteractiveDebugSession(
        access.ownerUserId,
        projectId,
        sessionId,
        expression,
      );
      res.json(evalRes);
    } catch (error) {
      sendError(res, error);
    }
  },
);

router.get("/pix-studio/:projectId/extensions", async (req: Request, res: Response) => {
  try {
    const projectId = paramValue(req.params.projectId);
    const access = await resolvePixStudioAccess(req.authUser!.id, projectId);
    if (!access.allowed) {
      res.status(403).json({ error: "Project workspace access denied.", code: "forbidden" });
      return;
    }
    const q = queryValue(req.query.q);
    const data = await listWorkspaceOpenVsxExtensions(access.ownerUserId, projectId, q);
    res.json(data);
  } catch (error) {
    sendError(res, error);
  }
});

router.post("/pix-studio/:projectId/extensions", bodyLimit, async (req: Request, res: Response) => {
  try {
    const projectId = paramValue(req.params.projectId);
    const access = await resolvePixStudioAccess(req.authUser!.id, projectId, true);
    if (!access.canWrite) {
      res.status(403).json({ error: "Project write access denied.", code: "forbidden" });
      return;
    }
    const extensionId = typeof req.body?.extensionId === "string" ? req.body.extensionId : "";
    const actionRaw = typeof req.body?.action === "string" ? req.body.action : "install";
    const action = (
      ["install", "uninstall", "enable", "disable"].includes(actionRaw) ? actionRaw : "install"
    ) as "install" | "uninstall" | "enable" | "disable";

    const data = await setWorkspaceExtensionState(
      access.ownerUserId,
      projectId,
      extensionId,
      action,
    );
    res.json(data);
  } catch (error) {
    sendError(res, error);
  }
});

export default router;
