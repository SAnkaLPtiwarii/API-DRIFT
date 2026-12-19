
import { randomUUID } from "node:crypto";
import express from "express";
import cors from "cors";
import { rateLimit } from "express-rate-limit";

import { config } from "./config.js";
import { ensureSchema, pool } from "./db.js";

import {
  askSchema,
  feedbackSchema,
  investigationSchema,
  knowledgeSchema,
  listInvestigationsSchema,
  snapshotSchema
} from "./schemas.js";

import { assignSeverity, detectDrift } from "./driftDetector.js";
import { LlmUnavailableError, llmStatus } from "./llm.js";
import { indexKnowledge, knowledgeStats } from "./retrieval.js";

import {
  getInvestigation,
  listInvestigations,
  runInvestigation
} from "./investigate.js";

import {
  listTrackedEndpoints,
  processSnapshot
} from "./snapshots.js";

import {
  closeQueue,
  enqueueSnapshot,
  queueStats,
  startSnapshotWorker
} from "./queue.js";

import { ask, recordFeedback } from "./ask.js";
import { cache } from "./cache.js";
import { logger } from "./logger.js";
import { httpDuration, registry } from "./metrics.js";

import {
  flushObservability,
  observabilityEnabled
} from "./observe.js";

import {
  closeMaintenance,
  scheduleRetention
} from "./maintenance.js";

import {
  installSignalHandlers,
  isShuttingDown,
  onShutdown
} from "./lifecycle.js";

import { authRouter, loadUser, requireAuth, usersRouter } from "./auth.js";
import { closeEvents } from "./events.js";
import { closeMonitors, startMonitorWorker, syncMonitorSchedules } from "./monitors.js";
import { closeAlerts, startAlertWorker } from "./notify.js";
import { ingestAuth } from "./telemetry.js";
import {
  alertsRouter,
  closeEventStreams,
  eventsRouter,
  ingestRouter,
  integrationsRouter,
  issuesRouter,
  monitorsRouter,
  trafficRouter,
  notificationsRouter,
  overviewRouter
} from "./routes.js";

const app = express();

app.set("trust proxy", config.trustProxy);
app.disable("x-powered-by");
app.use(cors({ origin: config.corsOrigins, credentials: true }));
app.use(express.json({ limit: config.maxBodySize }));
app.use((_req, res, next) => {
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("referrer-policy", "same-origin");
  next();
});

// Request ID, structured access logging and latency histogram.
app.use((req, res, next) => {
  const requestId = req.get("x-request-id") ?? randomUUID();

  res.setHeader("x-request-id", requestId);

  const stopTimer = httpDuration.startTimer();

  res.on("finish", () => {
    const route = req.route
      ? `${req.baseUrl}${req.route.path}`
      : "unmatched";

    const labels = {
      method: req.method,
      route,
      status: String(res.statusCode)
    };

    const seconds = stopTimer(labels);

    if (route !== "/metrics" && route !== "/api/health") {
      logger.info(
        {
          requestId,
          ...labels,
          durationMs: Math.round(seconds * 1000)
        },
        "request"
      );
    }
  });

  next();
});

// Refuse new work while shutting down.
app.use((_req, res, next) => {
  if (isShuttingDown()) {
    res.setHeader("connection", "close");
    return res.status(503).json({
      error: "Server is shutting down."
    });
  }

  next();
});

// Authentication. Public: health, sign-in routes, and snapshot ingest (services use x-api-key).
// Everything else needs a session cookie, plus the CSRF header for state-changing requests.
app.use("/api", loadUser);
app.use("/api", (req, res, next) => {
  if (req.path === "/health" || req.path.startsWith("/auth/")) return next();
  if (req.path === "/snapshots" && req.method === "POST") return next();
  if (req.path === "/ingest" && req.method === "POST") return next(); // SDK: x-api-key
  return requireAuth(req, res, next);
});

app.use("/api/auth", authRouter);
app.use("/api/users", usersRouter);
app.use("/api/monitors", monitorsRouter);
app.use("/api/alerts", alertsRouter);
app.use("/api/notifications", notificationsRouter);
app.use("/api/overview", overviewRouter);
app.use("/api/events", eventsRouter);
app.use("/api/ingest", ingestRouter);
app.use("/api/issues", issuesRouter);
app.use("/api/traffic", trafficRouter);
app.use("/api/integrations", integrationsRouter);

