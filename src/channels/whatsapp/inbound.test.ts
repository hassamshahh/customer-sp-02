import { describe, expect, it } from "vitest";
import { parseWhatsAppWebhook, whatsappWebhookSchema, type WhatsAppWebhook } from "./inbound";

const PHONE_ID = "123456789012345";

function webhook(value: Record<string, unknown>): WhatsAppWebhook {
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: "waba-1",
        changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { phone_number_id: PHONE_ID }, ...value } }],
      },
    ],
  };
}

const textMessage = (over: Record<string, unknown> = {}) =>
  webhook({
    contacts: [{ wa_id: "923001234567", profile: { name: "Ali Raza" } }],
    messages: [{ id: "wamid.AAA", from: "923001234567", timestamp: "1700000000", type: "text", text: { body: "Where is my order?" }, ...over }],
  });

describe("whatsappWebhookSchema", () => {
  it("accepts a payload with unknown extra fields", () => {
    expect(whatsappWebhookSchema.safeParse({ object: "x", somethingNew: true }).success).toBe(true);
  });

  it("accepts an empty object", () => {
    expect(whatsappWebhookSchema.safeParse({}).success).toBe(true);
  });

  it("rejects a non-object", () => {
    expect(whatsappWebhookSchema.safeParse([]).success).toBe(false);
  });
});

describe("parseWhatsAppWebhook: messages", () => {
  it("reads a text message", () => {
    const { messages } = parseWhatsAppWebhook(textMessage());
    expect(messages).toEqual([
      {
        phoneNumberId: PHONE_ID,
        providerMessageId: "wamid.AAA",
        from: "923001234567",
        customerName: "Ali Raza",
        body: "Where is my order?",
        requiresHuman: false,
        buttonPayload: null,
      },
    ]);
  });

  it("has no name when the contact block is missing", () => {
    const { messages } = parseWhatsAppWebhook(
      webhook({ messages: [{ id: "wamid.AAA", from: "923001234567", type: "text", text: { body: "hi" } }] }),
    );
    expect(messages[0]!.customerName).toBeNull();
  });

  // Tapping a quick reply is a real textual choice, so the AI may answer it.
  it("treats a button tap as text", () => {
    const { messages } = parseWhatsAppWebhook(
      webhook({ messages: [{ id: "wamid.B", from: "92300", type: "button", button: { text: "Track my order" } }] }),
    );
    expect(messages[0]).toMatchObject({ body: "Track my order", requiresHuman: false });
  });

  // The payload says which order a "Confirm" tap belongs to; the label alone could be any order.
  it("keeps the payload of a tapped template button or interactive reply", () => {
    const { messages } = parseWhatsAppWebhook(
      webhook({
        messages: [
          { id: "wamid.P", from: "92300", type: "button", button: { text: "Confirm", payload: "cod:abc:confirm" } },
          { id: "wamid.Q", from: "92300", type: "interactive", interactive: { type: "list_reply", list_reply: { id: "menu:2", title: "Prices" } } },
          { id: "wamid.R", from: "92300", type: "text", text: { body: "hi" } },
        ],
      }),
    );
    expect(messages.map((m) => m.buttonPayload)).toEqual(["cod:abc:confirm", "menu:2", null]);
  });

  it("treats an interactive reply as text", () => {
    const { messages } = parseWhatsAppWebhook(
      webhook({
        messages: [
          { id: "wamid.C", from: "92300", type: "interactive", interactive: { type: "button_reply", button_reply: { title: "Returns" } } },
        ],
      }),
    );
    expect(messages[0]).toMatchObject({ body: "Returns", requiresHuman: false });
  });

  // We cannot read a photo or a voice note, so no AI answer may be attempted on it.
  it.each([
    ["image", /photo/i],
    ["audio", /voice note/i],
    ["video", /video/i],
    ["document", /document/i],
    ["location", /location/i],
    ["sticker", /sticker/i],
    ["contacts", /contact card/i],
  ])("marks a %s for a human", (type, expected) => {
    const { messages } = parseWhatsAppWebhook(webhook({ messages: [{ id: "wamid.D", from: "92300", type }] }));
    expect(messages[0]!.requiresHuman).toBe(true);
    expect(messages[0]!.body).toMatch(expected);
  });

  it("marks an unrecognised type for a human rather than dropping it", () => {
    const { messages } = parseWhatsAppWebhook(
      webhook({ messages: [{ id: "wamid.E", from: "92300", type: "something_new_meta_added" }] }),
    );
    expect(messages[0]!.requiresHuman).toBe(true);
    expect(messages[0]!.body).toMatch(/cannot display/i);
  });

  it("marks a text message with an empty body for a human", () => {
    const { messages } = parseWhatsAppWebhook(webhook({ messages: [{ id: "wamid.F", from: "92300", type: "text", text: { body: "   " } }] }));
    expect(messages[0]!.requiresHuman).toBe(true);
  });

  it.each([
    ["no id", { from: "92300", type: "text", text: { body: "hi" } }],
    ["no sender", { id: "wamid.G", type: "text", text: { body: "hi" } }],
  ])("skips a message with %s", (_label, message) => {
    expect(parseWhatsAppWebhook(webhook({ messages: [message] })).messages).toEqual([]);
  });

  it("skips a change with no phone number id", () => {
    const payload: WhatsAppWebhook = {
      entry: [{ changes: [{ value: { messages: [{ id: "wamid.H", from: "92300", type: "text", text: { body: "hi" } }] } }] }],
    };
    expect(parseWhatsAppWebhook(payload).messages).toEqual([]);
  });

  it("reads several messages and several entries in one webhook", () => {
    const payload: WhatsAppWebhook = {
      entry: [
        {
          changes: [
            {
              value: {
                metadata: { phone_number_id: "111" },
                messages: [
                  { id: "a", from: "1", type: "text", text: { body: "one" } },
                  { id: "b", from: "2", type: "text", text: { body: "two" } },
                ],
              },
            },
          ],
        },
        {
          changes: [
            { value: { metadata: { phone_number_id: "222" }, messages: [{ id: "c", from: "3", type: "text", text: { body: "three" } }] } },
          ],
        },
      ],
    };
    const { messages } = parseWhatsAppWebhook(payload);
    expect(messages.map((m) => m.providerMessageId)).toEqual(["a", "b", "c"]);
    expect(messages.map((m) => m.phoneNumberId)).toEqual(["111", "111", "222"]);
  });

  it("returns nothing for an empty payload", () => {
    expect(parseWhatsAppWebhook({})).toEqual({ messages: [], statuses: [] });
  });
});

