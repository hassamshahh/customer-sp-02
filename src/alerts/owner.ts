import type pg from "pg";
import { clientConfig } from "../../client/config.ts";
import { env } from "../config/env.ts";
import { emailConfigured, sendTextEmail } from "./email.ts";
import { OWNER_ALERT_TEMPLATE } from "../config/notifications.ts";
import { sendWhatsAppTemplate } from "../channels/whatsapp/template-send.ts";
import { shorten } from "./team.ts";
import { postToSlack, slackConfigured, type PostSlack } from "./slack.ts";

// Owner alerts: tell whoever looks after this deployment when something needs fixing, once a day per
// condition. That is OPERATOR_ALERT_EMAIL / OPERATOR_ALERT_WHATSAPP when set and able to send (someone
// maintaining it for the client), and otherwise the client's own staff from client/config.ts, so a
// deployment handed over with no operator still tells someone. Staff handoff alerts are separate (notify-staff.ts):
// these are about the system, not about a customer.

export const ALERT_THRESHOLDS = {
  windowHours: 1,
  pipelineFailures: 3, // system_error decisions in the window
  deliveryFailures: 3, // replies that failed to send in the window
  staffAlertFailures: 1, // handoffs whose staff alert reached nobody: one is already a waiting customer
  // Both conditions on purpose: a small shop tripling from a tiny base is not a spike.
  spendSpikeMinTokens: 200_000,
  spendSpikeMultiplier: 3,
} as const;

export type Conditions = {
  pipelineFailures: number;
  deliveryFailures: number;
  // Handoffs whose staff alert reached nobody (decisions.staff_alert / messages.failure_alert): a
  // customer is waiting and no staff member knows. Alerted from the first one.
  staffAlertFailures: number;
  // Scheduled jobs whose last run ended with an error or a problem a person must fix.
  jobProblems: { job: string; error: string }[];
  tokensToday: number;
  tokensDailyAverage: number;
};

export type PendingAlert = {
  kind: "pipeline_failures" | "delivery_failures" | "staff_alert_failures" | "job_problem" | "spend_spike";
  // Short, for the WhatsApp template ("needs attention: …"); subject and detail are for email.
  headline: string;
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
  "crm-sync": "CRM sync",
};

