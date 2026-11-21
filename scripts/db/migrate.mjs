#!/usr/bin/env node
/**
 * Applies SQL migrations from lib/db/migrations/*.sql idempotently against DATABASE_URL
 * and verifies that required API Key Vault tables exist afterwards.
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const migrationsDir = path.join(repoRoot, "lib/db/migrations");
const REQUIRED_VAULT_TABLES = [
  "user_api_keys",
  "user_key_settings",
  "user_key_events",
  "user_key_daily_usage",
];

async function main() {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    console.error(
      "ERROR: DATABASE_URL is not set. Set DATABASE_URL to a PostgreSQL connection string and re-run `npm run db:migrate`.",
    );
    process.exit(1);
  }

  const requireFromDb = createRequire(path.join(repoRoot, "lib/db/package.json"));
  const { Pool } = requireFromDb("pg");
  const pool = new Pool({ connectionString: databaseUrl });

  try {
    const files = fs
      .readdirSync(migrationsDir)
      .filter((name) => name.endsWith(".sql"))
      .sort();

    if (files.length === 0) {
      console.log("No SQL migrations found in lib/db/migrations.");
      return;
    }

    for (const file of files) {
      const fullPath = path.join(migrationsDir, file);
      const sqlText = fs.readFileSync(fullPath, "utf8");
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(sqlText);
        await client.query("COMMIT");
        console.log(`Applied migration: ${file}`);
      } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    }

    const res = await pool.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
      [REQUIRED_VAULT_TABLES],
    );
    const present = new Set(res.rows.map((r) => r.table_name));
    const missing = REQUIRED_VAULT_TABLES.filter((name) => !present.has(name));
    if (missing.length > 0) {
      console.error(
        `ERROR: Vault tables still missing after migration: ${missing.join(", ")}`,
      );
      process.exit(1);
    }

    console.log(
      `Verified API Key Vault tables present: ${REQUIRED_VAULT_TABLES.join(", ")}`,
    );
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error("Database migration failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
