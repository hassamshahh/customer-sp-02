import { describe, expect, it } from "vitest";
import type { OutboundMessage } from "../types.ts";
import { buildPostmarkPayload, formatFrom, outboundMessageId, replySubject } from "./outbound.ts";

const sender = { address: "support@shop.example", name: "Shop Support" };
const domain = "inbound.example.com";

const message = (over: Partial<OutboundMessage> = {}): OutboundMessage => ({
  messageId: "11111111-2222-3333-4444-555555555555",
  conversationId: "conv-1",
  channel: "email",
  body: "Our returns window is 30 days.",
  customerHandle: "customer@example.com",
  customerName: "Jane",
  subject: "Where is my order?",
  replyToRfcId: "customer-msg-1@mail.example.com",
  connectionAddress: "support+abcdefgh234567@inbound.example.com",
  senderName: "Zari Threads",
  ...over,
});

describe("outboundMessageId", () => {
  it("derives the Message-ID from the row id so a reply can be matched back", () => {
    expect(outboundMessageId("abc-123", domain)).toBe(`abc-123@${domain}`);
  });
});

describe("replySubject", () => {
  it.each([
    ["Where is my order?", "Re: Where is my order?"],
    ["Re: Where is my order?", "Re: Where is my order?"],
    ["RE: shouting", "RE: shouting"],
    [null, "Re: your message"],
    ["   ", "Re: your message"],
  ])("turns %j into %j", (input, expected) => {
    expect(replySubject(input)).toBe(expected);
  });

  // "Refund" must not be mistaken for an existing "Re:" prefix.
  it("does not treat a word starting with 're' as a prefix", () => {
    expect(replySubject("Refund please")).toBe("Re: Refund please");
  });
});

describe("formatFrom", () => {
  it("quotes the display name", () => {
    expect(formatFrom("Zari Threads", "a@b.com")).toBe('"Zari Threads" <a@b.com>');
  });

  it("falls back to a bare address with no name", () => {
    expect(formatFrom(null, "a@b.com")).toBe("a@b.com");
    expect(formatFrom("  ", "a@b.com")).toBe("a@b.com");
  });

  // A newline in a display name would let a caller inject extra headers.
  it("strips newlines and quotes from the name", () => {
    expect(formatFrom('Bad\r\nBcc: x@y.com"', "a@b.com")).toBe('"Bad Bcc: x@y.com" <a@b.com>');
  });
});

describe("buildPostmarkPayload", () => {
  it("sends from the verified owner domain with the client's name shown", () => {
    const { payload } = buildPostmarkPayload(message(), sender, domain);
    expect(payload.From).toBe('"Zari Threads" <support@shop.example>');
  });

  it("falls back to our own sender name when the workspace has none", () => {
    const { payload } = buildPostmarkPayload(message({ senderName: null }), sender, domain);
    expect(payload.From).toBe('"Shop Support" <support@shop.example>');
  });

  // Replies have to come back to the workspace that sent them, not to a shared mailbox.
  it("sets Reply-To to the workspace's own inbound address", () => {
    const { payload } = buildPostmarkPayload(message(), sender, domain);
    expect(payload.ReplyTo).toBe("support+abcdefgh234567@inbound.example.com");
  });

  it("falls back to the sender address when the workspace has no inbound address", () => {
    const { payload } = buildPostmarkPayload(message({ connectionAddress: null }), sender, domain);
    expect(payload.ReplyTo).toBe("support@shop.example");
  });

  it("sets our own Message-ID so threading does not depend on the provider", () => {
    const { payload, rfcMessageId } = buildPostmarkPayload(message(), sender, domain);
    expect(rfcMessageId).toBe(`11111111-2222-3333-4444-555555555555@${domain}`);
    expect(payload.Headers).toContainEqual({ Name: "Message-ID", Value: `<${rfcMessageId}>` });
  });

  // Without this, another support system would auto-answer our reply and the two would loop.
  it("marks our reply as auto-submitted", () => {
    const { payload } = buildPostmarkPayload(message(), sender, domain);
    expect(payload.Headers).toContainEqual({ Name: "Auto-Submitted", Value: "auto-replied" });
  });

  it("a staff member's reply goes out as ordinary mail, not marked automatic", () => {
    const { payload } = buildPostmarkPayload(message({ author: "human" }), sender, domain);
    expect(payload.Headers.map((h) => h.Name)).not.toContain("Auto-Submitted");
    expect(payload.Headers).toContainEqual({ Name: "In-Reply-To", Value: "<customer-msg-1@mail.example.com>" });
  });

  it("threads onto the customer's message", () => {
    const { payload } = buildPostmarkPayload(message(), sender, domain);
    expect(payload.Headers).toContainEqual({ Name: "In-Reply-To", Value: "<customer-msg-1@mail.example.com>" });
    expect(payload.Headers).toContainEqual({ Name: "References", Value: "<customer-msg-1@mail.example.com>" });
  });

  it("omits threading headers for a first contact", () => {
    const { payload } = buildPostmarkPayload(message({ replyToRfcId: null }), sender, domain);
    expect(payload.Headers.map((h) => h.Name)).toEqual(["Message-ID", "Auto-Submitted"]);
  });

  it("sends plain text only and no open tracking", () => {
    const { payload } = buildPostmarkPayload(message(), sender, domain);
    expect(payload.TextBody).toBe("Our returns window is 30 days.");
    expect(payload).not.toHaveProperty("HtmlBody");
    expect(payload.TrackOpens).toBe(false);
  });
});
