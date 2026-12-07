import type { OrderLookup, OrderLookupResult } from "../../core/types.ts";
import { matchIdentity } from "./identity.ts";
import { mapOrder, orderContacts, type ShopifyOrderNode } from "./map-order.ts";
import { normaliseOrderReference, orderSearchQuery } from "./order-reference.ts";

// Shopify Admin GraphQL, read-only (invariant: no writes in v1). Needs the read_orders scope.

export const SHOPIFY_API_VERSION = "2026-01";
const TIMEOUT_MS = 12_000;

// Only a real Shopify-hosted admin domain. This is the one place a client-supplied value becomes a
// URL, so it is validated rather than trusted.
const SHOP_DOMAIN = /^[a-z0-9][a-z0-9-]{0,58}[a-z0-9]\.myshopify\.com$/;

export function isShopDomain(value: string): boolean {
  return SHOP_DOMAIN.test(value.trim().toLowerCase());
}

// Accepts what a client is likely to paste: a bare handle, the admin URL, or the domain.
export function normaliseShopDomain(value: string): string | null {
  let text = value.trim().toLowerCase();
  if (!text) return null;
  text = text.replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/:\d+$/, "");
  if (!text.includes(".")) text = `${text}.myshopify.com`;
  return isShopDomain(text) ? text : null;
}

export function adminGraphqlUrl(shopDomain: string, apiVersion = SHOPIFY_API_VERSION): string {
  if (!isShopDomain(shopDomain)) throw new Error(`Refusing to call a non-Shopify host: ${shopDomain}`);
  return `https://${shopDomain}/admin/api/${apiVersion}/graphql.json`;
}

// `first: 2` so an ambiguous reference (two orders matching) can be detected rather than guessed at.
const FIND_ORDER = `
query FindOrder($query: String!) {
  orders(first: 2, query: $query, sortKey: CREATED_AT, reverse: true) {
    nodes {
      id
      name
      createdAt
      cancelledAt
      displayFulfillmentStatus
      displayFinancialStatus
      email
      phone
      customer { email phone }
      shippingAddress { city country phone }
      lineItems(first: 20) { nodes { title quantity } }
      fulfillments(first: 10) {
        status
        trackingInfo { number url company }
      }
    }
  }
}`;

type GraphqlResponse = {
  data?: { orders?: { nodes?: (ShopifyOrderNode | null)[] | null } | null } | null;
  errors?: { message?: string }[] | null;
};

// A short-lived token's source. renew: drop the cached token and fetch a new one.
export type ShopifyTokenSource = (opts?: { renew?: boolean }) => Promise<string>;
// accessToken: a permanent token, or a source that fetches (and renews) a short-lived one.
export type ShopifyCredentials = { shopDomain: string; accessToken: string | ShopifyTokenSource; apiVersion?: string };

// One Admin GraphQL call. With a short-lived token, a 401 (revoked or rotated) gets one retry with a
// freshly fetched token. Throws only when Shopify (or its token endpoint) cannot be reached or
// refuses the app; callers turn that into "unavailable", never a guess.
export async function shopifyGraphql(c: ShopifyCredentials, body: unknown, fetchImpl: typeof fetch = fetch, timeoutMs = TIMEOUT_MS): Promise<Response> {
  const send = (token: string) =>
    fetchImpl(adminGraphqlUrl(c.shopDomain, c.apiVersion), {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": token },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  if (typeof c.accessToken === "string") return send(c.accessToken);
  const response = await send(await c.accessToken());
  if (response.status !== 401) return response;
  return send(await c.accessToken({ renew: true }));
}

export class ShopifyOrderLookup implements OrderLookup {
  constructor(
    private readonly credentials: ShopifyCredentials,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async lookup({ reference, senderHandle }: { reference: string; senderHandle: string | null }): Promise<OrderLookupResult> {
    const normalised = normaliseOrderReference(reference);
    if (!normalised) return { outcome: "not_found" };

    let response: Response;
    try {
      response = await shopifyGraphql(this.credentials, { query: FIND_ORDER, variables: { query: orderSearchQuery(normalised) } }, this.fetchImpl);
    } catch (error) {
      return { outcome: "unavailable", detail: `Shopify request failed: ${(error as Error).message}` };
    }

    if (!response.ok) {
      return { outcome: "unavailable", detail: describeHttpFailure(response.status) };
    }

    const body = (await response.json().catch(() => null)) as GraphqlResponse | null;
    if (!body) return { outcome: "unavailable", detail: "Shopify returned a response we could not read." };
    if (body.errors?.length) {
      return { outcome: "unavailable", detail: `Shopify rejected the query: ${body.errors[0]?.message ?? "unknown error"}` };
    }

    const nodes = (body.data?.orders?.nodes ?? []).filter((n): n is ShopifyOrderNode => n !== null);
    if (nodes.length === 0) return { outcome: "not_found" };
    // Two orders match that reference. Guessing which one the customer means could tell them about
    // somebody else's order, so a human decides.
    if (nodes.length > 1) return { outcome: "unverified" };

    const node = nodes[0]!;
    // Invariant 4: the sender must be shown to be this order's customer.
    let matchedOn: "email" | "phone" | null = null;
    for (const contact of orderContacts(node)) {
      const match = matchIdentity(senderHandle, contact);
      if (match) {
        matchedOn = match;
        break;
      }
    }
    if (!matchedOn) return { outcome: "unverified" };

    return { outcome: "verified", order: mapOrder(node, normalised), matchedOn };
  }
}

export function describeHttpFailure(status: number): string {
  if (status === 401 || status === 403) return "Shopify refused our access token. Reconnect the store.";
  if (status === 402) return "The Shopify store is frozen or unpaid.";
  if (status === 404) return "The Shopify store could not be found.";
  if (status === 423) return "The Shopify store is locked.";
  if (status === 429) return "Shopify is rate limiting us.";
  if (status >= 500) return "Shopify is unavailable.";
  return `Shopify returned HTTP ${status}.`;
}
