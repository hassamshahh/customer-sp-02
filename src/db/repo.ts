import type pg from "pg";
import type { Queryable } from "./client.ts";
import { withTransaction } from "./client.ts";
import type { ApprovedArticle, TranscriptMessage } from "../core/types.ts";
import type { Outcome } from "../core/pipeline.ts";
import { toDecisionRecord } from "../core/audit.ts";

const TRANSCRIPT_LIMIT = 12;
const KIT = ""; // single-tenant: core's workspace id is unused here.

export type Channel = "test_chat" | "email" | "whatsapp";

// Approved knowledge only (invariant 1). Version is always 1 in the kit: editing an approved
// article drops it back to draft, so what is approved is what is served.
export async function approvedArticles(db: Queryable): Promise<ApprovedArticle[]> {
  const { rows } = await db.query<{ id: string; title: string; body: string }>(
    "select id, title, body from articles where status = 'approved' order by created_at",
  );
  return rows.map((r) => ({ id: r.id, version: 1, title: r.title, body: r.body }));
}

export type ConversationRow = {
  id: string;
  channel: Channel;
  customer_handle: string | null;
  status: "open" | "needs_human" | "resolved";
  paused_until: Date | null;
};

export async function getConversation(db: Queryable, id: string): Promise<ConversationRow | null> {
  const { rows } = await db.query<ConversationRow>(
    "select id, channel, customer_handle, status, paused_until from conversations where id = $1",
    [id],
  );
  return rows[0] ?? null;
}

// Find the most recent conversation for this sender on this channel, or start one. Keeps a
// customer's messages in a single thread.
export async function ensureConversation(
  db: pg.Pool,
  input: { channel: Channel; customerName: string; customerHandle: string | null },
): Promise<string> {
  if (input.customerHandle) {
    const found = await db.query<{ id: string }>(
      "select id from conversations where channel = $1 and customer_handle = $2 order by last_message_at desc limit 1",
      [input.channel, input.customerHandle],
    );
    if (found.rows[0]) return found.rows[0].id;
  }
  const { rows } = await db.query<{ id: string }>(
    "insert into conversations (channel, customer_name, customer_handle) values ($1, $2, $3) returning id",
    [input.channel, input.customerName, input.customerHandle],
  );
  return rows[0]!.id;
}

// Store an inbound customer message. Idempotent on provider_message_id (vendors retry webhooks):
// a duplicate returns the first message's id and duplicate: true, and is not processed again.
export async function insertInboundMessage(
  db: pg.Pool,
  input: {
    conversationId: string;
    channel: Channel;
    body: string;
    providerMessageId?: string | null;
    buttonPayload?: string | null;
    humanReason?: "unreadable_message" | null;
    subject?: string | null;
    rfcMessageId?: string | null;
    // Email whose sender could not be authenticated (invariant 4; see senderAuthenticated).
    senderUnverified?: boolean;
  },
): Promise<{ messageId: string; duplicate: boolean }> {
  if (input.providerMessageId) {
    const existing = await db.query<{ id: string }>("select id from messages where provider_message_id = $1", [
      input.providerMessageId,
    ]);
    if (existing.rows[0]) return { messageId: existing.rows[0].id, duplicate: true };
  }
  const { rows } = await db.query<{ id: string }>(
    "insert into messages (conversation_id, channel, direction, author, body, provider_message_id, button_payload," +
      " human_reason, subject, rfc_message_id, sender_unverified) values ($1, $2, 'inbound', 'customer', $3, $4, $5, $6, $7, $8, $9)" +
      " on conflict (provider_message_id) where provider_message_id is not null do nothing returning id",
    [
      input.conversationId,
      input.channel,
      input.body,
      input.providerMessageId ?? null,
      input.buttonPayload ?? null,
      input.humanReason ?? null,
      input.subject ?? null,
      input.rfcMessageId ?? null,
      input.senderUnverified ?? false,
    ],
  );
  if (rows[0]) {
    await db.query("update conversations set last_message_at = now() where id = $1", [input.conversationId]);
    return { messageId: rows[0].id, duplicate: false };
  }
  // Lost the race: another worker inserted the same provider id. Return theirs.
  const again = await db.query<{ id: string }>("select id from messages where provider_message_id = $1", [
    input.providerMessageId,
  ]);
  return { messageId: again.rows[0]!.id, duplicate: true };
}