// Rate limit endpoints that use AI.
const aiLimiter = rateLimit({
  windowMs: 60_000,
  limit: config.rateLimitPerMinute,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: {
    error: "Too many AI requests; try again in a minute."
  }
});

// POST /api/snapshots: INGEST_API_KEY or a key from Integrations. Open only while neither exists.
const requireIngestKey = ingestAuth(false);

// Metrics.
app.get("/metrics", async (_req, res) => {
  res.setHeader("content-type", registry.contentType);
  res.send(await registry.metrics());
});

// Health.
app.get("/api/health", async (_req, res) => {
  let database = "not_configured";

  if (pool) {
    try {
      await pool.query("SELECT 1");
      database = "connected";
    } catch {
      database = "error";
    }
  }

  const [queue, llm] = await Promise.all([
    queueStats(),
    llmStatus()
  ]);

  const retrievalAvailable = llm.available;

  res.status(database === "error" ? 503 : 200).json({
    ok: database !== "error",
    database,
    aiEnabled: llm.available,
    llm,
    queue,
    cache: cache.kind,
    retrieval: {
      mode: retrievalAvailable ? config.retrievalMode : "keyword",
      rerank: retrievalAvailable ? config.rerank : "none"
    },
    observability: observabilityEnabled ? "langfuse" : "off",
    referenceEnvironment: config.referenceEnvironment ?? null
  });
});

// Create investigation.
app.post("/api/investigations", aiLimiter, async (req, res) => {
  const parsed = investigationSchema.safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({
      error: "Invalid request body",
      details: parsed.error.flatten()
    });
  }

  const input = parsed.data;

  const findings = assignSeverity(
    detectDrift(input.baseline, input.current)
  );

  try {
    const result = await runInvestigation({
      kind: "manual",
      service: input.service,
      endpoint: input.endpoint,
      baselineEnvironment: input.baselineEnvironment,
      currentEnvironment: input.currentEnvironment,
      findings,
      errorLogs: input.errorLogs
    });

    return res.json(result);
  } catch (error) {
    logger.error({ err: error }, "diagnosis failed");

    return res.status(502).json({
      error: "Diagnosis service failed",
      message: "Check the server logs and your Ollama configuration."
    });
  }
});

// List investigations.
app.get("/api/investigations", async (req, res) => {
  const parsed = listInvestigationsSchema.safeParse(req.query);

  if (!parsed.success) {
    return res.status(400).json({
      error: "Invalid query",
      details: parsed.error.flatten()
    });
  }

  try {
    return res.json({
      investigations: await listInvestigations(parsed.data)
    });
  } catch (error) {
    logger.error({ err: error }, "listing investigations failed");

    return res.status(500).json({
      error: "Could not list investigations."
    });
  }
});

// Get one investigation.
app.get("/api/investigations/:id", async (req, res) => {
  const id = Number(req.params.id);

  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({
      error: "Invalid investigation id."
    });
  }

  try {
    const investigation = await getInvestigation(id);

    if (!investigation) {
      return res.status(404).json({
        error: "Investigation not found."
      });
    }

    return res.json(investigation);
  } catch (error) {
    logger.error({ err: error }, "loading investigation failed");

    return res.status(500).json({
      error: "Could not load investigation."
    });
  }
});

// Ingest snapshots.
app.post("/api/snapshots", requireIngestKey, async (req, res) => {
  const parsed = snapshotSchema.safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({
      error: "Invalid request body",
      details: parsed.error.flatten()
    });
  }

  if (!pool) {
    return res.status(503).json({
      error: "DATABASE_URL is not configured."
    });
  }

  try {
    if (req.query.sync === "true") {
      return res.json(await processSnapshot(parsed.data));
    }

    if (!(await enqueueSnapshot(parsed.data))) {
      return res.status(503).json({
        error: "Snapshot queue is full; sample dropped."
      });
    }

    return res.status(202).json({
      accepted: true
    });
  } catch (error) {
    logger.error({ err: error }, "snapshot handling failed");

    return res.status(500).json({
      error: "Snapshot handling failed. Check the server logs."
    });
  }
});

