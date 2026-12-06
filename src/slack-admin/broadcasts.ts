import type pg from "pg";
import { clientConfig } from "../../client/config.ts";
import { sendBroadcast, type BroadcastSender } from "../outreach/broadcast.ts";
import type { ViewSubmission } from "../slack-inbox/actions.ts";
import { auditAdmin, isAdmin, type PanelDeps } from "./panel.ts";

// The background half of a confirmed broadcast (admins only, opted-in contacts only, as before).
// At most once: the caller claims the Slack event before this runs, so a retry never messages
// everyone a second time. The result goes to the admin channel and the audit.

export async function claimOnce(db: pg.Pool, eventId: string): Promise<boolean> {
  const { rowCount } = await db.query("update slack_events set processed_at = now() where event_id = $1 and processed_at is null", [eventId]);
  return rowCount === 1;
}

export async function runBroadcast(deps: PanelDeps & { send?: BroadcastSender }, p: ViewSubmission): Promise<string> {
  const userId = p.user.id;
  const config = deps.config ?? clientConfig;
  if (!isAdmin(userId, config)) {
    await auditAdmin(deps, userId, "denied", { attempted: "broadcast" });
    return "denied";
  }
  let meta: { template?: unknown; language?: unknown };
  try {
    meta = JSON.parse(p.view.private_metadata) as typeof meta;
  } catch {
    return "ignored";
  }
  if (typeof meta.template !== "string" || typeof meta.language !== "string") return "ignored";
  const name = await deps.slack.userName(userId);
  let text: string;
  try {
    const r = await sendBroadcast(deps.db, { templateName: meta.template, language: meta.language }, deps.send);
    await auditAdmin(deps, userId, "broadcast", { template: meta.template, language: meta.language, audience: r.audience, sent: r.sent, failed: r.failed });
    text = `Broadcast \`${meta.template}\` by ${name}: sent to ${r.sent} of ${r.audience} opted-in contact(s)${r.failed ? `, ${r.failed} failed (${r.errors.slice(0, 3).join("; ")})` : ""}.`;
  } catch (error) {
    await auditAdmin(deps, userId, "broadcast", { template: meta.template, language: meta.language, error: (error as Error).message });
    text = `Broadcast \`${meta.template}\` by ${name} was not sent: ${(error as Error).message}`;
  }
  if (config.slackAdminChannelId) await deps.slack.postMessage({ channel: config.slackAdminChannelId, text });
  return "sent";
}
