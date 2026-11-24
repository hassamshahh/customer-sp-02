// Channel limits and provider choice. In the kit these are per-client (one deployment), so the
// values are constants and the provider is chosen from the client's own env.
import { env, required } from "./env.ts";

export const EMAIL_LIMITS = {
  // A customer message longer than this is truncated before the model sees it (usually quoted
  // history our stripper missed).
  maxInboundChars: 20_000,
  maxSubjectChars: 200,
} as const;

export const WHATSAPP_LIMITS = {
  // Meta rejects a free-form text message outside a 24-hour customer service window.
  serviceWindowHours: 24,
  // WhatsApp hard-caps a text body at 4096 characters.
  maxBodyChars: 4096,
  graphApiVersion: "v23.0",
  // When a staff member replies from the WhatsApp Business app (coexistence), the bot stays quiet
  // on that conversation for this long, so the AI and the human never both reply.
  coexistencePauseMinutes: 180,
} as const;

// Outbound email goes through Resend when its key is set, otherwise Postmark. Inbound is always
// Postmark. A present-but-empty key counts as not set.
export function emailProvider(): "resend" | "postmark" {
  return env().RESEND_API_KEY ? "resend" : "postmark";
}

// Email provider credentials and addresses, from this client's env. The sender name shown to
// customers is the client's own business name, never ours.
import { clientConfig } from "../../client/config.ts";

export function resendApiKey(): string {
  return required("RESEND_API_KEY");
}

export function postmarkServerToken(): string {
  return required("POSTMARK_SERVER_TOKEN");
}

// Postmark does not sign inbound webhooks, so the URL itself carries the secret, compared in
// constant time (docs/learned-constraints in the old repo).
export function postmarkWebhookToken(): string {
  return required("POSTMARK_INBOUND_WEBHOOK_TOKEN");
}

export function emailInbound(): { localPart: string; domain: string } {
  return {
    localPart: (env().EMAIL_INBOUND_LOCAL_PART ?? "support").trim(),
    domain: required("EMAIL_INBOUND_DOMAIN").toLowerCase(),
  };
}

export function emailSender(): { address: string; name: string } {
  return {
    address: required("EMAIL_FROM_ADDRESS").toLowerCase(),
    name: (env().EMAIL_FROM_NAME ?? clientConfig.businessName).trim(),
  };
}
