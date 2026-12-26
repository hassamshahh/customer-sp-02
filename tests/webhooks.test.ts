import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";
import { createApp, type WebhookConfig } from "../src/webhooks/app.ts";
import { expectedSignature } from "../src/channels/whatsapp/signature.ts";
import { reset, testPool } from "./helpers.ts";

const db: pg.Pool = testPool();
afterAll(async () => {
  await db.end();
});

const config: WebhookConfig = {
  whatsappAppSecret: "app-secret",
  whatsappVerifyToken: "verify-token",
  postmarkWebhookToken: "pm-token",
  ourEmailAddresses: ["support@shop.example"],
  handoff: "coexistence",
};

let enqueued: string[] = [];
function app() {
  enqueued = [];
  return createApp({ db, enqueue: async (id) => void enqueued.push(id), config });
}

beforeEach(async () => {
  await reset(db);
});

function whatsappPayload(id: string, text: string) {
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: "entry-1",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: { phone_number_id: "PNID" },
              contacts: [{ wa_id: "923001234567", profile: { name: "Jane" } }],
              messages: [{ id, from: "923001234567", timestamp: "1", type: "text", text: { body: text } }],
            },
          },
        ],
      },
    ],
  };
}

describe("webhook app", () => {
  it("health is 200", async () => {
    const res = await app().request("/health");
    expect(res.status).toBe(200);
  });

  it("WhatsApp verify echoes the challenge for the right token", async () => {
    const res = await app().request("/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=verify-token&hub.challenge=42");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("42");
  });

  it("WhatsApp verify is 403 for the wrong token", async () => {
    const res = await app().request("/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=42");
    expect(res.status).toBe(403);
  });

  it("rejects a WhatsApp POST with a bad signature", async () => {
    const body = JSON.stringify(whatsappPayload("wamid.1", "hi"));
    const res = await app().request("/webhooks/whatsapp", {
      method: "POST",
      headers: { "x-hub-signature-256": "sha256=deadbeef", "content-type": "application/json" },
      body,
    });
    expect(res.status).toBe(403);
    expect(enqueued).toHaveLength(0);
  });

  it("stores and enqueues a valid WhatsApp message once (dedupe on retry)", async () => {
    const a = app();
    const body = JSON.stringify(whatsappPayload("wamid.1", "How long is delivery?"));
    const headers = { "x-hub-signature-256": expectedSignature(body, "app-secret"), "content-type": "application/json" };

    const first = await a.request("/webhooks/whatsapp", { method: "POST", headers, body });
    expect(first.status).toBe(200);
    expect(enqueued).toHaveLength(1);

    const second = await a.request("/webhooks/whatsapp", { method: "POST", headers, body });
    expect(second.status).toBe(200);
    // Meta retried the same provider id: stored once, enqueued once.
    expect(enqueued).toHaveLength(1);
    const { rows } = await db.query("select count(*)::int as n from messages where provider_message_id = 'wamid.1'");
    expect(rows[0].n).toBe(1);
  });

  it("rejects an email POST with the wrong token and ingests with the right one", async () => {
    const payload = {
      MessageID: "mid-1",
      From: "customer@example.com",
      FromFull: { Email: "customer@example.com", Name: "Cust" },
      To: "support@shop.example",
      Subject: "Question",
      TextBody: "Do you deliver to Lahore?",
    };
    const bad = await app().request("/webhooks/email/wrong", { method: "POST", body: JSON.stringify(payload), headers: { "content-type": "application/json" } });
    expect(bad.status).toBe(403);

    const a = app();
    const ok = await a.request("/webhooks/email/pm-token", { method: "POST", body: JSON.stringify(payload), headers: { "content-type": "application/json" } });
    expect(ok.status).toBe(200);
    expect(enqueued).toHaveLength(1);
    const { rows } = await db.query("select channel, body from messages where provider_message_id = 'mid-1'");
    expect(rows[0].channel).toBe("email");
  });

  function signedPost(a: ReturnType<typeof app>, message: Record<string, unknown>) {
    const payload = whatsappPayload("unused", "unused");
    payload.entry[0]!.changes[0]!.value.messages = [message as never];
    const body = JSON.stringify(payload);
    const headers = { "x-hub-signature-256": expectedSignature(body, "app-secret"), "content-type": "application/json" };
    return a.request("/webhooks/whatsapp", { method: "POST", headers, body });
  }

  it("queues a photo too, flagged so the job hands it to a person without any AI", async () => {
    const a = app();
    const res = await signedPost(a, { id: "wamid.img", from: "923001234567", timestamp: "1", type: "image", image: { id: "media-1" } });
    expect(res.status).toBe(200);
    expect(enqueued).toHaveLength(1);
    const { rows } = await db.query("select body, human_reason from messages where provider_message_id = 'wamid.img'");
    expect(rows[0]).toMatchObject({ human_reason: "unreadable_message" });
    expect(rows[0].body).toContain("photo");
  });

  it("keeps a tapped button's hidden payload on the message", async () => {
    const a = app();
    const payload = "cod:3f2b6c1e-8a4d-4f7b-9c2e-1a2b3c4d5e6f:confirm";
    await signedPost(a, { id: "wamid.btn", from: "923001234567", timestamp: "1", type: "button", button: { text: "Confirm order", payload } });
    const { rows } = await db.query("select body, button_payload, human_reason from messages where provider_message_id = 'wamid.btn'");
    expect(rows[0]).toMatchObject({ body: "Confirm order", button_payload: payload, human_reason: null });
  });

  it("keeps an email's subject and Message-ID so the reply threads", async () => {
    const a = app();
    const payload = {
      MessageID: "mid-2",
      From: "customer@example.com",
      FromFull: { Email: "customer@example.com", Name: "Cust" },
      To: "support@shop.example",
      Subject: "Delivery to Lahore",
      TextBody: "Do you deliver to Lahore?",
      Headers: [{ Name: "Message-ID", Value: "<abc123@mail.example.com>" }],
    };
    await a.request("/webhooks/email/pm-token", { method: "POST", body: JSON.stringify(payload), headers: { "content-type": "application/json" } });
    const { rows } = await db.query("select subject, rfc_message_id from messages where provider_message_id = 'mid-2'");
    expect(rows[0]).toEqual({ subject: "Delivery to Lahore", rfc_message_id: "abc123@mail.example.com" });
  });

  it("marks an email unverified unless the From domain's own SPF or DKIM vouches for it (invariant 4)", async () => {
    const a = app();
    const post = (id: string, headers: { Name: string; Value: string }[]) =>
      a.request("/webhooks/email/pm-token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ MessageID: id, From: "customer@example.com", To: "support@shop.example", TextBody: "Where is my order?", Headers: headers }),
      });
    await post("mid-spf", [{ Name: "Received-SPF", Value: "pass (sender SPF authorized) identity=mailfrom; envelope-from=customer@example.com" }]);
    await post("mid-none", []);
    await post("mid-other", [{ Name: "Received-SPF", Value: "pass (sender SPF authorized) identity=mailfrom; envelope-from=x@attacker.example" }]);
    const { rows } = await db.query("select provider_message_id as id, sender_unverified from messages order by provider_message_id");
    expect(Object.fromEntries(rows.map((r) => [r.id, r.sender_unverified]))).toEqual({ "mid-none": true, "mid-other": true, "mid-spf": false });
  });
});

