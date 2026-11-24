import { z } from "zod";

// Meta Cloud API webhook payloads. Every field is optional: Meta adds fields without notice, and a
// payload we do not recognise must be ignored rather than throw.
// https://developers.facebook.com/docs/whatsapp/cloud-api/webhooks/payload-examples

const contactSchema = z
  .object({ wa_id: z.string().nullish(), profile: z.object({ name: z.string().nullish() }).loose().nullish() })
  .loose();

const messageSchema = z
  .object({
    id: z.string().nullish(),
    from: z.string().nullish(),
    timestamp: z.string().nullish(),
    type: z.string().nullish(),
    text: z.object({ body: z.string().nullish() }).loose().nullish(),
    button: z.object({ text: z.string().nullish(), payload: z.string().nullish() }).loose().nullish(),
    interactive: z
      .object({
        type: z.string().nullish(),
        button_reply: z.object({ id: z.string().nullish(), title: z.string().nullish() }).loose().nullish(),
        list_reply: z.object({ id: z.string().nullish(), title: z.string().nullish() }).loose().nullish(),
      })
      .loose()
      .nullish(),
    errors: z.array(z.object({ code: z.number().nullish(), title: z.string().nullish() }).loose()).nullish(),
  })
  .loose();

const statusSchema = z
  .object({
    id: z.string().nullish(),
    status: z.string().nullish(),
    recipient_id: z.string().nullish(),
    errors: z
      .array(z.object({ code: z.number().nullish(), title: z.string().nullish(), message: z.string().nullish() }).loose())
      .nullish(),
  })
  .loose();

const valueSchema = z
  .object({
    messaging_product: z.string().nullish(),
    metadata: z.object({ phone_number_id: z.string().nullish(), display_phone_number: z.string().nullish() }).loose().nullish(),
    contacts: z.array(contactSchema).nullish(),
    messages: z.array(messageSchema).nullish(),
    statuses: z.array(statusSchema).nullish(),
  })
  .loose();

export const whatsappWebhookSchema = z
  .object({
    object: z.string().nullish(),
    entry: z
      .array(
        z
          .object({
            id: z.string().nullish(),
            changes: z.array(z.object({ field: z.string().nullish(), value: valueSchema.nullish() }).loose()).nullish(),
          })
          .loose(),
      )
      .nullish(),
  })
  .loose();

export type WhatsAppWebhook = z.infer<typeof whatsappWebhookSchema>;

export type InboundWhatsAppMessage = {
  phoneNumberId: string;
  providerMessageId: string;
  from: string;
  customerName: string | null;
  body: string;
  // True when we could not read what the customer actually sent (a photo, a voice note, a
  // location). The message is stored for the thread, but no AI answer may be attempted.
  requiresHuman: boolean;
  // The hidden payload of a tapped button (a template quick reply or an interactive button/list
  // row), so a COD confirmation can tell which order a "Confirm" belongs to. Null for typed text.
  buttonPayload: string | null;
};

export type InboundWhatsAppStatus = {
  phoneNumberId: string;
  providerMessageId: string;
  status: "delivered" | "failed";
  // Meta's own word, kept for business-started messages, whose reports show "read" separately.
  detail: "sent" | "delivered" | "read" | "failed";
  error: string | null;
};

// What a human sees in the inbox for a message type v1 cannot read. Deliberately not phrased as
// customer text: it is our own note, and the pipeline is never run on it.
const PLACEHOLDERS: Record<string, string> = {
  image: "[The customer sent a photo. Open WhatsApp to see it.]",
  sticker: "[The customer sent a sticker.]",
  audio: "[The customer sent a voice note. Open WhatsApp to hear it.]",
  voice: "[The customer sent a voice note. Open WhatsApp to hear it.]",
  video: "[The customer sent a video. Open WhatsApp to see it.]",
  document: "[The customer sent a document. Open WhatsApp to read it.]",
  location: "[The customer shared a location.]",
  contacts: "[The customer shared a contact card.]",
  order: "[The customer sent an order from your catalogue.]",
  reaction: "[The customer reacted to a message.]",
  system: "[WhatsApp sent a system notification about this chat.]",
  unknown: "[The customer sent something this app cannot display yet.]",
};

function readableText(message: z.infer<typeof messageSchema>): string | null {
  const type = (message.type ?? "").toLowerCase();
  if (type === "text") return (message.text?.body ?? "").trim() || null;
  // Tapping a quick-reply button is a genuine textual choice, so it is treated as text.
  if (type === "button") return (message.button?.text ?? message.button?.payload ?? "").trim() || null;
  if (type === "interactive") {
    const title = message.interactive?.button_reply?.title ?? message.interactive?.list_reply?.title ?? "";
    return title.trim() || null;
  }
  return null;
}

function buttonPayload(message: z.infer<typeof messageSchema>): string | null {
  const raw = message.button?.payload ?? message.interactive?.button_reply?.id ?? message.interactive?.list_reply?.id ?? "";
  return raw.trim() || null;
}

export function parseWhatsAppWebhook(payload: WhatsAppWebhook): {
  messages: InboundWhatsAppMessage[];
  statuses: InboundWhatsAppStatus[];
} {
  const messages: InboundWhatsAppMessage[] = [];
  const statuses: InboundWhatsAppStatus[] = [];

  for (const entry of payload.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const value = change.value;
      if (!value) continue;
      const phoneNumberId = (value.metadata?.phone_number_id ?? "").trim();
      if (!phoneNumberId) continue;

      // wa_id -> profile name, so a stored conversation shows a person rather than a number.
      const names = new Map<string, string>();
      for (const contact of value.contacts ?? []) {
        const id = (contact.wa_id ?? "").trim();
        const name = (contact.profile?.name ?? "").trim();
        if (id && name) names.set(id, name);
      }

      for (const message of value.messages ?? []) {
        const providerMessageId = (message.id ?? "").trim();
        const from = (message.from ?? "").trim();
        if (!providerMessageId || !from) continue;

        const text = readableText(message);
        const type = (message.type ?? "unknown").toLowerCase();
        messages.push({
          phoneNumberId,
          providerMessageId,
          from,
          customerName: names.get(from) ?? null,
          body: text ?? PLACEHOLDERS[type] ?? PLACEHOLDERS.unknown!,
          requiresHuman: text === null,
          buttonPayload: buttonPayload(message),
        });
      }

      for (const status of value.statuses ?? []) {
        const providerMessageId = (status.id ?? "").trim();
        const raw = (status.status ?? "").toLowerCase();
        if (!providerMessageId) continue;

        // 'sent', 'delivered' and 'read' all mean it left our side successfully. Only 'failed'
        // means the customer did not get it.
        if (raw === "failed") {
          const first = status.errors?.[0];
          statuses.push({
            phoneNumberId,
            providerMessageId,
            status: "failed",
            detail: "failed",
            error: [first?.title, first?.message].filter(Boolean).join(": ") || "WhatsApp could not deliver this message",
          });
        } else if (raw === "sent" || raw === "delivered" || raw === "read") {
          statuses.push({ phoneNumberId, providerMessageId, status: "delivered", detail: raw, error: null });
        }
      }
    }
  }

  return { messages, statuses };
}
