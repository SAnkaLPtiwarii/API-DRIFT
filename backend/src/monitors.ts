import { Queue, Worker } from "bullmq";
import { z } from "zod";
import { createRedisConnection } from "./cache.js";
import { config } from "./config.js";
import { pool } from "./db.js";
import { publishEvent } from "./events.js";
import { logger } from "./logger.js";
import { monitorChecks, monitorLatency } from "./metrics.js";
import { notify } from "./notify.js";
import { safeRequest, validateMonitorUrl } from "./safeHttp.js";
import { withinDepth } from "./schemas.js";
import { decryptJson, encryptJson } from "./secrets.js";
import { processSnapshot, type SnapshotOutcome } from "./snapshots.js";

// A monitor = one API call (method + path) checked on a schedule in every environment.
// Each check: call every environment → status/latency → JSON body into the existing snapshot
// pipeline (shape diff vs baseline env and vs previous release, LLM diagnosis, dedupe) →
// failure/recovery alerts on state changes.

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------
const headerMap = z.record(z.string().min(1).max(200), z.string().max(4000)).refine((h) => Object.keys(h).length <= 30, {
  message: "At most 30 headers."
});

const environmentSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(50)
    .regex(/^[\w.-]+$/, "Environment names may only contain letters, numbers, dot, dash and underscore."),
  baseUrl: z
    .string()
    .trim()
    .max(500)
    .refine((value) => {
      try {
        validateMonitorUrl(value);
        return true;
      } catch {
        return false;
      }
    }, "Base URL must be an http(s) URL without credentials and not a metadata or blocked address.")
});

export const monitorSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    service: z.string().trim().min(1).max(200),
    method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]).default("GET"),
    path: z
      .string()
      .trim()
      .min(1)
      .max(2000)
      .refine((p) => p.startsWith("/"), "Path must start with /"),
    environments: z.array(environmentSchema).min(1).max(10),
    baselineEnvironment: z.string().trim().min(1).max(50),
    // { "*": shared headers, "<env>": overrides }. Omitted on update = keep the stored headers.
    headers: z.record(z.string(), headerMap).optional(),
    requestBody: z
      .custom<unknown>((value) => value === undefined || withinDepth(value, 32), "Request body too deeply nested")
      .optional()
      .nullable(),
    intervalSeconds: z.number().int().min(config.monitorMinIntervalSeconds).max(86_400).default(300),
    timeoutMs: z.number().int().min(1000).max(60_000).default(10_000),
    slowMs: z.number().int().min(50).max(60_000).optional().nullable(),
    enabled: z.boolean().default(true)
  })
  .superRefine((value, ctx) => {
    const names = value.environments.map((e) => e.name);
    if (new Set(names).size !== names.length) {
      ctx.addIssue({ code: "custom", path: ["environments"], message: "Environment names must be unique." });
    }
    if (!names.includes(value.baselineEnvironment)) {
      ctx.addIssue({ code: "custom", path: ["baselineEnvironment"], message: "Baseline must be one of the environments." });
    }
  });

export type MonitorInput = z.infer<typeof monitorSchema>;
type Environment = { name: string; baseUrl: string };
type Headers = Record<string, Record<string, string>>;

export type Monitor = {
  id: number;
  name: string;
  service: string;
  method: string;
  path: string;
  environments: Environment[];
  baselineEnvironment: string;
  headerNames: Record<string, string[]>; // values are never sent back to the browser
  requestBody: unknown;
  intervalSeconds: number;
  timeoutMs: number;
  slowMs: number | null;
  enabled: boolean;
  lastRunAt: string | null;
  lastStatus: string | null;
  createdAt: string;
  updatedAt: string;
};

function readHeaders(encrypted: string | null): Headers {
  if (!encrypted) return {};
  try {
    return decryptJson<Headers>(encrypted);
  } catch (error) {
    logger.error({ err: error }, "could not decrypt monitor headers (was SECRETS_KEY changed?)");
    return {};
  }
}

function toMonitor(row: Record<string, unknown>): Monitor {
  const headers = readHeaders(row.headers_encrypted as string | null);
  return {
    id: Number(row.id),
    name: row.name as string,
    service: row.service as string,
    method: row.method as string,
    path: row.path as string,
    environments: row.environments as Environment[],
    baselineEnvironment: row.baseline_environment as string,
    headerNames: Object.fromEntries(Object.entries(headers).map(([env, h]) => [env, Object.keys(h)])),
    requestBody: row.request_body ?? null,
    intervalSeconds: row.interval_seconds as number,
    timeoutMs: row.timeout_ms as number,
    slowMs: (row.slow_ms as number) ?? null,
    enabled: row.enabled as boolean,
    lastRunAt: (row.last_run_at as string) ?? null,
    lastStatus: (row.last_status as string) ?? null,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string
  };
}

