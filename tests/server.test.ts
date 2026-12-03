import { afterAll, afterEach, describe, expect, inject, it } from "vitest";
import { createServer, webhookConfigFromEnv } from "../src/webhooks/server.ts";
import { hashPassword } from "../src/admin/auth.ts";
import { closePool } from "../src/db/client.ts";

const KEYS = [
  "DATABASE_URL",
  "TRIGGER_SECRET_KEY",
  "ADMIN_PASSWORD_HASH",
  "SESSION_SECRET",
  "WHATSAPP_APP_SECRET",
  "WHATSAPP_VERIFY_TOKEN",
  "POSTMARK_INBOUND_WEBHOOK_TOKEN",
  "EMAIL_FROM_ADDRESS",
  "EMAIL_INBOUND_DOMAIN",
] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});
afterAll(async () => {
  await closePool();
});

function configure() {
  process.env.DATABASE_URL = inject("testDatabaseUrl");
  process.env.TRIGGER_SECRET_KEY = "tr_dev_test";
  process.env.ADMIN_PASSWORD_HASH = hashPassword("pw-123456");
  process.env.SESSION_SECRET = "secret";
}

describe("server", () => {
  it("refuses to start without the queue key: a webhook that cannot queue must never answer 2xx", () => {
    configure();
    delete process.env.TRIGGER_SECRET_KEY;
    expect(() => createServer()).toThrow("TRIGGER_SECRET_KEY");
  });

  it("serves health and the settings login, and refuses webhooks for channels that are not set up", async () => {
    configure();
    delete process.env.WHATSAPP_VERIFY_TOKEN;
    const app = createServer({ enqueue: async () => {} });
    expect((await app.request("/health")).status).toBe(200);
    expect((await app.request("/login")).status).toBe(200);
    expect((await app.request("/")).status).toBe(302);
    // No verify token configured: the handshake can never succeed, even with an empty token.
    expect((await app.request("/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=&hub.challenge=1")).status).toBe(403);
    expect((await app.request("/webhooks/email/", { method: "POST", body: "{}" })).status).toBe(404);
  });

  it("treats the client's own addresses as ours (loop protection)", () => {
    process.env.EMAIL_FROM_ADDRESS = "Support@Shop.example";
    process.env.EMAIL_INBOUND_DOMAIN = "inbound.shop.example";
    expect(webhookConfigFromEnv().ourEmailAddresses).toEqual(["support@shop.example", "support@inbound.shop.example"]);
  });
});
