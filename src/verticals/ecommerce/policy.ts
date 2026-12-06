// E-commerce rules on top of the core gates: order questions need live order data (invariant 3)
// from a sender tied to the order (invariant 4); changing or cancelling an order and money requests
// always go to a person (invariant 2).
import {
  preAnswerGate as corePreAnswerGate,
  type Gate,
  type PreAnswerRules,
} from "../../core/policy.ts";
import { keywordFlags as coreKeywordFlags, patterns, terms, type KeywordCheck } from "../../core/risk-keywords.ts";
import type { Classification, OrderLookupResult, RiskFlag } from "../../core/types.ts";

// True when the message is asking about the customer's own order rather than general policy.
export function needsOrderFacts(classification: Classification): boolean {
  return (
    classification.orderSpecific ||
    classification.intent === "order_status" ||
    classification.intent === "order_change"
  );
}

export const ECOMMERCE_RULES: PreAnswerRules = {
  intentFlags: { refund_or_money: "money_request" },
  preAnswer(classification, { liveDataConnected }): Gate | null {
    // Changing or cancelling an order is out of scope in v1 (read-only commerce), whatever the
    // lookup can see.
    if (classification.intent === "order_change") {
      return { escalate: true, reason: "order_change_unsupported" };
    }

    // Invariant 3: order facts come from live data or not at all.
    if (needsOrderFacts(classification)) {
      if (!liveDataConnected) return { escalate: true, reason: "order_lookup_unavailable" };
      // The lookup itself runs next; its result decides. Falls through so a customer who asked about
      // an order AND a policy question still gets an answer.
      if (!classification.orderReference) return { escalate: true, reason: "order_not_found" };
    }
    return null;
  },
};

// Turns a lookup result into a gate. Only "verified" lets the AI say anything about the order.
export function orderLookupGate(result: OrderLookupResult): Gate {
  switch (result.outcome) {
    case "verified":
      return { escalate: false };
    // Invariant 4: the sender could not be shown to be this order's customer.
    case "unverified":
      return { escalate: true, reason: "identity_unverified" };
    case "not_found":
      return { escalate: true, reason: "order_not_found" };
    case "unavailable":
      return { escalate: true, reason: "order_lookup_unavailable" };
  }
}

// A demand to cancel an order is a money request (invariant 2).
export const ECOMMERCE_KEYWORDS: KeywordCheck[] = [
  [
    "money_request",
    [
      patterns(String.raw`\bcancel\s+(my|the|this)\s+order\b`),
      patterns(String.raw`\b(order|arder)\s+(cancel|khatam)\s+(karo|kar\s+do|kardo|kare[nin]?|chahiye)\b`),
      terms("آرڈر منسوخ", "آرڈر کینسل"),
      patterns("(ألغوا|إلغاء)\\s+طلبي"),
    ],
  ],
];

// The core gate and keyword check with the e-commerce rules applied: what v1.0 called
// preAnswerGate(classification, hits, { articleCount, orderLookupConnected }) and keywordFlags(text).
export function preAnswerGate(
  classification: Classification,
  keywordHits: RiskFlag[],
  context: { articleCount: number; orderLookupConnected: boolean },
): Gate {
  return corePreAnswerGate(
    classification,
    keywordHits,
    { articleCount: context.articleCount, liveDataConnected: context.orderLookupConnected },
    ECOMMERCE_RULES,
  );
}

export function keywordFlags(text: string): RiskFlag[] {
  return coreKeywordFlags(text, ECOMMERCE_KEYWORDS);
}
