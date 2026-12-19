import { useEffect, useRef, useState, type ReactNode } from "react";
import { api } from "../api";
import { useAuth } from "../auth";
import { icon, kindLabel, linkFor, useLive } from "../live";
import { Logo } from "../pages/Login";
import { href } from "../router";
import type { AppNotification } from "../types";
import { timeAgo } from "./ui";

const NAV = [
  { path: "", label: "Overview", glyph: "◧" },
  { path: "issues", label: "Issues", glyph: "●" },
  { path: "traffic", label: "Traffic", glyph: "≋" },
  { path: "monitors", label: "Monitors", glyph: "◉" },
  { path: "alerts", label: "Alerts", glyph: "◆" },
  { path: "investigations", label: "Investigations", glyph: "⌕" },
  { path: "knowledge", label: "Knowledge & Ask", glyph: "✦" },
  { path: "debug", label: "Manual compare", glyph: "⇄" }
];

export function Layout({ section, children }: { section: string; children: ReactNode }) {
  const { user, signOut } = useAuth();
  const { connected } = useLive();
  const [menuOpen, setMenuOpen] = useState(false);
  const [navOpen, setNavOpen] = useState(false);

  useEffect(() => setNavOpen(false), [section]);

  const items = user?.role === "admin"
    ? [...NAV, { path: "integrations", label: "Integrations", glyph: "⚙" }, { path: "users", label: "Users", glyph: "☺" }]
    : NAV;

  return (
    <div className={`app-shell ${navOpen ? "nav-open" : ""}`}>
      <aside className="sidebar">
        <a className="brand-mark" href={href("/")}><Logo /> Drift Detective</a>
        <nav aria-label="Main">
          {items.map((item) => (
            <a key={item.path} href={href(`/${item.path}`)} className={`nav-link ${section === item.path ? "active" : ""}`} aria-current={section === item.path ? "page" : undefined}>
              <span className="nav-glyph" aria-hidden>{item.glyph}</span>{item.label}
            </a>
          ))}
        </nav>
        <div className="sidebar-foot">
          <span className={`live-dot ${connected ? "on" : ""}`} aria-hidden /> {connected ? "Live updates on" : "Reconnecting…"}
        </div>
      </aside>

      <div className="main-col">
        <header className="topbar">
          <button className="icon-button nav-toggle" aria-label="Open menu" onClick={() => setNavOpen((v) => !v)}>☰</button>
          <div className="topbar-spacer" />
          <Bell />
          <div className="user-menu">
            <button className="avatar-button" onClick={() => setMenuOpen((v) => !v)} aria-expanded={menuOpen} aria-haspopup="menu">
              <span className="avatar" aria-hidden>{user?.name.slice(0, 1).toUpperCase()}</span>
              <span className="user-name">{user?.name}</span>
            </button>
            {menuOpen && (
              <div className="dropdown" role="menu" onMouseLeave={() => setMenuOpen(false)}>
                <div className="dropdown-head"><b>{user?.name}</b><span className="muted">{user?.email} · {user?.role}</span></div>
                <a role="menuitem" href={href("/account")} onClick={() => setMenuOpen(false)}>Account & password</a>
                <button role="menuitem" className="ghost" onClick={() => void signOut()}>Sign out</button>
              </div>
            )}
          </div>
        </header>
        <main className="content">{children}</main>
      </div>
      {navOpen && <div className="scrim" onClick={() => setNavOpen(false)} />}
    </div>
  );
}

function Bell() {
  const { unread, refreshUnread, tick, desktopEnabled, enableDesktop } = useLive();
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<AppNotification[]>([]);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    api<{ notifications: AppNotification[] }>("/api/notifications?limit=12").then((d) => setItems(d.notifications)).catch(() => {});
  }, [open, tick]);

  useEffect(() => {
    const close = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, []);

  async function markAllRead() {
    await api("/api/notifications/read", { json: {} }).catch(() => {});
    refreshUnread();
    setItems((list) => list.map((n) => ({ ...n, read: true })));
  }

  return (
    <div className="bell" ref={ref}>
      <button className="icon-button" aria-label={`Notifications, ${unread} unread`} onClick={() => setOpen((v) => !v)}>
        <svg width="19" height="19" viewBox="0 0 24 24" aria-hidden><path d="M6 16V11a6 6 0 1 1 12 0v5l1.5 2h-15L6 16Zm4 4a2 2 0 0 0 4 0" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" /></svg>
        {unread > 0 && <span className="bell-count">{unread > 99 ? "99+" : unread}</span>}
      </button>
      {open && (
        <div className="dropdown bell-panel">
          <div className="bell-head">
            <b>Notifications</b>
            {unread > 0 && <button className="ghost small-text" onClick={markAllRead}>Mark all read</button>}
          </div>
          {items.length === 0 ? <p className="muted pad">No alerts yet. They appear here when a monitor finds drift or a failure.</p> : (
            <ul className="bell-list">
              {items.map((n) => (
                <li key={n.id} className={n.read ? "" : "unread"}>
                  <a href={linkFor(n)} onClick={() => setOpen(false)}>
                    <span className={`kind-icon ${n.kind}`} aria-hidden>{icon(n.kind)}</span>
                    <span>
                      <span className="bell-title">{n.title}</span>
                      <span className="muted">{kindLabel(n.kind)} · {timeAgo(n.createdAt)}</span>
                    </span>
                  </a>
                </li>
              ))}
            </ul>
          )}
          <div className="bell-foot">
            <a href={href("/alerts")} onClick={() => setOpen(false)}>View all</a>
            {!desktopEnabled && typeof Notification !== "undefined" && (
              <button className="ghost small-text" onClick={() => void enableDesktop()}>Enable desktop notifications</button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
