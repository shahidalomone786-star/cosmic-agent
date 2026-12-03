import { recoverInterruptedErenSessionsOnStartup } from "./eren/eren-service";
import {
  createLiveStreamWebSocketUpgradeHandler,
  defaultCloudBrowserManager,
} from "./eren/browser";
import { handleAndroidDeviceWebSocketUpgrade } from "./eren/android";
import {
  recoverInterruptedMobileAutonomyTasks,
  startMobileAutonomyWorker,
  stopMobileAutonomyWorker,
} from "./mobile-autonomy";
import {
  getDeepWorkWorkerHealthSnapshot,
  recoverInterruptedDeepWorkOnStartup,
  startDeepWorkWorker,
  stopDeepWorkWorker,
} from "./eren/deepwork";
import { handleErenPreviewWebSocketUpgrade } from "./eren/eren-preview";
import { stopAllRunningProcesses } from "./eren/eren-terminal";
import { closeAllProjectDatabases } from "./eren/eren-db";
import { disposeAllLanguageServices } from "./eren/eren-code-intel";
import { getKeyVaultStatus, verifyKeyVaultTables } from "./keys";
import { existsSync } from "node:fs";
import path from "node:path";
import type net from "node:net";
import app, { setDevFrontendMiddleware } from "./app";
import { logger } from "./lib/logger";
import { registerDeepWorkWorkerHealthReader } from "./lib/runtime-metrics";
import {
  proxyWebSocketUpgradeToCodeServer,
  stopAllCodeServerInstances,
} from "./pix-studio/code-server-runtime-manager";
import { verifyIdeSessionHandoffAsync } from "./pix-studio/pix-studio-service";

const rawPort = process.env["PORT"] ?? "3000";

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

// Fail loudly on startup when persistent Postgres is configured and key vault migrations have not been applied.
try {
  await verifyKeyVaultTables();
} catch (err) {
  logger.fatal(
    { err },
    "Startup aborted: required API Key Vault database tables are missing or unreachable. Run `npm run db:migrate` and retry.",
  );
  process.exit(1);
}

const startupVaultStatus = getKeyVaultStatus();
if (startupVaultStatus.devKey) {
  logger.warn(
    { storage: startupVaultStatus.storage },
    "API Key Vault is using an auto-generated DEV master key (not for production). Set KEY_VAULT_MASTER_KEY for production deployments.",
  );
} else if (!startupVaultStatus.enabled) {
  logger.warn(
    { storage: startupVaultStatus.storage, reason: startupVaultStatus.reason },
    "API Key Vault is disabled (fail-closed).",
  );
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  if (!cookieHeader) return {};
  const result: Record<string, string> = {};
  for (const pair of cookieHeader.split(";")) {
    const idx = pair.indexOf("=");
    if (idx > 0) {
      const k = pair.slice(0, idx).trim();
      const v = pair.slice(idx + 1).trim();
      try {
        result[k] = decodeURIComponent(v);
      } catch {
        result[k] = v;
      }
    }
  }
  return result;
}

let devViteServer: { close: () => Promise<void> } | null = null;

if (process.env.NODE_ENV !== "production") {
  const viteModuleName = "vite";
  const vitePkg = (await import(viteModuleName)) as {
    createServer: (opts: Record<string, unknown>) => Promise<{
      middlewares: Parameters<typeof setDevFrontendMiddleware>[0];
      close: () => Promise<void>;
    }>;
  };
  const viteConfigCandidates = [
    path.resolve(process.cwd(), "artifacts/cosmic-agent/vite.config.ts"),
    path.resolve(process.cwd(), "../cosmic-agent/vite.config.ts"),
    path.resolve(import.meta.dirname, "../../cosmic-agent/vite.config.ts"),
  ];
  const viteConfigFile =
    viteConfigCandidates.find((candidate) => existsSync(candidate)) ??
    viteConfigCandidates[0];
  const vite = await vitePkg.createServer({
    configFile: viteConfigFile,
    server: {
      middlewareMode: true,
      hmr: false,
      ws: false,
      watch: null,
    },
    appType: "spa",
  });
  devViteServer = vite;
  setDevFrontendMiddleware(vite.middlewares);
}

