import { describe, expect, it } from "vitest";
import { loadClientConfig, type ClientConfig } from "../config/client.ts";
import type { Env } from "../config/env.ts";
import { envChecks, placeholderProblems, templatesNeeded, webhookAddresses } from "./checks.ts";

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
  // Handoffs reach the team in Slack (the staff in config() have only an email, and base cannot send email).
  SLACK_WEBHOOK_URL: "https://hooks.slack.com/services/T0/B0/x",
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
    // Staff have only an email address and nothing can send email; no operator channel works.
    expect(errors(noOperator, config()).join(" ")).toContain("reach nobody");
    expect(errors(base, config()).join(" ")).toContain("reach nobody");
  });

  it("sends owner alerts to the client's staff when no operator is set", () => {
    const { OPERATOR_ALERT_EMAIL: _, ...noOperator } = base;
    const { OPERATOR_ALERT_WHATSAPP: __, ...waCreds } = whatsapp;
    const sender = { RESEND_API_KEY: "re", EMAIL_FROM_ADDRESS: "s@x.example" };
    expect(errors({ ...noOperator, ...sender }, config())).toEqual([]);
    expect(errors({ ...noOperator, ...waCreds }, config({ staff: [{ name: "O", whatsapp: "+920000000000" }] }))).toEqual([]);
    // An operator channel that works is used instead.
    expect(errors({ ...base, ...sender }, config())).toEqual([]);
    expect(errors({ ...noOperator, ...whatsapp }, config())).toEqual([]);
  });

  it("warns when the operator email cannot be sent but WhatsApp still reaches them", () => {
    const checks = envChecks({ ...base, ...whatsapp }, config());
    expect(checks.filter((c) => c.level === "error")).toEqual([]);
    expect(checks.map((c) => c.message).join(" ")).toContain("owner alerts go to OPERATOR_ALERT_WHATSAPP");
  });

  it("an owner WhatsApp number needs the WhatsApp credentials", () => {
    const { OPERATOR_ALERT_EMAIL: _, ...noOperator } = base;
    expect(errors({ ...noOperator, OPERATOR_ALERT_WHATSAPP: "923000000000" }, config()).join(" ")).toContain("WHATSAPP_ACCESS_TOKEN");
  });

  it("creates only the templates this deployment sends", () => {
    expect(templatesNeeded(config()).map((t) => t.name)).toEqual([]);
    // Staff with WhatsApp also get owner alerts there when no operator is set.
    const waStaff = config({ staff: [{ name: "O", whatsapp: "+920000000000" }], modules: ["cod"] });
    expect(templatesNeeded(waStaff).map((t) => t.name)).toEqual(["maton_team_alert", "maton_cod_confirm", "maton_owner_alert"]);
    // ...but not when a working operator email takes them.
    const opEmail = { OPERATOR_ALERT_EMAIL: "ops@x.example", RESEND_API_KEY: "re", EMAIL_FROM_ADDRESS: "s@x.example" };
    expect(templatesNeeded(waStaff, opEmail).map((t) => t.name)).toEqual(["maton_team_alert", "maton_cod_confirm"]);
    expect(templatesNeeded(config(), { OPERATOR_ALERT_WHATSAPP: "923000000000" }).map((t) => t.name)).toEqual(["maton_owner_alert"]);
  });

  it("fails when a handoff could reach nobody, and Slack alone is enough", () => {
    const slack = "https://hooks.slack.com/services/T0/B0/x";
    expect(errors(base, config()).join(" ")).toContain("Handoff alerts");
    expect(errors({ ...base, SLACK_WEBHOOK_URL: slack }, config()).join(" ")).not.toContain("Handoff alerts");
    // With no operator and no reachable staff, Slack also carries the owner alerts.
    const { OPERATOR_ALERT_EMAIL: _, ...noOperator } = base;
    expect(errors({ ...noOperator, SLACK_WEBHOOK_URL: slack }, config())).toEqual([]);
  });

  it("refuses a Slack URL that is not an Incoming Webhook", () => {
    expect(errors({ ...base, SLACK_WEBHOOK_URL: "https://myteam.slack.com/archives/C123" }, config()).join(" ")).toContain("Incoming Webhook");
  });

  it("prints the webhook addresses for the channels in use", () => {
    const lines = webhookAddresses("https://support.shop.example/", { ...whatsapp }, config({ handoff: "coexistence", modules: ["email"] })).join("\n");
    expect(lines).toContain("https://support.shop.example/health");
    expect(lines).toContain("https://support.shop.example/webhooks/whatsapp");
    expect(lines).toContain("smb_message_echoes");
    expect(lines).toContain("/webhooks/email/<POSTMARK_INBOUND_WEBHOOK_TOKEN>");
  });
});

describe("placeholderProblems", () => {
  it("lists every placeholder still in client/config.ts", () => {
    const c = config({ businessName: "Example Shop", staff: [{ name: "Owner", whatsapp: "+920000000000", email: "owner@example.com" }] });
    expect(placeholderProblems(c)).toHaveLength(3);
  });
  it("passes a real configuration", () => {
    expect(placeholderProblems(config({ businessName: "Zari Threads", staff: [{ name: "Ali", whatsapp: "+923001234567", email: "ali@zari.pk" }] }))).toEqual([]);
  });
});

describe("Slack inbox setup", () => {
  const inboxConfig = (slackInbox?: object) => config({ modules: ["slack_inbox"], ...(slackInbox ? { slackInbox } : {}) });
  it("needs the bot token, signing secret and inbox channel when the module is built in", () => {
    const msgs = errors({ ...base, RESEND_API_KEY: "re", EMAIL_FROM_ADDRESS: "s@x.example" }, inboxConfig()).join(" ");
    expect(msgs).toContain("SLACK_BOT_TOKEN");
    expect(msgs).toContain("slackInbox.channelId");
    expect(errors({ ...base, SLACK_BOT_TOKEN: "xoxp-user", SLACK_SIGNING_SECRET: "s" }, inboxConfig({ channelId: "C0123ABCD" })).join(" ")).toContain("xoxb-");
  });
  it("counts the Slack inbox as reaching staff, and prints the Slack request URLs", () => {
    const e = { ...base, SLACK_BOT_TOKEN: "xoxb-1", SLACK_SIGNING_SECRET: "s" };
    expect(errors(e, inboxConfig({ channelId: "C0123ABCD" })).join(" ")).not.toContain("Handoff alerts");
    expect(webhookAddresses("https://x.example", e, inboxConfig({ channelId: "C0123ABCD" })).join("\n")).toContain("/webhooks/slack/interactions");
  });
});
