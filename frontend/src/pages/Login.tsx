import { useState, type FormEvent } from "react";
import { errorMessage } from "../api";
import { useAuth } from "../auth";

export function Login() {
  const { signIn, setup, setupRequired } = useAuth();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      if (setupRequired) await setup(name, email, password);
      else await signIn(email, password);
    } catch (err) {
      setError(errorMessage(err, "Could not sign in."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth-screen">
      <aside className="auth-brand">
        <div className="brand-mark large"><Logo /> API Drift Detective</div>
        <div className="auth-pitch">
          <h1>Know the moment an API breaks — before your users do.</h1>
          <ul className="auth-points">
            <li><b>Watches every environment</b><span>Calls your dev, UAT and prod APIs on a schedule. No copy-pasting responses.</span></li>
            <li><b>Explains what changed</b><span>Field-level drift with an AI diagnosis grounded in your own docs and code.</span></li>
            <li><b>Alerts where you are</b><span>Live toasts on the dashboard, email, Slack or any webhook.</span></li>
          </ul>
        </div>
        <MiniDiff />
      </aside>

      <main className="auth-panel">
        <form className="auth-card" onSubmit={submit} noValidate>
          <div className="brand-mark mobile-only"><Logo /> API Drift Detective</div>
          <h2>{setupRequired ? "Create the admin account" : "Sign in"}</h2>
          <p className="muted auth-lead">
            {setupRequired
              ? "First run: this account manages monitors, alert channels and users."
              : "Use the account your admin created for you."}
          </p>

          {setupRequired && (
            <label>Full name
              <input autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} required autoFocus />
            </label>
          )}
          <label>Work email
            <input type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus={!setupRequired} />
          </label>
          <label>
            <span className="label-row">Password {setupRequired && <span className="muted">at least 10 characters</span>}</span>
            <div className="password-field">
              <input
                type={showPassword ? "text" : "password"}
                autoComplete={setupRequired ? "new-password" : "current-password"}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                minLength={setupRequired ? 10 : 1}
              />
              <button type="button" className="ghost" onClick={() => setShowPassword((v) => !v)} aria-label={showPassword ? "Hide password" : "Show password"}>
                {showPassword ? "Hide" : "Show"}
              </button>
            </div>
          </label>

          {error && <div className="error-banner" role="alert">{error}</div>}

          <button className="block" type="submit" disabled={busy || !email || !password || (setupRequired && (!name || password.length < 10))}>
            {busy ? "Please wait…" : setupRequired ? "Create account and continue" : "Sign in"}
          </button>
          {!setupRequired && <p className="muted fine-print">Forgot your password? Ask an admin to reset your account.</p>}
        </form>
      </main>
    </div>
  );
}

export function Logo() {
  return (
    <svg width="26" height="26" viewBox="0 0 32 32" aria-hidden>
      <rect width="32" height="32" rx="9" fill="#6659c6" />
      <path d="M8 20.5c3-6 5-6 8 0s5 6 8 0" stroke="#fff" strokeWidth="2.4" fill="none" strokeLinecap="round" />
      <circle cx="16" cy="11" r="2.6" fill="#c9c2ff" />
    </svg>
  );
}

function MiniDiff() {
  return (
    <div className="mini-diff" aria-hidden>
      <div className="mini-diff-head"><span className="status-badge status-drift">▲ Drift</span> GET /vouchers · uat vs dev</div>
      <code><span className="del">-  "id": 123,</span></code>
      <code><span className="add">+  "id": "123",</span></code>
      <code><span className="del">-  "fare": 499</span></code>
      <code><span className="add">+  "fareDetails": {"{"} "amount": 499 {"}"}</span></code>
    </div>
  );
}
