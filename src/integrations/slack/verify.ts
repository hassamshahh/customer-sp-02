import { createHmac, timingSafeEqual } from "node:crypto";

// Slack request signing (v0): HMAC-SHA256 of "v0:{timestamp}:{raw body}" with the app's signing
// secret, compared in constant time, and refused when the timestamp is more than five minutes off
// (a replayed request). Checked on the raw body, before anything is parsed.
export const SLACK_SIGNATURE_MAX_AGE_SECONDS = 5 * 60;

export function slackSignature(rawBody: string, timestamp: string, secret: string): string {
  return `v0=${createHmac("sha256", secret).update(`v0:${timestamp}:${rawBody}`).digest("hex")}`;
}

export function verifySlackSignature(input: {
  rawBody: string;
  timestamp: string | null | undefined;
  signature: string | null | undefined;
  secret: string;
  now?: Date;
}): { ok: true } | { ok: false; reason: "missing" | "stale" | "mismatch" } {
  const { rawBody, timestamp, signature, secret } = input;
  if (!timestamp || !signature || !secret) return { ok: false, reason: "missing" };
  const ts = Number(timestamp);
  const nowSeconds = Math.floor((input.now ?? new Date()).getTime() / 1000);
  if (!Number.isInteger(ts) || Math.abs(nowSeconds - ts) > SLACK_SIGNATURE_MAX_AGE_SECONDS) return { ok: false, reason: "stale" };
  const expected = Buffer.from(slackSignature(rawBody, timestamp, secret));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return { ok: false, reason: "mismatch" };
  return { ok: true };
}