const server = app.listen(port, "0.0.0.0", (err) => {
  if (err) {
    logger.error({ err }, "Error listening on port");
    process.exit(1);
  }

  logger.info({ port }, "Server listening");
  void recoverInterruptedErenSessionsOnStartup();
  void recoverInterruptedMobileAutonomyTasks().then(() => {
    if (process.env.NODE_ENV !== "test") {
      startMobileAutonomyWorker();
    }
  });
  registerDeepWorkWorkerHealthReader(() => ({ ...getDeepWorkWorkerHealthSnapshot() }));
  void recoverInterruptedDeepWorkOnStartup().then(() => {
    if (process.env.NODE_ENV !== "test") {
      void startDeepWorkWorker();
    }
  });
});

const handleCloudBrowserLiveWebSocketUpgrade =
  createLiveStreamWebSocketUpgradeHandler(defaultCloudBrowserManager.liveStream);

server.on("upgrade", (req, socket, head) => {
  if (handleAndroidDeviceWebSocketUpgrade(req, socket as net.Socket, head)) {
    return;
  }
  if (handleCloudBrowserLiveWebSocketUpgrade(req, socket as net.Socket, head)) {
    return;
  }
  if (handleErenPreviewWebSocketUpgrade(req, socket as net.Socket, head)) {
    return;
  }
  const url = req.url ?? "";
  const match = /^\/api\/pix-studio\/([^/]+)\/workbench(\/.*|\?.*|$)/.exec(url);
  if (!match) {
    return;
  }

  let projectId: string;
  try {
    projectId = decodeURIComponent(match[1] ?? "default");
  } catch {
    socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
    socket.destroy();
    return;
  }
  const subpathWithQuery = match[2] || "/";

  // Origin validation: reject mismatched Origin, and reject missing Origin when cookie/browser headers are present
  const origin = req.headers.origin;
  const host = req.headers.host;
  const isBrowserOrCookieUpgrade =
    Boolean(req.headers.cookie) ||
    Boolean(req.headers["sec-fetch-mode"]) ||
    String(req.headers["user-agent"] ?? "").includes("Mozilla/");

  if (!origin && isBrowserOrCookieUpgrade) {
    socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
    socket.destroy();
    return;
  }

  if (origin && host) {
    try {
      const originHost = new URL(origin).host;
      if (
        originHost !== host &&
        !originHost.startsWith("127.0.0.1:") &&
        !originHost.startsWith("localhost:")
      ) {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
    } catch {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
  }

  const cookies = parseCookies(req.headers.cookie);
  let handoffQuery = "";
  try {
    handoffQuery = new URL(url, "http://127.0.0.1").searchParams.get("handoff") || "";
  } catch {
    socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
    socket.destroy();
    return;
  }
  const token = cookies["pix_studio_handoff"] || handoffQuery;

  if (!token) {
    socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
    socket.destroy();
    return;
  }

  const parts = token.split(".");
  if (parts.length !== 2) {
    socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
    socket.destroy();
    return;
  }
  let candidateUserId = "";
  try {
    const decoded = JSON.parse(
      Buffer.from(parts[0]!, "base64url").toString("utf8"),
    ) as { userId?: string };
    candidateUserId = decoded.userId ?? "";
  } catch {
    socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
    socket.destroy();
    return;
  }

  void (async () => {
    const verified = await verifyIdeSessionHandoffAsync(token, candidateUserId, projectId);
    if (!verified.valid || !verified.payload) {
      const statusLine =
        verified.reason === "session_revoked" || verified.reason === "token_expired"
          ? "HTTP/1.1 401 Unauthorized\r\n\r\n"
          : "HTTP/1.1 403 Forbidden\r\n\r\n";
      socket.write(statusLine);
      socket.destroy();
      return;
    }

    await proxyWebSocketUpgradeToCodeServer(
      req,
      socket as net.Socket,
      head,
      verified.payload.userId,
      projectId,
      subpathWithQuery,
    );
  })();
});

let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  const forceExitTimer = setTimeout(() => {
    process.exit(0);
  }, 3500);
  forceExitTimer.unref();

  await devViteServer?.close().catch(() => undefined);
  await stopMobileAutonomyWorker().catch(() => undefined);
  await stopDeepWorkWorker().catch(() => undefined);
  await defaultCloudBrowserManager.shutdownGracefully().catch(() => undefined);
  stopAllRunningProcesses();
  closeAllProjectDatabases();
  disposeAllLanguageServices();
  await stopAllCodeServerInstances().catch(() => undefined);
  server.close(() => {
    clearTimeout(forceExitTimer);
    process.exit(0);
  });
  server.closeAllConnections?.();
};

process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
