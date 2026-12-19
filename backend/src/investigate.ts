import { hasOpenAiKey } from "./config.js";
import { pool } from "./db.js";
import { diagnoseWithAI, type Diagnosis, type RetrievedSource } from "./ai.js";
import type { assignSeverity } from "./driftDetector.js";
import { logger } from "./logger.js";
import { startTrace } from "./observe.js";
import { searchKnowledge } from "./search.js";

type Finding = ReturnType<typeof assignSeverity>[number];
export type InvestigationKind = "manual" | "snapshot";

export type InvestigationResult = {
  id: number | null;
  kind: InvestigationKind;
  endpoint: string;
  method: string | null;
  service: string;
  baselineEnvironment: string;
  currentEnvironment: string;
  drift: Finding[];
  diagnosis: Diagnosis;
  retrievedSources: Array<Pick<RetrievedSource, "source" | "similarity" | "keywordRank" | "score" | "reranked">>;
  metadata: { aiEnabled: boolean; ragEnabled: boolean };
  traceId?: string | null;
  createdAt?: string;
};

function maxSeverity(findings: Finding[]): string {
  for (const level of ["high", "medium", "low"] as const) {
    if (findings.some((finding) => finding.severity === level)) return level;
  }
  return "none";
}

export async function runInvestigation(args: {
  kind: InvestigationKind;
  service: string;
  method?: string;
  endpoint: string;
  baselineEnvironment: string;
  currentEnvironment: string;
  findings: Finding[];
  errorLogs: string[];
  baselineSnapshotId?: number;
  currentSnapshotId?: number;
  baselineShapeHash?: string;
  currentShapeHash?: string;
}): Promise<InvestigationResult> {
  const trace = startTrace(`investigation:${args.kind}`, {
    input: { service: args.service, endpoint: args.endpoint, method: args.method, driftCount: args.findings.length },
    metadata: { baselineEnvironment: args.baselineEnvironment, currentEnvironment: args.currentEnvironment }
  });

  let retrievedSources: RetrievedSource[] = [];
  // Keyword search works without an API key, so retrieval no longer requires one.
  if (pool && (args.findings.length > 0 || args.errorLogs.length > 0)) {
    try {
      const query = [
        `Service: ${args.service}`,
        `Endpoint: ${args.method ? `${args.method} ` : ""}${args.endpoint}`,
        `Environment: ${args.baselineEnvironment} to ${args.currentEnvironment}`,
        `Drift: ${JSON.stringify(args.findings)}`,
        `Errors: ${args.errorLogs.join("\n")}`
      ].join("\n");
      retrievedSources = await searchKnowledge(query, { service: args.service, limit: 5, trace });
    } catch (error) {
      // Keep diagnosis available even if retrieval fails.
      logger.error({ err: error }, "knowledge retrieval failed");
    }
  }

  const diagnosis = await diagnoseWithAI({
    endpoint: args.method ? `${args.method} ${args.endpoint}` : args.endpoint,
    service: args.service,
    baselineEnvironment: args.baselineEnvironment,
    currentEnvironment: args.currentEnvironment,
    drift: args.findings,
    errorLogs: args.errorLogs,
    retrievedSources,
    trace
  });
  trace.end({ summary: diagnosis.summary, mode: diagnosis.mode });

  const sourceSummaries = retrievedSources.map(({ source, similarity, keywordRank, score, reranked }) => ({
    source,
    similarity,
    keywordRank,
    score,
    reranked
  }));

  let id: number | null = null;
  if (pool) {
    try {
      const result = await pool.query(
        `INSERT INTO investigations (kind, service, method, endpoint, baseline_environment, current_environment,
           baseline_snapshot_id, current_snapshot_id, baseline_shape_hash, current_shape_hash,
           drift, diagnosis, retrieved_sources, max_severity, trace_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
         RETURNING id`,
        [
          args.kind,
          args.service,
          args.method ?? null,
          args.endpoint,
          args.baselineEnvironment,
          args.currentEnvironment,
          args.baselineSnapshotId ?? null,
          args.currentSnapshotId ?? null,
          args.baselineShapeHash ?? null,
          args.currentShapeHash ?? null,
          JSON.stringify(args.findings),
          JSON.stringify(diagnosis),
          JSON.stringify(sourceSummaries),
          maxSeverity(args.findings),
          trace.id
        ]
      );
      id = Number(result.rows[0].id);
    } catch (error) {
      // History is best-effort; the caller still gets the diagnosis.
      logger.error({ err: error }, "saving investigation failed");
    }
  }

  return {
    id,
    kind: args.kind,
    endpoint: args.endpoint,
    method: args.method ?? null,
    service: args.service,
    baselineEnvironment: args.baselineEnvironment,
    currentEnvironment: args.currentEnvironment,
    drift: args.findings,
    diagnosis,
    retrievedSources: sourceSummaries,
    metadata: { aiEnabled: hasOpenAiKey, ragEnabled: retrievedSources.length > 0 },
    traceId: trace.id
  };
}

