// Decides auto-reply | draft | escalate. The rules here are fixed in code for every workspace
// and plan; no setting can turn them off (invariants 1, 2 and 8).
import type { CitationCheck } from "./grounding";
import type { Classification, Confidence, Intent, RiskFlag } from "./types";
import { ECOMMERCE_REASON_LABEL, type EcommerceReason } from "../verticals/ecommerce/vocabulary.ts";
import { CLINIC_REASON_LABEL, type ClinicReason } from "../verticals/clinic/vocabulary.ts";

// Reasons every industry has; each pack adds its own (src/verticals/*/vocabulary.ts).
export type CoreEscalationReason =
  | "money_request"
  | "angry_or_threatening"
  | "legal_or_safety"
  | "privacy_request"
  | "payment_dispute"
  | "prompt_injection"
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

export type EscalationReason = CoreEscalationReason | EcommerceReason | ClinicReason;

export const ESCALATION_LABEL: Record<EscalationReason, string> = {
  money_request: "Refund, cancellation, discount or compensation request (always handled by a person)",
  angry_or_threatening: "Customer is angry or threatening",
  legal_or_safety: "Legal or safety issue",
  privacy_request: "Data or privacy request",
  payment_dispute: "Payment dispute",
  prompt_injection: "Message tried to manipulate the AI",
  ...ECOMMERCE_REASON_LABEL,
  ...CLINIC_REASON_LABEL,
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

// Order of precedence when several apply: the most serious reason is shown to staff. A pack's
// urgentFlags come before these, its extraFlags after.
const FLAG_PRECEDENCE: RiskFlag[] = [
  "angry_or_threatening",
  "legal_or_safety",
  "payment_dispute",
  "privacy_request",
  "money_request",
  "prompt_injection",
];

export type Gate = { escalate: false } | { escalate: true; reason: EscalationReason };

export type PreAnswerContext = {
  articleCount: number;
  // Whether this deployment can read the industry's live data at all (the store's orders, for
  // e-commerce). Without it, anything that needs those facts goes to a human (invariant 3).
  liveDataConnected: boolean;
};

// What an industry pack adds to the pre-answer gate (see IndustryPack).
export type PreAnswerRules = {
  // Intents that always carry a risk flag (e-commerce: refund_or_money is a money request).
  intentFlags: Partial<Record<Intent, RiskFlag>>;
  // The pack's own flags, more serious than every core flag (clinic: medical_emergency) or less
  // (clinic: clinical_question). Either way they escalate before any pack rule or answer.
  urgentFlags?: RiskFlag[];
  extraFlags?: RiskFlag[];
  // The pack's own escalations, checked after the risk flags and before the knowledge check.
  // Null lets the message through.
  preAnswer(classification: Classification, context: { liveDataConnected: boolean }): Gate | null;
};

// Runs BEFORE any answer is generated: these messages never get an AI reply.
export function preAnswerGate(
  classification: Classification,
  keywordHits: RiskFlag[],
  context: PreAnswerContext,
  rules: PreAnswerRules,
): Gate {
  const flags = new Set<RiskFlag>([...classification.flags, ...keywordHits]);
  const intentFlag = rules.intentFlags[classification.intent];
  if (intentFlag) flags.add(intentFlag);

  const precedence = [...(rules.urgentFlags ?? []), ...FLAG_PRECEDENCE, ...(rules.extraFlags ?? [])];
  const flag = precedence.find((f) => flags.has(f));
  if (flag) return { escalate: true, reason: flag };

  const packGate = rules.preAnswer(classification, { liveDataConnected: context.liveDataConnected });
  if (packGate) return packGate;

  if (classification.intent === "greeting_or_thanks") return { escalate: false };
  if (context.articleCount === 0) return { escalate: true, reason: "no_knowledge" };
  return { escalate: false };
}

export type AnswerAssessment = {
  canAnswer: boolean;
  confidence: Confidence;
  citationCheck: CitationCheck;
  moneyCommitment: boolean;
  // True when verified live facts (an order, for e-commerce) were given to the model for this reply.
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
    reason !== "customer_asked_for_person" &&
    // The AI gives no medical advice, not even as a draft for staff (clinic pack).
    reason !== "medical_emergency" &&
    reason !== "clinical_question"
  );
}
