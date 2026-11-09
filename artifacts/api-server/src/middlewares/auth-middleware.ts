import { AsyncLocalStorage } from "node:async_hooks";
import type { NextFunction, Request, Response } from "express";
import type { AuthUser } from "../lib/auth";
import { getUserForSession, SESSION_COOKIE } from "../lib/auth";

const userStorage = new AsyncLocalStorage<AuthUser>();

declare global {
  namespace Express {
    interface Request {
      authUser?: AuthUser;
      authSessionId?: string;
    }
  }
}

export function extractSessionId(req: Request): string | undefined {
  const cookieToken = req.cookies?.[SESSION_COOKIE];
  if (typeof cookieToken === "string" && cookieToken.trim()) {
    return cookieToken.trim();
  }
  const headerToken = req.headers["x-cosmic-session"];
  if (typeof headerToken === "string" && headerToken.trim()) {
    return headerToken.trim();
  }
  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
    const bearer = authHeader.slice(7).trim();
    if (bearer) return bearer;
  }
  return undefined;
}

export async function authMiddleware(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const sessionId = extractSessionId(req);
  if (sessionId && req.cookies && !req.cookies[SESSION_COOKIE]) {
    req.cookies[SESSION_COOKIE] = sessionId;
  }
  const user = await getUserForSession(sessionId);
  req.authUser = user;
  req.authSessionId = user ? sessionId : undefined;
  if (user) userStorage.run(user, next);
  else next();
}

export function getCurrentAuthUser(): AuthUser | undefined {
  return userStorage.getStore();
}

export function requireAuthenticatedUser(req: Request, res: Response): AuthUser | undefined {
  if (!req.authUser) {
    res.status(401).json({ error: "Authentication required.", code: "unauthorized" });
    return undefined;
  }
  return req.authUser;
}