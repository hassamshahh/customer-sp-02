import { createHmac, timingSafeEqual } from "node:crypto";

// Meta signs every webhook body with the app secret: X-Hub-Signature-256: sha256=<hex>.
//
// The signature covers the raw bytes exactly as sent. Parsing the JSON and re-serialising it
// changes whitespace and key order and the signature no longer matches, so the caller must read
// the body once, as text, and verify before parsing.

const PREFIX = "sha256=";

export function expectedSignature(rawBody: string, appSecret: string): string {
  return PREFIX + createHmac("sha256", appSecret).update(rawBody, "utf8").digest("hex");
}

export function verifySignature(rawBody: string, headerValue: string | null, appSecret: string): boolean {
  if (!headerValue) return false;
  const provided = headerValue.trim();
  if (!provided.startsWith(PREFIX)) return false;

  const expected = expectedSignature(rawBody, appSecret);
  // Both are fixed-length hex, so a length mismatch means a malformed header, not a timing leak.
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(provided, "utf8"), Buffer.from(expected, "utf8"));
}

export type VerificationQuery = {
  mode: string | null;
  token: string | null;
  challenge: string | null;
};

// Meta's one-off subscription handshake: echo hub.challenge back when the token matches.
export function verificationResponse(query: VerificationQuery, expectedToken: string): string | null {
  if (query.mode !== "subscribe") return null;
  if (!query.token || !query.challenge) return null;

  const provided = Buffer.from(query.token, "utf8");
  const expected = Buffer.from(expectedToken, "utf8");
  if (provided.length !== expected.length) return null;
  if (!timingSafeEqual(provided, expected)) return null;

  return query.challenge;
}
