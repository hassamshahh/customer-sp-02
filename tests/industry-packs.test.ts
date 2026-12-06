import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { answerInstruction, answerSystemPrompt, classifierSystemPrompt } from "../src/core/prompts.ts";
import { preAnswerGate } from "../src/core/policy.ts";
import { keywordFlags } from "../src/core/risk-keywords.ts";
import { LANGUAGES, type Classification } from "../src/core/types.ts";
import { ClientConfigSchema } from "../src/config/client.ts";
import { DEFAULT_PACK, packFor } from "../src/verticals/index.ts";
import { ecommercePack } from "../src/verticals/ecommerce/pack.ts";

// Captured from the v1.0 prompts (commit 6bd0a25) before e-commerce moved into its pack.
const fixture = JSON.parse(readFileSync("tests/fixtures/ecommerce-prompts.json", "utf8")) as {
  classifier: string;
  answer: string;
  instructions: Record<string, string>;
};

describe("e-commerce pack prompts are byte-identical to v1.0", () => {
  it("classifier system prompt", () => {
    expect(classifierSystemPrompt(ecommercePack.prompts)).toBe(fixture.classifier);
  });

  it("answer system prompt", () => {
    expect(answerSystemPrompt(ecommercePack.prompts)).toBe(fixture.answer);
  });

  it("answer instruction, every language, reply and suggestion, with and without live order data", () => {
    let checked = 0;
    for (const lang of LANGUAGES) {
      for (const live of [false, true]) {
        const note = live ? ecommercePack.prompts.liveDataNote : "";
        expect(answerInstruction(lang, { kind: "reply" }, note)).toBe(fixture.instructions[`${lang}|reply|${live}`]);
        expect(answerInstruction(lang, { kind: "suggestion", escalationReason: "money_request" }, note)).toBe(
          fixture.instructions[`${lang}|suggestion|${live}`],
        );
        checked += 2;
      }
    }
    expect(checked).toBe(Object.keys(fixture.instructions).length);
  });
});

describe("industry pack selection", () => {
  it("e-commerce is the default pack and the default industry", () => {
    expect(DEFAULT_PACK).toBe(ecommercePack);
    expect(packFor({ industry: "ecommerce", timezone: "Asia/Karachi" })).toBe(ecommercePack);
    const parsed = ClientConfigSchema.parse({
      businessName: "Shop",
      languages: ["en"],
      timezone: "Asia/Karachi",
      staff: [{ name: "A", email: "a@example.com" }],
      handoff: "alert",
    });
    expect(parsed.industry).toBe("ecommerce");
  });

  it("an unknown industry is refused", () => {
    const parsed = ClientConfigSchema.safeParse({
      businessName: "Shop",
      languages: ["en"],
      timezone: "Asia/Karachi",
      staff: [{ name: "A", email: "a@example.com" }],
      handoff: "alert",
      industry: "bakery",
    });
    expect(parsed.success).toBe(false);
  });

  it("the classifier picks from the pack's intents, core intents included", () => {
    for (const intent of ["policy_question", "complaint", "greeting_or_thanks", "other"]) {
      expect(ecommercePack.intents).toContain(intent);
    }
  });
});

describe("e-commerce rules live in the pack, not in core", () => {
  const cls = (over: Partial<Classification>): Classification => ({
    language: "en",
    intent: "policy_question",
    flags: [],
    orderSpecific: false,
    orderReference: null,
    summaryForStaff: "",
    customerWants: "",
    ...over,
  });
  const noRules = { intentFlags: {}, preAnswer: () => null };

  it("order-cancel keywords are the pack's; core keeps the general money patterns", () => {
    expect(keywordFlags("cancel my order please")).toEqual([]);
    expect(keywordFlags("cancel my order please", ecommercePack.keywordChecks)).toEqual(["money_request"]);
    expect(keywordFlags("I want a refund")).toEqual(["money_request"]);
  });

  it("pack keyword hits keep the core flag order", () => {
    expect(keywordFlags("cancel my order or I will sue", ecommercePack.keywordChecks)).toEqual([
      "money_request",
      "legal_or_safety",
    ]);
  });

  it("the order gates come from the pack", () => {
    const ctx = { articleCount: 5, liveDataConnected: true };
    expect(preAnswerGate(cls({ intent: "order_change" }), [], ctx, noRules)).toEqual({ escalate: false });
    expect(preAnswerGate(cls({ intent: "order_change" }), [], ctx, ecommercePack)).toEqual({
      escalate: true,
      reason: "order_change_unsupported",
    });
  });

  it("refund_or_money is a money request by the pack's intent flag; a pack cannot skip core flags", () => {
    const ctx = { articleCount: 5, liveDataConnected: true };
    expect(preAnswerGate(cls({ intent: "refund_or_money" }), [], ctx, ecommercePack)).toEqual({
      escalate: true,
      reason: "money_request",
    });
    // Core risk flags are checked before any pack rule.
    const permissive = { intentFlags: {}, preAnswer: () => ({ escalate: false as const }) };
    expect(preAnswerGate(cls({ flags: ["legal_or_safety"] }), [], ctx, permissive)).toEqual({
      escalate: true,
      reason: "legal_or_safety",
    });
  });

  it("no live lookup without an order lookup, a reference, or an order question", async () => {
    const orders = { lookup: async () => ({ outcome: "not_found" as const }) };
    const ctx = { orders, appointments: null, senderHandle: null, now: new Date() };
    expect(await ecommercePack.liveLookup(cls({}), ctx)).toEqual({ kind: "none" });
    expect(await ecommercePack.liveLookup(cls({ intent: "order_status" }), ctx)).toEqual({ kind: "none" });
    expect(await ecommercePack.liveLookup(cls({ intent: "order_status", orderReference: "1" }), { orders: null, appointments: null, senderHandle: null, now: new Date() })).toEqual({ kind: "none" });
    expect(await ecommercePack.liveLookup(cls({ intent: "order_status", orderReference: "1" }), ctx)).toEqual({
      kind: "escalate",
      reason: "order_not_found",
      detail: null,
    });
  });
});
