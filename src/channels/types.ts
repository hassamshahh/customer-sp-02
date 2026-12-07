// What every outbound channel adapter implements. Core and orchestration depend on this, never on
// a provider SDK.

export type OutboundMessage = {
  messageId: string;
  conversationId: string;
  channel: string;
  body: string;
  // Email address or phone number, whichever the channel uses.
  customerHandle: string;
  customerName: string;
  subject: string | null;
  // The customer message this is a reply to, for providers that thread on it.
  replyToRfcId: string | null;
  // Email only: what the customer sees as the sender (the client's brand), and the address a
  // reply should return to (the client's inbound address). Null for WhatsApp.
  senderName: string | null;
  connectionAddress: string | null;
  // Who wrote it. A staff member's reply is a person writing, so email does not mark it as
  // automatic (Auto-Submitted); the assistant's replies are marked, so other systems never auto-answer them.
  author?: "ai" | "human";
  // Reply buttons (WhatsApp interactive). Email ignores them: its text lists the options by number.
  buttons?: { id: string; title: string }[] | null;
};

export type SendResult = {
  providerMessageId: string;
  rfcMessageId?: string | null;
};

// A send that will fail the same way however many times it is retried (a rejected address, a
// message outside WhatsApp's service window, a credential the provider refuses). Retrying wastes
// money and delays the human handoff, so these stop immediately.
export class PermanentSendError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = "PermanentSendError";
  }
}

// A send that may well work later: rate limits, provider outages, network faults.
export class TransientSendError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = "TransientSendError";
  }
}

export interface ChannelSender {
  readonly channel: string;
  send(message: OutboundMessage): Promise<SendResult>;
}

export const SEND_TIMEOUT_MS = 20_000;
