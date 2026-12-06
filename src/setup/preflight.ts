// Live checks `npm run setup` runs against the client's real accounts, read-only. Each one catches a
// mistake that otherwise shows up only as a customer nobody answers:
//   - Meta: an ID in the wrong variable (the app ID or the business portfolio ID instead of the
//     WhatsApp Business Account ID), a phone number on a different account than the templates, a
//     token that expires in a day, a token whose system user was never given the account.
//   - Trigger.dev: a value set in .env but missing from the job runner (the jobs then fail while
//     the site looks fine).
//   - The deployed site: not answering, or holding a different verify token / app secret than .env.
// Every function takes fetch, so the rules are tested without the network.
import type { Env } from "../config/env.ts";
import { WHATSAPP_LIMITS } from "../config/channels.ts";
import { expectedSignature } from "../channels/whatsapp/signature.ts";
import type { Check } from "./checks.ts";
import { slackSignature } from "../integrations/slack/verify.ts";
import { SlackWebApi } from "../integrations/slack/client.ts";
import { HubSpotCrm } from "../integrations/hubspot/client.ts";
import { GoogleCalendar, serviceAccountFromEnv } from "../integrations/google-calendar/client.ts";
import type { ClientConfig } from "../config/client.ts";

type Fetch = typeof fetch;
type GraphError = { message?: string; code?: number; error_subcode?: number; error_user_msg?: string };

async function getJson(fetchImpl: Fetch, url: string, init: RequestInit = {}): Promise<{ status: number; body: Record<string, unknown>; error?: string }> {
  try {
    const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(20_000) });
    const text = await res.text();
    let body: Record<string, unknown> = {};
    try {
      body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      body = { text };
    }
    return { status: res.status, body };
  } catch (error) {
    return { status: 0, body: {}, error: (error as Error).message };
  }
}

const graph = (path: string) => `https://graph.facebook.com/${WHATSAPP_LIMITS.graphApiVersion}/${path}`;
const errorOf = (body: Record<string, unknown>) => (body.error ?? null) as GraphError | null;

// ---------------------------------------------------------------------------------------------
// Meta
// ---------------------------------------------------------------------------------------------

