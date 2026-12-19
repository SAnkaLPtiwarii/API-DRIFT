README
 · MD
API Drift Detective

CI

Detects when an API's response structure changes between environments or releases, explains the likely cause with an LLM, and grounds that explanation in your own docs, API specs and code through hybrid RAG (vector + keyword search with re-ranking).

Dashboard

Run it in 2 minutes: cp backend/.env.example backend/.env && docker compose up -d --build, then open http://localhost:8080.

Drift detection: compares every environment (dev, UAT, prod) against the baseline and the previous release, and tells you what changed and why.
Failing requests, no log digging: add the small SDK (sdk/node) to a backend and every failing request shows up under Issues with its error, stack trace, request id and logs. One alert per new problem, another when it recovers.
Scheduled monitors with alerts: add an endpoint once; the platform checks it on a schedule and alerts you by live pop-up, notification bell, email, Slack or webhook.

Built for production traffic: durable Redis queue with scalable workers, caching at every expensive step, an LLM gateway with circuit breaker and token budget, Prometheus metrics, LLM tracing, a RAG evaluation harness, Docker and CI.

Status: tested end to end against Postgres + pgvector, Redis, a stubbed OpenAI server, fake dev/UAT APIs and an SMTP sink. Includes sign-in with roles. Before production: set SECRETS_KEY, serve over HTTPS and run the eval with real embeddings. See Production readiness.

Contents
What it does
Architecture
Quick start
Features in depth
Scaling
Observability
Evaluating RAG quality
Configuration
API reference
Project structure
Testing
Security & privacy
Production readiness
What it does

A backend team changes a response: id becomes a string, fare moves into fareDetails, status starts returning null. The backend's tests pass, but a frontend or partner integration breaks in UAT or production.

Step	What happens
Watch	Monitors call each API in every environment on a schedule (BullMQ job schedulers, so each check runs once even with many workers). Non-2xx responses, timeouts and unreachable hosts count as failures.
Detect	Every response is reduced to its shape (keys and types, never values) and compared with the baseline environment and with the previous release. Services can also push sampled responses to POST /api/snapshots.
Alert	New drift (once per distinct change) and failures (when an API starts failing and when it recovers) go to the in-app feed, live toasts, email, Slack and webhooks.
Retrieve	Hybrid search over a knowledge base built from your docs, Swagger spec, Express route maps and (optionally) controller code.
Diagnose	An LLM receives the drift plus the retrieved context and returns a summary, likely causes with confidence, suggested tests and unknowns. High-severity drift can go to a stronger model.
Remember	Each distinct change is diagnosed once and saved. Users rate results 👍/👎.
Ask	Developers ask plain-English questions ("which controller handles flight search?") and get cited answers, with a semantic cache for repeat questions.

If the AI provider is down, over budget or not configured, everything keeps working: rule-based diagnosis plus keyword search.

Architecture
 Your services                               ┌─────────────────────── API (Express, N processes) ──────────────────────┐
   sampled, masked responses ──POST────────▶ │ /api/snapshots ── validate (depth-capped) ──▶ BullMQ enqueue ──▶ 202     │
                                             │ /api/investigations   /api/ask   /api/feedback   /metrics   /api/health   │
 Browser (React UI) ───────────────────────▶ │ rate limit · request id · JSON logs · latency histograms                 │
                                             └───────────────┬─────────────────────────────┬────────────────────────────┘
                                                             │                             │
                                               ┌─────────────▼─────────────┐   ┌───────────▼────────────────────────────┐
                                               │ Redis                     │   │ Workers (M processes, scale separately)│
                                               │ · snapshot queue (BullMQ) │◀──│ normalise endpoint → shape → hash      │
                                               │ · embedding cache         │   │ → compare to baseline → dedupe         │
                                               │ · daily token counter     │   │ → RAG → LLM diagnosis → save           │
                                               │ · retention scheduler     │   │ retries with backoff · daily retention │
                                               └───────────────────────────┘   └───────────┬────────────────────────────┘
                                                                                           │
   ┌────────────────────────────── LLM gateway (llm.ts) ──────────────────────────────┐    │
   │ circuit breaker · daily token budget · model routing · timeouts/retries          │◀───┤
   │ embedding cache · token/latency metrics · Langfuse generations                   │    │
   └───────────────┬──────────────────────────────────────────────────────────────────┘    │
                   ▼                                                                       ▼
            OpenAI (chat + embeddings)                         PostgreSQL 16 + pgvector
                                                               knowledge_chunks (HNSW + GIN full-text)
 npm run ingest ── chunk + redact ─────────────────────────▶   api_snapshots · investigations
 npm run eval   ── golden questions → hit@k / MRR / judge      ask_log (semantic cache) · feedback

