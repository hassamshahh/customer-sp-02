import { describe, expect, it } from "vitest";
import { humanStatus, mapOrder, orderContacts, type ShopifyOrderNode } from "./map-order.ts";

describe("humanStatus", () => {
  it.each([
    ["FULFILLED", "fulfilled"],
    ["PARTIALLY_FULFILLED", "partially fulfilled"],
    ["PAID", "paid"],
  ])("turns %j into %j", (input, expected) => {
    expect(humanStatus(input, "fallback")).toBe(expected);
  });

  it.each([null, undefined, "", "   "])("falls back for %j", (input) => {
    expect(humanStatus(input, "unfulfilled")).toBe("unfulfilled");
  });
});

describe("orderContacts", () => {
  it("offers the order, the customer record and the shipping phone", () => {
    const contacts = orderContacts({
      email: "order@example.com",
      phone: "+1",
      customer: { email: "customer@example.com", phone: "+2" },
      shippingAddress: { phone: "+3" },
    });
    expect(contacts).toEqual([
      { email: "order@example.com", phone: "+1" },
      { email: "customer@example.com", phone: "+2" },
      { email: null, phone: "+3" },
    ]);
  });

  it("copes with an order that has none of them", () => {
    expect(orderContacts({})).toEqual([
      { email: null, phone: null },
      { email: null, phone: null },
      { email: null, phone: null },
    ]);
  });
});

describe("mapOrder", () => {
  const node: ShopifyOrderNode = {
    name: "#1234",
    createdAt: "2026-09-20T10:00:00.000Z",
    displayFulfillmentStatus: "FULFILLED",
    displayFinancialStatus: "PAID",
    shippingAddress: { city: "Lahore", country: "Pakistan" },
    lineItems: { nodes: [{ title: "Blue kurta", quantity: 2 }] },
    fulfillments: [{ status: "SUCCESS", trackingInfo: [{ number: "TRK1", url: "https://t/1", company: "TCS" }] }],
  };

  it("carries over the facts a reply may state", () => {
    expect(mapOrder(node, "1234")).toEqual({
      reference: "#1234",
      placedAt: "2026-09-20T10:00:00.000Z",
      fulfillmentStatus: "fulfilled",
      financialStatus: "paid",
      cancelledAt: null,
      items: [{ title: "Blue kurta", quantity: 2 }],
      shipments: [{ carrier: "TCS", trackingNumber: "TRK1", trackingUrl: "https://t/1", status: "success" }],
      destination: "Lahore, Pakistan",
    });
  });

  // Anything in this object can end up in a reply, so the full address must not be.
  it("reduces the address to a city and country", () => {
    const mapped = mapOrder(
      { ...node, shippingAddress: { city: "Lahore", country: "Pakistan", phone: "+923001234567" } },
      "1234",
    );
    expect(mapped.destination).toBe("Lahore, Pakistan");
    expect(JSON.stringify(mapped)).not.toContain("923001234567");
  });

  it("falls back to the reference we searched for when the order has no name", () => {
    expect(mapOrder({ ...node, name: null }, "1234").reference).toBe("1234");
  });

  it("reports a cancelled order", () => {
    const mapped = mapOrder({ ...node, cancelledAt: "2026-09-21T00:00:00.000Z" }, "1234");
    expect(mapped.cancelledAt).toBe("2026-09-21T00:00:00.000Z");
  });

  it("marks an unparseable date as unknown rather than inventing one", () => {
    expect(mapOrder({ ...node, createdAt: "not a date" }, "1234").placedAt).toBe("unknown");
    expect(mapOrder({ ...node, createdAt: null }, "1234").placedAt).toBe("unknown");
  });

  // A packed-but-untracked fulfillment is still useful: the customer learns it has shipped.
  it("keeps a fulfillment that has no tracking", () => {
    const mapped = mapOrder({ ...node, fulfillments: [{ status: "SUCCESS", trackingInfo: [] }] }, "1234");
    expect(mapped.shipments).toEqual([{ carrier: null, trackingNumber: null, trackingUrl: null, status: "success" }]);
  });

  it("flattens several tracking numbers in one fulfillment", () => {
    const mapped = mapOrder(
      {
        ...node,
        fulfillments: [{ status: "SUCCESS", trackingInfo: [{ number: "A" }, { number: "B" }] }],
      },
      "1234",
    );
    expect(mapped.shipments.map((s) => s.trackingNumber)).toEqual(["A", "B"]);
  });

  it("handles an order with nothing in it", () => {
    const mapped = mapOrder({}, "1234");
    expect(mapped).toMatchObject({
      reference: "1234",
      fulfillmentStatus: "unfulfilled",
      financialStatus: "unknown",
      items: [],
      shipments: [],
      destination: null,
    });
  });

  it("survives nulls inside the arrays", () => {
    const mapped = mapOrder({ lineItems: { nodes: [null, { title: "X", quantity: 1 }] }, fulfillments: [null] }, "1234");
    expect(mapped.items).toEqual([{ title: "X", quantity: 1 }]);
    expect(mapped.shipments).toEqual([]);
  });

  it("caps the number of items so a huge order cannot flood the prompt", () => {
    const nodes = Array.from({ length: 50 }, (_, i) => ({ title: `Item ${i}`, quantity: 1 }));
    expect(mapOrder({ lineItems: { nodes } }, "1234").items).toHaveLength(20);
  });

  it("defaults a missing quantity to one", () => {
    expect(mapOrder({ lineItems: { nodes: [{ title: "X" }] } }, "1234").items[0]!.quantity).toBe(1);
  });
});
