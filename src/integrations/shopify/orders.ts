import type { StoreOrderInput } from "../../orders/cod.ts";
import { adminGraphqlUrl, describeHttpFailure, SHOPIFY_API_VERSION, shopifyAccessToken, type ShopifyCredentials } from "./client.ts";

// Recent orders, for COD confirmation. Read-only, with the same read_orders scope as the lookup.

const RECENT_ORDERS = `
query RecentOrders($query: String!, $after: String) {
  orders(first: 50, query: $query, sortKey: CREATED_AT, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id
      name
      createdAt
      cancelledAt
      paymentGatewayNames
      email
      phone
      customer { firstName lastName phone email }
      shippingAddress { firstName lastName phone }
      billingAddress { phone }
      totalPriceSet { shopMoney { amount currencyCode } }
      lineItems(first: 5) { nodes { title quantity } }
    }
  }
}`;

export type ShopifyOrderSummaryNode = {
  id?: string | null;
  name?: string | null;
  createdAt?: string | null;
  cancelledAt?: string | null;
  paymentGatewayNames?: (string | null)[] | null;
  email?: string | null;
  phone?: string | null;
  customer?: { firstName?: string | null; lastName?: string | null; phone?: string | null; email?: string | null } | null;
  shippingAddress?: { firstName?: string | null; lastName?: string | null; phone?: string | null } | null;
  billingAddress?: { phone?: string | null } | null;
  totalPriceSet?: { shopMoney?: { amount?: string | null; currencyCode?: string | null } | null } | null;
  lineItems?: { nodes?: ({ title?: string | null; quantity?: number | null } | null)[] | null } | null;
};

const join = (...parts: (string | null | undefined)[]) => parts.map((p) => (p ?? "").trim()).filter(Boolean).join(" ") || null;

export function mapShopifyOrder(n: ShopifyOrderSummaryNode): StoreOrderInput | null {
  if (!n.id || !n.name || !n.createdAt) return null;
  return {
    externalId: n.id,
    orderNumber: n.name,
    customerName: join(n.shippingAddress?.firstName, n.shippingAddress?.lastName) ?? join(n.customer?.firstName, n.customer?.lastName),
    // The shipping phone is the one a courier calls, so it is the likeliest WhatsApp number.
    phoneRaw: n.shippingAddress?.phone || n.phone || n.customer?.phone || n.billingAddress?.phone || null,
    email: n.email || n.customer?.email || null,
    total: n.totalPriceSet?.shopMoney?.amount ?? null,
    currency: n.totalPriceSet?.shopMoney?.currencyCode ?? null,
    paymentMethods: (n.paymentGatewayNames ?? []).filter((g): g is string => Boolean(g)),
    items: (n.lineItems?.nodes ?? []).flatMap((i) => (i?.title ? [{ name: i.title, quantity: i.quantity ?? 1 }] : [])),
    placedAt: n.createdAt,
    cancelled: Boolean(n.cancelledAt),
  };
}

export async function fetchRecentShopifyOrders(
  c: ShopifyCredentials,
  since: Date,
  fetchImpl: typeof fetch = fetch,
  maxPages = 4,
): Promise<{ ok: true; orders: StoreOrderInput[] } | { ok: false; error: string }> {
  const orders: StoreOrderInput[] = [];
  let after: string | null = null;
  for (let page = 0; page < maxPages; page++) {
    let response: Response;
    try {
      const token = await shopifyAccessToken(c);
      response = await fetchImpl(adminGraphqlUrl(c.shopDomain, c.apiVersion ?? SHOPIFY_API_VERSION), {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": token },
        body: JSON.stringify({ query: RECENT_ORDERS, variables: { query: `created_at:>='${since.toISOString()}'`, after } }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      return { ok: false, error: `Shopify request failed: ${(error as Error).message}` };
    }
    if (!response.ok) return { ok: false, error: describeHttpFailure(response.status) };
    const body = (await response.json().catch(() => null)) as {
      data?: { orders?: { pageInfo?: { hasNextPage?: boolean; endCursor?: string | null }; nodes?: (ShopifyOrderSummaryNode | null)[] } };
      errors?: { message?: string }[];
    } | null;
    if (!body) return { ok: false, error: "Shopify returned a response we could not read." };
    if (body.errors?.length) return { ok: false, error: `Shopify rejected the query: ${body.errors[0]?.message ?? "unknown error"}` };
    for (const node of body.data?.orders?.nodes ?? []) {
      const order = node ? mapShopifyOrder(node) : null;
      if (order) orders.push(order);
    }
    const info = body.data?.orders?.pageInfo;
    if (!info?.hasNextPage || !info.endCursor) break;
    after = info.endCursor;
  }
  return { ok: true, orders };
}
