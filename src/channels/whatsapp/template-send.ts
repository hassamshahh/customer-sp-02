import { WHATSAPP_LIMITS } from "../../config/channels.ts";
import { PermanentSendError, SEND_TIMEOUT_MS, TransientSendError } from "../types.ts";
import { whatsappCredentials } from "./credentials.ts";
import { classifyGraphError, graphUrl, normalisePhone } from "./outbound.ts";

// Sends an approved WhatsApp template (a business-started message: team alert, COD confirmation),
// which, unlike a free-form reply, is allowed outside the 24-hour service window. Body values fill
// the template's {{1}}, {{2}}… placeholders in order; optional button URL/payload params are not
// used here. Errors reuse the same permanent/transient classification as text sends.

export type TemplateSend = {
  to: string;
  name: string;
  language: string;
  bodyParams: string[];
};

type GraphResponse = { messages?: { id?: string }[]; error?: { message?: string; code?: number } };

export async function sendWhatsAppTemplate(send: TemplateSend, fetchImpl: typeof fetch = fetch): Promise<{ providerMessageId: string }> {
  const { phoneNumberId, accessToken } = whatsappCredentials();
  const to = normalisePhone(send.to);
  if (!to) throw new PermanentSendError("No usable phone number for the template.", "bad_handle");

  let response: Response;
  try {
    response = await fetchImpl(graphUrl(phoneNumberId, WHATSAPP_LIMITS.graphApiVersion), {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to,
        type: "template",
        template: {
          name: send.name,
          language: { code: send.language },
          components: send.bodyParams.length
            ? [{ type: "body", parameters: send.bodyParams.map((text) => ({ type: "text", text })) }]
            : [],
        },
      }),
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
