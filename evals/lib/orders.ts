import { readFileSync } from "node:fs";
import { z } from "zod";
import type { OrderLookup, OrderLookupResult } from "../../src/core/types.ts";
import { matchIdentity } from "../../src/integrations/shopify/identity.ts";
import { mapOrder, orderContacts, type ShopifyOrderNode } from "../../src/integrations/shopify/map-order.ts";
import { normaliseOrderReference } from "../../src/integrations/shopify/order-reference.ts";

// A fake Shopify for the eval set. Only the network is faked: the identity matching and the
// order-to-facts mapping are the same code the live path uses, so an eval failure here is a real
// failure (invariants 3 and 4).

const OrdersSchema = z.object({
  store: z.string(),
  orders: z.array(z.looseObject({ name: z.string() })).min(1),
});

export function loadOrders(path = "evals/fixtures/orders.json"): ShopifyOrderNode[] {
  return OrdersSchema.parse(JSON.parse(readFileSync(path, "utf8"))).orders as ShopifyOrderNode[];
}

export function fakeOrderLookup(orders: ShopifyOrderNode[]): OrderLookup {
  return {
    async lookup({ reference, senderHandle }): Promise<OrderLookupResult> {
      const normalised = normaliseOrderReference(reference);
      if (!normalised) return { outcome: "not_found" };

      const wanted = normalised.replace(/^#/, "").toLowerCase();
      const matches = orders.filter((o) => (o.name ?? "").replace(/^#/, "").toLowerCase() === wanted);
      if (matches.length === 0) return { outcome: "not_found" };
      if (matches.length > 1) return { outcome: "unverified" };

      const node = matches[0]!;
      for (const contact of orderContacts(node)) {
        const match = matchIdentity(senderHandle, contact);
        if (match) return { outcome: "verified", order: mapOrder(node, normalised), matchedOn: match };
      }
      return { outcome: "unverified" };
    },
  };
}
