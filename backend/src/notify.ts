import { Queue, Worker } from "bullmq";
import nodemailer, { type Transporter } from "nodemailer";
import { createRedisConnection } from "./cache.js";
import { config } from "./config.js";
import { pool } from "./db.js";
import { publishEvent, type NotificationPayload } from "./events.js";
import { logger } from "./logger.js";
import { alertDeliveries } from "./metrics.js";
import { safeRequest } from "./safeHttp.js";
import { decrypt } from "./secrets.js";

// Pipeline: notify() → notifications row (in-app feed) → live event (toast) →
// one delivery job per matching alert channel (email / Slack / webhook), each retried on its own.

export type NotificationInput = Omit<NotificationPayload, "id" | "createdAt">;

type ChannelRow = {
  id: number;
  name: string;
  type: "email" | "slack" | "webhook";
  target_encrypted: string;
  min_severity: string;
  services: string[] | null;
  notify_failures: boolean;
};

const SEVERITY_RANK: Record<string, number> = { low: 1, medium: 2, high: 3 };
const QUEUE_NAME = "alerts";
const prefix = `${config.redisPrefix}:bull`;

let queue: Queue<{ notificationId: number; channelId: number }> | null = null;
let worker: Worker | null = null;
let mailer: Transporter | null = null;

function toPayload(row: Record<string, unknown>): NotificationPayload {
  return {
    id: Number(row.id),
    kind: row.kind as NotificationPayload["kind"],
    severity: row.severity as string,
    title: row.title as string,
    message: row.message as string,
    service: (row.service as string) ?? null,
    method: (row.method as string) ?? null,
    endpoint: (row.endpoint as string) ?? null,
    environment: (row.environment as string) ?? null,
    monitorId: row.monitor_id ? Number(row.monitor_id) : null,
    investigationId: row.investigation_id ? Number(row.investigation_id) : null,
    issueId: row.issue_id ? Number(row.issue_id) : null,
    createdAt: new Date(row.created_at as string).toISOString()
  };
}

