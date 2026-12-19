import { createHash, randomBytes } from "node:crypto";
import type express from "express";
import { z } from "zod";
import { config } from "./config.js";
import { pool } from "./db.js";
import { logger } from "./logger.js";
import { notify } from "./notify.js";
import { redact, redactValue } from "./redact.js";
import { enqueueSnapshot } from "./queue.js";
import { withinDepth } from "./schemas.js";
import { normalizeEndpoint } from "./snapshots.js";

// Live traffic from the SDK (sdk/node). Each service batches what happened every few seconds:
//   events    → per-minute stats per endpoint (requests aren't stored one by one)
//   failures  → grouped into issues by fingerprint; a new or reopened issue alerts once, with the
//               error, stack and the log lines the app printed during that request
//   snapshots → masked response bodies (values blanked, shape kept) → the existing drift pipeline

// ---------------------------------------------------------------------------
// API keys for services (x-api-key). Stored as SHA-256; the key is shown once.
// ---------------------------------------------------------------------------
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const keyCache = new Map<string, { id: number | null; until: number }>();

export function generateApiKey(): string {
  return `drift_${randomBytes(24).toString("base64url")}`;
}

async function resolveKey(key: string): Promise<number | null | undefined> {
  if (!key) return undefined;
  if (config.ingestApiKey && key === config.ingestApiKey) return null; // env key, no row
  const hash = sha256(key);
  const cached = keyCache.get(hash);
  if (cached && cached.until > Date.now()) return cached.id ?? undefined;
  const result = await pool!.query("SELECT id FROM api_keys WHERE key_hash = $1 AND revoked_at IS NULL", [hash]);
  const id = result.rows[0] ? Number(result.rows[0].id) : null;
  keyCache.set(hash, { id, until: Date.now() + 60_000 });
  if (id) void pool!.query("UPDATE api_keys SET last_used_at = NOW() WHERE id = $1", [id]).catch(() => {});
  return id ?? undefined;
}

export function forgetKeyCache(): void {
  keyCache.clear();
}

// requireKey=false keeps the old behaviour of /api/snapshots: open when no keys exist at all.
export function ingestAuth(requireKey: boolean) {
  return async (req: express.Request, res: express.Response, next: express.NextFunction) => {
    try {
      if (!pool) return res.status(503).json({ error: "DATABASE_URL is not configured." });
      const key = req.get("x-api-key") ?? "";
      const resolved = await resolveKey(key);
      if (resolved !== undefined) return next();
      if (!requireKey && !config.ingestApiKey) {
        const anyKeys = await pool.query("SELECT 1 FROM api_keys WHERE revoked_at IS NULL LIMIT 1");
        if (!anyKeys.rows.length) return next();
      }
      res.status(401).json({ error: "Missing or invalid x-api-key header. Create a key under Integrations." });
    } catch (error) {
      next(error);
    }
  };
}

// ---------------------------------------------------------------------------
// Batch schema
// ---------------------------------------------------------------------------
const logLine = z.object({
  level: z.string().max(20),
  message: z.string().max(4000),
  ts: z.string().max(40).optional()
});

const eventSchema = z.object({
  // inbound = your API, outbound = an API your service calls, client = seen in the user's browser
  direction: z.enum(["inbound", "outbound", "client"]).default("inbound"),
  method: z.string().min(1).max(10),
  endpoint: z.string().min(1).max(2000),
  target: z.string().max(300).optional(), // outbound: host of the called API
  status: z.number().int().min(0).max(599), // 0 = no response (network error, timeout)
  latencyMs: z.number().int().min(0).max(3_600_000),
  timestamp: z.string().max(40).optional(),
  requestId: z.string().max(200).optional(),
  error: z
    .object({
      type: z.string().max(200).optional(),
      message: z.string().max(4000),
      stack: z.string().max(16_000).optional()
    })
    .optional(),
  logs: z.array(logLine).max(200).optional(),
  context: z.record(z.string(), z.unknown()).optional()
});

const snapshotItem = z.object({
  method: z.string().min(1).max(10),
  endpoint: z.string().min(1).max(2000),
  status: z.number().int().min(100).max(599),
  body: z.custom<unknown>((v) => v !== undefined && withinDepth(v, 64), "body must be JSON, at most 64 levels deep")
});

