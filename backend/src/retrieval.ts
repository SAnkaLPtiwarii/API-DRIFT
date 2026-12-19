import { createHash } from "node:crypto";
import { config } from "./config.js";
import { pool } from "./db.js";
import { createEmbedding, createEmbeddings } from "./ai.js";

// Knowledge storage. Searching lives in search.ts.

function vectorLiteral(values: number[]): string {
  return `[${values.join(",")}]`;
}

export function contentHash(content: string, service?: string | null): string {
  return createHash("sha256").update(`${service ?? ""}\n${content}`).digest("hex");
}

export async function indexKnowledge(args: {
  content: string;
  source: string;
  service?: string;
  environment?: string;
}): Promise<number> {
  if (!pool) throw new Error("DATABASE_URL is not configured.");
  const hash = contentHash(args.content, args.service);

  const existing = await pool.query("SELECT id FROM knowledge_chunks WHERE content_hash = $1", [hash]);
  if (existing.rows.length) return Number(existing.rows[0].id);

  const embedding = await createEmbedding(args.content);
  const result = await pool.query(
    `INSERT INTO knowledge_chunks (content, source, service, environment, embedding, content_hash, origin)
     VALUES ($1, $2, $3, $4, $5::vector, $6, 'manual')
     ON CONFLICT (content_hash) DO UPDATE SET source = EXCLUDED.source
     RETURNING id`,
    [
      args.content,
      args.source,
      args.service ?? null,
      args.environment ?? null,
      vectorLiteral(embedding),
      hash
    ]
  );

  return Number(result.rows[0].id);
}

export type KnowledgeChunkInput = { content: string; source: string };

// Embeds only chunks not already stored, then (optionally) deletes chunks from
// the same origin that no longer exist in the source material.
export async function upsertKnowledgeChunks(args: {
  chunks: KnowledgeChunkInput[];
  service?: string;
  origin: string;
  prune: boolean;
  onProgress?: (done: number, total: number) => void;
}): Promise<{ inserted: number; unchanged: number; pruned: number }> {
  if (!pool) throw new Error("DATABASE_URL is not configured.");

  const byHash = new Map<string, KnowledgeChunkInput>();
  for (const chunk of args.chunks) byHash.set(contentHash(chunk.content, args.service), chunk);
  const hashes = [...byHash.keys()];

  const existing = await pool.query<{ content_hash: string }>(
    "SELECT content_hash FROM knowledge_chunks WHERE content_hash = ANY($1::text[])",
    [hashes]
  );
  const existingHashes = new Set(existing.rows.map((row) => row.content_hash));
  // Claim unchanged chunks for this origin so pruning keeps them.
  await pool.query("UPDATE knowledge_chunks SET origin = $1 WHERE content_hash = ANY($2::text[])", [
    args.origin,
    [...existingHashes]
  ]);

  const fresh = hashes.filter((hash) => !existingHashes.has(hash));
  const batchSize = 64;
  for (let start = 0; start < fresh.length; start += batchSize) {
    const batch = fresh.slice(start, start + batchSize);
    const embeddings = await createEmbeddings(batch.map((hash) => byHash.get(hash)!.content), batchSize);

    // Multi-row INSERTs instead of one round trip per chunk, each capped at pgMaxStatementBytes.
    let values: unknown[] = [];
    let rows: string[] = [];
    let bytes = 0;
    const flush = async () => {
      if (!rows.length) return;
      await pool!.query(
        `INSERT INTO knowledge_chunks (content, source, service, embedding, content_hash, origin)
         VALUES ${rows.join(", ")}
         ON CONFLICT (content_hash) DO NOTHING`,
        values
      );
      values = [];
      rows = [];
      bytes = 0;
    };
    for (let i = 0; i < batch.length; i++) {
      const chunk = byHash.get(batch[i])!;
      const vector = vectorLiteral(embeddings[i]);
      const rowBytes = chunk.content.length + chunk.source.length + vector.length + 200;
      if (rows.length && bytes + rowBytes > config.pgMaxStatementBytes) await flush();
      const offset = values.push(chunk.content, chunk.source, args.service ?? null, vector, batch[i], args.origin) - 6;
      rows.push(`($${offset + 1}, $${offset + 2}, $${offset + 3}, $${offset + 4}::vector, $${offset + 5}, $${offset + 6})`);
      bytes += rowBytes;
    }
    await flush();
    args.onProgress?.(Math.min(start + batchSize, fresh.length), fresh.length);
  }

  let pruned = 0;
  if (args.prune) {
    const result = await pool.query(
      "DELETE FROM knowledge_chunks WHERE origin = $1 AND NOT (content_hash = ANY($2::text[]))",
      [args.origin, hashes]
    );
    pruned = result.rowCount ?? 0;
  }

  return { inserted: fresh.length, unchanged: existingHashes.size, pruned };
}

export async function knowledgeStats(): Promise<Array<{ origin: string | null; service: string | null; chunks: number }>> {
  if (!pool) return [];
  const result = await pool.query(
    `SELECT origin, service, COUNT(*)::int AS chunks
     FROM knowledge_chunks GROUP BY origin, service ORDER BY chunks DESC`
  );
  return result.rows;
}
