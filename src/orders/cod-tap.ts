import type pg from "pg";
import { COD_TEMPLATE } from "../config/notifications.ts";
import { buildHandoffSummary } from "../core/escalation.ts";
import type { Outcome } from "../core/pipeline.ts";
import { deliveryDecision, type Mode } from "../core/policy.ts";
import type { TranscriptMessage } from "../core/types.ts";
import { normalisePhone } from "../db/contacts.ts";
import { codCancelHoldingReply, codConfirmedReply, parseCodPayload } from "./cod.ts";

// A customer tapped a button on a COD confirmation. Answered by these rules instead of the AI:
//   Confirm -> the order is confirmed and a fixed thank-you goes out (a draft in shadow mode).
//   Cancel  -> the order is marked and a person gets it; nobody cancels anything automatically
//              (invariant 2).
//   Talk    -> null: an ordinary conversation, the AI pipeline answers as usual.
// The tap must come from the number the confirmation was sent to; otherwise null (plain text),
// because an order id in a button is not proof of who is asking (invariant 4).
export async function codTapOutcome(
  db: pg.Pool,
  input: { buttonPayload: string | null; senderHandle: string | null; mode: Mode; transcript: TranscriptMessage[]; now?: Date },
): Promise<Outcome | null> {
  const tap = parseCodPayload(input.buttonPayload);
  if (!tap || tap.action === "talk" || !input.senderHandle) return null;

  const { rows } = await db.query<{ id: string; order_number: string; phone: string | null; cod_status: string }>(
    "select id, order_number, phone, cod_status from store_orders where id = $1",
    [tap.orderId],
  );
  const order = rows[0];
  if (!order || !order.phone || order.cod_status === "not_cod" || order.phone !== normalisePhone(input.senderHandle)) return null;

  await db.query("update store_orders set cod_status = $2, responded_at = $3, updated_at = $3 where id = $1", [
    order.id,
    tap.action === "confirm" ? "confirmed" : "cancel_requested",
    input.now ?? new Date(),
  ]);

  const common = { mode: input.mode, classification: null, keywordFlags: [], usage: [] };
  if (tap.action === "confirm") {
    return {
      ...common,
      decision: deliveryDecision(input.mode, "template"),
      reply: codConfirmedReply(COD_TEMPLATE.language, order.order_number),
      citations: [],
      confidence: "template",
    };
  }
  return {
    ...common,
    decision: "escalate",
    reason: "order_change_unsupported",
    detail: `The customer tapped "Cancel order" on the cash-on-delivery confirmation for ${order.order_number}. If you agree, cancel it in your store, then reply to them.`,
    summary: buildHandoffSummary({ reason: "order_change_unsupported", classification: null, transcript: input.transcript, relatedArticles: [] }),
    suggestion: null,
    holdingText: input.mode === "autopilot" ? codCancelHoldingReply(COD_TEMPLATE.language, order.order_number) : null,
    error: null,
  };
}
