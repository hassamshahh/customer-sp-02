import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";
import { dispatchPendingOutbound, liveSenders } from "../src/channels/dispatch.ts";
import { TransientSendError, type ChannelSender, type OutboundMessage } from "../src/channels/types.ts";
import { ensureConversation, insertInboundMessage } from "../src/db/repo.ts";
import { runSweep, SWEEP } from "../src/jobs/sweep.ts";
import { healthReport, PROCESSING, runHealthChecks } from "../src/alerts/health.ts";
import { jobRuns, recordJobRun } from "../src/db/job-runs.ts";
import { loadConditions } from "../src/alerts/owner.ts";
import { reset, testPool } from "./helpers.ts";

const db: pg.Pool = testPool();
afterAll(async () => {
  await db.end();
});
beforeEach(async () => {
  await reset(db);
});

async function conversation(channel: "whatsapp" | "email" = "whatsapp") {
  return ensureConversation(db, { channel, customerName: "C", customerHandle: channel === "email" ? "c@example.com" : "923001234567" });
}

async function outbound(conversationId: string, status: string, over: { channel?: string; ageMinutes?: number; claimedMinutesAgo?: number } = {}) {
  const { rows } = await db.query<{ id: string }>(
    "insert into messages (conversation_id, channel, direction, author, body, delivery_status, created_at, claimed_at)" +
      " values ($1, $2, 'outbound', 'ai', 'reply', $3, now() - ($4 || ' minutes')::interval," +
      " case when $5::int is null then null else now() - ($5 || ' minutes')::interval end) returning id",
    [conversationId, over.channel ?? "whatsapp", status, String(over.ageMinutes ?? 0), over.claimedMinutesAgo ?? null],
  );
  return rows[0]!.id;
}

async function inboundAged(conversationId: string, ageMinutes: number, channel: "whatsapp" | "email" = "whatsapp") {
  const { messageId } = await insertInboundMessage(db, { conversationId, channel, body: "Hello?", providerMessageId: `p-${Math.random()}` });
  await db.query("update messages set created_at = now() - ($2 || ' minutes')::interval where id = $1", [messageId, String(ageMinutes)]);
  return messageId;
}

const deliveryOf = async (id: string) =>
  (await db.query("select delivery_status, delivery_error, provider_message_id from messages where id = $1", [id])).rows[0];

function recordingSender(channel: string, sent: OutboundMessage[] = []): ChannelSender {
  return {
    channel,
    async send(m) {
      sent.push(m);
      return { providerMessageId: `prov-${m.messageId}` };
    },
  };
}

describe("dispatch", () => {
  it("claims before sending, so a message already being sent is not sent again", async () => {
    const c = await conversation();
    const id = await outbound(c, "sending", { claimedMinutesAgo: 0 });
    const sent: OutboundMessage[] = [];
    const out = await dispatchPendingOutbound(db, c, { whatsapp: recordingSender("whatsapp", sent) });
    expect(out).toEqual([]);
    expect(sent).toHaveLength(0);
    expect((await deliveryOf(id)).delivery_status).toBe("sending");
  });

  it("records the provider id on success, and the reason on a transient failure", async () => {
    const c = await conversation();
    const ok = await outbound(c, "pending");
    await dispatchPendingOutbound(db, c, { whatsapp: recordingSender("whatsapp") });
    expect(await deliveryOf(ok)).toMatchObject({ delivery_status: "delivered", provider_message_id: `prov-${ok}` });

    const flaky = await outbound(c, "pending");
    await dispatchPendingOutbound(db, c, {
      whatsapp: {
        channel: "whatsapp",
        async send() {
          throw new TransientSendError("Meta is down", "unavailable");
        },
      },
    });
    expect(await deliveryOf(flaky)).toMatchObject({ delivery_status: "pending", delivery_error: "Meta is down" });
  });

  it("threads an email reply under the customer's latest email", async () => {
    process.env.EMAIL_FROM_ADDRESS = "support@shop.example";
    process.env.EMAIL_INBOUND_DOMAIN = "inbound.shop.example";
    const c = await conversation("email");
    await insertInboundMessage(db, {
      conversationId: c,
      channel: "email",
      body: "Do you deliver?",
      providerMessageId: "mid-9",
      subject: "Delivery",
      rfcMessageId: "abc@mail.example.com",
    });
    await outbound(c, "pending", { channel: "email" });
    const sent: OutboundMessage[] = [];
    await dispatchPendingOutbound(db, c, { email: recordingSender("email", sent) });
    expect(sent[0]).toMatchObject({ subject: "Delivery", replyToRfcId: "abc@mail.example.com", customerHandle: "c@example.com" });
  });

  it("a missing email setting fails that reply cleanly (staff can be told) instead of crashing the job", async () => {
    const saved = { from: process.env.EMAIL_FROM_ADDRESS, domain: process.env.EMAIL_INBOUND_DOMAIN };
    delete process.env.EMAIL_FROM_ADDRESS;
    delete process.env.EMAIL_INBOUND_DOMAIN;
    try {
      const c = await conversation("email");
      await insertInboundMessage(db, { conversationId: c, channel: "email", body: "Hi", providerMessageId: "mid-10" });
      const id = await outbound(c, "pending", { channel: "email" });
      const sent: OutboundMessage[] = [];
      const outcomes = await dispatchPendingOutbound(db, c, { email: recordingSender("email", sent) });
      expect(outcomes).toMatchObject([{ messageId: id, result: "failed" }]);
      expect(sent).toHaveLength(0);
      expect((await deliveryOf(id)).delivery_status).toBe("failed");
    } finally {
      if (saved.from !== undefined) process.env.EMAIL_FROM_ADDRESS = saved.from;
      if (saved.domain !== undefined) process.env.EMAIL_INBOUND_DOMAIN = saved.domain;
    }
  });

  it("registers an email sender when email sending is configured", () => {
    process.env.RESEND_API_KEY = "re_test";
    process.env.EMAIL_FROM_ADDRESS = "support@shop.example";
    expect(liveSenders(db).email?.channel).toBe("email");
    delete process.env.RESEND_API_KEY;
  });
});

