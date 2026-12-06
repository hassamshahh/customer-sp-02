// The full handling of one inbound message: run the pipeline, send any auto-reply, and alert staff
// on a handoff. This is what the webhook's enqueue triggers (a Trigger.dev task in production). It
// is separate from processInboundMessage so the pure orchestration can be tested without the
// dispatch and alert side effects.
import type pg from "pg";
import { liveModels, processInboundMessage, type ProcessDeps, type ProcessResult } from "../pipeline/process-message.ts";
import { clinicSettings, liveCalendar } from "../appointments/live.ts";
import type { PipelineDeps } from "../core/pipeline.ts";
import { loadOrderLookup } from "../integrations/orders.ts";
import { dispatchPendingOutbound, liveSenders, type Senders } from "../channels/dispatch.ts";
import { alertRecord, notifyStaffOfHandoff, reachedStaff, type NotifyDeps, type NotifyResult } from "../alerts/notify-staff.ts";
import { alertFailedDeliveries } from "../alerts/failed-delivery.ts";
import { getMessage } from "../db/repo.ts";
import { activeInbox, mirrorMessages, postHandoff, type Inbox } from "../slack-inbox/inbox.ts";
import { tasks } from "@trigger.dev/sdk";
import { crmEnabled } from "../crm/sync.ts";
import { clientConfig } from "../../client/config.ts";
import { packFor } from "../verticals/index.ts";

export type HandleDeps = {
  pipeline?: ProcessDeps;
  senders?: Senders;
  notify?: NotifyDeps | null; // null disables staff alerts (tests); undefined uses the real one.
  // The Slack inbox: null turns it off, undefined uses the real one when the module is on and configured.
  inbox?: Inbox | null;
  // CRM sync: null turns it off, undefined queues the crm-sync task when the module is on.
  enqueueCrm?: ((decisionId: string) => Promise<void>) | null;
};

// Queue the CRM copy of an audited decision (a separate task, so the CRM never delays a reply).
async function queueCrmSync(db: pg.Pool, decisionId: string, given: HandleDeps["enqueueCrm"]): Promise<void> {
  if (given === null) return;
  try {
    if (given) return await given(decisionId);
    if (!(await crmEnabled(db))) return;
    await tasks.trigger("crm-sync", { decisionId }, { idempotencyKey: `crm-${decisionId}` });
  } catch (error) {
    // The CRM is a copy; failing to queue it must not fail or retry the customer message.
    console.error("[handle-message] could not queue the CRM sync:", (error as Error).message);
  }
}

// alerted: at least one staff member was actually told (not merely "an alert was attempted").
// staffAlert: what the alert achieved, also stored in decisions.staff_alert.
export type HandleResult = ProcessResult & { dispatched?: number; alerted?: boolean; staffAlert?: NotifyResult | null };

// Slack is how the team follows conversations, but it must never block or fail a customer reply.
async function slackSafely(what: string, fn: () => Promise<unknown>): Promise<string | null> {
  try {
    await fn();
    return null;
  } catch (error) {
    const message = `slack ${what}: ${(error as Error).message}`;
    console.error("[handle-message]", message);
    return message;
  }
}

// Post the handoff into the conversation's thread and get a link to it. Neither step may fail the
// job: a missing link only means the alerts link to the channel instead.
async function openHandoffThread(db: pg.Pool, inbox: Inbox, conversationId: string, decisionId: string): Promise<{ error: string | null; link: string | null }> {
  let posted: { channel: string; ts: string };
  try {
    posted = await postHandoff(db, inbox, { conversationId, decisionId });
  } catch (error) {
    const message = `slack handoff: ${(error as Error).message}`;
    console.error("[handle-message]", message);
    return { error: message, link: null };
  }
  try {
    return { error: null, link: await inbox.slack.permalink(posted.channel, posted.ts) };
  } catch (error) {
    console.error("[handle-message] slack permalink:", (error as Error).message);
    return { error: null, link: null };
  }
}

