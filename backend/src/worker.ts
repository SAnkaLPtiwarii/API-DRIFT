// Standalone snapshot worker: `npm run worker` (dev) or `node dist/worker.js` (prod).
// Run as many as you need; BullMQ spreads jobs across them. Requires REDIS_URL.
import { cache } from "./cache.js";
import { config } from "./config.js";
import { ensureSchema, pool } from "./db.js";
import { installSignalHandlers, onShutdown } from "./lifecycle.js";
import { logger } from "./logger.js";
import { closeMaintenance, scheduleRetention } from "./maintenance.js";
import { flushObservability } from "./observe.js";
import { closeQueue, startSnapshotWorker } from "./queue.js";
import { closeEvents } from "./events.js";
import { closeMonitors, startMonitorWorker } from "./monitors.js";
import { closeAlerts, startAlertWorker } from "./notify.js";

async function main() {
  if (!config.redisUrl) {
    logger.error("REDIS_URL is required for a standalone worker (without it, the API processes snapshots in-process).");
    process.exit(1);
  }
  installSignalHandlers();
  await ensureSchema();
  startSnapshotWorker();
  startMonitorWorker();
  startAlertWorker();
  await scheduleRetention();

  onShutdown("queue", closeQueue);
  onShutdown("monitors", closeMonitors);
  onShutdown("alerts", closeAlerts);
  onShutdown("events", closeEvents);
  onShutdown("maintenance", closeMaintenance);
  onShutdown("langfuse", flushObservability);
  onShutdown("cache", () => cache.close());
  onShutdown("database", async () => {
    await pool?.end();
  });
}

main().catch((error) => {
  logger.error({ err: error }, "worker failed to start");
  process.exit(1);
});
