import { createHash } from "node:crypto";
import type { Response } from "express";
import { config } from "./config.js";
import { z } from "zod";
import { requireAdmin } from "./auth.js";
import { pool } from "./db.js";
import { onEvent } from "./events.js";
import { asyncRouter, parseId } from "./http.js";
import { logger } from "./logger.js";
import {
  createMonitor,
  deleteMonitor,
  getMonitorDetail,
  listMonitors,
  monitorSchema,
  setMonitorEnabled,
  testRequest,
  triggerMonitor,
  updateMonitor
} from "./monitors.js";
import { listNotifications, markNotificationsRead, sendTestAlert } from "./notify.js";
import { validateMonitorUrl } from "./safeHttp.js";
import { encrypt, maskTarget } from "./secrets.js";
import {
  forgetKeyCache,
  generateApiKey,
  getIssue,
  ingestAuth,
  ingestBatchSchema,
  listIssues,
  listServices,
  listTraffic,
  processBatch,
  setIssueState
} from "./telemetry.js";

function badRequest(error: z.ZodError) {
  const issue = error.issues[0];
  return { error: issue ? `${issue.path.join(".") || "input"}: ${issue.message}` : "Invalid input.", details: error.flatten() };
}

// ---------------------------------------------------------------------------
// /api/monitors
// ---------------------------------------------------------------------------
export const monitorsRouter = asyncRouter();

monitorsRouter.get("/", async (_req, res) => {
  res.json({ monitors: await listMonitors() });
});

monitorsRouter.get("/:id", async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid monitor id." });
  const monitor = await getMonitorDetail(id);
  if (!monitor) return res.status(404).json({ error: "Monitor not found." });
  res.json(monitor);
});

monitorsRouter.post("/", requireAdmin, async (req, res) => {
  const parsed = monitorSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json(badRequest(parsed.error));
  const monitor = await createMonitor(parsed.data, req.user!.id);
  if (monitor.enabled) await triggerMonitor(monitor.id);
  res.status(201).json(monitor);
});

monitorsRouter.put("/:id", requireAdmin, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid monitor id." });
  const parsed = monitorSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json(badRequest(parsed.error));
  const monitor = await updateMonitor(id, parsed.data);
  if (!monitor) return res.status(404).json({ error: "Monitor not found." });
  res.json(monitor);
});

monitorsRouter.patch("/:id/enabled", requireAdmin, async (req, res) => {
  const id = parseId(req.params.id);
  const parsed = z.object({ enabled: z.boolean() }).safeParse(req.body);
  if (!id || !parsed.success) return res.status(400).json({ error: "Expected { enabled: boolean }." });
  const monitor = await setMonitorEnabled(id, parsed.data.enabled);
  if (!monitor) return res.status(404).json({ error: "Monitor not found." });
  res.json(monitor);
});

monitorsRouter.delete("/:id", requireAdmin, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid monitor id." });
  if (!(await deleteMonitor(id))) return res.status(404).json({ error: "Monitor not found." });
  res.json({ deleted: true });
});

// Queues a check now; the dashboard updates when the "monitor_run" live event arrives.
monitorsRouter.post("/:id/run", async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid monitor id." });
  const exists = await pool!.query("SELECT enabled FROM monitors WHERE id = $1", [id]);
  if (!exists.rows[0]) return res.status(404).json({ error: "Monitor not found." });
  if (!exists.rows[0].enabled) return res.status(409).json({ error: "Monitor is paused. Resume it first." });
  await triggerMonitor(id);
  res.status(202).json({ queued: true });
});

monitorsRouter.post("/test", requireAdmin, async (req, res) => {
  const parsed = z
    .object({
      method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]),
      url: z.string().max(2500),
      headers: z.record(z.string(), z.string().max(4000)).optional(),
      requestBody: z.unknown().optional(),
      timeoutMs: z.number().int().min(1000).max(60_000).optional()
    })
    .safeParse(req.body);
  if (!parsed.success) return res.status(400).json(badRequest(parsed.error));
  res.json(await testRequest(parsed.data));
});

