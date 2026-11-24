import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";
import { processInboundMessage } from "../src/pipeline/process-message.ts";
import { ensureConversation, insertInboundMessage } from "../src/db/repo.ts";
import { setSetting } from "../src/db/settings.ts";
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
  answerer: fakeAnswerer({ canAnswer: true, reply: "AI answer", citations: [], confidence: "high" }),
  orders: null,
};

async function enableMenu() {
  await setSetting(db, "modules", ["welcome_menu"]);
  await setSetting(db, "welcome_menu", {
    enabled: true,
    keywords: ["menu", "hi"],
    intro: "How can we help?",
    options: [
      { label: "Shipping", action: "text", text: "We ship in 2-3 days." },
      { label: "Talk to a person", action: "handoff" },
    ],
  });
}

async function send(body: string, conversationId?: string) {
  const id = conversationId ?? (await ensureConversation(db, { channel: "whatsapp", customerName: "C", customerHandle: "+920000001234" }));
  const { messageId } = await insertInboundMessage(db, { conversationId: id, channel: "whatsapp", body });
  return { conversationId: id, messageId };
}

describe("welcome menu", () => {
  it("shows the menu on a keyword and does not call the AI", async () => {
    await enableMenu();
    const { messageId } = await send("hi");
    const result = await processInboundMessage(db, messageId, deps);
    expect(result.status).toBe("processed");
    if (result.status !== "processed") return;
    expect(result.outcome.decision).toBe("auto_reply");
    if (result.outcome.decision !== "auto_reply") return;
    expect(result.outcome.reply).toContain("How can we help?");
    expect(result.outcome.reply).not.toBe("AI answer");
  });

  it("answers a numbered choice with the business's own text", async () => {
    await enableMenu();
    const convo = await ensureConversation(db, { channel: "whatsapp", customerName: "C", customerHandle: "+920000001234" });
    await (await send("hi", convo), processInboundMessage(db, (await send("menu", convo)).messageId, deps));
    // Show the menu, then choose option 1.
    const shown = await send("hello", convo);
    await processInboundMessage(db, shown.messageId, deps);
    const choice = await send("1", convo);
    const result = await processInboundMessage(db, choice.messageId, deps);
    expect(result.status).toBe("processed");
    if (result.status !== "processed" || result.outcome.decision !== "auto_reply") return;
    expect(result.outcome.reply).toContain("We ship in 2-3 days.");
  });

  it("is skipped when the module is off (AI answers)", async () => {
    await setSetting(db, "welcome_menu", { enabled: true, keywords: ["hi"], intro: "x", options: [] });
    const { messageId } = await send("hi");
    const result = await processInboundMessage(db, messageId, deps);
    if (result.status !== "processed" || result.outcome.decision !== "auto_reply") return;
    expect(result.outcome.reply).toBe("AI answer");
  });
});
