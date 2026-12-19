import { config } from "./config.js";
import { pool } from "./db.js";
import { assignSeverity } from "./driftDetector.js";
import { compareShapes, shapeHash, shapeOf, type Shape } from "./shape.js";
import { findInvestigationForShapes, runInvestigation } from "./investigate.js";
import { logger } from "./logger.js";
import { notify } from "./notify.js";

export type SnapshotInput = {
  service: string;
  environment: string;
  method: string;
  endpoint: string;
  status: number;
  body?: unknown; // required at runtime by snapshotSchema; zod infers unknown as optional
  baselineEnvironment?: string;
  // Set when the snapshot came from a scheduled monitor (links the alert to it).
  monitorId?: number;
};

export type SnapshotOutcome =
  | { status: "no_baseline"; snapshotId: number }
  | { status: "unchanged"; snapshotId: number; baselineSnapshotId: number }
  | { status: "known_drift"; snapshotId: number; baselineSnapshotId: number; investigationId: number }
  | { status: "investigated"; snapshotId: number; baselineSnapshotId: number; investigationId: number | null; driftCount: number };

type StoredSnapshot = { id: number; environment: string; shape: Shape; shapeHash: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LONG_ID = /^(?=.*\d)[0-9a-z_-]{16,}$/i;

// Collapses per-request URL parts so all calls to one route share a key:
// drops scheme/host/query and replaces numeric, UUID and long token segments with :id.
export function normalizeEndpoint(raw: string): string {
  let path = raw.trim();
  try {
    path = new URL(path, "http://placeholder").pathname;
  } catch {
    path = path.split(/[?#]/)[0];
  }
  const segments = path.split("/").map((segment) =>
    /^\d+$/.test(segment) || UUID.test(segment) || LONG_ID.test(segment) ? ":id" : segment
  );
  const normalized = segments.join("/").replace(/\/{2,}/g, "/");
  return normalized.length > 1 ? normalized.replace(/\/$/, "") : normalized;
}

function toStored(row: Record<string, unknown>): StoredSnapshot {
  return {
    id: Number(row.id),
    environment: row.environment as string,
    shape: row.shape as Shape,
    shapeHash: row.shape_hash as string
  };
}

async function latestSnapshot(key: {
  service: string;
  environment: string;
  method: string;
  endpoint: string;
  status: number;
}): Promise<StoredSnapshot | null> {
  const result = await pool!.query(
    `SELECT id, environment, shape, shape_hash FROM api_snapshots
     WHERE service = $1 AND environment = $2 AND method = $3 AND endpoint = $4 AND status = $5
     ORDER BY id DESC LIMIT 1`,
    [key.service, key.environment, key.method, key.endpoint, key.status]
  );
  return result.rows.length ? toStored(result.rows[0]) : null;
}

// Stores the snapshot only if its shape differs from the latest one for the same key;
// otherwise bumps the existing row. Serialized per key with an advisory lock.
async function recordSnapshot(input: SnapshotInput, shape: Shape, hash: string) {
  const client = await pool!.connect();
  try {
    await client.query("BEGIN");
    const key = [input.service, input.environment, input.method, input.endpoint, input.status].join("|");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [key]);

    const latest = await client.query(
      `SELECT id, environment, shape, shape_hash FROM api_snapshots
       WHERE service = $1 AND environment = $2 AND method = $3 AND endpoint = $4 AND status = $5
       ORDER BY id DESC LIMIT 1`,
      [input.service, input.environment, input.method, input.endpoint, input.status]
    );
    const previous = latest.rows.length ? toStored(latest.rows[0]) : null;
    const body = config.storeSnapshotBodies ? JSON.stringify(input.body) : null;

    if (previous && previous.shapeHash === hash) {
      await client.query(
        `UPDATE api_snapshots
         SET seen_count = seen_count + 1, last_seen_at = NOW(), body = COALESCE($2::jsonb, body)
         WHERE id = $1`,
        [previous.id, body]
      );
      await client.query("COMMIT");
      return { id: previous.id, isNewShape: false, previous };
    }

    const inserted = await client.query(
      `INSERT INTO api_snapshots (service, environment, method, endpoint, status, body, shape, shape_hash)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id`,
      [input.service, input.environment, input.method, input.endpoint, input.status, body, JSON.stringify(shape), hash]
    );
    await client.query("COMMIT");
    return { id: Number(inserted.rows[0].id), isNewShape: true, previous };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function processSnapshot(rawInput: SnapshotInput): Promise<SnapshotOutcome> {
  if (!pool) throw new Error("DATABASE_URL is not configured.");

  const input = { ...rawInput, method: rawInput.method.toUpperCase(), endpoint: normalizeEndpoint(rawInput.endpoint) };
  const shape = shapeOf(input.body);
  const hash = shapeHash(shape);
  const recorded = await recordSnapshot(input, shape, hash);

  const referenceEnvironment = input.baselineEnvironment ?? config.referenceEnvironment;
  const crossEnvironment = Boolean(referenceEnvironment && referenceEnvironment !== input.environment);

  // Same-environment mode only has something new to say when the shape changed.
  if (!crossEnvironment && !recorded.isNewShape) {
    return { status: "unchanged", snapshotId: recorded.id, baselineSnapshotId: recorded.id };
  }

  const baseline = crossEnvironment
    ? await latestSnapshot({ ...input, environment: referenceEnvironment! })
    : recorded.previous;
  if (!baseline) return { status: "no_baseline", snapshotId: recorded.id };
  if (baseline.shapeHash === hash) {
    return { status: "unchanged", snapshotId: recorded.id, baselineSnapshotId: baseline.id };
  }

  const findings = assignSeverity(compareShapes(baseline.shape, shape));
  if (findings.length === 0) {
    return { status: "unchanged", snapshotId: recorded.id, baselineSnapshotId: baseline.id };
  }

  // Each distinct baseline→current shape pair is diagnosed once.
  const known = await findInvestigationForShapes({
    service: input.service,
    method: input.method,
    endpoint: input.endpoint,
    baselineShapeHash: baseline.shapeHash,
    currentShapeHash: hash
  });
  if (known !== null) {
    return { status: "known_drift", snapshotId: recorded.id, baselineSnapshotId: baseline.id, investigationId: known };
  }

  // Only structure (paths and types) reaches the LLM, never response values.
  const result = await runInvestigation({
    kind: "snapshot",
    service: input.service,
    method: input.method,
    endpoint: input.endpoint,
    baselineEnvironment: baseline.environment,
    currentEnvironment: input.environment,
    findings,
    errorLogs: input.status >= 400 ? [`Upstream responded with HTTP ${input.status}.`] : [],
    baselineSnapshotId: baseline.id,
    currentSnapshotId: recorded.id,
    baselineShapeHash: baseline.shapeHash,
    currentShapeHash: hash
  });

  if (result.id !== null) {
    await notifyDrift(input, baseline.environment, findings, result.id, result.diagnosis.summary).catch((error) =>
      logger.error({ err: error }, "drift notification failed")
    );
  }

  return {
    status: "investigated",
    snapshotId: recorded.id,
    baselineSnapshotId: baseline.id,
    investigationId: result.id,
    driftCount: findings.length
  };
}

type Finding = ReturnType<typeof assignSeverity>[number];

const RANK = { high: 3, medium: 2, low: 1 } as const;

function describeFinding(finding: Finding): string {
  const change =
    finding.type === "added"
      ? "added"
      : finding.type === "removed"
        ? "removed"
        : `${String(finding.baseline)} → ${String(finding.current)}`;
  return `• ${finding.path}: ${change}`;
}

// Fires once per new baseline→current shape pair (known drift is deduped above), so a drifting
// endpoint alerts once, not on every sample.
async function notifyDrift(
  input: SnapshotInput,
  baselineEnvironment: string,
  findings: Finding[],
  investigationId: number,
  summary: string
): Promise<void> {
  const severity = findings.some((f) => f.severity === "high")
    ? "high"
    : findings.some((f) => f.severity === "medium")
      ? "medium"
      : "low";
  const sameEnvironment = baselineEnvironment === input.environment;
  const top = [...findings]
    .sort((a, b) => RANK[b.severity] - RANK[a.severity])
    .slice(0, 5)
    .map(describeFinding);
  if (findings.length > top.length) top.push(`…and ${findings.length - top.length} more`);
  const comparedWith = sameEnvironment ? "since the previous release" : `compared with ${baselineEnvironment}`;
  await notify({
    kind: "drift",
    severity,
    title: `${input.method} ${input.endpoint} changed in ${input.environment}`,
    message: [`${findings.length} change(s) ${comparedWith}.`, ...top, "", summary].join("\n"),
    service: input.service,
    method: input.method,
    endpoint: input.endpoint,
    environment: input.environment,
    monitorId: input.monitorId ?? null,
    investigationId
  });
}

export async function listTrackedEndpoints(service?: string) {
  if (!pool) return [];
  const result = await pool.query(
    `SELECT service, environment, method, endpoint, status,
            COUNT(*)::int AS shapes,
            SUM(seen_count)::int AS "seenCount",
            MAX(last_seen_at) AS "lastSeenAt"
     FROM api_snapshots
     WHERE $1::text IS NULL OR service = $1
     GROUP BY service, environment, method, endpoint, status
     ORDER BY MAX(last_seen_at) DESC
     LIMIT 500`,
    [service ?? null]
  );
  return result.rows;
}
