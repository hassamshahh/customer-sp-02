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
});
