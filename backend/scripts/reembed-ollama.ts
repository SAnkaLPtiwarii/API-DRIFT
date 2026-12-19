
import { pool } from "../src/db.js";
import { createEmbeddings } from "../src/ai.js";

const BATCH_SIZE = 16;
const EXPECTED_DIMENSIONS = 768;

function vectorLiteral(values: number[]): string {
  if (values.length !== EXPECTED_DIMENSIONS) {
    throw new Error(
      `Expected ${EXPECTED_DIMENSIONS} dimensions, received ${values.length}`
    );
  }

  if (!values.every(Number.isFinite)) {
    throw new Error("Embedding contains invalid numeric values.");
  }

  return `[${values.join(",")}]`;
}

async function embedBatch(texts: string[]): Promise<number[][]> {
  const embeddings = await createEmbeddings(texts, BATCH_SIZE);

  if (embeddings.length !== texts.length) {
    throw new Error("Embedding count does not match input count.");
  }

  for (const embedding of embeddings) {
    vectorLiteral(embedding);
  }

  return embeddings;
}

async function migrateKnowledgeChunks() {
  if (!pool) throw new Error("DATABASE_URL is not configured.");

  let totalProcessed = 0;

  while (true) {
    const result = await pool.query<{
      id: string;
      content: string;
    }>(
      `SELECT id, content
       FROM knowledge_chunks
       WHERE embedding_ollama IS NULL
       ORDER BY id
       LIMIT $1`,
      [BATCH_SIZE]
    );

    if (result.rows.length === 0) break;

    const embeddings = await embedBatch(
      result.rows.map((row) => row.content)
    );

    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      for (let i = 0; i < result.rows.length; i++) {
        await client.query(
          `UPDATE knowledge_chunks
           SET embedding_ollama = $1::vector
           WHERE id = $2`,
          [vectorLiteral(embeddings[i]), result.rows[i].id]
        );
      }

      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    totalProcessed += result.rows.length;

    console.log(
      `Knowledge chunks migrated: ${totalProcessed}`
    );
  }

  console.log("Knowledge chunks migration complete.");
}

async function migrateAskLog() {
  if (!pool) throw new Error("DATABASE_URL is not configured.");

  let totalProcessed = 0;

  while (true) {
    const result = await pool.query<{
      id: string;
      question: string;
    }>(
      `SELECT id, question
       FROM ask_log
       WHERE embedding IS NOT NULL
         AND embedding_ollama IS NULL
       ORDER BY id
       LIMIT $1`,
      [BATCH_SIZE]
    );

    if (result.rows.length === 0) break;

    const embeddings = await embedBatch(
      result.rows.map((row) => row.question)
    );

    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      for (let i = 0; i < result.rows.length; i++) {
        await client.query(
          `UPDATE ask_log
           SET embedding_ollama = $1::vector
           WHERE id = $2`,
          [vectorLiteral(embeddings[i]), result.rows[i].id]
        );
      }

      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    totalProcessed += result.rows.length;

    console.log(`Ask log embeddings migrated: ${totalProcessed}`);
  }

  console.log("Ask log migration complete.");
}

async function verifyMigration() {
  if (!pool) throw new Error("DATABASE_URL is not configured.");

  const knowledge = await pool.query(
    `SELECT
       COUNT(*)::int AS total,
       COUNT(embedding_ollama)::int AS migrated,
       COUNT(*) FILTER (
         WHERE embedding_ollama IS NULL
       )::int AS missing,
       MIN(vector_dims(embedding_ollama)) AS min_dimensions,
       MAX(vector_dims(embedding_ollama)) AS max_dimensions
     FROM knowledge_chunks`
  );

  const askLog = await pool.query(
    `SELECT
       COUNT(*) FILTER (
         WHERE embedding IS NOT NULL
       )::int AS total,
       COUNT(embedding_ollama)::int AS migrated,
       COUNT(*) FILTER (
         WHERE embedding IS NOT NULL
           AND embedding_ollama IS NULL
       )::int AS missing
     FROM ask_log`
  );

  console.log("Knowledge verification:", knowledge.rows[0]);
  console.log("Ask log verification:", askLog.rows[0]);

  const k = knowledge.rows[0];
  const a = askLog.rows[0];

  if (
    k.missing !== 0 ||
    k.min_dimensions !== EXPECTED_DIMENSIONS ||
    k.max_dimensions !== EXPECTED_DIMENSIONS ||
    a.missing !== 0
  ) {
    throw new Error(
      "Verification failed. Original embeddings have NOT been replaced."
    );
  }

  console.log("Embedding verification passed.");
}

