import type pg from "pg";
import { clientConfig } from "../../client/config.ts";
import { env } from "../config/env.ts";
import { emailConfigured, sendTextEmail } from "./email.ts";

// Owner alerts: tell the person who runs this deployment (OPERATOR_ALERT_EMAIL) when something
// needs fixing, once a day per condition. Staff handoff alerts are separate (notify-staff.ts):
// these are about the system, not about a customer.

export const ALERT_THRESHOLDS = {
  windowHours: 1,
  pipelineFailures: 3, // system_error decisions in the window
  deliveryFailures: 3, // replies that failed to send in the window
  // Both conditions on purpose: a small shop tripling from a tiny base is not a spike.
  spendSpikeMinTokens: 200_000,
  spendSpikeMultiplier: 3,
} as const;

export type Conditions = {
  pipelineFailures: number;
  deliveryFailures: number;
  // Scheduled jobs whose last run ended with an error or a problem a person must fix.
  jobProblems: { job: string; error: string }[];
  tokensToday: number;
  tokensDailyAverage: number;
};

export type PendingAlert = {
  kind: "pipeline_failures" | "delivery_failures" | "job_problem" | "spend_spike";
  // One alert a day for a condition that persists (the date is in the key).
  dedupeKey: string;
  subject: string;
  detail: string;
};

const JOB_LABEL: Record<string, string> = {
  "sync-orders": "COD order confirmation",
  "sync-carts": "Abandoned-cart reminders",
  "weekly-report": "Weekly report",
  sweep: "The self-healing sweep",
  "owner-alerts": "Owner alerts",
};

export function decideAlerts(c: Conditions, businessName: string, now: Date = new Date()): PendingAlert[] {
  const t = ALERT_THRESHOLDS;
  const today = now.toISOString().slice(0, 10);
  const alerts: PendingAlert[] = [];

  if (c.pipelineFailures >= t.pipelineFailures) {
    alerts.push({
      kind: "pipeline_failures",
      dedupeKey: today,
      subject: `${businessName}: the AI could not process ${c.pipelineFailures} messages`,
      detail:
        `${c.pipelineFailures} customer messages failed to be processed in the last ${t.windowHours} hour(s). Staff were ` +
        "alerted for each, so nothing is lost, but the AI is not helping right now. Usually an API key or a connection " +
        "needs attention: check the Anthropic key and the Trigger.dev run logs.",
    });
  }
  if (c.deliveryFailures >= t.deliveryFailures) {
    alerts.push({
      kind: "delivery_failures",
      dedupeKey: today,
      subject: `${businessName}: ${c.deliveryFailures} replies could not be delivered`,
      detail:
        `${c.deliveryFailures} replies failed to reach customers in the last ${t.windowHours} hour(s). Those ` +
        "conversations are marked as needing a person. Check the WhatsApp / email credentials and the Activity page.",
    });
  }
  for (const p of c.jobProblems) {
    alerts.push({
      kind: "job_problem",
      dedupeKey: `${today}:${p.job}`,
      subject: `${businessName}: ${JOB_LABEL[p.job] ?? p.job} needs attention`,
      detail: `${JOB_LABEL[p.job] ?? p.job} reported: ${p.error}`,
    });
  }
  if (
    c.tokensToday >= t.spendSpikeMinTokens &&
    c.tokensDailyAverage > 0 &&
    c.tokensToday >= c.tokensDailyAverage * t.spendSpikeMultiplier
  ) {
    alerts.push({
      kind: "spend_spike",
      dedupeKey: today,
      subject: `${businessName}: AI usage is much higher than usual today`,
      detail:
        `Today's AI usage is about ${Math.round(c.tokensToday / 1000)}k tokens against a recent daily average of ` +
        `${Math.round(c.tokensDailyAverage / 1000)}k. That can be a busy day, or a loop or an attack. Worth a look.`,
    });
  }
  return alerts;
}

export async function loadConditions(db: pg.Pool): Promise<Conditions> {
  const window = `${ALERT_THRESHOLDS.windowHours} hours`;
  const [pipeline, delivery, jobs, tokens] = await Promise.all([
    db.query<{ n: string }>(
      // A message the sweep found too late also means processing failed (the job never ran it).
      "select count(*)::text as n from decisions where escalation_reason in ('system_error', 'missed_message')" +
        " and created_at > now() - $1::interval",
      [window],
    ),
    db.query<{ n: string }>(
      "select count(*)::text as n from messages where direction = 'outbound' and delivery_status = 'failed' and created_at > now() - $1::interval",
      [window],
    ),
    db.query<{ name: string; last_error: string }>("select name, last_error from job_runs where last_error is not null order by name"),
    db.query<{ today: string | null; avg: string | null }>(
      "select" +
        " (select sum(coalesce(input_tokens,0) + coalesce(output_tokens,0)) from decisions where created_at >= date_trunc('day', now()))::text as today," +
        " (select sum(coalesce(input_tokens,0) + coalesce(output_tokens,0)) / 7.0 from decisions" +
        "   where created_at >= date_trunc('day', now()) - interval '7 days' and created_at < date_trunc('day', now()))::text as avg",
    ),
  ]);
  return {
    pipelineFailures: Number(pipeline.rows[0]?.n ?? 0),
    deliveryFailures: Number(delivery.rows[0]?.n ?? 0),
    jobProblems: jobs.rows.map((r) => ({ job: r.name, error: r.last_error })),
    tokensToday: Number(tokens.rows[0]?.today ?? 0),
    tokensDailyAverage: Number(tokens.rows[0]?.avg ?? 0),
  };
}

export function operatorEmails(): string[] {
  return (env().OPERATOR_ALERT_EMAIL ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s));
}

export type OwnerAlertsResult = { raised: number; sent: number; skipped?: string };

export async function runOwnerAlerts(
  db: pg.Pool,
  sendEmail: (m: { to: string[]; subject: string; body: string }) => Promise<{ ok: true } | { ok: false; error: string }> = (m) =>
    sendTextEmail(m),
  now: Date = new Date(),
): Promise<OwnerAlertsResult> {
  const alerts = decideAlerts(await loadConditions(db), clientConfig.businessName, now);
  const to = operatorEmails();
  let raised = 0;
  let sent = 0;
  for (const alert of alerts) {
    // The unique (kind, dedupe_key) makes this the first-and-only time for this occurrence.
    const { rows } = await db.query<{ id: string }>(
      "insert into owner_alerts (kind, dedupe_key, subject, detail) values ($1,$2,$3,$4) on conflict (kind, dedupe_key) do nothing returning id",
      [alert.kind, alert.dedupeKey, alert.subject, alert.detail],
    );
    const id = rows[0]?.id;
    if (!id) continue;
    raised += 1;
    let error: string | null = null;
    if (!to.length) error = "OPERATOR_ALERT_EMAIL is not set";
    else if (!emailConfigured()) error = "email sending is not configured";
    else {
      const r = await sendEmail({ to, subject: alert.subject, body: `${alert.detail}\n\n— ${clientConfig.businessName} support automation` });
      if (r.ok) sent += 1;
      else error = r.error;
    }
    await db.query("update owner_alerts set sent_at = case when $2::text is null then now() end, error = $2 where id = $1", [id, error]);
    if (error) console.error(`[owner-alerts] ${alert.subject}: not emailed (${error})`);
  }
  return { raised, sent };
}
