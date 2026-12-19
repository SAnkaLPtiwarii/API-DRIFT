import client from "prom-client";

// Prometheus metrics served at GET /metrics.
export const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry, prefix: "drift_" });

export const httpDuration = new client.Histogram({
  name: "drift_http_request_duration_seconds",
  help: "HTTP request duration",
  labelNames: ["method", "route", "status"],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [registry]
});

export const llmRequests = new client.Counter({
  name: "drift_llm_requests_total",
  help: "LLM and embedding API calls",
  labelNames: ["operation", "model", "outcome"],
  registers: [registry]
});

export const llmTokens = new client.Counter({
  name: "drift_llm_tokens_total",
  help: "Tokens consumed (cost driver)",
  labelNames: ["operation", "model", "kind"],
  registers: [registry]
});

export const llmLatency = new client.Histogram({
  name: "drift_llm_latency_seconds",
  help: "LLM and embedding API latency",
  labelNames: ["operation", "model"],
  buckets: [0.1, 0.25, 0.5, 1, 2, 4, 8, 16, 32],
  registers: [registry]
});

export const cacheEvents = new client.Counter({
  name: "drift_cache_events_total",
  help: "Cache hits and misses",
  labelNames: ["cache", "result"],
  registers: [registry]
});

export const retrievalLatency = new client.Histogram({
  name: "drift_retrieval_latency_seconds",
  help: "Knowledge retrieval latency including re-ranking",
  labelNames: ["mode", "reranked"],
  buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 4, 8],
  registers: [registry]
});

export const snapshotOutcomes = new client.Counter({
  name: "drift_snapshot_outcomes_total",
  help: "Processed snapshots by outcome",
  labelNames: ["outcome"],
  registers: [registry]
});

export const monitorChecks = new client.Counter({
  name: "drift_monitor_checks_total",
  help: "Scheduled monitor checks per environment",
  labelNames: ["outcome"],
  registers: [registry]
});

export const monitorLatency = new client.Histogram({
  name: "drift_monitor_response_seconds",
  help: "Response time of monitored APIs",
  labelNames: ["service", "environment"],
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 4, 8, 16],
  registers: [registry]
});

export const alertDeliveries = new client.Counter({
  name: "drift_alert_deliveries_total",
  help: "Alert deliveries by channel type and outcome",
  labelNames: ["channel", "outcome"],
  registers: [registry]
});
