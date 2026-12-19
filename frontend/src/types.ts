export type Severity = "high" | "medium" | "low";

export type User = { id: number; email: string; name: string; role: "admin" | "viewer"; createdAt?: string; lastLoginAt?: string | null };

export type Drift = {
  path: string;
  type: "added" | "removed" | "type_changed" | "value_changed";
  baseline?: unknown;
  current?: unknown;
  severity: Severity;
};

export type Diagnosis = {
  summary: string;
  likelyCauses: Array<{ cause: string; evidence: string[]; confidence: Severity }>;
  suggestedTests: string[];
  unknowns: string[];
  mode: "llm" | "rules";
  model?: string;
};

export type SourceRef = { source: string; similarity?: number; keywordRank?: number; score?: number; reranked?: boolean };

export type InvestigationResult = {
  id: number | null;
  kind: "manual" | "snapshot";
  endpoint: string;
  method: string | null;
  service: string;
  baselineEnvironment: string;
  currentEnvironment: string;
  createdAt?: string;
  drift: Drift[];
  diagnosis: Diagnosis;
  retrievedSources: SourceRef[];
  metadata: { aiEnabled: boolean; ragEnabled: boolean };
};

export type InvestigationSummary = {
  id: number;
  kind: "manual" | "snapshot";
  service: string;
  method: string | null;
  endpoint: string;
  baselineEnvironment: string;
  currentEnvironment: string;
  maxSeverity: Severity | "none";
  driftCount: number;
  summary: string;
  mode: string;
  createdAt: string;
};

export type TrackedEndpoint = {
  service: string;
  environment: string;
  method: string;
  endpoint: string;
  status: number;
  shapes: number;
  seenCount: number;
  lastSeenAt: string;
};

export type AskResult = {
  id: number;
  answer: string;
  citations: string[];
  retrievedSources: SourceRef[];
  cached: { fromId: number; similarity: number } | null;
  latencyMs: number;
};

export type Health = {
  database: string;
  aiEnabled: boolean;
  llm: { available: boolean; reason: string | null; tokensToday: number; dailyTokenBudget: number | null; models: { chat: string; strong: string } };
  queue: { mode: string; waiting?: number; active?: number; failed?: number };
  cache: string;
  retrieval: { mode: string; rerank: string };
  observability: string;
};

export type MonitorEnvironment = { name: string; baseUrl: string };

export type EnvRun = {
  environment: string;
  ok: boolean;
  statusCode: number | null;
  latencyMs: number | null;
  error: string | null;
  outcome: string | null;
  investigationId: number | null;
  checkedAt: string;
};

export type Monitor = {
  id: number;
  name: string;
  service: string;
  method: string;
  path: string;
  environments: MonitorEnvironment[];
  baselineEnvironment: string;
  headerNames: Record<string, string[]>;
  requestBody: unknown;
  intervalSeconds: number;
  timeoutMs: number;
  slowMs: number | null;
  enabled: boolean;
  lastRunAt: string | null;
  lastStatus: "ok" | "drift" | "failing" | "error" | null;
  createdAt: string;
  updatedAt: string;
  latest: EnvRun[];
};

export type MonitorDetail = Monitor & {
  runs: Array<EnvRun & { id: number }>;
  stats24h: Array<{ environment: string; checks: number; okChecks: number; avgLatencyMs: number | null; p95LatencyMs: number | null }>;
  notifications: Array<{ id: number; kind: NotificationKind; severity: string; title: string; environment: string | null; investigationId: number | null; createdAt: string }>;
};

export type NotificationKind = "drift" | "failure" | "recovered";

export type AppNotification = {
  id: number;
  kind: NotificationKind;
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
  read?: boolean;
};

export type AlertChannel = {
  id: number;
  name: string;
  type: "email" | "slack" | "webhook";
  targetHint: string;
  minSeverity: Severity;
  services: string[] | null;
  notifyFailures: boolean;
  enabled: boolean;
  lastError: string | null;
  lastSentAt: string | null;
  createdAt: string;
};

export type Overview = {
  monitors: { total: number; enabled: number; ok: number; drift: number; failing: number; pending: number };
  alerts24h: Partial<Record<NotificationKind, number>>;
  investigations7d: Partial<Record<Severity | "none", number>>;
  daily: Array<{ day: string; drift: number; failure: number }>;
  recent: Array<{ id: number; kind: NotificationKind; severity: string; title: string; service: string | null; environment: string | null; monitorId: number | null; investigationId: number | null; issueId: number | null; createdAt: string }>;
  trackedEndpoints: number;
  issues: { open: number; openOccurrences: number };
  openIssues: Array<{ id: number; service: string; environment: string; direction: string; method: string; endpoint: string; statusCode: number | null; message: string; occurrences: number; lastSeenAt: string }>;
  traffic1h: { total: number; failures: number };
};

export type Issue = {
  id: number;
  service: string;
  environment: string;
  direction: "inbound" | "outbound" | "client";
  method: string;
  endpoint: string;
  statusCode: number | null;
  errorType: string | null;
  message: string;
  state: "open" | "resolved";
  occurrences: number;
  firstSeenAt: string;
  lastSeenAt: string;
  resolvedAt: string | null;
  lastRequestId: string | null;
};

export type IssueEvent = {
  id: number;
  occurredAt: string;
  requestId: string | null;
  statusCode: number | null;
  latencyMs: number | null;
  message: string | null;
  stack: string | null;
  logs: Array<{ level: string; message: string; ts?: string }>;
  context: Record<string, unknown>;
};

export type IssueDetail = Issue & { events: IssueEvent[]; series: Array<{ bucket: string; total: number; failures: number }> };

export type TrafficEndpoint = {
  service: string;
  environment: string;
  direction: "inbound" | "outbound" | "client";
  method: string;
  endpoint: string;
  total: number;
  failures: number;
  clientErrors: number;
  avgLatencyMs: number | null;
  maxLatencyMs: number | null;
  lastSeenAt: string;
  openIssues: number;
};

export type ApiKey = { id: number; name: string; prefix: string; createdAt: string; lastUsedAt: string | null; revokedAt: string | null };
