import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";
import { ALERT_THRESHOLDS, decideAlerts, operatorEmails, runOwnerAlerts, type Conditions } from "../src/alerts/owner.ts";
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
  delete process.env.RESEND_API_KEY;
  delete process.env.EMAIL_FROM_ADDRESS;
});

const quiet: Conditions = { pipelineFailures: 0, deliveryFailures: 0, jobProblems: [], tokensToday: 0, tokensDailyAverage: 0 };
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

  it("records why an alert was not emailed", async () => {
    await failSync();
    const r = await runOwnerAlerts(db, async () => ({ ok: true }), NOW);
    expect(r).toEqual({ raised: 1, sent: 0 });
    const { rows } = await db.query("select sent_at, error from owner_alerts");
    expect(rows[0]).toEqual({ sent_at: null, error: "OPERATOR_ALERT_EMAIL is not set" });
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