async function buildNewIndexes() {
  if (!pool) throw new Error("DATABASE_URL is not configured.");

  // CONCURRENTLY must run outside a transaction.
  await pool.query(
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS
     knowledge_chunks_embedding_ollama_idx
     ON knowledge_chunks
     USING hnsw (embedding_ollama vector_cosine_ops)`
  );

  await pool.query(
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS
     ask_log_embedding_ollama_idx
     ON ask_log
     USING hnsw (embedding_ollama vector_cosine_ops)`
  );

  console.log("New Ollama vector indexes created.");
}

async function switchColumns() {
  if (!pool) throw new Error("DATABASE_URL is not configured.");

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    // Remove old indexes before replacing the old columns.
    await client.query(
      "DROP INDEX IF EXISTS knowledge_chunks_embedding_idx"
    );

    await client.query(
      "DROP INDEX IF EXISTS ask_log_embedding_idx"
    );

    // Preserve old columns temporarily during the swap.
    await client.query(`
      ALTER TABLE knowledge_chunks
      RENAME COLUMN embedding TO embedding_old
    `);

    await client.query(`
      ALTER TABLE knowledge_chunks
      RENAME COLUMN embedding_ollama TO embedding
    `);

    await client.query(`
      ALTER TABLE ask_log
      RENAME COLUMN embedding TO embedding_old
    `);

    await client.query(`
      ALTER TABLE ask_log
      RENAME COLUMN embedding_ollama TO embedding
    `);

    // The old 1536-dimensional vectors are no longer needed.
    await client.query(`
      ALTER TABLE knowledge_chunks
      DROP COLUMN embedding_old
    `);

    await client.query(`
      ALTER TABLE ask_log
      DROP COLUMN embedding_old
    `);

    await client.query(`
      ALTER TABLE knowledge_chunks
      ALTER COLUMN embedding SET NOT NULL
    `);

    // Restore the expected index names.
    await client.query(`
      ALTER INDEX knowledge_chunks_embedding_ollama_idx
      RENAME TO knowledge_chunks_embedding_idx
    `);

    await client.query(`
      ALTER INDEX ask_log_embedding_ollama_idx
      RENAME TO ask_log_embedding_idx
    `);

    await client.query("COMMIT");

    console.log("Column migration completed successfully.");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function main() {
  if (!pool) {
    throw new Error("DATABASE_URL is not configured.");
  }

  try {
    console.log("Starting Ollama embedding migration...");

    await pool.query(
      "CREATE EXTENSION IF NOT EXISTS vector"
    );

    // Add temporary columns. Existing content and vectors remain untouched.
    await pool.query(`
      ALTER TABLE knowledge_chunks
      ADD COLUMN IF NOT EXISTS embedding_ollama VECTOR(768)
    `);

    await pool.query(`
      ALTER TABLE ask_log
      ADD COLUMN IF NOT EXISTS embedding_ollama VECTOR(768)
    `);

    console.log("Temporary embedding columns ready.");

    await migrateKnowledgeChunks();
    await migrateAskLog();

    await verifyMigration();
    await buildNewIndexes();
    await switchColumns();

    console.log(
      "SUCCESS: Existing knowledge is preserved with Ollama embeddings."
    );
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error("Embedding migration failed:", error);
  process.exitCode = 1;
});
