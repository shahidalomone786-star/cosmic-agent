import { Router, type IRouter, type Request } from "express";
import { authenticateUser, createSession, deleteUserAccount, destroySession, normalizeEmail, registerUser, SESSION_COOKIE } from "../lib/auth";
import { extractSessionId } from "../middlewares/auth-middleware";
import { DEFAULT_WORKSPACE_PROJECT_ID, ensureWorkspaceProject } from "../ruflo/phase13-governance";

const router: IRouter = Router();
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const AUTH_RATE_WINDOW_MS = 10 * 60 * 1000;
const AUTH_MAX_IP_ATTEMPTS = 60;
const AUTH_MAX_EMAIL_FAILURES = 15;
const authAttempts = new Map<string, { startedAt: number; count: number }>();

function consumeAuthBucket(key: string, max: number): number | null {
  const now = Date.now();
  const entry = authAttempts.get(key);
  if (!entry || now - entry.startedAt >= AUTH_RATE_WINDOW_MS) {
    authAttempts.set(key, { startedAt: now, count: 1 });
    return null;
  }
  if (entry.count >= max) {
    return Math.max(1, Math.ceil((AUTH_RATE_WINDOW_MS - (now - entry.startedAt)) / 1000));
  }
  entry.count += 1;
  return null;
}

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
  const ipRetry = consumeAuthBucket(`reg-ip:${req.ip || "unknown"}`, AUTH_MAX_IP_ATTEMPTS);
  if (ipRetry !== null) {
    res.status(429).setHeader("Retry-After", String(ipRetry)).json({ error: "Too many registration attempts. Please try again shortly.", code: "rate_limited" });
    return;
  }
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
  const ipRetry = consumeAuthBucket(`login-ip:${req.ip || "unknown"}`, AUTH_MAX_IP_ATTEMPTS);
  if (ipRetry !== null) {
    res.status(429).setHeader("Retry-After", String(ipRetry)).json({ error: "Too many sign-in attempts. Please wait a moment and try again.", code: "rate_limited" });
    return;
  }
  const { email, password } = credentials(req.body);
  if (!email || !password || password.length > 200) {
    res.status(401).json({ error: "Invalid email or password." });
    return;
  }
  const emailFailKey = `login-fail:${email}`;
  const existingEmailEntry = authAttempts.get(emailFailKey);
  if (existingEmailEntry && Date.now() - existingEmailEntry.startedAt < AUTH_RATE_WINDOW_MS && existingEmailEntry.count >= AUTH_MAX_EMAIL_FAILURES) {
    const retryAfter = Math.max(1, Math.ceil((AUTH_RATE_WINDOW_MS - (Date.now() - existingEmailEntry.startedAt)) / 1000));
    res.status(429).setHeader("Retry-After", String(retryAfter)).json({ error: "Too many failed sign-in attempts for this account.", code: "rate_limited" });
    return;
  }
  const user = await authenticateUser(email, password);
  if (!user) {
    consumeAuthBucket(emailFailKey, AUTH_MAX_EMAIL_FAILURES);
    res.status(401).json({ error: "Invalid email or password." });
    return;
  }
  authAttempts.delete(emailFailKey);
  await ensureWorkspaceProject(user.id, DEFAULT_WORKSPACE_PROJECT_ID, "Default workspace");
  const sessionId = await createSession(user.id);
  res.cookie(SESSION_COOKIE, sessionId, cookieOptions(req));
  res.setHeader("X-Cosmic-Session", sessionId);
  res.json({ user, sessionToken: sessionId });
});

router.post("/auth/logout", async (req, res): Promise<void> => {
  await destroySession(extractSessionId(req));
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

router.delete("/auth/account", async (req, res): Promise<void> => {
  if (!req.authUser) {
    res.status(401).json({ error: "Authentication required.", code: "unauthorized" });
    return;
  }
  await destroySession(extractSessionId(req));
  const deleted = await deleteUserAccount(req.authUser.id);
  res.clearCookie(SESSION_COOKIE, cookieOptions(req));
  if (!deleted) {
    res.status(404).json({ error: "Account not found." });
    return;
  }
  res.json({ deleted: true });
});

export default router;