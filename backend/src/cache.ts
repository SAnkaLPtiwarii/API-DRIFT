import { Redis } from "ioredis";
import { config } from "./config.js";
import { logger } from "./logger.js";

// BullMQ needs maxRetriesPerRequest: null; every queue/worker gets its own connection.
export function createRedisConnection(): Redis {
  return new Redis(config.redisUrl, { maxRetriesPerRequest: null });
}

export interface Cache {
  readonly kind: "redis" | "memory";
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  incrBy(key: string, amount: number, ttlSeconds: number): Promise<number>;
  close(): Promise<void>;
}

// Per-process LRU-ish cache: Map keeps insertion order, so the first key is the oldest.
export class MemoryCache implements Cache {
  readonly kind = "memory" as const;
  private entries = new Map<string, { value: string; expiresAt: number }>();

  constructor(private maxEntries = 5000) {}

  async get(key: string): Promise<string | null> {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return null;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    this.entries.delete(key);
    this.entries.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
    while (this.entries.size > this.maxEntries) {
      this.entries.delete(this.entries.keys().next().value!);
    }
  }

  async incrBy(key: string, amount: number, ttlSeconds: number): Promise<number> {
    const current = Number((await this.get(key)) ?? 0) + amount;
    const existing = this.entries.get(key);
    await this.set(key, String(current), existing ? (existing.expiresAt - Date.now()) / 1000 : ttlSeconds);
    return current;
  }

  async close(): Promise<void> {
    this.entries.clear();
  }
}

// Fails fast (no offline queue): when Redis is down, reads are misses and writes are dropped,
// so caching never takes the API down with it.
class RedisCache implements Cache {
  readonly kind = "redis" as const;
  private client: Redis;
  private fallback = new MemoryCache(1000);

  constructor(url: string, prefix: string) {
    this.client = new Redis(url, { keyPrefix: `${prefix}:cache:`, maxRetriesPerRequest: 1, enableOfflineQueue: false });
    this.client.on("error", (error) => logger.warn({ err: error.message }, "redis cache error"));
  }

  // Waits (briefly) only for the initial connection; while Redis is down or reconnecting,
  // operations fail immediately instead of stalling requests.
  private async ready(): Promise<boolean> {
    const status = this.client.status;
    if (status === "ready") return true;
    if (status !== "connecting" && status !== "connect" && status !== "wait") return false;
    return new Promise((resolve) => {
      const timer = setTimeout(() => done(false), 1000);
      const done = (value: boolean) => {
        clearTimeout(timer);
        this.client.off("ready", onReady);
        resolve(value);
      };
      const onReady = () => done(true);
      this.client.once("ready", onReady);
    });
  }

  async get(key: string): Promise<string | null> {
    if (!(await this.ready())) return null;
    try {
      return await this.client.get(key);
    } catch {
      return null;
    }
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    if (!(await this.ready())) return;
    try {
      await this.client.set(key, value, "EX", Math.max(1, Math.round(ttlSeconds)));
    } catch {
      // Cache writes are best-effort.
    }
  }

  async incrBy(key: string, amount: number, ttlSeconds: number): Promise<number> {
    if (!(await this.ready())) return this.fallback.incrBy(key, amount, ttlSeconds);
    try {
      // SET NX EX creates the key with its TTL only once (works on every Redis version,
      // unlike EXPIRE ... NX which needs Redis 7).
      const results = (await this.client
        .multi()
        .set(key, "0", "EX", Math.max(1, Math.round(ttlSeconds)), "NX")
        .incrby(key, amount)
        .exec()) as Array<[Error | null, unknown]>;
      const [error, value] = results[1];
      if (error) throw error;
      return Number(value);
    } catch {
      return this.fallback.incrBy(key, amount, ttlSeconds);
    }
  }

  async close(): Promise<void> {
    await this.client.quit().catch(() => this.client.disconnect());
  }
}

export const cache: Cache = config.redisUrl ? new RedisCache(config.redisUrl, config.redisPrefix) : new MemoryCache();
