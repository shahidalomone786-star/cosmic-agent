import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import test from "node:test";
import pino from "pino";

import app from "../test-dist/app.mjs";
import {
  and,
  db,
  eq,
  userApiKeysTable,
  userKeyDailyUsageTable,
  userKeyEventsTable,
  userKeySettingsTable,
  usersTable,
} from "../test-dist/db.mjs";
import {
  ErenGeminiClient,
  executeErenToolCall,
  startErenSession,
  subscribeErenSessionEvents,
} from "../test-dist/eren.mjs";
import { GeminiProvider } from "../test-dist/gemini-provider.mjs";
import { GroqProvider } from "../test-dist/groq-provider.mjs";
import {
  addOwnerKeysBulk,
  assertKeyVaultConfigured,
  buildKeyAad,
  decryptApiKey,
  DEFAULT_COOLDOWN_BASE_MS,
  deleteAllOwnerKeys,
  deleteOwnerKey,
  deriveOwnerSubkey,
  encryptApiKey,
  fingerprintApiKey,
  getKeyVaultUnavailableReason,
  incrementKeyDailyUsage,
  isKeyVaultConfigured,
  KEY_VAULT_MAX_KEYS_PER_OWNER,
  KeyVaultDisabledError,
  listOwnerKeyActivity,
  listOwnerKeys,
  MAX_COOLDOWN_MS,
  parseRetryDelayMs,
  PlatformKeysDisabledError,
  resetUserKeyPoolCoordinatorsForTest,
  resolveKeySource,
  testOwnerKey,
  TRANSIENT_5XX_BACKOFF_MS,
  updateOwnerKey,
  updateOwnerKeySettings,
  UserKeyPool,
  UserKeysExhaustedError,
  validateProviderKeyLive,
} from "../test-dist/key-vault.mjs";
import { createRedactedPinoOptions } from "../test-dist/logger.mjs";
import {
  ensureWorkspaceProject,
  recordGovernanceAudit,
  resetUserRateLimitsForTest,
} from "../test-dist/phase13-governance.mjs";
import {
  REDACTED_SECRET_REPLACEMENT,
  redactSecrets,
  redactSecretsInObject,
  runWithRedactedSecrets,
} from "../test-dist/redact-secrets.mjs";
import { rufloLiveEventHub } from "../test-dist/ruflo-live-events.mjs";
import { reencryptVaultRow, runReencryptDatabase } from "../../../scripts/keys/reencrypt.mjs";

const TEST_MASTER_KEY_V1 = crypto.randomBytes(32).toString("base64");
const TEST_MASTER_KEY_V2 = crypto.randomBytes(32).toString("base64");

function makeFakeGeminiKey(tag) {
  return `AIzaSyTestVault_${String(tag).replace(/[^A-Za-z0-9_-]/g, "")}_9876543210`;
}

function makeFakeGroqKey(tag) {
  return `gsk_TestVault_${String(tag).replace(/[^A-Za-z0-9_-]/g, "")}_abcdefghij123456`;
}

async function withMasterKey(keyBase64, fn, extraEnv = {}) {
  const prev = {
    KEY_VAULT_MASTER_KEY: process.env.KEY_VAULT_MASTER_KEY,
    KEY_VAULT_MASTER_KEY_VERSION: process.env.KEY_VAULT_MASTER_KEY_VERSION,
    KEY_VAULT_PREVIOUS_MASTER_KEYS: process.env.KEY_VAULT_PREVIOUS_MASTER_KEYS,
    KEY_VAULT_FINGERPRINT_KEY: process.env.KEY_VAULT_FINGERPRINT_KEY,
    ALLOW_PLATFORM_KEYS: process.env.ALLOW_PLATFORM_KEYS,
    SESSION_SECRET: process.env.SESSION_SECRET,
  };
  if (keyBase64 === undefined) delete process.env.KEY_VAULT_MASTER_KEY;
  else process.env.KEY_VAULT_MASTER_KEY = keyBase64;
  for (const [k, v] of Object.entries(extraEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    for (const k of Object.keys(extraEnv)) {
      if (!(k in prev)) delete process.env[k];
    }
  }
}

async function withMockFetch(mockFetch, fn) {
  const orig = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (urlStr.startsWith("http://127.0.0.1:") || urlStr.startsWith("http://localhost:")) {
      return orig(input, init);
    }
    return mockFetch(input, init);
  };
  try {
    return await fn();
  } finally {
    globalThis.fetch = orig;
  }
}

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
      email: `vault-${suffix}@example.invalid`,
      password: "StrongTestPassword!123",
    }),
  });
  assert.equal(res.status, 201);
  const setCookie = res.headers.get("set-cookie");
  assert.ok(setCookie, "Expected session cookie on register");
  const cookie = setCookie.split(";")[0];
  const body = await res.json();
  return { user: body.user, cookie };
}

async function createSeededOwner(tag) {
  const id = `owner-${tag}-${crypto.randomUUID().slice(0, 8)}`;
  await db.insert(usersTable).values({
    id,
    email: `${id}@example.invalid`,
    passwordHash: "seeded-hash",
  });
  await ensureWorkspaceProject(id, "default", "Default");
  return id;
}

// ============================================================================
// 1. REAL: Cryptography, Fail-Closed Master Key, HMAC Fingerprints & Rotation
// ============================================================================