export async function checkWhatsAppAccount(
  e: Pick<Env, "WHATSAPP_ACCESS_TOKEN" | "WHATSAPP_WABA_ID" | "WHATSAPP_PHONE_NUMBER_ID">,
  fetchImpl: Fetch = fetch,
  now: Date = new Date(),
): Promise<Check[]> {
  const out: Check[] = [];
  const token = e.WHATSAPP_ACCESS_TOKEN ?? "";
  const waba = e.WHATSAPP_WABA_ID ?? "";
  const phone = e.WHATSAPP_PHONE_NUMBER_ID ?? "";
  const auth = { headers: { Authorization: `Bearer ${token}` } };

  // 1. The token itself.
  const dbg = await getJson(fetchImpl, graph(`debug_token?input_token=${encodeURIComponent(token)}`), auth);
  if (dbg.status === 0) return [{ level: "error", message: `Meta could not be reached: ${dbg.error}` }];
  const data = (dbg.body.data ?? {}) as { is_valid?: boolean; expires_at?: number; app_id?: string; type?: string; error?: { message?: string } };
  if (errorOf(dbg.body) || data.is_valid === false) {
    const why = errorOf(dbg.body)?.message ?? data.error?.message ?? "invalid";
    return [{ level: "error", message: `WHATSAPP_ACCESS_TOKEN is not accepted by Meta (${why}). Generate a permanent system-user token.` }];
  }
  if (data.expires_at && data.expires_at > 0) {
    const when = new Date(data.expires_at * 1000);
    out.push({
      level: when.getTime() - now.getTime() < 7 * 86_400_000 ? "error" : "warning",
      message:
        `WHATSAPP_ACCESS_TOKEN expires ${when.toISOString().slice(0, 16).replace("T", " ")} UTC. Use a permanent token: ` +
        "Business Settings → System users → Generate token, expiry Never.",
    });
  }
  if (data.app_id && data.app_id === waba) {
    out.push({ level: "error", message: "WHATSAPP_WABA_ID holds your Meta app ID, not the WhatsApp Business Account ID (WhatsApp Manager → account settings)." });
    return out;
  }

  // 2. The account: must be a WhatsApp Business Account this token can use, holding the phone number.
  const phones = await getJson(fetchImpl, graph(`${encodeURIComponent(waba)}/phone_numbers?fields=id,verified_name,display_phone_number`), auth);
  const pErr: GraphError | null = phones.status === 0 ? { message: phones.error } : errorOf(phones.body);
  if (pErr) {
    if (pErr.error_subcode === 2388339) {
      out.push({
        level: "error",
        message:
          "Meta refuses this WhatsApp Business Account for this token (\"This API is not supported for this WhatsApp Business " +
          "Account\"). The token's system user does not have the account, or the token was generated before it was assigned: " +
          "assign the account (full control) and the app to the system user, then generate a new token.",
      });
      return out;
    }
    if (/nonexisting field/i.test(pErr.message ?? "")) {
      // Not a WABA: say what it is, from what Meta returns for the ID.
      const what = await getJson(fetchImpl, graph(`${encodeURIComponent(waba)}?fields=id,name,link`), auth);
      const link = what.status === 0 ? "" : String(what.body.link ?? "");
      const kind = /business\.facebook\.com\/business\//.test(link)
        ? "your Meta Business portfolio ID"
        : /app_id=|\/games\//.test(link)
          ? "a Meta app ID"
          : "not a WhatsApp Business Account ID";
      out.push({ level: "error", message: `WHATSAPP_WABA_ID is ${kind}. Use the WhatsApp Business Account ID (WhatsApp Manager → account settings).` });
      return out;
    }
    out.push({ level: "error", message: `Meta would not list the account's phone numbers: ${pErr.message ?? "unknown error"}` });
    return out;
  }
  const numbers = ((phones.body.data ?? []) as { id?: string; verified_name?: string; display_phone_number?: string }[]).filter((n) => n.id);
  if (!numbers.some((n) => n.id === phone)) {
    const onAccount = numbers.map((n) => `${n.verified_name ?? "?"} (${n.display_phone_number ?? "?"})`).join(", ") || "none";
    out.push({
      level: "error",
      message:
        `WHATSAPP_PHONE_NUMBER_ID is not a number on this WhatsApp Business Account (it has: ${onAccount}). ` +
        "The sending number and the templates must be on the same account.",
    });
    return out;
  }
  const mine = numbers.find((n) => n.id === phone)!;
  out.push({ level: "ok", message: `WhatsApp number ${mine.verified_name ?? ""} ${mine.display_phone_number ?? ""} is on the account, token ${data.expires_at ? "temporary" : "permanent"}`.replace(/\s+/g, " ") });
  return out;
}

// ---------------------------------------------------------------------------------------------
// Trigger.dev: the jobs run there, with their own copy of the environment.
// ---------------------------------------------------------------------------------------------

// Read only by the web app (webhooks) or by these scripts, never by a job.
const NOT_NEEDED_BY_JOBS: ReadonlySet<keyof Env> = new Set<keyof Env>([
  "TRIGGER_SECRET_KEY",
  "TRIGGER_PROJECT_REF",
  "WHATSAPP_VERIFY_TOKEN",
  "WHATSAPP_APP_SECRET",
  "POSTMARK_INBOUND_WEBHOOK_TOKEN",
  "SLACK_SIGNING_SECRET",
]);

export function jobEnvNames(e: Env): (keyof Env)[] {
  return (Object.keys(e) as (keyof Env)[]).filter((k) => e[k] !== undefined && !NOT_NEEDED_BY_JOBS.has(k)).sort();
}

