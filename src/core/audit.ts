// Invariant 6: every decision is recorded (intent, decision, citations, escalation reason).
// Human approvals are recorded separately when someone acts on the inbox item.
import type { Outcome } from "./pipeline";
import { ALL_RISK_FLAGS, type RiskFlag } from "./types";

export type DecisionRecord = {
  workspace_id: string;
  message_id: string;
  mode: Outcome["mode"];
  decision: Outcome["decision"];
  language: string | null;
  intent: string | null;
  risk_flags: RiskFlag[];
  confidence: string | null;
  escalation_reason: string | null;
  escalation_detail: string | null;
  reply_text: string | null;
  citations: { article_id: string; version: number; quote: string }[];
  suggestion_text: string | null;
  suggestion_citations: { article_id: string; version: number; quote: string }[];
  suggestion_warnings: string[];
  summary: unknown;
  holding_text: string | null;
  model: string | null;
  input_tokens: number;
  output_tokens: number;
  error: string | null;
};

export function toDecisionRecord(workspaceId: string, messageId: string, outcome: Outcome): DecisionRecord {
  const flags = new Set<RiskFlag>([...(outcome.classification?.flags ?? []), ...outcome.keywordFlags]);
  const usage = outcome.usage.reduce(
    (sum, u) => ({ input: sum.input + u.inputTokens, output: sum.output + u.outputTokens }),
    { input: 0, output: 0 },
  );
  const toRows = (cs: { articleId: string; version: number; quote: string }[]) =>
    cs.map((c) => ({ article_id: c.articleId, version: c.version, quote: c.quote }));

  const base = {
    workspace_id: workspaceId,
    message_id: messageId,
    mode: outcome.mode,
    decision: outcome.decision,
    language: outcome.classification?.language ?? null,
    intent: outcome.classification?.intent ?? null,
    risk_flags: ALL_RISK_FLAGS.filter((f) => flags.has(f)),
    model: [...new Set(outcome.usage.map((u) => u.model))].join(",") || null,
    input_tokens: usage.input,
    output_tokens: usage.output,
  };

  if (outcome.decision === "escalate") {
    return {
      ...base,
      confidence: null,
      escalation_reason: outcome.reason,
      escalation_detail: outcome.detail,
      reply_text: null,
      citations: [],
      suggestion_text: outcome.suggestion?.text ?? null,
      suggestion_citations: toRows(outcome.suggestion?.citations ?? []),
      suggestion_warnings: outcome.suggestion?.warnings ?? [],
      summary: outcome.summary,
      holding_text: outcome.holdingText,
      error: outcome.error,
    };
  }
  return {
    ...base,
    confidence: outcome.confidence,
    escalation_reason: null,
    escalation_detail: null,
    reply_text: outcome.reply,
    citations: toRows(outcome.citations),
    suggestion_text: null,
    suggestion_citations: [],
    suggestion_warnings: [],
    summary: null,
    holding_text: null,
    error: null,
  };
}