describe("sweep", () => {
  it("runs an undecided recent message, and hands an old one to a person", async () => {
    const c = await conversation();
    const recent = await inboundAged(c, 5);
    const c2 = await ensureConversation(db, { channel: "whatsapp", customerName: "D", customerHandle: "923007777777" });
    const old = await inboundAged(c2, SWEEP.aiReplyWithinMinutes + 10);
    const handled: string[] = [];
    const emails: { subject: string; body: string }[] = [];
    const alerts: string[][] = [];
    const r = await runSweep(db, {
      handle: async (id) => void handled.push(id),
      senders: {},
      notify: {
        sendEmail: async (m) => (emails.push(m), { ok: true }),
        sendTemplate: async (s) => void alerts.push(s.bodyParams),
      },
    });
    expect(handled).toEqual([recent]);
    expect(r).toMatchObject({ retried: 1, handedOff: 1 });
    const { rows } = await db.query("select decision, escalation_reason from decisions where message_id = $1", [old]);
    expect(rows[0]).toEqual({ decision: "escalate", escalation_reason: "missed_message" });
    // Staff are told the message was missed, not that something went wrong with it.
    expect(emails[0]?.body).toContain("not answered in time");
    expect(emails[0]?.body).not.toContain("Something went wrong");
    expect(alerts[0]?.join(" ")).toContain("not answered in time");
    // It still counts as a processing failure for the operator's alert.
    expect((await loadConditions(db)).pipelineFailures).toBe(1);
  });

  it("leaves alone a message too new to have finished, or one a staff member is handling", async () => {
    const c = await conversation();
    await inboundAged(c, 0);
    const c2 = await ensureConversation(db, { channel: "whatsapp", customerName: "D", customerHandle: "923007777777" });
    await inboundAged(c2, 10);
    await db.query(
      "insert into messages (conversation_id, channel, direction, author, body, delivery_status) values ($1,'whatsapp','outbound','human','on it','delivered')",
      [c2],
    );
    const handled: string[] = [];
    await runSweep(db, { handle: async (id) => void handled.push(id), senders: {}, notify: null });
    expect(handled).toEqual([]);
  });

  it("fails a send interrupted mid-way instead of resending it, and flags the conversation", async () => {
    const c = await conversation();
    const id = await outbound(c, "sending", { claimedMinutesAgo: SWEEP.failSendingAfterMinutes + 5 });
    const sent: OutboundMessage[] = [];
    const r = await runSweep(db, { handle: async () => {}, senders: { whatsapp: recordingSender("whatsapp", sent) }, notify: null });
    expect(r.failedInterrupted).toBe(1);
    expect(sent).toHaveLength(0);
    expect((await deliveryOf(id)).delivery_status).toBe("failed");
    expect((await db.query("select status from conversations where id = $1", [c])).rows[0].status).toBe("needs_human");
  });

  it("resends a pending reply, and gives up on one pending for hours", async () => {
    const c = await conversation();
    const retry = await outbound(c, "pending", { ageMinutes: 5 });
    const c2 = await ensureConversation(db, { channel: "whatsapp", customerName: "D", customerHandle: "923007777777" });
    const stale = await outbound(c2, "pending", { ageMinutes: SWEEP.failPendingAfterHours * 60 + 5 });
    const r = await runSweep(db, { handle: async () => {}, senders: { whatsapp: recordingSender("whatsapp") }, notify: null });
    expect(r).toMatchObject({ resent: 1, failedStale: 1 });
    expect((await deliveryOf(retry)).delivery_status).toBe("delivered");
    expect((await deliveryOf(stale)).delivery_status).toBe("failed");
  });
});

