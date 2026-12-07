import type { ClientConfig } from "../config/client.ts";
import type { Env } from "../config/env.ts";
import { shopifyEnvConfigured } from "../integrations/shopify/auth.ts";
import {
  APPOINTMENT_REMINDER_24H_TEMPLATE,
  APPOINTMENT_REMINDER_2H_TEMPLATE,
  COD_TEMPLATE,
  OWNER_ALERT_TEMPLATE,
  WHATSAPP_ALERT_TEMPLATE,
  type SYSTEM_TEMPLATES,
} from "../config/notifications.ts";

// What `npm run setup` checks before touching anything: which environment variables this client's
// configuration needs, given the modules it is built with and how staff are alerted. Pure, so the
// rules are tested; the script does the I/O.

// "ok" is used by the live preflight checks (preflight.ts) to say what they confirmed.
export type Check = { level: "error" | "warning" | "ok"; message: string };

const missing = (e: Env, keys: (keyof Env)[]) => keys.filter((k) => !e[k]);

export function usesWhatsApp(e: Env, c: ClientConfig): boolean {
  return (
    Boolean(e.WHATSAPP_PHONE_NUMBER_ID || e.WHATSAPP_ACCESS_TOKEN || e.OPERATOR_ALERT_WHATSAPP) ||
    c.modules.some((m) => m === "cod" || m === "carts" || m === "broadcasts" || m === "appointment_reminders") ||
    c.staff.some((s) => s.whatsapp)
  );
}

export function usesEmailChannel(c: ClientConfig): boolean {
  return c.modules.includes("email");
}