export type MessageRow = {
  id: string;
  conversation_id: string;
  direction: string;
  created_at: Date;
  channel: Channel;
  button_payload: string | null;
  human_reason: "unreadable_message" | null;
  // True for an email whose sender could not be authenticated: they get general answers only.
  sender_unverified: boolean;
};

export async function getMessage(db: Queryable, id: string): Promise<MessageRow | null> {
  const { rows } = await db.query<MessageRow>(
    "select id, conversation_id, direction, created_at, channel, button_payload, human_reason, sender_unverified from messages where id = $1",
    [id],
  );
  return rows[0] ?? null;
}

// Transcript up to and including the given message, oldest first, capped. The upper bound is read
// in SQL from the message's own row: a JS Date is only millisecond-precise, so passing it back as
// the bound would drop the message itself when its stored timestamp has microseconds.
export async function transcript(db: Queryable, conversationId: string, upToMessageId: string): Promise<TranscriptMessage[]> {
  const { rows } = await db.query<{ author: "customer" | "ai" | "human"; body: string }>(
    "select author, body from messages where conversation_id = $1" +
      " and created_at <= (select created_at from messages where id = $2)" +
      " order by created_at desc limit $3",
    [conversationId, upToMessageId, TRANSCRIPT_LIMIT],
  );
  return rows.reverse();
}

export async function getMenuShownAt(db: Queryable, conversationId: string): Promise<string | null> {
  const { rows } = await db.query<{ menu_shown_at: Date | null }>(
    "select menu_shown_at from conversations where id = $1",
    [conversationId],
  );
  const v = rows[0]?.menu_shown_at ?? null;
  return v ? new Date(v).toISOString() : null;
}

export async function setMenuShownAt(db: Queryable, conversationId: string, at: Date): Promise<void> {
  await db.query("update conversations set menu_shown_at = $2 where id = $1", [conversationId, at]);
}

export async function decisionExists(db: Queryable, messageId: string): Promise<boolean> {
  const { rows } = await db.query("select 1 from decisions where message_id = $1", [messageId]);
  return rows.length > 0;
}

// For the flood guard: the customer's messages in this conversation in each window ending at `at`
// (inclusive; read in SQL, since a JS Date drops the microseconds), and whether a flood was already handed off here within the last quietMinutes.
export async function floodState(
  db: Queryable,
  conversationId: string,
  messageId: string,
  windowsSeconds: readonly number[],
  quietMinutes: number,
): Promise<{ counts: number[]; recentlyAlerted: boolean }> {
  const { rows } = await db.query<{ counts: number[]; recent: boolean }>(
    "with at as (select created_at as t from messages where id = $2)" +
      " select array(select (select count(*)::int from messages m where m.conversation_id = $1 and m.direction = 'inbound'" +
      "   and m.created_at <= (select t from at) and m.created_at > (select t from at) - make_interval(secs => w))" +
      "   from unnest($3::int[]) with ordinality as t(w, i) order by i) as counts," +
      " exists (select 1 from decisions d join messages dm on dm.id = d.message_id" +
      "   where d.conversation_id = $1 and d.escalation_reason = 'message_flood'" +
      "   and dm.id <> $2 and dm.created_at > (select t from at) - make_interval(mins => $4)) as recent",
    [conversationId, messageId, windowsSeconds, quietMinutes],
  );
  return { counts: rows[0]?.counts ?? [], recentlyAlerted: Boolean(rows[0]?.recent) };
}

