import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";
import { handleInboundMessage } from "../src/jobs/handle-message.ts";
import { ensureConversation, insertInboundMessage } from "../src/db/repo.ts";
import { addApprovedArticle, classification, fakeAnswerer, fakeClassifier, reset, testPool } from "./helpers.ts";

const db: pg.Pool = testPool();
afterAll(async () => {
  await db.end();
});
beforeEach(async () => {
  await reset(db);
});

async function inbound(body: string) {
  const conversationId = await ensureConversation(db, { channel: "whatsapp", customerName: "C", customerHandle: "+920000009999" });
  // Opens the WhatsApp service window so an auto-reply can be sent.
  const { messageId } = await insertInboundMessage(db, { conversationId, channel: "whatsapp", body });
  return { conversationId, messageId };
}

describe("handleInboundMessage", () => {
  it("dispatches an auto-reply and does not alert staff", async () => {
    await db.query("insert into settings (key, value) values ('mode', '\"autopilot\"')");
    const articleId = await addApprovedArticle(db, "Delivery", "We deliver in 2 to 3 working days.");
    const { messageId } = await inbound("How long is delivery?");

    const sent: string[] = [];
    const result = await handleInboundMessage(db, messageId, {
      pipeline: {
        classifier: fakeClassifier(classification()),
        answerer: fakeAnswerer({ canAnswer: true, reply: "We deliver in 2 to 3 working days.", citations: [{ articleId, quote: "We deliver in 2 to 3 working days." }], confidence: "high" }),
        orders: null,
      },
      senders: { whatsapp: { channel: "whatsapp", async send() { sent.push("x"); return { providerMessageId: "wamid.sent" }; } } },
      notify: null,
    });

    expect(result.status).toBe("processed");
    if (result.status !== "processed") return;
    expect(result.outcome.decision).toBe("auto_reply");
    expect(result.dispatched).toBe(1);
    expect(result.alerted).toBe(false);
    expect(sent).toHaveLength(1);
  });

  it("alerts staff on an escalation via the injected senders", async () => {
    const { messageId } = await inbound("I demand a refund");
    const emails: unknown[] = [];
    const templates: unknown[] = [];
    const result = await handleInboundMessage(db, messageId, {
      pipeline: {
        classifier: fakeClassifier(classification({ intent: "refund_or_money", flags: ["money_request"] })),
        answerer: fakeAnswerer({ canAnswer: false, reply: "", citations: [], confidence: "low" }),
        orders: null,
      },
      senders: {},
      notify: {
        sendEmail: async (m) => (emails.push(m), { ok: true }),
        sendTemplate: async (s) => void templates.push(s),
      },
    });

    expect(result.status).toBe("processed");
    if (result.status !== "processed") return;
    expect(result.outcome.decision).toBe("escalate");
    expect(result.alerted).toBe(true);
    // The example client config has one staff contact with both an email and a WhatsApp number.
    expect(emails).toHaveLength(1);
    expect(templates).toHaveLength(1);
  });
});
