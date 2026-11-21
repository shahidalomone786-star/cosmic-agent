import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  getDevVaultKeyFilePath,
  getKeyVaultStatus,
  KeyVaultSchemaMissingError,
  resetDevVaultKeyCacheForTests,
  verifyKeyVaultTables,
} from "../test-dist/key-vault.mjs";
import app from "../test-dist/app.mjs";

const MASTER_KEY_B64 = crypto.randomBytes(32).toString("base64");

function makeFakeGeminiKey(suffix = "x7Qa") {
  return `AIzaSyContractTestKey0000000000${suffix}`;
}

async function startServer() {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function registerUser(baseUrl, prefix) {
  const email = `${prefix}-${crypto.randomUUID().slice(0, 8)}@example.invalid`;
  const res = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: baseUrl },
    body: JSON.stringify({ email, password: "ContractTestPassword!2026" }),
  });
  assert.equal(res.status, 201);
  const rawCookie = res.headers.get("set-cookie");
  assert.ok(rawCookie);
  return { cookie: rawCookie.split(";", 1)[0] };
}

async function withEnv(overrides, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(overrides)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetDevVaultKeyCacheForTests();
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetDevVaultKeyCacheForTests();
  }
}

async function withMockFetch(mockImpl, fn) {
  const originalFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith("http://127.0.0.1:") || url.startsWith("http://localhost:")) {
      return originalFetch(input, init);
    }
    return mockImpl(url, init);
  };
  try {
    return await fn();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function assertWellFormedVaultEnvelope(body) {
  assert.equal(typeof body, "object");
  assert.ok(body !== null);
  assert.equal(typeof body.vault, "object");
  assert.equal(typeof body.vault.enabled, "boolean");
  assert.ok(body.vault.reason === null || typeof body.vault.reason === "string");
  assert.ok(body.vault.storage === "persistent" || body.vault.storage === "temporary");
  assert.equal(typeof body.vault.devKey, "boolean");
  assert.ok(Array.isArray(body.keys), "keys must always be an array");
  assert.equal(typeof body.settings, "object");
  assert.ok(["round_robin", "priority_failover", "least_used"].includes(body.settings.strategy));
  assert.ok(["strict_user_only", "platform_when_empty"].includes(body.settings.fallbackPolicy));
  assert.equal(typeof body.settings.allowPlatformKeys, "boolean");
  assert.equal(typeof body.limits, "object");
  assert.equal(body.limits.maxKeysPerOwner, 100);
  assert.equal(body.limits.maxBatchSize, 100);
  assert.equal(body.limits.activityRetention, 200);
}

test("server contract: enabled-empty, enabled-with-keys, vault-disabled (prod), DB-unavailable, and 100 keys", async () => {
  const srv = await startServer();
  try {
    const user = await registerUser(srv.baseUrl, "contract");

    // 1. enabled-empty
    await withEnv(
      {
        NODE_ENV: "production",
        KEY_VAULT_MASTER_KEY: MASTER_KEY_B64,
        KEY_VAULT_SIMULATE_DB_UNAVAILABLE: undefined,
      },
      async () => {
        const res = await fetch(`${srv.baseUrl}/api/keys`, {
          headers: { Cookie: user.cookie },
        });
        assert.equal(res.status, 200);
        assert.equal(res.headers.get("cache-control"), "no-store");
        const body = await res.json();
        assertWellFormedVaultEnvelope(body);
        assert.equal(body.vault.enabled, true);
        assert.equal(body.vault.devKey, false);
        assert.equal(body.vault.reason, null);
        assert.equal(body.keys.length, 0);

        const settingsRes = await fetch(`${srv.baseUrl}/api/keys/settings`, {
          headers: { Cookie: user.cookie },
        });
        assert.equal(settingsRes.status, 200);
        const settingsBody = await settingsRes.json();
        assert.equal(settingsBody.vault.enabled, true);
        assert.equal(settingsBody.settings.strategy, "round_robin");

        const activityRes = await fetch(`${srv.baseUrl}/api/keys/activity?limit=50`, {
          headers: { Cookie: user.cookie },
        });
        assert.equal(activityRes.status, 200);
        const activityBody = await activityRes.json();
        assert.equal(activityBody.vault.enabled, true);
        assert.ok(Array.isArray(activityBody.events));
      },
    );

    // 2. enabled-with-keys
    await withEnv(
      {
        NODE_ENV: "production",
        KEY_VAULT_MASTER_KEY: MASTER_KEY_B64,
        KEY_VAULT_SIMULATE_DB_UNAVAILABLE: undefined,
      },
      async () => {
        const secretKey = makeFakeGeminiKey("c0Nt");
        await withMockFetch(
          async () => new Response(JSON.stringify({ models: [] }), { status: 200 }),
          async () => {
            const addRes = await fetch(`${srv.baseUrl}/api/keys`, {
              method: "POST",
              headers: {
                Cookie: user.cookie,
                Origin: srv.baseUrl,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                provider: "gemini",
                keys: [secretKey],
                label: "Contract Key",
              }),
            });
            assert.equal(addRes.status, 201);
            const addBody = await addRes.json();
            assert.equal(addBody.vault.enabled, true);
            assert.equal(addBody.summary.added, 1);

            const listRes = await fetch(`${srv.baseUrl}/api/keys`, {
              headers: { Cookie: user.cookie },
            });
            assert.equal(listRes.status, 200);
            const rawText = await listRes.text();
            assert.equal(rawText.includes(secretKey), false, "Plaintext key must never appear");
            const body = JSON.parse(rawText);
            assertWellFormedVaultEnvelope(body);
            assert.equal(body.keys.length, 1);
            assert.equal(body.keys[0].last4, "c0Nt");
            assert.equal("ciphertext" in body.keys[0], false);
          },
        );
      },
    );

    // 3. vault-disabled in production (missing KEY_VAULT_MASTER_KEY -> fail closed with well-formed 503)
    await withEnv(
      {
        NODE_ENV: "production",
        KEY_VAULT_MASTER_KEY: undefined,
        KEY_VAULT_ALLOW_DEV_KEY_IN_TEST: "1",
        KEY_VAULT_SIMULATE_DB_UNAVAILABLE: undefined,
      },
      async () => {
        const res = await fetch(`${srv.baseUrl}/api/keys`, {
          headers: { Cookie: user.cookie },
        });
        assert.equal(res.status, 503);
        const body = await res.json();
        assertWellFormedVaultEnvelope(body);
        assert.equal(body.vault.enabled, false);
        assert.equal(body.vault.devKey, false);
        assert.match(body.vault.reason, /KEY_VAULT_MASTER_KEY/);
        assert.equal(body.keys.length, 0);
        assert.equal(body.code, "key_vault_disabled");

        const settingsRes = await fetch(`${srv.baseUrl}/api/keys/settings`, {
          headers: { Cookie: user.cookie },
        });
        assert.equal(settingsRes.status, 503);
        const settingsBody = await settingsRes.json();
        assert.equal(settingsBody.vault.enabled, false);
        assert.ok(settingsBody.settings);

        const activityRes = await fetch(`${srv.baseUrl}/api/keys/activity?limit=50`, {
          headers: { Cookie: user.cookie },
        });
        assert.equal(activityRes.status, 503);
        const activityBody = await activityRes.json();
        assert.equal(activityBody.vault.enabled, false);
        assert.deepEqual(activityBody.events, []);
      },
    );

    // 4. DB-unavailable -> 503 with well-formed envelope across all GET endpoints
    await withEnv(
      {
        NODE_ENV: "production",
        KEY_VAULT_MASTER_KEY: MASTER_KEY_B64,
        KEY_VAULT_SIMULATE_DB_UNAVAILABLE: "1",
      },
      async () => {
        const res = await fetch(`${srv.baseUrl}/api/keys`, {
          headers: { Cookie: user.cookie },
        });
        assert.equal(res.status, 503);
        const body = await res.json();
        assertWellFormedVaultEnvelope(body);
        assert.equal(body.vault.enabled, false);
        assert.equal(body.code, "key_vault_db_unavailable");
        assert.match(body.vault.reason, /database|db:migrate/i);

        const settingsRes = await fetch(`${srv.baseUrl}/api/keys/settings`, {
          headers: { Cookie: user.cookie },
        });
        assert.equal(settingsRes.status, 503);
        const settingsBody = await settingsRes.json();
        assert.equal(settingsBody.code, "key_vault_db_unavailable");
        assert.ok(settingsBody.settings);

        const activityRes = await fetch(`${srv.baseUrl}/api/keys/activity?limit=50`, {
          headers: { Cookie: user.cookie },
        });
        assert.equal(activityRes.status, 503);
        const activityBody = await activityRes.json();
        assert.equal(activityBody.code, "key_vault_db_unavailable");
        assert.deepEqual(activityBody.events, []);
      },
    );

    // 5. 100 keys max capacity contract
    const bulkUser = await registerUser(srv.baseUrl, "contract-100");
    await withEnv(
      {
        NODE_ENV: "production",
        KEY_VAULT_MASTER_KEY: MASTER_KEY_B64,
        KEY_VAULT_SIMULATE_DB_UNAVAILABLE: undefined,
      },
      async () => {
        const hundredKeys = Array.from({ length: 100 }, (_, i) =>
          `AIzaSyHundredKeyContract${String(i).padStart(4, "0")}ABCD`,
        );
        await withMockFetch(
          async () => new Response(JSON.stringify({ models: [] }), { status: 200 }),
          async () => {
            const addRes = await fetch(`${srv.baseUrl}/api/keys`, {
              method: "POST",
              headers: {
                Cookie: bulkUser.cookie,
                Origin: srv.baseUrl,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                provider: "gemini",
                keys: hundredKeys,
                label: "BulkPool",
              }),
            });
            assert.equal(addRes.status, 201);
            const addBody = await addRes.json();
            assert.equal(addBody.summary.added, 100);
            assert.equal(addBody.results.length, 100);

            const listRes = await fetch(`${srv.baseUrl}/api/keys`, {
              headers: { Cookie: bulkUser.cookie },
            });
            assert.equal(listRes.status, 200);
            const listBody = await listRes.json();
            assertWellFormedVaultEnvelope(listBody);
            assert.equal(listBody.keys.length, 100);

            // 101st key rejected cleanly
            const overflowRes = await fetch(`${srv.baseUrl}/api/keys`, {
              method: "POST",
              headers: {
                Cookie: bulkUser.cookie,
                Origin: srv.baseUrl,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                provider: "gemini",
                keys: ["AIzaSyOverflowKeyContract0101EFGH"],
              }),
            });
            assert.equal(overflowRes.status, 400);
          },
        );
      },
    );
  } finally {
    await srv.close();
  }
});

