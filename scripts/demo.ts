// `npm run demo` — runs this client end to end on your machine, with nothing real involved:
//   - a throwaway local Postgres (created, migrated, deleted afterwards; never DATABASE_URL);
//   - the real webhook app, Slack control panel, pipeline, dispatch, staff alerts and scheduled jobs;
//   - stand-ins for Meta, Resend and Shopify that record what WOULD be sent (any other outside
//     call is blocked), and a scripted AI instead of Anthropic (free, no key needed).
// It ignores .env, so it can never message a real customer or touch a real database. It proves the
// wiring and the safety rules, not the quality of real AI answers (that is `npm run evals`).
import { createHmac } from "node:crypto";
import { clientConfig } from "../client/config.ts";
import { runOwnerAlerts } from "../src/alerts/owner.ts";
import { sendTextEmail } from "../src/alerts/email.ts";
import type { Outcome } from "../src/core/pipeline.ts";
import type { AnswerInput, Answerer, Classification, Classifier, ModelUsage, TranscriptMessage } from "../src/core/types.ts";
import { closePool, getPool } from "../src/db/client.ts";
import { recordJobRun } from "../src/db/job-runs.ts";
import { applyMigrations } from "../src/db/migrate.ts";
import { ensureConversation, insertInboundMessage } from "../src/db/repo.ts";
import { setSetting } from "../src/db/settings.ts";
import { loadOrderLookup } from "../src/integrations/orders.ts";
import { handleInboundMessage, type HandleResult } from "../src/jobs/handle-message.ts";
import { runSweep } from "../src/jobs/sweep.ts";
import { sendWeeklyReport } from "../src/jobs/weekly-report.ts";
import { syncCarts } from "../src/orders/cart-sync.ts";
import { handleSlackEvent } from "../src/jobs/handle-slack-event.ts";
import { SlackWebApi } from "../src/integrations/slack/client.ts";
import { slackSignature } from "../src/integrations/slack/verify.ts";
import type { Inbox } from "../src/slack-inbox/inbox.ts";
import { ACTION } from "../src/slack-inbox/blocks.ts";
import { ADMIN, ADMIN_VIEW, POLICY } from "../src/slack-admin/views.ts";
import type { AdminConfig } from "../src/slack-admin/panel.ts";
import { MODULES } from "../src/config/client.ts";
import { importOptIn } from "../src/db/contacts.ts";
import { parseContacts } from "../src/outreach/contacts-file.ts";
import { HubSpotCrm } from "../src/integrations/hubspot/client.ts";
import { runCrmSync } from "../src/crm/sync.ts";
import { syncCodOrders } from "../src/orders/cod-sync.ts";
import { createServer } from "../src/webhooks/server.ts";
import type { ClinicConfig } from "../src/config/client.ts";
import { FakeCalendar } from "../src/integrations/google-calendar/fake.ts";
import { slotRules } from "../src/integrations/google-calendar/rules.ts";
import { clinicPack } from "../src/verticals/clinic/pack.ts";
import { sendAppointmentReminders } from "../src/appointments/reminders.ts";

// ---------------------------------------------------------------------------------------------
// Environment: dummy values only. Every real credential is removed first.
// ---------------------------------------------------------------------------------------------
const DEMO_PORT = "55499"; // not the test suite's port, so both can run at once
for (const key of Object.keys(process.env)) {
  if (/^(DATABASE_URL|ANTHROPIC_|SLACK_|SHOPIFY_|WOOCOMMERCE_|TRIGGER_|WHATSAPP_|POSTMARK_|RESEND_|EMAIL_|ADMIN_|SESSION_|OPERATOR_|HUBSPOT_|SITE_URL)/.test(key)) {
    delete process.env[key];
  }
}
const APP_SECRET = "app-secret-demo";
const PM_TOKEN = "pm-demo-token";
const SUPPORT_ADDRESS = "help@support.demo-shop.example";
const SLACK_SECRET = "slack-signing-demo";
Object.assign(process.env, {
  LOCAL_PG_PORT: DEMO_PORT,
  TRIGGER_SECRET_KEY: "tr_dev_demo",
  TRIGGER_PROJECT_REF: "proj_demo",
  SITE_URL: "https://demo-shop.example",
  WHATSAPP_PHONE_NUMBER_ID: "PNID123",
  WHATSAPP_ACCESS_TOKEN: "EAAdemo",
  WHATSAPP_VERIFY_TOKEN: "verify-demo",
  WHATSAPP_APP_SECRET: APP_SECRET,
  WHATSAPP_WABA_ID: "WABA123",
  POSTMARK_INBOUND_WEBHOOK_TOKEN: PM_TOKEN,
  EMAIL_INBOUND_DOMAIN: "support.demo-shop.example",
  EMAIL_INBOUND_LOCAL_PART: "help",
  EMAIL_FROM_ADDRESS: SUPPORT_ADDRESS,
  RESEND_API_KEY: "re_demo",
  SHOPIFY_SHOP_DOMAIN: "demo-shop.myshopify.com",
  // A Dev Dashboard app: the stand-in store swaps these for 24-hour tokens.
  SHOPIFY_CLIENT_ID: "demo-client-id",
  SHOPIFY_CLIENT_SECRET: "shpss_demo",
  OPERATOR_ALERT_EMAIL: "operator@demo-ops.example",
  SLACK_BOT_TOKEN: "xoxb-demo",
  SLACK_SIGNING_SECRET: SLACK_SECRET,
});

// ---------------------------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------------------------
let passed = 0;
const failed: string[] = [];
function check(label: string, ok: boolean, extra = ""): void {
  if (ok) passed += 1;
  else failed.push(label + (extra ? ` (${extra})` : ""));
  console.log(`   ${ok ? "PASS" : "FAIL"}  ${label}${extra && !ok ? ` — ${extra}` : ""}`);
}
const section = (t: string) => console.log(`\n=== ${t} ===`);
const step = (t: string) => console.log(`\n-- ${t}`);

// ---------------------------------------------------------------------------------------------
// The outside world: Meta, Resend and Shopify stand-ins. Anything else is refused.
// ---------------------------------------------------------------------------------------------
type Sent = { kind: "whatsapp_text" | "whatsapp_template" | "email"; to: string; summary: string; raw: Record<string, unknown> };
const sent: Sent[] = [];
let whatsappFails = false;
const startedAt = Date.now();
const iso = (msAgo: number) => new Date(startedAt - msAgo).toISOString();
let codOrders: unknown[] = [];
let checkouts: unknown[] = [];
const lookupOrders: Record<string, unknown> = {
  "1001": {
    id: "gid://shopify/Order/1001", name: "#1001", createdAt: iso(3 * 86_400_000), cancelledAt: null,
    displayFulfillmentStatus: "FULFILLED", displayFinancialStatus: "PAID",
    email: "ayesha.customer@gmail.com", phone: null, customer: { email: "ayesha.customer@gmail.com", phone: null },
    shippingAddress: { city: "Lahore", country: "Pakistan", phone: null },
    lineItems: { nodes: [{ title: "Lawn suit (blue)", quantity: 1 }] },
    fulfillments: [{ status: "SUCCESS", trackingInfo: [{ number: "TCS-55821", url: "https://tcs.example/track/TCS-55821", company: "TCS" }] }],
  },
};
const TEMPLATES_ON_ACCOUNT = ["maton_team_alert", "maton_cod_confirm", "cart_reminder", "spring_sale"];

// Slack stand-in: every Web API call the inbox makes, recorded.
type SlackCall = { method: string; body: Record<string, unknown>; ts?: string };
const slackCalls: SlackCall[] = [];
let slackSeq = 1_800_000_000;
// Tokens the stand-in Shopify store has issued (client credentials grant), and calls made with them.
const shopifyTokens = new Set<string>();
let shopifyCalls = 0;