function cleanHeaders(headers: Headers | undefined): Headers | undefined {
  if (!headers) return undefined;
  const cleaned: Headers = {};
  for (const [env, map] of Object.entries(headers)) {
    const entries = Object.entries(map)
      .map(([k, v]) => [k.trim(), v.trim()] as const)
      .filter(([k]) => k && /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(k));
    if (entries.length) cleaned[env] = Object.fromEntries(entries);
  }
  return cleaned;
}

// ---------------------------------------------------------------------------
// CRUD
// ---------------------------------------------------------------------------
export async function createMonitor(input: MonitorInput, userId: number): Promise<Monitor> {
  const headers = cleanHeaders(input.headers);
  const result = await pool!.query(
    `INSERT INTO monitors (name, service, method, path, environments, baseline_environment, headers_encrypted,
       request_body, interval_seconds, timeout_ms, slow_ms, enabled, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING *`,
    [
      input.name,
      input.service,
      input.method,
      input.path,
      JSON.stringify(input.environments),
      input.baselineEnvironment,
      headers && Object.keys(headers).length ? encryptJson(headers) : null,
      input.requestBody === undefined || input.requestBody === null ? null : JSON.stringify(input.requestBody),
      input.intervalSeconds,
      input.timeoutMs,
      input.slowMs ?? null,
      input.enabled,
      userId
    ]
  );
  const monitor = toMonitor(result.rows[0]);
  await scheduleMonitor(monitor);
  return monitor;
}

export async function updateMonitor(id: number, input: MonitorInput): Promise<Monitor | null> {
  const headers = cleanHeaders(input.headers);
  const result = await pool!.query(
    `UPDATE monitors SET name = $2, service = $3, method = $4, path = $5, environments = $6, baseline_environment = $7,
       headers_encrypted = CASE WHEN $8::boolean THEN $9 ELSE headers_encrypted END,
       request_body = $10, interval_seconds = $11, timeout_ms = $12, slow_ms = $13, enabled = $14, updated_at = NOW()
     WHERE id = $1 RETURNING *`,
    [
      id,
      input.name,
      input.service,
      input.method,
      input.path,
      JSON.stringify(input.environments),
      input.baselineEnvironment,
      headers !== undefined,
      headers && Object.keys(headers).length ? encryptJson(headers) : null,
      input.requestBody === undefined || input.requestBody === null ? null : JSON.stringify(input.requestBody),
      input.intervalSeconds,
      input.timeoutMs,
      input.slowMs ?? null,
      input.enabled
    ]
  );
  if (!result.rows[0]) return null;
  const monitor = toMonitor(result.rows[0]);
  await scheduleMonitor(monitor);
  return monitor;
}

export async function setMonitorEnabled(id: number, enabled: boolean): Promise<Monitor | null> {
  const result = await pool!.query("UPDATE monitors SET enabled = $2, updated_at = NOW() WHERE id = $1 RETURNING *", [id, enabled]);
  if (!result.rows[0]) return null;
  const monitor = toMonitor(result.rows[0]);
  await scheduleMonitor(monitor);
  return monitor;
}

export async function deleteMonitor(id: number): Promise<boolean> {
  const result = await pool!.query("DELETE FROM monitors WHERE id = $1", [id]);
  await unscheduleMonitor(id);
  return Boolean(result.rowCount);
}

async function latestRunsFor(ids: number[]) {
  if (!ids.length) return [];
  const result = await pool!.query(
    `SELECT DISTINCT ON (monitor_id, environment)
            monitor_id AS "monitorId", environment, ok, status_code AS "statusCode", latency_ms AS "latencyMs",
            error, outcome, investigation_id AS "investigationId", created_at AS "checkedAt"
     FROM monitor_runs WHERE monitor_id = ANY($1::bigint[])
     ORDER BY monitor_id, environment, id DESC`,
    [ids]
  );
  return result.rows.map((row) => ({
    ...row,
    monitorId: Number(row.monitorId),
    investigationId: row.investigationId ? Number(row.investigationId) : null
  }));
}

export async function listMonitors() {
  const result = await pool!.query("SELECT * FROM monitors ORDER BY name, id");
  const monitors = result.rows.map(toMonitor);
  const latest = await latestRunsFor(monitors.map((m) => m.id));
  return monitors.map((monitor) => ({
    ...monitor,
    latest: latest.filter((run) => run.monitorId === monitor.id)
  }));
}

