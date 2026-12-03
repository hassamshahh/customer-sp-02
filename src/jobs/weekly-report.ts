import type pg from "pg";
import { clientConfig } from "../../client/config.ts";
import { env } from "../config/env.ts";
import { getEnabledModules } from "../db/settings.ts";
import { emailConfigured, sendTextEmail } from "../alerts/email.ts";
import { computeWeekly, weeklyReportText, worthSending } from "../reports/weekly.ts";

// Send the weekly summary email to the client's staff. Called from a weekly Trigger.dev schedule
// (Monday morning). Skips quietly when the module is off, email isn't set up, or nothing happened.
export type WeeklyReportResult = { sent: boolean; reason?: string };

export async function sendWeeklyReport(
  db: pg.Pool,
  sendEmail: (m: { to: string[]; subject: string; body: string }) => Promise<{ ok: boolean }> = (m) => sendTextEmail(m),
): Promise<WeeklyReportResult> {
  const modules = await getEnabledModules(db);
  if (!modules.includes("weekly_report")) return { sent: false, reason: "module off" };
  if (!emailConfigured()) return { sent: false, reason: "email not configured" };

  const recipients = clientConfig.staff.map((s) => s.email).filter((e): e is string => Boolean(e));
  if (!recipients.length) return { sent: false, reason: "no staff email" };

  const stats = await computeWeekly(db);
  if (!worthSending(stats)) return { sent: false, reason: "nothing to report" };

  const link = env().SITE_URL?.replace(/\/+$/, "") ?? "";
  const { subject, body } = weeklyReportText(clientConfig.businessName, stats, link ? `${link}/` : "the settings page");
  const r = await sendEmail({ to: recipients, subject, body });
  return { sent: r.ok, reason: r.ok ? undefined : "send failed" };
}
