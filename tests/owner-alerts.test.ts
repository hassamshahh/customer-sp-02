import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";
import { ALERT_THRESHOLDS, decideAlerts, loadConditions, operatorEmails, runOwnerAlerts, type Conditions } from "../src/alerts/owner.ts";
import { templateReady } from "../src/channels/whatsapp/template-status.ts";
import { reset, testPool } from "./helpers.ts";

const db: pg.Pool = testPool();
afterAll(async () => {
  await db.end();
});
beforeEach(async () => {
  await reset(db);
});
afterEach(() => {
  delete process.env.OPERATOR_ALERT_EMAIL;
  delete process.env.OPERATOR_ALERT_WHATSAPP;
  delete process.env.RESEND_API_KEY;
  delete process.env.EMAIL_FROM_ADDRESS;
});

const quiet: Conditions = { pipelineFailures: 0, deliveryFailures: 0, staffAlertFailures: 0, jobProblems: [], tokensToday: 0, tokensDailyAverage: 0 };
const NOW = new Date("2026-11-10T12:00:00Z");

describe("decideAlerts", () => {
  it("says nothing on a quiet day", () => {
    expect(decideAlerts(quiet, "Shop", NOW)).toEqual([]);
  });

  it("alerts at the thresholds, once a day per condition", () => {
    const alerts = decideAlerts(
      { ...quiet, pipelineFailures: ALERT_THRESHOLDS.pipelineFailures, deliveryFailures: ALERT_THRESHOLDS.deliveryFailures },
      "Shop",
      NOW,
    );
    expect(alerts.map((a) => [a.kind, a.dedupeKey])).toEqual([
      ["pipeline_failures", "2026-11-10"],
      ["delivery_failures", "2026-11-10"],
    ]);
    expect(decideAlerts({ ...quiet, pipelineFailures: ALERT_THRESHOLDS.pipelineFailures - 1 }, "Shop", NOW)).toEqual([]);
  });

  it("names the job that needs attention", () => {
    const [a] = decideAlerts({ ...quiet, jobProblems: [{ job: "sync-orders", error: "Shopify refused our access token." }] }, "Shop", NOW);
    expect(a).toMatchObject({ kind: "job_problem", dedupeKey: "2026-11-10:sync-orders" });
    expect(a!.subject).toContain("COD order confirmation");
    expect(a!.detail).toContain("Shopify refused");
  });

  it("alerts from the first staff alert that reached nobody", () => {
    const [a] = decideAlerts({ ...quiet, staffAlertFailures: 1 }, "Shop", NOW);
    expect(a).toMatchObject({ kind: "staff_alert_failures", dedupeKey: "2026-11-10" });
    expect(a!.detail).toContain("may be waiting");
  });

  it("gives every alert a short headline for the WhatsApp template", () => {
    const all = decideAlerts(
      { pipelineFailures: 9, deliveryFailures: 9, staffAlertFailures: 9, jobProblems: [{ job: "sweep", error: "x" }], tokensToday: 900_000, tokensDailyAverage: 10_000 },
      "Shop",
      NOW,
    );
    expect(all).toHaveLength(5);
    for (const a of all) expect(a.headline.length).toBeGreaterThan(0);
  });

  it("flags a spend spike only from a meaningful base", () => {
    expect(decideAlerts({ ...quiet, tokensToday: 300_000, tokensDailyAverage: 50_000 }, "Shop", NOW)[0]?.kind).toBe("spend_spike");
    expect(decideAlerts({ ...quiet, tokensToday: 30_000, tokensDailyAverage: 1_000 }, "Shop", NOW)).toEqual([]);
  });
});

