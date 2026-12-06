import type pg from "pg";
import type { SlackApi } from "../core/types.ts";
import type { ClientConfig } from "../config/client.ts";
import { clientConfig } from "../../client/config.ts";
import { env } from "../config/env.ts";
import { getEnabledModules } from "../db/settings.ts";
import { SlackWebApi } from "../integrations/slack/client.ts";
import { feedBlocks, handoffBlocks, handoffText, threadMessage, transcriptMessage, type HandoffCard } from "./blocks.ts";
import {
  claimPost,
  decisionCard,
  inboxConversation,
  markPosted,
  recentMessages,
  releasePost,
  setFeedThread,
  setHandoffThread,
  type InboxConversation,
} from "./store.ts";

// The Slack inbox (module slack_inbox). The team sees what customers write (decided by Sam): a
// handed-off conversation gets a thread in the inbox channel that starts with the recent transcript,
// and every later customer message and reply is posted into it. With mirrorAll, every conversation
// also has a live thread in the feed channel. Nothing here may block or fail a customer reply:
// callers catch, and record what failed.

// minimal (clinic pack): the parent card shows the reason only, never the AI summary or what the
// patient wants, so no clinical content sits in a channel's message list (the thread still has the
// transcript, as for every handoff).
export type InboxSettings = NonNullable<ClientConfig["slackInbox"]> & { businessName: string; minimal?: boolean };

export type Inbox = { slack: SlackApi; settings: InboxSettings };

// The inbox, when the module is built in, switched on, configured, and has a Slack token.
export async function activeInbox(
  db: pg.Pool,
  slack: SlackApi | null | undefined,
  config: Pick<ClientConfig, "modules" | "slackInbox" | "businessName"> & Partial<Pick<ClientConfig, "industry">> = clientConfig,
): Promise<Inbox | null> {
  if (!config.modules.includes("slack_inbox") || !config.slackInbox) return null;
  if (!(await getEnabledModules(db)).includes("slack_inbox")) return null;
  const api = slack === undefined ? liveSlack() : slack;
  if (!api) return null;
  return { slack: api, settings: { ...config.slackInbox, businessName: config.businessName, minimal: config.industry === "clinic" } };
}

export function liveSlack(): SlackApi | null {
  const token = env().SLACK_BOT_TOKEN;
  return token ? new SlackWebApi(token) : null;
}

// Post one stored message into a thread, at most once.
async function postOnce(db: pg.Pool, slack: SlackApi, input: { messageId: string; channel: string; threadTs: string; author: "customer" | "ai" | "human"; body: string; note?: string }) {
  if (!(await claimPost(db, input.messageId, input.channel))) return;
  try {
    const m = threadMessage(input.author, input.body, input.note);
    const posted = await slack.postMessage({ channel: input.channel, threadTs: input.threadTs, text: m.text, blocks: m.blocks });
    await markPosted(db, input.messageId, input.channel, posted.ts);
  } catch (error) {
    await releasePost(db, input.messageId, input.channel);
    throw error;
  }
}

async function ensureFeedThread(db: pg.Pool, inbox: Inbox, conversation: InboxConversation): Promise<{ channel: string; ts: string } | null> {
  const feed = inbox.settings.mirrorAll ? inbox.settings.feedChannelId : undefined;
  if (!feed) return null;
  if (conversation.slack_feed_ts && conversation.slack_feed_channel_id) return { channel: conversation.slack_feed_channel_id, ts: conversation.slack_feed_ts };
  const posted = await inbox.slack.postMessage({
    channel: feed,
    text: `New conversation (${conversation.channel})`,
    blocks: feedBlocks({ conversationId: conversation.id, channel: conversation.channel, customerName: conversation.customer_name, takenOverBy: conversation.taken_over_name }),
  });
  await setFeedThread(db, conversation.id, posted.channel, posted.ts);
  return { channel: posted.channel, ts: posted.ts };
}