export type RecordResult = { decisionId: string; outboundMessageIds: string[] };

// Mirrors the old record_pipeline_outcome: write the audit row and, for an auto-reply (or an
// autopilot holding message), a pending outbound message — all in one transaction. Idempotent per
// inbound message. test_chat outbound is stored already delivered; real channels start 'pending'
// and are handed to the provider separately (so a provider outage can't undo the audit row).
export async function recordOutcome(db: pg.Pool, messageId: string, outcome: Outcome): Promise<RecordResult> {
  return withTransaction(db, async (client) => {
    const msg = await client.query<{ conversation_id: string; channel: Channel }>(
      "select conversation_id, channel from messages where id = $1 and direction = 'inbound' for update",
      [messageId],
    );
    if (!msg.rows[0]) throw new Error("Inbound message not found");
    const conversationId = msg.rows[0].conversation_id;
    const channel = msg.rows[0].channel;

    const existing = await client.query<{ id: string }>("select id from decisions where message_id = $1", [messageId]);
    if (existing.rows[0]) return { decisionId: existing.rows[0].id, outboundMessageIds: [] };

    const r = toDecisionRecord(KIT, messageId, outcome);
    const inserted = await client.query<{ id: string }>(
      "insert into decisions (" +
        "conversation_id, message_id, mode, language, intent, risk_flags, confidence, decision," +
        " escalation_reason, escalation_detail, reply_text, citations, suggestion_text," +
        " suggestion_citations, suggestion_warnings, summary, model, input_tokens, output_tokens, error" +
        ") values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) returning id",
      [
        conversationId,
        messageId,
        r.mode,
        r.language,
        r.intent,
        r.risk_flags,
        r.confidence,
        r.decision,
        r.escalation_reason,
        r.escalation_detail,
        r.reply_text,
        JSON.stringify(r.citations),
        r.suggestion_text,
        JSON.stringify(r.suggestion_citations),
        r.suggestion_warnings,
        r.summary === null || r.summary === undefined ? null : JSON.stringify(r.summary),
        r.model,
        r.input_tokens,
        r.output_tokens,
        r.error,
      ],
    );
    const decisionId = inserted.rows[0]!.id;
    const outboundMessageIds: string[] = [];

    const addOutbound = async (body: string, buttons?: { id: string; title: string }[]) => {
      const status = channel === "test_chat" ? "delivered" : "pending";
      const out = await client.query<{ id: string }>(
        "insert into messages (conversation_id, channel, direction, author, body, delivery_status, buttons) values ($1,$2,'outbound','ai',$3,$4,$5) returning id",
        [conversationId, channel, body, status, buttons?.length ? JSON.stringify(buttons) : null],
      );
      outboundMessageIds.push(out.rows[0]!.id);
    };

    if (outcome.decision === "auto_reply") {
      await addOutbound(outcome.reply, outcome.buttons);
    } else if (outcome.decision === "escalate" && outcome.holdingText) {
      await addOutbound(outcome.holdingText);
    }
    // 'draft' (shadow) stores the suggestion in the decision row; a human sends it. The staff
    // alert is handled by the handoff layer.

    const status = outcome.decision === "auto_reply" ? "open" : "needs_human";
    await client.query("update conversations set status = $1, last_message_at = now() where id = $2", [status, conversationId]);

    return { decisionId, outboundMessageIds };
  });
}

export type ActivityRow = {
  created_at: Date;
  channel: Channel;
  decision: string;
  intent: string | null;
  escalation_reason: string | null;
  reply_text: string | null;
};

// Recent AI decisions for the Activity page (read-only). The customer's own message is not shown
// here; the reply/summary and the reason are.
export async function recentActivity(db: Queryable, limit = 50): Promise<ActivityRow[]> {
  const { rows } = await db.query<ActivityRow>(
    "select d.created_at, c.channel, d.decision, d.intent, d.escalation_reason, d.reply_text" +
      " from decisions d join conversations c on c.id = d.conversation_id" +
      " order by d.created_at desc limit $1",
    [limit],
  );
  return rows;
}

