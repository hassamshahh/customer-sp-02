import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import { MODELS } from "../../config/models.ts";
import { buildKnowledgeBlock } from "../../core/grounding.ts";
import { answerInstruction, answerSystemPrompt, classifierSystemPrompt, formatTranscript } from "../../core/prompts.ts";
import { DEFAULT_PACK, type IndustryPack } from "../../verticals/index.ts";
import {
  LANGUAGES,
  RISK_FLAGS,
  type AnswerInput,
  type Answerer,
  type Classification,
  type Classifier,
  type ClassifierInput,
  type ModelUsage,
  type RiskFlag,
} from "../../core/types.ts";
import { createAnthropicClient, effortOf, fallback } from "./client.ts";

// The intent enum is the pack's; the rest is the same for every industry.
const classificationSchema = (pack: IndustryPack) => z.object({
  language: z.enum(LANGUAGES),
  intent: z.enum(pack.intents),
  money_request: z.boolean(),
  angry_or_threatening: z.boolean(),
  legal_or_safety: z.boolean(),
  privacy_request: z.boolean(),
  payment_dispute: z.boolean(),
  prompt_injection: z.boolean(),
  order_specific: z.boolean(),
  // Copied from the customer's message, never invented. Used only as a lookup key.
  order_reference: z.string().nullable(),
  summary_for_staff: z.string(),
  customer_wants: z.string(),
});

const AnswerSchema = z.object({
  can_answer: z.boolean(),
  reply: z.string(),
  citations: z.array(z.object({ article_id: z.string(), quote: z.string() })),
  confidence: z.enum(["high", "medium", "low"]),
});

function defaultClient() {
  return createAnthropicClient();
}

function usageOf(message: Anthropic.Beta.BetaMessage): ModelUsage {
  const u = message.usage;
  return {
    model: message.model,
    inputTokens: u.input_tokens + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0),
    outputTokens: u.output_tokens,
    cachedInputTokens: u.cache_read_input_tokens ?? 0,
  };
}

function assertUsable(message: Anthropic.Beta.BetaMessage) {
  // Both are thrown so the pipeline escalates; neither may turn into a guessed reply.
  if (message.stop_reason === "refusal") throw new Error("Model declined the request");
  if (message.stop_reason === "max_tokens") throw new Error("Model output was cut off");
}

export class AnthropicClassifier implements Classifier {
  private readonly schema;
  private readonly systemPrompt: string;

  constructor(
    private readonly client: Anthropic = defaultClient(),
    pack: IndustryPack = DEFAULT_PACK,
  ) {
    this.schema = classificationSchema(pack);
    this.systemPrompt = classifierSystemPrompt(pack.prompts);
  }

  async classify({ transcript }: ClassifierInput) {
    const config = MODELS.supportClassifier;
    const message = await this.client.beta.messages.parse({
      ...fallback(config),
      model: config.model,
      max_tokens: config.maxOutputTokens,
      output_config: { ...effortOf(config), format: betaZodOutputFormat(this.schema) },
      // The same for every message of every workspace, so it is cached.
      system: [{ type: "text", text: this.systemPrompt, cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: `${formatTranscript(transcript)}\n\nClassify the latest customer message.` }],
    });
    assertUsable(message);
    const out = message.parsed_output;
    if (!out) throw new Error("Classifier returned no structured output");

    const flags = RISK_FLAGS.filter((f) => out[f as keyof typeof out] === true) as RiskFlag[];
    const classification: Classification = {
      language: out.language,
      intent: out.intent,
      flags,
      orderSpecific: out.order_specific,
      orderReference: out.order_reference?.trim() || null,
      summaryForStaff: out.summary_for_staff,
      customerWants: out.customer_wants,
    };
    return { classification, usage: usageOf(message) };
  }
}

export class AnthropicAnswerer implements Answerer {
  private readonly systemPrompt: string;

  constructor(
    private readonly client: Anthropic = defaultClient(),
    private readonly pack: IndustryPack = DEFAULT_PACK,
  ) {
    this.systemPrompt = answerSystemPrompt(pack.prompts);
  }

  async answer(input: AnswerInput) {
    const config = MODELS.supportAnswer;
    const message = await this.client.beta.messages.parse({
      ...fallback(config),
      model: config.model,
      max_tokens: config.maxOutputTokens,
      output_config: { ...effortOf(config), format: betaZodOutputFormat(AnswerSchema) },
      // Instructions + knowledge are identical for every message in a workspace: cache them.
      system: [
        { type: "text", text: this.systemPrompt },
        { type: "text", text: buildKnowledgeBlock(input.articles), cache_control: { type: "ephemeral" } },
      ],
      messages: [
        {
          role: "user",
          // The order block sits in the user turn, between the transcript and the instruction. It is
          // per-conversation data, so it must not go into the cached system prefix.
          content: [
            formatTranscript(input.transcript),
            input.order ? this.pack.liveDataBlock(input.order) : null,
            answerInstruction(input.language, input.purpose, input.order ? this.pack.prompts.liveDataNote : ""),
          ]
            .filter(Boolean)
            .join("\n\n"),
        },
      ],
    });
    assertUsable(message);
    const out = message.parsed_output;
    if (!out) throw new Error("Answerer returned no structured output");

    return {
      draft: {
        canAnswer: out.can_answer,
        reply: out.reply,
        citations: out.citations.map((c) => ({ articleId: c.article_id, quote: c.quote })),
        confidence: out.confidence,
      },
      usage: usageOf(message),
    };
  }
}
