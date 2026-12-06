import { clientConfig } from "../../client/config.ts";
import { WHATSAPP_ALERT_TEMPLATE, WHATSAPP_ALERT_MAX_NUMBERS } from "../config/notifications.ts";
import type { Outcome } from "../core/pipeline.ts";
import { buildStaffAlert, type StaffAlert } from "./team.ts";
import { emailConfigured, sendTextEmail } from "./email.ts";
import { sendWhatsAppTemplate } from "../channels/whatsapp/template-send.ts";
import { postToSlack, slackConfigured, slackLink, type PostSlack } from "./slack.ts";

// Tell the client's staff that a conversation needs a person. Email and the Slack admin channel
// carry the reason + AI summary; the WhatsApp template carries the reason only (invariant 7, team-alert rules). Never
// the customer's message. Failures are returned and logged, never thrown: a handoff is already
// recorded in the database, and failing here would just retry the whole message for the sake of a
// notification. The caller stores the result in the audit (invariant 6), so a staff alert that
// reached nobody is visible and reaches the owner alerts.

export type NotifyDeps = {
  sendEmail?: (message: { to: string[]; subject: string; body: string }) => Promise<{ ok: boolean }>;
  sendTemplate?: (send: { to: string; name: string; language: string; bodyParams: string[] }) => Promise<unknown>;
  // null: not to the admin channel (the Slack inbox already opened the conversation's thread).
  postSlack?: PostSlack | null;
};

// slack: 1 when the post reached Slack (the admin channel, or the inbox thread).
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

// link: the conversation's own Slack thread when the inbox opened one, else the channel.
export async function notifyStaffOfHandoff(outcome: Outcome, deps: NotifyDeps = {}, link: string = staffAlertLink()): Promise<NotifyResult> {
  return notifyStaff(buildStaffAlert({ businessName: clientConfig.businessName, outcome, link }), deps);
}

// Where staff read the conversation when there is no thread to link to: the Slack channel.
export function staffAlertLink(): string {
  return slackLink();
}

export async function notifyStaff(alert: StaffAlert, deps: NotifyDeps = {}): Promise<NotifyResult> {
  const sendEmail = deps.sendEmail ?? ((m) => sendTextEmail(m));
  const sendTemplate = deps.sendTemplate ?? ((s) => sendWhatsAppTemplate(s));
  const postSlack = deps.postSlack === null ? null : (deps.postSlack ?? (slackConfigured() ? (t: string) => postToSlack(t) : null));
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

  if (postSlack) {
    attempted = true;
    const r = await postSlack(`${alert.emailSubject}

${alert.emailBody}`);
    if (r.ok) result.slack = 1;
    else result.errors.push(`slack: ${r.error}`);
  }

  // Nobody to tell is itself a failure: the handoff would otherwise vanish without a trace.
  if (!attempted) {
    result.errors.push("No staff alert channel: Slack is not set up, no staff WhatsApp number, and no staff email with email sending set up.");
  }

  if (result.errors.length) console.error("staff alert problems", result.errors);
  return result;
}