// ---------------------------------------------------------------------------
// /api/alerts (channels) and /api/notifications (in-app feed)
// ---------------------------------------------------------------------------
const emailList = z
  .string()
  .max(1000)
  .refine(
    (value) => {
      const items = value.split(",").map((e) => e.trim()).filter(Boolean);
      return items.length > 0 && items.length <= 20 && items.every((e) => z.string().email().safeParse(e).success);
    },
    { message: "Enter one or more valid email addresses separated by commas." }
  );

const channelSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    type: z.enum(["email", "slack", "webhook"]),
    target: z.string().trim().max(1000).optional(), // omitted on update = keep
    minSeverity: z.enum(["high", "medium", "low"]).default("medium"),
    services: z.array(z.string().trim().min(1).max(200)).max(50).optional().nullable(),
    notifyFailures: z.boolean().default(true),
    enabled: z.boolean().default(true)
  })
  .superRefine((value, ctx) => {
    if (value.target === undefined) return;
    if (value.type === "email") {
      const result = emailList.safeParse(value.target);
      if (!result.success) ctx.addIssue({ code: "custom", path: ["target"], message: result.error.issues[0].message });
      return;
    }
    try {
      const url = validateMonitorUrl(value.target);
      if (url.protocol !== "https:") throw new Error();
    } catch {
      ctx.addIssue({ code: "custom", path: ["target"], message: "Webhook URL must be a public https URL." });
    }
  });

function toChannel(row: Record<string, unknown>) {
  return {
    id: Number(row.id),
    name: row.name,
    type: row.type,
    targetHint: row.target_hint,
    minSeverity: row.min_severity,
    services: row.services ?? null,
    notifyFailures: row.notify_failures,
    enabled: row.enabled,
    lastError: row.last_error ?? null,
    lastSentAt: row.last_sent_at ?? null,
    createdAt: row.created_at
  };
}

export const alertsRouter = asyncRouter();

alertsRouter.get("/channels", async (_req, res) => {
  const result = await pool!.query("SELECT * FROM alert_channels ORDER BY id");
  res.json({ channels: result.rows.map(toChannel) });
});

