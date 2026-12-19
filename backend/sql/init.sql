-- Idempotent: runs on first container start and again on every backend start (see ensureSchema in src/db.ts).
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS knowledge_chunks (
  id BIGSERIAL PRIMARY KEY,
  content TEXT NOT NULL,
  source TEXT NOT NULL,
  service TEXT,
  environment TEXT,
  embedding VECTOR(768) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- content_hash makes re-ingestion idempotent; origin groups chunks by ingest run so stale ones can be pruned.
ALTER TABLE knowledge_chunks ADD COLUMN IF NOT EXISTS content_hash TEXT;
ALTER TABLE knowledge_chunks ADD COLUMN IF NOT EXISTS origin TEXT;

CREATE INDEX IF NOT EXISTS knowledge_chunks_embedding_idx
ON knowledge_chunks USING hnsw (embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS knowledge_chunks_service_idx
ON knowledge_chunks (service);

CREATE UNIQUE INDEX IF NOT EXISTS knowledge_chunks_content_hash_idx
ON knowledge_chunks (content_hash);

CREATE INDEX IF NOT EXISTS knowledge_chunks_origin_idx
ON knowledge_chunks (origin);

-- One row per distinct response shape per endpoint/environment/status.
-- Repeat sightings of the same shape only bump seen_count/last_seen_at.
CREATE TABLE IF NOT EXISTS api_snapshots (
  id BIGSERIAL PRIMARY KEY,
  service TEXT NOT NULL,
  environment TEXT NOT NULL,
  method TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  status INT NOT NULL,
  body JSONB,
  shape JSONB NOT NULL,
  shape_hash TEXT NOT NULL,
  seen_count INT NOT NULL DEFAULT 1,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS api_snapshots_lookup_idx
ON api_snapshots (service, method, endpoint, status, environment, id DESC);

CREATE TABLE IF NOT EXISTS investigations (
  id BIGSERIAL PRIMARY KEY,
  kind TEXT NOT NULL, -- 'manual' | 'snapshot'
  service TEXT NOT NULL,
  method TEXT,
  endpoint TEXT NOT NULL,
  baseline_environment TEXT NOT NULL,
  current_environment TEXT NOT NULL,
  baseline_snapshot_id BIGINT REFERENCES api_snapshots(id) ON DELETE SET NULL,
  current_snapshot_id BIGINT REFERENCES api_snapshots(id) ON DELETE SET NULL,
  baseline_shape_hash TEXT,
  current_shape_hash TEXT,
  drift JSONB NOT NULL,
  diagnosis JSONB NOT NULL,
  retrieved_sources JSONB NOT NULL DEFAULT '[]',
  max_severity TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS investigations_recent_idx
ON investigations (service, created_at DESC);

CREATE INDEX IF NOT EXISTS investigations_dedupe_idx
ON investigations (service, method, endpoint, baseline_shape_hash, current_shape_hash);

-- Full-text search for hybrid retrieval. camelCase and punctuation are split so identifiers and
-- URL paths match plain words ("getFlightSeachList" ~ "flight search"); the raw text is indexed too.
ALTER TABLE knowledge_chunks ADD COLUMN IF NOT EXISTS content_tsv tsvector
GENERATED ALWAYS AS (
  to_tsvector('simple', content) ||
  to_tsvector('simple', regexp_replace(regexp_replace(content, '([a-z0-9])([A-Z])', '\1 \2', 'g'), '[^A-Za-z0-9]+', ' ', 'g'))
) STORED;

CREATE INDEX IF NOT EXISTS knowledge_chunks_tsv_idx
ON knowledge_chunks USING gin (content_tsv);

-- Used to invalidate the semantic cache whenever new knowledge is indexed.
CREATE INDEX IF NOT EXISTS knowledge_chunks_created_idx
ON knowledge_chunks (created_at DESC);

ALTER TABLE investigations ADD COLUMN IF NOT EXISTS trace_id TEXT;

-- Every /api/ask call. Rows with an embedding double as the semantic cache.
CREATE TABLE IF NOT EXISTS ask_log (
  id BIGSERIAL PRIMARY KEY,
  question TEXT NOT NULL,
  service TEXT,
  embedding VECTOR(768),
  answer TEXT NOT NULL,
  citations JSONB NOT NULL DEFAULT '[]',
  retrieved_sources JSONB NOT NULL DEFAULT '[]',
  cached_from BIGINT REFERENCES ask_log(id) ON DELETE SET NULL,
  trace_id TEXT,
  latency_ms INT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ask_log_embedding_idx
ON ask_log USING hnsw (embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS ask_log_created_idx
ON ask_log (created_at DESC);

-- 👍 / 👎 on answers and investigations; also sent to Langfuse as a score.
CREATE TABLE IF NOT EXISTS feedback (
  id BIGSERIAL PRIMARY KEY,
  target_type TEXT NOT NULL CHECK (target_type IN ('ask', 'investigation')),
  target_id BIGINT NOT NULL,
  rating SMALLINT NOT NULL CHECK (rating IN (-1, 1)),
  comment TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS feedback_target_idx
ON feedback (target_type, target_id);

-- ============================================================================
-- Auth: users + server-side sessions (cookie holds a random token; only its SHA-256 is stored).
-- ============================================================================
CREATE TABLE IF NOT EXISTS users (
  id BIGSERIAL PRIMARY KEY,
  email TEXT NOT NULL,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'viewer' CHECK (role IN ('admin', 'viewer')),
  -- In-app notifications with id above this are unread for the user.
  last_read_notification_id BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_login_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS users_email_idx ON users (lower(email));

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf_token TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  user_agent TEXT,
  ip TEXT
);

CREATE INDEX IF NOT EXISTS sessions_expires_idx ON sessions (expires_at);

-- ============================================================================
-- Monitors: APIs the platform calls on a schedule in every environment.
-- ============================================================================
CREATE TABLE IF NOT EXISTS monitors (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  service TEXT NOT NULL,
  method TEXT NOT NULL DEFAULT 'GET',
  path TEXT NOT NULL,
  environments JSONB NOT NULL,          -- [{ "name": "dev", "baseUrl": "https://dev.example.com" }, ...]
  baseline_environment TEXT NOT NULL,
  headers_encrypted TEXT,               -- AES-256-GCM encrypted JSON object
  request_body JSONB,
  interval_seconds INT NOT NULL DEFAULT 300,
  timeout_ms INT NOT NULL DEFAULT 10000,
  slow_ms INT,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  last_run_at TIMESTAMPTZ,
  last_status TEXT,                     -- ok | drift | failing | error
  running_since TIMESTAMPTZ,            -- overlap guard: a run in progress
  created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS monitor_runs (
  id BIGSERIAL PRIMARY KEY,
  monitor_id BIGINT NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
  environment TEXT NOT NULL,
  ok BOOLEAN NOT NULL,
  status_code INT,
  latency_ms INT,
  error TEXT,
  outcome TEXT,                         -- snapshot outcome: unchanged | no_baseline | known_drift | investigated | skipped
  investigation_id BIGINT REFERENCES investigations(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS monitor_runs_lookup_idx ON monitor_runs (monitor_id, environment, id DESC);
CREATE INDEX IF NOT EXISTS monitor_runs_created_idx ON monitor_runs (created_at);

-- ============================================================================
-- Notifications (in-app feed) and alert channels (email / Slack / webhook).
-- ============================================================================
CREATE TABLE IF NOT EXISTS notifications (
  id BIGSERIAL PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('drift', 'failure', 'recovered')),
  severity TEXT NOT NULL,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  service TEXT,
  method TEXT,
  endpoint TEXT,
  environment TEXT,
  monitor_id BIGINT REFERENCES monitors(id) ON DELETE SET NULL,
  investigation_id BIGINT REFERENCES investigations(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS notifications_created_idx ON notifications (id DESC);

CREATE TABLE IF NOT EXISTS alert_channels (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('email', 'slack', 'webhook')),
  target_encrypted TEXT NOT NULL,       -- email address(es) or webhook URL, encrypted
  target_hint TEXT NOT NULL,            -- masked form shown in the UI
  min_severity TEXT NOT NULL DEFAULT 'medium' CHECK (min_severity IN ('high', 'medium', 'low')),
  services TEXT[],                      -- NULL = all services
  notify_failures BOOLEAN NOT NULL DEFAULT TRUE,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  last_error TEXT,
  last_sent_at TIMESTAMPTZ,
  created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================================
-- Live traffic from the SDK: API keys, per-minute endpoint stats, grouped failures ("issues").
-- ============================================================================
CREATE TABLE IF NOT EXISTS api_keys (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,         -- SHA-256 of the key; the key itself is shown once
  key_prefix TEXT NOT NULL,              -- first characters, to recognise it in the UI
  created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ
);

-- One row per endpoint per minute. Requests themselves are not stored.
CREATE TABLE IF NOT EXISTS endpoint_stats (
  service TEXT NOT NULL,
  environment TEXT NOT NULL,
  direction TEXT NOT NULL,               -- inbound (your API) | outbound (APIs your service calls)
  method TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  bucket TIMESTAMPTZ NOT NULL,
  total INT NOT NULL DEFAULT 0,
  failures INT NOT NULL DEFAULT 0,       -- 5xx, network errors, thrown exceptions
  client_errors INT NOT NULL DEFAULT 0,  -- 4xx
  latency_sum BIGINT NOT NULL DEFAULT 0,
  latency_max INT NOT NULL DEFAULT 0,
  PRIMARY KEY (service, environment, direction, method, endpoint, bucket)
);

CREATE INDEX IF NOT EXISTS endpoint_stats_bucket_idx ON endpoint_stats (bucket);

-- Failures grouped by endpoint + status + error, so 10,000 identical 500s are one issue.
CREATE TABLE IF NOT EXISTS issues (
  id BIGSERIAL PRIMARY KEY,
  fingerprint TEXT NOT NULL UNIQUE,
  service TEXT NOT NULL,
  environment TEXT NOT NULL,
  direction TEXT NOT NULL,
  method TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  status_code INT,
  error_type TEXT,
  message TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'resolved')),
  occurrences BIGINT NOT NULL DEFAULT 0,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ,
  last_request_id TEXT
);

CREATE INDEX IF NOT EXISTS issues_state_idx ON issues (state, last_seen_at DESC);

-- A few captured occurrences per issue: error, stack, and the log lines printed during the request.
CREATE TABLE IF NOT EXISTS issue_events (
  id BIGSERIAL PRIMARY KEY,
  issue_id BIGINT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  occurred_at TIMESTAMPTZ NOT NULL,
  request_id TEXT,
  status_code INT,
  latency_ms INT,
  message TEXT,
  stack TEXT,
  logs JSONB NOT NULL DEFAULT '[]',
  context JSONB NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS issue_events_issue_idx ON issue_events (issue_id, id DESC);
CREATE INDEX IF NOT EXISTS issue_events_occurred_idx ON issue_events (occurred_at);

ALTER TABLE notifications ADD COLUMN IF NOT EXISTS issue_id BIGINT REFERENCES issues(id) ON DELETE SET NULL;
