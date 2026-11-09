import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { Router, type IRouter } from "express";
import {
  chatConversationsTable,
  chatMessagesTable,
  db,
} from "@workspace/db";
import { requireAuthenticatedUser } from "../middlewares/auth-middleware";
import { canWriteWorkspace, getWorkspaceAccess, resolveWorkspaceAccess } from "../ruflo/phase13-governance";

const router: IRouter = Router();
router.use((req, res, next) =>
  requireAuthenticatedUser(req, res) ? next() : undefined,
);

type StoredMessage = {
  id: string;
  role: "user" | "assistant";
  content: string;
  createdAt: number;
  error?: boolean;
  repositoryContext?: unknown;
};

type StoredConversation = {
  id: string;
  title: string;
  modelId: string;
  messages: StoredMessage[];
  updatedAt: number;
  projectId: string;
};

const requestedProjectId = (req: { query: unknown; body?: unknown }): string => {
  const query = req.query as Record<string, unknown>;
  const body = req.body as Record<string, unknown> | undefined;
  return typeof query?.projectId === "string" && query.projectId.trim()
    ? query.projectId.trim()
    : typeof body?.projectId === "string" && body.projectId.trim()
      ? body.projectId.trim()
      : "default";
};

async function chatProject(req: any, res: any, write = false): Promise<{ projectId: string } | undefined> {
  const projectId = requestedProjectId(req);
  const access = projectId === "default"
    ? await resolveWorkspaceAccess(req.authUser!.id, projectId)
    : await getWorkspaceAccess(req.authUser!.id, projectId);
  if (!access) {
    res.status(404).json({ error: "Workspace project not found.", code: "workspace_not_found" });
    return undefined;
  }
  if (write && !canWriteWorkspace(access.role)) {
    res.status(403).json({ error: "Your workspace role is read-only.", code: "workspace_forbidden" });
    return undefined;
  }
  return { projectId: access.projectId };
}

const ownedConversation = async (userId: string, id: string, projectId: string) => {
  const [conversation] = await db
    .select()
    .from(chatConversationsTable)
    .where(
      and(
        eq(chatConversationsTable.id, id),
        eq(chatConversationsTable.ownerId, userId),
        eq(chatConversationsTable.projectId, projectId),
      ),
    )
    .limit(1);
  return conversation;
};

const toMessage = (message: typeof chatMessagesTable.$inferSelect): StoredMessage => ({
  id: message.id,
  role: message.role === "assistant" ? "assistant" : "user",
  content: message.content,
  createdAt: message.createdAt.getTime(),
  ...(message.error ? { error: true } : {}),
  ...(message.repositoryContext ? { repositoryContext: message.repositoryContext } : {}),
});

async function listOwnedConversations(userId: string, projectId: string): Promise<StoredConversation[]> {
  const conversations = await db
    .select()
    .from(chatConversationsTable)
    .where(and(eq(chatConversationsTable.ownerId, userId), eq(chatConversationsTable.projectId, projectId)))
    .orderBy(desc(chatConversationsTable.updatedAt));
  if (!conversations.length) return [];

  const messages = await db
    .select()
    .from(chatMessagesTable)
    .where(
      inArray(
        chatMessagesTable.conversationId,
        conversations.map((conversation) => conversation.id),
      ),
    )
    .orderBy(asc(chatMessagesTable.createdAt));
  const byConversation = new Map<string, StoredMessage[]>();
  for (const message of messages) {
    const current = byConversation.get(message.conversationId) ?? [];
    current.push(toMessage(message));
    byConversation.set(message.conversationId, current);
  }
  return conversations.map((conversation) => ({
    id: conversation.id,
    title: conversation.title,
    modelId: conversation.modelId,
    messages: byConversation.get(conversation.id) ?? [],
    updatedAt: conversation.updatedAt.getTime(),
    projectId: conversation.projectId,
  }));
}

function safeClientId(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  return /^[A-Za-z0-9_-]{1,120}$/.test(trimmed) ? trimmed : fallback;
}

router.get("/chat/conversations", async (req, res) => {
  try {
    const scope = await chatProject(req, res);
    if (!scope) return;
    res.json({ conversations: await listOwnedConversations(req.authUser!.id, scope.projectId) });
  } catch (error) {
    res.status(500).json({
      error: error instanceof Error ? error.message : "Conversation history could not be loaded.",
    });
  }
});

router.post("/chat/conversations", async (req, res) => {
  try {
    const scope = await chatProject(req, res, true);
    if (!scope) return;
    const title = typeof req.body?.title === "string" ? req.body.title.trim() : "";
    const modelId = typeof req.body?.modelId === "string" ? req.body.modelId.trim() : "";
    if (!title || title.length > 160 || !modelId || modelId.length > 160) {
      res.status(400).json({ error: "A conversation title and model are required." });
      return;
    }
    const id = safeClientId(req.body?.id, `conversation-${randomUUID()}`);
    const existing = await ownedConversation(req.authUser!.id, id, scope.projectId);
    if (existing) {
      res.json({
        conversation: {
          id: existing.id,
          title: existing.title,
          modelId: existing.modelId,
          messages: [],
          updatedAt: existing.updatedAt.getTime(),
          projectId: existing.projectId,
        },
      });
      return;
    }
    const [conversation] = await db
      .insert(chatConversationsTable)
      .values({
        id,
        ownerId: req.authUser!.id,
        projectId: scope.projectId,
        title,
        modelId,
      })
      .returning();
    if (!conversation) throw new Error("Conversation could not be created.");
    res.status(201).json({
      conversation: {
        id: conversation.id,
        title: conversation.title,
        modelId: conversation.modelId,
        messages: [],
        updatedAt: conversation.updatedAt.getTime(),
        projectId: conversation.projectId,
      },
    });
  } catch (error) {
    res.status(400).json({
      error: error instanceof Error ? error.message : "Conversation could not be created.",
    });
  }
});

