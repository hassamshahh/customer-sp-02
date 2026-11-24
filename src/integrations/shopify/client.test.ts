import { describe, expect, it } from "vitest";
import { adminGraphqlUrl, describeHttpFailure, isShopDomain, normaliseShopDomain, ShopifyOrderLookup } from "./client.ts";
import type { ShopifyOrderNode } from "./map-order.ts";

describe("isShopDomain", () => {
  it.each(["zari-threads.myshopify.com", "abc.myshopify.com", "a1.myshopify.com"])("accepts %j", (domain) => {
    expect(isShopDomain(domain)).toBe(true);
  });

  // The shop domain is the one client-supplied value that becomes a URL we call with a credential.
  it.each([
    "evil.com",
    "zari.myshopify.com.evil.com",
    "localhost",
    "127.0.0.1",
    "169.254.169.254",
    "zari.myshopify.com:8080",
    "-zari.myshopify.com",
    "zari-.myshopify.com",
    "zari.MYSHOPIFY.com/../admin",
    "",
  ])("rejects %j", (domain) => {
    expect(isShopDomain(domain)).toBe(false);
  });
});

describe("normaliseShopDomain", () => {
  it.each([
    ["zari-threads", "zari-threads.myshopify.com"],
    ["zari-threads.myshopify.com", "zari-threads.myshopify.com"],
    ["https://zari-threads.myshopify.com", "zari-threads.myshopify.com"],
    ["https://zari-threads.myshopify.com/admin/orders", "zari-threads.myshopify.com"],
    ["  ZARI-THREADS.myshopify.com  ", "zari-threads.myshopify.com"],
  ])("reads %j as %j", (input, expected) => {
    expect(normaliseShopDomain(input)).toBe(expected);
  });

  it.each(["", "   ", "evil.com", "https://evil.com", "zari.myshopify.com.evil.com"])("rejects %j", (input) => {
    expect(normaliseShopDomain(input)).toBeNull();
  });
});

describe("adminGraphqlUrl", () => {
  it("builds the admin endpoint", () => {
    expect(adminGraphqlUrl("zari.myshopify.com", "2026-01")).toBe(
      "https://zari.myshopify.com/admin/api/2026-01/graphql.json",
    );
  });

  it("refuses a host that is not Shopify", () => {
    expect(() => adminGraphqlUrl("evil.com")).toThrow(/non-Shopify/i);
  });
});

describe("describeHttpFailure", () => {
  it.each([
    [401, /access token/i],
    [402, /frozen|unpaid/i],
    [404, /could not be found/i],
    [423, /locked/i],
    [429, /rate limiting/i],
    [503, /unavailable/i],
  ])("explains HTTP %i", (status, expected) => {
    expect(describeHttpFailure(status)).toMatch(expected);
  });
});

const order: ShopifyOrderNode = {
  name: "#1234",
  createdAt: "2026-09-20T10:00:00Z",
  displayFulfillmentStatus: "FULFILLED",
  displayFinancialStatus: "PAID",
  email: "jane@example.com",
  customer: { email: "jane@example.com", phone: "+923001234567" },
  shippingAddress: { city: "Lahore", country: "Pakistan" },
  lineItems: { nodes: [{ title: "Blue kurta", quantity: 1 }] },
  fulfillments: [{ status: "SUCCESS", trackingInfo: [{ number: "TRK1", url: "https://track/1", company: "TCS" }] }],
};

function lookupWith(
  response: { status?: number; body?: unknown } | Error,
  credentials = { shopDomain: "zari.myshopify.com", accessToken: "token" },
) {
  const fetchImpl = (async () => {
    if (response instanceof Error) throw response;
    return {
      ok: (response.status ?? 200) < 400,
      status: response.status ?? 200,
      json: async () => response.body ?? {},
    } as Response;
  }) as unknown as typeof fetch;
  return new ShopifyOrderLookup(credentials, fetchImpl);
}

const oneOrder = (node: ShopifyOrderNode = order) => ({ data: { orders: { nodes: [node] } } });

