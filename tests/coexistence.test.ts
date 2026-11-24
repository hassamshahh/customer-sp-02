import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";
import { createApp, type WebhookConfig } from "../src/webhooks/app.ts";
import { expectedSignature } from "../src/channels/whatsapp/signature.ts";
import { ensureConversation } from "../src/db/repo.ts";
import { reset, testPool } from "./helpers.ts";

const db: pg.Pool = testPool();
afterAll(async () => {
  await db.end();
});
beforeEach(async () => {
  await reset(db);
});

const config: WebhookConfig = {
  whatsappAppSecret: "app-secret",
  whatsappVerifyToken: "verify-token",
  postmarkWebhookToken: "pm-token",
  ourEmailAddresses: [],
  handoff: "coexistence",
};

function echoPayload(customer: string, id: string) {
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: "e1",
        changes: [
          {
            field: "smb_message_echoes",
            value: {
              metadata: { phone_number_id: "PNID" },
              message_echoes: [{ id, to: customer, timestamp: "1", type: "text", text: { body: "We'll sort it out, no worries." } }],
            },
          },
        ],
      },
    ],
  };
}

describe("coexistence (staff echo)", () => {
  it("pauses the conversation when staff reply from the WhatsApp app", async () => {
    const conversationId = await ensureConversation(db, { channel: "whatsapp", customerName: "Jane", customerHandle: "923001234567" });
    const body = JSON.stringify(echoPayload("923001234567", "wamid.echo1"));
    const res = await createApp({ db, enqueue: async () => {}, config }).request("/webhooks/whatsapp", {
      method: "POST",
      headers: { "x-hub-signature-256": expectedSignature(body, "app-secret"), "content-type": "application/json" },
      body,
    });
    expect(res.status).toBe(200);

    const { rows } = await db.query<{ paused_until: Date | null; status: string }>(
      "select paused_until, status from conversations where id = $1",
      [conversationId],
    );
    expect(rows[0]!.paused_until).not.toBeNull();
    expect(rows[0]!.status).toBe("needs_human");
    // The staff message is recorded in the thread.
    const msg = await db.query("select author, direction from messages where provider_message_id = 'wamid.echo1'");
    expect(msg.rows[0]).toMatchObject({ author: "human", direction: "outbound" });
  });

  it("ignores echoes when handoff is alert-only", async () => {
    const conversationId = await ensureConversation(db, { channel: "whatsapp", customerName: "Jane", customerHandle: "923009999999" });
    const body = JSON.stringify(echoPayload("923009999999", "wamid.echo2"));
    await createApp({ db, enqueue: async () => {}, config: { ...config, handoff: "alert" } }).request("/webhooks/whatsapp", {
      method: "POST",
      headers: { "x-hub-signature-256": expectedSignature(body, "app-secret"), "content-type": "application/json" },
      body,
    });
    const { rows } = await db.query<{ paused_until: Date | null }>("select paused_until from conversations where id = $1", [conversationId]);
    expect(rows[0]!.paused_until).toBeNull();
  });
});
