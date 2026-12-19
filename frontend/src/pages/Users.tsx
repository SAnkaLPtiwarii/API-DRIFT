import { useEffect, useState, type FormEvent } from "react";
import { api, errorMessage } from "../api";
import { useAuth } from "../auth";
import type { User } from "../types";
import { ErrorBanner, PageHeader, Spinner, timeAgo } from "../components/ui";

export function Users() {
  const { user: me } = useAuth();
  const [users, setUsers] = useState<User[] | null>(null);
  const [error, setError] = useState("");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState<User["role"]>("viewer");
  const [message, setMessage] = useState("");

  const load = () => api<{ users: User[] }>("/api/users").then((d) => setUsers(d.users)).catch((err) => setError(errorMessage(err)));
  useEffect(() => {
    void load();
  }, []);

  async function create(event: FormEvent) {
    event.preventDefault();
    setError("");
    setMessage("");
    try {
      await api("/api/users", { json: { name, email, password, role } });
      setMessage(`Created ${email}. Share the password with them securely; they can change it under Account.`);
      setName("");
      setEmail("");
      setPassword("");
      void load();
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  async function remove(user: User) {
    if (!confirm(`Remove ${user.email}? They are signed out immediately.`)) return;
    await api(`/api/users/${user.id}`, { method: "DELETE" }).catch((err) => setError(errorMessage(err)));
    void load();
  }

  return (
    <>
      <PageHeader title="Users" subtitle="Admins manage monitors, alert channels and users. Viewers see everything and can run checks." />
      <ErrorBanner message={error} />
      <section className="panel flush">
        {!users ? <Spinner /> : (
          <div className="table-wrap borderless"><table>
            <thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Last sign-in</th><th /></tr></thead>
            <tbody>{users.map((u) => (
              <tr key={u.id}>
                <td>{u.name}{u.id === me?.id && <span className="tag">you</span>}</td>
                <td>{u.email}</td>
                <td><span className={`tag ${u.role === "admin" ? "purple" : ""}`}>{u.role}</span></td>
                <td className="muted">{timeAgo(u.lastLoginAt)}</td>
                <td className="right">{u.id !== me?.id && <button className="danger-ghost small-btn" onClick={() => remove(u)}>Remove</button>}</td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </section>
      <section className="panel">
        <h2 className="form-section">Add a user</h2>
        <form onSubmit={create}>
          <div className="field-grid four">
            <label>Name<input value={name} onChange={(e) => setName(e.target.value)} required /></label>
            <label>Email<input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required /></label>
            <label>Temporary password<input type="text" value={password} onChange={(e) => setPassword(e.target.value)} minLength={10} required autoComplete="off" /></label>
            <label>Role<select value={role} onChange={(e) => setRole(e.target.value as User["role"])}><option value="viewer">Viewer</option><option value="admin">Admin</option></select></label>
          </div>
          {message && <div className="success-banner">{message}</div>}
          <div className="actions"><button type="submit">Add user</button></div>
        </form>
      </section>
    </>
  );
}

export function Account() {
  const { user } = useAuth();
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError("");
    setMessage("");
    try {
      await api("/api/users/me/password", { json: { currentPassword, newPassword } });
      setMessage("Password changed. Other devices were signed out.");
      setCurrentPassword("");
      setNewPassword("");
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  return (
    <>
      <PageHeader title="Account" subtitle={`${user?.name} · ${user?.email} · ${user?.role}`} />
      <section className="panel narrow-panel">
        <h2 className="form-section">Change password</h2>
        <form onSubmit={submit}>
          <label>Current password<input type="password" autoComplete="current-password" value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} required /></label>
          <label>New password <span className="muted">at least 10 characters</span><input type="password" autoComplete="new-password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} minLength={10} required /></label>
          <ErrorBanner message={error} />
          {message && <div className="success-banner">{message}</div>}
          <div className="actions"><button type="submit">Update password</button></div>
        </form>
      </section>
    </>
  );
}
