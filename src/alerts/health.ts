import type pg from "pg";
import { WHATSAPP_LIMITS } from "../config/channels.ts";
import { SWEEP } from "../jobs/sweep.ts";

// What /health reports to an outside uptime monitor. The owner alerts can't report the app being
// down, or the job runner having stopped (they are themselves a job), so an outside service polls
// this and emails the operator when it fails. Public, so it says only ok / not ok per check: no
// counts, no names, no error text.

// The sweep runs every 10 minutes and settles anything older than a couple of minutes, so a
// customer message still undecided after 30 means background jobs have stopped running.
export const BACKGROUND_STALLED_AFTER_MINUTES = 30;

export type HealthChecks = { database: boolean; background: boolean | null };

export function healthReport(checks: HealthChecks): { status: 200 | 503; body: { ok: boolean; database: string; background: string } } {
  // Unknown background state (the database was unreachable) is not counted twice.
  const ok = checks.database && checks.background !== false;
  return {
    status: ok ? 200 : 503,
    body: {
      ok,
      database: checks.database ? "ok" : "unreachable",
      background: checks.background === null ? "unknown" : checks.background ? "ok" : "stalled",
    },
  };
}

export async function runHealthChecks(db: pg.Pool): Promise<HealthChecks> {
  try {
    await db.query("select 1");
  } catch {
    return { database: false, background: null };
  }
  try {
    const stall = `${BACKGROUND_STALLED_AFTER_MINUTES} minutes`;
    const { rows } = await db.query<{ stuck: boolean; sweep_late: boolean }>(
      "select" +
        // A customer message nobody decided on, past the point the sweep would have settled it.
        " exists (select 1 from messages m where m.direction = 'inbound' and m.channel <> 'test_chat'" +
        "   and m.created_at < now() - $1::interval and m.created_at > now() - $2::interval" +
        "   and not exists (select 1 from decisions d where d.message_id = m.id)" +
        "   and not exists (select 1 from conversations c where c.id = m.conversation_id and c.paused_until > now())" +
        "   and not exists (select 1 from messages h where h.conversation_id = m.conversation_id and h.author = 'human'" +
        "     and h.created_at > m.created_at - $3::interval)) as stuck," +
        // The sweep has run before but not lately: the job runner has stopped.
        " exists (select 1 from job_runs where name = 'sweep' and last_started_at < now() - $1::interval) as sweep_late",
      [stall, `${SWEEP.lookbackHours} hours`, `${WHATSAPP_LIMITS.coexistencePauseMinutes} minutes`],
    );
    return { database: true, background: !rows[0]?.stuck && !rows[0]?.sweep_late };
  } catch {
    return { database: true, background: null };
  }
}