Request flow for a snapshot. The API validates and enqueues it in about 1 ms, then returns 202. A worker normalises /orders/12345?x=1 → /orders/:id and reduces the body to its shape. If the shape is new, the worker compares it with the baseline. If this pair of shapes hasn't been diagnosed before, it runs hybrid retrieval → re-rank → LLM diagnosis and saves an investigation, with the Langfuse trace id attached.

Tech stack
Layer	Technology
Frontend	React 18, Vite 6, TypeScript, served by Nginx in Docker
API & workers	Node.js 20, Express 4, TypeScript (ESM), Zod
Queue & cache	Redis 7, BullMQ 5, ioredis
Database	PostgreSQL 16 + pgvector (HNSW, cosine) + built-in full-text search (GIN)
AI	OpenAI gpt-4.1-mini + optional stronger model; text-embedding-3-small (1536-dim)
Observability	pino JSON logs, Prometheus (prom-client), Langfuse tracing
Ops	Docker multi-stage builds, docker-compose, PM2 cluster config, GitHub Actions CI
Quick start
Option A: full stack in Docker
bash
cp backend/.env.example backend/.env      # set SECRETS_KEY; SMTP_* for email alerts
docker compose up -d --build              # db, redis, backend, worker, frontend
open http://localhost:8080                # first visit: create the admin account

Add --scale worker=4 for more workers, or --profile observability to start a Langfuse UI on http://localhost:3000.

Option B: local development
bash
docker compose up -d db redis             # Postgres :5433, Redis :6380

cd backend
cp .env.example .env                      # set OPENAI_API_KEY
npm install
npm run dev                               # API on :4000 (embedded worker)

cd ../frontend
npm install
npm run dev                               # UI on :5173

With no REDIS_URL, the backend runs in single-process mode with an in-memory queue and cache. That's fine for a laptop; use Redis for anything shared.

Connect a real service (live failures, no log digging)
Integrations → Create key (admin).
On the service, set DRIFT_URL, DRIFT_API_KEY, DRIFT_SERVICE, DRIFT_ENVIRONMENT.
Add app.use(drift.express()) first and app.use(drift.errorHandler()) after the routes. See sdk/node/README.md.

What happens after that:

When	What you see
A request fails (5xx, no response, thrown error)	An issue opens: error, stack trace, request id, and the logs printed during that request. One alert goes out on every channel.
The same error keeps happening	The occurrence count rises. No new alerts.
A vendor or downstream API fails	An issue for the outbound call, linked by request id to the request that made it
The endpoint succeeds again and the error has stopped for 15 min	The issue resolves itself and a "Recovered" alert goes out.
A sampled response changes shape	The usual drift investigation runs (values are blanked by the SDK, structure only)

Try it locally: DRIFT_URL=http://localhost:4000 DRIFT_API_KEY=<key> node examples/express-demo/server.js, then call POST localhost:3005/orders/1/pay (it throws on purpose).

Other languages: POST batches to /api/ingest with x-api-key. The Integrations page shows the format.

First run: sign in, add a monitor, add an alert channel
Open the UI. The first visit shows Create the admin account; later users are added under Users.
Monitors → New monitor: name, service, method and path (e.g. GET /api/v1/vouchers), then one row per environment with its base URL and headers (e.g. Authorization: Bearer …). Click Test on each row to check it responds. Pick the baseline environment and how often to check.
Alerts → Add channel: email addresses, a Slack incoming-webhook URL, or any https webhook (Teams, PagerDuty, your own). Click Send test.

