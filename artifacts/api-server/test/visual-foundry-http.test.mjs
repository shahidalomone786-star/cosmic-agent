import assert from "node:assert/strict";
import crypto from "node:crypto";
import { existsSync, readdirSync, rmSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";

import app from "../test-dist/app.mjs";
import { workspacePath } from "../test-dist/local-workspace.mjs";
import { ensureWorkspaceProject } from "../test-dist/phase13-governance.mjs";

async function startTestServer() {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function registerCookieClient(baseUrl, label) {
  const suffix = `${label}-${crypto.randomUUID().slice(0, 8)}`;
  const res = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: baseUrl },
    body: JSON.stringify({
      email: `vf-${suffix}@example.invalid`,
      password: "StrongTestPassword!123",
    }),
  });
  assert.equal(res.status, 201, `Expected 201 on register for ${label}`);
  const setCookie = res.headers.get("set-cookie");
  assert.ok(setCookie, "Expected session cookie on register");
  const cookie = setCookie.split(";")[0];
  const body = await res.json();
  return { user: body.user, cookie };
}

function authHeaders(baseUrl, cookie, json = true) {
  return {
    Origin: baseUrl,
    Cookie: cookie,
    ...(json ? { "Content-Type": "application/json" } : {}),
  };
}

test("REAL HTTP: Unauthenticated requests to Visual Foundry return 401", async () => {
  const srv = await startTestServer();
  try {
    const endpoints = [
      ["GET", "/api/visual-foundry/providers"],
      ["GET", "/api/visual-foundry/search?q=home"],
      ["GET", "/api/visual-foundry/favorites"],
      ["GET", "/api/visual-foundry/projects/default/attachments"],
      ["POST", "/api/visual-foundry/projects/default/uploads"],
    ];
    for (const [method, endpoint] of endpoints) {
      const res = await fetch(`${srv.baseUrl}${endpoint}`, {
        method,
        headers: { Origin: srv.baseUrl, "Content-Type": "application/json" },
        body: method === "POST" ? JSON.stringify({}) : undefined,
      });
      assert.equal(res.status, 401, `Expected 401 on ${method} ${endpoint}`);
    }
  } finally {
    await srv.close();
  }
});

