import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";
import { handleInboundMessage } from "../src/jobs/handle-message.ts";
import { ensureConversation, insertInboundMessage } from "../src/db/repo.ts";
import { addApprovedArticle, classification, fakeAnswerer, fakeClassifier, reset, testPool } from "./helpers.ts";
import { PermanentSendError } from "../src/channels/types.ts";
import type { PipelineDeps } from "../src/core/pipeline.ts";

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

  it("posts a handoff to the team's Slack channel with the reason, and counts it as reaching staff", async () => {
    const { messageId } = await inbound("I demand a refund, my card number is 4111");
    const posts: string[] = [];
    const result = await handleInboundMessage(db, messageId, {
      pipeline: {
        classifier: fakeClassifier(classification({ intent: "refund_or_money", flags: ["money_request"] })),
        answerer: fakeAnswerer({ canAnswer: false, reply: "", citations: [], confidence: "low" }),
        orders: null,
      },
      senders: {},
      notify: {
        sendEmail: async () => ({ ok: false }),
        sendTemplate: async () => {
          throw new Error("template not approved");
        },
        postSlack: async (t) => (posts.push(t), { ok: true }),
      },
    });
    expect(result.alerted).toBe(true);
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain("needs a person");
    // Never the customer's own words (invariant 7).
    expect(posts[0]).not.toContain("4111");
    const { rows } = await db.query("select staff_alert from decisions");
    expect(rows[0].staff_alert).toMatchObject({ emails: 0, whatsapps: 0, slack: 1 });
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

  it("turns a missing API key into a handoff a person hears about, instead of crashing", async () => {
    await db.query("insert into settings (key, value) values ('mode', '\"autopilot\"')");
    await addApprovedArticle(db, "Delivery", "We deliver in 2 to 3 working days.");
    const { messageId } = await inbound("Do you deliver to Lahore?");
    const saved = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    const templates: unknown[] = [];
    try {
      // No pipeline injected: the job builds the real model clients, which cannot start.
      const result = await handleInboundMessage(db, messageId, {
        senders: { whatsapp: { channel: "whatsapp", async send() { return { providerMessageId: "wamid.hold" }; } } },
        notify: { sendTemplate: async (s) => void templates.push(s) },
      });
      expect(result.status).toBe("processed");
      if (result.status !== "processed" || result.outcome.decision !== "escalate") throw new Error("expected an escalation");
      expect(result.outcome.reason).toBe("system_error");
      expect(result.outcome.error).toContain("ANTHROPIC_API_KEY");
      // The customer is told someone will reply, and staff are told.
      expect(result.dispatched).toBe(1);
      expect(result.alerted).toBe(true);
      expect(templates).toHaveLength(1);
    } finally {
      if (saved === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = saved;
    }
  });

  it("audits what the staff alert achieved, and reports an alert that reached nobody", async () => {
    const { messageId } = await inbound("I demand a refund");
    const result = await handleInboundMessage(db, messageId, {
      pipeline: {
        classifier: fakeClassifier(classification({ intent: "refund_or_money", flags: ["money_request"] })),
        answerer: fakeAnswerer({ canAnswer: false, reply: "", citations: [], confidence: "low" }),
        orders: null,
      },
      senders: {},
      notify: {
        sendEmail: async () => ({ ok: false }),
        sendTemplate: async () => {
          throw new Error("template not approved");
        },
      },
    });
    expect(result.status).toBe("processed");
    if (result.status !== "processed") return;
    expect(result.alerted).toBe(false);
    const { rows } = await db.query("select staff_alert from decisions where message_id = $1", [messageId]);
    expect(rows[0].staff_alert).toMatchObject({ emails: 0, whatsapps: 0, errors: ["email not sent", expect.stringContaining("template not approved")] });
    expect(typeof rows[0].staff_alert.at).toBe("string");
  });

  it("records a successful staff alert too", async () => {
    const { messageId } = await inbound("I demand a refund");
    await handleInboundMessage(db, messageId, {
      pipeline: {
        classifier: fakeClassifier(classification({ intent: "refund_or_money", flags: ["money_request"] })),
        answerer: fakeAnswerer({ canAnswer: false, reply: "", citations: [], confidence: "low" }),
        orders: null,
      },
      senders: {},
      notify: { sendEmail: async () => ({ ok: true }), sendTemplate: async () => {} },
    });
    const { rows } = await db.query("select staff_alert from decisions where message_id = $1", [messageId]);
    expect(rows[0].staff_alert).toMatchObject({ emails: 1, whatsapps: 1, errors: [] });
  });

  it("alerts staff once when an auto-reply is refused, because the customer is now waiting on a person", async () => {
    await db.query("insert into settings (key, value) values ('mode', '\"autopilot\"')");
    const articleId = await addApprovedArticle(db, "Delivery", "We deliver in 2 to 3 working days.");
    const { conversationId, messageId } = await inbound("How long is delivery?");
    const templates: { bodyParams: string[] }[] = [];
    const emails: { body: string }[] = [];
    const result = await handleInboundMessage(db, messageId, {
      pipeline: {
        classifier: fakeClassifier(classification()),
        answerer: fakeAnswerer({ canAnswer: true, reply: "We deliver in 2 to 3 working days.", citations: [{ articleId, quote: "We deliver in 2 to 3 working days." }], confidence: "high" }),
        orders: null,
      },
      senders: { whatsapp: { channel: "whatsapp", async send() { throw new PermanentSendError("Authentication Error (HTTP 401, code 190)", "credentials"); } } },
      notify: { sendEmail: async (m) => (emails.push(m), { ok: true }), sendTemplate: async (s) => void templates.push(s) },
    });
    expect(result.status).toBe("processed");
    if (result.status !== "processed") return;
    expect(result.outcome.decision).toBe("auto_reply");
    // No handoff alert for the auto-reply itself, but one for the reply that never arrived.
    expect(result.alerted).toBe(false);
    expect(templates).toHaveLength(1);
    expect(templates[0]!.bodyParams[1]).toContain("could not be delivered");
    expect(emails[0]!.body).toContain("Authentication Error");
    expect(emails[0]!.body).not.toContain("How long is delivery?");
    const { rows } = await db.query(
      "select m.delivery_status, m.failure_alert, c.status from messages m join conversations c on c.id = m.conversation_id where m.conversation_id = $1 and m.direction = 'outbound'",
      [conversationId],
    );
    expect(rows[0]).toMatchObject({ delivery_status: "failed", status: "needs_human", failure_alert: { emails: 1, whatsapps: 1, errors: [] } });

    // The sweep does not alert the same failure again.
    const { runSweep } = await import("../src/jobs/sweep.ts");
    const r = await runSweep(db, { handle: async () => {}, senders: {}, notify: { sendEmail: async (m) => (emails.push(m), { ok: true }), sendTemplate: async (s) => void templates.push(s) } });
    expect(r.failureAlerts).toBe(0);
    expect(templates).toHaveLength(1);
  });
});

describe("flood guard", () => {
  // Messages one second apart, as an auto-responder sends them.
  async function burst(count: number) {
    const ids: string[] = [];
    for (let i = 0; i < count; i++) ids.push((await inbound(`auto message ${i}`)).messageId);
    for (const [i, id] of ids.entries()) {
      await db.query("update messages set created_at = now() - make_interval(secs => $2::int) where id = $1", [id, count - i]);
    }
    return ids;
  }
  const noModel = {
    classifier: { async classify() { throw new Error("no model may run on a flood"); } },
    answerer: { async answer() { throw new Error("no model may run on a flood"); } },
    orders: null,
  } as unknown as PipelineDeps;

  it("hands a burst to a person with no model, no reply, and one staff alert", async () => {
    await db.query("insert into settings (key, value) values ('mode', '\"autopilot\"')");
    const ids = await burst(12);
    const templates: unknown[] = [];
    const notify = { sendEmail: async () => ({ ok: true }), sendTemplate: async (s: unknown) => void templates.push(s) };
    const sent: string[] = [];
    const senders = { whatsapp: { channel: "whatsapp" as const, async send() { sent.push("x"); return { providerMessageId: "wamid.x" }; } } };

    const first = await handleInboundMessage(db, ids[10]!, { pipeline: noModel, senders, notify });
    const second = await handleInboundMessage(db, ids[11]!, { pipeline: noModel, senders, notify });

    for (const r of [first, second]) {
      expect(r.status).toBe("processed");
      if (r.status !== "processed" || r.outcome.decision !== "escalate") throw new Error("expected an escalation");
      expect(r.outcome.reason).toBe("message_flood");
      expect(r.outcome.holdingText).toBeNull();
    }
    expect(first.alerted).toBe(true);
    expect(second.alerted).toBe(false);
    expect(templates).toHaveLength(1);
    expect(sent).toHaveLength(0);
    const { rows } = await db.query("select escalation_reason, escalation_detail from decisions order by created_at");
    expect(rows).toEqual([
      { escalation_reason: "message_flood", escalation_detail: "more than 10 messages in 60 seconds" },
      { escalation_reason: "message_flood", escalation_detail: "more than 10 messages in 60 seconds" },
    ]);
  });

  it("lets ten quick messages through to the normal pipeline", async () => {
    const ids = await burst(10);
    const result = await handleInboundMessage(db, ids[9]!, {
      pipeline: { classifier: fakeClassifier(classification({ intent: "refund_or_money", flags: ["money_request"] })), answerer: fakeAnswerer({ canAnswer: false, reply: "", citations: [], confidence: "low" }), orders: null },
      senders: {},
      notify: null,
    });
    if (result.status !== "processed" || result.outcome.decision !== "escalate") throw new Error("expected an escalation");
    expect(result.outcome.reason).not.toBe("message_flood");
  });
});
