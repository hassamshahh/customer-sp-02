import { describe, expect, it } from "vitest";
import { ACTION, confirmSuggestionView, decodeValue, handoffBlocks, threadMessage, type HandoffCard } from "./blocks.ts";
import { slackTextToPlain } from "./actions.ts";

const card: HandoffCard = {
  businessName: "Zari",
  conversationId: "c1",
  decisionId: "d1",
  channel: "whatsapp",
  customerName: "Ayesha",
  reasonLabel: "Asked for a refund",
  summary: "Wants money back <!channel>",
  customerWants: "A refund",
  hasSuggestion: true,
  state: { kind: "open" },
};
const actionIds = (blocks: Record<string, unknown>[]) =>
  blocks.filter((b) => b.type === "actions").flatMap((b) => (b.elements as { action_id: string }[]).map((e) => e.action_id));

describe("handoff card", () => {
  it("shows reason, channel, summary and all three buttons while open", () => {
    const blocks = handoffBlocks(card);
    expect(actionIds(blocks)).toEqual([ACTION.takeOver, ACTION.sendSuggestion, ACTION.resolve]);
    expect(JSON.stringify(blocks)).toContain("WhatsApp");
    // Escaped: a summary can never ping the channel.
    expect(JSON.stringify(blocks)).toContain("&lt;!channel&gt;");
  });
  it("offers Send suggestion only when there is one", () => {
    expect(actionIds(handoffBlocks({ ...card, hasSuggestion: false }))).toEqual([ACTION.takeOver, ACTION.resolve]);
  });
  it("shows who took over, and no buttons once resolved", () => {
    expect(JSON.stringify(handoffBlocks({ ...card, state: { kind: "taken_over", by: "Ali" } }))).toContain("Taken over by Ali");
    expect(actionIds(handoffBlocks({ ...card, state: { kind: "taken_over", by: "Ali" } }))).not.toContain(ACTION.takeOver);
    expect(actionIds(handoffBlocks({ ...card, state: { kind: "resolved", by: "Ali" } }))).toEqual([]);
  });
  it("carries the conversation and decision in the button value", () => {
    const value = (handoffBlocks(card).find((b) => b.type === "actions")!.elements as { value: string }[])[0]!.value;
    expect(decodeValue(value)).toEqual({ c: "c1", d: "d1" });
    expect(decodeValue("junk")).toBeNull();
  });
});

describe("thread messages", () => {
  it("labels the author and posts the words as plain text", () => {
    const m = threadMessage("customer", "<!here> hello");
    expect(m.text).toBe("Customer: &lt;!here&gt; hello");
    expect(m.blocks[1]).toEqual({ type: "section", text: { type: "plain_text", text: "<!here> hello", emoji: false } });
  });
});

describe("confirm modal", () => {
  it("says plainly when the suggestion commits to money", () => {
    const view = confirmSuggestionView({ conversationId: "c", decisionId: "d", suggestion: "We will refund you", warnings: ["unverified"], moneyCommitment: true, messageChannel: "C1", messageTs: "1" });
    expect(JSON.stringify(view)).toContain("commits to money");
    expect(JSON.stringify(view)).toContain("Warning: unverified");
  });
});

describe("slackTextToPlain", () => {
  it("turns Slack markup into what a customer should read", () => {
    expect(slackTextToPlain("Track it at <https://t.co/x|this link> &amp; thanks <@U123>")).toBe("Track it at this link (https://t.co/x) & thanks");
  });
});
