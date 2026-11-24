import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import { MODELS } from "../../config/models.ts";
import {
  PermanentImportError,
  type KnowledgeStructurer,
  type SourceDocument,
  type StructuringResult,
} from "../../core/types.ts";
import { STRUCTURING_SYSTEM_PROMPT, STRUCTURING_USER_INSTRUCTION } from "../../knowledge/structuring-prompt.ts";
import { createAnthropicClient, effortOf, fallback } from "./client.ts";

const ArticlesSchema = z.object({
  articles: z.array(
    z.object({
      title: z.string(),
      sections: z.array(z.object({ heading: z.string(), body: z.string() })),
    }),
  ),
});

function escapeText(text: string) {
  return text.replace(/<\/?source_document\b/gi, "&lt;source_document");
}

function userContent(document: SourceDocument): Anthropic.Beta.BetaContentBlockParam[] {
  if (document.kind === "pdf") {
    return [
      {
        type: "document",
        source: { type: "base64", media_type: "application/pdf", data: document.pdfBase64 },
        title: document.origin.slice(0, 200),
      },
      { type: "text", text: STRUCTURING_USER_INSTRUCTION },
    ];
  }
  return [
    {
      type: "text",
      text: `<source_document>\n${escapeText(document.text)}\n</source_document>\n\n${STRUCTURING_USER_INSTRUCTION}`,
    },
  ];
}

export class AnthropicKnowledgeStructurer implements KnowledgeStructurer {
  private readonly client: Anthropic;

  constructor(client?: Anthropic) {
    this.client = client ?? createAnthropicClient();
  }

  async structure(document: SourceDocument): Promise<StructuringResult> {
    const config = MODELS.knowledgeStructuring;
    let message;
    try {
      message = await this.client.beta.messages
        .stream({
          model: config.model,
          max_tokens: config.maxOutputTokens,
          ...fallback(config),
          output_config: { ...effortOf(config), format: betaZodOutputFormat(ArticlesSchema) },
          system: STRUCTURING_SYSTEM_PROMPT,
          messages: [{ role: "user", content: userContent(document) }],
        })
        .finalMessage();
    } catch (error) {
      if (error instanceof Anthropic.BadRequestError) {
        // The client only ever sees the friendly message, so the API's own reason goes to the log.
        console.error(`Knowledge structuring rejected (${document.kind}): ${error.message}`);
        // Only an uploaded file can be the reason a request is invalid (a corrupt or oversized
        // PDF), so only then is the client told so and the retry skipped. For text and websites a
        // 400 means our own request or credentials are wrong; blaming the client's content hid a
        // misconfigured API key once already.
        if (document.kind === "pdf") {
          throw new PermanentImportError("This file couldn't be read. Try exporting it again or paste the text instead.");
        }
      }
      throw error;
    }

    if (message.stop_reason === "refusal") {
      throw new PermanentImportError("This source couldn't be processed. Try pasting the relevant text instead.");
    }
    if (message.stop_reason === "max_tokens") {
      throw new PermanentImportError("This source is too long to convert in one go. Split it into smaller parts.");
    }
    if (!message.parsed_output) throw new Error("Structured output missing from model response");

    const usage = message.usage;
    return {
      articles: message.parsed_output.articles,
      usage: {
        inputTokens:
          usage.input_tokens + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0),
        outputTokens: usage.output_tokens,
      },
    };
  }
}
