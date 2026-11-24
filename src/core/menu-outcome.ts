import type { NextOpening } from "./business-hours";
import { buildHandoffSummary } from "./escalation";
import { articleReply, type MenuStep } from "./menu";
import type { Outcome } from "./pipeline";
import { holdingReply } from "./templates";
import type { ApprovedArticle, TranscriptMessage } from "./types";

// Turns a menu step into the decision that is recorded and, for a reply, sent. Menu replies go out
// in both modes: every word was written by the business (or is an approved article), not by a
// model, which is what review mode exists to check. Returns null when the step cannot be answered
// (an article that is no longer approved), so the message goes to the AI as usual.
export function menuOutcome(
  step: Exclude<MenuStep, null>,
  context: { mode: "shadow" | "autopilot"; articles: ApprovedArticle[]; transcript: TranscriptMessage[]; afterHours: NextOpening | null },
): Outcome | null {
  const common = { mode: context.mode, classification: null, keywordFlags: [], usage: [] };
  if (step.kind === "show") {
    return { ...common, decision: "auto_reply", reply: step.text, citations: [], confidence: "template" };
  }
  const option = step.option;
  if (option.action === "text") {
    return { ...common, decision: "auto_reply", reply: option.text.trim(), citations: [], confidence: "template" };
  }
  if (option.action === "article") {
    const article = context.articles.find((a) => a.id === option.articleId);
    if (!article) return null;
    return {
      ...common,
      decision: "auto_reply",
      reply: articleReply(article.title, article.body),
      // The audit records which approved version was sent (invariant 6).
      citations: [{ articleId: article.id, version: article.version, quote: article.body.trim().slice(0, 200) }],
      confidence: "template",
    };
  }
  return {
    ...common,
    decision: "escalate",
    reason: "customer_asked_for_person",
    detail: `The customer chose option ${step.number} ("${option.label.trim()}") from your menu.`,
    summary: buildHandoffSummary({ reason: "customer_asked_for_person", classification: null, transcript: context.transcript, relatedArticles: [] }),
    suggestion: null,
    // They asked for a person, so they are told one is coming, in both modes.
    holdingText: holdingReply("other", context.afterHours),
    error: null,
  };
}
