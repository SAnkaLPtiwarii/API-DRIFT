import { useEffect, useState, type FormEvent } from "react";
import { api, errorMessage } from "../api";
import { useLive } from "../live";
import { href } from "../router";
import type { ApiKey, TrafficEndpoint } from "../types";
import { EmptyState, ErrorBanner, PageHeader, Spinner, timeAgo } from "../components/ui";

// ---------------------------------------------------------------------------
// Traffic: every endpoint the SDK has seen, discovered automatically.
// ---------------------------------------------------------------------------
const WINDOWS = [
  { label: "15 min", value: 15 },
  { label: "1 hour", value: 60 },
  { label: "24 hours", value: 1440 }
];

export function Traffic() {
  const { tick } = useLive();
  const [minutes, setMinutes] = useState(60);
  const [rows, setRows] = useState<TrafficEndpoint[] | null>(null);
  const [filter, setFilter] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    const load = () =>
      api<{ endpoints: TrafficEndpoint[] }>(`/api/traffic?minutes=${minutes}`)
        .then((d) => setRows(d.endpoints))
        .catch((err) => setError(errorMessage(err)));
    void load();
    const timer = setInterval(load, 15_000);
    return () => clearInterval(timer);
  }, [minutes, tick]);

  const visible = (rows ?? []).filter((r) => `${r.service} ${r.environment} ${r.method} ${r.endpoint}`.toLowerCase().includes(filter.toLowerCase()));

  return (
    <>
      <PageHeader title="Traffic" subtitle="Every endpoint your instrumented services serve or call, found automatically from real requests. Refreshes every 15 seconds." />
      <ErrorBanner message={error} />
      <section className="panel flush">
        <div className="table-toolbar spread">
          <input className="search" placeholder="Filter by service, environment or endpoint…" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Filter endpoints" />
          <div className="segmented" role="group" aria-label="Time window">
            {WINDOWS.map((w) => <button key={w.value} className={minutes === w.value ? "active" : ""} onClick={() => setMinutes(w.value)}>{w.label}</button>)}
          </div>
        </div>
        {!rows ? <Spinner /> : rows.length === 0 ? (
          <EmptyState title="No traffic yet" action={<a className="button" href={href("/integrations")}>Connect a service</a>}>
            Add the SDK to a backend and its endpoints appear here within seconds. Nothing to configure per endpoint.
          </EmptyState>
        ) : (
          <div className="table-wrap borderless"><table>
            <thead><tr><th>Endpoint</th><th>Service · env</th><th className="num">Requests</th><th className="num">Error rate</th><th className="num">Avg / max</th><th>Last seen</th></tr></thead>
            <tbody>{visible.map((r, index) => {
              const rate = r.total ? r.failures / r.total : 0;
              return (
                <tr key={index}>
                  <td>
                    <span className="path">{r.direction === "outbound" ? "→ " : ""}{r.method} {r.endpoint}</span>
                    {r.direction === "outbound" && <span className="tag">upstream</span>}
                    {r.direction === "client" && <span className="tag">browser</span>}
                    {r.openIssues > 0 && <a className="tag danger" href={href("/issues")}>{r.openIssues} open issue{r.openIssues > 1 ? "s" : ""}</a>}
                  </td>
                  <td>{r.service}<div className="muted">{r.environment}</div></td>
                  <td className="num">{r.total.toLocaleString()}</td>
                  <td className="num">
                    <span className={`rate ${rate >= 0.05 ? "bad" : rate > 0 ? "warn" : "good"}`}>{(rate * 100).toFixed(rate > 0 && rate < 0.01 ? 2 : 1)}%</span>
                    {r.clientErrors > 0 && <div className="muted">{r.clientErrors} × 4xx</div>}
                  </td>
                  <td className="num nowrap">{r.avgLatencyMs ?? "—"} / {r.maxLatencyMs ?? "—"} ms</td>
                  <td className="muted nowrap">{timeAgo(r.lastSeenAt)}</td>
                </tr>
              );
            })}</tbody>
          </table></div>
        )}
      </section>
    </>
  );
}

