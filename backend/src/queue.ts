import { Queue, Worker } from "bullmq";
import { createRedisConnection } from "./cache.js";
import { config } from "./config.js";
import { logger } from "./logger.js";
import { snapshotOutcomes } from "./metrics.js";
import { processSnapshot, type SnapshotInput } from "./snapshots.js";

// Snapshot queue. With REDIS_URL: BullMQ (durable, retries, many workers across processes/machines).
// Without: an in-process bounded queue (fine for local dev; jobs are lost on restart).

const QUEUE_NAME = "snapshots";
export const queueMode: "redis" | "memory" = config.redisUrl ? "redis" : "memory";
const prefix = `${config.redisPrefix}:bull`;

let queue: Queue<SnapshotInput> | null = null;
let worker: Worker<SnapshotInput> | null = null;

function getQueue(): Queue<SnapshotInput> {
  queue ??= new Queue<SnapshotInput>(QUEUE_NAME, {
    connection: createRedisConnection(),
    prefix,
    defaultJobOptions: {
      attempts: 3,
      backoff: { type: "exponential", delay: 2000 },
      removeOnComplete: { count: 1000 },
      removeOnFail: { count: 5000 }
    }
  });
  return queue;
}

async function handle(input: SnapshotInput) {
  const outcome = await processSnapshot(input);
  snapshotOutcomes.inc({ outcome: outcome.status });
  return outcome;
}

// ---- memory mode ----
const pending: SnapshotInput[] = [];
let active = 0;

function drain(): void {
  while (active < config.snapshotConcurrency && pending.length > 0) {
    const input = pending.shift()!;
    active++;
    handle(input)
      .catch((error) => {
        snapshotOutcomes.inc({ outcome: "error" });
        logger.error({ err: error, endpoint: input.endpoint, method: input.method }, "snapshot processing failed");
      })
      .finally(() => {
        active--;
        drain();
      });
  }
}

// Backlog size is read from Redis at most once per second to keep enqueue cheap under load.
let backlogCache = { value: 0, at: 0 };
async function redisBacklog(): Promise<number> {
  if (Date.now() - backlogCache.at > 1000) {
    const counts = await getQueue().getJobCounts("waiting", "delayed", "prioritized");
    backlogCache = { value: (counts.waiting ?? 0) + (counts.delayed ?? 0) + (counts.prioritized ?? 0), at: Date.now() };
  }
  return backlogCache.value;
}

export async function enqueueSnapshot(input: SnapshotInput): Promise<boolean> {
  if (queueMode === "redis") {
    if ((await redisBacklog()) >= config.snapshotMaxPending) return false;
    await getQueue().add("snapshot", input);
    backlogCache.value++;
    return true;
  }
  if (pending.length >= config.snapshotMaxPending) return false;
  pending.push(input);
  drain();
  return true;
}

export function startSnapshotWorker(): void {
  if (queueMode !== "redis" || worker) return;
  worker = new Worker<SnapshotInput>(QUEUE_NAME, (job) => handle(job.data), {
    connection: createRedisConnection(),
    prefix,
    concurrency: config.snapshotConcurrency
  });
  worker.on("failed", (job, error) => {
    snapshotOutcomes.inc({ outcome: "error" });
    logger.error({ err: error, jobId: job?.id, attempts: job?.attemptsMade }, "snapshot job failed");
  });
  worker.on("error", (error) => logger.error({ err: error }, "snapshot worker error"));
  logger.info({ concurrency: config.snapshotConcurrency }, "snapshot worker started");
}

export async function queueStats() {
  if (queueMode === "redis") {
    try {
      const counts = await getQueue().getJobCounts("waiting", "active", "delayed", "failed", "completed");
      return { mode: queueMode, workerInProcess: Boolean(worker), ...counts };
    } catch {
      return { mode: queueMode, workerInProcess: Boolean(worker), error: "redis unavailable" };
    }
  }
  return { mode: queueMode, workerInProcess: true, active, waiting: pending.length };
}

// Stops taking new jobs and waits for in-flight ones (BullMQ re-queues anything left on crash).
export async function closeQueue(): Promise<void> {
  await worker?.close();
  await queue?.close();
  while (active > 0) await new Promise((resolve) => setTimeout(resolve, 100));
}