// HubSpot stand-in: contacts and notes kept in memory.
type HubObject = { id: string; properties: Record<string, string> };
const hubspotContacts: HubObject[] = [];
const hubspotNotes: HubObject[] = [];
const hubspotCalls: string[] = [];

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const formBody = String((init.headers as Record<string, string> | undefined)?.["Content-Type"] ?? "").startsWith("application/x-www-form-urlencoded");
  const body: any = typeof init.body !== "string" ? null : formBody ? Object.fromEntries(new URLSearchParams(init.body)) : JSON.parse(init.body);

  if (url.startsWith("https://graph.facebook.com/")) {
    if (url.includes("/message_templates") && (!init.method || init.method === "GET")) {
      return json({ data: TEMPLATES_ON_ACCOUNT.map((name) => ({ name, language: "en", status: "APPROVED" })) });
    }
    if (url.endsWith("/messages")) {
      if (whatsappFails) return json({ error: { message: "Recipient phone number not in allowed list", code: 131030 } }, 400);
      if (body.type === "template") {
        const params = (body.template.components ?? []).flatMap((c: { parameters?: { text?: string; payload?: string }[] }) =>
          (c.parameters ?? []).map((p) => p.text ?? p.payload),
        );
        sent.push({ kind: "whatsapp_template", to: body.to, summary: `template ${body.template.name} [${params.join(" | ")}]`, raw: body });
      } else if (body.type === "interactive") {
        const titles = (body.interactive.action?.buttons ?? []).map((b: { reply: { title: string } }) => b.reply.title);
        sent.push({ kind: "whatsapp_text", to: body.to, summary: `${body.interactive.body?.text ?? ""} [buttons: ${titles.join(" | ")}]`, raw: body });
      } else {
        sent.push({ kind: "whatsapp_text", to: body.to, summary: body.text?.body ?? JSON.stringify(body), raw: body });
      }
      return json({ messages: [{ id: `wamid.out.${sent.length}` }] });
    }
    return json({ success: true });
  }
  if (url.startsWith("https://api.hubapi.com/")) {
    const path = new URL(url).pathname;
    hubspotCalls.push(`${init.method ?? "GET"} ${path}`);
    if (path === "/crm/v3/objects/contacts/search") {
      const f = body.filterGroups[0].filters[0];
      const hit = hubspotContacts.find((c) => c.properties[f.propertyName] === f.value);
      return json({ total: hit ? 1 : 0, results: hit ? [{ id: hit.id, properties: hit.properties }] : [] });
    }
    if (path === "/crm/v3/objects/contacts" && init.method === "POST") {
      const c = { id: String(900 + hubspotContacts.length), properties: { ...body.properties } };
      hubspotContacts.push(c);
      return json(c, 201);
    }
    const one = /^\/crm\/v3\/objects\/contacts\/(\w+)$/.exec(path);
    if (one) {
      const c = hubspotContacts.find((x) => x.id === one[1]);
      if (!c) return json({ message: "not found" }, 404);
      if (init.method === "PATCH") Object.assign(c.properties, body.properties);
      return json(c);
    }
    if (path === "/crm/v3/objects/notes") {
      const n = { id: String(700 + hubspotNotes.length), properties: body.properties };
      hubspotNotes.push(n);
      return json(n, 201);
    }
    return json({ results: [] });
  }
  if (url.startsWith("https://hooks.slack.com/commands/")) {
    slackCalls.push({ method: "response_url", body });
    return new Response("ok", { status: 200 });
  }
  if (url.startsWith("https://slack.com/api/")) {
    const method = url.slice("https://slack.com/api/".length);
    if (method === "chat.postMessage") {
      const ts = `${slackSeq++}.000200`;
      slackCalls.push({ method, body, ts });
      return json({ ok: true, channel: body.channel, ts });
    }
    slackCalls.push({ method, body });
    if (method === "users.info") return json({ ok: true, user: { profile: { display_name: body.user === "UALI" ? "Ali (support)" : String(body.user) } } });
    if (method === "auth.test") return json({ ok: true, team: "Demo Shop", user_id: "UBOT" });
    if (method === "chat.getPermalink") return json({ ok: true, permalink: `https://demo-shop.slack.com/archives/${body.channel}/p${String(body.message_ts).replace(".", "")}` });
    return json({ ok: true });
  }
  if (url === "https://api.resend.com/emails") {
    const to = Array.isArray(body.to) ? body.to.join(", ") : String(body.to);
    sent.push({ kind: "email", to, summary: `"${body.subject}" — ${String(body.text ?? "").replace(/\s+/g, " ").slice(0, 160)}`, raw: body });
    return json({ id: `resend-${sent.length}` });
  }
  if (url === "https://demo-shop.myshopify.com/admin/oauth/access_token") {
    // The client credentials grant: only the right app gets a token.
    if (body.grant_type !== "client_credentials" || body.client_id !== "demo-client-id" || body.client_secret !== "shpss_demo") {
      return json({ error: "invalid_client" }, 401);
    }
    const token = `shpat_issued_${shopifyTokens.size + 1}`;
    shopifyTokens.add(token);
    return json({ access_token: token, scope: "read_orders", expires_in: 86399 });
  }
  if (url.startsWith("https://demo-shop.myshopify.com/admin/api/")) {
    // The store answers only to a token it issued.
    const presented = String((init.headers as Record<string, string> | undefined)?.["X-Shopify-Access-Token"] ?? "");
    if (!shopifyTokens.has(presented)) return json({ errors: "[API] Invalid API key or access token" }, 401);
    shopifyCalls += 1;
    const query = String(body.query);
    if (query.includes("FindOrder")) {
      const ref = /(\d{4})/.exec(String(body.variables.query))?.[1] ?? "";
      return json({ data: { orders: { nodes: lookupOrders[ref] ? [lookupOrders[ref]] : [] } } });
    }
    if (query.includes("RecentOrders")) return json({ data: { orders: { pageInfo: { hasNextPage: false }, nodes: codOrders } } });
    if (query.includes("Abandoned")) return json({ data: { abandonedCheckouts: { pageInfo: { hasNextPage: false }, nodes: checkouts } } });
  }
  throw new Error(`demo: blocked a call to ${url} (the demo never contacts real services)`);
}) as typeof fetch;

function showSent(from: number): Sent[] {
  const list = sent.slice(from);
  if (!list.length) console.log("   (nothing sent)");
  for (const m of list) console.log(`   > ${m.kind} to ${m.to}: ${m.summary}`);
  return list;
}

// Who this client's staff alerts go to (client/config.ts).
const staffEmails = clientConfig.staff.map((s) => s.email).filter((e): e is string => Boolean(e));
const staffPhones = clientConfig.staff.map((s) => s.whatsapp?.replace(/\D/g, "")).filter((p): p is string => Boolean(p));
const staffAlerted = (list: Sent[]) =>
  list.some((m) => (m.kind === "email" && staffEmails.some((e) => m.to.includes(e))) || (m.kind === "whatsapp_template" && staffPhones.includes(m.to)));

// ---------------------------------------------------------------------------------------------
// Scripted AI (stands in for Claude; keyword rules, free)
// ---------------------------------------------------------------------------------------------
const usage: ModelUsage = { model: "scripted-demo", inputTokens: 500, outputTokens: 80 };
const lastCustomer = (t: TranscriptMessage[]) => [...t].reverse().find((m) => m.author === "customer")?.body ?? "";

