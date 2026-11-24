import type { OrderContact } from "./identity.ts";
import type { OrderFacts } from "../../core/types.ts";

// Turns a Shopify order node into the small set of facts a support reply may state. Pure: no SDK,
// no network.
//
// Only what is needed to answer "where is my order" is carried over. A full shipping address,
// prices, discounts and customer notes are deliberately left behind: anything put in this object
// can end up in a reply, and the less of a customer's data that reaches the model the better.

export type ShopifyTrackingInfo = { number?: string | null; url?: string | null; company?: string | null };
export type ShopifyFulfillment = { status?: string | null; trackingInfo?: (ShopifyTrackingInfo | null)[] | null };

export type ShopifyOrderNode = {
  id?: string | null;
  name?: string | null;
  createdAt?: string | null;
  cancelledAt?: string | null;
  displayFulfillmentStatus?: string | null;
  displayFinancialStatus?: string | null;
  email?: string | null;
  phone?: string | null;
  customer?: { email?: string | null; phone?: string | null } | null;
  shippingAddress?: { city?: string | null; country?: string | null; phone?: string | null } | null;
  lineItems?: { nodes?: ({ title?: string | null; quantity?: number | null } | null)[] | null } | null;
  fulfillments?: (ShopifyFulfillment | null)[] | null;
};

const MAX_ITEMS = 20;
const MAX_SHIPMENTS = 10;

// Shopify returns SCREAMING_SNAKE_CASE enums. Lowercase words read better in a reply and give the
// model nothing to copy verbatim that would look like a system value.
export function humanStatus(value: string | null | undefined, fallback: string): string {
  const trimmed = (value ?? "").trim();
  if (!trimmed) return fallback;
  return trimmed.toLowerCase().replace(/_/g, " ");
}

function isoDate(value: string | null | undefined): string {
  const trimmed = (value ?? "").trim();
  if (!trimmed) return "unknown";
  const date = new Date(trimmed);
  return Number.isNaN(date.getTime()) ? "unknown" : date.toISOString();
}

// Every address the order could be matched against: the order's own contact details, the linked
// customer record, and the shipping address phone. A sender matching any of them is the customer.
export function orderContacts(node: ShopifyOrderNode): OrderContact[] {
  return [
    { email: node.email ?? null, phone: node.phone ?? null },
    { email: node.customer?.email ?? null, phone: node.customer?.phone ?? null },
    { email: null, phone: node.shippingAddress?.phone ?? null },
  ];
}

export function mapOrder(node: ShopifyOrderNode, reference: string): OrderFacts {
  const items = (node.lineItems?.nodes ?? [])
    .filter((item): item is { title?: string | null; quantity?: number | null } => item != null)
    .slice(0, MAX_ITEMS)
    .map((item) => ({ title: (item.title ?? "item").trim() || "item", quantity: item.quantity ?? 1 }));

  const shipments = (node.fulfillments ?? [])
    .filter((f): f is ShopifyFulfillment => f != null)
    .slice(0, MAX_SHIPMENTS)
    .flatMap((fulfillment) => {
      const status = humanStatus(fulfillment.status, "in progress");
      const tracking = (fulfillment.trackingInfo ?? []).filter((t): t is ShopifyTrackingInfo => t != null);
      // A fulfillment with no tracking is still worth mentioning: it means it has been packed.
      if (tracking.length === 0) return [{ carrier: null, trackingNumber: null, trackingUrl: null, status }];
      return tracking.map((t) => ({
        carrier: (t.company ?? "").trim() || null,
        trackingNumber: (t.number ?? "").trim() || null,
        trackingUrl: (t.url ?? "").trim() || null,
        status,
      }));
    });

  const city = (node.shippingAddress?.city ?? "").trim();
  const country = (node.shippingAddress?.country ?? "").trim();
  const destination = [city, country].filter(Boolean).join(", ") || null;

  return {
    // The shop's own order name when it has one, so the reply matches what is on the receipt.
    reference: (node.name ?? "").trim() || reference,
    placedAt: isoDate(node.createdAt),
    fulfillmentStatus: humanStatus(node.displayFulfillmentStatus, "unfulfilled"),
    financialStatus: humanStatus(node.displayFinancialStatus, "unknown"),
    cancelledAt: node.cancelledAt ? isoDate(node.cancelledAt) : null,
    items,
    shipments,
    destination,
  };
}