alertsRouter.post("/channels", requireAdmin, async (req, res) => {
  const parsed = channelSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json(badRequest(parsed.error));
  if (!parsed.data.target) return res.status(400).json({ error: "target: required" });
  const d = parsed.data;
  const result = await pool!.query(
    `INSERT INTO alert_channels (name, type, target_encrypted, target_hint, min_severity, services, notify_failures, enabled, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
    [d.name, d.type, encrypt(d.target!), maskTarget(d.target!), d.minSeverity, d.services?.length ? d.services : null, d.notifyFailures, d.enabled, req.user!.id]
  );
  res.status(201).json(toChannel(result.rows[0]));
});

alertsRouter.put("/channels/:id", requireAdmin, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid channel id." });
  const parsed = channelSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json(badRequest(parsed.error));
  const d = parsed.data;
  const result = await pool!.query(
    `UPDATE alert_channels SET name = $2, type = $3,
       target_encrypted = COALESCE($4, target_encrypted), target_hint = COALESCE($5, target_hint),
       min_severity = $6, services = $7, notify_failures = $8, enabled = $9, last_error = NULL
     WHERE id = $1 RETURNING *`,
    [id, d.name, d.type, d.target ? encrypt(d.target) : null, d.target ? maskTarget(d.target) : null, d.minSeverity, d.services?.length ? d.services : null, d.notifyFailures, d.enabled]
  );
  if (!result.rows[0]) return res.status(404).json({ error: "Channel not found." });
  res.json(toChannel(result.rows[0]));
});

alertsRouter.delete("/channels/:id", requireAdmin, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid channel id." });
  const result = await pool!.query("DELETE FROM alert_channels WHERE id = $1", [id]);
  if (!result.rowCount) return res.status(404).json({ error: "Channel not found." });
  res.json({ deleted: true });
});

alertsRouter.post("/channels/:id/test", requireAdmin, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid channel id." });
  try {
    await sendTestAlert(id);
    res.json({ sent: true });
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : "Delivery failed." });
  }
});

export const notificationsRouter = asyncRouter();

notificationsRouter.get("/", async (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
  res.json(await listNotifications(req.user!.id, limit));
});

notificationsRouter.post("/read", async (req, res) => {
  const parsed = z.object({ upToId: z.number().int().positive().optional() }).safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: "Invalid body." });
  await markNotificationsRead(req.user!.id, parsed.data.upToId);
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// /api/overview: dashboard numbers in one round trip
// ---------------------------------------------------------------------------
export const overviewRouter = asyncRouter();

overviewRouter.get("/", async (_req, res) => {
  const [monitors, alerts24h, severity7d, daily, recent, endpoints, issueCounts, openIssues, traffic] = await Promise.all([
    pool!.query(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE enabled)::int AS enabled,
              COUNT(*) FILTER (WHERE enabled AND last_status = 'ok')::int AS ok,
              COUNT(*) FILTER (WHERE enabled AND last_status = 'drift')::int AS drift,
              COUNT(*) FILTER (WHERE enabled AND last_status = 'failing')::int AS failing,
              COUNT(*) FILTER (WHERE enabled AND last_status IS NULL)::int AS pending
       FROM monitors`
    ),
    pool!.query(
      `SELECT kind, COUNT(*)::int AS count FROM notifications
       WHERE created_at > NOW() - INTERVAL '24 hours' GROUP BY kind`
    ),
    pool!.query(
      `SELECT max_severity AS severity, COUNT(*)::int AS count FROM investigations
       WHERE created_at > NOW() - INTERVAL '7 days' GROUP BY max_severity`
    ),
    pool!.query(
      `SELECT to_char(d.day, 'YYYY-MM-DD') AS day,
              COUNT(n.id) FILTER (WHERE n.kind = 'drift')::int AS drift,
              COUNT(n.id) FILTER (WHERE n.kind = 'failure')::int AS failure
       FROM generate_series(date_trunc('day', NOW()) - INTERVAL '13 days', date_trunc('day', NOW()), INTERVAL '1 day') AS d(day)
       LEFT JOIN notifications n ON date_trunc('day', n.created_at) = d.day
       GROUP BY d.day ORDER BY d.day`
    ),
    pool!.query(
      `SELECT id, kind, severity, title, service, environment, monitor_id AS "monitorId",
              investigation_id AS "investigationId", issue_id AS "issueId", created_at AS "createdAt"
       FROM notifications ORDER BY id DESC LIMIT 8`
    ),
    pool!.query(`SELECT COUNT(DISTINCT (service, method, endpoint))::int AS count FROM api_snapshots`),
    pool!.query(
      `SELECT COUNT(*) FILTER (WHERE state = 'open')::int AS open,
              COALESCE(SUM(occurrences) FILTER (WHERE state = 'open'), 0)::int AS "openOccurrences"
       FROM issues`
    ),
    pool!.query(
      `SELECT id, service, environment, direction, method, endpoint, status_code AS "statusCode", message,
              occurrences, last_seen_at AS "lastSeenAt"
       FROM issues WHERE state = 'open' ORDER BY last_seen_at DESC LIMIT 6`
    ),
    pool!.query(
      `SELECT COALESCE(SUM(total), 0)::int AS total, COALESCE(SUM(failures), 0)::int AS failures
       FROM endpoint_stats WHERE bucket > NOW() - INTERVAL '60 minutes'`
    )
  ]);
  res.json({
    monitors: monitors.rows[0],
    alerts24h: Object.fromEntries(alerts24h.rows.map((r) => [r.kind, r.count])),
    investigations7d: Object.fromEntries(severity7d.rows.map((r) => [r.severity, r.count])),
    daily: daily.rows,
    recent: recent.rows.map((r) => ({
      ...r,
      id: Number(r.id),
      monitorId: r.monitorId ? Number(r.monitorId) : null,
      investigationId: r.investigationId ? Number(r.investigationId) : null,
      issueId: r.issueId ? Number(r.issueId) : null
    })),
    trackedEndpoints: endpoints.rows[0].count,
    issues: issueCounts.rows[0],
    openIssues: openIssues.rows.map((r) => ({ ...r, id: Number(r.id) })),
    traffic1h: traffic.rows[0]
  });
});

