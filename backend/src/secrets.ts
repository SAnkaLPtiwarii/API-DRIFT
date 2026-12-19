import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { config } from "./config.js";
import { logger } from "./logger.js";

// AES-256-GCM for secrets stored in Postgres (monitor auth headers, webhook URLs, alert emails).
// Format: v1.<iv b64>.<tag b64>.<ciphertext b64>

function loadKey(): Buffer {
  const raw = config.secretsKey.trim();
  if (raw) {
    const key = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
    if (key.length !== 32) throw new Error("SECRETS_KEY must be 32 bytes (64 hex chars or 44 base64 chars).");
    return key;
  }
  logger.warn("SECRETS_KEY is not set; deriving a development key from DATABASE_URL. Set SECRETS_KEY in production.");
  return createHash("sha256").update(`drift-dev-key:${config.databaseUrl}`).digest();
}

let key: Buffer | null = null;
function getKey(): Buffer {
  key ??= loadKey();
  return key;
}

export function encrypt(plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", getKey(), iv);
  const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), data.toString("base64")].join(".");
}

export function decrypt(payload: string): string {
  const [version, iv, tag, data] = payload.split(".");
  if (version !== "v1" || !iv || !tag || !data) throw new Error("Unrecognised encrypted payload.");
  const decipher = createDecipheriv("aes-256-gcm", getKey(), Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8");
}

export function encryptJson(value: unknown): string {
  return encrypt(JSON.stringify(value));
}

export function decryptJson<T>(payload: string): T {
  return JSON.parse(decrypt(payload)) as T;
}

// "https://hooks.slack.com/services/T000/B000/XXXX" -> "hooks.slack.com/…XXXX"
export function maskTarget(target: string): string {
  try {
    const url = new URL(target);
    return `${url.host}/…${url.pathname.slice(-4)}`;
  } catch {
    return target
      .split(",")
      .map((email) => email.trim().replace(/^(.).*(@.*)$/, "$1***$2"))
      .join(", ");
  }
}
