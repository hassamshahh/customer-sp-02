import { beforeEach, describe, expect, it } from "vitest";
import { clearShopifyTokenCache, clientCredentialsSource, fetchClientCredentialsToken, shopifyCredentials, shopifyEnvConfigured } from "./auth.ts";
import { ShopifyOrderLookup } from "./client.ts";

const SHOP = "demo-store.myshopify.com";
const APP = { shopDomain: SHOP, clientId: "cid", clientSecret: "shpss_secret" };

function tokenEndpoint(responses: { status: number; body: unknown }[]) {
  const calls: { url: string; type: string; body: string }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, type: (init.headers as Record<string, string>)["Content-Type"] ?? "", body: String(init.body) });
    const r = responses[Math.min(calls.length - 1, responses.length - 1)]!;
    return new Response(JSON.stringify(r.body), { status: r.status });
  }) as unknown as typeof fetch;
  return { fetch: f, calls };
}

beforeEach(() => clearShopifyTokenCache());

describe("Shopify client credentials grant", () => {
  it("swaps the client ID and secret for a token, as a form post to the store's token endpoint", async () => {
    const t = tokenEndpoint([{ status: 200, body: { access_token: "tok-1", expires_in: 86399, scope: "read_orders" } }]);
    const got = await fetchClientCredentialsToken(APP, t.fetch);
    expect(got.token).toBe("tok-1");
    expect(got.scope).toBe("read_orders");
    expect(t.calls[0]).toEqual({
      url: `https://${SHOP}/admin/oauth/access_token`,
      type: "application/x-www-form-urlencoded",
      body: "grant_type=client_credentials&client_id=cid&client_secret=shpss_secret",
    });
  });

  it("reuses the token until shortly before it expires, then fetches a new one", async () => {
    const t = tokenEndpoint([
      { status: 200, body: { access_token: "tok-1", expires_in: 86399 } },
      { status: 200, body: { access_token: "tok-2", expires_in: 86399 } },
    ]);
    let now = Date.now();
    const source = clientCredentialsSource(APP, t.fetch, () => now);
    expect(await source()).toBe("tok-1");
    now += 60 * 60_000;
    expect(await source()).toBe("tok-1");
    expect(t.calls).toHaveLength(1);
    now = Date.now() + 86399_000 - 5 * 60_000; // inside the renewal window
    expect(await source()).toBe("tok-2");
    expect(t.calls).toHaveLength(2);
  });

  it("says plainly when the store is in another organization, or the secret is wrong", async () => {
    const other = tokenEndpoint([{ status: 400, body: { error: "shop_not_permitted" } }]);
    await expect(fetchClientCredentialsToken(APP, other.fetch)).rejects.toThrow(/same Shopify organization/);
    const wrong = tokenEndpoint([{ status: 401, body: { error: "invalid_client" } }]);
    await expect(fetchClientCredentialsToken(APP, wrong.fetch)).rejects.toThrow(/client ID or secret/);
  });

  it("never sends the secret to a host that is not a Shopify store", async () => {
    const t = tokenEndpoint([{ status: 200, body: {} }]);
    await expect(fetchClientCredentialsToken({ ...APP, shopDomain: "evil.example.com" }, t.fetch)).rejects.toThrow(/non-Shopify host/);
    expect(t.calls).toHaveLength(0);
  });

  it("a token Shopify stops accepting (401) is replaced once, and the call goes through", async () => {
    const seen: string[] = [];
    let issued = 0;
    const f = (async (url: string, init: RequestInit) => {
      if (url.endsWith("/admin/oauth/access_token")) return new Response(JSON.stringify({ access_token: `tok-${++issued}`, expires_in: 86399 }), { status: 200 });
      const token = (init.headers as Record<string, string>)["X-Shopify-Access-Token"]!;
      seen.push(token);
      if (token === "tok-1") return new Response("{}", { status: 401 });
      return new Response(JSON.stringify({ data: { orders: { nodes: [] } } }), { status: 200 });
    }) as unknown as typeof fetch;
    const lookup = new ShopifyOrderLookup({ shopDomain: SHOP, accessToken: clientCredentialsSource(APP, f) }, f);
    expect((await lookup.lookup({ reference: "#1001", senderHandle: null })).outcome).toBe("not_found");
    expect(seen).toEqual(["tok-1", "tok-2"]);
  });

  it("a token that cannot be fetched makes the order lookup unavailable (a person answers), not an error", async () => {
    const t = tokenEndpoint([{ status: 401, body: { error: "invalid_client" } }]);
    const lookup = new ShopifyOrderLookup({ shopDomain: SHOP, accessToken: clientCredentialsSource(APP, t.fetch) }, t.fetch);
    const r = await lookup.lookup({ reference: "#1001", senderHandle: "+923001234567" });
    expect(r.outcome).toBe("unavailable");
  });
});

describe("Shopify credentials from env", () => {
  it("uses a permanent token when set, else the client ID and secret, else nothing", () => {
    expect(shopifyCredentials({ SHOPIFY_SHOP_DOMAIN: "demo-store", SHOPIFY_ACCESS_TOKEN: "shpat_x", SHOPIFY_CLIENT_ID: "c", SHOPIFY_CLIENT_SECRET: "s" })).toEqual({
      shopDomain: SHOP,
      accessToken: "shpat_x",
    });
    const viaApp = shopifyCredentials({ SHOPIFY_SHOP_DOMAIN: SHOP, SHOPIFY_CLIENT_ID: "c", SHOPIFY_CLIENT_SECRET: "s" });
    expect(typeof viaApp?.accessToken).toBe("function");
    expect(shopifyCredentials({ SHOPIFY_SHOP_DOMAIN: SHOP, SHOPIFY_CLIENT_ID: "c" })).toBeNull();
    expect(shopifyCredentials({ SHOPIFY_ACCESS_TOKEN: "shpat_x" })).toBeNull();
    expect(shopifyEnvConfigured({ SHOPIFY_SHOP_DOMAIN: SHOP, SHOPIFY_CLIENT_ID: "c", SHOPIFY_CLIENT_SECRET: "s" })).toBe(true);
    expect(shopifyEnvConfigured({ SHOPIFY_SHOP_DOMAIN: SHOP, SHOPIFY_CLIENT_ID: "c" })).toBe(false);
  });
});
