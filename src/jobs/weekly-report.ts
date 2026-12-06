import type pg from "pg";
import { clientConfig } from "../../client/config.ts";
import { getEnabledModules } from "../db/settings.ts";
import { emailConfigured, sendTextEmail } from "../alerts/email.ts";
import { postToSlack, slackConfigured, slackLink, type PostSlack } from "../alerts/slack.ts";
import { computeWeekly, weeklyReportText, worthSending } from "../reports/weekly.ts";

// The weekly summary, posted to the Slack admin channel and emailed to staff when email sending is
// set up. Called from a weekly Trigger.dev schedule (Monday morning). Skips quietly when the module
// is off, there is nowhere to send it, or nothing happened.
export type WeeklyReportResult = { sent: boolean; reason?: string; slack?: boolean; email?: boolean };

type SendEmail = (m: { to: string[]; subject: string; body: string }) => Promise<{ ok: boolean }>;

export async function sendWeeklyReport(
  db: pg.Pool,
  sendEmail: SendEmail | null = emailConfigured() ? (m) => sendTextEmail(m) : null,
  postSlack: PostSlack | null = slackConfigured() ? (t) => postToSlack(t) : null,
): Promise<WeeklyReportResult> {
  const modules = await getEnabledModules(db);
  if (!modules.includes("weekly_report")) return { sent: false, reason: "module off" };

  const recipients = clientConfig.staff.map((s) => s.email).filter((e): e is string => Boolean(e));
  const byEmail = Boolean(sendEmail && recipients.length);
  if (!byEmail && !postSlack) return { sent: false, reason: "nowhere to send it" };

  const stats = await computeWeekly(db);
  if (!worthSending(stats)) return { sent: false, reason: "nothing to report" };

  const { subject, body } = weeklyReportText(clientConfig.businessName, stats, slackLink(clientConfig.slackAdminChannelId));
  const slack = postSlack ? (await postSlack(`${subject}\n\n${body}`)).ok : undefined;
  const email = byEmail ? (await sendEmail!({ to: recipients, subject, body })).ok : undefined;
  const sent = Boolean(slack || email);
  return { sent, reason: sent ? undefined : "send failed", slack, email };
}