test("REAL: AES-256-GCM round-trip, fresh 96-bit IV, tamper/AAD failure, fail-closed without KEY_VAULT_MASTER_KEY, and rotation", async () => {
  const prevSessionSecret = process.env.SESSION_SECRET;
  process.env.SESSION_SECRET = "session-secret-must-never-be-used-for-vault-crypto-123456";

  try {
    await withMasterKey(undefined, async () => {
      assert.equal(isKeyVaultConfigured(), false);
      assert.match(getKeyVaultUnavailableReason() ?? "", /KEY_VAULT_MASTER_KEY/);
      assert.throws(() => assertKeyVaultConfigured(), KeyVaultDisabledError);
    });

    await withMasterKey("dG9vLXNob3J0", async () => {
      assert.equal(isKeyVaultConfigured(), false);
      assert.throws(() => assertKeyVaultConfigured(), KeyVaultDisabledError);
    });

    await withMasterKey(TEST_MASTER_KEY_V1, async () => {
      assert.equal(isKeyVaultConfigured(), true);
      const rawKey = makeFakeGeminiKey("crypto1");
      const enc1 = encryptApiKey({
        ownerId: "user-1",
        keyId: "key-1",
        provider: "gemini",
        plaintext: rawKey,
      });
      const enc2 = encryptApiKey({
        ownerId: "user-1",
        keyId: "key-1",
        provider: "gemini",
        plaintext: rawKey,
      });

      assert.equal(Buffer.from(enc1.iv, "base64").length, 12, "IV must be 96 bits (12 bytes)");
      assert.notEqual(enc1.iv, enc2.iv, "Fresh random IV required per encryption");
      assert.notEqual(enc1.ciphertext, enc2.ciphertext);
      assert.equal(enc1.ciphertext.includes(rawKey), false);

      const dec = decryptApiKey({
        ownerId: "user-1",
        keyId: "key-1",
        provider: "gemini",
        ciphertext: enc1.ciphertext,
        iv: enc1.iv,
        keyVersion: enc1.keyVersion,
      });
      assert.equal(dec, rawKey);

      // Tampered ciphertext must fail GCM authentication
      const [ctPart, tagPart] = enc1.ciphertext.split(".");
      const ctBuf = Buffer.from(ctPart, "base64");
      ctBuf[0] ^= 0xff;
      assert.throws(() =>
        decryptApiKey({
          ownerId: "user-1",
          keyId: "key-1",
          provider: "gemini",
          ciphertext: `${ctBuf.toString("base64")}.${tagPart}`,
          iv: enc1.iv,
          keyVersion: enc1.keyVersion,
        }),
      );

      // Wrong owner, keyId, provider, or keyVersion (AAD / subkey mismatch) must fail
      assert.throws(() =>
        decryptApiKey({
          ownerId: "user-2",
          keyId: "key-1",
          provider: "gemini",
          ciphertext: enc1.ciphertext,
          iv: enc1.iv,
          keyVersion: enc1.keyVersion,
        }),
      );
      assert.throws(() =>
        decryptApiKey({
          ownerId: "user-1",
          keyId: "key-2",
          provider: "gemini",
          ciphertext: enc1.ciphertext,
          iv: enc1.iv,
          keyVersion: enc1.keyVersion,
        }),
      );
      assert.throws(() =>
        decryptApiKey({
          ownerId: "user-1",
          keyId: "key-1",
          provider: "groq",
          ciphertext: enc1.ciphertext,
          iv: enc1.iv,
          keyVersion: enc1.keyVersion,
        }),
      );

      // HMAC-SHA256 fingerprint is independent of SESSION_SECRET
      const fp1 = fingerprintApiKey("gemini", rawKey);
      process.env.SESSION_SECRET = "completely-different-session-secret-xyz-99999";
      const fp2 = fingerprintApiKey("gemini", rawKey);
      const fpOtherProvider = fingerprintApiKey("groq", rawKey);
      assert.equal(fp1, fp2, "Fingerprint must not depend on SESSION_SECRET");
      assert.notEqual(fp1, fpOtherProvider);
      assert.equal(
        buildKeyAad({ ownerId: "u1", keyId: "k1", provider: "gemini", keyVersion: 1 }).toString("utf8"),
        "u1|k1|gemini|1",
      );
      assert.notDeepEqual(
        deriveOwnerSubkey("u1", 1),
        deriveOwnerSubkey("u2", 1),
      );

      // Master-key rotation (v1 -> v2 via scripts/keys/reencrypt.mjs)
      const rotated = reencryptVaultRow(
        {
          id: "key-1",
          owner_id: "user-1",
          provider: "gemini",
          ciphertext: enc1.ciphertext,
          iv: enc1.iv,
          key_version: 1,
        },
        {
          oldMasterKeyBase64: TEST_MASTER_KEY_V1,
          newMasterKeyBase64: TEST_MASTER_KEY_V2,
          newVersion: 2,
        },
      );
      assert.equal(rotated.key_version, 2);
      assert.notEqual(rotated.ciphertext, enc1.ciphertext);

      // Verify old key cannot decrypt rotated row, new key decrypts it cleanly
      assert.throws(() =>
        decryptApiKey({
          ownerId: "user-1",
          keyId: "key-1",
          provider: "gemini",
          ciphertext: rotated.ciphertext,
          iv: rotated.iv,
          keyVersion: rotated.key_version,
          masterKeyOverride: Buffer.from(TEST_MASTER_KEY_V1, "base64"),
        }),
      );
      const rotatedPlaintext = decryptApiKey({
        ownerId: "user-1",
        keyId: "key-1",
        provider: "gemini",
        ciphertext: rotated.ciphertext,
        iv: rotated.iv,
        keyVersion: rotated.key_version,
        masterKeyOverride: Buffer.from(TEST_MASTER_KEY_V2, "base64"),
      });
      assert.equal(rotatedPlaintext, rawKey);

      // Verify runReencryptDatabase batch helper with a fake PG client
      const updatedQueries = [];
      let selectCalls = 0;
      const fakePool = {
        connect: async () => ({
          query: async (sqlText, params) => {
            if (sqlText.startsWith("SELECT")) {
              selectCalls += 1;
              return {
                rows:
                  selectCalls === 1
                    ? [
                        {
                          id: "key-1",
                          owner_id: "user-1",
                          provider: "gemini",
                          ciphertext: enc1.ciphertext,
                          iv: enc1.iv,
                          key_version: 1,
                        },
                      ]
                    : [],
              };
            }
            if (sqlText.startsWith("UPDATE")) {
              updatedQueries.push(params);
            }
            return { rows: [] };
          },
          release: () => {},
        }),
      };
      const dbSummary = await runReencryptDatabase({
        pool: fakePool,
        oldMasterKeyBase64: TEST_MASTER_KEY_V1,
        newMasterKeyBase64: TEST_MASTER_KEY_V2,
        oldVersion: 1,
        newVersion: 2,
      });
      assert.equal(dbSummary.processed, 1);
      assert.equal(dbSummary.updated, 1);
      assert.equal(updatedQueries.length, 1);
    });
  } finally {
    if (prevSessionSecret === undefined) delete process.env.SESSION_SECRET;
    else process.env.SESSION_SECRET = prevSessionSecret;
  }
});

// ============================================================================
// 2. REAL + FIXTURE: HTTP API Security, Owner Isolation, CSRF, Rate Limits, Wipe
// ============================================================================