describe("runOwnerAlerts", () => {
  async function failSync() {
    await db.query("insert into job_runs (name, last_error) values ('sync-orders', 'Shopify refused our access token.')");
  }

  it("emails the operator once per condition per day", async () => {
    process.env.OPERATOR_ALERT_EMAIL = "ops@example.com, not-an-address";
    process.env.RESEND_API_KEY = "re_test";
    process.env.EMAIL_FROM_ADDRESS = "support@shop.example";
    await failSync();
    const sent: { to: string[]; subject: string }[] = [];
    const send = async (m: { to: string[]; subject: string; body: string }) => (sent.push(m), { ok: true as const });
    expect(await runOwnerAlerts(db, send, NOW)).toEqual({ raised: 1, sent: 1 });
    expect(sent[0]!.to).toEqual(["ops@example.com"]);
    expect(await runOwnerAlerts(db, send, NOW)).toEqual({ raised: 0, sent: 0 });
    expect(sent).toHaveLength(1);
  });

  it("records why an alert reached nobody", async () => {
    await failSync();
    const r = await runOwnerAlerts(db, async () => ({ ok: true }), NOW, async () => undefined, []);
    expect(r).toEqual({ raised: 1, sent: 0 });
    const { rows } = await db.query("select sent_at, error from owner_alerts");
    expect(rows[0]?.sent_at).toBeNull();
    expect(rows[0]?.error).toContain("nobody to alert");
  });

  it("goes to the client's staff when no operator is set", async () => {
    await failSync();
    const templates: { to: string; name: string }[] = [];
    const staff = [{ email: "owner@shop.example", whatsapp: "+92 300 7654321" }];
    const r = await runOwnerAlerts(db, async () => ({ ok: true }), NOW, async (s) => void templates.push(s), staff);
    expect(r).toEqual({ raised: 1, sent: 1 });
    // Email is not set up in this test, so only the staff WhatsApp number is used.
    expect(templates.map((t) => [t.to, t.name])).toEqual([["923007654321", "maton_owner_alert"]]);
  });

  it("posts every owner alert to the team's Slack channel too", async () => {
    await failSync();
    const posts: string[] = [];
    const postSlack = async (t: string) => (posts.push(t), { ok: true as const });
    const r = await runOwnerAlerts(db, async () => ({ ok: true }), NOW, async () => undefined, [], postSlack);
    expect(r).toEqual({ raised: 1, sent: 1 });
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain("Shopify refused our access token.");
  });

  it("keeps Slack's refusal when nothing else reached anyone", async () => {
    await failSync();
    await runOwnerAlerts(db, async () => ({ ok: true }), NOW, async () => undefined, [], async () => ({ ok: false, error: "Slack answered HTTP 404: no_service" }));
    const { rows } = await db.query("select sent_at, error from owner_alerts");
    expect(rows[0]).toEqual({ sent_at: null, error: "slack: Slack answered HTTP 404: no_service" });
  });

  it("does not send to staff when an operator channel works", async () => {
    process.env.OPERATOR_ALERT_WHATSAPP = "923001234567";
    await failSync();
    const templates: { to: string }[] = [];
    await runOwnerAlerts(db, async () => ({ ok: true }), NOW, async (s) => void templates.push(s), [{ whatsapp: "923007654321" }]);
    expect(templates.map((t) => t.to)).toEqual(["923001234567"]);
  });

  it("sends by WhatsApp when email sending is not set up, and keeps the email's reason", async () => {
    process.env.OPERATOR_ALERT_EMAIL = "ops@example.com";
    process.env.OPERATOR_ALERT_WHATSAPP = "+92 300 1234567, junk";
    await failSync();
    const templates: { to: string; name: string; bodyParams: string[] }[] = [];
    const r = await runOwnerAlerts(db, async () => ({ ok: true }), NOW, async (s) => void templates.push(s));
    expect(r).toEqual({ raised: 1, sent: 1 });
    expect(templates).toEqual([
      { to: "923001234567", name: "maton_owner_alert", language: "en", bodyParams: ["Example Shop", "COD order confirmation reported a problem"] },
    ]);
    const { rows } = await db.query("select sent_at is not null as sent, error from owner_alerts");
    expect(rows[0]).toEqual({ sent: true, error: "email sending is not configured" });
  });

  it("is not sent when the only channel fails, and says why", async () => {
    process.env.OPERATOR_ALERT_WHATSAPP = "923001234567";
    await failSync();
    const r = await runOwnerAlerts(db, async () => ({ ok: true }), NOW, async () => {
      throw new Error("template not approved");
    });
    expect(r).toEqual({ raised: 1, sent: 0 });
    const { rows } = await db.query("select sent_at, error from owner_alerts");
    expect(rows[0]).toEqual({ sent_at: null, error: "whatsapp 923001234567: template not approved" });
  });

  it("counts handoffs whose staff alert reached nobody", async () => {
    const { rows: c } = await db.query<{ id: string }>(
      "insert into conversations (channel, customer_name, customer_handle) values ('whatsapp', 'C', '923001112222') returning id",
    );
    const conversationId = c[0]!.id;
    const decision = async (alert: object | null) => {
      const { rows: m } = await db.query<{ id: string }>(
        "insert into messages (conversation_id, channel, direction, author, body) values ($1, 'whatsapp', 'inbound', 'customer', 'x') returning id",
        [conversationId],
      );
      await db.query(
        "insert into decisions (conversation_id, message_id, mode, decision, escalation_reason, staff_alert) values ($1, $2, 'autopilot', 'escalate', 'money_request', $3)",
        [conversationId, m[0]!.id, alert === null ? null : JSON.stringify(alert)],
      );
    };
    await decision({ emails: 0, whatsapps: 0, errors: ["whatsapp: refused"] });
    await decision({ emails: 0, whatsapps: 1, errors: [] });
    // Reaching the team's Slack channel counts as reaching staff.
    await decision({ emails: 0, whatsapps: 0, slack: 1, errors: ["whatsapp: refused"] });
    await decision(null);
    // A failed reply whose alert reached nobody counts once per conversation.
    await db.query(
      "insert into messages (conversation_id, channel, direction, author, body, delivery_status, failure_alerted_at, failure_alert)" +
        " values ($1, 'whatsapp', 'outbound', 'ai', 'r', 'failed', now(), $2), ($1, 'whatsapp', 'outbound', 'ai', 'r2', 'failed', now(), $2)",
      [conversationId, JSON.stringify({ emails: 0, whatsapps: 0, errors: ["x"] })],
    );
    expect((await loadConditions(db)).staffAlertFailures).toBe(2);
  });

  it("reads only well-formed operator addresses", () => {
    process.env.OPERATOR_ALERT_EMAIL = "a@x.com,b@y.org , junk";
    expect(operatorEmails()).toEqual(["a@x.com", "b@y.org"]);
  });
});

