import { useEffect, useState, type FormEvent } from "react";
import { api, errorMessage } from "../api";
import { useAuth } from "../auth";
import { icon, kindLabel, useLive } from "../live";
import { href, navigate } from "../router";
import type { EnvRun, Monitor, MonitorDetail as Detail } from "../types";
import { EmptyState, ErrorBanner, formatInterval, formatTime, PageHeader, Spinner, StatusBadge, timeAgo } from "../components/ui";

const statusOf = (m: Pick<Monitor, "enabled" | "lastStatus">) => (!m.enabled ? "paused" : m.lastStatus ?? "pending");

function outcomeText(run: EnvRun, baseline: boolean): string {
  if (!run.ok) return run.error ?? "Failing";
  switch (run.outcome) {
    case "investigated":
    case "known_drift":
      return baseline ? "Changed since last release" : "Differs from baseline";
    case "unchanged":
      return baseline ? "Stable" : "Matches baseline";
    case "no_baseline":
      return baseline ? "First snapshot recorded" : "Waiting for baseline";
    case "skipped":
      return run.error ?? "Not JSON; status only";
    case "error":
      return "Comparison error (see logs)";
    default:
      return run.outcome ?? "—";
  }
}

function envTone(run: EnvRun | undefined): string {
  if (!run) return "idle";
  if (!run.ok) return "bad";
  if (run.outcome === "investigated" || run.outcome === "known_drift") return "warn";
  return "good";
}

