import type pg from "pg";
import { z } from "zod";
import { clientConfig } from "../../client/config.ts";
import type { KnowledgeStructurer } from "../core/types.ts";
import { ESCALATION_LABEL, type EscalationReason } from "../core/policy.ts";
import { recentActivity } from "../db/repo.ts";
import { consentCounts } from "../db/contacts.ts";
import { jobRuns } from "../db/job-runs.ts";
import { importFromUrl } from "../knowledge/import.ts";
import { mrkdwnEscape } from "../slack-inbox/blocks.ts";
import { broadcastModal } from "./views.ts";
import { ONLY_ADMINS, auditAdmin, isAdmin, type PanelDeps } from "./panel.ts";
import { postDraftsForReview } from "./policies.ts";

// `/support …`: answers only the person who asked (ephemeral). Quick reads are answered inline;
// an import runs in the background task and answers through the command's response_url.

export const CommandPayload = z
  .object({
    command: z.string(),
    text: z.string().default(""),
    user_id: z.string(),
    channel_id: z.string().default(""),
    trigger_id: z.string().optional(),
    response_url: z.string().optional(),
  })
  .loose();
export type Command = z.infer<typeof CommandPayload>;

export type CommandAnswer = { text: string; queue?: boolean };

export const HELP = [
  "*/support* commands:",
  "• `/support status`: today's numbers",
  "• `/support activity`: the latest decisions (intent, decision, reason)",
  "• `/support order <number>`: an order the store sync knows about",
  "• `/support policies`: post drafts waiting for review to the admin channel",
  "• `/support import <url>`: read a website's policies into drafts (admins)",
  "• `/support broadcast`: send an approved template to opted-in contacts (admins)",
  "Settings are in the app's *Home* tab.",
].join("\n");

export function parseCommand(text: string): { name: string; arg: string } {
  const [name = "", ...rest] = text.trim().split(/\s+/);
  return { name: name.toLowerCase(), arg: rest.join(" ").trim() };
}

export async function handleCommand(deps: PanelDeps, c: Command): Promise<CommandAnswer> {
  const { name, arg } = parseCommand(c.text);
  const admin = isAdmin(c.user_id, deps.config ?? clientConfig);
  const denied = async (attempted: string): Promise<CommandAnswer> => {
    await auditAdmin(deps, c.user_id, "denied", { attempted });
    return { text: ONLY_ADMINS };
  };
  switch (name) {
    case "status":
      return { text: await statusText(deps.db) };
    case "activity":
      return { text: await activityText(deps.db) };
    case "order":
      if (!arg) return { text: "Give an order number, e.g. `/support order 1001`." };
      return { text: await orderText(deps.db, arg) };
    case "policies": {
      const posted = await postDraftsForReview(deps.db, deps.slack, (deps.config ?? clientConfig).slackAdminChannelId);
      const { rows } = await deps.db.query<{ status: string; n: number }>("select status, count(*)::int as n from articles group by status");
      const n = (s: string) => rows.find((r) => r.status === s)?.n ?? 0;
      return { text: `Policies: ${n("approved")} approved, ${n("draft")} draft, ${n("archived")} rejected. ${posted ? `Posted ${posted} draft(s) for review in the admin channel.` : "No new drafts to post."}` };
    }
    case "import": {
      if (!admin) return denied("import");
      if (!/^https?:\/\/\S+$/i.test(arg)) return { text: "Give the website's address, e.g. `/support import https://shop.example`." };
      await auditAdmin(deps, c.user_id, "policy_import", { url: arg });
      return { text: `Reading ${mrkdwnEscape(arg)}… The drafts will appear in the admin channel for review.`, queue: true };
    }
    case "broadcast": {
      if (!admin) return denied("broadcast");
      if (!(deps.config ?? clientConfig).modules.includes("broadcasts")) return { text: "Broadcasts are not part of this deployment." };
      if (!c.trigger_id) return { text: "Open the app's Home tab and use *New broadcast*." };
      await deps.slack.openView(c.trigger_id, broadcastModal(await consentCounts(deps.db)));
      return { text: "Opening the broadcast form…" };
    }
    default:
      return { text: HELP };
  }
}

// The background half of `/support import <url>`.
export async function runImportCommand(deps: PanelDeps & { structurer: KnowledgeStructurer | null }, c: Command): Promise<string> {
  const { arg } = parseCommand(c.text);
  const answer = async (text: string) => {
    if (c.response_url) await deps.slack.respond(c.response_url, { text });
  };
  if (!deps.structurer) {
    await answer("Import is not available: ANTHROPIC_API_KEY is not set.");
    return "unavailable";
  }
  try {
    const r = await importFromUrl(deps.db, deps.structurer, arg);
    const posted = await postDraftsForReview(deps.db, deps.slack, (deps.config ?? clientConfig).slackAdminChannelId);
    await answer(`Imported ${r.articlesCreated} draft(s) from ${r.pagesImported ?? 0} page(s); ${posted} posted for review in the admin channel.`);
    return "imported";
  } catch (error) {
    // A site we cannot read is the person's to fix, not a retry: answer and finish.
    await answer(`Import failed: ${(error as Error).message}`);
    return "failed";
  }
}

