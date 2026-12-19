
import "dotenv/config";

function list(value: string | undefined, fallback: string[]): string[] {
  const items = (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

  return items.length ? items : fallback;
}

function number(value: string | undefined, fallback: number): number {
  const parsed = Number(value);

  return value !== undefined && value !== "" && Number.isFinite(parsed)
    ? parsed
    : fallback;
}

function oneOf<T extends string>(
  value: string | undefined,
  allowed: readonly T[],
  fallback: T
): T {
  return allowed.includes(value as T) ? (value as T) : fallback;
}

export const config = {
  port: number(process.env.PORT, 4000),
  logLevel: process.env.LOG_LEVEL ?? "info",
  databaseUrl: process.env.DATABASE_URL ?? "",
  pgPoolMax: number(process.env.PG_POOL_MAX, 10),

  // Upper bound for one multi-row INSERT during ingestion.
  pgMaxStatementBytes: number(process.env.PG_MAX_STATEMENT_BYTES, 1_000_000),

  corsOrigins: list(process.env.CORS_ORIGINS, ["http://localhost:5173"]),
  maxBodySize: process.env.MAX_BODY_SIZE ?? "5mb",
  rateLimitPerMinute: number(process.env.RATE_LIMIT_PER_MINUTE, 30),

  // Redis: queue + caches.
  redisUrl: process.env.REDIS_URL ?? "",
  redisPrefix: process.env.REDIS_PREFIX ?? "drift",
  embeddedWorker: process.env.EMBEDDED_WORKER !== "false",

  // --- LLM gateway: Ollama ---
  ollamaBaseUrl: process.env.OLLAMA_BASE_URL ?? "http://localhost:11434",

  chatModel: process.env.OLLAMA_CHAT_MODEL ?? "llama3.2",

  // Used for high-severity diagnoses.
  strongChatModel: process.env.OLLAMA_STRONG_MODEL ?? "",

  embeddingModel:
    process.env.OLLAMA_EMBEDDING_MODEL ?? "nomic-embed-text",

  llmTimeoutMs: number(process.env.LLM_TIMEOUT_MS, 120_000),

  // 0 = unlimited local token tracking.
  dailyTokenBudget: number(process.env.DAILY_TOKEN_BUDGET, 0),

  breakerThreshold: number(process.env.LLM_BREAKER_THRESHOLD, 5),
  breakerCooldownMs: number(process.env.LLM_BREAKER_COOLDOWN_MS, 60_000),
  embeddingCacheTtlHours: number(process.env.EMBEDDING_CACHE_TTL_HOURS, 168),

  // --- Retrieval ---
  retrievalMode: oneOf(
    process.env.RETRIEVAL_MODE,
    ["hybrid", "vector", "keyword"] as const,
    "hybrid"
  ),

  rerank: oneOf(
    process.env.RERANK,
    ["llm", "none"] as const,
    "llm"
  ),

  rerankCandidates: number(process.env.RERANK_CANDIDATES, 20),
  semanticCacheThreshold: number(process.env.SEMANTIC_CACHE_THRESHOLD, 0.95),
  semanticCacheTtlHours: number(process.env.SEMANTIC_CACHE_TTL_HOURS, 24),

  // --- Snapshots ---
  referenceEnvironment: process.env.REFERENCE_ENVIRONMENT || undefined,
  ingestApiKey: process.env.INGEST_API_KEY ?? "",
  storeSnapshotBodies: process.env.STORE_SNAPSHOT_BODIES === "true",
  snapshotConcurrency: number(process.env.SNAPSHOT_CONCURRENCY, 4),
  snapshotMaxPending: number(process.env.SNAPSHOT_MAX_PENDING, 500),

  // --- Retention ---
  snapshotRetentionDays: number(process.env.SNAPSHOT_RETENTION_DAYS, 90),
  askLogRetentionDays: number(process.env.ASK_LOG_RETENTION_DAYS, 180),

  monitorRunRetentionDays: number(process.env.MONITOR_RUN_RETENTION_DAYS, 30),

  // --- Auth ---
  // Behind nginx / a load balancer, so req.ip and secure cookies use X-Forwarded-*.
  trustProxy: number(process.env.TRUST_PROXY, 1),
  sessionTtlHours: number(process.env.SESSION_TTL_HOURS, 24 * 7),
  cookieSecure: process.env.COOKIE_SECURE
    ? process.env.COOKIE_SECURE === "true"
    : process.env.NODE_ENV === "production",
  loginAttemptsPer15Min: number(process.env.LOGIN_ATTEMPTS_PER_15_MIN, 10),
  // 32-byte key (hex or base64) that encrypts monitor auth headers and webhook URLs at rest.
  // Empty in dev = a key derived from DATABASE_URL (logged as a warning). Set it in production.
  secretsKey: process.env.SECRETS_KEY ?? "",
  // Link target in emails / Slack messages.
  appBaseUrl: (process.env.APP_BASE_URL ?? "http://localhost:5173").replace(/\/$/, ""),

  // --- Monitors (scheduled checks) ---
  monitorConcurrency: number(process.env.MONITOR_CONCURRENCY, 4),
  monitorMinIntervalSeconds: number(process.env.MONITOR_MIN_INTERVAL_SECONDS, 30),
  monitorMaxResponseBytes: number(process.env.MONITOR_MAX_RESPONSE_BYTES, 5_000_000),
  // SSRF guard: monitors can't call private/loopback addresses unless this is true.
  // Cloud metadata addresses (169.254.0.0/16) are always blocked.
  monitorAllowPrivateNetworks: process.env.MONITOR_ALLOW_PRIVATE_NETWORKS === "true",

  // --- Live traffic (SDK) ---
  // An open issue is resolved when the endpoint has served successful requests and the error
  // hasn't happened for this long.
  issueResolveAfterMinutes: number(process.env.ISSUE_RESOLVE_AFTER_MINUTES, 15),
  ingestMaxEvents: number(process.env.INGEST_MAX_EVENTS, 1000),
  statsRetentionDays: number(process.env.STATS_RETENTION_DAYS, 14),
  issueEventRetentionDays: number(process.env.ISSUE_EVENT_RETENTION_DAYS, 30),

  // --- Alerts ---
  smtp: {
    host: process.env.SMTP_HOST ?? "",
    port: number(process.env.SMTP_PORT, 587),
    secure: process.env.SMTP_SECURE === "true",
    user: process.env.SMTP_USER ?? "",
    pass: process.env.SMTP_PASS ?? "",
    from: process.env.SMTP_FROM ?? "API Drift Detective <alerts@localhost>"
  },

  // --- Observability ---
  langfuse: {
    publicKey: process.env.LANGFUSE_PUBLIC_KEY ?? "",
    secretKey: process.env.LANGFUSE_SECRET_KEY ?? "",
    baseUrl:
      process.env.LANGFUSE_BASEURL ?? "https://cloud.langfuse.com"
  }
};

// Legacy compatibility only. Ollama does not require an OpenAI API key.
export const hasOpenAiKey = false;
