import type pg from "pg";
import { getConversation, type Channel } from "../db/repo.ts";
import { emailProvider, emailSender, emailInbound } from "../config/channels.ts";
import { env } from "../config/env.ts";
import { PermanentSendError, TransientSendError, type ChannelSender, type OutboundMessage } from "./types.ts";
import { WhatsAppSender } from "./whatsapp/outbound.ts";
import { PostmarkSender } from "./email/outbound.ts";
import { ResendSender } from "./email/resend.ts";

// Hands pending outbound messages to their provider. Stored outbound (by the pipeline or a human)
// is picked up from the database here, so nothing sends inline and a provider outage never undoes
// an audit row. test_chat is stored already delivered, so it never reaches this.
//
// Each message is claimed first (pending -> sending), so two workers never send the same reply. A
// PermanentSendError marks it failed (retrying a refused send just delays the handoff); a
// TransientSendError puts it back to pending for the sweep. A worker that dies mid-send leaves it
// 'sending', which the sweep fails rather than resends (the customer may already have it).

export type Senders = Partial<Record<Channel, ChannelSender>>;

export function liveSenders(db: pg.Pool): Senders {
  const senders: Senders = {};
  const e = env();
  if (e.WHATSAPP_PHONE_NUMBER_ID && e.WHATSAPP_ACCESS_TOKEN) senders.whatsapp = new WhatsAppSender(db);
  if (e.EMAIL_FROM_ADDRESS && (e.RESEND_API_KEY || e.POSTMARK_SERVER_TOKEN)) {
    senders.email = emailProvider() === "resend" ? new ResendSender() : new PostmarkSender();
  }
  return senders;
}

export type DispatchOutcome = { messageId: string; result: "delivered" | "failed" | "deferred"; detail?: string };

type PendingRow = { id: string; channel: Channel; body: string; buttons: { id: string; title: string }[] | null; author: string };

async function claim(db: pg.Pool, id: string): Promise<boolean> {
  const { rowCount } = await db.query(
    "update messages set delivery_status = 'sending', claimed_at = now() where id = $1 and delivery_status = 'pending'",
    [id],
  );
  return rowCount === 1;
}

async function settle(db: pg.Pool, id: string, status: "delivered" | "failed" | "pending", error: string | null, providerId?: string) {
  await db.query(
    "update messages set delivery_status = $2, delivery_error = $3, claimed_at = null," +
      " provider_message_id = coalesce($4, provider_message_id) where id = $1",
    [id, status, error ? error.slice(0, 1000) : null, providerId ?? null],
  );
  // A reply that will never arrive means the customer is waiting on a person.
  if (status === "failed") {
    await db.query(
      "update conversations set status = 'needs_human' where id = (select conversation_id from messages where id = $1)",
      [id],
    );
  }
}

// The latest customer email in the thread, which the reply answers (subject, In-Reply-To).
async function emailThread(db: pg.Pool, conversationId: string): Promise<{ subject: string | null; rfcMessageId: string | null }> {
  const { rows } = await db.query<{ subject: string | null; rfc_message_id: string | null }>(
    "select subject, rfc_message_id from messages where conversation_id = $1 and direction = 'inbound'" +
      " order by created_at desc limit 1",
    [conversationId],
  );
  return { subject: rows[0]?.subject ?? null, rfcMessageId: rows[0]?.rfc_message_id ?? null };
}

export async function dispatchPendingOutbound(
  db: pg.Pool,
  conversationId: string,
  senders: Senders,
): Promise<DispatchOutcome[]> {
  const conversation = await getConversation(db, conversationId);
  if (!conversation) return [];
  const { rows: pending } = await db.query<PendingRow>(
    "select id, channel, body, buttons, author from messages where conversation_id = $1 and direction = 'outbound'" +
      " and delivery_status = 'pending' order by created_at",
    [conversationId],
  );
  const outcomes: DispatchOutcome[] = [];

  for (const row of pending) {
    const sender = senders[row.channel];
    if (!sender) {
      outcomes.push({ messageId: row.id, result: "deferred", detail: `no sender for ${row.channel}` });
      continue;
    }
    // Another worker has it.
    if (!(await claim(db, row.id))) continue;

    try {
      // Built inside the try: a missing email setting fails this reply cleanly (staff are alerted)
      // instead of crashing the job and leaving the row claimed until the sweep.
      const thread = row.channel === "email" ? await emailThread(db, conversationId) : { subject: null, rfcMessageId: null };
      const message: OutboundMessage = {
        messageId: row.id,
        conversationId,
        channel: row.channel,
        body: row.body,
        customerHandle: conversation.customer_handle ?? "",
        customerName: "",
        subject: thread.subject,
        replyToRfcId: thread.rfcMessageId,
        senderName: row.channel === "email" ? emailSender().name : null,
        connectionAddress: row.channel === "email" ? `${emailInbound().localPart}@${emailInbound().domain}` : null,
        buttons: row.buttons,
        author: row.author === "human" ? "human" : "ai",
      };
      const sent = await sender.send(message);
      await settle(db, row.id, "delivered", null, sent.providerMessageId || undefined);
      outcomes.push({ messageId: row.id, result: "delivered" });
    } catch (error) {
      if (error instanceof TransientSendError) {
        // Back to pending; the sweep retries it.
        await settle(db, row.id, "pending", error.message);
        outcomes.push({ messageId: row.id, result: "deferred", detail: error.message });
      } else {
        const detail = error instanceof PermanentSendError ? `${error.code}: ${error.message}` : (error as Error).message;
        await settle(db, row.id, "failed", detail);
        outcomes.push({ messageId: row.id, result: "failed", detail });
      }
    }
  }
  return outcomes;
}
