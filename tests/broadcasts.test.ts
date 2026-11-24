import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";
import { processInboundMessage } from "../src/pipeline/process-message.ts";
import { ensureConversation, insertInboundMessage } from "../src/db/repo.ts";
import { setSetting } from "../src/db/settings.ts";
import { consentCounts, importOptIn, optedInContacts, setConsent } from "../src/db/contacts.ts";
import { sendBroadcast } from "../src/outreach/broadcast.ts";
import { classification, fakeAnswerer, fakeClassifier, reset, testPool } from "./helpers.ts";

const db: pg.Pool = testPool();
afterAll(async () => {
  await db.end();
});
beforeEach(async () => {
  await reset(db);
});

const deps = {
  classifier: fakeClassifier(classification()),
  answerer: fakeAnswerer({ canAnswer: true, reply: "AI", citations: [], confidence: "high" }),
  orders: null,
};

async function sendWhatsApp(body: string, handle = "+923001112222") {
  const cid = await ensureConversation(db, { channel: "whatsapp", customerName: "C", customerHandle: handle });
  const { messageId } = await insertInboundMessage(db, { conversationId: cid, channel: "whatsapp", body });
  return messageId;
}

describe("consent (STOP/JOIN)", () => {
  it("opts a customer out on STOP and confirms, without calling the AI", async () => {
    await setSetting(db, "modules", ["broadcasts"]);
    const result = await processInboundMessage(db, await sendWhatsApp("STOP"), deps);
    expect(result.status).toBe("processed");
    if (result.status !== "processed" || result.outcome.decision !== "auto_reply") return;
    expect(result.outcome.reply.toLowerCase()).toContain("offers");
    expect((await consentCounts(db)).opted_out).toBe(1);
  });

  it("does nothing special when the broadcasts module is off", async () => {
    const result = await processInboundMessage(db, await sendWhatsApp("STOP"), deps);
    // No contact row created; the message went to the normal pipeline.
    expect((await consentCounts(db)).opted_out).toBe(0);
    expect(result.status).toBe("processed");
  });
});

describe("broadcasts", () => {
  it("sends only to opted-in contacts, read at send time", async () => {
    await setConsent(db, { phone: "+923001112222", consent: "opted_in", source: "keyword" });
    await setConsent(db, { phone: "+923003334444", consent: "opted_out", source: "stop" });
    await setConsent(db, { phone: "+923005556666", consent: "opted_in", source: "keyword" });
    expect(await optedInContacts(db)).toHaveLength(2);

    const sentTo: string[] = [];
    const result = await sendBroadcast(db, { templateName: "maton_eid_sale", language: "en" }, async (s) => void sentTo.push(s.to));
    expect(result).toMatchObject({ audience: 2, sent: 2, failed: 0 });
    expect(sentTo.sort()).toEqual(["923001112222", "923005556666"]);
  });

  it("refuses to broadcast a system template", async () => {
    await expect(sendBroadcast(db, { templateName: "maton_team_alert", language: "en" }, async () => {})).rejects.toThrow(/system/i);
  });

  it("import never overrides a STOP", async () => {
    await setConsent(db, { phone: "+923003334444", consent: "opted_out", source: "stop" });
    const res = await importOptIn(db, [{ phone: "+923003334444" }, { phone: "+923009990000", name: "New" }]);
    expect(res.skippedOptedOut).toBe(1);
    const inlist = (await optedInContacts(db)).map((c) => c.phone);
    expect(inlist).toContain("923009990000");
    expect(inlist).not.toContain("923003334444");
  });
});
