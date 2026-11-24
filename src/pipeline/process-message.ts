// The kit's per-message orchestrator (the single-tenant counterpart of the old process-message
// Inngest job). Loads context from the database, runs the pure pipeline core, records the outcome.
// It never throws for a model failure: decide() turns those into system_error escalations, so a
// message always reaches a human (invariant 1). Dispatching pending outbound to a provider is a
// separate step (see channels), so a provider outage cannot undo the audit row.
import type pg from "pg";
import { afterHours } from "../core/business-hours.ts";
import { decide, type Outcome, type PipelineDeps } from "../core/pipeline.ts";
import { AnthropicAnswerer, AnthropicClassifier } from "../integrations/anthropic/support-models.ts";
import {
  approvedArticles,
  decisionExists,
  getConversation,
  getMessage,
  recordOutcome,
  transcript,
  type RecordResult,
} from "../db/repo.ts";
import { getBusinessHours, getMode } from "../db/settings.ts";

export function defaultDeps(): PipelineDeps {
  // orders is wired in by the orders module (phase 6); null here means every order-specific
  // question goes to a human rather than a guess (invariant 3).
  return { classifier: new AnthropicClassifier(), answerer: new AnthropicAnswerer(), orders: null };
}

export type ProcessResult =
  | { status: "skipped"; reason: "already_decided" | "paused" | "not_inbound" }
  | { status: "processed"; conversationId: string; outcome: Outcome; recorded: RecordResult };

export async function processInboundMessage(
  db: pg.Pool,
  messageId: string,
  deps: PipelineDeps = defaultDeps(),
  now: Date = new Date(),
): Promise<ProcessResult> {
  const message = await getMessage(db, messageId);
  if (!message || message.direction !== "inbound") return { status: "skipped", reason: "not_inbound" };
  if (await decisionExists(db, messageId)) return { status: "skipped", reason: "already_decided" };

  const conversation = await getConversation(db, message.conversation_id);
  // A human has taken over this conversation (manual handoff or a coexistence echo): stay quiet.
  if (conversation?.paused_until && conversation.paused_until > now) return { status: "skipped", reason: "paused" };

  const [mode, hours, articles, history] = await Promise.all([
    getMode(db),
    getBusinessHours(db),
    approvedArticles(db),
    transcript(db, message.conversation_id, message.created_at),
  ]);

  const outcome = await decide(
    {
      mode,
      transcript: history,
      articles,
      senderHandle: conversation?.customer_handle ?? null,
      afterHours: afterHours(hours, now),
    },
    deps,
  );

  const recorded = await recordOutcome(db, messageId, outcome);
  return { status: "processed", conversationId: message.conversation_id, outcome, recorded };
}