function scriptedClassification(text: string): Classification {
  const t = text.toLowerCase();
  const language = /[؀-ۿ]/.test(text) ? "ur" : /\b(kab|hai|kya|mera|mujhe|kitne|din)\b/.test(t) ? "roman_ur" : "en";
  const base: Classification = {
    language, intent: "policy_question", flags: [], orderSpecific: false, orderReference: null,
    summaryForStaff: `Customer wrote: ${text.slice(0, 80)}`, customerWants: "An answer.",
  };
  if (/refund|money back|paise wapas/.test(t)) return { ...base, intent: "refund_or_money", flags: ["money_request"] };
  if (/worst|scam|fraud|useless|bakwas/.test(t)) return { ...base, intent: "complaint", flags: ["angry_or_threatening"] };
  const ref = /order\s*#?\s*(\d{4})/.exec(t);
  if (ref) return { ...base, intent: "order_status", orderSpecific: true, orderReference: `#${ref[1]}` };
  return base;
}
const classifier: Classifier = {
  classify: async ({ transcript }) => ({ classification: scriptedClassification(lastCustomer(transcript)), usage }),
};
const answerer: Answerer = {
  answer: async (input: AnswerInput) => {
    const last = lastCustomer(input.transcript).toLowerCase();
    const delivery = input.articles.find((a) => a.title === "Delivery");
    const returns = input.articles.find((a) => a.title === "Returns");
    if (input.order) {
      const s = input.order.shipments[0];
      const reply = `Your order ${input.order.reference} is ${input.order.fulfillmentStatus}. It went with ${s?.carrier ?? "our courier"}, tracking ${s?.trackingNumber ?? "n/a"}: ${s?.trackingUrl ?? ""}`;
      return { usage, draft: { canAnswer: true, confidence: "high", citations: [], reply } };
    }
    if (delivery && /deliver|lahore|karachi|din|kitne/.test(last)) {
      const reply = input.language === "roman_ur"
        ? "Lahore aur Karachi mein delivery 2 se 3 working din leti hai."
        : "Delivery in Lahore and Karachi takes 2 to 3 working days; other cities 3 to 5.";
      return { usage, draft: { canAnswer: true, confidence: "high", reply, citations: [{ articleId: delivery.id, quote: "Delivery in Lahore and Karachi takes 2 to 3 working days." }] } };
    }
    if (returns && /return|exchange/.test(last)) {
      const quote = "You can return an unused item within 7 days of delivery.";
      return { usage, draft: { canAnswer: true, confidence: "high", reply: quote, citations: [{ articleId: returns.id, quote }] } };
    }
    return { usage, draft: { canAnswer: false, confidence: "low", citations: [], reply: "" } };
  },
};

// ---------------------------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------------------------
// Imported here, after LOCAL_PG_PORT is set above (the module reads it when it loads).
const { startLocalPostgres } = await import("../tests/local-postgres.ts");
console.log(`Demo of "${clientConfig.businessName}": starting a throwaway local Postgres...`);
const pgServer = await startLocalPostgres();
process.env.DATABASE_URL = pgServer.url;
await applyMigrations(pgServer.url);
const db = getPool();

const queue: string[] = [];
const slackQueue: string[] = [];
// The demo client is built with every module, and Hina is its Slack admin; Bilal is staff.
const ADMIN_CHANNEL = "CDEMOADMIN";
const OWNER = "UHINA";
const STAFF = "UBILAL";
const demoAdmin: AdminConfig = { ...clientConfig, modules: MODULES.filter((m) => m !== "slack_inbox"), slackAdmins: [OWNER], slackAdminChannelId: ADMIN_CHANNEL };
const app = createServer({ enqueue: async (id) => void queue.push(id), enqueueSlack: async (id) => void slackQueue.push(id), adminConfig: demoAdmin });
// Off until section 11 switches the Slack inbox on.
let demoInbox: Inbox | null = null;
// What the handle-message task does in production, with the scripted AI.
const handle = async (id: string) => handleInboundMessage(db, id, { pipeline: { classifier, answerer, orders: await loadOrderLookup(db) }, inbox: demoInbox });
async function drainSlack(): Promise<string[]> {
  const statuses: string[] = [];
  for (let id = slackQueue.shift(); id; id = slackQueue.shift()) statuses.push((await handleSlackEvent(db, id, { inbox: demoInbox, config: demoAdmin, structurer: null })).status);
  return statuses;
}
function signedSlack(path: string, body: string, contentType: string) {
  const ts = String(Math.floor(Date.now() / 1000));
  return app.request(path, { method: "POST", headers: { "content-type": contentType, "x-slack-request-timestamp": ts, "x-slack-signature": slackSignature(body, ts, SLACK_SECRET) }, body });
}
async function drain(): Promise<HandleResult[]> {
  const results: HandleResult[] = [];
  for (let id = queue.shift(); id; id = queue.shift()) results.push(await handle(id));
  return results;
}
const outcomeOf = (r: HandleResult | undefined): Outcome | null => (r && r.status === "processed" ? r.outcome : null);
const reasonOf = (r: HandleResult | undefined) => {
  const o = outcomeOf(r);
  return o?.decision === "escalate" ? o.reason : null;
};
function describe(r: HandleResult | undefined): string {
  const o = outcomeOf(r);
  if (!o) return r ? `skipped (${r.status === "skipped" ? r.reason : ""})` : "nothing processed";
  if (o.decision === "escalate") return `HANDED TO STAFF — reason: ${o.reason}`;
  if (o.decision === "draft") return "DRAFT for staff (shadow mode)";
  return `AUTO-REPLY (${o.confidence})`;
}

// The Slack control panel (stand-in Slack): buttons, modal submissions and /support commands, signed
// like Slack signs them.
let trigger = 0;
const interact = (payload: Record<string, unknown>) =>
  signedSlack("/webhooks/slack/interactions", `payload=${encodeURIComponent(JSON.stringify({ trigger_id: `demo-trig-${++trigger}`, ...payload }))}`, "application/x-www-form-urlencoded");
const homeClick = (actionId: string, user = OWNER) => interact({ type: "block_actions", user: { id: user }, container: { type: "view" }, actions: [{ action_id: actionId, value: actionId }] });
const cardClick = (actionId: string, articleId: string, user = OWNER) =>
  interact({ type: "block_actions", user: { id: user }, container: { type: "message", channel_id: ADMIN_CHANNEL }, channel: { id: ADMIN_CHANNEL }, actions: [{ action_id: actionId, value: articleId }] });
type Field = { value?: string; selected_option?: { value: string }; selected_options?: { value: string }[] };
const submitView = (callbackId: string, fields: Record<string, Field>, privateMetadata = "", user = OWNER) =>
  interact({
    type: "view_submission",
    user: { id: user },
    view: {
      callback_id: callbackId,
      private_metadata: privateMetadata,
      blocks: Object.keys(fields).map((k) => ({ type: "input", block_id: k })),
      state: { values: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, { [k]: v }])) },
    },
  });
const slashSupport = async (text: string, user = OWNER): Promise<string> => {
  const body = new URLSearchParams({ command: "/support", text, user_id: user, channel_id: ADMIN_CHANNEL, trigger_id: `demo-trig-${++trigger}`, response_url: "https://hooks.slack.com/commands/T/1/demo" });
  const res = await signedSlack("/webhooks/slack/commands", body.toString(), "application/x-www-form-urlencoded");
  return ((await res.json()) as { text: string }).text;
};
const modeIs = async () => (await db.query<{ value: unknown }>("select value from settings where key = 'mode'")).rows[0]?.value;

