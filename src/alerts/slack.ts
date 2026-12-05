import { env } from "../config/env.ts";
import { SEND_TIMEOUT_MS } from "../channels/types.ts";

// Staff and owner alerts in the team's Slack channel, through a Slack Incoming Webhook (one URL per
// channel, made in the Slack app's settings). A Slack channel is the team's own space, not a phone
// lock screen, so the post carries the same reason + summary as the email; never the customer's
// own message (invariant 7, team-alert rules).

export type SlackOutcome = { ok: true } | { ok: false; error: string };
export type PostSlack = (text: string) => Promise<SlackOutcome>;

export const SLACK_WEBHOOK_PATTERN = /^https:\/\/hooks\.slack\.com\/services\/\S+$/;

// Slack treats <, > and & as control characters (<!channel>, <url|label>) even with mrkdwn off.
export function slackEscape(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function slackConfigured(): boolean {
  return Boolean(env().SLACK_WEBHOOK_URL);
}

export async function postToSlack(text: string, fetchImpl: typeof fetch = fetch, url = env().SLACK_WEBHOOK_URL): Promise<SlackOutcome> {
  if (!url) return { ok: false, error: "SLACK_WEBHOOK_URL is not set" };
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // mrkdwn off: the text is plain, and a summary must not turn into links or mentions.
      body: JSON.stringify({ text: slackEscape(text), mrkdwn: false }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    if (res.ok) return { ok: true };
    return { ok: false, error: `Slack answered HTTP ${res.status}: ${(await res.text()).slice(0, 200)}` };
  } catch (error) {
    return { ok: false, error: `Slack could not be reached: ${(error as Error).message}` };
  }
}