describe("WhatsApp delivery status", () => {
  function statusPayload(statuses: Record<string, unknown>[]) {
    return {
      object: "whatsapp_business_account",
      entry: [{ id: "entry-1", changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { phone_number_id: "PNID" }, statuses } }] }],
    };
  }
  async function post(payload: unknown) {
    const body = JSON.stringify(payload);
    const headers = { "x-hub-signature-256": expectedSignature(body, "app-secret"), "content-type": "application/json" };
    return app().request("/webhooks/whatsapp", { method: "POST", headers, body });
  }
  async function sentReply(providerId: string) {
    const { rows: c } = await db.query<{ id: string }>(
      "insert into conversations (channel, customer_name, customer_handle, status) values ('whatsapp', 'Jane', '923001234567', 'open') returning id",
    );
    const { rows: m } = await db.query<{ id: string }>(
      "insert into messages (conversation_id, channel, direction, author, body, provider_message_id, delivery_status)" +
        " values ($1, 'whatsapp', 'outbound', 'ai', 'We deliver to Lahore.', $2, 'delivered') returning id",
      [c[0]!.id, providerId],
    );
    return { conversationId: c[0]!.id, messageId: m[0]!.id };
  }
  const stateOf = async (messageId: string, conversationId: string) =>
    (
      await db.query(
        "select m.delivery_status, m.delivery_error, c.status from messages m join conversations c on c.id = m.conversation_id where m.id = $1 and c.id = $2",
        [messageId, conversationId],
      )
    ).rows[0];

  it("marks a reply WhatsApp could not deliver as failed and puts the conversation in front of a person", async () => {
    const { conversationId, messageId } = await sentReply("wamid.out-1");
    const res = await post(
      statusPayload([{ id: "wamid.out-1", status: "failed", recipient_id: "923001234567", errors: [{ code: 131047, title: "Re-engagement message", message: "More than 24 hours have passed" }] }]),
    );
    expect(res.status).toBe(200);
    expect(enqueued).toHaveLength(0);
    expect(await stateOf(messageId, conversationId)).toEqual({
      delivery_status: "failed",
      delivery_error: "WhatsApp reported it undelivered: Re-engagement message: More than 24 hours have passed",
      status: "needs_human",
    });
  });

  it("leaves a delivered or read reply alone, and ignores a status for a message we never sent", async () => {
    const { conversationId, messageId } = await sentReply("wamid.out-2");
    await post(statusPayload([{ id: "wamid.out-2", status: "delivered" }, { id: "wamid.out-2", status: "read" }, { id: "wamid.unknown", status: "failed" }]));
    expect(await stateOf(messageId, conversationId)).toMatchObject({ delivery_status: "delivered", status: "open" });
  });

  it("is idempotent when Meta repeats a failure report", async () => {
    const { conversationId, messageId } = await sentReply("wamid.out-3");
    const failed = statusPayload([{ id: "wamid.out-3", status: "failed", errors: [{ title: "Undeliverable" }] }]);
    await post(failed);
    await db.query("update messages set failure_alerted_at = now() where id = $1", [messageId]);
    await post(failed);
    const { rows } = await db.query("select failure_alerted_at is not null as alerted from messages where id = $1", [messageId]);
    // A repeat does not reset the message, so staff are not alerted a second time.
    expect(rows[0].alerted).toBe(true);
    expect((await stateOf(messageId, conversationId)).delivery_status).toBe("failed");
  });
});