From then on the monitor runs on its own. In-app alerts work with no setup; email needs SMTP_* in .env (a Gmail app password works for testing).

Monitoring APIs on localhost or your internal network? Set MONITOR_ALLOW_PRIVATE_NETWORKS=true. By default the server refuses private addresses so that monitors can't be used to probe the internal network (SSRF). Cloud metadata addresses are always blocked.

Load the knowledge base
bash
cd backend
npm run ingest -- --root ../examples/demo-travel-api --service demo-travel-api --dry-run   # preview; no API calls
npm run ingest -- --root ../examples/demo-travel-api --service demo-travel-api            # embed + store
npm run eval   -- --file evals/demo-golden.json                                    # measure retrieval quality
Send a snapshot
bash
curl -X POST 'http://localhost:4000/api/snapshots?sync=true' \
  -H 'content-type: application/json' -H 'x-api-key: <INGEST_API_KEY>' \
  -d '{"service":"demo-travel-api","environment":"uat","method":"POST",
       "endpoint":"/api/flights/search","status":200,"body":{"flights":[{"id":1,"fare":4500}]}}'

Outcomes: no_baseline · unchanged · known_drift (already diagnosed) · investigated.

Features in depth
1. Structural drift detection
Shape, not values. {"fare": 4500} and {"fare": 99} have the same shape, so prices, dates and IDs never cause false alarms.
Array-aware. Element shapes are merged, so optional keys, null items and empty arrays don't create noise. Drift inside arrays is reported as $.flights[*].id.
Severity. Removed or type-changed → high, value-changed → medium, added → low.
Storage stays small. One row per distinct shape per service/env/method/endpoint/status. Repeat sightings only bump seen_count.
Diagnosed once. Each baseline→current shape pair is sent to the LLM once. A rules-only diagnosis made during an AI outage is redone automatically once AI is back.
Manual mode. Paste two JSON responses in the UI for a value-level diff.
2. Hybrid RAG with re-ranking
Stage	Implementation
Vector search	pgvector HNSW, cosine distance, top 30
Keyword search	Postgres full-text (tsvector + GIN). camelCase and punctuation are split at index time, so getFlightSeachList and /api/flights/search match "flight search". Top 30.
Fusion	Reciprocal Rank Fusion (Σ 1/(60+rank)), robust to the two retrievers' incomparable scores
Re-ranking	The top 20 fused candidates are re-ordered by the chat model (JSON output; prompt-injection guarded). Falls back to the fused order on failure.
Degradation	No API key, budget exhausted, circuit open or provider error → keyword-only search, so RAG still works
3. Knowledge ingestion (npm run ingest)

Scans a project folder read-only:

Source	Chunking
Markdown	By heading with breadcrumb (Guide > Setup), ~3000 chars, 400-char overlap, code fences respected
Swagger / OpenAPI	Grouped by route prefix
Express route maps	Each route → handler, with mount prefixes resolved from server.js/app.js
Controller/service code (--include-code)	Split at top-level functions, labelled by function name
Idempotent: a SHA-256 content hash per chunk means unchanged chunks are never re-embedded, and removed ones are pruned.
Redaction before embedding: private keys, JWTs, AWS keys, webhook URLs, URL credentials, secret literals, UPPER_CASE_SECRET= lines, long random tokens and emails.
Never reads .env*, node_modules, dist, build, .git or logs. --dry-run shows exactly what would be sent.
Batched: 64 embeddings per API call, and multi-row INSERTs capped at PG_MAX_STATEMENT_BYTES.

For the demo project: <X> doc + <Y> spec + <Z> route-map chunks. A re-run with no changes finishes in a few seconds.

4. Ask the knowledge base
Hybrid retrieval of the top 8 chunks plus the 5 most recent investigations. The LLM answers only from them, with citations, and says so when the answer isn't there.
Semantic cache: a new question with cosine similarity ≥ 0.95 to a recent one reuses that answer. The cache is invalidated automatically whenever new knowledge is indexed, and answers with a 👎 are never reused.
Every question is logged (ask_log) with latency and trace id.
5. LLM gateway (llm.ts)

