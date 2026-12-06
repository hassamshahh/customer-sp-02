import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";
import { createApp, type WebhookConfig } from "../src/webhooks/app.ts";
import { handleSlackEvent } from "../src/jobs/handle-slack-event.ts";
import { FakeSlack } from "../src/integrations/slack/fake.ts";
import { slackSignature } from "../src/integrations/slack/verify.ts";
import { insertDraft, getArticle } from "../src/db/articles.ts";
import { approvedArticles } from "../src/db/repo.ts";
import { importOptIn, setConsent } from "../src/db/contacts.ts";
import { getBusinessHours, getCartSettings, getCodSettings, getEnabledModules, getMode, setSetting } from "../src/db/settings.ts";
import { ADMIN, ADMIN_VIEW, POLICY, splitForSlack, joinParts, articleEditModal } from "../src/slack-admin/views.ts";
import { ONLY_ADMINS, type AdminConfig } from "../src/slack-admin/panel.ts";
import { parseCommand } from "../src/slack-admin/commands.ts";
import { reset, testPool } from "./helpers.ts";

const db: pg.Pool = testPool();
afterAll(async () => {
  await db.end();
});

const SECRET = "signing-secret";
const ADMIN_CH = "CADMIN001";
const ADMIN_USER = "UADMIN001";
const STAFF_USER = "USTAFF001";
const adminConfig: AdminConfig = {
  businessName: "Zari Threads",
  modules: ["cod", "carts", "broadcasts", "welcome_menu"],
  timezone: "Asia/Karachi",
  slackAdmins: [ADMIN_USER],
  slackAdminChannelId: ADMIN_CH,
};
const webhookConfig: WebhookConfig = { whatsappAppSecret: "a", whatsappVerifyToken: "v", postmarkWebhookToken: "p", ourEmailAddresses: [], handoff: "alert" };

let slack: FakeSlack;
let queued: string[];
const status = async () => [{ label: "WhatsApp", state: "ok" as const }];

beforeEach(async () => {
  await reset(db);
  slack = new FakeSlack({ [ADMIN_USER]: "Hina", [STAFF_USER]: "Bilal" });
  queued = [];
});

const app = () =>
  createApp({ db, enqueue: async () => {}, config: webhookConfig, slack: { signingSecret: SECRET, enqueue: async (id) => void queued.push(id), slack: () => slack, config: adminConfig } });

function signed(path: string, body: string, contentType: string, secret = SECRET) {
  const ts = String(Math.floor(Date.now() / 1000));
  return app().request(path, {
    method: "POST",
    headers: { "content-type": contentType, "x-slack-request-timestamp": ts, "x-slack-signature": slackSignature(body, ts, secret) },
    body,
  });
}
const interact = (payload: unknown) => signed("/webhooks/slack/interactions", `payload=${encodeURIComponent(JSON.stringify(payload))}`, "application/x-www-form-urlencoded");
const command = (text: string, user = ADMIN_USER) =>
  signed(
    "/webhooks/slack/commands",
    new URLSearchParams({ command: "/support", text, user_id: user, channel_id: ADMIN_CH, trigger_id: `trig-${Math.random()}`, response_url: "https://hooks.slack.com/commands/T1/1/x" }).toString(),
    "application/x-www-form-urlencoded",
  );
const drain = async () => {
  const out: string[] = [];
  for (let id = queued.shift(); id; id = queued.shift()) out.push((await handleSlackEvent(db, id, { slack, config: adminConfig, inbox: null, structurer: null, broadcastSend: sendSpy })).status);
  return out;
};
let broadcastTo: string[] = [];
const sendSpy = async (s: { to: string }) => void broadcastTo.push(s.to);

const homeButton = (actionId: string, user = ADMIN_USER, value?: string) => ({
  type: "block_actions",
  user: { id: user },
  trigger_id: `trig-${Math.random()}`,
  container: { type: "view", view_id: "V1" },
  actions: [{ action_id: actionId, value: value ?? actionId }],
});
const channelButton = (actionId: string, value: string, user = ADMIN_USER) => ({
  type: "block_actions",
  user: { id: user },
  trigger_id: `trig-${Math.random()}`,
  container: { type: "message", channel_id: ADMIN_CH, message_ts: "1.1" },
  channel: { id: ADMIN_CH },
  actions: [{ action_id: actionId, value }],
});
type Field = { value?: string; selected_option?: { value: string }; selected_options?: { value: string }[] };
const submit = (callbackId: string, fields: Record<string, Field>, user = ADMIN_USER, privateMetadata = "") => ({
  type: "view_submission",
  user: { id: user },
  trigger_id: `trig-${Math.random()}`,
  view: {
    id: `V${Math.random()}`,
    callback_id: callbackId,
    private_metadata: privateMetadata,
    blocks: Object.keys(fields).map((k) => ({ type: "input", block_id: k })),
    state: { values: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, { [k]: v }])) },
  },
});
const audits = async (action: string) => (await db.query("select slack_user_id, detail from staff_actions where action = $1", [action])).rows;

