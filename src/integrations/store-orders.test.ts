import { describe, expect, it } from "vitest";
import { mapShopifyOrder } from "./shopify/orders.ts";
import { mapWooOrder, normaliseWooSiteUrl, validWooKeys, wooOrdersUrl } from "./woocommerce/client.ts";
import { templateSendPayload } from "../channels/whatsapp/template-send.ts";
import { SYSTEM_TEMPLATES } from "../config/notifications.ts";
import { validateTemplateDraft, createTemplatePayload, templateValue } from "../channels/whatsapp/templates.ts";

describe("Shopify order mapping", () => {
  it("prefers the shipping name and phone (the one a courier calls)", () => {
    expect(
      mapShopifyOrder({
        id: "gid://shopify/Order/1",
        name: "#1041",
        createdAt: "2026-11-10T10:00:00Z",
        cancelledAt: null,
        paymentGatewayNames: ["Cash on Delivery (COD)", null],
        phone: "+92 300 0000000",
        customer: { firstName: "A", lastName: "B", email: "a@b.com" },
        shippingAddress: { firstName: "Ayesha", lastName: "Khan", phone: "0300 1234567" },
        totalPriceSet: { shopMoney: { amount: "4500.00", currencyCode: "PKR" } },
        lineItems: { nodes: [{ title: "Lawn suit", quantity: 2 }, null] },
      }),
    ).toEqual({
      externalId: "gid://shopify/Order/1",
      orderNumber: "#1041",
      customerName: "Ayesha Khan",
      phoneRaw: "0300 1234567",
      email: "a@b.com",
      total: "4500.00",
      currency: "PKR",
      paymentMethods: ["Cash on Delivery (COD)"],
      items: [{ name: "Lawn suit", quantity: 2 }],
      placedAt: "2026-11-10T10:00:00Z",
      cancelled: false,
    });
  });

  it("drops a node with no id, name or date", () => {
    expect(mapShopifyOrder({ id: "x", name: null, createdAt: "2026-11-10T10:00:00Z" })).toBeNull();
  });
});

describe("WooCommerce", () => {
  it("maps an order, treating Woo's GMT time as UTC and failed/refunded as cancelled", () => {
    const o = mapWooOrder({
      id: 77,
      number: "1077",
      status: "refunded",
      date_created_gmt: "2026-11-10T10:00:00",
      payment_method: "cod",
      payment_method_title: "Cash on delivery",
      total: "4500.00",
      currency: "PKR",
      billing: { first_name: "Ayesha", last_name: "Khan", phone: "0300 1234567", email: "a@b.com" },
      line_items: [{ name: "Lawn suit", quantity: 1 }],
    });
    expect(o).toMatchObject({ externalId: "77", orderNumber: "#1077", placedAt: "2026-11-10T10:00:00Z", cancelled: true, paymentMethods: ["cod", "Cash on delivery"] });
  });

  it("only accepts a public https store address and a real key pair", () => {
    expect(normaliseWooSiteUrl("shop.example.com/wp-json/wc/v3")).toBe("https://shop.example.com");
    expect(normaliseWooSiteUrl("http://shop.example.com")).toBeNull();
    expect(normaliseWooSiteUrl("https://user:pw@shop.example.com")).toBeNull();
    expect(normaliseWooSiteUrl("localhost")).toBeNull();
    expect(validWooKeys(`ck_${"a".repeat(40)}`, `cs_${"b".repeat(40)}`)).toBe(true);
    expect(validWooKeys("key", "secret")).toBe(false);
    expect(wooOrdersUrl("https://shop.example.com", new Date("2026-11-10T00:00:00Z"), 2)).toBe(
      "https://shop.example.com/wp-json/wc/v3/orders?after=2026-11-10T00%3A00%3A00.000Z&per_page=50&orderby=date&order=asc&page=2",
    );
  });
});

describe("WhatsApp templates", () => {
  it("every system template is one Meta will accept", () => {
    for (const t of SYSTEM_TEMPLATES) {
      expect(
        validateTemplateDraft({ name: t.name, language: t.language, category: t.category, body: t.body, examples: [...t.examples], buttons: [...t.buttons] }),
      ).toBeNull();
    }
  });

  it("catches what Meta would reject", () => {
    const ok = { name: "t", language: "en", category: "utility" as const, body: "Hello {{1}}, thanks.", examples: ["A"], buttons: [] };
    expect(validateTemplateDraft(ok)).toBeNull();
    expect(validateTemplateDraft({ ...ok, name: "Bad Name" })).toContain("lower-case");
    expect(validateTemplateDraft({ ...ok, body: "{{1}} hello" })).toContain("start or end");
    expect(validateTemplateDraft({ ...ok, body: "Hi {{2}} there" , examples: ["A", "B"] })).toContain("{{1}} is missing");
    expect(validateTemplateDraft({ ...ok, examples: [] })).toContain("example");
    expect(validateTemplateDraft({ ...ok, buttons: ["a", "b", "c", "d"] })).toContain("At most 3");
  });

  it("builds the create payload with examples and quick replies", () => {
    expect(createTemplatePayload({ name: "t", language: "en", category: "utility", body: "Hi {{1}}.", examples: ["A"], buttons: ["Yes"] })).toEqual({
      name: "t",
      language: "en",
      category: "UTILITY",
      components: [
        { type: "BODY", text: "Hi {{1}}.", example: { body_text: [["A"]] } },
        { type: "BUTTONS", buttons: [{ type: "QUICK_REPLY", text: "Yes" }] },
      ],
    });
  });

  it("sends body values flattened, and a payload per button", () => {
    const p = templateSendPayload({ to: "x", name: "t", language: "en", bodyParams: ["two\nlines"], buttonPayloads: ["cod:a:confirm", "cod:a:cancel"] }, "923001234567");
    expect(p.template.components).toEqual([
      { type: "body", parameters: [{ type: "text", text: "two lines" }] },
      { type: "button", sub_type: "quick_reply", index: "0", parameters: [{ type: "payload", payload: "cod:a:confirm" }] },
      { type: "button", sub_type: "quick_reply", index: "1", parameters: [{ type: "payload", payload: "cod:a:cancel" }] },
    ]);
    expect(templateValue("a\t\tb     c")).toBe("a b c");
  });
});