Every model call goes through one place:

Concern	Behaviour
Circuit breaker	5 consecutive failures → AI calls rejected instantly for 60 s (no pile-up of slow failing requests)
Token budget	Daily counter in Redis, shared across all processes; when DAILY_TOKEN_BUDGET is used up, features fall back to rules/keyword mode
Model routing	High-severity drift → OPENAI_STRONG_MODEL; everything else → the cheaper default
Embedding cache	Query embeddings cached in Redis as Float32/base64 (~4× smaller than JSON), 7-day TTL
Resilience	Timeouts and 2 SDK retries; JSON-mode outputs validated before use
Telemetry	Tokens, latency and outcome per operation (diagnose, answer, rerank, judge, embed_*) → Prometheus and Langfuse
6. Feedback loop

👍/👎 on every answer and investigation (POST /api/feedback). Ratings are stored, sent to Langfuse as scores on the trace, and used to keep bad answers out of the semantic cache.

Scaling
Technique	Where	Effect
API / worker split	EMBEDDED_WORKER=false + npm run worker	Slow LLM work never blocks HTTP; scale each side independently
Durable queue	BullMQ on Redis: 3 attempts, exponential backoff, kept history	No lost snapshots on restart or crash; any number of workers
Backpressure	SNAPSHOT_MAX_PENDING → fast 503 when the backlog is full	The API sheds load instead of falling over
Multi-core	ecosystem.config.cjs (PM2 cluster) or docker compose --scale	Uses every CPU core
Caching	Embedding cache, semantic answer cache, shape-pair dedupe, unchanged shapes skip all work	Most traffic never reaches the LLM
Cheap validation	Depth-capped JSON check instead of recursive schema validation	113 ms → 0.39 ms per 30 KB flight-search payload
Batching	64 embeddings per call; multi-row inserts	Fewer network round trips
Shared state	Rate limits per process; token budget and caches in Redis	Correct with many processes
Retention	Daily job (BullMQ scheduler, runs once across all workers)	Tables don't grow forever
Graceful shutdown	SIGTERM → stop accepting → finish jobs → flush traces → close pools	Zero-downtime restarts and deploys
Measured

npm run loadtest against the production build: one API process, Redis queue, 50 concurrent connections, load generator on the same 8-core machine (<your laptop model>, Dec 2026).

	Requests/s	p50	p99	Errors
Before the validation fix	475	100 ms	202 ms	0
After	1,687	26 ms	56 ms	0

These figures are for a single process. Run the API in PM2 cluster mode or with more replicas to use more cores. Worker throughput depends on database and LLM latency, so scale workers separately. When the backlog limit was reached in testing, the API returned fast 503s (no timeouts or errors).

bash
npm run build && NODE_ENV=production node dist/server.js
npm run loadtest -- --url http://localhost:4000 --connections 50 --duration 20 --api-key <INGEST_API_KEY>
Observability
Signal	Where	Contents
Logs	stdout, JSON (pino)	Request id, route, status, duration; errors with stack; secrets redacted
Metrics	GET /metrics (Prometheus)	drift_http_request_duration_seconds, drift_llm_requests_total, drift_llm_tokens_total (cost), drift_llm_latency_seconds, drift_cache_events_total (hit rate), drift_retrieval_latency_seconds, drift_snapshot_outcomes_total, plus Node runtime metrics
LLM traces	Langfuse (self-host via compose profile, or cloud)	One trace per investigation/question: retrieval span, each generation with prompt, output, tokens and latency, plus user feedback scores
Health	GET /api/health	DB, queue backlog, cache mode, retrieval mode, LLM availability (circuit state, tokens today vs budget), tracing on/off; 503 when the DB is down

The UI shows a live status strip with the queue, cache, retrieval mode, tokens today, model routing and tracing.

Useful alerts: queue waiting > 80% of SNAPSHOT_MAX_PENDING; drift_llm_requests_total{outcome="error"} rate > 5%; llm.available=false; p99 HTTP latency > 1 s.