test("REAL HTTP: End-to-end Visual Foundry routes, upload validation, attach/plan/apply, and cross-user 403 isolation", async () => {
  const srv = await startTestServer();
  const projectA = `vf-http-${crypto.randomUUID().slice(0, 8)}`;
  let workspaceDir = "";

  try {
    const userA = await registerCookieClient(srv.baseUrl, "user-a");
    const userB = await registerCookieClient(srv.baseUrl, "user-b");
    workspaceDir = workspacePath(userA.user.id, projectA);
    await ensureWorkspaceProject(userA.user.id, projectA, "VF HTTP Test Project");

    // 1. Providers status
    const provRes = await fetch(`${srv.baseUrl}/api/visual-foundry/providers`, {
      headers: authHeaders(srv.baseUrl, userA.cookie, false),
    });
    assert.equal(provRes.status, 200);
    const provJson = await provRes.json();
    assert.equal(provJson.ok, true);
    assert.ok(provJson.providers.some((p) => p.provider_id === "iconify" && p.enabled));
    assert.ok(provJson.providers.some((p) => p.provider_id === "polyhaven" && !p.enabled));

    // 2. Live search (Iconify + Curated)
    const searchRes = await fetch(
      `${srv.baseUrl}/api/visual-foundry/search?q=home&providers=iconify&limit=4`,
      { headers: authHeaders(srv.baseUrl, userA.cookie, false) },
    );
    assert.equal(searchRes.status, 200);
    const searchJson = await searchRes.json();
    assert.equal(searchJson.ok, true);
    assert.ok(Array.isArray(searchJson.items) && searchJson.items.length > 0);
    const firstIcon = searchJson.items[0];

    // 3. Favorites add / list / delete
    const favAddRes = await fetch(`${srv.baseUrl}/api/visual-foundry/favorites`, {
      method: "POST",
      headers: authHeaders(srv.baseUrl, userA.cookie),
      body: JSON.stringify({ assetId: firstIcon.asset_id, assetSnapshot: firstIcon }),
    });
    assert.equal(favAddRes.status, 200);
    const favListRes = await fetch(`${srv.baseUrl}/api/visual-foundry/favorites`, {
      headers: authHeaders(srv.baseUrl, userA.cookie, false),
    });
    assert.equal(favListRes.status, 200);
    const favListJson = await favListRes.json();
    assert.ok(favListJson.favorites.some((a) => a.asset_id === firstIcon.asset_id));

    const favDelRes = await fetch(
      `${srv.baseUrl}/api/visual-foundry/favorites/${encodeURIComponent(firstIcon.asset_id)}`,
      { method: "DELETE", headers: authHeaders(srv.baseUrl, userA.cookie, false) },
    );
    assert.equal(favDelRes.status, 200);

    // 4. Collections create / add item / isolation / delete
    const colCreateRes = await fetch(`${srv.baseUrl}/api/visual-foundry/collections`, {
      method: "POST",
      headers: authHeaders(srv.baseUrl, userA.cookie),
      body: JSON.stringify({
        name: "My Isolated Collection",
        description: "HTTP test collection",
        tags: ["http-test"],
      }),
    });
    assert.equal(colCreateRes.status, 201);
    const colJson = await colCreateRes.json();
    const colId = colJson.collection.id;
    assert.ok(colId);

    const colAddItemRes = await fetch(`${srv.baseUrl}/api/visual-foundry/collections/${colId}/items`, {
      method: "POST",
      headers: authHeaders(srv.baseUrl, userA.cookie),
      body: JSON.stringify({ assetId: firstIcon.asset_id, assetSnapshot: firstIcon }),
    });
    assert.equal(colAddItemRes.status, 200);

    const colListRes = await fetch(`${srv.baseUrl}/api/visual-foundry/collections`, {
      headers: authHeaders(srv.baseUrl, userA.cookie, false),
    });
    assert.equal(colListRes.status, 200);
    const colListJson = await colListRes.json();
    assert.ok(Array.isArray(colListJson.curated) && colListJson.curated.length >= 1);
    assert.ok(colListJson.user.some((c) => c.id === colId && c.items.length === 1));

    // Cross-user collection delete denied
    const crossColDel = await fetch(`${srv.baseUrl}/api/visual-foundry/collections/${colId}`, {
      method: "DELETE",
      headers: authHeaders(srv.baseUrl, userB.cookie, false),
    });
    assert.ok(crossColDel.status === 403 || crossColDel.status === 404);

    // Owner delete succeeds
    const colDelRes = await fetch(`${srv.baseUrl}/api/visual-foundry/collections/${colId}`, {
      method: "DELETE",
      headers: authHeaders(srv.baseUrl, userA.cookie, false),
    });
    assert.equal(colDelRes.status, 200);

    // 5. Design Brief upsert + read
    const briefPutRes = await fetch(
      `${srv.baseUrl}/api/visual-foundry/projects/${projectA}/design-brief`,
      {
        method: "PUT",
        headers: authHeaders(srv.baseUrl, userA.cookie),
        body: JSON.stringify({
          visual_style: "Monochrome Ocean Glass",
          brand_personality: "minimal, cosmic, crisp",
          icon_style: "outline",
          typography_direction: "Space Grotesk headings + Inter body",
        }),
      },
    );
    assert.equal(briefPutRes.status, 200);
    const briefGetRes = await fetch(
      `${srv.baseUrl}/api/visual-foundry/projects/${projectA}/design-brief`,
      { headers: authHeaders(srv.baseUrl, userA.cookie, false) },
    );
    assert.equal(briefGetRes.status, 200);
    const briefJson = await briefGetRes.json();
    assert.equal(briefJson.design_brief.visual_style, "Monochrome Ocean Glass");

    // 6. Attach asset -> 201 and 0 workspace writes
    const attachRes = await fetch(
      `${srv.baseUrl}/api/visual-foundry/projects/${projectA}/attachments`,
      {
        method: "POST",
        headers: authHeaders(srv.baseUrl, userA.cookie),
        body: JSON.stringify({
          assetId: "cosmic_curated:editorial-hero-split-section",
          intendedRole: "hero",
          intendedUsage: "Landing hero split layout",
        }),
      },
    );
    assert.equal(attachRes.status, 201);
    assert.equal(
      existsSync(workspaceDir) ? readdirSync(workspaceDir).length : 0,
      0,
      "Attach must not write files to workspace",
    );

    // 7. Private Uploads: valid SVG succeeds (201), spoofed MZ EXE-as-PNG fails (422)
    const validSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/></svg>`;
    const validUploadRes = await fetch(
      `${srv.baseUrl}/api/visual-foundry/projects/${projectA}/uploads`,
      {
        method: "POST",
        headers: authHeaders(srv.baseUrl, userA.cookie),
        body: JSON.stringify({
          filename: "brand-mark.svg",
          title: "Brand Mark",
          assetType: "icon",
          contentBase64: Buffer.from(validSvg, "utf8").toString("base64"),
        }),
      },
    );
    assert.equal(validUploadRes.status, 201);
    const uploadedAsset = (await validUploadRes.json()).asset;
    assert.equal(uploadedAsset.provider_id, "user_upload");

    const spoofedExe = Buffer.concat([Buffer.from("MZ"), Buffer.from("malicious payload")]).toString("base64");
    const spoofedRes = await fetch(
      `${srv.baseUrl}/api/visual-foundry/projects/${projectA}/uploads`,
      {
        method: "POST",
        headers: authHeaders(srv.baseUrl, userA.cookie),
        body: JSON.stringify({
          filename: "fake-avatar.png",
          assetType: "image",
          contentBase64: spoofedExe,
        }),
      },
    );
    assert.equal(spoofedRes.status, 422);

    // 8. Dry-run Plan (0 writes) -> Verified Apply (writes file + THIRD_PARTY_NOTICES.md + provenance)
    const planRes = await fetch(
      `${srv.baseUrl}/api/visual-foundry/projects/${projectA}/plans`,
      {
        method: "POST",
        headers: authHeaders(srv.baseUrl, userA.cookie),
        body: JSON.stringify({
          assetIds: ["cosmic_curated:editorial-hero-split-section"],
          targetStack: "vite-react",
        }),
      },
    );
    assert.equal(planRes.status, 201);
    const planJson = await planRes.json();
    const planId = planJson.plan.plan_id;
    assert.ok(planId);
    assert.equal(planJson.plan.can_apply, true);
    assert.ok(planJson.plan.target_files.length >= 1);
    assert.equal(
      existsSync(workspaceDir) ? readdirSync(workspaceDir).length : 0,
      0,
      "Dry-run plan must not write files to workspace",
    );

    const applyRes = await fetch(
      `${srv.baseUrl}/api/visual-foundry/projects/${projectA}/plans/${planId}/apply`,
      {
        method: "POST",
        headers: authHeaders(srv.baseUrl, userA.cookie),
        body: JSON.stringify({ overwriteConflicts: true }),
      },
    );
    assert.equal(applyRes.status, 200);
    const applyJson = await applyRes.json();
    assert.equal(applyJson.ok, true);
    assert.ok(applyJson.written_files.length >= 1);
    assert.ok(existsSync(path.join(workspaceDir, "THIRD_PARTY_NOTICES.md")));

    const provListRes = await fetch(
      `${srv.baseUrl}/api/visual-foundry/projects/${projectA}/provenance`,
      { headers: authHeaders(srv.baseUrl, userA.cookie, false) },
    );
    assert.equal(provListRes.status, 200);
    const provListJson = await provListRes.json();
    assert.ok(provListJson.provenance.length >= 1);

    // 9. Cross-user isolation (User B blocked with 403 on User A's project)
    const crossChecks = [
      ["GET", `/api/visual-foundry/projects/${projectA}/attachments`],
      ["POST", `/api/visual-foundry/projects/${projectA}/attachments`, { assetId: firstIcon.asset_id }],
      ["GET", `/api/visual-foundry/projects/${projectA}/design-brief`],
      ["PUT", `/api/visual-foundry/projects/${projectA}/design-brief`, { aesthetic_direction: "Hack" }],
      ["GET", `/api/visual-foundry/projects/${projectA}/provenance`],
      ["POST", `/api/visual-foundry/projects/${projectA}/uploads`, { filename: "x.svg", contentBase64: Buffer.from(validSvg).toString("base64") }],
      ["POST", `/api/visual-foundry/projects/${projectA}/plans`, { assetIds: ["cosmic_curated:editorial-hero-split-section"] }],
    ];
    for (const [method, endpoint, body] of crossChecks) {
      const r = await fetch(`${srv.baseUrl}${endpoint}`, {
        method,
        headers: authHeaders(srv.baseUrl, userB.cookie, Boolean(body)),
        body: body ? JSON.stringify(body) : undefined,
      });
      assert.equal(r.status, 403, `Expected 403 cross-user on ${method} ${endpoint}`);
    }
  } finally {
    if (workspaceDir) rmSync(workspaceDir, { recursive: true, force: true });
    await srv.close();
  }
});
