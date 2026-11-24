import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";
import { dispatchPendingOutbound } from "../src/channels/dispatch.ts";
import { PermanentSendError, TransientSendError, type ChannelSender } from "../src/channels/types.ts";
import { ensureConversation } from "../src/db/repo.ts";
import { reset, testPool } from "./helpers.ts";

const db: pg.Pool = testPool();
afterAll(async () => {
  await db.end();
});
beforeEach(async () => {
  await reset(db);
});

// Seed a conversation with one pending outbound WhatsApp message and return its id.
async function pendingWhatsApp(): Promise<{ conversationId: string; messageId: string }> {
  const conversationId = await ensureConversation(db, {
    channel: "whatsapp",
    customerName: "C",
    customerHandle: "+920000000005",
  });
  const { rows } = await db.query<{ id: string }>(
    "insert into messages (conversation_id, channel, direction, author, body, delivery_status) values ($1,'whatsapp','outbound','ai','hi',$2) returning id",
    [conversationId, "pending"],
  );
  return { conversationId, messageId: rows[0]!.id };
}

const sender = (behaviour: () => Promise<void>): ChannelSender => ({
  channel: "whatsapp",
  async send() {
    await behaviour();
    return { providerMessageId: "wamid.sent" };
  },
});

describe("dispatchPendingOutbound", () => {
  it("marks a message delivered when the sender succeeds", async () => {
    const { conversationId, messageId } = await pendingWhatsApp();
    const out = await dispatchPendingOutbound(db, conversationId, { whatsapp: sender(async () => {}) });
    expect(out).toEqual([{ messageId, result: "delivered" }]);
    const { rows } = await db.query("select delivery_status from messages where id = $1", [messageId]);
    expect(rows[0].delivery_status).toBe("delivered");
  });

  it("marks failed on a permanent error (no retry)", async () => {
    const { conversationId, messageId } = await pendingWhatsApp();
    const out = await dispatchPendingOutbound(db, conversationId, {
      whatsapp: sender(async () => {
        throw new PermanentSendError("outside window", "outside_service_window");
      }),
    });
    expect(out[0]!.result).toBe("failed");
    const { rows } = await db.query("select delivery_status from messages where id = $1", [messageId]);
    expect(rows[0].delivery_status).toBe("failed");
  });

  it("leaves a message pending on a transient error so a sweep can retry", async () => {
    const { conversationId, messageId } = await pendingWhatsApp();
    const out = await dispatchPendingOutbound(db, conversationId, {
      whatsapp: sender(async () => {
        throw new TransientSendError("rate limited", "unavailable");
      }),
    });
    expect(out[0]!.result).toBe("deferred");
    const { rows } = await db.query("select delivery_status from messages where id = $1", [messageId]);
    expect(rows[0].delivery_status).toBe("pending");
  });
});
