import { EventEmitter } from "node:events";
import type { Redis } from "ioredis";
import { createRedisConnection } from "./cache.js";
import { config } from "./config.js";
import { logger } from "./logger.js";

// Real-time events for the dashboard (toasts, live counters).
// With Redis: published on a pub/sub channel, so a notification created by a worker process
// reaches browsers connected to any API replica. Without Redis: an in-process emitter.

export type LiveEvent =
  | { type: "notification"; notification: NotificationPayload }
  | { type: "monitor_run"; monitorId: number; status: string; at: string };

export type NotificationPayload = {
  id: number;
  kind: "drift" | "failure" | "recovered";
  severity: string;
  title: string;
  message: string;
  service: string | null;
  method: string | null;
  endpoint: string | null;
  environment: string | null;
  monitorId: number | null;
  investigationId: number | null;
  issueId?: number | null;
  createdAt: string;
};

const CHANNEL = `${config.redisPrefix}:events`;
const local = new EventEmitter();
local.setMaxListeners(0);

let publisher: Redis | null = null;
let subscriber: Redis | null = null;

export async function publishEvent(event: LiveEvent): Promise<void> {
  if (!config.redisUrl) {
    local.emit("event", event);
    return;
  }
  try {
    publisher ??= createRedisConnection();
    await publisher.publish(CHANNEL, JSON.stringify(event));
  } catch (error) {
    logger.warn({ err: error }, "publishing live event failed");
  }
}

// Called once per API process that serves /api/events.
function ensureSubscribed(): void {
  if (!config.redisUrl || subscriber) return;
  subscriber = createRedisConnection();
  subscriber.subscribe(CHANNEL).catch((error) => logger.error({ err: error }, "event subscription failed"));
  subscriber.on("message", (_channel, message) => {
    try {
      local.emit("event", JSON.parse(message));
    } catch {
      // Ignore malformed messages.
    }
  });
}

export function onEvent(listener: (event: LiveEvent) => void): () => void {
  ensureSubscribed();
  local.on("event", listener);
  return () => local.off("event", listener);
}

export async function closeEvents(): Promise<void> {
  await Promise.all([publisher?.quit().catch(() => {}), subscriber?.quit().catch(() => {})]);
}
