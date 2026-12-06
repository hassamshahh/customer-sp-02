import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";
import { handleInboundMessage } from "../src/jobs/handle-message.ts";
import { ensureConversation, insertInboundMessage } from "../src/db/repo.ts";
import { setSetting } from "../src/db/settings.ts";
import { FakeCrm } from "../src/integrations/hubspot/fake.ts";
import { HubSpotCrm, noteBody } from "../src/integrations/hubspot/client.ts";
import { CRM_DEFAULTS, crmEnabled, crmEntry, crmTags, runCrmSync, type CrmConfig } from "../src/crm/sync.ts";
import { PermanentCrmError, TransientCrmError } from "../src/core/types.ts";
import { decideAlerts, loadConditions } from "../src/alerts/owner.ts";
import { integrationChecks } from "../src/alerts/integrations.ts";
import type { PipelineDeps } from "../src/core/pipeline.ts";
import { classification, fakeAnswerer, fakeClassifier, reset, testPool } from "./helpers.ts";

const db: pg.Pool = testPool();
afterAll(async () => {
  await db.end();
});

let sent: { to: string; body: string }[];
const senders = {
  whatsapp: {
    channel: "whatsapp" as const,
    async send(m: { customerHandle: string; body: string }) {
      sent.push({ to: m.customerHandle, body: m.body });
      return { providerMessageId: `wamid.${sent.length}.${Math.random()}` };
    },
  },
  email: {
    channel: "email" as const,
    async send(m: { customerHandle: string; body: string }) {
      sent.push({ to: m.customerHandle, body: m.body });
      return { providerMessageId: `em.${sent.length}.${Math.random()}` };
    },
  },
};

beforeEach(async () => {
  await reset(db);
  sent = [];
});

const refund: PipelineDeps = {
  classifier: fakeClassifier(
    classification({ intent: "refund_or_money", flags: ["money_request"], summaryForStaff: "Wants a refund for order 1001", customerWants: "Money back" }),
  ),
  answerer: fakeAnswerer({ canAnswer: true, reply: "We will refund your order today.", citations: [], confidence: "low" }),
  orders: null,
};

// One customer message through the real handler; returns the decision the CRM sync would get.
async function decided(channel: "whatsapp" | "email", handle: string, body = "I want a refund for order 1001", crmQueue?: string[]) {
  const conversationId = await ensureConversation(db, { channel, customerName: "Ayesha Khan", customerHandle: handle });
  const { messageId } = await insertInboundMessage(db, { conversationId, channel, body });
  const queued: string[] = crmQueue ?? [];
  const r = await handleInboundMessage(db, messageId, { pipeline: refund, senders, notify: null, inbox: null, enqueueCrm: async (id) => void queued.push(id) });
  return { decisionId: queued.at(-1)!, conversationId, result: r };
}

const config = (over: Partial<CrmConfig> = {}): CrmConfig => ({ ...CRM_DEFAULTS, ...over });

