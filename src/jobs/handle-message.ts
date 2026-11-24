// The full handling of one inbound message: run the pipeline, send any auto-reply, and alert staff
// on a handoff. This is what the webhook's enqueue triggers (a Trigger.dev task in production). It
// is separate from processInboundMessage so the pure orchestration can be tested without the
// dispatch and alert side effects.
import type pg from "pg";
import { processInboundMessage, defaultDeps, type ProcessResult } from "../pipeline/process-message.ts";
import type { PipelineDeps } from "../core/pipeline.ts";
import { dispatchPendingOutbound, liveSenders, type Senders } from "../channels/dispatch.ts";
import { notifyStaffOfHandoff, type NotifyDeps } from "../alerts/notify-staff.ts";

export type HandleDeps = {
  pipeline?: PipelineDeps;
  senders?: Senders;
  notify?: NotifyDeps | null; // null disables staff alerts (tests); undefined uses the real one.
};

export type HandleResult = ProcessResult & { dispatched?: number; alerted?: boolean };

export async function handleInboundMessage(db: pg.Pool, messageId: string, deps: HandleDeps = {}): Promise<HandleResult> {
  const result = await processInboundMessage(db, messageId, deps.pipeline ?? defaultDeps());
  if (result.status !== "processed") return result;

  // Send any auto-reply or autopilot holding message that was stored as pending.
  const senders = deps.senders ?? liveSenders(db);
  const dispatched = await dispatchPendingOutbound(db, result.conversationId, senders);

  // A handoff (escalation, or a shadow-mode draft) alerts the client's staff.
  let alerted = false;
  if (result.outcome.decision !== "auto_reply" && deps.notify !== null) {
    await notifyStaffOfHandoff(result.outcome, deps.notify ?? {});
    alerted = true;
  }

  return { ...result, dispatched: dispatched.length, alerted };
}