test("REAL + FIXTURE: HTTP /api/keys enforces auth, fail-closed 503, CSRF, headers, validation, masking, owner isolation (404), rate limit, and hard wipe", async () => {
  const srv = await startTestServer();
  try {
    // Unauthenticated requests -> 401
    const unauthRes = await fetch(`${srv.baseUrl}/api/keys`);
    assert.equal(unauthRes.status, 401);
    assert.equal(unauthRes.headers.get("cache-control"), "no-store");

    const userA = await registerCookieClient(srv.baseUrl, "http-a");
    const userB = await registerCookieClient(srv.baseUrl, "http-b");

    // Fail-closed 503 when KEY_VAULT_MASTER_KEY is absent (even when authenticated)
    await withMasterKey(undefined, async () => {
      const res503 = await fetch(`${srv.baseUrl}/api/keys`, {
        headers: { Cookie: userA.cookie },
      });
      assert.equal(res503.status, 503);
      const body503 = await res503.json();
      assert.equal(body503.code, "key_vault_disabled");
      assert.match(body503.error, /KEY_VAULT_MASTER_KEY/);
    });

    await withMasterKey(TEST_MASTER_KEY_V1, async () => {
      // CSRF checks on mutations
      const missingOrigin = await fetch(`${srv.baseUrl}/api/keys`, {
        method: "POST",
        headers: {
          Cookie: userA.cookie,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ provider: "gemini", keys: makeFakeGeminiKey("csrf1") }),
      });
      assert.equal(missingOrigin.status, 403);

      const evilOrigin = await fetch(`${srv.baseUrl}/api/keys`, {
        method: "POST",
        headers: {
          Cookie: userA.cookie,
          Origin: "https://evil.example",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ provider: "gemini", keys: makeFakeGeminiKey("csrf2") }),
      });
      assert.equal(evilOrigin.status, 403);

      const crossSite = await fetch(`${srv.baseUrl}/api/keys`, {
        method: "POST",
        headers: {
          Cookie: userA.cookie,
          Origin: srv.baseUrl,
          "Sec-Fetch-Site": "cross-site",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ provider: "gemini", keys: makeFakeGeminiKey("csrf3") }),
      });
      assert.equal(crossSite.status, 403);

      // Non-JSON rejected (415)
      const nonJson = await fetch(`${srv.baseUrl}/api/keys`, {
        method: "POST",
        headers: {
          Cookie: userA.cookie,
          Origin: srv.baseUrl,
          "Content-Type": "text/plain",
        },
        body: "provider=gemini",
      });
      assert.equal(nonJson.status, 415);

      // Strict schema validation -> 400
      const badSchema = await fetch(`${srv.baseUrl}/api/keys`, {
        method: "POST",
        headers: {
          Cookie: userA.cookie,
          Origin: srv.baseUrl,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          provider: "gemini",
          keys: makeFakeGeminiKey("bad"),
          baseUrl: "https://attacker.example",
        }),
      });
      assert.equal(badSchema.status, 400);

      // Add a valid Gemini key for User A with mocked fixed-host fetch
      const rawSecret = makeFakeGeminiKey("ownerA99");
      const seenValidationCalls = [];
      await withMockFetch(
        async (url, init) => {
          seenValidationCalls.push({ url: String(url), init });
          return new Response(JSON.stringify({ models: [] }), { status: 200 });
        },
        async () => {
          const addRes = await fetch(`${srv.baseUrl}/api/keys`, {
            method: "POST",
            headers: {
              Cookie: userA.cookie,
              Origin: srv.baseUrl,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              provider: "gemini",
              keys: rawSecret,
              label: "Primary Gem",
            }),
          });
          assert.equal(addRes.status, 201);
          assert.equal(addRes.headers.get("cache-control"), "no-store");
          const addText = await addRes.text();
          assert.equal(addText.includes(rawSecret), false, "Plaintext key must never appear in POST response");
          const addBody = JSON.parse(addText);
          assert.equal(addBody.summary.added, 1);
          const keyId = addBody.results[0].key.id;
          assert.equal(addBody.results[0].key.last4, rawSecret.slice(-4));
          assert.equal("ciphertext" in addBody.results[0].key, false);

          // Verify fixed URL, header auth, zero ?key=, no redirects
          assert.equal(seenValidationCalls.length, 1);
          assert.equal(seenValidationCalls[0].url, "https://generativelanguage.googleapis.com/v1beta/models");
          assert.equal(seenValidationCalls[0].init?.redirect, "error");
          assert.equal(seenValidationCalls[0].init?.headers?.["x-goog-api-key"], rawSecret);

          // Raw DB row contains ciphertext, IV, fingerprint, last4 — ZERO plaintext
          const [rawDbRow] = await db
            .select()
            .from(userApiKeysTable)
            .where(eq(userApiKeysTable.id, keyId));
          assert.ok(rawDbRow);
          assert.equal(JSON.stringify(rawDbRow).includes(rawSecret), false);
          assert.notEqual(rawDbRow.ciphertext, rawSecret);
          assert.equal(Buffer.from(rawDbRow.iv, "base64").length, 12);

          // GET list, GET/PUT settings, PATCH, POST test, GET activity — never contain plaintext or ciphertext
          const listRes = await fetch(`${srv.baseUrl}/api/keys`, {
            headers: { Cookie: userA.cookie },
          });
          assert.equal(listRes.status, 200);
          const listText = await listRes.text();
          assert.equal(listText.includes(rawSecret), false);
          assert.equal(listText.includes(rawDbRow.ciphertext), false);

          // No reveal or export endpoints exist
          const revealRes = await fetch(`${srv.baseUrl}/api/keys/${keyId}/reveal`, {
            headers: { Cookie: userA.cookie },
          });
          assert.equal(revealRes.status, 404);
          const exportRes = await fetch(`${srv.baseUrl}/api/keys/export`, {
            headers: { Cookie: userA.cookie },
          });
          assert.equal(exportRes.status, 404);

          // Cross-owner isolation: User B gets 404 on User A's key ID
          for (const [method, endpoint, payload] of [
            ["PATCH", `/api/keys/${keyId}`, { label: "Stolen" }],
            ["POST", `/api/keys/${keyId}/test`, {}],
            ["DELETE", `/api/keys/${keyId}`, undefined],
          ]) {
            const isoRes = await fetch(`${srv.baseUrl}${endpoint}`, {
              method,
              headers: {
                Cookie: userB.cookie,
                Origin: srv.baseUrl,
                ...(payload ? { "Content-Type": "application/json" } : {}),
              },
              ...(payload ? { body: JSON.stringify(payload) } : {}),
            });
            assert.equal(isoRes.status, 404, `Expected 404 for cross-owner ${method} ${endpoint}`);
          }

          // PATCH disable -> re-enable, POST /test, GET /activity
          const patchRes = await fetch(`${srv.baseUrl}/api/keys/${keyId}`, {
            method: "PATCH",
            headers: {
              Cookie: userA.cookie,
              Origin: srv.baseUrl,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ enabled: false, label: "Paused Key" }),
          });
          assert.equal(patchRes.status, 200);
          assert.equal((await patchRes.json()).key.status, "disabled");

          const putSettingsRes = await fetch(`${srv.baseUrl}/api/keys/settings`, {
            method: "PUT",
            headers: {
              Cookie: userA.cookie,
              Origin: srv.baseUrl,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ strategy: "least_used" }),
          });
          assert.equal(putSettingsRes.status, 200);
          assert.equal((await putSettingsRes.json()).settings.strategy, "least_used");

          const testRes = await fetch(`${srv.baseUrl}/api/keys/${keyId}/test`, {
            method: "POST",
            headers: {
              Cookie: userA.cookie,
              Origin: srv.baseUrl,
              "Content-Type": "application/json",
            },
            body: "{}",
          });
          assert.equal(testRes.status, 200);
          const testText = await testRes.text();
          assert.equal(testText.includes(rawSecret), false);

          const activityRes = await fetch(`${srv.baseUrl}/api/keys/activity`, {
            headers: { Cookie: userA.cookie },
          });
          assert.equal(activityRes.status, 200);
          const activityText = await activityRes.text();
          assert.equal(activityText.includes(rawSecret), false);
          assert.equal(activityText.includes(rawDbRow.ciphertext), false);
          const activityBody = JSON.parse(activityText);
          assert.ok(activityBody.events.some((e) => e.eventType === "key.added"));
          assert.ok(activityBody.events.some((e) => e.eventType === "key.disabled"));
          assert.ok(activityBody.events.some((e) => e.eventType === "key.validated"));
          assert.equal(activityBody.events[0].fingerprint, rawDbRow.fingerprint);

          // Per-user rate limit on keys_test (max 20/min; already did 1 -> 20 more hits 429)
          let saw429 = false;
          for (let i = 0; i < 21; i += 1) {
            const rlRes = await fetch(`${srv.baseUrl}/api/keys/${keyId}/test`, {
              method: "POST",
              headers: {
                Cookie: userA.cookie,
                Origin: srv.baseUrl,
                "Content-Type": "application/json",
              },
              body: "{}",
            });
            if (rlRes.status === 429) {
              saw429 = true;
              assert.ok(Number(rlRes.headers.get("retry-after")) >= 1);
              break;
            }
          }
          assert.equal(saw429, true, "Expected 429 from per-user keys_test rate limiter");
        },
      );

      // Account deletion wipes owner's keys and settings while leaving User B intact
      await withMockFetch(
        async () => new Response(JSON.stringify({ data: [] }), { status: 200 }),
        async () => {
          const userBAdd = await fetch(`${srv.baseUrl}/api/keys`, {
            method: "POST",
            headers: {
              Cookie: userB.cookie,
              Origin: srv.baseUrl,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ provider: "groq", keys: makeFakeGroqKey("userBkeep") }),
          });
          assert.equal(userBAdd.status, 201);
        },
      );

      const delAccountRes = await fetch(`${srv.baseUrl}/api/auth/account`, {
        method: "DELETE",
        headers: {
          Cookie: userA.cookie,
          Origin: srv.baseUrl,
        },
      });
      assert.equal(delAccountRes.status, 200);

      const userARemaining = await db
        .select()
        .from(userApiKeysTable)
        .where(eq(userApiKeysTable.ownerId, userA.user.id));
      assert.equal(userARemaining.length, 0, "Account deletion must wipe owner keys");

      const userBRemaining = await db
        .select()
        .from(userApiKeysTable)
        .where(eq(userApiKeysTable.ownerId, userB.user.id));
      assert.equal(userBRemaining.length, 1, "Account deletion must not affect other users");
    });
  } finally {
    await srv.close();
  }
});