async function inboxFor(db: pg.Pool, given: Inbox | null | undefined): Promise<Inbox | null> {
  if (given !== undefined) return given;
  try {
    return await activeInbox(db, undefined);
  } catch (error) {
    console.error("[handle-message] slack inbox unavailable:", (error as Error).message);
    return null;
  }
}

async function orderLookup(db: pg.Pool): Promise<PipelineDeps["orders"]> {
  try {
    return await loadOrderLookup(db);
  } catch (error) {
    // A broken store connection means order questions go to a person (invariant 3), not that the
    // whole message fails.
    console.error("[handle-message] order lookup unavailable:", (error as Error).message);
    return null;
  }
}

export async function handleInboundMessage(db: pg.Pool, messageId: string, deps: HandleDeps = {}): Promise<HandleResult> {
  // In production (no injected pipeline) build the real deps, wiring the order lookup only when the
  // orders module is on and Shopify is configured.
  const pipeline: ProcessDeps = deps.pipeline ?? {
    ...liveModels(packFor(clientConfig)),
    orders: await orderLookup(db),
    appointments: liveCalendar(),
    clinic: clinicSettings(),
  };

  // The team sees what customers write: the new message goes into the conversation's Slack threads
  // first, so it shows even while a person has taken the conversation over (and the bot stays quiet).
  const inbox = await inboxFor(db, deps.inbox);
  const slackErrors: string[] = [];
  if (inbox) {
    const message = await getMessage(db, messageId);
    if (message?.direction === "inbound") {
      const err = await slackSafely("mirror", () => mirrorMessages(db, inbox, message.conversation_id, [messageId]));
      if (err) slackErrors.push(err);
    }
  }

  const result = await processInboundMessage(db, messageId, pipeline);
  if (result.status !== "processed") return result;

  // Send any auto-reply or autopilot holding message that was stored as pending.
  const senders = deps.senders ?? liveSenders(db);
  const dispatched = await dispatchPendingOutbound(db, result.conversationId, senders);

  // A handoff (escalation, or a shadow-mode draft) alerts the client's staff, and what that alert
  // achieved is audited with the decision (invariant 6).
  let staffAlert: NotifyResult | null = null;
  const handoff = result.outcome.decision !== "auto_reply" && !result.quiet;
  // With the Slack inbox, the handoff first opens (or continues) the conversation's thread, so the
  // WhatsApp and email alerts can link straight to it. The thread is the Slack alert, so the admin
  // channel is not posted to as well.
  const thread = handoff && inbox ? await openHandoffThread(db, inbox, result.conversationId, result.recorded.decisionId) : null;
  const handoffErr = thread?.error ?? null;
  if (handoff && deps.notify !== null) {
    const notify = inbox ? { ...deps.notify, postSlack: null } : (deps.notify ?? {});
    staffAlert = await notifyStaffOfHandoff(result.outcome, notify, thread?.link ?? undefined);
  }
  if (handoff && inbox) {
    const err = handoffErr;
    const base: NotifyResult = staffAlert ?? { emails: 0, whatsapps: 0, slack: 0, errors: [] };
    staffAlert = { ...base, slack: base.slack + (err ? 0 : 1), errors: [...base.errors, ...slackErrors, ...(err ? [err] : [])] };
  }
  if (staffAlert) {
    await db.query("update decisions set staff_alert = $2 where id = $1", [result.recorded.decisionId, JSON.stringify(alertRecord(staffAlert))]);
  }
  // Replies (the AI's, or the autopilot holding message) into the threads too.
  if (inbox) await slackSafely("mirror replies", () => mirrorMessages(db, inbox, result.conversationId));

  // A reply the provider refused just now leaves the customer waiting on a person (invariant 7).
  if (deps.notify !== null && dispatched.some((d) => d.result === "failed")) {
    await alertFailedDeliveries(db, deps.notify ?? {}, { conversationId: result.conversationId, slack: inbox?.slack ?? null });
  }

  // Last, after the reply and the audit: the CRM copy runs in its own task.
  await queueCrmSync(db, result.recorded.decisionId, deps.enqueueCrm);

  return { ...result, dispatched: dispatched.length, alerted: staffAlert ? reachedStaff(staffAlert) : false, staffAlert };
}
