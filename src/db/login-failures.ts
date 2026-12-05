import type pg from "pg";
import { LOGIN_LIMITS } from "../config/limits.ts";

type Queryable = Pick<pg.Pool, "query">;

// Whether sign-in is refused right now for this address (too many recent failures from it, or from
// everyone together).
export async function loginBlocked(db: Queryable, ip: string, limits = LOGIN_LIMITS): Promise<boolean> {
  const { rows } = await db.query<{ from_ip: number; total: number }>(
    "select count(*) filter (where ip = $1)::int as from_ip, count(*)::int as total" +
      " from login_failures where at > now() - make_interval(mins => $2)",
    [ip, limits.windowMinutes],
  );
  const r = rows[0];
  return Boolean(r && (r.from_ip >= limits.maxPerIp || r.total >= limits.maxTotal));
}

export async function recordLoginFailure(db: Queryable, ip: string): Promise<void> {
  await db.query("insert into login_failures (ip) values ($1)", [ip]);
  await db.query("delete from login_failures where at < now() - interval '1 day'");
}
