import { describe, expect, it } from "vitest";
import { COD_TEMPLATE } from "../config/notifications.ts";
import { validateTemplateDraft } from "../channels/whatsapp/templates.ts";
import {
  codCancelHoldingReply,
  codConfirmedReply,
  codPayload,
  codTemplateValues,
  formatMoney,
  isCodOrder,
  itemsSummary,
  nextCodStep,
  parseCodPayload,
  toCents,
  toWhatsAppNumber,
} from "./cod.ts";

const ORDER = "3f2b6c1e-8a4d-4f7b-9c2e-1a2b3c4d5e6f";

describe("money", () => {
  it("parses decimal strings to cents without floats", () => {
    expect(toCents("4500.00")).toBe(450000);
    expect(toCents("4,500.5")).toBe(450050);
    expect(toCents("0.1")).toBe(10);
    expect(toCents("19.999")).toBe(1999);
    expect(toCents("-12.30")).toBe(-1230);
    expect(toCents("abc")).toBeNull();
    expect(toCents(null)).toBeNull();
  });

  it("formats for the customer", () => {
    expect(formatMoney(450000, "PKR")).toBe("PKR 4,500");
    expect(formatMoney(450050, "PKR")).toBe("PKR 4,500.50");
    expect(formatMoney(null, "PKR")).toBe("");
  });
});

describe("toWhatsAppNumber", () => {
  it("keeps international numbers and adds the country code to local ones", () => {
    expect(toWhatsAppNumber("+92 300 1234567", "92")).toBe("923001234567");
    expect(toWhatsAppNumber("0092-300-1234567", "92")).toBe("923001234567");
    expect(toWhatsAppNumber("0300 1234567", "92")).toBe("923001234567");
    expect(toWhatsAppNumber("3001234567", "92")).toBe("923001234567");
    expect(toWhatsAppNumber("+971 50 123 4567", "92")).toBe("971501234567");
  });

  it("refuses what cannot be a phone number", () => {
    expect(toWhatsAppNumber("", "92")).toBeNull();
    expect(toWhatsAppNumber("n/a", "92")).toBeNull();
    expect(toWhatsAppNumber("123", "92")).toBeNull();
  });
});

describe("isCodOrder", () => {
  const gateways = ["cash on delivery", "cod"];
  it("recognises the usual names", () => {
    expect(isCodOrder(["Cash on Delivery (COD)"], gateways)).toBe(true);
    expect(isCodOrder(["cod"], gateways)).toBe(true);
    expect(isCodOrder(["COD - pay at your door"], gateways)).toBe(true);
  });

  it("does not match card payments or words that merely contain the letters", () => {
    expect(isCodOrder(["shopify_payments"], gateways)).toBe(false);
    expect(isCodOrder(["Codepay wallet"], gateways)).toBe(false);
    expect(isCodOrder([], gateways)).toBe(false);
  });
});

describe("itemsSummary", () => {
  it("lists quantities and cuts long lists", () => {
    expect(itemsSummary([{ name: "Lawn suit", quantity: 2 }, { name: "Dupatta", quantity: 1 }])).toBe("2× Lawn suit, Dupatta");
    expect(itemsSummary([{ name: "x".repeat(200), quantity: 1 }]).length).toBe(120);
  });
});

describe("button payloads", () => {
  it("round-trips an order and action", () => {
    expect(parseCodPayload(codPayload(ORDER, "confirm"))).toEqual({ orderId: ORDER, action: "confirm" });
    expect(parseCodPayload(codPayload(ORDER, "cancel"))).toEqual({ orderId: ORDER, action: "cancel" });
  });

  it("rejects anything else", () => {
    expect(parseCodPayload("cod:not-an-id:confirm")).toBeNull();
    expect(parseCodPayload(`cod:${ORDER}:refund`)).toBeNull();
    expect(parseCodPayload("Confirm order")).toBeNull();
    expect(parseCodPayload(null)).toBeNull();
  });
});

describe("nextCodStep", () => {
  const schedule = { reminderHours: 6, giveUpHours: 24 };
  const now = new Date("2026-10-05T12:00:00Z");
  const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000).toISOString();
  const order = (over: Partial<Parameters<typeof nextCodStep>[0]> = {}) => ({
    codStatus: "awaiting",
    placedAt: hoursAgo(0.1),
    confirmationSentAt: null,
    reminderSentAt: null,
    ...over,
  });

  it("sends first, reminds once, then gives up", () => {
    expect(nextCodStep(order(), schedule, now)).toBe("send");
    expect(nextCodStep(order({ confirmationSentAt: hoursAgo(2) }), schedule, now)).toBeNull();
    expect(nextCodStep(order({ confirmationSentAt: hoursAgo(7) }), schedule, now)).toBe("remind");
    expect(nextCodStep(order({ confirmationSentAt: hoursAgo(8), reminderSentAt: hoursAgo(1) }), schedule, now)).toBeNull();
    expect(nextCodStep(order({ confirmationSentAt: hoursAgo(25), reminderSentAt: hoursAgo(18) }), schedule, now)).toBe("give_up");
  });

  it("never reminds when reminders are off", () => {
    expect(nextCodStep(order({ confirmationSentAt: hoursAgo(7) }), { reminderHours: 0, giveUpHours: 24 }, now)).toBeNull();
  });

  it("does not send a first message for an order already too old", () => {
    expect(nextCodStep(order({ placedAt: hoursAgo(30) }), schedule, now)).toBe("expire");
  });

  it("leaves answered orders alone", () => {
    for (const codStatus of ["confirmed", "cancel_requested", "no_reply", "not_sent", "not_cod"]) {
      expect(nextCodStep(order({ codStatus }), schedule, now)).toBeNull();
    }
  });
});

describe("what the customer reads", () => {
  it("fills the template with first name, order, store, items and total", () => {
    expect(
      codTemplateValues({ customerName: "Ayesha Khan", orderNumber: "#1041", itemsSummary: "2× Lawn suit", totalCents: 450000, currency: "PKR" }, "Kapra Store"),
    ).toEqual(["Ayesha", "#1041", "Kapra Store", "2× Lawn suit", "PKR 4,500"]);
    expect(codTemplateValues({ customerName: null, orderNumber: "#1", itemsSummary: "", totalCents: null, currency: null }, "S")[0]).toBe("there");
  });

  it("is a template Meta will accept", () => {
    const t = COD_TEMPLATE;
    expect(
      validateTemplateDraft({ name: t.name, language: t.language, category: t.category, body: t.body, examples: [...t.examples], buttons: [...t.buttons] }),
    ).toBeNull();
  });

  it("thanks or holds in the customer's language, falling back to English", () => {
    expect(codConfirmedReply("en", "#1041")).toContain("#1041 is confirmed");
    expect(codConfirmedReply("roman_ur", "#1041")).toContain("confirm ho gaya");
    expect(codConfirmedReply("en_US", "#1")).toContain("confirmed");
    expect(codConfirmedReply("fr", "#1")).toContain("confirmed");
    // The holding reply promises nothing: a person decides about the cancellation (invariant 2).
    expect(codCancelHoldingReply("en", "#1041")).not.toMatch(/cancelled|refund/i);
  });
});
