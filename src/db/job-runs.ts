import type { Queryable } from "./client.ts";

// Bookkeeping for scheduled jobs: /health reads it to tell the job runner has stopped, and owner
// alerts read it to report a job that keeps failing.

export type JobRun = {
  name: string;
  last_started_at: Date | null;
  last_finished_at: Date | null;
  last_ok_at: Date | null;
  last_error: string | null;
};

// Runs fn and records the outcome. An error is recorded and re-thrown, so Trigger.dev still retries.
// A job can also finish and still report a problem it worked around (Shopify refused the token) by
// returning { problem }; that is kept in last_error so owner alerts see it, without failing the run.
export async function recordJobRun<T extends { problem?: string | null } | object>(db: Queryable, name: string, fn: () => Promise<T>): Promise<T> {
  await db.query(
    "insert into job_runs (name, last_started_at) values ($1, now()) on conflict (name) do update set last_started_at = now()",
    [name],
  );
  try {
    const result = await fn();
    await db.query(
      "update job_runs set last_finished_at = now(), last_ok_at = now(), last_error = $3, last_result = $2 where name = $1",
      [name, JSON.stringify(result ?? null), problemOf(result)],
    );
    return result;
  } catch (error) {
    await db.query("update job_runs set last_finished_at = now(), last_error = $2 where name = $1", [
      name,
      ((error as Error).message ?? String(error)).slice(0, 1000),
    ]);
    throw error;
  }
}

function problemOf(result: unknown): string | null {
  const p = (result as { problem?: unknown } | null)?.problem;
  return typeof p === "string" && p ? p.slice(0, 1000) : null;
}

export async function jobRuns(db: Queryable): Promise<JobRun[]> {
  const { rows } = await db.query<JobRun>(
    "select name, last_started_at, last_finished_at, last_ok_at, last_error from job_runs order by name",
  );
  return rows;
}
