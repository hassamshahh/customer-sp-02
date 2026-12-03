import { fetch as undiciFetch } from "undici";
import type { StoreOrderInput } from "../../orders/cod.ts";
import { env } from "../../config/env.ts";
import { assertFetchableUrl, guardedAgent } from "../../knowledge/safe-fetch.ts";

// WooCommerce REST API (v3), read-only: a key created in WooCommerce → Settings → Advanced → REST
// API with "Read" permission. Only HTTPS, so the key is never sent in clear text. Used for COD
// confirmation only (customer order lookup is Shopify).

export type WooCredentials = { siteUrl: string; consumerKey: string; consumerSecret: string };

// A store address as the owner pastes it, reduced to https://host[/path]. Null when it is not a
// plain public https address; the network guard checks the resolved IP on every request too.
export function normaliseWooSiteUrl(input: string): string | null {
  let text = input.trim();
  if (!text) return null;
  if (!/^[a-z]+:\/\//i.test(text)) text = `https://${text}`;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) return null;
  if (!url.hostname.includes(".") || url.hostname === "localhost") return null;
  const path = url.pathname.replace(/\/wp-json.*$/, "").replace(/\/+$/, "");
  return `https://${url.hostname.toLowerCase()}${path}`;
}

export function validWooKeys(key: string, secret: string): boolean {
  return /^ck_[a-f0-9]{20,64}$/i.test(key.trim()) && /^cs_[a-f0-9]{20,64}$/i.test(secret.trim());
}

// This client's WooCommerce credentials from env, or null when not configured. A malformed value
// that IS set throws: a present-but-wrong setting must not silently mean "no store".
export function wooCredentials(): WooCredentials | null {
  const e = env();
  if (!e.WOOCOMMERCE_SITE_URL && !e.WOOCOMMERCE_CONSUMER_KEY && !e.WOOCOMMERCE_CONSUMER_SECRET) return null;
  const siteUrl = normaliseWooSiteUrl(e.WOOCOMMERCE_SITE_URL ?? "");
  const key = e.WOOCOMMERCE_CONSUMER_KEY ?? "";
  const secret = e.WOOCOMMERCE_CONSUMER_SECRET ?? "";
  if (!siteUrl) throw new Error("WOOCOMMERCE_SITE_URL must be the store's public https address.");
  if (!validWooKeys(key, secret)) {
    throw new Error("WOOCOMMERCE_CONSUMER_KEY / WOOCOMMERCE_CONSUMER_SECRET must be a WooCommerce REST key pair (ck_… / cs_…).");
  }
  return { siteUrl, consumerKey: key.trim(), consumerSecret: secret.trim() };
}

export type WooOrder = {
  id?: number;
  number?: string;
  status?: string;
  date_created_gmt?: string;
  payment_method?: string;
  payment_method_title?: string;
  total?: string;
  currency?: string;
  billing?: { first_name?: string; last_name?: string; phone?: string; email?: string };
  shipping?: { first_name?: string; last_name?: string; phone?: string };
  line_items?: { name?: string; quantity?: number }[];
};

export function mapWooOrder(o: WooOrder): StoreOrderInput | null {
  if (typeof o.id !== "number" || !o.date_created_gmt) return null;
  const name = [o.shipping?.first_name || o.billing?.first_name, o.shipping?.last_name || o.billing?.last_name]
    .map((p) => (p ?? "").trim())
    .filter(Boolean)
    .join(" ");
  return {
    externalId: String(o.id),
    orderNumber: `#${o.number || o.id}`,
    customerName: name || null,
    phoneRaw: o.shipping?.phone || o.billing?.phone || null,
    email: o.billing?.email || null,
    total: o.total ?? null,
    currency: o.currency ?? null,
    // Woo's built-in COD gateway id is "cod"; the title is what the shop renamed it to.
    paymentMethods: [o.payment_method, o.payment_method_title].filter((m): m is string => Boolean(m)),
    items: (o.line_items ?? []).flatMap((i) => (i.name ? [{ name: i.name, quantity: i.quantity ?? 1 }] : [])),
    // Woo gives GMT without a zone marker.
    placedAt: /[zZ]|[+-]\d\d:?\d\d$/.test(o.date_created_gmt) ? o.date_created_gmt : `${o.date_created_gmt}Z`,
    cancelled: o.status === "cancelled" || o.status === "failed" || o.status === "refunded",
  };
}

export function wooOrdersUrl(siteUrl: string, since: Date, page: number): string {
  const params = new URLSearchParams({
    after: since.toISOString(),
    per_page: "50",
    orderby: "date",
    order: "asc",
    page: String(page),
  });
  return `${siteUrl}/wp-json/wc/v3/orders?${params}`;
}

function describe(status: number): string {
  if (status === 401 || status === 403) return "WooCommerce refused the API key. Check it has Read permission.";
  if (status === 404) return "No WooCommerce REST API at that address. Check the store address and that permalinks are on.";
  if (status === 429) return "The store is rate limiting us.";
  if (status >= 500) return "The store is not responding.";
  return `The store returned HTTP ${status}.`;
}

// The store address is the client's, so every request goes through the same guard as website
// imports: public addresses only, checked against the resolved IP (no DNS tricks), no redirects
// (so the key is never sent anywhere but the store).
export const guardedFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  assertFetchableUrl(url);
  return (await undiciFetch(url, { ...(init as object), dispatcher: guardedAgent } as never)) as unknown as Response;
}) as unknown as typeof fetch;

export async function fetchRecentWooOrders(
  c: WooCredentials,
  since: Date,
  fetchImpl: typeof fetch = guardedFetch,
  maxPages = 4,
): Promise<{ ok: true; orders: StoreOrderInput[] } | { ok: false; error: string }> {
  const orders: StoreOrderInput[] = [];
  const auth = `Basic ${Buffer.from(`${c.consumerKey}:${c.consumerSecret}`).toString("base64")}`;
  for (let page = 1; page <= maxPages; page++) {
    let response: Response;
    try {
      response = await fetchImpl(wooOrdersUrl(c.siteUrl, since, page), {
        headers: { Authorization: auth, Accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      return { ok: false, error: `The store could not be reached: ${(error as Error).message}` };
    }
    if (!response.ok) return { ok: false, error: describe(response.status) };
    const body = (await response.json().catch(() => null)) as WooOrder[] | null;
    if (!Array.isArray(body)) return { ok: false, error: "The store returned something that isn't a list of orders." };
    for (const raw of body) {
      const order = mapWooOrder(raw);
      if (order) orders.push(order);
    }
    if (body.length < 50) break;
  }
  return { ok: true, orders };
}
