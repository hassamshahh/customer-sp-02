import { describe, expect, it } from "vitest";
import { postToSlack, slackEscape } from "./slack.ts";

const URL_ = "https://hooks.slack.com/services/T0/B0/x";

describe("postToSlack", () => {
  it("posts plain text, with Slack's control characters escaped", async () => {
    const calls: { url: string; body: string }[] = [];
    const fake = (async (url: string, init: RequestInit) => {
      calls.push({ url, body: String(init.body) });
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;
    expect(await postToSlack("Why: refund <!channel> & more", fake, URL_)).toEqual({ ok: true });
    expect(calls[0]!.url).toBe(URL_);
    expect(JSON.parse(calls[0]!.body)).toEqual({ text: "Why: refund &lt;!channel&gt; &amp; more", mrkdwn: false });
  });

  it("returns Slack's refusal instead of throwing", async () => {
    const fake = (async () => new Response("no_service", { status: 404 })) as unknown as typeof fetch;
    expect(await postToSlack("x", fake, URL_)).toEqual({ ok: false, error: "Slack answered HTTP 404: no_service" });
    const down = (async () => {
      throw new Error("ENOTFOUND");
    }) as unknown as typeof fetch;
    expect(await postToSlack("x", down, URL_)).toEqual({ ok: false, error: "Slack could not be reached: ENOTFOUND" });
  });

  it("says when no webhook is set", async () => {
    expect(await postToSlack("x", fetch, undefined)).toEqual({ ok: false, error: "SLACK_WEBHOOK_URL is not set" });
  });

  it("escapes only what Slack treats specially", () => {
    expect(slackEscape("Order #12: <b> & 'ok'")).toBe("Order #12: &lt;b&gt; &amp; 'ok'");
  });
});