export function envChecks(e: Env, c: ClientConfig): Check[] {
  const out: Check[] = [];
  const need = (keys: (keyof Env)[], why: string) => {
    const gone = missing(e, keys);
    if (gone.length) out.push({ level: "error", message: `${why}: set ${gone.join(", ")}.` });
  };

  need(["DATABASE_URL", "ANTHROPIC_API_KEY"], "Always needed");
  need(["TRIGGER_SECRET_KEY", "TRIGGER_PROJECT_REF"], "Background jobs need the client's Trigger.dev project");
  need(["SITE_URL"], "The webhook addresses and the live checks need the deployment's public URL");
  if (e.SITE_URL && !/^https:\/\/[^/\s]+\/?$/.test(e.SITE_URL)) {
    out.push({ level: "error", message: "SITE_URL must be the bare https address of the deployment, e.g. https://support.example.com" });
  }

  if (usesWhatsApp(e, c)) {
    need(
      ["WHATSAPP_PHONE_NUMBER_ID", "WHATSAPP_ACCESS_TOKEN", "WHATSAPP_APP_SECRET", "WHATSAPP_VERIFY_TOKEN", "WHATSAPP_WABA_ID"],
      "WhatsApp (used by this client's modules or staff alerts)",
    );
  }
  if (usesEmailChannel(c)) {
    need(["POSTMARK_INBOUND_WEBHOOK_TOKEN", "EMAIL_INBOUND_DOMAIN", "EMAIL_FROM_ADDRESS"], "The email channel");
    if (!e.RESEND_API_KEY && !e.POSTMARK_SERVER_TOKEN) {
      out.push({ level: "error", message: "The email channel sends replies: set RESEND_API_KEY or POSTMARK_SERVER_TOKEN." });
    }
  }

  const shopify = shopifyEnvConfigured(e);
  const woo = Boolean(e.WOOCOMMERCE_SITE_URL && e.WOOCOMMERCE_CONSUMER_KEY && e.WOOCOMMERCE_CONSUMER_SECRET);
  if (c.modules.includes("orders") && !shopify) {
    out.push({ level: "error", message: "The orders module looks orders up in Shopify: set SHOPIFY_SHOP_DOMAIN with SHOPIFY_ACCESS_TOKEN (or SHOPIFY_CLIENT_ID and SHOPIFY_CLIENT_SECRET)." });
  }
  if (c.modules.includes("cod") && !shopify && !woo) {
    out.push({ level: "error", message: "COD confirmation reads orders from Shopify or WooCommerce: connect one of them." });
  }
  if (c.modules.includes("carts") && !shopify) {
    out.push({ level: "error", message: "Abandoned-cart reminders need Shopify: set SHOPIFY_SHOP_DOMAIN with SHOPIFY_ACCESS_TOKEN (or SHOPIFY_CLIENT_ID and SHOPIFY_CLIENT_SECRET)." });
  }

  if (c.modules.includes("crm_sync")) need(["HUBSPOT_ACCESS_TOKEN"], "CRM sync (module crm_sync) needs the HubSpot private app token");

  // Clinic: appointments come from Google Calendar; without it every appointment request goes to a
  // person, which is safe but not what a clinic deploys this for.
  if (c.industry === "clinic") {
    need(["GOOGLE_SERVICE_ACCOUNT_EMAIL", "GOOGLE_SERVICE_ACCOUNT_KEY"], "The clinic pack books appointments in Google Calendar and needs the service account");
    if (e.GOOGLE_SERVICE_ACCOUNT_KEY && !e.GOOGLE_SERVICE_ACCOUNT_KEY.includes("PRIVATE KEY")) {
      out.push({ level: "error", message: "GOOGLE_SERVICE_ACCOUNT_KEY must be the private_key from the service account's JSON key (-----BEGIN PRIVATE KEY-----…)." });
    }
  }

  const sendsEmail = Boolean((e.RESEND_API_KEY || e.POSTMARK_SERVER_TOKEN) && e.EMAIL_FROM_ADDRESS);
  // Slack is required: it is the team's control panel (there is no website), and the admin channel
  // is where handoff, failed-delivery and owner alerts always arrive (invariant 7).
  out.push(...slackConfigProblems(c).map((message): Check => ({ level: "error", message })));
  need(["SLACK_BOT_TOKEN", "SLACK_SIGNING_SECRET"], "Slack (the team's inbox and control panel) needs the Slack app's bot token and signing secret");
  if (e.SLACK_BOT_TOKEN && !e.SLACK_BOT_TOKEN.startsWith("xoxb-")) out.push({ level: "error", message: "SLACK_BOT_TOKEN must be the app's Bot User OAuth Token (xoxb-…)." });
  if (!sendsEmail && c.staff.some((s) => s.email)) {
    out.push({ level: "warning", message: "Staff have email addresses but email sending is not set up, so they get no email alerts." });
  }
  if (c.modules.includes("weekly_report") && !sendsEmail) {
    out.push({ level: "warning", message: "The weekly report goes to the Slack admin channel only: email sending is not set up." });
  }
  // Owner alerts are how anyone learns that something broke (a key missing, replies failing). They go
  // to the operator (OPERATOR_ALERT_*) when that can send, else to the client's staff. With nobody
  // reachable they are stored and never sent, so this fails loudly.
  const owner = ownerAlertsGoTo(e, c);
  if (owner === "nobody") {
    out.push({
      level: "error",
      message:
        "Owner alerts (something broke) can reach nobody: set up Slack (SLACK_BOT_TOKEN, slackAdminChannelId), give a staff member a WhatsApp number " +
        "in client/config.ts, or set OPERATOR_ALERT_WHATSAPP, or OPERATOR_ALERT_EMAIL with email sending.",
    });
  } else if (e.OPERATOR_ALERT_EMAIL && !sendsEmail) {
    out.push({
      level: "warning",
      message: `OPERATOR_ALERT_EMAIL is set but email sending is not, so owner alerts go to ${owner === "operator" ? "OPERATOR_ALERT_WHATSAPP" : owner === "staff" ? "the client's staff" : "Slack only"}.`,
    });
  }
  return out;
}

// Who gets owner alerts: mirrors ownerRecipients() in alerts/owner.ts.
// The Slack admin channel gets every owner alert as well; it only decides the answer when nobody else is reachable.
export function ownerAlertsGoTo(e: Partial<Env>, c: ClientConfig): "operator" | "staff" | "slack" | "nobody" {
  const sendsEmail = Boolean((e.RESEND_API_KEY || e.POSTMARK_SERVER_TOKEN) && e.EMAIL_FROM_ADDRESS);
  if (e.OPERATOR_ALERT_WHATSAPP || (e.OPERATOR_ALERT_EMAIL && sendsEmail)) return "operator";
  if (c.staff.some((s) => s.whatsapp) || (sendsEmail && c.staff.some((s) => s.email))) return "staff";
  return e.SLACK_BOT_TOKEN && c.slackAdminChannelId ? "slack" : "nobody";
}

// Owner alerts go by WhatsApp to the operator's numbers, or to staff numbers when they are the
// recipients.
function ownerAlertsByWhatsApp(e: Partial<Env>, c: ClientConfig): boolean {
  const to = ownerAlertsGoTo(e, c);
  return to === "operator" ? Boolean(e.OPERATOR_ALERT_WHATSAPP) : to === "staff" && c.staff.some((s) => s.whatsapp);
}

