import { ESCALATION_LABEL, type EscalationReason } from "../core/policy.ts";
import type { Outcome } from "../core/pipeline.ts";

// What a staff alert says when a conversation needs a person. Pure, so the content rules are
// tested: the customer's own words NEVER go out — only the AI's short staff summary (email), and
// the WhatsApp alert carries no summary at all (a phone lock screen would show it). Every alert
// links to the settings page, where the conversation can be read.

const SUMMARY_MAX = 200;

export function shorten(text: string, max = SUMMARY_MAX): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
}

// Why this conversation needs a person, in words a staff member can act on.
export function reasonLabel(outcome: Outcome): string {
  if (outcome.decision === "draft") return "A draft reply is waiting for your approval";
  if (outcome.decision === "escalate") return ESCALATION_LABEL[outcome.reason as EscalationReason] ?? "Needs a person";
  return "Needs a person";
}

// The AI's staff summary, never the customer's message. Only present for escalations.
export function summaryOf(outcome: Outcome): string | null {
  if (outcome.decision !== "escalate") return null;
  const s = outcome.summary?.summary;
  return typeof s === "string" && s.trim() ? shorten(s) : null;
}

export type StaffAlert = {
  emailSubject: string;
  emailBody: string;
  // The three values for the maton_team_alert WhatsApp template: business, reason, link.
  whatsappValues: [string, string, string];
};

export function buildStaffAlert(input: {
  businessName: string;
  outcome: Outcome;
  link: string;
}): StaffAlert {
  return buildStaffAlertFor({
    businessName: input.businessName,
    reason: reasonLabel(input.outcome),
    summary: summaryOf(input.outcome),
    link: input.link,
  });
}

// The same alert for a handoff that is not a pipeline decision (a reply that could not be
// delivered). `summary` must never be the customer's own words.
export function buildStaffAlertFor(input: { businessName: string; reason: string; summary: string | null; link: string }): StaffAlert {
  const reason = input.reason;
  const summary = input.summary ? shorten(input.summary) : null;
  const emailBody = [
    `A customer conversation for ${input.businessName} needs a person.`,
    "",
    `Why: ${reason}`,
    ...(summary ? ["", `Summary: ${summary}`] : []),
    "",
    `Open it here: ${input.link}`,
    "",
    "The customer's own message is not included here on purpose — open the conversation to read it.",
  ].join("\n");
  return {
    emailSubject: `${input.businessName}: a conversation needs a person`,
    emailBody,
    whatsappValues: [shorten(input.businessName, 60), shorten(reason, 120), input.link],
  };
}
