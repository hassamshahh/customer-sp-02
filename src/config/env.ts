// Secrets and connection strings come only from environment variables (never from code or the
// client config file). A present-but-empty variable is treated as missing and fails loudly
// (carried-over lesson), rather than silently behaving as "not configured".
import { z } from "zod";

const nonEmpty = z.string().trim().min(1);

// Everything optional here is required only by the module that uses it; each module asserts its
// own with `required()` below so a client who runs email-only never needs WhatsApp secrets.
const EnvSchema = z.object({
  DATABASE_URL: nonEmpty,
  ANTHROPIC_API_KEY: nonEmpty.optional(),
  ANTHROPIC_WORKSPACE_ID: nonEmpty.optional(),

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

  // Settings page (one admin password per client, stored hashed)
  ADMIN_PASSWORD_HASH: nonEmpty.optional(),
  SESSION_SECRET: nonEmpty.optional(),

  // Owner (operator) alerts
  OPERATOR_ALERT_EMAIL: nonEmpty.optional(),
});

export type Env = z.infer<typeof EnvSchema>;

let cached: Env | null = null;

export function env(): Env {
  if (cached) return cached;
  const parsed = EnvSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid environment configuration: ${issues}`);
  }
  cached = parsed.data;
  return cached;
}

// Assert that a specific variable is present, for a module that needs it. Returns the value so
// callers get a non-optional string.
export function required<K extends keyof Env>(key: K): NonNullable<Env[K]> {
  const value = env()[key];
  if (value === undefined) {
    throw new Error(`${key} is required but not set.`);
  }
  return value as NonNullable<Env[K]>;
}

// Test-only: clear the memoised env so a test can set different variables.
export function resetEnvCache(): void {
  cached = null;
}