describe("sweep resilience", () => {
  it("keeps going when one message throws, and reports the problem instead of failing the run", async () => {
    const c = await conversation();
    const bad = await inboundAged(c, 6);
    const c2 = await ensureConversation(db, { channel: "whatsapp", customerName: "D", customerHandle: "923007777777" });
    const good = await inboundAged(c2, 5);
    const c3 = await ensureConversation(db, { channel: "whatsapp", customerName: "E", customerHandle: "923008888888" });
    const pending = await outbound(c3, "pending", { ageMinutes: 5 });
    const handled: string[] = [];
    const r = await runSweep(db, {
      handle: async (id) => {
        if (id === bad) throw new Error("ANTHROPIC_API_KEY is required but not set.");
        handled.push(id);
      },
      senders: { whatsapp: recordingSender("whatsapp") },
      notify: null,
    });
    expect(handled).toEqual([good]);
    expect(r).toMatchObject({ retried: 1, errors: 1, resent: 1 });
    expect(r.problem).toContain("ANTHROPIC_API_KEY");
    expect((await deliveryOf(pending)).delivery_status).toBe("delivered");

    // recordJobRun keeps the problem, so owner alerts report it, without the run itself failing.
    const recorded = await recordJobRun(db, "sweep", () => runSweep(db, { handle: async () => { throw new Error("still broken"); }, senders: {}, notify: null }));
    expect(recorded.errors).toBeGreaterThan(0);
    const [run] = (await jobRuns(db)).filter((j) => j.name === "sweep");
    expect(run?.last_error).toContain("still broken");
    expect(run?.last_ok_at).not.toBeNull();
  });

  it("alerts staff once about a reply WhatsApp later reported undelivered", async () => {
    const c = await conversation();
    await inboundAged(c, 20);
    const failed = await outbound(c, "failed", { ageMinutes: 10 });
    await db.query("update messages set delivery_error = 'WhatsApp reported it undelivered: Re-engagement message' where id = $1", [failed]);
    const emails: { body: string }[] = [];
    const templates: unknown[] = [];
    const notify = { sendEmail: async (m: { to: string[]; subject: string; body: string }) => (emails.push(m), { ok: true }), sendTemplate: async (s: unknown) => void templates.push(s) };
    const first = await runSweep(db, { handle: async () => {}, senders: {}, notify });
    expect(first.failureAlerts).toBe(1);
    expect(emails[0]!.body).toContain("Re-engagement message");
    const second = await runSweep(db, { handle: async () => {}, senders: {}, notify });
    expect(second.failureAlerts).toBe(0);
    expect(templates).toHaveLength(1);
  });

  it("alerts about a reply it gave up on or that was interrupted, once per conversation", async () => {
    const c = await conversation();
    // Older than the sweep's lookback, so the sweep leaves the customer message itself alone.
    await inboundAged(c, SWEEP.lookbackHours * 60 + 30);
    await outbound(c, "pending", { ageMinutes: SWEEP.failPendingAfterHours * 60 + 5 });
    await outbound(c, "sending", { claimedMinutesAgo: SWEEP.failSendingAfterMinutes + 5 });
    const templates: unknown[] = [];
    const r = await runSweep(db, { handle: async () => {}, senders: {}, notify: { sendTemplate: async (s) => void templates.push(s) } });
    expect(r).toMatchObject({ failedStale: 1, failedInterrupted: 1, failureAlerts: 1 });
    expect(templates).toHaveLength(1);
  });

  it("does not alert about a business-started template that failed (its own module reports it)", async () => {
    const c = await conversation();
    await outbound(c, "failed", { ageMinutes: 1 });
    const templates: unknown[] = [];
    const r = await runSweep(db, { handle: async () => {}, senders: {}, notify: { sendTemplate: async (s) => void templates.push(s) } });
    expect(r.failureAlerts).toBe(0);
    expect(templates).toHaveLength(0);
  });
});