export const ingestBatchSchema = z.object({
  service: z.string().trim().min(1).max(200),
  environment: z.string().trim().min(1).max(100),
  baselineEnvironment: z.string().trim().min(1).max(100).optional(),
  sdk: z.string().max(100).optional(),
  dropped: z.number().int().min(0).optional(),
  events: z.array(eventSchema).max(config.ingestMaxEvents).default([]),
  snapshots: z.array(snapshotItem).max(100).default([])
});

type Batch = z.infer<typeof ingestBatchSchema>;
type Event = z.infer<typeof eventSchema>;

// ---------------------------------------------------------------------------
// Processing
// ---------------------------------------------------------------------------
const isFailure = (e: Event) => e.status >= 500 || e.status === 0 || Boolean(e.error);

function endpointKey(e: Event): string {
  const path = normalizeEndpoint(e.endpoint);
  if (e.direction === "outbound" && e.target) return `${e.target.toLowerCase()}${path}`;
  return path;
}

// Numbers, ids and quoted values vary per request; strip them so identical errors group together.
export function normalizeMessage(message: string): string {
  return message
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<id>")
    .replace(/\b[0-9a-f]{12,}\b/gi, "<id>")
    .replace(/\d+/g, "<n>")
    .replace(/(["'`]).{1,80}?\1/g, "<str>")
    .trim()
    .slice(0, 300);
}

function failureMessage(e: Event): string {
  if (e.error?.message) return e.error.message;
  if (e.status === 0) return "No response (network error or timeout)";
  return `HTTP ${e.status}`;
}

export function fingerprint(batch: Pick<Batch, "service" | "environment">, e: Event, endpoint: string): string {
  return sha256(
    [batch.service, batch.environment, e.direction, e.method.toUpperCase(), endpoint, e.status, e.error?.type ?? "", normalizeMessage(failureMessage(e))].join("|")
  );
}

function minute(ts: string | undefined): Date {
  const parsed = ts ? new Date(ts) : new Date();
  const now = Date.now();
  // Clamp bad client clocks to the last hour / now.
  const time = Number.isNaN(parsed.getTime()) ? now : Math.min(Math.max(parsed.getTime(), now - 3_600_000), now);
  return new Date(Math.floor(time / 60_000) * 60_000);
}

async function writeStats(batch: Batch): Promise<void> {
  type Agg = { direction: string; method: string; endpoint: string; bucket: Date; total: number; failures: number; client: number; sum: number; max: number };
  const groups = new Map<string, Agg>();
  for (const e of batch.events) {
    const endpoint = endpointKey(e);
    const bucket = minute(e.timestamp);
    const method = e.method.toUpperCase();
    const key = [e.direction, method, endpoint, bucket.toISOString()].join("|");
    const agg = groups.get(key) ?? { direction: e.direction, method, endpoint, bucket, total: 0, failures: 0, client: 0, sum: 0, max: 0 };
    agg.total++;
    if (isFailure(e)) agg.failures++;
    else if (e.status >= 400) agg.client++;
    agg.sum += e.latencyMs;
    agg.max = Math.max(agg.max, e.latencyMs);
    groups.set(key, agg);
  }
  if (!groups.size) return;

  // One multi-row upsert per batch.
  const rows = [...groups.values()];
  const values: unknown[] = [];
  const tuples = rows.map((r, i) => {
    const o = i * 11;
    values.push(batch.service, batch.environment, r.direction, r.method, r.endpoint, r.bucket, r.total, r.failures, r.client, r.sum, r.max);
    return `($${o + 1}, $${o + 2}, $${o + 3}, $${o + 4}, $${o + 5}, $${o + 6}, $${o + 7}, $${o + 8}, $${o + 9}, $${o + 10}, $${o + 11})`;
  });
  await pool!.query(
    `INSERT INTO endpoint_stats (service, environment, direction, method, endpoint, bucket, total, failures, client_errors, latency_sum, latency_max)
     VALUES ${tuples.join(", ")}
     ON CONFLICT (service, environment, direction, method, endpoint, bucket) DO UPDATE SET
       total = endpoint_stats.total + EXCLUDED.total,
       failures = endpoint_stats.failures + EXCLUDED.failures,
       client_errors = endpoint_stats.client_errors + EXCLUDED.client_errors,
       latency_sum = endpoint_stats.latency_sum + EXCLUDED.latency_sum,
       latency_max = GREATEST(endpoint_stats.latency_max, EXCLUDED.latency_max)`,
    values
  );
}

const SAMPLES_PER_ISSUE_PER_BATCH = 3;

async function writeIssues(batch: Batch): Promise<number> {
  const groups = new Map<string, { endpoint: string; events: Event[] }>();
  for (const e of batch.events) {
    if (!isFailure(e)) continue;
    const endpoint = endpointKey(e);
    const fp = fingerprint(batch, e, endpoint);
    const group = groups.get(fp) ?? { endpoint, events: [] };
    group.events.push(e);
    groups.set(fp, group);
  }

  for (const [fp, group] of groups) {
    const latest = group.events[group.events.length - 1];
    const result = await pool!.query(
      `WITH prev AS (SELECT state FROM issues WHERE fingerprint = $1)
       INSERT INTO issues (fingerprint, service, environment, direction, method, endpoint, status_code, error_type, message,
                           occurrences, last_request_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (fingerprint) DO UPDATE SET
         occurrences = issues.occurrences + EXCLUDED.occurrences,
         last_seen_at = NOW(),
         message = EXCLUDED.message,
         last_request_id = COALESCE(EXCLUDED.last_request_id, issues.last_request_id),
         state = 'open',
         resolved_at = NULL
       RETURNING id, (xmax = 0) AS inserted, (SELECT state FROM prev) AS prev_state`,
      [
        fp,
        batch.service,
        batch.environment,
        latest.direction,
        latest.method.toUpperCase(),
        group.endpoint,
        latest.status || null,
        latest.error?.type ?? null,
        failureMessage(latest).slice(0, 2000),
        group.events.length,
        latest.requestId ?? null
      ]
    );
    const row = result.rows[0];
    const issueId = Number(row.id);

    for (const e of group.events.slice(-SAMPLES_PER_ISSUE_PER_BATCH)) {
      await pool!.query(
        `INSERT INTO issue_events (issue_id, occurred_at, request_id, status_code, latency_ms, message, stack, logs, context)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          issueId,
          e.timestamp && !Number.isNaN(Date.parse(e.timestamp)) ? e.timestamp : new Date().toISOString(),
          e.requestId ?? null,
          e.status || null,
          e.latencyMs,
          failureMessage(e).slice(0, 4000),
          e.error?.stack ?? null,
          JSON.stringify(e.logs ?? []),
          JSON.stringify({ ...(e.context ?? {}), target: e.target })
        ]
      );
    }

    if (row.inserted || row.prev_state === "resolved") {
      await alertIssue(issueId, batch, latest, group.endpoint, group.events.length, !row.inserted).catch((error) =>
        logger.error({ err: error, issueId }, "issue alert failed")
      );
    }
  }
  return groups.size;
}

async function alertIssue(issueId: number, batch: Batch, e: Event, endpoint: string, count: number, reopened: boolean) {
  const where =
    e.direction === "outbound"
      ? `call to ${endpoint}`
      : e.direction === "client"
        ? `${e.method.toUpperCase()} ${endpoint} (in users' browsers)`
        : `${e.method.toUpperCase()} ${endpoint}`;
  const lastLogs = (e.logs ?? [])
    .filter((l) => l.level === "error" || l.level === "warn")
    .slice(-3)
    .map((l) => `  ${l.message.split("\n")[0].slice(0, 200)}`);
  await notify({
    kind: "failure",
    severity: "high",
    title: `${reopened ? "Failing again" : "New failure"}: ${where} in ${batch.environment}`,
    message: [
      `${batch.service} · ${e.status ? `HTTP ${e.status}` : "no response"}${e.error?.type ? ` · ${e.error.type}` : ""}`,
      failureMessage(e).split("\n")[0].slice(0, 300),
      ...(lastLogs.length ? ["Logs:", ...lastLogs] : []),
      `${count} occurrence(s) so far${e.requestId ? ` · request ${e.requestId}` : ""}`
    ].join("\n"),
    service: batch.service,
    method: e.method.toUpperCase(),
    endpoint,
    environment: batch.environment,
    monitorId: null,
    investigationId: null,
    issueId
  });
}

// Second masking layer (the SDK masks first): nothing unmasked is stored or alerted on.
function sanitize(batch: Batch): Batch {
  for (const e of batch.events) {
    if (e.error) e.error = { ...e.error, message: redact(e.error.message), stack: redact(e.error.stack) };
    if (e.logs) e.logs = e.logs.map((l) => ({ ...l, message: redact(l.message) }));
    if (e.context) e.context = redactValue(e.context) as Record<string, unknown>;
  }
  return batch;
}

export async function processBatch(rawBatch: Batch): Promise<{ events: number; issues: number; snapshots: number }> {
  const batch = sanitize(rawBatch);
  await writeStats(batch);
  const issues = await writeIssues(batch);
  let snapshots = 0;
  for (const s of batch.snapshots) {
    const accepted = await enqueueSnapshot({
      service: batch.service,
      environment: batch.environment,
      method: s.method,
      endpoint: s.endpoint,
      status: s.status,
      body: s.body,
      baselineEnvironment: batch.baselineEnvironment
    });
    if (accepted) snapshots++;
  }
  if (batch.dropped) logger.warn({ service: batch.service, dropped: batch.dropped }, "SDK dropped events (buffer full)");
  return { events: batch.events.length, issues, snapshots };
}

// ---------------------------------------------------------------------------
// Auto-resolve: an open issue whose error stopped AND whose endpoint has since served
// successful requests is resolved, with a "recovered" alert. No traffic = stays open.
// ---------------------------------------------------------------------------
export async function sweepIssues(): Promise<number> {
  if (!pool) return 0;
  const result = await pool.query(
    `UPDATE issues i SET state = 'resolved', resolved_at = NOW()
     WHERE i.state = 'open'
       AND i.last_seen_at < NOW() - make_interval(mins => $1::int)
       AND EXISTS (
         SELECT 1 FROM endpoint_stats s
         WHERE s.service = i.service AND s.environment = i.environment AND s.direction = i.direction
           AND s.method = i.method AND s.endpoint = i.endpoint
           AND s.bucket > date_trunc('minute', i.last_seen_at) AND s.total > s.failures)
     RETURNING i.id, i.service, i.environment, i.direction, i.method, i.endpoint, i.occurrences`,
    [config.issueResolveAfterMinutes]
  );
  for (const row of result.rows) {
    const where = row.direction === "outbound" ? `call to ${row.endpoint}` : `${row.method} ${row.endpoint}`;
    await notify({
      kind: "recovered",
      severity: "low",
      title: `Recovered: ${where} in ${row.environment}`,
      message: `No failures for ${config.issueResolveAfterMinutes} minutes and requests are succeeding again (${row.occurrences} failures in total).`,
      service: row.service,
      method: row.method,
      endpoint: row.endpoint,
      environment: row.environment,
      monitorId: null,
      investigationId: null,
      issueId: Number(row.id)
    }).catch((error) => logger.error({ err: error }, "recovery alert failed"));
  }
  return result.rowCount ?? 0;
}

export async function telemetryRetention(): Promise<{ stats: number; issueEvents: number }> {
  if (!pool) return { stats: 0, issueEvents: 0 };
  const stats = await pool.query("DELETE FROM endpoint_stats WHERE bucket < NOW() - make_interval(days => $1::int)", [config.statsRetentionDays]);
  // Keep the newest 50 captured occurrences per issue, and nothing older than the retention window.
  const events = await pool.query(
    `DELETE FROM issue_events e
     WHERE e.occurred_at < NOW() - make_interval(days => $1::int)
        OR e.id IN (SELECT id FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY issue_id ORDER BY id DESC) AS rn FROM issue_events) t WHERE t.rn > 50)`,
    [config.issueEventRetentionDays]
  );
  return { stats: stats.rowCount ?? 0, issueEvents: events.rowCount ?? 0 };
}

// ---------------------------------------------------------------------------
// Queries for the dashboard
// ---------------------------------------------------------------------------
export async function listTraffic(minutes: number) {
  const result = await pool!.query(
    `SELECT s.service, s.environment, s.direction, s.method, s.endpoint,
            SUM(s.total)::int AS total, SUM(s.failures)::int AS failures, SUM(s.client_errors)::int AS "clientErrors",
            ROUND(SUM(s.latency_sum)::numeric / NULLIF(SUM(s.total), 0))::int AS "avgLatencyMs",
            MAX(s.latency_max)::int AS "maxLatencyMs",
            MAX(s.bucket) AS "lastSeenAt",
            (SELECT COUNT(*)::int FROM issues i WHERE i.state = 'open' AND i.service = s.service AND i.environment = s.environment
               AND i.direction = s.direction AND i.method = s.method AND i.endpoint = s.endpoint) AS "openIssues"
     FROM endpoint_stats s
     WHERE s.bucket > NOW() - make_interval(mins => $1::int)
     GROUP BY s.service, s.environment, s.direction, s.method, s.endpoint
     ORDER BY SUM(s.failures) DESC, SUM(s.total) DESC
     LIMIT 500`,
    [minutes]
  );
  return result.rows;
}

export async function listServices() {
  const result = await pool!.query(
    `SELECT service, environment, SUM(total)::int AS total, SUM(failures)::int AS failures, MAX(bucket) AS "lastSeenAt"
     FROM endpoint_stats WHERE bucket > NOW() - INTERVAL '24 hours'
     GROUP BY service, environment ORDER BY service, environment`
  );
  return result.rows;
}

function toIssue(row: Record<string, unknown>) {
  return {
    id: Number(row.id),
    service: row.service,
    environment: row.environment,
    direction: row.direction,
    method: row.method,
    endpoint: row.endpoint,
    statusCode: row.status_code ?? null,
    errorType: row.error_type ?? null,
    message: row.message,
    state: row.state,
    occurrences: Number(row.occurrences),
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    resolvedAt: row.resolved_at ?? null,
    lastRequestId: row.last_request_id ?? null
  };
}

export async function listIssues(state: "open" | "resolved" | "all", limit: number) {
  const result = await pool!.query(
    `SELECT * FROM issues WHERE ($1 = 'all' OR state = $1) ORDER BY (state = 'open') DESC, last_seen_at DESC LIMIT $2`,
    [state, limit]
  );
  return result.rows.map(toIssue);
}

export async function getIssue(id: number) {
  const result = await pool!.query("SELECT * FROM issues WHERE id = $1", [id]);
  if (!result.rows[0]) return null;
  const issue = toIssue(result.rows[0]);
  const [events, series] = await Promise.all([
    pool!.query(
      `SELECT id, occurred_at AS "occurredAt", request_id AS "requestId", status_code AS "statusCode", latency_ms AS "latencyMs",
              message, stack, logs, context
       FROM issue_events WHERE issue_id = $1 ORDER BY id DESC LIMIT 30`,
      [id]
    ),
    pool!.query(
      `SELECT to_char(m.bucket, 'YYYY-MM-DD"T"HH24:MI:00"Z"') AS bucket,
              COALESCE(SUM(s.total), 0)::int AS total, COALESCE(SUM(s.failures), 0)::int AS failures
       FROM generate_series(date_trunc('minute', NOW()) - INTERVAL '59 minutes', date_trunc('minute', NOW()), INTERVAL '1 minute') AS m(bucket)
       LEFT JOIN endpoint_stats s ON s.bucket = m.bucket AND s.service = $1 AND s.environment = $2
         AND s.direction = $3 AND s.method = $4 AND s.endpoint = $5
       GROUP BY m.bucket ORDER BY m.bucket`,
      [issue.service, issue.environment, issue.direction, issue.method, issue.endpoint]
    )
  ]);
  return {
    ...issue,
    events: events.rows.map((e) => ({ ...e, id: Number(e.id) })),
    series: series.rows
  };
}

export async function setIssueState(id: number, state: "open" | "resolved") {
  const result = await pool!.query(
    `UPDATE issues SET state = $2, resolved_at = CASE WHEN $2 = 'resolved' THEN NOW() ELSE NULL END WHERE id = $1 RETURNING *`,
    [id, state]
  );
  return result.rows[0] ? toIssue(result.rows[0]) : null;
}
