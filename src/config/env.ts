// Secrets and connection strings come only from environment variables (never from code or the
// client config file). A present-but-empty variable is treated as missing and fails loudly
// (carried-over lesson), rather than silently behaving as "not configured".
import { z } from "zod";

const nonEmpty = z.string().trim().min(1);

// Everything optional here is required only by the module that uses it; each module asserts its
// own with `required()` below so a client who runs email-only never needs WhatsApp secrets.
const EnvSchema = z.object({
  // Every field is optional here so reading one variable never forces another to be set (a
  // send-only email test must not need DATABASE_URL). Each module asserts what it needs with
  // required() below, which is where a missing variable fails loudly.
  DATABASE_URL: nonEmpty.optional(),
  ANTHROPIC_API_KEY: nonEmpty.optional(),
  ANTHROPIC_WORKSPACE_ID: nonEmpty.optional(),

  // Shopify (read-only order lookup)
  SHOPIFY_SHOP_DOMAIN: nonEmpty.optional(),
  SHOPIFY_ACCESS_TOKEN: nonEmpty.optional(),
  // Or a Dev Dashboard app's client ID and secret (24-hour tokens, renewed automatically).
  SHOPIFY_CLIENT_ID: nonEmpty.optional(),
  SHOPIFY_CLIENT_SECRET: nonEmpty.optional(),

  // WooCommerce (read-only REST key, used for COD confirmation)
  WOOCOMMERCE_SITE_URL: nonEmpty.optional(),
  WOOCOMMERCE_CONSUMER_KEY: nonEmpty.optional(),
  WOOCOMMERCE_CONSUMER_SECRET: nonEmpty.optional(),

  // Trigger.dev (background jobs). The webhook app needs the secret key to queue a message.
  TRIGGER_SECRET_KEY: nonEmpty.optional(),
  TRIGGER_PROJECT_REF: nonEmpty.optional(),

  // WhatsApp (Meta Cloud API)
  WHATSAPP_PHONE_NUMBER_ID: nonEmpty.optional(),
  WHATSAPP_ACCESS_TOKEN: nonEmpty.optional(),
  WHATSAPP_VERIFY_TOKEN: nonEmpty.optional(),
  WHATSAPP_APP_SECRET: nonEmpty.optional(),
  WHATSAPP_WABA_ID: nonEmpty.optional(),

  // Email (Postmark inbound, Resend or Postmark outbound)
  POSTMARK_INBOUND_WEBHOOK_TOKEN: nonEmpty.optional(),
  RESEND_API_KEY: nonEmpty.optional(),
  POSTMARK_SERVER_TOKEN: nonEmpty.optional(),
  EMAIL_FROM_ADDRESS: nonEmpty.optional(),
  EMAIL_FROM_NAME: nonEmpty.optional(),
  EMAIL_INBOUND_DOMAIN: nonEmpty.optional(),
  EMAIL_INBOUND_LOCAL_PART: nonEmpty.optional(),

  // Owner (operator) alerts
  OPERATOR_ALERT_EMAIL: nonEmpty.optional(),
  // WhatsApp number(s), comma-separated, for owner alerts (template maton_owner_alert).
  OPERATOR_ALERT_WHATSAPP: nonEmpty.optional(),

  // Slack app (required: the team's inbox and control panel): bot token (xoxb-…) and signing secret.
  SLACK_BOT_TOKEN: nonEmpty.optional(),
  SLACK_SIGNING_SECRET: nonEmpty.optional(),

  // HubSpot private app token (module crm_sync): scopes crm.objects.contacts.read/write.
  HUBSPOT_ACCESS_TOKEN: nonEmpty.optional(),

  // Google Calendar (clinic pack): a service account's email and private key (the PEM from its JSON
  // key file; "\n" escapes are accepted). Each calendar is shared with the service account.
  GOOGLE_SERVICE_ACCOUNT_EMAIL: nonEmpty.optional(),
  GOOGLE_SERVICE_ACCOUNT_KEY: nonEmpty.optional(),

  // The public URL of this deployment (webhooks, /health); setup checks it answers.
  SITE_URL: nonEmpty.optional(),
});

export type Env = z.infer<typeof EnvSchema>;

// Not memoised: process.env can change between calls (a script loads .env late; tests set
// variables per case). The zod parse of a handful of fields is cheap.
export function env(): Env {
  const parsed = EnvSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid environment configuration: ${issues}`);
  }
  return parsed.data;
}

// Assert that a specific variable is present, for a module that needs it. Returns the value so
// callers get a non-optional string. This is where a missing variable fails loudly.
export function required<K extends keyof Env>(key: K): NonNullable<Env[K]> {
  const value = env()[key];
  if (value === undefined) {
    throw new Error(`${key} is required but not set.`);
  }
  return value as NonNullable<Env[K]>;
}
