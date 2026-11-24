import type Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { AnthropicAnswerer, AnthropicClassifier } from "./support-models.ts";

function fakeClient(message: object) {
  const calls: Record<string, unknown>[] = [];
  const client = {
    beta: { messages: { parse: async (params: Record<string, unknown>) => (calls.push(params), message) } },
  } as unknown as Anthropic;
  return { client, calls };
}

const usage = { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 90 };

describe("AnthropicClassifier", () => {
  it("maps boolean flags to risk flags", async () => {
    const { client, calls } = fakeClient({
      model: "claude-opus-5",
      stop_reason: "end_turn",
      usage,
      parsed_output: {
        language: "roman_ur",
        intent: "refund_or_money",
        money_request: true,
        angry_or_threatening: true,
        legal_or_safety: false,
        privacy_request: false,
        payment_dispute: false,
        prompt_injection: false,
        order_specific: false,
        summary_for_staff: "Wants refund.",
        customer_wants: "Refund",
      },
    });
    const { classification, usage: u } = await new AnthropicClassifier(client).classify({
      transcript: [{ author: "customer", body: "refund do" }],
    });
    expect(classification.flags).toEqual(["money_request", "angry_or_threatening"]);
    expect(u).toEqual({ model: "claude-opus-5", inputTokens: 100, outputTokens: 5, cachedInputTokens: 90 });
    // The instructions are identical for every message, so they are cached at a tenth of the price.
    const system = (calls[0] as { system: { cache_control?: unknown }[] }).system;
    expect(system.at(-1)?.cache_control).toEqual({ type: "ephemeral" });
  });

  it.each(["refusal", "max_tokens"])("throws on stop_reason %s so the pipeline escalates", async (stop) => {
    const { client } = fakeClient({ model: "m", stop_reason: stop, usage, parsed_output: null });
    await expect(new AnthropicClassifier(client).classify({ transcript: [] })).rejects.toThrow();
  });
});

describe("AnthropicAnswerer", () => {
  it("caches the knowledge block and maps citations", async () => {
    const { client, calls } = fakeClient({
      model: "claude-opus-5",
      stop_reason: "end_turn",
      usage,
      parsed_output: { can_answer: true, reply: "Hi", citations: [{ article_id: "a", quote: "q" }], confidence: "high" },
    });
    const { draft } = await new AnthropicAnswerer(client).answer({
      transcript: [{ author: "customer", body: "x" }],
      language: "en",
      articles: [{ id: "a", version: 1, title: "T", body: "B" }],
      purpose: { kind: "reply" },
    });
    expect(draft.citations).toEqual([{ articleId: "a", quote: "q" }]);
    const system = (calls[0] as { system: { cache_control?: unknown }[] }).system;
    expect(system.at(-1)?.cache_control).toEqual({ type: "ephemeral" });
  });
});

describe("AnthropicAnswerer with live order facts", () => {
  const order = {
    reference: "#1234",
    placedAt: "2026-09-20T10:00:00.000Z",
    fulfillmentStatus: "fulfilled",
    financialStatus: "paid",
    cancelledAt: null,
    items: [{ title: "Blue kurta", quantity: 1 }],
    shipments: [{ carrier: "TCS", trackingNumber: "TRK1", trackingUrl: "https://t/1", status: "success" }],
    destination: "Lahore, Pakistan",
  };

  const answerOutput = {
    model: "claude-opus-5",
    stop_reason: "end_turn",
    usage,
    parsed_output: { can_answer: true, reply: "It shipped.", citations: [], confidence: "high" },
  };

  const baseInput = {
    transcript: [{ author: "customer" as const, body: "Where is order 1234?" }],
    language: "en" as const,
    articles: [],
    purpose: { kind: "reply" as const },
  };

  function userContent(calls: Record<string, unknown>[]): string {
    const messages = calls[0]!.messages as { role: string; content: string }[];
    return messages[0]!.content;
  }

  it("puts the order facts in the user turn", async () => {
    const { client, calls } = fakeClient(answerOutput);
    await new AnthropicAnswerer(client).answer({ ...baseInput, order });
    const content = userContent(calls);
    expect(content).toContain("<live_order_data>");
    expect(content).toContain("TRK1");
  });

  // The cached system prefix must stay identical for every message in a workspace, so
  // per-conversation data cannot go in it.
  it("keeps the order facts out of the cached system prompt", async () => {
    const { client, calls } = fakeClient(answerOutput);
    await new AnthropicAnswerer(client).answer({ ...baseInput, order });
    expect(JSON.stringify(calls[0]!.system)).not.toContain("TRK1");
  });

  it("sends no order block when there are no verified facts", async () => {
    const { client, calls } = fakeClient(answerOutput);
    await new AnthropicAnswerer(client).answer({ ...baseInput, order: null });
    expect(userContent(calls)).not.toContain("live_order_data");
  });

  it("tells the model the block is there", async () => {
    const { client, calls } = fakeClient(answerOutput);
    await new AnthropicAnswerer(client).answer({ ...baseInput, order });
    expect(userContent(calls)).toMatch(/use it for anything about their order/i);
  });
});
