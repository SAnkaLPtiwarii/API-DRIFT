import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import express from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { config } from "./config.js";
import { pool } from "./db.js";
import { asyncRouter } from "./http.js";
import { logger } from "./logger.js";

const scrypt = promisify(scryptCb) as (password: string, salt: Buffer, keylen: number, options: object) => Promise<Buffer>;

export type Role = "admin" | "viewer";
export type AuthUser = { id: number; email: string; name: string; role: Role };

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser;
      csrfToken?: string;
    }
  }
}

export const SESSION_COOKIE = "drift_session";
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

// ---------------------------------------------------------------------------
// Passwords: scrypt (memory-hard, built into Node, no native deps).
// Stored as scrypt$N$r$p$salt$hash.
// ---------------------------------------------------------------------------
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scrypt(password, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return ["scrypt", SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString("base64"), hash.toString("base64")].join("$");
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, N, r, p, salt, hash] = stored.split("$");
  if (scheme !== "scrypt" || !salt || !hash) return false;
  const expected = Buffer.from(hash, "base64");
  const actual = await scrypt(password, Buffer.from(salt, "base64"), expected.length, {
    N: Number(N),
    r: Number(r),
    p: Number(p)
  });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// Spent on unknown emails too, so response time doesn't reveal which accounts exist.
let dummyHash: Promise<string> | null = null;

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    const name = part.slice(0, index).trim();
    try {
      cookies[name] = decodeURIComponent(part.slice(index + 1).trim());
    } catch {
      // Ignore malformed cookie values.
    }
  }
  return cookies;
}

function setSessionCookie(res: express.Response, token: string, maxAgeMs: number) {
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: config.cookieSecure,
    // Lax (not Strict) so links in alert emails open the dashboard already signed in.
    // Cross-site POSTs are still blocked by SameSite and by the CSRF header check.
    sameSite: "lax",
    path: "/",
    maxAge: maxAgeMs
  });
}

async function createSession(req: express.Request, res: express.Response, userId: number) {
  const token = randomBytes(32).toString("base64url");
  const csrfToken = randomBytes(24).toString("base64url");
  const ttlMs = config.sessionTtlHours * 3600 * 1000;
  await pool!.query(
    `INSERT INTO sessions (token_hash, user_id, csrf_token, expires_at, user_agent, ip)
     VALUES ($1, $2, $3, NOW() + make_interval(secs => $4::double precision), $5, $6)`,
    [sha256(token), userId, csrfToken, ttlMs / 1000, req.get("user-agent")?.slice(0, 300) ?? null, req.ip ?? null]
  );
  await pool!.query("UPDATE users SET last_login_at = NOW() WHERE id = $1", [userId]);
  setSessionCookie(res, token, ttlMs);
  return csrfToken;
}

async function loadSession(token: string): Promise<{ user: AuthUser; csrfToken: string } | null> {
  const result = await pool!.query(
    `SELECT u.id, u.email, u.name, u.role, s.csrf_token
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > NOW()`,
    [sha256(token)]
  );
  const row = result.rows[0];
  if (!row) return null;
  return { user: { id: Number(row.id), email: row.email, name: row.name, role: row.role }, csrfToken: row.csrf_token };
}

export async function purgeExpiredSessions(): Promise<number> {
  if (!pool) return 0;
  const result = await pool.query("DELETE FROM sessions WHERE expires_at < NOW()");
  return result.rowCount ?? 0;
}

// ---------------------------------------------------------------------------
// Middleware
// ---------------------------------------------------------------------------
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

// Attaches req.user when a valid session cookie is present. Never rejects.
export async function loadUser(req: express.Request, _res: express.Response, next: express.NextFunction) {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (!token || !pool) return next();
  try {
    const session = await loadSession(token);
    if (session) {
      req.user = session.user;
      req.csrfToken = session.csrfToken;
    }
  } catch (error) {
    logger.error({ err: error }, "loading session failed");
  }
  next();
}

// 401 without a session; 403 for state-changing requests without the matching CSRF header.
export function requireAuth(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (!req.user) return res.status(401).json({ error: "Sign in required." });
  if (!SAFE_METHODS.has(req.method)) {
    const sent = req.get("x-csrf-token") ?? "";
    const expected = req.csrfToken ?? "";
    if (!sent || sent.length !== expected.length || !timingSafeEqual(Buffer.from(sent), Buffer.from(expected))) {
      return res.status(403).json({ error: "Missing or invalid CSRF token. Reload the page and try again." });
    }
  }
  next();
}

export function requireAdmin(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (req.user?.role !== "admin") return res.status(403).json({ error: "Admin access required." });
  next();
}

// ---------------------------------------------------------------------------
// Routes: /api/auth/*
// ---------------------------------------------------------------------------
const credentialsSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: z.string().min(1).max(200)
});

const newUserSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  name: z.string().trim().min(1).max(100),
  password: z.string().min(10, "Password must be at least 10 characters.").max(200),
  role: z.enum(["admin", "viewer"]).default("viewer")
});

const loginLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: config.loginAttemptsPer15Min,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  // Per IP + email, so one attacker can't lock out everyone behind the same NAT.
  keyGenerator: (req) => `${req.ip}|${String(req.body?.email ?? "").toLowerCase()}`,
  skipSuccessfulRequests: true,
  message: { error: "Too many sign-in attempts. Try again in 15 minutes." }
});