// ============================================================================
// 3. FIXTURE: Bulk 100-Key Import Concurrency <= 4, Dedupe, All 5 Line Statuses, Max 100
// ============================================================================

test("FIXTURE: Bulk add enforces concurrency <= 4, all 5 line statuses, dedupe, 100-key limit, and 200-event cap", async () => {
  await withMasterKey(TEST_MASTER_KEY_V1, async () => {
    const ownerId = await createSeededOwner("bulk100");
    let inFlight = 0;
    let maxInFlight = 0;

    const batch100 = Array.from({ length: 100 }, (_, i) => makeFakeGeminiKey(`b100_${i}`));
    const outcome100 = await addOwnerKeysBulk(ownerId, {
      provider: "gemini",
      lines: batch100,
      label: "BulkKey",
      fetchImpl: async (url, init) => {
        assert.equal(String(url), "https://generativelanguage.googleapis.com/v1beta/models");
        assert.equal(init?.redirect, "error");
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 8));
        inFlight -= 1;
        return new Response(JSON.stringify({ models: [] }), { status: 200 });
      },
    });

    assert.equal(outcome100.summary.added, 100);
    assert.ok(maxInFlight <= 4 && maxInFlight >= 2, `Expected bounded concurrency <= 4, got ${maxInFlight}`);
    assert.equal((await listOwnerKeys(ownerId)).length, 100);

    // 101st key rejected at max 100 keys limit
    await assert.rejects(
      () =>
        addOwnerKeysBulk(ownerId, {
          provider: "gemini",
          lines: [makeFakeGeminiKey("key101")],
          fetchImpl: async () => new Response("{}", { status: 200 }),
        }),
      /Maximum of 100 API keys/,
    );

    // Mixed batch for a second owner testing all 5 statuses:
    // added, invalid (format + 401), duplicate (in-batch + DB), valid-but-rate-limited, network-error
    const owner2 = await createSeededOwner("mixed");
    const preKey = makeFakeGroqKey("preexisting");
    const newAddedKey = makeFakeGroqKey("newadded");
    const rateLimitedKey = makeFakeGroqKey("ratelimited");
    const rejected401Key = makeFakeGroqKey("rejected401");
    const netErrKey = makeFakeGroqKey("neterr");

    await addOwnerKeysBulk(owner2, {
      provider: "groq",
      lines: [preKey],
      fetchImpl: async () => new Response("{}", { status: 200 }),
    });

    const mixedOutcome = await addOwnerKeysBulk(owner2, {
      provider: "groq",
      lines: [
        newAddedKey,
        newAddedKey, // in-batch duplicate
        preKey, // existing DB duplicate
        "bad-format-key", // format invalid (never hits network)
        rejected401Key, // live 401 invalid (never stored)
        rateLimitedKey, // 429 valid-but-rate-limited (stored healthy w/ cooldown)
        netErrKey, // network error (never stored)
      ],
      fetchImpl: async (url, init) => {
        assert.equal(String(url), "https://api.groq.com/openai/v1/models");
        assert.equal(init?.redirect, "error");
        const auth = init?.headers?.Authorization ?? "";
        if (auth.includes(rejected401Key)) return new Response("unauthorized", { status: 401 });
        if (auth.includes(rateLimitedKey)) {
          return new Response("slow down", { status: 429, headers: { "Retry-After": "45" } });
        }
        if (auth.includes(netErrKey)) throw new Error("ECONNRESET");
        return new Response("{}", { status: 200 });
      },
    });

    assert.deepEqual(
      mixedOutcome.results.map((r) => r.status),
      [
        "added",
        "duplicate",
        "duplicate",
        "invalid",
        "invalid",
        "valid-but-rate-limited",
        "network-error",
      ],
    );
    const storedOwner2 = await listOwnerKeys(owner2);
    // preKey + newAddedKey + rateLimitedKey = 3 stored (rejected401 and netErr NOT stored)
    assert.equal(storedOwner2.length, 3);

    // 200-event cap + hard deletes
    const ownerEventsCap = await createSeededOwner("events200");
    const capKeys1 = Array.from({ length: 100 }, (_, i) => makeFakeGeminiKey(`evA_${i}`));
    await addOwnerKeysBulk(ownerEventsCap, {
      provider: "gemini",
      lines: capKeys1,
      fetchImpl: async () => new Response("{}", { status: 200 }),
    });
    const listBefore = await listOwnerKeys(ownerEventsCap);
    // Test each key (~100 more events) + delete single + bulk add again to surpass 200 events
    const firstId = listBefore[0].id;
    await deleteOwnerKey(ownerEventsCap, firstId);
    const deletedRowCheck = await db
      .select()
      .from(userApiKeysTable)
      .where(eq(userApiKeysTable.id, firstId));
    assert.equal(deletedRowCheck.length, 0, "Single delete must be hard delete");

    await deleteAllOwnerKeys(ownerEventsCap);
    const capKeys2 = Array.from({ length: 100 }, (_, i) => makeFakeGeminiKey(`evB_${i}`));
    await addOwnerKeysBulk(ownerEventsCap, {
      provider: "gemini",
      lines: capKeys2,
      fetchImpl: async () => new Response("{}", { status: 200 }),
    });
    const activityCapped = await db
      .select()
      .from(userKeyEventsTable)
      .where(eq(userKeyEventsTable.ownerId, ownerEventsCap));
    assert.ok(
      activityCapped.length <= 200,
      `Expected <= 200 events per owner, got ${activityCapped.length}`,
    );
    const publicEvents = await listOwnerKeyActivity(ownerEventsCap, 200);
    assert.ok(publicEvents.some((e) => e.eventType === "key.removed"));
  });
});

