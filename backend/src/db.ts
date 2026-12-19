import { readFile } from "node:fs/promises";
import pg from "pg";
import { config } from "./config.js";

const { Pool } = pg;

export const pool = config.databaseUrl
  ? new Pool({ connectionString: config.databaseUrl, max: config.pgPoolMax })
  : null;

const SCHEMA_LOCK_ID = 7_274_271;

// Applies sql/init.sql. The Docker entrypoint only runs it on a fresh volume,
// so running it here upgrades existing databases with new tables/columns.
// The advisory lock stops API and worker processes from racing on DDL at startup.
export async function ensureSchema(): Promise<void> {
  if (!pool) return;
  const sql = await readFile(new URL("../sql/init.sql", import.meta.url), "utf8");
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1)", [SCHEMA_LOCK_ID]);
    await client.query(sql);
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [SCHEMA_LOCK_ID]).catch(() => {});
    client.release();
  }
}
