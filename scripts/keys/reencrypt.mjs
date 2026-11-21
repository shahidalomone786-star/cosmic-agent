#!/usr/bin/env node
/**
 * Master-key rotation tool for EREN API Key Vault (`user_api_keys`).
 *
 * Usage:
 *   KEY_VAULT_OLD_MASTER_KEY=<base64_32B> \
 *   KEY_VAULT_MASTER_KEY=<base64_32B> \
 *   DATABASE_URL=postgres://... \
 *   node scripts/keys/reencrypt.mjs [--old-version 1] [--new-version 2] [--dry-run] [--batch-size 100]
 */
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const DEK_SALT = Buffer.from("eren-key-vault-dek-v1", "utf8");
const HMAC_SALT = Buffer.from("eren-key-vault-hmac-v1", "utf8");
const HMAC_INFO = Buffer.from("fingerprint-v1", "utf8");

export function parse32ByteBase64Key(raw, label) {
  if (!raw || typeof raw !== "string") {
    throw new Error(`${label} is required.`);
  }
  const trimmed = raw.trim();
  if (!/^[A-Za-z0-9+/=]+$/.test(trimmed)) {
    throw new Error(`${label} must be valid base64.`);
  }
  const buf = Buffer.from(trimmed, "base64");
  if (buf.length !== 32) {
    throw new Error(`${label} must decode to exactly 32 bytes (got ${buf.length}).`);
  }
  return buf;
}

function deriveOwnerSubkey(masterKey, ownerId, keyVersion) {
  return Buffer.from(
    crypto.hkdfSync(
      "sha256",
      masterKey,
      DEK_SALT,
      Buffer.from(`${ownerId}|v${keyVersion}`, "utf8"),
      32,
    ),
  );
}

function buildAad(row, keyVersion) {
  return Buffer.from(
    `${row.owner_id}|${row.id}|${row.provider}|${keyVersion}`,
    "utf8",
  );
}

function decryptRowWithMasterKey(row, masterKey) {
  const parts = String(row.ciphertext || "").split(".");
  if (parts.length !== 2) {
    throw new Error(`Invalid ciphertext envelope on row ${row.id}`);
  }
  const encrypted = Buffer.from(parts[0], "base64");
  const authTag = Buffer.from(parts[1], "base64");
  const iv = Buffer.from(String(row.iv || ""), "base64");
  if (iv.length !== 12 || authTag.length !== 16 || encrypted.length === 0) {
    throw new Error(`Invalid IV/tag length on row ${row.id}`);
  }
  const subkey = deriveOwnerSubkey(masterKey, row.owner_id, row.key_version);
  const decipher = crypto.createDecipheriv("aes-256-gcm", subkey, iv, {
    authTagLength: 16,
  });
  decipher.setAAD(buildAad(row, row.key_version));
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
}

function encryptRowWithMasterKey(row, plaintext, masterKey, newVersion) {
  const iv = crypto.randomBytes(12);
  const subkey = deriveOwnerSubkey(masterKey, row.owner_id, newVersion);
  const cipher = crypto.createCipheriv("aes-256-gcm", subkey, iv, {
    authTagLength: 16,
  });
  cipher.setAAD(buildAad(row, newVersion));
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    ciphertext: `${encrypted.toString("base64")}.${authTag.toString("base64")}`,
    iv: iv.toString("base64"),
    key_version: newVersion,
  };
}

function computeFingerprint(provider, plaintext, masterKey, fingerprintKeyOverride) {
  let hmacKey;
  if (fingerprintKeyOverride) {
    const trimmed = fingerprintKeyOverride.trim();
    if (/^[A-Za-z0-9+/=]+$/.test(trimmed) && Buffer.from(trimmed, "base64").length === 32) {
      hmacKey = Buffer.from(trimmed, "base64");
    } else {
      hmacKey = crypto.createHash("sha256").update(trimmed, "utf8").digest();
    }
  } else {
    hmacKey = Buffer.from(crypto.hkdfSync("sha256", masterKey, HMAC_SALT, HMAC_INFO, 32));
  }
  return crypto
    .createHmac("sha256", hmacKey)
    .update(`${provider}|${plaintext.trim()}`, "utf8")
    .digest("hex");
}

/**
 * Re-encrypts rows in memory or against a SQL client callback cleanly.
 */
