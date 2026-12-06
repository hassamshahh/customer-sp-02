// message -> classify -> retrieve -> decide -> reply | draft | escalate -> audit
//
// decide() makes the model calls and returns an Outcome; it has no side effects, so the job can
// store it in a separate retryable step and evals can run it without a database.
import { buildHandoffSummary, type HandoffSummary } from "./escalation";
import { validateCitations } from "./grounding";
import {
  deliveryDecision,
  postAnswerGate,
  preAnswerGate,
  shouldSuggest,
  type EscalationReason,
  type Mode,
} from "./policy";
import { containsMoneyCommitment, keywordFlags } from "./risk-keywords";
import type { NextOpening } from "./business-hours";
import { greetingReply, holdingReply } from "./templates";
import { DEFAULT_PACK, type IndustryPack } from "../verticals/index.ts";
import type {
  AnswerDraft,
  Answerer,
  ApprovedArticle,
  AppointmentFacts,
  AppointmentProvider,
  Classification,
  Classifier,
  Confidence,
  ModelUsage,
  OrderFacts,
  OrderLookup,
  ReplyButton,
  RiskFlag,
  TranscriptMessage,
  ValidatedCitation,
} from "./types";

export type PipelineInput = {
  mode: Mode;
  transcript: TranscriptMessage[];
  articles: ApprovedArticle[];
  // Whatever the channel knows about the sender: an email address or a phone number. Used only to
  // check that they are the order's customer (invariant 4). Null for a test chat.
  senderHandle?: string | null;
  // Set when the message arrives outside the workspace's business hours: the holding reply then
  // says when the team is back. Worked out by the caller, so this module never reads the clock.
  afterHours?: NextOpening | null;
  // The time the message is handled (appointment slots are offered from it). Defaults to now.
  now?: Date;
};

// `orders` is absent when the workspace has not connected a commerce provider, which makes every
// question about a specific order a human's job. `pack` is the industry pack (default: e-commerce,
// the v1.0 behaviour); the classifier and answerer must be built for the same pack.
// `appointments` is the clinic's calendar, absent elsewhere.
export type PipelineDeps = {
  classifier: Classifier;
  answerer: Answerer;
  orders?: OrderLookup | null;
  appointments?: AppointmentProvider | null;
  pack?: IndustryPack;
};

export type Suggestion = { text: string; citations: ValidatedCitation[]; warnings: string[] };

type Common = {
  mode: Mode;
  classification: Classification | null;
  keywordFlags: RiskFlag[];
  usage: ModelUsage[];
};

export type Outcome =
  | (Common & {
      decision: "auto_reply" | "draft";
      reply: string;
      citations: ValidatedCitation[];
      confidence: Confidence | "template";
      // Reply buttons sent with a fixed reply (clinic: appointment times). Never on a model reply.
      buttons?: ReplyButton[];
    })
  | (Common & {
      decision: "escalate";
      reason: EscalationReason;
      detail: string | null;
      summary: HandoffSummary;
      suggestion: Suggestion | null;
      // Fixed holding message for the customer (autopilot only). Never model-written.
      holdingText: string | null;
      error: string | null;
    });

function lastCustomerMessage(transcript: TranscriptMessage[]): string {
  return [...transcript].reverse().find((m) => m.author === "customer")?.body ?? "";
}

// A draft for the human handling an escalation, with warnings for anything unverified. It can
// only ever be sent by that human.
function toSuggestion(draft: AnswerDraft, articles: ApprovedArticle[]): Suggestion | null {
  if (!draft.reply.trim()) return null;
  const warnings: string[] = [];
  const check = draft.citations.length ? validateCitations(draft.citations, articles) : null;
  if (check && !check.ok) warnings.push(`Unverified: ${check.detail}`);
  if (!draft.citations.length) warnings.push("Cites no approved article. Check every fact before sending.");
  if (containsMoneyCommitment(draft.reply)) {
    warnings.push("Promises a refund, cancellation or discount. Only send if you've decided to grant it.");
  }
  if (draft.confidence === "low") warnings.push("The AI had low confidence in this suggestion.");
  return { text: draft.reply.trim(), citations: check?.ok ? check.citations : [], warnings };
}

// Failures are swallowed: an escalation must never be lost because its optional suggestion broke.
async function suggest(
  deps: PipelineDeps,
  input: PipelineInput,
  classification: Classification,
  reason: EscalationReason,
  usage: ModelUsage[],
): Promise<Suggestion | null> {
  try {
    const { draft, usage: u } = await deps.answerer.answer({
      transcript: input.transcript,
      language: classification.language,
      articles: input.articles,
      purpose: { kind: "suggestion", escalationReason: reason },
    });
    usage.push(u);
    return toSuggestion(draft, input.articles);
  } catch {
    return null;
  }
}