describe("Slack App Home", () => {
  it("publishes the state with Change buttons for an admin, read-only for everyone else", async () => {
    await signed("/webhooks/slack/events", JSON.stringify({ type: "event_callback", event_id: "Ev1", event: { type: "app_home_opened", user: ADMIN_USER, tab: "home" } }), "application/json");
    await signed("/webhooks/slack/events", JSON.stringify({ type: "event_callback", event_id: "Ev2", event: { type: "app_home_opened", user: STAFF_USER, tab: "home" } }), "application/json");
    expect(await drain()).toEqual(["home_published", "home_published"]);
    const [admin, staff] = slack.homes.map((h) => JSON.stringify(h.view));
    expect(admin).toContain(ADMIN.editMode);
    expect(admin).toContain("Shadow");
    expect(admin).toContain(ADMIN.newBroadcast);
    expect(staff).not.toContain(ADMIN.editMode);
    expect(staff).toContain("Only admins can change these settings");
  });
});

describe("Slack settings (admins only)", () => {
  it("refuses a non-admin, tells them where they clicked, and audits the attempt", async () => {
    expect((await interact(homeButton(ADMIN.editMode, STAFF_USER))).status).toBe(200);
    expect(slack.views).toHaveLength(0);
    expect(JSON.stringify(slack.homes.at(-1)?.view)).toContain(ONLY_ADMINS);
    expect(await audits("denied")).toEqual([{ slack_user_id: STAFF_USER, detail: { attempted: ADMIN.editMode } }]);
    // A forged submission is refused too.
    const res = await interact(submit(ADMIN_VIEW.mode, { mode: { selected_option: { value: "autopilot" } } }, STAFF_USER));
    expect(await res.json()).toEqual({ response_action: "errors", errors: { mode: ONLY_ADMINS } });
    expect(await getMode(db)).toBe("shadow");
  });

  it("changes the mode through a modal, audited with the admin", async () => {
    await interact(homeButton(ADMIN.editMode));
    expect(slack.views[0]!.view).toMatchObject({ callback_id: ADMIN_VIEW.mode });
    const res = await interact(submit(ADMIN_VIEW.mode, { mode: { selected_option: { value: "autopilot" } } }));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("");
    expect(await getMode(db)).toBe("autopilot");
    expect(await audits("setting")).toEqual([{ slack_user_id: ADMIN_USER, detail: { key: "mode", value: "autopilot" } }]);
    expect(slack.homes).toHaveLength(1); // refreshed
  });

  it("validates business hours next to the field, saves them, and clears them", async () => {
    const bad = await interact(submit(ADMIN_VIEW.hours, { tz: { value: "Asia/Karachi" }, days: { selected_options: [{ value: "1" }] }, open: { value: "18:00" }, close: { value: "09:00" } }));
    expect(await bad.json()).toMatchObject({ response_action: "errors", errors: { close: expect.stringContaining("after opening") } });
    await interact(submit(ADMIN_VIEW.hours, { tz: { value: "Asia/Karachi" }, days: { selected_options: [{ value: "1" }, { value: "2" }] }, open: { value: "09:00" }, close: { value: "18:00" } }));
    expect(await getBusinessHours(db)).toEqual({ timezone: "Asia/Karachi", days: [1, 2], open: "09:00", close: "18:00" });
    await interact(submit(ADMIN_VIEW.hours, { tz: { value: "" } }));
    expect(await getBusinessHours(db)).toBeNull();
  });

  it("switches modules on (only ones built in) and stamps COD's start", async () => {
    await interact(submit(ADMIN_VIEW.modules, { modules: { selected_options: [{ value: "cod" }, { value: "email" }] } }));
    expect(await getEnabledModules(db)).toEqual(["cod"]);
    expect((await getCodSettings(db)).activeFrom).not.toBeNull();
  });

  it("saves COD timing and cart settings, refusing bad values", async () => {
    const bad = await interact(submit(ADMIN_VIEW.cod, { reminderHours: { value: "30" }, giveUpHours: { value: "24" }, gateways: { value: "cod" } }));
    expect((await bad.json()).response_action).toBe("errors");
    await interact(submit(ADMIN_VIEW.cod, { reminderHours: { value: "4" }, giveUpHours: { value: "24" }, gateways: { value: "COD, cash" } }));
    expect(await getCodSettings(db)).toMatchObject({ reminderHours: 4, giveUpHours: 24, gateways: ["COD", "cash"] });
    const system = await interact(submit(ADMIN_VIEW.carts, { delayHours: { value: "2" }, templateName: { value: "maton_cod_confirm" }, templateLanguage: { value: "en" } }));
    expect(await system.json()).toMatchObject({ errors: { templateName: expect.stringContaining("approved marketing templates") } });
    await interact(submit(ADMIN_VIEW.carts, { delayHours: { value: "2" }, templateName: { value: "cart_reminder" }, templateLanguage: { value: "en" }, variables: { value: "{name}\n{link}" } }));
    expect(await getCartSettings(db)).toMatchObject({ delayHours: 2, templateName: "cart_reminder", variables: ["{name}", "{link}"] });
  });
});

