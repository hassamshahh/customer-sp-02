import type { ClientConfig } from "../config/client.ts";
import type { Env } from "../config/env.ts";
import { COD_TEMPLATE, OWNER_ALERT_TEMPLATE, WHATSAPP_ALERT_TEMPLATE } from "../config/notifications.ts";

// What `npm run setup` checks before touching anything: which environment variables this client's
// configuration needs, given the modules it is built with and how staff are alerted. Pure, so the
// rules are tested; the script does the I/O.

// "ok" is used by the live preflight checks (preflight.ts) to say what they confirmed.
export type Check = { level: "error" | "warning" | "ok"; message: string };

const missing = (e: Env, keys: (keyof Env)[]) => keys.filter((k) => !e[k]);

export function usesWhatsApp(e: Env, c: ClientConfig): boolean {
  return (
    Boolean(e.WHATSAPP_PHONE_NUMBER_ID || e.WHATSAPP_ACCESS_TOKEN || e.OPERATOR_ALERT_WHATSAPP) ||
    c.modules.some((m) => m === "cod" || m === "carts" || m === "broadcasts") ||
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
  need(["ADMIN_PASSWORD_HASH", "SESSION_SECRET"], "The settings page needs a password (npm run -s set-password -- \"…\") and a session secret");
  need(["TRIGGER_SECRET_KEY", "TRIGGER_PROJECT_REF"], "Background jobs need the client's Trigger.dev project");
  need(["SITE_URL"], "Links in alerts and the webhook addresses need the deployment's public URL");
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

  const shopify = Boolean(e.SHOPIFY_SHOP_DOMAIN && e.SHOPIFY_ACCESS_TOKEN);
  const woo = Boolean(e.WOOCOMMERCE_SITE_URL && e.WOOCOMMERCE_CONSUMER_KEY && e.WOOCOMMERCE_CONSUMER_SECRET);
  if (c.modules.includes("orders") && !shopify) {
    out.push({ level: "error", message: "The orders module looks orders up in Shopify: set SHOPIFY_SHOP_DOMAIN and SHOPIFY_ACCESS_TOKEN." });
  }
  if (c.modules.includes("cod") && !shopify && !woo) {
    out.push({ level: "error", message: "COD confirmation reads orders from Shopify or WooCommerce: connect one of them." });
  }
  if (c.modules.includes("carts") && !shopify) {
    out.push({ level: "error", message: "Abandoned-cart reminders need Shopify: set SHOPIFY_SHOP_DOMAIN and SHOPIFY_ACCESS_TOKEN." });
  }

  const sendsEmail = Boolean((e.RESEND_API_KEY || e.POSTMARK_SERVER_TOKEN) && e.EMAIL_FROM_ADDRESS);
  if (!sendsEmail && c.staff.some((s) => s.email)) {
    out.push({ level: "warning", message: "Staff have email addresses but email sending is not set up, so they get no email alerts." });
  }
  if (c.modules.includes("weekly_report") && !sendsEmail) {
    out.push({ level: "error", message: "The weekly report is an email: set RESEND_API_KEY or POSTMARK_SERVER_TOKEN, and EMAIL_FROM_ADDRESS." });
  }
  // Owner alerts are how anyone learns that something broke (a key missing, replies failing). With
  // no working way to reach the operator they are stored and never sent, so this fails loudly.
  const ownerByEmail = Boolean(e.OPERATOR_ALERT_EMAIL && sendsEmail);
  const ownerByWhatsApp = Boolean(e.OPERATOR_ALERT_WHATSAPP);
  if (!ownerByEmail && !ownerByWhatsApp) {
    out.push({
      level: "error",
      message: e.OPERATOR_ALERT_EMAIL
        ? "Owner alerts can't reach you: OPERATOR_ALERT_EMAIL is set but email sending is not. Set OPERATOR_ALERT_WHATSAPP (your WhatsApp number), or set up email sending."
        : "Owner alerts can't reach you, so nobody is told when something breaks: set OPERATOR_ALERT_WHATSAPP (your WhatsApp number) or OPERATOR_ALERT_EMAIL with email sending.",
    });
  } else if (e.OPERATOR_ALERT_EMAIL && !sendsEmail) {
    out.push({ level: "warning", message: "OPERATOR_ALERT_EMAIL is set but email sending is not, so owner alerts go by WhatsApp only." });
  }
  return out;
}

// The WhatsApp templates this deployment sends, so setup creates exactly those.
export function templatesNeeded(c: ClientConfig, e: Partial<Env> = {}) {
  const list: (typeof WHATSAPP_ALERT_TEMPLATE | typeof COD_TEMPLATE | typeof OWNER_ALERT_TEMPLATE)[] = [];
  if (c.staff.some((s) => s.whatsapp)) list.push(WHATSAPP_ALERT_TEMPLATE);
  if (c.modules.includes("cod")) list.push(COD_TEMPLATE);
  if (e.OPERATOR_ALERT_WHATSAPP) list.push(OWNER_ALERT_TEMPLATE);
  return list;
}

// Where the client's providers must send webhooks, and what the uptime monitor polls.
export function webhookAddresses(siteUrl: string, e: Env, c: ClientConfig): string[] {
  const base = siteUrl.replace(/\/+$/, "");
  const lines = [`Uptime monitor:   ${base}/health   (alert when it is not 200)`, `Settings page:    ${base}/`];
  if (usesWhatsApp(e, c)) {
    lines.push(`Meta webhook:     ${base}/webhooks/whatsapp   verify token = WHATSAPP_VERIFY_TOKEN; subscribe to "messages"`);
    if (c.handoff === "coexistence") lines.push(`                  also subscribe to "smb_message_echoes" (coexistence handoff)`);
  }
  if (usesEmailChannel(c)) {
    lines.push(`Postmark inbound: ${base}/webhooks/email/<POSTMARK_INBOUND_WEBHOOK_TOKEN>`);
  }
  return lines;
}
