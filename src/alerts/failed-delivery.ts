import type pg from "pg";
import { clientConfig } from "../../client/config.ts";
import { buildStaffAlertFor } from "./team.ts";
import { alertRecord, notifyStaff, reachedStaff, staffAlertLink, type NotifyDeps, type NotifyResult } from "./notify-staff.ts";
import type { SlackApi } from "../core/types.ts";

// The conversation's own Slack inbox thread, when it has one, so the alert opens it directly.
async function conversationLink(db: pg.Pool, slack: SlackApi | null | undefined, conversationId: string): Promise<string> {
  if (!slack) return staffAlertLink();
  try {
    const { rows } = await db.query<{ slack_channel_id: string | null; slack_thread_ts: string | null }>(
      "select slack_channel_id, slack_thread_ts from conversations where id = $1",
      [conversationId],
    );
    const c = rows[0];
    if (c?.slack_channel_id && c.slack_thread_ts) return await slack.permalink(c.slack_channel_id, c.slack_thread_ts);
  } catch (error) {
    console.error("[failed-delivery] no thread link:", (error as Error).message);
  }
  return staffAlertLink();
}

// Invariant 7: a reply that will never reach the customer means the customer is waiting on a
// person, so staff are told, once per failed reply. Covers every way a reply fails: refused at send
// time (dispatch), reported failed later by WhatsApp (status webhook), given up on, or interrupted
// mid-send (sweep). The conversation is already marked needs_human by whoever failed it.
//
// Only replies to a customer are alerted (by the AI, or by staff from Slack): an outbound message with a customer message before it in
// the same conversation. A business-started template (COD confirmation, cart reminder) failing is
// reported by its own module instead.

export const FAILED_DELIVERY_ALERT = {
  // A failure older than this is history, not a customer still waiting.
  lookbackHours: 24,
  batch: 20,
  reason: "A reply to the customer could not be delivered, so they are waiting for a person",
} as const;

export type FailedDeliveryResult = { conversations: number; messages: number; reached: number };

export async function alertFailedDeliveries(
  db: pg.Pool,
  deps: NotifyDeps = {},
  // slack: the inbox's Slack, to link each alert to the conversation's thread.
  options: { conversationId?: string; slack?: SlackApi | null } = {},
): Promise<FailedDeliveryResult> {
  // Claim first (failure_alerted_at), so two workers never alert the same failure twice.
  const { rows } = await db.query<{ id: string; conversation_id: string; delivery_error: string | null }>(
    "update messages m set failure_alerted_at = now()" +
      " where m.id in (" +
      "   select o.id from messages o" +
      "   where o.direction = 'outbound' and o.author in ('ai', 'human') and o.delivery_status = 'failed'" +
      "     and o.failure_alerted_at is null" +
      `     and o.created_at > now() - interval '${FAILED_DELIVERY_ALERT.lookbackHours} hours'` +
      "     and ($1::uuid is null or o.conversation_id = $1)" +
      "     and exists (select 1 from messages i where i.conversation_id = o.conversation_id" +
      "       and i.direction = 'inbound' and i.created_at <= o.created_at)" +
      "   order by o.created_at limit $2 for update skip locked)" +
      " returning m.id, m.conversation_id, m.delivery_error",
    [options.conversationId ?? null, FAILED_DELIVERY_ALERT.batch],
  );
  if (!rows.length) return { conversations: 0, messages: 0, reached: 0 };

  // One alert per conversation, however many of its replies failed.
  const byConversation = new Map<string, { ids: string[]; error: string | null }>();
  for (const r of rows) {
    const entry = byConversation.get(r.conversation_id) ?? { ids: [], error: r.delivery_error };
    entry.ids.push(r.id);
    byConversation.set(r.conversation_id, entry);
  }

  let reached = 0;
  for (const [conversationId, { ids, error }] of byConversation) {
    const alert = buildStaffAlertFor({
      businessName: clientConfig.businessName,
      reason: FAILED_DELIVERY_ALERT.reason,
      // The provider's refusal (never the customer's words), so staff know whether to reply
      // themselves or fix a connection first.
      summary: error ? `Why it failed: ${error}` : null,
      link: await conversationLink(db, options.slack, conversationId),
    });
    const result: NotifyResult = await notifyStaff(alert, deps);
    if (reachedStaff(result)) reached += 1;
    await db.query("update messages set failure_alert = $2 where id = any($1::uuid[])", [ids, JSON.stringify(alertRecord(result))]);
  }
  return { conversations: byConversation.size, messages: rows.length, reached };
}
