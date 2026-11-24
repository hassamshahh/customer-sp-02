import type pg from "pg";
import type { OrderLookup } from "../core/types.ts";
import { env } from "../config/env.ts";
import { getEnabledModules } from "../db/settings.ts";
import { ShopifyOrderLookup, normaliseShopDomain } from "./shopify/client.ts";

// Build the pipeline's order lookup, or null when it should not run. Null makes every question
// about a specific order a human's job rather than a guess (invariant 3). The lookup exists only
// when the `orders` module is switched on AND this client's Shopify credentials are set. (Woo is
// used for COD sync, not customer order lookup — matching the original build.)
export async function loadOrderLookup(db: pg.Pool): Promise<OrderLookup | null> {
  const modules = await getEnabledModules(db);
  if (!modules.includes("orders")) return null;
  const domain = normaliseShopDomain(env().SHOPIFY_SHOP_DOMAIN ?? "");
  const token = env().SHOPIFY_ACCESS_TOKEN;
  if (!domain || !token) return null;
  return new ShopifyOrderLookup({ shopDomain: domain, accessToken: token });
}