// ── Read-only answers ─────────────────────────────────────────────────────────────────────────

export async function statusText(db: pg.Pool, timezone = clientConfig.timezone): Promise<string> {
  const { rows } = await db.query<{ conversations: number; auto: number; drafts: number; escalated: number; open: number; failed: number; errors: number }>(
    "with since as (select (date_trunc('day', now() at time zone $1) at time zone $1) as t)" +
      " select" +
      "  (select count(distinct conversation_id)::int from messages, since where direction = 'inbound' and created_at >= since.t) as conversations," +
      "  (select count(*)::int from decisions, since where decision = 'auto_reply' and created_at >= since.t) as auto," +
      "  (select count(*)::int from decisions, since where decision = 'draft' and created_at >= since.t) as drafts," +
      "  (select count(*)::int from decisions, since where decision = 'escalate' and created_at >= since.t) as escalated," +
      "  (select count(*)::int from conversations where status = 'needs_human') as open," +
      "  (select count(*)::int from messages, since where direction = 'outbound' and delivery_status = 'failed' and created_at >= since.t) as failed," +
      "  (select count(*)::int from decisions, since where escalation_reason = 'system_error' and created_at >= since.t) as errors",
    [timezone],
  );
  const r = rows[0]!;
  const jobs = (await jobRuns(db)).filter((j) => j.last_error);
  return [
    `*Today* (${mrkdwnEscape(timezone)})`,
    `• Conversations: ${r.conversations}`,
    `• Answered automatically: ${r.auto}`,
    `• Drafts for your team: ${r.drafts}`,
    `• Escalated to a person: ${r.escalated}`,
    `• Open handoffs (all days): ${r.open}`,
    `• Failures: ${r.failed} undelivered repl${r.failed === 1 ? "y" : "ies"}, ${r.errors} processing error(s)`,
    ...(jobs.length ? ["", "*Jobs with a problem*", ...jobs.map((j) => `• ${j.name}: ${mrkdwnEscape(j.last_error!.slice(0, 200))}`)] : []),
  ].join("\n");
}

export async function activityText(db: pg.Pool, limit = 15): Promise<string> {
  const rows = await recentActivity(db, limit);
  if (!rows.length) return "No decisions yet.";
  const lines = rows.map((r) => {
    const when = r.created_at.toISOString().slice(5, 16).replace("T", " ");
    const reason = r.escalation_reason ? ` · ${ESCALATION_LABEL[r.escalation_reason as EscalationReason] ?? r.escalation_reason}` : "";
    return `• \`${when}\` ${r.channel} · ${r.intent ?? "?"} · *${r.decision}*${mrkdwnEscape(reason)}`;
  });
  return [`*Latest ${rows.length} decisions* (UTC; the customer's words are in the inbox threads)`, ...lines].join("\n");
}

type OrderRow = { order_number: string; customer_name: string | null; phone: string | null; items_summary: string; placed_at: Date; payment_method: string | null; cod_status: string; cod_detail: string | null; total_cents: string | null; currency: string | null };

export async function orderText(db: pg.Pool, reference: string): Promise<string> {
  const ref = reference.replace(/^#/, "").trim();
  const { rows } = await db.query<OrderRow>(
    "select order_number, customer_name, phone, items_summary, placed_at, payment_method, cod_status, cod_detail, total_cents::text, currency" +
      " from store_orders where ltrim(order_number, '#') = $1 order by placed_at desc limit 3",
    [ref],
  );
  if (!rows.length) return `No order ${mrkdwnEscape(ref)} in the synced orders (only orders the COD sync has read are kept here; check the store itself).`;
  return rows
    .map((o) =>
      [
        `*Order ${mrkdwnEscape(o.order_number)}*, placed ${o.placed_at.toISOString().slice(0, 16).replace("T", " ")} UTC`,
        `• Customer: ${mrkdwnEscape(o.customer_name ?? "?")}${o.phone ? ` (${o.phone})` : ""}`,
        `• Items: ${mrkdwnEscape(o.items_summary || "?")}`,
        ...(o.total_cents ? [`• Total: ${(Number(o.total_cents) / 100).toFixed(2)} ${o.currency ?? ""}`.trimEnd()] : []),
        `• Payment: ${mrkdwnEscape(o.payment_method ?? "?")}; COD confirmation: ${o.cod_status.replace(/_/g, " ")}${o.cod_detail ? ` (${mrkdwnEscape(o.cod_detail)})` : ""}`,
      ].join("\n"),
    )
    .join("\n\n");
}