// Coexistence: a staff member replied from the WhatsApp Business app. Pause the bot on that
// conversation and record the staff message in the thread (and audit). Idempotent on the echo's
// provider id. Returns whether a conversation was found and paused.
export async function recordStaffEcho(
  db: pg.Pool,
  input: { customer: string; providerMessageId: string; body: string | null; pauseUntil: Date },
): Promise<{ paused: boolean }> {
  const convo = await db.query<{ id: string }>(
    "select id from conversations where channel = 'whatsapp' and customer_handle = $1 order by last_message_at desc limit 1",
    [input.customer],
  );
  const conversationId = convo.rows[0]?.id;
  if (!conversationId) return { paused: false };

  await db.query(
    "insert into messages (conversation_id, channel, direction, author, body, provider_message_id, delivery_status)" +
      " values ($1, 'whatsapp', 'outbound', 'human', $2, $3, 'delivered')" +
      " on conflict (provider_message_id) where provider_message_id is not null do nothing",
    [conversationId, input.body ?? "[staff replied from the WhatsApp app]", input.providerMessageId],
  );
  await db.query("update conversations set paused_until = $2, status = 'needs_human', last_message_at = now() where id = $1", [
    conversationId,
    input.pauseUntil,
  ]);
  return { paused: true };
}

// WhatsApp reported (status webhook) that a message it had accepted could not be delivered: the
// send succeeded, so dispatch marked it delivered, but the customer never got it. Mark it failed and
// put the conversation in front of a person; failed-delivery.ts alerts staff. Idempotent: a message
// already failed is left as it is. Returns how many messages changed (0 for an id we never sent).
export async function markProviderDeliveryFailed(
  db: pg.Pool,
  input: { channel: Channel; providerMessageId: string; error: string },
): Promise<number> {
  const { rows } = await db.query<{ conversation_id: string }>(
    "update messages set delivery_status = 'failed', delivery_error = $3, claimed_at = null" +
      " where provider_message_id = $2 and channel = $1 and direction = 'outbound' and delivery_status <> 'failed'" +
      " returning conversation_id",
    [input.channel, input.providerMessageId, `${input.channel === "whatsapp" ? "WhatsApp" : "Provider"} reported it undelivered: ${input.error}`.slice(0, 1000)],
  );
  if (rows.length) {
    await db.query("update conversations set status = 'needs_human' where id = any($1::uuid[])", [rows.map((r) => r.conversation_id)]);
  }
  return rows.length;
}

// A business-started template message (COD confirmation, cart reminder), recorded in the customer's
// WhatsApp thread so staff see what was sent, and so the conversation exists when the customer
// taps a button. Stored already delivered: Meta accepted it before this is called.
export async function recordTemplateMessage(
  db: pg.Pool,
  input: { phone: string; customerName: string | null; body: string; providerMessageId: string },
): Promise<string> {
  const conversationId = await ensureConversation(db, {
    channel: "whatsapp",
    customerName: (input.customerName ?? "").trim() || input.phone,
    customerHandle: input.phone,
  });
  await db.query(
    "insert into messages (conversation_id, channel, direction, author, body, provider_message_id, delivery_status)" +
      " values ($1, 'whatsapp', 'outbound', 'ai', $2, $3, 'delivered')" +
      " on conflict (provider_message_id) where provider_message_id is not null do nothing",
    [conversationId, input.body.slice(0, 20000), input.providerMessageId],
  );
  return conversationId;
}

// Fill a template body's {{n}} with its values, for the copy kept in the thread.
export function renderTemplate(body: string, values: string[]): string {
  return body.replace(/\{\{(\d+)\}\}/g, (_, n: string) => values[Number(n) - 1] ?? "");
}
