import type pg from "pg";
import { clientConfig } from "../../client/config.ts";
import type { ClientConfig } from "../config/client.ts";
import { env } from "../config/env.ts";
import { PermanentCrmError, type CrmContact, type CrmConversationEntry, type CrmSync } from "../core/types.ts";
import { ESCALATION_LABEL, type EscalationReason } from "../core/policy.ts";
import { getEnabledModules } from "../db/settings.ts";
import { HubSpotCrm } from "../integrations/hubspot/client.ts";

// CRM sync (module crm_sync): one background task per audited decision, never in the reply path.
// Idempotent: the contact id is kept on the conversation and the note id on the sync row, so a retry
// updates the same contact and writes no second note. Transient errors are retried by the task; a
// permanent one is stored (crm_syncs.error) for owner alerts and App Home, and not retried.

export type CrmConfig = NonNullable<ClientConfig["crm"]>;
export const CRM_DEFAULTS: CrmConfig = { provider: "hubspot", sendTranscript: false, tagProperty: "support_tags", tags: [] };

// Industries whose conversations must never reach a CRM in full (Phase 5's clinic pack): no summary,
// no intent, no transcript, whatever the config says.
export type CrmIndustry = "ecommerce" | "clinic";

export function liveCrm(config: CrmConfig = clientConfig.crm ?? CRM_DEFAULTS): CrmSync | null {
  const token = env().HUBSPOT_ACCESS_TOKEN;
  return token ? new HubSpotCrm(token, config.tagProperty) : null;
}

// Built into this deployment and switched on.
export async function crmEnabled(db: pg.Pool, config: Pick<ClientConfig, "modules"> = clientConfig): Promise<boolean> {
  return config.modules.includes("crm_sync") && (await getEnabledModules(db)).includes("crm_sync");
}

type Row = {
  decision_id: string;
  conversation_id: string;
  message_id: string;
  created_at: Date;
  intent: string | null;
  decision: CrmConversationEntry["decision"];
  escalation_reason: string | null;
  summary: { summary?: unknown } | null;
  channel: string;
  customer_name: string;
  customer_handle: string | null;
  slack_channel_id: string | null;
  slack_thread_ts: string | null;
  crm_contact_id: string | null;
};

export function crmContact(r: Pick<Row, "channel" | "customer_name" | "customer_handle">): CrmContact {
  const handle = r.customer_handle?.trim() || null;
  const isEmail = Boolean(handle?.includes("@"));
  return {
    name: r.customer_name?.trim() || null,
    phone: handle && !isEmail ? (handle.startsWith("+") ? handle : `+${handle.replace(/\D/g, "")}`) : null,
    email: handle && isEmail ? handle.toLowerCase() : null,
  };
}

export function slackThreadLink(channel: string | null, ts: string | null): string | null {
  return channel && ts ? `https://slack.com/archives/${channel}/p${ts.replace(".", "")}` : null;
}

// Pure: exactly what leaves for the CRM (data minimisation).
export function crmEntry(r: Row, opts: { sendTranscript: boolean; industry: CrmIndustry; transcript: string | null }): CrmConversationEntry {
  const clinical = opts.industry === "clinic";
  const summary = typeof r.summary?.summary === "string" && r.summary.summary.trim() ? r.summary.summary.trim().slice(0, 500) : null;
  return {
    at: r.created_at.toISOString(),
    channel: r.channel,
    intent: clinical ? null : r.intent,
    decision: r.decision,
    // The reason label only, never the risk flags or escalation detail.
    reason: r.escalation_reason ? (ESCALATION_LABEL[r.escalation_reason as EscalationReason] ?? r.escalation_reason) : null,
    summary: clinical ? null : summary,
    slackLink: slackThreadLink(r.slack_channel_id, r.slack_thread_ts),
    transcript: clinical || !opts.sendTranscript ? null : opts.transcript,
  };
}

// Tags from the config rules (data, not code).
export function crmTags(rules: CrmConfig["tags"], r: Pick<Row, "decision" | "intent" | "escalation_reason">, newContact: boolean): string[] {
  const tags = rules
    .filter(
      (t) =>
        (t.decision === undefined || t.decision === r.decision) &&
        (t.intent === undefined || t.intent === r.intent) &&
        (t.reason === undefined || t.reason === r.escalation_reason) &&
        (t.newContact === undefined || t.newContact === newContact),
    )
    .map((t) => t.tag);
  return [...new Set(tags)];
}

