"use strict";
/**
 * API Drift Detective agent for Node.js services.
 *
 *   const { createDriftAgent } = require("@api-drift/agent");
 *   const drift = createDriftAgent({ url, apiKey, service: "voucher-service", environment: "uat" });
 *   app.use(drift.express());          // first middleware: every request your API serves
 *   ...routes...
 *   app.use(drift.errorHandler());     // after routes: captures thrown errors + stack
 *   const fetch = drift.wrapFetch(globalThis.fetch);   // calls your service makes to other APIs
 *   drift.instrumentAxios(axiosInstance);              // same, for axios
 *
 * What is sent: method, route, status, latency, and for failures the error, stack and the log
 * lines printed while that request ran. Response bodies are only sampled for drift detection, and
 * every value in them is blanked first ("" / 0 / false), so only the structure leaves the process.
 *
 * Design rules: never throws into the host app, never blocks a request (batched, async, unref'd
 * timer), bounded memory (oldest events dropped and counted when the buffer is full).
 */

const { AsyncLocalStorage } = require("node:async_hooks");
const { randomUUID } = require("node:crypto");
const { format } = require("node:util");
const { redact, redactValue } = require("./redact.js");

const SDK = "api-drift-agent-node/1.0.0";
const MAX_LOGS_PER_REQUEST = 100;
const MAX_LOG_CHARS = 2000;

const storage = new AsyncLocalStorage();
let streamsPatched = false;
const activeAgents = new Set();

function safe(fn, fallback) {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

// ---------------------------------------------------------------------------
// Log capture: everything written to stdout/stderr while a request is in flight (console.*,
// pino, winston…) is kept in memory for that request and attached only if it fails.
// ---------------------------------------------------------------------------
function levelOf(line, isStderr) {
  const json = line.startsWith("{") ? safe(() => JSON.parse(line), null) : null;
  if (json && json.level !== undefined) {
    const l = json.level;
    if (typeof l === "number") return l >= 50 ? "error" : l >= 40 ? "warn" : l >= 30 ? "info" : "debug";
    return String(l).toLowerCase();
  }
  if (/\b(error|exception|fatal)\b/i.test(line)) return "error";
  if (/\bwarn(ing)?\b/i.test(line)) return "warn";
  return isStderr ? "error" : "info";
}

function patchStreams() {
  if (streamsPatched) return;
  streamsPatched = true;
  // console.warn and console.error both write to stderr; tag the level while the call runs.
  for (const [method, level] of [["log", "info"], ["info", "info"], ["debug", "debug"], ["warn", "warn"], ["error", "error"]]) {
    const original = console[method];
    console[method] = function (...args) {
      const store = storage.getStore();
      if (!store) return original.apply(this, args);
      store.levelHint = level;
      try {
        return original.apply(this, args);
      } finally {
        store.levelHint = undefined;
      }
    };
  }
  for (const [stream, isStderr] of [[process.stdout, false], [process.stderr, true]]) {
    const original = stream.write.bind(stream);
    stream.write = function (chunk, ...rest) {
      const store = storage.getStore();
      if (store && store.logs.length < MAX_LOGS_PER_REQUEST) {
        safe(() => {
          const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
          for (const line of text.split("\n")) {
            if (!line.trim() || store.logs.length >= MAX_LOGS_PER_REQUEST) continue;
            store.logs.push({ level: store.levelHint || levelOf(line, isStderr), message: line.slice(0, MAX_LOG_CHARS), ts: new Date().toISOString() });
          }
        });
      }
      return original(chunk, ...rest);
    };
  }
}

// ---------------------------------------------------------------------------
// Masking: keep the structure, blank every value. Arrays keep at most 20 items.
// ---------------------------------------------------------------------------
function maskShape(value, depth = 0) {
  if (depth > 40) return null;
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => maskShape(v, depth + 1));
  switch (typeof value) {
    case "string":
      return "";
    case "number":
      return 0;
    case "boolean":
      return false;
    case "object": {
      const out = {};
      for (const key of Object.keys(value)) out[key] = maskShape(value[key], depth + 1);
      return out;
    }
    default:
      return null;
  }
}

function errorInfo(err) {
  if (!err) return undefined;
  if (err instanceof Error) {
    return {
      type: err.name || err.constructor?.name || "Error",
      message: String(err.message || err.name || "Error").slice(0, 4000),
      stack: err.stack ? String(err.stack).slice(0, 16000) : undefined
    };
  }
  return { type: "Error", message: safe(() => (typeof err === "string" ? err : JSON.stringify(err)), "Unknown error").slice(0, 4000) };
}

