import { z } from "zod";

// WhatsApp "coexistence": when a business keeps using the WhatsApp Business app on the same number,
// Meta echoes messages the staff send from the app in a `smb_message_echoes` change. We use these
// to know a human has taken over a conversation, so the bot goes quiet on it (invariant 7).
// https://developers.facebook.com/docs/whatsapp/cloud-api/webhooks

const echoSchema = z
  .object({
    id: z.string().nullish(),
    to: z.string().nullish(),
    timestamp: z.string().nullish(),
    type: z.string().nullish(),
    text: z.object({ body: z.string().nullish() }).loose().nullish(),
  })
  .loose();

const payloadSchema = z
  .object({
    entry: z
      .array(
        z
          .object({
            changes: z
              .array(
                z
                  .object({
                    field: z.string().nullish(),
                    value: z
                      .object({
                        metadata: z.object({ phone_number_id: z.string().nullish() }).loose().nullish(),
                        message_echoes: z.array(echoSchema).nullish(),
                      })
                      .loose()
                      .nullish(),
                  })
                  .loose(),
              )
              .nullish(),
          })
          .loose(),
      )
      .nullish(),
  })
  .loose();

export type StaffEcho = {
  // The customer this staff message was sent to (their WhatsApp number): the conversation to pause.
  customer: string;
  providerMessageId: string;
  body: string | null;
};

export function parseStaffEchoes(payload: unknown): StaffEcho[] {
  const parsed = payloadSchema.safeParse(payload);
  if (!parsed.success) return [];
  const echoes: StaffEcho[] = [];
  for (const entry of parsed.data.entry ?? []) {
    for (const change of entry.changes ?? []) {
      if (change.field !== "smb_message_echoes") continue;
      for (const echo of change.value?.message_echoes ?? []) {
        const customer = (echo.to ?? "").trim();
        const id = (echo.id ?? "").trim();
        if (!customer || !id) continue;
        echoes.push({ customer, providerMessageId: id, body: (echo.text?.body ?? "").trim() || null });
      }
    }
  }
  return echoes;
}