async function transcriptUpTo(db: pg.Pool, conversationId: string, messageId: string): Promise<string> {
  const { rows } = await db.query<{ author: string; body: string }>(
    "select author, body from messages where conversation_id = $1 and created_at <= (select created_at from messages where id = $2)" +
      " order by created_at desc limit 30",
    [conversationId, messageId],
  );
  const who: Record<string, string> = { customer: "Customer", ai: "Assistant", human: "Staff" };
  return rows.reverse().map((m) => `${who[m.author] ?? m.author}: ${m.body}`).join("\n").slice(0, 10_000);
}

export type CrmSyncResult = { status: "synced" | "already_synced" | "not_found" | "off" | "failed"; problem?: string | null };

export async function runCrmSync(
  db: pg.Pool,
  decisionId: string,
  deps: { crm?: CrmSync | null; config?: CrmConfig; industry?: CrmIndustry } = {},
): Promise<CrmSyncResult> {
  const config = deps.config ?? clientConfig.crm ?? CRM_DEFAULTS;
  const crm = deps.crm !== undefined ? deps.crm : liveCrm(config);
  if (!crm) return { status: "off" };

  await db.query("insert into crm_syncs (decision_id) values ($1) on conflict (decision_id) do nothing", [decisionId]);
  const { rows } = await db.query<Row & { status: string; note_id: string | null }>(
    "select s.status, s.note_id, d.id as decision_id, d.conversation_id, d.message_id, d.created_at, d.intent, d.decision, d.escalation_reason, d.summary," +
      " c.channel, c.customer_name, c.customer_handle, c.slack_channel_id, c.slack_thread_ts, c.crm_contact_id" +
      " from crm_syncs s join decisions d on d.id = s.decision_id join conversations c on c.id = d.conversation_id where s.decision_id = $1",
    [decisionId],
  );
  const r = rows[0];
  if (!r) return { status: "not_found" };
  if (r.status === "done") return { status: "already_synced" };
  await db.query("update crm_syncs set attempts = attempts + 1, updated_at = now() where decision_id = $1", [decisionId]);

  try {
    const contact = await crm.upsertContact(crmContact(r), r.crm_contact_id);
    await db.query("update conversations set crm_contact_id = $2 where id = $1", [r.conversation_id, contact.id]);
    await db.query("update crm_syncs set contact_id = $2 where decision_id = $1", [decisionId, contact.id]);
    if (!r.note_id) {
      const transcript = config.sendTranscript ? await transcriptUpTo(db, r.conversation_id, r.message_id) : null;
      const note = await crm.logConversation(contact.id, crmEntry(r, { sendTranscript: config.sendTranscript, industry: deps.industry ?? clientConfig.industry, transcript }));
      await db.query("update crm_syncs set note_id = $2 where decision_id = $1", [decisionId, note.id]);
    }
    await crm.setTags(contact.id, crmTags(config.tags, r, contact.created));
    await db.query("update crm_syncs set status = 'done', error = null, synced_at = now(), updated_at = now() where decision_id = $1", [decisionId]);
    return { status: "synced" };
  } catch (error) {
    const message = (error as Error).message.slice(0, 1000);
    if (error instanceof PermanentCrmError) {
      await db.query("update crm_syncs set status = 'failed', error = $2, updated_at = now() where decision_id = $1", [decisionId, message]);
      return { status: "failed", problem: message };
    }
    // Transient: kept pending with the error, and the task retries.
    await db.query("update crm_syncs set error = $2, updated_at = now() where decision_id = $1", [decisionId, message]);
    throw error;
  }
}

export type CrmStatus = { lastSyncAt: Date | null; lastError: string | null; lastErrorAt: Date | null };

export async function crmStatus(db: pg.Pool): Promise<CrmStatus> {
  const { rows } = await db.query<{ last_sync: Date | null; last_error: string | null; last_error_at: Date | null }>(
    "select (select max(synced_at) from crm_syncs) as last_sync," +
      " (select error from crm_syncs where error is not null order by updated_at desc limit 1) as last_error," +
      " (select updated_at from crm_syncs where error is not null order by updated_at desc limit 1) as last_error_at",
  );
  const s = rows[0];
  return { lastSyncAt: s?.last_sync ?? null, lastError: s?.last_error ?? null, lastErrorAt: s?.last_error_at ?? null };
}
