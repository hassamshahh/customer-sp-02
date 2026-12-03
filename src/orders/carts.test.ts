import { describe, expect, it } from "vitest";
import { fetchAbandonedCheckouts, mapCheckout } from "../integrations/shopify/checkouts.ts";
import { cartStep, cartValues } from "./carts.ts";

const now = new Date("2026-10-05T12:00:00Z");
const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000).toISOString();
const cart = (over: Partial<Parameters<typeof cartStep>[0]> = {}) => ({
  status: "waiting",
  abandonedAt: hoursAgo(2),
  phone: "923001234567",
  recoveryUrl: "https://kapra.myshopify.com/cart/c/abc",
  ...over,
});
const settings = (over: Partial<Parameters<typeof cartStep>[1]> = {}) => ({ delayHours: 1, now, optedIn: true, orderedSince: false, ...over });

describe("cartStep", () => {
  it("waits for the delay, then reminds an opted-in customer once", () => {
    expect(cartStep(cart({ abandonedAt: hoursAgo(0.5) }), settings())).toEqual({ action: "wait" });
    expect(cartStep(cart(), settings())).toEqual({ action: "remind" });
    expect(cartStep(cart({ status: "reminded" }), settings())).toEqual({ action: "wait" });
  });

  // A reminder is marketing: no consent, no message.
  it("skips customers who have not agreed to messages", () => {
    expect(cartStep(cart(), settings({ optedIn: false }))).toMatchObject({ action: "skip", reason: expect.stringContaining("agreed") });
  });

  it("leaves a cart alone once it became an order", () => {
    expect(cartStep(cart(), settings({ orderedSince: true }))).toEqual({ action: "recovered" });
  });

  it("skips carts with no phone, no link, or too old", () => {
    expect(cartStep(cart({ phone: null }), settings())).toMatchObject({ action: "skip" });
    expect(cartStep(cart({ recoveryUrl: null }), settings())).toMatchObject({ action: "skip" });
    expect(cartStep(cart({ abandonedAt: hoursAgo(30) }), settings())).toMatchObject({ action: "skip", reason: "Too old to remind" });
  });
});

describe("cartValues", () => {
  it("fills name, link and total", () => {
    expect(
      cartValues(["{name}", "{total}", "{link}"], { customerName: "Ayesha Khan", recoveryUrl: "https://s/c", totalCents: 450000, currency: "PKR" }),
    ).toEqual(["Ayesha", "PKR 4,500", "https://s/c"]);
  });
});

describe("Shopify abandoned checkouts", () => {
  it("maps a checkout and refuses a non-https link", () => {
    expect(
      mapCheckout({
        id: "gid://shopify/AbandonedCheckout/1",
        createdAt: "2026-10-05T10:00:00Z",
        completedAt: null,
        abandonedCheckoutUrl: "https://kapra.myshopify.com/cart/c/abc",
        shippingAddress: { firstName: "Ayesha", lastName: "K", phone: "0300 1234567" },
        totalPriceSet: { shopMoney: { amount: "4500.00", currencyCode: "PKR" } },
        lineItems: { nodes: [{ title: "Lawn suit", quantity: 1 }] },
      }),
    ).toMatchObject({ customerName: "Ayesha K", phoneRaw: "0300 1234567", recoveryUrl: "https://kapra.myshopify.com/cart/c/abc", completed: false });
    expect(mapCheckout({ id: "x", createdAt: "2026-10-05T10:00:00Z", abandonedCheckoutUrl: "javascript:alert(1)" })?.recoveryUrl).toBeNull();
  });

  it("reports a refused token", async () => {
    const impl = (async () => new Response("{}", { status: 403 })) as unknown as typeof fetch;
    expect(await fetchAbandonedCheckouts({ shopDomain: "kapra.myshopify.com", accessToken: "t" }, now, impl)).toMatchObject({ ok: false });
  });
});