// ---------------------------------------------------------------------------
// /api/events: server-sent events for toasts and live refresh
// ---------------------------------------------------------------------------
export const eventsRouter = asyncRouter();
const openStreams = new Set<Response>();

// Open streams would keep server.close() waiting until the shutdown timeout.
export function closeEventStreams(): void {
  for (const res of openStreams) res.end();
  openStreams.clear();
}

eventsRouter.get("/", (req, res) => {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no" // nginx: don't buffer the stream
  });
  res.write("retry: 5000\n\n");
  openStreams.add(res);

  const unsubscribe = onEvent((event) => {
    res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  });
  // Comment line every 25 s keeps proxies and load balancers from closing an idle stream.
  const heartbeat = setInterval(() => res.write(": ping\n\n"), 25_000);

  req.on("close", () => {
    clearInterval(heartbeat);
    unsubscribe();
    openStreams.delete(res);
  });
  logger.debug({ userId: req.user?.id }, "live event stream opened");
});

// ---------------------------------------------------------------------------
// Live traffic: /api/ingest (SDK, x-api-key), /api/issues, /api/traffic, /api/integrations
// ---------------------------------------------------------------------------
export const ingestRouter = asyncRouter();

ingestRouter.post("/", ingestAuth(true), async (req, res) => {
  const parsed = ingestBatchSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json(badRequest(parsed.error));
  res.status(202).json({ accepted: await processBatch(parsed.data) });
});

export const issuesRouter = asyncRouter();

issuesRouter.get("/", async (req, res) => {
  const state = req.query.state === "resolved" || req.query.state === "all" ? req.query.state : "open";
  const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);
  res.json({ issues: await listIssues(state, limit) });
});

issuesRouter.get("/:id", async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid issue id." });
  const issue = await getIssue(id);
  if (!issue) return res.status(404).json({ error: "Issue not found." });
  res.json(issue);
});

for (const [action, state] of [["resolve", "resolved"], ["reopen", "open"]] as const) {
  issuesRouter.post(`/:id/${action}`, async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid issue id." });
    const issue = await setIssueState(id, state);
    if (!issue) return res.status(404).json({ error: "Issue not found." });
    res.json(issue);
  });
}

export const trafficRouter = asyncRouter();

trafficRouter.get("/", async (req, res) => {
  const minutes = Math.min(Math.max(Number(req.query.minutes) || 60, 5), 24 * 60);
  const [endpoints, services] = await Promise.all([listTraffic(minutes), listServices()]);
  res.json({ minutes, endpoints, services });
});

export const integrationsRouter = asyncRouter();

integrationsRouter.get("/keys", requireAdmin, async (_req, res) => {
  const result = await pool!.query(
    `SELECT id, name, key_prefix AS "prefix", created_at AS "createdAt", last_used_at AS "lastUsedAt", revoked_at AS "revokedAt"
     FROM api_keys ORDER BY revoked_at IS NOT NULL, id DESC`
  );
  res.json({ keys: result.rows.map((k) => ({ ...k, id: Number(k.id) })), envKeyConfigured: Boolean(config.ingestApiKey) });
});

integrationsRouter.post("/keys", requireAdmin, async (req, res) => {
  const parsed = z.object({ name: z.string().trim().min(1).max(100) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Give the key a name, e.g. the service it's for." });
  const key = generateApiKey();
  const result = await pool!.query(
    `INSERT INTO api_keys (name, key_hash, key_prefix, created_by) VALUES ($1, $2, $3, $4) RETURNING id`,
    [parsed.data.name, createHash("sha256").update(key).digest("hex"), key.slice(0, 12), req.user!.id]
  );
  // The only time the key is returned.
  res.status(201).json({ id: Number(result.rows[0].id), name: parsed.data.name, key });
});

integrationsRouter.delete("/keys/:id", requireAdmin, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid key id." });
  const result = await pool!.query("UPDATE api_keys SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL", [id]);
  forgetKeyCache();
  if (!result.rowCount) return res.status(404).json({ error: "Key not found or already revoked." });
  res.json({ revoked: true });
});
