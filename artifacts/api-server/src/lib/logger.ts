import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import pino from "pino";

function resolveRuntimeSessionSecret(): string {
  const configured = process.env.SESSION_SECRET?.trim();
  if (configured) return configured;

  const isTest =
    Boolean(process.env.NODE_TEST_CONTEXT) ||
    process.execArgv.some((arg) => arg.includes("--test")) ||
    process.argv.some((arg) => arg.includes("--test") || arg.endsWith(".test.mjs"));
  if (!isTest) {
    try {
      const dataDir = process.env.COSMIC_DATA_DIR?.trim()
        ? path.resolve(process.env.COSMIC_DATA_DIR.trim())
        : path.resolve(process.cwd(), ".cosmic-data");
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      const secretFile = path.join(dataDir, ".session-secret");
      if (fs.existsSync(secretFile)) {
        const existing = fs.readFileSync(secretFile, "utf8").trim();
        if (existing.length >= 32) return existing;
      }
      const generated = crypto.randomBytes(32).toString("hex");
      fs.writeFileSync(secretFile, generated, { encoding: "utf8", mode: 0o600 });
      return generated;
    } catch {
      // Fallback to ephemeral CSPRNG secret below
    }
  }
  return crypto.randomBytes(32).toString("hex");
}

process.env.SESSION_SECRET = resolveRuntimeSessionSecret();
if (process.env.GEMINI_API_KEY && !process.env.GEMINI_API_KEY_1) {
  process.env.GEMINI_API_KEY_1 = process.env.GEMINI_API_KEY;
}

const isProduction = process.env.NODE_ENV === "production";

export const logger = pino({
  level: process.env.LOG_LEVEL ?? "info",
  redact: [
    "req.headers.authorization",
    "req.headers.cookie",
    "res.headers['set-cookie']",
  ],
  ...(isProduction
    ? {}
    : {
        transport: {
          target: "pino-pretty",
          options: { colorize: true },
        },
      }),
});
