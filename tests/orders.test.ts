import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";
import { loadOrderLookup } from "../src/integrations/orders.ts";
import { setSetting } from "../src/db/settings.ts";
import { reset, testPool } from "./helpers.ts";

const db: pg.Pool = testPool();
const saved = { ...process.env };
afterAll(async () => {
  await db.end();
});
beforeEach(async () => {
  await reset(db);
});
afterEach(() => {
  process.env = { ...saved };
});

describe("loadOrderLookup", () => {
  it("is null when the orders module is off", async () => {
    process.env.SHOPIFY_SHOP_DOMAIN = "kapra.myshopify.com";
    process.env.SHOPIFY_ACCESS_TOKEN = "shpat_x";
    expect(await loadOrderLookup(db)).toBeNull();
  });

  it("is null when the module is on but Shopify is not configured", async () => {
    delete process.env.SHOPIFY_SHOP_DOMAIN;
    delete process.env.SHOPIFY_ACCESS_TOKEN;
    await setSetting(db, "modules", ["orders"]);
    expect(await loadOrderLookup(db)).toBeNull();
  });

  it("builds a lookup when the module is on and Shopify is configured", async () => {
    process.env.SHOPIFY_SHOP_DOMAIN = "kapra.myshopify.com";
    process.env.SHOPIFY_ACCESS_TOKEN = "shpat_x";
    await setSetting(db, "modules", ["orders"]);
    expect(await loadOrderLookup(db)).not.toBeNull();
  });
});
