import { clientConfig } from "../../client/config.ts";
import { env } from "../config/env.ts";
import { WHATSAPP_ALERT_TEMPLATE, WHATSAPP_ALERT_MAX_NUMBERS } from "../config/notifications.ts";
import type { Outcome } from "../core/pipeline.ts";
import { buildStaffAlert, type StaffAlert } from "./team.ts";
import { emailConfigured, sendTextEmail } from "./email.ts";
import { sendWhatsAppTemplate } from "../channels/whatsapp/template-send.ts";
import { postToSlack, slackConfigured, type PostSlack } from "./slack.ts";

// Tell the client's staff that a conversation needs a person. Email and the team's Slack channel
// carry the reason + AI summary; the WhatsApp template carries the reason only (invariant 7, team-alert rules). Never
// the customer's message. Failures are returned and logged, never thrown: a handoff is already
// recorded in the database, and failing here would just retry the whole message for the sake of a
// notification. The caller stores the result in the audit (invariant 6), so a staff alert that
// reached nobody is visible and reaches the owner alerts.

export type NotifyDeps = {
  sendEmail?: (message: { to: string[]; subject: string; body: string }) => Promise<{ ok: boolean }>;
  sendTemplate?: (send: { to: string; name: string; language: string; bodyParams: string[] }) => Promise<unknown>;
  postSlack?: PostSlack;
};

// slack: 1 when the post reached the team's Slack channel.
export type NotifyResult = { emails: number; whatsapps: number; slack: number; errors: string[] };

// What is stored in decisions.staff_alert / messages.failure_alert.
export type AlertRecord = NotifyResult & { at: string };

export function alertRecord(result: NotifyResult, at: Date = new Date()): AlertRecord {
  return { at: at.toISOString(), ...result };
}

// At least one staff member was actually told.
export function reachedStaff(result: NotifyResult): boolean {
  return result.emails + result.whatsapps + (result.slack ?? 0) > 0;
}

function settingsLink(): string {
  const base = env().SITE_URL?.replace(/\/+$/, "") ?? "";
  return base ? `${base}/` : "the settings page";
}

export async function notifyStaffOfHandoff(outcome: Outcome, deps: NotifyDeps = {}): Promise<NotifyResult> {
  return notifyStaff(buildStaffAlert({ businessName: clientConfig.businessName, outcome, link: settingsLink() }), deps);
}

// Builds the alert for a reason that is not a pipeline decision (see failed-delivery.ts).
export function staffAlertLink(): string {
  return settingsLink();
}

export async function notifyStaff(alert: StaffAlert, deps: NotifyDeps = {}): Promise<NotifyResult> {
  const sendEmail = deps.sendEmail ?? ((m) => sendTextEmail(m));
  const sendTemplate = deps.sendTemplate ?? ((s) => sendWhatsAppTemplate(s));
  const postSlack = deps.postSlack ?? ((t) => postToSlack(t));
  const result: NotifyResult = { emails: 0, whatsapps: 0, slack: 0, errors: [] };
  let attempted = false;

  const emailRecipients = clientConfig.staff.map((s) => s.email).filter((e): e is string => Boolean(e));
  if (emailRecipients.length && (deps.sendEmail || emailConfigured())) {
    attempted = true;
    try {
      const r = await sendEmail({ to: emailRecipients, subject: alert.emailSubject, body: alert.emailBody });
      if (r.ok) result.emails = emailRecipients.length;
      else result.errors.push("email not sent");
    } catch (error) {
      result.errors.push(`email: ${(error as Error).message}`);
    }
  }

  const numbers = clientConfig.staff
    .map((s) => s.whatsapp)
    .filter((n): n is string => Boolean(n))
    .slice(0, WHATSAPP_ALERT_MAX_NUMBERS);
  for (const to of numbers) {
    attempted = true;
    try {
      await sendTemplate({
        to,
        name: WHATSAPP_ALERT_TEMPLATE.name,
        language: WHATSAPP_ALERT_TEMPLATE.language,
        bodyParams: alert.whatsappValues,
      });
      result.whatsapps += 1;
    } catch (error) {
      result.errors.push(`whatsapp ${to}: ${(error as Error).message}`);
    }
  }

  if (deps.postSlack || slackConfigured()) {
    attempted = true;
    const r = await postSlack(`${alert.emailSubject}

${alert.emailBody}`);
    if (r.ok) result.slack = 1;
    else result.errors.push(`slack: ${r.error}`);
  }

  // Nobody to tell is itself a failure: the handoff would otherwise vanish without a trace.
  if (!attempted) {
    result.errors.push("No staff alert channel: no Slack webhook, no staff WhatsApp number, and no staff email with email sending set up.");
  }

  if (result.errors.length) console.error("staff alert problems", result.errors);
  return result;
}
