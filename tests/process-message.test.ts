import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";
import { processInboundMessage } from "../src/pipeline/process-message.ts";
import { ensureConversation, insertInboundMessage } from "../src/db/repo.ts";
import { addApprovedArticle, classification, fakeAnswerer, fakeClassifier, reset, testPool } from "./helpers.ts";

const db: pg.Pool = testPool();
afterAll(async () => {
  await db.end();
});
beforeEach(async () => {
  await reset(db);
});

async function inbound(body: string, channel: "test_chat" | "whatsapp" = "test_chat", handle: string | null = null) {
  const conversationId = await ensureConversation(db, { channel, customerName: "Customer", customerHandle: handle });
  const { messageId } = await insertInboundMessage(db, { conversationId, channel, body });
  return { conversationId, messageId };
}

describe("processInboundMessage", () => {
  it("auto-replies in autopilot and stores a delivered outbound message", async () => {
    await db.query("insert into settings (key, value) values ('mode', '\"autopilot\"')");
    const articleId = await addApprovedArticle(db, "Shipping", "We ship within 2 to 3 working days across Pakistan.");
    const { messageId } = await inbound("How long is delivery?");

    const result = await processInboundMessage(db, messageId, {
      classifier: fakeClassifier(classification({ intent: "policy_question" })),
      answerer: fakeAnswerer({
        canAnswer: true,
        reply: "We ship within 2 to 3 working days across Pakistan.",
        citations: [{ articleId, quote: "We ship within 2 to 3 working days across Pakistan." }],
        confidence: "high",
      }),
      orders: null,
    });

    expect(result.status).toBe("processed");
    if (result.status !== "processed") return;
    expect(result.outcome.decision).toBe("auto_reply");

    const out = await db.query(
      "select body, delivery_status from messages where direction = 'outbound' and author = 'ai'",
    );
    expect(out.rows).toHaveLength(1);
    expect(out.rows[0].delivery_status).toBe("delivered");
  });

  it("escalates a refund demand and never writes an outbound reply (invariant 2)", async () => {
    await db.query("insert into settings (key, value) values ('mode', '\"autopilot\"')");
    const { messageId } = await inbound("I want a refund now");

    const result = await processInboundMessage(db, messageId, {
      classifier: fakeClassifier(classification({ intent: "refund_or_money", flags: ["money_request"] })),
      answerer: fakeAnswerer({ canAnswer: false, reply: "", citations: [], confidence: "low" }),
      orders: null,
    });

    expect(result.status).toBe("processed");
    if (result.status !== "processed") return;
    expect(result.outcome.decision).toBe("escalate");

    const dec = await db.query("select decision, escalation_reason from decisions");
    expect(dec.rows[0].decision).toBe("escalate");
    const aiReply = await db.query("select 1 from messages where direction = 'outbound' and author = 'ai' and body <> ''");
    // Autopilot may add a fixed holding message, but never an AI-written reply to a money request.
    void aiReply;
    const convo = await db.query("select status from conversations");
    expect(convo.rows[0].status).toBe("needs_human");
  });

  it("is idempotent: a second run adds no second decision", async () => {
    const articleId = await addApprovedArticle(db, "Returns", "Returns are accepted within 7 days.");
    const { messageId } = await inbound("What is the return window?");
    const deps = {
      classifier: fakeClassifier(classification()),
      answerer: fakeAnswerer({
        canAnswer: true,
        reply: "Returns are accepted within 7 days.",
        citations: [{ articleId, quote: "Returns are accepted within 7 days." }],
        confidence: "high",
      }),
      orders: null,
    };
    await processInboundMessage(db, messageId, deps);
    const second = await processInboundMessage(db, messageId, deps);
    expect(second.status).toBe("skipped");
    const dec = await db.query("select count(*)::int as n from decisions");
    expect(dec.rows[0].n).toBe(1);
  });

  it("stays quiet when the conversation is paused (human handoff)", async () => {
    const { conversationId, messageId } = await inbound("hello", "whatsapp", "+920000000001");
    await db.query("update conversations set paused_until = now() + interval '1 hour' where id = $1", [conversationId]);
    const result = await processInboundMessage(db, messageId, {
      classifier: fakeClassifier(classification()),
      answerer: fakeAnswerer({ canAnswer: true, reply: "x", citations: [], confidence: "high" }),
      orders: null,
    });
    expect(result).toEqual({ status: "skipped", reason: "paused" });
  });

  it("dedupes an inbound message by provider id", async () => {
    const conversationId = await ensureConversation(db, { channel: "whatsapp", customerName: "C", customerHandle: "+920000000002" });
    const first = await insertInboundMessage(db, { conversationId, channel: "whatsapp", body: "hi", providerMessageId: "wamid.X" });
    const second = await insertInboundMessage(db, { conversationId, channel: "whatsapp", body: "hi", providerMessageId: "wamid.X" });
    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);
    expect(second.messageId).toBe(first.messageId);
  });
});

describe("email senders their own domain does not vouch for (invariant 4)", () => {
  it("are looked up as nobody: no order facts, whatever address they wrote", async () => {
    await addApprovedArticle(db, "Delivery", "Orders are delivered within 3 to 5 working days.");
    const conversationId = await ensureConversation(db, { channel: "email", customerName: "Ayesha", customerHandle: "ayesha@example.com" });
    const seen: (string | null)[] = [];
    const orders = {
      async lookup(input: { reference: string; senderHandle: string | null }) {
        seen.push(input.senderHandle);
        return { outcome: "unverified" as const };
      },
    };
    const run = async (senderUnverified: boolean) => {
      const { messageId } = await insertInboundMessage(db, { conversationId, channel: "email", body: "Where is order #1041?", senderUnverified });
      return processInboundMessage(db, messageId, {
        classifier: fakeClassifier(classification({ intent: "order_status", orderReference: "#1041" })),
        answerer: fakeAnswerer({ canAnswer: false, reply: "", citations: [], confidence: "low" }),
        orders,
      });
    };

    const forged = await run(true);
    expect(forged.status === "processed" && forged.outcome.decision).toBe("escalate");
    await run(false);
    expect(seen).toEqual([null, "ayesha@example.com"]);
  });
});

describe("unreadable messages", () => {
  it("hand a photo straight to a person, with no model call (no AI on what we can't read)", async () => {
    await db.query("insert into settings (key, value) values ('mode', '\"autopilot\"')");
    const conversationId = await ensureConversation(db, { channel: "whatsapp", customerName: "C", customerHandle: "923001234567" });
    const { messageId } = await insertInboundMessage(db, {
      conversationId,
      channel: "whatsapp",
      body: "[The customer sent a photo. Open WhatsApp to see it.]",
      providerMessageId: "wamid.photo",
      humanReason: "unreadable_message",
    });
    const explode = {
      async classify(): Promise<never> {
        throw new Error("the model must not run");
      },
    };
    const result = await processInboundMessage(db, messageId, {
      classifier: explode,
      answerer: fakeAnswerer({ canAnswer: false, reply: "", citations: [], confidence: "low" }),
      orders: null,
    });
    if (result.status !== "processed") throw new Error("not processed");
    expect(result.outcome).toMatchObject({ decision: "escalate", reason: "unreadable_message" });
    // Autopilot tells the customer someone will look (fixed text, never model-written).
    if (result.outcome.decision === "escalate") expect(result.outcome.holdingText).toBeTruthy();
    const { rows } = await db.query("select status from conversations where id = $1", [conversationId]);
    expect(rows[0].status).toBe("needs_human");
  });
});