export function decideAlerts(c: Conditions, businessName: string, now: Date = new Date()): PendingAlert[] {
  const t = ALERT_THRESHOLDS;
  const today = now.toISOString().slice(0, 10);
  const alerts: PendingAlert[] = [];

  if (c.pipelineFailures >= t.pipelineFailures) {
    alerts.push({
      kind: "pipeline_failures",
      headline: `the AI could not process ${c.pipelineFailures} messages in the last hour`,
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
      headline: `${c.deliveryFailures} replies could not be delivered in the last hour`,
      dedupeKey: today,
      subject: `${businessName}: ${c.deliveryFailures} replies could not be delivered`,
      detail:
        `${c.deliveryFailures} replies failed to reach customers in the last ${t.windowHours} hour(s). Those ` +
        "conversations are marked as needing a person. Check the WhatsApp / email credentials and the Activity page.",
    });
  }
  if (c.staffAlertFailures >= t.staffAlertFailures) {
    alerts.push({
      kind: "staff_alert_failures",
      headline: `${c.staffAlertFailures} staff alerts reached nobody, so customers may be waiting`,
      dedupeKey: today,
      subject: `${businessName}: staff were not told about ${c.staffAlertFailures} conversations`,
      detail:
        `${c.staffAlertFailures} conversations needed a person in the last ${t.windowHours} hour(s), but the staff ` +
        "alert reached nobody. Those customers may be waiting. Check the staff WhatsApp number and the " +
        "maton_team_alert template, or the email settings, then open the Activity page.",
    });
  }
  for (const p of c.jobProblems) {
    alerts.push({
      kind: "job_problem",
      headline: `${JOB_LABEL[p.job] ?? p.job} reported a problem`,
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
      headline: "AI usage is much higher than usual today",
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
  const [pipeline, delivery, unalerted, jobs, tokens, crm] = await Promise.all([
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
    db.query<{ n: string }>(
      // A stored staff alert result that reached no one: { emails: 0, whatsapps: 0, slack: 0 }.
      "select ((select count(*) from decisions where staff_alert is not null and created_at > now() - $1::interval" +
        "   and coalesce((staff_alert->>'emails')::int, 0) + coalesce((staff_alert->>'whatsapps')::int, 0) + coalesce((staff_alert->>'slack')::int, 0) = 0)" +
        " + (select count(distinct conversation_id) from messages where failure_alert is not null" +
        "   and failure_alerted_at > now() - $1::interval" +
        "   and coalesce((failure_alert->>'emails')::int, 0) + coalesce((failure_alert->>'whatsapps')::int, 0) + coalesce((failure_alert->>'slack')::int, 0) = 0))::text as n",
      [window],
    ),
    db.query<{ name: string; last_error: string }>("select name, last_error from job_runs where last_error is not null order by name"),
    db.query<{ today: string | null; avg: string | null }>(
      "select" +
        " (select sum(coalesce(input_tokens,0) + coalesce(output_tokens,0)) from decisions where created_at >= date_trunc('day', now()))::text as today," +
        " (select sum(coalesce(input_tokens,0) + coalesce(output_tokens,0)) / 7.0 from decisions" +
        "   where created_at >= date_trunc('day', now()) - interval '7 days' and created_at < date_trunc('day', now()))::text as avg",
    ),
    // A CRM sync that failed permanently (wrong token, missing scope or property) in the window.
    db.query<{ error: string }>(
      "select error from crm_syncs where status = 'failed' and updated_at > now() - $1::interval order by updated_at desc limit 1",
      [window],
    ),
  ]);
  return {
    pipelineFailures: Number(pipeline.rows[0]?.n ?? 0),
    deliveryFailures: Number(delivery.rows[0]?.n ?? 0),
    staffAlertFailures: Number(unalerted.rows[0]?.n ?? 0),
    jobProblems: [...jobs.rows.map((r) => ({ job: r.name, error: r.last_error })), ...crm.rows.map((r) => ({ job: "crm-sync", error: r.error }))],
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

// WhatsApp numbers for owner alerts (OPERATOR_ALERT_WHATSAPP), digits only.
export function operatorWhatsApps(): string[] {
  return (env().OPERATOR_ALERT_WHATSAPP ?? "")
    .split(",")
    .map((s) => s.replace(/[^\d]/g, ""))
    .filter((s) => s.length >= 8 && s.length <= 15);
}

type Staff = readonly { email?: string; whatsapp?: string }[];

// Who owner alerts go to: the operator's working channels, or else the client's staff.
export function ownerRecipients(
  staff: Staff = clientConfig.staff,
  canEmail: boolean = emailConfigured(),
): { emails: string[]; phones: string[]; to: "operator" | "staff" } {
  const emails = canEmail ? operatorEmails() : [];
  const phones = operatorWhatsApps();
  if (emails.length || phones.length) return { emails, phones, to: "operator" };
  return {
    emails: canEmail ? staff.map((s) => s.email?.trim() ?? "").filter((s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) : [],
    phones: staff.map((s) => (s.whatsapp ?? "").replace(/[^\d]/g, "")).filter((s) => s.length >= 8 && s.length <= 15),
    to: "staff",
  };
}

export type OwnerAlertsResult = { raised: number; sent: number; skipped?: string };

type SendEmail = (m: { to: string[]; subject: string; body: string }) => Promise<{ ok: true } | { ok: false; error: string }>;
type SendTemplate = (send: { to: string; name: string; language: string; bodyParams: string[] }) => Promise<unknown>;

// An alert counts as sent when it reached the operator by at least one channel (email, WhatsApp).
// When it reached nobody, the reason is stored on the owner_alerts row.
export async function runOwnerAlerts(
  db: pg.Pool,
  sendEmail: SendEmail = (m) => sendTextEmail(m),
  now: Date = new Date(),
  sendTemplate: SendTemplate = (s) => sendWhatsAppTemplate(s),
  staff: Staff = clientConfig.staff,
  postSlack: PostSlack | null = slackConfigured() ? (t) => postToSlack(t) : null,
): Promise<OwnerAlertsResult> {
  const alerts = decideAlerts(await loadConditions(db), clientConfig.businessName, now);
  const { emails, phones } = ownerRecipients(staff);
  const unsentEmail = !emailConfigured() && operatorEmails().length > 0;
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

    let delivered = false;
    const errors: string[] = [];
    if (emails.length) {
      const r = await sendEmail({ to: emails, subject: alert.subject, body: `${alert.detail}\n\n— ${clientConfig.businessName} support automation` });
      if (r.ok) delivered = true;
      else errors.push(`email: ${r.error}`);
    } else if (unsentEmail) {
      errors.push("email sending is not configured");
    }
    for (const to of phones) {
      try {
        await sendTemplate({
          to,
          name: OWNER_ALERT_TEMPLATE.name,
          language: OWNER_ALERT_TEMPLATE.language,
          bodyParams: [shorten(clientConfig.businessName, 60), shorten(alert.headline, 120)],
        });
        delivered = true;
      } catch (error) {
        errors.push(`whatsapp ${to}: ${(error as Error).message}`);
      }
    }
    // The Slack admin channel gets every owner alert, alongside whoever else is told.
    if (postSlack) {
      const r = await postSlack(`${alert.subject}

${alert.detail}`);
      if (r.ok) delivered = true;
      else errors.push(`slack: ${r.error}`);
    }
    if (!emails.length && !phones.length && !postSlack) {
      errors.push("nobody to alert: Slack is not set up, no staff WhatsApp number (or staff email with email sending) in client/config.ts, and no OPERATOR_ALERT_* set");
    }

    // Sent if anyone got it; the errors of a channel that failed are kept either way.
    const error = errors.length ? errors.join("; ").slice(0, 1000) : null;
    if (delivered) sent += 1;
    await db.query("update owner_alerts set sent_at = case when $2 then now() end, error = $3 where id = $1", [id, delivered, error]);
    if (!delivered) console.error(`[owner-alerts] ${alert.subject}: reached nobody (${error})`);
  }
  return { raised, sent };
}
