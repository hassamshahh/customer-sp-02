import { adminGraphqlUrl, describeHttpFailure, SHOPIFY_API_VERSION, shopifyAccessToken, type ShopifyCredentials } from "./client.ts";

// Abandoned checkouts, read-only. Shopify keeps a checkout as "abandoned" until it is completed;
// completedAt tells us it became an order.

const ABANDONED = `
query Abandoned($query: String!, $after: String) {
  abandonedCheckouts(first: 50, query: $query, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id
      createdAt
      completedAt
      abandonedCheckoutUrl
      customer { firstName lastName phone }
      shippingAddress { firstName lastName phone }
      billingAddress { phone }
      totalPriceSet { shopMoney { amount currencyCode } }
      lineItems(first: 5) { nodes { title quantity } }
    }
  }
}`;

export type CheckoutNode = {
  id?: string | null;
  createdAt?: string | null;
  completedAt?: string | null;
  abandonedCheckoutUrl?: string | null;
  customer?: { firstName?: string | null; lastName?: string | null; phone?: string | null } | null;
  shippingAddress?: { firstName?: string | null; lastName?: string | null; phone?: string | null } | null;
  billingAddress?: { phone?: string | null } | null;
  totalPriceSet?: { shopMoney?: { amount?: string | null; currencyCode?: string | null } | null } | null;
  lineItems?: { nodes?: ({ title?: string | null; quantity?: number | null } | null)[] | null } | null;
};

export type CheckoutInput = {
  externalId: string;
  customerName: string | null;
  phoneRaw: string | null;
  total: string | null;
  currency: string | null;
  recoveryUrl: string | null;
  items: { name: string; quantity: number }[];
  abandonedAt: string;
  completed: boolean;
};

const join = (...parts: (string | null | undefined)[]) => parts.map((p) => (p ?? "").trim()).filter(Boolean).join(" ") || null;

export function mapCheckout(n: CheckoutNode): CheckoutInput | null {
  if (!n.id || !n.createdAt) return null;
  // The link goes into a customer's message, so only a plain https link is ever used.
  const url = n.abandonedCheckoutUrl && /^https:\/\//.test(n.abandonedCheckoutUrl) ? n.abandonedCheckoutUrl : null;
  return {
    externalId: n.id,
    customerName: join(n.shippingAddress?.firstName, n.shippingAddress?.lastName) ?? join(n.customer?.firstName, n.customer?.lastName),
    phoneRaw: n.shippingAddress?.phone || n.customer?.phone || n.billingAddress?.phone || null,
    total: n.totalPriceSet?.shopMoney?.amount ?? null,
    currency: n.totalPriceSet?.shopMoney?.currencyCode ?? null,
    recoveryUrl: url,
    items: (n.lineItems?.nodes ?? []).flatMap((i) => (i?.title ? [{ name: i.title, quantity: i.quantity ?? 1 }] : [])),
    abandonedAt: n.createdAt,
    completed: Boolean(n.completedAt),
  };
}

export async function fetchAbandonedCheckouts(
  c: ShopifyCredentials,
  since: Date,
  fetchImpl: typeof fetch = fetch,
  maxPages = 4,
): Promise<{ ok: true; checkouts: CheckoutInput[] } | { ok: false; error: string }> {
  const checkouts: CheckoutInput[] = [];
  let after: string | null = null;
  for (let page = 0; page < maxPages; page++) {
    let response: Response;
    try {
      const token = await shopifyAccessToken(c);
      response = await fetchImpl(adminGraphqlUrl(c.shopDomain, c.apiVersion ?? SHOPIFY_API_VERSION), {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": token },
        body: JSON.stringify({ query: ABANDONED, variables: { query: `created_at:>='${since.toISOString()}'`, after } }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      return { ok: false, error: `Shopify request failed: ${(error as Error).message}` };
    }
    if (!response.ok) return { ok: false, error: describeHttpFailure(response.status) };
    const body = (await response.json().catch(() => null)) as {
      data?: { abandonedCheckouts?: { pageInfo?: { hasNextPage?: boolean; endCursor?: string | null }; nodes?: (CheckoutNode | null)[] } };
      errors?: { message?: string }[];
    } | null;
    if (!body) return { ok: false, error: "Shopify returned a response we could not read." };
    if (body.errors?.length) return { ok: false, error: `Shopify rejected the query: ${body.errors[0]?.message ?? "unknown error"}` };
    for (const node of body.data?.abandonedCheckouts?.nodes ?? []) {
      const mapped = node ? mapCheckout(node) : null;
      if (mapped) checkouts.push(mapped);
    }
    const info = body.data?.abandonedCheckouts?.pageInfo;
    if (!info?.hasNextPage || !info.endCursor) break;
    after = info.endCursor;
  }
  return { ok: true, checkouts };
}