// A rules-only diagnosis made while AI was unavailable doesn't count as "known",
// so the drift gets a real diagnosis once AI is back.
export async function findInvestigationForShapes(args: {
  service: string;
  method: string;
  endpoint: string;
  baselineShapeHash: string;
  currentShapeHash: string;
}): Promise<number | null> {
  if (!pool) return null;
  const result = await pool.query(
    `SELECT id FROM investigations
     WHERE service = $1 AND method = $2 AND endpoint = $3
       AND baseline_shape_hash = $4 AND current_shape_hash = $5
       AND (diagnosis->>'mode' = 'llm' OR NOT $6::boolean)
     ORDER BY id DESC LIMIT 1`,
    [args.service, args.method, args.endpoint, args.baselineShapeHash, args.currentShapeHash, hasOpenAiKey]
  );
  return result.rows.length ? Number(result.rows[0].id) : null;
}

export type InvestigationSummary = {
  id: number;
  kind: InvestigationKind;
  service: string;
  method: string | null;
  endpoint: string;
  baselineEnvironment: string;
  currentEnvironment: string;
  maxSeverity: string;
  driftCount: number;
  summary: string;
  mode: string;
  createdAt: string;
};

export async function listInvestigations(args: {
  service?: string;
  kind?: InvestigationKind;
  limit: number;
}): Promise<InvestigationSummary[]> {
  if (!pool) return [];
  const result = await pool.query(
    `SELECT id, kind, service, method, endpoint,
            baseline_environment AS "baselineEnvironment",
            current_environment AS "currentEnvironment",
            max_severity AS "maxSeverity",
            jsonb_array_length(drift) AS "driftCount",
            diagnosis->>'summary' AS summary,
            diagnosis->>'mode' AS mode,
            created_at AS "createdAt"
     FROM investigations
     WHERE ($1::text IS NULL OR service = $1) AND ($2::text IS NULL OR kind = $2)
     ORDER BY id DESC
     LIMIT $3`,
    [args.service ?? null, args.kind ?? null, args.limit]
  );
  return result.rows.map((row) => ({ ...row, id: Number(row.id) }));
}

export async function getInvestigation(id: number): Promise<InvestigationResult | null> {
  if (!pool) return null;
  const result = await pool.query("SELECT * FROM investigations WHERE id = $1", [id]);
  const row = result.rows[0];
  if (!row) return null;
  const retrievedSources = row.retrieved_sources as InvestigationResult["retrievedSources"];
  const diagnosis = row.diagnosis as Diagnosis;
  return {
    id: Number(row.id),
    kind: row.kind,
    endpoint: row.endpoint,
    method: row.method,
    service: row.service,
    baselineEnvironment: row.baseline_environment,
    currentEnvironment: row.current_environment,
    drift: row.drift,
    diagnosis,
    retrievedSources,
    metadata: { aiEnabled: diagnosis.mode === "llm", ragEnabled: retrievedSources.length > 0 },
    traceId: row.trace_id,
    createdAt: row.created_at
  };
}
