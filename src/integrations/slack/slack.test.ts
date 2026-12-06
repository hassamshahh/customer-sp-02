import { describe, expect, it } from "vitest";
import { slackSignature, verifySlackSignature } from "./verify.ts";
import { PermanentSlackError, SlackWebApi, TransientSlackError } from "./client.ts";

const NOW = new Date("2026-12-05T12:00:00Z");
const ts = String(Math.floor(NOW.getTime() / 1000));

describe("verifySlackSignature", () => {
  const body = "token=x&payload=%7B%7D";
  it("accepts a valid signature", () => {
    expect(verifySlackSignature({ rawBody: body, timestamp: ts, signature: slackSignature(body, ts, "secret"), secret: "secret", now: NOW })).toEqual({ ok: true });
  });
  it("refuses a bad signature or a changed body", () => {
    expect(verifySlackSignature({ rawBody: body, timestamp: ts, signature: slackSignature(body, ts, "other"), secret: "secret", now: NOW })).toEqual({ ok: false, reason: "mismatch" });
    expect(verifySlackSignature({ rawBody: `${body}x`, timestamp: ts, signature: slackSignature(body, ts, "secret"), secret: "secret", now: NOW })).toEqual({ ok: false, reason: "mismatch" });
  });
  it("refuses a stale timestamp (replay) and missing headers", () => {
    const old = String(Number(ts) - 6 * 60);
    expect(verifySlackSignature({ rawBody: body, timestamp: old, signature: slackSignature(body, old, "secret"), secret: "secret", now: NOW })).toEqual({ ok: false, reason: "stale" });
    expect(verifySlackSignature({ rawBody: body, timestamp: null, signature: "v0=x", secret: "secret", now: NOW })).toEqual({ ok: false, reason: "missing" });
  });
});

function fakeFetch(status: number, body: unknown, headers: Record<string, string> = {}): { fetch: typeof fetch; calls: { url: string; body: unknown; auth: string }[] } {
  const calls: { url: string; body: unknown; auth: string }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)), auth: (init.headers as Record<string, string>).Authorization ?? "" });
    return new Response(JSON.stringify(body), { status, headers });
  }) as unknown as typeof fetch;
  return { fetch: f, calls };
}

describe("SlackWebApi", () => {
  it("posts with the bot token and returns the message ts", async () => {
    const f = fakeFetch(200, { ok: true, channel: "C1", ts: "1.2" });
    const api = new SlackWebApi("xoxb-1", f.fetch);
    expect(await api.postMessage({ channel: "C1", text: "hi", threadTs: "1.1" })).toEqual({ channel: "C1", ts: "1.2" });
    expect(f.calls[0]).toMatchObject({ url: "https://slack.com/api/chat.postMessage", auth: "Bearer xoxb-1", body: { channel: "C1", thread_ts: "1.1" } });
  });
  it("asks for a permalink with a form body (Slack refuses JSON there) and accepts only slack.com links", async () => {
    const seen: { type: string; body: string }[] = [];
    const answer = (permalink: string) =>
      (async (_url: string, init: RequestInit) => {
        seen.push({ type: (init.headers as Record<string, string>)["Content-Type"] ?? "", body: String(init.body) });
        return new Response(JSON.stringify({ ok: true, permalink }), { status: 200 });
      }) as unknown as typeof fetch;
    const link = await new SlackWebApi("x", answer("https://shop.slack.com/archives/C1/p12")).permalink("C1", "1.2");
    expect(link).toBe("https://shop.slack.com/archives/C1/p12");
    expect(seen[0]).toEqual({ type: "application/x-www-form-urlencoded", body: "channel=C1&message_ts=1.2" });
    const err = await new SlackWebApi("x", answer("https://evil.example/slack.com/")).permalink("C1", "1.2").catch((e) => e);
    expect(err).toBeInstanceOf(PermanentSlackError);
  });
  it("treats HTTP 429 as transient, with Retry-After", async () => {
    const api = new SlackWebApi("x", fakeFetch(429, {}, { "retry-after": "7" }).fetch);
    const err = await api.postMessage({ channel: "C1", text: "x" }).catch((e) => e);
    expect(err).toBeInstanceOf(TransientSlackError);
    expect(err.retryAfterSeconds).toBe(7);
  });
  it("treats a refused token or unknown channel as permanent", async () => {
    const err = await new SlackWebApi("x", fakeFetch(200, { ok: false, error: "channel_not_found" }).fetch).postMessage({ channel: "C9", text: "x" }).catch((e) => e);
    expect(err).toBeInstanceOf(PermanentSlackError);
    expect(err.code).toBe("channel_not_found");
  });
  it("treats Slack-side errors as transient", async () => {
    const err = await new SlackWebApi("x", fakeFetch(200, { ok: false, error: "internal_error" }).fetch).updateMessage({ channel: "C1", ts: "1", text: "x" }).catch((e) => e);
    expect(err).toBeInstanceOf(TransientSlackError);
  });
  it("falls back to the user id when a name cannot be read", async () => {
    expect(await new SlackWebApi("x", fakeFetch(200, { ok: false, error: "missing_scope" }).fetch).userName("U1")).toBe("U1");
    expect(await new SlackWebApi("x", fakeFetch(200, { ok: true, user: { profile: { display_name: "Ayesha" } } }).fetch).userName("U1")).toBe("Ayesha");
  });
});
