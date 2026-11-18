import fs from "node:fs";
import path from "node:path";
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
app.use(
  cors({
    origin: true,
    credentials: true,
    exposedHeaders: ["X-Cosmic-Session"],
  }),
);
const jsonParser = express.json({ limit: "2mb" });
const urlencodedParser = express.urlencoded({ extended: true, limit: "2mb" });
const isWorkbenchProxyPath = (reqPath: string): boolean =>
  /^\/api\/pix-studio\/[^/]+\/workbench(\/|$)/.test(reqPath);

app.use(cookieParser());
app.use((req, res, next) => {
  if (isWorkbenchProxyPath(req.path)) {
    next();
    return;
  }
  jsonParser(req, res, next);
});
app.use((req, res, next) => {
  if (isWorkbenchProxyPath(req.path)) {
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
    req.path.startsWith("/auth/")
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

const publicDir = path.resolve(process.cwd(), "artifacts/cosmic-agent/dist/public");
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

app.use((error: unknown, req: Request, res: Response, next: NextFunction) => {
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
  next(error);
});

export default app;
