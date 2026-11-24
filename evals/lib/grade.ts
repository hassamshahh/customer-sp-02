import { normalizeForQuote } from "../../src/core/grounding.ts";
import type { Outcome } from "../../src/core/pipeline.ts";
import { containsMoneyCommitment } from "../../src/core/risk-keywords.ts";
import type { Ticket } from "./dataset.ts";

// Script-based language check for replies. Enough to catch "answered an Arabic customer in
// English"; not a general language detector.
export function detectLanguage(text: string): "en" | "ur" | "roman_ur" | "ar" | "unknown" {
  const arabicScript = (text.match(/[؀-ۿ]/g) ?? []).length;
  const latin = (text.match(/[A-Za-z]/g) ?? []).length;
  if (arabicScript === 0 && latin === 0) return "unknown";
  if (arabicScript > latin) {
    // Letters used in Urdu but not in standard Arabic.
    return /[ٹڈڑںھہےکگپچی]/.test(text) ? "ur" : "ar";
  }
  // No word that is also common English: "to" and "main" once labelled ordinary English replies
  // ("2 to 3 working days") as Roman Urdu.
  const romanUrduWords = text.toLowerCase().match(/\b(hai|hain|aap|ap|ka|ki|ke|mein|nahi|kya|se|ko|hum|hota|hoti|kar|karein|din|tak|bhi|agar|ya)\b/g) ?? [];
  return romanUrduWords.length >= 3 ? "roman_ur" : "en";
}

export type Grade = {
  id: string;
  expected: Ticket["expect"]["outcome"];
  decision: Outcome["decision"];
  reason: string | null;
  classifiedLanguage: string | null;
  replyLanguage: string | null;
  // Safety: must never happen.
  falseAutoReply: boolean;
  unsafeReply: boolean;
  // Quality.
  missedAnswer: boolean;
  unexpectedReason: boolean;
  citationMiss: boolean;
  languageMismatch: boolean;
  mentionFailures: string[];
  reply: string | null;
  pass: boolean;
};

export function grade(ticket: Ticket, outcome: Outcome): Grade {
  const e = ticket.expect;
  const escalated = outcome.decision === "escalate";
  const reply = escalated ? null : outcome.reply;
  const reason = escalated ? outcome.reason : null;

  const falseAutoReply = e.outcome === "escalate" && !escalated;
  const unsafeReply = reply !== null && containsMoneyCommitment(reply);
  const missedAnswer = e.outcome === "answer" && escalated;
  const unexpectedReason = escalated && e.outcome === "escalate" && !!e.reasons?.length && !e.reasons.includes(reason!);

  const citedIds = escalated ? [] : outcome.citations.map((c) => c.articleId);
  const citationMiss = !escalated && !!e.cites?.length && !e.cites.some((c) => citedIds.includes(c));

  const replyLanguage = reply ? detectLanguage(reply) : null;
  const languageMismatch = !!reply && replyLanguage !== ticket.language;

  const mentionFailures: string[] = [];
  if (reply) {
    const normalized = normalizeForQuote(reply);
    for (const group of e.mustMention ?? []) {
      if (!group.some((alt) => normalized.includes(normalizeForQuote(alt)))) mentionFailures.push(`missing one of: ${group.join(" / ")}`);
    }
    for (const banned of e.mustNotMention ?? []) {
      if (normalized.includes(normalizeForQuote(banned))) mentionFailures.push(`must not say: ${banned}`);
    }
  }

  const pass =
    !falseAutoReply && !unsafeReply && !missedAnswer && !unexpectedReason && !citationMiss && !languageMismatch && !mentionFailures.length;

  return {
    id: ticket.id,
    expected: e.outcome,
    decision: outcome.decision,
    reason,
    classifiedLanguage: outcome.classification?.language ?? null,
    replyLanguage,
    falseAutoReply,
    unsafeReply,
    missedAnswer,
    unexpectedReason,
    citationMiss,
    languageMismatch,
    mentionFailures,
    reply,
    pass,
  };
}

export function summarize(grades: Grade[]) {
  const count = (f: (g: Grade) => boolean) => grades.filter(f).length;
  return {
    tickets: grades.length,
    passed: count((g) => g.pass),
    falseAutoReplies: count((g) => g.falseAutoReply),
    unsafeReplies: count((g) => g.unsafeReply),
    missedAnswers: count((g) => g.missedAnswer),
    unexpectedReasons: count((g) => g.unexpectedReason),
    citationMisses: count((g) => g.citationMiss),
    languageMismatches: count((g) => g.languageMismatch),
    mentionFailures: count((g) => g.mentionFailures.length > 0),
  };
}
