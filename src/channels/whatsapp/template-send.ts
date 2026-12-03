import { WHATSAPP_LIMITS } from "../../config/channels.ts";
import { PermanentSendError, SEND_TIMEOUT_MS, TransientSendError } from "../types.ts";
import { whatsappCredentials } from "./credentials.ts";
import { classifyGraphError, graphUrl, normalisePhone } from "./outbound.ts";
import { templateValue } from "./templates.ts";

// Sends an approved WhatsApp template (a business-started message: team alert, COD confirmation),
// which, unlike a free-form reply, is allowed outside the 24-hour service window. Body values fill
// the template's {{1}}, {{2}}… placeholders in order. buttonPayloads gives each quick-reply button,
// in order, the hidden payload Meta returns when the customer taps it. Errors reuse the same
// permanent/transient classification as text sends.

export type TemplateSend = {
  to: string;
  name: string;
  language: string;
  bodyParams: string[];
  buttonPayloads?: string[];
};

type GraphResponse = { messages?: { id?: string }[]; error?: { message?: string; code?: number } };

export function templateSendPayload(send: TemplateSend, to: string) {
  const components: Record<string, unknown>[] = [];
  if (send.bodyParams.length) {
    components.push({ type: "body", parameters: send.bodyParams.map((text) => ({ type: "text", text: templateValue(text) })) });
  }
  (send.buttonPayloads ?? []).forEach((payload, index) => {
    components.push({ type: "button", sub_type: "quick_reply", index: String(index), parameters: [{ type: "payload", payload }] });
  });
  return {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to,
    type: "template",
    template: { name: send.name, language: { code: send.language }, components },
  };
}

export async function sendWhatsAppTemplate(send: TemplateSend, fetchImpl: typeof fetch = fetch): Promise<{ providerMessageId: string }> {
  const { phoneNumberId, accessToken } = whatsappCredentials();
  const to = normalisePhone(send.to);
  if (!to) throw new PermanentSendError("No usable phone number for the template.", "bad_handle");

  let response: Response;
  try {
    response = await fetchImpl(graphUrl(phoneNumberId, WHATSAPP_LIMITS.graphApiVersion), {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify(templateSendPayload(send, to)),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
  } catch (error) {
    throw new TransientSendError(`WhatsApp request failed: ${(error as Error).message}`, "network");
  }

  const body = (await response.json().catch(() => ({}))) as GraphResponse;
  if (response.ok && !body.error) {
    const id = body.messages?.[0]?.id?.trim();
    if (!id) throw new TransientSendError("WhatsApp accepted the template but returned no id.", "no_id");
    return { providerMessageId: id };
  }
  classifyGraphError(response.status, body.error);
}
