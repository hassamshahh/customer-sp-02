import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";
import { createAdminApp, type AdminConfig } from "../src/admin/app.ts";
import { hashPassword } from "../src/admin/auth.ts";
import { getEnabledModules, getMode } from "../src/db/settings.ts";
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
});