describe("CRM sync", () => {
  it("queues one sync per audited decision, after the reply path", async () => {
    const queue: string[] = [];
    const { decisionId, result } = await decided("whatsapp", "923001112222", "I want a refund", queue);
    expect(result.status).toBe("processed");
    expect(queue).toEqual([decisionId]);
    const { rows } = await db.query("select 1 from decisions where id = $1", [decisionId]);
    expect(rows).toHaveLength(1);
  });

  it("upserts by phone: an existing CRM contact is updated, not duplicated", async () => {
    const crm = new FakeCrm();
    await crm.upsertContact({ name: "Ayesha", phone: "+923001112222", email: null });
    const { decisionId, conversationId } = await decided("whatsapp", "923001112222");
    expect(await runCrmSync(db, decisionId, { crm, config: config() })).toEqual({ status: "synced" });
    expect(crm.contacts).toHaveLength(1);
    expect(crm.notes[0]!.contactId).toBe("crm-1");
    expect((await db.query("select crm_contact_id from conversations where id = $1", [conversationId])).rows[0].crm_contact_id).toBe("crm-1");
  });

  it("upserts by email for an email customer", async () => {
    const crm = new FakeCrm();
    await crm.upsertContact({ name: null, phone: null, email: "ayesha@gmail.com" });
    const { decisionId } = await decided("email", "Ayesha@Gmail.com");
    await runCrmSync(db, decisionId, { crm, config: config() });
    expect(crm.contacts).toHaveLength(1);
    expect(crm.contacts[0]!.name).toBe("Ayesha Khan");
  });

  it("never duplicates a contact or a note on retry, even after a transient failure midway", async () => {
    const crm = new FakeCrm();
    const { decisionId } = await decided("whatsapp", "923001112222");
    // The note is written, then tagging fails transiently: the task retries.
    const tagged = config({ tags: [{ tag: "escalated", decision: "escalate" }] });
    const realSetTags = crm.setTags.bind(crm);
    let fail = true;
    crm.setTags = async (id, tags) => {
      if (fail) {
        fail = false;
        throw new TransientCrmError("HubSpot is rate limiting us");
      }
      return realSetTags(id, tags);
    };
    await expect(runCrmSync(db, decisionId, { crm, config: tagged })).rejects.toThrow("rate limiting");
    expect(await runCrmSync(db, decisionId, { crm, config: tagged })).toEqual({ status: "synced" });
    expect(await runCrmSync(db, decisionId, { crm, config: tagged })).toEqual({ status: "already_synced" });
    expect(crm.contacts).toHaveLength(1);
    expect(crm.notes).toHaveLength(1);
    expect(crm.contacts[0]!.tags).toEqual(["escalated"]);
    // A later decision for the same customer reuses the stored contact id.
    const second = await decided("whatsapp", "923001112222", "Where is my refund?");
    await runCrmSync(db, second.decisionId, { crm, config: tagged });
    expect(crm.contacts).toHaveLength(1);
    expect(crm.notes).toHaveLength(2);
  });

  it("sends the minimum by default: no transcript, the reason label only, and the summary", async () => {
    const crm = new FakeCrm();
    const { decisionId } = await decided("whatsapp", "923001112222", "I want a refund, my card is 4111 1111");
    await runCrmSync(db, decisionId, { crm, config: config() });
    const entry = crm.notes[0]!.entry;
    expect(entry.transcript).toBeNull();
    expect(entry.decision).toBe("escalate");
    expect(entry.reason).toContain("Refund");
    expect(entry.summary).toBe("Wants a refund for order 1001");
    expect(JSON.stringify(entry)).not.toContain("4111");
    expect(JSON.stringify(entry)).not.toContain("money_request");
  });

  it("sends the transcript only when crm.sendTranscript is on", async () => {
    const crm = new FakeCrm();
    const { decisionId } = await decided("whatsapp", "923001112222", "I want a refund please");
    await runCrmSync(db, decisionId, { crm, config: config({ sendTranscript: true }) });
    expect(crm.notes[0]!.entry.transcript).toContain("Customer: I want a refund please");
  });

  it("never sends clinical content for the clinic industry, whatever the config says", () => {
    const row = {
      decision_id: "d", conversation_id: "c", message_id: "m", created_at: new Date(), intent: "symptoms", decision: "escalate" as const,
      escalation_reason: null, summary: { summary: "Has chest pain since yesterday" }, channel: "whatsapp", customer_name: "A", customer_handle: "9230",
      slack_channel_id: "CINBOX01", slack_thread_ts: "1700000000.000100", crm_contact_id: null,
    };
    const entry = crmEntry(row, { sendTranscript: true, industry: "clinic", transcript: "Customer: chest pain" });
    expect(entry).toMatchObject({ summary: null, intent: null, transcript: null, slackLink: "https://slack.com/archives/CINBOX01/p1700000000000100" });
  });

  it("maps tags from config rules (data, not code)", () => {
    const rules: CrmConfig["tags"] = [
      { tag: "escalated", decision: "escalate" },
      { tag: "order_issue", intent: "order_status" },
      { tag: "new_customer", newContact: true },
      { tag: "refund", reason: "money_request" },
    ];
    expect(crmTags(rules, { decision: "escalate", intent: "refund_or_money", escalation_reason: "money_request" }, true)).toEqual(["escalated", "new_customer", "refund"]);
    expect(crmTags(rules, { decision: "auto_reply", intent: "order_status", escalation_reason: null }, false)).toEqual(["order_issue"]);
  });

  it("CRM down: the reply is still sent, and a permanent failure raises an owner alert", async () => {
    // Queueing fails outright: the customer still gets the holding reply, nothing throws.
    const conversationId = await ensureConversation(db, { channel: "whatsapp", customerName: "Ayesha", customerHandle: "923001112222" });
    const { messageId } = await insertInboundMessage(db, { conversationId, channel: "whatsapp", body: "Do you deliver to Lahore?" });
    await setSetting(db, "mode", "autopilot");
    const r = await handleInboundMessage(db, messageId, {
      pipeline: refund,
      senders,
      notify: null,
      inbox: null,
      enqueueCrm: async () => {
        throw new Error("Trigger.dev is down");
      },
    });
    expect(r.status).toBe("processed");
    // The autopilot holding reply reached the customer.
    expect(sent.map((m) => m.to)).toEqual(["923001112222"]);

    const crm = new FakeCrm();
    crm.down = new PermanentCrmError("HubSpot refused POST /crm/v3/objects/contacts: HTTP 401 (HUBSPOT_ACCESS_TOKEN is wrong or revoked)");
    const { decisionId } = await decided("whatsapp", "923001112223");
    expect(await runCrmSync(db, decisionId, { crm, config: config() })).toMatchObject({ status: "failed", problem: expect.stringContaining("401") });
    // Permanent: not retried.
    expect((await db.query("select status from crm_syncs where decision_id = $1", [decisionId])).rows[0].status).toBe("failed");
    const alerts = decideAlerts(await loadConditions(db), "Zari");
    expect(alerts.find((a) => a.kind === "job_problem")?.subject).toContain("CRM sync needs attention");
  });

  it("module off = today's behaviour: nothing is queued or checked", async () => {
    expect(await crmEnabled(db, { modules: [] })).toBe(false);
    expect(await crmEnabled(db, { modules: ["crm_sync"] })).toBe(false); // built in, not switched on
    await setSetting(db, "modules", ["crm_sync"]);
    expect(await crmEnabled(db, { modules: ["crm_sync"] })).toBe(true);
    // The default client config does not build crm_sync in, so /health has no crm entry.
    expect((await integrationChecks(db, () => null, () => new FakeCrm())()).crm).toBeNull();
  });
});

