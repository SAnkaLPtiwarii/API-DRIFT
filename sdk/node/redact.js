"use strict";
/**
 * Masks personal and secret data before anything leaves the process.
 * Mirrored on the server (backend/src/redact.ts) as a second layer: keep the two in sync.
 *
 * Covers: card numbers (Luhn-checked), Aadhaar, PAN, Indian mobile numbers, emails, UPI ids,
 * JWTs, Bearer/Basic credentials, AWS keys, and values of secret-looking fields
 * (password, otp, cvv, pin, token, authorization, apiKey, secret…).
 */

function luhn(digits) {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

const SECRET_KEYS = "password|passwd|pwd|otp|cvv|cvc|pin|mpin|tpin|secret|token|access_?token|refresh_?token|id_?token|api_?key|apikey|authorization|auth|session|cookie|private_?key|client_?secret";

const RULES = [
  // Before the key rule, so "Authorization: Bearer <token>" never leaves the token behind.
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, "$1 [REDACTED]"],
  // JSON / query / header style:  "password":"x"  password=x  otp: 123456
  [new RegExp(`(["']?(?:${SECRET_KEYS})["']?\\s*[:=]\\s*)("[^"]*"|'[^']*'|[^\\s,;&}]+)`, "gi"), (m, key, value) => (value === "[REDACTED]" || value === "Bearer" || value === "Basic" ? m : `${key}"[REDACTED]"`)],
  [/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, "[JWT]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[AWS_KEY]"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[PRIVATE_KEY]"],
  // Card numbers: 13–19 digits, optional spaces/dashes, Luhn-valid. Keep the last 4 for support.
  [/\b(?:\d[ -]?){12,18}\d\b/g, (m) => {
    const digits = m.replace(/[ -]/g, "");
    return digits.length >= 13 && digits.length <= 19 && luhn(digits) ? `[CARD ****${digits.slice(-4)}]` : m;
  }],
  // Aadhaar: 12 digits, first digit 2-9, optionally grouped 4-4-4.
  [/\b[2-9]\d{3}[ -]?\d{4}[ -]?\d{4}\b/g, "[AADHAAR]"],
  // PAN: AAAAA9999A
  [/\b[A-Z]{3}[PCHFATBLJG][A-Z]\d{4}[A-Z]\b/g, "[PAN]"],
  [/\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/g, "[EMAIL]"],
  // UPI id: name@bank (no dot in the handle part, unlike email)
  [/\b[\w.-]{2,}@(?:ok)?[a-z]{2,}\b(?!\.)/gi, "[UPI]"],
  // Indian mobile numbers: optional +91/0, 10 digits starting 6-9.
  [/(?<![\w])(?:\+91[ -]?|0)?[6-9]\d{4}[ -]?\d{5}(?![\w])/g, "[PHONE]"]
];

function redact(text) {
  if (typeof text !== "string" || !text) return text;
  let out = text;
  for (const [pattern, replacement] of RULES) out = out.replace(pattern, replacement);
  return out;
}

// Deep-redacts string values (and values under secret-looking keys) in a plain object.
const SECRET_KEY_RE = new RegExp(`^(?:${SECRET_KEYS})$`, "i");
function redactValue(value, depth = 0) {
  if (depth > 20 || value === null || value === undefined) return value;
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((v) => redactValue(v, depth + 1));
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = SECRET_KEY_RE.test(k) ? "[REDACTED]" : redactValue(v, depth + 1);
    return out;
  }
  return value;
}

module.exports = { redact, redactValue };