export function reencryptVaultRow(row, options) {
  const oldKey = parse32ByteBase64Key(options.oldMasterKeyBase64, "oldMasterKey");
  const newKey = parse32ByteBase64Key(options.newMasterKeyBase64, "newMasterKey");
  const newVersion = Number(options.newVersion);
  if (!Number.isInteger(newVersion) || newVersion <= 0) {
    throw new Error("newVersion must be a positive integer.");
  }

  const plaintext = decryptRowWithMasterKey(row, oldKey);
  const reencrypted = encryptRowWithMasterKey(row, plaintext, newKey, newVersion);

  // Verify round-trip before returning
  const verifyPlaintext = decryptRowWithMasterKey(
    { ...row, ...reencrypted },
    newKey,
  );
  if (verifyPlaintext !== plaintext) {
    throw new Error(`Round-trip verification failed for row ${row.id}`);
  }

  const fingerprint = computeFingerprint(
    row.provider,
    plaintext,
    newKey,
    options.fingerprintKeyOverride,
  );

  return {
    ...reencrypted,
    fingerprint,
  };
}

export async function runReencryptDatabase({
  pool,
  oldMasterKeyBase64,
  newMasterKeyBase64,
  oldVersion,
  newVersion,
  dryRun = false,
  batchSize = 100,
  fingerprintKeyOverride,
}) {
  parse32ByteBase64Key(oldMasterKeyBase64, "KEY_VAULT_OLD_MASTER_KEY");
  parse32ByteBase64Key(newMasterKeyBase64, "KEY_VAULT_MASTER_KEY");
  if (!Number.isInteger(newVersion) || newVersion <= 0) {
    throw new Error("newVersion must be a positive integer.");
  }

  let processed = 0;
  let updated = 0;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    while (true) {
      const params = [newVersion, batchSize];
      const versionFilter = oldVersion ? "AND key_version = $3" : "";
      if (oldVersion) params.push(oldVersion);

      const { rows } = await client.query(
        `SELECT id, owner_id, provider, ciphertext, iv, key_version
         FROM user_api_keys
         WHERE key_version <> $1 ${versionFilter}
         ORDER BY created_at ASC
         LIMIT $2
         FOR UPDATE`,
        params,
      );
      if (rows.length === 0) break;

      for (const row of rows) {
        processed += 1;
        const rotated = reencryptVaultRow(row, {
          oldMasterKeyBase64,
          newMasterKeyBase64,
          newVersion,
          fingerprintKeyOverride,
        });
        if (!dryRun) {
          await client.query(
            `UPDATE user_api_keys
             SET ciphertext = $1, iv = $2, key_version = $3, fingerprint = $4
             WHERE id = $5`,
            [
              rotated.ciphertext,
              rotated.iv,
              rotated.key_version,
              rotated.fingerprint,
              row.id,
            ],
          );
          updated += 1;
        }
      }
      if (dryRun) {
        // Avoid looping infinitely in dry-run since rows aren't updated
        break;
      }
    }
    if (dryRun) {
      await client.query("ROLLBACK");
    } else {
      await client.query("COMMIT");
    }
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }

  return { processed, updated, dryRun, newVersion };
}

function parseCliArgs(argv) {
  const args = {
    dryRun: false,
    batchSize: 100,
    oldVersion: undefined,
    newVersion: Number.parseInt(process.env.KEY_VAULT_MASTER_KEY_VERSION || "2", 10),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--dry-run") args.dryRun = true;
    else if (token === "--batch-size" && argv[i + 1]) {
      args.batchSize = Math.max(1, Number.parseInt(argv[++i], 10) || 100);
    } else if (token === "--old-version" && argv[i + 1]) {
      args.oldVersion = Number.parseInt(argv[++i], 10);
    } else if (token === "--new-version" && argv[i + 1]) {
      args.newVersion = Number.parseInt(argv[++i], 10);
    }
  }
  return args;
}

const isCliEntry =
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isCliEntry) {
  const require = createRequire(import.meta.url);
  const { Pool } = require("pg");
  const args = parseCliArgs(process.argv.slice(2));
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    console.error("DATABASE_URL is required.");
    process.exit(1);
  }
  const pool = new Pool({ connectionString: databaseUrl });
  runReencryptDatabase({
    pool,
    oldMasterKeyBase64: process.env.KEY_VAULT_OLD_MASTER_KEY,
    newMasterKeyBase64: process.env.KEY_VAULT_MASTER_KEY,
    oldVersion: args.oldVersion,
    newVersion: args.newVersion,
    dryRun: args.dryRun,
    batchSize: args.batchSize,
    fingerprintKeyOverride: process.env.KEY_VAULT_FINGERPRINT_KEY,
  })
    .then((summary) => {
      console.log(JSON.stringify(summary));
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    })
    .finally(async () => {
      await pool.end().catch(() => undefined);
    });
}
