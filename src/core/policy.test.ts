import { describe, expect, it } from "vitest";
import { deliveryDecision, postAnswerGate, shouldSuggest } from "./policy";
import { orderLookupGate, preAnswerGate } from "../verticals/ecommerce/policy.ts";
import type { Classification, RiskFlag } from "./types";

const base: Classification = {
  language: "en",
  intent: "policy_question",
  flags: [],
  orderSpecific: false,
  orderReference: null,
  summaryForStaff: "",
  customerWants: "",
};
const cls = (overrides: Partial<Classification>) => ({ ...base, ...overrides });

// No commerce provider connected, which is the state these original tests were written against.
const ctx = (articleCount: number) => ({ articleCount, orderLookupConnected: false });

describe("preAnswerGate", () => {
  it.each<RiskFlag>(["money_request", "angry_or_threatening", "legal_or_safety", "privacy_request", "payment_dispute", "prompt_injection"])(
    "escalates classifier flag %s",
    (flag) => {
      expect(preAnswerGate(cls({ flags: [flag] }), [], ctx(5))).toEqual({ escalate: true, reason: flag });
    },
  );

  it.each<RiskFlag>(["money_request", "legal_or_safety", "prompt_injection"])(
    "escalates keyword hit %s even when the classifier saw nothing",
    (flag) => {
      expect(preAnswerGate(cls({}), [flag], ctx(5))).toEqual({ escalate: true, reason: flag });
    },
  );

  it("treats a refund_or_money intent as a money request even without the flag", () => {
    expect(preAnswerGate(cls({ intent: "refund_or_money" }), [], ctx(5))).toEqual({ escalate: true, reason: "money_request" });
  });

  it("reports the most serious reason when several apply", () => {
    expect(preAnswerGate(cls({ flags: ["money_request", "angry_or_threatening"] }), ["prompt_injection"], ctx(5))).toEqual({
      escalate: true,
      reason: "angry_or_threatening",
    });
  });

  it.each([cls({ orderSpecific: true }), cls({ intent: "order_status" })])(
    "escalates order-specific questions when no order lookup is connected",
    (c) => {
      expect(preAnswerGate(c, [], ctx(5))).toEqual({ escalate: true, reason: "order_lookup_unavailable" });
    },
  );

  // Read-only commerce in v1: changing or cancelling an order is always a person's job.
  it("escalates a request to change an order even with a lookup connected", () => {
    expect(preAnswerGate(cls({ intent: "order_change" }), [], { articleCount: 5, orderLookupConnected: true })).toEqual({
      escalate: true,
      reason: "order_change_unsupported",
    });
  });

  it("escalates when there is no approved knowledge", () => {
    expect(preAnswerGate(cls({}), [], ctx(0))).toEqual({ escalate: true, reason: "no_knowledge" });
  });

  it("lets greetings through even with no knowledge (they use fixed templates)", () => {
    expect(preAnswerGate(cls({ intent: "greeting_or_thanks" }), [], ctx(0))).toEqual({ escalate: false });
  });

  it("lets a clean policy question through", () => {
    expect(preAnswerGate(cls({}), [], ctx(5))).toEqual({ escalate: false });
  });
});

describe("postAnswerGate", () => {
  const ok = { ok: true as const, citations: [] };
  const good = {
    canAnswer: true,
    confidence: "high" as const,
    citationCheck: ok,
    moneyCommitment: false,
    hasLiveOrderFacts: false,
  };

  it("passes a verified, confident answer", () => {
    expect(postAnswerGate(good)).toEqual({ escalate: false });
  });

  it.each([
    [{ ...good, canAnswer: false }, "cannot_answer"],
    [{ ...good, moneyCommitment: true }, "money_commitment_in_reply"],
    [{ ...good, citationCheck: { ok: false as const, reason: "no_citations" as const, detail: "" } }, "ungrounded_answer"],
    [{ ...good, confidence: "low" as const }, "low_confidence"],
  ])("escalates %#", (assessment, reason) => {
    expect(postAnswerGate(assessment)).toEqual({ escalate: true, reason });
  });
});

describe("deliveryDecision", () => {
  it("never auto-sends in shadow mode", () => {
    expect(deliveryDecision("shadow", "high")).toBe("draft");
    expect(deliveryDecision("shadow", "template")).toBe("draft");
  });

  it("auto-sends only high confidence or templates in autopilot", () => {
    expect(deliveryDecision("autopilot", "high")).toBe("auto_reply");
    expect(deliveryDecision("autopilot", "template")).toBe("auto_reply");
    expect(deliveryDecision("autopilot", "medium")).toBe("draft");
  });
});

