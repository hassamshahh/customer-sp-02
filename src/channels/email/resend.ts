import { emailInbound, emailSender, resendApiKey } from "../../config/channels.ts";
import { PermanentSendError, SEND_TIMEOUT_MS, TransientSendError, type ChannelSender, type OutboundMessage, type SendResult } from "../types.ts";
import { formatFrom, outboundMessageId, replySubject } from "./outbound.ts";

// Outbound email through Resend, used instead of Postmark when RESEND_API_KEY is set (October 2026:
// Postmark's account review was pending and it would only send to our own domain). Inbound email
// stays on Postmark either way.

const RESEND_URL = "https://api.resend.com/emails";

type ResendResponse = { id?: string; message?: string; name?: string };

export function buildResendPayload(message: OutboundMessage, sender: { address: string; name: string }, domain: string) {
  const rfcMessageId = outboundMessageId(message.messageId, domain);
  const headers: Record<string, string> = {
    "Message-ID": `<${rfcMessageId}>`,
  };
  // Marks the assistant's replies as generated, so another support system won't auto-answer them in
  // a loop. A staff member's reply is written by a person and goes out as ordinary mail.
  if (message.author !== "human") headers["Auto-Submitted"] = "auto-replied";
  if (message.replyToRfcId) {
    headers["In-Reply-To"] = `<${message.replyToRfcId}>`;
    headers.References = `<${message.replyToRfcId}>`;
  }
  return {
    payload: {
      from: formatFrom(message.senderName ?? sender.name, sender.address),
      to: [message.customerHandle],
      // Replies go to the workspace's own inbound address, which is how they come back to us.
      reply_to: message.connectionAddress ?? sender.address,
      subject: replySubject(message.subject),
      text: message.body,
      headers,
    },
    rfcMessageId,
  };
}

// Resend's error replies are { statusCode, name, message }. Only rate limits and outages are worth
// retrying; everything else (bad address, unverified domain, bad key) fails the same way again.
export function resendFailure(status: number, body: ResendResponse): PermanentSendError | TransientSendError {
  const detail = `${body.message ?? "no detail"} (HTTP ${status}${body.name ? `, ${body.name}` : ""})`;
  if (status === 401 || status === 403) return new PermanentSendError(`Resend rejected our credentials or domain: ${detail}`, "credentials");
  if (status === 429 || status >= 500) return new TransientSendError(`Resend is unavailable: ${detail}`, "unavailable");
  return new PermanentSendError(`Resend will not send this message: ${detail}`, "rejected");
}

async function post(payload: unknown, idempotencyKey: string | null, fetchImpl: typeof fetch) {
  const headers: Record<string, string> = { Authorization: `Bearer ${resendApiKey()}`, "Content-Type": "application/json" };
  // A retry of the same message (worker restart, timeout after Resend accepted it) is not sent twice.
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  const response = await fetchImpl(RESEND_URL, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  });
  const body = (await response.json().catch(() => ({}))) as ResendResponse;
  return { response, body };
}

export class ResendSender implements ChannelSender {
  readonly channel = "email";

  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  async send(message: OutboundMessage): Promise<SendResult> {
    const { payload, rfcMessageId } = buildResendPayload(message, emailSender(), emailInbound().domain);
    let result;
    try {
      result = await post(payload, `reply-${message.messageId}`, this.fetchImpl);
    } catch (error) {
      throw new TransientSendError(`Resend request failed: ${(error as Error).message}`, "network");
    }
    if (result.response.ok) return { providerMessageId: result.body.id?.trim() || rfcMessageId, rfcMessageId };
    throw resendFailure(result.response.status, result.body);
  }
}

// Plain-text notifications (owner alerts, team alerts, weekly reports) through Resend.
export async function sendResendText(
  message: { to: string[]; subject: string; body: string },
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const sender = emailSender();
  try {
    const { response, body } = await post(
      {
        from: formatFrom(sender.name, sender.address),
        to: message.to,
        subject: message.subject,
        text: message.body,
        headers: { "Auto-Submitted": "auto-generated" },
      },
      null,
      fetchImpl,
    );
    if (response.ok) return { ok: true };
    return { ok: false, error: `${body.message ?? "rejected"} (HTTP ${response.status})` };
  } catch (error) {
    return { ok: false, error: `request failed: ${(error as Error).message}` };
  }
}
