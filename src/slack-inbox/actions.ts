import type pg from "pg";
import { z } from "zod";
import type { SlackApi } from "../core/types.ts";
import { containsMoneyCommitment } from "../core/risk-keywords.ts";
import { dispatchPendingOutbound, type Senders } from "../channels/dispatch.ts";
import { alertFailedDeliveries } from "../alerts/failed-delivery.ts";
import type { NotifyDeps } from "../alerts/notify-staff.ts";
import { ACTION, VIEW, confirmSuggestionView, decodeValue, feedBlocks, handoffBlocks, handoffText, mrkdwnEscape, type HandoffCard } from "./blocks.ts";
import { cardFor, mirrorMessages, type Inbox } from "./inbox.ts";
import {
  claimPost,
  conversationForThread,
  decisionCard,
  inboxConversation,
  insertHumanReply,
  recordStaffAction,
  resolveConversation,
  takeOver,
  type InboxConversation,
} from "./store.ts";

// What staff do from Slack: buttons on a handoff card, the suggestion confirm modal, and replies
// typed in a conversation's thread. Every one is audited with the Slack user (invariant 6). Sending
// to the customer is always a person's decision here (invariant 2: money is never autonomous).

export type ActionDeps = { db: pg.Pool; inbox: Inbox; senders: Senders; notify?: NotifyDeps | null };

// Slack payloads (validated; anything else is ignored).
export const BlockActionsPayload = z
  .object({
    type: z.literal("block_actions"),
    user: z.object({ id: z.string() }).loose(),
    trigger_id: z.string().optional(),
    container: z.object({ channel_id: z.string().optional(), message_ts: z.string().optional() }).loose().optional(),
    channel: z.object({ id: z.string() }).loose().optional(),
    message: z.object({ ts: z.string(), thread_ts: z.string().optional() }).loose().optional(),
    actions: z.array(z.object({ action_id: z.string(), value: z.string().optional() }).loose()).min(1),
  })
  .loose();
export type BlockActions = z.infer<typeof BlockActionsPayload>;

export const ViewSubmissionPayload = z
  .object({
    type: z.literal("view_submission"),
    user: z.object({ id: z.string() }).loose(),
    view: z.object({ callback_id: z.string(), private_metadata: z.string().default("") }).loose(),
  })
  .loose();
export type ViewSubmission = z.infer<typeof ViewSubmissionPayload>;

export const ThreadMessageEvent = z
  .object({
    type: z.literal("message"),
    channel: z.string(),
    user: z.string(),
    text: z.string().default(""),
    ts: z.string(),
    thread_ts: z.string(),
  })
  .loose();
export type ThreadMessage = z.infer<typeof ThreadMessageEvent>;

// A thread message starting with this is a note for colleagues, never sent to the customer.
export const INTERNAL_NOTE_PREFIX = "//";