// ---------------------------------------------------------------------------
// Agent
// ---------------------------------------------------------------------------
function createDriftAgent(options) {
  const opts = {
    url: (options.url || process.env.DRIFT_URL || "").replace(/\/+$/, ""),
    apiKey: options.apiKey || process.env.DRIFT_API_KEY || "",
    service: options.service || process.env.DRIFT_SERVICE,
    environment: options.environment || process.env.DRIFT_ENVIRONMENT || process.env.NODE_ENV || "development",
    baselineEnvironment: options.baselineEnvironment,
    enabled: options.enabled ?? (process.env.DRIFT_ENABLED !== "false"),
    flushIntervalMs: options.flushIntervalMs ?? 5000,
    maxBatch: options.maxBatch ?? 500,
    maxBuffer: options.maxBuffer ?? 5000,
    snapshotSampleRate: options.snapshotSampleRate ?? 0.05, // share of successful JSON responses sampled for drift
    captureLogs: options.captureLogs ?? true,
    setRequestIdHeader: options.setRequestIdHeader ?? true,
    ignorePaths: options.ignorePaths ?? [/^\/health/, /^\/metrics/, /^\/favicon/],
    // Header carrying your correlation id; the first one present is used as the request id,
    // so dashboard entries match your own logs and the supplier's.
    traceHeaders: options.traceHeaders ?? ["x-trace-id", "x-request-id", "x-correlation-id", "x-amzn-trace-id"],
    // Masking always runs; `redact` lets you add rules: (text) => text.
    redact: options.redact ? (text) => options.redact(redact(text)) : redact,
    debug: options.debug ?? false
  };
  if (!opts.service) throw new Error("createDriftAgent: `service` is required");
  if (!opts.url || !opts.apiKey) opts.enabled = false;

  let events = [];
  let snapshots = [];
  let dropped = 0;
  let flushing = null;
  let backoffUntil = 0;
  const ingestUrl = `${opts.url}/api/ingest`;
  const debug = (...args) => opts.debug && safe(() => process.stderr.write(`[drift] ${format(...args)}\n`));

  if (opts.enabled && opts.captureLogs) patchStreams();

  // Single choke point: every event is masked here before it is buffered, whatever produced it.
  function sanitize(event) {
    if (event.error) {
      event.error = { ...event.error, message: opts.redact(event.error.message), stack: event.error.stack && opts.redact(event.error.stack) };
    }
    if (event.logs) event.logs = event.logs.map((line) => ({ ...line, message: opts.redact(line.message) }));
    if (event.context) event.context = redactValue(event.context);
    return event;
  }

  function push(event) {
    if (!opts.enabled) return;
    events.push(safe(() => sanitize(event), { ...event, error: event.error && { type: event.error.type, message: "[redaction failed]" }, logs: undefined, context: undefined }));
    if (events.length > opts.maxBuffer) {
      const extra = events.length - opts.maxBuffer;
      events.splice(0, extra);
      dropped += extra;
    }
    if (events.length >= opts.maxBatch) void flush();
  }

  function pushSnapshot(method, endpoint, status, body) {
    if (!opts.enabled || Math.random() >= opts.snapshotSampleRate || snapshots.length >= 100) return;
    const masked = safe(() => maskShape(body), undefined);
    if (masked !== undefined && masked !== null) snapshots.push({ method, endpoint, status, body: masked });
  }

  async function send(batchEvents, batchSnapshots, batchDropped) {
    // Uses the original fetch so the agent never reports (or loops on) its own calls.
    const response = await originalFetch(ingestUrl, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": opts.apiKey, "user-agent": SDK },
      body: JSON.stringify({
        service: opts.service,
        environment: opts.environment,
        baselineEnvironment: opts.baselineEnvironment,
        sdk: SDK,
        dropped: batchDropped || undefined,
        events: batchEvents,
        snapshots: batchSnapshots
      }),
      signal: AbortSignal.timeout(10_000)
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      const error = new Error(`ingest responded ${response.status}: ${text.slice(0, 200)}`);
      error.retryable = response.status >= 500 || response.status === 429;
      throw error;
    }
  }

  async function flush() {
    if (!opts.enabled) return;
    if (flushing) return flushing;
    if (Date.now() < backoffUntil) return;
    if (!events.length && !snapshots.length) return;
    const batchEvents = events.splice(0, opts.maxBatch);
    const batchSnapshots = snapshots.splice(0, 100);
    const batchDropped = dropped;
    dropped = 0;
    flushing = (async () => {
      try {
        await send(batchEvents, batchSnapshots, batchDropped);
        debug("sent %d events, %d snapshots", batchEvents.length, batchSnapshots.length);
      } catch (error) {
        debug("send failed: %s", error.message);
        if (error.retryable !== false) {
          // Put the batch back (bounded by maxBuffer) and wait before retrying.
          events = batchEvents.concat(events).slice(-opts.maxBuffer);
          dropped += batchDropped;
          backoffUntil = Date.now() + 15_000;
        }
      } finally {
        flushing = null;
      }
    })();
    return flushing;
  }

  const timer = opts.enabled ? setInterval(() => void flush(), opts.flushIntervalMs) : null;
  timer?.unref?.();
  activeAgents.add(flush);

  const ignored = (path) => opts.ignorePaths.some((p) => (p instanceof RegExp ? p.test(path) : path.startsWith(p)));

  // ---- inbound: Express / Connect middleware ----
  function express() {
    return function driftMiddleware(req, res, next) {
      if (!opts.enabled) return next();
      const path = (req.originalUrl || req.url || "").split("?")[0];
      if (ignored(path)) return next();

      const started = process.hrtime.bigint();
      const requestId = headerValue(req.headers) || randomUUID();
      const store = { requestId, logs: [], error: undefined, route: undefined };
      if (opts.setRequestIdHeader && !res.getHeader("x-request-id")) safe(() => res.setHeader("x-request-id", requestId));
      req.drift = { requestId, captureError: (err) => (store.error = err) };

      // Route pattern ("/vouchers/:id") is only known inside the handler, so read it when the
      // response is written, while req.baseUrl/req.route still describe the matched route.
      const captureRoute = () => {
        if (!store.route && req.route?.path) store.route = `${req.baseUrl || ""}${req.route.path}`;
      };
      const originalJson = res.json?.bind(res);
      if (originalJson) {
        res.json = function (body) {
          safe(captureRoute);
          if (res.statusCode < 400) safe(() => pushSnapshot(req.method, store.route || path, res.statusCode, body));
          return originalJson(body);
        };
      }
      const originalEnd = res.end.bind(res);
      res.end = function (...args) {
        safe(captureRoute);
        return originalEnd(...args);
      };

      let reported = false;
      const report = (aborted) => {
        if (reported) return;
        reported = true;
        safe(() => {
          const status = aborted && !res.headersSent ? 0 : res.statusCode;
          const failed = status >= 500 || status === 0 || Boolean(store.error);
          push({
            direction: "inbound",
            method: req.method,
            endpoint: store.route || path,
            status,
            latencyMs: Number((process.hrtime.bigint() - started) / 1_000_000n),
            timestamp: new Date().toISOString(),
            requestId,
            error: failed ? errorInfo(store.error) || (status === 0 ? { type: "Aborted", message: "Client closed the connection before the response" } : undefined) : undefined,
            logs: failed ? store.logs : undefined,
            context: failed ? { query: Object.keys(req.query || {}), userAgent: String(req.headers["user-agent"] || "").slice(0, 200) } : undefined
          });
        });
      };
      res.once("finish", () => report(false));
      res.once("close", () => report(!res.writableFinished));

      storage.run(store, next);
    };
  }

  // ---- inbound: error-handling middleware (place after your routes) ----
  function errorHandler() {
    return function driftErrorHandler(err, req, res, next) {
      if (req.drift) req.drift.captureError(err);
      else {
        const store = storage.getStore();
        if (store) store.error = err;
      }
      next(err);
    };
  }

  // ---- outbound: fetch ----
  function wrapFetch(fetchImpl = globalThis.fetch) {
    return async function driftFetch(input, init) {
      const started = process.hrtime.bigint();
      const url = safe(() => new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url), null);
      const method = String(init?.method || (typeof input === "object" && input?.method) || "GET").toUpperCase();
      const isSelf = url && opts.url && String(url).startsWith(opts.url);
      const traceId = safe(() => headerValue(init?.headers ?? (typeof input === "object" ? input.headers : undefined)), undefined);
      try {
        const response = await fetchImpl(input, init);
        if (url && !isSelf && opts.enabled) {
          if (response.status >= 500) {
            // The supplier's error body is usually what you'd go looking for in logs: keep a
            // masked excerpt. Read from a clone, with a short timeout, never blocking the caller.
            const excerpt = Promise.race([response.clone().text(), new Promise((resolve) => setTimeout(() => resolve(""), 1000).unref?.())]);
            excerpt
              .catch(() => "")
              .then((text) => safe(() => recordOutbound(method, url, response.status, started, undefined, traceId, String(text || "").slice(0, 1500))));
          } else {
            safe(() => recordOutbound(method, url, response.status, started, undefined, traceId));
          }
          if (response.ok && /json/i.test(response.headers.get("content-type") || "") && Math.random() < opts.snapshotSampleRate) {
            response.clone().json().then((body) => pushSnapshot(method, `${url.host}${url.pathname}`, response.status, body)).catch(() => {});
          }
        }
        return response;
      } catch (error) {
        if (url && !isSelf) safe(() => recordOutbound(method, url, 0, started, error, traceId));
        throw error;
      }
    };
  }

  // First configured trace header from a Headers instance, a plain object or an array of pairs.
  function headerValue(headers) {
    if (!headers) return undefined;
    for (const name of opts.traceHeaders) {
      let value;
      if (typeof headers.get === "function") value = headers.get(name);
      else if (Array.isArray(headers)) value = headers.find(([k]) => String(k).toLowerCase() === name)?.[1];
      else value = Object.entries(headers).find(([k]) => k.toLowerCase() === name)?.[1];
      if (value) return String(Array.isArray(value) ? value[0] : value).slice(0, 200);
    }
    return undefined;
  }

  // ---- outbound: axios ----
  function instrumentAxios(instance) {
    instance.interceptors.request.use((config) => {
      config.__driftStart = process.hrtime.bigint();
      return config;
    });
    const done = (config, status, error) =>
      safe(() => {
        if (!config?.__driftStart) return;
        const url = new URL(config.url, config.baseURL || undefined);
        if (opts.url && String(url).startsWith(opts.url)) return;
        recordOutbound(String(config.method || "GET").toUpperCase(), url, status, config.__driftStart, error);
      });
    instance.interceptors.response.use(
      (response) => {
        done(response.config, response.status);
        return response;
      },
      (error) => {
        done(error.config, error.response?.status ?? 0, error.response && error.response.status < 500 ? undefined : error);
        return Promise.reject(error);
      }
    );
    return instance;
  }

  function recordOutbound(method, url, status, started, error, traceId, bodyExcerpt) {
    const store = storage.getStore();
    const failed = status >= 500 || status === 0 || Boolean(error);
    const upstreamMessage = status
      ? `Upstream ${url.host} responded HTTP ${status}${bodyExcerpt ? `: ${bodyExcerpt.replace(/\s+/g, " ").slice(0, 300)}` : ""}`
      : `No response from ${url.host}`;
    push({
      direction: "outbound",
      method,
      endpoint: url.pathname,
      target: url.host,
      status,
      latencyMs: Number((process.hrtime.bigint() - started) / 1_000_000n),
      timestamp: new Date().toISOString(),
      requestId: traceId || store?.requestId,
      error: failed ? errorInfo(error) || { type: "UpstreamError", message: upstreamMessage } : undefined,
      logs: failed && store ? store.logs.slice() : undefined,
      context: failed && bodyExcerpt ? { upstreamResponse: bodyExcerpt } : undefined
    });
  }

  // ---- Next.js (App Router) ----
  // instrumentation.ts:  export const onRequestError = (...args) => drift.onRequestError(...args)
  // Reports exceptions thrown in route handlers, server components and server actions.
  function onRequestError(err, request, context) {
    safe(() => {
      const headers = request?.headers ?? {};
      push({
        direction: "inbound",
        method: String(request?.method || "GET").toUpperCase(),
        endpoint: context?.routePath || String(request?.path || "/").split("?")[0],
        status: 500,
        latencyMs: 0,
        timestamp: new Date().toISOString(),
        requestId: headerValue(headers),
        error: errorInfo(err),
        logs: storage.getStore()?.logs.slice(),
        context: { routeType: context?.routeType, routerKind: context?.routerKind, digest: err?.digest }
      });
    });
  }

  // Optional per-route wrapper for App Router handlers: status/latency for that route and the
  // log lines printed while it ran (attached only if it fails).
  //   export const POST = drift.route(async (request) => { ... })
  function route(handler) {
    return async function driftRoute(request, ctx) {
      if (!opts.enabled) return handler(request, ctx);
      const started = process.hrtime.bigint();
      const url = safe(() => new URL(request.url), null);
      const store = { requestId: headerValue(request.headers) || randomUUID(), logs: [], error: undefined };
      const params = await safe(() => ctx?.params, undefined);
      // "/api/bookings/BK123/cancel" + { ref: "BK123" } → "/api/bookings/:ref/cancel"
      const pattern = safe(() => {
        let path = url.pathname;
        for (const [name, value] of Object.entries(params || {})) {
          for (const v of [].concat(value)) path = path.split("/").map((seg) => (seg === encodeURIComponent(String(v)) ? `:${name}` : seg)).join("/");
        }
        return path;
      }, url?.pathname || "/");

      return storage.run(store, async () => {
        const finish = (status, error) =>
          safe(() => {
            const failed = status >= 500 || Boolean(error);
            push({
              direction: "inbound",
              method: request.method,
              endpoint: pattern,
              status,
              latencyMs: Number((process.hrtime.bigint() - started) / 1_000_000n),
              timestamp: new Date().toISOString(),
              requestId: store.requestId,
              error: failed ? errorInfo(error || store.error) : undefined,
              logs: failed ? store.logs : undefined
            });
          });
        try {
          const response = await handler(request, ctx);
          finish(response?.status ?? 200);
          if (response?.ok && /json/i.test(response.headers?.get("content-type") || "") && Math.random() < opts.snapshotSampleRate) {
            response.clone().json().then((body) => pushSnapshot(request.method, pattern, response.status, body)).catch(() => {});
          }
          return response;
        } catch (error) {
          finish(500, error);
          throw error;
        }
      });
    };
  }

  // Failures seen in the user's browser (timeouts, network errors), forwarded by your own
  // server route so the API key never reaches the browser:
  //   app/api/drift/route.ts:  export const POST = drift.browserHandler();
  //   browser:                 navigator.sendBeacon("/api/drift", JSON.stringify({ events: [...] }))
  function browserHandler({ maxEvents = 20 } = {}) {
    return async function driftBrowserRoute(request) {
      const body = await safe(() => request.json(), Promise.resolve(null)).catch(() => null);
      const list = Array.isArray(body?.events) ? body.events.slice(0, maxEvents) : [];
      for (const e of list) {
        safe(() => {
          const status = Number.isInteger(e.status) && e.status >= 0 && e.status <= 599 ? e.status : 0;
          push({
            direction: "client",
            method: String(e.method || "GET").toUpperCase().slice(0, 10),
            endpoint: String(e.endpoint || "/").split("?")[0].slice(0, 500),
            status,
            latencyMs: Math.max(0, Math.min(Number(e.durationMs) || 0, 600_000)),
            timestamp: new Date().toISOString(),
            requestId: e.traceId ? String(e.traceId).slice(0, 200) : undefined,
            error: {
              type: String(e.code || (status ? `HTTP_${status}` : "NETWORK_ERROR")).slice(0, 100),
              message: String(
                e.message ||
                  (status
                    ? `HTTP ${status} in the browser`
                    : /timeout/i.test(String(e.code))
                      ? `Timed out in the browser${e.durationMs ? ` after ${Math.round(e.durationMs)} ms` : ""}`
                      : "Network error in the browser (offline, DNS or CORS)")
              ).slice(0, 500)
            },
            context: { page: e.page ? String(e.page).split("?")[0].slice(0, 300) : undefined, userAgent: String(request.headers?.get?.("user-agent") || "").slice(0, 200) }
          });
        });
      }
      return new Response(null, { status: 204 });
    };
  }

  // ---- manual ----
  function captureError(err, context = {}) {
    const store = storage.getStore();
    if (store) {
      store.error = err;
      return;
    }
    // Outside a request (cron job, queue consumer): report as its own event.
    push({
      direction: "inbound",
      method: context.method || "JOB",
      endpoint: context.endpoint || context.name || "background",
      status: 500,
      latencyMs: 0,
      timestamp: new Date().toISOString(),
      error: errorInfo(err),
      context
    });
  }

  async function close() {
    if (timer) clearInterval(timer);
    activeAgents.delete(flush);
    backoffUntil = 0;
    await flush();
  }

  return {
    express,
    errorHandler,
    wrapFetch,
    instrumentAxios,
    route,
    onRequestError,
    browserHandler,
    captureError,
    flush,
    close,
    get enabled() {
      return opts.enabled;
    }
  };
}

const originalFetch = globalThis.fetch;

// Best effort: send what's buffered when the process is about to exit.
process.once("beforeExit", () => {
  for (const flush of activeAgents) void flush();
});

module.exports = { createDriftAgent, maskShape, redact };
module.exports.default = module.exports;