describe("health", () => {
  it("is ok on a quiet system", async () => {
    const report = healthReport(await runHealthChecks(db));
    expect(report).toEqual({ status: 200, body: { ok: true, database: "ok", background: "ok", processing: "ok" } });
  });

  it("is 503 when a customer message has gone undecided too long (jobs stopped)", async () => {
    const c = await conversation();
    await inboundAged(c, 45);
    const report = healthReport(await runHealthChecks(db));
    expect(report.status).toBe(503);
    expect(report.body.background).toBe("stalled");
  });

  it("is 503 when the sweep has stopped running", async () => {
    await db.query("insert into job_runs (name, last_started_at) values ('sweep', now() - interval '2 hours')");
    expect(healthReport(await runHealthChecks(db)).body.background).toBe("stalled");
  });

  async function decisionWith(reason: string, ageMinutes = 5) {
    const c = await conversation();
    const m = await inboundAged(c, ageMinutes);
    await db.query(
      "insert into decisions (conversation_id, message_id, mode, decision, escalation_reason, created_at) values ($1, $2, 'autopilot', 'escalate', $3, now() - ($4 || ' minutes')::interval)",
      [c, m, reason, String(ageMinutes)],
    );
  }

  it("is 503 \"processing: failing\" when the sweep had to hand off a missed message, even with jobs running", async () => {
    await db.query("insert into job_runs (name, last_started_at) values ('sweep', now())");
    await decisionWith("missed_message");
    const report = healthReport(await runHealthChecks(db));
    expect(report.status).toBe(503);
    expect(report.body).toMatchObject({ background: "ok", processing: "failing" });
  });

  it("tolerates an occasional AI error but not repeated ones", async () => {
    for (let i = 0; i < PROCESSING.systemErrors - 1; i++) await decisionWith("system_error");
    expect(healthReport(await runHealthChecks(db)).body.processing).toBe("ok");
    await decisionWith("system_error");
    expect(healthReport(await runHealthChecks(db)).body.processing).toBe("failing");
  });

  it("forgets failures older than its window", async () => {
    await decisionWith("missed_message", PROCESSING.windowMinutes + 10);
    expect(healthReport(await runHealthChecks(db)).body.processing).toBe("ok");
  });

  it("flags a message undecided past its first run and the next sweep, before jobs count as stalled", async () => {
    const c = await conversation();
    await inboundAged(c, PROCESSING.undecidedAfterMinutes + 3);
    const report = healthReport(await runHealthChecks(db));
    expect(report.body).toMatchObject({ background: "ok", processing: "failing" });
  });

  it("reports an unreachable database without detail", () => {
    expect(healthReport({ database: false, background: null, processing: null })).toEqual({
      status: 503,
      body: { ok: false, database: "unreachable", background: "unknown", processing: "unknown" },
    });
  });
});

describe("job runs", () => {
  it("records success, a worked-around problem, and failure", async () => {
    await recordJobRun(db, "sync-orders", async () => ({ sent: 1, problem: null }));
    expect((await jobRuns(db))[0]).toMatchObject({ name: "sync-orders", last_error: null });

    await recordJobRun(db, "sync-orders", async () => ({ sent: 0, problem: "Shopify refused our access token." }));
    expect((await jobRuns(db))[0]!.last_error).toBe("Shopify refused our access token.");

    await expect(recordJobRun(db, "sweep", async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    const sweep = (await jobRuns(db)).find((j) => j.name === "sweep");
    expect(sweep).toMatchObject({ last_error: "boom", last_ok_at: null });
  });
});

describe("health: integrations", () => {
  it("reports a connection the deployment uses, and fails when it is refused", async () => {
    expect(healthReport(await runHealthChecks(db, async () => ({ slack: true, crm: null }))).body).toMatchObject({ ok: true, slack: "ok" });
    expect(healthReport(await runHealthChecks(db, async () => ({ slack: null }))).body).not.toHaveProperty("slack");
    const failing = healthReport(await runHealthChecks(db, async () => ({ slack: false })));
    expect(failing).toMatchObject({ status: 503, body: { ok: false, slack: "failing" } });
  });
});
