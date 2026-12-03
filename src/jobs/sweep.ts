import type pg from "pg";
import { WHATSAPP_LIMITS } from "../config/channels.ts";
import { buildHandoffSummary } from "../core/escalation.ts";
import type { Outcome } from "../core/pipeline.ts";
import { getMode } from "../db/settings.ts";
import { recordOutcome, transcript } from "../db/repo.ts";
import { dispatchPendingOutbound, liveSenders, type Senders } from "../channels/dispatch.ts";
import { notifyStaffOfHandoff, type NotifyDeps } from "../alerts/notify-staff.ts";
import { handleInboundMessage } from "./handle-message.ts";

// The self-healing sweep, run every few minutes. It finds work that fell through the cracks and
// settles it one way or another, so no customer message is ever silently dropped:
//   1. A customer message stored but never decided (the queue call failed, or the job died): run it
//      now if it is recent enough for an AI reply, otherwise hand it to a person (invariant 7).
//   2. A reply left pending (provider briefly down): send it again; give up after a while.
//   3. A reply claimed but never settled (worker died mid-send): mark it failed and needs-a-person.
//      Never resent: the provider may already have delivered it, and a duplicate can't be undone.

export const SWEEP = {
  // Younger than this, a message may still be in its first run: leave it alone.
  settleAfterMinutes: 2,
  // An AI reply this late would confuse more than help; a person takes it instead.
  aiReplyWithinMinutes: 30,
  // Older than this, an undecided message is left alone (the sweep is not a backfill tool).
  lookbackHours: 24,
  retryPendingAfterMinutes: 1,
  failPendingAfterHours: 6,
  failSendingAfterMinutes: 15,
  batch: 20,
} as const;

export type SweepDeps = {
  handle?: (messageId: string) => Promise<unknown>;
  senders?: Senders;
  notify?: NotifyDeps | null;
};

export type SweepResult = { retried: number; handedOff: number; resent: number; failedStale: number; failedInterrupted: number };

export async function runSweep(db: pg.Pool, deps: SweepDeps = {}): Promise<SweepResult> {
  const result: SweepResult = { retried: 0, handedOff: 0, resent: 0, failedStale: 0, failedInterrupted: 0 };

  // 1. Undecided customer messages. Ones a staff member is already on (coexistence: a human reply
  // in the thread within the pause window around the message) are theirs, not ours.
  const { rows: undecided } = await db.query<{ id: string; conversation_id: string; age_minutes: number }>(
    "select m.id, m.conversation_id, extract(epoch from now() - m.created_at) / 60 as age_minutes" +
      " from messages m join conversations c on c.id = m.conversation_id" +
      " where m.direction = 'inbound' and m.channel <> 'test_chat'" +
      ` and m.created_at < now() - interval '${SWEEP.settleAfterMinutes} minutes'` +
      ` and m.created_at > now() - interval '${SWEEP.lookbackHours} hours'` +
      " and not exists (select 1 from decisions d where d.message_id = m.id)" +
      " and (c.paused_until is null or c.paused_until < now())" +
      " and not exists (select 1 from messages h where h.conversation_id = m.conversation_id and h.author = 'human'" +
      `   and h.created_at > m.created_at - interval '${WHATSAPP_LIMITS.coexistencePauseMinutes} minutes')` +
      " order by m.created_at limit $1",
    [SWEEP.batch],
  );
  const handle = deps.handle ?? ((id: string) => handleInboundMessage(db, id));
  for (const row of undecided) {
    if (Number(row.age_minutes) <= SWEEP.aiReplyWithinMinutes) {
      await handle(row.id);
      result.retried += 1;
    } else {
      await handOffTooLate(db, row.id, row.conversation_id, deps.notify);
      result.handedOff += 1;
    }
  }

  // 3 before 2: an interrupted send is failed, not resent.
  const interrupted = await db.query(
    "update messages set delivery_status = 'failed', claimed_at = null," +
      " delivery_error = 'Interrupted while sending; it may or may not have reached the customer.'" +
      ` where direction = 'outbound' and delivery_status = 'sending' and claimed_at < now() - interval '${SWEEP.failSendingAfterMinutes} minutes'` +
      " returning conversation_id",
  );
  const stale = await db.query(
    "update messages set delivery_status = 'failed', delivery_error = coalesce(delivery_error, 'Not delivered in time')" +
      ` where direction = 'outbound' and delivery_status = 'pending' and created_at < now() - interval '${SWEEP.failPendingAfterHours} hours'` +
      " returning conversation_id",
  );
  const failedConversations = [...interrupted.rows, ...stale.rows].map((r: { conversation_id: string }) => r.conversation_id);
  if (failedConversations.length) {
    await db.query("update conversations set status = 'needs_human' where id = any($1::uuid[])", [failedConversations]);
  }
  result.failedInterrupted = interrupted.rowCount ?? 0;
  result.failedStale = stale.rowCount ?? 0;

  // 2. Pending replies, retried a conversation at a time.
  const { rows: pendingConversations } = await db.query<{ conversation_id: string }>(
    "select distinct conversation_id from messages where direction = 'outbound' and delivery_status = 'pending'" +
      ` and created_at < now() - interval '${SWEEP.retryPendingAfterMinutes} minutes' limit $1`,
    [SWEEP.batch],
  );
  const senders = deps.senders ?? liveSenders(db);
  for (const { conversation_id } of pendingConversations) {
    const outcomes = await dispatchPendingOutbound(db, conversation_id, senders);
    result.resent += outcomes.filter((o) => o.result === "delivered").length;
  }

  if (result.handedOff || result.failedInterrupted || result.failedStale) {
    console.error("[sweep] settled work that had fallen through:", result);
  }
  return result;
}

// Recorded as a system error, so it also reaches the owner alerts: something dropped it.
async function handOffTooLate(db: pg.Pool, messageId: string, conversationId: string, notify: NotifyDeps | null | undefined) {
  const [mode, history] = await Promise.all([getMode(db), transcript(db, conversationId, messageId)]);
  const outcome: Outcome = {
    mode,
    classification: null,
    keywordFlags: [],
    usage: [],
    decision: "escalate",
    reason: "missed_message",
    detail: "Stored but never processed; found by the sweep too late for an AI reply.",
    summary: buildHandoffSummary({ reason: "missed_message", classification: null, transcript: history, relatedArticles: [] }),
    suggestion: null,
    holdingText: null,
    error: "Stored but never processed; found by the sweep too late for an AI reply.",
  };
  await recordOutcome(db, messageId, outcome);
  if (notify !== null) await notifyStaffOfHandoff(outcome, notify ?? {});
}