describe("ShopifyOrderLookup", () => {
  it("returns verified facts when the sender is the order's customer", async () => {
    const result = await lookupWith({ body: oneOrder() }).lookup({
      reference: "1234",
      senderHandle: "jane@example.com",
    });
    expect(result.outcome).toBe("verified");
    if (result.outcome === "verified") {
      expect(result.matchedOn).toBe("email");
      expect(result.order.reference).toBe("#1234");
      expect(result.order.fulfillmentStatus).toBe("fulfilled");
      expect(result.order.shipments[0]).toMatchObject({ carrier: "TCS", trackingNumber: "TRK1" });
    }
  });

  it("matches a WhatsApp sender on phone", async () => {
    const result = await lookupWith({ body: oneOrder() }).lookup({ reference: "1234", senderHandle: "923001234567" });
    expect(result.outcome).toBe("verified");
    if (result.outcome === "verified") expect(result.matchedOn).toBe("phone");
  });

  // Invariant 4.
  it("refuses to confirm the order for a different sender", async () => {
    const result = await lookupWith({ body: oneOrder() }).lookup({
      reference: "1234",
      senderHandle: "someone-else@example.com",
    });
    expect(result).toEqual({ outcome: "unverified" });
  });

  it("refuses when the sender has no handle at all", async () => {
    const result = await lookupWith({ body: oneOrder() }).lookup({ reference: "1234", senderHandle: null });
    expect(result).toEqual({ outcome: "unverified" });
  });

  it("reports not_found when nothing matches", async () => {
    const result = await lookupWith({ body: { data: { orders: { nodes: [] } } } }).lookup({
      reference: "1234",
      senderHandle: "jane@example.com",
    });
    expect(result).toEqual({ outcome: "not_found" });
  });

  it("rejects a reference that could not be a real order number without calling Shopify", async () => {
    let called = false;
    const fetchImpl = (async () => {
      called = true;
      return new Response("{}");
    }) as unknown as typeof fetch;
    const lookup = new ShopifyOrderLookup({ shopDomain: "zari.myshopify.com", accessToken: "t" }, fetchImpl);
    expect(await lookup.lookup({ reference: "my order", senderHandle: "jane@example.com" })).toEqual({
      outcome: "not_found",
    });
    expect(called).toBe(false);
  });

  // Two orders share the reference: guessing could reveal somebody else's order.
  it("will not guess between two matching orders", async () => {
    const result = await lookupWith({ body: { data: { orders: { nodes: [order, order] } } } }).lookup({
      reference: "1234",
      senderHandle: "jane@example.com",
    });
    expect(result).toEqual({ outcome: "unverified" });
  });

  it.each([
    ["a network failure", new Error("socket hang up"), /request failed/i],
    ["an auth failure", { status: 401 }, /access token/i],
    ["an outage", { status: 503 }, /unavailable/i],
  ])("reports %s as unavailable", async (_label, response, expected) => {
    const result = await lookupWith(response as { status?: number } | Error).lookup({
      reference: "1234",
      senderHandle: "jane@example.com",
    });
    expect(result.outcome).toBe("unavailable");
    if (result.outcome === "unavailable") expect(result.detail).toMatch(expected);
  });

  it("reports GraphQL errors as unavailable rather than not_found", async () => {
    const result = await lookupWith({ body: { errors: [{ message: "Access denied for orders field" }] } }).lookup({
      reference: "1234",
      senderHandle: "jane@example.com",
    });
    expect(result.outcome).toBe("unavailable");
    if (result.outcome === "unavailable") expect(result.detail).toMatch(/Access denied/);
  });

  it("reports an unreadable body as unavailable", async () => {
    const fetchImpl = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => {
          throw new Error("not json");
        },
      }) as unknown as Response) as unknown as typeof fetch;
    const lookup = new ShopifyOrderLookup({ shopDomain: "zari.myshopify.com", accessToken: "t" }, fetchImpl);
    const result = await lookup.lookup({ reference: "1234", senderHandle: "jane@example.com" });
    expect(result.outcome).toBe("unavailable");
  });

  it("sends the token in the Shopify header and never in the URL", async () => {
    let seenUrl = "";
    let seenHeaders: Record<string, string> = {};
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seenUrl = String(url);
      seenHeaders = init.headers as Record<string, string>;
      return { ok: true, status: 200, json: async () => oneOrder() } as Response;
    }) as unknown as typeof fetch;
    await new ShopifyOrderLookup({ shopDomain: "zari.myshopify.com", accessToken: "secret-token" }, fetchImpl).lookup({
      reference: "1234",
      senderHandle: "jane@example.com",
    });
    expect(seenUrl).toBe("https://zari.myshopify.com/admin/api/2026-01/graphql.json");
    expect(seenUrl).not.toContain("secret-token");
    expect(seenHeaders["X-Shopify-Access-Token"]).toBe("secret-token");
  });
});
