import { emailProvider, emailSender, postmarkServerToken } from "../config/channels.ts";
import { env } from "../config/env.ts";
import { sendResendText } from "../channels/email/resend.ts";
import { SEND_TIMEOUT_MS } from "../channels/types.ts";

// Plain-text notifications (staff/owner alerts), separate from customer replies. Uses whichever
// email provider the client configured; a client with no email set up skips alerts quietly.

const POSTMARK_URL = "https://api.postmarkapp.com/email";
const ALERT_STREAM = "outbound";

export type SendOutcome = { ok: true } | { ok: false; error: string };

export function emailConfigured(): boolean {
  const e = env();
  return Boolean((e.RESEND_API_KEY || e.POSTMARK_SERVER_TOKEN) && e.EMAIL_FROM_ADDRESS);
}

export async function sendTextEmail(
  message: { to: string[]; subject: string; body: string },
  fetchImpl: typeof fetch = fetch,
): Promise<SendOutcome> {
  if (message.to.length === 0) return { ok: false, error: "no recipient" };
  if (emailProvider() === "resend") return sendResendText(message, fetchImpl);

  const sender = emailSender();
  let response: Response;
  try {
    response = await fetchImpl(POSTMARK_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-Postmark-Server-Token": postmarkServerToken(),
      },
      body: JSON.stringify({
        From: `${sender.name} <${sender.address}>`,
        To: message.to.join(","),
        Subject: message.subject,
        TextBody: message.body,
        MessageStream: ALERT_STREAM,
        TrackOpens: false,
        Headers: [{ Name: "Auto-Submitted", Value: "auto-generated" }],
      }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
  } catch (error) {
    return { ok: false, error: `request failed: ${(error as Error).message}` };
  }
  if (response.ok) {
    const body = (await response.json().catch(() => ({}))) as { ErrorCode?: number; Message?: string };
    if ((body.ErrorCode ?? 0) === 0) return { ok: true };
    return { ok: false, error: `${body.Message ?? "rejected"} (code ${body.ErrorCode})` };
  }
  return { ok: false, error: `HTTP ${response.status}` };
}