// ============================================================================
// 4. FIXTURE: Pool Strategies, Per-(Key,Model) Cooldowns, Permanent Invalid, Strict No-Fallback
// ============================================================================

test("FIXTURE: Strategies (round_robin, priority_failover, least_used), retryDelay cooldowns, permanent invalid, 429 failover, and strict no-platform-fallback", async () => {
  await withMasterKey(TEST_MASTER_KEY_V1, async () => {
    resetUserKeyPoolCoordinatorsForTest();
    const ownerId = await createSeededOwner("poolstrat");
    const keys = [
      makeFakeGeminiKey("poolK1"),
      makeFakeGeminiKey("poolK2"),
      makeFakeGeminiKey("poolK3"),
    ];
    await addOwnerKeysBulk(ownerId, {
      provider: "gemini",
      lines: keys,
      fetchImpl: async () => new Response("{}", { status: 200 }),
    });
    const stored = await listOwnerKeys(ownerId);
    const [k1, k2, k3] = stored;

    // 1) round_robin (default with >= 2 keys)
    const poolRR = new UserKeyPool(ownerId, "gemini");
    await poolRR.refresh();
    const rrPicks = [];
    for (let i = 0; i < 6; i += 1) {
      const lease = await poolRR.acquireAsync("gemini-2.5-flash");
      rrPicks.push(lease?.id);
    }
    assert.deepEqual(rrPicks, [k1.id, k2.id, k3.id, k1.id, k2.id, k3.id]);

    // 2) priority_failover: picks k1 until cooled down, then k2
    await updateOwnerKeySettings(ownerId, { strategy: "priority_failover" });
    const poolPF = new UserKeyPool(ownerId, "gemini");
    await poolPF.refresh();
    assert.equal((await poolPF.acquireAsync("gemini-2.5-flash"))?.id, k1.id);
    assert.equal((await poolPF.acquireAsync("gemini-2.5-flash"))?.id, k1.id);

    // Rate-limit k1 on gemini-2.5-flash with explicit retryDelay 12s
    const parsedDelay = parseRetryDelayMs(undefined, JSON.stringify({ error: { details: [{ retryDelay: "12s" }] } }));
    assert.equal(parsedDelay, 12_000);
    poolPF.markRateLimited(k1.id, { category: "RATE_LIMITED_429", httpStatus: 429 }, "gemini-2.5-flash", parsedDelay);
    await poolPF.flushWrites();

    // k1 is cooled down on gemini-2.5-flash (must pick k2), STILL available on gemini-2.5-pro!
    assert.equal((await poolPF.acquireAsync("gemini-2.5-flash"))?.id, k2.id);
    assert.equal((await poolPF.acquireAsync("gemini-2.5-pro"))?.id, k1.id);

    // Verify exponential backoff (60s -> 120s -> ... max 15 min) when retryDelay absent
    poolPF.markRateLimited(k2.id, { category: "RATE_LIMITED_429", httpStatus: 429 }, "gemini-2.5-flash");
    poolPF.markRateLimited(k2.id, { category: "RATE_LIMITED_429", httpStatus: 429 }, "gemini-2.5-flash");
    await poolPF.flushWrites();
    const [k2Db] = await db.select().from(userApiKeysTable).where(eq(userApiKeysTable.id, k2.id));
    const cdEntry = k2Db.cooldowns["gemini-2.5-flash"];
    assert.equal(cdEntry.count, 2);
    assert.ok(cdEntry.until - Date.now() > DEFAULT_COOLDOWN_BASE_MS + 30_000);
    assert.ok(cdEntry.until - Date.now() <= MAX_COOLDOWN_MS + 1_000);

    // 5xx transient failure gets short memory backoff WITHOUT DB cooldown penalty
    poolPF.markFailure(k3.id, false, { category: "OTHER", httpStatus: 503 });
    await poolPF.flushWrites();
    const [k3DbAfter5xx] = await db.select().from(userApiKeysTable).where(eq(userApiKeysTable.id, k3.id));
    assert.equal(k3DbAfter5xx.status, "healthy");
    assert.deepEqual(k3DbAfter5xx.cooldowns, {});
    assert.ok(TRANSIENT_5XX_BACKOFF_MS > 0 && TRANSIENT_5XX_BACKOFF_MS < 10_000);

    // Permanent invalidation (401/403/API_KEY_INVALID) marks key invalid and is NEVER retried
    poolPF.markFailure(k1.id, true, { category: "INVALID_CREDENTIAL", httpStatus: 401 });
    await poolPF.flushWrites();
    const [k1InvalidDb] = await db.select().from(userApiKeysTable).where(eq(userApiKeysTable.id, k1.id));
    assert.equal(k1InvalidDb.status, "invalid");
    assert.notEqual(
      (await poolPF.acquireAsync("gemini-2.5-pro"))?.id,
      k1.id,
      "Invalid key must never be retried",
    );

    // 3) least_used + concurrency safety
    const ownerLU = await createSeededOwner("leastused");
    const luKeys = [makeFakeGeminiKey("lu1"), makeFakeGeminiKey("lu2")];
    await addOwnerKeysBulk(ownerLU, {
      provider: "gemini",
      lines: luKeys,
      fetchImpl: async () => new Response("{}", { status: 200 }),
    });
    await updateOwnerKeySettings(ownerLU, { strategy: "least_used" });
    const [lu1, lu2] = await listOwnerKeys(ownerLU);
    await incrementKeyDailyUsage(ownerLU, lu1.id, { requests: 5, tokens: 500 });
    await incrementKeyDailyUsage(ownerLU, lu2.id, { requests: 1, tokens: 100 });

    const poolLU = new UserKeyPool(ownerLU, "gemini");
    await poolLU.refresh();
    const luFirst = await poolLU.acquireAsync("gemini-2.5-flash");
    assert.equal(luFirst?.id, lu2.id, "least_used must select key with fewer daily requests");

    // Concurrent Promise.all acquireAsync safety across fresh pool
    resetUserKeyPoolCoordinatorsForTest();
    const ownerConc = await createSeededOwner("conc");
    await addOwnerKeysBulk(ownerConc, {
      provider: "gemini",
      lines: [makeFakeGeminiKey("c1"), makeFakeGeminiKey("c2"), makeFakeGeminiKey("c3")],
      fetchImpl: async () => new Response("{}", { status: 200 }),
    });
    const poolConc = new UserKeyPool(ownerConc, "gemini");
    const concurrentLeases = await Promise.all(
      Array.from({ length: 6 }, () => poolConc.acquireAsync("gemini-2.5-flash")),
    );
    const countByKey = new Map();
    for (const l of concurrentLeases) {
      assert.ok(l);
      countByKey.set(l.id, (countByKey.get(l.id) ?? 0) + 1);
    }
    assert.equal(countByKey.size, 3, "Concurrent round-robin must distribute evenly across all 3 keys");

    // 4) 429 on key 1 makes next GeminiProvider request use key 2 + daily usage counters + NEVER falls back to platform keys
    const ownerFailover = await createSeededOwner("failover429");
    const fk1 = makeFakeGeminiKey("fo1");
    const fk2 = makeFakeGeminiKey("fo2");
    await addOwnerKeysBulk(ownerFailover, {
      provider: "gemini",
      lines: [fk1, fk2],
      fetchImpl: async () => new Response("{}", { status: 200 }),
    });
    await updateOwnerKeySettings(ownerFailover, { strategy: "priority_failover" });

    // Set a platform key in env to PROVE we NEVER fall back to it when owner keys exist & fail
    const prevEnvGemini = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = makeFakeGeminiKey("platformNeverUse");
    try {
      const seenHeaders = [];
      await withMockFetch(
        async (_url, init) => {
          const usedKey = init?.headers?.["x-goog-api-key"];
          seenHeaders.push(usedKey);
          assert.notEqual(usedKey, process.env.GEMINI_API_KEY, "Must NEVER use platform key when user has keys");
          if (usedKey === fk1) {
            return new Response(JSON.stringify({ error: { message: "quota", details: [{ retryDelay: "30s" }] } }), {
              status: 429,
            });
          }
          return new Response(
            JSON.stringify({
              candidates: [{ content: { parts: [{ text: "KEY2_SUCCESS" }] } }],
              usageMetadata: { totalTokenCount: 321 },
            }),
            { status: 200 },
          );
        },
        async () => {
          const gemProvider = new GeminiProvider([
            {
              id: "gemini-2.5-flash",
              displayName: "Gemini 2.5 Flash",
              provider: "gemini",
              capabilities: ["fast"],
              contextWindow: 1_000_000,
              enabled: true,
              recommended: true,
            },
          ]);
          const res = await gemProvider.chat({
            ownerId: ownerFailover,
            model: "gemini-2.5-flash",
            messages: [{ role: "user", content: "hi" }],
          });
          assert.equal(res.content, "KEY2_SUCCESS");
          assert.deepEqual(seenHeaders, [fk1, fk2]);

          // Next request when fk1 is cooling down must go directly to fk2
          const res2 = await gemProvider.chat({
            ownerId: ownerFailover,
            model: "gemini-2.5-flash",
            messages: [{ role: "user", content: "hi again" }],
          });
          assert.equal(res2.content, "KEY2_SUCCESS");
          assert.equal(seenHeaders[2], fk2);

          // Now 429 BOTH fk1 and fk2 -> MUST throw UserKeysExhaustedError, NOT use platform key
          await assert.rejects(
            () =>
              withMockFetch(
                async (_u, i) => {
                  assert.notEqual(i?.headers?.["x-goog-api-key"], process.env.GEMINI_API_KEY);
                  return new Response(JSON.stringify({ error: { message: "exhausted" } }), { status: 429 });
                },
                () =>
                  gemProvider.chat({
                    ownerId: ownerFailover,
                    model: "gemini-2.5-flash",
                    messages: [{ role: "user", content: "fail" }],
                  }),
              ),
            (err) =>
              (err instanceof UserKeysExhaustedError || err?.name === "UserKeysExhaustedError") &&
              /all your keys are cooling down or invalid/i.test(err.message),
          );
        },
      );

      // Verify GroqProvider respects UserKeyPool + throws UserKeysExhaustedError when exhausted
      const ownerGroq = await createSeededOwner("groqonly");
      const gk1 = makeFakeGroqKey("groqFail");
      await addOwnerKeysBulk(ownerGroq, {
        provider: "groq",
        lines: [gk1],
        fetchImpl: async () => new Response("{}", { status: 200 }),
      });
      await withMockFetch(
        async () => new Response("invalid", { status: 401 }),
        async () => {
          const groqProv = new GroqProvider([
            {
              id: "llama-3.3-70b-versatile",
              displayName: "Llama",
              provider: "groq",
              capabilities: ["fast"],
              contextWindow: 128_000,
              enabled: true,
              recommended: false,
            },
          ]);
          await assert.rejects(
            () =>
              groqProv.chat({
                ownerId: ownerGroq,
                model: "llama-3.3-70b-versatile",
                messages: [{ role: "user", content: "hi" }],
              }),
            (err) => err instanceof UserKeysExhaustedError || err?.name === "UserKeysExhaustedError",
          );
        },
      );

      // Empty user vault respects ALLOW_PLATFORM_KEYS=false -> PlatformKeysDisabledError
      const emptyOwner = await createSeededOwner("emptyvault");
      process.env.ALLOW_PLATFORM_KEYS = "false";
      await assert.rejects(
        () => resolveKeySource(emptyOwner, "gemini"),
        PlatformKeysDisabledError,
      );
      process.env.ALLOW_PLATFORM_KEYS = "true";
      const platformMgr = await resolveKeySource(emptyOwner, "gemini");
      assert.equal(Boolean(platformMgr.isUserKeyPool), false);
    } finally {
      delete process.env.ALLOW_PLATFORM_KEYS;
      if (prevEnvGemini === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevEnvGemini;
    }
  });
});

// ============================================================================
// 5. REAL + FIXTURE: Redaction (Logger, Errors, SSE, Ruflo Audit, Eren Output & Trace)
// ============================================================================

test("REAL + FIXTURE: redactSecrets masks patterns & owner keys in Pino logs, errors, Ruflo SSE/audit, and Eren model + tool outputs", async () => {
  await withMasterKey(TEST_MASTER_KEY_V1, async () => {
    const fakeAiZa = makeFakeGeminiKey("redactLeak1");
    const fakeGsk = makeFakeGroqKey("redactLeak2");
    const fakeSk = "sk-proj-TestVaultSecret_1234567890abcdef";
    const customOwnerKey = "custom_vault_secret_value_99887766";

    // Unit redaction
    const scrubbed = runWithRedactedSecrets([customOwnerKey], () =>
      redactSecrets(`keys: ${fakeAiZa} | ${fakeGsk} | ${fakeSk} | ${customOwnerKey} | ?key=SHOULD_MASK`),
    );
    assert.equal(scrubbed.includes(fakeAiZa), false);
    assert.equal(scrubbed.includes(fakeGsk), false);
    assert.equal(scrubbed.includes(fakeSk), false);
    assert.equal(scrubbed.includes(customOwnerKey), false);
    assert.equal(scrubbed.includes("SHOULD_MASK"), false);
    assert.ok(scrubbed.includes(REDACTED_SECRET_REPLACEMENT));

    // Pino logger stream capture
    const logChunks = [];
    const captureStream = new Writable({
      write(chunk, _enc, cb) {
        logChunks.push(chunk.toString("utf8"));
        cb();
      },
    });
    const { options } = createRedactedPinoOptions(captureStream);
    const testLogger = pino(options, captureStream);
    runWithRedactedSecrets([customOwnerKey], () => {
      testLogger.error(
        {
          req: { headers: { "x-goog-api-key": fakeAiZa, authorization: `Bearer ${fakeGsk}` } },
          err: new Error(`Upstream failed with ${fakeSk} and ${customOwnerKey}`),
          apiKey: customOwnerKey,
        },
        `Request leaked ${fakeAiZa} and ${fakeGsk}`,
      );
    });
    const logOutput = logChunks.join("");
    for (const secret of [fakeAiZa, fakeGsk, fakeSk, customOwnerKey]) {
      assert.equal(logOutput.includes(secret), false, `Logger output must mask ${secret}`);
    }

    // Ruflo Live Events + Audit
    const published = rufloLiveEventHub.publish("sess-redact", "tool_failed", "failed", {
      error: `Leaked ${fakeAiZa} and ${fakeSk}`,
      apiKey: fakeGsk,
    });
    assert.equal(JSON.stringify(published).includes(fakeAiZa), false);
    assert.equal(JSON.stringify(published).includes(fakeGsk), false);
    assert.equal(JSON.stringify(published).includes(fakeSk), false);

    // Eren tool output redaction (inject fake keys into workspace file and read via read_file)
    const ownerEren = await createSeededOwner("erenredact");
    const wsAccess = await ensureWorkspaceProject(ownerEren, "default", "Default");
    const vaultKey = makeFakeGeminiKey("erenVaultKey");
    await addOwnerKeysBulk(ownerEren, {
      provider: "gemini",
      lines: [vaultKey],
      label: "ErenPrimaryKey",
      fetchImpl: async () => new Response("{}", { status: 200 }),
    });

    const toolSession = {
      id: "sess-tool-redact",
      ownerId: ownerEren,
      workspaceId: wsAccess.workspaceId,
      workspaceOwnerId: wsAccess.ownerId,
      projectId: "default",
      status: "running",
      changedFiles: [],
      pendingUndoFileBaselines: {},
      events: [],
      narrationLog: [],
    };
    const readSet = new Set();
    const tmpLeakFile = `leak-${crypto.randomUUID().slice(0, 6)}.txt`;
    await executeErenToolCall({
      session: toolSession,
      readSet,
      toolName: "write_file",
      args: {
        path: tmpLeakFile,
        content: `GEMINI=${fakeAiZa}\nGROQ=${fakeGsk}\nOPENAI=${fakeSk}\nVAULT=${vaultKey}\n`,
      },
    });
    const readRes = await executeErenToolCall({
      session: toolSession,
      readSet,
      toolName: "read_file",
      args: { path: tmpLeakFile },
    });
    const serializedRead = JSON.stringify(readRes);
    for (const s of [fakeAiZa, fakeGsk, fakeSk, vaultKey]) {
      assert.equal(serializedRead.includes(s), false, "Eren tool output must redact injected keys");
    }

    // Eren run with healthy vault key: emits usage_recorded with keyLabel AND masks leaked keys from model & tool outputs
    const leakedStreamEvents = [];
    await withMockFetch(
      async (_url, init) => {
        const usedKey = init?.headers?.["x-goog-api-key"];
        assert.equal(usedKey, vaultKey, "Eren must acquire owner's vault key");
        const ssePayload = [
          `data: ${JSON.stringify({
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [
                    { text: `Narrating secret ${fakeAiZa} and ${vaultKey}.` },
                    { functionCall: { id: "fc-r1", name: "read_file", args: { path: tmpLeakFile } } },
                  ],
                },
              },
            ],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
          })}\n\n`,
        ];
        // Second turn finishes cleanly
        if ((init?.body ?? "").includes("read_file") && (init?.body ?? "").includes("functionResponse")) {
          return new Response(
            `data: ${JSON.stringify({
              candidates: [
                {
                  content: {
                    role: "model",
                    parts: [{ text: `Done reading ${fakeGsk} and ${fakeSk}.` }],
                  },
                  finishReason: "STOP",
                },
              ],
              usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 10, totalTokenCount: 30 },
            })}\n\n`,
            { status: 200, headers: { "Content-Type": "text/event-stream" } },
          );
        }
        return new Response(ssePayload.join(""), {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      },
      async () => {
        const started = await startErenSession({
          ownerId: ownerEren,
          projectId: "default",
          task: "Read the leak test file",
          skipRateLimit: true,
        });
        const sub = await subscribeErenSessionEvents(ownerEren, started.session.id, undefined, (ev) => {
          leakedStreamEvents.push(ev);
        });
        const finalSession = await started.completionPromise;
        sub?.unsubscribe();

        assert.equal(finalSession.status, "completed");
        const allEvents = [...(sub?.replay ?? []), ...leakedStreamEvents, ...finalSession.events];
        const usageEv = allEvents.find((ev) => ev.type === "usage_recorded");
        assert.ok(usageEv, "Expected usage_recorded event in Eren run");
        assert.equal(usageEv.keyLabel, "ErenPrimaryKey");

        const serializedAll = JSON.stringify({
          finalSession,
          allEvents,
          traceSafe: redactSecretsInObject(finalSession),
        });
        for (const s of [fakeAiZa, fakeGsk, fakeSk, vaultKey]) {
          assert.equal(serializedAll.includes(s), false, `Eren SSE/trace/session must mask ${s}`);
        }
      },
    );

    // Eren pauses immediately with errorCode = user_keys_exhausted when user's vault keys return 429
    const ownerPaused = await createSeededOwner("erenpause");
    const pk1 = makeFakeGeminiKey("pauseK1");
    await addOwnerKeysBulk(ownerPaused, {
      provider: "gemini",
      lines: [pk1],
      fetchImpl: async () => new Response("{}", { status: 200 }),
    });

    await withMockFetch(
      async () => new Response(JSON.stringify({ error: { message: "quota exhausted" } }), { status: 429 }),
      async () => {
        const pausedStart = await startErenSession({
          ownerId: ownerPaused,
          projectId: "default",
          task: "This should pause cleanly when user key hits 429",
          skipRateLimit: true,
        });
        const pausedSession = await pausedStart.completionPromise;
        assert.equal(pausedSession.status, "paused");
        assert.equal(pausedSession.errorCode, "user_keys_exhausted");
        assert.match(pausedSession.pauseReason ?? "", /all your keys are cooling down or invalid/i);
      },
    );

    // Cleanup temp workspace file
    await executeErenToolCall({
      session: toolSession,
      readSet,
      toolName: "delete_file",
      args: { path: tmpLeakFile },
    }).catch(() => undefined);
    await recordGovernanceAudit({
      userId: ownerEren,
      action: "redact.check",
      resourceType: "key_vault",
      metadata: { message: `leaked ${fakeAiZa} ${fakeGsk}` },
    });
  });
});

// ============================================================================
// 6. REAL: Static Grep Guard (No direct env key reads in authenticated paths; no ?key= URLs)
// ============================================================================

test("REAL: Static grep guard ensures no direct env key reads outside key managers and no ?key= Gemini URLs", () => {
  const srcRoot = path.resolve(import.meta.dirname, "../src");
  const allowedEnvKeyFiles = new Set([
    path.join(srcRoot, "ai/gemini-key-manager.ts"),
    path.join(srcRoot, "ai/groq-key-manager.ts"),
    path.join(srcRoot, "lib/logger.ts"),
    path.join(srcRoot, "lib/redact-secrets.ts"),
  ]);

  const violations = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.name.endsWith(".ts")) continue;
      const content = fs.readFileSync(full, "utf8");
      if (!allowedEnvKeyFiles.has(full)) {
        if (/process\.env\.(?:GEMINI_API_KEY|GROQ_API_KEY)/.test(content)) {
          violations.push(`Direct env provider key read in ${path.relative(srcRoot, full)}`);
        }
      }
      if (/generativelanguage\.googleapis\.com[^\n]*[?&]key=/.test(content)) {
        violations.push(`API key in Gemini URL query string in ${path.relative(srcRoot, full)}`);
      }
    }
  }
  walk(srcRoot);
  assert.deepEqual(violations, [], `Static security guard violations:\n${violations.join("\n")}`);
});

// ============================================================================
// 7. LIVE CHECK: Optional spend-capped key only (otherwise NOT VERIFIED)
// ============================================================================

test("LIVE CHECK: Validate spend-capped live key if provided, otherwise NOT VERIFIED", async (t) => {
  const spendCapped = process.env.SPEND_CAPPED_GEMINI_KEY?.trim();
  if (!spendCapped) {
    t.diagnostic("NOT VERIFIED: no spend-capped live Gemini key (SPEND_CAPPED_GEMINI_KEY) provided in environment.");
    return;
  }
  const result = await validateProviderKeyLive("gemini", spendCapped);
  assert.ok(result.status === "healthy" || result.status === "valid-but-rate-limited");
});