describe("parseWhatsAppWebhook: delivery receipts", () => {
  it.each(["sent", "delivered", "read"])("treats %s as delivered", (status) => {
    const { statuses } = parseWhatsAppWebhook(webhook({ statuses: [{ id: "wamid.X", status, recipient_id: "92300" }] }));
    expect(statuses).toEqual([{ phoneNumberId: PHONE_ID, providerMessageId: "wamid.X", status: "delivered", detail: status, error: null }]);
  });

  it("reads a failure with its reason", () => {
    const { statuses } = parseWhatsAppWebhook(
      webhook({
        statuses: [
          { id: "wamid.Y", status: "failed", errors: [{ code: 131047, title: "Re-engagement message", message: "Outside window" }] },
        ],
      }),
    );
    expect(statuses[0]).toMatchObject({ status: "failed" });
    expect(statuses[0]!.error).toContain("Re-engagement message");
  });

  it("has a fallback reason when a failure carries none", () => {
    const { statuses } = parseWhatsAppWebhook(webhook({ statuses: [{ id: "wamid.Z", status: "failed" }] }));
    expect(statuses[0]!.error).toMatch(/could not deliver/i);
  });

  it("ignores a status it does not recognise", () => {
    expect(parseWhatsAppWebhook(webhook({ statuses: [{ id: "wamid.W", status: "warning" }] })).statuses).toEqual([]);
  });

  it("skips a status with no message id", () => {
    expect(parseWhatsAppWebhook(webhook({ statuses: [{ status: "delivered" }] })).statuses).toEqual([]);
  });

  it("reads messages and statuses from the same webhook", () => {
    const payload = webhook({
      messages: [{ id: "m1", from: "92300", type: "text", text: { body: "hi" } }],
      statuses: [{ id: "s1", status: "delivered" }],
    });
    const result = parseWhatsAppWebhook(payload);
    expect(result.messages).toHaveLength(1);
    expect(result.statuses).toHaveLength(1);
  });
});
