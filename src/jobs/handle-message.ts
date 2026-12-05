// The full handling of one inbound message: run the pipeline, send any auto-reply, and alert staff
// on a handoff. This is what the webhook's enqueue triggers (a Trigger.dev task in production). It
// is separate from processInboundMessage so the pure orchestration can be tested without the
// dispatch and alert side effects.
import type pg from "pg";
import { liveModels, processInboundMessage, type ProcessResult } from "../pipeline/process-message.ts";
import type { PipelineDeps } from "../core/pipeline.ts";
import { loadOrderLookup } from "../integrations/orders.ts";
import { dispatchPendingOutbound, liveSenders, type Senders } from "../channels/dispatch.ts";
import { alertRecord, notifyStaffOfHandoff, reachedStaff, type NotifyDeps, type NotifyResult } from "../alerts/notify-staff.ts";
import { alertFailedDeliveries } from "../alerts/failed-delivery.ts";

export type HandleDeps = {
  pipeline?: PipelineDeps;
  senders?: Senders;
  notify?: NotifyDeps | null; // null disables staff alerts (tests); undefined uses the real one.
};

// alerted: at least one staff member was actually told (not merely "an alert was attempted").
// staffAlert: what the alert achieved, also stored in decisions.staff_alert.
export type HandleResult = ProcessResult & { dispatched?: number; alerted?: boolean; staffAlert?: NotifyResult | null };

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
  const pipeline: PipelineDeps = deps.pipeline ?? { ...liveModels(), orders: await orderLookup(db) };
  const result = await processInboundMessage(db, messageId, pipeline);
  if (result.status !== "processed") return result;

  // Send any auto-reply or autopilot holding message that was stored as pending.
  const senders = deps.senders ?? liveSenders(db);
  const dispatched = await dispatchPendingOutbound(db, result.conversationId, senders);

  // A handoff (escalation, or a shadow-mode draft) alerts the client's staff, and what that alert
  // achieved is audited with the decision (invariant 6).
  let staffAlert: NotifyResult | null = null;
  if (result.outcome.decision !== "auto_reply" && deps.notify !== null && !result.quiet) {
    staffAlert = await notifyStaffOfHandoff(result.outcome, deps.notify ?? {});
    await db.query("update decisions set staff_alert = $2 where id = $1", [result.recorded.decisionId, JSON.stringify(alertRecord(staffAlert))]);
  }

  // A reply the provider refused just now leaves the customer waiting on a person (invariant 7).
  if (deps.notify !== null && dispatched.some((d) => d.result === "failed")) {
    await alertFailedDeliveries(db, deps.notify ?? {}, { conversationId: result.conversationId });
  }

  return { ...result, dispatched: dispatched.length, alerted: staffAlert ? reachedStaff(staffAlert) : false, staffAlert };
}