describe("HubSpot client", () => {
  type Call = { method: string; path: string; body: unknown };
  const fake = (routes: (c: Call) => { status: number; body: unknown } | undefined) => {
    const calls: Call[] = [];
    const f = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const u = new URL(String(input));
      const call = { method: init.method ?? "GET", path: u.pathname + u.search, body: init.body ? JSON.parse(String(init.body)) : undefined };
      calls.push(call);
      const r = routes(call) ?? { status: 404, body: { message: "no route" } };
      return new Response(JSON.stringify(r.body), { status: r.status });
    }) as unknown as typeof fetch;
    return { f, calls };
  };

  it("searches by phone, then email, and creates only when neither matches", async () => {
    const { f, calls } = fake((c) => {
      if (c.path.endsWith("/search")) return { status: 200, body: { total: 0, results: [] } };
      if (c.method === "POST" && c.path === "/crm/v3/objects/contacts") return { status: 201, body: { id: "501" } };
      return undefined;
    });
    expect(await new HubSpotCrm("pat", "support_tags", f).upsertContact({ name: "Ayesha Khan", phone: "+923001112222", email: "a@x.pk" })).toEqual({ id: "501", created: true });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /crm/v3/objects/contacts/search", "POST /crm/v3/objects/contacts/search", "POST /crm/v3/objects/contacts"]);
    expect(calls[2]!.body).toEqual({ properties: { firstname: "Ayesha", lastname: "Khan", phone: "+923001112222", email: "a@x.pk" } });
  });

  it("updates the contact it finds, and merges tags", async () => {
    const { f, calls } = fake((c) => {
      if (c.path.endsWith("/search")) return { status: 200, body: { results: [{ id: "77" }] } };
      if (c.method === "PATCH") return { status: 200, body: { id: "77" } };
      if (c.method === "GET") return { status: 200, body: { id: "77", properties: { support_tags: "vip" } } };
      return undefined;
    });
    const crm = new HubSpotCrm("pat", "support_tags", f);
    expect(await crm.upsertContact({ name: null, phone: "+923001112222", email: null })).toEqual({ id: "77", created: false });
    await crm.setTags("77", ["escalated", "vip"]);
    expect(calls.at(-1)).toMatchObject({ method: "PATCH", body: { properties: { support_tags: "vip;escalated" } } });
  });

  it("treats 429 and 5xx as transient, and a bad token as permanent", async () => {
    const status = (n: number) => fake(() => ({ status: n, body: { message: "x" } })).f;
    await expect(new HubSpotCrm("pat", "t", status(429)).ping()).rejects.toBeInstanceOf(TransientCrmError);
    await expect(new HubSpotCrm("pat", "t", status(502)).ping()).rejects.toBeInstanceOf(TransientCrmError);
    await expect(new HubSpotCrm("pat", "t", status(401)).ping()).rejects.toThrow("HUBSPOT_ACCESS_TOKEN is wrong");
  });

  it("writes the note as escaped text", () => {
    const body = noteBody({ at: "2026-12-06T00:00:00Z", channel: "whatsapp", intent: "refund_or_money", decision: "escalate", reason: "Refund <request>", summary: null, slackLink: null, transcript: null });
    expect(body).toContain("Handed to a person: Refund &lt;request&gt;");
  });
});
