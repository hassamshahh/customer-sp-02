import type pg from "pg";
import type { Queryable } from "../db/client.ts";
import { ESCALATION_LABEL, type EscalationReason } from "../core/policy.ts";

// A plain weekly summary, computed straight from the audit log (decisions). Self-contained: no
// inbox-outcome tracking, so it reports what the assistant decided, not how drafts were used.

export type WeeklyStats = {
  messages: number;
  autoReplied: number;
  drafted: number;
  handedToPerson: number;
  topReasons: { reason: string; count: number }[];
};

export async function computeWeekly(db: Queryable, sinceDays = 7): Promise<WeeklyStats> {
  const { rows } = await db.query<{ decision: string; escalation_reason: string | null; n: string }>(
    "select decision, escalation_reason, count(*)::text as n from decisions" +
      ` where created_at >= now() - ($1 || ' days')::interval group by decision, escalation_reason`,
    [String(sinceDays)],
  );
  const stats: WeeklyStats = { messages: 0, autoReplied: 0, drafted: 0, handedToPerson: 0, topReasons: [] };
  const reasons = new Map<string, number>();
  for (const r of rows) {
    const n = Number(r.n);
    stats.messages += n;
    if (r.decision === "auto_reply") stats.autoReplied += n;
    else if (r.decision === "draft") stats.drafted += n;
    else if (r.decision === "escalate") {
      stats.handedToPerson += n;
      if (r.escalation_reason) reasons.set(r.escalation_reason, (reasons.get(r.escalation_reason) ?? 0) + n);
    }
  }
  stats.topReasons = [...reasons.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([reason, count]) => ({ reason, count }));
  return stats;
}

// Nothing happened: skip the email, so a business that is not live yet gets no empty report.
export function worthSending(stats: WeeklyStats): boolean {
  return stats.messages > 0;
}

export function weeklyReportText(
  businessName: string,
  stats: WeeklyStats,
  slackLink: string,
): { subject: string; body: string } {
  const lines = [
    `Here is what the assistant did for ${businessName} in the last 7 days.`,
    "",
    `• Customer messages handled: ${stats.messages}`,
    `• Answered automatically: ${stats.autoReplied}`,
    `• Drafts prepared for your team: ${stats.drafted}`,
    `• Handed to a person: ${stats.handedToPerson}`,
  ];
  if (stats.topReasons.length) {
    lines.push("", "Why messages went to a person:");
    for (const r of stats.topReasons) {
      lines.push(`• ${ESCALATION_LABEL[r.reason as EscalationReason] ?? r.reason}: ${r.count}`);
    }
  }
  lines.push("", `Settings and policies are in Slack: ${slackLink}`);
  return { subject: `${businessName}: your week with the assistant`, body: lines.join("\n") };
}
