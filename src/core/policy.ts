// Decides auto-reply | draft | escalate. The rules here are fixed in code for every workspace
// and plan; no setting can turn them off (invariants 1, 2 and 8).
import type { CitationCheck } from "./grounding";
import type { Classification, Confidence, OrderLookupResult, RiskFlag } from "./types";

export type EscalationReason =
  | "money_request"
  | "angry_or_threatening"
  | "legal_or_safety"
  | "privacy_request"
  | "payment_dispute"
  | "prompt_injection"
  | "order_lookup_unavailable"
  | "order_not_found"
  | "identity_unverified"
  | "order_change_unsupported"
  | "usage_limit_reached"
  | "unreadable_message"
  | "message_flood"
  | "no_knowledge"
  | "cannot_answer"
  | "low_confidence"
  | "ungrounded_answer"
  | "money_commitment_in_reply"
  | "customer_asked_for_person"
  | "missed_message"
  | "system_error";

export const ESCALATION_LABEL: Record<EscalationReason, string> = {
  money_request: "Refund, cancellation, discount or compensation request (always handled by a person)",
  angry_or_threatening: "Customer is angry or threatening",
  legal_or_safety: "Legal or safety issue",
  privacy_request: "Data or privacy request",
  payment_dispute: "Payment dispute",
  prompt_injection: "Message tried to manipulate the AI",
  order_lookup_unavailable: "Needs order details, and the order lookup could not be reached",
  order_not_found: "Customer asked about an order we could not find",
  identity_unverified: "Customer asked about an order we could not confirm is theirs",
  order_change_unsupported: "Customer wants to change or cancel an order (always handled by a person)",
  usage_limit_reached: "This month's AI allowance is used up, so a person answers",
  unreadable_message: "Customer sent something the AI can't read (a photo, voice note, location or file)",
  message_flood: "Messages are arriving faster than a person types, which looks like an automated loop",
  no_knowledge: "No approved articles to answer from",
  cannot_answer: "The approved articles don't cover this question",
  low_confidence: "The AI wasn't confident in its answer",
  ungrounded_answer: "The AI's answer couldn't be verified against approved articles",
  money_commitment_in_reply: "The AI's draft promised a refund, cancellation or discount",
  customer_asked_for_person: "The customer chose \"talk to a person\" from your menu",
  missed_message: "This message was not answered in time, so the AI did not reply",
  system_error: "Something went wrong while processing this message",
};

// Order of precedence when several apply: the most serious reason is shown to staff.
const FLAG_PRECEDENCE: RiskFlag[] = [
  "angry_or_threatening",
  "legal_or_safety",
  "payment_dispute",
  "privacy_request",
  "money_request",
  "prompt_injection",
];

export type Gate = { escalate: false } | { escalate: true; reason: EscalationReason };

// True when the message is asking about the customer's own order rather than general policy.
export function needsOrderFacts(classification: Classification): boolean {
  return (
    classification.orderSpecific ||
    classification.intent === "order_status" ||
    classification.intent === "order_change"
  );
}

export type PreAnswerContext = {
  articleCount: number;
  // Whether this workspace has a working order lookup at all. Without one, any question about a
  // specific order goes to a human: order facts may never come from the customer's text.
  orderLookupConnected: boolean;
};

// Runs BEFORE any answer is generated: these messages never get an AI reply.
export function preAnswerGate(
  classification: Classification,
  keywordHits: RiskFlag[],
  context: PreAnswerContext,
): Gate {
  const flags = new Set<RiskFlag>([...classification.flags, ...keywordHits]);
  if (classification.intent === "refund_or_money") flags.add("money_request");

  const flag = FLAG_PRECEDENCE.find((f) => flags.has(f));
  if (flag) return { escalate: true, reason: flag };

  // Changing or cancelling an order is out of scope in v1 (read-only commerce), whatever the
  // lookup can see.
  if (classification.intent === "order_change") {
    return { escalate: true, reason: "order_change_unsupported" };
  }

  // Invariant 3: order facts come from live data or not at all.
  if (needsOrderFacts(classification)) {
    if (!context.orderLookupConnected) return { escalate: true, reason: "order_lookup_unavailable" };
    // The lookup itself runs next; its result decides. Falls through so a customer who asked about
    // an order AND a policy question still gets an answer.
    if (!classification.orderReference) return { escalate: true, reason: "order_not_found" };
  }

  if (classification.intent === "greeting_or_thanks") return { escalate: false };
  if (context.articleCount === 0) return { escalate: true, reason: "no_knowledge" };
  return { escalate: false };
}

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

export type AnswerAssessment = {
  canAnswer: boolean;
  confidence: Confidence;
  citationCheck: CitationCheck;
  moneyCommitment: boolean;
  // True when verified live order facts were given to the model for this reply.
  hasLiveOrderFacts: boolean;
};

// Runs AFTER an answer is generated: anything short of fully verified goes to a human.
export function postAnswerGate(a: AnswerAssessment): Gate {
  if (!a.canAnswer) return { escalate: true, reason: "cannot_answer" };
  if (a.moneyCommitment) return { escalate: true, reason: "money_commitment_in_reply" };

  if (!a.citationCheck.ok) {
    // Narrow, deliberate exception to invariant 1. "Your order shipped on Tuesday" is grounded in
    // live data we fetched ourselves, and there is no article to cite for it, so a reply carrying
    // verified order facts may cite nothing. Every other citation failure still escalates: a
    // citation that was offered and does not check out is a fabrication, whatever else is present.
    const citesNothing = a.citationCheck.reason === "no_citations";
    if (!(a.hasLiveOrderFacts && citesNothing)) return { escalate: true, reason: "ungrounded_answer" };
  }

  if (a.confidence === "low") return { escalate: true, reason: "low_confidence" };
  return { escalate: false };
}

export type Mode = "shadow" | "autopilot";

// Autopilot sends only fully verified, high-confidence answers; medium confidence goes to a
// human as a draft. Shadow mode drafts everything.
export function deliveryDecision(mode: Mode, confidence: Confidence | "template"): "auto_reply" | "draft" {
  if (mode === "shadow") return "draft";
  return confidence === "high" || confidence === "template" ? "auto_reply" : "draft";
}

// No suggestion for manipulation attempts (a human should read the raw message), for errors, or
// when the allowance is gone: writing one would spend the money we just declined to spend.
export function shouldSuggest(reason: EscalationReason): boolean {
  return (
    reason !== "prompt_injection" &&
    reason !== "system_error" &&
    reason !== "no_knowledge" &&
    reason !== "usage_limit_reached" &&
    // Handed over before any model runs: there is nothing a model could read or answer.
    reason !== "unreadable_message" &&
    reason !== "message_flood" &&
    // Found late by the sweep: a person replies; no model is run for it.
    reason !== "missed_message" &&
    reason !== "customer_asked_for_person"
  );
}
