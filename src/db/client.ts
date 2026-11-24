import pg from "pg";
import { required } from "../config/env.ts";

// One connection pool per process, built lazily so tests (which set DATABASE_URL to a throwaway
// server) and the app share the same code. The pool is closed by closePool() in tests.
let pool: pg.Pool | null = null;

export function getPool(): pg.Pool {
  if (!pool) pool = new pg.Pool({ connectionString: required("DATABASE_URL"), max: 5 });
  return pool;
}

// A pool bound to a specific URL (used by tests and by the setup/CLI scripts, which pass the URL
// explicitly rather than relying on the memoised env).
export function poolFor(databaseUrl: string): pg.Pool {
  return new pg.Pool({ connectionString: databaseUrl, max: 5 });
}

export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
  }
}

export type Queryable = Pick<pg.Pool | pg.PoolClient, "query">;

// Run a function inside a transaction, rolling back on any error.
export async function withTransaction<T>(db: pg.Pool, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try {
    await client.query("begin");
    const result = await fn(client);
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}