export async function checkTriggerEnv(e: Env, fetchImpl: Fetch = fetch): Promise<Check[]> {
  const ref = e.TRIGGER_PROJECT_REF ?? "";
  const r = await getJson(fetchImpl, `https://api.trigger.dev/api/v1/projects/${encodeURIComponent(ref)}/envvars/prod`, {
    headers: { Authorization: `Bearer ${e.TRIGGER_SECRET_KEY ?? ""}` },
  });
  if (r.status === 0) return [{ level: "error", message: `Trigger.dev could not be reached: ${r.error}` }];
  if (r.status !== 200) {
    return [{ level: "error", message: `Trigger.dev refused to list the production environment variables (HTTP ${r.status}). Check TRIGGER_SECRET_KEY (tr_prod_…) and TRIGGER_PROJECT_REF.` }];
  }
  const list = (Array.isArray(r.body) ? r.body : ((r.body as { data?: unknown[] }).data ?? [])) as { name?: string; value?: string; isSecret?: boolean }[];
  const remote = new Map(list.filter((v) => v.name).map((v) => [v.name!, v.value ?? ""]));
  const secret = new Set(list.filter((v) => v.isSecret).map((v) => v.name!));
  const needed = jobEnvNames(e);
  const missing = needed.filter((k) => !remote.has(k) || !remote.get(k)!.trim());
  // Values Trigger.dev returns in clear (not stored as secrets) can be compared too.
  const differ = needed.filter((k) => {
    const v = remote.get(k);
    return v !== undefined && v.trim() && !secret.has(k) && !isRedacted(v) && v.trim() !== String(e[k]).trim();
  });
  const out: Check[] = [];
  if (missing.length) out.push({ level: "error", message: `Trigger.dev (Production) is missing ${missing.join(", ")}: the background jobs cannot work without them.` });
  if (differ.length) out.push({ level: "error", message: `Trigger.dev (Production) has a different value than .env for ${differ.join(", ")}.` });
  if (!out.length) out.push({ level: "ok", message: `Trigger.dev has all ${needed.length} values the jobs need (secret values cannot be compared; re-paste them if you rotated one)` });
  return out;
}

// Trigger.dev returns a fixed placeholder ("<redacted>") instead of a secret's value.
function isRedacted(value: string): boolean {
  return /^[[<]?\s*redacted\s*[\]>]?$/i.test(value.trim()) || /^\*+$/.test(value.trim());
}

// ---------------------------------------------------------------------------------------------
// The deployed site (Vercel): answering, and holding the same webhook secrets as .env.
// ---------------------------------------------------------------------------------------------

export async function checkLiveSite(
  e: Pick<Env, "SITE_URL" | "WHATSAPP_VERIFY_TOKEN" | "WHATSAPP_APP_SECRET" | "SLACK_SIGNING_SECRET">,
  fetchImpl: Fetch = fetch,
): Promise<Check[]> {
  const base = (e.SITE_URL ?? "").replace(/\/+$/, "");
  const out: Check[] = [];
  const health = await getJson(fetchImpl, `${base}/health`);
  if (health.status === 0) return [{ level: "error", message: `${base} does not answer (${health.error}). Is it deployed?` }];
  if (health.status === 200) out.push({ level: "ok", message: `${base}/health is ok` });
  else if (health.status === 503) {
    out.push({ level: "warning", message: `${base}/health reports a problem right now: ${JSON.stringify(health.body)}. Look at the owner alerts and Trigger.dev runs.` });
  } else {
    out.push({ level: "error", message: `${base}/health answered HTTP ${health.status}; the deployment is not this app or is broken.` });
    return out;
  }

  if (e.WHATSAPP_VERIFY_TOKEN) {
    const challenge = `setup-${Date.now()}`;
    const v = await getJson(
      fetchImpl,
      `${base}/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(e.WHATSAPP_VERIFY_TOKEN)}&hub.challenge=${challenge}`,
    );
    // The challenge is not JSON, so getJson hands it back as { text }.
    if (v.status === 200 && v.body.text === challenge) out.push({ level: "ok", message: "the deployment has the same WHATSAPP_VERIFY_TOKEN" });
    else out.push({ level: "error", message: "the deployment refused the WhatsApp verify token: WHATSAPP_VERIFY_TOKEN in Vercel differs from .env (redeploy after changing it)." });
  }
  if (e.WHATSAPP_APP_SECRET) {
    // An empty, correctly signed event: changes nothing, but is refused (403) if Vercel holds a
    // different app secret, in which case every real customer message would be refused too.
    const body = JSON.stringify({ object: "whatsapp_business_account", entry: [] });
    const p = await getJson(fetchImpl, `${base}/webhooks/whatsapp`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-hub-signature-256": expectedSignature(body, e.WHATSAPP_APP_SECRET) },
      body,
    });
    if (p.status === 200) out.push({ level: "ok", message: "the deployment has the same WHATSAPP_APP_SECRET" });
    else out.push({ level: "error", message: `the deployment refused a correctly signed WhatsApp event (HTTP ${p.status}): WHATSAPP_APP_SECRET in Vercel differs from .env, so every customer message would be refused.` });
  }

  // Slack: a signed url_verification must come back with its challenge.
  if (e.SLACK_SIGNING_SECRET) {
    const body = JSON.stringify({ type: "url_verification", challenge: "preflight-slack" });
    const ts = String(Math.floor(Date.now() / 1000));
    const s = await getJson(fetchImpl, `${base}/webhooks/slack/events`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-slack-request-timestamp": ts, "x-slack-signature": slackSignature(body, ts, e.SLACK_SIGNING_SECRET) },
      body,
    });
    if (s.status === 200 && s.body.challenge === "preflight-slack") out.push({ level: "ok", message: "the deployment has the same SLACK_SIGNING_SECRET" });
    else out.push({ level: "error", message: `the deployment refused a correctly signed Slack request (HTTP ${s.status}): SLACK_SIGNING_SECRET in Vercel differs from .env, so Slack buttons and replies would be refused.` });
  }
  return out;
}