// ---------------------------------------------------------------------------
// Integrations: API keys + copy-paste setup.
// ---------------------------------------------------------------------------
export function Integrations() {
  const [keys, setKeys] = useState<ApiKey[] | null>(null);
  const [name, setName] = useState("");
  const [newKey, setNewKey] = useState<{ name: string; key: string } | null>(null);
  const [error, setError] = useState("");
  const [tab, setTab] = useState<"express" | "outbound" | "other">("express");
  const [copied, setCopied] = useState("");

  const load = () => api<{ keys: ApiKey[] }>("/api/integrations/keys").then((d) => setKeys(d.keys)).catch((err) => setError(errorMessage(err)));
  useEffect(() => {
    void load();
  }, []);

  async function create(event: FormEvent) {
    event.preventDefault();
    setError("");
    try {
      const created = await api<{ name: string; key: string }>("/api/integrations/keys", { json: { name } });
      setNewKey(created);
      setName("");
      void load();
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  async function revoke(key: ApiKey) {
    if (!confirm(`Revoke "${key.name}"? Services using it stop reporting immediately.`)) return;
    await api(`/api/integrations/keys/${key.id}`, { method: "DELETE" }).catch((err) => setError(errorMessage(err)));
    void load();
  }

  const copy = (text: string, label: string) =>
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(label);
      setTimeout(() => setCopied(""), 1500);
    });

  const origin = window.location.origin;
  const keyText = newKey?.key ?? "<your key>";
  const envBlock = `DRIFT_URL=${origin}\nDRIFT_API_KEY=${keyText}\nDRIFT_SERVICE=orders-api        # name shown in the dashboard\nDRIFT_ENVIRONMENT=uat            # dev | uat | prod`;

  const snippets = {
    express: `// 1. Copy sdk/node from this repo into your project (or publish it to your npm registry)
const { createDriftAgent } = require("./drift-agent");   // ESM: import { createDriftAgent } from "./drift-agent/index.js"

const drift = createDriftAgent({ service: process.env.DRIFT_SERVICE });  // reads DRIFT_* env vars

const app = express();
app.use(drift.express());        // 2. FIRST middleware: reports every request your API serves

// ... your routes ...

app.use(drift.errorHandler());   // 3. AFTER routes, before your own error handler: attaches the stack
app.use(yourErrorHandler);

process.on("SIGTERM", () => drift.close());   // flush on shutdown`,
    outbound: `// Calls your service makes to other APIs (vendors, other microservices).
// A failing upstream shows up as its own issue, linked to the request that triggered it.

// fetch
const fetch = drift.wrapFetch(globalThis.fetch);
await fetch("https://vendor.example.com/fares");

// axios
const http = axios.create({ baseURL: "https://vendor.example.com" });
drift.instrumentAxios(http);

// Errors you catch yourself (or in cron jobs / queue consumers)
try { await doWork(); } catch (err) { drift.captureError(err, { name: "nightly-sync" }); }`,
    other: `# Any language: POST a batch every few seconds.
curl -X POST ${origin}/api/ingest \\
  -H "content-type: application/json" -H "x-api-key: ${keyText}" \\
  -d '{
    "service": "orders-api", "environment": "uat",
    "events": [{
      "direction": "inbound", "method": "POST", "endpoint": "/orders/:id/pay",
      "status": 500, "latencyMs": 84, "requestId": "abc-123",
      "error": { "type": "TypeError", "message": "gateway is null", "stack": "..." },
      "logs": [{ "level": "error", "message": "charge failed for order 42" }]
    }],
    "snapshots": [{ "method": "GET", "endpoint": "/orders/:id", "status": 200, "body": { "id": 0, "status": "" } }]
  }'`
  };

  return (
    <>
      <PageHeader title="Integrations" subtitle="Connect your services once. After that, every failing request shows up under Issues, with its logs, and you get alerted. Nobody greps logs." />
      <ErrorBanner message={error} />

      <section className="panel">
        <h2 className="form-section">1 · Create a key for the service</h2>
        <form className="key-form" onSubmit={create}>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. orders-api (uat)" aria-label="Key name" />
          <button type="submit" disabled={!name.trim()}>Create key</button>
        </form>
        {newKey && (
          <div className="new-key">
            <b>Copy this key now. It won't be shown again.</b>
            <div className="key-row">
              <code>{newKey.key}</code>
              <button className="secondary small-btn" onClick={() => copy(newKey.key, "key")}>{copied === "key" ? "✓ Copied" : "Copy"}</button>
            </div>
          </div>
        )}
        {keys && keys.length > 0 && (
          <div className="table-wrap key-table"><table>
            <thead><tr><th>Name</th><th>Key</th><th>Last used</th><th /></tr></thead>
            <tbody>{keys.map((k) => (
              <tr key={k.id} className={k.revokedAt ? "revoked" : ""}>
                <td>{k.name}</td>
                <td><code>{k.prefix}…</code></td>
                <td className="muted">{k.revokedAt ? `revoked ${timeAgo(k.revokedAt)}` : k.lastUsedAt ? timeAgo(k.lastUsedAt) : "never"}</td>
                <td className="right">{!k.revokedAt && <button className="danger-ghost small-btn" onClick={() => revoke(k)}>Revoke</button>}</td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
        {!keys && <Spinner />}
      </section>

      <section className="panel">
        <h2 className="form-section">2 · Set these environment variables on the service</h2>
        <div className="code-block">
          <button className="ghost small-text copy-btn" onClick={() => copy(envBlock, "env")}>{copied === "env" ? "✓ Copied" : "Copy"}</button>
          <pre>{envBlock}</pre>
        </div>
        <p className="muted">Use a different <code>DRIFT_ENVIRONMENT</code> per deployment. The same service in dev, UAT and prod shows up as separate rows and is compared for drift.</p>
      </section>

      <section className="panel">
        <div className="section-heading">
          <h2 className="form-section flush-title">3 · Add the agent</h2>
          <div className="segmented" role="tablist">
            <button className={tab === "express" ? "active" : ""} onClick={() => setTab("express")}>Node / Express</button>
            <button className={tab === "outbound" ? "active" : ""} onClick={() => setTab("outbound")}>Outgoing calls</button>
            <button className={tab === "other" ? "active" : ""} onClick={() => setTab("other")}>Any language</button>
          </div>
        </div>
        <div className="code-block">
          <button className="ghost small-text copy-btn" onClick={() => copy(snippets[tab], tab)}>{copied === tab ? "✓ Copied" : "Copy"}</button>
          <pre>{snippets[tab]}</pre>
        </div>
        <ul className="checklist">
          <li><b>Sent for failures:</b> the error, stack trace, request id and the log lines printed during that request (console, pino, winston).</li>
          <li><b>Sent for every request:</b> method, route pattern (<code>/orders/:id</code>), status and latency, aggregated per minute.</li>
          <li><b>Response bodies:</b> about 5% are sampled for drift detection with every value blanked first, so only the structure leaves your server.</li>
          <li><b>Safe:</b> batched every 5 s off the request path, bounded memory, never throws into your app. Turn it off with <code>DRIFT_ENABLED=false</code>.</li>
        </ul>
      </section>
    </>
  );
}
