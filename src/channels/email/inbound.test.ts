import { describe, expect, it } from "vitest";
import { parseInboundEmail, postmarkInboundSchema, type PostmarkInbound } from "./inbound.ts";

const base = (over: Partial<PostmarkInbound> = {}): PostmarkInbound => ({
  MessageID: "postmark-guid-1",
  FromFull: { Email: "customer@example.com", Name: "Jane Customer" },
  ToFull: [{ Email: "support+abcdefgh234567@inbound.example.com", MailboxHash: "abcdefgh234567" }],
  MailboxHash: "abcdefgh234567",
  Subject: "Where is my order?",
  TextBody: "Hello, where is order 1234?",
  Headers: [
    { Name: "Message-ID", Value: "<customer-msg-1@mail.example.com>" },
    { Name: "Auto-Submitted", Value: "no" },
  ],
  ...over,
});

const ok = (payload: PostmarkInbound, ours: string[] = []) => {
  const result = parseInboundEmail(payload, ours);
  if (!result.ok) throw new Error(`expected a parsed email, got skip: ${result.skip.kind}`);
  return result.email;
};

describe("postmarkInboundSchema", () => {
  it("accepts a payload with unknown extra fields", () => {
    expect(postmarkInboundSchema.safeParse({ MessageID: "x", SomethingNew: 1 }).success).toBe(true);
  });

  it("accepts an empty object: every field is checked later, not here", () => {
    expect(postmarkInboundSchema.safeParse({}).success).toBe(true);
  });

  it("rejects a non-object", () => {
    expect(postmarkInboundSchema.safeParse("nope").success).toBe(false);
  });
});

describe("parseInboundEmail", () => {
  it("reads the fields the pipeline needs", () => {
    const email = ok(base());
    expect(email).toMatchObject({
      providerMessageId: "postmark-guid-1",
      fromEmail: "customer@example.com",
      fromName: "Jane Customer",
      subject: "Where is my order?",
      body: "Hello, where is order 1234?",
      rfcMessageId: "customer-msg-1@mail.example.com",
      mailboxHash: "abcdefgh234567",
    });
  });

  it("collects every address the message was delivered to", () => {
    const email = ok(
      base({
        OriginalRecipient: "support+abcdefgh234567@inbound.example.com",
        Cc: "someone@else.com, other@else.com",
        Headers: [{ Name: "Delivered-To", Value: "forwarded@inbound.example.com" }],
      }),
    );
    expect(email.recipients).toContain("support+abcdefgh234567@inbound.example.com");
    expect(email.recipients).toContain("someone@else.com");
    expect(email.recipients).toContain("other@else.com");
    expect(email.recipients).toContain("forwarded@inbound.example.com");
  });

  it("threads on In-Reply-To", () => {
    const email = ok(base({ Headers: [{ Name: "In-Reply-To", Value: "<our-reply-1@inbound.example.com>" }] }));
    expect(email.inReplyTo).toEqual(["our-reply-1@inbound.example.com"]);
  });

  it("falls back to the name in FromName", () => {
    expect(ok(base({ FromFull: { Email: "a@b.com" }, FromName: "Ali" })).fromName).toBe("Ali");
  });

  it("uses From when FromFull is absent", () => {
    expect(ok(base({ FromFull: null, From: "Ali <ali@b.com>" })).fromEmail).toBe("ali@b.com");
  });

  it("has a null name rather than an empty one", () => {
    expect(ok(base({ FromFull: { Email: "a@b.com", Name: "  " }, FromName: null })).fromName).toBeNull();
  });

  it.each([
    ["no MessageID", { MessageID: "" }, "no_provider_id"],
    ["no usable sender", { FromFull: null, From: "not-an-address" }, "no_sender"],
    ["no body at all", { TextBody: "", HtmlBody: "", StrippedTextReply: "" }, "empty_body"],
  ])("skips a message with %s", (_label, over, expected) => {
    const result = parseInboundEmail(base(over as Partial<PostmarkInbound>), []);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.skip.kind).toBe(expected);
  });

  it("skips an auto-generated message before doing any other work", () => {
    const result = parseInboundEmail(base({ Headers: [{ Name: "Auto-Submitted", Value: "auto-replied" }] }), []);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.skip.kind).toBe("auto_generated");
      if (result.skip.kind === "auto_generated") expect(result.skip.detail).toBe("auto_submitted");
    }
  });

  it("skips a message sent from one of our own addresses", () => {
    const result = parseInboundEmail(base({ FromFull: { Email: "support+abcdefgh234567@inbound.example.com" } }), [
      "support+abcdefgh234567@inbound.example.com",
    ]);
    expect(result.ok).toBe(false);
    if (!result.ok && result.skip.kind === "auto_generated") expect(result.skip.detail).toBe("own_address");
  });

  it("caps a very long body", () => {
    const email = ok(base({ TextBody: "x".repeat(50_000), StrippedTextReply: null }));
    expect(email.body.length).toBe(20_000);
  });

  it("caps a very long subject", () => {
    expect(ok(base({ Subject: "s".repeat(500) })).subject).toHaveLength(200);
  });

  it("prefers the stripped reply over the full text body", () => {
    const email = ok(base({ StrippedTextReply: "Just the reply", TextBody: "Just the reply\n> quoted history" }));
    expect(email.body).toBe("Just the reply");
    expect(email.bodySource).toBe("stripped_reply");
  });

  it("uses the HTML body when there is no text at all", () => {
    const email = ok(base({ TextBody: null, StrippedTextReply: null, HtmlBody: "<p>HTML only</p>" }));
    expect(email.body).toBe("HTML only");
    expect(email.bodySource).toBe("html");
  });
});