export async function decide(input: PipelineInput, deps: PipelineDeps): Promise<Outcome> {
  const usage: ModelUsage[] = [];
  const pack = deps.pack ?? DEFAULT_PACK;
  const latest = lastCustomerMessage(input.transcript);
  const hits = keywordFlags(latest, pack.keywordChecks);
  let classification: Classification | null = null;

  const escalate = async (
    reason: EscalationReason,
    detail: string | null,
    options: { error?: string; existingDraft?: AnswerDraft } = {},
  ): Promise<Outcome> => {
    let suggestion: Suggestion | null = null;
    // Any sign of manipulation means no AI text at all, even if another reason ranks higher.
    const manipulated = hits.includes("prompt_injection") || classification?.flags.includes("prompt_injection");
    if (classification && shouldSuggest(reason) && !manipulated) {
      // Reuse a draft we already paid for (e.g. low confidence) instead of asking again.
      suggestion = options.existingDraft
        ? toSuggestion(options.existingDraft, input.articles)
        : await suggest(deps, input, classification, reason, usage);
    }
    const cited = new Set(suggestion?.citations.map((c) => c.articleId));
    return {
      mode: input.mode,
      classification,
      keywordFlags: hits,
      usage,
      decision: "escalate",
      reason,
      detail,
      summary: buildHandoffSummary({
        reason,
        classification,
        transcript: input.transcript,
        relatedArticles: input.articles.filter((a) => cited.has(a.id)),
      }),
      suggestion,
      // A pack's fixed message (clinic: the emergency number) goes out in both modes.
      holdingText:
        pack.holdingText?.(reason, classification?.language ?? "other", latest) ??
        (input.mode === "autopilot" ? holdingReply(classification?.language ?? "other", input.afterHours ?? null) : null),
      error: options.error ?? null,
    };
  };

  try {
    const classified = await deps.classifier.classify({ transcript: input.transcript });
    classification = pack.minimise ? pack.minimise(classified.classification, hits) : classified.classification;
    usage.push(classified.usage);

    const liveDeps = { orders: deps.orders ?? null, appointments: deps.appointments ?? null };
    const gate = preAnswerGate(
      classification,
      hits,
      { articleCount: input.articles.length, liveDataConnected: pack.liveDataConnected(liveDeps) },
      pack,
    );
    if (gate.escalate) return await escalate(gate.reason, null);

    if (classification.intent === "greeting_or_thanks") {
      return {
        mode: input.mode,
        classification,
        keywordFlags: hits,
        usage,
        decision: deliveryDecision(input.mode, "template"),
        reply: greetingReply(classification.language, latest),
        citations: [],
        confidence: "template",
      };
    }

    // Invariant 3: live facts are read now, or the message goes to a human. Invariant 4: only a
    // sender tied to them gets to hear anything about them. The pack decides what is needed.
    const live = await pack.liveLookup(classification, {
      ...liveDeps,
      senderHandle: input.senderHandle ?? null,
      now: input.now ?? new Date(),
    });
    if (live.kind === "escalate") return await escalate(live.reason, live.detail);
    if (live.kind === "fixed") {
      return {
        mode: input.mode,
        classification,
        keywordFlags: hits,
        usage,
        decision: deliveryDecision(input.mode, "template"),
        reply: live.reply,
        citations: [],
        confidence: "template",
        buttons: live.buttons,
      };
    }
    const order: OrderFacts | null = live.kind === "order" ? live.order : null;
    const appointments: AppointmentFacts[] | null = live.kind === "appointments" ? live.appointments : null;

    const answered = await deps.answerer.answer({
      transcript: input.transcript,
      language: classification.language,
      articles: input.articles,
      purpose: { kind: "reply" },
      order,
      appointments,
    });
    usage.push(answered.usage);
    const draft: AnswerDraft = answered.draft;

    const citationCheck = validateCitations(draft.citations, input.articles);
    const post = postAnswerGate({
      canAnswer: draft.canAnswer && draft.reply.trim().length > 0,
      confidence: draft.confidence,
      citationCheck,
      moneyCommitment: containsMoneyCommitment(draft.reply),
      hasLiveOrderFacts: order !== null || appointments !== null,
    });
    if (post.escalate) {
      return await escalate(post.reason, citationCheck.ok ? null : citationCheck.detail, { existingDraft: draft });
    }

    return {
      mode: input.mode,
      classification,
      keywordFlags: hits,
      usage,
      decision: deliveryDecision(input.mode, draft.confidence),
      reply: draft.reply.trim(),
      // A reply carrying live order facts may legitimately cite nothing; see postAnswerGate.
      citations: citationCheck.ok ? citationCheck.citations : [],
      confidence: draft.confidence,
    };
  } catch (error) {
    // Any failure means a human answers. Never fall back to a guess (invariant 1). An urgent keyword
    // hit (clinic: an emergency) still gets its own reason and fixed message.
    const message = error instanceof Error ? error.message : String(error);
    const urgent = pack.urgentFlags?.find((f) => hits.includes(f));
    if (urgent) return escalate(urgent, null, { error: message });
    return escalate("system_error", null, { error: message });
  }
}
