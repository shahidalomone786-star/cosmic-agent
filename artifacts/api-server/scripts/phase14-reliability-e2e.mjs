import { execFileSync } from "node:child_process";

const baseUrl = (process.env.PHASE14_API_URL ?? process.env.COSMIC_SMOKE_URL ?? "http://127.0.0.1:80").replace(/\/$/, "");
const suffix = `${process.pid}-${Date.now()}`;
const email = `phase14-${suffix}@example.invalid`;
const password = `Phase14-${process.pid}-Ready!`;
let cookie = "";

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function request(path, options = {}) {
  const headers = new Headers(options.headers);
  if (cookie) headers.set("cookie", cookie);
  const response = await fetch(`${baseUrl}${path}`, { ...options, headers });
  const setCookie = response.headers.get("set-cookie");
  if (setCookie) cookie = setCookie.split(";")[0];
  const text = await response.text();
  let body;
  try { body = text ? JSON.parse(text) : undefined; } catch { body = text; }
  return { response, body };
}

async function deleteWorkspaceMembership() {
  const sql = `delete from workspace_projects where owner_id in (select id from users where email = '${email}');`;
  execFileSync("psql", ["-v", "ON_ERROR_STOP=1", "-v", `email=${email}`, "-c", sql], { stdio: "ignore" });
}

async function main() {
  const health = await request("/api/healthz");
  assert(health.response.ok, `Health/readiness failed with HTTP ${health.response.status}.`);
  assert(health.body?.status === "ok" && health.body?.database === "ok", `Health/readiness did not prove database readiness: ${JSON.stringify(health.body)}.`);

  const registration = await request("/api/auth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  assert(registration.response.status === 201, `Fresh registration failed with HTTP ${registration.response.status}.`);
  const freshWorkspace = await request("/api/workspace/default/inspect?request=phase14%20fresh%20workspace");
  assert(freshWorkspace.response.ok, `Fresh account could not inspect default workspace: HTTP ${freshWorkspace.response.status}.`);
  assert(Array.isArray(freshWorkspace.body?.structure), "Fresh workspace response did not include structure.");

  const models = await request("/api/ai/models");
  const model = Array.isArray(models.body) ? models.body.find((item) => item.enabled)?.id : undefined;
  assert(typeof model === "string", "No enabled model was returned for the Normal Agent duplicate-request check.");
  const duplicatePayload = {
    task: "Inspect the current workspace and summarize it without proposing or applying code changes.",
    model,
  };
  const duplicateResults = await Promise.all([
    request("/api/ai/agent/sessions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(duplicatePayload) }),
    request("/api/ai/agent/sessions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(duplicatePayload) }),
  ]);
  const providerBlocked = duplicateResults.some(({ response, body }) => response.status === 503 || body?.code === "not_configured" || body?.code === "temporary_failure");
  if (providerBlocked) {
    console.log(JSON.stringify({ health: "pass", freshSignupWorkspace: "pass", normalAgentDuplicate: "NOT VERIFIED — PROVIDER UNAVAILABLE" }));
  } else {
    assert(duplicateResults.every(({ response }) => response.status === 201), `Concurrent Normal Agent requests failed: ${duplicateResults.map(({ response }) => response.status).join(",")}.`);
    assert(duplicateResults[0].body?.id === duplicateResults[1].body?.id, `Concurrent duplicate Normal Agent requests did not reuse one session: ${JSON.stringify(duplicateResults.map(({ body }) => ({ id: body?.id, ownerId: body?.ownerId, task: body?.task, status: body?.status })))}.`);
    console.log(JSON.stringify({ health: "pass", freshSignupWorkspace: "pass", normalAgentDuplicate: "pass", sessionId: duplicateResults[0].body.id }));
  }

  await request("/api/auth/logout", { method: "POST" });
  await deleteWorkspaceMembership();
  const login = await request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  assert(login.response.status === 200, `Legacy-account login failed with HTTP ${login.response.status}.`);
  const repairedWorkspace = await request("/api/workspace/default/inspect?request=phase14%20aged%20account");
  assert(repairedWorkspace.response.ok, `Legacy-account workspace repair failed with HTTP ${repairedWorkspace.response.status}.`);
  console.log(JSON.stringify({ agedAccountRepair: "pass", databaseReady: health.body.database, metricsSample: health.body.metrics?.requests?.sampleSize ?? 0 }));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});