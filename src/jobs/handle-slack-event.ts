// One stored Slack event or interaction, processed in the background (queued by the Slack webhook).
// Retries are safe: a staff reply is deduped by its Slack ts, take over is a no-op when already
// taken, and the event is marked processed only after it was handled.
import type pg from "pg";
import { liveSenders, type Senders } from "../channels/dispatch.ts";
import type { NotifyDeps } from "../alerts/notify-staff.ts";
import { activeInbox, type Inbox } from "../slack-inbox/inbox.ts";
import {
  BlockActionsPayload,
  ThreadMessageEvent,
  ViewSubmissionPayload,
  confirmSuggestion,
  handleBlockAction,
  relayStaffReply,
} from "../slack-inbox/actions.ts";

export type SlackEventDeps = { inbox?: Inbox | null; senders?: Senders; notify?: NotifyDeps | null };

export async function handleSlackEvent(db: pg.Pool, eventId: string, deps: SlackEventDeps = {}): Promise<{ status: string }> {
  const { rows } = await db.query<{ kind: string; payload: unknown; processed_at: Date | null }>(
    "select kind, payload, processed_at from slack_events where event_id = $1",
    [eventId],
  );
  const row = rows[0];
  if (!row) return { status: "not_found" };
  if (row.processed_at) return { status: "already_processed" };

  let status = "ignored";
  try {
    const inbox = deps.inbox !== undefined ? deps.inbox : await activeInbox(db, undefined);
    if (!inbox) status = "inbox_off";
    else {
      const actionDeps = { db, inbox, senders: deps.senders ?? liveSenders(db), notify: deps.notify };
      if (row.kind === "thread_message") {
        const ev = ThreadMessageEvent.safeParse(row.payload);
        if (ev.success) {
          const r = await relayStaffReply(actionDeps, ev.data);
          status = "reason" in r ? r.reason : r.result;
        }
      } else if (row.kind === "block_actions") {
        const p = BlockActionsPayload.safeParse(row.payload);
        if (p.success) status = (await handleBlockAction(actionDeps, p.data)).handled;
      } else if (row.kind === "view_submission") {
        const p = ViewSubmissionPayload.safeParse(row.payload);
        if (p.success) status = (await confirmSuggestion(actionDeps, p.data)).result;
      }
    }
  } catch (error) {
    await db.query("update slack_events set error = $2 where event_id = $1", [eventId, (error as Error).message.slice(0, 1000)]);
    throw error; // Trigger.dev retries; the dedupes above make that safe.
  }
  await db.query("update slack_events set processed_at = now(), error = null where event_id = $1", [eventId]);
  return { status };
}
