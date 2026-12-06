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

// "Processing": the jobs run, but are customer messages actually being handled? Scheduled jobs can
// be perfectly healthy while every message job fails (an API key missing in the job runner).
export const PROCESSING = {
  windowMinutes: 60,
  // The sweep found a message nobody handled: processing is broken, one is enough.
  missedMessages: 1,
  // AI failures escalate to a person, so a single one may be a blip; several in an hour is not.
  systemErrors: 3,
  // A customer message undecided this long has missed its first run and the next sweep.
  undecidedAfterMinutes: 15,
} as const;

// integrations: optional connections the deployment depends on (Slack, the CRM), each true (works),
// false (refused) or null (not used / could not tell). Reported only when present.
export type HealthChecks = {
  database: boolean;
  background: boolean | null;
  processing: boolean | null;
  integrations?: Record<string, boolean | null>;
};
export type IntegrationChecks = () => Promise<Record<string, boolean | null>>;

export function healthReport(checks: HealthChecks): {
  status: 200 | 503;
  body: { ok: boolean; database: string; background: string; processing: string } & Record<string, string | boolean>;
} {
  const integrations = Object.entries(checks.integrations ?? {}).filter(([, v]) => v !== null);
  // Unknown state (the database was unreachable) is not counted twice.
  const ok = checks.database && checks.background !== false && checks.processing !== false && integrations.every(([, v]) => v);
  return {
    status: ok ? 200 : 503,
    body: {
      ok,
      database: checks.database ? "ok" : "unreachable",
      background: checks.background === null ? "unknown" : checks.background ? "ok" : "stalled",
      processing: checks.processing === null ? "unknown" : checks.processing ? "ok" : "failing",
      ...Object.fromEntries(integrations.map(([k, v]) => [k, v ? "ok" : "failing"])),
    },
  };
}

// A customer message nobody decided on, older than $1 and newer than $2, that no human is handling.
const UNDECIDED =
  "exists (select 1 from messages m where m.direction = 'inbound' and m.channel <> 'test_chat'" +
  "   and m.created_at < now() - $1::interval and m.created_at > now() - $2::interval" +
  "   and not exists (select 1 from decisions d where d.message_id = m.id)" +
  "   and not exists (select 1 from conversations c where c.id = m.conversation_id and c.paused_until > now())" +
  "   and not exists (select 1 from messages h where h.conversation_id = m.conversation_id and h.author = 'human'" +
  "     and h.created_at > m.created_at - $3::interval))";

export async function runHealthChecks(db: pg.Pool, integrationChecks?: IntegrationChecks): Promise<HealthChecks> {
  try {
    await db.query("select 1");
  } catch {
    return { database: false, background: null, processing: null };
  }
  const lookback = `${SWEEP.lookbackHours} hours`;
  const pause = `${WHATSAPP_LIMITS.coexistencePauseMinutes} minutes`;

  let background: boolean | null = null;
  try {
    const { rows } = await db.query<{ stuck: boolean; sweep_late: boolean }>(
      `select ${UNDECIDED} as stuck,` +
        // The sweep has run before but not lately: the job runner has stopped.
        " exists (select 1 from job_runs where name = 'sweep' and last_started_at < now() - $1::interval) as sweep_late",
      [`${BACKGROUND_STALLED_AFTER_MINUTES} minutes`, lookback, pause],
    );
    background = !rows[0]?.stuck && !rows[0]?.sweep_late;
  } catch {
    background = null;
  }

  let processing: boolean | null = null;
  try {
    const { rows } = await db.query<{ undecided: boolean; missed: number; errors: number }>(
      `select ${UNDECIDED} as undecided,` +
        " (select count(*)::int from decisions where escalation_reason = 'missed_message' and created_at > now() - $4::interval) as missed," +
        " (select count(*)::int from decisions where escalation_reason = 'system_error' and created_at > now() - $4::interval) as errors",
      [`${PROCESSING.undecidedAfterMinutes} minutes`, lookback, pause, `${PROCESSING.windowMinutes} minutes`],
    );
    const r = rows[0];
    processing = Boolean(r) && !r!.undecided && r!.missed < PROCESSING.missedMessages && r!.errors < PROCESSING.systemErrors;
  } catch {
    processing = null;
  }

  if (!integrationChecks) return { database: true, background, processing };
  let integrations: Record<string, boolean | null> = {};
  try {
    integrations = await integrationChecks();
  } catch {
    integrations = {};
  }
  return { database: true, background, processing, integrations };
}