describe("template approval", () => {
  const T0 = new Date("2026-11-10T12:00:00Z");
  const status = (s: string) => async () => ({ ok: true as const, templates: [{ name: "t", language: "en", status: s, rejectedReason: null }] });

  it("is ready once approved, and caches Meta's answer", async () => {
    let calls = 0;
    const list = async () => (calls++, status("approved")());
    expect(await templateReady(db, "t", "en", { list, now: T0 })).toEqual({ ready: true });
    expect(await templateReady(db, "t", "en", { list, now: new Date(T0.getTime() + 60_000) })).toEqual({ ready: true });
    expect(calls).toBe(1);
  });

  it("explains a template that is pending, rejected or missing, and re-checks it every time", async () => {
    let calls = 0;
    const list = async () => (calls++, status("pending")());
    const r = await templateReady(db, "t", "en", { list, now: T0 });
    expect(r).toMatchObject({ ready: false });
    if (!r.ready) expect(r.reason).toContain("pending");
    await templateReady(db, "t", "en", { list, now: T0 });
    expect(calls).toBe(2);
    const missing = await templateReady(db, "other", "en", { list, now: T0 });
    if (!missing.ready) expect(missing.reason).toContain("does not exist");
  });

  it("passes on Meta's error", async () => {
    const r = await templateReady(db, "t", "en", { list: async () => ({ ok: false, error: "token expired" }), now: T0 });
    expect(r).toEqual({ ready: false, reason: "token expired" });
  });
});