Evaluating RAG quality
bash
npm run eval -- --file evals/demo-golden.json                    # retrieval metrics for all modes
npm run eval -- --file evals/demo-golden.json --answers --judge  # + answer checks + LLM-as-judge
npm run eval -- --file evals/demo-golden.json --min-hit 0.8      # exits 1 below the threshold (CI gate)
Golden set (evals/demo-golden.json): 15 demo-project questions, each with its known correct source (route maps, swagger groups, fare-calendar docs, hotel component docs, GA4 docs) and optional expected phrases.
Retrieval metrics per mode (vector, keyword, hybrid, hybrid+rerank): hit@1, hit@k, MRR and latency, plus a list of misses showing what was retrieved instead.
Answer metrics: expected-phrase rate, and RAGAS-style faithfulness (claims supported by context) and relevance scored by an LLM judge.
Full JSON reports are written to evals/results/.

Re-run the eval with your real OpenAI key after ingesting. The harness was verified with deterministic stub embeddings, which prove the pipeline works but say nothing about real retrieval quality.

Configuration

All settings are in backend/.env (see .env.example).

Variable	Default	Purpose
PORT / LOG_LEVEL	4000 / info	
DATABASE_URL	none	Postgres + pgvector
PG_POOL_MAX	10	Connections per process
PG_MAX_STATEMENT_BYTES	1000000	Cap for one multi-row ingest INSERT
CORS_ORIGINS	http://localhost:5173	Comma-separated
MAX_BODY_SIZE	5mb	Max JSON request size
RATE_LIMIT_PER_MINUTE	30	Per process, on token-spending endpoints
REDIS_URL	none	Enables BullMQ queue, shared cache, shared token budget
REDIS_PREFIX	drift	Key namespace (safe to share a Redis)
EMBEDDED_WORKER	true	false when running npm run worker separately
OPENAI_API_KEY	none	Enables embeddings, LLM diagnosis, re-ranking, Ask
OPENAI_CHAT_MODEL	gpt-4.1-mini	Default model
OPENAI_STRONG_MODEL	none	Used for high-severity diagnoses
OPENAI_EMBEDDING_MODEL	text-embedding-3-small	Must output 1536 dims (or change VECTOR(1536))
LLM_TIMEOUT_MS	30000	Per call
DAILY_TOKEN_BUDGET	0 (unlimited)	Shared across processes via Redis
LLM_BREAKER_THRESHOLD / LLM_BREAKER_COOLDOWN_MS	5 / 60000	Circuit breaker
EMBEDDING_CACHE_TTL_HOURS	168	
RETRIEVAL_MODE	hybrid	hybrid, vector or keyword
RERANK / RERANK_CANDIDATES	llm / 20	none disables re-ranking
SEMANTIC_CACHE_THRESHOLD / SEMANTIC_CACHE_TTL_HOURS	0.95 / 24	0 disables the semantic cache
REFERENCE_ENVIRONMENT	none	Baseline env for snapshots (e.g. uat)
INGEST_API_KEY	none	Required x-api-key for POST /api/snapshots
STORE_SNAPSHOT_BODIES	false	Store full bodies (may contain PII)
SNAPSHOT_CONCURRENCY / SNAPSHOT_MAX_PENDING	4 / 500	Per worker / queue cap
SNAPSHOT_RETENTION_DAYS / ASK_LOG_RETENTION_DAYS	90 / 180	Daily cleanup
LANGFUSE_PUBLIC_KEY / LANGFUSE_SECRET_KEY / LANGFUSE_BASEURL	none	Enables tracing
SECRETS_KEY	dev key derived from DATABASE_URL	32-byte key (hex/base64) encrypting monitor headers and alert targets. Set in production; changing it makes stored headers unreadable
APP_BASE_URL	http://localhost:5173	Link target in alert emails and Slack messages
SESSION_TTL_HOURS	168	Sign-in lifetime
COOKIE_SECURE	true when NODE_ENV=production	Secure-only session cookie; needs HTTPS (or localhost)
TRUST_PROXY	1	Proxy hops in front of the API (client IP for login rate limits)
LOGIN_ATTEMPTS_PER_15_MIN	10	Failed sign-ins per IP + email
MONITOR_ALLOW_PRIVATE_NETWORKS	false	Allow monitors to call private/loopback addresses
MONITOR_CONCURRENCY / MONITOR_MIN_INTERVAL_SECONDS	4 / 30	Checks in parallel per worker / shortest schedule
MONITOR_MAX_RESPONSE_BYTES	5000000	Larger responses are cut off and reported as failures
MONITOR_RUN_RETENTION_DAYS	30	Check history kept
SMTP_HOST / SMTP_PORT / SMTP_SECURE / SMTP_USER / SMTP_PASS / SMTP_FROM	none / 587	Email alerts
ISSUE_RESOLVE_AFTER_MINUTES	15	An issue resolves once its error stops for this long and the endpoint has succeeded since
INGEST_MAX_EVENTS	1000	Max events per SDK batch
STATS_RETENTION_DAYS / ISSUE_EVENT_RETENTION_DAYS	14 / 30	Per-minute traffic stats / captured occurrences (also capped at 50 per issue)
API reference
Method & path	Description
GET /api/health	Status of DB, queue, cache, retrieval, LLM (circuit, tokens, models), tracing
GET /metrics	Prometheus metrics
POST /api/snapshots	{service, environment, method, endpoint, status, body, baselineEnvironment?}. 202; ?sync=true waits for the outcome; 503 when the queue is full
GET /api/snapshots	Tracked endpoints with shape and hit counts
POST /api/investigations	Manual comparison {endpoint, service, baselineEnvironment, currentEnvironment, baseline, current, errorLogs[]}
GET /api/investigations	History; query service, kind=manual|snapshot, limit ≤ 200
GET /api/investigations/:id	Full report incl. drift, diagnosis, retrieval scores, trace id
POST /api/ask	{question, service?} → {id, answer, citations, retrievedSources, cached, latencyMs}
POST /api/feedback	{targetType: "ask"|"investigation", targetId, rating: 1|-1, comment?}
POST /api/knowledge	Index one note {content, source, service?, environment?}
GET /api/knowledge/stats	Chunk counts per origin/service