test("environment: non-production dev key auto-generates with 0600 permissions and persists; production fails closed", async () => {
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cosmic-dev-key-test-"));
  try {
    await withEnv(
      {
        NODE_ENV: "development",
        COSMIC_DATA_DIR: tmpDataDir,
        KEY_VAULT_MASTER_KEY: undefined,
        KEY_VAULT_ALLOW_DEV_KEY_IN_TEST: "1",
        KEY_VAULT_DISABLE_DEV_KEY: undefined,
      },
      async () => {
        const status1 = getKeyVaultStatus();
        assert.equal(status1.enabled, true);
        assert.equal(status1.devKey, true);
        assert.equal(status1.reason, null);

        const keyFile = getDevVaultKeyFilePath();
        assert.equal(fs.existsSync(keyFile), true, "Dev key file must be persisted");
        const stat = fs.statSync(keyFile);
        assert.equal(stat.mode & 0o777, 0o600, "Dev key file must have 0600 permissions");
        const content1 = fs.readFileSync(keyFile, "utf8").trim();
        assert.equal(Buffer.from(content1, "base64").length, 32);

        // Reloading from disk reuses exact same key
        resetDevVaultKeyCacheForTests();
        const status2 = getKeyVaultStatus();
        assert.equal(status2.enabled, true);
        assert.equal(status2.devKey, true);
        assert.equal(fs.readFileSync(keyFile, "utf8").trim(), content1);
      },
    );

    // Production must fail closed even if dev key file exists on disk
    await withEnv(
      {
        NODE_ENV: "production",
        COSMIC_DATA_DIR: tmpDataDir,
        KEY_VAULT_MASTER_KEY: undefined,
        KEY_VAULT_ALLOW_DEV_KEY_IN_TEST: "1",
      },
      async () => {
        const prodStatus = getKeyVaultStatus();
        assert.equal(prodStatus.enabled, false);
        assert.equal(prodStatus.devKey, false);
        assert.match(prodStatus.reason ?? "", /KEY_VAULT_MASTER_KEY/);
      },
    );
  } finally {
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
});

test("startup guard: verifyKeyVaultTables fails loudly when tables are missing and passes when all 4 exist", async () => {
  await assert.rejects(
    async () => {
      await verifyKeyVaultTables({
        query: async () => ({ rows: [{ table_name: "user_api_keys" }] }),
      });
    },
    (err) => {
      assert.ok(err instanceof KeyVaultSchemaMissingError);
      assert.deepEqual(err.missingTables, [
        "user_key_settings",
        "user_key_events",
        "user_key_daily_usage",
      ]);
      assert.match(err.message, /npm run db:migrate/);
      return true;
    },
  );

  const ok = await verifyKeyVaultTables({
    query: async () => ({
      rows: [
        { table_name: "user_api_keys" },
        { table_name: "user_key_settings" },
        { table_name: "user_key_events" },
        { table_name: "user_key_daily_usage" },
      ],
    }),
  });
  assert.deepEqual(ok, { checked: true, missingTables: [] });
});