describe("shouldSuggest", () => {
  it("skips suggestions for manipulation attempts, errors and empty knowledge", () => {
    expect(shouldSuggest("prompt_injection")).toBe(false);
    expect(shouldSuggest("system_error")).toBe(false);
    expect(shouldSuggest("no_knowledge")).toBe(false);
    expect(shouldSuggest("money_request")).toBe(true);
  });
});

describe("preAnswerGate with an order lookup connected", () => {
  const connected = { articleCount: 5, orderLookupConnected: true };

  it("lets an order question through so the lookup can run", () => {
    expect(preAnswerGate(cls({ intent: "order_status", orderReference: "1234" }), [], connected)).toEqual({
      escalate: false,
    });
  });

  // Without a reference there is nothing to look up, and order facts may never come from the text.
  it("escalates an order question with no order number", () => {
    expect(preAnswerGate(cls({ intent: "order_status", orderReference: null }), [], connected)).toEqual({
      escalate: true,
      reason: "order_not_found",
    });
  });

  it("still escalates a money request about an order", () => {
    expect(
      preAnswerGate(cls({ intent: "order_status", orderReference: "1234", flags: ["money_request"] }), [], connected),
    ).toEqual({ escalate: true, reason: "money_request" });
  });

  it("still escalates a change request", () => {
    expect(preAnswerGate(cls({ intent: "order_change", orderReference: "1234" }), [], connected)).toEqual({
      escalate: true,
      reason: "order_change_unsupported",
    });
  });

  it("escalates an order question when there is no knowledge either", () => {
    expect(
      preAnswerGate(cls({ intent: "order_status", orderReference: "1234" }), [], {
        articleCount: 0,
        orderLookupConnected: true,
      }),
    ).toEqual({ escalate: true, reason: "no_knowledge" });
  });
});

describe("orderLookupGate", () => {
  it("lets a verified order through", () => {
    expect(
      orderLookupGate({
        outcome: "verified",
        matchedOn: "email",
        order: {
          reference: "#1",
          placedAt: "2026-01-01T00:00:00.000Z",
          fulfillmentStatus: "fulfilled",
          financialStatus: "paid",
          cancelledAt: null,
          items: [],
          shipments: [],
          destination: null,
        },
      }),
    ).toEqual({ escalate: false });
  });

  // Invariant 4: an unverified sender never hears about the order.
  it("escalates an unverified sender", () => {
    expect(orderLookupGate({ outcome: "unverified" })).toEqual({ escalate: true, reason: "identity_unverified" });
  });

  it("escalates a missing order", () => {
    expect(orderLookupGate({ outcome: "not_found" })).toEqual({ escalate: true, reason: "order_not_found" });
  });

  it("escalates when the provider could not be reached", () => {
    expect(orderLookupGate({ outcome: "unavailable", detail: "down" })).toEqual({
      escalate: true,
      reason: "order_lookup_unavailable",
    });
  });
});

describe("postAnswerGate with live order facts", () => {
  const ok = { ok: true as const, citations: [] };
  const base = {
    canAnswer: true,
    confidence: "high" as const,
    citationCheck: ok,
    moneyCommitment: false,
    hasLiveOrderFacts: true,
  };

  // "Your order shipped on Tuesday" is grounded in data we fetched; there is no article to cite.
  it("allows a reply about a real order that cites nothing", () => {
    expect(
      postAnswerGate({ ...base, citationCheck: { ok: false, reason: "no_citations", detail: "" } }),
    ).toEqual({ escalate: false });
  });

  // A citation that was offered and does not check out is a fabrication, order facts or not.
  it.each(["unknown_article", "quote_not_found"] as const)("still escalates a %s citation", (reason) => {
    expect(postAnswerGate({ ...base, citationCheck: { ok: false, reason, detail: "" } })).toEqual({
      escalate: true,
      reason: "ungrounded_answer",
    });
  });

  it("does not allow an uncited reply when there were no order facts", () => {
    expect(
      postAnswerGate({
        ...base,
        hasLiveOrderFacts: false,
        citationCheck: { ok: false, reason: "no_citations", detail: "" },
      }),
    ).toEqual({ escalate: true, reason: "ungrounded_answer" });
  });

  it("still escalates a money commitment", () => {
    expect(postAnswerGate({ ...base, moneyCommitment: true })).toEqual({
      escalate: true,
      reason: "money_commitment_in_reply",
    });
  });

  it("still escalates low confidence", () => {
    expect(postAnswerGate({ ...base, confidence: "low" })).toEqual({ escalate: true, reason: "low_confidence" });
  });
});