// List snapshots.
app.get("/api/snapshots", async (req, res) => {
  const service =
    typeof req.query.service === "string"
      ? req.query.service
      : undefined;

  try {
    return res.json({
      endpoints: await listTrackedEndpoints(service)
    });
  } catch (error) {
    logger.error({ err: error }, "listing snapshots failed");

    return res.status(500).json({
      error: "Could not list tracked endpoints."
    });
  }
});

// Index knowledge using Ollama embeddings.
app.post("/api/knowledge", aiLimiter, async (req, res) => {
  const parsed = knowledgeSchema.safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({
      error: "Invalid request body",
      details: parsed.error.flatten()
    });
  }

  if (!pool) {
    return res.status(503).json({
      error: "DATABASE_URL is not configured."
    });
  }

  try {
    const id = await indexKnowledge(parsed.data);

    return res.status(201).json({
      id,
      indexed: true,
      source: parsed.data.source
    });
  } catch (error) {
    if (error instanceof LlmUnavailableError) {
      return res.status(503).json({
        error: error.message,
        reason: error.reason
      });
    }

    logger.error({ err: error }, "knowledge indexing failed");

    return res.status(500).json({
      error: "Could not index knowledge. Confirm Ollama, PostgreSQL and pgvector are running."
    });
  }
});

// Knowledge statistics.
app.get("/api/knowledge/stats", async (_req, res) => {
  try {
    return res.json({
      origins: await knowledgeStats()
    });
  } catch (error) {
    logger.error({ err: error }, "knowledge stats failed");

    return res.status(500).json({
      error: "Could not load knowledge stats."
    });
  }
});

// Ask AI.
app.post("/api/ask", aiLimiter, async (req, res) => {
  const parsed = askSchema.safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({
      error: "Invalid request body",
      details: parsed.error.flatten()
    });
  }

  if (!pool) {
    return res.status(503).json({
      error: "DATABASE_URL is not configured."
    });
  }

  try {
    return res.json(
      await ask(parsed.data.question, parsed.data.service)
    );
  } catch (error) {
    if (error instanceof LlmUnavailableError) {
      return res.status(503).json({
        error: error.message,
        reason: error.reason
      });
    }

    logger.error({ err: error }, "answering question failed");

    return res.status(502).json({
      error: "Could not answer the question. Check the server logs."
    });
  }
});

// Record feedback.
app.post("/api/feedback", async (req, res) => {
  const parsed = feedbackSchema.safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({
      error: "Invalid request body",
      details: parsed.error.flatten()
    });
  }

  try {
    const id = await recordFeedback(parsed.data);

    if (id === null) {
      return res.status(404).json({
        error: `${parsed.data.targetType} #${parsed.data.targetId} not found.`
      });
    }

    return res.status(201).json({ id });
  } catch (error) {
    logger.error({ err: error }, "recording feedback failed");

    return res.status(500).json({
      error: "Could not record feedback."
    });
  }
});

// Global error handler.
app.use((
  error: unknown,
  _req: express.Request,
  res: express.Response,
  _next: express.NextFunction
) => {
  logger.error({ err: error }, "unhandled request error");

  res.status(500).json({
    error: "Internal server error"
  });
});

// Start application.
async function start() {
  installSignalHandlers();

  try {
    await ensureSchema();
  } catch (error) {
    logger.error({ err: error }, "applying database schema failed");
  }

  if (config.embeddedWorker) {
    startSnapshotWorker();
    startMonitorWorker();
    startAlertWorker();
  }

  await syncMonitorSchedules().catch((error) =>
    logger.error({ err: error }, "syncing monitor schedules failed")
  );

  await scheduleRetention().catch((error) =>
    logger.error({ err: error }, "scheduling retention failed")
  );

  const server = app.listen(config.port, () => {
    logger.info(
      {
        port: config.port,
        embeddedWorker: config.embeddedWorker
      },
      "API Drift Detective backend listening"
    );
  });

  onShutdown("event-streams", closeEventStreams);
  onShutdown(
    "http",
    () => new Promise<void>((resolve) => server.close(() => resolve()))
  );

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

void start();
