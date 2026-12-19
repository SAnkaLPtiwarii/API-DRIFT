# @api-drift/agent (Node.js)

Add this to a Node backend and every failing request shows up in API Drift Detective under **Issues** within seconds. Each issue includes the error, the stack trace, the request id and **the log lines your code printed during that request**, so nobody has to search the server logs. You get one alert per new problem, and another when it recovers.

Zero dependencies, Node 18+, works with `require` and `import`.

## Setup (about 5 minutes)

1. In the dashboard, go to **Integrations → Create key**.
2. Set environment variables on the service:
   ```
   DRIFT_URL=https://drift.your-company.com
   DRIFT_API_KEY=drift_xxx
   DRIFT_SERVICE=orders-api
   DRIFT_ENVIRONMENT=uat          # dev | uat | prod
   ```
3. Add three lines:
   ```js
   const { createDriftAgent } = require("@api-drift/agent"); // or a relative path to this folder
   const drift = createDriftAgent({ service: process.env.DRIFT_SERVICE });

   app.use(drift.express());          // FIRST middleware
   // ... routes ...
   app.use(drift.errorHandler());     // AFTER routes, before your own error handler
   ```
4. Optional: report calls to other APIs, so a failing vendor shows up as its own issue.
   ```js
   const fetch = drift.wrapFetch(globalThis.fetch);
   drift.instrumentAxios(axiosInstance);
   ```
5. Optional: report errors you catch yourself, or errors in cron jobs and queue consumers.
   ```js
   drift.captureError(err, { name: "nightly-sync" });
   ```

To install it in another repo without publishing: `npm install ../api-drift-detective/sdk/node`. You can also publish it to your company's npm registry.

## Next.js (App Router) with a BFF

The usual shape is: browser → `/api/*` route handlers (BFF) → supplier/backend APIs. Instrument the three central points, not every route.

```ts
// src/services/observability/drift.ts — one agent per server process
import { createDriftAgent } from "@api-drift/agent";
const g = globalThis as unknown as { __drift?: ReturnType<typeof createDriftAgent> };
export const drift = (g.__drift ??= createDriftAgent({ service: process.env.DRIFT_SERVICE ?? "web-bff" }));
```

**1. Supplier/backend calls.** If the BFF already funnels server-side calls through one fetch wrapper, change one line:
```ts
const instrumentedFetch = drift.wrapFetch(globalThis.fetch);
// ...inside the wrapper:  return instrumentedFetch(input, fetchOptions);
```
Each failing supplier call becomes an issue with the supplier's (masked) error body. The issue carries your `x-trace-id`, so it matches the supplier's logs and CloudWatch.

**2. Crashes in route handlers, server components and server actions.** Add to `src/instrumentation.ts`:
```ts
export async function onRequestError(...args: Parameters<typeof import("./services/observability/drift").drift.onRequestError>) {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { drift } = await import("./services/observability/drift");
  drift.onRequestError(...args);
}
```

**3. Failures users hit in the browser** (timeouts, offline, CORS). Add a route that forwards with the server's key:
```ts
// src/app/api/drift/route.ts
import { drift } from "@/services/observability/drift";
export const POST = drift.browserHandler();
```
Then, wherever the client already reports API errors (an analytics helper, an axios interceptor, a fetch wrapper):
```ts
navigator.sendBeacon("/api/drift", JSON.stringify({ events: [{ method, endpoint, status, code, durationMs, page: location.pathname }] }));
```

**Optional:** to get route-level stats and the log lines printed during a request, wrap the routes that matter most (payments, bookings) with `export const POST = drift.route(async (request) => { ... })`.

**Serverless note:** on Lambda or Vercel functions, the 5-second timer may not run between invocations. Call `await drift.flush()` at the end of the handler, or inside `after()` in Next.js. On ECS, EC2 or `next start`, nothing extra is needed.

## What is sent

| Data | When | Notes |
|---|---|---|
| method, route pattern (`/orders/:id`), status, latency | every request | aggregated per minute on the server; requests aren't stored one by one |
| error type, message, stack trace, request id | failures only (5xx, no response, thrown error) | |
| log lines printed during the request | failures only | anything written to stdout/stderr (console, pino, winston), at most 100 lines |
| response body **structure** | ~5% of successful JSON responses | every value is blanked (`""`, `0`, `false`) before it leaves the process, so it's used for drift detection only |

`/health`, `/metrics` and `/favicon` are ignored by default (`ignorePaths`).

## Masking (on by default, can't be turned off)

Before anything is buffered, these are masked in error messages, stack traces, captured logs, supplier error bodies and context. The server masks everything again on arrival:

card numbers (Luhn-checked, last 4 kept) · Aadhaar · PAN · Indian mobile numbers · emails · UPI ids · JWTs · `Bearer`/`Basic` credentials · AWS keys · private keys · values of `password`, `otp`, `cvv`, `pin`, `mpin`, `token`, `authorization`, `apiKey`, `secret`, `cookie`, `session`…

Trace ids, booking references, URLs, stack frames and amounts are kept. Add your own rules with `redact: (text) => text.replace(/LOYALTY-\d+/g, "[MEMBER]")`.

## Safety

- Never throws into your app; every hook is wrapped in try/catch.
- Never blocks a request: events are batched and sent every 5 s on an `unref`'d timer.
- Memory is bounded (`maxBuffer`, default 5000 events). When the dashboard is unreachable, the oldest events are dropped and counted, and sending retries after 15 s.
- Turn it off with `DRIFT_ENABLED=false`. It also turns itself off when `DRIFT_URL` or `DRIFT_API_KEY` is missing.
- Call `await drift.close()` on shutdown to flush.

## Options

`service` (required), `url`, `apiKey`, `environment`, `baselineEnvironment`, `enabled`, `flushIntervalMs` (5000), `maxBatch` (500), `maxBuffer` (5000), `snapshotSampleRate` (0.05), `captureLogs` (true), `setRequestIdHeader` (true), `ignorePaths`, `debug`.

## Other languages

POST batches to `/api/ingest` with header `x-api-key`. The Integrations page has the JSON format and a curl example.
