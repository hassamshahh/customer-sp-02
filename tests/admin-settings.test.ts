import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";
import { createAdminApp, type AdminConfig } from "../src/admin/app.ts";
import { hashPassword } from "../src/admin/auth.ts";
import { getCartSettings, getCodSettings, getEnabledModules, getMode, setSetting } from "../src/db/settings.ts";
import { reset, testPool } from "./helpers.ts";

const db: pg.Pool = testPool();
afterAll(async () => {
  await db.end();
});
beforeEach(async () => {
  await reset(db);
});

const config: AdminConfig = {
  adminPasswordHash: hashPassword("pw-123456"),
  sessionSecret: "secret",
  businessName: "Shop",
  secureCookie: false,
};

async function loggedIn() {
  const app = createAdminApp({ db, config });
  const res = await app.request("/login", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ password: "pw-123456" }),
  });
  const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const settings = await (await app.request("/settings", { headers: { cookie } })).text();
  const csrf = /name="_csrf" value="([^"]+)"/.exec(settings)?.[1] ?? "";
  return { app, cookie, csrf };
}

describe("settings page", () => {
  it("saves mode and switched-on modules", async () => {
    const { app, cookie, csrf } = await loggedIn();
    const body = new URLSearchParams();
    body.set("_csrf", csrf);
    body.set("mode", "autopilot");
    body.append("modules", "orders");
    body.append("modules", "welcome_menu");
    const res = await app.request("/settings", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body,
      redirect: "manual",
    });
    expect(res.status).toBe(302);
    expect(await getMode(db)).toBe("autopilot");
    expect((await getEnabledModules(db)).sort()).toEqual(["orders", "welcome_menu"]);
  });

  it("activity page loads", async () => {
    const { app, cookie } = await loggedIn();
    const res = await app.request("/activity", { headers: { cookie } });
    expect(res.status).toBe(200);
  });
  async function post(path: string, fields: Record<string, string | string[]>) {
    const { app, cookie, csrf } = await loggedIn();
    const body = new URLSearchParams({ _csrf: csrf });
    for (const [k, v] of Object.entries(fields)) for (const one of [v].flat()) body.append(k, one);
    return app.request(path, {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body,
      redirect: "manual",
    });
  }

  it("switching COD on stamps when, so past orders are never messaged; switching off clears it", async () => {
    await post("/settings", { mode: "shadow", modules: ["cod", "carts"] });
    expect((await getCodSettings(db)).activeFrom).not.toBeNull();
    expect((await getCartSettings(db)).activeFrom).not.toBeNull();
    const stamped = (await getCodSettings(db)).activeFrom;
    await post("/settings", { mode: "shadow", modules: ["cod"] });
    expect((await getCodSettings(db)).activeFrom).toBe(stamped); // unchanged while it stays on
    expect((await getCartSettings(db)).activeFrom).toBeNull();
  });

  it("orders page loads, saves COD timing, and refuses bad values", async () => {
    const { app, cookie } = await loggedIn();
    const page = await app.request("/orders", { headers: { cookie } });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Cash-on-delivery confirmation");

    await post("/orders/cod", { reminderHours: "3", giveUpHours: "12", gateways: "cod, Cash on delivery" });
    expect(await getCodSettings(db)).toMatchObject({ reminderHours: 3, giveUpHours: 12, gateways: ["cod", "Cash on delivery"] });

    const bad = await post("/orders/cod", { reminderHours: "12", giveUpHours: "6", gateways: "cod" });
    expect(bad.headers.get("location")).toContain("msg=");
    expect((await getCodSettings(db)).reminderHours).toBe(3);
  });

  it("saves cart settings and refuses a system template", async () => {
    await post("/orders/carts", { delayHours: "2", templateName: "cart_reminder", templateLanguage: "en", variables: ["{name}", "{link}"].join("\r\n") });
    expect(await getCartSettings(db)).toMatchObject({ delayHours: 2, templateName: "cart_reminder", variables: ["{name}", "{link}"] });
    await post("/orders/carts", { delayHours: "2", templateName: "maton_cod_confirm", templateLanguage: "en", variables: "" });
    expect((await getCartSettings(db)).templateName).toBe("cart_reminder");
  });

  it("shows a COD order and the sync's last problem", async () => {
    await setSetting(db, "modules", ["cod"]);
    await db.query(
      "insert into store_orders (source, external_id, order_number, customer_name, is_cod, placed_at, cod_status) values ('shopify','1','#1041','<b>Ayesha</b>',true,now(),'cancel_requested')",
    );
    await db.query("insert into job_runs (name, last_finished_at, last_error) values ('sync-orders', now(), 'Shopify refused our access token.')");
    const { app, cookie } = await loggedIn();
    const html = await (await app.request("/orders", { headers: { cookie } })).text();
    expect(html).toContain("#1041");
    expect(html).toContain("&lt;b&gt;Ayesha"); // escaped
    expect(html).toContain("handle in your store");
    expect(html).toContain("Shopify refused our access token.");
  });
});
