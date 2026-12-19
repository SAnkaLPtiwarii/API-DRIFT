// Server-side copy of sdk/node/redact.js: a second layer so data from older SDKs or hand-written
// clients is masked before it's stored or alerted on. Keep the rules in sync with the SDK.

function luhn(digits: string): boolean {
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

const SECRET_KEYS =
  "password|passwd|pwd|otp|cvv|cvc|pin|mpin|tpin|secret|token|access_?token|refresh_?token|id_?token|api_?key|apikey|authorization|auth|session|cookie|private_?key|client_?secret";

type Rule = [RegExp, string | ((match: string, ...groups: string[]) => string)];

const RULES: Rule[] = [
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, "$1 [REDACTED]"],
  [
    new RegExp(`(["']?(?:${SECRET_KEYS})["']?\\s*[:=]\\s*)("[^"]*"|'[^']*'|[^\\s,;&}]+)`, "gi"),
    (m, key, value) => (value === "[REDACTED]" || value === "Bearer" || value === "Basic" || value === '"[REDACTED]"' ? m : `${key}"[REDACTED]"`)
  ],
  [/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, "[JWT]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[AWS_KEY]"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[PRIVATE_KEY]"],
  [
    /\b(?:\d[ -]?){12,18}\d\b/g,
    (m) => {
      const digits = m.replace(/[ -]/g, "");
      return digits.length >= 13 && digits.length <= 19 && luhn(digits) ? `[CARD ****${digits.slice(-4)}]` : m;
    }
  ],
  [/\b[2-9]\d{3}[ -]?\d{4}[ -]?\d{4}\b/g, "[AADHAAR]"],
  [/\b[A-Z]{3}[PCHFATBLJG][A-Z]\d{4}[A-Z]\b/g, "[PAN]"],
  [/\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/g, "[EMAIL]"],
  [/\b[\w.-]{2,}@(?:ok)?[a-z]{2,}\b(?!\.)/gi, "[UPI]"],
  [/(?<![\w])(?:\+91[ -]?|0)?[6-9]\d{4}[ -]?\d{5}(?![\w])/g, "[PHONE]"]
];

export function redact(text: string): string;
export function redact(text: string | undefined): string | undefined;
export function redact(text: string | undefined): string | undefined {
  if (typeof text !== "string" || !text) return text;
  let out = text;
  for (const [pattern, replacement] of RULES) {
    out = out.replace(pattern, replacement as never);
  }
  return out;
}

const SECRET_KEY_RE = new RegExp(`^(?:${SECRET_KEYS})$`, "i");

export function redactValue(value: unknown, depth = 0): unknown {
  if (depth > 20 || value === null || value === undefined) return value;
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((v) => redactValue(v, depth + 1));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = SECRET_KEY_RE.test(k) ? "[REDACTED]" : redactValue(v, depth + 1);
    return out;
  }
  return value;
}