export async function getMonitorDetail(id: number) {
  const result = await pool!.query("SELECT * FROM monitors WHERE id = $1", [id]);
  if (!result.rows[0]) return null;
  const monitor = toMonitor(result.rows[0]);
  const [latest, runs, stats, notifications] = await Promise.all([
    latestRunsFor([id]),
    pool!.query(
      `SELECT id, environment, ok, status_code AS "statusCode", latency_ms AS "latencyMs", error, outcome,
              investigation_id AS "investigationId", created_at AS "checkedAt"
       FROM monitor_runs WHERE monitor_id = $1 ORDER BY id DESC LIMIT 100`,
      [id]
    ),
    pool!.query(
      `SELECT environment, COUNT(*)::int AS checks, COUNT(*) FILTER (WHERE ok)::int AS "okChecks",
              ROUND(AVG(latency_ms))::int AS "avgLatencyMs",
              ROUND(percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms))::int AS "p95LatencyMs"
       FROM monitor_runs WHERE monitor_id = $1 AND created_at > NOW() - INTERVAL '24 hours'
       GROUP BY environment`,
      [id]
    ),
    pool!.query(
      `SELECT id, kind, severity, title, environment, investigation_id AS "investigationId", created_at AS "createdAt"
       FROM notifications WHERE monitor_id = $1 ORDER BY id DESC LIMIT 20`,
      [id]
    )
  ]);
  return {
    ...monitor,
    latest,
    runs: runs.rows.map((r) => ({ ...r, id: Number(r.id), investigationId: r.investigationId ? Number(r.investigationId) : null })),
    stats24h: stats.rows,
    notifications: notifications.rows.map((n) => ({
      ...n,
      id: Number(n.id),
      investigationId: n.investigationId ? Number(n.investigationId) : null
    }))
  };
}

// ---------------------------------------------------------------------------
// Running a check
// ---------------------------------------------------------------------------
export type EnvironmentResult = {
  environment: string;
  url: string;
  ok: boolean;
  statusCode: number | null;
  latencyMs: number | null;
  slow: boolean;
  error: string | null;
  outcome: SnapshotOutcome["status"] | "skipped" | "error";
  investigationId: number | null;
};

export function joinUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}

