import { describe, expect, it } from "vitest";
import { plainBlocks, postToSlack, slackEscape, slackLink } from "./slack.ts";
import { FakeSlack } from "../integrations/slack/fake.ts";

describe("postToSlack (admin channel)", () => {
  it("posts plain text to the admin channel, never as mrkdwn", async () => {
    const slack = new FakeSlack();
    expect(await postToSlack("Why: refund <!channel> & more", slack, "CADMIN01")).toEqual({ ok: true });
    expect(slack.posts[0]!.channel).toBe("CADMIN01");
    expect(slack.posts[0]!.text).toBe("Why: refund &lt;!channel&gt; &amp; more");
    expect(slack.posts[0]!.blocks).toEqual([{ type: "section", text: { type: "plain_text", text: "Why: refund <!channel> & more", emoji: false } }]);
  });

  it("returns Slack's refusal instead of throwing", async () => {
    const slack = new FakeSlack();
    slack.failNext = new Error("Slack chat.postMessage: channel_not_found");
    expect(await postToSlack("x", slack, "CADMIN01")).toEqual({ ok: false, error: "Slack chat.postMessage: channel_not_found" });
  });

  it("says what is missing", async () => {
    expect(await postToSlack("x", null, "CADMIN01")).toEqual({ ok: false, error: "SLACK_BOT_TOKEN is not set" });
    expect(await postToSlack("x", new FakeSlack(), null)).toEqual({ ok: false, error: "slackAdminChannelId is not set in client/config.ts" });
  });

  it("splits long text into sections within Slack's limit", () => {
    const blocks = plainBlocks("a".repeat(6500));
    expect(blocks.map((b) => b.text.text.length)).toEqual([3000, 3000, 500]);
  });

  it("escapes only what Slack treats specially", () => {
    expect(slackEscape("Order #12: <b> & 'ok'")).toBe("Order #12: &lt;b&gt; &amp; 'ok'");
  });

  it("links to a channel through Slack's redirect", () => {
    expect(slackLink("CINBOX01")).toBe("https://slack.com/app_redirect?channel=CINBOX01");
    expect(slackLink(null)).toBe("Slack");
  });
});
