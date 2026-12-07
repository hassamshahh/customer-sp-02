import { z } from "zod";
import { env, type Env } from "../../config/env.ts";
import { isShopDomain, normaliseShopDomain, type ShopifyCredentials, type ShopifyTokenSource } from "./client.ts";

// How this client's Shopify store is reached. Two ways, both read-only (read_orders):
//   - SHOPIFY_ACCESS_TOKEN: a permanent Admin API token (shpat_) from a legacy custom app.
//   - SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET: an app made in Shopify's Dev Dashboard and installed
//     on a store in the same organization. The client credentials grant swaps them for a token that
//     lasts 24 hours, with no refresh token, so one is fetched when needed and renewed before expiry.

const TOKEN_TIMEOUT_MS = 10_000;
// Renew this long before Shopify's expiry, so a job never starts with a token about to lapse.
const RENEW_BEFORE_MS = 10 * 60_000;

const TokenResponse = z.object({ access_token: z.string().min(1), expires_in: z.number().positive(), scope: z.string().optional() }).loose();

type Cached = { token: string; expiresAt: number; scope: string | null };
const cache = new Map<string, Cached>();

// For tests: forget every cached token.
export function clearShopifyTokenCache(): void {
  cache.clear();
}

export function shopifyEnvConfigured(e: Pick<Env, "SHOPIFY_SHOP_DOMAIN" | "SHOPIFY_ACCESS_TOKEN" | "SHOPIFY_CLIENT_ID" | "SHOPIFY_CLIENT_SECRET">): boolean {
  return Boolean(e.SHOPIFY_SHOP_DOMAIN && (e.SHOPIFY_ACCESS_TOKEN || (e.SHOPIFY_CLIENT_ID && e.SHOPIFY_CLIENT_SECRET)));
}

// Exchange the app's client ID and secret for an access token (client credentials grant).
export async function fetchClientCredentialsToken(
  input: { shopDomain: string; clientId: string; clientSecret: string },
  fetchImpl: typeof fetch = fetch,
): Promise<Cached> {
  if (!isShopDomain(input.shopDomain)) throw new Error(`Refusing to call a non-Shopify host: ${input.shopDomain}`);
  let res: Response;
  try {
    res = await fetchImpl(`https://${input.shopDomain}/admin/oauth/access_token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({ grant_type: "client_credentials", client_id: input.clientId, client_secret: input.clientSecret }).toString(),
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(`Shopify could not be reached for an access token: ${(error as Error).message}`);
  }
  const json: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const code = (json as { error?: string } | null)?.error;
    if (code === "shop_not_permitted") {
      throw new Error("Shopify refused the token: the app and the store are not in the same Shopify organization.");
    }
    if (res.status === 400 || res.status === 401 || res.status === 403) {
      throw new Error(
        `Shopify refused the app's client ID or secret (${code ?? `HTTP ${res.status}`}). Check them, and that the app is installed on this store.`,
      );
    }
    throw new Error(`Shopify's token endpoint answered HTTP ${res.status}.`);
  }
  const parsed = TokenResponse.safeParse(json);
  if (!parsed.success) throw new Error("Shopify's token endpoint returned an unexpected response.");
  return { token: parsed.data.access_token, expiresAt: Date.now() + parsed.data.expires_in * 1000, scope: parsed.data.scope ?? null };
}

// A token source that fetches on first use and renews before expiry. Getting a new token does not
// revoke the old one, so concurrent jobs fetching at once is harmless.
export function clientCredentialsSource(
  input: { shopDomain: string; clientId: string; clientSecret: string },
  fetchImpl: typeof fetch = fetch,
  now: () => number = Date.now,
): ShopifyTokenSource {
  const key = `${input.shopDomain}|${input.clientId}`;
  return async (opts) => {
    const hit = cache.get(key);
    if (!opts?.renew && hit && hit.expiresAt - RENEW_BEFORE_MS > now()) return hit.token;
    const fresh = await fetchClientCredentialsToken(input, fetchImpl);
    cache.set(key, fresh);
    return fresh.token;
  };
}

// This client's Shopify credentials from env, or null when the store is not connected.
// A permanent token wins when both are set.
export function shopifyCredentials(e: Env = env()): ShopifyCredentials | null {
  const shopDomain = normaliseShopDomain(e.SHOPIFY_SHOP_DOMAIN ?? "");
  if (!shopDomain) return null;
  if (e.SHOPIFY_ACCESS_TOKEN) return { shopDomain, accessToken: e.SHOPIFY_ACCESS_TOKEN };
  if (e.SHOPIFY_CLIENT_ID && e.SHOPIFY_CLIENT_SECRET) {
    return { shopDomain, accessToken: clientCredentialsSource({ shopDomain, clientId: e.SHOPIFY_CLIENT_ID, clientSecret: e.SHOPIFY_CLIENT_SECRET }) };
  }
  return null;
}
