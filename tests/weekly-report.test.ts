import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";
import { computeWeekly, weeklyReportText, worthSending } from "../src/reports/weekly.ts";
import { sendWeeklyReport } from "../src/jobs/weekly-report.ts";
import { setSetting } from "../src/db/settings.ts";
import { reset, testPool } from "./helpers.ts";

const db: pg.Pool = testPool();
afterAll(async () => {
  await db.end();
});
beforeEach(async () => {
  await reset(db);
});

// Seed a decision row directly (a conversation + message + decision).
async function seedDecision(decision: "auto_reply" | "draft" | "escalate", reason: string | null) {
  const convo = await db.query<{ id: string }>("insert into conversations (channel, customer_name) values ('whatsapp', 'C') returning id");
  const cid = convo.rows[0]!.id;
  const msg = await db.query<{ id: string }>(
    "insert into messages (conversation_id, channel, direction, author, body) values ($1,'whatsapp','inbound','customer','hi') returning id",
    [cid],
  );
  await db.query(
    "insert into decisions (conversation_id, message_id, mode, decision, escalation_reason) values ($1,$2,'autopilot',$3,$4)",
    [cid, msg.rows[0]!.id, decision, reason],
  );
}

describe("weekly report", () => {
  it("counts decisions and ranks handoff reasons", async () => {
    await seedDecision("auto_reply", null);
    await seedDecision("auto_reply", null);
    await seedDecision("escalate", "money_request");
    await seedDecision("escalate", "money_request");
    await seedDecision("escalate", "angry_or_threatening");

    const stats = await computeWeekly(db);
    expect(stats.messages).toBe(5);
    expect(stats.autoReplied).toBe(2);
    expect(stats.handedToPerson).toBe(3);
    expect(stats.topReasons[0]).toEqual({ reason: "money_request", count: 2 });
    expect(weeklyReportText("Shop", stats, "l").body).toContain("Customer messages handled: 5");
  });

  it("worthSending is false with no activity", () => {
    expect(worthSending({ messages: 0, autoReplied: 0, drafted: 0, handedToPerson: 0, topReasons: [] })).toBe(false);
  });

  it("does not send when the module is off", async () => {
    await seedDecision("auto_reply", null);
    const r = await sendWeeklyReport(db, async () => ({ ok: true }));
    expect(r.sent).toBe(false);
    expect(r.reason).toBe("module off");
  });

  it("sends to staff when the module is on and there is activity", async () => {
    process.env.RESEND_API_KEY = "re_test";
    process.env.EMAIL_FROM_ADDRESS = "support@shop.example";
    await setSetting(db, "modules", ["weekly_report"]);
    await seedDecision("auto_reply", null);
    const sent: unknown[] = [];
    const r = await sendWeeklyReport(db, async (m) => (sent.push(m), { ok: true }));
    expect(r.sent).toBe(true);
    expect(sent).toHaveLength(1);
  });

  it("posts to the Slack admin channel, with or without email", async () => {
    await setSetting(db, "modules", ["weekly_report"]);
    await seedDecision("auto_reply", null);
    const posts: string[] = [];
    const r = await sendWeeklyReport(db, null, async (t) => (posts.push(t), { ok: true }));
    expect(r).toMatchObject({ sent: true, slack: true });
    expect(posts[0]).toContain("Customer messages handled: 1");
    expect(posts[0]).toContain("Settings and policies are in Slack");
    expect(await sendWeeklyReport(db, null, null)).toEqual({ sent: false, reason: "nowhere to send it" });
  });
});
