import { useEffect, useState } from "react";
import { api, errorMessage } from "../api";
import { useLive } from "../live";
import { href, navigate } from "../router";
import type { Issue, IssueDetail as Detail, IssueEvent } from "../types";
import { EmptyState, ErrorBanner, formatTime, PageHeader, Spinner, timeAgo } from "../components/ui";

export const issueWhere = (i: Pick<Issue, "direction" | "method" | "endpoint">) =>
  i.direction === "outbound" ? `→ ${i.method} ${i.endpoint}` : i.direction === "client" ? `browser · ${i.method} ${i.endpoint}` : `${i.method} ${i.endpoint}`;

function StateBadge({ state }: { state: Issue["state"] }) {
  return state === "open"
    ? <span className="status-badge status-failing"><span aria-hidden>●</span> Open</span>
    : <span className="status-badge status-ok"><span aria-hidden>✓</span> Resolved</span>;
}

// ---------------------------------------------------------------------------
// List
// ---------------------------------------------------------------------------
export function IssueList() {
  const { tick } = useLive();
  const [state, setState] = useState<"open" | "resolved" | "all">("open");
  const [issues, setIssues] = useState<Issue[] | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    api<{ issues: Issue[] }>(`/api/issues?state=${state}`)
      .then((d) => setIssues(d.issues))
      .catch((err) => setError(errorMessage(err)));
  }, [state, tick]);

  return (
    <>
      <PageHeader
        title="Issues"
        subtitle="Failures from real traffic, reported by the SDK in your services. Identical errors are grouped; each one alerts once and closes itself when the endpoint recovers."
      />
      <ErrorBanner message={error} />
      <section className="panel flush">
        <div className="table-toolbar">
          <div className="segmented" role="group" aria-label="Filter issues">
            {(["open", "resolved", "all"] as const).map((s) => (
              <button key={s} className={state === s ? "active" : ""} onClick={() => setState(s)}>{s[0].toUpperCase() + s.slice(1)}</button>
            ))}
          </div>
        </div>
        {!issues ? <Spinner /> : issues.length === 0 ? (
          <EmptyState title={state === "open" ? "No open issues" : "Nothing here"}>
            {state === "open" ? <>Every instrumented API is healthy. Not seeing your service? Set it up under <a href={href("/integrations")}>Integrations</a>.</> : null}
          </EmptyState>
        ) : (
          <div className="table-wrap borderless"><table>
            <thead><tr><th>State</th><th>Error</th><th>Where</th><th>Events</th><th>Last seen</th></tr></thead>
            <tbody>{issues.map((i) => (
              <tr key={i.id} className="clickable" onClick={() => navigate(`/issues/${i.id}`)}>
                <td><StateBadge state={i.state} /></td>
                <td>
                  <a className="row-title" href={href(`/issues/${i.id}`)} onClick={(e) => e.stopPropagation()}>{i.errorType ? `${i.errorType}: ` : ""}{i.message}</a>
                  <div className="muted">{i.statusCode ? `HTTP ${i.statusCode}` : "no response"} · first seen {timeAgo(i.firstSeenAt)}</div>
                </td>
                <td><span className="path">{issueWhere(i)}</span><div className="muted">{i.service} · {i.environment}</div></td>
                <td><span className="count">{i.occurrences.toLocaleString()}</span></td>
                <td className="muted nowrap">{timeAgo(i.lastSeenAt)}</td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </section>
    </>
  );
}

// ---------------------------------------------------------------------------
// Detail: what failed, the stack, and the logs printed during the failing request.
// ---------------------------------------------------------------------------
export function IssueDetailPage({ id }: { id: number }) {
  const { tick } = useLive();
  const [issue, setIssue] = useState<Detail | null>(null);
  const [selected, setSelected] = useState(0);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState("");

  useEffect(() => {
    api<Detail>(`/api/issues/${id}`)
      .then((d) => {
        setIssue(d);
        setError("");
      })
      .catch((err) => setError(errorMessage(err)));
  }, [id, tick]);

  async function setState(action: "resolve" | "reopen") {
    try {
      const updated = await api<Issue>(`/api/issues/${id}/${action}`, { method: "POST" });
      setIssue((current) => (current ? { ...current, ...updated } : current));
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  function copy(text: string, label: string) {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(label);
      setTimeout(() => setCopied(""), 1500);
    });
  }

  if (!issue) return error ? <ErrorBanner message={error} /> : <Spinner />;
  const event: IssueEvent | undefined = issue.events[selected];

  return (
    <>
      <a className="back-link" href={href("/issues")}>← Issues</a>
      <PageHeader
        title={`${issue.errorType ? `${issue.errorType}: ` : ""}${issue.message}`}
        subtitle={<><StateBadge state={issue.state} /> <span className="path">{issueWhere(issue)}</span> · {issue.service} · {issue.environment} · {issue.statusCode ? `HTTP ${issue.statusCode}` : "no response"}</>}
        actions={issue.state === "open"
          ? <button className="secondary" onClick={() => setState("resolve")}>Mark resolved</button>
          : <button className="secondary" onClick={() => setState("reopen")}>Reopen</button>}
      />
      <ErrorBanner message={error} />

      <div className="stat-grid">
        <div className="stat-tile"><div className="stat-label">Occurrences</div><div className="stat-value">{issue.occurrences.toLocaleString()}</div><div className="muted">since {formatTime(issue.firstSeenAt)}</div></div>
        <div className="stat-tile"><div className="stat-label">Last seen</div><div className="stat-value small">{timeAgo(issue.lastSeenAt)}</div><div className="muted">{formatTime(issue.lastSeenAt)}</div></div>
        <div className="stat-tile"><div className="stat-label">Direction</div><div className="stat-value small">{issue.direction === "outbound" ? "Upstream API" : issue.direction === "client" ? "Users' browsers" : "Your API"}</div><div className="muted">{issue.direction === "outbound" ? "A service you call is failing" : issue.direction === "client" ? "Timeouts / network errors users hit" : "Your endpoint returned an error"}</div></div>
        <div className="stat-tile"><div className="stat-label">Status</div><div className="stat-value small">{issue.state === "open" ? "Open" : "Resolved"}</div><div className="muted">{issue.resolvedAt ? `resolved ${timeAgo(issue.resolvedAt)}` : "closes itself after recovery"}</div></div>
      </div>

      <section className="panel">
        <div className="section-heading"><h2>Requests in the last hour</h2><span className="muted">failed vs total, per minute</span></div>
        <MinuteBars series={issue.series} />
      </section>

      {!event ? <section className="panel"><p className="muted">No captured occurrences (they are kept for {30} days).</p></section> : (
        <div className="issue-layout">
          <section className="panel occurrence-list">
            <h2 className="form-section">Occurrences</h2>
            <ul>
              {issue.events.map((e, index) => (
                <li key={e.id}>
                  <button className={`occurrence ${index === selected ? "active" : ""}`} onClick={() => setSelected(index)}>
                    <span className={`code-pill ${e.statusCode && e.statusCode < 500 ? "" : "bad"}`}>{e.statusCode ?? "ERR"}</span>
                    <span>{timeAgo(e.occurredAt)}</span>
                    <span className="muted">{e.latencyMs} ms</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>

          <section className="panel occurrence-detail">
            <div className="section-heading">
              <h2>{formatTime(event.occurredAt)}</h2>
              {event.requestId && (
                <button className="ghost small-text" onClick={() => copy(event.requestId!, "id")} title="Search this in your log tool, or give it to support">
                  Request id <code>{event.requestId}</code> {copied === "id" ? "✓ copied" : "⧉"}
                </button>
              )}
            </div>
            <p className="error-line">{event.message}</p>

            <h3>Logs during this request <span className="count">{event.logs.length}</span></h3>
            {event.logs.length === 0 ? <p className="muted">Nothing was logged while this request ran.</p> : (
              <div className="log-view" role="log">
                {event.logs.map((line, index) => (
                  <div key={index} className={`log-line lvl-${line.level}`}>
                    <span className="log-time">{line.ts ? new Date(line.ts).toLocaleTimeString() : ""}</span>
                    <span className="log-level">{line.level}</span>
                    <span className="log-msg">{line.message}</span>
                  </div>
                ))}
              </div>
            )}

            {event.stack && (
              <>
                <div className="section-heading stack-head">
                  <h3>Stack trace</h3>
                  <button className="ghost small-text" onClick={() => copy(event.stack!, "stack")}>{copied === "stack" ? "✓ copied" : "Copy"}</button>
                </div>
                <pre className="stack">{event.stack}</pre>
              </>
            )}

            {Object.keys(event.context ?? {}).filter((k) => event.context[k] !== undefined).length > 0 && (
              <>
                <h3>Context</h3>
                <pre className="stack light">{JSON.stringify(event.context, null, 2)}</pre>
              </>
            )}
          </section>
        </div>
      )}
    </>
  );
}

// Per-minute columns, failures (critical) stacked under successes (neutral), same rules as the overview chart.
function MinuteBars({ series }: { series: Detail["series"] }) {
  const [hover, setHover] = useState<number | null>(null);
  const max = Math.max(1, ...series.map((m) => m.total));
  const time = (bucket: string) => new Date(bucket).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return (
    <div className="chart">
      <div className="chart-legend">
        <span><i className="swatch failure" /> Failed</span>
        <span><i className="swatch ok-neutral" /> Succeeded</span>
      </div>
      <div className="chart-plot short" onMouseLeave={() => setHover(null)}>
        <div className="chart-axis" aria-hidden><span>{max}</span><span>0</span></div>
        <div className="chart-bars minutes" style={{ gridTemplateColumns: `repeat(${series.length}, 1fr)` }}>
          {series.map((m, i) => {
            const ok = m.total - m.failures;
            return (
              <div key={m.bucket} className={`chart-col ${hover === i ? "hover" : ""}`} onMouseEnter={() => setHover(i)}>
                <div className="chart-stack wide">
                  {ok > 0 && <div className={`seg ok-neutral ${m.failures === 0 ? "cap" : ""}`} style={{ height: `${(ok / max) * 100}%` }} />}
                  {m.failures > 0 && <div className="seg failure" style={{ height: `${(m.failures / max) * 100}%` }} />}
                </div>
                {hover === i && (
                  <div className={`chart-tip ${i > series.length - 8 ? "left" : ""}`} role="tooltip">
                    <b>{time(m.bucket)}</b>
                    <span><i className="swatch failure" /> {m.failures} failed</span>
                    <span><i className="swatch ok-neutral" /> {ok} succeeded</span>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
      <div className="chart-x" aria-hidden><span>60 min ago</span><span>Now</span></div>
      <table className="sr-only">
        <caption>Requests per minute</caption>
        <thead><tr><th>Minute</th><th>Failed</th><th>Total</th></tr></thead>
        <tbody>{series.filter((m) => m.total).map((m) => <tr key={m.bucket}><td>{m.bucket}</td><td>{m.failures}</td><td>{m.total}</td></tr>)}</tbody>
      </table>
    </div>
  );
}
