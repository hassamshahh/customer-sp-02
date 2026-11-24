import type pg from "pg";
import { Hono, type Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { csrfOk, issueSession, readSession, verifyPassword, type Session } from "./auth.ts";
import { listArticles, getArticle, setStatus, updateArticle, type Article } from "../db/articles.ts";
import { importFromText, importFromUrl } from "../knowledge/import.ts";
import type { KnowledgeStructurer } from "../core/types.ts";
import { page, esc, articlesView, loginView } from "./views.ts";

const COOKIE = "sp_session";

export type AdminConfig = {
  adminPasswordHash: string;
  sessionSecret: string;
  businessName: string;
  secureCookie?: boolean;
};

export type AdminDeps = {
  db: pg.Pool;
  config: AdminConfig;
  // Injectable so tests need no network; the CLI and production use the real structurer.
  structurer?: KnowledgeStructurer;
};

export function createAdminApp(deps: AdminDeps): Hono {
  const app = new Hono();
  const { db, config } = deps;

  const setSession = (c: Context, cookie: string) =>
    setCookie(c, COOKIE, cookie, {
      httpOnly: true,
      sameSite: "Lax",
      secure: config.secureCookie ?? true,
      path: "/",
      maxAge: 12 * 3600,
    });

  const sessionOf = (c: Context): Session | null =>
    readSession(getCookie(c, COOKIE), config.sessionSecret);

  app.get("/login", (c) => {
    if (sessionOf(c)) return c.redirect("/");
    return c.html(page(config.businessName, loginView(null)));
  });

  app.post("/login", async (c) => {
    const form = await c.req.parseBody();
    const password = typeof form.password === "string" ? form.password : "";
    if (!verifyPassword(password, config.adminPasswordHash)) {
      return c.html(page(config.businessName, loginView("Wrong password.")), 401);
    }
    const { cookie } = issueSession(config.sessionSecret);
    setSession(c, cookie);
    return c.redirect("/");
  });

  app.post("/logout", (c) => {
    setCookie(c, COOKIE, "", { httpOnly: true, path: "/", maxAge: 0 });
    return c.redirect("/login");
  });

  // Everything below requires a session.
  const guard = (c: Context): Session | Response => {
    const session = sessionOf(c);
    if (!session) return c.redirect("/login");
    return session;
  };

  app.get("/", async (c) => {
    const session = guard(c);
    if (session instanceof Response) return session;
    const articles = await listArticles(db);
    return c.html(page(config.businessName, articlesView(articles, session.csrf, c.req.query("msg") ?? null)));
  });

  // State-changing routes: require a valid CSRF token from the signed session.
  const requireCsrf = async (
    c: Context,
  ): Promise<{ session: Session; form: Record<string, string | File> } | Response> => {
    const session = sessionOf(c);
    if (!session) return c.redirect("/login");
    const form = await c.req.parseBody();
    const token = typeof form._csrf === "string" ? form._csrf : undefined;
    if (!csrfOk(session, token)) return c.text("bad csrf", 403);
    return { session, form };
  };

  const articleAction = (action: "approve" | "unapprove" | "archive") =>
    app.post(`/policies/:id/${action}`, async (c) => {
      const checked = await requireCsrf(c);
      if (checked instanceof Response) return checked;
      const status = action === "approve" ? "approved" : action === "unapprove" ? "draft" : "archived";
      await setStatus(db, c.req.param("id"), status);
      return c.redirect(`/?msg=${action}d`);
    });
  articleAction("approve");
  articleAction("unapprove");
  articleAction("archive");

  app.post("/policies/:id/edit", async (c) => {
    const checked = await requireCsrf(c);
    if (checked instanceof Response) return checked;
    const { form } = checked;
    const title = typeof form.title === "string" ? form.title.trim() : "";
    const body = typeof form.body === "string" ? form.body.trim() : "";
    if (!title || !body) return c.redirect("/?msg=empty");
    await updateArticle(db, c.req.param("id"), { title, body });
    return c.redirect("/?msg=edited");
  });

  app.post("/policies/import", async (c) => {
    const checked = await requireCsrf(c);
    if (checked instanceof Response) return checked;
    const { form } = checked;
    const structurer = deps.structurer;
    if (!structurer) return c.redirect("/?msg=import_unavailable");
    const kind = typeof form.kind === "string" ? form.kind : "";
    const value = typeof form.value === "string" ? form.value.trim() : "";
    if (!value) return c.redirect("/?msg=empty");
    try {
      if (kind === "url") await importFromUrl(db, structurer, value);
      else await importFromText(db, structurer, { origin: "pasted text", text: value });
      return c.redirect("/?msg=imported");
    } catch (error) {
      void error;
      return c.redirect("/?msg=import_failed");
    }
  });

  return app;
}

export type { Article };
export { esc };
