import { logger } from "../../lib/logger";
import { recoverInterruptedDeepWorkOnStartup } from "./deepwork-recovery";
import { startDeepWorkWorker, stopDeepWorkWorker } from "./deepwork-worker";

let shuttingDown = false;

async function main(): Promise<void> {
  const recovery = await recoverInterruptedDeepWorkOnStartup();
  logger.info({ recovery }, "DeepWork standalone worker startup recovery completed");

  const pollIntervalMs = Number(process.env.DEEPWORK_POLL_INTERVAL_MS ?? 2_000);
  const maxConcurrency = Number(process.env.DEEPWORK_MAX_CONCURRENCY ?? 3);
  const shutdownDrainTimeoutMs = Number(
    process.env.DEEPWORK_SHUTDOWN_DRAIN_MS ?? 5_000,
  );

  const worker = await startDeepWorkWorker({
    pollIntervalMs: Number.isFinite(pollIntervalMs) ? pollIntervalMs : 2_000,
    maxConcurrency: Number.isFinite(maxConcurrency) ? maxConcurrency : 3,
    shutdownDrainTimeoutMs: Number.isFinite(shutdownDrainTimeoutMs)
      ? shutdownDrainTimeoutMs
      : 5_000,
  });
  logger.info({ workerId: worker.workerId }, "DeepWork standalone worker running");

  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal, workerId: worker.workerId }, "Draining DeepWork standalone worker");
    const forceTimer = setTimeout(() => {
      logger.warn({ workerId: worker.workerId }, "DeepWork standalone worker shutdown timeout reached; forcing exit");
      process.exit(1);
    }, Math.max(1_000, shutdownDrainTimeoutMs + 1_500));
    forceTimer.unref?.();

    try {
      await stopDeepWorkWorker();
      clearTimeout(forceTimer);
      process.exit(0);
    } catch (err) {
      logger.error({ err }, "Error during DeepWork standalone worker shutdown");
      clearTimeout(forceTimer);
      process.exit(1);
    }
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

void main().catch((err) => {
  logger.error({ err }, "DeepWork standalone worker failed to start");
  process.exit(1);
});
