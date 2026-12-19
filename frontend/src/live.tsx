import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { api } from "./api";
import { href } from "./router";
import type { AppNotification } from "./types";

// One EventSource per tab (/api/events). Drives toasts, the unread bell, optional desktop
// notifications, and a `tick` that pages use to refresh when a monitor run finishes.

type Toast = AppNotification & { toastId: number };

type LiveState = {
  unread: number;
  tick: number;
  connected: boolean;
  refreshUnread: () => void;
  desktopEnabled: boolean;
  enableDesktop: () => Promise<void>;
};

const LiveContext = createContext<LiveState | null>(null);
const DESKTOP_KEY = "drift.desktopNotifications";

export function LiveProvider({ children }: { children: ReactNode }) {
  const [unread, setUnread] = useState(0);
  const [tick, setTick] = useState(0);
  const [connected, setConnected] = useState(false);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [desktopEnabled, setDesktopEnabled] = useState(
    () => typeof Notification !== "undefined" && Notification.permission === "granted" && localStorage.getItem(DESKTOP_KEY) === "1"
  );
  const desktopRef = useRef(desktopEnabled);
  desktopRef.current = desktopEnabled;
  const nextId = useRef(1);

  const refreshUnread = useCallback(() => {
    api<{ unread: number }>("/api/notifications?limit=1")
      .then((data) => setUnread(data.unread))
      .catch(() => {});
  }, []);

  const dismiss = useCallback((toastId: number) => setToasts((list) => list.filter((t) => t.toastId !== toastId)), []);

  useEffect(() => {
    refreshUnread();
    const source = new EventSource("/api/events");
    source.onopen = () => setConnected(true);
    source.onerror = () => setConnected(false);
    source.addEventListener("notification", (event) => {
      const { notification } = JSON.parse((event as MessageEvent).data) as { notification: AppNotification };
      const toastId = nextId.current++;
      setToasts((list) => [...list.slice(-3), { ...notification, toastId }]);
      setUnread((count) => count + 1);
      setTick((t) => t + 1);
      // Failures and drift stay until dismissed; recoveries fade on their own.
      if (notification.kind === "recovered") setTimeout(() => dismiss(toastId), 8000);
      if (desktopRef.current && document.visibilityState !== "visible") {
        const n = new Notification(notification.title, { body: notification.message.split("\n")[0], tag: `drift-${notification.id}` });
        n.onclick = () => {
          window.focus();
          window.location.hash = linkFor(notification).slice(1);
        };
      }
    });
    source.addEventListener("monitor_run", () => setTick((t) => t + 1));
    return () => source.close();
  }, [refreshUnread, dismiss]);

  const enableDesktop = async () => {
    if (typeof Notification === "undefined") return;
    const permission = await Notification.requestPermission();
    const enabled = permission === "granted";
    localStorage.setItem(DESKTOP_KEY, enabled ? "1" : "0");
    setDesktopEnabled(enabled);
  };

  return (
    <LiveContext.Provider value={{ unread, tick, connected, refreshUnread, desktopEnabled, enableDesktop }}>
      {children}
      <div className="toast-stack" role="region" aria-live="polite" aria-label="Alerts">
        {toasts.map((toast) => (
          <div key={toast.toastId} className={`toast ${toast.kind} sev-${toast.severity}`}>
            <div className="toast-icon" aria-hidden>{icon(toast.kind)}</div>
            <div className="toast-body">
              <div className="toast-kicker">{kindLabel(toast.kind)} · {toast.severity}{toast.environment ? ` · ${toast.environment}` : ""}</div>
              <a className="toast-title" href={linkFor(toast)} onClick={() => dismiss(toast.toastId)}>{toast.title}</a>
              <p>{toast.message.split("\n").slice(0, 3).join(" ")}</p>
            </div>
            <button className="icon-button" aria-label="Dismiss" onClick={() => dismiss(toast.toastId)}>✕</button>
          </div>
        ))}
      </div>
    </LiveContext.Provider>
  );
}

export function useLive(): LiveState {
  const ctx = useContext(LiveContext);
  if (!ctx) throw new Error("useLive outside LiveProvider");
  return ctx;
}

export function linkFor(n: { investigationId: number | null; monitorId: number | null; issueId?: number | null }): string {
  if (n.issueId) return href(`/issues/${n.issueId}`);
  if (n.investigationId) return href(`/investigations/${n.investigationId}`);
  if (n.monitorId) return href(`/monitors/${n.monitorId}`);
  return href("/alerts");
}

export const icon = (kind: string) => (kind === "failure" ? "●" : kind === "recovered" ? "✓" : "▲");
export const kindLabel = (kind: string) => (kind === "failure" ? "API failing" : kind === "recovered" ? "Recovered" : "Drift detected");
