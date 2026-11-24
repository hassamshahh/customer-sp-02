import { clientConfig } from "../../client/config.ts";
import { env } from "../config/env.ts";
import { WHATSAPP_ALERT_TEMPLATE, WHATSAPP_ALERT_MAX_NUMBERS } from "../config/notifications.ts";
import type { Outcome } from "../core/pipeline.ts";
import { buildStaffAlert } from "./team.ts";
import { emailConfigured, sendTextEmail } from "./email.ts";
import { sendWhatsAppTemplate } from "../channels/whatsapp/template-send.ts";

// Tell the client's staff that a conversation needs a person. Email carries the reason + AI
// summary; the WhatsApp template carries the reason only (invariant 7, team-alert rules). Never
// the customer's message. Failures are logged, never thrown: a handoff is already recorded in the
// database, and failing here would just retry the whole message for the sake of a notification.

export type NotifyDeps = {
  sendEmail?: (message: { to: string[]; subject: string; body: string }) => Promise<{ ok: boolean }>;
  sendTemplate?: (send: { to: string; name: string; language: string; bodyParams: string[] }) => Promise<unknown>;
};

export type NotifyResult = { emails: number; whatsapps: number; errors: string[] };

function settingsLink(): string {
  const base = env().SITE_URL?.replace(/\/+$/, "") ?? "";
  return base ? `${base}/` : "the settings page";
}

export async function notifyStaffOfHandoff(outcome: Outcome, deps: NotifyDeps = {}): Promise<NotifyResult> {
  const alert = buildStaffAlert({ businessName: clientConfig.businessName, outcome, link: settingsLink() });
  const sendEmail = deps.sendEmail ?? ((m) => sendTextEmail(m));
  const sendTemplate = deps.sendTemplate ?? ((s) => sendWhatsAppTemplate(s));
  const result: NotifyResult = { emails: 0, whatsapps: 0, errors: [] };

  const emailRecipients = clientConfig.staff.map((s) => s.email).filter((e): e is string => Boolean(e));
  if (emailRecipients.length && (deps.sendEmail || emailConfigured())) {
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

  if (result.errors.length) console.error("staff alert problems", result.errors);
  return result;
}
