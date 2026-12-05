import type pg from "pg";
import type { Queryable } from "../db/client.ts";
import { ESCALATION_LABEL, type EscalationReason } from "../core/policy.ts";

// Database side of the Slack inbox: threads per conversation, posts already made, staff actions.

export type InboxConversation = {
  id: string;
  channel: string;
  customer_name: string | null;
  customer_handle: string | null;
  status: string;
  slack_channel_id: string | null;
  slack_thread_ts: string | null;
  slack_thread_decision_id: string | null;
  slack_feed_channel_id: string | null;
  slack_feed_ts: string | null;
  taken_over_by: string | null;
  taken_over_name: string | null;
};

const COLUMNS =
  "id, channel, customer_name, customer_handle, status, slack_channel_id, slack_thread_ts, slack_thread_decision_id, slack_feed_channel_id, slack_feed_ts, taken_over_by, taken_over_name";

export async function inboxConversation(db: Queryable, id: string): Promise<InboxConversation | null> {
  const { rows } = await db.query<InboxConversation>(`select ${COLUMNS} from conversations where id = $1`, [id]);
  return rows[0] ?? null;
}

// The conversation a Slack thread belongs to: its handoff thread or its live-feed thread.
export async function conversationForThread(db: Queryable, channelId: string, threadTs: string): Promise<InboxConversation | null> {
  const { rows } = await db.query<InboxConversation>(
    `select ${COLUMNS} from conversations where (slack_channel_id = $1 and slack_thread_ts = $2) or (slack_feed_channel_id = $1 and slack_feed_ts = $2) limit 1`,
    [channelId, threadTs],
  );
  return rows[0] ?? null;
}

export async function setHandoffThread(db: Queryable, conversationId: string, channelId: string, ts: string, decisionId: string): Promise<void> {
  await db.query("update conversations set slack_channel_id = $2, slack_thread_ts = $3, slack_thread_decision_id = $4 where id = $1", [
    conversationId,
    channelId,
    ts,
    decisionId,
  ]);
}

export async function setFeedThread(db: Queryable, conversationId: string, channelId: string, ts: string): Promise<void> {
  await db.query("update conversations set slack_feed_channel_id = $2, slack_feed_ts = $3 where id = $1", [conversationId, channelId, ts]);
}

// Claim a message for one Slack channel before posting it: true the first time only, so a retried
// job never posts the same message twice. release() undoes a claim whose post failed.
export async function claimPost(db: Queryable, messageId: string, channelId: string): Promise<boolean> {
  const { rowCount } = await db.query(
    "insert into slack_posts (message_id, channel_id) values ($1, $2) on conflict do nothing",
    [messageId, channelId],
  );
  return rowCount === 1;
}
export async function markPosted(db: Queryable, messageId: string, channelId: string, ts: string): Promise<void> {
  await db.query("update slack_posts set ts = $3 where message_id = $1 and channel_id = $2", [messageId, channelId, ts]);
}
export async function releasePost(db: Queryable, messageId: string, channelId: string): Promise<void> {
  await db.query("delete from slack_posts where message_id = $1 and channel_id = $2", [messageId, channelId]);
}

export async function recordStaffAction(
  db: Queryable,
  input: { conversationId: string | null; userId: string; userName: string | null; action: string; detail?: Record<string, unknown> },
): Promise<void> {
  await db.query(
    "insert into staff_actions (conversation_id, slack_user_id, slack_user_name, action, detail) values ($1, $2, $3, $4, $5)",
    [input.conversationId, input.userId, input.userName, input.action, JSON.stringify(input.detail ?? {})],
  );
}

// "Until resolved": a date far enough away that the pause never lapses on its own. A real date (not
// 'infinity') so every reader that formats paused_until keeps working.
export const UNTIL_RESOLVED = new Date("9999-12-31T00:00:00Z");

export async function takeOver(db: Queryable, conversationId: string, userId: string, userName: string): Promise<boolean> {
  const { rowCount } = await db.query(
    "update conversations set paused_until = $2, status = 'needs_human', taken_over_by = $3, taken_over_name = $4" +
      " where id = $1 and taken_over_by is null",
    [conversationId, UNTIL_RESOLVED, userId, userName],
  );
  return rowCount === 1;
}

export async function resolveConversation(db: Queryable, conversationId: string): Promise<void> {
  await db.query(
    "update conversations set paused_until = null, status = 'resolved', taken_over_by = null, taken_over_name = null where id = $1",
    [conversationId],
  );
}

// A reply written by a person in Slack, stored as a pending human message for dispatch. Returns
// null when this Slack message was already relayed (slack_source_ts is unique).
export async function insertHumanReply(
  db: pg.Pool,
  input: { conversationId: string; channel: string; body: string; slackSourceTs: string | null },
): Promise<string | null> {
  const { rows } = await db.query<{ id: string }>(
    "insert into messages (conversation_id, channel, direction, author, body, delivery_status, slack_source_ts)" +
      " values ($1, $2, 'outbound', 'human', $3, 'pending', $4)" +
      " on conflict (slack_source_ts) where slack_source_ts is not null do nothing returning id",
    [input.conversationId, input.channel, input.body, input.slackSourceTs],
  );
  if (rows[0]) await db.query("update conversations set last_message_at = now() where id = $1", [input.conversationId]);
  return rows[0]?.id ?? null;
}

// What a handoff card shows, read back from the audit row (so a button press re-renders it exactly).
export type DecisionCard = {
  decisionId: string;
  reasonLabel: string;
  summary: string | null;
  customerWants: string | null;
  suggestion: string | null;
  warnings: string[];
};

export async function decisionCard(db: Queryable, decisionId: string): Promise<DecisionCard | null> {
  const { rows } = await db.query<{
    id: string;
    decision: string;
    escalation_reason: string | null;
    summary: { summary?: string; customerWants?: string } | null;
    suggestion_text: string | null;
    suggestion_warnings: string[];
    reply_text: string | null;
  }>("select id, decision, escalation_reason, summary, suggestion_text, suggestion_warnings, reply_text from decisions where id = $1", [decisionId]);
  const r = rows[0];
  if (!r) return null;
  const draft = r.decision === "draft";
  return {
    decisionId: r.id,
    reasonLabel: draft
      ? "A draft reply is ready for review (shadow mode)"
      : (ESCALATION_LABEL[r.escalation_reason as EscalationReason] ?? r.escalation_reason ?? "needs a person"),
    summary: r.summary?.summary ?? null,
    customerWants: r.summary?.customerWants ?? null,
    // A shadow-mode draft is itself the suggestion.
    suggestion: draft ? r.reply_text : r.suggestion_text,
    warnings: r.suggestion_warnings ?? [],
  };
}

export async function recentMessages(db: Queryable, conversationId: string, limit = 20): Promise<{ id: string; author: "customer" | "ai" | "human"; body: string }[]> {
  const { rows } = await db.query<{ id: string; author: "customer" | "ai" | "human"; body: string }>(
    "select id, author, body from messages where conversation_id = $1 order by created_at desc limit $2",
    [conversationId, limit],
  );
  return rows.reverse();
}
