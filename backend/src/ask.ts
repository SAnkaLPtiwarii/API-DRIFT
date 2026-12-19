import { config } from "./config.js";
import { pool } from "./db.js";
import { answerQuestion, createEmbedding, type RetrievedSource } from "./ai.js";
import { listInvestigations } from "./investigate.js";
import { logger } from "./logger.js";
import { cacheEvents } from "./metrics.js";
import { scoreTrace, startTrace } from "./observe.js";
import { searchKnowledge } from "./search.js";

export type AskResult = {
  id: number;
  answer: string;
  citations: string[];
  retrievedSources: Array<Pick<RetrievedSource, "source" | "similarity" | "keywordRank" | "score" | "reranked">>;
  cached: { fromId: number; similarity: number } | null;
  latencyMs: number;
};

function vectorLiteral(values: number[]): string {
  return `[${values.join(",")}]`;
}

// Semantic cache: the closest earlier answer for the same service, if it is recent, was produced
// after the latest knowledge change, and never got a thumbs-down.
async function findCachedAnswer(embedding: number[], service: string | undefined) {
  if (config.semanticCacheThreshold <= 0) return null;
  const result = await pool!.query(
    `SELECT id, answer, citations, retrieved_sources, 1 - (embedding <=> $1::vector) AS similarity
     FROM ask_log
     WHERE embedding IS NOT NULL
       AND (($2::text IS NULL AND service IS NULL) OR service = $2)
       AND created_at > NOW() - make_interval(hours => $3::int)
       AND created_at > (SELECT COALESCE(MAX(created_at), 'epoch'::timestamptz) FROM knowledge_chunks)
       AND NOT EXISTS (
         SELECT 1 FROM feedback f WHERE f.target_type = 'ask' AND f.target_id = ask_log.id AND f.rating < 0
       )
     ORDER BY embedding <=> $1::vector
     LIMIT 1`,
    [vectorLiteral(embedding), service ?? null, config.semanticCacheTtlHours]
  );
  const row = result.rows[0];
  return row && Number(row.similarity) >= config.semanticCacheThreshold ? row : null;
}

export async function ask(question: string, service?: string): Promise<AskResult> {
  if (!pool) throw new Error("DATABASE_URL is not configured.");
  const started = Date.now();
  const trace = startTrace("ask", { input: { question, service } });
  const embedding = await createEmbedding(question, trace);

  const cached = await findCachedAnswer(embedding, service);
  cacheEvents.inc({ cache: "semantic", result: cached ? "hit" : "miss" });
  if (cached) {
    const latencyMs = Date.now() - started;
    const inserted = await pool.query(
      `INSERT INTO ask_log (question, service, answer, citations, retrieved_sources, cached_from, trace_id, latency_ms)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [question, service ?? null, cached.answer, JSON.stringify(cached.citations), JSON.stringify(cached.retrieved_sources), cached.id, trace.id, latencyMs]
    );
    trace.end({ cachedFrom: Number(cached.id), similarity: Number(cached.similarity) });
    return {
      id: Number(inserted.rows[0].id),
      answer: cached.answer,
      citations: cached.citations,
      retrievedSources: cached.retrieved_sources,
      cached: { fromId: Number(cached.id), similarity: Number(cached.similarity) },
      latencyMs
    };
  }

  const [sources, recent] = await Promise.all([
    searchKnowledge(question, { service, limit: 8, trace, queryEmbedding: embedding }),
    listInvestigations({ service, limit: 5 })
  ]);
  const answer = await answerQuestion({
    question,
    retrievedSources: sources,
    recentInvestigations: recent.map(({ id, method, endpoint, summary, createdAt }) => ({
      id,
      endpoint: method ? `${method} ${endpoint}` : endpoint,
      summary,
      createdAt
    })),
    trace
  });

  const retrievedSources = sources.map(({ source, similarity, keywordRank, score, reranked }) => ({
    source,
    similarity,
    keywordRank,
    score,
    reranked
  }));
  const latencyMs = Date.now() - started;
  const inserted = await pool.query(
    `INSERT INTO ask_log (question, service, embedding, answer, citations, retrieved_sources, trace_id, latency_ms)
     VALUES ($1, $2, $3::vector, $4, $5, $6, $7, $8) RETURNING id`,
    [question, service ?? null, vectorLiteral(embedding), answer.answer, JSON.stringify(answer.citations), JSON.stringify(retrievedSources), trace.id, latencyMs]
  );
  trace.end(answer);
  return { id: Number(inserted.rows[0].id), ...answer, retrievedSources, cached: null, latencyMs };
}

export async function recordFeedback(args: {
  targetType: "ask" | "investigation";
  targetId: number;
  rating: 1 | -1;
  comment?: string;
}): Promise<number | null> {
  if (!pool) throw new Error("DATABASE_URL is not configured.");
  const table = args.targetType === "ask" ? "ask_log" : "investigations";
  const target = await pool.query(`SELECT trace_id FROM ${table} WHERE id = $1`, [args.targetId]);
  if (!target.rows.length) return null;

  const result = await pool.query(
    "INSERT INTO feedback (target_type, target_id, rating, comment) VALUES ($1, $2, $3, $4) RETURNING id",
    [args.targetType, args.targetId, args.rating, args.comment ?? null]
  );
  const traceId = target.rows[0].trace_id as string | null;
  if (traceId) scoreTrace(traceId, "user_feedback", args.rating, args.comment);
  logger.info({ ...args, comment: undefined }, "feedback recorded");
  return Number(result.rows[0].id);
}
