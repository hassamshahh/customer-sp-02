import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";
import { createAdminApp, type AdminConfig } from "../src/admin/app.ts";
import { hashPassword } from "../src/admin/auth.ts";
import { approvedArticles } from "../src/db/repo.ts";
import { reset, testPool } from "./helpers.ts";

const db: pg.Pool = testPool();
afterAll(async () => {
  await db.end();
});
beforeEach(async () => {
  await reset(db);
});

const config: AdminConfig = {
  adminPasswordHash: hashPassword("test-password-123"),
  sessionSecret: "test-session-secret",
  businessName: "Test Shop",
  secureCookie: false,
};
const app = () => createAdminApp({ db, config });

// Pull the session cookie out of a Set-Cookie header.
function sessionCookie(res: Response): string {
  const raw = res.headers.get("set-cookie") ?? "";
  return raw.split(";")[0] ?? "";
}

async function login(a = app()): Promise<{ a: ReturnType<typeof app>; cookie: string; csrf: string }> {
  const res = await a.request("/login", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ password: "test-password-123" }),
  });
  const cookie = sessionCookie(res);
  const home = await a.request("/", { headers: { cookie } });
  const html = await home.text();
  const csrf = /name="_csrf" value="([^"]+)"/.exec(html)?.[1] ?? "";
  return { a, cookie, csrf };
}

async function addArticle(status: "draft" | "approved" = "draft"): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    "insert into articles (title, body, status) values ('Shipping', 'We ship in 2-3 days.', $1) returning id",
    [status],
  );
  return rows[0]!.id;
}

describe("admin app", () => {
  it("redirects to /login without a session", async () => {
    const res = await app().request("/", { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/login");
  });

  it("rejects a wrong password", async () => {
    const res = await app().request("/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ password: "wrong" }),
    });
    expect(res.status).toBe(401);
  });

  it("refuses sign-in from an address after ten wrong passwords, even the right one, and not from others", async () => {
    const a = app();
    const attempt = (password: string, ip: string) =>
      a.request("/login", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", "x-real-ip": ip },
        body: new URLSearchParams({ password }),
      });
    for (let i = 0; i < 10; i++) expect((await attempt("wrong", "203.0.113.7")).status).toBe(401);
    const blocked = await attempt("test-password-123", "203.0.113.7");
    expect(blocked.status).toBe(429);
    expect(await blocked.text()).toContain("Too many wrong passwords");
    expect((await attempt("test-password-123", "198.51.100.1")).status).toBe(302);
  });

  it("refuses everyone after many failures spread over addresses", async () => {
    await db.query("insert into login_failures (ip) select '10.0.0.' || g from generate_series(1, 100) g");
    const res = await app().request("/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "x-real-ip": "198.51.100.1" },
      body: new URLSearchParams({ password: "test-password-123" }),
    });
    expect(res.status).toBe(429);
  });

  it("forgets failures once the window has passed", async () => {
    await db.query("insert into login_failures (ip, at) select '203.0.113.7', now() - interval '16 minutes' from generate_series(1, 20)");
    const res = await app().request("/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "x-real-ip": "203.0.113.7" },
      body: new URLSearchParams({ password: "test-password-123" }),
    });
    expect(res.status).toBe(302);
  });

  it("lets a signed-in admin see the policies page", async () => {
    await addArticle("approved");
    const { a, cookie } = await login();
    const res = await a.request("/", { headers: { cookie } });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Shipping");
  });

  it("approves an article (and only then is it served)", async () => {
    const id = await addArticle("draft");
    expect(await approvedArticles(db)).toHaveLength(0);

    const { a, cookie, csrf } = await login();
    const res = await a.request(`/policies/${id}/approve`, {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ _csrf: csrf }),
      redirect: "manual",
    });
    expect(res.status).toBe(302);
    expect(await approvedArticles(db)).toHaveLength(1);
  });

  it("refuses a state change without the CSRF token", async () => {
    const id = await addArticle("draft");
    const { a, cookie } = await login();
    const res = await a.request(`/policies/${id}/approve`, {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({}),
    });
    expect(res.status).toBe(403);
    expect(await approvedArticles(db)).toHaveLength(0);
  });

  it("editing an approved article returns it to draft (needs re-approval)", async () => {
    const id = await addArticle("approved");
    const { a, cookie, csrf } = await login();
    await a.request(`/policies/${id}/edit`, {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ _csrf: csrf, title: "Shipping", body: "We now ship next day." }),
      redirect: "manual",
    });
    expect(await approvedArticles(db)).toHaveLength(0);
  });
});
