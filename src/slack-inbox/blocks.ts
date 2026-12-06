import type { SlackBlock, SlackView } from "../core/types.ts";

// Block Kit for the Slack inbox. Pure, so what staff see is tested. Text from customers and the AI
// is posted as plain_text (or escaped mrkdwn), so a message can never mention @channel or fake a link.

export const ACTION = {
  takeOver: "inbox_take_over",
  sendSuggestion: "inbox_send_suggestion",
  resolve: "inbox_resolve",
} as const;
export const VIEW = { sendSuggestion: "inbox_confirm_suggestion" } as const;

// What a button carries: which conversation, and which decision's suggestion.
export type ButtonValue = { c: string; d: string | null };
export const encodeValue = (v: ButtonValue) => JSON.stringify(v);
export function decodeValue(raw: string | undefined): ButtonValue | null {
  try {
    const v = JSON.parse(raw ?? "") as Partial<ButtonValue>;
    return typeof v.c === "string" ? { c: v.c, d: typeof v.d === "string" ? v.d : null } : null;
  } catch {
    return null;
  }
}

export function mrkdwnEscape(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const MAX_TEXT = 2900; // Slack section text limit is 3000.
export const clip = (text: string, max = MAX_TEXT) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export type HandoffCard = {
  businessName: string;
  conversationId: string;
  decisionId: string | null;
  channel: string;
  customerName: string | null;
  reasonLabel: string;
  summary: string | null;
  customerWants: string | null;
  hasSuggestion: boolean;
  state: { kind: "open" } | { kind: "taken_over"; by: string } | { kind: "resolved"; by: string };
};

const CHANNEL_NAME: Record<string, string> = { whatsapp: "WhatsApp", email: "Email", test_chat: "Test chat" };

// An urgent reason (clinic: a possible emergency) notifies everyone active in the channel.
export function handoffText(card: HandoffCard): string {
  const text = mrkdwnEscape(`${card.businessName}: a conversation needs a person (${card.reasonLabel})`);
  return card.reasonLabel.startsWith("URGENT") ? `<!here> ${text}` : text;
}

export function handoffBlocks(card: HandoffCard): SlackBlock[] {
  const value = encodeValue({ c: card.conversationId, d: card.decisionId });
  const fields = [
    { type: "mrkdwn", text: `*Why*\n${mrkdwnEscape(card.reasonLabel)}` },
    { type: "mrkdwn", text: `*Channel*\n${CHANNEL_NAME[card.channel] ?? card.channel}${card.customerName ? ` · ${mrkdwnEscape(card.customerName)}` : ""}` },
  ];
  const blocks: SlackBlock[] = [
    { type: "header", text: { type: "plain_text", text: clip(`${card.businessName}: needs a person`, 150) } },
    { type: "section", fields },
  ];
  if (card.customerWants) blocks.push({ type: "section", text: { type: "mrkdwn", text: `*Customer wants*\n${mrkdwnEscape(clip(card.customerWants))}` } });
  if (card.summary) blocks.push({ type: "section", text: { type: "mrkdwn", text: `*AI summary*\n${mrkdwnEscape(clip(card.summary))}` } });
  const status =
    card.state.kind === "open"
      ? "Open: nobody has taken it yet. Reply in this thread to answer the customer."
      : card.state.kind === "taken_over"
        ? `Taken over by ${mrkdwnEscape(card.state.by)}: the assistant is paused on this conversation.`
        : `Resolved by ${mrkdwnEscape(card.state.by)}.`;
  blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: status }] });
  if (card.state.kind !== "resolved") {
    const buttons: SlackBlock[] = [];
    if (card.state.kind === "open") buttons.push({ type: "button", action_id: ACTION.takeOver, text: { type: "plain_text", text: "Take over" }, style: "primary", value });
    if (card.hasSuggestion) buttons.push({ type: "button", action_id: ACTION.sendSuggestion, text: { type: "plain_text", text: "Send suggestion" }, value });
    buttons.push({ type: "button", action_id: ACTION.resolve, text: { type: "plain_text", text: "Resolve" }, value });
    blocks.push({ type: "actions", elements: buttons });
  }
  return blocks;
}

// The parent of a conversation's thread in the live feed (slackInbox.mirrorAll).
export function feedBlocks(input: { conversationId: string; channel: string; customerName: string | null; takenOverBy: string | null }): SlackBlock[] {
  const who = `${CHANNEL_NAME[input.channel] ?? input.channel}${input.customerName ? ` · ${mrkdwnEscape(input.customerName)}` : ""}`;
  const blocks: SlackBlock[] = [{ type: "section", text: { type: "mrkdwn", text: `*Conversation* · ${who}` } }];
  if (input.takenOverBy) blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: `Taken over by ${mrkdwnEscape(input.takenOverBy)}` }] });
  else {
    blocks.push({
      type: "actions",
      elements: [
        { type: "button", action_id: ACTION.takeOver, text: { type: "plain_text", text: "Take over" }, value: encodeValue({ c: input.conversationId, d: null }) },
      ],
    });
  }
  return blocks;
}

const LABEL: Record<string, string> = { customer: "Customer", ai: "AI", human: "Staff" };

// One message in a thread: who wrote it, then their words as plain text.
export function threadMessage(author: "customer" | "ai" | "human", body: string, note?: string): { text: string; blocks: SlackBlock[] } {
  const label = `${LABEL[author] ?? author}${note ? ` (${note})` : ""}`;
  return {
    text: mrkdwnEscape(`${label}: ${clip(body, 200)}`),
    blocks: [
      { type: "context", elements: [{ type: "mrkdwn", text: `*${label}*` }] },
      { type: "section", text: { type: "plain_text", text: clip(body || "(empty)"), emoji: false } },
    ],
  };
}

// The recent conversation, posted once when the thread opens.
export function transcriptMessage(messages: { author: "customer" | "ai" | "human"; body: string }[]): { text: string; blocks: SlackBlock[] } {
  const lines = messages.map((m) => `${LABEL[m.author] ?? m.author}: ${m.body}`);
  const body = clip(`Recent conversation:\n${lines.join("\n")}`);
  return { text: "Recent conversation", blocks: [{ type: "section", text: { type: "plain_text", text: body, emoji: false } }] };
}

export function confirmSuggestionView(input: {
  conversationId: string;
  decisionId: string;
  suggestion: string;
  warnings: string[];
  moneyCommitment: boolean;
  messageChannel: string;
  messageTs: string;
}): SlackView {
  const blocks: SlackBlock[] = [];
  if (input.moneyCommitment) {
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: ":warning: *This reply commits to money* (a refund, discount, compensation or cancellation). Only send it if you have decided that yourself." },
    });
  }
  blocks.push({ type: "section", text: { type: "plain_text", text: clip(input.suggestion), emoji: false } });
  for (const w of input.warnings) blocks.push({ type: "context", elements: [{ type: "plain_text", text: clip(`Warning: ${w}`, 2000), emoji: false }] });
  return {
    type: "modal",
    callback_id: VIEW.sendSuggestion,
    private_metadata: JSON.stringify({ c: input.conversationId, d: input.decisionId, ch: input.messageChannel, ts: input.messageTs }),
    title: { type: "plain_text", text: "Send suggestion" },
    submit: { type: "plain_text", text: "Send to customer" },
    close: { type: "plain_text", text: "Cancel" },
    blocks,
  };
}
