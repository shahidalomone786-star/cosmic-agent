import { Router, type IRouter, type Request } from "express";
import { authenticateUser, createSession, destroySession, normalizeEmail, registerUser, SESSION_COOKIE } from "../lib/auth";
import { DEFAULT_WORKSPACE_PROJECT_ID, ensureWorkspaceProject } from "../ruflo/phase13-governance";

const router: IRouter = Router();
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const isHttpsRequest = (req: Request): boolean => {
  if (req.secure || process.env.NODE_ENV === "production") return true;
  const proto = String(req.headers["x-forwarded-proto"] ?? "").toLowerCase();
  if (proto.includes("https")) return true;
  const origin = String(req.headers.origin ?? "").toLowerCase();
  if (origin.startsWith("https://")) return true;
  const referer = String(req.headers.referer ?? "").toLowerCase();
  if (referer.startsWith("https://")) return true;
  return false;
};

const cookieOptions = (req: Request) => {
  const https = isHttpsRequest(req);
  return {
    httpOnly: true,
    secure: https,
    sameSite: (https ? "none" : "lax") as "none" | "lax",
    partitioned: https,
    path: "/",
  };
};

const credentials = (body: unknown) => {
  const value = body && typeof body === "object" ? body as Record<string, unknown> : {};
  return { email: typeof value.email === "string" ? normalizeEmail(value.email) : "", password: typeof value.password === "string" ? value.password : "" };
};

router.post("/auth/register", async (req, res): Promise<void> => {
  const { email, password } = credentials(req.body);
  if (!emailPattern.test(email) || password.length < 8 || password.length > 200) {
    res.status(400).json({ error: "Enter a valid email and a password of at least 8 characters." });
    return;
  }
  try {
    const user = await registerUser(email, password);
    await ensureWorkspaceProject(user.id, DEFAULT_WORKSPACE_PROJECT_ID, "Default workspace");
    const sessionId = await createSession(user.id);
    res.cookie(SESSION_COOKIE, sessionId, cookieOptions(req));
    res.setHeader("X-Cosmic-Session", sessionId);
    res.status(201).json({ user, sessionToken: sessionId });
  } catch (error) {
    const databaseCode = error && typeof error === "object" && "code" in error
      ? (error as { code?: unknown }).code
      : undefined;
    if ((error instanceof Error && /unique|duplicate/i.test(error.message)) || databaseCode === "23505") {
      res.status(409).json({ error: "An account with that email already exists." });
      return;
    }
    throw error;
  }
});

router.post("/auth/login", async (req, res): Promise<void> => {
  const { email, password } = credentials(req.body);
  const user = await authenticateUser(email, password);
  if (!user) {
    res.status(401).json({ error: "Invalid email or password." });
    return;
  }
  await ensureWorkspaceProject(user.id, DEFAULT_WORKSPACE_PROJECT_ID, "Default workspace");
  const sessionId = await createSession(user.id);
  res.cookie(SESSION_COOKIE, sessionId, cookieOptions(req));
  res.setHeader("X-Cosmic-Session", sessionId);
  res.json({ user, sessionToken: sessionId });
});

router.post("/auth/logout", async (req, res): Promise<void> => {
  const headerToken = typeof req.headers["x-cosmic-session"] === "string" ? req.headers["x-cosmic-session"].trim() : undefined;
  await destroySession(req.cookies?.[SESSION_COOKIE] || headerToken);
  res.clearCookie(SESSION_COOKIE, cookieOptions(req));
  res.json({ success: true });
});

router.get("/auth/me", (req, res): void => {
  if (!req.authUser) {
    res.status(401).json({ error: "Authentication required.", code: "unauthorized" });
    return;
  }
  res.json({ user: req.authUser });
});

export default router;