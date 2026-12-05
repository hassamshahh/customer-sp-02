import { describe, expect, it } from "vitest";
import type { Env } from "../config/env.ts";
import { expectedSignature } from "../channels/whatsapp/signature.ts";
import { checkLiveSite, checkSlackApp, checkSlackWebhook, checkTriggerEnv, checkWhatsAppAccount, jobEnvNames } from "./preflight.ts";
import { slackSignature } from "../integrations/slack/verify.ts";

type Route = (url: URL, init: RequestInit) => { status?: number; body: unknown } | undefined;

// A stand-in for the network: the first route that answers wins; anything else is a 404.
function fakeFetch(...routes: Route[]): typeof fetch {
  return (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    for (const route of routes) {
      const r = route(url, init);
      if (r) return new Response(typeof r.body === "string" ? r.body : JSON.stringify(r.body), { status: r.status ?? 200 });
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
}

const NOW = new Date("2026-12-05T12:00:00Z");
const ids = { WHATSAPP_ACCESS_TOKEN: "tok", WHATSAPP_WABA_ID: "1413", WHATSAPP_PHONE_NUMBER_ID: "1400" };
const token = (data: object): Route => (u) => (u.pathname.endsWith("/debug_token") ? { body: { data: { is_valid: true, app_id: "4179", expires_at: 0, ...data } } } : undefined);
const phones = (list: object[]): Route => (u) => (u.pathname.endsWith("/1413/phone_numbers") ? { body: { data: list } } : undefined);
const levels = (checks: { level: string }[]) => checks.map((c) => c.level);
const text = (checks: { message: string }[]) => checks.map((c) => c.message).join(" | ");

describe("checkWhatsAppAccount", () => {
  it("confirms a permanent token and a number on the account", async () => {
    const r = await checkWhatsAppAccount(ids, fakeFetch(token({}), phones([{ id: "1400", verified_name: "Test Number", display_phone_number: "+1 555" }])), NOW);
    expect(levels(r)).toEqual(["ok"]);
    expect(text(r)).toContain("Test Number");
    expect(text(r)).toContain("permanent");
  });

  it("flags an app ID in WHATSAPP_WABA_ID", async () => {
    const r = await checkWhatsAppAccount({ ...ids, WHATSAPP_WABA_ID: "4179" }, fakeFetch(token({})), NOW);
    expect(text(r)).toContain("Meta app ID");
  });

  it("says when the ID is the business portfolio, from what Meta returns for it", async () => {
    const r = await checkWhatsAppAccount(
      ids,
      fakeFetch(
        token({}),
        (u) => (u.pathname.endsWith("/phone_numbers") ? { status: 400, body: { error: { message: "(#100) Tried accessing nonexisting field (phone_numbers)", code: 100 } } } : undefined),
        (u) => (u.pathname.endsWith("/1413") ? { body: { id: "1413", name: "Matonplus", link: "https://business.facebook.com/business/1413" } } : undefined),
      ),
      NOW,
    );
    expect(levels(r)).toEqual(["error"]);
    expect(text(r)).toContain("Business portfolio ID");
  });

  it("explains Meta's refusal when the token's system user lacks the account", async () => {
    const r = await checkWhatsAppAccount(
      ids,
      fakeFetch(token({}), (u) =>
        u.pathname.endsWith("/phone_numbers") ? { status: 400, body: { error: { message: "Invalid parameter", code: 100, error_subcode: 2388339 } } } : undefined,
      ),
      NOW,
    );
    expect(text(r)).toContain("generate a new token");
  });

  it("refuses a phone number that is on a different account than the templates", async () => {
    const r = await checkWhatsAppAccount(ids, fakeFetch(token({}), phones([{ id: "9999", verified_name: "Other", display_phone_number: "+92 300" }])), NOW);
    expect(levels(r)).toEqual(["error"]);
    expect(text(r)).toContain("Other (+92 300)");
  });

  it("warns about a temporary token, and fails one that expires within a week", async () => {
    const later = Math.floor(NOW.getTime() / 1000) + 60 * 86_400;
    const soon = Math.floor(NOW.getTime() / 1000) + 3_600;
    const on = phones([{ id: "1400" }]);
    expect(levels(await checkWhatsAppAccount(ids, fakeFetch(token({ expires_at: later }), on), NOW))).toEqual(["warning", "ok"]);
    expect(levels(await checkWhatsAppAccount(ids, fakeFetch(token({ expires_at: soon }), on), NOW))).toEqual(["error", "ok"]);
  });

  it("stops at a token Meta does not accept", async () => {
    const r = await checkWhatsAppAccount(ids, fakeFetch((u) => (u.pathname.endsWith("/debug_token") ? { status: 401, body: { error: { message: "Session has expired", code: 190 } } } : undefined)), NOW);
    expect(levels(r)).toEqual(["error"]);
    expect(text(r)).toContain("Session has expired");
  });
});

describe("checkTriggerEnv", () => {
  const e: Env = {
    TRIGGER_PROJECT_REF: "proj_x",
    TRIGGER_SECRET_KEY: "tr_prod_x",
    DATABASE_URL: "postgres://db",
    ANTHROPIC_API_KEY: "sk-ant-x",
    WHATSAPP_ACCESS_TOKEN: "tok",
    WHATSAPP_PHONE_NUMBER_ID: "1400",
    WHATSAPP_APP_SECRET: "web-only",
    ADMIN_PASSWORD_HASH: "web-only",
  };
  const vars = (list: { name: string; value: string; isSecret?: boolean }[], status = 200): Route => (u) =>
    u.pathname === "/api/v1/projects/proj_x/envvars/prod" ? { status, body: list } : undefined;

  it("lists only what the jobs read", () => {
    expect(jobEnvNames(e)).toEqual(["ANTHROPIC_API_KEY", "DATABASE_URL", "WHATSAPP_ACCESS_TOKEN", "WHATSAPP_PHONE_NUMBER_ID"]);
  });

  it("finds a value missing from the job runner (today's missing Anthropic key)", async () => {
    const r = await checkTriggerEnv(e, fakeFetch(vars([{ name: "DATABASE_URL", value: "postgres://db" }, { name: "WHATSAPP_ACCESS_TOKEN", value: "[REDACTED]" }, { name: "WHATSAPP_PHONE_NUMBER_ID", value: "1400" }])));
    expect(levels(r)).toEqual(["error"]);
    expect(text(r)).toContain("missing ANTHROPIC_API_KEY");
  });

  it("finds a visible value that differs, and does not compare redacted secrets", async () => {
    const r = await checkTriggerEnv(
      e,
      fakeFetch(vars([
        { name: "DATABASE_URL", value: "postgres://db" },
        { name: "ANTHROPIC_API_KEY", value: "<redacted>" },
        { name: "WHATSAPP_ACCESS_TOKEN", value: "shown-but-secret", isSecret: true },
        { name: "WHATSAPP_PHONE_NUMBER_ID", value: "1111" },
      ])),
    );
    expect(text(r)).toContain("different value than .env for WHATSAPP_PHONE_NUMBER_ID");
    expect(text(r)).not.toContain("ANTHROPIC_API_KEY");
    expect(text(r)).not.toContain("WHATSAPP_ACCESS_TOKEN");
  });

  it("passes when everything is there", async () => {
    const r = await checkTriggerEnv(
      e,
      fakeFetch(vars(jobEnvNames(e).map((name) => ({ name, value: name === "WHATSAPP_PHONE_NUMBER_ID" ? "1400" : name === "DATABASE_URL" ? "postgres://db" : "[REDACTED]" })))),
    );
    expect(levels(r)).toEqual(["ok"]);
  });

  it("says when the key cannot read the project", async () => {
    expect(text(await checkTriggerEnv(e, fakeFetch(vars([], 401))))).toContain("TRIGGER_SECRET_KEY");
  });
});

describe("checkLiveSite", () => {
  const e = { SITE_URL: "https://shop.example", WHATSAPP_VERIFY_TOKEN: "verify", WHATSAPP_APP_SECRET: "secret" };
  // A deployment holding the given secrets.
  const site = (verify: string, secret: string, health = 200): Route => (u, init) => {
    if (u.pathname === "/health") return { status: health, body: { ok: health === 200 } };
    if (u.pathname === "/webhooks/whatsapp" && (init.method ?? "GET") === "GET") {
      return u.searchParams.get("hub.verify_token") === verify ? { body: u.searchParams.get("hub.challenge") ?? "" } : { status: 403, body: "forbidden" };
    }
    if (u.pathname === "/webhooks/whatsapp") {
      const sig = (init.headers as Record<string, string>)["x-hub-signature-256"];
      return sig === expectedSignature(String(init.body), secret) ? { body: { ok: true } } : { status: 403, body: "bad signature" };
    }
    return undefined;
  };

  it("confirms a deployment holding the same secrets", async () => {
    expect(levels(await checkLiveSite(e, fakeFetch(site("verify", "secret"))))).toEqual(["ok", "ok", "ok"]);
  });

  it("catches a different verify token or app secret in Vercel", async () => {
    const r = await checkLiveSite(e, fakeFetch(site("other", "other")));
    expect(levels(r)).toEqual(["ok", "error", "error"]);
    expect(text(r)).toContain("WHATSAPP_VERIFY_TOKEN");
    expect(text(r)).toContain("WHATSAPP_APP_SECRET");
  });

  it("warns, without failing, when the site reports a problem right now", async () => {
    expect(levels(await checkLiveSite(e, fakeFetch(site("verify", "secret", 503))))).toEqual(["warning", "ok", "ok"]);
  });

  it("fails when nothing answers", async () => {
    const down = (async () => {
      throw new Error("getaddrinfo ENOTFOUND");
    }) as unknown as typeof fetch;
    expect(text(await checkLiveSite(e, down))).toContain("does not answer");
  });
});

describe("checkSlackWebhook", () => {
  const e = { SLACK_WEBHOOK_URL: "https://hooks.slack.com/services/T0/B0/x" };
  const slack = (status: number, body: string): typeof fetch => (async () => new Response(body, { status })) as unknown as typeof fetch;

  it("confirms a live webhook without posting a message", async () => {
    expect(levels(await checkSlackWebhook(e, slack(400, "no_text")))).toEqual(["ok"]);
  });

  it("fails a removed webhook or archived channel", async () => {
    expect(text(await checkSlackWebhook(e, slack(404, "no_service")))).toContain("not working");
    expect(text(await checkSlackWebhook(e, slack(410, "channel_is_archived")))).toContain("channel_is_archived");
  });

  it("checks nothing when Slack is not used", async () => {
    expect(await checkSlackWebhook({}, slack(500, ""))).toEqual([]);
  });
});

describe("Slack app checks", () => {
  it("confirms the bot token with auth.test", async () => {
    const ok = (async () => new Response(JSON.stringify({ ok: true, team: "Zari" }), { status: 200 })) as unknown as typeof fetch;
    expect(text(await checkSlackApp({ SLACK_BOT_TOKEN: "xoxb-1" }, ok))).toContain("connected to Zari");
    const bad = (async () => new Response(JSON.stringify({ ok: false, error: "invalid_auth" }), { status: 200 })) as unknown as typeof fetch;
    expect(levels(await checkSlackApp({ SLACK_BOT_TOKEN: "xoxb-1" }, bad))).toEqual(["error"]);
  });

  it("checks the deployment holds the same Slack signing secret", async () => {
    const e = { SITE_URL: "https://shop.example", SLACK_SIGNING_SECRET: "sign" };
    const site = (secret: string): typeof fetch =>
      (async (input: RequestInfo | URL, init: RequestInit = {}) => {
        const u = new URL(String(input));
        if (u.pathname === "/health") return new Response("{}", { status: 200 });
        const h = init.headers as Record<string, string>;
        const good = h["x-slack-signature"] === slackSignature(String(init.body), h["x-slack-request-timestamp"]!, secret);
        return good ? new Response(JSON.stringify({ challenge: JSON.parse(String(init.body)).challenge }), { status: 200 }) : new Response("no", { status: 401 });
      }) as unknown as typeof fetch;
    expect(levels(await checkLiveSite(e, site("sign")))).toEqual(["ok", "ok"]);
    expect(text(await checkLiveSite(e, site("other")))).toContain("SLACK_SIGNING_SECRET in Vercel differs");
  });
});
