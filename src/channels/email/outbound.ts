import { emailInbound, emailSender, postmarkServerToken } from "../../config/channels.ts";
import {
  PermanentSendError,
  SEND_TIMEOUT_MS,
  TransientSendError,
  type ChannelSender,
  type OutboundMessage,
  type SendResult,
} from "../types.ts";

const POSTMARK_URL = "https://api.postmarkapp.com/email";

// Postmark error codes that will never succeed on retry.
// https://postmarkapp.com/developer/api/overview#error-codes
const PERMANENT_ERROR_CODES = new Set([
  300, // invalid email request (malformed address, missing field)
  406, // inactive recipient: hard-bounced or marked spam, Postmark refuses to send
  409, // JSON required
  422, // unprocessable entity
  1101, // sender signature not confirmed
]);

type PostmarkResponse = { MessageID?: string; ErrorCode?: number; Message?: string };

// Our own Message-ID, derived from the row's uuid. Deterministic, so the id a customer's reply
// quotes in In-Reply-To always maps back to the message we sent, with nothing to store first.
export function outboundMessageId(messageId: string, domain: string): string {
  return `${messageId}@${domain}`;
}

export function replySubject(subject: string | null): string {
  const trimmed = (subject ?? "").trim();
  if (!trimmed) return "Re: your message";
  return /^re:\s/i.test(trimmed) ? trimmed : `Re: ${trimmed}`;
}

// Quotes a display name that contains characters RFC 5322 does not allow bare.
export function formatFrom(name: string | null, address: string): string {
  // Newlines would let a display name inject extra headers; quotes would end the quoted string.
  const clean = (name ?? "").replace(/["\\]/g, "").replace(/\s+/g, " ").trim();
  if (!clean) return address;
  return `"${clean}" <${address}>`;
}

export function buildPostmarkPayload(message: OutboundMessage, sender: { address: string; name: string }, domain: string) {
  const rfcMessageId = outboundMessageId(message.messageId, domain);

  const headers: { Name: string; Value: string }[] = [
    // Set explicitly so threading does not depend on a provider-generated id we cannot read back.
    { Name: "Message-ID", Value: `<${rfcMessageId}>` },
  ];
  // Marks the assistant's replies as generated, so another support system will not auto-answer them
  // and start a loop (our own inbound parser rejects messages carrying it). A staff member's reply
  // is written by a person and goes out as ordinary mail.
  if (message.author !== "human") headers.push({ Name: "Auto-Submitted", Value: "auto-replied" });
  if (message.replyToRfcId) {
    headers.push({ Name: "In-Reply-To", Value: `<${message.replyToRfcId}>` });
    headers.push({ Name: "References", Value: `<${message.replyToRfcId}>` });
  }

  return {
    payload: {
      // The From domain must be one Postmark has a confirmed sender signature for, so it stays on
      // the owner's domain; the client's brand appears as the display name.
      From: formatFrom(message.senderName ?? sender.name, sender.address),
      To: message.customerHandle,
      // Replies go to the workspace's own inbound address, which is how they come back to us.
      ReplyTo: message.connectionAddress ?? sender.address,
      Subject: replySubject(message.subject),
      TextBody: message.body,
      MessageStream: "outbound",
      Headers: headers,
      TrackOpens: false,
    },
    rfcMessageId,
  };
}

export class PostmarkSender implements ChannelSender {
  readonly channel = "email";

  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  async send(message: OutboundMessage): Promise<SendResult> {
    const { payload, rfcMessageId } = buildPostmarkPayload(message, emailSender(), emailInbound().domain);

    let response: Response;
    try {
      response = await this.fetchImpl(POSTMARK_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "X-Postmark-Server-Token": postmarkServerToken(),
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
    } catch (error) {
      throw new TransientSendError(`Postmark request failed: ${(error as Error).message}`, "network");
    }

    const body = (await response.json().catch(() => ({}))) as PostmarkResponse;

    if (response.ok && (body.ErrorCode ?? 0) === 0) {
      // Accepted but unidentifiable: fall back to our own id rather than reporting a failure that
      // would queue a second copy of a message the customer already has.
      return { providerMessageId: (body.MessageID ?? "").trim() || rfcMessageId, rfcMessageId };
    }

    const detail = `${body.Message ?? response.statusText} (HTTP ${response.status}, code ${body.ErrorCode ?? "none"})`;

    if (response.status === 401 || response.status === 403) {
      throw new PermanentSendError(`Postmark rejected our credentials: ${detail}`, "credentials");
    }
    if (body.ErrorCode !== undefined && PERMANENT_ERROR_CODES.has(body.ErrorCode)) {
      throw new PermanentSendError(`Postmark will not send this message: ${detail}`, `postmark_${body.ErrorCode}`);
    }
    if (response.status === 429 || response.status >= 500) {
      throw new TransientSendError(`Postmark is unavailable: ${detail}`, "unavailable");
    }
    if (response.status >= 400) {
      throw new PermanentSendError(`Postmark rejected this message: ${detail}`, "rejected");
    }
    throw new TransientSendError(`Unexpected Postmark response: ${detail}`, "unexpected");
  }
}