export function notificationLink(n: Pick<NotificationPayload, "investigationId" | "monitorId" | "issueId">): string {
  if (n.issueId) return `${config.appBaseUrl}/#/issues/${n.issueId}`;
  if (n.investigationId) return `${config.appBaseUrl}/#/investigations/${n.investigationId}`;
  if (n.monitorId) return `${config.appBaseUrl}/#/monitors/${n.monitorId}`;
  return `${config.appBaseUrl}/#/alerts`;
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------
export async function notify(input: NotificationInput): Promise<NotificationPayload | null> {
  if (!pool) return null;
  const result = await pool.query(
    `INSERT INTO notifications (kind, severity, title, message, service, method, endpoint, environment, monitor_id, investigation_id, issue_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
    [
      input.kind,
      input.severity,
      input.title,
      input.message,
      input.service,
      input.method,
      input.endpoint,
      input.environment,
      input.monitorId,
      input.investigationId,
      input.issueId ?? null
    ]
  );
  const notification = toPayload(result.rows[0]);
  logger.info({ notificationId: notification.id, kind: notification.kind, severity: notification.severity }, "notification created");

  await publishEvent({ type: "notification", notification });
  await fanOut(notification).catch((error) => logger.error({ err: error }, "alert fan-out failed"));
  return notification;
}

async function matchingChannels(n: NotificationPayload): Promise<ChannelRow[]> {
  const result = await pool!.query<ChannelRow>("SELECT * FROM alert_channels WHERE enabled");
  return result.rows.filter((channel) => {
    if (channel.services?.length && (!n.service || !channel.services.includes(n.service))) return false;
    if (n.kind === "failure" || n.kind === "recovered") return channel.notify_failures;
    return (SEVERITY_RANK[n.severity] ?? 0) >= (SEVERITY_RANK[channel.min_severity] ?? 2);
  });
}

async function fanOut(n: NotificationPayload): Promise<void> {
  const channels = await matchingChannels(n);
  for (const channel of channels) {
    if (config.redisUrl) {
      queue ??= new Queue(QUEUE_NAME, {
        connection: createRedisConnection(),
        prefix,
        defaultJobOptions: {
          attempts: 5,
          backoff: { type: "exponential", delay: 5000 },
          removeOnComplete: { count: 1000 },
          removeOnFail: { count: 5000 }
        }
      });
      // jobId dedupes if the same notification is fanned out twice.
      await queue.add("deliver", { notificationId: n.id, channelId: Number(channel.id) }, { jobId: `${n.id}-${channel.id}` });
    } else {
      void deliverWithRetry(n, channel);
    }
  }
}

async function deliverWithRetry(n: NotificationPayload, channel: ChannelRow, attempt = 1): Promise<void> {
  try {
    await deliver(n, channel);
  } catch (error) {
    if (attempt < 3) {
      setTimeout(() => void deliverWithRetry(n, channel, attempt + 1), 5000 * attempt).unref();
    } else {
      logger.error({ err: error, channelId: channel.id }, "alert delivery failed");
    }
  }
}

// ---------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------
function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function getMailer(): Transporter {
  if (!config.smtp.host) throw new Error("SMTP_HOST is not configured; email alerts can't be sent.");
  mailer ??= nodemailer.createTransport({
    host: config.smtp.host,
    port: config.smtp.port,
    secure: config.smtp.secure,
    auth: config.smtp.user ? { user: config.smtp.user, pass: config.smtp.pass } : undefined
  });
  return mailer;
}

const SEVERITY_COLOR: Record<string, string> = { high: "#c0392b", medium: "#b9770e", low: "#1e8449" };

function emailHtml(n: NotificationPayload, link: string): string {
  const color = n.kind === "recovered" ? SEVERITY_COLOR.low : SEVERITY_COLOR[n.severity] ?? "#555";
  const rows = [
    ["Service", n.service],
    ["Endpoint", n.endpoint ? `${n.method ?? ""} ${n.endpoint}`.trim() : null],
    ["Environment", n.environment],
    ["Detected", new Date(n.createdAt).toUTCString()]
  ]
    .filter(([, value]) => value)
    .map(([label, value]) => `<tr><td style="padding:4px 12px 4px 0;color:#666">${label}</td><td style="padding:4px 0;font-family:monospace">${escapeHtml(String(value))}</td></tr>`)
    .join("");
  return `<!doctype html><html><body style="font-family:system-ui,sans-serif;background:#f4f6fa;padding:24px">
  <div style="max-width:560px;margin:auto;background:#fff;border-radius:12px;border:1px solid #e4e7ee;overflow:hidden">
    <div style="background:${color};color:#fff;padding:14px 20px;font-weight:700;font-size:13px;letter-spacing:.05em">
      ${escapeHtml(n.kind.toUpperCase())} · ${escapeHtml(n.severity.toUpperCase())}
    </div>
    <div style="padding:20px">
      <h2 style="margin:0 0 10px;font-size:18px">${escapeHtml(n.title)}</h2>
      <p style="margin:0 0 16px;line-height:1.6;color:#333;white-space:pre-wrap">${escapeHtml(n.message)}</p>
      <table style="font-size:13px;border-collapse:collapse;margin-bottom:20px">${rows}</table>
      <a href="${escapeHtml(link)}" style="display:inline-block;background:#6659c6;color:#fff;text-decoration:none;padding:10px 16px;border-radius:8px;font-weight:600;font-size:13px">Open in API Drift Detective</a>
    </div>
  </div></body></html>`;
}

function emoji(n: NotificationPayload): string {
  if (n.kind === "recovered") return "✅";
  if (n.kind === "failure") return "🔴";
  return n.severity === "high" ? "🚨" : n.severity === "medium" ? "⚠️" : "ℹ️";
}

async function deliver(n: NotificationPayload, channel: ChannelRow): Promise<void> {
  const target = decrypt(channel.target_encrypted);
  const link = notificationLink(n);
  try {
    if (channel.type === "email") {
      await getMailer().sendMail({
        from: config.smtp.from,
        to: target,
        subject: `[${n.kind === "recovered" ? "RECOVERED" : n.severity.toUpperCase()}] ${n.title}`,
        text: `${n.title}\n\n${n.message}\n\n${link}`,
        html: emailHtml(n, link)
      });
    } else {
      const body =
        channel.type === "slack"
          ? { text: `${emoji(n)} *${n.title}*\n${n.message}\n<${link}|Open in API Drift Detective>` }
          : { ...n, link };
      const response = await safeRequest({
        url: target,
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        timeoutMs: 10_000,
        maxBytes: 100_000
      });
      if (response.status >= 300) {
        throw new Error(`Webhook responded ${response.status}: ${response.body.toString("utf8").slice(0, 200)}`);
      }
    }
    alertDeliveries.inc({ channel: channel.type, outcome: "sent" });
    await pool!.query("UPDATE alert_channels SET last_sent_at = NOW(), last_error = NULL WHERE id = $1", [channel.id]);
  } catch (error) {
    alertDeliveries.inc({ channel: channel.type, outcome: "error" });
    const message = error instanceof Error ? error.message : String(error);
    await pool!.query("UPDATE alert_channels SET last_error = $2 WHERE id = $1", [channel.id, message.slice(0, 500)]);
    throw error;
  }
}

async function handleJob(data: { notificationId: number; channelId: number }): Promise<void> {
  const [n, channel] = await Promise.all([
    pool!.query("SELECT * FROM notifications WHERE id = $1", [data.notificationId]),
    pool!.query<ChannelRow>("SELECT * FROM alert_channels WHERE id = $1 AND enabled", [data.channelId])
  ]);
  if (!n.rows[0] || !channel.rows[0]) return; // deleted meanwhile
  await deliver(toPayload(n.rows[0]), channel.rows[0]);
}

export function startAlertWorker(): void {
  if (!config.redisUrl || worker) return;
  worker = new Worker(QUEUE_NAME, (job) => handleJob(job.data), {
    connection: createRedisConnection(),
    prefix,
    concurrency: 5
  });
  worker.on("failed", (job, error) =>
    logger.warn({ err: error.message, jobId: job?.id, attempts: job?.attemptsMade }, "alert delivery attempt failed")
  );
  worker.on("error", (error) => logger.error({ err: error }, "alert worker error"));
}

export async function closeAlerts(): Promise<void> {
  await worker?.close();
  await queue?.close();
  mailer?.close();
}

// "Send test" button in the UI: delivers synchronously so the user sees the error right away.
export async function sendTestAlert(channelId: number): Promise<void> {
  const result = await pool!.query<ChannelRow>("SELECT * FROM alert_channels WHERE id = $1", [channelId]);
  if (!result.rows[0]) throw new Error("Alert channel not found.");
  await deliver(
    {
      id: 0,
      kind: "drift",
      severity: "medium",
      title: "Test alert from API Drift Detective",
      message: "If you can read this, the channel is set up correctly. Real alerts include the endpoint, environment and an AI explanation.",
      service: "test-service",
      method: "GET",
      endpoint: "/test",
      environment: "uat",
      monitorId: null,
      investigationId: null,
      createdAt: new Date().toISOString()
    },
    result.rows[0]
  );
}

// ---------------------------------------------------------------------------
// In-app feed
// ---------------------------------------------------------------------------
export async function listNotifications(userId: number, limit: number) {
  const [items, user] = await Promise.all([
    pool!.query("SELECT * FROM notifications ORDER BY id DESC LIMIT $1", [limit]),
    pool!.query("SELECT last_read_notification_id FROM users WHERE id = $1", [userId])
  ]);
  const lastRead = Number(user.rows[0]?.last_read_notification_id ?? 0);
  const unread = await pool!.query("SELECT COUNT(*)::int AS count FROM notifications WHERE id > $1", [lastRead]);
  return {
    notifications: items.rows.map((row) => ({ ...toPayload(row), read: Number(row.id) <= lastRead })),
    unread: unread.rows[0].count as number,
    lastReadId: lastRead
  };
}

export async function markNotificationsRead(userId: number, upToId?: number): Promise<void> {
  await pool!.query(
    `UPDATE users SET last_read_notification_id =
       GREATEST(last_read_notification_id, COALESCE($2::bigint, (SELECT COALESCE(MAX(id), 0) FROM notifications)))
     WHERE id = $1`,
    [userId, upToId ?? null]
  );
}
