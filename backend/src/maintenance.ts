import { Queue, Worker } from "bullmq";
import { createRedisConnection } from "./cache.js";
import { config } from "./config.js";
import { pool } from "./db.js";
import { logger } from "./logger.js";
import { purgeExpiredSessions } from "./auth.js";
import { sweepIssues, telemetryRetention } from "./telemetry.js";

// Daily retention so tables don't grow forever. With Redis, a BullMQ job scheduler makes sure
// exactly one worker runs it per day even with many processes; otherwise a local timer does.

const QUEUE_NAME = "maintenance";
const DAY_MS = 24 * 3600 * 1000;

export async function runRetention(): Promise<Record<string, number>> {
  if (!pool) return { snapshots: 0, askLog: 0 };
  const snapshots = await pool.query(
    "DELETE FROM api_snapshots WHERE last_seen_at < NOW() - make_interval(days => $1::int)",
    [config.snapshotRetentionDays]
  );
  const askLog = await pool.query(
    "DELETE FROM ask_log WHERE created_at < NOW() - make_interval(days => $1::int)",
    [config.askLogRetentionDays]
  );
  const monitorRuns = await pool.query(
    "DELETE FROM monitor_runs WHERE created_at < NOW() - make_interval(days => $1::int)",
    [config.monitorRunRetentionDays]
  );
  const sessions = await purgeExpiredSessions();
  const telemetry = await telemetryRetention();
  const result = {
    snapshots: snapshots.rowCount ?? 0,
    askLog: askLog.rowCount ?? 0,
    monitorRuns: monitorRuns.rowCount ?? 0,
    sessions,
    ...telemetry
  };
  logger.info(result, "retention completed");
  return result;
}

let queue: Queue | null = null;
let worker: Worker | null = null;
let timer: NodeJS.Timeout | null = null;
let sweepTimer: NodeJS.Timeout | null = null;
const MINUTE_MS = 60 * 1000;

export async function scheduleRetention(): Promise<void> {
  if (config.redisUrl) {
    const prefix = `${config.redisPrefix}:bull`;
    queue = new Queue(QUEUE_NAME, { connection: createRedisConnection(), prefix });
    await queue.upsertJobScheduler("retention-daily", { every: DAY_MS }, { name: "retention" });
    // Every minute: resolve issues that stopped failing (exactly one worker runs it).
    await queue.upsertJobScheduler("issues-sweep", { every: MINUTE_MS }, { name: "sweep" });
    worker = new Worker(QUEUE_NAME, (job) => (job.name === "sweep" ? sweepIssues() : runRetention()), {
      connection: createRedisConnection(),
      prefix,
      concurrency: 1
    });
    worker.on("failed", (_job, error) => logger.error({ err: error }, "retention job failed"));
  } else {
    timer = setInterval(() => runRetention().catch((error) => logger.error({ err: error }, "retention failed")), DAY_MS);
    timer.unref();
    sweepTimer = setInterval(() => sweepIssues().catch((error) => logger.error({ err: error }, "issue sweep failed")), MINUTE_MS);
    sweepTimer.unref();
  }
}

export async function closeMaintenance(): Promise<void> {
  if (timer) clearInterval(timer);
  if (sweepTimer) clearInterval(sweepTimer);
  await worker?.close();
  await queue?.close();
}