async function userCount(): Promise<number> {
  const result = await pool!.query("SELECT COUNT(*)::int AS count FROM users");
  return result.rows[0].count;
}

function publicUser(row: Record<string, unknown>) {
  return {
    id: Number(row.id),
    email: row.email as string,
    name: row.name as string,
    role: row.role as Role,
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at ?? null
  };
}

export const authRouter = asyncRouter();

authRouter.use((_req, res, next) => {
  if (!pool) return res.status(503).json({ error: "DATABASE_URL is not configured." });
  next();
});

// Tells the UI whether to show "create the first admin" instead of the sign-in form.
authRouter.get("/status", async (req, res) => {
  res.json({ setupRequired: (await userCount()) === 0, signedIn: Boolean(req.user) });
});

// First-run setup: only works while there are no users; the first account becomes admin.
authRouter.post("/setup", loginLimiter, async (req, res) => {
  const parsed = newUserSchema.omit({ role: true }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid input." });

  const client = await pool!.connect();
  try {
    await client.query("BEGIN");
    await client.query("LOCK TABLE users IN EXCLUSIVE MODE");
    const count = await client.query("SELECT COUNT(*)::int AS count FROM users");
    if (count.rows[0].count > 0) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "Setup is already complete. Sign in instead." });
    }
    const inserted = await client.query(
      `INSERT INTO users (email, name, password_hash, role) VALUES ($1, $2, $3, 'admin') RETURNING id, email, name, role`,
      [parsed.data.email, parsed.data.name, await hashPassword(parsed.data.password)]
    );
    await client.query("COMMIT");
    const user = publicUser(inserted.rows[0]);
    const csrfToken = await createSession(req, res, user.id);
    logger.info({ userId: user.id }, "initial admin created");
    return res.status(201).json({ user, csrfToken });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
});

authRouter.post("/login", loginLimiter, async (req, res) => {
  const parsed = credentialsSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Enter a valid email and password." });

  const result = await pool!.query("SELECT * FROM users WHERE lower(email) = $1", [parsed.data.email]);
  const row = result.rows[0];
  dummyHash ??= hashPassword(randomBytes(16).toString("hex"));
  const valid = await verifyPassword(parsed.data.password, row?.password_hash ?? (await dummyHash));
  if (!row || !valid) {
    logger.warn({ email: parsed.data.email, ip: req.ip }, "failed sign-in");
    return res.status(401).json({ error: "Incorrect email or password." });
  }

  const csrfToken = await createSession(req, res, Number(row.id));
  res.json({ user: publicUser(row), csrfToken });
});

authRouter.post("/logout", async (req, res) => {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (token) await pool!.query("DELETE FROM sessions WHERE token_hash = $1", [sha256(token)]);
  res.clearCookie(SESSION_COOKIE, { path: "/" });
  res.json({ ok: true });
});

authRouter.get("/me", (req, res) => {
  if (!req.user) return res.status(401).json({ error: "Not signed in." });
  res.json({ user: req.user, csrfToken: req.csrfToken });
});

// ---------------------------------------------------------------------------
// Routes: /api/users (admin)
// ---------------------------------------------------------------------------
export const usersRouter = asyncRouter();

usersRouter.get("/", requireAdmin, async (_req, res) => {
  const result = await pool!.query("SELECT * FROM users ORDER BY id");
  res.json({ users: result.rows.map(publicUser) });
});

usersRouter.post("/", requireAdmin, async (req, res) => {
  const parsed = newUserSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid input." });
  try {
    const result = await pool!.query(
      `INSERT INTO users (email, name, password_hash, role) VALUES ($1, $2, $3, $4) RETURNING *`,
      [parsed.data.email, parsed.data.name, await hashPassword(parsed.data.password), parsed.data.role]
    );
    res.status(201).json({ user: publicUser(result.rows[0]) });
  } catch (error) {
    if ((error as { code?: string }).code === "23505") {
      return res.status(409).json({ error: "A user with that email already exists." });
    }
    throw error;
  }
});

usersRouter.delete("/:id", requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "Invalid user id." });
  if (id === req.user!.id) return res.status(400).json({ error: "You can't delete your own account." });
  const result = await pool!.query("DELETE FROM users WHERE id = $1", [id]);
  if (!result.rowCount) return res.status(404).json({ error: "User not found." });
  res.json({ deleted: true });
});

// Any signed-in user can change their own password; other sessions are signed out.
usersRouter.post("/me/password", async (req, res) => {
  const parsed = z
    .object({ currentPassword: z.string().min(1).max(200), newPassword: z.string().min(10).max(200) })
    .safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "New password must be at least 10 characters." });
  const result = await pool!.query("SELECT password_hash FROM users WHERE id = $1", [req.user!.id]);
  if (!(await verifyPassword(parsed.data.currentPassword, result.rows[0].password_hash))) {
    return res.status(400).json({ error: "Current password is incorrect." });
  }
  await pool!.query("UPDATE users SET password_hash = $1 WHERE id = $2", [
    await hashPassword(parsed.data.newPassword),
    req.user!.id
  ]);
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  await pool!.query("DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2", [req.user!.id, sha256(token ?? "")]);
  res.json({ ok: true });
});