// Slack's message markup to the plain text a customer should receive.
export function slackTextToPlain(text: string): string {
  return text
    .replace(/<(https?:[^|>]+)\|([^>]+)>/g, "$2 ($1)")
    .replace(/<(https?:[^>]+)>/g, "$1")
    .replace(/<mailto:([^|>]+)\|([^>]+)>/g, "$2")
    .replace(/<@[A-Z0-9]+>/g, "")
    .replace(/<!(here|channel|everyone)>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .trim();
}

function clickedMessage(p: BlockActions): { channel: string; ts: string } | null {
  const channel = p.container?.channel_id ?? p.channel?.id;
  const ts = p.container?.message_ts ?? p.message?.ts;
  return channel && ts ? { channel, ts } : null;
}

// Redraw the conversation's cards (handoff parent and live-feed parent) to show its state.
async function refreshCards(deps: ActionDeps, conversation: InboxConversation, state: HandoffCard["state"]): Promise<void> {
  const { db, inbox } = deps;
  if (conversation.slack_channel_id && conversation.slack_thread_ts) {
    const decision = conversation.slack_thread_decision_id ? await decisionCard(db, conversation.slack_thread_decision_id) : null;
    const card = { ...cardFor(conversation, decision, inbox.settings), state };
    await inbox.slack.updateMessage({ channel: conversation.slack_channel_id, ts: conversation.slack_thread_ts, text: handoffText(card), blocks: handoffBlocks(card) });
  }
  if (conversation.slack_feed_channel_id && conversation.slack_feed_ts) {
    await inbox.slack.updateMessage({
      channel: conversation.slack_feed_channel_id,
      ts: conversation.slack_feed_ts,
      text: "Conversation",
      blocks: feedBlocks({
        conversationId: conversation.id,
        channel: conversation.channel,
        customerName: conversation.customer_name,
        takenOverBy: state.kind === "taken_over" ? state.by : null,
      }),
    });
  }
}

// Where to post notes about a conversation: its handoff thread, else its feed thread.
function noteThread(c: InboxConversation): { channel: string; ts: string } | null {
  if (c.slack_channel_id && c.slack_thread_ts) return { channel: c.slack_channel_id, ts: c.slack_thread_ts };
  if (c.slack_feed_channel_id && c.slack_feed_ts) return { channel: c.slack_feed_channel_id, ts: c.slack_feed_ts };
  return null;
}

async function note(deps: ActionDeps, where: { channel: string; ts: string } | null, text: string): Promise<void> {
  if (where) await deps.inbox.slack.postMessage({ channel: where.channel, threadTs: where.ts, text });
}

async function ensureTakenOver(deps: ActionDeps, conversation: InboxConversation, userId: string, userName: string): Promise<InboxConversation> {
  if (conversation.taken_over_by) return conversation;
  if (await takeOver(deps.db, conversation.id, userId, userName)) {
    await recordStaffAction(deps.db, { conversationId: conversation.id, userId, userName, action: "take_over", detail: { implicit: true } });
  }
  const fresh = (await inboxConversation(deps.db, conversation.id)) ?? conversation;
  await refreshCards(deps, fresh, { kind: "taken_over", by: fresh.taken_over_name ?? userName });
  return fresh;
}

export type SendResult = { messageId: string | null; result: "delivered" | "failed" | "deferred" | "duplicate"; detail?: string };

// A person's message to the customer, through the normal dispatch (author 'human'). A refused send
// is explained in the thread, and staff are alerted through the failed-delivery path.
async function sendAsHuman(
  deps: ActionDeps,
  input: { conversation: InboxConversation; body: string; slackSourceTs: string | null; userId: string; userName: string; action: string; detail?: Record<string, unknown>; postedIn?: string },
): Promise<SendResult> {
  const { db } = deps;
  const conversation = await ensureTakenOver(deps, input.conversation, input.userId, input.userName);
  const messageId = await insertHumanReply(db, { conversationId: conversation.id, channel: conversation.channel, body: input.body, slackSourceTs: input.slackSourceTs });
  if (!messageId) return { messageId: null, result: "duplicate" };
  // Typed in this thread already: don't post it back into the same thread.
  if (input.postedIn) await claimPost(db, messageId, input.postedIn);
  await recordStaffAction(db, { conversationId: conversation.id, userId: input.userId, userName: input.userName, action: input.action, detail: { messageId, ...input.detail } });

  const outcomes = await dispatchPendingOutbound(db, conversation.id, deps.senders);
  const mine = outcomes.find((o) => o.messageId === messageId) ?? { messageId, result: "deferred" as const, detail: "no sender for this channel yet" };
  const where = noteThread(conversation);
  if (mine.result === "failed") {
    const detail = mine.detail ?? "";
    if (detail.startsWith("outside_service_window")) {
      await note(
        deps,
        where,
        ":warning: Not sent: it has been more than 24 hours since the customer last wrote, so WhatsApp only allows an approved template message now. Contact the customer another way, or wait for them to write again.",
      );
    } else {
      await note(deps, where, `:warning: Not sent to the customer: ${mrkdwnEscape(detail.slice(0, 300))}`);
    }
    if (deps.notify !== null) await alertFailedDeliveries(db, deps.notify ?? {}, { conversationId: conversation.id, slack: deps.inbox.slack });
  } else if (mine.result === "deferred") {
    await note(deps, where, `Queued, not sent yet (${mrkdwnEscape(mine.detail ?? "will retry")}). It is retried automatically.`);
  }
  await mirrorMessages(db, deps.inbox, conversation.id, [messageId]);
  return { messageId, result: mine.result, detail: mine.detail };
}

// Take over / Resolve (Send suggestion opens a modal; see openSuggestionModal).
export async function handleBlockAction(deps: ActionDeps, payload: BlockActions): Promise<{ handled: string }> {
  const action = payload.actions[0]!;
  const value = decodeValue(action.value);
  if (!value) return { handled: "ignored" };
  const conversation = await inboxConversation(deps.db, value.c);
  if (!conversation) return { handled: "unknown_conversation" };
  const userId = payload.user.id;
  const userName = await deps.inbox.slack.userName(userId);

  if (action.action_id === ACTION.takeOver) {
    const took = await takeOver(deps.db, conversation.id, userId, userName);
    const fresh = (await inboxConversation(deps.db, conversation.id)) ?? conversation;
    await recordStaffAction(deps.db, { conversationId: conversation.id, userId, userName, action: took ? "take_over" : "take_over_already_taken", detail: { by: fresh.taken_over_name } });
    await refreshCards(deps, fresh, { kind: "taken_over", by: fresh.taken_over_name ?? userName });
    if (!took) {
      const where = clickedMessage(payload);
      if (where) await deps.inbox.slack.postEphemeral({ channel: where.channel, user: userId, text: `Already taken over by ${mrkdwnEscape(fresh.taken_over_name ?? "someone")}.` });
    }
    return { handled: "take_over" };
  }
  if (action.action_id === ACTION.resolve) {
    await resolveConversation(deps.db, conversation.id);
    await recordStaffAction(deps.db, { conversationId: conversation.id, userId, userName, action: "resolve" });
    await refreshCards(deps, conversation, { kind: "resolved", by: userName });
    await note(deps, noteThread(conversation), `Resolved by ${mrkdwnEscape(userName)}. The assistant answers this customer again.`);
    return { handled: "resolve" };
  }
  return { handled: "ignored" };
}

// Send suggestion: Slack requires the modal within 3 seconds of the click, so the webhook calls this
// directly (trigger_id), and the actual send happens on submit, in the background task.
export async function openSuggestionModal(db: pg.Pool, slack: SlackApi, payload: BlockActions): Promise<{ opened: boolean }> {
  const value = decodeValue(payload.actions[0]?.value);
  if (!value?.d || !payload.trigger_id) return { opened: false };
  const card = await decisionCard(db, value.d);
  const where = clickedMessage(payload);
  if (!card?.suggestion?.trim() || !where) return { opened: false };
  await slack.openView(
    payload.trigger_id,
    confirmSuggestionView({
      conversationId: value.c,
      decisionId: value.d,
      suggestion: card.suggestion,
      warnings: card.warnings,
      moneyCommitment: containsMoneyCommitment(card.suggestion),
      messageChannel: where.channel,
      messageTs: where.ts,
    }),
  );
  return { opened: true };
}

const SuggestionMetadata = z.object({ c: z.string(), d: z.string(), ch: z.string(), ts: z.string() });

export async function confirmSuggestion(deps: ActionDeps, payload: ViewSubmission): Promise<SendResult | { result: "ignored" }> {
  if (payload.view.callback_id !== VIEW.sendSuggestion) return { result: "ignored" };
  let meta: z.infer<typeof SuggestionMetadata>;
  try {
    meta = SuggestionMetadata.parse(JSON.parse(payload.view.private_metadata));
  } catch {
    return { result: "ignored" };
  }
  const conversation = await inboxConversation(deps.db, meta.c);
  // Read back from the audit row, never from the modal: what is sent is exactly what was reviewed.
  const card = await decisionCard(deps.db, meta.d);
  if (!conversation || !card?.suggestion?.trim()) return { result: "ignored" };
  const userId = payload.user.id;
  const userName = await deps.inbox.slack.userName(userId);
  return sendAsHuman(deps, {
    conversation,
    body: card.suggestion,
    slackSourceTs: null,
    userId,
    userName,
    action: "send_suggestion",
    detail: { decisionId: meta.d, moneyCommitment: containsMoneyCommitment(card.suggestion), warnings: card.warnings },
  });
}

// A reply typed in a conversation's thread goes to the customer, as written by that person.
export async function relayStaffReply(deps: ActionDeps, event: ThreadMessage): Promise<SendResult | { result: "ignored"; reason: string }> {
  const text = slackTextToPlain(event.text);
  if (!text) return { result: "ignored", reason: "empty" };
  if (event.text.trim().startsWith(INTERNAL_NOTE_PREFIX)) return { result: "ignored", reason: "internal_note" };
  const conversation = await conversationForThread(deps.db, event.channel, event.thread_ts);
  if (!conversation) return { result: "ignored", reason: "untracked_thread" };
  const userName = await deps.inbox.slack.userName(event.user);
  return sendAsHuman(deps, {
    conversation,
    body: text,
    slackSourceTs: event.ts,
    userId: event.user,
    userName,
    action: "reply",
    postedIn: event.channel,
  });
}
