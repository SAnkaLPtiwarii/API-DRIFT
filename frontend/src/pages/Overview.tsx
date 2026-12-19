import { useEffect, useState } from "react";
import { api, errorMessage } from "../api";
import { useAuth } from "../auth";
import { icon, kindLabel, linkFor, useLive } from "../live";
import { href } from "../router";
import type { Monitor, Overview as OverviewData } from "../types";
import { issueWhere } from "./Issues";
import { EmptyState, ErrorBanner, PageHeader, Spinner, StatusBadge, timeAgo } from "../components/ui";

export function Overview() {
  const { user } = useAuth();
  const { tick } = useLive();
  const [data, setData] = useState<OverviewData | null>(null);
  const [monitors, setMonitors] = useState<Monitor[]>([]);
  const [error, setError] = useState("");

  useEffect(() => {
    Promise.all([api<OverviewData>("/api/overview"), api<{ monitors: Monitor[] }>("/api/monitors")])
      .then(([overview, list]) => {
        setData(overview);
        setMonitors(list.monitors);
        setError("");
      })
      .catch((err) => setError(errorMessage(err)));
  }, [tick]);

  if (!data) return error ? <ErrorBanner message={error} /> : <Spinner />;

  const m = data.monitors;
  const problems = monitors.filter((mon) => mon.enabled && (mon.lastStatus === "failing" || mon.lastStatus === "drift"));

  return (
    <>
      <PageHeader
        title="Overview"
        subtitle={`${data.traffic1h.total.toLocaleString()} requests in the last hour from instrumented services · ${m.enabled} scheduled monitor${m.enabled === 1 ? "" : "s"}`}
        actions={user?.role === "admin" && <a className="button" href={href("/monitors/new")}>+ New monitor</a>}
      />
      <ErrorBanner message={error} />

      <div className="stat-grid">
        <StatTile label="Open issues" value={data.issues.open} status="failing" hint={data.issues.open ? `${data.issues.openOccurrences.toLocaleString()} failed requests` : "No failures in live traffic"} href="/issues" />
        <StatTile label="Monitors failing" value={m.failing} status="failing" hint="Non-2xx, timeout or unreachable" href="/monitors" />
        <StatTile label="Drifting" value={m.drift} status="drift" hint="Response shape differs from baseline" href="/monitors" />
        <StatTile label="Alerts in 24h" value={(data.alerts24h.drift ?? 0) + (data.alerts24h.failure ?? 0)} hint={`${data.alerts24h.drift ?? 0} drift · ${data.alerts24h.failure ?? 0} ${data.alerts24h.failure === 1 ? "failure" : "failures"}`} />
      </div>

      {data.openIssues.length > 0 && (
        <section className="panel">
          <div className="section-heading"><h2>Failing right now</h2><a href={href("/issues")}>All issues →</a></div>
          <ul className="attention-list">
            {data.openIssues.map((issue) => (
              <li key={issue.id}>
                <a href={href(`/issues/${issue.id}`)}>
                  <span className="status-badge status-failing"><span aria-hidden>●</span> {issue.statusCode ?? "ERR"}</span>
                  <span className="attention-main">
                    <b>{issue.message}</b>
                    <span className="muted path">{issueWhere(issue as never)} · {issue.service} · {issue.environment}</span>
                  </span>
                  <span className="muted nowrap">{issue.occurrences.toLocaleString()}× · {timeAgo(issue.lastSeenAt)}</span>
                </a>
              </li>
            ))}
          </ul>
        </section>
      )}

      {m.total === 0 && data.traffic1h.total === 0 ? (
        <section className="panel">
          <EmptyState title="Connect your first service" action={user?.role === "admin" ? <a className="button" href={href("/integrations")}>Set up the SDK</a> : undefined}>
            Add the agent to a backend and every failing request appears here, with its logs, within seconds. You can also add scheduled <a href={href("/monitors")}>monitors</a> that compare dev, UAT and prod.
          </EmptyState>
        </section>
      ) : (
        <div className="two-col">
          <section className="panel">
            <div className="section-heading"><h2>Scheduled monitors</h2><a href={href("/monitors")}>All monitors →</a></div>
            {m.total === 0 ? (
              <p className="muted">No scheduled monitors. Live traffic is covered by the SDK; <a href={href("/monitors/new")}>add a monitor</a> to also compare dev, UAT and prod on a schedule.</p>
            ) : problems.length === 0 ? (
              <div className="all-clear"><span className="status-badge status-ok">✓ All clear</span><p className="muted">Every active monitor matches its baseline and is responding.</p></div>
            ) : (
              <ul className="attention-list">
                {problems.map((mon) => (
                  <li key={mon.id}>
                    <a href={href(`/monitors/${mon.id}`)}>
                      <StatusBadge status={mon.lastStatus ?? "pending"} />
                      <span className="attention-main">
                        <b>{mon.name}</b>
                        <span className="muted path">{mon.method} {mon.path}</span>
                      </span>
                      <span className="env-chips">
                        {mon.latest.map((run) => (
                          <span key={run.environment} className={`env-chip ${!run.ok ? "bad" : run.outcome === "investigated" || run.outcome === "known_drift" ? "warn" : "good"}`}>{run.environment}</span>
                        ))}
                      </span>
                    </a>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="panel">
            <div className="section-heading"><h2>Alerts, last 14 days</h2></div>
            <DailyChart days={data.daily} />
          </section>
        </div>
      )}

      <section className="panel">
        <div className="section-heading"><h2>Recent alerts</h2><a href={href("/alerts")}>View all →</a></div>
        {data.recent.length === 0 ? <p className="muted">Nothing yet.</p> : (
          <ul className="feed">
            {data.recent.map((n) => (
              <li key={n.id}>
                <span className={`kind-icon ${n.kind}`} aria-hidden>{icon(n.kind)}</span>
                <a href={linkFor(n)} className="feed-title">{n.title}</a>
                <span className="muted">{kindLabel(n.kind)}{n.service ? ` · ${n.service}` : ""} · {timeAgo(n.createdAt)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

function StatTile({ label, value, hint, status, href: link }: { label: string; value: number; hint: string; status?: string; href?: string }) {
  const Tag = link ? "a" : "div";
  return (
    <Tag href={link ? href(link) : undefined} className={`stat-tile ${link ? "link" : ""} ${status && value > 0 ? `tile-${status}` : ""}`}>
      <div className="stat-label">{status && <span className={`tile-dot ${status}`} aria-hidden />}{label}</div>
      <div className="stat-value">{value}</div>
      <div className="muted">{hint}</div>
    </Tag>
  );
}

// Stacked columns: failures (critical) under drift (serious). 2px surface gap between segments,
// rounded data-end, hover tooltip per day, legend, and a screen-reader table.
function DailyChart({ days }: { days: OverviewData["daily"] }) {
  const [hover, setHover] = useState<number | null>(null);
  const max = Math.max(1, ...days.map((d) => d.drift + d.failure));
  const top = max <= 4 ? max : Math.ceil(max / 5) * 5;
  const total = days.reduce((sum, d) => sum + d.drift + d.failure, 0);
  const label = (day: string) => new Date(`${day}T00:00:00`).toLocaleDateString(undefined, { month: "short", day: "numeric" });

  return (
    <div className="chart">
      <div className="chart-legend">
        <span><i className="swatch failure" /> API failing</span>
        <span><i className="swatch drift" /> Drift detected</span>
        <span className="muted">{total} total</span>
      </div>
      <div className="chart-plot" onMouseLeave={() => setHover(null)}>
        <div className="chart-axis" aria-hidden><span>{top}</span><span>0</span></div>
        <div className="chart-bars">
          {days.map((d, i) => {
            const failH = (d.failure / top) * 100;
            const driftH = (d.drift / top) * 100;
            return (
              <div key={d.day} className={`chart-col ${hover === i ? "hover" : ""}`} onMouseEnter={() => setHover(i)} onFocus={() => setHover(i)} tabIndex={0} aria-label={`${label(d.day)}: ${d.failure} failures, ${d.drift} drift`}>
                <div className="chart-stack">
                  {d.drift > 0 && <div className={`seg drift ${d.failure === 0 ? "cap" : ""}`} style={{ height: `${driftH}%` }} />}
                  {d.failure > 0 && <div className={`seg failure ${d.drift === 0 ? "cap" : ""}`} style={{ height: `${failH}%` }} />}
                </div>
                {hover === i && (
                  <div className={`chart-tip ${i > days.length - 4 ? "left" : ""}`} role="tooltip">
                    <b>{label(d.day)}</b>
                    <span><i className="swatch failure" /> {d.failure} failing</span>
                    <span><i className="swatch drift" /> {d.drift} drift</span>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
      <div className="chart-x" aria-hidden><span>{label(days[0].day)}</span><span>Today</span></div>
      <table className="sr-only">
        <caption>Alerts per day</caption>
        <thead><tr><th>Day</th><th>Failures</th><th>Drift</th></tr></thead>
        <tbody>{days.map((d) => <tr key={d.day}><td>{d.day}</td><td>{d.failure}</td><td>{d.drift}</td></tr>)}</tbody>
      </table>
    </div>
  );
}