function parseJson(body: Buffer, contentType: string | undefined): unknown | undefined {
  const text = body.toString("utf8").trim();
  if (!text) return undefined;
  if (contentType && !/json|javascript|text\/plain/i.test(contentType) && !/^[[{]/.test(text)) return undefined;
  try {
    const value = JSON.parse(text);
    return withinDepth(value, 64) ? value : undefined;
  } catch {
    return undefined;
  }
}

async function previousOk(monitorId: number, environment: string): Promise<boolean | null> {
  const result = await pool!.query(
    "SELECT ok FROM monitor_runs WHERE monitor_id = $1 AND environment = $2 ORDER BY id DESC LIMIT 1",
    [monitorId, environment]
  );
  return result.rows.length ? Boolean(result.rows[0].ok) : null;
}

async function checkEnvironment(monitor: Monitor, env: Environment, headers: Headers): Promise<EnvironmentResult> {
  const url = joinUrl(env.baseUrl, monitor.path);
  const result: EnvironmentResult = {
    environment: env.name,
    url,
    ok: false,
    statusCode: null,
    latencyMs: null,
    slow: false,
    error: null,
    outcome: "skipped",
    investigationId: null
  };

  let body: unknown;
  try {
    const response = await safeRequest({
      url,
      method: monitor.method,
      headers: { ...headers["*"], ...headers[env.name] },
      body: monitor.requestBody === null || monitor.requestBody === undefined ? undefined : JSON.stringify(monitor.requestBody),
      timeoutMs: monitor.timeoutMs
    });
    result.statusCode = response.status;
    result.latencyMs = response.latencyMs;
    result.ok = response.status >= 200 && response.status < 400;
    result.slow = Boolean(monitor.slowMs && response.latencyMs > monitor.slowMs);
    if (!result.ok) result.error = `HTTP ${response.status}`;
    body = parseJson(response.body, response.headers["content-type"]);
    monitorLatency.observe({ service: monitor.service, environment: env.name }, response.latencyMs / 1000);
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
  }

  if (body !== undefined && result.statusCode !== null) {
    try {
      const outcome = await processSnapshot({
        service: monitor.service,
        environment: env.name,
        method: monitor.method,
        endpoint: monitor.path,
        status: result.statusCode,
        body,
        baselineEnvironment: monitor.baselineEnvironment,
        monitorId: monitor.id
      });
      result.outcome = outcome.status;
      if ("investigationId" in outcome) result.investigationId = outcome.investigationId;
    } catch (error) {
      result.outcome = "error";
      logger.error({ err: error, monitorId: monitor.id, environment: env.name }, "snapshot processing failed for monitor");
    }
  } else if (result.ok && result.statusCode !== 204 && monitor.method !== "HEAD") {
    result.error = "Response was not JSON; only status and latency are checked.";
  }

  monitorChecks.inc({ outcome: !result.ok ? "failing" : result.outcome });
  return result;
}

async function recordRun(monitor: Monitor, r: EnvironmentResult): Promise<void> {
  const wasOk = await previousOk(monitor.id, r.environment);
  await pool!.query(
    `INSERT INTO monitor_runs (monitor_id, environment, ok, status_code, latency_ms, error, outcome, investigation_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [monitor.id, r.environment, r.ok, r.statusCode, r.latencyMs, r.error?.slice(0, 1000) ?? null, r.outcome, r.investigationId]
  );

  // Alert on state changes only: ok → failing, failing → ok. A first-ever failing check alerts too.
  const label = `${monitor.method} ${monitor.path}`;
  if (!r.ok && wasOk !== false) {
    await notify({
      kind: "failure",
      severity: "high",
      title: `${monitor.name} is failing in ${r.environment}`,
      message: `${label} → ${r.error ?? "request failed"}${r.latencyMs !== null ? ` (${r.latencyMs} ms)` : ""}\n${r.url}`,
      service: monitor.service,
      method: monitor.method,
      endpoint: monitor.path,
      environment: r.environment,
      monitorId: monitor.id,
      investigationId: null
    });
  } else if (r.ok && wasOk === false) {
    await notify({
      kind: "recovered",
      severity: "low",
      title: `${monitor.name} recovered in ${r.environment}`,
      message: `${label} is responding again (HTTP ${r.statusCode}, ${r.latencyMs} ms).`,
      service: monitor.service,
      method: monitor.method,
      endpoint: monitor.path,
      environment: r.environment,
      monitorId: monitor.id,
      investigationId: null
    });
  }
}

function overallStatus(results: EnvironmentResult[]): string {
  if (results.some((r) => !r.ok)) return "failing";
  if (results.some((r) => r.outcome === "investigated" || r.outcome === "known_drift")) return "drift";
  if (results.some((r) => r.outcome === "error")) return "error";
  return "ok";
}

export async function runMonitor(id: number): Promise<{ status: string; results: EnvironmentResult[] } | null> {
  if (!pool) return null;
  // Overlap guard: skip if another worker is mid-run (stale after 10 minutes, e.g. a crashed worker).
  const claimed = await pool.query(
    `UPDATE monitors SET running_since = NOW()
     WHERE id = $1 AND enabled AND (running_since IS NULL OR running_since < NOW() - INTERVAL '10 minutes')
     RETURNING *`,
    [id]
  );
  if (!claimed.rows[0]) return null;
  const row = claimed.rows[0];
  const monitor = toMonitor(row);
  const headers = readHeaders(row.headers_encrypted);

  try {
    // Baseline first, so the other environments compare against this run's baseline shape.
    const baseline = monitor.environments.find((e) => e.name === monitor.baselineEnvironment);
    const others = monitor.environments.filter((e) => e.name !== monitor.baselineEnvironment);
    const results: EnvironmentResult[] = [];
    if (baseline) results.push(await checkEnvironment(monitor, baseline, headers));
    results.push(...(await Promise.all(others.map((env) => checkEnvironment(monitor, env, headers)))));

    for (const result of results) {
      await recordRun(monitor, result).catch((error) =>
        logger.error({ err: error, monitorId: id, environment: result.environment }, "recording monitor run failed")
      );
    }

    const status = overallStatus(results);
    await pool.query("UPDATE monitors SET last_run_at = NOW(), last_status = $2 WHERE id = $1", [id, status]);
    await publishEvent({ type: "monitor_run", monitorId: id, status, at: new Date().toISOString() });
    logger.info({ monitorId: id, status, environments: results.length }, "monitor checked");
    return { status, results };
  } finally {
    await pool.query("UPDATE monitors SET running_since = NULL WHERE id = $1", [id]).catch(() => {});
  }
}

// One-off request from the "Test request" button in the monitor form. Admin only.
export async function testRequest(args: {
  method: string;
  url: string;
  headers?: Record<string, string>;
  requestBody?: unknown;
  timeoutMs?: number;
}) {
  try {
    const response = await safeRequest({
      url: args.url,
      method: args.method,
      headers: args.headers,
      body: args.requestBody === undefined || args.requestBody === null ? undefined : JSON.stringify(args.requestBody),
      timeoutMs: args.timeoutMs ?? 10_000
    });
    const json = parseJson(response.body, response.headers["content-type"]);
    return {
      ok: response.status >= 200 && response.status < 400,
      statusCode: response.status,
      latencyMs: response.latencyMs,
      contentType: response.headers["content-type"] ?? null,
      isJson: json !== undefined,
      preview: response.body.toString("utf8").slice(0, 3000)
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

// ---------------------------------------------------------------------------
// Scheduling
// Redis: one BullMQ job scheduler per monitor; any number of workers share the checks and
// each tick runs exactly once. No Redis: in-process timers (single-process dev mode).
// ---------------------------------------------------------------------------
const QUEUE_NAME = "monitors";
const prefix = `${config.redisPrefix}:bull`;
const schedulerId = (id: number) => `monitor-${id}`;

let queue: Queue<{ monitorId: number }> | null = null;
let worker: Worker<{ monitorId: number }> | null = null;
const timers = new Map<number, NodeJS.Timeout>();

function getQueue(): Queue<{ monitorId: number }> {
  queue ??= new Queue(QUEUE_NAME, {
    connection: createRedisConnection(),
    prefix,
    defaultJobOptions: { removeOnComplete: { count: 500 }, removeOnFail: { count: 1000 }, attempts: 1 }
  });
  return queue;
}

async function scheduleMonitor(monitor: Pick<Monitor, "id" | "enabled" | "intervalSeconds">): Promise<void> {
  if (!monitor.enabled) return unscheduleMonitor(monitor.id);
  if (config.redisUrl) {
    await getQueue().upsertJobScheduler(
      schedulerId(monitor.id),
      { every: monitor.intervalSeconds * 1000 },
      { name: "check", data: { monitorId: monitor.id } }
    );
  } else {
    clearInterval(timers.get(monitor.id));
    timers.set(
      monitor.id,
      setInterval(() => {
        runMonitor(monitor.id).catch((error) => logger.error({ err: error, monitorId: monitor.id }, "monitor run failed"));
      }, monitor.intervalSeconds * 1000)
    );
  }
}

async function unscheduleMonitor(id: number): Promise<void> {
  if (config.redisUrl) {
    await getQueue().removeJobScheduler(schedulerId(id));
  } else {
    clearInterval(timers.get(id));
    timers.delete(id);
  }
}

// Runs a check now (UI "Run now", and right after a monitor is created).
export async function triggerMonitor(id: number): Promise<void> {
  if (config.redisUrl) {
    await getQueue().add("check", { monitorId: id });
  } else {
    void runMonitor(id).catch((error) => logger.error({ err: error, monitorId: id }, "monitor run failed"));
  }
}

// On startup: make the schedulers match the monitors table (covers restarts and Redis flushes).
export async function syncMonitorSchedules(): Promise<void> {
  if (!pool) return;
  const result = await pool.query("SELECT id, enabled, interval_seconds FROM monitors");
  const wanted = new Set<string>();
  for (const row of result.rows) {
    const monitor = { id: Number(row.id), enabled: row.enabled, intervalSeconds: row.interval_seconds };
    if (monitor.enabled) wanted.add(schedulerId(monitor.id));
    await scheduleMonitor(monitor);
  }
  if (config.redisUrl) {
    for (const scheduler of await getQueue().getJobSchedulers(0, -1)) {
      if (scheduler.key && !wanted.has(scheduler.key)) await getQueue().removeJobScheduler(scheduler.key);
    }
  }
  // Clears overlap guards left by a crash.
  await pool.query("UPDATE monitors SET running_since = NULL WHERE running_since < NOW() - INTERVAL '10 minutes'");
  logger.info({ monitors: result.rows.length, enabled: wanted.size }, "monitor schedules synced");
}

export function startMonitorWorker(): void {
  if (!config.redisUrl || worker) return;
  worker = new Worker<{ monitorId: number }>(QUEUE_NAME, (job) => runMonitor(job.data.monitorId), {
    connection: createRedisConnection(),
    prefix,
    concurrency: config.monitorConcurrency
  });
  worker.on("failed", (job, error) => logger.error({ err: error, monitorId: job?.data.monitorId }, "monitor job failed"));
  worker.on("error", (error) => logger.error({ err: error }, "monitor worker error"));
  logger.info({ concurrency: config.monitorConcurrency }, "monitor worker started");
}

export async function closeMonitors(): Promise<void> {
  for (const timer of timers.values()) clearInterval(timer);
  timers.clear();
  await worker?.close();
  await queue?.close();
}
