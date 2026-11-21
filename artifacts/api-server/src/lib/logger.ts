import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import pino from "pino";
import { redactSecrets, redactSecretsInObject } from "./redact-secrets";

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
const isTestEnv =
  Boolean(process.env.NODE_TEST_CONTEXT) ||
  process.execArgv.some((arg) => arg.includes("--test")) ||
  process.argv.some((arg) => arg.includes("--test") || arg.endsWith(".test.mjs"));

function serializeRedactedError(err: unknown): Record<string, unknown> {
  if (!err || typeof err !== "object") {
    return { message: typeof err === "string" ? redactSecrets(err) : String(err) };
  }
  const typed = err as Error & { code?: unknown; status?: unknown; cause?: unknown };
  return {
    type: typed.name || "Error",
    message: redactSecrets(typeof typed.message === "string" ? typed.message : String(err)),
    code: typed.code,
    status: typed.status,
    stack: typeof typed.stack === "string" ? redactSecrets(typed.stack) : undefined,
  };
}

export function createRedactedPinoOptions(destination?: pino.DestinationStream): {
  options: pino.LoggerOptions;
  destination?: pino.DestinationStream;
} {
  const options: pino.LoggerOptions = {
    level: process.env.LOG_LEVEL ?? "info",
    redact: {
      paths: [
        "req.headers.authorization",
        "req.headers.cookie",
        "req.headers['x-goog-api-key']",
        "res.headers['set-cookie']",
        "*.apiKey",
        "*.api_key",
        "*.secret",
        "*.ciphertext",
        "*.plaintext",
        "*.rawKey",
        "*.masterKey",
      ],
      censor: "[REDACTED_SECRET]",
    },
    serializers: {
      err: serializeRedactedError,
      error: serializeRedactedError,
      req(req: { id?: unknown; method?: unknown; url?: unknown }) {
        return {
          id: req?.id,
          method: req?.method,
          url: typeof req?.url === "string" ? redactSecrets(req.url.split("?")[0] ?? req.url) : req?.url,
        };
      },
      res(res: { statusCode?: unknown }) {
        return {
          statusCode: res?.statusCode,
        };
      },
    },
    formatters: {
      log(obj) {
        return redactSecretsInObject(obj);
      },
    },
    hooks: {
      logMethod(inputArgs, method) {
        const sanitized = inputArgs.map((arg) =>
          typeof arg === "string"
            ? redactSecrets(arg)
            : arg && typeof arg === "object"
              ? redactSecretsInObject(arg)
              : arg,
        );
        return method.apply(this, sanitized as Parameters<typeof method>);
      },
    },
    ...(!isProduction && !isTestEnv && !destination
      ? {
          transport: {
            target: "pino-pretty",
            options: { colorize: true },
          },
        }
      : {}),
  };
  return { options, destination };
}

const baseConfig = createRedactedPinoOptions();
export const logger = pino(baseConfig.options);
