import { afterAll, afterEach, describe, expect, inject, it } from "vitest";
import { createServer, webhookConfigFromEnv } from "../src/webhooks/server.ts";
import { closePool } from "../src/db/client.ts";

const KEYS = [
  "DATABASE_URL",
  "TRIGGER_SECRET_KEY",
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
}

describe("server", () => {
  it("refuses to start without the queue key: a webhook that cannot queue must never answer 2xx", () => {
    configure();
    delete process.env.TRIGGER_SECRET_KEY;
    expect(() => createServer()).toThrow("TRIGGER_SECRET_KEY");
  });

  it("serves health and refuses webhooks for channels that are not set up", async () => {
    configure();
    delete process.env.WHATSAPP_VERIFY_TOKEN;
    const app = createServer({ enqueue: async () => {} });
    expect((await app.request("/health")).status).toBe(200);
    // No verify token configured: the handshake can never succeed, even with an empty token.
    expect((await app.request("/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=&hub.challenge=1")).status).toBe(403);
    expect((await app.request("/webhooks/email/", { method: "POST", body: "{}" })).status).toBe(404);
  });

  it("has no HTML pages left: the settings website is gone (Slack is the control panel)", async () => {
    configure();
    const app = createServer({ enqueue: async () => {} });
    for (const path of ["/", "/login", "/logout", "/settings", "/broadcasts", "/orders", "/activity", "/policies/import"]) {
      expect((await app.request(path)).status, `GET ${path}`).toBe(404);
      expect((await app.request(path, { method: "POST", body: "" })).status, `POST ${path}`).toBe(404);
    }
    const health = await app.request("/health");
    expect(health.headers.get("content-type")).toContain("application/json");
  });

  it("treats the client's own addresses as ours (loop protection)", () => {
    process.env.EMAIL_FROM_ADDRESS = "Support@Shop.example";
    process.env.EMAIL_INBOUND_DOMAIN = "inbound.shop.example";
    expect(webhookConfigFromEnv().ourEmailAddresses).toEqual(["support@shop.example", "support@inbound.shop.example"]);
  });
});
