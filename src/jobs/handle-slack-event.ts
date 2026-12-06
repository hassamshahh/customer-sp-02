// One stored Slack event or interaction, processed in the background (queued by the Slack webhook).
// Retries are safe: a staff reply is deduped by its Slack ts, take over is a no-op when already
// taken, a policy status change is idempotent, a broadcast is claimed before it is sent (at most
// once), and every other event is marked processed only after it was handled.
import type pg from "pg";
import { z } from "zod";
import type { KnowledgeStructurer, SlackApi } from "../core/types.ts";
import { env } from "../config/env.ts";
import { liveSenders, type Senders } from "../channels/dispatch.ts";
import type { NotifyDeps } from "../alerts/notify-staff.ts";
import type { BroadcastSender } from "../outreach/broadcast.ts";
import { activeInbox, liveSlack, type Inbox } from "../slack-inbox/inbox.ts";
import {
  BlockActionsPayload,
  ThreadMessageEvent,
  ViewSubmissionPayload,
  confirmSuggestion,
  handleBlockAction,
  relayStaffReply,
} from "../slack-inbox/actions.ts";
import { publishHome, type AdminConfig } from "../slack-admin/panel.ts";
import { handlePolicyAction, isPolicyStatusAction } from "../slack-admin/policies.ts";
import { CommandPayload, runImportCommand } from "../slack-admin/commands.ts";
import { claimOnce, runBroadcast } from "../slack-admin/broadcasts.ts";
import { ADMIN_VIEW } from "../slack-admin/views.ts";
import { AnthropicKnowledgeStructurer } from "../integrations/anthropic/knowledge-structurer.ts";

export type SlackEventDeps = {
  inbox?: Inbox | null;
  senders?: Senders;
  notify?: NotifyDeps | null;
  // The control panel's Slack client: null turns it off, undefined uses the real one.
  slack?: SlackApi | null;
  config?: AdminConfig;
  structurer?: KnowledgeStructurer | null;
  broadcastSend?: BroadcastSender;
};

const HomeOpened = z.object({ type: z.literal("app_home_opened"), user: z.string(), tab: z.string().optional() }).loose();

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
    const slack = deps.slack !== undefined ? deps.slack : liveSlack();
    const panel = slack ? { db, slack, config: deps.config } : null;
    const inboxDeps = async () => {
      const inbox = deps.inbox !== undefined ? deps.inbox : await activeInbox(db, undefined);
      return inbox ? { db, inbox, senders: deps.senders ?? liveSenders(db), notify: deps.notify } : null;
    };

    if (row.kind === "app_home_opened") {
      const ev = HomeOpened.safeParse(row.payload);
      if (!panel) status = "slack_off";
      else if (ev.success && (ev.data.tab ?? "home") === "home") {
        await publishHome(panel, ev.data.user);
        status = "home_published";
      }
    } else if (row.kind === "command") {
      const c = CommandPayload.safeParse(row.payload);
      if (!panel) status = "slack_off";
      else if (c.success) {
        const structurer = deps.structurer !== undefined ? deps.structurer : env().ANTHROPIC_API_KEY ? new AnthropicKnowledgeStructurer() : null;
        status = await runImportCommand({ ...panel, structurer }, c.data);
      }
    } else if (row.kind === "block_actions") {
      const p = BlockActionsPayload.safeParse(row.payload);
      if (p.success && isPolicyStatusAction(p.data.actions[0]!.action_id)) {
        status = panel ? await handlePolicyAction(panel, p.data) : "slack_off";
      } else if (p.success) {
        const actionDeps = await inboxDeps();
        status = actionDeps ? (await handleBlockAction(actionDeps, p.data)).handled : "inbox_off";
      }
    } else if (row.kind === "view_submission") {
      const p = ViewSubmissionPayload.safeParse(row.payload);
      if (p.success && p.data.view.callback_id === ADMIN_VIEW.broadcastConfirm) {
        if (!panel) status = "slack_off";
        // At most once: claimed (marked processed) before anything is sent.
        else if (!(await claimOnce(db, eventId))) return { status: "already_processed" };
        else return { status: await runBroadcast({ ...panel, send: deps.broadcastSend }, p.data) };
      } else if (p.success) {
        const actionDeps = await inboxDeps();
        status = actionDeps ? (await confirmSuggestion(actionDeps, p.data)).result : "inbox_off";
      }
    } else if (row.kind === "thread_message") {
      const ev = ThreadMessageEvent.safeParse(row.payload);
      const actionDeps = await inboxDeps();
      if (!actionDeps) status = "inbox_off";
      else if (ev.success) {
        const r = await relayStaffReply(actionDeps, ev.data);
        status = "reason" in r ? r.reason : r.result;
      }
    }
  } catch (error) {
    await db.query("update slack_events set error = $2 where event_id = $1", [eventId, (error as Error).message.slice(0, 1000)]);
    throw error; // Trigger.dev retries; the dedupes above make that safe.
  }
  await db.query("update slack_events set processed_at = now(), error = null where event_id = $1", [eventId]);
  return { status };
}
