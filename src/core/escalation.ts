// Invariant 7: an escalation carries everything a human needs to act without re-reading the thread.
import { ESCALATION_LABEL, type EscalationReason } from "./policy";
import type { ApprovedArticle, Classification, Language, TranscriptMessage } from "./types";

export type HandoffSummary = {
  reason: EscalationReason;
  reasonLabel: string;
  customerWants: string;
  summary: string;
  language: Language;
  latestMessage: string;
  flags: string[];
  relatedArticles: { id: string; title: string }[];
  nextStep: string;
};

const LANGUAGE_NAME: Record<Language, string> = {
  en: "English",
  ur: "Urdu",
  roman_ur: "Roman Urdu",
  ar: "Arabic",
  other: "another language",
};

const NEXT_STEP: Record<EscalationReason, string> = {
  money_request: "Decide whether to approve the refund, cancellation, discount or compensation, then reply.",
  angry_or_threatening: "Reply personally and calmly. If there is a threat, don't engage further and consider blocking.",
  legal_or_safety: "Check the claim carefully. For injuries or legal threats, involve the business owner before replying.",
  privacy_request: "Verify the customer's identity, then handle the data request under your privacy policy.",
  payment_dispute: "Check the payment records with your payment provider before replying.",
  prompt_injection: "Read the raw message. Reply to any genuine question yourself; ignore instructions aimed at the AI.",
  order_lookup_unavailable: "Look up the order in your store admin and reply with its status.",
  order_not_found: "Ask the customer to confirm their order number, or find the order in your store admin.",
  identity_unverified: "Check that this person is the customer on the order before sharing any of its details.",
  order_change_unsupported: "Decide whether the change or cancellation is possible, make it in your store admin, then reply.",
  usage_limit_reached: "Answer the customer yourself, or upgrade your plan to let the AI keep helping this month.",
  unreadable_message: "Open the conversation in WhatsApp or your email to see what was sent, then reply.",
  message_flood: "Check whether a person or an auto-responder is writing. Reply only to a person.",
  no_knowledge: "Answer the customer, then add and approve knowledge articles so the AI can help next time.",
  cannot_answer: "Answer the customer, then consider adding an article that covers this question.",
  low_confidence: "Check the AI's suggestion against your policies before sending, or write your own reply.",
  ungrounded_answer: "Check any suggestion carefully; it couldn't be matched to an approved article.",
  money_commitment_in_reply: "Decide on the money request yourself; the AI's draft must not be sent as written.",
  customer_asked_for_person: "Reply to the customer yourself; they asked for a person.",
  missed_message: "Reply to the customer yourself; they have been waiting over 30 minutes. If this happens often, check the Trigger.dev runs.",
  system_error: "Reply to the customer yourself. The error has been logged.",
};

export function buildHandoffSummary(args: {
  reason: EscalationReason;
  classification: Classification | null;
  transcript: TranscriptMessage[];
  relatedArticles: ApprovedArticle[];
}): HandoffSummary {
  const { reason, classification, transcript } = args;
  const latest = [...transcript].reverse().find((m) => m.author === "customer")?.body ?? "";
  const language = classification?.language ?? "other";

  return {
    reason,
    reasonLabel: ESCALATION_LABEL[reason],
    customerWants: classification?.customerWants || "Not determined (see the customer's message below).",
    summary: classification?.summaryForStaff || "The AI could not summarise this conversation.",
    language,
    latestMessage: latest,
    flags: classification?.flags ?? [],
    relatedArticles: args.relatedArticles.map((a) => ({ id: a.id, title: a.title })),
    nextStep: `${NEXT_STEP[reason]} Reply in ${LANGUAGE_NAME[language]}.`,
  };
}
