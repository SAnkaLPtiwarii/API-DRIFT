import { useEffect, useState } from "react";
import { api, errorMessage } from "../api";
import { useLive } from "../live";
import { href, navigate } from "../router";
import type { InvestigationResult, InvestigationSummary, TrackedEndpoint } from "../types";
import { Report, ReportTags } from "../components/Report";
import { EmptyState, ErrorBanner, formatTime, PageHeader, SeverityBadge, Spinner, timeAgo } from "../components/ui";

export function InvestigationList() {
  const { tick } = useLive();
  const [items, setItems] = useState<InvestigationSummary[] | null>(null);
  const [tracked, setTracked] = useState<TrackedEndpoint[]>([]);
  const [error, setError] = useState("");

  useEffect(() => {
    Promise.all([
      api<{ investigations: InvestigationSummary[] }>("/api/investigations?limit=100"),
      api<{ endpoints: TrackedEndpoint[] }>("/api/snapshots")
    ])
      .then(([inv, snap]) => {
        setItems(inv.investigations);
        setTracked(snap.endpoints);
      })
      .catch((err) => setError(errorMessage(err)));
  }, [tick]);

  return (
    <>
      <PageHeader title="Investigations" subtitle="Each distinct change found by a monitor, with the AI explanation of the likely cause." />
      <ErrorBanner message={error} />
      <section className="panel flush">
        {!items ? <Spinner /> : items.length === 0 ? <EmptyState title="No investigations yet">They are created automatically when a monitor sees a response change.</EmptyState> : (
          <div className="table-wrap borderless"><table>
            <thead><tr><th>When</th><th>Endpoint</th><th>Compared</th><th>Severity</th><th>Summary</th></tr></thead>
            <tbody>{items.map((item) => (
              <tr key={item.id} className="clickable" onClick={() => navigate(`/investigations/${item.id}`)}>
                <td className="nowrap muted" title={formatTime(item.createdAt)}>{timeAgo(item.createdAt)}</td>
                <td><a className="path row-title" href={href(`/investigations/${item.id}`)} onClick={(e) => e.stopPropagation()}>{item.method ? `${item.method} ` : ""}{item.endpoint}</a><div className="muted">{item.service} · {item.kind === "manual" ? "manual" : "automatic"}</div></td>
                <td className="nowrap">{item.baselineEnvironment === item.currentEnvironment ? `${item.currentEnvironment} (release)` : `${item.baselineEnvironment} → ${item.currentEnvironment}`}</td>
                <td><SeverityBadge severity={item.maxSeverity} /> <span className="count">{item.driftCount}</span></td>
                <td className="summary-cell">{item.summary}</td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </section>

      <section className="panel">
        <div className="section-heading"><h2>Tracked endpoints <span className="count">{tracked.length}</span></h2></div>
        <p className="muted">Every endpoint the platform has seen, from monitors or from services pushing samples to <code>POST /api/snapshots</code>.</p>
        {tracked.length > 0 && (
          <div className="table-wrap"><table>
            <thead><tr><th>Endpoint</th><th>Service</th><th>Env</th><th>Status</th><th>Shapes</th><th>Seen</th><th>Last seen</th></tr></thead>
            <tbody>{tracked.map((t, i) => (
              <tr key={i}><td className="path">{t.method} {t.endpoint}</td><td>{t.service}</td><td>{t.environment}</td><td>{t.status}</td><td>{t.shapes}</td><td>{t.seenCount}</td><td className="muted">{timeAgo(t.lastSeenAt)}</td></tr>
            ))}</tbody>
          </table></div>
        )}
      </section>
    </>
  );
}

export function InvestigationDetail({ id }: { id: number }) {
  const [result, setResult] = useState<InvestigationResult | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    api<InvestigationResult>(`/api/investigations/${id}`).then(setResult).catch((err) => setError(errorMessage(err)));
  }, [id]);

  if (!result) return error ? <ErrorBanner message={error} /> : <Spinner />;
  const compared = result.baselineEnvironment === result.currentEnvironment
    ? `${result.currentEnvironment}, compared with its previous release`
    : `${result.currentEnvironment} compared with ${result.baselineEnvironment}`;

  return (
    <>
      <a className="back-link" href={href("/investigations")}>← Investigations</a>
      <PageHeader
        title={`${result.method ? `${result.method} ` : ""}${result.endpoint}`}
        subtitle={<>{result.service} · {compared}{result.createdAt ? ` · ${formatTime(result.createdAt)}` : ""}</>}
        actions={<ReportTags result={result} />}
      />
      <section className="panel"><Report result={result} /></section>
    </>
  );
}
