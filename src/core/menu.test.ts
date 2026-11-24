import { describe, expect, it } from "vitest";
import { articleReply, isMenuTrigger, menuStep, parseChoice, renderMenu, validateMenu, type MenuSettings } from "./menu";
import { menuOutcome } from "./menu-outcome";

const ART = "3f2b6c1e-8a4d-4f7b-9c2e-1a2b3c4d5e6f";
const settings: MenuSettings = {
  enabled: true,
  keywords: ["menu", "hi", "assalam o alaikum"],
  intro: "How can we help? Reply with a number:",
  options: [
    { label: "Delivery", action: "article", articleId: ART },
    { label: "Opening hours", action: "text", text: "We reply 10:00 to 19:00, Monday to Saturday." },
    { label: "Talk to a person", action: "handoff" },
  ],
};
const now = new Date("2026-10-05T12:00:00Z");
const minutesAgo = (m: number) => new Date(now.getTime() - m * 60_000).toISOString();

describe("triggers and choices", () => {
  it("opens on a whole-message keyword, in any spelling", () => {
    expect(isMenuTrigger("Hi!", settings.keywords)).toBe(true);
    expect(isMenuTrigger("Assalam-o-Alaikum", settings.keywords)).toBe(true);
    expect(isMenuTrigger("hi, where is my order?", settings.keywords)).toBe(false);
  });

  it("reads a number in Latin, Urdu or Arabic digits", () => {
    expect(parseChoice("2")).toBe(2);
    expect(parseChoice(" 3. ")).toBe(3);
    expect(parseChoice("۲")).toBe(2);
    expect(parseChoice("٣")).toBe(3);
    expect(parseChoice("2 suits please")).toBeNull();
  });
});

describe("menuStep", () => {
  it("shows the menu for a keyword", () => {
    expect(menuStep({ settings, message: "menu", menuShownAt: null, now })).toEqual({
      kind: "show",
      text: "How can we help? Reply with a number:\n\n1. Delivery\n2. Opening hours\n3. Talk to a person",
    });
  });

  it("takes a number as a choice only soon after the menu", () => {
    expect(menuStep({ settings, message: "2", menuShownAt: minutesAgo(5), now })).toMatchObject({ kind: "choice", number: 2 });
    expect(menuStep({ settings, message: "2", menuShownAt: minutesAgo(45), now })).toBeNull();
    expect(menuStep({ settings, message: "2", menuShownAt: null, now })).toBeNull();
    expect(menuStep({ settings, message: "7", menuShownAt: minutesAgo(1), now })).toBeNull();
  });

  it("does nothing when switched off", () => {
    expect(menuStep({ settings: { ...settings, enabled: false }, message: "menu", menuShownAt: null, now })).toBeNull();
    expect(menuStep({ settings: null, message: "menu", menuShownAt: null, now })).toBeNull();
  });
});

describe("menuOutcome", () => {
  const context = {
    mode: "shadow" as const,
    articles: [{ id: ART, version: 3, title: "Delivery", body: "Orders arrive in 2 to 4 days." }],
    transcript: [{ author: "customer" as const, body: "3" }],
    afterHours: null,
  };

  // Every word is the business's own, so review mode does not hold it back.
  it("sends the menu and text replies even in review mode", () => {
    expect(menuOutcome({ kind: "show", text: renderMenu(settings.intro, settings.options) }, context)).toMatchObject({
      decision: "auto_reply",
      confidence: "template",
    });
    expect(menuOutcome({ kind: "choice", number: 2, option: settings.options[1]! }, context)).toMatchObject({
      decision: "auto_reply",
      reply: "We reply 10:00 to 19:00, Monday to Saturday.",
    });
  });

  it("sends an approved article with its version recorded", () => {
    expect(menuOutcome({ kind: "choice", number: 1, option: settings.options[0]! }, context)).toMatchObject({
      reply: "Delivery\n\nOrders arrive in 2 to 4 days.",
      citations: [{ articleId: ART, version: 3 }],
    });
  });

  it("falls back to the AI when the article is no longer approved", () => {
    expect(menuOutcome({ kind: "choice", number: 1, option: settings.options[0]! }, { ...context, articles: [] })).toBeNull();
  });

  it("hands over with a holding message when a person is asked for", () => {
    expect(menuOutcome({ kind: "choice", number: 3, option: settings.options[2]! }, context)).toMatchObject({
      decision: "escalate",
      reason: "customer_asked_for_person",
      holdingText: expect.any(String),
    });
  });
});

describe("validateMenu and articleReply", () => {
  it("accepts a good menu and refuses broken ones", () => {
    expect(validateMenu(settings, new Set([ART]))).toBeNull();
    expect(validateMenu(settings, new Set())).toMatch(/approved article/);
    expect(validateMenu({ ...settings, options: [] }, new Set([ART]))).toMatch(/at least one option/);
    expect(validateMenu({ ...settings, options: [{ label: "", action: "handoff" }] }, new Set())).toMatch(/label/);
  });

  it("cuts a long article on a word boundary", () => {
    const reply = articleReply("T", "word ".repeat(600));
    expect(reply.length).toBeLessThanOrEqual(1500);
    expect(reply.endsWith("…")).toBe(true);
  });
});
