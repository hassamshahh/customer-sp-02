import type pg from "pg";
import type { OrderLookup } from "../core/types.ts";
import { env } from "../config/env.ts";
import { getEnabledModules } from "../db/settings.ts";
import { ShopifyOrderLookup } from "./shopify/client.ts";
import { shopifyCredentials } from "./shopify/auth.ts";

// Build the pipeline's order lookup, or null when it should not run. Null makes every question
// about a specific order a human's job rather than a guess (invariant 3). The lookup exists only
// when the `orders` module is switched on AND this client's Shopify credentials are set. (Woo is
// used for COD sync, not customer order lookup — matching the original build.)
export async function loadOrderLookup(db: pg.Pool): Promise<OrderLookup | null> {
  const modules = await getEnabledModules(db);
  if (!modules.includes("orders")) return null;
  const credentials = shopifyCredentials(env());
  return credentials ? new ShopifyOrderLookup(credentials) : null;
}