describe("Slack policies", () => {
  it("posts each draft once to the admin channel with Approve / Edit / Reject", async () => {
    await insertDraft(db, { title: "Returns", body: "Returns within 7 days." });
    await insertDraft(db, { title: "Delivery", body: "3 to 5 days." });
    const res = await command("policies");
    expect((await res.json()).text).toContain("Posted 2 draft(s)");
    expect(slack.posts.filter((p) => p.channel === ADMIN_CH)).toHaveLength(2);
    expect(JSON.stringify(slack.posts[0]!.blocks)).toContain(POLICY.approve);
    await command("policies");
    expect(slack.posts).toHaveLength(2);
  });

  it("approves only for an admin, and approval is what grounding serves", async () => {
    const id = await insertDraft(db, { title: "Returns", body: "Returns within 7 days." });
    await command("policies");
    await interact(channelButton(POLICY.approve, id, STAFF_USER));
    expect(await drain()).toEqual(["denied"]);
    expect(slack.ephemerals.at(-1)).toMatchObject({ channel: ADMIN_CH, user: STAFF_USER, text: ONLY_ADMINS });
    expect(await approvedArticles(db)).toHaveLength(0);

    await interact(channelButton(POLICY.approve, id));
    expect(await drain()).toEqual(["approved"]);
    expect((await approvedArticles(db)).map((a) => a.id)).toEqual([id]);
    expect(JSON.stringify(slack.updates.at(-1))).toContain("Approved by Hina");
    expect((await audits("policy_approve"))[0]).toMatchObject({ slack_user_id: ADMIN_USER, detail: { articleId: id, to: "approved" } });
  });

  it("rejects and restores", async () => {
    const id = await insertDraft(db, { title: "Old", body: "Outdated." });
    await interact(channelButton(POLICY.reject, id));
    await interact(channelButton(POLICY.restore, id));
    expect(await drain()).toEqual(["archived", "draft"]);
    expect((await getArticle(db, id))!.status).toBe("draft");
  });

  it("edits in a modal, split by section within Slack's limit, and puts it back to draft", async () => {
    const long = Array.from({ length: 4 }, (_, i) => `Section ${i}\n${"x".repeat(1400)}`).join("\n\n");
    const id = await insertDraft(db, { title: "Long", body: long });
    await db.query("update articles set status = 'approved' where id = $1", [id]);
    await interact(channelButton(POLICY.edit, id));
    const view = slack.views[0]!.view as { callback_id: string; private_metadata: string; blocks: { block_id?: string }[] };
    expect(view.callback_id).toBe(ADMIN_VIEW.article);
    const parts = JSON.parse(view.private_metadata).parts as number;
    expect(parts).toBeGreaterThan(1);

    const empty = await interact(submit(ADMIN_VIEW.article, { title: { value: "Long" }, body_0: { value: " " } }, ADMIN_USER, view.private_metadata));
    expect((await empty.json()).errors).toHaveProperty("body_0");

    const fields: Record<string, Field> = { title: { value: "Returns (edited)" } };
    for (let i = 0; i < parts; i++) fields[`body_${i}`] = { value: i === 0 ? "New first part." : "" };
    fields.body_1 = { value: "New second part." };
    await interact(submit(ADMIN_VIEW.article, fields, ADMIN_USER, view.private_metadata));
    const a = (await getArticle(db, id))!;
    expect(a).toMatchObject({ title: "Returns (edited)", body: "New first part.\n\nNew second part.", status: "draft" });
    expect(await approvedArticles(db)).toHaveLength(0);
    expect(JSON.stringify(slack.posts.at(-1) ?? slack.updates.at(-1))).toContain("Edited by Hina");
  });

  it("splits text at paragraph boundaries and never past the input limit", () => {
    const parts = splitForSlack(["a".repeat(2000), "b".repeat(2000), "c".repeat(7000)].join("\n\n"), 3000);
    expect(parts.every((p) => p.length <= 3000)).toBe(true);
    expect(parts[0]).toBe("a".repeat(2000));
    expect(joinParts(parts).replace(/\n\n/g, "")).toBe("a".repeat(2000) + "b".repeat(2000) + "c".repeat(7000));
    expect((articleEditModal({ id: "x", title: "t", body: "short" }) as { blocks: unknown[] }).blocks).toHaveLength(3);
  });
});