// A message (customer, AI or staff) into every thread the conversation has. Attachments arrive as a
// labelled placeholder body ("[image]"); the media itself stays with WhatsApp (its URL needs our
// access token, so it is not linked or re-uploaded).
export async function mirrorMessages(db: pg.Pool, inbox: Inbox, conversationId: string, messageIds?: string[]): Promise<void> {
  const conversation = await inboxConversation(db, conversationId);
  if (!conversation) return;
  const feed = await ensureFeedThread(db, inbox, conversation);
  const threads = [
    conversation.slack_thread_ts && conversation.slack_channel_id ? { channel: conversation.slack_channel_id, ts: conversation.slack_thread_ts } : null,
    feed,
  ].filter((t): t is { channel: string; ts: string } => t !== null);
  if (!threads.length) return;
  const { rows } = await db.query<{ id: string; author: "customer" | "ai" | "human"; body: string; human_reason: string | null; delivery_status: string | null }>(
    "select id, author, body, human_reason, delivery_status from messages where conversation_id = $1" +
      " and ($2::uuid[] is null or id = any($2::uuid[]))" +
      " and (direction = 'inbound' or delivery_status in ('delivered', 'failed'))" +
      " and created_at > now() - interval '1 day' order by created_at",
    [conversationId, messageIds ?? null],
  );
  for (const m of rows) {
    const note = m.human_reason === "unreadable_message" ? "attachment, open it in WhatsApp" : m.delivery_status === "failed" ? "not delivered" : undefined;
    for (const t of threads) await postOnce(db, inbox.slack, { messageId: m.id, channel: t.channel, threadTs: t.ts, author: m.author, body: m.body, note });
  }
}

export function cardFor(
  conversation: InboxConversation,
  decision: Awaited<ReturnType<typeof decisionCard>>,
  settings: Pick<InboxSettings, "businessName" | "minimal">,
): HandoffCard {
  const minimal = settings.minimal === true;
  return {
    businessName: settings.businessName,
    conversationId: conversation.id,
    decisionId: decision?.decisionId ?? null,
    channel: conversation.channel,
    customerName: conversation.customer_name,
    reasonLabel: decision?.reasonLabel ?? "needs a person",
    summary: minimal ? null : (decision?.summary ?? null),
    customerWants: minimal ? null : (decision?.customerWants ?? null),
    hasSuggestion: Boolean(decision?.suggestion?.trim()),
    state: conversation.taken_over_name ? { kind: "taken_over", by: conversation.taken_over_name } : { kind: "open" },
  };
}

// A handoff: open the conversation's thread in the inbox channel (parent card + recent transcript),
// or, if it already has one, post the new handoff card into it. Returns where it was posted.
export async function postHandoff(db: pg.Pool, inbox: Inbox, input: { conversationId: string; decisionId: string }): Promise<{ channel: string; ts: string }> {
  const conversation = await inboxConversation(db, input.conversationId);
  if (!conversation) throw new Error(`conversation ${input.conversationId} not found`);
  const card = cardFor(conversation, await decisionCard(db, input.decisionId), inbox.settings);
  const blocks = handoffBlocks(card);
  const text = handoffText(card);

  if (conversation.slack_thread_ts && conversation.slack_channel_id) {
    const posted = await inbox.slack.postMessage({ channel: conversation.slack_channel_id, threadTs: conversation.slack_thread_ts, text, blocks });
    await mirrorMessages(db, inbox, conversation.id);
    return posted;
  }

  const parent = await inbox.slack.postMessage({ channel: inbox.settings.channelId, text, blocks });
  await setHandoffThread(db, conversation.id, parent.channel, parent.ts, input.decisionId);
  // The thread starts with what was said so far; those messages count as posted to this channel.
  const recent = await recentMessages(db, conversation.id);
  if (recent.length) {
    await inbox.slack.postMessage({ channel: parent.channel, threadTs: parent.ts, ...transcriptMessage(recent) });
    for (const m of recent) await claimPost(db, m.id, parent.channel);
  }
  return parent;
}
