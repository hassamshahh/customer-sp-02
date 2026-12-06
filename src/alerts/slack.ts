import { clientConfig } from "../../client/config.ts";
import { env } from "../config/env.ts";
import type { SlackApi } from "../core/types.ts";
import { SlackWebApi } from "../integrations/slack/client.ts";

// Alerts in the client's Slack admin channel, posted by the Slack app's bot (the same app that runs
// the inbox and the control panel). A private staff channel in the client's own workspace, not a
// phone lock screen: handoff alerts carry the reason + AI summary like the email (invariant 7,
// team-alert rules); owner alerts, failed deliveries and the weekly report go here too.

export type SlackOutcome = { ok: true } | { ok: false; error: string };
export type PostSlack = (text: string) => Promise<SlackOutcome>;

const SECTION_MAX = 3000;

// Slack treats <, > and & as control characters (<!channel>, <url|label>) even in plain text.
export function slackEscape(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function slackConfigured(): boolean {
  return Boolean(env().SLACK_BOT_TOKEN && clientConfig.slackAdminChannelId);
}

// A link that opens a channel in Slack (desktop or phone), for alerts that leave Slack (email,
// the WhatsApp alert template). The inbox channel when there is one, else the admin channel.
export function slackLink(channel: string | null | undefined = clientConfig.slackInbox?.channelId ?? clientConfig.slackAdminChannelId): string {
  return channel ? `https://slack.com/app_redirect?channel=${channel}` : "Slack";
}

// Plain text in plain_text sections: a summary must never turn into a link or a mention.
export function plainBlocks(text: string): { type: string; text: { type: string; text: string; emoji: boolean } }[] {
  const out = [];
  for (let i = 0; i < text.length && out.length < 10; i += SECTION_MAX) {
    out.push({ type: "section", text: { type: "plain_text", text: text.slice(i, i + SECTION_MAX), emoji: false } });
  }
  return out;
}

export async function postToSlack(
  text: string,
  slack: SlackApi | null = env().SLACK_BOT_TOKEN ? new SlackWebApi(env().SLACK_BOT_TOKEN!) : null,
  channel: string | null | undefined = clientConfig.slackAdminChannelId,
): Promise<SlackOutcome> {
  if (!slack) return { ok: false, error: "SLACK_BOT_TOKEN is not set" };
  if (!channel) return { ok: false, error: "slackAdminChannelId is not set in client/config.ts" };
  try {
    await slack.postMessage({ channel, text: slackEscape(text).slice(0, 3900), blocks: plainBlocks(text) });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}