// The Slack app's bot token works (auth.test), without posting anything.
export async function checkSlackApp(e: Pick<Env, "SLACK_BOT_TOKEN">, fetchImpl: Fetch = fetch): Promise<Check[]> {
  if (!e.SLACK_BOT_TOKEN) return [];
  try {
    const r = await new SlackWebApi(e.SLACK_BOT_TOKEN, fetchImpl).authTest();
    return [{ level: "ok", message: `the Slack app is connected${r.team ? ` to ${r.team}` : ""}` }];
  } catch (error) {
    return [{ level: "error", message: `SLACK_BOT_TOKEN is not accepted by Slack (${(error as Error).message}). Reinstall the app to the workspace and copy the Bot User OAuth Token.` }];
  }
}

// Clinic: the service account can read every configured calendar (read-only; nothing is written).
export async function checkCalendars(
  e: Pick<Env, "GOOGLE_SERVICE_ACCOUNT_EMAIL" | "GOOGLE_SERVICE_ACCOUNT_KEY">,
  c: Pick<ClientConfig, "clinic" | "timezone">,
  fetchImpl: Fetch = fetch,
): Promise<Check[]> {
  const account = serviceAccountFromEnv(e.GOOGLE_SERVICE_ACCOUNT_EMAIL, e.GOOGLE_SERVICE_ACCOUNT_KEY);
  if (!account || !c.clinic) return [];
  const out: Check[] = [];
  for (const doctor of c.clinic.doctors) {
    const one = { ...c.clinic, doctors: [doctor] };
    try {
      await new GoogleCalendar(one, c.timezone, account, fetchImpl).ping();
      out.push({ level: "ok", message: `Google Calendar: ${doctor.name}'s calendar is readable` });
    } catch (error) {
      out.push({
        level: "error",
        message: `Google Calendar (${doctor.name}): ${(error as Error).message}. Share the calendar with ${account.email} ("Make changes to events").`,
      });
    }
  }
  return out;
}

// HubSpot (module crm_sync): the private app token works (a read-only call; nothing is written).
export async function checkHubSpot(e: Pick<Env, "HUBSPOT_ACCESS_TOKEN">, fetchImpl: Fetch = fetch): Promise<Check[]> {
  if (!e.HUBSPOT_ACCESS_TOKEN) return [];
  try {
    await new HubSpotCrm(e.HUBSPOT_ACCESS_TOKEN, "support_tags", fetchImpl).ping();
    return [{ level: "ok", message: "HubSpot accepts HUBSPOT_ACCESS_TOKEN" }];
  } catch (error) {
    return [{ level: "error", message: `HubSpot: ${(error as Error).message}. Check the private app's token and its crm.objects.contacts read/write scopes.` }];
  }
}
