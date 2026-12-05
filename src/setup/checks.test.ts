import { describe, expect, it } from "vitest";
import { loadClientConfig, type ClientConfig } from "../config/client.ts";
import type { Env } from "../config/env.ts";
import { envChecks, templatesNeeded, webhookAddresses } from "./checks.ts";

const base: Env = {
  DATABASE_URL: "postgres://x",
  ANTHROPIC_API_KEY: "k",
  ADMIN_PASSWORD_HASH: "h",
  SESSION_SECRET: "s",
  TRIGGER_SECRET_KEY: "tr_prod_x",
  TRIGGER_PROJECT_REF: "proj_x",
  SITE_URL: "https://support.shop.example",
  OPERATOR_ALERT_EMAIL: "ops@example.com",
};

const whatsapp: Env = {
  WHATSAPP_PHONE_NUMBER_ID: "1",
  WHATSAPP_ACCESS_TOKEN: "t",
  WHATSAPP_APP_SECRET: "a",
  WHATSAPP_VERIFY_TOKEN: "v",
  WHATSAPP_WABA_ID: "w",
  // Owner alerts reach the operator by WhatsApp (base has an operator email but no email sender).
  OPERATOR_ALERT_WHATSAPP: "923000000000",
};

function config(over: Partial<Parameters<typeof loadClientConfig>[0] & object> = {}): ClientConfig {
  return loadClientConfig({
    businessName: "Shop",
    languages: ["en"],
    timezone: "Asia/Karachi",
    staff: [{ name: "Owner", email: "owner@shop.example" }],
    handoff: "alert",
    modules: [],
    ...over,
  });
}

const errors = (e: Env, c: ClientConfig) => envChecks(e, c).filter((x) => x.level === "error").map((x) => x.message);

describe("setup checks", () => {
  it("passes a minimal email-alerts-only configuration", () => {
    expect(errors({ ...base, RESEND_API_KEY: "re", EMAIL_FROM_ADDRESS: "s@shop.example" }, config())).toEqual([]);
  });

  it("always needs the database, AI, settings password, jobs and site URL", () => {
    const msgs = errors({}, config()).join(" ");
    for (const k of ["DATABASE_URL", "ANTHROPIC_API_KEY", "ADMIN_PASSWORD_HASH", "SESSION_SECRET", "TRIGGER_SECRET_KEY", "SITE_URL"]) {
      expect(msgs).toContain(k);
    }
    expect(errors({ ...base, SITE_URL: "http://x.example/path" }, config()).join(" ")).toContain("bare https");
  });

  it("needs WhatsApp secrets when a module or a staff alert uses WhatsApp", () => {
    expect(errors(base, config({ modules: ["cod"] })).join(" ")).toContain("WHATSAPP_WABA_ID");
    expect(errors(base, config({ staff: [{ name: "O", whatsapp: "+920000000000" }] })).join(" ")).toContain("WHATSAPP_APP_SECRET");
    expect(
      errors({ ...base, ...whatsapp, SHOPIFY_SHOP_DOMAIN: "s.myshopify.com", SHOPIFY_ACCESS_TOKEN: "t" }, config({ modules: ["cod"] })),
    ).toEqual([]);
  });

  it("needs a store for orders, COD and carts", () => {
    expect(errors({ ...base, ...whatsapp }, config({ modules: ["cod"] })).join(" ")).toContain("Shopify or WooCommerce");
    const woo = { WOOCOMMERCE_SITE_URL: "https://s.example", WOOCOMMERCE_CONSUMER_KEY: "ck", WOOCOMMERCE_CONSUMER_SECRET: "cs" };
    expect(errors({ ...base, ...whatsapp, ...woo }, config({ modules: ["cod"] }))).toEqual([]);
    // Carts and order lookup are Shopify only.
    expect(errors({ ...base, ...whatsapp, ...woo }, config({ modules: ["carts"] })).join(" ")).toContain("need Shopify");
    expect(errors(base, config({ modules: ["orders"] })).join(" ")).toContain("SHOPIFY_ACCESS_TOKEN");
  });

  it("needs inbound and outbound email settings for the email channel and the weekly report", () => {
    expect(errors(base, config({ modules: ["email"] })).join(" ")).toContain("POSTMARK_INBOUND_WEBHOOK_TOKEN");
    expect(errors(base, config({ modules: ["weekly_report"] })).join(" ")).toContain("weekly report");
  });

  it("fails loudly when owner alerts could reach nobody", () => {
    const { OPERATOR_ALERT_EMAIL: _, ...noOperator } = base;
    const sender = { RESEND_API_KEY: "re", EMAIL_FROM_ADDRESS: "s@x.example" };
    // Neither channel set.
    expect(errors({ ...noOperator, ...sender }, config()).join(" ")).toContain("OPERATOR_ALERT_WHATSAPP");
    // An operator email with nothing to send it (today's WhatsApp-only test client).
    expect(errors(base, config()).join(" ")).toContain("email sending is not");
    // Either working channel is enough.
    expect(errors({ ...base, ...sender }, config())).toEqual([]);
    expect(errors({ ...noOperator, ...whatsapp }, config())).toEqual([]);
  });

  it("warns when the operator email cannot be sent but WhatsApp still reaches them", () => {
    const checks = envChecks({ ...base, ...whatsapp }, config());
    expect(checks.filter((c) => c.level === "error")).toEqual([]);
    expect(checks.map((c) => c.message).join(" ")).toContain("owner alerts go by WhatsApp only");
  });

  it("an owner WhatsApp number needs the WhatsApp credentials", () => {
    const { OPERATOR_ALERT_EMAIL: _, ...noOperator } = base;
    expect(errors({ ...noOperator, OPERATOR_ALERT_WHATSAPP: "923000000000" }, config()).join(" ")).toContain("WHATSAPP_ACCESS_TOKEN");
  });

  it("creates only the templates this deployment sends", () => {
    expect(templatesNeeded(config()).map((t) => t.name)).toEqual([]);
    expect(templatesNeeded(config({ staff: [{ name: "O", whatsapp: "+920000000000" }], modules: ["cod"] })).map((t) => t.name)).toEqual([
      "maton_team_alert",
      "maton_cod_confirm",
    ]);
    expect(templatesNeeded(config(), { OPERATOR_ALERT_WHATSAPP: "923000000000" }).map((t) => t.name)).toEqual(["maton_owner_alert"]);
  });

  it("prints the webhook addresses for the channels in use", () => {
    const lines = webhookAddresses("https://support.shop.example/", { ...whatsapp }, config({ handoff: "coexistence", modules: ["email"] })).join("\n");
    expect(lines).toContain("https://support.shop.example/health");
    expect(lines).toContain("https://support.shop.example/webhooks/whatsapp");
    expect(lines).toContain("smb_message_echoes");
    expect(lines).toContain("/webhooks/email/<POSTMARK_INBOUND_WEBHOOK_TOKEN>");
  });
});