// The WhatsApp templates this deployment sends, so setup creates exactly those.
export function templatesNeeded(c: ClientConfig, e: Partial<Env> = {}) {
  const list: (typeof SYSTEM_TEMPLATES)[number][] = [];
  if (c.staff.some((s) => s.whatsapp)) list.push(WHATSAPP_ALERT_TEMPLATE);
  if (c.modules.includes("cod")) list.push(COD_TEMPLATE);
  if (c.modules.includes("appointment_reminders")) list.push(APPOINTMENT_REMINDER_24H_TEMPLATE, APPOINTMENT_REMINDER_2H_TEMPLATE);
  if (ownerAlertsByWhatsApp(e, c)) list.push(OWNER_ALERT_TEMPLATE);
  return list;
}

// Where the client's providers must send webhooks, and what the uptime monitor polls.
export function webhookAddresses(siteUrl: string, e: Env, c: ClientConfig): string[] {
  const base = siteUrl.replace(/\/+$/, "");
  const lines = [
    `Uptime monitor:   ${base}/health   (alert when it is not 200)`,
    `Slack events:     ${base}/webhooks/slack/events   (Event Subscriptions → Request URL)`,
    `Slack buttons:    ${base}/webhooks/slack/interactions   (Interactivity → Request URL)`,
    `Slack command:    ${base}/webhooks/slack/commands   (Slash Commands → /support → Request URL)`,
  ];
  if (usesWhatsApp(e, c)) {
    lines.push(`Meta webhook:     ${base}/webhooks/whatsapp   verify token = WHATSAPP_VERIFY_TOKEN; subscribe to "messages"`);
    if (c.handoff === "coexistence") lines.push(`                  also subscribe to "smb_message_echoes" (coexistence handoff)`);
  }
  if (usesEmailChannel(c)) {
    lines.push(`Postmark inbound: ${base}/webhooks/email/<POSTMARK_INBOUND_WEBHOOK_TOKEN>`);
  }
  return lines;
}

// The engine ships client/config.ts with obvious placeholders. Setup refuses to run until every one
// is replaced, so a deployment never alerts "+920000000000" or names itself "Example Shop".
export const PLACEHOLDER_BUSINESS_NAMES = ["Example Shop", "Example Clinic"];

export function placeholderProblems(c: ClientConfig): string[] {
  const out: string[] = [];
  if (PLACEHOLDER_BUSINESS_NAMES.includes(c.businessName.trim())) out.push(`businessName is still the placeholder "${c.businessName}".`);
  for (const s of c.staff) {
    // A number whose digits after the country code are all zeros is a placeholder.
    if (s.whatsapp && /^\+?\d{1,4}0{7,}$/.test(s.whatsapp.replace(/[\s-]/g, ""))) out.push(`staff "${s.name}" has the placeholder WhatsApp number ${s.whatsapp}.`);
    if (s.email && /@example\.(com|org|net)$/i.test(s.email.trim())) out.push(`staff "${s.name}" has the placeholder email ${s.email}.`);
  }
  // Slack ids whose digits are all zeros are placeholders.
  const zeros = (id: string) => /^[A-Z]0+$/.test(id);
  if (c.slackAdminChannelId && zeros(c.slackAdminChannelId)) out.push(`slackAdminChannelId is still the placeholder ${c.slackAdminChannelId}.`);
  for (const id of c.slackAdmins) if (zeros(id)) out.push(`slackAdmins still has the placeholder ${id}.`);
  if (c.slackInbox && zeros(c.slackInbox.channelId)) out.push(`slackInbox.channelId is still the placeholder ${c.slackInbox.channelId}.`);
  return out;
}

// What Slack needs from client/config.ts: the admin channel, at least one admin, and the inbox
// channel when the slack_inbox module is built in.
export function slackConfigProblems(c: ClientConfig): string[] {
  const out: string[] = [];
  if (!c.slackAdminChannelId) out.push("Slack needs slackAdminChannelId in client/config.ts (the private admin channel's id).");
  if (!c.slackAdmins.length) out.push("Slack needs at least one member id in slackAdmins in client/config.ts (who may change settings).");
  if (c.modules.includes("slack_inbox") && !c.slackInbox) out.push("The Slack inbox needs slackInbox.channelId in client/config.ts (the inbox channel's id).");
  return out;
}
