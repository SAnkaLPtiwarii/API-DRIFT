// Fetch wrapper: sends the session cookie, adds the CSRF header on writes,
// and tells the app to show the sign-in screen when the session expires.

let csrfToken = "";
let onUnauthorized: () => void = () => {};

export function setCsrfToken(token: string) {
  csrfToken = token;
}

export function setUnauthorizedHandler(handler: () => void) {
  onUnauthorized = handler;
}

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly details?: unknown) {
    super(message);
  }
}

export async function api<T>(url: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
  const { json, ...rest } = init;
  const method = (rest.method ?? (json !== undefined ? "POST" : "GET")).toUpperCase();
  const headers = new Headers(rest.headers);
  if (json !== undefined) headers.set("content-type", "application/json");
  if (!["GET", "HEAD"].includes(method) && csrfToken) headers.set("x-csrf-token", csrfToken);

  const response = await fetch(url, {
    ...rest,
    method,
    headers,
    credentials: "same-origin",
    body: json !== undefined ? JSON.stringify(json) : rest.body
  });

  let data: unknown = null;
  const text = await response.text();
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { error: text };
  }

  if (!response.ok) {
    const body = (data ?? {}) as { error?: string; message?: string; details?: unknown };
    if (response.status === 401 && !url.startsWith("/api/auth/")) onUnauthorized();
    throw new ApiError(body.message ?? body.error ?? `Request failed (${response.status}).`, response.status, body.details);
  }
  return data as T;
}

export const errorMessage = (error: unknown, fallback = "Something went wrong.") =>
  error instanceof Error ? error.message : fallback;