describe("Slack broadcasts", () => {
  it("shows the opted-in count, needs a second confirm, then sends once to opted-in contacts only", async () => {
    broadcastTo = [];
    await importOptIn(db, [{ phone: "923001110001" }, { phone: "923001110002" }]);
    await setConsent(db, { phone: "923001110002", consent: "opted_out", source: "stop" });
    const step1 = await interact(submit(ADMIN_VIEW.broadcast, { template: { value: "spring_sale" }, language: { value: "en" } }));
    const next = (await step1.json()) as { response_action: string; view: { callback_id: string; private_metadata: string; submit: { text: string } } };
    expect(next.response_action).toBe("update");
    expect(next.view.callback_id).toBe(ADMIN_VIEW.broadcastConfirm);
    expect(next.view.submit.text).toBe("Send to 1");
    expect(broadcastTo).toEqual([]);

    const confirm = submit(ADMIN_VIEW.broadcastConfirm, {}, ADMIN_USER, next.view.private_metadata);
    await interact(confirm);
    const ids = [...queued];
    expect(await drain()).toEqual(["sent"]);
    expect(broadcastTo).toEqual(["923001110001"]);
    expect(slack.posts.at(-1)).toMatchObject({ channel: ADMIN_CH, text: expect.stringContaining("sent to 1 of 1") });
    expect((await audits("broadcast"))[0]).toMatchObject({ slack_user_id: ADMIN_USER, detail: { template: "spring_sale", sent: 1 } });
    // A retry of the same event never sends again.
    expect(await handleSlackEvent(db, ids[0]!, { slack, config: adminConfig, broadcastSend: sendSpy })).toEqual({ status: "already_processed" });
    expect(broadcastTo).toHaveLength(1);
  });

  it("refuses a system template and a non-admin", async () => {
    const sys = await interact(submit(ADMIN_VIEW.broadcast, { template: { value: "maton_team_alert" }, language: { value: "en" } }));
    expect((await sys.json()).errors.template).toContain("system");
    expect((await (await command("broadcast", STAFF_USER)).json()).text).toBe(ONLY_ADMINS);
  });
});

describe("/support commands", () => {
  it("parses the subcommand", () => {
    expect(parseCommand("  Order  #1001 ")).toEqual({ name: "order", arg: "#1001" });
  });

  it("answers status, activity, order and help to the person who asked", async () => {
    await db.query(
      "insert into store_orders (source, external_id, order_number, customer_name, phone, items_summary, placed_at, is_cod, cod_status) values ('shopify', 'gid://1', '#1001', 'Ayesha', '923001112222', 'Kurta x1', now(), true, 'confirmed')",
    );
    const status = await (await command("status")).json();
    expect(status.response_type).toBe("ephemeral");
    expect(status.text).toContain("Open handoffs");
    expect((await (await command("activity")).json()).text).toBe("No decisions yet.");
    const order = (await (await command("order 1001")).json()).text as string;
    expect(order).toContain("Ayesha");
    expect(order).toContain("COD confirmation: confirmed");
    expect((await (await command("order 9999")).json()).text).toContain("No order 9999");
    expect((await (await command("")).json()).text).toContain("/support status");
  });

  it("starts an import only for an admin, and answers through response_url", async () => {
    expect((await (await command("import https://shop.example", STAFF_USER)).json()).text).toBe(ONLY_ADMINS);
    expect(queued).toHaveLength(0);
    expect((await (await command("import https://shop.example")).json()).text).toContain("Reading");
    expect(await drain()).toEqual(["unavailable"]);
    expect(slack.responses[0]).toMatchObject({ url: "https://hooks.slack.com/commands/T1/1/x", text: expect.stringContaining("ANTHROPIC_API_KEY") });
  });

  it("refuses an unsigned command", async () => {
    const body = new URLSearchParams({ command: "/support", text: "status", user_id: ADMIN_USER }).toString();
    expect((await signed("/webhooks/slack/commands", body, "application/x-www-form-urlencoded", "wrong")).status).toBe(401);
  });
});

describe("settings table is shared with the jobs", () => {
  it("reads what the jobs read", async () => {
    await setSetting(db, "mode", "autopilot");
    await signed("/webhooks/slack/events", JSON.stringify({ type: "event_callback", event_id: "Ev9", event: { type: "app_home_opened", user: ADMIN_USER } }), "application/json");
    await handleSlackEvent(db, queued.shift()!, { slack, config: adminConfig, inbox: null });
    expect(JSON.stringify(slack.homes[0]!.view)).toContain("Autopilot");
    void status;
  });
});
