import type pg from "pg";
import type { Hono } from "hono";
import { z } from "zod";
import type { SlackApi } from "../core/types.ts";
import { verifySlackSignature } from "../integrations/slack/verify.ts";
import { ACTION } from "../slack-inbox/blocks.ts";
import { BlockActionsPayload, openSuggestionModal } from "../slack-inbox/actions.ts";
import { conversationForThread } from "../slack-inbox/store.ts";

// Slack's webhooks: Events API and interactivity (buttons, modals). The same rules as the WhatsApp
// webhook: verify the signature on the raw body before parsing, store the event, queue a background
// task, then answer 2xx. Slack needs an answer within 3 seconds, so nothing slow happens here.

export type SlackEnqueuer = (eventId: string) => Promise<void>;

export type SlackRouteDeps = {
  db: pg.Pool;
  signingSecret: string;
  enqueue: SlackEnqueuer;
  // For the one thing that must happen inline: opening a modal (Slack's trigger_id expires in 3s).
  slack: () => SlackApi | null;
  now?: () => Date;
};

const EventEnvelope = z
  .object({
    type: z.string(),
    challenge: z.string().optional(),
    event_id: z.string().optional(),
    event: z
      .object({
        type: z.string(),
        subtype: z.string().optional(),
        bot_id: z.string().optional(),
        channel: z.string().optional(),
        user: z.string().optional(),
        ts: z.string().optional(),
        thread_ts: z.string().optional(),
      })
      .loose()
      .optional(),
  })
  .loose();

// Store once per Slack event id; true when this is the first time (so it is queued once).
async function storeEvent(db: pg.Pool, eventId: string, kind: string, payload: unknown, processed = false): Promise<boolean> {
  const { rowCount } = await db.query(
    "insert into slack_events (event_id, kind, payload, processed_at) values ($1, $2, $3, case when $4 then now() end) on conflict (event_id) do nothing",
    [eventId, kind, JSON.stringify(payload), processed],
  );
  return rowCount === 1;
}

// Which events are worth a background task. Everything else is acknowledged and dropped.
export async function eventWanted(db: pg.Pool, event: z.infer<typeof EventEnvelope>["event"]): Promise<string | null> {
  if (!event) return null;
  if (event.type === "app_home_opened") return "app_home_opened";
  if (event.type !== "message") return null;
  // The bot's own posts, edits, deletions, joins and other subtypes are not staff replies.
  if (event.bot_id || event.subtype || !event.user || !event.channel || !event.ts) return null;
  // Only replies inside a conversation's thread (not the parent, not other channel chatter).
  if (!event.thread_ts || event.thread_ts === event.ts) return null;
  return (await conversationForThread(db, event.channel, event.thread_ts)) ? "thread_message" : null;
}

export function mountSlackRoutes(app: Hono, deps: SlackRouteDeps): void {
  const verified = (raw: string, headers: (name: string) => string | undefined) =>
    verifySlackSignature({
      rawBody: raw,
      timestamp: headers("x-slack-request-timestamp"),
      signature: headers("x-slack-signature"),
      secret: deps.signingSecret,
      now: deps.now?.(),
    }).ok;

  app.post("/webhooks/slack/events", async (c) => {
    const raw = await c.req.text();
    if (!verified(raw, (n) => c.req.header(n))) return c.text("invalid signature", 401);
    let envelope: z.infer<typeof EventEnvelope>;
    try {
      envelope = EventEnvelope.parse(JSON.parse(raw));
    } catch {
      return c.json({ ok: true });
    }
    if (envelope.type === "url_verification") return c.json({ challenge: envelope.challenge ?? "" });
    if (envelope.type !== "event_callback" || !envelope.event_id) return c.json({ ok: true });

    const kind = await eventWanted(deps.db, envelope.event);
    if (!kind) return c.json({ ok: true });
    // A redelivery (X-Slack-Retry-Num) of an event already stored is a no-op: the event id dedupes it.
    // One we never stored (our first answer failed before storing) is processed normally.
    if (await storeEvent(deps.db, envelope.event_id, kind, envelope.event)) await deps.enqueue(envelope.event_id);
    return c.json({ ok: true });
  });

  app.post("/webhooks/slack/interactions", async (c) => {
    const raw = await c.req.text();
    if (!verified(raw, (n) => c.req.header(n))) return c.text("invalid signature", 401);
    let payload: { type?: string; trigger_id?: string; view?: { id?: string }; actions?: { action_id?: string; action_ts?: string }[] };
    try {
      payload = JSON.parse(new URLSearchParams(raw).get("payload") ?? "");
    } catch {
      return c.body(null, 200);
    }
    const eventId = `interaction:${payload.trigger_id ?? payload.actions?.[0]?.action_ts ?? crypto.randomUUID()}`;

    if (payload.type === "block_actions") {
      const parsed = BlockActionsPayload.safeParse(payload);
      if (!parsed.success) return c.body(null, 200);
      if (parsed.data.actions[0]!.action_id === ACTION.sendSuggestion) {
        // Inline: open the confirm modal now. Stored as processed, for the record.
        const slack = deps.slack();
        if (slack) {
          try {
            await openSuggestionModal(deps.db, slack, parsed.data);
          } catch (error) {
            console.error("[slack] could not open the suggestion modal:", (error as Error).message);
          }
        }
        await storeEvent(deps.db, eventId, "block_actions", payload, true);
        return c.body(null, 200);
      }
      if (await storeEvent(deps.db, eventId, "block_actions", payload)) await deps.enqueue(eventId);
      return c.body(null, 200);
    }
    if (payload.type === "view_submission") {
      if (await storeEvent(deps.db, eventId, "view_submission", payload)) await deps.enqueue(eventId);
      // An empty 200 closes the modal.
      return c.body(null, 200);
    }
    return c.body(null, 200);
  });
}