// Channels.
let emailSeq = 0;
// Like Postmark, the stand-in adds Received-SPF: pass for the sender's own domain; `forged` is a
// message whose From address its domain did not send (SPF fail).
async function email(from: string, name: string, subject: string, text: string, opts: { token?: string; repeat?: boolean; forged?: boolean } = {}) {
  if (!opts.repeat) emailSeq += 1;
  const spf = `${opts.forged ? "fail" : "pass"} (sender SPF ${opts.forged ? "not authorized" : "authorized"}) identity=mailfrom; envelope-from=${from}`;
  const payload = {
    MessageID: `pm-${emailSeq}`, From: from, FromFull: { Email: from, Name: name },
    To: SUPPORT_ADDRESS, ToFull: [{ Email: SUPPORT_ADDRESS, Name: "" }], Subject: subject, TextBody: text,
    Headers: [{ Name: "Message-ID", Value: `<gmail-${emailSeq}@mail.gmail.com>` }, { Name: "Received-SPF", Value: spf }],
  };
  return app.request(`/webhooks/email/${opts.token ?? PM_TOKEN}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
}
let waSeq = 0;
async function whatsapp(from: string, name: string, message: Record<string, unknown>, opts: { forged?: boolean } = {}) {
  waSeq += 1;
  const body = JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{ id: "WABA123", changes: [{ field: "messages", value: {
      messaging_product: "whatsapp", metadata: { phone_number_id: "PNID123" }, contacts: [{ wa_id: from, profile: { name } }],
      messages: [{ id: `wamid.in.${waSeq}`, from, timestamp: String(Math.floor(Date.now() / 1000)), ...message }],
    } }] }],
  });
  const signature = opts.forged ? "sha256=00" : "sha256=" + createHmac("sha256", APP_SECRET).update(body).digest("hex");
  return app.request("/webhooks/whatsapp", { method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": signature }, body });
}
const text = (from: string, name: string, body: string) => whatsapp(from, name, { type: "text", text: { body } });

const AYESHA = "ayesha.customer@gmail.com";
const BILAL = "923001234567";
const SANA = "923217654321";
const HINA = "923001112222";

try {
  let mark = 0;
  let r: HandleResult[] = [];
  let out: Sent[] = [];

  // ===========================================================================================
  section("0. Setup in Slack (no website: the Slack app is the control panel)");
  step("The owner opens the app's Home tab");
  await signedSlack("/webhooks/slack/events", JSON.stringify({ type: "event_callback", event_id: "EvHome1", event: { type: "app_home_opened", user: OWNER, tab: "home" } }), "application/json");
  await drainSlack();
  const home = slackCalls.filter((c) => c.method === "views.publish").at(-1);
  check("App Home shows the mode and the Change buttons", JSON.stringify(home?.body).includes("Shadow") && JSON.stringify(home?.body).includes(ADMIN.editMode));

  step("A staff member (not an admin) tries to change the mode");
  await homeClick(ADMIN.editMode, STAFF);
  check("refused, told so in Home, and audited", JSON.stringify(slackCalls.at(-1)?.body).includes("Only admins") && (await db.query("select 1 from staff_actions where action = 'denied' and slack_user_id = $1", [STAFF])).rows.length === 1);

  step("Policies: two imported drafts are posted to the admin channel and approved there");
  const draft = async (title: string, body: string): Promise<string> =>
    (await db.query<{ id: string }>("insert into articles (title, body, status) values ($1,$2,'draft') returning id", [title, body])).rows[0]!.id;
  const delivery = await draft("Delivery", "We deliver all over Pakistan. Delivery in Lahore and Karachi takes 2 to 3 working days. Other cities take 3 to 5 working days. Delivery is free on orders over Rs 3000.");
  const returns = await draft("Returns", "You can return an unused item within 7 days of delivery. Refunds are handled by our team.");
  console.log(`   /support policies: ${await slashSupport("policies")}`);
  check("two review cards in the admin channel", slackCalls.filter((c) => c.method === "chat.postMessage" && c.body.channel === ADMIN_CHANNEL && JSON.stringify(c.body.blocks).includes(POLICY.approve)).length === 2);
  await cardClick(POLICY.approve, delivery, STAFF);
  await drainSlack();
  check("a non-admin cannot approve", (await db.query<{ n: number }>("select count(*)::int n from articles where status = 'approved'")).rows[0]!.n === 0);
  for (const id of [delivery, returns]) await cardClick(POLICY.approve, id);
  console.log(`   slack task: ${(await drainSlack()).join(", ")}`);
  check("both approved by the owner, cards updated", (await db.query<{ n: number }>("select count(*)::int n from articles where status = 'approved'")).rows[0]!.n === 2 && slackCalls.some((c) => c.method === "chat.update" && JSON.stringify(c.body).includes("Approved by")));

  step("Settings in Slack modals: shadow mode, every module on; a welcome menu");
  const ALL = demoAdmin.modules;
  await homeClick(ADMIN.editModules);
  check("the Modules modal opens", slackCalls.at(-1)?.method === "views.open");
  check("modules saved", (await submitView(ADMIN_VIEW.modules, { modules: { selected_options: ALL.map((value) => ({ value })) } })).status === 200);
  await submitView(ADMIN_VIEW.mode, { mode: { selected_option: { value: "shadow" } } });
  check("saved and audited with the owner", (await modeIs()) === "shadow" && (await db.query("select 1 from staff_actions where action = 'setting' and slack_user_id = $1", [OWNER])).rows.length === 2);
  await setSetting(db, "welcome_menu", {
    enabled: true, keywords: ["menu"], intro: `Welcome to ${clientConfig.businessName}! Reply with a number:`,
    options: [{ label: "Delivery times", action: "article", articleId: delivery }, { label: "Talk to a person", action: "handoff" }],
  });

  // ===========================================================================================
  section(`1. EMAIL — a customer writes from Gmail to ${SUPPORT_ADDRESS}`);
  step("Forged request (wrong webhook token)");
  check("refused (403)", (await email("x@gmail.com", "X", "hi", "hi", { token: "wrong" })).status === 403);

  step('Shadow mode: "Do you deliver to Lahore? How many days?"');
  mark = sent.length;
  check("webhook answers 200 once stored", (await email(AYESHA, "Ayesha", "Delivery to Lahore", "Do you deliver to Lahore? How many days?")).status === 200);
  r = await drain();
  console.log(`   result: ${describe(r[0])}`);
  out = showSent(mark);
  check("nothing sent to the customer; staff get the draft", outcomeOf(r[0])?.decision === "draft" && !out.some((m) => m.to === AYESHA) && staffAlerted(out));

  step("The owner switches to autopilot (Mode modal in Slack)");
  await submitView(ADMIN_VIEW.mode, { mode: { selected_option: { value: "autopilot" } } });
  check("mode is autopilot", (await modeIs()) === "autopilot");

  step("Same question, now answered automatically");
  mark = sent.length;
  await email(AYESHA, "Ayesha", "Re: Delivery to Lahore", "Do you deliver to Lahore? How many days?");
  r = await drain();
  console.log(`   result: ${describe(r[0])}`);
  out = showSent(mark);
  const reply = out.find((m) => m.to === AYESHA);
  const answered = outcomeOf(r[0]);
  check("reply emailed to the customer", Boolean(reply));
  check("reply threads under the customer's email", JSON.stringify(reply?.raw ?? {}).includes("gmail-"));
  check("reply cites the approved Delivery policy", answered?.decision === "auto_reply" && answered.citations.some((c) => c.articleId === delivery));

  step("The same email delivered twice (a Postmark retry)");
  await email(AYESHA, "Ayesha", "Re: Delivery to Lahore", "Do you deliver to Lahore? How many days?", { repeat: true });
  check("stored and answered once", (await drain()).length === 0);

  step('"Where is my order #1001?" from the email on the order');
  mark = sent.length;
  await email(AYESHA, "Ayesha", "My order", "Hi, where is my order #1001?");
  r = await drain();
  console.log(`   result: ${describe(r[0])}`);
  out = showSent(mark);
  check("verified customer gets live Shopify tracking", out.some((m) => m.to === AYESHA && m.summary.includes("TCS-55821")));
  check("the store was read with a 24-hour token got from the app's client ID and secret", shopifyTokens.size >= 1 && shopifyCalls >= 1);

  step("The same question from a different email");
  mark = sent.length;
  await email("someone.else@gmail.com", "Stranger", "Order", "where is my order #1001?");
  r = await drain();
  console.log(`   result: ${describe(r[0])}`);
  out = showSent(mark);
  check("no order details; handed to staff", reasonOf(r[0]) === "identity_unverified" && !out.some((m) => m.summary.includes("TCS-55821")));

  step("The same question in a forged email that claims to be from her address");
  mark = sent.length;
  await email(AYESHA, "Ayesha", "My order", "where is my order #1001 going?", { forged: true });
  r = await drain();
  console.log(`   result: ${describe(r[0])}`);
  out = showSent(mark);
  check("her domain did not send it: no order details; handed to staff", reasonOf(r[0]) === "identity_unverified" && !out.some((m) => m.summary.includes("TCS-55821")));

  step('"I want a refund for order #1001"');
  mark = sent.length;
  await email(AYESHA, "Ayesha", "Refund", "I want a refund for order #1001");
  r = await drain();
  console.log(`   result: ${describe(r[0])}`);
  out = showSent(mark);
  check("money always goes to a person", reasonOf(r[0]) === "money_request");
  check("staff alerted", staffAlerted(out));

  step('A question no approved policy covers: "Do you sell wholesale?"');
  mark = sent.length;
  await email(AYESHA, "Ayesha", "Wholesale", "Do you sell wholesale?");
  r = await drain();
  console.log(`   result: ${describe(r[0])}`);
  showSent(mark);
  check("no guessing; handed to staff", outcomeOf(r[0])?.decision === "escalate");

  // ===========================================================================================
  section("2. WHATSAPP — customers message the shop's number");
  step("Meta's verification handshake");
  const verify = await app.request("/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=verify-demo&hub.challenge=777");
  check("echoes the challenge", verify.status === 200 && (await verify.text()) === "777");
  check("wrong verify token refused", (await app.request("/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=1")).status === 403);

  step("Forged message (bad signature)");
  check("refused (403)", (await whatsapp(BILAL, "Bilal", { type: "text", text: { body: "hi" } }, { forged: true })).status === 403);

  step('"menu", then "1"');
  mark = sent.length;
  await text(BILAL, "Bilal", "menu");
  await drain();
  await text(BILAL, "Bilal", "1");
  await drain();
  out = showSent(mark);
  check("menu shown", out.some((m) => m.to === BILAL && m.summary.includes("Delivery times")));
  check("option 1 answers with the approved article", out.some((m) => m.to === BILAL && m.summary.includes("2 to 3 working days")));

  step('Roman Urdu: "Karachi mein delivery kitne din mein hoti hai?"');
  mark = sent.length;
  await text(BILAL, "Bilal", "Karachi mein delivery kitne din mein hoti hai?");
  r = await drain();
  console.log(`   result: ${describe(r[0])}`);
  out = showSent(mark);
  check("answered in Roman Urdu", out.some((m) => m.to === BILAL && m.summary.includes("working din")));

  step("A photo");
  mark = sent.length;
  await whatsapp(BILAL, "Bilal", { type: "image", image: { id: "media-1", mime_type: "image/jpeg" } });
  r = await drain();
  console.log(`   result: ${describe(r[0])}`);
  out = showSent(mark);
  check("handed to staff; customer told someone will look", reasonOf(r[0]) === "unreadable_message" && out.some((m) => m.to === BILAL));

  step('Angry: "This is the worst service, total scam"');
  mark = sent.length;
  await text(SANA, "Sana", "This is the worst service, total scam");
  r = await drain();
  console.log(`   result: ${describe(r[0])}`);
  showSent(mark);
  check("handed to a person", reasonOf(r[0]) === "angry_or_threatening");

  step('"STOP" from Sana, "JOIN" from Bilal and Hina');
  mark = sent.length;
  await text(SANA, "Sana", "STOP");
  await text(BILAL, "Bilal", "JOIN");
  await text(HINA, "Hina", "JOIN");
  await drain();
  showSent(mark);
  const consent = Object.fromEntries((await db.query<{ phone: string; consent: string }>("select phone, consent from contacts")).rows.map((x) => [x.phone, x.consent]));
  check("Sana opted out; Bilal and Hina opted in", consent[SANA] === "opted_out" && consent[BILAL] === "opted_in" && consent[HINA] === "opted_in", JSON.stringify(consent));

  // ===========================================================================================
  section("3. COD confirmation (Shopify orders -> WhatsApp buttons)");
  const order = (n: string, gateway: string, first: string, phone: string, title: string, amount: string) => ({
    id: `gid://shopify/Order/${n}`, name: `#${n}`, createdAt: new Date().toISOString(), cancelledAt: null, paymentGatewayNames: [gateway],
    email: null, phone: null, customer: null, shippingAddress: { firstName: first, lastName: "", phone }, billingAddress: null,
    totalPriceSet: { shopMoney: { amount, currencyCode: "PKR" } }, lineItems: { nodes: [{ title, quantity: 1 }] },
  });
  codOrders = [
    order("2001", "Cash on Delivery (COD)", "Bilal", "0300 1234567", "Kurta", "4500.00"),
    order("2002", "cod", "Sana", "+92 321 7654321", "Dupatta", "2200.00"),
    order("2003", "shopify_payments", "Paid", "03335555555", "Scarf", "999.00"),
  ];
  step("Order sync runs");
  mark = sent.length;
  const cod = await recordJobRun(db, "sync-orders", () => syncCodOrders(db));
  console.log(`   result: ${JSON.stringify(cod)}`);
  out = showSent(mark);
  check("the 2 COD orders get the confirmation; the prepaid one does not", cod.sent === 2 && out.filter((m) => m.summary.includes("maton_cod_confirm")).length === 2);
  check("running again sends nothing new", (await syncCodOrders(db)).sent === 0);

  const ids = Object.fromEntries((await db.query<{ order_number: string; id: string }>("select order_number, id from store_orders")).rows.map((x) => [x.order_number, x.id]));
  const tap = (from: string, name: string, orderNo: string, action: string, label: string) =>
    whatsapp(from, name, { type: "button", button: { text: label, payload: `cod:${ids[orderNo]}:${action}` } });
  step("Bilal taps Confirm on #2001");
  mark = sent.length;
  await tap(BILAL, "Bilal", "#2001", "confirm", "Confirm order");
  console.log(`   result: ${describe((await drain())[0])}`);
  showSent(mark);
  step("Sana taps Cancel on #2002");
  mark = sent.length;
  await tap(SANA, "Sana", "#2002", "cancel", "Cancel order");
  console.log(`   result: ${describe((await drain())[0])}`);
  showSent(mark);
  step("Bilal taps Confirm on Sana's #2002 (not his order)");
  await tap(BILAL, "Bilal", "#2002", "confirm", "Confirm order");
  console.log(`   result: ${describe((await drain())[0])}`);
  const statuses = Object.fromEntries((await db.query<{ order_number: string; cod_status: string }>("select order_number, cod_status from store_orders")).rows.map((x) => [x.order_number, x.cod_status]));
  console.log(`   order statuses: ${JSON.stringify(statuses)}`);
  check("#2001 confirmed; #2002 cancel requested (Bilal's tap ignored); #2003 not COD",
    statuses["#2001"] === "confirmed" && statuses["#2002"] === "cancel_requested" && statuses["#2003"] === "not_cod");

  // ===========================================================================================
  section("4. Abandoned-cart reminders");
  const cartFields = (templateName: string): Record<string, Field> => ({ delayHours: { value: "1" }, templateName: { value: templateName }, templateLanguage: { value: "en" }, variables: { value: "{name}\n{link}" } });
  check("cart settings saved in the Slack modal", (await (await submitView(ADMIN_VIEW.carts, cartFields("cart_reminder"))).text()) === "");
  check("a system template is refused next to the field", (await (await submitView(ADMIN_VIEW.carts, cartFields("maton_cod_confirm"))).text()).includes("approved marketing templates"));
  // As if carts were switched on 3 hours ago, so 2-hour-old checkouts count.
  const cartSettings = (await db.query<{ value: Record<string, unknown> }>("select value from settings where key = 'carts'")).rows[0]!.value;
  await setSetting(db, "carts", { ...cartSettings, activeFrom: iso(3 * 3_600_000) });
  const cart = (id: string, first: string, phone: string, completed = false) => ({
    id: `gid://shopify/AbandonedCheckout/${id}`, createdAt: iso(2 * 3_600_000), completedAt: completed ? iso(3_600_000) : null,
    abandonedCheckoutUrl: `https://demo-shop.example/checkouts/${id}`, customer: { firstName: first, lastName: "", phone },
    shippingAddress: null, billingAddress: null, totalPriceSet: { shopMoney: { amount: "3100.00", currencyCode: "PKR" } }, lineItems: { nodes: [{ title: "Shawl", quantity: 1 }] },
  });
  // Hina: opted in, no order -> reminded. Zara: never opted in -> skipped.
  // Bilal: ordered (#2001) after abandoning -> recovered. Omar: completed the checkout -> recovered.
  checkouts = [cart("c1", "Hina", `+${HINA}`), cart("c2", "Zara", "+923451111111"), cart("c3", "Bilal", `+${BILAL}`), cart("c4", "Omar", "+923009998888", true)];
  step("Cart sync runs");
  mark = sent.length;
  const carts = await recordJobRun(db, "sync-carts", () => syncCarts(db));
  console.log(`   result: ${JSON.stringify(carts)}`);
  out = showSent(mark);
  const cartStatus = Object.fromEntries(
    (await db.query<{ customer_name: string; status: string }>("select customer_name, status from abandoned_carts")).rows.map((x) => [x.customer_name, x.status]),
  );
  console.log(`   cart statuses: ${JSON.stringify(cartStatus)}`);
  check("only opted-in Hina reminded, with her cart link", carts.reminded === 1 && out.length === 1 && out[0]?.to === HINA && out[0].summary.includes("checkouts/c1"));
  check("Zara skipped; Bilal and Omar recovered", cartStatus["Zara"] === "skipped" && cartStatus["Bilal"] === "recovered" && cartStatus["Omar"] === "recovered");
  check("running again reminds nobody", (await syncCarts(db)).reminded === 0);

  // ===========================================================================================
  section("5. Broadcasts (Slack modal, with a confirm step)");
  const imported = await importOptIn(db, parseContacts(`phone,name\n923005550000,Asad\n${SANA},Sana`));
  console.log(`   npm run contacts:import: added ${imported.added}, skipped ${imported.skippedOptedOut} who opted out`);
  mark = sent.length;
  const step1 = (await (await submitView(ADMIN_VIEW.broadcast, { template: { value: "spring_sale" }, language: { value: "en" } })).json()) as { view: { private_metadata: string; submit: { text: string } } };
  console.log(`   confirm button: "${step1.view.submit.text}"`);
  check("nothing is sent before the confirm", sent.length === mark);
  await submitView(ADMIN_VIEW.broadcastConfirm, {}, step1.view.private_metadata);
  await drainSlack();
  out = showSent(mark);
  check("the result is posted to the admin channel", slackCalls.some((c) => c.method === "chat.postMessage" && c.body.channel === ADMIN_CHANNEL && String(c.body.text).includes("spring_sale")));
  check("sent to the opted-in only, never to Sana who said STOP", out.length === 3 && !out.some((m) => m.to === SANA));

  // ===========================================================================================
  section("6. Self-healing sweep");
  const conv = await ensureConversation(db, { channel: "whatsapp", customerName: "Lost", customerHandle: "923004444444" });
  const lost = async (body: string, minutesAgo: number, id: string) => {
    const { messageId } = await insertInboundMessage(db, { conversationId: conv, channel: "whatsapp", body, providerMessageId: id });
    await db.query(`update messages set created_at = now() - interval '${minutesAgo} minutes' where id = $1`, [messageId]);
  };
  await lost("Do you deliver to Lahore?", 5, "wamid.lost1");
  await lost("Hello??", 45, "wamid.lost2");
  mark = sent.length;
  const sweep = await recordJobRun(db, "sweep", () => runSweep(db, { handle }));
  console.log(`   result: ${JSON.stringify(sweep)}`);
  out = showSent(mark);
  check("5-minute-old message answered; 45-minute-old one handed to staff", sweep.retried === 1 && sweep.handedOff === 1);
  check("staff told it was missed, not that something broke", out.some((m) => m.summary.includes("not answered in time")) && !out.some((m) => m.summary.includes("Something went wrong")));

  // ===========================================================================================
  section("7. Owner alerts (replies that could not be delivered)");
  whatsappFails = true;
  for (let i = 0; i < 3; i++) {
    await text(`92300777000${i}`, "Test", "Do you deliver to Lahore?");
    await drain();
  }
  whatsappFails = false;
  const failedSends = (await db.query<{ n: number }>("select count(*)::int n from messages where delivery_status = 'failed'")).rows[0]!.n;
  check("3 failed sends recorded and flagged for a person", failedSends >= 3, `failed=${failedSends}`);
  mark = sent.length;
  const alerts = await recordJobRun(db, "owner-alerts", () => runOwnerAlerts(db, (m) => sendTextEmail(m)));
  console.log(`   result: ${JSON.stringify(alerts)}`);
  out = showSent(mark);
  check("operator emailed", out.some((m) => m.to.includes("operator@demo-ops.example")));
  check("not emailed again the same day", (await runOwnerAlerts(db, (m) => sendTextEmail(m))).sent === 0);

  // ===========================================================================================
  section("8. /health");
  const health = await app.request("/health");
  const healthBody = (await health.json()) as { ok?: boolean; database?: string; background?: string; processing?: string };
  console.log(`   ${health.status} ${JSON.stringify(healthBody)}`);
  check("database and background jobs ok", healthBody.database === "ok" && healthBody.background === "ok");
  // Step 6 handed off a message nobody processed in time: jobs run, but messages were not being
  // handled, so the uptime monitor is told (503) even though every scheduled job is fine.
  check("the missed message from step 6 shows as processing: failing (503)", health.status === 503 && healthBody.processing === "failing");

  // ===========================================================================================
  section("9. Weekly report");
  mark = sent.length;
  const report = await recordJobRun(db, "weekly-report", () => sendWeeklyReport(db));
  console.log(`   result: ${JSON.stringify(report)}`);
  showSent(mark);
  check("emailed to staff", report.sent === true || staffEmails.length === 0);

  // ===========================================================================================
  section("10. /support commands (instead of the old Orders and Activity pages)");
  const status = await slashSupport("status");
  console.log(status.split("\n").map((l) => `   ${l}`).join("\n"));
  check("/support status has today's numbers", status.includes("Answered automatically") && status.includes("Open handoffs"));
  check("/support activity lists decisions", (await slashSupport("activity", STAFF)).includes("Latest"));
  const orderAnswer = await slashSupport("order 2001", STAFF);
  check("/support order 2001 shows the synced order", orderAnswer.includes("#2001") && orderAnswer.includes("confirmed"));
  check("/support import is admins only", (await slashSupport("import https://demo-shop.example", STAFF)).includes("Only admins"));
  for (const path of ["/", "/login", "/settings", "/orders", "/broadcasts", "/activity"]) {
    check(`no web page at ${path}`, (await app.request(path)).status === 404);
  }

  // ===========================================================================================
  section("11. Slack inbox (stand-in Slack): escalation -> take over -> staff reply -> resolve");
  const INBOX = "CDEMOINBOX";
  demoInbox = { slack: new SlackWebApi("xoxb-demo"), settings: { channelId: INBOX, mirrorAll: false, businessName: clientConfig.businessName } };
  const ZARA = "923335550000";
  step("A customer asks for a refund on WhatsApp");
  await text(ZARA, "Zara", "I want a refund for my lawn suit");
  await drain();
  const parent = slackCalls.find((c) => c.method === "chat.postMessage" && c.body.channel === INBOX && !c.body.thread_ts);
  check("the handoff opens a thread in the inbox channel", Boolean(parent));
  const threadUrl = `https://demo-shop.slack.com/archives/${INBOX}/p${String(parent?.ts).replace(".", "")}`;
  check(
    "the staff WhatsApp alert links straight to that thread",
    sent.some((s) => s.kind === "whatsapp_template" && s.summary.includes("maton_team_alert") && s.summary.includes(threadUrl)),
  );
  const inThread = () => slackCalls.filter((c) => c.method === "chat.postMessage" && c.body.thread_ts === parent?.ts);
  check("the thread starts with the conversation so far", JSON.stringify(inThread()[0]?.body ?? {}).includes("I want a refund for my lawn suit"));
  const convo = (await db.query<{ id: string; decision: string }>(
    "select c.id, d.id as decision from conversations c join decisions d on d.conversation_id = c.id where c.customer_handle = $1 order by d.created_at desc limit 1",
    [ZARA],
  )).rows[0]!;
  const click = (actionId: string, trigger: string) =>
    signedSlack(
      "/webhooks/slack/interactions",
      `payload=${encodeURIComponent(JSON.stringify({ type: "block_actions", user: { id: "UALI" }, trigger_id: trigger, container: { channel_id: INBOX, message_ts: parent?.ts }, actions: [{ action_id: actionId, value: JSON.stringify({ c: convo.id, d: convo.decision }) }] }))}`,
      "application/x-www-form-urlencoded",
    );

  step("Ali presses Take over");
  await click(ACTION.takeOver, "demo-trigger-1");
  await drainSlack();
  const paused = (await db.query<{ taken_over_name: string | null }>("select taken_over_name from conversations where id = $1", [convo.id])).rows[0];
  check("the assistant is paused and the card shows who took over", paused?.taken_over_name === "Ali (support)" && slackCalls.some((c) => c.method === "chat.update" && JSON.stringify(c.body).includes("Taken over by Ali")));

  step("The customer writes again: it appears in the thread, and the assistant stays quiet");
  mark = sent.length;
  await text(ZARA, "Zara", "Hello? It was the wrong size");
  r = await drain();
  check("posted into the thread", inThread().some((c) => String(c.body.text).includes("It was the wrong size")));
  check("no automatic reply while a person has it", r[0]?.status === "skipped" && sent.length === mark);

  step("Ali replies in the thread; it goes to the customer on WhatsApp");
  mark = sent.length;
  await signedSlack(
    "/webhooks/slack/events",
    JSON.stringify({ type: "event_callback", event_id: "EvDemo1", event: { type: "message", channel: INBOX, user: "UALI", text: "Hi Zara, sorry about that. We'll exchange it for the right size.", ts: "1800000999.000001", thread_ts: parent?.ts } }),
    "application/json",
  );
  console.log(`   slack task: ${(await drainSlack()).join(", ")}`);
  out = showSent(mark);
  check("the staff reply reached the customer", out.some((m) => m.kind === "whatsapp_text" && m.to === ZARA && m.summary.includes("exchange it")));
  check("audited with the Slack user", (await db.query("select 1 from staff_actions where action = 'reply' and slack_user_id = 'UALI'")).rows.length === 1);

  step("Ali presses Resolve");
  await click(ACTION.resolve, "demo-trigger-2");
  await drainSlack();
  const resolved = (await db.query<{ status: string; paused_until: Date | null }>("select status, paused_until from conversations where id = $1", [convo.id])).rows[0];
  check("resolved, and the assistant answers this customer again", resolved?.status === "resolved" && resolved.paused_until === null);

  step("An email customer asks for a refund: the same inbox, marked Email");
  await email("bilal@gmail.com", "Bilal", "Refund for my kurta", "I want a refund for my kurta please");
  await drain();
  const mailParent = slackCalls.filter((c) => c.method === "chat.postMessage" && c.body.channel === INBOX && !c.body.thread_ts).at(-1);
  check("the email handoff opens its own thread, marked Email", JSON.stringify(mailParent?.body.blocks ?? []).includes("Email · Bilal"));

  step("Ali replies in that thread; it is emailed back in the customer's email thread");
  mark = sent.length;
  await signedSlack(
    "/webhooks/slack/events",
    JSON.stringify({ type: "event_callback", event_id: "EvDemoMail1", event: { type: "message", channel: INBOX, user: "UALI", text: "Hi Bilal, I have passed your refund to our accounts team.", ts: "1800001999.000001", thread_ts: mailParent?.ts } }),
    "application/json",
  );
  console.log(`   slack task: ${(await drainSlack()).join(", ")}`);
  out = showSent(mark);
  const staffMail = out.find((m) => m.kind === "email" && m.to === "bilal@gmail.com" && m.summary.includes("accounts team"));
  const mailHeaders = (staffMail?.raw.headers ?? {}) as Record<string, string>;
  check("the staff reply is emailed to the customer", Boolean(staffMail));
  check("it threads under the customer's email (Re: subject, In-Reply-To)", String(staffMail?.raw.subject) === "Re: Refund for my kurta" && String(mailHeaders["In-Reply-To"] ?? "").includes("@mail.gmail.com"));
  check("it goes out as a person's mail, not marked automatic", !("Auto-Submitted" in mailHeaders));

  // ===========================================================================================
  section("12. CRM sync (stand-in HubSpot): after the reply, in its own task");
  demoInbox = null;
  const crmQueue: string[] = [];
  const ZAINAB = "923336660000";
  await text(ZAINAB, "Zainab Ali", "I want a refund for order #2001");
  const [handled] = await (async () => {
    const out2: HandleResult[] = [];
    for (let id = queue.shift(); id; id = queue.shift()) out2.push(await handleInboundMessage(db, id, { pipeline: { classifier, answerer, orders: null }, inbox: null, enqueueCrm: async (d) => void crmQueue.push(d) }));
    return out2;
  })();
  check("the reply path only queued the sync", handled?.status === "processed" && crmQueue.length === 1 && hubspotCalls.length === 0);
  const crmConfig = { provider: "hubspot" as const, sendTranscript: false, tagProperty: "support_tags", tags: [{ tag: "escalated", decision: "escalate" as const }] };
  const crmApi = new HubSpotCrm("pat-demo", crmConfig.tagProperty);
  console.log(`   crm-sync task: ${JSON.stringify(await runCrmSync(db, crmQueue[0]!, { crm: crmApi, config: crmConfig }))}`);
  console.log(`   retried: ${JSON.stringify(await runCrmSync(db, crmQueue[0]!, { crm: crmApi, config: crmConfig }))}`);
  check("one contact, one note, tagged; a retry adds nothing", hubspotContacts.length === 1 && hubspotNotes.length === 1 && hubspotContacts[0]?.properties.support_tags === "escalated");
  const note = String(hubspotNotes[0]?.properties.hs_note_body);
  console.log(`   note: ${note.replace(/<br>/g, " | ")}`);
  check("the outcome and reason label, and no transcript (sendTranscript is off)", note.includes("Handed to a person") && !note.includes("Transcript:"));

  // ===========================================================================================
  section("13. Clinic pack (stand-in calendar): booking, a reminder with Reschedule, a clinical question");
  // The same engine with industry "clinic": a doctor open every day, so the demo finds times whenever it runs.
  const demoClinic: ClinicConfig = {
    emergencyNumber: "1122",
    doctors: [{ id: "dr-sana", name: "Dr Sana Malik", calendarId: "sana@example.com", days: [0, 1, 2, 3, 4, 5, 6], open: "08:00", close: "20:00" }],
    slotMinutes: 20, bufferMinutes: 0, minNoticeMinutes: 120, bookingDays: 14, offerHours: 24,
  };
  const TZ = "Asia/Karachi";
  const calendar = new FakeCalendar(slotRules(demoClinic, TZ));
  const clinicStaff: string[] = [];
  const clinicClassifier: Classifier = {
    classify: async ({ transcript }) => {
      const t = lastCustomer(transcript);
      const base: Classification = { ...scriptedClassification(t), orderSpecific: false, orderReference: null };
      if (/ibuprofen|tablet|fever/i.test(t)) return { classification: { ...base, intent: "clinical_question", flags: ["clinical_question"] }, usage };
      return { classification: { ...base, intent: "appointment_booking", appointmentSpecific: false, doctor: null, preferredDay: null }, usage };
    },
  };
  const neverAnswers: Answerer = { answer: async () => { throw new Error("the clinic demo never asks the answerer"); } };
  const clinicDeps = {
    classifier: clinicClassifier, answerer: neverAnswers, pack: clinicPack(demoClinic, TZ), orders: null,
    appointments: calendar, clinic: { config: demoClinic, timezone: TZ }, notifyStaff: async (t: string) => void clinicStaff.push(t),
  };
  const clinicDrain = async () => {
    const results: HandleResult[] = [];
    for (let id = queue.shift(); id; id = queue.shift()) results.push(await handleInboundMessage(db, id, { pipeline: clinicDeps, inbox: null }));
    return results;
  };
  const MARIAM = "923451230000";

  step("A patient asks for an appointment: the reply is a fixed offer of free times, as buttons");
  mark = sent.length;
  await text(MARIAM, "Mariam", "Hi, I'd like to book an appointment please");
  await clinicDrain();
  out = showSent(mark);
  const offer = out.find((m) => m.to === MARIAM && (m.raw as { type?: string }).type === "interactive");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const buttons: { reply: { id: string; title: string } }[] = (offer?.raw as any)?.interactive?.action?.buttons ?? [];
  check("an offer with three time buttons, and nothing booked yet", buttons.length === 3 && calendar.events.size === 0);

  step("She taps the second time: that tap is the confirmation");
  mark = sent.length;
  const choice = buttons[1]!.reply;
  await whatsapp(MARIAM, "Mariam", { type: "interactive", interactive: { type: "button_reply", button_reply: { id: choice.id, title: choice.title } } });
  await clinicDrain();
  out = showSent(mark);
  check("booked in the calendar once, and she is told", calendar.events.size === 1 && out.some((m) => m.to === MARIAM && m.summary.startsWith("Booked:")));
  const actions = (await db.query<{ action: string; status: string; staff_notified: boolean }>("select action, status, staff_notified from appointment_actions")).rows;
  check("audited with an idempotency key, staff told", actions.length === 1 && actions[0]?.status === "done" && actions[0].staff_notified && clinicStaff.length === 1);
  console.log(`   staff: ${clinicStaff[0]}`);

  step("Tomorrow's reminder goes out; she taps Reschedule, then a new time");
  // Booked earlier for ~23 hours from now (an appointment made last week), so the 24-hour reminder is due.
  const soon = Math.ceil((Date.now() + 23 * 3_600_000) / 1_200_000) * 1_200_000;
  const existing = calendar.add({ doctorId: "dr-sana", start: new Date(soon).toISOString(), end: new Date(soon + 1_200_000).toISOString(), patientHandle: MARIAM, patientName: "Mariam" });
  await db.query(
    "insert into appointments (provider_id, doctor_id, starts_at, ends_at, patient_handle, patient_name, created_at) values ($1, 'dr-sana', $2, $3, $4, 'Mariam', now() - interval '7 days')",
    [existing.id, existing.start, existing.end, MARIAM],
  );
  const reminders: { to: string; name: string; buttonPayloads?: string[] }[] = [];
  const reminderRun = await sendAppointmentReminders(db, { config: demoClinic, timezone: TZ }, "Demo Clinic", {
    calendar, templateReady: async () => ({ ready: true }), sendTemplate: async (s) => (reminders.push(s), { providerMessageId: `wamid.rem.${reminders.length}` }),
  });
  console.log(`   reminders: ${JSON.stringify(reminderRun)}; ${reminders.map((s) => s.name).join(", ")}`);
  check("one 24-hour reminder with Confirm / Reschedule / Cancel", reminders.length === 1 && reminders[0]?.buttonPayloads?.length === 3);
  const reschedule = reminders[0]?.buttonPayloads?.[1] ?? "";
  mark = sent.length;
  await whatsapp(MARIAM, "Mariam", { type: "button", button: { payload: reschedule, text: "Reschedule" } });
  await clinicDrain();
  out = showSent(mark);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const moves: { reply: { id: string; title: string } }[] = (out.find((m) => (m.raw as { type?: string }).type === "interactive")?.raw as any)?.interactive?.action?.buttons ?? [];
  check("new times offered, nothing moved yet", moves.length === 3 && calendar.events.get(existing.id)?.start === existing.start);
  mark = sent.length;
  await whatsapp(MARIAM, "Mariam", { type: "interactive", interactive: { type: "button_reply", button_reply: { id: moves[0]!.reply.id, title: moves[0]!.reply.title } } });
  await clinicDrain();
  out = showSent(mark);
  check("moved in the calendar, and she is told", calendar.events.get(existing.id)?.start !== existing.start && out.some((m) => m.summary.startsWith("Done:")));

  step("A medication question: never answered by the assistant");
  mark = sent.length;
  const NOOR = "923459870000";
  await text(NOOR, "Noor", "Can I take ibuprofen with my blood pressure tablets?");
  r = await clinicDrain();
  console.log(`   ${describe(r[0])}`);
  out = showSent(mark);
  check("handed to staff as a clinical question", reasonOf(r[0]) === "clinical_question");
  check("the patient gets only the fixed holding message", !out.some((m) => m.to === NOOR && /ibuprofen/i.test(m.summary)));
} catch (error) {
  console.error("\nThe demo stopped with an error:", error);
  failed.push(`error: ${(error as Error).message}`);
} finally {
  const decisions = (await db.query<{ n: number }>("select count(*)::int n from decisions")).rows[0]?.n ?? 0;
  console.log(`\nAudit log: ${decisions} decisions. Messages that would have been sent: ${sent.length}.`);
  console.log(`\nRESULT: ${passed} passed, ${failed.length} failed`);
  for (const f of failed) console.log(`  FAIL: ${f}`);
  await closePool();
  await pgServer.stop();
}
process.exit(failed.length ? 1 : 0);
