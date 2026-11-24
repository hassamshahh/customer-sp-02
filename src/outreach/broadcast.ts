import type pg from "pg";
import { optedInContacts } from "../db/contacts.ts";
import { sendWhatsAppTemplate } from "../channels/whatsapp/template-send.ts";
import { isSystemTemplate } from "../config/notifications.ts";

// Send an approved WhatsApp marketing template to every opted-in contact, in batches. The audience
// is read at send time (invariant: a STOP just before the send is honoured). System templates
// (team alert, COD) can never be broadcast. Each recipient is independent: one failure does not
// stop the rest.

const BATCH = 50;

export type BroadcastSender = (send: { to: string; name: string; language: string; bodyParams: string[] }) => Promise<unknown>;

export type BroadcastResult = { audience: number; sent: number; failed: number; errors: string[] };

export async function sendBroadcast(
  db: pg.Pool,
  input: { templateName: string; language: string; bodyParams?: string[] },
  send: BroadcastSender = (s) => sendWhatsAppTemplate(s),
): Promise<BroadcastResult> {
  if (isSystemTemplate(input.templateName)) {
    throw new Error("That template is used by the system and cannot be broadcast.");
  }
  const contacts = await optedInContacts(db);
  const result: BroadcastResult = { audience: contacts.length, sent: 0, failed: 0, errors: [] };

  for (let i = 0; i < contacts.length; i += BATCH) {
    const batch = contacts.slice(i, i + BATCH);
    await Promise.all(
      batch.map(async (contact) => {
        try {
          await send({ to: contact.phone, name: input.templateName, language: input.language, bodyParams: input.bodyParams ?? [] });
          result.sent += 1;
        } catch (error) {
          result.failed += 1;
          if (result.errors.length < 10) result.errors.push(`${contact.phone}: ${(error as Error).message}`);
        }
      }),
    );
  }
  return result;
}
