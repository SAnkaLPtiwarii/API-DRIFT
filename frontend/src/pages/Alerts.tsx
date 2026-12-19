import { useEffect, useState, type FormEvent } from "react";
import { api, errorMessage } from "../api";
import { useAuth } from "../auth";
import { icon, kindLabel, linkFor, useLive } from "../live";
import type { AlertChannel, AppNotification } from "../types";
import { EmptyState, ErrorBanner, formatTime, PageHeader, SeverityBadge, Spinner, timeAgo } from "../components/ui";

const TYPE_LABEL = { email: "Email", slack: "Slack", webhook: "Webhook (Teams, PagerDuty, custom)" } as const;
const TARGET_PLACEHOLDER = {
  email: "oncall@company.com, dev-team@company.com",
  slack: "https://hooks.slack.com/services/T000/B000/XXXX",
  webhook: "https://example.com/hooks/drift"
} as const;

export function Alerts() {
  const { user } = useAuth();
  const { tick, refreshUnread } = useLive();
  const [items, setItems] = useState<AppNotification[] | null>(null);
  const [channels, setChannels] = useState<AlertChannel[]>([]);
  const [kind, setKind] = useState<"" | AppNotification["kind"]>("");
  const [error, setError] = useState("");
  const [editing, setEditing] = useState<AlertChannel | "new" | null>(null);
  const [testState, setTestState] = useState<Record<number, string>>({});
  const isAdmin = user?.role === "admin";

  const loadChannels = () =>
    api<{ channels: AlertChannel[] }>("/api/alerts/channels").then((d) => setChannels(d.channels)).catch((err) => setError(errorMessage(err)));

  useEffect(() => {
    api<{ notifications: AppNotification[] }>("/api/notifications?limit=100")
      .then((d) => setItems(d.notifications))
      .catch((err) => setError(errorMessage(err)));
  }, [tick]);

  useEffect(() => {
    void loadChannels();
  }, []);

  // Opening the alerts page counts as reading them.
  useEffect(() => {
    if (items?.some((n) => !n.read)) {
      api("/api/notifications/read", { json: { upToId: items[0].id } }).then(refreshUnread).catch(() => {});
    }
  }, [items, refreshUnread]);

  async function sendTest(channel: AlertChannel) {
    setTestState((s) => ({ ...s, [channel.id]: "Sending…" }));
    try {
      await api(`/api/alerts/channels/${channel.id}/test`, { method: "POST" });
      setTestState((s) => ({ ...s, [channel.id]: "✓ Test sent" }));
    } catch (err) {
      setTestState((s) => ({ ...s, [channel.id]: `✕ ${errorMessage(err)}` }));
    }
    void loadChannels();
  }

  async function remove(channel: AlertChannel) {
    if (!confirm(`Delete alert channel "${channel.name}"?`)) return;
    await api(`/api/alerts/channels/${channel.id}`, { method: "DELETE" }).catch((err) => setError(errorMessage(err)));
    void loadChannels();
  }

  const visible = (items ?? []).filter((n) => !kind || n.kind === kind);

  return (
    <>
      <PageHeader title="Alerts" subtitle="Everything the monitors found, and where alerts are sent." />
      <ErrorBanner message={error} />

      <section className="panel">
        <div className="section-heading">
          <h2>Where alerts go</h2>
          {isAdmin && <button onClick={() => setEditing("new")}>+ Add channel</button>}
        </div>
        <p className="muted">
          Every alert shows up on this dashboard as a live pop-up and in the bell. Add channels to also get them by email, Slack or webhook.
          Drift alerts fire once per new change. Failure alerts fire when an API starts failing and again when it recovers.
        </p>
        {channels.length === 0 ? <p className="muted">No external channels yet.</p> : (
          <div className="channel-grid">
            {channels.map((c) => (
              <article key={c.id} className={`channel-card ${c.enabled ? "" : "disabled"}`}>
                <div className="channel-head">
                  <span className={`channel-type ${c.type}`}>{c.type === "email" ? "✉" : c.type === "slack" ? "#" : "⇢"}</span>
                  <div><b>{c.name}</b><div className="muted path">{c.targetHint}</div></div>
                  {!c.enabled && <span className="tag">off</span>}
                </div>
                <div className="channel-rules muted">
                  Drift ≥ <SeverityBadge severity={c.minSeverity} /> · {c.notifyFailures ? "failures on" : "failures off"} · {c.services?.length ? c.services.join(", ") : "all services"}
                </div>
                {c.lastError ? <div className="error-text">Last error: {c.lastError}</div> : c.lastSentAt ? <div className="muted">Last sent {timeAgo(c.lastSentAt)}</div> : null}
                {testState[c.id] && <div className="muted">{testState[c.id]}</div>}
                {isAdmin && (
                  <div className="channel-actions">
                    <button className="secondary small-btn" onClick={() => sendTest(c)}>Send test</button>
                    <button className="secondary small-btn" onClick={() => setEditing(c)}>Edit</button>
                    <button className="danger-ghost small-btn" onClick={() => remove(c)}>Delete</button>
                  </div>
                )}
              </article>
            ))}
          </div>
        )}
        {editing && <ChannelForm channel={editing === "new" ? null : editing} onDone={() => { setEditing(null); void loadChannels(); }} />}
      </section>

      <section className="panel">
        <div className="section-heading">
          <h2>Alert history</h2>
          <div className="segmented" role="group" aria-label="Filter alerts">
            {(["", "drift", "failure", "recovered"] as const).map((k) => (
              <button key={k || "all"} className={kind === k ? "active" : ""} onClick={() => setKind(k)}>{k ? kindLabel(k) : "All"}</button>
            ))}
          </div>
        </div>
        {!items ? <Spinner /> : visible.length === 0 ? <EmptyState title="No alerts">When a monitor finds drift or a failing API, it shows up here.</EmptyState> : (
          <ul className="alert-list">
            {visible.map((n) => (
              <li key={n.id} className={`alert-item ${n.kind}`}>
                <span className={`kind-icon ${n.kind}`} aria-hidden>{icon(n.kind)}</span>
                <div className="alert-body">
                  <div className="alert-top">
                    <a href={linkFor(n)} className="feed-title">{n.title}</a>
                    <span className="muted nowrap" title={formatTime(n.createdAt)}>{timeAgo(n.createdAt)}</span>
                  </div>
                  <div className="muted">{kindLabel(n.kind)} · <SeverityBadge severity={n.severity} />{n.service ? ` · ${n.service}` : ""}</div>
                  <pre className="alert-message">{n.message}</pre>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

function ChannelForm({ channel, onDone }: { channel: AlertChannel | null; onDone: () => void }) {
  const [name, setName] = useState(channel?.name ?? "");
  const [type, setType] = useState<AlertChannel["type"]>(channel?.type ?? "email");
  const [target, setTarget] = useState("");
  const [minSeverity, setMinSeverity] = useState(channel?.minSeverity ?? "medium");
  const [services, setServices] = useState(channel?.services?.join(", ") ?? "");
  const [notifyFailures, setNotifyFailures] = useState(channel?.notifyFailures ?? true);
  const [enabled, setEnabled] = useState(channel?.enabled ?? true);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError("");
    try {
      const payload = {
        name,
        type,
        ...(target.trim() ? { target: target.trim() } : {}),
        minSeverity,
        services: services.split(",").map((s) => s.trim()).filter(Boolean),
        notifyFailures,
        enabled
      };
      await api(channel ? `/api/alerts/channels/${channel.id}` : "/api/alerts/channels", { method: channel ? "PUT" : "POST", json: payload });
      onDone();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="inline-form" onSubmit={submit}>
      <h3>{channel ? `Edit ${channel.name}` : "New alert channel"}</h3>
      <div className="field-grid">
        <label>Name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="On-call inbox" required /></label>
        <label>Type
          <select value={type} onChange={(e) => setType(e.target.value as AlertChannel["type"])}>
            {(Object.keys(TYPE_LABEL) as AlertChannel["type"][]).map((t) => <option key={t} value={t}>{TYPE_LABEL[t]}</option>)}
          </select>
        </label>
      </div>
      <label>{type === "email" ? "Email addresses" : "Webhook URL"} {channel && <span className="muted">leave blank to keep {channel.targetHint}</span>}
        <input className="mono" value={target} onChange={(e) => setTarget(e.target.value)} placeholder={TARGET_PLACEHOLDER[type]} required={!channel} autoComplete="off" />
      </label>
      <div className="field-grid">
        <label>Send drift alerts of severity
          <select value={minSeverity} onChange={(e) => setMinSeverity(e.target.value as AlertChannel["minSeverity"])}>
            <option value="high">High only</option>
            <option value="medium">Medium and high</option>
            <option value="low">All</option>
          </select>
        </label>
        <label>Only these services <span className="muted">comma-separated, blank = all</span><input value={services} onChange={(e) => setServices(e.target.value)} placeholder="voucher-service, flights" /></label>
      </div>
      <label className="inline-check"><input type="checkbox" checked={notifyFailures} onChange={(e) => setNotifyFailures(e.target.checked)} /> Also send "API failing" and "recovered" alerts</label>
      <label className="inline-check"><input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /> Enabled</label>
      <ErrorBanner message={error} />
      <div className="actions">
        <button type="button" className="secondary" onClick={onDone}>Cancel</button>
        <button type="submit" disabled={saving}>{saving ? "Saving…" : "Save channel"}</button>
      </div>
    </form>
  );
}
