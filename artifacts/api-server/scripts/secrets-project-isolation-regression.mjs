const baseUrl = (
  process.env.SECRETS_ISOLATION_API_URL
  ?? (process.env.REPLIT_DEV_DOMAIN ? `https://${process.env.REPLIT_DEV_DOMAIN}` : "http://127.0.0.1:80")
).replace(/\/$/, "");
const suffix = `${process.pid}-${Date.now()}`;
const email = `secrets-isolation-${suffix}@example.invalid`;
const password = `SecretsIsolation-${process.pid}-Ready!`;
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
  return { status: response.status, body };
}

function json(body) {
  return {
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

function names(body) {
  return Array.isArray(body) ? body.map((secret) => secret.name) : [];
}

function secretCount(body) {
  const module = body?.categories
    ?.flatMap((category) => category.modules ?? [])
    ?.find((item) => item.id === "secrets");
  return module?.counts?.secrets;
}

async function main() {
  const health = await request("/api/healthz");
  assert(health.status === 200 && health.body?.database === "ok", `Database is not ready: ${JSON.stringify(health.body)}`);

  const registered = await request("/api/auth/register", {
    method: "POST",
    ...json({ email, password }),
  });
  assert(registered.status === 201, `Registration failed with HTTP ${registered.status}.`);

  const projectAResponse = await request("/api/workspace-projects", {
    method: "POST",
    ...json({ name: `Secrets isolation A ${suffix}` }),
  });
  const projectBResponse = await request("/api/workspace-projects", {
    method: "POST",
    ...json({ name: `Secrets isolation B ${suffix}` }),
  });
  assert(projectAResponse.status === 201 && projectBResponse.status === 201, "Could not create both test projects.");
  const projectA = projectAResponse.body.project.projectId;
  const projectB = projectBResponse.body.project.projectId;

  const scopedName = `PROJECT_A_${suffix}`;
  const created = await request("/api/settings/secrets", {
    method: "POST",
    ...json({ projectId: projectA, name: scopedName, value: `project-a-value-${suffix}` }),
  });
  assert(created.status === 201, `Project A secret creation failed with HTTP ${created.status}.`);
  const secretId = created.body.id;

  const listA = await request(`/api/settings/secrets?projectId=${encodeURIComponent(projectA)}`);
  const listB = await request(`/api/settings/secrets?projectId=${encodeURIComponent(projectB)}`);
  const controlCenterA = await request(`/api/settings/control-center?projectId=${encodeURIComponent(projectA)}`);
  const controlCenterB = await request(`/api/settings/control-center?projectId=${encodeURIComponent(projectB)}`);
  assert(listA.status === 200 && names(listA.body).includes(scopedName), "Project A could not list its own secret.");
  assert(listB.status === 200 && !names(listB.body).includes(scopedName), "Project B listed Project A's secret.");
  assert(controlCenterA.status === 200 && secretCount(controlCenterA.body) === 1, "Project A Control Center did not report its secret.");
  assert(controlCenterB.status === 200 && secretCount(controlCenterB.body) === 0, "Project B Control Center reported Project A's secret.");

  const rotateFromB = await request(`/api/settings/secrets/${secretId}/rotate`, {
    method: "POST",
    ...json({ projectId: projectB, value: `wrong-project-value-${suffix}` }),
  });
  const deleteFromB = await request(`/api/settings/secrets/${secretId}`, {
    method: "DELETE",
    ...json({ projectId: projectB }),
  });
  assert(rotateFromB.status === 404, `Project B rotated Project A's secret with HTTP ${rotateFromB.status}.`);
  assert(deleteFromB.status === 404, `Project B deleted Project A's secret with HTTP ${deleteFromB.status}.`);

  const rotateFromA = await request(`/api/settings/secrets/${secretId}/rotate`, {
    method: "POST",
    ...json({ projectId: projectA, value: `rotated-project-a-value-${suffix}` }),
  });
  assert(rotateFromA.status === 200, `Project A could not rotate its own secret: HTTP ${rotateFromA.status}.`);
  const deleteFromA = await request(`/api/settings/secrets/${secretId}`, {
    method: "DELETE",
    ...json({ projectId: projectA }),
  });
  assert(deleteFromA.status === 204, `Project A could not delete its own secret: HTTP ${deleteFromA.status}.`);

  const legacyName = `LEGACY_SINGLE_PROJECT_${suffix}`;
  const legacyCreated = await request("/api/settings/secrets", {
    method: "POST",
    ...json({ name: legacyName, value: `legacy-value-${suffix}` }),
  });
  assert(legacyCreated.status === 201, `Unscoped secret creation failed with HTTP ${legacyCreated.status}.`);
  const legacyListed = await request("/api/settings/secrets");
  assert(legacyListed.status === 200 && names(legacyListed.body).includes(legacyName), "Unscoped secret was not listed.");
  const legacyRotated = await request(`/api/settings/secrets/${legacyCreated.body.id}/rotate`, {
    method: "POST",
    ...json({ value: `legacy-rotated-value-${suffix}` }),
  });
  assert(legacyRotated.status === 200, `Unscoped secret rotation failed with HTTP ${legacyRotated.status}.`);
  const legacyDeleted = await request(`/api/settings/secrets/${legacyCreated.body.id}`, { method: "DELETE" });
  assert(legacyDeleted.status === 204, `Unscoped secret deletion failed with HTTP ${legacyDeleted.status}.`);

  console.log(JSON.stringify({
    projectA: "isolated",
    projectB: "cannot_list_or_mutate_project_a",
    controlCenter: "project_scoped",
    projectASecretLifecycle: "create_rotate_delete",
    legacySecretLifecycle: "create_list_rotate_delete",
  }));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});