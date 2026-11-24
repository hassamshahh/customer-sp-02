import { env, required } from "../../config/env.ts";
import { PermanentSendError } from "../types.ts";

export type WhatsAppCredentials = {
  phoneNumberId: string;
  accessToken: string;
  // The WhatsApp Business Account the number belongs to (templates live on it). Optional.
  wabaId: string | null;
};

// One client per deployment, so the credentials are this client's own env vars — no per-workspace
// lookup, no decryption.
export function whatsappCredentials(): WhatsAppCredentials {
  const phoneNumberId = env().WHATSAPP_PHONE_NUMBER_ID;
  const accessToken = env().WHATSAPP_ACCESS_TOKEN;
  if (!phoneNumberId || !accessToken) {
    throw new PermanentSendError("WhatsApp is not configured (WHATSAPP_PHONE_NUMBER_ID / WHATSAPP_ACCESS_TOKEN).", "not_configured");
  }
  return { phoneNumberId, accessToken, wabaId: env().WHATSAPP_WABA_ID ?? null };
}

export function whatsappAppSecret(): string {
  return required("WHATSAPP_APP_SECRET");
}

export function whatsappVerifyToken(): string {
  return required("WHATSAPP_VERIFY_TOKEN");
}
