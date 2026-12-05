import type pg from "pg";
import { Hono, type Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { csrfOk, issueSession, readSession, verifyPassword, type Session } from "./auth.ts";
import { listArticles, getArticle, setStatus, updateArticle, type Article } from "../db/articles.ts";
import { importFromText, importFromUrl } from "../knowledge/import.ts";
import {
  codSettingsProblem,
  getBusinessHours,
  getCartSettings,
  getCodSettings,
  getEnabledModules,
  getMode,
  setSetting,
  stampModuleActivation,
} from "../db/settings.ts";
import { recentCarts, recentCodOrders } from "../db/orders.ts";
import { jobRuns } from "../db/job-runs.ts";
import { isSystemTemplate } from "../config/notifications.ts";
import { businessHoursProblem, type BusinessHours } from "../core/business-hours.ts";
import { MODULES, type ModuleName } from "../config/client.ts";
import { consentCounts, importOptIn } from "../db/contacts.ts";
import { recentActivity } from "../db/repo.ts";
import { sendBroadcast } from "../outreach/broadcast.ts";
import { settingsView, broadcastsView, activityView, ordersView } from "./views.ts";
import type { KnowledgeStructurer } from "../core/types.ts";
import { page, esc, articlesView, loginView } from "./views.ts";
import { loginBlocked, recordLoginFailure } from "../db/login-failures.ts";
import { LOGIN_LIMITS } from "../config/limits.ts";

const COOKIE = "sp_session";

// The caller's address. Vercel sets x-real-ip and x-forwarded-for itself (a client cannot choose
// them there); elsewhere every request shares one bucket, which still caps guessing overall.
function clientIp(c: Context): string {
  const real = c.req.header("x-real-ip")?.trim();
  const forwarded = c.req.header("x-forwarded-for")?.split(",")[0]?.trim();
  return real || forwarded || "unknown";
}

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
    return c.html(page(config.businessName, loginView(null), false));
  });

  app.post("/login", async (c) => {
    // Checked before the password, even a right one: otherwise the limit only slows the wrong guesses.
    const ip = clientIp(c);
    if (await loginBlocked(db, ip)) {
      return c.html(
        page(config.businessName, loginView(`Too many wrong passwords. Try again in ${LOGIN_LIMITS.windowMinutes} minutes.`), false),
        429,
      );
    }
    const form = await c.req.parseBody();
    const password = typeof form.password === "string" ? form.password : "";
    if (!verifyPassword(password, config.adminPasswordHash)) {
      await recordLoginFailure(db, ip);
      return c.html(page(config.businessName, loginView("Wrong password."), false), 401);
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
  ): Promise<{ session: Session; form: Record<string, string | File | (string | File)[]> } | Response> => {
    const session = sessionOf(c);
    if (!session) return c.redirect("/login");
    // { all: true } so a repeated checkbox field (modules) comes back as an array.
    const form = await c.req.parseBody({ all: true });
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

  app.get("/settings", async (c) => {
    const session = guard(c);
    if (session instanceof Response) return session;
    const [mode, modules, hours] = await Promise.all([getMode(db), getEnabledModules(db), getBusinessHours(db)]);
    return c.html(page(config.businessName, settingsView({ mode, modules, hours }, session.csrf, c.req.query("msg") ?? null)));
  });

  app.post("/settings", async (c) => {
    const checked = await requireCsrf(c);
    if (checked instanceof Response) return checked;
    const { form } = checked;
    const str = (k: string) => (typeof form[k] === "string" ? (form[k] as string).trim() : "");
    const mode = str("mode") === "autopilot" ? "autopilot" : "shadow";
    // parseBody gives a single value or an array for a repeated checkbox field.
    const rawModules = form.modules;
    const selected = (Array.isArray(rawModules) ? rawModules : rawModules ? [rawModules] : []).filter(
      (m): m is ModuleName => typeof m === "string" && (MODULES as readonly string[]).includes(m),
    );
    const before = await getEnabledModules(db);
    await setSetting(db, "mode", mode);
    await setSetting(db, "modules", selected);
    // Switching COD or carts on only ever acts on orders and checkouts from now on.
    await stampModuleActivation(db, before, selected);

    const tz = str("tz");
    if (tz) {
      const hours: BusinessHours = {
        timezone: tz,
        days: str("days").split(",").map((d) => Number(d.trim())).filter((n) => Number.isInteger(n)),
        open: str("open"),
        close: str("close"),
      };
      if (businessHoursProblem(hours)) return c.redirect("/settings?msg=hours_invalid");
      await setSetting(db, "business_hours", hours);
    } else {
      await setSetting(db, "business_hours", null);
    }
    return c.redirect("/settings?msg=saved");
  });

  app.get("/broadcasts", async (c) => {
    const session = guard(c);
    if (session instanceof Response) return session;
    return c.html(page(config.businessName, broadcastsView(await consentCounts(db), session.csrf, c.req.query("msg") ?? null)));
  });

  app.post("/broadcasts/send", async (c) => {
    const checked = await requireCsrf(c);
    if (checked instanceof Response) return checked;
    const { form } = checked;
    const template = typeof form.template === "string" ? form.template.trim() : "";
    const language = typeof form.language === "string" ? form.language.trim() || "en" : "en";
    if (!template) return c.redirect("/broadcasts?msg=Give a template name.");
    try {
      const r = await sendBroadcast(db, { templateName: template, language });
      return c.redirect(`/broadcasts?msg=${encodeURIComponent(`Sent to ${r.sent} of ${r.audience} (${r.failed} failed).`)}`);
    } catch (error) {
      return c.redirect(`/broadcasts?msg=${encodeURIComponent((error as Error).message)}`);
    }
  });

  app.post("/broadcasts/import", async (c) => {
    const checked = await requireCsrf(c);
    if (checked instanceof Response) return checked;
    const { form } = checked;
    const text = typeof form.contacts === "string" ? form.contacts : "";
    const rows = text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const [phone, ...rest] = line.split(",");
        return { phone: (phone ?? "").trim(), name: rest.join(",").trim() || null };
      });
    const r = await importOptIn(db, rows);
    return c.redirect(`/broadcasts?msg=${encodeURIComponent(`Imported ${r.added}; skipped ${r.skippedOptedOut} who opted out.`)}`);
  });

  app.get("/orders", async (c) => {
    const session = guard(c);
    if (session instanceof Response) return session;
    const [modules, cod, carts, orders, cartRows, jobs] = await Promise.all([
      getEnabledModules(db),
      getCodSettings(db),
      getCartSettings(db),
      recentCodOrders(db),
      recentCarts(db),
      jobRuns(db),
    ]);
    return c.html(
      page(
        config.businessName,
        ordersView(
          { codOn: modules.includes("cod"), cartsOn: modules.includes("carts"), cod, carts, orders, cartRows, jobs },
          session.csrf,
          c.req.query("msg") ?? null,
        ),
      ),
    );
  });

  const intField = (form: Record<string, unknown>, k: string): number => {
    const v = typeof form[k] === "string" ? (form[k] as string).trim() : "";
    return /^\d{1,3}$/.test(v) ? Number(v) : NaN;
  };

  app.post("/orders/cod", async (c) => {
    const checked = await requireCsrf(c);
    if (checked instanceof Response) return checked;
    const { form } = checked;
    const current = await getCodSettings(db);
    const next = {
      ...current,
      reminderHours: intField(form, "reminderHours"),
      giveUpHours: intField(form, "giveUpHours"),
      gateways: (typeof form.gateways === "string" ? form.gateways : "")
        .split(",")
        .map((g) => g.trim())
        .filter(Boolean),
    };
    const problem = codSettingsProblem(next) ?? (next.gateways.length ? null : "Name at least one payment method.");
    if (problem) return c.redirect(`/orders?msg=${encodeURIComponent(problem)}`);
    await setSetting(db, "cod", next);
    return c.redirect("/orders?msg=Saved.");
  });

  app.post("/orders/carts", async (c) => {
    const checked = await requireCsrf(c);
    if (checked instanceof Response) return checked;
    const { form } = checked;
    const current = await getCartSettings(db);
    const str = (k: string) => (typeof form[k] === "string" ? (form[k] as string).trim() : "");
    const delayHours = intField(form, "delayHours");
    const templateName = str("templateName") || null;
    if (!(delayHours >= 1 && delayHours <= 48)) return c.redirect(`/orders?msg=${encodeURIComponent("Remind after 1 to 48 hours.")}`);
    if (templateName && (!/^[a-z0-9_]{1,512}$/.test(templateName) || isSystemTemplate(templateName))) {
      return c.redirect(`/orders?msg=${encodeURIComponent("Give the name of one of your own approved marketing templates.")}`);
    }
    await setSetting(db, "carts", {
      ...current,
      delayHours,
      templateName,
      templateLanguage: str("templateLanguage") || "en",
      variables: str("variables")
        .split(/\r?\n/)
        .map((v) => v.trim())
        .filter(Boolean),
    });
    return c.redirect("/orders?msg=Saved.");
  });

  app.get("/activity", async (c) => {
    const session = guard(c);
    if (session instanceof Response) return session;
    return c.html(page(config.businessName, activityView(await recentActivity(db, 50))));
  });

  return app;
}

export type { Article };
export { esc };