router.patch("/chat/conversations/:conversationId", async (req, res) => {
  try {
    const scope = await chatProject(req, res, true);
    if (!scope) return;
    const conversation = await ownedConversation(
      req.authUser!.id,
      req.params.conversationId,
      scope.projectId,
    );
    if (!conversation) {
      res.status(404).json({ error: "Conversation not found.", code: "not_found" });
      return;
    }
    const title =
      typeof req.body?.title === "string" ? req.body.title.trim() : conversation.title;
    const modelId =
      typeof req.body?.modelId === "string" ? req.body.modelId.trim() : conversation.modelId;
    if (!title || title.length > 160 || !modelId || modelId.length > 160) {
      res.status(400).json({ error: "Conversation title and model are invalid." });
      return;
    }
    const [updated] = await db
      .update(chatConversationsTable)
      .set({ title, modelId, updatedAt: new Date() })
      .where(
        and(
          eq(chatConversationsTable.id, conversation.id),
          eq(chatConversationsTable.ownerId, req.authUser!.id),
        ),
      )
      .returning();
    res.json({ conversation: updated });
  } catch (error) {
    res.status(400).json({
      error: error instanceof Error ? error.message : "Conversation could not be updated.",
    });
  }
});

router.post("/chat/conversations/:conversationId/messages", async (req, res) => {
  try {
    const scope = await chatProject(req, res, true);
    if (!scope) return;
    const conversation = await ownedConversation(
      req.authUser!.id,
      req.params.conversationId,
      scope.projectId,
    );
    if (!conversation) {
      res.status(404).json({ error: "Conversation not found.", code: "not_found" });
      return;
    }
    const role = req.body?.role;
    const content = typeof req.body?.content === "string" ? req.body.content : "";
    if (role !== "user" && role !== "assistant") {
      res.status(400).json({ error: "Message role must be user or assistant." });
      return;
    }
    if (!content.trim() || content.length > 100_000) {
      res.status(400).json({ error: "Message content is empty or too large." });
      return;
    }
    const id = safeClientId(req.body?.id, `message-${randomUUID()}`);
    const [existing] = await db
      .select()
      .from(chatMessagesTable)
      .where(
        and(
          eq(chatMessagesTable.id, id),
          eq(chatMessagesTable.conversationId, conversation.id),
        ),
      )
      .limit(1);
    if (existing) {
      res.json({ message: toMessage(existing) });
      return;
    }
    const [message] = await db
      .insert(chatMessagesTable)
      .values({
        id,
        conversationId: conversation.id,
        role,
        content,
        error: req.body?.error === true,
        repositoryContext:
          req.body?.repositoryContext && typeof req.body.repositoryContext === "object"
            ? req.body.repositoryContext
            : null,
      })
      .returning();
    await db
      .update(chatConversationsTable)
      .set({ updatedAt: new Date() })
      .where(eq(chatConversationsTable.id, conversation.id));
    if (!message) throw new Error("Message could not be saved.");
    res.status(201).json({ message: toMessage(message) });
  } catch (error) {
    res.status(400).json({
      error: error instanceof Error ? error.message : "Message could not be saved.",
    });
  }
});

router.delete("/chat/conversations/:conversationId", async (req, res) => {
  try {
    const scope = await chatProject(req, res, true);
    if (!scope) return;
    const conversation = await ownedConversation(
      req.authUser!.id,
      req.params.conversationId,
      scope.projectId,
    );
    if (!conversation) {
      res.status(404).json({ error: "Conversation not found.", code: "not_found" });
      return;
    }
    await db
      .delete(chatConversationsTable)
      .where(
        and(
          eq(chatConversationsTable.id, conversation.id),
          eq(chatConversationsTable.ownerId, req.authUser!.id),
        ),
      );
    res.status(204).send();
  } catch (error) {
    res.status(400).json({
      error: error instanceof Error ? error.message : "Conversation could not be deleted.",
    });
  }
});

router.delete("/chat/conversations", async (req, res) => {
  try {
    const scope = await chatProject(req, res, true);
    if (!scope) return;
    await db
      .delete(chatConversationsTable)
      .where(and(eq(chatConversationsTable.ownerId, req.authUser!.id), eq(chatConversationsTable.projectId, scope.projectId)));
    res.status(204).send();
  } catch (error) {
    res.status(400).json({
      error: error instanceof Error ? error.message : "Conversation history could not be cleared.",
    });
  }
});

export default router;