Token-spending endpoints (/api/ask, POST /api/investigations, POST /api/knowledge) are rate limited and return standard RateLimit headers.

Auth. Everything except /api/health, /api/auth/*, POST /api/snapshots (uses x-api-key) and /metrics needs a session cookie. Writes also need the x-csrf-token header returned by /api/auth/login and /api/auth/me. "Admin" marks admin-only routes.

Method & path	Description
GET /api/auth/status	{setupRequired, signedIn}
POST /api/auth/setup	Create the first admin (only while there are no users)
POST /api/auth/login / POST /api/auth/logout / GET /api/auth/me	Session; returns {user, csrfToken}
GET/POST /api/users, DELETE /api/users/:id	Admin: manage users
POST /api/users/me/password	Change own password (signs out other sessions)
GET /api/monitors / GET /api/monitors/:id	Monitors with latest result per environment; detail adds history, 24h uptime/p95, alerts
POST /api/monitors, PUT /api/monitors/:id, DELETE /api/monitors/:id	Admin: {name, service, method, path, environments[{name, baseUrl}], baselineEnvironment, headers{"*"|env: {...}}, requestBody?, intervalSeconds, timeoutMs, slowMs?, enabled}
PATCH /api/monitors/:id/enabled	Admin: pause / resume
POST /api/monitors/:id/run	Queue a check now
POST /api/monitors/test	Admin: one-off request (status, latency, preview)
GET /api/notifications, POST /api/notifications/read	In-app feed and unread count; mark read
GET/POST /api/alerts/channels, PUT/DELETE /api/alerts/channels/:id, POST …/:id/test	Alert channels (writes are admin)
GET /api/overview	Dashboard numbers
GET /api/events	Server-sent events: notification, monitor_run
POST /api/ingest	SDK (x-api-key): {service, environment, events[], snapshots[]}, see the Integrations page
GET /api/issues?state=open|resolved|all, GET /api/issues/:id	Grouped failures; detail has captured occurrences (stack, logs) and per-minute counts
POST /api/issues/:id/resolve / …/reopen	Manual state change
GET /api/traffic?minutes=60	Auto-discovered endpoints with requests, error rate, latency, open issues
GET/POST /api/integrations/keys, DELETE …/:id	Admin: service API keys (shown once, stored hashed)
Project structure
api-drift-detective/
├── docker-compose.yml            # db, redis, backend, worker, frontend (+ langfuse profile)
├── .github/workflows/ci.yml      # typecheck, tests, builds, smoke test vs real pgvector + Redis
├── backend/
│   ├── Dockerfile                # one image: API (default) or worker (node dist/worker.js)
│   ├── ecosystem.config.cjs      # PM2 cluster config (no Docker)
│   ├── sql/init.sql              # idempotent schema, applied on every start (advisory-locked)
│   ├── evals/demo-golden.json   # RAG golden question set
│   └── src/
│       ├── server.ts             # HTTP API, middleware, startup/shutdown
│       ├── worker.ts             # standalone worker: snapshots, monitor checks, alert delivery
│       ├── auth.ts               # users, scrypt passwords, sessions, CSRF, roles
│       ├── monitors.ts           # monitor CRUD, scheduling (BullMQ job schedulers), check runner
│       ├── safeHttp.ts           # outbound HTTP with SSRF guard (checked at DNS-resolve time)
│       ├── notify.ts             # notifications → live events → email / Slack / webhook jobs
│       ├── events.ts             # live events over Redis pub/sub (or in-process)
│       ├── routes.ts             # monitors, alerts, notifications, overview, SSE routes
│       ├── secrets.ts            # AES-256-GCM for stored headers and alert targets
│       ├── http.ts               # async-safe router helper
│       ├── telemetry.ts          # SDK ingest: per-minute stats, issue grouping, alerts, auto-resolve
│       ├── queue.ts              # BullMQ queue/worker (or in-memory fallback)
│       ├── snapshots.ts          # endpoint normalisation, shape storage, baseline, dedupe
│       ├── shape.ts              # structural shape, merge, compare, hash
│       ├── driftDetector.ts      # value-level diff + severity (manual mode)
│       ├── investigate.ts        # RAG → diagnosis → save pipeline, history
│       ├── search.ts             # hybrid retrieval: vector + full-text, RRF, LLM re-rank
│       ├── ask.ts                # Q&A with semantic cache, feedback
│       ├── ai.ts                 # prompts: diagnosis, answers, rule-based fallback
│       ├── llm.ts                # LLM gateway: breaker, budget, routing, caching, telemetry
│       ├── retrieval.ts          # knowledge storage, dedupe, batched upsert + prune
│       ├── chunking.ts           # Markdown/code chunking, packing, secret redaction
│       ├── ingest.ts             # CLI: project → chunks → embeddings → DB
│       ├── eval.ts               # CLI: golden set → hit@k, MRR, judge scores
│       ├── loadtest.ts           # CLI: autocannon load test for snapshot ingestion
│       ├── cache.ts              # Redis cache (fail-fast) / in-memory LRU
│       ├── observe.ts            # Langfuse tracing wrapper (no-op when disabled)
│       ├── metrics.ts            # Prometheus metrics
│       ├── maintenance.ts        # daily retention job
│       ├── lifecycle.ts          # graceful shutdown hooks
│       ├── logger.ts · config.ts · db.ts · schemas.ts
│       └── *.test.ts             # unit tests
├── sdk/node/                     # agent for your services: Express middleware, fetch/axios, log capture
├── examples/express-demo/        # small service with the agent installed (throws on purpose)
└── frontend/
    ├── Dockerfile · nginx.conf   # static build behind Nginx, /api proxied to backend
    └── src/
        ├── App.tsx · router.ts   # hash routes (work in email links without server config)
        ├── auth.tsx · api.ts     # session context; fetch wrapper adding the CSRF header
        ├── live.tsx              # SSE: toasts, unread bell, desktop notifications
        ├── components/           # Layout (sidebar, bell, user menu), Report, ui
        └── pages/                # Login, Overview, Monitors, Alerts, Investigations, Tools, Users
Testing
bash
cd backend
npm test            # 27 unit tests: shape diff, RRF fusion, tokeniser, circuit breaker, cache,
                    # chunking, redaction, endpoint normalisation, payload depth limit,
                    # SSRF guard, secret encryption, password hashing, monitor validation,
                    # issue grouping, SDK value masking
npm run typecheck
npm run eval -- --file evals/demo-golden.json
cd ../frontend && npm run build

CI (.github/workflows/ci.yml) runs typecheck, unit tests and both builds, plus a smoke test against real pgvector + Redis service containers (schema, queue and snapshot flow, metrics, SIGTERM shutdown) and a Docker build.

Verified end to end against Postgres + pgvector, Redis and a stubbed OpenAI server: ingest and idempotent re-ingest; queued snapshots processed by a separate worker; semantic cache hit and 👎 invalidation; Redis-shared token counter; rate limiting (429 + headers); circuit breaker opening after 5 provider failures, with instant 503s and rules/keyword fallback; graceful SIGTERM shutdown of API and worker; load test.

Security & privacy
External AI: diagnosis, Ask, re-ranking and ingest send data to OpenAI. Get approval first for proprietary code or customer data, or point the gateway at Azure OpenAI or a self-hosted model (only llm.ts changes).
Structure only: snapshot investigations send only field paths and types to the LLM, never response values. Bodies aren't stored unless STORE_SNAPSHOT_BODIES=true.
Masking is the caller's job: senders must mask PII before sending snapshots.
Redaction is pattern-based: review --dry-run output before the first real ingest of a project.
Prompt injection: logs, documents and passages are marked as untrusted data in every prompt, and re-ranker and judge outputs are validated. This reduces the risk but doesn't eliminate it.
Abuse limits: rate limits, body-size limit, JSON depth limit, queue cap, token budget.
Sign-in: server-side sessions (random token in an HttpOnly, SameSite=Lax cookie; only its SHA-256 is stored), scrypt password hashes, constant-time comparison, rate-limited login that doesn't reveal which emails exist, CSRF header on every write, admin/viewer roles.
Stored secrets: monitor headers (API tokens) and alert targets are encrypted with AES-256-GCM (SECRETS_KEY). Header values are never sent back to the browser, only their names.
SSRF guard: monitors and webhooks can't reach cloud metadata or link-local addresses, and can't reach private networks unless MONITOR_ALLOW_PRIVATE_NETWORKS=true. The check runs on the resolved IP when the socket connects, so DNS rebinding doesn't bypass it. Redirects aren't followed, and response size and time are capped.
Snapshot ingest stays machine-to-machine with x-api-key.
Production readiness
Area	Status
Scalability	✅ API/worker split, durable queue, backpressure, caching, cluster/replica configs, measured load test
Reliability	✅ Retries, circuit breaker, graceful degradation, graceful shutdown, health checks
Observability	✅ Structured logs, Prometheus metrics, LLM tracing, feedback scores
AI quality	✅ Hybrid retrieval, re-ranking, eval harness with CI gate. ⚠️ Run with real embeddings and grow the golden set
Ops	✅ Docker images, compose stack, PM2 config, CI pipeline, retention
Security	✅ Sign-in, roles, CSRF, encrypted secrets, SSRF guard. ⚠️ Add SSO (OIDC) and move SECRETS_KEY to a secrets manager
Alerting	✅ Scheduled monitors, deduped drift alerts, failure/recovery alerts, live toasts, email, Slack, webhooks with per-channel retries
Database	⚠️ Schema applied on start (idempotent, locked); switch to versioned migrations before the first destructive change
Rate limits	⚠️ Per process; use a Redis store for exact global limits across many replicas
Roadmap
Snapshot hook for a sample Express API client behind a feature flag (dev → UAT → prod).
Validate snapshots against the OpenAPI contract, not only against another environment.
SSO (Google / Microsoft OIDC) and per-team access to monitors.
Import monitors from an OpenAPI spec (one per GET operation).
Streaming answers (SSE) in the Ask panel.
Grow the golden set from 👎 feedback and gate releases on eval scores."# API-DRIFT" 