// ---------------------------------------------------------------------------
// List
// ---------------------------------------------------------------------------
export function MonitorList() {
  const { user } = useAuth();
  const { tick } = useLive();
  const [monitors, setMonitors] = useState<Monitor[] | null>(null);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState("");

  useEffect(() => {
    api<{ monitors: Monitor[] }>("/api/monitors")
      .then((d) => setMonitors(d.monitors))
      .catch((err) => setError(errorMessage(err)));
  }, [tick]);

  const visible = (monitors ?? []).filter((m) =>
    `${m.name} ${m.service} ${m.path}`.toLowerCase().includes(filter.toLowerCase())
  );

  return (
    <>
      <PageHeader
        title="Monitors"
        subtitle="APIs the platform calls on a schedule in every environment."
        actions={user?.role === "admin" && <a className="button" href={href("/monitors/new")}>+ New monitor</a>}
      />
      <ErrorBanner message={error} />
      {!monitors ? <Spinner /> : monitors.length === 0 ? (
        <section className="panel">
          <EmptyState title="No monitors yet" action={user?.role === "admin" ? <a className="button" href={href("/monitors/new")}>Create your first monitor</a> : <span className="muted">Ask an admin to add one.</span>}>
            Add an endpoint once with the base URL of each environment (dev, UAT, prod). From then on it is checked automatically.
          </EmptyState>
        </section>
      ) : (
        <section className="panel flush">
          <div className="table-toolbar">
            <input className="search" placeholder="Filter by name, service or path…" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Filter monitors" />
          </div>
          <div className="table-wrap borderless"><table>
            <thead><tr><th>Status</th><th>Monitor</th><th>Environments</th><th>Every</th><th>Last check</th></tr></thead>
            <tbody>
              {visible.map((m) => (
                <tr key={m.id} className="clickable" onClick={() => navigate(`/monitors/${m.id}`)}>
                  <td><StatusBadge status={statusOf(m)} /></td>
                  <td>
                    <a href={href(`/monitors/${m.id}`)} className="row-title" onClick={(e) => e.stopPropagation()}>{m.name}</a>
                    <div className="muted path">{m.method} {m.path} · {m.service}</div>
                  </td>
                  <td>
                    <div className="env-chips">
                      {m.environments.map((env) => {
                        const run = m.latest.find((r) => r.environment === env.name);
                        return (
                          <span key={env.name} className={`env-chip ${envTone(run)}`} title={run ? `${run.statusCode ?? "no response"} · ${outcomeText(run, env.name === m.baselineEnvironment)}` : "Not checked yet"}>
                            {env.name}{env.name === m.baselineEnvironment && <small> base</small>}
                          </span>
                        );
                      })}
                    </div>
                  </td>
                  <td>{formatInterval(m.intervalSeconds)}</td>
                  <td className="muted">{timeAgo(m.lastRunAt)}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
        </section>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// Detail
// ---------------------------------------------------------------------------
export function MonitorDetailPage({ id }: { id: number }) {
  const { user } = useAuth();
  const { tick } = useLive();
  const [monitor, setMonitor] = useState<Detail | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const isAdmin = user?.role === "admin";

  useEffect(() => {
    api<Detail>(`/api/monitors/${id}`)
      .then((d) => {
        setMonitor(d);
        setError("");
      })
      .catch((err) => setError(errorMessage(err)));
  }, [id, tick]);

  useEffect(() => setNotice(""), [tick]);

  async function runNow() {
    setBusy(true);
    try {
      await api(`/api/monitors/${id}/run`, { method: "POST" });
      setNotice("Check queued — results appear here in a few seconds.");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function toggle() {
    if (!monitor) return;
    try {
      const updated = await api<Monitor>(`/api/monitors/${id}/enabled`, { method: "PATCH", json: { enabled: !monitor.enabled } });
      setMonitor({ ...monitor, ...updated, latest: monitor.latest });
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  async function remove() {
    if (!monitor || !confirm(`Delete "${monitor.name}"? Its check history is deleted too. Investigations are kept.`)) return;
    try {
      await api(`/api/monitors/${id}`, { method: "DELETE" });
      navigate("/monitors");
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  if (!monitor) return error ? <ErrorBanner message={error} /> : <Spinner />;

  return (
    <>
      <a className="back-link" href={href("/monitors")}>← Monitors</a>
      <PageHeader
        title={monitor.name}
        subtitle={<><StatusBadge status={statusOf(monitor)} /> <span className="path">{monitor.method} {monitor.path}</span> · {monitor.service} · every {formatInterval(monitor.intervalSeconds)} · last check {timeAgo(monitor.lastRunAt)}</>}
        actions={
          <>
            <button onClick={runNow} disabled={busy || !monitor.enabled}>{busy ? "Queuing…" : "Run now"}</button>
            {isAdmin && <button className="secondary" onClick={toggle}>{monitor.enabled ? "Pause" : "Resume"}</button>}
            {isAdmin && <a className="button secondary" href={href(`/monitors/${id}/edit`)}>Edit</a>}
            {isAdmin && <button className="danger-ghost" onClick={remove}>Delete</button>}
          </>
        }
      />
      <ErrorBanner message={error} />
      {notice && <div className="info-banner">{notice}</div>}

      <div className="env-grid">
        {monitor.environments.map((env) => {
          const run = monitor.latest.find((r) => r.environment === env.name);
          const stats = monitor.stats24h.find((s) => s.environment === env.name);
          const isBase = env.name === monitor.baselineEnvironment;
          return (
            <section key={env.name} className={`env-card tone-${envTone(run)}`}>
              <div className="env-card-head">
                <h3>{env.name}{isBase && <span className="tag">baseline</span>}</h3>
                {run && <span className={`code-pill ${run.ok ? "" : "bad"}`}>{run.statusCode ?? "—"}</span>}
              </div>
              <div className="muted path ellipsis" title={env.baseUrl}>{env.baseUrl}</div>
              {run ? (
                <>
                  <p className="env-outcome">{outcomeText(run, isBase)}</p>
                  <dl className="env-stats">
                    <div><dt>Latency</dt><dd>{run.latencyMs !== null ? `${run.latencyMs} ms` : "—"}</dd></div>
                    <div><dt>Uptime 24h</dt><dd>{stats ? `${((stats.okChecks / stats.checks) * 100).toFixed(1)}%` : "—"}</dd></div>
                    <div><dt>p95 24h</dt><dd>{stats?.p95LatencyMs != null ? `${stats.p95LatencyMs} ms` : "—"}</dd></div>
                  </dl>
                  {run.investigationId && <a className="button secondary small-btn" href={href(`/investigations/${run.investigationId}`)}>See what changed →</a>}
                </>
              ) : <p className="muted">Not checked yet.</p>}
            </section>
          );
        })}
      </div>

      <div className="two-col">
        <section className="panel">
          <div className="section-heading"><h2>Recent checks</h2></div>
          {monitor.runs.length === 0 ? <p className="muted">No checks yet.</p> : (
            <div className="table-wrap scroll-table"><table>
              <thead><tr><th>When</th><th>Env</th><th>Status</th><th>Latency</th><th>Result</th></tr></thead>
              <tbody>{monitor.runs.slice(0, 60).map((run) => (
                <tr key={run.id}>
                  <td className="muted nowrap">{timeAgo(run.checkedAt)}</td>
                  <td>{run.environment}</td>
                  <td><span className={`code-pill ${run.ok ? "" : "bad"}`}>{run.statusCode ?? "ERR"}</span></td>
                  <td>{run.latencyMs !== null ? `${run.latencyMs} ms` : "—"}</td>
                  <td>{run.investigationId ? <a href={href(`/investigations/${run.investigationId}`)}>{outcomeText(run, run.environment === monitor.baselineEnvironment)}</a> : outcomeText(run, run.environment === monitor.baselineEnvironment)}</td>
                </tr>
              ))}</tbody>
            </table></div>
          )}
        </section>
        <section className="panel">
          <div className="section-heading"><h2>Alerts from this monitor</h2></div>
          {monitor.notifications.length === 0 ? <p className="muted">No alerts yet.</p> : (
            <ul className="feed">
              {monitor.notifications.map((n) => (
                <li key={n.id}>
                  <span className={`kind-icon ${n.kind}`} aria-hidden>{icon(n.kind)}</span>
                  {n.investigationId ? <a className="feed-title" href={href(`/investigations/${n.investigationId}`)}>{n.title}</a> : <span className="feed-title">{n.title}</span>}
                  <span className="muted">{kindLabel(n.kind)} · {formatTime(n.createdAt)}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------
// Create / edit
// ---------------------------------------------------------------------------
type EnvRow = { name: string; baseUrl: string; headers: string };

const INTERVALS = [
  { label: "Every minute", value: 60 },
  { label: "Every 5 minutes", value: 300 },
  { label: "Every 15 minutes", value: 900 },
  { label: "Every hour", value: 3600 },
  { label: "Every 6 hours", value: 21600 },
  { label: "Daily", value: 86400 }
];

function parseHeaderText(text: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const index = line.indexOf(":");
    if (index <= 0) continue;
    headers[line.slice(0, index).trim()] = line.slice(index + 1).trim();
  }
  return headers;
}

const joinUrl = (base: string, path: string) => `${base.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;

type TestResult = { ok: boolean; statusCode?: number; latencyMs?: number; isJson?: boolean; preview?: string; error?: string };

export function MonitorForm({ id }: { id?: number }) {
  const editing = id !== undefined;
  const [loaded, setLoaded] = useState(!editing);
  const [name, setName] = useState("");
  const [service, setService] = useState("");
  const [method, setMethod] = useState("GET");
  const [path, setPath] = useState("/");
  const [envs, setEnvs] = useState<EnvRow[]>([
    { name: "dev", baseUrl: "", headers: "" },
    { name: "uat", baseUrl: "", headers: "" }
  ]);
  const [sharedHeaders, setSharedHeaders] = useState("");
  const [savedHeaderNames, setSavedHeaderNames] = useState<Record<string, string[]>>({});
  const [replaceHeaders, setReplaceHeaders] = useState(!editing);
  const [baseline, setBaseline] = useState("dev");
  const [intervalSeconds, setIntervalSeconds] = useState(300);
  const [timeoutMs, setTimeoutMs] = useState(10000);
  const [slowMs, setSlowMs] = useState("");
  const [requestBody, setRequestBody] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [tests, setTests] = useState<Record<number, TestResult | "loading">>({});

  useEffect(() => {
    if (!editing) return;
    api<Detail>(`/api/monitors/${id}`)
      .then((m) => {
        setName(m.name);
        setService(m.service);
        setMethod(m.method);
        setPath(m.path);
        setEnvs(m.environments.map((e) => ({ ...e, headers: "" })));
        setSavedHeaderNames(m.headerNames);
        setBaseline(m.baselineEnvironment);
        setIntervalSeconds(m.intervalSeconds);
        setTimeoutMs(m.timeoutMs);
        setSlowMs(m.slowMs ? String(m.slowMs) : "");
        setRequestBody(m.requestBody != null ? JSON.stringify(m.requestBody, null, 2) : "");
        setEnabled(m.enabled);
        setLoaded(true);
      })
      .catch((err) => setError(errorMessage(err)));
  }, [editing, id]);

  const updateEnv = (index: number, patch: Partial<EnvRow>) =>
    setEnvs((list) => list.map((env, i) => (i === index ? { ...env, ...patch } : env)));

  function headersPayload() {
    const headers: Record<string, Record<string, string>> = {};
    const shared = parseHeaderText(sharedHeaders);
    if (Object.keys(shared).length) headers["*"] = shared;
    for (const env of envs) {
      const own = parseHeaderText(env.headers);
      if (Object.keys(own).length) headers[env.name] = own;
    }
    return headers;
  }

  function parsedBody(): unknown {
    if (!requestBody.trim() || method === "GET" || method === "HEAD") return null;
    try {
      return JSON.parse(requestBody);
    } catch {
      throw new Error("Request body must be valid JSON.");
    }
  }

  async function testEnv(index: number) {
    const env = envs[index];
    setTests((t) => ({ ...t, [index]: "loading" }));
    try {
      const result = await api<TestResult>("/api/monitors/test", {
        json: {
          method,
          url: joinUrl(env.baseUrl, path),
          headers: { ...parseHeaderText(sharedHeaders), ...parseHeaderText(env.headers) },
          requestBody: parsedBody(),
          timeoutMs
        }
      });
      setTests((t) => ({ ...t, [index]: result }));
    } catch (err) {
      setTests((t) => ({ ...t, [index]: { ok: false, error: errorMessage(err) } }));
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError("");
    try {
      const payload = {
        name,
        service,
        method,
        path,
        environments: envs.map(({ name: envName, baseUrl }) => ({ name: envName.trim(), baseUrl: baseUrl.trim() })),
        baselineEnvironment: baseline,
        ...(replaceHeaders ? { headers: headersPayload() } : {}),
        requestBody: parsedBody(),
        intervalSeconds,
        timeoutMs,
        slowMs: slowMs ? Number(slowMs) : null,
        enabled
      };
      const saved = await api<Monitor>(editing ? `/api/monitors/${id}` : "/api/monitors", { method: editing ? "PUT" : "POST", json: payload });
      navigate(`/monitors/${saved.id}`);
    } catch (err) {
      setError(errorMessage(err, "Could not save the monitor."));
    } finally {
      setSaving(false);
    }
  }

  if (!loaded) return error ? <ErrorBanner message={error} /> : <Spinner />;

  const envNames = envs.map((e) => e.name.trim()).filter(Boolean);

  return (
    <>
      <a className="back-link" href={href(editing ? `/monitors/${id}` : "/monitors")}>← Back</a>
      <PageHeader title={editing ? `Edit ${name}` : "New monitor"} subtitle="Describe the API once. It will be called in every environment on a schedule and compared against the baseline." />
      <form onSubmit={submit} className="form-stack">
        <section className="panel">
          <h2 className="form-section">1 · The API call</h2>
          <div className="field-grid">
            <label>Name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="Voucher list" required /></label>
            <label>Service<input value={service} onChange={(e) => setService(e.target.value)} placeholder="voucher-service" required /></label>
          </div>
          <div className="method-path">
            <label>Method
              <select value={method} onChange={(e) => setMethod(e.target.value)}>
                {["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"].map((m) => <option key={m}>{m}</option>)}
              </select>
            </label>
            <label>Path<input className="mono" value={path} onChange={(e) => setPath(e.target.value)} placeholder="/api/v1/vouchers?limit=10" required /></label>
          </div>
          {method !== "GET" && method !== "HEAD" && (
            <label>Request body (JSON, optional)<textarea className="code short" value={requestBody} onChange={(e) => setRequestBody(e.target.value)} placeholder='{"page": 1}' spellCheck={false} /></label>
          )}
          <p className="muted hint">Use a read-only call where possible. Write calls run on every check.</p>
        </section>

        <section className="panel">
          <div className="section-heading">
            <h2 className="form-section">2 · Environments</h2>
            <button type="button" className="secondary" onClick={() => setEnvs((l) => [...l, { name: l.length === 2 ? "prod" : "", baseUrl: "", headers: "" }])} disabled={envs.length >= 10}>+ Add environment</button>
          </div>
          {editing && (
            <div className="info-banner">
              Saved headers: {Object.keys(savedHeaderNames).length === 0 ? "none" : Object.entries(savedHeaderNames).map(([env, names]) => `${env === "*" ? "all" : env}: ${names.join(", ")}`).join(" · ")}.
              Values are encrypted and never shown.{" "}
              <label className="inline-check"><input type="checkbox" checked={replaceHeaders} onChange={(e) => setReplaceHeaders(e.target.checked)} /> Replace headers</label>
            </div>
          )}
          {envs.map((env, index) => {
            const test = tests[index];
            return (
              <div className="env-row" key={index}>
                <div className="env-row-fields">
                  <label>Name<input value={env.name} onChange={(e) => updateEnv(index, { name: e.target.value })} placeholder="uat" required /></label>
                  <label>Base URL<input className="mono" value={env.baseUrl} onChange={(e) => updateEnv(index, { baseUrl: e.target.value })} placeholder={`https://${env.name || "env"}.api.example.com`} required /></label>
                  <div className="env-row-actions">
                    <button type="button" className="secondary" onClick={() => testEnv(index)} disabled={!env.baseUrl || test === "loading"}>{test === "loading" ? "Testing…" : "Test"}</button>
                    {envs.length > 1 && <button type="button" className="icon-button" aria-label={`Remove ${env.name}`} onClick={() => setEnvs((l) => l.filter((_, i) => i !== index))}>✕</button>}
                  </div>
                </div>
                {replaceHeaders && (
                  <label>Headers for {env.name || "this environment"} <span className="muted">one per line, e.g. Authorization: Bearer …</span>
                    <textarea className="code short" value={env.headers} onChange={(e) => updateEnv(index, { headers: e.target.value })} spellCheck={false} autoComplete="off" />
                  </label>
                )}
                {test && test !== "loading" && (
                  <div className={`test-result ${test.ok ? "ok" : "bad"}`}>
                    {test.error ? <b>✕ {test.error}</b> : (
                      <>
                        <b>{test.ok ? "✓" : "✕"} HTTP {test.statusCode} · {test.latencyMs} ms · {test.isJson ? "JSON" : "not JSON (status checks only)"}</b>
                        {test.preview && <pre>{test.preview.slice(0, 600)}</pre>}
                      </>
                    )}
                  </div>
                )}
              </div>
            );
          })}
          {replaceHeaders && (
            <label>Headers for all environments <span className="muted">(per-environment headers override these)</span>
              <textarea className="code short" value={sharedHeaders} onChange={(e) => setSharedHeaders(e.target.value)} placeholder="x-client-id: drift-monitor" spellCheck={false} autoComplete="off" />
            </label>
          )}
          <label className="narrow">Baseline environment <span className="muted">others are compared against it</span>
            <select value={baseline} onChange={(e) => setBaseline(e.target.value)}>
              {envNames.map((n) => <option key={n}>{n}</option>)}
            </select>
          </label>
        </section>

        <section className="panel">
          <h2 className="form-section">3 · Schedule</h2>
          <div className="field-grid three">
            <label>Check
              <select value={intervalSeconds} onChange={(e) => setIntervalSeconds(Number(e.target.value))}>
                {INTERVALS.map((i) => <option key={i.value} value={i.value}>{i.label}</option>)}
                {!INTERVALS.some((i) => i.value === intervalSeconds) && <option value={intervalSeconds}>Every {formatInterval(intervalSeconds)}</option>}
              </select>
            </label>
            <label>Timeout (ms)<input type="number" min={1000} max={60000} step={500} value={timeoutMs} onChange={(e) => setTimeoutMs(Number(e.target.value))} /></label>
            <label>Slow if over (ms) <span className="muted">optional</span><input type="number" min={50} max={60000} value={slowMs} onChange={(e) => setSlowMs(e.target.value)} placeholder="e.g. 2000" /></label>
          </div>
          <label className="inline-check"><input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /> Active (uncheck to save without running)</label>
        </section>

        <ErrorBanner message={error} />
        <div className="actions sticky-actions">
          <a className="button secondary" href={href(editing ? `/monitors/${id}` : "/monitors")}>Cancel</a>
          <button type="submit" disabled={saving}>{saving ? "Saving…" : editing ? "Save changes" : "Create monitor"}</button>
        </div>
      </form>
    </>
  );
}
