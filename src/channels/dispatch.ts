import type pg from "pg";
import { getConversation, markDelivered, markFailed, pendingOutbound, type Channel } from "../db/repo.ts";
import { emailSender, emailInbound } from "../config/channels.ts";
import { PermanentSendError, TransientSendError, type ChannelSender, type OutboundMessage } from "./types.ts";
import { WhatsAppSender } from "./whatsapp/outbound.ts";

// Hands pending outbound messages to their provider. Stored outbound (by the pipeline or a human)
// is picked up from the database here, so nothing sends inline and a provider outage never undoes
// an audit row. test_chat is stored already delivered, so it never reaches this.
//
// A PermanentSendError marks the message failed (retrying a refused send just delays the handoff);
// a TransientSendError leaves it pending for the next sweep. The senders are injectable for tests.

export type Senders = Partial<Record<Channel, ChannelSender>>;

export function liveSenders(db: pg.Pool): Senders {
  return {
    whatsapp: new WhatsAppSender(db),
    // email senders are added in the webhook wiring (they need no db handle); kept here for parity.
  };
}

export type DispatchOutcome = { messageId: string; result: "delivered" | "failed" | "deferred"; detail?: string };

export async function dispatchPendingOutbound(
  db: pg.Pool,
  conversationId: string,
  senders: Senders,
): Promise<DispatchOutcome[]> {
  const conversation = await getConversation(db, conversationId);
  if (!conversation) return [];
  const pending = await pendingOutbound(db, conversationId);
  const outcomes: DispatchOutcome[] = [];

  for (const row of pending) {
    const sender = senders[row.channel];
    if (!sender) {
      outcomes.push({ messageId: row.id, result: "deferred", detail: `no sender for ${row.channel}` });
      continue;
    }
    const message: OutboundMessage = {
      messageId: row.id,
      conversationId,
      channel: row.channel,
      body: row.body,
      customerHandle: conversation.customer_handle ?? "",
      customerName: "",
      subject: null,
      replyToRfcId: null,
      senderName: row.channel === "email" ? emailSender().name : null,
      connectionAddress: row.channel === "email" ? `${emailInbound().localPart}@${emailInbound().domain}` : null,
    };
    try {
      await sender.send(message);
      await markDelivered(db, row.id);
      outcomes.push({ messageId: row.id, result: "delivered" });
    } catch (error) {
      if (error instanceof PermanentSendError) {
        await markFailed(db, row.id);
        outcomes.push({ messageId: row.id, result: "failed", detail: `${error.code}: ${error.message}` });
      } else if (error instanceof TransientSendError) {
        // Leave pending; a sweep retries it later.
        outcomes.push({ messageId: row.id, result: "deferred", detail: error.message });
      } else {
        await markFailed(db, row.id);
        outcomes.push({ messageId: row.id, result: "failed", detail: (error as Error).message });
      }
    }
  }
  return outcomes;
}
