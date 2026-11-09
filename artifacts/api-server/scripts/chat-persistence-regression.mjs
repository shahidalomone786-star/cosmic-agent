const baseUrl = (
  process.env.CHAT_PERSISTENCE_API_URL
  ?? (process.env.REPLIT_DEV_DOMAIN ? `https://${process.env.REPLIT_DEV_DOMAIN}` : "http://127.0.0.1:80")
).replace(/\/$/, "");
const suffix = `${process.pid}-${Date.now()}`;
const email = `chat-persistence-${suffix}@example.invalid`;
const otherEmail = `chat-persistence-other-${suffix}@example.invalid`;
const password = `ChatPersistence-${process.pid}-Ready!`;
let cookie = "";
let otherCookie = "";

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function request(path, options = {}, session = "primary") {
  const headers = new Headers(options.headers);
  const sessionCookie = session === "other" ? otherCookie : cookie;
  if (sessionCookie) headers.set("cookie", sessionCookie);
  const response = await fetch(`${baseUrl}${path}`, { ...options, headers });
  const setCookie = response.headers.get("set-cookie");
  if (setCookie) {
    if (session === "other") otherCookie = setCookie.split(";")[0];
    else cookie = setCookie.split(";")[0];
  }
  const text = await response.text();
  let body;
  try { body = text ? JSON.parse(text) : undefined; } catch { body = text; }
  return { response, body };
}

async function register(accountEmail, session) {
  const result = await request("/api/auth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: accountEmail, password }),
  }, session);
  assert(result.response.status === 201, `Registration failed with HTTP ${result.response.status}.`);
}

async function main() {
  const health = await request("/api/healthz");
  assert(health.response.ok && health.body?.database === "ok", `Database is not ready: ${JSON.stringify(health.body)}`);

  await register(email, "primary");
  const conversationId = `chat-persistence-${suffix}`;
  const created = await request("/api/chat/conversations", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: conversationId,
      title: "Refresh regression",
      modelId: "gemini-2.5-flash",
    }),
  });
  assert(created.response.status === 201, `Conversation creation failed with HTTP ${created.response.status}.`);

  const userMessageId = `user-${suffix}`;
  const userMessage = await request(`/api/chat/conversations/${conversationId}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: userMessageId,
      role: "user",
      content: "persist this message across refresh",
    }),
  });
  assert(userMessage.response.status === 201, `User message failed with HTTP ${userMessage.response.status}.`);

  const assistantMessageId = `assistant-${suffix}`;
  const assistantMessage = await request(`/api/chat/conversations/${conversationId}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: assistantMessageId,
      role: "assistant",
      content: "confirmed durable response",
    }),
  });
  assert(assistantMessage.response.status === 201, `Assistant message failed with HTTP ${assistantMessage.response.status}.`);

  // A new request with the same authenticated cookie is the refresh boundary.
  const refreshed = await request("/api/chat/conversations");
  const restored = refreshed.body?.conversations?.find((item) => item.id === conversationId);
  assert(refreshed.response.ok && restored, `Conversation was not restored after refresh: ${JSON.stringify(refreshed.body)}`);
  assert(
    restored.messages?.map((message) => message.id).join(",") === `${userMessageId},${assistantMessageId}`,
    `Messages were not restored in order: ${JSON.stringify(restored.messages)}`,
  );

  await register(otherEmail, "other");
  const otherHistory = await request("/api/chat/conversations", {}, "other");
  assert(otherHistory.response.ok && otherHistory.body?.conversations?.length === 0, "Conversation history crossed user boundaries.");

  const deleted = await request(`/api/chat/conversations/${conversationId}`, { method: "DELETE" });
  assert(deleted.response.status === 204, `Conversation cleanup failed with HTTP ${deleted.response.status}.`);
  console.log(JSON.stringify({
    database: "pass",
    send: "pass",
    refresh: "pass",
    messageOrder: "pass",
    crossUserIsolation: "pass",
  }));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});