import fs from "node:fs";
import path from "node:path";
import { redactSecrets } from "./lib/redact-secrets";
import express, {
  type Express,
  type NextFunction,
  type Request,
  type Response,
} from "express";
import cors from "cors";
import pinoHttp from "pino-http";
import router from "./routes";
import { logger } from "./lib/logger";
import cookieParser from "cookie-parser";
import { authMiddleware } from "./middlewares/auth-middleware";
import {
  enforceUserRateLimit,
  UserRateLimitError,
} from "./ruflo/phase13-governance";
import { beginRequest, recordRequest } from "./lib/runtime-metrics";
import { rufloToolAuditLog } from "./ruflo/ruflo-audit";
import { persistRufloToolAudit } from "./ruflo/ruflo-durable-audit";

const app: Express = express();
app.set("trust proxy", true);
app.disable("x-powered-by");

app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  next();
});

// Keep durable evidence attached to the canonical audit log. Sink failures are
// isolated by RufloToolAuditLog and never change authorization decisions.
rufloToolAuditLog.setDurableSink(persistRufloToolAudit);

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: req.url?.split("?")[0],
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);
app.use((req, res, next) => {
  const started = performance.now();
  beginRequest();
  res.once("finish", () =>
    recordRequest(res.statusCode, performance.now() - started),
  );
  next();
});
function isAllowedCorsOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    if (host === "localhost" || host === "127.0.0.1" || host === "::1") return true;
    const appUrl = process.env.APP_URL?.trim();
    if (appUrl) {
      try {
        if (new URL(appUrl).origin === parsed.origin) return true;
      } catch {
        // ignore invalid APP_URL
      }
    }
    if (
      host.endsWith(".run.app") ||
      host.endsWith(".replit.dev") ||
      host.endsWith(".replit.app") ||
      host.endsWith(".googleusercontent.com") ||
      host.endsWith(".aistudio.google.com") ||
      host.endsWith(".web.app")
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || isAllowedCorsOrigin(origin)) {
        callback(null, true);
        return;
      }
      callback(null, false);
    },
    credentials: true,
    exposedHeaders: ["X-Cosmic-Session"],
  }),
);
const jsonParser = express.json({ limit: "2mb" });
const urlencodedParser = express.urlencoded({ extended: true, limit: "2mb" });
const isWorkbenchProxyPath = (reqPath: string): boolean =>
  /^\/api\/pix-studio\/[^/]+\/workbench(\/|$)/.test(reqPath);
const RESERVED_EREN_PREVIEW_ROUTES = new Set([
  "token",
  "info",
  "files",
  "file",
  "events",
  "dev-server",
  "diagnostics",
]);
const isErenPreviewProxyPath = (reqPath: string): boolean => {
  const match = /^\/api\/eren\/preview\/([^/]+)(\/|$)/.exec(reqPath);
  if (!match) return false;
  return !RESERVED_EREN_PREVIEW_ROUTES.has(match[1] ?? "");
};
const isRawProxyPath = (reqPath: string): boolean =>
  isWorkbenchProxyPath(reqPath) || isErenPreviewProxyPath(reqPath);
const isMobileAutonomyUploadPath = (reqPath: string): boolean =>
  /^\/api\/mobile-autonomy\/tasks\/[^/]+\/(?:handoff\/resume|artifacts)$/.test(
    reqPath,
  );
const isSpeechCloneUploadPath = (reqPath: string): boolean =>
  reqPath === "/api/eren/speech/profiles/clone";

app.use(cookieParser());
app.use((req, res, next) => {
  if (
    isRawProxyPath(req.path) ||
    isMobileAutonomyUploadPath(req.path) ||
    isSpeechCloneUploadPath(req.path)
  ) {
    next();
    return;
  }
  jsonParser(req, res, next);
});
app.use((req, res, next) => {
  if (isRawProxyPath(req.path)) {
    next();
    return;
  }
  urlencodedParser(req, res, next);
});
app.use("/api", authMiddleware);
app.use("/api", (req, res, next) => {
  if (
    !req.authUser ||
    req.path.startsWith("/health") ||
    req.path.startsWith("/auth/") ||
    isErenPreviewProxyPath(req.path)
  ) {
    next();
    return;
  }
  try {
    enforceUserRateLimit(req.authUser.id, "api");
    next();
  } catch (error) {
    if (error instanceof UserRateLimitError) {
      res
        .status(429)
        .setHeader("Retry-After", error.retryAfterSeconds)
        .json({ error: error.message, code: "rate_limited" });
      return;
    }
    next(error);
  }
});

app.use("/api", router);

let devFrontendMiddleware: express.RequestHandler | null = null;
export function setDevFrontendMiddleware(mw: express.RequestHandler): void {
  devFrontendMiddleware = mw;
}

const publicDirCandidates = [
  path.resolve(process.cwd(), "artifacts/cosmic-agent/dist/public"),
  path.resolve(process.cwd(), "../cosmic-agent/dist/public"),
  path.resolve(import.meta.dirname, "../../cosmic-agent/dist/public"),
];
const publicDir =
  publicDirCandidates.find((candidate) => fs.existsSync(candidate)) ??
  publicDirCandidates[0];
if (process.env.NODE_ENV === "production" && fs.existsSync(publicDir)) {
  app.use(express.static(publicDir));
  app.get("/{*path}", (req, res, next) => {
    if (req.path.startsWith("/api")) {
      next();
      return;
    }
    res.sendFile(path.join(publicDir, "index.html"));
  });
} else {
  app.use((req, res, next) => {
    if (devFrontendMiddleware && !req.path.startsWith("/api")) {
      devFrontendMiddleware(req, res, next);
      return;
    }
    next();
  });
}

app.use((error: unknown, req: Request, res: Response, _next: NextFunction) => {
  const typedError = error as { status?: number; type?: string };
  if (
    typedError.type === "entity.too.large" &&
    req.path.startsWith("/api/workspace/")
  ) {
    res
      .status(413)
      .json({ error: "File too large.", code: "payload_too_large" });
    return;
  }
  if (typedError.type === "entity.too.large") {
    res
      .status(413)
      .json({ error: "Request body is too large.", code: "payload_too_large" });
    return;
  }
  if (typedError.type === "entity.parse.failed" || error instanceof SyntaxError) {
    res
      .status(400)
      .json({ error: "Invalid JSON request body.", code: "invalid_json" });
    return;
  }
  req.log?.error({ err: error }, redactSecrets(error instanceof Error ? error.message : "Unhandled server error"));
  if (!res.headersSent) {
    const status = typeof typedError.status === "number" && typedError.status >= 400 && typedError.status < 500
      ? typedError.status
      : 500;
    const rawMsg =
      status >= 500
        ? "Internal server error."
        : error instanceof Error && error.message
          ? redactSecrets(error.message)
          : "Request could not be processed.";
    res
      .status(status)
      .json({
        error: rawMsg,
        code: status >= 500 ? "internal_error" : "bad_request",
      });
  }
});

export default app;
