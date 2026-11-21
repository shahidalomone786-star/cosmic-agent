import { randomBytes, randomUUID } from "node:crypto";
import { and, eq, lt } from "drizzle-orm";
import bcrypt from "bcryptjs";
import { db, ideHandoffSessionsTable, sessionsTable, usersTable } from "@workspace/db";

export type AuthUser = { id: string; email: string };
export const SESSION_COOKIE = "cosmic_session";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export const revokedAuthSessionIds = new Set<string>();
export const revokedHandoffJtis = new Set<string>();

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export async function registerUser(email: string, password: string): Promise<AuthUser> {
  const passwordHash = await bcrypt.hash(password, 12);
  const id = randomUUID();
  const [user] = await db.insert(usersTable).values({ id, email: normalizeEmail(email), passwordHash }).returning({
    id: usersTable.id,
    email: usersTable.email,
  });
  if (!user) throw new Error("Unable to create account.");
  return user;
}

export async function authenticateUser(email: string, password: string): Promise<AuthUser | undefined> {
  const [user] = await db.select().from(usersTable).where(eq(usersTable.email, normalizeEmail(email))).limit(1);
  if (!user || !(await bcrypt.compare(password, user.passwordHash))) return undefined;
  return { id: user.id, email: user.email };
}

export async function createSession(userId: string): Promise<string> {
  const id = randomBytes(32).toString("base64url");
  revokedAuthSessionIds.delete(id);
  await db.insert(sessionsTable).values({
    id,
    userId,
    expiresAt: new Date(Date.now() + SESSION_TTL_MS),
  });
  return id;
}

export async function getUserForSession(sessionId: string | undefined): Promise<AuthUser | undefined> {
  if (!sessionId || revokedAuthSessionIds.has(sessionId)) return undefined;
  const [row] = await db
    .select({ id: usersTable.id, email: usersTable.email, expiresAt: sessionsTable.expiresAt })
    .from(sessionsTable)
    .innerJoin(usersTable, eq(usersTable.id, sessionsTable.userId))
    .where(eq(sessionsTable.id, sessionId))
    .limit(1);
  if (!row || row.expiresAt <= new Date()) {
    if (row) await db.delete(sessionsTable).where(eq(sessionsTable.id, sessionId));
    return undefined;
  }
  await db.update(sessionsTable).set({ lastUsedAt: new Date() }).where(eq(sessionsTable.id, sessionId));
  return { id: row.id, email: row.email };
}

export async function destroySession(sessionId: string | undefined): Promise<void> {
  if (!sessionId) return;
  revokedAuthSessionIds.add(sessionId);
  await db.delete(sessionsTable).where(eq(sessionsTable.id, sessionId));
  try {
    const handoffs = await db
      .select()
      .from(ideHandoffSessionsTable)
      .where(eq(ideHandoffSessionsTable.sessionId, sessionId));
    for (const h of handoffs) {
      revokedHandoffJtis.add(h.jti);
    }
    await db
      .update(ideHandoffSessionsTable)
      .set({ revoked: "true" })
      .where(eq(ideHandoffSessionsTable.sessionId, sessionId));
  } catch {
    // ignore
  }
}

export async function purgeExpiredSessions(): Promise<void> {
  await db.delete(sessionsTable).where(lt(sessionsTable.expiresAt, new Date()));
}

export async function deleteUserAccount(userId: string): Promise<boolean> {
  if (!userId) return false;
  const existingSessions = await db
    .select({ id: sessionsTable.id })
    .from(sessionsTable)
    .where(eq(sessionsTable.userId, userId));
  for (const s of existingSessions) {
    revokedAuthSessionIds.add(s.id);
  }
  const deleted = await db
    .delete(usersTable)
    .where(eq(usersTable.id, userId))
    .returning({ id: usersTable.id });
  return deleted.length > 0;
}