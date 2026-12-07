import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OutboundMessage } from "../types.ts";
import { PermanentSendError, TransientSendError } from "../types.ts";
import { buildResendPayload, resendFailure, ResendSender, sendResendText } from "./resend.ts";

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

const env = { ...process.env };
beforeEach(() => {
  process.env.RESEND_API_KEY = "re_test";
  process.env.EMAIL_FROM_ADDRESS = "support@shop.example";
  process.env.EMAIL_FROM_NAME = "Shop Support";
  process.env.EMAIL_INBOUND_DOMAIN = "inbound.example.com";
});
afterEach(() => {
  process.env = { ...env };
});

describe("buildResendPayload", () => {
  it("threads the reply, routes answers back to the workspace address and brands it with the shop", () => {
    const { payload, rfcMessageId } = buildResendPayload(message(), { address: "support@shop.example", name: "Shop Support" }, "inbound.example.com");
    expect(rfcMessageId).toBe("11111111-2222-3333-4444-555555555555@inbound.example.com");
    expect(payload).toMatchObject({
      from: '"Zari Threads" <support@shop.example>',
      to: ["customer@example.com"],
      reply_to: "support+abcdefgh234567@inbound.example.com",
      subject: "Re: Where is my order?",
      text: "Our returns window is 30 days.",
      headers: {
        "Message-ID": `<${rfcMessageId}>`,
        "In-Reply-To": "<customer-msg-1@mail.example.com>",
        References: "<customer-msg-1@mail.example.com>",
        "Auto-Submitted": "auto-replied",
      },
    });
  });

  it("a staff member's reply goes out as ordinary mail, not marked automatic", () => {
    const { payload } = buildResendPayload(message({ author: "human" }), { address: "a@b.c", name: "B" }, "x.y");
    expect(payload.headers).not.toHaveProperty("Auto-Submitted");
    expect(payload.headers["In-Reply-To"]).toBeDefined();
  });

  it("leaves out threading headers when there is nothing to reply to", () => {
    const { payload } = buildResendPayload(message({ replyToRfcId: null }), { address: "a@b.c", name: "B" }, "x.y");
    expect(payload.headers).not.toHaveProperty("In-Reply-To");
  });
});

describe("resendFailure", () => {
  it.each([
    [401, PermanentSendError],
    [403, PermanentSendError],
    [422, PermanentSendError],
    [429, TransientSendError],
    [500, TransientSendError],
  ])("HTTP %i is %o", (status, kind) => {
    expect(resendFailure(status, { message: "x" })).toBeInstanceOf(kind);
  });
});

describe("ResendSender", () => {
  it("sends once per message (idempotency key) and returns Resend's id", async () => {
    let seen: RequestInit | undefined;
    const impl = (async (_url: string, init: RequestInit) => {
      seen = init;
      return new Response(JSON.stringify({ id: "re-123" }), { status: 200 });
    }) as unknown as typeof fetch;
    const result = await new ResendSender(impl).send(message());
    expect(result.providerMessageId).toBe("re-123");
    const headers = seen!.headers as Record<string, string>;
    expect(headers["Idempotency-Key"]).toBe("reply-11111111-2222-3333-4444-555555555555");
    expect(headers.Authorization).toBe("Bearer re_test");
  });

  it("does not retry a rejected address", async () => {
    const impl = (async () => new Response(JSON.stringify({ name: "validation_error", message: "Invalid `to` field" }), { status: 422 })) as unknown as typeof fetch;
    await expect(new ResendSender(impl).send(message())).rejects.toBeInstanceOf(PermanentSendError);
  });
});

describe("sendResendText", () => {
  it("reports failure without throwing", async () => {
    const impl = (async () => new Response(JSON.stringify({ message: "domain not verified" }), { status: 403 })) as unknown as typeof fetch;
    expect(await sendResendText({ to: ["a@b.c"], subject: "s", body: "b" }, impl)).toEqual({ ok: false, error: "domain not verified (HTTP 403)" });
  });
});
